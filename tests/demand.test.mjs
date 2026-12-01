// Demand run — acceptance tests for scripts/demand.mjs.
//
// The module under test exports:
//
//   runDemand({ site, home, env, now, yes = false, fetch, apiBase, sleep })
//     → { estimate, tasks, keywords, skipped: { market, length, location }, spent }
//
//   - `estimate` and `spent` are numbers in USD. They are computed in integer
//     thousandths of a dollar and divided by 1000 only at the end, so
//     0.1 + 0.2 is 0.3 here, never 0.30000000000000004.
//   - `tasks` is the number of DataForSEO requests the run plans (one task per
//     request), `keywords` the number of candidate keywords.
//   - `skipped` counts candidate-shaped rows (non-empty cluster, empty volume,
//     brand not `yes`) by reason: `market` = market `all`, `length` = over 80
//     characters or 10 words, `location` = a page-locale market with no `gl` and
//     no `location_code` (counted in keywords, not markets).
//   - `spent` is what this run charged (0 for a dry run).
//   - Without `yes` the run is a dry run: no request, no file written.
//   - Rejections are thrown errors with `code`: DEMAND_NOT_CONFIGURED,
//     DEMAND_NO_CAP, DEMAND_CAP_RUN, DEMAND_CAP_MONTH, DEMAND_NO_CREDENTIALS,
//     DEMAND_AUTH, DEMAND_API.
//
// Seams:
// - credentials come only from `env.DATAFORSEO_LOGIN` / `env.DATAFORSEO_PASSWORD`;
// - `fetch` + `apiBase` (default https://api.dataforseo.com) are the only network;
// - `sleep(ms)` is the only pacing seam. The test rebuilds a virtual clock from the waits;
// - `now` is the clock: the UTC month of `now` keys the ledger, and the log line's time.
//
// Workspace files: <home>/seo-machine/<host>/{config.json, research/keywords.csv,
// spend.json, log.md}. spend.json = { months: { "YYYY-MM": { usd, requests } } }.
//
// CLI: `node scripts/demand.mjs volumes --site <host> [--yes]`.
//   stdout: the dry run's first line is the estimate line. Rejections go to stderr as
//   `<CODE>: <message>` (as the other scripts do). Exit 0 = dry run or completed run,
//   1 = rejection, 2 = usage.
//
// The module is imported lazily inside each test, so while scripts/demand.mjs is
// missing every test fails on its own instead of the whole file failing to load.
// A suite-level trap replaces `globalThis.fetch`; the last test asserts it was never reached.
// TZ is forced to America/Los_Angeles so a month key taken from local time is wrong.

process.env.TZ = 'America/Los_Angeles';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startMockServer } from './helpers/mock-server.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMAND_SCRIPT = path.join(REPO, 'scripts', 'demand.mjs');

async function runDemand(opts) {
  const mod = await import(pathToFileURL(DEMAND_SCRIPT).href);
  return mod.runDemand(opts);
}

// ─── The suite-level live-fetch trap ───
const realFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const SITE = 'cards.example.com';
const NOW = new Date('2026-10-13T09:00:00Z');
const TODAY = '2026-10-13';
const LOG_PREFIX = '- 2026-10-13 09:00 UTC · ';
const ENDPOINT = '/v3/keywords_data/google_ads/search_volume/live';
const LOGIN = 'dfs-login@cards.test';
const PASSWORD = 'pw-fake-S3cr3t-dfs-9f2c7e';
const CREDS = { DATAFORSEO_LOGIN: LOGIN, DATAFORSEO_PASSWORD: PASSWORD };
const BASIC = Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64');

const EN_US = { locale: 'en', market: { hl: 'en', gl: 'us' } };
const DE_DE = { locale: 'de', market: { hl: 'de', gl: 'de' } };
const RU_RU = { locale: 'ru', market: { hl: 'ru', gl: 'ru' } };
const EN_GB = { locale: 'en-gb', market: { hl: 'en', gl: 'gb' } };
const FR_CITY = { locale: 'fr', market: { hl: 'fr', gl: 'fr', location_code: 1006094 } };
const ES_NO_GL = { locale: 'es', market: { hl: 'es' } };

// ─── Boundary queries ───
const Q80 = ('flashcards for medical students ' + 'a'.repeat(80)).slice(0, 80);
const Q81 = `${Q80}a`;
const W10 = 'one two three four five six seven eight nine ten';
const W11 = `${W10} eleven`;

// ─── Workspace harness ───

async function tempDir(t, prefix) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const wsDir = (home, site = SITE) => path.join(home, 'seo-machine', site);
const keywordsFile = (home, site = SITE) => path.join(wsDir(home, site), 'research', 'keywords.csv');
const spendFile = (home, site = SITE) => path.join(wsDir(home, site), 'spend.json');
const logFile = (home, site = SITE) => path.join(wsDir(home, site), 'log.md');

async function workspace(t, { config, keywords, spend, site = SITE } = {}) {
  const home = await tempDir(t, 'seo-demand-');
  const ws = wsDir(home, site);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  if (config !== undefined) await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (keywords !== undefined) await writeFile(keywordsFile(home, site), keywords);
  if (spend !== undefined) await writeFile(spendFile(home, site), JSON.stringify(spend, null, 2));
  return home;
}

// Every file under a directory → { relativePath: content }.
async function snapshot(dir) {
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

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

const logEntries = (text) => text.split('\n').filter((l) => l.startsWith('- '));
const readSpend = async (home) => JSON.parse(await readFile(spendFile(home), 'utf8'));
// log.md as text, '' when the run wrote none.
const logText = async (home, site = SITE) => ((await exists(logFile(home, site))) ? readFile(logFile(home, site), 'utf8') : '');

const demandConfig = (demand, extra = {}) => ({
  ui_locale: 'en',
  page_locales: [EN_US, DE_DE, ES_NO_GL],
  demand: { provider: 'dataforseo', cap_per_run: 1, cap_per_month: 5, ...demand },
  ...extra,
});

// ─── DataForSEO mock ───
// `volumes` maps `<location_code>|<lowercased keyword>` to a number or null.
// `costs[i]` is the top-level `cost` of response i (undefined = no `cost` field).
// `fail[i]` replaces response i. `onRequest(i)` runs before response i is built.
function dfsHandler({ volumes = {}, costs = [], fail = {}, onRequest } = {}) {
  let n = 0;
  return (record) => {
    const i = n++;
    onRequest?.(i, record);
    if (fail[i]) return fail[i];
    if (record.method !== 'POST' || record.url !== ENDPOINT || !Array.isArray(record.json)) {
      return { status: 404, body: { status_code: 40400, status_message: `unexpected ${record.method} ${record.url}` } };
    }
    const task = record.json[0];
    const cost = costs[i];
    const body = {
      version: '0.1.20251001',
      status_code: 20000,
      status_message: 'Ok.',
      time: '0.41 sec.',
      tasks_count: 1,
      tasks_error: 0,
      tasks: [{
        id: `10131200-1234-0367-0000-${String(i).padStart(12, '0')}`,
        status_code: 20000,
        status_message: 'Ok.',
        time: '0.33 sec.',
        result_count: task.keywords.length,
        path: ['v3', 'keywords_data', 'google_ads', 'search_volume', 'live'],
        data: { api: 'keywords_data', function: 'search_volume', se: 'google_ads', ...task },
        result: task.keywords.map((k) => {
          const key = `${task.location_code}|${String(k).toLowerCase()}`;
          return {
            keyword: String(k).toLowerCase(),
            spell: null,
            location_code: task.location_code,
            language_code: task.language_code,
            search_partners: false,
            competition: null,
            competition_index: null,
            search_volume: Object.hasOwn(volumes, key) ? volumes[key] : null,
            low_top_of_page_bid: null,
            high_top_of_page_bid: null,
            cpc: null,
            monthly_searches: null,
          };
        }),
      }],
    };
    if (cost !== undefined) {
      body.cost = cost;
      body.tasks[0].cost = cost;
    }
    return { status: 200, body };
  };
}

async function dfsServer(t, opts) {
  const srv = await startMockServer(dfsHandler(opts));
  t.after(() => srv.close());
  return srv;
}

// fetch + sleep seams that log into one event list.
function seams() {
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
function requestTimes(events) {
  let clock = 0;
  const times = [];
  for (const e of events) {
    if (e.kind === 'sleep') clock += e.ms;
    else times.push(clock);
  }
  return times;
}

function opts(home, srv, s, extra = {}) {
  return { site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: s.fetch, apiBase: srv.base, sleep: s.sleep, ...extra };
}

// The login, the password and the Basic token must appear in no file of the workspace.
async function assertNoSecretOnDisk(home, secrets = [PASSWORD, LOGIN, BASIC]) {
  for (const [file, text] of Object.entries(await snapshot(home))) {
    for (const secret of secrets) assert.equal(text.includes(secret), false, `credential ${secret.slice(0, 6)}… in ${file}`);
  }
}

function assertNoSecretInError(err) {
  for (const text of [String(err?.message), String(err?.stack), JSON.stringify(err ?? null)]) {
    assert.equal(text.includes(PASSWORD), false, `password in error: ${text}`);
    assert.equal(text.includes(LOGIN), false, `login in error: ${text}`);
    assert.equal(text.includes(BASIC), false, `basic token in error: ${text}`);
  }
}

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [DEMAND_SCRIPT, ...args], { env, cwd: REPO, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

async function cliEnv(t, extra = {}) {
  const home = await tempDir(t, 'seo-demand-cli-');
  const env = { ...process.env, HOME: home, ...extra };
  delete env.SEO_MACHINE_WORKSPACE;
  delete env.DATAFORSEO_LOGIN;
  delete env.DATAFORSEO_PASSWORD;
  Object.assign(env, extra);
  return { home, env };
}

async function seedCliWorkspace(home, { config, keywords, spend }) {
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (keywords !== undefined) await writeFile(path.join(ws, 'research', 'keywords.csv'), keywords);
  if (spend !== undefined) await writeFile(path.join(ws, 'spend.json'), JSON.stringify(spend, null, 2));
  return ws;
}

// ─── Fixtures ───

// The column order is not research.mjs's: the run must keep it, with the extra column.
const MAIN_HEADER = 'query,market,cluster,volume,brand,notes,source,legacy';
// `checked` (after a run) lists the `<market>|<query>` rows the API answered: the
// csv then carries a trailing volume_checked column with today's date on those rows.
const mainKeywords = (volumes = {}, checked = null) => {
  const v = (q, m) => volumes[`${m}|${q}`] ?? '';
  const c = (q, m) => (checked === null ? '' : `,${checked.includes(`${m}|${q}`) ? TODAY : ''}`);
  return [
    checked === null ? MAIN_HEADER : `${MAIN_HEADER},volume_checked`,
    `flashcards,en,core,${v('flashcards', 'en')},,"keep, me",seed,x1${c('flashcards', 'en')}`,
    `Anki Alternative,en,core,${v('Anki Alternative', 'en')},,,competitor:rival.com,${c('Anki Alternative', 'en')}`,
    `flashcards,de,core,${v('flashcards', 'de')},,,seed,${c('flashcards', 'de')}`,
    `karteikarten app,de,apps,${v('karteikarten app', 'de')},,,google_ac,${c('karteikarten app', 'de')}`,
    `example cards flashcards,en,brand,,yes,,gsc,${c('', '')}`,
    `spaced repetition,en,,,,,seed,${c('', '')}`,
    `flashcard maker,en,core,5000,,,gsc,${c('', '')}`,
    `how to learn spanish fast,all,guides,,,,competitor:rival.com,${c('', '')}`,
    `${Q81},en,long,,,,google_ac,${c('', '')}`,
    `${W11},en,long,,,,google_ac,${c('', '')}`,
    `${Q80},en,long,${v(Q80, 'en')},,,google_ac,${c(Q80, 'en')}`,
    `${W10},en,long,${v(W10, 'en')},,,google_ac,${c(W10, 'en')}`,
    `tarjetas de memoria,es,core,,,,seed,${c('', '')}`,
  ].join('\n') + '\n';
};
const EN_ANSWERED = ['en|flashcards', 'en|Anki Alternative', `en|${Q80}`, `en|${W10}`];
const DE_ANSWERED = ['de|flashcards', 'de|karteikarten app'];
const MAIN_VOLUMES = {
  '2840|flashcards': 12100,
  '2840|anki alternative': 880,
  '2276|flashcards': 4400,
  '2276|karteikarten app': null,
  [`2840|${Q80}`]: 10,
  [`2840|${W10}`]: 0,
};
// The en task sends 4 keywords, the de task 2. Every answered keyword is marked
// checked today, the no-data `karteikarten app` included.
const MAIN_FILLED = mainKeywords({
  'en|flashcards': '12100',
  'en|Anki Alternative': '880',
  'de|flashcards': '4400',
  [`en|${Q80}`]: '10',
  [`en|${W10}`]: '0',
}, [...EN_ANSWERED, ...DE_ANSWERED]);

test('fixture guards: the boundary queries have the lengths and word counts the tests rely on', () => {
  assert.equal(Q80.length, 80);
  assert.equal(Q81.length, 81);
  assert.equal(W10.split(' ').length, 10);
  assert.equal(W11.split(' ').length, 11);
  assert.ok(W11.length <= 80);
  // The local-time trap is armed: this instant is still October locally.
  assert.equal(new Date('2026-11-01T00:30:00Z').getMonth(), 9);
});

// ═══ Dry run ═══════════════════════════════════════════════════════════

test('a dry run returns the estimate, the task and keyword counts and the skipped counts, makes no request and writes nothing', async (t) => {
  // AC-1, AC-2, AC-3
  const home = await workspace(t, { config: demandConfig({}), keywords: mainKeywords() });
  const srv = await dfsServer(t, { volumes: MAIN_VOLUMES });
  const s = seams();
  const before = await snapshot(home);

  const result = await runDemand(opts(home, srv, s, { yes: false }));

  assert.equal(result.tasks, 2);
  assert.equal(result.keywords, 6);
  assert.equal(result.estimate, 0.18); // 2 requests × the $0.09 Live price
  assert.equal(result.spent, 0);
  assert.deepEqual(result.skipped, { market: 1, length: 2, location: 1 });
  assert.equal(srv.requests.length, 0);
  assert.equal(s.events.length, 0);
  assert.deepEqual(await snapshot(home), before);
});

test('a dry run needs neither caps nor credentials, and uses config.demand.price_per_request when set', async (t) => {
  // AC-3, AC-4, AC-5
  const config = { ui_locale: 'en', page_locales: [EN_US, DE_DE, ES_NO_GL], demand: { provider: 'dataforseo', price_per_request: 0.1 } };
  const home = await workspace(t, { config, keywords: mainKeywords() });
  const srv = await dfsServer(t, {});
  const s = seams();

  const result = await runDemand(opts(home, srv, s, { yes: false, env: {} }));

  assert.equal(result.tasks, 2);
  assert.equal(result.estimate, 0.2);
  assert.equal(srv.requests.length, 0);
  assert.equal(await exists(spendFile(home)), false);
});

test('a task holds at most 1000 keywords: 1000 candidates make 1 task, 1001 make 2', async (t) => {
  // EC-2
  const rows = (n) => ['query,market,source,brand,volume,cluster', ...Array.from({ length: n }, (_, i) => `kw ${String(i).padStart(4, '0')},en,seed,,,core`)].join('\n') + '\n';
  const srv = await dfsServer(t, {});

  const h1000 = await workspace(t, { config: demandConfig({}), keywords: rows(1000) });
  const r1000 = await runDemand(opts(h1000, srv, seams(), { yes: false }));
  assert.deepEqual([r1000.tasks, r1000.keywords, r1000.estimate], [1, 1000, 0.09]);

  const h1001 = await workspace(t, { config: demandConfig({}), keywords: rows(1001) });
  const r1001 = await runDemand(opts(h1001, srv, seams(), { yes: false }));
  assert.deepEqual([r1001.tasks, r1001.keywords, r1001.estimate], [2, 1001, 0.18]);
  assert.equal(srv.requests.length, 0);
});

test('1001 keywords in one market are sent as one task of 1000 and one of 1, and every row gets its volume', async (t) => {
  // EC-2, AC-6, AC-7
  const queries = Array.from({ length: 1001 }, (_, i) => `kw ${String(i).padStart(4, '0')}`);
  const keywords = ['query,market,source,brand,volume,cluster', ...queries.map((q) => `${q},en,seed,,,core`)].join('\n') + '\n';
  const volumes = Object.fromEntries(queries.map((q, i) => [`2840|${q}`, i + 1]));
  const home = await workspace(t, { config: demandConfig({}), keywords });
  const srv = await dfsServer(t, { volumes, costs: [0.075, 0.075] });

  await runDemand(opts(home, srv, seams()));

  assert.equal(srv.requests.length, 2);
  assert.deepEqual(srv.requests.map((r) => r.json[0].keywords.length).sort((a, b) => a - b), [1, 1000]);
  const sent = srv.requests.flatMap((r) => r.json[0].keywords.map((k) => k.toLowerCase())).sort();
  assert.deepEqual(sent, [...queries].sort());
  const text = await readFile(keywordsFile(home), 'utf8');
  assert.equal(text, ['query,market,source,brand,volume,cluster,volume_checked', ...queries.map((q, i) => `${q},en,seed,,${i + 1},core,${TODAY}`)].join('\n') + '\n');
});

// ═══ The run ═══════════════════════════════════════════════════════════

test('the run posts one task per market with Basic auth, fills volumes by keyword and market, keeps every other cell and the column order, and logs one line', async (t) => {
  // AC-2, AC-6, AC-7, AC-8, AC-9
  const home = await workspace(t, {
    config: demandConfig({}),
    keywords: mainKeywords(),
    spend: { months: { '2026-09': { usd: 2, requests: 5 }, '2026-10': { usd: 1.1, requests: 3 } } },
  });
  const ledgerAtRequest = [];
  const srv = await dfsServer(t, {
    volumes: MAIN_VOLUMES,
    costs: [0.1, 0.2],
    onRequest: () => {
      // The ledger on disk when each request arrives.
      ledgerAtRequest.push(JSON.parse(readFileSync(spendFile(home), 'utf8')).months['2026-10'].requests);
    },
  });
  const s = seams();

  const result = await runDemand(opts(home, srv, s));

  // Requests: the exact path, Basic auth, the body shape.
  assert.equal(srv.requests.length, 2);
  for (const r of srv.requests) {
    assert.equal(r.method, 'POST');
    assert.equal(r.url, ENDPOINT);
    assert.equal(r.headers.authorization, `Basic ${BASIC}`);
    assert.equal(r.json.length, 1);
    assert.deepEqual(Object.keys(r.json[0]).sort(), ['keywords', 'language_code', 'location_code']);
  }
  const tasks = srv.requests
    .map((r) => ({ ...r.json[0], keywords: r.json[0].keywords.map((k) => k.toLowerCase()).sort() }))
    .sort((a, b) => a.location_code - b.location_code);
  assert.deepEqual(tasks, [
    { keywords: ['flashcards', 'karteikarten app'], language_code: 'de', location_code: 2276 },
    { keywords: ['anki alternative', 'flashcards', W10, Q80.toLowerCase()].sort(), language_code: 'en', location_code: 2840 },
  ]);
  assert.ok(s.urls.every((u) => u.startsWith(srv.base)), s.urls.join('\n'));

  // The csv: volumes by (keyword, market), null stays empty, 0 is a volume, the rest untouched.
  assert.equal(await readFile(keywordsFile(home), 'utf8'), MAIN_FILLED);

  // The ledger: actual costs in integer thousandths, other months kept, written after each request.
  assert.deepEqual(await readSpend(home), {
    months: { '2026-09': { usd: 2, requests: 5 }, '2026-10': { usd: 1.4, requests: 5 } },
  });
  assert.deepEqual(ledgerAtRequest, [3, 4]);

  assert.equal(result.spent, 0.3);
  assert.equal(result.estimate, 0.18);
  assert.equal(result.tasks, 2);
  assert.equal(result.keywords, 6);
  assert.deepEqual(result.skipped, { market: 1, length: 2, location: 1 });

  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    `${LOG_PREFIX}demand · dataforseo · requests 2 · volumes 5 · no data 1 · spent $0.300 (estimate $0.180) · this month $1.400 of $5.000`,
  ]);
  await assertNoSecretOnDisk(home);
});

test('requests are at least 5000 ms apart on the sleep seam', async (t) => {
  // AC-6
  const config = demandConfig({}, { page_locales: [EN_US, DE_DE, RU_RU, EN_GB] });
  const keywords = ['query,market,cluster,volume', 'a,en,c,', 'b,de,c,', 'c,ru,c,', 'd,en-gb,c,'].join('\n') + '\n';
  const home = await workspace(t, { config, keywords });
  const srv = await dfsServer(t, {});
  const s = seams();

  await runDemand(opts(home, srv, s));

  const times = requestTimes(s.events);
  assert.equal(times.length, 4);
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i] - times[i - 1] >= 5000, `gap ${i}: ${times[i] - times[i - 1]} ms (${JSON.stringify(s.events)})`);
  }
});

test('location_code comes from the built-in gl table, market.location_code overrides it, language_code is the market hl', async (t) => {
  // AC-2
  const config = demandConfig({}, { page_locales: [EN_US, DE_DE, RU_RU, EN_GB, FR_CITY] });
  const keywords = ['query,market,cluster,volume', 'q-us,en,c,', 'q-de,de,c,', 'q-ru,ru,c,', 'q-gb,en-gb,c,', 'q-fr,fr,c,'].join('\n') + '\n';
  const home = await workspace(t, { config, keywords });
  const srv = await dfsServer(t, {});

  await runDemand(opts(home, srv, seams()));

  const byKeyword = Object.fromEntries(srv.requests.map((r) => [r.json[0].keywords[0].toLowerCase(), [r.json[0].language_code, r.json[0].location_code]]));
  assert.deepEqual(byKeyword, {
    'q-us': ['en', 2840],
    'q-de': ['de', 2276],
    'q-ru': ['ru', 2643],
    'q-gb': ['en', 2826],
    'q-fr': ['fr', 1006094],
  });
});

test('a response without cost is charged at the estimate per request', async (t) => {
  // AC-8
  const config = demandConfig({ price_per_request: 0.09 }, { page_locales: [EN_US] });
  const home = await workspace(t, { config, keywords: 'query,market,cluster,volume\nflashcards,en,core,\n' });
  const srv = await dfsServer(t, { volumes: { '2840|flashcards': 12100 }, costs: [undefined] });

  const result = await runDemand(opts(home, srv, seams()));

  assert.equal(result.spent, 0.09);
  assert.deepEqual(await readSpend(home), { months: { '2026-10': { usd: 0.09, requests: 1 } } });
  assert.equal(await readFile(keywordsFile(home), 'utf8'), `query,market,cluster,volume,volume_checked\nflashcards,en,core,12100,${TODAY}\n`);
});

test('the ledger month is the UTC month of now: October spend does not count toward November', async (t) => {
  // EC-3, AC-4, AC-8
  const now = new Date('2026-11-01T00:30:00Z');
  const config = demandConfig({ cap_per_month: 0.3, price_per_request: 0.3 }, { page_locales: [EN_US] });
  const home = await workspace(t, {
    config,
    keywords: 'query,market,cluster,volume\nflashcards,en,core,\n',
    spend: { months: { '2026-10': { usd: 5, requests: 60 } } },
  });
  const srv = await dfsServer(t, { volumes: { '2840|flashcards': 12100 }, costs: [0.075] });

  await runDemand(opts(home, srv, seams(), { now }));

  assert.equal(srv.requests.length, 1);
  assert.deepEqual(await readSpend(home), {
    months: { '2026-10': { usd: 5, requests: 60 }, '2026-11': { usd: 0.075, requests: 1 } },
  });
  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    '- 2026-11-01 00:30 UTC · demand · dataforseo · requests 1 · volumes 1 · no data 0 · spent $0.075 (estimate $0.300) · this month $0.075 of $0.300',
  ]);
});

test('the log line is Russian when ui_locale is ru', async (t) => {
  // AC-9
  const config = demandConfig({}, { ui_locale: 'ru', page_locales: [EN_US] });
  const home = await workspace(t, { config, keywords: 'query,market,cluster,volume\nflashcards,en,core,\nanki,en,core,\n' });
  const srv = await dfsServer(t, { volumes: { '2840|flashcards': 12100 }, costs: [0.05] });

  await runDemand(opts(home, srv, seams()));

  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    `${LOG_PREFIX}demand · dataforseo · запросов 1 · объёмы 1 · нет данных 1 · потрачено $0.050 (оценка $0.090) · за месяц $0.050 из $5.000`,
  ]);
});

// ═══ Caps ══════════════════════════════════════════════════════════════

const THREE_MARKETS = { page_locales: [EN_US, DE_DE, RU_RU] };
const THREE_KEYWORDS = 'query,market,cluster,volume\na,en,c,\nb,de,c,\nc,ru,c,\n';

async function assertRejected(promise, code, check = () => {}) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `${err.code}: ${err.message}`);
    assertNoSecretInError(err);
    check(err);
    return true;
  });
}

test('caps must both be numbers ≥ 0, else DEMAND_NO_CAP with no request and nothing written', async (t) => {
  // AC-4
  const srv = await dfsServer(t, {});
  const bad = [
    { cap_per_month: 5 },
    { cap_per_run: 1 },
    { cap_per_run: '1', cap_per_month: 5 },
    { cap_per_run: 1, cap_per_month: -1 },
    { cap_per_run: null, cap_per_month: 5 },
  ];
  for (const caps of bad) {
    const home = await workspace(t, {
      config: { ui_locale: 'en', page_locales: [EN_US, DE_DE, RU_RU], demand: { provider: 'dataforseo', ...caps } },
      keywords: THREE_KEYWORDS,
    });
    const before = await snapshot(home);
    await assertRejected(runDemand(opts(home, srv, seams())), 'DEMAND_NO_CAP');
    assert.deepEqual(await snapshot(home), before, JSON.stringify(caps));
  }
  assert.equal(srv.requests.length, 0);

  // A cap of 0 is a cap: it rejects on the estimate, not for a missing cap.
  const zero = await workspace(t, { config: demandConfig({ cap_per_run: 0 }, THREE_MARKETS), keywords: THREE_KEYWORDS });
  await assertRejected(runDemand(opts(zero, srv, seams())), 'DEMAND_CAP_RUN');
  assert.equal(srv.requests.length, 0);
});

test('the run cap compares in thousandths: an estimate equal to cap_per_run runs, one thousandth over rejects DEMAND_CAP_RUN naming both numbers', async (t) => {
  // AC-4 (3 × 0.1 is 0.30000000000000004 in floats)
  const srv = await dfsServer(t, { costs: [0.1, 0.1, 0.1] });

  const over = await workspace(t, { config: demandConfig({ price_per_request: 0.1, cap_per_run: 0.299 }, THREE_MARKETS), keywords: THREE_KEYWORDS });
  const before = await snapshot(over);
  await assertRejected(runDemand(opts(over, srv, seams())), 'DEMAND_CAP_RUN', (err) => {
    assert.match(err.message, /0\.300\b/);
    assert.match(err.message, /0\.299\b/);
  });
  assert.equal(srv.requests.length, 0);
  assert.deepEqual(await snapshot(over), before);

  const equal = await workspace(t, { config: demandConfig({ price_per_request: 0.1, cap_per_run: 0.3 }, THREE_MARKETS), keywords: THREE_KEYWORDS });
  const result = await runDemand(opts(equal, srv, seams()));
  assert.equal(srv.requests.length, 3);
  assert.equal(result.spent, 0.3);
  assert.deepEqual(await readSpend(equal), { months: { '2026-10': { usd: 0.3, requests: 3 } } });
});

test('the month cap adds this month\'s spend to the estimate in thousandths: equal runs, one thousandth over rejects DEMAND_CAP_MONTH naming both numbers', async (t) => {
  // AC-4 (0.1 + 0.2 is 0.30000000000000004 in floats)
  const srv = await dfsServer(t, { costs: [0.1, 0.1] });
  const config = (cap) => demandConfig({ price_per_request: 0.1, cap_per_month: cap }, { page_locales: [EN_US, DE_DE] });
  const keywords = 'query,market,cluster,volume\na,en,c,\nb,de,c,\n';
  const spend = { months: { '2026-10': { usd: 0.1, requests: 1 } } };

  const over = await workspace(t, { config: config(0.299), keywords, spend });
  const before = await snapshot(over);
  await assertRejected(runDemand(opts(over, srv, seams())), 'DEMAND_CAP_MONTH', (err) => {
    assert.match(err.message, /0\.300\b/);
    assert.match(err.message, /0\.299\b/);
  });
  assert.equal(srv.requests.length, 0);
  assert.deepEqual(await snapshot(over), before);

  const equal = await workspace(t, { config: config(0.3), keywords, spend });
  await runDemand(opts(equal, srv, seams()));
  assert.equal(srv.requests.length, 2);
  assert.deepEqual(await readSpend(equal), { months: { '2026-10': { usd: 0.3, requests: 3 } } });
});

// ═══ Configuration and credentials ═════════════════════════════════════

test('a provider other than dataforseo rejects DEMAND_NOT_CONFIGURED naming it, or free when none is set, dry run or not', async (t) => {
  // AC-10
  const srv = await dfsServer(t, {});
  const cases = [
    [{ provider: 'openseo', cap_per_run: 1, cap_per_month: 5 }, 'openseo'],
    [undefined, 'free'],
    [{ provider: 'free' }, 'free'],
  ];
  for (const [demand, name] of cases) {
    const config = { ui_locale: 'en', page_locales: [EN_US], ...(demand ? { demand } : {}) };
    const home = await workspace(t, { config, keywords: 'query,market,cluster,volume\nflashcards,en,core,\n' });
    const before = await snapshot(home);
    for (const yes of [false, true]) {
      await assertRejected(runDemand(opts(home, srv, seams(), { yes })), 'DEMAND_NOT_CONFIGURED', (err) => {
        assert.ok(err.message.includes(name), err.message);
      });
    }
    assert.deepEqual(await snapshot(home), before);
  }
  assert.equal(srv.requests.length, 0);
});

test('a --yes run without DATAFORSEO_LOGIN or DATAFORSEO_PASSWORD rejects DEMAND_NO_CREDENTIALS naming both variables and no value', async (t) => {
  // AC-5
  const srv = await dfsServer(t, {});
  for (const env of [{}, { DATAFORSEO_LOGIN: LOGIN }, { DATAFORSEO_PASSWORD: PASSWORD }, { DATAFORSEO_LOGIN: LOGIN, DATAFORSEO_PASSWORD: '' }]) {
    const home = await workspace(t, { config: demandConfig({}), keywords: mainKeywords() });
    const before = await snapshot(home);
    await assertRejected(runDemand(opts(home, srv, seams(), { env })), 'DEMAND_NO_CREDENTIALS', (err) => {
      assert.ok(err.message.includes('DATAFORSEO_LOGIN'), err.message);
      assert.ok(err.message.includes('DATAFORSEO_PASSWORD'), err.message);
      assert.equal(err.message.includes(LOGIN), false, err.message);
    });
    assert.deepEqual(await snapshot(home), before);
  }
  assert.equal(srv.requests.length, 0);

  // Credentials come from the env argument only, never from process.env.
  process.env.DATAFORSEO_LOGIN = LOGIN;
  process.env.DATAFORSEO_PASSWORD = PASSWORD;
  try {
    const home = await workspace(t, { config: demandConfig({}), keywords: mainKeywords() });
    await assertRejected(runDemand(opts(home, srv, seams(), { env: {} })), 'DEMAND_NO_CREDENTIALS');
  } finally {
    delete process.env.DATAFORSEO_LOGIN;
    delete process.env.DATAFORSEO_PASSWORD;
  }
  assert.equal(srv.requests.length, 0);
});

test('no candidates: the dry run and the --yes run both make no request, write no spend and return zero tasks', async (t) => {
  // EC-1
  const keywords = [MAIN_HEADER, 'example cards flashcards,en,brand,,yes,,gsc,', 'flashcard maker,en,core,5000,,,gsc,'].join('\n') + '\n';
  const srv = await dfsServer(t, {});
  for (const yes of [false, true]) {
    const home = await workspace(t, { config: demandConfig({}), keywords });
    const before = await snapshot(home);
    const result = await runDemand(opts(home, srv, seams(), { yes }));
    assert.deepEqual([result.tasks, result.keywords, result.estimate, result.spent], [0, 0, 0, 0]);
    assert.equal(await exists(spendFile(home)), false);
    assert.equal(await readFile(keywordsFile(home), 'utf8'), before['seo-machine/cards.example.com/research/keywords.csv']);
  }
  assert.equal(srv.requests.length, 0);
});

// ═══ API errors ════════════════════════════════════════════════════════

test('HTTP 401 and 403 reject DEMAND_AUTH without the credential in the message or on disk', async (t) => {
  // ERR-1
  for (const status of [401, 403]) {
    const srv = await dfsServer(t, {
      fail: { 0: { status, body: { status_code: 40100, status_message: 'You are not authorized to access this resource.' } } },
    });
    const home = await workspace(t, { config: demandConfig({}, { page_locales: [EN_US] }), keywords: 'query,market,cluster,volume\nflashcards,en,core,\n' });
    await assertRejected(runDemand(opts(home, srv, seams())), 'DEMAND_AUTH');
    assert.equal(srv.requests.length, 1);
    assert.equal(await readFile(keywordsFile(home), 'utf8'), 'query,market,cluster,volume\nflashcards,en,core,\n');
    await assertNoSecretOnDisk(home);
  }
});

test('a top-level or task status_code other than 20000 rejects DEMAND_API with DataForSEO\'s status_message', async (t) => {
  // ERR-1
  const topLevel = { status: 200, body: { version: '0.1', status_code: 40200, status_message: 'Payment Required.', cost: 0, tasks_count: 0, tasks_error: 0, tasks: [] } };
  const taskLevel = {
    status: 200,
    body: {
      version: '0.1', status_code: 20000, status_message: 'Ok.', cost: 0, tasks_count: 1, tasks_error: 1,
      tasks: [{ id: 'x', status_code: 40501, status_message: 'Invalid Field: \'location_code\'.', cost: 0, result_count: 0, result: null }],
    },
  };
  for (const [response, message] of [[topLevel, 'Payment Required.'], [taskLevel, 'Invalid Field: \'location_code\'.']]) {
    const srv = await dfsServer(t, { fail: { 0: response } });
    const home = await workspace(t, { config: demandConfig({}, { page_locales: [EN_US] }), keywords: 'query,market,cluster,volume\nflashcards,en,core,\n' });
    await assertRejected(runDemand(opts(home, srv, seams())), 'DEMAND_API', (err) => {
      assert.ok(err.message.includes(message), err.message);
    });
    assert.equal(await readFile(keywordsFile(home), 'utf8'), 'query,market,cluster,volume\nflashcards,en,core,\n');
    await assertNoSecretOnDisk(home);
  }
});

test('a failure on request 2 keeps request 1\'s volumes in the csv and its spend in the ledger', async (t) => {
  // ERR-1, AC-8
  const failure = {
    status: 200,
    body: {
      version: '0.1', status_code: 20000, status_message: 'Ok.', cost: 0, tasks_count: 1, tasks_error: 1,
      tasks: [{ id: 'x', status_code: 40501, status_message: 'Invalid Field: \'keywords\'.', cost: 0, result_count: 0, result: null }],
    },
  };
  const home = await workspace(t, { config: demandConfig({}), keywords: mainKeywords() });
  const srv = await dfsServer(t, { volumes: MAIN_VOLUMES, costs: [0.1], fail: { 1: failure } });

  await assertRejected(runDemand(opts(home, srv, seams())), 'DEMAND_API', (err) => {
    assert.ok(err.message.includes('Invalid Field: \'keywords\'.'), err.message);
  });

  assert.equal(srv.requests.length, 2);
  // Whichever market went first is filled; the other is untouched.
  const firstLocation = srv.requests[0].json[0].location_code;
  const expected = firstLocation === 2840
    ? mainKeywords({ 'en|flashcards': '12100', 'en|Anki Alternative': '880', [`en|${Q80}`]: '10', [`en|${W10}`]: '0' }, EN_ANSWERED)
    : mainKeywords({ 'de|flashcards': '4400' }, DE_ANSWERED);
  assert.equal(await readFile(keywordsFile(home), 'utf8'), expected);
  // Request 2 came back HTTP 200 with a numeric cost (0): it was charged, so it is counted.
  assert.deepEqual((await readSpend(home)).months['2026-10'], { usd: 0.1, requests: 2 });
  assertStopLine(await logText(home), { requests: 2, spent: '0.100', code: 'DEMAND_API' });
  await assertNoSecretOnDisk(home);
});

// ═══ Caps against actual cost, the shared ledger, no re-billing ═══════

// Readings pinned by the tests below:
// - The log line keeps today's English words (requests, volumes = filled rows,
//   no data, spent). A stopped run's line also contains the error code, anywhere
//   in the line. `unmatched N` appears only when N > 0.
// - "requests" in the log line = POSTs made by this run.
// - volume_checked is the UTC date of `now`, as YYYY-MM-DD. When the column is
//   missing it is appended at the end; an existing column keeps its position.
// - "within the last 30 days" counts whole UTC days and includes day 30: a row
//   checked on 2026-09-13 is skipped at 2026-10-13T00:00Z; 2026-09-12 is requested.

const EX_SITE = 'example.com';
const EX_LOGIN = 'dfs-login@example.test';
const EX_PASSWORD = 'pw-fake-example-7d1e40';
const EX_CREDS = { DATAFORSEO_LOGIN: EX_LOGIN, DATAFORSEO_PASSWORD: EX_PASSWORD };
const EX_SECRETS = [EX_LOGIN, EX_PASSWORD, Buffer.from(`${EX_LOGIN}:${EX_PASSWORD}`).toString('base64')];

const exWorkspace = (t, fields) => workspace(t, { ...fields, site: EX_SITE });
const exOpts = (home, srv, s, extra = {}) => opts(home, srv, s, { site: EX_SITE, env: { ...EX_CREDS }, ...extra });
const exConfig = (demand, page_locales = [EN_US]) => ({
  ui_locale: 'en',
  page_locales,
  demand: { provider: 'dataforseo', cap_per_run: 1, cap_per_month: 5, ...demand },
});
const exSpend = async (home) => JSON.parse(await readFile(spendFile(home, EX_SITE), 'utf8'));
const exLog = async (home) => logEntries(await logText(home, EX_SITE));
const exCsv = (home) => readFile(keywordsFile(home, EX_SITE), 'utf8');
const sentKeywords = (srv) => srv.requests.flatMap((r) => r.json[0].keywords.map((k) => k.toLowerCase())).sort();

// Exactly one demand line, naming the stop code and the given counts.
function assertStopLine(logText, { requests, filled, noData, spent, code }) {
  const lines = logEntries(logText);
  assert.equal(lines.length, 1, lines.join('\n'));
  const [line] = lines;
  assert.ok(line.startsWith(`${LOG_PREFIX}demand · `), line);
  if (requests !== undefined) assert.match(line, new RegExp(`\\brequests ${requests}\\b`));
  if (filled !== undefined) assert.match(line, new RegExp(`\\bvolumes ${filled}\\b`));
  if (noData !== undefined) assert.match(line, new RegExp(`\\bno data ${noData}\\b`));
  if (spent !== undefined) assert.match(line, new RegExp(`\\bspent \\$${spent.replace('.', '\\.')}\\b`));
  assert.match(line, new RegExp(`\\b${code}\\b`));
  return line;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

const TWO_MARKET_KEYWORDS = 'query,market,cluster,volume\nflashcards,en,core,\nkarteikarten,de,core,\n';

test('the review case: three tasks priced 0.05 but charged 0.2 under a 0.15 run cap make one request, spend 0.2 and stop DEMAND_CAP_RUN', async (t) => {
  const queries = Array.from({ length: 2500 }, (_, i) => `kw ${String(i).padStart(4, '0')}`);
  const keywords = ['query,market,cluster,volume', ...queries.map((q) => `${q},en,core,`)].join('\n') + '\n';
  const volumes = Object.fromEntries(queries.map((q, i) => [`2840|${q}`, i + 1]));
  const home = await exWorkspace(t, { config: exConfig({ price_per_request: 0.05, cap_per_run: 0.15 }), keywords });
  const srv = await dfsServer(t, { volumes, costs: [0.2, 0.2, 0.2] });

  await assertRejected(runDemand(exOpts(home, srv, seams())), 'DEMAND_CAP_RUN');

  assert.equal(srv.requests.length, 1);
  assert.equal(srv.requests[0].json[0].keywords.length, 1000);
  assert.deepEqual(await exSpend(home), { months: { '2026-10': { usd: 0.2, requests: 1 } } });
  // The charged task's volumes are kept.
  const sent = new Set(sentKeywords(srv));
  const filledRows = (await exCsv(home)).split('\n').slice(1).filter((l) => /,\d+,2026-10-13$/.test(l));
  assert.equal(filledRows.length, 1000);
  assert.ok(filledRows.every((l) => sent.has(l.split(',')[0])));
  assertStopLine(await logText(home, EX_SITE), { requests: 1, filled: 1000, noData: 0, spent: '0.200', code: 'DEMAND_CAP_RUN' });
  await assertNoSecretOnDisk(home, EX_SECRETS);
});

test('the next request is projected at the highest cost charged so far, not at the configured price, for both caps', async (t) => {
  // price 0.05, charged 0.1: after one task, 0.1 + 0.05 fits a 0.15 cap, 0.1 + 0.1 does not.
  const cases = [
    [{ cap_per_run: 0.15 }, 'DEMAND_CAP_RUN'],
    [{ cap_per_month: 0.15 }, 'DEMAND_CAP_MONTH'],
  ];
  for (const [caps, code] of cases) {
    const home = await exWorkspace(t, { config: exConfig({ price_per_request: 0.05, ...caps }, [EN_US, DE_DE]), keywords: TWO_MARKET_KEYWORDS });
    const srv = await dfsServer(t, { costs: [0.1, 0.1] });
    await assertRejected(runDemand(exOpts(home, srv, seams())), code);
    assert.equal(srv.requests.length, 1, code);
    assert.deepEqual(await exSpend(home), { months: { '2026-10': { usd: 0.1, requests: 1 } } });
    assertStopLine(await logText(home, EX_SITE), { requests: 1, spent: '0.100', code });
  }

  // Control: a 0.2 cap holds both tasks.
  const home = await exWorkspace(t, { config: exConfig({ price_per_request: 0.05, cap_per_run: 0.2, cap_per_month: 0.2 }, [EN_US, DE_DE]), keywords: TWO_MARKET_KEYWORDS });
  const srv = await dfsServer(t, { costs: [0.1, 0.1] });
  const result = await runDemand(exOpts(home, srv, seams()));
  assert.equal(srv.requests.length, 2);
  assert.equal(result.spent, 0.2);

  // Highest, not the most recent: charged 0.2 then 0.01, the third task is projected at 0.2.
  const three = await exWorkspace(t, {
    config: exConfig({ price_per_request: 0.01, cap_per_run: 0.409 }, [EN_US, DE_DE, RU_RU]),
    keywords: 'query,market,cluster,volume\na,en,c,\nb,de,c,\nc,ru,c,\n',
  });
  const srv3 = await dfsServer(t, { costs: [0.2, 0.01, 0.01] });
  await assertRejected(runDemand(exOpts(three, srv3, seams())), 'DEMAND_CAP_RUN');
  assert.equal(srv3.requests.length, 2);
  assert.deepEqual(await exSpend(three), { months: { '2026-10': { usd: 0.21, requests: 2 } } });
});

test('two runs interleaved on one workspace both land in spend.json', async (t) => {
  const keywords = 'query,market,cluster,volume\nflashcards,en,core,\n';
  const home = await exWorkspace(t, { config: exConfig({}), keywords });
  const srvA = await dfsServer(t, { volumes: { '2840|flashcards': 100 }, costs: [0.075] });
  const srvB = await dfsServer(t, { volumes: { '2840|flashcards': 100 }, costs: [0.075] });

  // Run A's first response is held until run B has finished.
  const aPosted = deferred();
  const release = deferred();
  const fetchA = async (url, init) => {
    const res = await realFetch(url, init);
    aPosted.resolve();
    await release.promise;
    return res;
  };
  const a = runDemand(exOpts(home, srvA, seams(), { fetch: fetchA })).then((r) => ({ r }), (e) => ({ e }));
  const early = await Promise.race([aPosted.promise.then(() => null), a]);
  assert.equal(early, null, `run A settled before posting: ${JSON.stringify(early)}`);

  await runDemand(exOpts(home, srvB, seams()));
  release.resolve();
  const outcome = await a;
  assert.equal(outcome.e, undefined, String(outcome.e));

  assert.equal(srvA.requests.length, 1);
  assert.equal(srvB.requests.length, 1);
  assert.deepEqual(await exSpend(home), { months: { '2026-10': { usd: 0.15, requests: 2 } } });
  assert.equal((await exLog(home)).length, 2);
});

test('the month cap is checked against spend.json as it is now: another run\'s spend stops this one with DEMAND_CAP_MONTH', async (t) => {
  // cap_per_month 0.25, every task priced and charged 0.075. A posts task 1 and is held
  // with 0.075 reserved; B (0.075 reserved by A + its 0.15 fits) charges 0.15 in two
  // tasks; A's charge lands at 0.225; A's task 2 would make 0.3 > 0.25.
  const home = await exWorkspace(t, { config: exConfig({ cap_per_month: 0.25, price_per_request: 0.075 }, [EN_US, DE_DE]), keywords: TWO_MARKET_KEYWORDS });
  const srvA = await dfsServer(t, { costs: [0.075, 0.075] });
  const srvB = await dfsServer(t, { costs: [0.075, 0.075] });
  const aPosted = deferred();
  const release = deferred();
  let aCalls = 0;
  const fetchA = async (url, init) => {
    const res = await realFetch(url, init);
    if (aCalls++ === 0) {
      aPosted.resolve();
      await release.promise;
    }
    return res;
  };
  const a = runDemand(exOpts(home, srvA, seams(), { fetch: fetchA })).then((r) => ({ r }), (e) => ({ e }));
  const early = await Promise.race([aPosted.promise.then(() => null), a]);
  assert.equal(early, null, `run A settled before posting: ${JSON.stringify(early)}`);

  await runDemand(exOpts(home, srvB, seams()));
  assert.equal(srvB.requests.length, 2);
  release.resolve();
  const outcome = await a;

  assert.equal(outcome.e?.code, 'DEMAND_CAP_MONTH', String(outcome.e ?? JSON.stringify(outcome.r)));
  assert.equal(srvA.requests.length, 1);
  assert.deepEqual(await exSpend(home), { months: { '2026-10': { usd: 0.225, requests: 3 } } });
  const lines = await exLog(home);
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.equal(lines.filter((l) => l.includes('DEMAND_CAP_MONTH')).length, 1, lines.join('\n'));
});

test('a task DataForSEO charged but answered with an error is recorded, then the run stops DEMAND_API', async (t) => {
  const topLevel = { status: 200, body: { version: '0.1', status_code: 50000, status_message: 'Internal Error.', cost: 0.05, tasks_count: 0, tasks_error: 1, tasks: [] } };
  const taskLevel = {
    status: 200,
    body: {
      version: '0.1', status_code: 20000, status_message: 'Ok.', cost: 0.05, tasks_count: 1, tasks_error: 1,
      tasks: [{ id: 'x', status_code: 40501, status_message: 'Invalid Field.', cost: 0.05, result_count: 0, result: null }],
    },
  };
  for (const failure of [topLevel, taskLevel]) {
    const home = await exWorkspace(t, { config: exConfig({}, [EN_US, DE_DE]), keywords: TWO_MARKET_KEYWORDS });
    const srv = await dfsServer(t, { costs: [0.1], fail: { 1: failure } });
    await assertRejected(runDemand(exOpts(home, srv, seams())), 'DEMAND_API');
    assert.equal(srv.requests.length, 2);
    assert.deepEqual(await exSpend(home), { months: { '2026-10': { usd: 0.15, requests: 2 } } });
    assertStopLine(await logText(home, EX_SITE), { requests: 2, spent: '0.150', code: 'DEMAND_API' });
    await assertNoSecretOnDisk(home, EX_SECRETS);
  }
});

test('a run stopped by DEMAND_AUTH after its POST writes one log line naming the code and no credential', async (t) => {
  const home = await exWorkspace(t, { config: exConfig({}), keywords: 'query,market,cluster,volume\nflashcards,en,core,\n' });
  const srv = await dfsServer(t, { fail: { 0: { status: 401, body: { status_code: 40100, status_message: 'You are not authorized to access this resource.' } } } });

  await assertRejected(runDemand(exOpts(home, srv, seams())), 'DEMAND_AUTH');

  assert.equal(srv.requests.length, 1);
  assertStopLine(await logText(home, EX_SITE), { spent: '0.000', code: 'DEMAND_AUTH' });
  await assertNoSecretOnDisk(home, EX_SECRETS);
});

test('every answered keyword gets volume_checked = today, volume or not, and the column is added when missing', async (t) => {
  const home = await exWorkspace(t, {
    config: exConfig({}),
    keywords: 'query,market,cluster,volume\nflashcards,en,core,\nno data kw,en,core,\nflashcard maker,en,core,5000\n',
  });
  const srv = await dfsServer(t, { volumes: { '2840|flashcards': 12100, '2840|no data kw': null }, costs: [0.075] });

  await runDemand(exOpts(home, srv, seams()));

  assert.equal(await exCsv(home), [
    'query,market,cluster,volume,volume_checked',
    `flashcards,en,core,12100,${TODAY}`,
    `no data kw,en,core,,${TODAY}`,
    'flashcard maker,en,core,5000,',
  ].join('\n') + '\n');

  // An existing column keeps its place; an old date on an answered row is replaced,
  // a row that was not requested keeps its date.
  const home2 = await exWorkspace(t, {
    config: exConfig({}),
    keywords: 'query,volume_checked,market,cluster,volume\nflashcards,2026-08-01,en,core,\nanki,,en,core,\nold,2026-08-01,en,core,300\n',
  });
  const srv2 = await dfsServer(t, { volumes: { '2840|flashcards': 12100 }, costs: [0.075] });
  await runDemand(exOpts(home2, srv2, seams()));
  assert.equal(await exCsv(home2), [
    'query,volume_checked,market,cluster,volume',
    `flashcards,${TODAY},en,core,12100`,
    `anki,${TODAY},en,core,`,
    'old,2026-08-01,en,core,300',
  ].join('\n') + '\n');
});

test('planning skips a row checked within the last 30 days and requests one checked 31 days ago', async (t) => {
  const keywords = [
    'query,market,cluster,volume,volume_checked',
    'ten days,en,core,,2026-10-03',
    'thirty one days,en,core,,2026-09-12',
    'never checked,en,core,,',
    'has volume,en,core,40,2026-01-01',
  ].join('\n') + '\n';
  const home = await exWorkspace(t, { config: exConfig({}), keywords });
  const srv = await dfsServer(t, { costs: [0.075] });

  const dry = await runDemand(exOpts(home, srv, seams(), { yes: false }));
  assert.deepEqual([dry.tasks, dry.keywords], [1, 2]);

  await runDemand(exOpts(home, srv, seams()));
  assert.equal(srv.requests.length, 1);
  assert.deepEqual(sentKeywords(srv), ['never checked', 'thirty one days']);
});

test('the 30-day window includes day 30 and ends there, in UTC days', async (t) => {
  // At 2026-10-13T00:00Z: 2026-09-13 is exactly 30 days back (skipped), 2026-09-12 is 31 (requested).
  const keywords = [
    'query,market,cluster,volume,volume_checked',
    'thirty days,en,core,,2026-09-13',
    'thirty one days,en,core,,2026-09-12',
  ].join('\n') + '\n';
  const home = await exWorkspace(t, { config: exConfig({}), keywords });
  const srv = await dfsServer(t, { costs: [0.075] });

  await runDemand(exOpts(home, srv, seams(), { now: new Date('2026-10-13T00:00:00Z') }));

  assert.equal(srv.requests.length, 1);
  assert.deepEqual(sentKeywords(srv), ['thirty one days']);
});

test('three --yes runs over one no-data keyword make exactly one request, one charge and one log line', async (t) => {
  const home = await exWorkspace(t, { config: exConfig({}), keywords: 'query,market,cluster,volume\nno data kw,en,core,\n' });
  const srv = await dfsServer(t, { volumes: { '2840|no data kw': null }, costs: [0.075] });

  for (const now of [NOW, new Date('2026-10-14T09:00:00Z'), new Date('2026-10-20T09:00:00Z')]) {
    await runDemand(exOpts(home, srv, seams(), { now }));
  }

  assert.equal(srv.requests.length, 1);
  assert.deepEqual(await exSpend(home), { months: { '2026-10': { usd: 0.075, requests: 1 } } });
  assert.equal(await exCsv(home), `query,market,cluster,volume,volume_checked\nno data kw,en,core,,${TODAY}\n`);
  assert.deepEqual(await exLog(home), [
    `${LOG_PREFIX}demand · dataforseo · requests 1 · volumes 0 · no data 1 · spent $0.075 (estimate $0.090) · this month $0.075 of $5.000`,
  ]);
});

test('filled counts the rows updated (matched case-insensitively), and an answered keyword with no row is counted as unmatched', async (t) => {
  const keywords = 'query,market,cluster,volume\nFlashcards,en,core,\nflashcards,en,core,\nFLASHCARDS,en,core,\nanki,en,core,\n';
  const home = await exWorkspace(t, { config: exConfig({}), keywords });
  const item = (keyword, search_volume) => ({ keyword, location_code: 2840, language_code: 'en', search_volume });
  const answer = {
    status: 200,
    body: {
      version: '0.1', status_code: 20000, status_message: 'Ok.', cost: 0.075, tasks_count: 1, tasks_error: 0,
      tasks: [{
        id: 'x', status_code: 20000, status_message: 'Ok.', cost: 0.075, result_count: 3,
        // 2 items with a volume, 1 without; the volume lands on 3 rows; "flash cards" has no row.
        result: [item('flashcards', 100), item('anki', null), item('flash cards', 70)],
      }],
    },
  };
  const srv = await dfsServer(t, { fail: { 0: answer } });

  await runDemand(exOpts(home, srv, seams()));

  assert.equal(await exCsv(home), [
    'query,market,cluster,volume,volume_checked',
    `Flashcards,en,core,100,${TODAY}`,
    `flashcards,en,core,100,${TODAY}`,
    `FLASHCARDS,en,core,100,${TODAY}`,
    `anki,en,core,,${TODAY}`,
  ].join('\n') + '\n');
  const lines = await exLog(home);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /\bvolumes 3\b/);
  assert.match(lines[0], /\bno data 1\b/);
  assert.match(lines[0], /\bunmatched 1\b/);
});

// ═══ CLI ═══════════════════════════════════════════════════════════════

test('CLI: an unknown subcommand or a missing --site prints usage to stderr and exits 2', async (t) => {
  // ERR-2
  const { env } = await cliEnv(t);
  for (const args of [[], ['frobnicate', '--site', SITE], ['volumes']]) {
    const { code, stdout, stderr } = await runCli(args, env);
    assert.equal(code, 2, `${args.join(' ')}: ${stderr}`);
    assert.match(stderr, /usage/i);
    assert.match(stderr, /volumes/);
    assert.equal(stdout, '');
  }
});

test('CLI dry run prints the estimate line first, then the skipped counts, writes nothing and exits 0', async (t) => {
  // AC-3, ERR-2
  const { home, env } = await cliEnv(t, CREDS);
  const ws = await seedCliWorkspace(home, { config: demandConfig({}), keywords: mainKeywords() });
  const before = await snapshot(ws);

  const { code, stdout, stderr } = await runCli(['volumes', '--site', SITE], env);

  assert.equal(code, 0, stderr);
  const lines = stdout.split('\n');
  assert.equal(lines[0], 'estimate: 2 DataForSEO requests · 6 keywords · ~$0.180');
  const rest = lines.slice(1).join('\n');
  assert.match(rest, /\bskipped_market\b\D{0,3}1\b/);
  assert.match(rest, /\bskipped_length\b\D{0,3}2\b/);
  assert.match(rest, /\bskipped_location\b\D{0,3}1\b/);
  assert.deepEqual(await snapshot(ws), before);
  assert.equal(`${stdout}${stderr}`.includes(PASSWORD), false);
  assert.equal(`${stdout}${stderr}`.includes(LOGIN), false);
});

test('CLI dry run in Russian', async (t) => {
  // AC-3
  const { home, env } = await cliEnv(t);
  const config = demandConfig({}, { ui_locale: 'ru', page_locales: [EN_US, DE_DE, RU_RU, EN_GB, FR_CITY] });
  const keywords = ['query,market,cluster,volume', 'a,en,c,', 'b,de,c,', 'c,ru,c,', 'd,en-gb,c,', 'e,fr,c,'].join('\n') + '\n';
  await seedCliWorkspace(home, { config, keywords });

  const { code, stdout, stderr } = await runCli(['volumes', '--site', SITE], env);

  assert.equal(code, 0, stderr);
  assert.equal(stdout.split('\n')[0], 'оценка: 5 запросов к DataForSEO · 5 ключей · ~$0.450');
});

test('CLI --yes rejections exit 1 with the code on stderr, no secret anywhere, nothing written', async (t) => {
  // AC-4, AC-5, ERR-2
  const noCap = await cliEnv(t, CREDS);
  const ws1 = await seedCliWorkspace(noCap.home, {
    config: { ui_locale: 'en', page_locales: [EN_US, DE_DE], demand: { provider: 'dataforseo' } },
    keywords: mainKeywords(),
  });
  const r1 = await runCli(['volumes', '--site', SITE, '--yes'], noCap.env);
  assert.equal(r1.code, 1, r1.stderr);
  assert.match(r1.stderr, /^DEMAND_NO_CAP\b/);
  assert.equal(`${r1.stdout}${r1.stderr}`.includes(PASSWORD), false);
  assert.equal(`${r1.stdout}${r1.stderr}`.includes(LOGIN), false);
  assert.equal(await exists(path.join(ws1, 'spend.json')), false);
  assert.equal(await exists(path.join(ws1, 'log.md')), false);

  const noCreds = await cliEnv(t, { DATAFORSEO_LOGIN: LOGIN });
  const ws2 = await seedCliWorkspace(noCreds.home, { config: demandConfig({}), keywords: mainKeywords() });
  const r2 = await runCli(['volumes', '--site', SITE, '--yes'], noCreds.env);
  assert.equal(r2.code, 1, r2.stderr);
  assert.match(r2.stderr, /^DEMAND_NO_CREDENTIALS\b/);
  assert.match(r2.stderr, /DATAFORSEO_LOGIN/);
  assert.match(r2.stderr, /DATAFORSEO_PASSWORD/);
  assert.equal(`${r2.stdout}${r2.stderr}`.includes(LOGIN), false);
  assert.equal(await exists(path.join(ws2, 'spend.json')), false);
});

test('CLI with no candidates prints nothing to request, dry run or --yes, and exits 0', async (t) => {
  // EC-1, ERR-2
  for (const [args, locale, phrase] of [
    [['volumes', '--site', SITE], 'en', 'nothing to request'],
    [['volumes', '--site', SITE, '--yes'], 'en', 'nothing to request'],
    [['volumes', '--site', SITE, '--yes'], 'ru', 'нечего запрашивать'],
  ]) {
    const { home, env } = await cliEnv(t, CREDS);
    const ws = await seedCliWorkspace(home, {
      config: demandConfig({}, { ui_locale: locale }),
      keywords: [MAIN_HEADER, 'flashcard maker,en,core,5000,,,gsc,'].join('\n') + '\n',
    });
    const { code, stdout, stderr } = await runCli(args, env);
    assert.equal(code, 0, stderr);
    assert.ok(stdout.split('\n').map((l) => l.trim()).includes(phrase), stdout);
    assert.equal(await exists(path.join(ws, 'spend.json')), false);
  }
});

// ─── The trap ───

test('no test reached the real fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});
