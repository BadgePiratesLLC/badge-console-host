// Plain vanilla JS, no build step — the point is that anyone can open
// this file in a text editor and read exactly what it does.

async function api(pathname, opts) {
  const res = await fetch(pathname, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { body });
  return body;
}

function timeAgo(ms) {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function timeUntil(ms) {
  if (!ms) return '—';
  const s = Math.round((ms - Date.now()) / 1000);
  if (s <= 0) return 'now';
  if (s < 60) return `in ${s}s`;
  return `in ${Math.round(s / 60)}m`;
}

let lastFeeds = []; // Nexus a82205d6: the add-card picker and its settings
// form are built from the same plugin list /api/state already fetches —
// cached here so loadCards() (on its own poll cadence) doesn't need a
// second round trip just to know each plugin's label/settingsSchema.

async function loadState() {
  const state = await api('/api/state');
  lastFeeds = state.feeds;
  renderBadge(state.badge);
  renderFeeds(state.feeds);
  renderHaOverlap(state.haOverlap || []);
  if (state.badge.paired) {
    loadOtaStatus();
    document.getElementById('device-section').style.display = '';
    loadDevice();
  } else {
    document.getElementById('badge-ota-actions').style.display = 'none';
    document.getElementById('badge-ota-status').textContent = '';
    document.getElementById('device-section').style.display = 'none';
  }
  loadSelfUpdateStatus();
  loadCards();
}

// Nexus 4c522109: device name + Wi-Fi change + factory reset. Only shown
// once paired — a known host/port/token is what every one of these calls
// needs.
let currentDeviceName = '';

async function loadDevice() {
  try {
    const info = await api('/api/device');
    currentDeviceName = info.name || '';
    const input = document.getElementById('device-name-input');
    // Don't clobber a name the buyer is mid-typing into the field.
    if (document.activeElement !== input) input.value = currentDeviceName;
  } catch {
    // Badge briefly unreachable — leave whatever was last loaded showing
    // rather than blank it out (same reasoning as loadOtaStatus()).
  }
}

// Nexus a82205d6: the card list is read straight off the badge's own GET
// /cards (see server.mjs's /api/cards handler) — "what's shown matches
// the list" is true by construction, there is no separate host-side idea
// of the card list to drift out of sync with the console.
async function loadCards() {
  const container = document.getElementById('cards-list');
  let cards, paired;
  try {
    ({ cards, paired } = await api('/api/cards'));
  } catch (e) {
    container.innerHTML = `<p class="status-line warn">Could not load cards: ${e.message}</p>`;
    return;
  }
  if (!paired) {
    container.innerHTML = '<p class="status-line">Pair with your badge above to see its cards here.</p>';
    return;
  }
  renderCards(cards);
}

function renderCards(cards) {
  const container = document.getElementById('cards-list');
  container.innerHTML = '';

  if (cards.length === 0) {
    container.innerHTML = '<p class="status-line">No cards yet — use "+ Add a card" below.</p>';
    return;
  }

  // Nexus a82205d6 Codex review: render in the badge's own order instead
  // of splitting into "managed" then "unmanaged" groups — grouping moved
  // a badge-direct card that sits in the middle of the console's order to
  // the bottom of this list, which broke AC5 ("what's shown matches the
  // list, in that order"). Each row's own 'unmanaged' class still marks
  // badge-direct cards read-only in place (see renderCardRow below).
  const managed = cards.filter((c) => c.reorderable);
  cards.forEach((card) => {
    container.appendChild(renderCardRow(card, managed, managed.indexOf(card)));
  });
}

async function moveCard(sortedCards, id, direction) {
  const idx = sortedCards.findIndex((c) => c.id === id);
  const swapIdx = idx + direction;
  if (swapIdx < 0 || swapIdx >= sortedCards.length) return;
  const reordered = [...sortedCards];
  [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
  await api('/api/cards/reorder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ moves: reordered.map((c, i) => ({ id: c.id, order: i })) }),
  });
  loadCards();
}

function renderCardRow(card, sortedCards, index) {
  const div = document.createElement('div');
  div.className = 'card-row' + (card.reorderable ? '' : ' unmanaged');

  if (card.reorderable) {
    const btns = document.createElement('div');
    btns.className = 'order-btns';
    btns.innerHTML = `
      <button data-role="move-up" title="Move up" ${index === 0 ? 'disabled' : ''}>&uarr;</button>
      <button data-role="move-down" title="Move down" ${index === sortedCards.length - 1 ? 'disabled' : ''}>&darr;</button>
    `;
    btns.querySelector('[data-role="move-up"]').addEventListener('click', () => moveCard(sortedCards, card.id, -1));
    btns.querySelector('[data-role="move-down"]').addEventListener('click', () => moveCard(sortedCards, card.id, 1));
    div.appendChild(btns);
  }

  // Nexus a82205d6 Codex review (P1): card title/subtitle/value can come
  // straight from a badge-direct HA entity's friendly_name/state, which
  // is attacker-controllable — textContent, never innerHTML, for any of it.
  const info = document.createElement('div');
  info.className = 'card-info';

  const titleEl = document.createElement('span');
  titleEl.className = 'card-title';
  titleEl.textContent = card.title;
  info.appendChild(titleEl);

  const pillEl = document.createElement('span');
  pillEl.className = card.ownerLabel ? 'pill owner' : 'pill';
  pillEl.textContent = card.ownerLabel || 'badge-direct';
  info.appendChild(pillEl);

  const subBits = [card.subtitle, card.value !== undefined && card.value !== '' ? `${card.value}${card.unit || ''}` : null].filter(Boolean);
  const subEl = document.createElement('div');
  subEl.className = 'card-sub';
  subEl.textContent = subBits.join(' · ');
  info.appendChild(subEl);

  div.appendChild(info);

  if (card.removable) {
    const removeBtn = document.createElement('button');
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', async () => {
      const msg = card.removeScope === 'feed'
        ? `Remove "${card.title}"? This is this feed's only card, so this turns the whole feed off.`
        : `Remove "${card.title}"?`;
      if (!confirm(msg)) return;
      removeBtn.disabled = true;
      try {
        await api(`/api/cards/${encodeURIComponent(card.id)}/remove`, { method: 'POST' });
        loadState();
      } catch (e) {
        alert(`Could not remove: ${e.message}`);
        removeBtn.disabled = false;
      }
    });
    div.appendChild(removeBtn);
  }

  return div;
}

const ADD_VALUE_LABEL = {
  stocks: 'Stock symbol (e.g. AAPL)',
  worldclock: 'City name (e.g. Tokyo)',
};

function closeAddCardForm() {
  const wrapper = document.getElementById('add-card-form');
  wrapper.style.display = 'none';
  wrapper.innerHTML = '';
}

function renderAddCardForm(plugin) {
  // A sibling of the picker, not a replacement for it (Nexus a82205d6) —
  // this only fills the picked-plugin's own detail area so choosing a
  // different plugin afterward doesn't need the picker itself rebuilt.
  const detail = document.getElementById('add-card-detail');
  detail.innerHTML = '';

  const feedState = lastFeeds.find((f) => f.id === plugin.id);
  const alreadyOn = !!feedState?.config.enabled;

  if (alreadyOn && typeof ADD_VALUE_LABEL[plugin.id] !== 'string') {
    detail.innerHTML = `<p class="status-line">${plugin.label} is already on your console — edit it from the Feeds section below instead of adding another.</p>`;
    return;
  }

  const title = document.createElement('p');
  title.innerHTML = `<strong>Add: ${plugin.label}</strong>`;
  detail.appendChild(title);

  if (alreadyOn) {
    // Multi-instance feed (stocks, world clock) already has at least one
    // card — this is addCardValue's one-value-at-a-time flow, same as the
    // badge's own layout editor "+ Add" (Nexus 281ee5a2).
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<label>${ADD_VALUE_LABEL[plugin.id]} <input type="text" data-role="add-value"></label><button data-role="submit">Add</button>`;
    const resultEl = document.createElement('div');
    resultEl.className = 'result';
    row.querySelector('[data-role="submit"]').addEventListener('click', async () => {
      const value = row.querySelector('[data-role="add-value"]').value.trim();
      if (!value) return;
      try {
        await api('/api/cards/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pluginId: plugin.id, value }),
        });
        closeAddCardForm();
        loadState();
      } catch (e) {
        resultEl.textContent = e.message;
      }
    });
    detail.appendChild(row);
    detail.appendChild(resultEl);
    return;
  }

  // Not enabled yet — this card's settings form doubles as "turn the feed
  // on": the same settingsSchema the Feeds page renders per-field, just
  // submitted as one enable+settings call instead of one field at a time.
  const settings = {};
  for (const setting of plugin.settingsSchema) {
    if (setting.type === 'stock-symbols') continue; // stocks starts empty, add its first symbol after enabling below
    const row = document.createElement('div');
    row.className = 'row';
    const initial = setting.default || '';
    row.innerHTML = `<label>${setting.label} ${settingFieldMarkup(setting, initial)}</label>`;
    row.querySelector('[data-key]').addEventListener('change', (e) => { settings[setting.key] = e.target.value; });
    settings[setting.key] = initial;
    detail.appendChild(row);
  }

  const resultEl = document.createElement('div');
  resultEl.className = 'result';
  const submitBtn = document.createElement('button');
  submitBtn.textContent = 'Add';
  submitBtn.addEventListener('click', async () => {
    try {
      await api('/api/cards/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pluginId: plugin.id, settings }),
      });
      closeAddCardForm();
      await loadState();
      const refreshed = lastFeeds.find((f) => f.id === plugin.id);
      if (refreshed && missingRequiredCredential(refreshed)) {
        alert(`${plugin.label} added — it needs an API key before it'll show real data. Scroll to Feeds below to add it.`);
      }
    } catch (e) {
      resultEl.textContent = e.message;
    }
  });
  detail.appendChild(submitBtn);
  detail.appendChild(resultEl);
}

document.getElementById('add-card-btn').addEventListener('click', () => {
  const wrapper = document.getElementById('add-card-form');
  if (wrapper.style.display !== 'none') { closeAddCardForm(); return; }
  wrapper.style.display = '';
  wrapper.innerHTML = '';
  const picker = document.createElement('div');
  picker.className = 'add-card-picker';
  for (const plugin of lastFeeds) {
    const btn = document.createElement('button');
    btn.textContent = plugin.label;
    btn.addEventListener('click', () => {
      picker.querySelectorAll('button').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
      renderAddCardForm(plugin);
    });
    picker.appendChild(btn);
  }
  const detail = document.createElement('div');
  detail.id = 'add-card-detail';
  wrapper.appendChild(picker);
  wrapper.appendChild(detail);
});

// Nexus b1ad1a04: this app's own update check (vs. the badge firmware's,
// above) — GitHub Releases only, check-and-prompt, never a silent
// self-replace. The server caches the GitHub call for 24h regardless of
// how often this polls, so polling on the same 10s loadState() loop is
// harmless (see self-update-check.mjs).
async function loadSelfUpdateStatus() {
  const banner = document.getElementById('self-update-banner');
  try {
    const status = await api('/api/self/update-status');
    if (status.updateAvailable) {
      banner.style.display = '';
      banner.className = 'status-line warn';
      banner.innerHTML = `A new version is available: v${status.latestVersion} (you're on v${status.currentVersion}). <a href="${status.latestUrl}" target="_blank" rel="noopener">Download it</a>.`;
    } else {
      banner.style.display = 'none';
    }
  } catch {
    banner.style.display = 'none';
  }
}

function renderBadge(badge) {
  const el = document.getElementById('badge-status');
  if (badge.paired) {
    el.textContent = `Paired with ${badge.host}:${badge.port}.`;
    el.className = 'status-line ok';
    document.getElementById('badge-host').value = badge.host;
    document.getElementById('badge-port').value = badge.port;
  } else {
    el.textContent = 'Not paired yet — on the badge, open Cards and press Pair, then enter the badge’s IP and the 6-digit code shown here.';
    el.className = 'status-line warn';
  }
}

// Nexus ad98fbf6: the badge's own OTA status (current version, plus
// whatever its OtaWorker last found during its 6h background check or an
// explicit "Check for update" click below), re-fetched every loadState()
// tick (same 10s loop below) once the badge is paired.
async function loadOtaStatus() {
  const statusEl = document.getElementById('badge-ota-status');
  const actionsEl = document.getElementById('badge-ota-actions');
  const updateBtn = document.getElementById('ota-update-btn');
  try {
    const status = await api('/api/badge/ota-status');
    actionsEl.style.display = '';
    if (status.availableVersion) {
      statusEl.textContent = `Firmware v${status.currentVersion} — update available: v${status.availableVersion}.`;
      statusEl.className = 'status-line warn';
      updateBtn.textContent = `Update now (v${status.availableVersion})`;
      updateBtn.style.display = '';
    } else if (status.checking) {
      statusEl.textContent = `Firmware v${status.currentVersion} — checking for updates…`;
      statusEl.className = 'status-line';
      updateBtn.style.display = 'none';
    } else {
      statusEl.textContent = `Firmware v${status.currentVersion} — up to date.`;
      statusEl.className = 'status-line ok';
      updateBtn.style.display = 'none';
    }
  } catch (e) {
    // Badge briefly unreachable (asleep, rebooting, off Wi-Fi) shouldn't
    // nuke the rest of the page — just go quiet about OTA until it
    // answers again on the next loadState() tick.
    actionsEl.style.display = 'none';
    statusEl.textContent = '';
  }
}

// Nexus 831d8e1a item 3: warns rather than silently letting a duplicate
// tile happen again — the homeassistant feed below and the badge's own
// /ha-config list are two independent paths to the same card pool, and
// nothing stops a buyer from pointing both at the same entity.
function renderHaOverlap(overlap) {
  const banner = document.getElementById('ha-overlap-banner');
  if (overlap.length === 0) {
    banner.style.display = 'none';
    return;
  }
  banner.style.display = '';
  banner.className = 'status-line warn';
  banner.textContent = `This feed's Home Assistant entity (${overlap.join(', ')}) is also in the badge's own /ha-config watch list — expect a duplicate card until one side stops watching it.`;
}

function renderFeeds(feeds) {
  const container = document.getElementById('feeds-list');
  container.innerHTML = '';
  feeds.sort((a, b) => (a.config.order || 0) - (b.config.order || 0));
  feeds.forEach((feed, i) => {
    container.appendChild(renderFeed(feed, feeds, i));
  });
}

// Display order only has meaning relative to the other feeds, so a move
// re-numbers every feed in the sorted list (0..n-1) rather than asking the
// buyer to juggle raw integers.
async function moveFeed(sortedFeeds, id, direction) {
  const idx = sortedFeeds.findIndex((f) => f.id === id);
  const swapIdx = idx + direction;
  if (swapIdx < 0 || swapIdx >= sortedFeeds.length) return;
  const reordered = [...sortedFeeds];
  [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
  await Promise.all(reordered.map((f, i) => api(`/api/feeds/${f.id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order: i }),
  })));
  loadState();
}

function missingRequiredCredential(feed) {
  return feed.credentialsSchema.some((cred) => cred.required && !feed.credentials[cred.account]);
}

function pillFor(feed) {
  if (!feed.config.enabled) return { text: 'off', cls: 'off' };
  // A feed that only lacks its key can't have succeeded yet either, so this
  // takes priority over the error pill below — the fix is "add a key", not
  // "something's broken".
  if (missingRequiredCredential(feed)) return { text: 'needs key', cls: 'warn' };
  if (feed.status.lastError) return { text: 'error', cls: 'err' };
  if (feed.status.lastSuccess) return { text: 'ok', cls: 'ok' };
  return { text: 'pending', cls: 'off' };
}

// Nexus 39f41004: a settingsSchema field can be a fixed set of choices
// (e.g. openai/anthropic's "Period") instead of free text — 'select'
// renders a dropdown of setting.options, same data-key convention as the
// plain text input so both add-card and feed-settings callers can keep
// using one generic `[data-key]` change listener either way.
function settingFieldMarkup(setting, value) {
  if (setting.type === 'select') {
    const opts = setting.options
      .map((o) => `<option value="${o.value}" ${o.value === value ? 'selected' : ''}>${o.label}</option>`)
      .join('');
    return `<select data-key="${setting.key}">${opts}</select>`;
  }
  return `<input type="text" value="${value}" data-key="${setting.key}">`;
}

// One input per configured symbol, not one comma-list field — editing a
// slot's value replaces that slot (one API call with the full rejoined
// list), it never appends. A second tile only shows up after an explicit
// "+ Add" click (Nexus 281ee5a2: Kevin typed a new symbol expecting it to
// change the built-in tile and got a second one instead).
function renderSymbolListSetting(feed, setting) {
  const wrap = document.createElement('div');
  wrap.className = 'symbol-list';

  const raw = feed.config.settings?.[setting.key] ?? setting.default ?? '';
  const symbols = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (symbols.length === 0) symbols.push('');
  const max = setting.max || 3;

  async function save(nextSymbols) {
    // A slot's own value can itself be a comma list (buyer pasted "AAPL,MSFT,TSLA,GOOGL"
    // into one box) — expand those before capping so the truncation is visible here
    // instead of happening silently server-side in parseSymbols() (Nexus 3647aa92 PR14).
    const cleaned = nextSymbols
      .flatMap((s) => String(s).split(','))
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const capped = cleaned.slice(0, max);
    if (cleaned.length > max) {
      alert(`Only the first ${max} symbols are kept; dropped: ${cleaned.slice(max).join(', ')}`);
    }
    await api(`/api/feeds/${feed.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { [setting.key]: capped.join(',') } }),
    });
    loadState();
  }

  const label = document.createElement('div');
  label.textContent = setting.label;
  wrap.appendChild(label);

  symbols.forEach((sym, i) => {
    const slotRow = document.createElement('div');
    slotRow.className = 'row';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = sym;
    input.placeholder = i === 0 ? 'e.g. AAPL' : 'another symbol';
    input.dataset.role = 'symbol-slot';
    input.addEventListener('change', () => {
      const next = [...symbols];
      next[i] = input.value;
      save(next);
    });
    slotRow.appendChild(input);
    if (symbols.length > 1) {
      const removeBtn = document.createElement('button');
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => {
        const next = symbols.filter((_, j) => j !== i);
        save(next.length ? next : ['']);
      });
      slotRow.appendChild(removeBtn);
    }
    wrap.appendChild(slotRow);
  });

  if (symbols.filter(Boolean).length < max) {
    const addRow = document.createElement('div');
    addRow.className = 'row';
    const addBtn = document.createElement('button');
    addBtn.textContent = '+ Add another symbol';
    addBtn.addEventListener('click', () => {
      // Insert one blank slot locally — nothing is saved (so no tile is
      // added) until the buyer actually types a symbol into it.
      const slotRow = document.createElement('div');
      slotRow.className = 'row';
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = 'another symbol';
      input.addEventListener('change', () => {
        const current = String(feed.config.settings?.[setting.key] ?? setting.default ?? '')
          .split(',').map((s) => s.trim()).filter(Boolean);
        save([...current, input.value]);
      });
      slotRow.appendChild(input);
      wrap.insertBefore(slotRow, addRow);
      addRow.remove();
    });
    addRow.appendChild(addBtn);
    wrap.appendChild(addRow);
  }

  return wrap;
}

function renderFeed(feed, sortedFeeds, index) {
  const div = document.createElement('div');
  div.className = 'feed';
  const pill = pillFor(feed);
  // Auto-expand anything that needs the buyer's attention — a collapsed row
  // is exactly how "add one on the Feeds page" ends up pointing at nothing
  // visible (Nexus 31f026ef). Healthy/off feeds stay collapsed by default.
  if (pill.cls === 'err' || pill.cls === 'warn') div.classList.add('open');

  const head = document.createElement('div');
  head.className = 'feed-head';
  head.innerHTML = `
    <div class="order-btns">
      <button data-role="move-up" title="Move up in display order" ${index === 0 ? 'disabled' : ''}>&uarr;</button>
      <button data-role="move-down" title="Move down in display order" ${index === sortedFeeds.length - 1 ? 'disabled' : ''}>&darr;</button>
    </div>
    <div>
      <span class="chevron">&#9656;</span>
      <span class="feed-name">${feed.label}</span>
      <span class="pill ${pill.cls}">${pill.text}</span>
    </div>
    <label style="flex-direction:row;align-items:center;gap:0.4rem">
      <input type="checkbox" ${feed.config.enabled ? 'checked' : ''} data-role="enabled"> enabled
    </label>
  `;
  head.addEventListener('click', (e) => {
    if (e.target.dataset.role === 'enabled' || e.target.dataset.role === 'move-up' || e.target.dataset.role === 'move-down') return;
    div.classList.toggle('open');
  });
  head.querySelector('[data-role="enabled"]').addEventListener('change', async (e) => {
    await api(`/api/feeds/${feed.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: e.target.checked }) });
    loadState();
  });
  head.querySelector('[data-role="move-up"]').addEventListener('click', (e) => {
    e.stopPropagation();
    moveFeed(sortedFeeds, feed.id, -1);
  });
  head.querySelector('[data-role="move-down"]').addEventListener('click', (e) => {
    e.stopPropagation();
    moveFeed(sortedFeeds, feed.id, 1);
  });

  const desc = document.createElement('p');
  desc.className = 'feed-desc';
  desc.textContent = feed.description;

  const body = document.createElement('div');
  body.className = 'feed-body';

  const statusLine = document.createElement('div');
  statusLine.className = 'status-line';
  statusLine.textContent = feed.status.lastError
    ? `Last error (${timeAgo(feed.status.lastError.at)}): ${feed.status.lastError.message}`
    : `Last success: ${timeAgo(feed.status.lastSuccess)} · next poll: ${timeUntil(feed.status.nextPollAt)}`;
  statusLine.classList.add(pill.cls === 'warn' ? 'warn' : feed.status.lastError ? 'err' : 'ok');

  const intervalRow = document.createElement('div');
  intervalRow.className = 'row';
  intervalRow.innerHTML = `
    <label>Poll interval (s)
      <input type="number" min="${feed.minIntervalSeconds}" value="${feed.config.intervalSeconds}" data-role="interval">
    </label>
    <button data-role="test">Test now</button>
  `;
  intervalRow.querySelector('[data-role="interval"]').addEventListener('change', async (e) => {
    await api(`/api/feeds/${feed.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intervalSeconds: Number(e.target.value) }) });
  });
  intervalRow.querySelector('[data-role="test"]').addEventListener('click', async () => {
    const btn = intervalRow.querySelector('[data-role="test"]');
    btn.disabled = true; btn.textContent = 'testing…';
    try {
      await api(`/api/feeds/${feed.id}/test`, { method: 'POST' });
    } catch { /* error is visible in the status line after reload */ }
    btn.disabled = false; btn.textContent = 'Test now';
    loadState();
  });

  body.appendChild(statusLine);
  body.appendChild(intervalRow);

  for (const setting of feed.settingsSchema) {
    if (setting.type === 'stock-symbols') {
      body.appendChild(renderSymbolListSetting(feed, setting));
      continue;
    }
    const row = document.createElement('div');
    row.className = 'row';
    const val = feed.config.settings?.[setting.key] ?? setting.default ?? '';
    row.innerHTML = `<label>${setting.label} ${settingFieldMarkup(setting, val)}</label>`;
    row.querySelector('[data-key]').addEventListener('change', async (e) => {
      await api(`/api/feeds/${feed.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { [setting.key]: e.target.value } }) });
    });
    body.appendChild(row);
  }

  for (const cred of feed.credentialsSchema) {
    const account = cred.account;
    const row = document.createElement('div');
    row.className = 'row';
    const have = feed.credentials[account];
    const label = cred.label || account;
    const helpLink = cred.helpUrl
      ? ` — <a href="${cred.helpUrl}" target="_blank" rel="noopener">get a key</a>`
      : '';
    row.innerHTML = `
      <label>${label}${helpLink} <input type="password" placeholder="${have ? 'stored — enter a new value to replace' : 'paste key here'}" data-account="${account}"></label>
      <button data-role="save-cred">${have ? 'Replace' : 'Save'}</button>
      ${have ? '<button data-role="clear-cred">Clear</button>' : ''}
    `;
    row.querySelector('[data-role="save-cred"]').addEventListener('click', async () => {
      const input = row.querySelector(`[data-account="${account}"]`);
      if (!input.value) return;
      const result = await api(`/api/feeds/${feed.id}/credential`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account, value: input.value }) });
      input.value = '';
      if (result.warning) alert(result.warning);
      loadState();
    });
    const clearBtn = row.querySelector('[data-role="clear-cred"]');
    if (clearBtn) clearBtn.addEventListener('click', async () => {
      await api(`/api/feeds/${feed.id}/credential?account=${encodeURIComponent(account)}`, { method: 'DELETE' });
      loadState();
    });
    body.appendChild(row);
  }

  div.appendChild(head);
  div.appendChild(desc);
  div.appendChild(body);
  return div;
}

document.getElementById('pair-btn').addEventListener('click', async () => {
  const host = document.getElementById('badge-host').value.trim();
  const port = Number(document.getElementById('badge-port').value) || 80;
  const code = document.getElementById('badge-code').value.trim();
  const resultEl = document.getElementById('pair-result');
  resultEl.textContent = 'pairing…';
  try {
    await api('/api/badge/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host, port, code }) });
    resultEl.textContent = 'Paired.';
    document.getElementById('badge-code').value = ''; // one-time code — never leave it sitting in the field
    loadState();
  } catch (e) {
    resultEl.textContent = `Failed: ${e.message}`;
  }
});

document.getElementById('discover-btn').addEventListener('click', async () => {
  const resultEl = document.getElementById('pair-result');
  resultEl.textContent = 'searching the local network (3s)…';
  const { results } = await api('/api/badge/discover');
  if (results.length === 0) {
    resultEl.textContent = 'No badge found via mDNS — enter its IP directly instead (firmware mDNS advertising may not be flashed yet).';
    return;
  }
  document.getElementById('badge-host').value = results[0].host;
  document.getElementById('badge-port').value = results[0].port;
  resultEl.textContent = `Found ${results[0].host}:${results[0].port} — enter the 6-digit code shown on the badge (Cards > Pair) and click Pair.`;
});

document.getElementById('ota-check-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('badge-ota-status');
  statusEl.textContent = 'Checking for updates…';
  statusEl.className = 'status-line';
  try {
    await api('/api/badge/ota-check', { method: 'POST' });
    // Non-blocking on the badge's side — give its manifest GET a moment
    // to land before polling the result instead of racing it.
    setTimeout(loadOtaStatus, 3000);
  } catch (e) {
    statusEl.textContent = `Check failed: ${e.message}`;
    statusEl.className = 'status-line warn';
  }
});

document.getElementById('ota-update-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('badge-ota-status');
  const btn = document.getElementById('ota-update-btn');
  if (!confirm('Install this update on the badge now? It will be unusable for a minute or two while it downloads, flashes, and restarts.')) {
    return;
  }
  btn.disabled = true;
  statusEl.textContent = 'Installing — the badge screen will show progress. Waiting for it to come back on the new version (up to ~4 min)…';
  statusEl.className = 'status-line';
  try {
    const result = await api('/api/badge/ota-update', { method: 'POST' });
    statusEl.textContent = `Update installed and confirmed: badge is now running ${result.currentVersion}.`;
    statusEl.className = 'status-line ok';
  } catch (e) {
    statusEl.textContent = `Update failed: ${e.message}`;
    statusEl.className = 'status-line warn';
  } finally {
    btn.disabled = false;
    // Give a restart time to actually finish before re-polling status.
    setTimeout(loadOtaStatus, 10000);
  }
});

document.getElementById('device-rename-btn').addEventListener('click', async () => {
  const name = document.getElementById('device-name-input').value.trim();
  const resultEl = document.getElementById('device-rename-result');
  if (!name) { resultEl.textContent = 'Name cannot be empty.'; return; }
  resultEl.textContent = 'Renaming…';
  try {
    await api('/api/device', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    resultEl.textContent = 'Renamed.';
    loadDevice();
  } catch (e) {
    resultEl.textContent = `Failed: ${e.message}`;
  }
});

// Nexus 4c522109 section A1: kick off the badge's own async connect/
// rollback, then poll /api/wifi-status until it resolves one way or the
// other (the badge replied before it even started trying, so there's
// nothing to await on the POST itself — see badge-client.mjs's
// changeWifi()). The password field is cleared the instant it's sent,
// win or lose — it's never kept around in the DOM longer than the
// request that needed it.
document.getElementById('wifi-change-btn').addEventListener('click', async () => {
  // Nexus 4c522109 (Codex review finding): sent verbatim, not trimmed — an
  // SSID with a leading/trailing space is a different network than its
  // trimmed form, so trimming here would have the badge try (and roll
  // back from) a network the user never typed. .trim() is only for the
  // emptiness check below.
  const ssid = document.getElementById('wifi-ssid-input').value;
  const passwordInput = document.getElementById('wifi-password-input');
  const password = passwordInput.value;
  const resultEl = document.getElementById('wifi-change-result');
  if (!ssid.trim()) { resultEl.textContent = 'SSID cannot be empty.'; return; }

  const btn = document.getElementById('wifi-change-btn');
  btn.disabled = true;
  resultEl.textContent = `Telling the badge to try "${ssid}"…`;
  resultEl.className = 'result';
  try {
    await api('/api/wifi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ssid, password }) });
  } catch (e) {
    resultEl.textContent = `Failed: ${e.message}`;
    btn.disabled = false;
    return;
  } finally {
    passwordInput.value = '';
  }

  resultEl.textContent = `Badge is trying "${ssid}" — it will roll back automatically if it can't join within ~30s. Waiting…`;

  // The badge may end up on a different network than this host entirely —
  // a poll here can legitimately start failing partway through (connection
  // refused/reset) the moment it switches away. That's not an error to
  // alarm on; it just means this host can no longer reach it directly and
  // mDNS re-discovery (Devices &gt; Find on network) is the next step.
  const deadline = Date.now() + 40000;
  let lastState = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const status = await api('/api/wifi-status');
      lastState = status.state;
      if (status.state === 'connected') {
        resultEl.textContent = `Connected to "${status.currentSsid}".`;
        resultEl.className = 'result ok';
        btn.disabled = false;
        loadState();
        return;
      }
      if (status.state === 'rolled_back') {
        resultEl.textContent = `Could not join "${ssid}" — rolled back to "${status.currentSsid}".`;
        resultEl.className = 'result warn';
        btn.disabled = false;
        return;
      }
    } catch {
      // Likely mid-switch — this host may be on the old network while the
      // badge is now on the new one (or vice versa). Keep polling; the
      // deadline below is what actually gives up.
    }
  }
  resultEl.textContent = lastState === 'connecting'
    ? `Still waiting on the badge after 40s — if it switched to "${ssid}" and this computer is on a different network now, use Devices &gt; Find on network (mDNS) to re-pair at its new address.`
    : `Lost contact with the badge while it changed networks — if "${ssid}" is on a different network than this computer, use Devices &gt; Find on network (mDNS) above once you're on it too.`;
  resultEl.className = 'result warn';
  btn.disabled = false;
});

document.getElementById('factory-reset-btn').addEventListener('click', () => {
  document.getElementById('factory-reset-confirm').style.display = '';
  document.getElementById('factory-reset-confirm-input').value = '';
  document.getElementById('factory-reset-confirm-btn').disabled = true;
});

document.getElementById('factory-reset-cancel-btn').addEventListener('click', () => {
  document.getElementById('factory-reset-confirm').style.display = 'none';
});

document.getElementById('factory-reset-confirm-input').addEventListener('input', (e) => {
  document.getElementById('factory-reset-confirm-btn').disabled = e.target.value !== currentDeviceName;
});

document.getElementById('factory-reset-confirm-btn').addEventListener('click', async () => {
  const resultEl = document.getElementById('factory-reset-result');
  const btn = document.getElementById('factory-reset-confirm-btn');
  btn.disabled = true;
  resultEl.textContent = 'Resetting — the badge is erasing its settings and will restart into first-run setup…';
  try {
    await api('/api/factory-reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
    resultEl.textContent = 'Done. The badge has returned to first-run setup — pair it again once it\'s back on your Wi-Fi.';
    resultEl.className = 'result ok';
    document.getElementById('factory-reset-confirm').style.display = 'none';
    loadState();
  } catch (e) {
    resultEl.textContent = `Failed: ${e.message}`;
    resultEl.className = 'result warn';
    btn.disabled = false;
  }
});

loadState();
setInterval(loadState, 10000);
