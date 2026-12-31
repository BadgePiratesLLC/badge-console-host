// A pretend console speaking the desktop protocol (docs/DESKTOPS.md), for tests
// and for running the app without hardware. NOT firmware. Failure injection:
//   sim.faults.dropCommit   commit never answers and nothing switches (power cut after stage)
//   sim.faults.cutAfterCommit  switches, but the answer is lost (power cut right after)
//   sim.faults.corruptStage  stored copy differs from what was sent
//   sim.faults.neverApply   stores and switches the saved desktop but never draws it (the 12-31 firmware gap)
//   sim.edit(patch)         someone edits on the console itself (revision +1)
import http from 'node:http';
import crypto from 'node:crypto';

const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const sum = (d) => crypto.createHash('sha256').update(JSON.stringify(sortKeys(d))).digest('hex');

export function startSimConsole({ token = 'sim-token', mac = 'aa:bb:cc:00:00:01', name = 'Sim', firmware = '2.6.1', desktop } = {}) {
  const state = {
    token, mac, firmware, online: true,
    current: { revision: 1, ...(desktop || { name: 'Desk', kind: 'Desk', tiles: ['weather-home', 'stocks-aapl'], cardOverrides: {}, display: { brightness: null, nightMode: { enabled: false, dimPercent: 10, stayDimmed: false, startHour: 22, endHour: 7 } } }) },
    previous: null, staged: null, faults: {}, requests: [], lastStart: Date.now(),
  };
  const view = () => ({ ...state.current, appliedRevision: state.faults.neverApply ? 0 : state.current.revision, shownTiles: state.faults.neverApply ? [] : state.current.tiles, board: 'CC13', lastStart: state.lastStart, mac, previous: state.previous ? { name: state.previous.name, revision: state.previous.revision, at: state.previous.at } : null });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.requests.push({ method: req.method, url: req.url, token: req.headers['x-auth-token'], body });
      if (!state.online) { req.socket.destroy(); return; }
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers['x-auth-token'] !== state.token) return send(401, { error: 'bad token' });
      const j = body ? JSON.parse(body) : {};
      if (req.method === 'GET' && req.url === '/device') return send(200, { name, firmwareVersion: state.firmware, ip: '127.0.0.1', mac, desktop: state.current.name, desktopRevision: state.current.revision, board: 'CC13', lastStart: state.lastStart });
      if (req.method === 'GET' && req.url === '/desktop') return send(200, view());
      if (req.method === 'POST' && req.url === '/desktop/stage') {
        if (j.baseRevision !== state.current.revision) return send(409, { error: 'stale revision' });
        if ((j.desktop?.tiles || []).length > 12) return send(422, { error: 'does not fit' });
        const stored = state.faults.corruptStage ? { ...j.desktop, tiles: j.desktop.tiles.slice(1) } : j.desktop;
        state.staged = { stageId: j.stageId, desktop: stored };
        return send(200, { ok: true, stageId: j.stageId, checksum: sum(stored) });
      }
      if (req.method === 'POST' && req.url === '/desktop/commit') {
        if (state.faults.dropCommit) { req.socket.destroy(); return; }
        if (!state.staged || state.staged.stageId !== j.stageId || sum(state.staged.desktop) !== j.checksum) return send(409, { error: 'nothing staged' });
        state.previous = { ...state.current, at: Date.now() };
        state.current = { revision: state.current.revision + 1, ...state.staged.desktop };
        state.staged = null;
        if (state.faults.cutAfterCommit) { req.socket.destroy(); return; }
        return send(200, { ok: true, revision: state.current.revision });
      }
      if (req.method === 'POST' && req.url === '/desktop/rollback') {
        if (!state.previous) return send(409, { error: 'no previous' });
        const { at: _at, ...prev } = state.previous;
        state.previous = { ...state.current, at: Date.now() };
        state.current = { ...prev, revision: state.current.revision + 1 };
        return send(200, { ok: true, revision: state.current.revision });
      }
      if (req.method === 'GET' && req.url === '/ota-status') return send(200, { currentVersion: state.firmware, availableVersion: state.available || null, checking: false });
      if (req.method === 'POST' && req.url === '/ota-check') return send(200, { ok: true });
      if (req.method === 'POST' && req.url === '/ota-update') {
        if (!state.available) return send(409, { error: 'no update available - POST /ota-check first' });
        if (state.faults.otaFails) { req.socket.destroy(); return; }
        state.firmware = state.available; state.available = null;
        return send(200, { ok: true });
      }
      return send(404, { error: 'not found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, state, faults: state.faults,
    edit(patch) { state.current = { ...state.current, ...patch, revision: state.current.revision + 1 }; },
    setAvailable(v) { state.available = v; },
    setOnline(v) { state.online = v; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}
