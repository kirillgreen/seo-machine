// Track run — acceptance tests for scripts/track.mjs.
// Integration style: the run composes the REAL scripts/lib/{gsc,workspace,report}.mjs.
// Boundaries: a fresh temp home per test, a real node:http mock server as
// apiBase/tokenUrl with the real globalThis.fetch, a fake `exec` for gcloud and
// a fixed clock. No network, no real gcloud.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runTrack } from '../scripts/track.mjs';
import { startMockServer } from './helpers/mock-server.mjs';
import { QUOTA_PROJECT_403, NO_ACCESS_403 } from './helpers/gsc-errors.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRACK_SCRIPT = path.join(REPO, 'scripts', 'track.mjs');

const SITE = 'cards.example.com';
const NOW = new Date('2026-10-13T09:00:00Z');
const TOKEN = 'ya29.test-token';
const OAUTH_TOKEN = 'ya29.oauth-token';
const HOME_URL = 'https://cards.example.com/';
const APP_URL = 'https://cards.example.com/app';
const PRICING_URL = 'https://cards.example.com/pricing';
const REPORT_NAME = '2026-10-13-track.md';

const NEED_RU = '**Что нужно от тебя:** ';
const NEED_EN = '**What I need from you:** ';

// ─── GSC wire fixtures ───
// page rows: 120 + 61 = 181 impressions; 8 + 5 = 13 clicks.
const PAGE_ROWS = [
  { keys: [HOME_URL], clicks: 8, impressions: 120, ctr: 8 / 120, position: 6.2 },
  { keys: [APP_URL], clicks: 5, impressions: 61, ctr: 5 / 61, position: 9.4 },
];
const PAGE_QUERY_ROWS = [
  { keys: [HOME_URL, 'example cards'], clicks: 6, impressions: 90, ctr: 6 / 90, position: 1.3 },
  { keys: [HOME_URL, 'flashcard maker'], clicks: 2, impressions: 30, ctr: 2 / 30, position: 18.0 },
  { keys: [APP_URL, 'example cards app'], clicks: 5, impressions: 61, ctr: 5 / 61, position: 2.1 },
];
const METADATA = { firstIncompleteDate: '2026-10-11' };

function gscHandler({ sites = ['https://cards.example.com/', 'sc-domain:other.com'], saStatus = 200, saBody } = {}) {
  return (record) => {
    if (record.method === 'POST' && record.url === '/token') {
      return { status: 200, body: { access_token: OAUTH_TOKEN, expires_in: 3599, token_type: 'Bearer' } };
    }
    if (record.method === 'GET' && record.url === '/webmasters/v3/sites') {
      return { status: 200, body: { siteEntry: sites.map((siteUrl) => ({ siteUrl, permissionLevel: 'siteOwner' })) } };
    }
    if (record.method === 'POST' && record.url.endsWith('/searchAnalytics/query')) {
      if (saStatus !== 200) {
        return { status: saStatus, body: saBody ?? { error: { code: saStatus, message: 'User does not have sufficient permission' } } };
      }
      const dims = record.json?.dimensions ?? [];
      const rows = dims.length === 2 ? PAGE_QUERY_ROWS : PAGE_ROWS;
      return { status: 200, body: { rows, metadata: METADATA } };
    }
    return { status: 404, body: { error: { code: 404, message: `unexpected ${record.method} ${record.url}` } } };
  };
}

// ─── Harness ───

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-track-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function wsDir(home, site = SITE) {
  return path.join(home, 'seo-machine', site);
}

async function seed(home, { site = SITE, config, pages } = {}) {
  const ws = wsDir(home, site);
  await mkdir(ws, { recursive: true });
  if (config !== undefined) await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (pages !== undefined) await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  return ws;
}

async function seedCreds(home, site = SITE) {
  const dir = path.join(home, '.config', 'seo-machine');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${site}.json`),
    JSON.stringify({ client_id: 'cid.apps.googleusercontent.com', client_secret: 'csecret', refresh_token: '1//refresh' }),
  );
}

function adcOk() {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, args]);
    return { stdout: `${TOKEN}\n` };
  };
  return { exec, calls };
}

function adcFails() {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, args]);
    const err = new Error('spawn gcloud ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  return { exec, calls };
}

async function server(t, handler = gscHandler()) {
  const srv = await startMockServer(handler);
  t.after(() => srv.close());
  return srv;
}

function opts(home, srv, exec, extra = {}) {
  return {
    site: SITE,
    home,
    env: {},
    now: NOW,
    days: 28,
    fetch: globalThis.fetch,
    exec,
    apiBase: srv.base,
    tokenUrl: `${srv.base}/token`,
    ...extra,
  };
}

const RU_CONFIG = { ui_locale: 'ru', brand_terms: ['example cards'], gsc: { property: 'https://cards.example.com/' } };

function saRequests(srv) {
  return srv.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/searchAnalytics/query'));
}

function logEntries(text) {
  return text.split('\n').filter((l) => l.startsWith('- '));
}

function lineStartingWith(md, prefix) {
  const found = md.split('\n').filter((l) => l.startsWith(prefix));
  assert.equal(found.length, 1, `expected exactly one line starting with ${JSON.stringify(prefix)}`);
  return found[0];
}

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
    execFile(process.execPath, [TRACK_SCRIPT, ...args], { env, cwd: REPO, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

// ─── Acceptance criteria ───────────────────────────────────────────────

test('both Search Analytics requests use the 28-day window ending yesterday with dataState all, one by page and one by page+query', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: RU_CONFIG });
  const srv = await server(t);

  await runTrack(opts(home, srv, adcOk().exec));

  const sa = saRequests(srv);
  assert.equal(sa.length, 2);
  for (const req of sa) {
    assert.equal(req.json.startDate, '2026-09-15');
    assert.equal(req.json.endDate, '2026-10-12');
    assert.equal(req.json.dataState, 'all');
  }
  const dims = sa.map((r) => r.json.dimensions).sort((a, b) => a.length - b.length);
  assert.deepEqual(dims, [['page'], ['page', 'query']]);
});

test('ADC is tried first via gcloud and its token is the Bearer; result tier is adc', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: RU_CONFIG });
  await seedCreds(home); // present, but ADC wins
  const srv = await server(t);
  const { exec, calls } = adcOk();

  const result = await runTrack(opts(home, srv, exec));

  assert.equal(result.tier, 'adc');
  assert.equal(result.status, 'ok');
  assert.deepEqual(calls[0], ['gcloud', ['auth', 'application-default', 'print-access-token']]);
  assert.equal(srv.requests.filter((r) => r.url === '/token').length, 0);
  const sa = saRequests(srv);
  assert.equal(sa.length, 2);
  for (const req of sa) assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
});

test('when ADC fails and a refresh credential exists, the token endpoint is called and tier is oauth', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: RU_CONFIG });
  await seedCreds(home);
  const srv = await server(t);
  const { exec, calls } = adcFails();

  const result = await runTrack(opts(home, srv, exec));

  assert.equal(result.tier, 'oauth');
  assert.equal(result.status, 'ok');
  assert.deepEqual(calls[0], ['gcloud', ['auth', 'application-default', 'print-access-token']]);
  const tokenCalls = srv.requests.filter((r) => r.method === 'POST' && r.url === '/token');
  assert.equal(tokenCalls.length, 1);
  assert.match(tokenCalls[0].raw, /grant_type=refresh_token/);
  const sa = saRequests(srv);
  assert.equal(sa.length, 2);
  for (const req of sa) assert.equal(req.headers.authorization, `Bearer ${OAUTH_TOKEN}`);
});

test('gsc.property from config.json is used as-is and the sites list is never fetched', async (t) => {
  const home = await tempHome(t);
  await seed(home, {
    site: 'yachts.example.com',
    config: { ui_locale: 'en', brand_terms: ['example yachts'], gsc: { property: 'sc-domain:yachts.example.com', quota_project: 'seo-quota' } },
  });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec, { site: 'yachts.example.com' }));

  assert.equal(result.property, 'sc-domain:yachts.example.com');
  const sa = saRequests(srv);
  assert.equal(sa.length, 2);
  for (const req of sa) {
    assert.equal(req.url, '/webmasters/v3/sites/sc-domain%3Ayachts.example.com/searchAnalytics/query');
    assert.equal(req.headers['x-goog-user-project'], 'seo-quota');
  }
  assert.equal(srv.requests.filter((r) => r.method === 'GET' && r.url === '/webmasters/v3/sites').length, 0);
});

test('without gsc.property the sites list is searched sc-domain → https → http, and the pick is written back to config.json', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'ru', brand_terms: ['example cards'], gsc: { quota_project: 'seo-quota' } } });
  const srv = await server(t, gscHandler({ sites: ['http://cards.example.com/', 'https://cards.example.com/', 'sc-domain:other.com'] }));

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(srv.requests.filter((r) => r.method === 'GET' && r.url === '/webmasters/v3/sites').length, 1);
  assert.equal(result.property, 'https://cards.example.com/');
  for (const req of saRequests(srv)) {
    assert.equal(req.url, '/webmasters/v3/sites/https%3A%2F%2Fcards.example.com%2F/searchAnalytics/query');
  }
  const config = JSON.parse(await readFile(path.join(ws, 'config.json'), 'utf8'));
  assert.deepEqual(config, {
    ui_locale: 'ru',
    brand_terms: ['example cards'],
    gsc: { quota_project: 'seo-quota', property: 'https://cards.example.com/' },
  });
});

test('sc-domain:<host> outranks https://<host>/ when both are listed', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: { ui_locale: 'ru', brand_terms: [] } });
  const srv = await server(t, gscHandler({ sites: ['https://cards.example.com/', 'sc-domain:cards.example.com'] }));

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.property, 'sc-domain:cards.example.com');
  for (const req of saRequests(srv)) {
    assert.equal(req.url, '/webmasters/v3/sites/sc-domain%3Acards.example.com/searchAnalytics/query');
  }
});

test('the report Markdown lands at <workspace>/reports/2026-10-13-track.md with the GSC totals in it', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  const expectedPath = path.join(ws, 'reports', REPORT_NAME);
  assert.equal(result.reportPath, expectedPath);
  assert.equal(path.isAbsolute(result.reportPath), true);
  assert.equal(result.status, 'ok');
  assert.equal(result.totals.impressions, 181);
  assert.equal(result.totals.clicks, 13);
  const md = await readFile(expectedPath, 'utf8');
  assert.equal(md.split('\n')[0], '# cards.example.com · поиск за 15 сентября – 12 октября');
  assert.match(md, /показы 181 · клики 13/);
});

test('a second track the same day writes reports/<date>-track-2.md, leaves the first report as it was, and its log line names the new file', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  const failing = await server(t, gscHandler({ saStatus: 403 }));
  const first = await runTrack(opts(home, failing, adcOk().exec));
  const firstText = await readFile(first.reportPath, 'utf8');

  const working = await server(t);
  const second = await runTrack(opts(home, working, adcOk().exec));

  assert.equal(first.reportPath, path.join(ws, 'reports', REPORT_NAME));
  assert.equal(second.reportPath, path.join(ws, 'reports', '2026-10-13-track-2.md'));
  assert.equal(await readFile(first.reportPath, 'utf8'), firstText);
  assert.match(await readFile(second.reportPath, 'utf8'), /показы 181 · клики 13/);
  const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.match(entries.at(-1), /· track · отчёт reports\/2026-10-13-track-2\.md · /);
});

test('pages.json entries are the inventory; a surface page with no GSC row reads «рано судить — 0 из 30 показов»', async (t) => {
  const home = await tempHome(t);
  await seed(home, {
    config: RU_CONFIG,
    pages: [
      { url: HOME_URL, title: 'Example Cards — AI flashcards', source: 'existing', surface: true },
      { url: PRICING_URL, title: 'Pricing', source: 'existing', surface: true },
    ],
  });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));
  const md = await readFile(result.reportPath, 'utf8');

  const contentStart = md.indexOf('## Контент');
  assert.notEqual(contentStart, -1);
  const section = md.slice(contentStart).split('\n## ')[0];
  const pricingRow = lineStartingWith(section, `| [Pricing](${PRICING_URL}) |`);
  assert.equal(pricingRow, `| [Pricing](${PRICING_URL}) | 0 | 0 | — | — | рано судить — 0 из 30 показов |`);
  // Positive control: the inventory page that HAS a GSC row carries its numbers.
  const homeRow = lineStartingWith(section, `| [Example Cards — AI flashcards](${HOME_URL}) |`);
  assert.match(homeRow, /^\| \[Example Cards — AI flashcards\]\(https:\/\/cards\.example\.com\/\) \| 120 \| 8 \|.*\| достаточно данных \|$/);
});

test('exactly one Russian log line with stage track, report path, tier and totals', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  const srv = await server(t);

  await runTrack(opts(home, srv, adcOk().exec));

  const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.deepEqual(entries, [
    '- 2026-10-13 09:00 UTC · track · отчёт reports/2026-10-13-track.md · GSC adc · показы 181 · клики 13',
  ]);
});

test('the log line is English when ui_locale is en (and en is the default)', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { brand_terms: ['example cards'], gsc: { property: HOME_URL } } }); // no ui_locale → en
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.deepEqual(entries, [
    '- 2026-10-13 09:00 UTC · track · report reports/2026-10-13-track.md · GSC adc · impressions 181 · clicks 13',
  ]);
  const md = await readFile(result.reportPath, 'utf8');
  assert.equal(md.split('\n')[0], '# cards.example.com · search, September 15 – October 12');
});

test('no ADC and no credential file → no GSC requests, status not_connected, report still written, the need in the owner\'s words with no command', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'ru', brand_terms: ['example cards'] } });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcFails().exec));

  assert.equal(srv.requests.length, 0);
  assert.equal(result.status, 'not_connected');
  assert.equal(result.tier, 'none');
  assert.equal(result.totals.brandShare, null);
  assert.equal(result.reportPath, path.join(ws, 'reports', REPORT_NAME));
  const md = await readFile(result.reportPath, 'utf8');
  assert.match(md, /нет данных — не подключено/);
  assert.equal(lineStartingWith(md, NEED_RU), `${NEED_RU}открой сессию с агентом и скажи «подключи Search Console»`);
  const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.deepEqual(entries, [
    '- 2026-10-13 09:00 UTC · track · отчёт reports/2026-10-13-track.md · GSC нет данных — не подключено',
  ]);
});

test('CLI without --site exits 2 and prints usage to stderr', async (t) => {
  const home = await tempHome(t);
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;

  const { code, stderr, stdout } = await runCli([], env);

  assert.equal(code, 2);
  assert.match(stderr, /--site/);
  assert.match(stderr, /usage/i);
  assert.equal(stdout, '');
});

test('CLI with --site and no gcloud on PATH runs not_connected, exits 0, prints the report path then the report head', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: { ui_locale: 'ru', brand_terms: ['example cards'] } });
  const emptyBin = path.join(home, 'empty-bin');
  await mkdir(emptyBin);
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;

  const { code, stdout } = await runCli(['--site', SITE], env);

  assert.equal(code, 0);
  const out = stdout.split('\n');
  const reportPath = out[0];
  assert.equal(path.isAbsolute(reportPath), true);
  assert.equal(path.dirname(reportPath), path.join(wsDir(home), 'reports'));
  assert.match(path.basename(reportPath), /^\d{4}-\d{2}-\d{2}-track\.md$/);
  assert.equal(await exists(reportPath), true);
  const md = await readFile(reportPath, 'utf8');
  assert.deepEqual(out.slice(1, 5), md.split('\n').slice(0, 4));
  assert.match(out[1], /^# cards\.example\.com · поиск за \S.*$/);
});

// ─── Edge cases ────────────────────────────────────────────────────────

test('a same-day rerun writes a second numbered report, keeps the first one, and appends a second log line naming it', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  const srv = await server(t);

  const first = await runTrack(opts(home, srv, adcOk().exec));
  await writeFile(first.reportPath, 'FIRST RUN SENTINEL\n');
  const second = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(second.reportPath, path.join(ws, 'reports', '2026-10-13-track-2.md'));
  assert.deepEqual((await readdir(path.join(ws, 'reports'))).sort(), [REPORT_NAME, '2026-10-13-track-2.md'].sort());
  assert.equal(await readFile(first.reportPath, 'utf8'), 'FIRST RUN SENTINEL\n');
  const md = await readFile(second.reportPath, 'utf8');
  assert.equal(md.split('\n')[0], '# cards.example.com · поиск за 15 сентября – 12 октября');
  const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.equal(entries.length, 2);
  assert.equal(entries[1], entries[0].replace('2026-10-13-track.md', '2026-10-13-track-2.md'));
});

test('without pages.json the run succeeds and «## Контент» has a header but no data rows', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: RU_CONFIG });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'ok');
  const lines = (await readFile(result.reportPath, 'utf8')).split('\n');
  const i = lines.indexOf('## Контент');
  assert.notEqual(i, -1);
  assert.deepEqual(lines.slice(i, i + 5), [
    '## Контент',
    '',
    '| Страница | Показы | Клики | CTR | Позиция | Состояние |',
    '| --- | --- | --- | --- | --- | --- |',
    '',
  ]);
});

test('no matching property → status error, no Search Analytics call, nothing written to config, report names the missing property', async (t) => {
  const home = await tempHome(t);
  const config = { ui_locale: 'ru', brand_terms: ['example cards'] };
  const ws = await seed(home, { config });
  const srv = await server(t, gscHandler({ sites: ['sc-domain:other.com', 'https://cards.example.com.evil.com/'] }));

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'error');
  assert.equal(saRequests(srv).length, 0);
  assert.deepEqual(JSON.parse(await readFile(path.join(ws, 'config.json'), 'utf8')), config);
  const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
  assert.match(lineStartingWith(md, NEED_RU), /в Search Console нет ресурса для cards\.example\.com/);
});

test('the English report says «no Search Console property for cards.example.com»', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'en', brand_terms: [] } });
  const srv = await server(t, gscHandler({ sites: [] }));

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'error');
  const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
  assert.match(lineStartingWith(md, NEED_EN), /no Search Console property for cards\.example\.com/);
});

// ─── Error cases ───────────────────────────────────────────────────────

test('a permission 403 → status error, report written without data, «ошибка — GSC_NO_ACCESS» naming the property, token leaked nowhere', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  const srv = await server(t, gscHandler({ saStatus: 403 }));

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'error');
  assert.ok(saRequests(srv).length >= 1);
  const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
  assert.equal(lineStartingWith(md, NEED_RU).startsWith(`${NEED_RU}у вошедшего аккаунта нет доступа к https://cards.example.com/`), true);
  assert.match(md, /нет данных — не подключено/); // gsc: null
  assert.equal(md.includes('показы 181'), false);
  const log = await readFile(path.join(ws, 'log.md'), 'utf8');
  const entries = logEntries(log);
  assert.equal(entries.length, 1);
  assert.match(entries[0], /^- 2026-10-13 09:00 UTC · track · .*ошибка — GSC_NO_ACCESS/);
  assert.equal(md.includes(TOKEN), false);
  assert.equal(log.includes(TOKEN), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test('the English report line starts with «error — GSC_NO_ACCESS» and names the property', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'en', brand_terms: [], gsc: { property: HOME_URL } } });
  const srv = await server(t, gscHandler({ saStatus: 403 }));

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'error');
  const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
  assert.equal(lineStartingWith(md, NEED_EN).startsWith(`${NEED_EN}the signed-in account has no access to ${HOME_URL}`), true);
});

test('a quota-project 403 names the config.json fix, not a re-authorisation, in both languages; a no-access 403 with Google\'s full body names the property', async (t) => {
  const cases = [
    ['ru', QUOTA_PROJECT_403, NEED_RU, 'Google не принимает нынешний вход в Search Console без своего проекта Google Cloud. Проще всего войти заново через окно Google: открой сессию с агентом и скажи «подключи Search Console». Если хочешь оставить нынешний вход, агент запишет проект Google Cloud, где включён Search Console API'],
    ['en', QUOTA_PROJECT_403, NEED_EN, 'Google refuses the current Search Console sign-in without a Google Cloud project of your own. The simplest fix is to sign in again through the Google window: open a session with the agent and say "connect Search Console". To keep the current sign-in, the agent records a Google Cloud project that has the Search Console API on'],
    ['en', NO_ACCESS_403, NEED_EN, `the signed-in account has no access to ${HOME_URL}; add it in Search Console → Settings → Users and permissions, or sign in with an account that has access`],
  ];
  for (const [ui_locale, saBody, need, line] of cases) {
    const home = await tempHome(t);
    const ws = await seed(home, { config: { ui_locale, brand_terms: [], gsc: { property: HOME_URL } } });
    const srv = await server(t, gscHandler({ saStatus: 403, saBody }));

    const result = await runTrack(opts(home, srv, adcOk().exec));

    assert.equal(result.status, 'error', line);
    const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
    assert.equal(lineStartingWith(md, need), `${need}${line}`);
    assert.equal(/gsc-auth/.test(lineStartingWith(md, need)), false, 'no re-authorisation for a 403');
  }
});

test('a Search Console error makes the head say «ошибка» with the code, never «не подключено»; a missing property too; with no credentials it still reads not connected', async (t) => {
  const happened = (md, prefix) => md.split('\n').find((l) => l.startsWith(prefix));
  const cases = [
    ['ru', gscHandler({ saStatus: 403 }), { gsc: { property: HOME_URL } }, '**Что произошло:** ошибка — Search Console: GSC_NO_ACCESS'],
    ['en', gscHandler({ saStatus: 403, saBody: QUOTA_PROJECT_403 }), { gsc: { property: HOME_URL } }, '**What happened:** error — Search Console: GSC_QUOTA_PROJECT'],
    ['en', gscHandler({ sites: ['sc-domain:other.com'] }), {}, '**What happened:** error — Search Console: no Search Console property for cards.example.com'],
  ];
  for (const [ui_locale, handler, extra, line] of cases) {
    const home = await tempHome(t);
    const ws = await seed(home, { config: { ui_locale, brand_terms: [], ...extra } });
    const srv = await server(t, handler);
    const result = await runTrack(opts(home, srv, adcOk().exec));
    assert.equal(result.status, 'error', line);
    const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
    assert.equal(happened(md, line.slice(0, line.indexOf(':**') + 3)), line);
  }
});

test('no config.json → rejects with TRACK_NO_CONFIG naming the path; no report, no log', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, {}); // workspace dir exists, config does not
  const srv = await server(t);
  const expected = path.join(ws, 'config.json');

  await assert.rejects(
    async () => runTrack(opts(home, srv, adcOk().exec)),
    (err) => {
      assert.equal(err.code, 'TRACK_NO_CONFIG');
      assert.equal(err.message.includes(expected), true, `message should name ${expected}: ${err.message}`);
      return true;
    },
  );
  assert.equal(await exists(path.join(ws, 'reports')), false);
  assert.equal(await exists(path.join(ws, 'log.md')), false);
  assert.equal(srv.requests.length, 0);
});

// ─── Conversions import ───
// CSV exports are dropped into <ws>/imports/. The window is 2026-09-15..2026-10-12
// (NOW = 2026-10-13, 28 days). Assertions read the written report and log.md.

const MiB = 1024 * 1024;

async function seedImports(ws, files) {
  const dir = path.join(ws, 'imports');
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

// Lines of the `## heading` section up to the next heading.
function mdSection(md, heading) {
  const all = md.split('\n');
  const start = all.indexOf(heading);
  assert.notEqual(start, -1, `missing section ${JSON.stringify(heading)}`);
  const rest = all.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2} /.test(l));
  return end === -1 ? rest : rest.slice(0, end);
}

// Conversions table rows keyed by ref: { 'seo-a': ['4', '1'], ... } (CTA clicks, signups).
function conversionTable(md) {
  const table = mdSection(md, '## Конверсии').filter((l) => l.startsWith('|'));
  assert.ok(table.length >= 2, 'expected a conversions table');
  const rows = table.slice(2).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  return Object.fromEntries(rows.map(([ref, cta, signups]) => [ref, [cta, signups]]));
}

function conversionNotes(md) {
  return mdSection(md, '## Конверсии').filter((l) => l.trim() !== '' && !l.startsWith('|'));
}

const LOG_PREFIX_RU = '- 2026-10-13 09:00 UTC · track · отчёт reports/2026-10-13-track.md · GSC adc · показы 181 · клики 13';
const LOG_PREFIX_EN = '- 2026-10-13 09:00 UTC · track · report reports/2026-10-13-track.md · GSC adc · impressions 181 · clicks 13';

test('top-level imports/*.csv with a ref column are read in name order and merged by ref (null + number = number, null + null = null)', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  await seedImports(ws, {
    // aggregate, semicolon, undated: CTA clicks only
    'a-clicks.csv': 'ref;cta_clicks\r\nseo-a;4\r\nseo-c;2\r\n',
    // event shape, dated, carries emails that must never reach the report or the log
    'b-signups.csv':
      'utm_source,created_at,email\nseo-a,2026-10-01T10:00:00Z,ann@example.com\nseo-b,2026-10-02,bob@example.com\nseo-a,2026-08-01,old@example.com\n',
    // aggregate, undated: more CTA clicks for seo-c (signups null + null)
    'c-more-clicks.csv': 'ref,clicks\nseo-c,1\n',
    // no ref column → ignored
    'pages.csv': 'url,signups\n/pricing,9\n',
  });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'ok');
  const md = await readFile(result.reportPath, 'utf8');
  assert.deepEqual(conversionTable(md), {
    'seo-a': ['4', '1'],
    'seo-b': ['нет данных', '1'],
    'seo-c': ['3', 'нет данных'],
  });
  const notes = conversionNotes(md);
  assert.ok(notes[0].startsWith('источник: imports/'), notes.join('\n'));
  const text = notes.join('\n');
  const ia = text.indexOf('a-clicks.csv');
  const ib = text.indexOf('b-signups.csv');
  const ic = text.indexOf('c-more-clicks.csv');
  assert.ok(ia !== -1 && ia < ib && ib < ic, `files in name order: ${text}`);
  assert.equal(text.includes('pages.csv'), false, 'a file without a ref column is not a source');
  assert.ok(text.includes('в файле нет дат — посчитано за всё время'), text);
  assert.equal(text.includes('пропущено строк'), false);

  const log = await readFile(path.join(ws, 'log.md'), 'utf8');
  assert.deepEqual(logEntries(log), [`${LOG_PREFIX_RU} · регистрации 2`]);
  assert.equal(md.includes('@example.com'), false);
  assert.equal(log.includes('@example.com'), false);
});

test('skipped rows across files are summed into «пропущено строк»; all-dated files add no undated note', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  await seedImports(ws, {
    'one.csv': 'ref,signups,date\nseo-a,2,2026-10-01\nseo-a,x,2026-10-02\n',
    'two.csv': 'ref,date\nseo-a,2026-10-03\nseo-b,someday\nseo-b,2026-10-04\n',
  });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  const md = await readFile(result.reportPath, 'utf8');
  assert.deepEqual(conversionTable(md), { 'seo-a': ['нет данных', '3'], 'seo-b': ['нет данных', '1'] });
  const text = conversionNotes(md).join('\n');
  assert.ok(text.includes('пропущено строк: 2'), text);
  assert.equal(text.includes('нет дат'), false, text);
});

test('the log line ends with «· регистрации N» (summed signups) when conversions were read', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  await seedImports(ws, { 'signups.csv': 'ref,signups\nseo-a,3\nseo-b,4\ndirect,50\n' });
  const srv = await server(t);

  await runTrack(opts(home, srv, adcOk().exec));

  const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.deepEqual(entries, [`${LOG_PREFIX_RU} · регистрации 7`]);
});

test('English log ends with «· signups no data» when every signups value is null', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { brand_terms: ['example cards'], gsc: { property: HOME_URL } } }); // en
  await seedImports(ws, { 'clicks.csv': 'ref,cta_clicks\nseo-a,5\n' });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.deepEqual(entries, [`${LOG_PREFIX_EN} · signups no data`]);
  const md = await readFile(result.reportPath, 'utf8');
  assert.ok(md.split('\n').includes('## Conversions'), 'English conversions section');
});

// ─── Edge cases ───

test('imports/ with no top-level .csv behaves like today; a top-level csv added later is read (positive control)', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  await seedImports(ws, {
    'notes.txt': 'ref\nseo-a\n',
    'archive/old.csv': 'ref\nseo-a\nseo-a\n', // nested → not read
  });
  const srv = await server(t);

  const first = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(first.status, 'ok');
  const md = await readFile(first.reportPath, 'utf8');
  assert.ok(md.split('\n').includes('**Конверсии:** нет данных — не подключено'), 'conversions stay null');
  assert.equal(md.includes('## Конверсии'), false);
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [LOG_PREFIX_RU]);

  // Positive control: the same workspace with a top-level csv is read.
  await writeFile(path.join(ws, 'imports', 'top.csv'), 'ref\nseo-a\n');
  const second = await runTrack(opts(home, srv, adcOk().exec));
  const md2 = await readFile(second.reportPath, 'utf8');
  assert.deepEqual(conversionTable(md2), { 'seo-a': ['нет данных', '1'] });
  assert.equal(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'))[1], `${LOG_PREFIX_RU.replace('-track.md', '-track-2.md')} · регистрации 1`);
});

test('a conversion file with a header and no rows → «## Конверсии» with the no-signups sentence and its source', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  await seedImports(ws, { 'empty.csv': 'ref,signups,date\n' });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  const md = await readFile(result.reportPath, 'utf8');
  const sectionLines = mdSection(md, '## Конверсии');
  assert.equal(sectionLines.some((l) => l.startsWith('|')), false, 'no table');
  const notes = conversionNotes(md);
  assert.equal(notes[0], 'за период нет регистраций с ref seo-…');
  assert.ok(notes[1].startsWith('источник: imports/empty.csv'), notes.join('\n'));
});

// ─── Error cases ───

test('a malformed csv and a file over 20 MiB are left out with need lines; the run still writes the report and GSC status stands', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG });
  await seedImports(ws, {
    'bad.csv': 'ref\n"seo-x\nseo-x\n',
    'good.csv': 'ref\nseo-a\n',
    'huge.csv': 'ref\n' + 'seo-z\n'.repeat(Math.ceil((21 * MiB) / 6)),
  });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'ok');
  const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
  assert.equal(
    lineStartingWith(md, NEED_RU),
    `${NEED_RU}ошибка — CSV_UNTERMINATED_QUOTE (imports/bad.csv); ошибка — IMPORT_TOO_LARGE (imports/huge.csv)`,
  );
  assert.deepEqual(conversionTable(md), { 'seo-a': ['нет данных', '1'] });
  const text = conversionNotes(md).join('\n');
  assert.ok(text.includes('good.csv'), text);
  assert.equal(text.includes('bad.csv'), false, text);
  assert.equal(text.includes('huge.csv'), false, text);
  assert.equal(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')).length, 1);
});

test('English need line «error — CSV_UNTERMINATED_QUOTE (imports/bad.csv)»', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'en', brand_terms: [], gsc: { property: HOME_URL } } });
  await seedImports(ws, { 'bad.csv': 'ref,signups\nseo-a,"3\n' });
  const srv = await server(t);

  const result = await runTrack(opts(home, srv, adcOk().exec));

  assert.equal(result.status, 'ok');
  const md = await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8');
  assert.equal(lineStartingWith(md, NEED_EN), `${NEED_EN}error — CSV_UNTERMINATED_QUOTE (imports/bad.csv)`);
});

// ─── audit.json: audit states in the content table ───
// The audit run leaves `audit.json` in the workspace ({ pages: { <url>: { date,
// blocked, error } } }); track reads it and hands it to the report. A file that
// does not parse, or has no `pages` object, is ignored and the report is as today.

const BLOG_URL = 'https://cards.example.com/blog/guide';
const AUDIT_PAGES = [
  { url: HOME_URL, title: 'Example Cards — AI flashcards', source: 'existing', surface: true },
  { url: PRICING_URL, title: 'Pricing', source: 'existing', surface: true },
  { url: BLOG_URL, title: 'Guide', source: 'machine', surface: false },
];
const AUDIT_JSON = {
  pages: {
    [PRICING_URL]: { date: '2026-10-12', blocked: ['robots_noindex'], error: null },
    [BLOG_URL]: { date: '2026-10-11', blocked: ['robots_noindex', 'canonical'], error: null },
    [HOME_URL]: { date: '2026-10-12', blocked: [], error: null },
  },
};
const PRICING_EARLY = `| [Pricing](${PRICING_URL}) | 0 | 0 | — | — | рано судить — 0 из 30 показов |`;

async function trackWithAuditFile(t, auditText) {
  const home = await tempHome(t);
  const ws = await seed(home, { config: RU_CONFIG, pages: AUDIT_PAGES });
  if (auditText !== undefined) await writeFile(path.join(ws, 'audit.json'), auditText);
  const srv = await server(t);
  const result = await runTrack(opts(home, srv, adcOk().exec));
  return { result, section: mdSection(await readFile(result.reportPath, 'utf8'), '## Контент') };
}

test('audit.json in the workspace turns audited noindex pages into «закрыта от индексации (аудит <date>)» and adds the note', async (t) => {
  const { result, section } = await trackWithAuditFile(t, JSON.stringify(AUDIT_JSON, null, 2));

  assert.equal(result.status, 'ok');
  const text = section.join('\n');
  assert.equal(lineStartingWith(text, `| [Pricing](${PRICING_URL}) |`),
    `| [Pricing](${PRICING_URL}) | 0 | 0 | — | — | закрыта от индексации (аудит 2026-10-12) |`);
  assert.equal(lineStartingWith(text, `| [Guide](${BLOG_URL}) |`),
    `| [Guide](${BLOG_URL}) | 0 | 0 | — | — | закрыта от индексации (аудит 2026-10-11) |`);
  assert.match(lineStartingWith(text, `| [Example Cards — AI flashcards](${HOME_URL}) |`), /\| достаточно данных \|$/);
  assert.deepEqual(section.slice(-3), ['', 'аудит: 2 из 3 проверенных страниц контента закрыты от индексации', '']);
});

test('without audit.json, or with one that does not parse or has no pages object, states are as today and the report is written', async (t) => {
  for (const [auditText, why] of [
    [undefined, 'no audit.json'],
    ['{ not json', 'invalid JSON'],
    [JSON.stringify({ checked: AUDIT_JSON.pages }), 'no pages object'],
    [JSON.stringify({ pages: null }), 'pages is null'],
  ]) {
    const { result, section } = await trackWithAuditFile(t, auditText);
    assert.equal(result.status, 'ok', why);
    assert.equal(lineStartingWith(section.join('\n'), `| [Pricing](${PRICING_URL}) |`), PRICING_EARLY, why);
    assert.equal(section.some((l) => l.startsWith('аудит:')), false, `${why}: no note`);
  }
  // Positive control: the same run with a valid file changes the state.
  const { section } = await trackWithAuditFile(t, JSON.stringify(AUDIT_JSON));
  assert.notEqual(lineStartingWith(section.join('\n'), `| [Pricing](${PRICING_URL}) |`), PRICING_EARLY);
});

test('a page whose audit.json entry has an error and no blocking codes reads «не загрузилась при аудите (<error>) <date>»', async (t) => {
  const audit = {
    pages: {
      [PRICING_URL]: { date: '2026-10-12', blocked: [], error: 'IO' },
      // Blocking codes win over an error: today's text stays.
      [BLOG_URL]: { date: '2026-10-11', blocked: ['robots_noindex'], error: 'IO' },
    },
  };
  const { section } = await trackWithAuditFile(t, JSON.stringify(audit));
  const text = section.join('\n');

  assert.equal(lineStartingWith(text, `| [Pricing](${PRICING_URL}) |`),
    `| [Pricing](${PRICING_URL}) | 0 | 0 | — | — | не загрузилась при аудите (IO) 2026-10-12 |`);
  assert.equal(lineStartingWith(text, `| [Guide](${BLOG_URL}) |`),
    `| [Guide](${BLOG_URL}) | 0 | 0 | — | — | закрыта от индексации (аудит 2026-10-11) |`);
});

// ─── Search Console snapshot ───
// When Search Console answered (status ok), track also saves the raw rows as
// data/track-<window end>.json for improve: { window: { start, end },
// first_incomplete_date, property, pages: [{ url, impressions, clicks, ctr,
// position }], page_queries: [{ url, query, impressions, clicks, ctr, position }] }.
// Rows keep the order and the numbers Search Console sent; only `page` is named
// `url`. The window here is 2026-09-15..2026-10-12 (NOW = 2026-10-13, 28 days).

describe('Search Console snapshot', () => {
  const SNAPSHOT_NAME = 'track-2026-10-12.json';
  const EXPECTED_SNAPSHOT = {
    window: { start: '2026-09-15', end: '2026-10-12' },
    first_incomplete_date: '2026-10-11',
    property: 'https://cards.example.com/',
    pages: [
      { url: HOME_URL, impressions: 120, clicks: 8, ctr: 8 / 120, position: 6.2 },
      { url: APP_URL, impressions: 61, clicks: 5, ctr: 5 / 61, position: 9.4 },
    ],
    page_queries: [
      { url: HOME_URL, query: 'example cards', impressions: 90, clicks: 6, ctr: 6 / 90, position: 1.3 },
      { url: HOME_URL, query: 'flashcard maker', impressions: 30, clicks: 2, ctr: 2 / 30, position: 18.0 },
      { url: APP_URL, query: 'example cards app', impressions: 61, clicks: 5, ctr: 5 / 61, position: 2.1 },
    ],
  };

  async function readSnapshot(ws, name = SNAPSHOT_NAME) {
    return JSON.parse(await readFile(path.join(ws, 'data', name), 'utf8'));
  }

  test('a connected run saves data/track-<window end>.json and nothing else in data/', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const srv = await server(t);

    const result = await runTrack(opts(home, srv, adcOk().exec));

    assert.equal(result.status, 'ok');
    // No temp file is left next to it.
    assert.deepEqual(await readdir(path.join(ws, 'data')), [SNAPSHOT_NAME]);
  });

  test('the snapshot holds the window, first incomplete date, property and every row as Search Console sent it', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const srv = await server(t);

    await runTrack(opts(home, srv, adcOk().exec));

    assert.deepEqual(await readSnapshot(ws), EXPECTED_SNAPSHOT);
  });

  test('the snapshot records the property picked from the sites list', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: { ui_locale: 'en', brand_terms: [] } });
    const srv = await server(t, gscHandler({ sites: ['sc-domain:cards.example.com'] }));

    await runTrack(opts(home, srv, adcOk().exec));

    const snapshot = await readSnapshot(ws);
    assert.equal(snapshot.property, 'sc-domain:cards.example.com');
    assert.deepEqual(snapshot.pages, EXPECTED_SNAPSHOT.pages);
  });

  test('a re-run for the same window end replaces the snapshot instead of merging into it', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const dataDir = path.join(ws, 'data');
    await mkdir(dataDir, { recursive: true });
    // A stale snapshot for the same window end, with a key and a row the new run does not send.
    await writeFile(
      path.join(dataDir, SNAPSHOT_NAME),
      JSON.stringify({ ...EXPECTED_SNAPSHOT, stale: true, pages: [{ url: PRICING_URL, impressions: 999, clicks: 9, ctr: 0.009, position: 3 }] }),
    );
    let pageRows = PAGE_ROWS;
    const base = gscHandler();
    const srv = await server(t, (record) => {
      if (record.method === 'POST' && record.url.endsWith('/searchAnalytics/query')) {
        const dims = record.json?.dimensions ?? [];
        return { status: 200, body: { rows: dims.length === 2 ? PAGE_QUERY_ROWS : pageRows, metadata: METADATA } };
      }
      return base(record);
    });

    await runTrack(opts(home, srv, adcOk().exec));
    assert.deepEqual(await readSnapshot(ws), EXPECTED_SNAPSHOT);

    pageRows = [PAGE_ROWS[1]];
    await runTrack(opts(home, srv, adcOk().exec));

    assert.deepEqual(await readSnapshot(ws), { ...EXPECTED_SNAPSHOT, pages: [EXPECTED_SNAPSHOT.pages[1]] });
    assert.deepEqual(await readdir(dataDir), [SNAPSHOT_NAME]);
  });

  test('when Search Console is not connected no snapshot is written and existing ones stay as they were', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const dataDir = path.join(ws, 'data');
    await mkdir(dataDir, { recursive: true });
    const sameEnd = 'SAME WINDOW END SENTINEL\n';
    const older = JSON.stringify({ window: { start: '2026-08-18', end: '2026-09-14' }, pages: [], page_queries: [] });
    await writeFile(path.join(dataDir, SNAPSHOT_NAME), sameEnd);
    await writeFile(path.join(dataDir, 'track-2026-09-14.json'), older);
    const srv = await server(t);

    const result = await runTrack(opts(home, srv, adcFails().exec));

    assert.equal(result.status, 'not_connected');
    assert.deepEqual((await readdir(dataDir)).sort(), ['track-2026-09-14.json', SNAPSHOT_NAME]);
    assert.equal(await readFile(path.join(dataDir, SNAPSHOT_NAME), 'utf8'), sameEnd);
    assert.equal(await readFile(path.join(dataDir, 'track-2026-09-14.json'), 'utf8'), older);

    // Positive control: the same workspace, connected, replaces the same-end file.
    await runTrack(opts(home, srv, adcOk().exec));
    assert.deepEqual(await readSnapshot(ws), EXPECTED_SNAPSHOT);
    assert.equal(await readFile(path.join(dataDir, 'track-2026-09-14.json'), 'utf8'), older);
  });

  test('a fresh workspace that is not connected gets no data/ snapshot at all', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const srv = await server(t);

    await runTrack(opts(home, srv, adcFails().exec));
    assert.equal(await exists(path.join(ws, 'data', SNAPSHOT_NAME)), false);

    // Positive control: connected, the same workspace gets one.
    await runTrack(opts(home, srv, adcOk().exec));
    assert.equal(await exists(path.join(ws, 'data', SNAPSHOT_NAME)), true);
  });

  test('a Search Console error writes no snapshot and leaves an existing one as it was', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const dataDir = path.join(ws, 'data');
    await mkdir(dataDir, { recursive: true });
    const sentinel = 'EXISTING SNAPSHOT SENTINEL\n';
    await writeFile(path.join(dataDir, SNAPSHOT_NAME), sentinel);
    const failing = await server(t, gscHandler({ saStatus: 403 }));

    const result = await runTrack(opts(home, failing, adcOk().exec));

    assert.equal(result.status, 'error');
    assert.deepEqual(await readdir(dataDir), [SNAPSHOT_NAME]);
    assert.equal(await readFile(path.join(dataDir, SNAPSHOT_NAME), 'utf8'), sentinel);

    // Positive control: a working Search Console replaces it.
    const working = await server(t);
    await runTrack(opts(home, working, adcOk().exec));
    assert.deepEqual(await readSnapshot(ws), EXPECTED_SNAPSHOT);
  });

  test('a run with --days other than 28 writes its report and log line but no snapshot, and leaves the 28-day one byte-identical', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const dataDir = path.join(ws, 'data');
    await mkdir(dataDir, { recursive: true });
    // What an earlier 28-day run saved for the same window end (its rows differ from today's).
    const saved = JSON.stringify(
      { ...EXPECTED_SNAPSHOT, pages: [{ url: PRICING_URL, impressions: 999, clicks: 9, ctr: 0.009, position: 3 }] },
      null,
      2,
    ) + '\n';
    await writeFile(path.join(dataDir, SNAPSHOT_NAME), saved);
    const srv = await server(t);

    for (const [days, startDate, logCount, reportName] of [
      [7, '2026-10-06', 1, REPORT_NAME],
      [90, '2026-07-15', 2, '2026-10-13-track-2.md'],
    ]) {
      const result = await runTrack(opts(home, srv, adcOk().exec, { days }));

      assert.equal(result.status, 'ok', `--days ${days}`);
      assert.deepEqual(saRequests(srv).slice(-2).map((r) => [r.json.startDate, r.json.endDate]), [
        [startDate, '2026-10-12'],
        [startDate, '2026-10-12'],
      ]);
      assert.equal(result.reportPath, path.join(ws, 'reports', reportName), `--days ${days}: report written`);
      assert.equal(await exists(result.reportPath), true, `--days ${days}: report written`);
      const entries = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
      assert.equal(entries.length, logCount, `--days ${days}: one log line per run`);
      assert.ok(entries.at(-1).startsWith(LOG_PREFIX_RU.replace(REPORT_NAME, reportName)), entries.at(-1));
      assert.deepEqual(await readdir(dataDir), [SNAPSHOT_NAME], `--days ${days}: no new file in data/`);
      assert.equal(await readFile(path.join(dataDir, SNAPSHOT_NAME), 'utf8'), saved, `--days ${days}: snapshot untouched`);
    }

    // Positive control: the default 28-day run replaces it.
    await runTrack(opts(home, srv, adcOk().exec, { days: 28 }));
    assert.deepEqual(await readSnapshot(ws), EXPECTED_SNAPSHOT);
  });

  test('a --days 7 run on a fresh workspace creates no snapshot; a 28-day run then does', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: RU_CONFIG });
    const srv = await server(t);

    const result = await runTrack(opts(home, srv, adcOk().exec, { days: 7 }));

    assert.equal(result.status, 'ok');
    assert.equal(await exists(path.join(ws, 'data', SNAPSHOT_NAME)), false);

    await runTrack(opts(home, srv, adcOk().exec, { days: 28 }));
    assert.equal(await exists(path.join(ws, 'data', SNAPSHOT_NAME)), true);
  });

  test('a missing property (status error) writes no snapshot', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { config: { ui_locale: 'ru', brand_terms: [] } });
    const srv = await server(t, gscHandler({ sites: ['sc-domain:other.com'] }));

    const result = await runTrack(opts(home, srv, adcOk().exec));

    assert.equal(result.status, 'error');
    assert.equal(await exists(path.join(ws, 'data', SNAPSHOT_NAME)), false);

    // Positive control: with the property listed, the snapshot appears.
    const listed = await server(t, gscHandler({ sites: ['https://cards.example.com/'] }));
    await runTrack(opts(home, listed, adcOk().exec));
    assert.equal((await readSnapshot(ws)).property, 'https://cards.example.com/');
  });
});

test('with "gsc": "later" track tries no credentials and reads Search Console as not connected', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: { ui_locale: 'ru', brand_terms: ['example cards'], gsc: 'later' } });
  await seedCreds(home);
  const srv = await server(t);
  const { exec, calls } = adcOk();
  const result = await runTrack(opts(home, srv, exec));
  assert.equal(result.status, 'not_connected');
  assert.deepEqual(calls, []);
  assert.deepEqual(srv.requests, []);
});
