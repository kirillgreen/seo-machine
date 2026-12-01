// pr open — the App Store campaign a pages.json row records. With config.json
// `conversions`, open writes the page's campaign (ct) into its row once, and a later
// open keeps it, so a page renamed or a prefix changed later does not split its
// installs. Real git on a temp bare origin with a hermetic environment; gh is faked.
// No network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';

import { runPr } from '../scripts/pr.mjs';
import { campaignToken } from '../scripts/lib/campaign.mjs';

const execFileP = promisify(execFile);
const SITE = 'example.invalid';
const ORIGIN = 'https://example.invalid';
const PR_URL = 'https://github.com/acme/web/pull/7';
const NOW = new Date('2026-11-30T09:30:00.000Z');
const CONVERSIONS = { type: 'app_store', app_id: '1234567890', provider_token: '123456789', campaign_prefix: 'seo-' };
const LONG_ID = 'how-to-read-epub-books-on-an-old-kindle-without-wifi';

// Hermetic git: no global or system config, file protocol only. A git hook's GIT_* variables
// (GIT_DIR, GIT_INDEX_FILE) are dropped, or the fixture's git would write the real repo.
const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

const git = (cwd, ...args) => execFileP('git', ['-C', cwd, ...args], { env: GIT_ENV }).then((r) => r.stdout.trim());

async function put(root, rel, content) {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content);
}

async function setup(t, config) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'seo-pr-campaign-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const ws = path.join(home, 'seo-machine', SITE);
  const noHooks = path.join(root, 'no-hooks');
  await mkdir(noHooks);
  await execFileP('git', ['init', '--bare', '-b', 'main', origin], { env: GIT_ENV });
  await execFileP('git', ['init', '-b', 'main', repo], { env: GIT_ENV });
  for (const [k, v] of [['user.name', 'SEO Machine'], ['user.email', 'machine@example.invalid'], ['commit.gpgsign', 'false'], ['core.hooksPath', noHooks]]) await git(repo, 'config', k, v);
  await put(repo, 'content/blog/first-post.md', '---\ntitle: "First post"\n---\n\nHello.\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'initial');
  await git(repo, 'remote', 'add', 'origin', origin);
  await git(repo, 'push', '-q', 'origin', 'main:main');
  await git(repo, 'fetch', '-q', 'origin');
  await mkdir(path.join(ws, 'briefs'), { recursive: true });
  const cfg = { origin: ORIGIN, repo, github_repo: 'acme/web', ...config };
  for (const key of Object.keys(cfg)) if (cfg[key] === undefined) delete cfg[key];
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(path.join(ws, 'inventory.json'), JSON.stringify({ surfaces: [{ dir: 'content/blog', routes: ['/blog/<slug>'] }] }, null, 2));
  const pages = async () => JSON.parse(await readFile(path.join(ws, 'pages.json'), 'utf8')).pages;
  return { home, ws, pages };
}

// Real git, fake gh: no PR yet on the first open, the same PR on the next.
function makeExec() {
  let opened = false;
  const exec = async (cmd, args) => {
    if (cmd === 'git') return execFileP('git', args, { env: GIT_ENV, maxBuffer: 16 * 1024 * 1024 });
    if (cmd === 'gh') {
      const sub = `${args[0]} ${args[1]}`;
      if (sub === 'pr list') return { stdout: opened ? JSON.stringify([{ url: PR_URL, number: 7, isCrossRepository: false }]) : '[]', stderr: '' };
      if (sub === 'pr create') {
        opened = true;
        return { stdout: `${PR_URL}\n`, stderr: '' };
      }
      if (sub === 'pr edit') return { stdout: `${PR_URL}\n`, stderr: '' };
    }
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  return exec;
}

async function openPage(ctx, page, exec = makeExec(), text = 'The page.') {
  const params = { site: SITE, home: ctx.home, env: {}, now: NOW, clock: () => NOW, exec };
  await runPr({ ...params, action: 'start', page });
  await put(path.join(ctx.ws, 'worktrees', page), `content/blog/${page}.md`, `---\ntitle: "A page"\ndescription: "More."\n---\n\n${text}\n`);
  await writeFile(path.join(ctx.ws, 'briefs', `${page}.pr.md`), 'Why this page.\n');
  await runPr({ ...params, action: 'open', page, file: `content/blog/${page}.md`, url: `${ORIGIN}/blog/${page}` });
  return exec;
}

test('with conversions, open records the page\'s campaign in its pages.json row', async (t) => {
  const ctx = await setup(t, { conversions: CONVERSIONS });
  await openPage(ctx, 'second-post');
  const [row] = await ctx.pages();
  assert.equal(row.page_id, 'second-post');
  assert.equal(row.campaign, 'seo-second-post');
});

test('a page id longer than a campaign allows records the short form', async (t) => {
  const ctx = await setup(t, { conversions: CONVERSIONS });
  await openPage(ctx, LONG_ID);
  const [row] = await ctx.pages();
  assert.equal(row.campaign, campaignToken(LONG_ID, 'seo-'));
  assert.ok(row.campaign.length <= 30);
});

test('a campaign already in the row stays when open runs again, even after the prefix changed', async (t) => {
  const ctx = await setup(t, { conversions: CONVERSIONS });
  const exec = await openPage(ctx, 'second-post');
  const file = path.join(ctx.ws, 'config.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), conversions: { ...CONVERSIONS, campaign_prefix: 'blog-' } }, null, 2));
  const params = { site: SITE, home: ctx.home, env: {}, now: NOW, clock: () => NOW, exec };
  await put(path.join(ctx.ws, 'worktrees', 'second-post'), 'content/blog/second-post.md', '---\ntitle: "A page"\ndescription: "More."\n---\n\nThe page, edited.\n');
  await runPr({ ...params, action: 'open', page: 'second-post', file: 'content/blog/second-post.md', url: `${ORIGIN}/blog/second-post` });
  const [row] = await ctx.pages();
  assert.equal(row.campaign, 'seo-second-post');
});

// LOW: App Store Connect matches campaigns in any case; two pages sharing one would fold
// their installs together, so open salts the new page's token until it is free.
test('a campaign another row already uses, in any case, gets a salted token instead', async (t) => {
  const ctx = await setup(t, { conversions: CONVERSIONS });
  const other = { url: `${ORIGIN}/blog/old-post`, page_id: 'old-post', campaign: 'SEO-Second-Post', source: 'machine', surface: true };
  await writeFile(path.join(ctx.ws, 'pages.json'), JSON.stringify({ pages: [other] }, null, 2));
  await openPage(ctx, 'second-post');
  const row = (await ctx.pages()).find((p) => p.page_id === 'second-post');
  assert.equal(row.campaign, campaignToken('second-post', 'seo-', 2));
  assert.notEqual(row.campaign.toLowerCase(), 'seo-second-post');
});

test('without conversions the row has no campaign', async (t) => {
  const ctx = await setup(t, {});
  await openPage(ctx, 'second-post');
  const [row] = await ctx.pages();
  assert.equal('campaign' in row, false);
});

test('a conversions block of the wrong shape stops open with PR_BAD_CONFIG before anything is pushed', async (t) => {
  const ctx = await setup(t, { conversions: { type: 'app_store', app_id: 'id1234567890' } });
  const params = { site: SITE, home: ctx.home, env: {}, now: NOW, clock: () => NOW, exec: makeExec() };
  await runPr({ ...params, action: 'start', page: 'second-post' });
  await put(path.join(ctx.ws, 'worktrees', 'second-post'), 'content/blog/second-post.md', '---\ntitle: "A page"\n---\n\nText.\n');
  await writeFile(path.join(ctx.ws, 'briefs', 'second-post.pr.md'), 'Why.\n');
  await assert.rejects(
    runPr({ ...params, action: 'open', page: 'second-post', file: 'content/blog/second-post.md', url: `${ORIGIN}/blog/second-post` }),
    (err) => err.code === 'PR_BAD_CONFIG' && /conversions\.app_id/.test(err.message),
  );
  assert.equal(await git(path.join(ctx.home, '..', 'origin.git'), 'for-each-ref', '--format=%(refname)', 'refs/heads/seo'), '');
});
