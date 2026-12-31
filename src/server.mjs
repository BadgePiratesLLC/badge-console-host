#!/usr/bin/env node
// Entry point: starts the feed poller and the local config web page on
// 127.0.0.1. Deliberately not 0.0.0.0 — the config page holds
// pairing/credential controls and has no auth of its own, so it must never
// be reachable off this machine. See docs/DECISIONS.md.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sea from 'node:sea';
import { loadConfig, saveConfig, updateConfig, getFeedConfig } from './config-store.mjs';
import { setSecret, deleteSecret, hasSecret } from './credential-store.mjs';
import { exchangePairCode, setBadgeToken, getOtaStatus, checkBadgeForUpdate, triggerBadgeUpdate, getHaStatus, getCards, reorderHaEntities, removeHaEntity, changeWifi, getWifiStatus, getDeviceInfo, renameDevice, factoryReset } from './badge-client.mjs';
import { browse as mdnsBrowse } from './mdns.mjs';
import {
  discoverDevices, listDevices, pairNewDevice, renameDevice as renameDeviceRecord,
  removeDevice as removeDeviceRecord, copyTiles, reorderTiles, addDeviceTile,
  removeDeviceTile, setDeviceTileColor, setDeviceDisplay, deviceTileDetails,
  changeDeviceWifi, deviceWifiStatus, factoryResetDevice,
} from './devices.mjs';
import * as desk from './desktops.mjs';
import * as conOta from './console-ota.mjs';
import { PluginRuntime } from './plugin-runtime.mjs';
import { start as startActionServer } from './action-server.mjs';
import { start as startSleepTelemetry, stop as stopSleepTelemetry } from './sleep-telemetry.mjs';
import { log } from './logger.mjs';
import { checkForSelfUpdate, getCachedSelfUpdateStatus } from './self-update-check.mjs';
import VERSION from './version.mjs';

import * as openclaw from './plugins/openclaw.mjs';
import * as anthropic from './plugins/anthropic.mjs';
import * as openai from './plugins/openai.mjs';
import * as stocks from './plugins/stocks.mjs';
import * as sports from './plugins/sports.mjs';
import * as weather from './plugins/weather.mjs';
import * as homeassistant from './plugins/homeassistant.mjs';
import * as worldclock from './plugins/worldclock.mjs';

// esbuild empties out import.meta (see scripts/build-sea.mjs) when
// bundling this file to CJS for the SEA build, so fileURLToPath(undefined)
// would throw at module-load time there. __dirname/WEB_DIR are only ever
// consulted by serveStatic()'s non-SEA fallback branch, which the SEA
// build never reaches (sea.isSea() is true there) — the catch just needs
// to not throw, not produce a meaningful path, for that build.
let __dirname;
try {
  __dirname = path.dirname(fileURLToPath(import.meta.url));
} catch {
  __dirname = process.cwd();
}
const WEB_DIR = path.join(__dirname, 'web');
const SERVICE = 'badge-console-host';
const ACTION_PORT = Number(process.env.BADGE_CONSOLE_ACTION_PORT || 4174);

const PLUGINS = [openclaw, anthropic, openai, stocks, sports, weather, homeassistant, worldclock];
export const runtime = new PluginRuntime(PLUGINS, { actionPort: ACTION_PORT });

let actionServer = null;

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
  res.end(buf);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (rel.includes('..')) { res.writeHead(403); res.end(); return true; }
  const ext = path.extname(rel);

  // A SEA binary doesn't have web/ sitting on disk next to it (a SEA
  // doesn't follow fs reads out of the single file any more than it
  // follows imports) — scripts/build-sea.mjs embeds these as SEA assets
  // instead, so serve from there when running as one.
  if (sea.isSea()) {
    let data;
    try { data = sea.getAsset(`web/${rel}`); } catch { return false; }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(Buffer.from(data));
    return true;
  }

  const filePath = path.join(WEB_DIR, rel);
  if (!filePath.startsWith(WEB_DIR)) { res.writeHead(403); res.end(); return true; }
  if (!fs.existsSync(filePath)) return false;
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

// Nexus 831d8e1a item 3: the host's own homeassistant plugin and the
// badge's firmware-direct /ha-config list are two independent paths that
// can watch the same HA entity with no warning between them — that's
// where the Bookshelf x3 / office temp x2 duplicates traced back to (PR
// #29's cleanup only dedupes within one source). Best-effort: a badge
// that's unpaired, unreachable, or running firmware without /ha-status
// just reports no overlap rather than failing the whole /api/state call.
async function findHaOverlap(cfg) {
  if (!cfg.badge.paired || !cfg.badge.host) return [];
  const haFeed = getFeedConfig('homeassistant', { intervalSeconds: homeassistant.defaultIntervalSeconds });
  const hostEntities = [haFeed.settings.stateEntityId, haFeed.settings.actionEntityId].filter(Boolean);
  if (hostEntities.length === 0) return [];
  try {
    const status = await getHaStatus(cfg.badge.host, cfg.badge.port);
    const firmwareEntities = new Set((status.entities || []).map((e) => e.id));
    return hostEntities.filter((id) => firmwareEntities.has(id));
  } catch {
    return [];
  }
}

// Nexus a82205d6 Codex review: the homeassistant feed can be turned on
// from two save paths now — the Feeds page's POST /api/feeds/homeassistant
// and the Cards page's POST /api/cards/add — and only the first one ran
// this check, so the add-card picker could still create the exact
// badge/host double-watch this ticket is meant to stop. Both call sites
// share this instead of each carrying their own copy.
async function rejectHaOverlap(cfg, nextSettings, willBeEnabled) {
  if (!cfg.badge.paired || !cfg.badge.host || !willBeEnabled) return null;
  const candidateEntities = [nextSettings.stateEntityId, nextSettings.actionEntityId].filter(Boolean);
  if (candidateEntities.length === 0) return null;
  try {
    const status = await getHaStatus(cfg.badge.host, cfg.badge.port);
    const firmwareEntities = new Set((status.entities || []).map((e) => e.id));
    const clash = candidateEntities.find((id) => firmwareEntities.has(id));
    if (clash) {
      return `"${clash}" is already watched directly by the badge's own Home Assistant connection — using it here would create a duplicate card. Pick a different entity, or remove it from the badge's own HA setup first.`;
    }
  } catch {
    // unreachable / older firmware without /ha-status — fall through
  }
  return null;
}

// Nexus ae06dfe9 (Codex PR #6 P2): this page has no auth of its own (see
// the file-header comment) — it relies entirely on only being reachable at
// 127.0.0.1. That stops a remote attacker but not a CSRF one: without this
// check, any site the user has open in a tab can POST an HTML form straight
// to a state-changing route like /api/badge/ota-update and it just works,
// no confirmation shown. Browsers always attach Origin to cross-site
// requests (including plain <form> POSTs); same-origin requests from this
// app's own page get it too but it naturally matches Host, so the check is
// a no-op for legitimate traffic. A request with no Origin header at all
// (curl, action-server.mjs's own internal calls) is not a cross-site
// browser request, so there is nothing to validate.
function originIsTrusted(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

async function handleApi(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD' && !originIsTrusted(req)) {
    return sendJson(res, 403, { error: 'cross-origin request rejected' });
  }

  // --- Plugins / feeds ---
  if (pathname === '/api/state' && req.method === 'GET') {
    const cfg = loadConfig();
    const plugins = runtime.listPlugins();
    const status = runtime.getStatus();
    const withCreds = [];
    for (const p of plugins) {
      const feedCfg = getFeedConfig(p.id, { intervalSeconds: p.defaultIntervalSeconds });
      const credState = {};
      for (const cred of p.credentialsSchema) credState[cred.account] = await hasSecret(SERVICE, cred.account);
      withCreds.push({ ...p, config: feedCfg, status: status[p.id], credentials: credState });
    }
    const haOverlap = await findHaOverlap(cfg);
    return sendJson(res, 200, { feeds: withCreds, badge: { host: cfg.badge.host, port: cfg.badge.port, paired: cfg.badge.paired }, version: VERSION, haOverlap });
  }

  // --- Cards (Nexus a82205d6): the one list Kevin actually wants — every
  // card as it exists on the console right now, in console order, instead
  // of the Feeds page's per-plugin settings view. Read straight off the
  // badge's own GET /cards (ground truth, same call reconcileOrphans()
  // uses) rather than re-deriving it from this host's config, so "what's
  // shown matches the list" (AC5) is true by construction — there is no
  // separate host-side notion of the card list to drift out of sync.
  //
  // A card with no `ownerId` (cardOwner has no entry for its id) is one
  // the badge watches directly over its own Home Assistant connection
  // (POST /ha-config, provisioned outside this app entirely — see
  // findHaOverlap()'s header comment). This app has no settings for it and
  // can't re-point which entity it shows, but it CAN still move/remove it
  // (Nexus 3d4086d4 item 6) via the badge's own POST /ha-config/reorder and
  // /ha-config/remove, rather than the cardOwner-mediated relay every other
  // card uses — see removeScope: 'ha-direct' below and the reorder/remove
  // handlers that branch on it.
  if (pathname === '/api/cards' && req.method === 'GET') {
    const cfg = loadConfig();
    if (!cfg.badge.paired || !cfg.badge.host) {
      return sendJson(res, 200, { cards: [], paired: false });
    }
    let liveCards;
    try {
      liveCards = await getCards(cfg.badge.host, cfg.badge.port);
    } catch (e) {
      return sendJson(res, 502, { error: `Could not reach the badge: ${e.message}` });
    }
    if (!Array.isArray(liveCards)) liveCards = [];
    const cards = liveCards
      .filter((c) => c && c.id)
      .map((c) => {
        const ownerId = runtime.cardOwner.get(c.id) || null;
        const plugin = ownerId ? PLUGINS.find((p) => p.id === ownerId) : null;
        return {
          id: c.id,
          title: c.title || c.id,
          subtitle: c.subtitle || '',
          value: c.value,
          unit: c.unit,
          type: c.type,
          icon: c.icon,
          order: typeof c.order === 'number' ? c.order : 0,
          ownerId,
          ownerLabel: plugin ? plugin.label : null,
          // A single-instance plugin (weather, sports, openai, ...) has no
          // removeCardValue — its one card only goes away by disabling the
          // whole feed, same effect, different lever (see POST
          // /api/cards/:id/remove below). An unowned card is HA-direct —
          // removable/reorderable via the badge's own /ha-config routes,
          // not this app's cardOwner relay (Nexus 3d4086d4 item 6).
          removable: !!plugin || !ownerId,
          removeScope: plugin ? (typeof plugin.removeCardValue === 'function' ? 'instance' : 'feed') : !ownerId ? 'ha-direct' : null,
          reorderable: !!plugin || !ownerId,
        };
      })
      .sort((a, b) => a.order - b.order);
    return sendJson(res, 200, { cards, paired: true });
  }

  // Drag/reorder or up-down buttons from the app's own Cards list — the
  // exact same handleMove() the badge-served layout editor's drag relay
  // calls (Nexus 281ee5a2 slice 3, action-server.mjs's POST /move), just
  // invoked directly instead of over the LAN/token-gated channel since
  // this call already originates from the trusted localhost config page.
  // Persists to cfg.cardOverrides and re-pushes immediately — no badge
  // reboot involved either way.
  if (pathname === '/api/cards/reorder' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!Array.isArray(body.moves) || body.moves.length === 0) {
      return sendJson(res, 400, { error: 'missing moves array' });
    }
    const validMoves = body.moves.filter((m) => m && typeof m.id === 'string' && typeof m.order === 'number');
    // Owned cards go through handleMove() (cardOverrides, re-push);
    // HA-direct cards (no cardOwner entry — Nexus 3d4086d4 item 6) go
    // straight to the badge's own /ha-config/reorder, since there's no
    // owning plugin for handleMove() to re-poll/push through.
    const ownedMoves = validMoves.filter((m) => runtime.cardOwner.has(m.id));
    const haMoves = validMoves.filter((m) => !runtime.cardOwner.has(m.id));
    if (ownedMoves.length === 0 && haMoves.length === 0) {
      return sendJson(res, 400, { error: 'no valid moves (need {id, order} pairs)' });
    }
    try {
      if (ownedMoves.length > 0) await runtime.handleMove(ownedMoves);
      if (haMoves.length > 0) {
        const cfg = loadConfig();
        if (!cfg.badge.paired || !cfg.badge.host) {
          return sendJson(res, 502, { ok: false, error: 'Badge is not paired — cannot reorder its HA-direct cards.' });
        }
        await reorderHaEntities(cfg.badge.host, cfg.badge.port, haMoves);
      }
      return sendJson(res, 200, { ok: true, moved: ownedMoves.length + haMoves.length });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message });
    }
  }

  // Remove a card: stocks/HA-entity/world-clock/sports instances with
  // their own removeCardValue drop just that one slot (handleEdit's
  // existing delete path); everything else is a single-card feed, where
  // "remove this card" and "turn the feed off" are the same action — same
  // enabled:false + evictFeed() the Feeds page's own toggle already uses,
  // so the removal is immediate and (persisted in cfg.feeds[x].enabled /
  // cfg.cardOverrides) survives a host restart either way.
  if (pathname.match(/^\/api\/cards\/[^/]+\/remove$/) && req.method === 'POST') {
    const cardId = decodeURIComponent(pathname.split('/')[3]);
    const pluginId = runtime.cardOwner.get(cardId);
    if (!pluginId) {
      // HA-direct card (Nexus 3d4086d4 item 6) — no owning plugin, so drop
      // it straight off the badge's own watch list via /ha-config/remove
      // instead of this app's cardOwner-mediated removeCardValue/evictFeed
      // path, which has nothing to act on here.
      const cfg = loadConfig();
      if (!cfg.badge.paired || !cfg.badge.host) {
        return sendJson(res, 502, { ok: false, error: 'Badge is not paired — cannot remove its HA-direct card.' });
      }
      try {
        await removeHaEntity(cfg.badge.host, cfg.badge.port, cardId);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: e.message });
      }
    }
    const plugin = PLUGINS.find((p) => p.id === pluginId);
    if (!plugin) return sendJson(res, 404, { error: 'no such plugin' });
    try {
      if (typeof plugin.removeCardValue === 'function') {
        await runtime.handleEdit(cardId, { delete: true });
      } else {
        updateConfig((cfg) => {
          const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
          feedCfg.enabled = false;
          cfg.feeds[pluginId] = feedCfg;
        });
        runtime.reschedule(pluginId);
        await runtime.evictFeed(pluginId);
      }
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message });
    }
  }

  // Add a card: pick a feed type (weather, sports team, stock, HA entity,
  // OpenAI, clock, ...) and its settings (Nexus a82205d6, folding in
  // 281ee5a2's add-card flow for the app's own UI rather than the badge-
  // served layout editor). A feed with no card yet gets enabled with the
  // submitted settings — the same effect as flipping it on from the Feeds
  // page, just from this form. A feed that already has its one card only
  // accepts a second instance if its plugin supports addCardValue (stocks,
  // worldclock); everything else is single-instance by design and this
  // just says so rather than silently doing nothing.
  if (pathname === '/api/cards/add' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const { pluginId, value, settings } = body;
    const plugin = PLUGINS.find((p) => p.id === pluginId);
    if (!plugin) return sendJson(res, 404, { error: 'no such feed' });
    const feedCfg = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });

    if (!feedCfg.enabled) {
      if (pluginId === 'homeassistant') {
        const cfg = loadConfig();
        const nextSettings = { ...feedCfg.settings, ...(settings && typeof settings === 'object' ? settings : {}) };
        const overlapError = await rejectHaOverlap(cfg, nextSettings, true);
        if (overlapError) return sendJson(res, 409, { error: overlapError });
      }
      updateConfig((cfg) => {
        const fc = getFeedConfig(pluginId, { intervalSeconds: plugin.defaultIntervalSeconds });
        fc.enabled = true;
        if (settings && typeof settings === 'object') fc.settings = { ...fc.settings, ...settings };
        cfg.feeds[pluginId] = fc;
      });
      runtime.reschedule(pluginId);
      return sendJson(res, 200, { ok: true });
    }

    if (typeof plugin.addCardValue !== 'function') {
      return sendJson(res, 400, { error: `${plugin.label} is already on your console — edit it in the list instead of adding another.` });
    }
    if (typeof value !== 'string' || !value) {
      return sendJson(res, 400, { error: 'missing value' });
    }
    try {
      await runtime.handleAdd(pluginId, value);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // --- Self-update (Nexus b1ad1a04): check GitHub Releases for this app's
  // own latest version, prompt-only — see docs/DECISIONS.md. ---
  if (pathname === '/api/self/update-status' && req.method === 'GET') {
    return sendJson(res, 200, await checkForSelfUpdate(VERSION));
  }

  if (pathname === '/api/self/update-check' && req.method === 'POST') {
    try {
      const result = await checkForSelfUpdate(VERSION, { force: true });
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  if (pathname.match(/^\/api\/feeds\/[\w-]+$/) && req.method === 'POST') {
    const feedId = pathname.split('/').pop();
    const plugin = PLUGINS.find((p) => p.id === feedId);
    if (!plugin) return sendJson(res, 404, { error: 'no such feed' });
    const body = await readJsonBody(req);

    // Nexus a82205d6: block a NEW HA double-watch at save time instead of
    // only warning about one that already happened — findHaOverlap()'s
    // banner (Nexus 831d8e1a item 3) tells the buyer after the fact that
    // the badge's own /ha-config direct watch collides with this feed, but
    // never stops the save that caused it. That passive warning is the
    // actual root cause this ticket traced Kevin's "Bookshelf x3 / office
    // temp x2" complaint to — the badge was never told to watch an entity
    // once instead of twice. Best-effort: never blocks a save just because
    // the badge is unreachable or on older firmware without /ha-status.
    if (feedId === 'homeassistant' && (body.enabled || body.settings)) {
      const cfg = loadConfig();
      const current = getFeedConfig('homeassistant', { intervalSeconds: plugin.defaultIntervalSeconds });
      const nextSettings = { ...current.settings, ...(body.settings || {}) };
      const willBeEnabled = typeof body.enabled === 'boolean' ? body.enabled : current.enabled;
      const overlapError = await rejectHaOverlap(cfg, nextSettings, willBeEnabled);
      if (overlapError) return sendJson(res, 409, { error: overlapError });
    }

    const wasEnabled = getFeedConfig(feedId, { intervalSeconds: plugin.defaultIntervalSeconds }).enabled;
    updateConfig((cfg) => {
      const feedCfg = getFeedConfig(feedId, { intervalSeconds: plugin.defaultIntervalSeconds });
      if (typeof body.enabled === 'boolean') feedCfg.enabled = body.enabled;
      if (typeof body.intervalSeconds === 'number') {
        feedCfg.intervalSeconds = Math.max(plugin.minIntervalSeconds || 1, body.intervalSeconds);
      }
      if (typeof body.order === 'number') feedCfg.order = body.order;
      if (body.settings && typeof body.settings === 'object') {
        feedCfg.settings = { ...feedCfg.settings, ...body.settings };
      }
      cfg.feeds[feedId] = feedCfg;
    });
    runtime.reschedule(feedId);
    // Nexus 831d8e1a: disabling a feed stops its polling, which is the
    // only thing that would otherwise notice and clean up its cards — so
    // the disable itself has to be the thing that evicts them.
    if (wasEnabled && body.enabled === false) {
      await runtime.evictFeed(feedId);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname.match(/^\/api\/feeds\/[\w-]+\/test$/) && req.method === 'POST') {
    const feedId = pathname.split('/')[3];
    try {
      const result = await runtime.runOnce(feedId);
      return sendJson(res, result.ok ? 200 : 502, result);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/feeds\/[\w-]+\/credential$/) && req.method === 'POST') {
    const feedId = pathname.split('/')[3];
    const plugin = PLUGINS.find((p) => p.id === feedId);
    if (!plugin) return sendJson(res, 404, { error: 'no such feed' });
    const body = await readJsonBody(req);
    if (!body.account || !plugin.credentialsSchema.some((c) => c.account === body.account)) {
      return sendJson(res, 400, { error: 'unknown credential account for this feed' });
    }
    if (typeof body.value !== 'string' || body.value.length === 0) {
      return sendJson(res, 400, { error: 'missing value' });
    }
    const result = await setSecret(SERVICE, body.account, body.value);
    return sendJson(res, 200, result);
  }

  if (pathname.match(/^\/api\/feeds\/[\w-]+\/credential$/) && req.method === 'DELETE') {
    const feedId = pathname.split('/')[3];
    const plugin = PLUGINS.find((p) => p.id === feedId);
    if (!plugin) return sendJson(res, 404, { error: 'no such feed' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const account = url.searchParams.get('account');
    if (!account || !plugin.credentialsSchema.some((c) => c.account === account)) {
      return sendJson(res, 400, { error: 'unknown credential account for this feed' });
    }
    await deleteSecret(SERVICE, account);
    return sendJson(res, 200, { ok: true });
  }

  // --- Badge pairing ---
  if (pathname === '/api/badge/discover' && req.method === 'GET') {
    const results = await mdnsBrowse('_badgeconsole._tcp.local', { timeoutMs: 3000 });
    return sendJson(res, 200, { results });
  }

  if (pathname === '/api/badge/pair' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const { host, port, code } = body;
    if (!host || !code) return sendJson(res, 400, { error: 'host and code are required' });
    const exchange = await exchangePairCode(host, port || 80, code);
    if (!exchange.ok) {
      log.error(`Pairing with ${host}:${port || 80} failed: ${exchange.reason}`);
      return sendJson(res, 502, { ok: false, error: exchange.reason });
    }
    await setBadgeToken(exchange.token);
    updateConfig((cfg) => {
      cfg.badge = { host, port: port || 80, paired: true };
    });
    runtime.reschedule();
    log.info(`Paired with badge at ${host}:${port || 80}.`);
    return sendJson(res, 200, { ok: true });
  }

  // --- Badge OTA (Nexus ad98fbf6) — remote "check/apply update now" for
  // the one paired badge, token-gated the same way /cards is (see
  // badge-client.mjs). Jared: "ends Kevin power-cycling for every
  // release." ---
  if (pathname === '/api/badge/ota-status' && req.method === 'GET') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    try {
      const status = await getOtaStatus(cfg.badge.host, cfg.badge.port);
      return sendJson(res, 200, status);
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  if (pathname === '/api/badge/ota-check' && req.method === 'POST') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    try {
      const result = await checkBadgeForUpdate(cfg.badge.host, cfg.badge.port);
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  if (pathname === '/api/badge/ota-update' && req.method === 'POST') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    try {
      const result = await triggerBadgeUpdate(cfg.badge.host, cfg.badge.port);
      log.info(`Badge OTA update verified for ${cfg.badge.host}:${cfg.badge.port}: ${result.previousVersion} -> ${result.currentVersion}${result.restarted ? ' (badge restarted mid-response)' : ''}.`);
      return sendJson(res, 200, result);
    } catch (e) {
      log.error(`Badge OTA update failed for ${cfg.badge.host}:${cfg.badge.port}: ${e.message}`);
      return sendJson(res, 502, { ok: false, error: e.message });
    }
  }

  // --- Device name + Wi-Fi change + factory reset (Nexus 4c522109) ---
  // "Devices > Desk > Change Wi-Fi" / "Devices > rename" from the ticket
  // spec — this app only ever manages the one paired badge today (the
  // multi-device "Devices" list is fc835411, not yet landed), so these
  // routes act on cfg.badge directly, the same way every /api/badge/*
  // route above does.

  if (pathname === '/api/device' && req.method === 'GET') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    try {
      const info = await getDeviceInfo(cfg.badge.host, cfg.badge.port);
      return sendJson(res, 200, info);
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  if (pathname === '/api/device' && req.method === 'POST') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    const body = await readJsonBody(req);
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return sendJson(res, 400, { error: 'missing name' });
    }
    try {
      await renameDevice(cfg.badge.host, cfg.badge.port, body.name.trim());
      log.info(`Renamed badge at ${cfg.badge.host}:${cfg.badge.port} to "${body.name.trim()}".`);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message });
    }
  }

  // Kicks off the badge's own async connect/rollback (WiFiChangeManager —
  // see QACode_27's UsageServer.cpp) and returns as soon as the badge
  // acknowledges, not once the change resolves — the UI polls
  // /api/wifi-status for that. Never logs the submitted password.
  if (pathname === '/api/wifi' && req.method === 'POST') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    const body = await readJsonBody(req);
    if (typeof body.ssid !== 'string' || !body.ssid) {
      return sendJson(res, 400, { error: 'missing ssid' });
    }
    const result = await changeWifi(cfg.badge.host, cfg.badge.port, body.ssid, body.password || '');
    if (!result.ok) {
      log.error(`Wi-Fi change request for ${cfg.badge.host}:${cfg.badge.port} (ssid "${body.ssid}") failed: ${result.reason}`);
      return sendJson(res, 502, { ok: false, error: result.reason });
    }
    if (result.unconfirmed) {
      log.info(`Wi-Fi change sent to ${cfg.badge.host}:${cfg.badge.port} (ssid "${body.ssid}"); badge dropped the link before acking, polling /wifi-status for the outcome.`);
      return sendJson(res, 202, { ok: true, unconfirmed: true });
    }
    log.info(`Wi-Fi change requested for ${cfg.badge.host}:${cfg.badge.port}: trying ssid "${body.ssid}".`);
    return sendJson(res, 202, { ok: true });
  }

  if (pathname === '/api/wifi-status' && req.method === 'GET') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    try {
      const status = await getWifiStatus(cfg.badge.host, cfg.badge.port);
      return sendJson(res, 200, status);
    } catch (e) {
      // Nexus 4c522109: a badge that just switched to a different network
      // than the one this host is on will drop this request entirely —
      // that's expected, not an error the UI should alarm on. The UI's own
      // poll loop already distinguishes "unreachable" from a real badge-
      // reported state.
      return sendJson(res, 502, { error: e.message });
    }
  }

  // Irreversible — the ticket's own UI (web/app.js) runs its own type-to-
  // confirm step before ever calling this; `confirm:true` here is just
  // this route's own guard against a stray/accidental call, same as the
  // badge's own POST /factory-reset.
  if (pathname === '/api/factory-reset' && req.method === 'POST') {
    const cfg = loadConfig();
    if (!cfg.badge.paired) return sendJson(res, 409, { error: 'badge is not paired yet' });
    const body = await readJsonBody(req);
    if (body.confirm !== true) {
      return sendJson(res, 400, { error: 'missing {"confirm":true} — this action is irreversible' });
    }
    // Captured before updateConfig() below mutates cfg.badge in place —
    // otherwise the log line after it would report the just-cleared
    // null/null instead of which badge this actually was.
    const { host: resetHost, port: resetPort } = cfg.badge;
    try {
      await factoryReset(resetHost, resetPort);
    } catch (e) {
      if (e.explicitRejection) {
        // The badge is still up and explicitly said no (bad token,
        // malformed body) — unlike a connection drop/timeout, this is NOT
        // the expected "it rebooted mid-response" success shape. Surface
        // the failure and leave pairing intact; forgetting it here would
        // tell the user their badge was wiped when it wasn't.
        log.error(`Factory reset request for ${resetHost}:${resetPort} was rejected by the badge: ${e.message}`);
        return sendJson(res, 502, { error: e.message });
      }
      // The badge replies 200 then reboots mid-connection on its own
      // success path (same shape as /ota-update) — a drop/abort here is
      // expected, not a failure.
      log.error(`Factory reset request for ${resetHost}:${resetPort} may not have landed: ${e.message}`);
    }
    // The badge is wiping its own pairing token as part of this — forget
    // it on this side too, or the next push would just 401 forever against
    // a token the badge no longer has.
    updateConfig((c) => {
      c.badge = { host: null, port: null, paired: false };
    });
    runtime.reschedule();
    log.info(`Factory reset requested for ${resetHost}:${resetPort} — forgetting local pairing.`);
    return sendJson(res, 200, { ok: true });
  }

  // --- Devices (Nexus fc835411): multiple paired badges per home, each
  // with its own tiles/display. "desk" is the migrated single-badge
  // device and keeps working through every /api/badge/*, /api/device,
  // /api/wifi, /api/factory-reset route above unchanged — these routes
  // are additive, for the new Devices list/detail screens only. ---


  // --- Named desktops (Nexus 799184b1). Every write is refused for Kevin's own
  // console and for real consoles until cfg.desktopSendEnabled (desktops.mjs). ---
  const deskFail = (e) => sendJson(res, /no such/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });

  if (pathname === '/api/consoles' && req.method === 'GET') {
    const out = [];
    for (const d of Object.values(loadConfig().devices || {})) {
      const s = await desk.desktopStatus(d);
      out.push({ ...s, name: d.name, host: d.host });
    }
    return sendJson(res, 200, { consoles: out, desktops: desk.listDesktops() });
  }
  if (pathname === '/api/desktops/known-tiles' && req.method === 'GET') {
    const tiles = [...runtime.cardOwner.entries()].map(([id, owner]) => {
      const plugin = runtime.plugins.get(owner);
      const slug = id.startsWith(`${owner}-`) ? id.slice(owner.length + 1) : null;
      const pretty = slug ? slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : null;
      return { id, label: plugin ? (pretty ? `${plugin.label}: ${pretty}` : plugin.label) : id };
    });
    return sendJson(res, 200, { tiles });
  }
  if (pathname === '/api/desktops' && req.method === 'GET') return sendJson(res, 200, { desktops: desk.listDesktops() });
  if (pathname === '/api/desktops' && req.method === 'POST') {
    try { return sendJson(res, 200, { ok: true, desktop: desk.saveDesktop(await readJsonBody(req)) }); } catch (e) { return deskFail(e); }
  }
  if (pathname === '/api/desktops/import' && req.method === 'POST') {
    try { return sendJson(res, 200, { ok: true, desktop: desk.importDesktop(await readJsonBody(req)) }); } catch (e) { return deskFail(e); }
  }
  if (pathname.match(/^\/api\/desktops\/[^/]+(\/(copy|rename|export))?$/)) {
    const [, , , id, action] = pathname.split('/');
    try {
      if (req.method === 'DELETE' && !action) { desk.deleteDesktop(id); return sendJson(res, 200, { ok: true }); }
      if (req.method === 'GET' && !action) return sendJson(res, 200, { desktop: desk.getDesktop(id) });
      if (req.method === 'GET' && action === 'export') return sendJson(res, 200, desk.exportDesktop(id));
      if (req.method === 'POST' && action === 'copy') return sendJson(res, 200, { ok: true, desktop: desk.copyDesktop(id, (await readJsonBody(req)).name) });
      if (req.method === 'POST' && action === 'rename') return sendJson(res, 200, { ok: true, desktop: desk.renameDesktop(id, (await readJsonBody(req)).name) });
    } catch (e) { return deskFail(e); }
  }
  if (pathname.match(/^\/api\/devices\/[^/]+\/ota\/(status|check|update)$/)) {
    const [, , , deviceId, , action] = pathname.split('/');
    try {
      if (req.method === 'GET' && action === 'status') return sendJson(res, 200, await conOta.consoleOtaStatus(deviceId));
      if (req.method === 'POST' && action === 'check') return sendJson(res, 200, await conOta.consoleOtaCheck(deviceId));
      if (req.method === 'POST' && action === 'update') return sendJson(res, 200, await conOta.consoleOtaUpdate(deviceId, { confirm: (await readJsonBody(req)).confirm === true }));
    } catch (e) { return deskFail(e); }
  }
  if (pathname.match(/^\/api\/devices\/[^/]+\/desktop\/(assign|send|go-back|cancel|adopt)$/) && req.method === 'POST') {
    const [, , , deviceId, , action] = pathname.split('/');
    const body = await readJsonBody(req);
    try {
      if (action === 'assign') { desk.assignDesktop(deviceId, body.desktopId); return sendJson(res, 200, { ok: true }); }
      if (action === 'send') return sendJson(res, 200, { ok: true, ...(await desk.sendDesktop(deviceId, { confirm: body.confirm === true, overwrite: body.overwrite === true, desktopId: body.desktopId })) });
      if (action === 'go-back') return sendJson(res, 200, { ok: true, ...(await desk.goBack(deviceId)) });
      if (action === 'cancel') return sendJson(res, 200, { ok: true, ...desk.cancelWaitingSend(deviceId) });
      if (action === 'adopt') return sendJson(res, 200, { ok: true, desktop: await desk.adoptConsoleDesktop(deviceId, body.name) });
    } catch (e) { return deskFail(e); }
  }

  if (pathname === '/api/devices' && req.method === 'GET') {
    return sendJson(res, 200, { devices: await listDevices(runtime) });
  }

  if (pathname === '/api/devices/discover' && req.method === 'GET') {
    const results = await discoverDevices();
    return sendJson(res, 200, { results });
  }

  if (pathname === '/api/devices' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const device = await pairNewDevice(body);
      return sendJson(res, 200, { ok: true, device });
    } catch (e) {
      return sendJson(res, e.pairingRejected ? 502 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/rename$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const body = await readJsonBody(req);
    try {
      await renameDeviceRecord(deviceId, body.name);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+$/) && req.method === 'DELETE') {
    const deviceId = pathname.split('/')[3];
    try {
      const result = await removeDeviceRecord(deviceId, runtime);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/copy-tiles$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const body = await readJsonBody(req);
    if (typeof body.from !== 'string' || !body.from) return sendJson(res, 400, { error: 'missing "from" device id' });
    try {
      const result = copyTiles(body.from, deviceId, runtime);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/tiles\/reorder$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const body = await readJsonBody(req);
    if (!Array.isArray(body.order)) return sendJson(res, 400, { error: 'missing "order" array' });
    try {
      reorderTiles(deviceId, body.order);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/tiles$/) && req.method === 'GET') {
    const deviceId = pathname.split('/')[3];
    try {
      const result = deviceTileDetails(deviceId, runtime);
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/tiles$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const body = await readJsonBody(req);
    try {
      const result = await addDeviceTile(deviceId, body, runtime);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/tiles\/[^/]+\/remove$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const cardId = pathname.split('/')[5];
    try {
      removeDeviceTile(deviceId, cardId, runtime);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/tiles\/[^/]+\/color$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const cardId = pathname.split('/')[5];
    const body = await readJsonBody(req);
    try {
      setDeviceTileColor(deviceId, cardId, body.color ?? null);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/display$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const body = await readJsonBody(req);
    try {
      const result = await setDeviceDisplay(deviceId, body);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  // Devices > Advanced tab (mockup screen 06): per-device Change Wi-Fi and
  // Factory Reset, the same actions the legacy single-badge /api/wifi and
  // /api/factory-reset routes above offer for "desk", generalized to any
  // device's own host/port/token via devices.mjs's wrappers.
  if (pathname.match(/^\/api\/devices\/[^/]+\/wifi$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const body = await readJsonBody(req);
    if (typeof body.ssid !== 'string' || !body.ssid) return sendJson(res, 400, { error: 'missing ssid' });
    try {
      const result = await changeDeviceWifi(deviceId, body.ssid, body.password || '');
      if (!result.ok) {
        log.error(`Wi-Fi change request for device "${deviceId}" (ssid "${body.ssid}") failed: ${result.reason}`);
        return sendJson(res, 502, { ok: false, error: result.reason });
      }
      return sendJson(res, 202, { ok: true, unconfirmed: !!result.unconfirmed });
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  if (pathname.match(/^\/api\/devices\/[^/]+\/wifi-status$/) && req.method === 'GET') {
    const deviceId = pathname.split('/')[3];
    try {
      const status = await deviceWifiStatus(deviceId);
      return sendJson(res, 200, status);
    } catch (e) {
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 502, { error: e.message });
    }
  }

  // Irreversible — the UI runs its own type-to-confirm step before ever
  // calling this, same as the legacy single-badge route; `confirm:true`
  // here is just this route's own guard against a stray/accidental call.
  if (pathname.match(/^\/api\/devices\/[^/]+\/factory-reset$/) && req.method === 'POST') {
    const deviceId = pathname.split('/')[3];
    const body = await readJsonBody(req);
    if (body.confirm !== true) return sendJson(res, 400, { error: 'missing {"confirm":true} — this action is irreversible' });
    try {
      await factoryResetDevice(deviceId, runtime);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      if (e.explicitRejection) return sendJson(res, 502, { error: e.message });
      return sendJson(res, /no such device/i.test(e.message) ? 404 : 400, { ok: false, error: e.message });
    }
  }

  return null; // not an API route
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/')) {
    try {
      const handled = await handleApi(req, res, url.pathname);
      if (handled === null) sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      log.error(`Unhandled error on ${req.method} ${url.pathname}: ${e.stack || e.message}`);
      sendJson(res, 500, { error: e.message });
    }
    return;
  }
  if (!serveStatic(req, res, url.pathname)) {
    res.writeHead(404);
    res.end('not found');
  }
});

export function start(port = Number(process.env.BADGE_CONSOLE_HOST_PORT || 4173)) {
  return new Promise((resolve, reject) => {
    // Nexus a82205d6: listen() had no 'error' handler, so a bind failure
    // (e.g. EADDRINUSE from a port collision) never rejected this promise —
    // it just left start()'s caller awaiting forever, which is what turned
    // an ordinary port clash into a multi-minute CI hang instead of a fast,
    // legible failure.
    server.once('error', reject);
    server.listen(port, '127.0.0.1', async () => {
      server.off('error', reject);
      // Nexus 831d8e1a: before the scheduler's first tick, so a restart
      // doesn't let a disabled-feed or pre-cardOwner orphan sit on the
      // badge for a whole poll cycle (or forever, for a disabled feed).
      await runtime.reconcileOrphans();
      runtime.start();
      // Sends that were waiting on an offline console are retried here (Nexus 799184b1).
      if (process.env.BADGE_DESKTOP_RETRY_MS !== '0') { waitingTimer = setInterval(() => { desk.flushWaitingSends().catch(() => {}); }, Number(process.env.BADGE_DESKTOP_RETRY_MS) || 30000); waitingTimer.unref?.(); }
      actionServer = await startActionServer(runtime, ACTION_PORT);
      // Nexus 5dfe58df follow-up: background /sleep-config sampling so the
      // night schedule fix can be verified from a log file, not by
      // touching Kevin's console. sea.isSea() (same signal
      // binaryInvocation() above already uses) rather than an env var a
      // deploy script could forget to set — this also keeps it off during
      // `node --test` and plain dev runs, where it would otherwise add
      // unrelated background HTTP traffic against every test's fake badge
      // server.
      if (sea.isSea()) startSleepTelemetry(runtime);
      log.info(`badge-console-host: config page at http://127.0.0.1:${port}`);
      resolve(server);
    });
  });
}

let waitingTimer = null;
export function stop() {
  if (waitingTimer) clearInterval(waitingTimer);
  runtime.stop();
  stopSleepTelemetry();
  // closeAllConnections() first: an idle keep-alive socket from a fetch()
  // caller otherwise leaves close()'s callback waiting on that connection
  // to end on its own, which can take seconds to minutes depending on the
  // client's keep-alive timeout (observed hanging CI's node --test well
  // past any sane per-test budget, Nexus a82205d6 PR #19).
  server.closeAllConnections();
  actionServer?.closeAllConnections();
  return Promise.all([
    new Promise((resolve) => server.close(resolve)),
    actionServer ? new Promise((resolve) => actionServer.close(resolve)) : Promise.resolve(),
  ]);
}

export async function runCli() {
  if (process.argv.includes('--install-autostart')) {
    const { installAutostart } = await import('./autostart.mjs');
    return installAutostart()
      .then((r) => log.info(`Autostart installed via ${r.method} (${r.path}).`))
      .catch((e) => { log.error(`Autostart install failed: ${e.message}`); process.exitCode = 1; });
  }
  if (process.argv.includes('--uninstall-autostart')) {
    const { uninstallAutostart } = await import('./autostart.mjs');
    return uninstallAutostart()
      .then(() => log.info('Autostart entry removed.'))
      .catch((e) => { log.error(`Autostart uninstall failed: ${e.message}`); process.exitCode = 1; });
  }
  return start();
}

// `import.meta.url === \`file://${process.argv[1]}\`` (the original check
// here) never matches on Windows — a file:// URL needs file:///C:/... with
// forward slashes, not the raw backslashed path Windows hands back in
// argv[1] — so plain `node src/server.mjs` never actually started on
// Windows even outside a SEA. pathToFileURL() builds the URL the correct,
// platform-aware way instead of string-concatenating it.
//
// This also never matches inside a SEA, since argv[1] there isn't this
// script's path at all — intentional, not a gap: scripts/build-sea.mjs
// points the SEA at a separate src/sea-entry.mjs that calls runCli()
// unconditionally.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
