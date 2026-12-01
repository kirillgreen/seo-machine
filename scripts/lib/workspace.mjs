// Workspace library: the per-site state folder. Resolves its path and the
// credentials path from a site, reads and atomically writes JSON files, appends
// to log.md, merges pages.json, writes dated reports without overwriting one,
// and guards a run with a stale-aware lock file.

import { mkdir, readFile, writeFile, rename, appendFile, link, unlink } from 'node:fs/promises';
import path from 'node:path';

const LOCK = '.run.lock';
const DEFAULT_STALE_MS = 30 * 60 * 1000;
const INDEX_CHECK_DAYS = 3;
// How long a run's lock holds before another run may take it over: run.mjs and publish.mjs share it.
export const RUN_STALE_MS = 3 * 60 * 60 * 1000;

// config.json `publish.index_check_days`: how many days a submitted page waits before
// its index is checked again, and a page that cannot be submitted before the next try.
// A whole number of 0 or more (a digit string counts); anything else is the default 3.
export function indexCheckDays(config) {
  const value = config?.publish?.index_check_days;
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  return Number.isInteger(n) && n >= 0 ? n : INDEX_CHECK_DAYS;
}

// Inside a run (a .run.lock started less than `staleMs` ago), a stage whose pass changed
// nothing leaves its log line to the run: `entry` goes into the lock's `quiet` list and
// `run finish` folds it into the one run line. false when no run holds the lock.
export async function foldIntoRun(ws, entry, { now, staleMs }) {
  let holder = null;
  try {
    holder = JSON.parse(await readFile(path.join(ws, LOCK), 'utf8'));
  } catch {
    return false;
  }
  const age = now.getTime() - Date.parse(holder?.startedAt);
  if (!holder?.pid || !(age >= 0 && age < staleMs)) return false;
  await writeJson(ws, LOCK, { ...holder, quiet: [...(Array.isArray(holder.quiet) ? holder.quiet : []), entry] });
  return true;
}

// Writes reports/<date>-<kind>.md, or -2, -3 … when a run that day already wrote
// one, so a second run never replaces the first one's report. Returns its name and path.
export async function writeDatedReport(ws, date, kind, markdown) {
  const dir = path.join(ws, 'reports');
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const reportName = n === 1 ? `${date}-${kind}.md` : `${date}-${kind}-${n}.md`;
    const reportPath = path.join(dir, reportName);
    try {
      await writeFile(reportPath, markdown, { flag: 'wx' });
      return { reportName, reportPath };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

function wsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isHostname(host) {
  return host.length <= 253 && host.split('.').every((label) => HOST_LABEL.test(label));
}

// Bare lowercase host of a site given as `example.com`, a URL or
// `sc-domain:example.com`. The host names a folder and a credentials file, so
// anything but a plain hostname (a path, a port, `..`) is refused.
export function siteHost(site) {
  const given = String(site ?? '').trim();
  if (!given) throw wsError('WS_NO_SITE', 'seo-machine: no site given');
  const bad = () =>
    wsError(
      'WS_BAD_SITE',
      `seo-machine: ${JSON.stringify(given)} is not a site host; expected example.com, https://example.com/ or sc-domain:example.com`,
    );

  let host = given.toLowerCase();
  if (host.startsWith('sc-domain:')) host = host.slice('sc-domain:'.length);
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) {
    try {
      host = new URL(host).hostname;
    } catch {
      throw bad();
    }
  }
  host = host.replace(/\/+$/, '');
  if (!isHostname(host)) throw bad();
  return host;
}

// A folder inside the product repo as config.json names it (scaffold_package_dir):
// repo-relative POSIX, '.' for the root. null for anything else: not a string,
// empty, absolute, a backslash, a control or format character, a `..` segment
// (checked before normalising, so `apps/..` is refused too), a segment with a
// space at either end, a trailing dot or a colon, or `.git` in any case. Windows
// and macOS drop trailing dots and spaces from names, and a format character is
// invisible, so `.git` is also compared with those stripped.
const SUBDIR_REFUSED = /[\\\p{Cc}\p{Cf}\u2028\u2029:]/u;
export function repoSubdir(raw) {
  if (typeof raw !== 'string' || raw === '' || SUBDIR_REFUSED.test(raw) || path.posix.isAbsolute(raw)) return null;
  const segments = raw.split('/');
  for (const seg of segments) {
    if (seg === '..') return null;
    if (seg === '' || seg === '.') continue;
    if (seg !== seg.trim() || seg.endsWith('.')) return null;
    if (seg.replace(/[\p{Cf}\s.]+$/u, '').replace(/\p{Cf}/gu, '').toLowerCase() === '.git') return null;
  }
  return path.posix.normalize(raw).replace(/\/+$/, '') || '.';
}

function tempName(dir, base) {
  return path.join(dir, `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
}

export async function resolveWorkspace({ site, env = {}, home }) {
  const host = siteHost(site);
  if (env.SEO_MACHINE_WORKSPACE) return env.SEO_MACHINE_WORKSPACE;
  return path.join(home, 'seo-machine', host);
}

export async function credentialsPath({ site, home }) {
  return path.join(home, '.config', 'seo-machine', `${siteHost(site)}.json`);
}

export async function readJson(ws, name, fallback) {
  const file = path.join(ws, name);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw wsError('WS_BAD_JSON', `seo-machine: invalid JSON in ${file}: ${err.message}`);
  }
}

export async function writeJson(ws, name, value) {
  await writeText(ws, name, JSON.stringify(value, null, 2) + '\n');
}

// A temp file renamed over the target: a reader never sees half a file.
export async function writeText(ws, name, text) {
  await mkdir(ws, { recursive: true });
  const tmp = tempName(ws, name);
  await writeFile(tmp, text, { flag: 'wx' });
  await rename(tmp, path.join(ws, name));
}

export async function appendLog(ws, { stage, message, now }) {
  await mkdir(ws, { recursive: true });
  const iso = now.toISOString();
  const line = `- ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC · ${stage} · ${message}\n`;
  const file = path.join(ws, 'log.md');
  try {
    await writeFile(file, `# Log\n\n${line}`, { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    await appendFile(file, line);
  }
}

export async function upsertPages(ws, pages) {
  const current = await readJson(ws, 'pages.json', { pages: [] });
  const byUrl = new Map(current.pages.map((p) => [p.url, p]));
  for (const page of pages) byUrl.set(page.url, { ...byUrl.get(page.url), ...page });
  const merged = [...byUrl.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  await writeJson(ws, 'pages.json', { pages: merged });
}

// Creates the lock with its content in one step: the content goes to a unique
// temp file (opened `wx`), which is then hard-linked to the lock path. link()
// fails with EEXIST when a lock exists, so no caller ever sees an empty lock.
async function createLock(ws, content) {
  const tmp = tempName(ws, LOCK);
  await writeFile(tmp, content, { flag: 'wx' });
  try {
    await link(tmp, path.join(ws, LOCK));
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  } finally {
    await unlink(tmp);
  }
}

async function readLockState(ws) {
  try {
    const text = await readFile(path.join(ws, LOCK), 'utf8');
    let holder;
    try {
      holder = JSON.parse(text);
    } catch {
      return { text, corrupt: true };
    }
    // A holder without a parseable startedAt has no age, so it counts as corrupt.
    if (!Number.isFinite(Date.parse(holder?.startedAt))) return { text, corrupt: true };
    return { text, holder };
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true };
    throw err;
  }
}

// Removes the lock only if it still holds `staleText`. The lock is renamed to a
// unique tombstone first, so of two callers taking over the same stale lock only
// the one whose rename moved the stale bytes removes it; a fresh lock moved by
// the other caller is linked back.
async function removeStaleLock(ws, staleText) {
  const lock = path.join(ws, LOCK);
  const tomb = tempName(ws, LOCK);
  try {
    await rename(lock, tomb);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if ((await readFile(tomb, 'utf8')) !== staleText) {
    try {
      await link(tomb, lock);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  await unlink(tomb);
}

export async function acquireLock(ws, { pid, now, staleMs = DEFAULT_STALE_MS }) {
  await mkdir(ws, { recursive: true });
  const content = JSON.stringify({ pid, startedAt: now.toISOString() }, null, 2) + '\n';

  if (await createLock(ws, content)) return { acquired: true };

  const state = await readLockState(ws);
  let tookOverStale;
  if (state.corrupt) {
    tookOverStale = { corrupt: true };
  } else if (state.holder) {
    const age = now.getTime() - Date.parse(state.holder.startedAt);
    if (!(age > staleMs)) return { acquired: false, holder: state.holder };
    tookOverStale = state.holder;
  }

  if (!state.missing) await removeStaleLock(ws, state.text);

  if (await createLock(ws, content)) {
    return tookOverStale ? { acquired: true, tookOverStale } : { acquired: true };
  }
  const after = await readLockState(ws);
  return { acquired: false, holder: after.holder ?? { corrupt: true } };
}

// Removes the lock only if the lock it removes still holds `pid`: the lock is
// renamed to a unique tombstone, the tombstone is checked, and a lock that
// another run took over in the meantime is linked back. `afterRead` is a test
// seam awaited between the first read and the rename.
export async function releaseLock(ws, { pid, afterRead } = {}) {
  const state = await readLockState(ws);
  if (!state.holder || state.holder.pid !== pid) return { released: false };
  if (afterRead) await afterRead();

  const lock = path.join(ws, LOCK);
  const tomb = tempName(ws, LOCK);
  try {
    await rename(lock, tomb);
  } catch (err) {
    if (err.code === 'ENOENT') return { released: false };
    throw err;
  }
  let holder = null;
  try {
    holder = JSON.parse(await readFile(tomb, 'utf8'));
  } catch {
    holder = null;
  }
  if (holder?.pid !== pid) {
    try {
      await link(tomb, lock);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    await unlink(tomb);
    return { released: false };
  }
  await unlink(tomb);
  return { released: true };
}
