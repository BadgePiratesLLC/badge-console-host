// Nexus 799184b1 item 6: per-console update, one at a time, explicit yes, guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setScratchHome } from './_helpers.mjs';

setScratchHome(fs.mkdtempSync(path.join(os.tmpdir(), 'bch-conota-test-')));
const cs = await import('../src/config-store.mjs');
const bc = await import('../src/badge-client.mjs');
const O = await import('../src/console-ota.mjs');
const { startSimConsole } = await import('../src/sim-console.mjs');

async function add(id, sim, extra = {}) {
  await bc.setDeviceToken(id, sim.state.token);
  cs.updateConfig((c) => { c.devices[id] = { id, name: id, host: '127.0.0.1', port: sim.port, paired: true, tiles: [], cardOverrides: {}, display: cs.defaultDisplay(), simulated: true, ...extra }; });
}

test('update one console only; other keeps its version; needs yes; verified by version', async () => {
  const a = await startSimConsole({ token: 'ta', firmware: '2.6.1', mac: 'aa:00:00:00:00:01' });
  const b = await startSimConsole({ token: 'tb', firmware: '2.6.1', mac: 'aa:00:00:00:00:02' });
  await add('a', a); await add('b', b);
  a.setAvailable('2.6.2'); b.setAvailable('2.6.2');
  await assert.rejects(O.consoleOtaUpdate('a', {}), /explicit yes/);
  const r = await O.consoleOtaUpdate('a', { confirm: true, pollMs: 10 });
  assert.equal(r.verified, true); assert.equal(r.currentVersion, '2.6.2');
  assert.equal(a.state.firmware, '2.6.2');
  assert.equal(b.state.firmware, '2.6.1'); // untouched
  assert.equal(b.state.requests.filter((q) => q.url === '/ota-update').length, 0);
  await a.close(); await b.close();
});

test('wrong token, nothing waiting, failed install, and Kevin\'s console are all refused', async () => {
  const a = await startSimConsole({ token: 'right', mac: 'aa:00:00:00:00:03' });
  await add('a', a);
  await bc.setDeviceToken('a', 'wrong');
  await assert.rejects(O.consoleOtaStatus('a'), /accept|401|bad token/i);
  await bc.setDeviceToken('a', 'right');
  await assert.rejects(O.consoleOtaUpdate('a', { confirm: true }), /No update is waiting/);
  a.setAvailable('2.6.2'); a.faults.otaFails = true;
  await assert.rejects(O.consoleOtaUpdate('a', { confirm: true, verifyTimeoutMs: 100, pollMs: 10 }), /did not come back/);
  assert.equal(a.state.firmware, '2.6.1');
  const k = await startSimConsole({ token: 'tk', mac: 'cc:ba:97:33:78:6c' });
  await add('k', k, { simulated: false }); k.setAvailable('9.9.9');
  await assert.rejects(O.consoleOtaUpdate('k', { confirm: true }), /read only/);
  assert.equal(k.state.requests.filter((q) => q.url === '/ota-update').length, 0);
  assert.equal((await O.consoleOtaStatus('k')).availableVersion, '9.9.9'); // reads still fine
  await a.close(); await k.close();
});
