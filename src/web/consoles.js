// Consoles page (Nexus 799184b1, Kare 9033201e). Plain JS like app.js.
// Rule: show only what the console last reported. "Confirmed" comes from the
// console's own reply (server side), never from this page.

const cx = { consoles: [], desktops: [], known: [], openId: null, undo: [], busy: false };
const $c = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

function ago(ms) {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s} seconds ago`;
  if (s < 3600) return `${Math.round(s / 60)} minutes ago`;
  if (s < 172800) return `${Math.round(s / 3600)} hours ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Long tile names must fit or shorten cleanly ("Porch Light" -> "Porch"), and the state
// ("Off") is its own element that never shrinks or wraps.
{
  window.shortTileLabel = function shortTileLabel(name, max = 10) {
    const s = String(name || '').trim();
    if (s.length <= max) return s;
    const trimmed = s.replace(/\s+(light|lights|lamp|switch|sensor)$/i, '');
    if (trimmed.length && trimmed.length <= max) return trimmed;
    return `${(trimmed || s).slice(0, max - 1).trimEnd()}\u2026`;
  };
}

function tileLabel(id) {
  const k = cx.known.find((t) => t.id === id);
  return k ? k.label : id;
}

function picture(tiles, caption, stamp) {
  const fig = el('figure');
  fig.appendChild(el('figcaption', null, caption + (stamp ? ` (${stamp})` : '')));
  const pic = el('div', 'screen-pic');
  if (!tiles || tiles.length === 0) pic.appendChild(el('div', null, 'No tiles yet'));
  (tiles || []).forEach((id) => {
    const t = el('div', 'tile');
    const full = tileLabel(id).replace(/^.*?:\s*/, '');
    const n = el('span', 't-name', window.shortTileLabel(full)); n.title = full;
    t.appendChild(n); t.appendChild(el('span', 't-val', '\u2022'));
    pic.appendChild(t);
  });
  fig.appendChild(pic);
  return fig;
}

async function loadConsoles() {
  try {
    const [c, k] = await Promise.all([api('/api/consoles'), api('/api/desktops/known-tiles')]);
    cx.consoles = c.consoles; cx.desktops = c.desktops; cx.known = k.tiles;
  } catch (e) { $c('consoles-grid').textContent = `Could not load consoles: ${e.message}`; return; }
  if (cx.openId) renderConsolePage(); else renderConsoleGrid();
}

function setupName(c) { return c.desktopName || (c.console && c.console.name) || 'None yet'; }

function renderConsoleGrid() {
  const g = $c('consoles-grid'); g.innerHTML = '';
  if (cx.consoles.length === 0) g.textContent = 'No consoles yet. Add one below under Devices.';
  cx.consoles.forEach((c) => {
    const card = el('div', `console-card ${c.online ? '' : 'offline'}`);
    card.appendChild(el('h3', null, c.name));
    card.appendChild(el('div', 'status-line', c.online ? `checked in ${ago(c.lastSeen)}` : `Last seen ${ago(c.lastSeen)}`));
    const dl = el('dl');
    const row = (k, v) => { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v)); };
    row('Screen setup', c.console ? `${c.console.name}${c.online ? '' : ' (last known)'}` : 'Unknown');
    row('Software', c.firmwareVersion ? `v${c.firmwareVersion}` : 'Unknown');
    if (c.protected) row('Access', 'Read only');
    card.appendChild(dl);
    const open = el('button', null, 'Open'); card.appendChild(open);
    card.addEventListener('click', () => { cx.openId = c.id; cx.undo = []; renderConsolePage(); });
    g.appendChild(card);
  });
}

function changeLines(c, want) {
  if (!c.console || !want) return [];
  const have = c.console.tiles || []; const lines = [];
  have.filter((t) => !want.tiles.includes(t)).forEach((t) => lines.push(`Remove ${tileLabel(t)}`));
  want.tiles.filter((t) => !have.includes(t)).forEach((t) => lines.push(`Add ${tileLabel(t)}`));
  if (!lines.length && have.join() !== want.tiles.join()) lines.push('Change the order of the tiles');
  if (c.console.name !== want.name) lines.unshift(`Screen setup becomes ${want.name}`);
  return lines;
}

function renderConsolePage() {
  $c('consoles-list-view').style.display = 'none'; $c('setups-view').style.display = 'none';
  const v = $c('console-page-view'); v.style.display = ''; v.innerHTML = '';
  const c = cx.consoles.find((x) => x.id === cx.openId);
  if (!c) { cx.openId = null; v.style.display = 'none'; $c('consoles-list-view').style.display = ''; return renderConsoleGrid(); }
  const want = cx.desktops.find((d) => d.id === c.desktopId) || null;
  const back = el('button', 'back-link', '\u2190 Back to Consoles'); back.addEventListener('click', () => { cx.openId = null; v.style.display = 'none'; $c('consoles-list-view').style.display = ''; renderConsoleGrid(); });
  v.appendChild(back);
  const h = el('h3', null, c.name); h.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap'; v.appendChild(h);
  const pill = el('span', `pill ${c.online ? 'ok' : 'off'}`, c.online ? 'Online' : 'Offline');
  v.appendChild(pill);
  v.appendChild(el('div', 'status-line', `${c.online ? `Checked in ${ago(c.lastSeen)}` : `Last seen ${ago(c.lastSeen)}`} \u00b7 Software ${c.firmwareVersion ? `v${c.firmwareVersion}` : 'unknown'}${c.console && c.console.board ? ` \u00b7 Board ${c.console.board}` : ''}`));
  if (c.protected) v.appendChild(el('div', 'send-state amber', 'This is your own console. You can look, but nothing can be sent to it from here.'));

  // Go back bar: always visible, names the previous setup and its date.
  const bar = el('div', 'goback-bar');
  const prev = c.console && c.console.previous;
  bar.appendChild(el('span', null, prev ? `Previous screen setup: ${prev.name} (${new Date(prev.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })})` : 'No previous screen setup yet'));
  const gb = el('button', null, 'Go back to the previous screen setup'); gb.disabled = !prev || c.protected || cx.busy || !c.online;
  gb.addEventListener('click', async () => {
    if (!confirm(`Go back to ${prev.name} on ${c.name}?`)) return;
    await run(() => post(`/api/devices/${encodeURIComponent(c.id)}/desktop/go-back`));
  });
  bar.appendChild(gb); v.appendChild(bar);

  if (c.consoleChanged) {
    const box = el('div', 'changes-box', `${c.name} was changed on the console itself since your last send. Nothing will be overwritten unless you choose to.`);
    const keep = el('button', null, 'Keep the console\u2019s version as a new screen setup');
    keep.addEventListener('click', () => run(() => post(`/api/devices/${encodeURIComponent(c.id)}/desktop/adopt`, {})));
    box.appendChild(document.createElement('br')); box.appendChild(keep); v.appendChild(box);
  }

  const lines = want ? changeLines(c, want) : [];
  const pics = el('div', 'pics');
  pics.appendChild(picture(c.console && c.console.tiles, c.online ? `On ${(c.console && c.console.name) || setupName(c)} right now` : `What ${c.name} last showed`, c.lastSeen ? new Date(c.lastSeen).toLocaleTimeString() : ''));
  if (lines.length) pics.appendChild(picture(want.tiles, 'After you send'));
  v.appendChild(pics);
  if (lines.length) { const b = el('div', 'changes-box'); b.appendChild(el('strong', null, 'What will change')); lines.forEach((l) => b.appendChild(el('div', null, l))); v.appendChild(b); }

  // Send bar above the tabs; name in the label.
  const send = el('button', 'send-bar', `Send to ${c.name}`);
  send.disabled = !want || c.protected || cx.busy || c.send?.state === 'waiting';
  send.addEventListener('click', async () => {
    if (!confirm(`Send "${want.name}" to ${c.name}?\n\n${lines.join('\n') || 'No tile changes.'}\n\nIt only counts as done when ${c.name} confirms.`)) return;
    await run(() => post(`/api/devices/${encodeURIComponent(c.id)}/desktop/send`, { confirm: true }));
  });
  v.appendChild(send);
  renderSendState(v, c);

  // Screen setup list (radio) + manage.
  v.appendChild(el('h4', null, 'Screen setup'));
  cx.desktops.forEach((d) => {
    const lab = el('label', 'setup-radio'); const r = document.createElement('input'); r.type = 'radio'; r.name = 'setup'; r.checked = d.id === c.desktopId; r.disabled = c.protected;
    r.addEventListener('change', async () => { await post(`/api/devices/${encodeURIComponent(c.id)}/desktop/assign`, { desktopId: d.id }); cx.undo = []; loadConsoles(); });
    lab.appendChild(r); lab.appendChild(el('span', null, `${d.name} (${d.kind})`)); v.appendChild(lab);
  });
  if (cx.desktops.length === 0) v.appendChild(el('p', 'status-line', 'No screen setups yet. Use Screen setups on the Consoles page to make one.'));

  if (want) renderTilesEditor(v, c, want);
}

function renderSendState(v, c) {
  const s = c.send; if (!s) return;
  const map = { sending: 'amber', waiting: 'amber', confirmed: 'green', failed: 'red', conflict: 'amber' };
  const box = el('div', `send-state ${map[s.state] || 'amber'}`);
  box.appendChild(el('div', null, s.state === 'confirmed' ? `Confirmed at ${new Date(s.at).toLocaleTimeString()}. ${s.message}` : s.message));
  if (s.state === 'sending' || s.state === 'confirmed') {
    const steps = el('div', 'steps'); const n = s.state === 'confirmed' ? 3 : s.step || 1;
    ['Sent', 'Stored', 'Confirmed'].forEach((_, i) => steps.appendChild(el('span', i < n ? 'on' : '')));
    box.appendChild(steps);
  }
  if (s.state === 'waiting') {
    const cancel = el('button', null, 'Cancel the send'); cancel.addEventListener('click', () => run(() => post(`/api/devices/${encodeURIComponent(c.id)}/desktop/cancel`)));
    box.appendChild(cancel);
  }
  if (s.state === 'conflict') {
    const ow = el('button', null, 'Send anyway and replace the console\u2019s changes');
    ow.addEventListener('click', async () => { if (confirm(`Replace the changes made on ${c.name}?`)) await run(() => post(`/api/devices/${encodeURIComponent(c.id)}/desktop/send`, { confirm: true, overwrite: true })); });
    box.appendChild(ow);
  }
  v.appendChild(box);
}

function renderTilesEditor(v, c, want) {
  v.appendChild(el('h4', null, 'Tiles on this screen'));
  const save = (tiles) => post('/api/desktops', { ...want, tiles }).then(() => loadConsoles()).catch((e) => alert(e.message));
  if (want.tiles.length === 0) v.appendChild(el('p', 'status-line', 'No tiles yet'));
  want.tiles.forEach((id, i) => {
    const row = el('div', 'tile-row'); const lab = el('span', 't-label', tileLabel(id).replace(/^.*?:\s*/, '')); lab.title = tileLabel(id); row.appendChild(lab);
    const mv = (d) => { const t = [...want.tiles]; [t[i], t[i + d]] = [t[i + d], t[i]]; return save(t); };
    const l = el('button', null, '\u2190'); l.disabled = i === 0; l.setAttribute('aria-label', 'Move left'); l.addEventListener('click', () => mv(-1));
    const r = el('button', null, '\u2192'); r.disabled = i === want.tiles.length - 1; r.setAttribute('aria-label', 'Move right'); r.addEventListener('click', () => mv(1));
    const rm = el('button', 'danger', 'Remove'); rm.addEventListener('click', () => { cx.undo.push(want.tiles); save(want.tiles.filter((t) => t !== id)); });
    [l, r, rm].forEach((b) => row.appendChild(b)); v.appendChild(row);
  });
  if (cx.undo.length) { const u = el('button', null, 'Undo'); u.addEventListener('click', () => save(cx.undo.pop())); v.appendChild(u); }
  const sel = document.createElement('select'); sel.style.minHeight = '44px';
  sel.appendChild(new Option('+ Add a light or card\u2026', ''));
  cx.known.filter((k) => !want.tiles.includes(k.id)).forEach((k) => sel.appendChild(new Option(k.label, k.id)));
  sel.addEventListener('change', () => { if (sel.value) { cx.undo.push(want.tiles); save([...want.tiles, sel.value]); } });
  const not = cx.known.length === 0;
  if (!not) v.appendChild(sel);
  // "Not on the console yet": tiles in the setup that the console is not showing yet.
  const missing = want.tiles.filter((t) => !(c.console && (c.console.tiles || []).includes(t)));
  if (missing.length) { const b = el('div', 'changes-box'); b.appendChild(el('strong', null, 'Not on the console yet')); missing.forEach((t) => b.appendChild(el('div', null, tileLabel(t)))); v.appendChild(b); }
}

async function run(fn) {
  cx.busy = true; renderConsolePage();
  try { await fn(); } catch (e) { alert(e.message); }
  cx.busy = false; await loadConsoles();
}

// Screen setups manager: new, copy, rename, export, import, delete.
$c('setups-manage-btn').addEventListener('click', () => { $c('consoles-list-view').style.display = 'none'; renderSetups(); });
function renderSetups() {
  const v = $c('setups-view'); v.style.display = ''; v.innerHTML = '';
  const back = el('button', 'back-link', '\u2190 Back to Consoles'); back.addEventListener('click', () => { v.style.display = 'none'; $c('consoles-list-view').style.display = ''; });
  v.appendChild(back); v.appendChild(el('h3', null, 'Screen setups'));
  v.appendChild(el('p', 'status-line', 'A screen setup never holds passwords or keys.'));
  cx.desktops.forEach((d) => {
    const row = el('div', 'tile-row'); const lab = el('span', 't-label', `${d.name} (${d.kind}, ${d.tiles.length} tiles)`); row.appendChild(lab);
    const b = (t, f, cls) => { const x = el('button', cls, t); x.addEventListener('click', f); row.appendChild(x); };
    b('Copy', async () => { const n = prompt('Name for the copy', `${d.name} copy`); if (n) { await post(`/api/desktops/${d.id}/copy`, { name: n }).catch((e) => alert(e.message)); await loadConsoles(); renderSetups(); } });
    b('Rename', async () => { const n = prompt('New name', d.name); if (n) { await post(`/api/desktops/${d.id}/rename`, { name: n }).catch((e) => alert(e.message)); await loadConsoles(); renderSetups(); } });
    b('Export', async () => { const j = await api(`/api/desktops/${d.id}/export`); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' })); a.download = `${d.name}.desktop.json`; a.click(); });
    b('Delete', async () => { if (confirm(`Delete ${d.name}?`)) { await api(`/api/desktops/${d.id}`, { method: 'DELETE' }).catch((e) => alert(e.message)); await loadConsoles(); renderSetups(); } }, 'danger');
    v.appendChild(row);
  });
  const nu = el('button', null, '+ New screen setup'); nu.addEventListener('click', async () => { const n = prompt('Name'); if (!n) return; const kind = confirm('OK = Desk, Cancel = Room Remote') ? 'Desk' : 'Room Remote'; await post('/api/desktops', { name: n, kind, tiles: [] }).catch((e) => alert(e.message)); await loadConsoles(); renderSetups(); });
  v.appendChild(nu);
  const imp = document.createElement('input'); imp.type = 'file'; imp.accept = '.json'; imp.addEventListener('change', async () => { const t = await imp.files[0].text(); try { await post('/api/desktops/import', JSON.parse(t)); } catch (e) { alert(e.message); } await loadConsoles(); renderSetups(); });
  const il = el('label', null, 'Import a screen setup file'); il.appendChild(imp); v.appendChild(il);
}

loadConsoles();
setInterval(() => { if (!cx.busy && document.activeElement?.tagName !== 'SELECT') loadConsoles(); }, 10000);
