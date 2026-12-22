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

let lastFeeds = []; // Nexus a82205d6 / fc835411: the add-tile picker and its
// settings form are built from the same plugin list /api/state already
// fetches — cached here so a device's own add-tile form doesn't need a
// second round trip just to know each plugin's label/settingsSchema.

const ADD_VALUE_LABEL = {
  stocks: 'Stock symbol (e.g. AAPL)',
  worldclock: 'City name (e.g. Tokyo)',
};

async function loadState() {
  const state = await api('/api/state');
  lastFeeds = state.feeds;
  renderFeeds(state.feeds);
  renderHaOverlap(state.haOverlap || []);
  loadSelfUpdateStatus();
  loadDevices();
}

// --- Devices (Nexus fc835411): multiple paired badges per home, each with
// its own tiles and display settings. Three views sharing one section —
// list (default), add-device, and a per-device detail with Tiles/Display/
// Advanced tabs — toggled by show/hide rather than any client routing, same
// "plain vanilla JS" idiom as the rest of this file. ---

let currentView = 'list'; // 'list' | 'add' | 'detail'
let currentDeviceId = null;
let currentTab = 'tiles';
let lastDevices = [];

function showDevicesView(view) {
  currentView = view;
  document.getElementById('devices-list-view').style.display = view === 'list' ? '' : 'none';
  document.getElementById('devices-add-view').style.display = view === 'add' ? '' : 'none';
  document.getElementById('device-detail-view').style.display = view === 'detail' ? '' : 'none';
}

// Polled on the same 10s loop as everything else. Only the devices-list
// view and the open detail view's status HEADER re-render here — never an
// active tab's own content, so this never clobbers a buyer mid-typing into
// an add-tile/rename/Wi-Fi form the same way loadDevice() used to guard
// against for the single-badge version of the name field.
async function loadDevices() {
  let devices;
  try {
    ({ devices } = await api('/api/devices'));
  } catch (e) {
    document.getElementById('devices-list').innerHTML = `<p class="status-line warn">Could not load devices: ${e.message}</p>`;
    return [];
  }
  lastDevices = devices;
  if (currentView === 'list') renderDevicesList(devices);
  if (currentView === 'detail' && currentDeviceId) {
    const d = devices.find((x) => x.id === currentDeviceId);
    if (d) renderDeviceDetailHeader(d);
  }
  return devices;
}

function renderDevicesList(devices) {
  const container = document.getElementById('devices-list');
  container.innerHTML = '';
  if (devices.length === 0) {
    container.innerHTML = '<p class="status-line">No devices yet — use "+ Add device" below to pair your first badge.</p>';
    return;
  }
  devices.forEach((d) => container.appendChild(renderDeviceRow(d)));
}

function renderDeviceRow(d) {
  const div = document.createElement('div');
  div.className = 'card-row';
  div.style.cursor = 'pointer';

  const info = document.createElement('div');
  info.className = 'card-info';

  const titleEl = document.createElement('span');
  titleEl.className = 'card-title';
  titleEl.textContent = d.name;
  info.appendChild(titleEl);

  const pillEl = document.createElement('span');
  pillEl.className = 'pill ' + (d.connected ? 'ok' : 'off');
  pillEl.textContent = d.connected ? 'connected' : 'offline';
  info.appendChild(pillEl);

  const subEl = document.createElement('div');
  subEl.className = 'card-sub';
  subEl.textContent = [
    `last push ${timeAgo(d.lastPushAt)}`,
    d.firmwareVersion ? `firmware v${d.firmwareVersion}` : null,
    d.ip || null,
    `${d.tileCount === null ? 'all' : d.tileCount}/12 tiles`,
  ].filter(Boolean).join(' · ');
  info.appendChild(subEl);

  div.appendChild(info);
  const chevron = document.createElement('span');
  chevron.className = 'chevron';
  chevron.style.transform = 'rotate(90deg)';
  div.appendChild(chevron);
  div.addEventListener('click', () => openDeviceDetail(d.id));
  return div;
}

document.getElementById('add-device-btn').addEventListener('click', () => {
  resetAddDeviceView();
  showDevicesView('add');
});

document.getElementById('add-device-back-btn').addEventListener('click', () => {
  showDevicesView('list');
});

function resetAddDeviceView() {
  document.getElementById('add-device-discover-step').style.display = '';
  document.getElementById('add-device-pair-step').style.display = 'none';
  document.getElementById('add-device-found').innerHTML = '';
  document.getElementById('add-device-scan-result').textContent = '';
  document.getElementById('add-device-manual-host').value = '';
  document.getElementById('add-device-manual-port').value = '80';
}

document.getElementById('add-device-scan-btn').addEventListener('click', async () => {
  const resultEl = document.getElementById('add-device-scan-result');
  resultEl.textContent = 'Searching the local network (3s)…';
  const foundEl = document.getElementById('add-device-found');
  foundEl.innerHTML = '';
  const { results } = await api('/api/devices/discover');
  if (results.length === 0) {
    resultEl.textContent = 'No badges found via mDNS — enter one\'s IP directly below instead (firmware mDNS advertising may not be flashed yet).';
    return;
  }
  resultEl.textContent = '';
  results.forEach((r) => foundEl.appendChild(renderDiscoveredRow(r)));
});

function renderDiscoveredRow(r) {
  const row = document.createElement('div');
  row.className = 'card-row';
  const info = document.createElement('div');
  info.className = 'card-info';
  const titleEl = document.createElement('span');
  titleEl.className = 'card-title';
  titleEl.textContent = r.name || r.host;
  info.appendChild(titleEl);
  const subEl = document.createElement('div');
  subEl.className = 'card-sub';
  subEl.textContent = `${r.host}:${r.port}`;
  info.appendChild(subEl);
  row.appendChild(info);
  const btn = document.createElement('button');
  btn.textContent = 'Add';
  btn.addEventListener('click', () => goToPairStep({ host: r.host, port: r.port, name: r.name || r.host }));
  row.appendChild(btn);
  return row;
}

document.getElementById('add-device-manual-btn').addEventListener('click', () => {
  const host = document.getElementById('add-device-manual-host').value.trim();
  const port = Number(document.getElementById('add-device-manual-port').value) || 80;
  if (!host) { document.getElementById('add-device-scan-result').textContent = 'Enter the badge\'s IP first.'; return; }
  goToPairStep({ host, port, name: host });
});

let addDeviceTarget = null;

function goToPairStep(target) {
  addDeviceTarget = target;
  document.getElementById('add-device-discover-step').style.display = 'none';
  document.getElementById('add-device-pair-step').style.display = '';
  document.getElementById('add-device-pair-target').textContent = `${target.host}:${target.port}`;
  document.getElementById('add-device-code-input').value = '';
  document.getElementById('add-device-name-input').value = target.name;
  document.getElementById('add-device-pair-result').textContent = '';
}

document.getElementById('add-device-pair-back-btn').addEventListener('click', () => {
  document.getElementById('add-device-discover-step').style.display = '';
  document.getElementById('add-device-pair-step').style.display = 'none';
});

document.getElementById('add-device-pair-btn').addEventListener('click', async () => {
  const code = document.getElementById('add-device-code-input').value.trim();
  const name = document.getElementById('add-device-name-input').value.trim();
  const resultEl = document.getElementById('add-device-pair-result');
  if (!code) { resultEl.textContent = 'Enter the 6-digit code shown on the badge.'; return; }
  resultEl.textContent = 'Pairing…';
  try {
    await api('/api/devices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: addDeviceTarget.host, port: addDeviceTarget.port, code, name: name || addDeviceTarget.host }),
    });
    showDevicesView('list');
    loadDevices();
  } catch (e) {
    resultEl.textContent = `Failed: ${e.message}`;
  }
});

async function openDeviceDetail(id) {
  currentDeviceId = id;
  currentTab = 'tiles';
  showDevicesView('detail');
  updateDeviceTabButtons();
  const devices = await loadDevices();
  const d = devices.find((x) => x.id === id);
  if (d) renderDeviceDetailHeader(d);
  renderDeviceTab();
}

document.getElementById('device-detail-back-btn').addEventListener('click', () => {
  currentDeviceId = null;
  showDevicesView('list');
  loadDevices();
});

function renderDeviceDetailHeader(d) {
  const el = document.getElementById('device-detail-header');
  el.innerHTML = '';
  const title = document.createElement('h3');
  title.textContent = d.name;
  el.appendChild(title);
  const status = document.createElement('div');
  status.className = 'status-line ' + (d.connected ? 'ok' : 'warn');
  status.textContent = [
    d.connected ? 'Connected' : 'Offline',
    `last push ${timeAgo(d.lastPushAt)}`,
    d.firmwareVersion ? `v${d.firmwareVersion}` : null,
    d.ip || null,
  ].filter(Boolean).join(' · ');
  el.appendChild(status);
  if (d.lastError) {
    const err = document.createElement('div');
    err.className = 'status-line err';
    err.textContent = `Last push error: ${d.lastError}`;
    el.appendChild(err);
  }
}

document.querySelectorAll('.device-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentTab = btn.dataset.tab;
    updateDeviceTabButtons();
    renderDeviceTab();
  });
});

function updateDeviceTabButtons() {
  document.querySelectorAll('.device-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === currentTab);
  });
  document.getElementById('device-tab-tiles').style.display = currentTab === 'tiles' ? '' : 'none';
  document.getElementById('device-tab-display').style.display = currentTab === 'display' ? '' : 'none';
  document.getElementById('device-tab-advanced').style.display = currentTab === 'advanced' ? '' : 'none';
}

function renderDeviceTab() {
  if (currentTab === 'tiles') renderTilesTab();
  else if (currentTab === 'display') renderDisplayTab();
  else renderAdvancedTab();
}

// Tiles tab (mockup screens 04/07): this device's own tile list — add,
// remove, or copy wholesale from another device. addDeviceTile()/
// removeDeviceTile() (devices.mjs) are host-side bookkeeping only; the
// actual push to this badge happens on plugin-runtime's own fan-out, not
// from this call directly.
async function renderTilesTab() {
  const container = document.getElementById('device-tab-tiles');
  container.innerHTML = 'loading…';
  let detail;
  try {
    detail = await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/tiles`);
  } catch (e) {
    container.innerHTML = `<p class="status-line warn">Could not load tiles: ${e.message}</p>`;
    return;
  }
  container.innerHTML = '';

  const countRow = document.createElement('div');
  countRow.className = 'row';
  const label = document.createElement('span');
  label.textContent = detail.curated ? 'Tiles' : 'Tiles (showing everything — not customized yet)';
  countRow.appendChild(label);
  const pill = document.createElement('span');
  pill.className = 'pill ' + (detail.tiles.length >= 12 ? 'warn' : 'ok');
  pill.textContent = `${detail.tiles.length} / 12 used`;
  countRow.appendChild(pill);
  container.appendChild(countRow);

  if (detail.tiles.length === 0) {
    const p = document.createElement('p');
    p.className = 'status-line';
    p.textContent = 'No tiles yet — use "+ Add tile" below, or copy another device\'s set.';
    container.appendChild(p);
  }
  detail.tiles.forEach((tile) => container.appendChild(renderDeviceTileRow(tile)));

  const addRow = document.createElement('div');
  addRow.className = 'row';
  const addBtn = document.createElement('button');
  addBtn.textContent = '+ Add tile';
  addBtn.disabled = detail.tiles.length >= 12;
  addRow.appendChild(addBtn);
  container.appendChild(addRow);
  const addForm = document.createElement('div');
  addForm.id = 'device-add-tile-form';
  container.appendChild(addForm);
  addBtn.addEventListener('click', () => {
    if (addForm.innerHTML) { addForm.innerHTML = ''; return; }
    renderDeviceAddTileForm(addForm);
  });

  renderCopyTilesBlock(container, detail.tiles.length);
}

function renderDeviceTileRow(tile) {
  const row = document.createElement('div');
  row.className = 'card-row';
  const info = document.createElement('div');
  info.className = 'card-info';
  const t = document.createElement('span');
  t.className = 'card-title';
  t.textContent = tile.label;
  info.appendChild(t);
  row.appendChild(info);
  const removeBtn = document.createElement('button');
  removeBtn.textContent = 'Remove';
  removeBtn.addEventListener('click', async () => {
    if (!confirm(`Remove "${tile.label}" from this device?`)) return;
    removeBtn.disabled = true;
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/tiles/${encodeURIComponent(tile.id)}/remove`, { method: 'POST' });
      renderTilesTab();
      loadDevices();
    } catch (e) {
      alert(`Could not remove: ${e.message}`);
      removeBtn.disabled = false;
    }
  });
  row.appendChild(removeBtn);
  return row;
}

// "Save setup time" (mockup screen 04) — wholesale-replaces this device's
// tiles with another's, rather than a per-tile pick list.
function renderCopyTilesBlock(container, currentCount) {
  const others = lastDevices.filter((d) => d.id !== currentDeviceId);
  if (others.length === 0) return;
  const title = document.createElement('div');
  title.className = 'section-title';
  title.textContent = 'Save setup time';
  container.appendChild(title);

  const row = document.createElement('div');
  row.className = 'row';
  const select = document.createElement('select');
  others.forEach((d) => {
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = `${d.name} (${d.tileCount === null ? 'all' : d.tileCount} tiles)`;
    select.appendChild(opt);
  });
  row.appendChild(select);
  const copyBtn = document.createElement('button');
  copyBtn.textContent = 'Copy tiles from this device';
  row.appendChild(copyBtn);
  container.appendChild(row);

  const help = document.createElement('p');
  help.className = 'helper status-line';
  help.textContent = currentCount > 0
    ? 'Replaces this device\'s current tiles with a copy of the selected device\'s. You can still edit them afterward.'
    : '';
  container.appendChild(help);

  copyBtn.addEventListener('click', async () => {
    if (currentCount > 0 && !confirm('Replace this device\'s current tiles with a copy of the selected device\'s?')) return;
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/copy-tiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: select.value }),
      });
      renderTilesTab();
      loadDevices();
    } catch (e) {
      alert(`Could not copy: ${e.message}`);
    }
  });
}

// Same "+ Add a card" flow 281ee5a2/a82205d6 built for the single-badge
// Cards page, scoped to one device's own 12 tiles instead of a global list
// — see devices.mjs's addDeviceTile() for the pluginId/value/settings
// branches this submits into.
function renderDeviceAddTileForm(container) {
  container.innerHTML = '';
  const picker = document.createElement('div');
  picker.className = 'add-card-picker';
  const detail = document.createElement('div');
  for (const plugin of lastFeeds) {
    const btn = document.createElement('button');
    btn.textContent = plugin.label;
    btn.addEventListener('click', () => {
      picker.querySelectorAll('button').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
      renderDeviceAddTileDetail(detail, plugin);
    });
    picker.appendChild(btn);
  }
  container.appendChild(picker);
  container.appendChild(detail);
}

function renderDeviceAddTileDetail(detail, plugin) {
  detail.innerHTML = '';
  const feedState = lastFeeds.find((f) => f.id === plugin.id);
  const alreadyOn = !!feedState?.config.enabled;

  const title = document.createElement('p');
  title.innerHTML = `<strong>Add: ${plugin.label}</strong>`;
  detail.appendChild(title);

  async function submit(body) {
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/tiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pluginId: plugin.id, ...body }),
      });
      document.getElementById('device-add-tile-form').innerHTML = '';
      renderTilesTab();
      loadDevices();
      return null;
    } catch (e) {
      return e.message;
    }
  }

  if (alreadyOn && typeof ADD_VALUE_LABEL[plugin.id] === 'string') {
    // Multi-instance feed (stocks, world clock) — one-value-at-a-time,
    // same as the badge's own layout editor "+ Add" (Nexus 281ee5a2).
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<label>${ADD_VALUE_LABEL[plugin.id]} <input type="text" data-role="add-value"></label><button data-role="submit">Add</button>`;
    const resultEl = document.createElement('div');
    resultEl.className = 'result';
    row.querySelector('[data-role="submit"]').addEventListener('click', async () => {
      const value = row.querySelector('[data-role="add-value"]').value.trim();
      if (!value) return;
      const err = await submit({ value });
      if (err) resultEl.textContent = err;
    });
    detail.appendChild(row);
    detail.appendChild(resultEl);
    return;
  }

  if (alreadyOn) {
    // Single-instance feed, already enabled somewhere — nothing new to
    // configure, just attach its one existing card to this device too.
    const resultEl = document.createElement('div');
    resultEl.className = 'result';
    const submitBtn = document.createElement('button');
    submitBtn.textContent = `Add ${plugin.label} to this device`;
    submitBtn.addEventListener('click', async () => {
      const err = await submit({});
      if (err) resultEl.textContent = err;
    });
    detail.appendChild(submitBtn);
    detail.appendChild(resultEl);
    return;
  }

  // Not enabled anywhere yet — this card's settings form doubles as "turn
  // the feed on", same as the old global add-card form.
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
    const err = await submit({ settings });
    if (err) resultEl.textContent = err;
    else {
      const refreshed = lastFeeds.find((f) => f.id === plugin.id);
      if (refreshed && missingRequiredCredential(refreshed)) {
        alert(`${plugin.label} added — it needs an API key before it'll show real data. Scroll to Feeds below to add it.`);
      }
    }
  });
  detail.appendChild(submitBtn);
  detail.appendChild(resultEl);
}

// Display tab (mockup screen 05): brightness + night-mode schedule.
// nightMode.stayDimmed is the firmware's own distinction (QACode_27's
// SleepManager) between "Dim to X%" (stayDimmed: true, holds at dimPercent
// for the whole window) and "Screen off" (stayDimmed: false) — not this
// app's own invention, see badge-client.mjs's setSleepConfig() comment.
async function renderDisplayTab() {
  const container = document.getElementById('device-tab-display');
  const d = lastDevices.find((x) => x.id === currentDeviceId);
  container.innerHTML = '';
  if (!d) { container.innerHTML = '<p class="status-line warn">Device not found.</p>'; return; }

  // Prefill from the console's live settings (d.displayForm), not the host's
  // stored default; unreachable console => say so and disable Save (7fe0b8ce).
  const form = d.displayForm || { reachable: false, brightness: null, nightMode: null };
  const display = { brightness: form.brightness };
  const nm = form.nightMode || { enabled: false, dimPercent: 10, stayDimmed: true, startHour: 22, endHour: 7 };
  const dis = form.reachable ? '' : 'disabled';
  if (!form.reachable) {
    const warn = document.createElement('p');
    warn.className = 'status-line warn';
    warn.textContent = "Can't reach this console, so its current settings are unknown. Saving is disabled until it is reachable.";
    container.appendChild(warn);
  }

  const brightTitle = document.createElement('div');
  brightTitle.className = 'section-title';
  brightTitle.textContent = 'Brightness';
  container.appendChild(brightTitle);

  const brightRow = document.createElement('div');
  brightRow.className = 'row';
  brightRow.innerHTML = `
    <label>Brightness (%) <input type="number" min="1" max="100" id="display-brightness-input" placeholder="unset" style="width:5em"></label>
    <button id="display-brightness-save-btn" ${dis}>Save</button>
  `;
  container.appendChild(brightRow);
  brightRow.querySelector('#display-brightness-input').value = display.brightness ?? '';
  const brightResult = document.createElement('div');
  brightResult.className = 'result';
  container.appendChild(brightResult);
  brightRow.querySelector('#display-brightness-save-btn').addEventListener('click', async () => {
    const value = Number(brightRow.querySelector('#display-brightness-input').value);
    if (!value || value < 1 || value > 100) { brightResult.textContent = 'Enter 1-100.'; return; }
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/display`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brightness: value }),
      });
      brightResult.textContent = 'Saved.';
      loadDevices();
    } catch (e) {
      brightResult.textContent = `Failed: ${e.message}`;
    }
  });

  const nightTitle = document.createElement('div');
  nightTitle.className = 'section-title';
  nightTitle.textContent = 'Night Mode';
  container.appendChild(nightTitle);

  const nightWrap = document.createElement('div');
  nightWrap.innerHTML = `
    <label style="flex-direction:row;align-items:center;gap:0.4rem">
      <input type="checkbox" id="night-enabled-input" ${nm.enabled ? 'checked' : ''}> Dim or turn off between set hours
    </label>
    <div class="row">
      <label style="flex-direction:row;align-items:center;gap:0.3rem">
        <input type="radio" name="night-style" value="dim" ${nm.stayDimmed !== false ? 'checked' : ''}> Dim to
        <input type="number" min="1" max="100" id="night-dim-input" value="${nm.dimPercent ?? 10}" style="width:4em"> %
      </label>
      <label style="flex-direction:row;align-items:center;gap:0.3rem">
        <input type="radio" name="night-style" value="off" ${nm.stayDimmed === false ? 'checked' : ''}> Screen off
      </label>
    </div>
    <div class="row">
      <label>Start hour (0-23) <input type="number" min="0" max="23" id="night-start-input" value="${nm.startHour ?? 22}" style="width:4em"></label>
      <label>End hour (0-23) <input type="number" min="0" max="23" id="night-end-input" value="${nm.endHour ?? 7}" style="width:4em"></label>
      <button id="night-save-btn" ${dis}>Save</button>
    </div>
    <p class="helper status-line">The schedule runs on the badge itself, so it keeps working if this app is closed. This just turns it on and sets the levels remotely.</p>
  `;
  container.appendChild(nightWrap);
  const nightResult = document.createElement('div');
  nightResult.className = 'result';
  container.appendChild(nightResult);

  nightWrap.querySelector('#night-save-btn').addEventListener('click', async () => {
    const enabled = nightWrap.querySelector('#night-enabled-input').checked;
    const stayDimmed = nightWrap.querySelector('input[name="night-style"]:checked').value === 'dim';
    const dimPercent = Number(nightWrap.querySelector('#night-dim-input').value) || 10;
    const startHour = Number(nightWrap.querySelector('#night-start-input').value);
    const endHour = Number(nightWrap.querySelector('#night-end-input').value);
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/display`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nightMode: { enabled, stayDimmed, dimPercent, startHour, endHour } }),
      });
      nightResult.textContent = 'Saved.';
      loadDevices();
    } catch (e) {
      nightResult.textContent = `Failed: ${e.message}`;
    }
  });
}

// Advanced tab (mockup screen 06): rename, Change Wi-Fi, firmware
// (desk-only — see loadDeviceOtaStatus()'s own comment), factory reset,
// remove device.
function renderAdvancedTab() {
  const container = document.getElementById('device-tab-advanced');
  container.innerHTML = '';
  const d = lastDevices.find((x) => x.id === currentDeviceId);
  if (!d) { container.innerHTML = '<p class="status-line warn">Device not found.</p>'; return; }

  const networkTitle = document.createElement('div');
  networkTitle.className = 'section-title';
  networkTitle.textContent = 'Device';
  container.appendChild(networkTitle);

  const renameRow = document.createElement('div');
  renameRow.className = 'row';
  renameRow.innerHTML = '<label>Device name <input type="text" id="device-rename-input" maxlength="32"></label><button id="device-rename-save-btn">Save</button>';
  container.appendChild(renameRow);
  renameRow.querySelector('#device-rename-input').value = d.name;
  const renameResult = document.createElement('div');
  renameResult.className = 'result';
  container.appendChild(renameResult);
  renameRow.querySelector('#device-rename-save-btn').addEventListener('click', async () => {
    const name = renameRow.querySelector('#device-rename-input').value.trim();
    if (!name) { renameResult.textContent = 'Name cannot be empty.'; return; }
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/rename`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
      });
      renameResult.textContent = 'Renamed.';
      const devices = await loadDevices();
      const updated = devices.find((x) => x.id === currentDeviceId);
      if (updated) renderDeviceDetailHeader(updated);
    } catch (e) {
      renameResult.textContent = `Failed: ${e.message}`;
    }
  });

  const networkTitle2 = document.createElement('div');
  networkTitle2.className = 'section-title';
  networkTitle2.textContent = 'Network';
  container.appendChild(networkTitle2);

  const wifiRow = document.createElement('div');
  wifiRow.className = 'row';
  wifiRow.innerHTML = `
    <label>New Wi-Fi network (SSID) <input type="text" id="device-wifi-ssid-input" maxlength="32"></label>
    <label>Password <input type="password" id="device-wifi-password-input" maxlength="64"></label>
    <button id="device-wifi-save-btn">Change Wi-Fi</button>
  `;
  container.appendChild(wifiRow);
  const wifiResult = document.createElement('div');
  wifiResult.className = 'result';
  container.appendChild(wifiResult);
  wifiRow.querySelector('#device-wifi-save-btn').addEventListener('click', () => {
    changeDeviceWifiFlow(currentDeviceId, wifiRow, wifiResult);
  });

  const otaTitle = document.createElement('div');
  otaTitle.className = 'section-title';
  otaTitle.textContent = 'Firmware';
  container.appendChild(otaTitle);
  const otaSection = document.createElement('div');
  if (currentDeviceId === 'desk') {
    otaSection.innerHTML = `
      <div class="status-line" id="device-ota-status"></div>
      <div class="row" id="device-ota-actions" style="display:none">
        <button id="device-ota-check-btn">Check for update</button>
        <button id="device-ota-update-btn" style="display:none">Update now</button>
      </div>
    `;
    container.appendChild(otaSection);
    loadDeviceOtaStatus();
    otaSection.querySelector('#device-ota-check-btn').addEventListener('click', deviceOtaCheck);
    otaSection.querySelector('#device-ota-update-btn').addEventListener('click', deviceOtaUpdate);
  } else {
    otaSection.innerHTML = '<p class="status-line">Firmware update checks aren\'t wired up for non-Desk devices yet — update this badge from its own on-device menu instead.</p>';
    container.appendChild(otaSection);
  }

  const dangerTitle = document.createElement('div');
  dangerTitle.className = 'section-title';
  dangerTitle.textContent = 'Danger Zone';
  container.appendChild(dangerTitle);

  const resetRow = document.createElement('div');
  resetRow.className = 'row';
  resetRow.innerHTML = '<button id="device-factory-reset-btn" class="danger">Factory reset</button>';
  container.appendChild(resetRow);
  const resetConfirm = document.createElement('div');
  resetConfirm.style.display = 'none';
  resetConfirm.innerHTML = `
    <p class="status-line warn">This erases Wi-Fi, the device name, pairing, and all cards on this badge, then restarts it into first-run setup. This can't be undone.</p>
    <div class="row">
      <label>Type the device's current name to confirm <input type="text" id="device-factory-reset-input"></label>
      <button id="device-factory-reset-confirm-btn" class="danger" disabled>Confirm factory reset</button>
      <button id="device-factory-reset-cancel-btn">Cancel</button>
    </div>
  `;
  container.appendChild(resetConfirm);
  const resetResult = document.createElement('div');
  resetResult.className = 'result';
  container.appendChild(resetResult);

  resetRow.querySelector('#device-factory-reset-btn').addEventListener('click', () => {
    resetConfirm.style.display = '';
    resetConfirm.querySelector('#device-factory-reset-input').value = '';
    resetConfirm.querySelector('#device-factory-reset-confirm-btn').disabled = true;
  });
  resetConfirm.querySelector('#device-factory-reset-cancel-btn').addEventListener('click', () => {
    resetConfirm.style.display = 'none';
  });
  resetConfirm.querySelector('#device-factory-reset-input').addEventListener('input', (e) => {
    resetConfirm.querySelector('#device-factory-reset-confirm-btn').disabled = e.target.value !== d.name;
  });
  resetConfirm.querySelector('#device-factory-reset-confirm-btn').addEventListener('click', async () => {
    const btn = resetConfirm.querySelector('#device-factory-reset-confirm-btn');
    btn.disabled = true;
    resetResult.textContent = 'Resetting — the badge is erasing its settings and will restart into first-run setup…';
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}/factory-reset`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }),
      });
      resetResult.textContent = 'Done.';
      resetResult.className = 'result ok';
      currentDeviceId = null;
      showDevicesView('list');
      loadDevices();
    } catch (e) {
      resetResult.textContent = `Failed: ${e.message}`;
      resetResult.className = 'result warn';
      btn.disabled = false;
    }
  });

  const removeRow = document.createElement('div');
  removeRow.className = 'row';
  removeRow.innerHTML = '<button id="device-remove-btn" class="danger">Remove device</button>';
  container.appendChild(removeRow);
  const removeResult = document.createElement('div');
  removeResult.className = 'result';
  container.appendChild(removeResult);
  removeRow.querySelector('#device-remove-btn').addEventListener('click', async () => {
    if (!confirm(`Remove "${d.name}"? This revokes its pairing on the badge if it's reachable, or just forgets it here if not.`)) return;
    try {
      await api(`/api/devices/${encodeURIComponent(currentDeviceId)}`, { method: 'DELETE' });
      currentDeviceId = null;
      showDevicesView('list');
      loadDevices();
    } catch (e) {
      removeResult.textContent = `Failed: ${e.message}`;
    }
  });
}

// Nexus 4c522109's Change-Wi-Fi polling flow, generalized by deviceId
// (devices.mjs's changeDeviceWifi()/deviceWifiStatus() wrap the same
// generic badge-client calls the single-badge version used).
async function changeDeviceWifiFlow(deviceId, wifiRow, resultEl) {
  const ssid = wifiRow.querySelector('#device-wifi-ssid-input').value;
  const passwordInput = wifiRow.querySelector('#device-wifi-password-input');
  const password = passwordInput.value;
  if (!ssid.trim()) { resultEl.textContent = 'SSID cannot be empty.'; return; }
  const btn = wifiRow.querySelector('#device-wifi-save-btn');
  btn.disabled = true;
  resultEl.textContent = `Telling the badge to try "${ssid}"…`;
  resultEl.className = 'result';
  try {
    await api(`/api/devices/${encodeURIComponent(deviceId)}/wifi`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ssid, password }),
    });
  } catch (e) {
    resultEl.textContent = `Failed: ${e.message}`;
    btn.disabled = false;
    return;
  } finally {
    passwordInput.value = '';
  }

  resultEl.textContent = `Badge is trying "${ssid}" — it will roll back automatically if it can't join within ~30s. Waiting…`;
  const deadline = Date.now() + 40000;
  let lastState = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const status = await api(`/api/devices/${encodeURIComponent(deviceId)}/wifi-status`);
      lastState = status.state;
      if (status.state === 'connected') {
        resultEl.textContent = `Connected to "${status.currentSsid}".`;
        resultEl.className = 'result ok';
        btn.disabled = false;
        loadDevices();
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
    ? `Still waiting on the badge after 40s — if it switched to "${ssid}" and this computer is on a different network now, re-add it from its new IP via Devices &gt; Add device.`
    : 'Lost contact with the badge while it changed networks — if the new network is reachable from this computer, re-add it from its new IP via Devices &gt; Add device.';
  resultEl.className = 'result warn';
  btn.disabled = false;
}

// Firmware OTA (Nexus ad98fbf6) is still single-badge only — the legacy
// /api/badge/ota-* routes always target cfg.badge ("desk"), and no
// per-device equivalent exists yet (out of this ticket's scope — see its
// own "firmware: confirm nothing changes" note). Only rendered for "desk".
async function loadDeviceOtaStatus() {
  const statusEl = document.getElementById('device-ota-status');
  const actionsEl = document.getElementById('device-ota-actions');
  const updateBtn = document.getElementById('device-ota-update-btn');
  if (!statusEl) return; // the buyer may have switched tabs/devices already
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
  } catch {
    actionsEl.style.display = 'none';
    statusEl.textContent = '';
  }
}

async function deviceOtaCheck() {
  const statusEl = document.getElementById('device-ota-status');
  statusEl.textContent = 'Checking for updates…';
  statusEl.className = 'status-line';
  try {
    await api('/api/badge/ota-check', { method: 'POST' });
    setTimeout(loadDeviceOtaStatus, 3000);
  } catch (e) {
    statusEl.textContent = `Check failed: ${e.message}`;
    statusEl.className = 'status-line warn';
  }
}

async function deviceOtaUpdate() {
  const statusEl = document.getElementById('device-ota-status');
  const btn = document.getElementById('device-ota-update-btn');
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
    setTimeout(loadDeviceOtaStatus, 10000);
  }
}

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

loadState();
setInterval(loadState, 10000);
