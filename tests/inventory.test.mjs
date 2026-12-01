// Inventory library: sitemap parsing, sitemap candidates from robots.txt,
// URL classification into pages and templated collections, the frontmatter
// subset parser, content-surface inference and surface-to-URL matching.
// Module API from `scripts/lib/inventory.mjs`.
// Literal fixtures only (shapes mirror cards.example.com and yachts.example.com) — no
// network, no filesystem, no clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSitemap,
  sitemapCandidates,
  classifyUrls,
  parseFrontmatter,
  inferSurfaces,
  matchSurface,
  fieldValue,
} from '../scripts/lib/inventory.mjs';

const CARDS = 'https://cards.example.com';
const YACHTS = 'https://yachts.example.com';

// Order-free comparison helpers: the spec pins shapes, not the order of
// `pages`, `items`, `matched` or `unmatched`.
const byUrl = (a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0);
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const sortedBy = (list, cmp) => [...list].sort(cmp);

// ─── Fixtures ───

const CARDS_FRONTMATTER = `---
id: daily-vocabulary-habit
type: article
locale: en
title: "Build a daily vocabulary habit that sticks — without streak guilt"
slug: daily-vocabulary-habit
published: 2026-09-17
author:
  name: Example Cards Editorial
  url: "https://cards.example.com/blog/editorial"
---
Body text.
`;

const YACHTS_FRONTMATTER = `---
material_id: A001
language: en
title: "Yacht Length Explained: What LOA Really Tells You"
slug: yacht-length-explained-what-loa-really-tells-you
canonical_url: null
publication_approved: false
---
Body.
`;

const SER_EN_TITLE = 'Ser vs estar: the one rule that actually works';
const SER_RU_TITLE = 'Ser и estar: единственное правило, которое работает';
const DAILY_TITLE = 'Build a daily vocabulary habit that sticks — without streak guilt';

// Example Cards blog content files as `inferSurfaces` receives them. The `daily` file
// has no frontmatter `slug` (slug falls back to the stem) and is the only one
// with `published` (1 of 3 → below the keys threshold).
const cardsFiles = () => [
  {
    path: 'content/blog/ser-vs-estar.en.md',
    frontmatter: { id: 'ser-vs-estar', type: 'article', locale: 'en', title: SER_EN_TITLE, slug: 'ser-vs-estar', author: true },
  },
  {
    path: 'content/blog/ser-vs-estar.ru.md',
    frontmatter: { id: 'ser-vs-estar', type: 'article', locale: 'ru', title: SER_RU_TITLE, slug: 'ser-vs-estar', author: true },
  },
  {
    path: 'content/blog/daily-vocabulary-habit.en.md',
    frontmatter: { id: 'daily-vocabulary-habit', type: 'article', locale: 'en', title: DAILY_TITLE, published: '2026-09-17', author: true },
  },
];

const cardsItems = () => [
  { path: 'content/blog/daily-vocabulary-habit.en.md', slug: 'daily-vocabulary-habit', locale: 'en', title: DAILY_TITLE },
  { path: 'content/blog/ser-vs-estar.en.md', slug: 'ser-vs-estar', locale: 'en', title: SER_EN_TITLE },
  { path: 'content/blog/ser-vs-estar.ru.md', slug: 'ser-vs-estar', locale: 'ru', title: SER_RU_TITLE },
];

// What `inferSurfaces` puts in each Example Cards item's `fields` (the scalar frontmatter
// values minus locale, language, title, description and slug). Kept apart from
// `cardsItems()` so the literal surfaces below stay as they were.
const CARDS_FIELDS = {
  'content/blog/daily-vocabulary-habit.en.md': { id: 'daily-vocabulary-habit', type: 'article', published: '2026-09-17' },
  'content/blog/ser-vs-estar.en.md': { id: 'ser-vs-estar', type: 'article' },
  'content/blog/ser-vs-estar.ru.md': { id: 'ser-vs-estar', type: 'article' },
};

// A literal Example Cards surface for `matchSurface`, independent of `inferSurfaces`.
const cardsSurface = () => ({
  dir: 'content/blog',
  pattern: '<slug>.<locale>.md',
  count: 3,
  locales: ['en', 'ru'],
  keys: ['author', 'id', 'locale', 'slug', 'title', 'type'],
  items: cardsItems(),
});

// ─── sitemap index ───

test('parseSitemap on a <sitemapindex> returns kind index with trimmed locs in document order', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap>
    <loc>
      https://cards.example.com/sitemap-pages.xml
    </loc>
  </sitemap>
  <sitemap><loc>  https://cards.example.com/sitemap-blog.xml  </loc><lastmod>2026-09-17</lastmod></sitemap>
</sitemapindex>`;
  assert.deepEqual(parseSitemap(xml), {
    kind: 'index',
    locs: ['https://cards.example.com/sitemap-pages.xml', 'https://cards.example.com/sitemap-blog.xml'],
  });
});

test('parseSitemap keeps all five child sitemaps of a cards.example.com-shaped index in order', () => {
  const children = ['pages', 'blog', 'decks', 'ru', 'es'].map((n) => `${CARDS}/sitemap-${n}.xml`);
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    children.map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`).join('') +
    '</sitemapindex>';
  assert.deepEqual(parseSitemap(xml), { kind: 'index', locs: children });
});

// ─── urlset ───

test('parseSitemap on a <urlset> returns kind urlset and decodes &amp; to &', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url><loc>https://cards.example.com/blog/ser-vs-estar</loc><lastmod>2026-09-10</lastmod></url>
  <url><loc>https://cards.example.com/ru/blog/ser-vs-estar</loc></url>
  <url><loc>https://cards.example.com/blog/daily-vocabulary-habit</loc></url>
  <url><loc>https://cards.example.com/search?q=ser&amp;lang=es</loc></url>
</urlset>`;
  assert.deepEqual(parseSitemap(xml), {
    kind: 'urlset',
    locs: [
      'https://cards.example.com/blog/ser-vs-estar',
      'https://cards.example.com/ru/blog/ser-vs-estar',
      'https://cards.example.com/blog/daily-vocabulary-habit',
      'https://cards.example.com/search?q=ser&lang=es',
    ],
  });
});

// ─── candidates ───

test('sitemapCandidates returns the yachts.example.com robots.txt Sitemap line', () => {
  const robotsTxt = 'User-agent: *\nDisallow: /admin\n\nSitemap: https://yachts.example.com/sitemap-index.xml\n';
  assert.deepEqual(sitemapCandidates({ origin: YACHTS, robotsTxt }), ['https://yachts.example.com/sitemap-index.xml']);
});

test('sitemapCandidates keeps every Sitemap line in order, deduplicated, directive matched case-insensitively', () => {
  const robotsTxt = [
    'User-agent: *',
    'Allow: /',
    'Sitemap: https://cards.example.com/sitemap-index.xml',
    'sitemap: https://cards.example.com/sitemap-blog.xml',
    'SITEMAP: https://cards.example.com/sitemap-index.xml',
    'SiteMap:https://cards.example.com/sitemap-decks.xml',
  ].join('\r\n');
  assert.deepEqual(sitemapCandidates({ origin: CARDS, robotsTxt }), [
    'https://cards.example.com/sitemap-index.xml',
    'https://cards.example.com/sitemap-blog.xml',
    'https://cards.example.com/sitemap-decks.xml',
  ]);
});

test('sitemapCandidates falls back to <origin>/sitemap.xml when robots.txt has no Sitemap line or is null', () => {
  assert.deepEqual(
    sitemapCandidates({ origin: YACHTS, robotsTxt: 'User-agent: *\nDisallow:\n' }),
    ['https://yachts.example.com/sitemap.xml'],
  );
  assert.deepEqual(sitemapCandidates({ origin: YACHTS, robotsTxt: null }), ['https://yachts.example.com/sitemap.xml']);
});

// ─── pages ───

test('classifyUrls returns small-section URLs as pages with locale and section', () => {
  const urls = [
    'https://cards.example.com/',
    'https://cards.example.com/de',
    'https://cards.example.com/pricing',
    'https://cards.example.com/ru/blog/ser-vs-estar',
    'https://cards.example.com/blog/ser-vs-estar',
    'https://cards.example.com/pt-br/blog/ser-vs-estar',
  ];
  const result = classifyUrls(urls, { origin: CARDS });
  assert.deepEqual(result.collections, []);
  assert.deepEqual(sortedBy(result.pages, byUrl), sortedBy([
    { url: 'https://cards.example.com/', locale: null, section: '' },
    { url: 'https://cards.example.com/de', locale: 'de', section: '' },
    { url: 'https://cards.example.com/pricing', locale: null, section: 'pricing' },
    { url: 'https://cards.example.com/ru/blog/ser-vs-estar', locale: 'ru', section: 'blog' },
    { url: 'https://cards.example.com/blog/ser-vs-estar', locale: null, section: 'blog' },
    { url: 'https://cards.example.com/pt-br/blog/ser-vs-estar', locale: 'pt-br', section: 'blog' },
  ], byUrl));
});

// ─── collections ───

test('a section with at least collectionMin URLs across locales collapses into one collection entry', () => {
  const yachts = [];
  for (let n = 1; n <= 150; n += 1) yachts.push(`${YACHTS}/yacht/x-${n}`);
  for (let n = 1; n <= 100; n += 1) yachts.push(`${YACHTS}/de/yacht/x-${n}`);
  const others = [`${YACHTS}/`, `${YACHTS}/insights/yacht-length-explained`, `${YACHTS}/de/insights/yacht-length-explained`];
  const result = classifyUrls([...others, ...yachts], { origin: YACHTS, collectionMin: 200 });
  assert.deepEqual(result.collections, [{ prefix: '/yacht/', count: 250, locales: [null, 'de'] }]);
  assert.deepEqual(sortedBy(result.pages, byUrl), sortedBy([
    { url: `${YACHTS}/`, locale: null, section: '' },
    { url: `${YACHTS}/insights/yacht-length-explained`, locale: null, section: 'insights' },
    { url: `${YACHTS}/de/insights/yacht-length-explained`, locale: 'de', section: 'insights' },
  ], byUrl));
});

// ─── frontmatter ───

test('parseFrontmatter reads the Example Cards block — strings, unquoted date as string, nested author as true', () => {
  assert.deepEqual(parseFrontmatter(CARDS_FRONTMATTER), {
    id: 'daily-vocabulary-habit',
    type: 'article',
    locale: 'en',
    title: 'Build a daily vocabulary habit that sticks — without streak guilt',
    slug: 'daily-vocabulary-habit',
    published: '2026-09-17',
    author: true,
  });
});

test('parseFrontmatter maps null/empty to null, true/false to booleans, strips quotes', () => {
  const text = [
    '---',
    'title: "Build a habit — without guilt"',
    "subtitle: 'single quoted'",
    'plain: unquoted value',
    'canonical_url: null',
    'cover:',
    'draft: true',
    'publication_approved: false',
    '---',
    'Body.',
  ].join('\n');
  assert.deepEqual(parseFrontmatter(text), {
    title: 'Build a habit — without guilt',
    subtitle: 'single quoted',
    plain: 'unquoted value',
    canonical_url: null,
    cover: null,
    draft: true,
    publication_approved: false,
  });
  assert.deepEqual(parseFrontmatter(YACHTS_FRONTMATTER), {
    material_id: 'A001',
    language: 'en',
    title: 'Yacht Length Explained: What LOA Really Tells You',
    slug: 'yacht-length-explained-what-loa-really-tells-you',
    canonical_url: null,
    publication_approved: false,
  });
});

test('parseFrontmatter returns null for text without a leading --- block', () => {
  assert.equal(parseFrontmatter('# Heading\n\ntitle: not frontmatter\n'), null);
  assert.equal(parseFrontmatter('Intro line\n---\ntitle: late block\n---\n'), null);
});

// ─── surface, locale in file name ───

test('inferSurfaces groups <slug>.<locale>.md files into one surface with items', () => {
  const surfaces = inferSurfaces(cardsFiles());
  assert.equal(surfaces.length, 1);
  const [surface] = surfaces;
  assert.deepEqual({ ...surface, items: sortedBy(surface.items, byPath) }, {
    dir: 'content/blog',
    pattern: '<slug>.<locale>.md',
    count: 3,
    locales: ['en', 'ru'],
    keys: ['author', 'id', 'locale', 'slug', 'title', 'type'],
    // Every item carries `fields` (route-spec AC-1); the other four keys are as they were.
    items: cardsItems().map((item) => ({ ...item, fields: CARDS_FIELDS[item.path] })),
  });
});

// ─── surface, locale folder ───

test('inferSurfaces groups <locale>/<slug>.md files; locale from frontmatter language else folder; slug from stem', () => {
  const files = [
    { path: 'content/insights/en/A001--loa.md', frontmatter: { title: 'LOA explained', language: 'en' } },
    { path: 'content/insights/de/A001--loa.md', frontmatter: { title: 'LOA erklärt' } },
  ];
  const surfaces = inferSurfaces(files);
  assert.equal(surfaces.length, 1);
  const [surface] = surfaces;
  assert.deepEqual(
    { dir: surface.dir, pattern: surface.pattern, count: surface.count, locales: surface.locales },
    { dir: 'content/insights', pattern: '<locale>/<slug>.md', count: 2, locales: ['de', 'en'] },
  );
  // `title` and `language` are not fields: both items carry an empty `fields` object.
  assert.deepEqual(sortedBy(surface.items, byPath), [
    { path: 'content/insights/de/A001--loa.md', slug: 'A001--loa', locale: 'de', title: 'LOA erklärt', fields: {} },
    { path: 'content/insights/en/A001--loa.md', slug: 'A001--loa', locale: 'en', title: 'LOA explained', fields: {} },
  ]);
});

test('Example Yachts insights — frontmatter slug beats the stem, frontmatter locale/language beats the folder', () => {
  const yachtsFm = (overrides) => ({
    material_id: 'A001',
    title: 'Yacht Length Explained: What LOA Really Tells You',
    slug: 'yacht-length-explained-what-loa-really-tells-you',
    canonical_url: null,
    publication_approved: false,
    ...overrides,
  });
  const files = [
    {
      path: 'content/insights/en/A001--A001-yacht-length-explained-what-loa-really-tells-you.md',
      frontmatter: yachtsFm({ language: 'en' }),
    },
    {
      path: 'content/insights/es/A001--A001-yacht-length-explained-what-loa-really-tells-you.md',
      frontmatter: yachtsFm({ locale: 'es-mx', title: 'Eslora explicada', slug: 'eslora-explicada' }),
    },
  ];
  const [surface] = inferSurfaces(files);
  assert.equal(surface.pattern, '<locale>/<slug>.md');
  assert.deepEqual(surface.locales, ['en', 'es-mx']);
  assert.deepEqual(sortedBy(surface.items, byPath), [
    {
      path: 'content/insights/en/A001--A001-yacht-length-explained-what-loa-really-tells-you.md',
      slug: 'yacht-length-explained-what-loa-really-tells-you',
      locale: 'en',
      title: 'Yacht Length Explained: What LOA Really Tells You',
      // canonical_url: null and publication_approved: false are not strings or numbers.
      fields: { material_id: 'A001' },
    },
    {
      path: 'content/insights/es/A001--A001-yacht-length-explained-what-loa-really-tells-you.md',
      slug: 'eslora-explicada',
      locale: 'es-mx',
      title: 'Eslora explicada',
      fields: { material_id: 'A001' },
    },
  ]);
});

// ─── ranking and keys ───

test('surfaces sort by count descending; keys are frontmatter keys present in at least half the files, sorted', () => {
  const insights = [
    { path: 'content/insights/en/A001--loa.md', frontmatter: { title: 'LOA', language: 'en', material_id: 'A001', cover: 'loa.jpg' } },
    { path: 'content/insights/de/A001--loa.md', frontmatter: { title: 'LOA', language: 'de', material_id: 'A001' } },
  ];
  // insights first in input: the output order must come from count, not input order.
  const surfaces = inferSurfaces([...insights, ...cardsFiles()]);
  assert.deepEqual(
    surfaces.map((s) => ({ dir: s.dir, count: s.count, keys: s.keys })),
    [
      // published is in 1 of 3 files → dropped; slug is in 2 of 3 → kept.
      { dir: 'content/blog', count: 3, keys: ['author', 'id', 'locale', 'slug', 'title', 'type'] },
      // cover is in exactly 1 of 2 files → half → kept.
      { dir: 'content/insights', count: 2, keys: ['cover', 'language', 'material_id', 'title'] },
    ],
  );
});

// ─── match ───

test('matchSurface pairs each Example Cards item with its same-locale URL and derives sorted routes', () => {
  const urls = [
    `${CARDS}/`,
    `${CARDS}/pricing`,
    `${CARDS}/blog/ser-vs-estar`,
    `${CARDS}/ru/blog/ser-vs-estar`,
    `${CARDS}/blog/daily-vocabulary-habit`,
  ];
  const result = matchSurface(cardsSurface(), urls, { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
    matched: [
      { path: 'content/blog/daily-vocabulary-habit.en.md', url: `${CARDS}/blog/daily-vocabulary-habit`, locale: 'en', title: DAILY_TITLE },
      { path: 'content/blog/ser-vs-estar.en.md', url: `${CARDS}/blog/ser-vs-estar`, locale: 'en', title: SER_EN_TITLE },
      { path: 'content/blog/ser-vs-estar.ru.md', url: `${CARDS}/ru/blog/ser-vs-estar`, locale: 'ru', title: SER_RU_TITLE },
    ],
    unmatched: [],
    routes: ['/<locale>/blog/<slug>', '/blog/<slug>'],
  });
});

// ─── unmatched ───

test('an item with no same-locale URL is unmatched, never paired across locales', () => {
  const urls = [
    `${CARDS}/blog/ser-vs-estar`,
    // Same slugs, wrong locales: must not pair with the ru item or the en item.
    `${CARDS}/de/blog/ser-vs-estar`,
    `${CARDS}/ru/blog/daily-vocabulary-habit`,
  ];
  const result = matchSurface(cardsSurface(), urls, { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(result.matched, [
    { path: 'content/blog/ser-vs-estar.en.md', url: `${CARDS}/blog/ser-vs-estar`, locale: 'en', title: SER_EN_TITLE },
  ]);
  assert.deepEqual(sortedBy(result.unmatched, byPath), [
    { path: 'content/blog/daily-vocabulary-habit.en.md', slug: 'daily-vocabulary-habit', locale: 'en', title: DAILY_TITLE },
    { path: 'content/blog/ser-vs-estar.ru.md', slug: 'ser-vs-estar', locale: 'ru', title: SER_RU_TITLE },
  ]);
});

// ─── off-origin ───

test('classifyUrls drops off-origin URLs from pages and collections; a trailing slash on origin is ignored', () => {
  const offOrigin = [];
  for (let n = 1; n <= 250; n += 1) offOrigin.push(`https://cdn.example.com/yacht/x-${n}`);
  const urls = [
    'https://cdn.example.com/x',
    'https://cards.example.com.evil.example/blog/ser-vs-estar',
    `${CARDS}/blog/ser-vs-estar`,
    `${CARDS}/pricing`,
    ...offOrigin,
  ];
  const result = classifyUrls(urls, { origin: 'https://cards.example.com/', collectionMin: 200 });
  assert.deepEqual(result.collections, []);
  assert.deepEqual(sortedBy(result.pages, byUrl), [
    { url: `${CARDS}/blog/ser-vs-estar`, locale: null, section: 'blog' },
    { url: `${CARDS}/pricing`, locale: null, section: 'pricing' },
  ]);
});

// ─── no surface ───

test('untitled files, single-titled-file directories and uppercase-named files produce no surface', () => {
  const files = [
    ...cardsFiles().slice(0, 2),
    // Uppercase names are never items, even with a title.
    { path: 'content/blog/README.md', frontmatter: { title: 'About this folder' } },
    // guides: one titled lowercase file + an uppercase file → no surface.
    { path: 'content/guides/start.en.md', frontmatter: { title: 'Start here' } },
    { path: 'content/guides/CHANGELOG.md', frontmatter: { title: 'Changelog' } },
    // drafts: two files, only one titled → no surface.
    { path: 'content/drafts/idea.en.md', frontmatter: { title: 'An idea' } },
    { path: 'content/drafts/stub.en.md', frontmatter: { slug: 'stub' } },
    // notes: no frontmatter at all.
    { path: 'content/notes/a.en.md', frontmatter: null },
    { path: 'content/notes/b.en.md', frontmatter: null },
  ];
  const surfaces = inferSurfaces(files);
  assert.deepEqual(surfaces.map((s) => s.dir), ['content/blog']);
  assert.equal(surfaces[0].count, 2);
  assert.deepEqual(surfaces[0].items.map((i) => i.path).sort(), [
    'content/blog/ser-vs-estar.en.md',
    'content/blog/ser-vs-estar.ru.md',
  ]);
});

// ─── collection boundary ───

test('a section with exactly collectionMin URLs is a collection; one fewer stays as pages', () => {
  const at = [];
  for (let n = 1; n <= 200; n += 1) at.push(`${YACHTS}/yacht/x-${n}`);
  const atResult = classifyUrls(at, { origin: YACHTS, collectionMin: 200 });
  assert.deepEqual(atResult, { pages: [], collections: [{ prefix: '/yacht/', count: 200, locales: [null] }] });

  const below = at.slice(0, 199);
  const belowResult = classifyUrls(below, { origin: YACHTS, collectionMin: 200 });
  assert.deepEqual(belowResult.collections, []);
  assert.deepEqual(
    sortedBy(belowResult.pages, byUrl),
    sortedBy(below.map((url) => ({ url, locale: null, section: 'yacht' })), byUrl),
  );
});

// ─── not a sitemap ───

test('parseSitemap throws INV_BAD_SITEMAP on the HTML SPA shell yachts.example.com serves at /sitemap.xml', () => {
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Example Yachts</title>' +
    '<script type="module" src="/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>';
  assert.throws(() => parseSitemap(html), { code: 'INV_BAD_SITEMAP' });
  assert.throws(() => parseSitemap(''), { code: 'INV_BAD_SITEMAP' });
});

// ═══ Inventory fixes ═══
// Real-world inputs from two pilot repos: 3-letter and subtagged
// locales, list-valued frontmatter locales, MDX, percent-encoded slugs and
// collision-proof (dominant-template) matching.

// A literal item and surface for `matchSurface`; `dir` drives the tie-break.
const fixItem = (slug, locale = 'en', dir = 'content/blog') => ({
  path: `${dir}/${slug}.${locale ?? 'x'}.md`,
  slug,
  locale,
  title: `Title of ${slug}`,
});
const fixSurface = (items, dir = 'content/blog') => ({
  dir,
  pattern: '<slug>.<locale>.md',
  count: items.length,
  locales: [...new Set(items.map((i) => i.locale).filter((l) => l !== null))].sort(),
  keys: ['locale', 'slug', 'title'],
  items,
});
const matchedOf = (item, url) => ({ path: item.path, url, locale: item.locale, title: item.title });

// ─── frontmatter locale must be a non-empty string ───

test('a list, false or empty frontmatter locale gives the file-name locale (or null); strings are trimmed; matchSurface does not throw', () => {
  // The real parser turns `locale:\n  - en` into `true`.
  const listFm = parseFrontmatter('---\ntitle: Ser vs estar\nlocale:\n  - en\n---\nBody.\n');
  assert.equal(listFm.locale, true);
  const files = [
    // <slug>.<locale>.md: the file-name locale still applies.
    { path: 'content/blog/ser-vs-estar.en.md', frontmatter: listFm },
    { path: 'content/blog/daily-habit.ru.md', frontmatter: { title: 'Daily habit', locale: false } },
    { path: 'content/blog/pricing.es.md', frontmatter: { title: 'Pricing', locale: '' } },
    { path: 'content/blog/trimmed.de.md', frontmatter: { title: 'Trimmed', locale: '  pt  ' } },
    // <slug>.md: no file-name locale → null.
    { path: 'content/notes/alpha.md', frontmatter: { title: 'Alpha', language: true } },
    { path: 'content/notes/beta.md', frontmatter: { title: 'Beta', locale: false } },
  ];
  const surfaces = inferSurfaces(files);
  const blog = surfaces.find((s) => s.dir === 'content/blog');
  const notes = surfaces.find((s) => s.dir === 'content/notes');
  assert.deepEqual(
    sortedBy(blog.items, byPath).map((i) => [i.slug, i.locale]),
    [['daily-habit', 'ru'], ['pricing', 'es'], ['ser-vs-estar', 'en'], ['trimmed', 'pt']],
  );
  assert.deepEqual(blog.locales, ['en', 'es', 'pt', 'ru']);
  assert.deepEqual(sortedBy(notes.items, byPath).map((i) => [i.slug, i.locale]), [['alpha', null], ['beta', null]]);
  assert.deepEqual(notes.locales, []);
  // No later call throws on these items, and they match like any null-locale item.
  const urls = [`${CARDS}/notes/alpha`, `${CARDS}/notes/beta`];
  const result = matchSurface(notes, urls, { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(sortedBy(result.matched, byPath).map((m) => m.url), urls);
  assert.deepEqual(result.routes, ['/notes/<slug>']);
});

// ─── 2–3 letter locales with a 2-letter, 4-letter or 3-digit subtag ───

test('inferSurfaces reads ser-vs-estar.fil.md, post.zh-hans.md, post.es-419.md and post.pt-BR.md as <slug>.<locale>.md', () => {
  const files = [
    { path: 'content/blog/ser-vs-estar.en.md', frontmatter: { title: 'Ser vs estar', locale: 'en' } },
    { path: 'content/blog/ser-vs-estar.fil.md', frontmatter: { title: 'Ser vs estar (fil)' } },
    { path: 'content/blog/post.zh-hans.md', frontmatter: { title: 'Post zh' } },
    { path: 'content/blog/post.es-419.md', frontmatter: { title: 'Post es' } },
    { path: 'content/blog/post.pt-BR.md', frontmatter: { title: 'Post pt' } },
  ];
  const surfaces = inferSurfaces(files);
  assert.equal(surfaces.length, 1);
  const [surface] = surfaces;
  assert.deepEqual([surface.dir, surface.pattern, surface.count], ['content/blog', '<slug>.<locale>.md', 5]);
  assert.deepEqual(
    sortedBy(surface.items, byPath).map((i) => [i.path, i.slug, i.locale.toLowerCase()]),
    [
      ['content/blog/post.es-419.md', 'post', 'es-419'],
      ['content/blog/post.pt-BR.md', 'post', 'pt-br'],
      ['content/blog/post.zh-hans.md', 'post', 'zh-hans'],
      ['content/blog/ser-vs-estar.en.md', 'ser-vs-estar', 'en'],
      ['content/blog/ser-vs-estar.fil.md', 'ser-vs-estar', 'fil'],
    ],
  );
});

test('/fil/ and /zh-hans/ are locale prefixes in classifyUrls and matchSurface; /blog/ and /press/ stay sections', () => {
  const urls = [
    `${CARDS}/fil/blog/ser-vs-estar`,
    `${CARDS}/zh-hans/blog/x`,
    `${CARDS}/es-419/blog/x`,
    `${CARDS}/blog/x`,
    `${CARDS}/press/x`,
  ];
  const { pages } = classifyUrls(urls, { origin: CARDS });
  assert.deepEqual(sortedBy(pages, byUrl), sortedBy([
    { url: `${CARDS}/fil/blog/ser-vs-estar`, locale: 'fil', section: 'blog' },
    { url: `${CARDS}/zh-hans/blog/x`, locale: 'zh-hans', section: 'blog' },
    { url: `${CARDS}/es-419/blog/x`, locale: 'es-419', section: 'blog' },
    { url: `${CARDS}/blog/x`, locale: null, section: 'blog' },
    { url: `${CARDS}/press/x`, locale: null, section: 'press' },
  ], byUrl));

  const en = fixItem('ser-vs-estar', 'en');
  const fil = fixItem('ser-vs-estar', 'fil');
  const result = matchSurface(fixSurface([en, fil]), [`${CARDS}/blog/ser-vs-estar`, `${CARDS}/fil/blog/ser-vs-estar`], {
    origin: CARDS,
    defaultLocale: 'en',
  });
  assert.deepEqual(sortedBy(result.matched, byPath), [
    matchedOf(en, `${CARDS}/blog/ser-vs-estar`),
    matchedOf(fil, `${CARDS}/fil/blog/ser-vs-estar`),
  ]);
  assert.deepEqual(result.routes, ['/<locale>/blog/<slug>', '/blog/<slug>']);
});

// ─── MDX ───

test('.mdx files form <slug>.<locale>.mdx, <locale>/<slug>.mdx and <slug>.mdx surfaces; the slug excludes the extension', () => {
  const files = [
    { path: 'content/blog/ser-vs-estar.en.mdx', frontmatter: { title: 'Ser vs estar' } },
    { path: 'content/blog/daily-habit.ru.mdx', frontmatter: { title: 'Daily habit' } },
    { path: 'content/guides/en/getting-started.mdx', frontmatter: { title: 'Getting started' } },
    { path: 'content/guides/de/getting-started.mdx', frontmatter: { title: 'Erste Schritte' } },
    { path: 'content/notes/alpha.mdx', frontmatter: { title: 'Alpha' } },
    { path: 'content/notes/beta.mdx', frontmatter: { title: 'Beta' } },
    // Uppercase-named files are never items, .mdx exactly like .md.
    { path: 'content/notes/README.mdx', frontmatter: { title: 'About' } },
  ];
  const surfaces = inferSurfaces(files);
  const view = sortedBy(surfaces, (a, b) => (a.dir < b.dir ? -1 : 1)).map((s) => ({
    dir: s.dir,
    pattern: s.pattern,
    items: sortedBy(s.items, byPath).map((i) => [i.slug, i.locale]),
  }));
  assert.deepEqual(view, [
    { dir: 'content/blog', pattern: '<slug>.<locale>.mdx', items: [['daily-habit', 'ru'], ['ser-vs-estar', 'en']] },
    { dir: 'content/guides', pattern: '<locale>/<slug>.mdx', items: [['getting-started', 'de'], ['getting-started', 'en']] },
    { dir: 'content/notes', pattern: '<slug>.mdx', items: [['alpha', null], ['beta', null]] },
  ]);
});

// ─── percent-decoded path segments ───

test('/blog/%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82 matches the item with slug привет; an undecodable segment is used raw', () => {
  const privet = fixItem('привет', 'en');
  const sale = fixItem('100%-off', 'en');
  const encoded = `${CARDS}/blog/%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82`;
  const bad = `${CARDS}/blog/100%-off`;
  const result = matchSurface(fixSurface([privet, sale]), [encoded, bad], { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(sortedBy(result.matched, byUrl), sortedBy([matchedOf(privet, encoded), matchedOf(sale, bad)], byUrl));
  assert.deepEqual(result.unmatched, []);
  assert.deepEqual(result.routes, ['/blog/<slug>']);
});

test('classifyUrls decodes segments before classification (section блог)', () => {
  const urls = [`${CARDS}/%D0%B1%D0%BB%D0%BE%D0%B3/x`, `${CARDS}/100%-off`];
  const { pages } = classifyUrls(urls, { origin: CARDS });
  assert.deepEqual(sortedBy(pages, byUrl), sortedBy([
    { url: `${CARDS}/%D0%B1%D0%BB%D0%BE%D0%B3/x`, locale: null, section: 'блог' },
    { url: `${CARDS}/100%-off`, locale: null, section: '100%-off' },
  ], byUrl));
});

// ─── defaultLocale as string or array, case-insensitive ───

test("defaultLocale ['en-us', 'en'] serves en, EN and en-US unprefixed; 'pt' does not cover pt-br", () => {
  const a = fixItem('a', 'en');
  const b = fixItem('b', 'EN');
  const c = fixItem('c', 'en-US');
  const d = fixItem('d', 'ru');
  const urls = [`${CARDS}/blog/a`, `${CARDS}/blog/b`, `${CARDS}/blog/c`, `${CARDS}/ru/blog/d`];
  const result = matchSurface(fixSurface([a, b, c, d]), urls, { origin: CARDS, defaultLocale: ['en-us', 'en'] });
  assert.deepEqual(sortedBy(result.matched, byPath), [
    matchedOf(a, `${CARDS}/blog/a`),
    matchedOf(b, `${CARDS}/blog/b`),
    matchedOf(c, `${CARDS}/blog/c`),
    matchedOf(d, `${CARDS}/ru/blog/d`),
  ]);
  assert.deepEqual(result.unmatched, []);

  // A string default is compared lowercased too: item EN with default 'en'.
  const upper = matchSurface(fixSurface([b, a]), [`${CARDS}/blog/a`, `${CARDS}/blog/b`], { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(sortedBy(upper.matched, byPath).map((m) => m.url), [`${CARDS}/blog/a`, `${CARDS}/blog/b`]);

  // 'pt' is not a prefix match: the pt-br item never pairs with the unprefixed URL.
  const pt = fixItem('x', 'pt');
  const ptBr = fixItem('y', 'pt-br');
  const ptResult = matchSurface(fixSurface([pt, ptBr]), [`${CARDS}/blog/x`, `${CARDS}/blog/y`, `${CARDS}/pt-br/blog/y`], {
    origin: CARDS,
    defaultLocale: 'pt',
  });
  assert.deepEqual(sortedBy(ptResult.matched, byPath), [
    matchedOf(pt, `${CARDS}/blog/x`),
    matchedOf(ptBr, `${CARDS}/pt-br/blog/y`),
  ]);
});

// ─── dominant template ───

test('blog items pricing, ser-vs-estar, daily-habit match only the two /blog/ URLs, never /pricing', () => {
  const pricing = fixItem('pricing');
  const ser = fixItem('ser-vs-estar');
  const daily = fixItem('daily-habit');
  const urls = [`${CARDS}/pricing`, `${CARDS}/blog/ser-vs-estar`, `${CARDS}/blog/daily-habit`];
  const result = matchSurface(fixSurface([pricing, ser, daily]), urls, { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(sortedBy(result.matched, byPath), [
    matchedOf(daily, `${CARDS}/blog/daily-habit`),
    matchedOf(ser, `${CARDS}/blog/ser-vs-estar`),
  ]);
  assert.deepEqual(result.unmatched, [pricing]);
  assert.deepEqual(result.routes, ['/blog/<slug>']);
});

test('on a tie with no folder segment in either template, the shorter template wins', () => {
  const dir = 'content/posts';
  const a = fixItem('a', 'en', dir);
  const b = fixItem('b', 'en', dir);
  const c = fixItem('c', 'en', dir);
  const d = fixItem('d', 'en', dir);
  // The longer template comes first in both items and URLs, so input order cannot decide.
  const urls = [`${CARDS}/stories/archive/a`, `${CARDS}/stories/archive/b`, `${CARDS}/news/c`, `${CARDS}/news/d`];
  const result = matchSurface(fixSurface([a, b, c, d], dir), urls, { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(sortedBy(result.matched, byPath), [matchedOf(c, `${CARDS}/news/c`), matchedOf(d, `${CARDS}/news/d`)]);
  assert.deepEqual(sortedBy(result.unmatched, byPath), [a, b]);
  assert.deepEqual(result.routes, ['/news/<slug>']);
});

// ─── root template needs at least 2 items ───

test('a single blog item pricing matching only /pricing gives zero matches; two root matches are accepted', () => {
  const pricing = fixItem('pricing');
  const single = matchSurface(fixSurface([pricing]), [`${CARDS}/`, `${CARDS}/pricing`], { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(single, { matched: [], unmatched: [pricing], routes: [] });

  const ser = fixItem('ser-vs-estar');
  const withOther = matchSurface(fixSurface([pricing, ser]), [`${CARDS}/pricing`], { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(withOther, { matched: [], unmatched: [pricing, ser], routes: [] });

  // Positive control: a root template that 2 items share is a real route.
  const about = fixItem('about', 'en', 'content/pages');
  const terms = fixItem('terms', 'en', 'content/pages');
  const pages = matchSurface(fixSurface([about, terms], 'content/pages'), [`${CARDS}/about`, `${CARDS}/terms`], {
    origin: CARDS,
    defaultLocale: 'en',
  });
  assert.deepEqual(sortedBy(pages.matched, byPath).map((m) => m.url), [`${CARDS}/about`, `${CARDS}/terms`]);
  assert.deepEqual(pages.routes, ['/<slug>']);
});

// ─── tie broken by the folder's last segment ───

test('/blog/<slug> (2 hits) beats /news/<slug> (2 hits) for a content/blog surface', () => {
  // news first in items and URLs, so input order cannot decide.
  const n1 = fixItem('launch-notes');
  const n2 = fixItem('release-recap');
  const b1 = fixItem('ser-vs-estar');
  const b2 = fixItem('daily-habit');
  const urls = [
    `${CARDS}/news/launch-notes`,
    `${CARDS}/news/release-recap`,
    `${CARDS}/blog/ser-vs-estar`,
    `${CARDS}/blog/daily-habit`,
  ];
  const result = matchSurface(fixSurface([n1, n2, b1, b2]), urls, { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(sortedBy(result.matched, byPath), [
    matchedOf(b2, `${CARDS}/blog/daily-habit`),
    matchedOf(b1, `${CARDS}/blog/ser-vs-estar`),
  ]);
  assert.deepEqual(sortedBy(result.unmatched, byPath), [n1, n2]);
  assert.deepEqual(result.routes, ['/blog/<slug>']);
});

// ─── locale-normalised templates ───

test('/<locale>/blog/<slug> and /blog/<slug> count as one template (4 hits) and beat /news/<slug> (3 hits)', () => {
  const enA = fixItem('ser-vs-estar', 'en');
  const enB = fixItem('daily-habit', 'en');
  const ruA = fixItem('ser-vs-estar', 'ru');
  const ruB = fixItem('daily-habit', 'ru');
  const n1 = fixItem('launch-notes');
  const n2 = fixItem('release-recap');
  const n3 = fixItem('roadmap');
  const urls = [
    `${CARDS}/news/launch-notes`,
    `${CARDS}/news/release-recap`,
    `${CARDS}/news/roadmap`,
    `${CARDS}/blog/ser-vs-estar`,
    `${CARDS}/blog/daily-habit`,
    `${CARDS}/ru/blog/ser-vs-estar`,
    `${CARDS}/ru/blog/daily-habit`,
  ];
  const result = matchSurface(fixSurface([n1, n2, n3, enA, enB, ruA, ruB]), urls, { origin: CARDS, defaultLocale: 'en' });
  assert.deepEqual(sortedBy(result.matched, byPath), sortedBy([
    matchedOf(enA, `${CARDS}/blog/ser-vs-estar`),
    matchedOf(enB, `${CARDS}/blog/daily-habit`),
    matchedOf(ruA, `${CARDS}/ru/blog/ser-vs-estar`),
    matchedOf(ruB, `${CARDS}/ru/blog/daily-habit`),
  ], byPath));
  assert.deepEqual(sortedBy(result.unmatched, byPath), sortedBy([n1, n2, n3], byPath));
  assert.deepEqual(result.routes, ['/<locale>/blog/<slug>', '/blog/<slug>']);
});

// ═══ Routes built from frontmatter fields ═══
// Example Cards's deck pages live at /decks/<target>/<level>/<topic>: no URL segment is
// the file's slug, so an item also carries its scalar frontmatter as `fields`
// and `matchSurface` falls back to matching URL segments against them.

const DECKS_DIR = 'packages/frontend/content/decks';
const DECK_HASH = '0123456789abcdef'.repeat(4);

// A deck file as Example Cards writes it: scalar fields first, nested values after.
const deckText = ({ id = 'es-a2-cafe', locale = 'en', target = 'es', level = 'a2', topic = 'cafe' } = {}) => [
  '---',
  `id: ${id}`,
  'type: deck',
  'hub: everyday',
  `locale: ${locale}`,
  'title: "Order a coffee in Spanish (A2)"',
  'description: "Fifteen cards for the cafe."',
  `target: ${target}`,
  `level: ${level}`,
  `topic: ${topic}`,
  'published: 2026-09-18',
  'revision: 1',
  `contentHash: ${DECK_HASH}`,
  'cards:',
  '  - front: "un cafe"',
  '    back: "a coffee"',
  'review:',
  '  reviewer: ana',
  '  date: 2026-09-18',
  'author:',
  '  name: Example Cards Editorial',
  '---',
  '',
  'Body.',
  '',
].join('\n');

// A literal item for `matchSurface`. The slug is the file stem, which is never
// the last URL segment of a deck page.
const deckItem = (stem, locale, fields, dir = DECKS_DIR) => ({
  path: `${dir}/${stem}.${locale}.md`,
  slug: stem,
  locale,
  title: `Deck ${stem}`,
  fields,
});
const deckFields = (id, target, level, topic) => ({ id, type: 'deck', hub: 'everyday', target, level, topic });

// An item whose slug can never be a URL segment, so only its fields can match.
const fieldItem = (name, fields, { locale = 'en', dir = 'content/shelf' } = {}) => ({
  path: `${dir}/${name}.${locale}.md`,
  slug: `file-${name}`,
  locale,
  title: `Title of ${name}`,
  fields,
});

const matchOpts = { origin: CARDS, defaultLocale: 'en' };

// ─── AC-1: item fields ───

test('AC-1: inferSurfaces gives each deck item its scalar frontmatter as fields — nested values and the excluded keys are left out', () => {
  const en = parseFrontmatter(deckText());
  // The parser reads every nested value as `true`: those are not strings or numbers.
  assert.equal(en.cards, true);
  assert.equal(en.review, true);
  assert.equal(en.author, true);
  const files = [
    { path: `${DECKS_DIR}/es-a2-cafe.en.md`, frontmatter: en },
    { path: `${DECKS_DIR}/es-a2-cafe.ru.md`, frontmatter: parseFrontmatter(deckText({ locale: 'ru' })) },
  ];
  const [surface] = inferSurfaces(files);
  const expected = () => ({
    id: 'es-a2-cafe',
    type: 'deck',
    hub: 'everyday',
    target: 'es',
    level: 'a2',
    topic: 'cafe',
    published: '2026-09-18',
    revision: '1',
    contentHash: DECK_HASH,
  });
  assert.deepEqual(sortedBy(surface.items, byPath).map((i) => i.fields), [expected(), expected()]);
  assert.notEqual(surface.items[0].fields, surface.items[1].fields, 'one fields object per item');
});

test('AC-1: fields holds strings and numbers as trimmed strings; booleans, null, lists, maps, empty values, values with "/" and values over 80 characters are left out', () => {
  const eighty = 'a'.repeat(80);
  const files = [
    {
      path: 'content/shelf/one.md',
      frontmatter: {
        // The five excluded keys.
        title: 'One',
        description: 'A description',
        slug: 'one',
        locale: 'en',
        language: 'en',
        // Kept: strings trimmed, numbers as strings (0 is a number too).
        target: '  es  ',
        level: 2,
        revision: 0,
        ratio: 1.5,
        topic: 'cafe',
        edge: eighty,
        // Left out.
        over: `${eighty}a`,
        path: 'a/b',
        url: 'https://cards.example.com/decks',
        blank: '   ',
        empty: '',
        flag: true,
        off: false,
        nothing: null,
        list: ['a', 'b'],
        map: { name: 'x' },
      },
    },
    // A file with nothing usable still gets a (empty) fields object.
    { path: 'content/shelf/two.md', frontmatter: { title: 'Two', draft: true } },
  ];
  const [surface] = inferSurfaces(files);
  const [one, two] = sortedBy(surface.items, byPath);
  assert.deepEqual(one.fields, { target: 'es', level: '2', revision: '0', ratio: '1.5', topic: 'cafe', edge: eighty });
  assert.deepEqual(two.fields, {});
});

// ─── AC-2: the Example Cards deck case ───

test('AC-2: deck items with no slug in the URL are paired to /decks/<target>/<level>/<topic> and /<locale>/decks/… by their fields', () => {
  const enCafe = deckItem('es-a2-cafe', 'en', deckFields('es-a2-cafe', 'es', 'a2', 'cafe'));
  const ruCafe = deckItem('es-a2-cafe', 'ru', deckFields('es-a2-cafe', 'es', 'a2', 'cafe'));
  const enWork = deckItem('es-b1-work', 'en', deckFields('es-b1-work', 'es', 'b1', 'work'));
  const urls = [
    `${CARDS}/pricing`,
    `${CARDS}/decks/es/b1/work`,
    `${CARDS}/ru/decks/es/a2/cafe`,
    `${CARDS}/decks/es/a2/cafe`,
  ];
  const result = matchSurface(fixSurface([ruCafe, enWork, enCafe], DECKS_DIR), urls, matchOpts);
  assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
    matched: sortedBy([
      matchedOf(enCafe, `${CARDS}/decks/es/a2/cafe`),
      matchedOf(ruCafe, `${CARDS}/ru/decks/es/a2/cafe`),
      matchedOf(enWork, `${CARDS}/decks/es/b1/work`),
    ], byPath),
    unmatched: [],
    routes: ['/<locale>/decks/<target>/<level>/<topic>', '/decks/<target>/<level>/<topic>'],
  });
});

// ─── AC-3: how a field template is read ───

test('AC-3: a segment equal to a field value — ignoring case, after URL decoding — becomes <key>; the other segments stay literal', () => {
  const dir = 'content/decks';
  const x1 = fieldItem('x1', { target: 'ES', topic: 'Cafe Menu' }, { dir });
  const x2 = fieldItem('x2', { target: 'es', topic: 'Zürich' }, { dir });
  // No segment of any URL equals x3's values.
  const x3 = fieldItem('x3', { target: 'fr', topic: 'other' }, { dir });
  const u1 = `${CARDS}/decks/es/cafe%20menu`;
  const u2 = `${CARDS}/decks/es/z%C3%BCrich`;
  const result = matchSurface(fixSurface([x3, x1, x2], dir), [u2, u1], matchOpts);
  assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
    matched: [matchedOf(x1, u1), matchedOf(x2, u2)],
    unmatched: [x3],
    routes: ['/decks/<target>/<topic>'],
  });
});

test('AC-3: a URL with no segment equal to a field value gives no template (positive control: the fields do match once such URLs exist)', () => {
  const a = fieldItem('a', { topic: 'zzz' });
  const b = fieldItem('b', { topic: 'yyy' });
  const none = matchSurface(fixSurface([a, b], 'content/shelf'), [`${CARDS}/pricing`, `${CARDS}/about/us`], matchOpts);
  assert.deepEqual(none, { matched: [], unmatched: [a, b], routes: [] });

  const some = matchSurface(fixSurface([a, b], 'content/shelf'), [`${CARDS}/shelf/zzz`, `${CARDS}/shelf/yyy`], matchOpts);
  assert.deepEqual(sortedBy(some.matched, byPath), [matchedOf(a, `${CARDS}/shelf/zzz`), matchedOf(b, `${CARDS}/shelf/yyy`)]);
  assert.deepEqual(some.routes, ['/shelf/<topic>']);
});

test('AC-3: a segment that equals two keys\' values counts both templates; the one more items support wins, whatever the key order', () => {
  // i1's segment `a` equals both group and kind. i2 and i3 support only the kind
  // template, which sorts after the group one, so neither the first key nor
  // string order can pick it.
  const urls = [`${CARDS}/shelf/a/t1`, `${CARDS}/shelf/a/t2`, `${CARDS}/shelf/a/t3`];
  const orders = [
    { group: 'a', kind: 'a', topic: 't1' },
    { topic: 't1', kind: 'a', group: 'a' },
  ];
  for (const i1Fields of orders) {
    const items = [
      fieldItem('i1', i1Fields),
      fieldItem('i2', { group: 'x', kind: 'a', topic: 't2' }),
      fieldItem('i3', { group: 'y', kind: 'a', topic: 't3' }),
    ];
    const result = matchSurface(fixSurface(items, 'content/shelf'), urls, matchOpts);
    assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
      matched: items.map((item, n) => matchedOf(item, urls[n])),
      unmatched: [],
      routes: ['/shelf/<kind>/<topic>'],
    }, JSON.stringify(i1Fields));
  }
});

test('AC-3: on equal support, folder match and length, plain string order picks the template — never the object key order', () => {
  const urls = [`${CARDS}/shelf/a/t1`, `${CARDS}/shelf/a/t2`];
  const orders = [
    [{ tier: 'a', kind: 'a', topic: 't1' }, { kind: 'a', tier: 'a', topic: 't2' }],
    [{ kind: 'a', tier: 'a', topic: 't1' }, { tier: 'a', kind: 'a', topic: 't2' }],
  ];
  for (const [f1, f2] of orders) {
    const items = [fieldItem('i1', f1), fieldItem('i2', f2)];
    const result = matchSurface(fixSurface(items, 'content/shelf'), urls, matchOpts);
    assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
      matched: items.map((item, n) => matchedOf(item, urls[n])),
      unmatched: [],
      routes: ['/shelf/<kind>/<topic>'],
    }, JSON.stringify([f1, f2]));
  }
});

test('AC-3: on equal support the template that contains the folder\'s last segment wins, the shorter one included', () => {
  const dir = 'content/guides';
  // decks is shorter and sorts first; guides is the folder. The decks items and URLs come first.
  const d1 = fieldItem('d1', { target: 'es', topic: 'd1' }, { dir });
  const d2 = fieldItem('d2', { target: 'es', topic: 'd2' }, { dir });
  const g1 = fieldItem('g1', { target: 'fr', topic: 'g1' }, { dir });
  const g2 = fieldItem('g2', { target: 'fr', topic: 'g2' }, { dir });
  const urls = [`${CARDS}/decks/es/d1`, `${CARDS}/decks/es/d2`, `${CARDS}/guides/fr/g1`, `${CARDS}/guides/fr/g2`];
  const result = matchSurface(fixSurface([d1, d2, g1, g2], dir), urls, matchOpts);
  assert.deepEqual(sortedBy(result.matched, byPath), [matchedOf(g1, `${CARDS}/guides/fr/g1`), matchedOf(g2, `${CARDS}/guides/fr/g2`)]);
  assert.deepEqual(sortedBy(result.unmatched, byPath), [d1, d2]);
  assert.deepEqual(result.routes, ['/guides/<target>/<topic>']);
});

// ─── AC-4: slug matching keeps priority ───

test('AC-4: with fields on the items the Example Cards blog result is unchanged, and an item matched by slug is never re-matched by fields', () => {
  // Every item's id equals its slug, so the segment also equals fields.id: a
  // fields-first matcher would answer /blog/<id>.
  const surface = cardsSurface();
  surface.items = surface.items.map((item) => ({ ...item, fields: CARDS_FIELDS[item.path] }));
  const urls = [
    `${CARDS}/`,
    `${CARDS}/pricing`,
    `${CARDS}/blog/ser-vs-estar`,
    `${CARDS}/ru/blog/ser-vs-estar`,
    `${CARDS}/blog/daily-vocabulary-habit`,
  ];
  const cards = matchSurface(surface, urls, matchOpts);
  assert.deepEqual({ ...cards, matched: sortedBy(cards.matched, byPath) }, {
    matched: [
      { path: 'content/blog/daily-vocabulary-habit.en.md', url: `${CARDS}/blog/daily-vocabulary-habit`, locale: 'en', title: DAILY_TITLE },
      { path: 'content/blog/ser-vs-estar.en.md', url: `${CARDS}/blog/ser-vs-estar`, locale: 'en', title: SER_EN_TITLE },
      { path: 'content/blog/ser-vs-estar.ru.md', url: `${CARDS}/ru/blog/ser-vs-estar`, locale: 'ru', title: SER_RU_TITLE },
    ],
    unmatched: [],
    routes: ['/<locale>/blog/<slug>', '/blog/<slug>'],
  });

  // ser and estar match /blog/<slug>; their topic fields also fit /shelf/ser and
  // /shelf/estar, which must not become a route. c has no slug match: only its fields do.
  const ser = { ...fixItem('ser'), fields: { topic: 'ser' } };
  const estar = { ...fixItem('estar'), fields: { topic: 'estar' } };
  const c = { ...fixItem('file-c'), fields: { target: 'es', topic: 'cafe' } };
  const mixed = matchSurface(fixSurface([c, ser, estar]), [
    `${CARDS}/shelf/ser`,
    `${CARDS}/shelf/estar`,
    `${CARDS}/shelf/es/cafe`,
    `${CARDS}/blog/ser`,
    `${CARDS}/blog/estar`,
  ], matchOpts);
  assert.deepEqual(sortedBy(mixed.matched, byPath), sortedBy([
    matchedOf(ser, `${CARDS}/blog/ser`),
    matchedOf(estar, `${CARDS}/blog/estar`),
    matchedOf(c, `${CARDS}/shelf/es/cafe`),
  ], byPath));
  assert.deepEqual(mixed.unmatched, []);
  assert.deepEqual(mixed.routes, ['/blog/<slug>', '/shelf/<target>/<topic>']);
});

// ─── Edge cases ───

test('EC-1: some items match by slug and others only by fields — each uses its own method and routes holds both', () => {
  const dir = 'content/guides';
  const intro = { ...fixItem('intro', 'en', dir), fields: { id: 'intro' } };
  const basics = { ...fixItem('basics', 'en', dir), fields: { id: 'basics' } };
  const cafe = deckItem('es-a2-cafe', 'en', { target: 'es', level: 'a2', topic: 'cafe' }, dir);
  const work = deckItem('es-b1-work', 'en', { target: 'es', level: 'b1', topic: 'work' }, dir);
  const urls = [
    `${CARDS}/guides/es/b1/work`,
    `${CARDS}/guides/basics`,
    `${CARDS}/guides/es/a2/cafe`,
    `${CARDS}/guides/intro`,
  ];
  const result = matchSurface(fixSurface([cafe, intro, work, basics], dir), urls, matchOpts);
  assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
    matched: sortedBy([
      matchedOf(intro, `${CARDS}/guides/intro`),
      matchedOf(basics, `${CARDS}/guides/basics`),
      matchedOf(cafe, `${CARDS}/guides/es/a2/cafe`),
      matchedOf(work, `${CARDS}/guides/es/b1/work`),
    ], byPath),
    unmatched: [],
    routes: ['/guides/<slug>', '/guides/<target>/<level>/<topic>'],
  });
});

test('EC-2: a numeric frontmatter value appears in fields as a string and matches its URL segment', () => {
  const files = [
    { path: 'content/decks/es-2-cafe.md', frontmatter: { title: 'Cafe', target: 'es', level: 2, topic: 'cafe' } },
    { path: 'content/decks/es-3-work.md', frontmatter: { title: 'Work', target: 'es', level: 3, topic: 'work' } },
  ];
  const [surface] = inferSurfaces(files);
  assert.deepEqual(sortedBy(surface.items, byPath).map((i) => i.fields), [
    { target: 'es', level: '2', topic: 'cafe' },
    { target: 'es', level: '3', topic: 'work' },
  ]);
  const urls = [`${CARDS}/decks/es/2/cafe`, `${CARDS}/decks/es/3/work`];
  const result = matchSurface(surface, urls, matchOpts);
  assert.deepEqual(sortedBy(result.matched, byPath).map((m) => m.url), urls);
  assert.deepEqual(result.unmatched, []);
  assert.deepEqual(result.routes, ['/decks/<target>/<level>/<topic>']);
});

test('EC-3: an item with empty fields and no slug match stays unmatched (positive control: the same URLs match once the items have fields)', () => {
  const urls = [`${CARDS}/decks/es/a2/cafe`, `${CARDS}/decks/es/b1/work`, `${CARDS}/pricing`];
  const bare = deckItem('es-a2-cafe', 'en', {});
  // An item from before `fields` existed has no such key at all.
  const old = { path: `${DECKS_DIR}/es-b1-work.en.md`, slug: 'es-b1-work', locale: 'en', title: 'Deck es-b1-work' };
  assert.deepEqual(matchSurface(fixSurface([bare, old], DECKS_DIR), urls, matchOpts), {
    matched: [],
    unmatched: [bare, old],
    routes: [],
  });

  const cafe = deckItem('es-a2-cafe', 'en', deckFields('es-a2-cafe', 'es', 'a2', 'cafe'));
  const work = deckItem('es-b1-work', 'en', deckFields('es-b1-work', 'es', 'b1', 'work'));
  const control = matchSurface(fixSurface([cafe, work], DECKS_DIR), urls, matchOpts);
  assert.deepEqual(sortedBy(control.matched, byPath), [
    matchedOf(cafe, `${CARDS}/decks/es/a2/cafe`),
    matchedOf(work, `${CARDS}/decks/es/b1/work`),
  ]);
  assert.deepEqual(control.routes, ['/decks/<target>/<level>/<topic>']);
});

// ═══ Round 2: field routes that name one page each ═══
// A field template is a route only when it gives every item a page of its own.
// Example Cards keeps below-gate decks out of the sitemap on purpose, so deck files
// without a URL exist, and listing pages (/article, /blog/hub/grammar, the
// level hubs /decks/es/a2) must not become routes.

const deckEnCafe = () => deckItem('es-a2-cafe', 'en', deckFields('es-a2-cafe', 'es', 'a2', 'cafe'));
const deckRuCafe = () => deckItem('es-a2-cafe', 'ru', deckFields('es-a2-cafe', 'es', 'a2', 'cafe'));
const deckEnWork = () => deckItem('es-b1-work', 'en', deckFields('es-b1-work', 'es', 'b1', 'work'));
const deckEnShopping = () => deckItem('es-a2-shopping', 'en', deckFields('es-a2-shopping', 'es', 'a2', 'shopping'));
const deckEnNumbers = () => deckItem('es-a1-numbers', 'en', deckFields('es-a1-numbers', 'es', 'a1', 'numbers'));

// ─── AC-11: a route names one page per item ───

test('AC-11: below-gate decks that share target with a published deck are left unmatched — a template that keeps b1/work or a2/cafe literal gives several files one URL and is never chosen', () => {
  const cafe = deckEnCafe();
  const cafeRu = deckRuCafe();
  const work = deckEnWork();
  const shopping = deckEnShopping();
  const numbers = deckEnNumbers();
  // The live sitemap holds three deck URLs; shopping and numbers have none of their own.
  const urls = [`${CARDS}/pricing`, `${CARDS}/decks/es/b1/work`, `${CARDS}/ru/decks/es/a2/cafe`, `${CARDS}/decks/es/a2/cafe`];
  // The below-gate files come first, then again last: the answer does not depend on item order.
  for (const items of [[shopping, numbers, cafe, cafeRu, work], [work, cafeRu, cafe, numbers, shopping]]) {
    const result = matchSurface(fixSurface(items, DECKS_DIR), urls, matchOpts);
    assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath), unmatched: sortedBy(result.unmatched, byPath) }, {
      matched: sortedBy([
        matchedOf(cafe, `${CARDS}/decks/es/a2/cafe`),
        matchedOf(cafeRu, `${CARDS}/ru/decks/es/a2/cafe`),
        matchedOf(work, `${CARDS}/decks/es/b1/work`),
      ], byPath),
      unmatched: sortedBy([numbers, shopping], byPath),
      routes: ['/<locale>/decks/<target>/<level>/<topic>', '/decks/<target>/<level>/<topic>'],
    });
  }
});

test('AC-11: a template under which two items get one URL is dropped before ranking — it does not win with the most items, and it is not a route when it is the only candidate', () => {
  const dir = 'content/decks';
  const x1 = fieldItem('x1', { target: 'es', topic: 'x1' }, { dir });
  const x2 = fieldItem('x2', { target: 'es', topic: 'x2' }, { dir });
  const x3 = fieldItem('x3', { target: 'es', topic: 'x3' }, { dir });
  const hub = `${CARDS}/decks/es`;

  // Only the hub page: /decks/<target> is the one template, and it gives all three items /decks/es.
  const alone = matchSurface(fixSurface([x1, x2, x3], dir), [hub, `${CARDS}/pricing`], matchOpts);
  assert.deepEqual(alone, { matched: [], unmatched: [x1, x2, x3], routes: [] });

  // With leaf pages for x1 and x2 the hub template has the most items (3 against 2)
  // but is dropped; x3 has no page of its own.
  const leaves = [`${CARDS}/decks/es/x1`, `${CARDS}/decks/es/x2`];
  const result = matchSurface(fixSurface([x3, x1, x2], dir), [hub, ...leaves], matchOpts);
  assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
    matched: [matchedOf(x1, leaves[0]), matchedOf(x2, leaves[1])],
    unmatched: [x3],
    routes: ['/decks/<target>/<topic>'],
  });

  // Two items sharing a page are enough: the pair's template (2 items) is dropped
  // although the template of the one item with a page of its own has less support.
  const a1 = fieldItem('a1', { target: 'es', topic: 'ta1' }, { dir });
  const a2 = fieldItem('a2', { target: 'es', topic: 'ta2' }, { dir });
  const b1 = fieldItem('b1', { target: 'fr', topic: 'tb1' }, { dir });
  const pair = matchSurface(fixSurface([a1, a2, b1], dir), [hub, `${CARDS}/decks/fr/tb1`], matchOpts);
  assert.deepEqual(pair, {
    matched: [matchedOf(b1, `${CARDS}/decks/fr/tb1`)],
    unmatched: [a1, a2],
    routes: ['/decks/<target>/<topic>'],
  });
});

// ─── AC-12: listing pages are not routes ───

test('AC-12: items sharing type: article match no field route against /article, and hub: grammar items match none against /blog/hub/grammar', () => {
  const dir = 'content/blog';
  const articles = ['p1', 'p2', 'p3'].map((n) => fieldItem(n, { id: `post-${n}`, type: 'article' }, { dir }));
  const listing = matchSurface(fixSurface(articles, dir), [`${CARDS}/article`, `${CARDS}/pricing`], matchOpts);
  assert.deepEqual(listing, { matched: [], unmatched: articles, routes: [] });

  const grammar = ['g1', 'g2', 'g3'].map((n) => fieldItem(n, { id: `guide-${n}`, hub: 'grammar' }, { dir }));
  const hubPage = matchSurface(fixSurface(grammar, dir), [`${CARDS}/blog/hub/grammar`, `${CARDS}/pricing`], matchOpts);
  assert.deepEqual(hubPage, { matched: [], unmatched: grammar, routes: [] });
});

test('AC-12: listing pages next to real ones — the blog keeps its slug route and the genuine /blog/<id> field route, and no listing route is added', () => {
  const dir = 'content/blog';
  const listingFields = (id) => ({ id, type: 'article', hub: 'grammar' });
  // ser and estar match /blog/<slug>; their fields also fit the listing URLs, which must not matter.
  const ser = { ...fixItem('ser'), fields: listingFields('ser') };
  const estar = { ...fixItem('estar'), fields: listingFields('estar') };
  const a = fieldItem('a', listingFields('guide-a'), { dir });
  const b = fieldItem('b', listingFields('guide-b'), { dir });
  const c = fieldItem('c', listingFields('guide-c'), { dir });
  const urls = [`${CARDS}/blog/ser`, `${CARDS}/blog/estar`, `${CARDS}/article`, `${CARDS}/blog/hub/grammar`];
  const result = matchSurface(fixSurface([a, ser, b, estar, c], dir), urls, matchOpts);
  assert.deepEqual(sortedBy(result.matched, byPath), [
    matchedOf(estar, `${CARDS}/blog/estar`),
    matchedOf(ser, `${CARDS}/blog/ser`),
  ]);
  assert.deepEqual(sortedBy(result.unmatched, byPath), [a, b, c]);
  assert.deepEqual(result.routes, ['/blog/<slug>']);

  // Control: two more items whose id IS the last URL segment get the route /blog/<id>.
  const d = fieldItem('d', listingFields('d1'), { dir });
  const e = fieldItem('e', listingFields('e1'), { dir });
  const control = matchSurface(fixSurface([a, d, e, b, c], dir), [...urls, `${CARDS}/blog/d1`, `${CARDS}/blog/e1`], matchOpts);
  assert.deepEqual(sortedBy(control.matched, byPath), [matchedOf(d, `${CARDS}/blog/d1`), matchedOf(e, `${CARDS}/blog/e1`)]);
  assert.deepEqual(sortedBy(control.unmatched, byPath), [a, b, c]);
  assert.deepEqual(control.routes, ['/blog/<id>']);
});

// ─── AC-13: on a tie, the template with more fields wins ───

test('AC-13: with equal support and the folder in both, /decks/<target>/<level>/<topic> beats the level hubs /decks/<target>/<level>, which are shorter — but not a template with more items, or one that holds the folder', () => {
  const cafe = deckItem('es-a2-cafe', 'en', { target: 'es', level: 'a2', topic: 'cafe' });
  const work = deckItem('es-b1-work', 'en', { target: 'es', level: 'b1', topic: 'work' });
  const urls = [`${CARDS}/decks/es/a2`, `${CARDS}/decks/es/b1`, `${CARDS}/decks/es/b1/work`, `${CARDS}/decks/es/a2/cafe`];
  for (const items of [[cafe, work], [work, cafe]]) {
    const result = matchSurface(fixSurface(items, DECKS_DIR), urls, matchOpts);
    assert.deepEqual({ ...result, matched: sortedBy(result.matched, byPath) }, {
      matched: [matchedOf(cafe, `${CARDS}/decks/es/a2/cafe`), matchedOf(work, `${CARDS}/decks/es/b1/work`)],
      unmatched: [],
      routes: ['/decks/<target>/<level>/<topic>'],
    });
  }

  // Controls: the field count ranks below support and below the folder. A template with
  // fewer fields still wins on more items, or on holding the folder.
  const dir = 'content/guides';
  const x1 = fieldItem('x1', { target: 'es', topic: 'x1' }, { dir });
  const x2 = fieldItem('x2', { target: 'es', topic: 'x2' }, { dir });
  const x3 = fieldItem('x3', { target: 'es', topic: 'x3' }, { dir });
  const hubs = [`${CARDS}/guides/x1`, `${CARDS}/guides/x2`];
  const leaves = [`${CARDS}/decks/es/x1`, `${CARDS}/decks/es/x2`];

  // Equal support (2 each): /guides/<topic> holds the folder, /decks/<target>/<topic> has more fields.
  const folder = matchSurface(fixSurface([x1, x2], dir), [...leaves, ...hubs], matchOpts);
  assert.deepEqual(sortedBy(folder.matched, byPath), [matchedOf(x1, hubs[0]), matchedOf(x2, hubs[1])]);
  assert.deepEqual(folder.routes, ['/guides/<topic>']);

  // More support wins over more fields: /guides/<topic> has three items, the other only two.
  const guide3 = `${CARDS}/guides/x3`;
  const support = matchSurface(fixSurface([x1, x2, x3], dir), [...leaves, ...hubs, guide3], matchOpts);
  assert.deepEqual(sortedBy(support.matched, byPath), [matchedOf(x1, hubs[0]), matchedOf(x2, hubs[1]), matchedOf(x3, guide3)]);
  assert.deepEqual(support.routes, ['/guides/<topic>']);
});

// ─── AC-14: a one-segment template needs two items ───

test('AC-14: a /<key> field template needs at least two items — one docs/research item with section: blog is not routed to /blog', () => {
  const dir = 'docs/research';
  const only = fieldItem('r1', { section: 'blog' }, { dir });
  const one = matchSurface(fixSurface([only], dir), [`${CARDS}/blog`, `${CARDS}/pricing`], matchOpts);
  assert.deepEqual(one, { matched: [], unmatched: [only], routes: [] });

  // Two items give the template its floor: each has a page of its own.
  const blog = fieldItem('r1', { section: 'blog' }, { dir });
  const news = fieldItem('r2', { section: 'news' }, { dir });
  const two = matchSurface(fixSurface([news, blog], dir), [`${CARDS}/news`, `${CARDS}/blog`], matchOpts);
  assert.deepEqual(sortedBy(two.matched, byPath), [matchedOf(blog, `${CARDS}/blog`), matchedOf(news, `${CARDS}/news`)]);
  assert.deepEqual(two.unmatched, []);
  assert.deepEqual(two.routes, ['/<section>']);
});

// ─── AC-26: a field route ends in a field ───

test('AC-26: a field template whose last segment is literal is never a route — a duplicate deck file or one docs coincidence leaves the surface unrouted', () => {
  // A legacy copy of es-a2-cafe.en with the same fields gives the real template one
  // URL for two files, so it is dropped; /decks/<target>/a2/cafe must not take its place.
  const cafe = deckEnCafe();
  const cafeOld = deckItem('es-a2-cafe-old', 'en', deckFields('es-a2-cafe', 'es', 'a2', 'cafe'));
  const work = deckEnWork();
  const cafeRu = deckRuCafe();
  const urls = [`${CARDS}/decks/es/a2/cafe`, `${CARDS}/decks/es/b1/work`, `${CARDS}/ru/decks/es/a2/cafe`];
  const dup = matchSurface(fixSurface([cafe, cafeOld, work, cafeRu], DECKS_DIR), urls, matchOpts);
  assert.deepEqual({ ...dup, unmatched: sortedBy(dup.unmatched, byPath) }, {
    matched: [],
    unmatched: sortedBy([cafe, cafeOld, work, cafeRu], byPath),
    routes: [],
  });

  // One docs file whose type equals the first segment of /blog/editorial: not /<type>/editorial.
  const dir = 'docs/research';
  const typed = fieldItem('x', { type: 'blog' }, { dir });
  const plain = fieldItem('y', {}, { dir });
  const docs = matchSurface(fixSurface([typed, plain], dir), [`${CARDS}/blog/ser-vs-estar`, `${CARDS}/blog/editorial`], matchOpts);
  assert.deepEqual(docs, { matched: [], unmatched: [typed, plain], routes: [] });

  // Control: without the legacy copy the same decks keep their route.
  const live = matchSurface(fixSurface([cafe, work, cafeRu], DECKS_DIR), urls, matchOpts);
  assert.deepEqual(live.routes, ['/<locale>/decks/<target>/<level>/<topic>', '/decks/<target>/<level>/<topic>']);
  assert.equal(live.matched.length, 3);
});

// ─── AC-15: the fallback runs for every item without a slug hit ───

test('AC-15: an item whose slug is a one-item route (pricing) falls back to its fields beside a sibling that matches only by fields', () => {
  const pricing = {
    path: `${DECKS_DIR}/pricing.en.md`,
    slug: 'pricing',
    locale: 'en',
    title: 'Deck pricing',
    fields: deckFields('es-a1-money', 'es', 'a1', 'money'),
  };
  const cafe = deckEnCafe();
  const urls = [`${CARDS}/pricing`, `${CARDS}/decks/es/a1/money`, `${CARDS}/decks/es/a2/cafe`];
  const result = matchSurface(fixSurface([cafe, pricing], DECKS_DIR), urls, matchOpts);
  assert.deepEqual(sortedBy(result.matched, byPath), sortedBy([
    matchedOf(cafe, `${CARDS}/decks/es/a2/cafe`),
    matchedOf(pricing, `${CARDS}/decks/es/a1/money`),
  ], byPath));
  assert.deepEqual(result.unmatched, []);
  assert.deepEqual(result.routes, ['/decks/<target>/<level>/<topic>']);
});

test('AC-15: an item whose slug matches only a template that is not the dominant one falls back to its fields', () => {
  const dir = 'content/shelf';
  const a = { ...fixItem('a', 'en', dir), fields: {} };
  const b = { ...fixItem('b', 'en', dir), fields: {} };
  // c's slug fits /legacy/<slug>, a template with one item; its fields fit /shelf/<target>/<topic>.
  const c = { ...fixItem('c', 'en', dir), fields: { target: 'es', topic: 'cafe' } };
  const urls = [`${CARDS}/blog/a`, `${CARDS}/blog/b`, `${CARDS}/legacy/c`, `${CARDS}/shelf/es/cafe`];
  const result = matchSurface(fixSurface([c, a, b], dir), urls, matchOpts);
  assert.deepEqual(sortedBy(result.matched, byPath), [
    matchedOf(a, `${CARDS}/blog/a`),
    matchedOf(b, `${CARDS}/blog/b`),
    matchedOf(c, `${CARDS}/shelf/es/cafe`),
  ]);
  assert.deepEqual(result.unmatched, []);
  assert.deepEqual(result.routes, ['/blog/<slug>', '/shelf/<target>/<topic>']);

  // Control: with fields that fit nothing, c stays unmatched (its slug hit is not a route).
  const lost = { ...c, fields: { target: 'fr', topic: 'bistro' } };
  const control = matchSurface(fixSurface([lost, a, b], dir), urls, matchOpts);
  assert.deepEqual(sortedBy(control.matched, byPath), [matchedOf(a, `${CARDS}/blog/a`), matchedOf(b, `${CARDS}/blog/b`)]);
  assert.deepEqual(control.unmatched, [lost]);
  assert.deepEqual(control.routes, ['/blog/<slug>']);
});

// ─── AC-19: "." and ".." are not field values ───

test('AC-19: fieldValue returns null for "." and "..", with or without spaces around them, and keeps other dotted values', () => {
  for (const value of ['.', '..', ' . ', '  ..  ']) assert.equal(fieldValue(value), null, JSON.stringify(value));
  for (const [value, expected] of [['a.b', 'a.b'], ['.hidden', '.hidden'], ['a..b', 'a..b'], ['v1.2', 'v1.2'], [1.5, '1.5'], ['  es  ', 'es']]) {
    assert.equal(fieldValue(value), expected, JSON.stringify(value));
  }

  // Through inferSurfaces: a topic of ".." and a level of "." are no fields; the other values stay.
  const files = [
    { path: 'content/shelf/one.md', frontmatter: { title: 'One', topic: '..', level: '.', target: 'es', version: 'a.b' } },
    { path: 'content/shelf/two.md', frontmatter: { title: 'Two', topic: 'cafe', level: 'a2' } },
  ];
  const [surface] = inferSurfaces(files);
  const [one, two] = sortedBy(surface.items, byPath);
  assert.deepEqual(one.fields, { target: 'es', version: 'a.b' });
  assert.deepEqual(two.fields, { topic: 'cafe', level: 'a2' });
});

// ─── AC-25: field matching stays fast on a large sitemap ───

test('AC-25: 200 items whose slugs and fields match nothing, against a 5,000-URL sitemap, are matched in under 1.5 seconds', () => {
  // Deep URLs (six segments) and items with many scalar fields (40) make comparing every
  // item with every URL cost seconds, while an index of the URLs' segments costs milliseconds.
  const urls = [];
  for (let i = 0; i < 5000; i++) {
    const prefix = i % 2 ? '/ru' : '';
    urls.push(`${CARDS}${prefix}/blog/area-${i % 7}/topic-${i % 11}/series-${i % 13}/vol-${i % 3}/page-${i}`);
  }
  const items = [];
  for (let i = 0; i < 200; i++) {
    const locale = i % 2 ? 'ru' : 'en';
    const fields = { id: `entry-${i}`, type: 'article', hub: 'grammar', target: 'fr', level: 'c2', topic: `zz-${i}` };
    for (let k = 0; k < 34; k++) fields[`extra${k}`] = `value-${k}-${i}`;
    items.push({ path: `content/blog/entry-${i}.${locale}.md`, slug: `entry-${i}`, locale, title: `Entry ${i}`, fields });
  }
  const surface = fixSurface(items);

  const started = performance.now();
  const result = matchSurface(surface, urls, matchOpts);
  const elapsed = performance.now() - started;

  assert.equal(result.matched.length, 0);
  assert.equal(result.unmatched.length, 200);
  assert.deepEqual(result.routes, []);
  assert.ok(elapsed < 1500, `matching took ${Math.round(elapsed)} ms, the bound is 1500 ms`);

  // Control, untimed: the same sitemap still places items whose fields do fit, even at the end of the list.
  const cafe = deckEnCafe();
  const work = deckEnWork();
  const tail = [`${CARDS}/decks/es/a2/cafe`, `${CARDS}/decks/es/b1/work`];
  const control = matchSurface(fixSurface([cafe, work], DECKS_DIR), [...urls, ...tail], matchOpts);
  assert.deepEqual(sortedBy(control.matched, byPath), [matchedOf(cafe, tail[0]), matchedOf(work, tail[1])]);
  assert.deepEqual(control.routes, ['/decks/<target>/<level>/<topic>']);
});

// ─── trailing slashes: a static build serves /blog/<slug>/ ───

test('matchSurface keeps a trailing slash in the route when the sitemap URLs carry one', () => {
  const surface = inferSurfaces([
    { path: 'content/blog/alpha.md', frontmatter: { title: 'Alpha' } },
    { path: 'content/blog/beta.md', frontmatter: { title: 'Beta' } },
  ])[0];
  const slashed = matchSurface(surface, ['https://acme.example/blog/', 'https://acme.example/blog/alpha/', 'https://acme.example/blog/beta/'], {
    origin: 'https://acme.example', defaultLocale: 'en',
  });
  assert.deepEqual(slashed.routes, ['/blog/<slug>/']);
  assert.deepEqual(slashed.matched.map((m) => m.url).sort(), ['https://acme.example/blog/alpha/', 'https://acme.example/blog/beta/']);

  // Positive control: the same surface without slashes keeps today's route.
  const bare = matchSurface(surface, ['https://acme.example/blog/alpha', 'https://acme.example/blog/beta'], {
    origin: 'https://acme.example', defaultLocale: 'en',
  });
  assert.deepEqual(bare.routes, ['/blog/<slug>']);
});

test('a one-segment route with a trailing slash (/<slug>/) still needs two items, like /<slug>', () => {
  const surface = inferSurfaces([
    { path: 'content/pages/about.md', frontmatter: { title: 'About' } },
    { path: 'content/pages/team.md', frontmatter: { title: 'Team' } },
  ])[0];
  const one = matchSurface(surface, ['https://acme.example/about/'], { origin: 'https://acme.example', defaultLocale: 'en' });
  assert.deepEqual(one.routes, []);
  const two = matchSurface(surface, ['https://acme.example/about/', 'https://acme.example/team/'], { origin: 'https://acme.example', defaultLocale: 'en' });
  assert.deepEqual(two.routes, ['/<slug>/']);
});
