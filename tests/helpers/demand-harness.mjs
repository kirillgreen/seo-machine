// Shared harness for the demand.mjs subcommand tests: temp workspaces, file
// snapshots, the CLI runner and the fetch/sleep seams that rebuild a virtual
// clock from the waits. No network of its own.

import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEMAND_SCRIPT = path.join(REPO, 'scripts', 'demand.mjs');

// The module is imported lazily so a missing export fails one test, not the file.
export const demandModule = () => import(pathToFileURL(DEMAND_SCRIPT).href);

export async function tempDir(t, prefix) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export const wsDir = (home, site) => path.join(home, 'seo-machine', site);

// A workspace under a fresh home: config.json, research/keywords.csv, spend.json
// and any extra `files` ({ relative path: text }) when given.
export async function workspace(t, site, { config, keywords, spend, files = {} } = {}) {
  const home = await tempDir(t, 'seo-demand-');
  const ws = wsDir(home, site);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  if (config !== undefined) await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (keywords !== undefined) await writeFile(path.join(ws, 'research', 'keywords.csv'), keywords);
  if (spend !== undefined) await writeFile(path.join(ws, 'spend.json'), JSON.stringify(spend, null, 2));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await writeFile(path.join(ws, rel), text);
  }
  return home;
}

// Every file under a directory → { relativePath: content }.
export async function snapshot(dir) {
  const out = {};
  const walk = async (d) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out[path.relative(dir, full)] = await readFile(full, 'utf8');
    }
  };
  await walk(dir);
  return out;
}

export async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

export const readText = async (file) => ((await exists(file)) ? readFile(file, 'utf8') : '');
export const logEntries = (text) => text.split('\n').filter((l) => l.startsWith('- '));

// fetch + sleep seams that log into one event list; `realFetch` is the
// un-trapped fetch the test file saved before installing its trap.
export function seams(realFetch) {
  const events = [];
  const urls = [];
  return {
    events,
    urls,
    fetch: async (url, init) => {
      urls.push(String(url));
      events.push({ kind: 'request' });
      return realFetch(url, init);
    },
    sleep: async (ms) => {
      events.push({ kind: 'sleep', ms });
    },
  };
}

// Request times on the virtual clock made of the sleeps.
export function requestTimes(events) {
  let clock = 0;
  const times = [];
  for (const e of events) {
    if (e.kind === 'sleep') clock += e.ms;
    else times.push(clock);
  }
  return times;
}

export function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [DEMAND_SCRIPT, ...args], { env, cwd: REPO, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

// A child-process env with HOME at a fresh temp dir and no demand credentials
// or workspace override inherited from the caller's shell.
export async function cliEnv(t, extra = {}) {
  const home = await tempDir(t, 'seo-demand-cli-');
  const env = { ...process.env, HOME: home };
  for (const name of ['SEO_MACHINE_WORKSPACE', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'BUKVARIX_API_KEY']) delete env[name];
  Object.assign(env, extra);
  return { home, env };
}
