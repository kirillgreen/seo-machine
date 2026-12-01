// Demand run, `bukvarix` subcommand — acceptance tests for scripts/demand.mjs.
//
//   runBukvarix({ site, home, env, now, yes = false, fetch, apiBase, sleep })
//     → { requests, queries, cached, seconds, todayLeft, skipped: { market }, filled, noExact }
//
// Free Russian (Yandex) frequencies from the Bukvarix API with its public key
// `free` (env BUKVARIX_API_KEY overrides it). Candidates are rows of
// research/keywords.csv in a market whose page locale has market.hl `ru`, with a
// cluster, an empty volume, brand not `yes`, and no volume_checked within 30
// days; market `all` is skipped and counted. One GET per distinct query
// (case-insensitive) to /v1/keywords/?q=&api_key=&format=json&num=1000.
//   - `volume` gets the exact frequency of the row whose phrase equals the query
//     (the quoted phrase, closest to what one page competes for; broad counts
//     every longer query with these words). Only a row that got a volume gets
//     volume_checked = today: a miss stays open for a paid `volumes` run.
//   - research/volumes-bukvarix.csv keeps query,broad_freq,exact_freq,match,source,fetched_at
//     with match `exact`, `no_exact_freq` (the phrase row has only a broad count),
//     `no_exact_row`, or `not_in_top_1000` (1000 rows, none exact).
//   - Requests are ≥ 6000 ms apart on the sleep seam; at most 500 per UTC day per
//     workspace, counted in .cache/bukvarix/day.json; answers are cached 30 days
//     under .cache/bukvarix/.
//   - No money: no spend.json. One log.md line per --yes run that answered anything.
//   - Rejections are errors with `code`: DEMAND_NO_MARKET, DEMAND_DAILY_LIMIT,
//     DEMAND_BUKVARIX_LIMIT (HTTP 402/429), DEMAND_AUTH (401), DEMAND_API.
//
// The fixture tests/fixtures/bukvarix-keywords.json holds real answers of the live API.

process.env.TZ = 'America/Los_Angeles';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { startMockServer } from './helpers/mock-server.mjs';
import {
  REPO, demandModule, wsDir, workspace, snapshot, exists, logEntries,
  seams as makeSeams, requestTimes, runCli, cliEnv,
} from './helpers/demand-harness.mjs';

const realFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const runBukvarix = async (opts) => (await demandModule()).runBukvarix(opts);
const seams = () => makeSeams(realFetch);

const FIXTURE = JSON.parse(readFileSync(path.join(REPO, 'tests', 'fixtures', 'bukvarix-keywords.json'), 'utf8'));
const SITE = 'cards.example.com';
const NOW = new Date('2026-10-13T09:00:00Z');
const TODAY = '2026-10-13';
const LOG_PREFIX = '- 2026-10-13 09:00 UTC · ';
const DAY = 86400000;
const PAID_KEY = 'bkx-paid-key-7d1e0c9a';

const EN_US = { locale: 'en', market: { hl: 'en', gl: 'us' } };
const RU_RU = { locale: 'ru', market: { hl: 'ru', gl: 'ru' } };
const RU_KZ = { locale: 'ru-kz', market: { hl: 'ru', gl: 'kz' } };
const config = (extra = {}) => ({ ui_locale: 'en', page_locales: [EN_US, RU_RU, RU_KZ], ...extra });

const HEADER = 'query,market,cluster,volume,brand,notes,source';
const KEYWORDS = [
  HEADER,
  'аналог anki,ru,alt,,,"keep, me",google_ac',
  'Языковой барьер,ru,barrier,,,,seed',
  'языковой барьер,ru-kz,barrier,,,,seed',
  'duolingo или,ru,alt,,,,google_ac',
  'flashcards,en,core,,,,seed',
  'example cards карточки,ru,brand,,yes,,gsc',
  'анки,ru,,,,,seed',
  'карточки,all,core,,,,seed',
  'карточки для запоминания,ru,core,500,,,seed',
].join('\n') + '\n';

const AFTER = [
  `${HEADER},volume_checked`,
  `аналог anki,ru,alt,3,,"keep, me",google_ac,${TODAY}`,
  `Языковой барьер,ru,barrier,263,,,seed,${TODAY}`,
  `языковой барьер,ru-kz,barrier,263,,,seed,${TODAY}`,
  'duolingo или,ru,alt,,,,google_ac,',
  'flashcards,en,core,,,,seed,',
  'example cards карточки,ru,brand,,yes,,gsc,',
  'анки,ru,,,,,seed,',
  'карточки,all,core,,,,seed,',
  'карточки для запоминания,ru,core,500,,,seed,',
].join('\n') + '\n';

const SIDECAR = [
  'query,broad_freq,exact_freq,match,source,fetched_at',
  `аналог anki,30,3,exact,bukvarix,${TODAY}`,
  `языковой барьер,6043,263,exact,bukvarix,${TODAY}`,
  `duolingo или,,,no_exact_row,bukvarix,${TODAY}`,
].join('\n') + '\n';

const keywordsFile = (home) => path.join(wsDir(home, SITE), 'research', 'keywords.csv');
const sidecarFile = (home) => path.join(wsDir(home, SITE), 'research', 'volumes-bukvarix.csv');
const dayFile = (home) => path.join(wsDir(home, SITE), '.cache', 'bukvarix', 'day.json');
const logFile = (home) => path.join(wsDir(home, SITE), 'log.md');

// ─── Bukvarix mock ───
// Answers from the real fixture; `generated[q]` = a row count of made-up
// phrases (none equal to q); `fail[i]` replaces response i.
function bkxHandler({ fail = {}, generated = {} } = {}) {
  let n = 0;
  return (record) => {
    const i = n++;
    if (fail[i]) return fail[i];
    const url = new URL(record.url, 'http://mock');
    if (record.method !== 'GET' || url.pathname !== '/v1/keywords/') return { status: 404, body: 'not found' };
    const q = url.searchParams.get('q');
    if (generated[q]) {
      return { status: 200, body: { data: Array.from({ length: generated[q] }, (_, k) => [`${q} вариант ${k}`, 3, 20, 1000 - k, 10]) } };
    }
    return { status: 200, body: FIXTURE.responses[q] ?? { data: [] } };
  };
}

async function bkxServer(t, opts) {
  const srv = await startMockServer(bkxHandler(opts));
  t.after(() => srv.close());
  return srv;
}

const opts = (home, srv, s, extra = {}) => ({
  site: SITE, home, env: {}, now: NOW, yes: true, fetch: s.fetch, apiBase: srv.base, sleep: s.sleep, ...extra,
});

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected a rejection');
}

// ═══ Planning and the dry run ══════════════════════════════════════════

test('fixture guard: the real answers hold the exact rows the tests rely on', () => {
  const exact = (q) => FIXTURE.responses[q].data.find((row) => row[0] === q);
  assert.deepEqual(exact('аналог anki'), ['аналог anki', 2, 11, 30, 3]);
  assert.deepEqual(exact('языковой барьер'), ['языковой барьер', 2, 15, 6043, 263]);
  assert.equal(exact('duolingo или'), undefined);
});

test('a dry run counts one request per distinct Russian-market query, skips market all, makes no request and writes nothing', async (t) => {
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const before = await snapshot(home);
  const s = seams();

  const result = await runBukvarix({ site: SITE, home, env: {}, now: NOW, fetch: s.fetch, sleep: s.sleep, apiBase: 'http://127.0.0.1:9' });

  assert.equal(result.requests, 3);
  assert.equal(result.queries, 3);
  assert.equal(result.cached, 0);
  assert.equal(result.seconds, 18);
  assert.equal(result.todayLeft, 500);
  assert.deepEqual(result.skipped, { market: 1 });
  assert.equal(s.urls.length, 0);
  assert.deepEqual(await snapshot(home), before);
});

test('a site with no page locale whose market.hl is ru rejects DEMAND_NO_MARKET in plain words, dry run or not', async (t) => {
  for (const yes of [false, true]) {
    const home = await workspace(t, SITE, { config: config({ page_locales: [EN_US] }), keywords: KEYWORDS });
    const err = await rejects(runBukvarix({ site: SITE, home, env: {}, now: NOW, yes, fetch: () => assert.fail('no request'), sleep: async () => {} }));
    assert.equal(err.code, 'DEMAND_NO_MARKET');
    assert.match(err.message, /no data — not connected/);
    assert.match(err.message, /hl/);
  }
});

// ═══ The --yes run ══════════════════════════════════════════════════════

test('the run asks each distinct query once with the free key, fills volume with the exact frequency of the exact row, keeps every other cell, writes the sidecar and one log line, and no spend', async (t) => {
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const srv = await bkxServer(t);
  const s = seams();

  const result = await runBukvarix(opts(home, srv, s));

  assert.equal(srv.requests.length, 3);
  const asked = srv.requests.map((r) => new URL(r.url, 'http://mock'));
  for (const url of asked) {
    assert.equal(url.pathname, '/v1/keywords/');
    assert.equal(url.searchParams.get('api_key'), 'free');
    assert.equal(url.searchParams.get('format'), 'json');
    assert.equal(url.searchParams.get('num'), '1000');
  }
  assert.deepEqual(asked.map((u) => u.searchParams.get('q')), ['аналог anki', 'языковой барьер', 'duolingo или']);
  assert.equal(await readFile(keywordsFile(home), 'utf8'), AFTER);
  assert.equal(await readFile(sidecarFile(home), 'utf8'), SIDECAR);
  assert.equal(result.filled, 3);
  assert.equal(result.noExact, 1);
  assert.equal(await exists(path.join(wsDir(home, SITE), 'spend.json')), false);
  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    `${LOG_PREFIX}demand · bukvarix · requests 3 · cached 0 · volumes 3 · no exact row 1`,
  ]);
  assert.deepEqual(JSON.parse(await readFile(dayFile(home), 'utf8')), { day: TODAY, requests: 3 });
});

test('the log line is Russian when ui_locale is ru', async (t) => {
  const home = await workspace(t, SITE, { config: config({ ui_locale: 'ru' }), keywords: KEYWORDS });
  const srv = await bkxServer(t);
  await runBukvarix(opts(home, srv, seams()));
  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    `${LOG_PREFIX}demand · bukvarix · запросов 3 · из кэша 0 · объёмы 3 · нет точной строки 1`,
  ]);
});

test('requests are at least 6000 ms apart on the sleep seam', async (t) => {
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const srv = await bkxServer(t);
  const s = seams();
  await runBukvarix(opts(home, srv, s));
  const times = requestTimes(s.events);
  assert.equal(times.length, 3);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 6000, `gap ${times[i] - times[i - 1]} ms`);
});

test('1000 rows with no exact phrase are recorded as not_in_top_1000 with no volume', async (t) => {
  const keywords = [HEADER, 'английский язык,ru,core,,,,seed'].join('\n') + '\n';
  const home = await workspace(t, SITE, { config: config(), keywords });
  const srv = await bkxServer(t, { generated: { 'английский язык': 1000 } });
  const result = await runBukvarix(opts(home, srv, seams()));
  assert.equal(result.filled, 0);
  assert.equal(result.noExact, 1);
  assert.equal(await readFile(sidecarFile(home), 'utf8'), [
    'query,broad_freq,exact_freq,match,source,fetched_at',
    `английский язык,,,not_in_top_1000,bukvarix,${TODAY}`,
  ].join('\n') + '\n');
  // A miss is not stamped, so a paid `volumes` run still asks for it.
  assert.equal(await readFile(keywordsFile(home), 'utf8'), [`${HEADER},volume_checked`, 'английский язык,ru,core,,,,seed,'].join('\n') + '\n');
});

test('a second run the same day makes no request: filled rows were checked today, and the miss is answered from the cache', async (t) => {
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const srv = await bkxServer(t);
  await runBukvarix(opts(home, srv, seams()));
  const again = await runBukvarix(opts(home, srv, seams()));
  assert.equal(srv.requests.length, 3);
  assert.equal(again.queries, 1);
  assert.equal(again.requests, 0);
  assert.equal(again.cached, 1);
  assert.equal(await readFile(keywordsFile(home), 'utf8'), AFTER);
  // Nothing was asked or filled, so the run neither logs nor rewrites anything.
  assert.equal(logEntries(await readFile(logFile(home), 'utf8')).length, 1);
});

test('a phrase row with a broad but no exact frequency fills no volume and keeps the broad one in the sidecar', async (t) => {
  const keywords = [HEADER, 'английский язык,ru,core,,,,seed'].join('\n') + '\n';
  const home = await workspace(t, SITE, { config: config(), keywords });
  const srv = await bkxServer(t, { fail: { 0: { status: 200, body: { data: [['английский язык', 3, 20, 5000, '']] } } } });
  const result = await runBukvarix(opts(home, srv, seams()));
  assert.equal(result.filled, 0);
  assert.equal(result.noExact, 1);
  assert.equal(await readFile(sidecarFile(home), 'utf8'), [
    'query,broad_freq,exact_freq,match,source,fetched_at',
    `английский язык,5000,,no_exact_freq,bukvarix,${TODAY}`,
  ].join('\n') + '\n');
});

test('a Bukvarix miss leaves the row open for a paid volumes run', async (t) => {
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const srv = await bkxServer(t);
  await runBukvarix(opts(home, srv, seams()));
  const { runDemand } = await demandModule();
  const dfs = { ...config(), demand: { provider: 'dataforseo', cap_per_run: 1, cap_per_month: 5 } };
  await writeFile(path.join(wsDir(home, SITE), 'config.json'), JSON.stringify(dfs));
  const plan = await runDemand({ site: SITE, home, env: {}, now: NOW, fetch: () => assert.fail('no request'), sleep: async () => {} });
  assert.equal(plan.keywords, 2); // flashcards (en) and the Bukvarix miss duolingo или
});

test('answers are cached for 30 days: a fresh csv 29 days later fills from the cache with no request, 31 days later asks again', async (t) => {
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const srv = await bkxServer(t);
  await runBukvarix(opts(home, srv, seams()));
  assert.equal(srv.requests.length, 3);

  await writeFile(keywordsFile(home), KEYWORDS);
  const later = new Date(NOW.getTime() + 29 * DAY);
  const dry = await runBukvarix({ ...opts(home, srv, seams()), yes: false, now: later });
  assert.equal(dry.requests, 0);
  assert.equal(dry.cached, 3);
  const cached = await runBukvarix(opts(home, srv, seams(), { now: later }));
  assert.equal(srv.requests.length, 3);
  assert.equal(cached.filled, 3);
  const laterDay = later.toISOString().slice(0, 10);
  assert.equal(await readFile(keywordsFile(home), 'utf8'), AFTER.replaceAll(TODAY, laterDay));
  // The sidecar keeps the date the answer was fetched, not the date it was reused.
  assert.equal(await readFile(sidecarFile(home), 'utf8'), SIDECAR);
  assert.match(logEntries(await readFile(logFile(home), 'utf8'))[1], /· requests 0 · cached 3 · volumes 3 ·/);

  await writeFile(keywordsFile(home), KEYWORDS);
  await runBukvarix(opts(home, srv, seams(), { now: new Date(NOW.getTime() + 31 * DAY) }));
  assert.equal(srv.requests.length, 6);
});

// ═══ The daily ceiling ══════════════════════════════════════════════════

test('the daily ceiling: with 498 of 500 used today the dry run says 2 left, the run makes 2 requests, keeps them and stops DEMAND_DAILY_LIMIT naming the numbers', async (t) => {
  const files = { '.cache/bukvarix/day.json': JSON.stringify({ day: TODAY, requests: 498 }) };
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS, files });
  const srv = await bkxServer(t);

  const dry = await runBukvarix({ ...opts(home, srv, seams()), yes: false });
  assert.equal(dry.todayLeft, 2);
  assert.equal(srv.requests.length, 0);

  const err = await rejects(runBukvarix(opts(home, srv, seams())));
  assert.equal(err.code, 'DEMAND_DAILY_LIMIT');
  assert.match(err.message, /holding —/);
  assert.match(err.message, /\b500\b/);
  assert.match(err.message, /\b1 quer/);
  assert.equal(srv.requests.length, 2);
  const csv = await readFile(keywordsFile(home), 'utf8');
  assert.match(csv, /^аналог anki,ru,alt,3,/m);
  assert.match(csv, /^Языковой барьер,ru,barrier,263,/m);
  assert.match(csv, /^duolingo или,ru,alt,,,,google_ac,$/m);
  assert.deepEqual(JSON.parse(await readFile(dayFile(home), 'utf8')), { day: TODAY, requests: 500 });
  const log = logEntries(await readFile(logFile(home), 'utf8'));
  assert.equal(log.length, 1);
  assert.match(log[0], /requests 2 · .* · stopped DEMAND_DAILY_LIMIT$/);
});

test('the daily count starts again on the next UTC day', async (t) => {
  const files = { '.cache/bukvarix/day.json': JSON.stringify({ day: '2026-10-12', requests: 500 }) };
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS, files });
  const srv = await bkxServer(t);
  const result = await runBukvarix(opts(home, srv, seams()));
  assert.equal(srv.requests.length, 3);
  assert.equal(result.filled, 3);
  assert.deepEqual(JSON.parse(await readFile(dayFile(home), 'utf8')), { day: TODAY, requests: 3 });
});

// ═══ Failures ═══════════════════════════════════════════════════════════

test('HTTP 402 and 429 stop DEMAND_BUKVARIX_LIMIT as holding, keeping the answers before them', async (t) => {
  for (const status of [402, 429]) {
    const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
    const srv = await bkxServer(t, { fail: { 1: { status, body: '' } } });
    const err = await rejects(runBukvarix(opts(home, srv, seams())));
    assert.equal(err.code, 'DEMAND_BUKVARIX_LIMIT', `${status}`);
    assert.match(err.message, /holding —/);
    assert.ok(err.message.includes(String(status)), err.message);
    assert.equal(srv.requests.length, 2);
    assert.match(await readFile(keywordsFile(home), 'utf8'), /^аналог anki,ru,alt,3,/m);
    assert.equal(await readFile(sidecarFile(home), 'utf8'), SIDECAR.split('\n').slice(0, 2).join('\n') + '\n');
    assert.match(logEntries(await readFile(logFile(home), 'utf8'))[0], /stopped DEMAND_BUKVARIX_LIMIT$/);
  }
});

test('HTTP 500, a body that is not JSON and an unreachable host stop DEMAND_API as an error that names Bukvarix', async (t) => {
  const cases = [
    { fail: { 0: { status: 500, body: 'Internal' } }, pattern: /HTTP 500/ },
    { fail: { 0: { status: 200, body: '<html>maintenance</html>' } }, pattern: /Bukvarix/ },
  ];
  for (const { fail, pattern } of cases) {
    const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
    const srv = await bkxServer(t, { fail });
    const err = await rejects(runBukvarix(opts(home, srv, seams())));
    assert.equal(err.code, 'DEMAND_API');
    assert.match(err.message, /error —/);
    assert.match(err.message, pattern);
    assert.equal(await readFile(keywordsFile(home), 'utf8'), KEYWORDS);
  }

  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const down = async () => {
    throw new TypeError('fetch failed');
  };
  const err = await rejects(runBukvarix({ site: SITE, home, env: {}, now: NOW, yes: true, fetch: down, apiBase: 'http://127.0.0.1:9', sleep: async () => {} }));
  assert.equal(err.code, 'DEMAND_API');
  assert.match(err.message, /error — Bukvarix/);
  assert.match(err.message, /unreachable/);
  assert.equal(await readFile(keywordsFile(home), 'utf8'), KEYWORDS);
});

test('BUKVARIX_API_KEY replaces the free key; a 401 rejects DEMAND_AUTH naming the variable, and the key is written nowhere', async (t) => {
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const srv = await bkxServer(t, { fail: { 1: { status: 401, body: '' } } });
  const err = await rejects(runBukvarix(opts(home, srv, seams(), { env: { BUKVARIX_API_KEY: PAID_KEY } })));
  assert.equal(new URL(srv.requests[0].url, 'http://mock').searchParams.get('api_key'), PAID_KEY);
  assert.equal(err.code, 'DEMAND_AUTH');
  assert.match(err.message, /BUKVARIX_API_KEY/);
  assert.equal(err.message.includes(PAID_KEY), false);
  for (const [file, text] of Object.entries(await snapshot(home))) assert.equal(text.includes(PAID_KEY), false, file);
});

// ═══ CLI ════════════════════════════════════════════════════════════════

async function seedCli(home, { config: cfg, keywords, files = {} }) {
  const ws = wsDir(home, SITE);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(path.join(ws, 'research', 'keywords.csv'), keywords);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await writeFile(path.join(ws, rel), text);
  }
  return ws;
}

test('CLI dry run prints the estimate line with the time, then the skipped count, writes nothing and exits 0', async (t) => {
  const { home, env } = await cliEnv(t);
  const ws = await seedCli(home, { config: config(), keywords: KEYWORDS });
  const before = await snapshot(ws);
  const { code, stdout, stderr } = await runCli(['bukvarix', '--site', SITE], env);
  assert.equal(code, 0, stderr);
  const lines = stdout.split('\n');
  assert.equal(lines[0], 'estimate: 3 Bukvarix requests · 3 queries · 0 from cache · ~18 s · free');
  assert.ok(lines.includes('skipped_market 1'), stdout);
  assert.deepEqual(await snapshot(ws), before);
});

test('CLI dry run in Russian, in minutes past 60 s, and with the daily ceiling line when the queue is longer than what is left today', async (t) => {
  const today = new Date().toISOString().slice(0, 10);
  const many = [HEADER, ...Array.from({ length: 11 }, (_, i) => `запрос ${i},ru,c,,,,seed`)].join('\n') + '\n';
  const { home, env } = await cliEnv(t);
  await seedCli(home, {
    config: config({ ui_locale: 'ru' }),
    keywords: many,
    files: { '.cache/bukvarix/day.json': JSON.stringify({ day: today, requests: 495 }) },
  });
  const { code, stdout, stderr } = await runCli(['bukvarix', '--site', SITE], env);
  assert.equal(code, 0, stderr);
  const lines = stdout.split('\n');
  assert.equal(lines[0], 'оценка: 11 запросов к Bukvarix · 11 ключей · из кэша 0 · ~2 мин · бесплатно');
  assert.ok(lines.includes('сегодня осталось 5 из 500 запросов к Bukvarix; 6 ключей подождут до завтра (UTC)'), stdout);

  const en = await cliEnv(t);
  await seedCli(en.home, {
    config: config(),
    keywords: many,
    files: { '.cache/bukvarix/day.json': JSON.stringify({ day: today, requests: 499 }) },
  });
  const r = await runCli(['bukvarix', '--site', SITE], en.env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split('\n')[0], 'estimate: 11 Bukvarix requests · 11 queries · 0 from cache · ~2 min · free');
  assert.ok(r.stdout.split('\n').includes('today: 1 of 500 Bukvarix requests left; 10 queries wait for tomorrow (UTC)'), r.stdout);
});

test('CLI with no Russian page locale exits 1 with DEMAND_NO_MARKET on stderr', async (t) => {
  const { home, env } = await cliEnv(t);
  await seedCli(home, { config: config({ page_locales: [EN_US] }), keywords: KEYWORDS });
  const { code, stdout, stderr } = await runCli(['bukvarix', '--site', SITE, '--yes'], env);
  assert.equal(code, 1);
  assert.match(stderr, /^DEMAND_NO_MARKET: /);
  assert.equal(stdout, '');
});

test('CLI with nothing to ask prints nothing to request and exits 0', async (t) => {
  const { home, env } = await cliEnv(t);
  await seedCli(home, { config: config(), keywords: [HEADER, 'карточки для запоминания,ru,core,500,,,seed'].join('\n') + '\n' });
  const { code, stdout, stderr } = await runCli(['bukvarix', '--site', SITE, '--yes'], env);
  assert.equal(code, 0, stderr);
  assert.ok(stdout.split('\n').includes('nothing to request'), stdout);
});

test('CLI usage names bukvarix', async (t) => {
  const { env } = await cliEnv(t);
  const { code, stderr } = await runCli(['bukvarix'], env);
  assert.equal(code, 2);
  assert.match(stderr, /bukvarix --site/);
});

test('no test reached the real fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});
