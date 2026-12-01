// Contract tests for the sports plugin's final-score hold / next-game
// hand-off (Nexus 32b94558, Kevin's own words: "the sports card should
// only hold the last score for 2 days, then switch to the next game and
// time"). Fixed-clock + mocked-fetch, the same pattern as
// plugins-stocks.test.mjs, since poll() reads both the wall clock
// (Date.now(), for the 48h hold) and the network (ESPN's team-summary and
// schedule endpoints).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { poll as pollSports } from '../src/plugins/sports.mjs';

function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

async function withFixedNow(ms, fn) {
  const RealDate = globalThis.Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      return args.length ? new RealDate(...args) : new RealDate(ms);
    }
    static now() {
      return ms;
    }
  }
  globalThis.Date = FixedDate;
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

function teamResponse({ abbr = 'KC', name = 'Chiefs', recordSummary = '8-3' } = {}) {
  return jsonResponse(200, {
    team: {
      abbreviation: abbr,
      name,
      record: { items: [{ type: 'total', summary: recordSummary }] },
    },
  });
}

// Matches the real shape confirmed live against ESPN during development:
// `competitions[0].status.period` (live quarter) sits alongside
// `status.type.state`/`shortDetail`, not nested inside `type`; score is
// `{ value, displayValue }`; `date` is kickoff, with no end-time field.
function makeEvent({ dateIso, state, period, shortDetail, homeAbbr, homeScore, awayAbbr, awayScore }) {
  return {
    date: dateIso,
    competitions: [
      {
        date: dateIso,
        status: {
          period,
          type: { state, shortDetail, completed: state === 'post' },
        },
        competitors: [
          { homeAway: 'home', team: { abbreviation: homeAbbr }, score: { value: homeScore, displayValue: String(homeScore) } },
          { homeAway: 'away', team: { abbreviation: awayAbbr }, score: { value: awayScore, displayValue: String(awayScore) } },
        ],
      },
    ],
  };
}

function scheduleResponse(events) {
  return jsonResponse(200, { events });
}

// Mirrors sports.mjs's own formatDayTime() so these tests assert the
// right day/time regardless of which timezone they happen to run in
// (Date.getHours()/getDay() are local-time calls on both sides). 24-hour
// clock, matching the fix for the firmware's 15-char CARD_VALUE_MAX_LEN
// (CardStore::Card::value is char[16], no ellipsis on overflow).
function expectedDayTime(iso) {
  const d = new Date(iso);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${days[d.getDay()]} ${hh}:${mm}`;
}

const CARD_VALUE_MAX_LEN = 15;

function withFetchFor({ team, schedule }, fn) {
  return withMockFetch(async (url) => {
    const s = String(url);
    if (s.includes('/schedule')) return schedule;
    return team;
  }, fn);
}

const KICKOFF = '2026-11-27T00:00:00Z';
const GAME_END = Date.parse(KICKOFF) + 4 * 60 * 60 * 1000; // no explicit end time -> kickoff + 4h
const FINAL_CUTOFF = GAME_END + 48 * 60 * 60 * 1000;

const LAST_FINAL = makeEvent({
  dateIso: KICKOFF,
  state: 'post',
  homeAbbr: 'BUF',
  homeScore: 13,
  awayAbbr: 'KC',
  awayScore: 10,
});

function farNextGame(dateIso = '2026-12-07T18:00:00Z') {
  return makeEvent({
    dateIso,
    state: 'pre',
    shortDetail: 'scheduled',
    homeAbbr: 'KC',
    homeScore: 0,
    awayAbbr: 'DEN',
    awayScore: 0,
  });
}

test('live game: score plus period/clock', async () => {
  const live = makeEvent({
    dateIso: '2026-11-30T18:00:00Z',
    state: 'in',
    period: 3,
    shortDetail: '8:15 - 3rd',
    homeAbbr: 'KC',
    homeScore: 14,
    awayAbbr: 'BUF',
    awayScore: 10,
  });
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([live]) }, () =>
    pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
      const card = result.cards[0];
      assert.equal(card.value, '14-10');
      assert.equal(card.title, 'CHIEFS Q3');
      assert.equal(card.state, 'ok');
      assert.match(card.subtitle, /BUF @ KC \(8:15 - 3rd\)/);
    }));
});

test('final +1h after game end: still shows the result', async () => {
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, farNextGame()]) }, () =>
    withFixedNow(GAME_END + 1 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        const card = result.cards[0];
        assert.equal(card.value, 'L 10-13');
        assert.match(card.subtitle, /Final vs BUF/);
        assert.equal(card.state, 'neutral');
      })));
});

test('final +47h after game end: still inside the 48h hold', async () => {
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, farNextGame()]) }, () =>
    withFixedNow(GAME_END + 47 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        assert.equal(result.cards[0].value, 'L 10-13');
      })));
});

test('final +49h after game end: past the 48h hold, shows the next game', async () => {
  const next = farNextGame();
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, next]) }, () =>
    withFixedNow(GAME_END + 49 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        const card = result.cards[0];
        assert.equal(card.value, `${expectedDayTime(next.date)} vsDEN`); // KC is home in farNextGame()
        assert.equal(card.state, 'neutral');
      })));
  assert.ok(FINAL_CUTOFF < GAME_END + 49 * 60 * 60 * 1000); // sanity: the fixture really is past the cutoff
});

test('next game sooner than 48h away flips over early, even inside the 48h final hold', async () => {
  // Still well within the 48h post-game hold (only 1h past game end), but
  // the next kickoff is 20h away — a short week (e.g. Thursday game)
  // should switch to the next game immediately per rule 3's "or as soon
  // as the next game is closer than that" clause.
  const soonNext = makeEvent({
    dateIso: new Date(GAME_END + 1 * 60 * 60 * 1000 + 20 * 60 * 60 * 1000).toISOString(),
    state: 'pre',
    shortDetail: 'scheduled',
    homeAbbr: 'DEN',
    homeScore: 0,
    awayAbbr: 'KC',
    awayScore: 0,
  });
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, soonNext]) }, () =>
    withFixedNow(GAME_END + 1 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        const card = result.cards[0];
        assert.match(card.value, /@DEN$/); // KC is away this time
        assert.doesNotMatch(card.value, /^[WLT] /);
      })));
});

test('bye week: next game is far out, shown once the prior final has expired', async () => {
  const afterBye = farNextGame('2026-12-14T18:00:00Z'); // ~2 weeks later, past a bye
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, afterBye]) }, () =>
    withFixedNow(GAME_END + 49 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        assert.equal(result.cards[0].value, `${expectedDayTime(afterBye.date)} vsDEN`);
      })));
});

test('off-season: no completed game in range and nothing scheduled falls back to the record', async () => {
  await withFetchFor({ team: teamResponse({ recordSummary: '11-6' }), schedule: scheduleResponse([LAST_FINAL]) }, () =>
    withFixedNow(GAME_END + 49 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        const card = result.cards[0];
        assert.equal(card.value, '11-6');
        assert.match(card.subtitle, /no upcoming game found/);
      })));
});

test('next game away from home formats with "@", not "vs"', async () => {
  const awayGame = makeEvent({
    dateIso: '2026-12-07T13:00:00Z',
    state: 'pre',
    shortDetail: 'scheduled',
    homeAbbr: 'DEN',
    homeScore: 0,
    awayAbbr: 'KC',
    awayScore: 0,
  });
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, awayGame]) }, () =>
    withFixedNow(GAME_END + 49 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        assert.equal(result.cards[0].value, `${expectedDayTime(awayGame.date)} @DEN`);
      })));
});

// Regression guard for the clipping bug Gilfoyle caught live on GAMINGCRAP
// (Nexus 32b94558): the badge's CardStore::Card::value is a fixed char[16]
// with no ellipsis on overflow, so a next-game value that's even 1 char
// over CARD_VALUE_MAX_LEN comes back from the firmware silently cut
// mid-word. Covers both the worst-case 12:00 home-game time and an
// abbreviation longer than the usual 2-3 chars.
test('next-game value never exceeds the firmware card value field width', async () => {
  const noonHomeGame = makeEvent({
    dateIso: '2026-12-13T12:00:00Z', // local noon regardless of host TZ offset within the day
    state: 'pre',
    shortDetail: 'scheduled',
    homeAbbr: 'KC',
    homeScore: 0,
    awayAbbr: 'DEN',
    awayScore: 0,
  });
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, noonHomeGame]) }, () =>
    withFixedNow(GAME_END + 49 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        assert.ok(
          result.cards[0].value.length <= CARD_VALUE_MAX_LEN,
          `value "${result.cards[0].value}" (${result.cards[0].value.length} chars) exceeds CARD_VALUE_MAX_LEN=${CARD_VALUE_MAX_LEN}`,
        );
      })));

  const longAbbrGame = makeEvent({
    dateIso: '2026-12-13T12:00:00Z',
    state: 'pre',
    shortDetail: 'scheduled',
    homeAbbr: 'KC',
    homeScore: 0,
    awayAbbr: 'ARSENAL', // longer than any real league's team code — exercises the hard clamp
    awayScore: 0,
  });
  await withFetchFor({ team: teamResponse(), schedule: scheduleResponse([LAST_FINAL, longAbbrGame]) }, () =>
    withFixedNow(GAME_END + 49 * 60 * 60 * 1000, () =>
      pollSports({ settings: { team: 'KC', sport: 'football/nfl' }, getSecret: async () => null }).then((result) => {
        assert.ok(
          result.cards[0].value.length <= CARD_VALUE_MAX_LEN,
          `value "${result.cards[0].value}" (${result.cards[0].value.length} chars) exceeds CARD_VALUE_MAX_LEN=${CARD_VALUE_MAX_LEN}`,
        );
      })));
});
