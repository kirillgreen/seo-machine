// Research run — acceptance tests for scripts/research.mjs.
//
// The module under test exports:
//
//   runResearchCollect({ site, home, env, now, mode = 'quick', seams, exec, fetch, apiBase, tokenUrl, sleep })
//     → { keywordsPath }   (absolute path of <workspace>/research/keywords.csv)
//   runResearchScore({ site, home, env, now })
//     → { clustersPath }   (absolute path of <workspace>/research/clusters.csv)
//
// Seams:
// - `seams` = { transport, resolve } is handed to the bounded fetcher
//   (scripts/lib/fetch.mjs `fetchBounded`). Autocomplete and competitor
//   sitemaps go through it.
// - `exec`, `fetch`, `apiBase` and `tokenUrl` are the Search Console seams,
//   the same as in `runTrack`: ADC through `exec`, then the OAuth refresh token.
// - `sleep(ms)` is the only pacing seam. The test records every wait and
//   rebuilds a virtual clock from those waits.
// - The cache lives under <workspace>/.cache/autocomplete/<engine>-<sha1hex of `hl|gl|phrase`>.json
//   with engine `google` | `bing`. It holds { "fetched_at": "<ISO>", "suggestions": [...] }.
//   Its age is `now − fetched_at`. A file is fresh while that age is under 30 days.
//
// The run composes the REAL scripts/lib/{fetch,inventory,gsc,workspace,csv}.mjs.
// Each test gets a fresh temp home, a scripted transport keyed by the parsed URL,
// a fixed resolver, a real node:http mock server for Search Console and a fixed clock.
// A suite-level trap replaces `globalThis.fetch`; the last test asserts it was never reached.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runResearchCollect, runResearchScore } from '../scripts/research.mjs';
import { parseCsv } from '../scripts/lib/csv.mjs';
import { startMockServer } from './helpers/mock-server.mjs';
import { QUOTA_PROJECT_403 } from './helpers/gsc-errors.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESEARCH_SCRIPT = path.join(REPO, 'scripts', 'research.mjs');

// ─── The suite-level live-fetch trap ───
// Search Console talks to the local mock server through the real fetch, which
// is passed in explicitly. Everything else must go through the injected seams.
const realFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const SITE = 'cards.example.com';
const NOW = new Date('2026-10-13T09:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_PREFIX = '- 2026-10-13 09:00 UTC · ';
const TOKEN = 'ya29.test-token';
const OAUTH_TOKEN = 'ya29.oauth-token';
const PUBLIC_IP = '93.184.216.34';
const GOOGLE_HOST = 'suggestqueries.google.com';
const BING_HOST = 'api.bing.com';
const FETCH_UA = 'seo-machine-audit/1.0';

const COLUMNS = [
  'query', 'market', 'source', 'seed', 'brand', 'impressions', 'clicks', 'position',
  'volume', 'difficulty', 'intent', 'cluster', 'fit', 'notes',
];
const HEADER = COLUMNS.join(',');

// ─── Scripted network ───

// The real endpoints answer like this (checked 2026-10-13): Google `client=firefox`
// sends extra trailing elements, Bing osjson sends the two-element form.
const googleAnswer = (phrase, suggestions) => [phrase, suggestions, [], { 'google:suggesttype': suggestions.map(() => 'QUERY') }];
const bingAnswer = (phrase, suggestions) => [phrase, suggestions];

function respond(entry, contentType) {
  if (entry.throws) throw new Error('connection reset by peer');
  const isAnswer = Array.isArray(entry);
  const status = isAnswer ? 200 : entry.status;
  const chunks = isAnswer
    ? [new TextEncoder().encode(JSON.stringify(entry))]
    : entry.bytes ?? [new TextEncoder().encode(entry.body ?? '')];
  let index = 0;
  return {
    status,
    headers: {
      get: (name) => {
        const lower = name.toLowerCase();
        if (lower === 'content-type') return (isAnswer ? contentType : entry.content_type) ?? 'text/html; charset=utf-8';
        if (lower === 'location') return entry.location ?? null;
        return null;
      },
    },
    body: {
      cancel: async () => {},
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.resolve(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
          return: async () => ({ done: true }),
        };
      },
    },
  };
}

// `google` / `bing` map a phrase to an answer array or `{ status, body }` /
// `{ throws: true }`. An unscripted phrase gets an empty but well-formed answer.
// `sites` maps a full URL (normalised via `new URL().href`) to `{ status, body, content_type, bytes }`;
// a URL with no entry throws, so an unexpected request is visible.
function makeNet({ google = {}, bing = {}, sites = {} } = {}) {
  const events = [];
  const requests = [];
  const resolved = [];
  const siteTable = Object.fromEntries(Object.entries(sites).map(([url, entry]) => [new URL(url).href, entry]));
  const transport = async (url, init) => {
    const u = new URL(url);
    const record = { url, href: u.href, host: u.hostname, path: u.pathname, params: u.searchParams, headers: init.headers };
    if (u.hostname === GOOGLE_HOST || u.hostname === BING_HOST) {
      const engine = u.hostname === GOOGLE_HOST ? 'google' : 'bing';
      const phrase = u.searchParams.get(engine === 'google' ? 'q' : 'query');
      Object.assign(record, { engine, phrase });
      requests.push(record);
      events.push({ kind: 'request', engine, phrase });
      const table = engine === 'google' ? google : bing;
      const scripted = Object.hasOwn(table, phrase) ? table[phrase] : undefined;
      const fallback = engine === 'google' ? googleAnswer(phrase, []) : bingAnswer(phrase, []);
      return respond(scripted ?? fallback, engine === 'google' ? 'text/javascript; charset=UTF-8' : 'application/json; charset=utf-8');
    }
    requests.push(record);
    const entry = siteTable[u.href];
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
    return respond(entry);
  };
  const resolve = async (hostname) => {
    resolved.push(hostname);
    return [PUBLIC_IP];
  };
  const sleep = async (ms) => {
    events.push({ kind: 'sleep', ms });
  };
  const autocomplete = () => requests.filter((r) => r.engine);
  const siteRequests = () => requests.filter((r) => !r.engine).map((r) => r.href);
  return { seams: { transport, resolve }, sleep, events, requests, resolved, autocomplete, siteRequests };
}

// One autocomplete request as a compact line: `google en/us <phrase>` or `bing en-US <phrase>`.
function acLine(r) {
  return r.engine === 'google'
    ? `google ${r.params.get('hl')}/${r.params.get('gl')} ${r.phrase}`
    : `bing ${r.params.get('mkt')} ${r.phrase}`;
}

const xml = (body) => ({ status: 200, content_type: 'application/xml', body });
const urlset = (urls) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  urls.map((u) => `  <url><loc>${u}</loc></url>\n`).join('') + '</urlset>\n';
const sitemapIndex = (urls) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  urls.map((u) => `  <sitemap><loc>${u}</loc></sitemap>\n`).join('') + '</sitemapindex>\n';
const robots = (...sitemaps) => ({
  status: 200,
  content_type: 'text/plain',
  body: `User-agent: *\nAllow: /\n${sitemaps.map((s) => `Sitemap: ${s}\n`).join('')}`,
});

// ─── Search Console mock ───

function gscHandler(queryRows) {
  return (record) => {
    if (record.method === 'POST' && record.url === '/token') {
      return { status: 200, body: { access_token: OAUTH_TOKEN, expires_in: 3599, token_type: 'Bearer' } };
    }
    if (record.method === 'POST' && record.url.endsWith('/searchAnalytics/query')) {
      return {
        status: 200,
        body: {
          rows: queryRows.map(([query, impressions, clicks, position]) => ({
            keys: [query], impressions, clicks, ctr: clicks / impressions, position,
          })),
        },
      };
    }
    return { status: 404, body: { error: { code: 404, message: `unexpected ${record.method} ${record.url}` } } };
  };
}

async function gscServer(t, queryRows) {
  const srv = await startMockServer(gscHandler(queryRows));
  t.after(() => srv.close());
  return srv;
}

const saRequests = (srv) => srv.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/searchAnalytics/query'));

function adcOk() {
  const calls = [];
  return { calls, exec: async (cmd, args) => { calls.push([cmd, args]); return { stdout: `${TOKEN}\n` }; } };
}

function adcFails() {
  const calls = [];
  return {
    calls,
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      const err = new Error('spawn gcloud ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  };
}

// ─── Workspace harness ───

async function tempDir(t, prefix) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const wsDir = (home) => path.join(home, 'seo-machine', SITE);
const keywordsFile = (home) => path.join(wsDir(home), 'research', 'keywords.csv');
const clustersFile = (home) => path.join(wsDir(home), 'research', 'clusters.csv');
const logFile = (home) => path.join(wsDir(home), 'log.md');

async function workspace(t, { config, seeds, keywords, clusters } = {}) {
  const home = await tempDir(t, 'seo-research-');
  const ws = wsDir(home);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  if (config !== undefined) await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (seeds !== undefined) await writeFile(path.join(ws, 'research', 'seeds.txt'), seeds);
  if (keywords !== undefined) await writeFile(keywordsFile(home), keywords);
  if (clusters !== undefined) await writeFile(clustersFile(home), clusters);
  return home;
}

async function seedCreds(home) {
  const dir = path.join(home, '.config', 'seo-machine');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${SITE}.json`),
    JSON.stringify({ client_id: 'cid.apps.googleusercontent.com', client_secret: 'csecret', refresh_token: '1//refresh' }),
  );
}

function cacheFile(home, engine, hl, gl, phrase) {
  const hash = createHash('sha1').update(`${hl}|${gl}|${phrase}`).digest('hex');
  return path.join(wsDir(home), '.cache', 'autocomplete', `${engine}-${hash}.json`);
}

async function writeCache(home, engine, hl, gl, phrase, { suggestions, fetchedAt }) {
  const file = cacheFile(home, engine, hl, gl, phrase);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ fetched_at: fetchedAt.toISOString(), suggestions }));
}

function collectOpts(home, net, extra = {}) {
  return {
    site: SITE,
    home,
    env: {},
    now: NOW,
    seams: net.seams,
    sleep: net.sleep,
    exec: adcFails().exec,
    fetch: realFetch,
    apiBase: 'http://127.0.0.1:9',
    tokenUrl: 'http://127.0.0.1:9/token',
    ...extra,
  };
}

const logEntries = (text) => text.split('\n').filter((l) => l.startsWith('- '));

async function logLines(home) {
  return logEntries(await readFile(logFile(home), 'utf8'));
}

// keywords.csv rows as objects keyed by the header.
async function keywordRows(home) {
  const [header, ...rows] = parseCsv(await readFile(keywordsFile(home), 'utf8'));
  return rows.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i]])));
}

// One keywords.csv line from the cells that are set; every other column is empty.
// A cell that needs RFC 4180 quoting is passed already quoted.
const kwLine = (cells) => COLUMNS.map((c) => cells[c] ?? '').join(',');

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [RESEARCH_SCRIPT, ...args], { env, cwd: REPO, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

// ─── Fixtures ───

const EN_US = { locale: 'en', market: { hl: 'en', gl: 'us' } };
const RU_RU = { locale: 'ru', market: { hl: 'ru', gl: 'ru' } };

const RIVAL = 'https://rival.com';
const RIVAL_URLS = [
  `${RIVAL}/`,
  `${RIVAL}/pricing`,
  `${RIVAL}/blog/flashcard-maker`,
  `${RIVAL}/blog/how-to-learn-spanish-fast/`,
  `${RIVAL}/blog/Spaced_Repetition-Guide`,
  `${RIVAL}/ru/blog/%D0%BA%D0%B0%D0%BA-%D1%83%D1%87%D0%B8%D1%82%D1%8C-%D1%81%D0%BB%D0%BE%D0%B2%D0%B0`,
  `${RIVAL}/archive/2024-10-12`,
  `${RIVAL}/p/3f2a9c1e-8b4d-4e5f-9a6b-7c8d9e0f1a2b`,
  `${RIVAL}/tags/flashcard-maker`,
];
const rivalSites = (urls = RIVAL_URLS) => ({
  [`${RIVAL}/robots.txt`]: robots(`${RIVAL}/sitemap.xml`),
  [`${RIVAL}/sitemap.xml`]: xml(urlset(urls)),
});

// ═══ collect ═══════════════════════════════════════════════════════════

test('collect writes keywords.csv with normalised queries, joined sources, brand flags and Search Console numbers, sorted by market then query', async (t) => {
  // AC-7, AC-8, AC-9, AC-12, EC-2
  const home = await workspace(t, {
    config: {
      ui_locale: 'en',
      brand_terms: ['Example Cards'],
      page_locales: [EN_US],
      competitors: [RIVAL],
      gsc: { property: 'https://cards.example.com/' },
    },
    seeds: '# seeds for example cards\n\nflashcards\n',
  });
  const net = makeNet({
    google: {
      flashcards: googleAnswer('flashcards', ['flashcards', 'Flashcard  Maker', ' Example Cards  Flashcards ', 'flashcards, printable']),
    },
    bing: {
      flashcards: bingAnswer('flashcards', ['flashcards', 'flashcard maker', 'flashcards "free"']),
    },
    sites: rivalSites(),
  });
  const srv = await gscServer(t, [
    ['example cards flashcards', 120, 8, 6.2],
    ['flashcard maker', 30, 1, 12.5],
  ]);

  const result = await runResearchCollect(
    collectOpts(home, net, { exec: adcOk().exec, apiBase: srv.base, tokenUrl: `${srv.base}/token` }),
  );

  assert.equal(result.keywordsPath, keywordsFile(home));
  const text = await readFile(keywordsFile(home), 'utf8');
  assert.equal(
    text,
    [
      HEADER,
      kwLine({ query: 'example cards flashcards', market: 'all', source: 'gsc', brand: 'yes', impressions: '120', clicks: '8', position: '6.2' }),
      kwLine({ query: 'flashcard maker', market: 'all', source: 'gsc+competitor:rival.com', impressions: '30', clicks: '1', position: '12.5' }),
      kwLine({ query: 'how to learn spanish fast', market: 'all', source: 'competitor:rival.com' }),
      kwLine({ query: 'spaced repetition guide', market: 'all', source: 'competitor:rival.com' }),
      kwLine({ query: 'как учить слова', market: 'all', source: 'competitor:rival.com' }),
      kwLine({ query: 'example cards flashcards', market: 'en', source: 'google_ac', seed: 'flashcards', brand: 'yes' }),
      kwLine({ query: 'flashcard maker', market: 'en', source: 'google_ac+bing_ac', seed: 'flashcards' }),
      kwLine({ query: 'flashcards', market: 'en', source: 'google_ac+bing_ac+seed', seed: 'flashcards' }),
      kwLine({ query: '"flashcards ""free"""', market: 'en', source: 'bing_ac', seed: 'flashcards' }),
      kwLine({ query: '"flashcards, printable"', market: 'en', source: 'google_ac', seed: 'flashcards' }),
    ].join('\n') + '\n',
  );
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete 18 (google 9, bing 9, cached 0, skipped 0) · gsc 2 · competitors 4 (rival.com 4) · new rows 10 · total 10`,
  ]);

  // The same inputs again change nothing in the file and add no rows.
  await runResearchCollect(
    collectOpts(home, makeNet({ google: { flashcards: googleAnswer('flashcards', ['flashcards', 'Flashcard  Maker', ' Example Cards  Flashcards ', 'flashcards, printable']) }, bing: { flashcards: bingAnswer('flashcards', ['flashcards', 'flashcard maker', 'flashcards "free"']) }, sites: rivalSites() }), {
      exec: adcOk().exec, apiBase: srv.base, tokenUrl: `${srv.base}/token`,
    }),
  );
  assert.equal(await readFile(keywordsFile(home), 'utf8'), text);
  const lines = await logLines(home);
  assert.equal(lines.length, 2);
  assert.match(lines[1], / · new rows 0 · total 10$/);
});

test('Search Console via ADC: one query-dimension request over the 90 days ending yesterday, dataState all, up to 1000 rows', async (t) => {
  // AC-7
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' }, research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });
  const srv = await gscServer(t, [['flashcard maker', 30, 1, 12.5]]);
  const adc = adcOk();

  await runResearchCollect(collectOpts(home, makeNet(), { exec: adc.exec, apiBase: srv.base, tokenUrl: `${srv.base}/token` }));

  assert.deepEqual(adc.calls[0], ['gcloud', ['auth', 'application-default', 'print-access-token']]);
  const sa = saRequests(srv);
  assert.equal(sa.length, 1);
  assert.equal(sa[0].url, '/webmasters/v3/sites/https%3A%2F%2Fcards.example.com%2F/searchAnalytics/query');
  assert.equal(sa[0].headers.authorization, `Bearer ${TOKEN}`);
  const { startDate, endDate, dimensions, dataState, rowLimit } = sa[0].json;
  assert.deepEqual({ startDate, endDate, dimensions, dataState, rowLimit }, {
    startDate: '2026-07-15', endDate: '2026-10-12', dimensions: ['query'], dataState: 'all', rowLimit: 1000,
  });
  assert.equal(srv.requests.filter((r) => r.url === '/token').length, 0);

  const gscRows = (await keywordRows(home)).filter((r) => r.source.split('+').includes('gsc'));
  assert.deepEqual(gscRows.map((r) => [r.query, r.market, r.source, r.seed, r.impressions, r.clicks, r.position]), [
    ['flashcard maker', 'all', 'gsc', '', '30', '1', '12.5'],
  ]);
});

test('a Search Console query that starts like a formula is written with a leading quote, and a re-run matches it instead of adding it again', async (t) => {
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' }, research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });
  const srv = await gscServer(t, [['+1 area code', 40, 2, 7.5], ['=cmd', 30, 0, 9]]);
  const run = () => runResearchCollect(collectOpts(home, makeNet(), { exec: adcOk().exec, apiBase: srv.base, tokenUrl: `${srv.base}/token` }));
  await run();
  const text = await readFile(keywordsFile(home), 'utf8');
  assert.match(text, /^'\+1 area code,all,gsc,/m);
  assert.match(text, /^'=cmd,all,gsc,/m);

  await run();
  const rows = await keywordRows(home);
  assert.equal(rows.length, 3, 'no duplicate rows on the re-run');
  assert.deepEqual(rows.filter((r) => r.source === 'gsc').map((r) => [r.query, r.impressions]).sort(), [["'+1 area code", '40'], ["'=cmd", '30']]);
});

test('Search Console via the stored OAuth refresh token when ADC is unavailable', async (t) => {
  // AC-7
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' }, research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });
  await seedCreds(home);
  const srv = await gscServer(t, [['example cards flashcards', 120, 8, 6.2]]);

  await runResearchCollect(collectOpts(home, makeNet(), { exec: adcFails().exec, apiBase: srv.base, tokenUrl: `${srv.base}/token` }));

  const tokenCalls = srv.requests.filter((r) => r.method === 'POST' && r.url === '/token');
  assert.equal(tokenCalls.length, 1);
  assert.match(tokenCalls[0].raw, /grant_type=refresh_token/);
  const sa = saRequests(srv);
  assert.equal(sa.length, 1);
  assert.equal(sa[0].headers.authorization, `Bearer ${OAUTH_TOKEN}`);
  assert.deepEqual(
    (await keywordRows(home)).map((r) => [r.query, r.market, r.source, r.impressions, r.clicks, r.position]),
    [
      ['example cards flashcards', 'all', 'gsc', '120', '8', '6.2'],
      ['flashcards', 'en', 'seed', '', '', ''],
    ],
  );
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete off · gsc 1 · competitors 0 · new rows 2 · total 2`,
  ]);
});

test('seeds.txt skips blanks and # lines; a `<locale>: ` line seeds that locale only, any other line every locale', async (t) => {
  // AC-1, AC-2
  const home = await workspace(t, {
    config: { ui_locale: 'ru', page_locales: [EN_US, RU_RU], research: { autocomplete: false } },
    seeds: '# seeds\n\nlearn spanish\nru: учить испанский\n\n# trailing comment\nflashcards\n',
  });

  await runResearchCollect(collectOpts(home, makeNet()));

  assert.deepEqual(
    (await keywordRows(home)).map((r) => [r.query, r.market, r.source, r.seed]),
    [
      ['flashcards', 'en', 'seed', 'flashcards'],
      ['learn spanish', 'en', 'seed', 'learn spanish'],
      ['flashcards', 'ru', 'seed', 'flashcards'],
      ['learn spanish', 'ru', 'seed', 'learn spanish'],
      ['учить испанский', 'ru', 'seed', 'учить испанский'],
    ],
  );
});

test('without seeds.txt and without Search Console collect rejects RESEARCH_NO_SEEDS and writes nothing; Search Console alone is enough', async (t) => {
  // AC-1
  const home = await workspace(t, { config: { ui_locale: 'en', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' } } });
  const net = makeNet();

  await assert.rejects(
    async () => runResearchCollect(collectOpts(home, net)),
    (err) => {
      assert.equal(err.code, 'RESEARCH_NO_SEEDS');
      return true;
    },
  );
  assert.equal(await exists(keywordsFile(home)), false);
  assert.equal(await exists(logFile(home)), false);
  assert.equal(await exists(path.join(wsDir(home), '.cache')), false);
  assert.equal(net.requests.length, 0);

  // Positive control: the same workspace with Search Console connected runs.
  const srv = await gscServer(t, [['example cards flashcards', 120, 8, 6.2]]);
  await runResearchCollect(collectOpts(home, makeNet(), { exec: adcOk().exec, apiBase: srv.base, tokenUrl: `${srv.base}/token` }));
  assert.deepEqual(
    (await keywordRows(home)).map((r) => [r.query, r.market, r.source, r.impressions]),
    [['example cards flashcards', 'all', 'gsc', '120']],
  );
});

test('autocomplete asks Google and Bing for the bare seed then each modifier of the market language; other languages get the bare seed only', async (t) => {
  // AC-3
  const DE_AT = { locale: 'de', market: { hl: 'de', gl: 'at' } };
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US, RU_RU, DE_AT] },
    seeds: 'anki\n',
  });
  const net = makeNet({
    google: { 'anki как': googleAnswer('anki как', ['anki как пользоваться']) },
    bing: { 'anki vs': bingAnswer('anki vs', ['anki vs quizlet']) },
  });

  await runResearchCollect(collectOpts(home, net, { mode: 'full' }));

  const ac = net.autocomplete();
  for (const r of ac) {
    if (r.engine === 'google') {
      assert.equal(`https://${r.host}${r.path}`, 'https://suggestqueries.google.com/complete/search');
      assert.deepEqual([...r.params.keys()].sort(), ['client', 'gl', 'hl', 'q']);
      assert.equal(r.params.get('client'), 'firefox');
    } else {
      assert.equal(`https://${r.host}${r.path}`, 'https://api.bing.com/osjson.aspx');
      assert.deepEqual([...r.params.keys()].sort(), ['mkt', 'query']);
    }
  }
  const phrases = (engine, market) => ac.filter((r) => r.engine === engine && acLine(r).split(' ')[1] === market).map((r) => r.phrase);
  const EN = ['anki', 'anki how', 'anki why', 'anki what', 'anki best', 'anki vs', 'anki for', 'anki without', 'anki free'];
  const RU = ['anki', 'anki как', 'anki почему', 'anki что', 'anki лучший', 'anki или', 'anki для', 'anki без', 'anki бесплатно'];
  assert.deepEqual(phrases('google', 'en/us'), EN);
  assert.deepEqual(phrases('bing', 'en-US'), EN);
  assert.deepEqual(phrases('google', 'ru/ru'), RU);
  assert.deepEqual(phrases('bing', 'ru-RU'), RU);
  assert.deepEqual(phrases('google', 'de/at'), ['anki']);
  assert.deepEqual(phrases('bing', 'de-AT'), ['anki']);
  assert.equal(ac.length, 38);

  const rows = (await keywordRows(home)).map((r) => [r.query, r.market, r.source, r.seed]);
  assert.deepEqual(rows, [
    ['anki', 'de', 'seed', 'anki'],
    ['anki', 'en', 'seed', 'anki'],
    ['anki vs quizlet', 'en', 'bing_ac', 'anki'],
    ['anki', 'ru', 'seed', 'anki'],
    ['anki как пользоваться', 'ru', 'google_ac', 'anki'],
  ]);
});

test('autocomplete drops a suggestion in another alphabet than its market: Cyrillic in a Latin market, non-Latin non-Cyrillic in a Cyrillic one; Latin in a Cyrillic market is kept', async (t) => {
  const home = await workspace(t, {
    config: { ui_locale: 'ru', page_locales: [EN_US, RU_RU] },
    seeds: 'epub vs fb2\n',
  });
  const net = makeNet({
    bing: { 'epub vs fb2': bingAnswer('epub vs fb2', ['epub vs fb2 reddit', 'epub vs fb2 что лучше', 'épub vs fb2 qualité']) },
    google: { 'epub vs fb2 как': googleAnswer('epub vs fb2 как', ['epub vs fb2 как открыть', 'epub vs fb2 reader', 'epub vs fb2 怎么']) },
  });

  await runResearchCollect(collectOpts(home, net));

  const rows = (await keywordRows(home)).filter((r) => r.source !== 'seed').map((r) => [r.query, r.market]);
  // The scripted Bing answer comes back for both markets; the Google one is asked in ru only.
  assert.deepEqual(rows, [
    ['epub vs fb2 reddit', 'en'],
    ['épub vs fb2 qualité', 'en'],
    ['epub vs fb2 reader', 'ru'],
    ['epub vs fb2 reddit', 'ru'],
    ['epub vs fb2 как открыть', 'ru'],
    ['epub vs fb2 что лучше', 'ru'],
    ['épub vs fb2 qualité', 'ru'],
  ]);
  const [line] = await logLines(home);
  assert.ok(line.includes('(google 18, bing 18, из кэша 0, пропущено 0, другой алфавит 2)'), line);
});

test('the other-alphabet filter applies to cached answers too, and a market of another script is left alone', async (t) => {
  const JA_JP = { locale: 'ja', market: { hl: 'ja', gl: 'jp' } };
  const home = await workspace(t, { config: { ui_locale: 'en', page_locales: [EN_US, JA_JP] }, seeds: 'epub\n' });
  await writeCache(home, 'google', 'en', 'us', 'epub', { suggestions: ['epub reader', 'epub читалка'], fetchedAt: NOW });
  const net = makeNet({ google: { epub: googleAnswer('epub', ['epub リーダー', 'epub reader']) } });

  await runResearchCollect(collectOpts(home, net));

  const rows = (await keywordRows(home)).filter((r) => r.source !== 'seed').map((r) => [r.query, r.market]);
  assert.deepEqual(rows, [['epub reader', 'en'], ['epub reader', 'ja'], ['epub リーダー', 'ja']]);
  const [line] = await logLines(home);
  assert.ok(line.includes(', other alphabet 1)'), line);
});

test('without page_locales the single market is the ui_locale with an empty gl: Google gets gl= and Bing mkt=<hl>', async (t) => {
  // AC-2
  const home = await workspace(t, { config: { ui_locale: 'ru' }, seeds: 'карточки\n' });
  const net = makeNet();

  await runResearchCollect(collectOpts(home, net));

  const ac = net.autocomplete();
  assert.equal(ac.length, 18);
  assert.deepEqual(ac.slice(0, 4).map(acLine), [
    'google ru/ карточки',
    'bing ru карточки',
    'google ru/ карточки как',
    'bing ru карточки как',
  ]);
  assert.equal(ac[0].params.get('gl'), '');
  assert.deepEqual((await keywordRows(home)).map((r) => [r.query, r.market, r.source]), [['карточки', 'ru', 'seed']]);
});

test('quick spends 40 requests round-robin over seeds and markets and logs the skipped rest; full goes up to 150', async (t) => {
  // AC-4, AC-7 (not connected), AC-12 (RU)
  const config = { ui_locale: 'ru', page_locales: [EN_US, RU_RU] };
  const seeds = 'learn spanish\nru: учить испанский\nflashcards\n';
  const quickHome = await workspace(t, { config, seeds });
  const quick = makeNet();

  await runResearchCollect(collectOpts(quickHome, quick, { mode: 'quick' }));

  const phrases = [
    ['en/us', 'en-US', 'learn spanish'], ['en/us', 'en-US', 'flashcards'],
    ['ru/ru', 'ru-RU', 'learn spanish'], ['ru/ru', 'ru-RU', 'учить испанский'], ['ru/ru', 'ru-RU', 'flashcards'],
    ['en/us', 'en-US', 'learn spanish how'], ['en/us', 'en-US', 'flashcards how'],
    ['ru/ru', 'ru-RU', 'learn spanish как'], ['ru/ru', 'ru-RU', 'учить испанский как'], ['ru/ru', 'ru-RU', 'flashcards как'],
    ['en/us', 'en-US', 'learn spanish why'], ['en/us', 'en-US', 'flashcards why'],
    ['ru/ru', 'ru-RU', 'learn spanish почему'], ['ru/ru', 'ru-RU', 'учить испанский почему'], ['ru/ru', 'ru-RU', 'flashcards почему'],
    ['en/us', 'en-US', 'learn spanish what'], ['en/us', 'en-US', 'flashcards what'],
    ['ru/ru', 'ru-RU', 'learn spanish что'], ['ru/ru', 'ru-RU', 'учить испанский что'], ['ru/ru', 'ru-RU', 'flashcards что'],
  ];
  const expected = phrases.flatMap(([g, b, p]) => [`google ${g} ${p}`, `bing ${b} ${p}`]);
  assert.deepEqual(quick.autocomplete().map(acLine), expected);
  assert.deepEqual(await logLines(quickHome), [
    `${LOG_PREFIX}research quick · автодополнение 40 (google 20, bing 20, из кэша 0, пропущено 50) · gsc не подключено · конкуренты 0 · новых строк 5 · всего 5`,
  ]);

  const fullHome = await workspace(t, { config, seeds });
  const full = makeNet();

  await runResearchCollect(collectOpts(fullHome, full, { mode: 'full' }));

  assert.equal(full.autocomplete().length, 90);
  assert.deepEqual(full.autocomplete().slice(0, 40).map(acLine), expected);
  assert.deepEqual(await logLines(fullHome), [
    `${LOG_PREFIX}research full · автодополнение 90 (google 45, bing 45, из кэша 0, пропущено 0) · gsc не подключено · конкуренты 0 · новых строк 5 · всего 5`,
  ]);
});

test('quick budget grows with the seeds: the bare seed and the first two modifiers for every seed in both engines, at least 40 and at most 120 requests', async (t) => {
  for (const [count, budget, skipped] of [[16, 96, 192], [25, 120, 330]]) {
    const seeds = Array.from({ length: count }, (_, i) => `seed ${i + 1}`);
    const home = await workspace(t, { config: { ui_locale: 'ru', page_locales: [EN_US] }, seeds: `${seeds.join('\n')}\n` });
    const net = makeNet();

    await runResearchCollect(collectOpts(home, net, { mode: 'quick' }));

    const asked = net.autocomplete().map(acLine);
    assert.equal(asked.length, budget, `${count} seeds`);
    // Round-robin by modifier rank: every seed is asked bare, then with «how», then «why», before any seed gets a third modifier.
    const ranked = count === 16 ? ['', ' how', ' why'] : ['', ' how'];
    for (const seed of seeds) {
      for (const m of ranked) {
        for (const line of [`google en/us ${seed}${m}`, `bing en-US ${seed}${m}`]) assert.ok(asked.includes(line), `${count} seeds: ${line}`);
      }
    }
    assert.equal(asked.some((l) => / what$/.test(l)), false);
    const [line] = await logLines(home);
    assert.ok(line.includes(`автодополнение ${budget} (google ${budget / 2}, bing ${budget / 2}, из кэша 0, пропущено ${skipped})`), line);
  }
});

test('full stops at 150 requests across both engines', async (t) => {
  // AC-4
  const seeds = Array.from({ length: 9 }, (_, i) => `seed${String.fromCharCode(97 + i)}`).join('\n') + '\n';
  const home = await workspace(t, { config: { ui_locale: 'en', page_locales: [EN_US] }, seeds });
  const net = makeNet();

  await runResearchCollect(collectOpts(home, net, { mode: 'full' }));

  // 9 seeds × 9 phrases × 2 engines = 162 wanted.
  assert.equal(net.autocomplete().length, 150);
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research full · autocomplete 150 (google 75, bing 75, cached 0, skipped 12) · gsc not connected · competitors 0 · new rows 9 · total 9`,
  ]);
});

test('requests to one engine are at least 1000 ms apart on the sleep seam', async (t) => {
  // AC-5
  const home = await workspace(t, { config: { ui_locale: 'en', page_locales: [EN_US] }, seeds: 'flashcards\n' });
  const net = makeNet();

  await runResearchCollect(collectOpts(home, net));

  // A virtual clock advanced only by the recorded sleeps.
  let clock = 0;
  const times = { google: [], bing: [] };
  for (const event of net.events) {
    if (event.kind === 'sleep') clock += event.ms;
    else times[event.engine].push(clock);
  }
  assert.equal(times.google.length, 9);
  assert.equal(times.bing.length, 9);
  for (const engine of ['google', 'bing']) {
    for (let i = 1; i < times[engine].length; i++) {
      assert.ok(times[engine][i] - times[engine][i - 1] >= 1000, `${engine} request ${i} came ${times[engine][i] - times[engine][i - 1]} ms after the previous one`);
    }
  }
  const sleeps = net.events.filter((e) => e.kind === 'sleep').map((e) => e.ms);
  assert.ok(sleeps.length > 0);
  for (const ms of sleeps) assert.ok(ms > 0 && ms <= 1000, `one wait is ${ms} ms`);
});

test('a cached answer younger than 30 days is used without a request and outside the budget; one 30 days old is fetched again', async (t) => {
  // AC-5
  const home = await workspace(t, { config: { ui_locale: 'en', page_locales: [EN_US] }, seeds: 'alpha\nbeta\ngamma\n' });
  const fresh = new Date(NOW.getTime() - 30 * DAY_MS + 60_000);
  const stale = new Date(NOW.getTime() - 30 * DAY_MS);
  for (const phrase of ['alpha', 'beta', 'gamma', 'alpha how']) {
    await writeCache(home, 'google', 'en', 'us', phrase, { suggestions: phrase === 'alpha' ? ['alpha cached hit'] : [], fetchedAt: fresh });
    await writeCache(home, 'bing', 'en', 'us', phrase, { suggestions: [], fetchedAt: fresh });
  }
  await writeCache(home, 'google', 'en', 'us', 'beta how', { suggestions: ['beta how stale'], fetchedAt: stale });
  const net = makeNet({ google: { 'beta how': googleAnswer('beta how', ['beta how fresh']) } });

  await runResearchCollect(collectOpts(home, net));

  const asked = net.autocomplete().map(acLine);
  for (const phrase of ['alpha', 'beta', 'gamma', 'alpha how']) {
    assert.equal(asked.includes(`google en/us ${phrase}`), false, `cached google ${phrase} was asked`);
    assert.equal(asked.includes(`bing en-US ${phrase}`), false, `cached bing ${phrase} was asked`);
  }
  assert.equal(asked[0], 'google en/us beta how');
  assert.equal(asked.length, 40);
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete 48 (google 20, bing 20, cached 8, skipped 6) · gsc not connected · competitors 0 · new rows 5 · total 5`,
  ]);
  assert.deepEqual(
    (await keywordRows(home)).map((r) => [r.query, r.source, r.seed]),
    [
      ['alpha', 'seed', 'alpha'],
      ['alpha cached hit', 'google_ac', 'alpha'],
      ['beta', 'seed', 'beta'],
      ['beta how fresh', 'google_ac', 'beta'],
      ['gamma', 'seed', 'gamma'],
    ],
  );
  // A fetched answer is written to the cache with the run's clock.
  assert.deepEqual(JSON.parse(await readFile(cacheFile(home, 'google', 'en', 'us', 'beta how'), 'utf8')), {
    fetched_at: NOW.toISOString(),
    suggestions: ['beta how fresh'],
  });
  assert.deepEqual(JSON.parse(await readFile(cacheFile(home, 'bing', 'en', 'us', 'beta how'), 'utf8')), {
    fetched_at: NOW.toISOString(),
    suggestions: [],
  });
});

test('config.research.autocomplete false makes no autocomplete request and the log says autocomplete off', async (t) => {
  // AC-6
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });
  const net = makeNet();

  await runResearchCollect(collectOpts(home, net));

  assert.equal(net.autocomplete().length, 0);
  assert.deepEqual(net.resolved.filter((h) => h === GOOGLE_HOST || h === BING_HOST), []);
  assert.equal(await exists(path.join(wsDir(home), '.cache', 'autocomplete')), false);
  assert.deepEqual((await keywordRows(home)).map((r) => [r.query, r.market, r.source]), [['flashcards', 'en', 'seed']]);
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete off · gsc not connected · competitors 0 · new rows 1 · total 1`,
  ]);
});

test('competitor sitemaps: at most 3 per origin, an index expanded to 3 children, a 10 MiB cap each, at most 200 phrases per competitor', async (t) => {
  // AC-8
  const BIG = 'https://big.com';
  const capSeen = [];
  class CapProbe extends Uint8Array {
    get length() { return Number.MAX_SAFE_INTEGER; }
    subarray(start, end) {
      capSeen.push(end - start);
      throw new Error('cap probe');
    }
  }
  const sites = {
    [`${RIVAL}/robots.txt`]: robots(`${RIVAL}/sm-index.xml`, `${RIVAL}/sm-2.xml`, `${RIVAL}/sm-3.xml`, `${RIVAL}/sm-4.xml`),
    [`${RIVAL}/sm-index.xml`]: xml(sitemapIndex([1, 2, 3, 4].map((n) => `${RIVAL}/child-${n}.xml`))),
    [`${RIVAL}/child-1.xml`]: xml(urlset([`${RIVAL}/blog/alpha-one`])),
    [`${RIVAL}/child-2.xml`]: xml(urlset([`${RIVAL}/blog/beta-two`])),
    [`${RIVAL}/child-3.xml`]: xml(urlset([`${RIVAL}/blog/gamma-three`])),
    [`${RIVAL}/child-4.xml`]: xml(urlset([`${RIVAL}/blog/delta-four`])),
    [`${RIVAL}/sm-2.xml`]: xml(urlset([`${RIVAL}/blog/epsilon-five`])),
    [`${RIVAL}/sm-3.xml`]: { status: 200, content_type: 'application/xml', bytes: [new CapProbe(0)] },
    [`${RIVAL}/sm-4.xml`]: xml(urlset([`${RIVAL}/blog/zeta-six`])),
    [`${BIG}/robots.txt`]: { status: 404, body: 'Not found' },
    [`${BIG}/sitemap.xml`]: xml(urlset(Array.from({ length: 205 }, (_, i) => `${BIG}/guides/learn-word-${i}`))),
  };
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], competitors: [RIVAL, BIG], research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });
  const net = makeNet({ sites });

  await runResearchCollect(collectOpts(home, net));

  assert.deepEqual(
    net.siteRequests().filter((u) => u.startsWith(RIVAL)).sort(),
    [
      `${RIVAL}/child-1.xml`, `${RIVAL}/child-2.xml`, `${RIVAL}/child-3.xml`,
      `${RIVAL}/robots.txt`, `${RIVAL}/sm-2.xml`, `${RIVAL}/sm-3.xml`, `${RIVAL}/sm-index.xml`,
    ],
  );
  assert.deepEqual(capSeen, [10 * 1024 * 1024]);

  const rows = await keywordRows(home);
  const rival = rows.filter((r) => r.source === 'competitor:rival.com').map((r) => r.query);
  assert.deepEqual(rival, ['alpha one', 'beta two', 'epsilon five', 'gamma three']);
  const big = rows.filter((r) => r.source === 'competitor:big.com');
  assert.equal(big.length, 200);
  assert.ok(big.every((r) => r.market === 'all' && r.seed === ''));
  const bigQueries = new Set(big.map((r) => r.query));
  for (const i of [0, 1, 199]) assert.ok(bigQueries.has(`learn word ${i}`), `learn word ${i}`);
  for (const i of [200, 204]) assert.equal(bigQueries.has(`learn word ${i}`), false, `learn word ${i}`);
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete off · gsc not connected · competitors 204 (rival.com 4; big.com 200) · new rows 205 · total 205`,
  ]);
});

test('the log gives each competitor its phrase count or the plain reason it gave none', async (t) => {
  const OK = 'https://ok.com';
  const NONE = 'https://none.com';
  const WALL = 'https://wall.com';
  const ELSE = 'https://else.com';
  const GZ = 'https://gz.com';
  const BARE = 'https://bare.com';
  const sites = {
    [`${OK}/robots.txt`]: robots(`${OK}/sitemap.xml`),
    [`${OK}/sitemap.xml`]: xml(urlset([`${OK}/blog/read-epub-on-iphone`, `${OK}/blog/fb2-reader`])),
    [`${NONE}/robots.txt`]: { status: 404, body: 'Not found' },
    [`${NONE}/sitemap.xml`]: { status: 404, body: 'Not found' },
    [`${WALL}/robots.txt`]: { status: 403, body: 'Forbidden' },
    [`${WALL}/sitemap.xml`]: { status: 403, body: 'Forbidden' },
    [`${ELSE}/robots.txt`]: robots('https://cdn.else-static.com/sitemap.xml'),
    [`${GZ}/robots.txt`]: robots(`${GZ}/sitemap.xml.gz`),
    [`${GZ}/sitemap.xml.gz`]: { status: 200, content_type: 'application/gzip', body: '\u001f\u008b binary' },
    [`${BARE}/robots.txt`]: robots(`${BARE}/sitemap.xml`),
    [`${BARE}/sitemap.xml`]: xml(urlset([`${BARE}/`, `${BARE}/pricing`, `${BARE}/about`])),
  };
  for (const [locale, segment] of [
    ['en', 'competitors 2 (ok.com 2; none.com — no sitemap; wall.com — blocked, HTTP 403; else.com — sitemap on another host; gz.com — sitemap unreadable; bare.com — no matching URLs)'],
    ['ru', 'конкуренты 2 (ok.com 2; none.com — нет карты сайта; wall.com — не пускает, HTTP 403; else.com — карта сайта на другом домене; gz.com — карта сайта не читается; bare.com — нет подходящих адресов)'],
  ]) {
    const home = await workspace(t, {
      config: { ui_locale: locale, page_locales: [EN_US], competitors: [OK, NONE, WALL, ELSE, GZ, BARE], research: { autocomplete: false } },
      seeds: 'flashcards\n',
    });

    await runResearchCollect(collectOpts(home, makeNet({ sites })));

    const [line] = await logLines(home);
    assert.ok(line.includes(` · ${segment} · `), line);
  }
});

test('a competitor written without https:// is read as https://<host>', async (t) => {
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], competitors: ['rival.com'], research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });

  await runResearchCollect(collectOpts(home, makeNet({ sites: rivalSites([`${RIVAL}/blog/anki-alternative`]) })));

  assert.deepEqual((await keywordRows(home)).filter((r) => r.source === 'competitor:rival.com').map((r) => r.query), ['anki alternative']);
  const [line] = await logLines(home);
  assert.ok(line.includes(' · competitors 1 (rival.com 1) · '), line);
});

test('a competitor with a non-https scheme is reported as not a public https site and the collect still writes keywords.csv and the log', async (t) => {
  // `new URL('file:///x').origin` is the string "null"; it must never reach `new URL(base)`.
  const home = await workspace(t, {
    config: {
      ui_locale: 'en', page_locales: [EN_US], research: { autocomplete: false },
      competitors: ['file:///x', 'foo://bar', 'data://x', 'http://plain.com', RIVAL],
    },
    seeds: 'flashcards\n',
  });

  await runResearchCollect(collectOpts(home, makeNet({ sites: rivalSites([`${RIVAL}/blog/anki-alternative`]) })));

  assert.deepEqual((await keywordRows(home)).filter((r) => r.source === 'competitor:rival.com').map((r) => r.query), ['anki alternative']);
  const [line] = await logLines(home);
  assert.ok(line.includes(
    ' · competitors 1 (file:///x — not a public https site; foo://bar — not a public https site; data://x — not a public https site; '
    + 'http://plain.com — not a public https site; rival.com 1) · ',
  ), line);
});

test('the alphabet filter keeps Greek letters and letter-like symbols in Latin and Cyrillic markets, and still drops real Cyrillic echoes in en', async (t) => {
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US, RU_RU] },
    seeds: 'vitamin\n',
  });
  const net = makeNet({
    bing: {
      vitamin: bingAnswer('vitamin', [
        'vitamin β-carotene', 'vitamin ω-3 dose', 'vitamin π day', 'vitamin 50 µg', 'vitamin что лучше', 'β-каротин витамин',
        // Greek words, mathematical letters and the katakana long mark are another language, not notation.
        'βιταμίνη vitamin', 'vitamin 𝐛𝐨𝐥𝐝', 'vitamin ー',
      ]),
    },
  });

  await runResearchCollect(collectOpts(home, net));

  const rows = (await keywordRows(home)).filter((r) => r.source !== 'seed').map((r) => [r.query, r.market]);
  assert.deepEqual(rows, [
    ['vitamin 50 µg', 'en'],
    ['vitamin β-carotene', 'en'],
    ['vitamin π day', 'en'],
    ['vitamin ω-3 dose', 'en'],
    ['vitamin 50 µg', 'ru'],
    ['vitamin β-carotene', 'ru'],
    ['vitamin π day', 'ru'],
    ['vitamin ω-3 dose', 'ru'],
    ['vitamin что лучше', 'ru'],
    ['β-каротин витамин', 'ru'],
  ]);
  const [line] = await logLines(home);
  // In en: `vitamin что лучше` and `β-каротин витамин` (Cyrillic) are dropped; in both
  // markets the Greek word, the mathematical letters and the katakana mark: 2 + 3 + 3.
  assert.ok(line.includes(', other alphabet 8)'), line);
});

test('a competitor that does not answer in time is logged as timed out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const SLOW = 'https://slow.com';
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], competitors: [SLOW], research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });
  const net = makeNet();
  // Every request hangs; the fetcher's own deadline (a mocked setTimeout) fires as soon as it is asked.
  const hang = async () => {
    t.mock.timers.tick(60_000);
    return new Promise(() => {});
  };

  await runResearchCollect(collectOpts(home, net, { seams: { ...net.seams, transport: hang } }));

  const [line] = await logLines(home);
  assert.ok(line.includes(' · competitors 0 (slow.com — timed out) · '), line);
});

test('refused, non-2xx and malformed answers count in the log, add no rows and are not cached; the run goes on', async (t) => {
  // AC-11, EC-1
  const GOOD = 'https://good.com';
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], competitors: [RIVAL, GOOD] },
    seeds: 'flashcards\n',
  });
  const throwsAll = Object.fromEntries(
    ['', ' how', ' why', ' what', ' best', ' vs', ' for', ' without', ' free'].map((m) => [`flashcards${m}`, { throws: true }]),
  );
  const net = makeNet({
    google: {
      flashcards: { status: 200, content_type: 'text/html', body: '<html>not json</html>' },
      'flashcards how': { status: 200, content_type: 'application/json', body: '{"q":"flashcards how"}' },
      'flashcards best': { status: 200, content_type: 'application/json', body: '["flashcards best"]' },
      'flashcards why': googleAnswer('flashcards why', ['flashcards why so popular']),
      'flashcards what': { status: 503, body: 'Service Unavailable' },
    },
    bing: throwsAll,
    sites: {
      [`${RIVAL}/robots.txt`]: { status: 500, body: 'oops' },
      [`${RIVAL}/sitemap.xml`]: { status: 404, body: 'Not found' },
      [`${GOOD}/robots.txt`]: robots(`${GOOD}/sitemap.xml`),
      [`${GOOD}/sitemap.xml`]: xml(urlset([`${GOOD}/blog/spaced-repetition`])),
    },
  });

  await runResearchCollect(collectOpts(home, net));

  assert.deepEqual(
    (await keywordRows(home)).map((r) => [r.query, r.market, r.source]),
    [
      ['spaced repetition', 'all', 'competitor:good.com'],
      ['flashcards', 'en', 'seed'],
      ['flashcards why so popular', 'en', 'google_ac'],
    ],
  );
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete 18 (google 9, bing 9, cached 0, skipped 0) · gsc not connected · competitors 1 (rival.com — no sitemap; good.com 1) · new rows 3 · total 3`,
  ]);
  for (const phrase of ['flashcards', 'flashcards how', 'flashcards best', 'flashcards what']) {
    assert.equal(await exists(cacheFile(home, 'google', 'en', 'us', phrase)), false, `google ${phrase} cached`);
  }
  assert.equal(await exists(cacheFile(home, 'bing', 'en', 'us', 'flashcards')), false);
  assert.equal(await exists(cacheFile(home, 'google', 'en', 'us', 'flashcards why')), true);

  // Every request went through the bounded fetcher and its resolver.
  assert.ok(net.requests.length > 18);
  for (const r of net.requests) assert.equal(r.headers['User-Agent'], FETCH_UA, r.url);
  assert.deepEqual([...new Set(net.resolved)].sort(), ['api.bing.com', 'good.com', 'rival.com', 'suggestqueries.google.com']);
});

test('a re-run keeps existing rows in place with their agent cells and legacy columns, refreshes Search Console numbers and appends new pairs sorted', async (t) => {
  // AC-10, EC-3
  const legacyHeader = `${HEADER},legacy_score`;
  const home = await workspace(t, {
    config: {
      ui_locale: 'en', brand_terms: ['example cards'], page_locales: [EN_US], competitors: [RIVAL],
      gsc: { property: 'https://cards.example.com/' }, research: { autocomplete: false },
    },
    seeds: 'flashcards\n',
    keywords: [
      legacyHeader,
      'example cards flashcards,all,gsc,,yes,10,1,8.5,,,navigational,brand,3,"keep, branded",0.7',
      'zebra notes,en,google_ac,zebra,,,,,,,informational,misc,1,,0.1',
      'flashcards,en,seed,flashcards,,,,,,,commercial,core,2,,0.9',
    ].join('\n') + '\n',
  });
  const srv = await gscServer(t, [
    ['example cards flashcards', 25, 2, 7.5],
    ['flashcard maker', 30, 1, 12.5],
  ]);
  const net = makeNet({
    sites: rivalSites([`${RIVAL}/blog/how-to-learn-spanish-fast`, `${RIVAL}/blog/anki-alternative`]),
  });

  await runResearchCollect(collectOpts(home, net, { exec: adcOk().exec, apiBase: srv.base, tokenUrl: `${srv.base}/token` }));

  assert.equal(
    await readFile(keywordsFile(home), 'utf8'),
    [
      legacyHeader,
      'example cards flashcards,all,gsc,,yes,25,2,7.5,,,navigational,brand,3,"keep, branded",0.7',
      'zebra notes,en,google_ac,zebra,,,,,,,informational,misc,1,,0.1',
      'flashcards,en,seed,flashcards,,,,,,,commercial,core,2,,0.9',
      `${kwLine({ query: 'anki alternative', market: 'all', source: 'competitor:rival.com' })},`,
      `${kwLine({ query: 'flashcard maker', market: 'all', source: 'gsc', impressions: '30', clicks: '1', position: '12.5' })},`,
      `${kwLine({ query: 'how to learn spanish fast', market: 'all', source: 'competitor:rival.com' })},`,
    ].join('\n') + '\n',
  );
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete off · gsc 2 · competitors 2 (rival.com 2) · new rows 3 · total 6`,
  ]);
});

test('collect without config.json rejects RESEARCH_NO_CONFIG and writes nothing', async (t) => {
  // ERR-1
  const home = await workspace(t, { seeds: 'flashcards\n' });
  const net = makeNet();

  await assert.rejects(
    async () => runResearchCollect(collectOpts(home, net)),
    (err) => {
      assert.equal(err.code, 'RESEARCH_NO_CONFIG');
      return true;
    },
  );
  assert.equal(await exists(keywordsFile(home)), false);
  assert.equal(await exists(logFile(home)), false);
  assert.equal(net.requests.length, 0);
});

// ═══ score ═════════════════════════════════════════════════════════════

const CLUSTERS_IN = [
  'cluster,intent,page_type,demand,fit,winnability,effort,decision',
  'zeta,informational,article,,3,2,1,',
  'gamma,informational,article,,3,2,1,',
  'theta,informational,guide,0,3,2,1,',
  'delta,commercial,comparison,2,2,1,3,',
  'alpha,commercial,landing,1,3,2,1,"build, then link"',
  'eps,navigational,landing,0,1,1,1,skip',
  'beta,informational,article,3,3,2,1,',
].join('\n') + '\n';

const KEYWORDS_FOR_SCORE = [
  HEADER,
  'example cards flashcards,all,gsc,,yes,120,8,6.2,,,commercial,alpha,3,',
  'flashcard maker,all,gsc,,,30,1,12.5,,,commercial,alpha,3,',
  'flashcards,en,seed,flashcards,,,,,500,,informational,beta,2,',
  'anki alternative,all,competitor:rival.com,,,,,,,,commercial,delta,2,',
  'how to learn spanish fast,all,competitor:rival.com,,,,,,,,informational,,,',
].join('\n') + '\n';

const CLUSTERS_OUT = [
  'cluster,intent,page_type,demand,fit,winnability,effort,decision,queries,gsc_impressions,volume,top_volume,top_query,base,priority_rank',
  'beta,informational,article,3,3,2,1,,1,,500,500,flashcards,7,1',
  'alpha,commercial,landing,1,3,2,1,"build, then link",2,150,,,,7,2',
  'theta,informational,guide,0,3,2,1,,0,,,,,7,3',
  'gamma,informational,article,,3,2,1,,0,,,,,7,4',
  'zeta,informational,article,,3,2,1,,0,,,,,7,5',
  'eps,navigational,landing,0,1,1,1,skip,0,,,,,4,6',
  'delta,commercial,comparison,2,2,1,3,,1,,,,,3,7',
].join('\n') + '\n';

test('score adds queries, gsc_impressions, volume, base and priority_rank, ranking by base, then known demand, unknown demand last, then name', async (t) => {
  // AC-13, AC-14
  const home = await workspace(t, { config: { ui_locale: 'en' }, keywords: KEYWORDS_FOR_SCORE, clusters: CLUSTERS_IN });

  const result = await runResearchScore({ site: SITE, home, env: {}, now: NOW });

  assert.equal(result.clustersPath, clustersFile(home));
  assert.equal(await readFile(clustersFile(home), 'utf8'), CLUSTERS_OUT);

  // Scoring its own output again changes nothing: the added columns are not duplicated.
  await runResearchScore({ site: SITE, home, env: {}, now: NOW });
  assert.equal(await readFile(clustersFile(home), 'utf8'), CLUSTERS_OUT);
});

test('score keeps volume as the sum of the rows and adds top_volume and top_query: the largest single row, ties to the first query in plain order', async (t) => {
  // Example Books open-epub-iphone: the rows are variants of one search, so the sum overstates
  // what one page can reach; the top row is the honest single number.
  const keywords = [
    HEADER,
    'how can i open epub,en,seed,epub,,,,,720,,informational,open-epub-iphone,3,',
    'open epub on iphone,en,seed,epub,,,,,110,,informational,open-epub-iphone,3,',
    'how to open epub files on iphone,en,seed,epub,,,,,90,,informational,open-epub-iphone,3,',
    'epub iphone app free,en,seed,epub,,,,,,,informational,open-epub-iphone,3,',
    'zebra epub,en,seed,epub,,,,,40,,informational,tie,2,',
    'apple epub,en,seed,epub,,,,,40,,informational,tie,2,',
  ].join('\n') + '\n';
  const clusters = [
    'cluster,intent,page_type,demand,fit,winnability,effort,decision',
    'open-epub-iphone,informational,guide,3,3,2,1,',
    'tie,informational,article,1,2,2,1,',
  ].join('\n') + '\n';
  const home = await workspace(t, { config: { ui_locale: 'en' }, keywords, clusters });

  await runResearchScore({ site: SITE, home, env: {}, now: NOW });

  const expected = [
    'cluster,intent,page_type,demand,fit,winnability,effort,decision,queries,gsc_impressions,volume,top_volume,top_query,base,priority_rank',
    'open-epub-iphone,informational,guide,3,3,2,1,,4,,920,720,how can i open epub,7,1',
    'tie,informational,article,1,2,2,1,,2,,80,40,apple epub,6,2',
  ].join('\n') + '\n';
  assert.equal(await readFile(clustersFile(home), 'utf8'), expected);
});

test('score writes a top_query that starts like a formula with a leading quote, once', async (t) => {
  const keywords = [HEADER, '=cmd,en,seed,x,,,,,50,,informational,c,2,', "'+1 area code,en,seed,x,,,,,40,,informational,d,2,"].join('\n') + '\n';
  const clusters = 'cluster,intent,page_type,demand,fit,winnability,effort,decision\nc,informational,article,1,2,2,1,\nd,informational,article,1,2,2,1,\n';
  const home = await workspace(t, { config: { ui_locale: 'en' }, keywords, clusters });
  await runResearchScore({ site: SITE, home, env: {}, now: NOW });
  const text = await readFile(clustersFile(home), 'utf8');
  assert.match(text, /^c,.*,50,50,'=cmd,6,1$/m);
  assert.match(text, /^d,.*,40,40,'\+1 area code,6,2$/m);
});

test('score rejects RESEARCH_BAD_SCORE naming the cluster and the column when a cell is outside 0–3 or not an integer, and writes nothing', async (t) => {
  // AC-15
  const cases = [
    ['delta', 'effort', 'delta,commercial,comparison,2,2,1,4,'],
    ['alpha', 'demand', 'alpha,commercial,landing,1.5,3,2,1,"build, then link"'],
    ['beta', 'fit', 'beta,informational,article,3,,2,1,'],
    ['gamma', 'winnability', 'gamma,informational,article,,3,-1,1,'],
    ['theta', 'fit', 'theta,informational,guide,0,high,2,1,'],
  ];
  for (const [cluster, column, badLine] of cases) {
    const clusters = CLUSTERS_IN.split('\n').map((l) => (l.startsWith(`${cluster},`) ? badLine : l)).join('\n');
    assert.notEqual(clusters, CLUSTERS_IN);
    const home = await workspace(t, { config: { ui_locale: 'en' }, keywords: KEYWORDS_FOR_SCORE, clusters });

    await assert.rejects(
      async () => runResearchScore({ site: SITE, home, env: {}, now: NOW }),
      (err) => {
        assert.equal(err.code, 'RESEARCH_BAD_SCORE');
        assert.ok(err.message.includes(cluster), `${cluster}: ${err.message}`);
        assert.ok(err.message.includes(column), `${column}: ${err.message}`);
        return true;
      },
    );
    assert.equal(await readFile(clustersFile(home), 'utf8'), clusters);
    assert.equal(await exists(logFile(home)), false);
  }
});

test('score without config.json rejects RESEARCH_NO_CONFIG', async (t) => {
  // ERR-1
  const home = await workspace(t, { keywords: KEYWORDS_FOR_SCORE, clusters: CLUSTERS_IN });

  await assert.rejects(
    async () => runResearchScore({ site: SITE, home, env: {}, now: NOW }),
    (err) => {
      assert.equal(err.code, 'RESEARCH_NO_CONFIG');
      return true;
    },
  );
  assert.equal(await readFile(clustersFile(home), 'utf8'), CLUSTERS_IN);
});

// ═══ CLI ═══════════════════════════════════════════════════════════════

test('CLI: an unknown or missing subcommand prints usage to stderr and exits 2; a missing config exits 1 with the code', async (t) => {
  // ERR-1
  const home = await tempDir(t, 'seo-research-cli-');
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;

  for (const args of [['frobnicate', '--site', SITE], []]) {
    const { code, stdout, stderr } = await runCli(args, env);
    assert.equal(code, 2, args.join(' '));
    assert.match(stderr, /usage/i);
    assert.match(stderr, /collect/);
    assert.match(stderr, /score/);
    assert.equal(stdout, '');
  }

  const { code, stderr } = await runCli(['collect', '--site', SITE], env);
  assert.equal(code, 1);
  assert.match(stderr, /^RESEARCH_NO_CONFIG/);
  assert.equal(await exists(path.join(home, 'seo-machine', SITE, 'research', 'keywords.csv')), false);
});

test('CLI collect with no reachable network prints the keywords.csv path first and exits 0', async (t) => {
  // AC-12. No network: autocomplete is off, the only competitor is a `.test`
  // origin the bounded fetcher refuses before resolving, and gcloud is not on PATH.
  const home = await tempDir(t, 'seo-research-cli-');
  const emptyBin = await tempDir(t, 'seo-research-bin-');
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(path.join(ws, 'research'), { recursive: true });
  await writeFile(
    path.join(ws, 'config.json'),
    JSON.stringify({ ui_locale: 'en', page_locales: [EN_US], competitors: ['https://rival.test'], research: { autocomplete: false } }),
  );
  await writeFile(path.join(ws, 'research', 'seeds.txt'), 'flashcards\n');
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;

  const { code, stdout, stderr } = await runCli(['collect', '--site', SITE], env);

  assert.equal(code, 0, stderr);
  const keywordsPath = path.join(ws, 'research', 'keywords.csv');
  assert.equal(stdout.split('\n')[0], keywordsPath);
  assert.equal(await readFile(keywordsPath, 'utf8'), `${HEADER}\n${kwLine({ query: 'flashcards', market: 'en', source: 'seed', seed: 'flashcards' })}\n`);
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')).map((l) => l.replace(/^- \S+ \S+ UTC · /, '')), [
    'research quick · autocomplete off · gsc not connected · competitors 0 (rival.test — not a public https site) · new rows 1 · total 1',
  ]);
});

// ═══ Search Console failure during collect ════════════════════════════
//
// After a good token, a Search Console API error (`code` starting `GSC_`, e.g.
// GSC_NO_ACCESS / GSC_HTTP_503 from scripts/lib/gsc.mjs) is a stated problem, not
// a stop: the log's Search Console segment reads `gsc error — <CODE>` /
// `gsc ошибка — <CODE>`, and every other source still lands in keywords.csv.
// A property found through listSites is saved to config.json at once, before
// Search Analytics runs, keeping every other key (as track does).

const { describe } = test;

describe('Search Console failure during collect', () => {
  // `sites` = the siteUrls listSites returns; a non-200 status fails that call.
  function gscFailHandler({ sites = [], sitesStatus = 200, sitesBody, saStatus = 200, rows = [] } = {}) {
    const apiError = (status, message) => ({ status, body: { error: { code: status, message } } });
    return (record) => {
      if (record.method === 'POST' && record.url === '/token') {
        return { status: 200, body: { access_token: OAUTH_TOKEN, expires_in: 3599, token_type: 'Bearer' } };
      }
      if (record.method === 'GET' && record.url === '/webmasters/v3/sites') {
        if (sitesStatus !== 200) return sitesBody ? { status: sitesStatus, body: sitesBody } : apiError(sitesStatus, 'User does not have sufficient permission');
        return { status: 200, body: { siteEntry: sites.map((siteUrl) => ({ siteUrl, permissionLevel: 'siteOwner' })) } };
      }
      if (record.method === 'POST' && record.url.endsWith('/searchAnalytics/query')) {
        if (saStatus !== 200) return apiError(saStatus, saStatus === 403 ? 'User does not have sufficient permission' : 'Backend Error');
        return {
          status: 200,
          body: { rows: rows.map(([query, impressions, clicks, position]) => ({ keys: [query], impressions, clicks, ctr: clicks / impressions, position })) },
        };
      }
      return { status: 404, body: { error: { code: 404, message: `unexpected ${record.method} ${record.url}` } } };
    };
  }

  async function failServer(t, opts) {
    const srv = await startMockServer(gscFailHandler(opts));
    t.after(() => srv.close());
    return srv;
  }

  const gscOpts = (srv, extra = {}) => ({ exec: adcOk().exec, apiBase: srv.base, tokenUrl: `${srv.base}/token`, ...extra });
  const listCalls = (srv) => srv.requests.filter((r) => r.method === 'GET' && r.url === '/webmasters/v3/sites');
  const configFile = (home) => path.join(wsDir(home), 'config.json');
  const readConfig = async (home) => JSON.parse(await readFile(configFile(home), 'utf8'));

  test('a 403 from Search Analytics: autocomplete, competitors and seeds still land in keywords.csv, existing rows keep their numbers, the log names the code', async (t) => {
    // AC-1, AC-2
    const existingRow = 'example cards flashcards,all,gsc,,yes,10,1,8.5,,,navigational,brand,3,"keep, branded"';
    const home = await workspace(t, {
      config: { ui_locale: 'en', brand_terms: ['example cards'], page_locales: [EN_US], competitors: [RIVAL], gsc: { property: 'https://cards.example.com/' } },
      seeds: 'flashcards\n',
      keywords: `${HEADER}\n${existingRow}\n`,
    });
    const srv = await failServer(t, { saStatus: 403 });
    const net = makeNet({
      google: { flashcards: googleAnswer('flashcards', ['flashcards', 'flashcard maker']) },
      sites: rivalSites([`${RIVAL}/blog/how-to-learn-spanish-fast`, `${RIVAL}/blog/anki-alternative`]),
    });

    const result = await runResearchCollect(collectOpts(home, net, gscOpts(srv)));

    assert.equal(result.keywordsPath, keywordsFile(home));
    assert.equal(saRequests(srv).length, 1);
    assert.equal(
      await readFile(keywordsFile(home), 'utf8'),
      [
        HEADER,
        existingRow,
        kwLine({ query: 'anki alternative', market: 'all', source: 'competitor:rival.com' }),
        kwLine({ query: 'how to learn spanish fast', market: 'all', source: 'competitor:rival.com' }),
        kwLine({ query: 'flashcard maker', market: 'en', source: 'google_ac', seed: 'flashcards' }),
        kwLine({ query: 'flashcards', market: 'en', source: 'google_ac+seed', seed: 'flashcards' }),
      ].join('\n') + '\n',
    );
    assert.deepEqual(await logLines(home), [
      `${LOG_PREFIX}research quick · autocomplete 18 (google 9, bing 9, cached 0, skipped 0) · gsc error — GSC_NO_ACCESS: the signed-in account has no access to https://cards.example.com/; add it in Search Console → Settings → Users and permissions, or sign in with an account that has access · competitors 2 (rival.com 2) · new rows 4 · total 5`,
    ]);
  });

  test('a 5xx that outlasts the client retries is reported the same way, in Russian', async (t) => {
    // AC-1, AC-2
    const home = await workspace(t, {
      config: { ui_locale: 'ru', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' }, research: { autocomplete: false } },
      seeds: 'flashcards\n',
    });
    const srv = await failServer(t, { saStatus: 503 });

    await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

    assert.ok(saRequests(srv).length >= 1);
    assert.equal(await readFile(keywordsFile(home), 'utf8'), `${HEADER}\n${kwLine({ query: 'flashcards', market: 'en', source: 'seed', seed: 'flashcards' })}\n`);
    assert.deepEqual(await logLines(home), [
      `${LOG_PREFIX}research quick · автодополнение выкл · gsc ошибка — GSC_HTTP_503 · конкуренты 0 · новых строк 1 · всего 1`,
    ]);
  });

  test('no property in config.json and a 401 or 403 while listing properties: Search Console is not connected, not an error, and config.json is left as it was', async (t) => {
    // The credentials found (often someone's gcloud ADC) were never connected to
    // this site: states.md says «нет данных — не подключено», never «ошибка».
    for (const [status, locale, segment] of [
      [403, 'en', 'gsc not connected — no access (GSC_NO_ACCESS): the signed-in account has no access to cards.example.com; add it in Search Console → Settings → Users and permissions, or sign in with an account that has access · competitors 0 · new rows 1 · total 1'],
      [401, 'ru', 'gsc не подключено — нет доступа (GSC_HTTP_401) · конкуренты 0 · новых строк 1 · всего 1'],
    ]) {
      const config = { ui_locale: locale, page_locales: [EN_US], research: { autocomplete: false } };
      const home = await workspace(t, { config, seeds: 'flashcards\n' });
      const configText = await readFile(configFile(home), 'utf8');
      const srv = await failServer(t, { sitesStatus: status });

      await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

      assert.equal(listCalls(srv).length, 1);
      assert.equal(saRequests(srv).length, 0);
      assert.equal(await readFile(configFile(home), 'utf8'), configText);
      const lines = await logLines(home);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].endsWith(` · ${segment}`), true, lines[0]);
    }
  });

  test('no property in config.json and a quota-project 403 while listing properties is an error naming GSC_QUOTA_PROJECT and its fix, never «not connected»', async (t) => {
    for (const [locale, segment] of [
      ['en', 'gsc error — GSC_QUOTA_PROJECT: Google refuses the current Search Console sign-in without a Google Cloud project of your own. The simplest fix is to sign in again through the Google window: open a session with the agent and say "connect Search Console". To keep the current sign-in, the agent records a Google Cloud project that has the Search Console API on · competitors 0 · new rows 1 · total 1'],
      ['ru', 'gsc ошибка — GSC_QUOTA_PROJECT: Google не принимает нынешний вход в Search Console без своего проекта Google Cloud. Проще всего войти заново через окно Google: открой сессию с агентом и скажи «подключи Search Console». Если хочешь оставить нынешний вход, агент запишет проект Google Cloud, где включён Search Console API · конкуренты 0 · новых строк 1 · всего 1'],
    ]) {
      const config = { ui_locale: locale, page_locales: [EN_US], research: { autocomplete: false } };
      const home = await workspace(t, { config, seeds: 'flashcards\n' });
      const srv = await failServer(t, { sitesStatus: 403, sitesBody: QUOTA_PROJECT_403 });

      await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

      const lines = await logLines(home);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].endsWith(` · ${segment}`), true, lines[0]);
    }
  });

  test('no property in config.json and a 5xx while listing properties is still an error: something broke', async (t) => {
    const config = { ui_locale: 'en', page_locales: [EN_US], research: { autocomplete: false } };
    const home = await workspace(t, { config, seeds: 'flashcards\n' });
    const srv = await failServer(t, { sitesStatus: 503 });

    await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

    assert.deepEqual(await logLines(home), [
      `${LOG_PREFIX}research quick · autocomplete off · gsc error — GSC_HTTP_503 · competitors 0 · new rows 1 · total 1`,
    ]);
  });

  test('no seeds.txt, no property and a 403 while listing properties rejects RESEARCH_NO_SEEDS saying Search Console is not connected', async (t) => {
    const home = await workspace(t, { config: { ui_locale: 'en', page_locales: [EN_US] } });
    const srv = await failServer(t, { sitesStatus: 403 });

    await assert.rejects(
      async () => runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv))),
      (err) => {
        assert.equal(err.code, 'RESEARCH_NO_SEEDS');
        assert.match(err.message, /Search Console is not connected/);
        return true;
      },
    );
    assert.equal(await exists(logFile(home)), false);
  });

  test('a property found through listSites is saved to config.json with every other key kept, and the next run does not look it up again', async (t) => {
    // AC-3
    const config = {
      ui_locale: 'en',
      brand_terms: ['example cards'],
      page_locales: [EN_US],
      competitors: [],
      caps: { pages_per_week: 3 },
      research: { autocomplete: false },
      gsc: { quota_project: 'cards-seo' },
    };
    const home = await workspace(t, { config, seeds: 'flashcards\n' });
    const srv = await failServer(t, {
      sites: ['https://cards.example.com/', 'sc-domain:cards.example.com', 'sc-domain:other.com'],
      rows: [['flashcard maker', 30, 1, 12.5]],
    });

    await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

    assert.deepEqual(await readConfig(home), { ...config, gsc: { quota_project: 'cards-seo', property: 'sc-domain:cards.example.com' } });
    assert.equal(listCalls(srv).length, 1);
    assert.deepEqual(saRequests(srv).map((r) => r.url), ['/webmasters/v3/sites/sc-domain%3Acards.example.com/searchAnalytics/query']);
    assert.deepEqual(await logLines(home), [
      `${LOG_PREFIX}research quick · autocomplete off · gsc 1 · competitors 0 · new rows 2 · total 2`,
    ]);

    await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

    assert.equal(listCalls(srv).length, 1);
    assert.equal(saRequests(srv).length, 2);
  });

  test('the found property is saved even when Search Analytics then fails', async (t) => {
    // AC-1, AC-3
    const config = { ui_locale: 'en', page_locales: [EN_US], research: { autocomplete: false }, gsc: { quota_project: 'cards-seo' } };
    const home = await workspace(t, { config, seeds: 'flashcards\n' });
    const srv = await failServer(t, { sites: ['https://cards.example.com/'], saStatus: 403 });

    await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

    assert.deepEqual(await readConfig(home), { ...config, gsc: { quota_project: 'cards-seo', property: 'https://cards.example.com/' } });
    assert.deepEqual(await logLines(home), [
      `${LOG_PREFIX}research quick · autocomplete off · gsc error — GSC_NO_ACCESS: the signed-in account has no access to https://cards.example.com/; add it in Search Console → Settings → Users and permissions, or sign in with an account that has access · competitors 0 · new rows 1 · total 1`,
    ]);
  });

  test('no matching property: the run goes on without Search Console rows and says not connected — no property, in English and Russian', async (t) => {
    // AC-4. The account has no property for this site: the site is not connected, nothing broke.
    for (const [locale, segment] of [['en', 'gsc not connected — no property · competitors 0 · new rows 1 · total 1'], ['ru', 'gsc не подключено — нет ресурса · конкуренты 0 · новых строк 1 · всего 1']]) {
      const config = { ui_locale: locale, page_locales: [EN_US], research: { autocomplete: false } };
      const home = await workspace(t, { config, seeds: 'flashcards\n' });
      const configText = await readFile(configFile(home), 'utf8');
      const srv = await failServer(t, { sites: ['sc-domain:other.com', 'https://cards.example.com.evil.com/'] });

      await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv)));

      assert.equal(saRequests(srv).length, 0);
      assert.equal(await readFile(keywordsFile(home), 'utf8'), `${HEADER}\n${kwLine({ query: 'flashcards', market: 'en', source: 'seed', seed: 'flashcards' })}\n`);
      assert.equal(await readFile(configFile(home), 'utf8'), configText);
      const [line] = await logLines(home);
      assert.equal(line.endsWith(` · ${segment}`), true, line);
      assert.equal((await logLines(home)).length, 1);
    }
  });

  test('no seeds.txt and a Search Console error rejects RESEARCH_NO_SEEDS naming the code, and writes nothing', async (t) => {
    // EC-1
    const home = await workspace(t, { config: { ui_locale: 'en', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' } } });
    const srv = await failServer(t, { saStatus: 403 });
    const net = makeNet();

    await assert.rejects(
      async () => runResearchCollect(collectOpts(home, net, gscOpts(srv))),
      (err) => {
        assert.equal(err.code, 'RESEARCH_NO_SEEDS');
        assert.ok(err.message.includes('GSC_NO_ACCESS'), err.message);
        return true;
      },
    );
    assert.equal(saRequests(srv).length, 1);
    assert.equal(await exists(keywordsFile(home)), false);
    assert.equal(await exists(logFile(home)), false);
    assert.equal(await exists(path.join(wsDir(home), '.cache')), false);
    assert.equal(net.requests.length, 0);
  });

  test('an error without a GSC_ code still rejects and writes nothing; a GSC_ error from the same seam does not', async (t) => {
    // ERR-1, AC-1
    const failing = (error) => async (url, init) => {
      if (String(url).endsWith('/searchAnalytics/query')) throw error();
      return realFetch(url, init);
    };
    const config = { ui_locale: 'en', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' }, research: { autocomplete: false } };
    const srv = await failServer(t, {});

    const cases = [
      ['ENOSPC', () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })],
      [undefined, () => new TypeError('Cannot read properties of undefined (reading \'rows\')')],
    ];
    for (const [code, error] of cases) {
      const home = await workspace(t, { config, seeds: 'flashcards\n' });
      await assert.rejects(
        async () => runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv, { fetch: failing(error) }))),
        (err) => {
          assert.equal(err.code, code);
          return true;
        },
      );
      assert.equal(await exists(keywordsFile(home)), false);
      assert.equal(await exists(logFile(home)), false);
    }

    // Positive control: a GSC_ code thrown through the same seam is a stated problem.
    const home = await workspace(t, { config, seeds: 'flashcards\n' });
    await runResearchCollect(collectOpts(home, makeNet(), gscOpts(srv, {
      fetch: failing(() => Object.assign(new Error('quota exhausted'), { code: 'GSC_HTTP_429' })),
    })));
    assert.deepEqual(await logLines(home), [
      `${LOG_PREFIX}research quick · autocomplete off · gsc error — GSC_HTTP_429 · competitors 0 · new rows 1 · total 1`,
    ]);
  });

  test('a network failure that outlasts the client retries is a stated problem too: gsc error — GSC_NETWORK, the other sources still counted', async (t) => {
    // Search Analytics never answers: the injected fetch throws a network error
    // for it on every attempt; everything else reaches the mock server.
    const networkError = (make) => {
      const attempts = [];
      const fetch = async (url, init) => {
        if (String(url).endsWith('/searchAnalytics/query')) {
          attempts.push(String(url));
          throw make();
        }
        return realFetch(url, init);
      };
      return { fetch, attempts };
    };
    const home = await workspace(t, {
      config: { ui_locale: 'en', brand_terms: ['example cards'], page_locales: [EN_US], competitors: [RIVAL], gsc: { property: 'https://cards.example.com/' } },
      seeds: 'flashcards\n',
    });
    const srv = await failServer(t, {});
    const net = makeNet({
      google: { flashcards: googleAnswer('flashcards', ['flashcards', 'flashcard maker']) },
      sites: rivalSites([`${RIVAL}/blog/how-to-learn-spanish-fast`, `${RIVAL}/blog/anki-alternative`]),
    });
    const failing = networkError(() => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }) }));

    await runResearchCollect(collectOpts(home, net, gscOpts(srv, { fetch: failing.fetch })));

    assert.equal(failing.attempts.length, 3, 'retried like a 5xx before giving up');
    assert.equal(
      await readFile(keywordsFile(home), 'utf8'),
      [
        HEADER,
        kwLine({ query: 'anki alternative', market: 'all', source: 'competitor:rival.com' }),
        kwLine({ query: 'how to learn spanish fast', market: 'all', source: 'competitor:rival.com' }),
        kwLine({ query: 'flashcard maker', market: 'en', source: 'google_ac', seed: 'flashcards' }),
        kwLine({ query: 'flashcards', market: 'en', source: 'google_ac+seed', seed: 'flashcards' }),
      ].join('\n') + '\n',
    );
    assert.deepEqual(await logLines(home), [
      `${LOG_PREFIX}research quick · autocomplete 18 (google 9, bing 9, cached 0, skipped 0) · gsc error — GSC_NETWORK · competitors 2 (rival.com 2) · new rows 4 · total 4`,
    ]);

    // An abort and a timeout are network errors too.
    for (const make of [
      () => new DOMException('This operation was aborted', 'AbortError'),
      () => new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    ]) {
      const quiet = await workspace(t, {
        config: { ui_locale: 'en', page_locales: [EN_US], gsc: { property: 'https://cards.example.com/' }, research: { autocomplete: false } },
        seeds: 'flashcards\n',
      });
      await runResearchCollect(collectOpts(quiet, makeNet(), gscOpts(srv, { fetch: networkError(make).fetch })));
      assert.deepEqual(await logLines(quiet), [
        `${LOG_PREFIX}research quick · autocomplete off · gsc error — GSC_NETWORK · competitors 0 · new rows 1 · total 1`,
      ]);
    }
  });
});

// ─── The trap ───

test('no test reached the real fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});

// ─── Stranger runs: «не сейчас» means no Search Console call ───

test('with "gsc": "later" in config.json collect never tries credentials and reads Search Console as not connected', async (t) => {
  const home = await workspace(t, {
    config: { ui_locale: 'en', page_locales: [EN_US], gsc: 'later', research: { autocomplete: false } },
    seeds: 'flashcards\n',
  });
  await seedCreds(home);
  const srv = await gscServer(t, [['example cards flashcards', 120, 8, 6.2]]);
  const adc = adcOk();
  await runResearchCollect(collectOpts(home, makeNet(), { exec: adc.exec, apiBase: srv.base, tokenUrl: `${srv.base}/token` }));
  assert.deepEqual(adc.calls, [], 'no gcloud call');
  assert.deepEqual(srv.requests, [], 'no token refresh and no Search Console request');
  assert.deepEqual(await logLines(home), [
    `${LOG_PREFIX}research quick · autocomplete off · gsc not connected · competitors 0 · new rows 1 · total 1`,
  ]);
  assert.equal(JSON.parse(await readFile(path.join(wsDir(home), 'config.json'), 'utf8')).gsc, 'later');
});
