// Demand run, `serp` subcommand — acceptance tests for scripts/demand.mjs.
//
//   runSerp({ site, home, env, now, yes = false, fetch, apiBase, sleep, file, market })
//     → { estimate, tasks, queries, market, skipped: { recent }, spent, paa }
//
// DataForSEO organic SERP (advanced, live) for each distinct query of a text
// file (one per line; blank lines and `#` comments skipped; case-insensitive
// dedup), in one market from config.json page locales (`market` may be left out
// only when the site has one). The estimate is queries × price_serp (0.00215,
// overridable in config.demand). A query whose research/serp/dfs/<slug>-<hash>.json is
// under 30 days old for the same market is skipped and counted.
//   - Without `yes`: estimate only, nothing sent or written.
//   - With `yes`: the caps and credentials of `volumes`, checked before every
//     request against the higher of the price and the highest cost charged so
//     far; one POST per query to /v3/serp/google/organic/live/advanced with
//     People Also Ask expanded one level; research/serp/dfs/<slug>.json per
//     query; new questions appended to research/serp-paa.csv
//     (query,question,source_url,fetched_at); each charge in spend.json; one log line.
//   - Rejections: DEMAND_NOT_CONFIGURED, DEMAND_NO_FILE, DEMAND_NO_MARKET,
//     DEMAND_NO_CAP, DEMAND_CAP_RUN, DEMAND_CAP_MONTH, DEMAND_NO_CREDENTIALS,
//     DEMAND_AUTH, DEMAND_API.

process.env.TZ = 'America/Los_Angeles';

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { startMockServer } from './helpers/mock-server.mjs';
import { dfsOk, serpResult } from './helpers/dfs-mock.mjs';
import { demandModule, wsDir, workspace, snapshot, exists, logEntries, seams as makeSeams, runCli, cliEnv, tempDir } from './helpers/demand-harness.mjs';

const realFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const runSerp = async (opts) => (await demandModule()).runSerp(opts);
const seams = () => makeSeams(realFetch);

const SITE = 'cards.example.com';
const NOW = new Date('2026-11-29T10:00:00Z');
const NOW_ISO = NOW.toISOString();
const DAY = 86400000;
const LOG_PREFIX = '- 2026-11-29 10:00 UTC · ';
const ENDPOINT = '/v3/serp/google/organic/live/advanced';
const LOGIN = 'dfs-login@example.test';
const PASSWORD = 'pw-fake-serp-77b2d1';
const CREDS = { DATAFORSEO_LOGIN: LOGIN, DATAFORSEO_PASSWORD: PASSWORD };
const BASIC = Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64');

const EN_US = { locale: 'en', market: { hl: 'en', gl: 'us' } };
const RU_RU = { locale: 'ru', market: { hl: 'ru', gl: 'ru' } };
const config = (demand = {}, extra = {}) => ({
  ui_locale: 'en',
  page_locales: [EN_US],
  demand: { provider: 'dataforseo', cap_per_run: 1, cap_per_month: 5, ...demand },
  ...extra,
});

const QUERIES = ['anki alternatives', '', '# a comment', 'Anki Alternatives', 'is anki free', '  flashcard app  '].join('\n') + '\n';

const SERPS = {
  'anki alternatives': serpResult({
    keyword: 'anki alternatives',
    organic: [{ title: 'Best Anki alternatives', url: 'https://example.com/anki' }, { title: 'Reddit thread', url: 'https://reddit.com/r/anki' }],
    paa: [{ question: 'What is better than Anki?', url: 'https://example.com/better' }, { question: 'Is Anki still free?', url: null }],
  }),
  'is anki free': serpResult({
    keyword: 'is anki free',
    organic: [{ title: 'Anki pricing', url: 'https://apps.ankiweb.net/' }],
    paa: [{ question: 'Is Anki still free?', url: 'https://faqs.ankiweb.net/free' }],
  }),
  'flashcard app': serpResult({ keyword: 'flashcard app', organic: [{ title: 'Top apps', url: 'https://example.org/apps' }] }),
};

// research/serp/dfs/<slug>-<10 hex of sha1(query)>.json
const serpName = (slug, query) => `${slug}-${createHash('sha1').update(query).digest('hex').slice(0, 10)}.json`;
const serpDir = (home) => path.join(wsDir(home, SITE), 'research', 'serp', 'dfs');
const paaFile = (home) => path.join(wsDir(home, SITE), 'research', 'serp-paa.csv');
const spendFile = (home) => path.join(wsDir(home, SITE), 'spend.json');
const logFile = (home) => path.join(wsDir(home, SITE), 'log.md');
const readSpend = async (home) => JSON.parse(await readFile(spendFile(home), 'utf8'));

function serpHandler({ costs = [], fail = {} } = {}) {
  let n = 0;
  return (record) => {
    const i = n++;
    if (fail[i]) return fail[i];
    if (record.method !== 'POST' || record.url !== ENDPOINT) return { status: 404, body: { status_code: 40400, status_message: `unexpected ${record.url}` } };
    const task = record.json[0];
    return dfsOk({ cost: costs[i], data: task, result: [SERPS[task.keyword] ?? serpResult({ keyword: task.keyword })] });
  };
}

async function serpServer(t, opts) {
  const srv = await startMockServer(serpHandler(opts));
  t.after(() => srv.close());
  return srv;
}

async function queriesFile(t, text = QUERIES) {
  const dir = await tempDir(t, 'seo-serp-queries-');
  const file = path.join(dir, 'queries.txt');
  await writeFile(file, text);
  return file;
}

const opts = (home, srv, s, file, extra = {}) => ({
  site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: s.fetch, apiBase: srv.base, sleep: s.sleep, file, ...extra,
});

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected a rejection');
}

const noFetch = () => assert.fail('no request expected');

// ═══ Dry run ════════════════════════════════════════════════════════════

test('a dry run counts the distinct queries of the file, prices them at 0.00215 each, sends nothing and writes nothing', async (t) => {
  const home = await workspace(t, SITE, { config: config({ cap_per_run: undefined }) });
  const file = await queriesFile(t);
  const before = await snapshot(home);
  const r = await runSerp({ site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, file });
  assert.equal(r.queries, 3);
  assert.equal(r.tasks, 3);
  assert.equal(r.estimate, 0.00645);
  assert.equal(r.market, 'en');
  assert.deepEqual(r.skipped, { recent: 0 });
  assert.equal(r.spent, 0);
  assert.deepEqual(await snapshot(home), before);

  const priced = await workspace(t, SITE, { config: config({ price_serp: 0.002 }) });
  assert.equal((await runSerp({ site: SITE, home: priced, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, file })).estimate, 0.006);
});

test('a missing queries file rejects DEMAND_NO_FILE; several page locales without --market reject DEMAND_NO_MARKET; another provider DEMAND_NOT_CONFIGURED', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const base = { site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {} };
  const missing = await rejects(runSerp({ ...base, file: path.join(home, 'nope.txt') }));
  assert.equal(missing.code, 'DEMAND_NO_FILE');
  assert.match(missing.message, /nope\.txt/);
  assert.equal((await rejects(runSerp({ ...base, file: undefined }))).code, 'DEMAND_NO_FILE');

  const file = await queriesFile(t);
  const two = await workspace(t, SITE, { config: config({}, { page_locales: [EN_US, RU_RU] }) });
  assert.equal((await rejects(runSerp({ ...base, home: two, file }))).code, 'DEMAND_NO_MARKET');
  assert.equal((await runSerp({ ...base, home: two, file, market: 'ru' })).market, 'ru');

  const free = await workspace(t, SITE, { config: { ui_locale: 'en', page_locales: [EN_US] } });
  assert.equal((await rejects(runSerp({ ...base, home: free, file }))).code, 'DEMAND_NOT_CONFIGURED');
});

// ═══ The --yes run ══════════════════════════════════════════════════════

test('the run posts one SERP task per query, writes a json per query and the People Also Ask csv, charges each cost and logs one line', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const srv = await serpServer(t, { costs: [0.00215, 0.0022, 0.002] });
  const file = await queriesFile(t);
  const s = seams();

  const r = await runSerp(opts(home, srv, s, file));

  assert.equal(srv.requests.length, 3);
  for (const req of srv.requests) assert.equal(req.headers.authorization, `Basic ${BASIC}`);
  assert.deepEqual(srv.requests.map((q) => q.json), ['anki alternatives', 'is anki free', 'flashcard app'].map((keyword) => [{
    keyword, language_code: 'en', location_code: 2840, depth: 10, people_also_ask_click_depth: 1,
  }]));
  assert.deepEqual((await readdir(serpDir(home))).sort(), [
    serpName('anki-alternatives', 'anki alternatives'), serpName('flashcard-app', 'flashcard app'), serpName('is-anki-free', 'is anki free'),
  ].sort());
  const saved = JSON.parse(await readFile(path.join(serpDir(home), serpName('anki-alternatives', 'anki alternatives')), 'utf8'));
  assert.equal(saved.query, 'anki alternatives');
  assert.equal(saved.market, 'en');
  assert.equal(saved.location_code, 2840);
  assert.equal(saved.language_code, 'en');
  assert.equal(saved.fetched_at, NOW_ISO);
  assert.deepEqual(saved.item_types, ['organic', 'people_also_ask']);
  assert.deepEqual(saved.items[0], { type: 'organic', rank: 1, title: 'Best Anki alternatives', url: 'https://example.com/anki', domain: 'example.com' });
  assert.deepEqual(saved.items[1].questions, [
    { question: 'What is better than Anki?', source_url: 'https://example.com/better' },
    { question: 'Is Anki still free?', source_url: '' },
  ]);
  assert.equal(await readFile(paaFile(home), 'utf8'), [
    'query,question,source_url,fetched_at',
    `anki alternatives,What is better than Anki?,https://example.com/better,${NOW_ISO}`,
    `anki alternatives,Is Anki still free?,,${NOW_ISO}`,
    `is anki free,Is Anki still free?,https://faqs.ankiweb.net/free,${NOW_ISO}`,
  ].join('\n') + '\n');
  assert.equal(r.spent, 0.00635);
  assert.equal(r.paa, 3);
  assert.deepEqual(await readSpend(home), { months: { '2026-11': { usd: 0.00635, requests: 3 } } });
  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    `${LOG_PREFIX}demand · dataforseo serp · en · queries 3 · paa 3 · spent $0.00635 (estimate $0.00645) · this month $0.00635 of $5.000`,
  ]);
});

test('a Cyrillic query gets a readable file name; the Russian log line', async (t) => {
  const home = await workspace(t, SITE, { config: config({}, { ui_locale: 'ru', page_locales: [RU_RU] }) });
  const srv = await serpServer(t, { costs: [0.00215] });
  const file = await queriesFile(t, 'Как выучить английский?\n');
  await runSerp(opts(home, srv, seams(), file));
  assert.deepEqual(srv.requests[0].json[0], { keyword: 'как выучить английский?', language_code: 'ru', location_code: 2643, depth: 10, people_also_ask_click_depth: 1 });
  assert.deepEqual(await readdir(serpDir(home)), [serpName('как-выучить-английский', 'как выучить английский?')]);
  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    `${LOG_PREFIX}demand · dataforseo serp · ru · запросов 1 · paa 0 · потрачено $0.00215 (оценка $0.00215) · за месяц $0.00215 из $5.000`,
  ]);
});

test('new questions are appended to an existing serp-paa.csv; a question already there for the query is not added twice', async (t) => {
  const existing = 'query,question,source_url,fetched_at\nis anki free,Is Anki still free?,https://old.example/,2026-11-01T00:00:00.000Z\n';
  const home = await workspace(t, SITE, { config: config(), files: { 'research/serp-paa.csv': existing } });
  const srv = await serpServer(t, { costs: [0.002, 0.002, 0.002] });
  await runSerp(opts(home, srv, seams(), await queriesFile(t)));
  assert.equal(await readFile(paaFile(home), 'utf8'), existing + [
    `anki alternatives,What is better than Anki?,https://example.com/better,${NOW_ISO}`,
    `anki alternatives,Is Anki still free?,,${NOW_ISO}`,
  ].join('\n') + '\n');
});

test('a query whose json is under 30 days old for the same market is skipped and counted; an older one, or another market\'s, is asked again', async (t) => {
  const fresh = JSON.stringify({ query: 'anki alternatives', market: 'en', fetched_at: new Date(NOW.getTime() - 29 * DAY).toISOString(), items: [] });
  const stale = JSON.stringify({ query: 'is anki free', market: 'en', fetched_at: new Date(NOW.getTime() - 31 * DAY).toISOString(), items: [] });
  const otherMarket = JSON.stringify({ query: 'flashcard app', market: 'en-gb', fetched_at: NOW_ISO, items: [] });
  const files = {
    'research/serp/dfs/anki-alternatives.json': fresh,
    'research/serp/dfs/is-anki-free.json': stale,
    'research/serp/dfs/flashcard-app.json': otherMarket,
  };
  const home = await workspace(t, SITE, { config: config(), files });
  const file = await queriesFile(t);
  const dry = await runSerp({ site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, file });
  assert.equal(dry.tasks, 2);
  assert.deepEqual(dry.skipped, { recent: 1 });
  assert.equal(dry.estimate, 0.0043);

  const srv = await serpServer(t, { costs: [0.002, 0.002] });
  await runSerp(opts(home, srv, seams(), file));
  assert.deepEqual(srv.requests.map((r) => r.json[0].keyword), ['is anki free', 'flashcard app']);
  assert.equal(await readFile(path.join(serpDir(home), 'anki-alternatives.json'), 'utf8'), fresh);
});

// ═══ Caps and failures ══════════════════════════════════════════════════

test('the next query is projected at the highest cost charged so far: answers dearer than the price stop the run DEMAND_CAP_RUN and keep what was bought', async (t) => {
  const home = await workspace(t, SITE, { config: config({ cap_per_run: 0.015 }) });
  const srv = await serpServer(t, { costs: [0.01, 0.01, 0.01] });
  const err = await rejects(runSerp(opts(home, srv, seams(), await queriesFile(t))));
  assert.equal(err.code, 'DEMAND_CAP_RUN');
  assert.match(err.message, /holding —/);
  assert.match(err.message, /0\.020\b/);
  assert.match(err.message, /0\.015\b/);
  assert.equal(srv.requests.length, 1);
  assert.deepEqual(await readdir(serpDir(home)), [serpName('anki-alternatives', 'anki alternatives')]);
  assert.match(await readFile(paaFile(home), 'utf8'), /What is better than Anki\?/);
  assert.deepEqual(await readSpend(home), { months: { '2026-11': { usd: 0.01, requests: 1 } } });
  assert.match(logEntries(await readFile(logFile(home), 'utf8'))[0], /queries 1 · .* · stopped DEMAND_CAP_RUN$/);
});

test('an estimate above the caps holds before any request; no credentials reads «no data — not connected»', async (t) => {
  const file = await queriesFile(t);
  const capped = await workspace(t, SITE, { config: config({ cap_per_run: 0.006 }) });
  const e1 = await rejects(runSerp({ ...opts(capped, { base: 'http://127.0.0.1:9' }, seams(), file), fetch: noFetch }));
  assert.equal(e1.code, 'DEMAND_CAP_RUN');
  assert.match(e1.message, /0\.00645\b/);

  const month = await workspace(t, SITE, { config: config({ cap_per_month: 0.01 }), spend: { months: { '2026-11': { usd: 0.004, requests: 1 } } } });
  assert.equal((await rejects(runSerp({ ...opts(month, { base: 'http://127.0.0.1:9' }, seams(), file), fetch: noFetch }))).code, 'DEMAND_CAP_MONTH');

  const noCreds = await workspace(t, SITE, { config: config() });
  const e3 = await rejects(runSerp({ ...opts(noCreds, { base: 'http://127.0.0.1:9' }, seams(), file), env: {}, fetch: noFetch }));
  assert.equal(e3.code, 'DEMAND_NO_CREDENTIALS');
  assert.match(e3.message, /no data — not connected/);
  for (const home of [capped, month, noCreds]) assert.equal(await exists(serpDir(home)), false);
});

test('HTTP 401 stops DEMAND_AUTH without the credential anywhere; a failed second query keeps the first one\'s files', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const srv = await serpServer(t, { costs: [0.002], fail: { 1: { status: 401, body: { status_code: 40100, status_message: 'You are not authorized.' } } } });
  const err = await rejects(runSerp(opts(home, srv, seams(), await queriesFile(t))));
  assert.equal(err.code, 'DEMAND_AUTH');
  assert.deepEqual(await readdir(serpDir(home)), [serpName('anki-alternatives', 'anki alternatives')]);
  for (const [name, text] of Object.entries(await snapshot(home))) {
    assert.equal(text.includes(PASSWORD), false, name);
    assert.equal(text.includes(BASIC), false, name);
  }
});

// ═══ CLI ════════════════════════════════════════════════════════════════

test('CLI dry run prints the estimate line first and the skipped count; serp without --file prints usage and exits 2', async (t) => {
  const { home, env } = await cliEnv(t);
  const ws = wsDir(home, SITE);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(config(), null, 2));
  const file = await queriesFile(t);
  const before = await snapshot(ws);
  const r = await runCli(['serp', '--site', SITE, '--file', file], env);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], 'estimate: 3 DataForSEO requests · 3 queries · ~$0.00645');
  assert.ok(lines.includes('skipped_recent 0'), r.stdout);
  assert.deepEqual(await snapshot(ws), before);

  const usage = await runCli(['serp', '--site', SITE], env);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /serp --site <host> --file <queries\.txt>/);
});

test('no test reached the real fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});
