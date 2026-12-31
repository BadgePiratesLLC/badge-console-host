// Console side of the desktop protocol (docs/DESKTOPS.md). Every call uses
// the console's OWN token; no fallback to another console's token.
async function call(host, port, method, pathname, token, body, timeoutMs = 5000) {
  if (!token) throw Object.assign(new Error('No token for this console.'), { code: 'no-token' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${host}:${port || 80}${pathname}`, {
      method,
      headers: { 'X-Auth-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    if (!res.ok) {
      const e = new Error(json?.error || `Console answered HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    return json || {};
  } catch (e) {
    if (e.status) throw e;
    const err = new Error(`Console unreachable: ${e.message}`);
    err.unreachable = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export const getConsoleDesktop = (h, p, token, o) => call(h, p, 'GET', '/desktop', token, null, o?.timeoutMs);
export const stageConsoleDesktop = (h, p, token, body) => call(h, p, 'POST', '/desktop/stage', token, body);
export const commitConsoleDesktop = (h, p, token, body) => call(h, p, 'POST', '/desktop/commit', token, body);
export const rollbackConsoleDesktop = (h, p, token) => call(h, p, 'POST', '/desktop/rollback', token, {});
export const getConsoleInfo = (h, p, token, o) => call(h, p, 'GET', '/device', token, null, o?.timeoutMs);
export const getConsoleOtaStatus = (h, p, token, o) => call(h, p, 'GET', '/ota-status', token, null, o?.timeoutMs);
export const checkConsoleOta = (h, p, token) => call(h, p, 'POST', '/ota-check', token, {});
export const updateConsoleOta = (h, p, token, timeoutMs) => call(h, p, 'POST', '/ota-update', token, {}, timeoutMs);
