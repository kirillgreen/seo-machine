// build-blog — the static-html scaffold's builder, copied into a product repo as
// seo/build-blog.mjs. Unit tests for its Markdown subset and frontmatter parser,
// and integration tests for buildBlog over a temp repo on disk (real files, no
// network). The end-to-end proof through the scaffold folder, validate-page and
// the audit engine is in tests/static-html-scaffold.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILDER = path.join(REPO_ROOT, 'templates', 'scaffolds', 'static-html', 'seo', 'build-blog.mjs');

let modPromise;
const api = () => (modPromise ??= import(BUILDER));
const md = async (src) => (await api()).renderMarkdown(src);

// ─── Markdown: blocks ───

test('headings: ## to ###### keep their level; a body # becomes h2, so the page title stays the only h1', async () => {
  assert.equal(await md('## Section'), '<h2>Section</h2>');
  assert.equal(await md('###### Six ######'), '<h6>Six</h6>');
  assert.equal(await md('# Top'), '<h2>Top</h2>');
  assert.equal(await md('#hashtag'), '<p>#hashtag</p>', 'no space after # is not a heading');
  assert.equal(await md('####### seven'), '<p>####### seven</p>');
});

test('paragraphs join their lines; a blank line splits them; two trailing spaces or a backslash break the line', async () => {
  assert.equal(await md('one\ntwo\n\nthree'), '<p>one\ntwo</p>\n<p>three</p>');
  assert.equal(await md('one  \ntwo'), '<p>one<br>\ntwo</p>');
  assert.equal(await md('one\\\ntwo'), '<p>one<br>\ntwo</p>');
});

test('horizontal rules: ---, *** and ___ (spaced too)', async () => {
  for (const rule of ['---', '***', '___', '- - -', '* * *']) assert.equal(await md(`a\n\n${rule}\n\nb`), '<p>a</p>\n<hr>\n<p>b</p>', rule);
});

test('fenced code keeps its text verbatim and escaped, takes a language class, and ignores Markdown inside', async () => {
  assert.equal(
    await md('```js\nconst a = 1 < 2 && "x";\n**not bold**\n```'),
    '<pre><code class="language-js">const a = 1 &lt; 2 &amp;&amp; &quot;x&quot;;\n**not bold**\n</code></pre>',
  );
  assert.equal(await md('~~~\nplain\n~~~'), '<pre><code>plain\n</code></pre>');
  assert.equal(await md('````\n```\ninner\n```\n````'), '<pre><code>```\ninner\n```\n</code></pre>');
  assert.equal(await md('```\nopen to the end'), '<pre><code>open to the end\n</code></pre>');
  assert.equal(await md('```"><script>\nx\n```'), '<pre><code class="language-&quot;&gt;&lt;script&gt;">x\n</code></pre>');
});

test('unordered and ordered lists, a start number, a nested list and a continuation line', async () => {
  assert.equal(await md('- a\n- b'), '<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
  assert.equal(await md('* a\n+ b'), '<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>', 'a new bullet char starts a new list');
  assert.equal(await md('1. a\n2. b'), '<ol>\n<li>a</li>\n<li>b</li>\n</ol>');
  assert.equal(await md('3) c\n4) d'), '<ol start="3">\n<li>c</li>\n<li>d</li>\n</ol>');
  assert.equal(
    await md('- a\n  - a1\n  - a2\n- b\n  more of b'),
    '<ul>\n<li>a\n<ul>\n<li>a1</li>\n<li>a2</li>\n</ul></li>\n<li>b\nmore of b</li>\n</ul>',
  );
  assert.equal(await md('- a\n\n- b'), '<ul>\n<li><p>a</p></li>\n<li><p>b</p></li>\n</ul>', 'a loose list keeps its paragraphs');
});

test('an ordered list interrupts a paragraph only when it starts at 1', async () => {
  assert.equal(await md('In\n2026. was a year'), '<p>In\n2026. was a year</p>');
  assert.equal(await md('Steps:\n1. one'), '<p>Steps:</p>\n<ol>\n<li>one</li>\n</ol>');
});

test('blockquotes hold blocks, with lazy continuation', async () => {
  assert.equal(await md('> quoted\nlazy\n>\n> - item'), '<blockquote>\n<p>quoted\nlazy</p>\n<ul>\n<li>item</li>\n</ul>\n</blockquote>');
});

test('tables: header, alignment, inline Markdown and escaped pipes in cells, short rows padded', async () => {
  assert.equal(
    await md('| Name | Price | Note |\n|:-----|------:|:----:|\n| **A** | 1 \\| 2 | `x|y` |\n| B |'),
    '<div class="table"><table>\n<thead>\n<tr><th style="text-align:left">Name</th><th style="text-align:right">Price</th><th style="text-align:center">Note</th></tr>\n</thead>\n' +
    '<tbody>\n<tr><td style="text-align:left"><strong>A</strong></td><td style="text-align:right">1 | 2</td><td style="text-align:center"><code>x|y</code></td></tr>\n' +
    '<tr><td style="text-align:left">B</td><td style="text-align:right"></td><td style="text-align:center"></td></tr>\n</tbody>\n</table></div>',
  );
  assert.equal(await md('a | b\n--|--\n1 | 2'), '<div class="table"><table>\n<thead>\n<tr><th>a</th><th>b</th></tr>\n</thead>\n<tbody>\n<tr><td>1</td><td>2</td></tr>\n</tbody>\n</table></div>');
  assert.equal(await md('a | b\nnot a delimiter'), '<p>a | b\nnot a delimiter</p>');
});

// ─── Markdown: inline ───

test('emphasis: strong, em, both, strikethrough; snake_case and lone stars stay text', async () => {
  assert.equal(await md('**b** __b__ *i* _i_ ***bi*** ~~d~~'), '<p><strong>b</strong> <strong>b</strong> <em>i</em> <em>i</em> <strong><em>bi</em></strong> <del>d</del></p>');
  assert.equal(await md('snake_case_name and 5 * 3 * 2'), '<p>snake_case_name and 5 * 3 * 2</p>');
  assert.equal(await md('слово_с_подчёркиванием'), '<p>слово_с_подчёркиванием</p>');
  assert.equal(await md('\\*not em\\*'), '<p>*not em*</p>');
});

test('inline code is escaped and takes no emphasis; double backticks hold a backtick', async () => {
  assert.equal(await md('use `a < b && *c*` here'), '<p>use <code>a &lt; b &amp;&amp; *c*</code> here</p>');
  assert.equal(await md('``a ` b``'), '<p><code>a ` b</code></p>');
  assert.equal(await md('an `unclosed tick'), '<p>an `unclosed tick</p>');
});

test('links: titles, relative targets, emphasis in the text, angle-bracket autolinks', async () => {
  assert.equal(await md('[Docs](https://example.com/a?b=1&c=2 "The docs")'), '<p><a href="https://example.com/a?b=1&amp;c=2" title="The docs">Docs</a></p>');
  assert.equal(await md('[home](/) and [up](../x) and [#](#top)'), '<p><a href="/">home</a> and <a href="../x">up</a> and <a href="#top">#</a></p>');
  assert.equal(await md('[**bold** link](https://example.com)'), '<p><a href="https://example.com"><strong>bold</strong> link</a></p>');
  assert.equal(await md('<https://example.com/x>'), '<p><a href="https://example.com/x">https://example.com/x</a></p>');
  assert.equal(await md('[mail](mailto:a@example.com) [call](tel:+100)'), '<p><a href="mailto:a@example.com">mail</a> <a href="tel:+100">call</a></p>');
  assert.equal(await md('[a (b)](https://example.com/x_(y))'), '<p><a href="https://example.com/x_(y)">a (b)</a></p>');
  assert.equal(await md('[not a link] (x)'), '<p>[not a link] (x)</p>');
});

test('unsafe link and image targets lose their link: javascript:, data:, vbscript:, any case or spacing', async () => {
  for (const target of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,x', 'vbscript:x']) {
    const out = await md(`[click](${target}) ![pic](${target})`);
    assert.doesNotMatch(out, /href=|src=/, `${JSON.stringify(target)} → ${out}`);
    assert.match(out, /click/);
  }
});

test('images: alt, title and lazy loading; an image inside a link', async () => {
  assert.equal(await md('![A chart](/img/chart.png "Sales")'), '<p><img src="/img/chart.png" alt="A chart" title="Sales" loading="lazy"></p>');
  assert.equal(await md('[![logo](/l.png)](https://example.com)'), '<p><a href="https://example.com"><img src="/l.png" alt="logo" loading="lazy"></a></p>');
});

test('raw HTML is escaped, never passed through, so no script, handler or iframe reaches the page', async () => {
  const out = await md('<script>alert(1)</script>\n\n<div onclick="x()">hi</div>\n\n<iframe src="https://evil.example"></iframe> & <b>b</b>');
  assert.equal(out,
    '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n' +
    '<p>&lt;div onclick=&quot;x()&quot;&gt;hi&lt;/div&gt;</p>\n' +
    '<p>&lt;iframe src=&quot;https://evil.example&quot;&gt;&lt;/iframe&gt; &amp; &lt;b&gt;b&lt;/b&gt;</p>');
  assert.doesNotMatch(out, /<(script|iframe|div|b)\b/);
  assert.equal(await md('[x](https://example.com/"onmouseover="alert(1))'), '<p><a href="https://example.com/&quot;onmouseover=&quot;alert(1)">x</a></p>');
});

test('a NUL in the source cannot forge a placeholder', async () => {
  const out = await md('a \u00000\u0000 [x](/y)');
  assert.equal(out, '<p>a �0� <a href="/y">x</a></p>');
});

// ─── Frontmatter ───

test('frontmatter: quoted and plain scalars, booleans, comments, a nested block and a flow map', async () => {
  const { parseFrontmatter } = await api();
  const doc = [
    '---',
    'title: "Order coffee: a guide"',
    "description: 'It''s short'",
    'date: 2026-11-01',
    'draft: false',
    'noindex: true',
    '# a comment',
    'locale: pt-BR # trailing comment',
    'cta:',
    '  text: Try it free',
    '  url: "https://app.example.com/signup?ref=seo-order-coffee"',
    'extra: { a: 1, b: "two, three" }',
    '---',
    '',
    'Body.',
  ].join('\r\n');
  const { data, body } = parseFrontmatter(doc);
  assert.deepEqual(data, {
    title: 'Order coffee: a guide',
    description: "It's short",
    date: '2026-11-01',
    draft: false,
    noindex: true,
    locale: 'pt-BR',
    cta: { text: 'Try it free', url: 'https://app.example.com/signup?ref=seo-order-coffee' },
    extra: { a: '1', b: 'two, three' },
  });
  assert.equal(body, '\nBody.');
  assert.deepEqual(parseFrontmatter('No frontmatter.'), { data: {}, body: 'No frontmatter.' });
});

test('frontmatter: an unclosed block or an unreadable line is an error that names the line', async () => {
  const { parseFrontmatter } = await api();
  assert.throws(() => parseFrontmatter('---\ntitle: x\n'), (err) => err.code === 'BLOG_BAD_FRONTMATTER');
  assert.throws(() => parseFrontmatter('---\ntitle: x\n\tbad: tab\n---\n'), (err) => err.code === 'BLOG_BAD_FRONTMATTER' && /line 3/.test(err.message));
});

// ─── buildBlog over a repo on disk ───

const ORIGIN = 'https://example.com';
const CONFIG = {
  origin: ORIGIN,
  public_dir: 'public',
  site_name: 'Example',
  blog_title: 'Example blog',
  blog_description: 'Guides from Example.',
  default_locale: 'en',
};

const page = (fm, body = 'The direct answer comes first. Then details.') =>
  `---\n${Object.entries(fm).map(([k, v]) => (typeof v === 'object' ? `${k}:\n${Object.entries(v).map(([a, b]) => `  ${a}: ${b}`).join('\n')}` : `${k}: ${v}`)).join('\n')}\n---\n\n${body}\n`;

async function tempRepo(t, { config = CONFIG, pages = {}, files = {} } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'seo-build-blog-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'seo'), { recursive: true });
  await mkdir(path.join(root, 'content', 'blog'), { recursive: true });
  if (config !== null) await writeFile(path.join(root, 'seo', 'blog.config.json'), JSON.stringify(config, null, 2));
  for (const [slug, text] of Object.entries(pages)) await writeFile(path.join(root, 'content', 'blog', `${slug}.md`), text);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

const read = (root, rel) => readFile(path.join(root, rel), 'utf8');
const build = async (root, opts = {}) => (await api()).buildBlog({ root, ...opts });
const codeOf = async (fn) => {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected a rejection');
};

async function listFiles(dir, rel = '') {
  const out = [];
  let entries;
  try {
    entries = await readdir(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await listFiles(dir, child)));
    else out.push(child);
  }
  return out.sort();
}

const ALPHA = page({ title: 'Alpha guide', description: 'All about alpha.', date: '2026-10-01' });
const BETA = page({ title: 'Beta guide', description: 'All about beta.', date: '2026-11-05', updated: '2026-11-20', locale: 'pt-BR',
  cta: { text: 'Try Example', url: 'https://app.example.com/signup?ref=seo-beta' } });

test('a page: lang, title, description, absolute canonical, Open Graph, Article JSON-LD, one h1, body, CTA, a link home', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA, beta: BETA } });
  await build(root);
  const html = await read(root, 'public/blog/beta/index.html');

  assert.match(html, /^<!doctype html>\n<html lang="pt-BR">/);
  assert.match(html, /<title>Beta guide · Example<\/title>/);
  assert.match(html, /<meta name="description" content="All about beta\.">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/example\.com\/blog\/beta\/">/);
  assert.match(html, /<meta property="og:type" content="article">/);
  assert.match(html, /<meta property="og:title" content="Beta guide">/);
  assert.match(html, /<meta property="og:url" content="https:\/\/example\.com\/blog\/beta\/">/);
  assert.match(html, /<meta property="og:site_name" content="Example">/);
  assert.match(html, /<meta property="og:locale" content="pt_BR">/);
  assert.equal(html.match(/<h1\b/g).length, 1);
  assert.match(html, /<h1>Beta guide<\/h1>/);
  assert.match(html, /<p>The direct answer comes first\. Then details\.<\/p>/);
  assert.match(html, /<aside class="cta"><a href="https:\/\/app\.example\.com\/signup\?ref=seo-beta">Try Example<\/a><\/aside>/);
  assert.match(html, /<a href="\/">/);
  assert.match(html, /<time datetime="2026-11-20">2026-11-20<\/time>/, 'the page shows its last material change');

  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'only the JSON-LD block');
  assert.equal(scripts[0][1], ' type="application/ld+json"');
  const ld = JSON.parse(scripts[0][2]);
  assert.deepEqual(ld, {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: 'Beta guide',
    description: 'All about beta.',
    datePublished: '2026-11-05',
    dateModified: '2026-11-20',
    inLanguage: 'pt-BR',
    mainEntityOfPage: 'https://example.com/blog/beta/',
    author: { '@type': 'Organization', name: 'Example', url: 'https://example.com/' },
    publisher: { '@type': 'Organization', name: 'Example', url: 'https://example.com/' },
  });

  // The other page: default locale, dateModified falls back to date, no CTA block.
  const alpha = await read(root, 'public/blog/alpha/index.html');
  assert.match(alpha, /<html lang="en">/);
  assert.doesNotMatch(alpha, /class="cta"/);
  assert.equal(JSON.parse(alpha.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]).dateModified, '2026-10-01');
});

test('the stylesheet is inline, starts with the swappable custom properties and has a dark scheme', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA } });
  await build(root);
  const html = await read(root, 'public/blog/alpha/index.html');
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const first = css.trim().split('}')[0];
  for (const prop of ['--bg', '--fg', '--muted', '--accent', '--font']) assert.match(first, new RegExp(`${prop}:`), prop);
  assert.match(css, /@media \(prefers-color-scheme: ?dark\)/);
  assert.doesNotMatch(html, /<link rel="stylesheet"/);
});

test('text from frontmatter is escaped everywhere, and the JSON-LD cannot close its script', async (t) => {
  const root = await tempRepo(t, { pages: { x: page({ title: '"A <b>&</b> </script><script>alert(1)</script>"', description: 'Q "quoted" <i>', date: '2026-10-01' }) } });
  await build(root);
  const html = await read(root, 'public/blog/x/index.html');
  assert.equal([...html.matchAll(/<script\b/g)].length, 1);
  assert.doesNotMatch(html, /<b>|<i>/);
  assert.match(html, /<h1>A &lt;b&gt;&amp;&lt;\/b&gt; &lt;\/script&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h1>/);
  assert.match(html, /content="Q &quot;quoted&quot; &lt;i&gt;"/);
  const block = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1];
  assert.doesNotMatch(block, /</);
  assert.equal(JSON.parse(block).headline, 'A <b>&</b> </script><script>alert(1)</script>');
});

test('the index lists pages newest first; drafts are skipped; a noindex page is built but left out of the index and the sitemap', async (t) => {
  const root = await tempRepo(t, {
    pages: {
      alpha: ALPHA,
      beta: BETA,
      gamma: page({ title: 'Gamma', description: 'G.', date: '2026-11-05' }),
      draft: page({ title: 'Draft', description: 'D.', date: '2026-12-01', draft: true }),
      hidden: page({ title: 'Hidden', description: 'H.', date: '2026-12-02', noindex: true }),
    },
  });
  const result = await build(root);
  const index = await read(root, 'public/blog/index.html');
  const listed = [...index.matchAll(/<a href="\/blog\/([a-z0-9-]+)\/">/g)].map((m) => m[1]);
  assert.deepEqual(listed, ['beta', 'gamma', 'alpha'], 'by date, newest first; a tie goes by slug');
  assert.match(index, /<html lang="en">/);
  assert.match(index, /<title>Example blog · Example<\/title>/);
  assert.match(index, /<link rel="canonical" href="https:\/\/example\.com\/blog\/">/);
  assert.match(index, /<meta name="description" content="Guides from Example\.">/);
  assert.equal(index.match(/<h1\b/g).length, 1);
  assert.doesNotMatch(index, /<script\b/);

  assert.equal(await stat(path.join(root, 'public/blog/draft')).catch(() => null), null, 'a draft is not built');
  const hidden = await read(root, 'public/blog/hidden/index.html');
  assert.match(hidden, /<meta name="robots" content="noindex">/);

  const sitemap = await read(root, 'public/blog/sitemap.xml');
  assert.equal(sitemap,
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    '  <url><loc>https://example.com/blog/</loc><lastmod>2026-11-20</lastmod></url>\n' +
    '  <url><loc>https://example.com/blog/beta/</loc><lastmod>2026-11-20</lastmod></url>\n' +
    '  <url><loc>https://example.com/blog/gamma/</loc><lastmod>2026-11-05</lastmod></url>\n' +
    '  <url><loc>https://example.com/blog/alpha/</loc><lastmod>2026-10-01</lastmod></url>\n' +
    '</urlset>\n');
  assert.deepEqual(result.pages, ['alpha', 'beta', 'gamma', 'hidden']);
});

test('a second run is byte-identical and writes nothing; --check passes in sync and fails when a source changed', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA, beta: BETA } });
  const first = await build(root);
  assert.deepEqual(first.written, ['public/blog/alpha/index.html', 'public/blog/alpha/index.md', 'public/blog/beta/index.html', 'public/blog/beta/index.md', 'public/blog/index.html', 'public/blog/index.md', 'public/blog/sitemap.xml']);
  const files = await listFiles(path.join(root, 'public'));
  const before = Object.fromEntries(await Promise.all(files.map(async (f) => [f, await read(root, `public/${f}`)])));
  const mtimes = Object.fromEntries(await Promise.all(files.map(async (f) => [f, (await stat(path.join(root, 'public', f))).mtimeMs])));

  const second = await build(root);
  assert.deepEqual(second.written, []);
  assert.deepEqual(second.removed, []);
  for (const f of files) {
    assert.equal(await read(root, `public/${f}`), before[f], f);
    assert.equal((await stat(path.join(root, 'public', f))).mtimeMs, mtimes[f], `${f} was rewritten`);
  }

  assert.deepEqual((await build(root, { check: true })).stale, []);
  await writeFile(path.join(root, 'content/blog/alpha.md'), ALPHA.replace('All about alpha.', 'All about alpha, revised.'));
  const check = await build(root, { check: true });
  assert.deepEqual(check.stale, ['public/blog/alpha/index.html', 'public/blog/alpha/index.md', 'public/blog/index.html', 'public/blog/index.md']);
  assert.equal(await read(root, 'public/blog/alpha/index.html'), before['blog/alpha/index.html'], '--check writes nothing');
});

test('a page whose source is gone is removed; a folder under blog/ the builder did not write is kept', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA, beta: BETA }, files: { 'public/blog/hand-made/index.html': '<p>mine</p>\n' } });
  await build(root);
  await rm(path.join(root, 'content/blog/beta.md'));
  const result = await build(root);
  assert.deepEqual(result.removed, ['public/blog/beta/index.html', 'public/blog/beta/index.md']);
  assert.equal(await stat(path.join(root, 'public/blog/beta')).catch(() => null), null);
  assert.equal(await read(root, 'public/blog/hand-made/index.html'), '<p>mine</p>\n');
  assert.doesNotMatch(await read(root, 'public/blog/index.html'), /beta/);
});

test('a broken page stops the build before anything is written, naming the file and what is wrong', async (t) => {
  const cases = [
    [page({ description: 'D.', date: '2026-10-01' }), /title/],
    [page({ title: 'T', date: '2026-10-01' }), /description/],
    [page({ title: 'T', description: 'D.' }), /date/],
    [page({ title: 'T', description: 'D.', date: '1 Oct 2026' }), /date/],
    [page({ title: 'T', description: 'D.', date: '2026-02-30' }), /date/],
    [page({ title: 'T', description: 'D.', date: '2026-10-01', updated: 'soon' }), /updated/],
    [page({ title: 'T', description: 'D.', date: '2026-10-01', locale: 'english please' }), /locale/],
    [page({ title: 'T', description: 'D.', date: '2026-10-01', cta: { text: 'Go', url: 'javascript:alert(1)' } }), /cta/],
    [page({ title: 'T', description: 'D.', date: '2026-10-01', cta: { text: 'Go' } }), /cta/],
  ];
  for (const [text, reason] of cases) {
    const root = await tempRepo(t, { pages: { alpha: ALPHA, broken: text } });
    const err = await codeOf(() => build(root));
    assert.equal(err.code, 'BLOG_BAD_PAGE', `${err.code}: ${err.message}`);
    assert.match(err.message, /content\/blog\/broken\.md/);
    assert.match(err.message, reason);
    assert.deepEqual(await listFiles(path.join(root, 'public')), [], `wrote files for ${reason}`);
  }
  const badName = await tempRepo(t, { pages: { 'Bad_Name': ALPHA } });
  const err = await codeOf(() => build(badName));
  assert.equal(err.code, 'BLOG_BAD_PAGE');
  assert.match(err.message, /Bad_Name/);
});

test('the config: missing, unfilled placeholders, a bad origin or a served folder outside the repo are refused', async (t) => {
  const missing = await tempRepo(t, { config: null, pages: { alpha: ALPHA } });
  assert.equal((await codeOf(() => build(missing))).code, 'BLOG_NO_CONFIG');

  const bad = [
    { origin: '__ORIGIN__' },
    { site_name: '__SITE_NAME__' },
    { origin: 'example.com' },
    { origin: 'https://example.com/shop' },
    { origin: 'ftp://example.com' },
    { public_dir: '../outside' },
    { public_dir: '/srv/www' },
    { public_dir: '' },
    { default_locale: 'english' },
    { blog_title: 7 },
  ];
  for (const patch of bad) {
    const root = await tempRepo(t, { config: { ...CONFIG, ...patch }, pages: { alpha: ALPHA } });
    const err = await codeOf(() => build(root));
    assert.equal(err.code, 'BLOG_BAD_CONFIG', `${JSON.stringify(patch)}: ${err.code} ${err.message}`);
  }
  // A trailing slash on the origin is tolerated; '.' serves from the repo root.
  const slash = await tempRepo(t, { config: { ...CONFIG, origin: 'https://example.com/', public_dir: '.' }, pages: { alpha: ALPHA } });
  await build(slash);
  assert.match(await read(slash, 'blog/alpha/index.html'), /href="https:\/\/example\.com\/blog\/alpha\/"/);
});

test('a served folder that is a symlink out of the repo is refused', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA } });
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'seo-build-blog-out-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, path.join(root, 'public'));
  const err = await codeOf(() => build(root));
  assert.equal(err.code, 'BLOG_BAD_CONFIG');
  assert.deepEqual(await listFiles(outside), []);
});

test('notes: robots.txt in the served folder that does not name the blog sitemap gets a hint; one that does gets none', async (t) => {
  const without = await tempRepo(t, { pages: { alpha: ALPHA }, files: { 'public/robots.txt': 'User-agent: *\nAllow: /\n' } });
  const a = await build(without);
  assert.deepEqual(a.notes, ['public/robots.txt does not name the blog sitemap: add the line "Sitemap: https://example.com/blog/sitemap.xml"']);
  assert.equal(await read(without, 'public/robots.txt'), 'User-agent: *\nAllow: /\n', 'robots.txt is never edited by the build');

  const named = await tempRepo(t, { pages: { alpha: ALPHA }, files: { 'public/robots.txt': 'User-agent: *\nSitemap: https://example.com/blog/sitemap.xml\n' } });
  assert.deepEqual((await build(named)).notes, []);
});

// ─── CLI ───

function runCli(args, cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

test('the CLI finds the repo from its own path (any cwd), prints what it wrote, and --check exits 1 when out of date', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA } });
  const script = path.join(root, 'seo', 'build-blog.mjs');
  await writeFile(script, await readFile(BUILDER));

  const first = await runCli([script], os.tmpdir());
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /wrote public\/blog\/alpha\/index\.html/);
  assert.equal((await runCli([script, '--check'], os.tmpdir())).code, 0);

  await writeFile(path.join(root, 'content/blog/alpha.md'), ALPHA.replace('Alpha guide', 'Alpha guide, second edition'));
  const stale = await runCli([script, '--check'], os.tmpdir());
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /out of date: public\/blog\/alpha\/index\.html/);

  await writeFile(path.join(root, 'content/blog/broken.md'), page({ title: 'T', description: 'D.' }));
  const broken = await runCli([script], os.tmpdir());
  assert.equal(broken.code, 2);
  assert.match(broken.stderr, /^BLOG_BAD_PAGE: .*content\/blog\/broken\.md/m);

  assert.equal((await runCli([script, '--nope'], os.tmpdir())).code, 2);
});

// ─── Guards: no destructive empty build, stray files, CTA, dates, symlinks ───

test('a build that finds no page source deletes nothing when generated pages exist: content/ gone, content/blog empty, or unreadable', async (t) => {
  for (const breakIt of [
    (root) => rm(path.join(root, 'content'), { recursive: true }),
    async (root) => {
      await rm(path.join(root, 'content', 'blog'), { recursive: true });
      await mkdir(path.join(root, 'content', 'blog'));
      await writeFile(path.join(root, 'content', 'blog', 'README.md'), '# Blog sources\n');
    },
  ]) {
    const root = await tempRepo(t, { pages: { alpha: ALPHA, beta: BETA } });
    await build(root);
    const before = Object.fromEntries(await Promise.all((await listFiles(path.join(root, 'public'))).map(async (f) => [f, await read(root, `public/${f}`)])));
    await breakIt(root);
    for (const check of [true, false]) {
      const err = await codeOf(() => build(root, { check }));
      assert.equal(err.code, 'BLOG_NO_CONTENT', `${err.code}: ${err.message}`);
      assert.match(err.message, /content\/blog/);
    }
    const after = Object.fromEntries(await Promise.all((await listFiles(path.join(root, 'public'))).map(async (f) => [f, await read(root, `public/${f}`)])));
    assert.deepEqual(after, before, 'the build deleted or rewrote generated files');
  }

  // A content/blog that is not a folder is an error, never "no pages".
  const root = await tempRepo(t, { pages: { alpha: ALPHA } });
  await build(root);
  await rm(path.join(root, 'content', 'blog'), { recursive: true });
  await writeFile(path.join(root, 'content', 'blog'), 'not a folder\n');
  const err = await codeOf(() => build(root));
  assert.notEqual(err.code, undefined);
  assert.ok(await read(root, 'public/blog/alpha/index.html'), 'the page was deleted');

  // Control: a fresh repo with no content and nothing generated builds an empty blog.
  const fresh = await tempRepo(t);
  await rm(path.join(fresh, 'content'), { recursive: true });
  const result = await build(fresh);
  assert.deepEqual(result.pages, []);
  assert.match(await read(fresh, 'public/blog/sitemap.xml'), /<urlset/);
});

test('README.md and files starting with _ or . in content/blog are skipped; a bad file name or a bad frontmatter slug fails with its own message', async (t) => {
  const root = await tempRepo(t, {
    pages: { alpha: ALPHA },
    files: {
      'content/blog/README.md': '# How to write a page\n',
      'content/blog/readme.md': 'lower-case readme\n',
      'content/blog/_notes.md': 'scratch, no frontmatter\n',
      'content/blog/.draft.md': 'hidden\n',
    },
  });
  const result = await build(root);
  assert.deepEqual(result.pages, ['alpha']);

  for (const name of ['Notes', 'my_post']) {
    const bad = await tempRepo(t, { pages: { alpha: ALPHA, [name]: BETA } });
    const err = await codeOf(() => build(bad));
    assert.equal(err.code, 'BLOG_BAD_PAGE', `${name}: ${err.code}`);
    assert.match(err.message, new RegExp(`content/blog/${name}\\.md`));
    assert.match(err.message, /rename the file/);
    assert.match(err.message, /keep the file out of content\/blog\/ in a page PR/);
    assert.doesNotMatch(err.message, /start its name with _/);
  }

  const fmSlug = await tempRepo(t, { pages: { alpha: ALPHA, good: page({ title: 'T', description: 'D.', date: '2026-10-01', slug: 'Bad Slug' }) } });
  const err = await codeOf(() => build(fmSlug));
  assert.equal(err.code, 'BLOG_BAD_PAGE');
  assert.match(err.message, /content\/blog\/good\.md/);
  assert.match(err.message, /slug: line/);
  assert.doesNotMatch(err.message, /rename the file/);
});

test('a CTA url must start with https://, http:// or a single /: a protocol-relative, scheme-less, mailto: or ftp: url is refused', async (t) => {
  for (const url of ['//evil.example/x', 'evil.example/signup', 'mailto:a@example.com', 'ftp://example.com/x', '/\\\\evil.example', 'signup']) {
    // The YAML double quotes read a doubled backslash as one, so that CTA url is /\evil.example.
    const root = await tempRepo(t, { pages: { alpha: ALPHA, broken: page({ title: 'T', description: 'D.', date: '2026-10-01', cta: { text: 'Go', url: `"${url}"` } }) } });
    const err = await codeOf(() => build(root));
    assert.equal(err.code, 'BLOG_BAD_PAGE', `${url}: ${err.code} ${err.message}`);
    assert.match(err.message, /cta needs text and a url that starts with https:\/\/, http:\/\/ or \//);
  }
  for (const url of ['/signup?ref=seo-x', 'https://app.example.com/signup', 'http://app.example.com/']) {
    const root = await tempRepo(t, { pages: { alpha: page({ title: 'T', description: 'D.', date: '2026-10-01', cta: { text: 'Go', url: `"${url}"` } }) } });
    await build(root);
    assert.match(await read(root, 'public/blog/alpha/index.html'), /class="cta"/, url);
  }
});

test('the page and the index show the same date: the last material change', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA, beta: BETA } });
  await build(root);
  const index = await read(root, 'public/blog/index.html');
  assert.match(index, /<a href="\/blog\/beta\/">Beta guide<\/a>.*<time datetime="2026-11-20">2026-11-20<\/time>/);
  assert.doesNotMatch(index, /2026-11-05/);
  assert.match(index, /<a href="\/blog\/alpha\/">Alpha guide<\/a>.*<time datetime="2026-10-01">2026-10-01<\/time>/);
  assert.match(await read(root, 'public/blog/beta/index.html'), /<time datetime="2026-11-20">2026-11-20<\/time>/);
});

test('a symlinked blog/ folder, slug folder or page file is refused before anything is written', async (t) => {
  const cases = [
    ['public/blog', 'elsewhere'],
    ['public/blog/alpha', 'elsewhere'],
    ['public/blog/alpha/index.html', 'elsewhere/target.html'],
  ];
  for (const [link, target] of cases) {
    const root = await tempRepo(t, { pages: { alpha: ALPHA }, files: { 'elsewhere/target.html': 'keep\n' } });
    await mkdir(path.dirname(path.join(root, link)), { recursive: true });
    await symlink(path.join(root, target), path.join(root, link));
    const err = await codeOf(() => build(root));
    assert.equal(err.code, 'BLOG_SYMLINK', `${link}: ${err.code} ${err.message}`);
    assert.match(err.message, new RegExp(link.replace(/[./]/g, '\\$&')));
    assert.deepEqual(await listFiles(path.join(root, 'elsewhere')), ['target.html'], `${link}: wrote through the link`);
    assert.equal(await read(root, 'elsewhere/target.html'), 'keep\n');
  }
});

// ─── Two CTAs, fonts ───

const TWO_CTAS = [
  '---',
  'title: "Two actions"',
  'description: "D."',
  'date: 2026-10-01',
  'cta:',
  '  - text: Download on the App Store',
  '    url: "https://apps.apple.com/app/id1?pt=123456789&ct=seo-two"',
  '  - text: Open the web app',
  '    url: /app?ref=seo-two',
  '---',
  '',
  'Body.',
  '',
].join('\n');

test('frontmatter: a block list of maps under a key', async () => {
  const { parseFrontmatter } = await api();
  assert.deepEqual(parseFrontmatter(TWO_CTAS).data.cta, [
    { text: 'Download on the App Store', url: 'https://apps.apple.com/app/id1?pt=123456789&ct=seo-two' },
    { text: 'Open the web app', url: '/app?ref=seo-two' },
  ]);
  assert.deepEqual(parseFrontmatter('---\ncta:\n  - { text: A, url: /a }\n---\n').data.cta, [{ text: 'A', url: '/a' }]);
  assert.throws(() => parseFrontmatter('---\ncta:\n  text: A\n  - text: B\n---\n'), (err) => err.code === 'BLOG_BAD_FRONTMATTER');
});

test('cta may be a list of up to two buttons, rendered side by side and stacked on a phone; each url is checked; three are refused', async (t) => {
  const root = await tempRepo(t, { pages: { two: TWO_CTAS } });
  await build(root);
  const html = await read(root, 'public/blog/two/index.html');
  assert.match(html, /<aside class="cta"><a href="https:\/\/apps\.apple\.com\/app\/id1\?pt=123456789&amp;ct=seo-two">Download on the App Store<\/a><a href="\/app\?ref=seo-two">Open the web app<\/a><\/aside>/);
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(css, /\.cta\{[^}]*display:flex[^}]*flex-wrap:wrap/);
  assert.match(css, /@media \(max-width:[^)]+\)\{\.cta\{flex-direction:column/);

  const three = TWO_CTAS.replace('---\n\nBody.', '  - text: Third\n    url: /third\n---\n\nBody.');
  const bad = [
    [three, /at most two/],
    [TWO_CTAS.replace('url: /app?ref=seo-two', 'url: //evil.example/app'), /cta needs text and a url that starts with https:\/\/, http:\/\/ or \//],
    [TWO_CTAS.replace('  - text: Open the web app\n', '  - title: Open the web app\n'), /cta needs text/],
    ['---\ntitle: "T"\ndescription: "D."\ndate: 2026-10-01\ncta: []\n---\n\nBody.\n', /cta/],
  ];
  for (const [text, reason] of bad) {
    const broken = await tempRepo(t, { pages: { broken: text } });
    const err = await codeOf(() => build(broken));
    assert.equal(err.code, 'BLOG_BAD_PAGE', `${err.code}: ${err.message}`);
    assert.match(err.message, reason);
  }
});

test('fonts: --font-head defaults to --font and sets h1–h3; blog.config.json fonts give @font-face rules with font-display: swap, font and font_head set the stacks', async (t) => {
  const plain = await tempRepo(t, { pages: { alpha: ALPHA } });
  await build(plain);
  const css = (await read(plain, 'public/blog/alpha/index.html')).match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(css.trim().split('}')[0], /--font-head:var\(--font\)/);
  assert.match(css, /h1,h2,h3\{font-family:var\(--font-head\)\}/);
  assert.doesNotMatch(css, /@font-face/);

  const config = {
    ...CONFIG,
    fonts: [
      { family: 'PT Sans', weight: '400', src: '/_ext/fonts/ptsans.woff2' },
      { family: 'PT Sans', weight: '700', style: 'italic', src: 'https://fonts.gstatic.com/s/ptsans/v17/jizdRExUiTo99u79D0e8fOydIRUdwzM.woff2' },
      { family: "PT Serif Caption", src: '/fonts/serif.ttf' },
    ],
    font: '"PT Sans", system-ui, sans-serif',
    font_head: "'PT Serif Caption', Georgia, serif",
  };
  const root = await tempRepo(t, { config, pages: { alpha: ALPHA } });
  await build(root);
  const styled = (await read(root, 'public/blog/alpha/index.html')).match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(styled, /@font-face\{font-family:"PT Sans";src:url\("\/_ext\/fonts\/ptsans\.woff2"\) format\("woff2"\);font-weight:400;font-style:normal;font-display:swap\}/);
  assert.match(styled, /@font-face\{font-family:"PT Sans";src:url\("https:\/\/fonts\.gstatic\.com\/s\/ptsans\/v17\/jizdRExUiTo99u79D0e8fOydIRUdwzM\.woff2"\) format\("woff2"\);font-weight:700;font-style:italic;font-display:swap\}/);
  assert.match(styled, /@font-face\{font-family:"PT Serif Caption";src:url\("\/fonts\/serif\.ttf"\) format\("truetype"\);font-weight:normal;font-style:normal;font-display:swap\}/);
  assert.match(styled, /:root\{--font:"PT Sans", system-ui, sans-serif;--font-head:'PT Serif Caption', Georgia, serif\}/);
  assert.equal((await build(root)).written.length, 0, 'the same config gives the same bytes');
});

test('fonts: other hosts, url( or quote injection, odd family names and bad weights are refused as BLOG_BAD_CONFIG', async (t) => {
  const font = (patch) => ({ ...CONFIG, fonts: [{ family: 'PT Sans', src: '/fonts/a.woff2', ...patch }] });
  const bad = [
    font({ src: 'https://evil.example/a.woff2' }),
    font({ src: 'https://fonts.gstatic.com.evil.example/a.woff2' }),
    font({ src: 'http://fonts.gstatic.com/a.woff2' }),
    font({ src: '//fonts.gstatic.com/a.woff2' }),
    font({ src: '/fonts/a.woff2") ; } body{display:none} @font-face{src:url("x' }),
    font({ src: '/fonts/../../etc/a.woff2' }),
    font({ src: '/fonts/a.css' }),
    font({ src: 'data:font/woff2;base64,AAAA' }),
    font({ family: 'PT"Sans' }),
    font({ family: 'x</style><script>alert(1)</script>' }),
    font({ family: 'a;}b{' }),
    font({ weight: 'heavy' }),
    font({ style: 'slanted' }),
    { ...CONFIG, fonts: 'PT Sans' },
    { ...CONFIG, font: 'x;}body{display:none' },
    { ...CONFIG, font_head: '</style>' },
  ];
  for (const config of bad) {
    const root = await tempRepo(t, { config, pages: { alpha: ALPHA } });
    const err = await codeOf(() => build(root));
    assert.equal(err.code, 'BLOG_BAD_CONFIG', `${JSON.stringify(config.fonts ?? config.font ?? config.font_head)}: ${err.code} ${err.message}`);
  }
});

// ─── Theme colours ───

const sha256 = async (root, rel) => (await import('node:crypto')).createHash('sha256').update(await readFile(path.join(root, rel))).digest('hex');
const styleOf = async (root) => (await read(root, 'public/blog/alpha/index.html')).match(/<style>([\s\S]*?)<\/style>/)[1];

// The hashes moved once since: the head names the Markdown copy, one line after the canonical.
test('without theme the output is byte-identical to the builder before themes existed (pinned hashes; change them only on purpose)', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA } });
  await build(root);
  assert.equal(await sha256(root, 'public/blog/alpha/index.html'), 'f4867d592c91e74c50046fd492c96cfbf646eac646807d7af4fc6441d87c4eaf');
  assert.equal(await sha256(root, 'public/blog/index.html'), 'c3f38e2b40f00eb22c37c69e726a0a527daa11a589af7bfd8a2696daa4eca417');
});

test('theme: hex colours feed the light tokens and the dark block; a light key alone keeps the default dark value; missing keys keep the defaults', async (t) => {
  const root = await tempRepo(t, {
    config: { ...CONFIG, theme: { bg: '#ffffff', fg: '#000', muted: '#6b5f57', accent: '#000000', accent_dark: '#F0C' }, font: '"PT Sans", system-ui, sans-serif' },
    pages: { alpha: ALPHA },
  });
  await build(root);
  const css = await styleOf(root);
  assert.match(css, /\n:root\{--bg:#ffffff;--fg:#000;--muted:#6b5f57;--accent:#000000;--font:"PT Sans", system-ui, sans-serif\}\n@media \(prefers-color-scheme: dark\)\{:root\{--bg:#141416;--fg:#ececf0;--muted:#a1a1aa;--accent:#F0C\}\}\n$/);
  assert.equal((await build(root)).written.length, 0, 'the same theme gives the same bytes');

  const darkOnly = await tempRepo(t, { config: { ...CONFIG, theme: { bg_dark: '#000000' } }, pages: { alpha: ALPHA } });
  await build(darkOnly);
  const darkCss = await styleOf(darkOnly);
  assert.match(darkCss, /\n@media \(prefers-color-scheme: dark\)\{:root\{--bg:#000000\}\}\n$/);
  assert.doesNotMatch(darkCss.split('\n').slice(-3).join('\n'), /^:root\{--bg/m, 'no light override when only a dark key is set');
});

test('theme: anything but #rgb or #rrggbb, an unknown key or a non-object is refused as BLOG_BAD_CONFIG', async (t) => {
  const bad = [
    { bg: 'red;}</style><script>alert(1)</script>' },
    { fg: 'url(https://evil.example/x)' },
    { accent: 'expression(alert(1))' },
    { muted: 'red' },
    { bg: '#ffffff80' },
    { bg: '#ffff' },
    { bg: 'ffffff' },
    { bg: '#ggg' },
    { bg: ' #ffffff' },
    { bg: '#ffffff\n' },
    { accent_dark: 'var(--fg)' },
    { bg: 0xffffff },
    { background: '#ffffff' },
    { dark: { bg: '#000000' } },
  ];
  for (const theme of [...bad, '#ffffff', ['#ffffff']]) {
    const root = await tempRepo(t, { config: { ...CONFIG, theme }, pages: { alpha: ALPHA } });
    const err = await codeOf(() => build(root));
    assert.equal(err.code, 'BLOG_BAD_CONFIG', `${JSON.stringify(theme)}: ${err.code} ${err.message}`);
    assert.match(err.message, /theme/);
  }
});

// ─── Review follow-ups: time bound, unindented lists, --root ───

test('a page source above 256 KB is refused before it is parsed', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA, big: page({ title: 'Big', description: 'B.', date: '2026-10-01' }, 'word '.repeat(60_000)) } });
  const started = Date.now();
  const err = await codeOf(() => build(root));
  assert.equal(err.code, 'BLOG_BAD_PAGE', `${err.code}: ${err.message}`);
  assert.match(err.message, /content\/blog\/big\.md/);
  assert.match(err.message, /256 KB/);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test('pathological link and emphasis runs near the 256 KB cap render in bounded time', async () => {
  for (const src of ['[a]('.repeat(60_000), '![a'.repeat(60_000), '[a](<'.repeat(50_000), '[a](/x "'.repeat(30_000), '*a '.repeat(80_000), '__a '.repeat(60_000)]) {
    const started = Date.now();
    await md(src);
    assert.ok(Date.now() - started < 4000, `${JSON.stringify(src.slice(0, 8))}… took ${Date.now() - started} ms`);
  }
});

test('frontmatter: list items written without an indent', async () => {
  const { parseFrontmatter } = await api();
  const doc = '---\ncta:\n- text: A\n  url: /a\n- text: B\n  url: /b\ntitle: T\n---\n';
  assert.deepEqual(parseFrontmatter(doc).data, { cta: [{ text: 'A', url: '/a' }, { text: 'B', url: '/b' }], title: 'T' });
});

test('the CLI builds another checkout with --root, so the skill\'s own copy can build a worktree', async (t) => {
  const root = await tempRepo(t, { pages: { alpha: ALPHA } });
  const ok = await runCli([BUILDER, '--root', root], os.tmpdir());
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /wrote public\/blog\/alpha\/index\.html/);
  assert.equal((await runCli([BUILDER, '--root', root, '--check'], os.tmpdir())).code, 0);
  assert.equal((await runCli([BUILDER, '--root'], os.tmpdir())).code, 2);
  assert.equal((await runCli([BUILDER, '--root', path.join(root, 'nope')], os.tmpdir())).code, 2);
});
