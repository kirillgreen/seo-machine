// validate-page — acceptance tests for scripts/validate-page.mjs.
// The script checks a drafted page against the contract its surface already
// follows, learned from the files on disk, and catches the machine's leftovers.
// Fixtures mirror the two pilots: an Example Cards-like `<slug>.<locale>.md` blog with a
// shared `id`, and an Example Yachts-like `<locale>/<id>--<id>-<slug>.md` insights folder
// with `language`, `material_id` and `canonical_url`. Each test builds its repo
// and workspace in a fresh temp home. No network.
//
// The module is imported lazily so that each test fails on its own while
// scripts/validate-page.mjs does not exist yet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'validate-page.mjs');

let modPromise;
const api = () => (modPromise ??= import('../scripts/validate-page.mjs'));

// ─── Example Cards-like fixture ───

const CARDS_SITE = 'cards.example.com';
const CARDS_ORIGIN = 'https://cards.example.com';
const BLOG = 'packages/frontend/content/blog';
const CARDS_KEYS = ['description', 'hub', 'id', 'locale', 'published', 'slug', 'title', 'type', 'updated'];
const CARDS_SURFACE = {
  dir: BLOG,
  pattern: '<slug>.<locale>.md',
  count: 4,
  locales: ['en', 'ru'],
  keys: CARDS_KEYS,
  routes: ['/<locale>/blog/<slug>', '/blog/<slug>'],
};

function doc(lines, body = 'Body text.\n') {
  return ['---', ...lines, '---', '', body].join('\n');
}

function cardsFm({ id, locale, slug, review = true, cta = true, omit = [], extra = [] }) {
  const lines = [
    `id: ${id}`,
    'type: article',
    'hub: learning',
    `locale: ${locale}`,
    'title: "An Example Cards article on interleaved practice"',
    'description: "A short description."',
    slug === undefined ? null : `slug: ${slug}`,
    'published: 2026-03-01',
    'updated: 2026-03-02',
  ].filter((line) => line !== null && !omit.includes(line.split(':')[0]));
  if (review) lines.push('review:', '  reviewer: ana', '  date: 2026-03-02');
  if (cta) lines.push('cta:', '  label: "Try Example Cards"', '  href: /app');
  return [...lines, ...extra];
}

// 4 files: review on 3 of 4, cta on 2 of 4 (exactly half).
// With `third`: 5 files, review on 4 of 5, cta on 2 of 5 (just below half).
function cardsExisting({ third = false } = {}) {
  const files = {
    [`${BLOG}/how-to-make-flashcards.en.md`]: doc(cardsFm({ id: 'art-1', locale: 'en', slug: 'how-to-make-flashcards' })),
    [`${BLOG}/how-to-make-flashcards.ru.md`]: doc(cardsFm({ id: 'art-1', locale: 'ru', slug: 'how-to-make-flashcards' })),
    [`${BLOG}/spaced-repetition.en.md`]: doc(cardsFm({ id: 'art-2', locale: 'en', slug: 'spaced-repetition', cta: false })),
    [`${BLOG}/spaced-repetition.ru.md`]: doc(
      cardsFm({ id: 'art-2', locale: 'ru', slug: 'spaced-repetition', review: false, cta: false }),
    ),
    // Not of the surface: no locale part, and a subfolder. Neither has `hub`.
    [`${BLOG}/README.md`]: '# Blog\n',
    [`${BLOG}/drafts/old.en.md`]: doc(['id: old', 'locale: en', 'title: "Old"', 'slug: old']),
  };
  if (third) {
    files[`${BLOG}/active-recall.en.md`] = doc(cardsFm({ id: 'art-3', locale: 'en', slug: 'active-recall', cta: false }));
  }
  return files;
}

function cardsPages({ third = false } = {}) {
  const urls = [
    `${CARDS_ORIGIN}/blog/how-to-make-flashcards`,
    `${CARDS_ORIGIN}/ru/blog/how-to-make-flashcards`,
    `${CARDS_ORIGIN}/blog/spaced-repetition`,
    `${CARDS_ORIGIN}/ru/blog/spaced-repetition`,
  ];
  if (third) urls.push(`${CARDS_ORIGIN}/blog/active-recall`);
  return urls.map((url) => ({ url, source: 'existing', surface: true }));
}

const DRAFT_RU = `${BLOG}/interleaving.ru.md`;
const GOOD_CARDS_BODY = 'Mix topics while you study.\n\n[Попробовать Example Cards](https://cards.example.com/app?ref=seo-interleaving)\n';

function cardsDraft(opts = {}, body = GOOD_CARDS_BODY) {
  return doc(cardsFm({ id: 'art-9', locale: 'ru', slug: 'interleaving', ...opts }), body);
}

// ─── Example Yachts-like fixture ───

const YACHTS_SITE = 'yachts.test';
const YACHTS_ORIGIN = 'https://yachts.test';
const INSIGHTS = 'content/insights';
const YACHTS_SURFACE = {
  dir: INSIGHTS,
  pattern: '<locale>/<slug>.md',
  count: 3,
  locales: ['en', 'ru'],
  keys: ['canonical_url', 'language', 'material_id', 'publication_approved', 'slug', 'title'],
  routes: ['/<locale>/insights/<slug>', '/insights/<slug>'],
};

function yachtsFm({ id, lang, slug, canonical = null, approved = true, omit = [], extra = [] }) {
  return [
    `material_id: ${id}`,
    `language: ${lang}`,
    'title: "An Example Yachts insight on marina fees this season"',
    slug === undefined ? null : `slug: ${slug}`,
    `canonical_url: ${canonical === null ? 'null' : `"${canonical}"`}`,
    `publication_approved: ${approved}`,
    ...extra,
  ].filter((line) => line !== null && !omit.includes(line.split(':')[0]));
}

function yachtsExisting() {
  return {
    [`${INSIGHTS}/en/A001--A001-yacht-charter-costs.md`]: doc(yachtsFm({ id: 'A001', lang: 'en', slug: 'yacht-charter-costs' })),
    [`${INSIGHTS}/ru/A001--A001-yacht-charter-costs.md`]: doc(
      yachtsFm({ id: 'A001', lang: 'ru', slug: 'yacht-charter-costs', canonical: `${YACHTS_ORIGIN}/ru/insights/yacht-charter-costs` }),
    ),
    [`${INSIGHTS}/en/A002--A002-crew-tipping.md`]: doc(
      yachtsFm({ id: 'A002', lang: 'en', slug: 'crew-tipping', canonical: `${YACHTS_ORIGIN}/insights/crew-tipping` }),
    ),
    [`${INSIGHTS}/README.md`]: '# Insights\n',
  };
}

const YACHTS_PAGES = [
  `${YACHTS_ORIGIN}/insights/yacht-charter-costs`,
  `${YACHTS_ORIGIN}/ru/insights/yacht-charter-costs`,
  `${YACHTS_ORIGIN}/insights/crew-tipping`,
].map((url) => ({ url, source: 'existing', surface: true }));

const YACHTS_DRAFT_RU = `${INSIGHTS}/ru/A009--A009-marina-fees.md`;
const GOOD_YACHTS_BODY = 'Marina fees differ by season.\n\n[Book a call](https://yachts.test/contact?ref=seo-marina-fees)\n';

function yachtsDraft(opts = {}, body = GOOD_YACHTS_BODY) {
  return doc(
    yachtsFm({ id: 'A009', lang: 'ru', slug: 'marina-fees', canonical: `${YACHTS_ORIGIN}/ru/insights/marina-fees`, approved: false, ...opts }),
    body,
  );
}

// ─── Harness ───

async function setup(t, { site, origin, files, inventory, pages, config }) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-validate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  await mkdir(repo, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
    await writeFile(path.join(repo, rel), content);
  }
  const ws = path.join(home, 'seo-machine', site);
  await mkdir(ws, { recursive: true });
  const cfg = config === undefined ? { origin, repo } : config;
  if (cfg !== null) await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
  if (inventory !== null) await writeFile(path.join(ws, 'inventory.json'), JSON.stringify(inventory, null, 2));
  if (pages !== null) await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  return { home, ws, repo, site };
}

async function cardsCase(t, { drafts = {}, third = false, existing, pages, surfaces, defaultLocale = 'en', config, inventory } = {}) {
  const files = { ...(existing ?? cardsExisting({ third })), ...drafts };
  return setup(t, {
    site: CARDS_SITE,
    origin: CARDS_ORIGIN,
    files,
    inventory: inventory === undefined ? { origin: CARDS_ORIGIN, defaultLocale, surfaces: surfaces ?? [CARDS_SURFACE] } : inventory,
    pages: pages === undefined ? cardsPages({ third }) : pages,
    config,
  });
}

async function yachtsCase(t, { drafts = {}, pages, surfaces, config, inventory } = {}) {
  return setup(t, {
    site: YACHTS_SITE,
    origin: YACHTS_ORIGIN,
    files: { ...yachtsExisting(), ...drafts },
    inventory: inventory === undefined ? { origin: YACHTS_ORIGIN, defaultLocale: 'en', surfaces: surfaces ?? [YACHTS_SURFACE] } : inventory,
    pages: pages === undefined ? YACHTS_PAGES : pages,
    config,
  });
}

async function validate(ctx, file, extra = {}) {
  const { runValidatePage } = await api();
  return runValidatePage({ site: ctx.site, home: ctx.home, env: {}, file, repo: ctx.repo, ...extra });
}

const find = (result, name) => result.checks.find((c) => c.check === name);
const statusOf = (result, name) => find(result, name)?.status;
const names = (result) => result.checks.map((c) => c.check);

function runCli(args, home) {
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, cwd: REPO_ROOT, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

const formatLine = (c) => (c.status === 'ok' ? `ok ${c.check}` : `${c.status} ${c.check} — ${c.reason}`);

async function snapshot(dir) {
  const out = {};
  async function walk(rel) {
    for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) {
        out[`${r}/`] = 'dir';
        await walk(r);
      } else {
        out[r] = await readFile(path.join(dir, r), 'utf8');
      }
    }
  }
  await walk('');
  return out;
}

// ─── Happy paths ───

test('a clean Example Cards-like translation draft passes every check with no warnings', async (t) => {
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft() } });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(r.fails, 0);
  assert.equal(r.warns, 0);
  assert.equal(r.url, 'https://cards.example.com/ru/blog/interleaving');
  assert.equal(r.pageId, 'interleaving');
  for (const name of ['surface_folder', 'file_name', 'locale_known', 'frontmatter', 'locale_match', 'slug_file', 'unique:id', 'new_page', 'tk_markers', 'cta_ref']) {
    assert.equal(statusOf(r, name), 'ok', name);
  }
  assert.deepEqual(r.checks.filter((c) => c.status !== 'ok'), []);
}); // AC-1..AC-15 happy path (Example Cards)

test('a clean Example Yachts-like draft passes every check, canonical_url and material_id included', async (t) => {
  const ctx = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft() } });
  const r = await validate(ctx, YACHTS_DRAFT_RU);

  assert.equal(r.fails, 0);
  assert.equal(r.warns, 0);
  assert.equal(r.url, 'https://yachts.test/ru/insights/marina-fees');
  assert.equal(r.pageId, 'marina-fees');
  for (const name of ['surface_folder', 'file_name', 'locale_known', 'frontmatter', 'locale_match', 'slug_file', 'unique:material_id', 'canonical_match', 'new_page', 'tk_markers', 'cta_ref']) {
    assert.equal(statusOf(r, name), 'ok', name);
  }
  assert.deepEqual(r.checks.filter((c) => c.status !== 'ok'), []);
}); // AC-1..AC-15 happy path (Example Yachts)

test('checks come in the documented order', async (t) => {
  const ctx = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ omit: ['title'] }) } });
  const r = await validate(ctx, YACHTS_DRAFT_RU);
  const all = names(r);

  // The page_id, raw_html and mdx_code checks have no documented position, so
  // only the order of the checks named here is pinned.
  const ORDERED = ['surface_folder', 'file_name', 'locale_known', 'frontmatter', 'locale_match', 'slug_file', 'canonical_match', 'new_page', 'tk_markers', 'cta_ref'];
  assert.deepEqual(all.filter((n) => ORDERED.includes(n)), ORDERED);
  const at = (n) => all.indexOf(n);
  assert.equal(statusOf(r, 'required_key:title'), 'fail');
  assert.ok(at('required_key:title') > at('frontmatter') && at('required_key:title') < at('locale_match'));
  for (const n of all.filter((x) => x.startsWith('required_key:') || x.startsWith('usual_key:'))) {
    assert.ok(at(n) > at('frontmatter') && at(n) < at('locale_match'), n);
  }
  for (const n of all.filter((x) => x.startsWith('unique:'))) {
    assert.ok(at(n) > at('slug_file') && at(n) < at('canonical_match'), n);
  }
}); // checks order

// ─── Identity ───

test('the surface is the one whose dir is the longest path prefix of the file', async (t) => {
  const pages = { dir: 'packages/frontend/content', pattern: '<slug>.md', locales: [], keys: ['title'], routes: ['/<slug>'] };
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft() }, surfaces: [pages, CARDS_SURFACE] });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'surface_folder'), 'ok');
  assert.equal(statusOf(r, 'file_name'), 'ok');
  assert.equal(r.url, 'https://cards.example.com/ru/blog/interleaving');
}); // AC-1

test('a file under no surface dir fails surface_folder alone; a sibling folder sharing the name prefix does not match', async (t) => {
  const file = 'content/insights-old/en/A009--A009-marina-fees.md';
  const ctx = await yachtsCase(t, { drafts: { [file]: yachtsDraft({ lang: 'en' }) } });
  const r = await validate(ctx, file);

  assert.equal(r.checks.length, 1);
  assert.equal(r.checks[0].check, 'surface_folder');
  assert.equal(r.checks[0].status, 'fail');
  assert.equal(r.fails, 1);
  assert.equal(r.warns, 0);

  const cli = await runCli(['--site', YACHTS_SITE, '--file', file, '--repo', ctx.repo], ctx.home);
  assert.equal(cli.code, 3);
  const lines = cli.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `validate-page ${file}: 1 fail · 0 warn`);
  assert.ok(lines[1].startsWith('fail surface_folder — '), lines[1]);
}); // AC-1

test('<slug>.<locale>.md accepts one file name in dir and refuses a subfolder or a missing locale part', async (t) => {
  const nested = `${BLOG}/sub/interleaving.ru.md`;
  const noLocale = `${BLOG}/interleaving.md`;
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft(), [nested]: cardsDraft(), [noLocale]: cardsDraft() } });

  assert.equal(statusOf(await validate(ctx, DRAFT_RU), 'file_name'), 'ok');
  assert.equal(statusOf(await validate(ctx, nested), 'file_name'), 'fail');
  assert.equal(statusOf(await validate(ctx, noLocale), 'file_name'), 'fail');
}); // AC-2

test('<locale>/<slug>.md needs exactly one folder level', async (t) => {
  const flat = `${INSIGHTS}/A009--A009-marina-fees.md`;
  const deep = `${INSIGHTS}/ru/extra/A009--A009-marina-fees.md`;
  const ctx = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft(), [flat]: yachtsDraft(), [deep]: yachtsDraft() } });

  assert.equal(statusOf(await validate(ctx, YACHTS_DRAFT_RU), 'file_name'), 'ok');
  assert.equal(statusOf(await validate(ctx, flat), 'file_name'), 'fail');
  assert.equal(statusOf(await validate(ctx, deep), 'file_name'), 'fail');
}); // AC-2

test('<slug>.md lives directly in dir, has no file locale, and uses the route without <locale>', async (t) => {
  const surface = { dir: 'docs/guides', pattern: '<slug>.md', locales: [], keys: ['slug', 'title'], routes: ['/guides/<slug>'] };
  const guide = (slug) => doc(['title: "Guide"', `slug: ${slug}`, 'locale: de']);
  const ctx = await setup(t, {
    site: CARDS_SITE,
    origin: CARDS_ORIGIN,
    files: {
      'docs/guides/install.md': guide('install'),
      'docs/guides/upgrade.md': guide('upgrade'),
      'docs/guides/setup.md': guide('setup'),
      'docs/guides/en/setup.md': guide('setup'),
    },
    inventory: { origin: CARDS_ORIGIN, defaultLocale: 'en', surfaces: [surface] },
    pages: [],
  });

  const r = await validate(ctx, 'docs/guides/setup.md');
  assert.equal(statusOf(r, 'file_name'), 'ok');
  assert.equal(r.url, 'https://cards.example.com/guides/setup');
  assert.equal(find(r, 'locale_match'), undefined);
  assert.notEqual(statusOf(r, 'locale_known'), 'warn');

  assert.equal(statusOf(await validate(ctx, 'docs/guides/en/setup.md'), 'file_name'), 'fail');
}); // AC-2, AC-7 skip, AC-10

test('an .mdx draft in a surface whose pattern says .md fails file_name', async (t) => {
  const mdx = `${BLOG}/interleaving.ru.mdx`;
  const ctx = await cardsCase(t, { drafts: { [mdx]: cardsDraft() } });
  assert.equal(statusOf(await validate(ctx, mdx), 'file_name'), 'fail');
}); // EC-2

test('a file locale missing from the surface locales warns new locale <x>', async (t) => {
  const de = `${BLOG}/interleaving.de.md`;
  const ctx = await cardsCase(t, { drafts: { [de]: cardsDraft({ locale: 'de' }, GOOD_CARDS_BODY) } });
  const r = await validate(ctx, de);

  assert.equal(statusOf(r, 'locale_known'), 'warn');
  assert.equal(find(r, 'locale_known').reason, 'new locale de');
}); // AC-3

test('the page slug is the frontmatter slug when non-empty, else the file stem; the page-id is that slug', async (t) => {
  const withSlug = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ slug: 'mixing-topics' }) } });
  const a = await validate(withSlug, DRAFT_RU);
  assert.equal(a.pageId, 'mixing-topics');
  assert.equal(a.url, 'https://cards.example.com/ru/blog/mixing-topics');

  const emptySlug = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ slug: '""' }) } });
  const b = await validate(emptySlug, DRAFT_RU);
  assert.equal(b.pageId, 'interleaving');
  assert.equal(b.url, 'https://cards.example.com/ru/blog/interleaving');

  const yachts = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ omit: ['slug'] }) } });
  const c = await validate(yachts, YACHTS_DRAFT_RU);
  assert.equal(c.pageId, 'A009--A009-marina-fees');
}); // AC-4

// ─── Contract learned from existing files ───

test('a draft whose frontmatter does not parse fails frontmatter and skips the contract checks', async (t) => {
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: `# No frontmatter\n\n${GOOD_CARDS_BODY}` } });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'frontmatter'), 'fail');
  const skipped = names(r).filter(
    (n) =>
      n.startsWith('required_key:') ||
      n.startsWith('usual_key:') ||
      n.startsWith('unique:') ||
      ['no_examples', 'locale_match', 'slug_file', 'canonical_match'].includes(n),
  );
  assert.deepEqual(skipped, []);
  assert.equal(statusOf(r, 'tk_markers'), 'ok');
  assert.equal(statusOf(r, 'cta_ref'), 'ok');
}); // AC-5

test('a key present in every existing file is required; each missing one fails, and files outside the pattern do not count', async (t) => {
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ omit: ['hub', 'description'] }) } });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'required_key:hub'), 'fail');
  assert.equal(statusOf(r, 'required_key:description'), 'fail');
  assert.notEqual(statusOf(r, 'required_key:title'), 'fail');
  assert.equal(find(r, 'required_key:review'), undefined); // on 3 of 4 → usual, not required
  assert.equal(r.fails, 2);
  assert.equal(r.warns, 0);
}); // AC-6 required, Existing files

test('presence counts: canonical_url: null satisfies a required canonical_url, a missing line fails it', async (t) => {
  const nullCanon = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ canonical: null }) } });
  const a = await validate(nullCanon, YACHTS_DRAFT_RU);
  assert.notEqual(statusOf(a, 'required_key:canonical_url'), 'fail');
  assert.equal(find(a, 'canonical_match'), undefined);
  assert.equal(a.fails, 0);

  const missing = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ omit: ['canonical_url'] }) } });
  const b = await validate(missing, YACHTS_DRAFT_RU);
  assert.equal(statusOf(b, 'required_key:canonical_url'), 'fail');
  assert.equal(b.fails, 1);
}); // AC-6 presence, AC-11 null

test('a key on exactly half of the existing files warns usual_key when the draft lacks it', async (t) => {
  // 4 files: review on 3, cta on 2.
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ review: false, cta: false }) } });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'usual_key:review'), 'warn');
  assert.equal(statusOf(r, 'usual_key:cta'), 'warn');
  assert.equal(r.warns, 2);
  assert.equal(r.fails, 0);
}); // AC-6 usual, threshold exactly half

test('a key on just below half of the existing files is not usual', async (t) => {
  // 5 files: review on 4, cta on 2.
  const ctx = await cardsCase(t, { third: true, drafts: { [DRAFT_RU]: cardsDraft({ review: false, cta: false }) } });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'usual_key:review'), 'warn');
  assert.equal(find(r, 'usual_key:cta'), undefined);
  assert.equal(r.warns, 1);
  assert.equal(r.fails, 0);
}); // AC-6 usual, threshold below half

test('with no existing files there are no key requirements and one no_examples warn', async (t) => {
  const ctx = await cardsCase(t, {
    existing: { [`${BLOG}/README.md`]: '# Blog\n' },
    pages: [],
    drafts: { [DRAFT_RU]: cardsDraft({ omit: ['hub', 'type'], review: false, cta: false }) },
  });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'no_examples'), 'warn');
  assert.equal(r.checks.filter((c) => c.check === 'no_examples').length, 1);
  assert.equal(r.fails, 0);
  assert.equal(r.warns, 1);
}); // AC-6 no_examples

test('with one existing file every one of its keys is required', async (t) => {
  const ctx = await cardsCase(t, {
    existing: { [`${BLOG}/how-to-make-flashcards.en.md`]: cardsExisting()[`${BLOG}/how-to-make-flashcards.en.md`] },
    pages: [],
    drafts: { [DRAFT_RU]: cardsDraft({ cta: false }) },
  });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'required_key:cta'), 'fail');
  assert.equal(find(r, 'usual_key:cta'), undefined);
  assert.equal(r.fails, 1);
}); // EC-1

test('locale_match compares the frontmatter locale with the file locale, case-insensitively', async (t) => {
  const wrong = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ locale: 'en' }) } });
  assert.equal(statusOf(await validate(wrong, DRAFT_RU), 'locale_match'), 'fail');

  const upper = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ locale: 'RU' }) } });
  assert.equal(statusOf(await validate(upper, DRAFT_RU), 'locale_match'), 'ok');
}); // AC-7

test('locale_match falls back to language, and locale wins when both are present', async (t) => {
  const wrong = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ lang: 'en' }) } });
  assert.equal(statusOf(await validate(wrong, YACHTS_DRAFT_RU), 'locale_match'), 'fail');

  const upper = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ lang: 'RU' }) } });
  assert.equal(statusOf(await validate(upper, YACHTS_DRAFT_RU), 'locale_match'), 'ok');

  const both = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ lang: 'en', extra: ['locale: ru'] }) } });
  assert.equal(statusOf(await validate(both, YACHTS_DRAFT_RU), 'locale_match'), 'ok');
}); // AC-7

test('when every existing stem equals its slug, the draft stem must equal its slug', async (t) => {
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ slug: 'mixing-topics' }) } });
  assert.equal(statusOf(await validate(ctx, DRAFT_RU), 'slug_file'), 'fail');
  // the matching case passes in the Example Cards happy path
}); // AC-8 equal

test('when every existing stem ends with -<slug>, the draft stem must too; an equal stem is not enough', async (t) => {
  // one draft per repo: a second draft would itself become an example
  const otherSlug = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ slug: 'harbour-fees' }) } });
  assert.equal(statusOf(await validate(otherSlug, YACHTS_DRAFT_RU), 'slug_file'), 'fail');

  const bare = `${INSIGHTS}/ru/marina-fees.md`;
  const equalStem = await yachtsCase(t, { drafts: { [bare]: yachtsDraft() } });
  assert.equal(statusOf(await validate(equalStem, bare), 'slug_file'), 'fail');

  const good = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft() } });
  assert.equal(statusOf(await validate(good, YACHTS_DRAFT_RU), 'slug_file'), 'ok');
}); // AC-8 suffix

test('slug_file is skipped when the existing files follow no single relation, or the draft has no slug', async (t) => {
  const odd = { [`${BLOG}/flashcards-guide.en.md`]: doc(cardsFm({ id: 'art-5', locale: 'en', slug: 'guide' })) };
  const mixed = await cardsCase(t, {
    existing: { ...cardsExisting(), ...odd },
    drafts: { [DRAFT_RU]: cardsDraft({ slug: 'mixing-topics' }) },
  });
  assert.equal(find(await validate(mixed, DRAFT_RU), 'slug_file'), undefined);

  const noSlug = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ slug: undefined }) } });
  assert.equal(find(await validate(noSlug, DRAFT_RU), 'slug_file'), undefined);

  // control: without the odd file the same mismatched draft fails
  const control = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ slug: 'mixing-topics' }) } });
  assert.equal(statusOf(await validate(control, DRAFT_RU), 'slug_file'), 'fail');
}); // AC-8 skipped

test('an id already used in the same file locale fails unique:id; the same id in another locale is fine', async (t) => {
  const en = `${BLOG}/interleaving.en.md`;
  const sameLocale = await cardsCase(t, { third: true, drafts: { [en]: cardsDraft({ id: 'art-3', locale: 'en' }) } });
  assert.equal(statusOf(await validate(sameLocale, en), 'unique:id'), 'fail');

  const otherLocale = await cardsCase(t, { third: true, drafts: { [DRAFT_RU]: cardsDraft({ id: 'art-3' }) } });
  assert.notEqual(statusOf(await validate(otherLocale, DRAFT_RU), 'unique:id'), 'fail');

  const sharedInRu = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ id: 'art-1' }) } });
  assert.equal(statusOf(await validate(sharedInRu, DRAFT_RU), 'unique:id'), 'fail');
}); // AC-9

test('a key ending in _id is unique per locale too (Example Yachts material_id)', async (t) => {
  const en = `${INSIGHTS}/en/A002--A002-marina-fees.md`;
  const sameLocale = await yachtsCase(t, { drafts: { [en]: yachtsDraft({ id: 'A002', lang: 'en', canonical: null }) } });
  assert.equal(statusOf(await validate(sameLocale, en), 'unique:material_id'), 'fail');

  const ru = `${INSIGHTS}/ru/A002--A002-marina-fees.md`;
  const otherLocale = await yachtsCase(t, { drafts: { [ru]: yachtsDraft({ id: 'A002' }) } });
  assert.notEqual(statusOf(await validate(otherLocale, ru), 'unique:material_id'), 'fail');
}); // AC-9

// ─── URL and collisions ───

test('the default locale uses the route without <locale>, another locale the route with it', async (t) => {
  const en = `${BLOG}/interleaving.en.md`;
  const ctx = await cardsCase(t, { drafts: { [en]: cardsDraft({ locale: 'en' }), [DRAFT_RU]: cardsDraft() } });
  assert.equal((await validate(ctx, en)).url, 'https://cards.example.com/blog/interleaving');
  assert.equal((await validate(ctx, DRAFT_RU)).url, 'https://cards.example.com/ru/blog/interleaving');

  const upperDefault = await cardsCase(t, { defaultLocale: 'EN', drafts: { [en]: cardsDraft({ locale: 'en' }) } });
  assert.equal((await validate(upperDefault, en)).url, 'https://cards.example.com/blog/interleaving');
}); // AC-10

test('with no usable route the URL is unknown and canonical_match and new_page fail with routes not confirmed', async (t) => {
  const localeOnly = { ...CARDS_SURFACE, routes: ['/<locale>/blog/<slug>'] };
  const en = `${BLOG}/interleaving.en.md`;
  const ctx = await cardsCase(t, {
    surfaces: [localeOnly],
    drafts: {
      [en]: cardsDraft({ locale: 'en', extra: ['canonical: https://cards.example.com/blog/interleaving'] }),
      [DRAFT_RU]: cardsDraft(),
    },
  });
  const r = await validate(ctx, en);
  assert.equal(r.url, null);
  assert.equal(statusOf(r, 'canonical_match'), 'fail');
  assert.equal(find(r, 'canonical_match').reason, 'routes not confirmed');
  assert.equal(statusOf(r, 'new_page'), 'fail');
  assert.equal(find(r, 'new_page').reason, 'routes not confirmed');

  // control: a non-default locale can use the <locale> route
  assert.equal((await validate(ctx, DRAFT_RU)).url, 'https://cards.example.com/ru/blog/interleaving');

  const none = await cardsCase(t, { surfaces: [{ ...CARDS_SURFACE, routes: [] }], drafts: { [DRAFT_RU]: cardsDraft() } });
  assert.equal((await validate(none, DRAFT_RU)).url, null);
}); // AC-10 unknown, AC-11, AC-12

test('canonical_url or canonical must equal the page URL', async (t) => {
  const wrong = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft({ canonical: `${YACHTS_ORIGIN}/insights/marina-fees` }) } });
  assert.equal(statusOf(await validate(wrong, YACHTS_DRAFT_RU), 'canonical_match'), 'fail');

  const right = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ extra: ['canonical: https://cards.example.com/ru/blog/interleaving'] }) } });
  assert.equal(statusOf(await validate(right, DRAFT_RU), 'canonical_match'), 'ok');

  const off = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ extra: ['canonical: https://cards.example.com/blog/interleaving'] }) } });
  assert.equal(statusOf(await validate(off, DRAFT_RU), 'canonical_match'), 'fail');
}); // AC-11

// The audit's URL comparison: host case, a default port and the root's empty path
// make no difference; a trailing slash on a longer path still does.
test('canonical_match compares as a URL, as the audit does: host case and :443 match, /a against /a/ does not', async (t) => {
  const cased = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ extra: ['canonical: https://Cards.Example.com:443/ru/blog/interleaving'] }) } });
  assert.equal(statusOf(await validate(cased, DRAFT_RU), 'canonical_match'), 'ok');

  const slash = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({ extra: ['canonical: https://cards.example.com/ru/blog/interleaving/'] }) } });
  const r = await validate(slash, DRAFT_RU);
  assert.equal(statusOf(r, 'canonical_match'), 'fail');
  assert.equal(find(r, 'canonical_match').reason, 'https://cards.example.com/ru/blog/interleaving/ ≠ https://cards.example.com/ru/blog/interleaving');
});

test('new_page fails when the URL is a pages.json row or a file already has the same slug and locale', async (t) => {
  const inPages = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft() },
    pages: [...cardsPages(), { url: 'https://cards.example.com/ru/blog/interleaving', source: 'machine' }],
  });
  const a = await validate(inPages, DRAFT_RU);
  assert.equal(statusOf(a, 'new_page'), 'fail');
  assert.equal(find(a, 'update_target'), undefined);

  // active-recall.en.md exists but its URL is not in pages.json
  const pages = cardsPages();
  const enTwin = `${BLOG}/active-recall-2.en.md`;
  const ruOk = `${BLOG}/active-recall-2.ru.md`;
  const twin = await cardsCase(t, {
    third: true,
    pages,
    drafts: {
      [enTwin]: cardsDraft({ id: 'art-10', locale: 'en', slug: 'active-recall' }),
      [ruOk]: cardsDraft({ id: 'art-10', locale: 'ru', slug: 'active-recall' }),
    },
  });
  assert.equal(statusOf(await validate(twin, enTwin), 'new_page'), 'fail');
  assert.equal(statusOf(await validate(twin, ruOk), 'new_page'), 'ok');
}); // AC-12 new

test('with --update, update_target passes only when the URL is a pages.json row, and new_page is not run', async (t) => {
  const missing = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft() } });
  const a = await validate(missing, DRAFT_RU, { update: true });
  assert.equal(statusOf(a, 'update_target'), 'fail');
  assert.equal(find(a, 'new_page'), undefined);

  const present = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft() },
    pages: [...cardsPages(), { url: 'https://cards.example.com/ru/blog/interleaving', source: 'machine' }],
  });
  const b = await validate(present, DRAFT_RU, { update: true });
  assert.equal(statusOf(b, 'update_target'), 'ok');
  assert.equal(find(b, 'new_page'), undefined);
  assert.equal(b.fails, 0);
}); // AC-12 update

test('--update on an existing file edited in place does not collide with itself', async (t) => {
  const file = `${BLOG}/spaced-repetition.en.md`;
  const edited = doc(
    cardsFm({ id: 'art-2', locale: 'en', slug: 'spaced-repetition' }),
    'Updated text.\n\n[Try it](https://cards.example.com/app?ref=seo-spaced-repetition)\n',
  );
  const ctx = await cardsCase(t, { drafts: { [file]: edited } });

  const r = await validate(ctx, file, { update: true });
  assert.equal(r.url, 'https://cards.example.com/blog/spaced-repetition');
  assert.equal(statusOf(r, 'update_target'), 'ok');
  assert.notEqual(statusOf(r, 'unique:id'), 'fail');
  assert.equal(find(r, 'new_page'), undefined);
  assert.equal(r.fails, 0);

  // control: without --update the same file is not a new page
  assert.equal(statusOf(await validate(ctx, file), 'new_page'), 'fail');
}); // EC-3

// ─── Leftovers ───

test('[TK: markers anywhere in the file fail tk_markers, naming the count', async (t) => {
  const body = 'Retention [TK: source for the 80% figure] doubles.\n\nSee [TK: study link].\n';
  const inBody = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({}, body) } });
  const a = await validate(inBody, DRAFT_RU);
  assert.equal(statusOf(a, 'tk_markers'), 'fail');
  assert.match(find(a, 'tk_markers').reason, /(^|\D)2(\D|$)/);

  const inFrontmatter = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft({ extra: ['subtitle: "[TK: number of users]"'] }) },
  });
  const b = await validate(inFrontmatter, DRAFT_RU);
  assert.equal(statusOf(b, 'tk_markers'), 'fail');
  assert.match(find(b, 'tk_markers').reason, /(^|\D)1(\D|$)/);
}); // AC-13

test('a ref-tagged link with the wrong ref fails cta_ref, naming the link (href and bare URL)', async (t) => {
  const href = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft({}, 'Text.\n\n<a href="https://cards.example.com/app?ref=blog">Try</a>\n') },
  });
  const a = await validate(href, DRAFT_RU);
  assert.equal(statusOf(a, 'cta_ref'), 'fail');
  assert.ok(find(a, 'cta_ref').reason.includes('https://cards.example.com/app?ref=blog'), find(a, 'cta_ref').reason);

  const bare = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft({}, 'Text.\n\nOpen https://cards.example.com/app?utm_source=x&ref=seo-other today.\n') },
  });
  const b = await validate(bare, DRAFT_RU);
  assert.equal(statusOf(b, 'cta_ref'), 'fail');
  assert.ok(find(b, 'cta_ref').reason.includes('https://cards.example.com/app?utm_source=x&ref=seo-other'), find(b, 'cta_ref').reason);

  const mixed = await cardsCase(t, {
    drafts: {
      [DRAFT_RU]: cardsDraft({}, `${GOOD_CARDS_BODY}\n[Also](https://cards.example.com/pricing?ref=blog)\n`),
    },
  });
  assert.equal(statusOf(await validate(mixed, DRAFT_RU), 'cta_ref'), 'fail');
}); // AC-14 wrong ref

test('a Markdown link with ref=seo-<page-id> passes; the comparison is case-sensitive', async (t) => {
  const right = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft({}, 'Text.\n\n[Start](/app?ref=seo-interleaving)\n') },
  });
  assert.equal(statusOf(await validate(right, DRAFT_RU), 'cta_ref'), 'ok');

  const upper = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft({}, 'Text.\n\n[Start](/app?ref=SEO-Interleaving)\n') },
  });
  assert.equal(statusOf(await validate(upper, DRAFT_RU), 'cta_ref'), 'fail');
}); // AC-14 right ref

test('with no ref-tagged link cta_ref warns with the CTA note', async (t) => {
  const ctx = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft({}, 'Text with [a plain link](https://cards.example.com/app) and https://example.com/x.\n') },
  });
  const r = await validate(ctx, DRAFT_RU);

  assert.equal(statusOf(r, 'cta_ref'), 'warn');
  assert.equal(find(r, 'cta_ref').reason, 'the CTA has no ?ref=seo-interleaving tag; add it unless the site adds it when it renders the button');
}); // AC-14 no ref

// ─── Output ───

test('CLI prints the summary line then one line per check, and exits 3 on any fail', async (t) => {
  const draft = cardsDraft({ omit: ['hub'], cta: false }, 'Text without a CTA link.\n');
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: draft } });
  const r = await validate(ctx, DRAFT_RU);
  assert.equal(r.fails, 1);
  assert.equal(r.warns, 2);

  const cli = await runCli(['--site', CARDS_SITE, '--file', DRAFT_RU, '--repo', ctx.repo], ctx.home);
  assert.equal(cli.code, 3);
  const lines = cli.stdout.trimEnd().split('\n');
  assert.equal(lines[0], `validate-page ${DRAFT_RU}: 1 fail · 2 warn`);
  assert.deepEqual(lines.slice(1), r.checks.map(formatLine));
  assert.ok(lines.includes('fail required_key:hub — ' + find(r, 'required_key:hub').reason));
  assert.ok(lines.includes('ok surface_folder'));
}); // AC-15

test('CLI exits 0 when there are only warnings, reading the repo from config.repo', async (t) => {
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft({}, 'Text without a CTA link.\n') } });
  const cli = await runCli(['--site', CARDS_SITE, '--file', DRAFT_RU], ctx.home);

  assert.equal(cli.code, 0);
  const lines = cli.stdout.trimEnd().split('\n');
  assert.equal(lines[0], `validate-page ${DRAFT_RU}: 0 fail · 1 warn`);
  assert.ok(lines.includes('warn cta_ref — the CTA has no ?ref=seo-interleaving tag; add it unless the site adds it when it renders the button'));
}); // AC-15 exit 0, Repo

test('CLI --repo takes precedence over config.repo and --update selects update_target', async (t) => {
  const ctx = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft() },
    config: { origin: CARDS_ORIGIN, repo: '/nonexistent/seo-validate-repo' },
    pages: [...cardsPages(), { url: 'https://cards.example.com/ru/blog/interleaving', source: 'machine' }],
  });
  const cli = await runCli(['--site', CARDS_SITE, '--file', DRAFT_RU, '--repo', ctx.repo, '--update'], ctx.home);

  assert.equal(cli.code, 0, cli.stderr);
  const lines = cli.stdout.trimEnd().split('\n');
  assert.equal(lines[0], `validate-page ${DRAFT_RU}: 0 fail · 0 warn`);
  assert.ok(lines.includes('ok update_target'));
  assert.equal(lines.some((l) => l.includes('new_page')), false);
}); // Repo, AC-12 update, AC-15

test('CLI exits 2 on usage errors: missing --site, missing --file, unknown flag', async (t) => {
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft() } });
  const cases = [
    ['--file', DRAFT_RU, '--repo', ctx.repo],
    ['--site', CARDS_SITE, '--repo', ctx.repo],
    ['--site', CARDS_SITE, '--file', DRAFT_RU, '--repo', ctx.repo, '--bogus'],
  ];
  for (const args of cases) {
    const cli = await runCli(args, ctx.home);
    assert.equal(cli.code, 2, args.join(' '));
    assert.equal(cli.stdout.includes('validate-page '), false, args.join(' '));
  }
  // control: the same arguments without the defect run
  assert.equal((await runCli(['--site', CARDS_SITE, '--file', DRAFT_RU, '--repo', ctx.repo], ctx.home)).code, 0);
}); // AC-15 exit 2

// ─── Errors ───

async function expectError(t, ctx, code, { file, args, ...rest }) {
  const repo = 'repo' in rest ? rest.repo : ctx.repo;
  const { runValidatePage } = await api();
  await assert.rejects(
    async () => runValidatePage({ site: ctx.site, home: ctx.home, env: {}, file, repo }),
    (err) => err.code === code,
  );
  const cli = await runCli(args, ctx.home);
  assert.equal(cli.code, 1, `${code}: ${cli.stderr}`);
  assert.ok(cli.stderr.startsWith(`${code}: `), cli.stderr);
  assert.equal(/^(ok|fail|warn) /m.test(cli.stdout), false);
  assert.equal(cli.stdout.includes('validate-page '), false);
}

test('no config.json exits 1 with VALIDATE_NO_CONFIG', async (t) => {
  const ctx = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft() }, config: null });
  await expectError(t, ctx, 'VALIDATE_NO_CONFIG', {
    file: YACHTS_DRAFT_RU,
    args: ['--site', YACHTS_SITE, '--file', YACHTS_DRAFT_RU, '--repo', ctx.repo],
  });
}); // ERR-1

test('no repo from --repo or config.repo exits 1 with VALIDATE_NO_REPO', async (t) => {
  const ctx = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft() }, config: { origin: YACHTS_ORIGIN } });
  await expectError(t, ctx, 'VALIDATE_NO_REPO', {
    file: YACHTS_DRAFT_RU,
    repo: undefined,
    args: ['--site', YACHTS_SITE, '--file', YACHTS_DRAFT_RU],
  });
}); // ERR-1

test('a missing inventory.json or one without surfaces exits 1 with VALIDATE_NO_SURFACE', async (t) => {
  const missing = await yachtsCase(t, { drafts: { [YACHTS_DRAFT_RU]: yachtsDraft() }, inventory: null });
  await expectError(t, missing, 'VALIDATE_NO_SURFACE', {
    file: YACHTS_DRAFT_RU,
    args: ['--site', YACHTS_SITE, '--file', YACHTS_DRAFT_RU, '--repo', missing.repo],
  });

  const empty = await yachtsCase(t, {
    drafts: { [YACHTS_DRAFT_RU]: yachtsDraft() },
    inventory: { origin: YACHTS_ORIGIN, defaultLocale: 'en', surfaces: [] },
  });
  await expectError(t, empty, 'VALIDATE_NO_SURFACE', {
    file: YACHTS_DRAFT_RU,
    args: ['--site', YACHTS_SITE, '--file', YACHTS_DRAFT_RU, '--repo', empty.repo],
  });
}); // ERR-1

test('a --file that is not under the repo exits 1 with VALIDATE_NO_FILE', async (t) => {
  const ctx = await yachtsCase(t);
  await expectError(t, ctx, 'VALIDATE_NO_FILE', {
    file: YACHTS_DRAFT_RU,
    args: ['--site', YACHTS_SITE, '--file', YACHTS_DRAFT_RU, '--repo', ctx.repo],
  });
}); // ERR-1

// ─── Read-only ───

test('a run writes nothing to the workspace or the repo', async (t) => {
  const bad = `${BLOG}/interleaving.de.md`;
  const ctx = await cardsCase(t, {
    drafts: { [DRAFT_RU]: cardsDraft(), [bad]: cardsDraft({ locale: 'en', omit: ['hub'] }, 'Text [TK: x].\n') },
  });
  const before = await snapshot(ctx.home);

  const ok = await validate(ctx, DRAFT_RU);
  const failing = await validate(ctx, bad, { update: true });
  const cli = await runCli(['--site', CARDS_SITE, '--file', bad, '--repo', ctx.repo], ctx.home);

  assert.equal(ok.fails, 0);
  assert.ok(failing.fails >= 2);
  assert.equal(cli.code, 3);
  assert.deepEqual(await snapshot(ctx.home), before);
}); // read-only constraint

// ═══ CTA URLs, the page id, and code in machine pages ═══
// A flat `<slug>.<ext>` blog on example.com with two existing posts and one
// draft per temp repo (a second draft would become an example).

const EX_SITE = 'example.com';
const EX_ORIGIN = 'https://example.com';
const EX_DIR = 'content/blog';

async function exampleCase(t, { ext = 'md', stem = 'new', slug = 'new', body = 'Plain prose.\n', extraFm = [] } = {}) {
  const post = (s) => doc(['title: "A post"', `slug: ${s}`], 'An existing post.\n');
  const file = `${EX_DIR}/${stem}.${ext}`;
  const ctx = await setup(t, {
    site: EX_SITE,
    origin: EX_ORIGIN,
    files: {
      [`${EX_DIR}/first.${ext}`]: post('first'),
      [`${EX_DIR}/second.${ext}`]: post('second'),
      [file]: doc(['title: "A post"', ...(slug === null ? [] : [`slug: ${slug}`]), ...extraFm], body),
    },
    inventory: {
      origin: EX_ORIGIN,
      defaultLocale: 'en',
      surfaces: [{ dir: EX_DIR, pattern: `<slug>.${ext}`, count: 2, locales: [], keys: ['slug', 'title'], routes: ['/blog/<slug>'] }],
    },
    pages: ['first', 'second'].map((s) => ({ url: `${EX_ORIGIN}/blog/${s}`, source: 'existing', surface: true })),
  });
  return { ...ctx, file };
}

async function validateExample(t, opts = {}, extra = {}) {
  const ctx = await exampleCase(t, opts);
  return validate(ctx, ctx.file, extra);
}

// ─── CTA URL extraction ───

const ctaForms = (ref) => [
  { name: 'a quoted frontmatter value', extraFm: [`cta_url: "https://example.com/signup?ref=${ref}"`] },
  { name: 'an autolink', body: `Sign up: <https://example.com/signup?ref=${ref}>\n` },
  { name: 'parentheses before a full stop', body: `Sign up today (https://example.com/signup?ref=${ref}).\n` },
  { name: 'a single-quoted href', body: `<a href='https://example.com/signup?ref=${ref}'>Sign up</a>\n` },
  { name: 'a bare URL ending a sentence', body: `Sign up at https://example.com/signup?ref=${ref}.\n` },
  { name: 'a bare URL before a comma', body: `Open https://example.com/signup?ref=${ref}, then pick a plan.\n` },
  { name: 'square brackets', body: `Links: [https://example.com/signup?ref=${ref}]\n` },
];

test('a CTA URL in quotes, an autolink, parentheses, a single-quoted href or before punctuation carries the right ref', async (t) => {
  for (const form of ctaForms('seo-new')) {
    const r = await validateExample(t, form);
    assert.equal(r.pageId, 'new');
    assert.equal(statusOf(r, 'cta_ref'), 'ok', `${form.name}: ${find(r, 'cta_ref')?.reason}`);
  }
});

test('a wrong ref in any of those forms still fails cta_ref, naming the URL without the surrounding punctuation', async (t) => {
  for (const form of ctaForms('seo-old')) {
    const r = await validateExample(t, form);
    const reason = find(r, 'cta_ref')?.reason ?? '';
    assert.equal(statusOf(r, 'cta_ref'), 'fail', form.name);
    assert.ok(reason.includes('https://example.com/signup?ref=seo-old'), `${form.name}: ${reason}`);
    assert.doesNotMatch(reason, /seo-old["'<>()[\].,;:!?]/, `${form.name}: the URL stops before the punctuation`);
  }
});

// ─── The page id ───

test('a new page id must be lowercase letters, digits and hyphens, starting with a letter or digit, at most 100 characters', async (t) => {
  for (const slug of ['new', 'new-2', '9-tips', 'a'.repeat(100)]) {
    const r = await validateExample(t, { slug });
    assert.equal(statusOf(r, 'page_id'), 'ok', `${slug}: ${find(r, 'page_id')?.reason}`);
  }
  for (const slug of ['../x', 'Big Page', 'Big-Page', '-x', 'a'.repeat(101)]) {
    const r = await validateExample(t, { slug });
    assert.equal(r.pageId, slug, 'the frontmatter slug is the page id');
    assert.equal(statusOf(r, 'page_id'), 'fail', slug);
    assert.ok(find(r, 'page_id').reason.includes(slug), `${slug}: ${find(r, 'page_id').reason}`);
  }
});

test('with no frontmatter slug the file stem is the page id it checks', async (t) => {
  const bad = await validateExample(t, { stem: 'New_Post', slug: null });
  assert.equal(bad.pageId, 'New_Post');
  assert.equal(statusOf(bad, 'page_id'), 'fail');
  assert.ok(find(bad, 'page_id').reason.includes('New_Post'), find(bad, 'page_id').reason);

  const good = await validateExample(t, { stem: 'new-post', slug: null });
  assert.equal(statusOf(good, 'page_id'), 'ok');
});

test('with --update page_id is ok whatever the id is', async (t) => {
  const slug = '"APPROVED-02--marina-fees-v0.3"';
  const updated = await validateExample(t, { slug }, { update: true });
  assert.equal(updated.pageId, 'APPROVED-02--marina-fees-v0.3');
  assert.equal(statusOf(updated, 'page_id'), 'ok');

  // control: the same id on a new page fails
  assert.equal(statusOf(await validateExample(t, { slug }), 'page_id'), 'fail');
});

// ─── No code in machine pages ───

const RAW_HTML_CASES = [
  { snippet: '<script>alert(1)</script>', names: /script/i },
  { snippet: '<SCRIPT src="https://example.com/a.js"></SCRIPT>', names: /script/i },
  { snippet: '<IfRame src="https://example.com/embed"></IfRame>', names: /iframe/i },
  { snippet: '<object data="https://example.com/a.swf"></object>', names: /object/i },
  { snippet: '<embed src="https://example.com/a.swf">', names: /embed/i },
  { snippet: '<style>p { color: red }</style>', names: /style/i },
  { snippet: '<img src="https://example.com/a.png" onerror="alert(1)">', names: /onerror/i },
  { snippet: '[Open](javascript:alert(1))', names: /javascript:/i },
];

test('raw_html fails in .md and .mdx on script, iframe, object, embed and style tags in any case, on* attributes and javascript: URLs', async (t) => {
  for (const ext of ['md', 'mdx']) {
    for (const c of RAW_HTML_CASES) {
      const r = await validateExample(t, { ext, body: `Some prose.\n\n${c.snippet}\n` });
      assert.equal(statusOf(r, 'raw_html'), 'fail', `${ext}: ${c.snippet}`);
      assert.match(find(r, 'raw_html').reason, c.names, `${ext}: the reason names what was found in ${c.snippet}`);
    }
  }
});

test('the raw_html reason lists everything found', async (t) => {
  const body = 'Intro.\n\n<script>x()</script>\n\n<button onclick="go()">Go</button>\n\n[Run](javascript:go())\n';
  const r = await validateExample(t, { body });
  assert.equal(statusOf(r, 'raw_html'), 'fail');
  const reason = find(r, 'raw_html').reason;
  assert.match(reason, /script/i);
  assert.match(reason, /onclick/i);
  assert.match(reason, /javascript:/i);
});

test('ordinary HTML and on…= outside a tag pass raw_html', async (t) => {
  const body = 'Set online=true in the config.\n\n<a href="https://example.com/x">A link</a> and <img src="https://example.com/a.png" alt="A picture">\n';
  for (const ext of ['md', 'mdx']) {
    const r = await validateExample(t, { ext, body });
    assert.equal(statusOf(r, 'raw_html'), 'ok', `${ext}: ${find(r, 'raw_html')?.reason}`);
  }
});

test('mdx_code fails in .mdx on an import or export line and on an unescaped {', async (t) => {
  for (const body of [
    "import Chart from './chart.js'\n\nSome prose.\n",
    'export const meta = 1\n\nSome prose.\n',
    'The total is {1 + 1}.\n',
  ]) {
    const r = await validateExample(t, { ext: 'mdx', body });
    assert.equal(statusOf(r, 'mdx_code'), 'fail', JSON.stringify(body));
  }
  const clean = await validateExample(t, { ext: 'mdx', body: 'Important: exports grew this year.\n' });
  assert.equal(statusOf(clean, 'mdx_code'), 'ok', find(clean, 'mdx_code')?.reason);
  assert.equal(statusOf(clean, 'raw_html'), 'ok');
});

test('an escaped \\{, and { or <script> inside a fenced block or an inline code span, pass both checks', async (t) => {
  const cases = [
    { name: 'escaped brace in prose', body: 'Write \\{name\\} to show braces.\n', outside: 'Write {name} to show braces.\n' },
    {
      name: 'fenced block',
      body: "Example:\n\n```html\n<script>alert(1)</script>\nimport x from 'y'\nconst o = { a: 1 };\n```\n\nDone.\n",
      outside: "Example:\n\n<script>alert(1)</script>\nconst o = { a: 1 };\n\nDone.\n",
    },
    { name: 'inline code span', body: 'Type `<script>` or `{x}` in the box.\n', outside: 'Type <script> or {x} in the box.\n' },
  ];
  for (const c of cases) {
    const r = await validateExample(t, { ext: 'mdx', body: c.body });
    assert.equal(statusOf(r, 'mdx_code'), 'ok', `${c.name}: ${find(r, 'mdx_code')?.reason}`);
    assert.equal(statusOf(r, 'raw_html'), 'ok', `${c.name}: ${find(r, 'raw_html')?.reason}`);

    // control: the same text outside code is caught
    const out = await validateExample(t, { ext: 'mdx', body: c.outside });
    assert.equal(statusOf(out, 'mdx_code'), 'fail', `${c.name}: outside code`);
  }
});

test('a .md page may carry { in prose: mdx_code does not fail it, while raw_html still runs', async (t) => {
  const r = await validateExample(t, { ext: 'md', body: 'The set {a, b} has two members.\n' });
  assert.notEqual(statusOf(r, 'mdx_code'), 'fail');
  assert.equal(statusOf(r, 'raw_html'), 'ok');
  assert.equal(r.fails, 0, JSON.stringify(r.checks.filter((c) => c.status === 'fail')));

  // control: the same prose in .mdx fails
  assert.equal(statusOf(await validateExample(t, { ext: 'mdx', body: 'The set {a, b} has two members.\n' }), 'mdx_code'), 'fail');
});

// ═══ Routes built from frontmatter fields ═══
// Example Cards's deck pages live at /decks/<target>/<level>/<topic> (Russian:
// /ru/decks/…). A `<key>` in a route is filled from the draft's frontmatter,
// exactly like <slug> and <locale>.

const DECKS = 'packages/frontend/content/decks';
const DECK_ROUTES = ['/<locale>/decks/<target>/<level>/<topic>', '/decks/<target>/<level>/<topic>'];
const DECK_SURFACE = {
  dir: DECKS,
  pattern: '<slug>.<locale>.md',
  count: 2,
  locales: ['en', 'ru'],
  keys: ['description', 'hub', 'id', 'level', 'locale', 'published', 'revision', 'target', 'title', 'topic', 'type'],
  routes: DECK_ROUTES,
};
const DECK_EN = `${DECKS}/es-b1-travel.en.md`;
const DECK_RU = `${DECKS}/es-b1-travel.ru.md`;
const DECK_EN_URL = 'https://cards.example.com/decks/es/b1/travel';
const DECK_RU_URL = 'https://cards.example.com/ru/decks/es/b1/travel';

function deckFm({ id, locale, target = 'es', level = 'b1', topic = 'travel', omit = [], extra = [] }) {
  const lines = [
    `id: ${id}`,
    'type: deck',
    'hub: everyday',
    `locale: ${locale}`,
    'title: "An Example Cards deck"',
    'description: "A short description."',
    `target: ${target}`,
    `level: ${level}`,
    `topic: ${topic}`,
    'published: 2026-09-18',
    'revision: 1',
  ].filter((line) => !omit.includes(line.split(':')[0]));
  return [...lines, ...extra];
}

function deckExisting() {
  return {
    [`${DECKS}/es-a2-cafe.en.md`]: doc(deckFm({ id: 'es-a2-cafe', locale: 'en', level: 'a2', topic: 'cafe' })),
    [`${DECKS}/es-a2-cafe.ru.md`]: doc(deckFm({ id: 'es-a2-cafe', locale: 'ru', level: 'a2', topic: 'cafe' })),
  };
}

const deckPages = (...more) =>
  ['https://cards.example.com/decks/es/a2/cafe', 'https://cards.example.com/ru/decks/es/a2/cafe', ...more].map((url) => ({
    url,
    source: 'existing',
    surface: true,
  }));

// One draft per case: a second draft file would become an example of the contract.
async function deckCase(t, { drafts = {}, pages, surfaces } = {}) {
  return cardsCase(t, { existing: deckExisting(), drafts, pages: pages ?? deckPages(), surfaces: surfaces ?? [DECK_SURFACE] });
}

const deckDraft = (locale, opts = {}) => doc(deckFm({ id: 'es-b1-travel', locale, ...opts }), 'A short deck.\n');

test('AC-5: a new deck draft gets its URL from the target, level and topic in its frontmatter — plain for the default locale, /ru/ for Russian', async (t) => {
  const en = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en') } });
  const a = await validate(en, DECK_EN);
  assert.equal(a.url, DECK_EN_URL);
  assert.equal(statusOf(a, 'new_page'), 'ok');
  assert.equal(a.pageId, 'es-b1-travel');

  const ru = await deckCase(t, { drafts: { [DECK_RU]: deckDraft('ru') } });
  const b = await validate(ru, DECK_RU);
  assert.equal(b.url, DECK_RU_URL);
  assert.equal(statusOf(b, 'new_page'), 'ok');
});

test('AC-5: new_page fails with "<url> is already in pages.json" when the filled URL is a pages.json row, and only then', async (t) => {
  const taken = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en') }, pages: deckPages(DECK_EN_URL) });
  const a = await validate(taken, DECK_EN);
  assert.equal(statusOf(a, 'new_page'), 'fail');
  assert.equal(find(a, 'new_page').reason, `${DECK_EN_URL} is already in pages.json`);

  const takenRu = await deckCase(t, { drafts: { [DECK_RU]: deckDraft('ru') }, pages: deckPages(DECK_RU_URL) });
  const b = await validate(takenRu, DECK_RU);
  assert.equal(find(b, 'new_page').reason, `${DECK_RU_URL} is already in pages.json`);

  // control: the English row does not take the Russian page's URL
  const other = await deckCase(t, { drafts: { [DECK_RU]: deckDraft('ru') }, pages: deckPages(DECK_EN_URL) });
  const c = await validate(other, DECK_RU);
  assert.equal(c.url, DECK_RU_URL);
  assert.equal(statusOf(c, 'new_page'), 'ok');
});

test('AC-5: with --update the same filled URL is the pages.json row to look for', async (t) => {
  const file = `${DECKS}/es-a2-cafe.ru.md`;
  const ctx = await deckCase(t);
  const present = await validate(ctx, file, { update: true });
  assert.equal(present.url, 'https://cards.example.com/ru/decks/es/a2/cafe');
  assert.equal(statusOf(present, 'update_target'), 'ok');

  const absent = await deckCase(t, { pages: deckPages().slice(0, 1) });
  const r = await validate(absent, file, { update: true });
  assert.equal(statusOf(r, 'update_target'), 'fail');
  assert.equal(find(r, 'update_target').reason, 'https://cards.example.com/ru/decks/es/a2/cafe is not in pages.json');
});

test('AC-6: a route field the draft lacks or holds as a nested value leaves the URL unknown — new_page, update_target and canonical_match fail with "route field <key> missing"', async (t) => {
  const canonical = `canonical: ${DECK_EN_URL}`;

  const lacking = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', { omit: ['topic'], extra: [canonical] }) } });
  const a = await validate(lacking, DECK_EN);
  assert.equal(a.url, null);
  assert.equal(statusOf(a, 'new_page'), 'fail');
  assert.equal(find(a, 'new_page').reason, 'route field topic missing');
  assert.equal(statusOf(a, 'canonical_match'), 'fail');
  assert.equal(find(a, 'canonical_match').reason, 'route field topic missing');

  const update = await validate(lacking, DECK_EN, { update: true });
  assert.equal(update.url, null);
  assert.equal(statusOf(update, 'update_target'), 'fail');
  assert.equal(find(update, 'update_target').reason, 'route field topic missing');
  assert.equal(find(update, 'new_page'), undefined);

  // A list under the key is a nested value, not a segment.
  const nested = await deckCase(t, {
    drafts: { [DECK_EN]: deckDraft('en', { omit: ['topic'], extra: ['topic:', '  - travel', '  - work'] }) },
  });
  const b = await validate(nested, DECK_EN);
  assert.equal(b.url, null);
  assert.equal(find(b, 'new_page').reason, 'route field topic missing');

  // The reason names the key that is missing.
  const noLevel = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', { omit: ['level'] }) } });
  assert.equal(find(await validate(noLevel, DECK_EN), 'new_page').reason, 'route field level missing');

  // "routes not confirmed" stays for a surface with no usable route: the only route
  // names <locale>, and the draft is in the default locale.
  const localeOnly = { ...DECK_SURFACE, routes: [DECK_ROUTES[0]] };
  const none = await deckCase(t, { surfaces: [localeOnly], drafts: { [DECK_EN]: deckDraft('en') } });
  const c = await validate(none, DECK_EN);
  assert.equal(c.url, null);
  assert.equal(find(c, 'new_page').reason, 'routes not confirmed');
});

test('ERR-1: a route field value with "/" or over 80 characters counts as missing and never reaches the URL; exactly 80 characters is used', async (t) => {
  const slashed = await deckCase(t, {
    drafts: { [DECK_EN]: deckDraft('en', { omit: ['topic'], extra: ['topic: travel/guide', `canonical: ${DECK_EN_URL}/guide`] }) },
  });
  const a = await validate(slashed, DECK_EN);
  assert.equal(a.url, null);
  assert.equal(find(a, 'new_page').reason, 'route field topic missing');
  // Were the value inserted, the canonical below would equal the URL.
  assert.equal(statusOf(a, 'canonical_match'), 'fail');
  assert.equal(find(a, 'canonical_match').reason, 'route field topic missing');

  const eighty = 'a'.repeat(80);
  const long = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', { omit: ['topic'], extra: [`topic: ${eighty}a`] }) } });
  const b = await validate(long, DECK_EN);
  assert.equal(b.url, null);
  assert.equal(find(b, 'new_page').reason, 'route field topic missing');

  const edge = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', { omit: ['topic'], extra: [`topic: ${eighty}`] }) } });
  const c = await validate(edge, DECK_EN);
  assert.equal(c.url, `https://cards.example.com/decks/es/b1/${eighty}`);
  assert.equal(statusOf(c, 'new_page'), 'ok');
});

// ═══ Round 2: unique URLs, segment values, route choice ═══

const SHOPPING_EN = `${DECKS}/es-a2-shopping.en.md`;
const SHOPPING_URL = 'https://cards.example.com/decks/es/a2/shopping';

// Below-gate decks exist as files and have no row in pages.json.
const shoppingExisting = () => ({
  ...deckExisting(),
  [SHOPPING_EN]: doc(deckFm({ id: 'es-a2-shopping', locale: 'en', level: 'a2', topic: 'shopping' })),
});

const shoppingDraft = (locale, opts = {}) =>
  doc(deckFm({ id: 'es-a2-shopping-2', locale, level: 'a2', topic: 'shopping', ...opts }), 'Another shopping deck.\n');

// ─── AC-16: a new page's URL is not another file's ───

test('AC-16: new_page fails with "a file already has <url>" when a same-locale file gives the same URL, though pages.json has no row for it', async (t) => {
  const draft = `${DECKS}/es-a2-shopping-2.en.md`;
  const clash = await cardsCase(t, {
    existing: shoppingExisting(),
    drafts: { [draft]: shoppingDraft('en') },
    pages: deckPages(),
    surfaces: [DECK_SURFACE],
  });
  const a = await validate(clash, draft);
  assert.equal(a.url, SHOPPING_URL);
  assert.equal(statusOf(a, 'new_page'), 'fail');
  assert.equal(find(a, 'new_page').reason, `a file already has ${SHOPPING_URL}`);

  // Controls: a different topic is a different URL ...
  const other = await cardsCase(t, {
    existing: shoppingExisting(),
    drafts: { [draft]: shoppingDraft('en', { topic: 'shopping-2' }) },
    pages: deckPages(),
    surfaces: [DECK_SURFACE],
  });
  const b = await validate(other, draft);
  assert.equal(b.url, `${SHOPPING_URL}-2`);
  assert.equal(statusOf(b, 'new_page'), 'ok');

  // ... and the Russian page of the same deck has /ru/ in its URL: the English file does not take it.
  const ruDraft = `${DECKS}/es-a2-shopping-2.ru.md`;
  const ru = await cardsCase(t, {
    existing: shoppingExisting(),
    drafts: { [ruDraft]: shoppingDraft('ru') },
    pages: deckPages(),
    surfaces: [DECK_SURFACE],
  });
  const c = await validate(ru, ruDraft);
  assert.equal(c.url, 'https://cards.example.com/ru/decks/es/a2/shopping');
  assert.equal(statusOf(c, 'new_page'), 'ok');
});

test('AC-16: a Russian draft clashes with the Russian file that has its URL — and a file that lacks a route field has no URL to clash with', async (t) => {
  const ruShopping = `${DECKS}/es-a2-shopping.ru.md`;
  const draft = `${DECKS}/es-a2-shopping-2.ru.md`;
  const clash = await cardsCase(t, {
    existing: { ...deckExisting(), [ruShopping]: doc(deckFm({ id: 'es-a2-shopping', locale: 'ru', level: 'a2', topic: 'shopping' })) },
    drafts: { [draft]: shoppingDraft('ru') },
    surfaces: [DECK_SURFACE],
  });
  const a = await validate(clash, draft);
  assert.equal(find(a, 'new_page').reason, 'a file already has https://cards.example.com/ru/decks/es/a2/shopping');

  // The existing file has no topic: it has no URL, so it cannot take the draft's.
  const noTopic = await cardsCase(t, {
    existing: {
      ...deckExisting(),
      [SHOPPING_EN]: doc(deckFm({ id: 'es-a2-shopping', locale: 'en', level: 'a2', omit: ['topic'] })),
    },
    drafts: { [`${DECKS}/es-a2-shopping-2.en.md`]: shoppingDraft('en') },
    surfaces: [DECK_SURFACE],
  });
  const b = await validate(noTopic, `${DECKS}/es-a2-shopping-2.en.md`);
  assert.equal(b.url, SHOPPING_URL);
  assert.equal(statusOf(b, 'new_page'), 'ok');
});

// ─── AC-17: field values must be URL segments ───

test('AC-17: a new page whose filled field value is not a URL segment has no URL — new_page fails with "route field <key> is not a URL segment: <value>"', async (t) => {
  const cases = [
    { opts: { level: 'B1' }, key: 'level', value: 'B1' },
    { opts: { topic: 'café' }, key: 'topic', value: 'café' },
    { opts: { topic: 'small talk' }, key: 'topic', value: 'small talk' },
    { opts: { topic: 'a?b' }, key: 'topic', value: 'a?b' },
    { opts: { topic: '..' }, key: 'topic', value: '..' },
    { opts: { topic: 'Travel' }, key: 'topic', value: 'Travel' },
    { opts: { topic: '-travel' }, key: 'topic', value: '-travel' },
    { opts: { topic: 'a_b' }, key: 'topic', value: 'a_b' },
  ];
  for (const { opts, key, value } of cases) {
    const ctx = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', opts) } });
    const r = await validate(ctx, DECK_EN);
    assert.equal(r.url, null, value);
    assert.equal(statusOf(r, 'new_page'), 'fail', value);
    assert.equal(find(r, 'new_page').reason, `route field ${key} is not a URL segment: ${value}`, value);
  }

  // Controls: lower-case letters, digits and hyphens are segments (a number too), up to 80 characters.
  const valid = [
    { opts: { level: 'b1', topic: 'small-talk' }, url: 'https://cards.example.com/decks/es/b1/small-talk' },
    { opts: { level: '2', topic: '0x1' }, url: 'https://cards.example.com/decks/es/2/0x1' },
    { opts: { topic: `a${'-b'.repeat(39)}` }, url: `https://cards.example.com/decks/es/b1/a${'-b'.repeat(39)}` },
  ];
  for (const { opts, url } of valid) {
    const ctx = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', opts) } });
    const r = await validate(ctx, DECK_EN);
    assert.equal(r.url, url);
    assert.equal(statusOf(r, 'new_page'), 'ok', url);
  }
});

test('AC-17: with --update a value is inserted with encodeURIComponent and compared with pages.json by origin plus the decoded, lower-cased path', async (t) => {
  const cases = [
    { opts: { topic: 'café' }, url: 'https://cards.example.com/decks/es/b1/caf%C3%A9', rows: ['https://cards.example.com/decks/es/b1/caf%C3%A9'] },
    // percent-escapes in either case, and an unescaped row, are the same path
    { opts: { topic: 'café' }, url: 'https://cards.example.com/decks/es/b1/caf%C3%A9', rows: ['https://cards.example.com/decks/es/b1/caf%c3%a9'] },
    { opts: { topic: 'café' }, url: 'https://cards.example.com/decks/es/b1/caf%C3%A9', rows: ['https://cards.example.com/decks/es/b1/café'] },
    { opts: { topic: 'small talk' }, url: 'https://cards.example.com/decks/es/b1/small%20talk', rows: ['https://cards.example.com/decks/es/b1/small%20talk'] },
    { opts: { topic: 'a?b' }, url: 'https://cards.example.com/decks/es/b1/a%3Fb', rows: ['https://cards.example.com/decks/es/b1/a%3Fb'] },
    // a row that escapes a plain letter is the same path once decoded
    { opts: {}, url: DECK_EN_URL, rows: ['https://cards.example.com/decks/es/b1/tra%76el'] },
    // an upper-case value finds the lower-case row
    { opts: { level: 'B1' }, url: 'https://cards.example.com/decks/es/B1/travel', rows: [DECK_EN_URL] },
    { opts: { topic: 'Travel' }, url: 'https://cards.example.com/decks/es/b1/Travel', rows: [DECK_EN_URL] },
  ];
  for (const { opts, url, rows } of cases) {
    const ctx = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', opts) }, pages: deckPages(...rows) });
    const r = await validate(ctx, DECK_EN, { update: true });
    assert.equal(r.url, url, JSON.stringify(opts));
    assert.equal(statusOf(r, 'update_target'), 'ok', `${url} against ${rows}`);
    assert.equal(find(r, 'new_page'), undefined);
  }

  // Near misses: another path (no accent), another origin, or no row at all.
  const draft = deckDraft('en', { topic: 'café' });
  const misses = [
    ['https://cards.example.com/decks/es/b1/cafe'],
    ['https://other.example/decks/es/b1/caf%C3%A9'],
    [],
  ];
  for (const rows of misses) {
    const ctx = await deckCase(t, { drafts: { [DECK_EN]: draft }, pages: deckPages(...rows) });
    const r = await validate(ctx, DECK_EN, { update: true });
    assert.equal(r.url, 'https://cards.example.com/decks/es/b1/caf%C3%A9');
    assert.equal(statusOf(r, 'update_target'), 'fail', JSON.stringify(rows));
    assert.equal(find(r, 'update_target').reason, 'https://cards.example.com/decks/es/b1/caf%C3%A9 is not in pages.json');
  }
});

test('AC-27: with --update a field value "." or ".." has no URL — update_target fails naming it, though pages.json holds the path the dot segment resolves to', async (t) => {
  const cases = [
    { value: '.', resolved: 'https://cards.example.com/decks/es/b1/' },
    { value: '..', resolved: 'https://cards.example.com/decks/es/' },
  ];
  for (const { value, resolved } of cases) {
    const ctx = await deckCase(t, { drafts: { [DECK_EN]: deckDraft('en', { topic: value }) }, pages: deckPages(resolved) });
    const r = await validate(ctx, DECK_EN, { update: true });
    assert.equal(r.url, null, value);
    assert.equal(statusOf(r, 'update_target'), 'fail', value);
    assert.equal(find(r, 'update_target').reason, `route field topic is not a URL segment: ${value}`, value);
  }
});

test('AC-28: a route that does not start with "/" is not a route — the draft has no URL and new_page fails with "routes not confirmed"', async (t) => {
  const ctx = await deckCase(t, { surfaces: withRoutes(['decks/<target>/<level>/<topic>']), drafts: { [DECK_EN]: deckDraft('en') } });
  const r = await validate(ctx, DECK_EN);
  assert.equal(r.url, null);
  assert.equal(statusOf(r, 'new_page'), 'fail');
  assert.equal(find(r, 'new_page').reason, 'routes not confirmed');

  // Control: the same route with its "/" gives the URL.
  const ok = await deckCase(t, { surfaces: withRoutes(['/decks/<target>/<level>/<topic>']), drafts: { [DECK_EN]: deckDraft('en') } });
  assert.equal((await validate(ok, DECK_EN)).url, DECK_EN_URL);
});

// ─── AC-18: the route with the most fields that the draft can fill ───

const SLUG_AND_FIELDS = ['/decks/<slug>', '/decks/<target>/<level>/<topic>'];
const LOCALE_SLUG_AND_FIELDS = ['/<locale>/decks/<slug>', '/<locale>/decks/<target>/<level>/<topic>', ...SLUG_AND_FIELDS];
const withRoutes = (routes) => [{ ...DECK_SURFACE, routes }];

test('AC-18: among the routes that fit the locale the draft gets the one with the most placeholders it can fill — the slug route only when a field is missing', async (t) => {
  const full = await deckCase(t, { surfaces: withRoutes(SLUG_AND_FIELDS), drafts: { [DECK_EN]: deckDraft('en') } });
  const a = await validate(full, DECK_EN);
  assert.equal(a.url, DECK_EN_URL);
  assert.equal(statusOf(a, 'new_page'), 'ok');

  const noTopic = await deckCase(t, { surfaces: withRoutes(SLUG_AND_FIELDS), drafts: { [DECK_EN]: deckDraft('en', { omit: ['topic'] }) } });
  const b = await validate(noTopic, DECK_EN);
  assert.equal(b.url, 'https://cards.example.com/decks/es-b1-travel');
  assert.equal(statusOf(b, 'new_page'), 'ok');

  // A route of another locale kind never competes: Russian takes the /<locale>/ routes, English the plain ones.
  const ru = await deckCase(t, { surfaces: withRoutes(LOCALE_SLUG_AND_FIELDS), drafts: { [DECK_RU]: deckDraft('ru') } });
  assert.equal((await validate(ru, DECK_RU)).url, DECK_RU_URL);
  const en = await deckCase(t, { surfaces: withRoutes(LOCALE_SLUG_AND_FIELDS), drafts: { [DECK_EN]: deckDraft('en') } });
  assert.equal((await validate(en, DECK_EN)).url, DECK_EN_URL);
  const ruNoTopic = await deckCase(t, {
    surfaces: withRoutes(LOCALE_SLUG_AND_FIELDS),
    drafts: { [DECK_RU]: deckDraft('ru', { omit: ['topic'] }) },
  });
  assert.equal((await validate(ruNoTopic, DECK_RU)).url, 'https://cards.example.com/ru/decks/es-b1-travel');
});

test('AC-18: routes with the same number of placeholders go to plain string order, whatever order the surface lists them in', async (t) => {
  const cases = [
    { routes: ['/zeta/<slug>', '/alpha/<slug>'], url: 'https://cards.example.com/alpha/es-b1-travel' },
    { routes: ['/alpha/<slug>', '/zeta/<slug>'], url: 'https://cards.example.com/alpha/es-b1-travel' },
    { routes: ['/decks/<target>/<topic>', '/decks/<level>/<topic>'], url: 'https://cards.example.com/decks/b1/travel' },
    { routes: ['/decks/<level>/<topic>', '/decks/<target>/<topic>'], url: 'https://cards.example.com/decks/b1/travel' },
  ];
  for (const { routes, url } of cases) {
    const ctx = await deckCase(t, { surfaces: withRoutes(routes), drafts: { [DECK_EN]: deckDraft('en') } });
    assert.equal((await validate(ctx, DECK_EN)).url, url, routes.join(' '));
  }
});

test('AC-18: when no fitting route can be filled the reason names the first unfillable key of the route with the most placeholders', async (t) => {
  const routes = ['/decks/<target>/<topic>', '/decks/<target>/<level>/<topic>'];

  // Without level the shorter route is still fillable.
  const noLevel = await deckCase(t, { surfaces: withRoutes(routes), drafts: { [DECK_EN]: deckDraft('en', { omit: ['level'] }) } });
  const a = await validate(noLevel, DECK_EN);
  assert.equal(a.url, 'https://cards.example.com/decks/es/travel');

  // Without level and topic neither is: the three-field route is named, and its first key is level.
  const neither = await deckCase(t, { surfaces: withRoutes(routes), drafts: { [DECK_EN]: deckDraft('en', { omit: ['level', 'topic'] }) } });
  const b = await validate(neither, DECK_EN);
  assert.equal(b.url, null);
  assert.equal(statusOf(b, 'new_page'), 'fail');
  assert.equal(find(b, 'new_page').reason, 'route field level missing');

  // Without target the first unfillable key of that route is target, and a canonical fails the same way.
  const noTarget = await deckCase(t, {
    surfaces: withRoutes(routes),
    drafts: { [DECK_EN]: deckDraft('en', { omit: ['target'], extra: [`canonical: ${DECK_EN_URL}`] }) },
  });
  const c = await validate(noTarget, DECK_EN);
  assert.equal(c.url, null);
  assert.equal(find(c, 'new_page').reason, 'route field target missing');
  assert.equal(find(c, 'canonical_match').reason, 'route field target missing');
});

// ═══ The scaffold's first page: no surface yet ═══
// Example Books: a static landing with no blog. The first page is written where the
// scaffold puts pages before any surface exists in inventory.json.

const BK_SITE = 'books.example.com';
const BK_ORIGIN = 'https://books.example.com';
const BK_INVENTORY = { origin: BK_ORIGIN, defaultLocale: 'ru', surfaces: [], suggested_scaffold: { name: 'static-html', public_dir: 'landing' } };
const BK_PAGE = doc(['title: "Как читать EPUB на iPhone без лишних приложений"', 'description: "Коротко."', 'date: 2026-11-29'], 'Ответ.\n\n[Открыть Example Books](https://books.example.com/?ref=seo-epub-on-iphone)\n');

async function scaffoldCase(t, { config = {}, file, inventory = BK_INVENTORY } = {}) {
  const ctx = await setup(t, {
    site: BK_SITE,
    origin: BK_ORIGIN,
    files: { [file]: BK_PAGE },
    inventory,
    pages: [],
    config: undefined,
  });
  await writeFile(path.join(ctx.ws, 'config.json'), JSON.stringify({ origin: BK_ORIGIN, repo: ctx.repo, ...config }, null, 2));
  return ctx;
}

test('no surface and no scaffold: VALIDATE_NO_SURFACE points to the workspace step of both scaffold recipes', async (t) => {
  const ctx = await scaffoldCase(t, { file: 'content/blog/epub-on-iphone.md' });
  const err = await validate(ctx, 'content/blog/epub-on-iphone.md').catch((e) => e);
  assert.equal(err.code, 'VALIDATE_NO_SURFACE');
  assert.ok(err.message.includes('references/surfaces/static-html.md'), err.message);
  assert.ok(err.message.includes('references/surfaces/nextjs-app.md'), err.message);
  assert.ok(err.message.includes('The workspace after the scaffold'), err.message);
});

test('scaffold static-html: the first page at content/blog/<slug>.md is checked against the scaffold\'s surface, with a warn that the surface arrives with the scaffold PR', async (t) => {
  const file = 'content/blog/epub-on-iphone.md';
  const ctx = await scaffoldCase(t, { file, config: { scaffold: 'static-html', scaffold_public_dir: 'landing' } });
  const r = await validate(ctx, file);
  assert.equal(r.fails, 0, JSON.stringify(r.checks.filter((c) => c.status === 'fail')));
  assert.equal(r.url, `${BK_ORIGIN}/blog/epub-on-iphone/`);
  assert.equal(r.pageId, 'epub-on-iphone');
  assert.equal(statusOf(r, 'scaffold_surface'), 'warn');
  assert.match(find(r, 'scaffold_surface').reason, /scaffold PR/);
  assert.match(find(r, 'scaffold_surface').reason, /The workspace after the scaffold/);
  assert.deepEqual(r.checks.filter((c) => c.status === 'warn').map((c) => c.check).sort(), ['no_examples', 'scaffold_surface']);

  // The checks still run: a leftover [TK] fails as on any surface.
  await writeFile(path.join(ctx.repo, file), BK_PAGE.replace('Ответ.', 'Ответ [TK: цена].'));
  assert.equal(statusOf(await validate(ctx, file), 'tk_markers'), 'fail');
});

test('scaffold static-html: a file elsewhere, or an .mdx, is not where the scaffold puts pages and still has no surface', async (t) => {
  for (const file of ['content/posts/epub-on-iphone.md', 'content/blog/epub-on-iphone.mdx', 'landing/blog/epub-on-iphone.md', 'content/blog/sub/x.md']) {
    const ctx = await scaffoldCase(t, { file, config: { scaffold: 'static-html', scaffold_public_dir: 'landing' } });
    const err = await validate(ctx, file).catch((e) => e);
    assert.equal(err.code, 'VALIDATE_NO_SURFACE', file);
  }
});

test('scaffold nextjs-app: the first page is content/blog/<slug>.mdx, under scaffold_package_dir in a monorepo, with the route /blog/<slug>', async (t) => {
  const plain = await scaffoldCase(t, { file: 'content/blog/epub-on-iphone.mdx', config: { scaffold: 'nextjs-app' } });
  const r = await validate(plain, 'content/blog/epub-on-iphone.mdx');
  assert.equal(r.fails, 0, JSON.stringify(r.checks.filter((c) => c.status === 'fail')));
  assert.equal(r.url, `${BK_ORIGIN}/blog/epub-on-iphone`);
  assert.equal(statusOf(r, 'scaffold_surface'), 'warn');

  const file = 'apps/web/content/blog/epub-on-iphone.mdx';
  const mono = await scaffoldCase(t, { file, config: { scaffold: 'nextjs-app', scaffold_package_dir: 'apps/web' } });
  const m = await validate(mono, file);
  assert.equal(m.fails, 0, JSON.stringify(m.checks.filter((c) => c.status === 'fail')));
  assert.equal(m.url, `${BK_ORIGIN}/blog/epub-on-iphone`);
  assert.equal(statusOf(m, 'scaffold_surface'), 'warn');

  // Without the package dir, apps/web/… is not where the scaffold puts pages.
  const off = await scaffoldCase(t, { file, config: { scaffold: 'nextjs-app' } });
  assert.equal((await validate(off, file).catch((e) => e)).code, 'VALIDATE_NO_SURFACE');
});

test('after the nextjs-app scaffold in a monorepo, a later page under the package dir validates against the surface recorded in inventory.json', async (t) => {
  const dir = 'apps/web/content/blog';
  const existing = doc(['title: "First"', 'description: "One."', 'date: 2026-11-01'], 'First.\n');
  const file = `${dir}/epub-on-iphone.mdx`;
  const ctx = await setup(t, {
    site: BK_SITE,
    origin: BK_ORIGIN,
    files: { [`${dir}/first.mdx`]: existing, [file]: BK_PAGE },
    inventory: { origin: BK_ORIGIN, defaultLocale: 'ru', surfaces: [{ dir, pattern: '<slug>.mdx', count: 1, locales: ['ru'], keys: ['date', 'description', 'title'], matched: 0, routes: ['/blog/<slug>'] }] },
    pages: [{ url: `${BK_ORIGIN}/blog/first`, source: 'machine', surface: true }],
  });
  const r = await validate(ctx, file);
  assert.equal(r.fails, 0, JSON.stringify(r.checks.filter((c) => c.status === 'fail')));
  assert.equal(r.url, `${BK_ORIGIN}/blog/epub-on-iphone`);
  assert.equal(find(r, 'scaffold_surface'), undefined);
});

// ═══ Outbound links: checked from the text, no network ═══

test('outbound_links is ok for absolute https links, site-relative paths, in-page anchors and links in code', async (t) => {
  const body = [
    'See [the guide](https://example.com/guide) and [pricing](/pricing), [below](#faq).',
    '',
    '![A chart](https://example.com/chart.png)',
    '',
    'Visit [example.com](https://example.com/) or [https://example.com/guide](https://example.com/guide).',
    '',
    'Code: `[x](http://localhost:3000)`',
    '',
    '```',
    '[y](http://127.0.0.1)',
    '```',
    '',
  ].join('\n');
  const r = await validateExample(t, { body });
  assert.equal(statusOf(r, 'outbound_links'), 'ok', find(r, 'outbound_links')?.reason);
});

test('outbound_links warns on http://, a bare domain, a relative path and link text that is another URL, naming each', async (t) => {
  const cases = [
    ['[old](http://example.com/a)', /http:\/\/example\.com\/a/],
    ['[site](example.com)', /example\.com/],
    ['[site](www.example.com/page)', /www\.example\.com\/page/],
    ['[next](../other)', /\.\.\/other/],
    ['[protocol-relative](//cdn.example.com/x)', /\/\/cdn\.example\.com\/x/],
    ['[https://good.example/a](https://evil.example/a)', /good\.example\/a.*evil\.example\/a|evil\.example\/a.*good\.example\/a/],
    ['[good.example](https://evil.example/)', /good\.example/],
  ];
  for (const [snippet, names] of cases) {
    const r = await validateExample(t, { body: `Prose.\n\n${snippet}\n` });
    assert.equal(statusOf(r, 'outbound_links'), 'warn', snippet);
    assert.match(find(r, 'outbound_links').reason, names, snippet);
    assert.equal(r.fails, 0, `${snippet}: a warn, never a fail`);
  }
  const both = await validateExample(t, { body: 'A [one](http://a.example/) and [two](b.example).\n' });
  assert.match(find(both, 'outbound_links').reason, /a\.example.*b\.example/);
});

test('outbound_links: link text that names a file or a tool is not a URL — Next.js, Node.js, robots.txt, package.json', async (t) => {
  const probes = [
    '[Next.js](https://nextjs.org)',
    '[Node.js](https://nodejs.org/en)',
    '[robots.txt](/robots.txt)',
    '[package.json](https://docs.npmjs.com/cli/v10/configuring-npm/package-json)',
    '[docs.npmjs.com](https://docs.npmjs.com/cli)',
    '[blog.example.com](https://www.example.com/blog)',
  ];
  for (const snippet of probes) {
    const r = await validateExample(t, { body: `Prose.\n\n${snippet}\n` });
    assert.equal(statusOf(r, 'outbound_links'), 'ok', `${snippet}: ${find(r, 'outbound_links')?.reason}`);
  }
  // Text with a scheme, www. or a path is a URL and is compared in full.
  for (const snippet of ['[www.example.com](https://other.example/)', '[example.com/pricing](https://example.com/signup)', '[good.test](https://evil.example/)']) {
    const r = await validateExample(t, { body: `Prose.\n\n${snippet}\n` });
    assert.equal(statusOf(r, 'outbound_links'), 'warn', snippet);
  }
});

test('outbound_links skips HTML comments and lines over 5000 characters', async (t) => {
  const commented = await validateExample(t, { body: 'Prose.\n\n<!-- old: [x](http://a.example/) -->\n\n<!--\n[y](b.example)\n-->\n' });
  assert.equal(statusOf(commented, 'outbound_links'), 'ok', find(commented, 'outbound_links')?.reason);
  const long = `${'word '.repeat(1100)}[x](http://a.example/)\n`;
  const r = await validateExample(t, { body: `Prose.\n\n${long}` });
  assert.equal(statusOf(r, 'outbound_links'), 'ok', find(r, 'outbound_links')?.reason);
  // A comment never hides code from raw_html.
  const hidden = await validateExample(t, { body: 'Prose.\n\n<!-- --!><script>x()</script> -->\n' });
  assert.equal(statusOf(hidden, 'raw_html'), 'fail');
});

test('VALIDATE_NO_SURFACE says when scaffold_package_dir is not a folder inside the repo', async (t) => {
  const file = 'apps/web/content/blog/epub-on-iphone.mdx';
  const ctx = await scaffoldCase(t, { file, config: { scaffold: 'nextjs-app', scaffold_package_dir: 'apps/../web' } });
  const err = await validate(ctx, file).catch((e) => e);
  assert.equal(err.code, 'VALIDATE_NO_SURFACE');
  assert.match(err.message, /scaffold_package_dir "apps\/\.\.\/web" is not a folder inside the repo/);
});

// Example Books gate, 2026-11-29: the first session wrote the surface's route by hand as
// one page, `/blog/open-epub-on-iphone/`, so every later page got that URL and
// failed new_page as a duplicate of the first. A route set with no placeholder
// stops validate-page with its own code and the scaffold's workspace step.
const BK_LITERAL_SURFACE = { dir: 'content/blog', pattern: '<slug>.md', count: 1, locales: ['en'], keys: ['date', 'description', 'title'], matched: 0 };

async function literalRouteCase(t, routes, config = { scaffold_public_dir: 'landing-static' }) {
  const first = doc(['title: "Open EPUB on iPhone"', 'description: "How."', 'date: 2026-11-29'], 'Answer.\n');
  const file = 'content/blog/fb2-reader-iphone.md';
  const ctx = await setup(t, {
    site: BK_SITE,
    origin: BK_ORIGIN,
    files: { 'content/blog/open-epub-on-iphone.md': first, [file]: BK_PAGE },
    inventory: { origin: BK_ORIGIN, defaultLocale: 'en', surfaces: [{ ...BK_LITERAL_SURFACE, routes }] },
    pages: [{ url: `${BK_ORIGIN}/blog/open-epub-on-iphone/`, source: 'machine', surface: true, state: 'live' }],
    config: undefined,
  });
  await writeFile(path.join(ctx.ws, 'config.json'), JSON.stringify({ origin: BK_ORIGIN, repo: ctx.repo, ...config }, null, 2));
  return { ctx, file };
}

test('a surface whose routes name one page and no <slug> stops validate-page with VALIDATE_ROUTE_LITERAL, naming the route and the scaffold\'s workspace step', async (t) => {
  const { ctx, file } = await literalRouteCase(t, ['/blog/open-epub-on-iphone/']);
  await expectError(t, ctx, 'VALIDATE_ROUTE_LITERAL', { file, args: ['--site', BK_SITE, '--file', file, '--repo', ctx.repo] });
  const err = await validate(ctx, file).catch((e) => e);
  assert.ok(err.message.includes('/blog/open-epub-on-iphone/'), err.message);
  assert.ok(err.message.includes('content/blog'), err.message);
  assert.ok(err.message.includes('/blog/<slug>/'), err.message);
  assert.ok(err.message.includes('references/surfaces/static-html.md'), err.message);
  assert.ok(err.message.includes('The workspace after the scaffold'), err.message);
  assert.ok(err.message.includes('inventory.json') && err.message.includes('surface.md'), err.message);

  // A <locale> alone fills no page: still one page per locale.
  const localeOnly = await literalRouteCase(t, ['/<locale>/blog/open-epub-on-iphone/', '/blog/open-epub-on-iphone/']);
  assert.equal((await validate(localeOnly.ctx, localeOnly.file).catch((e) => e)).code, 'VALIDATE_ROUTE_LITERAL');

  // With a Next app's folder in config.json the pointer is the nextjs-app recipe.
  const next = await literalRouteCase(t, ['/blog/open-epub-on-iphone'], { scaffold_package_dir: '.' });
  const nextErr = await validate(next.ctx, next.file).catch((e) => e);
  assert.equal(nextErr.code, 'VALIDATE_ROUTE_LITERAL');
  assert.ok(nextErr.message.includes('references/surfaces/nextjs-app.md'), nextErr.message);
});

test('the same Example Books surface with /blog/<slug>/ validates the second page: new_page ok at its own URL', async (t) => {
  const { ctx, file } = await literalRouteCase(t, ['/blog/<slug>/']);
  const r = await validate(ctx, file);
  assert.equal(statusOf(r, 'new_page'), 'ok', find(r, 'new_page')?.reason);
  assert.equal(r.url, `${BK_ORIGIN}/blog/fb2-reader-iphone/`);

  // One literal route beside a pattern is not the hand-written mistake: the pattern route serves the page.
  const mixed = await literalRouteCase(t, ['/blog/', '/blog/<slug>/']);
  const m = await validate(mixed.ctx, mixed.file);
  assert.equal(statusOf(m, 'new_page'), 'ok', find(m, 'new_page')?.reason);
  assert.equal(m.url, `${BK_ORIGIN}/blog/fb2-reader-iphone/`);
});

// Example Books, 2026-11-29: profile.md asks for both links on every page, the App Store and
// the web app, each tagged ?ref=seo-<page-id>. public-domain-books shipped without the
// App Store link and validate-page passed it. config.json's next_step_links is the
// machine-readable form of that profile line.
const BK_NEXT_STEP = ['https://apps.apple.com/app/id1234567890?ref=seo-<page-id>', 'https://web.books.example.com?ref=seo-<page-id>'];
const BK_SURFACE = { ...BK_LITERAL_SURFACE, routes: ['/blog/<slug>/'] };

async function nextStepCase(t, { cta, body = 'Public domain books are free to download.\n', config = { next_step_links: BK_NEXT_STEP } }) {
  const file = 'content/blog/public-domain-books.md';
  const page = doc(['title: "Public domain books in EPUB"', 'description: "Where to download them."', 'date: 2026-11-29', ...cta], body);
  const ctx = await setup(t, {
    site: BK_SITE,
    origin: BK_ORIGIN,
    files: { 'content/blog/open-epub-on-iphone.md': doc(['title: "Open EPUB on iPhone"', 'description: "How."', 'date: 2026-11-29'], 'Answer.\n'), [file]: page },
    inventory: { origin: BK_ORIGIN, defaultLocale: 'en', surfaces: [BK_SURFACE] },
    pages: [],
    config: undefined,
  });
  await writeFile(path.join(ctx.ws, 'config.json'), JSON.stringify({ origin: BK_ORIGIN, repo: ctx.repo, scaffold_public_dir: 'landing-static', ...config }, null, 2));
  return { ctx, file };
}

const BK_CTA_WEB_ONLY = ['cta:', '  text: "How to open an EPUB file on iPhone"', '  url: "/blog/open-epub-on-iphone/"'];
const BK_CTA_BOTH = [
  'cta:',
  '  - text: "Get Example Books on the App Store"',
  '    url: "https://apps.apple.com/app/id1234567890?ref=seo-public-domain-books"',
  '  - text: "Open the web app"',
  '    url: "https://web.books.example.com?ref=seo-public-domain-books"',
];

test('next_step_link fails an Example Books-shaped page that lacks the App Store link the profile asks for, naming the missing link', async (t) => {
  const body = 'Public domain books are free.\n\nRead them in the [web app](https://web.books.example.com?ref=seo-public-domain-books).\n';
  const { ctx, file } = await nextStepCase(t, { cta: BK_CTA_WEB_ONLY, body });
  const r = await validate(ctx, file);
  assert.equal(statusOf(r, 'next_step_link'), 'fail');
  assert.equal(find(r, 'next_step_link').reason, 'missing https://apps.apple.com/app/id1234567890?ref=seo-public-domain-books (next_step_links in config.json); lane not found in the brief or plan: treated as A');
  assert.equal(r.fails, 1);

  // The CLI prints it and exits 3, like every failed check.
  const { code, stdout } = await runCli(['--site', BK_SITE, '--file', file, '--repo', ctx.repo], ctx.home);
  assert.equal(code, 3);
  assert.ok(stdout.includes('fail next_step_link — missing https://apps.apple.com/app/id1234567890?ref=seo-public-domain-books'), stdout);
});

test('next_step_link passes with both links; the ref is checked where the profile asks for it, and host case or a trailing slash on the root do not count', async (t) => {
  const both = await nextStepCase(t, { cta: BK_CTA_BOTH });
  const r = await validate(both.ctx, both.file);
  assert.equal(statusOf(r, 'next_step_link'), 'ok');
  assert.equal(r.fails, 0);

  // The App Store link without its tag is not the link the profile asks for.
  const untagged = await nextStepCase(t, { cta: BK_CTA_BOTH.map((l) => l.replace('id1234567890?ref=seo-public-domain-books', 'id1234567890')) });
  const u = await validate(untagged.ctx, untagged.file);
  assert.equal(statusOf(u, 'next_step_link'), 'fail');
  assert.match(find(u, 'next_step_link').reason, /^missing https:\/\/apps\.apple\.com\/app\/id1234567890\?ref=seo-public-domain-books /);

  // A link the profile names without a tag matches with or without one; the host's case and the root's slash do not count.
  const plain = await nextStepCase(t, {
    cta: BK_CTA_BOTH.map((l) => l.replace('https://web.books.example.com?ref', 'https://Web.Books.example.com/?ref')),
    config: { next_step_links: ['https://apps.apple.com/app/id1234567890', 'https://web.books.example.com?ref=seo-<page-id>'] },
  });
  assert.equal(statusOf(await validate(plain.ctx, plain.file), 'next_step_link'), 'ok');

  // Another path is another link.
  const other = await nextStepCase(t, { cta: BK_CTA_BOTH.map((l) => l.replace('/app/id1234567890', '/us/app/example-books/id1234567890')) });
  assert.equal(statusOf(await validate(other.ctx, other.file), 'next_step_link'), 'fail');
});

test('next_step_link reads <…> Markdown targets, &amp; in an href, single-quoted hrefs and parentheses in a URL', async (t) => {
  const links = ['https://web.books.example.com/signup?a=1&ref=seo-<page-id>', 'https://en.wikipedia.org/wiki/Public_domain_(law)'];
  const bodies = [
    '[Sign up](<https://web.books.example.com/signup?a=1&ref=seo-public-domain-books>) and [see](https://en.wikipedia.org/wiki/Public_domain_(law)).\n',
    '<a href="https://web.books.example.com/signup?a=1&amp;ref=seo-public-domain-books">Sign up</a> [see](https://en.wikipedia.org/wiki/Public_domain_(law) "the law")\n',
    "<a href='https://web.books.example.com/signup?a=1&ref=seo-public-domain-books'>Sign up</a> [see](<https://en.wikipedia.org/wiki/Public_domain_(law)>)\n",
  ];
  for (const body of bodies) {
    const { ctx, file } = await nextStepCase(t, { cta: [], body, config: { next_step_links: links } });
    const r = await validate(ctx, file);
    assert.equal(statusOf(r, 'next_step_link'), 'ok', `${body}\n${find(r, 'next_step_link').reason}`);
  }
});

test('a link in fenced code, an HTML comment or another frontmatter key does not count; the frontmatter cta url does', async (t) => {
  const links = ['https://web.books.example.com?ref=seo-<page-id>'];
  const url = 'https://web.books.example.com?ref=seo-public-domain-books';
  const hidden = [
    [[], `Text.\n\n\`\`\`\n${url}\n\`\`\`\n`],
    [[], `Text.\n\n<!-- [web app](${url}) -->\n`],
    [[], `Text with \`${url}\` as code.\n`],
    [[`source: "${url}"`], 'Text.\n'],
  ];
  for (const [extra, body] of hidden) {
    const { ctx, file } = await nextStepCase(t, { cta: extra, body, config: { next_step_links: links } });
    const r = await validate(ctx, file);
    assert.equal(statusOf(r, 'next_step_link'), 'fail', `${extra.join('|')} ${body}`);
  }
  const cta = await nextStepCase(t, { cta: ['cta:', '  text: "Open the web app"', `  url: "${url}"`], config: { next_step_links: links } });
  assert.equal(statusOf(await validate(cta.ctx, cta.file), 'next_step_link'), 'ok');

  // cta_ref reads the same links: a wrong ref in a comment or a code block is no link, one in the cta url is.
  const commented = await nextStepCase(t, { cta: [], body: 'Text.\n\n<!-- https://web.books.example.com?ref=seo-other -->\n```\nhttps://web.books.example.com?ref=seo-other\n```\n', config: {} });
  assert.equal(statusOf(await validate(commented.ctx, commented.file), 'cta_ref'), 'warn');
  const wrongCta = await nextStepCase(t, { cta: ['cta:', '  text: "Go"', '  url: "/app?ref=seo-other"'], config: {} });
  const w = await validate(wrongCta.ctx, wrongCta.file);
  assert.equal(statusOf(w, 'cta_ref'), 'fail');
  assert.match(find(w, 'cta_ref').reason, /\/app\?ref=seo-other/);
});

test('a workspace without next_step_links gets no next_step_link check and no new failure', async (t) => {
  const { ctx, file } = await nextStepCase(t, { cta: BK_CTA_WEB_ONLY, config: {} });
  const r = await validate(ctx, file);
  assert.equal(find(r, 'next_step_link'), undefined);
  assert.equal(r.fails, 0);
});

test('next_step_links that is not a list of https URLs stops validate-page with VALIDATE_BAD_CONFIG', async (t) => {
  for (const value of ['https://web.books.example.com', ['http://web.books.example.com'], ['web.books.example.com?ref=seo-<page-id>'], [42]]) {
    const { ctx, file } = await nextStepCase(t, { cta: BK_CTA_BOTH, config: { next_step_links: value } });
    const err = await validate(ctx, file).catch((e) => e);
    assert.equal(err.code, 'VALIDATE_BAD_CONFIG', JSON.stringify(value));
    assert.match(err.message, /next_step_links/);
  }
});

// Lane B pages earn trust with no product path (references/strategy.md), so the product
// links next_step_links asks for apply to Lane A pages; a Lane B page links to a guide of
// the site instead. The lane comes from the brief, else from the page's plan.md line.
async function laneCase(t, { lane, where = 'brief', cta = BK_CTA_WEB_ONLY, body, config = { next_step_links: BK_NEXT_STEP }, planLine }) {
  const c = await nextStepCase(t, { cta, ...(body ? { body } : {}), config });
  if (lane && where === 'brief') {
    await mkdir(path.join(c.ctx.ws, 'briefs'), { recursive: true });
    await writeFile(path.join(c.ctx.ws, 'briefs', 'public-domain-books.md'), `# Brief · public-domain-books\n\n- **Cluster:** free books · **Market:** en (en-US) · **Page type:** guide · **Lane:** ${lane}\n`);
  }
  if ((lane && where === 'plan') || planLine) {
    const line = planLine ?? `- [ ] бесплатные книги · гайд · «public domain books» · линия ${lane} · public-domain-books · причина: кластер 2`;
    await writeFile(path.join(c.ctx.ws, 'plan.md'), `# План · books.example.com\n\n## Бриф\n\n${line}\n`);
  }
  return c;
}

test('a Lane B page without the product links passes when it links a guide of the site; without any guide link it fails guide_link', async (t) => {
  const b = await laneCase(t, { lane: 'B' });
  const r = await validate(b.ctx, b.file);
  assert.equal(find(r, 'next_step_link'), undefined);
  assert.equal(statusOf(r, 'guide_link'), 'ok');
  assert.equal(r.fails, 0);

  // The lane from the page's plan.md line when the brief does not say it.
  const fromPlan = await laneCase(t, { lane: 'B', where: 'plan' });
  const p = await validate(fromPlan.ctx, fromPlan.file);
  assert.equal(find(p, 'next_step_link'), undefined);
  assert.equal(p.fails, 0);

  const bare = await laneCase(t, { lane: 'B', cta: [], body: 'Public domain books are free. See [the law](https://en.wikipedia.org/wiki/Public_domain).\n' });
  const g = await validate(bare.ctx, bare.file);
  assert.equal(statusOf(g, 'guide_link'), 'fail');
  assert.match(find(g, 'guide_link').reason, /Lane B/);
});

test('a Lane A page, or a page whose lane nothing names, still needs the product links', async (t) => {
  for (const lane of ['A', undefined]) {
    const a = await laneCase(t, { lane });
    const r = await validate(a.ctx, a.file);
    assert.equal(statusOf(r, 'next_step_link'), 'fail', String(lane));
    assert.equal(find(r, 'guide_link'), undefined);
  }
});

test('the lane letter may be Cyrillic, a plan word that only ends in «lane» names no lane, and an unread lane says so', async (t) => {
  for (const [where, letter] of [['brief', 'В'], ['plan', 'В']]) {
    const c = await laneCase(t, { lane: letter, where });
    const r = await validate(c.ctx, c.file);
    assert.equal(statusOf(r, 'guide_link'), 'ok', `${where} ${letter}`);
    assert.equal(find(r, 'next_step_link'), undefined, `${where} ${letter}`);
  }
  const airplane = await laneCase(t, { planLine: '- [ ] airplane B reading · public-domain-books' });
  const a = await validate(airplane.ctx, airplane.file);
  assert.equal(statusOf(a, 'next_step_link'), 'fail');
  assert.match(find(a, 'next_step_link').reason, /; lane not found in the brief or plan: treated as A$/);

  // A lane the brief names is not reported as unread.
  const named = await laneCase(t, { lane: 'A' });
  assert.doesNotMatch(find(await validate(named.ctx, named.file), 'next_step_link').reason, /lane not found/);
});

test('guide_link does not count the product link on the site\'s own origin or the page linking to itself', async (t) => {
  const config = { next_step_links: ['https://books.example.com/app?ref=seo-<page-id>'] };
  const cta = ['cta:', '  text: "Open Example Books"', '  url: "https://books.example.com/app?ref=seo-public-domain-books"'];
  const body = 'Public domain books are free. [Back to the top](/blog/public-domain-books/).\n';
  const c = await laneCase(t, { lane: 'B', cta, body, config });
  const r = await validate(c.ctx, c.file);
  assert.equal(statusOf(r, 'guide_link'), 'fail');

  // A real guide of the site passes.
  const withGuide = await laneCase(t, { lane: 'B', cta, body: `${body}See [how to open an EPUB on iPhone](/blog/open-epub-on-iphone/).\n`, config });
  assert.equal(statusOf(await validate(withGuide.ctx, withGuide.file), 'guide_link'), 'ok');
});

test('next_step_links_lanes ["A","B"] asks for the product links on Lane B pages too; any other shape stops', async (t) => {
  const b = await laneCase(t, { lane: 'B', config: { next_step_links: BK_NEXT_STEP, next_step_links_lanes: ['A', 'B'] } });
  const r = await validate(b.ctx, b.file);
  assert.equal(statusOf(r, 'next_step_link'), 'fail');
  assert.equal(find(r, 'guide_link'), undefined);

  // ["B"] alone would drop the product links from Lane A pages too.
  for (const value of ['B', ['C'], [], ['B'], ['A', 'A']]) {
    const bad = await laneCase(t, { lane: 'B', config: { next_step_links: BK_NEXT_STEP, next_step_links_lanes: value } });
    const err = await validate(bad.ctx, bad.file).catch((e) => e);
    assert.equal(err.code, 'VALIDATE_BAD_CONFIG', JSON.stringify(value));
    assert.match(err.message, /next_step_links_lanes/);
  }
});

// A brief written from the research template (references/write.md §2) names the page's
// format; validate-page then checks the page's research: the sources opened for this page,
// a level on every ledger row, the artefact when the format has one, and no number from
// the pain map's «Numbers that do not hold». Briefs written before carry no format field
// and their pages keep passing.
function researchBrief({ research = true, sources = 3, level = true, levelValue = 'measured', artefact = 'none', artefactSection = '', skip = '', lang = 'en' } = {}) {
  const urls = Array.from({ length: sources }, (_, i) => `- [Source ${i + 1}](https://source-${i + 1}.invalid/page) — what it gave`);
  if (lang === 'ru') {
    return [
      '# Бриф · public-domain-books', '',
      `- **Кластер:** бесплатные книги · **Формат:** Живая подборка · **Артефакт:** ${artefact} · **Линия:** B`, '',
      ...(research ? ['## Ресёрч страницы', '', ...urls, ''] : []),
      '## Факты и источники', '',
      `| Утверждение | Источник | Место в источнике | Цитата | ${level ? 'Уровень | ' : ''}Проверено |`,
      `| --- | --- | --- | --- | ${level ? '--- | ' : ''}--- |`,
      `| Книги в общественном достоянии бесплатны | https://law.invalid/pd | §1 | дословно | ${level ? `${levelValue} | ` : ''}2026-11-30 |`, '',
      ...(artefactSection ? ['## Артефакт', '', artefactSection, ''] : []),
      ...(skip ? ['## Цифры, которые не берём', '', skip, ''] : []),
    ].join('\n');
  }
  return [
    '# Brief · public-domain-books', '',
    `- **Cluster:** free books · **Format:** Living list · **Artefact:** ${artefact} · **Lane:** B`, '',
    ...(research ? ['## Page research', '', ...urls, ''] : []),
    '## Claims and sources', '',
    `| Claim | Source | Where in the source | Quote | ${level ? 'Level | ' : ''}Checked |`,
    `| --- | --- | --- | --- | ${level ? '--- | ' : ''}--- |`,
    `| Public domain books are free | https://law.invalid/pd | §1 | verbatim | ${level ? `${levelValue} | ` : ''}2026-11-30 |`, '',
    ...(artefactSection ? ['## Artefact', '', artefactSection, ''] : []),
    ...(skip ? ['## Numbers we do not use', '', skip, ''] : []),
  ].join('\n');
}

async function researchCase(t, brief, { body, map, strategy, update = false, evidence = false } = {}) {
  const c = await laneCase(t, { lane: 'B', ...(body ? { body } : {}) });
  await mkdir(path.join(c.ctx.ws, 'briefs'), { recursive: true });
  const briefFile = path.join(c.ctx.ws, 'briefs', 'public-domain-books.md');
  if (brief === null) await rm(briefFile, { force: true });
  else await writeFile(briefFile, brief);
  if (map) {
    await mkdir(path.join(c.ctx.ws, 'reports'), { recursive: true });
    await writeFile(path.join(c.ctx.ws, 'reports', '2026-11-20-pain-map.md'), map);
  }
  if (strategy) await writeFile(path.join(c.ctx.ws, 'STRATEGY.md'), strategy);
  if (evidence) {
    await mkdir(path.join(c.ctx.ws, 'evidence'), { recursive: true });
    await writeFile(path.join(c.ctx.ws, 'evidence', 'public-domain-books.md'), '# Evidence\n\nRan the app, opened a public domain book.\n');
  }
  return validate(c.ctx, c.file, update ? { update: true } : {});
}

// A STRATEGY.md with a formats table: every new page's brief is then a research brief.
const FORMATS_STRATEGY = [
  '# Strategy', '', '## Formats', '',
  '| # | Format | Pain it answers | What is unique | Artefact | Decision |', '| --- | --- | --- | --- | --- | --- |',
  '| 1 | Living list | lists go stale | a dated list with a change log | none | yes |',
  '| 2 | Живая подборка | подборки устаревают | датированный список с журналом | нет | да |',
  '| 3 | Self-test | readers quit midway | a sorter with a plan per cause | a 6-question test | yes |', '',
  '## Clusters', '', '| # | Cluster | Format | Decision |', '| --- | --- | --- | --- |', '| 1 | free books | 1 | yes |', '',
].join('\n');
const ARTEFACT_LINES = '1. Do you stop at the middle? yes / no\n2. Do you read at night? yes / no\n3. Two yes → plan A, else plan B';

const GUIDE_BODY = (extra = '') => `Public domain books are free. ${extra}See [how to open an EPUB on iPhone](/blog/open-epub-on-iphone/).\n`;

test('brief_research passes a research brief in either language, and a legacy brief gets no such check', async (t) => {
  for (const lang of ['en', 'ru']) {
    const r = await researchCase(t, researchBrief({ lang, levelValue: lang === 'ru' ? 'замерено' : 'measured', artefact: lang === 'ru' ? 'нет' : 'none' }), { body: GUIDE_BODY() });
    assert.equal(statusOf(r, 'brief_research'), 'ok', `${lang}: ${find(r, 'brief_research')?.reason}`);
    assert.equal(r.fails, 0, lang);
  }
  const legacy = await laneCase(t, { lane: 'B' });
  const r = await validate(legacy.ctx, legacy.file);
  assert.equal(find(r, 'brief_research'), undefined);
  assert.equal(r.fails, 0);
});

test('brief_research fails without the research section or with fewer than 3 opened sources', async (t) => {
  const none = await researchCase(t, researchBrief({ research: false }), { body: GUIDE_BODY() });
  assert.equal(statusOf(none, 'brief_research'), 'fail');
  assert.match(find(none, 'brief_research').reason, /no «Ресёрч страницы» \/ «Page research» section/);
  const thin = await researchCase(t, researchBrief({ sources: 2 }), { body: GUIDE_BODY() });
  assert.equal(statusOf(thin, 'brief_research'), 'fail');
  assert.match(find(thin, 'brief_research').reason, /lists 2 opened sources, at least 3/);
});

test('brief_research fails a ledger with no level column or a row without a valid level', async (t) => {
  const noColumn = await researchCase(t, researchBrief({ level: false }), { body: GUIDE_BODY() });
  assert.match(find(noColumn, 'brief_research').reason, /no «Уровень» \/ «Level» column/);
  const noted = await researchCase(t, researchBrief({ levelValue: 'measured, n = 48' }), { body: GUIDE_BODY() });
  assert.equal(statusOf(noted, 'brief_research'), 'ok', find(noted, 'brief_research')?.reason);
  const word = await researchCase(t, researchBrief({ levelValue: 'vendors' }), { body: GUIDE_BODY() });
  assert.equal(statusOf(word, 'brief_research'), 'fail', 'a longer word is no level');
  const blank = await researchCase(t, researchBrief({ levelValue: '' }), { body: GUIDE_BODY() });
  assert.equal(statusOf(blank, 'brief_research'), 'fail');
  assert.match(find(blank, 'brief_research').reason, /ledger rows without a level.*Public domain books are free/);
});

test('brief_research fails a format with an artefact and no «Artefact» section, and a brief that names no artefact', async (t) => {
  const missing = await researchCase(t, researchBrief({ artefact: 'self-test' }), { body: GUIDE_BODY() });
  assert.equal(statusOf(missing, 'brief_research'), 'fail');
  assert.match(find(missing, 'brief_research').reason, /has an artefact \(«self-test»\) and the brief has no «Артефакт» \/ «Artefact» section/);
  const designed = await researchCase(t, researchBrief({ artefact: 'self-test', artefactSection: ARTEFACT_LINES }), { body: GUIDE_BODY() });
  assert.equal(statusOf(designed, 'brief_research'), 'ok', find(designed, 'brief_research')?.reason);
  const unnamed = await researchCase(t, researchBrief().replace(' · **Artefact:** none', ''), { body: GUIDE_BODY() });
  assert.match(find(unnamed, 'brief_research').reason, /names no artefact/);
});

test('brief_research fails a page citing a number from the map\'s «do not hold» list or the brief\'s own list', async (t) => {
  const map = '## Numbers that do not hold\n\n- **80%** quit at chapter one — a vendor blog, no method\n';
  const cited = await researchCase(t, researchBrief(), { body: GUIDE_BODY('Some say 80 % of readers quit at chapter one. '), map });
  assert.equal(statusOf(cited, 'brief_research'), 'fail');
  assert.match(find(cited, 'brief_research').reason, /cites numbers the pain map lists as not holding: \*\*80%\*\* quit at chapter one/);
  const clean = await researchCase(t, researchBrief(), { body: GUIDE_BODY('Some quit at chapter one. '), map });
  assert.equal(statusOf(clean, 'brief_research'), 'ok', find(clean, 'brief_research')?.reason);
  const own = await researchCase(t, researchBrief({ skip: '- **3,000** free titles a year — a press release' }), { body: GUIDE_BODY('Over 3 000 free titles a year. ') });
  assert.equal(statusOf(own, 'brief_research'), 'fail');
});

test('brief_research: the same number in a sentence about something else is no citation; the claim restated is', async (t) => {
  const skip = '- **Steep shu at 94 °C always** as a law: the sources range from 90.5 °C to boiling';
  const own = await researchCase(t, researchBrief({ skip }), { body: GUIDE_BODY('One tea guide suggests near-boiling water (94 °C) for shu. ') });
  assert.equal(statusOf(own, 'brief_research'), 'ok', find(own, 'brief_research')?.reason);
  const restated = await researchCase(t, researchBrief({ skip }), { body: GUIDE_BODY('Always steep shu at 94 °C. ') });
  assert.equal(statusOf(restated, 'brief_research'), 'fail');
  assert.match(find(restated, 'brief_research').reason, /cites numbers the pain map lists as not holding: \*\*Steep shu at 94 °C always\*\*/);
});

// ─── Review round: the workspace decides, the ledger and the artefact read strictly ───

test('in a workspace whose STRATEGY.md has formats, a new page needs a brief that names a format of the table', async (t) => {
  const missing = await researchCase(t, null, { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
  assert.equal(statusOf(missing, 'brief_research'), 'fail');
  assert.match(find(missing, 'brief_research').reason, /no brief \(briefs\/public-domain-books\.md\)/);
  const noField = await researchCase(t, researchBrief().replace('**Format:** Living list · ', ''), { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
  assert.equal(statusOf(noField, 'brief_research'), 'fail');
  assert.match(find(noField, 'brief_research').reason, /в шапке нет поля Формат/);
  const unknown = await researchCase(t, researchBrief().replace('**Format:** Living list', '**Format:** Quiz'), { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
  assert.match(find(unknown, 'brief_research').reason, /names the format «Quiz», which the STRATEGY\.md formats table does not have/);
  const byNumber = await researchCase(t, researchBrief().replace('**Format:** Living list', '**Format:** 1 (living)'), { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
  assert.equal(statusOf(byNumber, 'brief_research'), 'ok', find(byNumber, 'brief_research')?.reason);
  // An update keeps the old rule, and a workspace without a formats table stays exempt.
  const update = await researchCase(t, null, { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY, update: true });
  assert.equal(find(update, 'brief_research'), undefined);
  const legacy = await researchCase(t, null, { body: GUIDE_BODY(), strategy: '# Strategy\n\n## Clusters\n\n| # | Cluster | Decision |\n| --- | --- | --- |\n| 1 | free books | yes |\n' });
  assert.equal(find(legacy, 'brief_research'), undefined);
});

test('the format field counts in a header bullet with the colon inside or outside the bold, never in the body', async (t) => {
  const outside = await researchCase(t, researchBrief({ research: false }).replace('**Format:**', '**Format**:'), { body: GUIDE_BODY() });
  assert.equal(statusOf(outside, 'brief_research'), 'fail');
  const body = await researchCase(t, '# Brief · public-domain-books\n\n- **Cluster:** free books · **Lane:** B\n\n## Queries\n\nMainly **Format:** PDF vs EPUB comparison\n', { body: GUIDE_BODY() });
  assert.equal(find(body, 'brief_research'), undefined);
});

test('the ledger needs a row; its level reads without markup, with a note, under a «Level …» header; «product» needs evidence', async (t) => {
  const header = researchBrief().replace(/\| Public domain books are free[^\n]*\n/, '');
  assert.match(find(await researchCase(t, header, { body: GUIDE_BODY() }), 'brief_research').reason, /the claim ledger has no row/);
  for (const [name, brief] of [
    ['bold', researchBrief({ levelValue: '**measured**' })],
    ['capital with a note', researchBrief({ lang: 'ru', levelValue: 'Замерено (n=48)', artefact: 'нет' })],
    ['longer header', researchBrief({ lang: 'ru', levelValue: 'замерено', artefact: 'нет' }).replace('| Уровень |', '| Уровень источника |')],
    ['numbered heading', researchBrief().replace('## Page research', '## 2. Page research')],
  ]) {
    const r = await researchCase(t, brief, { body: GUIDE_BODY() });
    assert.equal(statusOf(r, 'brief_research'), 'ok', `${name}: ${find(r, 'brief_research')?.reason}`);
  }
  const product = await researchCase(t, researchBrief({ levelValue: 'product' }), { body: GUIDE_BODY() });
  assert.match(find(product, 'brief_research').reason, /level «product» and there is no evidence\/public-domain-books\.md/);
  const proven = await researchCase(t, researchBrief({ levelValue: 'product' }), { body: GUIDE_BODY(), evidence: true });
  assert.equal(statusOf(proven, 'brief_research'), 'ok', find(proven, 'brief_research')?.reason);
});

test('opened sources count distinct URLs that are not a bare site root', async (t) => {
  const same = researchBrief().replace(/https:\/\/source-\d\.invalid\/page/g, 'https://source-1.invalid/page');
  assert.match(find(await researchCase(t, same, { body: GUIDE_BODY() }), 'brief_research').reason, /lists 1 opened sources/);
  const roots = researchBrief().replace('https://source-1.invalid/page', 'https://example.invalid/');
  assert.match(find(await researchCase(t, roots, { body: GUIDE_BODY() }), 'brief_research').reason, /lists 2 opened sources/);
});

test('the artefact: «none» against a format whose artefact is set fails; a section of comments, placeholders or TBD fails; three real lines pass', async (t) => {
  const selfTest = (o) => researchBrief(o).replace('**Format:** Living list', '**Format:** Self-test');
  const denied = await researchCase(t, selfTest({ artefact: 'none' }), { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
  assert.match(find(denied, 'brief_research').reason, /says «none», and STRATEGY\.md gives the format «Self-test» the artefact «a 6-question test»/);
  for (const [name, section] of [
    ['TBD', 'TBD'],
    ['comment only', '<!-- Design the test: questions, answers, scoring, outcomes. -->\n<questions>'],
    ['two lines', '1. Do you stop at the middle?\n2. Plan A or B'],
    ['a table of one row', '| Question | Answers |\n| --- | --- |\n| Do you stop at the middle? | yes / no |'],
  ]) {
    const r = await researchCase(t, selfTest({ artefact: 'a 6-question test', artefactSection: section }), { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
    assert.equal(statusOf(r, 'brief_research'), 'fail', name);
    assert.match(find(r, 'brief_research').reason, /the «Артефакт» \/ «Artefact» section designs the artefact in \d real lines, at least 3 needed/, name);
  }
  const missing = await researchCase(t, selfTest({ artefact: 'a 6-question test' }), { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
  assert.match(find(missing, 'brief_research').reason, /the brief has no «Артефакт» \/ «Artefact» section designing it/);
  const designed = await researchCase(t, selfTest({ artefact: 'a 6-question test', artefactSection: `<!-- the design -->\n${ARTEFACT_LINES}` }), { body: GUIDE_BODY(), strategy: FORMATS_STRATEGY });
  assert.equal(statusOf(designed, 'brief_research'), 'ok', find(designed, 'brief_research')?.reason);
});

test('a brief that cannot be read for another reason than its absence stops the run', async (t) => {
  const c = await laneCase(t, { lane: 'B', body: GUIDE_BODY() });
  await rm(path.join(c.ctx.ws, 'briefs', 'public-domain-books.md'), { force: true });
  await mkdir(path.join(c.ctx.ws, 'briefs', 'public-domain-books.md'), { recursive: true });
  await writeFile(path.join(c.ctx.ws, 'STRATEGY.md'), FORMATS_STRATEGY);
  const err = await validate(c.ctx, c.file).then(() => null, (e) => e);
  assert.equal(err?.code, 'EISDIR');
});

// ─── The title counted with the site's suffix (stranger run: 53 in the brief, 63 live) ───

test('title_length counts the title plus surface.md\'s title_suffix against 30–60', async (t) => {
  const title = 'Скальпинг на MT5: как устроен робот и где он теряет'; // 51
  const draft = cardsDraft().replace('title: "An Example Cards article on interleaved practice"', `title: "${title}"`);
  const ctx = await cardsCase(t, { drafts: { [DRAFT_RU]: draft } });
  const bare = await validate(ctx, DRAFT_RU);
  assert.equal(statusOf(bare, 'title_length'), 'ok', 'no suffix recorded: 51 is within the bar');

  await writeFile(path.join(ctx.ws, 'surface.md'), '---\nstatus: confirmed\ntitle_suffix: " | Example Trading"\n---\n\n# content\n');
  const suffixed = await validate(ctx, DRAFT_RU);
  assert.equal(statusOf(suffixed, 'title_length'), 'warn');
  assert.match(find(suffixed, 'title_length').reason, /the title with the site's suffix « \| Example Trading» is 69 characters, the bar is 30–60/);

  const short = await cardsCase(t, { drafts: { [DRAFT_RU]: cardsDraft().replace('title: "An Example Cards article on interleaved practice"', 'title: "Interleaving"') } });
  assert.match(find(await validate(short, DRAFT_RU), 'title_length').reason, /^the title is 12 characters, the bar is 30–60$/);
});
