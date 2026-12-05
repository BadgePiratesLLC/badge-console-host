import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setScratchHome } from './_helpers.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-runtime-test-'));
setScratchHome(scratch);

const { PluginRuntime } = await import('../src/plugin-runtime.mjs');
const { updateConfig, resetConfigCacheForTests } = await import('../src/config-store.mjs');
const { setBadgeToken } = await import('../src/badge-client.mjs');

function fakePlugin({ id, cards, shouldThrow, cardIdPrefixes }) {
  return {
    id,
    label: id,
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    ...(cardIdPrefixes ? { cardIdPrefixes } : {}),
    async poll() {
      if (shouldThrow) throw new Error(`${id} deliberately failed`);
      return { cards };
    },
  };
}

test('a throwing plugin never produces a push and reports the error, not a zero', async () => {
  resetConfigCacheForTests();
  const failing = fakePlugin({ id: 'failing-feed', shouldThrow: true });
  const runtime = new PluginRuntime([failing]);
  // No badge configured, so pushCards is never reached even on success —
  // this test is purely about the contract: throw in, no cards out, error surfaced.
  const result = await runtime.runOnce('failing-feed');
  assert.equal(result.ok, false);
  assert.match(result.error, /deliberately failed/);
  const status = runtime.getStatus()['failing-feed'];
  assert.ok(status.lastError);
  assert.equal(status.lastSuccess, null);
  assert.equal(status.cardCount, 0);
});

test('a succeeding plugin reports success and card count', async () => {
  resetConfigCacheForTests();
  const ok = fakePlugin({ id: 'ok-feed', cards: [{ id: 'c1', title: 'X' }, { id: 'c2', title: 'Y' }] });
  const runtime = new PluginRuntime([ok]);
  const result = await runtime.runOnce('ok-feed');
  assert.equal(result.ok, true);
  assert.equal(result.cards.length, 2);
  const status = runtime.getStatus()['ok-feed'];
  assert.equal(status.lastError, null);
  assert.ok(status.lastSuccess);
  assert.equal(status.cardCount, 2);
});

test('a plugin that violates the contract (no cards array) is treated as an error, not silently accepted', async () => {
  resetConfigCacheForTests();
  const malformed = {
    id: 'malformed-feed',
    label: 'malformed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll() { return { notCards: true }; },
  };
  const runtime = new PluginRuntime([malformed]);
  const result = await runtime.runOnce('malformed-feed');
  assert.equal(result.ok, false);
  assert.match(result.error, /no cards array/);
});

test('handleAction() routes a tapped card id to the plugin that last pushed it', async () => {
  resetConfigCacheForTests();
  const calls = [];
  const button = {
    id: 'button-feed',
    label: 'button-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll() { return { cards: [{ id: 'btn-1', type: 'button' }] }; },
    async onAction(ctx, cardId) { calls.push(cardId); },
  };
  const runtime = new PluginRuntime([button]);
  await runtime.runOnce('button-feed'); // populates cardOwner as a side effect of a successful poll
  await runtime.handleAction('btn-1');
  assert.deepEqual(calls, ['btn-1']);
});

test('handleAction() pushes a fresh poll right after a successful action, not waiting for the next scheduled one', async () => {
  resetConfigCacheForTests();
  let pollCount = 0;
  const button = {
    id: 'ha-like-feed',
    label: 'ha-like-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll() {
      pollCount++;
      return { cards: [{ id: 'btn-1', type: 'button', value: pollCount > 1 ? 'ON' : 'OFF' }] };
    },
    async onAction() {},
  };
  const runtime = new PluginRuntime([button]);
  await runtime.runOnce('ha-like-feed'); // first poll, populates cardOwner
  assert.equal(pollCount, 1);
  await runtime.handleAction('btn-1');
  // The refresh poll is fire-and-forget (handleAction must not block the
  // badge's HTTP response on it) — give its microtask a turn to settle.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(pollCount, 2);
});

test('handleAction() throws on a card id no plugin has ever pushed', async () => {
  resetConfigCacheForTests();
  const runtime = new PluginRuntime([fakePlugin({ id: 'unrelated', cards: [] })]);
  await assert.rejects(() => runtime.handleAction('never-pushed'), /No known card owner/);
});

test('handleAction() throws if the owning plugin has no onAction()', async () => {
  resetConfigCacheForTests();
  const infoOnly = fakePlugin({ id: 'info-feed', cards: [{ id: 'info-1' }] });
  const runtime = new PluginRuntime([infoOnly]);
  await runtime.runOnce('info-feed');
  await assert.rejects(() => runtime.handleAction('info-1'), /has no onAction/);
});

// Nexus 281ee5a2 slice 2/3: handleEdit() is the second half of the
// layout editor's reverse channel (see action-server.mjs's POST /edit) —
// this was the gap that made every edit on the badge's own /layout page
// 404 back to it, since the host had no /edit route at all until now.

test('handleEdit() applies a color override generically, even for a plugin with no editCardValue', async () => {
  resetConfigCacheForTests();
  const plain = fakePlugin({ id: 'plain-feed', cards: [{ id: 'plain-1', title: 'X', color: '#111111' }] });
  const runtime = new PluginRuntime([plain]);
  await runtime.runOnce('plain-feed');
  await runtime.handleEdit('plain-1', { color: '#abcdef' });
  const result = await runtime.runOnce('plain-feed');
  assert.equal(result.cards[0].color, '#abcdef');
});

test('handleEdit() hides a card generically (delete) when the plugin has no removeCardValue', async () => {
  resetConfigCacheForTests();
  const plain = fakePlugin({ id: 'plain-feed-2', cards: [{ id: 'plain-2', title: 'X' }] });
  const runtime = new PluginRuntime([plain]);
  await runtime.runOnce('plain-feed-2');
  await runtime.handleEdit('plain-2', { delete: true });
  const result = await runtime.runOnce('plain-feed-2');
  assert.deepEqual(result.cards, []);
});

test('handleEdit() throws when a value edit is requested on a plugin with no editCardValue', async () => {
  resetConfigCacheForTests();
  const plain = fakePlugin({ id: 'plain-feed-3', cards: [{ id: 'plain-3', title: 'X' }] });
  const runtime = new PluginRuntime([plain]);
  await runtime.runOnce('plain-feed-3');
  await assert.rejects(() => runtime.handleEdit('plain-3', { value: 'new' }), /doesn't support editing/);
});

test('handleEdit() routes a value edit through the owning plugin\'s editCardValue and persists it', async () => {
  resetConfigCacheForTests();
  const calls = [];
  const editable = {
    id: 'editable-feed',
    label: 'editable-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll(ctx) { return { cards: [{ id: 'ed-1', title: ctx.settings.symbol || 'AAPL' }] }; },
    editCardValue(settings, cardId, newValue) {
      calls.push([cardId, newValue]);
      if (cardId !== 'ed-1') return null;
      return { ...settings, symbol: newValue };
    },
  };
  const runtime = new PluginRuntime([editable]);
  await runtime.runOnce('editable-feed');
  await runtime.handleEdit('ed-1', { value: 'TSLA' });
  assert.deepEqual(calls, [['ed-1', 'TSLA']]);
  const result = await runtime.runOnce('editable-feed');
  assert.equal(result.cards[0].title, 'TSLA');
});

test('handleEdit() routes delete through removeCardValue when the plugin defines it', async () => {
  resetConfigCacheForTests();
  const removable = {
    id: 'removable-feed',
    label: 'removable-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll(ctx) {
      return { cards: (ctx.settings.symbols || 'A,B').split(',').map((s) => ({ id: `rm-${s.toLowerCase()}`, title: s })) };
    },
    removeCardValue(settings, cardId) {
      const symbols = String(settings.symbols || 'A,B').split(',');
      const idx = symbols.findIndex((s) => `rm-${s.toLowerCase()}` === cardId);
      if (idx < 0) return null;
      return { ...settings, symbols: symbols.filter((_, j) => j !== idx).join(',') };
    },
  };
  const runtime = new PluginRuntime([removable]);
  await runtime.runOnce('removable-feed');
  await runtime.handleEdit('rm-b', { delete: true });
  const result = await runtime.runOnce('removable-feed');
  assert.deepEqual(result.cards.map((c) => c.id), ['rm-a']);
});

test('handleEdit() throws on a card id no plugin has ever pushed', async () => {
  resetConfigCacheForTests();
  const runtime = new PluginRuntime([fakePlugin({ id: 'unrelated-2', cards: [] })]);
  await assert.rejects(() => runtime.handleEdit('never-pushed', { color: '#000000' }), /No known card owner/);
});

// Nexus 05eaf268: a value edit whose id scheme bakes the value into the
// card id (stocks-<symbol>, worldclock-<city>, sports-<team>, ha-state-
// <entity>) produces a brand-new id — the badge's /cards contract is
// upsert-only, so without an explicit removal the OLD id just sits there
// forever as a ghost tile next to the new one.
function fakeBadgeServer() {
  const received = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/cards') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push(JSON.parse(body || '[]'));
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  return { server, received };
}

test('handleEdit() explicitly removes the stale old-id card from the badge when a value edit changes the id', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token');
  const badge = fakeBadgeServer();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    // Leaving badge.host pointed at this now-closed server would break
    // every later test's runOnce() in this file (loadConfig() re-reads
    // the same on-disk scratch config resetConfigCacheForTests() doesn't
    // clear).
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  const idKeyed = {
    id: 'id-keyed-feed',
    label: 'id-keyed-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll(ctx) {
      const symbol = ctx.settings.symbol || 'AAPL';
      return { cards: [{ id: `idk-${symbol.toLowerCase()}`, title: symbol, editLabel: 'Symbol', editValue: symbol }] };
    },
    editCardValue(settings, cardId, newValue) {
      const symbol = settings.symbol || 'AAPL';
      if (cardId !== `idk-${symbol.toLowerCase()}`) return null;
      return { ...settings, symbol: newValue };
    },
  };
  const runtime = new PluginRuntime([idKeyed]);
  await runtime.runOnce('id-keyed-feed'); // pushes idk-aapl, populates cardOwner
  badge.received.length = 0;

  await runtime.handleEdit('idk-aapl', { value: 'MSFT' });

  // Two pushes land on the badge: the refresh poll's new card (idk-msft),
  // then the explicit cleanup removing the stale idk-aapl.
  const allIds = badge.received.flatMap((push) => push.map((c) => c.id));
  assert.ok(allIds.includes('idk-msft'), `expected idk-msft among pushed ids: ${JSON.stringify(allIds)}`);
  const removal = badge.received.flat().find((c) => c.id === 'idk-aapl');
  assert.ok(removal, `expected a push for stale id idk-aapl: ${JSON.stringify(badge.received)}`);
  assert.equal(removal.remove, true);
});

test('a plain runOnce() cleans up an id the plugin stops pushing, not just an explicit layout-editor edit (Nexus cbadc3da)', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-shrink');
  const badge = fakeBadgeServer();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  // Simulates a feed whose settings changed outside the layout editor
  // (e.g. a buyer unchecked a Feeds-page entity, or a direct HA watch-list
  // swap) — the SAME plugin instance just starts pushing fewer cards on
  // its own next scheduled poll, with nothing routed through handleEdit().
  let shrink = false;
  const shrinking = {
    id: 'shrinking-feed',
    label: 'shrinking-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll() {
      return { cards: shrink ? [{ id: 'keep-1', title: 'A' }] : [{ id: 'keep-1', title: 'A' }, { id: 'drop-1', title: 'B' }] };
    },
  };
  const runtime = new PluginRuntime([shrinking]);
  await runtime.runOnce('shrinking-feed'); // pushes keep-1 + drop-1, populates cardOwner for both
  badge.received.length = 0;

  shrink = true;
  await runtime.runOnce('shrinking-feed'); // same plugin, same schedule — just a smaller result this time

  const removal = badge.received.flat().find((c) => c.id === 'drop-1');
  assert.ok(removal, `expected a push removing dropped id drop-1: ${JSON.stringify(badge.received)}`);
  assert.equal(removal.remove, true);
  await assert.rejects(() => runtime.handleAction('drop-1'), /No known card owner/);
});

test('handleEdit() does not emit a stale-id removal when the edited card keeps the same id', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-2');
  const badge = fakeBadgeServer();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  const stableId = {
    id: 'stable-id-feed',
    label: 'stable-id-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll(ctx) {
      return { cards: [{ id: 'stable-1', title: ctx.settings.label || 'X', editLabel: 'Label', editValue: ctx.settings.label || 'X' }] };
    },
    editCardValue(settings, cardId, newValue) {
      if (cardId !== 'stable-1') return null;
      return { ...settings, label: newValue };
    },
  };
  const runtime = new PluginRuntime([stableId]);
  await runtime.runOnce('stable-id-feed');
  badge.received.length = 0;

  await runtime.handleEdit('stable-1', { value: 'renamed' });

  const removals = badge.received.flat().filter((c) => c.remove);
  assert.deepEqual(removals, []);
});

// Nexus 281ee5a2 slice 3: handleMove() is the drag/reorder half of the
// same reverse channel (see action-server.mjs's POST /move) — persists
// each moved card's new `order` the same generic, id-keyed way as the
// edit route's color/delete overrides.

test('handleMove() applies an order override generically, even for a plugin with no editCardValue', async () => {
  resetConfigCacheForTests();
  const plain = fakePlugin({ id: 'move-feed-1', cards: [{ id: 'mv-1', title: 'X' }] });
  const runtime = new PluginRuntime([plain]);
  await runtime.runOnce('move-feed-1');
  await runtime.handleMove([{ id: 'mv-1', order: 3 }]);
  const result = await runtime.runOnce('move-feed-1');
  assert.equal(result.cards[0].order, 3);
});

test('handleMove() reorders cards spanning two different plugins in one call', async () => {
  resetConfigCacheForTests();
  const a = fakePlugin({ id: 'move-feed-a', cards: [{ id: 'mv-a1', title: 'A' }] });
  const b = fakePlugin({ id: 'move-feed-b', cards: [{ id: 'mv-b1', title: 'B' }] });
  const runtime = new PluginRuntime([a, b]);
  await runtime.runOnce('move-feed-a');
  await runtime.runOnce('move-feed-b');
  await runtime.handleMove([{ id: 'mv-a1', order: 1 }, { id: 'mv-b1', order: 0 }]);
  const resultA = await runtime.runOnce('move-feed-a');
  const resultB = await runtime.runOnce('move-feed-b');
  assert.equal(resultA.cards[0].order, 1);
  assert.equal(resultB.cards[0].order, 0);
});

test('handleMove() throws on a card id no plugin has ever pushed', async () => {
  resetConfigCacheForTests();
  const runtime = new PluginRuntime([fakePlugin({ id: 'unrelated-3', cards: [] })]);
  await assert.rejects(() => runtime.handleMove([{ id: 'never-pushed', order: 0 }]), /No known card owner/);
});

test('handleMove() throws on an empty or malformed moves array', async () => {
  resetConfigCacheForTests();
  const runtime = new PluginRuntime([fakePlugin({ id: 'unrelated-4', cards: [] })]);
  await assert.rejects(() => runtime.handleMove([]), /non-empty array/);
  await assert.rejects(() => runtime.handleMove([{ id: '', order: 0 }]), /non-empty id/);
  await assert.rejects(() => runtime.handleMove([{ id: 'x', order: 'not-a-number' }]), /numeric order/);
});

// Nexus 281ee5a2 slice 4: handleAdd() is the "+ Add" empty-slot half of
// the same reverse channel (see action-server.mjs's POST /add) — unlike
// handleEdit()/handleMove() there is no generic fallback, since a
// brand-new card has no id yet for a generic override to key off.

test('handleAdd() throws on an unknown plugin id', async () => {
  resetConfigCacheForTests();
  const runtime = new PluginRuntime([fakePlugin({ id: 'unrelated-5', cards: [] })]);
  await assert.rejects(() => runtime.handleAdd('no-such-plugin', 'x'), /No such plugin/);
});

test('handleAdd() throws when the plugin has no addCardValue', async () => {
  resetConfigCacheForTests();
  const plain = fakePlugin({ id: 'no-add-feed', cards: [{ id: 'plain-4', title: 'X' }] });
  const runtime = new PluginRuntime([plain]);
  await assert.rejects(() => runtime.handleAdd('no-add-feed', 'x'), /doesn't support adding/);
});

test('handleAdd() routes through the plugin\'s addCardValue and persists the result', async () => {
  resetConfigCacheForTests();
  const calls = [];
  const addable = {
    id: 'addable-feed',
    label: 'addable-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll(ctx) {
      const symbols = (ctx.settings.symbols || '').split(',').filter(Boolean);
      return { cards: symbols.map((s) => ({ id: `add-${s.toLowerCase()}`, title: s })) };
    },
    addCardValue(settings, value) {
      calls.push(value);
      const symbols = (settings.symbols || '').split(',').filter(Boolean);
      return { ...settings, symbols: [...symbols, value.toUpperCase()].join(',') };
    },
  };
  const runtime = new PluginRuntime([addable]);
  await runtime.handleAdd('addable-feed', 'tsla');
  assert.deepEqual(calls, ['tsla']);
  const result = await runtime.runOnce('addable-feed');
  assert.deepEqual(result.cards.map((c) => c.id), ['add-tsla']);
});

test('handleAdd() lets addCardValue\'s rejection (e.g. max reached) propagate as-is', async () => {
  resetConfigCacheForTests();
  const capped = {
    id: 'capped-feed',
    label: 'capped-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll() { return { cards: [] }; },
    addCardValue() { throw new Error('Already have 3 symbols (max) — remove one first.'); },
  };
  const runtime = new PluginRuntime([capped]);
  await assert.rejects(() => runtime.handleAdd('capped-feed', 'x'), /already have 3/i);
});

// Nexus 831d8e1a: cardOwner now persists to config.json (next to
// cardOverrides) so a fresh PluginRuntime — standing in for a host
// restart — doesn't forget what a plugin pushed before it came up.

test('cardOwner survives across PluginRuntime instances (simulated restart)', async () => {
  resetConfigCacheForTests();
  const feed = fakePlugin({ id: 'persisted-feed', cards: [{ id: 'persisted-1', title: 'X' }] });
  const first = new PluginRuntime([feed]);
  await first.runOnce('persisted-feed');
  assert.equal(first.cardOwner.get('persisted-1'), 'persisted-feed');

  // A brand-new instance, same on-disk config — this is what happens on
  // process restart (loadConfig() itself is still cached in-process, but
  // a real restart re-reads from disk the same way resetConfigCacheForTests
  // forces here).
  resetConfigCacheForTests();
  const second = new PluginRuntime([feed]);
  assert.equal(second.cardOwner.get('persisted-1'), 'persisted-feed');
});

test('a plugin that stops pushing an id across a restart still gets it cleaned up on its first poll after restart', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-restart');
  const badge = fakeBadgeServer();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  let shrink = false;
  const shrinking = {
    id: 'restart-shrink-feed',
    label: 'restart-shrink-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll() {
      return { cards: shrink ? [{ id: 'restart-keep', title: 'A' }] : [{ id: 'restart-keep', title: 'A' }, { id: 'restart-drop', title: 'B' }] };
    },
  };
  const before = new PluginRuntime([shrinking]);
  await before.runOnce('restart-shrink-feed'); // pushes both ids, persists ownership

  // Simulate the restart: a brand-new runtime instance, in-memory
  // cardOwner wiped, but on-disk cardOwner (just persisted above) intact.
  shrink = true;
  const after = new PluginRuntime([shrinking]);
  badge.received.length = 0;
  await after.runOnce('restart-shrink-feed');

  const removal = badge.received.flat().find((c) => c.id === 'restart-drop');
  assert.ok(removal, `expected restart-drop to be removed on the first post-restart poll: ${JSON.stringify(badge.received)}`);
  assert.equal(removal.remove, true);
});

// Nexus 831d8e1a: evictFeed() is what the server's feed-disable route
// calls — a disabled feed never polls again, so nothing else would ever
// notice its last-pushed cards are now stale.

test('evictFeed() removes every id the feed owns and clears it from cardOwner', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-evict');
  const badge = fakeBadgeServer();
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  const feed = fakePlugin({ id: 'evict-feed', cards: [{ id: 'evict-1', title: 'A' }, { id: 'evict-2', title: 'B' }] });
  const runtime = new PluginRuntime([feed]);
  await runtime.runOnce('evict-feed');
  badge.received.length = 0;

  await runtime.evictFeed('evict-feed');

  const removed = badge.received.flat().filter((c) => c.remove).map((c) => c.id).sort();
  assert.deepEqual(removed, ['evict-1', 'evict-2']);
  assert.equal(runtime.cardOwner.has('evict-1'), false);
  assert.equal(runtime.cardOwner.has('evict-2'), false);
  await assert.rejects(() => runtime.handleAction('evict-1'), /No known card owner/);
});

test('evictFeed() is a no-op when the feed owns no cards', async () => {
  resetConfigCacheForTests();
  const runtime = new PluginRuntime([fakePlugin({ id: 'nothing-owned-feed', cards: [] })]);
  await assert.doesNotReject(() => runtime.evictFeed('nothing-owned-feed'));
});

// Nexus 831d8e1a: reconcileOrphans() is the startup pass — it has to
// catch ids with no ownership record at all (an older plugin build's id,
// pre-dating cardOwner tracking) as well as ids whose owning feed is
// disabled, using GET /cards as ground truth and each plugin's own
// `${id}-` prefix convention to decide what's "ours" to manage.

function fakeBadgeServerWithCards(initialCards) {
  let cards = initialCards;
  const received = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/cards') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(cards));
      return;
    }
    if (req.method === 'POST' && req.url === '/cards') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const push = JSON.parse(body || '[]');
        received.push(push);
        for (const c of push) {
          if (c.remove) cards = cards.filter((existing) => existing.id !== c.id);
          else cards = [...cards.filter((existing) => existing.id !== c.id), c];
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  return { server, received, getCards: () => cards };
}

test('reconcileOrphans() evicts a prefixed id with no ownership record at all (pre-dates cardOwner tracking)', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-reconcile-1');
  const badge = fakeBadgeServerWithCards([{ id: 'ha-action-light_officeb', title: 'stale' }]);
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  const ha = fakePlugin({ id: 'ha-action', cards: [] });
  const runtime = new PluginRuntime([ha]);
  await runtime.reconcileOrphans();

  assert.deepEqual(badge.getCards(), []);
  const removal = badge.received.flat().find((c) => c.id === 'ha-action-light_officeb');
  assert.ok(removal, `expected the orphan id to be removed: ${JSON.stringify(badge.received)}`);
});

test('reconcileOrphans() evicts an id whose owning feed is now disabled', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-reconcile-2');
  const badge = fakeBadgeServerWithCards([{ id: 'stocks-aapl', title: 'frozen' }]);
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
    cfg.cardOwner = { 'stocks-aapl': 'stocks' };
    cfg.feeds.stocks = { enabled: false, order: 0, settings: {} };
  });

  const stocks = fakePlugin({ id: 'stocks', cards: [] });
  const runtime = new PluginRuntime([stocks]);
  await runtime.reconcileOrphans();

  const removal = badge.received.flat().find((c) => c.id === 'stocks-aapl');
  assert.ok(removal, `expected the disabled feed's frozen card to be removed: ${JSON.stringify(badge.received)}`);
});

test('reconcileOrphans() leaves an id alone when its owning feed is enabled, letting that plugin\'s own poll settle it', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-reconcile-3');
  const badge = fakeBadgeServerWithCards([{ id: 'stocks-aapl', title: 'still owned' }]);
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
    cfg.cardOwner = { 'stocks-aapl': 'stocks' };
    cfg.feeds.stocks = { enabled: true, order: 0, settings: {} };
  });

  const stocks = fakePlugin({ id: 'stocks', cards: [] });
  const runtime = new PluginRuntime([stocks]);
  await runtime.reconcileOrphans();

  assert.deepEqual(badge.received, []);
});

test('reconcileOrphans() leaves an id alone when it does not match any registered plugin\'s id prefix', async (t) => {
  resetConfigCacheForTests();
  await setBadgeToken('test-token-reconcile-4');
  const badge = fakeBadgeServerWithCards([{ id: 'firmware-builtin-clock', title: 'not ours' }]);
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  const runtime = new PluginRuntime([fakePlugin({ id: 'stocks', cards: [] })]);
  await runtime.reconcileOrphans();

  assert.deepEqual(badge.received, []);
});

test('reconcileOrphans() evicts an HA card whose id does not share the plugin\'s own id prefix (Nexus 3647aa92, PR18)', async (t) => {
  // The homeassistant plugin's id is 'homeassistant' but its card ids are
  // 'ha-state-*'/'ha-action-*' — a plain `${p.id}-` prefix check never
  // matches those, so these cards went un-reconciled forever. The plugin
  // declares cardIdPrefixes to fix the mismatch.
  resetConfigCacheForTests();
  await setBadgeToken('test-token-reconcile-ha');
  const badge = fakeBadgeServerWithCards([{ id: 'ha-action-light_officeb', title: 'stale' }]);
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.badge.host = ''; cfg.badge.port = 80; });
  });
  updateConfig((cfg) => {
    cfg.badge.host = '127.0.0.1';
    cfg.badge.port = badge.server.address().port;
  });

  const ha = fakePlugin({ id: 'homeassistant', cards: [], cardIdPrefixes: ['ha-state-', 'ha-action-'] });
  const runtime = new PluginRuntime([ha]);
  await runtime.reconcileOrphans();

  assert.deepEqual(badge.getCards(), []);
  const removal = badge.received.flat().find((c) => c.id === 'ha-action-light_officeb');
  assert.ok(removal, `expected the orphan HA id to be removed: ${JSON.stringify(badge.received)}`);
});

test('reconcileOrphans() removes a card from a device whose own curated tile list excludes it, without touching cardOwner another device still depends on (Codex P2, Nexus fc835411)', async (t) => {
  // A curated device's tile-list removal that never reached the badge
  // (e.g. the host restarted before the removal push landed) leaves a
  // ghost tile that _pushToDevices()'s normal per-push diff can't catch —
  // devicePushedIds starts empty every boot. Startup reconciliation must
  // sweep it even though the id is still a perfectly live, enabled
  // plugin's card (so the owner-based orphan check alone would skip it)
  // — and must not touch cardOwner/cardOverrides doing so, since another
  // device can legitimately still be showing the same id.
  resetConfigCacheForTests();
  await setBadgeToken('test-token-reconcile-device-exclude');
  const { setDeviceToken } = await import('../src/badge-client.mjs');
  await setDeviceToken('bedside', 'tok-bedside');
  const badge = fakeBadgeServerWithCards([{ id: 'stocks-aapl', title: 'ghost on this badge' }]);
  await new Promise((resolve) => badge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    badge.server.closeAllConnections();
    await new Promise((resolve) => badge.server.close(resolve));
    updateConfig((cfg) => { cfg.devices = {}; });
  });
  updateConfig((cfg) => {
    cfg.cardOwner = { 'stocks-aapl': 'stocks' };
    cfg.feeds.stocks = { enabled: true, order: 0, settings: {} };
    cfg.devices = {
      bedside: { id: 'bedside', host: '127.0.0.1', port: badge.server.address().port, tiles: ['worldclock-tokyo'] },
    };
  });

  const stocks = fakePlugin({ id: 'stocks', cards: [] });
  const runtime = new PluginRuntime([stocks]);
  await runtime.reconcileOrphans();

  const removal = badge.received.flat().find((c) => c.id === 'stocks-aapl');
  assert.ok(removal, `expected the device-excluded card to be removed from this device: ${JSON.stringify(badge.received)}`);
  assert.equal(removal.remove, true);
  assert.equal(runtime.cardOwner.get('stocks-aapl'), 'stocks', 'global ownership must survive — another device can still legitimately show this id');
});

test('reschedule only arms timers for enabled feeds, respecting minIntervalSeconds', async () => {
  resetConfigCacheForTests();
  const feed = fakePlugin({ id: 'scheduled-feed', cards: [] });
  const runtime = new PluginRuntime([feed]);
  updateConfig((cfg) => {
    cfg.feeds['scheduled-feed'] = { enabled: true, intervalSeconds: 1, order: 0, settings: {} };
  });
  runtime.start();
  assert.equal(runtime.timers.size, 1);
  runtime.stop();
  assert.equal(runtime.timers.size, 0);
});

test('reschedule(pluginId) only touches that feed, leaving other feeds\' timers alone (Nexus 4e6950de)', async () => {
  resetConfigCacheForTests();
  const changed = fakePlugin({ id: 'changed-feed', cards: [] });
  const untouched = fakePlugin({ id: 'untouched-feed', cards: [] });
  const runtime = new PluginRuntime([changed, untouched]);
  updateConfig((cfg) => {
    cfg.feeds['changed-feed'] = { enabled: true, intervalSeconds: 60, order: 0, settings: {} };
    cfg.feeds['untouched-feed'] = { enabled: true, intervalSeconds: 60, order: 1, settings: {} };
  });
  runtime.start();
  const untouchedTimerBefore = runtime.timers.get('untouched-feed');

  runtime.reschedule('changed-feed');

  assert.equal(runtime.timers.get('untouched-feed'), untouchedTimerBefore, 'untouched feed\'s timer must not be re-armed by a targeted reschedule');
  runtime.stop();
});

test('reschedule(pluginId) debounces a burst of config changes to the same feed into one poll (Nexus 4e6950de)', async () => {
  resetConfigCacheForTests();
  let pollCount = 0;
  const feed = {
    id: 'burst-feed',
    label: 'burst-feed',
    defaultIntervalSeconds: 60,
    minIntervalSeconds: 1,
    credentialsSchema: [],
    settingsSchema: [],
    async poll() {
      pollCount++;
      return { cards: [] };
    },
  };
  const runtime = new PluginRuntime([feed]);
  updateConfig((cfg) => {
    cfg.feeds['burst-feed'] = { enabled: true, intervalSeconds: 60, order: 0, settings: {} };
  });

  // Four back-to-back config POSTs to the same feed, the way four
  // settings changes queued 16 immediate pushes before this fix.
  runtime.reschedule('burst-feed');
  runtime.reschedule('burst-feed');
  runtime.reschedule('burst-feed');
  runtime.reschedule('burst-feed');

  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(pollCount, 1, 'four reschedules to the same feed within the debounce window must only poll once');
  runtime.stop();
});
