// Stock quotes, keyless by default (Nexus c5941ef2 — "can we not just do a
// scrap to get stock values ... no API key and no signup"). Primary source
// is Stooq's free quote CSV; if that errors or has no data, falls back to
// Yahoo's unofficial v8 chart JSON. Finnhub (the old v1 implementation,
// Nexus c7aa8e00) is now opt-in only: store a key on the Feeds page and
// every configured symbol uses that instead of either free source.
//
// Verified live 2026-11-25: the exact Stooq URL this ticket names
// (stooq.com/q/l/?s=...&f=sd2t2ohlcvp&h&e=csv) currently 404s from this
// network behind a JS proof-of-work challenge ("This site requires
// JavaScript to verify your browser") — there is no key or header that
// gets past it from a plain server-side fetch. Every poll falls through
// to the Yahoo path in practice right now. Left coded as the first
// attempt anyway (cheap, still keyless, and Stooq's challenge may differ
// by network/IP or lift later) rather than removed — a plugin that only
// ever tries the source that works today would quietly stop noticing if
// the better one comes back. Yahoo's query1.finance.yahoo.com/v8 shape
// was confirmed live the same day: `meta.regularMarketPrice` and
// `meta.previousClose` are the fields that exist (no `marketState` field
// on this endpoint — market-open/closed is computed locally instead, see
// isMarketOpen() below).

export const id = 'stocks';
export const label = 'Stock quotes';
export const description = 'Up to 3 tickers’ last price and day change — free and keyless via Stooq/Yahoo by default. Add your own Finnhub key below to use that instead.';
export const defaultIntervalSeconds = 300; // 5 min — the market-hours floor; poll() itself throttles further to 30 min outside market hours
export const minIntervalSeconds = 60;
export const credentialsSchema = [
  {
    account: 'finnhub-api-key',
    label: 'Finnhub API key (optional)',
    helpUrl: 'https://finnhub.io/register',
    required: false, // Stooq/Yahoo fallback works keyless; this just skips straight to Finnhub when set
  },
];
export const settingsSchema = [
  // type 'stock-symbols' (Nexus 281ee5a2): one input per symbol, editing a
  // slot replaces that symbol — the buyer must click "+ Add" to get a
  // second tile, instead of a single comma-list field silently growing
  // into N tiles the moment they typed a comma. Storage stays the same
  // comma-joined string app.js's generic text-input path used, so existing
  // configs load unchanged.
  { key: 'symbols', label: 'Ticker symbol', type: 'stock-symbols', default: 'AAPL', max: 3 },
];

const USER_AGENT = 'Mozilla/5.0 (compatible; badge-console-host/1.0; +https://github.com/BadgePiratesLLC/badge-console-host)';
const FETCH_TIMEOUT_MS = 8000;
const MARKET_OPEN_INTERVAL_MS = 5 * 60 * 1000;
const MARKET_CLOSED_INTERVAL_MS = 30 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000; // extra cooldown on a 429, beyond the normal throttle

// symbol -> { price, prevClose, source, fetchedAt } — only ever holds a
// quote that actually succeeded at some point. Module-level and
// intentionally never cleared: this is the "last known good" cache the
// "never blank the tile" requirement depends on, and it needs to survive
// every poll() call for as long as the process runs.
const quoteCache = new Map();

// symbol -> epoch ms before which poll() won't re-fetch that symbol,
// separate from quoteCache so a symbol that has *never* succeeded can
// still be rate-gated (e.g. after a 429) without faking a cached quote.
const nextAllowedFetchAt = new Map();

export function _resetCacheForTests() {
  quoteCache.clear();
  nextAllowedFetchAt.clear();
}

function parseSymbols(settings) {
  // Nexus 3647aa92 (PR10/PR11): settings.symbols is only ever '' when
  // removeCardValue() explicitly emptied it (the buyer deleted their last
  // stock) — nullish settings/settings.symbols is the "never configured"
  // case and still wants the AAPL default. Collapsing an explicit '' back
  // to ['AAPL'] made "delete my last stock" silently re-add AAPL.
  const raw = settings?.symbols ?? settings?.symbol ?? 'AAPL';
  return String(raw)
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .slice(0, 3);
}

// NYSE/Nasdaq regular session, 9:30-16:00 America/New_York, Mon-Fri.
// Doesn't know about market holidays — a holiday reads as "open" by this
// check alone, but the feeds it guards (closed-market throttling) just
// mean one wasted poll on a holiday, not a wrong value.
export function isMarketOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  })
    .formatToParts(now)
    .reduce((m, p) => ((m[p.type] = p.value), m), {});
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return false;
  const minutesSinceMidnight = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  return minutesSinceMidnight >= 9 * 60 + 30 && minutesSinceMidnight < 16 * 60;
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchStooq(symbol) {
  const url = `https://stooq.com/q/l/?s=${encodeURIComponent(symbol.toLowerCase())}.us&f=sd2t2ohlcvp&h&e=csv`;
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 429) throw new Error('Stooq rate limit hit (429)');
  if (!res.ok) throw new Error(`Stooq HTTP ${res.status}`);
  const text = await res.text();
  const lines = text.trim().split('\n');
  if (lines.length < 2) throw new Error('Stooq returned no data row');
  // f=sd2t2ohlcvp -> Symbol,Date,Time,Open,High,Low,Close,Volume,PrevClose
  const cols = lines[1].split(',');
  const close = cols[6];
  const prevClose = cols[8];
  if (!close || close === 'N/D' || !prevClose || prevClose === 'N/D') {
    throw new Error(`Stooq has no data for "${symbol}"`);
  }
  const price = Number(close);
  const prev = Number(prevClose);
  if (!Number.isFinite(price) || !Number.isFinite(prev)) throw new Error('Stooq returned unparsable numbers');
  return { price, prevClose: prev, source: 'stooq' };
}

async function fetchYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`;
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 429) throw new Error('Yahoo rate limit hit (429)');
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const body = await res.json();
  const meta = body?.chart?.result?.[0]?.meta;
  if (!meta || body?.chart?.error) throw new Error(`Yahoo has no data for "${symbol}"`);
  const price = meta.regularMarketPrice;
  const prev = meta.previousClose ?? meta.chartPreviousClose;
  if (!Number.isFinite(price) || !Number.isFinite(prev)) throw new Error('Yahoo returned unparsable numbers');
  return { price, prevClose: prev, source: 'yahoo' };
}

async function fetchFinnhub(symbol, apiKey) {
  const url = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${apiKey}`;
  const res = await fetchWithTimeout(url);
  if (res.status === 401 || res.status === 403) throw new Error('Finnhub rejected the API key (401/403)');
  if (res.status === 429) throw new Error('Finnhub rate limit hit (429)');
  if (!res.ok) throw new Error(`Finnhub HTTP ${res.status}`);
  const q = await res.json();
  if (q.c === 0 && q.pc === 0) throw new Error(`Finnhub has no data for "${symbol}"`);
  return { price: q.c, prevClose: q.pc, source: 'finnhub' };
}

async function fetchQuote(symbol, apiKey) {
  if (apiKey) return fetchFinnhub(symbol, apiKey);
  try {
    return await fetchStooq(symbol);
  } catch (stooqErr) {
    try {
      return await fetchYahoo(symbol);
    } catch (yahooErr) {
      throw new Error(`Stooq (${stooqErr.message}) and Yahoo (${yahooErr.message}) both failed for "${symbol}"`);
    }
  }
}

function buildCard(symbol, quote, { open, stale, order }) {
  const { price, prevClose } = quote;
  const change = price - prevClose;
  const pct = prevClose ? (change / prevClose) * 100 : null;
  const up = change >= 0;

  // Nexus 3d4086d4 (Kevin, 11-30): "I don't see the google stock value".
  // The headline is the PRICE now, with direction carried by the up/down
  // stock-up/stock-down triangle icon and the green/red tile color; the
  // day's % move drops to the subtitle. Supersedes 4ea60fad's
  // percent-as-headline mockup call.
  const pctText = pct != null ? `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%` : '—';
  let state = 'ok';
  let subtitle = pctText;
  if (stale) {
    state = 'warn';
    subtitle = `${pctText} · stale`;
  } else if (!open) {
    state = 'neutral';
    subtitle = `${pctText} · closed`;
  }

  return {
    id: `stocks-${symbol.toLowerCase()}`,
    title: symbol,
    // Nexus 4ea60fad: the approved mockup's headline number for a stock
    // tile is the day's percent move, not the raw price — price is one
    // tap away, in subtitle. Direction now lives only in the icon
    // (stock-up/stock-down); `state` is reserved for data health
    // (ok/closed/warn-stale), not up-vs-down.
    value: `$${price.toFixed(2)}`,
    unit: '',
    subtitle,
    state,
    icon: up ? 'stock-up' : 'stock-down',
    // Nexus 3d4086d4 item 7: tile color now follows the day's direction
    // (mirrors FeedClient.cpp's standalone stock feed) instead of a fixed
    // purple that told you nothing the up/down triangle icon didn't
    // already — green on up, red on down.
    color: up ? '#1E8A4C' : '#C0392B',
    order,
    updatedAt: Date.now(),
    ttlSeconds: 1800,
    // Nexus 05eaf268: editCardValue()/addCardValue() below already let the
    // layout editor rebind this tile's symbol, but the badge only shows a
    // text field at all when editLabel/editValue are both set (see
    // data/layout.html's openEditSheet() in the firmware repo) — without
    // these two, every tap-to-edit on a stock tile silently fell back to
    // color-and-delete only, with no way to retype the ticker.
    editLabel: 'Symbol',
    editValue: symbol,
  };
}

// Nexus 281ee5a2 slice 2/3: the badge-served layout editor's tap-to-edit
// and delete relay (plugin-runtime.mjs's handleEdit) calls these with
// this plugin's OWN current settings and one of its own card ids
// (`stocks-<symbol>`, lowercased — see buildCard()) and gets back a new
// settings object to persist, or null if cardId isn't one of this
// plugin's slots. Same index-into-the-comma-joined-string mechanics as
// the Feeds page's renderSymbolListSetting (app.js) — one storage format,
// edited from two surfaces.
// Nexus 3647aa92 (PR10/PR11): edit/remove key off what's actually on
// screen, which is parseSymbols()'s AAPL-defaulted list (a card built
// from the never-explicitly-saved default otherwise has no slot here to
// find, so tap-to-edit/delete on it 404s) — but "+ Add" (addCardValue
// below) must NOT see that phantom default, or adding AAPL to a truly
// empty config would wrongly collide with it. Same reindex, different
// starting list.
function findSymbolIndex(settings, cardId, { useDefault = true } = {}) {
  const symbols = useDefault
    ? parseSymbols(settings)
    : String(settings?.symbols ?? settings?.symbol ?? '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
  const idx = symbols.findIndex((s) => `stocks-${s.toLowerCase()}` === cardId);
  return { symbols, idx };
}

export function editCardValue(settings, cardId, newValue) {
  const { symbols, idx } = findSymbolIndex(settings, cardId);
  if (idx < 0) return null;
  const cleaned = String(newValue || '').trim().toUpperCase();
  if (!cleaned) return null;
  symbols[idx] = cleaned;
  return { ...settings, symbols: symbols.join(',') };
}

export function removeCardValue(settings, cardId) {
  const { symbols, idx } = findSymbolIndex(settings, cardId);
  if (idx < 0) return null;
  const next = symbols.filter((_, j) => j !== idx);
  return { ...settings, symbols: next.join(',') };
}

// Nexus 281ee5a2 slice 4: the layout editor's "+ Add" empty-slot flow
// (plugin-runtime.mjs's handleAdd). `value` is whatever the buyer typed
// on the badge — a ticker symbol. Enforces the same 3-symbol cap the
// settingsSchema's `max` already advertises on the Feeds page, and
// rejects a symbol already tracked instead of silently duplicating it
// (two tiles racing to update the same quote would just be confusing).
export function addCardValue(settings, value) {
  const { symbols } = findSymbolIndex(settings, '', { useDefault: false });
  const cleaned = String(value || '').trim().toUpperCase();
  if (!cleaned) throw new Error('Enter a ticker symbol.');
  if (symbols.length >= 3) throw new Error('Already have 3 stock symbols (max) — remove one first.');
  if (symbols.includes(cleaned)) throw new Error(`"${cleaned}" is already added.`);
  return { ...settings, symbols: [...symbols, cleaned].join(',') };
}

// Nexus fc835411: see worldclock.mjs's cardIdForValue() for why this
// exists — lets the per-device "+ Add tile" route reuse an already-
// tracked symbol (added for some other device) instead of calling
// addCardValue() again and hitting its "already added" rejection.
export function cardIdForValue(value) {
  const cleaned = String(value || '').trim().toUpperCase();
  return cleaned ? `stocks-${cleaned.toLowerCase()}` : null;
}

export async function poll(ctx) {
  const symbols = parseSymbols(ctx.settings);
  // Nexus 3647aa92 (PR10/PR11): zero symbols is a legitimate "buyer
  // deleted their last stock" state now, not a fetch failure — must not
  // fall into the cards.length===0 error-throw path below.
  if (symbols.length === 0) return { cards: [] };
  const apiKey = await ctx.getSecret('finnhub-api-key');
  const open = isMarketOpen();
  const now = Date.now();
  const minGapMs = open ? MARKET_OPEN_INTERVAL_MS : MARKET_CLOSED_INTERVAL_MS;
  const errors = [];

  const results = await Promise.all(
    symbols.map(async (symbol, index) => {
      const cached = quoteCache.get(symbol);
      const dueForFetch = now >= (nextAllowedFetchAt.get(symbol) ?? 0);
      if (!dueForFetch) {
        if (!cached) {
          errors.push(`${symbol}: backing off until ${new Date(nextAllowedFetchAt.get(symbol)).toISOString()}`);
          return null;
        }
        return buildCard(symbol, cached, { open, stale: false, order: 2 + index });
      }
      try {
        const quote = await fetchQuote(symbol, apiKey);
        quoteCache.set(symbol, { ...quote, fetchedAt: now });
        nextAllowedFetchAt.set(symbol, now + minGapMs);
        return buildCard(symbol, quote, { open, stale: false, order: 2 + index });
      } catch (e) {
        const backoff = /429/.test(e.message) ? Math.max(minGapMs, RATE_LIMIT_BACKOFF_MS) : minGapMs;
        nextAllowedFetchAt.set(symbol, now + backoff);
        if (cached) {
          return buildCard(symbol, cached, { open, stale: true, order: 2 + index });
        }
        errors.push(`${symbol}: ${e.message}`);
        return null;
      }
    }),
  );

  const cards = results.filter(Boolean);
  if (cards.length === 0) {
    throw new Error(errors.join('; ') || 'No symbols configured.');
  }
  return { cards };
}
