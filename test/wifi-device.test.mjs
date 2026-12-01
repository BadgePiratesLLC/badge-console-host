// Nexus 4c522109: "Devices > Desk > Change Wi-Fi" and "Devices > rename"
// from the host app, plus factory reset. Same fakeBadge-over-a-real-port
// approach ota.test.mjs/server-e2e.test.mjs already use for /pair/ota-*.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setScratchHome } from './_helpers.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-wifi-device-test-'));
setScratchHome(scratch);

// Own disjoint port block — see ota.test.mjs's comment on why this must be
// set before server.mjs is imported and must not collide with any other
// test file's hostPort/ACTION_PORT range.
process.env.BADGE_CONSOLE_ACTION_PORT = '48274';

const { start, stop } = await import('../src/server.mjs');

function fakeBadge({ deviceToken = 'test-token-123', deviceName = 'Desk Console A1B2', wifiBehavior = 'connecting', factoryResetBehavior = 'ok' } = {}) {
  const requests = [];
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
        res.end(JSON.stringify({ name: deviceName, firmwareVersion: '2.4.5', ip: '192.0.2.5' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/device') {
        const parsed = JSON.parse(body || '{}');
        if (!parsed.name) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad name'); return; }
        deviceName = parsed.name;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && req.url === '/wifi') {
        if (wifiBehavior === 'busy') { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('busy'); return; }
        if (wifiBehavior === 'no-rollback-target') { res.writeHead(409, { 'Content-Type': 'text/plain' }); res.end('no fallback'); return; }
        if (wifiBehavior === 'swallow-ack') {
          // What real firmware ≤2.4.9 does (Nexus 4c522109 hardware verify,
          // 3/3 on Kevin's unit): accepts the change, drops its link before
          // the 202 goes out. The host sees nothing until its own timeout.
          wifiState = 'connecting';
          setTimeout(() => { wifiState = 'rolled_back'; }, 20);
          return;
        }
        wifiState = 'connecting';
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'connecting' }));
        // Simulate the badge's own async resolution a tick later.
        setTimeout(() => { wifiState = wifiBehavior === 'rollback' ? 'rolled_back' : 'connected'; }, 20);
        return;
      }

      if (req.method === 'GET' && req.url === '/wifi-status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: wifiState, attemptedSsid: 'NewNetwork', currentSsid: wifiState === 'connected' ? 'NewNetwork' : 'OldNetwork' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/factory-reset') {
        const parsed = JSON.parse(body || '{}');
        if (parsed.confirm !== true) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('missing confirm'); return; }
        if (factoryResetBehavior === 'drop') { req.socket.destroy(); return; }
        if (factoryResetBehavior === 'reject') { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('forbidden'); return; }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok — resetting');
        return;
      }

      res.writeHead(404); res.end();
    });
  });

  return { server, requests };
}

async function pairedHost(t, badgeOpts, hostPort) {
  const badge = fakeBadge(badgeOpts);
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  await start(hostPort);
  t.after(async () => {
    await stop();
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
  });

  const base = `http://127.0.0.1:${hostPort}`;
  const pairRes = await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '000000' }),
  });
  assert.equal(pairRes.status, 200);
  return { badge, base };
}

test('device/wifi/factory-reset routes are 409 before the badge is paired', async (t) => {
  const hostPort = 48280;
  await start(hostPort);
  t.after(() => stop());
  const base = `http://127.0.0.1:${hostPort}`;

  for (const [p, method] of [
    ['/api/device', 'GET'], ['/api/device', 'POST'],
    ['/api/wifi', 'POST'], ['/api/wifi-status', 'GET'],
    ['/api/factory-reset', 'POST'],
  ]) {
    const res = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    assert.equal(res.status, 409, `${method} ${p}`);
  }
});

test('GET /api/device reports the badge\'s current name', async (t) => {
  const { base } = await pairedHost(t, {}, 48281);
  const res = await fetch(`${base}/api/device`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.name, 'Desk Console A1B2');
});

test('POST /api/device renames the badge, token carried through', async (t) => {
  const { badge, base } = await pairedHost(t, {}, 48282);
  const res = await fetch(`${base}/api/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Bedside' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  const renameReq = badge.requests.find((r) => r.method === 'POST' && r.url === '/device');
  assert.equal(renameReq.token, 'test-token-123');
  assert.equal(JSON.parse(renameReq.body).name, 'Bedside');

  const getRes = await fetch(`${base}/api/device`);
  assert.equal((await getRes.json()).name, 'Bedside');
});

test('POST /api/device without a name is a clean 400', async (t) => {
  const { base } = await pairedHost(t, {}, 48283);
  const res = await fetch(`${base}/api/device`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 400);
});

test('POST /api/wifi forwards ssid+password to the badge and acks 202', async (t) => {
  const { badge, base } = await pairedHost(t, {}, 48284);
  const res = await fetch(`${base}/api/wifi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid: 'NewNetwork', password: 'super-secret' }),
  });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true });

  const wifiReq = badge.requests.find((r) => r.method === 'POST' && r.url === '/wifi');
  assert.equal(wifiReq.token, 'test-token-123');
  const forwarded = JSON.parse(wifiReq.body);
  assert.equal(forwarded.ssid, 'NewNetwork');
  assert.equal(forwarded.password, 'super-secret');
});

test('GET /api/wifi-status reflects the badge\'s own state machine, password never present', async (t) => {
  const { base } = await pairedHost(t, {}, 48285);
  await fetch(`${base}/api/wifi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid: 'NewNetwork', password: 'super-secret' }),
  });

  let status;
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${base}/api/wifi-status`);
    status = await res.json();
    if (status.state === 'connected') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(status.state, 'connected');
  assert.equal(status.attemptedSsid, 'NewNetwork');
  assert.ok(!JSON.stringify(status).includes('super-secret'), 'password must never appear in /api/wifi-status');
});

test('POST /api/wifi surfaces the badge\'s 429 (rate-limited like /pair) as a clean error, not a crash', async (t) => {
  const { base } = await pairedHost(t, { wifiBehavior: 'busy' }, 48286);
  const res = await fetch(`${base}/api/wifi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid: 'NewNetwork', password: 'x' }),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /already in progress|just finished/);
});

test('POST /api/wifi surfaces the badge\'s 409 (no rollback target) as a clean error', async (t) => {
  const { base } = await pairedHost(t, { wifiBehavior: 'no-rollback-target' }, 48287);
  const res = await fetch(`${base}/api/wifi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid: 'NewNetwork', password: 'x' }),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /no known-good network/);
});

test('POST /api/wifi treats a badge that accepted but never acked (link dropped) as unconfirmed 202, not a failure', async (t) => {
  const { badge, base } = await pairedHost(t, { wifiBehavior: 'swallow-ack' }, 48292);
  const res = await fetch(`${base}/api/wifi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid: 'NoSuchNetwork', password: 'x' }),
  });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.unconfirmed, true);
  assert.ok(badge.requests.some((r) => r.method === 'POST' && r.url === '/wifi'), 'request must have reached the badge');
  const status = await (await fetch(`${base}/api/wifi-status`)).json();
  assert.equal(status.state, 'rolled_back');
});

test('POST /api/wifi to an unreachable badge is still a hard failure', async (t) => {
  const { base } = await pairedHost(t, {}, 48293);
  // Re-point the paired config at a port nothing listens on.
  const { updateConfig } = await import('../src/config-store.mjs');
  updateConfig((cfg) => { cfg.badge.port = 1; });
  const res = await fetch(`${base}/api/wifi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssid: 'NewNetwork', password: 'x' }),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /Could not reach/);
});

test('POST /api/wifi without an ssid is a clean 400', async (t) => {
  const { base } = await pairedHost(t, {}, 48288);
  const res = await fetch(`${base}/api/wifi`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 400);
});

test('POST /api/factory-reset requires {"confirm":true} and forgets local pairing once the badge acks', async (t) => {
  const { badge, base } = await pairedHost(t, {}, 48289);

  const rejected = await fetch(`${base}/api/factory-reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(rejected.status, 400);

  const res = await fetch(`${base}/api/factory-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  const resetReq = badge.requests.find((r) => r.method === 'POST' && r.url === '/factory-reset');
  assert.equal(resetReq.token, 'test-token-123');
  assert.equal(JSON.parse(resetReq.body).confirm, true);

  // Pairing forgotten locally — the badge's token is gone, so this host
  // must treat itself as unpaired rather than 401-looping against it.
  const stateRes = await fetch(`${base}/api/state`);
  const state = await stateRes.json();
  assert.equal(state.badge.paired, false);
});

test('POST /api/factory-reset still forgets local pairing even if the badge drops the connection mid-reboot', async (t) => {
  const { base } = await pairedHost(t, { factoryResetBehavior: 'drop' }, 48290);
  const res = await fetch(`${base}/api/factory-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  // The connection drop is expected (same shape as /ota-update's success
  // path) — this route still reports ok, since the whole point is to
  // leave the host's own state consistent regardless of whether the
  // badge's final HTTP response made it back.
  assert.equal(res.status, 200);

  const stateRes = await fetch(`${base}/api/state`);
  const state = await stateRes.json();
  assert.equal(state.badge.paired, false);
});

test('POST /api/factory-reset surfaces an explicit badge rejection and keeps pairing intact', async (t) => {
  // Nexus 4c522109 (Codex review finding): unlike a connection drop, a
  // badge that is still up and explicitly said no (HTTP 403 here) did NOT
  // reset — the route must not tell the user it did, and must not forget
  // a pairing that's still valid.
  const { base } = await pairedHost(t, { factoryResetBehavior: 'reject' }, 48291);
  const res = await fetch(`${base}/api/factory-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /403/);

  const stateRes = await fetch(`${base}/api/state`);
  const state = await stateRes.json();
  assert.equal(state.badge.paired, true);
});
