#!/usr/bin/env node
// PR run: the only path from an unattended session to the product repo's remote.
// `start` makes the page's worktree on seo/<page-id>, `open` checks the change set
// against the surface allowlist, commits, pushes seo/<page-id> and opens (or
// reuses) the pull request, `remove` drops the worktree. `approve` records the
// owner's «ок» given in a session, and `merge` squashes the page's PR once the
// owner's OK covers its head and its checks are green. The permission profile
// allows this script instead of raw `git push` / `gh pr create`, so every write is
// pinned here: the branch, the refspec, the gh --repo, the worktree and body-file
// paths all derive from the checked page id and the workspace, never from an
// argument. The worktree's git dir comes from the product repo's own registration,
// never from the editable `<wt>/.git`, and what is pushed is the commit that passed
// the check, by its sha.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { appStoreConfig, freeCampaign, pageCampaign } from './lib/campaign.mjs';
import { parseFrontmatter, ROOT_SEGMENT } from './lib/inventory.mjs';
import { briefFormat, briefFormatField, formatsOf, resolveFormat } from './lib/strategy.mjs';
import { approvePack } from './lib/paste.mjs';
import { resolveWorkspace, readJson, repoSubdir, writeJson, siteHost, appendLog } from './lib/workspace.mjs';
import { siteArg } from './lib/args.mjs';
import { githubRepoFromUrl, pullOf, REPLY_MARKER, readThread, laterThan } from './lib/github.mjs';

const USAGE = [
  'usage: node scripts/pr.mjs start  --site <host> --page <page-id>',
  '       node scripts/pr.mjs open   --site <host> --page <page-id> --file <path-in-repo> --url <production URL> [--locale <l>] [--draft] [--scaffold nextjs-app|static-html]',
  '       node scripts/pr.mjs remove --site <host> --page <page-id> [--discard]',
  '       node scripts/pr.mjs reply  --site <host> --page <page-id> [--no-edit]',
  '       node scripts/pr.mjs approve --site <host> --page <page-id> --head <sha or pack version> --said "<owner\'s words>"',
  '       node scripts/pr.mjs merge  --site <host> --page <page-id>',
  '       node scripts/pr.mjs record  --site <host> --basic --pr <PR url> --url <page URL> [--url <page URL> …]',
  '       node scripts/pr.mjs approve --site <host> --basic --head <sha> --said "<owner\'s words>"',
  '       node scripts/pr.mjs merge   --site <host> --basic',
].join('\n');
const ACTIONS = new Set(['start', 'open', 'remove', 'reply', 'approve', 'merge']);
const BASIC_ACTIONS = new Set(['record', 'approve', 'merge']);
// GitHub refuses a comment above 65 536 characters; the marker needs room.
const MAX_REPLY = 60_000;
const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
const GH_REPO = /^[\w.-]+\/[\w.-]+$/;
const BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const BLOCK_INDICATORS = new Set(['|', '>', '|-', '>-', '|+', '>+']);
const FINISHED_STATES = new Set(['merged', 'live', 'indexed']);
const SYMLINK_MODE = '120000';
const SUBMODULE_MODE = '160000';
const EXECUTABLE_MODE = '100755';
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const SHA = /^[0-9a-f]{40,64}$/;
const DIFF_FLAGS = ['--no-renames', '--ignore-submodules=none'];

// The static-html builder the skill ships. The gate rebuilds the blog with this
// copy, never with the product's, and the product's seo/build-blog.mjs must equal it.
const BUILDER_TEMPLATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'scaffolds', 'static-html', 'seo', 'build-blog.mjs');
const BLOG_SOURCE = /^content\/blog\/[a-z0-9][a-z0-9-]*\.md$/;
const SEO_FILES = ['seo/build-blog.mjs', 'seo/blog.config.json'];
const MAX_TEXT = 2 * 1024 * 1024;
// A page source above this is refused, by the gate and by the builder: the parser stays fast below it.
const MAX_PAGE = 256 * 1024;
// What the builder leaves in each file it writes: a tag in a page's head, a copy's last line.
const BUILT = {
  '.html': (bytes) => bytes.includes('<meta name="generator" content="seo-machine build-blog">'),
  '.md': (bytes) => bytes.toString('latin1').trimEnd().endsWith('<!-- seo-machine build-blog -->'),
};

// The names Next.js reads an app's proxy (Next 16) or middleware from, `pageExtensions` of the
// app's own included (middleware.page.ts); a test, a type or a config file is none. An app has
// one, at its root or in src/.
const NEXT_PROXY = /^(?:proxy|middleware)\.(?!(?:.*\.)?(?:test|spec|d|conf|config)\.)(?:[\w-]+\.)*[cm]?[jt]sx?$/;

// Extra paths a scaffold may touch. nextjs-app: `<word>` is the last segment of
// the first surface dir, its folder under app/ or src/app/, directly or under one
// [segment] or (group); in a monorepo every path sits under `scaffold_package_dir`
// (`pkg`), except the lockfiles, which may also sit at the repo root. Its proxy may only
// be added, to an app that has none (`secondProxies`). static-html: the builder and
// its config under seo/, and robots.txt and sitemap.xml in the folder the host serves
// (`scaffold_public_dir`); the Markdown source and the generated blog/ there are allowed
// on their own.
const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
// A scaffold template's placeholder (`__SITE_NAME__`, `__CTA_URL__`) the recipe replaces before open.
const PLACEHOLDER = /__[A-Z][A-Z_]*__/;
const SCAFFOLDS = {
  'static-html': ({ publicDir }) => {
    const pub = publicDir === '.' ? '' : `${publicDir}/`;
    return { prefixes: [], files: [...SEO_FILES, `${pub}robots.txt`, `${pub}sitemap.xml`] };
  },
  'nextjs-app': ({ word, packageDir }) => {
    const pkg = packageDir === null || packageDir === '.' ? '' : `${packageDir}/`;
    const routers = [`${pkg}app/`, `${pkg}src/app/`];
    return {
      prefixes: routers.map((r) => `${r}${word}/`),
      // The same folder under one [segment] or (group), the root-layout shape detect reads:
      // app/[locale]/blog/…, never app/[locale]/page.tsx or a deeper segment.
      under: (p) => routers.some((r) => {
        if (!p.startsWith(r)) return false;
        const parts = p.slice(r.length).split('/');
        return parts.length > 2 && ROOT_SEGMENT.test(parts[0]) && parts[1] === word;
      }),
      files: [
        ...[
          'mdx-components.tsx', 'src/mdx-components.tsx',
          'app/robots.ts', 'src/app/robots.ts', 'public/robots.txt',
          'next.config.js', 'next.config.mjs', 'next.config.ts',
          'package.json', ...LOCKFILES,
        ].map((f) => `${pkg}${f}`),
        ...LOCKFILES,
      ],
      proxies: ['', 'src/'].flatMap((dir) => [`${pkg}${dir}proxy.ts`, `${pkg}${dir}middleware.ts`]),
    };
  },
};

// One argument for a POSIX shell: single quotes, each ' written as '\''.
const shellArg = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

function prError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const execFileAsync = promisify(execFile);
// `opts.encoding: 'buffer'` returns stdout as bytes (blobs are read that way, never decoded).
const defaultExec = (cmd, args, opts = {}) =>
  execFileAsync(cmd, args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 300_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    ...(opts.encoding ? { encoding: opts.encoding } : {}),
  });

// git's first meaningful line: `!`, `error:`, `fatal:`, `hint:` or `CONFLICT`, in stderr then
// stdout; else the first non-empty line of stderr, of stdout, of the message.
const MEANINGFUL = /^\s*!|^error:|^fatal:|^hint:|^CONFLICT/;
export function meaningfulLine(err) {
  const sources = [err?.stderr, err?.stdout].map((s) => String(s ?? '').split('\n'));
  for (const lines of sources) {
    const line = lines.find((l) => MEANINGFUL.test(l));
    if (line) return line.trim();
  }
  for (const lines of [...sources, String(err?.message ?? '').split('\n')]) {
    const line = lines.find((l) => l.trim());
    if (line) return line.trim();
  }
  return '';
}
const succeeds = (promise) => promise.then(() => true, () => false);

export { githubRepoFromUrl };

// `git diff --raw -z` → one entry per path. With --no-renames every entry has
// one path; a rename or copy that still slips through is kept under both names.
function parseRawDiff(out) {
  const tokens = out.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i].startsWith(':')) continue;
    const [, newMode, oldOid, , status] = tokens[i].slice(1).split(' ');
    entries.push({ newMode, oldOid, path: tokens[++i] });
    if (/^[RC]/.test(status)) entries.push({ newMode, oldOid, path: tokens[++i] });
  }
  return entries;
}

// Plain text: valid UTF-8 (a UTF-8 BOM is dropped), no control character but tab,
// newline and carriage return. A UTF-16 file fails here, whatever its BOM says.
function plainText(buf) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
  if (text.startsWith('﻿')) text = text.slice(1);
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) ? null : text;
}

const XML_DECL = /^<\?xml\s+version\s*=\s*(["'])1\.[01]\1(?:\s+encoding\s*=\s*(["'])utf-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?>/i;
const W3C_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

// The root sitemap.xml: an XML declaration, then a plain <urlset> or <sitemapindex>
// in the sitemaps.org namespace holding only <loc> and an optional <lastmod> per
// entry. No DOCTYPE, comment, other processing instruction or namespace. null = fine.
export function rootSitemapProblem(buf) {
  const text = plainText(buf);
  if (text === null) return 'not plain UTF-8 text';
  const decl = text.match(XML_DECL);
  if (!decl) return 'no XML declaration at the start';
  const root = /\s*<(urlset|sitemapindex)\s+xmlns\s*=\s*(["'])http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9\2\s*>/y;
  root.lastIndex = decl[0].length;
  const top = root.exec(text);
  if (!top) return 'not a plain <urlset> or <sitemapindex> in the sitemaps.org namespace alone';
  const item = top[1] === 'urlset' ? 'url' : 'sitemap';
  const entry = new RegExp(`\\s*<${item}>\\s*<loc>([^<]*)</loc>\\s*(?:<lastmod>([^<]*)</lastmod>\\s*)?</${item}>`, 'y');
  let at = root.lastIndex;
  for (;;) {
    entry.lastIndex = at;
    const e = entry.exec(text);
    if (!e) break;
    if (/&(?!(?:amp|lt|gt|quot|apos);)/.test(e[1])) return 'a <loc> with a bare & or an entity other than the five XML ones';
    let loc;
    try {
      loc = new URL(e[1].trim().replace(/&(amp|lt|gt|quot|apos);/g, (m, n) => XML_ENTITIES[n]));
    } catch {
      return `a <loc> that is not an absolute URL`;
    }
    if (!['http:', 'https:'].includes(loc.protocol)) return 'a <loc> that is not http or https';
    if (e[2] !== undefined && !W3C_DATE.test(e[2].trim())) return 'a <lastmod> that is not a W3C date';
    at = entry.lastIndex;
  }
  if (!new RegExp(`^\\s*</${top[1]}>\\s*$`).test(text.slice(at))) return `something other than <${item}> entries with <loc> and <lastmod>`;
  return null;
}

// The root robots.txt: plain UTF-8 text lines with no markup outside # comments.
export function robotsProblem(buf) {
  const text = plainText(buf);
  if (text === null) return 'not plain UTF-8 text';
  if (text.split('\n').some((line) => line.replace(/#.*/, '').includes('<'))) return 'holds a < outside a # comment';
  return null;
}

// The skill's builder as git would hold it from a checkout with CRLF line ends.
const lfBytes = (buf) => Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');

// A git blob id for these bytes, in the repo's hash (sha1 or sha256).
const blobOid = (buf, algo) => createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest('hex');

function allowlist(inventory, scaffold, publicDir, generated, packageDir = null) {
  // Only routed surfaces are page surfaces: a folder detect could not route is not.
  // A route is a string starting with `/`.
  const dirs = (inventory.surfaces ?? [])
    .filter((s) => Array.isArray(s.routes) && s.routes.some((r) => typeof r === 'string' && r.startsWith('/')))
    .map((s) => String(s.dir ?? '').replace(/\/+$/, ''))
    .filter(Boolean);
  const word = dirs[0]?.split('/').pop();
  const extra = scaffold === 'static-html' || (scaffold && word)
    ? SCAFFOLDS[scaffold]({ word, publicDir, packageDir })
    : { prefixes: [], files: [] };
  const allow = (p) => {
    // Workflows run CI with the repo's secrets: never, whatever covers them.
    if (p === '.github' || p.startsWith('.github/')) return false;
    // A static-html site: the Markdown source and seo/ follow their own pins,
    // whatever surface covers them. With the repo root served, these are web-reachable.
    if (publicDir !== null) {
      if (p.startsWith('content/blog/')) return BLOG_SOURCE.test(p);
      if (p.startsWith('seo/')) return scaffold === 'static-html' && SEO_FILES.includes(p);
    }
    if (dirs.some((d) => p.startsWith(d + '/'))) return true;
    if (generated && p.startsWith(generated)) return true;
    return extra.files.includes(p) || extra.prefixes.some((pre) => p.startsWith(pre)) || extra.under?.(p) === true;
  };
  // Whether `p` is where the scaffold puts the app's proxy.
  allow.proxy = (p) => extra.proxies?.includes(p) === true;
  // A file the scaffold brings (its templates' places), as opposed to a page or a surface file.
  allow.scaffold = (p) => extra.files.includes(p) || extra.prefixes.some((pre) => p.startsWith(pre)) || extra.under?.(p) === true || allow.proxy(p);
  return allow;
}

function checkConfig(config, action) {
  const bad = (what) => prError('PR_BAD_CONFIG', `seo-machine: config.json: ${what}`);
  if (typeof config.repo !== 'string' || !path.isAbsolute(config.repo)) throw bad('repo must be an absolute path; ask the user to fix it');
  if ('default_branch' in config) {
    const b = config.default_branch;
    if (typeof b !== 'string' || !BRANCH_NAME.test(b) || b.startsWith('-')) {
      throw bad(`default_branch ${JSON.stringify(b)} is not a branch name; ask the user to fix it`);
    }
  }
  if (config.scaffold != null && !Object.hasOwn(SCAFFOLDS, config.scaffold)) {
    throw bad(`scaffold ${JSON.stringify(config.scaffold)} is not a known scaffold; ask the user to fix it`);
  }
  // Only open reads the served folder: start and remove (--discard) work with a malformed one.
  if (action === 'open' && (config.scaffold === 'static-html' || config.scaffold_public_dir != null)) publicDirOf(config);
  if (action === 'open' && config.scaffold_package_dir != null) packageDirOf(config);
  // Open writes the page's App Store campaign into its row (references/connect.md, «Conversions»).
  if (action === 'open') appStoreConfig(config, 'PR_BAD_CONFIG');
}

// The Next app's folder in a monorepo, repo-relative and POSIX ('.' for the
// root); null when config.json does not name one. Anything that is not a plain
// folder inside the repo is refused.
function packageDirOf(config) {
  if (config.scaffold_package_dir == null) return null;
  const raw = config.scaffold_package_dir;
  const dir = repoSubdir(raw);
  if (dir === null) {
    throw prError('PR_BAD_PACKAGE_DIR', `seo-machine: config.json: scaffold_package_dir ${JSON.stringify(raw)} is not a folder inside the repo. Set it to the Next app's folder relative to the repo root, such as apps/web; ask the user to fix it.`);
  }
  return dir;
}

// The served folder of the static-html scaffold, repo-relative and POSIX
// ('.' for the repo root). Missing, absolute, leaving the repo or naming .git: refused.
function publicDirOf(config) {
  const raw = config.scaffold_public_dir;
  if (raw == null || raw === '') {
    throw prError('PR_NO_PUBLIC_DIR', 'seo-machine: config.json: the static-html scaffold needs scaffold_public_dir, the repo folder the host serves (for example public). Ask the user which folder it is.');
  }
  const refuse = () => prError('PR_BAD_PUBLIC_DIR', `seo-machine: config.json: scaffold_public_dir ${JSON.stringify(raw)} is not a folder inside the repo. Set it to a relative path such as public; ask the user to fix it.`);
  if (typeof raw !== 'string' || raw.includes('\\') || raw.includes('\0') || path.posix.isAbsolute(raw)) throw refuse();
  const dir = path.posix.normalize(raw).replace(/\/+$/, '') || '.';
  const parts = dir.split('/');
  if (parts.includes('..') || parts.some((p) => p.toLowerCase() === '.git')) throw refuse();
  return dir;
}

// ─── The agent's merge, after the owner's OK ───

// Who presses merge: the agent, unless config.json says otherwise. Only a missing key or
// exactly "agent" lets the agent merge; "owner", or any other value, keeps today's flow.
export const agentMerges = (config) => config?.merge_by == null || config.merge_by === 'agent';

// What one merge attempt reads in one gh call: the PR, its checks, and its whole thread.
const MERGE_VIEW = 'state,headRefName,headRefOid,baseRefName,isCrossRepository,isDraft,mergeable,mergeStateStatus,reviewDecision,body,statusCheckRollup,commits,comments,reviews';
const GREEN_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
// GitHub's merge states that mean nothing stands in the way.
const MERGE_READY = new Set(['CLEAN', 'HAS_HOOKS']);
// A PR with no checks at all may be one whose checks GitHub has not registered yet: its
// head must be this old before an empty list counts as green.
const NO_CHECKS_AGE_MS = 10 * 60 * 1000;
// The head the session showed the owner: 7 to 64 hex characters of it.
const HEAD_PREFIX = /^[0-9a-f]{7,64}$/;

// The checks on a PR's head from gh's `statusCheckRollup`: 'red' when one failed (it will
// not turn green by waiting), 'pending' while one runs or waits, 'green' when every one
// finished SUCCESS, NEUTRAL or SKIPPED (a repo with no checks at all is green), 'unknown'
// when gh gave no list.
export function checksOf(rollup) {
  if (!Array.isArray(rollup)) return 'unknown';
  let pending = false;
  for (const c of rollup) {
    if (c && typeof c === 'object' && 'state' in c && !('status' in c)) {
      // A commit status (Vercel, Netlify): SUCCESS, PENDING, EXPECTED, FAILURE, ERROR.
      const state = String(c.state).toUpperCase();
      if (state === 'SUCCESS') continue;
      if (state === 'PENDING' || state === 'EXPECTED') pending = true;
      else return 'red';
      continue;
    }
    if (String(c?.status).toUpperCase() !== 'COMPLETED') {
      pending = true;
      continue;
    }
    if (!GREEN_CONCLUSIONS.has(String(c?.conclusion).toUpperCase())) return 'red';
  }
  return pending ? 'pending' : 'green';
}

// The PR body opens with «Пока не мержи.» / "Do not merge yet." (references/write.md §5).
export function notReady(body) {
  const first = String(body ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const text = first.replace(/^[*_\s]+/, '').toLowerCase();
  return text.startsWith('пока не мержи') || text.startsWith('do not merge yet');
}

async function ghRepoOf(config, exec) {
  if (config.github_repo) return config.github_repo;
  const out = await exec('git', ['-C', config.repo, 'remote', 'get-url', 'origin']).catch(() => ({ stdout: '' }));
  return githubRepoFromUrl(String(out?.stdout ?? '').trim());
}

const MERGE_LOG = {
  ru: (label, pr, by, sha) => `${label} · смержил PR ${pr} по «ок» ${by === 'session' ? 'в сессии' : `от ${by}`}${sha ? ` · ${sha.slice(0, 7)}` : ''}`,
  en: (label, pr, by, sha) => `${label} · merged PR ${pr} after the OK ${by === 'session' ? 'in a session' : `from ${by}`}${sha ? ` · ${sha.slice(0, 7)}` : ''}`,
};

// The outcomes of one merge attempt on a recorded row (a page row, or basic.json): `keep`
// leaves the row as it was (a pending one keeps its merge_hold, so a red, pending, red flap is
// told once), `pass` drops its merge_hold, `drop` drops the OK with it, `hold` records one;
// `tell` is false when the same hold on the same head was recorded before, so the owner hears
// it once.
function outcomesFor(row, at) {
  const { merge_hold: lastHold, ...clean } = row ?? {};
  const { approved: _, ...withoutOk } = clean;
  return {
    clean,
    keep: (outcome) => ({ outcome, row, tell: false }),
    drop: (outcome) => ({ outcome, row: withoutOk, tell: false }),
    pass: (outcome, extra = {}) => ({ outcome, row: { ...clean, ...extra }, tell: false }),
    hold: (outcome, head, extra = {}, rowExtra = {}) => {
      const same = lastHold?.reason === outcome && lastHold?.head === head;
      const record = { at: same ? lastHold.at : at, reason: outcome, head, ...extra };
      return { outcome, row: { ...clean, ...rowExtra, merge_hold: record }, tell: !same };
    },
  };
}

// The checks every agent merge passes once the OK is known, on the PR view gh gave:
// open (a closed PR ends the OK), from `branch` into the default branch of this repo, not
// «Пока не мержи», not a draft, at the head the OK was given on, no review that still asks for
// changes, up to date with its base, checks green (no checks at all only on a head older than
// ten minutes), mergeable, and GitHub's merge state clean. Then the squash with
// --match-head-commit, the log line and the merged row.
async function mergeChecked({ ws, config, out, ok, view, branch, label, ghRepo, number, stamp, rebuild, exec, now, clock }) {
  const at = now.toISOString();
  const { keep, pass, drop, hold, clean } = out;
  if (view?.state === 'CLOSED') return drop('not_open');
  if (view?.state !== 'OPEN') return keep('not_open');
  const head = typeof view.headRefOid === 'string' ? view.headRefOid : null;
  if (view.headRefName !== branch || !head) return hold('failed', head, { detail: `the PR's branch is ${view.headRefName}, not ${branch}` });
  const base = config.default_branch ?? 'main';
  if (view.baseRefName !== base || view.isCrossRepository !== false) {
    return hold('failed', head, { detail: view.isCrossRepository !== false ? 'the PR comes from a fork' : `the PR goes into ${view.baseRefName}, not ${base}` });
  }
  if (notReady(view.body)) return pass('not_ready');
  // A draft waits for a gate or a review record (references/write.md §5), whatever the OK says.
  if (view.isDraft === true) return pass('draft');
  if (head !== ok.head) return hold('stale', head);
  if (view.reviewDecision === 'CHANGES_REQUESTED') return hold('changes_requested', head);

  if (view.mergeable === 'CONFLICTING' || view.mergeStateStatus === 'DIRTY' || view.mergeStateStatus === 'BEHIND') {
    // A static-html blog is rebuilt from the merged Markdown, never merged as text: open does that.
    if (rebuild) return pass('rebuild');
    return updateBranch({ config, ok, branch, head, stamp, clock, exec, keep, pass, hold });
  }
  const checks = checksOf(view.statusCheckRollup);
  if (checks === 'red') return hold('red', head);
  if (checks !== 'green' || view.mergeable !== 'MERGEABLE') return keep('pending');
  if (view.statusCheckRollup.length === 0) {
    // The head's age counts from when it reached the PR, as far as the row knows: an old commit
    // pushed a minute ago has had a minute for its checks to register.
    const commit = Array.isArray(view.commits) ? view.commits.find((c) => c?.oid === head) : null;
    const times = [commit?.committedDate];
    if (clean.head === head) times.push(clean.pushed_at, clean.recorded_at);
    if (clean.head_seen?.oid === head) times.push(clean.head_seen.at);
    const made = Date.parse(commit?.committedDate);
    const since = Math.max(made, ...times.filter((v) => typeof v === 'string').map(Date.parse).filter(Number.isFinite));
    if (!Number.isFinite(made) || now.getTime() - since < NO_CHECKS_AGE_MS) return keep('pending');
  }
  if (!MERGE_READY.has(view.mergeStateStatus)) return view.mergeStateStatus === 'BLOCKED' ? hold('blocked', head) : keep('pending');

  try {
    await exec('gh', ['pr', 'merge', number, '--repo', ghRepo, '--squash', '--match-head-commit', ok.head]);
  } catch (err) {
    return hold('failed', head, { detail: meaningfulLine(err) });
  }
  let after = null;
  try {
    after = JSON.parse(String((await exec('gh', ['pr', 'view', number, '--repo', ghRepo, '--json', 'state,mergeCommit,mergedAt'])).stdout));
  } catch {
    // The merge happened; publish finds its commit on the next pass.
  }
  const commit = after?.state === 'MERGED' && typeof after.mergeCommit?.oid === 'string' && SHA.test(after.mergeCommit.oid) ? after.mergeCommit.oid : null;
  const mergedAt = after?.state === 'MERGED' && typeof after.mergedAt === 'string' ? after.mergedAt : at;
  const log = MERGE_LOG[config.ui_locale] ?? MERGE_LOG.en;
  // The merge is done: a log that cannot be written must not lose the merged row.
  await appendLog(ws, { stage: 'publish', message: log(label, clean.pr, ok.by, commit), now }).catch(() => {});
  return { outcome: 'merged', row: { ...clean, merged_by: 'agent', merge_sha: commit }, tell: true, commit, at: mergedAt };
}

// The requests on a thread that stop a merge on `ok`: one written after the OK (the owner's
// last word was an objection, so the OK goes) or one no pass has seen yet (`seen`, the ids
// publish recorded; null on a row from before that field).
function blockingRequest(comments, ok, seen) {
  const requests = comments.filter((c) => c.request);
  if (requests.some((c) => laterThan(c.at, ok.at))) return 'after';
  if (seen && requests.some((c) => !seen.has(c.id))) return 'unseen';
  return null;
}

// One merge attempt for a page row whose owner said OK. Never throws for what GitHub or
// git answers: it returns { outcome, row, tell, commit?, at? } and the caller writes the row.
// Outcomes: merged · owner (merge_by says the owner merges) · no_ok · revise (a revision is
// open, a request came after the OK, which drops it, or a request no pass has read waits) ·
// not_open (a closed PR drops the OK) · no_repo · gh (gh could not read the PR and its whole
// thread) · not_ready («Пока не мержи») · draft · pending (checks run or have not started,
// GitHub has not computed mergeability, or the push of an update was refused) · updated (the
// base was merged into the branch; checks run on the new head) · rebuild (a static-html site:
// start and open update the branch and rebuild the blog) · stale (the head is not the one the
// OK was given on) · new_version (a comment's OK came before the owner could read the head) ·
// changes_requested (a review still asks for changes) · blocked (the branch rules want more) ·
// red · conflict · failed. A hold (stale, new_version, changes_requested, blocked, red, conflict, failed)
// is kept as row.merge_hold.
export async function mergeApproved({ ws, config, row, exec = defaultExec, now = new Date(), clock = () => new Date() }) {
  const out = outcomesFor(row, now.toISOString());
  const { keep, drop, hold } = out;
  if (!agentMerges(config)) return keep('owner');
  if (row?.state !== 'pr' || row.pr_closed) return keep('not_open');
  const ok = row.approved;
  if (!ok) return keep('no_ok');
  if (Array.isArray(row.revise) && row.revise.length) return keep('revise');
  const pull = pullOf(row.pr);
  const ghRepo = await ghRepoOf(config, exec);
  if (typeof row.page_id !== 'string' || !PAGE_ID.test(row.page_id) || !pull || !ghRepo || !GH_REPO.test(ghRepo) || pull.repo.toLowerCase() !== ghRepo.toLowerCase()) {
    return keep('no_repo');
  }
  // A comment's OK written before the owner could read the head (references/publish.md): the
  // head is a new version to them, so ask for an OK on it.
  if (ok.head === null) return hold('new_version', typeof row.head_seen?.oid === 'string' ? row.head_seen.oid : typeof row.head === 'string' ? row.head : null);
  if (typeof ok.head !== 'string' || !SHA.test(ok.head)) return keep('no_ok');
  const number = String(pull.number);
  const thread = await readThread(exec, { viewArgs: ['pr', 'view', number, '--repo', ghRepo, '--json', MERGE_VIEW], url: row.pr });
  if (!thread) return keep('gh');
  const blocking = blockingRequest(thread.comments, ok, Array.isArray(row.comments_seen_ids) ? new Set(row.comments_seen_ids) : null);
  if (blocking === 'after') return drop('revise');
  if (blocking) return keep('revise');
  return mergeChecked({
    ws, config, out, ok, view: thread.view, branch: `seo/${row.page_id}`, label: row.page_id, ghRepo, number,
    stamp: (at) => ({ pushed_at: at }), rebuild: config.scaffold_public_dir != null, exec, now, clock,
  });
}

// ─── The basic PR (references/basic.md §2): seo-basic/fixes, recorded in basic.json ───

export const BASIC_BRANCH = 'seo-basic/fixes';
const BASIC_LABEL = { ru: 'базовая оптимизация', en: 'basic optimization' };

// The latest word on the basic PR that counts, or null: an «ок» or a request in a comment
// written after the session recorded the head (a push resets it), an APPROVED review on the
// commit it names, or the owner's «ок» in a session (basic.approved). An OK in a comment
// stands for the recorded head; a request after the last OK asks for a revision.
export function basicWord(basic, comments) {
  // GitHub's times have whole seconds and the record's have milliseconds: compare them as times.
  const after = typeof basic?.recorded_at === 'string' ? basic.recorded_at : '';
  const since = (at) => !after || laterThan(at, after);
  const words = [];
  if (typeof basic?.approved?.head === 'string') words.push({ at: basic.approved.at, ok: basic.approved });
  for (const c of comments) {
    if (c.approval && c.head) words.push({ at: c.at, ok: { by: c.author, at: c.at, url: c.url, head: c.head } });
    else if (c.approval && since(c.at)) words.push({ at: c.at, ok: { by: c.author, at: c.at, url: c.url, head: basic.head } });
    else if (c.request && since(c.at)) words.push({ at: c.at, request: c });
  }
  words.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return words.at(-1) ?? null;
}

// One merge attempt on the recorded basic PR. Returns { outcome, row, tell, commit?, at? };
// the caller writes `row` to basic.json when it is not the one it passed. The outcomes are
// mergeApproved's, plus revise (a request after the OK, told once per head).
export async function mergeBasic({ ws, config, basic, exec = defaultExec, now = new Date(), clock = () => new Date() }) {
  const at = now.toISOString();
  const out = outcomesFor(basic, at);
  const { keep, hold } = out;
  if (!agentMerges(config)) return keep('owner');
  if (!basic?.pr || basic.merged || basic.closed_at) return keep('not_open');
  const pull = pullOf(basic.pr);
  const ghRepo = await ghRepoOf(config, exec);
  if (!pull || !ghRepo || !GH_REPO.test(ghRepo) || pull.repo.toLowerCase() !== ghRepo.toLowerCase()) return keep('no_repo');
  const number = String(pull.number);
  const thread = await readThread(exec, { viewArgs: ['pr', 'view', number, '--repo', ghRepo, '--json', MERGE_VIEW], url: basic.pr });
  if (!thread) return keep('gh');
  const { view } = thread;
  if (view?.state === 'CLOSED') return out.drop('not_open');
  if (view?.state !== 'OPEN') return keep('not_open');
  const word = basicWord(basic, thread.comments);
  if (!word) return keep('no_ok');
  const head = typeof view.headRefOid === 'string' ? view.headRefOid : null;
  if (word.request) return hold('revise', head, { detail: word.request.url });
  const result = await mergeChecked({
    ws, config, out, ok: word.ok, view, branch: BASIC_BRANCH, label: BASIC_LABEL[config.ui_locale] ?? BASIC_LABEL.en, ghRepo, number,
    stamp: () => ({}), rebuild: false, exec, now, clock,
  });
  if (result.outcome === 'merged') {
    result.row = { ...result.row, merged: { commit: result.commit, at: result.at, by: 'agent' } };
    result.by = word.ok.by;
  }
  // The agent pushed an update that changed what the owner read: OKs written before it no longer count.
  if (result.outcome === 'stale' && result.row.head !== basic.head) result.row = { ...result.row, recorded_at: at };
  // The PR moved past the recorded head (a push nobody recorded) and the owner said «ок» after the
  // record: their OK stands for the recorded head, so only a session can fix it, by recording
  // the new head and asking again.
  else if (result.outcome === 'stale' && head && head !== basic.head && typeof basic.recorded_at === 'string' && laterThan(word.ok.at, basic.recorded_at)) {
    const detail = `the PR is at ${head.slice(0, 7)}, not at the recorded ${String(basic.head).slice(0, 7)}: in a session, run pr.mjs record --basic for the new head, show the owner what changed and ask for an «ок»`;
    result.row = { ...result.row, merge_hold: { ...result.row.merge_hold, detail, next: 'record' } };
  }
  return result;
}

// The base merged into the PR branch on top of the reviewed head, as a merge commit made
// without a worktree, and pushed as a fast-forward. The OK follows the new head only when the
// merge changed none of the files the PR itself changes against its base, so what the owner
// read is the same. `stamp(at)` is what a push adds to the row (a page row's pushed_at), with
// `at` read from `clock` once the push succeeded.
async function updateBranch({ config, ok, branch, head, stamp, clock, exec, keep, pass, hold }) {
  const git = (args) => exec('git', ['-C', config.repo, ...args]);
  const base = config.default_branch ?? 'main';
  const remoteBranch = `refs/remotes/origin/${branch}`;
  const names = (out) => String(out.stdout).split('\n').map((l) => l.trim()).filter(Boolean);
  try {
    await git(['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]);
    await git(['fetch', 'origin', `+refs/heads/${branch}:${remoteBranch}`]);
    if ((await git(['rev-parse', '--verify', remoteBranch])).stdout.trim() !== head) return keep('pending');
    const baseTip = (await git(['rev-parse', '--verify', `refs/remotes/origin/${base}`])).stdout.trim();
    if (await succeeds(git(['merge-base', '--is-ancestor', baseTip, head]))) return keep('pending');
    let tree;
    try {
      tree = String((await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', head, baseTip])).stdout).split('\n')[0].trim();
    } catch (err) {
      if (err?.code !== 1) throw err;
      const conflicted = String(err.stdout ?? '').split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
      return hold('conflict', head, { detail: conflicted.join(', ') || meaningfulLine(err) });
    }
    const commit = (await git(['commit-tree', tree, '-p', head, '-p', baseTip, '-m', `Merge origin/${base} into ${branch}`])).stdout.trim();
    const fork = (await git(['merge-base', head, baseTip])).stdout.trim();
    const own = names(await git(['diff', '--name-only', ...DIFF_FLAGS, fork, head]));
    const moved = names(await git(['diff', '--name-only', ...DIFF_FLAGS, head, tree]));
    const same = own.length > 0 && !moved.some((m) => own.some((p) => m === p || m.startsWith(`${p}/`)));
    try {
      await git(['push', 'origin', `${commit}:refs/heads/${branch}`]);
    } catch {
      return keep('pending');
    }
    const pushed = stamp(clock().toISOString());
    if (!same) return hold('stale', commit, {}, { head: commit, ...pushed });
    return pass('updated', { head: commit, ...pushed, approved: { ...ok, head: commit } });
  } catch (err) {
    return hold('failed', head, { detail: meaningfulLine(err) });
  }
}

// What every `approve` checks before it reads the PR: a person is in the session (a scheduled
// run's wrapper exports SEO_MACHINE_UNATTENDED, and an OK is never the machine's own), and the
// session names the head it showed the owner. Returns the owner's words, one line, or null.
function approveArgs(env, head, said) {
  if (env?.SEO_MACHINE_UNATTENDED) {
    throw prError('PR_APPROVE_REFUSED', 'seo-machine: a scheduled run never records an OK; only the owner, in a session, says «ок».');
  }
  if (typeof head !== 'string' || !HEAD_PREFIX.test(head)) {
    throw prError('PR_BAD_ARGS', 'seo-machine: approve takes --head <sha>, the head you showed the owner (7 or more hex characters).');
  }
  const words = typeof said === 'string' ? said.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
  return words || null;
}

// The basic PR's actions (references/basic.md §2): `record` notes the PR after each push
// (its head, the time and the pages it changes), `approve` records the owner's «ок» said in
// a session, `merge` is one merge attempt. They touch only basic.json and the PR.
export async function runBasicPr({ action, site, home, env = {}, now = new Date(), clock = () => new Date(), pr, urls, approveHead, said, exec = defaultExec }) {
  if (!BASIC_ACTIONS.has(action)) throw prError('PR_BAD_ACTION', `seo-machine: --basic takes record, approve or merge, not ${JSON.stringify(action)}`);
  const words = action === 'approve' ? approveArgs(env, approveHead, said) : null;
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config?.repo) throw prError('PR_NO_CONFIG', `seo-machine: config.json has no repo (the product repo path). Ask the user to set it.`);
  const at = now.toISOString();
  const recorded = await readJson(ws, 'basic.json', null);
  const ghRepo = await ghRepoOf(config, exec);

  if (action === 'merge') {
    const result = await mergeBasic({ ws, config, basic: recorded, exec, now, clock });
    if (result.row && result.row !== recorded) await writeJson(ws, 'basic.json', result.row);
    const { row: _, ...out } = result;
    return out;
  }

  const target = action === 'record' ? pr : recorded?.pr;
  const pull = pullOf(target);
  if (!pull || !ghRepo || pull.repo.toLowerCase() !== ghRepo.toLowerCase() || (action === 'approve' && (recorded.merged || recorded.closed_at))) {
    throw prError('PR_NO_PR', `seo-machine: ${target ?? 'no basic PR is recorded'} is not an open PR in ${ghRepo ?? 'the product repo'}; record the basic PR first.`);
  }
  let pages = [];
  if (action === 'record') {
    const origin = config.origin ? new URL(config.origin).origin : null;
    const list = Array.isArray(urls) ? urls : [];
    const bad = list.find((u) => {
      try {
        const parsed = new URL(u);
        return parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password;
      } catch {
        return true;
      }
    });
    if (!list.length || list.length > 25 || bad !== undefined) {
      throw prError('PR_BAD_ARGS', `seo-machine: record --basic takes 1 to 25 --url, each an https page of ${origin ?? 'the site'}${bad !== undefined ? `; not ${bad}` : ''}`);
    }
    pages = [...new Set(list.map((u) => new URL(u).href))];
  }
  let view;
  try {
    view = JSON.parse(String((await exec('gh', ['pr', 'view', String(pull.number), '--repo', ghRepo, '--json', action === 'record' ? 'state,headRefName,headRefOid,body' : 'state,headRefName,headRefOid'])).stdout));
  } catch (err) {
    throw prError('PR_GH_FAILED', `seo-machine: gh failed: ${meaningfulLine(err)}. Nothing was recorded; run it again.`);
  }
  if (view?.state !== 'OPEN' || view.headRefName !== BASIC_BRANCH || typeof view.headRefOid !== 'string' || !SHA.test(view.headRefOid)) {
    throw prError('PR_BASIC_REFUSED', `seo-machine: ${target} is not an open PR from ${BASIC_BRANCH} (${view ? `${view.headRefName}, ${view.state}` : 'gh gave no answer'}); nothing was recorded.`);
  }
  const head = view.headRefOid;
  if (action === 'approve') {
    if (!head.startsWith(approveHead)) {
      throw prError('PR_APPROVE_REFUSED', `seo-machine: ${target} is at ${head.slice(0, 7)}, not at ${approveHead.slice(0, 7)}, the head the owner was shown; nothing was recorded. Show the owner what changed and ask again.`);
    }
    const { merge_hold: _, ...rest } = recorded;
    await writeJson(ws, 'basic.json', { ...rest, approved: { by: 'session', at, url: recorded.pr, head, ...(words ? { said: words } : {}) } });
    return { head };
  }
  // record: the body's answers say who merges (basicAnswerFor), written before anything is recorded.
  if (typeof view.body === 'string') {
    const rendered = basicAnswerFor(view.body, config);
    if (rendered !== view.body) {
      try {
        await exec('gh', ['pr', 'edit', String(pull.number), '--repo', ghRepo, '--body', rendered]);
      } catch (err) {
        throw prError('PR_GH_FAILED', `seo-machine: gh pr edit failed: ${meaningfulLine(err)}. Nothing was recorded; run record again.`);
      }
    }
  }
  // record: the same PR at the same head keeps its time, its OK and its hold; a push starts over.
  const same = recorded?.pr === target && recorded.head === head;
  const next = { pr: target, head, recorded_at: same ? recorded.recorded_at : at, urls: pages };
  if (same && recorded.approved) next.approved = recorded.approved;
  if (same && recorded.merge_hold) next.merge_hold = recorded.merge_hold;
  await writeJson(ws, 'basic.json', next);
  return { head };
}

export async function runPr({
  action, site, home, env = {}, now = new Date(), page, file, url, locale, draft = false, scaffold, discard = false, noEdit = false,
  approveHead, said, exec = defaultExec, clock = () => new Date(), builderTemplate = BUILDER_TEMPLATE, buildTimeoutMs = 60_000,
}) {
  // The page id names the branch, the refspec and both paths: check it before anything runs.
  if (typeof page !== 'string' || !PAGE_ID.test(page)) {
    throw prError('PR_BAD_PAGE_ID', `seo-machine: page id ${JSON.stringify(page)} is not a lowercase slug (a-z, 0-9, -)`);
  }
  if (!ACTIONS.has(action)) throw prError('PR_BAD_ACTION', `seo-machine: unknown action ${JSON.stringify(action)}`);

  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  // A site with no repo ships a paste pack (paste.mjs): the owner's «ок» on it, said in a session
  // about the version shown, makes the page ready_to_paste.
  if (action === 'approve' && config && !config.repo) {
    const words = approveArgs(env, approveHead, said);
    const pages = (await readJson(ws, 'pages.json', { pages: [] })).pages ?? [];
    const row = pages.find((p) => p.page_id === page);
    const approved = await approvePack({ ws, row, head: approveHead, words, now, error: prError });
    await writeJson(ws, 'pages.json', { pages: pages.map((p) => (p === row ? approved.row : p)) });
    return { head: approved.hash };
  }
  if (!config?.repo) throw prError('PR_NO_CONFIG', `seo-machine: config.json has no repo (the product repo path). Ask the user to set it.`);
  checkConfig(config, action);

  const repo = config.repo;
  const base = config.default_branch ?? 'main';
  const branch = `seo/${page}`;
  const wt = path.join(ws, 'worktrees', page);
  const git = (cwd, args) => exec('git', ['-C', cwd, ...args]);
  const baseRefspec = `+refs/heads/${base}:refs/remotes/origin/${base}`;
  const branchRefspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  const readPages = async () => (await readJson(ws, 'pages.json', { pages: [] })).pages ?? [];

  // The admin dir under <common git dir>/worktrees/ whose `gitdir` names <wt>/.git.
  const findAdmin = async () => {
    const common = path.resolve(repo, (await git(repo, ['rev-parse', '--git-common-dir'])).stdout.trim());
    const dir = path.join(common, 'worktrees');
    let names;
    try {
      names = await readdir(dir);
    } catch {
      return null;
    }
    // git records the realpath of <wt>/.git. A worktree deleted by hand has no
    // realpath of its own, so its parent's realpath stands in (a symlinked home or /var).
    const want = [path.join(wt, '.git')];
    if (existsSync(wt)) want.push(path.join(await realpath(wt), '.git'));
    if (existsSync(path.dirname(wt))) want.push(path.join(await realpath(path.dirname(wt)), path.basename(wt), '.git'));
    for (const name of names) {
      let named;
      try {
        named = (await readFile(path.join(dir, name, 'gitdir'), 'utf8')).trim();
      } catch {
        continue;
      }
      if (want.includes(path.resolve(dir, name, named))) return path.join(dir, name);
    }
    return null;
  };
  // AC-1 + AC-2: registered for this repo, and <wt>/.git is a gitfile leading to that admin dir.
  const registeredAdmin = async () => {
    const admin = await findAdmin();
    if (!admin) return null;
    const gitFile = path.join(wt, '.git');
    try {
      if (!(await lstat(gitFile)).isFile()) return null;
      const m = (await readFile(gitFile, 'utf8')).match(/^gitdir: (.+)$/m);
      if (!m) return null;
      if ((await realpath(path.resolve(wt, m[1].trim()))) !== (await realpath(admin))) return null;
    } catch {
      return null;
    }
    return admin;
  };
  const onBranch = async (admin) => {
    try {
      return (await readFile(path.join(admin, 'HEAD'), 'utf8')).trim() === `ref: refs/heads/${branch}`;
    } catch {
      return false;
    }
  };
  const remoteHasBranch = async (run) =>
    Boolean((await run(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])).stdout.trim());
  const baseRef = `refs/remotes/origin/${base}`;
  const localRef = `refs/heads/${branch}`;
  const isAncestor = (a, b) => succeeds(git(repo, ['merge-base', '--is-ancestor', a, b]));
  const hasLocal = () => succeeds(git(repo, ['show-ref', '--verify', '--quiet', localRef]));
  // The local branch's tip under refs/seo-backup/<page>/<ms>, never over an existing backup.
  const writeBackup = async () => {
    const sha = (await git(repo, ['rev-parse', '--verify', localRef])).stdout.trim();
    let ms = now.getTime();
    while (await succeeds(git(repo, ['show-ref', '--verify', '--quiet', `refs/seo-backup/${page}/${ms}`]))) ms++;
    const ref = `refs/seo-backup/${page}/${ms}`;
    await git(repo, ['update-ref', ref, sha, '']);
    return ref;
  };

  // merge: one merge attempt on the page's PR (mergeApproved); the row is written either way.
  if (action === 'merge') {
    const row = (await readPages()).find((p) => p.page_id === page);
    if (!row) throw prError('PR_NO_PR', `seo-machine: ${page} has no row in pages.json, so there is no PR to merge.`);
    const result = await mergeApproved({ ws, config, row, exec, now, clock });
    if (result.row !== row) {
      const pages = await readPages();
      await writeJson(ws, 'pages.json', { pages: pages.map((p) => (p.page_id === page ? result.row : p)) });
    }
    const { row: _, ...out } = result;
    return out;
  }

  // approve: the owner said «ок» to the agent in a session, about the head the session showed
  // them (--head); it is recorded only while the PR is still at that head. merge then compares heads.
  if (action === 'approve') {
    const words = approveArgs(env, approveHead, said);
    const row = (await readPages()).find((p) => p.page_id === page);
    const ghRepo = await ghRepoOf(config, exec);
    const pull = pullOf(row?.pr);
    if (row?.state !== 'pr' || row.pr_closed || !pull || !ghRepo || pull.repo.toLowerCase() !== ghRepo.toLowerCase()) {
      throw prError('PR_NO_PR', `seo-machine: ${page} has no open PR in ${ghRepo ?? 'the product repo'} in pages.json, so there is nothing to approve.`);
    }
    let view;
    try {
      view = JSON.parse(String((await exec('gh', ['pr', 'view', String(pull.number), '--repo', ghRepo, '--json', 'state,headRefName,headRefOid'])).stdout));
    } catch (err) {
      throw prError('PR_GH_FAILED', `seo-machine: gh failed: ${meaningfulLine(err)}. Nothing was recorded; run approve again.`);
    }
    if (view?.state !== 'OPEN' || view.headRefName !== branch || typeof view.headRefOid !== 'string' || !SHA.test(view.headRefOid)) {
      throw prError('PR_APPROVE_REFUSED', `seo-machine: ${row.pr} is not an open PR from ${branch} (${view ? `${view.headRefName}, ${view.state}` : 'gh gave no answer'}); nothing was recorded.`);
    }
    if (!view.headRefOid.startsWith(approveHead)) {
      throw prError('PR_APPROVE_REFUSED', `seo-machine: ${row.pr} is at ${view.headRefOid.slice(0, 7)}, not at ${approveHead.slice(0, 7)}, the head the owner was shown; nothing was recorded. Show the owner what changed and ask again.`);
    }
    const pages = await readPages();
    await writeJson(ws, 'pages.json', {
      pages: pages.map((p) => {
        if (p.page_id !== page) return p;
        const { merge_hold: _, ...rest } = p;
        return { ...rest, approved: { by: 'session', at: now.toISOString(), url: row.pr, head: view.headRefOid, ...(words ? { said: words } : {}) } };
      }),
    });
    return { head: view.headRefOid };
  }

  // reply: the answer to a PR comment, from briefs/<page-id>.reply.md, as one comment on
  // this page's own open PR, whose head must be seo/<page-id>; then the row's `revise` goes,
  // and with it any OK: the owner answers the reply with a new «ок».
  if (action === 'reply') {
    const replyFile = path.join(ws, 'briefs', `${page}.reply.md`);
    let text;
    try {
      text = (await readFile(replyFile, 'utf8')).trim();
    } catch {
      text = '';
    }
    if (!text) throw prError('PR_NO_REPLY', `seo-machine: the reply ${replyFile} is missing or empty. Write it, then run reply again.`);
    if (text.length > MAX_REPLY) throw prError('PR_NO_REPLY', `seo-machine: the reply ${replyFile} is longer than ${MAX_REPLY} characters. Shorten it.`);
    const row = (await readPages()).find((p) => p.page_id === page);
    let ghRepo = config.github_repo ?? null;
    if (!ghRepo) ghRepo = githubRepoFromUrl((await git(repo, ['remote', 'get-url', 'origin']).catch(() => ({ stdout: '' }))).stdout.trim());
    const pull = pullOf(row?.pr);
    if (row?.state !== 'pr' || row.pr_closed || !pull || !ghRepo || pull.repo.toLowerCase() !== ghRepo.toLowerCase()) {
      throw prError('PR_NO_PR', `seo-machine: ${page} has no open PR in ${ghRepo ?? 'the product repo'} in pages.json, so there is nothing to reply on.`);
    }
    const gh = async (args) => {
      try {
        return await exec('gh', args);
      } catch (err) {
        throw prError('PR_GH_FAILED', `seo-machine: gh failed: ${meaningfulLine(err)}. Nothing was posted; run reply again.`);
      }
    };
    let view;
    try {
      view = JSON.parse(String((await gh(['pr', 'view', String(pull.number), '--repo', ghRepo, '--json', 'headRefName,state'])).stdout));
    } catch (err) {
      if (err.code === 'PR_GH_FAILED') throw err;
      view = null;
    }
    if (view?.headRefName !== branch || view?.state !== 'OPEN') {
      throw prError('PR_REPLY_REFUSED', `seo-machine: ${row.pr} is not an open PR from ${branch} (${view ? `${view.headRefName}, ${view.state}` : 'gh gave no answer'}); nothing was posted. Ask the user.`);
    }
    // A reply says what changed: with the PR still at the head it had when the comments came,
    // nothing was pushed, unless the reply only answers and --no-edit says so.
    if (!noEdit && typeof row.revise_head === 'string' && row.revise_head === row.head) {
      throw prError('PR_REPLY_REFUSED', `seo-machine: ${row.pr} still has the head it had when the comments came (${row.head.slice(0, 7)}); nothing was posted. Run open to push the revision first, or add --no-edit when the reply only answers and changes nothing.`);
    }
    const posted = (await gh(['pr', 'comment', String(pull.number), '--repo', ghRepo, '--body', `${text}\n\n${REPLY_MARKER}`])).stdout.trim().split('\n').pop().trim();
    const pages = await readPages();
    const next = pages.map((p) => {
      if (p.page_id !== page) return p;
      const { revise, revise_head: _, approved: __, merge_hold: ___, ...rest } = p;
      return { ...rest, replied_at: now.toISOString() };
    });
    await writeJson(ws, 'pages.json', { pages: next });
    // The answer is posted: the file goes, so the next revision never resends it.
    await rm(replyFile, { force: true });
    return { comment: posted };
  }

  if (action === 'start') {
    const row = (await readPages()).find((p) => p.page_id === page);
    // 1. A closed PR: the user decides whether the page stays in the plan.
    if (row?.pr_closed) {
      throw prError('PR_CLOSED', `seo-machine: the PR ${row.pr ?? '(unknown)'} for ${page} was closed without a merge. Ask the user whether the page stays in the plan before starting it again.`);
    }
    // 2. This repo's worktree, already on the branch: reuse it.
    if (existsSync(wt)) {
      const admin = await registeredAdmin().catch(() => null);
      if (admin && (await onBranch(admin))) return { worktree: wt, reused: true };
      throw prError('PR_WORKTREE_EXISTS', `seo-machine: ${wt} exists but is not this repo's worktree on ${branch}. Ask the user; do not delete it yourself.`);
    }
    try {
      // 3. A worktree folder deleted by hand: drop only its own registration.
      const stale = await findAdmin();
      if (stale) await rm(stale, { recursive: true, force: true });

      // 4. Fetch the base, and the PR branch when origin has it.
      await git(repo, ['fetch', 'origin', baseRefspec]);
      const head = typeof row?.head === 'string' && SHA.test(row.head) ? row.head : null;
      const headKnown = Boolean(head) && (await succeeds(git(repo, ['cat-file', '-e', `${head}^{commit}`])));

      // 5. A PR merged on the remote that publish has not recorded yet: the base contains
      // the row's head (merge commit), or holds the page's file exactly as head had it (squash).
      if (row?.state === 'pr' && headKnown) {
        const blob = (rev) =>
          git(repo, ['rev-parse', '--verify', '-q', `${rev}:${row.file}`]).then((r) => r.stdout.trim(), () => null);
        let merged = await isAncestor(head, baseRef);
        if (!merged && typeof row.file === 'string' && row.file) {
          const [atBase, atHead] = await Promise.all([blob(baseRef), blob(head)]);
          merged = Boolean(atBase) && atBase === atHead;
        }
        if (merged) {
          throw prError('PR_MERGED_UNPUBLISHED', `seo-machine: the PR ${row.pr ?? '(unknown)'} for ${page} is merged into ${base}, but pages.json still records it as open. Run publish.mjs --site ${siteHost(site)} --url ${row.url}, then start again.`);
        }
      }
      const remote = await remoteHasBranch((a) => git(repo, a));
      if (remote) await git(repo, ['fetch', 'origin', branchRefspec]);
      const remoteBranchRef = `refs/remotes/origin/${branch}`;
      const local = await hasLocal();
      const tip = remote ? remoteBranchRef : local ? localRef : null;

      // 6. Where the worktree starts.
      // Finished: the base contains the tip, or the row is finished and the tip has nothing beyond its head.
      let finished = Boolean(tip) && (await isAncestor(tip, baseRef));
      if (!finished && FINISHED_STATES.has(row?.state)) {
        if (!tip || !head) finished = true;
        else {
          const tipSha = (await git(repo, ['rev-parse', '--verify', tip])).stdout.trim();
          finished = tipSha === head || (headKnown && (await isAncestor(tip, head)));
          // Beyond its head the tip holds only merges of the base (GitHub's "Update branch"
          // before a squash): nothing of its own, so the PR is done. The restart keeps the tip as a parent.
          if (!finished && headKnown) {
            finished = !(await git(repo, ['rev-list', '--no-merges', '--max-count=1', tip, '--not', head, baseRef])).stdout.trim();
          }
        }
      }
      // Unique-local: commits on none of the remote branch, the base and the row's head are never moved away from.
      let unique = false;
      if (local) {
        const known = [...(remote ? [remoteBranchRef] : []), baseRef, ...(headKnown ? [head] : [])];
        unique = Boolean((await git(repo, ['rev-list', '--max-count=1', localRef, '--not', ...known])).stdout.trim());
      }
      let startPoint;
      if (unique) {
        startPoint = null;
      } else if (finished && remote) {
        // After a merge with the PR branch kept: main's tree on top of the remote branch, so the push fast-forwards.
        startPoint = (await git(repo, [
          'commit-tree', `${baseRef}^{tree}`, '-p', remoteBranchRef, '-p', baseRef,
          '-m', `seo: restart ${page} from ${base}`,
        ])).stdout.trim();
      } else if (finished) {
        startPoint = `origin/${base}`;
      } else if (remote) {
        // A revision: the reviewed branch as origin holds it.
        startPoint = `origin/${branch}`;
      } else {
        // The local branch left by an earlier start that never pushed, or a new branch from the base.
        startPoint = local ? null : `origin/${base}`;
      }

      // 7. -B moves an existing local branch: back its tip up first unless the start point contains it.
      if (startPoint === null) {
        await git(repo, ['worktree', 'add', wt, branch]);
      } else if (!local) {
        await git(repo, ['worktree', 'add', '-b', branch, wt, startPoint]);
      } else {
        if (!(await isAncestor(localRef, startPoint))) await writeBackup();
        await git(repo, ['worktree', 'add', '-B', branch, wt, startPoint]);
      }
    } catch (err) {
      if (typeof err.code === 'string' && err.code.startsWith('PR_')) throw err;
      throw prError('PR_START_FAILED', `seo-machine: git failed while starting ${branch}: ${meaningfulLine(err)}`);
    }
    return { worktree: wt };
  }

  if (action === 'remove') {
    if (!existsSync(wt)) return { removed: false };
    if (discard) {
      let backup = null;
      try {
        await git(repo, ['worktree', 'remove', '--force', wt]);
        if (await hasLocal()) {
          backup = await writeBackup();
          await git(repo, ['branch', '-D', branch]);
        }
      } catch (err) {
        throw prError('PR_REMOVE_FAILED', `seo-machine: discarding ${wt} failed: ${meaningfulLine(err)}`);
      }
      return backup ? { removed: true, discarded: true, backup } : { removed: true, discarded: true };
    }
    try {
      await git(repo, ['worktree', 'remove', wt]);
    } catch (err) {
      const line = meaningfulLine(err);
      if (/modified or untracked|--force/.test(String(err.stderr))) {
        throw prError('PR_WORKTREE_DIRTY', `seo-machine: ${wt} has uncommitted changes (${line}). Run open to submit them, or remove --discard to drop them.`);
      }
      throw prError('PR_REMOVE_FAILED', `seo-machine: removing ${wt} failed: ${line}`);
    }
    return { removed: true };
  }

  // ─── open: refusals, all before the first commit or push ───

  if (!existsSync(wt)) throw prError('PR_NOT_WORKTREE', `seo-machine: no worktree at ${wt}. Run start first.`);
  const gitFailed = (args, err) =>
    prError('PR_GIT_FAILED', `seo-machine: git ${args[0]} failed (${meaningfulLine(err)}), so nothing was pushed. Check the repo and its origin, then run open again.`);
  const gitx = (cwd, args) => git(cwd, args).catch((err) => { throw gitFailed(args, err); });
  const admin = await registeredAdmin().catch((err) => { throw gitFailed(['rev-parse'], err); });
  if (!admin) throw prError('PR_NOT_WORKTREE', `seo-machine: ${wt} is not a registered worktree of ${repo}, so nothing was pushed. Ask the user.`);
  const wg = (args, opts) => exec('git', [`--git-dir=${admin}`, `--work-tree=${wt}`, ...args], opts);
  const wgx = (args, opts) => wg(args, opts).catch((err) => { throw gitFailed(args, err); });
  let headRef;
  try {
    headRef = (await wg(['symbolic-ref', '-q', 'HEAD'])).stdout.trim();
  } catch {
    headRef = null;
  }
  if (headRef !== `refs/heads/${branch}`) throw prError('PR_NOT_WORKTREE', `seo-machine: ${wt} is not on ${branch}. Ask the user.`);
  const wtReal = await realpath(wt);

  if (typeof file !== 'string' || !file || path.isAbsolute(file)) {
    throw prError('PR_NO_FILE', `seo-machine: --file ${JSON.stringify(file)} is not a path inside the worktree`);
  }
  const abs = path.resolve(wt, file);
  const rel = path.relative(wt, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw prError('PR_NO_FILE', `seo-machine: --file ${file} is outside the worktree`);
  }
  try {
    if (!(await stat(abs)).isFile()) throw new Error('not a file');
    const real = path.relative(wtReal, await realpath(abs));
    if (real.startsWith('..') || path.isAbsolute(real)) throw new Error('outside');
  } catch {
    throw prError('PR_NO_FILE', `seo-machine: --file ${file} does not exist in the worktree`);
  }
  const filePosix = rel.split(path.sep).join('/');

  // Exact origin match (scheme, host, port); userinfo, query and fragment are refused outright.
  let target;
  let origin;
  try {
    target = new URL(url);
    origin = new URL(config.origin).origin;
  } catch {
    throw prError('PR_BAD_URL', `seo-machine: --url ${url} is not an absolute URL on ${config.origin}`);
  }
  if (target.origin !== origin || target.username || target.password) {
    throw prError('PR_BAD_URL', `seo-machine: --url ${url} is not on ${config.origin}`);
  }
  if (target.search || target.hash) throw prError('PR_BAD_URL', `seo-machine: --url ${url} has a query or a fragment. Pass the page's canonical URL.`);

  const bodyFile = path.join(ws, 'briefs', `${page}.pr.md`);
  if (!existsSync(bodyFile)) throw prError('PR_NO_BODY', `seo-machine: the PR body ${bodyFile} is missing. Write it, then run open again.`);

  if (scaffold != null && !Object.hasOwn(SCAFFOLDS, scaffold)) {
    throw prError('PR_BAD_SCAFFOLD', `seo-machine: unknown scaffold ${JSON.stringify(scaffold)}`);
  }
  if (scaffold != null && config.scaffold !== scaffold) {
    throw prError('PR_SCAFFOLD_OFF', `seo-machine: --scaffold ${scaffold} is not turned on in config.scaffold. Ask the user to turn it on, or open without --scaffold.`);
  }

  const locales = Array.isArray(config.page_locales) ? config.page_locales.map((l) => l?.locale) : null;
  if (locale != null && locales && !locales.includes(locale)) {
    throw prError('PR_BAD_LOCALE', `seo-machine: --locale ${locale} is not one of ${locales.join(', ')}`);
  }
  if (locale != null && !locales && !LOCALE.test(String(locale))) {
    throw prError('PR_BAD_LOCALE', `seo-machine: --locale ${JSON.stringify(locale)} is not a locale tag. Pass one such as en or pt-BR.`);
  }

  const pagesBefore = await readPages();
  const existing = pagesBefore.find((p) => p.url === url);
  if (existing && existing.page_id != null && existing.page_id !== page) {
    throw prError('PR_URL_TAKEN', `seo-machine: ${url} already belongs to page ${existing.page_id}; nothing was written. Ask the user which page owns it.`);
  }
  const elsewhere = pagesBefore.find((p) => p.page_id === page && p.url !== url);
  if (elsewhere) {
    throw prError('PR_URL_CHANGED', `seo-machine: page ${page} is recorded at ${elsewhere.url}, not ${url}; nothing was written. Ask the user which URL the page has.`);
  }

  // gh --repo: config.github_repo or origin's github.com URL, nothing else.
  let ghRepo = config.github_repo ?? null;
  if (!ghRepo) ghRepo = githubRepoFromUrl((await gitx(repo, ['remote', 'get-url', 'origin'])).stdout.trim());
  if (!ghRepo || !GH_REPO.test(ghRepo)) {
    throw prError('PR_NOT_GITHUB', 'seo-machine: no config.github_repo and origin is not a github.com remote. Ask the user to set config.github_repo.');
  }

  await gitx(repo, ['fetch', 'origin', baseRefspec]);
  const remote = await remoteHasBranch((a) => gitx(repo, a));
  if (remote) await gitx(repo, ['fetch', 'origin', branchRefspec]);
  const remoteRef = `refs/remotes/origin/${branch}`;

  // The served folder stays in config.json after the scaffold: every later page
  // carries its generated HTML, the blog index and the sitemap.
  const publicDir = config.scaffold_public_dir != null ? publicDirOf(config) : null;
  const generated = publicDir === null ? null : `${publicDir === '.' ? '' : `${publicDir}/`}blog/`;
  const allowed = allowlist(await readJson(ws, 'inventory.json', { surfaces: [] }), scaffold, publicDir, generated, packageDirOf(config));
  // The session's change set: paths that differ from the merge-base AND from the remote PR branch.
  // `all` is everything the PR changes, what an earlier open pushed included.
  const changeSet = async (target) => {
    const against = (from) => ['diff', ...DIFF_FLAGS, '--raw', '-z', ...(target ? [from, target] : ['--cached', from])];
    const mergeBase = (await wgx(['merge-base', `refs/remotes/origin/${base}`, 'HEAD'])).stdout.trim();
    const fromBase = parseRawDiff((await wgx(against(mergeBase))).stdout);
    if (!remote) return { mergeBase, entries: fromBase, all: fromBase };
    const fromRemote = new Set(parseRawDiff((await wgx(against(remoteRef))).stdout).map((e) => e.path));
    return { mergeBase, entries: fromBase.filter((e) => fromRemote.has(e.path)), all: fromBase };
  };
  // ─── The static-html gate ───
  // The generated blog is deterministic, so it is checked by rebuilding it: the
  // skill's own builder runs on the staged Markdown and config in a temp folder,
  // and every staged file under <public>/blog/ must be exactly what it writes.
  const pub = publicDir === null ? null : publicDir === '.' ? '' : `${publicDir}/`;
  const rootFiles = pub === null ? {} : { [`${pub}robots.txt`]: robotsProblem, [`${pub}sitemap.xml`]: rootSitemapProblem };
  const touchesBlog = (entries) => publicDir !== null &&
    entries.some((e) => e.path.startsWith('content/blog/') || e.path.startsWith('seo/') || e.path.startsWith(generated));
  const buildFailed = (why) => prError('PR_BUILD_FAILED', `seo-machine: the blog does not build from what ${branch} holds (${why}); nothing was pushed. Fix the Markdown or seo/blog.config.json, run the build, then open again.`);
  // The blog paths the gate reads; the rest of the tree is listed only for a proxy the branch adds.
  const blogPaths = pub === null ? [] : ['content/blog', 'seo', `${pub}blog`, `${pub}sitemap.xml`, `${pub}robots.txt`];
  // Those paths at `rev`, the index ('') or a commit: path → { mode, oid }, from the
  // repo root whatever the cwd is.
  const treeAt = async (rev) => parseTree((await wgx(rev
    ? ['ls-tree', '-r', '-z', '--full-tree', rev, '--', ...blogPaths]
    : ['ls-files', '-s', '-z', '--full-name', '--', ...blogPaths.map((p) => `:(top,literal)${p}`)])).stdout, rev);
  // The proxies at `rev`: the files with such a name directly in the folders Next.js looks in.
  const app = [null, '.'].includes(packageDirOf(config)) ? '' : `${packageDirOf(config)}/`;
  const proxyDirs = [app, `${app}src/`];
  const isProxy = (p) => NEXT_PROXY.test(path.posix.basename(p)) && proxyDirs.includes(p.slice(0, -path.posix.basename(p).length));
  const proxiesAt = async (rev) => {
    const lists = await Promise.all(proxyDirs.map(async (dir) => parseTree((await wgx(rev
      ? ['ls-tree', '-z', '--full-tree', rev, ...(dir ? ['--', dir] : [])]
      : ['ls-files', '-s', '-z', '--full-name', '--', `:(top,glob)${dir.replace(/[\\*?[]/g, '\\$&')}*`])).stdout, rev)));
    return new Map(lists.flatMap((tree) => [...tree]).filter(([p]) => isProxy(p)));
  };
  const parseTree = (out, rev) => {
    const tree = new Map();
    for (const rec of out.split('\0')) {
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const meta = rec.slice(0, tab).split(' ');
      tree.set(rec.slice(tab + 1), { mode: meta[0], oid: rev ? meta[2] : meta[1] });
    }
    return tree;
  };
  // A blob's bytes, never decoded or filtered; null above `cap`.
  const blob = async (oid, cap = MAX_TEXT) => {
    if (Number((await wgx(['cat-file', '-s', oid])).stdout.trim()) > cap) return null;
    return (await wgx(['cat-file', 'blob', oid], { encoding: 'buffer' })).stdout;
  };
  const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pageDir = generated === null ? null : new RegExp(`^${escapeRe(generated)}[^/]+/index\\.(?:html|md)$`);
  const algoOf = (tree) => (tree.values().next().value?.oid.length === 64 ? 'sha256' : 'sha1');
  const template = async () => lfBytes(await readFile(builderTemplate));
  const builtByUs = async (p, oid) => {
    const ours = BUILT[path.posix.extname(p)];
    const bytes = ours && oid && !/^0+$/.test(oid) ? await blob(oid) : null;
    return bytes !== null && ours(bytes);
  };

  // The proxies this branch adds beside another: path → what is wrong. An app's own proxy may
  // hold its sign-in, and Next.js runs one file, so a second one could switch it off. The
  // owner's may have come to the default branch after this branch was made or pushed, so that
  // tree counts as well, whatever this open changes and with or without the scaffold.
  const secondProxies = async (all, rev) => {
    const problems = new Map();
    const added = all.filter((e) => /^0+$/.test(e.oldOid) && isProxy(e.path)).map((e) => e.path);
    if (!added.length) return problems;
    const [here, theirs] = await Promise.all([rev, baseRef].map(proxiesAt));
    for (const p of added) {
      const other = [...theirs, ...here].find(([q, t]) => q !== p || t.oid !== here.get(p)?.oid);
      if (other) problems.set(p, `the app already has ${other[0]}, and Next.js runs one; delete the scaffold's`);
    }
    return problems;
  };

  // seo/blog.config.json must point the build at this site and at the served folder
  // config.json names, written any way that normalises to it.
  const configProblem = async (tree) => {
    const cfg = tree.get('seo/blog.config.json');
    if (!cfg) return null;
    const bytes = await blob(cfg.oid);
    if (bytes === null) return 'seo/blog.config.json is larger than 2 MB';
    let raw;
    try {
      raw = JSON.parse(bytes.toString('utf8'));
    } catch {
      return null; // the builder names the JSON error
    }
    if (typeof raw?.origin === 'string') {
      let staged = null;
      try {
        staged = new URL(raw.origin).origin;
      } catch {
        // the builder names a bad origin
      }
      if (staged !== null && staged !== origin) {
        return `seo/blog.config.json has origin ${JSON.stringify(raw.origin)}, but config.json has origin ${JSON.stringify(config.origin)}`;
      }
    }
    if (typeof raw?.public_dir === 'string') {
      const dir = path.posix.normalize(raw.public_dir.trim()).replace(/\/+$/, '') || '.';
      if (dir !== publicDir) {
        return `seo/blog.config.json has public_dir ${JSON.stringify(raw.public_dir)}, but config.json has scaffold_public_dir ${JSON.stringify(publicDir)}`;
      }
    }
    return null;
  };

  // Runs the skill's builder, in the LF bytes checked against the repo's copy, in a
  // child process with a time limit, on the blog inputs `tree` holds, copied into a
  // temp folder. Calls `use({ files, dir })` with every file the build wrote under
  // <public>/blog/ (path → bytes) before the folder goes; returns the size refusals instead.
  // A build that fails or runs too long throws `fail(why)`.
  const withBuild = async (tree, use, fail = buildFailed) => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'seo-machine-blog-')));
    try {
      const refused = [];
      const names = new Map();
      for (const [p, t] of tree) {
        const m = p.match(/^content\/blog\/([^/]+\.md)$/);
        if (!m) continue;
        if (t.mode !== '100644' && t.mode !== '100755') throw fail(`${p} is not a regular file`);
        const lower = m[1].toLowerCase();
        if (names.has(lower)) throw fail(`${p} and content/blog/${names.get(lower)} differ only in case`);
        names.set(lower, m[1]);
        const bytes = await blob(t.oid, MAX_PAGE);
        if (bytes === null) {
          refused.push(`${p} (larger than 256 KB)`);
          continue;
        }
        await mkdir(path.join(dir, 'content', 'blog'), { recursive: true });
        await writeFile(path.join(dir, 'content', 'blog', m[1]), bytes);
      }
      if (refused.length) return refused;
      await mkdir(path.join(dir, 'seo'), { recursive: true });
      const cfg = tree.get('seo/blog.config.json');
      if (cfg) {
        const bytes = await blob(cfg.oid);
        if (bytes === null) throw fail('seo/blog.config.json is larger than 2 MB');
        await writeFile(path.join(dir, 'seo', 'blog.config.json'), bytes);
      }
      const builder = path.join(dir, 'seo', 'build-blog.mjs');
      await writeFile(builder, await template());
      try {
        await execFileAsync(process.execPath, [builder], { cwd: dir, env: {}, timeout: buildTimeoutMs, maxBuffer: 1024 * 1024 });
      } catch (err) {
        if (err.killed || err.signal) throw fail(`the build ran longer than ${buildTimeoutMs / 1000} s and was stopped`);
        throw fail(String(err.stderr ?? '').trim().split('\n').pop() || meaningfulLine(err));
      }
      const files = new Map();
      const walk = async (rel) => {
        for (const ent of await readdir(path.join(dir, rel), { withFileTypes: true })) {
          const child = `${rel}${ent.name}`;
          if (ent.isDirectory()) await walk(`${child}/`);
          else if (ent.isFile()) files.set(child, await readFile(path.join(dir, child)));
        }
      };
      if (existsSync(path.join(dir, generated))) await walk(generated);
      await use({ files, dir });
      return [];
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const staticGate = async (entries, tree) => {
    const refused = [];
    const algo = algoOf(tree);
    const changed = new Set(entries.map((e) => e.path));
    const builder = tree.get('seo/build-blog.mjs');
    if (!builder || builder.mode !== '100644' || builder.oid !== blobOid(await template(), algo)) {
      if (!builder || !changed.has('seo/build-blog.mjs')) {
        throw prError('PR_BUILDER_DIFFERS', `seo-machine: seo/build-blog.mjs in ${branch} is missing or is not the skill's builder, so the generated blog cannot be checked; nothing was pushed. Hold the page and ask the user: the builder changes only in a PR opened with --scaffold static-html that copies ${builderTemplate} over it.`);
      }
      refused.push("seo/build-blog.mjs (not the skill's builder byte for byte)");
    }

    const sizes = await withBuild(tree, async ({ files: expected }) => {
      const tooBig = new Set();
      for (const [rel, bytes] of expected) {
        if (bytes.length > MAX_TEXT) {
          tooBig.add(rel);
          refused.push(`${rel} (larger than 2 MB)`);
        }
      }
      // An owner's Markdown at a copy's address, on this branch's base or by now on the default
      // branch: the build would replace it, whatever this open changes.
      const notOurs = new Set();
      const copies = [...expected.keys()].filter((rel) => rel.endsWith('.md'));
      const theirs = await treeAt(baseRef);
      const old = new Map(entries.map((e) => [e.path, e.oldOid]));
      for (const rel of copies) {
        for (const oid of new Set([old.get(rel), theirs.get(rel)?.oid])) {
          if (!oid || /^0+$/.test(oid) || oid === blobOid(expected.get(rel), algo) || (await builtByUs(rel, oid))) continue;
          notOurs.add(rel);
        }
      }
      for (const rel of notOurs) refused.push(`${rel} (the site's own file: the build did not write it; ask the user to move it)`);
      // What the session staged under blog/: exactly the build's bytes, or a page it wrote and now removes.
      for (const e of entries) {
        if (!e.path.startsWith(generated) || tooBig.has(e.path)) continue;
        const want = expected.get(e.path);
        if (/^0+$/.test(e.newMode)) {
          if (want) refused.push(`${e.path} (deleted, but the build writes it)`);
          else if (!(await builtByUs(e.path, e.oldOid))) refused.push(`${e.path} (deleted; not a page the build wrote)`);
        } else if (notOurs.has(e.path)) {
          continue;
        } else if (!want) {
          refused.push(`${e.path} (the build does not write this file)`);
        } else if (tree.get(e.path)?.oid !== blobOid(want, algo)) {
          refused.push(`${e.path} (not what seo/build-blog.mjs writes from the staged Markdown; rebuild, never edit a built file)`);
        }
      }
      // What the build writes is all there, and no page it would remove is left.
      for (const [rel, want] of expected) {
        if (changed.has(rel) || tooBig.has(rel) || notOurs.has(rel)) continue;
        if (tree.get(rel)?.oid !== blobOid(want, algo)) refused.push(`${rel} (out of date: the build writes it from the staged Markdown; run the build and stage it)`);
      }
      for (const [p, t] of tree) {
        if (!pageDir.test(p) || expected.has(p) || changed.has(p) || t.mode !== '100644') continue;
        if (await builtByUs(p, t.oid)) refused.push(`${p} (stale: the build no longer writes it and removes it)`);
      }
    });
    return [...refused, ...sizes];
  };

  // `rev` names the tree that is checked: the index ('') or the commit.
  const refuse = async ({ entries, all }, rev) => {
    const refused = [];
    const undo = [];
    const second = await secondProxies(all, rev);
    const tree = publicDir === null ? null : await treeAt(rev);
    const blog = touchesBlog(entries);
    // A config that builds into another folder or for another site is named before any path.
    if (blog) {
      const problem = await configProblem(tree);
      if (problem) throw buildFailed(problem);
    }
    for (const e of entries) {
      const before = refused.length;
      if (e.newMode === SYMLINK_MODE) refused.push(`${e.path} (symlink)`);
      else if (e.newMode === SUBMODULE_MODE) refused.push(`${e.path} (submodule)`);
      else if (e.newMode === EXECUTABLE_MODE) refused.push(`${e.path} (executable)`);
      else if (second.has(e.path)) continue;
      else if (allowed.proxy(e.path)) {
        if (!/^0+$/.test(e.oldOid)) refused.push(`${e.path} (the app's own file; the scaffold only adds one where there is none)`);
      } else if (!allowed(e.path)) refused.push(`${e.path} (outside the allowlist)`);
      else if (Object.hasOwn(rootFiles, e.path) && !/^0+$/.test(e.newMode)) {
        const bytes = await blob(tree.get(e.path).oid);
        const problem = bytes === null ? 'larger than 2 MB' : rootFiles[e.path](bytes);
        if (problem) refused.push(`${e.path} (${problem})`);
      }
      if (refused.length > before) undo.push(e.path);
    }
    for (const [p, problem] of second) refused.push(`${p} (${problem})`);
    if (!refused.length && scaffold != null) {
      // A scaffold file that still holds a template placeholder ships it to the site: an
      // unfilled __CTA_URL__ is a live link to /blog/__CTA_URL__. The page and the lockfiles are
      // not templates (a page may write __NEXT_DATA__ as text).
      const left = [];
      for (const e of entries) {
        if (/^0+$/.test(e.newMode) || e.path === filePosix || LOCKFILES.includes(path.posix.basename(e.path)) || !allowed.scaffold(e.path)) continue;
        const spec = rev ? `${rev}:${e.path}` : `:${e.path}`;
        if (Number((await wgx(['cat-file', '-s', spec])).stdout.trim()) > MAX_TEXT) continue;
        const found = PLACEHOLDER.exec((await wgx(['cat-file', 'blob', spec])).stdout);
        if (found) left.push(`${e.path} (${found[0]})`);
      }
      if (left.length) {
        throw prError('PR_PLACEHOLDER', `seo-machine: the scaffold still has template placeholders in ${left.join(', ')}: on the site they would show as they are, and an unfilled link points nowhere. Nothing was pushed. Replace each one as references/surfaces/${scaffold}.md says, then run open again.`);
      }
    }
    if (!refused.length && blog) refused.push(...(await staticGate(entries, tree)));
    if (refused.length) {
      // Before the commit open has staged the change set, so `git checkout -- <file>` leaves it
      // in the index. After it (a hook added the paths) only remove --discard undoes them.
      if (rev !== '') {
        throw prError('PR_PATH_REFUSED', `seo-machine: refused paths: ${refused.join(', ')}. Nothing was pushed; the commit holding them stays local. Run remove --discard and hold the page.`);
      }
      const how = undo.length
        ? `undo them in the worktree with git restore --staged --worktree -- ${undo.map(shellArg).join(' ')} (a new file is deleted, an edited one goes back to the branch)`
        : 'fix them in the worktree';
      throw prError('PR_PATH_REFUSED', `seo-machine: refused paths: ${refused.join(', ')}. Nothing was pushed; ${how}, then run open again, or remove --discard.`);
    }
  };

  // Every page PR rewrites blog/index.html and blog/sitemap.xml, so a page branch
  // made before another page merged conflicts there. Merge the moved base in and
  // rebuild the blog from the merged index with the skill's builder; any other
  // conflict stops open. Whatever fails, the merge is aborted before the error goes up.
  const mergeBaseAndRebuild = async () => {
    const abort = async () => {
      if (!existsSync(path.join(admin, 'MERGE_HEAD'))) return;
      try {
        await wg(['merge', '--abort']);
      } catch (err) {
        throw prError('PR_GIT_FAILED', `seo-machine: git merge --abort failed (${meaningfulLine(err)}), so the worktree is mid-merge; nothing was pushed. Run remove --discard, then start again.`);
      }
    };
    try {
      try {
        await wg(['merge', '--no-ff', '--no-commit', baseRef]);
      } catch (err) {
        const listed = (await wgx(['ls-files', '-u', '-z', '--full-name', '--', ':/'])).stdout;
        const unmerged = [...new Set(listed.split('\0').filter((r) => r.includes('\t')).map((r) => r.slice(r.indexOf('\t') + 1)))];
        const other = unmerged.filter((p) => !p.startsWith(generated));
        if (!unmerged.length || other.length) {
          // An update of a page whose PR already merged: a worktree on the old branch conflicts with the merged copy.
          const next = FINISHED_STATES.has(pagesBefore.find((p) => p.page_id === page)?.state)
            ? `This page's earlier PR is already merged, so the branch predates it: run remove --discard, then start, which begins again from origin/${base}, and redo the edit. Hold the page only if it conflicts again.`
            : 'Hold the page and ask the user.';
          throw prError('PR_BASE_CONFLICT', `seo-machine: origin/${base} moved and does not merge into ${branch} (${other.length ? other.join(', ') : meaningfulLine(err)}); nothing was pushed. ${next}`);
        }
        // Either side of a generated file will do: the build below rewrites it.
        for (const p of unmerged) await wgx(['rm', '-q', '-f', '--', `:(top,literal)${p}`]);
      }
      const tree = await treeAt('');
      const algo = algoOf(tree);
      let wrote = false;
      const afterMerge = (why) => buildFailed(`after merging origin/${base}: ${why}`);
      const sizes = await withBuild(tree, async ({ files, dir }) => {
        wrote = files.size > 0;
        for (const [rel, bytes] of files) {
          if (tree.get(rel)?.oid === blobOid(bytes, algo)) continue;
          const oid = (await wgx(['hash-object', '-w', '--no-filters', path.join(dir, rel)])).stdout.trim();
          await wgx(['update-index', '--add', '--cacheinfo', `100644,${oid},${rel}`]);
        }
        for (const [p, t] of tree) {
          if (pageDir.test(p) && !files.has(p) && t.mode === '100644' && (await builtByUs(p, t.oid))) await wgx(['rm', '-q', '-f', '--', `:(top,literal)${p}`]);
        }
      }, afterMerge);
      if (sizes.length) throw afterMerge(sizes.join(', '));
      try {
        await wg(['commit', '-q', '-m', `Merge origin/${base} into ${branch}; rebuild the blog`]);
      } catch (err) {
        throw prError('PR_COMMIT_FAILED', `seo-machine: the merge of origin/${base} into ${branch} failed to commit: ${meaningfulLine(err)}. Fix what it names and run open again.`);
      }
      // The worktree gets the rebuilt blog the commit holds.
      if (wrote) await wgx(['checkout', '-q', 'HEAD', '--', `:(top,literal)${generated}`]);
    } catch (err) {
      await abort();
      throw err;
    }
  };

  await wgx(['add', '-A']);
  const staged = await changeSet(null);
  await refuse(staged, '');

  if (await succeeds(wg(['diff', '--cached', '--quiet', ...DIFF_FLAGS, staged.mergeBase]))) {
    throw prError('PR_NOTHING', `seo-machine: nothing changed on ${branch} against ${base}. Edit the page first.`);
  }

  // ─── open: commit, merge, check again, push, PR, row ───

  const update = await succeeds(wg(['cat-file', '-e', `refs/remotes/origin/${base}:${filePosix}`]));

  // The brief's format (references/strategy.md): with a formats table in STRATEGY.md, a new
  // page needs a brief whose header names one of its formats; the row stores the table's
  // name for it, which the run's per-format gate reads. Only a missing file is missing.
  const readMissing = (file) => readFile(file, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  const briefPath = path.join(ws, 'briefs', `${page}.md`);
  const briefText = await readMissing(briefPath);
  const formats = formatsOf(await readMissing(path.join(ws, 'STRATEGY.md')));
  const named = briefText === null ? null : briefFormat(briefText);
  const format = formats ? resolveFormat(formats, named) : named;
  if (formats && !update) {
    if (briefText === null) throw prError('PR_BRIEF_MISSING', `seo-machine: the brief ${briefPath} is missing, and STRATEGY.md has formats, so every new page is written from a research brief. Write it, then run open again.`);
    if (named === null) {
      const why = briefFormatField(briefText) === null ? 'в шапке нет поля Формат' : 'поле Формат в шапке пустое';
      throw prError('PR_BRIEF_NO_FORMAT', `seo-machine: ${why} (${briefPath}): name a format of the STRATEGY.md formats table in **Формат:**, then run open again.`);
    }
    if (format === null) throw prError('PR_BRIEF_UNKNOWN_FORMAT', `seo-machine: the brief names the format «${named}», which the STRATEGY.md formats table does not have. Name one of its formats, by name or number, then run open again.`);
  }
  const fm = parseFrontmatter(await readFile(abs, 'utf8'));
  const rawTitle = typeof fm?.title === 'string' ? fm.title.trim() : '';
  const title = rawTitle && !BLOCK_INDICATORS.has(rawTitle) ? rawTitle : page;

  const indexClean = await succeeds(wg(['diff', '--cached', '--quiet', ...DIFF_FLAGS, 'HEAD']));
  if (!indexClean) {
    try {
      await wg(['commit', '-q', '-m', `seo: ${title} (${page})`]);
    } catch (err) {
      throw prError('PR_COMMIT_FAILED', `seo-machine: the commit on ${branch} failed: ${meaningfulLine(err)}. Fix what it names and run open again.`);
    }
  }
  if (remote && !(await succeeds(wg(['merge-base', '--is-ancestor', remoteRef, 'HEAD'])))) {
    try {
      await wg(['merge', '--no-edit', remoteRef]);
    } catch (err) {
      await wg(['merge', '--abort']).catch(() => {});
      throw prError('PR_BRANCH_MOVED', `seo-machine: origin/${branch} moved and does not merge cleanly (${meaningfulLine(err)}); nothing was pushed. Run remove --discard, then start again, and redo the edit on the reviewed branch.`);
    }
  }
  if (publicDir !== null && !(await succeeds(wg(['merge-base', '--is-ancestor', baseRef, 'HEAD'])))) await mergeBaseAndRebuild();
  const head = (await wg(['rev-parse', 'HEAD'])).stdout.trim();
  await refuse(await changeSet(head), head);

  // The only push: the checked commit, by sha, to this page's branch, never forced.
  try {
    await wg(['push', 'origin', `${head}:refs/heads/${branch}`]);
  } catch (err) {
    throw prError('PR_PUSH_FAILED', `seo-machine: pushing ${branch} failed: ${meaningfulLine(err)}. The commit stays local; run open once more, which merges a moved remote in. If it fails again, ask the user.`);
  }
  // Read after the push: an OK written while it ran was on the head before it.
  const pushedAt = clock().toISOString();

  const gh = async (args) => {
    try {
      return await exec('gh', args);
    } catch (err) {
      throw prError('PR_GH_FAILED', `seo-machine: gh failed: ${meaningfulLine(err)}. The branch is pushed; run open again to retry the PR.`);
    }
  };
  const written = await readFile(bodyFile, 'utf8');
  const rendered = answerFor(written, config);
  if (rendered !== written) await writeFile(bodyFile, rendered);
  const list = JSON.parse((await gh(['pr', 'list', '--repo', ghRepo, '--head', branch, '--state', 'open', '--json', 'url,number,isCrossRepository'])).stdout || '[]');
  const ours = list.find((p) => p && p.isCrossRepository === false);
  let pr;
  let created = false;
  if (ours) {
    // gh's own output still has to look like a PR before it lands in a row and an edit call.
    if (!PR_URL.test(String(ours.url)) || !Number.isInteger(ours.number)) {
      throw prError('PR_GH_FAILED', `seo-machine: gh pr list returned ${JSON.stringify(ours)}, not a PR. Run open again to retry.`);
    }
    pr = ours.url;
    await gh(['pr', 'edit', String(ours.number), '--repo', ghRepo, '--title', title, '--body-file', bodyFile]);
  } else {
    const args = ['pr', 'create', '--repo', ghRepo, '--base', base, '--head', branch, '--title', title, '--body-file', bodyFile];
    if (draft) args.push('--draft');
    pr = (await gh(args)).stdout.trim().split('\n').pop().trim();
    if (!PR_URL.test(pr)) throw prError('PR_GH_FAILED', `seo-machine: gh pr create printed ${JSON.stringify(pr)}, not a PR URL. The branch is pushed; run open again to retry.`);
    created = true;
  }

  const current = await readPages();
  const prev = current.find((p) => p.url === url);
  const row = {
    ...prev,
    url, page_id: page, file: filePosix, title, pr, branch, head, update,
    source: 'machine', surface: true, state: 'pr', opened_at: now.toISOString(),
    // When the machine pushed this head: a comment's OK counts for it only when written later.
    pushed_at: prev?.pr === pr && prev.head === head && typeof prev.pushed_at === 'string' ? prev.pushed_at : pushedAt,
  };
  // The same PR reused: it was opened when the row first said so.
  if (!created && prev?.pr === pr && prev.opened_at) row.opened_at = prev.opened_at;
  // The App Store campaign (ct) the page's store link carries, chosen once: a later prefix
  // change never splits the page's installs between two campaigns, and no other page's
  // campaign is the same in any case (validate-page picks it the same way).
  const store = appStoreConfig(config, 'PR_BAD_CONFIG');
  if (store && !(typeof row.campaign === 'string' && row.campaign)) {
    const others = current.filter((p) => p?.url !== url && p?.page_id !== page).map((p) => pageCampaign(p, store.prefix));
    row.campaign = freeCampaign(page, store.prefix, others);
  }
  const rowLocale = locale ?? prev?.locale ?? locales?.[0];
  if (rowLocale) row.locale = rowLocale;
  // The format the brief names: a brief whose field turned blank leaves no stale one behind.
  if (format) row.format = format;
  else if (briefText !== null) delete row.format;
  // A new PR starts with no comments seen, none to answer, no closing reason and no OK.
  if (created) {
    delete row.pr_closed;
    delete row.pr_closed_reason;
    delete row.live_check;
    delete row.approved;
    delete row.merge_hold;
    delete row.merged_by;
    delete row.merge_sha;
    row.comments_seen_ids = [];
  } else if (prev?.pr === pr && typeof prev.approved?.head === 'string' && prev.approved.head === prev.head && head !== prev.head) {
    // The OK follows a push that adds only merges of the base (the branch brought up to date,
    // the blog rebuilt) and leaves the page's own file as it was: the owner's text is the same.
    const own = await git(repo, ['rev-list', '--no-merges', '--max-count=1', head, '--not', prev.head, baseRef]).then((r) => r.stdout.trim(), () => null);
    const blobAt = (rev) => git(repo, ['rev-parse', '--verify', '-q', `${rev}:${filePosix}`]).then((r) => r.stdout.trim(), () => null);
    const before = own === '' ? await blobAt(prev.head) : null;
    if (before !== null && before === (await blobAt(head))) row.approved = { ...prev.approved, head };
  }
  const merged = [...current.filter((p) => p.url !== url), row].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  await writeJson(ws, 'pages.json', { pages: merged });
  return { pr, head, update };
}

// The PR body's first answer (templates/pr-body.<locale>.md, «Что значит твой ответ») says who
// merges, so open writes it for config.merge_by whatever line the session left there.
const ANSWER_LINE = /^- \*\*(Страница нравится|You like the page|Merge pull request):\*\*.*$/m;
const ANSWERS = {
  agent: {
    ru: '- **Страница нравится:** напиши «ок»: следующий запуск смержит PR и отправит страницу в поиск после деплоя.',
    en: '- **You like the page:** write “ok”: the next run merges the PR and submits the page to search engines after the deploy.',
  },
  owner: {
    ru: '- **Merge pull request:** публикуем. После деплоя я проверю страницу на сайте и отправлю её в поисковики.',
    en: '- **Merge pull request:** publish. After the deploy I check the page is live and submit it to search engines.',
  },
};
export function answerFor(body, config) {
  const m = ANSWER_LINE.exec(body);
  if (!m) return body;
  const locale = /[А-Яа-яЁё]/.test(m[0]) ? 'ru' : 'en';
  return body.replace(ANSWER_LINE, ANSWERS[agentMerges(config) ? 'agent' : 'owner'][locale]);
}

// The basic PR's answers (templates/pr-body-basic.<locale>.md): the first says who merges and
// the comment line whether an «ок» merges it, so record writes both for config.merge_by. The
// agent's lines are the template's own.
const BASIC_ANSWER_LINES = [
  {
    line: /^- \*\*(Правки подходят|The fixes look right|Merge pull request):\*\*.*$/m,
    agent: {
      ru: '- **Правки подходят:** напиши «ок» в PR, и я смержу его сам, когда пройдут проверки. После деплоя я проверю страницы и отправлю карту сайта и адреса в поисковики.',
      en: '- **The fixes look right:** write “ok” in the PR, and I merge it myself once its checks pass. After the deploy I check the pages and submit the sitemap and the URLs to search engines.',
    },
    owner: {
      ru: '- **Merge pull request:** правки подходят. После деплоя я проверю страницы и отправлю карту сайта и адреса в поисковики.',
      en: '- **Merge pull request:** the fixes look right. After the deploy I check the pages and submit the sitemap and the URLs to search engines.',
    },
  },
  {
    line: /^- \*\*(Комментарий в PR|Comment on the PR):\*\*.*$/m,
    agent: {
      ru: '- **Комментарий в PR:** напиши в PR, что поменять, и скажи агенту в сессии «поправь PR». По расписанию я комментарии к этому PR не читаю: запуск только напомнит о них в отчёте и не смержит PR, пока ты не напишешь «ок» снова.',
      en: '- **Comment on the PR:** write in the PR what to change, then tell the agent in a session “fix the PR”. Scheduled runs do not act on comments on this PR: a run only reminds you of them in its report and does not merge the PR until you write “ok” again.',
    },
    owner: {
      ru: '- **Комментарий в PR:** напиши в PR, что поменять, и скажи агенту в сессии «поправь PR». По расписанию я комментарии к этому PR не читаю: запуск только напомнит о них в отчёте.',
      en: '- **Comment on the PR:** write in the PR what to change, then tell the agent in a session “fix the PR”. Scheduled runs do not act on comments on this PR: a run only reminds you of them in its report.',
    },
  },
];
export function basicAnswerFor(body, config) {
  const mode = agentMerges(config) ? 'agent' : 'owner';
  let out = String(body);
  for (const a of BASIC_ANSWER_LINES) {
    const m = a.line.exec(out);
    if (m) out = out.replace(a.line, a[mode][/[А-Яа-яЁё]/.test(m[0]) ? 'ru' : 'en']);
  }
  return out;
}

// No --repo flag on purpose: an unknown flag is a usage error.
function parseArgs(argv) {
  const valued = { '--site': 'site', '--page': 'page', '--file': 'file', '--url': 'url', '--locale': 'locale', '--scaffold': 'scaffold', '--pr': 'pr', '--head': 'approveHead', '--said': 'said' };
  const args = { action: argv[0], draft: false, discard: false, noEdit: false, basic: false, urls: [] };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--url' && i + 1 < argv.length) args.urls.push(argv[i + 1]);
    if (argv[i] === '--draft') args.draft = true;
    else if (argv[i] === '--basic') args.basic = true;
    else if (argv[i] === '--discard') args.discard = true;
    else if (argv[i] === '--no-edit') args.noEdit = true;
    else if (Object.hasOwn(valued, argv[i]) && i + 1 < argv.length) args[valued[argv[i]]] = argv[i] === '--site' ? siteArg(argv[++i]) : argv[++i];
    else args.unknown = argv[i];
  }
  return args;
}

async function main() {
  const { unknown, ...args } = parseArgs(process.argv.slice(2));
  if (args.basic) return basicMain(args, unknown);
  delete args.basic;
  delete args.urls;
  delete args.pr;
  const approveOnly = args.action !== 'approve' && (args.approveHead !== undefined || args.said !== undefined);
  if (unknown !== undefined || !ACTIONS.has(args.action) || !args.site || args.page === undefined || approveOnly) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const result = await runPr({ ...args, home: os.homedir(), env: process.env, now: new Date() });
    if (args.action === 'start') process.stdout.write(`${result.worktree}\n`);
    else if (args.action === 'open') process.stdout.write(`${result.pr}\n`);
    else if (args.action === 'reply') process.stdout.write(`${result.comment}\n`);
    else if (args.action === 'approve') process.stdout.write(`approved ${result.head}\n`);
    else if (args.action === 'merge') process.stdout.write(`${result.outcome}${result.commit ? ` ${result.commit}` : ''}\n`);
    else process.stdout.write(result.removed ? 'removed\n' : 'nothing to remove\n');
    process.exit(0);
  } catch (err) {
    const code = typeof err?.code === 'string' && err.code.startsWith('PR_') ? err.code : null;
    process.stderr.write(code ? `${code}: ${err.message}\n` : `ERROR: ${err.message}\n`);
    process.exit(1);
  }
}

async function basicMain(args, unknown) {
  const approveOnly = args.action !== 'approve' && (args.approveHead !== undefined || args.said !== undefined);
  if (unknown !== undefined || !BASIC_ACTIONS.has(args.action) || !args.site || args.page !== undefined || (args.action === 'record') !== (args.pr !== undefined) || approveOnly) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const result = await runBasicPr({ action: args.action, site: args.site, pr: args.pr, urls: args.urls, approveHead: args.approveHead, said: args.said, home: os.homedir(), env: process.env, now: new Date() });
    if (args.action === 'merge') process.stdout.write(`${result.outcome}${result.commit ? ` ${result.commit}` : ''}\n`);
    else process.stdout.write(`${args.action === 'record' ? 'recorded' : 'approved'} ${result.head}\n`);
    process.exit(0);
  } catch (err) {
    const code = typeof err?.code === 'string' && err.code.startsWith('PR_') ? err.code : null;
    process.stderr.write(code ? `${code}: ${err.message}\n` : `ERROR: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
