// Talks to the badge's POST /cards endpoint (docs/CardSchema.md in the
// QACode_27 firmware repo is the wire contract this mirrors). The badge
// never receives anything but cards and the one shared auth token it
// generated for itself — see credential-store.mjs for where that token
// lives on this side.

import { getSecret, setSecret, deleteSecret } from './credential-store.mjs';
import { log } from './logger.mjs';

const SERVICE = 'badge-console-host';
const TOKEN_ACCOUNT = 'badge-token';

export async function getBadgeToken() {
  return getSecret(SERVICE, TOKEN_ACCOUNT);
}

export async function setBadgeToken(token) {
  return setSecret(SERVICE, TOKEN_ACCOUNT, token);
}

// Nexus fc835411: each badge has always generated its OWN token at pairing
// (see exchangePairCode() below) — the host just never had anywhere to
// keep more than one. Device tokens live under their own account per
// deviceId; "desk" is ALSO mirrored into the legacy TOKEN_ACCOUNT key so
// every pre-existing call below that still calls getBadgeToken() with no
// deviceId (OTA, Wi-Fi, rename, factory-reset — all deliberately left
// single-device in this ticket, see config-store.mjs's header comment)
// keeps working unchanged.
function deviceTokenAccount(deviceId) {
  return `badge-token:${deviceId}`;
}

export async function getDeviceToken(deviceId) {
  if (deviceId === 'desk') {
    const legacy = await getBadgeToken();
    if (legacy) return legacy;
  }
  return getSecret(SERVICE, deviceTokenAccount(deviceId));
}

export async function setDeviceToken(deviceId, token) {
  if (deviceId === 'desk') await setBadgeToken(token);
  return setSecret(SERVICE, deviceTokenAccount(deviceId), token);
}

export async function deleteDeviceToken(deviceId) {
  if (deviceId === 'desk') await deleteSecret(SERVICE, TOKEN_ACCOUNT);
  return deleteSecret(SERVICE, deviceTokenAccount(deviceId));
}

// Nexus bd61df20: a settings change fires an immediate re-poll of every
// enabled feed at once (plugin-runtime.mjs reschedule()'s "fire once
// immediately"), and each poll that gets cards talks to the badge on its
// own. The badge's own HTTP server only really handles one request at a
// time, so a pile of concurrent pushes — plus the buyer's own GET / in a
// browser — raced each other into "This operation was aborted" / "fetch
// failed". Route every outbound request to the badge through one FIFO
// queue so only one is ever in flight, no matter how many plugins (or
// handlers) asked at once.
//
// Codex review on the PR for this (bd61df20): the browser's own `GET /`
// loop (app.js's loadState(), every 10s — /ha-status + /ota-status +
// /cards) can enqueue work faster than a genuinely unreachable badge
// drains it, since each queued call still pays its own timeoutMs before
// failing. A request that has already waited past maxQueueWaitMs is
// almost certainly stale by the time its turn comes up, so skip the
// network call entirely and fail it fast instead — that keeps the queue
// draining at "reject immediately" speed during an outage instead of
// "wait out a 4-5s timeout per queued item," and callers see a clear
// backlog error rather than a late, meaningless success/failure.
const DEFAULT_MAX_QUEUE_WAIT_MS = 20000;

// Nexus fc835411: one FIFO queue PER BADGE (keyed by host:port), not one
// global queue for the whole host — a slow/unreachable Bedside must never
// make Desk's pushes wait behind it. A single-device install only ever
// touches one key, so this is behavior-identical to the one queue this
// used to be.
const queues = new Map(); // "host:port" -> { chain: Promise, lastSuccessAt }

function queueStateFor(host, port) {
  const key = `${host}:${Number(port) || 80}`;
  let state = queues.get(key);
  if (!state) {
    state = { chain: Promise.resolve(), lastSuccessAt: 0 };
    queues.set(key, state);
  }
  return state;
}

// Nexus 4e6950de: the backlog-deadline error below used to always say "the
// badge is probably unreachable", even when the badge was answering fine
// and the queue was just long (a burst of config-change re-polls landed 16
// pushes in 6s; 3 timed out in the backlog while 15/15 plain GETs in the
// same window succeeded). Track the last time ANY queued call actually
// reached THIS badge; if that happened after this call was enqueued, the
// badge was reachable for the whole time this call was waiting, so the
// failure is the queue, not the badge.
function enqueueBadgeRequest(host, port, fn, { maxQueueWaitMs = DEFAULT_MAX_QUEUE_WAIT_MS, exemptFromBacklog = false } = {}) {
  const state = queueStateFor(host, port);
  const enqueuedAt = Date.now();
  const run = () => {
    if (!exemptFromBacklog) {
      const waitedMs = Date.now() - enqueuedAt;
      if (waitedMs > maxQueueWaitMs) {
        const badgeIsReachable = state.lastSuccessAt >= enqueuedAt;
        const reason = badgeIsReachable
          ? 'other requests are reaching it fine — this is a queue backlog, not a dead badge'
          : 'the badge is probably unreachable';
        throw new Error(`Badge request queue backlog — waited ${Math.round(waitedMs / 1000)}s for a turn (limit ${Math.round(maxQueueWaitMs / 1000)}s); ${reason}.`);
      }
    }
    return fn();
  };
  const result = state.chain.then(run, run);
  result.then(() => { state.lastSuccessAt = Date.now(); }, () => {});
  state.chain = result.then(() => undefined, () => undefined);
  return result;
}

function badgeUrl(host, port, pathname) {
  const p = Number(port) || 80;
  return `http://${host}:${p}${pathname}`;
}

/**
 * POST an array of cards to the badge. Throws on network failure, non-2xx,
 * or a missing/expired token — callers (the poll scheduler, or the pairing
 * flow) decide what that means for their own status reporting; this
 * function's only job is the HTTP round trip.
 */
export async function pushCards(host, port, cards, opts = {}) {
  return enqueueBadgeRequest(host, port, () => pushCardsNow(host, port, cards, opts));
}

async function pushCardsNow(host, port, cards, { timeoutMs = 5000, actionPort, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json', 'X-Auth-Token': token };
    // Tells the badge where to call back on a button-card tap (see
    // action-server.mjs). Omitted entirely if this host has no action
    // server running — the badge just can't report taps, nothing else
    // about the push changes.
    if (actionPort) headers['X-Action-Port'] = String(actionPort);
    const res = await fetch(badgeUrl(host, port, '/cards'), {
      method: 'POST',
      headers,
      body: JSON.stringify(cards),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(`Badge rejected push (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    // Nexus bd61df20 (Codex P2): recorded on every successful LIVE push
    // (never a removal push itself) so pushCardRemovals() below can tell
    // a card that's genuinely gone from one that came back for real while
    // a removal retry was still in its backoff.
    for (const c of cards) {
      if (c && c.id && !c.remove) lastLivePushAt.set(livePushKey(host, port, c.id), Date.now());
    }
    return { ok: true, status: res.status, body: text };
  } finally {
    clearTimeout(timer);
  }
}

// Nexus fc835411 (Codex P2): multiple devices can show the same card id —
// without the host/port in the key, a live push of that id to Bedside
// would supersede a pending removal on Desk that no newer push actually
// reached. Keyed per-target, same as the request queues themselves.
function livePushKey(host, port, id) {
  return `${host}:${Number(port) || 80}|${id}`;
}

const lastLivePushAt = new Map(); // livePushKey(host,port,id) -> Date.now() of its last non-removal push to that target

/**
 * POST a set of explicit `{ id, remove: true }` cards, retrying on
 * failure (Nexus bd61df20). Before this, a removal push that lost the
 * scramble above (serialized now, but the badge can still legitimately
 * reject/timeout a request once in a while) just silently never landed —
 * the "remove this card" result the buyer already saw a 200 for in the
 * UI, not reflected on the badge, until a human (Jared, manually, with
 * 25s gaps) noticed and retried by hand. One retry after a short backoff
 * covers the transient case without turning a genuinely dead badge into
 * an infinite loop; every attempt (and the final give-up) is logged so a
 * removal that still doesn't land has a paper trail instead of silence.
 *
 * Codex P2 on the same PR: a feed disabled then re-enabled before a
 * removal's retry fires (evictFeed() queues the removal, reschedule()
 * re-pushes the same id) must not let the stale retry delete the card
 * that just came back for real. Before each attempt, drop any id that's
 * been live-pushed since this removal was first requested — the card
 * clearly isn't stale anymore, regardless of why the earlier attempt
 * failed.
 *
 * Nexus 4e6950de: removals are enqueued with `exemptFromBacklog: true`.
 * A live feed poll queued behind a burst can fail fast past the 20s
 * backlog deadline and just lose that poll cycle — the next one covers
 * it. A removal has no "next cycle"; this one 1.2s retry is all it gets,
 * and if the retry lands in the same backlog it gets fast-failed and the
 * card never comes off the badge. Removals wait out the real queue
 * instead of giving up on it.
 */
export async function pushCardRemovals(host, port, ids, { actionPort, retries = 2, retryDelayMs = 1000, token } = {}) {
  const requestedAt = Date.now();
  let pending = [...ids];
  let lastErr;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    // The supersede check runs INSIDE the queued task, not before
    // enqueueing it — the whole point is to see whatever the most recent
    // live push did, and the queue's FIFO ordering is what guarantees any
    // live push enqueued earlier has already landed by the time this
    // attempt actually gets its turn. Checking before enqueueing would
    // leave the exact race Codex flagged: a live push that slips in
    // between the check and this attempt's turn on the wire.
    const result = await enqueueBadgeRequest(host, port, () => {
      pending = pending.filter((id) => {
        const pushedAt = lastLivePushAt.get(livePushKey(host, port, id));
        const supersededByNewerPush = pushedAt && pushedAt > requestedAt;
        if (supersededByNewerPush) {
          log.info(`card removal for id "${id}" skipped — a newer live push landed before this retry's turn.`);
        }
        return !supersededByNewerPush;
      });
      if (pending.length === 0) return { ok: true, status: 200, body: '', skipped: true };
      return pushCardsNow(host, port, pending.map((id) => ({ id, remove: true })), { actionPort, token });
    }, { exemptFromBacklog: true }).catch((e) => {
      lastErr = e;
      return null;
    });
    if (result === null) {
      log.error(`card removal push failed (attempt ${attempt}/${retries + 1}) for id(s) ${pending.join(', ')}: ${lastErr.message}`);
      if (attempt <= retries) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      continue;
    }
    if (result.skipped) return result;
    if (attempt > 1) {
      log.info(`card removal for id(s) ${pending.join(', ')} succeeded on retry ${attempt - 1}.`);
    }
    return result;
  }
  throw lastErr;
}

/**
 * GET the badge's own card snapshot (Nexus 831d8e1a). Unauthenticated on
 * the badge's side (same reasoning as the layout page — see
 * UsageServer.cpp's handleCardsGet) and used here only to reconcile this
 * host's idea of what it owns against what the badge is actually holding,
 * never to render anything a buyer sees.
 */
export async function getCards(host, port, opts = {}) {
  return enqueueBadgeRequest(host, port, () => getCardsNow(host, port, opts));
}

async function getCardsNow(host, port, { timeoutMs = 5000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/cards'), { signal: controller.signal });
    if (!res.ok) throw new Error(`Badge rejected GET /cards (HTTP ${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET the badge's firmware-direct Home Assistant watch list (Nexus
 * 831d8e1a) — the entities /ha-config told the badge to watch straight
 * from HA over its own websocket, independent of anything this host's
 * homeassistant plugin pushes. Token-gated like /cards POST. Used to warn
 * when the same entity is double-watched by both paths (see server.mjs's
 * /api/state haOverlap field).
 */
export async function getHaStatus(host, port, opts = {}) {
  return enqueueBadgeRequest(host, port, () => getHaStatusNow(host, port, opts));
}

async function getHaStatusNow(host, port, { timeoutMs = 4000 } = {}) {
  const token = await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/ha-status'), {
      headers: { 'X-Auth-Token': token },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Badge rejected /ha-status (HTTP ${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /ha-config/reorder (Nexus 3d4086d4 item 6) — moves one or more of
 * the badge's own HA-direct cards within its own watch list. Token-gated
 * like /ha-status. `moves` is the same {id, order}[] shape
 * /api/cards/reorder already takes from the browser; server.mjs splits out
 * just the HA-direct subset before calling this.
 */
export async function reorderHaEntities(host, port, moves, opts = {}) {
  return enqueueBadgeRequest(host, port, () => reorderHaEntitiesNow(host, port, moves, opts));
}

async function reorderHaEntitiesNow(host, port, moves, { timeoutMs = 5000 } = {}) {
  const token = await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/ha-config/reorder'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify({ moves }),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`Badge rejected HA reorder (HTTP ${res.status}): ${text.slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /ha-config/remove (Nexus 3d4086d4 item 6) — drops one of the
 * badge's own HA-direct cards from its watch list entirely. Token-gated
 * like /ha-status. This app has no HA host/token to re-POST the whole
 * /ha-config body with, which is exactly why the badge exposes this as a
 * standalone route instead of requiring a full reconfigure.
 */
export async function removeHaEntity(host, port, id, opts = {}) {
  return enqueueBadgeRequest(host, port, () => removeHaEntityNow(host, port, id, opts));
}

async function removeHaEntityNow(host, port, id, { timeoutMs = 5000 } = {}) {
  const token = await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/ha-config/remove'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify({ id }),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`Badge rejected HA remove (HTTP ${res.status}): ${text.slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET the badge's own OTA status (Nexus ad98fbf6): the version it's
 * currently running plus whatever its OtaWorker last found during its
 * periodic 6h check or an explicit checkBadgeForUpdate() below —
 * token-gated the same way /cards is. Shape: { currentVersion,
 * availableVersion: string|null, checking: boolean }.
 */
export async function getOtaStatus(host, port, opts = {}) {
  return enqueueBadgeRequest(host, port, () => getOtaStatusNow(host, port, opts));
}

async function getOtaStatusNow(host, port, { timeoutMs = 4000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/ota-status'), {
      headers: { 'X-Auth-Token': token },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Badge rejected /ota-status (HTTP ${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /ota-check — ask the badge to re-check its manifest right now
 * instead of waiting for its own 6h background cycle. Non-blocking on the
 * badge's side; the result shows up on the NEXT getOtaStatus() call, not
 * in this one's response.
 */
export async function checkBadgeForUpdate(host, port, opts = {}) {
  return enqueueBadgeRequest(host, port, () => checkBadgeForUpdateNow(host, port, opts));
}

async function checkBadgeForUpdateNow(host, port, { timeoutMs = 5000 } = {}) {
  const token = await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/ota-check'), {
      method: 'POST',
      headers: { 'X-Auth-Token': token },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Badge rejected /ota-check (HTTP ${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /ota-update — tell the badge to install whatever version its last
 * check reported available, then CONFIRM the badge actually came back on
 * that version before reporting success (Nexus 4e6cc6f3 / ad98fbf6).
 *
 * The badge blocks on its side for the whole download/flash and a
 * successful install restarts it mid-response, so the connection usually
 * just drops (or our own timeoutMs abort fires first). A dropped
 * connection is NOT evidence of success: it looks the same as a badge
 * that rejected the signature and rebooted, browned out, or fell off
 * Wi-Fi. Previously a drop/abort was returned as { ok: true, restarted:
 * true }, so the host reported "success" for an install that never
 * landed. Now:
 *   1. read /ota-status first, which gives the version we expect to land
 *      (availableVersion) and the one we are leaving (currentVersion);
 *   2. POST /ota-update; if the badge answers with an error, throw it as before;
 *   3. on drop/abort OR a 2xx, re-poll /ota-status until currentVersion
 *      equals the expected version → { ok: true, verified: true, ... };
 *      if the window expires and the badge is unreachable or still on
 *      another version, throw. The route turns that into a 502.
 */
export async function triggerBadgeUpdate(host, port, {
  timeoutMs = 45000,
  verifyTimeoutMs = Number(process.env.BADGE_OTA_VERIFY_TIMEOUT_MS) || 180000,
  pollIntervalMs = Number(process.env.BADGE_OTA_VERIFY_POLL_MS) || 5000,
} = {}) {
  const token = await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');

  const before = await getOtaStatus(host, port);
  const expected = before && before.availableVersion;
  if (!expected) throw new Error('no update available - POST /ota-check first');
  const previous = before.currentVersion ?? null;

  let restarted = false;
  try {
    // Queued like every other badge request (Nexus bd61df20) — the badge
    // is about to be busy flashing anyway, so letting a scheduled feed
    // push jump in front of/alongside this just adds another doomed
    // request to the pile.
    await enqueueBadgeRequest(host, port, async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(badgeUrl(host, port, '/ota-update'), {
          method: 'POST',
          headers: { 'X-Auth-Token': token },
          signal: controller.signal,
        });
        const text = await res.text().catch(() => '');
        if (!res.ok) {
          let reason = text;
          try { reason = JSON.parse(text).error || text; } catch { /* non-JSON body, use as-is */ }
          throw new Error(reason || `Badge rejected /ota-update (HTTP ${res.status})`);
        }
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (e) {
    // A real failure the badge told us about explicitly (the `!res.ok`
    // branch above) is a plain Error, so rethrow it. AbortError (our
    // timeout) or a TypeError "fetch failed" (socket reset/refused) is what
    // a badge restarting mid-request looks like, but it is only a
    // *candidate* success until the version check below confirms it.
    if (!(e.name === 'AbortError' || e instanceof TypeError)) throw e;
    restarted = true;
  }

  const deadline = Date.now() + verifyTimeoutMs;
  let lastSeen = null;
  let lastErr = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    try {
      const st = await getOtaStatus(host, port);
      lastSeen = st.currentVersion ?? null;
      lastErr = null;
      if (lastSeen === expected) {
        return { ok: true, verified: true, restarted, previousVersion: previous, currentVersion: lastSeen };
      }
    } catch (e) {
      lastErr = e; // still flashing/rebooting, so keep polling until the deadline
    }
  }
  const secs = Math.round(verifyTimeoutMs / 1000);
  if (lastSeen !== null && lastErr === null) {
    throw new Error(`Update did not land: badge is running ${lastSeen} ${secs}s after /ota-update, expected ${expected}.`);
  }
  throw new Error(`Could not confirm the update: badge did not answer /ota-status on ${expected} within ${secs}s (last error: ${lastErr ? lastErr.message : 'none'}).`);
}

/**
 * Pairing (Nexus 2f45b023): exchange the 6-digit code shown on the badge's
 * own Pair screen for its long-lived device token, over POST /pair. The
 * human never sees or types that token — this is the one function that
 * does, and only once per pairing. A 401 means the code was wrong, 410
 * means it expired or was already used (badge generates a fresh one each
 * time its Pair screen opens), 429 means the badge's own lockout tripped
 * after repeated wrong codes; a network error means wrong host/port or the
 * badge is off. All four are reported back verbatim rather than collapsed
 * into one message, since the fix a buyer needs is different for each.
 */
export async function exchangePairCode(host, port, code) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(badgeUrl(host, port, '/pair'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      signal: controller.signal,
    });
    if (res.status === 401) return { ok: false, reason: 'Badge rejected that code — check it against the badge\'s Pair screen.' };
    if (res.status === 410) return { ok: false, reason: 'That code expired or was already used — get a fresh one from the badge\'s Pair screen.' };
    if (res.status === 429) return { ok: false, reason: 'Too many wrong codes were entered — the badge is locked out for a few minutes.' };
    if (!res.ok) return { ok: false, reason: `Badge responded HTTP ${res.status}.` };
    const body = await res.json().catch(() => null);
    if (!body?.token) return { ok: false, reason: 'Badge accepted the code but did not return a token.' };
    return { ok: true, token: body.token };
  } catch (e) {
    return { ok: false, reason: `Could not reach ${host}:${port} — ${e.message}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /wifi {ssid, password} — Nexus 4c522109 section A1: change the
 * badge's Wi-Fi while it's still online. Token-gated on the badge's side
 * and rate-limited there like /pair (one change at a time, plus a cooldown
 * after it resolves) — a 429 here means that, not a wrong password (there
 * is no password check on this side of the wire at all). A 409 means the
 * badge has no known-good network on file to roll back to and refused to
 * even try. This function never logs or returns the password anywhere;
 * the caller's own copy is this function's only read of it.
 */
export async function changeWifi(host, port, ssid, password, { token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) return { ok: false, reason: 'Badge is not paired yet — no auth token stored.' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(badgeUrl(host, port, '/wifi'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify({ ssid, password }),
      signal: controller.signal,
    });
    if (res.status === 429) {
      return { ok: false, reason: 'A Wi-Fi change is already in progress on the badge, or one just finished — try again shortly.' };
    }
    if (res.status === 409) {
      return { ok: false, reason: 'The badge has no known-good network on file to roll back to, so it refused to switch.' };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, reason: `Badge rejected the request (HTTP ${res.status}): ${text.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (e) {
    // Nexus 4c522109 hardware verify: firmware ≤2.4.9 calls WiFi.begin()
    // inside the /wifi handler, so the link drops before its 202 is sent —
    // the request WAS accepted, the reply just never arrives. A timeout
    // (abort) after the request went out is therefore "unconfirmed", not
    // "failed": hand back to the caller to poll /wifi-status, which is the
    // real source of truth. A connect-level error (refused/unreachable)
    // means the request never landed and stays a hard failure.
    if (e.name === 'AbortError') {
      return { ok: true, unconfirmed: true };
    }
    return { ok: false, reason: `Could not reach ${host}:${port} — ${e.message}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /wifi-status — poll target for the change kicked off above. Never
 * carries a password in either direction (Mudge's note on Nexus 4c522109):
 * only `state` ("idle"/"connecting"/"connected"/"rolled_back"),
 * `attemptedSsid`, and `currentSsid`.
 */
export async function getWifiStatus(host, port, { timeoutMs = 4000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/wifi-status'), {
      headers: { 'X-Auth-Token': token },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Badge rejected GET /wifi-status (HTTP ${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /device — Nexus 4c522109 section B: the badge's current name, for
 * the Devices list / rename UI.
 */
export async function getDeviceInfo(host, port, { timeoutMs = 4000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/device'), {
      headers: { 'X-Auth-Token': token },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Badge rejected GET /device (HTTP ${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /device {name} — "Devices > rename" from the ticket spec. The badge
 * re-advertises mDNS under the new name immediately; this call itself just
 * confirms the badge accepted it.
 */
export async function renameDevice(host, port, name, { timeoutMs = 5000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/device'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify({ name }),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`Badge rejected rename (HTTP ${res.status}): ${text.slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /factory-reset {confirm:true} — Nexus 4c522109 section C.
 * Irreversible: the badge wipes Wi-Fi, its name, pairing, and every card,
 * then reboots to first-run. Callers must have already gotten the human to
 * confirm — this function adds no confirm step of its own, it's the one
 * that actually does it.
 */
export async function factoryReset(host, port, { timeoutMs = 5000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/factory-reset'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify({ confirm: true }),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      // Nexus 4c522109 (Codex review finding): distinct from the
      // connection-drop/timeout case below, which is the badge's expected
      // success path (it reboots mid-response) — an explicit non-2xx means
      // the badge is still up and said no (bad token, malformed body). The
      // caller must tell those apart: only the drop/timeout case should be
      // treated as "probably worked, forget pairing anyway."
      const err = new Error(`Badge rejected factory reset (HTTP ${res.status}): ${text.slice(0, 200)}`);
      err.explicitRejection = true;
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /revoke {confirm:true} — Nexus fc835411 "Remove Device". Lighter
 * than factoryReset() above: invalidates only this badge's auth token
 * (QACode_27's AuthToken::rotateToken(), via UsageServer's /revoke route),
 * leaving Wi-Fi, the device name, and every card untouched. Older firmware
 * without this route 404s — the caller (devices.mjs's removeDevice())
 * treats that the same as unreachable: forget the device locally anyway,
 * since there's nothing more this side can do about a token the badge
 * firmware itself can't rotate.
 */
export async function revokeDeviceToken(host, port, { timeoutMs = 5000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/revoke'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify({ confirm: true }),
      signal: controller.signal,
    });
    if (res.status === 404) {
      const err = new Error('This badge\'s firmware has no /revoke route yet.');
      err.notSupported = true;
      throw err;
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`Badge rejected revoke (HTTP ${res.status}): ${text.slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET/POST /sleep-config (QACode_27's SleepManager, Nexus 5532d64a +
 * fc835411's nightDimPercent/nightStayDimmed addition) — the remote
 * control behind the Devices > Display tab's brightness slider and night-
 * mode schedule. POST body is partial-update, same as the badge's own
 * route: only the fields present get changed.
 */
export async function getSleepConfig(host, port, { timeoutMs = 4000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/sleep-config'), {
      headers: { 'X-Auth-Token': token },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Badge rejected GET /sleep-config (HTTP ${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function setSleepConfig(host, port, body, { timeoutMs = 5000, token: tokenOverride } = {}) {
  const token = tokenOverride || await getBadgeToken();
  if (!token) throw new Error('Badge is not paired yet — no auth token stored.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(badgeUrl(host, port, '/sleep-config'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`Badge rejected POST /sleep-config (HTTP ${res.status}): ${text.slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
}

// Test-only escape hatch so test/badge-client.test.mjs can exercise the
// queue's enqueue-time backlog deadline directly, with a short
// maxQueueWaitMs, instead of waiting out the real 20s default.
export const __test__ = {
  enqueueBadgeRequest,
  // Resets the "did the last queued call succeed" tracking the backlog
  // error's wording uses, so one test's successful call can't leak into
  // the next test's timing-sensitive assertion about that wording.
  resetBacklogTrackingForTests: () => { queues.clear(); },
};
