// Nexus 5dfe58df follow-up: background /sleep-config sampling so the
// night-schedule fix can be verified from a log file instead of by
// touching Kevin's live console. Pure-function coverage for toRecord()/
// isTransition(), plus one integration test that pairs a fake device
// through the real server (same pattern as devices-routes.test.mjs) and
// checks the JSONL file actually gets written with the right shape and
// transition flags.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setScratchHome } from './_helpers.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-sleep-telemetry-test-'));
setScratchHome(scratch);

process.env.BADGE_CONSOLE_ACTION_PORT = '48474';

const { toRecord, isTransition } = await import('../src/sleep-telemetry.mjs');

test('toRecord(): maps a device status to the logged shape, including unreachable', () => {
  const ts = '2026-12-10T22:00:00.000Z';
  const reachable = toRecord(ts, {
    id: 'desk', name: 'Desk',
    liveSleepConfig: { mode: 'always_on', idleTimeoutMin: 15, nightEnabled: true, nightStartHour: 22, nightEndHour: 7, asleep: true, backlightOff: true },
  });
  assert.deepEqual(reachable, {
    ts, deviceId: 'desk', deviceName: 'Desk', reachable: true,
    mode: 'always_on', idleTimeoutMin: 15, nightEnabled: true,
    nightStartHour: 22, nightEndHour: 7, asleep: true, backlightOff: true,
  });

  const unreachable = toRecord(ts, { id: 'bedside', name: 'Bedside', liveSleepConfig: null });
  assert.equal(unreachable.reachable, false);
  assert.equal(unreachable.mode, null);
  assert.equal(unreachable.backlightOff, null);
});

test('isTransition(): flags the first sample, a backlightOff flip, a mode change, or a reachability flip', () => {
  const base = { backlightOff: false, mode: 'always_on', reachable: true };
  assert.equal(isTransition(null, base), true, 'first sample is always a transition');
  assert.equal(isTransition(base, { ...base }), false, 'identical consecutive samples are not a transition');
  assert.equal(isTransition(base, { ...base, backlightOff: true }), true, 'backlight flipping is a transition');
  assert.equal(isTransition(base, { ...base, mode: 'timeout' }), true, 'mode changing is a transition');
  assert.equal(isTransition(base, { ...base, reachable: false }), true, 'going unreachable is a transition');
});

function fakeBadge(sleep) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.method === 'POST' && req.url === '/pair') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'tok-sleep-telemetry' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/device') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'Bedside Console', firmwareVersion: '2.6.0', ip: '192.0.2.10' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/sleep-config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sleep.current));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, requests };
}

async function listening(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('sleep-telemetry: samples a paired device on an interval and logs transitions', async (t) => {
  process.env.BADGE_SLEEP_TELEMETRY_POLL_MS = '40';
  const sleep = { current: { mode: 'always_on', idleTimeoutMin: 15, nightEnabled: true, nightStartHour: 22, nightEndHour: 7, asleep: false, backlightOff: false } };
  const badge = fakeBadge(sleep);
  const badgePort = await listening(badge.server);

  const { start, stop, runtime } = await import('../src/server.mjs');
  const { SLEEP_HISTORY_PATH, start: startSleepTelemetry, stop: stopSleepTelemetry } = await import('../src/sleep-telemetry.mjs');
  const { updateConfig } = await import('../src/config-store.mjs');

  const hostPort = 48491;
  await start(hostPort);
  t.after(async () => {
    stopSleepTelemetry();
    await stop();
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.devices = {}; });
    delete process.env.BADGE_SLEEP_TELEMETRY_POLL_MS;
  });

  // server.mjs's own start() only wires this up inside the packaged SEA
  // binary (sea.isSea()) — never under `node --test` or a plain dev run,
  // so it can't add background HTTP traffic against every other test's
  // fake badge server. Started explicitly here instead, same as the real
  // binary would on its own.
  startSleepTelemetry(runtime);

  const pairRes = await fetch(`http://127.0.0.1:${hostPort}/api/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '111111', name: 'Bedside' }),
  });
  assert.equal(pairRes.status, 200);
  const { device } = await pairRes.json();

  // Simulate the night window closing the backlight on the real console.
  // Wait a couple of poll intervals so the sampler picks it up on its own,
  // the way it would overnight on Kevin's actual console.
  await new Promise((r) => setTimeout(r, 120));
  sleep.current = { ...sleep.current, asleep: true, backlightOff: true };
  await new Promise((r) => setTimeout(r, 120));

  const lines = fs.readFileSync(SLEEP_HISTORY_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const forDevice = lines.filter((l) => l.deviceId === device.id);
  assert.ok(forDevice.length >= 2, `expected at least 2 samples, got ${forDevice.length}`);
  assert.equal(forDevice[0].backlightOff, false);
  assert.equal(forDevice[0].transition, true, 'first sample for a device is always flagged');

  const flipped = forDevice.find((l) => l.backlightOff === true);
  assert.ok(flipped, 'expected a sample after the fake badge reported backlightOff=true');
  assert.equal(flipped.transition, true, 'the backlight flip itself must be flagged');
  assert.equal(flipped.mode, 'always_on');

  // Any sample taken while backlightOff stayed true should NOT be
  // re-flagged — only the edge matters, not every sample during the night.
  const steadyAfterFlip = forDevice.filter((l) => l.backlightOff === true).slice(1);
  for (const l of steadyAfterFlip) assert.equal(l.transition, false);
});
