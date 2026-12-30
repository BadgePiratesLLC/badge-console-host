// OpenAI usage + spend, via the platform Usage/Costs API. Needs an Admin
// API key (organization-level "api.usage.read" scope), not a project key.
// Same caveat as anthropic.mjs: request shape follows OpenAI's documented
// /v1/organization/usage and /v1/organization/costs endpoints, untested
// against a live key in this repo's dev environment.
//
// Nexus 39f41004: the $ card only ever summed /usage/completions-shaped
// cost rows into one bucket at UTC midnight and never paged past the
// first response, so it undercounted both which hours counted as "today"
// (see periodStart() below) and which days counted within a month. The
// token card only ever queries /usage/completions, so embeddings, image,
// audio, and responses/realtime usage are not in that count — the $ card
// (via /costs, which is org-wide across services) is the one to trust for
// total spend; the token card is deliberately labelled completions-only
// below rather than guessing at the other endpoints' response shapes with
// no live key to verify them against.

import { formatCount } from '../format-count.mjs';

export const id = 'openai';
export const label = 'OpenAI usage';
export const description = 'Spend for the selected period (all services) and completions token usage (other usage types, e.g. embeddings/images/audio, are not counted), via the OpenAI organization Usage/Costs API.';
export const defaultIntervalSeconds = 300;
export const minIntervalSeconds = 60;
export const credentialsSchema = [
  {
    account: 'openai-admin-key',
    label: 'OpenAI Admin API key',
    helpUrl: 'https://platform.openai.com/settings/organization/admin-keys',
    required: true,
  },
];
export const settingsSchema = [
  {
    key: 'period',
    label: 'Period',
    type: 'select',
    options: [
      { value: 'today', label: 'Today' },
      { value: 'month', label: 'This month' },
    ],
    default: 'month',
  },
];

const API_BASE = 'https://api.openai.com/v1/organization';

async function fetchJson(url, apiKey) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (res.status === 401 || res.status === 403) {
    throw new Error('OpenAI rejected the Admin API key (401/403) — check it has the api.usage.read scope.');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`OpenAI usage API returned HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

// Nexus 39f41004: Date.UTC() pinned "today" to UTC midnight — in Central
// time that's 6pm (5pm during DST), so every evening the card reset to
// showing only the last hour or two of spend. getFullYear/getMonth/
// getDate (no UTC variant) read the *host's* local calendar instead, so
// "today" and "the 1st of this month" both land on the host's own
// midnight, matching what the OpenAI dashboard calls "today"/"this month"
// for a buyer looking at the same wall clock.
function periodStart(settings) {
  const period = settings?.period === 'today' ? 'today' : 'month';
  const now = new Date();
  const start = period === 'today'
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
    : new Date(now.getFullYear(), now.getMonth(), 1);
  return {
    period,
    startUnix: Math.floor(start.getTime() / 1000),
    subtitle: period === 'today' ? 'today' : 'this month',
  };
}

// Nexus 39f41004: /usage/completions and /costs both page their bucket
// results (has_more/next_page) — a month at bucket_width=1d is up to 31
// buckets, more than a single unpaginated page returns, so the old code
// silently undercounted every month-length query. limit=31 keeps this to
// one page most of the time; the has_more loop covers it either way.
async function fetchAllBuckets(baseUrl, params, apiKey) {
  const buckets = [];
  let page;
  for (;;) {
    const qp = new URLSearchParams(params);
    if (page) qp.set('page', page);
    const body = await fetchJson(`${baseUrl}?${qp}`, apiKey);
    buckets.push(...(body.data || []));
    if (!body.has_more || !body.next_page) break;
    page = body.next_page;
  }
  return buckets;
}

export async function poll(ctx) {
  const apiKey = await ctx.getSecret('openai-admin-key');
  if (!apiKey) throw new Error('No OpenAI Admin API key stored yet — add one on the Feeds page.');

  const { startUnix, subtitle } = periodStart(ctx.settings);
  const params = { start_time: String(startUnix), bucket_width: '1d', limit: '31' };

  const [usageBuckets, costBuckets] = await Promise.all([
    fetchAllBuckets(`${API_BASE}/usage/completions`, params, apiKey),
    fetchAllBuckets(`${API_BASE}/costs`, params, apiKey),
  ]);

  let totalTokens = 0;
  for (const bucket of usageBuckets) {
    for (const row of bucket.results || []) {
      totalTokens += (row.input_tokens || 0) + (row.output_tokens || 0);
    }
  }
  let spendUsd = 0;
  for (const bucket of costBuckets) {
    for (const row of bucket.results || []) {
      spendUsd += Number(row.amount?.value || 0);
    }
  }

  const now = Date.now();
  return {
    cards: [
      {
        id: 'openai-spend',
        // Nexus 5d594c75 (Kevin's hardware photo): this and openai-tokens
        // both said plain "OpenAI" — same icon, same color, two tiles a
        // buyer can't tell apart at a glance. CardApp.cpp's sim selfcheck
        // confirms "OPENAI $"/"OPENAI TOKENS" both render in full at this
        // grid's 96px tile width (renderedWidth 69/85 <= 96), so spelling
        // the metric out in the title is safe here, unlike the cbadc3da-era
        // 3x2 grid these titles used to ellipsize on.
        title: 'OpenAI $',
        value: spendUsd.toFixed(2),
        unit: '$',
        subtitle,
        state: 'neutral',
        icon: 'openai',
        color: '#10A37F',
        order: 4,
        updatedAt: now,
        ttlSeconds: 900,
      },
      {
        id: 'openai-tokens',
        title: 'OpenAI Tokens',
        value: formatCount(totalTokens),
        unit: ' tok',
        subtitle,
        state: 'neutral',
        icon: 'openai',
        color: '#10A37F',
        // See anthropic.mjs's matching comment: lower priority than the
        // ticket's named v1 feed (spend today), not a page-1 tile.
        order: 21,
        updatedAt: now,
        ttlSeconds: 900,
      },
    ],
  };
}
