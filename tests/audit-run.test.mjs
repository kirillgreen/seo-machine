// Audit run — acceptance tests for scripts/audit.mjs.
// Integration style: the run composes the REAL scripts/lib/{audit,fetch,inventory,
// robots,workspace}.mjs. Boundaries: a fresh temp home per test, the fetcher's
// scripted `{ transport, resolve }` seams keyed by full URL (copied from
// tests/fetch.test.mjs), a fixed clock and a deterministic `random`. The only
// engine seam is `auditEngine`. A suite-level live-fetch trap must stay
// unhit (last test). The CLI tests spawn the script with an origin the fetcher
// policy refuses before any socket, so no network is touched.
//
// Later suites: `describe('audit fixes')` (large sitemaps, one robots.txt read,
// unknown site checks, redirects, exit codes) and `describe('audit report …')`
// (the default sample and the grouped fix list).
//
// The third suite (`describe('audit report: sample, grouped fixes')`, at the
// end) covers the report spec: the default sample order, one «Исправления»
// item per problem, and a missing canonical as an editorial remark. Its IDs
// sit in trailing comments.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, access, chmod } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAudit } from '../scripts/audit.mjs';
import { auditPage } from '../scripts/lib/audit.mjs';

// ─── The suite-level live-fetch trap ───
const liveFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT_SCRIPT = path.join(REPO, 'scripts', 'audit.mjs');

const SITE = 'cards.example.com';
const ORIGIN = 'https://cards.example.com';
const HOME_URL = `${ORIGIN}/`;
const ROBOTS_URL = `${ORIGIN}/robots.txt`;
const SITEMAP_URL = `${ORIGIN}/sitemap.xml`;
// random(n) → n bytes of 0xab → the 16-hex suffix is "ab" × 8.
const PROBE_URL = `${ORIGIN}/seo-machine-check-abababababababab`;
const PUBLIC_IP = '93.184.216.34';
const NOW = new Date('2026-10-13T09:00:00Z');
const REPORT_NAME = '2026-10-13-audit.md';
const random = (n) => Buffer.alloc(n, 0xab);

const RU_CONFIG = { origin: ORIGIN, ui_locale: 'ru' };
const EN_CONFIG = { origin: ORIGIN, ui_locale: 'en' };

const ROBOTS_OK = `User-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`;

// ─── HTML fixtures ───
// The known-good page: a title of 30–60 characters, a description of 70–160, an
// og:image, a self canonical, one h1, 250+ non-whitespace chars of raw text, a
// same-origin link and server JSON-LD. Options strip one property at a time.
function pageHtml(url, { noindex = false, canonical = true, jsonLd = true, description = true, short = false } = {}) {
  return '<!doctype html><html lang="ru"><head><title>Example Cards — карточки для изучения слов каждый день</title>' +
    (description ? '<meta name="description" content="Карточки для изучения слов: колоды по темам, повторение по расписанию и проверка себя.">' : '') +
    '<meta property="og:image" content="https://cdn.cards.example.com/og.png">' +
    (noindex ? '<meta name="robots" content="noindex">' : '') +
    (canonical ? `<link rel="canonical" href="${url}">` : '') +
    (jsonLd ? '<script type="application/ld+json">{"@type":"WebPage"}</script>' : '') +
    '</head><body><h1>Example Cards</h1>' +
    `<p>${'Карточки для изучения слов каждый день. '.repeat(short ? 1 : 12)}</p>` +
    `<a href="${HOME_URL}">Главная</a></body></html>`;
}

function urlset(urls) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    urls.map((u) => `<url><loc>${u}</loc></url>`).join('') + '</urlset>\n';
}

function sitemapIndex(urls) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    urls.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join('') + '</sitemapindex>\n';
}

// ─── The scripted seams (shapes copied from tests/fetch.test.mjs) ───
function fixtureTransport(script, log) {
  return async (url, init) => {
    log.push({ url, method: init.method, headers: init.headers, signal: init.signal });
    const entry = script[url];
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
    entry.requests = (entry.requests ?? 0) + 1;
    if (entry.pending === true) return new Promise(() => {});
    // `bytes`: pre-built Uint8Array chunks (may share one buffer), so a stream
    // can run past 50 MiB without the test allocating it.
    const chunks = entry.bytes ?? (entry.chunks ?? [entry.body ?? '']).map((part) => new TextEncoder().encode(part));
    let index = 0;
    return {
      status: entry.status,
      headers: {
        get: (name) => {
          const lower = name.toLowerCase();
          if (lower === 'location') return entry.location ?? null;
          if (lower === 'content-type') return entry.content_type ?? 'text/html; charset=utf-8';
          if (lower === 'x-robots-tag') return entry.x_robots_tag ?? null;
          return null;
        },
      },
      body: {
        cancel: async () => { entry.cancelled = true; },
        [Symbol.asyncIterator]() {
          return {
            next: () => (entry.pendingBody === true
              ? new Promise(() => {})
              : Promise.resolve(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true })),
            return: async () => { entry.cancelled = true; return { done: true }; },
          };
        },
      },
    };
  };
}

function fixtureResolver(map) {
  return async (hostname) => {
    if (!(hostname in map)) throw new Error(`no fixture address for ${hostname}`);
    return map[hostname];
  };
}

// A whole site keyed by full URL. `robots: null` → robots.txt answers 404.
// `pages` maps URL → html (status 200); `sitemaps` maps URL → xml (200) or a
// number (that status, empty body).
function siteScript({ robots = ROBOTS_OK, probe = 404, pages = { [HOME_URL]: pageHtml(HOME_URL) }, sitemaps } = {}) {
  const script = {};
  script[ROBOTS_URL] = robots === null ? { status: 404, body: 'not found' } : { status: 200, body: robots, content_type: 'text/plain' };
  script[PROBE_URL] = { status: probe, body: probe === 200 ? pageHtml(PROBE_URL) : 'not found' };
  const maps = sitemaps ?? { [SITEMAP_URL]: urlset([HOME_URL]) };
  for (const [url, value] of Object.entries(maps)) {
    script[url] = typeof value === 'number'
      ? { status: value, body: '' }
      : { status: 200, body: value, content_type: 'application/xml' };
  }
  for (const [url, html] of Object.entries(pages)) script[url] = { status: 200, body: html };
  return script;
}

function makeSeams(script) {
  const log = [];
  return {
    seams: { transport: fixtureTransport(script, log), resolve: fixtureResolver({ 'cards.example.com': [PUBLIC_IP] }) },
    log,
    fetched: () => log.map((entry) => entry.url),
  };
}

// ─── Harness ───
async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-audit-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

const wsDir = (home) => path.join(home, 'seo-machine', SITE);

async function seed(home, { config = RU_CONFIG, pages } = {}) {
  const ws = wsDir(home);
  await mkdir(ws, { recursive: true });
  if (config !== null) await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (pages !== undefined) await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  return ws;
}

function run(home, seams, extra = {}) {
  return runAudit({ site: SITE, home, env: {}, now: NOW, random, seams, ...extra });
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function listReports(ws) {
  try {
    return await readdir(path.join(ws, 'reports'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function lineStartingWith(md, prefix) {
  const found = md.split('\n').filter((l) => l.startsWith(prefix));
  assert.equal(found.length, 1, `expected exactly one line starting with ${JSON.stringify(prefix)}`);
  return found[0];
}

function section(md, heading) {
  const lines = md.split('\n');
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${JSON.stringify(heading)}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return end === -1 ? rest : rest.slice(0, end);
}

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

// The pages table: the 5-column table whose 4th header cell is the «Не
// проверено» / «Not checked» label, matched without case.
function pagesTable(md, notCheckedLabel) {
  const lines = md.split('\n');
  const head = lines.findIndex((l) => l.startsWith('|') && cells(l).length === 5 && cells(l)[3].toLowerCase().includes(notCheckedLabel.toLowerCase()));
  assert.notEqual(head, -1, `no 5-column pages table with "${notCheckedLabel}" as its 4th column`);
  const rows = [];
  for (let i = head + 2; i < lines.length && lines[i].startsWith('|'); i += 1) rows.push(cells(lines[i]));
  return rows;
}

// The page cell may be the URL, its path, code-quoted, or a Markdown link.
function rowFor(rows, url) {
  const p = new URL(url).pathname;
  const hits = rows.filter(([first]) => first === url || first === p || first === `\`${url}\`` || first === `\`${p}\``
    || first === `<${url}>` || first.endsWith(`](${url})`));
  assert.equal(hits.length, 1, `expected exactly one pages-table row for ${url}`);
  return hits[0];
}

const isFilled = (cell) => cell !== '' && cell !== '—' && cell !== '-';
const pageOf = (result, url) => result.pages.find((p) => p.url === url);

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [AUDIT_SCRIPT, ...args], { env, cwd: REPO, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

async function cliEnv(home) {
  const emptyBin = path.join(home, 'empty-bin');
  await mkdir(emptyBin, { recursive: true });
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;
  return env;
}

// A report with no hard fail: an engine that cannot fail.
function lenientEngine(calls) {
  return (input) => {
    calls.push(input);
    return {
      url: input.url,
      findings: [{ check: 'status', status: 'pass', severity: 'hard', expected: null, observed: null, detail: null }],
      raw: null,
      rendered: null,
      raw_shell: false,
      json_ld: { server: [], rendered_only: [] },
      usable_text: { raw_chars: 0, rendered_chars: null },
    };
  };
}

// Five targets: home + /a, /b (good), /c (noindex, no canonical, short text →
// 2 hard fails) and /d (noindex, no canonical → 1 hard fail). A missing
// canonical is an editorial remark, never a hard fail.
const FIVE = ['a', 'b', 'c', 'd'].map((s) => `${ORIGIN}/${s}`);
const FIVE_SURFACE = FIVE.map((url) => ({ url, surface: true }));
function fiveGood() {
  return Object.fromEntries([HOME_URL, ...FIVE].map((u) => [u, pageHtml(u)]));
}
function fiveWithTwoBlocking() {
  return {
    ...fiveGood(),
    [FIVE[2]]: pageHtml(FIVE[2], { noindex: true, canonical: false, short: true }),
    [FIVE[3]]: pageHtml(FIVE[3], { noindex: true, canonical: false }),
  };
}

// ─── Acceptance criteria ───

test('an engine that does not block the control page makes runAudit reject with AUDIT_CONTROL_FAILED and write no report', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home);
  const { seams } = makeSeams(siteScript());
  const calls = [];

  await assert.rejects(
    async () => run(home, seams, { auditEngine: lenientEngine(calls) }),
    (err) => err.code === 'AUDIT_CONTROL_FAILED',
  );

  assert.equal(calls.length, 1, 'the control is audited first and no target is audited after it fails');
  assert.match(calls[0].html, /<meta[^>]+name=["']?robots["']?[^>]+noindex/i);
  assert.doesNotMatch(calls[0].html, /<title/i);
  assert.deepEqual(await listReports(ws), []);
});

test('the control page is audited first on every run and never appears among pages', async (t) => {
  const home = await tempHome(t);
  await seed(home);
  const { seams } = makeSeams(siteScript());
  const calls = [];
  const spyEngine = (input) => { calls.push(input); return auditPage(input); };

  const first = await run(home, seams, { auditEngine: spyEngine });
  assert.match(calls[0].html, /noindex/);
  assert.doesNotMatch(calls[0].html, /<title/i);
  assert.deepEqual(calls.slice(1).map((c) => c.url), [HOME_URL]);

  calls.length = 0;
  await run(home, seams, { auditEngine: spyEngine });
  assert.match(calls[0].html, /noindex/);

  const result = await run(home, seams); // the default engine
  assert.deepEqual(result.pages.map((p) => p.url), [HOME_URL]);
  assert.deepEqual(first.pages.map((p) => p.url), [HOME_URL]);
});

test('default targets are home, then surface pages.json entries with a url, in file order, de-duplicated', async (t) => {
  const home = await tempHome(t);
  await seed(home, {
    pages: [
      { url: `${ORIGIN}/blog/a`, surface: true },
      { url: `${ORIGIN}/pricing`, surface: false },
      { url: null, surface: true },
      { url: HOME_URL, surface: true },
      { url: `${ORIGIN}/blog/b`, surface: true },
      { url: `${ORIGIN}/blog/a`, surface: true },
    ],
  });
  const pages = Object.fromEntries([HOME_URL, `${ORIGIN}/blog/a`, `${ORIGIN}/blog/b`, `${ORIGIN}/pricing`].map((u) => [u, pageHtml(u)]));
  const { seams, fetched } = makeSeams(siteScript({ pages }));

  const result = await run(home, seams);

  assert.deepEqual(result.pages.map((p) => p.url), [HOME_URL, `${ORIGIN}/blog/a`, `${ORIGIN}/blog/b`]);
  assert.equal(fetched().includes(`${ORIGIN}/pricing`), false);
});

test('at most `limit` targets (default 25); the report says проверено 25 из 40 страниц / checked 25 of 40 pages', async (t) => {
  const many = Array.from({ length: 39 }, (_, i) => `${ORIGIN}/p/${i + 1}`);
  // 40 unique targets (home + 39) once duplicates, a non-surface and a null url are dropped.
  const entries = [
    ...many.map((url) => ({ url, surface: true })),
    { url: HOME_URL, surface: true },
    { url: many[0], surface: true },
    { url: `${ORIGIN}/x`, surface: false },
    { url: null, surface: true },
  ];
  const pages = Object.fromEntries([HOME_URL, ...many].map((u) => [u, pageHtml(u)]));

  const homeRu = await tempHome(t);
  await seed(homeRu, { pages: entries });
  const ru = await run(homeRu, makeSeams(siteScript({ pages })).seams);
  assert.equal(ru.pages.length, 25);
  assert.deepEqual(ru.pages.map((p) => p.url), [HOME_URL, ...many.slice(0, 24)]);
  assert.ok((await readFile(ru.reportPath, 'utf8')).includes('проверено 25 из 40 страниц'));

  const homeEn = await tempHome(t);
  await seed(homeEn, { config: EN_CONFIG, pages: entries });
  const en = await run(homeEn, makeSeams(siteScript({ pages })).seams);
  assert.equal(en.pages.length, 25);
  assert.ok((await readFile(en.reportPath, 'utf8')).includes('checked 25 of 40 pages'));
});

test('explicit urls replace the default target list', async (t) => {
  const home = await tempHome(t);
  await seed(home, { pages: [{ url: `${ORIGIN}/blog/a`, surface: true }] });
  const pages = Object.fromEntries([HOME_URL, `${ORIGIN}/blog/a`, `${ORIGIN}/p/7`, `${ORIGIN}/p/3`].map((u) => [u, pageHtml(u)]));
  const { seams, fetched } = makeSeams(siteScript({ pages }));

  const result = await run(home, seams, { urls: [`${ORIGIN}/p/7`, `${ORIGIN}/p/3`] });

  assert.deepEqual(result.pages.map((p) => p.url), [`${ORIGIN}/p/7`, `${ORIGIN}/p/3`]);
  assert.equal(fetched().includes(HOME_URL), false);
  assert.equal(fetched().includes(`${ORIGIN}/blog/a`), false);
});

test('page verdicts — blocked/fails/unknown per page and the ## Страницы table states', async (t) => {
  const home = await tempHome(t);
  const NOINDEX = `${ORIGIN}/blog/noindex`;
  const REMARKS = `${ORIGIN}/blog/remarks`;
  await seed(home, { pages: [{ url: NOINDEX, surface: true }, { url: REMARKS, surface: true }] });
  const pages = {
    [HOME_URL]: pageHtml(HOME_URL),
    [NOINDEX]: pageHtml(NOINDEX, { noindex: true }),
    [REMARKS]: pageHtml(REMARKS, { description: false }),
  };
  const { seams, fetched } = makeSeams(siteScript({ pages }));

  const result = await run(home, seams);

  assert.deepEqual(pageOf(result, HOME_URL), { url: HOME_URL, blocked: false, fails: [], unknown: [] });
  assert.deepEqual(pageOf(result, NOINDEX), { url: NOINDEX, blocked: true, fails: ['robots_noindex'], unknown: [] });
  assert.equal(pageOf(result, REMARKS).blocked, false);
  assert.equal(result.status, 'blocked');
  for (const url of [HOME_URL, NOINDEX, REMARKS]) assert.ok(fetched().includes(url), `${url} fetched`);

  const md = await readFile(result.reportPath, 'utf8');
  assert.ok(md.split('\n').includes('## Страницы'));
  const rows = pagesTable(md, 'не проверено');
  assert.equal(rows.length, 3);
  assert.equal(rowFor(rows, HOME_URL)[1], 'в порядке');
  const noindexRow = rowFor(rows, NOINDEX);
  assert.equal(noindexRow[1], 'блокирует индексацию');
  assert.ok(isFilled(noindexRow[2]), 'the blocking-errors column names the failure');
  const remarksRow = rowFor(rows, REMARKS);
  assert.equal(remarksRow[1], 'есть замечания');
  assert.ok(isFilled(remarksRow[4]), 'the editorial-remarks column names the remark');
});

test('English page states read blocks indexing, has remarks and fine', async (t) => {
  const home = await tempHome(t);
  const NOINDEX = `${ORIGIN}/blog/noindex`;
  const REMARKS = `${ORIGIN}/blog/remarks`;
  await seed(home, { config: EN_CONFIG, pages: [{ url: NOINDEX, surface: true }, { url: REMARKS, surface: true }] });
  const pages = {
    [HOME_URL]: pageHtml(HOME_URL),
    [NOINDEX]: pageHtml(NOINDEX, { noindex: true }),
    [REMARKS]: pageHtml(REMARKS, { description: false }),
  };

  const result = await run(home, makeSeams(siteScript({ pages })).seams);

  const rows = pagesTable(await readFile(result.reportPath, 'utf8'), 'not checked');
  assert.equal(rowFor(rows, HOME_URL)[1], 'fine');
  assert.equal(rowFor(rows, NOINDEX)[1], 'blocks indexing');
  assert.equal(rowFor(rows, REMARKS)[1], 'has remarks');
});

test('a target the fetcher refuses reads ошибка — <CODE> / error — <CODE> and makes the run blocked', async (t) => {
  const OFF = 'https://other.example/page';

  const homeRu = await tempHome(t);
  await seed(homeRu);
  const ru = await run(homeRu, makeSeams(siteScript()).seams, { urls: [HOME_URL, OFF] });
  assert.equal(ru.status, 'blocked');
  assert.deepEqual(ru.pages.map((p) => p.url), [HOME_URL, OFF]);
  const ruRows = pagesTable(await readFile(ru.reportPath, 'utf8'), 'не проверено');
  assert.equal(rowFor(ruRows, OFF)[1], 'ошибка — POLICY');
  assert.equal(rowFor(ruRows, HOME_URL)[1], 'в порядке');

  const homeEn = await tempHome(t);
  await seed(homeEn, { config: EN_CONFIG });
  const en = await run(homeEn, makeSeams(siteScript()).seams, { urls: [HOME_URL, OFF] });
  assert.equal(en.status, 'blocked');
  const enRows = pagesTable(await readFile(en.reportPath, 'utf8'), 'not checked');
  assert.equal(rowFor(enRows, OFF)[1], 'error — POLICY');
});

test('a page that did not load reaches the head\'s need line, so a blocked run never reads «ничего не нужно»', async (t) => {
  // Review round 1: the fetch error made the run blocked while the head still said «nothing».
  const OFF = 'https://other.example/page';
  const homeRu = await tempHome(t);
  await seed(homeRu);
  const ru = await run(homeRu, makeSeams(siteScript()).seams, { urls: [HOME_URL, OFF] });
  assert.equal(ru.status, 'blocked');
  assert.equal(lineStartingWith(await readFile(ru.reportPath, 'utf8'), '**Что нужно от тебя:** '),
    '**Что нужно от тебя:** не загрузились страницы: 1 — смотри «Страницы» и повтори аудит');

  const homeEn = await tempHome(t);
  await seed(homeEn, { config: EN_CONFIG });
  const en = await run(homeEn, makeSeams(siteScript()).seams, { urls: [HOME_URL, OFF] });
  assert.equal(lineStartingWith(await readFile(en.reportPath, 'utf8'), '**What I need from you:** '),
    '**What I need from you:** 1 page did not load — see “Pages”, then run the audit again');
});

const ROBOTS_MIXED = [
  'User-agent: *',
  'Allow: /',
  '',
  'User-agent: OAI-SearchBot',
  'Disallow: /blog/',
  '',
  'User-agent: GPTBot',
  'Disallow: /',
  '',
  `Sitemap: ${SITEMAP_URL}`,
  '',
].join('\n');

test('## Роботы — a disallowed retrieval crawler is a blocking site finding; a disallowed training crawler is the owner\'s choice', async (t) => {
  const home = await tempHome(t);
  const BLOG = `${ORIGIN}/blog/x`;
  await seed(home, { pages: [{ url: BLOG, surface: true }] });
  const pages = { [HOME_URL]: pageHtml(HOME_URL), [BLOG]: pageHtml(BLOG) };

  const result = await run(home, makeSeams(siteScript({ robots: ROBOTS_MIXED, pages })).seams);

  const md = await readFile(result.reportPath, 'utf8');
  assert.ok(md.split('\n').includes('## Роботы'));
  assert.ok(md.includes('OAI-SearchBot не может читать /blog/x'));
  assert.ok(md.includes('GPTBot закрыт — это выбор владельца'));
  assert.doesNotMatch(md, /OAI-SearchBot не может читать \/(?!blog\/x)/, 'OAI-SearchBot is allowed on /');
  assert.doesNotMatch(md, /GPTBot не может читать/, 'a training crawler is never an error');
  assert.doesNotMatch(md, /Googlebot не может читать/);
  assert.equal(result.status, 'blocked');
  // The pages themselves are clean: the block comes from the site finding.
  assert.deepEqual(result.pages.map((p) => p.blocked), [false, false]);
});

test('English robots section reads ## Robots and "GPTBot is blocked — the owner\'s choice"', async (t) => {
  const home = await tempHome(t);
  const BLOG = `${ORIGIN}/blog/x`;
  await seed(home, { config: EN_CONFIG, pages: [{ url: BLOG, surface: true }] });
  const pages = { [HOME_URL]: pageHtml(HOME_URL), [BLOG]: pageHtml(BLOG) };

  const result = await run(home, makeSeams(siteScript({ robots: ROBOTS_MIXED, pages })).seams);

  const md = await readFile(result.reportPath, 'utf8');
  assert.ok(md.split('\n').includes('## Robots'));
  assert.ok(md.includes("GPTBot is blocked — the owner's choice"));
});

test('the soft-404 probe — 200 fails (blocking site finding), 404/410 pass, anything else is unknown', async (t) => {
  const outcomes = [];
  for (const probe of [200, 404, 410, 500]) {
    const home = await tempHome(t);
    await seed(home);
    const { seams, fetched } = makeSeams(siteScript({ probe }));
    const result = await run(home, seams);
    const md = await readFile(result.reportPath, 'utf8');
    assert.ok(fetched().includes(PROBE_URL), `probe ${probe}: ${PROBE_URL} fetched`);
    outcomes.push([probe, result.site.soft404, md.includes('несуществующие адреса отвечают 200 (soft-404)'), result.status]);
  }
  assert.deepEqual(outcomes.slice(0, 3), [
    [200, 'fail', true, 'blocked'],
    [404, 'pass', false, 'ok'],
    [410, 'pass', false, 'ok'],
  ]);
  assert.deepEqual(outcomes[3].slice(0, 3), [500, 'unknown', false]);
});

test('robots Sitemap → index → each urlset validated; site.sitemaps and the report list ok / отклонено / не читается', async (t) => {
  const home = await tempHome(t);
  await seed(home);
  const INDEX = `${ORIGIN}/sitemap_index.xml`;
  const SM_PAGES = `${ORIGIN}/sitemap-pages.xml`;
  const SM_BLOG = `${ORIGIN}/sitemap-blog.xml`;
  const SM_BROKEN = `${ORIGIN}/sitemap-broken.xml`;
  const fiveUrls = [HOME_URL, ...FIVE];
  const { seams, fetched } = makeSeams(siteScript({
    robots: `User-agent: *\nAllow: /\n\nSitemap: ${INDEX}\n`,
    sitemaps: {
      [INDEX]: sitemapIndex([SM_PAGES, SM_BLOG, SM_BROKEN]),
      [SM_PAGES]: urlset(fiveUrls),
      [SM_BLOG]: urlset([`${ORIGIN}/blog/x`, 'https://evil.example/x']),
      [SM_BROKEN]: 404,
    },
  }));

  const result = await run(home, seams);

  for (const url of [INDEX, SM_PAGES, SM_BLOG, SM_BROKEN]) assert.ok(fetched().includes(url), `${url} fetched`);
  assert.equal(fetched().includes(SITEMAP_URL), false, 'robots.txt names the sitemap, so /sitemap.xml is not guessed');
  const byUrl = (u) => result.site.sitemaps.find((s) => s.url === u);
  assert.deepEqual(byUrl(SM_PAGES).entries.map((e) => e.url), fiveUrls);
  assert.deepEqual(byUrl(SM_PAGES).rejected, []);
  assert.deepEqual(byUrl(SM_BLOG).entries.map((e) => e.url), [`${ORIGIN}/blog/x`]);
  assert.deepEqual(byUrl(SM_BLOG).rejected, [{ url: 'https://evil.example/x', reason: 'cross_origin' }]);
  assert.notEqual(byUrl(SM_BROKEN).status, byUrl(SM_PAGES).status);

  const md = await readFile(result.reportPath, 'utf8');
  assert.ok(md.includes('в порядке · 5 адресов'));
  assert.ok(md.includes('отклонено 1'));
  assert.ok(md.includes('не читается'));
});

test('a sitemap index is expanded one level to at most 50 children', async (t) => {
  const home = await tempHome(t);
  await seed(home);
  const INDEX = `${ORIGIN}/sitemap_index.xml`;
  const children = Array.from({ length: 55 }, (_, i) => `${ORIGIN}/sitemap-${i + 1}.xml`);
  const sitemaps = { [INDEX]: sitemapIndex(children) };
  for (const child of children) sitemaps[child] = urlset([HOME_URL]);
  const { seams, fetched } = makeSeams(siteScript({ robots: `User-agent: *\nAllow: /\nSitemap: ${INDEX}\n`, sitemaps }));

  await run(home, seams);

  const childFetches = fetched().filter((u) => /\/sitemap-\d+\.xml$/.test(u));
  assert.deepEqual([...new Set(childFetches)], children.slice(0, 50));
});

test('the Russian head of a clean run — проверено 5 страниц: 0 блокируют индексацию · сайт: 0 проблем · пока ничего · ничего не нужно', async (t) => {
  const home = await tempHome(t);
  await seed(home, { pages: FIVE_SURFACE });

  const result = await run(home, makeSeams(siteScript({ pages: fiveGood() })).seams);

  assert.equal(result.status, 'ok');
  const md = await readFile(result.reportPath, 'utf8');
  assert.equal(lineStartingWith(md, '**Что произошло:** '), '**Что произошло:** проверено 5 страниц: 0 блокируют индексацию · сайт: 0 проблем');
  assert.equal(lineStartingWith(md, '**Что предлагаю:** '), '**Что предлагаю:** пока ничего');
  assert.equal(lineStartingWith(md, '**Что нужно от тебя:** '), '**Что нужно от тебя:** ничего не нужно');
  assert.equal(md.split('\n').includes('## Исправления'), false);
});

// One item per problem across pages, not one per page per check; the missing canonical is no longer a fix.
test('with blocking findings the head counts them and ## Исправления numbers one item per problem', async (t) => {
  const home = await tempHome(t);
  await seed(home, { pages: FIVE_SURFACE });

  const result = await run(home, makeSeams(siteScript({ pages: fiveWithTwoBlocking() })).seams);

  assert.equal(result.status, 'blocked');
  const md = await readFile(result.reportPath, 'utf8');
  assert.equal(lineStartingWith(md, '**Что произошло:** '), '**Что произошло:** проверено 5 страниц: 2 блокируют индексацию · сайт: 0 проблем');
  // robots_noindex on /c and /d, useful_text on /c → 2 items.
  assert.equal(lineStartingWith(md, '**Что предлагаю:** '), '**Что предлагаю:** 2 исправления — см. «Исправления»');
  // A blocking problem is named in the head and asks for the owner's word, never «ничего не нужно».
  assert.equal(lineStartingWith(md, '**Что нужно от тебя:** '),
    '**Что нужно от тебя:** скажи, исправлять ли то, что блокирует индексацию: страница закрыта от индексации (noindex или robots.txt); в исходном HTML меньше 200 знаков текста');
  const items = section(md, '## Исправления').filter((l) => /^\d+\. /.test(l));
  assert.deepEqual(items, [
    '1. страница закрыта от индексации (noindex или robots.txt) (`robots_noindex`): 2 страницы — `/c`, `/d`',
    '2. в исходном HTML меньше 200 знаков текста (`useful_text`): 1 страница — `/c`',
  ]);
});

// Example Trading (stranger test, 2026-11-29): the head said «What I need from you: nothing» above a
// blocking canonical fix. Every blocking problem, page or site, is named in the head.
test('the head names every blocking problem and asks whether to fix it; site problems count too', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: EN_CONFIG });
  const pages = { [HOME_URL]: pageHtml(`${ORIGIN}/elsewhere`) };

  const result = await run(home, makeSeams(siteScript({ pages, probe: 200 })).seams);

  assert.equal(result.status, 'blocked');
  const md = await readFile(result.reportPath, 'utf8');
  assert.equal(lineStartingWith(md, '**What I need from you:** '),
    '**What I need from you:** say whether to fix what blocks indexing: the canonical does not point to the page itself; non-existent URLs answer 200 (soft-404)');

  // More than three problems: the first three by the Fixes order, then +N.
  const many = await tempHome(t);
  await seed(many, { config: EN_CONFIG, pages: FIVE_SURFACE });
  const robots = `User-agent: OAI-SearchBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`;
  const worst = { ...fiveWithTwoBlocking(), [HOME_URL]: pageHtml(`${ORIGIN}/elsewhere`) };
  const second = await run(many, makeSeams(siteScript({ pages: worst, probe: 200, robots })).seams);
  const need = lineStartingWith(await readFile(second.reportPath, 'utf8'), '**What I need from you:** ');
  assert.match(need, /^\*\*What I need from you:\*\* say whether to fix what blocks indexing: [^;]+; [^;]+; [^;]+ \+\d+$/, need);
});

test('the English head mirrors the track report labels', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: EN_CONFIG, pages: FIVE_SURFACE });

  const result = await run(home, makeSeams(siteScript({ pages: fiveGood() })).seams);

  const md = await readFile(result.reportPath, 'utf8');
  assert.match(lineStartingWith(md, '**What happened:** '), /5/);
  assert.equal(lineStartingWith(md, '**What I propose:** '), '**What I propose:** nothing yet');
  assert.equal(lineStartingWith(md, '**What I need from you:** '), '**What I need from you:** nothing');
});

test('the report goes to reports/2026-10-13-audit.md and one audit line is appended to the log', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { pages: FIVE_SURFACE });

  const result = await run(home, makeSeams(siteScript({ pages: fiveWithTwoBlocking() })).seams);

  assert.equal(result.reportPath, path.join(ws, 'reports', REPORT_NAME));
  assert.deepEqual(await listReports(ws), [REPORT_NAME]);
  const entries = (await readFile(path.join(ws, 'log.md'), 'utf8')).split('\n').filter((l) => l.startsWith('- '));
  assert.deepEqual(entries, [
    '- 2026-10-13 09:00 UTC · audit · отчёт reports/2026-10-13-audit.md · страниц 5 · блокируют 2 · сайт 0',
  ]);
});

test('CLI without --site exits 2 and prints usage to stderr', async (t) => {
  const home = await tempHome(t);

  const { code, stderr, stdout } = await runCli([], await cliEnv(home));

  assert.equal(code, 2);
  assert.match(stderr, /usage/i);
  assert.match(stderr, /--site/);
  assert.equal(stdout, '');
});

test('CLI with no config exits 1 and prints AUDIT_NO_CONFIG: <message> on stderr', async (t) => {
  const home = await tempHome(t);

  const { code, stderr } = await runCli(['--site', SITE], await cliEnv(home));

  assert.equal(code, 1);
  assert.match(stderr, /^AUDIT_NO_CONFIG: .+/m);
  assert.ok(stderr.includes(path.join(wsDir(home), 'config.json')));
});

// The CLI uses the default seams, so its success path is driven with an origin
// the fetcher policy refuses before any resolve or socket (`.test`): every
// target refuses → status blocked → exit 3, with a report written.
test('CLI --site --url writes the report, prints its path then the head, and exits 3 when blocked', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: { origin: 'https://cards.test', ui_locale: 'ru' } });

  const { code, stdout } = await runCli(['--site', SITE, '--url', 'https://cards.test/x'], await cliEnv(home));

  assert.equal(code, 3, 'a written report with something blocking exits 3, not 1');
  const out = stdout.split('\n');
  const reportPath = out[0];
  assert.equal(path.dirname(reportPath), path.join(wsDir(home), 'reports'));
  assert.match(path.basename(reportPath), /^\d{4}-\d{2}-\d{2}-audit\.md$/);
  assert.equal(await exists(reportPath), true);
  const md = await readFile(reportPath, 'utf8');
  const happened = lineStartingWith(md, '**Что произошло:** ');
  assert.ok(out.slice(1).includes(happened), 'stdout carries the report head');
  assert.equal(pagesTable(md, 'не проверено').length, 1, '--url replaces the default targets');
});

// ─── Edge cases ───

// Example Trading (stranger test, 2026-11-29): the home page `https://trading.example.com/` with canonical
// `https://trading.example.com` was reported as blocked and written to audit.json as such.
test('a home page whose canonical drops the root slash is fine: no fix, no blocking entry in audit.json', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: EN_CONFIG });

  const result = await run(home, makeSeams(siteScript({ pages: { [HOME_URL]: pageHtml(ORIGIN) } })).seams);

  assert.equal(result.status, 'ok');
  assert.deepEqual(result.pages, [{ url: HOME_URL, blocked: false, fails: [], unknown: [] }]);
  const state = JSON.parse(await readFile(path.join(ws, 'audit.json'), 'utf8'));
  assert.deepEqual(state.pages[HOME_URL].blocked, []);
  const md = await readFile(result.reportPath, 'utf8');
  assert.equal(md.split('\n').includes('## Fixes'), false, md);
});

test('with no pages.json the only target is the home page', async (t) => {
  const home = await tempHome(t);
  await seed(home); // config only

  const result = await run(home, makeSeams(siteScript()).seams);

  assert.deepEqual(result.pages, [{ url: HOME_URL, blocked: false, fails: [], unknown: [] }]);
  assert.equal(result.status, 'ok');
});

test('with no robots.txt (404) everything is open — robots.txt нет — всё открыто / no robots.txt — everything open', async (t) => {
  const homeRu = await tempHome(t);
  await seed(homeRu);
  const { seams, fetched } = makeSeams(siteScript({ robots: null }));

  const ru = await run(homeRu, seams);

  const md = await readFile(ru.reportPath, 'utf8');
  assert.ok(md.includes('robots.txt нет — всё открыто'));
  assert.doesNotMatch(md, /не может читать/);
  assert.doesNotMatch(md, /закрыт — это выбор владельца/);
  assert.ok(fetched().includes(SITEMAP_URL), 'the default sitemap candidate is fetched');
  assert.equal(ru.status, 'ok');

  const homeEn = await tempHome(t);
  await seed(homeEn, { config: EN_CONFIG });
  const en = await run(homeEn, makeSeams(siteScript({ robots: null })).seams);
  assert.ok((await readFile(en.reportPath, 'utf8')).includes('no robots.txt — everything open'));
});

// A page without JSON-LD now passes json_ld, so the unknown here comes from an
// unreadable robots.txt (503): robots_noindex cannot be decided for a page with no robots meta.
test('a page whose only non-pass checks are unknown reads в порядке with «не проверено» filled, never blocking', async (t) => {
  const home = await tempHome(t);
  await seed(home);
  const script = siteScript();
  script[ROBOTS_URL] = { status: 503, body: 'unavailable' };

  const result = await run(home, makeSeams(script).seams);

  assert.deepEqual(result.pages, [{ url: HOME_URL, blocked: false, fails: [], unknown: ['robots_noindex'] }]);
  assert.equal(result.status, 'ok');
  const row = rowFor(pagesTable(await readFile(result.reportPath, 'utf8'), 'не проверено'), HOME_URL);
  assert.equal(row[1], 'в порядке');
  assert.ok(isFilled(row[3]), 'the «не проверено» column is filled');
});

// ─── Error cases ───

test('with no config.json the run rejects with AUDIT_NO_CONFIG naming the path, and writes no report or log', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: null });
  const configPath = path.join(ws, 'config.json');

  await assert.rejects(
    async () => run(home, makeSeams(siteScript()).seams),
    (err) => err.code === 'AUDIT_NO_CONFIG' && err.message.includes(configPath),
  );
  assert.deepEqual(await listReports(ws), []);
  assert.equal(await exists(path.join(ws, 'log.md')), false);
});

test('a config with no origin rejects with AUDIT_NO_CONFIG naming the path, and writes no report or log', async (t) => {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { ui_locale: 'ru' } });
  const configPath = path.join(ws, 'config.json');

  await assert.rejects(
    async () => run(home, makeSeams(siteScript()).seams),
    (err) => err.code === 'AUDIT_NO_CONFIG' && err.message.includes(configPath),
  );
  assert.deepEqual(await listReports(ws), []);
  assert.equal(await exists(path.join(ws, 'log.md')), false);
});

// ═══ Audit fixes ═══

const MiB = 1024 * 1024;
const SITEMAP_CAP = 52428800; // 50 MiB
const SPACE_MiB = new Uint8Array(MiB).fill(0x20);

// A urlset streamed as exactly `total` bytes: the head with its <url> entries,
// space padding (every chunk a view of one shared 1 MiB buffer) and the
// closing tag. The test never allocates the 50 MiB itself; the fetcher does,
// at its cap, because truncation can only happen at the policy cap.
function paddedUrlset(total, urls = [HOME_URL]) {
  const enc = new TextEncoder();
  const head = enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    + urls.map((u) => `<url><loc>${u}</loc></url>`).join(''));
  const foot = enc.encode('</urlset>\n');
  const chunks = [head];
  for (let pad = total - head.length - foot.length; pad > 0; pad -= MiB) {
    chunks.push(pad >= MiB ? SPACE_MiB : SPACE_MiB.subarray(0, pad));
  }
  chunks.push(foot);
  assert.equal(chunks.reduce((n, c) => n + c.length, 0), total, 'the fixture stream has the declared length');
  return chunks;
}

const streamed = (total) => ({ status: 200, bytes: paddedUrlset(total), content_type: 'application/xml' });

// The ## Карты сайта / ## Sitemaps list items, trimmed.
function sitemapItems(md, heading) {
  return section(md, heading).map((l) => l.trim()).filter((l) => l.startsWith('- '));
}

const firstUrl = (line) => (line.match(/[a-z]+:\/\/[^\s`,;)\]>]+/) ?? [null])[0];

// Every list item whose first URL is `url` (the sitemap the line is about).
const itemsFor = (items, url) => items.filter((l) => firstUrl(l) === url);

function oneItemFor(items, url) {
  const hits = itemsFor(items, url);
  assert.equal(hits.length, 1, `expected exactly one sitemap item for ${url}, got ${hits.length}`);
  return hits[0];
}

// A sitemap line plus any indented continuation lines under it.
function sitemapBlock(md, heading, url) {
  const lines = section(md, heading);
  const start = lines.findIndex((l) => l.trim().startsWith('- ') && firstUrl(l.trim()) === url);
  assert.notEqual(start, -1, `no sitemap item for ${url}`);
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length && /^\s+\S/.test(lines[i]); i += 1) block.push(lines[i]);
  return block.join('\n');
}

const fixLines = (md, heading) => section(md, heading)
  .filter((l) => /^\d+\. /.test(l))
  .map((l) => l.replace(/^\d+\. /, '').replaceAll('`', ''));

const matrixPaths = (result) => [...new Set(result.site.robots.matrix.map((m) => m.path))];

const spyEngine = (calls) => (input) => { calls.push(input); return auditPage(input); };

const tickImmediate = () => new Promise((resolve) => setImmediate(resolve));

describe('audit fixes', () => {
  // ─── large sitemaps ───

  test('a sitemap of exactly 52428800 bytes (the 50 MiB max_body_bytes) is read whole — ok, entries listed', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const script = siteScript();
    script[SITEMAP_URL] = streamed(SITEMAP_CAP);

    const result = await run(home, makeSeams(script).seams);

    const sm = result.site.sitemaps.find((s) => s.url === SITEMAP_URL);
    assert.equal(sm.status, 'ok', 'at the cap the body is not truncated (the 8 MiB cap would cut the closing tag)');
    assert.deepEqual(sm.entries.map((e) => e.url), [HOME_URL]);
    const md = await readFile(result.reportPath, 'utf8');
    assert.match(oneItemFor(sitemapItems(md, '## Карты сайта'), SITEMAP_URL), /в порядке · 1 адрес$/);
  });

  test('a sitemap stream one byte past 50 MiB is too_large — не проверено — больше 50 МБ — and not a site problem', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const script = siteScript();
    script[SITEMAP_URL] = streamed(SITEMAP_CAP + 1);

    const result = await run(home, makeSeams(script).seams);

    const sm = result.site.sitemaps.find((s) => s.url === SITEMAP_URL);
    assert.equal(sm.status, 'too_large');
    assert.equal(result.status, 'ok', 'an unchecked sitemap blocks nothing');
    const md = await readFile(result.reportPath, 'utf8');
    assert.match(oneItemFor(sitemapItems(md, '## Карты сайта'), SITEMAP_URL), /не проверено — больше 50 МБ$/);
    assert.ok(lineStartingWith(md, '**Что произошло:** ').includes(' · сайт: 0 проблем'), 'not counted as a site problem');
    assert.equal(md.split('\n').includes('## Исправления'), false, 'no fix item for an unchecked sitemap');
  });

  // The fetcher reads timeout_ms only through its setTimeout; the transport
  // sees the AbortSignal. With mocked setTimeout the deadline is observable
  // exactly: still live at 29 999 ms, aborted at 30 000 ms.
  test('sitemap requests use timeout_ms 30000 — the request is still live at 29999 ms and aborted at 30000 ms', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const home = await tempHome(t);
    await seed(home);
    const script = siteScript();
    script[SITEMAP_URL] = { status: 200, pending: true };
    const { seams, log } = makeSeams(script);

    const pending = run(home, seams);
    const sitemapRequest = () => log.find((entry) => entry.url === SITEMAP_URL);
    for (let i = 0; i < 5000 && !sitemapRequest(); i += 1) await tickImmediate();
    assert.ok(sitemapRequest(), 'the sitemap request reached the transport');

    t.mock.timers.tick(29_999);
    assert.equal(sitemapRequest().signal.aborted, false, 'the sitemap deadline is not the 10 000 ms page default');
    t.mock.timers.tick(1);
    assert.equal(sitemapRequest().signal.aborted, true, 'the sitemap deadline is 30 000 ms');

    const result = await pending;
    assert.notEqual(result.site.sitemaps.find((s) => s.url === SITEMAP_URL).status, 'ok');
  });

  // ─── one robots.txt read per run ───

  test('robots.txt is fetched exactly once per run, before the pages, and every page input gets its text', async (t) => {
    const home = await tempHome(t);
    await seed(home, { pages: FIVE_SURFACE });
    const { seams, fetched } = makeSeams(siteScript({ pages: fiveGood() }));
    const calls = [];

    const result = await run(home, seams, { auditEngine: spyEngine(calls) });

    const urls = fetched();
    assert.equal(urls.filter((u) => u === ROBOTS_URL).length, 1, 'one robots.txt request at the transport');
    assert.ok(urls.indexOf(ROBOTS_URL) < urls.indexOf(HOME_URL), 'robots.txt is read before the first page');
    const pageInputs = calls.slice(1); // calls[0] is the control page
    assert.deepEqual(pageInputs.map((c) => c.url), [HOME_URL, ...FIVE]);
    assert.deepEqual(pageInputs.map((c) => c.robots_txt), Array(5).fill(ROBOTS_OK));
    assert.equal(result.status, 'ok');
  });

  test('a 404 robots.txt gives every page robots_txt "" (all open), so a clean page has unknown: []', async (t) => {
    const home = await tempHome(t);
    await seed(home, { pages: FIVE_SURFACE });
    const { seams, fetched } = makeSeams(siteScript({ robots: null, pages: fiveGood() }));
    const calls = [];

    const result = await run(home, seams, { auditEngine: spyEngine(calls) });

    assert.equal(fetched().filter((u) => u === ROBOTS_URL).length, 1);
    assert.deepEqual(calls.slice(1).map((c) => c.robots_txt), Array(5).fill(''));
    assert.deepEqual(pageOf(result, HOME_URL), { url: HOME_URL, blocked: false, fails: [], unknown: [] });
    const md = await readFile(result.reportPath, 'utf8');
    assert.equal(rowFor(pagesTable(md, 'не проверено'), HOME_URL)[3], '—', 'robots_noindex is no longer «не проверено»');
    assert.ok(md.includes('robots.txt нет — всё открыто'));
    assert.equal(result.status, 'ok');
  });

  test('an unreadable robots.txt (503, or refused) gives every page robots_txt null and is still read once', async (t) => {
    for (const variant of ['503', 'refused']) {
      const home = await tempHome(t);
      await seed(home, { pages: FIVE_SURFACE });
      const script = siteScript({ pages: fiveGood() });
      if (variant === '503') script[ROBOTS_URL] = { status: 503, body: 'unavailable' };
      else delete script[ROBOTS_URL]; // the transport throws → the fetcher refuses (IO)
      const { seams, fetched } = makeSeams(script);
      const calls = [];

      const result = await run(home, seams, { auditEngine: spyEngine(calls) });

      assert.equal(fetched().filter((u) => u === ROBOTS_URL).length, 1, `${variant}: one robots.txt request`);
      assert.deepEqual(calls.slice(1).map((c) => c.robots_txt), Array(5).fill(null), `${variant}: robots_txt null`);
      assert.deepEqual(pageOf(result, HOME_URL).unknown, ['robots_noindex'], `${variant}: the page check stays unknown`);
      assert.equal(result.site.robots.status, 'unknown');
    }
  });

  // ─── unknown site checks are named ───

  test('robots.txt unreadable, soft-404 unknown and a too_large sitemap are named in order in the head and the need', async (t) => {
    const home = await tempHome(t);
    await seed(home, { pages: FIVE_SURFACE });
    const script = siteScript({ probe: 503, pages: fiveGood() });
    script[ROBOTS_URL] = { status: 503, body: 'unavailable' };
    script[SITEMAP_URL] = streamed(SITEMAP_CAP + 1); // robots unread → the default /sitemap.xml candidate

    const result = await run(home, makeSeams(script).seams);

    assert.equal(result.status, 'ok');
    const md = await readFile(result.reportPath, 'utf8');
    assert.equal(lineStartingWith(md, '**Что произошло:** '),
      '**Что произошло:** проверено 5 страниц: 0 блокируют индексацию · сайт: 0 проблем · не проверено: robots.txt, soft-404, карта сайта');
    assert.equal(lineStartingWith(md, '**Что нужно от тебя:** '),
      '**Что нужно от тебя:** не удалось проверить: robots.txt, soft-404, карта сайта — повтори аудит позже');
  });

  test('the English head and need read not checked: robots.txt, soft-404, sitemap / could not check: … — run the audit again later', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: EN_CONFIG, pages: FIVE_SURFACE });
    const script = siteScript({ probe: 503, pages: fiveGood() });
    script[ROBOTS_URL] = { status: 503, body: 'unavailable' };
    script[SITEMAP_URL] = streamed(SITEMAP_CAP + 1);

    const result = await run(home, makeSeams(script).seams);

    const md = await readFile(result.reportPath, 'utf8');
    assert.ok(lineStartingWith(md, '**What happened:** ').endsWith(' · site: 0 issues · not checked: robots.txt, soft-404, sitemap'));
    assert.equal(lineStartingWith(md, '**What I need from you:** '),
      '**What I need from you:** could not check: robots.txt, soft-404, sitemap — run the audit again later');
    assert.match(oneItemFor(sitemapItems(md, '## Sitemaps'), SITEMAP_URL), /not checked — over 50 MB$/);
  });

  test('a refused robots.txt alone is named — не проверено: robots.txt — while a clean run keeps its head unchanged', async (t) => {
    const home = await tempHome(t);
    await seed(home, { pages: FIVE_SURFACE });
    const script = siteScript({ pages: fiveGood() });
    delete script[ROBOTS_URL];

    const result = await run(home, makeSeams(script).seams);

    const md = await readFile(result.reportPath, 'utf8');
    assert.equal(lineStartingWith(md, '**Что произошло:** '),
      '**Что произошло:** проверено 5 страниц: 0 блокируют индексацию · сайт: 0 проблем · не проверено: robots.txt');
    assert.equal(lineStartingWith(md, '**Что нужно от тебя:** '),
      '**Что нужно от тебя:** не удалось проверить: robots.txt — повтори аудит позже');

    // Positive control: robots.txt 404 is "everything open", not unknown.
    const clean = await tempHome(t);
    await seed(clean, { pages: FIVE_SURFACE });
    const ok = await run(clean, makeSeams(siteScript({ robots: null, pages: fiveGood() })).seams);
    const okMd = await readFile(ok.reportPath, 'utf8');
    assert.equal(lineStartingWith(okMd, '**Что произошло:** '), '**Что произошло:** проверено 5 страниц: 0 блокируют индексацию · сайт: 0 проблем');
    assert.equal(lineStartingWith(okMd, '**Что нужно от тебя:** '), '**Что нужно от тебя:** ничего не нужно');
  });

  // ─── robots matrix paths ───

  const SURFACE_DIR = 'content/posts';
  const INVENTORY = { origin: ORIGIN, defaultLocale: 'ru', surfaces: [{ dir: SURFACE_DIR, count: 4 }] };

  async function seedInventory(home, rows, inventory = INVENTORY) {
    const ws = await seed(home, { pages: rows });
    if (inventory !== null) await writeFile(path.join(ws, 'inventory.json'), JSON.stringify(inventory, null, 2));
    return Object.fromEntries([HOME_URL, ...rows.filter((r) => r.url).map((r) => r.url)].map((u) => [u, pageHtml(u)]));
  }

  test('the matrix checks / plus the first row under surfaces[0].dir + "/" whose locale is the defaultLocale', async (t) => {
    const home = await tempHome(t);
    const rows = [
      { url: `${ORIGIN}/about`, surface: true, file: 'content/pages/about.md', locale: null }, // first surface row: other dir
      { url: `${ORIGIN}/posts-old/x`, surface: true, file: 'content/posts-old/x.md', locale: 'ru' }, // prefix without "/"
      { url: `${ORIGIN}/en/posts/b`, surface: true, file: 'content/posts/b.en.md', locale: 'en' }, // wrong locale
      { url: `${ORIGIN}/posts/c`, surface: true, file: 'content/posts/c.md', locale: 'ru' }, // ← the main surface
      { url: `${ORIGIN}/posts/d`, surface: true, file: 'content/posts/d.md', locale: null },
    ];
    const pages = await seedInventory(home, rows);

    const result = await run(home, makeSeams(siteScript({ pages })).seams);

    assert.deepEqual(matrixPaths(result), ['/', '/posts/c']);
  });

  test('a row with locale null under the surface dir qualifies', async (t) => {
    const home = await tempHome(t);
    const rows = [
      { url: `${ORIGIN}/about`, surface: true, file: 'content/pages/about.md', locale: null },
      { url: `${ORIGIN}/en/posts/b`, surface: true, file: 'content/posts/b.en.md', locale: 'en' },
      { url: `${ORIGIN}/posts/d`, surface: true, file: 'content/posts/d.md', locale: null },
    ];
    const pages = await seedInventory(home, rows);

    const result = await run(home, makeSeams(siteScript({ pages })).seams);

    assert.deepEqual(matrixPaths(result), ['/', '/posts/d']);
  });

  test('with no qualifying row the first surface: true row is used; with no surface row only / is checked', async (t) => {
    const fallback = await tempHome(t);
    const rows = [
      { url: `${ORIGIN}/pricing`, surface: false, file: 'pages/pricing.md', locale: 'ru' }, // not a surface row
      { url: `${ORIGIN}/en/posts/b`, surface: true, file: 'content/posts/b.en.md', locale: 'en' },
      { url: `${ORIGIN}/blog/x`, surface: true, file: 'blog/x.md', locale: null },
    ];
    const pages = await seedInventory(fallback, [rows[1], rows[2]], { ...INVENTORY, surfaces: [{ dir: 'content/articles', count: 2 }] });
    const result = await run(fallback, makeSeams(siteScript({ pages })).seams);
    assert.deepEqual(matrixPaths(result), ['/', '/en/posts/b']);

    const none = await tempHome(t);
    const nonePages = await seedInventory(none, [rows[0]]);
    const bare = await run(none, makeSeams(siteScript({ pages: nonePages })).seams);
    assert.deepEqual(matrixPaths(bare), ['/']);
  });

  // ─── sitemap limits ───

  test('at most 10 sitemap candidates are taken from robots.txt', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const maps = Array.from({ length: 12 }, (_, i) => `${ORIGIN}/sitemap-${i + 1}.xml`);
    const robots = `User-agent: *\nAllow: /\n${maps.map((m) => `Sitemap: ${m}`).join('\n')}\n`;
    const { seams, fetched } = makeSeams(siteScript({ robots, sitemaps: Object.fromEntries(maps.map((m) => [m, urlset([HOME_URL])])) }));

    await run(home, seams);

    const smFetches = fetched().filter((u) => /\/sitemap-\d+\.xml$/.test(u));
    assert.deepEqual(smFetches, maps.slice(0, 10));
  });

  test('at most 60 sitemap fetches per run; the rest are listed once as пропущено — лимит 60 карт / skipped — 60-sitemap limit', async (t) => {
    const idx = [1, 2].map((n) => `${ORIGIN}/sm-index-${n}.xml`);
    const kids = idx.map((_, n) => Array.from({ length: 50 }, (__, i) => `${ORIGIN}/sm-${n + 1}-${i + 1}.xml`));
    const all = [idx[0], ...kids[0], idx[1], ...kids[1]];
    const sitemaps = { [idx[0]]: sitemapIndex(kids[0]), [idx[1]]: sitemapIndex(kids[1]) };
    for (const k of [...kids[0], ...kids[1]]) sitemaps[k] = urlset([HOME_URL]);
    const robots = `User-agent: *\nAllow: /\nSitemap: ${idx[0]}\nSitemap: ${idx[1]}\n`;

    for (const [config, heading, label] of [
      [RU_CONFIG, '## Карты сайта', 'пропущено — лимит 60 карт'],
      [EN_CONFIG, '## Sitemaps', 'skipped — 60-sitemap limit'],
    ]) {
      const home = await tempHome(t);
      await seed(home, { config });
      const { seams, fetched } = makeSeams(siteScript({ robots, sitemaps }));

      const result = await run(home, seams);

      const smFetches = fetched().filter((u) => /\/sm-[\w-]+\.xml$/.test(u));
      assert.equal(smFetches.length, 60, 'exactly 60 sitemap fetches');
      assert.equal(new Set(smFetches).size, 60, 'no sitemap fetched twice');
      const items = sitemapItems(await readFile(result.reportPath, 'utf8'), heading);
      const skipped = [];
      for (const url of all) {
        const line = oneItemFor(items, url);
        if (smFetches.includes(url)) assert.equal(line.endsWith(label), false, `${url} was fetched, not skipped`);
        else {
          assert.ok(line.endsWith(label), `${url} is listed as skipped`);
          skipped.push(url);
        }
      }
      assert.equal(skipped.length, 42);
    }
  });

  test('a URL is fetched and listed at most once — a child named in robots.txt first, and two indexes sharing a child', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const CHILD = `${ORIGIN}/sm-child.xml`;
    const X = `${ORIGIN}/sm-x.xml`;
    const Y = `${ORIGIN}/sm-y.xml`;
    const A = `${ORIGIN}/sm-index-a.xml`;
    const B = `${ORIGIN}/sm-index-b.xml`;
    const { seams, fetched } = makeSeams(siteScript({
      robots: `User-agent: *\nAllow: /\nSitemap: ${CHILD}\nSitemap: ${A}\nSitemap: ${B}\n`,
      sitemaps: {
        [A]: sitemapIndex([CHILD, X]),
        [B]: sitemapIndex([X, Y]),
        [CHILD]: urlset([HOME_URL]),
        [X]: urlset([HOME_URL]),
        [Y]: urlset([HOME_URL]),
      },
    }));

    const result = await run(home, seams);

    for (const url of [CHILD, X, Y, A, B]) assert.equal(fetched().filter((u) => u === url).length, 1, `${url} fetched once`);
    assert.deepEqual(result.site.sitemaps.map((s) => s.url).filter((u) => u === X), [X], 'site.sitemaps lists X once');
    const items = sitemapItems(await readFile(result.reportPath, 'utf8'), '## Карты сайта');
    for (const url of [CHILD, X, Y, A, B]) oneItemFor(items, url);
  });

  // ─── rejected entries and capped indexes ───

  test('rejected entries read as a count per reason, then at most 10 example URLs and +N', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const SM = `${ORIGIN}/sitemap-rejects.xml`;
    const offOrigin = 'abcdefghijkl'.split('').map((c) => `https://evil.example/c-${c}`); // 12 cross_origin
    const malformed = 'abc'.split('').map((c) => `ftp://cards.example.com/m-${c}`); // 3 malformed
    const { seams } = makeSeams(siteScript({
      robots: `User-agent: *\nAllow: /\nSitemap: ${SM}\n`,
      sitemaps: { [SM]: urlset([HOME_URL, ...offOrigin, ...malformed]) },
    }));

    const result = await run(home, seams);

    assert.equal(result.site.sitemaps.find((s) => s.url === SM).rejected.length, 15);
    const block = sitemapBlock(await readFile(result.reportPath, 'utf8'), '## Карты сайта', SM);
    assert.equal(block.split('другой домен').length - 1, 1, 'the cross_origin reason is named once, not per URL');
    assert.equal(block.split('неверный адрес').length - 1, 1, 'the malformed reason is named once, not per URL');
    assert.match(block, /другой домен\D{0,4}12(?!\d)|(?<!\d)12\D{0,4}другой домен/);
    assert.match(block, /неверный адрес\D{0,4}3(?!\d)|(?<!\d)3\D{0,4}неверный адрес/);
    const examples = [...offOrigin, ...malformed].filter((u) => block.includes(u));
    assert.equal(examples.length, 10, 'ten example URLs');
    assert.match(block, /\+5(?!\d)/, '+N names the rest');
  });

  test('an index over the cap reads индекс · 50 из 120 карт / index · 50 of 120 sitemaps', async (t) => {
    const INDEX = `${ORIGIN}/sitemap_index.xml`;
    const children = Array.from({ length: 120 }, (_, i) => `${ORIGIN}/sitemap-${i + 1}.xml`);
    const sitemaps = { [INDEX]: sitemapIndex(children) };
    for (const child of children) sitemaps[child] = urlset([HOME_URL]);
    const robots = `User-agent: *\nAllow: /\nSitemap: ${INDEX}\n`;

    for (const [config, heading, text] of [
      [RU_CONFIG, '## Карты сайта', 'индекс · 50 из 120 карт'],
      [EN_CONFIG, '## Sitemaps', 'index · 50 of 120 sitemaps'],
    ]) {
      const home = await tempHome(t);
      await seed(home, { config });
      const { seams, fetched } = makeSeams(siteScript({ robots, sitemaps }));

      const result = await run(home, seams);

      assert.equal(fetched().filter((u) => /\/sitemap-\d+\.xml$/.test(u)).length, 50);
      assert.ok(oneItemFor(sitemapItems(await readFile(result.reportPath, 'utf8'), heading), INDEX).includes(text));
    }
  });

  // ─── report file names ───

  test('same-date re-runs write -audit-2.md then -audit-3.md, never overwrite, and the log names each file', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home, { pages: FIVE_SURFACE });

    const first = await run(home, makeSeams(siteScript({ pages: fiveGood() })).seams);
    const firstMd = await readFile(first.reportPath, 'utf8');
    const second = await run(home, makeSeams(siteScript({ pages: fiveWithTwoBlocking() })).seams);
    const third = await run(home, makeSeams(siteScript({ pages: fiveGood() })).seams);

    assert.deepEqual([first, second, third].map((r) => path.basename(r.reportPath)),
      ['2026-10-13-audit.md', '2026-10-13-audit-2.md', '2026-10-13-audit-3.md']);
    assert.deepEqual((await listReports(ws)).sort(), ['2026-10-13-audit-2.md', '2026-10-13-audit-3.md', '2026-10-13-audit.md']);
    assert.equal(await readFile(first.reportPath, 'utf8'), firstMd, 'the morning report is untouched');
    assert.ok((await readFile(second.reportPath, 'utf8')).includes('2 блокируют индексацию'));
    const entries = (await readFile(path.join(ws, 'log.md'), 'utf8')).split('\n').filter((l) => l.startsWith('- '));
    assert.equal(entries.length, 3);
    ['2026-10-13-audit.md', '2026-10-13-audit-2.md', '2026-10-13-audit-3.md'].forEach((name, i) => {
      assert.ok(entries[i].includes(`отчёт reports/${name} ·`), `log line ${i + 1} names ${name}`);
    });
  });

  test('the CLI prints the path of the file actually written on a same-date re-run', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: { origin: 'https://cards.test', ui_locale: 'ru' } });
    const env = await cliEnv(home);

    const one = await runCli(['--site', SITE, '--url', 'https://cards.test/x'], env);
    const two = await runCli(['--site', SITE, '--url', 'https://cards.test/x'], env);

    const firstPath = one.stdout.split('\n')[0];
    const secondPath = two.stdout.split('\n')[0];
    assert.match(path.basename(firstPath), /^\d{4}-\d{2}-\d{2}-audit\.md$/);
    assert.equal(secondPath, firstPath.replace(/-audit\.md$/, '-audit-2.md'));
    assert.equal(await exists(secondPath), true);
  });

  // ─── redirects ───

  const OLD = `${ORIGIN}/old-post`;
  const NEW = `${ORIGIN}/new-post`;
  const redirectScript = () => {
    const script = siteScript({ pages: { [HOME_URL]: pageHtml(HOME_URL), [NEW]: pageHtml(NEW) } });
    script[OLD] = { status: 301, location: NEW, body: '' };
    return script;
  };

  // One redirect item with its page count and `/old` → `/new` examples.
  test('a target whose final path differs is a hard failing redirect — cell /old-post → /new-post and the fix text', async (t) => {
    const home = await tempHome(t);
    await seed(home);

    const result = await run(home, makeSeams(redirectScript()).seams, { urls: [HOME_URL, OLD] });

    const page = pageOf(result, OLD);
    assert.equal(page.blocked, true);
    assert.deepEqual(page.fails, ['redirect']);
    assert.equal(result.status, 'blocked');
    const md = await readFile(result.reportPath, 'utf8');
    const rows = pagesTable(md, 'не проверено');
    const row = rows.find((r) => r[0].replaceAll('`', '') === '/old-post → /new-post');
    assert.ok(row, 'the page cell reads /old-post → /new-post');
    assert.equal(row[1], 'блокирует индексацию');
    assert.ok(row[2].includes('redirect'), 'redirect is a hard (blocking) check');
    const fixes = fixLines(md, '## Исправления');
    assert.equal(fixes.length, 1);
    assert.match(fixes[0], /^\S.* \(redirect\): 1 страница — \/old-post → \/new-post$/);
  });

  // The English redirect item reads <label> (`redirect`): 1 page — `/old-post` → `/new-post`.
  test('the English fix reads <label> (redirect): 1 page — /old-post → /new-post', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: EN_CONFIG });

    const result = await run(home, makeSeams(redirectScript()).seams, { urls: [OLD] });

    const fixes = fixLines(await readFile(result.reportPath, 'utf8'), '## Fixes');
    assert.equal(fixes.length, 1);
    assert.match(fixes[0], /^\S.* \(redirect\): 1 page — \/old-post → \/new-post$/);
  });

  test('trailing-slash-only redirects (both directions) are not a redirect failure; a path change in the same run is', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const ABOUT = `${ORIGIN}/about`;
    const TEAM = `${ORIGIN}/team/`;
    const script = redirectScript();
    script[`${ABOUT}/`] = { status: 200, body: pageHtml(`${ABOUT}/`) };
    script[`${ORIGIN}/team`] = { status: 200, body: pageHtml(`${ORIGIN}/team`) };
    script[ABOUT] = { status: 301, location: `${ABOUT}/`, body: '' };
    script[TEAM] = { status: 308, location: `${ORIGIN}/team`, body: '' };
    const { seams, fetched } = makeSeams(script);

    const result = await run(home, seams, { urls: [ABOUT, TEAM, OLD] });

    assert.ok(fetched().includes(`${ABOUT}/`) && fetched().includes(`${ORIGIN}/team`), 'both redirects were followed');
    for (const url of [ABOUT, TEAM]) {
      assert.equal(pageOf(result, url).blocked, false, `${url} is not blocked`);
      assert.deepEqual(pageOf(result, url).fails, [], `${url} has no failing check`);
    }
    assert.deepEqual(pageOf(result, OLD).fails, ['redirect'], 'positive control: /old-post → /new-post fails');
  });

  // ─── exit codes ───
  // (The blocked-run CLI test above exits 3.)

  test('AUDIT_NO_CONFIG exits 1 with CODE: message and empty stdout, distinct from a blocked run (3)', async (t) => {
    const missing = await tempHome(t);
    const failed = await runCli(['--site', SITE], await cliEnv(missing));
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /^AUDIT_NO_CONFIG: .+/m);
    assert.equal(failed.stdout, '');

    const blockedHome = await tempHome(t);
    await seed(blockedHome, { config: { origin: 'https://cards.test', ui_locale: 'ru' } });
    const blockedRun = await runCli(['--site', SITE, '--url', 'https://cards.test/x'], await cliEnv(blockedHome));
    assert.equal(blockedRun.code, 3, 'a blocked run with a written report is not a failed run');
    assert.notEqual(blockedRun.stdout, '');
  });

  test('AUDIT_CONTROL_FAILED still rejects (exit 1 path) and writes no report', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home);
    await assert.rejects(
      async () => run(home, makeSeams(siteScript()).seams, { auditEngine: lenientEngine([]) }),
      (err) => err.code === 'AUDIT_CONTROL_FAILED' && /control/.test(err.message),
    );
    assert.deepEqual(await listReports(ws), []);
  });

  // ─── the reference matches the code ───

  test('references/audit.md names exit codes 0/3/1/2, the не проверено head segment, the 50 MB limit, numbering and editorial title/h1', async () => {
    const doc = await readFile(path.join(REPO, 'references', 'audit.md'), 'utf8');
    const codeLines = (n) => doc.split('\n').filter((l) => new RegExp(`^\\s*(?:[-*]\\s*|\\|\\s*)\`?${n}\`?\\s*[:|—–-]`).test(l));
    const one = (n, re) => {
      const lines = codeLines(n);
      assert.ok(lines.length >= 1, `exit code ${n} is listed`);
      assert.ok(lines.some((l) => re.test(l)), `exit code ${n} reads ${re}`);
      return lines;
    };
    one(0, /nothing blocks/i);
    one(3, /block/i);
    const failed = one(1, /fail/i);
    assert.ok(failed.every((l) => !/block/i.test(l)), 'exit 1 no longer means "something blocks"');
    one(2, /usage/i);

    assert.match(doc, /не проверено: |not checked: /, 'the «не проверено» head segment');
    assert.match(doc, /50\s?(?:MiB|MB|МБ)/, 'the 50 MiB sitemap limit');
    assert.match(doc, /audit-2\.md/, 'the report numbering');

    const hardAt = doc.search(/\*\*Hard/);
    const editorialAt = doc.search(/\*\*Editorial/);
    assert.ok(hardAt !== -1 && editorialAt > hardAt, 'a Hard list, then an Editorial list');
    const hard = doc.slice(hardAt, editorialAt);
    const editorial = doc.slice(editorialAt).split(/\n\s*\n/)[0];
    assert.doesNotMatch(hard, /\btitle\b/i, 'title is not a hard check');
    assert.doesNotMatch(hard, /\bh1\b/i, 'h1 is not a hard check');
    assert.doesNotMatch(hard, /hreflang/i, 'hreflang is not a hard check in v1');
    assert.match(hard, /redirect/i, 'redirect is a hard check');
    assert.match(editorial, /\btitle\b/i);
    assert.match(editorial, /\bh1\b/i);
  });

  // ─── Edge cases ───

  test('robots.txt naming an index and one of its children fetches and lists the child once', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const INDEX = `${ORIGIN}/sitemap_index.xml`;
    const CHILD = `${ORIGIN}/sitemap-pages.xml`;
    const OTHER = `${ORIGIN}/sitemap-blog.xml`;
    const { seams, fetched } = makeSeams(siteScript({
      robots: `User-agent: *\nAllow: /\nSitemap: ${INDEX}\nSitemap: ${CHILD}\n`,
      sitemaps: { [INDEX]: sitemapIndex([CHILD, OTHER]), [CHILD]: urlset([HOME_URL]), [OTHER]: urlset([HOME_URL]) },
    }));

    const result = await run(home, seams);

    assert.equal(fetched().filter((u) => u === CHILD).length, 1);
    assert.equal(result.site.sitemaps.filter((s) => s.url === CHILD).length, 1);
    oneItemFor(sitemapItems(await readFile(result.reportPath, 'utf8'), '## Карты сайта'), CHILD);
  });

  test('only unknowns (robots 503, probe 503, clean home) → status ok and не проверено: robots.txt, soft-404', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const script = siteScript({ probe: 503 });
    script[ROBOTS_URL] = { status: 503, body: 'unavailable' };

    const result = await run(home, makeSeams(script).seams);

    assert.equal(result.status, 'ok');
    assert.equal(result.site.soft404, 'unknown');
    const md = await readFile(result.reportPath, 'utf8');
    assert.ok(lineStartingWith(md, '**Что произошло:** ').endsWith(' · сайт: 0 проблем · не проверено: robots.txt, soft-404'));
    assert.equal(lineStartingWith(md, '**Что нужно от тебя:** '),
      '**Что нужно от тебя:** не удалось проверить: robots.txt, soft-404 — повтори аудит позже');
  });

  // Regression guard: "keeps today's behaviour" — green before and after.
  test('a refused target keeps ошибка — <CODE>, не загружено: N in the head, no fix item, status blocked', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const OFF = 'https://other.example/page';

    const result = await run(home, makeSeams(siteScript()).seams, { urls: [HOME_URL, OFF] });

    assert.equal(result.status, 'blocked');
    const md = await readFile(result.reportPath, 'utf8');
    assert.equal(rowFor(pagesTable(md, 'не проверено'), OFF)[1], 'ошибка — POLICY');
    assert.equal(lineStartingWith(md, '**Что произошло:** '),
      '**Что произошло:** проверено 2 страницы: 0 блокируют индексацию · не загружено: 1 · сайт: 0 проблем');
    assert.equal(lineStartingWith(md, '**Что предлагаю:** '), '**Что предлагаю:** пока ничего');
    assert.equal(md.split('\n').includes('## Исправления'), false);
  });
});

// ─── The report: a representative sample and one fix per problem ───

// Every engine check in the engine's order, with its severity.
const ENGINE_CHECKS = [
  ['status', 'hard'], ['robots_noindex', 'hard'], ['canonical', 'hard'], ['title', 'editorial'],
  ['description', 'editorial'], ['h1', 'editorial'], ['useful_text', 'hard'], ['locale', 'editorial'],
  ['hreflang', 'editorial'], ['internal_links', 'editorial'], ['json_ld', 'hard'],
];

// An engine scripted per final URL: `fails` names the failing checks, all
// others pass. Unscripted URLs (the control page among them) go to the real engine.
function scriptedEngine(failsByUrl) {
  return (input) => {
    const fails = failsByUrl[input.url];
    if (fails === undefined) return auditPage(input);
    return {
      url: input.url,
      findings: ENGINE_CHECKS.map(([check, severity]) => ({
        check, status: fails.includes(check) ? 'fail' : 'pass', severity, expected: null, observed: null, detail: null,
      })),
      raw: null,
      rendered: null,
      raw_shell: false,
      json_ld: { server: [], rendered_only: [] },
      usable_text: { raw_chars: 0, rendered_chars: null },
    };
  };
}

// The numbered «Исправления» / «Fixes» items, backticks kept, numbers stripped.
function numberedFixes(md, heading) {
  const items = section(md, heading).filter((l) => /^\d+\. /.test(l));
  assert.deepEqual(items.map((l) => l.split('.')[0]), items.map((_, i) => String(i + 1)), 'the items are numbered 1..n');
  return items.map((l) => l.replace(/^\d+\. /, ''));
}

describe('audit report: sample, grouped fixes', () => {
  // ─── The default sample ───

  async function seedSample(home, rows, inventory, config = RU_CONFIG) {
    const ws = await seed(home, { config, pages: rows });
    if (inventory !== null) await writeFile(path.join(ws, 'inventory.json'), JSON.stringify(inventory, null, 2));
    return Object.fromEntries([HOME_URL, ...rows.filter((r) => r.url).map((r) => r.url)].map((u) => [u, pageHtml(u)]));
  }

  const sampled = (result) => result.pages.map((p) => pathOf(p.url));
  const pathOf = (url) => new URL(url).pathname;

  // The spec's own fixture: pages.json in URL order, so /de/… comes first.
  const ROWS_LOCALE = [
    { url: `${ORIGIN}/de/insights/a`, surface: true, file: 'content/insights/a.de.md', locale: 'de' },
    { url: `${ORIGIN}/insights/a`, surface: true, file: 'content/insights/a.md', locale: 'en' },
    { url: `${ORIGIN}/insights/b`, surface: true, file: 'content/insights/b.md', locale: 'en' },
    { url: `${ORIGIN}/insights/c`, surface: true, file: 'content/insights/c.md', locale: 'en' },
    { url: `${ORIGIN}/press/x`, surface: true, file: 'content/press/x.md', locale: 'en' },
    { url: `${ORIGIN}/press/y`, surface: true, file: 'content/press/y.md', locale: 'en' },
  ];
  const INVENTORY_LOCALE = {
    origin: ORIGIN, defaultLocale: 'en',
    surfaces: [{ dir: 'content/insights', count: 4 }, { dir: 'content/press', count: 2 }],
  };

  test('the default sample is home, then default-locale surface rows alternating between surfaces, cut to the limit', async (t) => {
    const home = await tempHome(t);
    const pages = await seedSample(home, ROWS_LOCALE, INVENTORY_LOCALE);

    const six = await run(home, makeSeams(siteScript({ pages })).seams, { limit: 6 });
    assert.deepEqual(sampled(six), ['/', '/insights/a', '/press/x', '/insights/b', '/press/y', '/insights/c']);

    const all = await run(home, makeSeams(siteScript({ pages })).seams);
    assert.deepEqual(sampled(all), ['/', '/insights/a', '/press/x', '/insights/b', '/press/y', '/insights/c', '/de/insights/a'],
      'the other-locale row comes after every default-locale row');
  });

  test('locale matching is case-insensitive and by primary subtag; rows with no surface or no file follow the surface rows of their group', async (t) => {
    const home = await tempHome(t);
    const rows = [
      { url: HOME_URL, surface: true, file: 'pages/index.md', locale: null }, // de-duplicated against home
      { url: `${ORIGIN}/about`, surface: true, file: 'pages/about.md', locale: null }, // no surface
      { url: `${ORIGIN}/blog/a`, surface: true, file: 'content/blog/a.md', locale: 'EN' },
      { url: `${ORIGIN}/blog/b`, surface: true, file: 'content/blog/b.md', locale: 'en-US' },
      { url: `${ORIGIN}/blog/c`, surface: true, file: 'content/blog/c.md', locale: 'es' },
      { url: `${ORIGIN}/blog/d`, surface: true, file: 'content/blog/d.md', locale: 'eng' }, // primary subtag eng ≠ en
      { url: `${ORIGIN}/docs-old/y`, surface: true, file: 'content/docs-old/y.md', locale: null }, // not under content/docs/
      { url: `${ORIGIN}/docs/x`, surface: true, file: 'content/docs/x.md', locale: 'en-gb' },
      { url: `${ORIGIN}/legacy`, surface: true, locale: null }, // no file: matches no surface, never throws
      { url: `${ORIGIN}/pt/docs/z`, surface: true, file: 'content/docs/z.pt.md', locale: 'pt' },
      { url: `${ORIGIN}/zz`, surface: false, file: 'content/blog/zz.md', locale: 'en' }, // not a surface row
    ];
    const pages = await seedSample(home, rows, {
      origin: ORIGIN, defaultLocale: 'en', surfaces: [{ dir: 'content/blog', count: 4 }, { dir: 'content/docs', count: 2 }],
    });

    const result = await run(home, makeSeams(siteScript({ pages })).seams);

    assert.deepEqual(sampled(result), [
      '/',
      '/blog/a', '/docs/x', '/blog/b', // default locale: surfaces alternating
      '/about', '/docs-old/y', '/legacy', // default locale: no surface, URL order
      '/blog/c', '/pt/docs/z', '/blog/d', // other locales: surfaces alternating
    ]);
  });

  test('without inventory.json, a defaultLocale or surfaces, the sample is home plus surface rows in URL order', async (t) => {
    const urlOrder = ['/', '/de/insights/a', '/insights/a', '/insights/b', '/insights/c', '/press/x', '/press/y'];
    const { defaultLocale, ...noLocale } = INVENTORY_LOCALE;
    const { surfaces, ...noSurfaces } = INVENTORY_LOCALE;
    for (const [inventory, why] of [[null, 'no inventory.json'], [noLocale, 'no defaultLocale'], [noSurfaces, 'no surfaces']]) {
      const home = await tempHome(t);
      const pages = await seedSample(home, ROWS_LOCALE, inventory);
      const result = await run(home, makeSeams(siteScript({ pages })).seams);
      assert.deepEqual(sampled(result), urlOrder, why);
    }

    // Positive control: the full inventory.json reorders the same rows.
    const home = await tempHome(t);
    const pages = await seedSample(home, ROWS_LOCALE, INVENTORY_LOCALE);
    const result = await run(home, makeSeams(siteScript({ pages })).seams);
    assert.deepEqual(sampled(result), ['/', '/insights/a', '/press/x', '/insights/b', '/press/y', '/insights/c', '/de/insights/a']);
  });

  test('explicit urls keep the order given, with no locale or surface reordering', async (t) => {
    const home = await tempHome(t);
    const pages = await seedSample(home, ROWS_LOCALE, INVENTORY_LOCALE);
    const given = [`${ORIGIN}/de/insights/a`, `${ORIGIN}/press/y`, `${ORIGIN}/insights/c`, `${ORIGIN}/insights/a`];

    const explicit = await run(home, makeSeams(siteScript({ pages })).seams, { urls: given });
    assert.deepEqual(sampled(explicit), ['/de/insights/a', '/press/y', '/insights/c', '/insights/a']);

    // Positive control: the same site without urls is reordered.
    const sample = await run(home, makeSeams(siteScript({ pages })).seams, { limit: 3 });
    assert.deepEqual(sampled(sample), ['/', '/insights/a', '/press/x']);
  });

  // ─── «Исправления»: one item per problem ───

  const R_OLD = `${ORIGIN}/old`;
  const R_NEW = `${ORIGIN}/new`;
  const P = (n) => `${ORIGIN}/p${n}`;
  const J = `${ORIGIN}/j`;
  const S = `${ORIGIN}/s`;
  // Audit order: the redirect, then json_ld, then five pages sharing problems, then status.
  const GROUPED_TARGETS = [R_OLD, J, P(1), P(2), P(3), P(4), P(5), S];
  const GROUPED_FAILS = {
    [R_NEW]: [],
    [J]: ['json_ld'],
    [P(1)]: ['robots_noindex', 'canonical', 'useful_text'],
    [P(2)]: ['robots_noindex', 'canonical', 'useful_text', 'title'],
    [P(3)]: ['robots_noindex', 'canonical', 'useful_text'],
    [P(4)]: ['robots_noindex', 'useful_text'],
    [P(5)]: ['robots_noindex', 'h1'],
    [S]: ['status'],
  };
  function groupedScript({ probe = 404 } = {}) {
    const urls = [HOME_URL, R_NEW, J, P(1), P(2), P(3), P(4), P(5), S];
    const script = siteScript({ probe, pages: Object.fromEntries(urls.map((u) => [u, pageHtml(u)])) });
    script[R_OLD] = { status: 301, location: R_NEW, body: '' };
    return script;
  }

  test('«Исправления» lists one item per problem with its page count and up to three examples, most pages first, then site problems', async (t) => {
    const home = await tempHome(t);
    await seed(home);

    const result = await run(home, makeSeams(groupedScript({ probe: 200 })).seams, {
      urls: GROUPED_TARGETS, auditEngine: scriptedEngine(GROUPED_FAILS),
    });

    const md = await readFile(result.reportPath, 'utf8');
    const items = numberedFixes(md, '## Исправления');
    assert.equal(items.length, 7);
    assert.deepEqual(items.slice(0, 5), [
      'страница закрыта от индексации (noindex или robots.txt) (`robots_noindex`): 5 страниц — `/p1`, `/p2`, `/p3` +2',
      'в исходном HTML меньше 200 знаков текста (`useful_text`): 4 страницы — `/p1`, `/p2`, `/p3` +1',
      'canonical не указывает на саму страницу (`canonical`): 3 страницы — `/p1`, `/p2`, `/p3`',
      'страница не отвечает 2xx (`status`): 1 страница — `/s`',
      'JSON-LD не разбирается (`json_ld`): 1 страница — `/j`',
    ]);
    // The redirect label is the implementer's; its code, count and example are pinned.
    assert.match(items[5], /^\S.* \(`redirect`\): 1 страница — `\/old` → `\/new`$/);
    assert.equal(items[6], 'несуществующие адреса отвечают 200 (soft-404)');
    assert.equal(lineStartingWith(md, '**Что предлагаю:** '), '**Что предлагаю:** 7 исправлений — см. «Исправления»');
    assert.equal(pagesTable(md, 'не проверено').length, GROUPED_TARGETS.length, 'the pages table still lists every page');
  });

  test('the English «Fixes» reads <label> (`code`): n page|pages — examples, and the head counts the items', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: EN_CONFIG });
    const fails = { ...GROUPED_FAILS, [P(4)]: ['robots_noindex'], [P(5)]: [], [P(1)]: ['robots_noindex'], [P(2)]: ['robots_noindex'], [P(3)]: ['robots_noindex'], [J]: [] };

    const result = await run(home, makeSeams(groupedScript()).seams, { urls: GROUPED_TARGETS, auditEngine: scriptedEngine(fails) });

    const md = await readFile(result.reportPath, 'utf8');
    const items = numberedFixes(md, '## Fixes');
    assert.equal(items.length, 3);
    assert.deepEqual(items.slice(0, 2), [
      'the page is closed to indexing (noindex or robots.txt) (`robots_noindex`): 4 pages — `/p1`, `/p2`, `/p3` +1',
      'the page does not answer 2xx (`status`): 1 page — `/s`',
    ]);
    assert.match(items[2], /^\S.* \(`redirect`\): 1 page — `\/old` → `\/new`$/);
    assert.equal(lineStartingWith(md, '**What I propose:** '), '**What I propose:** 3 fixes — see “Fixes”');
  });

  test('two redirected pages make one redirect item naming both moves', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const OLD_B = `${ORIGIN}/old-b`;
    const NEW_B = `${ORIGIN}/new-b`;
    const script = groupedScript();
    script[NEW_B] = { status: 200, body: pageHtml(NEW_B) };
    script[OLD_B] = { status: 301, location: NEW_B, body: '' };

    const result = await run(home, makeSeams(script).seams, { urls: [R_OLD, OLD_B, S], auditEngine: scriptedEngine({ ...GROUPED_FAILS, [NEW_B]: [] }) });

    const items = numberedFixes(await readFile(result.reportPath, 'utf8'), '## Исправления');
    assert.equal(items.length, 2);
    assert.match(items[0], /^\S.* \(`redirect`\): 2 страницы — `\/old` → `\/new`, `\/old-b` → `\/new-b`$/);
    assert.equal(items[1], 'страница не отвечает 2xx (`status`): 1 страница — `/s`');
  });

  test('a page with no canonical is a remark under «Замечания», not a blocker and not a fix', async (t) => {
    const home = await tempHome(t);
    const NO_CANONICAL = `${ORIGIN}/no-canonical`;
    await seed(home, { pages: [{ url: NO_CANONICAL, surface: true }] });
    const pages = { [HOME_URL]: pageHtml(HOME_URL), [NO_CANONICAL]: pageHtml(NO_CANONICAL, { canonical: false }) };

    const result = await run(home, makeSeams(siteScript({ pages })).seams);

    assert.deepEqual(pageOf(result, NO_CANONICAL), { url: NO_CANONICAL, blocked: false, fails: ['canonical'], unknown: [] });
    assert.equal(result.status, 'ok');
    const md = await readFile(result.reportPath, 'utf8');
    const row = rowFor(pagesTable(md, 'не проверено'), NO_CANONICAL);
    assert.deepEqual([row[1], row[2], row[4]], ['есть замечания', '—', 'нет canonical-ссылки']);
    assert.equal(lineStartingWith(md, '**Что предлагаю:** '), '**Что предлагаю:** пока ничего');
    assert.equal(md.split('\n').includes('## Исправления'), false);
  });
});

describe('the h1 remark in words', () => {
  const MANY = `${ORIGIN}/many-h1`;
  const NONE = `${ORIGIN}/no-h1`;
  const pages = {
    [HOME_URL]: pageHtml(HOME_URL),
    [MANY]: pageHtml(MANY).replace('</h1>', '</h1><h1>Два</h1><h1>Три</h1>'),
    [NONE]: pageHtml(NONE).replace(/<h1>[^<]*<\/h1>/, ''),
  };

  test('«Замечания» shows the h1 remark with what is wrong in words, in Russian for ui_locale ru', async (t) => {
    const home = await tempHome(t);
    await seed(home, { pages: [{ url: MANY, surface: true }, { url: NONE, surface: true }] });
    const result = await run(home, makeSeams(siteScript({ pages })).seams);
    const rows = pagesTable(await readFile(result.reportPath, 'utf8'), 'не проверено');
    assert.equal(rowFor(rows, MANY)[4], '3 h1 вместо одного');
    assert.equal(rowFor(rows, NONE)[4], 'нет h1');
    // Positive control: a page with one h1 has no remark.
    assert.equal(rowFor(rows, HOME_URL)[4], '—');
  });

  test('«Remarks» shows the same in English for ui_locale en', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: EN_CONFIG, pages: [{ url: MANY, surface: true }, { url: NONE, surface: true }] });
    const result = await run(home, makeSeams(siteScript({ pages })).seams);
    const rows = pagesTable(await readFile(result.reportPath, 'utf8'), 'not checked');
    assert.equal(rowFor(rows, MANY)[4], '3 h1 instead of one');
    assert.equal(rowFor(rows, NONE)[4], 'no h1');
  });
});

// ─── audit.json: the audit's findings left in the workspace ───

describe('audit state file', () => {
  const P1 = `${ORIGIN}/p1`;
  const P2 = `${ORIGIN}/p2`;
  const OLD = `${ORIGIN}/old`;
  const NEW = `${ORIGIN}/new`;
  const OFF = 'https://other.example/page'; // refused by the fetcher policy → error POLICY
  const auditJsonPath = (ws) => path.join(ws, 'audit.json');
  const readAuditJson = async (ws) => JSON.parse(await readFile(auditJsonPath(ws), 'utf8'));

  function stateScript() {
    const script = siteScript({ pages: Object.fromEntries([HOME_URL, P1, P2, NEW].map((u) => [u, pageHtml(u)])) });
    script[OLD] = { status: 301, location: NEW, body: '' };
    return script;
  }
  // Hard codes per final URL; P2 fails only editorial checks.
  const STATE_FAILS = {
    [HOME_URL]: [],
    [P1]: ['canonical', 'robots_noindex', 'title'],
    [P2]: ['title', 'h1'],
    [NEW]: ['useful_text'],
  };

  test('each run writes audit.json: per URL the run date, failing hard codes in engine order (redirect included) and the fetch error', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home);

    // Given out of URL order, so the sorted keys are the file's own doing.
    await run(home, makeSeams(stateScript()).seams, { urls: [P2, OFF, OLD, HOME_URL, P1], auditEngine: scriptedEngine(STATE_FAILS) });

    const state = await readAuditJson(ws);
    assert.deepEqual(state, {
      pages: {
        [HOME_URL]: { date: '2026-10-13', blocked: [], error: null },
        [OLD]: { date: '2026-10-13', blocked: ['useful_text', 'redirect'], error: null },
        [P1]: { date: '2026-10-13', blocked: ['robots_noindex', 'canonical'], error: null },
        [P2]: { date: '2026-10-13', blocked: [], error: null },
        [OFF]: { date: '2026-10-13', blocked: [], error: 'POLICY' },
      },
    });
    assert.deepEqual(Object.keys(state.pages), [HOME_URL, OLD, P1, P2, OFF], 'keys are sorted');
  });

  test('a later run replaces the entries of the URLs it audited and keeps every other entry, keys sorted', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home);
    const KEPT = `${ORIGIN}/kept`;
    await writeFile(auditJsonPath(ws), JSON.stringify({
      pages: {
        [P1]: { date: '2026-10-01', blocked: ['status'], error: null },
        [KEPT]: { date: '2026-10-01', blocked: ['robots_noindex'], error: null },
        [HOME_URL]: { date: '2026-10-01', blocked: [], error: 'TIMEOUT' },
      },
    }, null, 2));

    await run(home, makeSeams(stateScript()).seams, { urls: [P1, HOME_URL], auditEngine: scriptedEngine({ ...STATE_FAILS, [P1]: [] }) });

    const state = await readAuditJson(ws);
    assert.deepEqual(state, {
      pages: {
        [HOME_URL]: { date: '2026-10-13', blocked: [], error: null },
        [KEPT]: { date: '2026-10-01', blocked: ['robots_noindex'], error: null },
        [P1]: { date: '2026-10-13', blocked: [], error: null },
      },
    });
    assert.deepEqual(Object.keys(state.pages), [HOME_URL, KEPT, P1]);
  });

  test('a page with no JSON-LD is not «не проверено» in a run: unknown is empty and the cell reads —', async (t) => {
    const home = await tempHome(t);
    await seed(home);

    const result = await run(home, makeSeams(siteScript({ pages: { [HOME_URL]: pageHtml(HOME_URL, { jsonLd: false }) } })).seams);

    assert.deepEqual(result.pages, [{ url: HOME_URL, blocked: false, fails: [], unknown: [] }]);
    const row = rowFor(pagesTable(await readFile(result.reportPath, 'utf8'), 'не проверено'), HOME_URL);
    assert.deepEqual([row[1], row[3]], ['в порядке', '—']);
  });

  test('a failing audit.json write rejects with AUDIT_STATE_WRITE after the report is written', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home);
    // reports/ and log.md exist and stay writable; the workspace folder itself
    // does not accept new files, so audit.json (or its temp file) cannot be created.
    await mkdir(path.join(ws, 'reports'), { recursive: true });
    await writeFile(path.join(ws, 'log.md'), '# Log\n\n');
    // The temp home is removed by an after-hook registered first, so the mode
    // is restored here, before that hook runs, whatever the outcome.
    await chmod(ws, 0o555);
    try {
      await assert.rejects(
        () => run(home, makeSeams(stateScript()).seams, { urls: [HOME_URL] }),
        (err) => err.code === 'AUDIT_STATE_WRITE',
      );
    } finally {
      await chmod(ws, 0o755);
    }
    assert.deepEqual(await listReports(ws), [REPORT_NAME]);
    assert.ok((await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8')).startsWith('# cards.example.com · аудит 2026-10-13'));
    assert.equal(await exists(auditJsonPath(ws)), false);

    // Positive control: the same run in a writable workspace writes audit.json.
    await run(home, makeSeams(stateScript()).seams, { urls: [HOME_URL] });
    assert.deepEqual(Object.keys((await readAuditJson(ws)).pages), [HOME_URL]);
  });
});

// ═══ Preview audit ═══
// `runAudit({ preview: '<loopback origin>', urls })` fetches each page from a
// local preview server at the production URL's path and query and judges it
// as the production URL. Production is read for robots.txt only: no soft-404
// probe, no sitemap. The preview transport keys fixtures by `new URL(url).href`
// and logs every request, so a request with no fixture still shows up in
// `fetched()` (and is refused IO by the fetcher). Spec IDs sit in trailing comments.

describe('preview audit', () => {
  const PREVIEW = 'http://127.0.0.1:4321';
  const PAGE = `${ORIGIN}/blog/x`;
  const PAGE_Q = `${ORIGIN}/blog/y?lang=en`;
  const PREVIEW_REPORT = '2026-10-13-audit-preview.md';
  const RU_PREVIEW_LINE = `превью ${PREVIEW}: проверены только страницы, сайт не проверялся`;
  const EN_PREVIEW_LINE = `preview ${PREVIEW}: pages only, the site was not checked`;

  // The production URL's path and query on the preview origin.
  const onPreview = (url, origin = PREVIEW) => {
    const u = new URL(url);
    return new URL(u.pathname + u.search, origin).href;
  };

  // Production answers robots.txt only; `pages` maps a production URL to the
  // html the preview server serves at its path (status 200). `extra` maps a
  // full URL to a raw fixture entry.
  function previewScript({ robots = ROBOTS_OK, pages = {}, origin = PREVIEW, extra = {} } = {}) {
    const script = {};
    if (robots === null) script[ROBOTS_URL] = { status: 404, body: 'not found' };
    else if (typeof robots === 'number') script[ROBOTS_URL] = { status: robots, body: 'unavailable' };
    else script[ROBOTS_URL] = { status: 200, body: robots, content_type: 'text/plain' };
    for (const [url, html] of Object.entries(pages)) script[onPreview(url, origin)] = { status: 200, body: html };
    for (const [url, entry] of Object.entries(extra)) script[new URL(url).href] = entry;
    return script;
  }

  function previewSeams(script) {
    const log = [];
    const inner = fixtureTransport(script, log);
    return {
      seams: {
        transport: (url, init) => inner(new URL(url).href, init),
        resolve: fixtureResolver({
          'cards.example.com': [PUBLIC_IP], '127.0.0.1': ['127.0.0.1'], localhost: ['127.0.0.1'], '::1': ['::1'],
        }),
      },
      fetched: () => log.map((entry) => entry.url),
    };
  }

  const preview = (home, seams, extra = {}) => run(home, seams, { preview: PREVIEW, ...extra });
  const logEntries = async (ws) => (await readFile(path.join(ws, 'log.md'), 'utf8')).split('\n').filter((l) => l.startsWith('- '));
  const withEmptyJsonLd = (html) => html.replace('{"@type":"WebPage"}', '[]'); // parses, but names no type → json_ld unknown

  // ─── what is fetched ───

  test('pages are fetched from the preview server at the production path and query; production gives robots.txt only', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const { seams, fetched } = previewSeams(previewScript({ pages: { [PAGE]: pageHtml(PAGE), [PAGE_Q]: pageHtml(PAGE_Q) } }));

    const result = await preview(home, seams, { urls: [PAGE, PAGE_Q] });

    // robots.txt once, from production, before the pages; no soft-404 probe, no sitemap.
    assert.deepEqual(fetched(), [ROBOTS_URL, `${PREVIEW}/blog/x`, `${PREVIEW}/blog/y?lang=en`]); // AC-3, AC-5, AC-6
    assert.deepEqual(result.pages, [
      { url: PAGE, blocked: false, fails: [], unknown: [] },
      { url: PAGE_Q, blocked: false, fails: [], unknown: [] },
    ]);
    assert.equal(result.status, 'ok'); // AC-8
  });

  test('each loopback form with an explicit port is accepted: 127.0.0.1, localhost with a trailing slash, [::1]', async (t) => {
    for (const [origin, expected] of [
      ['http://127.0.0.1:4321', 'http://127.0.0.1:4321/blog/x'],
      ['http://localhost:8080/', 'http://localhost:8080/blog/x'],
      ['http://[::1]:3000', 'http://[::1]:3000/blog/x'],
    ]) {
      const home = await tempHome(t);
      await seed(home);
      const { seams, fetched } = previewSeams(previewScript({ origin, pages: { [PAGE]: pageHtml(PAGE) } }));

      const result = await run(home, seams, { preview: origin, urls: [PAGE] });

      assert.deepEqual(fetched(), [ROBOTS_URL, expected], `${origin}: the page comes from the preview origin`); // AC-1, AC-3
      assert.equal(result.status, 'ok', `${origin}: a clean page passes`);
    }
  });

  test('a preview origin that is not loopback http with an explicit port and no path rejects AUDIT_BAD_PREVIEW before any request', async (t) => {
    for (const bad of ['http://127.0.0.1', 'https://127.0.0.1:4321', 'http://example.com:4321', 'http://127.0.0.1:4321/app']) {
      const home = await tempHome(t);
      const ws = await seed(home);
      const { seams, fetched } = previewSeams(previewScript({ pages: { [PAGE]: pageHtml(PAGE) } }));

      await assert.rejects(
        async () => run(home, seams, { preview: bad, urls: [PAGE] }),
        (err) => err.code === 'AUDIT_BAD_PREVIEW',
        `${bad} is refused`,
      ); // AC-1
      assert.deepEqual(fetched(), [], `${bad}: no robots.txt and no page request`);
      assert.deepEqual(await listReports(ws), [], `${bad}: no report`);
      assert.equal(await exists(path.join(ws, 'log.md')), false, `${bad}: no log line`);
    }
  });

  test('a --url that is not on the production origin rejects AUDIT_BAD_PREVIEW naming it, before any request', async (t) => {
    for (const off of ['https://other.example/page', `${PREVIEW}/blog/x`]) {
      const home = await tempHome(t);
      const ws = await seed(home);
      const { seams, fetched } = previewSeams(previewScript({ pages: { [PAGE]: pageHtml(PAGE) } }));

      await assert.rejects(
        async () => preview(home, seams, { urls: [PAGE, off] }),
        (err) => err.code === 'AUDIT_BAD_PREVIEW' && err.message.includes(off),
        `${off} is refused by name`,
      ); // AC-2
      assert.deepEqual(fetched(), [], `${off}: not even the valid page is fetched`);
      assert.deepEqual(await listReports(ws), []);
    }
  });

  // ─── judged as production ───

  test('the engine judges the preview page as the production URL, so a canonical to production passes', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const { seams } = previewSeams(previewScript({ pages: { [PAGE]: pageHtml(PAGE) } }));
    const calls = [];

    const result = await preview(home, seams, { urls: [PAGE], auditEngine: spyEngine(calls) });

    assert.equal(calls.length, 2, 'the control page, then the one target');
    assert.equal(calls[1].url, PAGE); // AC-4
    assert.equal(calls[1].expected_canonical, PAGE); // AC-4
    assert.deepEqual(result.pages, [{ url: PAGE, blocked: false, fails: [], unknown: [] }]);
    assert.equal(result.status, 'ok');
  });

  test('a preview page whose canonical is its preview URL fails canonical and blocks', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const { seams } = previewSeams(previewScript({ pages: { [PAGE]: pageHtml(`${PREVIEW}/blog/x`) } }));

    const result = await preview(home, seams, { urls: [PAGE] });

    assert.deepEqual(result.pages, [{ url: PAGE, blocked: true, fails: ['canonical'], unknown: [] }]); // AC-4
    assert.equal(result.status, 'blocked');
  });

  test('a production robots.txt that disallows the page path fails robots_noindex on the preview page', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const robots = 'User-agent: *\nDisallow: /blog/\n';
    const { seams, fetched } = previewSeams(previewScript({ robots, pages: { [PAGE]: pageHtml(PAGE) } }));
    const calls = [];

    const result = await preview(home, seams, { urls: [PAGE], auditEngine: spyEngine(calls) });

    assert.deepEqual(fetched(), [ROBOTS_URL, `${PREVIEW}/blog/x`], 'robots.txt comes from production, not the preview server'); // AC-5
    assert.equal(calls[1].robots_txt, robots);
    assert.deepEqual(result.pages, [{ url: PAGE, blocked: true, fails: ['robots_noindex'], unknown: [] }]); // AC-5
    assert.equal(result.status, 'blocked');
  });

  // ─── stricter than a normal run ───

  test('a hard check that could not run blocks a preview run, while the same page in a normal run is ok', async (t) => {
    const variants = [
      { name: 'JSON-LD with no type', html: withEmptyJsonLd(pageHtml(PAGE)), robots: ROBOTS_OK, unknown: ['json_ld'] },
      { name: 'robots.txt 503', html: pageHtml(PAGE), robots: 503, unknown: ['robots_noindex'] },
    ];
    for (const v of variants) {
      const previewHome = await tempHome(t);
      await seed(previewHome);
      const p = await preview(previewHome, previewSeams(previewScript({ robots: v.robots, pages: { [PAGE]: v.html } })).seams, { urls: [PAGE] });
      assert.deepEqual(pageOf(p, PAGE).unknown, v.unknown, `${v.name}: the check is unknown`);
      assert.deepEqual(pageOf(p, PAGE).fails, [], `${v.name}: nothing fails outright`);
      assert.equal(p.status, 'blocked', `${v.name}: an unknown hard check blocks the preview gate`); // AC-8

      // The same page served by production in a normal run: unknown never blocks there.
      const normalHome = await tempHome(t);
      await seed(normalHome);
      const script = siteScript({ pages: { [PAGE]: v.html } });
      if (v.robots === 503) script[ROBOTS_URL] = { status: 503, body: 'unavailable' };
      const n = await run(normalHome, makeSeams(script).seams, { urls: [PAGE] });
      assert.deepEqual(pageOf(n, PAGE).unknown, v.unknown, `${v.name}: the normal run sees the same unknown`);
      assert.equal(n.status, 'ok', `${v.name}: a normal run is not blocked by it`);
    }
  });

  // ─── the report ───

  test('the Russian preview report replaces the site sections with one line and drops the site count from the head', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const urls = [HOME_URL, ...FIVE];
    const pages = Object.fromEntries(urls.map((u) => [u, pageHtml(u)]));

    const result = await preview(home, previewSeams(previewScript({ pages })).seams, { urls });

    const md = await readFile(result.reportPath, 'utf8');
    const lines = md.split('\n');
    assert.equal(lineStartingWith(md, '**Что произошло:** '), '**Что произошло:** проверено 5 страниц: 0 блокируют индексацию'); // AC-7
    assert.equal(lines.filter((l) => l === RU_PREVIEW_LINE).length, 1, 'the preview line, once'); // AC-7
    assert.ok(lines.indexOf(RU_PREVIEW_LINE) > lines.indexOf('## Страницы'), 'it stands where the site sections were');
    for (const heading of ['## Роботы', '## Несуществующие адреса', '## Карты сайта']) {
      assert.equal(lines.includes(heading), false, `${heading} is not in a preview report`);
    }
    assert.doesNotMatch(md, /сайт: \d/);
    const rows = pagesTable(md, 'не проверено');
    assert.equal(rows.length, 5);
    assert.equal(rowFor(rows, FIVE[0])[1], 'в порядке', 'rows name the production path');
  });

  test('the English preview report reads preview <origin>: pages only, the site was not checked', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: EN_CONFIG });
    const urls = [HOME_URL, ...FIVE];
    const pages = Object.fromEntries(urls.map((u) => [u, pageHtml(u)]));

    const result = await preview(home, previewSeams(previewScript({ pages })).seams, { urls });

    const md = await readFile(result.reportPath, 'utf8');
    const lines = md.split('\n');
    assert.equal(lineStartingWith(md, '**What happened:** '), '**What happened:** checked 5 pages: 0 block indexing'); // AC-7
    assert.equal(lines.filter((l) => l === EN_PREVIEW_LINE).length, 1); // AC-7
    for (const heading of ['## Robots', '## Non-existent URLs', '## Sitemaps']) {
      assert.equal(lines.includes(heading), false, `${heading} is not in a preview report`);
    }
  });

  test('a preview report is <date>-audit-preview.md then -2, the log stage is audit preview, and audit.json is never written', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home);
    const script = () => previewScript({ pages: { [PAGE]: pageHtml(PAGE) } });

    const first = await preview(home, previewSeams(script()).seams, { urls: [PAGE] });
    const firstMd = await readFile(first.reportPath, 'utf8');
    const second = await preview(home, previewSeams(script()).seams, { urls: [PAGE] });

    assert.equal(first.reportPath, path.join(ws, 'reports', PREVIEW_REPORT)); // AC-9
    assert.equal(path.basename(second.reportPath), '2026-10-13-audit-preview-2.md'); // AC-9
    assert.deepEqual((await listReports(ws)).sort(), ['2026-10-13-audit-preview-2.md', PREVIEW_REPORT]);
    assert.equal(await readFile(first.reportPath, 'utf8'), firstMd, 'the first preview report is untouched');
    const entries = await logEntries(ws);
    assert.equal(entries.length, 2);
    ['2026-10-13-audit-preview.md', '2026-10-13-audit-preview-2.md'].forEach((name, i) => {
      assert.ok(entries[i].startsWith('- 2026-10-13 09:00 UTC · audit preview · '), `log line ${i + 1} has stage audit preview`); // AC-9
      assert.ok(entries[i].includes(`reports/${name}`), `log line ${i + 1} names ${name}`);
    });
    assert.equal(await exists(path.join(ws, 'audit.json')), false, 'no audit.json is created'); // AC-9
  });

  test('a preview run leaves an existing audit.json byte-identical and does not number after a normal report', async (t) => {
    const home = await tempHome(t);
    const ws = await seed(home);
    const stateBytes = JSON.stringify({ pages: { [PAGE]: { date: '2026-10-01', blocked: ['status'], error: null } } });
    await writeFile(path.join(ws, 'audit.json'), stateBytes);
    await mkdir(path.join(ws, 'reports'), { recursive: true });
    await writeFile(path.join(ws, 'reports', REPORT_NAME), '# an earlier normal audit\n');

    const result = await preview(home, previewSeams(previewScript({ pages: { [PAGE]: pageHtml(PAGE) } })).seams, { urls: [PAGE] });

    assert.equal(path.basename(result.reportPath), PREVIEW_REPORT); // AC-9
    assert.equal(await readFile(path.join(ws, 'reports', REPORT_NAME), 'utf8'), '# an earlier normal audit\n');
    assert.equal(await readFile(path.join(ws, 'audit.json'), 'utf8'), stateBytes, 'audit.json is unchanged'); // AC-9
  });

  // ─── redirects ───

  test('a preview page that redirects to another path fails redirect; a trailing-slash redirect on the preview origin does not', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const OLD = `${ORIGIN}/old-post`;
    const ABOUT = `${ORIGIN}/about`;
    const { seams, fetched } = previewSeams(previewScript({
      pages: { [`${ORIGIN}/new-post`]: pageHtml(`${ORIGIN}/new-post`), [`${ABOUT}/`]: pageHtml(ABOUT) },
      extra: {
        [`${PREVIEW}/old-post`]: { status: 301, location: '/new-post', body: '' },
        [`${PREVIEW}/about`]: { status: 301, location: `${PREVIEW}/about/`, body: '' },
      },
    }));

    const result = await preview(home, seams, { urls: [OLD, ABOUT] });

    assert.ok(fetched().includes(`${PREVIEW}/new-post`) && fetched().includes(`${PREVIEW}/about/`), 'both redirects were followed on the preview origin');
    assert.equal(pageOf(result, OLD).blocked, true); // EC-2
    assert.ok(pageOf(result, OLD).fails.includes('redirect'), '/old-post → /new-post fails redirect'); // EC-2
    assert.equal(pageOf(result, ABOUT).fails.includes('redirect'), false, 'a trailing-slash-only move is not a redirect');
    assert.equal(result.status, 'blocked');
    const rows = pagesTable(await readFile(result.reportPath, 'utf8'), 'не проверено');
    assert.ok(rows.some((r) => r[0].replaceAll('`', '') === '/old-post → /new-post'), 'the page cell reads /old-post → /new-post');
  });

  // ─── errors and the CLI ───

  test('a preview server that refuses gives each page its fetch error and makes the run blocked', async (t) => {
    const home = await tempHome(t);
    await seed(home);
    const { seams, fetched } = previewSeams(previewScript()); // robots.txt only: every preview request throws

    const result = await preview(home, seams, { urls: [PAGE, PAGE_Q] });

    assert.deepEqual(fetched(), [ROBOTS_URL, `${PREVIEW}/blog/x`, `${PREVIEW}/blog/y?lang=en`]);
    assert.deepEqual(result.pages, [
      { url: PAGE, blocked: false, fails: [], unknown: [], error: 'IO' },
      { url: PAGE_Q, blocked: false, fails: [], unknown: [], error: 'IO' },
    ]); // ERR-1
    assert.equal(result.status, 'blocked'); // ERR-1
    const rows = pagesTable(await readFile(result.reportPath, 'utf8'), 'не проверено');
    assert.equal(rowFor(rows, PAGE)[1], 'ошибка — IO');
  });

  test('CLI --preview with no --url prints usage and exits 2 without running', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: { origin: 'https://cards.test', ui_locale: 'ru' } });

    const { code, stderr, stdout } = await runCli(['--site', SITE, '--preview', PREVIEW], await cliEnv(home));

    assert.equal(code, 2); // EC-1
    assert.match(stderr, /usage/i);
    assert.equal(stdout, '');
    assert.deepEqual(await listReports(wsDir(home)), [], 'no run, no report');
  });

  // The CLI has the default seams, so it runs against an origin the fetcher
  // refuses before any socket (`.test`): every page refuses, the run is blocked.
  test('CLI --preview --url writes the preview report, prints its path and exits 3 when blocked', async (t) => {
    const home = await tempHome(t);
    await seed(home, { config: { origin: 'https://cards.test', ui_locale: 'ru' } });

    const { code, stdout } = await runCli(['--site', SITE, '--preview', PREVIEW, '--url', 'https://cards.test/x'], await cliEnv(home));

    assert.equal(code, 3); // AC-8, ERR-1
    const reportPath = stdout.split('\n')[0];
    assert.equal(path.dirname(reportPath), path.join(wsDir(home), 'reports'));
    assert.match(path.basename(reportPath), /^\d{4}-\d{2}-\d{2}-audit-preview\.md$/); // AC-9
    const md = await readFile(reportPath, 'utf8');
    assert.ok(md.split('\n').includes(RU_PREVIEW_LINE), 'the report is a preview report');
    assert.equal(await exists(path.join(wsDir(home), 'audit.json')), false);
  });
});

// ═══ Preview audit: the preview origin and the gate ═══
// A site on example.com with a preview server on 127.0.0.1:4321. The transport
// keys fixtures by `new URL(url).href` and logs every request, so a request with
// no fixture still shows in `fetched()`. Off-origin redirect targets DO have
// fixtures (a clean page), so following them would pass silently: only the
// request log and the redirect fail tell the difference.

describe('preview audit: the preview origin and the gate', () => {
  const EX_SITE = 'example.com';
  const EX = 'https://example.com';
  const EX_ROBOTS = `${EX}/robots.txt`;
  const EX_PROBE = `${EX}/seo-machine-check-abababababababab`;
  const PREVIEW = 'http://127.0.0.1:4321';
  const OTHER_PORT = 'http://127.0.0.1:4322';
  const ROBOTS_OPEN = 'User-agent: *\nAllow: /\n';

  const exHtml = (url) => pageHtml(url).replace(HOME_URL, `${EX}/`);
  const emptyJsonLd = (html) => html.replace('{"@type":"WebPage"}', '[]'); // parses, names no type → json_ld unknown
  const ok200 = (html) => ({ status: 200, body: html });
  const moved = (status, location) => ({ status, location, body: '' });

  const exWs = (home) => path.join(home, 'seo-machine', EX_SITE);
  async function seedEx(home, uiLocale = 'ru') {
    const ws = exWs(home);
    await mkdir(ws, { recursive: true });
    await writeFile(path.join(ws, 'config.json'), JSON.stringify({ origin: EX, ui_locale: uiLocale }, null, 2));
    return ws;
  }

  // `entries` maps a full URL to a raw fixture entry; robots.txt is always there.
  function exSeams(entries = {}) {
    const script = { [EX_ROBOTS]: { status: 200, body: ROBOTS_OPEN, content_type: 'text/plain' } };
    for (const [url, entry] of Object.entries(entries)) script[new URL(url).href] = entry;
    const log = [];
    const inner = fixtureTransport(script, log);
    return {
      seams: {
        transport: (url, init) => inner(new URL(url).href, init),
        resolve: fixtureResolver({
          'example.com': [PUBLIC_IP], '127.0.0.1': ['127.0.0.1'], localhost: ['127.0.0.1'], '::1': ['::1'],
        }),
      },
      fetched: () => log.map((entry) => entry.url),
    };
  }

  const runEx = (home, seams, extra = {}) =>
    runAudit({ site: EX_SITE, home, env: {}, now: NOW, random, seams, preview: PREVIEW, ...extra });

  // The redirect fail names the hop's target URL in full somewhere in the report.
  const namesRedirectTarget = (md, target) =>
    md.split('\n').some((l) => l.includes('redirect') && l.includes(target));

  // ─── stay on the preview origin ───

  test('a preview redirect to production or to another loopback port is not requested and fails redirect; one within the preview origin is followed', async (t) => {
    const home = await tempHome(t);
    await seedEx(home);
    const X = `${EX}/blog/x`;
    const Y = `${EX}/blog/y`;
    const Z = `${EX}/blog/z`;
    const { seams, fetched } = exSeams({
      [`${PREVIEW}/blog/x`]: moved(308, X),
      [X]: ok200(exHtml(X)),
      [`${PREVIEW}/blog/y`]: moved(302, `${OTHER_PORT}/blog/y`),
      [`${OTHER_PORT}/blog/y`]: ok200(exHtml(Y)),
      [`${PREVIEW}/blog/z`]: moved(308, '/blog/z/'),
      [`${PREVIEW}/blog/z/`]: ok200(exHtml(Z)),
    });

    const result = await runEx(home, seams, { urls: [X, Y, Z] });

    assert.deepEqual(fetched(), [EX_ROBOTS, `${PREVIEW}/blog/x`, `${PREVIEW}/blog/y`, `${PREVIEW}/blog/z`, `${PREVIEW}/blog/z/`],
      'neither off-origin hop is requested; the same-origin hop is');
    assert.deepEqual(fetched().filter((u) => new URL(u).origin === EX), [EX_ROBOTS], 'production sees robots.txt only');
    assert.equal(fetched().some((u) => u.startsWith(OTHER_PORT)), false, 'the other loopback port is never requested');

    for (const url of [X, Y]) {
      assert.equal(pageOf(result, url).blocked, true, `${url} blocks`);
      assert.ok(pageOf(result, url).fails.includes('redirect'), `${url} fails redirect`);
    }
    // Followed within the preview origin and judged by the existing rules: a
    // trailing-slash move is not a redirect.
    assert.deepEqual(pageOf(result, Z), { url: Z, blocked: false, fails: [], unknown: [] });
    assert.equal(result.status, 'blocked');

    const md = await readFile(result.reportPath, 'utf8');
    assert.ok(namesRedirectTarget(md, X), 'the report names the production target in full');
    assert.ok(namesRedirectTarget(md, `${OTHER_PORT}/blog/y`), 'the report names the other-port target in full');
  });

  test('a preview redirect to the same port on another loopback host is off-origin too', async (t) => {
    const home = await tempHome(t);
    await seedEx(home);
    const X = `${EX}/blog/x`;
    const { seams, fetched } = exSeams({
      'http://localhost:4321/blog/x': moved(302, 'http://127.0.0.1:4321/blog/x'),
      'http://127.0.0.1:4321/blog/x': ok200(exHtml(X)),
    });

    const result = await runEx(home, seams, { preview: 'http://localhost:4321', urls: [X] });

    assert.deepEqual(fetched(), [EX_ROBOTS, 'http://localhost:4321/blog/x'], 'the host differs, so the hop is not requested');
    assert.equal(pageOf(result, X).blocked, true);
    assert.ok(pageOf(result, X).fails.includes('redirect'));
    assert.ok(namesRedirectTarget(await readFile(result.reportPath, 'utf8'), 'http://127.0.0.1:4321/blog/x'));
  });

  test('a chain that starts within the preview origin and ends off-origin fails redirect at the off-origin hop without requesting it', async (t) => {
    const home = await tempHome(t);
    await seedEx(home);
    const X = `${EX}/blog/x`;
    const { seams, fetched } = exSeams({
      [`${PREVIEW}/blog/x`]: moved(301, `${PREVIEW}/blog/x/`),
      [`${PREVIEW}/blog/x/`]: moved(308, `${EX}/blog/x/`),
      [`${EX}/blog/x/`]: ok200(exHtml(X)),
    });

    const result = await runEx(home, seams, { urls: [X] });

    assert.deepEqual(fetched(), [EX_ROBOTS, `${PREVIEW}/blog/x`, `${PREVIEW}/blog/x/`]);
    assert.equal(pageOf(result, X).blocked, true);
    assert.ok(pageOf(result, X).fails.includes('redirect'));
    assert.equal(result.status, 'blocked');
    assert.ok(namesRedirectTarget(await readFile(result.reportPath, 'utf8'), `${EX}/blog/x/`));
  });

  // ─── a hard unknown counts as blocking ───

  test('a preview page whose only problem is a hard unknown is counted in the head and named in the need; a normal run is unchanged', async (t) => {
    const X = `${EX}/blog/x`;
    const html = emptyJsonLd(exHtml(X));

    const ruHome = await tempHome(t);
    await seedEx(ruHome, 'ru');
    const ru = await runEx(ruHome, exSeams({ [`${PREVIEW}/blog/x`]: ok200(html) }).seams, { urls: [X] });
    assert.deepEqual(pageOf(ru, X).unknown, ['json_ld'], 'the fixture yields exactly one unknown hard check');
    assert.deepEqual(pageOf(ru, X).fails, []);
    const ruMd = await readFile(ru.reportPath, 'utf8');
    assert.ok(lineStartingWith(ruMd, '**Что произошло:** ').startsWith('**Что произошло:** проверена 1 страница: 1 блокирует индексацию'),
      lineStartingWith(ruMd, '**Что произошло:** '));
    const ruNeed = lineStartingWith(ruMd, '**Что нужно от тебя:** ');
    assert.ok(ruNeed.startsWith('**Что нужно от тебя:** не удалось проверить: '), ruNeed);
    assert.ok(ruNeed.includes('json_ld'), ruNeed);
    assert.equal(ru.status, 'blocked', 'the CLI exits 3');

    // The spec writes "1 block indexing"; the existing pluralised string is "1 blocks indexing".
    const enHome = await tempHome(t);
    await seedEx(enHome, 'en');
    const en = await runEx(enHome, exSeams({ [`${PREVIEW}/blog/x`]: ok200(html) }).seams, { urls: [X] });
    const enMd = await readFile(en.reportPath, 'utf8');
    assert.ok(lineStartingWith(enMd, '**What happened:** ').startsWith('**What happened:** checked 1 page: 1 blocks indexing'),
      lineStartingWith(enMd, '**What happened:** '));
    const enNeed = lineStartingWith(enMd, '**What I need from you:** ');
    assert.ok(enNeed.startsWith('**What I need from you:** could not check: '), enNeed);
    assert.ok(enNeed.includes('json_ld'), enNeed);
    assert.equal(en.status, 'blocked');

    // The same page served by production in a normal run: not counted, nothing needed.
    const normalHome = await tempHome(t);
    await seedEx(normalHome, 'ru');
    const normal = await runAudit({
      site: EX_SITE, home: normalHome, env: {}, now: NOW, random, urls: [X],
      seams: exSeams({ [X]: ok200(html), [EX_PROBE]: { status: 404, body: 'not found' }, [`${EX}/sitemap.xml`]: { status: 200, body: urlset([X]), content_type: 'application/xml' } }).seams,
    });
    assert.deepEqual(pageOf(normal, X).unknown, ['json_ld']);
    const normalMd = await readFile(normal.reportPath, 'utf8');
    assert.ok(lineStartingWith(normalMd, '**Что произошло:** ').startsWith('**Что произошло:** проверена 1 страница: 0 блокируют индексацию'),
      lineStartingWith(normalMd, '**Что произошло:** '));
    assert.equal(lineStartingWith(normalMd, '**Что нужно от тебя:** '), '**Что нужно от тебя:** ничего не нужно');
    assert.equal(normal.status, 'ok');
  });

  test('a refused preview page keeps its fetch error and is not counted as blocking, while a hard unknown next to it is', async (t) => {
    const home = await tempHome(t);
    await seedEx(home);
    const X = `${EX}/blog/x`;
    const DOWN = `${EX}/blog/down`;
    const { seams } = exSeams({ [`${PREVIEW}/blog/x`]: ok200(emptyJsonLd(exHtml(X))) }); // /blog/down has no fixture → IO

    const result = await runEx(home, seams, { urls: [X, DOWN] });

    assert.equal(pageOf(result, DOWN).error, 'IO');
    const md = await readFile(result.reportPath, 'utf8');
    const head = lineStartingWith(md, '**Что произошло:** ');
    assert.ok(head.startsWith('**Что произошло:** проверено 2 страницы: 1 блокирует индексацию'), head);
    assert.ok(head.includes(' · не загружено: 1'), head);
    assert.equal(rowFor(pagesTable(md, 'не проверено'), DOWN)[1], 'ошибка — IO');
    assert.equal(result.status, 'blocked');
  });

  // ─── no silent truncation, no empty run ───

  test('more preview URLs than the limit rejects AUDIT_PREVIEW_LIMIT with both numbers before any request', async (t) => {
    const urls = ['a', 'b', 'c', 'd', 'e'].map((s) => `${EX}/p/${s}`);
    const cases = [
      { urls, extra: { limit: 4 }, want: [5, 4] },
      { urls: Array.from({ length: 26 }, (_, i) => `${EX}/p/${String.fromCharCode(97 + i)}`), extra: {}, want: [26, 25] }, // default limit
    ];
    for (const c of cases) {
      const home = await tempHome(t);
      const ws = await seedEx(home);
      const { seams, fetched } = exSeams();
      await assert.rejects(
        async () => runEx(home, seams, { urls: c.urls, ...c.extra }),
        (err) => err.code === 'AUDIT_PREVIEW_LIMIT'
          && new RegExp(`\\b${c.want[0]}\\b`).test(err.message) && new RegExp(`\\b${c.want[1]}\\b`).test(err.message),
        `${c.want[0]} URLs over a limit of ${c.want[1]}`,
      );
      assert.deepEqual(fetched(), [], 'no request, not even robots.txt');
      assert.deepEqual(await listReports(ws), []);
      assert.equal(await exists(path.join(ws, 'log.md')), false);
    }

    // Exactly the limit runs every page.
    const home = await tempHome(t);
    await seedEx(home);
    const entries = Object.fromEntries(urls.map((u) => [`${PREVIEW}${new URL(u).pathname}`, ok200(exHtml(u))]));
    const { seams, fetched } = exSeams(entries);
    const result = await runEx(home, seams, { urls, limit: 5 });
    assert.deepEqual(fetched(), [EX_ROBOTS, ...Object.keys(entries)]);
    assert.equal(result.pages.length, 5);
  });

  test('a preview run with no URLs rejects AUDIT_NO_URLS before any request', async (t) => {
    for (const extra of [{ urls: [] }, {}]) {
      const home = await tempHome(t);
      const ws = await seedEx(home);
      const { seams, fetched } = exSeams();
      await assert.rejects(async () => runEx(home, seams, extra), (err) => err.code === 'AUDIT_NO_URLS', JSON.stringify(extra));
      assert.deepEqual(fetched(), []);
      assert.deepEqual(await listReports(ws), []);
      assert.equal(await exists(path.join(ws, 'log.md')), false);
    }
  });
});

// ─── The trap ───

test('the live-fetch trap was never hit', () => {
  assert.equal(trappedFetchCalls, 0);
  globalThis.fetch = liveFetch;
});
