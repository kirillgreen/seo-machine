// Detect run: the first pass over a new site. Follows robots.txt to the
// sitemaps (bounded in breadth, read whole or counted as unread), reads the home
// page's language, scans the repo's Markdown for content surfaces, matches them
// to sitemap URLs (or probes one route when nothing matches, with a made-up
// control URL in the same segment to tell a real page from an app shell that
// answers 200 to everything), finds the package stack, and writes pages.json,
// inventory.json, a draft surface.md, a seeded config.json and one log line.
// A re-run replaces every `existing` row it owns and keeps the rows others
// wrote; a surface.md the user confirmed is left alone and the fresh draft goes
// to surface.inferred.md. With no surface, surface.md says so (`status: none`;
// when it already holds a draft or the user's text, that goes to surface.inferred.md),
// and inventory.json names the folders the host may serve and the scaffold that
// fits. When nothing on the site answers, the run rejects before writing
// anything. All network goes through the bounded fetcher, paced (lib/polite.mjs);
// a site that limits requests stops the run before any write. It reads the working
// tree, so it also says how many commits HEAD is behind origin/<default branch>
// as the last fetch left it; it never fetches itself. With --no-repo (a site on
// a hosted platform) it reads only the site and records no repo.

import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { politeFetcher } from './lib/polite.mjs';
import { extractPageFacts } from './lib/audit.mjs';
import {
  parseSitemap, sitemapCandidates, classifyUrls, parseFrontmatter, inferSurfaces, matchSurface, literalRoutes, ROOT_SEGMENT,
} from './lib/inventory.mjs';
import { resolveWorkspace, readJson, writeJson, appendLog } from './lib/workspace.mjs';
import { githubRepoFromUrl } from './lib/github.mjs';
import { parseFlags } from './lib/args.mjs';
import { middlewareReach } from './lib/middleware.mjs';
import { suffixFromLayout, suffixFromTitle } from './lib/title.mjs';

const USAGE = 'usage: node scripts/detect.mjs --site <url> [--repo <path> | --no-repo]';
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const SITEMAP_MAX_BODY_BYTES = 50 * 1024 * 1024;
const SITEMAP_TIMEOUT_MS = 30_000;
const MAX_CHILD_SITEMAPS = 50;
const MAX_ROBOTS_CANDIDATES = 10;
const MAX_SITEMAP_FETCHES = 60;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DEPTH = 8;
const MAX_WALK_ENTRIES = 50_000;
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'ios', 'android', 'Pods', 'target', 'DerivedData', 'venv',
]);
const FRAMEWORKS = ['next', 'astro', 'nuxt', '@sveltejs/kit', 'gatsby', '@remix-run/react', 'vite', 'express'];
// The dependencies that decide which scaffold fits a repo with no surface.
const HINTS = ['next', 'vite', 'express', 'astro'];
const ROUTER_DIRS = ['app', 'src/app'];
const LAYOUT_EXTS = ['tsx', 'jsx', 'ts', 'js'];
// The comment and the matcher of the proxy the nextjs-app scaffold adds
// (templates/scaffolds/nextjs-app/proxy.ts), however the owner's formatter writes them. The
// matcher counts too: an owner may paste the rest into a middleware for the whole site.
const SCAFFOLD_PROXY = [
  /^\/\/ seo-machine: the blog's Markdown copies\./m,
  /\bmatcher:\s*\[\s*(["'])\/blog\1,\s*(["'])\/blog\/:slug\(\[\^\/\.\]\+\)\2,?\s*\]/,
];
const MIDDLEWARE_FILES = ['middleware', 'proxy'].flatMap((name) => ['', 'src/'].flatMap((dir) => ['ts', 'js', 'mjs'].map((ext) => `${dir}${name}.${ext}`)));
const BLOG_PROBE = '/blog/seo-machine-check';
const KEEP_SCRIPT = /check|verify|sitemap/;
const DENY_SCRIPT_TOKENS = new Set(['db', 'reset', 'seed', 'deploy', 'release', 'publish']);
const DENY_SCRIPT_PREFIX = 'migrat';
const NOINDEX_TOKENS = /(^|[,\s])(noindex|none)([,\s]|$)/i;
const UNREAD_SITEMAP = /^(too_large|invalid|refused|http_\d+)$/;
const CONTROL_RANDOM_BYTES = 8;
const CONTROL_SLUG_PREFIX = 'seo-machine-check-';
const NOT_DETECTED = 'not detected — confirm in the interview';
const LOCKFILES = [
  ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'],
];
const PLAIN_DIR = /^[\w./-]+$/;

function detectError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// A repo name as one line of surface.md or log.md: folder names may hold newlines and
// other control characters, which would add headings or log entries of their own, so
// each shows as a visible escape (`\n`, `\u0007`). inventory.json keeps the real name;
// JSON escapes it.
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const ESCAPES = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
const oneLine = (text) => String(text).replace(new RegExp(CONTROL.source, 'gu'),
  (c) => ESCAPES[c] ?? `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`);

const surfaceNote = (top) => {
  if (!top) return 'surface none';
  return `surface ${oneLine(top.dir)} (${top.matched}/${top.count} in sitemap${top.soft404 ? ', routes unconfirmed' : ''})`;
};

const isOk = (res) => res.outcome === 'ok' && res.status >= 200 && res.status < 300;

// An `http://` site is upgraded to https on the same host: the fetcher is https-only.
function siteOrigin(site) {
  const raw = String(site ?? '').trim();
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  return url.protocol === 'http:' ? `https://${url.host}` : url.origin;
}

async function assertRepo(repo) {
  const info = await stat(repo).catch(() => null);
  if (!info || !info.isDirectory()) throw detectError('DETECT_NO_REPO', `seo-machine: repo not found: ${repo}`);
}

// The skill itself is never the product: its own folder or a folder inside it, or a
// folder whose ancestors, up to the first one with .git, hold a SKILL.md named
// seo-machine (a second checkout of the skill, its evals/fixtures included). Run from
// the skill folder, detect once read a surface out of the skill's eval fixtures.
const realPath = async (p) => realpath(p).catch(() => path.resolve(p));
const skillDirError = (here) => detectError('DETECT_SKILL_DIR', `seo-machine: ${here} is the skill's own folder, not the product: `
  + "pass --repo <path> for the product's checkout, or --no-repo for a site with no repo (a hosted store or a site builder)");

async function isSkillCopy(dir) {
  const skillMd = await readFile(path.join(dir, 'SKILL.md'), 'utf8').catch(() => null);
  return skillMd !== null && parseFrontmatter(skillMd)?.name === 'seo-machine';
}

// The git root at or above `here`, or null; throws DETECT_SKILL_DIR when `here` is the skill.
async function checkoutRoot(here, skillDir) {
  const rel = path.relative(await realPath(skillDir), here);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) throw skillDirError(here);
  for (let dir = here; ; dir = path.dirname(dir)) {
    if (await isSkillCopy(dir)) throw skillDirError(here);
    if (await stat(path.join(dir, '.git')).catch(() => null)) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

// The repo when the CLI gets neither --repo nor --no-repo: the current folder, but
// only when it is a git checkout and not the skill itself.
export async function repoFromCwd(cwd, skillDir = SKILL_DIR) {
  const here = await realPath(cwd);
  if (await checkoutRoot(here, skillDir) !== null) return path.resolve(cwd);
  throw detectError('DETECT_NEEDS_REPO', `seo-machine: ${here} is not a git checkout, so detect will not guess: `
    + "pass --repo <path> for the product's checkout, or --no-repo for a site with no repo (a hosted store or a site builder)");
}

// ─── Sitemaps ───

async function fetchSitemap(url, fetchUrl) {
  const res = await fetchUrl(url);
  if (res.outcome === 'refused') return { entry: { url, status: 'refused' } };
  if (!isOk(res)) return { entry: { url, status: `http_${res.status}` } };
  if (res.body_truncated) return { entry: { url, status: 'too_large' } };
  try {
    const { kind, locs } = parseSitemap(res.body);
    return { entry: { url, status: 'ok', kind, count: locs.length }, kind, locs };
  } catch {
    return { entry: { url, status: 'invalid' } };
  }
}

async function collectSitemaps({ origin, policy, net, fetchUrl }) {
  const robots = await net.robots(policy);
  const robotsTxt = robots.outcome === 'ok' ? robots.robots_txt : null;
  const sitemaps = [];
  const urls = new Set();
  const seen = new Set();
  let fetches = 0;
  const visit = async (url, expand) => {
    if (seen.has(url)) return;
    seen.add(url);
    if (fetches >= MAX_SITEMAP_FETCHES) {
      sitemaps.push({ url, status: 'skipped_limit' });
      return;
    }
    fetches += 1;
    const { entry, kind, locs } = await fetchSitemap(url, fetchUrl);
    sitemaps.push(entry);
    if (kind === 'urlset') for (const loc of locs) urls.add(loc);
    if (kind === 'index' && expand) {
      for (const child of locs.slice(0, MAX_CHILD_SITEMAPS)) await visit(child, false);
    }
  };
  const candidates = sitemapCandidates({ origin, robotsTxt });
  for (const candidate of candidates.slice(0, MAX_ROBOTS_CANDIDATES)) await visit(candidate, true);
  for (const candidate of candidates.slice(MAX_ROBOTS_CANDIDATES)) {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      sitemaps.push({ url: candidate, status: 'skipped_limit' });
    }
  }
  return { robots, sitemaps, urls: [...urls] };
}

// The home page's language: `primary` is the subtag reported in inventory.json;
// `defaults` (full tag and subtag) are the locales that take no URL prefix.
async function homeLocale(origin, fetchUrl) {
  const res = await fetchUrl(`${origin}/`);
  const fallback = { refused: res.outcome === 'refused', primary: 'en', defaults: ['en'], title: null };
  if (!isOk(res)) return fallback;
  const facts = extractPageFacts(res.body);
  const title = facts.title?.replace(/\s+/g, ' ').trim() || null;
  const full = facts.lang?.trim().toLowerCase();
  if (!full) return { ...fallback, title };
  const primary = full.split('-')[0];
  return { refused: false, primary, defaults: [...new Set([full, primary])], title };
}

// ─── Repo scan ───

async function walk(root, visit, state = { entries: 0, truncated: false }, rel = '', depth = 0) {
  const entries = await readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (state.truncated) return state;
    if (state.entries >= MAX_WALK_ENTRIES) {
      state.truncated = true;
      return state;
    }
    state.entries += 1;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const skipped = entry.name.startsWith('.') || SKIP_DIRS.has(entry.name);
      if (!skipped && depth < MAX_DEPTH) await walk(root, visit, state, child, depth + 1);
    } else if (entry.isFile()) {
      await visit(child, entry.name);
    }
  }
  return state;
}

async function readMarkdown(file) {
  try {
    if ((await stat(file)).size > MAX_FILE_BYTES) return null;
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

// Repo housekeeping files, never content, translations included (`README.ru.md`, `README.zh-CN.md`).
const NOT_CONTENT = /^(readme|changelog|license|licence|contributing|code_of_conduct|security|agents|claude)(\.[a-z-]+)?\.mdx?$/i;

// The titled Markdown a surface is read from, plus the folders holding at least two
// content files without a frontmatter title, most first: detect cannot read those as a
// surface, so the output names them instead of staying silent.
async function scanMarkdown(repo) {
  const files = [];
  const untitled = new Map();
  const { truncated } = await walk(repo, async (rel, name) => {
    if (!/\.mdx?$/i.test(name)) return;
    const text = await readMarkdown(path.join(repo, rel));
    const frontmatter = text === null ? null : parseFrontmatter(text);
    if (frontmatter) files.push({ path: rel, frontmatter });
    if (typeof frontmatter?.title !== 'string' && !NOT_CONTENT.test(name)) {
      const dir = path.posix.dirname(rel);
      untitled.set(dir, (untitled.get(dir) ?? 0) + 1);
    }
  });
  const skipped = [...untitled].filter(([, count]) => count >= 2).map(([dir, count]) => ({ dir, count }))
    .sort((a, b) => b.count - a.count || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0)).slice(0, 3);
  return { files, truncated, skipped };
}

// ─── Stack ───

async function nearestPackage(repo, dir) {
  const parts = dir ? dir.split('/') : [];
  for (let n = parts.length; n >= 0; n--) {
    const rel = parts.slice(0, n).join('/');
    const text = await readFile(path.join(repo, rel, 'package.json'), 'utf8').catch(() => null);
    if (text === null) continue;
    try {
      return { rel, pkg: JSON.parse(text) };
    } catch {
      // Not JSON: as if absent, keep walking up.
    }
  }
  return null;
}

// The first file under the package dir whose name contains `indexnow`, as a
// repo-relative path in plain code-unit order; null when there is none.
async function firstIndexNow(repo, rel) {
  const found = [];
  await walk(path.join(repo, rel), (child, name) => {
    if (/indexnow/i.test(name)) found.push(rel ? `${rel}/${child}` : child);
  });
  return found.sort()[0] ?? null;
}

// The package manager from the nearest lockfile: the package dir's own, then the root's.
async function packageManager(repo, rel) {
  for (const dir of rel ? [rel, ''] : ['']) {
    for (const [file, manager] of LOCKFILES) {
      if (await stat(path.join(repo, dir, file)).catch(() => null)) return manager;
    }
  }
  return 'npm';
}

// A script an agent may run: `build`, or a check/verify/sitemap script, unless
// one of its `:`/`-`/`_`/`.` tokens names a migration, database or release step.
function isSafeScript(name) {
  if (name !== 'build' && !KEEP_SCRIPT.test(name)) return false;
  return !name.toLowerCase().split(/[:\-_.]/)
    .some((token) => token.startsWith(DENY_SCRIPT_PREFIX) || DENY_SCRIPT_TOKENS.has(token));
}

async function detectStack(repo, dir) {
  const nearest = await nearestPackage(repo, dir);
  if (!nearest) return null;
  const { rel, pkg } = nearest;
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  const scripts = Object.fromEntries(Object.entries(pkg.scripts ?? {}).filter(([name]) => isSafeScript(name)));
  const indexnowFile = await firstIndexNow(repo, rel);
  const manager = await packageManager(repo, rel);
  return {
    stack: {
      package_dir: rel || '.',
      framework: FRAMEWORKS.find((name) => name in deps) ?? null,
      scripts,
      indexnow: indexnowFile !== null,
      manager,
      hints: HINTS.filter((name) => name in deps),
    },
    manager,
    indexnowFile,
  };
}

// ─── No surface: served folders and the scaffold that fits ───

const normTitle = (title) => (title ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const depth = (dir) => (dir === '.' ? 0 : dir.split('/').length);
const byDepth = (a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0);

// Folders the host may serve, best first: a folder whose index.html carries the
// live home page's title (a Vite app's own root index.html is its entry
// template, so its public/ stands in), then public/ when it exists.
async function servedDirs(repo, homeTitle, found) {
  const want = normTitle(homeTitle);
  const viteRoot = found?.stack.hints.includes('vite') ? found.stack.package_dir : null;
  const matches = [];
  if (want) {
    await walk(repo, async (rel, name) => {
      if (name !== 'index.html') return;
      const text = await readMarkdown(path.join(repo, rel));
      if (text === null || normTitle(pageTitle(text)) !== want) return;
      matches.push(path.posix.dirname(rel));
    });
  }
  const out = [];
  const add = (dir, why) => {
    if (!out.some((d) => d.dir === dir)) out.push({ dir, why });
  };
  for (const dir of matches.filter((d) => d !== viteRoot).sort(byDepth)) add(dir, 'title');
  if (viteRoot !== null && matches.includes(viteRoot)) add(viteRoot === '.' ? 'public' : `${viteRoot}/public`, 'vite');
  const publicDir = found && found.stack.package_dir !== '.' ? `${found.stack.package_dir}/public` : 'public';
  if ((await stat(path.join(repo, publicDir)).catch(() => null))?.isDirectory()) add(publicDir, 'public');
  return out;
}

const PAGES_ROUTER = 'a Next.js app on the Pages Router: nextjs-app needs the App Router, and a static folder ' +
  'beside a Next app is not a blog, so no scaffold fits; ask the user how its pages are built';
const NO_ROOT_LAYOUT = 'no root layout in app/ or src/app/, nor under one [segment] or (group) there → Pages Router';

const NEXT_DIRS = ['app', 'src/app', 'pages', 'src/pages'];
const NEXT_SCRIPT = /\bnext\s+(build|dev)\b/;

// A package is a Next app when it depends on next and has a router folder or a
// `next build` / `next dev` script: a library with next as a devDependency only
// (Storybook, shared components) is not one.
async function isNextApp(repo, dir) {
  const text = await readFile(path.join(repo, dir, 'package.json'), 'utf8').catch(() => null);
  let pkg = null;
  try {
    pkg = text === null ? null : JSON.parse(text);
  } catch {
    return false;
  }
  if (!pkg || !('next' in { ...pkg.devDependencies, ...pkg.dependencies })) return false;
  if (Object.values(pkg.scripts ?? {}).some((cmd) => NEXT_SCRIPT.test(String(cmd)))) return true;
  for (const sub of NEXT_DIRS) {
    if ((await stat(path.join(repo, dir, sub)).catch(() => null))?.isDirectory()) return true;
  }
  return false;
}

// Next apps in the repo, best first: the package the stack came from, then a monorepo's
// apps/* and packages/* in plain name order. A folder whose name holds a control
// character is never offered: no command or PR should be built on it.
async function nextApps(repo, found) {
  const candidates = found?.stack.hints.includes('next') ? [found.stack.package_dir] : [];
  for (const parent of ['apps', 'packages']) {
    const entries = await readdir(path.join(repo, parent), { withFileTypes: true }).catch(() => []);
    for (const name of entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
      const dir = `${parent}/${name}`;
      if (!candidates.includes(dir)) candidates.push(dir);
    }
  }
  const dirs = [];
  for (const dir of candidates) {
    if (!CONTROL.test(dir) && (await isNextApp(repo, dir))) dirs.push(dir);
  }
  return dirs;
}

// The App Router's root layout, as a repo-relative path, or null: `layout.*` in app/ or
// src/app/, else one level down under a dynamic segment or a route group, in name order.
async function rootLayout(repo, dir) {
  const base = dir === '.' ? '' : dir;
  const isFile = async (rel) => (await stat(path.join(repo, base, rel)).catch(() => null))?.isFile() === true;
  const shown = (rel) => (base ? `${base}/${rel}` : rel);
  for (const routerDir of ROUTER_DIRS) {
    for (const ext of LAYOUT_EXTS) if (await isFile(`${routerDir}/layout.${ext}`)) return shown(`${routerDir}/layout.${ext}`);
  }
  for (const routerDir of ROUTER_DIRS) {
    const entries = await readdir(path.join(repo, base, routerDir), { withFileTypes: true }).catch(() => []);
    const segments = entries.filter((e) => e.isDirectory() && ROOT_SEGMENT.test(e.name)).map((e) => e.name).sort();
    for (const segment of segments) {
      for (const ext of LAYOUT_EXTS) {
        if (await isFile(`${routerDir}/${segment}/layout.${ext}`)) return shown(`${routerDir}/${segment}/layout.${ext}`);
      }
    }
  }
  return null;
}

// The major version of next an app's package.json asks for (`^16.1.0` → 16), or null
// when it names none (`latest`, `canary`, `workspace:*`), with the raw range.
async function nextMajor(repo, dir) {
  const text = await readFile(path.join(repo, dir, 'package.json'), 'utf8').catch(() => null);
  let pkg = null;
  try {
    pkg = text === null ? null : JSON.parse(text);
  } catch {
    pkg = null;
  }
  const range = { ...pkg?.devDependencies, ...pkg?.dependencies }.next;
  const m = typeof range === 'string' ? /^[\^~>=v\s]*(\d+)/.exec(range) : null;
  return { major: m ? Number(m[1]) : null, range: typeof range === 'string' ? range : null };
}

// Each Next app's middleware file that may run on the blog: one whose matcher catches a
// /blog/… path, one with no matcher, and one whose matcher detect cannot read. Read as
// text only; a file too large to be a middleware is unread. `proxy.*` is the middleware
// only from Next 16 on: on an older next it is some other script and is skipped, and with
// no version to read it is unread. The scaffold's own proxy is made for the blog: no finding.
async function blogMiddleware(repo, found) {
  const findings = [];
  for (const dir of await nextApps(repo, found)) {
    const version = await nextMajor(repo, dir);
    for (const rel of MIDDLEWARE_FILES) {
      const file = dir === '.' ? rel : `${dir}/${rel}`;
      const info = await stat(path.join(repo, file)).catch(() => null);
      if (!info?.isFile()) continue;
      const proxy = /(^|\/)proxy\.\w+$/.test(rel);
      if (proxy && version.major !== null && version.major < 16) continue;
      const text = info.size > MAX_FILE_BYTES ? null : await readFile(path.join(repo, file), 'utf8');
      if (text !== null && SCAFFOLD_PROXY.every((re) => re.test(text))) continue;
      let reach = text === null
        ? { status: 'unread', reason: 'the file is larger than 1 MB' }
        : middlewareReach(text, BLOG_PROBE);
      if (reach.status === 'misses') continue;
      if (proxy && version.major === null) {
        reach = { status: 'unread', reason: `proxy.* is the middleware only on Next 16 or later, and package.json gives next ${version.range === null ? 'no version' : JSON.stringify(version.range)}` };
      }
      findings.push(reach.status === 'catches'
        ? { file, status: 'catches', matcher: reach.matcher, path: reach.path }
        : reach.status === 'every' ? { file, status: 'every' } : { file, status: 'unread', reason: reach.reason });
    }
  }
  return findings;
}

// The first Next app with an App Router root layout takes nextjs-app; a Next app without one
// (the Pages Router) takes no scaffold, with the reason; a repo with no Next app takes
// static-html in the best served folder. package_dir names a Next app off the repo root,
// and `why` says what decided the router.
async function suggestScaffold(repo, found, served) {
  const apps = await nextApps(repo, found);
  const at = (dir) => (dir === '.' ? {} : { package_dir: dir });
  for (const dir of apps) {
    const layout = await rootLayout(repo, dir);
    if (layout) return { name: 'nextjs-app', ...at(dir), why: `root layout at ${layout} → App Router` };
  }
  if (apps.length) return { name: 'none', ...at(apps[0]), reason: PAGES_ROUTER, why: NO_ROOT_LAYOUT };
  return { name: 'static-html', public_dir: served[0]?.dir ?? null };
}

const SERVED_WHY = {
  title: "its index.html has the live home page's title",
  vite: 'Vite copies it into the build as it is',
  public: 'a public/ folder; confirm the host serves it',
};

function noSurfaceMarkdown(found, served, scaffold) {
  const stack = found
    ? [
      [found.stack.framework ?? 'no known framework', found.manager, `package ${oneLine(found.stack.package_dir)}`].join(' · '),
      ...Object.keys(found.stack.scripts).map((name) => `${name}: ${found.manager} run ${name}`),
    ].join('\n')
    : 'no package.json — a plain static site, or a stack detect does not read';
  const folders = served.length
    ? served.map((d) => `${oneLine(d.dir)} — ${SERVED_WHY[d.why]}`).join('\n')
    : 'none found — ask the user which folder the host publishes';
  const app = scaffold.package_dir ? oneLine(scaffold.package_dir) : null;
  const suggestion = scaffold.name === 'nextjs-app'
    ? `nextjs-app${app ? ` in ${app}` : ''}: references/surfaces/nextjs-app.md\n${oneLine(scaffold.why)}`
    : scaffold.name === 'none'
      ? `none${app ? ` (${app})` : ''}: ${scaffold.reason}\n${oneLine(scaffold.why)}`
      : `static-html, ${scaffold.public_dir ? `serving ${oneLine(scaffold.public_dir)}` : 'once the user names the served folder'}: references/surfaces/static-html.md`;
  return [
    '---', 'status: none', '---', '',
    '# No content folder', '',
    'The repo has no folder of Markdown pages yet, so a new page has nowhere to go.',
    'The first page ships together with a small blog scaffold in one PR, after the user says yes.', '',
    '## Stack', '', stack, '',
    '## Served folders', '', folders, '',
    '## Suggested scaffold', '', suggestion, '',
  ].join('\n');
}

// surface.md for --no-repo: the site lives on a hosted platform the skill has no repo for.
function hostedMarkdown() {
  return [
    '---', 'status: none', '---', '',
    '# Hosted platform, no repo', '',
    'The site runs on a hosted platform (Shopify, Framer, Webflow, Tilda, Wix or another) and has no repo the skill can open.',
    'There is no content folder, no scaffold and no PR: the basic path writes a checklist the owner pastes into the platform',
    '(references/basic.md, «Sites on a hosted platform»).', '',
  ].join('\n');
}

// ─── Surfaces ───

const localePrefix = (item, defaults) => {
  const locale = item.locale?.toLowerCase() ?? null;
  return locale === null || defaults.includes(locale) ? '' : `/${locale}`;
};

const pageUrl = (origin, segment, item, defaults) => `${origin}${localePrefix(item, defaults)}/${segment}/${item.slug}`;

const surfaceRow = ({ url, item, inSitemap }) => ({
  url, locale: item.locale, title: item.title, source: 'existing', surface: true, file: item.path, in_sitemap: inSitemap,
});

const pageTitle = (body) => extractPageFacts(body).title?.replace(/\s+/g, ' ').trim() || null;

// A 2xx probe is a soft 404 when a made-up URL in the same segment also answers
// 2xx with the same title, or when the probe has no title of its own to compare.
async function isSoft404({ res, controlUrl, fetchUrl }) {
  const control = await fetchUrl(controlUrl);
  if (!isOk(control)) return false;
  const title = pageTitle(res.body);
  return title === null || title === pageTitle(control.body);
}

// One route probe (plus one control) for a surface with no sitemap matches.
async function probeSurface({ surface, origin, defaults, fetchUrl, random }) {
  const segment = surface.dir.split('/').pop();
  const item = surface.items.find((i) => defaults.includes(i.locale?.toLowerCase())) ?? surface.items[0];
  const url = pageUrl(origin, segment, item, defaults);
  const res = await fetchUrl(url);
  if (res.outcome === 'refused') return { probe: { url, status: 'refused', noindex: false }, routes: [], rows: [] };
  const noindex = extractPageFacts(res.body).noindex || NOINDEX_TOKENS.test(res.x_robots_tag ?? '');
  if (!isOk(res)) return { probe: { url, status: res.status, noindex }, routes: [], rows: [] };
  const hex = Buffer.from(random(CONTROL_RANDOM_BYTES)).toString('hex');
  const controlUrl = `${origin}${localePrefix(item, defaults)}/${segment}/${CONTROL_SLUG_PREFIX}${hex}`;
  const soft404 = await isSoft404({ res, controlUrl, fetchUrl });
  const probe = { url, status: res.status, noindex, soft404 };
  if (soft404) return { probe, routes: [], rows: [] };
  const routes = [`/${segment}/<slug>`];
  if (surface.locales.some((l) => !defaults.includes(l.toLowerCase()))) routes.push(`/<locale>/${segment}/<slug>`);
  const rows = surface.items.map((i) => surfaceRow({ url: pageUrl(origin, segment, i, defaults), item: i, inSitemap: false }));
  return { probe, routes: routes.sort(), rows };
}

async function resolveSurface({ surface, urls, origin, defaults, fetchUrl, random }) {
  const { matched, routes } = matchSurface(surface, urls, { origin, defaultLocale: defaults });
  const record = {
    dir: surface.dir, pattern: surface.pattern, count: surface.count, locales: surface.locales, keys: surface.keys,
    matched: matched.length, routes,
  };
  if (matched.length) {
    const rows = matched.map((m) => surfaceRow({ url: m.url, item: m, inSitemap: true }));
    return { record, rows };
  }
  const probed = await probeSurface({ surface, origin, defaults, fetchUrl, random });
  return { record: { ...record, routes: probed.routes, probe: probed.probe }, rows: probed.rows };
}

// A route found on more than one surface stays on the one with more matched
// items, then the larger count, then the dir in plain string order; the others lose it.
function settleRoutes(resolved) {
  const rank = [...resolved].sort(({ record: a }, { record: b }) =>
    b.matched - a.matched || b.count - a.count || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  const claimed = new Set();
  for (const entry of rank) {
    const routes = entry.record.routes.filter((route) => !claimed.has(route));
    for (const route of routes) claimed.add(route);
    if (routes.length === entry.record.routes.length) continue;
    entry.record = { ...entry.record, routes };
    // A surface left with no route is not a page surface: its pages are another surface's.
    if (!routes.length) entry.rows = [];
  }
}

// The package dir as a `cd` argument: single-quoted unless it is a plain path.
const shellDir = (dir) => (PLAIN_DIR.test(dir) ? dir : `'${dir.replace(/'/g, "'\\''")}'`);

const surfaceBlock = (surface) => [
  `# ${oneLine(surface.dir)}`, '',
  '## Folder', '', oneLine(surface.dir), '',
  '## File name', '', oneLine(surface.pattern), '',
  '## Frontmatter', '', surface.keys.join(', '), '',
  '## Routes', '', surface.routes.length ? surface.routes.join('\n') : NOT_DETECTED, '',
];

// One block per routed surface (or the first surface when none is routed), the
// shared build and deploy sections, then the folders that are not page surfaces.
function surfaceMarkdown(records, found) {
  const routed = records.filter((r) => r.routes.length);
  const unrouted = records.filter((r) => !r.routes.length);
  const prefix = found && found.stack.package_dir !== '.' ? `cd ${shellDir(found.stack.package_dir)} && ` : '';
  // A package dir with a control character gets no command: it would not run as written.
  const scripts = found && CONTROL.test(found.stack.package_dir)
    ? [`package ${oneLine(found.stack.package_dir)} has a control character in its name, so no command is written; confirm in the interview`]
    : Object.keys(found?.stack.scripts ?? {}).map((name) => `${prefix}${found.manager} run ${name}`);
  const indexnow = found?.indexnowFile
    ? `IndexNow: the repo has ${oneLine(found.indexnowFile)}, so publish leaves pinging to the product`
    : 'IndexNow: not detected';
  return [
    '---', 'status: inferred', '---', '',
    ...(routed.length ? routed : records.slice(0, 1)).flatMap(surfaceBlock),
    '## Build and verify', '', scripts.length ? scripts.join('\n') : NOT_DETECTED, '',
    '## After deploy', '', indexnow, '',
    ...(unrouted.length
      ? ['## Not page surfaces', '', ...unrouted.map((r) => `${oneLine(r.dir)} — ${r.probe?.soft404 ? 'soft 404' : 'no route found'}`), '']
      : []),
  ].join('\n');
}

// The title suffix the layout adds to every page title: a Next.js root layout's title
// template (app/ or src/app/, or one [segment] or (group) folder below), else the home
// page title's last part when it names the site. null when neither says.
const LAYOUT_NAMES = ['layout.tsx', 'layout.jsx', 'layout.ts', 'layout.js'];
async function titleSuffix(repoDir, found, homeTitle, origin) {
  if (repoDir) {
    const base = path.join(repoDir, found?.stack.package_dir ?? '.');
    for (const appDir of ['app', 'src/app']) {
      const nested = (await readdir(path.join(base, appDir), { withFileTypes: true }).catch(() => []))
        .filter((e) => e.isDirectory() && /^[[(].*[\])]$/.test(e.name)).map((e) => e.name).sort();
      for (const dir of ['.', ...nested]) {
        for (const name of LAYOUT_NAMES) {
          const suffix = suffixFromLayout(await readFile(path.join(base, appDir, dir, name), 'utf8').catch(() => null));
          if (suffix !== null) return suffix || null;
        }
      }
    }
  }
  return suffixFromTitle(homeTitle, origin);
}

const withTitleSuffix = (markdown, suffix) => (suffix
  ? markdown.replace(/^(---\nstatus: [a-z]+\n)/, `$1title_suffix: ${JSON.stringify(oneLine(suffix))}\n`)
  : markdown);

// surface.md belongs to the user once its frontmatter says `status: confirmed`. A run
// that finds no surface also leaves alone any surface.md, and any surface.inferred.md,
// that does not say `status: none` (an earlier draft that found one, or a file the user
// wrote): a run from the wrong checkout must not replace it with «No content folder».
// null: nothing to write.
async function surfaceTarget(ws, { found }) {
  const statusOf = async (name) => {
    const text = await readFile(path.join(ws, name), 'utf8').catch(() => null);
    return text === null ? null : parseFrontmatter(text)?.status ?? 'unknown';
  };
  const status = await statusOf('surface.md');
  const keep = status !== null && (status === 'confirmed' || (!found && status !== 'none'));
  if (!keep) return path.join(ws, 'surface.md');
  if (!found) {
    const inferred = await statusOf('surface.inferred.md');
    if (inferred !== null && inferred !== 'none') return null;
  }
  return path.join(ws, 'surface.inferred.md');
}

// The lines under `## Routes` in a surface.md, or [] when it has none.
function surfaceMdRoutes(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === '## Routes');
  if (start < 0) return [];
  const routes = [];
  for (const l of lines.slice(start + 1)) {
    if (l.startsWith('#')) break;
    if (l.trim().startsWith('/')) routes.push(l.trim()); // a placeholder such as NOT_DETECTED is no route
  }
  return routes;
}

// Seeds origin and repo once. A repo that is not the product's own checkout (a
// page worktree under <ws>/worktrees, a linked git worktree) is never recorded:
// it is left out and the reason is returned, so the CLI can warn.
async function seedConfig(ws, { origin, repo, notOwnCheckout }) {
  const config = (await readJson(ws, 'config.json', {})) ?? {};
  const seed = { ...config, origin: config.origin ?? origin };
  let skipped;
  if (config.repo != null) seed.repo = config.repo;
  else if (repo === null) skipped = null;
  else if (notOwnCheckout) skipped = notOwnCheckout;
  else seed.repo = repo;
  await writeJson(ws, 'config.json', seed);
  return skipped;
}

// Detect owns every `existing` row: this run's rows replace the earlier ones.
// Rows from other sources (publish's `machine` rows) are kept and win their url.
async function replaceExistingPages(ws, rows) {
  const current = await readJson(ws, 'pages.json', { pages: [] });
  const kept = current.pages.filter((p) => p.source !== 'existing');
  const keptUrls = new Set(kept.map((p) => p.url));
  const fresh = new Map();
  for (const row of rows) if (!keptUrls.has(row.url)) fresh.set(row.url, row);
  const pages = [...kept, ...fresh.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  await writeJson(ws, 'pages.json', { pages });
}

// ─── The checkout ───

// One deadline for all of a run's git calls: each gets the time that is left.
const GIT_BUDGET_MS = 10_000;
const GH_TIMEOUT_MS = 15_000;

function execGit(repo) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  return (args, { timeout }) => new Promise((resolve) => {
    execFile('git', ['-C', repo, ...args], { env, timeout }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

// A git runner for one repo: `seams.git(args, { timeout })` stands in for git in tests.
function gitRunner(repo, seams) {
  const exec = seams.git ?? execGit(repo);
  const deadline = Date.now() + (seams.gitBudgetMs ?? GIT_BUDGET_MS);
  return async (args) => {
    const timeout = deadline - Date.now();
    return timeout > 0 ? exec(args, { timeout }) : null;
  };
}

// How many commits the checkout's HEAD lacks from origin/<default branch>, as
// the last fetch left that ref: { ref, behind }. The default branch is
// config.default_branch, else what origin/HEAD names, else main. null when the
// repo is not a git checkout, git is missing, or the remote ref does not exist.
async function defaultBranch(git, config) {
  if ((await git(['rev-parse', '--is-inside-work-tree'])) !== 'true') return null;
  let branch = typeof config.default_branch === 'string' ? config.default_branch : null;
  if (!branch) {
    const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    branch = head?.startsWith('origin/') ? head.slice('origin/'.length) : 'main';
  }
  if (!/^[\w./-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) return null;
  return branch;
}

async function checkoutBehind(git, config) {
  const branch = await defaultBranch(git, config);
  if (!branch) return null;
  const ref = `refs/remotes/origin/${branch}`;
  if ((await git(['rev-parse', '--verify', '--quiet', ref])) === null) return null;
  const count = await git(['rev-list', '--count', `HEAD..${ref}`]);
  return count === null || !/^\d+$/.test(count) ? null : { ref: `origin/${branch}`, behind: Number(count) };
}

// Where pr.mjs would open PRs: { repo: 'owner/name' } from config.github_repo
// (`from: 'config'`) or a github.com origin, else { repo: null, origin } with the
// origin URL (null when there is none), its user name and password removed.
// null when the repo is not a git checkout.
async function githubTarget(git, config) {
  if ((await git(['rev-parse', '--is-inside-work-tree'])) !== 'true') return null;
  if (typeof config.github_repo === 'string' && config.github_repo) return { repo: config.github_repo, from: 'config' };
  const url = await git(['remote', 'get-url', 'origin']);
  const repo = url ? githubRepoFromUrl(url) : null;
  if (repo) return { repo };
  return { repo: null, origin: url ? url.replace(/\/\/[^/?#]*@/, '//') : null };
}

function execGh(args) {
  return new Promise((resolve) => {
    execFile('gh', args, { timeout: GH_TIMEOUT_MS }, (err, stdout) => resolve(err ? null : stdout));
  });
}

const parsed = (text) => {
  try { return text == null ? null : JSON.parse(text); } catch { return null; }
};

// How many approving reviews the default branch requires before a merge:
// { count, source, branch } from its rulesets, else its classic branch protection;
// null when none is required or gh cannot read either. Both calls only read.
// The agent merges with the owner's own gh login, and GitHub never counts the
// PR author's approval, so such a branch blocks every agent merge.
async function reviewRequired(gh, repo, branch) {
  const rules = parsed(await gh(['api', `repos/${repo}/rules/branches/${branch}`]));
  const fromRules = Array.isArray(rules)
    ? Math.max(0, ...rules.filter((r) => r?.type === 'pull_request').map((r) => Number(r.parameters?.required_approving_review_count) || 0))
    : 0;
  if (fromRules > 0) return { count: fromRules, source: 'ruleset', branch };
  const protection = parsed(await gh(['api', `repos/${repo}/branches/${branch}/protection`]));
  const fromProtection = Number(protection?.required_pull_request_reviews?.required_approving_review_count) || 0;
  return fromProtection > 0 ? { count: fromProtection, source: 'branch protection', branch } : null;
}

// Why the repo path is not the product's own checkout, or null: a folder under
// the workspace's worktrees/, or a linked git worktree (its git dir differs
// from the common one).
async function notOwnCheckout(git, repo, ws) {
  const real = async (p) => realpath(p).catch(() => path.resolve(p));
  const fromWorktrees = path.relative(await real(path.join(ws, 'worktrees')), await real(repo));
  if (fromWorktrees === '' || (!fromWorktrees.startsWith('..') && !path.isAbsolute(fromWorktrees))) {
    return `under ${path.join(ws, 'worktrees')}, a page worktree`;
  }
  const dirs = await git(['rev-parse', '--git-dir', '--git-common-dir']);
  const [gitDir, commonDir] = (dirs ?? '').split('\n');
  if (gitDir && commonDir && (await real(path.resolve(repo, gitDir))) !== (await real(path.resolve(repo, commonDir)))) {
    return 'a linked git worktree';
  }
  return null;
}

// ─── The run ───

// noRepo: a site with no repo (a hosted store or a site builder). Nothing local is
// read and no git runs: no surface, no stack, no scaffold, and config.json gets no repo.
export async function runDetect({ site, repo, noRepo = false, home, env = {}, now, seams = {}, skillDir = SKILL_DIR }) {
  const repoDir = noRepo ? null : path.resolve(repo);
  if (!noRepo) {
    await assertRepo(repoDir);
    await checkoutRoot(await realPath(repoDir), skillDir);
  }
  const origin = siteOrigin(site);
  const ws = await resolveWorkspace({ site: origin, env, home });
  const random = seams.random ?? randomBytes;
  const scope = { production_origin: origin, allowed_path_prefixes: ['/'] };
  const policy = { ...scope, max_body_bytes: MAX_BODY_BYTES };
  const sitemapPolicy = { ...scope, max_body_bytes: SITEMAP_MAX_BODY_BYTES, timeout_ms: SITEMAP_TIMEOUT_MS };
  const net = politeFetcher(seams);
  const fetchUrl = (url) => net.fetch(url, policy);
  const fetchSitemapUrl = (url) => net.fetch(url, sitemapPolicy);
  // A site that limits requests mid-read gives a partial picture: write nothing, run again later.
  const stopIfLimited = () => {
    if (net.limited) {
      throw detectError('DETECT_RATE_LIMITED',
        `seo-machine: ${origin} limited requests for a while (429), so detect wrote nothing; run it again on the next run`);
    }
  };

  const git = noRepo ? null : gitRunner(repoDir, seams);
  const configBefore = (await readJson(ws, 'config.json', {})) ?? {};
  const checkout = noRepo ? null : await checkoutBehind(git, configBefore);
  const github = noRepo ? null : await githubTarget(git, configBefore);
  const foreign = noRepo ? null : await notOwnCheckout(git, repoDir, ws);
  // Only when the agent merges: merge_by missing, null or "agent" (references/first-session.md).
  const gh = seams.gh ?? (seams.transport ? null : execGh);
  const agentMerges = configBefore.merge_by == null || configBefore.merge_by === 'agent';
  const reviewBranch = gh && agentMerges && github?.repo ? await defaultBranch(git, configBefore) : null;
  const review = reviewBranch ? await reviewRequired(gh, github.repo, reviewBranch) : null;
  const { robots, sitemaps, urls } = await collectSitemaps({ origin, policy, net, fetchUrl: fetchSitemapUrl });
  const homePage = await homeLocale(origin, fetchUrl);
  stopIfLimited();
  const sitemapsRefused = sitemaps.every((s) => s.status === 'refused' || s.status === 'skipped_limit');
  if (robots.outcome === 'refused' && sitemapsRefused && homePage.refused) {
    throw detectError(
      'DETECT_UNREACHABLE',
      `seo-machine: ${origin} is unreachable: robots.txt, the sitemaps and the home page were all refused (${robots.code} ${robots.path})`,
    );
  }
  const defaultLocale = homePage.primary;
  const classified = classifyUrls(urls, { origin });

  const scan = noRepo ? { files: [], skipped: [], truncated: false } : await scanMarkdown(repoDir);
  const surfaces = inferSurfaces(scan.files);
  const resolved = [];
  for (const surface of surfaces) {
    resolved.push(await resolveSurface({ surface, urls, origin, defaults: homePage.defaults, fetchUrl, random }));
  }
  settleRoutes(resolved);
  const records = resolved.map((r) => r.record);
  const surfaceRows = resolved.flatMap((r) => r.rows);
  // The stack comes from the first routed surface, or the first surface when none is routed.
  // With no surface at all, the repo root's package.
  const stackSurface = records.find((r) => r.routes.length) ?? records[0];
  const found = noRepo ? null : await detectStack(repoDir, stackSurface ? stackSurface.dir : '');
  const stack = found?.stack ?? null;
  let noSurface = null;
  if (!records.length && !noRepo) {
    const served = await servedDirs(repoDir, homePage.title, found);
    noSurface = { served, scaffold: await suggestScaffold(repoDir, found, served), skipped: scan.skipped };
  }
  const middleware = noRepo ? [] : await blogMiddleware(repoDir, found);
  const summaries = records.map((r) => ({
    dir: r.dir, count: r.count, matched: r.matched, inSitemap: r.matched > 0, routes: r.routes, soft404: r.probe?.soft404 === true,
  }));

  const surfaceUrls = new Set(surfaceRows.map((r) => r.url));
  const pageRows = classified.pages
    .filter((p) => !surfaceUrls.has(p.url))
    .map((p) => ({ url: p.url, locale: p.locale, section: p.section, source: 'existing', surface: false }));
  const counts = { urls: urls.length, pages: classified.pages.length, collections: classified.collections.length };
  const unread = sitemaps.filter((s) => UNREAD_SITEMAP.test(s.status)).length;

  stopIfLimited();
  await replaceExistingPages(ws, [...pageRows, ...surfaceRows]);
  await writeJson(ws, 'inventory.json', {
    origin, defaultLocale, sitemaps, counts, collections: classified.collections, surfaces: records, stack,
    scan_truncated: scan.truncated,
    ...(noRepo ? { no_repo: true } : {}),
    ...(noSurface ? { served_dirs: noSurface.served, suggested_scaffold: noSurface.scaffold } : {}),
    ...(noSurface?.skipped.length ? { skipped_markdown: noSurface.skipped } : {}),
  });
  const target = await surfaceTarget(ws, { found: records.length > 0 });
  // A surface.md detect leaves alone may hold routes written by hand.
  let literal = [];
  if (target !== path.join(ws, 'surface.md')) {
    literal = literalRoutes(surfaceMdRoutes(await readFile(path.join(ws, 'surface.md'), 'utf8').catch(() => '')));
  }
  const suffix = await titleSuffix(repoDir, found, homePage.title, origin);
  if (target) {
    await writeFile(target, withTitleSuffix(records.length
      ? surfaceMarkdown(records, found)
      : noRepo ? hostedMarkdown() : noSurfaceMarkdown(found, noSurface.served, noSurface.scaffold), suffix));
  }
  const repoNotRecorded = await seedConfig(ws, { origin, repo: repoDir, notOwnCheckout: foreign });

  await appendLog(ws, {
    stage: 'detect',
    message: `urls ${counts.urls} · pages ${counts.pages} · collections ${counts.collections} · ${noRepo ? 'no repo' : surfaceNote(summaries[0])}` +
      (unread > 0 ? ` · sitemaps unread ${unread}` : '') +
      (checkout?.behind ? ` · behind ${checkout.ref} ${checkout.behind}` : ''),
    now,
  });

  return {
    origin, defaultLocale, counts, surfaces: summaries, workspace: ws, repo: repoDir, checkout, github, review_required: review,
    ...(repoNotRecorded ? { repo_not_recorded: repoNotRecorded } : {}),
    ...(noRepo ? { no_repo: true, ...(configBefore.repo != null ? { repo_kept: configBefore.repo } : {}) } : {}),
    ...(noSurface ? { suggested_scaffold: noSurface.scaffold } : {}),
    ...(noSurface?.skipped.length ? { skipped_markdown: noSurface.skipped } : {}),
    ...(literal.length ? { surface_routes_literal: literal } : {}),
    ...(middleware.length ? { middleware } : {}),
    ...(suffix ? { title_suffix: suffix } : {}),
  };
}

// One argument for a POSIX shell: single quotes, each ' written as '\''.
const shellQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

function scaffoldNote(scaffold) {
  const where = scaffold.public_dir ?? scaffold.package_dir;
  return `scaffold ${scaffold.name}${where ? ` (${oneLine(where)})` : ''}${scaffold.why ? ` — ${oneLine(scaffold.why)}` : ''}`;
}

// What the CLI prints: the workspace, the counts, the top surface, the scaffold and
// the skipped Markdown folders when there is no surface, and warn lines when the
// checkout is behind its remote, when origin is not on GitHub, when the repo was
// not recorded and when a Next middleware may run on the blog.
export function summaryLines(result) {
  const lines = [
    result.workspace,
    `urls ${result.counts.urls} · pages ${result.counts.pages} · collections ${result.counts.collections}`,
    result.no_repo
      ? 'no repo — a site on a hosted platform: no surface and no scaffold; the basic path writes a checklist (references/basic.md)'
      : surfaceNote(result.surfaces[0]),
  ];
  if (result.suggested_scaffold) lines.push(scaffoldNote(result.suggested_scaffold));
  if (result.title_suffix) {
    lines.push(`note title — every page title ends with «${oneLine(result.title_suffix)}» (title_suffix in surface.md): `
      + 'a brief counts its title with it, and validate-page counts title and suffix against 30–60.');
  }
  if (result.skipped_markdown) {
    lines.push(`note markdown — ${result.skipped_markdown.map((s) => `${s.dir === '.' ? 'the repo root' : oneLine(s.dir)} ${s.count}`).join(', ')}: `
      + 'Markdown without a title in frontmatter, so detect did not read it as a surface. '
      + 'If the site serves these files as pages, ask the user how they are built.');
  }
  if (result.checkout?.behind) {
    const n = result.checkout.behind;
    lines.push(`warn checkout — ${n} ${n === 1 ? 'commit' : 'commits'} behind ${result.checkout.ref}, so detect read stale files. `
      + `Run git -C ${shellQuote(oneLine(result.repo))} fetch origin, ask the user to update their checkout, then run detect from it again.`);
  }
  if (result.github && !result.github.repo) {
    const where = result.github.origin ? `origin is ${oneLine(result.github.origin)}` : 'there is no origin remote';
    lines.push(`warn github — ${where}, not a github.com remote, so pr.mjs cannot open a PR. `
      + 'Ask the user now for the GitHub repo PRs go to, as owner/name, and record it as github_repo in config.json.');
  }
  if (result.review_required) {
    const { count, source, branch } = result.review_required;
    lines.push(`warn review — GitHub requires ${count} approving ${count === 1 ? 'review' : 'reviews'} on ${oneLine(branch)} (${source}), `
      + "and it never counts an approval from the PR's author, so the agent cannot merge there with the owner's gh login. "
      + 'Tell the owner now, in plain words: either they let the merge through without that review, or they merge each PR themselves, '
      + 'and then record "merge_by": "owner" in config.json.');
  }
  if (result.surface_routes_literal) {
    lines.push(`warn routes — surface.md lists ${result.surface_routes_literal.map(oneLine).join(', ')} as its routes: one page, not a pattern, so validate-page stops every new page with VALIDATE_ROUTE_LITERAL. `
      + 'Write the routes with <slug> (/blog/<slug>/ for static-html, /blog/<slug> for nextjs-app) in surface.md and inventory.json, '
      + 'as «The workspace after the scaffold» in references/surfaces/static-html.md or references/surfaces/nextjs-app.md says.');
  }
  if (result.repo_kept) {
    lines.push(`warn repo — config.json still names ${oneLine(result.repo_kept)} as the repo. `
      + 'If the site has no repo, remove repo from config.json; otherwise run detect with --repo.');
  }
  if (result.repo_not_recorded) {
    lines.push(`warn repo — ${oneLine(result.repo)} is ${result.repo_not_recorded}, so config.json got no repo. `
      + "Run detect from the product's own checkout, the folder the user works in.");
  }
  const check = 'Read what it does on /blog/…: if it redirects or rewrites those paths (i18n middlewares add a locale prefix), '
    + 'the new pages break, so ask the user to exclude blog from the matcher in their own PR before the scaffold PR is reviewed.';
  for (const m of result.middleware ?? []) {
    const file = oneLine(m.file);
    if (m.status === 'catches') {
      lines.push(`warn middleware — ${file}: matcher ${m.matcher.map((s) => `'${oneLine(s)}'`).join(', ')} catches ${m.path}, so it runs on the new pages and can redirect or rewrite them. ${check}`);
    } else if (m.status === 'every') {
      lines.push(`warn middleware — ${file} has no matcher, so it runs on every route, the new /blog/… pages included. ${check}`);
    } else {
      lines.push(`note middleware — ${file}: detect could not read its matcher (${oneLine(m.reason)}), so check by hand whether it catches /blog/…. ${check}`);
    }
  }
  return lines;
}

async function main() {
  const { args: { site, repo, noRepo }, unknown } = parseFlags(process.argv.slice(2), {
    values: { '--site': 'site', '--repo': 'repo' }, booleans: { '--no-repo': 'noRepo' }, rawSite: true,
  });
  if (unknown !== undefined || !site || (repo !== undefined && noRepo)) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const result = await runDetect({
      site, repo: noRepo ? undefined : repo ?? await repoFromCwd(process.cwd()), noRepo: noRepo === true,
      home: os.homedir(), env: process.env, now: new Date(),
    });
    process.stdout.write(summaryLines(result).join('\n') + '\n');
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
