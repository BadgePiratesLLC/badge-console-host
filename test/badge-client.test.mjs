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

const { setBadgeToken, pushCards, pushCardRemovals, __test__ } = await import('../src/badge-client.mjs');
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

test('pushCardRemovals() does not let a stale retry delete a card that was legitimately re-pushed during its backoff (Codex P2)', async (t) => {
  await setBadgeToken('test-token-supersede');
  const badge = trackingBadgeServer({ failFirstN: 1 }); // only the removal's first attempt drops
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
  });
  const port = badge.server.address().port;

  // A long retryDelayMs leaves a wide window after the first (failing)
  // attempt during which the test can race a real live push in — the
  // same shape as evictFeed() queuing a removal while reschedule() (a
  // feed re-enabled a moment later) pushes the same card id again for
  // real.
  const removalPromise = pushCardRemovals('127.0.0.1', port, ['supersede-1'], { retryDelayMs: 200 });
  await new Promise((resolve) => setTimeout(resolve, 60)); // let attempt 1 fail first
  await pushCards('127.0.0.1', port, [{ id: 'supersede-1', title: 'fresh' }]);
  await removalPromise;

  assert.equal(badge.getRequestCount(), 2, 'the retry should have been skipped once the id was superseded, not sent to the badge');
  assert.equal(badge.received.length, 1, 'only the live push should have actually landed');
  const landed = badge.received[0].find((c) => c.id === 'supersede-1');
  assert.ok(landed);
  assert.notEqual(landed.remove, true, 'the live push must be the last word, not a stale removal');

  const logContents = fs.readFileSync(LOG_PATH, 'utf8');
  assert.match(logContents, /card removal for id "supersede-1" skipped — a newer live push landed/);
});

test('a live push to one device does not supersede a pending removal retry for the SAME card id on a different device (Codex P2, Nexus fc835411)', async (t) => {
  await setBadgeToken('test-token-supersede-cross-device');
  const badgeA = trackingBadgeServer({ failFirstN: 1 }); // Desk: only the removal's first attempt drops
  const badgeB = trackingBadgeServer(); // Bedside: healthy, still showing the same card id
  await new Promise((resolve) => badgeA.server.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => badgeB.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const badge of [badgeA, badgeB]) {
      badge.server.closeAllConnections();
      await new Promise((resolve) => badge.server.close(resolve));
    }
  });
  const portA = badgeA.server.address().port;
  const portB = badgeB.server.address().port;

  // Before the per-target fix, lastLivePushAt was keyed by card id alone,
  // so a live push to Bedside (device B) for the same id would wrongly
  // look like "a newer live push landed" to Desk's (device A) pending
  // removal retry, which would then skip itself and leave a ghost tile
  // on A even though nothing newer ever reached A.
  const removalPromise = pushCardRemovals('127.0.0.1', portA, ['shared-card'], { retryDelayMs: 200 });
  await new Promise((resolve) => setTimeout(resolve, 60)); // let A's attempt 1 fail first
  await pushCards('127.0.0.1', portB, [{ id: 'shared-card', title: 'still live on Bedside' }]);
  await removalPromise;

  assert.equal(badgeA.getRequestCount(), 2, 'the removal retry on device A must not have been skipped because of a push to device B');
  const removal = badgeA.received.flat().find((c) => c.id === 'shared-card');
  assert.ok(removal, `expected the removal to actually land on device A: ${JSON.stringify(badgeA.received)}`);
  assert.equal(removal.remove, true);

  assert.equal(badgeB.received.length, 1, 'the live push to device B should still have landed, unaffected');
  assert.notEqual(badgeB.received[0].find((c) => c.id === 'shared-card')?.remove, true);
});

test('a request that has already waited past the queue backlog deadline fails fast without touching the network', async () => {
  const { enqueueBadgeRequest } = __test__;
  let secondTaskRan = false;
  const blocker = enqueueBadgeRequest('q-test-1', 80, () => new Promise((resolve) => setTimeout(resolve, 60)));
  const backlogged = enqueueBadgeRequest(
    'q-test-1', 80,
    () => { secondTaskRan = true; return 'should never get here'; },
    { maxQueueWaitMs: 10 },
  );
  await blocker;
  await assert.rejects(backlogged, /queue backlog/);
  assert.equal(secondTaskRan, false, 'a request past its deadline must not fire the actual request at all');
});

test('the backlog error blames the queue, not the badge, once a call made after this one was enqueued has already succeeded (Nexus 4e6950de)', async () => {
  const { enqueueBadgeRequest } = __test__;
  // A quick call enqueued and resolved AFTER `backlogged` was enqueued —
  // proof the badge was reachable the whole time `backlogged` was waiting.
  const blocker = enqueueBadgeRequest('q-test-2', 80, () => new Promise((resolve) => setTimeout(resolve, 30)));
  const backlogged = enqueueBadgeRequest('q-test-2', 80, () => 'should never get here', { maxQueueWaitMs: 10 });
  const quickSuccess = enqueueBadgeRequest('q-test-2', 80, () => 'ok');
  await blocker;
  await quickSuccess;
  await assert.rejects(backlogged, /queue backlog, not a dead badge/);
});

test('the backlog error still blames the badge when the preceding queued call also failed', async () => {
  const { enqueueBadgeRequest, resetBacklogTrackingForTests } = __test__;
  resetBacklogTrackingForTests();
  const blocker = enqueueBadgeRequest('q-test-3', 80, () => new Promise((_, reject) => {
    setTimeout(() => reject(new Error('badge unreachable')), 60);
  }));
  const backlogged = enqueueBadgeRequest(
    'q-test-3', 80,
    () => { throw new Error('should never run'); },
    { maxQueueWaitMs: 10 },
  );
  await assert.rejects(blocker);
  await assert.rejects(backlogged, /badge is probably unreachable/);
});

test('exemptFromBacklog:true runs the queued task even past the deadline, instead of fast-failing it', async () => {
  const { enqueueBadgeRequest } = __test__;
  let ran = false;
  const blocker = enqueueBadgeRequest('q-test-4', 80, () => new Promise((resolve) => setTimeout(resolve, 30)));
  const exempt = enqueueBadgeRequest('q-test-4', 80, () => { ran = true; return 'landed'; }, { maxQueueWaitMs: 10, exemptFromBacklog: true });
  await blocker;
  const result = await exempt;
  assert.equal(ran, true, 'an exempt task must run even though it waited past maxQueueWaitMs');
  assert.equal(result, 'landed');
});

test('pushCardRemovals() uses exemptFromBacklog, so its removal is not dropped by a prior burst\'s backlog deadline (Nexus 4e6950de)', async () => {
  await setBadgeToken('test-token-removal-exempt');
  const badge = trackingBadgeServer();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const port = badge.server.address().port;
  try {
    const result = await pushCardRemovals('127.0.0.1', port, ['exempt-card'], { retries: 0 });
    assert.equal(result.ok, true);
    const removal = badge.received.flat().find((c) => c.id === 'exempt-card');
    assert.ok(removal, 'the removal landed on the badge');
  } finally {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
  }
});
