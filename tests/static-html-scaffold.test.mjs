// The static-html scaffold end to end, as references/surfaces/static-html.md
// tells the agent to use it: a fake product repo whose host serves `public/`
// gets the scaffold folder copied in, the placeholders filled, a first page
// written and the build run as `node seo/build-blog.mjs`. The generated HTML is
// then checked the way the rest of the skill will see it: validate-page with
// the surface the recipe records, the audit engine on the page, and publish's
// fingerprint (title, canonical, first sentence) against the raw HTML.

import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runValidatePage } from '../scripts/validate-page.mjs';
import { auditPage, blocked } from '../scripts/lib/audit.mjs';
import { fingerprint } from '../scripts/publish.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAFFOLD = path.join(REPO_ROOT, 'templates', 'scaffolds', 'static-html');
const RECIPE = path.join(REPO_ROOT, 'references', 'surfaces', 'static-html.md');

const SITE = 'acme.example';
const ORIGIN = `https://${SITE}`;
const SLUG = 'order-coffee-in-lisbon';
const URL_ = `${ORIGIN}/blog/${SLUG}/`;
const TITLE = 'How to order coffee in Lisbon';

const PAGE = `---
title: "${TITLE}"
description: "What to say at the counter, from a bica to a galão, and what each costs."
date: 2026-11-28
locale: en
cta:
  text: Practise the phrases in Acme
  url: "https://app.acme.example/signup?ref=seo-${SLUG}"
---

Ask for **uma bica** and you get an espresso; that is the direct answer. The rest of this page covers milk, sizes and prices.

## The words at the counter

- *uma bica*: an espresso
- *um galão*: a tall milky coffee
- *um pingo*: an espresso with a drop of milk

| Drink | Typical price |
|:------|--------------:|
| Bica | 0.80 € |
| Galão | 1.40 € |

Read more in [our pronunciation guide](/guides/pronunciation) or say \`obrigado\` when you leave.
`;

function runNode(args, cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

async function listFiles(dir, rel = '') {
  const out = [];
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await listFiles(dir, child)));
    else out.push(child);
  }
  return out.sort();
}

async function snapshot(dir) {
  const out = {};
  for (const f of await listFiles(dir)) {
    const file = path.join(dir, f);
    out[f] = { sha: createHash('sha256').update(await readFile(file)).digest('hex'), mtime: (await stat(file)).mtimeMs };
  }
  return out;
}

async function tempDir(t, prefix) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the scaffold folder holds exactly the build script and its config, neither executable (pr.mjs refuses executables)', async () => {
  assert.deepEqual(await listFiles(SCAFFOLD), ['seo/blog.config.json', 'seo/build-blog.mjs']);
  for (const f of await listFiles(SCAFFOLD)) {
    assert.equal((await stat(path.join(SCAFFOLD, f))).mode & 0o111, 0, `${f} is executable`);
  }
  const config = JSON.parse(await readFile(path.join(SCAFFOLD, 'seo', 'blog.config.json'), 'utf8'));
  assert.deepEqual(Object.keys(config).sort(), ['blog_description', 'blog_title', 'default_locale', 'origin', 'public_dir', 'site_name']);
  for (const value of Object.values(config)) assert.match(value, /^__[A-Z_]+__$/, 'every value is a placeholder');
});

test('a repo serving public/: copy the scaffold, write a page, build; the page, index and sitemap are right, and a rebuild changes nothing', async (t) => {
  const repo = await tempDir(t, 'seo-static-repo-');
  const home = await tempDir(t, 'seo-static-home-');
  await mkdir(path.join(repo, 'public'), { recursive: true });
  await writeFile(path.join(repo, 'public', 'index.html'), '<!doctype html><html lang="en"><head><title>Acme</title></head><body><h1>Acme</h1></body></html>\n');
  await writeFile(path.join(repo, 'public', 'robots.txt'), 'User-agent: *\nAllow: /\n');

  // 1. The scaffold, placeholders filled.
  await cp(SCAFFOLD, repo, { recursive: true });
  const configPath = path.join(repo, 'seo', 'blog.config.json');
  const filled = (await readFile(configPath, 'utf8'))
    .replace('__ORIGIN__', ORIGIN).replace('__PUBLIC_DIR__', 'public').replace('__SITE_NAME__', 'Acme')
    .replace('__BLOG_TITLE__', 'Acme guides').replace('__BLOG_DESCRIPTION__', 'Short guides to speaking Portuguese.')
    .replace('__LOCALE__', 'en');
  assert.doesNotMatch(filled, /__[A-Z_]+__/);
  await writeFile(configPath, filled);

  // 2. The first page, and the robots line the recipe adds.
  await mkdir(path.join(repo, 'content', 'blog'), { recursive: true });
  const pageFile = path.join(repo, 'content', 'blog', `${SLUG}.md`);
  await writeFile(pageFile, PAGE);
  await writeFile(path.join(repo, 'public', 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/blog/sitemap.xml\n`);

  // 3. The build, from another folder.
  const first = await runNode([path.join(repo, 'seo', 'build-blog.mjs')], os.tmpdir());
  assert.equal(first.code, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /note:/, 'robots.txt names the blog sitemap');
  assert.deepEqual(await listFiles(path.join(repo, 'public')), ['blog/index.html', 'blog/index.md', `blog/${SLUG}/index.html`, `blog/${SLUG}/index.md`, 'blog/sitemap.xml', 'index.html', 'robots.txt']);

  const html = await readFile(path.join(repo, 'public', 'blog', SLUG, 'index.html'), 'utf8');
  assert.match(html, new RegExp(`<title>${TITLE} · Acme</title>`));
  assert.match(html, new RegExp(`<link rel="canonical" href="${URL_.replace(/[.]/g, '\\.')}">`));
  assert.equal(html.match(/<h1\b/g).length, 1);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.deepEqual(scripts.map((m) => m[1]), [' type="application/ld+json"'], 'no script other than the JSON-LD');
  const ld = JSON.parse(scripts[0][2]);
  assert.equal(ld['@type'], 'Article');
  assert.equal(ld.headline, TITLE);
  assert.equal(ld.datePublished, '2026-11-28');
  assert.equal(ld.publisher.name, 'Acme');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no event handler attribute');
  assert.match(html, /<code>obrigado<\/code>/);
  assert.match(html, /<h2>The words at the counter<\/h2>/);
  assert.match(html, /<td style="text-align:right">0\.80 €<\/td>/);
  assert.match(html, /<aside class="cta"><a href="https:\/\/app\.acme\.example\/signup\?ref=seo-order-coffee-in-lisbon">/);
  assert.match(html, /<header class="site"><a href="\/">Acme<\/a>/, 'the page links to the home page');

  const sitemap = await readFile(path.join(repo, 'public', 'blog', 'sitemap.xml'), 'utf8');
  assert.match(sitemap, new RegExp(`<loc>${URL_}</loc><lastmod>2026-11-28</lastmod>`));
  assert.match(await readFile(path.join(repo, 'public', 'blog', 'index.html'), 'utf8'), new RegExp(`<a href="/blog/${SLUG}/">${TITLE}</a>`));
  assert.match(await readFile(path.join(repo, 'public', 'blog', 'index.html'), 'utf8'), /<a href="\/">/, 'the index links to the home page');

  // 4. A second run: byte-identical, nothing rewritten.
  const before = await snapshot(path.join(repo, 'public'));
  const second = await runNode([path.join(repo, 'seo', 'build-blog.mjs')], repo);
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /0 files changed/);
  assert.deepEqual(await snapshot(path.join(repo, 'public')), before);
  assert.equal((await runNode([path.join(repo, 'seo', 'build-blog.mjs'), '--check'], repo)).code, 0);

  // 5. validate-page, with the surface the recipe records in the workspace.
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ origin: ORIGIN, repo }));
  await writeFile(path.join(ws, 'inventory.json'), JSON.stringify({
    origin: ORIGIN,
    defaultLocale: 'en',
    surfaces: [{ dir: 'content/blog', pattern: '<slug>.md', count: 1, locales: ['en'], keys: ['date', 'description', 'title'], matched: 0, routes: ['/blog/<slug>/'] }],
  }));
  const block = (await readFile(RECIPE, 'utf8')).match(/\n---\nstatus: scaffold static-html\ntitle_suffix: "([^"]*)"\n---\n/);
  assert.ok(block, 'the recipe\'s surface.md records the title suffix the build adds');
  await writeFile(path.join(ws, 'surface.md'), `---\nstatus: scaffold static-html\ntitle_suffix: "${block[1].replace('<site_name>', 'Acme')}"\n---\n`);
  const validated = await runValidatePage({ site: SITE, home, env: {}, file: `content/blog/${SLUG}.md` });
  assert.equal(validated.fails, 0, JSON.stringify(validated.checks.filter((c) => c.status === 'fail')));
  assert.equal(validated.url, URL_, 'validate-page derives the canonical the build writes');
  assert.deepEqual(validated.checks.filter((c) => c.status === 'warn').map((c) => c.check), ['no_examples']);
  assert.equal(validated.checks.find((c) => c.check === 'title_length').status, 'ok', `${TITLE} · Acme is ${TITLE.length + 7} characters, the length audit reads in <title>`);

  // 6. The audit engine on the generated page, as production will serve it.
  const report = auditPage({ url: URL_, status: 200, html, rendered_html: null, robots_txt: 'User-agent: *\nAllow: /\n', expected_locale: 'en' });
  assert.equal(blocked(report), false, JSON.stringify(report.findings.filter((f) => f.status !== 'pass')));
  const failing = report.findings.filter((f) => f.status === 'fail').map((f) => f.check);
  assert.deepEqual(failing, [], 'no remark either: title, description, one h1, locale, internal links');
  assert.equal(report.findings.find((f) => f.check === 'json_ld').observed, 'Article');

  // 7. publish's live check: the title in the h1, the first sentence in the text.
  const fp = fingerprint(PAGE, URL_);
  assert.equal(fp.title, TITLE);
  assert.ok(html.includes(`<h1>${fp.title}</h1>`));
  const text = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
  assert.ok(text.includes(fp.sentence), `first sentence not in the page text: ${fp.sentence}`);
});

test('the recipe names the build command, the served-folder check and the stop conditions', async () => {
  const recipe = await readFile(RECIPE, 'utf8');
  for (const needle of [
    'node seo/build-blog.mjs',
    'node seo/build-blog.mjs --check',
    'scaffold_public_dir',
    '"scaffold": "static-html"',
    '--scaffold static-html',
    'curl -sI',
    'audit.mjs',
    '--preview',
    'Sitemap: <origin>/blog/sitemap.xml',
    '/blog/<slug>/',
    'Framer',
  ]) assert.ok(recipe.includes(needle), `the recipe does not mention ${needle}`);
});
