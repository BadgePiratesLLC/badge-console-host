// Nexus 799184b1: named desktops (saved screen setups) and sending one to a
// chosen console. See docs/DESKTOPS.md for the protocol and the rules:
//  - a desktop never carries tokens/passwords;
//  - "confirmed" only when the console itself reports the new setup;
//  - a failed or cut-off send leaves the old desktop running;
//  - an edit made on the console is noticed, never silently overwritten;
//  - Kevin's own console is read only.

import crypto from 'node:crypto';
import { loadConfig, updateConfig, defaultDisplay } from './config-store.mjs';
import { getDeviceToken } from './badge-client.mjs';
import {
  getConsoleDesktop, stageConsoleDesktop, commitConsoleDesktop, rollbackConsoleDesktop, getConsoleInfo,
} from './desktop-client.mjs';
import { log } from './logger.mjs';

export const PROTECTED_MACS = ['cc:ba:97:33:78:6c'];
export const KINDS = ['Desk', 'Room Remote'];
const MAX_TILES = 12;
const SECRET_KEY = /(token|password|passwd|secret|api[-_]?key|authorization|credential)/i;

// ---------- desktop shape ----------

function findSecretKey(v, path = '') {
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i += 1) { const r = findSecretKey(v[i], `${path}[${i}]`); if (r) return r; }
  } else if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) return `${path}.${k}`.replace(/^\./, '');
      const r = findSecretKey(val, `${path}.${k}`); if (r) return r;
    }
  }
  return null;
}

/** Throws a plain-words Error when the desktop is not acceptable. Returns the clean form. */
export function validateDesktop(d) {
  if (!d || typeof d !== 'object') throw new Error('That is not a desktop.');
  const bad = findSecretKey(d);
  if (bad) throw new Error(`A desktop cannot hold passwords or tokens (found "${bad}").`);
  const name = String(d.name || '').trim();
  if (!name) throw new Error('A desktop needs a name.');
  if (name.length > 40) throw new Error('Desktop names can be at most 40 letters.');
  const kind = d.kind || 'Desk';
  if (!KINDS.includes(kind)) throw new Error(`Kind must be one of: ${KINDS.join(', ')}.`);
  const tiles = Array.isArray(d.tiles) ? d.tiles : [];
  if (!tiles.every((t) => typeof t === 'string' && t)) throw new Error('Tiles must be a list of tile ids.');
  if (new Set(tiles).size !== tiles.length) throw new Error('A tile is listed twice.');
  if (tiles.length > MAX_TILES) throw new Error(`A console shows at most ${MAX_TILES} tiles (this has ${tiles.length}).`);
  const cardOverrides = {};
  for (const id of Object.keys(d.cardOverrides || {})) {
    if (tiles.includes(id)) cardOverrides[id] = { ...d.cardOverrides[id] };
  }
  return { name, kind, tiles: [...tiles], cardOverrides, display: d.display ? structuredClone(d.display) : defaultDisplay() };
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
/** Canonical form: what the console must report back. Name, kind, tiles (ordered), colours, display. */
export function canonical(d) {
  const c = validateDesktop(d);
  return JSON.stringify(sortKeys(c));
}
/** Same content as canonical() but as an object with sorted keys, so a console that re-serializes it in the order received hashes the same bytes. */
export function canonicalObject(d) { return sortKeys(validateDesktop(d)); }
export const desktopHash = (d) => crypto.createHash('sha256').update(canonical(d)).digest('hex');

// ---------- library ----------

function lib(cfg) { cfg.desktops = cfg.desktops || {}; return cfg.desktops; }
function newId(cfg, name) {
  const base = (String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')) || 'desktop';
  let id = base; let n = 2;
  while (lib(cfg)[id]) { id = `${base}-${n}`; n += 1; }
  return id;
}
export function listDesktops() {
  return Object.values(lib(loadConfig())).sort((a, b) => a.name.localeCompare(b.name));
}
export function getDesktop(id) {
  const d = lib(loadConfig())[id];
  if (!d) throw new Error(`No such desktop: "${id}".`);
  return d;
}
export function saveDesktop(input) {
  const clean = validateDesktop(input);
  let out;
  updateConfig((cfg) => {
    const dup = Object.values(lib(cfg)).find((d) => d.name.toLowerCase() === clean.name.toLowerCase() && d.id !== input.id);
    if (dup) throw new Error(`A desktop called "${dup.name}" already exists.`);
    const id = input.id && lib(cfg)[input.id] ? input.id : newId(cfg, clean.name);
    out = { id, ...clean, updatedAt: Date.now() };
    lib(cfg)[id] = out;
  });
  return out;
}
export function renameDesktop(id, name) {
  const d = getDesktop(id);
  return saveDesktop({ ...d, name });
}
export function copyDesktop(id, name) {
  const d = getDesktop(id);
  const { id: _drop, ...rest } = d;
  return saveDesktop({ ...rest, name: name || `${d.name} copy` });
}
export function deleteDesktop(id) {
  const cfg = loadConfig();
  const inUse = Object.values(cfg.devices || {}).find((dv) => dv.desktopId === id);
  if (inUse) throw new Error(`"${getDesktop(id).name}" is assigned to ${inUse.name}. Pick another setup for it first.`);
  updateConfig((c) => { delete lib(c)[id]; });
}
export function exportDesktop(id) {
  const { name, kind, tiles, cardOverrides, display } = getDesktop(id);
  return { format: 'badge-console-desktop', version: 1, desktop: { name, kind, tiles, cardOverrides, display } };
}
export function importDesktop(payload) {
  if (!payload || payload.format !== 'badge-console-desktop' || payload.version !== 1) throw new Error('That file is not an exported desktop.');
  const raw = JSON.stringify(payload);
  if (raw.length > 64 * 1024) throw new Error('That desktop file is too large.');
  const d = payload.desktop || {};
  const cfg = loadConfig();
  let name = String(d.name || '').trim();
  let n = 2; const base = name;
  while (Object.values(lib(cfg)).some((x) => x.name.toLowerCase() === name.toLowerCase())) { name = `${base} (${n})`; n += 1; }
  return saveDesktop({ ...d, name });
}

// ---------- migration: Kevin's current layout -> "Office Desk" ----------

/** What the desk console shows today, as a desktop. Pure read. */
export function snapshotDeviceAsDesktop(device, runtime) {
  const tiles = device.tiles === null ? [...(runtime?.cardOwner?.keys?.() || [])] : [...device.tiles];
  return { name: 'Office Desk', kind: 'Desk', tiles, cardOverrides: { ...(device.cardOverrides || {}) }, display: device.display || defaultDisplay() };
}
/**
 * Creates "Office Desk" from the existing desk device and assigns it. The device's own
 * tiles/overrides/display are NOT modified. Returns {created, before, after, same}:
 * `same` proves the library copy renders the identical canonical setup.
 */
export function migrateOfficeDesk(runtime, deviceId = 'desk') {
  const cfg = loadConfig();
  const device = cfg.devices?.[deviceId];
  if (!device) return { created: false, reason: 'no desk device' };
  if (Object.values(lib(cfg)).some((d) => d.name === 'Office Desk')) return { created: false, reason: 'already migrated' };
  const before = canonical(snapshotDeviceAsDesktop(device, runtime));
  const saved = saveDesktop(snapshotDeviceAsDesktop(device, runtime));
  updateConfig((c) => { c.devices[deviceId].desktopId = saved.id; });
  const after = canonical(getDesktop(saved.id));
  const deviceAfter = canonical(snapshotDeviceAsDesktop(loadConfig().devices[deviceId], runtime));
  return { created: true, id: saved.id, before, after, same: before === after && before === deviceAfter };
}

// ---------- protection ----------

export function isProtected(device, info) {
  const mac = String(info?.mac || device.mac || '').toLowerCase();
  if (mac) return PROTECTED_MACS.includes(mac);
  return device.id === 'desk' && !device.simulated; // unknown MAC on the legacy desk entry: assume it is Kevin's
}
export function assertWritable(cfg, device, info) {
  if (isProtected(device, info)) throw new Error(`${device.name} is read only here. Nothing can be sent to it from this app.`);
  if (!device.simulated && !cfg.desktopSendEnabled) {
    throw new Error('Sending to real consoles is switched off until the way back is signed off.');
  }
}

// ---------- status ----------

function setSend(deviceId, send) {
  updateConfig((c) => { c.devices[deviceId].send = { ...send, at: Date.now() }; });
}
function patchDevice(deviceId, patch) {
  updateConfig((c) => { Object.assign(c.devices[deviceId], patch); });
}

/** Everything the Consoles page shows for one console. Values are what the console last reported. */
export async function desktopStatus(device) {
  const token = await getDeviceToken(device.id);
  const base = {
    id: device.id, desktopId: device.desktopId || null,
    desktopName: device.desktopId ? lib(loadConfig())[device.desktopId]?.name || null : null,
    lastConfirmed: device.lastConfirmed || null, previous: device.previous || null,
    send: device.send || null, protected: isProtected(device), simulated: !!device.simulated,
    online: false, firmwareVersion: device.lastFirmware || null, console: null, consoleChanged: false, lastSeen: device.lastSeen || null,
  };
  try {
    const c = await getConsoleDesktop(device.host, device.port, token, { timeoutMs: 2500 });
    patchDevice(device.id, { lastSeen: Date.now(), lastReported: { name: c.name, revision: c.revision, board: c.board || null, lastStart: c.lastStart || null, previous: c.previous || null } });
    base.online = true; base.lastSeen = Date.now();
    const info = await getConsoleInfo(device.host, device.port, token, { timeoutMs: 2500 }).catch(() => null);
    if (info?.firmwareVersion) { base.firmwareVersion = info.firmwareVersion; patchDevice(device.id, { lastFirmware: info.firmwareVersion, ...(info.mac ? { mac: info.mac } : {}) }); }
    base.console = { name: c.name, kind: c.kind, revision: c.revision, board: c.board || null, lastStart: c.lastStart || null, previous: c.previous || null, tiles: c.tiles };
    base.consoleChanged = !!device.lastConfirmed && c.revision > device.lastConfirmed.revision;
    base.previous = c.previous || base.previous;
  } catch (e) {
    base.error = e.status === 401 ? 'This console did not accept our key.' : e.message;
    base.console = device.lastReported || null; // last known, clearly marked by online:false
  }
  return base;
}

// ---------- assign / send ----------

export function assignDesktop(deviceId, desktopId) {
  const cfg = loadConfig();
  if (!cfg.devices?.[deviceId]) throw new Error(`No such device: "${deviceId}".`);
  getDesktop(desktopId);
  updateConfig((c) => { c.devices[deviceId].desktopId = desktopId; });
}

/** Is the draft different from what the console last confirmed? Used for the "pending edits" box. */
export function pendingChange(deviceId) {
  const device = loadConfig().devices[deviceId];
  if (!device?.desktopId) return { changed: false, lines: [] };
  const want = getDesktop(device.desktopId);
  const have = device.lastReported;
  const lines = [];
  if (!have) return { changed: true, lines: [`Nothing known about what ${device.name} shows yet.`] };
  if (have.name !== want.name) lines.push(`Screen setup changes from ${have.name} to ${want.name}.`);
  return { changed: lines.length > 0, lines };
}

/**
 * Send a desktop. opts.confirm must be true (the app asks "Send X to Y?" first).
 * opts.overwrite is needed when the console was edited since our last confirmed send.
 */
export async function sendDesktop(deviceId, opts = {}) {
  if (opts.confirm !== true) throw new Error('Sending needs a yes from you first.');
  const cfg = loadConfig();
  const device = cfg.devices?.[deviceId];
  if (!device) throw new Error(`No such device: "${deviceId}".`);
  const desktopId = opts.desktopId || device.desktopId;
  if (!desktopId) throw new Error('Pick a screen setup for this console first.');
  const desktop = getDesktop(desktopId);
  const { id: _i, updatedAt: _u, ...body } = desktop;
  const clean = validateDesktop(body); // refuses secrets / too many tiles BEFORE any network call
  assertWritable(cfg, device, null); // checks by id/simulated first; re-checked with live MAC below
  const token = await getDeviceToken(deviceId);
  if (!token) throw new Error('This console has not been paired, so it has no key to send with.');

  setSend(deviceId, { state: 'sending', step: 1, desktopId, message: `Sending ${desktop.name}...` });
  let current;
  try {
    current = await getConsoleDesktop(device.host, device.port, token);
  } catch (e) {
    if (e.unreachable) {
      setSend(deviceId, { state: 'waiting', step: 0, desktopId, message: `Saved. Waiting because ${device.name} is offline.`, overwrite: !!opts.overwrite });
      return { state: 'waiting' };
    }
    setSend(deviceId, { state: 'failed', desktopId, message: e.status === 401 ? `${device.name} did not accept our key. Nothing was changed.` : e.message });
    throw e;
  }
  try { assertWritable(cfg, { ...device, mac: current.mac || device.mac }, current); } catch (e) {
    setSend(deviceId, { state: 'failed', desktopId, message: e.message }); throw e;
  }
  if (device.lastConfirmed && current.revision > device.lastConfirmed.revision && !opts.overwrite) {
    setSend(deviceId, { state: 'conflict', desktopId, message: `${device.name} was changed on the console itself. Nothing was sent.` });
    return { state: 'conflict', consoleRevision: current.revision };
  }

  const stageId = crypto.randomUUID();
  try {
    const staged = await stageConsoleDesktop(device.host, device.port, token, { desktop: canonicalObject(clean), baseRevision: current.revision, stageId });
    if (staged.checksum !== desktopHash(clean)) throw new Error('The console stored something different from what we sent. It was not switched.');
    setSend(deviceId, { state: 'sending', step: 2, desktopId, message: 'Sent, waiting for the console to confirm.' });
    await commitConsoleDesktop(device.host, device.port, token, { stageId, checksum: staged.checksum });
  } catch (e) {
    // Old desktop keeps running: nothing was committed (or the commit never answered; verified below).
    const verified = await verifyOnConsole(device, token, clean).catch(() => null);
    if (verified) return recordConfirmed(device, desktop, verified);
    const msg = e.unreachable ? `Lost contact with ${device.name} during the send. The old setup is still running.` : `${e.message} The old setup is still running.`;
    setSend(deviceId, { state: 'failed', desktopId, message: msg });
    return { state: 'failed', message: msg };
  }
  const after = await verifyOnConsole(device, token, clean).catch(() => null);
  if (!after) {
    const msg = `${device.name} did not report the new setup. Not confirmed. Use Go back if it looks wrong.`;
    setSend(deviceId, { state: 'failed', desktopId, message: msg });
    return { state: 'failed', message: msg };
  }
  return recordConfirmed(device, desktop, after);
}

async function verifyOnConsole(device, token, clean) {
  const c = await getConsoleDesktop(device.host, device.port, token);
  const reported = { name: c.name, kind: c.kind, tiles: c.tiles, cardOverrides: c.cardOverrides || {}, display: c.display };
  if (canonical(reported) !== canonical(clean)) return null;
  // "Confirmed" means the console is SHOWING it, not just holding it (Kevin/Jared 12-31): it must say it applied this
  // revision, and what it draws must be this desktop's tiles in this desktop's order.
  if (c.appliedRevision !== c.revision) return null;
  if (!Array.isArray(c.shownTiles)) return null;
  let at = -1;
  for (const id of c.shownTiles) { const i = clean.tiles.indexOf(id, at + 1); if (i < 0) return null; at = i; }
  return c;
}

function recordConfirmed(device, desktop, c) {
  patchDevice(device.id, {
    desktopId: desktop.id,
    lastConfirmed: { name: c.name, revision: c.revision, hash: desktopHash(desktop), at: Date.now() },
    lastReported: { name: c.name, revision: c.revision, board: c.board || null, lastStart: c.lastStart || null, previous: c.previous || null },
    previous: c.previous || null,
    send: { state: 'confirmed', step: 3, desktopId: desktop.id, message: `Confirmed by ${device.name}.`, at: Date.now() },
  });
  log.info(`Desktop "${desktop.name}" confirmed on ${device.id} at revision ${c.revision}.`);
  return { state: 'confirmed', revision: c.revision };
}

export function cancelWaitingSend(deviceId) {
  const device = loadConfig().devices?.[deviceId];
  if (!device) throw new Error(`No such device: "${deviceId}".`);
  if (device.send?.state !== 'waiting') return { cancelled: false };
  updateConfig((c) => { c.devices[deviceId].send = null; });
  return { cancelled: true };
}

/** Retry sends that were waiting on an offline console. Called on a timer; one pass per call. */
export async function flushWaitingSends() {
  const out = [];
  for (const d of Object.values(loadConfig().devices || {})) {
    if (d.send?.state !== 'waiting') continue;
    try { out.push({ id: d.id, ...(await sendDesktop(d.id, { confirm: true, desktopId: d.send.desktopId, overwrite: d.send.overwrite })) }); } catch (e) { out.push({ id: d.id, error: e.message }); }
  }
  return out;
}

/** Go back to the previous desktop. Works whatever state the last send ended in. */
export async function goBack(deviceId) {
  const cfg = loadConfig();
  const device = cfg.devices?.[deviceId];
  if (!device) throw new Error(`No such device: "${deviceId}".`);
  const token = await getDeviceToken(deviceId);
  if (!token) throw new Error('This console has not been paired.');
  const info = await getConsoleInfo(device.host, device.port, token).catch(() => null);
  assertWritable(cfg, { ...device, mac: info?.mac || device.mac }, info);
  const before = await getConsoleDesktop(device.host, device.port, token);
  if (!before.previous) throw new Error(`${device.name} has no previous screen setup to go back to.`);
  await rollbackConsoleDesktop(device.host, device.port, token);
  const c = await getConsoleDesktop(device.host, device.port, token);
  if (c.name !== before.previous.name) throw new Error(`${device.name} did not go back. It still shows ${c.name}.`);
  const match = Object.values(lib(loadConfig())).find((d) => d.name === c.name);
  patchDevice(deviceId, {
    desktopId: match ? match.id : device.desktopId,
    lastConfirmed: { name: c.name, revision: c.revision, hash: match ? desktopHash(match) : null, at: Date.now() },
    lastReported: { name: c.name, revision: c.revision, board: c.board || null, lastStart: c.lastStart || null, previous: c.previous || null },
    previous: c.previous || null,
    send: { state: 'confirmed', step: 3, message: `Went back to ${c.name}. Confirmed by ${device.name}.`, at: Date.now() },
  });
  return { name: c.name, revision: c.revision };
}

/** The console was edited on its own: keep the console's version as a new desktop in the library. */
export async function adoptConsoleDesktop(deviceId, name) {
  const device = loadConfig().devices?.[deviceId];
  if (!device) throw new Error(`No such device: "${deviceId}".`);
  const token = await getDeviceToken(deviceId);
  const c = await getConsoleDesktop(device.host, device.port, token);
  const saved = saveDesktop({ name: name || `${c.name} (from ${device.name})`, kind: c.kind, tiles: c.tiles, cardOverrides: c.cardOverrides, display: c.display });
  patchDevice(deviceId, {
    desktopId: saved.id,
    lastConfirmed: { name: c.name, revision: c.revision, hash: desktopHash(saved), at: Date.now() },
    send: null,
  });
  return saved;
}
