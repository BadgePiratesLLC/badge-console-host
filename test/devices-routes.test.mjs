// Nexus fc835411 ("multiple desk consoles per home"): the new /api/devices*
// routes — add/pair/rename/remove a device, copy tiles between devices,
// per-device display (brightness + night mode), and per-device tile
// add/remove. Same fakeBadge-over-a-real-port approach as
// wifi-device.test.mjs/server-e2e.test.mjs; this file's own disjoint
// port/account block must not collide with any other test file's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setScratchHome } from './_helpers.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-devices-routes-test-'));
setScratchHome(scratch);

process.env.BADGE_CONSOLE_ACTION_PORT = '48374';

const { start, stop } = await import('../src/server.mjs');
const { updateConfig } = await import('../src/config-store.mjs');

function fakeBadge({ deviceToken = `tok-${Math.random().toString(36).slice(2)}`, deviceName = 'Console', sleep = { brightnessPct: 80, nightEnabled: false, nightStartHour: 22, nightEndHour: 7, nightDimPercent: 10, nightStayDimmed: false }, revokeBehavior = 'ok', factoryResetBehavior = 'ok' } = {}) {
  const requests = [];
  const live = new Map();
  let wifiState = 'idle';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, token: req.headers['x-auth-token'], body });

      if (req.method === 'POST' && req.url === '/pair') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: deviceToken }));
        return;
      }

      if (req.headers['x-auth-token'] !== deviceToken) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('bad token');
        return;
      }

      if (req.method === 'GET' && req.url === '/device') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: deviceName, firmwareVersion: '2.6.1', ip: '192.0.2.9' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/device') {
        const parsed = JSON.parse(body || '{}');
        deviceName = parsed.name;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'GET' && req.url === '/sleep-config') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sleep));
        return;
      }

      if (req.method === 'POST' && req.url === '/sleep-config') {
        const parsed = JSON.parse(body || '{}');
        sleep = { ...sleep, ...parsed };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && req.url === '/revoke') {
        if (revokeBehavior === 'not-supported') { res.writeHead(404); res.end(); return; }
        if (revokeBehavior === 'drop') { req.socket.destroy(); return; }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        return;
      }

      if (req.method === 'POST' && req.url === '/wifi') {
        wifiState = 'connecting';
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'connecting' }));
        setTimeout(() => { wifiState = 'connected'; }, 20);
        return;
      }

      if (req.method === 'GET' && req.url === '/wifi-status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: wifiState, attemptedSsid: 'NewNetwork', currentSsid: wifiState === 'connected' ? 'NewNetwork' : 'OldNetwork' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/factory-reset') {
        if (factoryResetBehavior === 'drop') { req.socket.destroy(); return; }
        if (factoryResetBehavior === 'reject') { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('forbidden'); return; }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok — resetting');
        return;
      }

      if (req.method === 'GET' && req.url === '/cards') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([...live.values()]));
        return;
      }

      if (req.method === 'POST' && req.url === '/cards') {
        const cards = JSON.parse(body || '[]');
        for (const c of cards) {
          if (c && c.remove) live.delete(c.id);
          else if (c && c.id) live.set(c.id, { ...live.get(c.id), ...c });
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        return;
      }

      res.writeHead(404); res.end();
    });
  });
  return { server, requests, getName: () => deviceName };
}

async function listening(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

// cfg.devices (unlike cfg.badge) grows one entry per pairNewDevice() call
// rather than overwriting in place, so — same reasoning as server-e2e.
// test.mjs's teardown() clearing cfg.badge — every test using this helper
// must leave cfg.devices empty, or the NEXT test's GET /api/devices (and
// any [0]/length assertion against it) sees every prior test's devices
// too, not just its own.
async function teardownAll(t, badges) {
  t.after(async () => {
    await stop();
    for (const b of badges) {
      b.server.closeAllConnections();
      await new Promise((resolve) => b.server.close(resolve));
    }
    updateConfig((cfg) => { cfg.devices = {}; });
  });
}

test('GET /api/devices is an empty list before anything is paired', async (t) => {
  const hostPort = 48380;
  await start(hostPort);
  t.after(() => stop());
  const res = await fetch(`http://127.0.0.1:${hostPort}/api/devices`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { devices: [] });
});

test('POST /api/devices pairs a brand-new device without touching cfg.badge/"desk"', async (t) => {
  const badge = fakeBadge({ deviceName: 'Bedside Console' });
  const badgePort = await listening(badge.server);
  const hostPort = 48381;
  await start(hostPort);
  await teardownAll(t, [badge]);
  const base = `http://127.0.0.1:${hostPort}`;

  const res = await fetch(`${base}/api/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '111111', name: 'Bedside' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.device.name, 'Bedside');
  assert.notEqual(body.device.id, 'desk');

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices.length, 1);
  const [d] = list.devices;
  assert.equal(d.connected, true);
  assert.equal(d.firmwareVersion, '2.6.1');
  assert.equal(d.tileCount, 0);
});

test('POST /api/devices with a rejected pairing code is a 502, not a crash', async (t) => {
  const badge = fakeBadge();
  const badgePort = await listening(badge.server);
  const hostPort = 48382;
  await start(hostPort);
  await teardownAll(t, [badge]);
  const base = `http://127.0.0.1:${hostPort}`;

  // The fake badge's /pair always "succeeds" with a token, so simulate a
  // rejection the same way exchangePairCode() itself maps a bad host.
  const res = await fetch(`${base}/api/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: 1, code: '111111', name: 'Bedside' }),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.ok, false);
});

test('POST /api/devices without host/code is a clean 400', async (t) => {
  const hostPort = 48383;
  await start(hostPort);
  t.after(() => stop());
  const res = await fetch(`http://127.0.0.1:${hostPort}/api/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 400);
});

async function pairedDevice(t, base, badgeOpts, name) {
  const badge = fakeBadge(badgeOpts);
  const badgePort = await listening(badge.server);
  const res = await fetch(`${base}/api/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '111111', name }),
  });
  const { device } = await res.json();
  return { badge, device };
}

test('POST /api/devices/:id/rename updates both the host record and the badge', async (t) => {
  const hostPort = 48384;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, { deviceName: 'Bedside Console' }, 'Bedside');
  await teardownAll(t, [badge]);

  const res = await fetch(`${base}/api/devices/${device.id}/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Nightstand' }),
  });
  assert.equal(res.status, 200);
  assert.equal(badge.getName(), 'Nightstand');

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices[0].name, 'Nightstand');
});

test('POST /api/devices/:id/rename on an unknown device is a 404', async (t) => {
  const hostPort = 48385;
  await start(hostPort);
  t.after(() => stop());
  const res = await fetch(`http://127.0.0.1:${hostPort}/api/devices/no-such-device/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'X' }),
  });
  assert.equal(res.status, 404);
});

test('POST /api/devices/:id/display sets brightness + night mode and forwards to the badge\'s /sleep-config', async (t) => {
  const hostPort = 48386;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badge]);

  const res = await fetch(`${base}/api/devices/${device.id}/display`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ brightness: 40, nightMode: { enabled: true, startHour: 23, endHour: 6, dimPercent: 5 } }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, applied: true });

  const sleepReq = badge.requests.find((r) => r.method === 'POST' && r.url === '/sleep-config');
  const forwarded = JSON.parse(sleepReq.body);
  assert.equal(forwarded.brightnessPct, 40);
  assert.equal(forwarded.nightEnabled, true);
  assert.equal(forwarded.nightStartHour, 23);
  assert.equal(forwarded.nightEndHour, 6);
  assert.equal(forwarded.nightDimPercent, 5);

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices[0].display.brightness, 40);
  assert.equal(list.devices[0].display.nightMode.enabled, true);
});

test('POST /api/devices/:id/copy-tiles clones another device\'s tile list and overrides', async (t) => {
  const hostPort = 48387;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge: badgeA, device: a } = await pairedDevice(t, base, {}, 'Desk');
  const { badge: badgeB, device: b } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badgeA, badgeB]);

  const addRes = await fetch(`${base}/api/devices/${a.id}/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', settings: { symbols: 'AAPL' } }),
  });
  assert.equal(addRes.status, 200);

  const copyRes = await fetch(`${base}/api/devices/${b.id}/copy-tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: a.id }),
  });
  assert.equal(copyRes.status, 200);
  const { tiles } = await copyRes.json();
  assert.ok(tiles.length > 0);

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  const bAfter = list.devices.find((d) => d.id === b.id);
  assert.equal(bAfter.tileCount, tiles.length);
});

test('POST /api/devices/:id/tiles rejects a feed that does not exist', async (t) => {
  const hostPort = 48388;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, {}, 'Desk');
  await teardownAll(t, [badge]);

  const res = await fetch(`${base}/api/devices/${device.id}/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'no-such-feed' }),
  });
  assert.equal(res.status, 400);
});

test('POST /api/devices/:id/tiles/:cardId/remove drops just that device\'s tile, other devices keep it', async (t) => {
  const hostPort = 48389;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge: badgeA, device: a } = await pairedDevice(t, base, {}, 'Desk');
  const { badge: badgeB, device: b } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badgeA, badgeB]);

  await fetch(`${base}/api/devices/${a.id}/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', settings: { symbols: 'AAPL' } }),
  });
  await fetch(`${base}/api/devices/${b.id}/copy-tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: a.id }),
  });

  const listBefore = await fetch(`${base}/api/devices`).then((r) => r.json());
  const cardId = listBefore.devices.find((d) => d.id === a.id).tileCount > 0
    ? (await fetch(`${base}/api/state`).then((r) => r.json())).feeds.find((f) => f.id === 'stocks') && 'stocks-aapl'
    : null;
  assert.ok(cardId, 'expected a stocks-aapl card to exist');

  const removeRes = await fetch(`${base}/api/devices/${a.id}/tiles/${cardId}/remove`, { method: 'POST' });
  assert.equal(removeRes.status, 200);

  const listAfter = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(listAfter.devices.find((d) => d.id === a.id).tileCount, 0);
  assert.equal(listAfter.devices.find((d) => d.id === b.id).tileCount, 1, 'the other device\'s copy is untouched');
});

test('DELETE /api/devices/:id revokes the token on a reachable badge', async (t) => {
  const hostPort = 48390;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badge]);

  const res = await fetch(`${base}/api/devices/${device.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.revoked, true);
  assert.ok(badge.requests.some((r) => r.method === 'POST' && r.url === '/revoke'));

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices.length, 0);
});

test('DELETE /api/devices/:id on firmware with no /revoke route still forgets the device locally', async (t) => {
  const hostPort = 48391;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, { revokeBehavior: 'not-supported' }, 'Bedside');
  await teardownAll(t, [badge]);

  const res = await fetch(`${base}/api/devices/${device.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.revoked, false);

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices.length, 0);
});

test('DELETE /api/devices/desk also clears cfg.badge so "desk" does not resurrect on the next read', async (t) => {
  const badge = fakeBadge();
  const badgePort = await listening(badge.server);
  const hostPort = 48394;
  await start(hostPort);
  t.after(async () => {
    await stop();
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.devices = {}; });
  });
  const base = `http://127.0.0.1:${hostPort}`;

  // "desk" only exists via the legacy /api/badge/pair route + config-
  // store's syncDeskFromLegacyBadge mirror, never via POST /api/devices.
  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '000000' }),
  });

  const res = await fetch(`${base}/api/devices/desk`, { method: 'DELETE' });
  assert.equal(res.status, 200);

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.deepEqual(list.devices, [], 'desk must not reappear — cfg.badge.host had to be cleared too');

  const legacy = await fetch(`${base}/api/device`);
  assert.equal(legacy.status, 409, 'the legacy single-badge routes must also see "not paired" now');
});

test('DELETE /api/devices/:id on an unknown device is a 404', async (t) => {
  const hostPort = 48392;
  await start(hostPort);
  t.after(() => stop());
  const res = await fetch(`http://127.0.0.1:${hostPort}/api/devices/no-such-device`, { method: 'DELETE' });
  assert.equal(res.status, 404);
});

test('GET /api/devices/:id/tiles returns a newly paired device\'s (curated, empty) tile list, then the added tile\'s detail', async (t) => {
  const hostPort = 48395;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, {}, 'Desk');
  await teardownAll(t, [badge]);

  // A brand-new device's own tiles start as an explicit empty array, not
  // the pre-curation `null` only "desk" gets via the legacy-badge mirror
  // (config-store.mjs's syncDeskFromLegacyBadge) — see pairNewDevice()'s
  // own comment on why.
  const before = await fetch(`${base}/api/devices/${device.id}/tiles`).then((r) => r.json());
  assert.equal(before.curated, true);
  assert.deepEqual(before.tiles, []);

  await fetch(`${base}/api/devices/${device.id}/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', settings: { symbols: 'AAPL' } }),
  });

  const after = await fetch(`${base}/api/devices/${device.id}/tiles`).then((r) => r.json());
  assert.equal(after.curated, true);
  assert.deepEqual(after.tiles.map((t2) => t2.id), ['stocks-aapl']);
  assert.equal(after.tiles[0].pluginId, 'stocks');
  assert.match(after.tiles[0].label, /AAPL/, 'a stock ticker must stay upper-case, not title-cased to "Aapl"');
});

test('GET /api/devices/desk/tiles is curated:false (unfiltered passthrough) until "desk" is explicitly curated', async (t) => {
  const badge = fakeBadge();
  const badgePort = await listening(badge.server);
  const hostPort = 48400;
  await start(hostPort);
  t.after(async () => {
    await stop();
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    // cfg.badge (not just cfg.devices) must be cleared too, or the next
    // test's loadConfig() has syncDeskFromLegacyBadge() resurrect "desk"
    // from this still-paired legacy record — same trap the "DELETE
    // /api/devices/desk" test above exists to cover.
    updateConfig((cfg) => { cfg.devices = {}; cfg.badge = { host: null, port: null, paired: false }; });
  });
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '000000' }),
  });

  const result = await fetch(`${base}/api/devices/desk/tiles`).then((r) => r.json());
  assert.equal(result.curated, false);
  assert.ok(Array.isArray(result.tiles));
});

test('GET /api/devices/:id/tiles on an unknown device is a 404', async (t) => {
  const hostPort = 48396;
  await start(hostPort);
  t.after(() => stop());
  const res = await fetch(`http://127.0.0.1:${hostPort}/api/devices/no-such-device/tiles`);
  assert.equal(res.status, 404);
});

test('POST /api/devices/:id/wifi forwards to the badge and POST /api/devices/:id/factory-reset forgets the device', async (t) => {
  const hostPort = 48397;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badge]);

  const wifiRes = await fetch(`${base}/api/devices/${device.id}/wifi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid: 'NewNetwork', password: 'secret' }),
  });
  assert.equal(wifiRes.status, 202);
  assert.ok(badge.requests.some((r) => r.method === 'POST' && r.url === '/wifi'));

  const statusRes = await fetch(`${base}/api/devices/${device.id}/wifi-status`);
  assert.equal(statusRes.status, 200);

  const resetRes = await fetch(`${base}/api/devices/${device.id}/factory-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(resetRes.status, 200);
  assert.ok(badge.requests.some((r) => r.method === 'POST' && r.url === '/factory-reset'));

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices.length, 0);
});

test('POST /api/devices/:id/factory-reset without confirm:true is a clean 400', async (t) => {
  const hostPort = 48398;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badge]);

  const res = await fetch(`${base}/api/devices/${device.id}/factory-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices.length, 1, 'an unconfirmed request must not have removed the device');
});

test('POST /api/devices/:id/factory-reset leaves pairing intact when the badge explicitly rejects it', async (t) => {
  const hostPort = 48399;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, { factoryResetBehavior: 'reject' }, 'Bedside');
  await teardownAll(t, [badge]);

  const res = await fetch(`${base}/api/devices/${device.id}/factory-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(res.status, 502);

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  assert.equal(list.devices.length, 1, 'an explicit rejection must not forget a device that is still actually paired');
});

// GET /api/devices/discover (mDNS) has no HTTP round-trip test, same as
// the pre-existing /api/badge/discover it mirrors — see mdns.test.mjs for
// unit coverage of the query/decode logic; an HTTP test here would just
// eat the full 3s browse timeout for no extra coverage.

// Nexus fc835411 (Codex P2): `tiles === null` means "everything,
// unfiltered" (the pre-curation legacy default a migrated "desk" starts
// with) — treating it as [] the first time any per-device tile mutation
// touches an uncurated device either throws (removeDeviceTile, since []
// never .includes() anything) or silently drops every pre-existing card
// the device was already showing (addDeviceTile/copyTiles). These prove
// the materialized-full-set fix across all three mutations.
async function pairedLegacyDeskWithStockCard(t, hostPort) {
  const badge = fakeBadge();
  const badgePort = await listening(badge.server);
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  t.after(async () => {
    await stop();
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => {
      cfg.devices = {};
      cfg.badge = { host: null, port: null, paired: false };
      // Unlike cfg.devices/cfg.badge, feeds/cardOwner are never reset by
      // any other helper in this file — left dirty, a stocks-goog this
      // helper's caller adds on top of the AAPL seeded below would leak
      // into every later test's "desk" (still uncurated) passthrough.
      delete cfg.feeds.stocks;
      delete cfg.cardOwner['stocks-aapl'];
      delete cfg.cardOwner['stocks-goog'];
    });
  });
  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '000000' }),
  });
  await fetch(`${base}/api/feeds/stocks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, settings: { symbols: 'AAPL' } }),
  });
  // /api/feeds/:id enabling a feed only arms its scheduler (reschedule()),
  // fire-and-forget — unlike the per-device tiles POST route (which always
  // awaits one runOnce() itself), nothing here guarantees stocks-aapl is
  // actually in cardOwner yet. /test forces one poll synchronously so the
  // "pre-existing legacy card" this helper promises its caller is real by
  // the time it returns, not a race against the scheduler's own timer.
  await fetch(`${base}/api/feeds/stocks/test`, { method: 'POST' });
  return { badge, base };
}

test('POST /api/devices/desk/tiles materializes the legacy (null) tile set before adding, so an existing card is not dropped', async (t) => {
  const { base } = await pairedLegacyDeskWithStockCard(t, 48401);

  // desk is still curated:false/null here — stocks-aapl shows via the
  // unfiltered legacy passthrough, not a curated tiles array yet.
  const before = await fetch(`${base}/api/devices/desk/tiles`).then((r) => r.json());
  assert.equal(before.curated, false);

  // First-ever per-device curation touch on desk: add a SECOND stock.
  const res = await fetch(`${base}/api/devices/desk/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', value: 'GOOG' }),
  });
  assert.equal(res.status, 200);

  const after = await fetch(`${base}/api/devices/desk/tiles`).then((r) => r.json());
  assert.equal(after.curated, true);
  const ids = after.tiles.map((t2) => t2.id);
  assert.ok(ids.includes('stocks-aapl'), `expected the pre-existing legacy card to survive curation: ${JSON.stringify(ids)}`);
  assert.ok(ids.includes('stocks-goog'));
});

test('POST /api/devices/desk/tiles/:cardId/remove can remove a legacy card on an uncurated device instead of always 400ing', async (t) => {
  const { base } = await pairedLegacyDeskWithStockCard(t, 48402);

  const removeRes = await fetch(`${base}/api/devices/desk/tiles/stocks-aapl/remove`, { method: 'POST' });
  assert.equal(removeRes.status, 200, 'removing a legacy (pre-curation) tile must work, not 400 because [] never .includes() it');

  const after = await fetch(`${base}/api/devices/desk/tiles`).then((r) => r.json());
  assert.equal(after.curated, true);
  assert.deepEqual(after.tiles, []);
});

test('POST /api/devices/:id/copy-tiles from an uncurated legacy "desk" copies its actual cards, not an empty list', async (t) => {
  const { base } = await pairedLegacyDeskWithStockCard(t, 48403);
  const { badge: badgeB, device: b } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badgeB]);

  const copyRes = await fetch(`${base}/api/devices/${b.id}/copy-tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'desk' }),
  });
  assert.equal(copyRes.status, 200);
  const { tiles } = await copyRes.json();
  assert.deepEqual(tiles, ['stocks-aapl'], 'copying from a still-uncurated desk must hand over its actual card(s), not []');
});

test('POST /api/devices/:id/tiles attaches only the specific existing multi-instance card requested, not every card that feed produces', async (t) => {
  const hostPort = 48404;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge: badgeA, device: a } = await pairedDevice(t, base, {}, 'Desk');
  const { badge: badgeB, device: b } = await pairedDevice(t, base, {}, 'Bedside');
  await teardownAll(t, [badgeA, badgeB]);
  t.after(() => updateConfig((cfg) => {
    delete cfg.feeds.stocks;
    delete cfg.cardOwner['stocks-aapl'];
    delete cfg.cardOwner['stocks-goog'];
  }));

  // Device A ends up with two existing stocks cards globally tracked.
  await fetch(`${base}/api/devices/${a.id}/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', settings: { symbols: 'AAPL' } }),
  });
  await fetch(`${base}/api/devices/${a.id}/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', value: 'GOOG' }),
  });

  // Device B (empty) asks for just the EXISTING AAPL card, not GOOG.
  const res = await fetch(`${base}/api/devices/${b.id}/tiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', value: 'AAPL' }),
  });
  assert.equal(res.status, 200);
  const { addedIds } = await res.json();
  assert.deepEqual(addedIds, ['stocks-aapl']);

  const bTiles = await fetch(`${base}/api/devices/${b.id}/tiles`).then((r) => r.json());
  const bIds = bTiles.tiles.map((t2) => t2.id);
  assert.deepEqual(bIds, ['stocks-aapl'], `requesting AAPL must not also pull in GOOG: ${JSON.stringify(bIds)}`);
});

test('Nexus 7fe0b8ce: console at on/23/7 with default host settings — form shows on/23/7, a dim-only save leaves schedule alone', async (t) => {
  const hostPort = 48461;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  const { badge, device } = await pairedDevice(t, base, { sleep: { brightnessPct: 55, nightEnabled: true, nightStartHour: 23, nightEndHour: 7, nightDimPercent: 10, nightStayDimmed: false } }, 'Desk2');
  await teardownAll(t, [badge]);
  // Host record stays the default (off, 22-7); the console's real schedule differs.

  const list = await fetch(`${base}/api/devices`).then((r) => r.json());
  const form = list.devices.find((x) => x.id === device.id).displayForm;
  assert.equal(form.reachable, true);
  assert.equal(form.nightMode.enabled, true);
  assert.equal(form.nightMode.startHour, 23);
  assert.equal(form.nightMode.endHour, 7);
  assert.equal(form.brightness, 55);

  badge.requests.length = 0;
  const res = await fetch(`${base}/api/devices/${device.id}/display`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nightMode: { dimPercent: 30 } }),
  });
  assert.equal((await res.json()).applied, true);
  const forwarded = JSON.parse(badge.requests.find((r) => r.method === 'POST' && r.url === '/sleep-config').body);
  assert.equal(forwarded.nightDimPercent, 30);
  assert.equal(forwarded.nightEnabled, undefined);
  assert.equal(forwarded.nightStartHour, undefined);
  const after = await fetch(`${base}/api/devices`).then((r) => r.json());
  const nm = after.devices.find((x) => x.id === device.id).display.nightMode;
  assert.equal(nm.enabled, true);
  assert.equal(nm.startHour, 23);
});
