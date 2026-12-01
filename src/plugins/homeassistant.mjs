// Home Assistant — the first plugin that uses a `type: 'button'` card
// (Nexus 7c9c1a15, scope addition 2026-11-21: "button cards that CONTROL
// Home Assistant ... and info cards that SHOW HA state"). This plugin
// owns both halves: poll() returns a state card (reads one entity) and,
// if configured, a button card; onAction() is what actually calls HA
// when the badge reports that button got tapped. The badge never talks
// to HA directly — it only ever POSTs this plugin's own card ids back to
// this host (see action-server.mjs), and this file is the only place
// that holds the long-lived access token and decides what a tap means.

export const id = 'homeassistant';
export const label = 'Home Assistant';
export const description = 'One state card from a sensor/entity, and one optional button card that calls an HA service.';
export const defaultIntervalSeconds = 60;
export const minIntervalSeconds = 15;
// Card ids are `ha-state-*`/`ha-action-*`, not `${id}-*` like every other
// plugin — orphan reconciliation (plugin-runtime.mjs) needs this to
// recognize this plugin's own cards (Nexus 3647aa92, PR18).
export const cardIdPrefixes = ['ha-state-', 'ha-action-'];
export const credentialsSchema = [
  {
    account: 'token',
    label: 'Home Assistant long-lived access token',
    helpUrl: null, // generated on the buyer's own HA instance, under their profile — no central signup page to link to
    required: true,
  },
];
export const settingsSchema = [
  { key: 'baseUrl', label: 'Home Assistant base URL', type: 'text', default: 'http://homeassistant.local:8123' },
  { key: 'stateEntityId', label: 'State card: entity id (blank to skip)', type: 'text', default: '' },
  { key: 'stateLabel', label: 'State card: title', type: 'text', default: '' },
  { key: 'actionEntityId', label: 'Button card: target entity id (blank to skip)', type: 'text', default: '' },
  { key: 'actionLabel', label: 'Button card: title', type: 'text', default: 'HA' },
  { key: 'actionService', label: 'Button card: service to call (domain.service)', type: 'text', default: 'light.toggle' },
];

function slug(entityId) {
  return entityId.replace(/[^a-zA-Z0-9]/g, '_');
}

function actionCardId(entityId) {
  return `ha-action-${slug(entityId)}`;
}

function stateCardId(entityId) {
  return `ha-state-${slug(entityId)}`;
}

function baseUrlOf(settings) {
  const raw = (settings.baseUrl || '').trim();
  if (!raw) throw new Error('No Home Assistant base URL configured.');
  return raw.replace(/\/+$/, '');
}

async function haFetch(baseUrl, token, path, opts = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 401) throw new Error('Home Assistant rejected the access token.');
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Home Assistant returned HTTP ${res.status} for ${path}: ${text.slice(0, 200)}`);
  }
  return res;
}

// Nexus 05eaf268: this plugin had neither editCardValue() nor editLabel/
// editValue on its cards — the layout editor's tap-to-edit relay had
// nothing to call and the badge never showed a text field for either HA
// card, so an entity id could only be (re)bound from the Feeds page, not
// the badge itself. Two fixed slots (state, action), same as poll() below
// — matched by this plugin's own id convention rather than a list index.
export function editCardValue(settings, cardId, newValue) {
  const cleaned = String(newValue || '').trim();
  if (!cleaned) return null;
  if (settings.stateEntityId && cardId === stateCardId(settings.stateEntityId)) {
    return { ...settings, stateEntityId: cleaned };
  }
  if (settings.actionEntityId && cardId === actionCardId(settings.actionEntityId)) {
    return { ...settings, actionEntityId: cleaned };
  }
  return null;
}

export async function poll(ctx) {
  const token = await ctx.getSecret('token');
  if (!token) throw new Error('No Home Assistant access token stored.');
  const baseUrl = baseUrlOf(ctx.settings);
  const now = Date.now();
  const cards = [];

  if (ctx.settings.stateEntityId) {
    const res = await haFetch(baseUrl, token, `/api/states/${encodeURIComponent(ctx.settings.stateEntityId)}`);
    const entity = await res.json();
    cards.push({
      id: stateCardId(ctx.settings.stateEntityId),
      title: ctx.settings.stateLabel || entity.attributes?.friendly_name || ctx.settings.stateEntityId,
      // HA reports numeric sensor state as a raw float (e.g. 68.2970016479492)
      // that overflows the tile - round to one decimal for display. Non-numeric
      // states (on/off, text) pass through unchanged. Nexus 64644fa0.
      value: Number.isFinite(Number(entity.state)) && entity.state !== ''
        ? String(Math.round(Number(entity.state) * 10) / 10)
        : entity.state,
      unit: entity.attributes?.unit_of_measurement || '',
      subtitle: entity.attributes?.friendly_name || ctx.settings.stateEntityId,
      state: 'neutral',
      icon: 'home',
      color: '#2F9BE0',
      order: 5,
      updatedAt: now,
      ttlSeconds: 300,
      // See stocks.mjs's matching comment — editCardValue() above needs
      // these two set for the badge to show a text field at all.
      editLabel: 'Entity id',
      editValue: ctx.settings.stateEntityId,
    });
  }

  if (ctx.settings.actionEntityId) {
    // Nexus ba0be49a: the tile used to show the literal string "TAP" no
    // matter what the entity was actually doing — a buyer had no way to
    // tell on from off without leaving the house to look. Reading the
    // entity's own state here (same call the state card above already
    // makes for a different entity) turns this into a real status tile:
    // "ON"/"OFF" as the value, and a bright vs. dim tile color as the
    // at-a-glance signal, on top of the text. Entities whose state isn't
    // on/off (a cover's "open"/"closed", say) still get their raw state
    // uppercased rather than a wrong-looking ON/OFF guess.
    const res = await haFetch(baseUrl, token, `/api/states/${encodeURIComponent(ctx.settings.actionEntityId)}`);
    const entity = await res.json();
    const isOn = entity.state === 'on';
    const isOff = entity.state === 'off';
    cards.push({
      id: actionCardId(ctx.settings.actionEntityId),
      type: 'button',
      title: ctx.settings.actionLabel || entity.attributes?.friendly_name || 'HA',
      value: (isOn || isOff) ? entity.state.toUpperCase() : entity.state,
      subtitle: ctx.settings.actionService || 'light.toggle',
      state: isOn ? 'ok' : 'neutral',
      icon: 'lightbulb',
      color: isOn ? '#F0A020' : '#3A3A3A', // bright amber on, dim grey off/unknown
      order: 6,
      updatedAt: now,
      ttlSeconds: 0, // a button doesn't go stale the way a reading does
      // See stocks.mjs's matching comment — editCardValue() above needs
      // these two set for the badge to show a text field at all.
      editLabel: 'Entity id',
      editValue: ctx.settings.actionEntityId,
    });
  }

  if (cards.length === 0) {
    throw new Error('Home Assistant plugin has neither stateEntityId nor actionEntityId configured — nothing to show.');
  }
  return { cards };
}

export async function onAction(ctx, cardId) {
  const token = await ctx.getSecret('token');
  if (!token) throw new Error('No Home Assistant access token stored.');
  if (!ctx.settings.actionEntityId || cardId !== actionCardId(ctx.settings.actionEntityId)) {
    throw new Error(`Unknown action card id for this plugin: ${cardId}`);
  }
  const service = ctx.settings.actionService || 'light.toggle';
  const [domain, svc] = service.split('.');
  if (!domain || !svc) throw new Error(`actionService must be "domain.service", got "${service}".`);

  const baseUrl = baseUrlOf(ctx.settings);
  await haFetch(baseUrl, token, `/api/services/${domain}/${svc}`, {
    method: 'POST',
    body: JSON.stringify({ entity_id: ctx.settings.actionEntityId }),
  });
}
