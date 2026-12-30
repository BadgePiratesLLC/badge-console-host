// Software update per console (Nexus 799184b1 item 6). One console at a time, each with its own
// token, never "all of them" in one call, always with an explicit yes. Reads work for any console
// (Kevin's own is read only); an install goes through the same guards as a desktop send.
import { loadConfig } from './config-store.mjs';
import { getDeviceToken } from './badge-client.mjs';
import { assertWritable } from './desktops.mjs';
import { getConsoleOtaStatus, checkConsoleOta, updateConsoleOta, getConsoleInfo } from './desktop-client.mjs';

let installing = null; // device id currently updating: only one at a time, app wide

function find(deviceId) {
  const device = loadConfig().devices?.[deviceId];
  if (!device) throw new Error(`No such device: "${deviceId}".`);
  return device;
}
async function tokenFor(device) {
  const t = await getDeviceToken(device.id);
  if (!t) throw new Error('This console has not been paired.');
  return t;
}

export async function consoleOtaStatus(deviceId) {
  const d = find(deviceId);
  const s = await getConsoleOtaStatus(d.host, d.port, await tokenFor(d));
  return { currentVersion: s.currentVersion ?? null, availableVersion: s.availableVersion ?? null, checking: !!s.checking, installing: installing === deviceId };
}

export async function consoleOtaCheck(deviceId) {
  const d = find(deviceId);
  await checkConsoleOta(d.host, d.port, await tokenFor(d));
  return { ok: true };
}

export async function consoleOtaUpdate(deviceId, { confirm, verifyTimeoutMs = 180000, pollMs = 3000 } = {}) {
  if (confirm !== true) throw new Error('Updating the console software needs an explicit yes.');
  const d = find(deviceId);
  const token = await tokenFor(d);
  const info = await getConsoleInfo(d.host, d.port, token).catch(() => null);
  assertWritable(loadConfig(), { ...d, mac: info?.mac || d.mac }, info);
  if (installing) throw new Error(`Another console (${installing}) is updating right now. One at a time.`);
  installing = deviceId;
  try {
    const before = await getConsoleOtaStatus(d.host, d.port, token);
    const expected = before.availableVersion;
    if (!expected) throw new Error('No update is waiting for this console. Check for updates first.');
    try { await updateConsoleOta(d.host, d.port, token, 45000); } catch (e) {
      if (e.status) throw e; // the console answered with a refusal: that is a real failure
      // dropped connection: normal during a restart, NOT proof it worked. Verify below.
    }
    const until = Date.now() + verifyTimeoutMs;
    while (Date.now() < until) {
      const now = await getConsoleOtaStatus(d.host, d.port, token, { timeoutMs: 2500 }).catch(() => null);
      if (now && now.currentVersion === expected) return { ok: true, verified: true, previousVersion: before.currentVersion ?? null, currentVersion: now.currentVersion };
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(`${d.name} did not come back on ${expected}. It may still be on ${before.currentVersion ?? 'the old version'}.`);
  } finally {
    installing = null;
  }
}
