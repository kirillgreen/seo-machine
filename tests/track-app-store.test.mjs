// Track run — App Store installs per page through App Store Connect (scripts/lib/installs.mjs
// and its use in scripts/track.mjs). Search Console answers from a local node:http mock
// server (gcloud ADC faked); App Store Connect and its segment host are a fake fetch on
// https://asc.invalid and https://segments.invalid, which hands only the mock server's
// 127.0.0.1 URLs to the real fetch and throws on anything else. The API key is generated
// here and written to a temp file; no real key is read. Fixed clock: the window is
// 2026-11-02..2026-11-29.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runTrack, runSetupAppStore } from '../scripts/track.mjs';
import { pickInstances } from '../scripts/lib/installs.mjs';
import { campaignToken } from '../scripts/lib/campaign.mjs';
import { startMockServer } from './helpers/mock-server.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRACK_SCRIPT = path.join(REPO, 'scripts', 'track.mjs');
const SITE = 'books.invalid';
const ORIGIN = 'https://books.invalid';
const NOW = new Date('2026-11-30T09:00:00Z');
const ASC = 'https://asc.invalid';
const SEG = 'https://segments.invalid';
const APP_ID = '1234567890';
const CONVERSIONS = { type: 'app_store', app_id: APP_ID, provider_token: '123456789', campaign_prefix: 'seo-' };
const LONG_ID = 'how-to-read-epub-books-on-an-old-kindle-without-wifi';

const EPUB_URL = `${ORIGIN}/blog/epub-on-iphone/`;
const LONG_URL = `${ORIGIN}/blog/${LONG_ID}/`;
const QUIET_URL = `${ORIGIN}/blog/fb2-reader/`;
const LEGACY_URL = `${ORIGIN}/blog/mobi-to-epub/`;
const HOME_URL = `${ORIGIN}/`;
const PAGES = [
  // Its row recorded a campaign other than the token of its id (an older prefix): the recorded one counts.
  { url: EPUB_URL, page_id: 'epub-on-iphone', campaign: 'seo-epub-iphone', title: 'EPUB on iPhone', source: 'machine', surface: true },
  // No campaign recorded: the token of the page id (the short form) maps it.
  { url: LONG_URL, page_id: LONG_ID, title: 'Old Kindle', source: 'machine', surface: true },
  { url: QUIET_URL, page_id: 'fb2-reader', campaign: 'seo-fb2-reader', title: 'FB2 reader', source: 'machine', surface: true },
  // A machine page from before conversions: no campaign recorded, and no count under its token.
  { url: LEGACY_URL, page_id: 'mobi-to-epub', title: 'MOBI to EPUB', source: 'machine', surface: true },
  // Not a machine page: no campaign, a dash.
  { url: HOME_URL, title: 'Example Books', source: 'existing', surface: true },
];

// ─── Report fixtures ───

const HEADER = 'Date\tApp Apple Identifier\tApp Name\tDownload Type\tSource Type\tCampaign\tTerritory\tCounts';
const row = (date, type, campaign, n, app = APP_ID) => [date, app, 'Example Books', type, campaign ? 'Web referrer' : 'App Store search', campaign, 'US', n].join('\t');
const tsv = (...rows) => [HEADER, ...rows.flat()].join('\n') + '\n';
const plusDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// A redownload row on each of `n` days from `start`: Apple writes a row for every day an
// instance covers, and none of these is a first-time download.
const fill = (start, n) => Array.from({ length: n }, (_, i) => row(plusDays(start, i), 'Redownload', '', 1));

const LONG_CT = campaignToken(LONG_ID, 'seo-');
const week = (id, processingDate) => ({ type: 'analyticsReportInstances', id, attributes: { granularity: 'WEEKLY', processingDate } });
const day = (id, processingDate) => ({ type: 'analyticsReportInstances', id, attributes: { granularity: 'DAILY', processingDate } });

// Weeks from 11-02, 11-09 and 11-16 cover 11-02..11-22; days 11-23..11-29 fill the rest.
// w-1026 starts before the window, d-1110 is a day a week already covers, d-1101 is outside.
const WEEKLY = [week('w-1026', '2026-10-26'), week('w-1102', '2026-11-02'), week('w-1109', '2026-11-09'), week('w-1116', '2026-11-16')];
const DAILY = [day('d-1101', '2026-11-01'), day('d-1110', '2026-11-10'), ...['23', '24', '25', '26', '27', '28', '29'].map((d) => day(`d-11${d}`, `2026-11-${d}`))];
const SEGMENTS = {
  'w-1026': [tsv(row('2026-10-26', 'First-time download', 'seo-epub-iphone', 1000), fill('2026-10-26', 7))],
  'w-1102': [tsv(row('2026-11-02', 'First-time download', 'seo-epub-iphone', 7), row('2026-11-02', 'Redownload', 'seo-epub-iphone', 40), row('2026-11-02', 'First-time download', '', 100), fill('2026-11-02', 7))],
  // Two segments, the second with its columns in another order.
  'w-1109': [
    tsv(row('2026-11-09', 'First-time download', LONG_CT, 6), fill('2026-11-09', 7)),
    ['Counts\tCampaign\tDate\tDownload Type\tApp Apple Identifier', `5\tseo-epub-iphone\t2026-11-10\tFirst-time download\t${APP_ID}`, `9\tseo-other\t2026-11-11\tFirst-time download\t${APP_ID}`].join('\n') + '\n',
  ],
  'w-1116': [tsv(row('2026-11-16', 'First-time download', '', 50), row('2026-11-16', 'First-time download', 'seo-epub-iphone', 900, '1111111111'), fill('2026-11-16', 7))],
  'd-1101': [tsv(row('2026-11-01', 'First-time download', 'seo-epub-iphone', 1000))],
  // A day the week w-1109 already gave: never downloaded, and never counted twice.
  'd-1110': [tsv(row('2026-11-10', 'First-time download', 'seo-epub-iphone', 1000))],
  ...Object.fromEntries(['23', '24', '26', '27', '28', '29'].map((d) => [`d-11${d}`, [tsv(fill(`2026-11-${d}`, 1))]])),
  'd-1125': [tsv(row('2026-11-25', 'First-time download', 'seo-epub-iphone', 8), fill('2026-11-25', 1))],
};
// Pages: epub 7 + 5 + 8 = 20, long 6, quiet 0 → 26. App: 7 + 100 + 6 + 5 + 9 + 50 + 8 = 185.

const ONGOING = { type: 'analyticsReportRequests', id: 'req-1', attributes: { accessType: 'ONGOING', stoppedDueToInactivity: false } };
const DOWNLOADS = { type: 'analyticsReports', id: 'rep-1', attributes: { name: 'App Downloads Detailed', category: 'COMMERCE' } };
const OTHER_REPORT = { type: 'analyticsReports', id: 'rep-2', attributes: { name: 'App Downloads Standard', category: 'COMMERCE' } };

// The fake App Store Connect. `fail` maps "METHOD pathname" to a status.
// `throwOn` makes fetch throw that error for the API; `pageSize` splits each instance list
// into pages linked by links.next. An instance list with `sort` gets the 400 Apple sent on
// Example Books's live account (2026-11-30).
function ascFake({ requests = [ONGOING], reports = [OTHER_REPORT, DOWNLOADS], weekly = WEEKLY, daily = DAILY, segments = SEGMENTS, fail = {}, postStatus = 201, throwOn = null, pageSize = 0 } = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    if (url.hostname === '127.0.0.1') return globalThis.fetch(input, init);
    calls.push({ method, url: url.href, body: init.body, auth: init.headers?.authorization, redirect: init.redirect });
    const key = `${method} ${url.pathname}`;
    if (fail[key]) return json({ errors: [{ status: String(fail[key]), code: 'ERROR', title: 'refused' }] }, fail[key]);
    if (url.origin === SEG) {
      const id = url.pathname.slice(1).replace(/\.gz$/, '');
      const [inst, n] = id.split('~');
      return new Response(gzipSync(Buffer.from(segments[inst][Number(n)])), { status: 200 });
    }
    if (url.origin !== ASC) throw new Error(`unexpected host ${url.href}`);
    if (throwOn) throw throwOn;
    let m;
    if (key === `GET /v1/apps/${APP_ID}/analyticsReportRequests`) return json({ data: requests, links: {} });
    if (key === 'POST /v1/analyticsReportRequests') return json({ data: { ...ONGOING, id: 'req-new' } }, postStatus);
    if ((m = /^GET \/v1\/analyticsReportRequests\/([^/]+)\/reports$/.exec(key))) return json({ data: reports });
    if ((m = /^GET \/v1\/analyticsReports\/([^/]+)\/instances$/.exec(key))) {
      if (url.searchParams.has('sort')) {
        return json({ errors: [{ status: '400', code: 'PARAMETER_ERROR.ILLEGAL', title: 'A parameter is not allowed for this request.', detail: "The parameter 'sort' can not be used with this request" }] }, 400);
      }
      const list = [...(url.searchParams.get('filter[granularity]') === 'WEEKLY' ? weekly : daily)];
      if (!pageSize) return json({ data: list });
      const at = Number(url.searchParams.get('cursor') ?? 0);
      const next = new URL(url.href);
      next.searchParams.set('cursor', String(at + pageSize));
      return json({ data: list.slice(at, at + pageSize), links: at + pageSize < list.length ? { next: next.href } : {} });
    }
    if ((m = /^GET \/v1\/analyticsReportInstances\/([^/]+)\/segments$/.exec(key))) {
      const parts = segments[m[1]] ?? [];
      return json({ data: parts.map((_, n) => ({ type: 'analyticsReportSegments', id: `${m[1]}-${n}`, attributes: { url: `${SEG}/${m[1]}~${n}.gz` } })) });
    }
    return json({ errors: [{ status: '404', title: `no route ${key}` }] }, 404);
  };
  return { fetch, calls };
}

const ascCalls = (fake, pred = () => true) => fake.calls.filter(pred);
const posts = (fake) => ascCalls(fake, (c) => c.method === 'POST');

// ─── Search Console ───

function gscHandler(record) {
  if (record.method === 'POST' && record.url.endsWith('/searchAnalytics/query')) {
    const dims = record.json?.dimensions ?? [];
    const rows = dims.length === 2
      ? [{ keys: [EPUB_URL, 'epub iphone'], clicks: 4, impressions: 80, ctr: 0.05, position: 5.1 }]
      : [{ keys: [EPUB_URL], clicks: 4, impressions: 80, ctr: 0.05, position: 5.1 }];
    return { status: 200, body: { rows, metadata: {} } };
  }
  return { status: 404, body: { error: { code: 404, message: 'unexpected' } } };
}
const adc = async () => ({ stdout: 'ya29.test-token\n' });

// ─── Harness ───

async function setup(t, { config = {}, pages = PAGES, key = true, gitignore } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-track-asc-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(ws, { recursive: true });
  const cfg = { ui_locale: 'ru', brand_terms: ['example books'], gsc: { property: `${ORIGIN}/` }, conversions: CONVERSIONS, ...config };
  for (const k of Object.keys(cfg)) if (cfg[k] === undefined) delete cfg[k];
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  if (gitignore !== undefined) await writeFile(path.join(ws, '.gitignore'), gitignore);
  const env = {};
  if (key) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const file = path.join(home, 'asc-test-key.pem');
    await writeFile(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    Object.assign(env, { ASC_KEY_ID: 'TESTKEY123', ASC_ISSUER_ID: 'issuer-test', ASC_KEY_PATH: file });
  }
  const srv = await startMockServer(gscHandler);
  t.after(() => srv.close());
  return { home, ws, env, srv };
}

// App Store Connect retries wait 1 s and 2 s; here they do not wait.
async function track(ctx, fake, extra = {}) {
  const result = await runTrack({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, days: 28, fetch: fake.fetch, exec: adc, apiBase: ctx.srv.base, tokenUrl: `${ctx.srv.base}/token`, ascBase: ASC, ascSleep: async () => {}, ...extra });
  return { result, md: await readFile(result.reportPath, 'utf8') };
}

// The content table as { url: { cell name: value } }.
function contentTable(md) {
  const lines = md.split('\n');
  const start = lines.indexOf('## Контент');
  const table = lines.slice(start + 2).filter((l, i, all) => l.startsWith('|') && all.slice(0, i).every((x) => x.startsWith('|')));
  const cells = (l) => l.split(' | ').map((c) => c.replace(/^\| ?| ?\|$/g, '').trim());
  const head = cells(table[0]);
  return {
    head,
    rows: Object.fromEntries(table.slice(2).map((l) => {
      const c = cells(l);
      return [/\]\(([^)]+)\)/.exec(c[0])[1], Object.fromEntries(head.map((h, i) => [h, c[i]]))];
    })),
  };
}
const needLine = (md) => md.split('\n').find((l) => l.startsWith('**Что нужно от тебя:**'));
const logText = (ctx) => readFile(path.join(ctx.ws, 'log.md'), 'utf8');

// ─── Tests ───

test('the report gets an «Установки» column after clicks: first-time downloads per page by campaign, a dash for a page with none, the hidden wording for 0', async (t) => {
  const ctx = await setup(t);
  const fake = ascFake();
  const { md } = await track(ctx, fake);
  const { head, rows } = contentTable(md);
  assert.deepEqual(head, ['Страница', 'Показы', 'Клики', 'Установки', 'CTR', 'Позиция', 'Состояние']);
  assert.equal(rows[EPUB_URL]['Установки'], '20', 'weeks 11-02 and 11-09 plus day 11-25; the week before the window, a day a week covers and another app never count');
  assert.equal(rows[LONG_URL]['Установки'], '6', 'the short campaign of a long page id maps to its page');
  assert.equal(rows[QUIET_URL]['Установки'], 'меньше 5 — Apple не показывает');
  assert.equal(rows[LEGACY_URL]['Установки'], 'не отслеживается', 'a page from before conversions recorded no campaign: its link may not carry one');
  assert.equal(rows[HOME_URL]['Установки'], '—');
  // The noise line and the pages' share of the app's first-time downloads follow the table.
  assert.ok(md.includes('установки — первые загрузки приложения по ссылке со страницы за 2–29 ноября;'), md);
  assert.ok(md.includes('со страниц 26 из 185 первых загрузок приложения за этот период'), md);
  assert.equal(needLine(md), '**Что нужно от тебя:** ничего не нужно');
  assert.match(await logText(ctx), /· установки 26/);
  // Track only reads: no POST, and every API call carries the token, the segment downloads none.
  assert.deepEqual(posts(fake), []);
  for (const c of ascCalls(fake, (c) => c.url.startsWith(ASC))) assert.match(c.auth, /^Bearer /);
  for (const c of ascCalls(fake, (c) => c.url.startsWith(SEG))) assert.equal(c.auth, undefined);
  // The week before the window and the days the weeks already gave are never downloaded.
  const downloaded = ascCalls(fake, (c) => c.url.startsWith(SEG)).map((c) => new URL(c.url).pathname.split('~')[0].slice(1));
  assert.deepEqual([...new Set(downloaded)].sort(), ['d-1123', 'd-1124', 'd-1125', 'd-1126', 'd-1127', 'd-1128', 'd-1129', 'w-1102', 'w-1109', 'w-1116']);
  // LOW (d), (e): the instance lists come in pages of 200, never with sort, and no API call follows a redirect.
  const lists = ascCalls(fake, (c) => c.url.includes('/instances'));
  assert.equal(lists.length, 2);
  for (const c of lists) {
    assert.match(c.url, /[?&]limit=200(&|$)/);
    assert.doesNotMatch(c.url, /[?&]sort=/);
  }
  for (const c of ascCalls(fake, (c) => c.url.startsWith(ASC))) assert.equal(c.redirect, 'error');
  assert.equal(md.includes('не прислал данных'), false, 'every day of 2–29 November has rows: no gap line');
});

// M2: processingDate may be a week's first day or its last, a day's own date or the day
// after; pickInstances only lists what may hold a day of the window, and the rows' own Date
// decides what counts.
test('pickInstances lists the instances that may hold a day of the window, whichever day processingDate names: weeks first, then days, oldest first', () => {
  const window = { startDate: '2026-11-02', endDate: '2026-11-29' };
  // d-1101 holds 11-01 or 10-31: outside the window either way.
  assert.deepEqual(pickInstances(WEEKLY, DAILY, window).instances.map((i) => i.id), [
    'w-1102', 'w-1109', 'w-1116', 'd-1110', 'd-1123', 'd-1124', 'd-1125', 'd-1126', 'd-1127', 'd-1128', 'd-1129',
  ]);
  // w-1026 holds 10-26..11-01 or 10-20..10-26: no day of the window either way. A week dated
  // 6 days either side of the window may hold one of its days; 7 cannot.
  const edges = [week('far-before', '2026-10-26'), week('before', '2026-10-27'), week('after', '2026-12-05'), week('far-after', '2026-12-06')];
  assert.deepEqual(pickInstances(edges, [], window).instances.map((i) => i.id), ['before', 'after']);
  // A day dated the day after the window may hold its last day.
  assert.deepEqual(pickInstances([], [day('in', '2026-11-30'), day('out', '2026-12-01'), day('no-date', 'soon')], window).instances.map((i) => i.id), ['in']);
  assert.deepEqual(pickInstances([], [], window), { instances: [] });
});

test('a week Apple dates by its last day still counts right: each row\'s own Date decides, and a day two instances give counts once', async (t) => {
  const ctx = await setup(t);
  // e-1129b is a second file for the week e-1129 gives (Apple lists both): its rows are the same days.
  const weekly = [week('e-1101', '2026-11-01'), week('e-1108', '2026-11-08'), week('e-1115', '2026-11-15'), week('e-1122', '2026-11-22'), week('e-1129', '2026-11-29'), week('e-1129b', '2026-11-29')];
  const daily = [day('d-1125', '2026-11-25'), day('d-1101', '2026-11-01')];
  const segments = {
    'e-1101': [tsv(row('2026-10-28', 'First-time download', 'seo-epub-iphone', 1000), fill('2026-10-26', 7))],
    'e-1108': [tsv(row('2026-11-02', 'First-time download', 'seo-epub-iphone', 7), row('2026-11-02', 'First-time download', '', 100), fill('2026-11-02', 7))],
    'e-1115': [tsv(row('2026-11-09', 'First-time download', LONG_CT, 6), row('2026-11-10', 'First-time download', 'seo-epub-iphone', 5), fill('2026-11-09', 7))],
    'e-1122': [tsv(fill('2026-11-16', 7))],
    'e-1129': [tsv(row('2026-11-25', 'First-time download', 'seo-epub-iphone', 8), fill('2026-11-23', 7))],
    'e-1129b': [tsv(row('2026-11-25', 'First-time download', 'seo-epub-iphone', 8), fill('2026-11-23', 7))],
    // The same day as e-1129 gives it: counted once.
    'd-1125': [tsv(row('2026-11-25', 'First-time download', 'seo-epub-iphone', 8), fill('2026-11-25', 1))],
    'd-1101': [tsv(row('2026-11-01', 'First-time download', 'seo-epub-iphone', 1000))],
  };
  const fake = ascFake({ weekly, daily, segments });
  const { md } = await track(ctx, fake);
  const { rows } = contentTable(md);
  assert.equal(rows[EPUB_URL]['Установки'], '20', '7 + 5 + 8: the row from 10-28 and the second and third 11-25 never count');
  assert.ok(ascCalls(fake, (c) => c.url.startsWith(`${SEG}/e-1129b`)).length, 'the second file is read, and its days are already taken');
  assert.equal(rows[LONG_URL]['Установки'], '6');
  assert.ok(md.includes('со страниц 26 из 126 первых загрузок приложения за этот период'), md);
  assert.ok(md.includes('за 2–29 ноября;'), md);
});

test('with no ONGOING request the need line says to start it once, the cells say not connected, and track never POSTs', async (t) => {
  const ctx = await setup(t);
  const fake = ascFake({ requests: [] });
  const { md } = await track(ctx, fake);
  assert.ok(needLine(md).includes('App Store Connect ещё не собирает отчёт об установках, его нужно запустить один раз'), needLine(md));
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], 'нет данных — не подключено');
  assert.equal(contentTable(md).rows[HOME_URL]['Установки'], '—');
  assert.deepEqual(posts(fake), []);
  assert.match(await logText(ctx), /· App Store ASC_NO_REQUEST/);
});

test('a request whose report has no instance yet shows when the data arrives', async (t) => {
  for (const options of [{ reports: [OTHER_REPORT] }, { weekly: [], daily: [] }]) {
    const ctx = await setup(t);
    const { md } = await track(ctx, ascFake(options));
    assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], 'данные появятся через 1–2 дня после подключения', JSON.stringify(options));
    assert.equal(md.includes('первых загрузок приложения'), false, 'no share line before the data');
  }
});

test('a request Apple stopped for inactivity: the need line says so and the data it made is still read', async (t) => {
  const ctx = await setup(t);
  const fake = ascFake({ requests: [{ ...ONGOING, attributes: { accessType: 'ONGOING', stoppedDueToInactivity: true } }] });
  const { md } = await track(ctx, fake);
  assert.ok(needLine(md).includes('App Store Connect остановил отчёт об установках'), needLine(md));
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
  assert.deepEqual(posts(fake), []);
});

test('after a restart Apple lists the stopped request beside the new one: track reads the running one, and setup leaves it alone', async (t) => {
  const stopped = { ...ONGOING, id: 'req-old', attributes: { accessType: 'ONGOING', stoppedDueToInactivity: true } };
  const ctx = await setup(t);
  const fake = ascFake({ requests: [stopped, ONGOING] });
  const { md } = await track(ctx, fake);
  assert.equal(needLine(md).includes('остановил'), false, needLine(md));
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
  assert.ok(ascCalls(fake, (c) => c.url.includes('/analyticsReportRequests/req-1/reports')).length, 'the running request is read');
  const again = ascFake({ requests: [stopped, ONGOING] });
  assert.equal((await runSetupAppStore({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, fetch: again.fetch, ascBase: ASC })).outcome, 'exists');
  assert.deepEqual(posts(again), []);
});

test('--setup-app-store POSTs the ONGOING request once; an existing one is left alone; a stopped one is started again', async (t) => {
  const ctx = await setup(t);
  const none = ascFake({ requests: [] });
  const created = await runSetupAppStore({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, fetch: none.fetch, ascBase: ASC });
  assert.equal(created.outcome, 'created');
  assert.equal(created.line, 'отчёт об установках запущен; первые данные появятся через 1–2 дня');
  assert.equal(posts(none).length, 1);
  assert.deepEqual(JSON.parse(posts(none)[0].body), {
    data: { type: 'analyticsReportRequests', attributes: { accessType: 'ONGOING' }, relationships: { app: { data: { type: 'apps', id: APP_ID } } } },
  });
  assert.equal(JSON.parse(await readFile(path.join(ctx.ws, 'data', 'asc', 'setup.json'), 'utf8')).outcome, 'created');
  assert.match(await logText(ctx), /App Store setup · created/);

  const running = ascFake();
  assert.equal((await runSetupAppStore({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, fetch: running.fetch, ascBase: ASC })).outcome, 'exists');
  assert.deepEqual(posts(running), []);

  const stopped = ascFake({ requests: [{ ...ONGOING, attributes: { accessType: 'ONGOING', stoppedDueToInactivity: true } }] });
  assert.equal((await runSetupAppStore({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, fetch: stopped.fetch, ascBase: ASC })).outcome, 'created');
  assert.equal(posts(stopped).length, 1);
});

test('setup answered 403 asks for an Admin key, also on the next track run; 409 means a request exists', async (t) => {
  const ctx = await setup(t);
  const refused = ascFake({ requests: [], postStatus: 403 });
  const out = await runSetupAppStore({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, fetch: refused.fetch, ascBase: ASC });
  assert.equal(out.outcome, 'forbidden');
  assert.match(out.line, /роль Admin/);
  assert.equal(posts(refused).length, 1);
  const { md } = await track(ctx, ascFake({ requests: [] }));
  assert.ok(needLine(md).includes('запустить его может только ключ API с ролью Admin'), needLine(md));

  // LOW (a): a 403 on the list (before any POST) is a key with no access to reports at all,
  // not a key that needs Admin to start the report.
  const ctx2 = await setup(t);
  const blind = ascFake({ fail: { [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: 403 } });
  const none = await runSetupAppStore({ site: SITE, home: ctx2.home, env: ctx2.env, now: NOW, fetch: blind.fetch, ascBase: ASC });
  assert.equal(none.outcome, 'no_access');
  assert.match(none.line, /нет доступа к отчётам/);
  assert.deepEqual(posts(blind), []);
  const after = await track(ctx2, ascFake({ requests: [] }));
  assert.equal(needLine(after.md).includes('ролью Admin'), false, needLine(after.md));

  const conflict = ascFake({ requests: [], postStatus: 409 });
  assert.equal((await runSetupAppStore({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, fetch: conflict.fetch, ascBase: ASC })).outcome, 'exists');
  assert.equal(posts(conflict).length, 1, 'one POST, no retry');
});

test('setup with no key reports no_key and calls nothing', async (t) => {
  const ctx = await setup(t, { key: false });
  const fake = ascFake();
  const out = await runSetupAppStore({ site: SITE, home: ctx.home, env: ctx.env, now: NOW, fetch: fake.fetch, ascBase: ASC });
  assert.equal(out.outcome, 'no_key');
  assert.deepEqual(fake.calls, []);
});

test('downloaded instances are cached in data/asc and read from there next run; a workspace .gitignore gets data/asc/', async (t) => {
  const ctx = await setup(t, { gitignore: 'reports/' });
  await track(ctx, ascFake());
  const cached = (await readdir(path.join(ctx.ws, 'data', 'asc'))).sort();
  assert.deepEqual(cached, ['d-1123.tsv', 'd-1124.tsv', 'd-1125.tsv', 'd-1126.tsv', 'd-1127.tsv', 'd-1128.tsv', 'd-1129.tsv', 'w-1102.tsv', 'w-1109.tsv', 'w-1116.tsv']);
  assert.equal(await readFile(path.join(ctx.ws, '.gitignore'), 'utf8'), 'reports/\ndata/asc/\n');

  const again = ascFake();
  const { md } = await track(ctx, again);
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
  assert.deepEqual(ascCalls(again, (c) => c.url.startsWith(SEG) || c.url.includes('/segments')), []);
  assert.equal(await readFile(path.join(ctx.ws, '.gitignore'), 'utf8'), 'reports/\ndata/asc/\n', 'added once');

  // A workspace without .gitignore does not get one.
  const plain = await setup(t);
  await track(plain, ascFake());
  await assert.rejects(readFile(path.join(plain.ws, '.gitignore'), 'utf8'), { code: 'ENOENT' });
});

test('without the API key the imports/ path stays as it was and the need line names the key', async (t) => {
  const ctx = await setup(t, { key: false });
  await mkdir(path.join(ctx.ws, 'imports'), { recursive: true });
  await writeFile(path.join(ctx.ws, 'imports', 'signups.csv'), 'ref,signups\nseo-epub-on-iphone,3\n');
  const fake = ascFake();
  const { md } = await track(ctx, fake);
  assert.deepEqual(fake.calls, [], 'no App Store Connect call without a key');
  assert.ok(needLine(md).includes('установки из App Store не подключены: открой сессию с агентом и скажи «подключи App Store Connect»'), needLine(md));
  assert.ok(md.includes('| seo-epub-on-iphone | нет данных | 3 |'), 'the imports table as before');
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], 'нет данных — не подключено');
  assert.match(await logText(ctx), /· App Store ASC_NO_KEY · регистрации 3/);
});

test('with no provider token yet the report asks the owner for it once', async (t) => {
  const ctx = await setup(t, { config: { conversions: { ...CONVERSIONS, provider_token: null } } });
  const { md } = await track(ctx, ascFake());
  const need = needLine(md);
  assert.equal(need.split('номер провайдера').length - 1, 1, need);
  assert.ok(need.includes('«Generate campaign link», число после pt='), need);
  // Without pt the App Store ties no install to a page: a 0 is no link yet, not a hidden count.
  const { rows } = contentTable(md);
  assert.equal(rows[QUIET_URL]['Установки'], 'ещё не связана с App Store');
  assert.equal(rows[LEGACY_URL]['Установки'], 'ещё не связана с App Store');
  assert.equal(rows[EPUB_URL]['Установки'], '20');
});

test('a refused key and a key without access each get their own need line and an error cell', async (t) => {
  for (const [status, text] of [[401, 'App Store Connect не принял ключ API'], [403, 'нет доступа к отчётам']]) {
    const ctx = await setup(t);
    const { md } = await track(ctx, ascFake({ fail: { [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: status } }));
    assert.ok(needLine(md).includes(text), `${status}: ${needLine(md)}`);
    assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], 'ошибка — App Store Connect');
  }
});

// H2: no App Store failure stops the report; the Search Console part is written as usual.
const gscWritten = (md) => contentTable(md).rows[EPUB_URL]['Показы'] === '80';

test('a key file that is not a key: the report is written with Search Console, the need line says the file does not read, and nothing is sent', async (t) => {
  const ctx = await setup(t);
  await writeFile(ctx.env.ASC_KEY_PATH, 'MIGTAgEAMBMGByqGSM49 is not a whole key\n');
  const fake = ascFake();
  const { md, result } = await track(ctx, fake);
  assert.equal(result.status, 'ok');
  assert.ok(gscWritten(md), md);
  assert.ok(needLine(md).includes('файл ключа App Store Connect из ASC_KEY_PATH не читается'), needLine(md));
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], 'нет данных — не подключено');
  assert.deepEqual(ascCalls(fake), []);
  // An RSA key reads as a key but cannot sign ES256: the same line.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  await writeFile(ctx.env.ASC_KEY_PATH, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const rsa = await track(ctx, ascFake());
  assert.ok(needLine(rsa.md).includes('не читается'), needLine(rsa.md));
});

test('a cache folder that cannot be written: installs are still counted, and the report is written', async (t) => {
  const ctx = await setup(t);
  await mkdir(path.join(ctx.ws, 'data'), { recursive: true });
  await writeFile(path.join(ctx.ws, 'data', 'asc'), 'a file where the folder goes');
  const { md, result } = await track(ctx, ascFake());
  assert.equal(result.status, 'ok');
  assert.ok(gscWritten(md), md);
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
});

test('an unexpected failure inside the App Store read becomes an error cell with ASC_UNEXPECTED in the log, and the report is written', async (t) => {
  const ctx = await setup(t);
  const { md, result } = await track(ctx, ascFake({ throwOn: new RangeError('boom') }));
  assert.equal(result.status, 'ok');
  assert.ok(gscWritten(md), md);
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], 'ошибка — App Store Connect');
  assert.ok(needLine(md).includes('установки из App Store Connect не прочитались'), needLine(md));
  assert.equal(needLine(md).includes('ASC_'), false, needLine(md));
  assert.match(await logText(ctx), /· App Store ASC_UNEXPECTED/);
});

// M3: the owner reads what happens next, never a code; the code stays in the log.
test('a 5xx, a rate limit or a non-JSON answer reads as App Store Connect not answering, with no code in the need line', async (t) => {
  for (const [options, code] of [
    [{ fail: { [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: 503 } }, 'ASC_HTTP_503'],
    [{ fail: { [`GET /v1/apps/${APP_ID}/analyticsReportRequests`]: 429 } }, 'ASC_RATE_LIMITED'],
  ]) {
    const ctx = await setup(t);
    const fake = ascFake(options);
    const { md } = await track(ctx, fake);
    assert.ok(needLine(md).includes('App Store Connect сейчас не отвечает: установки появятся в следующем отчёте'), needLine(md));
    assert.equal(needLine(md).includes('ASC_'), false, needLine(md));
    assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], 'ошибка — App Store Connect');
    assert.match(await logText(ctx), new RegExp(`· App Store ${code}`));
    assert.equal(ascCalls(fake, (c) => c.url.includes('/analyticsReportRequests')).length, 3, 'tried three times');
  }
  const ctx = await setup(t);
  const html = ascFake();
  const fetch = async (input, init) => (String(input).includes('/analyticsReportRequests?') ? new Response('<html>busy</html>', { status: 200 }) : html.fetch(input, init));
  const { md } = await track(ctx, { fetch });
  assert.ok(needLine(md).includes('App Store Connect сейчас не отвечает'), needLine(md));
  assert.match(await logText(ctx), /· App Store ASC_BAD_RESPONSE/);
});

// M1: one instance that fails leaves the others counted; the report says the numbers may be low.
test('a segment that fails or a table without the columns skips that instance, marks the column partial, and caches nothing for it', async (t) => {
  const ctx = await setup(t);
  const fake = ascFake({ fail: { 'GET /w-1109~0.gz': 500 }, segments: { ...SEGMENTS, 'w-1102': ['Foo\tBar\n1\t2\n'] } });
  const { md } = await track(ctx, fake);
  const { rows } = contentTable(md);
  // w-1102 and w-1109 are skipped; day 11-10, which w-1109 would have given, comes from its daily instance.
  assert.equal(rows[EPUB_URL]['Установки'].replace(/\s/g, ''), '1008', 'day 11-25 and day 11-10 from d-1110');
  assert.ok(ascCalls(fake, (c) => c.url.startsWith(`${SEG}/d-1110`)).length, 'the daily instance fills the failed week\'s day');
  assert.ok(md.includes('часть данных App Store Connect не загрузилась, поэтому установки за этот период могут быть меньше настоящих'), md);
  assert.equal(needLine(md), '**Что нужно от тебя:** ничего не нужно');
  assert.match(await logText(ctx), /· установки 1008 · App Store ASC_REPORT_COLUMNS/);
  const cached = await readdir(path.join(ctx.ws, 'data', 'asc'));
  for (const name of ['w-1102.tsv', 'w-1109.tsv']) assert.equal(cached.includes(name), false, `${name} cached`);
  assert.ok(cached.includes('w-1116.tsv'));
  // Every instance failing is an error, not a column of zeros.
  const all = await setup(t);
  const down = ascFake({ fail: Object.fromEntries(Object.entries(SEGMENTS).flatMap(([id, parts]) => parts.map((_, n) => [`GET /${id}~${n}.gz`, 502]))) });
  const out = await track(all, down);
  assert.equal(contentTable(out.md).rows[EPUB_URL]['Установки'], 'ошибка — App Store Connect');
  assert.ok(needLine(out.md).includes('App Store Connect сейчас не отвечает'), needLine(out.md));
});

test('a cached file that does not parse as the report is fetched again and replaced', async (t) => {
  const ctx = await setup(t);
  await mkdir(path.join(ctx.ws, 'data', 'asc'), { recursive: true });
  await writeFile(path.join(ctx.ws, 'data', 'asc', 'w-1102.tsv'), '<html>cut</html>\n');
  const fake = ascFake();
  const { md } = await track(ctx, fake);
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
  assert.ok(ascCalls(fake, (c) => c.url.startsWith(`${SEG}/w-1102`)).length, 'w-1102 downloaded again');
  assert.match(await readFile(path.join(ctx.ws, 'data', 'asc', 'w-1102.tsv'), 'utf8'), /^Date\t/);
});

// LOW (b): days inside the covered range that no instance gave are named.
test('days with no data inside the covered range are named under the table', async (t) => {
  const ctx = await setup(t);
  const holes = { ...SEGMENTS, 'w-1109': [tsv(row('2026-11-09', 'First-time download', LONG_CT, 6), fill('2026-11-09', 2), fill('2026-11-13', 3))] };
  const { md } = await track(ctx, ascFake({ segments: holes }));
  assert.ok(md.includes('App Store Connect не прислал данных за 11–12 ноября, поэтому установки за эти дни не посчитаны'), md);
});

// LOW (g): Apple's report and the recorded campaign may differ in case.
test('a campaign recorded in upper case still finds its downloads', async (t) => {
  const pages = PAGES.map((p) => (p.url === EPUB_URL ? { ...p, campaign: 'SEO-Epub-iPhone' } : p));
  const ctx = await setup(t, { pages });
  const { md } = await track(ctx, ascFake());
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
  assert.ok(md.includes('со страниц 26 из 185'), md);
});

// LOW (d): Apple refuses `sort` on the instance list, so its order is unknown: every page is
// read, and an instance on the last page still counts, even after older ones.
test('instance lists are read to the last page in whatever order Apple gives them', async (t) => {
  const old = [day('d-1001', '2026-10-01'), day('d-0901', '2026-09-01')];
  // The old days first and day 11-25 last: an early stop at the first old instance would lose it.
  const daily = [...old, ...DAILY.filter((d) => d.id !== 'd-1125'), DAILY.find((d) => d.id === 'd-1125')];
  const paged = ascFake({ daily, pageSize: 2 });
  const { md } = await track(await setup(t), paged);
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
  const dailyLists = ascCalls(paged, (c) => c.url.includes('/instances') && c.url.includes('DAILY'));
  assert.equal(dailyLists.length, 6, '11 instances, 2 a page');
});

test('the snapshot keeps installs per page when App Store Connect answered; without conversions the report has no installs column', async (t) => {
  const ctx = await setup(t);
  await track(ctx, ascFake());
  const snap = JSON.parse(await readFile(path.join(ctx.ws, 'data', 'track-2026-11-29.json'), 'utf8'));
  assert.deepEqual(snap.installs.window, { start: '2026-11-02', end: '2026-11-29' });
  assert.equal(snap.installs.page_total, 26);
  assert.equal(snap.installs.app_total, 185);
  assert.deepEqual(snap.installs.pages.find((p) => p.url === LONG_URL), { url: LONG_URL, campaign: LONG_CT, first_time_downloads: 6 });

  const plain = await setup(t, { config: { conversions: undefined } });
  const fake = ascFake();
  const { md } = await track(plain, fake);
  assert.equal(contentTable(md).head.includes('Установки'), false);
  assert.deepEqual(fake.calls, []);
});

test('the CLI: --setup-app-store with no key prints ASC_SETUP_NO_KEY and exits 1; with no conversions block it stops; with --days it is a usage error', async (t) => {
  const ctx = await setup(t, { key: false });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ASC_') && k !== 'SEO_MACHINE_WORKSPACE'));
  const cli = (args, home = ctx.home, extra = {}) => new Promise((resolve) => {
    execFile(process.execPath, [TRACK_SCRIPT, ...args], { env: { ...env, HOME: home, ...extra }, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
  const noKey = await cli(['--site', SITE, '--setup-app-store']);
  assert.equal(noKey.code, 1);
  assert.equal(noKey.stdout.split('\n')[0], 'ASC_SETUP_NO_KEY');
  assert.match(noKey.stdout, /подключи App Store Connect/);

  const bare = await setup(t, { key: false, config: { conversions: undefined } });
  const none = await cli(['--site', SITE, '--setup-app-store'], bare.home);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /^TRACK_NO_CONVERSIONS: /);

  const usage = await cli(['--site', SITE, '--setup-app-store', '--days', '7']);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /--setup-app-store/);

  // A scheduled run's wrapper exports SEO_MACHINE_UNATTENDED: the CLI refuses before it reads the key.
  const refused = await cli(['--site', SITE, '--setup-app-store'], ctx.home, { SEO_MACHINE_UNATTENDED: '1' });
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^TRACK_SETUP_REFUSED: .*a scheduled run never starts the App Store report; the owner asks for it in a session/);
});

// H1: setup is a write Apple keeps; only the owner, in a session, asks for it. The deny line in
// the run profile is the second layer (tests/docs.test.mjs).
test('setup refuses under SEO_MACHINE_UNATTENDED before any call and records nothing', async (t) => {
  const ctx = await setup(t);
  const fake = ascFake({ requests: [] });
  await assert.rejects(
    runSetupAppStore({ site: SITE, home: ctx.home, env: { ...ctx.env, SEO_MACHINE_UNATTENDED: '1' }, now: NOW, fetch: fake.fetch, ascBase: ASC }),
    (err) => err.code === 'TRACK_SETUP_REFUSED' && err.message.includes('a scheduled run never starts the App Store report; the owner asks for it in a session'),
  );
  assert.deepEqual(fake.calls, []);
  await assert.rejects(readFile(path.join(ctx.ws, 'data', 'asc', 'setup.json'), 'utf8'), { code: 'ENOENT' });
  // A plain track run under the same flag still reads installs.
  const { md } = await track({ ...ctx, env: { ...ctx.env, SEO_MACHINE_UNATTENDED: '1' } }, ascFake());
  assert.equal(contentTable(md).rows[EPUB_URL]['Установки'], '20');
});
