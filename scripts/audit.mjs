// Audit run: answers whether search engines and AI assistants can read a site
// and its content pages. Audits a built-in known-bad control page first (an
// engine that cannot fail is never trusted), then the home page and the
// surface pages through the bounded fetcher, the site's robots matrix, a
// soft-404 probe and its sitemaps. robots.txt is read once, before the pages.
// Then, unless --no-agents, up to four pages, one per template, get the ten checks of
// how AI agents read a site: pages it has already read, plus one page of a template it
// did not reach. Those requests come last and never change the audit's own result. When
// a check fails, the fix prompts go to <date>-agents.md. --agents-only runs just that
// part, after a deploy; --compare also asks the public Agent Visibility Check about the
// same pages.
// Writes the dated Markdown report to reports/ (never over an earlier one) and
// appends one line to log.md. Every network call goes through the fetcher with
// the injected seams. Exit codes: 0 nothing blocks, 3 something blocks, 4 the
// site limited requests before any page was read, 1 the run failed, 2 usage.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { auditPage, blocked, snippetFindings, validateSitemap } from './lib/audit.mjs';
import { agentPageFacts, PAGE_HEADERS } from './lib/agents.mjs';
import { compareWithReferee } from './lib/agents-compare.mjs';
import { probeAgents } from './lib/agents-probe.mjs';
import { mergeEntries, pickSample, SAMPLE_PAGES } from './lib/agents-sample.mjs';
import { agentsDocument, agentsHead, agentsSection, hasFixes } from './lib/agents-text.mjs';
import { politeFetcher } from './lib/polite.mjs';
import { crawlerMatrix } from './lib/robots.mjs';
import { parseSitemap, sitemapCandidates } from './lib/inventory.mjs';
import { resolveWorkspace, readJson, writeJson, appendLog, siteHost } from './lib/workspace.mjs';
import { ruPlural, enPlural } from './lib/plural.mjs';
import { parseFlags } from './lib/args.mjs';

// ─── Constants ───

const USAGE = 'usage: node scripts/audit.mjs --site <host> [--preview <origin> --url <url>...] [--url <url>]... [--limit n] [--no-agents | --agents-only] [--compare]';
const MAX_BODY_BYTES = 8388608;
const INDEX_CHILD_LIMIT = 50;
const SITEMAP_MAX_BODY_BYTES = 52428800; // 50 MiB, the sitemap protocol maximum
const SITEMAP_TIMEOUT_MS = 30000;
const SITEMAP_CANDIDATE_LIMIT = 10;
const SITEMAP_FETCH_LIMIT = 60;
const REJECTED_EXAMPLES = 10;
const PROBE_BYTES = 8;
const SAMPLE_SEARCH_PAGES = 12;

// The known-bad control. It must fail on the robots noindex meta, a hard check;
// the missing <title> is editorial and blocks nothing.
const CONTROL_URL = 'https://control.seo-machine.invalid/';
const CONTROL_HTML = '<!doctype html><html><head><meta name="robots" content="noindex"></head>'
  + '<body><h1>seo-machine control</h1><p>A page that must be blocked.</p></body></html>';

// ─── Strings ───

const STRINGS = {
  ru: {
    title: 'аудит',
    report: 'отчёт',
    happened: 'Что произошло',
    propose: 'Что предлагаю',
    need: 'Что нужно от тебя',
    proposeNone: 'пока ничего',
    proposeSome: (n) => `${n} ${ruPlural(n, 'исправление', 'исправления', 'исправлений')} — см. «Исправления»`,
    needNone: 'ничего не нужно',
    needFixes: (list) => `скажи, исправлять ли то, что блокирует индексацию: ${list}`,
    needNotLoaded: (n) => `не загрузились страницы: ${n} — смотри «Страницы» и повтори аудит`,
    couldNotCheck: (list) => `не удалось проверить: ${list} — повтори аудит позже`,
    pageNotChecked: (list) => `не удалось проверить: ${list} — поправь страницу, иначе превью не пройдёт`,
    checked: (n, total) => {
      const verb = ruPlural(n, 'проверена', 'проверено', 'проверено');
      if (total === n) return `${verb} ${n} ${ruPlural(n, 'страница', 'страницы', 'страниц')}`;
      return `${verb} ${n} из ${total} ${ruPlural(total, 'страницы', 'страниц', 'страниц')}`;
    },
    blocking: (n) => `${n} ${ruPlural(n, 'блокирует', 'блокируют', 'блокируют')} индексацию`,
    notFetched: (n) => `не загружено: ${n}`,
    siteProblems: (n) => `сайт: ${n} ${ruPlural(n, 'проблема', 'проблемы', 'проблем')}`,
    notChecked: (list) => `не проверено: ${list}`,
    unknownNames: { robots: 'robots.txt', soft404: 'soft-404', sitemap: 'карта сайта' },
    fixes: 'Исправления',
    pages: 'Страницы',
    pagesHead: ['Страница', 'Состояние', 'Блокирует', 'Не проверено', 'Замечания'],
    stateBlocked: 'блокирует индексацию',
    stateRemarks: 'есть замечания',
    remarkLabels: {
      title: 'нет title', description: 'нет description', h1: 'не один h1', canonical: 'нет canonical-ссылки',
      locale: 'язык страницы не тот, что в pages.json', hreflang: 'языковые версии не ссылаются друг на друга',
      internal_links: 'нет ссылок на другие страницы сайта',
    },
    stateFine: 'в порядке',
    error: (code) => `ошибка — ${code}`,
    robots: 'Роботы',
    robotsHead: ['Роботы', 'Путь', 'Доступ'],
    robotsOpen: 'открыто',
    robotsClosed: (tokens) => `закрыто для ${tokens}`,
    kinds: { search: 'поиск', retrieval: 'ответы ИИ', training: 'обучение ИИ' },
    noRobots: 'robots.txt нет — всё открыто',
    robotsUnknown: (why) => `robots.txt не прочитан (${why}) — роботы не проверены`,
    robotsDown: 'Пока он отвечает ошибкой, роботы могут считать закрытым весь сайт.',
    cannotRead: (token, p) => `${token} не может читать ${p}`,
    ownerChoice: (token) => `${token} закрыт — это выбор владельца`,
    soft404: 'Несуществующие адреса',
    soft404Fail: 'несуществующие адреса отвечают 200 (soft-404)',
    soft404Pass: (status) => `несуществующий адрес отвечает ${status} — в порядке`,
    soft404Unknown: (why) => `не проверено (${why})`,
    sitemaps: 'Карты сайта',
    noSitemaps: 'карт сайта нет',
    smOk: (n) => `в порядке · ${n} ${ruPlural(n, 'адрес', 'адреса', 'адресов')}`,
    smRejected: (n, total, reasons) => `${total} ${ruPlural(total, 'адрес', 'адреса', 'адресов')} · отклонено ${n}: ${reasons}`,
    smIndex: (n) => `индекс · ${n} ${ruPlural(n, 'карта', 'карты', 'карт')}`,
    smIndexCapped: (n, total) => `индекс · ${n} из ${total} ${ruPlural(total, 'карты', 'карт', 'карт')}`,
    smUnreadable: 'не читается',
    smTooLarge: 'не проверено — больше 50 МБ',
    smSkipped: 'пропущено — лимит 60 карт',
    limited: 'сайт временно ограничил запросы, повторю на следующем запуске',
    limitedSkip: 'пропущено — сайт ограничил запросы',
    logLimited: 'сайт ограничил запросы',
    reasons: {
      malformed: 'неверный адрес',
      lastmod: 'неверный lastmod',
      cross_origin: 'другой домен',
      private: 'вне разрешённых путей',
      redirect: 'редирект',
      noncanonical: 'не канонический',
      noindex: 'noindex',
    },
    checks: {
      status: 'страница не отвечает 2xx',
      robots_noindex: 'страница закрыта от индексации (noindex или robots.txt)',
      canonical: 'canonical не указывает на саму страницу',
      useful_text: 'в исходном HTML меньше 200 знаков текста',
      json_ld: 'JSON-LD не разбирается',
      redirect: 'страница перенаправляет на другой адрес — верни её или убери из карты сайта',
    },
    pagesWord: (n) => ruPlural(n, 'страница', 'страницы', 'страниц'),
    logPages: 'страниц',
    logBlocking: 'блокируют',
    logSite: 'сайт',
    previewLine: (o) => `превью ${o}: проверены только страницы, сайт не проверялся`,
  },
  en: {
    title: 'audit',
    report: 'report',
    happened: 'What happened',
    propose: 'What I propose',
    need: 'What I need from you',
    proposeNone: 'nothing yet',
    proposeSome: (n) => `${n} ${enPlural(n, 'fix', 'fixes')} — see “Fixes”`,
    needNone: 'nothing',
    needFixes: (list) => `say whether to fix what blocks indexing: ${list}`,
    needNotLoaded: (n) => `${n} ${enPlural(n, 'page', 'pages')} did not load — see “Pages”, then run the audit again`,
    couldNotCheck: (list) => `could not check: ${list} — run the audit again later`,
    pageNotChecked: (list) => `could not check: ${list} — fix the page, or the preview does not pass`,
    checked: (n, total) => (total === n
      ? `checked ${n} ${enPlural(n, 'page', 'pages')}`
      : `checked ${n} of ${total} pages`),
    blocking: (n) => `${n} ${enPlural(n, 'blocks', 'block')} indexing`,
    notFetched: (n) => `not fetched: ${n}`,
    siteProblems: (n) => `site: ${n} ${enPlural(n, 'issue', 'issues')}`,
    notChecked: (list) => `not checked: ${list}`,
    unknownNames: { robots: 'robots.txt', soft404: 'soft-404', sitemap: 'sitemap' },
    fixes: 'Fixes',
    pages: 'Pages',
    pagesHead: ['Page', 'State', 'Blocking', 'Not checked', 'Remarks'],
    stateBlocked: 'blocks indexing',
    stateRemarks: 'has remarks',
    remarkLabels: {
      title: 'no title', description: 'no description', h1: 'not exactly one h1', canonical: 'no canonical link',
      locale: 'the page language differs from pages.json', hreflang: 'the language versions do not link to each other',
      internal_links: 'no links to other pages of the site',
    },
    stateFine: 'fine',
    error: (code) => `error — ${code}`,
    robots: 'Robots',
    robotsHead: ['Crawlers', 'Path', 'Access'],
    robotsOpen: 'open',
    robotsClosed: (tokens) => `closed to ${tokens}`,
    kinds: { search: 'search', retrieval: 'AI answers', training: 'AI training' },
    noRobots: 'no robots.txt — everything open',
    robotsUnknown: (why) => `robots.txt not read (${why}) — crawlers not checked`,
    robotsDown: 'While it fails, crawlers may treat the whole site as closed.',
    cannotRead: (token, p) => `${token} cannot read ${p}`,
    ownerChoice: (token) => `${token} is blocked — the owner's choice`,
    soft404: 'Non-existent URLs',
    soft404Fail: 'non-existent URLs answer 200 (soft-404)',
    soft404Pass: (status) => `a non-existent URL answers ${status} — fine`,
    soft404Unknown: (why) => `not checked (${why})`,
    sitemaps: 'Sitemaps',
    noSitemaps: 'no sitemaps',
    smOk: (n) => `fine · ${n} ${enPlural(n, 'URL', 'URLs')}`,
    smRejected: (n, total, reasons) => `${total} ${enPlural(total, 'URL', 'URLs')} · rejected ${n}: ${reasons}`,
    smIndex: (n) => `index · ${n} ${enPlural(n, 'sitemap', 'sitemaps')}`,
    smIndexCapped: (n, total) => `index · ${n} of ${total} sitemaps`,
    smUnreadable: 'unreadable',
    smTooLarge: 'not checked — over 50 MB',
    smSkipped: 'skipped — 60-sitemap limit',
    limited: 'the site limited requests for a while; I will try again on the next run',
    limitedSkip: 'skipped — the site limited requests',
    logLimited: 'the site limited requests',
    reasons: {
      malformed: 'malformed',
      lastmod: 'bad lastmod',
      cross_origin: 'off-origin',
      private: 'outside the allowed paths',
      redirect: 'redirect',
      noncanonical: 'not canonical',
      noindex: 'noindex',
    },
    checks: {
      status: 'the page does not answer 2xx',
      robots_noindex: 'the page is closed to indexing (noindex or robots.txt)',
      canonical: 'the canonical does not point to the page itself',
      useful_text: 'under 200 characters of text in the raw HTML',
      json_ld: 'JSON-LD does not parse',
      redirect: 'the page redirects elsewhere — restore it or drop it from the sitemap',
    },
    pagesWord: (n) => enPlural(n, 'page', 'pages'),
    logPages: 'pages',
    logBlocking: 'blocking',
    logSite: 'site',
    previewLine: (o) => `preview ${o}: pages only, the site was not checked`,
  },
};

// ─── Helpers ───

function auditError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const isoDate = (date) => date.toISOString().slice(0, 10);
const trimSlash = (origin) => String(origin).replace(/\/+$/, '');

function pathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

// A same-origin URL is shown by its path; anything else in full.
const pageLabel = (url, base) => (url.startsWith(`${base}/`) ? pathOf(url) : url);

const asObject = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {});

const failingChecks = (findings, severity) =>
  findings.filter((f) => f.status === 'fail' && f.severity === severity).map((f) => f.check);

function table(head, rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)];
}

// ─── Config and control ───

// The product's names: an og:description equal to one only repeats the site's name.
const brandTerms = (config) => (Array.isArray(config.brand_terms) ? config.brand_terms.filter((v) => typeof v === 'string') : []);

// Refuses to trust an engine that does not block the known-bad control page.
function checkControl(engine) {
  const report = engine({ url: CONTROL_URL, status: 200, html: CONTROL_HTML, rendered_html: null, soft404: null });
  if (!blocked(report)) {
    throw auditError('AUDIT_CONTROL_FAILED', 'seo-machine: the audit engine did not block the known-bad control page');
  }
}

async function loadConfig(ws) {
  const configPath = path.join(ws, 'config.json');
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw auditError('AUDIT_NO_CONFIG', `seo-machine: no config.json at ${configPath}`);
  if (!config.origin) throw auditError('AUDIT_NO_CONFIG', `seo-machine: no origin in ${configPath}`);
  return config;
}

// ─── Pages ───

// The index of the inventory.json surface a pages.json row's file sits under, or -1.
const surfaceOf = (row, surfaces) => (typeof row.file === 'string'
  ? surfaces.findIndex((s) => typeof s?.dir === 'string' && s.dir && row.file.startsWith(`${s.dir}/`))
  : -1);

// Home first, then the surface pages.json rows with a url: those in the
// default locale (null, equal, or the same primary subtag), then the rest. In
// each group rows alternate between inventory.json surfaces in their order;
// rows under no surface follow. Without a defaultLocale or surfaces: URL order.
function defaultTargets(home, inventory, meta) {
  const rows = inventory.filter((p) => p.surface && p.url);
  const def = typeof meta?.defaultLocale === 'string' ? meta.defaultLocale.toLowerCase() : null;
  const surfaces = Array.isArray(meta?.surfaces) ? meta.surfaces : null;
  if (!def || !surfaces) return [...new Set([home, ...rows.map((p) => p.url)])];

  const inDefault = (p) => {
    if (p.locale == null) return true;
    const loc = String(p.locale).toLowerCase();
    return loc === def || loc.split('-')[0] === def;
  };
  const interleave = (group) => {
    const buckets = surfaces.map(() => []);
    const rest = [];
    for (const p of group) {
      const i = surfaceOf(p, surfaces);
      (i === -1 ? rest : buckets[i]).push(p.url);
    }
    const out = [];
    for (let k = 0; buckets.some((b) => k < b.length); k += 1) {
      for (const b of buckets) if (k < b.length) out.push(b[k]);
    }
    return [...out, ...rest];
  };
  const first = interleave(rows.filter(inDefault));
  const second = interleave(rows.filter((p) => !inDefault(p)));
  return [...new Set([home, ...first, ...second])];
}

// A site on basic optimization, or one with no surface row, has no content pages to
// sample: its pages are the product's own. The sample then takes every pages.json row
// with a url, whatever its surface flag, in the order a store shows itself: home,
// collections or sections, products, other pages, blog posts; pages.json order within
// each kind. A file the sitemap lists (`/agents.md`, `/feed.xml`, an image) is not a
// page; any other dot in the last segment is (`/products/ball-1.5m`). Rows that differ
// only by a trailing slash or by tracking parameters (utm_*, variant, fbclid, gclid) are
// one page, kept in the first row's form; any other query routes to its own page (?p=12).
const SECTION_KIND = [
  [/^(collections?|categor(y|ies)|catalog(ue)?|shop|store|departments?)$/i, 1],
  [/^(products?|items?|goods)$/i, 2],
  [/^(blogs?|posts?|news|articles?|journal|stories)$/i, 4],
];
const NOT_A_PAGE = /\.(xml|txt|md|json|rss|atom|csv|pdf|ico|png|jpe?g|gif|webp|avif|svg|gz|zip|mp4|mp3|css|js|webmanifest|docx|xlsx)$/i;
const TRACKING = /^(utm_.*|variant|fbclid|gclid)$/i;
const pageKey = (url) => {
  try {
    const u = new URL(url);
    for (const name of [...u.searchParams.keys()]) if (TRACKING.test(name)) u.searchParams.delete(name);
    return u.origin + u.pathname.replace(/\/+$/, '') + u.search;
  } catch {
    return url;
  }
};

// The first segment of a row's path after its own locale: `/en/blog/a` is `blog`.
function firstSegment(row) {
  const segments = pathOf(row.url).split('/').filter(Boolean);
  const locale = typeof row.locale === 'string' ? row.locale.toLowerCase() : null;
  return (locale && segments[0]?.toLowerCase() === locale ? segments[1] : segments[0]) ?? '';
}

// 0 home, 1 collection, 2 product, 3 any other page, 4 post.
function kindOf(row, home) {
  if (/^\/*$/.test(pathOf(row.url)) || pathOf(row.url) === pathOf(home)) return 0;
  const section = typeof row.section === 'string' && row.section ? row.section : firstSegment(row);
  return SECTION_KIND.find(([re]) => re.test(section))?.[1] ?? 3;
}

function catalogTargets(home, inventory) {
  const rows = inventory
    .filter((p) => typeof p?.url === 'string' && p.url && !NOT_A_PAGE.test(pathOf(p.url)))
    .map((p, i) => ({ url: p.url, kind: kindOf(p, home), i }))
    .sort((a, b) => a.kind - b.kind || a.i - b.i);
  const seen = new Set();
  return [home, ...rows.map((r) => r.url)].filter((url) => !seen.has(pageKey(url)) && seen.add(pageKey(url)));
}

// url → the name of the template that made the page, so the agent checks read one page of
// each: home, a surface, a kind of catalog page, else the first segment of the path.
function templatesOf(home, { inventory, surfaces, catalog }) {
  const surfaceList = Array.isArray(surfaces?.surfaces) ? surfaces.surfaces : [];
  const nameOf = (row) => {
    const kind = kindOf(row, home);
    if (kind === 0) return 'home';
    const surface = surfaceOf(row, surfaceList);
    if (surface !== -1) return `surface ${surface}`;
    return catalog ? `kind ${kind}` : `path ${firstSegment(row)}`;
  };
  const names = new Map([[home, 'home']]);
  for (const row of inventory) {
    if (typeof row?.url === 'string' && row.url && !names.has(row.url)) names.set(row.url, nameOf(row));
  }
  return (url) => names.get(url) ?? url;
}

// The pages a run looks at, in order: the given ones, each its own template, else the
// site's own sample.
async function loadTargets(ws, config, urls) {
  const home = `${trimSlash(config.origin)}/`;
  const inventory = (await readJson(ws, 'pages.json', { pages: [] })).pages ?? [];
  const surfaces = await readJson(ws, 'inventory.json', null);
  if (urls?.length) return { inventory, surfaces, all: [...new Set(urls)], templateOf: (url) => url };
  // No content pages to sample: the store's own pages instead of the home page alone.
  const catalog = config.mode === 'basic' || !inventory.some((p) => p.surface && p.url);
  const all = catalog ? catalogTargets(home, inventory) : defaultTargets(home, inventory, surfaces);
  return { inventory, surfaces, all, templateOf: templatesOf(home, { inventory, surfaces, catalog }) };
}

// Paths compare without the query and without trailing slashes ('/' stays '/').
const samePath = (a, b) => {
  const norm = (url) => pathOf(url).replace(/(.)\/+$/, '$1');
  return norm(a) === norm(b);
};

// A redirect to another path is a hard failure the run adds on top of the engine.
const redirectFinding = (from, to) =>
  ({ check: 'redirect', status: 'fail', severity: 'hard', expected: pathOf(from), observed: pathOf(to), detail: null });

// What the agent checks need of a page, taken while its HTML is at hand: only these facts
// outlive the read. null when they could not be taken, which fails the agent part alone.
function factsOf(url, fetched) {
  try {
    return agentPageFacts({
      url, final_url: fetched.final_url, status: fetched.status, html: fetched.body,
      truncated: fetched.body_truncated, headers: fetched.headers,
    });
  } catch {
    return null;
  }
}

const agentsPolicy = (policy) => ({ ...policy, capture_headers: PAGE_HEADERS });

// robotsTxt is the run's single read: the text, '' when there is none, null when unreadable.
async function auditTarget(url, { policy, net, engine, robotsTxt, fetchUrl = url, reportLocale = null, siteNames = [], agents = false }) {
  const preview = fetchUrl !== url;
  const fetched = await net.fetch(fetchUrl, policy);
  // A hop off the pinned preview origin was not requested: the page is a redirect, nothing else.
  if (fetched.outcome === 'refused' && fetched.path === '/redirect/origin') {
    return {
      page: { url, blocked: true, fails: ['redirect'], unknown: [] },
      error: null,
      findings: [redirectFinding(url, fetched.detail)],
      redirectedTo: fetched.detail,
      offOrigin: true,
    };
  }
  if (fetched.outcome === 'refused') {
    return { page: { url, blocked: false, fails: [], unknown: [] }, error: fetched.code, findings: [], redirectedTo: null };
  }
  const report = engine({
    url: preview ? url : fetched.final_url, status: fetched.status, html: fetched.body, rendered_html: null,
    robots_txt: robotsTxt, x_robots_tag: fetched.x_robots_tag, soft404: null, report_locale: reportLocale,
    ...(preview ? { expected_canonical: url } : {}),
  });
  const redirected = !samePath(fetchUrl, fetched.final_url);
  // The snippet checks read the engine's raw facts; an engine that gives none gets none.
  const snippet = report.raw
    ? snippetFindings({ facts: report.raw, home: pathOf(url) === '/', siteNames, locale: reportLocale })
    : [];
  const findings = [...report.findings, ...snippet, ...(redirected ? [redirectFinding(url, fetched.final_url)] : [])];
  const names = (status) => findings.filter((f) => f.status === status).map((f) => f.check);
  return {
    page: { url, blocked: blocked(report) || redirected, fails: names('fail'), unknown: names('unknown') },
    error: null,
    findings,
    redirectedTo: redirected ? fetched.final_url : null,
    ...(agents ? { facts: factsOf(url, fetched) } : {}),
  };
}

// ─── Preview ───

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

function previewOrigin(value) {
  let u;
  try { u = new URL(value); } catch { u = null; }
  if (!u || u.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(u.hostname) || u.port === ''
    || u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    throw auditError('AUDIT_BAD_PREVIEW', `seo-machine: the preview origin must be http://127.0.0.1:<port>, http://localhost:<port> or http://[::1]:<port>: ${value}`);
  }
  return u.origin;
}

function checkPreviewUrls(urls, origin) {
  const want = new URL(origin).origin;
  for (const url of urls) {
    let on = false;
    try { on = new URL(url).origin === want; } catch { on = false; }
    if (!on) throw auditError('AUDIT_BAD_PREVIEW', `seo-machine: ${url} is not on ${origin}`);
  }
}

const previewFetchUrl = (url, origin) => {
  const u = new URL(url);
  return new URL(u.pathname + u.search, origin).href;
};

// ─── Robots ───

// What each page's engine input gets: the text, '' (none, everything open) or null (unreadable).
const engineRobotsTxt = (robots) => (robots.status === 'ok' ? robots.text : robots.status === 'none' ? '' : null);

// The main surface's first page: its file sits under surfaces[0].dir and it is
// in the default locale. Falls back to the first surface row with a url.
function surfacePath(inventory, surfaces) {
  const dir = surfaces?.surfaces?.[0]?.dir;
  const main = dir && inventory.find((p) => p.url && typeof p.file === 'string' && p.file.startsWith(`${dir}/`)
    && (p.locale == null || p.locale === surfaces.defaultLocale));
  const row = main || inventory.find((p) => p.surface && p.url && pathOf(p.url).startsWith('/'));
  return row ? pathOf(row.url) : null;
}

async function readRobots(policy, net) {
  const result = await net.robots(policy);
  if (result.outcome === 'refused') return { status: 'unknown', text: null, why: result.code };
  if (result.robots_txt !== null) return { status: 'ok', text: result.robots_txt, why: null };
  if (result.status >= 400 && result.status < 500) return { status: 'none', text: null, why: null };
  return { status: 'unknown', text: null, why: String(result.status) };
}

// Blocking findings for disallowed search/retrieval crawlers; owner's choices for training ones.
function robotsFindings(matrix, t) {
  const problems = [];
  const choices = new Set();
  for (const row of matrix) {
    if (row.verdict !== 'disallow') continue;
    if (row.kind === 'training') choices.add(row.token);
    else problems.push(t.cannotRead(row.token, row.path));
  }
  return { problems, choices: [...choices].map(t.ownerChoice) };
}

// ─── Soft-404 ───

async function probeSoft404(base, policy, net, random) {
  if (net.limited) return { verdict: 'limited', why: null };
  const suffix = Buffer.from(random(PROBE_BYTES)).toString('hex');
  const result = await net.fetch(`${base}/seo-machine-check-${suffix}`, policy);
  if (result.outcome === 'refused') return { verdict: 'unknown', why: result.code };
  if (result.status === 404 || result.status === 410) return { verdict: 'pass', why: String(result.status) };
  if (result.status >= 200 && result.status < 300) return { verdict: 'fail', why: String(result.status) };
  return { verdict: 'unknown', why: String(result.status) };
}

// ─── Sitemaps ───

const sitemapRow = (url, status) => ({ url, status, entries: [], rejected: [] });

function parseSitemapOrNull(xml) {
  if (xml === null) return null;
  try {
    return parseSitemap(xml);
  } catch {
    return null;
  }
}

// { xml } on a 2xx; { xml: null, tooLarge: true } past 50 MiB; { xml: null } otherwise.
async function fetchXml(url, policy, net) {
  const sitemapPolicy = { ...policy, max_body_bytes: SITEMAP_MAX_BODY_BYTES, timeout_ms: SITEMAP_TIMEOUT_MS };
  const result = await net.fetch(url, sitemapPolicy);
  if (result.outcome === 'refused' && result.code === 'RATE_LIMITED') return { xml: null, limited: true };
  if (result.outcome === 'refused' || result.status < 200 || result.status >= 300) return { xml: null };
  if (result.body_truncated) return { xml: null, tooLarge: true };
  return { xml: result.body };
}

function readUrlset(url, xml, origin) {
  const checked = validateSitemap({ xml, origin, allowed_path_prefixes: ['/'] });
  if (!checked.ok) return sitemapRow(url, 'unreadable');
  return { url, status: checked.rejected.length ? 'rejected' : 'ok', entries: checked.entries, rejected: checked.rejected };
}

// The first 10 candidates; an index expands one level to its first 50
// children. At most 60 fetches per run; each URL is fetched and listed once.
async function readSitemaps({ origin, robotsTxt, policy, net }) {
  const out = [];
  const seen = new Set();
  let budget = SITEMAP_FETCH_LIMIT;

  // null when the URL was already seen; a skipped row once the budget is spent.
  async function visit(url) {
    if (seen.has(url)) return null;
    seen.add(url);
    if (budget === 0) return { row: sitemapRow(url, 'skipped') };
    budget -= 1;
    const { xml, tooLarge, limited } = await fetchXml(url, policy, net);
    if (tooLarge) return { row: sitemapRow(url, 'too_large') };
    if (limited) return { row: sitemapRow(url, 'limited') };
    return { xml };
  }

  for (const url of sitemapCandidates({ origin, robotsTxt }).slice(0, SITEMAP_CANDIDATE_LIMIT)) {
    const got = await visit(url);
    if (got === null) continue;
    if (got.row) { out.push(got.row); continue; }
    const parsed = parseSitemapOrNull(got.xml);
    if (parsed === null) {
      out.push(sitemapRow(url, 'unreadable'));
    } else if (parsed.kind === 'urlset') {
      out.push(readUrlset(url, got.xml, origin));
    } else {
      const children = parsed.locs.slice(0, INDEX_CHILD_LIMIT);
      out.push({ ...sitemapRow(url, 'index'), children: children.length, total: parsed.locs.length });
      for (const child of children) {
        const c = await visit(child);
        if (c === null) continue;
        if (c.row) out.push(c.row);
        else out.push(c.xml === null ? sitemapRow(child, 'unreadable') : readUrlset(child, c.xml, origin));
      }
    }
  }
  return out;
}

// ─── AI agents ───

const isLoaded = (facts) => facts.status >= 200 && facts.status < 300
  && facts.challenge === null && samePath(facts.url, facts.final_url);

const noAgentPages = (status) => ({ status, pages: [], findings: null, limited: false });

// A page read for the agent checks alone: { page: { url, error? }, facts? }.
async function readForAgents(url, { policy, net }) {
  const fetched = await net.fetch(url, policy);
  return fetched.outcome === 'refused' ? { page: { url, error: fetched.code } } : { page: { url }, facts: factsOf(url, fetched) };
}

// A big store's collections fill the audit's page limit before its first product. So the
// sample is not blind to a template the audit never reached, one page of it is read here.
async function readMissingTemplates({ read, unread, templateOf, policy, net }) {
  const all = [...read];
  const tried = new Set(read.map((r) => templateOf(r.page.url)));
  const canSample = (r) => Boolean(r.facts) && (isLoaded(r.facts) || r.facts.challenge !== null);
  const filled = new Set(read.filter(canSample).map((r) => templateOf(r.page.url)));
  for (const url of unread) {
    if (filled.size >= SAMPLE_PAGES || net.limited || all.length - read.length === SAMPLE_SEARCH_PAGES) break;
    const template = templateOf(url);
    if (tried.has(template)) continue;
    tried.add(template);
    const page = await readForAgents(url, { policy, net });
    all.push(page);
    if (canSample(page)) filled.add(template);
  }
  return all;
}

// The checks of the sampled pages: { status, pages, findings, limited }.
async function checkSample({ read: audited, unread = [], templateOf, robots, policy, net }) {
  const read = await readMissingTemplates({ read: audited, unread, templateOf, policy, net });
  if (net.limited) return noAgentPages('skipped');
  if (read.some((r) => r.facts === null)) throw new Error('the facts of a page could not be taken');
  const pages = pickSample(
    read.map((r) => ({ url: r.page.url, facts: r.facts, loaded: Boolean(r.facts) && isLoaded(r.facts) })),
    templateOf,
  );
  if (!pages.length) return noAgentPages('none');
  const { pages: results, findings, limited } = await probeAgents({ net, policy, robots, pages });
  return { status: 'ok', pages: results, findings, limited };
}

// Everything the words are made of: the result, the last one and the other service's.
async function checkAgents({ ws, compare, seams, ...rest }) {
  const result = await checkSample(rest);
  const previous = asObject(asObject((await readAuditState(ws)).agents).pages);
  const compared = compare && result.status === 'ok' && !result.limited ? await compareWithReferee({ pages: result.pages, seams }) : null;
  return { result, previous, compare: compared };
}

// The agent part of a full audit. The audit is finished by now, so nothing here may fail
// it: an exception becomes a section that says the check stopped. The prompts are written
// first, because the section links the name they really got.
async function agentsForReport({ ws, host, date, locale, ...rest }) {
  try {
    const shown = await checkAgents({ ws, ...rest });
    const { result } = shown;
    const prompts = hasFixes(result)
      ? await writeReport(ws, date, agentsDocument({ host, date, locale, ...shown }), 'agents').catch(() => null)
      : null;
    return {
      result,
      promptsPath: prompts?.reportPath ?? null,
      head: agentsHead({ result, locale }),
      section: agentsSection({ locale, ...shown, promptsName: prompts?.reportName ?? null }),
    };
  } catch {
    const result = noAgentPages('failed');
    return { result, promptsPath: null, head: agentsHead({ result, locale }), section: agentsSection({ result, locale }) };
  }
}

const agentsOutcome = (result, promptsPath) => ({ status: result.status, pages: result.pages, promptsPath });

// ─── Report ───

// Each reason once with its count, then the first 10 rejected URLs and +N.
function rejectedSummary(rejected, t) {
  const counts = new Map();
  for (const r of rejected) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
  const reasons = [...counts].map(([reason, n]) => `${t.reasons[reason] ?? reason} ${n}`).join(', ');
  const examples = rejected.slice(0, REJECTED_EXAMPLES).map((r) => r.url).join(', ');
  const rest = rejected.length - REJECTED_EXAMPLES;
  return `${reasons} — ${examples}${rest > 0 ? ` +${rest}` : ''}`;
}

function sitemapLine(sm, t) {
  if (sm.status === 'unreadable') return t.smUnreadable;
  if (sm.status === 'too_large') return t.smTooLarge;
  if (sm.status === 'skipped') return t.smSkipped;
  if (sm.status === 'limited') return t.limitedSkip;
  if (sm.status === 'index') return sm.total > sm.children ? t.smIndexCapped(sm.children, sm.total) : t.smIndex(sm.children);
  if (sm.status === 'ok') return t.smOk(sm.entries.length);
  return t.smRejected(sm.rejected.length, sm.entries.length, rejectedSummary(sm.rejected, t));
}

function pageState(result, t) {
  if (result.error) return t.error(result.error);
  if (result.page.blocked) return t.stateBlocked;
  if (result.page.fails.length) return t.stateRemarks;
  return t.stateFine;
}

// An off-origin target is shown in full: its path alone would hide where it goes.
const redirectTarget = (r) => (r.offOrigin ? r.redirectedTo : pathOf(r.redirectedTo));

// Remarks in words the owner reads, never check ids: the engine's detail when it is
// written in the report language, else the check's label; an unknown check keeps its id.
const WORDED_REMARKS = new Set(['h1', 'title_length', 'title_cut', 'description_length', 'description_glued', 'og_description', 'og_image']);
function remarks(findings, t) {
  const failing = findings.filter((f) => f.status === 'fail' && f.severity === 'editorial');
  if (!failing.length) return '—';
  const worded = (f) => WORDED_REMARKS.has(f.check) && typeof f.detail === 'string' && f.detail;
  return failing.map((f) => (worded(f) ? f.detail : t.remarkLabels[f.check] ?? `\`${f.check}\``)).join(', ');
}

function pageRows(results, base, t) {
  const cell = (list) => (list.length ? list.map((c) => `\`${c}\``).join(', ') : '—');
  const label = (r) => {
    const from = `\`${pageLabel(r.page.url, base)}\``;
    return r.redirectedTo ? `${from} → \`${redirectTarget(r)}\`` : from;
  };
  return results.map((r) => [
    label(r),
    pageState(r, t),
    cell(failingChecks(r.findings, 'hard')),
    cell(r.page.unknown),
    remarks(r.findings, t),
  ]);
}

// Engine check order, the tie-break between fix items with equal page counts.
const FIX_ORDER = ['status', 'robots_noindex', 'canonical', 'useful_text', 'json_ld', 'redirect'];
const FIX_EXAMPLES = 3;

// One fix per hard failing check (a redirect counts as one) with its page count
// and up to three example pages in audit order, most pages first; then each
// blocking site finding. `names` holds each fix's problem alone, in the same
// order, for the head.
function fixItems(results, siteProblems, base, t) {
  const groups = new Map();
  for (const r of results) {
    const label = pageLabel(r.page.url, base);
    for (const check of failingChecks(r.findings, 'hard')) {
      if (!groups.has(check)) groups.set(check, []);
      groups.get(check).push(check === 'redirect'
        ? `\`${label}\` → \`${redirectTarget(r)}\``
        : `\`${label}\``);
    }
  }
  const rank = (check) => {
    const i = FIX_ORDER.indexOf(check);
    return i === -1 ? FIX_ORDER.length : i;
  };
  const sorted = [...groups].sort(([a, x], [b, y]) => y.length - x.length || rank(a) - rank(b));
  const items = sorted.map(([check, examples]) => {
    const more = examples.length > FIX_EXAMPLES ? ` +${examples.length - FIX_EXAMPLES}` : '';
    return `${t.checks[check] ?? check} (\`${check}\`): ${examples.length} ${t.pagesWord(examples.length)}`
      + ` — ${examples.slice(0, FIX_EXAMPLES).join(', ')}${more}`;
  });
  return { items: [...items, ...siteProblems], names: [...sorted.map(([check]) => t.checks[check] ?? check), ...siteProblems] };
}

// The head's need for blocking fixes: the first three problems by name, then +N.
const HEAD_FIXES = 3;
function fixesNeed(names, t) {
  if (!names.length) return [];
  const more = names.length > HEAD_FIXES ? ` +${names.length - HEAD_FIXES}` : '';
  return [t.needFixes(`${names.slice(0, HEAD_FIXES).join('; ')}${more}`)];
}

function buildReport({ host, date, t, results, total, robots, matrix, robotsNotes, soft404, sitemaps, siteProblems, unknowns, fixes, fixNames, base, preview = null, pageUnknowns = [], limited = false, agents = null }) {
  const blockingCount = results.filter((r) => r.page.blocked).length;
  const errorCount = results.filter((r) => r.error).length;
  const happened = [
    `${t.checked(results.length, total)}: ${t.blocking(blockingCount)}`,
    ...(errorCount ? [t.notFetched(errorCount)] : []),
    ...(preview ? [] : [t.siteProblems(siteProblems.length)]),
    ...(unknowns.length ? [t.notChecked(unknowns.join(', '))] : []),
    ...(limited ? [t.limited] : []),
    ...(agents ? [agents.head] : []),
  ].join(' · ');
  // A blocking problem and a page that did not load always reach the head, since either
  // makes the run blocked; in a preview the page is the writer's own to fix.
  const needs = [
    ...(preview ? [] : fixesNeed(fixNames, t)),
    ...(!preview && errorCount ? [t.needNotLoaded(errorCount)] : []),
    ...(unknowns.length ? [t.couldNotCheck(unknowns.join(', '))] : []),
    ...(pageUnknowns.length ? [t.pageNotChecked(pageUnknowns.map((c) => `\`${c}\``).join(', '))] : []),
  ];

  const md = [
    `# ${host} · ${t.title} ${date}`,
    '',
    `**${t.happened}:** ${happened}`,
    '',
    `**${t.propose}:** ${fixes.length ? t.proposeSome(fixes.length) : t.proposeNone}`,
    '',
    `**${t.need}:** ${needs.length ? needs.join('; ') : t.needNone}`,
  ];
  if (fixes.length) md.push('', `## ${t.fixes}`, '', ...fixes.map((f, i) => `${i + 1}. ${f}`));

  md.push('', `## ${t.pages}`, '', ...table(t.pagesHead, pageRows(results, base, t)));

  if (preview) {
    md.push('', t.previewLine(preview));
    return { markdown: md.join('\n') + '\n', blockingCount };
  }

  md.push('', `## ${t.robots}`, '');
  if (robots.status === 'unknown') {
    md.push(robots.why === 'RATE_LIMITED' ? t.limitedSkip : t.robotsUnknown(robots.why));
    if (agents && /^5\d\d$/.test(robots.why)) md.push('', t.robotsDown);
  } else {
    if (robots.status === 'none') md.push(t.noRobots, '');
    const paths = [...new Set(matrix.map((m) => m.path))];
    const rows = [];
    for (const kind of Object.keys(t.kinds)) {
      for (const p of paths) {
        const closed = matrix.filter((m) => m.kind === kind && m.path === p && m.verdict === 'disallow').map((m) => m.token);
        rows.push([t.kinds[kind], `\`${p}\``, closed.length ? t.robotsClosed(closed.join(', ')) : t.robotsOpen]);
      }
    }
    md.push(...table(t.robotsHead, rows));
    if (robotsNotes.length) md.push('', ...robotsNotes.map((n) => `- ${n}`));
  }

  md.push('', `## ${t.soft404}`, '');
  if (soft404.verdict === 'limited') md.push(t.limitedSkip);
  else if (soft404.verdict === 'fail') md.push(t.soft404Fail);
  else if (soft404.verdict === 'pass') md.push(t.soft404Pass(soft404.why));
  else md.push(t.soft404Unknown(soft404.why));

  md.push('', `## ${t.sitemaps}`, '');
  if (!sitemaps.length) md.push(t.noSitemaps);
  else md.push(...sitemaps.map((sm) => `- \`${sm.url}\`: ${sitemapLine(sm, t)}`));

  if (agents) md.push('', ...agents.section);

  return { markdown: md.join('\n') + '\n', blockingCount };
}

// ─── The run ───

// audit.json as saved. A malformed file counts as empty; any other failure rejects.
async function readAuditState(ws) {
  try {
    return asObject(await readJson(ws, 'audit.json', null));
  } catch (err) {
    if (err.code !== 'WS_BAD_JSON') throw err;
    return {};
  }
}

// `change` gets the saved state and returns the new one, so a key it does not know stays.
async function writeAuditState(ws, change) {
  try {
    await writeJson(ws, 'audit.json', change(await readAuditState(ws)));
  } catch (err) {
    throw auditError('AUDIT_STATE_WRITE', `seo-machine: could not write audit.json: ${err.message}`);
  }
}

const sortedByUrl = (entries) => Object.fromEntries(Object.keys(entries).sort().map((url) => [url, entries[url]]));

// pages: requested URL → { date, blocked, error }, merged over earlier runs.
function withPages(state, date, results) {
  const pages = { ...asObject(state.pages) };
  for (const r of results) {
    pages[r.page.url] = { date, blocked: r.error ? [] : failingChecks(r.findings, 'hard'), error: r.error ?? null };
  }
  return { ...state, pages: sortedByUrl(pages) };
}

// agents: the last results per page, and the sample a rescan repeats when `saveSample`.
function withAgents(state, date, result, { saveSample = false } = {}) {
  if (result.status !== 'ok') return state;
  const saved = asObject(state.agents);
  return {
    ...state,
    agents: {
      ...saved,
      ...(saveSample ? { sample: result.pages.map((p) => p.url) } : {}),
      pages: sortedByUrl(mergeEntries(asObject(saved.pages), result.pages, date)),
    },
  };
}

// <date>-<kind>.md, then -2, -3 …: never overwrites an earlier report.
async function writeReport(ws, date, markdown, kind = 'audit') {
  const dir = path.join(ws, 'reports');
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n += 1) {
    const reportName = n === 1 ? `${date}-${kind}.md` : `${date}-${kind}-${n}.md`;
    const reportPath = path.join(dir, reportName);
    try {
      await writeFile(reportPath, markdown, { flag: 'wx' });
      return { reportName, reportPath };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

export async function runAudit({ site, home, env = {}, now, urls, limit = 25, seams, random = randomBytes, auditEngine = auditPage, preview, agents = false, agentsOnly = false, compare = false }) {
  if (compare && env?.SEO_MACHINE_UNATTENDED) {
    throw auditError('AUDIT_COMPARE_REFUSED', 'seo-machine: a scheduled run never sends page addresses to another service; the owner asks for the comparison in a session.');
  }
  const host = siteHost(site);
  const ws = await resolveWorkspace({ site, env, home });
  const config = await loadConfig(ws);
  const t = STRINGS[config.ui_locale ?? 'en'] ?? STRINGS.en;
  if (preview !== undefined && preview !== null) {
    const pOrigin = previewOrigin(preview);
    checkPreviewUrls(urls ?? [], config.origin);
    const distinct = new Set(urls ?? []).size;
    if (!distinct) throw auditError('AUDIT_NO_URLS', 'seo-machine: a preview audit needs at least one --url');
    if (distinct > limit) {
      throw auditError('AUDIT_PREVIEW_LIMIT', `seo-machine: ${distinct} preview URLs over the limit of ${limit}; raise --limit or split the run`);
    }
    return runPreview({ host, ws, config, t, now, urls: urls ?? [], seams, auditEngine, pOrigin });
  }
  if (agentsOnly) return runAgentsOnly({ host, ws, config, t, now, urls, limit, seams, compare });

  checkControl(auditEngine);

  const origin = config.origin;
  const base = trimSlash(origin);
  const policy = { production_origin: origin, allowed_path_prefixes: ['/'], max_body_bytes: MAX_BODY_BYTES };
  const pagePolicy = agents ? agentsPolicy(policy) : policy;
  const { inventory, surfaces, all, templateOf } = await loadTargets(ws, config, urls);

  const net = politeFetcher(seams);
  const robots = await readRobots(policy, net);
  const robotsTxt = engineRobotsTxt(robots);

  const targets = all.slice(0, limit);
  const results = [];
  // Once the site limits requests, the pages read so far are the report.
  for (const url of targets) {
    const r = await auditTarget(url, {
      policy: pagePolicy, net, engine: auditEngine, robotsTxt, reportLocale: config.ui_locale ?? null, siteNames: brandTerms(config), agents,
    });
    if (r.error === 'RATE_LIMITED') break;
    results.push(r);
  }

  const mainPath = surfacePath(inventory, surfaces);
  const matrixPaths = [...new Set(['/', ...(mainPath ? [mainPath] : [])])];
  const matrix = robots.status === 'unknown' ? [] : crawlerMatrix(robots.text, matrixPaths);
  const { problems: robotsProblems, choices } = robotsFindings(matrix, t);

  const soft404 = await probeSoft404(base, policy, net, random);
  const sitemaps = await readSitemaps({ origin, robotsTxt: robots.text, policy, net });
  const limited = net.limited;

  const siteProblems = [...robotsProblems, ...(soft404.verdict === 'fail' ? [t.soft404Fail] : [])];
  const unknowns = [
    ...(robots.status === 'unknown' && robots.why !== 'RATE_LIMITED' ? [t.unknownNames.robots] : []),
    ...(soft404.verdict === 'unknown' && soft404.why !== 'RATE_LIMITED' ? [t.unknownNames.soft404] : []),
    ...(sitemaps.some((sm) => sm.status === 'too_large') ? [t.unknownNames.sitemap] : []),
  ];
  const { items: fixes, names: fixNames } = fixItems(results, siteProblems, base, t);
  const date = isoDate(now);
  // Last of all the requests, with `limited` already read: agents never change the audit.
  const agentPart = agents
    ? await agentsForReport({ ws, host, date, locale: config.ui_locale, read: results, unread: urls?.length ? [] : all.slice(limit), templateOf, robots, policy: pagePolicy, net, compare, seams })
    : null;
  const { markdown, blockingCount } = buildReport({
    host, date, t, results, total: all.length, robots, matrix,
    robotsNotes: [...robotsProblems, ...choices], soft404, sitemaps, siteProblems, unknowns, fixes, fixNames, base, limited, agents: agentPart,
  });

  const status = blockingCount || results.some((r) => r.error) || siteProblems.length ? 'blocked' : limited ? 'limited' : 'ok';
  const { reportName, reportPath } = await writeReport(ws, date, markdown);
  // A limited audit is not a finished one: its own stage, so run keeps the audit due.
  await appendLog(ws, {
    stage: limited ? 'audit limited' : 'audit',
    message: `${t.report} reports/${reportName} · ${t.logPages} ${results.length} · ${t.logBlocking} ${blockingCount} · ${t.logSite} ${siteProblems.length}${limited ? ` · ${t.logLimited}` : ''}`,
    now,
  });
  await writeAuditState(ws, (state) => {
    const audited = withPages(state, date, results);
    return agentPart ? withAgents(audited, date, agentPart.result, { saveSample: !urls?.length }) : audited;
  });

  return {
    status,
    reportPath,
    limited,
    pages: results.map((r) => (r.error ? { ...r.page, error: r.error } : r.page)),
    site: { robots: { status: robots.status, matrix }, soft404: soft404.verdict, sitemaps: sitemaps.map(({ children, total, ...sm }) => sm) },
    ...(agentPart ? { agents: agentsOutcome(agentPart.result, agentPart.promptsPath) } : {}),
  };
}

// The rescan after a deploy: robots.txt, the pages of the last sample and the agent
// questions. Without a saved sample it walks the audit order until enough templates have
// a loaded page.
async function runAgentsOnly({ host, ws, config, t, now, urls, limit, seams, compare }) {
  const { origin } = config;
  const onSite = (url) => URL.canParse(url) && new URL(url).origin === new URL(origin).origin;
  const { sample } = asObject((await readAuditState(ws)).agents);
  const saved = Array.isArray(sample) ? sample.filter(onSite) : [];
  const chosen = [...new Set(urls?.length ? urls : saved)].slice(0, SAMPLE_PAGES);
  const { all, templateOf } = await loadTargets(ws, config, chosen);
  const policy = agentsPolicy({ production_origin: origin, allowed_path_prefixes: ['/'], max_body_bytes: MAX_BODY_BYTES });
  const net = politeFetcher(seams);
  const robots = await readRobots(policy, net);

  const read = [];
  const loaded = new Set();
  for (const url of all) {
    if (loaded.size === SAMPLE_PAGES || read.length === Math.min(limit, SAMPLE_SEARCH_PAGES)) break;
    if (loaded.has(templateOf(url))) continue;
    const { page, facts } = await readForAgents(url, { policy, net });
    if (page.error === 'RATE_LIMITED') break;
    read.push({ page, facts });
    if (facts && isLoaded(facts)) loaded.add(templateOf(url));
  }

  const locale = config.ui_locale;
  const date = isoDate(now);
  const shown = await checkAgents({ ws, read, templateOf, robots, policy, net, compare, seams })
    .catch(() => ({ result: noAgentPages('failed') }));
  const { result } = shown;
  const limited = net.limited;
  const { reportName, reportPath } = await writeReport(ws, date, agentsDocument({ host, date, locale, ...shown }), 'agents');
  await appendLog(ws, {
    stage: 'audit agents',
    message: `${t.report} reports/${reportName} · ${t.logPages} ${read.length} · ${agentsHead({ result, locale })}${limited ? ` · ${t.logLimited}` : ''}`,
    now,
  });
  if (result.status === 'ok') await writeAuditState(ws, (state) => withAgents(state, date, result));

  return {
    status: limited ? 'limited' : 'ok',
    limited,
    reportPath,
    pages: read.map((r) => r.page),
    agents: agentsOutcome(result, hasFixes(result) ? reportPath : null),
  };
}

async function runPreview({ host, ws, config, t, now, urls, seams, auditEngine, pOrigin }) {
  checkControl(auditEngine);
  const origin = config.origin;
  const base = trimSlash(origin);
  const policy = { production_origin: origin, allowed_path_prefixes: ['/'], max_body_bytes: MAX_BODY_BYTES };
  const net = politeFetcher(seams);
  const robots = await readRobots(policy, net);
  const robotsTxt = engineRobotsTxt(robots);
  const all = [...new Set(urls)];
  const loopPolicy = { ...policy, allow_loopback: true, pin_origin: pOrigin };
  const results = [];
  for (const url of all) {
    const r = await auditTarget(url, {
      policy: loopPolicy, net, engine: auditEngine, robotsTxt, fetchUrl: previewFetchUrl(url, pOrigin), reportLocale: config.ui_locale ?? null,
      siteNames: brandTerms(config),
    });
    // The preview is a gate: a hard check that could not run blocks the page.
    if (r.findings.some((f) => f.status === 'unknown' && f.severity === 'hard')) r.page.blocked = true;
    results.push(r);
  }
  const unknowns = robots.status === 'unknown' ? [t.unknownNames.robots] : [];
  const pageUnknowns = [...new Set(results.flatMap((r) => r.findings
    .filter((f) => f.status === 'unknown' && f.severity === 'hard').map((f) => f.check)))];
  const { items: fixes, names: fixNames } = fixItems(results, [], base, t);
  const date = isoDate(now);
  const { markdown, blockingCount } = buildReport({
    host, date, t, results, total: all.length, robots, matrix: [], robotsNotes: [], soft404: null, sitemaps: [],
    siteProblems: [], unknowns, fixes, fixNames, base, preview: pOrigin, pageUnknowns,
  });
  const status = blockingCount || results.some((r) => r.error) ? 'blocked' : 'ok';
  const { reportName, reportPath } = await writeReport(ws, date, markdown, 'audit-preview');
  await appendLog(ws, {
    stage: 'audit preview',
    message: `${t.report} reports/${reportName} · ${t.logPages} ${results.length} · ${t.logBlocking} ${blockingCount}`,
    now,
  });
  return {
    status,
    reportPath,
    pages: results.map((r) => (r.error ? { ...r.page, error: r.error } : r.page)),
    site: null,
  };
}

// ─── CLI ───

// 0 nothing blocks (a limited run that read pages included), 3 something blocks,
// 4 the site limited requests before a single page was read.
export function exitCode(result) {
  if (result.status === 'blocked') return 3;
  if (result.status === 'limited' && !result.pages.length) return 4;
  return 0;
}

function parseArgs(argv) {
  const { args, unknown } = parseFlags(argv, {
    values: { '--site': 'site', '--limit': 'limit', '--preview': 'preview' }, lists: { '--url': 'urls' },
    booleans: { '--no-agents': 'noAgents', '--agents-only': 'agentsOnly', '--compare': 'compare' },
  });
  return { ...args, urls: args.urls ?? [], limit: args.limit === undefined ? undefined : Number(args.limit), unknown };
}

async function main() {
  const { site, urls, limit, preview, noAgents = false, agentsOnly = false, compare = false, unknown } = parseArgs(process.argv.slice(2));
  const needsAgents = agentsOnly || compare;
  if (unknown !== undefined || !site || (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) || (preview !== undefined && !urls.length)
    || (needsAgents && (noAgents || preview !== undefined))) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const result = await runAudit({
      site,
      home: os.homedir(),
      env: process.env,
      now: new Date(),
      agents: !noAgents,
      agentsOnly,
      compare,
      ...(urls.length ? { urls } : {}),
      ...(limit ? { limit } : {}),
      ...(preview !== undefined ? { preview } : {}),
    });
    // The three head lines of an audit; of a rescan the title and the score table.
    const headLines = agentsOnly ? 6 + result.agents.pages.length : 7;
    const head = (await readFile(result.reportPath, 'utf8')).split('\n').slice(0, headLines);
    const prompts = agentsOnly ? null : result.agents?.promptsPath;
    process.stdout.write([result.reportPath, ...head, ...(prompts ? [prompts] : [])].join('\n') + '\n');
    process.exit(exitCode(result));
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
