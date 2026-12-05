// Non-secret settings only. Credential values never pass through here —
// see credential-store.mjs. This file just remembers *which* account names
// a feed needs, plus the buyer-facing knobs (on/off, interval, order,
// per-feed settings like a stock symbol or a team id).

import fs from 'node:fs';
import { HOME_DIR, CONFIG_PATH } from './paths.mjs';

const DEFAULT_CONFIG = {
  badge: { host: '', port: 80, paired: false },
  feeds: {}, // feedId -> { enabled, intervalSeconds, order, settings }
  // cardId -> pluginId, the last plugin to push that id. Persisted
  // (Nexus 831d8e1a) so a host restart doesn't forget ownership and treat
  // every id as having no owner — see plugin-runtime.mjs's constructor
  // and _removeStaleIds().
  cardOwner: {},
  // Nexus fc835411 ("multiple desk consoles per home"): deviceId -> device
  // record. See defaultDisplay()/syncDeskFromLegacyBadge() below for the
  // shape and how the pre-existing single-badge config (`badge` above)
  // keeps working untouched as device "desk".
  devices: {},
};

export function defaultDisplay() {
  return {
    brightness: null, // null = not set remotely yet; badge keeps its own last value
    nightMode: { enabled: false, dimPercent: 10, stayDimmed: false, startHour: 22, endHour: 7 },
  };
}

// Nexus fc835411: every call site that paired/renamed/forgot "the one
// badge" before this ticket — /api/badge/pair, /api/device (rename),
// /api/wifi, /api/factory-reset in server.mjs — still reads and writes
// `cfg.badge` exactly as before. Rather than rewrite all of those (out of
// scope for this ticket — see the ticket's own note that firmware/pairing
// don't change), `cfg.devices.desk` is kept as a live mirror of `cfg.badge`
// instead: every loadConfig() call re-syncs its host/port/paired from
// `cfg.badge`, so the NEW multi-device code (tile fan-out, per-device
// display settings, the /api/devices list) can treat "desk" as just
// another entry in `cfg.devices` without the old single-badge routes ever
// needing to know `cfg.devices` exists. Buyer-set fields that only the new
// code ever writes (name, tiles, cardOverrides, display) are preserved
// across re-syncs rather than reset — only identity/pairing fields track
// `cfg.badge`.
function syncDeskFromLegacyBadge(cfg) {
  if (!cfg.badge) return;
  const existing = cfg.devices.desk;
  if (!cfg.badge.host && !existing) return; // never paired, nothing to mirror yet
  cfg.devices.desk = {
    id: 'desk',
    name: existing?.name || 'Desk',
    host: cfg.badge.host || null,
    port: cfg.badge.port || 80,
    paired: !!cfg.badge.paired,
    // null = unfiltered/legacy passthrough ("tiles intact" for whatever
    // this install already had enabled) — only becomes an explicit array
    // once the buyer curates Desk's own tile list through the new UI.
    tiles: existing && existing.tiles !== undefined ? existing.tiles : null,
    cardOverrides: existing?.cardOverrides || {},
    display: existing?.display || defaultDisplay(),
    pairedAt: existing?.pairedAt || Date.now(),
  };
}

let cached = null;

export function loadConfig() {
  if (!cached) {
    try {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
      cached = { ...structuredClone(DEFAULT_CONFIG), ...JSON.parse(raw) };
    } catch {
      cached = structuredClone(DEFAULT_CONFIG);
    }
    if (!cached.devices) cached.devices = {};
  }
  syncDeskFromLegacyBadge(cached);
  return cached;
}

export function saveConfig(next) {
  cached = next;
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  return cached;
}

export function updateConfig(mutator) {
  const cfg = loadConfig();
  mutator(cfg);
  return saveConfig(cfg);
}

export function getFeedConfig(feedId, defaults) {
  const cfg = loadConfig();
  if (!cfg.feeds[feedId]) {
    cfg.feeds[feedId] = { enabled: false, order: 0, settings: {}, ...defaults };
  }
  return cfg.feeds[feedId];
}

/** Every device with a host configured, "desk" included — the iteration
 * order plugin-runtime's fan-out and server.mjs's device list both use.
 * Gated on `host` alone, not `paired` — same historical behavior as the
 * single-badge `cfg.badge.host` check this replaced (badge-client's own
 * push functions already refuse with a clear error if no token is on
 * file yet, so an added-but-not-yet-paired device fails safely here
 * rather than needing a second gate). */
export function pairedDevices(cfg) {
  return Object.values(cfg.devices || {}).filter((d) => d && d.host);
}

export function resetConfigCacheForTests() {
  cached = null;
}
