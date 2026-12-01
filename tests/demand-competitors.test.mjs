// Demand run, `competitors` subcommand — acceptance tests for scripts/demand.mjs.
//
//   runCompetitors({ site, home, env, now, yes = false, fetch, apiBase, sleep,
//                    domain, limit = 500, contains, market })
//     → { estimate, tasks, rows, market, domain, spent, written, total }
//
// DataForSEO Labs ranked keywords of a competitor domain in one market from
// config.json page locales (`market` names the locale; it may be left out only
// when the site has one page locale). The estimate is price_ranked_call
// (0.014) + limit × price_ranked_row (0.0001), both overridable in config.demand.
// Money is counted in integer millionths of a dollar, so Labs' sub-cent prices
// add up exactly in the one shared spend.json ledger.
//   - Without `yes`: estimate only, no request, nothing written, no caps or
//     credentials needed.
//   - With `yes`: the caps and credentials of `volumes`, one POST to
//     /v3/dataforseo_labs/google/ranked_keywords/live, research/ranked-<domain>.csv
//     (keyword,market,volume,difficulty,intent,position,url,etv,source,fetched_at;
//     rows of other markets are kept), the charge in spend.json, one log.md line.
//   - Rejections: DEMAND_NOT_CONFIGURED, DEMAND_BAD_DOMAIN, DEMAND_BAD_LIMIT,
//     DEMAND_NO_MARKET, DEMAND_NO_CAP, DEMAND_CAP_RUN, DEMAND_CAP_MONTH,
//     DEMAND_NO_CREDENTIALS, DEMAND_AUTH, DEMAND_API. A missing source reads
//     «no data — not connected», a cap «holding —» with the numbers.

process.env.TZ = 'America/Los_Angeles';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { startMockServer } from './helpers/mock-server.mjs';
import { dfsOk, dfsTaskError, rankedItem } from './helpers/dfs-mock.mjs';
import { demandModule, wsDir, workspace, snapshot, exists, logEntries, seams as makeSeams, runCli, cliEnv } from './helpers/demand-harness.mjs';

const realFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const runCompetitors = async (opts) => (await demandModule()).runCompetitors(opts);
const seams = () => makeSeams(realFetch);

const SITE = 'cards.example.com';
const NOW = new Date('2026-11-29T10:00:00Z');
const NOW_ISO = NOW.toISOString();
const LOG_PREFIX = '- 2026-11-29 10:00 UTC · ';
const ENDPOINT = '/v3/dataforseo_labs/google/ranked_keywords/live';
const LOGIN = 'dfs-login@example.test';
const PASSWORD = 'pw-fake-labs-4c1a90';
const CREDS = { DATAFORSEO_LOGIN: LOGIN, DATAFORSEO_PASSWORD: PASSWORD };
const BASIC = Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64');

const EN_US = { locale: 'en', market: { hl: 'en', gl: 'us' } };
const DE_DE = { locale: 'de', market: { hl: 'de', gl: 'de' } };
const ES_NO_GL = { locale: 'es', market: { hl: 'es' } };
const config = (demand = {}, extra = {}) => ({
  ui_locale: 'en',
  page_locales: [EN_US],
  demand: { provider: 'dataforseo', cap_per_run: 1, cap_per_month: 5, ...demand },
  ...extra,
});

const ITEMS = [
  rankedItem({ keyword: 'rival cards', volume: 1300, difficulty: 12, intent: 'navigational', position: 1, url: 'https://rivalcards.example/', etv: 900.5 }),
  rankedItem({ keyword: 'markdown flashcards', volume: 210, difficulty: 30, intent: 'commercial', position: 4, url: 'https://rivalcards.example/docs/', etv: 12.25 }),
  rankedItem({ keyword: 'spaced repetition, explained', volume: null, difficulty: null, intent: null, position: 18, url: 'https://rivalcards.example/blog/srs', etv: null }),
];
const CSV_HEADER = 'keyword,market,volume,difficulty,intent,position,url,etv,source,fetched_at';
const CSV_EN = [
  `rival cards,en,1300,12,navigational,1,https://rivalcards.example/,900.5,dataforseo_labs,${NOW_ISO}`,
  `markdown flashcards,en,210,30,commercial,4,https://rivalcards.example/docs/,12.25,dataforseo_labs,${NOW_ISO}`,
  `"spaced repetition, explained",en,,,,18,https://rivalcards.example/blog/srs,,dataforseo_labs,${NOW_ISO}`,
];

const rankedFile = (home, domain = 'rivalcards.example') => path.join(wsDir(home, SITE), 'research', `ranked-${domain}.csv`);
const spendFile = (home) => path.join(wsDir(home, SITE), 'spend.json');
const logFile = (home) => path.join(wsDir(home, SITE), 'log.md');
const readSpend = async (home) => JSON.parse(await readFile(spendFile(home), 'utf8'));

function labsHandler({ items = ITEMS, total = 2402, costs = [], fail = {} } = {}) {
  let n = 0;
  return (record) => {
    const i = n++;
    if (fail[i]) return fail[i];
    if (record.method !== 'POST' || record.url !== ENDPOINT) return { status: 404, body: { status_code: 40400, status_message: `unexpected ${record.url}` } };
    return dfsOk({
      cost: costs[i],
      data: record.json[0],
      result: [{ se_type: 'google', target: record.json[0].target, location_code: record.json[0].location_code, language_code: record.json[0].language_code, total_count: total, items_count: items.length, items }],
    });
  };
}

async function labsServer(t, opts) {
  const srv = await startMockServer(labsHandler(opts));
  t.after(() => srv.close());
  return srv;
}

const opts = (home, srv, s, extra = {}) => ({
  site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: s.fetch, apiBase: srv.base, sleep: s.sleep, domain: 'rivalcards.example', ...extra,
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

// ═══ Dry run and planning ═══════════════════════════════════════════════

test('a dry run returns the estimate for the limit, makes no request, writes nothing and needs no caps or credentials', async (t) => {
  const home = await workspace(t, SITE, { config: config({ cap_per_run: undefined, cap_per_month: undefined }) });
  const before = await snapshot(home);
  const base = { site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, domain: 'rivalcards.example' };

  const r500 = await runCompetitors(base);
  assert.equal(r500.estimate, 0.064);
  assert.equal(r500.tasks, 1);
  assert.equal(r500.rows, 500);
  assert.equal(r500.market, 'en');
  assert.equal(r500.spent, 0);
  assert.equal((await runCompetitors({ ...base, limit: 100 })).estimate, 0.024);
  assert.deepEqual(await snapshot(home), before);
});

test('config.demand.price_ranked_call and price_ranked_row replace the default prices', async (t) => {
  const home = await workspace(t, SITE, { config: config({ price_ranked_call: 0.02, price_ranked_row: 0.00015 }) });
  const r = await runCompetitors({ site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, domain: 'rivalcards.example', limit: 200 });
  assert.equal(r.estimate, 0.05);
});

test('the market is the only page locale, or the one --market names; several without --market, an unknown one or one without a location reject DEMAND_NO_MARKET', async (t) => {
  const home = await workspace(t, SITE, { config: config({}, { page_locales: [EN_US, DE_DE, ES_NO_GL] }) });
  const base = { site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, domain: 'rivalcards.example' };

  const none = await rejects(runCompetitors(base));
  assert.equal(none.code, 'DEMAND_NO_MARKET');
  assert.match(none.message, /--market/);
  assert.match(none.message, /\ben\b.*\bde\b.*\bes\b/);
  assert.equal((await rejects(runCompetitors({ ...base, market: 'fr' }))).code, 'DEMAND_NO_MARKET');
  const noLocation = await rejects(runCompetitors({ ...base, market: 'es' }));
  assert.equal(noLocation.code, 'DEMAND_NO_MARKET');
  assert.match(noLocation.message, /gl|location_code/);
  assert.equal((await runCompetitors({ ...base, market: 'de' })).market, 'de');
});

test('a provider other than dataforseo rejects DEMAND_NOT_CONFIGURED, dry run or not', async (t) => {
  for (const yes of [false, true]) {
    const home = await workspace(t, SITE, { config: { ui_locale: 'en', page_locales: [EN_US] } });
    const err = await rejects(runCompetitors({ site: SITE, home, env: { ...CREDS }, now: NOW, yes, fetch: noFetch, sleep: async () => {}, domain: 'rivalcards.example' }));
    assert.equal(err.code, 'DEMAND_NOT_CONFIGURED');
  }
});

test('a domain that is not a host rejects DEMAND_BAD_DOMAIN, a limit outside 1–1000 rejects DEMAND_BAD_LIMIT', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const base = { site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {} };
  for (const domain of [undefined, '', '../etc', 'rivalcards.example/../x', 'a b']) {
    assert.equal((await rejects(runCompetitors({ ...base, domain }))).code, 'DEMAND_BAD_DOMAIN', String(domain));
  }
  for (const limit of [0, 1001, 2.5, 'ten', -1]) {
    assert.equal((await rejects(runCompetitors({ ...base, domain: 'rivalcards.example', limit }))).code, 'DEMAND_BAD_LIMIT', String(limit));
  }
  assert.equal((await runCompetitors({ ...base, domain: 'rivalcards.example', limit: '1000' })).rows, 1000);
});

// ═══ The --yes run ══════════════════════════════════════════════════════

test('the run posts one Labs task with Basic auth, writes research/ranked-<domain>.csv, charges the answer\'s cost in spend.json and logs one line', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const srv = await labsServer(t, { costs: [0.0143] });
  const s = seams();

  const result = await runCompetitors(opts(home, srv, s, { domain: 'https://www.Rivalcards.example/', limit: 100 }));

  assert.equal(srv.requests.length, 1);
  const req = srv.requests[0];
  assert.equal(req.headers.authorization, `Basic ${BASIC}`);
  assert.deepEqual(req.json, [{
    target: 'rivalcards.example',
    language_code: 'en',
    location_code: 2840,
    limit: 100,
    order_by: ['keyword_data.keyword_info.search_volume,desc'],
  }]);
  assert.equal(await readFile(rankedFile(home), 'utf8'), [CSV_HEADER, ...CSV_EN].join('\n') + '\n');
  assert.equal(result.spent, 0.0143);
  assert.equal(result.written, 3);
  assert.equal(result.total, 2402);
  assert.deepEqual(await readSpend(home), { months: { '2026-11': { usd: 0.0143, requests: 1 } } });
  assert.deepEqual(logEntries(await readFile(logFile(home), 'utf8')), [
    `${LOG_PREFIX}demand · dataforseo labs · rivalcards.example · en · rows 3 of 2402 · spent $0.0143 (estimate $0.024) · this month $0.0143 of $5.000`,
  ]);
});

test('--contains adds a like filter on the keyword', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const srv = await labsServer(t, { costs: [0.02] });
  await runCompetitors(opts(home, srv, seams(), { contains: 'flashcard' }));
  assert.deepEqual(srv.requests[0].json[0].filters, [['keyword_data.keyword', 'like', '%flashcard%']]);
});

test('a re-run for one market replaces that market\'s rows and keeps the other markets\' rows', async (t) => {
  const old = [CSV_HEADER, 'old en row,en,5,,,9,https://rivalcards.example/x,,dataforseo_labs,2026-10-01T00:00:00.000Z', 'karteikarten,de,90,,,3,https://rivalcards.example/de,,dataforseo_labs,2026-10-01T00:00:00.000Z'].join('\n') + '\n';
  const home = await workspace(t, SITE, { config: config({}, { page_locales: [EN_US, DE_DE] }), files: { 'research/ranked-rivalcards.example.csv': old } });
  const srv = await labsServer(t, { costs: [0.02] });
  await runCompetitors(opts(home, srv, seams(), { market: 'en' }));
  assert.equal(await readFile(rankedFile(home), 'utf8'), [
    CSV_HEADER,
    'karteikarten,de,90,,,3,https://rivalcards.example/de,,dataforseo_labs,2026-10-01T00:00:00.000Z',
    ...CSV_EN,
  ].join('\n') + '\n');
});

test('sub-cent costs add up exactly in the ledger shared with volumes', async (t) => {
  const home = await workspace(t, SITE, { config: config(), spend: { months: { '2026-11': { usd: 0.15, requests: 2 }, '2026-10': { usd: 0.3, requests: 4 } } } });
  const srv = await labsServer(t, { costs: [0.0612, 0.0145] });
  await runCompetitors(opts(home, srv, seams()));
  await runCompetitors(opts(home, srv, seams()));
  assert.deepEqual(await readSpend(home), { months: { '2026-11': { usd: 0.2257, requests: 4 }, '2026-10': { usd: 0.3, requests: 4 } } });
});

test('an answer without cost is charged at the estimate', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const srv = await labsServer(t);
  const r = await runCompetitors(opts(home, srv, seams(), { limit: 10 }));
  assert.equal(r.spent, 0.015);
  assert.deepEqual(await readSpend(home), { months: { '2026-11': { usd: 0.015, requests: 1 } } });
});

// ═══ Caps and credentials ═══════════════════════════════════════════════

test('an estimate above cap_per_run, or above what is left of cap_per_month, holds with the numbers and sends nothing; no caps rejects DEMAND_NO_CAP', async (t) => {
  const run = await workspace(t, SITE, { config: config({ cap_per_run: 0.063 }) });
  const e1 = await rejects(runCompetitors({ ...opts(run, { base: 'http://127.0.0.1:9' }, seams()), fetch: noFetch }));
  assert.equal(e1.code, 'DEMAND_CAP_RUN');
  assert.match(e1.message, /holding —/);
  assert.match(e1.message, /0\.064\b/);
  assert.match(e1.message, /0\.063\b/);

  const month = await workspace(t, SITE, { config: config({ cap_per_month: 1 }), spend: { months: { '2026-11': { usd: 0.9361, requests: 9 } } } });
  const e2 = await rejects(runCompetitors({ ...opts(month, { base: 'http://127.0.0.1:9' }, seams()), fetch: noFetch }));
  assert.equal(e2.code, 'DEMAND_CAP_MONTH');
  assert.match(e2.message, /1\.0001\b/);
  assert.match(e2.message, /1\.000\b/);

  const none = await workspace(t, SITE, { config: config({ cap_per_run: undefined }) });
  assert.equal((await rejects(runCompetitors({ ...opts(none, { base: 'http://127.0.0.1:9' }, seams()), fetch: noFetch }))).code, 'DEMAND_NO_CAP');
  for (const home of [run, month, none]) assert.equal(await exists(logFile(home)), false);
});

test('a --yes run without credentials reads «no data — not connected» and names both variables; in Russian a cap reads «держу —»', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const err = await rejects(runCompetitors({ ...opts(home, { base: 'http://127.0.0.1:9' }, seams()), env: { DATAFORSEO_LOGIN: LOGIN }, fetch: noFetch }));
  assert.equal(err.code, 'DEMAND_NO_CREDENTIALS');
  assert.match(err.message, /no data — not connected/);
  assert.match(err.message, /DATAFORSEO_LOGIN/);
  assert.match(err.message, /DATAFORSEO_PASSWORD/);
  assert.equal(err.message.includes(LOGIN), false);

  const ru = await workspace(t, SITE, { config: config({ cap_per_run: 0.01 }, { ui_locale: 'ru' }) });
  const capped = await rejects(runCompetitors({ ...opts(ru, { base: 'http://127.0.0.1:9' }, seams()), fetch: noFetch }));
  assert.equal(capped.code, 'DEMAND_CAP_RUN');
  assert.match(capped.message, /держу —/);
  const ruCreds = await rejects(runCompetitors({ ...opts(await workspace(t, SITE, { config: config({}, { ui_locale: 'ru' }) }), { base: 'http://127.0.0.1:9' }, seams()), env: {}, fetch: noFetch }));
  assert.match(ruCreds.message, /нет данных — не подключено/);
});

test('a task error DataForSEO charged for is recorded, then the run stops DEMAND_API and writes no csv; HTTP 401 stops DEMAND_AUTH', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const srv = await labsServer(t, { fail: { 0: dfsTaskError({ message: 'Invalid Field: \'target\'.', cost: 0.014 }) } });
  const err = await rejects(runCompetitors(opts(home, srv, seams())));
  assert.equal(err.code, 'DEMAND_API');
  assert.match(err.message, /Invalid Field: 'target'\./);
  assert.deepEqual(await readSpend(home), { months: { '2026-11': { usd: 0.014, requests: 1 } } });
  assert.equal(await exists(rankedFile(home)), false);
  assert.match(logEntries(await readFile(logFile(home), 'utf8'))[0], /stopped DEMAND_API$/);

  const auth = await workspace(t, SITE, { config: config() });
  const srv401 = await labsServer(t, { fail: { 0: { status: 401, body: { status_code: 40100, status_message: 'You are not authorized.' } } } });
  const e401 = await rejects(runCompetitors(opts(auth, srv401, seams())));
  assert.equal(e401.code, 'DEMAND_AUTH');
  for (const text of Object.values(await snapshot(auth))) {
    assert.equal(text.includes(PASSWORD), false);
    assert.equal(text.includes(BASIC), false);
  }
});

// ═══ CLI ════════════════════════════════════════════════════════════════

test('CLI dry run prints the estimate line first and writes nothing; Russian too', async (t) => {
  const { home, env } = await cliEnv(t);
  const ws = wsDir(home, SITE);
  await workspaceAt(ws, config());
  const before = await snapshot(ws);
  const r = await runCli(['competitors', '--site', SITE, '--domain', 'rivalcards.example', '--limit', '100'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split('\n')[0], 'estimate: 1 DataForSEO request · up to 100 rows · ~$0.024');
  assert.deepEqual(await snapshot(ws), before);

  const ru = await cliEnv(t);
  await workspaceAt(wsDir(ru.home, SITE), config({}, { ui_locale: 'ru' }));
  const r2 = await runCli(['competitors', '--site', SITE, '--domain', 'rivalcards.example'], ru.env);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(r2.stdout.split('\n')[0], 'оценка: 1 запрос к DataForSEO · до 500 строк · ~$0.064');
});

test('CLI: competitors without --domain prints usage and exits 2; a --yes rejection exits 1 with the code', async (t) => {
  const { home, env } = await cliEnv(t);
  await workspaceAt(wsDir(home, SITE), config());
  const usage = await runCli(['competitors', '--site', SITE], env);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /competitors --site <host> --domain <domain>/);
  const r = await runCli(['competitors', '--site', SITE, '--domain', 'rivalcards.example', '--yes'], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^DEMAND_NO_CREDENTIALS: /);
});

async function workspaceAt(ws, cfg) {
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(path.join(ws, 'research'), { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
}

test('no test reached the real fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});
