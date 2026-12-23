// Detect run — acceptance tests for scripts/detect.mjs.
// Integration style: the run composes the REAL scripts/lib/{fetch,inventory,workspace}.mjs.
// Boundaries: a fresh temp home and a temp fixture repo per test (real files on
// disk), a scripted transport keyed by URL and a fixed resolver injected through
// `seams`, a fixed clock. A suite-level trap replaces `globalThis.fetch`; the
// last test asserts it was never reached.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, access, chmod } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runDetect, summaryLines } from '../scripts/detect.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DETECT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'detect.mjs');

// ─── The suite-level live-fetch trap ───
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const NOW = new Date('2026-10-13T09:00:00Z');
const LOG_PREFIX = '- 2026-10-13 09:00 UTC · detect · ';
const PUBLIC_IP = '93.184.216.34';
const CARDS = 'https://cards.example.com';
const YACHTS = 'https://yachts.example.com';
const BLOG_DIR = 'packages/web/content/blog';
const INSIGHTS_DIR = 'content/insights';

// ─── The scripted seams (shapes copied from tests/fetch.test.mjs) ───

// `script` maps a URL (normalised through `new URL().href`, so `https://x.y`
// and `https://x.y/` are one key) to `{ status, body, content_type,
// x_robots_tag, location }`. Every call is logged; a URL with no entry throws.
function fixtureTransport(script, log) {
  const table = Object.fromEntries(Object.entries(script).map(([url, entry]) => [new URL(url).href, entry]));
  return async (url, init) => {
    log.push({ url, method: init.method });
    const entry = table[new URL(url).href];
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
    entry.requests = (entry.requests ?? 0) + 1;
    // `hold`: the response never arrives; the fetcher's own deadline must end it.
    if (entry.hold) {
      entry.onHold(init.signal);
      return new Promise(() => {});
    }
    // `bytes`: raw Uint8Array chunks, yielded as given (a shared chunk may repeat).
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
            next: () => Promise.resolve(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
            return: async () => { entry.cancelled = true; return { done: true }; },
          };
        },
      },
    };
  };
}

function fixtureResolver(map, received) {
  return async (hostname) => {
    if (received !== undefined) received.push(hostname);
    if (!(hostname in map)) throw new Error(`no fixture address for ${hostname}`);
    return map[hostname];
  };
}

const RESOLVER_MAP = { 'cards.example.com': [PUBLIC_IP], 'yachts.example.com': [PUBLIC_IP] };

// ─── Wire fixtures ───

const xml = (body) => ({ status: 200, content_type: 'application/xml', body });
const urlset = (urls) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  urls.map((u) => `  <url><loc>${u}</loc></url>\n`).join('') + '</urlset>\n';
const sitemapIndex = (urls) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  urls.map((u) => `  <sitemap><loc>${u}</loc></sitemap>\n`).join('') + '</sitemapindex>\n';
const html = (lang, extraHead = '') =>
  `<!doctype html><html${lang === null ? '' : ` lang="${lang}"`}><head><title>Home</title>${extraHead}</head>` +
  `<body><h1>Home</h1><p>Welcome.</p></body></html>`;
const SPA_SHELL = '<!doctype html><html lang="en"><head><title>Example Yachts</title></head><body><div id="root"></div>' +
  '<script type="module" src="/assets/index.js"></script></body></html>';
const NOT_FOUND = { status: 404, body: 'Not found' };

// cards.example.com: robots → one index → two child urlsets (3 + 2 URLs, `/blog/a` shared → 4 unique).
const CARDS_PAGES_URLS = [`${CARDS}/`, `${CARDS}/pricing`, `${CARDS}/blog/a`];
const CARDS_BLOG_URLS = [`${CARDS}/blog/a`, `${CARDS}/ru/blog/a`];

function cardsScript(overrides = {}) {
  return {
    [`${CARDS}/robots.txt`]: { status: 200, content_type: 'text/plain', body: `User-agent: *\nAllow: /\n\nSitemap: ${CARDS}/sitemap-index.xml\n` },
    [`${CARDS}/sitemap-index.xml`]: xml(sitemapIndex([`${CARDS}/sitemap-pages.xml`, `${CARDS}/sitemap-blog.xml`])),
    [`${CARDS}/sitemap-pages.xml`]: xml(urlset(CARDS_PAGES_URLS)),
    [`${CARDS}/sitemap-blog.xml`]: xml(urlset(CARDS_BLOG_URLS)),
    [`${CARDS}/`]: { status: 200, body: html('en-GB') },
    ...overrides,
  };
}

// yachts.example.com: robots → `sitemap-index.xml` → one child urlset of 3 pages; the
// insights are not in any sitemap, so the surface is found by the route probe.
const YACHTS_PAGE_URLS = [`${YACHTS}/`, `${YACHTS}/about`, `${YACHTS}/charter`];
const YACHTS_PROBE = `${YACHTS}/insights/loa-explained`;

// The soft-404 control. The suite injects
// `seams.random` returning these 8 bytes, so the control URL is fixed.
const FIXED_RANDOM_HEX = '0123456789abcdef';
const fixedRandom = () => Buffer.from(FIXED_RANDOM_HEX, 'hex');
const CHECK = `seo-machine-check-${FIXED_RANDOM_HEX}`;
const YACHTS_CONTROL = `${YACHTS}/insights/${CHECK}`;

// Real titles from the live runs on yachts.example.com and cards.example.com.
const YACHTS_INSIGHT_TITLE = "Length Explained for Yacht Selection: A Buyer's Guide";
const YACHTS_SHELL_TITLE = 'Example Yachts — Yacht Platform';
const CARDS_SHELL_TITLE = 'Example Cards — AI Flashcards from Your Language Lessons';
const page = (title, extraHead = '') =>
  `<!doctype html><html lang="en"><head>${title === null ? '' : `<title>${title}</title>`}${extraHead}</head>` +
  `<body><div id="root"></div></body></html>`;
const NOINDEX_FOLLOW = '<meta name="robots" content="noindex,follow">';

function yachtsScript(overrides = {}) {
  return {
    [`${YACHTS}/robots.txt`]: { status: 200, content_type: 'text/plain', body: `User-agent: *\nAllow: /\nSitemap: ${YACHTS}/sitemap-index.xml\n` },
    [`${YACHTS}/sitemap-index.xml`]: xml(sitemapIndex([`${YACHTS}/sitemap-pages.xml`])),
    [`${YACHTS}/sitemap-pages.xml`]: xml(urlset(YACHTS_PAGE_URLS)),
    [`${YACHTS}/`]: { status: 200, body: html(null) },
    // Live: a real insight is 200, noindex,follow, with its own title; a made-up
    // insight URL is 200 with the app-shell title.
    [YACHTS_PROBE]: { status: 200, body: page(YACHTS_INSIGHT_TITLE, NOINDEX_FOLLOW) },
    [YACHTS_CONTROL]: { status: 200, body: page(YACHTS_SHELL_TITLE) },
    ...overrides,
  };
}

// ─── Fixture repos on disk ───

async function tempDir(t, prefix) {
  // realpath: os.tmpdir() is a symlink on macOS; the run may resolve it.
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

const post = (title, extra = '') => `---\ntitle: ${title}\ndescription: A post\ndate: 2026-01-01\n${extra}---\n\nBody.\n`;

const CARDS_FILES = {
  'package.json': JSON.stringify({ name: 'cards', private: true, workspaces: ['packages/*'], dependencies: { next: '15.0.0' }, scripts: { test: 'vitest', 'check:all': 'tsc' } }, null, 2),
  'packages/web/package.json': JSON.stringify({
    name: '@cards/web',
    dependencies: { react: '19.0.0', vite: '6.0.0' },
    scripts: { build: 'vite build', 'verify:raw-html': 'node scripts/verify.mjs', dev: 'vite' },
  }, null, 2),
  [`${BLOG_DIR}/a.en.md`]: post('Alpha'),
  [`${BLOG_DIR}/a.ru.md`]: post('Альфа'),
  [`${BLOG_DIR}/b.en.md`]: post('Beta'),
  'packages/web/src/blog/indexnow.ts': 'export async function pingIndexNow() {}\n',
  'node_modules/x/content/blog/c.en.md': post('Decoy'),
};

async function cardsRepo(t, extra = {}, omit = []) {
  const repo = await tempDir(t, 'seo-detect-cards-');
  const files = { ...CARDS_FILES, ...extra };
  for (const key of omit) delete files[key];
  await writeTree(repo, files);
  return repo;
}

async function yachtsRepo(t) {
  const repo = await tempDir(t, 'seo-detect-yachts-');
  await writeTree(repo, {
    'README.md': '# Example Yachts content\n',
    'content/insights/en/A001--x.md': '---\nmaterial_id: A001\nlanguage: en\ntitle: LOA explained\nslug: loa-explained\n---\n\nBody.\n',
    'content/insights/de/A001--x.md': '---\nmaterial_id: A001\nlanguage: de\ntitle: LOA erklärt\nslug: loa-erklaert\n---\n\nText.\n',
  });
  return repo;
}

// ─── Run helpers ───

// `random: null` leaves the run on its default random source.
async function detect(t, { site = CARDS, repo, script, home, received, resolve, random = fixedRandom, gh } = {}) {
  const runHome = home ?? (await tempDir(t, 'seo-detect-home-'));
  const log = [];
  const seams = { transport: fixtureTransport(script, log), resolve: resolve ?? fixtureResolver(RESOLVER_MAP, received) };
  if (gh) seams.gh = gh;
  if (random !== null) seams.random = random;
  const result = await runDetect({
    site,
    repo,
    home: runHome,
    env: {},
    now: NOW,
    seams,
  });
  return { result, log, home: runHome, ws: path.join(runHome, 'seo-machine', new URL(site.includes('://') ? site : `https://${site}`).hostname) };
}

const readJsonFile = async (file) => JSON.parse(await readFile(file, 'utf8'));
const pagesOf = async (ws) => (await readJsonFile(path.join(ws, 'pages.json'))).pages;
const rowFor = (pages, url) => {
  const rows = pages.filter((p) => p.url === url);
  assert.equal(rows.length, 1, `expected exactly one pages.json row for ${url}`);
  return rows[0];
};
const logEntries = (text) => text.split('\n').filter((l) => l.startsWith('- '));
const exists = async (file) => access(file).then(() => true, () => false);
const fetchedUrls = (log) => log.map((entry) => new URL(entry.url).href);
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));
const PROBE_KEYS = ['url', 'status', 'noindex', 'soft404'];
const scriptNames = (scripts) => (Array.isArray(scripts) ? [...scripts] : Object.keys(scripts ?? {})).sort();

// `## Heading` → trimmed body, in document order.
function mdSections(md) {
  const out = new Map();
  for (const part of md.split(/^## /m).slice(1)) {
    const nl = part.indexOf('\n');
    out.set((nl === -1 ? part : part.slice(0, nl)).trim(), nl === -1 ? '' : part.slice(nl + 1).trim());
  }
  return out;
}

// Every `#` and `##` heading of the surface.md body, in order, as written.
function headings(md) {
  return md.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n').filter((line) => /^#{1,2} \S/.test(line)).map((line) => line.trimEnd());
}

// ─── origin ───

test('cards.example.com, https://cards.example.com/ and https://cards.example.com/blog all give origin https://cards.example.com and workspace <home>/seo-machine/cards.example.com', async (t) => {
  const repo = await cardsRepo(t);
  for (const site of ['cards.example.com', 'https://cards.example.com/', 'https://cards.example.com/blog']) {
    const home = await tempDir(t, 'seo-detect-home-');
    const log = [];
    const result = await runDetect({
      site, repo, home, env: {}, now: NOW,
      seams: { transport: fixtureTransport(cardsScript(), log), resolve: fixtureResolver(RESOLVER_MAP) },
    });
    assert.equal(result.origin, 'https://cards.example.com', `origin for --site ${site}`);
    assert.equal(result.workspace, path.join(home, 'seo-machine', 'cards.example.com'), `workspace for --site ${site}`);
    assert.equal(await exists(path.join(home, 'seo-machine', 'cards.example.com', 'inventory.json')), true);
    // The origin, not the given path, roots the fetches.
    assert.equal(fetchedUrls(log).includes(`${CARDS}/robots.txt`), true);
    assert.equal(fetchedUrls(log).some((u) => u.startsWith(`${CARDS}/blog/robots.txt`)), false);
  }
});

// ─── sitemaps from robots ───

test('robots Sitemap → one index with two children (3 + 2 URLs, one shared) → counts.urls 4', async (t) => {
  const repo = await cardsRepo(t);
  const { result, log } = await detect(t, { repo, script: cardsScript() });
  assert.equal(result.counts.urls, 4);
  const fetched = fetchedUrls(log);
  for (const url of [`${CARDS}/robots.txt`, `${CARDS}/sitemap-index.xml`, `${CARDS}/sitemap-pages.xml`, `${CARDS}/sitemap-blog.xml`]) {
    assert.equal(fetched.filter((u) => u === url).length, 1, `${url} fetched exactly once`);
  }
  // robots.txt named only the index, so the default /sitemap.xml is not a candidate.
  assert.equal(fetched.includes(`${CARDS}/sitemap.xml`), false);
});

test('a sitemap index is expanded to at most 50 children', async (t) => {
  const repo = await cardsRepo(t);
  const children = Array.from({ length: 52 }, (_, i) => `${CARDS}/sitemap-${i + 1}.xml`);
  const script = cardsScript({ [`${CARDS}/sitemap-index.xml`]: xml(sitemapIndex(children)) });
  children.forEach((child, i) => { script[child] = xml(urlset([`${CARDS}/p/${i + 1}`])); });
  const { result, log } = await detect(t, { repo, script });
  const fetched = fetchedUrls(log);
  assert.deepEqual(children.filter((c) => fetched.includes(c)), children.slice(0, 50));
  assert.equal(result.counts.urls, 50);
});

// ─── bad sitemap survives ───

test('an HTML shell and a non-2xx candidate are recorded as invalid / http_<code>; the run continues with the good one', async (t) => {
  const repo = await yachtsRepo(t);
  const robots = `User-agent: *\nSitemap: ${YACHTS}/sitemap.xml\nSitemap: ${YACHTS}/sitemap-old.xml\nSitemap: ${YACHTS}/sitemap-pages.xml\n`;
  const script = yachtsScript({
    [`${YACHTS}/robots.txt`]: { status: 200, content_type: 'text/plain', body: robots },
    [`${YACHTS}/sitemap.xml`]: { status: 200, body: SPA_SHELL },
    [`${YACHTS}/sitemap-old.xml`]: { status: 410, body: 'Gone' },
  });
  const { result, ws } = await detect(t, { site: YACHTS, repo, script });
  const { sitemaps } = await readJsonFile(path.join(ws, 'inventory.json'));
  const entry = (url) => {
    const found = sitemaps.filter((s) => s.url === url);
    assert.equal(found.length, 1, `exactly one inventory.json.sitemaps entry for ${url}`);
    return found[0];
  };
  assert.deepEqual(entry(`${YACHTS}/sitemap.xml`), { url: `${YACHTS}/sitemap.xml`, status: 'invalid' });
  assert.deepEqual(entry(`${YACHTS}/sitemap-old.xml`), { url: `${YACHTS}/sitemap-old.xml`, status: 'http_410' });
  assert.deepEqual(entry(`${YACHTS}/sitemap-pages.xml`), { url: `${YACHTS}/sitemap-pages.xml`, status: 'ok', kind: 'urlset', count: 3 });
  assert.equal(result.counts.urls, 3);
});

// ─── default locale ───

test('defaultLocale is the lowercased primary subtag of <html lang>, else en (no lang, non-2xx, refused)', async (t) => {
  const repo = await cardsRepo(t);
  const cases = [
    ['en-GB', { status: 200, body: html('en-GB') }, 'en'],
    ['PT-br (positive control: not the fallback)', { status: 200, body: html('PT-br') }, 'pt'],
    ['no lang', { status: 200, body: html(null) }, 'en'],
    ['503', { status: 503, body: html('de-DE') }, 'en'],
  ];
  for (const [label, home, expected] of cases) {
    const { result } = await detect(t, { repo, script: cardsScript({ [`${CARDS}/`]: home }) });
    assert.equal(result.defaultLocale, expected, label);
  }
  // A refused home fetch (the transport fails → fetchBounded refuses with IO).
  const refusedScript = cardsScript();
  delete refusedScript[`${CARDS}/`];
  const { result } = await detect(t, { repo, script: refusedScript });
  assert.equal(result.defaultLocale, 'en', 'refused home fetch');
});

// ─── repo scan ───

test('the scan skips vendored/build folders, files over 1 MiB and files deeper than 8 → one surface packages/web/content/blog with count 3', async (t) => {
  const repo = await cardsRepo(t, {
    // Each decoy pair would form its own surface (>= 2 titled items) if scanned.
    'node_modules/x/content/blog/d.en.md': post('Decoy D'),
    'dist/content/blog/e.en.md': post('Dist E'),
    'dist/content/blog/f.en.md': post('Dist F'),
    '.next/server/content/g.en.md': post('Next G'),
    '.next/server/content/h.en.md': post('Next H'),
    'ios/App/content/i.en.md': post('iOS I'),
    'ios/App/content/j.en.md': post('iOS J'),
    'a/b/c/d/e/f/g/h/i/j/posts/p.en.md': post('Deep P'),
    'a/b/c/d/e/f/g/h/i/j/posts/q.en.md': post('Deep Q'),
    // Over 1 MiB: would make the blog surface count 4 if read.
    [`${BLOG_DIR}/huge.en.md`]: post('Huge') + 'x'.repeat(1024 * 1024 + 64),
  });
  const { result } = await detect(t, { repo, script: cardsScript() });
  assert.deepEqual(result.surfaces.map((s) => pick(s, ['dir', 'count'])), [{ dir: BLOG_DIR, count: 3 }]);
});

// ─── match and pages.json ───

test('matched surface items and classified pages are written to pages.json with their exact row shapes', async (t) => {
  const repo = await cardsRepo(t);
  const { result, ws } = await detect(t, { repo, script: cardsScript() });
  const pages = await pagesOf(ws);
  assert.deepEqual(rowFor(pages, `${CARDS}/blog/a`), {
    url: `${CARDS}/blog/a`, locale: 'en', title: 'Alpha', source: 'existing', surface: true,
    file: `${BLOG_DIR}/a.en.md`, in_sitemap: true,
  });
  assert.deepEqual(rowFor(pages, `${CARDS}/ru/blog/a`), {
    url: `${CARDS}/ru/blog/a`, locale: 'ru', title: 'Альфа', source: 'existing', surface: true,
    file: `${BLOG_DIR}/a.ru.md`, in_sitemap: true,
  });
  assert.deepEqual(rowFor(pages, `${CARDS}/`), { url: `${CARDS}/`, locale: null, section: '', source: 'existing', surface: false });
  assert.deepEqual(rowFor(pages, `${CARDS}/pricing`), { url: `${CARDS}/pricing`, locale: null, section: 'pricing', source: 'existing', surface: false });
  // b.en.md is unmatched in a surface that has matches: no row, no probe.
  assert.deepEqual(pages.map((p) => p.url).sort(), [`${CARDS}/`, `${CARDS}/blog/a`, `${CARDS}/pricing`, `${CARDS}/ru/blog/a`]);
  assert.deepEqual(pick(result.surfaces[0], ['dir', 'count', 'matched']), { dir: BLOG_DIR, count: 3, matched: 2 });
  assert.deepEqual([...result.surfaces[0].routes].sort(), ['/<locale>/blog/<slug>', '/blog/<slug>']);
});

// ─── route probe ───

// The probe is followed by one control request; a 404 control makes the probe's 200 stand on its own.
test('a zero-match surface probes /<segment>/<slug> and one control; probe 200 + control 404 adopts the routes and writes every item with in_sitemap false', async (t) => {
  const repo = await yachtsRepo(t);
  const script = yachtsScript({ [YACHTS_CONTROL]: NOT_FOUND });
  const { result, ws, log } = await detect(t, { site: YACHTS, repo, script });

  const insightFetches = fetchedUrls(log).filter((u) => u.includes('/insights/'));
  assert.deepEqual(insightFetches, [YACHTS_PROBE, YACHTS_CONTROL], 'one probe to the default-locale item, then one control');

  const pages = await pagesOf(ws);
  assert.deepEqual(rowFor(pages, YACHTS_PROBE), {
    url: YACHTS_PROBE, locale: 'en', title: 'LOA explained', source: 'existing', surface: true,
    file: 'content/insights/en/A001--x.md', in_sitemap: false,
  });
  assert.deepEqual(rowFor(pages, `${YACHTS}/de/insights/loa-erklaert`), {
    url: `${YACHTS}/de/insights/loa-erklaert`, locale: 'de', title: 'LOA erklärt', source: 'existing', surface: true,
    file: 'content/insights/de/A001--x.md', in_sitemap: false,
  });

  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  const surface = inventory.surfaces.find((s) => s.dir === INSIGHTS_DIR);
  assert.deepEqual(pick(surface.probe, PROBE_KEYS), { url: YACHTS_PROBE, status: 200, noindex: true, soft404: false });

  const returned = result.surfaces.find((s) => s.dir === INSIGHTS_DIR);
  assert.deepEqual(pick(returned, ['dir', 'count', 'matched']), { dir: INSIGHTS_DIR, count: 2, matched: 0 });
  assert.deepEqual([...returned.routes].sort(), ['/<locale>/insights/<slug>', '/insights/<slug>']);
});

// The probe record carries soft404 (false here: the probe's title `Home`
// differs from the control's app-shell title).
test('probe noindex is true for an X-Robots-Tag noindex and false for a clean page; both adopted (soft404 false)', async (t) => {
  const repo = await yachtsRepo(t);
  const viaHeader = await detect(t, {
    site: YACHTS, repo,
    script: yachtsScript({ [YACHTS_PROBE]: { status: 200, x_robots_tag: 'noindex', body: html('en') } }),
  });
  const headerSurface = (await readJsonFile(path.join(viaHeader.ws, 'inventory.json'))).surfaces.find((s) => s.dir === INSIGHTS_DIR);
  assert.deepEqual(pick(headerSurface.probe, PROBE_KEYS), { url: YACHTS_PROBE, status: 200, noindex: true, soft404: false });

  const clean = await detect(t, { site: YACHTS, repo, script: yachtsScript({ [YACHTS_PROBE]: { status: 200, body: html('en') } }) });
  const cleanSurface = (await readJsonFile(path.join(clean.ws, 'inventory.json'))).surfaces.find((s) => s.dir === INSIGHTS_DIR);
  assert.deepEqual(pick(cleanSurface.probe, PROBE_KEYS), { url: YACHTS_PROBE, status: 200, noindex: false, soft404: false });
  assert.deepEqual([...cleanSurface.routes].sort(), ['/<locale>/insights/<slug>', '/insights/<slug>']);
});

// ─── collections ───

test('a section with >= 200 URLs is a collection with no pages.json rows (250 /yacht/ + 3 pages → 3 non-surface rows)', async (t) => {
  const repo = await yachtsRepo(t);
  const yachts = Array.from({ length: 250 }, (_, i) => `${YACHTS}/yacht/sunseeker-${i + 1}`);
  const script = yachtsScript({ [`${YACHTS}/sitemap-pages.xml`]: xml(urlset([...YACHTS_PAGE_URLS, ...yachts])) });
  const { result, ws } = await detect(t, { site: YACHTS, repo, script });

  const pages = await pagesOf(ws);
  assert.deepEqual(pages.filter((p) => p.surface === false).map((p) => p.url).sort(), [...YACHTS_PAGE_URLS].sort());
  assert.equal(pages.some((p) => p.url.includes('/yacht/')), false);

  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.deepEqual(inventory.collections.map((c) => [c.prefix, c.count]), [['/yacht/', 250]]);
  assert.equal(result.counts.urls, 253);
  assert.equal(result.counts.collections, 1);
});

// ─── stack ───

test('the nearest package.json at or above the top surface gives package_dir, framework, scripts and indexnow', async (t) => {
  const repo = await cardsRepo(t);
  const { ws } = await detect(t, { repo, script: cardsScript() });
  const { stack } = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.equal(stack.package_dir, 'packages/web', 'the nearest package.json, not the root one (which has next)');
  assert.equal(stack.framework, 'vite');
  assert.deepEqual(scriptNames(stack.scripts), ['build', 'verify:raw-html']);
  assert.equal(stack.indexnow, true);

  // Negative arm: no indexnow file in the package; a match inside node_modules does not count.
  const bare = await cardsRepo(t, { 'packages/web/node_modules/indexnow-client/index.js': 'module.exports = {};\n' }, ['packages/web/src/blog/indexnow.ts']);
  const second = await detect(t, { repo: bare, script: cardsScript() });
  const secondStack = (await readJsonFile(path.join(second.ws, 'inventory.json'))).stack;
  assert.equal(secondStack.indexnow, false);
  assert.equal(secondStack.package_dir, 'packages/web');
});

// ─── surface.md ───

const SECTION_ORDER = ['Folder', 'File name', 'Frontmatter', 'Routes', 'Build and verify', 'After deploy'];

test('surface.md is an inferred draft: one block headed by its dir with four sections, then Build and verify and After deploy, and no Not page surfaces when every surface has routes', async (t) => {
  const repo = await cardsRepo(t);
  const { ws } = await detect(t, { repo, script: cardsScript() });
  const md = await readFile(path.join(ws, 'surface.md'), 'utf8');

  assert.equal(md.startsWith('---\nstatus: inferred\n---\n'), true, 'starts with the inferred frontmatter');
  assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim()), SECTION_ORDER);
  assert.deepEqual(headings(md), [`# ${BLOG_DIR}`, ...SECTION_ORDER.map((name) => `## ${name}`)]);
  const s = mdSections(md);
  assert.equal(s.get('Folder'), BLOG_DIR);
  assert.equal(s.get('File name'), '<slug>.<locale>.md');
  assert.equal(s.get('Frontmatter'), 'date, description, title');
  assert.deepEqual(s.get('Routes').split('\n').map((l) => l.trim()).sort(), ['/<locale>/blog/<slug>', '/blog/<slug>']);
  assert.deepEqual(s.get('Build and verify').split('\n').map((l) => l.trim()).sort(), [
    'cd packages/web && npm run build',
    'cd packages/web && npm run verify:raw-html',
  ]);
  assert.equal(
    s.get('After deploy'),
    'IndexNow: the repo has packages/web/src/blog/indexnow.ts, so publish leaves pinging to the product',
  );
});

test('with no routes detected and no IndexNow file, surface.md says so', async (t) => {
  const repo = await cardsRepo(t, {}, ['packages/web/src/blog/indexnow.ts']);
  const script = cardsScript({
    [`${CARDS}/robots.txt`]: NOT_FOUND,
    [`${CARDS}/sitemap.xml`]: NOT_FOUND,
    [`${CARDS}/blog/a`]: NOT_FOUND,
    [`${CARDS}/blog/b`]: NOT_FOUND,
  });
  const { ws } = await detect(t, { repo, script });
  const md = await readFile(path.join(ws, 'surface.md'), 'utf8');
  const s = mdSections(md);
  // No routed surface: the file still holds one block, for the first surface.
  assert.deepEqual(headings(md).filter((h) => h.startsWith('# ')), [`# ${BLOG_DIR}`]);
  assert.equal(s.get('Folder'), BLOG_DIR);
  assert.equal(s.get('Routes'), 'not detected — confirm in the interview');
  assert.equal(s.get('After deploy'), 'IndexNow: not detected');
});

// ─── config seed and log ───

test('a missing config.json is seeded with { origin, repo } (repo absolute) and one exact log line is appended', async (t) => {
  const repo = await cardsRepo(t);
  const relativeRepo = path.relative(process.cwd(), repo);
  assert.equal(path.isAbsolute(relativeRepo), false, 'the run receives a relative repo path');
  const { ws } = await detect(t, { repo: relativeRepo, script: cardsScript() });

  assert.deepEqual(await readJsonFile(path.join(ws, 'config.json')), { origin: CARDS, repo });
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
    `${LOG_PREFIX}urls 4 · pages 4 · collections 0 · surface ${BLOG_DIR} (2/3 in sitemap)`,
  ]);
});

test('an existing config.json keeps every key; only a missing origin/repo is added', async (t) => {
  const repo = await cardsRepo(t);
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ ui_locale: 'ru', brand_terms: ['example cards'], origin: 'https://www.cards.example.com' }, null, 2));
  await writeFile(path.join(ws, 'log.md'), '# Log\n\n- 2026-10-12 08:00 UTC · track · earlier\n');

  await detect(t, { repo, script: cardsScript(), home });

  assert.deepEqual(await readJsonFile(path.join(ws, 'config.json')), {
    ui_locale: 'ru', brand_terms: ['example cards'], origin: 'https://www.cards.example.com', repo,
  });
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
    '- 2026-10-12 08:00 UTC · track · earlier',
    `${LOG_PREFIX}urls 4 · pages 4 · collections 0 · surface ${BLOG_DIR} (2/3 in sitemap)`,
  ]);
});

// ─── no robots, bad fallback ───

test('robots 404 falls back to /sitemap.xml; an invalid fallback still completes with urls 0', async (t) => {
  const repo = await cardsRepo(t);
  const script = cardsScript({
    [`${CARDS}/robots.txt`]: NOT_FOUND,
    [`${CARDS}/sitemap.xml`]: { status: 200, body: SPA_SHELL },
    [`${CARDS}/blog/a`]: NOT_FOUND,
    [`${CARDS}/blog/b`]: NOT_FOUND,
  });
  const { result, ws, log } = await detect(t, { repo, script });
  assert.equal(fetchedUrls(log).includes(`${CARDS}/sitemap.xml`), true);
  assert.equal(result.counts.urls, 0);
  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.deepEqual(inventory.sitemaps, [{ url: `${CARDS}/sitemap.xml`, status: 'invalid' }]);
  const [line] = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.equal(line.startsWith(`${LOG_PREFIX}urls 0 · `), true, line);
});

// ─── no titled Markdown ───

test('a repo with no titled Markdown gives surfaces [], a surface.md with status none, the root stack and a log line ending in · surface none', async (t) => {
  const repo = await tempDir(t, 'seo-detect-plain-');
  await writeTree(repo, {
    'README.md': '# Plain\n',
    'package.json': JSON.stringify({ name: 'plain', dependencies: { vite: '6.0.0' }, scripts: { build: 'vite build' } }),
    'docs/notes.md': 'No frontmatter here.\n',
    'content/drafts/one.md': '---\ndraft: true\n---\nUntitled.\n',
    'content/drafts/two.md': '---\ndraft: true\n---\nUntitled.\n',
  });
  const { result, ws } = await detect(t, { repo, script: cardsScript() });
  assert.deepEqual(result.surfaces, []);
  const surface = await readFile(path.join(ws, 'surface.md'), 'utf8');
  assert.equal(surface.startsWith('---\nstatus: none\n---\n'), true, surface.slice(0, 40));
  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.deepEqual(inventory.stack, {
    package_dir: '.', framework: 'vite', scripts: { build: 'vite build' }, indexnow: false, manager: 'npm', hints: ['vite'],
  });
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
    `${LOG_PREFIX}urls 4 · pages 4 · collections 0 · surface none`,
  ]);
});

test('no surface: folders of Markdown without a frontmatter title are named as skipped, with why, in the result, inventory.json and the output', async (t) => {
  // Example Trading: content/marketplace/en and /ru, 43 .md files each without frontmatter, live at
  // /marketplace/<slug>; detect printed «collections 0 · surface none» and said nothing of them.
  const repo = await tempDir(t, 'seo-detect-untitled-');
  await writeTree(repo, {
    'README.md': '# Plain\n',
    'CHANGELOG.md': '# Changes\n',
    'docs/notes.md': 'One file is no collection.\n',
    'docs/README.ru.md': '# По-русски\n',
    'docs/README.zh-CN.md': '# 中文\n',
    'docs/CHANGELOG.en.mdx': '# Changes\n',
    'content/marketplace/en/alpha.md': 'Alpha looks for a change in momentum.\n',
    'content/marketplace/en/beta.md': 'Beta tracks the channel.\n',
    'content/marketplace/en/gamma.md': 'Gamma.\n',
    'content/marketplace/ru/alpha.md': 'Альфа.\n',
    'content/marketplace/ru/beta.md': '---\ndraft: true\n---\nБета без заголовка.\n',
  });
  const { result, ws } = await detect(t, { repo, script: cardsScript() });
  assert.deepEqual(result.surfaces, []);
  const skipped = [{ dir: 'content/marketplace/en', count: 3 }, { dir: 'content/marketplace/ru', count: 2 }];
  assert.deepEqual(result.skipped_markdown, skipped);
  assert.deepEqual((await readJsonFile(path.join(ws, 'inventory.json'))).skipped_markdown, skipped);
  const line = summaryLines(result).find((l) => l.startsWith('note markdown'));
  assert.equal(line, 'note markdown — content/marketplace/en 3, content/marketplace/ru 2: Markdown without a title in '
    + 'frontmatter, so detect did not read it as a surface. If the site serves these files as pages, ask the user how they are built.');

  assert.equal(summaryLines({ ...result, skipped_markdown: [{ dir: '.', count: 2 }] }).find((l) => l.startsWith('note markdown')).split(':')[0],
    'note markdown — the repo root 2');

  // Control: with a titled surface found, the note is not printed.
  const withBlog = await tempDir(t, 'seo-detect-untitled-blog-');
  await writeTree(withBlog, {
    'content/blog/one.md': '---\ntitle: One\n---\nText.\n',
    'content/blog/two.md': '---\ntitle: Two\n---\nText.\n',
    'content/marketplace/en/alpha.md': 'Alpha.\n',
    'content/marketplace/en/beta.md': 'Beta.\n',
  });
  const blog = await detect(t, { repo: withBlog, script: cardsScript() });
  assert.equal(blog.result.surfaces.length, 1);
  assert.equal(blog.result.skipped_markdown, undefined);
  assert.equal(summaryLines(blog.result).some((l) => l.startsWith('note markdown')), false);
});

// ─── no surface: the stack, the served folders and the scaffold that fits ───

const titled = (title) => `<!doctype html><html lang="en"><head><title>${title}</title></head><body><h1>${title}</h1></body></html>\n`;
const LIVE_TITLE = 'Acme — Tools for   small teams';
const liveHome = (title = LIVE_TITLE) => cardsScript({ [`${CARDS}/`]: { status: 200, body: titled(title) } });

test('no surface, an Express app serving landing-static/: the folder whose index.html has the live title is the served folder; static-html is suggested', async (t) => {
  const repo = await tempDir(t, 'seo-detect-express-');
  await writeTree(repo, {
    'package.json': JSON.stringify({ name: 'acme', dependencies: { express: '4.21.0' }, scripts: { start: 'node server.js' } }),
    'package-lock.json': '{}\n',
    'server.js': "app.use(express.static('landing-static'));\n",
    'landing-static/index.html': titled('acme — tools for small teams'),
    'docs/index.html': titled('Acme docs'),
    'node_modules/x/index.html': titled(LIVE_TITLE),
    'dist/index.html': titled(LIVE_TITLE),
  });
  const { result, ws } = await detect(t, { repo, script: liveHome() });
  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.equal(inventory.stack.framework, 'express');
  assert.deepEqual(inventory.stack.hints, ['express']);
  assert.equal(inventory.stack.manager, 'npm');
  assert.deepEqual(inventory.served_dirs, [{ dir: 'landing-static', why: 'title' }]);
  assert.deepEqual(inventory.suggested_scaffold, { name: 'static-html', public_dir: 'landing-static' });
  assert.deepEqual(result.suggested_scaffold, { name: 'static-html', public_dir: 'landing-static' });

  const surface = await readFile(path.join(ws, 'surface.md'), 'utf8');
  const sections = mdSections(surface);
  assert.match(sections.get('Served folders'), /^landing-static — /);
  assert.match(sections.get('Suggested scaffold'), /static-html/);
  assert.match(sections.get('Suggested scaffold'), /landing-static/);
  assert.match(sections.get('Suggested scaffold'), /references\/surfaces\/static-html\.md/);
});

test('no surface, a Vite SPA (Lovable): the root index.html is the Vite entry, so public/ is the served folder', async (t) => {
  const repo = await tempDir(t, 'seo-detect-vite-');
  await writeTree(repo, {
    'package.json': JSON.stringify({ name: 'app', dependencies: { react: '18.3.1' }, devDependencies: { vite: '5.4.0' }, scripts: { build: 'vite build', dev: 'vite' } }),
    'bun.lockb': '',
    'index.html': titled(LIVE_TITLE),
    'public/favicon.ico': '',
    'src/main.tsx': 'export {};\n',
  });
  const { ws } = await detect(t, { repo, script: liveHome() });
  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.equal(inventory.stack.framework, 'vite');
  assert.equal(inventory.stack.manager, 'bun');
  assert.deepEqual(inventory.served_dirs, [{ dir: 'public', why: 'vite' }]);
  assert.deepEqual(inventory.suggested_scaffold, { name: 'static-html', public_dir: 'public' });
});

test('no surface, a plain static site with index.html at the root and no package.json: stack null, the root is the served folder', async (t) => {
  const repo = await tempDir(t, 'seo-detect-static-');
  await writeTree(repo, { 'index.html': titled(LIVE_TITLE), 'css/site.css': 'body{}\n' });
  const { ws } = await detect(t, { repo, script: liveHome() });
  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.equal(inventory.stack, null);
  assert.deepEqual(inventory.served_dirs, [{ dir: '.', why: 'title' }]);
  assert.deepEqual(inventory.suggested_scaffold, { name: 'static-html', public_dir: '.' });
  assert.match(mdSections(await readFile(path.join(ws, 'surface.md'), 'utf8')).get('Stack'), /no package\.json/);
});

test('no surface and no title match: public/ when it exists, ranked after title matches; nothing found → no folder, ask', async (t) => {
  const withPublic = await tempDir(t, 'seo-detect-public-');
  await writeTree(withPublic, {
    'package.json': JSON.stringify({ name: 'x', dependencies: { astro: '4.0.0' } }),
    'public/robots.txt': 'User-agent: *\n',
    'www/b/index.html': titled(LIVE_TITLE),
    'site/index.html': titled(LIVE_TITLE),
  });
  const first = await detect(t, { repo: withPublic, script: liveHome() });
  const inv1 = await readJsonFile(path.join(first.ws, 'inventory.json'));
  assert.deepEqual(inv1.served_dirs, [{ dir: 'site', why: 'title' }, { dir: 'www/b', why: 'title' }, { dir: 'public', why: 'public' }],
    'title matches first, shallower first, then the public/ fallback');
  assert.equal(inv1.stack.framework, 'astro');

  const onlyPublic = await tempDir(t, 'seo-detect-public2-');
  await writeTree(onlyPublic, { 'package.json': '{"name":"y"}', 'public/robots.txt': 'User-agent: *\n', 'other/index.html': titled('Something else') });
  const second = await detect(t, { repo: onlyPublic, script: liveHome() });
  assert.deepEqual((await readJsonFile(path.join(second.ws, 'inventory.json'))).served_dirs, [{ dir: 'public', why: 'public' }]);

  const nothing = await tempDir(t, 'seo-detect-nothing-');
  await writeTree(nothing, { 'package.json': '{"name":"z"}', 'src/index.ts': 'export {};\n' });
  const third = await detect(t, { repo: nothing, script: liveHome() });
  const inv3 = await readJsonFile(path.join(third.ws, 'inventory.json'));
  assert.deepEqual(inv3.served_dirs, []);
  assert.deepEqual(inv3.suggested_scaffold, { name: 'static-html', public_dir: null });
  assert.match(mdSections(await readFile(path.join(third.ws, 'surface.md'), 'utf8')).get('Served folders'), /ask/i);
});

test('no surface, a Next.js App Router app: nextjs-app is suggested', async (t) => {
  const repo = await tempDir(t, 'seo-detect-next-');
  await writeTree(repo, {
    'package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0' }, scripts: { build: 'next build' } }),
    'pnpm-lock.yaml': '',
    'src/app/layout.tsx': 'export default function L() {}\n',
    'public/next.svg': '<svg/>\n',
  });
  const { ws } = await detect(t, { repo, script: liveHome() });
  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.equal(inventory.stack.framework, 'next');
  assert.equal(inventory.stack.manager, 'pnpm');
  assert.deepEqual(inventory.suggested_scaffold, { name: 'nextjs-app', why: 'root layout at src/app/layout.tsx → App Router' });
  assert.match(mdSections(await readFile(path.join(ws, 'surface.md'), 'utf8')).get('Suggested scaffold'), /references\/surfaces\/nextjs-app\.md/);

  // Positive control: Next with the Pages Router only is not App Router, and a static
  // folder beside a Next app is not a blog either: no scaffold fits, and the run says why.
  const pages = await tempDir(t, 'seo-detect-next-pages-');
  await writeTree(pages, {
    'package.json': JSON.stringify({ name: 'web', dependencies: { next: '14.0.0' } }),
    'pages/index.tsx': 'export default function P() {}\n',
    'public/robots.txt': 'User-agent: *\n',
  });
  const second = await detect(t, { repo: pages, script: liveHome() });
  const scaffold = (await readJsonFile(path.join(second.ws, 'inventory.json'))).suggested_scaffold;
  assert.equal(scaffold.name, 'none');
  assert.match(scaffold.reason, /Pages Router/);
  assert.deepEqual(second.result.suggested_scaffold, scaffold);
  const suggestion = mdSections(await readFile(path.join(second.ws, 'surface.md'), 'utf8')).get('Suggested scaffold');
  assert.match(suggestion, /^none: .*Pages Router/);
  assert.doesNotMatch(suggestion, /static-html|nextjs-app\.md/);
});

// The title suffix (stranger run: « | Example Trading» turned a 53-character brief title
// into 63 on the live page): surface.md records it, from the Next.js root layout's
// title template, else from the home page's <title> when its last part is the site.
test('surface.md records the title suffix: the Next.js root layout template wins over the home page title', async (t) => {
  const repo = await tempDir(t, 'seo-detect-suffix-next-');
  await writeTree(repo, {
    'package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0' } }),
    'src/app/layout.tsx': "export const metadata = { title: { default: 'Example Cards', template: '%s | Example Cards' } };\nexport default function L() {}\n",
  });
  const { ws, result } = await detect(t, { repo, script: liveHome('Flashcards that stick — Example Cards') });
  const surface = await readFile(path.join(ws, 'surface.md'), 'utf8');
  assert.match(surface, /^---\nstatus: none\ntitle_suffix: " \| Example Cards"\n---\n/);
  assert.ok(summaryLines(result).some((l) => l.startsWith('note title — every page title ends with « | Example Cards»')), summaryLines(result).join('\n'));

  const plain = await tempDir(t, 'seo-detect-suffix-home-');
  await writeTree(plain, { 'package.json': '{"name":"z"}', 'src/index.ts': 'export {};\n' });
  const fromHome = await detect(t, { repo: plain, script: liveHome('Flashcards that stick — Example Cards') });
  assert.match(await readFile(path.join(fromHome.ws, 'surface.md'), 'utf8'), /^---\nstatus: none\ntitle_suffix: " — Example Cards"\n---\n/);

  const none = await detect(t, { repo: plain, script: liveHome('Example Cards — words that stick') });
  assert.match(await readFile(path.join(none.ws, 'surface.md'), 'utf8'), /^---\nstatus: none\n---\n/, 'the brand first: no suffix recorded');
  assert.equal(summaryLines(none.result).some((l) => l.startsWith('note title')), false);
});

test('detect --no-repo records the home page\'s title suffix in the hosted surface.md', async (t) => {
  const home = await tempDir(t, 'seo-detect-suffix-hosted-');
  const result = await runDetect({
    site: CARDS, noRepo: true, home, env: {}, now: NOW,
    seams: { transport: fixtureTransport(liveHome('Учите слова карточками | Example Cards'), []), resolve: fixtureResolver(RESOLVER_MAP), random: fixedRandom },
  });
  const surface = await readFile(path.join(result.workspace, 'surface.md'), 'utf8');
  assert.match(surface, /^---\nstatus: none\ntitle_suffix: " \| Example Cards"\n---\n\n# Hosted platform, no repo/);
});

test('no surface, a Next app whose root layout sits under one dynamic segment or route group is App Router, and the run says how it decided', async (t) => {
  // Example Trading's first stranger run: src/app/[locale]/layout.jsx and no src/app/layout.* read as the Pages Router.
  const cases = [
    ['src/app/[locale]/layout.jsx', { 'src/app/[locale]/page.jsx': 'export default function P() {}\n' }],
    ['app/(site)/layout.tsx', {}],
    ['app/[lang]/layout.js', {}],
    ['src/app/(marketing)/layout.ts', {}],
  ];
  for (const [layout, extra] of cases) {
    const repo = await tempDir(t, 'seo-detect-next-seg-');
    await writeTree(repo, {
      'package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.4.6' }, scripts: { build: 'next build' } }),
      'src/app/robots.js': 'export default function r() {}\n',
      [layout]: 'export default function L() {}\n',
      ...extra,
    });
    const { result, ws } = await detect(t, { repo, script: liveHome() });
    const why = `root layout at ${layout} → App Router`;
    assert.deepEqual(result.suggested_scaffold, { name: 'nextjs-app', why }, layout);
    assert.deepEqual((await readJsonFile(path.join(ws, 'inventory.json'))).suggested_scaffold, { name: 'nextjs-app', why }, layout);
    assert.ok(summaryLines(result).includes(`scaffold nextjs-app — ${why}`), summaryLines(result).join('\n'));
    assert.match(mdSections(await readFile(path.join(ws, 'surface.md'), 'utf8')).get('Suggested scaffold'), new RegExp(why.replace(/[[\]()./]/g, '\\$&')));
  }

  // Positive control: a layout two segments deep is no root layout, and a plain folder is no segment.
  for (const layout of ['app/[locale]/blog/layout.tsx', 'app/site/layout.tsx']) {
    const repo = await tempDir(t, 'seo-detect-next-deep-');
    await writeTree(repo, {
      'package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.4.6' } }),
      'pages/index.tsx': 'export default function P() {}\n',
      [layout]: 'export default function L() {}\n',
    });
    const { result } = await detect(t, { repo, script: liveHome() });
    assert.equal(result.suggested_scaffold.name, 'none', layout);
    assert.match(result.suggested_scaffold.why, /no root layout .*→ Pages Router/, layout);
    assert.ok(summaryLines(result).some((l) => l.startsWith('scaffold none — no root layout')), summaryLines(result).join('\n'));
  }
});

// A Next app with a middleware (or Next 16 proxy) file; `files` adds or replaces fixture files.
async function nextRepo(t, files) {
  const repo = await tempDir(t, 'seo-detect-mw-');
  await writeTree(repo, {
    'package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0' }, scripts: { build: 'next build' } }),
    'src/app/layout.tsx': 'export default function L() {}\n',
    ...files,
  });
  return repo;
}
const middlewareLines = (result) => summaryLines(result).filter((l) => /^(warn|note) middleware/.test(l));

test('a Next middleware whose matcher catches /blog/… gets a warn line naming the file and the matcher; one that does not, or none, gets no line', async (t) => {
  const catchAll = await nextRepo(t, {
    'src/middleware.ts': [
      "import { NextResponse } from 'next/server';",
      'export function middleware() { return NextResponse.next(); }',
      "export const config = { matcher: ['/((?!api|_next).*)'] };",
      '',
    ].join('\n'),
  });
  const first = await detect(t, { repo: catchAll, script: liveHome() });
  const lines = middlewareLines(first.result);
  assert.equal(lines.length, 1, summaryLines(first.result).join('\n'));
  assert.ok(lines[0].startsWith("warn middleware — src/middleware.ts: matcher '/((?!api|_next).*)' catches /blog/seo-machine-check"), lines[0]);
  assert.match(lines[0], /redirect or rewrite/);
  assert.match(lines[0], /exclude blog/);
  assert.deepEqual(first.result.middleware, [{ file: 'src/middleware.ts', status: 'catches', matcher: ['/((?!api|_next).*)'], path: '/blog/seo-machine-check' }]);

  // Positive control: a matcher scoped to /dashboard misses the blog, and a commented-out
  // catch-all is no matcher.
  const scoped = await nextRepo(t, {
    'middleware.ts': [
      "// export const config = { matcher: ['/((?!api|_next).*)'] };",
      "/* matcher: '/:path*' */",
      "export const config = { matcher: ['/dashboard/:path*'] };",
      '',
    ].join('\n'),
  });
  const second = await detect(t, { repo: scoped, script: liveHome() });
  assert.deepEqual(middlewareLines(second.result), [], summaryLines(second.result).join('\n'));
  assert.equal(second.result.middleware, undefined);

  const none = await nextRepo(t, {});
  const third = await detect(t, { repo: none, script: liveHome() });
  assert.deepEqual(middlewareLines(third.result), []);
  assert.equal(third.result.middleware, undefined);
});

test('AC-18: the proxy the nextjs-app scaffold adds gets no middleware line; the same matcher in a file of the owner\'s still does', async (t) => {
  const own = await readFile(path.join(REPO_ROOT, 'templates', 'scaffolds', 'nextjs-app', 'proxy.ts'), 'utf8');
  for (const file of ['src/proxy.ts', 'middleware.ts']) {
    const { result } = await detect(t, { repo: await nextRepo(t, { [file]: own }), script: liveHome() });
    assert.deepEqual(middlewareLines(result), [], file);
    assert.equal(result.middleware, undefined, file);
  }
  const matcher = /export const config = .*/.exec(own)[0];
  // The owner's formatter: single quotes, no semicolons, one address per line.
  const formatted = own.replaceAll('"', "'").replace(/;$/gm, '').replace(/matcher: \[(.*), (.*)\]/, 'matcher: [\n    $1,\n    $2,\n  ]');
  assert.match(formatted, /matcher: \[\n/);
  assert.deepEqual(middlewareLines((await detect(t, { repo: await nextRepo(t, { 'proxy.ts': formatted }), script: liveHome() })).result), []);
  // The owner pasted the scaffold's lines, comments included, into a middleware for the whole site.
  const wider = own.replace(matcher, 'export const config = { matcher: ["/((?!api).*)"] };');
  const merged = await detect(t, { repo: await nextRepo(t, { 'src/proxy.ts': wider }), script: liveHome() });
  assert.equal(merged.result.middleware?.length, 1);
  const theirs = await nextRepo(t, { 'src/proxy.ts': `export default function proxy() {}\n${matcher}\n` });
  const { result } = await detect(t, { repo: theirs, script: liveHome() });
  assert.equal(result.middleware?.length, 1);
  assert.match(middlewareLines(result)[0], /^warn middleware — src\/proxy\.ts: matcher /);
});

test('AC-8: on a built static-html repo detect finds the Markdown source and never the copies the host serves', async (t) => {
  for (const publicDir of ['public', '.']) {
    const repo = await tempDir(t, 'seo-detect-copies-');
    const post = (title) => `---\ntitle: "${title}"\ndescription: "About ${title}."\ndate: 2026-10-01\n---\n\nAll about ${title}.\n`;
    await writeTree(repo, {
      'seo/blog.config.json': JSON.stringify({
        origin: CARDS, public_dir: publicDir, site_name: 'Cards', blog_title: 'Guides', blog_description: 'Guides.', default_locale: 'en',
      }),
      'content/blog/alpha.md': post('Alpha'), 'content/blog/beta.md': post('Beta'), 'content/blog/gamma.md': post('Gamma'),
    });
    const { buildBlog } = await import('../templates/scaffolds/static-html/seo/build-blog.mjs');
    const built = await buildBlog({ root: repo });
    assert.equal(built.written.filter((f) => f.endsWith('.md')).length, 4, 'the build wrote no copies, so this proves nothing');
    const { result } = await detect(t, { repo, script: liveHome() });
    assert.deepEqual(result.surfaces.map((s) => s.dir), ['content/blog'], publicDir);
    assert.doesNotMatch(summaryLines(result).join('\n'), /blog\/(alpha|beta|gamma)|public\/blog/);
  }
});

test('middleware matcher shapes: a string, objects with source, the next-intl pattern, a proxy file, no matcher at all, and unread shapes as a softer note', async (t) => {
  const catches = [
    ['middleware.js', "export const config = { matcher: '/blog/:slug*' };\n", ['/blog/:slug*']],
    ['src/middleware.ts', 'export const config = {\n  matcher: [\n    { source: "/((?!_next/static).*)", missing: [{ type: "header", key: "x" }] },\n  ],\n};\n', ['/((?!_next/static).*)']],
    ['middleware.ts', "export const config = { matcher: ['/((?!api|trpc|_next|_vercel|.*\\\\..*).*)'] };\n", ['/((?!api|trpc|_next|_vercel|.*\\..*).*)']],
    ['src/proxy.ts', "export const config = { matcher: ['/', '/:path+'] };\n", ['/', '/:path+']],
    ['middleware.ts', "export const config = { matcher: [{ source: '/((?!api).*)', locale: false, has: [{ type: 'cookie', key: 'n', value: 1 }] }] };\n", ['/((?!api).*)']],
  ];
  for (const [file, text, matcher] of catches) {
    const repo = await nextRepo(t, { [file]: text });
    const { result } = await detect(t, { repo, script: liveHome() });
    assert.deepEqual(result.middleware, [{ file, status: 'catches', matcher, path: '/blog/seo-machine-check' }], file);
    assert.ok(middlewareLines(result)[0]?.startsWith(`warn middleware — ${file}: matcher `), summaryLines(result).join('\n'));
  }

  const misses = [
    "export const config = { matcher: ['/((?!api|blog|_next).*)'] };\n",
    "export const config = { matcher: ['/', '/(de|fr)/:path*', '/account/:id'] };\n",
    "export const config = { matcher: [{ source: '/api/:path*' }] };\n",
  ];
  for (const text of misses) {
    const repo = await nextRepo(t, { 'middleware.ts': text });
    const { result } = await detect(t, { repo, script: liveHome() });
    assert.deepEqual(middlewareLines(result), [], text);
  }

  const every = await nextRepo(t, { 'middleware.ts': 'export function middleware() {}\n' });
  const all = await detect(t, { repo: every, script: liveHome() });
  assert.deepEqual(all.result.middleware, [{ file: 'middleware.ts', status: 'every' }]);
  assert.ok(middlewareLines(all.result)[0]?.startsWith('warn middleware — middleware.ts has no matcher, so it runs on every route'), summaryLines(all.result).join('\n'));

  const unread = [
    ['export const config = { matcher: routes };\n', /not a string/],
    ["export const config = { matcher: ['/((?!api'] };\n", /does not read/],
    ['export const config = { matcher: [`/${base}/:path*`] };\n', /template/],
    ["export const config = { matcher: ['/{a,b}/x'] };\n", /does not read/],
  ];
  for (const [text, reason] of unread) {
    const repo = await nextRepo(t, { 'middleware.ts': text });
    const { result } = await detect(t, { repo, script: liveHome() });
    const lines = middlewareLines(result);
    assert.equal(lines.length, 1, `${text}\n${summaryLines(result).join('\n')}`);
    assert.ok(lines[0].startsWith('note middleware — middleware.ts: detect could not read its matcher'), lines[0]);
    assert.match(lines[0], /check by hand/);
    assert.match(lines[0], reason, lines[0]);
    assert.equal(result.middleware[0].status, 'unread');
  }

  // A monorepo app's middleware is named by its repo path.
  const mono = await tempDir(t, 'seo-detect-mw-mono-');
  await writeTree(mono, {
    'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }),
    'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0' } }),
    'apps/web/app/layout.tsx': 'export default function L() {}\n',
    'apps/web/middleware.ts': "export const config = { matcher: ['/:path*'] };\n",
  });
  const monoRun = await detect(t, { repo: mono, script: liveHome() });
  assert.deepEqual(monoRun.result.middleware, [{ file: 'apps/web/middleware.ts', status: 'catches', matcher: ['/:path*'], path: '/blog/seo-machine-check' }]);
});

test('a middleware config from another name or file is a check-by-hand note, never «runs on every route»; regex literals and quoted keys read right', async (t) => {
  const unread = [
    ["import { shared } from './cfg';\nexport const config = shared;\n", /another name/],
    ["export { config } from './cfg';\n", /another file/],
    ["import { config } from './cfg';\nexport { config };\n", /another file/],
    ["export * from './cfg';\n", /another file/],
    ['export const config = { ...base };\n', /plain values/],
    ['/* an unclosed comment\nexport const config = {};\n', /never closed/],
  ];
  for (const [text, reason] of unread) {
    const repo = await nextRepo(t, { 'middleware.ts': text });
    const { result } = await detect(t, { repo, script: liveHome() });
    assert.equal(result.middleware?.[0]?.status, 'unread', text);
    assert.match(result.middleware[0].reason, reason, text);
    assert.ok(middlewareLines(result)[0].startsWith('note middleware — middleware.ts: detect could not read its matcher'), text);
  }

  // A literal config with no matcher does run everywhere.
  const runtime = await nextRepo(t, { 'middleware.ts': "export const config: { runtime: string } = { runtime: 'nodejs' };\n" });
  assert.deepEqual((await detect(t, { repo: runtime, script: liveHome() })).result.middleware, [{ file: 'middleware.ts', status: 'every' }]);

  const reads = [
    // A quote inside a regex literal opens no string: the commented catch-all after it stays a comment.
    ["const re = /don't|\"x/;\n// export const config = { matcher: ['/:path*'] };\nexport const config = { matcher: ['/dashboard/:path*'] };\n", null],
    ["const re = /a\\/*b/;\nexport const config = { matcher: ['/dashboard/:path*'] };\n", null],
    ["const note = 'matcher: [\"/:path*\"]';\nexport const config = { matcher: ['/dashboard/:path*'] };\n", null],
    ["export const config = { \"matcher\": ['/:path*'] };\n", ['/:path*']],
    ["export const config = { matcher: '/\\u0062log/:slug*' };\n", ['/blog/:slug*']],
    ["const half = total / 2; const re = /'/;\nexport const config = { matcher: '/:path*' };\n", ['/:path*']],
  ];
  for (const [text, matcher] of reads) {
    const repo = await nextRepo(t, { 'middleware.ts': text });
    const { result } = await detect(t, { repo, script: liveHome() });
    assert.deepEqual(result.middleware, matcher ? [{ file: 'middleware.ts', status: 'catches', matcher, path: '/blog/seo-machine-check' }] : undefined, text);
  }
});

test('proxy.* counts as middleware only on Next 16 or later: an older next skips it, an unknown version gets the note', async (t) => {
  const catchAll = "export const config = { matcher: ['/:path*'] };\n";
  const at = async (next, files) => {
    const repo = await tempDir(t, 'seo-detect-proxy-');
    await writeTree(repo, {
      'package.json': JSON.stringify({ name: 'web', dependencies: { next }, scripts: { build: 'next build' } }),
      'app/layout.tsx': 'export default function L() {}\n',
      ...files,
    });
    return (await detect(t, { repo, script: liveHome() })).result;
  };
  assert.equal((await at('15.2.0', { 'proxy.ts': catchAll })).middleware, undefined, 'a dev proxy script on Next 15');
  assert.equal((await at('^14.1.0', { 'src/proxy.js': 'export function proxy() {}\n' })).middleware, undefined);
  assert.deepEqual((await at('^16.1.0', { 'proxy.ts': catchAll })).middleware, [{ file: 'proxy.ts', status: 'catches', matcher: ['/:path*'], path: '/blog/seo-machine-check' }]);

  for (const next of ['latest', 'canary', 'workspace:*']) {
    const result = await at(next, { 'proxy.ts': catchAll });
    assert.equal(result.middleware?.[0]?.status, 'unread', next);
    assert.match(result.middleware[0].reason, new RegExp(`Next 16 or later, and package\\.json gives next "${next.replace('*', '\\*')}"`), next);
    assert.ok(middlewareLines(result)[0].startsWith('note middleware — proxy.ts'), next);
  }
  // A proxy that misses the blog needs no line, whatever the version; middleware.* ignores the version.
  assert.equal((await at('latest', { 'proxy.ts': "export const config = { matcher: ['/api/:path*'] };\n" })).middleware, undefined);
  assert.equal((await at('latest', { 'middleware.ts': catchAll })).middleware[0].status, 'catches');
});

test('no surface, a monorepo whose Next app sits in apps/* or packages/*: the scaffold names that app', async (t) => {
  const appRouter = await tempDir(t, 'seo-detect-mono-');
  await writeTree(appRouter, {
    'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*', 'packages/*'] }),
    'pnpm-lock.yaml': '',
    'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0' }, scripts: { build: 'next build' } }),
    'apps/web/app/layout.tsx': 'export default function L() {}\n',
    'apps/admin/package.json': JSON.stringify({ name: 'admin', dependencies: { vite: '6.0.0' } }),
    'packages/ui/package.json': JSON.stringify({ name: 'ui', dependencies: { react: '19.0.0' } }),
  });
  const first = await detect(t, { repo: appRouter, script: liveHome() });
  const scaffold = { name: 'nextjs-app', package_dir: 'apps/web', why: 'root layout at apps/web/app/layout.tsx → App Router' };
  assert.deepEqual((await readJsonFile(path.join(first.ws, 'inventory.json'))).suggested_scaffold, scaffold);
  assert.deepEqual(first.result.suggested_scaffold, scaffold);
  const suggestion = mdSections(await readFile(path.join(first.ws, 'surface.md'), 'utf8')).get('Suggested scaffold');
  assert.match(suggestion, /nextjs-app in apps\/web: references\/surfaces\/nextjs-app\.md/);

  const pagesRouter = await tempDir(t, 'seo-detect-mono2-');
  await writeTree(pagesRouter, {
    'package.json': JSON.stringify({ name: 'mono', private: true }),
    'packages/site/package.json': JSON.stringify({ name: 'site', dependencies: { next: '15.0.0' } }),
    'packages/site/pages/index.tsx': 'export default function P() {}\n',
    'packages/site/public/robots.txt': 'User-agent: *\n',
  });
  const second = await detect(t, { repo: pagesRouter, script: liveHome() });
  const none = (await readJsonFile(path.join(second.ws, 'inventory.json'))).suggested_scaffold;
  assert.equal(none.name, 'none');
  assert.equal(none.package_dir, 'packages/site');
  assert.match(none.reason, /Pages Router/);

  // A library with next as a devDependency only (Storybook, shared components) is no app.
  const library = await tempDir(t, 'seo-detect-mono4-');
  await writeTree(library, {
    'index.html': titled(LIVE_TITLE),
    'package.json': JSON.stringify({ name: 'site', private: true }),
    'packages/ui/package.json': JSON.stringify({ name: 'ui', devDependencies: { next: '15.0.0' }, scripts: { storybook: 'storybook dev' } }),
    'packages/ui/src/button.tsx': 'export {};\n',
  });
  const fourth = await detect(t, { repo: library, script: liveHome() });
  assert.deepEqual((await readJsonFile(path.join(fourth.ws, 'inventory.json'))).suggested_scaffold, { name: 'static-html', public_dir: '.' });
  // …but a package with a `next build` script and no app folder yet is one.
  const scripted = await tempDir(t, 'seo-detect-mono5-');
  await writeTree(scripted, {
    'package.json': JSON.stringify({ name: 'mono', private: true }),
    'packages/site/package.json': JSON.stringify({ name: 'site', devDependencies: { next: '15.0.0' }, scripts: { build: 'next build' } }),
  });
  const fifth = await detect(t, { repo: scripted, script: liveHome() });
  assert.equal((await readJsonFile(path.join(fifth.ws, 'inventory.json'))).suggested_scaffold.name, 'none');

  // Positive control: a workspace package without next leaves the root's scaffold as it was.
  const noNext = await tempDir(t, 'seo-detect-mono3-');
  await writeTree(noNext, {
    'package.json': JSON.stringify({ name: 'mono', private: true }),
    'packages/ui/package.json': JSON.stringify({ name: 'ui', dependencies: { react: '19.0.0' } }),
    'public/robots.txt': 'User-agent: *\n',
  });
  const third = await detect(t, { repo: noNext, script: liveHome() });
  assert.deepEqual((await readJsonFile(path.join(third.ws, 'inventory.json'))).suggested_scaffold, { name: 'static-html', public_dir: 'public' });
});

test('no surface found keeps an unconfirmed surface.md that is not status: none; the no-surface text goes to surface.inferred.md', async (t) => {
  const repo = await tempDir(t, 'seo-detect-keep-');
  await writeTree(repo, { 'index.html': titled(LIVE_TITLE) });
  const setup = async (text) => {
    const home = await tempDir(t, 'seo-detect-home-');
    const ws = path.join(home, 'seo-machine', 'cards.example.com');
    await mkdir(ws, { recursive: true });
    if (text !== null) await writeFile(path.join(ws, 'surface.md'), text);
    return { home, ws };
  };

  const draft = '---\nstatus: inferred\n---\n\n# content/blog\n\n## Folder\n\ncontent/blog\n\n## Routes\n\n/blog/<slug>\n';
  const handWritten = '# Our blog\n\nPosts live in content/blog and render at /blog/<slug>.\n';
  for (const kept of [draft, handWritten]) {
    const { home, ws } = await setup(kept);
    await detect(t, { repo, script: liveHome(), home });
    assert.equal(await readFile(path.join(ws, 'surface.md'), 'utf8'), kept);
    const fresh = await readFile(path.join(ws, 'surface.inferred.md'), 'utf8');
    assert.equal(fresh.startsWith('---\nstatus: none\n---\n'), true, fresh.slice(0, 40));
  }

  // A surface.inferred.md that already holds a draft is not replaced by the no-surface text either.
  {
    const { home, ws } = await setup(draft);
    const olderDraft = draft.replace('content/blog', 'content/posts');
    await writeFile(path.join(ws, 'surface.inferred.md'), olderDraft);
    await detect(t, { repo, script: liveHome(), home });
    assert.equal(await readFile(path.join(ws, 'surface.md'), 'utf8'), draft);
    assert.equal(await readFile(path.join(ws, 'surface.inferred.md'), 'utf8'), olderDraft);
  }

  // Positive controls: an earlier `status: none` file and a missing one are (re)written in place.
  for (const before of ['---\nstatus: none\n---\n\n# No content folder\n\nold\n', null]) {
    const { home, ws } = await setup(before);
    await detect(t, { repo, script: liveHome(), home });
    const md = await readFile(path.join(ws, 'surface.md'), 'utf8');
    assert.equal(md.startsWith('---\nstatus: none\n---\n'), true, md.slice(0, 40));
    assert.doesNotMatch(md, /\nold\n/);
    assert.equal(await exists(path.join(ws, 'surface.inferred.md')), false);
  }
});

test('control characters in folder names reach surface.md and log.md as visible escapes, never as line breaks', async (t) => {
  const evil = 'site\n## Suggested scaffold\nnextjs-app\r\u0007';
  const served = await tempDir(t, 'seo-detect-ctl-');
  await writeTree(served, { [`${evil}/index.html`]: titled(LIVE_TITLE) });
  const first = await detect(t, { repo: served, script: liveHome() });
  const md = await readFile(path.join(first.ws, 'surface.md'), 'utf8');
  assert.deepEqual(headings(md), ['# No content folder', '## Stack', '## Served folders', '## Suggested scaffold']);
  assert.ok(mdSections(md).get('Served folders').startsWith('site\\n## Suggested scaffold\\nnextjs-app\\r\\u0007 — '), mdSections(md).get('Served folders'));
  assert.doesNotMatch(md, /[\r\u0007]/);
  // inventory.json keeps the real name: JSON escapes it.
  assert.equal((await readJsonFile(path.join(first.ws, 'inventory.json'))).served_dirs[0].dir, evil);

  const surfaceDir = 'notes\n# Fake\n## Routes\n/x';
  const withSurface = await tempDir(t, 'seo-detect-ctl2-');
  await writeTree(withSurface, {
    [`${surfaceDir}/a.md`]: post('Alpha'),
    [`${surfaceDir}/b.md`]: post('Beta'),
  });
  const second = await detect(t, { repo: withSurface, script: cardsScript() });
  const md2 = await readFile(path.join(second.ws, 'surface.md'), 'utf8');
  assert.deepEqual(headings(md2).filter((h) => h.startsWith('# ')), ['# notes\\n# Fake\\n## Routes\\n/x']);
  assert.equal(headings(md2).filter((h) => h === '## Routes').length, 1);
  const log = logEntries(await readFile(path.join(second.ws, 'log.md'), 'utf8'));
  assert.equal(log.length, 1);
  assert.equal((await readFile(path.join(second.ws, 'log.md'), 'utf8')), `# Log\n\n${log[0]}\n`, 'one log line, no stray lines');

  // A package dir with a control character gets no `cd` line: the build section flags it.
  const pkgDir = 'pkg\nx';
  const withPackage = await tempDir(t, 'seo-detect-ctl3-');
  await writeTree(withPackage, {
    [`${pkgDir}/package.json`]: JSON.stringify({ name: 'p', scripts: { build: 'vite build' } }),
    [`${pkgDir}/content/blog/a.md`]: post('Alpha'),
    [`${pkgDir}/content/blog/b.md`]: post('Beta'),
  });
  const third = await detect(t, { repo: withPackage, script: cardsScript() });
  const build = mdSections(await readFile(path.join(third.ws, 'surface.md'), 'utf8')).get('Build and verify');
  assert.doesNotMatch(build, /\bcd\b/);
  assert.match(build, /pkg\\nx/);
  assert.match(build, /control character/);
});

test('a Next app whose folder name holds a control character is not offered as the scaffold\'s package_dir', async (t) => {
  const repo = await tempDir(t, 'seo-detect-ctl-next-');
  await writeTree(repo, {
    'package.json': JSON.stringify({ name: 'mono', private: true }),
    'apps/we\nb/package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0' } }),
    'apps/we\nb/app/layout.tsx': 'export default function L() {}\n',
    'public/robots.txt': 'User-agent: *\n',
  });
  const { ws } = await detect(t, { repo, script: liveHome() });
  assert.deepEqual((await readJsonFile(path.join(ws, 'inventory.json'))).suggested_scaffold, { name: 'static-html', public_dir: 'public' });
});

test('with a surface, inventory.json holds no served_dirs or suggested_scaffold', async (t) => {
  const repo = await cardsRepo(t);
  const { ws } = await detect(t, { repo, script: cardsScript() });
  const inventory = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.equal('served_dirs' in inventory, false);
  assert.equal('suggested_scaffold' in inventory, false);
});

// ─── re-run ───

test('a re-run overwrites inventory.json and surface.md and merges pages.json by url without duplicates', async (t) => {
  const repo = await cardsRepo(t);
  const first = await detect(t, { repo, script: cardsScript() });
  const { ws, home } = first;
  const inventoryAfterFirst = await readFile(path.join(ws, 'inventory.json'), 'utf8');
  const surfaceAfterFirst = await readFile(path.join(ws, 'surface.md'), 'utf8');

  // Between runs: stale files and a hand-added (machine) row.
  await writeFile(path.join(ws, 'inventory.json'), JSON.stringify({ stale: true }));
  await writeFile(path.join(ws, 'surface.md'), 'stale\n');
  const pagesFile = path.join(ws, 'pages.json');
  const current = await readJsonFile(pagesFile);
  const manual = { url: `${CARDS}/decks/ser-vs-estar`, title: 'Ser vs estar', source: 'machine', surface: false };
  await writeFile(pagesFile, JSON.stringify({ pages: [...current.pages, manual] }, null, 2));

  await detect(t, { repo, script: cardsScript(), home });

  assert.equal(await readFile(path.join(ws, 'inventory.json'), 'utf8'), inventoryAfterFirst);
  assert.equal(await readFile(path.join(ws, 'surface.md'), 'utf8'), surfaceAfterFirst);
  const pages = await pagesOf(ws);
  const urls = pages.map((p) => p.url);
  assert.equal(new Set(urls).size, urls.length, 'no duplicate urls');
  assert.deepEqual([...urls].sort(), [`${CARDS}/`, `${CARDS}/blog/a`, manual.url, `${CARDS}/pricing`, `${CARDS}/ru/blog/a`].sort());
  assert.deepEqual(rowFor(pages, manual.url), manual);
  assert.equal(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')).length, 2);
});

// ─── missing repo ───

test('a repo path that does not exist rejects with DETECT_NO_REPO naming the path; no workspace file is written', async (t) => {
  const base = await tempDir(t, 'seo-detect-missing-');
  const missing = path.join(base, 'no-such-repo');
  const home = await tempDir(t, 'seo-detect-home-');
  const log = [];
  await assert.rejects(
    async () => runDetect({
      site: 'cards.example.com', repo: missing, home, env: {}, now: NOW,
      seams: { transport: fixtureTransport(cardsScript(), log), resolve: fixtureResolver(RESOLVER_MAP) },
    }),
    (err) => {
      assert.equal(err.code, 'DETECT_NO_REPO');
      assert.equal(err.message.includes(missing), true, err.message);
      return true;
    },
  );
  assert.equal(await exists(path.join(home, 'seo-machine')), false);
});

test('node scripts/detect.mjs with a missing --repo exits non-zero, names the path and writes no workspace', async (t) => {
  const home = await tempDir(t, 'seo-detect-home-');
  const emptyPath = await tempDir(t, 'seo-detect-path-');
  const missing = path.join(home, 'no-such-repo');
  const env = { ...process.env, HOME: home, PATH: emptyPath };
  delete env.SEO_MACHINE_WORKSPACE;
  const { code, stderr } = await new Promise((resolve) => {
    execFile(process.execPath, [DETECT_SCRIPT, '--site', 'cards.example.com', '--repo', missing], { env, timeout: 20_000 }, (err, stdout, stderrText) => {
      resolve({ code: err ? err.code : 0, stderr: stderrText });
    });
  });
  assert.notEqual(code, 0, 'non-zero exit');
  assert.equal(stderr.includes(missing), true, stderr);
  assert.equal(await exists(path.join(home, 'seo-machine')), false);
});

// ─── refused by policy ───

test('a sitemap on another origin named in robots.txt is recorded as refused, never fetched, never fatal', async (t) => {
  const repo = await cardsRepo(t);
  const offOrigin = 'https://cdn.other.example/sitemap.xml';
  const received = [];
  const script = cardsScript({
    [`${CARDS}/robots.txt`]: {
      status: 200, content_type: 'text/plain',
      body: `User-agent: *\nSitemap: ${offOrigin}\nSitemap: ${CARDS}/sitemap-index.xml\n`,
    },
  });
  const { result, ws, log } = await detect(t, { repo, script, received });
  assert.equal(fetchedUrls(log).some((u) => u.startsWith('https://cdn.other.example/')), false, 'never fetched');
  assert.equal(received.includes('cdn.other.example'), false, 'never resolved');
  const { sitemaps } = await readJsonFile(path.join(ws, 'inventory.json'));
  assert.deepEqual(sitemaps.filter((s) => s.url === offOrigin), [{ url: offOrigin, status: 'refused' }]);
  // Positive control: the on-origin index named alongside it was followed.
  assert.equal(result.counts.urls, 4);
});

// ═══ Soft-404 control, sitemap limits, re-runs, safe scanning ═══

const ARCH_DIR = 'docs/architecture';
const CARDS_ARCH_PROBE = `${CARDS}/architecture/api-contract`;
const CARDS_ARCH_CONTROL = `${CARDS}/architecture/${CHECK}`;
const ARCH_FILES = {
  [`${ARCH_DIR}/api-contract.md`]: '---\ntitle: API contract\n---\n\nInternal doc.\n',
  [`${ARCH_DIR}/data-model.md`]: '---\ntitle: Data model\n---\n\nInternal doc.\n',
};
const surfaceIn = (inventory, dir) => {
  const found = inventory.surfaces.filter((s) => s.dir === dir);
  assert.equal(found.length, 1, `exactly one inventory surface for ${dir}`);
  return found[0];
};
const inventoryOf = (ws) => readJsonFile(path.join(ws, 'inventory.json'));
const CARDS_SITEMAP_URLS = [`${CARDS}/`, `${CARDS}/blog/a`, `${CARDS}/pricing`, `${CARDS}/ru/blog/a`];

// ─── the control request ───

test('the probe is followed by one control <origin><prefix>/<segment>/seo-machine-check-<16 hex> from the random seam; the default seam gives 16 hex', async (t) => {
  // Injected seam → the exact control URL, fetched after the probe.
  const repo = await yachtsRepo(t);
  const seeded = await detect(t, { site: YACHTS, repo, script: yachtsScript() });
  assert.deepEqual(fetchedUrls(seeded.log).filter((u) => u.includes('/insights/')), [YACHTS_PROBE, YACHTS_CONTROL]);

  // No seam → crypto.randomBytes(8): a fresh 16-hex suffix.
  const unseeded = await detect(t, { site: YACHTS, repo, script: yachtsScript(), random: null });
  const insight = fetchedUrls(unseeded.log).filter((u) => u.includes('/insights/'));
  assert.equal(insight.length, 2, insight.join(', '));
  assert.equal(insight[0], YACHTS_PROBE);
  assert.match(insight[1], /^https:\/\/yachts\.example\.com\/insights\/seo-machine-check-[0-9a-f]{16}$/);

  // A non-default-locale probe keeps its locale prefix on the control.
  const deRepo = await tempDir(t, 'seo-detect-yachts-de-');
  await writeTree(deRepo, {
    'content/insights/de/A001--x.md': '---\nlanguage: de\ntitle: LOA erklärt\nslug: loa-erklaert\n---\n\nText.\n',
    'content/insights/de/A002--y.md': '---\nlanguage: de\ntitle: Breite erklärt\nslug: breite-erklaert\n---\n\nText.\n',
  });
  const deProbe = `${YACHTS}/de/insights/loa-erklaert`;
  const deControl = `${YACHTS}/de/insights/${CHECK}`;
  const de = await detect(t, {
    site: YACHTS, repo: deRepo,
    script: yachtsScript({ [deProbe]: { status: 200, body: page('LOA erklärt') }, [deControl]: NOT_FOUND }),
  });
  assert.deepEqual(fetchedUrls(de.log).filter((u) => u.includes('/insights/')), [deProbe, deControl]);
});

// ─── soft-404 detection ───

test('Example Cards — probe and control both 200 with the app-shell title (after trim + whitespace collapse) → no routes, no rows, probe.soft404 true', async (t) => {
  const repo = await cardsRepo(t, ARCH_FILES);
  const script = cardsScript({
    // Same title once whitespace is trimmed and collapsed.
    [CARDS_ARCH_PROBE]: { status: 200, body: page(`  Example Cards — AI Flashcards\n   from Your Language Lessons `) },
    [CARDS_ARCH_CONTROL]: { status: 200, body: page(CARDS_SHELL_TITLE) },
  });
  const { result, ws, log } = await detect(t, { repo, script });

  const fetched = fetchedUrls(log);
  assert.equal(fetched.filter((u) => u === CARDS_ARCH_PROBE).length, 1);
  assert.equal(fetched.filter((u) => u === CARDS_ARCH_CONTROL).length, 1);

  const pages = await pagesOf(ws);
  assert.deepEqual(pages.map((p) => p.url).sort(), [...CARDS_SITEMAP_URLS].sort(), 'no /architecture/ rows');

  const arch = surfaceIn(await inventoryOf(ws), ARCH_DIR);
  assert.deepEqual(arch.routes, []);
  assert.deepEqual(pick(arch.probe, PROBE_KEYS), { url: CARDS_ARCH_PROBE, status: 200, noindex: false, soft404: true });
  const returned = result.surfaces.find((s) => s.dir === ARCH_DIR);
  assert.deepEqual(pick(returned, ['dir', 'count', 'matched', 'routes']), { dir: ARCH_DIR, count: 2, matched: 0, routes: [] });
  // The matched blog surface is untouched by the arch soft 404.
  assert.deepEqual(pick(result.surfaces.find((s) => s.dir === BLOG_DIR), ['count', 'matched']), { count: 3, matched: 2 });
});

test('a probe with no <title> and a 2xx control (even a titled one) is a soft 404', async (t) => {
  const repo = await yachtsRepo(t);
  const script = yachtsScript({ [YACHTS_PROBE]: { status: 200, body: page(null, NOINDEX_FOLLOW) } });
  const { ws } = await detect(t, { site: YACHTS, repo, script });
  const surface = surfaceIn(await inventoryOf(ws), INSIGHTS_DIR);
  assert.deepEqual(surface.routes, []);
  assert.deepEqual(pick(surface.probe, PROBE_KEYS), { url: YACHTS_PROBE, status: 200, noindex: true, soft404: true });
  assert.equal((await pagesOf(ws)).some((p) => p.url.includes('/insights/')), false);
});

test('Example Yachts — probe 200 noindex,follow with its own title, control 200 with the shell title → adopted, rows written, noindex true, soft404 false', async (t) => {
  const repo = await yachtsRepo(t);
  const { result, ws, log } = await detect(t, { site: YACHTS, repo, script: yachtsScript() });
  assert.deepEqual(fetchedUrls(log).filter((u) => u.includes('/insights/')), [YACHTS_PROBE, YACHTS_CONTROL]);
  const surface = surfaceIn(await inventoryOf(ws), INSIGHTS_DIR);
  assert.deepEqual(pick(surface.probe, PROBE_KEYS), { url: YACHTS_PROBE, status: 200, noindex: true, soft404: false });
  assert.deepEqual([...surface.routes].sort(), ['/<locale>/insights/<slug>', '/insights/<slug>']);
  const pages = await pagesOf(ws);
  assert.deepEqual(pages.filter((p) => p.surface === true).map((p) => p.url).sort(), [`${YACHTS}/de/insights/loa-erklaert`, YACHTS_PROBE]);
  assert.deepEqual([...result.surfaces[0].routes].sort(), ['/<locale>/insights/<slug>', '/insights/<slug>']);
});

// ─── detect owns `existing` rows ───

test('pages.json = this run\'s existing rows + every non-existing row unchanged; stale existing rows go; a machine row wins its url', async (t) => {
  const repo = await cardsRepo(t);
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  const staleSurface = {
    url: CARDS_ARCH_PROBE, locale: null, title: 'API contract', source: 'existing', surface: true,
    file: `${ARCH_DIR}/api-contract.md`, in_sitemap: false,
  };
  const stalePage = { url: `${CARDS}/old-page`, locale: null, section: 'old-page', source: 'existing', surface: false };
  const staleAlpha = { url: `${CARDS}/blog/a`, locale: 'en', title: 'Old Alpha', source: 'existing', surface: true, file: 'old/a.md', in_sitemap: false, extra: 'stale' };
  const machineDeck = { url: `${CARDS}/decks/ser-vs-estar`, title: 'Ser vs estar', source: 'machine', surface: false };
  const machinePricing = { url: `${CARDS}/pricing`, title: 'Pricing (published)', source: 'machine', surface: false, file: 'packages/web/src/pricing.md' };
  await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages: [staleSurface, stalePage, staleAlpha, machineDeck, machinePricing] }, null, 2));

  await detect(t, { repo, script: cardsScript(), home });

  const byUrl = (a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0);
  assert.deepEqual([...(await pagesOf(ws))].sort(byUrl), [
    { url: `${CARDS}/`, locale: null, section: '', source: 'existing', surface: false },
    {
      url: `${CARDS}/blog/a`, locale: 'en', title: 'Alpha', source: 'existing', surface: true,
      file: `${BLOG_DIR}/a.en.md`, in_sitemap: true,
    },
    machineDeck,
    machinePricing,
    {
      url: `${CARDS}/ru/blog/a`, locale: 'ru', title: 'Альфа', source: 'existing', surface: true,
      file: `${BLOG_DIR}/a.ru.md`, in_sitemap: true,
    },
  ].sort(byUrl));
});

// ─── the build-and-verify filter ───

test('stack.scripts keeps build/check/verify/sitemap and drops migrat/deploy/seed/release/publish/db/reset (case-insensitive)', async (t) => {
  const repo = await cardsRepo(t, {
    'packages/web/package.json': JSON.stringify({
      name: '@cards/web',
      dependencies: { vite: '6.0.0' },
      scripts: {
        build: 'vite build',
        'check:scripts': 'node scripts/check.mjs',
        'verify:sitemap': 'node scripts/verify-sitemap.mjs',
        'migrate:videos:verify': 'node scripts/migrate.mjs --verify',
        'db:check': 'node scripts/db.mjs',
        'deploy:check': 'railway up',
        'seed:verify': 'node seed.mjs',
        'RELEASE:verify': 'node release.mjs',
        'publish:sitemap': 'node publish.mjs',
        'reset:check': 'node reset.mjs',
        dev: 'vite',
      },
    }, null, 2),
  });
  const { ws } = await detect(t, { repo, script: cardsScript() });
  const { stack } = await inventoryOf(ws);
  assert.deepEqual(scriptNames(stack.scripts), ['build', 'check:scripts', 'verify:sitemap']);
  const s = mdSections(await readFile(path.join(ws, 'surface.md'), 'utf8'));
  assert.deepEqual(s.get('Build and verify').split('\n').map((l) => l.trim()).sort(), [
    'cd packages/web && npm run build',
    'cd packages/web && npm run check:scripts',
    'cd packages/web && npm run verify:sitemap',
  ]);
});

// ─── malformed package.json ───

test('a package.json that is not JSON is skipped as if absent; the search continues to the root package', async (t) => {
  const repo = await cardsRepo(t, { 'packages/web/package.json': '{ "name": "@cards/web", "scripts": { "build": ' });
  const { ws } = await detect(t, { repo, script: cardsScript() });
  const { stack } = await inventoryOf(ws);
  assert.equal(stack.package_dir, '.');
  assert.equal(stack.framework, 'next');
  assert.deepEqual(scriptNames(stack.scripts), ['check:all']);
});

// ─── sitemap body cap, timeout, truncation ───

// A body chunk that reports an endless length. The fetcher's cap check trips on
// the first chunk and asks for `subarray(0, cap - 0)`: the probe records that
// cap and throws, so nothing near 50 MiB is allocated and the fetch refuses (IO).
function capProbe(url, seen) {
  class CapProbe extends Uint8Array {
    get length() { return Number.MAX_SAFE_INTEGER; }
    subarray(start, end) {
      seen[url] = end - start;
      throw new Error('cap probe');
    }
  }
  return { status: 200, content_type: 'application/xml', bytes: [new CapProbe(1)] };
}

test('sitemap requests carry max_body_bytes 52428800; the home page and the probe keep today\'s 8 MiB', async (t) => {
  const repo = await cardsRepo(t);
  const seen = {};
  const index = `${CARDS}/sitemap-index.xml`;
  const probe = `${CARDS}/blog/a`;
  const script = cardsScript({
    [index]: capProbe(index, seen),
    [`${CARDS}/`]: capProbe(`${CARDS}/`, seen),
    [probe]: capProbe(probe, seen),
  });
  await detect(t, { repo, script });
  assert.deepEqual(pick(seen, [index, `${CARDS}/`, probe]), {
    [index]: 52_428_800,
    [`${CARDS}/`]: 8 * 1024 * 1024,
    [probe]: 8 * 1024 * 1024,
  });
});

// Holds `url` open under mocked timers and reports whether its signal is
// aborted just before and exactly at `at` ms (the fetcher's own deadline).
async function abortAround(t, { site, repo, script, url, at }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let onHold;
  const held = new Promise((resolve) => { onHold = resolve; });
  script[url] = { hold: true, onHold };
  const settled = detect(t, { site, repo, script }).then(() => null, (err) => err);
  try {
    const signal = await Promise.race([held, settled.then(() => { throw new Error(`${url} was never requested`); })]);
    t.mock.timers.tick(at - 1);
    const before = signal.aborted;
    t.mock.timers.tick(1);
    return { before, at: signal.aborted };
  } finally {
    t.mock.timers.tick(10 * 60_000);
    await settled;
    t.mock.timers.reset();
  }
}

test('a sitemap request times out at 30000 ms; the home page and the probe keep today\'s 10000 ms', async (t) => {
  const cards = await cardsRepo(t);
  assert.deepEqual(
    await abortAround(t, { repo: cards, script: cardsScript(), url: `${CARDS}/sitemap-index.xml`, at: 30_000 }),
    { before: false, at: true }, 'sitemap',
  );
  assert.deepEqual(
    await abortAround(t, { repo: cards, script: cardsScript(), url: `${CARDS}/`, at: 10_000 }),
    { before: false, at: true }, 'home page',
  );
  const yachts = await yachtsRepo(t);
  assert.deepEqual(
    await abortAround(t, { site: YACHTS, repo: yachts, script: yachtsScript(), url: YACHTS_PROBE, at: 10_000 }),
    { before: false, at: true }, 'probe',
  );
});

test('the log line gains · sitemaps unread <n> counting invalid, refused and http_* entries', async (t) => {
  const repo = await yachtsRepo(t);
  const robots = `User-agent: *\nSitemap: ${YACHTS}/sitemap.xml\nSitemap: ${YACHTS}/sitemap-old.xml\n` +
    `Sitemap: https://cdn.other.example/sitemap.xml\nSitemap: ${YACHTS}/sitemap-pages.xml\n`;
  const script = yachtsScript({
    [`${YACHTS}/robots.txt`]: { status: 200, content_type: 'text/plain', body: robots },
    [`${YACHTS}/sitemap.xml`]: { status: 200, body: SPA_SHELL },
    [`${YACHTS}/sitemap-old.xml`]: { status: 410, body: 'Gone' },
  });
  const { ws } = await detect(t, { site: YACHTS, repo, script });
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
    `${LOG_PREFIX}urls 3 · pages 3 · collections 0 · surface ${INSIGHTS_DIR} (0/2 in sitemap) · sitemaps unread 3`,
  ]);
});

test('a urlset of 300 /yacht/ URLs served in chunks over the 50 MiB cap is too_large, uncounted, makes no collection, and is logged unread', async (t) => {
  const repo = await yachtsRepo(t);
  const yachts = Array.from({ length: 300 }, (_, i) => `${YACHTS}/yacht/${i + 1}`);
  // One shared 1 MiB chunk of spaces, yielded 51 times after the urlset: the
  // body crosses 50 MiB and the fetcher truncates it (body_truncated: true).
  const padding = new Uint8Array(1024 * 1024).fill(0x20);
  const bigUrl = `${YACHTS}/sitemap-yachts.xml`;
  const script = yachtsScript({
    [`${YACHTS}/sitemap-index.xml`]: xml(sitemapIndex([`${YACHTS}/sitemap-pages.xml`, bigUrl])),
    [bigUrl]: {
      status: 200, content_type: 'application/xml',
      bytes: [new TextEncoder().encode(urlset(yachts)), ...Array.from({ length: 51 }, () => padding)],
    },
  });
  const { result, ws } = await detect(t, { site: YACHTS, repo, script });
  const inventory = await inventoryOf(ws);
  assert.deepEqual(inventory.sitemaps.filter((s) => s.url === bigUrl), [{ url: bigUrl, status: 'too_large' }]);
  assert.deepEqual(inventory.collections, []);
  assert.equal(result.counts.urls, 3);
  assert.equal(result.counts.collections, 0);
  assert.equal((await pagesOf(ws)).some((p) => p.url.includes('/yacht/')), false);
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
    `${LOG_PREFIX}urls 3 · pages 3 · collections 0 · surface ${INSIGHTS_DIR} (0/2 in sitemap) · sitemaps unread 1`,
  ]);
});

// ─── http → https ───

test('--site http://cards.example.com and cards.example.com both resolve to https://cards.example.com and seed config.json with it', async (t) => {
  const repo = await cardsRepo(t);
  for (const site of ['http://cards.example.com', 'cards.example.com']) {
    const { result, ws, log } = await detect(t, { site, repo, script: cardsScript() });
    assert.equal(result.origin, CARDS, site);
    assert.equal((await readJsonFile(path.join(ws, 'config.json'))).origin, CARDS, site);
    assert.equal(fetchedUrls(log).includes(`${CARDS}/robots.txt`), true, site);
    assert.equal(result.counts.urls, 4, site);
  }
});

// ─── unreachable ───

test('robots, every sitemap candidate and the home page all refused → DETECT_UNREACHABLE naming the origin and the first refusal code; nothing written', async (t) => {
  const repo = await cardsRepo(t);
  const cases = [
    // A resolver that refuses every host → every fetch refuses with IO.
    { site: CARDS, origin: CARDS, code: /\bIO\b/, resolve: async () => { throw new Error('resolver down'); } },
    // An origin the policy refuses (`.test` is never a production origin) → FORMAT.
    { site: 'cards.test', origin: 'https://cards.test', code: /\bFORMAT\b/ },
  ];
  for (const { site, origin, code, resolve } of cases) {
    const home = await tempDir(t, 'seo-detect-home-');
    const log = [];
    await assert.rejects(
      async () => runDetect({
        site, repo, home, env: {}, now: NOW,
        seams: { transport: fixtureTransport(cardsScript(), log), resolve: resolve ?? fixtureResolver(RESOLVER_MAP), random: fixedRandom },
      }),
      (err) => {
        assert.equal(err.code, 'DETECT_UNREACHABLE', `${site}: ${err.message}`);
        assert.equal(err.message.includes(origin), true, err.message);
        assert.match(err.message, code);
        return true;
      },
    );
    assert.equal(await exists(path.join(home, 'seo-machine')), false, `${site}: no workspace written`);
    assert.deepEqual(log, [], `${site}: the transport was never reached`);
  }
});

// ─── walk skips ───

test('the walk skips dot-directories (.claude/worktrees copies) and Pods/target/DerivedData/venv → one surface content/blog', async (t) => {
  const repo = await tempDir(t, 'seo-detect-walk-');
  await writeTree(repo, {
    'content/blog/a.en.md': post('Alpha'),
    'content/blog/b.en.md': post('Beta'),
    // Each pair would be its own surface (>= 2 titled items) if walked.
    '.claude/worktrees/feat/content/blog/a.en.md': post('Alpha copy'),
    '.claude/worktrees/feat/content/blog/b.en.md': post('Beta copy'),
    '.svelte-kit/output/content/c.en.md': post('Svelte C'),
    '.svelte-kit/output/content/d.en.md': post('Svelte D'),
    '.cache/notes/m.md': post('Cache M'),
    '.cache/notes/n.md': post('Cache N'),
    'Pods/Kit/docs/e.md': post('Pods E'),
    'Pods/Kit/docs/f.md': post('Pods F'),
    'target/site/g.md': post('Target G'),
    'target/site/h.md': post('Target H'),
    'DerivedData/Build/i.md': post('Derived I'),
    'DerivedData/Build/j.md': post('Derived J'),
    'venv/lib/docs/k.md': post('Venv K'),
    'venv/lib/docs/l.md': post('Venv L'),
  });
  const { result } = await detect(t, { repo, script: cardsScript() });
  assert.deepEqual(result.surfaces.map((s) => pick(s, ['dir', 'count'])), [{ dir: 'content/blog', count: 2 }]);
});

// ─── a confirmed surface.md is the user's ───

test('a surface.md with status: confirmed in its frontmatter stays byte-identical; the draft goes to surface.inferred.md', async (t) => {
  const repo = await cardsRepo(t);
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  const confirmed = '---\nowner: ana\nstatus: confirmed\n---\n\n## Folder\n\npackages/web/content/blog\n\n## Routes\n\n/blog/<slug>\n';
  await writeFile(path.join(ws, 'surface.md'), confirmed);

  await detect(t, { repo, script: cardsScript(), home });

  assert.equal(await readFile(path.join(ws, 'surface.md'), 'utf8'), confirmed);
  const draft = await readFile(path.join(ws, 'surface.inferred.md'), 'utf8');
  assert.equal(draft.startsWith('---\nstatus: inferred\n---\n'), true, draft.slice(0, 40));
  assert.equal(mdSections(draft).get('Folder'), BLOG_DIR);

  // Positive control: `status: confirmed` outside the frontmatter confirms nothing.
  const home2 = await tempDir(t, 'seo-detect-home-');
  const ws2 = path.join(home2, 'seo-machine', 'cards.example.com');
  await mkdir(ws2, { recursive: true });
  await writeFile(path.join(ws2, 'surface.md'), '---\nstatus: inferred\n---\n\nstatus: confirmed\n');
  await detect(t, { repo, script: cardsScript(), home: home2 });
  const overwritten = await readFile(path.join(ws2, 'surface.md'), 'utf8');
  assert.equal(overwritten.startsWith('---\nstatus: inferred\n---\n'), true);
  assert.equal(mdSections(overwritten).get('Folder'), BLOG_DIR);
});

// Example Books gate, 2026-11-29: a hand-written surface.md named one page as its route.
// Detect leaves a kept surface.md alone, so it says so instead of rewriting it.
test('a kept surface.md whose routes name one page and no <slug> gets a warn routes line pointing to the scaffold recipes; a pattern route gets none', async (t) => {
  const repo = await cardsRepo(t);
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  const literal = '---\nstatus: confirmed\n---\n\n# content/blog\n\n## Folder\ncontent/blog\n\n## Routes\n/blog/open-epub-on-iphone/\n\n## After deploy\npublish submits /blog/sitemap.xml\n';
  await writeFile(path.join(ws, 'surface.md'), literal);

  const { result } = await detect(t, { repo, script: cardsScript(), home });

  assert.equal(await readFile(path.join(ws, 'surface.md'), 'utf8'), literal);
  assert.deepEqual(result.surface_routes_literal, ['/blog/open-epub-on-iphone/']);
  const warn = summaryLines(result).find((l) => l.startsWith('warn routes'));
  assert.ok(warn, summaryLines(result).join('\n'));
  assert.ok(warn.includes('/blog/open-epub-on-iphone/'), warn);
  assert.ok(warn.includes('<slug>'), warn);
  assert.ok(warn.includes('The workspace after the scaffold'), warn);
  assert.ok(warn.includes('references/surfaces/static-html.md') && warn.includes('references/surfaces/nextjs-app.md'), warn);

  // Control: the same kept surface.md with a pattern route warns nothing.
  const home2 = await tempDir(t, 'seo-detect-home-');
  const ws2 = path.join(home2, 'seo-machine', 'cards.example.com');
  await mkdir(ws2, { recursive: true });
  await writeFile(path.join(ws2, 'surface.md'), literal.replace('/blog/open-epub-on-iphone/', '/blog/<slug>/'));
  const pattern = await detect(t, { repo, script: cardsScript(), home: home2 });
  assert.equal(pattern.result.surface_routes_literal, undefined);
  assert.equal(summaryLines(pattern.result).some((l) => l.startsWith('warn routes')), false);
});

// Review round: detect's own surface.md with no routes found says
// «not detected — confirm in the interview» under Routes; that is no literal route.
test('a kept surface.md that detect wrote with no routes found gets no routes warning', async (t) => {
  const repo = await tempDir(t, 'seo-detect-arch-');
  await writeTree(repo, ARCH_FILES);
  const script = cardsScript({
    [CARDS_ARCH_PROBE]: { status: 200, body: page(CARDS_SHELL_TITLE) },
    [CARDS_ARCH_CONTROL]: { status: 200, body: page(CARDS_SHELL_TITLE) },
  });
  const first = await detect(t, { repo, script });
  const written = await readFile(path.join(first.ws, 'surface.md'), 'utf8');
  assert.ok(written.includes('not detected — confirm in the interview'), written);
  await writeFile(path.join(first.ws, 'surface.md'), written.replace(/^status: .*$/m, 'status: confirmed'));

  const again = await detect(t, { repo, script, home: first.home });
  assert.equal(again.result.surface_routes_literal, undefined);
  assert.equal(summaryLines(again.result).some((l) => l.startsWith('warn routes')), false);
});

// ─── sitemap breadth ───

test('at most 10 sitemap candidates are taken from robots.txt; the rest are recorded skipped_limit', async (t) => {
  const repo = await cardsRepo(t);
  const candidates = Array.from({ length: 12 }, (_, i) => `${CARDS}/sm-${i + 1}.xml`);
  const script = cardsScript({
    [`${CARDS}/robots.txt`]: { status: 200, content_type: 'text/plain', body: `User-agent: *\n${candidates.map((c) => `Sitemap: ${c}`).join('\n')}\n` },
  });
  candidates.forEach((c, i) => { script[c] = xml(urlset([`${CARDS}/p/${i + 1}`])); });
  const { result, ws, log } = await detect(t, { repo, script });
  const fetched = fetchedUrls(log);
  assert.deepEqual(candidates.filter((c) => fetched.includes(c)), candidates.slice(0, 10));
  const { sitemaps } = await inventoryOf(ws);
  assert.deepEqual(sitemaps.filter((s) => s.status === 'skipped_limit'), candidates.slice(10).map((url) => ({ url, status: 'skipped_limit' })));
  assert.equal(result.counts.urls, 10);
});

test('at most 60 sitemap fetches per run, each sitemap URL fetched once; the unfetched rest is recorded skipped_limit', async (t) => {
  const repo = await cardsRepo(t);
  const c1 = Array.from({ length: 40 }, (_, i) => `${CARDS}/c1-${i + 1}.xml`);
  const c2 = Array.from({ length: 39 }, (_, i) => `${CARDS}/c2-${i + 1}.xml`);
  const idx1 = `${CARDS}/idx-1.xml`;
  const idx2 = `${CARDS}/idx-2.xml`;
  const script = cardsScript({
    [`${CARDS}/robots.txt`]: { status: 200, content_type: 'text/plain', body: `User-agent: *\nSitemap: ${idx1}\nSitemap: ${idx2}\n` },
    [idx1]: xml(sitemapIndex(c1)),
    // idx-2 repeats c1-1 first: already fetched, so neither refetched nor recounted.
    [idx2]: xml(sitemapIndex([c1[0], ...c2])),
  });
  for (const child of [...c1, ...c2]) script[child] = xml(urlset([`${CARDS}/p/${path.basename(child, '.xml')}`]));
  const { result, ws, log } = await detect(t, { repo, script });

  const sitemapFetches = fetchedUrls(log).filter((u) => /\/(idx|c1|c2)-\d+\.xml$/.test(u));
  assert.equal(sitemapFetches.length, 60, 'exactly 60 sitemap fetches');
  assert.equal(new Set(sitemapFetches).size, 60, 'no sitemap fetched twice');
  assert.deepEqual(new Set(sitemapFetches), new Set([idx1, idx2, ...c1, ...c2.slice(0, 18)]));

  const { sitemaps } = await inventoryOf(ws);
  assert.equal(new Set(sitemaps.map((s) => s.url)).size, sitemaps.length, 'one inventory entry per sitemap url');
  assert.deepEqual(
    sitemaps.filter((s) => s.status === 'skipped_limit').map((s) => s.url).sort(),
    c2.slice(18).sort(),
  );
  assert.equal(result.counts.urls, 58);
});

// ─── unreadable files, scan bound ───

test('a Markdown file that cannot be read (chmod 000) or stat\'ed (in a 0444 dir) is skipped; the run continues; scan_truncated false', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: chmod does not block reads');
    return;
  }
  const repo = await cardsRepo(t, {
    [`${BLOG_DIR}/z.en.md`]: post('Zeta'),
    'docs/locked/p.md': post('Locked P'),
    'docs/locked/q.md': post('Locked Q'),
  });
  const unreadable = path.join(repo, ...BLOG_DIR.split('/'), 'z.en.md');
  const locked = path.join(repo, 'docs', 'locked');
  await chmod(unreadable, 0o000);
  await chmod(locked, 0o444);
  try {
    const { result, ws } = await detect(t, { repo, script: cardsScript() });
    assert.deepEqual(result.surfaces.map((s) => pick(s, ['dir', 'count'])), [{ dir: BLOG_DIR, count: 3 }]);
    assert.equal((await inventoryOf(ws)).scan_truncated, false);
  } finally {
    await chmod(locked, 0o755);
    await chmod(unreadable, 0o644);
  }
});

test('a normal repo scan records scan_truncated: false in inventory.json', async (t) => {
  // The 50,000-entry cap has no injection point in the spec; it is left to the implementation.
  const repo = await cardsRepo(t);
  const { ws } = await detect(t, { repo, script: cardsScript() });
  assert.equal((await inventoryOf(ws)).scan_truncated, false);
});

// ─── probe and locale edge cases ───

test('a refused probe keeps today\'s record (status refused) and fetches no control; positive control: a 200 probe does', async (t) => {
  const repo = await yachtsRepo(t);
  const refusedScript = yachtsScript();
  delete refusedScript[YACHTS_PROBE];
  const refused = await detect(t, { site: YACHTS, repo, script: refusedScript });
  assert.deepEqual(fetchedUrls(refused.log).filter((u) => u.includes('/insights/')), [YACHTS_PROBE]);
  const surface = surfaceIn(await inventoryOf(refused.ws), INSIGHTS_DIR);
  assert.deepEqual(pick(surface.probe, ['url', 'status', 'noindex']), { url: YACHTS_PROBE, status: 'refused', noindex: false });
  assert.deepEqual(surface.routes, []);

  const ok = await detect(t, { site: YACHTS, repo, script: yachtsScript() });
  assert.deepEqual(fetchedUrls(ok.log).filter((u) => u.includes('/insights/')), [YACHTS_PROBE, YACHTS_CONTROL]);
});

test('a 404 noindex,nofollow probe (Example Cards /decks/es-a2-cafe) writes nothing and fetches no control; positive control: a 200 probe does', async (t) => {
  const decks = {
    'docs/decks/es-a2-cafe.md': '---\ntitle: Café order (A2)\n---\n\nDeck.\n',
    'docs/decks/fr-b1-bistro.md': '---\ntitle: Bistro (B1)\n---\n\nDeck.\n',
  };
  const repo = await cardsRepo(t, decks);
  const probe = `${CARDS}/decks/es-a2-cafe`;
  const control = `${CARDS}/decks/${CHECK}`;
  const gone = await detect(t, {
    repo,
    script: cardsScript({ [probe]: { status: 404, body: page('Not found', '<meta name="robots" content="noindex, nofollow">') }, [control]: NOT_FOUND }),
  });
  assert.deepEqual(fetchedUrls(gone.log).filter((u) => u.includes('/decks/')), [probe]);
  const surface = surfaceIn(await inventoryOf(gone.ws), 'docs/decks');
  assert.deepEqual(pick(surface.probe, ['url', 'status', 'noindex']), { url: probe, status: 404, noindex: true });
  assert.deepEqual(surface.routes, []);
  assert.equal((await pagesOf(gone.ws)).some((p) => p.url.includes('/decks/')), false);

  const live = await detect(t, {
    repo,
    script: cardsScript({ [probe]: { status: 200, body: page('Café order (A2)') }, [control]: NOT_FOUND }),
  });
  assert.deepEqual(fetchedUrls(live.log).filter((u) => u.includes('/decks/')), [probe, control]);
});

test('a control the fetcher refuses counts as non-2xx: the 200 probe stands and the routes are adopted', async (t) => {
  const repo = await yachtsRepo(t);
  // A same-title control would make this a soft 404 if it were answered.
  const script = yachtsScript({ [YACHTS_PROBE]: { status: 200, body: page(YACHTS_SHELL_TITLE) } });
  delete script[YACHTS_CONTROL]; // the transport throws → the fetcher refuses (IO)
  const { ws, log } = await detect(t, { site: YACHTS, repo, script });
  assert.deepEqual(fetchedUrls(log).filter((u) => u.includes('/insights/')), [YACHTS_PROBE, YACHTS_CONTROL]);
  const surface = surfaceIn(await inventoryOf(ws), INSIGHTS_DIR);
  assert.deepEqual(pick(surface.probe, PROBE_KEYS), { url: YACHTS_PROBE, status: 200, noindex: false, soft404: false });
  assert.deepEqual([...surface.routes].sort(), ['/<locale>/insights/<slug>', '/insights/<slug>']);
  assert.equal((await pagesOf(ws)).filter((p) => p.url.includes('/insights/')).length, 2);
});

test('<html lang="en-US"> makes en-US and en items default-locale (unprefixed) matches; inventory defaultLocale stays en', async (t) => {
  const repo = await cardsRepo(t, {
    [`${BLOG_DIR}/a.en-US.md`]: post('Alpha US'),
    [`${BLOG_DIR}/b.en.md`]: post('Beta'),
  }, [`${BLOG_DIR}/a.en.md`, `${BLOG_DIR}/a.ru.md`]);
  const script = cardsScript({
    [`${CARDS}/`]: { status: 200, body: html('en-US') },
    [`${CARDS}/sitemap-blog.xml`]: xml(urlset([`${CARDS}/blog/a`, `${CARDS}/blog/b`])),
  });
  const { result, ws } = await detect(t, { repo, script });
  assert.deepEqual(pick(result.surfaces[0], ['dir', 'count', 'matched', 'routes']), { dir: BLOG_DIR, count: 2, matched: 2, routes: ['/blog/<slug>'] });
  assert.equal(result.defaultLocale, 'en');
  assert.equal((await inventoryOf(ws)).defaultLocale, 'en');
  assert.deepEqual(pick(rowFor(await pagesOf(ws), `${CARDS}/blog/a`), ['locale', 'title', 'in_sitemap']), { locale: 'en-US', title: 'Alpha US', in_sitemap: true });
});

// ─── soft 404 is reported, not thrown ───

test('a soft-404 top surface resolves and logs surface <dir> (0/<n> in sitemap, routes unconfirmed)', async (t) => {
  const repo = await tempDir(t, 'seo-detect-arch-');
  await writeTree(repo, ARCH_FILES);
  const script = cardsScript({
    [CARDS_ARCH_PROBE]: { status: 200, body: page(CARDS_SHELL_TITLE) },
    [CARDS_ARCH_CONTROL]: { status: 200, body: page(CARDS_SHELL_TITLE) },
  });
  const { result, ws } = await detect(t, { repo, script });
  assert.deepEqual(pick(result.surfaces[0], ['dir', 'matched', 'routes']), { dir: ARCH_DIR, matched: 0, routes: [] });
  assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
    `${LOG_PREFIX}urls 4 · pages 4 · collections 0 · surface ${ARCH_DIR} (0/2 in sitemap, routes unconfirmed)`,
  ]);
});

// ═══ Routes from frontmatter fields, several surfaces, honest stack lines ═══
// Example Cards's repo: packages/frontend with bun, deck pages at /decks/<target>/<level>/<topic>
// (no slug in the URL), a blog, a help folder only a route probe can place, and
// two internal-docs folders that are not page surfaces.

const FRONTEND = 'packages/frontend';
const DECKS_DIR = `${FRONTEND}/content/decks`;
const FRONTEND_BLOG_DIR = `${FRONTEND}/content/blog`;
const HELP_DIR = `${FRONTEND}/content/help`;
const RESEARCH_DIR = 'docs/research';
const IOS_ARCH_DIR = 'docs/ios-design/architecture';
const DECK_HASH = '0123456789abcdef'.repeat(4);

const deckFile = ({ locale, target, level, topic }) => [
  '---',
  `id: ${target}-${level}-${topic}`,
  'type: deck',
  'hub: everyday',
  `locale: ${locale}`,
  `title: Deck ${topic} (${level})`,
  'description: A deck',
  `target: ${target}`,
  `level: ${level}`,
  `topic: ${topic}`,
  'published: 2026-09-18',
  'revision: 1',
  `contentHash: ${DECK_HASH}`,
  '---',
  '',
  'Deck.',
  '',
].join('\n');

const NEWS_DIR = `${FRONTEND}/content/news`;
const NEWS_FILES = Object.fromEntries(['n1', 'n2', 'n3', 'n4'].map((n) => [`${NEWS_DIR}/${n}.en.md`, post(`News ${n}`)]));
const NEWS_URLS = ['n1', 'n2', 'n3', 'n4'].map((n) => `${CARDS}/news/${n}`);

const internalDoc = (title) => `---\ntitle: ${title}\n---\n\nInternal.\n`;

const FRONTEND_FILES = {
  'package.json': JSON.stringify({ name: 'cards', private: true, workspaces: ['packages/*'] }),
  'bun.lock': '',
  [`${FRONTEND}/package.json`]: JSON.stringify({
    name: '@cards/frontend',
    dependencies: { next: '15.0.0' },
    scripts: { build: 'next build', 'verify:raw-html': 'bun scripts/verify.ts', dev: 'next dev' },
  }, null, 2),
  [`${DECKS_DIR}/es-a2-cafe.en.md`]: deckFile({ locale: 'en', target: 'es', level: 'a2', topic: 'cafe' }),
  [`${DECKS_DIR}/es-a2-cafe.ru.md`]: deckFile({ locale: 'ru', target: 'es', level: 'a2', topic: 'cafe' }),
  [`${DECKS_DIR}/es-b1-work.en.md`]: deckFile({ locale: 'en', target: 'es', level: 'b1', topic: 'work' }),
  [`${DECKS_DIR}/es-b1-work.ru.md`]: deckFile({ locale: 'ru', target: 'es', level: 'b1', topic: 'work' }),
  [`${FRONTEND_BLOG_DIR}/a.en.md`]: post('Alpha'),
  [`${FRONTEND_BLOG_DIR}/a.ru.md`]: post('Альфа'),
  [`${FRONTEND_BLOG_DIR}/b.en.md`]: post('Beta'),
  [`${HELP_DIR}/contact.md`]: post('Contact'),
  [`${HELP_DIR}/faq.md`]: post('FAQ'),
  [`${RESEARCH_DIR}/competitors.md`]: internalDoc('Competitors'),
  [`${RESEARCH_DIR}/market-notes.md`]: internalDoc('Market notes'),
  [`${IOS_ARCH_DIR}/api-contract.md`]: internalDoc('API contract'),
  [`${IOS_ARCH_DIR}/data-model.md`]: internalDoc('Data model'),
};

const FRONTEND_DECK_URLS = [
  `${CARDS}/decks/es/a2/cafe`,
  `${CARDS}/ru/decks/es/a2/cafe`,
  `${CARDS}/decks/es/b1/work`,
  `${CARDS}/ru/decks/es/b1/work`,
];

async function frontendRepo(t, extra = {}, omit = []) {
  const repo = await tempDir(t, 'seo-detect-frontend-');
  const files = { ...FRONTEND_FILES, ...extra };
  for (const key of omit) delete files[key];
  await writeTree(repo, files);
  return repo;
}

// The sitemaps list the deck, blog, news and page URLs (the news folder exists only
// when a test adds NEWS_FILES). The help folder is placed by a probe (200, control
// 404); research answers 404; architecture is a soft 404.
function frontendScript(overrides = {}) {
  return cardsScript({
    [`${CARDS}/sitemap-index.xml`]: xml(sitemapIndex([
      `${CARDS}/sitemap-pages.xml`, `${CARDS}/sitemap-blog.xml`, `${CARDS}/sitemap-decks.xml`, `${CARDS}/sitemap-news.xml`,
    ])),
    [`${CARDS}/sitemap-pages.xml`]: xml(urlset([`${CARDS}/`, `${CARDS}/pricing`])),
    [`${CARDS}/sitemap-blog.xml`]: xml(urlset([`${CARDS}/blog/a`, `${CARDS}/ru/blog/a`, `${CARDS}/blog/b`])),
    [`${CARDS}/sitemap-decks.xml`]: xml(urlset(FRONTEND_DECK_URLS)),
    [`${CARDS}/sitemap-news.xml`]: xml(urlset(NEWS_URLS)),
    [`${CARDS}/help/contact`]: { status: 200, body: page('Contact us') },
    [`${CARDS}/help/${CHECK}`]: NOT_FOUND,
    [`${CARDS}/research/competitors`]: NOT_FOUND,
    [`${CARDS}/architecture/api-contract`]: { status: 200, body: page(CARDS_SHELL_TITLE) },
    [`${CARDS}/architecture/${CHECK}`]: { status: 200, body: page(CARDS_SHELL_TITLE) },
    ...overrides,
  });
}

// surface.md as [{ level, title, body }] in document order (frontmatter dropped).
function mdOutline(md) {
  const out = [];
  for (const line of md.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n')) {
    const m = line.match(/^(#{1,2}) (\S.*)$/);
    if (m) out.push({ level: m[1].length, title: m[2].trim(), lines: [] });
    else if (out.length) out.at(-1).lines.push(line);
  }
  return out.map(({ level, title, lines }) => ({ level, title, body: lines.join('\n').trim() }));
}

const SURFACE_PARTS = ['Folder', 'File name', 'Frontmatter', 'Routes'];
const SHARED_PARTS = ['Build and verify', 'After deploy', 'Not page surfaces'];

// The `# <dir>` blocks: dir plus its four sections.
function surfaceBlocks(outline) {
  const blocks = [];
  for (const entry of outline) {
    if (entry.level === 1) blocks.push({ dir: entry.title, parts: {} });
    else if (SURFACE_PARTS.includes(entry.title) && blocks.length) blocks.at(-1).parts[entry.title] = entry.body;
  }
  return blocks;
}

// The bodies of every `## <title>` section: one entry per occurrence.
const sectionBodies = (outline, title) => outline.filter((e) => e.level === 2 && e.title === title).map((e) => e.body);
const lines = (body) => body.split('\n').map((l) => l.trim()).filter(Boolean);
const surfaceMd = async (ws) => readFile(path.join(ws, 'surface.md'), 'utf8');
const buildLines = async (ws) => {
  const found = sectionBodies(mdOutline(await surfaceMd(ws)), 'Build and verify');
  assert.equal(found.length, 1, 'Build and verify appears once');
  return lines(found[0]).sort();
};
const afterDeploy = async (ws) => {
  const found = sectionBodies(mdOutline(await surfaceMd(ws)), 'After deploy');
  assert.equal(found.length, 1, 'After deploy appears once');
  return found[0];
};

// ─── AC-2 end to end: deck pages found by their frontmatter ───

test('AC-2: the deck surface is matched against the sitemap by target, level and topic — rows, routes and no probe', async (t) => {
  const repo = await frontendRepo(t);
  const { ws, log, result } = await detect(t, { repo, script: frontendScript() });

  const inventory = await inventoryOf(ws);
  const decks = surfaceIn(inventory, DECKS_DIR);
  assert.deepEqual(pick(decks, ['count', 'matched']), { count: 4, matched: 4 });
  assert.deepEqual([...decks.routes].sort(), ['/<locale>/decks/<target>/<level>/<topic>', '/decks/<target>/<level>/<topic>']);
  assert.equal('probe' in decks, false, 'a matched surface is not probed');

  const pages = await pagesOf(ws);
  const deckRow = (url, locale, stem, title) => ({
    url, locale, title, source: 'existing', surface: true, file: `${DECKS_DIR}/${stem}.${locale}.md`, in_sitemap: true,
  });
  assert.deepEqual(rowFor(pages, `${CARDS}/decks/es/a2/cafe`), deckRow(`${CARDS}/decks/es/a2/cafe`, 'en', 'es-a2-cafe', 'Deck cafe (a2)'));
  assert.deepEqual(rowFor(pages, `${CARDS}/ru/decks/es/a2/cafe`), deckRow(`${CARDS}/ru/decks/es/a2/cafe`, 'ru', 'es-a2-cafe', 'Deck cafe (a2)'));
  assert.deepEqual(rowFor(pages, `${CARDS}/decks/es/b1/work`), deckRow(`${CARDS}/decks/es/b1/work`, 'en', 'es-b1-work', 'Deck work (b1)'));
  assert.deepEqual(rowFor(pages, `${CARDS}/ru/decks/es/b1/work`), deckRow(`${CARDS}/ru/decks/es/b1/work`, 'ru', 'es-b1-work', 'Deck work (b1)'));

  assert.deepEqual(fetchedUrls(log).filter((u) => u.includes('/decks/')), [], 'no deck URL was probed');
  assert.deepEqual(pick(result.surfaces.find((s) => s.dir === DECKS_DIR), ['count', 'matched']), { count: 4, matched: 4 });

  // The deck block of surface.md names the field routes.
  const [first] = surfaceBlocks(mdOutline(await surfaceMd(ws)));
  assert.equal(first.dir, DECKS_DIR);
  assert.deepEqual(lines(first.parts.Routes).sort(), ['/<locale>/decks/<target>/<level>/<topic>', '/decks/<target>/<level>/<topic>']);
  assert.equal(
    first.parts.Frontmatter,
    'contentHash, description, hub, id, level, locale, published, revision, target, title, topic, type',
  );
});

// ─── AC-8: one block per routed surface ───

test('AC-8: surface.md holds one block per surface with routes, headed by its dir, in inventory order, then Build and verify and After deploy once, then Not page surfaces', async (t) => {
  // news (4 files) outranks the blog (3) in inventory.json although `blog` sorts
  // first by name; help is placed by the probe; research and architecture are not pages.
  const decks = Object.keys(FRONTEND_FILES).filter((file) => file.startsWith(`${DECKS_DIR}/`));
  const repo = await frontendRepo(t, NEWS_FILES, decks);
  const { ws } = await detect(t, { repo, script: frontendScript() });
  const inventory = await inventoryOf(ws);

  const routed = inventory.surfaces.filter((s) => s.routes.length > 0).map((s) => s.dir);
  assert.deepEqual(routed, [NEWS_DIR, FRONTEND_BLOG_DIR, HELP_DIR]);
  assert.deepEqual(surfaceIn(inventory, HELP_DIR).routes, ['/help/<slug>']);
  assert.deepEqual(surfaceIn(inventory, RESEARCH_DIR).routes, []);
  assert.deepEqual(surfaceIn(inventory, IOS_ARCH_DIR).routes, []);

  const md = await surfaceMd(ws);
  assert.equal(md.startsWith('---\nstatus: inferred\n---\n'), true);
  const block = (dir) => [`# ${dir}`, ...SURFACE_PARTS.map((name) => `## ${name}`)];
  assert.deepEqual(headings(md), [
    ...block(NEWS_DIR), ...block(FRONTEND_BLOG_DIR), ...block(HELP_DIR),
    '## Build and verify', '## After deploy', '## Not page surfaces',
  ]);

  const outline = mdOutline(md);
  const blocks = surfaceBlocks(outline);
  const sortedLines = (body) => lines(body).sort();
  assert.deepEqual(blocks.map((b) => b.dir), routed);
  assert.deepEqual(blocks.map((b) => ({ ...b.parts, Routes: sortedLines(b.parts.Routes) })), [
    { Folder: NEWS_DIR, 'File name': '<slug>.<locale>.md', Frontmatter: 'date, description, title', Routes: ['/news/<slug>'] },
    {
      Folder: FRONTEND_BLOG_DIR,
      'File name': '<slug>.<locale>.md',
      Frontmatter: 'date, description, title',
      Routes: ['/<locale>/blog/<slug>', '/blog/<slug>'],
    },
    { Folder: HELP_DIR, 'File name': '<slug>.md', Frontmatter: 'date, description, title', Routes: ['/help/<slug>'] },
  ]);

  const notPages = sectionBodies(outline, 'Not page surfaces');
  assert.equal(notPages.length, 1);
  assert.deepEqual(lines(notPages[0]).sort(), [`${IOS_ARCH_DIR} — soft 404`, `${RESEARCH_DIR} — no route found`]);
});

test('AC-8: with no routed surface the file holds one block, for the first surface, reading not detected', async (t) => {
  // The blog (3 files) and an architecture folder (2 files), and nothing answers.
  const repo = await cardsRepo(t, ARCH_FILES);
  const script = cardsScript({
    [`${CARDS}/robots.txt`]: NOT_FOUND,
    [`${CARDS}/sitemap.xml`]: NOT_FOUND,
    [`${CARDS}/blog/a`]: NOT_FOUND,
    [`${CARDS}/blog/b`]: NOT_FOUND,
    [CARDS_ARCH_PROBE]: NOT_FOUND,
  });
  const { ws } = await detect(t, { repo, script });
  const inventory = await inventoryOf(ws);
  assert.deepEqual(inventory.surfaces.map((s) => [s.dir, s.routes]), [[BLOG_DIR, []], [ARCH_DIR, []]]);

  const outline = mdOutline(await surfaceMd(ws));
  const blocks = surfaceBlocks(outline);
  assert.deepEqual(blocks.map((b) => b.dir), [BLOG_DIR]);
  assert.equal(blocks[0].parts.Routes, 'not detected — confirm in the interview');
  assert.equal(blocks[0].parts.Folder, BLOG_DIR);
  assert.equal(sectionBodies(outline, 'Build and verify').length, 1);
  assert.equal(sectionBodies(outline, 'After deploy').length, 1);
});

// ─── AC-9: build lines name the folder and the package manager ───

test('AC-9: every script line is `cd <package dir> && <manager> run <script>`; bun, pnpm and yarn come from the lockfile in the package dir or the repo root, the package dir\'s own lockfile first', async (t) => {
  const PKG = 'packages/web';
  const cases = [
    { label: 'no lockfile', files: {}, manager: 'npm' },
    { label: 'bun.lock at the root', files: { 'bun.lock': '' }, manager: 'bun' },
    { label: 'bun.lockb at the root', files: { 'bun.lockb': '' }, manager: 'bun' },
    { label: 'bun.lock in the package dir', files: { [`${PKG}/bun.lock`]: '' }, manager: 'bun' },
    { label: 'bun.lockb in the package dir', files: { [`${PKG}/bun.lockb`]: '' }, manager: 'bun' },
    { label: 'pnpm-lock.yaml at the root', files: { 'pnpm-lock.yaml': '' }, manager: 'pnpm' },
    { label: 'pnpm-lock.yaml in the package dir', files: { [`${PKG}/pnpm-lock.yaml`]: '' }, manager: 'pnpm' },
    { label: 'yarn.lock at the root', files: { 'yarn.lock': '' }, manager: 'yarn' },
    { label: 'yarn.lock in the package dir', files: { [`${PKG}/yarn.lock`]: '' }, manager: 'yarn' },
    { label: 'the package dir\'s pnpm beats the root\'s bun', files: { 'bun.lock': '', [`${PKG}/pnpm-lock.yaml`]: '' }, manager: 'pnpm' },
    { label: 'the package dir\'s yarn beats the root\'s pnpm', files: { 'pnpm-lock.yaml': '', [`${PKG}/yarn.lock`]: '' }, manager: 'yarn' },
    { label: 'the package dir\'s bun beats the root\'s yarn', files: { 'yarn.lock': '', [`${PKG}/bun.lockb`]: '' }, manager: 'bun' },
  ];
  for (const c of cases) {
    const repo = await cardsRepo(t, c.files);
    const { ws } = await detect(t, { repo, script: cardsScript() });
    assert.deepEqual(
      await buildLines(ws),
      [`cd ${PKG} && ${c.manager} run build`, `cd ${PKG} && ${c.manager} run verify:raw-html`],
      c.label,
    );
  }
});

test('AC-9: the Example Cards frontend (packages/frontend, bun.lock at the root) reads `cd packages/frontend && bun run build`', async (t) => {
  const repo = await frontendRepo(t);
  const { ws } = await detect(t, { repo, script: frontendScript() });
  assert.equal((await inventoryOf(ws)).stack.package_dir, FRONTEND);
  assert.deepEqual(await buildLines(ws), [
    'cd packages/frontend && bun run build',
    'cd packages/frontend && bun run verify:raw-html',
  ]);
});

test('AC-9: a package dir at the repo root drops the `cd … && ` prefix', async (t) => {
  const files = {
    'package.json': JSON.stringify({
      name: 'site',
      dependencies: { astro: '5.0.0' },
      scripts: { build: 'astro build', 'check:links': 'node check.mjs', dev: 'astro dev' },
    }),
    'content/blog/a.en.md': post('Alpha'),
    'content/blog/a.ru.md': post('Альфа'),
    'content/blog/b.en.md': post('Beta'),
  };
  for (const [label, extra, manager] of [
    ['no lockfile', {}, 'npm'],
    ['bun.lock', { 'bun.lock': '' }, 'bun'],
    ['pnpm-lock.yaml', { 'pnpm-lock.yaml': '' }, 'pnpm'],
  ]) {
    const repo = await tempDir(t, 'seo-detect-root-');
    await writeTree(repo, { ...files, ...extra });
    const { ws } = await detect(t, { repo, script: cardsScript() });
    assert.equal((await inventoryOf(ws)).stack.package_dir, '.', label);
    assert.deepEqual(await buildLines(ws), [`${manager} run build`, `${manager} run check:links`], label);
  }
});

// ─── AC-10: the After deploy line says what the repo holds ───

test('AC-10: a file whose name contains indexnow (any case) is named by its path in the repo; the product is not said to ping, and stack.indexnow stays a boolean', async (t) => {
  const repo = await cardsRepo(t);
  const first = await detect(t, { repo, script: cardsScript() });
  assert.equal(
    await afterDeploy(first.ws),
    'IndexNow: the repo has packages/web/src/blog/indexnow.ts, so publish leaves pinging to the product',
  );
  assert.equal((await surfaceMd(first.ws)).includes('already pings'), false);
  assert.equal((await inventoryOf(first.ws)).stack.indexnow, true);

  // Any case, anywhere in the name, any depth under the package.
  const mixed = await cardsRepo(t, { 'packages/web/scripts/Submit-IndexNow.mjs': 'export {};\n' }, ['packages/web/src/blog/indexnow.ts']);
  const second = await detect(t, { repo: mixed, script: cardsScript() });
  assert.equal(
    await afterDeploy(second.ws),
    'IndexNow: the repo has packages/web/scripts/Submit-IndexNow.mjs, so publish leaves pinging to the product',
  );

  // None, or only vendored and build folders: not detected.
  const bare = await cardsRepo(
    t,
    { 'packages/web/node_modules/indexnow-client/index.js': 'module.exports = {};\n', 'packages/web/dist/indexnow.js': 'export {};\n' },
    ['packages/web/src/blog/indexnow.ts'],
  );
  const third = await detect(t, { repo: bare, script: cardsScript() });
  assert.equal(await afterDeploy(third.ws), 'IndexNow: not detected');
  assert.equal((await surfaceMd(third.ws)).includes('already pings'), false);
  assert.equal((await inventoryOf(third.ws)).stack.indexnow, false);
});

test('AC-10: with several indexnow files the first path in sorted order is named', async (t) => {
  // Plain code-unit order of the whole relative paths: `Zeta` before `alpha`
  // (upper case first), and `a-x/…` before `a/…` ('-' sorts before '/').
  const cases = [
    {
      files: { 'packages/web/src/alpha/indexnow.ts': 'export {};\n', 'packages/web/src/Zeta/indexnow.ts': 'export {};\n' },
      first: 'packages/web/src/Zeta/indexnow.ts',
    },
    {
      files: { 'packages/web/src/a/indexnow.ts': 'export {};\n', 'packages/web/src/a-x/indexnow.ts': 'export {};\n' },
      first: 'packages/web/src/a-x/indexnow.ts',
    },
  ];
  for (const { files, first } of cases) {
    const repo = await cardsRepo(t, files, ['packages/web/src/blog/indexnow.ts']);
    const { ws } = await detect(t, { repo, script: cardsScript() });
    assert.equal(await afterDeploy(ws), `IndexNow: the repo has ${first}, so publish leaves pinging to the product`, first);
  }
});

test('AC-10: a package at the repo root names the file by its path from the repo root', async (t) => {
  const repo = await tempDir(t, 'seo-detect-root-');
  await writeTree(repo, {
    'package.json': JSON.stringify({ name: 'site', scripts: { build: 'astro build' } }),
    'src/lib/indexnow.ts': 'export {};\n',
    'content/blog/a.en.md': post('Alpha'),
    'content/blog/a.ru.md': post('Альфа'),
    'content/blog/b.en.md': post('Beta'),
  });
  const { ws } = await detect(t, { repo, script: cardsScript() });
  assert.equal(
    await afterDeploy(ws),
    'IndexNow: the repo has src/lib/indexnow.ts, so publish leaves pinging to the product',
  );
});

// ─── EC-3: a surface with no fields goes to the probe as before ───

test('EC-3: deck files without frontmatter fields stay unmatched and are probed as before; with the fields they are matched from the sitemap and not probed', async (t) => {
  const sitemapUrls = [`${CARDS}/decks/es/a2/cafe`, `${CARDS}/decks/fr/b1/bistro`];
  const probe = `${CARDS}/decks/es-a2-cafe`;
  const control = `${CARDS}/decks/${CHECK}`;
  const script = cardsScript({
    [`${CARDS}/sitemap-pages.xml`]: xml(urlset([...CARDS_PAGES_URLS, ...sitemapUrls])),
    [probe]: { status: 404, body: page('Not found', '<meta name="robots" content="noindex, nofollow">') },
    [control]: NOT_FOUND,
  });

  const bare = await cardsRepo(t, {
    'docs/decks/es-a2-cafe.md': '---\ntitle: Cafe order (A2)\n---\n\nDeck.\n',
    'docs/decks/fr-b1-bistro.md': '---\ntitle: Bistro (B1)\n---\n\nDeck.\n',
  });
  const first = await detect(t, { repo: bare, script });
  assert.deepEqual(fetchedUrls(first.log).filter((u) => u.includes('/decks/')), [probe]);
  const unmatched = surfaceIn(await inventoryOf(first.ws), 'docs/decks');
  assert.deepEqual(pick(unmatched, ['matched', 'routes']), { matched: 0, routes: [] });
  assert.deepEqual(pick(unmatched.probe, ['url', 'status', 'noindex']), { url: probe, status: 404, noindex: true });

  const withFields = await cardsRepo(t, {
    'docs/decks/es-a2-cafe.md': '---\ntitle: Cafe order (A2)\ntarget: es\nlevel: a2\ntopic: cafe\n---\n\nDeck.\n',
    'docs/decks/fr-b1-bistro.md': '---\ntitle: Bistro (B1)\ntarget: fr\nlevel: b1\ntopic: bistro\n---\n\nDeck.\n',
  });
  const second = await detect(t, { repo: withFields, script });
  assert.deepEqual(fetchedUrls(second.log).filter((u) => u.includes('/decks/')), [], 'matched, so not probed');
  const matched = surfaceIn(await inventoryOf(second.ws), 'docs/decks');
  assert.deepEqual(pick(matched, ['matched']), { matched: 2 });
  assert.deepEqual([...matched.routes], ['/decks/<target>/<level>/<topic>']);
});

// ═══ Round 2: stack from a routed surface, a route claimed twice, lockfiles, quoting ═══
// Example Cards's repo also holds internal docs (docs/research, 6 files) that are the
// largest surface and have no page on the site; the stack must not come from them.

const RESEARCH_NAMES = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
const RESEARCH_DOCS = Object.fromEntries(RESEARCH_NAMES.map((n) => [`${RESEARCH_DIR}/${n}.md`, internalDoc(`Research ${n}`)]));
// The unrouted research folder is placed by one probe, and nothing answers it.
const researchProbes = () => Object.fromEntries(RESEARCH_NAMES.map((n) => [`${CARDS}/research/${n}`, NOT_FOUND]));

const NEWS2_DIR = 'packages/site2/content/news';
const SITE2_FILES = {
  'packages/site2/package.json': JSON.stringify({ name: '@cards/site2', scripts: { build: 'site2 build', 'check:site2': 'node check.mjs' } }),
  [`${NEWS2_DIR}/n1.en.md`]: post('News one'),
  [`${NEWS2_DIR}/n2.en.md`]: post('News two'),
};

// ─── AC-20: the stack comes from the first routed surface ───

test('AC-20: the stack and the build lines come from the first routed surface — a larger surface without routes, and a later routed one, do not set them', async (t) => {
  // docs/research (6 files) is the largest surface and has no page; the blog (3 files) is routed.
  const repo = await cardsRepo(t, RESEARCH_DOCS);
  const { ws } = await detect(t, { repo, script: cardsScript(researchProbes()) });
  const inventory = await inventoryOf(ws);
  assert.deepEqual(inventory.surfaces.map((s) => [s.dir, s.routes.length > 0]), [[RESEARCH_DIR, false], [BLOG_DIR, true]]);
  assert.equal(inventory.stack.package_dir, 'packages/web');
  assert.deepEqual(scriptNames(inventory.stack.scripts), ['build', 'verify:raw-html']);
  assert.deepEqual(await buildLines(ws), ['cd packages/web && npm run build', 'cd packages/web && npm run verify:raw-html']);

  // A third surface, routed and in another package, comes after the blog in inventory order: the blog's package still sets the stack.
  const two = await cardsRepo(t, { ...RESEARCH_DOCS, ...SITE2_FILES });
  const script = cardsScript({
    ...researchProbes(),
    [`${CARDS}/sitemap-pages.xml`]: xml(urlset([...CARDS_PAGES_URLS, `${CARDS}/news/n1`, `${CARDS}/news/n2`])),
  });
  const second = await detect(t, { repo: two, script });
  const secondInventory = await inventoryOf(second.ws);
  assert.deepEqual(secondInventory.surfaces.map((s) => [s.dir, s.routes.length > 0]), [[RESEARCH_DIR, false], [BLOG_DIR, true], [NEWS2_DIR, true]]);
  assert.equal(secondInventory.stack.package_dir, 'packages/web');
  assert.deepEqual(await buildLines(second.ws), ['cd packages/web && npm run build', 'cd packages/web && npm run verify:raw-html']);

  // Only when no surface has routes does the stack come from the first surface (here docs/research, under the root package).
  const none = await cardsRepo(t, RESEARCH_DOCS);
  const unrouted = cardsScript({
    ...researchProbes(),
    [`${CARDS}/robots.txt`]: NOT_FOUND,
    [`${CARDS}/sitemap.xml`]: NOT_FOUND,
    [`${CARDS}/blog/a`]: NOT_FOUND,
    [`${CARDS}/blog/b`]: NOT_FOUND,
  });
  const third = await detect(t, { repo: none, script: unrouted });
  const thirdInventory = await inventoryOf(third.ws);
  assert.deepEqual(thirdInventory.surfaces.map((s) => [s.dir, s.routes]), [[RESEARCH_DIR, []], [BLOG_DIR, []]]);
  assert.equal(thirdInventory.stack.package_dir, '.');
  assert.deepEqual(await buildLines(third.ws), ['npm run check:all']);
});

// ─── AC-21: a route claimed twice stays on one surface ───

const docFiles = (dir, names) => Object.fromEntries(names.map((n) => [`${dir}/${n}.md`, internalDoc(`Doc ${n}`)]));
// A repo of plain folders, no package; every listed slug is a /blog/<slug> page in the sitemap.
async function claimRun(t, surfaces, slugs) {
  const repo = await tempDir(t, 'seo-detect-claim-');
  await writeTree(repo, Object.assign({}, ...Object.entries(surfaces).map(([dir, names]) => docFiles(dir, names))));
  const script = cardsScript({
    [`${CARDS}/sitemap-pages.xml`]: xml(urlset(slugs.map((s) => `${CARDS}/blog/${s}`))),
    [`${CARDS}/sitemap-blog.xml`]: xml(urlset([])),
  });
  const { ws } = await detect(t, { repo, script });
  const inventory = await inventoryOf(ws);
  const outline = mdOutline(await surfaceMd(ws));
  return {
    routes: Object.fromEntries(inventory.surfaces.map((s) => [s.dir, [...s.routes].sort()])),
    blocks: surfaceBlocks(outline).map((b) => b.dir),
    notPages: sectionBodies(outline, 'Not page surfaces').flatMap(lines).sort(),
  };
}

test('AC-21: docs/research matched to /blog/a loses the route to the blog, which has more matched items — it is listed under Not page surfaces and holds no routes', async (t) => {
  const repo = await cardsRepo(t, { [`${RESEARCH_DIR}/a.md`]: internalDoc('A'), [`${RESEARCH_DIR}/notes.md`]: internalDoc('Notes') });
  const { ws, result } = await detect(t, { repo, script: cardsScript() });
  const inventory = await inventoryOf(ws);

  assert.deepEqual(surfaceIn(inventory, RESEARCH_DIR).routes, []);
  assert.deepEqual([...surfaceIn(inventory, BLOG_DIR).routes].sort(), ['/<locale>/blog/<slug>', '/blog/<slug>']);
  assert.deepEqual(result.surfaces.find((s) => s.dir === RESEARCH_DIR).routes, []);

  const outline = mdOutline(await surfaceMd(ws));
  assert.deepEqual(surfaceBlocks(outline).map((b) => b.dir), [BLOG_DIR]);
  const notPages = sectionBodies(outline, 'Not page surfaces');
  assert.equal(notPages.length, 1);
  assert.deepEqual(lines(notPages[0]), [`${RESEARCH_DIR} — no route found`]);
});

test('AC-21: the route stays on the surface with more matched items (not the larger one), then the larger count, then the dir in plain string order', async (t) => {
  // More matched items beat a larger surface: alpha matches 2 of 3, beta matches 1 of 5.
  const matched = await claimRun(t, { 'docs/alpha': ['a', 'b', 'x1'], 'docs/beta': ['c', 'x2', 'x3', 'x4', 'x5'] }, ['a', 'b', 'c']);
  assert.deepEqual(matched.routes, { 'docs/alpha': ['/blog/<slug>'], 'docs/beta': [] });
  assert.deepEqual(matched.blocks, ['docs/alpha']);
  assert.deepEqual(matched.notPages, ['docs/beta — no route found']);

  // Equal matched items (2 each): the larger surface keeps it, beta (5 files) over alpha (3 files).
  const count = await claimRun(t, { 'docs/alpha': ['a', 'b', 'x1'], 'docs/beta': ['c', 'd', 'x2', 'x3', 'x4'] }, ['a', 'b', 'c', 'd']);
  assert.deepEqual(count.routes, { 'docs/alpha': [], 'docs/beta': ['/blog/<slug>'] });
  assert.deepEqual(count.blocks, ['docs/beta']);
  assert.deepEqual(count.notPages, ['docs/alpha — no route found']);

  // Equal matched items and equal counts: plain string order of the whole dir. `a-x/pages` sorts
  // before `a/pages` ('-' before '/'), though the scan finds `a/` first.
  const dir = await claimRun(t, { 'a/pages': ['p', 'q', 'x1'], 'a-x/pages': ['r', 's', 'x2'] }, ['p', 'q', 'r', 's']);
  assert.deepEqual(dir.routes, { 'a/pages': [], 'a-x/pages': ['/blog/<slug>'] });
  assert.deepEqual(dir.blocks, ['a-x/pages']);
  assert.deepEqual(dir.notPages, ['a/pages — no route found']);

  // Plain code-unit order puts an upper-case name first: `docs/Zeta` before `docs/alpha`.
  const upper = await claimRun(t, { 'docs/Zeta': ['p', 'q', 'x1'], 'docs/alpha': ['r', 's', 'x2'] }, ['p', 'q', 'r', 's']);
  assert.deepEqual(upper.routes, { 'docs/Zeta': ['/blog/<slug>'], 'docs/alpha': [] });
  assert.deepEqual(upper.blocks, ['docs/Zeta']);
  assert.deepEqual(upper.notPages, ['docs/alpha — no route found']);
});

test('AC-21: a surface that loses one of its routes keeps the others and keeps its block', async (t) => {
  // docs/research matches 3 files (/blog/a, /blog/c, /blog/d), the blog 2 (/blog/a, /ru/blog/a):
  // research keeps /blog/<slug>; the blog is left with /<locale>/blog/<slug>.
  const repo = await cardsRepo(t, docFiles(RESEARCH_DIR, ['a', 'c', 'd', 'x']));
  const script = cardsScript({
    [`${CARDS}/sitemap-pages.xml`]: xml(urlset([...CARDS_PAGES_URLS, `${CARDS}/blog/c`, `${CARDS}/blog/d`])),
  });
  const { ws } = await detect(t, { repo, script });
  const inventory = await inventoryOf(ws);
  assert.deepEqual(inventory.surfaces.map((s) => s.dir), [RESEARCH_DIR, BLOG_DIR]);
  assert.deepEqual(surfaceIn(inventory, RESEARCH_DIR).routes, ['/blog/<slug>']);
  assert.deepEqual(surfaceIn(inventory, BLOG_DIR).routes, ['/<locale>/blog/<slug>']);

  const outline = mdOutline(await surfaceMd(ws));
  const blocks = surfaceBlocks(outline);
  assert.deepEqual(blocks.map((b) => [b.dir, lines(b.parts.Routes)]), [
    [RESEARCH_DIR, ['/blog/<slug>']],
    [BLOG_DIR, ['/<locale>/blog/<slug>']],
  ]);
  assert.equal(sectionBodies(outline, 'Not page surfaces').length, 0);
});

// ─── AC-22: package-lock.json and npm-shrinkwrap.json are npm lockfiles ───

test('AC-22: package-lock.json and npm-shrinkwrap.json count as npm lockfiles in the same search — the package dir\'s own lockfile still wins over the root\'s', async (t) => {
  const cases = [
    { label: 'package-lock.json in the package dir, bun.lock at the root', files: { [`${FRONTEND}/package-lock.json`]: '{}' }, omit: [], manager: 'npm' },
    { label: 'npm-shrinkwrap.json in the package dir, bun.lock at the root', files: { [`${FRONTEND}/npm-shrinkwrap.json`]: '{}' }, omit: [], manager: 'npm' },
    {
      label: 'package-lock.json in the package dir, pnpm-lock.yaml at the root',
      files: { 'pnpm-lock.yaml': '', [`${FRONTEND}/package-lock.json`]: '{}' },
      omit: ['bun.lock'],
      manager: 'npm',
    },
    {
      label: 'yarn.lock in the package dir, package-lock.json at the root',
      files: { 'package-lock.json': '{}', [`${FRONTEND}/yarn.lock`]: '' },
      omit: ['bun.lock'],
      manager: 'yarn',
    },
    {
      label: 'bun.lockb in the package dir, npm-shrinkwrap.json at the root',
      files: { 'npm-shrinkwrap.json': '{}', [`${FRONTEND}/bun.lockb`]: '' },
      omit: ['bun.lock'],
      manager: 'bun',
    },
    { label: 'package-lock.json at the root alone', files: { 'package-lock.json': '{}' }, omit: ['bun.lock'], manager: 'npm' },
  ];
  for (const { label, files, omit, manager } of cases) {
    const repo = await frontendRepo(t, files, omit);
    const { ws } = await detect(t, { repo, script: frontendScript() });
    assert.equal((await inventoryOf(ws)).stack.package_dir, FRONTEND, label);
    assert.deepEqual(
      await buildLines(ws),
      [`cd ${FRONTEND} && ${manager} run build`, `cd ${FRONTEND} && ${manager} run verify:raw-html`],
      label,
    );
  }
});

// ─── AC-23: an odd package dir is quoted in the cd ───

test('AC-23: a package dir that does not match ^[\\w./-]+$ is single-quoted in the cd; stack.package_dir keeps the plain path', async (t) => {
  const cases = [
    ['my app', "cd 'my app' && npm run build"],
    ['packages/my app', "cd 'packages/my app' && npm run build"],
    ['app$HOME', "cd 'app$HOME' && npm run build"],
    ['web;app', "cd 'web;app' && npm run build"],
    // Control: letters, digits, `_`, `.`, `-` and `/` stay as they are.
    ['packages/my_app.v2-x', 'cd packages/my_app.v2-x && npm run build'],
  ];
  for (const [dir, expected] of cases) {
    const repo = await tempDir(t, 'seo-detect-quote-');
    await writeTree(repo, {
      [`${dir}/package.json`]: JSON.stringify({ name: 'site', dependencies: { next: '15.0.0' }, scripts: { build: 'next build', dev: 'next dev' } }),
      [`${dir}/content/blog/a.en.md`]: post('Alpha'),
      [`${dir}/content/blog/a.ru.md`]: post('Альфа'),
      [`${dir}/content/blog/b.en.md`]: post('Beta'),
    });
    const { ws } = await detect(t, { repo, script: cardsScript() });
    assert.equal((await inventoryOf(ws)).stack.package_dir, dir);
    assert.deepEqual(await buildLines(ws), [expected], dir);
  }
});

// ─── The trap ───

test('no test reached the real fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});

// ─── a checkout behind its remote ───
// Detect reads the working tree. On Example Books a checkout behind origin gave the
// wrong served_dirs, so detect says how far behind the remote default branch it is.

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
};
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete GIT_ENV[key];

const gitIn = (cwd, ...args) => new Promise((resolve, reject) => {
  execFile('git', ['-C', cwd, ...args], { env: GIT_ENV }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
});

// A clone at `repo` of a bare origin whose default branch then gains `ahead`
// commits from someone else; the clone fetches them but does not merge.
async function behindRepo(t, { branch = 'main', ahead = 2, fetch = true } = {}) {
  const root = await tempDir(t, 'seo-detect-git-');
  const origin = path.join(root, 'origin.git');
  const other = path.join(root, 'other');
  const repo = path.join(root, 'repo');
  await gitIn(root, 'init', '-q', '--bare', '-b', branch, origin);
  await gitIn(root, 'init', '-q', '-b', branch, other);
  await writeTree(other, { 'content/blog/a.en.md': post('Alpha'), 'content/blog/b.en.md': post('Beta') });
  await gitIn(other, 'add', '-A');
  await gitIn(other, 'commit', '-q', '-m', 'initial');
  await gitIn(other, 'remote', 'add', 'origin', origin);
  await gitIn(other, 'push', '-q', 'origin', branch);
  await gitIn(root, 'clone', '-q', origin, repo);
  for (let i = 0; i < ahead; i++) {
    await writeTree(other, { [`landing/page-${i}.html`]: '<!doctype html>\n' });
    await gitIn(other, 'add', '-A');
    await gitIn(other, 'commit', '-q', '-m', `ahead ${i}`);
  }
  if (ahead) await gitIn(other, 'push', '-q', 'origin', branch);
  if (fetch) await gitIn(repo, 'fetch', '-q', 'origin');
  return repo;
}

test('a checkout behind origin/<default> is reported: result.checkout, the log line and a warn line in the summary that says to update the checkout', async (t) => {
  const repo = await behindRepo(t);
  const { result, ws } = await detect(t, { repo, script: cardsScript() });
  assert.deepEqual(result.checkout, { ref: 'origin/main', behind: 2 });
  const [line] = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
  assert.ok(line.endsWith(' · behind origin/main 2'), line);
  const warn = summaryLines(result).find((l) => l.startsWith('warn '));
  assert.ok(warn, summaryLines(result).join('\n'));
  assert.match(warn, /2 commits behind origin\/main/);
  assert.match(warn, /git -C .* fetch origin/);
});

test('an up-to-date checkout, or a repo that is not a git checkout, gives no warning and the same log line as before', async (t) => {
  const fresh = await behindRepo(t, { ahead: 0 });
  const up = await detect(t, { repo: fresh, script: cardsScript() });
  assert.deepEqual(up.result.checkout, { ref: 'origin/main', behind: 0 });
  // The fixture's origin is a local bare repo, so the one warn line is the GitHub one.
  assert.deepEqual(summaryLines(up.result).filter((l) => l.startsWith('warn ')).map((l) => l.split(' — ')[0]), ['warn github']);
  const [line] = logEntries(await readFile(path.join(up.ws, 'log.md'), 'utf8'));
  assert.equal(line.includes('behind'), false, line);

  const plain = await tempDir(t, 'seo-detect-nogit-');
  await writeTree(plain, { 'content/blog/a.en.md': post('Alpha'), 'content/blog/b.en.md': post('Beta') });
  const none = await detect(t, { repo: plain, script: cardsScript() });
  assert.equal(none.result.checkout, null);
  assert.equal(summaryLines(none.result).some((l) => l.startsWith('warn ')), false);
});

// Example Trading (stranger test, 2026-11-29): PR_NOT_GITHUB came only at the end of pr.mjs open,
// after the page was written. detect says at Stop 1 that origin is not on github.com.
test('an origin that is not a github.com remote is named in a warn line that asks for github_repo; a github.com origin or a set github_repo is quiet', async (t) => {
  const repo = await behindRepo(t, { ahead: 0 });
  const local = await detect(t, { repo, script: cardsScript() });
  assert.equal(local.result.github.repo, null);
  const warn = summaryLines(local.result).find((l) => l.startsWith('warn github'));
  assert.ok(warn, summaryLines(local.result).join('\n'));
  assert.ok(warn.includes(path.join(path.dirname(repo), 'origin.git')), warn);
  assert.match(warn, /not a github\.com remote/);
  assert.match(warn, /github_repo/);

  await gitIn(repo, 'remote', 'set-url', 'origin', 'https://someone:s3cret@gitlab.example/acme/web.git');
  const gitlab = await detect(t, { repo, script: cardsScript() });
  const hidden = summaryLines(gitlab.result).find((l) => l.startsWith('warn github'));
  assert.ok(hidden.includes('https://gitlab.example/acme/web.git'), hidden);
  assert.equal(hidden.includes('s3cret'), false, 'a password in the remote URL is never printed');

  await gitIn(repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/web.git');
  const hub = await detect(t, { repo, script: cardsScript() });
  assert.deepEqual(hub.result.github, { repo: 'acme/web' });
  assert.equal(summaryLines(hub.result).some((l) => l.startsWith('warn github')), false);

  // Positive control: the same non-GitHub origin with github_repo already recorded is quiet.
  await gitIn(repo, 'remote', 'set-url', 'origin', 'https://gitlab.example/acme/web.git');
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ github_repo: 'acme/web' }));
  const recorded = await detect(t, { repo, script: cardsScript(), home });
  assert.deepEqual(recorded.result.github, { repo: 'acme/web', from: 'config' });
  assert.equal(summaryLines(recorded.result).some((l) => l.startsWith('warn github')), false);

  // A folder that is not a git checkout says nothing about GitHub.
  const plain = await tempDir(t, 'seo-detect-nogit-gh-');
  await writeTree(plain, { 'content/blog/a.en.md': post('Alpha'), 'content/blog/b.en.md': post('Beta') });
  const none = await detect(t, { repo: plain, script: cardsScript() });
  assert.equal(none.result.github, null);
  assert.equal(summaryLines(none.result).some((l) => l.startsWith('warn github')), false);
});

test('the remote default branch comes from config.default_branch, else origin/HEAD; with no such remote ref there is nothing to compare', async (t) => {
  const repo = await behindRepo(t, { branch: 'trunk', ahead: 1 });
  const { result } = await detect(t, { repo, script: cardsScript() });
  assert.deepEqual(result.checkout, { ref: 'origin/trunk', behind: 1 }, 'origin/HEAD names trunk after the clone');

  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ default_branch: 'release' }));
  const missing = await detect(t, { repo, script: cardsScript(), home });
  assert.equal(missing.result.checkout, null, 'origin/release does not exist');
});

// ─── config.repo is the product's own checkout ───

test('a first run from a linked git worktree records no config.repo and warns; a run from the checkout itself records it', async (t) => {
  const repo = await behindRepo(t, { ahead: 0 });
  const linked = path.join(path.dirname(repo), 'linked');
  await gitIn(repo, 'worktree', 'add', '-q', '-b', 'scratch', linked);

  const fromLinked = await detect(t, { repo: linked, script: cardsScript() });
  const config = await readJsonFile(path.join(fromLinked.ws, 'config.json'));
  assert.equal(config.origin, CARDS);
  assert.equal('repo' in config, false, JSON.stringify(config));
  assert.match(fromLinked.result.repo_not_recorded, /linked git worktree/);
  const warn = summaryLines(fromLinked.result).find((l) => l.startsWith('warn repo'));
  assert.ok(warn, summaryLines(fromLinked.result).join('\n'));
  assert.match(warn, /product's own checkout/);

  const fromMain = await detect(t, { repo, script: cardsScript(), home: fromLinked.home });
  assert.equal((await readJsonFile(path.join(fromMain.ws, 'config.json'))).repo, repo);
  assert.equal(fromMain.result.repo_not_recorded, undefined);
  assert.equal(summaryLines(fromMain.result).some((l) => l.startsWith('warn repo')), false);
});

test('a first run from a folder under <workspace>/worktrees records no config.repo; an existing config.repo is kept whatever the run reads', async (t) => {
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  const pageWorktree = path.join(ws, 'worktrees', 'epub-on-iphone');
  await writeTree(pageWorktree, { 'content/blog/a.en.md': post('Alpha'), 'content/blog/b.en.md': post('Beta') });
  const first = await detect(t, { repo: pageWorktree, script: cardsScript(), home });
  assert.equal('repo' in (await readJsonFile(path.join(ws, 'config.json'))), false);
  assert.match(first.result.repo_not_recorded, /worktrees/);

  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ origin: CARDS, repo: '/code/cards' }));
  const again = await detect(t, { repo: pageWorktree, script: cardsScript(), home });
  assert.equal((await readJsonFile(path.join(ws, 'config.json'))).repo, '/code/cards');
  assert.equal(again.result.repo_not_recorded, undefined);
});

test('a config.json holding null is read as empty: detect seeds it and does not throw', async (t) => {
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), 'null');
  const repo = await behindRepo(t, { ahead: 1 });
  const { result } = await detect(t, { repo, script: cardsScript(), home });
  assert.deepEqual(result.checkout, { ref: 'origin/main', behind: 1 });
  assert.equal((await readJsonFile(path.join(ws, 'config.json'))).repo, repo);
});

test('detect\'s git calls share one deadline: each gets what is left, and none runs after it', async (t) => {
  const repo = await tempDir(t, 'seo-detect-slow-');
  await writeTree(repo, { 'content/blog/a.en.md': post('Alpha'), 'content/blog/b.en.md': post('Beta') });
  const timeouts = [];
  const answers = { 'rev-parse --is-inside-work-tree': 'true', 'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/main' };
  const git = (args, { timeout }) => {
    timeouts.push(timeout);
    return new Promise((resolve) => setTimeout(() => resolve(timeout >= 300 ? (answers[args.join(' ')] ?? 'x') : null), Math.min(300, timeout)));
  };
  const runHome = await tempDir(t, 'seo-detect-home-');
  const started = Date.now();
  await runDetect({
    site: CARDS, repo, home: runHome, env: {}, now: NOW,
    seams: { transport: fixtureTransport(cardsScript(), []), resolve: fixtureResolver(RESOLVER_MAP), random: fixedRandom, git, gitBudgetMs: 700 },
  });
  assert.ok(timeouts.length >= 2, `git was called ${timeouts.length} times`);
  assert.ok(timeouts[0] <= 700, String(timeouts));
  for (let i = 1; i < timeouts.length; i++) assert.ok(timeouts[i] < timeouts[i - 1], `timeouts shrink: ${timeouts}`);
  assert.ok(timeouts.reduce((a, b) => a + Math.min(300, b), 0) <= 700 + 50, `git time within the budget: ${timeouts}`);
  assert.ok(Date.now() - started < 5000);
});

test('the checkout warn line quotes the repo path for the shell and sends the user back to their own checkout', () => {
  const lines = summaryLines({
    workspace: '/w', counts: { urls: 0, pages: 0, collections: 0 }, surfaces: [],
    repo: "/code/my repo's", checkout: { ref: 'origin/main', behind: 1 },
  });
  const warn = lines.find((l) => l.startsWith('warn checkout'));
  assert.ok(warn.includes("git -C '/code/my repo'\\''s' fetch origin"), warn);
  assert.match(warn, /1 commit behind origin\/main/);
  assert.equal(/fresh worktree/.test(warn), false, warn);
  assert.match(warn, /run detect from it again/);
});

// The agent merges a page PR after the owner's «ок», with the owner's own gh login.
// GitHub never counts an approval from the PR's author, so a default branch that requires an
// approving review blocks every agent merge. detect reads that once, read-only, at Stop 1.
test('a default branch whose ruleset or branch protection requires an approving review gets a warn line: the agent cannot merge there; gh is only read', async (t) => {
  const repo = await behindRepo(t, { ahead: 0 });
  await gitIn(repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/web.git');
  const calls = [];
  const fakeGh = (answers) => async (args) => {
    calls.push(args);
    const answer = answers[args[1]];
    return answer === undefined ? null : JSON.stringify(answer);
  };

  const ruled = await detect(t, { repo, script: cardsScript(), gh: fakeGh({ 'repos/acme/web/rules/branches/main': [{ type: 'deletion' }, { type: 'pull_request', parameters: { required_approving_review_count: 1 } }] }) });
  assert.deepEqual(ruled.result.review_required, { count: 1, source: 'ruleset', branch: 'main' });
  const warn = summaryLines(ruled.result).find((l) => l.startsWith('warn review'));
  assert.ok(warn, summaryLines(ruled.result).join('\n'));
  assert.match(warn, /1 approving review on main \(ruleset\)/);
  assert.match(warn, /cannot merge/);
  assert.match(warn, /"merge_by": "owner"/);

  // No ruleset rule: the classic branch protection decides.
  const protectedRepo = await detect(t, { repo, script: cardsScript(), gh: fakeGh({ 'repos/acme/web/rules/branches/main': [], 'repos/acme/web/branches/main/protection': { required_pull_request_reviews: { required_approving_review_count: 2 } } }) });
  assert.deepEqual(protectedRepo.result.review_required, { count: 2, source: 'branch protection', branch: 'main' });

  // Neither requires a review (protection answers 404): quiet.
  const open = await detect(t, { repo, script: cardsScript(), gh: fakeGh({ 'repos/acme/web/rules/branches/main': [{ type: 'pull_request', parameters: { required_approving_review_count: 0 } }] }) });
  assert.equal(open.result.review_required, null);
  assert.equal(summaryLines(open.result).some((l) => l.startsWith('warn review')), false);
  for (const args of calls) {
    assert.equal(args[0], 'api', args.join(' '));
    assert.equal(args.some((a) => /^(-X|--method|-f|-F|--field|--raw-field|--input)$/.test(a)), false, `read-only: ${args.join(' ')}`);
  }

  // merge_by "owner": the owner merges anyway, so gh is not asked.
  const home = await tempDir(t, 'seo-detect-home-');
  const ws = path.join(home, 'seo-machine', 'cards.example.com');
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ merge_by: 'owner' }));
  const before = calls.length;
  const owner = await detect(t, { repo, script: cardsScript(), home, gh: fakeGh({ 'repos/acme/web/rules/branches/main': [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] }) });
  assert.equal(owner.result.review_required, null);
  assert.equal(calls.length, before);

  // "merge_by": null reads as missing, as agentMerges reads it: the agent merges, so gh is asked.
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ merge_by: null }));
  const unset = await detect(t, { repo, script: cardsScript(), home, gh: fakeGh({ 'repos/acme/web/rules/branches/main': [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] }) });
  assert.deepEqual(unset.result.review_required, { count: 1, source: 'ruleset', branch: 'main' });
});
