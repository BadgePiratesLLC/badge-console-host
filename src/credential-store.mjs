// Credential storage: OS keychain where available, otherwise a 0600 file.
// Never the config page's own storage (config.json holds no secret values,
// only account-name references — see config-store.mjs).
//
// Design constraint from the ticket: no npm dependency for this (native
// keychain bindings like keytar complicate single-binary packaging and add
// an audit surface on a security-sensitive path). Every backend below
// shells out to something the OS already ships.
//
// Known trade-off, documented rather than hidden: on macOS and Linux the
// secret value is passed as a CLI argument to the backend tool, which is
// briefly visible to other local users via `ps`. This mirrors how `security`
// and `secret-tool` are used in most shell tooling; a buyer who needs a
// stronger guarantee should use the file backend's permissions (0600,
// owner-only) as the honest baseline instead.
//
// Every OS-tool invocation below has a hard timeout (BACKEND_TIMEOUT_MS).
// Found the hard way, not guessed: on a real (non-sandboxed) macOS CI
// runner, `security add-generic-password` hung indefinitely instead of
// erroring — it was waiting on a keychain-access confirmation dialog that
// can never appear in a headless session. Without a timeout, that hang
// defeats the entire point of the catch-and-fall-back-to-file design
// below: the code never reaches the catch. See docs/DECISIONS.md.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SECRETS_DIR } from './paths.mjs';

const execFileAsync = promisify(execFile);
const BACKEND_TIMEOUT_MS = 8000;

// Nexus d05aa1d1: feed plugins poll on a schedule and re-read the same
// account's secret every time even though it essentially never changes
// between polls — that was 12.8k OS-keychain-tool spawns/day on one real
// box. Cache the decrypted value in memory after the first read; setSecret
// and deleteSecret below update the cache themselves (they're the only
// writers — the config page's own storage never touches secret values, see
// top of file), so a cached read can never outlive a credential change.
const cache = new Map();

// Nexus 3647aa92 (PR23): getSecret can be mid-flight (awaiting a slow
// backend tool spawn) when a concurrent setSecret/deleteSecret for the
// same key lands. Without this, the slower getSecret resolves afterwards
// and overwrites the cache with the stale value it started with,
// clobbering the newer write. Each key gets a version bump on every
// write; a getSecret in flight when that happens discards its own result
// instead of caching it.
const versions = new Map();

function bumpVersion(key) {
  versions.set(key, (versions.get(key) || 0) + 1);
}

function cacheKey(service, account) {
  return `${service}\u0000${account}`;
}

function fileSlug(service, account) {
  return `${service}__${account}`.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function secretFilePath(service, account) {
  return path.join(SECRETS_DIR, `${fileSlug(service, account)}.secret`);
}

async function fileSet(service, account, value) {
  fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  const p = secretFilePath(service, account);
  fs.writeFileSync(p, value, { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return { backend: 'file', warning: 'No OS keychain detected — stored in a 0600 file (owner-read-only).' };
}

async function fileGet(service, account) {
  const p = secretFilePath(service, account);
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

async function fileDelete(service, account) {
  const p = secretFilePath(service, account);
  try { fs.unlinkSync(p); } catch { /* already gone */ }
}

// --- macOS: Keychain via `security` (ships with every Mac) ---

async function macSet(service, account, value) {
  await execFileAsync('security', [
    'add-generic-password', '-a', account, '-s', service, '-w', value, '-U',
  ], { timeout: BACKEND_TIMEOUT_MS });
  return { backend: 'keychain' };
}

async function macGet(service, account) {
  try {
    const { stdout } = await execFileAsync('security', [
      'find-generic-password', '-a', account, '-s', service, '-w',
    ], { timeout: BACKEND_TIMEOUT_MS });
    return stdout.replace(/\n$/, '');
  } catch {
    return null;
  }
}

async function macDelete(service, account) {
  try {
    await execFileAsync('security', ['delete-generic-password', '-a', account, '-s', service], { timeout: BACKEND_TIMEOUT_MS });
  } catch { /* already gone */ }
}

// --- Linux: libsecret's `secret-tool`, when installed ---

let _secretToolAvailable;
async function hasSecretTool() {
  if (_secretToolAvailable !== undefined) return _secretToolAvailable;
  try {
    await execFileAsync('which', ['secret-tool'], { timeout: BACKEND_TIMEOUT_MS });
    _secretToolAvailable = true;
  } catch {
    _secretToolAvailable = false;
  }
  return _secretToolAvailable;
}

function execFileWithStdin(cmd, args, input, { timeout = BACKEND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout }, (err, stdout) => {
      if (err) reject(err); else resolve(stdout);
    });
    child.stdin.write(input);
    child.stdin.end();
  });
}

async function linuxSet(service, account, value) {
  await execFileWithStdin('secret-tool', [
    'store', '--label', `badge-console-host: ${service}/${account}`,
    'service', service, 'account', account,
  ], value);
  return { backend: 'keychain' };
}

async function linuxGet(service, account) {
  try {
    const { stdout } = await execFileAsync('secret-tool', ['lookup', 'service', service, 'account', account], { timeout: BACKEND_TIMEOUT_MS });
    return stdout.replace(/\n$/, '') || null;
  } catch {
    return null;
  }
}

async function linuxDelete(service, account) {
  try {
    await execFileAsync('secret-tool', ['clear', 'service', service, 'account', account], { timeout: BACKEND_TIMEOUT_MS });
  } catch { /* already gone */ }
}

// --- Windows: DPAPI (CurrentUser scope) via PowerShell, which ships with
// every supported Windows release. This is not literally Credential
// Manager (cmdkey has no programmatic read path for a stored password) but
// gives the same property that matters here: at rest, encrypted to this
// Windows user account, unreadable by copying the file to another machine
// or account.
//
// Nexus d05aa1d1: this used to write a fresh %TEMP%\bch-dpapi-*.ps1 and run
// `powershell -File <path>` on every call. On GAMINGCRAP that was ~12.8k
// spawns/day (the in-memory cache in getSecret/setSecret below is what
// actually kills that volume — see module-level `cache` — but the backend
// itself was also exactly the pattern Wazuh rules 92213/92029 exist to
// catch: drop a script in Temp, then run it from there). Replaced with
// `-EncodedCommand` (a base64 UTF-16LE blob on the command line — no file
// write, no "script executed from suspicious location" because there's no
// script *location*, it's not on disk at all) plus a static script body
// that never embeds the secret in script text: the secret crosses into/out
// of the child over stdin instead, written via a real pipe the same way
// linuxSet/linuxGet already do above (execFileWithStdin). The one case
// where this still needs text-safety is stdin of winSet's plaintext value
// — base64'd before writing so console input encoding can't mangle a
// non-ASCII secret and no quoting/escaping question ever comes up.
//
// Every script below starts with $ErrorActionPreference = "Stop" and an
// explicit `Import-Module Microsoft.PowerShell.Security -Force`. Found via
// a debug run with stdout/stderr captured on a real windows-latest CI
// runner: ConvertTo-SecureString/ConvertFrom-SecureString failed to
// autoload their module there ("CouldNotAutoloadMatchingModule"), and
// because a PowerShell cmdlet-not-found error is non-terminating by
// default, the script *kept running* with $secure/$enc left unset —
// Set-Content wrote an empty string, execFile saw exit code 0, and the
// empty value round-tripped cleanly with no exception anywhere to catch.
// Explicitly importing the module sidesteps whatever broke autoload on
// that runner; ErrorActionPreference=Stop is the actual fix for the class
// of bug — any other cmdlet failure now aborts the script (non-zero exit)
// instead of silently continuing, so setSecret/getSecret's existing
// catch-and-fall-back-to-file path actually engages instead of a failure
// being mistaken for a successful empty-string round trip.

function runPowerShellEncoded(script, stdinInput) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return execFileWithStdin('powershell', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
  ], stdinInput, { timeout: BACKEND_TIMEOUT_MS });
}

const WIN_SET_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Import-Module Microsoft.PowerShell.Security -Force',
  '$b64 = [Console]::In.ReadToEnd()',
  '$plain = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))',
  '$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force',
  'ConvertFrom-SecureString -SecureString $secure',
].join('\n');

async function winSet(service, account, value) {
  fs.mkdirSync(SECRETS_DIR, { recursive: true });
  const p = secretFilePath(service, account);
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  const enc = await runPowerShellEncoded(WIN_SET_SCRIPT, b64);
  fs.writeFileSync(p, enc.replace(/\r?\n$/, ''), { mode: 0o600 });
  return { backend: 'keychain' };
}

// ConvertFrom-SecureString's output is a hex string (ASCII-safe), so unlike
// winSet's plaintext there's no need to base64 it before it crosses stdin.
const WIN_GET_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Import-Module Microsoft.PowerShell.Security -Force',
  '$enc = [Console]::In.ReadToEnd()',
  '$secure = ConvertTo-SecureString -String $enc',
  '$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)',
  '[System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)',
].join('\n');

async function winGet(service, account) {
  const p = secretFilePath(service, account);
  let enc;
  try { enc = fs.readFileSync(p, 'utf8'); } catch { return null; }
  try {
    const stdout = await runPowerShellEncoded(WIN_GET_SCRIPT, enc);
    return stdout.replace(/\r?\n$/, '') || null;
  } catch {
    return null;
  }
}

async function winDelete(service, account) {
  return fileDelete(service, account);
}

function backendFor() {
  if (process.platform === 'darwin') return { set: macSet, get: macGet, del: macDelete, name: 'macOS Keychain' };
  if (process.platform === 'win32') return { set: winSet, get: winGet, del: winDelete, name: 'Windows DPAPI' };
  return null; // linux is checked lazily (secret-tool may or may not be installed)
}

/**
 * Store a secret. Returns { backend: 'keychain'|'file', warning? }.
 * Falls back to the file backend on any keychain-backend failure so a
 * transient keychain problem never silently drops the credential.
 */
export async function setSecret(service, account, value) {
  let result;
  if (process.platform === 'linux') {
    if (await hasSecretTool()) {
      try { result = await linuxSet(service, account, value); }
      catch (e) { result = { ...(await fileSet(service, account, value)), warning: `libsecret write failed (${e.message.slice(0, 120)}) — used file fallback.` }; }
    } else {
      result = await fileSet(service, account, value);
    }
  } else {
    const backend = backendFor();
    if (!backend) {
      result = await fileSet(service, account, value);
    } else {
      try {
        result = await backend.set(service, account, value);
      } catch (e) {
        result = { ...(await fileSet(service, account, value)), warning: `${backend.name} write failed (${e.message.slice(0, 120)}) — used file fallback.` };
      }
    }
  }
  // The write above succeeded one way or another (file fallback never
  // throws), so the cache can move straight to the new plaintext value
  // instead of forcing the next getSecret to re-spawn a backend tool just
  // to learn what this call already knows.
  const key = cacheKey(service, account);
  bumpVersion(key);
  cache.set(key, value);
  return result;
}

export async function getSecret(service, account) {
  const key = cacheKey(service, account);
  if (cache.has(key)) return cache.get(key);
  const versionBefore = versions.get(key) || 0;
  let value;
  if (process.platform === 'linux') {
    if (await hasSecretTool()) {
      value = await linuxGet(service, account);
      if (value === null) value = await fileGet(service, account);
    } else {
      value = await fileGet(service, account);
    }
  } else {
    const backend = backendFor();
    if (!backend) {
      value = await fileGet(service, account);
    } else {
      value = await backend.get(service, account);
      if (value === null) value = await fileGet(service, account); // covers secrets written before a keychain became available
    }
  }
  // A concurrent setSecret/deleteSecret landed while this get was still
  // awaiting the backend tool — its write already holds the cache for
  // this key, which is newer than the value this call started reading.
  // Don't clobber it (see `versions` comment above).
  if ((versions.get(key) || 0) !== versionBefore) return cache.get(key);
  // Never cache a miss: the backend tools above swallow a transient
  // failure (timeout, denied dialog) into the same `null` as a genuine
  // "not found", so caching null would make a transient failure
  // permanent until process restart. Only a real value is worth caching.
  if (value !== null) cache.set(key, value);
  return value;
}

export async function deleteSecret(service, account) {
  if (process.platform === 'linux' && await hasSecretTool()) {
    await linuxDelete(service, account);
  } else {
    const backend = backendFor();
    if (backend) await backend.del(service, account);
  }
  await fileDelete(service, account);
  const key = cacheKey(service, account);
  bumpVersion(key);
  cache.delete(key);
}

export async function hasSecret(service, account) {
  return (await getSecret(service, account)) !== null;
}
