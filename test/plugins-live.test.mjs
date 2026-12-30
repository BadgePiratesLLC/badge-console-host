// Live network tests against real, free, keyless endpoints (NWS weather,
// ESPN scores) plus a real-shaped OpenClaw log — the three plugins in this
// repo that need no credential and so can be proven for real rather than
// mocked. Anthropic and OpenAI are mocked-fetch contract-tested instead, in
// plugins-anthropic-openai.test.mjs (plugin-runtime.test.mjs never touches
// these two modules — it only exercises synthetic fakePlugin() objects);
// stocks is mocked-fetch contract-tested the same way, in
// plugins-stocks.test.mjs (Nexus c7aa8e00). Verifying anthropic/openai
// against a real Admin API key needs a paid key this dev environment
// doesn't have (see each plugin's file header) and remains untested live.
//
// The openclaw test seeds its own log under a scratch HOME rather than
// reading whatever machine happens to run this suite — a CI runner has no
// `~/.openclaw` at all, and this suite must pass identically there and on
// a dev box that does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setScratchHome } from './_helpers.mjs';

const { poll: pollWeather } = await import('../src/plugins/weather.mjs');
const { poll: pollSports, editCardValue: editSportsCardValue } = await import('../src/plugins/sports.mjs');

test('weather plugin returns a real current-conditions card for a US location', { timeout: 15000 }, async () => {
  const result = await pollWeather({ settings: { lat: '39.0997', lon: '-94.5786' }, getSecret: async () => null });
  assert.equal(result.cards.length, 1);
  const card = result.cards[0];
  assert.equal(card.id, 'weather-current');
  assert.equal(typeof card.value, 'number');
  assert.ok(card.value > -60 && card.value < 140, `temp ${card.value}°F should be a plausible real reading`);
  // Not assert.ok(length > 0): weather.mjs's own header comment documents
  // "an occasional observation with both `icon` and `textDescription`
  // blank" as a real NWS response shape, not a bug (CardIcon::None is the
  // intentional fallback) — this live test flaked on exactly that (Nexus
  // a82205d6), so the assertion was stricter than the behavior it's
  // supposed to be proving.
  assert.equal(typeof card.subtitle, 'string');
  // Nexus 7175f3fc: this used to be 'none' for anything but an exactly-clear
  // reading — the badge now has a shape for every sky state that NWS's
  // `icon` URL actually reports. 'none' is still the documented, legitimate
  // fallback (weather.mjs's own header comment) for the rarer case this
  // live run just hit: both `icon` and `textDescription` blank on the
  // current observation — nothing to map, not a regression.
  assert.match(card.icon, /^(weather-(sunny|cloudy|rain|snow)|none)$/, `icon "${card.icon}" should be one of the four weather shapes, or the documented no-data fallback`);
});

test('sports plugin returns a live score, next game, or last result — never the season record (Nexus 365ba2c6)', { timeout: 15000 }, async () => {
  const result = await pollSports({ settings: { sport: 'football/nfl', team: 'KC' }, getSecret: async () => null });
  assert.equal(result.cards.length, 1);
  const card = result.cards[0];
  assert.equal(card.id, 'sports-kc');
  // Live score ("20-17"), last result ("W 24-17" / "L 17-24" / "T 20-20"),
  // or next game ("Sun 18:00 vsDEN" / "Sun 18:00 @DEN", Nexus 32b94558 —
  // 24-hour clock and no space before the opponent, to fit the firmware's
  // 15-char card value field; see sports.mjs's CARD_VALUE_MAX_LEN comment)
  // — whichever ESPN's current team state is at test time. The season
  // record this used to show ("8-2") lives in `subtitle` now, not here.
  assert.match(
    card.value,
    /^(\d+-\d+|[WLT] \d+-\d+|[A-Za-z]{3} \d{2}:\d{2} (vs|@)[A-Z?]+)$/,
    `value "${card.value}" should be a live score, W/L result, or next-game day/time/opponent`,
  );
  assert.match(card.subtitle, /\d+-\d+|—/, 'the season record should still be reachable, in the subtitle');
  // Nexus 7175f3fc: Kevin couldn't tell the sports tile was the Chiefs from
  // "KC" alone. ESPN's team short name for KC is "Chiefs" (6 chars, well
  // under the fallback threshold), so the title should always start with
  // the real name now, not the bare abbreviation — a live game appends
  // " Q3"/" LIVE" after it, hence startsWith rather than strict equality.
  assert.ok(card.title.startsWith('CHIEFS'), `title "${card.title}" should start with CHIEFS, not KC`);
  // Nexus 05eaf268: the badge only shows a tap-to-edit text field when
  // both of these are set — see editCardValue tests below for the other
  // half (an editCardValue() to actually call when that field is submitted).
  assert.equal(card.editLabel, 'Team');
  assert.equal(card.editValue, 'KC');
});

// Nexus 05eaf268: this plugin had no editCardValue() at all before —
// the Feeds page's team field was the only way to rebind this card, since
// the layout editor's tap-to-edit relay had nothing to call. Pure
// function, no network needed.
test('editCardValue rebinds the single team slot, case-insensitively matched against the current card id', () => {
  const next = editSportsCardValue({ team: 'KC' }, 'sports-kc', 'lal');
  assert.deepEqual(next, { team: 'LAL' });
});

test('editCardValue returns null for a card id that is not this plugin\'s current slot', () => {
  assert.equal(editSportsCardValue({ team: 'KC' }, 'sports-lal', 'DEN'), null);
});

test('editCardValue returns null for a blank new value, leaving the slot alone', () => {
  assert.equal(editSportsCardValue({ team: 'KC' }, 'sports-kc', '   '), null);
});

test('editCardValue defaults the current team to KC when unset, matching poll()\'s own default', () => {
  const next = editSportsCardValue({}, 'sports-kc', 'DEN');
  assert.deepEqual(next, { team: 'DEN' });
});

test('sports plugin surfaces an error (not a zero) for a bogus team', { timeout: 15000 }, async () => {
  // ESPN's bogus-team response shape has drifted over time: it has returned
  // a 404/400 (caught explicitly) and, as of this test's last update, a 200
  // with no `.team` field (caught by the generic "no team data" fallback).
  // Either way the plugin contract — throw, never fall through to a zero
  // card — holds; this regex covers both known response shapes.
  await assert.rejects(
    () => pollSports({ settings: { sport: 'football/nfl', team: 'ZZZZZ-not-a-team' }, getSecret: async () => null }),
    /ESPN has no team|ESPN response had no team data/,
  );
});

test('openclaw plugin reads a real-shaped local invocation log', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-openclaw-test-'));
  const restoreHome = setScratchHome(scratch);
  try {
    const stateDir = path.join(scratch, '.openclaw', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'nexus_invocations.jsonl'),
      `${JSON.stringify({ ts: new Date().toISOString(), host: 'ci-runner', pid: 1, script: 'test', calls: 5 })}\n`,
    );
    // Re-imported after the home dir changes so the plugin's
    // homedir()-derived LOG_PATH constant picks up the scratch dir.
    const { poll: pollOpenClaw } = await import(`../src/plugins/openclaw.mjs?t=${Date.now()}`);
    const result = await pollOpenClaw({ settings: {}, getSecret: async () => null });
    assert.equal(result.cards.length, 2);
    assert.equal(result.cards[0].id, 'openclaw-activity');
    assert.equal(result.cards[0].value, '1');
  } finally {
    restoreHome();
  }
});

test('openclaw plugin errors (not a zero) when no log exists', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-openclaw-empty-test-'));
  const restoreHome = setScratchHome(scratch);
  try {
    const { poll: pollOpenClaw } = await import(`../src/plugins/openclaw.mjs?t=${Date.now()}`);
    await assert.rejects(() => pollOpenClaw({ settings: {}, getSecret: async () => null }), /No OpenClaw local invocation log/);
  } finally {
    restoreHome();
  }
});
