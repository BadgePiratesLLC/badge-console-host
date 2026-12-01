// Single-team score follow via ESPN's public site API
// (site.api.espn.com/apis/site/v2/sports/...). No key, no signup —
// this is the same unofficial-but-widely-relied-on endpoint countless
// hobby scoreboards use; ESPN has never published a formal free-tier
// contract for it (unlike NWS or Finnhub), which is the honest caveat to
// carry forward here: it can change shape without notice, more likely
// than the other two free feeds in this repo. Verified live during
// development against the NFL's Kansas City Chiefs (see docs/DECISIONS.md).

export const id = 'sports';
export const label = 'Team score';
export const description = 'Next/last game and current record for one followed team, via ESPN’s public scoreboard API (unofficial — no published SLA).';
export const defaultIntervalSeconds = 300;
export const minIntervalSeconds = 60;
export const credentialsSchema = [];
export const settingsSchema = [
  { key: 'sport', label: 'Sport path (e.g. football/nfl, basketball/nba)', type: 'text', default: 'football/nfl' },
  { key: 'team', label: 'Team abbreviation (e.g. KC, LAL)', type: 'text', default: 'KC' },
];

// Nexus 32b94558: "the sports card should only hold the last score for 2
// days, then switch to the next game" — a completed game's result holds
// the tile for this long before it flips over to the next scheduled game.
const FINAL_HOLD_MS = 48 * 60 * 60 * 1000;

// ESPN's site API has no observed field carrying an actual game-end
// timestamp — checked the team-summary, schedule, and summary/boxscore
// payloads for the Chiefs during development and all three only ever
// carry kickoff (`date`). Per the ticket's own fallback rule, treat a
// 4-hour game length as "ended" when no explicit end time shows up; the
// `comp.status?.type?.completedDate`-style check below is a defensive
// guard in case ESPN ever adds one, not something currently observed.
const DEFAULT_GAME_DURATION_MS = 4 * 60 * 60 * 1000;

function gameEndMs(comp) {
  const kickoffMs = new Date(comp.date).getTime();
  const explicit = comp.endDate || comp.status?.type?.completedDate;
  if (explicit) {
    const explicitMs = new Date(explicit).getTime();
    if (!Number.isNaN(explicitMs)) return explicitMs;
  }
  return kickoffMs + DEFAULT_GAME_DURATION_MS;
}

// "2026-11-29T18:00Z" -> "Sun 12:00 PM" — day abbreviation + 12-hour local
// clock time (the console's own local time, same as every other call
// site here uses getHours()/getMinutes() for), matching the mockup's
// "Sun 12:00 PM vs DEN" next-game format.
function formatDayTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hours24 = d.getHours();
  const ampm = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 || 12;
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${days[d.getDay()]} ${hours12}:${mm} ${ampm}`;
}

// Picks our side out of a completed game's two competitors by abbreviation
// match, and formats "W 24-17" / "L 17-24" (Nexus 365ba2c6: the tile's main
// value was the season record, "the last result" ticket AC means W/L + our
// score first, not raw away-home order).
function formatResult(home, away, abbr) {
  const us = home?.team?.abbreviation === abbr ? home : away;
  const opp = us === home ? away : home;
  // ESPN's `score` field has shipped both as a plain number/string and as
  // `{ value, displayValue }` (the shape it drifted to live during this
  // repo's development) — accept either rather than silently NaN-ing out.
  const usScore = Number(us?.score?.value ?? us?.score ?? 0);
  const oppScore = Number(opp?.score?.value ?? opp?.score ?? 0);
  const letter = usScore > oppScore ? 'W' : usScore < oppScore ? 'L' : 'T';
  return { value: `${letter} ${usScore}-${oppScore}`, opponent: opp?.team?.abbreviation };
}

// "Sun 12:00 PM vs DEN" (home) / "Sun 12:00 PM @ DEN" (away) — Nexus
// 32b94558 item 3: opponent, home/away, day and local time.
function formatNextGameValue(comp, abbr) {
  const home = comp.competitors?.find((c) => c.homeAway === 'home');
  const away = comp.competitors?.find((c) => c.homeAway === 'away');
  const isHome = home?.team?.abbreviation === abbr;
  const opponent = (isHome ? away : home)?.team?.abbreviation || '?';
  const when = formatDayTime(comp.date) || 'TBD';
  return `${when} ${isHome ? 'vs' : '@'} ${opponent}`;
}

// Nexus 05eaf268: single-slot feed (one team at a time, via the Feeds
// page's `team` setting) — the layout editor's tap-to-edit relay
// (plugin-runtime.mjs's handleEdit) had no editCardValue() to call at all,
// so retyping the team abbreviation from the badge wasn't possible; the
// Feeds page text field was the only way in. `cardId` is always this
// plugin's one card (`sports-<team>`, see poll()) since there's only ever
// one slot, but it's still checked rather than assumed, the same way every
// other plugin's editCardValue() validates its id.
export function editCardValue(settings, cardId, newValue) {
  const currentTeam = (settings?.team || 'KC').toLowerCase();
  if (cardId !== `sports-${currentTeam}`) return null;
  const cleaned = String(newValue || '').trim().toUpperCase();
  if (!cleaned) return null;
  return { ...settings, team: cleaned };
}

export async function poll(ctx) {
  const sport = ctx.settings.sport || 'football/nfl';
  const team = (ctx.settings.team || 'KC').toLowerCase();
  const url = `https://site.api.espn.com/apis/site/v2/sports/${sport}/teams/${encodeURIComponent(team)}`;

  const res = await fetch(url);
  if (res.status === 404 || res.status === 400) {
    throw new Error(`ESPN has no team "${team}" under sport "${sport}" — check both settings.`);
  }
  if (!res.ok) {
    throw new Error(`ESPN scoreboard returned HTTP ${res.status}.`);
  }
  const j = await res.json();
  const t = j.team;
  if (!t) throw new Error('ESPN response had no team data.');

  const record = t.record?.items?.find((i) => i.type === 'total')?.summary || '—';
  const abbr = t.abbreviation || team.toUpperCase();

  // Nexus 7175f3fc item 6: "KC" told Kevin nothing at a glance without
  // already knowing it means the Chiefs — ESPN's team-summary response
  // carries the actual name (t.team.name, e.g. "Chiefs") this endpoint was
  // already fetching, just never used. The badge can't measure pixel width
  // (it only sees whatever string this sends), so this falls back to the
  // abbreviation above a conservative character count instead of a true
  // fit check — CardApp's own auto-fit/ellipsis (fitTitleText()) is still
  // there as a safety net if a borderline name still doesn't fit.
  const MAX_SHORT_NAME_LEN = 10;
  const shortName = (t.name || '').toUpperCase();
  const abbrUpper = abbr.toUpperCase();
  const teamLabel = shortName && shortName.length <= MAX_SHORT_NAME_LEN ? shortName : abbrUpper;

  // Nexus 32b94558: deciding "show the final, or already move on to the
  // next game" needs the *next* game's kickoff time even while a game is
  // still inside its 48h final-score hold, and t.nextEvent (the
  // team-summary endpoint's own pointer) doesn't reliably roll over to the
  // next scheduled game the instant one ends — so always walk the full
  // schedule rather than trust nextEvent alone. A failed/empty schedule
  // fetch just falls through to the "no upcoming game found" wording below
  // (same "not worth failing the whole poll over a secondary lookup"
  // philosophy this plugin already used for the bye-week/off-season case).
  let events = [];
  try {
    const schedRes = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/${sport}/teams/${encodeURIComponent(team)}/schedule`,
    );
    if (schedRes.ok) {
      const sched = await schedRes.json();
      events = sched.events || [];
    }
  } catch {
    // keep events = [] — falls through to the "no upcoming game found" case
  }

  const comps = events.map((e) => e.competitions?.[0]).filter(Boolean);
  const live = comps.find((c) => c.status?.type?.state === 'in');

  let title = teamLabel;
  let value = '—';
  let subtitle = `no upcoming game found • ${record}`;
  let state = 'neutral';

  if (live) {
    // Rule 1: live score plus the period/clock, if ESPN provides it.
    const home = live.competitors?.find((c) => c.homeAway === 'home');
    const away = live.competitors?.find((c) => c.homeAway === 'away');
    const { value: resultValue } = formatResult(home, away, abbr);
    value = resultValue.replace(/^[WLT] /, ''); // score only — game isn't decided yet
    title = `${teamLabel} ${live.status?.period ? `Q${live.status.period}` : 'LIVE'}`;
    subtitle = `${away?.team?.abbreviation} @ ${home?.team?.abbreviation} (${live.status?.type?.shortDetail || 'live'}) • ${record}`;
    state = 'ok';
  } else {
    const completed = comps
      .filter((c) => c.status?.type?.state === 'post')
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    const upcoming = comps
      .filter((c) => c.status?.type?.state === 'pre')
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    const lastFinal = completed[completed.length - 1];
    const nextGame = upcoming[0];

    const nextKickoffMs = nextGame ? new Date(nextGame.date).getTime() : null;
    // Rule 3: "after 48h, OR as soon as the next game is closer than
    // that" — a short week (e.g. a Thursday game) can put the next
    // kickoff under 48h away before the prior final's own hold would
    // have expired; either condition flips the tile over.
    const nextGameIsSoon = nextKickoffMs !== null && nextKickoffMs - Date.now() < FINAL_HOLD_MS;

    const showFinal = lastFinal
      ? Date.now() < gameEndMs(lastFinal) + FINAL_HOLD_MS && !nextGameIsSoon
      : false;

    if (showFinal) {
      // Rule 2: show the result for 48h after the game ends.
      const home = lastFinal.competitors?.find((c) => c.homeAway === 'home');
      const away = lastFinal.competitors?.find((c) => c.homeAway === 'away');
      const { value: resultValue, opponent } = formatResult(home, away, abbr);
      value = resultValue;
      subtitle = `Final vs ${opponent || '?'} • ${record}`;
      state = 'neutral';
    } else if (nextGame) {
      // Rule 3 (and rule 4's bye-week/off-season case when a future game
      // is still on the schedule): opponent, home/away, day and local time.
      const home = nextGame.competitors?.find((c) => c.homeAway === 'home');
      const away = nextGame.competitors?.find((c) => c.homeAway === 'away');
      value = formatNextGameValue(nextGame, abbr);
      subtitle = `${away?.team?.abbreviation} @ ${home?.team?.abbreviation}, ${nextGame.status?.type?.shortDetail || 'scheduled'} • ${record}`;
      state = 'neutral';
    } else {
      // Rule 4: nothing scheduled at all (end of season) — the record.
      value = record;
      subtitle = 'no upcoming game found';
      state = 'neutral';
    }
  }

  const now = Date.now();
  return {
    cards: [
      {
        id: `sports-${team}`,
        title,
        value,
        unit: '',
        subtitle,
        state,
        icon: 'football',
        color: '#D6333F',
        order: 1,
        updatedAt: now,
        ttlSeconds: 1800,
        // See stocks.mjs's matching comment — editCardValue() above needs
        // these two set for the badge to show a text field at all.
        editLabel: 'Team',
        editValue: abbr,
      },
    ],
  };
}
