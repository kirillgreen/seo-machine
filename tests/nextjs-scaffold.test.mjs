// The nextjs-app scaffold's templates, read as text: the blog layout links back
// into the site (the audit fails a page with no same-origin link, «нет ссылок на
// другие страницы сайта»), and every placeholder the templates carry is one the
// recipe tells the agent to replace.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAFFOLD = path.join(REPO, 'templates', 'scaffolds', 'nextjs-app');
const RECIPE = path.join(REPO, 'references', 'surfaces', 'nextjs-app.md');

async function files(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await files(p)));
    else out.push(p);
  }
  return out;
}

test('the blog layout links to the home page and to the product\'s next step when the config has one', async () => {
  const layout = await readFile(path.join(SCAFFOLD, 'app', 'blog', 'layout.tsx'), 'utf8');
  assert.match(layout, /<Link href="\/">/, 'no link to the home page');
  assert.match(layout, /__CTA_URL__/, 'no placeholder for the next step link');
  // The guard in front of the link, run as it is written: an empty or unfilled CTA_URL renders no link.
  const guard = /\{(CTA_URL[^{}]*?)\s*&&\s*<a href=\{CTA_URL\}/.exec(layout)?.[1];
  assert.ok(guard, 'no guard in front of the next step link');
  const shown = new Function('CTA_URL', `return Boolean(${guard});`);
  assert.equal(shown(''), false, 'an empty CTA_URL renders a link');
  assert.equal(shown('__CTA_URL__'), false, 'an unfilled __CTA_URL__ renders a link to /blog/__CTA_URL__');
  assert.equal(shown('https://app.example.invalid/start?ref=seo-blog'), true, 'a filled CTA_URL renders no link');
});

test('every placeholder in the nextjs-app templates is one the recipe says how to replace', async () => {
  const recipe = await readFile(RECIPE, 'utf8');
  const block = recipe.slice(recipe.indexOf('Replace the placeholders:'), recipe.indexOf('**Dependencies.**'));
  const found = new Set();
  for (const f of await files(SCAFFOLD)) {
    for (const m of (await readFile(f, 'utf8')).matchAll(/__[A-Z][A-Z_]*__/g)) found.add(m[0]);
  }
  assert.ok(found.size >= 3);
  for (const p of found) assert.ok(block.includes(`\`${p}\``), `nextjs-app.md does not say how to replace ${p}`);
});

test('the recipe keeps the repo\'s pins, restores next-env.d.ts, works around a hard-coded port and stops the preview server', async () => {
  const recipe = await readFile(RECIPE, 'utf8');
  assert.match(recipe, /Never loosen a pin the repo already has/);
  assert.match(recipe, /restore it before `open` with `git -C <worktree> checkout -- next-env\.d\.ts`/);
  assert.match(recipe, /a second `-p` does not override it: run `next start -p <port>` directly/);
  assert.match(recipe, /Stop the preview server you started once the audit is done/);
});
