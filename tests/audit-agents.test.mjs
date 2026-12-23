// The agent checks inside the audit — acceptance tests for scripts/audit.mjs (spec section I).
// Integration style, as tests/audit-run.test.mjs: a fresh temp home per test, the fetcher's
// `{ transport, resolve }` seams, a fixed clock and a deterministic `random`. The transport
// answers by full URL AND by the request's Accept header, and every request is logged, so
// «what was never asked» can be asserted as well as what was.
// One site passes all ten checks; each test breaks it one thing at a time.
// A suite-level live-fetch trap must stay unhit (the `after` hook); CLI children get a
// preload that replaces fetch and DNS.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { runAudit, exitCode } from '../scripts/audit.mjs';

const liveFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};
after(() => {
  globalThis.fetch = liveFetch;
  assert.equal(trappedFetchCalls, 0, 'the suite made a live fetch');
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT_SCRIPT = path.join(REPO, 'scripts', 'audit.mjs');

const SITE = 'cards.example.com';
const ORIGIN = 'https://cards.example.com';
const REFEREE = 'https://agent-visibility-check.netlify.app';
const PUBLIC_IP = '93.184.216.34';
const NOW = new Date('2026-10-13T09:00:00Z');
const DATE = '2026-10-13';
const random = (n) => Buffer.alloc(n, 0xab);
const at = (p) => `${ORIGIN}${p}`;

const HOME = at('/');
const BLOG = at('/blog/a');
const ROBOTS_URL = at('/robots.txt');
const SITEMAP_URL = at('/sitemap.xml');
const PROBE_URL = at('/seo-machine-check-abababababababab');
const LLMS_URL = at('/llms.txt');
const AI_URL = at('/ai.txt');
const SKILLS_URL = at('/.well-known/agent-skills/index.json');

const IDS = [
  'robots', 'serverHtml', 'semantics', 'readBudget', 'markdownUrl',
  'negotiation', 'linkTag', 'linkHeader', 'contentSignal', 'llmsTxt',
];

const RU_CONFIG = { origin: ORIGIN, ui_locale: 'ru' };
const EN_CONFIG = { origin: ORIGIN, ui_locale: 'en' };
const BASIC_CONFIG = { origin: ORIGIN, ui_locale: 'ru', mode: 'basic' };
const SURFACES = { defaultLocale: 'ru', surfaces: [{ dir: 'app/blog' }, { dir: 'app/docs' }] };

const HEADING = '## Как сайт читают ИИ-агенты';
const HEADING_EN = '## How AI agents read the site';
const SKIPPED = 'Не проверено: сайт ограничил запросы.';
const NO_PAGES = 'Не проверено: ни одна страница не загрузилась.';
const LIMITED_PART = 'Сайт ограничил запросы, поэтому часть проверок не сделана.';
const COMPARE_HEADING = '### Сверка с Agent Visibility Check';

// ─── Requests ───

// The Accept headers a run may send; `def` is what fetchBounded sends by itself.
const ACCEPT = {
  def: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  md: 'text/markdown',
  html: 'text/html, text/markdown;q=0.5',
  image: 'image/png',
  json: 'application/json',
};
const KIND = new Map(Object.entries(ACCEPT).map(([kind, value]) => [value, kind]));

const get = (url) => [url, ACCEPT.def];
const asMd = (url) => [url, ACCEPT.md];
const asHtml = (url) => [url, ACCEPT.html];
const asImage = (url) => [url, ACCEPT.image];
const refereeUrl = (url) => `${REFEREE}/api/agent-visibility?url=${encodeURIComponent(url)}`;

const mdUrl = (url) => (url.endsWith('/') ? `${url}index.md` : `${url}.md`);
const pageQuestions = (url) => [get(mdUrl(url)), asMd(url), asHtml(url), asImage(url)];
const SITE_QUESTIONS = [get(LLMS_URL), get(AI_URL), get(SKILLS_URL)];
const auditRequests = (paths) => [get(ROBOTS_URL), ...paths.map((p) => get(at(p))), get(PROBE_URL), get(SITEMAP_URL)];
const agentRequests = (paths) => [...paths.flatMap((p) => pageQuestions(at(p))), ...SITE_QUESTIONS];
const askedAs = (log, kind) => log.filter(([, accept]) => accept === ACCEPT[kind]).map(([url]) => url);

// ─── Answers ───

const MD_TYPE = 'text/markdown; charset=utf-8';
const MISSING = { status: 404, content_type: 'text/plain', body: 'not found' };
const THROW = 'throw';
const tooMany = { status: 429, body: 'Too Many Requests', headers: { 'retry-after': '1' } };
const plain = (body) => ({ status: 200, content_type: 'text/plain; charset=utf-8', body });
const redirect = (location) => ({ status: 301, body: '', headers: { location } });
const challenge = {
  status: 403,
  body: '<!doctype html><html><head><title>Just a moment</title></head><body>Checking your browser</body></html>',
  headers: { 'cf-mitigated': 'challenge' },
};

const ROBOTS = `User-agent: *\nContent-Signal: search=yes, ai-input=yes\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`;
const LLMS = `# Example Cards\n\n## Pages\n\n- [Home](${at('/index.md')}): the start page\n`;

const urlset = (urls) => ({
  status: 200,
  content_type: 'application/xml',
  body: '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    + `${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>\n`,
});

// A page the audit itself finds nothing blocking in, and that passes every agent check read
// from HTML. Each option takes one thing away.
function pageHtml(url, { linkTag = true, main = true, text = 12 } = {}) {
  const content = `<h1>Example Cards</h1><p>${'Карточки для изучения слов каждый день. '.repeat(text)}</p><a href="${HOME}">Главная</a>`;
  return '<!doctype html><html lang="ru"><head><title>Example Cards — карточки для изучения слов каждый день</title>'
    + '<meta name="description" content="Карточки для изучения слов: колоды по темам, повторение по расписанию и проверка себя.">'
    + '<meta property="og:image" content="https://cdn.cards.example.com/og.png">'
    + `<link rel="canonical" href="${url}">`
    + (linkTag ? `<link rel="alternate" type="text/markdown" href="${mdUrl(url)}">` : '')
    + '<script type="application/ld+json">{"@type":"WebPage"}</script>'
    + `</head><body>${main ? `<main>${content}</main>` : content}</body></html>`;
}

// The page and its .md neighbour. Every .md body names its page, so no two answers are equal.
function goodPage(url, { linkHeader = true, ...html } = {}) {
  const body = `# Example Cards ${new URL(url).pathname}\n\nКарточки для изучения слов.\n`;
  return {
    [url]: {
      def: {
        status: 200, body: pageHtml(url, html),
        headers: linkHeader ? { link: `<${mdUrl(url)}>; rel="alternate"; type="text/markdown"` } : {},
      },
      md: { status: 200, content_type: MD_TYPE, body, headers: { vary: 'Accept' } },
      image: { status: 406, content_type: 'text/plain', body: '' },
    },
    [mdUrl(url)]: { def: { status: 200, content_type: MD_TYPE, body, headers: { link: `<${url}>; rel="canonical"` } } },
  };
}

function goodSite(paths = ['/', '/blog/a'], { robots = ROBOTS } = {}) {
  const urls = paths.map(at);
  return Object.assign(
    {
      [ROBOTS_URL]: { def: plain(robots) },
      [PROBE_URL]: { def: MISSING },
      [SITEMAP_URL]: { def: urlset(urls) },
      [LLMS_URL]: { def: plain(LLMS) },
    },
    ...urls.map((url) => goodPage(url)),
  );
}

// What a site that publishes none of the agent files answers for them.
const AGENT_FILE = /\.md$|\/llms\.txt$|\/ai\.txt$|\/\.well-known\//;

function response(entry) {
  const chunks = [new TextEncoder().encode(entry.body ?? '')];
  let index = 0;
  return {
    status: entry.status,
    headers: {
      get: (name) => {
        const lower = name.toLowerCase();
        if (lower === 'content-type') return entry.content_type ?? 'text/html; charset=utf-8';
        return entry.headers?.[lower] ?? null;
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

// `script[url]` is `{ def, md, html, image, json }`: a server ignores Accept unless the entry
// names a variant. `override(url, kind)` answers first. An unknown URL throws, except the
// agent files, which answer 404. The polite sleep returns at once.
function harness(script, { override } = {}) {
  const log = [];
  const transport = async (url, init) => {
    const accept = init.headers.Accept;
    const kind = KIND.get(accept);
    log.push([url, accept]);
    let entry = override?.(url, kind);
    if (entry === undefined) {
      const variants = script[url];
      if (variants !== undefined) entry = variants[kind] ?? variants.def;
      else if (AGENT_FILE.test(url)) entry = MISSING;
    }
    if (entry === undefined || entry === THROW) throw new Error(`no answer for ${accept} ${url}`);
    return response(entry);
  };
  const hosts = { 'cards.example.com': [PUBLIC_IP], 'agent-visibility-check.netlify.app': [PUBLIC_IP], '127.0.0.1': ['127.0.0.1'] };
  const resolve = async (host) => {
    if (!(host in hosts)) throw new Error(`no fixture address for ${host}`);
    return hosts[host];
  };
  return { log, seams: { transport, resolve, polite: { sleep: async () => {} } } };
}

// A request only the agent part makes.
const isAgentRequest = (url, kind) => kind !== 'def' || AGENT_FILE.test(url);

// ─── The workspace ───

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-audit-agents-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

const wsDir = (home) => path.join(home, 'seo-machine', SITE);
const writeJsonFile = (file, value) => writeFile(file, JSON.stringify(value, null, 2));

// pages.json rows for every path but the home page; a blog or docs path sits under its surface.
const rowsFor = (paths, surface = true) => paths.filter((p) => p !== '/').map((p) => ({
  url: at(p), surface, file: `app/${p.split('/')[1]}/${p.split('/').slice(2).join('-') || 'index'}.md`,
}));

async function prepare(t, { paths = ['/', '/blog/a'], config = RU_CONFIG, rows, surfaces = SURFACES, state } = {}) {
  const home = await tempHome(t);
  const ws = wsDir(home);
  await mkdir(ws, { recursive: true });
  await writeJsonFile(path.join(ws, 'config.json'), config);
  await writeJsonFile(path.join(ws, 'pages.json'), { pages: rows ?? rowsFor(paths) });
  if (surfaces !== null) await writeJsonFile(path.join(ws, 'inventory.json'), surfaces);
  if (state !== undefined) await writeJsonFile(path.join(ws, 'audit.json'), state);
  return { home, ws };
}

const run = (home, h, extra = {}) =>
  runAudit({ site: SITE, home, env: {}, now: NOW, random, seams: h.seams, ...extra });

async function listReports(ws) {
  try {
    return (await readdir(path.join(ws, 'reports'))).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function readReport(ws, name) {
  const names = await listReports(ws);
  assert.ok(names.includes(name), `reports/${name} was not written; reports holds ${JSON.stringify(names)}`);
  return readFile(path.join(ws, 'reports', name), 'utf8');
}

const auditReport = (ws) => readReport(ws, `${DATE}-audit.md`);
const readState = async (ws) => JSON.parse(await readFile(path.join(ws, 'audit.json'), 'utf8'));

async function logStages(ws) {
  const text = await readFile(path.join(ws, 'log.md'), 'utf8');
  return text.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.split(' · ')[1]);
}

const lines = (md) => md.split('\n');

function section(md, heading) {
  const all = lines(md);
  const start = all.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${JSON.stringify(heading)}`);
  const rest = all.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return end === -1 ? rest : rest.slice(0, end);
}

function headLine(md, prefix = '**Что произошло:** ') {
  const found = lines(md).filter((l) => l.startsWith(prefix));
  assert.equal(found.length, 1, `expected exactly one line starting with ${JSON.stringify(prefix)}`);
  return found[0];
}

const hasLine = (md, line) => assert.ok(lines(md).includes(line), `missing line ${JSON.stringify(line)}`);

// ─── Saved agent entries ───

function entry(fails = [], { date = DATE, version = 1, unknowns = [] } = {}) {
  const status = (id) => (fails.includes(id) ? 'fail' : unknowns.includes(id) ? 'unknown' : 'pass');
  return {
    date, version, score: 10 - fails.length - unknowns.length, unknown: unknowns.length,
    checks: Object.fromEntries(IDS.map((id) => [id, status(id)])),
  };
}

// An earlier entry no run today would produce, so «kept» and «replaced» cannot look alike.
const OLD_ENTRY = entry(['serverHtml', 'semantics', 'markdownUrl', 'negotiation', 'linkTag'], { date: '2026-10-01' });
const KEPT_ENTRY = entry(['robots'], { date: '2026-09-20' });

// ─── I-1: agents off ───

test('I-1: with agents off the requests and every written file are the same as today', async (t) => {
  const runs = [];
  for (const extra of [{}, { agents: false }]) {
    const { home, ws } = await prepare(t);
    const h = harness(goodSite());
    const result = await run(home, h, extra);
    const files = {};
    for (const name of [path.join('reports', `${DATE}-audit.md`), 'log.md', 'audit.json']) {
      files[name] = await readFile(path.join(ws, name), 'utf8');
    }
    assert.deepEqual(h.log, auditRequests(['/', '/blog/a']));
    assert.deepEqual(await listReports(ws), [`${DATE}-audit.md`]);
    assert.equal(lines(files[path.join('reports', `${DATE}-audit.md`)]).includes(HEADING), false);
    assert.equal(files[path.join('reports', `${DATE}-audit.md`)].includes('ИИ-агенты'), false);
    assert.deepEqual(Object.keys(JSON.parse(files['audit.json'])), ['pages']);
    assert.deepEqual(Object.keys(result).sort(), ['limited', 'pages', 'reportPath', 'site', 'status']);
    runs.push(files);
  }
  assert.deepEqual(runs[1], runs[0]);
});

// ─── I-2: the audit's own result does not move ───

const AGENT_FAILURES = [
  {
    name: 'a 429 twice',
    answer: tooMany,
    tail: [get(at('/index.md')), get(at('/index.md'))],
  },
  {
    name: 'a 500',
    answer: { status: 500, content_type: 'text/plain', body: 'error' },
    tail: [
      get(at('/index.md')), asMd(HOME), get(at('/blog/a.md')), asMd(BLOG),
      get(LLMS_URL), get(at('/blog/llms.txt')), get(AI_URL), get(SKILLS_URL),
    ],
  },
  {
    name: 'a transport error',
    answer: THROW,
    tail: [
      get(at('/index.md')), asMd(HOME), get(at('/blog/a.md')), asMd(BLOG),
      get(LLMS_URL), get(at('/blog/llms.txt')), get(AI_URL), get(SKILLS_URL),
    ],
  },
];

for (const { name, answer, tail } of AGENT_FAILURES) {
  test(`I-2: agent requests answering ${name} come after the audit's own and leave its result as it was`, async (t) => {
    const override = (url, kind) => (isAgentRequest(url, kind) ? answer : undefined);
    const results = {};
    for (const agents of [false, true]) {
      const { home, ws } = await prepare(t);
      const h = harness(goodSite(), { override });
      const result = await run(home, h, { agents });
      results[agents] = {
        h, ws, result,
        outcome: {
          status: result.status, limited: result.limited, pages: result.pages, site: result.site,
          exit: exitCode(result), stages: await logStages(ws), audited: (await readState(ws)).pages,
        },
      };
    }
    const on = results[true];

    assert.deepEqual(on.h.log, [...auditRequests(['/', '/blog/a']), ...tail]);
    assert.deepEqual(on.outcome, results[false].outcome);
    assert.equal(on.outcome.status, 'ok');
    assert.equal(on.outcome.limited, false);
    assert.equal(on.outcome.exit, 0);
    assert.deepEqual(on.outcome.stages, ['audit']);
    const agentsSection = section(await auditReport(on.ws), HEADING);
    assert.equal(agentsSection.includes(LIMITED_PART), answer === tooMany);
  });
}

// ─── I-3: a site that already limited the audit ───

for (const { where, url, loaded } of [
  { where: 'a page', url: BLOG, loaded: [get(ROBOTS_URL), get(HOME), get(BLOG), get(BLOG)] },
  {
    where: 'the sitemap', url: SITEMAP_URL,
    loaded: [get(ROBOTS_URL), get(HOME), get(BLOG), get(PROBE_URL), get(SITEMAP_URL), get(SITEMAP_URL)],
  },
]) {
  test(`I-3: the site limited the audit at ${where} — no agent request, and the section says why`, async (t) => {
    const { home, ws } = await prepare(t);
    const h = harness(goodSite(), { override: (u) => (u === url ? tooMany : undefined) });

    const result = await run(home, h, { agents: true });

    assert.deepEqual(h.log, loaded);
    assert.equal(result.agents?.status, 'skipped');
    assert.equal(result.agents?.promptsPath, null);
    const md = await auditReport(ws);
    assert.deepEqual(section(md, HEADING).filter(Boolean), [SKIPPED]);
    assert.ok(headLine(md).includes('ИИ-агенты: не проверено'));
    assert.deepEqual(await listReports(ws), [`${DATE}-audit.md`]);
    assert.deepEqual(await logStages(ws), ['audit limited']);
  });
}

// ─── I-4: the sample ───

const sampled = (result) => result.agents?.pages?.map((p) => p.url);

test('I-4: with two surfaces the sample is home and the first page of each, out of five audited pages', async (t) => {
  const paths = ['/', '/blog/a', '/blog/b', '/docs/a', '/docs/b'];
  const { home, ws } = await prepare(t, { paths });
  const h = harness(goodSite(paths));

  const result = await run(home, h, { agents: true });

  const audited = ['/', '/blog/a', '/docs/a', '/blog/b', '/docs/b'];
  assert.deepEqual(h.log, [...auditRequests(audited), ...agentRequests(['/', '/blog/a', '/docs/a'])]);
  assert.deepEqual(result.pages.map((p) => p.url), audited.map(at));
  assert.deepEqual(sampled(result), [HOME, BLOG, at('/docs/a')]);
  assert.deepEqual((await readState(ws)).agents?.sample, [HOME, BLOG, at('/docs/a')]);
});

test('I-4: a catalog site takes one loaded page per kind, at most four — a 404 and a redirect are passed over', async (t) => {
  const paths = ['/', '/collections/a', '/collections/b', '/products/x', '/products/z', '/pages/about', '/blogs/news/first'];
  const { home } = await prepare(t, { config: BASIC_CONFIG, rows: rowsFor(paths, false), surfaces: null });
  const script = goodSite(paths);
  script[at('/collections/a')] = { def: MISSING };
  script[at('/products/x')] = { def: redirect(at('/products/moved')) };
  Object.assign(script, goodPage(at('/products/moved')));
  const h = harness(script);

  const result = await run(home, h, { agents: true });

  const sample = [HOME, at('/collections/b'), at('/products/z'), at('/pages/about')];
  assert.deepEqual(sampled(result), sample);
  assert.deepEqual(askedAs(h.log, 'md'), sample);
});

test('I-4: with explicit urls the sample is those pages: the first four that loaded, a trailing-slash redirect included', async (t) => {
  const paths = ['/blog/1', '/blog/old', '/blog/gone', '/blog/slash', '/blog/3', '/blog/4', '/blog/5'];
  const { home, ws } = await prepare(t, { paths });
  const script = goodSite(paths);
  script[at('/blog/old')] = { def: redirect(at('/blog/new')) };
  Object.assign(script, goodPage(at('/blog/new')));
  script[at('/blog/gone')] = { def: MISSING };
  script[at('/blog/slash')] = { def: redirect(at('/blog/slash/')) };
  Object.assign(script, goodPage(at('/blog/slash/')));
  const h = harness(script);

  const result = await run(home, h, { agents: true, urls: paths.map(at) });

  assert.deepEqual(sampled(result), [at('/blog/1'), at('/blog/slash'), at('/blog/3'), at('/blog/4')]);
  assert.deepEqual(askedAs(h.log, 'md'), [at('/blog/1'), at('/blog/slash/'), at('/blog/3'), at('/blog/4')]);
  assert.equal(h.log.some(([url]) => url === at('/blog/slash/index.md')), true);
  assert.equal(h.log.some(([url]) => url === at('/blog/5.md')), false);
  assert.equal(h.log.some(([url]) => url === HOME), false);
  // A run with explicit urls saves pages but no sample.
  assert.equal((await readState(ws)).agents?.pages?.[at('/blog/1')]?.score, 10);
});

test('I-4: a challenged page stands in only when its template has no loaded page, gets no request and reads «не проверено»', async (t) => {
  const paths = ['/', '/collections/a', '/collections/b', '/products/x'];
  const { home, ws } = await prepare(t, { config: BASIC_CONFIG, rows: rowsFor(paths, false), surfaces: null });
  const script = goodSite(paths);
  script[at('/collections/a')] = { def: challenge };
  script[at('/products/x')] = { def: challenge };
  const h = harness(script);

  const result = await run(home, h, { agents: true });

  assert.deepEqual(sampled(result), [HOME, at('/collections/b'), at('/products/x')]);
  const last = result.agents?.pages?.[2];
  assert.deepEqual([last?.state, last?.challenge, last?.score], ['challenged', 'cloudflare', null]);
  assert.deepEqual(h.log.filter(([url]) => url.startsWith(at('/products/x'))), [get(at('/products/x'))]);
  assert.deepEqual(askedAs(h.log, 'md'), [HOME, at('/collections/b')]);
  const md = await auditReport(ws);
  hasLine(md, '| `/products/x` | не проверено | — | сайт показал проверку на бота (Cloudflare) |');
  assert.ok(headLine(md).includes('ИИ-агенты: 10 из 10, проверено не всё'));
  assert.equal(md.includes('/collections/a` | не проверено'), false);
});

test('I-4: when the only page is challenged no agent request is made at all', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  const script = goodSite(['/']);
  script[HOME] = { def: challenge };
  const h = harness(script);

  await run(home, h, { agents: true });

  assert.deepEqual(h.log, auditRequests(['/']));
  assert.ok(headLine(await auditReport(ws)).includes('ИИ-агенты: не проверено'));
});

// ─── I-5: the report ───

test('I-5: the agent section ends the audit report and the head carries «ИИ-агенты: 10 из 10»', async (t) => {
  const { home, ws } = await prepare(t);
  const h = harness(goodSite());

  const result = await run(home, h, { agents: true });

  assert.deepEqual(h.log, [...auditRequests(['/', '/blog/a']), ...agentRequests(['/', '/blog/a'])]);
  const md = await auditReport(ws);
  assert.equal(lines(md).filter((l) => l.startsWith('## ')).at(-1), HEADING);
  assert.ok(headLine(md).includes('ИИ-агенты: 10 из 10'));
  const agentsSection = section(md, HEADING);
  assert.ok(agentsSection.includes('| `/` | 10 из 10 | — | — |'));
  assert.ok(agentsSection.includes('| `/blog/a` | 10 из 10 | — | — |'));
  assert.ok(agentsSection.includes('| 10 | есть llms.txt | да | да |'));
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.agents?.pages?.map((p) => p.score), [10, 10]);
});

test('I-5: two pages with different scores read «от 8 до 10 из 10»', async (t) => {
  const { home, ws } = await prepare(t);
  const script = goodSite();
  Object.assign(script, goodPage(BLOG, { linkTag: false, linkHeader: false }));
  const h = harness(script);

  await run(home, h, { agents: true });

  const md = await auditReport(ws);
  assert.ok(headLine(md).includes('ИИ-агенты: от 8 до 10 из 10'));
  hasLine(md, '| `/blog/a` | 8 из 10 | — | 7. тег link ведёт на Markdown |');
});

test('I-5: in English the heading is "How AI agents read the site" and the head reads "AI agents: 7 of 10"', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'], config: EN_CONFIG });
  const script = goodSite(['/']);
  Object.assign(script, goodPage(HOME, { linkTag: false, linkHeader: false }));
  delete script[LLMS_URL];
  const h = harness(script);

  const result = await run(home, h, { agents: true });

  const md = await auditReport(ws);
  assert.ok(headLine(md, '**What happened:** ').includes('AI agents: 7 of 10'));
  assert.ok(section(md, HEADING_EN).includes('| `/` | 7 of 10 | — | 7. a link tag points to the Markdown |'));
  hasLine(md, `Ready prompts for a coding agent, one per problem: [${DATE}-agents.md](${DATE}-agents.md).`);
  assert.equal(result.status, 'ok');
});

test('I-5: when no page loaded the section says so and nothing is asked', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  const script = goodSite(['/']);
  script[HOME] = { def: { status: 500, body: 'error' } };
  const h = harness(script);

  const result = await run(home, h, { agents: true });

  assert.deepEqual(h.log, auditRequests(['/']));
  assert.equal(result.agents?.status, 'none');
  assert.equal(result.agents?.promptsPath, null);
  const md = await auditReport(ws);
  assert.deepEqual(section(md, HEADING).filter(Boolean), [NO_PAGES]);
  assert.ok(headLine(md).includes('ИИ-агенты: не проверено'));
});

// ─── I-6: the prompts file ───

test('I-6: a failed check writes <date>-agents.md, then -2 and -3, links the name really written and keeps the earlier one', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  await mkdir(path.join(ws, 'reports'), { recursive: true });
  await writeFile(path.join(ws, 'reports', `${DATE}-agents.md`), 'an earlier file\n');
  const script = goodSite(['/']);
  delete script[LLMS_URL];

  const second = await run(home, harness(script), { agents: true });

  const written = `${DATE}-agents-2.md`;
  assert.deepEqual(Object.keys(second.agents ?? {}).sort(), ['pages', 'promptsPath', 'status']);
  assert.equal(second.agents?.status, 'ok');
  assert.equal(second.agents?.promptsPath, path.join(ws, 'reports', written));
  const doc = await readReport(ws, written);
  hasLine(doc, `# ${SITE} · ИИ-агенты ${DATE}`);
  hasLine(doc, '## Задания для агента');
  hasLine(doc, '### 10. есть llms.txt');
  hasLine(doc, `Проверь: curl -s '${LLMS_URL}' | head -5 показывает строку с # и названием.`);
  hasLine(await auditReport(ws), `Готовые задания для агента, по одному на проблему: [${written}](${written}).`);
  assert.equal(await readReport(ws, `${DATE}-agents.md`), 'an earlier file\n');

  const third = await run(home, harness(script), { agents: true });

  assert.equal(third.agents?.promptsPath, path.join(ws, 'reports', `${DATE}-agents-3.md`));
  assert.equal(await readReport(ws, written), doc);
  hasLine(await readReport(ws, `${DATE}-audit-2.md`),
    `Готовые задания для агента, по одному на проблему: [${DATE}-agents-3.md](${DATE}-agents-3.md).`);
});

for (const { name, override } of [
  { name: 'every check passes', override: undefined },
  { name: 'a check is only unknown', override: (url) => (url === at('/index.md') ? { status: 403, body: 'no' } : undefined) },
]) {
  test(`I-6: when ${name} no prompts file is written and promptsPath is null`, async (t) => {
    const { home, ws } = await prepare(t, { paths: ['/'] });

    const result = await run(home, harness(goodSite(['/']), { override }), { agents: true });

    assert.equal(result.agents?.status, 'ok');
    assert.equal(result.agents?.promptsPath, null);
    assert.deepEqual(await listReports(ws), [`${DATE}-audit.md`]);
    assert.equal((await auditReport(ws)).includes('Готовые задания'), false);
  });
}

test('I-6: a URL with `$(…)` and quotes reaches the prompts file only percent-encoded', async (t) => {
  const HOSTILE = at('/blog/deck?from=$(touch x)\'q"z');
  const ENCODED = at('/blog/deck?from=%24%28touch%20x%29%27q%22z');
  const { home, ws } = await prepare(t, { rows: [{ url: HOSTILE, surface: true, file: 'app/blog/deck.md' }] });
  const script = goodSite(['/']);
  script[HOSTILE] = { def: { status: 200, body: pageHtml(at('/blog/deck'), { text: 1, linkTag: false }) } };

  const result = await run(home, harness(script), { agents: true });

  assert.deepEqual(sampled(result), [HOME, HOSTILE]);
  const doc = await readReport(ws, `${DATE}-agents.md`);
  hasLine(doc, `Проверь: curl -s '${ENCODED}' показывает текст страницы.`);
  assert.equal(doc.includes('$('), false);
  assert.equal(doc.includes("x)'q"), false);
  assert.equal(doc.includes('\'q"z'), false);
  assert.equal(doc.includes('q"z'), false);
});

// ─── I-7: the state file ───

test('I-7: audit.json gains agents.sample and one entry per checked page', async (t) => {
  const { home, ws } = await prepare(t);

  await run(home, harness(goodSite()), { agents: true });

  assert.deepEqual((await readState(ws)).agents, {
    sample: [HOME, BLOG],
    pages: { [HOME]: entry(), [BLOG]: entry() },
  });
});

for (const agents of [false, true]) {
  test(`I-7: keys other than pages and agents survive a run with agents ${agents ? 'on' : 'off'}`, async (t) => {
    const saved = { sample: [at('/old')], pages: { [at('/old')]: OLD_ENTRY } };
    const { home, ws } = await prepare(t, {
      state: { pages: { [at('/x')]: { date: '2026-10-01', blocked: [], error: null } }, notes: { owner: 'keep me' }, agents: saved },
    });

    await run(home, harness(goodSite()), { agents });

    const state = await readState(ws);
    assert.deepEqual(state.notes, { owner: 'keep me' });
    assert.deepEqual(state.pages[at('/x')], { date: '2026-10-01', blocked: [], error: null });
    assert.deepEqual(state.pages[HOME], { date: DATE, blocked: [], error: null });
    assert.deepEqual(state.agents?.pages?.[at('/old')], OLD_ENTRY);
    if (!agents) assert.deepEqual(state.agents, saved);
  });
}

test('I-7: a result with a refused check does not replace an earlier entry, and is stored where there was none', async (t) => {
  const { home, ws } = await prepare(t, { state: { pages: {}, agents: { sample: [], pages: { [HOME]: OLD_ENTRY, [at('/old')]: KEPT_ENTRY } } } });
  const override = (url) => (url === at('/index.md') || url === at('/blog/a.md') ? THROW : undefined);

  await run(home, harness(goodSite(), { override }), { agents: true });

  assert.deepEqual((await readState(ws)).agents?.pages, {
    [HOME]: OLD_ENTRY,
    [BLOG]: entry([], { unknowns: ['markdownUrl'] }),
    [at('/old')]: KEPT_ENTRY,
  });
});

for (const { name, override } of [
  { name: 'skipped (the site limited the agent requests)', override: (url, kind) => (isAgentRequest(url, kind) ? tooMany : undefined) },
  { name: 'not_read (robots.txt could not be fetched)', override: (url) => (url === ROBOTS_URL ? THROW : undefined) },
]) {
  test(`I-7: a result with a check ${name} does not replace an earlier entry`, async (t) => {
    const { home, ws } = await prepare(t, { state: { pages: {}, agents: { sample: [], pages: { [HOME]: OLD_ENTRY } } } });
    const h = harness(goodSite(), { override });

    await run(home, h, { agents: true });

    assert.equal(h.log.some(([url]) => url === at('/index.md')), true, 'the agent part ran');
    const state = await readState(ws);
    assert.deepEqual(state.agents?.pages[HOME], OLD_ENTRY);
    assert.equal(state.agents?.pages[BLOG]?.date, DATE);
  });
}

test('I-7: an unknown of another code (a 403 on the .md) does replace the earlier entry', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'], state: { pages: {}, agents: { sample: [], pages: { [HOME]: OLD_ENTRY } } } });
  const override = (url) => (url === at('/index.md') ? { status: 403, body: 'no' } : undefined);

  await run(home, harness(goodSite(['/']), { override }), { agents: true });

  assert.deepEqual((await readState(ws)).agents?.pages, { [HOME]: entry([], { unknowns: ['markdownUrl'] }) });
});

test('I-7: a challenged page is never stored — an earlier entry stays and no new one appears', async (t) => {
  const paths = ['/', '/blog/a', '/docs/a'];
  const { home, ws } = await prepare(t, { paths, state: { pages: {}, agents: { sample: [], pages: { [BLOG]: OLD_ENTRY } } } });
  const script = goodSite(paths);
  script[BLOG] = { def: challenge };
  script[at('/docs/a')] = { def: challenge };

  await run(home, harness(script), { agents: true });

  assert.deepEqual((await readState(ws)).agents?.pages, { [BLOG]: OLD_ENTRY, [HOME]: entry() });
});

test('I-7: sample is replaced only by a full audit without --url whose agents status is ok', async (t) => {
  const kept = [at('/kept')];
  const { home, ws } = await prepare(t, { state: { pages: {}, agents: { sample: kept, pages: {} } } });
  const sample = async () => (await readState(ws)).agents?.sample;

  const explicit = await run(home, harness(goodSite()), { agents: true, urls: [BLOG] });
  assert.equal(explicit.agents?.status, 'ok');
  assert.deepEqual(await sample(), kept);

  const down = { status: 500, body: 'error' };
  const none = await run(home, harness(goodSite(), { override: (url) => (url === HOME || url === BLOG ? down : undefined) }), { agents: true });
  assert.equal(none.agents?.status, 'none');
  assert.deepEqual(await sample(), kept);

  const skipped = await run(home, harness(goodSite(), { override: (url) => (url === BLOG ? tooMany : undefined) }), { agents: true });
  assert.equal(skipped.agents?.status, 'skipped');
  assert.deepEqual(await sample(), kept);

  await run(home, harness(goodSite()), { agents: true });
  assert.deepEqual(await sample(), [HOME, BLOG]);
});

// ─── I-8: since last time ───

function changedSite() {
  const script = goodSite(['/']);
  Object.assign(script, goodPage(HOME, { linkHeader: false }));
  delete script[LLMS_URL];
  return script;
}
const EARLIER = ['serverHtml', 'semantics', 'markdownUrl', 'negotiation', 'linkTag'];

test('I-8: an earlier entry of the same version shows in «В прошлый раз», with what was fixed and what broke', async (t) => {
  const saved = { sample: [HOME], pages: { [HOME]: entry(EARLIER, { date: '2026-10-01' }) } };
  const { home, ws } = await prepare(t, { paths: ['/'], state: { pages: {}, agents: saved } });

  await run(home, harness(changedSite()), { agents: true });

  const agentsSection = section(await auditReport(ws), HEADING);
  assert.ok(agentsSection.includes('| `/` | 8 из 10 | 5 из 10 (2026-10-01) | 8. заголовок Link ведёт на Markdown |'),
    agentsSection.join('\n'));
  assert.ok(agentsSection.includes('С прошлого раза исправлено: текст страницы есть в HTML с сервера; разметка показывает, где содержание; у страницы есть версия .md; сервер отдаёт Markdown по запросу; тег link ведёт на Markdown.'));
  assert.ok(agentsSection.includes('С прошлого раза сломалось: заголовок Link ведёт на Markdown; есть llms.txt.'));
});

test('I-8: an entry of another version is ignored: «—» and nothing fixed or broken', async (t) => {
  const saved = { sample: [HOME], pages: { [HOME]: entry(EARLIER, { date: '2026-10-01', version: 2 }) } };
  const { home, ws } = await prepare(t, { paths: ['/'], state: { pages: {}, agents: saved } });

  await run(home, harness(changedSite()), { agents: true });

  const agentsSection = section(await auditReport(ws), HEADING);
  assert.ok(agentsSection.includes('| `/` | 8 из 10 | — | 8. заголовок Link ведёт на Markdown |'), agentsSection.join('\n'));
  assert.equal(agentsSection.some((l) => l.startsWith('С прошлого раза')), false);
});

// ─── I-9: the audit never fails because of the agent part ───

// Every way node:fs/promises can create the file answers EACCES for the agents file alone.
function refuseAgentsFile(t) {
  const fsp = createRequire(import.meta.url)('node:fs/promises');
  const originals = {};
  const hits = [];
  for (const [name, at_] of [['writeFile', 0], ['open', 0], ['appendFile', 0], ['rename', 1], ['link', 1], ['copyFile', 1]]) {
    originals[name] = fsp[name];
    fsp[name] = async (...args) => {
      if (/-agents(-\d+)?\.md$/.test(String(args[at_]))) {
        hits.push(String(args[at_]));
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originals[name](...args);
    };
  }
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(fsp, originals);
    syncBuiltinESMExports();
  });
  return hits;
}

test('I-9: a prompts file that cannot be written does not fail the audit, and nothing links to it', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  const script = goodSite(['/']);
  delete script[LLMS_URL];
  const hits = refuseAgentsFile(t);

  const result = await run(home, harness(script), { agents: true });

  assert.ok(hits.length >= 1, 'the run tried to write the agents file');
  assert.equal(result.status, 'ok');
  assert.equal(exitCode(result), 0);
  assert.equal(result.agents?.promptsPath, null);
  assert.deepEqual(await listReports(ws), [`${DATE}-audit.md`]);
  const md = await auditReport(ws);
  hasLine(md, HEADING);
  assert.equal(md.includes('-agents.md'), false);
  assert.deepEqual(await logStages(ws), ['audit']);
  assert.deepEqual((await readState(ws)).pages[HOME], { date: DATE, blocked: [], error: null });
});

// ─── I-10: robots.txt answering a server error ───

const DOWN_RU = 'Пока он отвечает ошибкой, роботы могут считать закрытым весь сайт.';
const DOWN_EN = 'While it fails, crawlers may treat the whole site as closed.';

for (const { locale, config, heading, line, sentence } of [
  { locale: 'Russian', config: RU_CONFIG, heading: '## Роботы', line: 'robots.txt не прочитан (503) — роботы не проверены', sentence: DOWN_RU },
  { locale: 'English', config: EN_CONFIG, heading: '## Robots', line: 'robots.txt not read (503) — crawlers not checked', sentence: DOWN_EN },
]) {
  test(`I-10: robots.txt answering 503 adds the whole-site sentence to the Robots section (${locale}); status and exit code stay`, async (t) => {
    const outcomes = [];
    for (const agents of [false, true]) {
      const { home, ws } = await prepare(t, { paths: ['/'], config });
      const override = (url) => (url === ROBOTS_URL ? { status: 503, body: 'down' } : undefined);
      const result = await run(home, harness(goodSite(['/']), { override }), { agents });
      const robots = section(await auditReport(ws), heading).join('\n');
      assert.ok(robots.includes(line), robots);
      assert.equal(robots.includes(sentence), agents, robots);
      outcomes.push([result.status, exitCode(result)]);
    }
    assert.deepEqual(outcomes[1], outcomes[0]);
  });
}

test('I-10: robots.txt that could not be fetched at all gets no such sentence', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  const override = (url) => (url === ROBOTS_URL ? THROW : undefined);

  await run(home, harness(goodSite(['/']), { override }), { agents: true });

  const md = await auditReport(ws);
  hasLine(md, HEADING);
  assert.ok(section(md, '## Роботы').includes('robots.txt не прочитан (IO) — роботы не проверены'));
  assert.equal(md.includes(DOWN_RU), false);
});

// ─── I-11: agents only — what is asked ───

test('I-11: the rescan asks for robots.txt, the saved sample on this origin and the agent questions, nothing else', async (t) => {
  const paths = ['/', '/blog/a', '/blog/b', '/docs/a', '/docs/b'];
  const sample = ['https://other.example.net/x', at('/docs/b'), at('/blog/b')];
  const { home } = await prepare(t, { paths, state: { pages: {}, agents: { sample, pages: {} } } });
  const h = harness(goodSite(paths));

  const result = await run(home, h, { agentsOnly: true });

  assert.deepEqual(h.log, [
    get(ROBOTS_URL), get(at('/docs/b')), get(at('/blog/b')), ...agentRequests(['/docs/b', '/blog/b']),
  ]);
  assert.deepEqual(sampled(result), [at('/docs/b'), at('/blog/b')]);
});

test('I-11: a saved sample longer than four is cut at four', async (t) => {
  const paths = ['/blog/1', '/blog/2', '/blog/3', '/blog/4', '/blog/5'];
  const { home } = await prepare(t, { paths, state: { pages: {}, agents: { sample: paths.map(at), pages: {} } } });
  const h = harness(goodSite(paths));

  await run(home, h, { agentsOnly: true });

  const four = paths.slice(0, 4);
  assert.deepEqual(h.log, [get(ROBOTS_URL), ...four.map((p) => get(at(p))), ...agentRequests(four)]);
});

test('I-11: explicit urls win over the saved sample, at most four of them', async (t) => {
  const paths = ['/blog/1', '/blog/2', '/blog/3', '/blog/4', '/blog/5', '/blog/kept'];
  const { home } = await prepare(t, { paths, state: { pages: {}, agents: { sample: [at('/blog/kept')], pages: {} } } });
  const h = harness(goodSite(paths));

  await run(home, h, { agentsOnly: true, urls: paths.slice(0, 5).map(at) });

  const four = paths.slice(0, 4);
  assert.deepEqual(h.log, [get(ROBOTS_URL), ...four.map((p) => get(at(p))), ...agentRequests(four)]);
});

test('I-11: with no saved sample the default order is walked until every template has a loaded page', async (t) => {
  const paths = ['/', '/blog/a', '/blog/b', '/docs/a', '/docs/b'];
  const { home } = await prepare(t, { paths });
  const script = goodSite(paths);
  script[BLOG] = { def: MISSING };
  const h = harness(script);

  const result = await run(home, h, { agentsOnly: true });

  assert.deepEqual(h.log.slice(0, 5), [get(ROBOTS_URL), get(HOME), get(BLOG), get(at('/docs/a')), get(at('/blog/b'))]);
  assert.deepEqual([...(sampled(result) ?? [])].sort(), [HOME, at('/blog/b'), at('/docs/a')]);
  for (const url of [at('/docs/b'), PROBE_URL, SITEMAP_URL]) {
    assert.equal(h.log.some(([u]) => u === url), false, `${url} was asked`);
  }
});

test('I-11: the search for loaded pages stops after 12 page requests', async (t) => {
  const blog = Array.from({ length: 20 }, (_, i) => `/blog/${i + 1}`);
  const { home } = await prepare(t, { paths: ['/', ...blog] });
  const script = goodSite(['/']);
  for (const p of blog) script[at(p)] = { def: MISSING };
  const h = harness(script);

  await run(home, h, { agentsOnly: true });

  const pageRequests = askedAs(h.log, 'def').filter((url) => url === HOME || /\/blog\/\d+$/.test(url));
  assert.deepEqual(pageRequests, [HOME, ...blog.slice(0, 11).map(at)]);
});

// ─── I-12: agents only — what is written ───

test('I-12: the rescan writes <date>-agents.md with scores and prompts, no audit report, and changes only agents.pages', async (t) => {
  const state = {
    pages: { [at('/x')]: { date: '2026-10-01', blocked: [], error: null } },
    notes: 'keep me',
    agents: { sample: [HOME, BLOG], pages: { [at('/old')]: OLD_ENTRY } },
  };
  const { home, ws } = await prepare(t, { state });
  const script = goodSite();
  delete script[LLMS_URL];

  const result = await run(home, harness(script), { agentsOnly: true });

  assert.deepEqual(await listReports(ws), [`${DATE}-agents.md`]);
  assert.equal(result.reportPath, path.join(ws, 'reports', `${DATE}-agents.md`));
  const doc = await readReport(ws, `${DATE}-agents.md`);
  hasLine(doc, `# ${SITE} · ИИ-агенты ${DATE}`);
  hasLine(doc, '| `/blog/a` | 9 из 10 | — | 10. есть llms.txt |');
  hasLine(doc, '## Задания для агента');
  hasLine(doc, '### 10. есть llms.txt');
  assert.deepEqual(await logStages(ws), ['audit agents']);
  assert.deepEqual(await readState(ws), {
    ...state,
    agents: {
      sample: [HOME, BLOG],
      pages: { [at('/old')]: OLD_ENTRY, [HOME]: entry(['llmsTxt']), [BLOG]: entry(['llmsTxt']) },
    },
  });

  const again = await run(home, harness(script), { agentsOnly: true });

  assert.equal(again.reportPath, path.join(ws, 'reports', `${DATE}-agents-2.md`));
  assert.equal(await readReport(ws, `${DATE}-agents.md`), doc);
});

test('I-12: a clean rescan still writes the file, with nothing to fix', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });

  await run(home, harness(goodSite(['/'])), { agentsOnly: true });

  const doc = await readReport(ws, `${DATE}-agents.md`);
  hasLine(doc, 'Исправлять нечего.');
  hasLine(doc, '| `/` | 10 из 10 | — | — |');
  assert.deepEqual(await listReports(ws), [`${DATE}-agents.md`]);
});

// ─── I-13: agents only — the result ───

test('I-13: a rescan returns ok, not limited, its report and its pages, and exits 0 with failing checks', async (t) => {
  const { home, ws } = await prepare(t);
  const script = goodSite();
  delete script[LLMS_URL];

  const result = await run(home, harness(script), { agentsOnly: true });

  assert.deepEqual(Object.keys(result).sort(), ['agents', 'limited', 'pages', 'reportPath', 'status']);
  assert.equal(result.status, 'ok');
  assert.equal(result.limited, false);
  assert.equal(result.reportPath, path.join(ws, 'reports', `${DATE}-agents.md`));
  assert.deepEqual(result.pages.map((p) => p.url), [HOME, BLOG]);
  assert.equal(result.agents?.status, 'ok');
  assert.equal(exitCode(result), 0);
});

test('I-13: limited before one page was read — status limited, no pages, exit 4', async (t) => {
  const saved = { sample: [HOME, BLOG], pages: { [HOME]: OLD_ENTRY } };
  const { home, ws } = await prepare(t, { state: { pages: {}, agents: saved } });
  const h = harness(goodSite(), { override: (url) => (url === HOME ? tooMany : undefined) });

  const result = await run(home, h, { agentsOnly: true });

  assert.deepEqual(h.log, [get(ROBOTS_URL), get(HOME), get(HOME)]);
  assert.equal(result.status, 'limited');
  assert.equal(result.limited, true);
  assert.deepEqual(result.pages, []);
  assert.equal(exitCode(result), 4);
  // A limited rescan is still a rescan: no audit report, and the saved results stand.
  assert.equal((await listReports(ws)).includes(`${DATE}-audit.md`), false);
  assert.deepEqual((await readState(ws)).agents, saved);
});

test('I-13: limited after pages were read — status limited, exit 0', async (t) => {
  const { home } = await prepare(t);
  const h = harness(goodSite(), { override: (url, kind) => (isAgentRequest(url, kind) ? tooMany : undefined) });

  const result = await run(home, h, { agentsOnly: true });

  assert.equal(result.status, 'limited');
  assert.equal(result.limited, true);
  assert.deepEqual(result.pages.map((p) => p.url), [HOME, BLOG]);
  assert.equal(exitCode(result), 0);
});

// ─── I-14: the comparison ───

// The other service's answer: its own words and links around the only fields we read.
function refereeAnswer(failed = []) {
  return {
    status: 200,
    content_type: 'application/json',
    body: JSON.stringify({
      score: 'SALES-SCORE 2 of 10',
      checks: IDS.map((id) => ({
        id, passed: !failed.includes(id), details: `SALES-DETAIL ${id}`,
        prompt: 'SALES-PROMPT paste our fix', link: 'https://sales.example.net/fix',
      })),
      cta: 'SALES-CTA book a call at https://sales.example.net/call',
    }),
  };
}

function comparedSite() {
  const script = goodSite();
  delete script[LLMS_URL];
  script[refereeUrl(HOME)] = { json: refereeAnswer(['llmsTxt']) };
  script[refereeUrl(BLOG)] = { json: refereeAnswer(['llmsTxt', 'linkHeader']) };
  return script;
}

const COMPARE_LINES = [
  '- `/`: совпали все 10',
  '- `/blog/a`: расходятся: заголовок Link ведёт на Markdown (у нас «да», у них «нет»)',
];
const REFEREE_REQUESTS = [[refereeUrl(HOME), ACCEPT.json], [refereeUrl(BLOG), ACCEPT.json]];

test('I-14: compare asks the other service after the agent part and adds one line per page; scores stay', async (t) => {
  const { home, ws } = await prepare(t);
  const h = harness(comparedSite());

  const result = await run(home, h, { agents: true, compare: true });

  assert.deepEqual(h.log.slice(-2), REFEREE_REQUESTS);
  assert.equal(h.log.filter(([url]) => url.startsWith(REFEREE)).length, 2);
  assert.deepEqual(result.agents?.pages?.map((p) => p.score), [9, 9]);
  const md = await auditReport(ws);
  const agentsSection = section(md, HEADING);
  const start = agentsSection.indexOf(COMPARE_HEADING);
  assert.notEqual(start, -1, 'the comparison heading is missing');
  assert.deepEqual(agentsSection.slice(start + 1).filter((l) => l.startsWith('- ')), COMPARE_LINES);
  const doc = await readReport(ws, `${DATE}-agents.md`);
  for (const line of [COMPARE_HEADING, ...COMPARE_LINES]) hasLine(doc, line);
  for (const text of [md, doc]) assert.doesNotMatch(text, /SALES|sales\.example\.net/);
});

test('I-14: without compare nothing is asked of the other service', async (t) => {
  const { home, ws } = await prepare(t);
  const h = harness(comparedSite());

  await run(home, h, { agents: true });

  const md = await auditReport(ws);
  hasLine(md, HEADING);
  assert.equal(h.log.some(([url]) => url.startsWith(REFEREE)), false);
  assert.equal(md.includes(COMPARE_HEADING), false);
});

test('I-14: a rescan with compare carries the comparison in the agents file', async (t) => {
  const { home, ws } = await prepare(t);
  const h = harness(comparedSite());

  await run(home, h, { agentsOnly: true, compare: true });

  assert.deepEqual(h.log.slice(-2), REFEREE_REQUESTS);
  const doc = await readReport(ws, `${DATE}-agents.md`);
  for (const line of [COMPARE_HEADING, ...COMPARE_LINES]) hasLine(doc, line);
  assert.doesNotMatch(doc, /SALES|sales\.example\.net/);
});

// ─── I-15: unattended runs ───

for (const extra of [{ agents: true }, { agentsOnly: true }]) {
  test(`I-15: compare in an unattended run is refused before any request (${Object.keys(extra)[0]})`, async (t) => {
    const { home, ws } = await prepare(t);
    const h = harness(comparedSite());

    await assert.rejects(
      async () => run(home, h, { ...extra, compare: true, env: { SEO_MACHINE_UNATTENDED: '1' } }),
      (err) => err.code === 'AUDIT_COMPARE_REFUSED',
    );

    assert.deepEqual(h.log, []);
    assert.deepEqual(await listReports(ws), []);
  });
}

// ─── I-16 and I-17: the command line ───

// Loaded into every CLI child: DNS answers a public address and fetch answers from the
// fixture file, or throws when there is none, so a child can never reach the network.
const PRELOAD = `
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const file = process.env.AUDIT_FIXTURES;
const script = file ? JSON.parse(readFileSync(file, 'utf8')) : null;
const KIND = ${JSON.stringify(Object.fromEntries(KIND))};
dns.promises.lookup = async () => [{ address: '${PUBLIC_IP}', family: 4 }];
syncBuiltinESMExports();
globalThis.fetch = async (url, init) => {
  if (!script) throw new Error('no live fetch in tests');
  const variants = script[url];
  const entry = (variants && (variants[KIND[init.headers.Accept]] ?? variants.def)) ?? { status: 404, body: 'not found' };
  return new Response(entry.body ?? '', {
    status: entry.status,
    headers: { 'content-type': entry.content_type ?? 'text/html; charset=utf-8', ...entry.headers },
  });
};
`;

async function cli(home, args, { fixtures, env: extra = {} } = {}) {
  const preload = path.join(home, 'preload.mjs');
  await writeFile(preload, PRELOAD);
  const emptyBin = path.join(home, 'empty-bin');
  await mkdir(emptyBin, { recursive: true });
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;
  delete env.SEO_MACHINE_UNATTENDED;
  delete env.AUDIT_FIXTURES;
  Object.assign(env, extra);
  if (fixtures) {
    env.AUDIT_FIXTURES = path.join(home, 'fixtures.json');
    await writeJsonFile(env.AUDIT_FIXTURES, fixtures);
  }
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', pathToFileURL(preload).href, AUDIT_SCRIPT, ...args], { env, cwd: REPO, timeout: 40000 },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr }));
  });
}

// `.test` is refused by the fetch policy before any resolve or socket: no page loads.
const refusedSite = (t) => prepare(t, { config: { origin: 'https://cards.test', ui_locale: 'ru' }, rows: [], surfaces: null });

const outputLines = (stdout) => stdout.split('\n').filter((l) => l !== '');
const onlyReport = async (ws) => {
  const names = await listReports(ws);
  assert.equal(names.length, 1, `expected one report, found ${JSON.stringify(names)}`);
  return readFile(path.join(ws, 'reports', names[0]), 'utf8');
};

test('I-16: the command line runs the agent checks by default and --no-agents turns them off', async (t) => {
  const on = await refusedSite(t);
  const byDefault = await cli(on.home, ['--site', SITE]);
  assert.equal(byDefault.code, 3, byDefault.stderr);
  const md = await onlyReport(on.ws);
  assert.deepEqual(section(md, HEADING).filter(Boolean), [NO_PAGES]);
  assert.ok(headLine(md).includes('ИИ-агенты: не проверено'));

  const off = await refusedSite(t);
  const without = await cli(off.home, ['--site', SITE, '--no-agents']);
  assert.equal(without.code, 3, without.stderr);
  assert.equal((await onlyReport(off.ws)).includes('ИИ-агенты'), false);
});

for (const { flags, control } of [
  { flags: ['--agents-only', '--no-agents'], control: ['--agents-only'] },
  { flags: ['--agents-only', '--preview', 'http://127.0.0.1:9', '--url', 'https://cards.test/x'], control: ['--agents-only'] },
  { flags: ['--compare', '--no-agents'], control: ['--compare'] },
  { flags: ['--compare', '--preview', 'http://127.0.0.1:9', '--url', 'https://cards.test/x'], control: ['--compare'] },
]) {
  const pair = flags.filter((f) => f.startsWith('--') && f !== '--url').join(' with ');
  test(`I-16: ${pair} prints the usage line and exits 2 before anything runs`, async (t) => {
    const refused = await refusedSite(t);
    const { code, stdout, stderr } = await cli(refused.home, ['--site', SITE, ...flags]);
    assert.equal(code, 2);
    assert.match(stderr, /^usage: node scripts\/audit\.mjs /);
    assert.equal(stdout, '');
    assert.deepEqual(await listReports(refused.ws), []);

    // The flag on its own is a known one, so the refusal above is about the pair.
    const alone = await refusedSite(t);
    const accepted = await cli(alone.home, ['--site', SITE, ...control]);
    assert.equal(accepted.code, control[0] === '--agents-only' ? 0 : 3, accepted.stderr);
  });
}

test('I-16: a preview never runs agent checks', async (t) => {
  const origin = 'http://127.0.0.1:4321';
  const preview = await prepare(t);
  const script = goodSite();
  script[`${origin}/blog/a`] = script[BLOG];
  const h = harness(script);

  const result = await run(preview.home, h, { preview: origin, urls: [BLOG], agents: true });

  assert.deepEqual(h.log, [get(ROBOTS_URL), get(`${origin}/blog/a`)]);
  assert.equal('agents' in result, false);
  assert.equal((await readReport(preview.ws, `${DATE}-audit-preview.md`)).includes('ИИ-агенты'), false);

  const full = await prepare(t);
  await run(full.home, harness(goodSite()), { agents: true });
  hasLine(await auditReport(full.ws), HEADING);
});

test('I-15: --compare with SEO_MACHINE_UNATTENDED set exits 1 with AUDIT_COMPARE_REFUSED and writes nothing', async (t) => {
  const { home, ws } = await refusedSite(t);

  const { code, stdout, stderr } = await cli(home, ['--site', SITE, '--compare'], { env: { SEO_MACHINE_UNATTENDED: '1' } });

  assert.equal(code, 1);
  assert.match(stderr, /^AUDIT_COMPARE_REFUSED: /);
  assert.equal(stdout, '');
  assert.deepEqual(await listReports(ws), []);
});

test('I-17: a full run prints the report path, the head and, last, the path of the prompts file', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  const fixtures = goodSite(['/']);
  delete fixtures[LLMS_URL];

  const { code, stdout, stderr } = await cli(home, ['--site', SITE], { fixtures });

  assert.equal(code, 0, stderr);
  const out = outputLines(stdout);
  const names = await listReports(ws);
  assert.equal(names.length, 2, `expected the report and the prompts file, found ${JSON.stringify(names)}`);
  const report = names.find((n) => /^\d{4}-\d{2}-\d{2}-audit\.md$/.test(n));
  const prompts = names.find((n) => /^\d{4}-\d{2}-\d{2}-agents\.md$/.test(n));
  assert.equal(out[0], path.join(ws, 'reports', report));
  assert.ok(out.includes(headLine(await readFile(out[0], 'utf8'))), 'stdout carries the report head');
  assert.equal(out.at(-1), path.join(ws, 'reports', prompts));
});

test('I-17: --agents-only prints the agents file path first', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  const fixtures = goodSite(['/']);
  delete fixtures[LLMS_URL];

  const { code, stdout, stderr } = await cli(home, ['--site', SITE, '--agents-only'], { fixtures });

  assert.equal(code, 0, stderr);
  const names = await listReports(ws);
  assert.equal(names.length, 1);
  assert.match(names[0], /^\d{4}-\d{2}-\d{2}-agents\.md$/);
  assert.equal(outputLines(stdout)[0], path.join(ws, 'reports', names[0]));
});

test('I-16: --compare adds the comparison to the run', async (t) => {
  const { home, ws } = await prepare(t, { paths: ['/'] });
  const fixtures = goodSite(['/']);
  fixtures[refereeUrl(HOME)] = { json: refereeAnswer() };

  const { code, stderr } = await cli(home, ['--site', SITE, '--compare'], { fixtures });

  assert.equal(code, 0, stderr);
  const md = await onlyReport(ws);
  hasLine(md, COMPARE_HEADING);
  hasLine(md, '- `/`: совпали все 10');
});
