// log.mjs — the one way an agent appends a judgment-stage line to log.md.
//
//   runLog({ site, home, env, now, stage, message }) → { logPath, line }
//
// The line has the scripts' format, `- YYYY-MM-DD HH:MM UTC · <stage> · <message>`,
// because run.mjs counts only lines in that form (the weekly write cap, the
// research and audit rules).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, realpath, writeFile, access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runLog } from '../scripts/log.mjs';
import { parseLog, weeklyWrites } from '../scripts/run.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'scripts', 'log.mjs');
const SITE = 'books.example.com';
const NOW = new Date('2026-11-29T03:21:40Z');

async function tempHome(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'seo-log-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const logFile = (home) => path.join(home, 'seo-machine', SITE, 'log.md');

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, cwd: REPO, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

test('runLog appends one line in the scripts\' format that run.mjs reads back with its stage and message', async (t) => {
  const home = await tempHome(t);
  await mkdir(path.dirname(logFile(home)), { recursive: true });
  await writeFile(logFile(home), '# Log\n\n- 2026-11-29 03:07 UTC · detect · urls 1\n');

  const result = await runLog({ site: SITE, home, env: {}, now: NOW, stage: 'first-session', message: 'шаг 1 из 3 — профиль готов' });

  assert.equal(result.logPath, logFile(home));
  assert.equal(result.line, '- 2026-11-29 03:21 UTC · first-session · шаг 1 из 3 — профиль готов');
  const text = await readFile(logFile(home), 'utf8');
  assert.equal(text, '# Log\n\n- 2026-11-29 03:07 UTC · detect · urls 1\n- 2026-11-29 03:21 UTC · first-session · шаг 1 из 3 — профиль готов\n');
  const entries = parseLog(text);
  assert.deepEqual(entries.at(-1), { at: new Date('2026-11-29T03:21:00Z'), stage: 'first-session', message: 'шаг 1 из 3 — профиль готов' });
});

test('a write line logged through runLog counts toward the weekly cap', async (t) => {
  const home = await tempHome(t);

  await runLog({ site: SITE, home, env: {}, now: NOW, stage: 'write', message: 'epub-on-iphone · PR https://github.com/o/r/pull/7 · рубрика 8/8' });

  const entries = parseLog(await readFile(logFile(home), 'utf8'));
  assert.equal(weeklyWrites(entries, new Date('2026-11-23T00:00:00Z')), 1);
});

test('runLog refuses a stage with «·» or a line break, an empty stage or message, and writes nothing', async (t) => {
  const home = await tempHome(t);
  const cases = [
    { stage: 'first · session', message: 'x' },
    { stage: '', message: 'x' },
    { stage: 'strategy', message: '' },
    { stage: 'strategy', message: 'one\ntwo' },
    { stage: 'str\nategy', message: 'x' },
  ];
  for (const c of cases) {
    await assert.rejects(
      async () => runLog({ site: SITE, home, env: {}, now: NOW, ...c }),
      (err) => {
        assert.equal(err.code, 'LOG_BAD_LINE', JSON.stringify(c));
        return true;
      },
    );
  }
  await assert.rejects(access(logFile(home)));
});

test('CLI: --site <host> <stage> <message…> appends the line and prints it; without a stage and message it prints usage and exits 2', async (t) => {
  const home = await tempHome(t);
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;

  const ok = await runCli(['--site', SITE, 'strategy', 'кластеров', '6', '·', 'да 2, позже 1, нет 3'], env);
  assert.equal(ok.code, 0, ok.stderr);
  const [line] = parseLog(await readFile(logFile(home), 'utf8'));
  assert.equal(line.stage, 'strategy');
  assert.equal(line.message, 'кластеров 6 · да 2, позже 1, нет 3');
  assert.match(ok.stdout, /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · strategy · кластеров 6 · да 2, позже 1, нет 3\n$/);

  for (const args of [['--site', SITE], ['--site', SITE, 'strategy'], ['strategy', 'x']]) {
    const bad = await runCli(args, env);
    assert.equal(bad.code, 2, args.join(' '));
    assert.match(bad.stderr, /usage/i);
  }
});

test('CLI: a message that is empty after joining its words is refused with LOG_BAD_LINE, exit 1, and writes nothing', async (t) => {
  const home = await tempHome(t);
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;

  for (const words of [[''], ['', ''], ['  ', '\t']]) {
    const bad = await runCli(['--site', SITE, 'strategy', ...words], env);
    assert.equal(bad.code, 1, JSON.stringify(words));
    assert.match(bad.stderr, /^LOG_BAD_LINE: /, JSON.stringify(words));
    assert.match(bad.stderr, /"<message>"/, 'the refusal shows the message quoted');
  }
  await assert.rejects(access(logFile(home)));
});

test('CLI: the usage line shows the message quoted, since an unquoted message meets the shell\'s globs and ;', async (t) => {
  const home = await tempHome(t);
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;
  const bad = await runCli(['--site', SITE, 'strategy'], env);
  assert.equal(bad.code, 2);
  assert.ok(bad.stderr.includes('usage: node scripts/log.mjs --site <host> <stage> "<message>"'), bad.stderr);
});
