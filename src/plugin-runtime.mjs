// The plugin contract and the scheduler that enforces it.
//
// Contract (see README.md "Writing a plugin" for the full version a new
// feed author reads):
//   export const id, label, defaultIntervalSeconds, credentialsSchema
//     credentialsSchema: [{ account, label, helpUrl?, required }, ...]
//     — `required: false` means the feed works keylessly and the account
//     is an opt-in upgrade (e.g. stocks' Finnhub key); the Feeds page
//     only shows a "needs key" pill for a missing `required: true` one.
//   export async function poll(ctx) -> { cards: [Card, ...] }
//   ctx = { settings, getSecret(account), setStatusHint(text) }
//
// A plugin either resolves with cards or throws/rejects. There is no third
// option — "return nothing quietly" is not a supported outcome, because a
// silently-empty push and a healthy empty feed would be indistinguishable
// to the buyer. Throwing is how a plugin says "I have nothing new and here
// is why"; the runtime never pushes on a throw and never invents a zero in
// the plugin's place.
//
// A plugin may optionally export `async onAction(ctx, cardId)`, called
// when the badge reports a tap on one of that plugin's `type: 'button'`
// cards (see action-server.mjs — the badge calls back over the LAN, the
// runtime routes by which plugin last pushed that card id). Same ctx
// shape as poll(). Throwing here just logs and skips the refresh below.
// On success, handleAction() re-runs that plugin's own poll() and pushes
// its cards immediately (Nexus ba0be49a) rather than waiting for its
// normal interval — a tapped light's state card should flip right away,
// not up to a minute later.
//
// A plugin may also optionally export `editCardValue(settings, cardId,
// newValue)` and `removeCardValue(settings, cardId)` — the layout
// editor's (Nexus 281ee5a2) tap-to-edit-in-place and delete, relayed from
// the badge-served /layout page through action-server.mjs's POST /edit.
// Each takes the plugin's own current settings object and this plugin's
// own card-id convention (e.g. stocks' `stocks-<symbol>`) and returns a
// NEW settings object, or null if cardId isn't one of this plugin's
// editable slots. A plugin that defines neither only supports the three
// generic, id-keyed overrides every card gets for free regardless of
// plugin — color (cfg.cardOverrides[id].color), delete-as-hide
// (cfg.cardOverrides[id].hidden), and display position
// (cfg.cardOverrides[id].order, slice 3's drag/reorder) — applied in
// _poll() below, after poll() returns and before the push.
//
// A plugin may also optionally export `addCardValue(settings, value)` —
// the layout editor's (Nexus 281ee5a2 slice 4) "+ Add" empty-slot flow,
// relayed from the badge through action-server.mjs's POST /add. Takes
// the plugin's own current settings and the buyer's raw input (symbol,
// city, etc.) and returns a NEW settings object with one more instance,
// or throws a buyer-facing message (e.g. a max-count or unrecognized-
// value rejection). There is no generic fallback the way there is for
// edit/delete/move — a brand-new card has no id yet for a generic
// override to key off, so a plugin with no addCardValue just doesn't
// support the add flow.

import { getSecret } from './credential-store.mjs';
import { pushCards, pushCardRemovals, getCards, getDeviceToken } from './badge-client.mjs';
import { loadConfig, getFeedConfig, updateConfig, pairedDevices } from './config-store.mjs';
import { log } from './logger.mjs';

const SERVICE = 'badge-console-host';

// Nexus 4e6950de: a settings-change burst (several POST /api/feeds/* in a
// few seconds, e.g. toggling multiple feeds in the app) used to call
// reschedule() once per POST, and reschedule() re-armed and immediately
// re-polled EVERY enabled feed each time — 4 POSTs against 4 feeds queued
// 16 pushes, not 4. Coalesce: a targeted reschedule(pluginId) only touches
// that one feed's timer, and its immediate poll is debounced so a burst of
// changes to the same feed inside this window fires exactly one poll, not
// one per change.
const RESCHEDULE_DEBOUNCE_MS = 1000;

export class PluginRuntime {
  constructor(plugins, { actionPort } = {}) {
    this.plugins = new Map(plugins.map((p) => [p.id, p]));
    this.status = new Map(); // feedId -> { lastSuccess, lastError, nextPollAt, cardCount }
    this.timers = new Map();
    this.pendingPolls = new Map(); // pluginId -> debounce timer for reschedule(pluginId)'s immediate poll
    // Bumped by stop(). A poll already in flight when stop() runs
    // (clearInterval can't cancel it) must not write cardOwner / push to
    // devices afterwards: in tests that write landed after the next test's
    // cleanup and leaked a stray card id into it (Nexus 1f771ace). A counter,
    // not a boolean: server.mjs's runtime is a module singleton that tests
    // (and a restart) stop() then start() again, and polls begun AFTER that
    // restart must still count.
    this.generation = 0;
    this.cardOwner = new Map(); // cardId -> pluginId, last plugin to push that id
    // Nexus fc835411: per (deviceId, pluginId) pair, the set of card ids
    // last successfully pushed to that device for that plugin — lets
    // _pushToDevices() below remove a card from exactly the device(s) it
    // should disappear from (a device's own tile list dropped it) without
    // touching every other device still showing the same id. In-memory
    // only, same as cardOwner was before Nexus 831d8e1a persisted that one
    // — a host restart just rebuilds this from each device's first poll,
    // same reasoning as this.cardOwner's own startup gap for a card whose
    // feed stays disabled (see reconcileOrphans()).
    this.devicePushedIds = new Map();
    // deviceId -> Date.now() of the last successful push/removal, and ->
    // {message, at} of the last failure — the Devices list's "last push"
    // and "Offline" status (see server.mjs's GET /api/devices) read these
    // rather than re-deriving them from devicePushedIds, which only knows
    // CONTENT, not recency.
    this.deviceLastPushAt = new Map();
    this.deviceLastError = new Map();
    this.actionPort = actionPort; // told to the badge on every push, see action-server.mjs
    for (const p of plugins) {
      this.status.set(p.id, { lastSuccess: null, lastError: null, nextPollAt: null, cardCount: 0 });
    }
    // Nexus 831d8e1a: cardOwner used to be in-memory only, so a host
    // restart forgot every id a plugin had pushed before it — the next
    // poll's `ownedBefore` snapshot in _poll() came back empty for every
    // plugin, and an id that plugin had since stopped pushing just sat on
    // the badge forever (that's how ha-action-light_officeb, a truncated
    // id from an older build, survived two installs). Reload whatever the
    // last process persisted (config-store's cardOwner, written alongside
    // cardOverrides) so ownership is accurate from this process's very
    // first poll, not just after one full cycle rebuilds it.
    const cfg = loadConfig();
    for (const [cardId, pluginId] of Object.entries(cfg.cardOwner || {})) {
      this.cardOwner.set(cardId, pluginId);
    }
  }

  listPlugins() {
    return [...this.plugins.values()].map((p) => ({
      id: p.id,
      label: p.label,
      description: p.description || '',
      defaultIntervalSeconds: p.defaultIntervalSeconds,
      minIntervalSeconds: p.minIntervalSeconds || 1,
      credentialsSchema: p.credentialsSchema || [],
      settingsSchema: p.settingsSchema || [],
    }));
  }

  getStatus() {
    const out = {};
    for (const [id, s] of this.status.entries()) out[id] = s;
    return out;
  }

  /** Run a single plugin once, outside the schedule, for a "test feed" button. */
  async runOnce(feedId) {
    const plugin = this.plugins.get(feedId);
    if (!plugin) throw new Error(`No such plugin: ${feedId}`);
    const cfg = loadConfig();
    const feedCfg = getFeedConfig(feedId, { intervalSeconds: plugin.defaultIntervalSeconds });
    return this._poll(plugin, feedCfg, cfg);
  }

  async _poll(plugin, feedCfg, cfg) {
    // Nexus cbadc3da: snapshotted BEFORE poll() runs, so a plugin whose
    // current result drops an id it used to own (a settings change made
    // through the Feeds page, a symbol/entity swap, a feed re-enabled with
    // a different shape — anything short of the layout editor's own edit
    // flow, which already special-cased this in 05eaf268) still gets that
    // dropped id cleaned up below. Without this, a badge's shared card
    // pool only ever grows: an id nothing pushes anymore just sits there
    // forever as a duplicate/ghost tile next to the current one (the
    // "BOOKSHELF/OFFICE TEMP show up twice" defect this ticket traces to
    // here, not to the layout config itself).
    const ownedBefore = [...this.cardOwner.entries()]
      .filter(([, owner]) => owner === plugin.id)
      .map(([id]) => id);
    const generationAtStart = this.generation;
    const ctx = {
      settings: feedCfg.settings || {},
      getSecret: (account) => getSecret(SERVICE, account),
    };
    let result;
    let timeoutHandle;
    try {
      result = await Promise.race([
        plugin.poll(ctx),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('Plugin poll timed out after 15s')), 15000);
        }),
      ]);
    } catch (e) {
      clearTimeout(timeoutHandle);
      const status = this.status.get(plugin.id);
      status.lastError = { message: e.message, at: Date.now() };
      log.error(`[${plugin.id}] poll failed: ${e.message}`);
      return { ok: false, error: e.message };
    }
    clearTimeout(timeoutHandle);
    if (this.generation !== generationAtStart) return { ok: false, error: 'runtime stopped' };
    if (!result || !Array.isArray(result.cards)) {
      const status = this.status.get(plugin.id);
      status.lastError = { message: 'Plugin returned no cards array (contract violation).', at: Date.now() };
      log.error(`[${plugin.id}] contract violation: poll() resolved without a cards array.`);
      return { ok: false, error: 'Plugin returned no cards array.' };
    }
    // Nexus 281ee5a2: the layout editor's generic recolor/delete overrides
    // apply here, after the plugin's own poll() and before anything is
    // pushed or counted — every plugin gets a working "recolor"/"delete
    // tile" even if it has no editCardValue/removeCardValue of its own
    // (those two only cover *value* edits, which are inherently plugin-
    // specific). Tracked by card id, not by plugin, since a plugin's own
    // card-id convention (e.g. stocks' `stocks-aapl`) is already the
    // stable key the editor's tap-to-edit uses.
    const overrides = cfg.cardOverrides || {};
    const cards = result.cards
      .filter((c) => !(c && c.id && overrides[c.id]?.hidden))
      .map((c) => {
        if (!c || !c.id || !overrides[c.id]) return c;
        const ov = overrides[c.id];
        const patched = { ...c };
        if (ov.color) patched.color = ov.color;
        if (ov.order !== undefined) patched.order = ov.order;
        return patched;
      });

    const devices = pairedDevices(cfg);
    if (devices.length > 0) {
      const outcomes = await this._pushToDevices(plugin.id, cards, devices);
      const failures = outcomes.filter((o) => !o.ok);
      for (const f of failures) {
        log.error(`[${plugin.id}] push to device "${f.deviceId}" (${f.host}:${f.port}) failed: ${f.error}`);
      }
      // Nexus fc835411: one unreachable device (Bedside asleep/off-WiFi)
      // must never block Desk's push, or mark the whole feed as failed —
      // only surface a status error when EVERY paired device just failed,
      // same severity the single-badge version of this code used to give
      // a dead badge.
      if (failures.length === outcomes.length) {
        const status = this.status.get(plugin.id);
        const detail = failures.map((f) => `${f.deviceId}: ${f.error}`).join('; ');
        status.lastError = { message: `Got cards but push to every paired device failed: ${detail}`, at: Date.now() };
        return { ok: false, error: detail };
      }
    }
    // Ownership is tracked off the plugin's RAW output, not the filtered
    // `cards` — a hidden card still needs a known owner so a future
    // "un-hide" has somewhere to route to. Persisted (Nexus 831d8e1a), not
    // just kept in this.cardOwner, so a restart doesn't forget it — see
    // the constructor's reload of the same cfg.cardOwner map.
    const rawIds = result.cards.filter((c) => c && c.id).map((c) => c.id);
    if (rawIds.length > 0) {
      updateConfig((c) => {
        c.cardOwner = c.cardOwner || {};
        for (const id of rawIds) c.cardOwner[id] = plugin.id;
      });
    }
    for (const id of rawIds) this.cardOwner.set(id, plugin.id);

    const status = this.status.get(plugin.id);
    status.lastSuccess = Date.now();
    status.lastError = null;
    status.cardCount = cards.length;
    log.info(`[${plugin.id}] pushed ${cards.length} card(s).`);

    await this._removeStaleIds(plugin.id, ownedBefore, result.cards, cfg);
    return { ok: true, cards };
  }

  /**
   * Nexus cbadc3da: shared by every call site (scheduled tick, runOnce,
   * and the post-action/edit/add/move refresh polls) — a plugin's current
   * push is treated as its OWN complete set, so any id it owned before
   * this poll but didn't just re-push is gone for good and gets an
   * explicit `{ id, remove: true }` on the badge, not left behind as a
   * duplicate/ghost tile. `ownedBefore` and `currentCards` are both this
   * plugin's own ids only — never another plugin's, so one feed's
   * reshape can't delete a different feed's card.
   */
  async _removeStaleIds(pluginId, ownedBefore, currentCards, cfg) {
    if (ownedBefore.length === 0) return;
    const currentIds = new Set(currentCards.filter((c) => c && c.id).map((c) => c.id));
    const staleIds = ownedBefore.filter((id) => !currentIds.has(id));
    if (staleIds.length === 0) return;

    updateConfig((c) => {
      for (const staleId of staleIds) {
        this.cardOwner.delete(staleId);
        if (c.cardOwner) delete c.cardOwner[staleId];
        if (c.cardOverrides) delete c.cardOverrides[staleId];
      }
    });

    await this._removeIdsFromAllDevices(pluginId, staleIds, cfg);
  }

  /**
   * Nexus fc835411: shared by _removeStaleIds() (a plugin stopped
   * producing an id entirely) and evictFeed() (the whole feed turned off)
   * — both mean "this id is gone for good," so it comes off EVERY paired
   * device that was showing it, not just one. Per-device: a device whose
   * own tile list never referenced the id in the first place just drops
   * it from `devicePushedIds` bookkeeping with no network call; one
   * device failing to take the removal never blocks another's.
   */
  async _removeIdsFromAllDevices(pluginId, ids, cfg) {
    // Always attempted on every paired device, whether or not that
    // device's own tile list (or this plugin's cardOwner bookkeeping,
    // which a fresh-process restart doesn't restore into
    // this.devicePushedIds) ever actually had it — a removal for an id
    // the badge doesn't currently hold is a harmless no-op on its side,
    // same as the single-badge version of this code always did.
    const outcomes = await Promise.allSettled(pairedDevices(cfg).map(async (device) => {
      const key = `${device.id}:${pluginId}`;
      const pushedBefore = this.devicePushedIds.get(key);
      if (pushedBefore) for (const id of ids) pushedBefore.delete(id);
      const token = await getDeviceToken(device.id);
      await pushCardRemovals(device.host, device.port, ids, { actionPort: this.actionPort, token });
      this.deviceLastPushAt.set(device.id, Date.now());
      this.deviceLastError.delete(device.id);
      log.info(`[${pluginId}] removed id(s) from device "${device.id}": ${ids.join(', ')}`);
    }));
    for (const o of outcomes) {
      if (o.status === 'rejected') log.error(`[${pluginId}] gave up removing id(s) from a device: ${o.reason?.message || o.reason}`);
    }
  }

  /**
   * Nexus fc835411: filters+reorders the plugin's raw output per device
   * (each device shows only the cards in its own `tiles` list — unless
   * `tiles` is `null`, the pre-curation default that passes everything
   * through unfiltered, same as the single-badge behavior this replaces),
   * applies that device's own per-card color override, pushes, and
   * diffs against what that device was sent last time so a card that
   * dropped off JUST this device's tile list (another device can still
   * be showing the same id) gets removed from this one specifically.
   * Returns one outcome per device: { deviceId, host, port, ok, error? }.
   */
  async _pushToDevices(pluginId, cards, devices) {
    return Promise.all(devices.map(async (device) => {
      const filtered = device.tiles === null
        ? cards
        : cards.filter((c) => c && c.id && device.tiles.includes(c.id));
      const targetCards = device.tiles === null
        ? filtered
        : filtered.map((c) => {
          const order = device.tiles.indexOf(c.id);
          const ov = device.cardOverrides?.[c.id];
          const patched = order === c.order && !ov?.color ? c : { ...c };
          if (order !== -1) patched.order = order;
          if (ov?.color) patched.color = ov.color;
          return patched;
        });
      const key = `${device.id}:${pluginId}`;
      const nowIds = new Set(targetCards.filter((c) => c && c.id).map((c) => c.id));
      const prevIds = this.devicePushedIds.get(key) || new Set();
      const staleForDevice = [...prevIds].filter((id) => !nowIds.has(id));

      try {
        const token = await getDeviceToken(device.id);
        if (targetCards.length > 0) {
          await pushCards(device.host, device.port, targetCards, { actionPort: this.actionPort, token });
        }
        if (staleForDevice.length > 0) {
          await pushCardRemovals(device.host, device.port, staleForDevice, { actionPort: this.actionPort, token });
        }
        this.devicePushedIds.set(key, nowIds);
        this.deviceLastPushAt.set(device.id, Date.now());
        this.deviceLastError.delete(device.id);
        return { deviceId: device.id, host: device.host, port: device.port, ok: true };
      } catch (e) {
        this.deviceLastError.set(device.id, { message: e.message, at: Date.now() });
        return { deviceId: device.id, host: device.host, port: device.port, ok: false, error: e.message };
      }
    }));
  }

  /** deviceId -> { lastPushAt, lastError } — see the constructor's field comments. */
  getDeviceStatus(deviceId) {
    return {
      lastPushAt: this.deviceLastPushAt.get(deviceId) || null,
      lastError: this.deviceLastError.get(deviceId) || null,
    };
  }

  /** Called by devices.mjs's removeDevice() — drops every in-memory trace of a device so a REUSED id (unlikely, but not impossible) starts clean. */
  forgetDevice(deviceId) {
    this.deviceLastPushAt.delete(deviceId);
    this.deviceLastError.delete(deviceId);
    for (const key of [...this.devicePushedIds.keys()]) {
      if (key.startsWith(`${deviceId}:`)) this.devicePushedIds.delete(key);
    }
  }

  /**
   * Nexus 831d8e1a: a feed that gets disabled (or narrowed while already
   * disabled) never polls again, so _removeStaleIds()'s usual cleanup —
   * which only runs as a side effect of a poll — never fires. Without
   * this, a disabled feed's last-pushed cards (stocks-aapl showing a
   * frozen price while the feed is set to GOOG, say) just sit on the
   * badge forever, frozen, eating a slot out of the shared 12-card pool.
   * Called from server.mjs's feed-settings route on the enabled:true ->
   * false transition, so disabling is also the one moment a feed's whole
   * card set gets wiped, regardless of what its settings get narrowed to
   * afterward while it stays off.
   */
  async evictFeed(pluginId) {
    const owned = [...this.cardOwner.entries()]
      .filter(([, owner]) => owner === pluginId)
      .map(([id]) => id);
    if (owned.length === 0) return;

    updateConfig((c) => {
      for (const id of owned) {
        this.cardOwner.delete(id);
        if (c.cardOwner) delete c.cardOwner[id];
        if (c.cardOverrides) delete c.cardOverrides[id];
      }
    });

    const cfg = loadConfig();
    await this._removeIdsFromAllDevices(pluginId, owned, cfg);
    log.info(`[${pluginId}] feed disabled — removed card id(s): ${owned.join(', ')}`);
  }

  /**
   * Nexus 831d8e1a: run once at startup, before the scheduler's first
   * tick. cardOwner now survives a restart (constructor, above), which
   * covers a plugin that keeps running and simply stops pushing an id —
   * its own next poll's ownedBefore/_removeStaleIds catches that. It does
   * NOT cover an id whose owning feed is disabled (so it never polls to
   * notice) or an id that predates cardOwner tracking entirely (an older
   * plugin build's id, a hand-edited config) and so has no owner on
   * record at all. Cross-check GET /cards — the badge's own ground
   * truth — against which plugins are actually enabled right now, and
   * evict anything that looks like a host plugin's own card (matches a
   * registered plugin's `${id}-` prefix convention) but isn't backed by
   * an enabled plugin's ownership record.
   */
  async reconcileOrphans() {
    const cfg = loadConfig();
    // Nexus fc835411: each paired device gets its own GET /cards ground
    // truth and its own orphan list — one device's stale/pre-cardOwner id
    // has nothing to do with another's, and one unreachable device must
    // not stop this from cleaning up the rest.
    await Promise.allSettled(pairedDevices(cfg).map((device) => this._reconcileOrphansForDevice(device)));
  }

  async _reconcileOrphansForDevice(device) {
    let liveCards;
    try {
      liveCards = await getCards(device.host, device.port);
    } catch (e) {
      log.error(`startup reconcile: could not read GET /cards from device "${device.id}": ${e.message}`);
      return;
    }
    if (!Array.isArray(liveCards)) return;

    const orphans = [];
    // Nexus fc835411 (Codex P2): a curated device's (tiles !== null)
    // removal of some id can fail to reach the badge before a host
    // restart — devicePushedIds starts empty on every boot, so
    // _pushToDevices()'s normal per-push diff has nothing to compare
    // against and never notices the ghost. The owner-based orphan check
    // below can't catch it either: the id is usually still legitimately
    // owned by an enabled plugin, just excluded from THIS device's own
    // tile list. Reconciled separately, before that check, so the fix
    // never touches cardOwner/cardOverrides — other devices still showing
    // the same id depend on those staying put.
    const excludedHere = [];
    for (const card of liveCards) {
      const id = card && card.id;
      if (!id) continue;

      const matchesHostPrefix = [...this.plugins.values()].some((p) =>
        (p.cardIdPrefixes || [`${p.id}-`]).some((prefix) => id.startsWith(prefix)),
      );

      if (device.tiles !== null && !device.tiles.includes(id)) {
        if (matchesHostPrefix) excludedHere.push(id);
        continue;
      }

      const ownerId = this.cardOwner.get(id);
      const ownerPlugin = ownerId ? this.plugins.get(ownerId) : null;
      const ownerEnabled = ownerPlugin
        ? getFeedConfig(ownerId, { intervalSeconds: ownerPlugin.defaultIntervalSeconds }).enabled
        : false;
      if (ownerPlugin && ownerEnabled) continue; // that plugin's own first poll will settle it

      if (matchesHostPrefix) orphans.push(id);
    }

    if (excludedHere.length > 0) {
      try {
        const token = await getDeviceToken(device.id);
        await pushCardRemovals(device.host, device.port, excludedHere, { actionPort: this.actionPort, token });
        log.info(`startup reconcile: removed device "${device.id}"-excluded card id(s) not on its own curated tile list: ${excludedHere.join(', ')}`);
      } catch (e) {
        log.error(`startup reconcile: could not remove device-excluded id(s) from device "${device.id}": ${e.message}`);
      }
    }

    if (orphans.length === 0) return;

    updateConfig((c) => {
      for (const id of orphans) {
        this.cardOwner.delete(id);
        if (c.cardOwner) delete c.cardOwner[id];
        if (c.cardOverrides) delete c.cardOverrides[id];
      }
    });
    try {
      const token = await getDeviceToken(device.id);
      await pushCardRemovals(device.host, device.port, orphans, { actionPort: this.actionPort, token });
      log.info(`startup reconcile: removed orphan card id(s) from device "${device.id}": ${orphans.join(', ')}`);
    } catch (e) {
      log.error(`startup reconcile: gave up removing orphan id(s) from device "${device.id}" ${orphans.join(', ')}: ${e.message}`);
    }
  }

  /**
   * Called by action-server.mjs when the badge reports a tap on a
   * `type: 'button'` card. Routes to whichever plugin last pushed that
   * card id and calls its onAction(ctx, cardId), if it defines one.
   * Throws if the id is unknown or its owning plugin doesn't support
   * actions — the caller (action-server.mjs) turns that into an HTTP
   * error response.
   */
  async handleAction(cardId) {
    const pluginId = this.cardOwner.get(cardId);
    if (!pluginId) throw new Error(`No known card owner for id "${cardId}".`);
    const plugin = this.plugins.get(pluginId);
    if (!plugin || typeof plugin.onAction !== 'function') {
      throw new Error(`Plugin "${pluginId}" owns card "${cardId}" but has no onAction().`);
    }
    const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
    const ctx = {
      settings: feedCfg.settings || {},
      getSecret: (account) => getSecret(SERVICE, account),
    };
    await plugin.onAction(ctx, cardId);
    log.info(`[${pluginId}] action "${cardId}" handled.`);

    // Re-poll and push right away rather than leaving the tile on its
    // pre-tap value until the plugin's own schedule comes around (up to
    // 60s for Home Assistant) — Nexus ba0be49a: a tap should flip the
    // tile's state within about a second. Fire-and-forget: the badge is
    // waiting on this HTTP response for its own tap feedback, and that
    // round trip shouldn't block on a second poll+push cycle.
    this._poll(plugin, feedCfg, loadConfig()).catch((e) => {
      log.error(`[${pluginId}] post-action refresh poll failed: ${e.message}`);
    });
  }

  /**
   * Called by action-server.mjs's POST /edit — the badge-served layout
   * editor's (Nexus 281ee5a2) tap-to-edit-in-place, recolor, and delete,
   * relayed from the browser through the badge's own /tile-edit handler
   * and back here the same way a button tap reaches handleAction(). edit
   * is the browser's raw body minus `id`: `{ value?, color?, delete? }`.
   * Throws on an unknown id or an unsupported value edit — the caller
   * turns that into the HTTP status the badge's toast shows the buyer.
   */
  async handleEdit(cardId, edit) {
    const pluginId = this.cardOwner.get(cardId);
    if (!pluginId) throw new Error(`No known card owner for id "${cardId}".`);
    const plugin = this.plugins.get(pluginId);
    if (!plugin) throw new Error(`Plugin "${pluginId}" owns card "${cardId}" but is no longer loaded.`);

    if (edit.delete) {
      if (typeof plugin.removeCardValue === 'function') {
        const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
        const nextSettings = plugin.removeCardValue(feedCfg.settings || {}, cardId);
        if (!nextSettings) throw new Error(`Plugin "${pluginId}" has no editable slot for card "${cardId}".`);
        updateConfig((cfg) => { cfg.feeds[pluginId].settings = nextSettings; });
      } else {
        updateConfig((cfg) => {
          cfg.cardOverrides = cfg.cardOverrides || {};
          cfg.cardOverrides[cardId] = { ...cfg.cardOverrides[cardId], hidden: true };
        });
      }
    } else {
      if (edit.value !== undefined) {
        if (typeof plugin.editCardValue !== 'function') {
          throw new Error(`Plugin "${pluginId}" doesn't support editing card "${cardId}"'s value yet.`);
        }
        const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
        const nextSettings = plugin.editCardValue(feedCfg.settings || {}, cardId, edit.value);
        if (!nextSettings) throw new Error(`Plugin "${pluginId}" has no editable slot for card "${cardId}".`);
        updateConfig((cfg) => { cfg.feeds[pluginId].settings = nextSettings; });
      }
      if (edit.color !== undefined) {
        updateConfig((cfg) => {
          cfg.cardOverrides = cfg.cardOverrides || {};
          cfg.cardOverrides[cardId] = { ...cfg.cardOverrides[cardId], color: edit.color };
        });
      }
    }

    log.info(`[${pluginId}] edit "${cardId}" handled (${JSON.stringify(edit)}).`);

    // Nexus 05eaf268: a value edit's new id (e.g. stocks-aapl ->
    // stocks-msft) is a brand NEW card as far as the badge's /cards
    // upsert-only contract is concerned — nothing ever told the badge to
    // drop the old id, so every editCardValue() caller was leaving a
    // stale ghost tile behind. Same immediate refresh as handleAction(),
    // awaited here so the caller's own response reflects the edit; the
    // stale-id cleanup itself is now generic (Nexus cbadc3da) and lives in
    // _poll()/_removeStaleIds(), shared with the scheduled tick and every
    // other refresh path instead of being re-derived here.
    const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
    try {
      await this._poll(plugin, feedCfg, loadConfig());
    } catch (e) {
      log.error(`[${pluginId}] post-edit refresh poll failed: ${e.message}`);
    }
  }

  /**
   * Called by action-server.mjs's POST /add — the badge-served layout
   * editor's (Nexus 281ee5a2 slice 4) "+ Add" empty-slot flow, relayed
   * from the badge's /tile-add handler the same way a tap or edit reaches
   * handleAction()/handleEdit(). `value` is the buyer's raw input (a
   * symbol, a city name, etc.) — entirely plugin-specific, so this only
   * routes to `addCardValue(settings, value)` and persists what comes
   * back. Unlike editCardValue/removeCardValue there is no generic
   * fallback: adding a brand-new card has no id yet for a generic
   * override to key off, so a plugin that doesn't define addCardValue
   * simply doesn't support the add flow. addCardValue throws a message
   * meant for the buyer (e.g. "already have 3 symbols, remove one first")
   * on a rejected add; that propagates to the caller same as any other
   * failure here.
   */
  async handleAdd(pluginId, value) {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) throw new Error(`No such plugin: "${pluginId}".`);
    if (typeof plugin.addCardValue !== 'function') {
      throw new Error(`Plugin "${pluginId}" doesn't support adding cards yet.`);
    }
    const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
    const nextSettings = plugin.addCardValue(feedCfg.settings || {}, value);
    updateConfig((cfg) => { cfg.feeds[pluginId].settings = nextSettings; });

    log.info(`[${pluginId}] add "${value}" handled.`);

    // Same fire-and-forget immediate refresh as handleEdit()/handleMove()
    // — the new tile should show up on the layout page's own 2s /cards
    // poll without waiting for this plugin's normal schedule.
    this._poll(plugin, feedCfg, loadConfig()).catch((e) => {
      log.error(`[${pluginId}] post-add refresh poll failed: ${e.message}`);
    });
  }

  /**
   * Called by action-server.mjs's POST /move — the badge-served layout
   * editor's (Nexus 281ee5a2 slice 3) drag/reorder, relayed the same way
   * as handleEdit() above. `moves` is the browser's raw array verbatim:
   * [{ id, order }, ...], typically covering every card whose display
   * position changed as a result of one drag, which can span more than
   * one plugin's cards. Persisted the same generic, id-keyed way as
   * color/hidden (cfg.cardOverrides[id].order) so it survives independent
   * of which plugin owns the card, then every distinct owning plugin is
   * re-polled so its next push carries the new order values.
   */
  async handleMove(moves) {
    if (!Array.isArray(moves) || moves.length === 0) throw new Error('moves must be a non-empty array');
    const pluginIds = new Set();
    for (const m of moves) {
      if (!m || typeof m.id !== 'string' || !m.id) throw new Error('every move needs a non-empty id');
      if (typeof m.order !== 'number') throw new Error(`move for "${m.id}" needs a numeric order`);
      const pluginId = this.cardOwner.get(m.id);
      if (!pluginId) throw new Error(`No known card owner for id "${m.id}".`);
      pluginIds.add(pluginId);
    }

    updateConfig((cfg) => {
      cfg.cardOverrides = cfg.cardOverrides || {};
      for (const m of moves) {
        cfg.cardOverrides[m.id] = { ...cfg.cardOverrides[m.id], order: m.order };
      }
    });

    log.info(`move: ${moves.length} card(s) reordered, affecting plugin(s) ${[...pluginIds].join(', ')}.`);

    // Same fire-and-forget immediate refresh as handleAction()/handleEdit()
    // — the layout page's own 2s /cards poll should show the new order
    // without waiting for each plugin's normal schedule. A single drag can
    // touch cards from several plugins at once, so every distinct owner
    // gets re-polled, not just one.
    const cfg = loadConfig();
    for (const pluginId of pluginIds) {
      const plugin = this.plugins.get(pluginId);
      if (!plugin) continue;
      const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
      this._poll(plugin, feedCfg, cfg).catch((e) => {
        log.error(`[${pluginId}] post-move refresh poll failed: ${e.message}`);
      });
    }
  }

  /** Start the recurring per-feed poll loop, one independent interval per enabled feed. */
  start() {
    this.reschedule();
  }

  /**
   * Re-arm the recurring poll timer(s) and fire an immediate poll.
   *
   * With no `changedPluginId`, this is the whole-badge case (pairing, a
   * factory reset forgetting it) — every feed's poll target just changed,
   * so every feed is re-armed and polled right away, same as start().
   *
   * With a `changedPluginId` (every /api/feeds, /api/cards/add, /api/cards/
   * .../remove call site), only that one feed's timer is touched, and its
   * immediate poll is debounced (Nexus 4e6950de) — a burst of config
   * changes to the same feed collapses into one poll ~1s after the last
   * change, instead of one poll per change, and every OTHER enabled feed's
   * own timer/schedule is left alone entirely.
   */
  reschedule(changedPluginId) {
    if (!changedPluginId) {
      for (const t of this.timers.values()) clearInterval(t);
      this.timers.clear();
      for (const t of this.pendingPolls.values()) clearTimeout(t);
      this.pendingPolls.clear();
      for (const plugin of this.plugins.values()) this._armFeed(plugin, true);
      return;
    }
    const plugin = this.plugins.get(changedPluginId);
    if (!plugin) return;
    const existingTimer = this.timers.get(changedPluginId);
    if (existingTimer) clearInterval(existingTimer);
    this.timers.delete(changedPluginId);
    this._armFeed(plugin, false);
  }

  /** Re-arm one feed's recurring timer, then either poll it immediately or debounce that poll. */
  _armFeed(plugin, immediate) {
    const existingPending = this.pendingPolls.get(plugin.id);
    if (existingPending) clearTimeout(existingPending);
    this.pendingPolls.delete(plugin.id);

    const feedCfg = getFeedConfig(plugin.id, { intervalSeconds: plugin.defaultIntervalSeconds });
    if (!feedCfg.enabled) return;
    const intervalMs = Math.max(plugin.minIntervalSeconds || 1, feedCfg.intervalSeconds) * 1000;
    const tick = async () => {
      const status = this.status.get(plugin.id);
      status.nextPollAt = Date.now() + intervalMs;
      await this._poll(plugin, feedCfg, loadConfig());
    };
    this.timers.set(plugin.id, setInterval(tick, intervalMs));

    if (immediate) {
      tick(); // fire once immediately on (re)schedule rather than waiting a full interval
    } else {
      this.pendingPolls.set(plugin.id, setTimeout(() => {
        this.pendingPolls.delete(plugin.id);
        tick();
      }, RESCHEDULE_DEBOUNCE_MS));
    }
  }

  stop() {
    this.generation += 1;
    for (const t of this.timers.values()) clearInterval(t);
    this.timers.clear();
    for (const t of this.pendingPolls.values()) clearTimeout(t);
    this.pendingPolls.clear();
  }
}
