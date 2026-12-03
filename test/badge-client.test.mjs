// Nexus bd61df20: a settings change fired an immediate re-poll of every
// enabled feed at once, and each one talked to the badge independently —
// the badge's own HTTP server only really handles one request at a time,
// so a pile of concurrent pushes raced each other into "This operation
// was aborted" / "fetch failed". These tests prove badge-client.mjs now
// serializes every outbound request to one in flight at a time, and that
// a card-removal push retries (and logs) instead of silently never
// landing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setScratchHome } from './_helpers.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-badge-client-test-'));
setScratchHome(scratch);

const { setBadgeToken, pushCards, pushCardRemovals } = await import('../src/badge-client.mjs');
const { LOG_PATH } = await import('../src/paths.mjs');

function trackingBadgeServer({ failFirstN = 0 } = {}) {
  let inFlight = 0;
  let maxInFlight = 0;
  let requestCount = 0;
  const received = [];
  const server = http.createServer((req, res) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    requestCount++;
    const thisRequest = requestCount;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      // Hold the response open briefly so overlapping requests would
      // actually overlap if the caller didn't serialize them.
      setTimeout(() => {
        inFlight--;
        if (thisRequest <= failFirstN) {
          req.socket.destroy(); // simulate a dropped/aborted connection
          return;
        }
        received.push(JSON.parse(body || '[]'));
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      }, 20);
    });
  });
  return { server, received, getMaxInFlight: () => maxInFlight, getRequestCount: () => requestCount };
}

test('concurrent pushCards() calls never overlap on the wire — one in flight at a time', async (t) => {
  await setBadgeToken('test-token-serialize');
  const badge = trackingBadgeServer();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
  });
  const port = badge.server.address().port;

  // Five "plugins" all firing a push at once, the way reschedule()'s
  // immediate tick() does for every enabled feed on a settings change.
  await Promise.all(
    Array.from({ length: 5 }, (_, i) => pushCards('127.0.0.1', port, [{ id: `card-${i}` }])),
  );

  assert.equal(badge.getMaxInFlight(), 1, 'badge should never see more than one request in flight at once');
  assert.equal(badge.received.length, 5);
});

test('pushCardRemovals() retries a transient failure and succeeds, logging the retry', async (t) => {
  await setBadgeToken('test-token-retry');
  const badge = trackingBadgeServer({ failFirstN: 1 }); // first request drops the connection
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
  });
  const port = badge.server.address().port;

  await pushCardRemovals('127.0.0.1', port, ['ha-card-1'], { retryDelayMs: 5 });

  assert.equal(badge.getRequestCount(), 2, 'expected one failed attempt plus one retry');
  const removal = badge.received.flat().find((c) => c.id === 'ha-card-1');
  assert.ok(removal, 'the removal eventually landed on the badge');
  assert.equal(removal.remove, true);

  const logContents = fs.readFileSync(LOG_PATH, 'utf8');
  assert.match(logContents, /card removal push failed \(attempt 1\/3\) for id\(s\) ha-card-1/);
  assert.match(logContents, /card removal for id\(s\) ha-card-1 succeeded on retry 1/);
});

test('pushCardRemovals() gives up after exhausting retries and logs every attempt', async (t) => {
  await setBadgeToken('test-token-giveup');
  const badge = trackingBadgeServer({ failFirstN: 99 }); // every request drops
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
  });
  const port = badge.server.address().port;

  await assert.rejects(
    () => pushCardRemovals('127.0.0.1', port, ['ha-card-2'], { retries: 1, retryDelayMs: 5 }),
  );
  assert.equal(badge.getRequestCount(), 2, 'expected the initial attempt plus exactly one retry');

  const logContents = fs.readFileSync(LOG_PATH, 'utf8');
  assert.match(logContents, /card removal push failed \(attempt 1\/2\) for id\(s\) ha-card-2/);
  assert.match(logContents, /card removal push failed \(attempt 2\/2\) for id\(s\) ha-card-2/);
});
