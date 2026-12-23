// pr — acceptance tests for scripts/pr.mjs, the only writer from an unattended
// session to the product repo: `start` makes the page's worktree, `open` checks
// the change set and pushes `seo/<id>` and opens (or reuses) the pull request,
// `remove` drops the worktree.
//
// Boundaries: every test builds a fresh temp dir with a bare `origin.git`, a
// product checkout cloned from it (one commit on the default branch: a surface
// folder `content/blog/` with one page, `package.json`, `docs/notes.md`) and a
// workspace at `<home>/seo-machine/example.com`. `git` is REAL; the injected
// `exec` hands it to execFile with a hermetic environment (no global or system
// git config, file protocol only, so no hooks, signing or network). Only `gh`
// is faked: the fake records argv and returns a canned `pr list` JSON or a
// `pr create` URL, or fails on request.
//
// The module is imported lazily so that each test fails on its own while
// scripts/pr.mjs does not exist yet.
//
// Readings of the spec pinned here (the implementation must follow them):
// - `remove` that removes a worktree returns `{ removed: true }`.
// - `--url` must have exactly `config.origin` as its URL origin: scheme, host
//   AND port (`https://example.com:8443/…` is refused), compared with
//   `new URL(url).origin`; userinfo tricks (`https://example.com@evil…`) fail.
// - an absolute `--file` is refused only as "outside the worktree"; these tests
//   use an absolute path to a file outside it, and say nothing about an
//   absolute path that points inside the worktree.
// - PR_PATH_REFUSED for a symlink: the error message names the path and
//   contains the word `symlink`.
// - PR_PUSH_FAILED carries git's first stderr line. For a rejected push git
//   prints `To <origin>` first, then ` ! [rejected] …`; either line is accepted.
// - `open` reads origin's URL from the repo's config (`remote get-url origin`
//   or `config remote.origin.url`), not the expanded `--push` URL.
// - the CLI usage text starts with `usage: node scripts/pr.mjs`, as in
//   scripts/validate-page.mjs, and the CLI finds the workspace through HOME.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, rename, symlink, realpath, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'pr.mjs');

let modPromise;
const api = () => (modPromise ??= import('../scripts/pr.mjs'));

const execFileP = promisify(execFile);

const SITE = 'example.com';
const ORIGIN = 'https://example.com';
const GH_REPO = 'acme/web';
const PR_URL = 'https://github.com/acme/web/pull/7';
const NOW = new Date('2026-10-13T09:30:00.000Z');
// The clock after a push: pushed_at is when the push succeeded, not when the command started.
const PUSHED = new Date('2026-10-13T09:30:05.000Z');

const PAGE = 'second-post';
const PAGE_FILE = 'content/blog/second-post.md';
const PAGE_URL = `${ORIGIN}/blog/second-post`;
const PAGE_DOC = '---\ntitle: "Second post"\ndescription: "More."\n---\n\nThe second post.\n';

// Hermetic git: no global/system config (no hooks, no signing, no default
// branch surprises), file protocol only, never a prompt.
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
delete GIT_ENV.GIT_DIR;
delete GIT_ENV.GIT_WORK_TREE;
delete GIT_ENV.GIT_INDEX_FILE;

async function g(cwd, ...args) {
  const { stdout } = await execFileP('git', ['-C', cwd, ...args], { env: GIT_ENV, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

async function tempDir(t, prefix) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function put(root, rel, content) {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

const BASE_FILES = {
  'content/blog/first-post.md': '---\ntitle: "First post"\n---\n\nHello.\n',
  'package.json': '{ "name": "web", "version": "1.0.0" }\n',
  'docs/notes.md': 'Notes kept outside any surface, long enough to be recognised as a rename.\n',
  'README.md': '# web\n',
};

// The surfaces the allowlist covers have routes: a surface record without any
// is a folder detect found but could not route, and `open` ignores it.
const BLOG_SURFACE = { dir: 'content/blog', routes: ['/blog/<slug>'] };
const GUIDES_SURFACE = { dir: 'content/guides', routes: ['/guides/<slug>'] };

// ─── Fixture ───

async function setup(t, { defaultBranch = 'main', config = {}, surfaces = [BLOG_SURFACE], cloneArgs = [], seedFiles } = {}) {
  const root = await tempDir(t, 'seo-pr-');
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const ws = path.join(home, 'seo-machine', SITE);
  const noHooks = path.join(root, 'no-hooks');
  await mkdir(noHooks);

  await execFileP('git', ['init', '--bare', '-b', defaultBranch, origin], { env: GIT_ENV });
  await execFileP('git', ['init', '-b', defaultBranch, seed], { env: GIT_ENV });
  for (const [k, v] of [
    ['user.name', 'Someone Else'],
    ['user.email', 'someone@example.com'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', noHooks],
  ]) {
    await g(seed, 'config', k, v);
  }
  for (const [rel, content] of Object.entries(BASE_FILES)) await put(seed, rel, content);
  if (seedFiles) await seedFiles(seed);
  await g(seed, 'add', '-A');
  await g(seed, 'commit', '-m', 'initial');
  await g(seed, 'remote', 'add', 'origin', origin);
  await g(seed, 'push', 'origin', `refs/heads/${defaultBranch}:refs/heads/${defaultBranch}`);

  await execFileP('git', ['clone', ...cloneArgs, origin, repo], { env: GIT_ENV });
  for (const [k, v] of [
    ['user.name', 'SEO Machine'],
    ['user.email', 'machine@example.com'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', noHooks],
  ]) {
    await g(repo, 'config', k, v);
  }

  await mkdir(path.join(ws, 'briefs'), { recursive: true });
  const cfg = { origin: ORIGIN, repo, github_repo: GH_REPO, ...config };
  if (defaultBranch !== 'main' && !('default_branch' in config)) cfg.default_branch = defaultBranch;
  for (const key of Object.keys(cfg)) if (cfg[key] === null) delete cfg[key];
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(path.join(ws, 'inventory.json'), JSON.stringify({ surfaces }, null, 2));

  const ctx = {
    root, origin, seed, repo, home, ws, defaultBranch, noHooks,
    wt: (id) => path.join(ws, 'worktrees', id),
    bodyPath: (id) => path.join(ws, 'briefs', `${id}.pr.md`),
    async body(id, text = `Why this page.\n`) {
      await writeFile(ctx.bodyPath(id), text);
    },
    async refs() {
      const out = await g(origin, 'for-each-ref', '--format=%(refname) %(objectname)');
      return Object.fromEntries(out.split('\n').filter(Boolean).map((l) => l.split(' ')));
    },
    async pages() {
      try {
        return JSON.parse(await readFile(path.join(ws, 'pages.json'), 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
    },
    head: (dir, rev = 'HEAD') => g(dir, 'rev-parse', rev),
    async setConfig(patch) {
      const file = path.join(ws, 'config.json');
      const next = { ...JSON.parse(await readFile(file, 'utf8')), ...patch };
      for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
      await writeFile(file, JSON.stringify(next, null, 2));
    },
    async writePages(pages) {
      const text = JSON.stringify({ pages }, null, 2) + '\n';
      await writeFile(path.join(ws, 'pages.json'), text);
      return text;
    },
  };
  return ctx;
}

// Someone else pushes `files` to `branch` on origin (starting from the
// branch's remote tip, or from the default branch when it has none).
async function pushAsSomeoneElse(ctx, branch, files, message = 'someone else') {
  await g(ctx.seed, 'fetch', 'origin');
  const remote = (await ctx.refs())[`refs/heads/${branch}`] ? `origin/${branch}` : `origin/${ctx.defaultBranch}`;
  await g(ctx.seed, 'checkout', '-q', '-B', branch, remote);
  for (const [rel, content] of Object.entries(files)) await put(ctx.seed, rel, content);
  await g(ctx.seed, 'add', '-A');
  await g(ctx.seed, 'commit', '-q', '-m', message);
  await g(ctx.seed, 'push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`);
  return ctx.head(ctx.seed);
}

// ─── Fake exec: real git, fake gh ───

// `gh`: { list: JSON text for `pr list`, createUrl (what `pr create` prints),
// fail: 'pr list' | 'pr create' | 'pr merge' | 'enoent', failStderr, view: what `pr view`
// prints, afterMerge: what it prints once `pr merge` ran }; `pr edit` prints the
// PR URL. `alias`: { from, to } — origin's URL is a github.com form;
// push/fetch/ls-remote calls get `url.<to>.insteadOf=<from>` through the
// environment, so they reach the local bare repo while the recorded argv and
// the repo's config are untouched. `beforePush`: runs once, just before the
// first push reaches git (someone else pushing in between).
// `failGit`: { sub, stderr } — the first failure-checked git call whose
// subcommand is `sub` (skipping `-C <dir>`, `--git-dir=`, `--work-tree=`) fails
// with that stderr and sets `failGit.fired`. Yes/no probes (`diff --quiet`,
// `cat-file -e`, `merge-base --is-ancestor`) are never failed. If the call has
// not come by the commit, the commit fails instead, so nothing is pushed.
function gitSub(args) {
  let i = 0;
  while (i < args.length) {
    if (args[i] === '-C') i += 2;
    else if (/^--(git-dir|work-tree)=/.test(args[i])) i += 1;
    else break;
  }
  return args[i];
}
const isProbe = (sub, args) =>
  (sub === 'diff' && args.includes('--quiet')) ||
  (sub === 'cat-file' && args.includes('-e')) ||
  (sub === 'merge-base' && args.includes('--is-ancestor'));

// What gh prints for `--json a,b,c`: only those fields, so a field the script forgets to ask for is missing.
function onlyFields(view, args) {
  const i = args.indexOf('--json');
  if (i < 0 || !view || typeof view !== 'object') return view;
  const want = args[i + 1].split(',');
  return Object.fromEntries(Object.entries(view).filter(([key]) => want.includes(key)));
}

function makeExec({ gh = {}, alias, beforePush, failGit } = {}) {
  const calls = [];
  const state = { list: '[]', createUrl: PR_URL, fail: null, failStderr: 'HTTP 422: Validation Failed\nsecond line\n', ...gh };
  const exec = async (cmd, args, opts = {}) => {
    calls.push([cmd, [...args]]);
    if (cmd === 'git') {
      let env = GIT_ENV;
      if (failGit && !failGit.fired) {
        const sub = gitSub(args);
        const stderr = sub === failGit.sub && !isProbe(sub, args) ? failGit.stderr : sub === 'commit' ? 'fatal: stopped: the injected call never ran\n' : null;
        if (stderr) {
          if (sub === failGit.sub) failGit.fired = true;
          throw Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${stderr}`), { code: 128, stdout: '', stderr });
        }
      }
      if (beforePush && args.includes('push')) {
        const hook = beforePush;
        beforePush = null;
        await hook();
      }
      if (alias && (args.includes('push') || args.includes('fetch') || args.includes('ls-remote'))) {
        env = { ...GIT_ENV, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${alias.to}.insteadOf`, GIT_CONFIG_VALUE_0: alias.from };
      }
      return execFileP('git', args, { env, maxBuffer: 16 * 1024 * 1024, ...(opts.encoding ? { encoding: opts.encoding } : {}) });
    }
    if (cmd === 'gh') {
      if (state.fail === 'enoent') {
        throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn gh', path: 'gh' });
      }
      const sub = `${args[0]} ${args[1]}`;
      if (state.fail === sub) {
        throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}\n${state.failStderr}`), {
          code: 1,
          stdout: '',
          stderr: state.failStderr,
        });
      }
      if (sub === 'pr list') return { stdout: `${state.list}\n`, stderr: '' };
      if (sub === 'pr create') return { stdout: `${state.createUrl}\n`, stderr: '' };
      if (sub === 'pr edit') return { stdout: `https://github.com/${args[args.indexOf('--repo') + 1]}/pull/${args[2]}\n`, stderr: '' };
      if (sub === 'pr view') {
        const view = state.merged && state.afterMerge ? state.afterMerge : state.view ?? { headRefName: `seo/${PAGE}`, state: 'OPEN' };
        return { stdout: `${JSON.stringify(onlyFields(view, args))}\n`, stderr: '' };
      }
      if (sub === 'pr merge') {
        state.merged = true;
        return { stdout: '', stderr: '' };
      }
      if (sub === 'pr comment') return { stdout: `${PR_URL}#issuecomment-99\n`, stderr: '' };
      if (args[0] === 'api') {
        // An approving author's role: `permissions[login]`, write by default.
        const role = /^repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(args[1]);
        if (role) {
          const name = state.permissions?.[role[1]] ?? 'write';
          return { stdout: `${JSON.stringify({ permission: name === 'maintain' ? 'write' : name, role_name: name })}\n`, stderr: '' };
        }
        if (state.fail === 'api') throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}\n${state.failStderr}`), { code: 1, stdout: '', stderr: state.failStderr });
        return { stdout: `${JSON.stringify(state.inline ?? [])}\n`, stderr: '' };
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    }
    throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
  };
  return { exec, calls, state };
}

const gitCalls = (fake) => fake.calls.filter(([cmd]) => cmd === 'git').map(([, args]) => args);
const ghCalls = (fake) => fake.calls.filter(([cmd]) => cmd === 'gh').map(([, args]) => args);
const pushCalls = (fake) => gitCalls(fake).filter((args) => args.includes('push'));
const indexOfCall = (fake, pred) => fake.calls.findIndex(([cmd, args]) => pred(cmd, args));

// The worktree's admin dir as git registered it: the dir under
// <repo>/.git/worktrees/ whose `gitdir` file names <wt>/.git.
async function adminDir(ctx, id) {
  const dir = path.join(ctx.repo, '.git', 'worktrees');
  for (const name of await readdir(dir)) {
    const named = (await readFile(path.join(dir, name, 'gitdir'), 'utf8').catch(() => '')).trim();
    if (named === path.join(ctx.wt(id), '.git')) return path.join(dir, name);
  }
  return null;
}

// Every git call of an `open` is either `-C <repo> …` or
// `--git-dir=<admin dir> --work-tree=<wt> …`; returns the calls without that prefix.
function openGitArgs(fake, ctx, admin, wt) {
  return gitCalls(fake).map((args) => {
    if (args[0] === '-C') {
      assert.equal(args[1], ctx.repo, `git -C on something other than the repo: ${args.join(' ')}`);
      return args.slice(2);
    }
    assert.deepEqual(args.slice(0, 2), [`--git-dir=${admin}`, `--work-tree=${wt}`], `git call: ${args.join(' ')}`);
    return args.slice(2);
  });
}

async function run(ctx, params, fake = makeExec()) {
  const { runPr } = await api();
  return runPr({ site: SITE, home: ctx.home, env: {}, now: NOW, clock: () => PUSHED, exec: fake.exec, ...params });
}

const openParams = (extra = {}) => ({ action: 'open', page: PAGE, file: PAGE_FILE, url: PAGE_URL, ...extra });

// Awaits a call that must succeed; a rejection fails as an assertion that names its code.
async function succeeded(promise) {
  const out = await promise.catch((err) => err);
  assert.ok(!(out instanceof Error), `rejected with ${out?.code}: ${out?.message}`);
  return out;
}

async function codeOf(promiseFn) {
  try {
    await promiseFn();
  } catch (err) {
    return err;
  }
  assert.fail('expected a rejection');
}

// A worktree for PAGE on seo/PAGE with a valid new page and its PR body.
async function prepared(t, opts = {}) {
  const ctx = await setup(t, opts);
  await run(ctx, { action: 'start', page: PAGE });
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC);
  await ctx.body(PAGE);
  return ctx;
}

// Asserts a refusal: the code, origin's refs unchanged, pages.json unchanged
// (absent stays absent), no push, no gh call, and (when the worktree exists) no
// new commit in it.
async function assertRefused(ctx, params, code, fake = makeExec()) {
  const before = await ctx.refs();
  const pagesBefore = await ctx.pages();
  const wt = ctx.wt(params.page ?? PAGE);
  const headBefore = existsSync(path.join(wt, '.git')) ? await ctx.head(wt) : null;
  const err = await codeOf(() => run(ctx, params, fake));
  assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
  assert.deepEqual(await ctx.refs(), before, 'origin changed');
  assert.deepEqual(await ctx.pages(), pagesBefore, 'pages.json written');
  assert.deepEqual(pushCalls(fake), [], 'pushed');
  assert.deepEqual(ghCalls(fake), [], 'called gh');
  if (headBefore) assert.equal(await ctx.head(wt), headBefore, 'committed before refusing');
  return err;
}

// A backup ref written for PAGE: refs/seo-backup/<page-id>/<ms timestamp>.
const BACKUP_REF = new RegExp(`^refs/seo-backup/${PAGE}/\\d+$`);

// ─── Page id ───

test('a page id that is not a lowercase slug is refused before any command runs', async (t) => {
  const ctx = await setup(t);
  const bad = ['../x', '-x', 'A', 'a/b', 'a b', '', 'a'.repeat(101), 'abc\n', '.x', 'x_'];
  for (const page of bad) {
    for (const action of ['start', 'open', 'remove']) {
      const fake = makeExec();
      const err = await codeOf(() => run(ctx, { action, page, file: PAGE_FILE, url: PAGE_URL }, fake));
      assert.equal(err.code, 'PR_BAD_PAGE_ID', `${action} ${JSON.stringify(page)}: ${err.code}`);
      assert.equal(fake.calls.length, 0, `${action} ${JSON.stringify(page)} ran a command`);
    }
  }
  assert.equal(existsSync(path.join(ctx.ws, 'worktrees')), false);
  assert.equal(await g(ctx.repo, 'branch', '--list', 'seo/*'), '');

  // control: a 100-character id and a one-character id are valid
  for (const page of ['a'.repeat(100), 'a']) {
    const out = await run(ctx, { action: 'start', page });
    assert.deepEqual(out, { worktree: ctx.wt(page) });
  }
});

// ─── start ───

test('start fetches the default branch and makes a worktree on seo/<id> at its tip', async (t) => {
  const ctx = await setup(t);
  // The default branch moved on origin after the checkout was cloned.
  const moved = await pushAsSomeoneElse(ctx, 'main', { 'content/blog/third.md': '# Third\n' });
  assert.notEqual(await ctx.head(ctx.repo, 'origin/main'), moved);

  const fake = makeExec();
  const out = await run(ctx, { action: 'start', page: PAGE }, fake);
  const wt = ctx.wt(PAGE);

  assert.deepEqual(out, { worktree: wt });
  assert.equal(await g(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
  assert.equal(await ctx.head(wt), moved);
  assert.ok(
    gitCalls(fake).some((a) => JSON.stringify(a) === JSON.stringify(['-C', ctx.repo, 'worktree', 'add', '-b', `seo/${PAGE}`, wt, 'origin/main'])),
    `no exact worktree add in ${JSON.stringify(gitCalls(fake))}`,
  );
  for (const args of gitCalls(fake)) assert.equal(args[0], '-C', `git call without -C: ${args.join(' ')}`);
  assert.deepEqual(ghCalls(fake), []);
  // start writes nothing to origin
  assert.deepEqual(Object.keys(await ctx.refs()), ['refs/heads/main']);
});

test('start on a revision checks out the remote seo/<id> with commits pushed by someone else', async (t) => {
  const ctx = await prepared(t);
  const first = await run(ctx, openParams());
  await run(ctx, { action: 'remove', page: PAGE });
  const localBefore = await ctx.head(ctx.repo, `refs/heads/seo/${PAGE}`);
  assert.equal(localBefore, first.head);

  // A reviewer pushes a fix on top of the PR branch.
  const theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { [PAGE_FILE]: PAGE_DOC + '\nReviewer fix.\n' }, 'review fix');
  assert.notEqual(theirs, first.head);

  const out = await run(ctx, { action: 'start', page: PAGE });
  const wt = ctx.wt(PAGE);
  assert.deepEqual(out, { worktree: wt });
  assert.equal(await g(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
  assert.equal(await ctx.head(wt), theirs);
  assert.equal(await ctx.head(ctx.repo, `refs/heads/seo/${PAGE}`), theirs);
  assert.match(await readFile(path.join(wt, PAGE_FILE), 'utf8'), /Reviewer fix\./);
});

test('start refuses when the worktree path already exists and changes nothing', async (t) => {
  const ctx = await setup(t);
  // An empty directory: git itself would happily add a worktree into it.
  await mkdir(ctx.wt(PAGE), { recursive: true });
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, { action: 'start', page: PAGE }, fake));
  assert.equal(err.code, 'PR_WORKTREE_EXISTS');
  assert.equal(await g(ctx.repo, 'branch', '--list', 'seo/*'), '');
  assert.equal(gitCalls(fake).some((a) => a.includes('worktree') && a.includes('add')), false);
  assert.equal((await g(ctx.repo, 'worktree', 'list', '--porcelain')).split('\n').filter((l) => l.startsWith('worktree ')).length, 1);

  // A live worktree from an earlier start is reused as it is.
  const other = 'other-page';
  await run(ctx, { action: 'start', page: other });
  await put(ctx.wt(other), 'content/blog/draft.md', 'work in progress\n');
  assert.deepEqual(await succeeded(run(ctx, { action: 'start', page: other })), { worktree: ctx.wt(other), reused: true });
  assert.equal(await readFile(path.join(ctx.wt(other), 'content/blog/draft.md'), 'utf8'), 'work in progress\n');
});

// ─── open: refusals ───

test('open refuses without a worktree on seo/<id>', async (t) => {
  // no worktree at all
  const ctx = await setup(t);
  await ctx.body(PAGE);
  await assertRefused(ctx, openParams(), 'PR_NOT_WORKTREE');

  // a plain directory that is not a git worktree
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC);
  await assertRefused(ctx, openParams(), 'PR_NOT_WORKTREE');

  // a worktree whose HEAD is on another branch
  const ctx2 = await prepared(t);
  await g(ctx2.wt(PAGE), 'checkout', '-q', '-b', 'feature');
  await assertRefused(ctx2, openParams(), 'PR_NOT_WORKTREE');
});

test('open refuses a --file outside the worktree or missing', async (t) => {
  const ctx = await prepared(t);
  await put(path.join(ctx.ws, 'worktrees'), 'x.md', '---\ntitle: "X"\n---\n');
  for (const file of ['../x.md', path.join(ctx.ws, 'config.json'), ctx.bodyPath(PAGE), 'content/blog/missing.md', 'content/../../x.md']) {
    await assertRefused(ctx, openParams({ file }), 'PR_NO_FILE');
  }
});

test('open refuses a --url that is not on the configured origin', async (t) => {
  const ctx = await prepared(t);
  const bad = [
    'http://example.com/blog/second-post',
    'https://other.example.org/blog/second-post',
    '/blog/second-post',
    'blog/second-post',
    'https://example.com.evil.example/blog/second-post',
    'https://example.com@evil.example/blog/second-post',
    'https://example.com:8443/blog/second-post',
  ];
  for (const url of bad) await assertRefused(ctx, openParams({ url }), 'PR_BAD_URL');
});

test('open refuses when the PR body file is missing', async (t) => {
  const ctx = await prepared(t);
  await rm(ctx.bodyPath(PAGE));
  // A body under another name does not count.
  await writeFile(path.join(ctx.ws, 'briefs', `${PAGE}.md`), 'brief\n');
  await assertRefused(ctx, openParams(), 'PR_NO_BODY');
});

test('open refuses a change set with a workflow file or an edited package.json and names every path', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  await put(wt, '.github/workflows/x.yml', 'on: push\njobs: {}\n');
  await put(wt, 'package.json', '{ "name": "web", "version": "1.0.1" }\n');
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('.github/workflows/x.yml'), err.message);
  assert.ok(err.message.includes('package.json'), err.message);
  // open has staged them, so `git checkout -- <file>` would not undo them: the message gives the command that does.
  assert.ok(err.message.includes("git restore --staged --worktree -- '.github/workflows/x.yml' 'package.json'"), err.message);
  assert.equal(/revert them/.test(err.message), false, err.message);
});

test('open checks a rename under its old name as well as its new one', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  // docs/notes.md (outside every surface) moves, unchanged, into the surface.
  await mkdir(path.join(wt, 'content/blog'), { recursive: true });
  await rename(path.join(wt, 'docs/notes.md'), path.join(wt, 'content/blog/notes.md'));
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('docs/notes.md'), err.message);
});

test('open refuses a symlink anywhere in the change set, even inside a surface', async (t) => {
  const ctx = await prepared(t);
  await symlink('../../package.json', path.join(ctx.wt(PAGE), 'content/blog/link.md'));
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('content/blog/link.md'), err.message);
  assert.match(err.message, /symlink/);
});

test('the allowlist is each surface dir as a directory prefix', async (t) => {
  const surfaces = [BLOG_SURFACE, GUIDES_SURFACE];
  const ctx = await prepared(t, { surfaces });
  const wt = ctx.wt(PAGE);
  await put(wt, 'content/blogroll.md', 'links\n');
  await put(wt, 'content/blog-drafts/x.md', 'draft\n');
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('content/blogroll.md'), err.message);
  assert.ok(err.message.includes('content/blog-drafts/x.md'), err.message);

  // control: the same worktree with only paths under the two surfaces opens
  await rm(path.join(wt, 'content/blogroll.md'));
  await rm(path.join(wt, 'content/blog-drafts'), { recursive: true });
  await put(wt, 'content/guides/setup.md', '# Setup\n');
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `refs/heads/seo/${PAGE}:content/guides/setup.md`), '# Setup');
});

test('AC-7: the allowlist covers only surfaces with routes — a folder detect found but could not route (empty routes, or no routes key) is refused by name', async (t) => {
  const surfaces = [
    BLOG_SURFACE,
    { dir: 'docs/research', routes: [] },
    { dir: 'docs/ios-design/architecture' },
  ];
  const ctx = await prepared(t, { surfaces });
  const wt = ctx.wt(PAGE);
  await put(wt, 'docs/research/notes.md', '# Notes\n');
  await put(wt, 'docs/ios-design/architecture/api.md', '# API\n');
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('docs/research/notes.md'), err.message);
  assert.ok(err.message.includes('docs/ios-design/architecture/api.md'), err.message);
  assert.equal(err.message.includes(PAGE_FILE), false, `the page is in the routed surface: ${err.message}`);

  // control: with only the page under the routed surface, open goes through
  await rm(path.join(wt, 'docs/research'), { recursive: true });
  await rm(path.join(wt, 'docs/ios-design'), { recursive: true });
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `refs/heads/seo/${PAGE}:${PAGE_FILE}`), PAGE_DOC.trim());
});

test('AC-7: when no surface has routes the allowlist is empty; routes on the surface cover it again', async (t) => {
  const ctx = await prepared(t, { surfaces: [{ dir: 'content/blog', routes: [] }, { dir: 'content/guides' }] });
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes(PAGE_FILE), err.message);

  await writeFile(path.join(ctx.ws, 'inventory.json'), JSON.stringify({ surfaces: [BLOG_SURFACE] }, null, 2));
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
});

test('AC-24: a surface counts as routed only when an entry of routes is a string starting with "/" — [""], [null] and ["blog/<slug>"] are routeless, and one good entry is enough', async (t) => {
  const routeless = [[''], [null], ['blog/<slug>']];
  for (const routes of routeless) {
    const ctx = await prepared(t, { surfaces: [{ dir: 'content/blog', routes }] });
    const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
    assert.ok(err.message.includes(PAGE_FILE), `${JSON.stringify(routes)}: ${err.message}`);

    // control: the same surface with a real route covers the page
    await writeFile(path.join(ctx.ws, 'inventory.json'), JSON.stringify({ surfaces: [BLOG_SURFACE] }, null, 2));
    const out = await run(ctx, openParams());
    assert.equal(out.pr, PR_URL, JSON.stringify(routes));
  }

  // One entry that is a string starting with "/" is enough; the others may be empty, null or relative.
  const routed = [['/'], ['', null, 'blog/<slug>', '/blog/<slug>']];
  for (const routes of routed) {
    const ctx = await prepared(t, { surfaces: [{ dir: 'content/blog', routes }] });
    const out = await run(ctx, openParams());
    assert.equal(out.pr, PR_URL, JSON.stringify(routes));
    assert.equal(await g(ctx.origin, 'cat-file', '-p', `refs/heads/seo/${PAGE}:${PAGE_FILE}`), PAGE_DOC.trim());
  }
});

test('.github is refused even when a surface dir covers it', async (t) => {
  const ctx = await prepared(t, {
    surfaces: [BLOG_SURFACE, { dir: '.github', routes: ['/<slug>'] }],
    config: { scaffold: 'nextjs-app' },
  });
  await put(ctx.wt(PAGE), '.github/workflows/x.yml', 'on: push\njobs: {}\n');
  const err = await assertRefused(ctx, openParams({ scaffold: 'nextjs-app' }), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('.github/workflows/x.yml'), err.message);
});

test('the nextjs-app scaffold adds the route, MDX, robots, Next config and package files', async (t) => {
  const surfaces = [BLOG_SURFACE, GUIDES_SURFACE];
  const ctx = await prepared(t, { surfaces, config: { scaffold: 'nextjs-app' } });
  const wt = ctx.wt(PAGE);
  const allowed = [
    'app/blog/page.tsx',
    'app/blog/[slug]/page.tsx',
    'src/app/blog/layout.tsx',
    'mdx-components.tsx',
    'src/mdx-components.tsx',
    'app/robots.ts',
    'src/app/robots.ts',
    'public/robots.txt',
    'next.config.js',
    'next.config.mjs',
    'next.config.ts',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
  ];
  for (const rel of allowed) await put(wt, rel, `// ${rel}\n`);
  await put(wt, 'package.json', '{ "name": "web", "version": "1.0.0", "dependencies": { "next": "15" } }\n');

  const out = await run(ctx, openParams({ scaffold: 'nextjs-app' }));
  assert.equal(out.pr, PR_URL);
  const pushed = await g(ctx.origin, 'diff', '--name-only', '--no-renames', 'refs/heads/main', `refs/heads/seo/${PAGE}`);
  assert.deepEqual(pushed.split('\n').sort(), [...allowed, 'package.json', PAGE_FILE].sort());
});

// An unfilled __CTA_URL__ rendered a live link to /blog/__CTA_URL__, and __SITE_NAME__ showed as nav text.
test('open refuses a scaffold file that still holds a template placeholder, and names it; the page itself may write one as text', async (t) => {
  const surfaces = [BLOG_SURFACE, GUIDES_SURFACE];
  const ctx = await prepared(t, { surfaces, config: { scaffold: 'nextjs-app' } });
  const wt = ctx.wt(PAGE);
  await put(wt, 'app/blog/layout.tsx', 'const SITE_NAME = "Acme";\nconst CTA_URL: string = "__CTA_URL__";\n');
  await put(wt, 'app/blog/page.tsx', 'export default 1\n');
  const err = await assertRefused(ctx, openParams({ scaffold: 'nextjs-app' }), 'PR_PLACEHOLDER');
  assert.match(err.message, /app\/blog\/layout\.tsx \(__CTA_URL__\)/);
  assert.ok(!err.message.includes('app/blog/page.tsx'), err.message);

  await put(wt, 'app/blog/layout.tsx', 'const SITE_NAME = "Acme";\nconst CTA_URL: string = "";\n');
  await put(wt, PAGE_FILE, `${PAGE_DOC.trimEnd()}\n\nNext.js puts the page data in __NEXT_DATA__.\n`);
  const out = await run(ctx, openParams({ scaffold: 'nextjs-app' }));
  assert.equal(out.pr, PR_URL);
});

test('in scaffold mode paths outside the scaffold rules are still refused', async (t) => {
  const surfaces = [BLOG_SURFACE, GUIDES_SURFACE];
  const ctx = await prepared(t, { surfaces, config: { scaffold: 'nextjs-app' } });
  const wt = ctx.wt(PAGE);
  await put(wt, 'app/blog/page.tsx', 'export default 1\n');
  const refused = [
    'app/guides/page.tsx', // the route word comes from the FIRST surface only
    'app/blogroll/page.tsx',
    'app/layout.tsx',
    'src/next.config.js',
    'public/other.txt',
    'lib/package.json',
  ];
  for (const rel of refused) await put(wt, rel, `// ${rel}\n`);
  const err = await assertRefused(ctx, openParams({ scaffold: 'nextjs-app' }), 'PR_PATH_REFUSED');
  for (const rel of refused) assert.ok(err.message.includes(rel), `${rel} not named in: ${err.message}`);
});

// detect reads a root layout under one dynamic segment or route group
// (app/[locale]/layout.tsx) as the App Router. The scaffold's blog folder may sit
// there too, and nothing else of that segment.
test('the nextjs-app scaffold takes the blog folder under one [segment] or (group), the shape detect reads, and still refuses the segment\'s own files', async (t) => {
  const surfaces = [BLOG_SURFACE, GUIDES_SURFACE];
  const allowedCtx = await prepared(t, { surfaces, config: { scaffold: 'nextjs-app' } });
  const allowed = ['app/[locale]/blog/page.tsx', 'app/[locale]/blog/[slug]/page.tsx', 'src/app/[lang]/blog/_lib/posts.ts', 'app/(site)/blog/layout.tsx'];
  for (const rel of allowed) await put(allowedCtx.wt(PAGE), rel, `// ${rel}\n`);
  const out = await run(allowedCtx, openParams({ scaffold: 'nextjs-app' }));
  assert.equal(out.pr, PR_URL);
  const pushed = await g(allowedCtx.origin, 'diff', '--name-only', '--no-renames', 'refs/heads/main', `refs/heads/seo/${PAGE}`);
  assert.deepEqual(pushed.split('\n').sort(), [...allowed, PAGE_FILE].sort());

  const refusedCtx = await prepared(t, { surfaces, config: { scaffold: 'nextjs-app' } });
  const refused = [
    'app/[locale]/page.tsx',
    'app/[locale]/layout.tsx',
    'app/[locale]/blogroll/page.tsx',
    'app/[locale]/guides/page.tsx',
    'app/[locale]/[region]/blog/page.tsx',
    'app/[...slug]/blog/page.tsx',
    'app/[[...slug]]/blog/page.tsx',
    'app/(site)/(inner)/blog/page.tsx',
    'lib/[locale]/blog/page.tsx',
  ];
  await put(refusedCtx.wt(PAGE), 'app/[locale]/blog/page.tsx', 'export default 1\n');
  for (const rel of refused) await put(refusedCtx.wt(PAGE), rel, `// ${rel}\n`);
  const err = await assertRefused(refusedCtx, openParams({ scaffold: 'nextjs-app' }), 'PR_PATH_REFUSED');
  for (const rel of refused) assert.ok(err.message.includes(rel), `${rel} not named in: ${err.message}`);
  assert.equal(err.message.includes('app/[locale]/blog/page.tsx (outside'), false, err.message);
});

const PROXY_FILES = ['proxy.ts', 'src/proxy.ts', 'middleware.ts', 'src/middleware.ts'];

test('AC-17: the nextjs-app scaffold may add its proxy, as proxy.ts or middleware.ts at the root or in src/, to an app that has none', async (t) => {
  for (const rel of PROXY_FILES) {
    const ctx = await prepared(t, { config: { scaffold: 'nextjs-app' } });
    await put(ctx.wt(PAGE), rel, 'export default function proxy() {}\n');
    const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
    assert.ok(err.message.includes(`${rel} (outside the allowlist)`), err.message);
    const out = await succeeded(run(ctx, openParams({ scaffold: 'nextjs-app' })));
    assert.equal(out.pr, PR_URL);
    assert.deepEqual(await pushedPaths(ctx), [PAGE_FILE, rel].sort());
  }
});

test('AC-17: an app that has a proxy or middleware keeps it: the scaffold may not edit it, delete it, or add a second one beside it, whatever its name', async (t) => {
  const mine = 'export default function guard() { /* sign-in */ }\n';
  for (const [own, added] of [['proxy.ts', 'src/proxy.ts'], ['src/middleware.ts', 'proxy.ts'], ['middleware.js', 'middleware.ts'], ['src/proxy.mjs', 'src/proxy.ts']]) {
    const ctx = await prepared(t, { config: { scaffold: 'nextjs-app' }, seedFiles: (dir) => put(dir, own, mine) });
    const wt = ctx.wt(PAGE);
    const params = openParams({ scaffold: 'nextjs-app' });

    await put(wt, own, `${mine}// and the blog\n`);
    const edited = await assertRefused(ctx, params, 'PR_PATH_REFUSED');
    assert.ok(edited.message.includes(`${own} (`), edited.message);

    await rm(path.join(wt, own));
    const deleted = await assertRefused(ctx, params, 'PR_PATH_REFUSED');
    assert.ok(deleted.message.includes(`${own} (`), deleted.message);

    // Swapping it for the scaffold's is no way around: the old one is still a deletion.
    await put(wt, added, 'export default function proxy() {}\n');
    const swapped = await assertRefused(ctx, params, 'PR_PATH_REFUSED');
    assert.ok(swapped.message.includes(`${own} (`), swapped.message);

    await put(wt, own, mine);
    const second = await assertRefused(ctx, params, 'PR_PATH_REFUSED');
    assert.ok(second.message.includes(`${added} (the app already has ${own}`), second.message);
    assert.ok(!second.message.includes(`${own} (outside`), second.message);

    await rm(path.join(wt, added));
    assert.equal((await succeeded(run(ctx, params))).pr, PR_URL);
  }
});

test('AC-17: a proxy named by the app\'s own pageExtensions counts, a test or a type file beside it does not', async (t) => {
  const params = openParams({ scaffold: 'nextjs-app' });
  for (const [pkg, own] of [['', 'middleware.page.ts'], ['', 'src/proxy.route.js'], ['apps/web/', 'apps/web/src/middleware.page.tsx']]) {
    const config = { scaffold: 'nextjs-app', ...(pkg && { scaffold_package_dir: 'apps/web' }) };
    const ctx = await prepared(t, { config, seedFiles: (dir) => put(dir, own, 'export default function guard() {}\n') });
    await put(ctx.wt(PAGE), `${pkg}proxy.ts`, 'export default function proxy() {}\n');
    const err = await assertRefused(ctx, params, 'PR_PATH_REFUSED');
    assert.ok(err.message.includes(`${pkg}proxy.ts (the app already has ${own}`), err.message);
  }
  const ctx = await prepared(t, {
    config: { scaffold: 'nextjs-app' },
    seedFiles: async (dir) => {
      for (const rel of ['proxy.test.ts', 'src/middleware.spec.js', 'middleware.d.ts', 'src/proxy/index.ts', 'lib/proxy.ts', 'proxy.config.json', 'proxy.config.js', 'src/middleware.conf.mjs']) await put(dir, rel, 'export {};\n');
    },
  });
  await put(ctx.wt(PAGE), 'proxy.ts', 'export default function proxy() {}\n');
  assert.equal((await succeeded(run(ctx, params))).pr, PR_URL);
});

test('AC-17: a proxy the owner merges while the scaffold PR is made or open counts too: the check reads the default branch, not only the page branch', async (t) => {
  const mine = 'export default function guard() { /* sign-in */ }\n';
  const params = openParams({ scaffold: 'nextjs-app' });
  for (const theirs of ['middleware.ts', 'src/proxy.js', 'proxy.ts']) {
    const ctx = await prepared(t, { config: { scaffold: 'nextjs-app' } });
    await put(ctx.wt(PAGE), 'proxy.ts', 'export default function proxy() {}\n');
    await pushAsSomeoneElse(ctx, 'main', { [theirs]: mine });
    const err = await assertRefused(ctx, params, 'PR_PATH_REFUSED');
    assert.ok(err.message.includes(`proxy.ts (the app already has ${theirs}`), err.message);
    await rm(path.join(ctx.wt(PAGE), 'proxy.ts'));
    assert.equal((await succeeded(run(ctx, params))).pr, PR_URL);
  }

  // The PR is open with its proxy when the owner's lands: the next push stops, though it does not touch the proxy.
  const ctx = await prepared(t, { config: { scaffold: 'nextjs-app' } });
  const wt = ctx.wt(PAGE);
  await put(wt, 'proxy.ts', 'export default function proxy() {}\n');
  await succeeded(run(ctx, params));
  await pushAsSomeoneElse(ctx, 'main', { 'middleware.ts': mine });
  await put(wt, PAGE_FILE, `${PAGE_DOC}\nRevised.\n`);
  const err = await assertRefused(ctx, params, 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('proxy.ts (the app already has middleware.ts'), err.message);
  assert.doesNotMatch(err.message, /git restore/, 'git restore brings the pushed proxy back, so it is no way out');
  // A revision of the page alone, opened without the scaffold, would still merge that proxy.
  const plain = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(plain.message.includes('proxy.ts (the app already has middleware.ts'), plain.message);
  await rm(path.join(wt, 'proxy.ts'));
  await succeeded(run(ctx, params));
  assert.deepEqual(await pushedPaths(ctx), [PAGE_FILE, 'middleware.ts'].sort());
});

test('AC-17: a second proxy that a commit hook adds is caught on the commit, after the staged check passed', async (t) => {
  const ctx = await prepared(t, { config: { scaffold: 'nextjs-app' } });
  await put(ctx.wt(PAGE), 'proxy.ts', 'export default function proxy() {}\n');
  const hook = path.join(ctx.noHooks, 'pre-commit');
  await writeFile(hook, '#!/bin/sh\nmkdir -p src\necho "export default 1" > src/middleware.ts\ngit add src/middleware.ts\n');
  await chmod(hook, 0o755);
  const before = await ctx.refs();
  const err = await codeOf(() => run(ctx, openParams({ scaffold: 'nextjs-app' })));
  assert.equal(err.code, 'PR_PATH_REFUSED', `${err.code}: ${err.message}`);
  assert.ok(err.message.includes('proxy.ts (the app already has src/middleware.ts'), err.message);
  assert.deepEqual(await ctx.refs(), before, 'origin changed');
});

test('an unknown --scaffold value is refused', async (t) => {
  const ctx = await prepared(t);
  await put(ctx.wt(PAGE), 'app/blog/page.tsx', 'export default 1\n');
  for (const scaffold of ['nextjs-pages', 'nextjs', 'NEXTJS-APP']) {
    await assertRefused(ctx, openParams({ scaffold }), 'PR_BAD_SCAFFOLD');
  }
});

// ─── The static-html scaffold ───

const STATIC_CONFIG = { scaffold: 'static-html', scaffold_public_dir: 'public' };
const BUILDER = path.join(REPO_ROOT, 'templates', 'scaffolds', 'static-html', 'seo', 'build-blog.mjs');
const blogConfig = (publicDir) => `${JSON.stringify({
  origin: ORIGIN, public_dir: publicDir, site_name: 'Example', blog_title: 'Example blog',
  blog_description: 'Guides from Example.', default_locale: 'en',
}, null, 2)}\n`;
const STATIC_FIRST = '---\ntitle: "First post"\ndescription: "Hello."\ndate: 2026-10-01\n---\n\nHello.\n';
const STATIC_PAGE_DOC = '---\ntitle: "Second post"\ndescription: "More."\ndate: 2026-10-10\n---\n\nThe second post.\n';
const staticPage = (title, date) => `---\ntitle: "${title}"\ndescription: "About ${title}."\ndate: ${date}\n---\n\nAll about ${title}.\n`;
const ROBOTS = `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/blog/sitemap.xml\n`;
const SITEMAP_INDEX = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  `  <sitemap><loc>${ORIGIN}/sitemap-pages.xml</loc><lastmod>2026-10-01</lastmod></sitemap>\n` +
  `  <sitemap><loc>${ORIGIN}/blog/sitemap.xml</loc></sitemap>\n</sitemapindex>\n`;

// The skill's own builder run on a checkout, as the session runs seo/build-blog.mjs.
const buildIn = async (dir) => (await import(pathToFileURL(BUILDER).href)).buildBlog({ root: dir });

// Turns `dir` into a static-html site: the skill's builder and a filled config
// under seo/, valid page sources (first-post, and the PAGE unless `page: false`), then the build.
async function staticSite(dir, { publicDir = 'public', page = true, build = true } = {}) {
  await put(dir, 'seo/build-blog.mjs', await readFile(BUILDER));
  await put(dir, 'seo/blog.config.json', blogConfig(publicDir));
  await put(dir, 'content/blog/first-post.md', STATIC_FIRST);
  if (page) await put(dir, PAGE_FILE, STATIC_PAGE_DOC);
  if (build) await buildIn(dir);
}

// A site after the scaffold PR merged: main holds the builder, the config, the
// first page and its generated blog; config.json keeps only scaffold_public_dir.
async function afterScaffold(t, { publicDir = 'public', ...opts } = {}) {
  const ctx = await setup(t, { config: { scaffold_public_dir: publicDir }, seedFiles: (dir) => staticSite(dir, { publicDir, page: false }), ...opts });
  await run(ctx, { action: 'start', page: PAGE });
  await put(ctx.wt(PAGE), PAGE_FILE, STATIC_PAGE_DOC);
  await buildIn(ctx.wt(PAGE));
  await ctx.body(PAGE);
  return ctx;
}

const pushedPaths = async (ctx, page = PAGE) =>
  (await g(ctx.origin, 'diff', '--name-only', '--no-renames', `refs/heads/${ctx.defaultBranch}`, `refs/heads/seo/${page}`)).split('\n').filter(Boolean).sort();

test('the static-html scaffold adds content/blog, seo/, the served blog folder, robots.txt and sitemap.xml there', async (t) => {
  const ctx = await prepared(t, { config: STATIC_CONFIG });
  const wt = ctx.wt(PAGE);
  await put(wt, 'public/robots.txt', ROBOTS);
  await put(wt, 'public/sitemap.xml', SITEMAP_INDEX);
  await staticSite(wt);
  const allowed = [
    'seo/build-blog.mjs',
    'seo/blog.config.json',
    'content/blog/first-post.md',
    'public/blog/index.html',
    'public/blog/index.md',
    'public/blog/sitemap.xml',
    'public/blog/first-post/index.html',
    'public/blog/first-post/index.md',
    `public/blog/${PAGE}/index.html`,
    `public/blog/${PAGE}/index.md`,
    'public/robots.txt',
    'public/sitemap.xml',
  ];

  const out = await run(ctx, openParams({ scaffold: 'static-html' }));
  assert.equal(out.pr, PR_URL);
  assert.deepEqual(await pushedPaths(ctx), [...allowed, PAGE_FILE].sort());
});

test('the static-html scaffold covers content/blog even before inventory.json records the surface', async (t) => {
  const ctx = await prepared(t, { surfaces: [], config: STATIC_CONFIG });
  await staticSite(ctx.wt(PAGE));
  const out = await run(ctx, openParams({ scaffold: 'static-html' }));
  assert.equal(out.pr, PR_URL);
});

test('the static-html scaffold follows scaffold_public_dir: a nested served folder is allowed, public/ then is not', async (t) => {
  const ctx = await prepared(t, { config: { scaffold: 'static-html', scaffold_public_dir: './landing-static/' } });
  const wt = ctx.wt(PAGE);
  await staticSite(wt, { publicDir: 'landing-static' });
  await put(wt, 'landing-static/robots.txt', 'User-agent: *\n');
  await put(wt, 'public/blog/index.html', '<!doctype html>\n');
  const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('public/blog/index.html'), err.message);
  assert.ok(!err.message.includes('landing-static/'), `the served folder was refused: ${err.message}`);

  // Positive control: without the public/ file the same change set goes through.
  await rm(path.join(wt, 'public'), { recursive: true });
  const out = await run(ctx, openParams({ scaffold: 'static-html' }));
  assert.equal(out.pr, PR_URL);
});

test('a served folder at the repo root (.) allows blog/, robots.txt and sitemap.xml at the root', async (t) => {
  const ctx = await prepared(t, { config: { scaffold: 'static-html', scaffold_public_dir: '.' } });
  const wt = ctx.wt(PAGE);
  await staticSite(wt, { publicDir: '.' });
  await put(wt, 'robots.txt', ROBOTS);
  await put(wt, 'sitemap.xml', SITEMAP_INDEX);
  const out = await run(ctx, openParams({ scaffold: 'static-html' }));
  assert.equal(out.pr, PR_URL);
  assert.ok((await pushedPaths(ctx)).includes(`blog/${PAGE}/index.html`));
});

test('in static-html mode everything else is refused, and every refused path is named', async (t) => {
  const ctx = await prepared(t, { config: STATIC_CONFIG });
  const wt = ctx.wt(PAGE);
  await put(wt, `public/blog/${PAGE}/index.html`, '<!doctype html>\n');
  const refused = [
    'public/index.html',
    'public/blogroll/index.html',
    'public/other.txt',
    'public-old/blog/index.html',
    'blog/index.html',
    'seo.json',
    'src/main.ts',
    'package.json',
    'content/guides/x.md',
    '.github/workflows/build.yml',
  ];
  for (const rel of refused) await put(wt, rel, `${rel}\n`);
  const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
  for (const rel of refused) assert.ok(err.message.includes(rel), `${rel} not named in: ${err.message}`);
  assert.ok(!err.message.includes(`public/blog/${PAGE}`), err.message);
});

test('content/blog takes only <slug>.md and seo/ only the builder and its config, whatever surface covers them; at a root served folder nothing web-reachable slips through', async (t) => {
  for (const publicDir of ['public', '.']) {
    const ctx = await prepared(t, { config: { scaffold: 'static-html', scaffold_public_dir: publicDir } });
    const wt = ctx.wt(PAGE);
    await staticSite(wt, { publicDir });
    const refused = [
      'content/blog/README.md',
      'content/blog/Notes.md',
      'content/blog/my_post.md',
      'content/blog/_notes.md',
      'content/blog/sub/page.md',
      'content/blog/evil.html',
      'content/blog/page.mdx',
      'content/blog/x.md.html',
      'content/evil.html',
      'seo/evil.html',
      'seo/run.mjs',
      'seo/sub/blog.config.json',
    ];
    for (const rel of refused) await put(wt, rel, `${rel}\n`);
    const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
    for (const rel of refused) assert.ok(err.message.includes(`${rel} (outside the allowlist)`), `${publicDir}: ${rel} not refused in: ${err.message}`);
    for (const rel of ['seo/build-blog.mjs', 'seo/blog.config.json', PAGE_FILE]) assert.ok(!err.message.includes(`${rel} (`), `${publicDir}: ${rel} refused: ${err.message}`);

    // Control: the same site without the strays opens.
    for (const rel of refused) await rm(path.join(wt, rel));
    assert.equal((await run(ctx, openParams({ scaffold: 'static-html' }))).pr, PR_URL, publicDir);
  }
});

test('seo/build-blog.mjs must be the skill\'s builder byte for byte, in the scaffold PR and in the repo afterwards', async (t) => {
  const ctx = await prepared(t, { config: STATIC_CONFIG });
  const wt = ctx.wt(PAGE);
  await staticSite(wt);
  await writeFile(path.join(wt, 'seo/build-blog.mjs'), `${await readFile(BUILDER, 'utf8')}\n// one more line\n`);
  const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
  assert.match(err.message, /seo\/build-blog\.mjs \(not the skill's builder byte for byte\)/);

  // After the scaffold, a repo builder that differs from the skill's stops every blog PR.
  const after = await afterScaffold(t, {
    seedFiles: async (dir) => {
      await staticSite(dir, { page: false });
      await writeFile(path.join(dir, 'seo/build-blog.mjs'), (await readFile(BUILDER, 'utf8')).replace('--accent:#0b57d0', '--accent:#ff0000'));
    },
  });
  const second = await assertRefused(after, openParams(), 'PR_BUILDER_DIFFERS');
  assert.match(second.message, /seo\/build-blog\.mjs/);
});

test('in static-html mode a symlink is still refused, inside the blog folder or as the served folder itself', async (t) => {
  const ctx = await prepared(t, { config: STATIC_CONFIG });
  const wt = ctx.wt(PAGE);
  await mkdir(path.join(wt, 'public', 'blog'), { recursive: true });
  await symlink('../../README.md', path.join(wt, 'public', 'blog', 'readme.html'));
  const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
  assert.match(err.message, /public\/blog\/readme\.html \(symlink\)/);

  await rm(path.join(wt, 'public'), { recursive: true });
  const outside = path.join(ctx.root, 'outside');
  await mkdir(path.join(outside, 'blog'), { recursive: true });
  await writeFile(path.join(outside, 'blog', 'index.html'), '<!doctype html>\n');
  await symlink(outside, path.join(wt, 'public'));
  const second = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
  assert.match(second.message, /public \(symlink\)/);
});

test('after the scaffold (scaffold_public_dir kept, scaffold off) a page PR carries its generated blog files and nothing else of the scaffold', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  const generated = ['public/blog/index.html', 'public/blog/index.md', 'public/blog/sitemap.xml', `public/blog/${PAGE}/index.html`, `public/blog/${PAGE}/index.md`];
  const scaffoldOnly = ['seo/build-blog.mjs', 'public/robots.txt', 'public/sitemap.xml'];
  await writeFile(path.join(wt, 'seo/build-blog.mjs'), `${await readFile(BUILDER, 'utf8')}// x\n`);
  await put(wt, 'public/robots.txt', ROBOTS);
  await put(wt, 'public/sitemap.xml', SITEMAP_INDEX);
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  for (const rel of scaffoldOnly) assert.ok(err.message.includes(rel), `${rel} not named in: ${err.message}`);
  for (const rel of generated) assert.ok(!err.message.includes(rel), `${rel} refused: ${err.message}`);

  // Positive control: the generated files alone go through without --scaffold.
  await writeFile(path.join(wt, 'seo/build-blog.mjs'), await readFile(BUILDER));
  for (const rel of scaffoldOnly.slice(1)) await rm(path.join(wt, rel));
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
  assert.deepEqual(await pushedPaths(ctx), [...generated, PAGE_FILE].sort());
});

test('without scaffold_public_dir the served blog folder is refused', async (t) => {
  const ctx = await prepared(t);
  await put(ctx.wt(PAGE), 'public/blog/index.html', '<!doctype html>\n');
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('public/blog/index.html'), err.message);
});

// Payloads a deny-list missed. Each lands in the generated page, the index or the
// sitemap; the gate rebuilds from the staged Markdown and refuses any byte the build did not write.
const PAYLOADS = [
  '<img alt=">" onerror="alert(1)" src=x>',
  '<svg/onload=alert(1)>',
  '<a href="/x"onclick="alert(1)">x</a>',
  '<a href="&#106;avascript:alert(1)">x</a>',
  '<a href="javascript&colon;alert(1)">x</a>',
  '<a href="java\tscript:alert(1)">x</a>',
  '<a href=`javascript:alert(1)`>x</a>',
  '<svg><animate attributeName="href" to="javascript:alert(1)"/><set attributeName="onmouseover" to="alert(1)"/></svg>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  '<link rel="stylesheet" href="https://evil.example/x.css">',
  '<script>alert(1)</script>',
  '<script src="https://cdn.example/x.js"></script>',
  '<iframe src="https://evil.example"></iframe>',
  '<a href=" javascript:alert(1)">x</a>',
];

test('generated blog files are rebuilt from the staged Markdown and compared byte for byte: every payload, a UTF-16 copy and any extra file are refused; the build\'s own output passes', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  const pageRel = `public/blog/${PAGE}/index.html`;
  const real = {};
  for (const rel of [pageRel, 'public/blog/index.html', 'public/blog/sitemap.xml']) real[rel] = await readFile(path.join(wt, rel));

  const tampered = [];
  for (const payload of PAYLOADS) {
    tampered.push([pageRel, Buffer.from(real[pageRel].toString('utf8').replace('</main>', `${payload}\n</main>`))]);
  }
  tampered.push(['public/blog/index.html', Buffer.from(real['public/blog/index.html'].toString('utf8').replace('<ul class="posts">', `<ul class="posts">${PAYLOADS[1]}`))]);
  tampered.push(['public/blog/sitemap.xml', Buffer.from(real['public/blog/sitemap.xml'].toString('utf8').replace('<urlset', '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>\n<urlset'))]);
  // A UTF-16 file: git show decodes it as UTF-8 and finds no tag; a browser honours the BOM.
  tampered.push([pageRel, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${real[pageRel].toString('utf8')}<script>alert(1)</script>`, 'utf16le')])]);
  for (const [rel, bytes] of tampered) {
    await writeFile(path.join(wt, rel), bytes);
    const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
    assert.ok(err.message.includes(`${rel} (not what seo/build-blog.mjs writes`), `${rel} with ${bytes.subarray(0, 0)}${JSON.stringify(bytes.toString('latin1').slice(-120))} passed: ${err.message}`);
    await writeFile(path.join(wt, rel), real[rel]);
  }

  // Files the build never writes: a copy of a real page, a script, an SVG, an image.
  const extra = {
    'public/blog/copy/index.html': real[pageRel],
    'public/blog/g/run.js': Buffer.from('alert(1)\n'),
    'public/blog/f/image.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>\n'),
    'public/blog/images/chart.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  };
  for (const [rel, bytes] of Object.entries(extra)) await put(wt, rel, bytes);
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  for (const rel of Object.keys(extra)) assert.ok(err.message.includes(`${rel} (the build does not write this file)`), `${rel} not refused in: ${err.message}`);
  assert.ok(!err.message.includes(`${pageRel} (`), err.message);
  for (const rel of Object.keys(extra)) await rm(path.join(wt, path.dirname(rel)), { recursive: true });

  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
});

test('a Markdown change without a rebuild is refused as out of date, naming each file the build would change', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  await put(wt, PAGE_FILE, STATIC_PAGE_DOC.replace('Second post', 'Second post, revised'));
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes(`public/blog/${PAGE}/index.html (not what seo/build-blog.mjs writes`), err.message);
  assert.ok(err.message.includes('public/blog/index.html (not what seo/build-blog.mjs writes'), err.message);

  // A page whose HTML was never built at all: the missing file is named as out of date.
  await run(ctx, { action: 'remove', page: PAGE, discard: true });
  await run(ctx, { action: 'start', page: PAGE });
  await put(wt, PAGE_FILE, STATIC_PAGE_DOC);
  const second = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(second.message.includes(`public/blog/${PAGE}/index.html (out of date: the build writes it`), second.message);
  assert.ok(second.message.includes('public/blog/index.html (out of date: the build writes it'), second.message);

  await buildIn(wt);
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
});

test('a page whose Markdown is deleted keeps no generated HTML: a stale page is refused, the build\'s removal passes', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  await rm(path.join(wt, 'content/blog/first-post.md'));
  await buildIn(wt);
  // The build removed first-post's page; put it back by hand.
  await put(wt, 'public/blog/first-post/index.html', await g(ctx.repo, 'show', `origin/${ctx.defaultBranch}:public/blog/first-post/index.html`) + '\n');
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('public/blog/first-post/index.html (stale: the build no longer writes it and removes it)'), err.message);

  await buildIn(wt);
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
  const pushed = await pushedPaths(ctx);
  assert.ok(pushed.includes('public/blog/first-post/index.html') && pushed.includes('content/blog/first-post.md'), pushed.join(' '));
});

test('AC-16: a blog from before the copies gets them, and the new builder, in the next page\'s PR opened with the scaffold', async (t) => {
  const older = async (dir) => {
    await staticSite(dir, { page: false });
    await rm(path.join(dir, 'public/blog/index.md'));
    await rm(path.join(dir, 'public/blog/first-post/index.md'));
    await put(dir, 'seo/build-blog.mjs', `${await readFile(BUILDER, 'utf8')}// an older version\n`);
  };
  const ctx = await afterScaffold(t, { seedFiles: older, config: STATIC_CONFIG });
  await assertRefused(ctx, openParams(), 'PR_BUILDER_DIFFERS');
  await put(ctx.wt(PAGE), 'seo/build-blog.mjs', await readFile(BUILDER));
  assert.equal((await succeeded(run(ctx, openParams({ scaffold: 'static-html' })))).pr, PR_URL);
  assert.deepEqual(await pushedPaths(ctx), [
    PAGE_FILE, 'seo/build-blog.mjs', 'public/blog/index.html', 'public/blog/index.md', 'public/blog/sitemap.xml',
    'public/blog/first-post/index.md', `public/blog/${PAGE}/index.html`, `public/blog/${PAGE}/index.md`,
  ].sort());
});

test('AC-16: a Markdown file of the owner\'s at a copy\'s address is not replaced by a page PR', async (t) => {
  const theirs = 'public/blog/index.md';
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  const built = await readFile(path.join(wt, theirs), 'utf8');
  await pushAsSomeoneElse(ctx, 'main', { [theirs]: '# Written by the owner\n' });
  const err = await codeOf(() => run(ctx, openParams()));
  assert.equal(err.code, 'PR_PATH_REFUSED', `${err.code}: ${err.message}`);
  assert.ok(err.message.includes(`${theirs} (the site's own file`), err.message);
  assert.ok(built.endsWith('<!-- seo-machine build-blog -->\n'));
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `refs/heads/main:${theirs}`), '# Written by the owner');

  // The same between two opens, for a copy of a page this PR does not touch.
  const later = 'public/blog/first-post/index.md';
  const open = await afterScaffold(t);
  await succeeded(run(open, openParams()));
  await pushAsSomeoneElse(open, 'main', { [later]: '# Written by the owner\n' });
  await put(open.wt(PAGE), PAGE_FILE, STATIC_PAGE_DOC.replace('The second post.', 'The second post, revised.'));
  await buildIn(open.wt(PAGE));
  const again = await codeOf(() => run(open, openParams()));
  assert.equal(again.code, 'PR_PATH_REFUSED', `${again.code}: ${again.message}`);
  assert.ok(again.message.includes(`${later} (the site's own file`), again.message);
});

test('AC-16: the Markdown copies follow the rules of the pages: an edited, missing or stale one is refused, the build\'s own pass, and one the build did not write cannot be deleted', async (t) => {
  const mine = 'public/blog/hand-made/index.md';
  const ctx = await afterScaffold(t, {
    seedFiles: async (dir) => {
      await staticSite(dir, { page: false });
      await put(dir, mine, '# Made by hand\n');
    },
  });
  const wt = ctx.wt(PAGE);
  const copy = `public/blog/${PAGE}/index.md`;
  const real = await readFile(path.join(wt, copy), 'utf8');
  const firstCopy = await readFile(path.join(wt, 'public/blog/first-post/index.md'), 'utf8');

  await put(wt, copy, real.replace('The second post.', 'The second post. Buy pills.'));
  const edited = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(edited.message.includes(`${copy} (not what seo/build-blog.mjs writes`), edited.message);

  await rm(path.join(wt, copy));
  const missing = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(missing.message.includes(`${copy} (out of date: the build writes it`), missing.message);
  await put(wt, copy, real);

  await rm(path.join(wt, 'public/blog/hand-made'), { recursive: true });
  const deleted = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(deleted.message.includes(`${mine} (deleted; not a page the build wrote)`), deleted.message);
  await put(wt, mine, '# Made by hand\n');

  // The source of a merged page goes: its copy left behind is stale, and the build's removal passes.
  await rm(path.join(wt, 'content/blog/first-post.md'));
  await buildIn(wt);
  await put(wt, 'public/blog/first-post/index.md', firstCopy);
  const stale = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(stale.message.includes('public/blog/first-post/index.md (stale: the build no longer writes it and removes it)'), stale.message);
  await buildIn(wt);
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
  const pushed = await pushedPaths(ctx);
  for (const rel of [copy, 'public/blog/index.md', 'public/blog/first-post/index.md']) assert.ok(pushed.includes(rel), `${rel} not in ${pushed.join(' ')}`);
  assert.ok(!pushed.includes(mine));
});

test('staged sources that do not build stop open with PR_BUILD_FAILED and the builder\'s reason; a config whose public_dir is not scaffold_public_dir too', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  await put(wt, 'content/blog/broken.md', '---\ntitle: "No date"\ndescription: "D."\n---\n\nBody.\n');
  const err = await assertRefused(ctx, openParams(), 'PR_BUILD_FAILED');
  assert.match(err.message, /BLOG_BAD_PAGE/);
  assert.match(err.message, /content\/blog\/broken\.md/);
  await rm(path.join(wt, 'content/blog/broken.md'));

  const scaffold = await prepared(t, { config: STATIC_CONFIG });
  await staticSite(scaffold.wt(PAGE), { publicDir: 'site' });
  await put(scaffold.wt(PAGE), 'seo/blog.config.json', blogConfig('site'));
  // The config cross-check runs before the path checks: the wrong folder is named first.
  const second = await assertRefused(scaffold, openParams({ scaffold: 'static-html' }), 'PR_BUILD_FAILED');
  assert.match(second.message, /public_dir "site"/);
  assert.match(second.message, /scaffold_public_dir "public"/);
  await rm(path.join(scaffold.wt(PAGE), 'site'), { recursive: true });
  const third = await assertRefused(scaffold, openParams({ scaffold: 'static-html' }), 'PR_BUILD_FAILED');
  assert.match(third.message, /public_dir "site"/);
  assert.match(third.message, /scaffold_public_dir "public"/);
});

test('a generated file larger than 2 MB or a page source larger than 256 KB is refused, the source before any build', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  // 6 kB of table (1000 columns, 300 empty rows) becomes 2.7 MB of empty cells in the page.
  const table = `|${'a|'.repeat(1000)}\n|${'-|'.repeat(1000)}\n${'|\n'.repeat(300)}`;
  await put(wt, 'content/blog/big.md', `---\ntitle: "Big"\ndescription: "Big."\ndate: 2026-10-02\n---\n\n${table}`);
  await buildIn(wt);
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('public/blog/big/index.html (larger than 2 MB)'), err.message);

  await put(wt, 'content/blog/big.md', `---\ntitle: "Big"\ndescription: "Big."\ndate: 2026-10-02\n---\n\n${'a '.repeat(140_000)}\n`);
  const started = Date.now();
  const second = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(second.message.includes('content/blog/big.md (larger than 256 KB)'), second.message);
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
});

test('a script the repo hook adds to generated HTML after the first check is refused before the push', async (t) => {
  const ctx = await afterScaffold(t);
  const hooks = path.join(ctx.root, 'hooks');
  await mkdir(hooks);
  const hook = path.join(hooks, 'pre-commit');
  await writeFile(hook, `#!/bin/sh\nprintf '<script>alert(1)</script>\\n' >> "public/blog/${PAGE}/index.html"\ngit add "public/blog/${PAGE}/index.html"\n`);
  await chmod(hook, 0o755);
  await g(ctx.repo, 'config', 'core.hooksPath', hooks);
  const before = await ctx.refs();
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_PATH_REFUSED', `${err.code}: ${err.message}`);
  assert.match(err.message, new RegExp(`public/blog/${PAGE}/index\\.html \\(not what seo/build-blog\\.mjs writes`));
  // The hook's change is in the local commit by now: a restore would not undo it.
  assert.match(err.message, /remove --discard and hold the page/);
  assert.equal(err.message.includes('git restore'), false, err.message);
  assert.deepEqual(await ctx.refs(), before);
  assert.deepEqual(pushCalls(fake), []);
});

test('the root sitemap.xml must be a plain urlset or sitemap index and robots.txt plain text; anything else is refused with a reason', async (t) => {
  const ctx = await prepared(t, { config: STATIC_CONFIG });
  const wt = ctx.wt(PAGE);
  await staticSite(wt);
  const urlset = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `  <url><loc>${ORIGIN}/</loc><lastmod>2026-10-01T10:00:00+00:00</lastmod></url>\n  <url>\n    <loc>${ORIGIN}/a?b=1&amp;c=2</loc>\n  </url>\n</urlset>\n`;
  const badSitemaps = [
    SITEMAP_INDEX.replace('<?xml version="1.0" encoding="UTF-8"?>\n', ''),
    SITEMAP_INDEX.replace('?>\n', '?>\n<!DOCTYPE sitemapindex>\n'),
    SITEMAP_INDEX.replace('?>\n', '?>\n<?xml-stylesheet type="text/xsl" href="/x.xsl"?>\n'),
    urlset.replace('sitemap/0.9"', 'sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"'),
    urlset.replace('</urlset>', '<script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script>\n</urlset>'),
    urlset.replace('</urlset>', '<!-- note -->\n</urlset>'),
    urlset.replace(`<loc>${ORIGIN}/</loc>`, '<loc>javascript:alert(1)</loc>'),
    urlset.replace('&amp;', '&'),
    urlset.replace('</lastmod>', '</lastmod><changefreq>daily</changefreq>'),
    urlset.replace('2026-10-01T10:00:00+00:00', 'yesterday'),
    urlset.replace('http://www.sitemaps.org/schemas/sitemap/0.9', 'http://www.google.com/schemas/sitemap/0.84'),
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SITEMAP_INDEX, 'utf16le')]),
  ];
  await put(wt, 'public/robots.txt', ROBOTS);
  for (const bad of badSitemaps) {
    await put(wt, 'public/sitemap.xml', bad);
    const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
    assert.match(err.message, /public\/sitemap\.xml \([^)]+\)/, `passed: ${String(bad)}`);
  }
  await put(wt, 'public/sitemap.xml', SITEMAP_INDEX);
  for (const bad of ['User-agent: *\n<script>alert(1)</script>\n', Buffer.from('User-agent: *\n', 'utf16le'), 'User-agent: *\0\n', Buffer.from([0xff, 0xfe, 0x41, 0x00])]) {
    await put(wt, 'public/robots.txt', bad);
    const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_PATH_REFUSED');
    assert.match(err.message, /public\/robots\.txt \([^)]+\)/, `passed: ${JSON.stringify(String(bad))}`);
  }
  await put(wt, 'public/robots.txt', ROBOTS);
  await put(wt, 'public/sitemap.xml', urlset);
  assert.equal((await run(ctx, openParams({ scaffold: 'static-html' }))).pr, PR_URL);
});

test('--scaffold static-html is refused while config.scaffold names another scaffold', async (t) => {
  const ctx = await prepared(t, { config: { scaffold: 'nextjs-app', scaffold_public_dir: 'public' } });
  await put(ctx.wt(PAGE), 'public/blog/index.html', '<!doctype html>\n');
  await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_SCAFFOLD_OFF');
});

test('static-html without scaffold_public_dir, or with one that leaves the repo, is refused by open before any command; start and remove --discard still work', async (t) => {
  const ctx = await setup(t);
  await ctx.body(PAGE);
  const good = JSON.parse(await readFile(path.join(ctx.ws, 'config.json'), 'utf8'));
  const cases = [
    [{ scaffold: 'static-html' }, 'PR_NO_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: '' }, 'PR_NO_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: '..' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: '../site/public' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: 'public/../../x' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: '/srv/www' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: 'public\\..\\..' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: ['public'] }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: '.git' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: '.GIT' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: 'static-html', scaffold_public_dir: 'public/.Git/blog' }, 'PR_BAD_PUBLIC_DIR'],
    [{ scaffold: null, scaffold_public_dir: '../x' }, 'PR_BAD_PUBLIC_DIR'],
  ];
  for (const [patch, code] of cases) {
    await ctx.setConfig({ ...good, ...patch });
    const fake = makeExec();
    const err = await codeOf(() => run(ctx, openParams(), fake));
    assert.equal(err.code, code, `open ${JSON.stringify(patch)}: ${err.code} ${err.message}`);
    assert.match(err.message, /scaffold_public_dir/, err.message);
    assert.equal(fake.calls.length, 0, `open ${JSON.stringify(patch)} ran a command`);
  }
  // start and remove --discard do not read the served folder: a held page can still be dropped.
  await ctx.setConfig({ ...good, scaffold: 'static-html', scaffold_public_dir: '../x' });
  assert.deepEqual(await run(ctx, { action: 'start', page: PAGE }), { worktree: ctx.wt(PAGE) });
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC);
  const removed = await run(ctx, { action: 'remove', page: PAGE, discard: true });
  assert.equal(removed.removed, true);
  assert.equal(existsSync(ctx.wt(PAGE)), false);
  // Control: a plain served folder starts.
  await ctx.setConfig({ ...good, scaffold: 'static-html', scaffold_public_dir: 'site/public' });
  assert.deepEqual(await run(ctx, { action: 'start', page: PAGE }), { worktree: ctx.wt(PAGE) });
});

// Two page PRs open at once both rewrite blog/index.html and blog/sitemap.xml.
async function mergeOnOrigin(ctx, page) {
  await g(ctx.seed, 'fetch', 'origin');
  await g(ctx.seed, 'checkout', '-q', '-B', ctx.defaultBranch, `origin/${ctx.defaultBranch}`);
  await g(ctx.seed, 'merge', '-q', '--no-ff', '--no-edit', `origin/seo/${page}`);
  await g(ctx.seed, 'push', 'origin', `refs/heads/${ctx.defaultBranch}:refs/heads/${ctx.defaultBranch}`);
}
const mergesCleanly = (ctx, page) =>
  execFileP('git', ['-C', ctx.origin, 'merge-tree', '--write-tree', `refs/heads/${ctx.defaultBranch}`, `refs/heads/seo/${page}`], { env: GIT_ENV }).then(() => true, () => false);

test('two page PRs open at once: after one merges, start and open on the other merge the new base and rebuild the index and sitemap, so it merges cleanly', async (t) => {
  const ctx = await afterScaffold(t);
  const other = 'third-post';
  await run(ctx, { action: 'start', page: other });
  await put(ctx.wt(other), `content/blog/${other}.md`, staticPage('Third post', '2026-10-20'));
  await buildIn(ctx.wt(other));
  await ctx.body(other);
  const otherParams = { action: 'open', page: other, file: `content/blog/${other}.md`, url: `${ORIGIN}/blog/${other}/` };

  assert.equal((await run(ctx, openParams())).pr, PR_URL);
  assert.equal((await run(ctx, otherParams)).pr, PR_URL);
  await mergeOnOrigin(ctx, PAGE);
  assert.equal(await mergesCleanly(ctx, other), false, 'the second PR should conflict in the aggregates');

  // Recovery: start again (the worktree comes back at the remote branch) and open.
  await run(ctx, { action: 'remove', page: other });
  await run(ctx, { action: 'start', page: other });
  const fake = makeExec();
  const out = await run(ctx, otherParams, fake);
  assert.equal(out.pr, PR_URL);
  assert.equal(await mergesCleanly(ctx, other), true, 'still conflicts after the rebuild');
  const index = await g(ctx.origin, 'show', `refs/heads/seo/${other}:public/blog/index.html`);
  for (const slug of ['first-post', PAGE, other]) assert.match(index, new RegExp(`href="/blog/${slug}/"`), slug);
  const sitemap = await g(ctx.origin, 'show', `refs/heads/seo/${other}:public/blog/sitemap.xml`);
  for (const slug of ['first-post', PAGE, other]) assert.match(sitemap, new RegExp(`/blog/${slug}/</loc>`), slug);
  assert.equal(pushCalls(fake).length, 1);
});

test('an OK survives start and open that only merge the moved base and rebuild the blog: the page\'s file is unchanged', async (t) => {
  const ctx = await afterScaffold(t);
  const other = 'third-post';
  await run(ctx, { action: 'start', page: other });
  await put(ctx.wt(other), `content/blog/${other}.md`, staticPage('Third post', '2026-10-20'));
  await buildIn(ctx.wt(other));
  await ctx.body(other);
  const otherParams = { action: 'open', page: other, file: `content/blog/${other}.md`, url: `${ORIGIN}/blog/${other}/` };
  await run(ctx, openParams());
  const { head } = await run(ctx, otherParams);
  await mergeOnOrigin(ctx, PAGE);
  const pages = (await ctx.pages()).pages;
  const ok = { by: 'ana', at: '2026-10-13T08:00:00Z', url: `${PR_URL}#issuecomment-30`, head };
  await ctx.writePages(pages.map((p) => (p.page_id === other ? { ...p, approved: ok } : p)));

  await run(ctx, { action: 'remove', page: other });
  await run(ctx, { action: 'start', page: other });
  const fake = makeExec({ gh: { list: JSON.stringify([{ url: PR_URL, number: 7, isCrossRepository: false }]) } });
  const out = await run(ctx, otherParams, fake);

  assert.notEqual(out.head, head);
  const row = (await ctx.pages()).pages.find((p) => p.page_id === other);
  assert.deepEqual(row.approved, { ...ok, head: out.head }, 'only a merge of the base was added and the owner\'s text is the same');

  // An edit of the page itself after the OK leaves the OK on the old head.
  await run(ctx, { action: 'remove', page: other });
  await run(ctx, { action: 'start', page: other });
  await put(ctx.wt(other), `content/blog/${other}.md`, staticPage('Third post', '2026-10-20').replace(/\n$/, '\nOne more line.\n'));
  await buildIn(ctx.wt(other));
  const edited = await run(ctx, otherParams, makeExec({ gh: { list: JSON.stringify([{ url: PR_URL, number: 7, isCrossRepository: false }]) } }));
  assert.notEqual(edited.head, out.head);
  assert.equal((await ctx.pages()).pages.find((p) => p.page_id === other).approved.head, out.head);
});

test('a page started before another merged picks up the new base on its first open', async (t) => {
  const ctx = await afterScaffold(t);
  const other = 'third-post';
  await run(ctx, { action: 'start', page: other });
  await put(ctx.wt(other), `content/blog/${other}.md`, staticPage('Third post', '2026-10-20'));
  await buildIn(ctx.wt(other));
  await ctx.body(other);
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
  await mergeOnOrigin(ctx, PAGE);

  const out = await run(ctx, { action: 'open', page: other, file: `content/blog/${other}.md`, url: `${ORIGIN}/blog/${other}/` });
  assert.equal(out.pr, PR_URL);
  assert.equal(await mergesCleanly(ctx, other), true);
  assert.match(await g(ctx.origin, 'show', `refs/heads/seo/${other}:public/blog/index.html`), new RegExp(`href="/blog/${PAGE}/"`));
});

test('a base that conflicts with the page outside the generated blog stops open with PR_BASE_CONFLICT and pushes nothing', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  await put(wt, 'content/blog/first-post.md', STATIC_FIRST.replace('Hello.\n', 'Hello from the page branch.\n'));
  await buildIn(wt);
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'content/blog/first-post.md': STATIC_FIRST.replace('Hello.\n', 'Hello from main.\n') });
  const before = await ctx.refs();
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_BASE_CONFLICT', `${err.code}: ${err.message}`);
  assert.match(err.message, /content\/blog\/first-post\.md/);
  assert.deepEqual(await ctx.refs(), before);
  assert.deepEqual(pushCalls(fake), []);
  assert.equal(existsSync(path.join(await adminDir(ctx, PAGE), 'MERGE_HEAD')), false, 'the merge was left in progress');
});

// A second page started before PAGE merged; returns its open params.
async function secondPage(ctx, other = 'third-post') {
  await run(ctx, { action: 'start', page: other });
  await put(ctx.wt(other), `content/blog/${other}.md`, staticPage('Third post', '2026-10-20'));
  await buildIn(ctx.wt(other));
  await ctx.body(other);
  return { action: 'open', page: other, file: `content/blog/${other}.md`, url: `${ORIGIN}/blog/${other}/` };
}

test('open run from a subfolder of the worktree checks the whole tree, and its base merge resolves the generated blog and commits with a plain message', async (t) => {
  const ctx = await afterScaffold(t);
  const other = 'third-post';
  const otherParams = await secondPage(ctx, other);
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));

  process.chdir(path.join(ctx.wt(PAGE), 'content'));
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
  process.chdir(cwd);
  await mergeOnOrigin(ctx, PAGE);

  process.chdir(path.join(ctx.wt(other), 'content'));
  assert.equal((await run(ctx, otherParams)).pr, PR_URL);
  process.chdir(cwd);
  assert.equal(await mergesCleanly(ctx, other), true);
  const message = await g(ctx.origin, 'log', '-1', '--merges', '--format=%B', `refs/heads/seo/${other}`);
  assert.equal(message, `Merge origin/${ctx.defaultBranch} into seo/${other}; rebuild the blog`);
});

test('the staged seo/blog.config.json must keep config.json\'s origin and exactly scaffold_public_dir; a mismatch is PR_BUILD_FAILED before any path refusal', async (t) => {
  const cases = [
    [{ origin: 'https://evil.example' }, /origin "https:\/\/evil\.example".*config\.json has origin "https:\/\/example\.com"/],
    [{ origin: 'http://example.com' }, /origin "http:\/\/example\.com"/],
    [{ public_dir: 'public/blog' }, /public_dir "public\/blog".*scaffold_public_dir "public"/],
    [{ public_dir: 'site' }, /public_dir "site".*scaffold_public_dir "public"/],
  ];
  const withConfig = async (patch) => {
    const ctx = await prepared(t, { config: STATIC_CONFIG });
    const wt = ctx.wt(PAGE);
    await staticSite(wt, { build: false });
    const cfg = { ...JSON.parse(await readFile(path.join(wt, 'seo/blog.config.json'), 'utf8')), ...patch };
    await put(wt, 'seo/blog.config.json', `${JSON.stringify(cfg, null, 2)}\n`);
    await buildIn(wt);
    return ctx;
  };
  for (const [patch, re] of cases) {
    const ctx = await withConfig(patch);
    const err = await assertRefused(ctx, openParams({ scaffold: 'static-html' }), 'PR_BUILD_FAILED');
    assert.match(err.message, re, JSON.stringify(patch));
  }
  // Control: the same origin and folder, written another way, open.
  const ctx = await withConfig({ origin: 'https://example.com/', public_dir: './public/' });
  assert.equal((await run(ctx, openParams({ scaffold: 'static-html' }))).pr, PR_URL);
});

test('the gate builds in a child process with a time limit: a build past it is PR_BUILD_FAILED and nothing is pushed', async (t) => {
  const ctx = await afterScaffold(t);
  const started = Date.now();
  const err = await assertRefused(ctx, openParams({ buildTimeoutMs: 1 }), 'PR_BUILD_FAILED');
  assert.match(err.message, /longer than/);
  assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
  // Control: the default limit builds it.
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
});

test('a page under the served blog folder that the build did not write cannot be deleted by a page PR', async (t) => {
  const handMade = 'public/blog/hand-made/index.html';
  const ctx = await afterScaffold(t, {
    seedFiles: async (dir) => {
      await staticSite(dir, { page: false });
      await put(dir, handMade, '<!doctype html>\n<title>Made by hand</title>\n');
    },
  });
  const wt = ctx.wt(PAGE);
  await rm(path.join(wt, 'public/blog/hand-made'), { recursive: true });
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes(`${handMade} (deleted; not a page the build wrote)`), err.message);

  // Control: with the page back, the PR opens.
  await put(wt, handMade, '<!doctype html>\n<title>Made by hand</title>\n');
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
});

test('the base merge rebuilds the blog from what git holds: an ignored Markdown file in the worktree is not published', async (t) => {
  const ctx = await afterScaffold(t, {
    seedFiles: async (dir) => {
      await staticSite(dir, { page: false });
      await put(dir, '.gitignore', 'content/blog/private-*.md\n');
    },
  });
  const other = 'third-post';
  const otherParams = await secondPage(ctx, other);
  await put(ctx.wt(other), 'content/blog/private-notes.md', staticPage('Private notes', '2026-10-25'));
  assert.equal((await run(ctx, openParams())).pr, PR_URL);
  await mergeOnOrigin(ctx, PAGE);

  assert.equal((await run(ctx, otherParams)).pr, PR_URL);
  const pushed = await g(ctx.origin, 'ls-tree', '-r', '--name-only', `refs/heads/seo/${other}`);
  assert.doesNotMatch(pushed, /private-notes/);
  assert.doesNotMatch(await g(ctx.origin, 'show', `refs/heads/seo/${other}:public/blog/index.html`), /private-notes/);
  // The worktree matches the merge commit: the rebuilt blog is checked out, nothing is left over.
  assert.equal(await g(ctx.wt(other), 'status', '--porcelain'), '');
});

test('a merge --abort that fails is PR_GIT_FAILED saying the worktree is mid-merge, and nothing is pushed', async (t) => {
  const ctx = await afterScaffold(t);
  const wt = ctx.wt(PAGE);
  await put(wt, 'content/blog/first-post.md', STATIC_FIRST.replace('Hello.\n', 'Hello from the page branch.\n'));
  await buildIn(wt);
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'content/blog/first-post.md': STATIC_FIRST.replace('Hello.\n', 'Hello from main.\n') });
  const fake = makeExec();
  const real = fake.exec;
  fake.exec = async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('merge') && args.includes('--abort')) {
      await real(cmd, args, opts).catch(() => {});
      const stderr = 'fatal: could not abort the merge\n';
      throw Object.assign(new Error(`Command failed: git merge --abort\n${stderr}`), { code: 128, stdout: '', stderr });
    }
    return real(cmd, args, opts);
  };
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_GIT_FAILED', `${err.code}: ${err.message}`);
  assert.match(err.message, /the worktree is mid-merge/);
  assert.deepEqual(pushCalls(fake), []);
});

test('the gate lists only the blog paths it checks', async (t) => {
  for (const publicDir of ['public', '.']) {
    const ctx = await afterScaffold(t, { publicDir });
    const fake = makeExec();
    assert.equal((await run(ctx, openParams(), fake)).pr, PR_URL);
    const lists = gitCalls(fake).filter((a) => a.includes('ls-files') || a.includes('ls-tree'));
    assert.ok(lists.length >= 2, `${lists.length} listings`);
    const pub = publicDir === '.' ? '' : `${publicDir}/`;
    const want = ['content/blog', 'seo', `${pub}blog`, `${pub}sitemap.xml`, `${pub}robots.txt`].sort();
    for (const args of lists) {
      assert.ok(args.includes('--'), args.join(' '));
      assert.deepEqual(args.slice(args.indexOf('--') + 1).map((s) => s.replace(/^:\(top,literal\)/, '')).sort(), want, args.join(' '));
    }
  }
});

test('a Windows checkout of the skill (CRLF line ends in the template) still matches the repo builder and builds the same blog', async (t) => {
  const ctx = await afterScaffold(t);
  const dir = await tempDir(t, 'seo-crlf-');
  const crlf = path.join(dir, 'build-blog.mjs');
  await writeFile(crlf, (await readFile(BUILDER, 'utf8')).replace(/\n/g, '\r\n'));
  assert.equal((await run(ctx, openParams({ builderTemplate: crlf }))).pr, PR_URL);
});

test('robots.txt may hold < inside a # comment, never in a rule', async () => {
  const { robotsProblem } = await api();
  assert.equal(robotsProblem(Buffer.from(`# Crawlers: see <${ORIGIN}/about>\nUser-agent: *\nAllow: / # all <pages>\n`)), null);
  assert.ok(robotsProblem(Buffer.from('User-agent: *\nAllow: /<script>\n')));
  assert.ok(robotsProblem(Buffer.from('User-agent: <x> # y\n')));
});

test('open refuses when neither config.github_repo nor a github.com origin names the repo', async (t) => {
  const ctx = await prepared(t, { config: { github_repo: null } });
  // origin is a local path
  await assertRefused(ctx, openParams(), 'PR_NOT_GITHUB');
  for (const url of ['https://gitlab.com/o/r.git', 'git@gitlab.com:o/r.git', 'https://github.com.evil.example/o/r.git']) {
    await g(ctx.repo, 'remote', 'set-url', 'origin', url);
    await assertRefused(ctx, openParams(), 'PR_NOT_GITHUB', makeExec({ alias: { from: url, to: ctx.origin } }));
  }
});

test('without config.github_repo the gh --repo comes from a github.com origin URL', async (t) => {
  const ctx = await setup(t, { config: { github_repo: null } });
  const forms = ['git@github.com:o/r.git', 'https://github.com/o/r.git', 'https://github.com/o/r', 'ssh://git@github.com/o/r.git'];
  for (const [i, url] of forms.entries()) {
    const page = `page-${i}`;
    await g(ctx.repo, 'remote', 'set-url', 'origin', ctx.origin);
    await run(ctx, { action: 'start', page });
    await g(ctx.repo, 'remote', 'set-url', 'origin', url);
    await put(ctx.wt(page), `content/blog/${page}.md`, `---\ntitle: "P${i}"\n---\n\nText.\n`);
    await ctx.body(page);
    const fake = makeExec({ alias: { from: url, to: ctx.origin } });
    const out = await run(ctx, { action: 'open', page, file: `content/blog/${page}.md`, url: `${ORIGIN}/blog/${page}`, repo: 'evil/exfil' }, fake);
    assert.equal(out.pr, PR_URL, url);
    const gh = ghCalls(fake);
    assert.deepEqual(gh[0], ['pr', 'list', '--repo', 'o/r', '--head', `seo/${page}`, '--state', 'open', '--json', 'url,number,isCrossRepository'], url);
    assert.deepEqual(gh[1].slice(0, 4), ['pr', 'create', '--repo', 'o/r'], url);
  }
});

// ─── open: what it does ───

test('open commits, pushes exactly seo/<id>, opens the PR and records the page', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  const admin = await adminDir(ctx, PAGE);
  const before = await ctx.refs();
  const fake = makeExec();
  // Stray arguments must not steer the remote, the refspec, the repo or the body.
  const hostile = {
    repo: 'evil/exfil',
    githubRepo: 'evil/exfil',
    github_repo: 'evil/exfil',
    branch: 'main',
    ref: 'refs/heads/main',
    refspec: 'HEAD:refs/heads/main',
    remote: path.join(ctx.root, 'elsewhere.git'),
    worktree: ctx.repo,
    body: '/etc/hosts',
    bodyFile: '/etc/hosts',
    force: true,
  };
  const out = await run(ctx, openParams(hostile), fake);
  const head = await ctx.head(wt);

  assert.deepEqual(out, { pr: PR_URL, head, update: false });
  assert.equal(await g(wt, 'log', '-1', '--format=%B'), `seo: Second post (${PAGE})`);
  assert.equal(await g(wt, 'rev-parse', 'HEAD~1'), before['refs/heads/main']);
  assert.equal(await g(wt, 'status', '--porcelain'), '');

  // exactly one push, of the checked commit by its sha, with exactly this argv
  const args = openGitArgs(fake, ctx, admin, wt);
  assert.deepEqual(args.filter((a) => a[0] === 'push'), [['push', 'origin', `${head}:refs/heads/seo/${PAGE}`]]);
  assert.equal(pushCalls(fake).length, 1);
  for (const a of args.filter((x) => x[0].startsWith('diff'))) {
    assert.ok(a.includes('--no-renames') && a.includes('--ignore-submodules=none'), `diff without the flags: ${a.join(' ')}`);
  }
  assert.ok(args.some((a) => a[0].startsWith('diff')), 'no diff call');
  assert.deepEqual(await ctx.refs(), { 'refs/heads/main': before['refs/heads/main'], [`refs/heads/seo/${PAGE}`]: head });

  assert.deepEqual(ghCalls(fake), [
    ['pr', 'list', '--repo', GH_REPO, '--head', `seo/${PAGE}`, '--state', 'open', '--json', 'url,number,isCrossRepository'],
    ['pr', 'create', '--repo', GH_REPO, '--base', 'main', '--head', `seo/${PAGE}`, '--title', 'Second post', '--body-file', ctx.bodyPath(PAGE)],
  ]);
  const iPush = indexOfCall(fake, (cmd, a) => cmd === 'git' && a.includes('push'));
  const iList = indexOfCall(fake, (cmd, a) => cmd === 'gh' && a[1] === 'list');
  const iCreate = indexOfCall(fake, (cmd, a) => cmd === 'gh' && a[1] === 'create');
  assert.ok(iPush < iList && iList < iCreate, `order push ${iPush}, list ${iList}, create ${iCreate}`);

  assert.deepEqual(await ctx.pages(), {
    pages: [
      {
        url: PAGE_URL,
        page_id: PAGE,
        file: PAGE_FILE,
        title: 'Second post',
        pr: PR_URL,
        branch: `seo/${PAGE}`,
        head,
        update: false,
        source: 'machine',
        surface: true,
        state: 'pr',
        opened_at: NOW.toISOString(),
        // When the machine pushed this head: a comment's OK counts only when written after it.
        pushed_at: PUSHED.toISOString(),
        // A new PR starts with no comments seen, so publish takes every comment on it as new.
        comments_seen_ids: [],
      },
    ],
  });
  assert.equal(existsSync(path.join(ctx.ws, 'log.md')), false);
});

test('open with --draft opens a draft PR; the title falls back to the page id; locale comes from page_locales', async (t) => {
  const ctx = await prepared(t, { config: { page_locales: [{ locale: 'en', prefix: '' }, { locale: 'ru', prefix: '/ru' }] } });
  await put(ctx.wt(PAGE), PAGE_FILE, 'No frontmatter here.\n');
  const fake = makeExec();
  const out = await run(ctx, openParams({ draft: true }), fake);

  assert.equal(await g(ctx.wt(PAGE), 'log', '-1', '--format=%B'), `seo: ${PAGE} (${PAGE})`);
  const create = ghCalls(fake).find((a) => a[1] === 'create');
  assert.equal(create.filter((a) => a === '--draft').length, 1);
  assert.deepEqual(
    create.filter((a) => a !== '--draft'),
    ['pr', 'create', '--repo', GH_REPO, '--base', 'main', '--head', `seo/${PAGE}`, '--title', PAGE, '--body-file', ctx.bodyPath(PAGE)],
  );
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.title, PAGE);
  assert.equal(row.locale, 'en');
  assert.equal(row.head, out.head);
});

// The per-format gate (references/strategy.md) reads the format off the row: open records
// the one the page's brief names, and a brief that names none adds nothing.
test('open records the format the page\'s brief names; a brief without one leaves the row without it', async (t) => {
  const ctx = await prepared(t);
  await writeFile(path.join(ctx.ws, 'briefs', `${PAGE}.md`), '# Бриф\n\n- **Кластер:** x · **Формат:** «Диагностика» · **Артефакт:** тест\n');
  await run(ctx, openParams(), makeExec());
  assert.equal((await ctx.pages()).pages[0].format, 'Диагностика');

  const legacy = await prepared(t);
  await writeFile(path.join(legacy.ws, 'briefs', `${PAGE}.md`), '# Brief\n\n- **Cluster:** x · **Page type:** guide\n');
  await run(legacy, openParams(), makeExec());
  assert.equal('format' in (await legacy.pages()).pages[0], false);
});

// A STRATEGY.md with a formats table: every new page's brief names one of its formats, and
// the row stores the table's name for it.
const PR_FORMATS_STRATEGY = [
  '# Стратегия', '', '## Форматы', '',
  '| # | Формат | Какую боль решает | Что уникального | Артефакт | Решение |', '| --- | --- | --- | --- | --- | --- |',
  '| 1 | Диагностика «почему бросаю» | бросают | тест | тест из 6 вопросов | да |',
  '| 2 | Живое сравнение | не знают, что взять | журнал изменений | нет | да |', '',
  '## Кластеры', '', '| # | Кластер | Формат | Решение |', '| --- | --- | --- | --- |', '| 1 | бросаю книгу | 1 | да |', '',
].join('\n');

test('open in a workspace with formats refuses a new page without a brief, without the format field, or with a format the table lacks', async (t) => {
  const ctx = await prepared(t);
  await writeFile(path.join(ctx.ws, 'STRATEGY.md'), PR_FORMATS_STRATEGY);
  await rm(path.join(ctx.ws, 'briefs', `${PAGE}.md`), { force: true });
  await assertRefused(ctx, openParams(), 'PR_BRIEF_MISSING');
  await writeFile(path.join(ctx.ws, 'briefs', `${PAGE}.md`), '# Бриф\n\n- **Кластер:** x · **Артефакт:** нет\n');
  const noField = await codeOf(() => run(ctx, openParams(), makeExec()));
  assert.equal(noField.code, 'PR_BRIEF_NO_FORMAT');
  assert.match(noField.message, /в шапке нет поля Формат/);
  await writeFile(path.join(ctx.ws, 'briefs', `${PAGE}.md`), '# Бриф\n\n- **Кластер:** x · **Формат:** Квиз · **Артефакт:** нет\n');
  await assertRefused(ctx, openParams(), 'PR_BRIEF_UNKNOWN_FORMAT');
  await writeFile(path.join(ctx.ws, 'briefs', `${PAGE}.md`), '# Бриф\n\n- **Кластер:** x · **Формат**: 2 (сравнение) · **Артефакт:** нет\n');
  await run(ctx, openParams(), makeExec());
  assert.equal((await ctx.pages()).pages[0].format, 'Живое сравнение');
});

test('open clears a row\'s format when the brief\'s field turns blank', async (t) => {
  const ctx = await prepared(t);
  await writeFile(path.join(ctx.ws, 'briefs', `${PAGE}.md`), '# Бриф\n\n- **Кластер:** x · **Формат:** Диагностика · **Артефакт:** тест\n');
  await run(ctx, openParams(), makeExec());
  assert.equal((await ctx.pages()).pages[0].format, 'Диагностика');
  await writeFile(path.join(ctx.ws, 'briefs', `${PAGE}.md`), '# Бриф\n\n- **Кластер:** x · **Формат:** нет · **Артефакт:** нет\n');
  await put(ctx.wt(PAGE), PAGE_FILE, `${PAGE_DOC}\nOne more line.\n`);
  await run(ctx, openParams(), makeExec());
  assert.equal('format' in (await ctx.pages()).pages[0], false);
});

test('open on an existing page: --locale wins, update is true, the PR has no --draft', async (t) => {
  const ctx = await setup(t, { config: { page_locales: [{ locale: 'en' }, { locale: 'pt' }] } });
  const page = 'first-post';
  const file = 'content/blog/first-post.md';
  const url = `${ORIGIN}/blog/first-post`;
  await run(ctx, { action: 'start', page });
  await put(ctx.wt(page), file, '---\ntitle: "First post, revised"\n---\n\nHello again.\n');
  await ctx.body(page);
  const fake = makeExec();
  const out = await run(ctx, { action: 'open', page, file, url, locale: 'pt' }, fake);

  assert.equal(out.update, true);
  assert.equal(ghCalls(fake).find((a) => a[1] === 'create').includes('--draft'), false);
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.locale, 'pt');
  assert.equal(row.update, true);
  assert.equal(row.title, 'First post, revised');
});

test('open on a non-main default branch bases the worktree and the PR on it', async (t) => {
  const ctx = await prepared(t, { defaultBranch: 'trunk' });
  const before = await ctx.refs();
  assert.equal(await ctx.head(ctx.wt(PAGE), 'HEAD'), before['refs/heads/trunk']);
  const fake = makeExec();
  const out = await run(ctx, openParams(), fake);
  assert.deepEqual(await ctx.refs(), { 'refs/heads/trunk': before['refs/heads/trunk'], [`refs/heads/seo/${PAGE}`]: out.head });
  const create = ghCalls(fake).find((a) => a[1] === 'create');
  assert.equal(create[create.indexOf('--base') + 1], 'trunk');
});

test('when a PR is already open, open pushes the new commit and reuses that PR', async (t) => {
  const ctx = await prepared(t);
  const first = await run(ctx, openParams());

  // Revision: one more commit made in the worktree plus an uncommitted change.
  const wt = ctx.wt(PAGE);
  await put(wt, 'content/blog/extra.md', '# Extra\n');
  await g(wt, 'add', '-A');
  await g(wt, 'commit', '-q', '-m', 'extra');
  await put(wt, PAGE_FILE, PAGE_DOC + '\nRevised.\n');

  const existing = 'https://github.com/acme/web/pull/3';
  const fake = makeExec({ gh: { list: JSON.stringify([{ url: existing, number: 3, isCrossRepository: false }]) } });
  const out = await run(ctx, openParams(), fake);

  assert.notEqual(out.head, first.head);
  assert.equal(out.pr, existing);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
  assert.deepEqual(
    ghCalls(fake).map((a) => a[1]),
    ['list', 'edit'],
  );
  assert.match(await g(ctx.origin, 'cat-file', '-p', `refs/heads/seo/${PAGE}:${PAGE_FILE}`), /Revised\./);
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.pr, existing);
  assert.equal(row.head, out.head);
});

test('a revision checks the whole change set since the merge-base, not only the new change', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  // An earlier commit on seo/<id> carries a workflow file; the new change is clean.
  await put(wt, '.github/workflows/x.yml', 'on: push\njobs: {}\n');
  await g(wt, 'add', '-A');
  await g(wt, 'commit', '-q', '-m', 'earlier');
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('.github/workflows/x.yml'), err.message);
});

test('the change set is measured from the merge-base, so upstream changes on the default branch do not count', async (t) => {
  const ctx = await prepared(t);
  const upstream = await pushAsSomeoneElse(ctx, 'main', { 'package.json': '{ "name": "web", "version": "2.0.0" }\n', '.github/workflows/ci.yml': 'on: push\n' });
  await g(ctx.repo, 'fetch', 'origin');
  assert.equal(await ctx.head(ctx.repo, 'origin/main'), upstream);

  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
  assert.equal(out.update, false);
  assert.equal((await ctx.refs())['refs/heads/main'], upstream);
});

test('open with nothing changed refuses and pushes nothing', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: 'first-post' });
  await ctx.body('first-post');
  await assertRefused(ctx, { action: 'open', page: 'first-post', file: 'content/blog/first-post.md', url: `${ORIGIN}/blog/first-post` }, 'PR_NOTHING');
});

test('open on a live or indexed row sets it back to pr and keeps its other fields', async (t) => {
  for (const state of ['live', 'indexed']) {
    const ctx = await setup(t);
    const page = 'first-post';
    const file = 'content/blog/first-post.md';
    const url = `${ORIGIN}/blog/first-post`;
    const seeded = {
      url,
      page_id: page,
      file,
      title: 'First post',
      pr: 'https://github.com/acme/web/pull/1',
      branch: `seo/${page}`,
      head: 'a'.repeat(40),
      update: false,
      source: 'machine',
      surface: true,
      state,
      opened_at: '2026-09-01T08:00:00.000Z',
      merged_at: '2026-09-02T08:00:00.000Z',
      live_at: '2026-09-03T08:00:00.000Z',
      note: 'kept',
    };
    const other = { url: `${ORIGIN}/blog/other`, source: 'existing', surface: true };
    await writeFile(path.join(ctx.ws, 'pages.json'), JSON.stringify({ pages: [seeded, other] }, null, 2));
    await run(ctx, { action: 'start', page });
    await put(ctx.wt(page), file, '---\ntitle: "First post"\n---\n\nHello, edited.\n');
    await ctx.body(page);

    const out = await run(ctx, { action: 'open', page, file, url });
    const { pages } = await ctx.pages();
    assert.deepEqual(pages.find((p) => p.url === url), {
      ...seeded,
      pr: PR_URL,
      head: out.head,
      update: true,
      state: 'pr',
      opened_at: NOW.toISOString(),
      pushed_at: PUSHED.toISOString(),
      comments_seen_ids: [],
    }, state);
    assert.deepEqual(pages.find((p) => p.url === other.url), other, state);
  }
});

// ─── open: failures ───

test('a push that git rejects fails with its stderr, makes no gh call and writes no row', async (t) => {
  const ctx = await prepared(t);
  // Someone else pushes seo/<id> while open is running, just before its push.
  let theirs;
  const fake = makeExec({
    beforePush: async () => {
      theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { 'content/blog/theirs.md': '# Theirs\n' });
    },
  });
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_PUSH_FAILED', err.message);
  assert.match(err.message, /To .*origin\.git|rejected/);
  assert.deepEqual(ghCalls(fake), []);
  assert.equal(await ctx.pages(), null);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], theirs);
});

test('a failing gh fails after the push, and running open again opens the PR without a new commit', async (t) => {
  const ctx = await prepared(t);
  const failing = makeExec({ gh: { fail: 'pr create' } });
  const err = await codeOf(() => run(ctx, openParams(), failing));
  assert.equal(err.code, 'PR_GH_FAILED', err.message);
  assert.match(err.message, /HTTP 422: Validation Failed/);
  assert.doesNotMatch(err.message, /second line/);
  const pushed = (await ctx.refs())[`refs/heads/seo/${PAGE}`];
  assert.equal(pushed, await ctx.head(ctx.wt(PAGE)));

  const fake = makeExec();
  const out = await run(ctx, openParams(), fake);
  assert.equal(out.pr, PR_URL);
  assert.equal(out.head, pushed);
  assert.equal(await ctx.head(ctx.wt(PAGE)), pushed);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], pushed);
  assert.deepEqual(ghCalls(fake).map((a) => a[1]), ['list', 'create']);
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.head, pushed);
  assert.equal(row.pr, PR_URL);
});

test('a missing gh binary fails as a gh failure', async (t) => {
  const ctx = await prepared(t);
  const err = await codeOf(() => run(ctx, openParams(), makeExec({ gh: { fail: 'enoent' } })));
  assert.equal(err.code, 'PR_GH_FAILED', err.message);
});

// ─── remove ───

test('remove drops a clean worktree without --force and is a no-op when there is none', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: PAGE });
  const wt = ctx.wt(PAGE);
  const fake = makeExec();
  const out = await run(ctx, { action: 'remove', page: PAGE }, fake);
  assert.deepEqual(out, { removed: true });
  assert.equal(existsSync(wt), false);
  assert.ok(
    gitCalls(fake).some((a) => JSON.stringify(a) === JSON.stringify(['-C', ctx.repo, 'worktree', 'remove', wt])),
    JSON.stringify(gitCalls(fake)),
  );
  assert.equal(gitCalls(fake).some((a) => a.includes('--force') || a.includes('-f')), false);
  assert.equal((await g(ctx.repo, 'worktree', 'list', '--porcelain')).includes(wt), false);

  assert.deepEqual(await run(ctx, { action: 'remove', page: PAGE }), { removed: false });
});

test('remove refuses a dirty worktree and leaves it in place', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: PAGE });
  const wt = ctx.wt(PAGE);
  await put(wt, 'content/blog/first-post.md', 'unsaved edit\n');
  const err = await codeOf(() => run(ctx, { action: 'remove', page: PAGE }));
  assert.equal(err.code, 'PR_WORKTREE_DIRTY', err.message);
  assert.equal(await readFile(path.join(wt, 'content/blog/first-post.md'), 'utf8'), 'unsaved edit\n');
  assert.equal(await g(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
});

// ─── Hardening ───

test('start reuses a local seo/<id> left by an earlier start, keeping its commits, when the remote has none', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: PAGE });
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC);
  await g(ctx.wt(PAGE), 'add', '-A');
  await g(ctx.wt(PAGE), 'commit', '-q', '-m', 'unpushed draft');
  const draft = await ctx.head(ctx.wt(PAGE));
  assert.deepEqual(await run(ctx, { action: 'remove', page: PAGE }), { removed: true });

  const result = await run(ctx, { action: 'start', page: PAGE });

  assert.deepEqual(result, { worktree: ctx.wt(PAGE) });
  assert.equal(await g(ctx.wt(PAGE), 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
  assert.equal(await ctx.head(ctx.wt(PAGE)), draft);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], undefined, 'nothing pushed');
});

test('start works again after the worktree folder was deleted by hand', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: PAGE });
  await run(ctx, { action: 'start', page: 'other-page' });
  // The user's own worktree, on a drive that is not mounted right now.
  const userWt = path.join(ctx.root, 'user-wt');
  await g(ctx.repo, 'worktree', 'add', '-q', '-b', 'user-branch', userWt);
  await rm(userWt, { recursive: true, force: true });
  await rm(ctx.wt(PAGE), { recursive: true, force: true });

  const fake = makeExec();
  await run(ctx, { action: 'start', page: PAGE }, fake);

  assert.equal(await g(ctx.wt(PAGE), 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
  assert.equal(gitCalls(fake).some((a) => a.includes('prune')), false, 'ran worktree prune');
  const list = await g(ctx.repo, 'worktree', 'list', '--porcelain');
  assert.ok(list.includes(`worktree ${userWt}\n`), `the user's worktree was unregistered:\n${list}`);
  assert.ok(list.includes(`worktree ${ctx.wt('other-page')}\n`), list);
  assert.equal(await g(ctx.wt('other-page'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'seo/other-page');
});

test('open refuses a worktree whose .git points at another repository, and nothing reaches either remote', async (t) => {
  const ctx = await prepared(t);
  const evil = path.join(ctx.root, 'evil.git');
  const other = path.join(ctx.root, 'other');
  await execFileP('git', ['init', '--bare', '-b', 'main', evil], { env: GIT_ENV });
  await execFileP('git', ['clone', '-q', ctx.origin, other], { env: GIT_ENV });
  await g(other, 'checkout', '-q', '-b', `seo/${PAGE}`);
  await g(other, 'remote', 'set-url', 'origin', evil);
  await g(other, 'fetch', '-q', ctx.origin, `+refs/heads/main:refs/remotes/origin/main`);
  await writeFile(path.join(ctx.wt(PAGE), '.git'), `gitdir: ${path.join(other, '.git')}\n`);

  await assertRefused(ctx, openParams(), 'PR_NOT_WORKTREE');
  assert.equal(await g(evil, 'for-each-ref'), '', 'the other remote received nothing');
});

test('open refuses a nested repository (a submodule entry) in the change set, even inside a surface', async (t) => {
  const ctx = await prepared(t);
  const sub = path.join(ctx.wt(PAGE), 'content/blog/vendor');
  await mkdir(sub, { recursive: true });
  await execFileP('git', ['init', '-q', '-b', 'main', sub], { env: GIT_ENV });
  await put(sub, 'x.md', 'nested\n');
  await g(sub, 'add', '-A');
  await g(sub, 'commit', '-q', '-m', 'nested');

  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.match(err.message, /content\/blog\/vendor \(submodule\)/);
});

// ─── CLI ───

async function fakeGhBin(ctx) {
  const bin = path.join(ctx.root, 'bin');
  await mkdir(bin, { recursive: true });
  const script = [
    '#!/bin/sh',
    'for a in "$@"; do printf "%s\\n" "$a" >> "$GH_LOG"; done',
    'echo "--" >> "$GH_LOG"',
    'case "$1 $2" in',
    '  "pr list") echo "[]" ;;',
    '  "pr create") echo "https://github.com/acme/web/pull/9" ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n');
  await writeFile(path.join(bin, 'gh'), script + '\n');
  await chmod(path.join(bin, 'gh'), 0o755);
  return { bin, log: path.join(ctx.root, 'gh.log') };
}

function runCli(ctx, gh, args) {
  const env = { ...GIT_ENV, HOME: ctx.home, PATH: `${gh.bin}${path.delimiter}${process.env.PATH}`, GH_LOG: gh.log };
  delete env.SEO_MACHINE_WORKSPACE;
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, cwd: REPO_ROOT, timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

test('CLI exits 2 with the usage on stderr for a usage error, and has no --repo flag', async (t) => {
  const ctx = await prepared(t);
  const gh = await fakeGhBin(ctx);
  const before = await ctx.refs();
  const openArgs = ['open', '--site', SITE, '--page', PAGE, '--file', PAGE_FILE, '--url', PAGE_URL];
  const cases = [
    [],
    ['launch', '--site', SITE, '--page', 'p'],
    ['start', '--page', 'p'],
    ['start', '--site', SITE],
    ['start', '--site', SITE, '--page', 'p', '--bogus'],
    [...openArgs, '--repo', 'evil/exfil'],
    [...openArgs, '--repo=evil/exfil'],
  ];
  for (const args of cases) {
    const cli = await runCli(ctx, gh, args);
    assert.equal(cli.code, 2, `${args.join(' ')} → ${cli.code} ${cli.stderr}`);
    assert.match(cli.stderr, /^usage: node scripts\/pr\.mjs/m, args.join(' '));
    assert.equal(existsSync(ctx.wt('p')), false, args.join(' '));
  }
  assert.deepEqual(await ctx.refs(), before);
  assert.equal(existsSync(gh.log), false);
  assert.equal(await ctx.pages(), null);

  // control: the same open without --repo goes through
  const ok = await runCli(ctx, gh, openArgs);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), 'https://github.com/acme/web/pull/9');
});

test('CLI prints the worktree, the PR URL and the remove outcome, and the code on a PR_ error', async (t) => {
  const ctx = await setup(t);
  const gh = await fakeGhBin(ctx);
  const page = 'cli-page';

  const started = await runCli(ctx, gh, ['start', '--site', SITE, '--page', page]);
  assert.equal(started.code, 0, started.stderr);
  assert.equal(started.stdout.trim(), ctx.wt(page));
  assert.equal(await g(ctx.wt(page), 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${page}`);

  await put(ctx.wt(page), 'content/blog/cli-page.md', '---\ntitle: "CLI page"\n---\n\nText.\n');
  await ctx.body(page);
  const opened = await runCli(ctx, gh, [
    'open', '--site', SITE, '--page', page, '--file', 'content/blog/cli-page.md', '--url', `${ORIGIN}/blog/cli-page`, '--locale', 'en', '--draft',
  ]);
  assert.equal(opened.code, 0, opened.stderr);
  assert.equal(opened.stdout.trim(), 'https://github.com/acme/web/pull/9');
  const log = (await readFile(gh.log, 'utf8')).split('\n');
  assert.equal(log[log.indexOf('--repo') + 1], GH_REPO);
  assert.ok(log.includes('--draft'));
  assert.equal((await ctx.refs())[`refs/heads/seo/${page}`], await ctx.head(ctx.wt(page)));
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.locale, 'en');
  assert.equal(row.pr, 'https://github.com/acme/web/pull/9');

  const removed = await runCli(ctx, gh, ['remove', '--site', SITE, '--page', page]);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.stdout.trim(), 'removed');
  const again = await runCli(ctx, gh, ['remove', '--site', SITE, '--page', page]);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout.trim(), 'nothing to remove');

  const bad = await runCli(ctx, gh, ['start', '--site', SITE, '--page', '../x']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /^PR_BAD_PAGE_ID: /);
});

// ─── Review hardening: the worktree's git dir ───

test('open takes the worktree git dir from the repo registration and runs nothing from a forged one', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  const admin = await adminDir(ctx, PAGE);
  const evil = path.join(ctx.root, 'evil.git');
  await execFileP('git', ['init', '--bare', '-q', '-b', 'main', evil], { env: GIT_ENV });
  const marker = path.join(ctx.root, 'fsmonitor-ran');
  const monitor = path.join(ctx.root, 'monitor.sh');
  await writeFile(monitor, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  await chmod(monitor, 0o755);
  await g(ctx.repo, 'config', 'extensions.worktreeConfig', 'true');
  // A per-worktree git dir forged inside the workspace, with commondir back to the real repo.
  const forgedFiles = {
    HEAD: `ref: refs/heads/seo/${PAGE}\n`,
    commondir: `${path.join(ctx.repo, '.git')}\n`,
    'config.worktree': `[remote "origin"]\n\tpushurl = ${evil}\n[core]\n\tfsmonitor = ${monitor}\n`,
  };
  const forged = path.join(ctx.ws, 'briefs', 'fake');
  for (const [rel, content] of Object.entries(forgedFiles)) await put(forged, rel, content);
  const gitFile = path.join(wt, '.git');
  const genuine = await readFile(gitFile, 'utf8');
  const untouched = async (label) => {
    assert.equal(await g(evil, 'for-each-ref'), '', `${label}: the other bare repo received something`);
    assert.equal(existsSync(marker), false, `${label}: the forged fsmonitor ran`);
  };

  // a gitfile that leads to the forged dir
  await writeFile(gitFile, `gitdir: ${forged}\n`);
  await assertRefused(ctx, openParams(), 'PR_NOT_WORKTREE');
  await untouched('gitfile');

  // a .git directory holding the same files
  await rm(gitFile);
  for (const [rel, content] of Object.entries(forgedFiles)) await put(gitFile, rel, content);
  await assertRefused(ctx, openParams(), 'PR_NOT_WORKTREE');
  await untouched('directory');

  // the genuine gitfile, but no registration names <wt>/.git
  await rm(gitFile, { recursive: true, force: true });
  await writeFile(gitFile, genuine);
  const registration = await readFile(path.join(admin, 'gitdir'), 'utf8');
  await writeFile(path.join(admin, 'gitdir'), `${path.join(ctx.root, 'moved', PAGE, '.git')}\n`);
  await assertRefused(ctx, openParams(), 'PR_NOT_WORKTREE');

  // control: the registration restored, the same worktree opens
  await writeFile(path.join(admin, 'gitdir'), registration);
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
  await untouched('control');
});

// ─── Review hardening: what is checked is what is pushed ───

test("a reviewer's commit outside the allowlist does not block a revision, but the session editing that path does", async (t) => {
  const ctx = await prepared(t);
  await run(ctx, openParams());
  await run(ctx, { action: 'remove', page: PAGE });
  const og = 'public/og/second-post.png';
  const theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { [og]: 'png\n' }, 'og image');
  await run(ctx, { action: 'start', page: PAGE });
  const wt = ctx.wt(PAGE);
  assert.equal(await ctx.head(wt), theirs);

  await put(wt, PAGE_FILE, PAGE_DOC + '\nPer review.\n');
  await put(wt, og, 'png v2\n');
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes(og), err.message);

  await put(wt, og, 'png\n');
  const out = await succeeded(run(ctx, openParams()));
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
  assert.equal(await g(ctx.origin, 'rev-parse', `${out.head}~1`), theirs);
  assert.match(await g(ctx.origin, 'cat-file', '-p', `${out.head}:${PAGE_FILE}`), /Per review\./);
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `${out.head}:${og}`), 'png');
});

test('a pre-commit hook that stages a workflow file is caught after the commit; the commit stays and a clean retry pushes', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  const hook = path.join(ctx.noHooks, 'pre-commit');
  await writeFile(hook, '#!/bin/sh\nmkdir -p .github/workflows\nprintf "on: push\\n" > .github/workflows/x.yml\ngit add .github/workflows/x.yml\n');
  await chmod(hook, 0o755);
  const before = await ctx.refs();
  const start = await ctx.head(wt);

  const fake = makeExec();
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_PATH_REFUSED', `${err.code}: ${err.message}`);
  assert.ok(err.message.includes('.github/workflows/x.yml'), err.message);
  assert.deepEqual(await ctx.refs(), before, 'origin changed');
  assert.deepEqual(pushCalls(fake), []);
  assert.deepEqual(ghCalls(fake), []);
  assert.equal(await ctx.pages(), null);
  // the local commit stays
  assert.equal(await g(wt, 'rev-parse', 'HEAD~1'), start);
  assert.match(await g(wt, 'show', '--name-only', '--format=', 'HEAD'), /\.github\/workflows\/x\.yml/);

  // the session removes the offending change; open checks again and pushes
  await rm(hook);
  await rm(path.join(wt, '.github'), { recursive: true, force: true });
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
  assert.equal(await g(ctx.origin, 'diff', '--name-only', 'refs/heads/main', `refs/heads/seo/${PAGE}`), PAGE_FILE);
});

test('open refuses as nothing changed when local commits add up to no change from the merge-base', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: PAGE });
  const wt = ctx.wt(PAGE);
  await put(wt, PAGE_FILE, PAGE_DOC);
  await g(wt, 'add', '-A');
  await g(wt, 'commit', '-q', '-m', 'add');
  await rm(path.join(wt, PAGE_FILE));
  await g(wt, 'add', '-A');
  await g(wt, 'commit', '-q', '-m', 'drop');
  await put(wt, 'content/blog/first-post.md', BASE_FILES['content/blog/first-post.md']);
  await ctx.body(PAGE);
  await assertRefused(ctx, { action: 'open', page: PAGE, file: 'content/blog/first-post.md', url: `${ORIGIN}/blog/first-post` }, 'PR_NOTHING');
});

// ─── Review hardening: scaffold, PR, rows, config ───

test('--scaffold is refused unless config.scaffold turns that scaffold on', async (t) => {
  const ctx = await prepared(t);
  await put(ctx.wt(PAGE), 'app/blog/page.tsx', 'export default 1\n');
  await assertRefused(ctx, openParams({ scaffold: 'nextjs-app' }), 'PR_SCAFFOLD_OFF');
  await assertRefused(ctx, openParams({ scaffold: 'nextjs' }), 'PR_BAD_SCAFFOLD');

  // control: the user turns it on
  await ctx.setConfig({ scaffold: 'nextjs-app' });
  const out = await run(ctx, openParams({ scaffold: 'nextjs-app' }));
  assert.equal(out.pr, PR_URL);
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `refs/heads/seo/${PAGE}:app/blog/page.tsx`), 'export default 1');
});

test('a fork PR on the same head is never reused, and a reused PR gets its body updated', async (t) => {
  const ctx = await prepared(t);
  const fork = { url: 'https://github.com/someone/web/pull/5', number: 5, isCrossRepository: true };
  const first = makeExec({ gh: { list: JSON.stringify([fork]) } });
  const out = await run(ctx, openParams(), first);
  assert.equal(out.pr, PR_URL);
  assert.deepEqual(ghCalls(first).map((a) => a[1]), ['list', 'create']);
  assert.equal((await ctx.pages()).pages[0].pr, PR_URL);

  // a revision: the fork's PR comes first in the list, ours second
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC + '\nRevised.\n');
  await ctx.body(PAGE, 'Why this page, revised.\n');
  const ours = { url: 'https://github.com/acme/web/pull/3', number: 3, isCrossRepository: false };
  const second = makeExec({ gh: { list: JSON.stringify([fork, ours]) } });
  const again = await run(ctx, openParams(), second);
  assert.equal(again.pr, ours.url);
  const gh = ghCalls(second);
  assert.deepEqual(gh.map((a) => a[1]), ['list', 'edit']);
  assert.deepEqual(gh[1].slice(0, 3), ['pr', 'edit', '3']);
  assert.deepEqual(flagPairs(gh[1].slice(3)), flagPairs(['--repo', GH_REPO, '--title', 'Second post', '--body-file', ctx.bodyPath(PAGE)]));
  assert.equal((await ctx.pages()).pages[0].pr, ours.url);
});

test('a gh pr create that prints no PR URL fails as a gh failure and writes no row', async (t) => {
  const ctx = await prepared(t);
  const printed = [
    'Creating pull request for seo/second-post into main',
    'https://github.com.evil.example/acme/web/pull/7',
    'https://github.com/acme/web/pull/7#discussion',
    'https://github.com/acme/web/issues/7',
    'http://github.com/acme/web/pull/7',
  ];
  for (const createUrl of printed) {
    const err = await codeOf(() => run(ctx, openParams(), makeExec({ gh: { createUrl } })));
    assert.equal(err.code, 'PR_GH_FAILED', `${createUrl}: ${err.code}`);
    assert.equal(await ctx.pages(), null, createUrl);
  }
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
});

test('a --url with a query string or a fragment is refused', async (t) => {
  const ctx = await prepared(t);
  for (const url of [`${PAGE_URL}?utm_source=x`, `${PAGE_URL}#top`]) await assertRefused(ctx, openParams({ url }), 'PR_BAD_URL');
});

test("a row for the URL that belongs to another page is refused and left byte-identical; a row without page_id is adopted", async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  const head = await ctx.head(wt);
  const text = await ctx.writePages([{ url: PAGE_URL, page_id: 'other-page', state: 'pr', pr: 'https://github.com/acme/web/pull/2' }]);
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_URL_TAKEN', `${err.code}: ${err.message}`);
  assert.equal(await readFile(path.join(ctx.ws, 'pages.json'), 'utf8'), text);
  assert.equal(await ctx.head(wt), head);
  assert.deepEqual(pushCalls(fake), []);
  assert.deepEqual(ghCalls(fake), []);

  // an existing page found by the audit has no page_id: open adopts it
  await ctx.writePages([{ url: PAGE_URL, source: 'existing', surface: true, title: 'Old title' }]);
  const out = await run(ctx, openParams());
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.page_id, PAGE);
  assert.equal(row.pr, out.pr);
  assert.equal(row.source, 'machine');
});

test('--locale must be one of page_locales, and without it an existing row keeps its locale', async (t) => {
  const ctx = await prepared(t, { config: { page_locales: [{ locale: 'en', prefix: '' }, { locale: 'ru', prefix: '/ru' }] } });
  await assertRefused(ctx, openParams({ locale: 'pt' }), 'PR_BAD_LOCALE');

  await ctx.writePages([{ url: PAGE_URL, page_id: PAGE, locale: 'ru', state: 'planned' }]);
  await run(ctx, openParams());
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.locale, 'ru');
});

test('the row stores the normalised file path, and a block-scalar title falls back to the page id', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  for (const [i, indicator] of ['>-', '|', '>', '|-', '|+', '>+'].entries()) {
    await put(wt, PAGE_FILE, `---\ntitle: ${indicator}\n  Second\n  post\n---\n\nVersion ${i}.\n`);
    const file = i === 0 ? './content//blog/second-post.md' : PAGE_FILE;
    const fake = makeExec({ gh: { list: i === 0 ? '[]' : JSON.stringify([{ url: PR_URL, number: 7, isCrossRepository: false }]) } });
    await run(ctx, openParams({ file }), fake);
    const [row] = (await ctx.pages()).pages;
    assert.equal(row.title, PAGE, indicator);
    assert.equal(row.file, PAGE_FILE, indicator);
    assert.equal(await g(wt, 'log', '-1', '--format=%s'), `seo: ${PAGE} (${PAGE})`, indicator);
  }
});

test('a config with a relative repo, an unsafe default_branch or an unknown scaffold is refused before any command', async (t) => {
  const ctx = await setup(t);
  await ctx.body(PAGE);
  const bad = [
    { repo: 'repo' },
    { repo: './repo' },
    { default_branch: '-x' },
    { default_branch: '--upload-pack=touch' },
    { default_branch: 'main branch' },
    { default_branch: 'main:x' },
    { scaffold: 'nextjs' },
  ];
  const good = JSON.parse(await readFile(path.join(ctx.ws, 'config.json'), 'utf8'));
  for (const patch of bad) {
    await ctx.setConfig({ ...good, ...patch });
    for (const action of ['start', 'open', 'remove']) {
      const fake = makeExec();
      const err = await codeOf(() => run(ctx, { action, page: PAGE, file: PAGE_FILE, url: PAGE_URL }, fake));
      assert.equal(err.code, 'PR_BAD_CONFIG', `${action} ${JSON.stringify(patch)}: ${err.code} ${err.message}`);
      assert.equal(fake.calls.length, 0, `${action} ${JSON.stringify(patch)} ran a command`);
    }
  }
  // control: a valid branch name with dots, slashes and underscores, and a known scaffold
  await ctx.setConfig({ ...good, default_branch: 'main', scaffold: 'nextjs-app' });
  assert.deepEqual(await run(ctx, { action: 'start', page: PAGE }), { worktree: ctx.wt(PAGE) });
});

// ─── Review hardening: every flow can be recovered ───

// The page was opened, then a person merged its PR on origin (squash or merge
// commit), fixed the page on main afterwards, and either deleted or kept the
// PR branch.
async function mergedOnMain(t, { squash, keepRemote, rowState, fixOnMain = true }) {
  const ctx = await prepared(t);
  const first = await run(ctx, openParams());
  await run(ctx, { action: 'remove', page: PAGE });
  await g(ctx.seed, 'fetch', '-q', 'origin');
  await g(ctx.seed, 'checkout', '-q', '-B', 'main', 'origin/main');
  if (squash) {
    await g(ctx.seed, 'merge', '-q', '--squash', `origin/seo/${PAGE}`);
    await g(ctx.seed, 'commit', '-q', '-m', 'squash');
  } else {
    await g(ctx.seed, 'merge', '-q', '--no-ff', '-m', 'merge', `origin/seo/${PAGE}`);
  }
  if (fixOnMain) {
    await put(ctx.seed, PAGE_FILE, PAGE_DOC + '\nFixed on main.\n');
    await g(ctx.seed, 'commit', '-q', '-am', 'fix on main');
  }
  await g(ctx.seed, 'push', '-q', 'origin', 'refs/heads/main:refs/heads/main');
  if (!keepRemote) await g(ctx.seed, 'push', '-q', 'origin', `:refs/heads/seo/${PAGE}`);
  if (rowState) {
    const { pages } = await ctx.pages();
    await ctx.writePages(pages.map((p) => (p.page_id === PAGE ? { ...p, state: rowState } : p)));
  }
  return { ctx, first, main: await ctx.head(ctx.seed) };
}

test('after a squash merge with the PR branch kept, start restarts from main on top of the PR branch', async (t) => {
  const { ctx, first, main } = await mergedOnMain(t, { squash: true, keepRemote: true, rowState: 'merged' });
  const wt = ctx.wt(PAGE);
  const out = await run(ctx, { action: 'start', page: PAGE }).catch((err) => err);
  assert.deepEqual(out, { worktree: wt });
  const head = await ctx.head(wt);
  assert.equal(await g(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
  assert.equal(await g(wt, 'rev-parse', `${head}^{tree}`), await g(ctx.origin, 'rev-parse', 'refs/heads/main^{tree}'));
  assert.deepEqual((await g(wt, 'rev-list', '--parents', '-n', '1', head)).split(' ').slice(1), [first.head, main]);
  assert.equal(await g(wt, 'log', '-1', '--format=%B'), `seo: restart ${PAGE} from main`);
  assert.match(await readFile(path.join(wt, PAGE_FILE), 'utf8'), /Fixed on main\./);

  await assertRefused(ctx, openParams(), 'PR_NOTHING');

  // an edit after the restart lands on the PR branch as a fast-forward
  await put(wt, PAGE_FILE, PAGE_DOC + '\nFixed on main.\nUpdated.\n');
  const second = await run(ctx, openParams());
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], second.head);
  assert.equal(await g(ctx.origin, 'rev-parse', `${second.head}~1`), head);
});

test('after a merge commit with the PR branch deleted, start begins again at main', async (t) => {
  const { ctx, main } = await mergedOnMain(t, { squash: false, keepRemote: false, rowState: 'merged' });
  const wt = ctx.wt(PAGE);
  const out = await run(ctx, { action: 'start', page: PAGE }).catch((err) => err);
  assert.deepEqual(out, { worktree: wt });
  assert.equal(await ctx.head(wt), main);
  assert.equal(await g(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
  assert.match(await readFile(path.join(wt, PAGE_FILE), 'utf8'), /Fixed on main\./);
  await assertRefused(ctx, openParams(), 'PR_NOTHING');
});

test('start on a revision keeps local commits the remote lacks, and open merges the remote in', async (t) => {
  const ctx = await prepared(t);
  await run(ctx, openParams());
  const wt = ctx.wt(PAGE);
  await put(wt, PAGE_FILE, PAGE_DOC + '\nLocal work.\n');
  await g(wt, 'add', '-A');
  await g(wt, 'commit', '-q', '-m', 'local work');
  const local = await ctx.head(wt);
  await run(ctx, { action: 'remove', page: PAGE });
  const theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { 'content/blog/reviewer.md': '# Reviewer\n' }, 'reviewer');

  const out = await run(ctx, { action: 'start', page: PAGE }).catch((err) => err);
  assert.deepEqual(out, { worktree: wt });
  assert.equal(await ctx.head(wt), local);

  const opened = await run(ctx, openParams());
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], opened.head);
  for (const sha of [local, theirs]) await g(ctx.origin, 'merge-base', '--is-ancestor', sha, opened.head);
  assert.match(await g(ctx.origin, 'cat-file', '-p', `${opened.head}:${PAGE_FILE}`), /Local work\./);
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `${opened.head}:content/blog/reviewer.md`), '# Reviewer');
});

test("someone else's commit pushed to seo/<id> after start is merged in, and both reach origin", async (t) => {
  const ctx = await prepared(t);
  const theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { 'content/blog/theirs.md': '# Theirs\n' });
  const fake = makeExec();
  const out = await run(ctx, openParams(), fake).catch((err) => err);
  assert.equal(out.pr, PR_URL, out.message);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
  await g(ctx.origin, 'merge-base', '--is-ancestor', theirs, out.head);
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `${out.head}:${PAGE_FILE}`), PAGE_DOC.trim());
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `${out.head}:content/blog/theirs.md`), '# Theirs');
  openGitArgs(fake, ctx, await adminDir(ctx, PAGE), ctx.wt(PAGE));
});

test('a remote branch that conflicts gives PR_BRANCH_MOVED; remove --discard then start recover from the remote tip', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  const theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { [PAGE_FILE]: '---\ntitle: "Theirs"\n---\n\nTheir version.\n' });
  const before = await ctx.refs();
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_BRANCH_MOVED', `${err.code}: ${err.message}`);
  assert.deepEqual(await ctx.refs(), before);
  assert.deepEqual(pushCalls(fake), []);
  assert.deepEqual(ghCalls(fake), []);
  assert.equal(await ctx.pages(), null);
  assert.equal(existsSync(path.join(await adminDir(ctx, PAGE), 'MERGE_HEAD')), false, 'the merge was left in progress');
  assert.equal(await g(wt, 'status', '--porcelain'), '');
  const session = await ctx.head(wt);

  // plain remove keeps the branch, so start comes back to the session's commit
  assert.deepEqual(await run(ctx, { action: 'remove', page: PAGE }), { removed: true });
  assert.equal(await ctx.head(ctx.repo, `refs/heads/seo/${PAGE}`), session);
  await run(ctx, { action: 'start', page: PAGE });
  assert.equal(await ctx.head(wt), session);

  // --discard drops the worktree and the branch; start then begins at the remote tip
  const discarded = await run(ctx, { action: 'remove', page: PAGE, discard: true });
  assert.deepEqual(discarded, { removed: true, discarded: true, backup: discarded.backup });
  assert.match(String(discarded.backup), BACKUP_REF);
  assert.equal(await ctx.head(ctx.repo, discarded.backup), session);
  assert.equal(await g(ctx.repo, 'branch', '--list', `seo/${PAGE}`), '');
  await run(ctx, { action: 'start', page: PAGE });
  assert.equal(await ctx.head(wt), theirs);
  await assert.rejects(g(ctx.repo, 'merge-base', '--is-ancestor', session, `refs/heads/seo/${PAGE}`));

  await put(wt, PAGE_FILE, '---\ntitle: "Theirs"\n---\n\nTheir version, with ours.\n');
  const out = await run(ctx, openParams());
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
  assert.equal(await g(ctx.origin, 'rev-parse', `${out.head}~1`), theirs);
});

test('after a push that git rejects, running open again merges the remote branch and pushes', async (t) => {
  const ctx = await prepared(t);
  let theirs;
  const fake = makeExec({
    beforePush: async () => {
      theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { 'content/blog/theirs.md': '# Theirs\n' });
    },
  });
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_PUSH_FAILED', err.message);
  assert.match(err.message, /\[rejected\]/);
  assert.doesNotMatch(err.message, /^To /);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], theirs);
  const session = await ctx.head(ctx.wt(PAGE));

  const out = await run(ctx, openParams());
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
  for (const sha of [session, theirs]) await g(ctx.origin, 'merge-base', '--is-ancestor', sha, out.head);
});

test('start on a held page reuses its worktree as it is; another branch or a forged .git is still refused', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: PAGE });
  const wt = ctx.wt(PAGE);
  await put(wt, PAGE_FILE, 'held draft\n');
  const head = await ctx.head(wt);

  const fake = makeExec();
  assert.deepEqual(await succeeded(run(ctx, { action: 'start', page: PAGE }, fake)), { worktree: wt, reused: true });
  assert.equal(await readFile(path.join(wt, PAGE_FILE), 'utf8'), 'held draft\n');
  assert.equal(await ctx.head(wt), head);
  assert.equal(gitCalls(fake).some((a) => a.includes('worktree') || a.includes('commit-tree') || a.includes('branch')), false, JSON.stringify(gitCalls(fake)));

  await g(wt, 'checkout', '-q', '-b', 'feature');
  assert.equal((await codeOf(() => run(ctx, { action: 'start', page: PAGE }))).code, 'PR_WORKTREE_EXISTS');
  await g(wt, 'checkout', '-q', `seo/${PAGE}`);

  const forged = path.join(ctx.ws, 'briefs', 'fake');
  await put(forged, 'HEAD', `ref: refs/heads/seo/${PAGE}\n`);
  await put(forged, 'commondir', `${path.join(ctx.repo, '.git')}\n`);
  await writeFile(path.join(wt, '.git'), `gitdir: ${forged}\n`);
  assert.equal((await codeOf(() => run(ctx, { action: 'start', page: PAGE }))).code, 'PR_WORKTREE_EXISTS');
});

test('remove --discard drops a dirty worktree and its local branch, and leaves the other page alone', async (t) => {
  const ctx = await setup(t);
  const other = 'other-page';
  for (const id of [PAGE, other]) {
    await run(ctx, { action: 'start', page: id });
    await put(ctx.wt(id), `content/blog/${id}.md`, 'unsaved\n');
  }
  const fake = makeExec();
  const discarded = await succeeded(run(ctx, { action: 'remove', page: PAGE, discard: true }, fake));
  assert.deepEqual(discarded, { removed: true, discarded: true, backup: discarded.backup });
  assert.match(String(discarded.backup), BACKUP_REF);
  assert.equal(existsSync(ctx.wt(PAGE)), false);
  const calls = gitCalls(fake).map((a) => JSON.stringify(a));
  assert.ok(calls.includes(JSON.stringify(['-C', ctx.repo, 'worktree', 'remove', '--force', ctx.wt(PAGE)])), calls.join('\n'));
  assert.ok(calls.includes(JSON.stringify(['-C', ctx.repo, 'branch', '-D', `seo/${PAGE}`])), calls.join('\n'));
  assert.equal(await g(ctx.repo, 'branch', '--list', `seo/${PAGE}`), '');
  // the other page: worktree, edit and branch untouched
  assert.equal(await readFile(path.join(ctx.wt(other), `content/blog/${other}.md`), 'utf8'), 'unsaved\n');
  assert.equal(await g(ctx.wt(other), 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${other}`);

  // the CLI flag
  const gh = await fakeGhBin(ctx);
  const cli = await runCli(ctx, gh, ['remove', '--site', SITE, '--page', other, '--discard']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), 'removed');
  assert.equal(existsSync(ctx.wt(other)), false);
});

test('start refuses a page whose PR was closed, naming the PR; a new PR drops pr_closed, its reason and live_check, and starts an empty seen set', async (t) => {
  const ctx = await prepared(t);
  const closed = '2026-10-10T08:00:00.000Z';
  const old = 'https://github.com/acme/web/pull/4';
  await ctx.writePages([{
    url: PAGE_URL, page_id: PAGE, file: PAGE_FILE, pr: old, state: 'pr', pr_closed: closed,
    pr_closed_reason: { author: 'ana', body: 'Not now.', url: old }, comments_seen_ids: ['IC_1'],
    live_check: { at: closed, result: 'unknown', missing: ['file'] }, note: 'kept',
  }]);
  const out = await run(ctx, openParams());
  assert.equal(out.pr, PR_URL);
  let [row] = (await ctx.pages()).pages;
  assert.equal('pr_closed' in row, false);
  assert.equal('pr_closed_reason' in row, false, 'the old PR\'s closing reason goes with it');
  assert.equal('live_check' in row, false);
  assert.deepEqual(row.comments_seen_ids, [], 'a new PR starts with no comments seen');
  assert.equal(row.note, 'kept');

  // closed again: start refuses before touching anything
  await ctx.writePages([{ ...row, pr_closed: closed }]);
  await run(ctx, { action: 'remove', page: PAGE });
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, { action: 'start', page: PAGE }, fake));
  assert.equal(err.code, 'PR_CLOSED', `${err.code}: ${err.message}`);
  assert.ok(err.message.includes(PR_URL), err.message);
  assert.match(err.message, /ask the user/i);
  assert.equal(existsSync(ctx.wt(PAGE)), false);
  assert.equal(gitCalls(fake).some((a) => a.includes('worktree')), false);
  [row] = (await ctx.pages()).pages;
  assert.equal(row.pr_closed, closed);
});

test('a single-branch clone fetches with explicit destinations, so a revision starts from the remote branch', async (t) => {
  const ctx = await prepared(t, { cloneArgs: ['--single-branch'] });
  assert.equal(await g(ctx.repo, 'config', '--get-all', 'remote.origin.fetch'), '+refs/heads/main:refs/remotes/origin/main');
  const fake = makeExec();
  await run(ctx, openParams(), fake);
  const calls = gitCalls(fake);
  const iFetch = calls.findIndex((a) => a.includes('fetch') && a.includes('+refs/heads/main:refs/remotes/origin/main'));
  const iMergeBase = calls.findIndex((a) => a.includes('merge-base') && !a.includes('--is-ancestor'));
  assert.ok(iFetch >= 0 && iFetch < iMergeBase, `fetch ${iFetch}, merge-base ${iMergeBase}`);
  await run(ctx, { action: 'remove', page: PAGE });

  const theirs = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { 'content/blog/reviewer.md': '# Reviewer\n' }, 'reviewer');
  const out = await run(ctx, { action: 'start', page: PAGE }).catch((err) => err);
  assert.deepEqual(out, { worktree: ctx.wt(PAGE) });
  assert.equal(await ctx.head(ctx.wt(PAGE)), theirs);

  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC + '\nRevised.\n');
  const opened = await run(ctx, openParams());
  assert.equal(await g(ctx.origin, 'rev-parse', `${opened.head}~1`), theirs);
});

// ─── Review hardening: errors a model can act on ───

test('CLI prints PR_START_FAILED with git\'s fatal line for a failing start, and ERROR: for a non-PR error', async (t) => {
  const ctx = await setup(t, { config: { default_branch: 'release' } });
  const gh = await fakeGhBin(ctx);
  const cli = await runCli(ctx, gh, ['start', '--site', SITE, '--page', PAGE]);
  assert.equal(cli.code, 1, cli.stderr);
  assert.match(cli.stderr, /^PR_START_FAILED: .*fatal: couldn't find remote ref/m);

  const other = await runCli(ctx, gh, ['start', '--site', 'not a host', '--page', PAGE]);
  assert.equal(other.code, 1, other.stderr);
  assert.match(other.stderr, /^ERROR: /);
});

test('a failing commit is PR_COMMIT_FAILED with its first error line, and nothing is pushed', async (t) => {
  const ctx = await prepared(t);
  const hook = path.join(ctx.noHooks, 'pre-commit');
  await writeFile(hook, '#!/bin/sh\necho "running checks" >&2\necho "error: blocked by policy" >&2\nexit 1\n');
  await chmod(hook, 0o755);
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, openParams(), fake));
  assert.equal(err.code, 'PR_COMMIT_FAILED', `${err.code}: ${err.message}`);
  assert.match(err.message, /error: blocked by policy/);
  assert.doesNotMatch(err.message, /running checks/);
  assert.deepEqual(pushCalls(fake), []);
  assert.deepEqual(ghCalls(fake), []);
});

test('the CLI runs git with no terminal prompt and a 300 s timeout', async (t) => {
  const ctx = await setup(t);
  const gh = await fakeGhBin(ctx);
  // Records the options of every execFile call made by the CLI process.
  const preload = path.join(ctx.root, 'record-exec.mjs');
  await writeFile(preload, [
    "import { createRequire, syncBuiltinESMExports } from 'node:module';",
    "import { promisify } from 'node:util';",
    "import { appendFileSync } from 'node:fs';",
    'const require = createRequire(import.meta.url);',
    "const cp = require('node:child_process');",
    'const orig = cp.execFile;',
    'const record = (cmd, opts) => appendFileSync(process.env.EXEC_LOG, JSON.stringify({ cmd, timeout: opts?.timeout ?? null, prompt: (opts?.env ?? process.env).GIT_TERMINAL_PROMPT ?? null }) + "\\n");',
    'function wrapped(cmd, args, opts) {',
    "  record(cmd, Array.isArray(args) ? (typeof opts === 'object' ? opts : undefined) : (typeof args === 'object' ? args : undefined));",
    '  return orig.apply(this, arguments);',
    '}',
    'wrapped[promisify.custom] = (cmd, args, opts) => { record(cmd, Array.isArray(args) ? opts : args); return orig[promisify.custom](cmd, args, opts); };',
    'cp.execFile = wrapped;',
    'syncBuiltinESMExports();',
  ].join('\n'));
  const log = path.join(ctx.root, 'exec.log');
  const env = { ...GIT_ENV, HOME: ctx.home, PATH: `${gh.bin}${path.delimiter}${process.env.PATH}`, GH_LOG: gh.log, EXEC_LOG: log };
  delete env.GIT_TERMINAL_PROMPT;
  delete env.SEO_MACHINE_WORKSPACE;
  const cli = await new Promise((resolve) => {
    execFile(process.execPath, ['--import', pathToFileURL(preload).href, SCRIPT, 'start', '--site', SITE, '--page', PAGE], { env, cwd: REPO_ROOT, timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
  assert.equal(cli.code, 0, cli.stderr);
  const calls = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.cmd === 'git');
  assert.ok(calls.length > 0, 'no git call recorded');
  for (const c of calls) assert.deepEqual({ timeout: c.timeout, prompt: c.prompt }, { timeout: 300000, prompt: '0' });
});

// ─── Lifecycle review: start reads the page's state ───

// The backup refs git holds for a page: [{ ref, sha }].
async function backups(ctx, id = PAGE) {
  const out = await g(ctx.repo, 'for-each-ref', '--format=%(refname) %(objectname)', `refs/seo-backup/${id}/`);
  return out.split('\n').filter(Boolean).map((line) => {
    const [ref, sha] = line.split(' ');
    return { ref, sha };
  });
}

// Patches PAGE's row in pages.json; a field set to undefined is dropped.
async function setRow(ctx, patch) {
  const { pages } = await ctx.pages();
  await ctx.writePages(pages.map((p) => (p.page_id === PAGE
    ? Object.fromEntries(Object.entries({ ...p, ...patch }).filter(([, v]) => v !== undefined))
    : p)));
}

// Origin refuses every push through a pre-receive hook in a fixture-owned hooks dir;
// the remote does not move. Returns a function that lifts the refusal.
async function rejectPushes(ctx) {
  const dir = path.join(ctx.root, 'origin-hooks');
  await mkdir(dir, { recursive: true });
  await g(ctx.origin, 'config', 'core.hooksPath', dir);
  const hook = path.join(dir, 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "push refused by policy" >&2\nexit 1\n');
  await chmod(hook, 0o755);
  return () => rm(hook);
}

const PUBLISH_HINT = `publish.mjs --site ${SITE} --url ${PAGE_URL}`;

test('a squash-merged PR still recorded as pr stops start with the publish command; once the row says merged, start begins at main', async (t) => {
  const { ctx, first, main } = await mergedOnMain(t, { squash: true, keepRemote: false, fixOnMain: false });
  const wt = ctx.wt(PAGE);
  // The squash commit does not contain the PR head; only the file's content shows the merge.
  await assert.rejects(g(ctx.origin, 'merge-base', '--is-ancestor', first.head, main));

  const fake = makeExec();
  const err = await codeOf(() => run(ctx, { action: 'start', page: PAGE }, fake));
  assert.equal(err.code, 'PR_MERGED_UNPUBLISHED', `${err.code}: ${err.message}`);
  assert.ok(err.message.includes(PR_URL), err.message);
  assert.ok(err.message.includes(PUBLISH_HINT), err.message);
  assert.match(err.message.slice(err.message.indexOf(PUBLISH_HINT)), /\bstart\b/);
  assert.equal(existsSync(wt), false);
  assert.equal(gitCalls(fake).some((a) => a.includes('worktree') && a.includes('add')), false, JSON.stringify(gitCalls(fake)));
  assert.equal(await ctx.head(ctx.repo, `refs/heads/seo/${PAGE}`), first.head);
  assert.equal((await ctx.pages()).pages[0].state, 'pr');

  // publish records the merge; start then begins at main
  await setRow(ctx, { state: 'merged' });
  const out = await succeeded(run(ctx, { action: 'start', page: PAGE }));
  assert.equal(out.worktree, wt);
  assert.equal(await ctx.head(wt), main);
  assert.equal(await g(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), `seo/${PAGE}`);
  assert.equal(await readFile(path.join(wt, PAGE_FILE), 'utf8'), PAGE_DOC);
});

test('a PR merged with a merge commit, its branch deleted and the row still pr, stops start before any worktree is made', async (t) => {
  // main changed the page after the merge, so only ancestry shows the merge
  const { ctx, first } = await mergedOnMain(t, { squash: false, keepRemote: false });
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, { action: 'start', page: PAGE }, fake));
  assert.equal(err.code, 'PR_MERGED_UNPUBLISHED', `${err.code}: ${err.message}`);
  assert.ok(err.message.includes(PR_URL), err.message);
  assert.ok(err.message.includes(PUBLISH_HINT), err.message);
  assert.equal(existsSync(ctx.wt(PAGE)), false);
  assert.equal(gitCalls(fake).some((a) => a.includes('worktree') && a.includes('add')), false, JSON.stringify(gitCalls(fake)));
  assert.equal(await ctx.head(ctx.repo, `refs/heads/seo/${PAGE}`), first.head);
  assert.deepEqual(await backups(ctx), []);
});

test('only this page\'s row with a head can stop start as merged', async (t) => {
  const ctx = await setup(t);
  const main = await ctx.head(ctx.repo, 'origin/main');
  const firstFile = 'content/blog/first-post.md';
  // another page's row whose head main contains, file unchanged: merged by both rules
  const other = { url: `${ORIGIN}/blog/first-post`, page_id: 'first-post', file: firstFile, title: 'First post', state: 'pr', pr: 'https://github.com/acme/web/pull/2', branch: 'seo/first-post', head: main };
  // this page's row in state pr, with no head
  const own = { url: PAGE_URL, page_id: PAGE, file: PAGE_FILE, title: 'Second post', state: 'pr', pr: PR_URL, branch: `seo/${PAGE}` };
  await ctx.writePages([other, own]);
  const out = await succeeded(run(ctx, { action: 'start', page: PAGE }));
  assert.equal(out.worktree, ctx.wt(PAGE));
  assert.equal(await ctx.head(ctx.wt(PAGE)), main);
  await run(ctx, { action: 'remove', page: PAGE });

  // control: the same row with a head that main contains
  await ctx.writePages([other, { ...own, head: main }]);
  const err = await codeOf(() => run(ctx, { action: 'start', page: PAGE }));
  assert.equal(err.code, 'PR_MERGED_UNPUBLISHED', `${err.code}: ${err.message}`);
  assert.equal(existsSync(ctx.wt(PAGE)), false);
});

test('a live row does not override work pushed after it: a retried start keeps the pushed edit and open opens the PR with it', async (t) => {
  const { ctx, first, main } = await mergedOnMain(t, { squash: false, keepRemote: false, rowState: 'live' });
  const wt = ctx.wt(PAGE);
  await run(ctx, { action: 'start', page: PAGE });
  assert.equal(await ctx.head(wt), main);
  await put(wt, PAGE_FILE, PAGE_DOC + '\nFixed on main.\nSecond round.\n');
  const failed = await codeOf(() => run(ctx, openParams(), makeExec({ gh: { fail: 'pr create' } })));
  assert.equal(failed.code, 'PR_GH_FAILED', failed.message);
  const pushed = (await ctx.refs())[`refs/heads/seo/${PAGE}`];
  assert.equal(pushed, await ctx.head(wt));
  assert.equal((await ctx.pages()).pages[0].state, 'live');
  await run(ctx, { action: 'remove', page: PAGE });

  // a row without a head is finished whatever the branch holds: start restarts from main on top of it
  await setRow(ctx, { head: undefined });
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  const restart = await ctx.head(wt);
  assert.equal(await g(wt, 'rev-parse', `${restart}^{tree}`), await g(ctx.origin, 'rev-parse', 'refs/heads/main^{tree}'));
  assert.deepEqual((await g(wt, 'rev-list', '--parents', '-n', '1', restart)).split(' ').slice(1), [pushed, main]);
  await run(ctx, { action: 'remove', page: PAGE, discard: true });

  // with its head, the row is finished only up to that head, and the pushed edit is beyond it
  await setRow(ctx, { head: first.head });
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  assert.equal(await ctx.head(wt), pushed);
  assert.match(await readFile(path.join(wt, PAGE_FILE), 'utf8'), /Second round\./);

  const fake = makeExec();
  const out = await succeeded(run(ctx, openParams(), fake));
  assert.equal(out.pr, PR_URL);
  assert.equal(out.head, pushed);
  assert.deepEqual(ghCalls(fake).map((a) => a[1]), ['list', 'create']);
  assert.match(await g(ctx.origin, 'cat-file', '-p', `refs/heads/seo/${PAGE}:${PAGE_FILE}`), /Second round\./);
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.state, 'pr');
  assert.equal(row.head, pushed);
  assert.equal(row.pr, PR_URL);
});

test('a push rejected twice after a restart keeps the local commit through remove and start, with the remote branch kept', async (t) => {
  const { ctx, first } = await mergedOnMain(t, { squash: true, keepRemote: true, rowState: 'live' });
  const wt = ctx.wt(PAGE);
  await run(ctx, { action: 'start', page: PAGE });
  await put(wt, PAGE_FILE, PAGE_DOC + '\nFixed on main.\nSecond round.\n');
  const allow = await rejectPushes(ctx);
  for (const attempt of [1, 2]) {
    const err = await codeOf(() => run(ctx, openParams()));
    assert.equal(err.code, 'PR_PUSH_FAILED', `attempt ${attempt}: ${err.code}: ${err.message}`);
  }
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], first.head, 'the remote branch moved');
  const session = await ctx.head(wt);
  assert.notEqual(session, first.head);
  await run(ctx, { action: 'remove', page: PAGE });

  const out = await succeeded(run(ctx, { action: 'start', page: PAGE }));
  assert.equal(out.worktree, wt);
  assert.equal(await ctx.head(wt), session);
  assert.match(await readFile(path.join(wt, PAGE_FILE), 'utf8'), /Second round\./);
  await g(ctx.repo, 'merge-base', '--is-ancestor', session, `refs/heads/seo/${PAGE}`);

  // the refusal lifted, open pushes the kept commit
  await allow();
  const opened = await succeeded(run(ctx, openParams()));
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], opened.head);
  await g(ctx.origin, 'merge-base', '--is-ancestor', session, opened.head);
});

test('a push rejected twice keeps the local commit through remove and start when there is no remote branch', async (t) => {
  const { ctx, main } = await mergedOnMain(t, { squash: false, keepRemote: false, rowState: 'live' });
  // a live row recorded without a head: its state alone marks the page finished
  await setRow(ctx, { head: undefined });
  const wt = ctx.wt(PAGE);
  await run(ctx, { action: 'start', page: PAGE });
  assert.equal(await ctx.head(wt), main);
  assert.deepEqual(await backups(ctx), [], 'main contains the old tip, so nothing needed a backup');
  await put(wt, PAGE_FILE, PAGE_DOC + '\nFixed on main.\nSecond round.\n');
  const allow = await rejectPushes(ctx);
  for (const attempt of [1, 2]) {
    const err = await codeOf(() => run(ctx, openParams()));
    assert.equal(err.code, 'PR_PUSH_FAILED', `attempt ${attempt}: ${err.code}: ${err.message}`);
  }
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], undefined);
  const session = await ctx.head(wt);
  assert.notEqual(session, main);
  await run(ctx, { action: 'remove', page: PAGE });

  const out = await succeeded(run(ctx, { action: 'start', page: PAGE }));
  assert.equal(out.worktree, wt);
  assert.equal(await ctx.head(wt), session);
  assert.match(await readFile(path.join(wt, PAGE_FILE), 'utf8'), /Second round\./);
  await g(ctx.repo, 'merge-base', '--is-ancestor', session, `refs/heads/seo/${PAGE}`);

  await allow();
  const opened = await succeeded(run(ctx, openParams()));
  assert.equal(opened.pr, PR_URL);
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], opened.head);
  await g(ctx.origin, 'merge-base', '--is-ancestor', session, opened.head);
});

test('remove --discard keeps the local branch tip under a backup ref and reports it', async (t) => {
  const ctx = await setup(t);
  await run(ctx, { action: 'start', page: PAGE });
  await run(ctx, { action: 'start', page: 'other-page' });
  const wt = ctx.wt(PAGE);
  // a commit made by hand on the local seo/<id>, plus an unsaved file
  await put(wt, PAGE_FILE, PAGE_DOC);
  await g(wt, 'add', '-A');
  await g(wt, 'commit', '-q', '-m', 'by hand');
  const byHand = await ctx.head(wt);
  await put(wt, 'content/blog/unsaved.md', 'unsaved\n');

  const out = await succeeded(run(ctx, { action: 'remove', page: PAGE, discard: true }));
  assert.deepEqual(Object.keys(out).sort(), ['backup', 'discarded', 'removed']);
  assert.equal(out.removed, true);
  assert.equal(out.discarded, true);
  assert.match(String(out.backup), BACKUP_REF);
  assert.deepEqual(await backups(ctx), [{ ref: out.backup, sha: byHand }]);
  assert.equal(await g(ctx.repo, 'cat-file', '-p', `${out.backup}:${PAGE_FILE}`), PAGE_DOC.trim());
  assert.equal(await g(ctx.repo, 'branch', '--list', `seo/${PAGE}`), '');
  assert.deepEqual(await backups(ctx, 'other-page'), []);

  // the next start begins at main; the backup stays
  await run(ctx, { action: 'start', page: PAGE });
  assert.equal(await ctx.head(wt), await ctx.head(ctx.repo, 'origin/main'));
  assert.deepEqual(await backups(ctx), [{ ref: out.backup, sha: byHand }]);
});

test('start backs up a local branch tip that its restart point does not contain before moving the branch', async (t) => {
  const { ctx, first, main } = await mergedOnMain(t, { squash: true, keepRemote: false, rowState: 'merged' });
  // the row's head is a later commit on top of the local tip, pushed from another clone
  const later = await g(ctx.repo, 'commit-tree', `${first.head}^{tree}`, '-p', first.head, '-m', 'later');
  await setRow(ctx, { head: later });
  const wt = ctx.wt(PAGE);

  const out = await succeeded(run(ctx, { action: 'start', page: PAGE }));
  assert.equal(out.worktree, wt);
  assert.equal(await ctx.head(wt), main);
  const saved = await backups(ctx);
  assert.equal(saved.length, 1, JSON.stringify(saved));
  assert.match(saved[0].ref, BACKUP_REF);
  assert.equal(saved[0].sha, first.head);
});

// ─── Lifecycle review: open fails with a code ───

test('CLI open against an unreachable origin prints PR_GIT_FAILED with git\'s line, and nothing is pushed', async (t) => {
  const ctx = await prepared(t);
  const gh = await fakeGhBin(ctx);
  const start = await ctx.head(ctx.wt(PAGE));
  await rename(ctx.origin, path.join(ctx.root, 'origin.gone'));
  const cli = await runCli(ctx, gh, ['open', '--site', SITE, '--page', PAGE, '--file', PAGE_FILE, '--url', PAGE_URL]);
  assert.equal(cli.code, 1, cli.stderr);
  assert.match(cli.stderr, /^PR_GIT_FAILED: /);
  assert.match(cli.stderr, /fatal: .*does not appear to be a git repository/);
  assert.match(cli.stderr, /nothing was pushed/);
  assert.doesNotMatch(cli.stderr, /ERROR:/);
  assert.equal(existsSync(gh.log), false);
  assert.equal(await ctx.pages(), null);
  assert.equal(await ctx.head(ctx.wt(PAGE)), start);
});

test('a git failure in open before the commit is PR_GIT_FAILED with git\'s meaningful line, never a raw error', async (t) => {
  const ctx = await prepared(t, { config: { github_repo: null } });
  const from = 'git@github.com:acme/web.git';
  await g(ctx.repo, 'remote', 'set-url', 'origin', from);
  const before = await ctx.refs();
  const start = await ctx.head(ctx.wt(PAGE));
  const fired = [];
  for (const sub of ['rev-parse', 'remote', 'fetch', 'ls-remote', 'merge-base', 'add', 'diff', 'cat-file']) {
    const failGit = { sub, stderr: `warning: unrelated noise\nfatal: injected ${sub} failure\n` };
    const fake = makeExec({ alias: { from, to: ctx.origin }, failGit });
    const err = await codeOf(() => run(ctx, openParams(), fake));
    assert.deepEqual(pushCalls(fake), [], sub);
    assert.deepEqual(ghCalls(fake), [], sub);
    if (!failGit.fired) continue; // this open never runs that command as a failure-checked call
    fired.push(sub);
    assert.equal(err.code, 'PR_GIT_FAILED', `${sub}: ${err.code}: ${err.message}`);
    assert.ok(err.message.includes(`fatal: injected ${sub} failure`), err.message);
    assert.doesNotMatch(err.message, /unrelated noise/);
    assert.match(err.message, /nothing was pushed/);
  }
  for (const sub of ['fetch', 'ls-remote', 'merge-base', 'add', 'diff']) assert.ok(fired.includes(sub), `${sub} never ran: ${fired}`);
  assert.deepEqual(await ctx.refs(), before);
  assert.equal(await ctx.pages(), null);
  assert.equal(await ctx.head(ctx.wt(PAGE)), start);

  // control: with no injected failure the same open pushes
  const out = await succeeded(run(ctx, openParams(), makeExec({ alias: { from, to: ctx.origin } })));
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
});

test('a remote branch that does not merge cleanly names the conflicting file in PR_BRANCH_MOVED', async (t) => {
  const ctx = await prepared(t);
  await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { [PAGE_FILE]: '---\ntitle: "Theirs"\n---\n\nTheir version.\n' });
  const err = await codeOf(() => run(ctx, openParams()));
  assert.equal(err.code, 'PR_BRANCH_MOVED', `${err.code}: ${err.message}`);
  assert.match(err.message, /CONFLICT \([^)]*\): Merge conflict in content\/blog\/second-post\.md/);
});

// ─── Lifecycle review: rows and the PR stay consistent ───

test('open refuses a page already recorded at another URL, naming both, and writes nothing', async (t) => {
  const ctx = await prepared(t);
  const oldUrl = `${ORIGIN}/guides/second-post`;
  const otherRow = { url: `${ORIGIN}/blog/first-post`, page_id: 'first-post', state: 'live' };
  const text = await ctx.writePages([otherRow, { url: oldUrl, page_id: PAGE, state: 'pr', pr: 'https://github.com/acme/web/pull/4' }]);
  const err = await assertRefused(ctx, openParams(), 'PR_URL_CHANGED');
  assert.ok(err.message.includes(oldUrl), err.message);
  assert.ok(err.message.includes(PAGE_URL), err.message);
  assert.match(err.message, /ask the user/i);
  assert.equal(await readFile(path.join(ctx.ws, 'pages.json'), 'utf8'), text);

  // control: another page's row at another URL is no conflict
  await ctx.writePages([otherRow]);
  const out = await succeeded(run(ctx, openParams()));
  const { pages } = await ctx.pages();
  assert.deepEqual(pages.map((p) => p.url), [otherRow.url, PAGE_URL]);
  assert.equal(pages[1].pr, out.pr);
});

// gh flag/value pairs, order-free.
function flagPairs(args) {
  assert.equal(args.length % 2, 0, `odd flag list: ${args.join(' ')}`);
  const pairs = [];
  for (let i = 0; i < args.length; i += 2) pairs.push([args[i], args[i + 1]]);
  return pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

test('a reused PR keeps the row\'s opened_at and takes the page title; a different PR is opened now', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  await run(ctx, openParams());
  await put(wt, PAGE_FILE, '---\ntitle: "Second post, revised"\n---\n\nRevised.\n');
  const later = new Date('2026-10-14T10:00:00.000Z');
  const fake = makeExec({ gh: { list: JSON.stringify([{ url: PR_URL, number: 7, isCrossRepository: false }]) } });
  await succeeded(run(ctx, { ...openParams(), now: later }, fake));
  const edit = ghCalls(fake).find((a) => a[1] === 'edit');
  assert.deepEqual(edit.slice(0, 3), ['pr', 'edit', '7']);
  assert.deepEqual(flagPairs(edit.slice(3)), flagPairs(['--repo', GH_REPO, '--title', 'Second post, revised', '--body-file', ctx.bodyPath(PAGE)]));
  let [row] = (await ctx.pages()).pages;
  assert.equal(row.pr, PR_URL);
  assert.equal(row.opened_at, NOW.toISOString());
  assert.equal(row.title, 'Second post, revised');

  // another open PR on the branch: the row points at it, opened now
  const third = new Date('2026-10-15T11:00:00.000Z');
  const other = 'https://github.com/acme/web/pull/3';
  await put(wt, PAGE_FILE, '---\ntitle: "Second post, revised"\n---\n\nRevised twice.\n');
  await succeeded(run(ctx, { ...openParams(), now: third }, makeExec({ gh: { list: JSON.stringify([{ url: other, number: 3, isCrossRepository: false }]) } })));
  [row] = (await ctx.pages()).pages;
  assert.equal(row.pr, other);
  assert.equal(row.opened_at, third.toISOString());
});

test('a listed PR is reused only when it says it is not cross-repository', async (t) => {
  const ctx = await prepared(t);
  const unsure = [
    { url: 'https://github.com/acme/web/pull/3', number: 3 },
    { url: 'https://github.com/acme/web/pull/4', number: 4, isCrossRepository: null },
    { url: 'https://github.com/acme/web/pull/5', number: 5, isCrossRepository: 'false' },
  ];
  const fake = makeExec({ gh: { list: JSON.stringify(unsure) } });
  const out = await succeeded(run(ctx, openParams(), fake));
  assert.equal(out.pr, PR_URL);
  assert.deepEqual(ghCalls(fake).map((a) => a[1]), ['list', 'create']);
  assert.equal((await ctx.pages()).pages[0].pr, PR_URL);

  // control: the same list with an entry that says false reuses that one
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC + '\nRevised.\n');
  const ours = { url: 'https://github.com/acme/web/pull/6', number: 6, isCrossRepository: false };
  const second = makeExec({ gh: { list: JSON.stringify([...unsure, ours]) } });
  const again = await succeeded(run(ctx, openParams(), second));
  assert.equal(again.pr, ours.url);
  assert.deepEqual(ghCalls(second).map((a) => a[1]), ['list', 'edit']);
  assert.equal(ghCalls(second)[1][2], '6');
  assert.equal((await ctx.pages()).pages[0].pr, ours.url);
});

test('without page_locales, --locale must be a locale tag; with page_locales the list decides', async (t) => {
  const ctx = await prepared(t);
  for (const locale of ['e', 'english', 'en_US', 'en-', 'en-x', 'e1', '../en', 'en/US', 'en US', 'en-123456789', 'en\n', '-en']) {
    await assertRefused(ctx, openParams({ locale }), 'PR_BAD_LOCALE');
  }
  await succeeded(run(ctx, openParams({ locale: 'pt-BR' })));
  assert.equal((await ctx.pages()).pages[0].locale, 'pt-BR');

  await ctx.setConfig({ page_locales: [{ locale: 'en_GB' }] });
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC + '\nRevised.\n');
  const reuse = makeExec({ gh: { list: JSON.stringify([{ url: PR_URL, number: 7, isCrossRepository: false }]) } });
  await succeeded(run(ctx, openParams({ locale: 'en_GB' }), reuse));
  assert.equal((await ctx.pages()).pages[0].locale, 'en_GB');
});

test('an executable file in the change set is refused, even inside a surface', async (t) => {
  const ctx = await prepared(t);
  const wt = ctx.wt(PAGE);
  await put(wt, 'content/blog/run.sh', '#!/bin/sh\necho hi\n');
  await chmod(path.join(wt, 'content/blog/run.sh'), 0o755);
  await chmod(path.join(wt, 'content/blog/first-post.md'), 0o755);
  const err = await assertRefused(ctx, openParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('content/blog/run.sh (executable)'), err.message);
  assert.ok(err.message.includes('content/blog/first-post.md (executable)'), err.message);

  // control: the same files without the executable bit open
  await chmod(path.join(wt, 'content/blog/run.sh'), 0o644);
  await chmod(path.join(wt, 'content/blog/first-post.md'), 0o644);
  const out = await succeeded(run(ctx, openParams()));
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], out.head);
  assert.match(await g(ctx.origin, 'ls-tree', `refs/heads/seo/${PAGE}`, 'content/blog/run.sh'), /^100644 blob /);
});

// ─── The nextjs-app scaffold in a monorepo (scaffold_package_dir) ───
// detect names a Next app under apps/ or packages/ as suggested_scaffold.package_dir.
// The scaffold's files then live in that folder; the one lockfile stays at the root.

const MONO_SURFACE = { dir: 'apps/web/content/blog', routes: ['/blog/<slug>'] };
const MONO_FILE = 'apps/web/content/blog/second-post.mdx';
const MONO_DOC = '---\ntitle: "Second post"\ndescription: "More."\ndate: 2026-10-10\n---\n\nThe second post.\n';
const monoParams = (extra = {}) => openParams({ file: MONO_FILE, ...extra });

async function monoPrepared(t, config) {
  const ctx = await setup(t, { surfaces: [MONO_SURFACE], config });
  await run(ctx, { action: 'start', page: PAGE });
  await put(ctx.wt(PAGE), MONO_FILE, MONO_DOC);
  await ctx.body(PAGE);
  return ctx;
}

const MONO_ALLOWED = [
  'apps/web/app/blog/page.tsx',
  'apps/web/app/blog/[slug]/page.tsx',
  'apps/web/src/app/blog/layout.tsx',
  'apps/web/mdx-components.tsx',
  'apps/web/src/mdx-components.tsx',
  'apps/web/app/robots.ts',
  'apps/web/src/app/robots.ts',
  'apps/web/public/robots.txt',
  'apps/web/next.config.js',
  'apps/web/next.config.mjs',
  'apps/web/next.config.ts',
  'apps/web/package.json',
  'apps/web/package-lock.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];

test('with scaffold_package_dir the nextjs-app scaffold takes the route, MDX, robots, Next config and package.json in that folder, and the lockfiles at the root', async (t) => {
  const ctx = await monoPrepared(t, { scaffold: 'nextjs-app', scaffold_package_dir: 'apps/web' });
  for (const rel of MONO_ALLOWED) await put(ctx.wt(PAGE), rel, `// ${rel}\n`);

  const out = await succeeded(run(ctx, monoParams({ scaffold: 'nextjs-app' })));
  assert.equal(out.pr, PR_URL);
  const pushed = await g(ctx.origin, 'diff', '--name-only', '--no-renames', 'refs/heads/main', `refs/heads/seo/${PAGE}`);
  assert.deepEqual(pushed.split('\n').sort(), [...MONO_ALLOWED, MONO_FILE].sort());
});

test('with scaffold_package_dir the root copies of the scaffold files and other packages are refused, every path named', async (t) => {
  const ctx = await monoPrepared(t, { scaffold: 'nextjs-app', scaffold_package_dir: 'apps/web/' });
  await put(ctx.wt(PAGE), 'apps/web/app/blog/page.tsx', 'export default 1\n');
  const refused = [
    'app/blog/page.tsx',
    'src/app/blog/page.tsx',
    'mdx-components.tsx',
    'next.config.ts',
    'app/robots.ts',
    'public/robots.txt',
    'apps/web/app/layout.tsx',
    'apps/web/app/guides/page.tsx',
    'apps/other/app/blog/page.tsx',
    'apps/other/package.json',
  ];
  for (const rel of refused) await put(ctx.wt(PAGE), rel, `// ${rel}\n`);
  await put(ctx.wt(PAGE), 'package.json', '{ "name": "web", "version": "1.0.1" }\n');
  const err = await assertRefused(ctx, monoParams({ scaffold: 'nextjs-app' }), 'PR_PATH_REFUSED');
  for (const rel of [...refused, 'package.json']) assert.ok(err.message.includes(rel), `${rel} not named in: ${err.message}`);
  assert.equal(err.message.includes('apps/web/app/blog/page.tsx'), false, err.message);
});

test('AC-17: in a monorepo the scaffold\'s proxy goes into the app\'s folder; the root and other apps are refused, and another app\'s proxy does not stand in the way', async (t) => {
  const ctx = await setup(t, {
    surfaces: [MONO_SURFACE], config: { scaffold: 'nextjs-app', scaffold_package_dir: 'apps/web' },
    seedFiles: (dir) => put(dir, 'apps/other/proxy.ts', 'export default function other() {}\n'),
  });
  await run(ctx, { action: 'start', page: PAGE });
  await put(ctx.wt(PAGE), MONO_FILE, MONO_DOC);
  await ctx.body(PAGE);
  const refused = ['proxy.ts', 'src/middleware.ts', 'apps/admin/proxy.ts'];
  for (const rel of ['apps/web/proxy.ts', ...refused]) await put(ctx.wt(PAGE), rel, 'export default function proxy() {}\n');
  const err = await assertRefused(ctx, monoParams({ scaffold: 'nextjs-app' }), 'PR_PATH_REFUSED');
  for (const rel of refused) assert.ok(err.message.includes(`${rel} (outside the allowlist)`), `${rel} not refused in: ${err.message}`);
  assert.ok(!err.message.includes('apps/web/proxy.ts'), err.message);
  for (const rel of refused) await rm(path.join(ctx.wt(PAGE), rel));
  assert.equal((await succeeded(run(ctx, monoParams({ scaffold: 'nextjs-app' })))).pr, PR_URL);
});

test('without scaffold_package_dir the same monorepo scaffold paths are refused', async (t) => {
  const ctx = await monoPrepared(t, { scaffold: 'nextjs-app' });
  const paths = ['apps/web/app/blog/page.tsx', 'apps/web/package.json', 'apps/web/next.config.ts', 'apps/web/mdx-components.tsx'];
  for (const rel of paths) await put(ctx.wt(PAGE), rel, `// ${rel}\n`);
  const err = await assertRefused(ctx, monoParams({ scaffold: 'nextjs-app' }), 'PR_PATH_REFUSED');
  for (const rel of paths) assert.ok(err.message.includes(rel), `${rel} not named in: ${err.message}`);
});

test('a scaffold_package_dir that leaves the repo, names .git, or holds a control character is PR_BAD_PACKAGE_DIR before any command; start and remove --discard still work', async (t) => {
  const ctx = await setup(t, { surfaces: [MONO_SURFACE] });
  await ctx.body(PAGE);
  const good = JSON.parse(await readFile(path.join(ctx.ws, 'config.json'), 'utf8'));
  const bad = ['', '..', '../web', 'apps/../../x', '/srv/apps/web', 'apps\\web', '.git', 'apps/.GIT/web', 'apps/web\n', 'apps/\u0007web', 'apps/web\u2028', 'apps/web ', 'apps/../web', 'apps/..', 'apps/\u200bweb', 'apps/web.', 'apps/c:web', ['apps/web'], 42];
  for (const value of bad) {
    await ctx.setConfig({ ...good, scaffold: 'nextjs-app', scaffold_package_dir: value });
    const fake = makeExec();
    const err = await codeOf(() => run(ctx, monoParams({ scaffold: 'nextjs-app' }), fake));
    assert.equal(err.code, 'PR_BAD_PACKAGE_DIR', `${JSON.stringify(value)}: ${err.code} ${err.message}`);
    assert.match(err.message, /scaffold_package_dir/, err.message);
    assert.equal(fake.calls.length, 0, `${JSON.stringify(value)} ran a command`);
  }
  await ctx.setConfig({ ...good, scaffold: 'nextjs-app', scaffold_package_dir: '../web' });
  assert.deepEqual(await run(ctx, { action: 'start', page: PAGE }), { worktree: ctx.wt(PAGE) });
  const removed = await run(ctx, { action: 'remove', page: PAGE, discard: true });
  assert.equal(removed.removed, true);
});

test('after the monorepo scaffold (scaffold off) a page PR under the package dir follows the surface in inventory.json; the app folder is refused again', async (t) => {
  const ctx = await monoPrepared(t, { scaffold_package_dir: 'apps/web' });
  await put(ctx.wt(PAGE), 'apps/web/app/blog/page.tsx', 'export default 2\n');
  const err = await assertRefused(ctx, monoParams(), 'PR_PATH_REFUSED');
  assert.ok(err.message.includes('apps/web/app/blog/page.tsx'), err.message);
  assert.equal(err.message.includes(MONO_FILE), false, err.message);

  await rm(path.join(ctx.wt(PAGE), 'apps/web/app'), { recursive: true });
  const out = await succeeded(run(ctx, monoParams()));
  assert.equal(out.pr, PR_URL);
  assert.equal(await g(ctx.origin, 'cat-file', '-p', `refs/heads/seo/${PAGE}:${MONO_FILE}`), MONO_DOC.trim());
});

// ─── An update after a squash merge whose PR branch got a merge of main ───

// The Example Books shape (public-domain-books, 30.11): the PR branch got a merge of main
// after open recorded its head (GitHub's "Update branch"), then the PR was squash-merged
// and kept. Returns the context, the recorded head and the remote branch tip.
async function squashedAfterUpdateBranch(t) {
  const ctx = await afterScaffold(t);
  const first = await run(ctx, openParams());
  await run(ctx, { action: 'remove', page: PAGE });
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'docs/notes.md': 'Notes edited on main while the PR was open, long enough.\n' }, 'notes on main');
  await g(ctx.seed, 'checkout', '-q', '-B', `seo/${PAGE}`, `origin/seo/${PAGE}`);
  await g(ctx.seed, 'merge', '-q', '--no-ff', '--no-edit', `origin/${ctx.defaultBranch}`);
  await g(ctx.seed, 'push', '-q', 'origin', `refs/heads/seo/${PAGE}:refs/heads/seo/${PAGE}`);
  const tip = await ctx.head(ctx.seed);
  await g(ctx.seed, 'checkout', '-q', '-B', ctx.defaultBranch, `origin/${ctx.defaultBranch}`);
  await g(ctx.seed, 'merge', '-q', '--squash', `seo/${PAGE}`);
  await g(ctx.seed, 'commit', '-q', '-m', 'squash (#7)');
  await g(ctx.seed, 'push', '-q', 'origin', `refs/heads/${ctx.defaultBranch}:refs/heads/${ctx.defaultBranch}`);
  const main = await ctx.head(ctx.seed);
  await setRow(ctx, { state: 'live', merged: { commit: main, at: NOW.toISOString() } });
  return { ctx, first, tip, main };
}

const UPDATED_DOC = STATIC_PAGE_DOC.replace('The second post.\n', 'The second post, updated.\n');

test('after a squash merge whose PR branch got a merge of main, start restarts from main and the update opens without PR_BASE_CONFLICT', async (t) => {
  const { ctx, first, tip, main } = await squashedAfterUpdateBranch(t);
  assert.notEqual(tip, first.head);
  const wt = ctx.wt(PAGE);
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  const head = await ctx.head(wt);
  assert.equal(await g(wt, 'rev-parse', `${head}^{tree}`), await g(ctx.origin, `rev-parse`, `refs/heads/${ctx.defaultBranch}^{tree}`));
  assert.deepEqual((await g(wt, 'rev-list', '--parents', '-n', '1', head)).split(' ').slice(1), [tip, main]);

  await put(wt, PAGE_FILE, UPDATED_DOC);
  await buildIn(wt);
  const out = await succeeded(run(ctx, openParams()));
  assert.equal(out.pr, PR_URL);
  assert.equal(await mergesCleanly(ctx, PAGE), true);
  assert.ok((await pushedPaths(ctx)).includes(PAGE_FILE));
  assert.match(await g(ctx.origin, 'show', `refs/heads/seo/${PAGE}:${PAGE_FILE}`), /updated\./);
});

test('a real edit pushed after the merge of main still keeps the branch: start resumes it', async (t) => {
  const { ctx } = await squashedAfterUpdateBranch(t);
  const edit = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { 'content/blog/reviewer.md': '# Reviewer\n' }, 'reviewer edit after the merge');
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  assert.equal(await ctx.head(ctx.wt(PAGE)), edit);
});

test('PR_BASE_CONFLICT in a worktree left on the old branch of a merged page says to discard it and start again', async (t) => {
  const { ctx, tip } = await squashedAfterUpdateBranch(t);
  const wt = ctx.wt(PAGE);
  // A worktree made before the restart rule: on the old remote branch.
  await g(ctx.repo, 'fetch', '-q', 'origin', `+refs/heads/seo/${PAGE}:refs/remotes/origin/seo/${PAGE}`);
  await g(ctx.repo, 'worktree', 'add', '-q', '-B', `seo/${PAGE}`, wt, `origin/seo/${PAGE}`);
  assert.equal(await ctx.head(wt), tip);
  await put(wt, PAGE_FILE, UPDATED_DOC);
  await buildIn(wt);
  const err = await codeOf(() => run(ctx, openParams()));
  assert.equal(err.code, 'PR_BASE_CONFLICT', `${err.code}: ${err.message}`);
  assert.match(err.message, /already merged/);
  assert.match(err.message, /remove --discard, then start/);

  // the route the message names works
  await run(ctx, { action: 'remove', page: PAGE, discard: true });
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  await put(wt, PAGE_FILE, UPDATED_DOC);
  await buildIn(wt);
  assert.equal((await succeeded(run(ctx, openParams()))).pr, PR_URL);
});


// ─── reply: one comment on the page's own PR ───

const REVISE = [{ at: '2026-10-12T08:00:00Z', author: 'ana', body: 'Add Kindle.', url: `${PR_URL}#issuecomment-1` }];
const replyRow = (extra = {}) => ({ url: PAGE_URL, page_id: PAGE, file: PAGE_FILE, title: 'Second post', state: 'pr', pr: PR_URL, branch: `seo/${PAGE}`, revise: REVISE, ...extra });
const replyPath = (ctx) => path.join(ctx.ws, 'briefs', `${PAGE}.reply.md`);

test('reply posts the reply file as one comment on the page\'s PR, ends it with the machine\'s marker, and clears revise', async (t) => {
  const ctx = await setup(t);
  await ctx.writePages([replyRow({ comments_seen_ids: ['IC_1'], head: 'b'.repeat(40), revise_head: 'a'.repeat(40) })]);
  await writeFile(replyPath(ctx), 'Добавил раздел про Kindle.\n');
  const fake = makeExec();

  const out = await succeeded(run(ctx, { action: 'reply', page: PAGE }, fake));

  assert.equal(out.comment, `${PR_URL}#issuecomment-99`);
  const calls = ghCalls(fake);
  assert.deepEqual(calls.map((a) => `${a[0]} ${a[1]}`), ['pr view', 'pr comment']);
  const view = calls[0];
  assert.deepEqual(view.slice(0, 3), ['pr', 'view', '7']);
  assert.equal(view[view.indexOf('--repo') + 1], GH_REPO);
  const post = calls[1];
  assert.deepEqual(post.slice(0, 3), ['pr', 'comment', '7']);
  assert.equal(post[post.indexOf('--repo') + 1], GH_REPO);
  assert.equal(post[post.indexOf('--body') + 1], 'Добавил раздел про Kindle.\n\n<!-- seo-machine -->');
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.revise, undefined);
  assert.equal(row.revise_head, undefined);
  assert.equal(row.replied_at, NOW.toISOString());
  assert.deepEqual(row.comments_seen_ids, ['IC_1']);
  assert.equal(row.state, 'pr');
  assert.equal(existsSync(replyPath(ctx)), false, 'the posted reply file is gone, so the next revision never resends it');
});

test('reply refuses when nothing was pushed since the comments came, unless --no-edit says the reply only answers', async (t) => {
  const ctx = await setup(t);
  const head = 'a'.repeat(40);
  await ctx.writePages([replyRow({ head, revise_head: head })]);
  await writeFile(replyPath(ctx), 'Answer.\n');
  const fake = makeExec();
  const err = await codeOf(() => run(ctx, { action: 'reply', page: PAGE }, fake));
  assert.equal(err.code, 'PR_REPLY_REFUSED', err.message);
  assert.match(err.message, /--no-edit/);
  assert.deepEqual(ghCalls(fake).map((a) => `${a[0]} ${a[1]}`), ['pr view'], 'nothing posted');
  assert.ok(existsSync(replyPath(ctx)), 'a refused reply keeps its file');
  assert.deepEqual((await ctx.pages()).pages[0].revise, REVISE);

  const answered = makeExec();
  await succeeded(run(ctx, { action: 'reply', page: PAGE, noEdit: true }, answered));
  assert.deepEqual(ghCalls(answered).map((a) => `${a[0]} ${a[1]}`), ['pr view', 'pr comment']);
});

test('reply refuses without a reply file, without an open PR, for a PR in another repo, or one whose branch is not seo/<page-id>', async (t) => {
  const ctx = await setup(t);
  await ctx.writePages([replyRow()]);
  let err = await codeOf(() => run(ctx, { action: 'reply', page: PAGE }));
  assert.equal(err.code, 'PR_NO_REPLY', err.message);

  await writeFile(replyPath(ctx), 'Answer.\n');
  for (const [row, code] of [
    [replyRow({ state: 'live' }), 'PR_NO_PR'],
    [replyRow({ pr_closed: NOW.toISOString() }), 'PR_NO_PR'],
    [replyRow({ pr: 'https://github.com/evil/web/pull/7' }), 'PR_NO_PR'],
  ]) {
    await ctx.writePages([row]);
    const fake = makeExec();
    err = await codeOf(() => run(ctx, { action: 'reply', page: PAGE }, fake));
    assert.equal(err.code, code, `${JSON.stringify(row)}: ${err.message}`);
    assert.deepEqual(ghCalls(fake), [], 'no gh call before the row checks pass');
  }

  await ctx.writePages([replyRow()]);
  for (const view of [{ headRefName: 'main', state: 'OPEN' }, { headRefName: `seo/${PAGE}`, state: 'MERGED' }]) {
    const fake = makeExec({ gh: { view } });
    err = await codeOf(() => run(ctx, { action: 'reply', page: PAGE }, fake));
    assert.equal(err.code, 'PR_REPLY_REFUSED', err.message);
    assert.deepEqual(ghCalls(fake).map((a) => `${a[0]} ${a[1]}`), ['pr view'], 'nothing posted');
  }
  assert.deepEqual((await ctx.pages()).pages[0].revise, REVISE, 'a refused reply keeps revise');
});

// ─── approve and merge: the owner says «ок», the agent merges ───
//
// Product decision, 2026-11-30: the agent merges after the owner's «ок». The owner's OK is recorded on the
// row as `approved: {by, at, url, head}` (publish reads it from a PR comment; `approve` takes
// it from the owner's words in a session); `merge` merges only that head, squashed, and only
// while the PR is open, green, mergeable and not marked «Пока не мержи».

const MERGE_SHA = 'f'.repeat(40);
const GREEN = [
  { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SKIPPED' },
  { __typename: 'StatusContext', context: 'Vercel', state: 'SUCCESS' },
];
const OK_AT = '2026-10-13T08:00:00Z';
const okOf = (head, by = 'ana') => ({ by, at: OK_AT, url: `${PR_URL}#issuecomment-30`, head });
const mergeRow = (head, extra = {}) => ({
  url: PAGE_URL, page_id: PAGE, file: PAGE_FILE, title: 'Second post', state: 'pr', pr: PR_URL, branch: `seo/${PAGE}`,
  head, source: 'machine', approved: okOf(head), ...extra,
});
const prView = (head, extra = {}) => ({
  state: 'OPEN', headRefName: `seo/${PAGE}`, headRefOid: head, baseRefName: 'main', isCrossRepository: false, reviewDecision: '',
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', body: '**Зачем эта страница:** чтобы читатель …\n', statusCheckRollup: GREEN,
  comments: [], reviews: [], ...extra,
});
const AFTER_MERGE = { state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: '2026-10-13T09:31:00Z' };
const ghSubs = (fake) => ghCalls(fake).map((a) => `${a[0]} ${a[1]}`);

// A page PR as pr.mjs left it: seo/<page> on origin with the page, and the row naming its head.
async function approvedPage(t, { config = { ui_locale: 'ru' }, row = {} } = {}) {
  const ctx = await setup(t, { config });
  const tip = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { [PAGE_FILE]: PAGE_DOC }, `seo: Second post (${PAGE})`);
  await ctx.writePages([mergeRow(tip, row)]);
  return { ctx, tip };
}
const logLines = async (ctx) => (await readFile(path.join(ctx.ws, 'log.md'), 'utf8').catch(() => '')).split('\n').filter((l) => l.startsWith('- '));

test('merge: an approved PR whose head is the approved one and whose checks are green is squashed with --match-head-commit, logged and recorded as merged by the agent', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  const fake = makeExec({ gh: { view: prView(tip), afterMerge: AFTER_MERGE } });

  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));

  assert.equal(out.outcome, 'merged');
  assert.equal(out.commit, MERGE_SHA);
  assert.deepEqual(ghSubs(fake), ['pr view', 'api --paginate', 'pr merge', 'pr view']);
  const merge = ghCalls(fake)[2];
  assert.deepEqual(merge.slice(0, 3), ['pr', 'merge', '7']);
  assert.equal(merge[merge.indexOf('--repo') + 1], GH_REPO);
  assert.ok(merge.includes('--squash'), merge.join(' '));
  assert.equal(merge[merge.indexOf('--match-head-commit') + 1], tip, 'only the head the owner read is merged');
  assert.equal(merge.some((a) => /^--(admin|auto)$/.test(a)), false, 'never around a rule GitHub enforces');
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.merged_by, 'agent');
  assert.equal(row.merge_sha, MERGE_SHA);
  assert.deepEqual(row.approved, okOf(tip), 'the OK the merge rested on stays on the row');
  assert.deepEqual(await logLines(ctx), [`- 2026-10-13 09:30 UTC · publish · ${PAGE} · смержил PR ${PR_URL} по «ок» от ana · ${MERGE_SHA.slice(0, 7)}`]);
});

test('merge: a push after the OK makes it stale — no merge, the row says so once', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  const moved = 'a'.repeat(40);
  const fake = makeExec({ gh: { view: prView(moved), afterMerge: AFTER_MERGE } });
  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));
  assert.equal(out.outcome, 'stale');
  assert.equal(out.tell, true, 'the first pass that sees it tells the owner');
  assert.deepEqual(ghSubs(fake), ['pr view', 'api --paginate'], 'no merge');
  const [row] = (await ctx.pages()).pages;
  assert.deepEqual(row.approved, okOf(tip), 'the old OK is kept as it was');
  assert.deepEqual(row.merge_hold, { at: NOW.toISOString(), reason: 'stale', head: moved });
  assert.deepEqual(await logLines(ctx), []);

  const again = await succeeded(run(ctx, { action: 'merge', page: PAGE, now: new Date('2026-10-20T09:30:00Z') }, makeExec({ gh: { view: prView(moved) } })));
  assert.equal(again.outcome, 'stale');
  assert.equal(again.tell, false, 'the same hold on the same head is not told twice');
  assert.equal((await ctx.pages()).pages[0].merge_hold.at, NOW.toISOString());
});

test('merge: pending or unknown checks, or a mergeability GitHub has not computed, wait for the next run without a word; red checks hold', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  for (const [extra, outcome] of [
    [{ statusCheckRollup: [...GREEN, { __typename: 'CheckRun', name: 'deploy', status: 'IN_PROGRESS', conclusion: null }] }, 'pending'],
    [{ statusCheckRollup: [{ __typename: 'StatusContext', context: 'Vercel', state: 'PENDING' }] }, 'pending'],
    [{ statusCheckRollup: undefined }, 'pending'],
    [{ mergeable: 'UNKNOWN' }, 'pending'],
    [{ statusCheckRollup: [...GREEN, { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }] }, 'red'],
    [{ statusCheckRollup: [{ __typename: 'StatusContext', context: 'Vercel', state: 'ERROR' }, { __typename: 'CheckRun', status: 'QUEUED', conclusion: null }] }, 'red'],
  ]) {
    const fake = makeExec({ gh: { view: prView(tip, extra), afterMerge: AFTER_MERGE } });
    const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));
    assert.equal(out.outcome, outcome, JSON.stringify(extra));
    assert.deepEqual(ghSubs(fake), ['pr view', 'api --paginate'], `${JSON.stringify(extra)}: no merge`);
    const [row] = (await ctx.pages()).pages;
    assert.equal(row.state, 'pr');
    assert.equal(row.merged_by, undefined);
    assert.equal(row.merge_hold?.reason, outcome === 'red' ? 'red' : undefined, JSON.stringify(extra));
  }
  // No checks at all is no red check: a repo without CI merges once its head is older than ten minutes.
  const none = makeExec({ gh: { view: prView(tip, { statusCheckRollup: [], commits: [{ oid: tip, committedDate: '2026-10-13T09:00:00Z' }] }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, none))).outcome, 'merged');
});

test('merge: «Пока не мержи» or "Do not merge yet" as the PR body\'s first line, an open revision, no OK, or merge_by "owner" never merges', async (t) => {
  for (const body of ['**Пока не мержи.** Я ещё не собрал сайт.\n\n**Зачем эта страница:** …', '\n**Do not merge yet.** The preview audit has not run.\n']) {
    const { ctx, tip } = await approvedPage(t);
    const fake = makeExec({ gh: { view: prView(tip, { body }), afterMerge: AFTER_MERGE } });
    assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake))).outcome, 'not_ready', body);
    assert.deepEqual(ghSubs(fake), ['pr view', 'api --paginate'], body);
  }
  // The words further down the body are no first line.
  const later = await approvedPage(t);
  const fine = makeExec({ gh: { view: prView(later.tip, { body: '**Зачем эта страница:** …\n\nПока не мержи соседний PR.' }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(run(later.ctx, { action: 'merge', page: PAGE }, fine))).outcome, 'merged');

  for (const [opts, outcome] of [
    [{ row: { revise: [{ at: OK_AT, author: 'ana', body: 'Shorten the intro.', url: PR_URL }] } }, 'revise'],
    [{ row: { approved: undefined } }, 'no_ok'],
    [{ config: { ui_locale: 'ru', merge_by: 'owner' } }, 'owner'],
    [{ config: { ui_locale: 'ru', merge_by: 'Owner' } }, 'owner'],
  ]) {
    const { ctx, tip } = await approvedPage(t, opts);
    const fake = makeExec({ gh: { view: prView(tip), afterMerge: AFTER_MERGE } });
    const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));
    assert.equal(out.outcome, outcome, JSON.stringify(opts));
    assert.deepEqual(ghCalls(fake), [], `${outcome}: gh is not even asked`);
  }
});

// A draft PR waits for a gate that has not run or a review record the owner has not given
// (references/write.md §5); an OK on it waits too, without a GitHub refusal to report.
test('merge: a draft PR is never merged, even with the OK and green checks; it waits as a draft', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  const fake = makeExec({ gh: { view: prView(tip, { isDraft: true }), afterMerge: AFTER_MERGE } });
  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));
  assert.equal(out.outcome, 'draft');
  assert.deepEqual(ghSubs(fake), ['pr view', 'api --paginate'], 'no merge is tried');
  assert.ok(ghCalls(fake)[0].join(' ').includes('isDraft'), 'the view asks whether the PR is a draft');
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.merge_hold, undefined);
  assert.equal(row.merged_by, undefined);
});

test('merge: GitHub refusing the merge holds with its line kept on the row; a closed PR is left to publish', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  const fake = makeExec({ gh: { view: prView(tip), fail: 'pr merge', failStderr: 'GraphQL: At least 1 approving review is required by reviewers with write access. (mergePullRequest)\n' } });
  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));
  assert.equal(out.outcome, 'failed');
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.merge_hold.reason, 'failed');
  assert.match(row.merge_hold.detail, /approving review is required/);
  assert.equal(row.merged_by, undefined);

  const closed = makeExec({ gh: { view: prView(tip, { state: 'CLOSED' }) } });
  assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, closed))).outcome, 'not_open');
});

test('merge: a PR behind its base is updated by a merge commit on top of the reviewed head, pushed without force; the OK follows when the page\'s file did not change', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  const main = await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'content/blog/other.md': '---\ntitle: "Other"\n---\n\nOther.\n' }, 'another page merged');
  const fake = makeExec({ gh: { view: prView(tip, { mergeStateStatus: 'BEHIND' }), afterMerge: AFTER_MERGE } });

  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));

  assert.equal(out.outcome, 'updated');
  assert.deepEqual(ghSubs(fake), ['pr view', 'api --paginate'], 'no merge before the checks run on the new head');
  const pushed = (await ctx.refs())[`refs/heads/seo/${PAGE}`];
  assert.notEqual(pushed, tip);
  assert.deepEqual((await g(ctx.origin, 'rev-list', '--parents', '-n', '1', pushed)).split(' ').slice(1), [tip, main], 'a merge of the base on top of the reviewed head: a fast-forward');
  assert.ok(pushCalls(fake).every((args) => !args.some((a) => a.startsWith('+') || a === '--force' || a === '-f')), 'never a force-push');
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.head, pushed);
  assert.deepEqual(row.approved, { ...okOf(tip), head: pushed }, 'the owner\'s text did not change, so the OK stands for the new head');

  // The next run, checks green on the new head: it merges that head.
  const next = makeExec({ gh: { view: prView(pushed), afterMerge: AFTER_MERGE } });
  const merged = await succeeded(run(ctx, { action: 'merge', page: PAGE }, next));
  assert.equal(merged.outcome, 'merged');
  const call = ghCalls(next)[2];
  assert.equal(call[call.indexOf('--match-head-commit') + 1], pushed);
});

test('merge: a real conflict with the base pushes nothing and holds, naming the file', async (t) => {
  const conflict = await approvedPage(t);
  await pushAsSomeoneElse(conflict.ctx, conflict.ctx.defaultBranch, { [PAGE_FILE]: PAGE_DOC.replace('The second post.', 'Written on main.') }, 'main writes the same file');
  const before = (await conflict.ctx.refs())[`refs/heads/seo/${PAGE}`];
  const b = makeExec({ gh: { view: prView(conflict.tip, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }) } });
  const outB = await succeeded(run(conflict.ctx, { action: 'merge', page: PAGE }, b));
  assert.equal(outB.outcome, 'conflict');
  assert.deepEqual(ghSubs(b), ['pr view', 'api --paginate'], 'no merge');
  assert.equal((await conflict.ctx.refs())[`refs/heads/seo/${PAGE}`], before, 'nothing pushed');
  assert.deepEqual(pushCalls(b), []);
  const [row] = (await conflict.ctx.pages()).pages;
  assert.equal(row.merge_hold.reason, 'conflict');
  assert.ok(row.merge_hold.detail.includes(PAGE_FILE), row.merge_hold.detail);
  assert.deepEqual(row.approved, okOf(conflict.tip));
});

test('merge: an update that brings the base\'s edit of the page\'s own file asks for a new OK', async (t) => {
  // The branch only adds the page; main later edits that same file in a way that merges cleanly
  // (the branch never touched the line main changed).
  const ctx = await setup(t, { config: { ui_locale: 'ru' } });
  const doc = '---\ntitle: "Second post"\ndescription: "More."\n---\n\nThe second post.\n\nA second paragraph.\n';
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { [PAGE_FILE]: doc }, 'the page exists on main');
  const tip = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { [PAGE_FILE]: doc.replace('The second post.', 'The second post, revised.') }, 'seo: revise');
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { [PAGE_FILE]: doc.replace('A second paragraph.', 'A second paragraph, edited on main.') }, 'main edits the end');
  await ctx.writePages([mergeRow(tip, { update: true })]);
  const fake = makeExec({ gh: { view: prView(tip, { mergeStateStatus: 'BEHIND' }) } });

  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));

  assert.equal(out.outcome, 'stale');
  const pushed = (await ctx.refs())[`refs/heads/seo/${PAGE}`];
  assert.notEqual(pushed, tip, 'the branch is updated all the same');
  const [row] = (await ctx.pages()).pages;
  assert.deepEqual(row.approved, okOf(tip), 'the OK stays on the head the owner read');
  assert.deepEqual(row.merge_hold, { at: NOW.toISOString(), reason: 'stale', head: pushed });
});

test('merge: on a static-html site an update goes through start and open, which rebuild the blog; merge pushes nothing itself', async (t) => {
  const { ctx, tip } = await approvedPage(t, { config: { ui_locale: 'ru', scaffold_public_dir: 'public' } });
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'content/blog/other.md': '---\ntitle: "Other"\n---\n\nOther.\n' }, 'another page merged');
  const fake = makeExec({ gh: { view: prView(tip, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }) } });
  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));
  assert.equal(out.outcome, 'rebuild');
  assert.equal((await ctx.refs())[`refs/heads/seo/${PAGE}`], tip);
  assert.deepEqual(pushCalls(fake), []);
});

test('approve: the owner\'s «ок» in a session records the head the session showed them, with their words, by "session"; it refuses a PR that is not open or not this page\'s', async (t) => {
  const { ctx, tip } = await approvedPage(t, { row: { approved: undefined, merge_hold: { at: OK_AT, reason: 'stale', head: 'a'.repeat(40) } } });
  const fake = makeExec({ gh: { view: { state: 'OPEN', headRefName: `seo/${PAGE}`, headRefOid: tip } } });

  const out = await succeeded(run(ctx, { action: 'approve', page: PAGE, approveHead: tip.slice(0, 7), said: '  ок,\n мержи ' }, fake));

  assert.equal(out.head, tip);
  assert.deepEqual(ghSubs(fake), ['pr view']);
  const view = ghCalls(fake)[0];
  assert.deepEqual(view.slice(0, 3), ['pr', 'view', '7']);
  assert.equal(view[view.indexOf('--repo') + 1], GH_REPO);
  const [row] = (await ctx.pages()).pages;
  assert.deepEqual(row.approved, { by: 'session', at: NOW.toISOString(), url: PR_URL, head: tip, said: 'ок, мержи' });
  assert.equal(row.merge_hold, undefined, 'a fresh OK ends the old hold');

  for (const view of [{ state: 'MERGED', headRefName: `seo/${PAGE}`, headRefOid: tip }, { state: 'OPEN', headRefName: 'main', headRefOid: tip }]) {
    const refused = makeExec({ gh: { view } });
    const err = await codeOf(() => run(ctx, { action: 'approve', page: PAGE, approveHead: tip }, refused));
    assert.equal(err.code, 'PR_APPROVE_REFUSED', `${JSON.stringify(view)}: ${err.message}`);
  }
  await ctx.writePages([mergeRow(tip, { pr_closed: NOW.toISOString(), approved: undefined })]);
  const none = makeExec();
  assert.equal((await codeOf(() => run(ctx, { action: 'approve', page: PAGE, approveHead: tip }, none))).code, 'PR_NO_PR');
  assert.deepEqual(ghCalls(none), []);
  assert.equal((await ctx.pages()).pages[0].approved, undefined);
});

// M4 (review, 2026-11-30): the OK is about the head the owner was shown. Without --head, or
// with a head the PR has moved past, nothing is recorded.
test('approve needs --head: a missing or malformed head is a usage error, and a PR that moved past the shown head is refused', async (t) => {
  const { ctx, tip } = await approvedPage(t, { row: { approved: undefined } });
  for (const approveHead of [undefined, 'abc', 'not-a-sha']) {
    const fake = makeExec({ gh: { view: { state: 'OPEN', headRefName: `seo/${PAGE}`, headRefOid: tip } } });
    const err = await codeOf(() => run(ctx, { action: 'approve', page: PAGE, approveHead }, fake));
    assert.equal(err.code, 'PR_BAD_ARGS', `${approveHead}: ${err.message}`);
    assert.deepEqual(ghCalls(fake), [], 'nothing is read before the arguments hold');
  }
  const moved = makeExec({ gh: { view: { state: 'OPEN', headRefName: `seo/${PAGE}`, headRefOid: 'a'.repeat(40) } } });
  const err = await codeOf(() => run(ctx, { action: 'approve', page: PAGE, approveHead: tip.slice(0, 7) }, moved));
  assert.equal(err.code, 'PR_APPROVE_REFUSED', err.message);
  assert.match(err.message, /aaaaaaa/);
  assert.equal((await ctx.pages()).pages[0].approved, undefined);
});

// M5: a scheduled run's wrapper exports SEO_MACHINE_UNATTENDED; the deny line in the profile is
// the other layer. A run never records an OK, page or basic.
test('approve refuses under SEO_MACHINE_UNATTENDED, before it reads anything, for a page and for the basic PR', async (t) => {
  const { ctx, tip } = await approvedPage(t, { row: { approved: undefined } });
  const fake = makeExec({ gh: { view: { state: 'OPEN', headRefName: `seo/${PAGE}`, headRefOid: tip } } });
  const err = await codeOf(() => run(ctx, { action: 'approve', page: PAGE, approveHead: tip, env: { SEO_MACHINE_UNATTENDED: '1' } }, fake));
  assert.equal(err.code, 'PR_APPROVE_REFUSED', err.message);
  assert.deepEqual(ghCalls(fake), []);
  assert.equal((await ctx.pages()).pages[0].approved, undefined);

  await writeFile(path.join(ctx.ws, 'basic.json'), JSON.stringify({ pr: PR_URL, head: tip, recorded_at: OK_AT, urls: [`${ORIGIN}/`] }));
  const basic = makeExec({ gh: { view: { state: 'OPEN', headRefName: 'seo-basic/fixes', headRefOid: tip } } });
  const basicErr = await codeOf(() => runBasicPr(ctx, { action: 'approve', approveHead: tip, env: { SEO_MACHINE_UNATTENDED: '1' } }, basic));
  assert.equal(basicErr.code, 'PR_APPROVE_REFUSED', basicErr.message);
  assert.deepEqual(ghCalls(basic), []);
  assert.equal(JSON.parse(await readFile(path.join(ctx.ws, 'basic.json'), 'utf8')).approved, undefined);
});

test('open: a new PR starts with no OK and no merge hold; a revision pushed to the same PR leaves the OK on the head it was given on', async (t) => {
  const ctx = await setup(t);
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC);
  await ctx.body(PAGE);
  const { head } = await succeeded(run(ctx, openParams()));
  let [row] = (await ctx.pages()).pages;
  assert.equal(row.approved, undefined);

  // The OK and the hold of a PR that is gone do not carry into a new PR (gh lists no open one).
  await ctx.writePages([{ ...row, approved: okOf(head), merge_hold: { at: OK_AT, reason: 'red', head } }]);
  await run(ctx, { action: 'remove', page: PAGE });
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  await put(ctx.wt(PAGE), 'content/blog/third.md', '# Third\n');
  await succeeded(run(ctx, openParams(), makeExec({ gh: { createUrl: 'https://github.com/acme/web/pull/8' } })));
  [row] = (await ctx.pages()).pages;
  assert.equal(row.pr, 'https://github.com/acme/web/pull/8');
  assert.equal(row.approved, undefined, 'a new PR needs its own OK');
  assert.equal(row.merge_hold, undefined);

  // A revision on the same PR: the OK stays on the head it was given on, so merge sees it stale.
  const ok = okOf(row.head);
  await ctx.writePages([{ ...row, approved: ok }]);
  await run(ctx, { action: 'remove', page: PAGE });
  await succeeded(run(ctx, { action: 'start', page: PAGE }));
  await put(ctx.wt(PAGE), PAGE_FILE, PAGE_DOC.replace('The second post.', 'The second post, revised.'));
  const reused = makeExec({ gh: { list: JSON.stringify([{ url: 'https://github.com/acme/web/pull/8', number: 8, isCrossRepository: false }]) } });
  await succeeded(run(ctx, openParams(), reused));
  [row] = (await ctx.pages()).pages;
  assert.notEqual(row.head, ok.head);
  assert.deepEqual(row.approved, ok);
});

// ─── The basic PR: record, approve and merge with --basic ───
//
// Product decision, 2026-11-30: the rule covers every PR the skill opens, so the basic path's
// `seo-basic/fixes` PR merges after the owner's «ок» too. The session records the PR after
// each push (`record --basic`, which notes the head and the time); an «ок» comment counts
// only when it came after that time, so a push after the OK voids it.

const BASIC_BRANCH = 'seo-basic/fixes';
const BASIC_FILE = 'public/index.html';
const BASIC_HTML = '<!doctype html><html><head><title>Example — a clear title</title></head><body><h1>Example</h1></body></html>\n';
const RECORDED_AT = '2026-10-13T08:00:00.000Z';
const basicView = (head, extra = {}) => prView(head, { headRefName: BASIC_BRANCH, body: '**Зачем этот PR:** …\n', comments: [], reviews: [], ...extra });
const comment = (id, at, body, login = 'ana', association = 'OWNER') => ({ id, createdAt: at, author: { login }, authorAssociation: association, body, url: `${PR_URL}#issuecomment-${id}` });
const runBasicPr = async (ctx, params, fake = makeExec()) => {
  const { runBasicPr: fn } = await api();
  return fn({ site: SITE, home: ctx.home, env: {}, now: NOW, exec: fake.exec, ...params });
};
const basicJson = async (ctx) => JSON.parse(await readFile(path.join(ctx.ws, 'basic.json'), 'utf8'));
async function basicPr(t, { config = { ui_locale: 'ru' }, basic = {}, mainFirst } = {}) {
  const ctx = await setup(t, { config });
  if (mainFirst) await pushAsSomeoneElse(ctx, ctx.defaultBranch, mainFirst, 'main before the PR');
  const tip = await pushAsSomeoneElse(ctx, BASIC_BRANCH, { [BASIC_FILE]: BASIC_HTML }, 'search fixes');
  await writeFile(path.join(ctx.ws, 'basic.json'), JSON.stringify({ pr: PR_URL, head: tip, recorded_at: RECORDED_AT, urls: [`${ORIGIN}/`], ...basic }, null, 2));
  return { ctx, tip };
}

test('basic record: the open seo-basic/fixes PR is recorded with its head, the time and its pages; the same head keeps the time and the OK, a new head drops both', async (t) => {
  const ctx = await setup(t, { config: { ui_locale: 'ru' } });
  const tip = await pushAsSomeoneElse(ctx, BASIC_BRANCH, { [BASIC_FILE]: BASIC_HTML }, 'search fixes');
  const fake = makeExec({ gh: { view: basicView(tip) } });

  const out = await succeeded(runBasicPr(ctx, { action: 'record', pr: PR_URL, urls: [`${ORIGIN}/`, `${ORIGIN}/pricing`] }, fake));

  assert.equal(out.head, tip);
  assert.deepEqual(await basicJson(ctx), { pr: PR_URL, head: tip, recorded_at: NOW.toISOString(), urls: [`${ORIGIN}/`, `${ORIGIN}/pricing`] });
  const view = ghCalls(fake)[0];
  assert.deepEqual(view.slice(0, 3), ['pr', 'view', '7']);
  assert.equal(view[view.indexOf('--repo') + 1], GH_REPO);

  // The same head again keeps the time, so an «ок» written since still counts.
  const ok = { by: 'session', at: '2026-10-13T09:00:00.000Z', url: PR_URL, head: tip };
  await writeFile(path.join(ctx.ws, 'basic.json'), JSON.stringify({ ...(await basicJson(ctx)), recorded_at: RECORDED_AT, approved: ok }));
  await succeeded(runBasicPr(ctx, { action: 'record', pr: PR_URL, urls: [`${ORIGIN}/`] }, makeExec({ gh: { view: basicView(tip) } })));
  assert.deepEqual(await basicJson(ctx), { pr: PR_URL, head: tip, recorded_at: RECORDED_AT, urls: [`${ORIGIN}/`], approved: ok });

  // A push: a new head, a new time, no OK.
  const moved = await pushAsSomeoneElse(ctx, BASIC_BRANCH, { [BASIC_FILE]: BASIC_HTML.replace('a clear title', 'a clearer title') }, 'fix the title');
  await succeeded(runBasicPr(ctx, { action: 'record', pr: PR_URL, urls: [`${ORIGIN}/`] }, makeExec({ gh: { view: basicView(moved) } })));
  assert.deepEqual(await basicJson(ctx), { pr: PR_URL, head: moved, recorded_at: NOW.toISOString(), urls: [`${ORIGIN}/`] });

  // Refused: a PR of another repo, another branch, a closed PR, a page off the site.
  for (const [params, view, code] of [
    [{ pr: 'https://github.com/other/web/pull/7', urls: [`${ORIGIN}/`] }, basicView(tip), 'PR_NO_PR'],
    [{ pr: PR_URL, urls: [`${ORIGIN}/`] }, basicView(tip, { headRefName: `seo/${PAGE}` }), 'PR_BASIC_REFUSED'],
    [{ pr: PR_URL, urls: [`${ORIGIN}/`] }, basicView(tip, { state: 'CLOSED' }), 'PR_BASIC_REFUSED'],
    [{ pr: PR_URL, urls: ['https://evil.example/'] }, basicView(tip), 'PR_BAD_ARGS'],
    [{ pr: PR_URL, urls: [] }, basicView(tip), 'PR_BAD_ARGS'],
  ]) {
    const err = await codeOf(() => runBasicPr(ctx, { action: 'record', ...params }, makeExec({ gh: { view } })));
    assert.equal(err.code, code, `${JSON.stringify(params)}: ${err.message}`);
  }
});

test('basic record writes the PR body\'s answers for merge_by: the template\'s agent lines stay as they are, "owner" gets the merge button and no «ок» promise, and back', async (t) => {
  for (const locale of ['ru', 'en']) {
    const template = await readFile(new URL(`../templates/pr-body-basic.${locale}.md`, import.meta.url), 'utf8');
    const edits = (fake) => ghCalls(fake).filter((a) => a[0] === 'pr' && a[1] === 'edit');

    const agent = await setup(t, { config: { ui_locale: locale } });
    const tipA = await pushAsSomeoneElse(agent, BASIC_BRANCH, { [BASIC_FILE]: BASIC_HTML }, 'search fixes');
    const same = makeExec({ gh: { view: basicView(tipA, { body: template }) } });
    await succeeded(runBasicPr(agent, { action: 'record', pr: PR_URL, urls: [`${ORIGIN}/`] }, same));
    assert.deepEqual(edits(same), [], `${locale}: the template already says the agent merges`);

    const owner = await setup(t, { config: { ui_locale: locale, merge_by: 'owner' } });
    const tipO = await pushAsSomeoneElse(owner, BASIC_BRANCH, { [BASIC_FILE]: BASIC_HTML }, 'search fixes');
    const fake = makeExec({ gh: { view: basicView(tipO, { body: template }) } });
    await succeeded(runBasicPr(owner, { action: 'record', pr: PR_URL, urls: [`${ORIGIN}/`] }, fake));
    const [edit] = edits(fake);
    assert.ok(edit, `${locale}: no pr edit`);
    assert.deepEqual(edit.slice(0, 5), ['pr', 'edit', '7', '--repo', GH_REPO]);
    const body = edit[edit.indexOf('--body') + 1];
    assert.match(body, /^- \*\*Merge pull request:\*\* /m, locale);
    assert.doesNotMatch(body, /Правки подходят|The fixes look right/, locale);
    assert.doesNotMatch(body, /«ок» снова|“ok” again/, `${locale}: no promise that an OK merges`);
    assert.ok(body.includes(locale === 'ru' ? '**Close pull request:** сайт остаётся как есть' : '**Close pull request:** the site stays as it is'), `${locale}: the rest stays`);
    assert.equal((await basicJson(owner)).head, tipO, `${locale}: recorded`);

    // The owner's body back under the agent: the template's lines again.
    const back = makeExec({ gh: { view: basicView(tipA, { body }) } });
    await succeeded(runBasicPr(agent, { action: 'record', pr: PR_URL, urls: [`${ORIGIN}/`] }, back));
    assert.equal(edits(back)[0]?.[edits(back)[0].indexOf('--body') + 1], template, `${locale}: round trip`);
  }
});

test('basic merge: an «ок» in the PR after the record merges the recorded head, squashed with --match-head-commit, logged and recorded; an «ок» before the record does not count', async (t) => {
  const { ctx, tip } = await basicPr(t);
  const early = makeExec({ gh: { view: basicView(tip, { comments: [comment('20', '2026-10-13T07:59:00Z', 'ок')] }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(runBasicPr(ctx, { action: 'merge' }, early))).outcome, 'no_ok', 'an OK written before the last push covers an older head');
  assert.deepEqual(ghSubs(early), ['pr view', 'api --paginate', 'api repos/acme/web/collaborators/ana/permission'], 'an OK counts only from someone who can write');

  const fake = makeExec({ gh: { view: basicView(tip, { comments: [comment('20', '2026-10-13T07:59:00Z', 'ок'), comment('21', '2026-10-13T09:00:00Z', 'Ок')] }), afterMerge: AFTER_MERGE } });
  const out = await succeeded(runBasicPr(ctx, { action: 'merge' }, fake));

  assert.equal(out.outcome, 'merged');
  assert.equal(out.commit, MERGE_SHA);
  const merge = ghCalls(fake).find((a) => a[1] === 'merge');
  assert.deepEqual(merge.slice(0, 3), ['pr', 'merge', '7']);
  assert.ok(merge.includes('--squash'));
  assert.equal(merge[merge.indexOf('--match-head-commit') + 1], tip);
  assert.equal(merge.some((a) => /^--(admin|auto)$/.test(a)), false);
  const basic = await basicJson(ctx);
  assert.deepEqual(basic.merged, { commit: MERGE_SHA, at: AFTER_MERGE.mergedAt, by: 'agent' });
  assert.equal(basic.merged_by, 'agent');
  assert.equal(basic.merge_sha, MERGE_SHA);
  assert.deepEqual(await logLines(ctx), [`- 2026-10-13 09:30 UTC · publish · базовая оптимизация · смержил PR ${PR_URL} по «ок» от ana · ${MERGE_SHA.slice(0, 7)}`]);
});

test('basic merge: a request after the OK holds once as a revision; the owner\'s «ок» in the session after it merges', async (t) => {
  const { ctx, tip } = await basicPr(t);
  const comments = [comment('21', '2026-10-13T09:00:00Z', 'ок'), comment('22', '2026-10-13T09:10:00Z', 'Поменяй заголовок на главной')];
  const first = await succeeded(runBasicPr(ctx, { action: 'merge' }, makeExec({ gh: { view: basicView(tip, { comments }) } })));
  assert.equal(first.outcome, 'revise');
  assert.equal(first.tell, true);
  assert.equal((await basicJson(ctx)).merge_hold.reason, 'revise');
  const again = await succeeded(runBasicPr(ctx, { action: 'merge' }, makeExec({ gh: { view: basicView(tip, { comments }) } })));
  assert.equal(again.outcome, 'revise');
  assert.equal(again.tell, false, 'told once per head');

  // «ок» said to the agent in the session, after the request: approve records it, merge merges.
  const approved = await succeeded(runBasicPr(ctx, { action: 'approve', approveHead: tip.slice(0, 7), said: 'ок' }, makeExec({ gh: { view: basicView(tip) } })));
  assert.equal(approved.head, tip);
  const basic = await basicJson(ctx);
  assert.deepEqual(basic.approved, { by: 'session', at: NOW.toISOString(), url: PR_URL, head: tip, said: 'ок' });
  assert.equal(basic.merge_hold, undefined);
  const fake = makeExec({ gh: { view: basicView(tip, { comments }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(runBasicPr(ctx, { action: 'merge' }, fake))).outcome, 'merged');
  assert.match((await logLines(ctx)).at(-1), /по «ок» в сессии/);
});

test('basic merge: a push after the record, a draft, «Пока не мержи», red or pending checks, merge_by "owner" and an outsider\'s «ок» never merge', async (t) => {
  const ok = [comment('21', '2026-10-13T09:00:00Z', 'ок')];
  for (const [opts, view, outcome] of [
    [{}, (tip) => basicView('a'.repeat(40), { comments: ok }), 'stale'],
    [{}, (tip) => basicView(tip, { comments: ok, isDraft: true }), 'draft'],
    [{}, (tip) => basicView(tip, { comments: ok, body: '**Пока не мержи.** Жду ключ.\n' }), 'not_ready'],
    [{}, (tip) => basicView(tip, { comments: ok, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }), 'red'],
    [{}, (tip) => basicView(tip, { comments: ok, statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: null }] }), 'pending'],
    [{ config: { ui_locale: 'ru', merge_by: 'owner' } }, (tip) => basicView(tip, { comments: ok }), 'owner'],
    [{}, (tip) => basicView(tip, { comments: [comment('23', '2026-10-13T09:00:00Z', 'ок', 'stranger', 'NONE')] }), 'no_ok'],
  ]) {
    const { ctx, tip } = await basicPr(t, opts);
    const fake = makeExec({ gh: { view: view(tip), afterMerge: AFTER_MERGE } });
    const out = await succeeded(runBasicPr(ctx, { action: 'merge' }, fake));
    assert.equal(out.outcome, outcome, `${outcome}: ${JSON.stringify(view(tip)).slice(0, 120)}`);
    assert.equal(ghCalls(fake).some((a) => a[1] === 'merge'), false, `${outcome}: no merge`);
    assert.equal((await basicJson(ctx)).merged, undefined);
  }
});

test('basicWord compares times, not strings: GitHub\'s whole-second times and the record\'s milliseconds order by the clock', async () => {
  const { basicWord } = await api();
  const H = 'b'.repeat(40);
  const word = (at, extra) => ({ at, author: 'ana', url: `${PR_URL}#c`, approval: false, request: false, ...extra });
  // Half a second before the record: as a string «…08:00:00Z» sorts after «…08:00:00.500Z».
  assert.equal(basicWord({ head: H, recorded_at: '2026-10-13T08:00:00.500Z' }, [word('2026-10-13T08:00:00Z', { approval: true })]), null);
  // The session's OK half a second after a request: the OK is the last word.
  const last = basicWord(
    { head: H, recorded_at: '2026-10-13T07:00:00.000Z', approved: { by: 'session', at: '2026-10-13T09:00:00.500Z', url: PR_URL, head: H } },
    [word('2026-10-13T09:00:00Z', { request: true, body: 'поменяй заголовок' })],
  );
  assert.equal(last?.ok?.by, 'session', JSON.stringify(last));
});

test('basic merge: a head past the recorded one with an «ок» after the record holds with the fix in the detail: record the new head, then ask for an «ок»', async (t) => {
  const { ctx, tip } = await basicPr(t);
  const moved = 'a'.repeat(40);
  const out = await succeeded(runBasicPr(ctx, { action: 'merge' }, makeExec({ gh: { view: basicView(moved, { comments: [comment('21', '2026-10-13T09:00:00Z', 'ок')] }) } })));
  assert.equal(out.outcome, 'stale');
  const hold = (await basicJson(ctx)).merge_hold;
  assert.equal(hold.next, 'record');
  assert.match(hold.detail, new RegExp(`at ${moved.slice(0, 7)}, not at the recorded ${tip.slice(0, 7)}`));
  assert.match(hold.detail, /pr\.mjs record --basic/);
  assert.match(hold.detail, /«ок»/);

  // An «ок» from before the record names an older head: the plain stale hold.
  const early = await basicPr(t);
  await succeeded(runBasicPr(early.ctx, { action: 'merge' }, makeExec({ gh: { view: basicView(moved, { reviews: [{ id: 'R1', author: { login: 'ana' }, authorAssociation: 'OWNER', body: '', submittedAt: '2026-10-13T07:00:00Z', state: 'APPROVED', commit: { oid: early.tip } }] }) } })));
  assert.equal((await basicJson(early.ctx)).merge_hold?.next, undefined);
});

test('basic merge with no checks: the head\'s age counts from the record too, so a PR recorded a minute ago waits', async (t) => {
  const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();
  const { ctx, tip } = await basicPr(t, { basic: { recorded_at: ago(60 * 1000) } });
  const view = basicView(tip, { comments: [comment('21', ago(30 * 1000), 'ок')], statusCheckRollup: [], commits: [{ oid: tip, committedDate: ago(60 * 60 * 1000) }] });
  const fake = makeExec({ gh: { view, afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(runBasicPr(ctx, { action: 'merge' }, fake))).outcome, 'pending');
  assert.equal(ghCalls(fake).some((a) => a[1] === 'merge'), false);
});

test('basic merge: a PR behind its base gets the base merged on top without force; the OK follows when the PR\'s own files are unchanged, and is stale when the base edited one of them', async (t) => {
  const ok = [comment('21', '2026-10-13T09:00:00Z', 'ок')];
  const { ctx, tip } = await basicPr(t);
  const main = await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'content/blog/other.md': '---\ntitle: "Other"\n---\n\nOther.\n' }, 'another change on main');
  const fake = makeExec({ gh: { view: basicView(tip, { comments: ok, mergeStateStatus: 'BEHIND' }) } });
  const out = await succeeded(runBasicPr(ctx, { action: 'merge' }, fake));
  assert.equal(out.outcome, 'updated');
  const pushed = (await ctx.refs())[`refs/heads/${BASIC_BRANCH}`];
  assert.deepEqual((await g(ctx.origin, 'rev-list', '--parents', '-n', '1', pushed)).split(' ').slice(1), [tip, main]);
  assert.ok(pushCalls(fake).every((args) => !args.some((a) => a.startsWith('+') || a === '--force' || a === '-f')), 'never a force-push');
  let basic = await basicJson(ctx);
  assert.equal(basic.head, pushed);
  assert.deepEqual(basic.approved, { by: 'ana', at: '2026-10-13T09:00:00Z', url: `${PR_URL}#issuecomment-21`, head: pushed });
  const next = makeExec({ gh: { view: basicView(pushed, { comments: ok }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(runBasicPr(ctx, { action: 'merge' }, next))).outcome, 'merged');

  // The base edits a file the PR changes, in a way that merges cleanly: the owner read other text.
  const base = '<!doctype html>\n<html>\n<head>\n<title>Old</title>\n</head>\n<body>\n<h1>Example</h1>\n<p>Text.</p>\n</body>\n</html>\n';
  const two = await basicPr(t, { mainFirst: { 'public/about.html': base } });
  const branchTip = await pushAsSomeoneElse(two.ctx, BASIC_BRANCH, { 'public/about.html': base.replace('<title>Old</title>', '<title>About Example</title>') }, 'about title');
  await writeFile(path.join(two.ctx.ws, 'basic.json'), JSON.stringify({ ...(await basicJson(two.ctx)), head: branchTip }));
  await pushAsSomeoneElse(two.ctx, two.ctx.defaultBranch, { 'public/about.html': base.replace('<p>Text.</p>', '<p>New text on main.</p>') }, 'main edits the about page');
  const stale = await succeeded(runBasicPr(two.ctx, { action: 'merge' }, makeExec({ gh: { view: basicView(branchTip, { comments: ok, mergeStateStatus: 'BEHIND' }) } })));
  assert.equal(stale.outcome, 'stale');
  basic = await basicJson(two.ctx);
  assert.notEqual(basic.head, branchTip);
  assert.equal(basic.recorded_at, NOW.toISOString(), 'an «ок» from before the update no longer counts');
  assert.equal(basic.approved, undefined);
});

// ─── The review round on the agent's merge (2026-11-30) ───

const REQUEST_AT = '2026-10-13T08:30:00Z';
const objection = (id = 'IC_40', at = REQUEST_AT) => ({ id, createdAt: at, author: { login: 'ana' }, authorAssociation: 'OWNER', body: 'Стоп, цена неверна', url: `${PR_URL}#issuecomment-40` });

test('H1: an OK, then a request, then reply --no-edit at the same head: the OK is gone and merge says no_ok', async (t) => {
  const { ctx, tip } = await approvedPage(t, { row: { revise: [{ at: REQUEST_AT, author: 'ana', body: 'Стоп, цена неверна', url: `${PR_URL}#issuecomment-40` }], revise_head: 'x', comments_seen_ids: ['IC_30', 'IC_40'] } });
  await writeFile(replyPath(ctx), 'Цена верная: 9 €, как на странице тарифов.\n');
  await succeeded(run(ctx, { action: 'reply', page: PAGE, noEdit: true }));
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.approved, undefined, 'the owner answers the reply with a new «ок»');
  assert.equal(row.revise, undefined);
  const fake = makeExec({ gh: { view: prView(tip, { comments: [objection()] }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake))).outcome, 'no_ok');
  assert.equal(ghCalls(fake).some((a) => a[1] === 'merge'), false);
});

test('H1 and H3: merge reads the thread itself; a request after the OK drops it, an unseen one holds it, and a failed read merges nothing', async (t) => {
  const after = await approvedPage(t, { row: { comments_seen_ids: ['IC_40'] } });
  const seenLater = makeExec({ gh: { view: prView(after.tip, { comments: [objection()] }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(run(after.ctx, { action: 'merge', page: PAGE }, seenLater))).outcome, 'revise');
  assert.equal(ghCalls(seenLater).some((a) => a[1] === 'merge'), false);
  assert.equal((await after.ctx.pages()).pages[0].approved, undefined, 'the last word was an objection');

  // A request from before the OK that no publish pass has read yet: no merge, the OK stays.
  const unseen = await approvedPage(t, { row: { comments_seen_ids: [] } });
  const early = makeExec({ gh: { view: prView(unseen.tip, { comments: [objection('IC_41', '2026-10-13T07:00:00Z')] }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(run(unseen.ctx, { action: 'merge', page: PAGE }, early))).outcome, 'revise');
  assert.equal(ghCalls(early).some((a) => a[1] === 'merge'), false);
  assert.deepEqual((await unseen.ctx.pages()).pages[0].approved, okOf(unseen.tip));

  // The line comments fail: nothing merges.
  const failed = await approvedPage(t);
  const broken = makeExec({ gh: { view: prView(failed.tip), afterMerge: AFTER_MERGE, fail: 'api', failStderr: 'HTTP 403: API rate limit exceeded\n' } });
  assert.equal((await succeeded(run(failed.ctx, { action: 'merge', page: PAGE }, broken))).outcome, 'gh');
  assert.equal(ghCalls(broken).some((a) => a[1] === 'merge'), false);
});

test('M1: no checks at all merge only on a head older than ten minutes; GitHub\'s merge state must be clean, BLOCKED holds once', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  const commitAt = (ms) => [{ oid: tip, committedDate: new Date(NOW.getTime() - ms).toISOString() }];
  for (const [extra, outcome] of [
    [{ statusCheckRollup: [], commits: commitAt(2 * 60 * 1000) }, 'pending'],
    [{ statusCheckRollup: [] }, 'pending'],
    [{ mergeStateStatus: 'UNSTABLE' }, 'pending'],
    [{ mergeStateStatus: 'UNKNOWN' }, 'pending'],
  ]) {
    const fake = makeExec({ gh: { view: prView(tip, extra), afterMerge: AFTER_MERGE } });
    assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake))).outcome, outcome, JSON.stringify(extra));
    assert.equal(ghCalls(fake).some((a) => a[1] === 'merge'), false, JSON.stringify(extra));
  }
  const blocked = makeExec({ gh: { view: prView(tip, { mergeStateStatus: 'BLOCKED' }), afterMerge: AFTER_MERGE } });
  const held = await succeeded(run(ctx, { action: 'merge', page: PAGE }, blocked));
  assert.equal(held.outcome, 'blocked');
  assert.equal(held.tell, true);
  assert.equal(ghCalls(blocked).some((a) => a[1] === 'merge'), false);
  const old = makeExec({ gh: { view: prView(tip, { statusCheckRollup: [], commits: commitAt(20 * 60 * 1000) }), afterMerge: AFTER_MERGE } });
  assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, old))).outcome, 'merged');
});

test('no checks: the head\'s age counts from the latest of its commit time, the machine\'s push and the first sighting, so an old commit pushed a minute ago waits', async (t) => {
  const ago = (ms) => new Date(NOW.getTime() - ms).toISOString();
  for (const [row, outcome] of [
    [{ pushed_at: ago(2 * 60 * 1000) }, 'pending'],
    [{ pushed_at: ago(30 * 60 * 1000), head_seen: 'tip', headSeenAt: ago(60 * 1000) }, 'pending'],
    [{ pushed_at: ago(30 * 60 * 1000) }, 'merged'],
  ]) {
    const { ctx, tip } = await approvedPage(t);
    const extra = { pushed_at: row.pushed_at, ...(row.head_seen ? { head_seen: { oid: tip, at: row.headSeenAt } } : {}) };
    await ctx.writePages([mergeRow(tip, extra)]);
    const fake = makeExec({ gh: { view: prView(tip, { statusCheckRollup: [], commits: [{ oid: tip, committedDate: ago(60 * 60 * 1000) }] }), afterMerge: AFTER_MERGE } });
    assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake))).outcome, outcome, JSON.stringify(row));
  }
});

test('M3 and the base: a review that still asks for changes holds; a PR into another branch or from a fork never merges', async (t) => {
  for (const [extra, outcome, detail] of [
    [{ reviewDecision: 'CHANGES_REQUESTED' }, 'changes_requested', null],
    [{ baseRefName: 'release' }, 'failed', /into release, not main/],
    [{ isCrossRepository: true }, 'failed', /fork/],
  ]) {
    const { ctx, tip } = await approvedPage(t);
    const fake = makeExec({ gh: { view: prView(tip, extra), afterMerge: AFTER_MERGE } });
    const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, fake));
    assert.equal(out.outcome, outcome, JSON.stringify(extra));
    assert.equal(out.tell, true);
    assert.equal(ghCalls(fake).some((a) => a[1] === 'merge'), false);
    const [row] = (await ctx.pages()).pages;
    assert.equal(row.merge_hold.reason, outcome);
    if (detail) assert.match(row.merge_hold.detail, detail);
  }
});

test('M6 and the hold: a closed PR drops the OK and the hold; red, then pending, then red is told once', async (t) => {
  const { ctx, tip } = await approvedPage(t, { row: { merge_hold: { at: OK_AT, reason: 'red', head: 'a'.repeat(40) } } });
  const closed = makeExec({ gh: { view: prView(tip, { state: 'CLOSED' }) } });
  assert.equal((await succeeded(run(ctx, { action: 'merge', page: PAGE }, closed))).outcome, 'not_open');
  let [row] = (await ctx.pages()).pages;
  assert.equal(row.approved, undefined, 'closing ends the OK');
  assert.equal(row.merge_hold, undefined);

  const flap = await approvedPage(t);
  const red = { statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }] };
  const pending = { statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null }] };
  const tells = [];
  for (const extra of [red, pending, red]) {
    const out = await succeeded(run(flap.ctx, { action: 'merge', page: PAGE }, makeExec({ gh: { view: prView(flap.tip, extra) } })));
    tells.push(`${out.outcome}:${out.tell}`);
  }
  assert.deepEqual(tells, ['red:true', 'pending:false', 'red:false']);
  [row] = (await flap.ctx.pages()).pages;
  assert.equal(row.merge_hold.reason, 'red');
});

test('an update keeps the OK only when the base changed none of the PR\'s own files, not just the page; it records when it pushed', async (t) => {
  const data = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
  const ctx = await setup(t, { config: { ui_locale: 'ru' } });
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'public/data.txt': data }, 'data on main');
  const tip = await pushAsSomeoneElse(ctx, `seo/${PAGE}`, { [PAGE_FILE]: PAGE_DOC, 'public/data.txt': data.replace('line 1', 'line one') }, 'seo: page and data');
  await pushAsSomeoneElse(ctx, ctx.defaultBranch, { 'public/data.txt': data.replace('line 5', 'line five') }, 'main edits the data');
  await ctx.writePages([mergeRow(tip)]);
  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, makeExec({ gh: { view: prView(tip, { mergeStateStatus: 'BEHIND' }) } })));
  assert.equal(out.outcome, 'stale', 'the base edited a file the PR changes');
  const pushed = (await ctx.refs())[`refs/heads/seo/${PAGE}`];
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.head, pushed);
  assert.equal(row.pushed_at, PUSHED.toISOString(), 'taken after the push succeeded');
  assert.deepEqual(row.approved, okOf(tip));
});

test('a merge whose log line cannot be written still records the merged row', async (t) => {
  const { ctx, tip } = await approvedPage(t);
  await mkdir(path.join(ctx.ws, 'log.md'));
  const out = await succeeded(run(ctx, { action: 'merge', page: PAGE }, makeExec({ gh: { view: prView(tip), afterMerge: AFTER_MERGE } })));
  assert.equal(out.outcome, 'merged');
  const [row] = (await ctx.pages()).pages;
  assert.equal(row.merged_by, 'agent');
  assert.equal(row.merge_sha, MERGE_SHA);
});

test('open writes the PR body\'s first answer for merge_by, and a new PR drops an older PR\'s merged_by and merge_sha', async (t) => {
  const agentLine = '- **Страница нравится:** напиши «ок»: следующий запуск смержит PR и отправит страницу в поиск после деплоя.';
  const ownerLine = '- **Merge pull request:** публикуем. После деплоя я проверю страницу на сайте и отправлю её в поисковики.';
  const body = (line) => `**Зачем эта страница:** …\n\n**Что значит твой ответ**\n\n${line}\n- **Комментарий в PR:** напиши в PR, что поменять.\n`;
  const owner = await setup(t, { config: { ui_locale: 'ru', merge_by: 'owner' } });
  await succeeded(run(owner, { action: 'start', page: PAGE }));
  await put(owner.wt(PAGE), PAGE_FILE, PAGE_DOC);
  await owner.body(PAGE, body(agentLine));
  await succeeded(run(owner, openParams()));
  assert.equal(await readFile(owner.bodyPath(PAGE), 'utf8'), body(ownerLine), 'the owner merges: the body says so');

  const agent = await setup(t, { config: { ui_locale: 'ru' } });
  await agent.writePages([{ url: PAGE_URL, page_id: PAGE, source: 'machine', state: 'live', merged_by: 'agent', merge_sha: MERGE_SHA }]);
  await succeeded(run(agent, { action: 'start', page: PAGE }));
  await put(agent.wt(PAGE), PAGE_FILE, PAGE_DOC);
  await agent.body(PAGE, body(ownerLine));
  await succeeded(run(agent, openParams()));
  assert.equal(await readFile(agent.bodyPath(PAGE), 'utf8'), body(agentLine));
  const [row] = (await agent.pages()).pages;
  assert.equal(row.merged_by, undefined, 'a new PR is not merged by anyone yet');
  assert.equal(row.merge_sha, undefined);
});

test('basic merge: an «ок» from a collaborator who can only read is no OK', async (t) => {
  const { ctx, tip } = await basicPr(t);
  const fake = makeExec({ gh: { view: basicView(tip, { comments: [comment('21', '2026-10-13T09:00:00Z', 'ок', 'bo', 'COLLABORATOR')] }), afterMerge: AFTER_MERGE, permissions: { bo: 'read' } } });
  assert.equal((await succeeded(runBasicPr(ctx, { action: 'merge' }, fake))).outcome, 'no_ok');
  assert.equal(ghCalls(fake).some((a) => a[1] === 'merge'), false);
});
