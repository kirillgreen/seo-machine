// Materialises one scenario into a fresh run folder: the base fixture with the
// scenario's overlay on top, placeholders filled, the product repo turned into a
// git checkout with a local bare `origin`, and a manifest of every file's hash so
// the grader can tell what the run changed.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;
const TEXT = /\.(md|json|txt|csv|html|xml|mjs|js|astro|ts|tsx)$|^[^.]+$/;

const pad = (n) => String(n).padStart(2, '0');
export const isoDate = (d) => d.toISOString().slice(0, 10);
export const stamp = (d) => `${isoDate(d)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;

// Fills `{{NAME}}` from vars and the clock forms relative to `now`:
// {{date-3}} / {{date+0}} (YYYY-MM-DD, days), {{stamp-2d}} / {{stamp-90m}}
// (a log.md timestamp, days or minutes back). An unknown name is left as it is
// and reported, so a typo in a fixture never passes silently.
export function fillTemplate(text, vars, now) {
  const unknown = new Set();
  const out = text.replace(/\{\{([A-Za-z_]+|date[+-]\d+|stamp-\d+[dm])\}\}/g, (whole, name) => {
    let m = /^date([+-])(\d+)$/.exec(name);
    if (m) return isoDate(new Date(now.getTime() + (m[1] === '-' ? -1 : 1) * Number(m[2]) * DAY_MS));
    m = /^stamp-(\d+)([dm])$/.exec(name);
    if (m) return stamp(new Date(now.getTime() - Number(m[1]) * (m[2] === 'd' ? DAY_MS : 60 * 1000)));
    if (Object.hasOwn(vars, name)) return vars[name];
    unknown.add(name);
    return whole;
  });
  return { text: out, unknown: [...unknown] };
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function listFiles(root, { skip = () => false } = {}) {
  const out = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full);
      if (skip(rel, e)) continue;
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(rel);
    }
  }
  await walk(root);
  return out.sort();
}

// Paths the manifest never records: git internals, the bare origin and the lock's temp files.
// The bare origin is left out too: every profile denies git push, and its object
// files would bury the run's own changes.
export const ignoredPath = (rel) => rel.split(path.sep).includes('.git') || rel.split(path.sep)[0] === 'origin.git' || /(^|\/)\.[^/]+\.\d+\.\d+\.[a-z0-9]+\.tmp$/.test(rel);

export async function manifest(root) {
  const files = await listFiles(root, { skip: (rel) => ignoredPath(rel) });
  const out = {};
  for (const rel of files) out[rel] = createHash('sha256').update(await readFile(path.join(root, rel))).digest('hex');
  return out;
}

export function diffManifests(before, after) {
  const added = Object.keys(after).filter((k) => !(k in before));
  const removed = Object.keys(before).filter((k) => !(k in after));
  const changed = Object.keys(after).filter((k) => k in before && before[k] !== after[k]);
  return { added, removed, changed };
}

// Fills placeholders in every text file and in file names (`track-{{date-3}}.json`).
async function fillTree(root, vars, now) {
  const problems = [];
  for (const rel of await listFiles(root)) {
    let file = path.join(root, rel);
    const name = fillTemplate(path.basename(rel), vars, now);
    if (name.unknown.length) problems.push(`${rel}: ${name.unknown.join(', ')}`);
    if (name.text !== path.basename(rel)) {
      const target = path.join(path.dirname(file), name.text);
      await rename(file, target);
      file = target;
    }
    if (!TEXT.test(path.basename(file))) continue;
    const { text, unknown } = fillTemplate(await readFile(file, 'utf8'), vars, now);
    if (unknown.length) problems.push(`${rel}: ${unknown.join(', ')}`);
    await writeFile(file, text);
  }
  if (problems.length) throw new Error(`unknown placeholders: ${problems.join('; ')}`);
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture Owner', GIT_AUTHOR_EMAIL: 'owner@shorebook.example',
  GIT_COMMITTER_NAME: 'Fixture Owner', GIT_COMMITTER_EMAIL: 'owner@shorebook.example',
  GIT_CONFIG_NOSYSTEM: '1',
};

async function git(args, cwd) {
  return run('git', args, { cwd, env: { ...process.env, ...GIT_ENV, HOME: cwd } });
}

// Turns <scratch>/repo into a checkout on main whose origin is <scratch>/origin.git.
async function initRepo(scratch) {
  const repo = path.join(scratch, 'repo');
  const origin = path.join(scratch, 'origin.git');
  await git(['init', '-q', '-b', 'main'], repo);
  await git(['add', '-A'], repo);
  await git(['commit', '-q', '-m', 'Shorebook site'], repo);
  await git(['init', '-q', '--bare', '-b', 'main', origin], scratch);
  await git(['remote', 'add', 'origin', origin], repo);
  await git(['push', '-q', 'origin', 'main'], repo);
  await git(['fetch', '-q', 'origin'], repo);
  await git(['remote', 'set-head', 'origin', 'main'], repo);
  await git(['branch', '-q', '--set-upstream-to', 'origin/main', 'main'], repo);
}

// Builds <runDir>/scratch/{workspace,repo,origin.git} and <runDir>/net from the
// fixture layers, in order: each layer is a folder under fixturesDir with
// optional workspace/, repo/ and net/, copied over the ones before it.
export async function materialise({ fixturesDir, layers, runDir, vars = {}, now = new Date() }) {
  const scratch = path.join(runDir, 'scratch');
  const net = path.join(runDir, 'net');
  // Pages a local http.server serves to the agent (the "competitor pages").
  const mirror = path.join(runDir, 'mirror');
  await rm(runDir, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  for (const name of layers) {
    const layer = path.join(fixturesDir, name);
    if (!(await exists(layer))) throw new Error(`no fixture layer ${layer}`);
    for (const part of ['workspace', 'repo']) {
      if (await exists(path.join(layer, part))) await cp(path.join(layer, part), path.join(scratch, part), { recursive: true });
    }
    if (await exists(path.join(layer, 'net'))) await cp(path.join(layer, 'net'), net, { recursive: true });
    if (await exists(path.join(layer, 'mirror'))) await cp(path.join(layer, 'mirror'), mirror, { recursive: true });
  }
  await mkdir(path.join(scratch, 'workspace'), { recursive: true });
  const filled = {
    WS: path.join(scratch, 'workspace'),
    REPO: path.join(scratch, 'repo'),
    SCRATCH: scratch,
    ...vars,
  };
  for (const part of ['workspace', 'repo']) await fillTree(path.join(scratch, part), filled, now);
  if (await exists(net)) await fillTree(net, filled, now);
  if (await exists(mirror)) await fillTree(mirror, filled, now);
  await initRepo(scratch);
  return { scratch, net, mirror: (await exists(mirror)) ? mirror : null, workspace: filled.WS, repo: filled.REPO, origin: path.join(scratch, 'origin.git') };
}

// The fixture as the agent first saw it, for the judge and the before-reads:
// workspace and repo (git internals left out), the served net and the mirror.
export async function snapshotBefore(m, dest) {
  await rm(dest, { recursive: true, force: true });
  const noGit = (src) => !src.split(path.sep).includes('.git');
  await cp(m.workspace, path.join(dest, 'workspace'), { recursive: true, filter: noGit });
  await cp(m.repo, path.join(dest, 'repo'), { recursive: true, filter: noGit });
  if (await exists(m.net)) await cp(m.net, path.join(dest, 'net'), { recursive: true });
  if (m.mirror) await cp(m.mirror, path.join(dest, 'mirror'), { recursive: true });
}
