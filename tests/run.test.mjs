// Run — acceptance tests for scripts/run.mjs (`run start` / `run finish`).
// Integration style: the run composes the REAL scripts/lib/{workspace,csv}.mjs.
// Boundaries: a fresh temp home per test, a fixed clock for the API and the
// real clock for the CLI. No network, no product repo.
//
// Injected run id: `random` is a function that returns the 16-hex run id as a
// string. Default in the script: () => crypto.randomBytes(8).toString('hex').
//
// Readings pinned here where the spec leaves the text open:
// - the stage line is `<status> <stage> — <reason>` and the API entry's
//   `reason` is the text after ` — `; status words stay English in both locales;
// - a held write's reason is the spec's string verbatim, so the line reads
//   `hold write — holding — plan empty`;
// - the nothing-due log message is `nothing due` + ` · <reason>` for every held
//   stage in stage order (reasons only, no stage names);
// - the stale takeover's second stdout line is the log message, with or
//   without the leading `run · `;
// - "newer than N days before now" is strict: a line exactly N days old is not
//   newer; "older than 90 days" is strict too.
// The module is imported lazily per test, so while scripts/run.mjs is absent
// each test fails on its own with ERR_MODULE_NOT_FOUND.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, readdir, chmod, open } from 'node:fs/promises';
import { openSync, closeSync, constants as fsConstants } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_SCRIPT = path.join(REPO, 'scripts', 'run.mjs');
const load = () => import('../scripts/run.mjs');

const SITE = 'cards.example.com';
const NOW = new Date('2026-10-13T09:00:00Z'); // Tuesday
const RUN_ID = 'a1b2c3d4e5f60718';
const OTHER_ID = '0f0e0d0c0b0a0908';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const STAGES = ['track', 'improve', 'publish', 'audit', 'research', 'strategy', 'write'];
// What a fresh workspace has due: track and audit never ran, improve follows track.
const FRESH_DUE = ['track', 'improve', 'audit'];
const CLUSTERS_HEADER = 'cluster,intent,page_type,demand,fit,winnability,effort,decision';

// ─── Harness ───

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-run-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

const wsDir = (home) => path.join(home, 'seo-machine', SITE);

const stamp = (date) => {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};
const hhmm = (date) => `${date.toISOString().slice(11, 16)} UTC`;
const line = (date, stage, message = 'done') => `- ${stamp(date)} · ${stage} · ${message}`;
const ago = (ms, from = NOW) => new Date(from.getTime() - ms);
// A page's write line as write.md has the session log it; only such lines count toward the weekly cap.
const written = (date, n = 1) => line(date, 'write', `p${n} · PR https://github.com/acme/site/pull/${n} · рубрика 8/8`);

const planText = (idea, { heading = 'Idea', later = [] } = {}) =>
  ['# Plan · cards.example.com', '', `## ${heading}`, '', ...idea, '', '## Brief', '', '## PR', '', '## Later', '', ...later, ''].join('\n');

// A workspace. `log` is a list of log lines (without the header); `lock` is an
// object written as JSON, or a string written verbatim.
// `config: null` writes no config.json (a default parameter would swallow undefined).
async function seed(home, { config = { ui_locale: 'en' }, log, pages, plan, clusters, lock } = {}) {
  const ws = wsDir(home);
  await mkdir(ws, { recursive: true });
  if (config !== null) await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (log !== undefined) await writeFile(path.join(ws, 'log.md'), `# Log\n\n${log.map((l) => `${l}\n`).join('')}`);
  if (pages !== undefined) await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  if (plan !== undefined) await writeFile(path.join(ws, 'plan.md'), plan);
  if (clusters !== undefined) {
    await mkdir(path.join(ws, 'research'), { recursive: true });
    await writeFile(path.join(ws, 'research', 'clusters.csv'), clusters);
  }
  if (lock !== undefined) {
    await writeFile(path.join(ws, '.run.lock'), typeof lock === 'string' ? lock : JSON.stringify(lock, null, 2) + '\n');
  }
  return ws;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

const readText = (file) => readFile(file, 'utf8').catch((err) => (err.code === 'ENOENT' ? '' : Promise.reject(err)));
const lockPath = (ws) => path.join(ws, '.run.lock');
const readLock = async (ws) => JSON.parse(await readFile(lockPath(ws), 'utf8'));

// Lines appended to log.md since `before` (the file's text before the call).
async function appended(ws, before) {
  const after = await readText(path.join(ws, 'log.md'));
  if (before === '') {
    const body = after.replace(/^# Log\n\n/, '');
    return body.split('\n').filter(Boolean);
  }
  assert.equal(after.startsWith(before), true, 'log.md was rewritten, not appended to');
  return after.slice(before.length).split('\n').filter(Boolean);
}

async function start(home, { now = NOW, random = () => RUN_ID } = {}) {
  const { runStart } = await load();
  return runStart({ site: SITE, home, env: {}, now, random });
}

async function finish(home, { now, runId = RUN_ID }) {
  const { runFinish } = await load();
  return runFinish({ site: SITE, home, env: {}, now, runId });
}

const entry = (result, stage) => {
  const found = result.due.find((d) => d.stage === stage);
  assert.ok(found, `no entry for stage ${stage}`);
  return found;
};
const statusOf = (result, stage) => entry(result, stage).status;

function runCli(args, home, extraEnv = {}) {
  const env = { ...process.env, HOME: home, ...extraEnv };
  if (!('SEO_MACHINE_WORKSPACE' in extraEnv)) delete env.SEO_MACHINE_WORKSPACE;
  return new Promise((resolve) => {
    execFile(process.execPath, [RUN_SCRIPT, ...args], { env, cwd: REPO, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

const outLines = (stdout) => stdout.split('\n').filter(Boolean);

// A workspace where nothing is due: track and improve fresh, nothing to
// publish, audit and research recent, write held on an empty plan.
const QUIET_LOG = [
  line(ago(90 * DAY - 2 * DAY), 'research full', 'clusters 12'),
  line(ago(12 * DAY), 'audit', 'report reports/x.md'),
  line(ago(1 * DAY), 'track', 'report reports/y.md'),
  line(ago(1 * DAY - 30 * MIN), 'improve', '2 fixes'),
];

// ─── Lock ───────────────────────────────────────────────────────────────

test('start takes the workspace lock with the run id as holder and returns the id with seven stage entries in order', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home); // no log.md, no pages, no plan: everything never ran

  const result = await start(home);

  assert.equal(result.runId, RUN_ID); // AC-1
  assert.equal(result.busy, false);
  assert.deepEqual(await readLock(ws), { pid: RUN_ID, startedAt: '2026-10-13T09:00:00.000Z', due: FRESH_DUE }); // AC-1; the due stages for finish
  assert.deepEqual(result.due.map((d) => d.stage), STAGES); // AC-4..AC-10 order
  for (const d of result.due) assert.match(d.status, /^(due|hold|skip)$/);
});

test('CLI start on a fresh workspace prints `run <16 hex>` then one line per stage in order and keeps the lock for that id', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home);

  const { code, stdout } = await runCli(['start', '--site', SITE], home);

  assert.equal(code, 0);
  const out = outLines(stdout);
  assert.match(out[0], /^run [0-9a-f]{16}$/); // AC-1
  const id = out[0].slice(4);
  assert.equal((await readLock(ws)).pid, id); // AC-1
  // EC-1: no log.md → every stage counts as never run.
  assert.equal(out.length, 8);
  assert.equal(out[1], 'due track — never run'); // AC-4, EC-1
  assert.match(out[2], /^due improve — \S/); // AC-5: track is due in this run
  assert.match(out[3], /^skip publish — \S/); // AC-6
  assert.match(out[4], /^due audit — \S/); // AC-7
  assert.equal(out[5], 'skip research — first session'); // AC-8
  assert.match(out[6], /^skip strategy — \S/); // AC-9
  assert.equal(out[7], 'hold write — holding — plan empty'); // AC-10, EC-3
});

test('a lock exactly 3 hours old is busy: one log line, the lock untouched, default English', async (t) => {
  const home = await tempHome(t);
  const lock = { pid: OTHER_ID, startedAt: ago(3 * HOUR).toISOString() }; // 06:00
  const ws = await seed(home, { config: {}, lock, log: [line(ago(DAY), 'track')] });
  const lockBefore = await readFile(lockPath(ws), 'utf8');
  const logBefore = await readText(path.join(ws, 'log.md'));

  const result = await start(home);

  assert.equal(result.busy, true); // AC-2
  assert.equal(await readFile(lockPath(ws), 'utf8'), lockBefore);
  assert.deepEqual(await appended(ws, logBefore), [
    `- 2026-10-13 09:00 UTC · run · busy — run ${OTHER_ID} since 06:00 UTC`, // AC-2, EC-4
  ]);
});

test('CLI start on a held lock in Russian prints занято, logs one line and exits 3', async (t) => {
  const home = await tempHome(t);
  const startedAt = new Date(Date.now() - 2 * MIN);
  const ws = await seed(home, { config: { ui_locale: 'ru' }, lock: { pid: OTHER_ID, startedAt: startedAt.toISOString() } });
  const lockBefore = await readFile(lockPath(ws), 'utf8');

  const { code, stdout } = await runCli(['start', '--site', SITE], home);

  assert.equal(code, 3); // AC-2
  const out = outLines(stdout);
  assert.equal(out.at(-1), 'занято');
  assert.equal(out.some((l) => /^(due|hold|skip) /.test(l)), false);
  assert.equal(await readFile(lockPath(ws), 'utf8'), lockBefore);
  const logged = await appended(ws, '');
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · run · /);
  assert.equal(logged[0].split(' · ').slice(1).join(' · '), `run · занято — запуск ${OTHER_ID} с ${hhmm(startedAt)}`); // AC-2, EC-4
});

test('a lock older than 3 hours is taken over with a Russian log line and the new id as holder', async (t) => {
  const home = await tempHome(t);
  const lock = { pid: OTHER_ID, startedAt: ago(3 * HOUR + MIN).toISOString() }; // 05:59
  const ws = await seed(home, { config: { ui_locale: 'ru' }, lock });

  const result = await start(home);

  assert.equal(result.busy, false);
  assert.equal(result.runId, RUN_ID);
  assert.deepEqual(await readLock(ws), { pid: RUN_ID, startedAt: '2026-10-13T09:00:00.000Z', due: FRESH_DUE }); // AC-3
  assert.deepEqual(await appended(ws, ''), [
    `- 2026-10-13 09:00 UTC · run · снял зависший запуск ${OTHER_ID} с 05:59 UTC`, // AC-3, EC-4
  ]);
  assert.deepEqual(result.due.map((d) => d.stage), STAGES);
});

test('CLI start on a stale lock says it took over on the second stdout line, then lists the stages', async (t) => {
  const home = await tempHome(t);
  const startedAt = new Date(Date.now() - 3 * HOUR - 10 * MIN);
  const ws = await seed(home, { lock: { pid: OTHER_ID, startedAt: startedAt.toISOString() } });

  const { code, stdout } = await runCli(['start', '--site', SITE], home);

  assert.equal(code, 0);
  const out = outLines(stdout);
  assert.match(out[0], /^run [0-9a-f]{16}$/);
  const message = `took over stale run ${OTHER_ID} since ${hhmm(startedAt)}`;
  assert.match(out[1], new RegExp(`^(run · )?${message}$`)); // AC-3
  assert.deepEqual(out.slice(2, 9).map((l) => l.split(' ')[1]), STAGES);
  assert.equal((await readLock(ws)).pid, out[0].slice(4));
  const logged = await appended(ws, '');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].split(' · ').slice(1).join(' · '), `run · ${message}`); // AC-3
});

test('a lock file that does not parse is taken over as a corrupt lock', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { lock: '{"pid": "dead' });

  const result = await start(home);

  assert.equal(result.busy, false);
  assert.equal((await readLock(ws)).pid, RUN_ID); // AC-3
  assert.deepEqual(await appended(ws, ''), ['- 2026-10-13 09:00 UTC · run · took over a corrupt lock']); // AC-3
});

test('a corrupt lock taken over reads снял повреждённую блокировку in Russian', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'ru' }, lock: 'not json' });

  await start(home);

  assert.deepEqual(await appended(ws, ''), ['- 2026-10-13 09:00 UTC · run · снял повреждённую блокировку']); // AC-3, EC-4
});

// ─── Due rules ──────────────────────────────────────────────────────────

test('track is due when its last line is 6 days old or more, and not when it is newer; the reason names the last date', async (t) => {
  const exactly = await tempHome(t);
  await seed(exactly, { log: [line(ago(6 * DAY), 'track')] }); // 2026-10-07 09:00
  const r1 = await start(exactly);
  assert.equal(statusOf(r1, 'track'), 'due'); // AC-4: not newer than 6 days before now
  assert.match(entry(r1, 'track').reason, /2026-10-07/);

  const justInside = await tempHome(t);
  await seed(justInside, { log: [line(ago(6 * DAY), 'track'), line(ago(6 * DAY - MIN), 'track')] }); // 09:01
  const r2 = await start(justInside);
  assert.equal(statusOf(r2, 'track'), 'skip'); // AC-4
  assert.match(entry(r2, 'track').reason, /2026-10-07/);

  const older = await tempHome(t);
  await seed(older, { log: [line(ago(6 * DAY + MIN), 'track'), line(ago(DAY), 'audit')] });
  assert.equal(statusOf(await start(older), 'track'), 'due'); // AC-4

  const fiveDays = await tempHome(t);
  await seed(fiveDays, { log: [line(ago(5 * DAY + 23 * HOUR), 'track')] });
  assert.equal(statusOf(await start(fiveDays), 'track'), 'skip'); // AC-4
});

test('track never run reads ещё не запускался in Russian', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: { ui_locale: 'ru' }, log: [line(ago(DAY), 'audit')] });

  const result = await start(home);

  assert.deepEqual(entry(result, 'track'), { stage: 'track', status: 'due', reason: 'ещё не запускался' }); // AC-4, EC-4
});

test('improve is due when track is due in this run; a track line newer than improve no longer makes it due without a snapshot', async (t) => {
  const afterImprove = await tempHome(t);
  await seed(afterImprove, { log: [line(ago(2 * DAY), 'track'), line(ago(DAY), 'improve')] });
  assert.equal(statusOf(await start(afterImprove), 'improve'), 'skip'); // AC-5

  const trackNewer = await tempHome(t);
  await seed(trackNewer, { log: [line(ago(3 * DAY), 'improve'), line(ago(DAY), 'track'), line(ago(2 * DAY), 'improve')] });
  assert.deepEqual(entry(await start(trackNewer), 'improve'), { stage: 'improve', status: 'skip', reason: 'no new snapshot' });

  const neverImproved = await tempHome(t);
  await seed(neverImproved, { log: [line(ago(DAY), 'track')] });
  assert.deepEqual(entry(await start(neverImproved), 'improve'), { stage: 'improve', status: 'skip', reason: 'no new snapshot' });

  const trackDue = await tempHome(t);
  await seed(trackDue, { log: [line(ago(10 * DAY), 'track'), line(ago(DAY), 'improve')] });
  const r = await start(trackDue);
  assert.equal(statusOf(r, 'track'), 'due');
  assert.deepEqual(entry(r, 'improve'), { stage: 'improve', status: 'due', reason: 'track runs in this run' }); // AC-5: track is due in this run
});

test('publish is due on machine rows in pr, merged or live, with the count per state; other rows do not count', async (t) => {
  const row = (n, source, state) => ({ url: `https://cards.example.com/blog/p${n}`, source, state });

  const due = await tempHome(t);
  await seed(due, {
    log: QUIET_LOG,
    pages: [
      row(1, 'machine', 'pr'),
      row(2, 'machine', 'merged'),
      row(3, 'machine', 'merged'),
      row(4, 'machine', 'live'),
      row(5, 'machine', 'live'),
      row(6, 'machine', 'live'),
      row(7, 'machine', 'indexed'),
      row(8, 'existing', 'pr'),
      row(9, 'existing', 'live'),
      { url: 'https://cards.example.com/', source: 'existing' },
    ],
  });
  const e = entry(await start(due), 'publish');
  assert.equal(e.status, 'due'); // AC-6
  for (const [state, n] of [['pr', 1], ['merged', 2], ['live', 3]]) {
    assert.match(e.reason, new RegExp(`\\b${state}\\b\\D{0,3}\\b${n}\\b|\\b${n}\\b\\D{0,3}\\b${state}\\b`), `${state} ${n}`); // AC-6
  }

  const notMachine = await tempHome(t);
  await seed(notMachine, { pages: [row(8, 'existing', 'pr'), row(9, 'existing', 'live'), row(7, 'machine', 'indexed'), row(1, 'machine', 'draft')] });
  assert.equal(statusOf(await start(notMachine), 'publish'), 'skip'); // AC-6
});

// The Example Books workspace on 2026-11-29: three machine pages merged, live and sent to
// Search Console, each inspected by the last publish pass and not indexed yet.
// `submittedAgo` is how long ago the page went live and was submitted; the
// inspection ran with the last publish pass, `inspectedAgo` ago.
function booksRow(slug, { submittedAgo = HOUR, inspectedAgo = submittedAgo } = {}) {
  const submitted = ago(submittedAgo).toISOString();
  return {
    url: `https://books.example.com/blog/${slug}/`,
    page_id: slug,
    file: `content/blog/${slug}.md`,
    pr: 'https://github.com/example/books/pull/201',
    head: 'd87637078b0076198d62140bd74716985a51cd40',
    source: 'machine',
    surface: true,
    state: 'live',
    merged: { commit: '897e673d90c21ec9f82605b82117e33b2e09bc60', at: ago(submittedAgo + HOUR).toISOString() },
    live: { at: submitted, commit: '897e673d90c21ec9f82605b82117e33b2e09bc60' },
    receipts: {
      gsc_sitemap: { at: submitted, sitemap: 'https://books.example.com/blog/sitemap.xml', hash: 'a'.repeat(64) },
      inspection: { at: ago(inspectedAgo).toISOString(), verdict: 'NEUTRAL', coverageState: 'URL is unknown to Google', indexingState: 'INDEXING_STATE_UNSPECIFIED', lastCrawlTime: null },
    },
  };
}
const BOOKS_SLUGS = ['fb2-reader-iphone', 'open-epub-on-iphone', 'public-domain-books'];

// Product decision, 2026-11-30: the owner says «ок», the agent merges. A PR whose OK covers it makes the
// merge due inside publish (`merge N` in publish's reason), never a stage of its own.
test('an approved open PR makes the merge due as part of publish; merge_by "owner", a closed PR or an open revision leave it a plain open PR', async (t) => {
  const head = 'c'.repeat(40);
  const ok = { by: 'ana', at: ago(HOUR).toISOString(), url: 'https://github.com/acme/web/pull/41#issuecomment-30', head };
  const pr = (n, extra = {}) => ({ url: `https://cards.example.com/blog/p${n}`, page_id: `p${n}`, source: 'machine', state: 'pr', head, ...extra });
  const pages = [
    pr(1, { approved: ok }),
    pr(2),
    pr(3, { approved: ok, revise: [{ at: ago(HOUR).toISOString(), author: 'ana', body: 'Fix the title.', url: ok.url }] }),
    pr(4, { approved: ok, pr_closed: ago(HOUR).toISOString() }),
  ];
  const agent = await tempHome(t);
  await seed(agent, { log: QUIET_LOG, pages });
  const result = await start(agent);
  assert.deepEqual(entry(result, 'publish'), { stage: 'publish', status: 'due', reason: 'merge 1, pr 2' });
  assert.equal(result.due.some((d) => d.stage === 'merge'), false, 'no stage named merge');

  const owner = await tempHome(t);
  await seed(owner, { config: { ui_locale: 'en', merge_by: 'owner' }, log: QUIET_LOG, pages });
  assert.deepEqual(entry(await start(owner), 'publish'), { stage: 'publish', status: 'due', reason: 'pr 3' });
});

test('publish is not due when every machine page is live, submitted and its index was checked within 3 days (the Example Books shape)', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { log: [...QUIET_LOG, line(ago(2 * HOUR), 'publish', 'checked 3 · merged 3 · live 3 · submitted 0 · indexed 0 · waiting 0')], pages: BOOKS_SLUGS.map((s) => booksRow(s, { submittedAgo: 2 * HOUR })) });
  const logBefore = await readText(path.join(ws, 'log.md'));

  const r = await start(home);

  assert.equal(entry(r, 'publish').status, 'skip');
  assert.equal(entry(r, 'publish').reason, `next index check ${new Date(NOW.getTime() + 3 * DAY - 2 * HOUR).toISOString().slice(0, 10)}`);
  // Nothing else is due either: the run is the one nothing-due line.
  assert.equal(r.due.some((d) => d.status === 'due'), false);
  assert.equal(await exists(lockPath(ws)), false);
  assert.equal((await appended(ws, logBefore)).length, 1);
});

test('publish is due when a submitted page\'s last index check is 3 days old or more, and names how many', async (t) => {
  const home = await tempHome(t);
  await seed(home, {
    log: QUIET_LOG,
    pages: [booksRow(BOOKS_SLUGS[0], { submittedAgo: 4 * DAY }), booksRow(BOOKS_SLUGS[1], { submittedAgo: 5 * DAY, inspectedAgo: HOUR }), booksRow(BOOKS_SLUGS[2], { submittedAgo: 3 * DAY })],
  });
  assert.deepEqual(entry(await start(home), 'publish'), { stage: 'publish', status: 'due', reason: 'index check 2' });

  // Russian names the check in Russian.
  const ru = await tempHome(t);
  await seed(ru, { config: { ui_locale: 'ru' }, log: QUIET_LOG, pages: [booksRow(BOOKS_SLUGS[0], { submittedAgo: 4 * DAY })] });
  assert.deepEqual(entry(await start(ru), 'publish'), { stage: 'publish', status: 'due', reason: 'проверка индекса 1' });
});

test('publish.index_check_days in config.json sets the interval; a live page not yet submitted is due on its first try, an open PR always, a closed PR not within the interval', async (t) => {
  const weekly = await tempHome(t);
  await seed(weekly, { config: { ui_locale: 'en', publish: { index_check_days: 7 } }, log: QUIET_LOG, pages: [booksRow(BOOKS_SLUGS[0], { submittedAgo: 4 * DAY })] });
  assert.equal(entry(await start(weekly), 'publish').status, 'skip');

  // Live since an update went out, with only the old version's submission: not submitted at this version.
  const stale = booksRow(BOOKS_SLUGS[1], { submittedAgo: HOUR });
  stale.receipts.gsc_sitemap.at = ago(9 * DAY).toISOString();
  const closed = { ...booksRow(BOOKS_SLUGS[2]), state: 'pr', pr_closed: ago(DAY).toISOString() };
  const open = { ...booksRow('fourth-page'), state: 'pr' };
  const mixed = await tempHome(t);
  await seed(mixed, { log: QUIET_LOG, pages: [stale, closed, open] });
  assert.deepEqual(entry(await start(mixed), 'publish'), { stage: 'publish', status: 'due', reason: 'pr 1, live 1' });

  // IndexNow's accepted ping counts as submitted; a refused one does not.
  const ping = (status) => {
    const row = booksRow(BOOKS_SLUGS[0]);
    delete row.receipts.gsc_sitemap;
    row.receipts.indexnow = { at: row.live.at, status };
    return row;
  };
  const accepted = await tempHome(t);
  await seed(accepted, { log: QUIET_LOG, pages: [ping(202)] });
  assert.equal(entry(await start(accepted), 'publish').status, 'skip');
  const refused = await tempHome(t);
  await seed(refused, { log: QUIET_LOG, pages: [ping(403)] });
  assert.deepEqual(entry(await start(refused), 'publish'), { stage: 'publish', status: 'skip', reason: `next submission try ${new Date(ago(HOUR).getTime() + 3 * DAY).toISOString().slice(0, 10)}` });
});

// A page no engine takes stayed due on every run, and each quiet pass POSTed IndexNow again.
test('a live page that cannot be submitted is due on its first try and then once per interval: IndexNow refused, no key, key file missing, not in a sitemap', async (t) => {
  const stuck = (agoMs, receipts) => {
    const row = booksRow(BOOKS_SLUGS[0], { submittedAgo: 10 * DAY });
    row.receipts = { gsc: 'not_connected', ...receipts(ago(agoMs).toISOString()) };
    return row;
  };
  const shapes = {
    'IndexNow refused': (at) => ({ indexnow: { at, status: 403 } }),
    'IndexNow 422': (at) => ({ indexnow: { at, status: 422 } }),
    'no key': () => ({}),
    'key file missing': () => ({ indexnow: { error: 'key_file' } }),
  };
  for (const [name, receipts] of Object.entries(shapes)) {
    const tellAt = (agoMs) => {
      const row = stuck(agoMs, receipts);
      row.submit_blocked = { at: ago(agoMs).toISOString(), reason: name };
      return row;
    };
    const fresh = await tempHome(t);
    await seed(fresh, { log: QUIET_LOG, pages: [tellAt(DAY)] });
    assert.equal(entry(await start(fresh), 'publish').status, 'skip', `${name}: tried a day ago`);
    const old = await tempHome(t);
    await seed(old, { log: QUIET_LOG, pages: [tellAt(3 * DAY)] });
    assert.deepEqual(entry(await start(old), 'publish'), { stage: 'publish', status: 'due', reason: 'live 1' }, `${name}: tried 3 days ago`);
  }
  // Never tried (no answer, never told): due at once. A network error is no answer.
  const never = await tempHome(t);
  await seed(never, { log: QUIET_LOG, pages: [stuck(DAY, () => ({ indexnow: { at: ago(HOUR).toISOString(), error: 'network' } }))] });
  assert.deepEqual(entry(await start(never), 'publish'), { stage: 'publish', status: 'due', reason: 'live 1' });

  // The product pings IndexNow itself: submitted, and with Search Console not connected nothing is left to do.
  const pings = booksRow(BOOKS_SLUGS[0]);
  pings.receipts = { gsc: 'not_connected', indexnow: { skipped: 'product_pings' } };
  const product = await tempHome(t);
  await seed(product, { log: [...QUIET_LOG, line(ago(10 * DAY), 'publish', 'checked 1')], pages: [pings] });
  assert.deepEqual(entry(await start(product), 'publish'), { stage: 'publish', status: 'skip', reason: 'nothing to publish' });
});

test('with Search Console not connected a submitted page gets no index-check cycle; a closed PR is checked again once per interval', async (t) => {
  const viaIndexNow = booksRow(BOOKS_SLUGS[0], { submittedAgo: 10 * DAY });
  viaIndexNow.receipts = { gsc: 'not_connected', indexnow: { at: viaIndexNow.live.at, status: 200 } };
  const offline = await tempHome(t);
  await seed(offline, { log: [...QUIET_LOG, line(ago(10 * DAY), 'publish', 'checked 1')], pages: [viaIndexNow] });
  assert.deepEqual(entry(await start(offline), 'publish'), { stage: 'publish', status: 'skip', reason: 'nothing to publish' });

  const closedAt = (agoMs, checkedMs) => ({ ...booksRow('closed-page'), state: 'pr', pr_closed: ago(agoMs).toISOString(), ...(checkedMs ? { pr_checked: ago(checkedMs).toISOString() } : {}) });
  const cases = [[closedAt(DAY), 'skip'], [closedAt(4 * DAY), 'due'], [closedAt(10 * DAY, DAY), 'skip'], [closedAt(10 * DAY, 3 * DAY), 'due']];
  for (const [row, status] of cases) {
    const home = await tempHome(t);
    await seed(home, { log: QUIET_LOG, pages: [row] });
    const publish = entry(await start(home), 'publish');
    assert.equal(publish.status, status, JSON.stringify(row));
    if (status === 'due') assert.equal(publish.reason, 'pr 1');
  }
});

test('a submitted page with no inspection (Search Console connected but no read yet) is checked again 3 days after the last publish line', async (t) => {
  const row = (agoMs) => {
    const r = booksRow(BOOKS_SLUGS[0], { submittedAgo: agoMs });
    delete r.receipts.inspection;
    return r;
  };
  const recent = await tempHome(t);
  await seed(recent, { log: [...QUIET_LOG, line(ago(DAY), 'publish', 'checked 1')], pages: [row(10 * DAY)] });
  assert.equal(entry(await start(recent), 'publish').status, 'skip');
  const old = await tempHome(t);
  await seed(old, { log: [...QUIET_LOG, line(ago(4 * DAY), 'publish', 'checked 1')], pages: [row(10 * DAY)] });
  assert.deepEqual(entry(await start(old), 'publish'), { stage: 'publish', status: 'due', reason: 'index check 1' });
});

test('audit is due when its last line is 30 days old or more', async (t) => {
  const exactly = await tempHome(t);
  await seed(exactly, { log: [line(ago(30 * DAY), 'audit')] });
  assert.equal(statusOf(await start(exactly), 'audit'), 'due'); // AC-7

  const inside = await tempHome(t);
  await seed(inside, { log: [line(ago(30 * DAY - MIN), 'audit')] });
  assert.equal(statusOf(await start(inside), 'audit'), 'skip'); // AC-7

  const previewOnly = await tempHome(t);
  await seed(previewOnly, { log: [line(ago(DAY), 'audit preview', 'pass')] });
  assert.equal(statusOf(await start(previewOnly), 'audit'), 'due'); // audit preview is not audit
});

test('research is due as --full once its last line is older than 90 days; quick and full both count; none at all is the first session', async (t) => {
  const older = await tempHome(t);
  await seed(older, { log: [line(ago(90 * DAY + MIN), 'research full')] });
  const e = entry(await start(older), 'research');
  assert.equal(e.status, 'due'); // AC-8
  assert.match(e.reason, /--full/);

  const exactly = await tempHome(t);
  await seed(exactly, { log: [line(ago(90 * DAY), 'research quick')] });
  assert.equal(statusOf(await start(exactly), 'research'), 'skip'); // AC-8: not older than 90 days

  const quickRecent = await tempHome(t);
  await seed(quickRecent, { log: [line(ago(200 * DAY), 'research full'), line(ago(10 * DAY), 'research quick')] });
  assert.equal(statusOf(await start(quickRecent), 'research'), 'skip'); // AC-8: research quick counts as research

  const none = await tempHome(t);
  await seed(none, { log: [line(ago(DAY), 'track')] });
  assert.deepEqual(entry(await start(none), 'research'), { stage: 'research', status: 'skip', reason: 'first session' }); // AC-8

  const noneRu = await tempHome(t);
  await seed(noneRu, { config: { ui_locale: 'ru' } });
  assert.deepEqual(entry(await start(noneRu), 'research'), { stage: 'research', status: 'skip', reason: 'первая сессия' }); // AC-8, EC-4
});

test('strategy holds while clusters wait for a decision mark and is skipped otherwise', async (t) => {
  const rows = (decisions) => [CLUSTERS_HEADER, ...decisions.map((d, i) => `c${i},info,guide,3,3,2,1,${d}`)].join('\n') + '\n';

  const en = await tempHome(t);
  await seed(en, { clusters: rows(['да', '', 'нет', '', '', 'позже']) });
  assert.deepEqual(entry(await start(en), 'strategy'), { stage: 'strategy', status: 'hold', reason: 'waiting for marks: 3 clusters' }); // AC-9

  const ru = await tempHome(t);
  await seed(ru, { config: { ui_locale: 'ru' }, clusters: rows(['', '', '', '', '', 'да']) });
  assert.deepEqual(entry(await start(ru), 'strategy'), { stage: 'strategy', status: 'hold', reason: 'ждёт отметок: 5 кластеров' }); // AC-9, EC-4

  const allMarked = await tempHome(t);
  await seed(allMarked, { clusters: rows(['да', 'нет', 'позже']) });
  assert.equal(statusOf(await start(allMarked), 'strategy'), 'skip'); // AC-9

  const noFile = await tempHome(t);
  await seed(noFile);
  assert.equal(statusOf(await start(noFile), 'strategy'), 'skip'); // AC-9
});

test('write holds on an empty plan: no plan.md, no unchecked line under the first heading, or only checked ideas', async (t) => {
  const cases = [
    [undefined, 'holding — plan empty'], // EC-3
    [planText([], { later: ['- [ ] later · guide · "x"'] }), 'holding — plan empty'], // unchecked line under a later heading
    [planText(['- [x] done · guide · "y"']), 'holding — plan empty'],
  ];
  for (const [plan, reason] of cases) {
    const home = await tempHome(t);
    await seed(home, { plan });
    assert.deepEqual(entry(await start(home), 'write'), { stage: 'write', status: 'hold', reason }); // AC-10, EC-3
  }

  const ru = await tempHome(t);
  await seed(ru, { config: { ui_locale: 'ru' } });
  assert.deepEqual(entry(await start(ru), 'write'), { stage: 'write', status: 'hold', reason: 'держу — план пуст' }); // EC-3, EC-4

  const ideaRu = await tempHome(t);
  await seed(ideaRu, { plan: planText(['- [ ] ser-vs-estar · guide · «ser vs estar»'], { heading: 'Идея' }) });
  assert.equal(statusOf(await start(ideaRu), 'write'), 'due'); // AC-10: first `## ` heading, whatever its name
});

test('a plan line marked (hold: <reason>) is not an idea: the batch skips it, and a plan of only held lines holds with their count', async (t) => {
  const held = (id, reason = 'build fails without a review record') => `- [ ] ${id} · guide · "${id}" (hold: ${reason})`;
  const open = (id) => `- [ ] ${id} · guide · "${id}"`;

  // a held top line and two open ones below: the run may write the two
  const below = await tempHome(t);
  await seed(below, { config: { ui_locale: 'en', caps: { pages_per_week: 10 } }, plan: planText([held('a'), open('b'), open('c')]) });
  assert.deepEqual(entry(await start(below), 'write'), {
    stage: 'write',
    status: 'due',
    reason: 'an idea is ready in the plan — up to 2 pages this run',
  });

  // 12 lines, 3 held anywhere in the list: up to 9
  const lines = Array.from({ length: 12 }, (_, i) => (i % 4 === 1 ? held(`p${i}`) : open(`p${i}`)));
  const mixed = await tempHome(t);
  await seed(mixed, { config: { ui_locale: 'en', caps: { pages_per_week: 10 } }, plan: planText(lines) });
  assert.equal(entry(await start(mixed), 'write').reason, 'an idea is ready in the plan — up to 9 pages this run');

  // only held lines: the hold says so, never "plan empty"
  const cases = [
    ['en', [held('a')], 'holding — 1 idea in the plan on hold'],
    ['en', [held('a'), held('b', 'PR_PUSH_FAILED twice')], 'holding — 2 ideas in the plan on hold'],
    ['ru', [held('a')], 'держу — в плане на паузе 1 идея'],
    ['ru', [held('a'), held('b'), held('c')], 'держу — в плане на паузе 3 идеи'],
    ['ru', Array.from({ length: 5 }, (_, i) => held(`p${i}`)), 'держу — в плане на паузе 5 идей'],
  ];
  for (const [ui_locale, idea, reason] of cases) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale }, plan: planText(idea) });
    assert.deepEqual(entry(await start(home), 'write'), { stage: 'write', status: 'hold', reason }, `${ui_locale} ${idea.length}`);
  }

  // a checked held line is just a checked line; a held line under a later heading is not counted
  const elsewhere = await tempHome(t);
  await seed(elsewhere, { plan: planText(['- [x] a · guide · "a" (hold: old)'], { later: [held('z')] }) });
  assert.equal(entry(await start(elsewhere), 'write').reason, 'holding — plan empty');
});

test('a write line on Sunday 23:59 UTC does not count toward the week that starts the next Monday', async (t) => {
  const monday = new Date('2026-10-12T00:30:00Z');
  const plan = planText(['- [ ] ser-vs-estar · guide · "ser vs estar"']);

  const sunday = await tempHome(t);
  await seed(sunday, { plan, log: [written(new Date('2026-10-11T23:59:00Z'))] });
  assert.equal(statusOf(await start(sunday, { now: monday }), 'write'), 'due'); // EC-2, AC-10

  const mondayMidnight = await tempHome(t);
  await seed(mondayMidnight, { plan, log: [written(new Date('2026-10-12T00:00:00Z'))] });
  assert.deepEqual(entry(await start(mondayMidnight, { now: monday }), 'write'), {
    stage: 'write',
    status: 'hold',
    reason: 'holding — weekly cap 1 of 1',
  }); // AC-10: default pages_per_week 1

  const sameWeekSunday = await tempHome(t);
  await seed(sameWeekSunday, { plan, log: [written(new Date('2026-10-05T00:00:00Z'))] });
  assert.equal(
    statusOf(await start(sameWeekSunday, { now: new Date('2026-10-11T23:59:30Z') }), 'write'),
    'hold',
  ); // AC-10: Sunday is the end of the week that began on Monday
});

test('the weekly write cap comes from config.caps.pages_per_week, in both languages', async (t) => {
  const plan = planText(['- [ ] a · guide · "a"', '- [ ] b · guide · "b"']);
  const thisWeek = (n) => Array.from({ length: n }, (_, i) => written(new Date(`2026-10-12T1${i}:00:00Z`), i + 1));

  const under = await tempHome(t);
  await seed(under, { config: { ui_locale: 'en', caps: { pages_per_week: 2 } }, plan, log: thisWeek(1) });
  assert.equal(statusOf(await start(under), 'write'), 'due'); // AC-10

  const at = await tempHome(t);
  await seed(at, { config: { ui_locale: 'en', caps: { pages_per_week: 2 } }, plan, log: thisWeek(2) });
  assert.deepEqual(entry(await start(at), 'write'), { stage: 'write', status: 'hold', reason: 'holding — weekly cap 2 of 2' }); // AC-10

  const ru = await tempHome(t);
  await seed(ru, { config: { ui_locale: 'ru', caps: { pages_per_week: 3 } }, plan, log: thisWeek(3) });
  assert.deepEqual(entry(await start(ru), 'write'), { stage: 'write', status: 'hold', reason: 'держу — лимит недели 3 из 3' }); // AC-10, EC-4
});

test('the weekly cap counts each PR url once: a revision that logs the same PR again does not use up the week', async (t) => {
  const plan = planText(['- [ ] a · guide · "a"', '- [ ] b · guide · "b"']);
  const pr = (n) => `https://github.com/acme/site/pull/${n}`;
  const w = (at, page, n) => line(new Date(at), 'write', `${page} · PR ${pr(n)} · рубрика 1/8`);
  const now = new Date('2026-10-14T12:00:00Z'); // Wednesday

  // opened Monday, revised Tuesday: one page this week, so a cap of 2 leaves room for 1
  const revised = await tempHome(t);
  await seed(revised, {
    config: { ui_locale: 'en', caps: { pages_per_week: 2 } },
    plan,
    log: [w('2026-10-12T10:00:00Z', 'a', 12), w('2026-10-13T10:00:00Z', 'a', 12)],
  });
  assert.deepEqual(entry(await start(revised, { now }), 'write'), {
    stage: 'write',
    status: 'due',
    reason: 'an idea is ready in the plan — up to 1 page this run',
  });

  // the same with the default cap of 1 holds at 1 of 1, never 2 of 1
  const revisedDefault = await tempHome(t);
  await seed(revisedDefault, { plan, log: [w('2026-10-12T10:00:00Z', 'a', 12), w('2026-10-13T10:00:00Z', 'a', 12)] });
  assert.equal(entry(await start(revisedDefault, { now }), 'write').reason, 'holding — weekly cap 1 of 1');

  // opened last week, revised this week: nothing new this week
  const lastWeek = await tempHome(t);
  await seed(lastWeek, { plan, log: [w('2026-10-08T10:00:00Z', 'a', 12), w('2026-10-13T10:00:00Z', 'a', 12)] });
  assert.equal(statusOf(await start(lastWeek, { now }), 'write'), 'due');

  // two different PRs this week are two pages
  const two = await tempHome(t);
  await seed(two, {
    config: { ui_locale: 'en', caps: { pages_per_week: 2 } },
    plan,
    log: [w('2026-10-12T10:00:00Z', 'a', 12), w('2026-10-13T10:00:00Z', 'b', 13)],
  });
  assert.equal(entry(await start(two, { now }), 'write').reason, 'holding — weekly cap 2 of 2');
});

test('the weekly cap counts only write lines that name a PR, once per PR: progress notes and holds do not use up the week', async (t) => {
  const { parseLog, weeklyWrites } = await load();
  const monday = new Date('2026-10-12T00:00:00Z');
  const count = (...lines) => weeklyWrites(parseLog(lines.join('\n')), monday);
  const at = (h) => new Date(`2026-10-12T${String(h).padStart(2, '0')}:00:00Z`);

  // two progress lines, then the PR line: one page
  assert.equal(count(
    line(at(4), 'write', 'open-epub-on-iphone — draft built in scratch, validate ok, preview audit ok, awaiting cross-check'),
    line(at(5), 'write', 'open-epub-on-iphone: cross-check round 2 gain 6/8, 0 high; ready for PR'),
    line(at(6), 'write', 'open-epub-on-iphone · PR https://github.com/example/books/pull/200 · рубрика 6/8'),
  ), 1);

  // the url and the short owner/repo#N form name the same PR: one page
  assert.equal(count(
    line(at(4), 'write', 'open-epub-on-iphone: scaffold PR example/books#200 opened (static-html)'),
    line(at(6), 'write', 'open-epub-on-iphone · PR https://github.com/example/books/pull/200 · рубрика 6/8'),
  ), 1);
  assert.equal(count(
    line(at(4), 'write', 'a · PR https://github.com/Acme/Site/pull/12/files'),
    line(at(5), 'write', 'a · PR acme/site#12 · revised'),
  ), 1);

  // a held page names no PR: nothing counts
  assert.equal(count(
    line(at(4), 'write', 'ser-vs-estar · hold: PR_PUSH_FAILED twice'),
    line(at(5), 'write', 'ser-vs-estar (hold: no other model reachable)'),
  ), 0);

  // two PRs are two pages, in either form
  assert.equal(count(
    line(at(4), 'write', 'a · PR acme/site#12'),
    line(at(5), 'write', 'b · PR https://github.com/acme/site/pull/13'),
  ), 2);
});

test('prOfLine reads a PR only from `PR owner/repo#N` or a pull url on any host: paths, anchors and scores are no PR', async () => {
  const { prOfLine } = await load();
  for (const note of ['wrote blog/post.md#3', 'saved posts/epub#2', 'see docs/faq#12', 'score 8/8#1', 'PR 8/8#1 · rubric', 'PR_PUSH_FAILED twice']) {
    assert.equal(prOfLine(note), null, note);
  }
  assert.equal(prOfLine('open-epub-on-iphone: scaffold PR example/books#200 opened'), 'example/books#200');
  assert.equal(prOfLine('a · PR (Acme/site#12) · revised'), 'acme/site#12');
  assert.equal(prOfLine('a · PR https://github.com/acme/site/pull/12'), 'acme/site#12');
  assert.equal(prOfLine('a · PR https://www.github.com/acme/site/pull/12'), 'acme/site#12');
  assert.equal(prOfLine('a · https://ghe.corp/acme/site/pull/9 opened'), 'acme/site#9');
});

test('the same PR as a www url and in the short form counts once; a GHE pull url without the PR word still counts', async () => {
  const { parseLog, weeklyWrites } = await load();
  const monday = new Date('2026-10-12T00:00:00Z');
  const count = (...lines) => weeklyWrites(parseLog(lines.join('\n')), monday);
  assert.equal(count(
    line(new Date('2026-10-12T04:00:00Z'), 'write', 'a · PR https://www.github.com/a/b/pull/1 · рубрика 7/8'),
    line(new Date('2026-10-12T05:00:00Z'), 'write', 'a · PR a/b#1 · revised'),
  ), 1);
  assert.equal(count(line(new Date('2026-10-12T04:00:00Z'), 'write', 'a · https://ghe.corp/a/b/pull/9 · рубрика 7/8')), 1);
  assert.equal(count(
    line(new Date('2026-10-12T04:00:00Z'), 'write', 'a — draft at blog/post.md#3'),
    line(new Date('2026-10-12T05:00:00Z'), 'write', 'a — score 8/8#1, see docs/faq#12'),
  ), 0);
});

test('the participant log from a real run (three write lines for one page, short PR form) holds the default cap at 1 of 1, not 3 of 3', async (t) => {
  const plan = planText(['- [ ] a · guide · "a"', '- [ ] b · guide · "b"']);
  const log = [
    line(new Date('2026-10-12T04:17:00Z'), 'write', 'open-epub-on-iphone — draft built in scratch, validate ok, preview audit ok, awaiting cross-check'),
    line(new Date('2026-10-12T04:28:00Z'), 'write', 'open-epub-on-iphone: cross-check round 2 gain 6/8, 0 high; ready for PR'),
    line(new Date('2026-10-12T05:19:00Z'), 'write', 'open-epub-on-iphone: scaffold PR example/books#200 opened (static-html, theme, fonts, two CTAs)'),
  ];
  const home = await tempHome(t);
  await seed(home, { config: { ui_locale: 'ru', caps: { pages_per_week: 3 } }, plan, log });
  assert.deepEqual(entry(await start(home), 'write'), { stage: 'write', status: 'due', reason: 'есть идея в плане — до 2 страниц за запуск' });
});

test('write holds while machine PRs in state pr reach config.caps.open_prs, and the first failing reason wins', async (t) => {
  const plan = planText(['- [ ] a · guide · "a"']);
  const row = (n, source, state) => ({ url: `https://cards.example.com/blog/p${n}`, source, state });

  const twoOpen = await tempHome(t);
  await seed(twoOpen, { plan, pages: [row(1, 'machine', 'pr'), row(2, 'machine', 'pr')] });
  assert.deepEqual(entry(await start(twoOpen), 'write'), { stage: 'write', status: 'hold', reason: 'holding — 2 PRs await a decision' }); // AC-10: default open_prs 2

  const oneOpen = await tempHome(t);
  await seed(oneOpen, {
    plan,
    pages: [row(1, 'machine', 'pr'), row(2, 'machine', 'merged'), row(3, 'machine', 'live'), row(4, 'existing', 'pr'), row(5, 'existing', 'pr')],
  });
  assert.equal(statusOf(await start(oneOpen), 'write'), 'due'); // AC-10: only machine rows in state pr count

  const ru = await tempHome(t);
  await seed(ru, { config: { ui_locale: 'ru', caps: { open_prs: 1 } }, plan, pages: [row(1, 'machine', 'pr')] });
  assert.deepEqual(entry(await start(ru), 'write'), { stage: 'write', status: 'hold', reason: 'держу — ждёт решения 1 PR' }); // AC-10, EC-4

  const allFail = await tempHome(t);
  await seed(allFail, { log: [written(ago(HOUR))], pages: [row(1, 'machine', 'pr'), row(2, 'machine', 'pr')] });
  assert.equal(entry(await start(allFail), 'write').reason, 'holding — plan empty'); // AC-10: plan first

  const capAndPrs = await tempHome(t);
  await seed(capAndPrs, { plan, log: [written(ago(HOUR))], pages: [row(1, 'machine', 'pr'), row(2, 'machine', 'pr')] });
  assert.equal(entry(await start(capAndPrs), 'write').reason, 'holding — weekly cap 1 of 1'); // AC-10: cap before PRs
});

// ─── A weekly batch: the user reads once a week, so one run writes the week's pages ───

test('the due write line names how many pages this run may write: the least of the week left, the open PRs left and the ideas in the plan', async (t) => {
  const ideas = (n) => planText(Array.from({ length: n }, (_, i) => `- [ ] p${i} · guide · "p${i}"`));
  const thisWeek = (n) => Array.from({ length: n }, (_, i) => written(new Date(`2026-10-12T0${i}:00:00Z`), i + 1));
  const prs = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://cards.example.com/blog/p${i}`, source: 'machine', state: 'pr' }));
  const cases = [
    // [caps, writes this week, open machine PRs, ideas, reason]
    [{}, 0, 0, 3, 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: 10 }, 0, 0, 12, 'an idea is ready in the plan — up to 10 pages this run'],
    [{ pages_per_week: 10 }, 7, 0, 12, 'an idea is ready in the plan — up to 3 pages this run'],
    [{ pages_per_week: 10 }, 0, 0, 2, 'an idea is ready in the plan — up to 2 pages this run'],
    // open_prs unset follows pages_per_week: 10 may wait, 5 already do
    [{ pages_per_week: 10 }, 0, 5, 12, 'an idea is ready in the plan — up to 5 pages this run'],
    // an explicit open_prs below the weekly cap still limits the run
    [{ pages_per_week: 10, open_prs: 3 }, 0, 1, 12, 'an idea is ready in the plan — up to 2 pages this run'],
  ];
  for (const [caps, written, open, n, reason] of cases) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale: 'en', caps }, plan: ideas(n), log: thisWeek(written), pages: prs(open) });
    const r = await start(home, { now: new Date('2026-10-12T12:00:00Z') });
    assert.deepEqual(entry(r, 'write'), { stage: 'write', status: 'due', reason }, JSON.stringify({ caps, written, open, n }));
    assert.equal(r.lines.includes(`due write — ${reason}`), true, reason);
  }

  const ru = [
    [1, 'есть идея в плане — до 1 страницы за запуск'],
    [2, 'есть идея в плане — до 2 страниц за запуск'],
    [5, 'есть идея в плане — до 5 страниц за запуск'],
    [21, 'есть идея в плане — до 21 страницы за запуск'],
  ];
  for (const [n, reason] of ru) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale: 'ru', caps: { pages_per_week: n } }, plan: ideas(n) });
    assert.equal(entry(await start(home), 'write').reason, reason, String(n));
  }
});

test('a cap that is not a whole number of 0 or more falls back to its default; a digit string still counts', async (t) => {
  const plan = planText(Array.from({ length: 12 }, (_, i) => `- [ ] p${i} · guide · "p${i}"`));
  const prs = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://cards.example.com/blog/p${i}`, source: 'machine', state: 'pr' }));
  const cases = [
    // [caps, open machine PRs, write entry]
    [{ pages_per_week: 'abc' }, 0, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: 2.5 }, 0, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: -3 }, 0, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: '3' }, 0, 'due', 'an idea is ready in the plan — up to 3 pages this run'],
    [{ pages_per_week: 0 }, 0, 'hold', 'holding — weekly cap 0 of 0'],
    // open_prs falls back to max(2, pages_per_week): 10 here, so 9 open leave room for 1
    [{ pages_per_week: 10, open_prs: 'abc' }, 9, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: 10, open_prs: 1.5 }, 9, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: 10, open_prs: null }, 9, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: 10, open_prs: '4' }, 3, 'due', 'an idea is ready in the plan — up to 1 page this run'],
  ];
  for (const [caps, open, status, reason] of cases) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale: 'en', caps }, plan, pages: prs(open) });
    assert.deepEqual(entry(await start(home), 'write'), { stage: 'write', status, reason }, JSON.stringify({ caps, open }));
  }
});

test('a cap with spaces around its digits counts, a boolean and a negative open_prs fall back to the default', async (t) => {
  const plan = planText(Array.from({ length: 12 }, (_, i) => `- [ ] p${i} · guide · "p${i}"`));
  const prs = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://cards.example.com/blog/p${i}`, source: 'machine', state: 'pr' }));
  const cases = [
    // [caps, open machine PRs, write entry]
    [{ pages_per_week: ' 3 ' }, 0, 'due', 'an idea is ready in the plan — up to 3 pages this run'],
    // `true` is not the whole number 1
    [{ pages_per_week: true }, 0, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: false }, 0, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    // open_prs -1 falls back to max(2, pages_per_week): 10 here, so 9 open leave room for 1
    [{ pages_per_week: 10, open_prs: -1 }, 9, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: 10, open_prs: true }, 9, 'due', 'an idea is ready in the plan — up to 1 page this run'],
    [{ pages_per_week: 10, open_prs: ' 4 ' }, 3, 'due', 'an idea is ready in the plan — up to 1 page this run'],
  ];
  for (const [caps, open, status, reason] of cases) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale: 'en', caps }, plan, pages: prs(open) });
    assert.deepEqual(entry(await start(home), 'write'), { stage: 'write', status, reason }, JSON.stringify({ caps, open }));
  }
});

test('open_prs 0 holds write naming the config cap, not a PR count, in both languages', async (t) => {
  const plan = planText(['- [ ] a · guide · "a"']);
  const cases = [
    ['en', { open_prs: 0 }, 'holding — caps.open_prs = 0 in config.json'],
    ['en', { open_prs: '0' }, 'holding — caps.open_prs = 0 in config.json'],
    ['en', { pages_per_week: 5, open_prs: 0 }, 'holding — caps.open_prs = 0 in config.json'],
    ['ru', { open_prs: 0 }, 'держу — caps.open_prs = 0 в config.json'],
  ];
  for (const [ui_locale, caps, reason] of cases) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale, caps }, plan });
    const r = await start(home);
    assert.deepEqual(entry(r, 'write'), { stage: 'write', status: 'hold', reason }, JSON.stringify({ ui_locale, caps }));
    assert.equal(r.lines.includes(`hold write — ${reason}`), true, reason);
  }

  // an empty plan and a spent week still come first
  const empty = await tempHome(t);
  await seed(empty, { config: { ui_locale: 'en', caps: { open_prs: 0 } } });
  assert.equal(entry(await start(empty), 'write').reason, 'holding — plan empty');
  const spent = await tempHome(t);
  await seed(spent, { config: { ui_locale: 'en', caps: { open_prs: 0 } }, plan, log: [written(ago(HOUR))] });
  assert.equal(entry(await start(spent), 'write').reason, 'holding — weekly cap 1 of 1');
});

test('with pages_per_week 10 and open_prs unset, write holds only when 10 machine PRs wait', async (t) => {
  const plan = planText(['- [ ] a · guide · "a"']);
  const prs = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://cards.example.com/blog/p${i}`, source: 'machine', state: 'pr' }));

  const nine = await tempHome(t);
  await seed(nine, { config: { ui_locale: 'en', caps: { pages_per_week: 10 } }, plan, pages: prs(9) });
  assert.equal(statusOf(await start(nine), 'write'), 'due');

  const ten = await tempHome(t);
  await seed(ten, { config: { ui_locale: 'en', caps: { pages_per_week: 10 } }, plan, pages: prs(10) });
  assert.deepEqual(entry(await start(ten), 'write'), { stage: 'write', status: 'hold', reason: 'holding — 10 PRs await a decision' });
});

test('when nothing is due, start logs nothing due with the held reasons and releases the lock', async (t) => {
  const home = await tempHome(t);
  const clusters = [CLUSTERS_HEADER, 'a,info,guide,3,3,2,1,', 'b,info,guide,3,3,2,1,', 'c,info,guide,3,3,2,1,', 'd,info,guide,3,3,2,1,да'].join('\n') + '\n';
  const ws = await seed(home, { log: QUIET_LOG, clusters });
  const logBefore = await readText(path.join(ws, 'log.md'));

  const result = await start(home);

  assert.deepEqual(
    result.due.map((d) => [d.stage, d.status]),
    [['track', 'skip'], ['improve', 'skip'], ['publish', 'skip'], ['audit', 'skip'], ['research', 'skip'], ['strategy', 'hold'], ['write', 'hold']],
  ); // AC-11
  assert.equal(await exists(lockPath(ws)), false); // AC-11
  assert.deepEqual(await appended(ws, logBefore), [
    '- 2026-10-13 09:00 UTC · run · nothing due · waiting for marks: 3 clusters · holding — plan empty', // AC-11
  ]);
  // One log line and the head: a run with nothing due writes no report file (references/run.md §4).
  assert.equal(await exists(path.join(ws, 'reports')), false);
});

test('CLI start with nothing due in Russian prints its lines, then ничего не нужно, logs it and exits 0 without a lock', async (t) => {
  const home = await tempHome(t);
  const now = new Date();
  const quiet = [
    line(ago(60 * DAY, now), 'research quick'),
    line(ago(5 * DAY, now), 'audit'),
    line(ago(HOUR, now), 'track'),
    line(ago(30 * MIN, now), 'improve'),
  ];
  const ws = await seed(home, { config: { ui_locale: 'ru' }, log: quiet });
  const logBefore = await readText(path.join(ws, 'log.md'));

  const { code, stdout } = await runCli(['start', '--site', SITE], home);

  assert.equal(code, 0); // AC-11
  const out = outLines(stdout);
  assert.match(out[0], /^run [0-9a-f]{16}$/);
  assert.deepEqual(out.slice(1, 8).map((l) => l.split(' ').slice(0, 2).join(' ')), [
    'skip track', 'skip improve', 'skip publish', 'skip audit', 'skip research', 'skip strategy', 'hold write',
  ]);
  assert.equal(out[7], 'hold write — держу — план пуст');
  assert.equal(out.at(-1), 'ничего не нужно'); // AC-11, EC-4
  assert.equal(out.length, 9);
  assert.equal(await exists(lockPath(ws)), false); // AC-11
  const logged = await appended(ws, logBefore);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].split(' · ').slice(1).join(' · '), 'run · ничего не нужно · держу — план пуст'); // AC-11
});

// ─── Finish ─────────────────────────────────────────────────────────────

test('finish logs the minutes rounded up and the distinct stages since the lock minute, then releases the lock', async (t) => {
  const home = await tempHome(t);
  const startedAt = new Date('2026-10-13T09:00:30Z');
  const ws = await seed(home, {
    lock: { pid: RUN_ID, startedAt: startedAt.toISOString() },
    log: [
      line(new Date('2026-10-12T09:30:00Z'), 'improve'), // previous day, later clock time
      line(new Date('2026-10-13T08:59:00Z'), 'write'), // the minute before
      line(new Date('2026-10-13T09:00:00Z'), 'detect'), // the lock's minute counts
      line(new Date('2026-10-13T09:00:00Z'), 'run', 'took over stale run x since 05:00 UTC'),
      line(new Date('2026-10-13T09:05:00Z'), 'research quick', 'clusters 4'),
      line(new Date('2026-10-13T09:10:00Z'), 'track'),
      line(new Date('2026-10-13T09:12:00Z'), 'audit preview', 'pass'),
      line(new Date('2026-10-13T09:15:00Z'), 'detect'),
      line(new Date('2026-10-13T09:20:00Z'), 'research full', 'clusters 9'),
      line(new Date('2026-10-13T09:30:00Z'), 'publish', 'merged 1'),
    ],
  });
  const logBefore = await readText(path.join(ws, 'log.md'));

  const result = await finish(home, { now: new Date('2026-10-13T09:42:31Z') }); // 42 min 1 s

  assert.equal(result.minutes, 43); // AC-12: rounded up
  const expected = 'detect, research, track, audit preview, publish';
  assert.equal(Array.isArray(result.stages) ? result.stages.join(', ') : result.stages, expected);
  assert.deepEqual(await appended(ws, logBefore), [`- 2026-10-13 09:42 UTC · run · 43 min · ${expected}`]); // AC-12
  assert.equal(await exists(lockPath(ws)), false); // AC-12
});

test('finish of a run that left no stage line logs one minute and ничего не сделано in Russian', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, {
    config: { ui_locale: 'ru' },
    lock: { pid: RUN_ID, startedAt: '2026-10-13T09:00:30.000Z' },
    log: [line(new Date('2026-10-13T08:59:00Z'), 'track'), line(new Date('2026-10-13T09:00:00Z'), 'run', 'x')],
  });
  const logBefore = await readText(path.join(ws, 'log.md'));

  const result = await finish(home, { now: new Date('2026-10-13T09:00:40Z') }); // 10 s

  assert.equal(result.minutes, 1); // AC-12: minimum 1
  assert.deepEqual(await appended(ws, logBefore), ['- 2026-10-13 09:00 UTC · run · 1 мин · ничего не сделано']); // AC-12, EC-4
  assert.equal(await exists(lockPath(ws)), false);
});

test('finish with no elapsed time in English logs 1 min · nothing done', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { lock: { pid: RUN_ID, startedAt: NOW.toISOString() } });

  const result = await finish(home, { now: NOW });

  assert.equal(result.minutes, 1); // AC-12
  assert.deepEqual(await appended(ws, ''), ['- 2026-10-13 09:00 UTC · run · 1 min · nothing done']); // AC-12, EC-4
});

test('CLI finish --run <holder> logs the run line, releases the lock and exits 0', async (t) => {
  const home = await tempHome(t);
  const startedAt = new Date(Date.now() - 5 * MIN);
  const ws = await seed(home, {
    lock: { pid: RUN_ID, startedAt: startedAt.toISOString() },
    log: [line(new Date(startedAt.getTime() + MIN), 'track')],
  });

  const { code } = await runCli(['finish', '--site', SITE, '--run', RUN_ID], home);

  assert.equal(code, 0); // AC-12
  assert.equal(await exists(lockPath(ws)), false);
  const lines = (await readText(path.join(ws, 'log.md'))).split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · run · ([5-9]) min · track$/); // AC-12
});

// ─── Errors ─────────────────────────────────────────────────────────────

test('finish with an id that is not the holder fails RUN_NOT_HOLDER and changes nothing', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { lock: { pid: OTHER_ID, startedAt: NOW.toISOString() }, log: [line(NOW, 'track')] });
  const lockBefore = await readFile(lockPath(ws), 'utf8');
  const logBefore = await readText(path.join(ws, 'log.md'));

  await assert.rejects(async () => finish(home, { now: NOW, runId: RUN_ID }), (err) => err.code === 'RUN_NOT_HOLDER'); // ERR-1

  assert.equal(await readFile(lockPath(ws), 'utf8'), lockBefore);
  assert.equal(await readText(path.join(ws, 'log.md')), logBefore);

  const cli = await runCli(['finish', '--site', SITE, '--run', RUN_ID], home);
  assert.equal(cli.code, 1); // ERR-1
  assert.match(cli.stderr, /^RUN_NOT_HOLDER: \S/m);
  assert.equal(await readFile(lockPath(ws), 'utf8'), lockBefore);
});

test('finish with no lock fails RUN_NOT_HOLDER', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home);

  await assert.rejects(async () => finish(home, { now: NOW, runId: RUN_ID }), (err) => err.code === 'RUN_NOT_HOLDER'); // ERR-1
  assert.equal(await readText(path.join(ws, 'log.md')), '');

  const cli = await runCli(['finish', '--site', SITE, '--run', RUN_ID], home);
  assert.equal(cli.code, 1); // ERR-1
  assert.match(cli.stderr, /^RUN_NOT_HOLDER: \S/m);
});

test('start without config.json fails RUN_NO_CONFIG and leaves no lock', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: null });

  await assert.rejects(async () => start(home), (err) => err.code === 'RUN_NO_CONFIG'); // ERR-1
  assert.equal(await exists(lockPath(ws)), false);

  const cli = await runCli(['start', '--site', SITE], home);
  assert.equal(cli.code, 1); // ERR-1
  assert.match(cli.stderr, /^RUN_NO_CONFIG: \S/m);
  assert.equal(cli.stdout, '');
  assert.equal(await exists(lockPath(ws)), false);
});

test('CLI usage errors exit 2 without touching the workspace', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home);

  for (const args of [[], ['start'], ['finish', '--site', SITE], ['finish', '--run', RUN_ID], ['stop', '--site', SITE]]) {
    const { code } = await runCli(args, home);
    assert.equal(code, 2, `args ${JSON.stringify(args)}`); // ERR-1
  }
  assert.equal(await exists(lockPath(ws)), false);
  assert.equal(await exists(path.join(ws, 'log.md')), false);
});

// ─── Lock lifetime, improve on a new snapshot, run strings ─────────────────
// Readings pinned here:
// - snapshots are the files in <workspace>/data named exactly
//   track-YYYY-MM-DD.json; the newest is the greatest date in the name;
// - the snapshot an improve line names is the first track-YYYY-MM-DD.json in
//   its message; improve lines are compared by their time, newest wins;
// - a start that failed leaves neither the lock nor any `.run.lock*` file.

const later = (ms, from = NOW) => new Date(from.getTime() + ms);
const lockLeftovers = async (ws) => (await readdir(ws)).filter((n) => n.includes('.run.lock'));

// Writes data/<name> for each name, in the order given (names are not sorted).
async function snapshots(ws, names) {
  await mkdir(path.join(ws, 'data'), { recursive: true });
  for (const name of names) await writeFile(path.join(ws, 'data', name), '{}\n');
}

async function failedStartReleasesLock(t, { breakWorkspace, fixWorkspace, code }) {
  const home = await tempHome(t);
  const ws = await seed(home, { log: [line(ago(DAY), 'track')] });
  await breakWorkspace(ws);

  await assert.rejects(async () => start(home), (err) => {
    assert.equal(err.code, code);
    return true;
  });
  assert.equal(await exists(lockPath(ws)), false, 'the failed start must release its lock');
  assert.deepEqual(await lockLeftovers(ws), []);

  await fixWorkspace(ws);
  const logBefore = await readText(path.join(ws, 'log.md'));
  const next = await start(home, { now: later(MIN), random: () => OTHER_ID });
  assert.equal(next.busy, false);
  assert.equal(next.runId, OTHER_ID);
  assert.equal(next.lines[0], `run ${OTHER_ID}`);
  assert.match(next.lines[1], /^(due|hold|skip) track — /); // no takeover line between the id and the stages
  assert.equal((await readLock(ws)).pid, OTHER_ID);
  const logged = await appended(ws, logBefore);
  assert.deepEqual(logged.filter((l) => / · run · /.test(l)), []);
}

test('a start that fails on a pages.json that does not parse releases the lock, and the next start takes it at once without a takeover', async (t) => {
  await failedStartReleasesLock(t, {
    breakWorkspace: (ws) => writeFile(path.join(ws, 'pages.json'), '{'),
    fixWorkspace: (ws) => writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages: [] })),
    code: 'WS_BAD_JSON',
  });
});

test('a start that fails on a malformed clusters.csv releases the lock, and the next start takes it at once without a takeover', async (t) => {
  const csv = (ws) => path.join(ws, 'research', 'clusters.csv');
  await failedStartReleasesLock(t, {
    breakWorkspace: async (ws) => {
      await mkdir(path.join(ws, 'research'), { recursive: true });
      await writeFile(csv(ws), `${CLUSTERS_HEADER}\n"a,info,guide,3,3,2,1,\n`);
    },
    fixWorkspace: (ws) => writeFile(csv(ws), `${CLUSTERS_HEADER}\na,info,guide,3,3,2,1,да\n`),
    code: 'CSV_UNTERMINATED_QUOTE',
  });
});

const CORRUPT_HOLDERS = ['{}', '42', 'null', '{"pid":"x"}', '{"pid":"x","startedAt":"garbage"}'];

test('a lock whose holder has no parseable startedAt is taken over as a corrupt lock, never busy', async (t) => {
  for (const holder of CORRUPT_HOLDERS) {
    const home = await tempHome(t);
    const ws = await seed(home, { lock: holder });

    let result;
    try {
      result = await start(home);
    } catch (err) {
      assert.fail(`lock ${holder}: start threw ${err.name}: ${err.message}`);
    }

    assert.equal(result.busy, false, `lock ${holder}`);
    assert.equal(result.runId, RUN_ID, `lock ${holder}`);
    assert.deepEqual(result.lines.slice(0, 2), [`run ${RUN_ID}`, 'took over a corrupt lock'], `lock ${holder}`);
    assert.deepEqual(await readLock(ws), { pid: RUN_ID, startedAt: '2026-10-13T09:00:00.000Z', due: FRESH_DUE }, `lock ${holder}`);
    assert.deepEqual(await appended(ws, ''), ['- 2026-10-13 09:00 UTC · run · took over a corrupt lock'], `lock ${holder}`);
  }

  const ru = await tempHome(t);
  const ruWs = await seed(ru, { config: { ui_locale: 'ru' }, lock: '{"pid":"x","startedAt":"garbage"}' });
  const ruResult = await start(ru);
  assert.equal(ruResult.lines[1], 'снял повреждённую блокировку');
  assert.deepEqual(await appended(ruWs, ''), ['- 2026-10-13 09:00 UTC · run · снял повреждённую блокировку']);
});

test('an empty lock file is taken over as a corrupt lock', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { lock: '' });
  assert.equal((await readFile(lockPath(ws))).length, 0);

  const result = await start(home);

  assert.equal(result.busy, false);
  assert.deepEqual(result.lines.slice(0, 2), [`run ${RUN_ID}`, 'took over a corrupt lock']);
  assert.deepEqual(await readLock(ws), { pid: RUN_ID, startedAt: '2026-10-13T09:00:00.000Z', due: FRESH_DUE });
  assert.deepEqual(await appended(ws, ''), ['- 2026-10-13 09:00 UTC · run · took over a corrupt lock']);
});

test('finish by the holder still logs, returns its minutes and stages, and releases the lock leaving no lock file behind', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, {
    lock: { pid: RUN_ID, startedAt: NOW.toISOString() },
    log: [line(later(2 * MIN), 'track')],
  });
  const logBefore = await readText(path.join(ws, 'log.md'));

  const result = await finish(home, { now: later(10 * MIN) });

  assert.deepEqual(result, { minutes: 10, stages: ['track'] });
  assert.deepEqual(await appended(ws, logBefore), ['- 2026-10-13 09:10 UTC · run · 10 min · track']);
  assert.deepEqual(await lockLeftovers(ws), []);
});

// A run whose publish pass changed nothing left two lines: publish's and the run's.
test('a quiet publish pass inside a run folds into the run line, so the run logs one line with its minutes', async (t) => {
  const { foldIntoRun } = await import('../scripts/lib/workspace.mjs');
  const home = await tempHome(t);
  const ws = await seed(home, { lock: { pid: RUN_ID, startedAt: NOW.toISOString(), due: ['publish'] } });
  const logBefore = await readText(path.join(ws, 'log.md'));

  assert.equal(await foldIntoRun(ws, { stage: 'publish', message: 'checked 3 · merged 3 · live 3 · submitted 0 · indexed 0 · waiting 0' }, { now: later(MIN), staleMs: 3 * HOUR }), true);
  await finish(home, { now: later(4 * MIN) });

  assert.deepEqual(await appended(ws, logBefore), ['- 2026-10-13 09:04 UTC · run · 4 min · publish: checked 3 · merged 3 · live 3 · submitted 0 · indexed 0 · waiting 0']);
  assert.deepEqual(await lockLeftovers(ws), []);

  // No lock, or a stale one: nothing is folded and the caller logs its own line.
  const none = await tempHome(t);
  const noneWs = await seed(none);
  assert.equal(await foldIntoRun(noneWs, { stage: 'publish', message: 'x' }, { now: NOW, staleMs: 3 * HOUR }), false);
  const stale = await tempHome(t);
  const staleWs = await seed(stale, { lock: { pid: RUN_ID, startedAt: NOW.toISOString() } });
  assert.equal(await foldIntoRun(staleWs, { stage: 'publish', message: 'x' }, { now: later(4 * HOUR), staleMs: 3 * HOUR }), false);
});

test('a start that fails after taking the lock releases it, and when that release fails too the start\'s own error propagates', async (t) => {
  // Control: the same failure with a writable workspace releases the lock.
  const control = await tempHome(t);
  const controlWs = await seed(control);
  await writeFile(path.join(controlWs, 'pages.json'), '{');
  await assert.rejects(async () => start(control), (err) => err.code === 'WS_BAD_JSON');
  assert.equal(await exists(lockPath(controlWs)), false, 'control: the failed start must release its lock');

  // pages.json is a FIFO: start blocks reading it while it holds the lock, the
  // workspace turns read-only, then `{` arrives. The release cannot remove the
  // lock (EACCES), and the error that propagates is still WS_BAD_JSON.
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-run-'));
  const ws = wsDir(home);
  t.after(async () => {
    await chmod(ws, 0o755).catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  await seed(home);
  const fifo = path.join(ws, 'pages.json');
  execFileSync('mkfifo', [fifo]);

  const writer = open(fifo, 'w'); // settles once start opens pages.json
  const run = start(home).then(() => null, (err) => err);
  let fh = null;
  try {
    fh = await Promise.race([
      writer,
      run.then((err) => {
        throw new Error(`start settled before it read pages.json: ${err?.code ?? 'no error'}`);
      }),
    ]);
    assert.deepEqual(await readLock(ws), { pid: RUN_ID, startedAt: '2026-10-13T09:00:00.000Z' });
    await chmod(ws, 0o555);
    await fh.writeFile('{');
    await fh.close();
    fh = null;

    const err = await run;
    assert.ok(err instanceof Error, 'start must reject');
    assert.equal(err.code, 'WS_BAD_JSON');
  } finally {
    if (fh) await fh.close();
    try {
      closeSync(openSync(fifo, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)); // frees a writer still waiting
    } catch {
      // nothing waits
    }
    writer.then((h) => h.close(), () => {});
    await chmod(ws, 0o755);
  }
  assert.deepEqual(await readLock(ws), { pid: RUN_ID, startedAt: '2026-10-13T09:00:00.000Z' }); // the failed release left it whole
});

// A workspace where track is not due (last track a day ago).
const FRESH_TRACK = [line(ago(DAY), 'track', 'report reports/y.md')];

test('improve is due on a snapshot newer than the one the latest improve line names, and the reason names it', async (t) => {
  const log = [line(ago(2 * DAY), 'improve', '2 fixes · track-2026-10-05.json'), ...FRESH_TRACK];
  const files = ['track-2026-10-12.json', 'track-2026-10-05.json', 'track-2026-11-30.json.tmp', 'notes-2026-12-01.json'];

  const en = await tempHome(t);
  await snapshots(await seed(en, { log }), files);
  const r = await start(en);
  assert.equal(statusOf(r, 'track'), 'skip');
  assert.deepEqual(entry(r, 'improve'), { stage: 'improve', status: 'due', reason: 'new snapshot track-2026-10-12.json' });
  assert.equal(r.lines.includes('due improve — new snapshot track-2026-10-12.json'), true);

  const ru = await tempHome(t);
  await snapshots(await seed(ru, { config: { ui_locale: 'ru' }, log }), files);
  assert.deepEqual(entry(await start(ru), 'improve'), { stage: 'improve', status: 'due', reason: 'новый срез track-2026-10-12.json' });
});

test('improve is due when a snapshot exists and no improve line names one', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { log: [line(ago(2 * DAY), 'improve', '2 fixes'), ...FRESH_TRACK] });
  await snapshots(ws, ['track-2026-10-12.json']);

  assert.deepEqual(entry(await start(home), 'improve'), { stage: 'improve', status: 'due', reason: 'new snapshot track-2026-10-12.json' });
});

test('improve skips when the latest improve line names the newest snapshot, even after a newer track line that found no data', async (t) => {
  const ru = await tempHome(t);
  const ruWs = await seed(ru, {
    config: { ui_locale: 'ru' },
    log: [
      line(ago(9 * DAY), 'improve', '1 исправление · track-2026-10-05.json'),
      line(ago(2 * DAY), 'improve', '3 исправления · track-2026-10-12.json'),
      line(ago(DAY), 'track', 'GSC нет данных — не подключено'),
    ],
  });
  await snapshots(ruWs, ['track-2026-10-05.json', 'track-2026-10-12.json']);
  const r = await start(ru);
  assert.equal(statusOf(r, 'track'), 'skip');
  assert.deepEqual(entry(r, 'improve'), { stage: 'improve', status: 'skip', reason: 'нового среза нет' });

  const en = await tempHome(t);
  const enWs = await seed(en, {
    log: [line(ago(2 * DAY), 'improve', '3 fixes · track-2026-10-12.json'), line(ago(DAY), 'track', 'GSC no data — not connected')],
  });
  await snapshots(enWs, ['track-2026-10-12.json']);
  assert.deepEqual(entry(await start(en), 'improve'), { stage: 'improve', status: 'skip', reason: 'no new snapshot' });

  // Near miss: an OLDER improve line named the newest snapshot, the latest one names an older snapshot.
  const olderNamed = await tempHome(t);
  const olderWs = await seed(olderNamed, {
    log: [
      line(ago(9 * DAY), 'improve', '3 fixes · track-2026-10-12.json'),
      line(ago(2 * DAY), 'improve', '1 fix · track-2026-10-05.json'),
      ...FRESH_TRACK,
    ],
  });
  await snapshots(olderWs, ['track-2026-10-05.json', 'track-2026-10-12.json']);
  assert.deepEqual(entry(await start(olderNamed), 'improve'), { stage: 'improve', status: 'due', reason: 'new snapshot track-2026-10-12.json' });
});

test('the snapshot an improve line names is the first track-YYYY-MM-DD.json in its message', async (t) => {
  const firstIsNewest = await tempHome(t);
  const ws1 = await seed(firstIsNewest, {
    log: [line(ago(2 * DAY), 'improve', 'decay vs track-2026-10-12.json · earlier track-2026-10-05.json'), ...FRESH_TRACK],
  });
  await snapshots(ws1, ['track-2026-10-05.json', 'track-2026-10-12.json']);
  assert.deepEqual(entry(await start(firstIsNewest), 'improve'), { stage: 'improve', status: 'skip', reason: 'no new snapshot' });

  const firstIsOlder = await tempHome(t);
  const ws2 = await seed(firstIsOlder, {
    log: [line(ago(2 * DAY), 'improve', 'decay vs track-2026-10-05.json · next track-2026-10-12.json'), ...FRESH_TRACK],
  });
  await snapshots(ws2, ['track-2026-10-05.json', 'track-2026-10-12.json']);
  assert.deepEqual(entry(await start(firstIsOlder), 'improve'), { stage: 'improve', status: 'due', reason: 'new snapshot track-2026-10-12.json' });
});

test('with no snapshot at all and track not due, improve skips as no new snapshot in both languages', async (t) => {
  const en = await tempHome(t);
  await seed(en, { log: [line(ago(3 * DAY), 'improve', '2 fixes'), ...FRESH_TRACK] });
  assert.deepEqual(entry(await start(en), 'improve'), { stage: 'improve', status: 'skip', reason: 'no new snapshot' });

  const ru = await tempHome(t);
  await seed(ru, { config: { ui_locale: 'ru' }, log: FRESH_TRACK });
  assert.deepEqual(entry(await start(ru), 'improve'), { stage: 'improve', status: 'skip', reason: 'нового среза нет' });
});

test('when track is due, improve is due for that reason even if the newest snapshot was already improved', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, {
    config: { ui_locale: 'ru' },
    log: [line(ago(10 * DAY), 'track'), line(ago(DAY), 'improve', '2 исправления · track-2026-10-12.json')],
  });
  await snapshots(ws, ['track-2026-10-12.json']);

  const r = await start(home);
  assert.equal(statusOf(r, 'track'), 'due');
  assert.deepEqual(entry(r, 'improve'), { stage: 'improve', status: 'due', reason: 'track в этом запуске' });
});

test('the open-PR hold agrees with its count in both languages', async (t) => {
  const plan = planText(['- [ ] a · guide · "a"']);
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://example.com/blog/p${i}`, source: 'machine', state: 'pr' }));
  const cases = [
    ['en', 1, 'holding — 1 PR awaits a decision'],
    ['en', 2, 'holding — 2 PRs await a decision'],
    ['en', 5, 'holding — 5 PRs await a decision'],
    ['ru', 1, 'держу — ждёт решения 1 PR'],
    ['ru', 2, 'держу — ждут решения 2 PR'],
    ['ru', 5, 'держу — ждут решения 5 PR'],
    ['ru', 21, 'держу — ждёт решения 21 PR'],
  ];
  for (const [ui_locale, n, reason] of cases) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale, caps: { open_prs: n } }, plan, pages: rows(n) });
    const r = await start(home);
    assert.deepEqual(entry(r, 'write'), { stage: 'write', status: 'hold', reason }, `${ui_locale} ${n}`);
    assert.equal(r.lines.includes(`hold write — ${reason}`), true, `${ui_locale} ${n}`);
  }
});

const isoDay = (date) => date.toISOString().slice(0, 10);

// ─── A basic site (references/run.md, «A basic site»; references/basic.md, «Afterwards») ───

test('on mode basic, research, strategy and write are skipped as basic mode, even with research 90+ days old, unmarked clusters and an idea in the plan', async (t) => {
  const clusters = [CLUSTERS_HEADER, 'a,info,guide,3,3,2,1,', 'b,info,guide,3,3,2,1,'].join('\n') + '\n';
  const plan = planText(['- [ ] a · guide · "a"']);
  const log = [line(ago(200 * DAY), 'research full', 'clusters 12')];
  for (const [ui_locale, reason] of [['en', 'basic mode'], ['ru', 'базовый режим']]) {
    const home = await tempHome(t);
    await seed(home, { config: { ui_locale, mode: 'basic' }, log, clusters, plan });
    const r = await start(home);
    for (const stage of ['research', 'strategy', 'write']) {
      assert.deepEqual(entry(r, stage), { stage, status: 'skip', reason }, `${ui_locale} ${stage}`);
      assert.equal(r.lines.includes(`skip ${stage} — ${reason}`), true, `${ui_locale} ${stage} line`);
    }
  }
});

test('on mode basic, track, improve, publish and audit keep their own rules', async (t) => {
  const home = await tempHome(t);
  const pages = [{ url: 'https://cards.example.com/blog/a', source: 'machine', state: 'live' }];
  await seed(home, { config: { ui_locale: 'en', mode: 'basic' }, log: [line(ago(7 * DAY), 'track'), line(ago(31 * DAY), 'audit')], pages });
  const r = await start(home);
  assert.deepEqual(r.due.map((d) => d.stage), STAGES);
  assert.deepEqual(entry(r, 'track'), { stage: 'track', status: 'due', reason: isoDay(ago(7 * DAY)) });
  assert.deepEqual(entry(r, 'improve'), { stage: 'improve', status: 'due', reason: 'track runs in this run' });
  assert.deepEqual(entry(r, 'publish'), { stage: 'publish', status: 'due', reason: 'live 1' });
  assert.deepEqual(entry(r, 'audit'), { stage: 'audit', status: 'due', reason: isoDay(ago(31 * DAY)) });
});

// The recorded basic PR (basic.json, references/basic.md §2): publish --basic merges it after
// the owner's «ок», then checks its pages after the deploy. An open PR is due on every run,
// because only gh tells whether the owner said «ок» in it; a verified or closed one is done.
test('on mode basic, a recorded basic PR makes publish due until its pages are verified: open → pr 1, merged → merged 1', async (t) => {
  const basic = { pr: 'https://github.com/acme/web/pull/7', head: 'b'.repeat(40), recorded_at: ago(DAY).toISOString(), urls: ['https://cards.example.com/'] };
  for (const [extra, reason] of [[{}, 'pr 1'], [{ merged: { commit: 'c'.repeat(40), at: ago(HOUR).toISOString(), by: 'agent' } }, 'merged 1']]) {
    const home = await tempHome(t);
    const ws = await seed(home, { config: { ui_locale: 'en', mode: 'basic' }, log: QUIET_LOG });
    await writeFile(path.join(ws, 'basic.json'), JSON.stringify({ ...basic, ...extra }));
    assert.deepEqual(entry(await start(home), 'publish'), { stage: 'publish', status: 'due', reason }, reason);
  }
  for (const extra of [{ merged: { commit: 'c'.repeat(40), at: ago(HOUR).toISOString(), by: 'agent' }, verified_at: ago(HOUR).toISOString() }, { closed_at: ago(HOUR).toISOString() }]) {
    const home = await tempHome(t);
    const ws = await seed(home, { config: { ui_locale: 'en', mode: 'basic' }, log: QUIET_LOG });
    await writeFile(path.join(ws, 'basic.json'), JSON.stringify({ ...basic, ...extra }));
    assert.notEqual(entry(await start(home), 'publish').status, 'due', JSON.stringify(extra));
  }
  // The content system has no basic PR to merge.
  const system = await tempHome(t);
  const ws = await seed(system, { config: { ui_locale: 'en' }, log: QUIET_LOG });
  await writeFile(path.join(ws, 'basic.json'), JSON.stringify(basic));
  assert.notEqual(entry(await start(system), 'publish').status, 'due');
});

test('on mode basic with track and audit fresh, nothing is due and the log line carries no held stage', async (t) => {
  const home = await tempHome(t);
  const clusters = [CLUSTERS_HEADER, 'a,info,guide,3,3,2,1,'].join('\n') + '\n';
  const ws = await seed(home, { config: { ui_locale: 'ru', mode: 'basic' }, log: QUIET_LOG, clusters });
  const logBefore = await readText(path.join(ws, 'log.md'));

  const r = await start(home);

  assert.equal(r.due.some((d) => d.status !== 'skip'), false);
  assert.equal(await exists(lockPath(ws)), false);
  assert.deepEqual(await appended(ws, logBefore), ['- 2026-10-13 09:00 UTC · run · ничего не нужно']);
});

test('a missing mode, mode system or any other value reads as system: research --full is due after 90 days', async (t) => {
  for (const config of [{ ui_locale: 'en' }, { ui_locale: 'en', mode: 'system' }, { ui_locale: 'en', mode: 'Basic' }, { ui_locale: 'en', mode: true }]) {
    const home = await tempHome(t);
    await seed(home, { config, log: [line(ago(90 * DAY + MIN), 'research full')] });
    const e = entry(await start(home), 'research');
    assert.equal(e.status, 'due', JSON.stringify(config));
    assert.match(e.reason, /--full/);
  }
});


// ─── Finish waits for write (Example Books gate, 2026-11-29) ───────────────────
// Runs 1 and 2 called finish while the write stage's reviewer was still out:
// the lock was released and a second run could have started. start records
// the due stages in the lock; finish refuses while a due write has logged
// neither a PR line nor a hold line since the run started.

const PLAN_ONE = planText(['- [ ] ser-vs-estar · guide · «ser vs estar»']);

async function startWithWrite(home) {
  const ws = await seed(home, { plan: PLAN_ONE, log: [...QUIET_LOG] });
  const result = await start(home);
  assert.equal(statusOf(result, 'write'), 'due');
  return ws;
}

async function appendLine(ws, text) {
  await writeFile(path.join(ws, 'log.md'), `${await readText(path.join(ws, 'log.md'))}${text}\n`);
}

test('start records the due stages in the lock; with write due, finish before any write line fails RUN_STAGE_OPEN: write and changes nothing', async (t) => {
  const home = await tempHome(t);
  const ws = await startWithWrite(home);
  assert.deepEqual((await readLock(ws)).due, ['write']);
  // A progress note names no PR and is no hold: the stage is still open.
  await appendLine(ws, line(later(2 * MIN), 'write', 'ser-vs-estar — draft built, awaiting cross-check'));
  const lockBefore = await readFile(lockPath(ws), 'utf8');
  const logBefore = await readText(path.join(ws, 'log.md'));

  await assert.rejects(
    async () => finish(home, { now: later(10 * MIN) }),
    (err) => err.code === 'RUN_STAGE_OPEN' && /write/.test(err.message) && /--force/.test(err.message),
  );
  assert.equal(await readFile(lockPath(ws), 'utf8'), lockBefore);
  assert.equal(await readText(path.join(ws, 'log.md')), logBefore);
});

test('a write line from before the run started does not close the run\'s write stage', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, {
    plan: PLAN_ONE,
    log: [...QUIET_LOG, line(ago(2 * DAY), 'write', 'p1 · PR https://github.com/acme/site/pull/1 · рубрика 8/8')], // last week
  });
  assert.equal(statusOf(await start(home), 'write'), 'due');
  await assert.rejects(async () => finish(home, { now: later(5 * MIN) }), (err) => err.code === 'RUN_STAGE_OPEN');
  assert.equal(await exists(lockPath(ws)), true);
});

test('finish passes once the run\'s write logged a PR line, a hold line for a page or for the stage, or a dropped page', async (t) => {
  const closers = [
    'ser-vs-estar · PR https://github.com/acme/site/pull/7 · рубрика 7/8',
    'ser-vs-estar · hold: PR_PUSH_FAILED twice',
    'hold: no other model reachable',
    'ser-vs-estar · dropped: PR_NOTHING, nothing to change',
  ];
  for (const message of closers) {
    const home = await tempHome(t);
    const ws = await startWithWrite(home);
    await appendLine(ws, line(later(3 * MIN), 'write', message));
    const result = await finish(home, { now: later(10 * MIN) });
    assert.deepEqual(result.stages, ['write'], message);
    assert.equal(await exists(lockPath(ws)), false, message);
  }
});

test('finish --force releases a run whose write is still open, and logs it as usual', async (t) => {
  const home = await tempHome(t);
  const ws = await startWithWrite(home);
  const { runFinish } = await load();
  const result = await runFinish({ site: SITE, home, env: {}, now: later(10 * MIN), runId: RUN_ID, force: true });
  assert.equal(result.minutes, 10);
  assert.equal(await exists(lockPath(ws)), false);
  const logged = (await readText(path.join(ws, 'log.md'))).trim().split('\n').at(-1);
  assert.equal(logged, '- 2026-10-13 09:10 UTC · run · 10 min · nothing done · forced: write open');
});

test('finish --force with every stage closed logs no forced mark', async (t) => {
  const home = await tempHome(t);
  const ws = await startWithWrite(home);
  await appendLine(ws, line(later(3 * MIN), 'write', 'ser-vs-estar · PR https://github.com/acme/site/pull/7 · рубрика 7/8'));
  const { runFinish } = await load();
  await runFinish({ site: SITE, home, env: {}, now: later(10 * MIN), runId: RUN_ID, force: true });
  const logged = (await readText(path.join(ws, 'log.md'))).trim().split('\n').at(-1);
  assert.equal(logged, '- 2026-10-13 09:10 UTC · run · 10 min · write');
});

test('a run with write not due finishes without a write line', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home); // write holds on an empty plan
  const result = await start(home);
  assert.equal(statusOf(result, 'write'), 'hold');
  await finish(home, { now: later(5 * MIN) });
  assert.equal(await exists(lockPath(ws)), false);
});

test('CLI finish: RUN_STAGE_OPEN exits 1 and keeps the lock; --force exits 0 and releases it', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { plan: PLAN_ONE, log: [...QUIET_LOG] });
  const started = await runCli(['start', '--site', SITE], home);
  assert.equal(started.code, 0);
  const id = outLines(started.stdout)[0].slice(4);
  assert.ok(outLines(started.stdout).some((l) => l.startsWith('due write')), started.stdout);

  const refused = await runCli(['finish', '--site', SITE, '--run', id], home);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^RUN_STAGE_OPEN: \S/m);
  assert.equal(await exists(lockPath(ws)), true);

  const forced = await runCli(['finish', '--site', SITE, '--run', id, '--force'], home);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(await exists(lockPath(ws)), false);
});

// Review round on the gate fixes: a hold or dropped reason that names a PR is
// still a hold. It never counts toward the week, and it still closes the page.
const PR_NAMING_HOLDS = [
  'a · hold: waiting for PR https://github.com/o/r/pull/7 review',
  'b · dropped: same as PR o/r#9',
  'hold: PR https://github.com/o/r/pull/8 open',
];

test('a hold or dropped line that names a PR counts 0 toward the weekly cap and still closes the write stage', async (t) => {
  const { weeklyWrites, closesWrite } = await load();
  const entries = PR_NAMING_HOLDS.map((message) => ({ at: NOW, stage: 'write', message }));
  assert.equal(weeklyWrites(entries, ago(DAY)), 0);
  for (const m of PR_NAMING_HOLDS) assert.equal(closesWrite(m), true, m);

  // Through start: a PR-naming hold earlier this week leaves the weekly cap of 1 untouched.
  const home = await tempHome(t);
  await seed(home, { plan: PLAN_ONE, log: [...QUIET_LOG, line(ago(HOUR), 'write', PR_NAMING_HOLDS[0])] });
  assert.equal(statusOf(await start(home), 'write'), 'due');
});

const PLAN_THREE = planText(['- [ ] a · guide · «a»', '- [ ] b · guide · «b»', '- [ ] c · guide · «c»']);

async function startWithThree(home) {
  const ws = await seed(home, { config: { ui_locale: 'en', caps: { pages_per_week: 3 } }, plan: PLAN_THREE, log: [...QUIET_LOG] });
  const result = await start(home);
  assert.match(entry(result, 'write').reason, /up to 3 pages/);
  return ws;
}

test('start records how many write pages are due; finish waits for that many closing lines, or one stage-level hold', async (t) => {
  const pr = (id, n) => `${id} · PR https://github.com/acme/site/pull/${n} · рубрика 7/8`;

  const home = await tempHome(t);
  const ws = await startWithThree(home);
  assert.equal((await readLock(ws)).write_pages, 3);
  await appendLine(ws, line(later(2 * MIN), 'write', pr('a', 1)));
  await assert.rejects(async () => finish(home, { now: later(5 * MIN) }), (err) => err.code === 'RUN_STAGE_OPEN' && /1 of 3/.test(err.message));
  await appendLine(ws, line(later(3 * MIN), 'write', 'b · hold: PR_GH_FAILED twice, PR https://github.com/acme/site/pull/2 not opened'));
  await assert.rejects(async () => finish(home, { now: later(5 * MIN) }), (err) => err.code === 'RUN_STAGE_OPEN' && /2 of 3/.test(err.message));
  await appendLine(ws, line(later(4 * MIN), 'write', 'c · dropped: PR_NOTHING'));
  await finish(home, { now: later(5 * MIN) });
  assert.equal(await exists(lockPath(ws)), false);

  // A stage-level hold ends the stage whatever the count.
  const home2 = await tempHome(t);
  const ws2 = await startWithThree(home2);
  await appendLine(ws2, line(later(2 * MIN), 'write', pr('a', 1)));
  await appendLine(ws2, line(later(3 * MIN), 'write', 'hold: no other model reachable'));
  await finish(home2, { now: later(5 * MIN) });
  assert.equal(await exists(lockPath(ws2)), false);
});

test('finish counts closed pages, not closing lines: a page that logs its PR again after a revision is one page', async (t) => {
  const home = await tempHome(t);
  const ws = await startWithThree(home);
  for (const [m, at] of [['a · PR https://github.com/acme/site/pull/1 · рубрика 6/8', 2], ['a · PR https://github.com/acme/site/pull/1 · рубрика 8/8', 3], ['b · PR https://github.com/acme/site/pull/2 · рубрика 7/8', 4]]) {
    await appendLine(ws, line(later(at * MIN), 'write', m));
  }
  await assert.rejects(async () => finish(home, { now: later(5 * MIN) }), (err) => err.code === 'RUN_STAGE_OPEN' && /2 of 3/.test(err.message));
});

test('a lock with write due but no page count waits for one closing line', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { lock: { pid: RUN_ID, startedAt: NOW.toISOString(), due: ['write'] } });
  await assert.rejects(async () => finish(home, { now: later(5 * MIN) }), (err) => err.code === 'RUN_STAGE_OPEN');
  await appendLine(ws, line(later(2 * MIN), 'write', 'a · PR https://github.com/acme/site/pull/1 · рубрика 7/8'));
  await finish(home, { now: later(5 * MIN) });
  assert.equal(await exists(lockPath(ws)), false);
});

test('an old lock with no due field ({ pid, startedAt }) finishes without any write line', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { plan: PLAN_ONE, lock: { pid: RUN_ID, startedAt: NOW.toISOString() }, log: [line(later(MIN), 'track')] });
  const result = await finish(home, { now: later(5 * MIN) });
  assert.deepEqual(result.stages, ['track']);
  assert.equal(await exists(lockPath(ws)), false);
});

// ─── Revisions from PR comments ───

test('a PR comment publish marked as revise makes write due first, even at the weekly cap, with an empty plan or the open PRs full', async (t) => {
  const revise = [{ at: '2026-10-12T08:00:00Z', author: 'ana', body: 'Add Kindle.', url: 'https://github.com/acme/site/pull/1#issuecomment-1' }];
  const row = (n, extra = {}) => ({ url: `https://cards.example.com/blog/p${n}`, page_id: `p${n}`, source: 'machine', state: 'pr', pr: `https://github.com/acme/site/pull/${n}`, ...extra });

  const capped = await tempHome(t);
  await seed(capped, { log: [written(ago(HOUR))], pages: [row(1, { revise }), row(2)] });
  const r = await start(capped);
  assert.deepEqual(entry(r, 'write'), { stage: 'write', status: 'due', reason: 'a PR comment asks for a revision — 1 page this run' });
  const ws = wsDir(capped);
  assert.equal((await readLock(ws)).write_pages, 1);

  // with room left, the revision comes first and new pages follow
  const room = await tempHome(t);
  await seed(room, { config: { ui_locale: 'ru', caps: { pages_per_week: 2, open_prs: 5 } }, plan: planText(['- [ ] a · guide · "a"']), pages: [row(1, { revise })] });
  const rr = await start(room);
  assert.deepEqual(entry(rr, 'write'), { stage: 'write', status: 'due', reason: 'комментарий в PR просит правку — 1 страница за запуск; есть идея в плане — до 1 страницы за запуск' });
  assert.equal((await readLock(wsDir(room))).write_pages, 2);

  // a closed PR's comments are not revised
  const closed = await tempHome(t);
  await seed(closed, { log: [written(ago(HOUR))], pages: [row(1, { revise, pr_closed: NOW.toISOString() })] });
  assert.equal(statusOf(await start(closed), 'write'), 'hold');
});

// Review round, 2026-11-30: a workspace from before the agent merged has no merge_by, so the
// agent merges now. start tells the owner once, while a PR is open, and never writes merge_by.
test('a workspace without merge_by and with an open PR gets one note merge_by line, logged once; merge_by set or no open PR, none', async (t) => {
  const pages = [{ url: 'https://cards.example.com/blog/p1', page_id: 'p1', source: 'machine', state: 'pr', head: 'c'.repeat(40) }];
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'ru' }, log: QUIET_LOG, pages });
  const first = await start(home);
  const note = first.lines.filter((l) => l.startsWith('note merge_by — '));
  assert.deepEqual(note, ['note merge_by — теперь я мержу PR сам после твоего «ок»; чтобы мержить самому, поставь "merge_by": "owner" в config.json']);
  assert.match(await readText(path.join(ws, 'log.md')), / · run · merge_by · теперь я мержу PR сам/);
  assert.equal(JSON.parse(await readText(path.join(ws, 'config.json'))).merge_by, undefined, 'merge_by is the owner\'s to write');
  await finish(home, { now: new Date(NOW.getTime() + 10 * MIN) });
  const second = await start(home, { now: new Date(NOW.getTime() + DAY) });
  assert.equal(second.lines.some((l) => l.startsWith('note merge_by')), false, 'told once');

  for (const [config, rows] of [[{ ui_locale: 'en', merge_by: 'agent' }, pages], [{ ui_locale: 'en' }, []]]) {
    const other = await tempHome(t);
    await seed(other, { config, log: QUIET_LOG, pages: rows });
    assert.equal((await start(other)).lines.some((l) => l.startsWith('note merge_by')), false, JSON.stringify(config));
  }
});

// ─── Formats (references/strategy.md, «Formats» and «The per-format gate») ───
// When the first page of a format has been live 28 days and URL Inspection says it is not
// indexed, the next page of that format holds and other formats go on; with no inspection
// the gate does not block and start says the check is missing. A workspace whose
// STRATEGY.md predates formats is never blocked: start asks once for the refresh.

const FORMAT_STRATEGY = '# Strategy\n\n## Formats\n\n| # | Format | Pain it answers | What is unique | Leads to the product? | Demand | Decision |\n| --- | --- | --- | --- | --- | --- | --- |\n| 1 | Self-test | quit midway | a sorter | yes | no data | yes |\n\n## Clusters\n\n| # | Cluster | Format | Decision |\n| --- | --- | --- | --- |\n| 1 | quit books | Self-test | yes |\n';
const LEGACY_STRATEGY = '# Strategy\n\n## Clusters\n\n| # | Cluster | Page type | Decision |\n| --- | --- | --- | --- |\n| 1 | quit books | guide | yes |\n';
const FRESH_MAP = '## Numbers that do not hold\n\n- none\n';
const formatPage = (n, format, liveAgo, receipts) => ({
  url: `https://cards.example.com/blog/f${n}`, page_id: `f${n}`, source: 'machine', state: 'live', format,
  live: { at: ago(liveAgo).toISOString() }, ...(receipts ? { receipts } : {}),
});
const NOT_INDEXED = { inspection: { at: ago(DAY).toISOString(), verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed' } };
const INDEXED = { inspection: { at: ago(DAY).toISOString(), verdict: 'PASS', coverageState: 'Submitted and indexed' } };
const formatPlan = planText([
  '- [ ] quit books midway · format “Self-test” · interactive · “why I quit books” · lane A',
  '- [ ] best reader app · format “Living comparison” · comparison · “best reader” · lane A',
]);

async function formatWorkspace(t, { pages, plan = formatPlan, strategy = FORMAT_STRATEGY, map = FRESH_MAP, config = { ui_locale: 'en' }, log = QUIET_LOG } = {}) {
  const home = await tempHome(t);
  const ws = await seed(home, { config, log, pages, plan });
  if (strategy !== null) await writeFile(path.join(ws, 'STRATEGY.md'), strategy);
  if (map !== null) {
    await mkdir(path.join(ws, 'reports'), { recursive: true });
    await writeFile(path.join(ws, 'reports', `${stamp(ago(10 * DAY)).slice(0, 10)}-pain-map.md`), map);
  }
  return { home, ws };
}

test('a format whose first page is live 28 days and not indexed holds its next page; the other format goes on, and start says why', async (t) => {
  // Room for two pages this week: the held format leaves one.
  const { home } = await formatWorkspace(t, { pages: [formatPage(1, 'Self-test', 30 * DAY, NOT_INDEXED)], config: { ui_locale: 'en', caps: { pages_per_week: 2 } } });
  const r = await start(home);
  assert.deepEqual(entry(r, 'write'), { stage: 'write', status: 'due', reason: 'an idea is ready in the plan — up to 1 page this run' });
  const notes = r.lines.filter((l) => l.startsWith('note format — '));
  assert.equal(notes.length, 1, r.lines.join('\n'));
  assert.match(notes[0], /holding the next page of the format «Self-test»: its first page \(https:\/\/cards\.example\.com\/blog\/f1\) has been live since 2026-09-13, and 28 days on Google has not indexed it; other formats go on/);

  // Every idea of a held format: write holds and names it.
  const only = await formatWorkspace(t, { pages: [formatPage(1, 'Self-test', 30 * DAY, NOT_INDEXED)], plan: planText(['- [ ] quit books midway · format “Self-test” · lane A']) });
  assert.deepEqual(entry(await start(only.home), 'write'), { stage: 'write', status: 'hold', reason: 'holding — every idea in the plan is of a format waiting for its first page to be indexed: «Self-test»' });
});

test('the format gate waits 28 days, opens once a page of the format is indexed, and without an inspection does not block and says the check is missing', async (t) => {
  for (const pages of [[formatPage(1, 'Self-test', 20 * DAY, NOT_INDEXED)], [formatPage(1, 'Self-test', 40 * DAY, INDEXED)]]) {
    const { home } = await formatWorkspace(t, { pages, plan: planText(['- [ ] quit books midway · format “Self-test” · lane A']) });
    const r = await start(home);
    assert.equal(statusOf(r, 'write'), 'due');
    assert.equal(r.lines.some((l) => l.startsWith('note format')), false, r.lines.join('\n'));
  }
  const { home, ws } = await formatWorkspace(t, { pages: [formatPage(1, 'Self-test', 40 * DAY)], plan: planText(['- [ ] quit books midway · format “Self-test” · lane A']), config: { ui_locale: 'ru' } });
  const before = await readText(path.join(ws, 'log.md'));
  const r = await start(home);
  assert.equal(statusOf(r, 'write'), 'due');
  const [note] = r.lines.filter((l) => l.startsWith('note format — '));
  assert.match(note, /формат «Self-test»: первая страница \(https:\/\/cards\.example\.com\/blog\/f1\) живёт с 2026-09-03, проверки индекса для неё нет \(URL Inspection не подключена или не ответила\), поэтому следующую страницу формата не держу/);
  assert.deepEqual(await appended(ws, before), [], 'a due run logs nothing at start');
});

test('a workspace whose STRATEGY.md predates formats is not blocked and is asked once for the refresh', async (t) => {
  const plan = planText(['- [ ] quit books midway · guide · “why I quit books” · lane A']);
  const { home, ws } = await formatWorkspace(t, { strategy: LEGACY_STRATEGY, map: null, plan, pages: [formatPage(1, undefined, 40 * DAY, NOT_INDEXED)] });
  const first = await start(home);
  assert.equal(statusOf(first, 'write'), 'due');
  const asks = first.lines.filter((l) => l.startsWith('note strategy — '));
  assert.deepEqual(asks, ['note strategy — the strategy was written without a pain and interest map and without formats. I suggest refreshing it: I build the map and propose formats (about half an hour of my work), and you mark them with the clusters. Weekly runs go on as before']);
  assert.match(await readText(path.join(ws, 'log.md')), / · run · strategy_refresh · the strategy was written without/);
  assert.equal(first.lines.some((l) => l.startsWith('note pain-map')), false, 'the refresh covers the map');
  const { runFinish } = await load();
  await runFinish({ site: SITE, home, env: {}, now: new Date(NOW.getTime() + 10 * MIN), runId: RUN_ID, force: true });
  const second = await start(home, { now: new Date(NOW.getTime() + DAY) });
  assert.equal(second.lines.some((l) => l.startsWith('note strategy')), false, 'asked once');

  // A nothing-due run folds the ask into its one log line.
  const quiet = await formatWorkspace(t, { strategy: LEGACY_STRATEGY, map: null, plan: planText([]), pages: [] });
  const before = await readText(path.join(quiet.ws, 'log.md'));
  const q = await start(quiet.home);
  assert.equal(q.due.some((d) => d.status === 'due'), false, JSON.stringify(q.due));
  const logged = await appended(quiet.ws, before);
  assert.equal(logged.length, 1, logged.join('\n'));
  assert.match(logged[0], /· run · nothing due · holding — plan empty · strategy_refresh · the strategy was written without/);
});

test('with formats in place, a missing or stale pain map is named on every run and never logged; basic mode and a workspace without a strategy hear nothing', async (t) => {
  const missing = await formatWorkspace(t, { map: null, pages: [] });
  const before = await readText(path.join(missing.ws, 'log.md'));
  const r = await start(missing.home);
  assert.deepEqual(r.lines.filter((l) => l.startsWith('note pain-map — ')), ['note pain-map — there is no pain and interest map: the next research --full builds it, outside the weekly budget']);
  assert.equal((await readText(path.join(missing.ws, 'log.md'))).slice(before.length).includes('pain'), false);

  const stale = await formatWorkspace(t, { map: null, pages: [], config: { ui_locale: 'ru' } });
  await mkdir(path.join(stale.ws, 'reports'), { recursive: true });
  await writeFile(path.join(stale.ws, 'reports', '2026-06-01-pain-map.md'), FRESH_MAP);
  const [note] = (await start(stale.home)).lines.filter((l) => l.startsWith('note pain-map — '));
  assert.equal(note, 'note pain-map — карте болей и интересов 134 дня (от 2026-06-01): обновлю её в следующем research --full, в недельный бюджет это не входит');

  for (const opts of [{ map: null, config: { ui_locale: 'en', mode: 'basic' } }, { map: null, strategy: null }, { strategy: LEGACY_STRATEGY, map: null, config: { ui_locale: 'en', mode: 'basic' } }]) {
    const { home } = await formatWorkspace(t, { pages: [], ...opts });
    const lines = (await start(home)).lines;
    assert.equal(lines.some((l) => /^note (pain-map|strategy|format)/.test(l)), false, `${JSON.stringify(opts)}\n${lines.join('\n')}`);
  }
});

// ─── Review round: a stale inspection, plan groups, formats by number ───

test('an inspection taken too early in the first page\'s life does not hold the format, and start says it is old', async (t) => {
  const early = { inspection: { at: ago(38 * DAY).toISOString(), verdict: 'NEUTRAL', coverageState: 'Discovered - currently not indexed' } };
  const { home } = await formatWorkspace(t, { pages: [formatPage(1, 'Self-test', 40 * DAY, early)], plan: planText(['- [ ] quit books midway · format “Self-test” · lane A']) });
  const r = await start(home);
  assert.equal(statusOf(r, 'write'), 'due');
  const [note] = r.lines.filter((l) => l.startsWith('note format — '));
  assert.match(note, /the format «Self-test»: the last index check of its first page \(https:\/\/cards\.example\.com\/blog\/f1\) is from 2026-09-05, too early to judge the 28 days, so the next page of the format is not held; the next publish checks it again/);
});

test('plan lines under a «### Формат «…»» group heading take its format, and a plan line may name the format by its number', async (t) => {
  const grouped = planText(['### Формат «Self-test»', '', '- [ ] quit books midway · interactive · “why I quit books” · lane A', '- [ ] stop reading · interactive · “stop reading” · lane A']);
  const g = await formatWorkspace(t, { pages: [formatPage(1, 'Self-test', 30 * DAY, NOT_INDEXED)], plan: grouped });
  assert.deepEqual(entry(await start(g.home), 'write'), { stage: 'write', status: 'hold', reason: 'holding — every idea in the plan is of a format waiting for its first page to be indexed: «Self-test»' });
  const byNumber = await formatWorkspace(t, { pages: [formatPage(1, 'Self-test', 30 * DAY, NOT_INDEXED)], plan: planText(['- [ ] quit books midway · format “1” · lane A']) });
  assert.deepEqual(entry(await start(byNumber.home), 'write'), { stage: 'write', status: 'hold', reason: 'holding — every idea in the plan is of a format waiting for its first page to be indexed: «Self-test»' });
});
