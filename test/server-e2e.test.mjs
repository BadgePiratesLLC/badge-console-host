// End-to-end: start the real server, act like the config page's own
// fetch() calls, and stand up a throwaway HTTP server playing the badge to
// prove a full round trip — pair, enable a no-credential feed, test it,
// and see a real POST /cards with the right auth header land on the fake
// badge. This is the closest this repo's automated tests get to the
// ticket's own "Done when" scenario without a physical CC13.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setScratchHome } from './_helpers.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-e2e-test-'));
setScratchHome(scratch);

// Seed a real-shaped OpenClaw invocation log so the openclaw plugin's real
// (not mocked) code path has something to read, the same way it would on
// a buyer's machine that already runs OpenClaw.
const openclawStateDir = path.join(scratch, '.openclaw', 'state');
fs.mkdirSync(openclawStateDir, { recursive: true });
fs.writeFileSync(
  path.join(openclawStateDir, 'nexus_invocations.jsonl'),
  `${JSON.stringify({ ts: new Date().toISOString(), host: 'test-host', pid: 1, script: 'test', calls: 3 })}\n`,
);

const { start, stop } = await import('../src/server.mjs');
const { updateConfig } = await import('../src/config-store.mjs');

// Every test below shares this file's one scratch config (set once, above)
// rather than getting its own — so without this, the NEXT test's start()
// calls reconcileOrphans(), which calls getCards() against whatever
// cfg.badge.host/port THIS test's pairing left behind, pointing at a fake
// badge server that this test's own cleanup just closed. getCards() is
// timeout-bounded (badge-client.mjs, 5s), so it was never a true hang, but
// ~20 tests each eating up to 5 real seconds on a dead port is what was
// blowing well past CI's actual budget for this file (observed: 30+ min on
// GH's ubuntu-latest runner, Nexus a82205d6 PR #19). Clearing the pairing
// here means the next test's reconcileOrphans() sees cfg.badge.host unset
// and returns immediately instead of waiting out that timeout.
async function teardown(badge) {
  await stop();
  // closeAllConnections(): badge-client.mjs's own keep-alive socket to
  // this fake badge otherwise holds close()'s callback open the same way
  // fixed in src/server.mjs's stop() above.
  badge.server.closeAllConnections();
  await new Promise((resolve) => badge.server.close(resolve));
  updateConfig((cfg) => { cfg.badge = { host: null, port: null, paired: false }; });
}

// validCode/deviceToken mirror what a real badge's AuthToken does (Nexus
// 2f45b023): a short-lived pairing code exchanged over POST /pair for the
// real, long-lived device token that gates POST /cards.
function fakeBadge({ validCode = '654321', deviceToken = 'test-token-123', haEntities = null, seedCards = [] } = {}) {
  const received = [];
  // Mirrors the real firmware's CardStore upsert-by-id / explicit
  // {remove:true} contract (QACode_27 docs/CardSchema.md) closely enough
  // for GET /api/cards and the reorder/remove/add routes to see real,
  // live state after a push — not just whatever was seeded once.
  const live = new Map(seedCards.map((c) => [c.id, c]));
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/ha-status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ entities: (haEntities || []).map((id) => ({ id })) }));
      return;
    }
    if (req.method === 'GET' && req.url === '/cards') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([...live.values()]));
      return;
    }
    if (req.method === 'POST' && req.url === '/cards') {
      const token = req.headers['x-auth-token'];
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const cards = JSON.parse(body || '[]');
        received.push({ token, cards });
        for (const c of cards) {
          if (c && c.remove) live.delete(c.id);
          else if (c && c.id) live.set(c.id, { ...live.get(c.id), ...c });
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/ha-config/reorder') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const { moves } = JSON.parse(body || '{}');
        for (const m of moves || []) {
          const card = live.get(m.id);
          if (card) live.set(m.id, { ...card, order: m.order });
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/ha-config/remove') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const { id } = JSON.parse(body || '{}');
        live.delete(id);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/pair') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const { code } = JSON.parse(body || '{}');
        if (code !== validCode) {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          res.end('wrong code');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: deviceToken }));
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  return { server, received };
}

test('pair -> enable openclaw feed -> test -> badge receives a real POST /cards', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41731;
  await start(hostPort);
  t.after(() => teardown(badge));

  const base = `http://127.0.0.1:${hostPort}`;

  // 1. Config page loads and lists all 8 plugins (Nexus 281ee5a2 slice 4
  // added worldclock as the 8th).
  const state1 = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(state1.feeds.length, 8);
  assert.equal(state1.badge.paired, false);

  // 2. Pair with the fake badge using its one-time 6-digit code.
  const pairRes = await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  assert.equal(pairRes.status, 200);
  assert.equal(badge.received.length, 0, 'pairing is a POST /pair exchange now, not a POST /cards probe');

  // 3. Enable the openclaw feed (no credential needed — real local data).
  const enableRes = await fetch(`${base}/api/feeds/openclaw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, intervalSeconds: 3600 }),
  });
  assert.equal(enableRes.status, 200);

  // 4. Trigger a manual test-now poll via the API — this is the actual
  // code path the "Test now" button in app.js calls.
  const testRes = await fetch(`${base}/api/feeds/openclaw/test`, { method: 'POST' });
  const testBody = await testRes.json();
  assert.equal(testBody.ok, true, JSON.stringify(testBody));

  // 5. The fake badge should now have received at least one real card push
  // (enabling the feed fires an immediate poll in addition to the explicit
  // "test now" call above, so >=1 rather than an exact count) carrying the
  // paired auth token.
  const pushes = badge.received.filter((r) => r.cards.length > 0);
  assert.ok(pushes.length >= 1);
  assert.equal(pushes.at(-1).token, 'test-token-123', 'push carries the token /pair handed back, not the code');
  assert.equal(pushes.at(-1).cards[0].id, 'openclaw-activity');

  // 6. Status now shows lastSuccess for this feed, not an error.
  const state2 = await fetch(`${base}/api/state`).then((r) => r.json());
  const feed = state2.feeds.find((f) => f.id === 'openclaw');
  assert.ok(feed.status.lastSuccess);
  assert.equal(feed.status.lastError, null);
});

test('a wrong pairing code fails pairing cleanly and never stores a token', async (t) => {
  const badge = fakeBadge({ validCode: '654321' });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41732;
  await start(hostPort);
  const base = `http://127.0.0.1:${hostPort}`;
  t.after(() => teardown(badge));

  const res = await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '000000' }),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /rejected that code/);
});

// Nexus 831d8e1a item 2: disabling a feed through the real /api/feeds/:id
// route a buyer's Feeds page actually calls has to evict that feed's
// cards right then — nothing else will ever notice afterward, since a
// disabled feed never polls again.
test('disabling a feed evicts its cards from the badge via the real /api/feeds/:id route', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41734;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/openclaw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, intervalSeconds: 3600 }),
  });
  await fetch(`${base}/api/feeds/openclaw/test`, { method: 'POST' });
  assert.ok(badge.received.some((r) => r.cards.some((c) => c.id === 'openclaw-activity')));

  badge.received.length = 0;
  const disableRes = await fetch(`${base}/api/feeds/openclaw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);

  const removals = badge.received.flatMap((r) => r.cards).filter((c) => c.remove);
  assert.ok(removals.some((c) => c.id === 'openclaw-activity'), `expected a remove push for openclaw-activity: ${JSON.stringify(badge.received)}`);
});

// Nexus 831d8e1a item 3: the host homeassistant plugin and the firmware's
// own HA-direct /ha-config can end up watching the same entity with no
// warning — that's the actual Bookshelf x3 / office-temp x2 root cause
// cited in the ticket. GET /api/state's haOverlap field is what the
// config page's warning banner reads, via findHaOverlap() in server.mjs.
test('GET /api/state reports haOverlap when the host HA plugin and the firmware /ha-config watch the same entity', async (t) => {
  const badge = fakeBadge({ haEntities: ['light.office_bookshelf', 'sensor.office_temp'] });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41735;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });

  // Configure the homeassistant plugin's state entity to collide with one
  // of the firmware's own /ha-config entities, and leave the action entity
  // pointed at something the firmware doesn't watch.
  await fetch(`${base}/api/feeds/homeassistant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { stateEntityId: 'light.office_bookshelf', actionEntityId: 'switch.not_on_firmware' } }),
  });

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.deepEqual(state.haOverlap, ['light.office_bookshelf']);
});

test('GET /api/state reports no haOverlap when the host HA plugin entity is not also on the firmware', async (t) => {
  const badge = fakeBadge({ haEntities: ['sensor.office_temp'] });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41736;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/homeassistant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { stateEntityId: 'light.not_watched_by_firmware' } }),
  });

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.deepEqual(state.haOverlap, []);
});

test('display order is a real, persisted per-feed setting — this is what the config page\'s up/down buttons drive', async (t) => {
  const hostPort = 41733;
  await start(hostPort);
  t.after(() => stop());
  const base = `http://127.0.0.1:${hostPort}`;

  // All feeds start at order 0 (config-store default) — assign distinct
  // values the way app.js's moveFeed() does after a swap: renumber every
  // feed 0..n-1 in the new order.
  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  const ids = state.feeds.map((f) => f.id);
  const reordered = [ids[1], ids[0], ...ids.slice(2)]; // swap first two
  await Promise.all(reordered.map((id, i) => fetch(`${base}/api/feeds/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order: i }),
  })));

  const state2 = await fetch(`${base}/api/state`).then((r) => r.json());
  const byId = Object.fromEntries(state2.feeds.map((f) => [f.id, f.config.order]));
  assert.equal(byId[reordered[0]], 0);
  assert.equal(byId[reordered[1]], 1);
  // Sorting by the persisted order (what app.js's renderFeeds does)
  // reproduces the swapped order, not the original plugin registration order.
  const sorted = [...state2.feeds].sort((a, b) => a.config.order - b.config.order).map((f) => f.id);
  assert.deepEqual(sorted, reordered);
});

// Nexus a82205d6: the app's own Cards list is read straight off the
// badge's GET /cards (ground truth) rather than re-derived from this
// host's config, so a badge-direct card (the firmware's own /ha-config
// watch, owned by no plugin) shows up too — read-only, clearly not this
// app's to manage.
test('GET /api/cards returns console order, enriched with ownerId, and marks a badge-direct card read-only', async (t) => {
  const badge = fakeBadge({ seedCards: [{ id: 'scene.office_accent_lights', title: 'Accent', type: 'button', order: 0 }] });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41737;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/openclaw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, intervalSeconds: 3600 }),
  });
  await fetch(`${base}/api/feeds/openclaw/test`, { method: 'POST' });

  // openclaw pushes two cards (openclaw-activity + openclaw-24h) plus the
  // one badge-direct card seeded above — not asserting an exact total since
  // this file's shared runtime singleton can carry other feeds' cards over
  // from earlier tests in the same run (see this file's header comment).
  const { cards } = await fetch(`${base}/api/cards`).then((r) => r.json());
  assert.ok(cards.length >= 3, `expected at least 3 cards, got ${cards.length}`);

  const managed = cards.find((c) => c.id === 'openclaw-activity');
  assert.equal(managed.ownerId, 'openclaw');
  assert.equal(managed.ownerLabel, 'OpenClaw activity');
  assert.equal(managed.removable, true);
  assert.equal(managed.removeScope, 'feed'); // openclaw has no removeCardValue — one card, remove = disable

  const unmanaged = cards.find((c) => c.id === 'scene.office_accent_lights');
  assert.equal(unmanaged.ownerId, null);
  // Nexus 3d4086d4 item 6: a badge-direct card is removable/reorderable
  // too now, via the badge's own /ha-config/reorder and /ha-config/remove
  // — it's just not managed through this app's cardOwner relay.
  assert.equal(unmanaged.removable, true);
  assert.equal(unmanaged.removeScope, 'ha-direct');
});

test('POST /api/cards/reorder persists for managed cards and relays a badge-direct id straight to the badge', async (t) => {
  const badge = fakeBadge({ seedCards: [{ id: 'scene.office_accent_lights', title: 'Accent', type: 'button', order: 0 }] });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41738;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/openclaw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, intervalSeconds: 3600 }),
  });
  await fetch(`${base}/api/feeds/openclaw/test`, { method: 'POST' });

  const reorderRes = await fetch(`${base}/api/cards/reorder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ moves: [{ id: 'openclaw-activity', order: 7 }, { id: 'scene.office_accent_lights', order: 0 }] }),
  });
  assert.equal(reorderRes.status, 200);
  const reorderBody = await reorderRes.json();
  assert.equal(reorderBody.moved, 2, 'both the managed and the badge-direct card count');

  // handleMove()'s refresh poll is fire-and-forget, and this file's shared
  // runtime singleton may still have an unrelated leftover poll for this
  // same feed in flight from an earlier test's reschedule() (see header
  // comment) — poll for the order to settle rather than racing a fixed
  // sleep against however many pushes land.
  const deadline = Date.now() + 2000;
  let order;
  while (Date.now() < deadline) {
    const { cards } = await fetch(`${base}/api/cards`).then((r) => r.json());
    order = cards.find((c) => c.id === 'openclaw-activity')?.order;
    if (order === 7) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(order, 7);

  const { cards: finalCards } = await fetch(`${base}/api/cards`).then((r) => r.json());
  assert.equal(finalCards.find((c) => c.id === 'scene.office_accent_lights')?.order, 0, 'badge-direct id was relayed straight to the badge');
});

test('POST /api/cards/:id/remove disables a single-instance feed (order=feed scope) and the card is gone from the badge', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41739;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/openclaw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, intervalSeconds: 3600 }),
  });
  await fetch(`${base}/api/feeds/openclaw/test`, { method: 'POST' });
  assert.ok((await fetch(`${base}/api/cards`).then((r) => r.json())).cards.some((c) => c.id === 'openclaw-activity'));

  const removeRes = await fetch(`${base}/api/cards/openclaw-activity/remove`, { method: 'POST' });
  assert.equal(removeRes.status, 200);

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(state.feeds.find((f) => f.id === 'openclaw').config.enabled, false);
  const { cards } = await fetch(`${base}/api/cards`).then((r) => r.json());
  assert.ok(!cards.some((c) => c.id === 'openclaw-activity'));
});

test('POST /api/cards/:id/remove on a multi-instance feed (stocks) drops just that symbol, feed stays enabled', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41740;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/stocks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, settings: { symbols: 'AAPL,MSFT' } }),
  });
  await fetch(`${base}/api/feeds/stocks/test`, { method: 'POST' });

  const removeRes = await fetch(`${base}/api/cards/stocks-aapl/remove`, { method: 'POST' });
  assert.equal(removeRes.status, 200);

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  const stocksFeed = state.feeds.find((f) => f.id === 'stocks');
  assert.equal(stocksFeed.config.enabled, true, 'feed stays on — only one symbol was removed');
  assert.equal(stocksFeed.config.settings.symbols, 'MSFT');
});

test('POST /api/cards/:id/remove on a badge-direct id relays to the badge\'s own /ha-config/remove', async (t) => {
  const badge = fakeBadge({ seedCards: [{ id: 'scene.office_accent_lights', title: 'Accent', type: 'button', order: 0 }] });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41741;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });

  const res = await fetch(`${base}/api/cards/scene.office_accent_lights/remove`, { method: 'POST' });
  assert.equal(res.status, 200);

  const { cards } = await fetch(`${base}/api/cards`).then((r) => r.json());
  assert.ok(!cards.some((c) => c.id === 'scene.office_accent_lights'));
});

test('POST /api/cards/add enables a not-yet-enabled single-instance feed with the submitted settings', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41742;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });

  const addRes = await fetch(`${base}/api/cards/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'sports', settings: { team: 'KC', sport: 'football/nfl' } }),
  });
  assert.equal(addRes.status, 200);

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  const sportsFeed = state.feeds.find((f) => f.id === 'sports');
  assert.equal(sportsFeed.config.enabled, true);
  assert.equal(sportsFeed.config.settings.team, 'KC');
});

test('POST /api/cards/add routes to addCardValue for an already-enabled multi-instance feed (stocks)', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41743;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/stocks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, settings: { symbols: 'AAPL' } }),
  });

  const addRes = await fetch(`${base}/api/cards/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'stocks', value: 'msft' }),
  });
  assert.equal(addRes.status, 200);

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(state.feeds.find((f) => f.id === 'stocks').config.settings.symbols, 'AAPL,MSFT');
});

test('POST /api/cards/add rejects a second instance of an already-enabled single-instance feed', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41744;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  await fetch(`${base}/api/feeds/weather`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) });

  const addRes = await fetch(`${base}/api/cards/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'weather', settings: {} }),
  });
  assert.equal(addRes.status, 400);
  const body = await addRes.json();
  assert.match(body.error, /already on your console/);
});

// Nexus a82205d6: the actual root cause the ticket traced "Bookshelf x3 /
// office temp x2" to — turn the passive haOverlap warning into a save-time
// block so a NEW double-watch can't be created from this app's own form.
test('saving the homeassistant feed is rejected when its entity already matches the badge\'s own /ha-config watch', async (t) => {
  const badge = fakeBadge({ haEntities: ['light.officebookshelf'] });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41745;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });

  const res = await fetch(`${base}/api/feeds/homeassistant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, settings: { actionEntityId: 'light.officebookshelf', baseUrl: 'http://ha.local:8123', actionService: 'light.toggle' } }),
  });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.match(body.error, /already watched directly by the badge/);

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(state.feeds.find((f) => f.id === 'homeassistant').config.enabled, false, 'the rejected save must not have gone through');
});

// Codex review on PR #19: /api/cards/add enables the homeassistant feed
// through its own branch, which skipped the overlap check above entirely —
// the add-card picker could still create the exact double-watch this fix
// is meant to prevent. Same fixture, same assertion, through the other door.
test('POST /api/cards/add is rejected when the homeassistant entity already matches the badge\'s own /ha-config watch', async (t) => {
  const badge = fakeBadge({ haEntities: ['light.officebookshelf'] });
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41746;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });

  const res = await fetch(`${base}/api/cards/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pluginId: 'homeassistant',
      settings: { actionEntityId: 'light.officebookshelf', baseUrl: 'http://ha.local:8123', actionService: 'light.toggle' },
    }),
  });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.match(body.error, /already watched directly by the badge/);

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(state.feeds.find((f) => f.id === 'homeassistant').config.enabled, false, 'the rejected add must not have gone through');
});

test('Nexus ae06dfe9 (Codex PR #6 P2): a cross-origin POST to a state-changing route is rejected, same-origin and no-Origin requests still work', async (t) => {
  const badge = fakeBadge();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  const badgePort = badge.server.address().port;

  const hostPort = 41747;
  await start(hostPort);
  t.after(() => teardown(badge));
  const base = `http://127.0.0.1:${hostPort}`;

  // The exact repro from Codex's review: an unrelated site's form/fetch
  // targeting the real badge update route, carrying its own Origin.
  const forged = await fetch(`${base}/api/badge/ota-update`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(forged.status, 403);

  // A request with no Origin header at all (curl, action-server.mjs's own
  // internal calls) is not a browser cross-site request — must still work.
  const pairNoOrigin = await fetch(`${base}/api/badge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: badgePort, code: '654321' }),
  });
  assert.equal(pairNoOrigin.status, 200);

  // The config page's own same-origin fetch (Origin matches Host) must
  // still work too.
  const sameOrigin = await fetch(`${base}/api/state`, {
    headers: { Origin: base },
  });
  assert.equal(sameOrigin.status, 200);
});
