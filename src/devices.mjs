// Nexus fc835411 ("multiple desk consoles per home") — the Devices
// section's backend: discover/add/pair/rename/remove a badge, manage its
// own tile list and display settings. config-store.mjs holds the data
// shape (cfg.devices); badge-client.mjs is the only thing that talks to a
// badge over HTTP; plugin-runtime.mjs is the only thing that decides WHAT
// gets pushed. This module is the glue between a buyer's click and those
// three, plus the one piece none of them own: generating a fresh device id
// and deciding what counts as "already tracked, just reuse it" when a tile
// gets added.

import crypto from 'node:crypto';
import {
  exchangePairCode, setDeviceToken, deleteDeviceToken, getDeviceToken,
  getDeviceInfo, revokeDeviceToken, renameDevice as badgeRenameDevice,
  getSleepConfig, setSleepConfig, changeWifi as badgeChangeWifi,
  getWifiStatus as badgeGetWifiStatus, factoryReset as badgeFactoryReset,
} from './badge-client.mjs';
import { loadConfig, updateConfig, defaultDisplay, pairedDevices, getFeedConfig } from './config-store.mjs';
import { browse as mdnsBrowse } from './mdns.mjs';
import { log } from './logger.mjs';

const MAX_TILES_PER_DEVICE = 12;
const STATUS_TIMEOUT_MS = 2500;

export async function discoverDevices() {
  return mdnsBrowse('_badgeconsole._tcp.local', { timeoutMs: 3000 });
}

function slugify(name) {
  return String(name || '')
    .trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function freshDeviceId(cfg, name) {
  const base = slugify(name) || 'device';
  const taken = new Set(Object.keys(cfg.devices || {}));
  // "desk" is reserved for the migrated single-badge device — a new
  // device named literally "Desk" (or anything that slugifies to it)
  // still gets a disambiguated id, same as any other collision below.
  let candidate = base === 'desk' ? `${base}-2` : base;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  return candidate;
}

/**
 * GET /device + GET /sleep-config, both best-effort with a short timeout
 * — a device that's asleep/off-WiFi just reports unreachable, same as the
 * existing single-badge OTA/wifi-status routes already treat a dead
 * badge. Combined with PluginRuntime's own per-device push bookkeeping
 * (lastPushAt/lastError) into the one status object the Devices list and
 * detail screens both render from.
 */
/**
 * Display-tab form state, built from the console's own /sleep-config (Nexus
 * 7fe0b8ce). The host's stored `display` record is only a default for a
 * console paired before 0.1.24, so prefilling from it and then saving every
 * field overwrote the console's real night schedule. `reachable: false`
 * means the UI must not offer Save.
 */
export function displayFormFromLive(sleep) {
  if (!sleep) return { reachable: false, brightness: null, nightMode: null };
  return {
    reachable: true,
    brightness: sleep.brightnessPct ?? null,
    nightMode: {
      enabled: sleep.nightEnabled ?? false,
      startHour: sleep.nightStartHour ?? 22,
      endHour: sleep.nightEndHour ?? 7,
      dimPercent: sleep.nightDimPercent ?? 10,
      stayDimmed: sleep.nightStayDimmed ?? true,
    },
  };
}

export async function deviceStatus(device, runtime) {
  const token = await getDeviceToken(device.id);
  const pushStatus = runtime.getDeviceStatus(device.id);
  let info = null;
  let sleep = null;
  let connected = false;
  try {
    info = await getDeviceInfo(device.host, device.port, { timeoutMs: STATUS_TIMEOUT_MS, token });
    connected = true;
  } catch { /* unreachable — connected stays false */ }
  try {
    sleep = await getSleepConfig(device.host, device.port, { timeoutMs: STATUS_TIMEOUT_MS, token });
  } catch { /* same as above; brightness/night fields just stay null below */ }
  return {
    id: device.id,
    name: device.name,
    host: device.host,
    port: device.port,
    paired: device.paired,
    connected,
    firmwareVersion: info?.firmwareVersion || null,
    ip: info?.ip || device.host,
    lastPushAt: pushStatus.lastPushAt,
    lastError: pushStatus.lastError?.message || null,
    tileCount: device.tiles === null ? null : device.tiles.length,
    display: device.display || defaultDisplay(),
    liveSleepConfig: sleep,
    displayForm: displayFormFromLive(sleep),
  };
}

export async function listDevices(runtime) {
  const cfg = loadConfig();
  const devices = Object.values(cfg.devices || {});
  return Promise.all(devices.map((d) => deviceStatus(d, runtime)));
}

/**
 * The "Add a Device" flow's last step (Nexus fc835411 mockup screen 03):
 * exchange the badge's 6-digit pairing code for its token, same
 * exchangePairCode() the single-badge /api/badge/pair route already
 * uses, then persist a brand-new device record under a fresh id. Unlike
 * that legacy route, this never touches cfg.badge — "desk" stays exactly
 * what it always was.
 */
export async function pairNewDevice({ host, port, code, name }) {
  if (!host || !code) throw new Error('host and code are required');
  const exchange = await exchangePairCode(host, port || 80, code);
  if (!exchange.ok) {
    const err = new Error(exchange.reason);
    err.pairingRejected = true;
    throw err;
  }
  const cfg = loadConfig();
  const id = freshDeviceId(cfg, name || host);
  await setDeviceToken(id, exchange.token);
  const record = {
    id,
    name: (name && name.trim()) || host,
    host,
    port: port || 80,
    paired: true,
    tiles: [], // explicit empty — a brand-new device shows nothing until tiles are added/copied
    cardOverrides: {},
    display: defaultDisplay(),
    pairedAt: Date.now(),
  };
  updateConfig((c) => {
    c.devices = c.devices || {};
    c.devices[id] = record;
  });
  log.info(`Paired new device "${id}" (${name || host}) at ${host}:${port || 80}.`);
  return record;
}

function requireDevice(cfg, deviceId) {
  const device = cfg.devices?.[deviceId];
  if (!device) throw new Error(`No such device: "${deviceId}".`);
  return device;
}

export async function renameDevice(deviceId, name) {
  const trimmed = (name || '').trim();
  if (!trimmed) throw new Error('missing name');
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  updateConfig((c) => { c.devices[deviceId].name = trimmed; });
  // Best-effort: keep the badge's own mDNS name in sync too, same as the
  // legacy single-device /api/device route. A device that's unreachable
  // right now just keeps its old on-badge name until it's next seen —
  // the host's own record (what every list/detail screen reads) is
  // already updated above regardless.
  try {
    const token = await getDeviceToken(deviceId);
    await badgeRenameDevice(device.host, device.port, trimmed, { token });
  } catch (e) {
    log.error(`renameDevice("${deviceId}"): host record updated, but the badge rename failed: ${e.message}`);
  }
}

/**
 * "Removing a device revokes its token on the badge if reachable,
 * otherwise just forgets it" (ticket spec, verbatim). `runtime` is
 * optional only for test convenience — every real caller has one.
 */
export async function removeDevice(deviceId, runtime) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  const token = await getDeviceToken(deviceId);
  let revoked = false;
  if (token) {
    try {
      await revokeDeviceToken(device.host, device.port, { token });
      revoked = true;
    } catch (e) {
      log.info(`removeDevice("${deviceId}"): revoke not applied (${e.message}) — forgetting locally anyway.`);
    }
  }
  await deleteDeviceToken(deviceId);
  updateConfig((c) => {
    delete c.devices[deviceId];
    // "desk" is a live mirror of cfg.badge (config-store.mjs's
    // syncDeskFromLegacyBadge) — every loadConfig() re-derives it from
    // cfg.badge.host/port/paired, so deleting the entry above alone would
    // just have it reappear on the very next read. Clearing cfg.badge too
    // is what the pre-existing /api/factory-reset route already does for
    // the same reason.
    if (deviceId === 'desk') c.badge = { host: null, port: null, paired: false };
  });
  runtime?.forgetDevice?.(deviceId);
  log.info(`Removed device "${deviceId}"${revoked ? ' (token revoked on the badge)' : ' (forgotten locally only)'}.`);
  return { revoked };
}

/** Replaces `toDeviceId`'s tiles with a copy of `fromDeviceId`'s (mockup screen 04, "Copy tiles from another device"). */
export function copyTiles(fromDeviceId, toDeviceId, runtime) {
  const cfg = loadConfig();
  const from = requireDevice(cfg, fromDeviceId);
  requireDevice(cfg, toDeviceId);
  // `tiles === null` means "everything, unfiltered" (the pre-curation
  // legacy default — see deviceTileDetails()'s identical materialization),
  // not an empty device: copying "desk" before its first curation must
  // hand over its full effective set, not wipe the destination.
  const tiles = from.tiles === null ? [...runtime.cardOwner.keys()] : [...from.tiles];
  const overrides = {};
  for (const id of tiles) if (from.cardOverrides?.[id]) overrides[id] = { ...from.cardOverrides[id] };
  updateConfig((c) => {
    c.devices[toDeviceId].tiles = tiles;
    c.devices[toDeviceId].cardOverrides = overrides;
  });
  return { tiles };
}

export function reorderTiles(deviceId, orderedIds) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  const current = device.tiles === null ? [] : device.tiles;
  const sameSet = current.length === orderedIds.length && current.every((id) => orderedIds.includes(id));
  if (!sameSet) throw new Error('reordered list must contain exactly the same tiles as before');
  updateConfig((c) => { c.devices[deviceId].tiles = orderedIds; });
}

/**
 * The per-device "+ Add tile" route (mockup screen 07 — same picker as
 * the Card layout editor's Add-card flow, Nexus 281ee5a2, just scoped to
 * this device's own 12 tiles). `pluginId` + `value` for a multi-instance
 * feed (stocks/worldclock); `settings` for a single-instance feed's
 * first-ever enable (weather location, sports team — mirrors
 * server.mjs's existing /api/cards/add first branch).
 */
export async function addDeviceTile(deviceId, { pluginId, value, settings }, runtime) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  // Same materialization as copyTiles()/removeDeviceTile(): `tiles === null`
  // means "everything, unfiltered", not an empty slate — treating it as []
  // here would let the very first Add tile on a migrated Desk replace its
  // whole existing setup with just the one new feed's card(s).
  const currentTiles = device.tiles === null ? [...runtime.cardOwner.keys()] : device.tiles;
  const plugin = runtime.plugins.get(pluginId);
  if (!plugin) throw new Error(`No such feed: "${pluginId}".`);

  const before = new Set(
    [...runtime.cardOwner.entries()].filter(([, owner]) => owner === pluginId).map(([id]) => id),
  );
  const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
  let requestedId = null;

  if (!feedCfg.enabled) {
    updateConfig((c) => {
      const fc = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
      fc.enabled = true;
      if (settings && typeof settings === 'object') fc.settings = { ...fc.settings, ...settings };
      c.feeds[pluginId] = fc;
    });
    runtime.reschedule(pluginId);
  } else if (typeof plugin.addCardValue === 'function' && value) {
    // cardIdForValue() is a pure function of `value` (see stocks.mjs/
    // worldclock.mjs) — it names the SAME id whether the card already
    // exists or is about to be created, so it's the one and only id this
    // request is actually asking for. Resolving it after handleAdd() too
    // would risk grabbing some other id a concurrent request just minted.
    requestedId = typeof plugin.cardIdForValue === 'function' ? plugin.cardIdForValue(value) : null;
    if (!requestedId || !before.has(requestedId)) {
      await runtime.handleAdd(pluginId, value); // may throw a buyer-facing message (max reached, etc.) — propagate as-is
    }
  }
  // else: already enabled, no addCardValue (a bundle plugin like openclaw/
  // anthropic/openai) or no specific value given — nothing new to create,
  // just attach whichever of this plugin's existing card(s) this device
  // doesn't already have, below.

  // Ensure a poll has actually happened so any brand-new id(s) above are
  // in cardOwner and the device's eventual push reflects them right away,
  // rather than waiting out this plugin's normal interval.
  await runtime.runOnce(pluginId);
  const afterIds = [...runtime.cardOwner.entries()].filter(([, owner]) => owner === pluginId).map(([id]) => id);
  // A specific value was requested (requestedId set): attach only that one
  // id, never every other id this feed happens to produce — a feed with
  // several existing multi-instance cards (e.g. Tokyo + London worldclock)
  // must not pull in the ones nobody asked for just because they're also
  // "new to this device".
  const newIds = afterIds.filter((id) => !before.has(id));
  const idsToAttach = requestedId
    ? (currentTiles.includes(requestedId) ? [] : [requestedId])
    : (newIds.length > 0 ? newIds : afterIds).filter((id) => !currentTiles.includes(id));

  if (idsToAttach.length === 0) {
    throw new Error(requestedId
      ? 'This device already has that card.'
      : 'Nothing new to add — this device already has every card this feed produces.');
  }
  if (currentTiles.length + idsToAttach.length > MAX_TILES_PER_DEVICE) {
    throw new Error(`Not enough free tile slots on this device (need ${idsToAttach.length}, have ${MAX_TILES_PER_DEVICE - currentTiles.length}).`);
  }

  updateConfig((c) => {
    c.devices[deviceId].tiles = [...currentTiles, ...idsToAttach];
  });
  // The tile list just changed, so this device's own filtered push needs
  // recomputing — same immediate-refresh pattern every other mutation in
  // plugin-runtime.mjs already uses (handleAdd/handleEdit/handleMove).
  runtime.reschedule(pluginId);
  return { addedIds: idsToAttach };
}

/** Drops one card from a device's own tile list — the OTHER devices showing the same id are unaffected. */
export function removeDeviceTile(deviceId, cardId, runtime) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  // Same materialization as addDeviceTile()/copyTiles() — an uncurated
  // device (tiles === null) shows every card this process knows about, so
  // "remove" has to be able to find cardId among all of them, not [].
  const tiles = device.tiles === null ? [...runtime.cardOwner.keys()] : device.tiles;
  if (!tiles.includes(cardId)) throw new Error(`Device "${deviceId}" does not have tile "${cardId}".`);
  updateConfig((c) => {
    c.devices[deviceId].tiles = tiles.filter((id) => id !== cardId);
    if (c.devices[deviceId].cardOverrides) delete c.devices[deviceId].cardOverrides[cardId];
  });
  const pluginId = runtime.cardOwner.get(cardId);
  if (pluginId) runtime.reschedule(pluginId);
}

export function setDeviceTileColor(deviceId, cardId, color) {
  const cfg = loadConfig();
  requireDevice(cfg, deviceId);
  updateConfig((c) => {
    c.devices[deviceId].cardOverrides = c.devices[deviceId].cardOverrides || {};
    c.devices[deviceId].cardOverrides[cardId] = { ...c.devices[deviceId].cardOverrides[cardId], color };
  });
}

/**
 * Devices > Display tab: brightness + night-mode schedule (ticket:
 * "this matters for the bedside one"). Persists the buyer's intent on
 * this side AND pushes it live to the badge's /sleep-config (Nexus
 * 5532d64a + fc835411's nightDimPercent/nightStayDimmed) — best-effort;
 * an unreachable device just keeps the stale on-badge value until it's
 * next seen, same as every other remote-control route in this file.
 */
export async function setDeviceDisplay(deviceId, patch) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  const token = await getDeviceToken(deviceId);
  // Night-mode edits merge onto the console's live schedule, never the host's
  // stored default, and are refused while the console can't be read.
  let live = null;
  if (patch.nightMode) {
    try {
      live = await getSleepConfig(device.host, device.port, { timeoutMs: STATUS_TIMEOUT_MS, token });
    } catch (e) {
      return { applied: false, error: `Console unreachable, night mode not changed: ${e.message}` };
    }
  }
  const current = live ? { ...(device.display || defaultDisplay()), nightMode: displayFormFromLive(live).nightMode } : (device.display || defaultDisplay());
  const next = {
    brightness: patch.brightness !== undefined ? patch.brightness : current.brightness,
    nightMode: { ...current.nightMode, ...(patch.nightMode || {}) },
  };
  updateConfig((c) => { c.devices[deviceId].display = next; });

  const body = {};
  if (patch.brightness !== undefined) body.brightnessPct = patch.brightness;
  if (patch.nightMode) {
    if (patch.nightMode.enabled !== undefined) body.nightEnabled = patch.nightMode.enabled;
    if (patch.nightMode.startHour !== undefined) body.nightStartHour = patch.nightMode.startHour;
    if (patch.nightMode.endHour !== undefined) body.nightEndHour = patch.nightMode.endHour;
    if (patch.nightMode.dimPercent !== undefined) body.nightDimPercent = patch.nightMode.dimPercent;
    if (patch.nightMode.stayDimmed !== undefined) body.nightStayDimmed = patch.nightMode.stayDimmed;
  }
  if (Object.keys(body).length === 0) return { applied: true };
  try {
    await setSleepConfig(device.host, device.port, body, { token });
    return { applied: true };
  } catch (e) {
    return { applied: false, error: e.message };
  }
}

// stocks.mjs lowercases a symbol into its id (`stocks-${symbol.toLowerCase()}`)
// purely so ids are case-insensitive — a ticker reads wrong anywhere else
// ("Aapl"), so it's the one slug this upper-cases instead of title-casing.
function labelFromSlug(pluginId, slug) {
  if (pluginId === 'stocks') return slug.toUpperCase();
  return String(slug).replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Human-readable detail for each of a device's tiles (mockup screens 04/07's
 * tile grid) — derived from `runtime.cardOwner` + the `${pluginId}-${slug}`
 * id convention every multi-instance plugin's cardIdForValue() already
 * follows (see stocks.mjs/worldclock.mjs), rather than a live per-device
 * badge read. That keeps this working even while the device itself is
 * unreachable, same as every other list/status read in this file.
 *
 * `tiles === null` (the pre-curation default — see config-store.mjs's
 * syncDeskFromLegacyBadge) means "everything, unfiltered", so there's no
 * fixed id list to look up; this approximates it with every id this
 * process currently knows about (`cardOwner`'s full key set) and reports
 * `curated: false` so the caller can label it as such instead of a
 * buyer-curated list.
 */
export function deviceTileDetails(deviceId, runtime) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  const curated = device.tiles !== null;
  const ids = curated ? device.tiles : [...runtime.cardOwner.keys()];
  const tiles = ids.map((id) => {
    const pluginId = runtime.cardOwner.get(id) || null;
    const plugin = pluginId ? runtime.plugins.get(pluginId) : null;
    const prefix = pluginId ? `${pluginId}-` : null;
    const slug = prefix && id.startsWith(prefix) ? id.slice(prefix.length) : null;
    const label = plugin ? (slug ? `${plugin.label}: ${labelFromSlug(pluginId, slug)}` : plugin.label) : id;
    return { id, pluginId, label, color: device.cardOverrides?.[id]?.color || null };
  });
  return { curated, tiles };
}

/**
 * Devices > Advanced tab (mockup screen 06): the same Change-Wi-Fi/
 * factory-reset actions the legacy single-badge /api/wifi and
 * /api/factory-reset routes already offer for "desk", generalized to any
 * device's own host/port/token instead of always reading `cfg.badge`.
 */
export async function changeDeviceWifi(deviceId, ssid, password) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  const token = await getDeviceToken(deviceId);
  return badgeChangeWifi(device.host, device.port, ssid, password, { token });
}

export async function deviceWifiStatus(deviceId) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  const token = await getDeviceToken(deviceId);
  return badgeGetWifiStatus(device.host, device.port, { token });
}

/**
 * Unlike removeDevice() (which only revokes if reachable and otherwise
 * just forgets), this always attempts the badge's own wipe first — same
 * semantics as the legacy single-badge /api/factory-reset route, including
 * its explicitRejection-vs-drop distinction (a dropped connection is the
 * badge's expected success path, rebooting mid-response; an explicit
 * non-2xx means it's still up and said no) — and only forgets the device
 * locally in the former case, same as that route does for "desk".
 */
export async function factoryResetDevice(deviceId, runtime) {
  const cfg = loadConfig();
  const device = requireDevice(cfg, deviceId);
  const token = await getDeviceToken(deviceId);
  try {
    await badgeFactoryReset(device.host, device.port, { token });
  } catch (e) {
    if (e.explicitRejection) throw e;
    log.error(`Factory reset request for device "${deviceId}" may not have landed: ${e.message}`);
  }
  await deleteDeviceToken(deviceId);
  updateConfig((c) => {
    delete c.devices[deviceId];
    if (deviceId === 'desk') c.badge = { host: null, port: null, paired: false };
  });
  runtime?.forgetDevice?.(deviceId);
  log.info(`Factory reset device "${deviceId}" and forgot its local pairing.`);
}

export const __test__ = { freshDeviceId, slugify };
