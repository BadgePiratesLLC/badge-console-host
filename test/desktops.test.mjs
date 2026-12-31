// Nexus 799184b1: desktops library + send/confirm/go-back against simulated consoles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setScratchHome } from './_helpers.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-desktops-test-'));
setScratchHome(scratch);

const cs = await import('../src/config-store.mjs');
const bc = await import('../src/badge-client.mjs');
const D = await import('../src/desktops.mjs');
const { startSimConsole } = await import('../src/sim-console.mjs');

async function addConsole(id, sim, { simulated = true, mac } = {}) {
  await bc.setDeviceToken(id, sim.state.token);
  cs.updateConfig((c) => { c.devices[id] = { id, name: id, host: '127.0.0.1', port: sim.port, paired: true, tiles: [], cardOverrides: {}, display: cs.defaultDisplay(), simulated, ...(mac ? { mac } : {}) }; });
}
const mk = (name, tiles = ['a', 'b']) => D.saveDesktop({ name, kind: 'Desk', tiles });

test('desktop library: save, copy, rename, export, import, no secrets, max tiles', () => {
  const d = mk('Office Desk');
  assert.equal(D.copyDesktop(d.id, 'Shop').name, 'Shop');
  assert.equal(D.renameDesktop(d.id, 'Office').name, 'Office');
  assert.throws(() => D.saveDesktop({ name: 'x', tiles: ['a'], display: { wifiPassword: 'hunter2' } }), /passwords or tokens/);
  assert.throws(() => D.saveDesktop({ name: 'y', tiles: Array.from({ length: 13 }, (_, i) => `t${i}`) }), /at most 12/);
  const exp = D.exportDesktop(d.id);
  assert.ok(!/token|password/i.test(JSON.stringify(exp)));
  const imp = D.importDesktop(exp);
  assert.equal(imp.name, 'Office (2)');
  assert.throws(() => D.importDesktop({ format: 'badge-console-desktop', version: 1, desktop: { name: 'z', tiles: [], apiKey: 'k' } }), /passwords or tokens/);
});

test('send: needs yes; confirmed only after console reports the new setup; go back restores', async () => {
  const sim = await startSimConsole({ token: 't1' });
  await addConsole('c1', sim);
  const d = mk('TV Room', ['x', 'y', 'z']);
  D.assignDesktop('c1', d.id);
  await assert.rejects(D.sendDesktop('c1', {}), /yes/);
  const r = await D.sendDesktop('c1', { confirm: true });
  assert.equal(r.state, 'confirmed');
  assert.equal(sim.state.current.name, 'TV Room');
  assert.deepEqual(sim.state.current.tiles, ['x', 'y', 'z']);
  assert.equal(cs.loadConfig().devices.c1.send.state, 'confirmed');
  const back = await D.goBack('c1');
  assert.equal(back.name, 'Desk');
  assert.deepEqual(sim.state.current.tiles, ['weather-home', 'stocks-aapl']);
  await sim.close();
});

test('power cut after stage: old desktop keeps running, nothing confirmed, go back still fine', async () => {
  const sim = await startSimConsole({ token: 't2' });
  await addConsole('c2', sim);
  const d = mk('Cut', ['q']);
  D.assignDesktop('c2', d.id);
  sim.faults.dropCommit = true;
  const r = await D.sendDesktop('c2', { confirm: true });
  assert.equal(r.state, 'failed');
  assert.equal(sim.state.current.name, 'Desk');
  assert.equal(cs.loadConfig().devices.c2.send.state, 'failed');
  assert.notEqual(cs.loadConfig().devices.c2.lastConfirmed?.name, 'Cut');
  await assert.rejects(D.goBack('c2'), /no previous/); // nothing to go back to: honest, not a crash
  await sim.close();
});

test('power cut right after commit: switched but answer lost -> verified by reading back', async () => {
  const sim = await startSimConsole({ token: 't3' });
  await addConsole('c3', sim);
  D.assignDesktop('c3', mk('Late', ['q']).id);
  sim.faults.cutAfterCommit = true;
  const r = await D.sendDesktop('c3', { confirm: true });
  assert.equal(r.state, 'confirmed');
  await sim.close();
});

test('console stores something different: not confirmed, not switched', async () => {
  const sim = await startSimConsole({ token: 't4' });
  await addConsole('c4', sim);
  D.assignDesktop('c4', mk('Bad', ['q', 'r']).id);
  sim.faults.corruptStage = true;
  const r = await D.sendDesktop('c4', { confirm: true });
  assert.equal(r.state, 'failed');
  assert.equal(sim.state.current.name, 'Desk');
  await sim.close();
});

test('console holds the desktop but never draws it: NOT confirmed (12-31 gap)', async () => {
  const sim = await startSimConsole({ token: 't4b' });
  await addConsole('c4b', sim);
  D.assignDesktop('c4b', mk('Stored only', ['q', 'r']).id);
  sim.faults.neverApply = true;
  const r = await D.sendDesktop('c4b', { confirm: true });
  assert.equal(r.state, 'failed');
  assert.match(r.message, /did not report/);
  await sim.close();
});

test('wrong token: nothing changed, plain message', async () => {
  const sim = await startSimConsole({ token: 'right' });
  await addConsole('c5', sim);
  await bc.setDeviceToken('c5', 'wrong');
  D.assignDesktop('c5', mk('W', ['q']).id);
  await assert.rejects(D.sendDesktop('c5', { confirm: true }), /bad token|accept/i);
  assert.equal(cs.loadConfig().devices.c5.send.state, 'failed');
  assert.equal(sim.state.current.revision, 1);
  await sim.close();
});

test('offline console: send waits, then goes through when it is back; cancel works', async () => {
  const sim = await startSimConsole({ token: 't6' });
  await addConsole('c6', sim);
  D.assignDesktop('c6', mk('Later', ['q']).id);
  sim.setOnline(false);
  assert.equal((await D.sendDesktop('c6', { confirm: true })).state, 'waiting');
  assert.match(cs.loadConfig().devices.c6.send.message, /offline/);
  assert.equal((await D.flushWaitingSends())[0].state, 'waiting');
  sim.setOnline(true);
  const out = await D.flushWaitingSends();
  assert.equal(out[0].state, 'confirmed');
  assert.equal(sim.state.current.name, 'Later');
  sim.setOnline(false);
  await D.sendDesktop('c6', { confirm: true });
  assert.equal(D.cancelWaitingSend('c6').cancelled, true);
  assert.equal(cs.loadConfig().devices.c6.send, null);
  await sim.close();
});

test('edit on both sides: console edit is noticed and never silently overwritten', async () => {
  const sim = await startSimConsole({ token: 't7' });
  await addConsole('c7', sim);
  const d = mk('Both', ['q']);
  D.assignDesktop('c7', d.id);
  await D.sendDesktop('c7', { confirm: true });
  sim.edit({ tiles: ['q', 'extra'] }); // changed on the console itself
  const st = await D.desktopStatus(cs.loadConfig().devices.c7);
  assert.equal(st.consoleChanged, true);
  const r = await D.sendDesktop('c7', { confirm: true });
  assert.equal(r.state, 'conflict');
  assert.deepEqual(sim.state.current.tiles, ['q', 'extra']);
  const saved = await D.adoptConsoleDesktop('c7', 'Both from console');
  assert.deepEqual(saved.tiles, ['q', 'extra']);
  assert.equal((await D.desktopStatus(cs.loadConfig().devices.c7)).consoleChanged, false);
  // explicit overwrite is allowed
  D.assignDesktop('c7', d.id);
  sim.edit({ tiles: ['zz'] });
  assert.equal((await D.sendDesktop('c7', { confirm: true, overwrite: true })).state, 'confirmed');
  assert.deepEqual(sim.state.current.tiles, ['q']);
  await sim.close();
});

test("Kevin's console and real consoles are read only", async () => {
  const kev = await startSimConsole({ token: 'k', mac: 'cc:ba:97:33:78:6c' });
  await addConsole('kevin', kev, { simulated: true });
  D.assignDesktop('kevin', mk('Nope', ['q']).id);
  await assert.rejects(D.sendDesktop('kevin', { confirm: true }), /read only/);
  await assert.rejects(D.goBack('kevin'), /read only/);
  assert.equal(kev.state.current.revision, 1);
  assert.ok(!kev.state.requests.some((r) => r.method === 'POST'));
  const real = await startSimConsole({ token: 'r' });
  await addConsole('spare', real, { simulated: false, mac: 'cc:ba:97:33:63:f0' });
  D.assignDesktop('spare', mk('Real', ['q']).id);
  await assert.rejects(D.sendDesktop('spare', { confirm: true }), /switched off/);
  assert.equal(real.state.requests.length, 0);
  cs.updateConfig((c) => { c.desktopSendEnabled = true; });
  assert.equal((await D.sendDesktop('spare', { confirm: true })).state, 'confirmed');
  await kev.close(); await real.close();
});

test('migration: Office Desk equals the existing layout, device untouched', async () => {
  const sim = await startSimConsole({ token: 'm' });
  await addConsole('desk2', sim);
  cs.updateConfig((c) => { c.devices.desk2.tiles = ['t1', 't2']; c.devices.desk2.cardOverrides = { t1: { color: '#f00' } }; });
  const before = JSON.stringify(cs.loadConfig().devices.desk2);
  const m = D.migrateOfficeDesk({ cardOwner: new Map() }, 'desk2');
  assert.equal(m.created, true);
  assert.equal(m.same, true);
  const after = JSON.parse(JSON.stringify(cs.loadConfig().devices.desk2));
  delete after.desktopId;
  assert.equal(JSON.stringify(after), before);
  assert.deepEqual(D.getDesktop(m.id).tiles, ['t1', 't2']);
  assert.equal(D.migrateOfficeDesk({ cardOwner: new Map() }, 'desk2').created, false);
  await sim.close();
});

test('three consoles, one offline, a day with the app closed: state survives on the console', async () => {
  const a = await startSimConsole({ token: 'a' }); const b = await startSimConsole({ token: 'b' }); const c = await startSimConsole({ token: 'c' });
  await addConsole('ca', a); await addConsole('cb', b); await addConsole('cc', c);
  c.setOnline(false);
  for (const [id, n] of [['ca', 'Alpha'], ['cb', 'Beta'], ['cc', 'Gamma']]) { D.assignDesktop(id, mk(n, ['q']).id); await D.sendDesktop(id, { confirm: true }); }
  assert.equal(a.state.current.name, 'Alpha'); assert.equal(b.state.current.name, 'Beta');
  assert.equal(cs.loadConfig().devices.cc.send.state, 'waiting');
  assert.equal(b.state.current.name, 'Beta'); // untouched by the others
  const st = await D.desktopStatus(cs.loadConfig().devices.cc);
  assert.equal(st.online, false);
  c.setOnline(true);
  await D.flushWaitingSends();
  assert.equal(c.state.current.name, 'Gamma');
  await a.close(); await b.close(); await c.close();
});
