// Nexus 5dfe58df follow-up (Jared, Kevin 12-10 — "it stays on through the
// Night also.. I want it to always go to sleep at the night time
// setting.. and actually turn on at end.."). Jared's verification plan:
// "add backlight state + schedule mode to the console check-in/telemetry,
// then prove from telemetry for one night ... No agent tests on his live
// console beyond the normal OTA." This is that telemetry — a background
// sample of every paired device's /sleep-config, independent of whether
// anyone has the config page open, so the night the firmware fix ships
// can be verified cold from a log file instead of by touching Kevin's
// console.
//
// devices.mjs's listDevices()/deviceStatus() already does the per-device
// GET /sleep-config with the right token and a short timeout — this just
// samples that on an interval and appends one JSON line per device per
// sample to SLEEP_HISTORY_PATH, flagging the samples where backlightOff
// or mode actually changed so a night's worth of transitions can be
// picked out without scanning every line.
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR } from './paths.mjs';
import { listDevices } from './devices.mjs';
import { log } from './logger.mjs';

export const SLEEP_HISTORY_PATH = path.join(HOME_DIR, 'sleep-history.jsonl');
// 5 min: fine enough to place a night-start/night-end edge within a few
// minutes without writing more than ~300 lines/device/day.
const DEFAULT_POLL_MS = 5 * 60 * 1000;

let timer = null;
const lastByDevice = new Map();

export function pollIntervalMs() {
  return Number(process.env.BADGE_SLEEP_TELEMETRY_POLL_MS) || DEFAULT_POLL_MS;
}

/** Pure: device status (from listDevices()) -> the record this module logs. */
export function toRecord(ts, device) {
  const sleep = device.liveSleepConfig;
  return {
    ts,
    deviceId: device.id,
    deviceName: device.name,
    reachable: sleep !== null,
    mode: sleep?.mode ?? null,
    idleTimeoutMin: sleep?.idleTimeoutMin ?? null,
    nightEnabled: sleep?.nightEnabled ?? null,
    nightStartHour: sleep?.nightStartHour ?? null,
    nightEndHour: sleep?.nightEndHour ?? null,
    asleep: sleep?.asleep ?? null,
    backlightOff: sleep?.backlightOff ?? null,
  };
}

/** Pure: does `record` mark a transition worth flagging, given `prev`? */
export function isTransition(prev, record) {
  if (!prev) return true; // first sample for this device is always worth flagging
  return prev.backlightOff !== record.backlightOff || prev.mode !== record.mode || prev.reachable !== record.reachable;
}

async function sampleOnce(runtime) {
  let devices;
  try {
    devices = await listDevices(runtime);
  } catch (e) {
    log.error(`sleep-telemetry: listDevices() failed: ${e.message}`);
    return;
  }
  const ts = new Date().toISOString();
  for (const device of devices) {
    const record = toRecord(ts, device);
    const transition = isTransition(lastByDevice.get(device.id), record);
    lastByDevice.set(device.id, record);
    try {
      fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
      fs.appendFileSync(SLEEP_HISTORY_PATH, JSON.stringify({ ...record, transition }) + '\n', { mode: 0o600 });
    } catch (e) {
      // Best-effort, same reasoning as logger.mjs: a write failure here
      // must never take down the poll loop it's meant to explain.
      log.error(`sleep-telemetry: could not write ${SLEEP_HISTORY_PATH}: ${e.message}`);
    }
    if (transition) {
      log.info(`sleep-telemetry: ${device.id} backlightOff=${record.backlightOff} mode=${record.mode}` +
        (record.reachable ? '' : ' (unreachable)'));
    }
  }
}

export function start(runtime) {
  if (timer) return;
  const tick = () => { sampleOnce(runtime).catch(() => {}); };
  tick(); // first sample immediately, don't wait a full interval after every restart
  timer = setInterval(tick, pollIntervalMs());
  if (timer.unref) timer.unref(); // never keeps the process alive on its own
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  lastByDevice.clear();
}
