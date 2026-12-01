// The basic path on a hosted store with no repo, from a stranger-style first session
// on shop.example.com (a Shopify store, 2026-11-29). Fixtures copy the shapes that session
// saw: 26 sitemap rows with `surface: false`, a blog under a percent-encoded Cyrillic
// path whose canonical writes the hex in lower case, theme titles cut before « – Example Shop»
// and descriptions glued from listing text. Boundaries: a temp home per test, a scripted
// transport keyed by URL, a fixed resolver and clock. A suite-level trap replaces
// `globalThis.fetch`; the last test asserts it was never reached.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAudit } from '../scripts/audit.mjs';
import { runDetect, summaryLines, repoFromCwd } from '../scripts/detect.mjs';
import { runStart } from '../scripts/run.mjs';
import { sameUrl, extractPageFacts } from '../scripts/lib/audit.mjs';

const liveFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const SITE = 'shop.example.com';
const ORIGIN = 'https://shop.example.com';
const HOME = `${ORIGIN}/`;
const NOW = new Date('2026-11-29T23:12:00Z');
const random = (n) => Buffer.alloc(n, 0xab);
const PROBE_URL = `${ORIGIN}/seo-machine-check-abababababababab`;
const SITEMAP_URL = `${ORIGIN}/sitemap.xml`;
const ROBOTS = `User-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`;

// The blog as the sitemap lists it, and its canonical as the theme writes it.
const BLOG = `${ORIGIN}/blogs/%D0%BD%D0%BE%D0%B2%D0%BE%D1%81%D1%82%D0%B8`;
const BLOG_CANONICAL = `${ORIGIN}/blogs/%d0%bd%d0%be%d0%b2%d0%be%d1%81%d1%82%d0%b8`;

// pages.json as detect wrote it for shop.example.com: 26 rows, none a surface page, in URL order.
const COLLECTIONS = ['cat-scratchers', 'cat-toys', 'frontpage', 'wall-art'].map((s) => `${ORIGIN}/collections/${s}`);
const PAGES = ['about', 'contact', 'data-sharing-opt-out'].map((s) => `${ORIGIN}/pages/${s}`);
const PRODUCTS = [
  'black-cat-poster-digital', 'black-textile-wall-art', 'cat-bunny-kick-toy-misty-blue', 'cat-kicker-toy-mint-laurel',
  'cat-scratcher-beige-black', 'cat-scratcher-blue-green', 'cat-scratcher-mid-century-32x42',
  'cat-scratcher-pink-terracotta-raspberry', 'cat-scratcher-terracotta-blush-mustard', 'christmas-ornaments-cat-toys',
  'framed-landscape-wall-art', 'long-cat-kicker-toy-pink', 'monkey-fist-cat-toy-misty-blue',
  'scandinavian-christmas-ornament-set', 'wall-cat-scratcher-landscape-30x57', 'wall-cat-scratcher-landscape-32x42',
].map((s) => `${ORIGIN}/products/${s}`);
const AGENTS = `${ORIGIN}/agents.md`;
const ALL_URLS = [HOME, AGENTS, BLOG, ...COLLECTIONS, ...PAGES, ...PRODUCTS];
const sectionOf = (url) => new URL(url).pathname.split('/')[1] ?? '';
const SHOP_ROWS = ALL_URLS.map((url) => ({ url, locale: null, section: sectionOf(url), source: 'existing', surface: false }));

// A Shopify-theme page: a good title and description unless given, Open Graph, one h1,
// enough text, a self canonical (or the one given) and product JSON-LD.
function shopifyPage(url, {
  title = 'Handmade Cotton Rope Cat Scratchers – Example Shop',
  description = 'Cat scratchers that look like art: hand-laid cotton rope on a plywood base, for the wall or the floor.',
  canonical = url, ogDescription = null, ogImage = true, siteName = 'Example Shop',
} = {}) {
  return '<!doctype html><html lang="en"><head>' +
    `<title>${title}</title>` +
    (description === null ? '' : `<meta name="description" content="${description}">`) +
    `<link rel="canonical" href="${canonical}">` +
    `<meta property="og:site_name" content="${siteName}">` +
    `<meta property="og:title" content="${title}">` +
    `<meta property="og:description" content="${ogDescription ?? description ?? siteName}">` +
    (ogImage ? '<meta property="og:image" content="https://shop.example.com/cdn/shop/files/rope.jpg">' : '') +
    '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Example Shop"}</script>' +
    '</head><body><h1>Example Shop</h1>' +
    `<p>${'Hand-laid cotton rope on a plywood base, made to hang on the wall like art. '.repeat(5)}</p>` +
    `<a href="${HOME}">Home</a></body></html>`;
}

const urlset = (urls) => '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
  urls.map((u) => `<url><loc>${u}</loc></url>`).join('') + '</urlset>\n';

// The whole store keyed by URL: every page answers with `pages[url]` or a good page.
function storeScript(pages = {}) {
  const script = {
    [`${ORIGIN}/robots.txt`]: { status: 200, body: ROBOTS, content_type: 'text/plain' },
    [PROBE_URL]: { status: 404, body: 'not found' },
    [SITEMAP_URL]: { status: 200, body: urlset(ALL_URLS), content_type: 'application/xml' },
  };
  for (const url of ALL_URLS) {
    const page = pages[url] ?? (url === BLOG ? shopifyPage(BLOG, { canonical: BLOG_CANONICAL }) : shopifyPage(url));
    script[url] = typeof page === 'string' ? { status: 200, body: page } : page;
  }
  return script;
}

function fixtureTransport(script, log) {
  return async (url, init) => {
    log.push(url);
    const entry = script[url];
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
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
  };
}

const resolve = async (hostname) => {
  if (hostname !== 'shop.example.com') throw new Error(`no fixture address for ${hostname}`);
  return ['93.184.216.34'];
};

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-basic-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function seed(home, { config = { origin: ORIGIN, ui_locale: 'ru', mode: 'basic' }, pages = SHOP_ROWS } = {}) {
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (pages) await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  return ws;
}

async function audit(t, { config, pages, script = storeScript(), urls, limit } = {}) {
  const home = await tempHome(t);
  const ws = await seed(home, { ...(config ? { config } : {}), ...(pages !== undefined ? { pages } : {}) });
  const log = [];
  const result = await runAudit({
    site: SITE, home, env: {}, now: NOW, random,
    seams: { transport: fixtureTransport(script, log), resolve },
    ...(urls ? { urls } : {}), ...(limit ? { limit } : {}),
  });
  return { result, ws, log, md: await readFile(result.reportPath, 'utf8') };
}

const pageOf = (result, url) => result.pages.find((p) => p.url === url);

// ─── Percent-encoding case (notes 4) ───

test('sameUrl reads percent-encoded octets without case: %D0%BD and %d0%bd are one URL', () => {
  assert.equal(sameUrl(BLOG, BLOG_CANONICAL), true);
  assert.equal(sameUrl(`${ORIGIN}/a?q=%e2%82%ac`, `${ORIGIN}/a?q=%E2%82%AC`), true, 'the query too');
  // An encoded unreserved character is the character itself (RFC 3986 §6.2.2.2).
  assert.equal(sameUrl(`${ORIGIN}/%7Euser`, `${ORIGIN}/~user`), true);
  // Positive controls: other octets, and the path's own letter case, still differ.
  assert.equal(sameUrl(BLOG, `${ORIGIN}/blogs/%D0%BD%D0%BE%D0%B2%D0%BE%D1%81%D1%82%D0%B0`), false);
  assert.equal(sameUrl(`${ORIGIN}/Blogs/x`, `${ORIGIN}/blogs/x`), false);
  assert.equal(sameUrl(`${ORIGIN}/a%2Fb`, `${ORIGIN}/a/b`), false, 'an encoded slash is not a slash');
});

test('the Example Shop blog, whose canonical writes the same path in lower-case hex, no longer blocks', async (t) => {
  const { result, md } = await audit(t, { urls: [BLOG] });
  assert.deepEqual(pageOf(result, BLOG).blocked, false);
  assert.equal(pageOf(result, BLOG).fails.includes('canonical'), false, JSON.stringify(pageOf(result, BLOG)));
  assert.equal(result.status, 'ok');
  assert.equal(md.includes('canonical не указывает на саму страницу'), false, md);
  // Positive control: a canonical to another blog still blocks.
  const other = await audit(t, {
    urls: [BLOG],
    script: storeScript({ [BLOG]: shopifyPage(BLOG, { canonical: `${ORIGIN}/blogs/news` }) }),
  });
  assert.equal(pageOf(other.result, BLOG).blocked, true);
});

// ─── Audit coverage with no surface (notes 3) ───

const EXPECTED_SAMPLE = [HOME, ...COLLECTIONS, ...PRODUCTS, ...PAGES, BLOG];

test('on mode basic with every pages.json row surface: false, audit samples the store: home, collections, products, pages, blog', async (t) => {
  const { result, md, log } = await audit(t);
  assert.deepEqual(result.pages.map((p) => p.url), EXPECTED_SAMPLE);
  assert.equal(log.includes(AGENTS), false, 'a file such as agents.md is not a page to audit');
  assert.ok(md.includes('**Что произошло:** проверено 25 страниц'), md.split('\n')[2]);
  // Never the home page alone: the run that said «проверена 1 страница … ничего не нужно» is gone.
  assert.notEqual(result.pages.length, 1);
});

test('the store sample keeps the limit and its order, and says how many it left out', async (t) => {
  const { result, md } = await audit(t, { limit: 8 });
  assert.deepEqual(result.pages.map((p) => p.url), [HOME, ...COLLECTIONS, ...PRODUCTS.slice(0, 3)]);
  assert.ok(md.includes('проверено 8 из 25 страниц'), md.split('\n')[2]);
});

test('with no surface row in pages.json the store sample applies on the system too; a site with surface rows keeps the surface sample', async (t) => {
  const system = await audit(t, { config: { origin: ORIGIN, ui_locale: 'ru' } });
  assert.deepEqual(system.result.pages.map((p) => p.url), EXPECTED_SAMPLE);

  // Positive control: one surface row means a content site, and only it follows the home page.
  const withSurface = SHOP_ROWS.map((row) => (row.url === BLOG ? { ...row, surface: true } : row));
  const content = await audit(t, { config: { origin: ORIGIN, ui_locale: 'ru' }, pages: withSurface });
  assert.deepEqual(content.result.pages.map((p) => p.url), [HOME, BLOG]);
});

test('the store sample keeps one row per page and drops only files that are never pages', async (t) => {
  const P = (p) => `${ORIGIN}${p}`;
  const pages = [
    { url: HOME }, { url: ORIGIN },
    { url: P('/products/a') }, { url: P('/products/a/') }, { url: P('/products/a?variant=1') },
    { url: P('/products/ball-1.5m') }, { url: P('/products/mat-2.0') },
    { url: P('/feed.xml') }, { url: P('/agents.md') }, { url: P('/logo.png') }, { url: P('/catalog.pdf') }, { url: P('/feed.atom') },
    { url: P('/pages/about.html') }, { url: null }, {},
    // Never pages either (review round 2).
    ...['gz', 'zip', 'avif', 'mp4', 'mp3', 'css', 'js', 'webmanifest', 'docx', 'xlsx'].map((ext) => ({ url: P(`/files/a.${ext}`) })),
  ];
  const { result } = await audit(t, { pages });
  assert.deepEqual(result.pages.map((p) => p.url), [HOME, P('/products/a'), P('/products/ball-1.5m'), P('/products/mat-2.0'), P('/pages/about.html')]);
});

test('the store sample drops only tracking parameters: a page routed by its query stays its own page', async (t) => {
  const P = (p) => `${ORIGIN}${p}`;
  const pages = [
    { url: P('/pages/item?p=12') }, { url: P('/pages/item?p=13') }, { url: P('/pages/item?p=12&utm_source=x') },
    { url: P('/products/view?product_id=40') }, { url: P('/products/view?product_id=41') },
    { url: P('/products/b?utm_medium=ad&fbclid=1') }, { url: P('/products/b?gclid=2') }, { url: P('/products/b?') }, { url: P('/products/b/?variant=7') },
  ];
  const { result } = await audit(t, { pages });
  assert.deepEqual(result.pages.map((p) => p.url), [
    HOME, P('/products/view?product_id=40'), P('/products/view?product_id=41'), P('/products/b?utm_medium=ad&fbclid=1'),
    P('/pages/item?p=12'), P('/pages/item?p=13'),
  ]);
});

// ─── Snippet checks (notes 5) ───
// Shapes from reports/2026-11-29-audit-2.md and the basic checklist: the theme cut product
// titles at 70 characters before « – Example Shop», descriptions are the first 320 characters of
// the listing glued without spaces, and the home page says «Example Shop» everywhere.

const CUT_32X42 = 'Wall Mounted Cat Scratcher in Cotton Rope, 32x42cm / 12.6x16.5in | Fra – Example Shop';
const CUT_ORNAMENTS = 'Scandinavian Christmas Ornament Set of 3 or 6, Cotton Rope Balls in Pi – Example Shop';
const GLUED = 'Handmade abstract cat scratcher in shades of pink, 100% recycled cotton rope. Height: 53 cmWidth: 43 cm KEY FEATURES Hand-laid rope, hung on four metal plates, and every line pressed into hot silicone by hand so it holds.';
const P_32X42 = PRODUCTS[15];
const P_ORNAMENTS = PRODUCTS[13];
const P_PINK = PRODUCTS[7];
const P_SHORT = PRODUCTS[0];

const remarksOf = (md, url) => {
  const p = new URL(url).pathname;
  const row = md.split('\n').find((l) => l.startsWith(`| \`${p}\` |`));
  assert.ok(row, `no row for ${p}`);
  return row.split('|').map((c) => c.trim())[5];
};

function snippetStore() {
  return storeScript({
    [HOME]: shopifyPage(HOME, { title: 'Example Shop', description: null, ogDescription: 'Example Shop', ogImage: false }),
    [P_32X42]: shopifyPage(P_32X42, { title: CUT_32X42 }),
    [P_ORNAMENTS]: shopifyPage(P_ORNAMENTS, { title: CUT_ORNAMENTS }),
    [P_PINK]: shopifyPage(P_PINK, { description: GLUED }),
    [P_SHORT]: shopifyPage(P_SHORT, { title: 'Cat Poster – Example Shop', description: 'A digital print.' }),
  });
}

test('audit reads the snippet: title length, a cut title, description length and glued text, og:description and og:image on home', async (t) => {
  const { result, md } = await audit(t, { script: snippetStore(), urls: [HOME, P_32X42, P_ORNAMENTS, P_PINK, P_SHORT, COLLECTIONS[0]] });
  const fails = (url) => pageOf(result, url).fails;
  assert.deepEqual(fails(HOME).filter((c) => !['description'].includes(c)).sort(), ['og_description', 'og_image', 'title_length']);
  assert.deepEqual(fails(P_32X42).sort(), ['title_cut', 'title_length']);
  assert.deepEqual(fails(P_ORNAMENTS).sort(), ['title_cut', 'title_length']);
  assert.deepEqual(fails(P_PINK).sort(), ['description_glued', 'description_length']);
  assert.deepEqual(fails(P_SHORT).sort(), ['description_length', 'title_length']);
  // Positive control: a good snippet raises nothing.
  assert.deepEqual(fails(COLLECTIONS[0]), []);
  // Editorial only: nothing blocks, no fix, the run is ok.
  assert.equal(result.status, 'ok');
  assert.equal(result.pages.some((p) => p.blocked), false);
  assert.equal(md.includes('## Исправления'), false);

  // Plain words in the remarks cell, in the report language, with no check ids.
  assert.match(remarksOf(md, HOME), /title 12 знаков, нужно 30–60/);
  assert.match(remarksOf(md, HOME), /og:description повторяет название сайта/);
  assert.match(remarksOf(md, HOME), /нет og:image/);
  assert.match(remarksOf(md, P_32X42), /title обрезан перед названием бренда/);
  assert.match(remarksOf(md, P_PINK), /description \d+ знак(а|ов)?, нужно 70–160/);
  assert.match(remarksOf(md, P_PINK), /description похож на склеенный текст листинга/);
  for (const url of [HOME, P_32X42, P_PINK]) assert.equal(remarksOf(md, url).includes('`'), false, remarksOf(md, url));

  const en = await audit(t, { script: snippetStore(), urls: [HOME, P_32X42], config: { origin: ORIGIN, ui_locale: 'en' } });
  assert.match(remarksOf(en.md, HOME), /the title is 12 characters, the bar is 30–60/);
  assert.match(remarksOf(en.md, HOME), /no og:image/);
  assert.match(remarksOf(en.md, P_32X42), /the title looks cut before the brand/);
});

test('og:image is asked of the home page only; og:description equal to a brand term counts as the site name', async (t) => {
  const script = storeScript({
    [COLLECTIONS[1]]: shopifyPage(COLLECTIONS[1], { ogImage: false }),
    [COLLECTIONS[2]]: shopifyPage(COLLECTIONS[2], { ogDescription: 'shop.example.com', siteName: 'Example Shop Store' }),
  });
  const config = { origin: ORIGIN, ui_locale: 'ru', mode: 'basic', brand_terms: ['Example Shop', 'shop.example.com'] };
  const { result } = await audit(t, { script, config, urls: [COLLECTIONS[1], COLLECTIONS[2]] });
  assert.deepEqual(pageOf(result, COLLECTIONS[1]).fails, []);
  assert.deepEqual(pageOf(result, COLLECTIONS[2]).fails, ['og_description']);
});

test('og values take the first non-empty tag', () => {
  const facts = extractPageFacts('<html><head><title>x</title><meta property="og:description" content=" "><meta property="og:description" content="Rope scratchers"><meta property="og:image" content=""><meta name="og:image" content="https://cdn.example/a.png"></head><body></body></html>');
  assert.equal(facts.og.description, 'Rope scratchers');
  assert.equal(facts.og.image, 'https://cdn.example/a.png');
  // Control: no tag with content stays null.
  assert.equal(extractPageFacts('<html><head><meta property="og:site_name" content=""></head></html>').og.site_name, null);
});

test('the cut-title and glued-text heuristics stay conservative', async (t) => {
  const keep = [
    'Example Shop: Cat Scratchers That Look Like Art – Example Shop',
    'Wall Cat Scratcher, Multi-Color Landscape, 30x57 – Example Shop',
    'Monkey Fist Cat Toy, Cotton Rope Ball | Example Shop',
    'Contact Example Shop — write to us about your order',
    'Set of 3 ornaments, made to hang on a tree – Example Shop',
    // A size, a one-letter name or a quantity is a whole word (review round 1).
    'Dress, Size S – Brand',
    'T-shirt, Size XL | Brand',
    'Vitamin D | Brand',
    'Coffee beans, 1kg | Brand Shop',
    'Футболка размер XL | Бренд',
  ];
  const cut = [
    'Black Textile Wall Art, Wabi Sabi Textured Cotton Rope Wall Hanging fo – Example Shop',
    'Modern Cat Scratcher in Soft Blue & Green Hues | Scandi Wall Art for C – Example Shop',
    'Modern Cat Scratcher — Terracotta, Blush & Mustard Abstract Design | 3 – Example Shop',
    'Long Cat Kicker Toy with Loop and Tassel, Pink Braided Cotton Rope, 40 – Example Shop',
  ];
  const plain = [
    'Works with iPhone, iPad and YouTube: the WordPress plugin for macOS shops ships to the USA and the EU.',
    'Hand-laid cotton rope on a plywood base. Hang it on the wall, or lay it flat on the floor for a cat to scratch.',
    'The eBay and PayPal checkout works too: pay by card, with Apple Pay or with a bank transfer from the EU.',
    // Brand casing, units and short acronyms are real text (review round 1).
    'Notes for the reMarkable tablet, booked on airBnB for the week, with a cover that fits every model.',
    'Blood pressure in mmHg and a radio on mmWave bands, sold with a stand and a charging cable.',
    'Cables with USB HDMI ends, and a LED RGB strip for the desk, shipped from Lisbon in two days.',
    'ПОДАРОЧНЫЙ СЕРТИФИКАТ на любую сумму: выберите номинал, и мы пришлём его на почту в тот же день.',
    'Ships to the USA: three to five days by post, tracked, with a note about the rope and the wall plates.',
    // Brand casing after a number, and a plural acronym (review round 2).
    'Fits 2 iPhone models and 3 iPads, with a strap that holds the case flat on the desk.',
    'Buy 2 iPhone cases and get a third one free, shipped in recycled paper from Lisbon.',
    'A set of 2 reMarkable pens with spare tips, made for DIYers who sketch on the go.',
  ];
  const glued = [
    'A wall cat scratcher in seven colours, laid by hand in cotton rope.Hang it on the wall or lay it flat on the floor.',
    'Handmade modern cat scratcher in black and nude cotton rope for design lovers. KEY FEATURES: hand-laid rope rows.',
    'Handmade cat scratcher in pink cotton rope. Height: 53 cmWidth: 43 cm, hung on four metal plates.',
    'Handmade cat scratcher in pink cotton rope for the wall. KEY FEATURESHand-laid rope rows, pressed by hand.',
  ];
  const urls = [...keep, ...cut, ...plain, ...glued].map((_, i) => `${ORIGIN}/pages/h${i}`);
  const pages = {};
  [...keep, ...cut].forEach((title, i) => { pages[urls[i]] = { status: 200, body: shopifyPage(urls[i], { title }) }; });
  [...plain, ...glued].forEach((description, j) => {
    const i = keep.length + cut.length + j;
    pages[urls[i]] = { status: 200, body: shopifyPage(urls[i], { description }) };
  });
  const script = { ...storeScript(), ...pages };
  // More cases than the default sample: the limit covers them all.
  const { result } = await audit(t, { script, urls, limit: urls.length });
  assert.equal(result.pages.length, urls.length);
  const has = (i, check) => pageOf(result, urls[i]).fails.includes(check);
  keep.forEach((title, i) => assert.equal(has(i, 'title_cut'), false, title));
  cut.forEach((title, k) => assert.equal(has(keep.length + k, 'title_cut'), true, title));
  plain.forEach((d, k) => assert.equal(has(keep.length + cut.length + k, 'description_glued'), false, d));
  glued.forEach((d, k) => assert.equal(has(keep.length + cut.length + plain.length + k, 'description_glued'), true, d));
});

// ─── Audit table words (design review M9) ───

const tableLines = (md, heading) => {
  const lines = md.split('\n');
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `no ${heading}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return (end === -1 ? rest : rest.slice(0, end)).filter((l) => l.trim());
};

test('the audit tables use words: «Не проверено», robots «открыто» / «закрыто для <бот>», sitemaps «в порядке · N адресов»', async (t) => {
  const robots = `User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`;
  const script = { ...storeScript(), [`${ORIGIN}/robots.txt`]: { status: 200, body: robots, content_type: 'text/plain' } };
  const { md } = await audit(t, { urls: [HOME], script });
  assert.ok(md.includes('| Страница | Состояние | Блокирует | Не проверено | Замечания |'), md);
  const robotsRows = tableLines(md, '## Роботы');
  assert.equal(robotsRows[0], '| Роботы | Путь | Доступ |');
  assert.ok(robotsRows.includes('| поиск | `/` | открыто |'), robotsRows.join('\n'));
  assert.ok(robotsRows.includes('| обучение ИИ | `/` | закрыто для GPTBot |'), robotsRows.join('\n'));
  assert.equal(robotsRows.some((l) => / — \|$|\| Закрыто \|/.test(l)), false, robotsRows.join('\n'));
  assert.deepEqual(tableLines(md, '## Карты сайта'), [`- \`${SITEMAP_URL}\`: в порядке · 26 адресов`]);

  const en = await audit(t, { urls: [HOME], script, config: { origin: ORIGIN, ui_locale: 'en' } });
  assert.ok(en.md.includes('| Page | State | Blocking | Not checked | Remarks |'), en.md);
  const enRobots = tableLines(en.md, '## Robots');
  assert.equal(enRobots[0], '| Crawlers | Path | Access |');
  assert.ok(enRobots.includes('| search | `/` | open |'), enRobots.join('\n'));
  assert.ok(enRobots.includes('| AI training | `/` | closed to GPTBot |'), enRobots.join('\n'));
  assert.deepEqual(tableLines(en.md, '## Sitemaps'), [`- \`${SITEMAP_URL}\`: fine · 26 URLs`]);
});

// ─── No repo (notes 1) ───
//
// Run from the skill folder, detect once recorded the skill itself as the repo and read
// a surface out of its eval fixtures. --no-repo records no repo and infers no surface;
// with neither flag, the CLI refuses the skill folder and a folder that is not a checkout.

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DETECT_SCRIPT = path.join(SKILL_ROOT, 'scripts', 'detect.mjs');

const detectSeams = (log) => ({
  transport: fixtureTransport(storeScript(), log),
  resolve,
  git: () => { throw new Error('a no-repo detect never runs git'); },
});

test('detect --no-repo: no repo in config.json, no surface, no scaffold; surface.md says hosted platform; the log and the output say no repo', async (t) => {
  const home = await tempHome(t);
  const log = [];
  const result = await runDetect({ site: ORIGIN, noRepo: true, home, env: {}, now: NOW, seams: detectSeams(log) });
  const ws = path.join(home, 'seo-machine', SITE);

  assert.equal(result.repo, null);
  assert.equal(result.no_repo, true);
  assert.equal(result.suggested_scaffold, undefined);
  const config = JSON.parse(await readFile(path.join(ws, 'config.json'), 'utf8'));
  assert.equal('repo' in config, false, JSON.stringify(config));
  assert.equal(config.origin, ORIGIN);
  const inventory = JSON.parse(await readFile(path.join(ws, 'inventory.json'), 'utf8'));
  assert.equal(inventory.no_repo, true);
  assert.deepEqual(inventory.surfaces, []);
  assert.equal('suggested_scaffold' in inventory, false);
  assert.equal('served_dirs' in inventory, false);
  const surface = await readFile(path.join(ws, 'surface.md'), 'utf8');
  assert.match(surface, /^---\nstatus: none\n(?:title_suffix: "[^"\n]*"\n)?---/);
  assert.match(surface, /hosted platform, no repo/i);
  assert.equal(/scaffold/i.test(surface.replace(/no scaffold/gi, '')), false, surface);
  const pages = JSON.parse(await readFile(path.join(ws, 'pages.json'), 'utf8')).pages;
  assert.equal(pages.length, ALL_URLS.length);
  assert.match(await readFile(path.join(ws, 'log.md'), 'utf8'), /· no repo/);
  const lines = summaryLines(result);
  assert.ok(lines.some((l) => /^no repo — /.test(l)), lines.join('\n'));
  assert.equal(lines.some((l) => /^scaffold /.test(l)), false);
  assert.deepEqual([...new Set(log)].sort(), [`${ORIGIN}/robots.txt`, SITEMAP_URL, HOME].sort(), 'only the site map and the home page are read');
});

test('detect --no-repo keeps a repo config.json already names, and warns', async (t) => {
  const home = await tempHome(t);
  await seed(home, { config: { origin: ORIGIN, repo: '/Users/someone/seo-machine' }, pages: null });
  const result = await runDetect({ site: ORIGIN, noRepo: true, home, env: {}, now: NOW, seams: detectSeams([]) });
  const config = JSON.parse(await readFile(path.join(home, 'seo-machine', SITE, 'config.json'), 'utf8'));
  assert.equal(config.repo, '/Users/someone/seo-machine');
  assert.ok(summaryLines(result).some((l) => l.startsWith('warn repo — config.json still names /Users/someone/seo-machine')), summaryLines(result).join('\n'));
});

test('with neither flag, the current folder is the repo only when it is a git checkout outside the skill', async (t) => {
  const base = await tempHome(t);
  const checkout = path.join(base, 'product');
  await mkdir(path.join(checkout, '.git', 'objects'), { recursive: true });
  await mkdir(path.join(checkout, 'src'), { recursive: true });
  assert.equal(await repoFromCwd(checkout, SKILL_ROOT), checkout);
  assert.equal(await repoFromCwd(path.join(checkout, 'src'), SKILL_ROOT), path.join(checkout, 'src'), 'a folder inside a checkout');
  const plain = path.join(base, 'plain');
  await mkdir(plain);
  await assert.rejects(repoFromCwd(plain, SKILL_ROOT), (err) => err.code === 'DETECT_NEEDS_REPO' && /--repo <path>/.test(err.message) && /--no-repo/.test(err.message));
  await assert.rejects(repoFromCwd(SKILL_ROOT, SKILL_ROOT), { code: 'DETECT_SKILL_DIR' });
  await assert.rejects(repoFromCwd(path.join(SKILL_ROOT, 'evals'), SKILL_ROOT), { code: 'DETECT_SKILL_DIR' });
  // A copy of the skill elsewhere, in a git checkout: its SKILL.md gives it away.
  await writeFile(path.join(checkout, 'SKILL.md'), '---\nname: seo-machine\ndescription: x\n---\n');
  await assert.rejects(repoFromCwd(checkout, SKILL_ROOT), { code: 'DETECT_SKILL_DIR' });
  // A folder inside such a copy, up to its git root, is the skill too.
  await mkdir(path.join(checkout, 'evals', 'fixtures', 'x'), { recursive: true });
  await assert.rejects(repoFromCwd(path.join(checkout, 'evals', 'fixtures', 'x'), SKILL_ROOT), { code: 'DETECT_SKILL_DIR' });
  // Another skill's SKILL.md is the user's own business.
  await writeFile(path.join(checkout, 'SKILL.md'), '---\nname: something-else\n---\n');
  assert.equal(await repoFromCwd(checkout, SKILL_ROOT), checkout);
  assert.equal(await repoFromCwd(path.join(checkout, 'evals', 'fixtures', 'x'), SKILL_ROOT), path.join(checkout, 'evals', 'fixtures', 'x'));
  // A seo-machine SKILL.md above the git root is outside the checkout and changes nothing.
  await writeFile(path.join(base, 'SKILL.md'), '---\nname: seo-machine\n---\n');
  assert.equal(await repoFromCwd(path.join(checkout, 'src'), SKILL_ROOT), path.join(checkout, 'src'));
});

test('an explicit --repo that is the skill itself is refused before anything is read or written', async (t) => {
  const home = await tempHome(t);
  for (const repo of [SKILL_ROOT, path.join(SKILL_ROOT, 'evals')]) {
    await assert.rejects(runDetect({ site: NOWHERE, repo, home, env: {}, now: NOW }), { code: 'DETECT_SKILL_DIR' }, repo);
  }
  await assert.rejects(readFile(path.join(home, 'seo-machine', NOWHERE, 'config.json')), 'no workspace is written');
});

function runDetectCli(args, cwd, home) {
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;
  return new Promise((done) => {
    execFile(process.execPath, [DETECT_SCRIPT, ...args], { cwd, env, timeout: 20_000 }, (err, stdout, stderr) => {
      done({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

// The child process is outside this file's fetch trap, so it names a host that never
// resolves (RFC 6761 .invalid): a detect that forgot to refuse cannot reach a real site.
const NOWHERE = 'shop.invalid';

test('the detect CLI refuses the skill folder and a folder that is not a checkout before any request, and takes one of --repo and --no-repo', async (t) => {
  const home = await tempHome(t);
  const plain = path.join(home, 'plain');
  await mkdir(plain);

  let r = await runDetectCli(['--site', NOWHERE], SKILL_ROOT, home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^DETECT_SKILL_DIR: .*--no-repo/m);
  r = await runDetectCli(['--site', NOWHERE], plain, home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^DETECT_NEEDS_REPO: .*--repo <path>.*--no-repo/m);
  r = await runDetectCli(['--site', NOWHERE, '--repo', plain, '--no-repo'], plain, home);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--no-repo/);
  assert.match(r.stderr, /^usage: /m);
  await assert.rejects(readFile(path.join(home, 'seo-machine', NOWHERE, 'config.json')), 'no workspace is written');
});

// ─── Step 4 waits for the owner (notes 14) ───
//
// A basic site whose checklist or PR waits for the owner logs `basic · шаг 4 ждёт — …`
// (basic.md §2); run reads the latest basic line and keeps step 4 on hold, so a
// scheduled session does not ask again. A later basic line ends the wait.

async function startWith(t, ui_locale, lines) {
  const home = await tempHome(t);
  const ws = await seed(home, { config: { origin: ORIGIN, ui_locale, mode: 'basic' }, pages: [] });
  const fresh = ['- 2026-11-29 20:00 UTC · track · fresh', '- 2026-11-29 20:01 UTC · audit · fresh'];
  await writeFile(path.join(ws, 'log.md'), [...fresh, ...lines].join('\n') + '\n');
  return runStart({ site: SITE, home, env: {}, now: NOW, random: () => 'r1' });
}

test('run keeps basic step 4 on hold while the latest basic line says it waits, and drops the hold after a later basic line', async (t) => {
  let r = await startWith(t, 'ru', ['- 2026-11-29 21:00 UTC · basic · шаг 4 ждёт — чеклист у владельца']);
  assert.deepEqual(r.due.find((d) => d.stage === 'basic'), { stage: 'basic', status: 'hold', reason: 'шаг 4 ждёт с 2026-11-29: чеклист у владельца' });
  assert.ok(r.lines.includes('hold basic — шаг 4 ждёт с 2026-11-29: чеклист у владельца'), r.lines.join('\n'));

  r = await startWith(t, 'en', ['- 2026-11-29 21:00 UTC · basic · step 4 waiting — PR https://github.com/acme/web/pull/7']);
  assert.ok(r.lines.includes('hold basic — step 4 waiting since 2026-11-29: PR https://github.com/acme/web/pull/7'), r.lines.join('\n'));

  r = await startWith(t, 'ru', [
    '- 2026-11-29 21:00 UTC · basic · шаг 4 ждёт — PR https://github.com/acme/web/pull/7',
    '- 2026-11-29 22:00 UTC · basic · PR смержен, аудит чистый, sitemap отправлен',
  ]);
  assert.equal(r.due.some((d) => d.stage === 'basic'), false, 'the merge line ends the wait');
  r = await startWith(t, 'ru', ['- 2026-11-29 21:00 UTC · first-session · шаг 4 ждёт — чеклист у владельца']);
  assert.equal(r.due.some((d) => d.stage === 'basic'), false, 'only a basic line counts');
});

test('after 14 days of waiting, step 4 is due with the date and an ask to the owner instead of a silent hold', async (t) => {
  // NOW is 2026-11-29 23:12 UTC: the line from 2026-11-15 22:00 is 14 days old.
  let r = await startWith(t, 'ru', ['- 2026-11-15 22:00 UTC · basic · шаг 4 ждёт — чеклист у владельца']);
  assert.deepEqual(r.due.find((d) => d.stage === 'basic'), {
    stage: 'basic', status: 'due', reason: 'шаг 4 ждёт с 2026-11-15: чеклист у владельца — больше 14 дней, спроси владельца, что с этим',
  });
  r = await startWith(t, 'en', ['- 2026-11-15 22:00 UTC · basic · step 4 waiting — PR https://github.com/acme/web/pull/7']);
  assert.ok(r.lines.includes('due basic — step 4 waiting since 2026-11-15: PR https://github.com/acme/web/pull/7 — over 14 days, ask the owner where it stands'), r.lines.join('\n'));
  // Control: 13 days still hold quietly.
  r = await startWith(t, 'ru', ['- 2026-11-16 22:00 UTC · basic · шаг 4 ждёт — чеклист у владельца']);
  assert.equal(r.due.find((d) => d.stage === 'basic').status, 'hold');
});

// ─── The trap ───

test('the live-fetch trap was never hit', () => {
  assert.equal(trappedFetchCalls, 0);
  globalThis.fetch = liveFetch;
});
