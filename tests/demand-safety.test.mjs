// Demand run — the money and file-safety rules shared by the paid subcommands.
//
//   - Prices (price_per_request, price_serp, price_ranked_call, price_ranked_row)
//     and caps must be finite numbers ≥ 0. A bad price rejects DEMAND_BAD_PRICE
//     before any request, dry run included; a bad cap (Infinity too) is no cap:
//     DEMAND_NO_CAP. sendPaid stops DEMAND_BAD_PRICE on a projection that is not
//     a finite number ≥ 0, before it sends anything.
//   - A dry run with work to do lists every check the --yes run would fail, as
//     `blockers` [{ code, message }]: caps, the estimate against them, credentials.
//     The CLI prints each message after the estimate and still exits 0.
//   - The volumes estimate prices a request at DataForSEO's Live price, $0.09.
//   - spend.json charges take an exclusive lock (spend.json.lock) holding the
//     holder's pid: parallel charges, in one process or many, never lose one. A
//     lock is stale when its pid is dead, or, with no readable pid, when it is
//     older than the stale timeout; one run wins its takeover.
//   - A paid request reserves its projected cost in spend.json first, under the
//     lock, against the month cap; the answer settles it. A failed request frees
//     its reservation, a crash leaves it visible: the estimate run names it.
//   - A charge spend.json cannot record is written to log.md and stderr, and the
//     paid answer is still kept.
//   - serp files are named <slug>-<10 hex of sha1(query)>.json, so queries with
//     one slug never share a file, and a saved SERP counts as fresh only for its
//     own query; an old <slug>.json is still read when its query matches.
//   - Third-party cells in serp-paa.csv and ranked-*.csv that start with
//     = + - @ (or tab, CR) get a leading ' so a spreadsheet never runs them.

process.env.TZ = 'America/Los_Angeles';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat, utimes, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { startMockServer } from './helpers/mock-server.mjs';
import { dfsOk, rankedItem, serpResult } from './helpers/dfs-mock.mjs';
import { pathToFileURL } from 'node:url';
import { demandModule, wsDir, workspace, snapshot, exists, seams as makeSeams, runCli, cliEnv, tempDir, DEMAND_SCRIPT } from './helpers/demand-harness.mjs';

const realFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const seams = () => makeSeams(realFetch);
const SITE = 'cards.example.com';
const NOW = new Date('2026-11-29T10:00:00Z');
const NOW_ISO = NOW.toISOString();
const DAY = 86400000;
const CREDS = { DATAFORSEO_LOGIN: 'dfs-login@example.test', DATAFORSEO_PASSWORD: 'pw-fake-safety-1c9e' };
const EN_US = { locale: 'en', market: { hl: 'en', gl: 'us' } };
const KEYWORDS = 'query,market,cluster,volume\nflashcards,en,core,\n';
const config = (demand = {}, extra = {}) => ({
  ui_locale: 'en',
  page_locales: [EN_US],
  demand: { provider: 'dataforseo', cap_per_run: 1, cap_per_month: 5, ...demand },
  ...extra,
});
const sha10 = (q) => createHash('sha1').update(q).digest('hex').slice(0, 10);
const serpDir = (home) => path.join(wsDir(home, SITE), 'research', 'serp', 'dfs');
const noFetch = () => assert.fail('no request expected');

async function rejects(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return assert.fail('expected a rejection');
}

async function server(t, handler) {
  const srv = await startMockServer(handler);
  t.after(() => srv.close());
  return srv;
}

async function queriesFile(t, text) {
  const dir = await tempDir(t, 'seo-safety-queries-');
  const file = path.join(dir, 'queries.txt');
  await writeFile(file, text);
  return file;
}

// ═══ Prices and caps fail closed ═══════════════════════════════════════

test('a price that is not a finite number ≥ 0 rejects DEMAND_BAD_PRICE naming the key, dry run or not, with no request', async (t) => {
  const mod = await demandModule();
  const file = await queriesFile(t, 'anki alternatives\n');
  const cases = [
    ['price_per_request', '0.075', (o) => mod.runDemand(o)],
    ['price_per_request', -0.075, (o) => mod.runDemand(o)],
    ['price_serp', 'cheap', (o) => mod.runSerp({ ...o, file })],
    ['price_serp', -1, (o) => mod.runSerp({ ...o, file })],
    ['price_ranked_call', '0.014', (o) => mod.runCompetitors({ ...o, domain: 'rival.com' })],
    ['price_ranked_row', -0.0001, (o) => mod.runCompetitors({ ...o, domain: 'rival.com' })],
  ];
  for (const [key, value, run] of cases) {
    for (const yes of [false, true]) {
      const home = await workspace(t, SITE, { config: config({ [key]: value }), keywords: KEYWORDS });
      const before = await snapshot(home);
      const err = await rejects(run({ site: SITE, home, env: { ...CREDS }, now: NOW, yes, fetch: noFetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {} }));
      assert.equal(err.code, 'DEMAND_BAD_PRICE', `${key}=${JSON.stringify(value)} yes=${yes}: ${err.message}`);
      assert.ok(err.message.includes(key), err.message);
      assert.deepEqual(await snapshot(home), before);
    }
  }
});

test('a price of 1e999 in config.json (Infinity) rejects DEMAND_BAD_PRICE; a cap of 1e999 is no cap: DEMAND_NO_CAP', async (t) => {
  const mod = await demandModule();
  for (const [raw, code] of [
    ['{"provider":"dataforseo","cap_per_run":1,"cap_per_month":5,"price_per_request":1e999}', 'DEMAND_BAD_PRICE'],
    ['{"provider":"dataforseo","cap_per_run":1e999,"cap_per_month":5}', 'DEMAND_NO_CAP'],
    ['{"provider":"dataforseo","cap_per_run":1,"cap_per_month":1e999}', 'DEMAND_NO_CAP'],
  ]) {
    const home = await workspace(t, SITE, { keywords: KEYWORDS });
    await writeFile(path.join(wsDir(home, SITE), 'config.json'), `{"ui_locale":"en","page_locales":[{"locale":"en","market":{"hl":"en","gl":"us"}}],"demand":${raw}}`);
    const err = await rejects(mod.runDemand({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: noFetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {} }));
    assert.equal(err.code, code, raw);
    assert.equal(await exists(path.join(wsDir(home, SITE), 'spend.json')), false);
  }
});

test('sendPaid stops DEMAND_BAD_PRICE before sending when the projected cost is not a finite number ≥ 0', async (t) => {
  const { sendPaid, ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const book = ledger(wsDir(home, SITE), NOW);
  for (const price of [NaN, Infinity, -1]) {
    const out = await sendPaid({
      tasks: [{ endpoint: '/x', body: {}, price }],
      demand: { cap_per_run: 1, cap_per_month: 5 },
      book, authorization: 'Basic x', fetch: noFetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {}, paceMs: 0,
      t: { api: (m) => m, down: (m) => m, auth: (m) => m, nextRun: () => 'run', nextMonth: () => 'month' },
      onAnswer: async () => assert.fail('no answer expected'),
    });
    assert.equal(out.stopped?.code, 'DEMAND_BAD_PRICE', String(price));
    assert.equal(out.requests, 0);
  }
  assert.equal(await exists(path.join(wsDir(home, SITE), 'spend.json')), false);
});

// ═══ The estimate run tells everything the --yes run would refuse ═══════

test('the volumes estimate is priced at DataForSEO\'s Live price, $0.09 a request', async (t) => {
  const { runDemand } = await demandModule();
  const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const r = await runDemand({ site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {} });
  assert.equal(r.estimate, 0.09);
});

test('a dry run lists every check the --yes run would fail: no caps, no credentials; with both it lists none', async (t) => {
  const { runDemand } = await demandModule();
  const bare = await workspace(t, SITE, { config: { ui_locale: 'en', page_locales: [EN_US], demand: { provider: 'dataforseo' } }, keywords: KEYWORDS });
  const before = await snapshot(bare);
  const r = await runDemand({ site: SITE, home: bare, env: {}, now: NOW, fetch: noFetch, sleep: async () => {} });
  assert.deepEqual(r.blockers.map((b) => b.code), ['DEMAND_NO_CAP', 'DEMAND_NO_CREDENTIALS']);
  assert.match(r.blockers[0].message, /cap_per_run/);
  assert.match(r.blockers[1].message, /DATAFORSEO_LOGIN/);
  assert.deepEqual(await snapshot(bare), before);

  const over = await workspace(t, SITE, {
    config: config({ cap_per_run: 0.05, cap_per_month: 0.2 }), keywords: KEYWORDS, spend: { months: { '2026-11': { usd: 0.15, requests: 2 } } },
  });
  const r2 = await runDemand({ site: SITE, home: over, env: { ...CREDS }, now: NOW, fetch: noFetch, sleep: async () => {} });
  assert.deepEqual(r2.blockers.map((b) => b.code), ['DEMAND_CAP_RUN', 'DEMAND_CAP_MONTH']);

  const ready = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
  const r3 = await runDemand({ site: SITE, home: ready, env: { ...CREDS }, now: NOW, fetch: noFetch, sleep: async () => {} });
  assert.deepEqual(r3.blockers, []);
});

test('serp and competitors dry runs list their blockers too', async (t) => {
  const { runSerp, runCompetitors } = await demandModule();
  const file = await queriesFile(t, 'anki alternatives\n');
  const home = await workspace(t, SITE, { config: { ui_locale: 'en', page_locales: [EN_US], demand: { provider: 'dataforseo' } } });
  const base = { site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {} };
  assert.deepEqual((await runSerp({ ...base, file })).blockers.map((b) => b.code), ['DEMAND_NO_CAP', 'DEMAND_NO_CREDENTIALS']);
  assert.deepEqual((await runCompetitors({ ...base, domain: 'rival.com' })).blockers.map((b) => b.code), ['DEMAND_NO_CAP', 'DEMAND_NO_CREDENTIALS']);
});

test('CLI estimate run prints every blocker after the estimate in the user\'s language and exits 0', async (t) => {
  const { home, env } = await cliEnv(t);
  const ws = wsDir(home, SITE);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ ui_locale: 'ru', page_locales: [EN_US], demand: { provider: 'dataforseo' } }));
  await writeFile(path.join(ws, 'research', 'keywords.csv'), KEYWORDS);
  const before = await snapshot(ws);
  const r = await runCli(['volumes', '--site', SITE], env);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], 'оценка: 1 запрос к DataForSEO · 1 ключ · ~$0.090');
  assert.ok(lines.some((l) => l.includes('держу — платный запуск без лимитов')), r.stdout);
  assert.ok(lines.some((l) => l.includes('DATAFORSEO_LOGIN') && l.includes('DATAFORSEO_PASSWORD')), r.stdout);
  assert.deepEqual(await snapshot(ws), before);
});

// ═══ The spend.json lock ═══════════════════════════════════════════════

test('twenty parallel charges all land in spend.json, and the lock file is gone afterwards', async (t) => {
  const { ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const ws = wsDir(home, SITE);
  const book = ledger(ws, NOW);
  await Promise.all(Array.from({ length: 20 }, () => book.charge(1000)));
  assert.deepEqual(JSON.parse(await readFile(path.join(ws, 'spend.json'), 'utf8')), { months: { '2026-11': { usd: 0.02, requests: 20 } } });
  assert.equal(await exists(path.join(ws, 'spend.json.lock')), false);
});

test('a charge waits for a held lock, and takes over a stale one', async (t) => {
  const { ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const ws = wsDir(home, SITE);
  const lock = path.join(ws, 'spend.json.lock');

  await writeFile(lock, 'held\n');
  const book = ledger(ws, NOW, { staleMs: 60_000, retryMs: 5 });
  let done = false;
  const pending = book.charge(1000).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(done, false, 'the charge waited for the lock');
  await rm(lock);
  await pending;
  assert.deepEqual(JSON.parse(await readFile(path.join(ws, 'spend.json'), 'utf8')).months['2026-11'], { usd: 0.001, requests: 1 });

  await writeFile(lock, 'stale\n');
  const old = new Date(Date.now() - 120_000);
  await utimes(lock, old, old);
  await ledger(ws, NOW, { staleMs: 60_000, retryMs: 5 }).charge(1000);
  assert.deepEqual(JSON.parse(await readFile(path.join(ws, 'spend.json'), 'utf8')).months['2026-11'], { usd: 0.002, requests: 2 });
  assert.equal(await exists(lock), false);
});

test('a lock held past the wait limit stops the charge with DEMAND_LEDGER_LOCKED and writes nothing', async (t) => {
  const { ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const ws = wsDir(home, SITE);
  await writeFile(path.join(ws, 'spend.json.lock'), 'held\n');
  const err = await rejects(ledger(ws, NOW, { staleMs: 60_000, retryMs: 5, waitMs: 40 }).charge(1000));
  assert.equal(err.code, 'DEMAND_LEDGER_LOCKED');
  assert.equal(await exists(path.join(ws, 'spend.json')), false);
  assert.ok((await stat(path.join(ws, 'spend.json.lock'))).isFile(), 'another run\'s lock is left alone');
});

// ═══ serp file names ════════════════════════════════════════════════════

function serpHandler() {
  return (record) => {
    const task = record.json[0];
    return dfsOk({ cost: 0.002, data: task, result: [serpResult({ keyword: task.keyword, organic: [{ title: 't', url: 'https://example.com/' }] })] });
  };
}

test('queries with one slug get one file each: c++, c# and c; how-to x and how to x', async (t) => {
  const { runSerp } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const srv = await server(t, serpHandler());
  const s = seams();
  const file = await queriesFile(t, 'c++\nc#\nc\nhow-to x\nhow to x\n');
  await runSerp({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: s.fetch, apiBase: srv.base, sleep: s.sleep, file });
  assert.equal(srv.requests.length, 5);
  const names = (await readdir(serpDir(home))).sort();
  assert.deepEqual(names, [
    `c-${sha10('c')}.json`, `c-${sha10('c#')}.json`, `c-${sha10('c++')}.json`,
    `how-to-x-${sha10('how to x')}.json`, `how-to-x-${sha10('how-to x')}.json`,
  ].sort());
  for (const name of names) {
    const saved = JSON.parse(await readFile(path.join(serpDir(home), name), 'utf8'));
    assert.equal(name.endsWith(`-${sha10(saved.query)}.json`), true, name);
  }

  // A second run the same day skips all five as recent.
  const again = await runSerp({ site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, file });
  assert.deepEqual(again.skipped, { recent: 5 });
});

test('an old <slug>.json counts as fresh only for the query it holds', async (t) => {
  const { runSerp } = await demandModule();
  const legacy = JSON.stringify({ query: 'how-to x', market: 'en', fetched_at: new Date(NOW.getTime() - DAY).toISOString(), items: [] });
  const home = await workspace(t, SITE, { config: config(), files: { 'research/serp/dfs/how-to-x.json': legacy } });
  const file = await queriesFile(t, 'how-to x\nhow to x\n');
  const dry = await runSerp({ site: SITE, home, env: {}, now: NOW, fetch: noFetch, sleep: async () => {}, file });
  assert.equal(dry.tasks, 1);
  assert.deepEqual(dry.skipped, { recent: 1 });

  const srv = await server(t, serpHandler());
  await runSerp({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: seams().fetch, apiBase: srv.base, sleep: async () => {}, file });
  assert.deepEqual(srv.requests.map((r) => r.json[0].keyword), ['how to x']);
  assert.equal(await readFile(path.join(serpDir(home), 'how-to-x.json'), 'utf8'), legacy);
});

// ═══ CSV formula injection ══════════════════════════════════════════════

test('a People Also Ask question that starts with = + - @ is written with a leading quote, and a re-run does not add it twice', async (t) => {
  const { runSerp } = await demandModule();
  const questions = ['=HYPERLINK("http://evil.example","x")', '+1 or 2?', '-ish words?', '@SUM(A1)', 'Plain question?'];
  const handler = (record) => {
    const task = record.json[0];
    return dfsOk({ cost: 0.002, data: task, result: [serpResult({ keyword: task.keyword, organic: [{ title: 't', url: 'https://example.com/' }], paa: questions.map((q) => ({ question: q, url: null })) })] });
  };
  const home = await workspace(t, SITE, { config: config() });
  const srv = await server(t, handler);
  const file = await queriesFile(t, 'evil query\n');
  const run = (now) => runSerp({ site: SITE, home, env: { ...CREDS }, now, yes: true, fetch: seams().fetch, apiBase: srv.base, sleep: async () => {}, file });
  await run(NOW);
  const paa = path.join(wsDir(home, SITE), 'research', 'serp-paa.csv');
  const expected = [
    'query,question,source_url,fetched_at',
    `evil query,"'=HYPERLINK(""http://evil.example"",""x"")",,${NOW_ISO}`,
    `evil query,'+1 or 2?,,${NOW_ISO}`,
    `evil query,'-ish words?,,${NOW_ISO}`,
    `evil query,'@SUM(A1),,${NOW_ISO}`,
    `evil query,Plain question?,,${NOW_ISO}`,
  ].join('\n') + '\n';
  assert.equal(await readFile(paa, 'utf8'), expected);

  await run(new Date(NOW.getTime() + 31 * DAY));
  assert.equal(srv.requests.length, 2);
  assert.equal(await readFile(paa, 'utf8'), expected);
});

test('a ranked keyword that starts with a formula character is written with a leading quote', async (t) => {
  const { runCompetitors } = await demandModule();
  const handler = (record) => dfsOk({
    cost: 0.0145, data: record.json[0],
    result: [{ total_count: 2, items: [
      rankedItem({ keyword: '=cmd|calc', volume: 10, position: 3, url: 'https://rival.com/a' }),
      rankedItem({ keyword: 'plain words', volume: 5, position: 4, url: 'https://rival.com/b' }),
    ] }],
  });
  const home = await workspace(t, SITE, { config: config() });
  const srv = await server(t, handler);
  await runCompetitors({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: seams().fetch, apiBase: srv.base, sleep: async () => {}, domain: 'rival.com', limit: 2 });
  const csv = await readFile(path.join(wsDir(home, SITE), 'research', 'ranked-rival.com.csv'), 'utf8');
  const lines = csv.split('\n');
  assert.ok(lines[1].startsWith("'=cmd|calc,en,10,"), lines[1]);
  assert.ok(lines[2].startsWith('plain words,en,5,'), lines[2]);
});

// ═══ Reservations, settling and the cross-process lock ══════════════════

const T_STUB = { api: (m) => m, down: (m) => m, auth: (m) => m, nextRun: () => 'run', nextMonth: () => 'month', noCap: 'no cap', locked: () => 'locked' };
const okBody = (cost) => JSON.stringify({ status_code: 20000, cost, tasks: [{ status_code: 20000, result: [] }] });
const fakeResponse = (status, text) => ({ status, ok: status >= 200 && status < 300, text: async () => text });
const spendOf = async (ws) => JSON.parse(await readFile(path.join(ws, 'spend.json'), 'utf8'));
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

test('two runs in parallel cannot both pass the month cap: the second one\'s reservation is refused before it sends', async (t) => {
  const { sendPaid, ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const ws = wsDir(home, SITE);
  let sent = 0;
  const fetch = async () => {
    sent += 1;
    await new Promise((r) => setTimeout(r, 60));
    return fakeResponse(200, okBody(0.09));
  };
  const run = () => sendPaid({
    tasks: [{ endpoint: '/x', body: {}, price: 90_000 }],
    demand: { cap_per_run: 1, cap_per_month: 0.1 },
    book: ledger(ws, NOW, { retryMs: 2 }), authorization: 'Basic x', fetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {}, paceMs: 0,
    t: T_STUB, onAnswer: async () => {},
  });
  const outs = await Promise.all([run(), run()]);
  assert.equal(sent, 1, 'only one request went out');
  assert.deepEqual(outs.map((o) => o.stopped?.code ?? null).sort(), ['DEMAND_CAP_MONTH', null].sort());
  assert.deepEqual(await spendOf(ws), { months: { '2026-11': { usd: 0.09, requests: 1 } } });
});

test('a request that fails frees its reservation and charges nothing', async (t) => {
  const { sendPaid, ledger } = await demandModule();
  for (const fetch of [async () => { throw new Error('ECONNRESET'); }, async () => fakeResponse(500, '{}'), async () => fakeResponse(401, '{}')]) {
    const home = await workspace(t, SITE, { config: config() });
    const ws = wsDir(home, SITE);
    const out = await sendPaid({
      tasks: [{ endpoint: '/x', body: {}, price: 90_000 }],
      demand: { cap_per_run: 1, cap_per_month: 5 },
      book: ledger(ws, NOW), authorization: 'Basic x', fetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {}, paceMs: 0,
      t: T_STUB, onAnswer: async () => assert.fail('no answer expected'),
    });
    assert.ok(out.stopped, 'stopped');
    assert.deepEqual(await spendOf(ws), { months: { '2026-11': { usd: 0, requests: 0 } } });
  }
});

test('a crashed run\'s reservation is named by the estimate run and counts against the month cap', async (t) => {
  const { runDemand } = await demandModule();
  const hold = { id: 'crashed-run', pid: deadPid(), usd: 0.5, at: '2026-11-28T09:00:00.000Z' };
  const spend = { months: { '2026-11': { usd: 1, requests: 3, reserved: [hold] } } };
  const home = await workspace(t, SITE, { config: config({ cap_per_month: 1.55 }), keywords: KEYWORDS, spend });
  const r = await runDemand({ site: SITE, home, env: { ...CREDS }, now: NOW, fetch: noFetch, sleep: async () => {} });
  assert.deepEqual(r.blockers.map((b) => b.code), ['DEMAND_CAP_MONTH', 'DEMAND_RESERVED']);
  const note = r.blockers[1].message;
  assert.match(note, /\$0\.500/);
  assert.match(note, new RegExp(`pid ${hold.pid}`));
  assert.match(note, /2026-11-28/);
  assert.match(note, /spend\.json/);
  assert.match(note, /reserved/);

  // A reservation alone does not block a run whose cap still allows it.
  const roomy = await workspace(t, SITE, { config: config({ cap_per_month: 5 }), keywords: KEYWORDS, spend });
  const r2 = await runDemand({ site: SITE, home: roomy, env: { ...CREDS }, now: NOW, fetch: noFetch, sleep: async () => {} });
  assert.deepEqual(r2.blockers.map((b) => b.code), ['DEMAND_RESERVED']);
  const srv = await server(t, (record) => dfsOk({ cost: 0.09, data: record.json[0], result: [] }));
  const paid = await runDemand({ site: SITE, home: roomy, env: { ...CREDS }, now: NOW, yes: true, fetch: seams().fetch, apiBase: srv.base, sleep: async () => {} });
  assert.equal(paid.spent, 0.09);
  assert.deepEqual((await spendOf(wsDir(roomy, SITE))).months['2026-11'], { usd: 1.09, requests: 4, reserved: [hold] });
});

test('a charge spend.json cannot record is retried, then written to log.md and stderr, and the paid answer is still kept', async (t) => {
  const { sendPaid, ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const ws = wsDir(home, SITE);
  const lock = path.join(ws, 'spend.json.lock');
  let answers = 0;
  // Another live run (this very process) takes the lock while the request is out and keeps it.
  const fetch = async () => {
    await writeFile(lock, `${process.pid} ${Date.now()} other-holder\n`);
    return fakeResponse(200, okBody(0.09));
  };
  const errors = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => (errors.push(String(chunk)), true);
  let out;
  try {
    out = await sendPaid({
      tasks: [{ endpoint: '/x', body: {}, price: 90_000 }, { endpoint: '/x', body: {}, price: 90_000 }],
      demand: { cap_per_run: 1, cap_per_month: 5 },
      book: ledger(ws, NOW, { retryMs: 2, waitMs: 20 }), authorization: 'Basic x', fetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {}, paceMs: 0,
      t: T_STUB, onAnswer: async () => { answers += 1; },
    });
  } finally {
    process.stderr.write = write;
  }
  assert.equal(answers, 1, 'the paid answer was handled');
  assert.equal(out.requests, 1, 'the run stopped after the unrecorded charge');
  assert.equal(out.stopped?.code, 'DEMAND_LEDGER_LOCKED');
  const log = await readFile(path.join(ws, 'log.md'), 'utf8');
  assert.match(log, /\$0\.090/);
  assert.match(log, /spend\.json/);
  assert.match(errors.join(''), /\$0\.090/);
  // The reservation stays in spend.json, so the month cap still counts the money.
  const month = (await spendOf(ws)).months['2026-11'];
  assert.equal(month.usd, 0);
  assert.equal(month.reserved.length, 1);
  assert.equal(month.reserved[0].usd, 0.09);
});

test('a lock whose pid is alive is never taken over, however old; one whose pid is dead is taken over at once', async (t) => {
  const { ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const ws = wsDir(home, SITE);
  const lock = path.join(ws, 'spend.json.lock');
  await writeFile(lock, `${process.pid} 0 alive-holder\n`);
  const old = new Date(Date.now() - 3_600_000);
  await utimes(lock, old, old);
  const err = await rejects(ledger(ws, NOW, { retryMs: 2, waitMs: 40 }).charge(1000));
  assert.equal(err.code, 'DEMAND_LEDGER_LOCKED');
  assert.equal(await readFile(lock, 'utf8'), `${process.pid} 0 alive-holder\n`);

  await writeFile(lock, `${deadPid()} ${Date.now()} dead-holder\n`);
  await ledger(ws, NOW, { retryMs: 2, waitMs: 2000 }).charge(1000);
  assert.deepEqual((await spendOf(ws)).months['2026-11'], { usd: 0.001, requests: 1 });
  assert.equal(await exists(lock), false);
});

test('eight processes charging five times each over a dead run\'s lock record all forty charges, and leave no lock behind', async (t) => {
  const home = await workspace(t, SITE, { config: config() });
  const ws = wsDir(home, SITE);
  await writeFile(path.join(ws, 'spend.json.lock'), `${deadPid()} ${Date.now()} crashed\n`);
  const child = `import { ledger } from ${JSON.stringify(pathToFileURL(DEMAND_SCRIPT).href)};
const book = ledger(${JSON.stringify(ws)}, new Date(${JSON.stringify(NOW_ISO)}), { retryMs: 1 });
for (let i = 0; i < 5; i++) await book.charge(1000);`;
  const runs = Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', child], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${stderr}`))));
  }));
  await Promise.all(runs);
  assert.deepEqual((await spendOf(ws)).months['2026-11'], { usd: 0.04, requests: 40 });
  assert.deepEqual((await readdir(ws)).filter((n) => n.startsWith('spend.json.')), []);
});

// ═══ Ledger, money and file-name bounds ═════════════════════════════════

test('a spend.json month whose usd is not money rejects DEMAND_LEDGER_BAD and nothing is sent', async (t) => {
  const { runDemand } = await demandModule();
  for (const bad of ['"0.5"', '-1', '1e999', 'null']) {
    const home = await workspace(t, SITE, { config: config(), keywords: KEYWORDS });
    await writeFile(path.join(wsDir(home, SITE), 'spend.json'), `{"months":{"2026-11":{"usd":${bad},"requests":1}}}`);
    const err = await rejects(runDemand({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: noFetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {} }));
    assert.equal(err.code, 'DEMAND_LEDGER_BAD', bad);
    assert.match(err.message, /spend\.json/);
  }
});

test('sendPaid refuses caps that are not money and a price of 0 before it sends', async (t) => {
  const { sendPaid, ledger } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const book = ledger(wsDir(home, SITE), NOW);
  const send = (demand, price) => sendPaid({
    tasks: [{ endpoint: '/x', body: {}, price }], demand, book, authorization: 'Basic x', fetch: noFetch,
    apiBase: 'http://127.0.0.1:9', sleep: async () => {}, paceMs: 0, t: T_STUB, onAnswer: async () => assert.fail('no answer'),
  });
  for (const demand of [{ cap_per_run: NaN, cap_per_month: 5 }, { cap_per_run: 1, cap_per_month: Infinity }, { cap_per_run: 1 }, { cap_per_run: 1, cap_per_month: 2e9 }]) {
    const out = await send(demand, 90_000);
    assert.equal(out.stopped?.code, 'DEMAND_NO_CAP', JSON.stringify(demand));
    assert.equal(out.requests, 0);
  }
  const zero = await send({ cap_per_run: 1, cap_per_month: 5 }, 0);
  assert.equal(zero.stopped?.code, 'DEMAND_BAD_PRICE');
  assert.equal(await exists(path.join(wsDir(home, SITE), 'spend.json')), false);
});

test('a configured price of 0, or above a billion dollars, rejects DEMAND_BAD_PRICE; a cap above a billion is no cap', async (t) => {
  const mod = await demandModule();
  for (const [demand, code] of [
    [{ price_per_request: 0 }, 'DEMAND_BAD_PRICE'],
    [{ price_per_request: 0.0000001 }, 'DEMAND_BAD_PRICE'],
    [{ price_per_request: 2e9 }, 'DEMAND_BAD_PRICE'],
    [{ cap_per_month: 2e9 }, 'DEMAND_NO_CAP'],
  ]) {
    const home = await workspace(t, SITE, { config: config(demand), keywords: KEYWORDS });
    const err = await rejects(mod.runDemand({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: noFetch, apiBase: 'http://127.0.0.1:9', sleep: async () => {} }));
    assert.equal(err.code, code, JSON.stringify(demand));
  }
});

test('a long query keeps at most 60 readable characters in its serp file name', async (t) => {
  const { runSerp } = await demandModule();
  const home = await workspace(t, SITE, { config: config() });
  const srv = await server(t, serpHandler());
  const query = 'how to remember a very long list of foreign words without ever losing the thread';
  const file = await queriesFile(t, `${query}\n`);
  await runSerp({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: seams().fetch, apiBase: srv.base, sleep: async () => {}, file });
  const [name] = await readdir(serpDir(home));
  const readable = name.slice(0, -'-0123456789.json'.length);
  assert.equal(readable, 'how-to-remember-a-very-long-list-of-foreign-words-without-ev');
  assert.equal(name, `${readable}-${sha10(query)}.json`);
});

test('every third-party cell of ranked-*.csv starting with a formula character gets a leading quote', async (t) => {
  const { runCompetitors } = await demandModule();
  const handler = (record) => dfsOk({
    cost: 0.0145, data: record.json[0],
    result: [{ total_count: 1, items: [
      rankedItem({ keyword: 'words', volume: '=1+1', difficulty: '+2', intent: '@x', position: 3, url: 'https://rival.com/a', etv: '-3' }),
    ] }],
  });
  const home = await workspace(t, SITE, { config: config() });
  const srv = await server(t, handler);
  await runCompetitors({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: seams().fetch, apiBase: srv.base, sleep: async () => {}, domain: 'rival.com', limit: 1 });
  const csv = await readFile(path.join(wsDir(home, SITE), 'research', 'ranked-rival.com.csv'), 'utf8');
  assert.equal(csv.split('\n')[1], `words,en,'=1+1,'+2,'@x,3,https://rival.com/a,'-3,dataforseo_labs,${NOW_ISO}`);
});

test('a keywords.csv query stored with a leading quote is sent without it and written back with it', async (t) => {
  const { runDemand } = await demandModule();
  const home = await workspace(t, SITE, { config: config(), keywords: "query,market,cluster,volume\n'+1 area code,en,core,\n" });
  const srv = await server(t, (record) => dfsOk({ cost: 0.09, data: record.json[0], result: record.json[0].keywords.map((k) => ({ keyword: k, search_volume: 70 })) }));
  await runDemand({ site: SITE, home, env: { ...CREDS }, now: NOW, yes: true, fetch: seams().fetch, apiBase: srv.base, sleep: async () => {} });
  assert.deepEqual(srv.requests[0].json[0].keywords, ['+1 area code']);
  const csv = await readFile(path.join(wsDir(home, SITE), 'research', 'keywords.csv'), 'utf8');
  assert.match(csv, /^'\+1 area code,en,core,70,/m);
});

test('no test reached the real fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});
