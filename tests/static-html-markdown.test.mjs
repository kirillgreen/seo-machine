// The static-html scaffold's Markdown copies (AC-1 to AC-9): each page and the blog index
// get one beside the HTML, at the address the agent checks look at, made from the same
// source. The last test serves a built sample and runs those checks on it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildBlog, renderMarkdown } from '../templates/scaffolds/static-html/seo/build-blog.mjs';
import { markdownUrlFor } from '../scripts/lib/agents.mjs';
import { agentChecks } from './helpers/agent-checks.mjs';

const ORIGIN = 'https://acme.example';
const CONFIG = {
  origin: ORIGIN, public_dir: 'public', site_name: 'Acme', blog_title: 'Acme guides',
  blog_description: 'Short guides to speaking Portuguese.', default_locale: 'en',
};
const MARK = '<!-- seo-machine build-blog -->';

const COFFEE = `---
title: "How to order coffee in Lisbon"
description: "What to say at the counter, and what each drink costs."
date: 2026-11-05
updated: 2026-11-20
cta:
  - text: Practise in Acme
    url: "https://app.acme.example/signup?ref=seo-order-coffee"
  - text: See prices
    url: /pricing
---

Ask for **uma bica** and you get an espresso. The rest of this page covers milk, sizes and prices, and what to say when the counter is busy and nobody looks at you.

## The words at the counter

- *uma bica*: an espresso
- *um galão*: a tall milky coffee

| Drink | Price |
|:------|------:|
| Bica | 0.80 € |

\`\`\`js
const cup = { size: 'small' }; // {/* kept */}
\`\`\`

Read [our pronunciation guide](/guides/pronunciation).
`;
const TRAM = `---
title: "Tram 28"
description: "Where to get on, and when it is empty."
date: 2026-10-01
---

Get on at Martim Moniz before nine. ${'The tram fills up fast once the shops open, so an early start is worth it. '.repeat(4)}
`;

async function site(t, pages, files = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'seo-md-copies-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const all = {
    'seo/blog.config.json': JSON.stringify(CONFIG),
    ...Object.fromEntries(Object.entries(pages).map(([slug, text]) => [`content/blog/${slug}.md`, text])),
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}
const read = (root, rel) => readFile(path.join(root, rel), 'utf8');
const exists = (root, rel) => read(root, rel).then(() => true, () => false);
const canonicalOf = (html) => /<link rel="canonical" href="([^"]+)">/.exec(html)[1];
const alternates = (html) => [...html.slice(0, html.indexOf('</head>')).matchAll(/<link rel="alternate" type="text\/markdown" href="([^"]+)">/g)].map((m) => m[1]);
const bodyOf = (source) => source.replace(/^---\n[\s\S]*?\n---\n+/, '');

test('AC-1, AC-4: every page and the index have a Markdown file at the address markdownUrlFor computes, and the head names it once', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM });
  await buildBlog({ root });
  for (const [dir, url] of [['blog/order-coffee', '/blog/order-coffee/index.md'], ['blog/tram-28', '/blog/tram-28/index.md'], ['blog', '/blog/index.md']]) {
    const html = await read(root, `public/${dir}/index.html`);
    const address = markdownUrlFor(canonicalOf(html));
    assert.equal(address, `${ORIGIN}${url}`);
    assert.deepEqual(alternates(html), [address], dir);
    assert.equal(html.match(/rel="alternate"/g).length, 1, dir);
    assert.ok(await exists(root, `public${new URL(address).pathname}`), `${address} has no file`);
  }
});

test('AC-2: a page copy holds the title, description, date, page address, the body as written, the buttons and the generator comment, with no frontmatter', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM });
  await buildBlog({ root });
  const copy = await read(root, 'public/blog/order-coffee/index.md');
  assert.equal(copy, [
    '# How to order coffee in Lisbon',
    'What to say at the counter, and what each drink costs.',
    `2026-11-20 · ${ORIGIN}/blog/order-coffee/`,
    bodyOf(COFFEE).trim(),
    '[Practise in Acme](https://app.acme.example/signup?ref=seo-order-coffee)',
    '[See prices](/pricing)',
    `${MARK}\n`,
  ].join('\n\n'));

  // The copy and the page say the same: one source, one renderer.
  const main = /<p class="meta">.*?<\/p>\n([\s\S]*?)\n<aside class="cta">/.exec(await read(root, 'public/blog/order-coffee/index.html'))[1];
  assert.ok(renderMarkdown(copy).includes(main), 'the copy renders to another body than the page');

  // No update and no button: the first date, and nothing between the body and the comment.
  const tram = await read(root, 'public/blog/tram-28/index.md');
  assert.ok(tram.startsWith(`# Tram 28\n\nWhere to get on, and when it is empty.\n\n2026-10-01 · ${ORIGIN}/blog/tram-28/\n\nGet on at`), tram);
  assert.ok(tram.endsWith(`worth it.\n\n${MARK}\n`), tram.slice(-120));
});

test('AC-3: the index copy lists the pages of the HTML index in its order, by page address', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM, hidden: TRAM.replace('date:', 'noindex: true\ndate:'), draft: TRAM.replace('date:', 'draft: true\ndate:') });
  await buildBlog({ root });
  assert.equal(await read(root, 'public/blog/index.md'), [
    '# Acme guides',
    'Short guides to speaking Portuguese.',
    `- [How to order coffee in Lisbon](${ORIGIN}/blog/order-coffee/) (2026-11-20): What to say at the counter, and what each drink costs.\n` +
      `- [Tram 28](${ORIGIN}/blog/tram-28/) (2026-10-01): Where to get on, and when it is empty.`,
    `${MARK}\n`,
  ].join('\n\n'));
});

test('AC-5: the sitemap names no Markdown address', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM });
  await buildBlog({ root });
  const sitemap = await read(root, 'public/blog/sitemap.xml');
  assert.equal(sitemap.match(/<loc>/g).length, 3);
  assert.doesNotMatch(sitemap, /\.md/);
});

test('AC-6: a noindex page has no copy and names none, and a copy from before goes while the page stays; a draft has neither file', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM });
  await buildBlog({ root });
  await writeFile(path.join(root, 'content/blog/tram-28.md'), TRAM.replace('date:', 'noindex: true\ndate:'));
  assert.ok((await buildBlog({ root, check: true })).stale.includes('public/blog/tram-28/index.md'), '--check does not name the copy that has to go');
  const result = await buildBlog({ root });
  assert.deepEqual(result.removed, ['public/blog/tram-28/index.md']);
  assert.deepEqual(await readdir(path.join(root, 'public/blog/tram-28')), ['index.html']);
  assert.deepEqual(alternates(await read(root, 'public/blog/tram-28/index.html')), []);

  await writeFile(path.join(root, 'content/blog/tram-28.md'), TRAM.replace('date:', 'draft: true\ndate:'));
  await buildBlog({ root });
  assert.deepEqual((await readdir(path.join(root, 'public/blog'))).sort(), ['index.html', 'index.md', 'order-coffee', 'sitemap.xml']);
});

test('AC-7: a page whose source is gone loses both files; an index.md the build did not write is kept, and so is its folder', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM, 'old-page': TRAM }, { 'public/blog/hand-made/index.md': '# Mine\n' });
  await buildBlog({ root });
  await rm(path.join(root, 'content/blog/tram-28.md'));
  await rm(path.join(root, 'content/blog/old-page.md'));
  // The owner replaced the generated copy of old-page with a text of their own.
  await writeFile(path.join(root, 'public/blog/old-page/index.md'), '# Also mine\n');
  const result = await buildBlog({ root });
  assert.deepEqual(result.removed, ['public/blog/old-page/index.html', 'public/blog/tram-28/index.html', 'public/blog/tram-28/index.md']);
  assert.equal(await read(root, 'public/blog/hand-made/index.md'), '# Mine\n');
  assert.equal(await read(root, 'public/blog/old-page/index.md'), '# Also mine\n');
  assert.deepEqual((await readdir(path.join(root, 'public/blog'))).sort(), ['hand-made', 'index.html', 'index.md', 'old-page', 'order-coffee', 'sitemap.xml']);
});

test('AC-7: a Markdown file of the owner\'s at a copy\'s address stops the build before anything is written', async (t) => {
  for (const theirs of ['public/blog/index.md', 'public/blog/tram-28/index.md']) {
    // The second text quotes the comment: only the last line says who wrote a file.
    for (const text of ['# Mine\n', `# Mine\n\nThe build ends a copy with ${MARK}\n\nand so on.\n`]) {
      const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM }, { [theirs]: text });
      for (const check of [true, false]) {
        await assert.rejects(buildBlog({ root, check }), (err) => err.code === 'BLOG_NOT_OURS' && err.message.includes(theirs), `${theirs}, check ${check}`);
      }
      assert.equal(await read(root, theirs), text);
      assert.equal(await exists(root, 'public/blog/order-coffee/index.html'), false);
    }
  }
});

test('AC-7: a text of the owner\'s that only quotes the comment is not a stale copy', async (t) => {
  const quote = `# Mine\n\n${MARK}\n\nThat line ends a copy.\n`;
  const root = await site(t, { 'order-coffee': COFFEE }, { 'public/blog/hand-made/index.md': quote });
  assert.deepEqual((await buildBlog({ root })).removed, []);
  assert.equal(await read(root, 'public/blog/hand-made/index.md'), quote);
});

test('EC-1: Markdown characters in a title, a description or a button stay text in both copies', async (t) => {
  const title = 'Use *_x_* [now] `go` <b> \\ done';
  const tricky = `---\ntitle: '${title}'\ndescription: 'A [b](c) *d*'\ndate: 2026-10-01\ncta:\n  text: 'Go [now]'\n  url: /go\n---\n\nThe answer.\n`;
  const root = await site(t, { tricky });
  await buildBlog({ root });
  const copy = await read(root, 'public/blog/tricky/index.md');
  assert.equal(copy.split('\n')[0], '# Use \\*\\_x\\_\\* \\[now\\] \\`go\\` \\<b> \\\\ done');
  assert.equal(copy.split('\n')[2], 'A \\[b\\](c) \\*d\\*');
  assert.ok(copy.includes('\n[Go \\[now\\]](/go)\n'), copy);
  assert.ok((await read(root, 'public/blog/index.md')).includes(`\n- [Use \\*\\_x\\_\\* \\[now\\] \\\`go\\\` \\<b> \\\\ done](${ORIGIN}/blog/tricky/) (2026-10-01): A \\[b\\](c) \\*d\\*\n`));
});

test('a second build writes nothing: the copies depend on the source alone', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE });
  const first = await buildBlog({ root });
  assert.deepEqual(first.written, ['public/blog/index.html', 'public/blog/index.md', 'public/blog/order-coffee/index.html', 'public/blog/order-coffee/index.md', 'public/blog/sitemap.xml']);
  assert.deepEqual((await buildBlog({ root, check: true })).stale, []);
  assert.deepEqual((await buildBlog({ root })).written, []);
});

test('AC-9: a built sample on a plain file host passes the checks for the Markdown address and the link in the head; negotiation and the Link header stay open', async (t) => {
  const root = await site(t, { 'order-coffee': COFFEE, 'tram-28': TRAM });
  await buildBlog({ root });
  const TYPES = { '.html': 'text/html; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };
  const respond = async (url) => {
    const rel = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
    const body = await readFile(path.join(root, 'public', rel)).catch(() => null);
    return body === null
      ? new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
      : new Response(body, { headers: { 'content-type': TYPES[path.extname(rel)] ?? 'application/octet-stream' } });
  };
  const pages = await agentChecks({ origin: ORIGIN, paths: ['/blog/order-coffee/', '/blog/tram-28/', '/blog/'], respond });
  for (const checks of pages) {
    assert.equal(checks.markdownUrl.status, 'pass', JSON.stringify(checks.markdownUrl));
    assert.equal(checks.linkTag.status, 'pass', JSON.stringify(checks.linkTag));
    assert.equal(checks.negotiation.status, 'fail', 'a file host cannot answer Accept: text/markdown');
    assert.equal(checks.linkHeader.status, 'fail', 'a file host sends no Link header of its own');
  }
});
