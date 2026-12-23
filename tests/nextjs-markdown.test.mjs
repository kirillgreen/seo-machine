// The nextjs-app scaffold's Markdown copies (AC-10 to AC-15): the two route handlers, the
// proxy and the plain functions they share, run as they are written. The templates are
// TypeScript, so they are stripped of their types and imported with two stand-ins: one for
// next/server and one for _lib/posts.ts, which needs the app's own MDX loader. That the
// real Next.js serves them the same way is checked by hand on a sample app.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { markdownUrlFor } from '../scripts/lib/agents.mjs';
import { middlewareReach } from '../scripts/lib/middleware.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAFFOLD = path.join(REPO, 'templates', 'scaffolds', 'nextjs-app');
const RECIPE = path.join(REPO, 'references', 'surfaces', 'nextjs-app.md');
const template = (rel) => readFile(path.join(SCAFFOLD, rel), 'utf8');

const ORIGIN = 'https://acme.example';
const ALTERNATE = (address) => `<${address}>; rel="alternate"; type="text/markdown"`;

const NEXT_SERVER = `
export const NextResponse = {
  rewrite: (url, init = {}) => ({ kind: 'rewrite', url: String(url), headers: init.headers ?? {} }),
  next: (init = {}) => ({ kind: 'next', headers: init.headers ?? {} }),
};
`;
const SOURCE = '---\ntitle: "What is EPUB?"\ndescription: "A book format."\ndate: 2026-10-01\nupdated: 2026-11-02\n---\n\nEPUB is a book format.\n';
const POSTS = `
export const SITE_URL = '${ORIGIN}';
export const BLOG_PATH = '/blog';
export const BLOG_TITLE = 'Reading guides';
export const BLOG_DESCRIPTION = 'Short guides to EPUB files.';
const posts = {
  'what-is-epub': { title: 'What is EPUB?', description: 'A book format.', date: '2026-10-01', updated: '2026-11-02' },
  'open-epub': { title: 'Open an EPUB', description: 'Three ways.', date: '2026-09-01' },
};
export const getSlugs = () => Object.keys(posts).sort();
export const getPost = async (slug) => (Object.hasOwn(posts, slug) ? { default: () => null, frontmatter: posts[slug] } : null);
export const getPosts = async () => Object.entries(posts).map(([slug, p]) => ({ slug, ...p }));
export const postUrl = (slug) => SITE_URL + BLOG_PATH + '/' + slug;
export const getSource = (slug) => {
  if (!Object.hasOwn(posts, slug)) throw new Error('no such file');
  return ${JSON.stringify(SOURCE)};
};
`;

// Node 20 cannot read TypeScript; the CI matrix runs these on 22 and 24.
const strip = nodeModule.stripTypeScriptTypes;
const onNode22 = { skip: strip ? false : 'reading the TypeScript templates needs Node 22.13' };

const FILES = {
  'markdown.mjs': 'app/blog/_lib/markdown.ts',
  'index-route.mjs': 'app/blog/index.md/route.ts',
  'post-route.mjs': 'app/blog/[slug]/index.md/route.ts',
  'proxy.mjs': 'proxy.ts',
};
async function load(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'seo-next-md-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'server.mjs'), NEXT_SERVER);
  await writeFile(path.join(dir, 'posts.mjs'), POSTS);
  for (const [name, rel] of Object.entries(FILES)) {
    const code = strip(await template(rel))
      .replace(/from "next\/server"/, 'from "./server.mjs"')
      .replace(/from "[./a-z]*_lib\/(posts|markdown)"/g, 'from "./$1.mjs"');
    await writeFile(path.join(dir, name), code);
  }
  const from = (name) => import(pathToFileURL(path.join(dir, name)).href);
  return { markdown: await from('markdown.mjs'), index: await from('index-route.mjs'), post: await from('post-route.mjs'), proxy: await from('proxy.mjs') };
}

test('AC-10, ERR-1: Markdown is preferred only when it is named and HTML does not rank above it', onNode22, async (t) => {
  const { prefersMarkdown } = (await load(t)).markdown;
  const table = [
    // The three requests the agent checks make, and the default of the audit's own fetcher.
    ['text/markdown', true],
    ['text/html, text/markdown;q=0.5', false],
    ['image/png', false],
    ['text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', false],
    // Nobody who does not name it gets it: browsers, search crawlers, curl, no header.
    ['*/*', false],
    ['text/*', false],
    ['', false],
    [null, false],
    // Agents that list both, in either order and with or without weights.
    ['text/markdown, text/html;q=0.9, */*;q=0.1', true],
    ['text/html;q=0.8, text/markdown', true],
    ['text/markdown, text/html', true],
    ['text/markdown;q=0.9, text/html', false],
    ['TEXT/Markdown ; Q=0.9 , Text/HTML;q=0.8', true],
    // HTML's rank comes from the most specific range that covers it.
    ['text/markdown;q=0.5, */*;q=0.9', false],
    ['text/markdown;q=0.5, text/*;q=0.4, */*;q=0.9', true],
    ['text/markdown;q=0.5, text/html;q=0.1, text/*;q=0.9', true],
    ['text/markdown;charset=utf-8;q=0.7, text/html;level=1;q=0.6', true],
    // A refusal, and weights that are no weights.
    ['text/markdown;q=0', false],
    ['text/markdown;q=0, */*;q=0', false],
    ['text/markdown;q=abc', false],
    ['text/markdown;q=2', false],
    ['text/markdown;q=-1', false],
  ];
  for (const [accept, expected] of table) assert.equal(prefersMarkdown(accept), expected, JSON.stringify(accept));
});

test('AC-11, EC-1, EC-2: a page copy drops the frontmatter and the MDX comments, never one inside code, and keeps the rest as written', onNode22, async (t) => {
  const { pageMarkdown } = (await load(t)).markdown;
  const body = [
    'The direct answer. {/* check this price */}',
    '',
    '{/* TODO',
    '',
    'ask Ana */}',
    '## Curly \\{braces\\} and &lt;tags&gt;',
    '',
    'Write `{/* a comment */}` or ``{/* `two` */}`` like that.',
    '',
    '```jsx',
    '{/* stays */}',
    '```',
    '',
    '- ~~~',
    '  {/* stays too */}',
    '  ~~~',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
  ].join('\n');
  const copy = pageMarkdown({
    title: 'A *star* [x]', description: 'One `line`.', date: '2026-11-02', url: `${ORIGIN}/blog/x`,
    source: `---\ntitle: "A *star* [x]"\nnote: "--- not the end"\n---\n\n${body}\n`,
  });
  assert.equal(copy, [
    '# A \\*star\\* \\[x\\]',
    'One \\`line\\`.',
    `2026-11-02 · ${ORIGIN}/blog/x`,
    body.replace(' {/* check this price */}', ' ').replace('{/* TODO\n\nask Ana */}\n', '\n').trim(),
  ].join('\n\n') + '\n');
  assert.equal(copy.match(/\{\/\*/g).length, 4);
  assert.doesNotMatch(copy, /check this price|ask Ana|not the end/);

  // Windows line ends and a body that starts right after the frontmatter.
  assert.equal(
    pageMarkdown({ title: 'T', description: 'D', date: '2026-01-01', url: 'u', source: '---\r\ntitle: T\r\n---\r\nOne.\r\n\r\nTwo.\r\n' }),
    '# T\n\nD\n\n2026-01-01 · u\n\nOne.\n\nTwo.\n',
  );
});

test('AC-11: an odd backtick, brace or escape neither lets an author\'s comment out nor takes the text around it', onNode22, async (t) => {
  const { pageMarkdown } = (await load(t)).markdown;
  const body = (source) => pageMarkdown({ title: 'T', description: 'D', date: '2026-01-01', url: 'u', source }).split('· u\n\n')[1];
  const table = [
    // An escaped backtick opens no code, and code never runs past a blank line.
    ['Press the \\` key.\n\n{/* SECRET */}\n\nUse `x`.', 'Press the \\` key.\n\n\n\nUse `x`.\n'],
    ['A stray ` here.\n\n{/* SECRET */}\n\nSome `code`.', 'A stray ` here.\n\n\n\nSome `code`.\n'],
    // Three backticks with more on the same line are inline code, not a fence.
    ['```npm i``` installs it.\n\n{/* SECRET */}\n\nEnd.', '```npm i``` installs it.\n\n\n\nEnd.\n'],
    // Space inside the braces is still a comment, and so are two in one pair.
    ['A { /* SECRET */ } B', 'A  B\n'],
    ['A {/* SECRET */ /* SECRET */} B', 'A  B\n'],
    // A comment inside an object is code: it ends at its own `*/`, never at a later one.
    ['<div style={{ /* brand */ color: "red" }}>\n\nThis matters.\n\n{/* SECRET */}\n\n</div>', '<div style={{ /* brand */ color: "red" }}>\n\nThis matters.\n\n\n\n</div>\n'],
    // Code ends with its list item, and a heading ends it too.
    ['- a stray ` here\n- {/* SECRET */} and `x`', '- a stray ` here\n-  and `x`\n'],
    ['1. a stray ` here\n2. {/* SECRET */} and `x`', '1. a stray ` here\n2.  and `x`\n'],
    ['A stray ` here.\n## {/* SECRET */} The `x` part', 'A stray ` here.\n##  The `x` part\n'],
    // An escaped brace opens no comment, so the text up to the next one stays.
    ['Open one with \\{/* in the source.\n\nThis matters.\n\n{/* SECRET */}\n\nEnd.', 'Open one with \\{/* in the source.\n\nThis matters.\n\n\n\nEnd.\n'],
    // Code over two lines of one paragraph, and a fence with a language, keep theirs.
    ['Write `{/* a\nnote */}` so.', 'Write `{/* a\nnote */}` so.\n'],
    ['~~~js title="a `b`"\n{/* kept */}\n~~~', '~~~js title="a `b`"\n{/* kept */}\n~~~\n'],
    // Windows Notepad puts a mark before the frontmatter.
    ['\uFEFF---\ntitle: T\nnotes: SECRET\n---\n\nEnd.', 'End.\n'],
  ];
  for (const [source, expected] of table) assert.equal(body(source), expected, JSON.stringify(source));
});

test('every template imports files the scaffold has, by the names they export', async () => {
  const files = ['proxy.ts', 'app/blog/page.tsx', 'app/blog/[slug]/page.tsx', 'app/blog/sitemap.ts', 'app/blog/index.md/route.ts', 'app/blog/[slug]/index.md/route.ts'];
  for (const rel of files) {
    const imports = [...(await template(rel)).matchAll(/import \{([^}]+)\} from "(\.[^"]+)";/g)];
    assert.ok(imports.length, `${rel} imports nothing of the scaffold's`);
    for (const [, names, from] of imports) {
      const target = path.posix.join(path.posix.dirname(rel), `${from}.ts`);
      const code = await template(target).catch(() => assert.fail(`${rel} imports ${from}, and there is no ${target}`));
      for (const name of names.split(',').map((n) => n.replace(/\btype\b/, '').trim()).filter(Boolean)) {
        assert.match(code, new RegExp(`^export (?:async )?(?:const|function|type) ${name}\\b`, 'm'), `${rel}: ${target} exports no ${name}`);
      }
    }
  }
});

test('every pattern in the templates stands on its own: TypeScript fails the owner\'s build over a \\2 with no second group, and plain JavaScript does not', async () => {
  const literal = /(?:^|[(,=[\s])\/((?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])+)\/([a-z]*)(?=[\s,;.)\]])/gm;
  let found = 0;
  for (const rel of ['proxy.ts', 'app/blog/_lib/markdown.ts', 'app/blog/_lib/posts.ts', 'app/blog/index.md/route.ts', 'app/blog/[slug]/index.md/route.ts']) {
    const code = (await template(rel)).replace(/^\s*\/\/.*$/gm, '');
    for (const [, source, flags] of code.matchAll(literal)) {
      found += 1;
      // The `u` flag makes JavaScript refuse a reference to a group the pattern does not have.
      assert.doesNotThrow(() => new RegExp(source, `${flags}u`), `${rel}: /${source}/`);
    }
  }
  assert.ok(found >= 5, `${found} patterns found, so this proves nothing`);
});

test('AC-11: the index copy lists the posts by page address, with date and description', onNode22, async (t) => {
  const res = await (await load(t)).index.GET();
  assert.equal(await res.text(), [
    '# Reading guides',
    'Short guides to EPUB files.',
    `- [What is EPUB?](${ORIGIN}/blog/what-is-epub) (2026-11-02): A book format.\n- [Open an EPUB](${ORIGIN}/blog/open-epub) (2026-09-01): Three ways.`,
  ].join('\n\n') + '\n');
  assert.equal(res.headers.get('link'), `<${ORIGIN}/blog>; rel="canonical"`);
});

test('AC-12: a Markdown answer names its type and the page as canonical, varies by Accept and is kept out of shared caches; an unknown slug is a 404 with the same rules', onNode22, async (t) => {
  const { post, index } = await load(t);
  const get = (slug) => post.GET(new Request(`${ORIGIN}/blog/${slug}.md`), { params: Promise.resolve({ slug }) });
  const res = await get('what-is-epub');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), `# What is EPUB?\n\nA book format.\n\n2026-11-02 · ${ORIGIN}/blog/what-is-epub\n\nEPUB is a book format.\n`);
  assert.equal(res.headers.get('link'), `<${ORIGIN}/blog/what-is-epub>; rel="canonical"`);
  for (const answer of [res, await index.GET()]) {
    assert.equal(answer.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(answer.headers.get('vary'), 'Accept');
    assert.equal(answer.headers.get('cache-control'), 'private, no-cache');
  }

  const none = await get('nope');
  assert.equal(none.status, 404);
  assert.doesNotMatch(none.headers.get('content-type'), /markdown/);
  assert.equal(none.headers.get('link'), null);
  assert.equal(none.headers.get('vary'), 'Accept');
  assert.equal(none.headers.get('cache-control'), 'private, no-cache');

  assert.deepEqual(post.generateStaticParams(), [{ slug: 'open-epub' }, { slug: 'what-is-epub' }], 'the copies are made at build, as the pages are');
});

test('AC-13: both pages name their copy in the head through the metadata, and the sitemap names none', async () => {
  assert.equal(markdownUrlFor(`${ORIGIN}/blog/x`), `${ORIGIN}/blog/x.md`);
  assert.match(await template('app/blog/page.tsx'), /const url = `\$\{SITE_URL\}\$\{BLOG_PATH\}`;[\s\S]*alternates: \{ canonical: url, types: \{ "text\/markdown": `\$\{url\}\.md` \} \}/);
  assert.match(await template('app/blog/[slug]/page.tsx'), /const url = postUrl\(slug\);[\s\S]*alternates: \{ canonical: url, types: \{ "text\/markdown": `\$\{url\}\.md` \} \}/);
  assert.doesNotMatch(await template('app/blog/sitemap.ts'), /\.md\b|arkdown/);
});

test('AC-14: the proxy serves the copy to a client that prefers it and names it in the Link header to everyone else', onNode22, async (t) => {
  const { default: proxy } = (await load(t)).proxy;
  const ask = (pathname, accept, basePath = '') => proxy({
    url: `${ORIGIN}${basePath}${pathname}?utm=1`,
    nextUrl: { basePath, pathname },
    headers: new Headers(accept === undefined ? {} : { accept }),
  });
  for (const [asked, page] of [['/blog', '/blog'], ['/blog/x', '/blog/x'], ['/blog/x/', '/blog/x'], ['/blog/', '/blog']]) {
    const md = ask(asked, 'text/markdown');
    assert.equal(md.kind, 'rewrite', asked);
    assert.equal(new URL(md.url).pathname, `${page}/index.md`);
    assert.equal(new URL(md.url).origin, ORIGIN);
    for (const accept of ['text/html, text/markdown;q=0.5', 'image/png', '*/*', undefined]) {
      const html = ask(asked, accept);
      assert.equal(html.kind, 'next', `${asked} ${accept}`);
      assert.deepEqual(Object.entries(html.headers), [['Link', ALTERNATE(`${page}.md`)]]);
    }
  }
  assert.equal(new URL(ask('/blog/x', 'text/markdown', '/docs').url).pathname, '/docs/blog/x/index.md');
  assert.equal(ask('/blog/x', '*/*', '/docs').headers.Link, ALTERNATE('/docs/blog/x.md'));
});

test('AC-14: the proxy runs on the blog index and the pages alone', async () => {
  const text = await template('proxy.ts');
  const reach = (p) => middlewareReach(text, p).status;
  for (const p of ['/blog', '/blog/what-is-epub']) assert.equal(reach(p), 'catches', p);
  for (const p of ['/', '/pricing', '/blogs', '/blog.md', '/blog/x.md', '/blog/x/index.md', '/blog/index.md', '/blog/sitemap.xml', '/_next/static/a.js', '/en/blog/x']) {
    assert.equal(reach(p), 'misses', p);
  }
});

test('AC-15: the recipe gives the two rewrites, and each leads to a route folder the scaffold holds', async () => {
  const recipe = await readFile(RECIPE, 'utf8');
  const rewrites = [...recipe.matchAll(/\{ source: "([^"]+)", destination: "([^"]+)" \}/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rewrites, [['/blog.md', '/blog/index.md'], ['/blog/:slug.md', '/blog/:slug/index.md']]);
  for (const [, to] of rewrites) await template(`app${to.replace(':slug', '[slug]')}/route.ts`);
});

test('the recipe says when the proxy goes in, what stays open without it, and that no config of the owner is replaced', async () => {
  const recipe = await readFile(RECIPE, 'utf8');
  assert.match(recipe, /`proxy\.ts`[^\n]*only when the app has no `proxy\.\*` and no `middleware\.\*`/);
  assert.match(recipe, /checks 6 and 8/);
  assert.match(recipe, /`middleware\.ts` on Next\.js 15/);
});
