#!/usr/bin/env node
// Validate-page run: checks a drafted page against the contract its surface
// already follows. The surface comes from inventory.json (the longest dir that
// prefixes --file); the contract is learned from the surface's existing files on
// disk: keys every file has are required, the stem relates to the slug as it does
// everywhere else, and id-like keys stay unique within a locale. It also catches
// the machine's own leftovers: [TK: …] markers and CTA links with the wrong ref,
// fails a Lane A page without a link config.json's next_step_links asks for (a
// Lane B page without a link to a guide of the site), and warns on outbound links that are not https or a site path. A
// new page in a workspace whose STRATEGY.md has formats, or any brief written from the research
// template, must show the page's research (brief_research). With
// config.json `conversions`, an App Store link carries pt and the page's campaign as ct, never ref. A scaffold's
// first page, written before inventory.json has a surface, is checked against
// the surface that scaffold adds.
// Read-only: it writes nothing and makes no network call.

import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { sameUrl, TITLE_BAR } from './lib/audit.mjs';
import { appStoreConfig, appStoreLink, freeCampaign, isAppStoreUrl, pageCampaign } from './lib/campaign.mjs';
import { fieldValue, literalRoutes, parseFrontmatter } from './lib/inventory.mjs';
import { titleCount } from './lib/title.mjs';
import { externalUrls, pastePath, PACK_STATES } from './lib/paste.mjs';
import { checkBriefResearch, isResearchBrief } from './lib/brief-research.mjs';
import { latestPainMap, unreliableNumbers } from './lib/pain-map.mjs';
import { formatsOf } from './lib/strategy.mjs';
import { resolveWorkspace, readJson, repoSubdir, siteHost } from './lib/workspace.mjs';
import { siteArg } from './lib/args.mjs';

const USAGE = 'usage: node scripts/validate-page.mjs --site <host> --file <path-in-repo> [--repo <dir>] [--update]';

function validateError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const lc = (value) => String(value).toLowerCase();
const nonEmpty = (value) => (typeof value === 'string' && value !== '' ? value : null);

// `<locale>/<slug>.md` → folder, `<slug>.<locale>.md` → name, `<slug>.md` → flat.
function parsePattern(pattern) {
  const ext = String(pattern).match(/\.(mdx?)$/i)?.[1].toLowerCase() ?? 'md';
  if (pattern.startsWith('<locale>/')) return { kind: 'folder', ext };
  if (pattern.startsWith('<slug>.<locale>.')) return { kind: 'name', ext };
  return { kind: 'flat', ext };
}

// Path relative to the surface dir → { stem, locale } when it fits the pattern, else null.
function fitPattern(rel, pattern) {
  const parts = rel.split('/');
  const name = parts[parts.length - 1];
  const extMatch = name.match(/\.([^.]+)$/);
  if (!extMatch || extMatch[1].toLowerCase() !== pattern.ext) return null;
  const base = name.slice(0, -extMatch[0].length);
  if (pattern.kind === 'folder') {
    if (parts.length !== 2 || !base || !parts[0]) return null;
    return { stem: base, locale: parts[0] };
  }
  if (parts.length !== 1) return null;
  if (pattern.kind === 'name') {
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return null;
    return { stem: base.slice(0, dot), locale: base.slice(dot + 1) };
  }
  if (!base) return null;
  return { stem: base, locale: null };
}

// Stem of a file that does not fit: the name without extension and locale part.
function fallbackStem(rel, pattern) {
  const base = rel.split('/').pop().replace(/\.[^.]+$/, '');
  const dot = base.lastIndexOf('.');
  return pattern.kind === 'name' && dot > 0 ? base.slice(0, dot) : base;
}

async function listMarkdown(root, rel = '') {
  let entries;
  try {
    entries = await readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listMarkdown(root, child)));
    else if (/\.mdx?$/i.test(entry.name)) out.push(child);
  }
  return out;
}

// Markdown `](target)` targets (angle brackets dropped, balanced parentheses kept, so
// `Foo_(bar)` stays whole), href="…" and href='…' values, and bare http(s) URLs, each
// with `&amp;` read as `&`. A bare URL stops at whitespace, a quote, an angle bracket
// or a bracket, and loses trailing sentence punctuation.
const HREF = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const BARE_URL = /https?:\/\/[^\s"'<>()[\]]+/g;
const unescapeAmp = (link) => link.replace(/&amp;/gi, '&');

function markdownTargets(text) {
  const found = [];
  const spans = [];
  for (let i = text.indexOf(']('); i !== -1; i = text.indexOf('](', i + 2)) {
    let j = i + 2;
    while (text[j] === ' ') j += 1;
    let end = j;
    if (text[j] === '<') {
      end = text.indexOf('>', j);
      if (end === -1 || text.slice(j, end).includes('\n')) continue;
      found.push(text.slice(j + 1, end));
      end += 1;
    } else {
      let depth = 0;
      for (; end < text.length && !/\s/.test(text[end]); end += 1) {
        if (text[end] === '(') depth += 1;
        else if (text[end] === ')' && depth-- === 0) break;
      }
      if (end === j) continue;
      found.push(text.slice(j, end));
    }
    spans.push([i, end]);
  }
  return { found, spans };
}

function extractLinks(text) {
  const { found, spans } = markdownTargets(text);
  let rest = text;
  for (const [from, to] of spans.reverse()) rest = `${rest.slice(0, from)}](${' '.repeat(Math.max(0, to - from - 2))}${rest.slice(to)}`;
  for (const m of rest.matchAll(HREF)) found.push(m[1] ?? m[2]);
  rest = rest.replace(HREF, 'href=""');
  for (const m of rest.matchAll(BARE_URL)) found.push(m[0].replace(/[.,;:!?]+$/, ''));
  return found.map(unescapeAmp);
}

// The frontmatter's CTA links: a top-level `cta_url` (`cta_href`, `cta_link`), or `url:` /
// `href:` under `cta:`, alone or in a list of `- text: … url: …` items. parseFrontmatter
// reads a nested key as `true`, so the block is read here.
function ctaLinks(text) {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!block) return [];
  const out = [];
  let inCta = false;
  for (const line of block[1].split(/\r?\n/)) {
    if (/^cta:\s*$/.test(line)) {
      inCta = true;
      continue;
    }
    if (!/^\s/.test(line)) inCta = false;
    const value = (inCta && /^\s+(?:-\s+)?(?:url|href):\s*(.+?)\s*$/.exec(line)) || /^cta[_-]?(?:url|href|link):\s*(.+?)\s*$/.exec(line);
    if (value) out.push(value[1].replace(/^(["'])(.*)\1$/, '$2'));
  }
  return out;
}

// The links a reader can follow: the prose's (no frontmatter, fenced or inline code,
// or HTML comment) and the frontmatter's CTA links, which the surface renders.
function pageLinks(text, hasFrontmatter) {
  const prose = proseOf(text, hasFrontmatter).replace(/<!--[\s\S]*?-->/g, '');
  return [...extractLinks(prose), ...ctaLinks(text).map(unescapeAmp)];
}

const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;

// The page text with frontmatter, fenced code blocks and inline code spans
// blanked out: code shown as code is not code that runs.
function proseOf(text, hasFrontmatter) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let start = 0;
  if (hasFrontmatter) start = lines.findIndex((line, i) => i > 0 && line.trim() === '---') + 1;
  const out = [];
  let fence = null;
  for (const line of lines.slice(start)) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
      continue;
    }
    if (m) {
      fence = m[1];
      continue;
    }
    out.push(line);
  }
  return out.join('\n').replace(/(`+)[\s\S]*?\1/g, '');
}

const RISKY_TAG = /<(script|iframe|object|embed|style)\b/gi;
const ON_ATTR = /<[a-z][^>]*?\s(on[a-z]+)\s*=/gi;

function rawHtmlFound(prose) {
  const found = new Set();
  for (const m of prose.matchAll(RISKY_TAG)) found.add(`<${m[1].toLowerCase()}`);
  for (const m of prose.matchAll(ON_ATTR)) found.add(`${m[1].toLowerCase()}=`);
  if (/javascript:/i.test(prose)) found.add('javascript:');
  return [...found];
}

function mdxCodeFound(prose) {
  const found = [];
  if (/^(import|export) /m.test(prose)) found.push('import/export line');
  if (/(^|[^\\])\{/.test(prose)) found.push('unescaped {');
  return found;
}

// Route placeholders filled by the file itself, not by a frontmatter field.
const FIXED_KEYS = new Set(['slug', 'locale']);
const SEGMENT = /^[a-z0-9][a-z0-9-]{0,79}$/;

const routeKeys = (route) => [...route.matchAll(/<([^<>]+)>/g)].map((m) => m[1]);

// The text a frontmatter value puts into a route: fieldValue's rule, except that
// `.` and `..` fill the placeholder so the segment check can name them.
function fillText(value) {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : null;
  return text === '.' || text === '..' ? text : fieldValue(value);
}

// The route's path for one file, field values URI-encoded; null when a field cannot be filled.
function fillRoute(route, { slug, locale, fm }) {
  let complete = true;
  const filled = route.replace(/<([^<>]+)>/g, (whole, key) => {
    if (key === 'slug') return slug;
    if (key === 'locale') return locale ?? '';
    const value = fillText(fm?.[key]);
    if (value === null) complete = false;
    return encodeURIComponent(value ?? '');
  });
  return complete ? filled : null;
}

// A page URL compared by origin plus its decoded, lower-cased path.
function pageKey(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  let pathname = parsed.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // An undecodable path is compared as it is.
  }
  return `${parsed.origin}${pathname.toLowerCase()}`;
}

function paramOf(link, key) {
  const q = link.indexOf('?');
  if (q === -1) return null;
  const params = new URLSearchParams(link.slice(q + 1).split('#')[0]);
  return params.has(key) ? params.get(key) : null;
}
const refOf = (link) => paramOf(link, 'ref');

// Links a page sends readers to, checked from the text alone: an absolute https
// URL, a site path (`/…`), an in-page anchor, mailto: or tel:. Link text that is
// itself a URL or a domain must name where the link goes.
const MD_INLINE = /\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const AUTOLINK = /<(https?:\/\/[^>\s]+)>/g;
// Link text is a URL when it has a scheme, www. or a path; bare `name.tld` text
// is a domain unless its last label is a file extension (Next.js, robots.txt).
const URL_TEXT = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i;
const FULL_URL_TEXT = /^(https?:\/\/|www\.)|\//i;
const FILE_EXTENSIONS = new Set(['js', 'ts', 'json', 'txt', 'md', 'mdx', 'xml', 'yml', 'yaml', 'css', 'html', 'py']);
const MAX_LINK_LINE = 5000;

const hostPath = (url) => ({ host: url.hostname.toLowerCase().replace(/^www\./, ''), path: url.pathname.replace(/\/+$/, '') });
// The labels of a host before its last one: example.com → [example].
const nameLabels = (host) => host.split('.').slice(0, -1);

function textMismatch(text, href, origin) {
  if (!URL_TEXT.test(text)) return false;
  const full = FULL_URL_TEXT.test(text);
  if (!full && FILE_EXTENSIONS.has(text.split('.').pop().toLowerCase())) return false;
  let shown;
  let target;
  try {
    shown = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    target = new URL(href, origin);
  } catch {
    return false;
  }
  const a = hostPath(shown);
  const b = hostPath(target);
  if (!full) {
    // A bare domain warns only against an absolute link to a host that shares no name with it.
    if (!/^https:\/\//i.test(href)) return false;
    const names = new Set(nameLabels(b.host));
    return !nameLabels(a.host).some((label) => names.has(label));
  }
  if (a.host !== b.host) return true;
  return a.path !== '' && a.path !== b.path;
}

// The text without its closed HTML comments, in one pass.
function withoutComments(text) {
  let out = '';
  let at = 0;
  for (;;) {
    const open = text.indexOf('<!--', at);
    if (open === -1) return out + text.slice(at);
    const close = text.indexOf('-->', open + 4);
    if (close === -1) return out + text.slice(at);
    out += text.slice(at, open);
    at = close + 3;
  }
}

// HTML comments are not shown, so their links are not checked. A line past
// MAX_LINK_LINE is skipped: the link pattern is quadratic on a long line of
// brackets. raw_html still reads the comments: a browser may end one early.
function outboundProblems(prose, origin) {
  const problems = [];
  prose = withoutComments(prose).split('\n').filter((line) => line.length <= MAX_LINK_LINE).join('\n');
  for (const m of prose.matchAll(MD_INLINE)) {
    const text = m[1].trim();
    const href = m[2];
    if (/^http:\/\//i.test(href)) problems.push(`http:// link: ${href}`);
    else if (!/^https:\/\//i.test(href) && !/^\/(?!\/)/.test(href) && !/^(#|mailto:|tel:)/i.test(href)) {
      problems.push(`not absolute https or a site path: ${href}`);
    } else if (textMismatch(text, href, origin)) {
      problems.push(`text shows ${text}, link goes to ${href}`);
    }
  }
  for (const m of prose.replace(MD_INLINE, '').matchAll(AUTOLINK)) {
    if (/^http:\/\//i.test(m[1])) problems.push(`http:// link: ${m[1]}`);
  }
  return problems;
}

// The surface a scaffold will add, for its first page before inventory.json has
// one: static-html puts `content/blog/<slug>.md` at the repo root, nextjs-app
// puts `content/blog/<slug>.mdx` in the Next app (scaffold_package_dir in a monorepo).
function scaffoldSurface(config, rel) {
  if (config.scaffold === 'static-html') {
    if (!/^content\/blog\/[^/]+\.md$/.test(rel)) return null;
    return { dir: 'content/blog', pattern: '<slug>.md', count: 0, locales: [], keys: [], routes: ['/blog/<slug>/'], scaffold: 'static-html' };
  }
  if (config.scaffold === 'nextjs-app') {
    const pkg = config.scaffold_package_dir == null ? '.' : repoSubdir(config.scaffold_package_dir);
    if (pkg === null) return null;
    const dir = `${pkg === '.' ? '' : `${pkg}/`}content/blog`;
    if (!rel.startsWith(`${dir}/`) || !/^[^/]+\.mdx$/.test(rel.slice(dir.length + 1))) return null;
    return { dir, pattern: '<slug>.mdx', count: 0, locales: [], keys: [], routes: ['/blog/<slug>'], scaffold: 'nextjs-app' };
  }
  return null;
}

const NO_SURFACE_HELP = 'A site with no content surface gets its first page with a scaffold: write the page where the scaffold puts it '
  + '(content/blog/<slug>.md for static-html, content/blog/<slug>.mdx in the Next app for nextjs-app) once config.json names the scaffold, '
  + 'or record the surface as «The workspace after the scaffold» says in references/surfaces/static-html.md or references/surfaces/nextjs-app.md.';

// Where a hand-written surface's routes are set right: the recipe of the scaffold
// config.json points to, else both.
function routeHelp(config) {
  const next = 'references/surfaces/nextjs-app.md (/blog/<slug>)';
  const stat = 'references/surfaces/static-html.md (/blog/<slug>/)';
  const which = config.scaffold === 'nextjs-app' || (config.scaffold !== 'static-html' && config.scaffold_package_dir != null) ? next
    : config.scaffold === 'static-html' || config.scaffold_public_dir != null ? stat
      : `${stat} or ${next}`;
  return `Write the routes with <slug> in inventory.json and surface.md, as «The workspace after the scaffold» in ${which} says; an unattended run cannot edit inventory.json, so it stops the write stage until the user fixes it.`;
}

// config.json `next_step_links`: the links profile.md's next step asks for on every
// page, each an https URL; `<page-id>` stands for the page's id, as in
// `?ref=seo-<page-id>`. Missing, there is nothing to check; any other shape stops.
function nextStepLinks(config) {
  if (!('next_step_links' in config)) return null;
  const value = config.next_step_links;
  const ok = Array.isArray(value) && value.every((link) => {
    if (typeof link !== 'string') return false;
    try {
      return new URL(link.replaceAll('<page-id>', 'page-id')).protocol === 'https:';
    } catch {
      return false;
    }
  });
  if (!ok) {
    throw validateError('VALIDATE_BAD_CONFIG', `seo-machine: config.json: next_step_links ${JSON.stringify(value)} is not a list of https URLs; `
      + 'write each link profile.md\'s next step names, with <page-id> where it asks for ?ref=seo-<page-id>, as references/first-session.md says');
  }
  return value;
}

// config.json `next_step_links_lanes`: the lanes the product links apply to, `["A"]`
// unless set. A Lane B page earns trust with no product path (references/strategy.md),
// so it links to a guide of the site instead.
function nextStepLanes(config) {
  if (!('next_step_links_lanes' in config)) return ['A'];
  const value = config.next_step_links_lanes;
  // Lane A always links to the product: ["B"] alone would drop it there.
  const ok = Array.isArray(value) && value.includes('A') && value.every((lane) => lane === 'A' || lane === 'B') && new Set(value).size === value.length;
  if (!ok) {
    throw validateError('VALIDATE_BAD_CONFIG', `seo-machine: config.json: next_step_links_lanes ${JSON.stringify(value)} is not ["A"] or ["A","B"]; `
      + 'leave it out to ask for the product links on Lane A pages only');
  }
  return value;
}

// The page's lane: the brief's «Линия:» / «Lane:» field, else the plan.md line that names
// the page id. The letter may be typed in Cyrillic (А, В). Null when neither says, and the
// page is then checked as Lane A.
const LANE_LETTER = { A: 'A', B: 'B', 'А': 'A', 'В': 'B' };
async function pageLane(ws, pageId) {
  const BRIEF = /\*\*(?:Линия|Lane):\*\*\s*([ABАВ])(?![\p{L}\p{N}_])/iu;
  const PLAN = /(?<![\p{L}\p{N}_])(?:линия|lane)\s+([ABАВ])(?![\p{L}\p{N}_])/iu;
  const letter = (m) => (m ? LANE_LETTER[m[1].toUpperCase()] : null);
  const brief = await readFile(path.join(ws, 'briefs', `${pageId}.md`), 'utf8').catch(() => '');
  const fromBrief = letter(BRIEF.exec(brief));
  if (fromBrief) return fromBrief;
  const plan = await readFile(path.join(ws, 'plan.md'), 'utf8').catch(() => '');
  const id = pageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(^|[\\s·])${id}($|[\\s·])`);
  const line = plan.split('\n').find((l) => named.test(l) && PLAN.test(l));
  return line ? letter(PLAN.exec(line)) : null;
}

// A page link is the wanted one when its origin and path are the same (host case,
// a default port and the root's slash do not count) and it carries every query
// parameter the wanted link has, with the same value.
function sameLink(link, want) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.origin !== want.origin || url.pathname !== want.pathname) return false;
  return [...want.searchParams].every(([key, value]) => url.searchParams.getAll(key).includes(value));
}

// Under conversions, the problem with a page's App Store link for one listed store link:
// null when the page carries it as appStoreLink writes it: exactly one ct (the campaign),
// exactly one pt (the provider token, when there is one) and no ref; { missing } when no
// link goes to that store path; else { problem } naming what is off and the link to write.
function storeLinkProblem(links, listed, providerToken, campaign) {
  const want = new URL(appStoreLink(listed, { campaign, providerToken }));
  const onPath = links.filter((link) => {
    try {
      const url = new URL(link);
      return url.origin === want.origin && url.pathname === want.pathname;
    } catch {
      return false;
    }
  });
  const exact = (link, key, value) => {
    const all = new URL(link).searchParams.getAll(key);
    return all.length === 1 && all[0] === value;
  };
  const right = (link) => sameLink(link, want) && refOf(link) === null && exact(link, 'ct', campaign) && (!providerToken || exact(link, 'pt', providerToken));
  if (onPath.some(right)) return null;
  if (!onPath.length) return { missing: want.href };
  const link = onPath[0];
  const params = new URL(link).searchParams;
  const cts = params.getAll('ct');
  const pts = params.getAll('pt');
  const why = [];
  if (params.has('ref')) why.push(cts.length ? 'carries ref=, which the App Store drops' : `carries ref= instead of ct=${campaign}`);
  else if (!cts.length) why.push(`has no ct=; write ct=${campaign}`);
  if (cts.length > 1) why.push(`has ct= ${cts.length} times (${cts.join(', ')}); keep only ct=${campaign}`);
  else if (cts.length === 1 && cts[0] !== campaign) why.push(`has ct=${cts[0]}, not the page's campaign ${campaign}`);
  if (providerToken && !pts.length) why.push(`has no pt=; write pt=${providerToken}`);
  else if (providerToken && pts.length > 1) why.push(`has pt= ${pts.length} times (${pts.join(', ')}); keep only pt=${providerToken}`);
  else if (providerToken && pts[0] !== providerToken) why.push(`has pt=${pts[0]}, not conversions.provider_token ${providerToken}`);
  if (!why.length) why.push('lacks a parameter the listed link has');
  return { problem: `the App Store link ${link} ${why.join(', ')}; write ${want.href}` };
}

const PT_HELP = 'App Store Connect → the app → Analytics → Acquisition → Campaigns → «Generate campaign link», the number after pt=';

async function fileExists(file) {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

export async function runValidatePage({ site, home, env = {}, file, repo, update = false }) {
  const host = siteHost(site);
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw validateError('VALIDATE_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  const required = nextStepLinks(config);
  const requiredLanes = required ? nextStepLanes(config) : null;
  const store = appStoreConfig(config, 'VALIDATE_BAD_CONFIG');
  const inventory = await readJson(ws, 'inventory.json', null);
  // A site with no repo by design (detect --no-repo): the draft lives in the workspace's drafts/
  // and goes out as a paste pack; its URL is paste_path plus the page id.
  const hosted = !repo && !config.repo && inventory?.no_repo === true;
  const repoDir = hosted ? ws : repo ?? config.repo;
  if (!repoDir) throw validateError('VALIDATE_NO_REPO', `seo-machine: no repo for ${host}; pass --repo or set config.repo`);
  const surfaces = hosted
    ? [{ dir: 'drafts', pattern: '<slug>.md', locales: [], keys: [], routes: [`${pastePath(config)}<slug>`] }]
    : Array.isArray(inventory?.surfaces) ? inventory.surfaces : [];
  const rel = String(file).replace(/^\.\//, '');
  // The scaffold's first page: no recorded surface covers it yet.
  const scaffolded = hosted || surfaces.some((s) => rel.startsWith(`${s.dir}/`)) ? null : scaffoldSurface(config, rel);
  if (!surfaces.length && !scaffolded) {
    const badPackageDir = config.scaffold === 'nextjs-app' && config.scaffold_package_dir != null && repoSubdir(config.scaffold_package_dir) === null
      ? ` config.json: scaffold_package_dir ${JSON.stringify(config.scaffold_package_dir)} is not a folder inside the repo, so no page sits where the scaffold puts pages; ask the user for the Next app's folder relative to the repo root.`
      : '';
    throw validateError('VALIDATE_NO_SURFACE', `seo-machine: no surfaces in ${path.join(ws, 'inventory.json')}.${badPackageDir} ${NO_SURFACE_HELP}`);
  }
  const origin = inventory?.origin ?? config.origin;
  const abs = path.resolve(repoDir, rel);
  const fromRepo = path.relative(path.resolve(repoDir), abs);
  const inside = fromRepo !== '' && fromRepo !== '..' && !fromRepo.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRepo);
  if (!inside || !(await fileExists(abs))) {
    throw validateError('VALIDATE_NO_FILE', `seo-machine: ${rel} not found under ${repoDir}`);
  }

  const checks = [];
  const add = (check, status, reason = '') => checks.push({ check, status, reason });
  // The page's App Store campaign (ct), set once the page id is known; null without conversions.
  let campaign = null;
  const result = (url = null, pageId = null) => ({
    checks,
    fails: checks.filter((c) => c.status === 'fail').length,
    warns: checks.filter((c) => c.status === 'warn').length,
    url,
    pageId,
    campaign,
  });

  // Identity: surface, file name, locale, page-id.
  const surface = scaffolded ?? surfaces
    .filter((s) => rel.startsWith(`${s.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (!surface) {
    add('surface_folder', 'fail', `${rel} is in no surface folder`);
    return result();
  }
  const literal = scaffolded ? [] : literalRoutes(surface.routes);
  if (literal.length) {
    throw validateError('VALIDATE_ROUTE_LITERAL', `seo-machine: the surface ${surface.dir} in ${path.join(ws, 'inventory.json')} has the routes ${literal.join(', ')}, `
      + `which name one page, not a pattern, so every new page would get that URL. ${routeHelp(config)}`);
  }
  add('surface_folder', 'ok');
  if (hosted) add('hosted', 'skip', 'no repo: the surface and build checks do not apply; the page goes out as a paste pack (paste.mjs)');
  if (scaffolded) {
    add('scaffold_surface', 'warn', `no surface in inventory.json yet: checked as the first page of the ${scaffolded.scaffold} scaffold (${scaffolded.dir}/${scaffolded.pattern}, route ${scaffolded.routes[0]}); the surface arrives with the scaffold PR, so record it then as «The workspace after the scaffold» in references/surfaces/${scaffolded.scaffold}.md says`);
  }

  const pattern = parsePattern(surface.pattern);
  const inDir = rel.slice(surface.dir.length + 1);
  const fit = fitPattern(inDir, pattern);
  if (fit) add('file_name', 'ok');
  else add('file_name', 'fail', `${inDir} does not follow ${surface.pattern}`);
  const fileLocale = fit ? fit.locale : null;
  const stem = fit ? fit.stem : fallbackStem(inDir, pattern);
  if (fileLocale !== null) {
    const known = (surface.locales ?? []).map(lc).includes(lc(fileLocale));
    add('locale_known', known ? 'ok' : 'warn', known ? '' : `new locale ${fileLocale}`);
  }

  const text = await readFile(abs, 'utf8');
  const fm = parseFrontmatter(text);
  const fmSlug = fm ? nonEmpty(fm.slug) : null;
  const pageId = fmSlug ?? stem;
  // Existing pages keep their names; a new one becomes a URL segment and a ref.
  if (update || PAGE_ID.test(pageId)) add('page_id', 'ok');
  else add('page_id', 'fail', `page id ${pageId} must match ${PAGE_ID.source}`);

  // Existing files that fit the pattern, the draft excluded.
  const root = path.join(repoDir, surface.dir);
  const examples = [];
  for (const entry of await listMarkdown(root)) {
    if (`${surface.dir}/${entry}` === rel) continue;
    const exampleFit = fitPattern(entry, pattern);
    if (!exampleFit) continue;
    const exampleFm = parseFrontmatter(await readFile(path.join(root, entry), 'utf8'));
    examples.push({ ...exampleFit, fm: exampleFm ?? {} });
  }
  const sameLocale = (example) => lc(example.locale ?? '') === lc(fileLocale ?? '');

  // The route: among those that fit the draft's locale (with or without
  // <locale>), the one with the most `<…>` placeholders the draft can all fill,
  // ties by plain string order. A key the draft lacks (or holds as a nested,
  // empty, `/`-carrying or too-long value) cannot be filled.
  const useLocaleRoute = fileLocale !== null && lc(fileLocale) !== lc(inventory?.defaultLocale ?? '');
  const fitting = (surface.routes ?? [])
    .filter((r) => typeof r === 'string' && r.startsWith('/') && r.includes('<locale>') === useLocaleRoute)
    .sort((a, b) => routeKeys(b).length - routeKeys(a).length || (a < b ? -1 : a > b ? 1 : 0));
  const unfillable = (route, values) => routeKeys(route).find((key) => !FIXED_KEYS.has(key) && fillText(values?.[key]) === null);
  const route = fitting.find((r) => unfillable(r, fm) === undefined);
  // A new page's field values must already be URL segments; an update keeps them,
  // encoded, except `.` and `..`, which a URL resolves to another path.
  const notSegment = (text) => (update ? text === '.' || text === '..' : !SEGMENT.test(text));
  const badSegment = route ? routeKeys(route).find((key) => !FIXED_KEYS.has(key) && notSegment(fillText(fm[key]))) : undefined;
  const url = route && badSegment === undefined
    ? `${origin}${fillRoute(route, { slug: pageId, locale: fileLocale, fm })}`
    : null;
  let noUrl = 'routes not confirmed';
  if (badSegment !== undefined) noUrl = `route field ${badSegment} is not a URL segment: ${fillText(fm[badSegment])}`;
  else if (!route && fitting.length) noUrl = `route field ${unfillable(fitting[0], fm)} missing`;

  // Contract learned from existing files.
  if (!fm) {
    add('frontmatter', 'fail', 'frontmatter does not parse');
  } else {
    add('frontmatter', 'ok');
    if (typeof fm.title === 'string' && fm.title.trim()) {
      const suffix = nonEmpty(parseFrontmatter(await readFile(path.join(ws, 'surface.md'), 'utf8').catch(() => ''))?.title_suffix);
      const n = titleCount(fm.title.trim(), suffix);
      const within = n >= TITLE_BAR[0] && n <= TITLE_BAR[1];
      add('title_length', within ? 'ok' : 'warn', within ? '' : suffix
        ? `the title with the site's suffix «${suffix}» is ${n} characters, the bar is ${TITLE_BAR.join('–')} (title_suffix in surface.md)`
        : `the title is ${n} characters, the bar is ${TITLE_BAR.join('–')}`);
    }
    const counts = new Map();
    for (const example of examples) {
      for (const key of Object.keys(example.fm)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, n] of counts) {
      if (n !== examples.length) continue;
      const has = key in fm;
      add(`required_key:${key}`, has ? 'ok' : 'fail', has ? '' : `missing ${key}`);
    }
    for (const [key, n] of counts) {
      if (n < examples.length && n * 2 >= examples.length && !(key in fm)) {
        add(`usual_key:${key}`, 'warn', `missing ${key}, present in ${n} of ${examples.length} files`);
      }
    }
    if (!examples.length) add('no_examples', 'warn', 'no existing files to learn from');

    const fmLocale = nonEmpty(fm.locale) ?? nonEmpty(fm.language);
    if (fileLocale !== null && fmLocale !== null) {
      const same = lc(fmLocale) === lc(fileLocale);
      add('locale_match', same ? 'ok' : 'fail', same ? '' : `${fmLocale} ≠ ${fileLocale}`);
    }

    const withSlug = examples.filter((e) => nonEmpty(e.fm.slug) !== null);
    if (fmSlug !== null && withSlug.length) {
      let relation = null;
      if (withSlug.every((e) => e.stem === e.fm.slug)) relation = 'equal';
      else if (withSlug.every((e) => e.stem.endsWith(`-${e.fm.slug}`))) relation = 'suffix';
      if (relation) {
        const ok = relation === 'equal' ? stem === fmSlug : stem.endsWith(`-${fmSlug}`);
        const rule = relation === 'equal' ? fmSlug : `end with -${fmSlug}`;
        add('slug_file', ok ? 'ok' : 'fail', ok ? '' : `stem ${stem} should ${relation === 'equal' ? 'be ' : ''}${rule}`);
      }
    }

    for (const [key, value] of Object.entries(fm)) {
      if (key !== 'id' && !key.endsWith('_id')) continue;
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const clash = examples.find(
        (e) => sameLocale(e) && e.fm[key] !== undefined && String(e.fm[key]) === String(value),
      );
      add(`unique:${key}`, clash ? 'fail' : 'ok', clash ? `${key} ${value} already used` : '');
    }

    const canonical = fm.canonical_url ?? fm.canonical ?? null;
    if (canonical !== null) {
      if (url === null) add('canonical_match', 'fail', noUrl);
      else add('canonical_match', sameUrl(canonical, url) ? 'ok' : 'fail', sameUrl(canonical, url) ? '' : `${canonical} ≠ ${url}`);
    }
  }

  // URL and collisions.
  const pages = (await readJson(ws, 'pages.json', { pages: [] })).pages ?? [];
  // A hosted page's own pack row (written by paste.mjs) is the same page, never a collision.
  const ownPack = (p) => hosted && p.page_id === pageId && PACK_STATES.has(p.state);
  const inPages = url !== null && pages.some((p) => pageKey(p.url) === pageKey(url) && !ownPack(p));
  // The URL the same route gives an existing file of the draft's locale.
  const urlOf = (example) => {
    const filled = fillRoute(route, { slug: nonEmpty(example.fm.slug) ?? example.stem, locale: example.locale, fm: example.fm });
    return filled === null ? null : `${origin}${filled}`;
  };
  if (update) {
    if (url === null) add('update_target', 'fail', noUrl);
    else add('update_target', inPages ? 'ok' : 'fail', inPages ? '' : `${url} is not in pages.json`);
  } else if (url === null) {
    add('new_page', 'fail', noUrl);
  } else if (inPages) {
    add('new_page', 'fail', `${url} is already in pages.json`);
  } else if (examples.some((e) => sameLocale(e) && (nonEmpty(e.fm.slug) ?? e.stem) === pageId)) {
    add('new_page', 'fail', `a file already has slug ${pageId}`);
  } else if (examples.some((e) => sameLocale(e) && pageKey(urlOf(e)) === pageKey(url))) {
    add('new_page', 'fail', `a file already has ${url}`);
  } else {
    add('new_page', 'ok');
  }

  // Leftovers.
  const tk = text.split('[TK:').length - 1;
  add('tk_markers', tk ? 'fail' : 'ok', tk ? `${tk} [TK: …] markers left` : '');

  // Under conversions, the campaign the pages.json row recorded when its PR opened, else the
  // token of the page id, salted when another row's campaign is the same (as pr open does).
  if (store) {
    const row = pages.find((p) => p?.page_id === pageId) ?? (url === null ? undefined : pages.find((p) => pageKey(p?.url) === pageKey(url)));
    if (typeof row?.campaign === 'string' && row.campaign) campaign = row.campaign;
    else {
      const others = pages.filter((p) => p !== row && p?.page_id !== pageId).map((p) => pageCampaign(p, store.prefix));
      campaign = freeCampaign(pageId, store.prefix, others);
    }
  }

  // A link's tag: its ref, or under conversions every ct of a link to the listed app (a store
  // link on a next_step_links path, or one ending in id<conversions.app_id>), which must be
  // the page's campaign. Another app's store link is left alone.
  const want = `seo-${pageId}`;
  const links = pageLinks(text, fm !== null);
  const listedStore = new Set((required ?? []).filter(isAppStoreUrl).map((l) => {
    const u = new URL(l.replaceAll('<page-id>', pageId));
    return `${u.origin}${u.pathname}`;
  }));
  const ownApp = (link) => {
    if (!store || !isAppStoreUrl(link)) return false;
    const u = new URL(link);
    return listedStore.has(`${u.origin}${u.pathname}`) || new RegExp(`/id${store.appId}/?$`).test(u.pathname);
  };
  const tags = links.flatMap((link) => {
    if (ownApp(link)) return new URL(link).searchParams.getAll('ct').map((ct) => ({ link, key: 'ct', tag: ct, want: campaign }));
    const ref = refOf(link);
    return ref === null ? [] : [{ link, key: 'ref', tag: ref, want }];
  });
  const wrong = tags.filter((t) => t.tag !== t.want);
  if (wrong.length) {
    const reasons = ['ref', 'ct'].map((key) => {
      const off = wrong.filter((t) => t.key === key);
      return off.length ? `${key} is not ${off[0].want}: ${off.map((t) => t.link).join(', ')}` : null;
    });
    add('cta_ref', 'fail', reasons.filter(Boolean).join('; '));
  } else if (!tags.length && links.some(ownApp)) {
    add('cta_ref', 'warn', `the App Store link ${links.find(ownApp)} has no ct=${campaign}; write ct=${campaign}, the page's campaign`);
  } else if (!tags.length) add('cta_ref', 'warn', `the CTA has no ?ref=${want} tag; add it unless the site adds it when it renders the button`);
  else add('cta_ref', 'ok');

  const named = required ? await pageLane(ws, pageId) : null;
  const lane = named ?? 'A';
  const wanted = required ? required.map((link) => link.replaceAll('<page-id>', pageId)) : [];
  if (required && !requiredLanes.includes(lane)) {
    // A guide of the site: a link on the site's origin that is neither the product link
    // the profile asks for nor the page itself.
    const self = url === null ? null : pageKey(url);
    const guide = links.some((l) => {
      let target;
      try {
        target = new URL(l, origin);
      } catch {
        return false;
      }
      if (target.origin !== new URL(origin).origin) return false;
      if (wanted.some((w) => sameLink(target.href, new URL(w)))) return false;
      return self === null || pageKey(target.href) !== self;
    });
    add('guide_link', guide ? 'ok' : 'fail', guide ? '' : 'a Lane B page links to a guide of the site instead of the product; none found');
  } else if (required) {
    const missing = [];
    const problems = [];
    for (const link of wanted) {
      if (store && isAppStoreUrl(link)) {
        const off = storeLinkProblem(links, link, store.providerToken, campaign);
        if (off?.missing) missing.push(off.missing);
        else if (off) problems.push(off.problem);
      } else if (!links.some((l) => sameLink(l, new URL(link)))) missing.push(link);
    }
    const parts = [...(missing.length ? [`missing ${missing.join(', ')}`] : []), ...problems];
    const why = named ? '' : '; lane not found in the brief or plan: treated as A';
    add('next_step_link', parts.length ? 'fail' : 'ok', parts.length ? `${parts.join('; ')} (next_step_links in config.json)${why}` : '');
  }

  // The App Store drops ?ref=: an install is counted per campaign only with pt and ct.
  const storeLinked = wanted.some(isAppStoreUrl) || links.some(isAppStoreUrl);
  if (storeLinked && store && !store.providerToken) {
    add('app_store_pt', 'warn', `conversions.provider_token is null, so the App Store link carries ct alone and App Store Connect counts no install for the page's campaign; ask the owner once for the provider token (${PT_HELP}) and write it in config.json`);
  } else if (storeLinked && !store) {
    add('app_store_link', 'warn', 'the App Store drops ?ref=, so installs from this page are not counted; add conversions to config.json, and the App Store link carries pt and the page\'s campaign as ct (references/connect.md, «Conversions»)');
  }

  const prose = proseOf(text, fm !== null);
  const outbound = outboundProblems(prose, origin);
  add('outbound_links', outbound.length ? 'warn' : 'ok', outbound.join('; '));

  // A hosted page's artefact ships as its own HTML block (drafts/<page-id>.artefact.html): its
  // script and styles inline, nothing loaded from outside.
  if (hosted) {
    const blockFile = `drafts/${pageId}.artefact.html`;
    const block = await readFile(path.join(ws, blockFile), 'utf8').catch(() => null);
    if (block !== null) {
      const outside = externalUrls(block);
      add('artefact_block', outside.length ? 'fail' : 'ok', outside.length ? `${blockFile} loads ${outside.join(', ')} from outside; the block must be self-contained: inline its script and style, or make the artefact static` : '');
    }
  }

  // Machine pages carry no code: the text derives from fetched pages.
  const html = rawHtmlFound(prose);
  add('raw_html', html.length ? 'fail' : 'ok', html.length ? `found ${html.join(', ')}` : '');
  if (/\.mdx$/i.test(rel)) {
    const code = mdxCodeFound(prose);
    add('mdx_code', code.length ? 'fail' : 'ok', code.length ? `found ${code.join(', ')}` : '');
  }

  // The page's own research. A workspace whose STRATEGY.md has formats asks it of every new
  // page; elsewhere only a brief written from the template that names the format carries it.
  const readMissing = (file) => readFile(file, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  const brief = await readMissing(path.join(ws, 'briefs', `${pageId}.md`));
  const formats = formatsOf(await readMissing(path.join(ws, 'STRATEGY.md')));
  const researchRequired = formats !== null && !update;
  if (researchRequired || isResearchBrief(brief)) {
    const map = await latestPainMap(ws);
    const mapText = map ? await readFile(path.join(ws, 'reports', map.name), 'utf8').catch(() => '') : '';
    const shown = [prose, fm && typeof fm.title === 'string' ? fm.title : '', fm && typeof fm.description === 'string' ? fm.description : ''].join('\n');
    const evidence = (await readMissing(path.join(ws, 'evidence', `${pageId}.md`))) !== null;
    const r = checkBriefResearch({
      brief, pageText: shown, mapList: unreliableNumbers(mapText), formats, required: researchRequired, evidence,
      briefFile: `briefs/${pageId}.md`, evidenceFile: `evidence/${pageId}.md`,
    });
    add('brief_research', r.status, r.reason);
  }

  return result(url, pageId);
}

function parseArgs(argv) {
  const args = { update: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--site') args.site = siteArg(argv[++i]);
    else if (argv[i] === '--file') args.file = argv[++i];
    else if (argv[i] === '--repo') args.repo = argv[++i];
    else if (argv[i] === '--update') args.update = true;
    else args.unknown = argv[i];
  }
  return args;
}

async function main() {
  const { site, file, repo, update, unknown } = parseArgs(process.argv.slice(2));
  if (unknown !== undefined || !site || !file) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const result = await runValidatePage({ site, home: os.homedir(), env: process.env, file, repo, update });
    const lines = [`validate-page ${file}: ${result.fails} fail · ${result.warns} warn`];
    for (const c of result.checks) lines.push(c.status === 'ok' ? `ok ${c.check}` : `${c.status} ${c.check} — ${c.reason}`);
    process.stdout.write(lines.join('\n') + '\n');
    process.exit(result.fails ? 3 : 0);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
