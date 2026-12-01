// Every script refuses a flag it does not know: exit 2, the usage line on stderr, and
// nothing done. Found when `improve.mjs --list` ran a normal run and wrote a log line.
// Each CLI runs as a child process with a temp HOME holding a workspace for a `.invalid`
// site (no request can reach a real host) and an empty PATH (no git, gh or gcloud); the
// test compares the workspace's files before and after.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseFlags } from '../scripts/lib/args.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'cli-args.invalid';
const CONFIG = {
  origin: `https://${HOST}`,
  ui_locale: 'en',
  page_locales: [{ locale: 'en', market: { hl: 'en', gl: 'us' } }],
  brand_terms: ['Example'],
  caps: { pages_per_week: 1 },
  demand: { provider: 'free' },
  research: { autocomplete: false },
};
const LOG = '# Log\n\n- 2026-11-01 09:00 UTC · strategy · кластеров 1 · да 1\n';

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-cli-args-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = path.join(home, 'seo-machine', HOST);
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(CONFIG, null, 2));
  await writeFile(path.join(ws, 'log.md'), LOG);
  await writeFile(path.join(ws, 'seeds.txt'), 'example\n');
  await mkdir(path.join(home, 'empty-bin'));
  await mkdir(path.join(home, 'repo'));
  return { home, ws };
}

async function snapshot(dir) {
  const out = {};
  const walk = async (rel) => {
    for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(child);
      else out[child] = await readFile(path.join(dir, child), 'utf8');
    }
  };
  await walk('');
  return out;
}

function runCli(script, args, home) {
  const env = { ...process.env, HOME: home, PATH: path.join(home, 'empty-bin') };
  delete env.SEO_MACHINE_WORKSPACE;
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(REPO, 'scripts', script), ...args], { env, cwd: home, timeout: 30_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

// The script, then arguments that are valid apart from the one unknown flag.
const CASES = [
  ['audit.mjs', ['--site', HOST, '--bogus']],
  ['demand.mjs', ['volumes', '--site', HOST, '--bogus']],
  ['detect.mjs', ['--site', HOST, '--repo', '<home>/repo', '--bogus']],
  ['gsc-auth.mjs', ['--site', HOST, '--bogus']],
  ['improve.mjs', ['--site', HOST, '--list']],
  ['log.mjs', ['--site', HOST, 'strategy', 'one line', '--bogus']],
  ['paste.mjs', ['--site', HOST, '--file', 'drafts/a-page.md', '--bogus']],
  ['publish.mjs', ['--site', HOST, '--bogus']],
  ['research.mjs', ['collect', '--site', HOST, '--bogus']],
  ['run.mjs', ['start', '--site', HOST, '--bogus']],
  ['strategy.mjs', ['check', '--site', HOST, '--bogus']],
  ['track.mjs', ['--site', HOST, '--bogus']],
  ['pr.mjs', ['start', '--site', HOST, '--page', 'a-page', '--bogus']],
  ['validate-page.mjs', ['--site', HOST, '--file', 'content/blog/a.md', '--bogus']],
];

test('the case list covers every script in scripts/', async () => {
  const scripts = (await readdir(path.join(REPO, 'scripts'))).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(CASES.map(([s]) => s).sort(), scripts);
});

for (const [script, args] of CASES) {
  test(`${script} with an unknown flag exits 2 with its usage line and touches nothing`, async (t) => {
    const { home, ws } = await tempHome(t);
    const before = await snapshot(ws);
    const { code, stdout, stderr } = await runCli(script, args.map((a) => a.replace('<home>', home)), home);
    assert.equal(code, 2, `exit ${code}\n${stderr}`);
    assert.match(stderr, /^usage: node scripts\//, stderr);
    assert.equal(/[A-Z]+_[A-Z_]+:/.test(stderr), false, `an error code instead of the usage line: ${stderr}`);
    assert.equal(stdout, '');
    assert.deepEqual(await snapshot(ws), before, 'the workspace changed');
  });
}

test('parseFlags reads values, lists and booleans, and names the first token it does not know', () => {
  const spec = { values: { '--site': 'site', '--limit': 'limit' }, lists: { '--url': 'urls' }, booleans: { '--yes': 'yes' } };
  assert.deepEqual(parseFlags(['--site', 'a.com', '--url', 'x', '--yes', '--url', 'y'], spec),
    { args: { site: 'a.com', urls: ['x', 'y'], yes: true } });
  assert.deepEqual(parseFlags(['--site', 'a.com', '--list', '--yes'], spec), { args: { site: 'a.com' }, unknown: '--list' });
  assert.deepEqual(parseFlags(['--site', 'a.com', 'stray'], spec), { args: { site: 'a.com' }, unknown: 'stray' });
  assert.deepEqual(parseFlags(['--site'], spec), { args: {}, unknown: '--site' }, 'a value flag with no value is unknown');
  assert.deepEqual(parseFlags([], spec), { args: {} });
});

// ─── Stranger runs: --site takes a host or a URL in every script ───

test('parseFlags reads --site as the site\'s host, whether given as a host or a URL; a value that is no site stays as given', () => {
  const spec = { values: { '--site': 'site' } };
  assert.deepEqual(parseFlags(['--site', 'https://Shelf.invalid/blog/'], spec), { args: { site: 'shelf.invalid' } });
  assert.deepEqual(parseFlags(['--site', 'shelf.invalid'], spec), { args: { site: 'shelf.invalid' } });
  assert.deepEqual(parseFlags(['--site', '../etc'], spec), { args: { site: '../etc' } }, 'the workspace refuses it with its own message');
});

test('the scripts with their own parsers read a URL --site as the host too', async (t) => {
  const { home } = await tempHome(t);
  const env = { ...process.env, HOME: home, PATH: path.join(home, 'empty-bin') };
  delete env.SEO_MACHINE_WORKSPACE;
  const run = (script, args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(REPO, 'scripts', script), ...args], { env, cwd: home, timeout: 20_000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
  const log = await run('log.mjs', ['--site', `https://${HOST}/`, 'strategy', ' ']);
  assert.match(log.stderr, new RegExp(`node scripts/log\\.mjs --site ${HOST.replace('.', '\\.')} strategy`));
  const ok = await run('log.mjs', ['--site', `https://${HOST}/`, 'strategy', 'кластеров 1']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(await readFile(path.join(home, 'seo-machine', HOST, 'log.md'), 'utf8'), /· strategy · кластеров 1\n$/);
});

// detect reads the site at the URL the user named: a host-only --site would drop a port and the scheme.
test('detect keeps --site as given, scheme and port included; the other scripts read the host', async () => {
  const spec = { values: { '--site': 'site' }, rawSite: true };
  assert.deepEqual(parseFlags(['--site', 'http://shelf.invalid:8080/'], spec), { args: { site: 'http://shelf.invalid:8080/' } });
  assert.deepEqual(parseFlags(['--site', 'http://shelf.invalid:8080/'], { values: { '--site': 'site' } }), { args: { site: 'shelf.invalid' } });
  const detect = await readFile(path.join(REPO, 'scripts', 'detect.mjs'), 'utf8');
  const call = /parseFlags\(process\.argv\.slice\(2\), \{[^}]*\}[^)]*\)/.exec(detect)?.[0] ?? '';
  assert.match(call, /rawSite: true/, `detect's parseFlags call: ${call}`);
});
