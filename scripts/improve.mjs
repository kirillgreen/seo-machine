// Improve run: turns the latest Search Console snapshot that track saved in
// data/track-<window end>.json into candidate actions by fixed, site-relative
// rules (ctr, striking, gap, overlap, not_indexed, decay, traction), each with the numbers
// it was judged on and one suggested plan line. Pages the audit found blocked
// are listed under «audit first» instead. Writes reports/<date>-improve.md
// (never overwriting) and one log.md line. Reads local files only: no network,
// and plan.md is left to the agent. On `"mode": "basic"` in config.json it runs no
// rule and writes no page proposal: it sums the latest snapshot's non-brand impressions
// as the rules count them (each page's total minus its brand rows) and, at 300 or more,
// proposes the content system with the number and the top three non-brand queries
// (references/improve.md).

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveWorkspace, readJson, appendLog, siteHost } from './lib/workspace.mjs';
import { escapeCell, isBrand, numberFormat, pathOf } from './lib/report.mjs';
import { isIndexed } from './lib/inspection.mjs';
import { parseFlags } from './lib/args.mjs';
import { formatDate, formatRange } from './lib/dates.mjs';
import { ruPlural, enPlural } from './lib/plural.mjs';
import { hasFormats, normFormat } from './lib/strategy.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const FLOOR = 30;
const CAP = 10;
const LIVE_GRACE_DAYS = 14;
const WINDOW_DAYS = 28;
const STALE_DAYS = 10;
const TRACTION = 100;
// The absolute ctr test: a top-10 page with this many impressions (10 × the floor, so a
// few lost clicks are not noise) and a CTR under ABSOLUTE_CTR.
const ABSOLUTE_FLOOR = 10 * FLOOR;
const ABSOLUTE_CTR = 0.01;
const TOP_QUERIES = 5;
// Basic optimization: the non-brand impressions over the 28-day window that make the
// content system worth proposing, and how many queries the proposal names.
const BASIC_THRESHOLD = 300;
const BASIC_TOP = 3;
const SNAPSHOT_NAME_RE = /track-\d{4}-\d{2}-\d{2}\.json/;
const IMPROVE_LINE_RE = /^- \S+ \S+ UTC · improve · /;
const SNAPSHOT_RE = /^track-\d{4}-\d{2}-\d{2}\.json$/;
const RULES = ['ctr', 'striking', 'gap', 'overlap', 'not_indexed', 'decay', 'traction'];
const BLOCKABLE = ['ctr', 'striking', 'decay', 'traction'];
const USAGE = 'usage: node scripts/improve.mjs --site <site>';

const STRINGS = {
  ru: {
    locale: 'ru',
    title: 'что улучшить',
    happened: 'Что произошло',
    propose: 'Что предлагаю',
    need: 'Что нужно от тебя',
    proposeSome: (n) => `нашёл ${n} ${ruPlural(n, 'место', 'места', 'мест')}, где можно добрать клики: список ниже`,
    found: (n, parts) => (n ? `нашёл ${n} ${ruPlural(n, 'место', 'места', 'мест')}, где можно добрать клики: ${parts}` : 'новых мест, где можно добрать клики, не нашёл'),
    headLabels: { ctr: 'слабый сниппет', striking: 'почти в топе', gap: 'запрос без страницы', overlap: 'две страницы на запрос', not_indexed: 'не в индексе', decay: 'клики падают', traction: 'набирают показы' },
    proposeNone: 'пока ничего',
    needSome: 'решить по каждому предложению',
    needNone: 'ничего не нужно',
    total: 'кандидатов',
    labels: { ctr: 'ctr', striking: 'рядом с топом', gap: 'пробелы', overlap: 'пересечения', not_indexed: 'не в индексе', decay: 'спад', traction: 'сильные' },
    auditCount: 'сначала аудит',
    headings: {
      ctr: 'Заголовок и описание собирают мало кликов',
      striking: 'Почти в топе',
      gap: 'Запрос без своей страницы',
      overlap: 'Две страницы на один запрос',
      not_indexed: 'На сайте, но не в индексе',
      decay: 'Клики падают',
      traction: 'Страница набирает показы: рядом можно написать ещё',
    },
    auditHeading: 'Сначала аудит',
    formatsHeading: 'По форматам',
    formatsHead: { format: 'Формат', pages: 'Страниц', impressions: 'Показы', clicks: 'Клики', installs: 'Установки' },
    refreshHeading: 'Обновить стратегию',
    refresh: 'стратегию писали без карты болей и интересов и без форматов. Предлагаю обновить её: я соберу карту и предложу форматы (около получаса моей работы), а ты отметишь их вместе с кластерами. Дальше этот отчёт считает клики и установки по форматам, и масштабировать можно форматы целиком',
    needRefresh: 'решить, обновляем ли стратегию',
    tooEarly: 'рано судить — нет прошлого окна',
    more: (n) => `…и ещё ${n}`,
    noInspection: 'нет проверки',
    head: {
      page: 'Страница',
      query: 'Запрос',
      impressions: 'Показы',
      clicks: 'Клики',
      ctr: 'CTR',
      median: 'Медиана CTR',
      position: 'Позиция',
      best: 'Лучшая позиция',
      bestPage: 'Лучшая страница',
      pages: 'Страницы',
      liveAt: 'На сайте с',
      inspection: 'Проверка',
      clicksBefore: 'Клики раньше',
      change: 'Изменение',
      template: 'Тип страницы',
      topQueries: 'Главные запросы',
      test: 'Тест',
    },
    queryShare: (pct) => `запросы видны для ${pct} показов`,
    queriesHidden: 'запросы скрыты Search Console',
    nonBrand: 'без бренда',
    wholePage: 'вся страница',
    plan: {
      ctr: (p) => `${p} · переписать title и description`,
      ctrAbsolute: (p) => `${p} · переписать title и description: страница уже в топ-10, а сниппет не собирает клики`,
      ctrTemplate: (p, route) => `${p} · title и description задаёт шаблон \`${route}\` в коде или данных продукта, скилл их не правит: передать правку владельцу шаблона`,
      striking: (p) => `${p} · углубить ответ, добавить недостающий раздел, сослаться с 2–3 близких страниц`,
      strikingTemplate: (p, route) => `${p} · углубить ответ и добавить недостающий раздел: страницу собирает шаблон \`${route}\` в коде или данных продукта, скилл её не правит: передать владельцу шаблона; сослаться на неё с 2–3 близких страниц`,
      gap: (q, p) => `«${q}» · бриф новой страницы или усилить ${p}`,
      overlap: (q, paths) => `«${q}» · проверить намерения: ${paths.join(', ')}`,
      not_indexed: (p) => `${p} · выяснить причину: canonical, внутренние ссылки, качество, обход`,
      decay: (p) => `${p} · обновить страницу`,
      decayTemplate: (p, route) => `${p} · обновить страницу: её собирает шаблон \`${route}\` в коде или данных продукта, скилл её не правит: передать владельцу шаблона`,
      traction: (p) => `${p} · написать 2–3 соседние страницы того же типа под смежные задачи читателя`,
    },
    noData: 'seo-machine: нет снимка Search Console в data/ — запусти track с подключённым Search Console',
    unchanged: (name) => `нового среза нет — последний ${name}`,
    stale: (end) => `данные устарели: последний срез заканчивается ${end}`,
    basic: {
      happened: (n, min) => `базовый режим · показы без бренда ${n} из порога ${min}`,
      proposeSystem: (n, min, top) => `перейти на контент-систему: показы без бренда за 4 недели — ${n}, порог ${min}; главные запросы: ${top}`,
      stay: (n, min) => `пока ничего — сайт остаётся на базовой оптимизации: показы без бренда за 4 недели — ${n}, порог ${min}`,
      needSystem: 'решить, переходим ли на систему: тогда "mode": "system" в config.json и шаг 2 первой сессии',
      quote: (q) => `«${q}»`,
      heading: 'запросы без бренда',
      none: 'запросов без бренда нет',
      log: (n, min) => `базовый режим · показы без бренда ${n} · порог ${min}`,
      noBrandTerms: 'brand_terms в config.json пуст: в числе есть и поиски по названию продукта',
      forkLater: 'мы начали с базовой оптимизации и договорились вернуться к контент-системе на этом пороге, и сайт до него дошёл',
    },
  },
  en: {
    locale: 'en',
    title: 'what to improve',
    happened: 'What happened',
    propose: 'What I propose',
    need: 'What I need from you',
    proposeSome: (n) => `found ${n} ${enPlural(n, 'place', 'places')} where clicks can be gained: the list is below`,
    found: (n, parts) => (n ? `found ${n} ${enPlural(n, 'place', 'places')} where clicks can be gained: ${parts}` : 'no new places where clicks can be gained'),
    headLabels: { ctr: 'weak snippet', striking: 'almost in the top', gap: 'query without a page', overlap: 'two pages on a query', not_indexed: 'not indexed', decay: 'clicks falling', traction: 'gaining impressions' },
    proposeNone: 'nothing yet',
    needSome: 'a decision on each proposal',
    needNone: 'nothing',
    total: 'candidates',
    labels: { ctr: 'ctr', striking: 'striking', gap: 'gaps', overlap: 'overlaps', not_indexed: 'not indexed', decay: 'decay', traction: 'traction' },
    auditCount: 'audit first',
    headings: {
      ctr: 'Title and description earn few clicks',
      striking: 'Almost in the top',
      gap: 'A query without its own page',
      overlap: 'Two pages on one query',
      not_indexed: 'Live but not indexed',
      decay: 'Clicks are falling',
      traction: 'A page gains impressions: more can go next to it',
    },
    auditHeading: 'Audit first',
    formatsHeading: 'By format',
    formatsHead: { format: 'Format', pages: 'Pages', impressions: 'Impressions', clicks: 'Clicks', installs: 'Installs' },
    refreshHeading: 'Refresh the strategy',
    refresh: 'the strategy was written without a pain and interest map and without formats. I suggest refreshing it: I build the map and propose formats (about half an hour of my work), and you mark them with the clusters. After that this report counts clicks and installs per format, so you can scale whole formats',
    needRefresh: 'a decision on refreshing the strategy',
    tooEarly: 'too early — no earlier window',
    more: (n) => `…and ${n} more`,
    noInspection: 'not inspected',
    head: {
      page: 'Page',
      query: 'Query',
      impressions: 'Impressions',
      clicks: 'Clicks',
      ctr: 'CTR',
      median: 'Median CTR',
      position: 'Position',
      best: 'Best position',
      bestPage: 'Best page',
      pages: 'Pages',
      liveAt: 'Live since',
      inspection: 'Inspection',
      clicksBefore: 'Clicks before',
      change: 'Change',
      template: 'Page type',
      topQueries: 'Top queries',
      test: 'Test',
    },
    queryShare: (pct) => `queries visible for ${pct} of impressions`,
    queriesHidden: 'queries hidden by Search Console',
    nonBrand: 'non-brand',
    wholePage: 'whole page',
    plan: {
      ctr: (p) => `${p} · rewrite the title and description`,
      ctrAbsolute: (p) => `${p} · rewrite the title and description: the page already ranks in the top 10, but its snippet draws no clicks`,
      ctrTemplate: (p, route) => `${p} · the title and description come from the \`${route}\` template in the product's code or data, which the skill cannot edit: hand the rewrite to whoever owns the template`,
      striking: (p) => `${p} · deepen the answer, add the missing section, link to it from 2–3 related pages`,
      strikingTemplate: (p, route) => `${p} · deepen the answer and add the missing section: the page comes from the \`${route}\` template in the product's code or data, which the skill cannot edit: hand it to whoever owns the template; link to it from 2–3 related pages`,
      gap: (q, p) => `“${q}” · brief for a new page, or strengthen ${p}`,
      overlap: (q, paths) => `“${q}” · check intents: ${paths.join(', ')}`,
      not_indexed: (p) => `${p} · find the cause: canonical, internal links, quality, crawl`,
      decay: (p) => `${p} · refresh the page`,
      decayTemplate: (p, route) => `${p} · refresh the page: it comes from the \`${route}\` template in the product's code or data, which the skill cannot edit: hand it to whoever owns the template`,
      traction: (p) => `${p} · write 2–3 sibling pages of the same type for neighbouring reader tasks`,
    },
    noData: 'seo-machine: no Search Console snapshot in data/ — run track with Search Console connected',
    unchanged: (name) => `no new snapshot — latest ${name}`,
    stale: (end) => `stale data: the latest snapshot ends ${end}`,
    basic: {
      happened: (n, min) => `basic mode · non-brand impressions ${n} of the ${min} threshold`,
      proposeSystem: (n, min, top) => `move to the content system: non-brand impressions over 4 weeks — ${n}, threshold ${min}; top queries: ${top}`,
      stay: (n, min) => `nothing yet — the site stays on basic optimization: non-brand impressions over 4 weeks — ${n}, threshold ${min}`,
      needSystem: 'decide whether to move to the system: then "mode": "system" in config.json and Stop 2 of the first session',
      quote: (q) => `“${q}”`,
      heading: 'non-brand queries',
      none: 'no non-brand queries',
      log: (n, min) => `basic mode · non-brand impressions ${n} · threshold ${min}`,
      noBrandTerms: 'brand_terms in config.json is empty: the number includes searches for the product\'s name',
      forkLater: 'we started with basic optimization and agreed to return to the content system at this threshold, and the site has reached it',
    },
  },
};

function improveError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ─── Snapshots ───

async function readSnapshot(dir, name) {
  const text = await readFile(path.join(dir, name), 'utf8');
  let snap;
  try {
    snap = JSON.parse(text);
  } catch (err) {
    throw improveError('IMPROVE_BAD_DATA', `seo-machine: snapshot data/${name} does not parse: ${err.message}`);
  }
  if (!snap?.window?.start || !snap.window.end || !Array.isArray(snap.pages) || !Array.isArray(snap.page_queries)) {
    throw improveError('IMPROVE_BAD_DATA', `seo-machine: snapshot data/${name} lacks window, pages or page_queries`);
  }
  return snap;
}

const windowDays = (w) => Math.round((Date.parse(w.end) - Date.parse(w.start)) / DAY_MS) + 1;

// The latest 28-day snapshot, and the latest 28-day one that ends before it starts
// (or null). A snapshot's name carries its window end, as track writes it.
async function loadSnapshots(ws, t) {
  const dir = path.join(ws, 'data');
  let names;
  try {
    names = (await readdir(dir)).filter((n) => SNAPSHOT_RE.test(n)).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    names = [];
  }
  const snaps = [];
  for (const name of names) {
    const snap = await readSnapshot(dir, name);
    if (windowDays(snap.window) === WINDOW_DAYS) snaps.push({ name, snap });
  }
  if (!snaps.length) throw improveError('IMPROVE_NO_DATA', t.noData);
  const { name: latestName, snap: latest } = snaps.at(-1);
  const endOf = (name) => name.slice('track-'.length, -'.json'.length);
  const earlier = snaps.slice(0, -1).filter((s) => endOf(s.name) < latest.window.start);
  const before = earlier.length ? earlier.at(-1).snap : null;
  return { latest, latestName, before };
}

// ─── Rules: pure functions over the snapshots, pages.json and audit.json ───

// A page the skill can edit: a surface page (it has a content file) or a machine page.
const isEditable = (row) => Boolean(row && (row.surface === true || row.source === 'machine'));

// A content page is a page in pages.json that is editable or whose path fits a route of an
// inventory.json surface with at least one literal segment: a page the product generates
// from its own data on that template (surface: false) still shows how the template does in
// search. A route of placeholders only (`/<slug>`) fits every page of its depth, `/pricing`
// and `/login` included, so it makes no page content by itself.
function contentTest({ inventory, surfaces }) {
  return (url) => {
    const row = inventory.get(url);
    return Boolean(row) && (isEditable(row) || routeOf(url, surfaces, { literalOnly: true }) !== null);
  };
}

function band(position) {
  if (position >= 1 && position <= 3) return 0;
  if (position > 3 && position <= 6) return 1;
  if (position > 6 && position <= 10) return 2;
  return null;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const pageNumbers = (r) => ({ impressions: r.impressions, clicks: r.clicks, ctr: r.ctr, position: r.position });

// A page's query rows split into brand and non-brand.
function queryRowsOf(latest, brandTerms) {
  const byUrl = new Map();
  for (const r of latest.page_queries) {
    if (!byUrl.has(r.url)) byUrl.set(r.url, { all: [], brand: [], nonBrand: [] });
    const entry = byUrl.get(r.url);
    entry.all.push(r);
    entry[isBrand(r.query, brandTerms) ? 'brand' : 'nonBrand'].push(r);
  }
  return (url) => byUrl.get(url) ?? { all: [], brand: [], nonBrand: [] };
}

const sumOf = (rows, key) => rows.reduce((s, r) => s + r[key], 0);

// Search Console hides rare queries, so a page's query rows cover only part of its
// impressions; the hidden ones are long-tail and almost never the brand. Non-brand
// impressions and clicks are the page total (its page row, or the sum of its query rows
// when that is larger or the row is missing) minus its brand rows.
function nonBrandTotals(pageRow, rows) {
  const total = (key) => Math.max(pageRow?.[key] ?? 0, sumOf(rows.all, key));
  const impressions = total('impressions') - sumOf(rows.brand, 'impressions');
  const clicks = total('clicks') - sumOf(rows.brand, 'clicks');
  return { impressions, clicks, ctr: impressions > 0 ? clicks / impressions : 0 };
}

// Two tests per top-10 content page, both on its non-brand numbers. `median`: at least
// FLOOR non-brand impressions and a non-brand CTR under half its position band's median
// (the median of the page CTRs of every page at the floor in the band; a band needs 3).
// `absolute`: ABSOLUTE_FLOOR non-brand impressions or more and a non-brand CTR under
// ABSOLUTE_CTR, for a young site whose band median is 0 because most pages have no
// clicks yet. Brand rows come off as in traction: brand clicks would hide a dead
// snippet, brand impressions would make one. When both hold, the candidate says `median`.
function ctrRule(ctx) {
  const { latest, isContent } = ctx;
  const rowsOf = queryRowsOf(latest, ctx.brandTerms);
  const banded = latest.pages.filter((r) => r.impressions >= FLOOR && band(r.position) !== null);
  const out = [];
  for (const b of [0, 1, 2]) {
    const rows = banded.filter((r) => band(r.position) === b);
    const m = rows.length >= 3 ? median(rows.map((r) => r.ctr)) : null;
    for (const r of rows) {
      if (!isContent(r.url)) continue;
      const nonBrand = nonBrandTotals(r, rowsOf(r.url));
      const test =
        m !== null && nonBrand.impressions >= FLOOR && nonBrand.ctr < m / 2 ? 'median' : nonBrand.impressions >= ABSOLUTE_FLOOR && nonBrand.ctr < ABSOLUTE_CTR ? 'absolute' : null;
      if (!test) continue;
      out.push({ subject: r.url, numbers: { ...pageNumbers(r), median: m, test, non_brand: nonBrand, ...editNumbers(ctx, r.url) } });
    }
  }
  return out;
}

// Whether the skill can edit the page, and the route it fits (null when none): a page it
// cannot edit gets a plan line that hands the change to whoever owns the template.
const editNumbers = ({ inventory, surfaces }, url) => ({ editable: isEditable(inventory.get(url)), template: routeOf(url, surfaces) });

function strikingRule(ctx) {
  return ctx.latest.pages
    .filter((r) => ctx.isContent(r.url) && r.impressions >= FLOOR && r.position >= 8 && r.position <= 20)
    .map((r) => ({ subject: r.url, numbers: { ...pageNumbers(r), ...editNumbers(ctx, r.url) } }));
}

// Non-brand queries of the snapshot with their rows and summed impressions.
function nonBrandQueries({ latest, brandTerms }) {
  const groups = new Map();
  for (const r of latest.page_queries) {
    if (isBrand(r.query, brandTerms)) continue;
    if (!groups.has(r.query)) groups.set(r.query, []);
    groups.get(r.query).push(r);
  }
  return [...groups].map(([query, rows]) => ({ query, rows, impressions: rows.reduce((s, r) => s + r.impressions, 0) }));
}

// The best row is the page of ours that ranks highest for the query (on a tie,
// the one shown more often). It is often a product or catalog page, so the
// agent can weigh a new page against strengthening that one.
function bestRow(rows) {
  return rows.reduce((best, r) =>
    r.position < best.position || (r.position === best.position && (r.impressions > best.impressions || (r.impressions === best.impressions && byText(r.url, best.url) < 0)))
      ? r
      : best,
  );
}

function gapRule(ctx) {
  return nonBrandQueries(ctx)
    .filter(({ rows, impressions }) => impressions >= FLOOR && !rows.some((r) => ctx.isContent(r.url)))
    .map(({ query, rows, impressions }) => {
      const best = bestRow(rows);
      return { subject: query, numbers: { impressions, position: best.position, page: best.url } };
    })
    .filter((c) => c.numbers.position > 10);
}

function overlapRule(ctx) {
  const out = [];
  for (const { query, rows, impressions } of nonBrandQueries(ctx)) {
    const qualifying = rows.filter((r) => r.impressions >= 10 && r.impressions / impressions >= 0.2);
    if (qualifying.length < 2 || !qualifying.some((r) => ctx.isContent(r.url))) continue;
    const pages = qualifying
      .map((r) => ({ url: r.url, impressions: r.impressions }))
      .sort((a, b) => b.impressions - a.impressions || byText(a.url, b.url));
    out.push({ subject: query, numbers: { impressions, pages } });
  }
  return out;
}

function notIndexedRule({ latest, inventory, now }) {
  const impressions = new Map(latest.pages.map((r) => [r.url, r.impressions]));
  return [...inventory.values()]
    .filter((p) => p.source === 'machine' && p.state === 'live' && p.live?.at)
    .filter((p) => now.getTime() - Date.parse(p.live.at) > LIVE_GRACE_DAYS * DAY_MS)
    .filter((p) => !(p.receipts?.inspection && isIndexed(p.receipts.inspection)))
    .map((p) => ({
      subject: p.url,
      numbers: { impressions: impressions.get(p.url) ?? 0, live_at: p.live.at, coverage: p.receipts?.inspection?.coverageState ?? null },
    }));
}

function decayRule(ctx) {
  const latestRows = new Map(ctx.latest.pages.map((r) => [r.url, r]));
  return ctx.before.pages
    .filter((r) => ctx.isContent(r.url) && r.clicks >= 10)
    .map((r) => {
      const current = latestRows.get(r.url);
      const clicks = current?.clicks ?? 0;
      const numbers = { impressions: current?.impressions ?? 0, clicks_before: r.clicks, clicks, change: (clicks - r.clicks) / r.clicks };
      return { subject: r.url, numbers: { ...numbers, ...editNumbers(ctx, r.url) } };
    })
    .filter((c) => c.numbers.change <= -0.3);
}

const safeDecode = (segment) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};
// inventory.mjs writes a placeholder as a whole `<name>` segment (`<slug>`, `<locale>`,
// `<field>`); any other segment, `<3` included, is a decoded literal.
const isPlaceholder = (segment) => /^<[^<>/]+>$/.test(segment);

// The route of an inventory.json page surface that the URL's path fits segment by
// segment (a placeholder fits any one segment), or null. Routes hold decoded literals,
// as inventory.mjs writes them, so the path is decoded too; its raw form still matches a
// route written encoded. When several fit, the one with more literal segments wins, then
// plain string order. `literalOnly` skips routes made of placeholders only.
function routeOf(url, surfaces, { literalOnly = false } = {}) {
  const segments = (p) => p.split('/').filter(Boolean);
  const raw = segments(pathOf(url));
  const parts = raw.map(safeDecode);
  const literals = (route) => segments(route).filter((s) => !isPlaceholder(s)).length;
  const fitting = (Array.isArray(surfaces) ? surfaces : [])
    .flatMap((s) => (Array.isArray(s?.routes) ? s.routes : []))
    .filter((r) => typeof r === 'string' && r.startsWith('/'))
    .filter((r) => !literalOnly || literals(r) > 0)
    .filter((r) => {
      const want = segments(r);
      return want.length === parts.length && want.every((s, i) => isPlaceholder(s) || s === parts[i] || s === raw[i]);
    })
    .sort((a, b) => literals(b) - literals(a) || byText(a, b));
  return fitting[0] ?? null;
}

// A content page with TRACTION non-brand impressions or more: its page type found demand,
// so siblings of that type are worth writing. Non-brand impressions and clicks are the
// page total minus its brand rows (nonBrandTotals). The position is the
// impressions-weighted position of the non-brand rows when they cover at least half of
// the non-brand impressions (position_source 'queries'); otherwise the page row's, which
// still mixes in the brand rows (position_source 'page'). The top non-brand queries come
// from the rows, with query_share: the part of the non-brand impressions they cover.
function tractionRule({ latest, surfaces, brandTerms, isContent }) {
  const pageRows = new Map(latest.pages.map((r) => [r.url, r]));
  const rowsOf = queryRowsOf(latest, brandTerms);
  const out = [];
  for (const url of new Set([...pageRows.keys(), ...latest.page_queries.map((r) => r.url)])) {
    if (!isContent(url)) continue;
    const pageRow = pageRows.get(url);
    const rows = rowsOf(url);
    const nonBrand = rows.nonBrand;
    const totals = nonBrandTotals(pageRow, rows);
    const { impressions } = totals;
    if (impressions < TRACTION) continue;
    const visible = sumOf(nonBrand, 'impressions');
    const fromQueries = visible > 0 && (!pageRow || visible / impressions >= 0.5);
    const queries = [...nonBrand]
      .sort((a, b) => b.impressions - a.impressions || byText(a.query, b.query))
      .slice(0, TOP_QUERIES)
      .map((r) => ({ query: r.query, impressions: r.impressions, clicks: r.clicks, position: r.position }));
    out.push({
      subject: url,
      numbers: {
        impressions,
        clicks: totals.clicks,
        position: fromQueries ? nonBrand.reduce((s, r) => s + r.position * r.impressions, 0) / visible : pageRow.position,
        position_source: fromQueries ? 'queries' : 'page',
        template: routeOf(url, surfaces),
        queries,
        query_share: visible / impressions,
      },
    });
  }
  return out;
}

const RULE_FNS = { ctr: ctrRule, striking: strikingRule, gap: gapRule, overlap: overlapRule, not_indexed: notIndexedRule, traction: tractionRule };

function blockedCodes(audit, url) {
  const pages = audit?.pages;
  const entry = pages && Object.hasOwn(pages, url) ? pages[url] : null;
  return Array.isArray(entry?.blocked) && entry.blocked.length ? entry.blocked : null;
}

const rank = (a, b) => b.numbers.impressions - a.numbers.impressions || byText(a.subject, b.subject);

// Every rule's ranked candidates (uncapped), whether decay could be judged, and the audit-first list.
function findCandidates(input) {
  const ctx = { ...input, isContent: contentTest(input) };
  const found = {};
  for (const rule of RULES) {
    if (rule === 'decay' && !ctx.before) found.decay = [];
    else found[rule] = (rule === 'decay' ? decayRule : RULE_FNS[rule])(ctx).map((c) => ({ rule, ...c }));
  }
  const auditFirst = new Map();
  for (const rule of BLOCKABLE) {
    found[rule] = found[rule].filter((c) => {
      const codes = blockedCodes(ctx.audit, c.subject);
      if (codes && !auditFirst.has(c.subject)) auditFirst.set(c.subject, { codes, impressions: c.numbers.impressions });
      return !codes;
    });
  }
  for (const rule of RULES) found[rule].sort(rank);
  const audit_first = [...auditFirst]
    .sort(([ua, a], [ub, b]) => b.impressions - a.impressions || byText(ua, ub))
    .map(([subject, { codes }]) => ({ rule: 'audit_first', subject, blocked: codes }));
  return { found, audit_first };
}

// ─── Report ───

function table(head, rows) {
  const line = (cells) => `| ${cells.map(escapeCell).join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)];
}

function ruleTable(rule, list, { t, f }) {
  const h = t.head;
  const pct = (v) => f.pct(v, 1);
  const n = (c) => c.numbers;
  switch (rule) {
    case 'ctr':
      return table(
        [h.page, h.impressions, h.clicks, h.ctr, h.median, h.position, h.test],
        list.map((c) => [
          pathOf(c.subject),
          f.int(n(c).impressions),
          f.int(n(c).clicks),
          pct(n(c).ctr),
          n(c).median === null ? '—' : pct(n(c).median),
          f.dec(n(c).position),
          n(c).test === 'absolute' && n(c).non_brand.impressions !== n(c).impressions
            ? `absolute (${t.nonBrand}: ${f.int(n(c).non_brand.impressions)} · ${pct(n(c).non_brand.ctr)})`
            : n(c).test,
        ]),
      );
    case 'striking':
      return table(
        [h.page, h.impressions, h.clicks, h.ctr, h.position],
        list.map((c) => [pathOf(c.subject), f.int(n(c).impressions), f.int(n(c).clicks), pct(n(c).ctr), f.dec(n(c).position)]),
      );
    case 'gap':
      return table(
        [h.query, h.impressions, h.best, h.bestPage],
        list.map((c) => [c.subject, f.int(n(c).impressions), f.dec(n(c).position), pathOf(n(c).page)]),
      );
    case 'overlap':
      return table(
        [h.query, h.impressions, h.pages],
        list.map((c) => [c.subject, f.int(n(c).impressions), n(c).pages.map((p) => `${pathOf(p.url)} ${f.int(p.impressions)}`).join(' · ')]),
      );
    case 'not_indexed':
      return table(
        [h.page, h.impressions, h.liveAt, h.inspection],
        list.map((c) => [pathOf(c.subject), f.int(n(c).impressions), n(c).live_at.slice(0, 10), n(c).coverage ?? t.noInspection]),
      );
    case 'decay':
      return table(
        [h.page, h.clicksBefore, h.clicks, h.change, h.impressions],
        list.map((c) => [pathOf(c.subject), f.int(n(c).clicks_before), f.int(n(c).clicks), f.pct(n(c).change, 0), f.int(n(c).impressions)]),
      );
    case 'traction':
      return table(
        [h.page, h.template, h.impressions, h.clicks, h.position, h.topQueries],
        list.map((c) => [
          pathOf(c.subject),
          // In backticks, so a renderer never takes `<topic>` for an HTML tag.
          n(c).template ? `\`${n(c).template}\`` : '—',
          f.int(n(c).impressions),
          f.int(n(c).clicks),
          n(c).position_source === 'page' ? `${f.dec(n(c).position)} (${t.wholePage})` : f.dec(n(c).position),
          n(c).queries.length
            ? `${n(c).queries.map((q) => `${q.query} ${f.int(q.impressions)}`).join(' · ')} (${t.queryShare(f.pct(n(c).query_share, 0))})`
            : t.queriesHidden,
        ]),
      );
  }
}

function countsLine(counts, t) {
  const total = RULES.reduce((s, r) => s + counts[r], 0);
  return [`${t.total} ${total}`, ...RULES.map((r) => `${t.labels[r]} ${counts[r]}`)].join(' · ');
}

// The head says what was found in words: the places by kind, no rule codes.
function foundLine(counts, t) {
  const total = RULES.reduce((s, r) => s + counts[r], 0);
  return t.found(total, RULES.filter((r) => counts[r]).map((r) => `${t.headLabels[r]} ${counts[r]}`).join(', '));
}

// The live and indexed pages whose pages.json row names a format, summed per format from the
// latest snapshot: pages, impressions, clicks and, when the snapshot has them, App Store
// installs. An open PR or a dropped page is no page of its format yet. Most clicks first,
// then impressions, then the name. Empty when no such row names a format.
function byFormat(latest, inventory) {
  const rows = new Map(latest.pages.map((r) => [r.url, r]));
  const installs = latest.installs ? new Map(latest.installs.pages.map((r) => [r.url, r.first_time_downloads ?? 0])) : null;
  const groups = new Map();
  for (const p of inventory.values()) {
    if (typeof p.format !== 'string' || !p.format.trim() || !['live', 'indexed'].includes(p.state)) continue;
    const key = normFormat(p.format);
    if (!groups.has(key)) groups.set(key, { format: p.format.trim(), pages: 0, impressions: 0, clicks: 0, installs: installs ? 0 : null });
    const g = groups.get(key);
    const r = rows.get(p.url);
    g.pages += 1;
    g.impressions += r?.impressions ?? 0;
    g.clicks += r?.clicks ?? 0;
    if (installs) g.installs += installs.get(p.url) ?? 0;
  }
  return [...groups.values()].sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || byText(a.format, b.format));
}

function buildReport({ host, latest, kept, counts, auditFirst, hasBefore, stale, uiLocale, formats = [], refresh = false, t, f }) {
  const total = RULES.reduce((s, r) => s + counts[r], 0);
  const audit = auditFirst.length ? ` · ${t.auditCount} ${auditFirst.length}` : '';
  const end = formatDate(latest.window.end, uiLocale);
  const md = [
    `# ${host} · ${t.title} · ${end}`,
    '',
    `**${t.happened}:** ${formatRange(latest.window.start, latest.window.end, uiLocale)}: ${foundLine(counts, t)}${audit}${stale ? ` · ${t.stale(end)}` : ''}`,
    '',
    `**${t.propose}:** ${total ? t.proposeSome(total) : t.proposeNone}`,
    '',
    `**${t.need}:** ${[...(total ? [t.needSome] : []), ...(refresh ? [t.needRefresh] : [])].join(' · ') || t.needNone}`,
  ];
  if (auditFirst.length) {
    md.push('', `## ${t.auditHeading}`, '', ...auditFirst.map((a) => `- ${pathOf(a.subject)} — ${a.blocked.join(', ')}`));
  }
  // A rule with nothing found has no section; decay without an earlier window says it is too early.
  for (const rule of RULES) {
    const list = kept[rule];
    const early = rule === 'decay' && !hasBefore;
    if (!early && !list.length) continue;
    md.push('', `## ${t.headings[rule]}`, '');
    if (early) md.push(t.tooEarly);
    else {
      md.push(...ruleTable(rule, list, { t, f }));
      if (counts[rule] > list.length) md.push('', t.more(counts[rule] - list.length));
      md.push('', ...list.map((c) => `- ${c.plan}`));
    }
  }
  if (formats.length) {
    const h = t.formatsHead;
    const withInstalls = formats[0].installs !== null;
    md.push('', `## ${t.formatsHeading}`, '', ...table(
      [h.format, h.pages, h.impressions, h.clicks, ...(withInstalls ? [h.installs] : [])],
      formats.map((g) => [g.format, f.int(g.pages), f.int(g.impressions), f.int(g.clicks), ...(withInstalls ? [f.int(g.installs)] : [])]),
    ));
  }
  if (refresh) md.push('', `## ${t.refreshHeading}`, '', t.refresh);
  return md.join('\n') + '\n';
}

// The one number a basic site watches: the latest snapshot's non-brand impressions as the
// rules count them (nonBrandTotals per page: the larger of the page row and the sum of its
// query rows, minus its brand rows, so queries Search Console hides count), and the top
// non-brand queries by impressions summed over pages, ties by query.
function basicNumbers(latest, brandTerms) {
  const pageRows = new Map(latest.pages.map((r) => [r.url, r]));
  const rowsOf = queryRowsOf(latest, brandTerms);
  let impressions = 0;
  for (const url of new Set([...pageRows.keys(), ...latest.page_queries.map((r) => r.url)])) {
    impressions += nonBrandTotals(pageRows.get(url), rowsOf(url)).impressions;
  }
  const queries = nonBrandQueries({ latest, brandTerms }).sort((a, b) => b.impressions - a.impressions || byText(a.query, b.query));
  return {
    impressions,
    threshold: BASIC_THRESHOLD,
    proposeSystem: impressions >= BASIC_THRESHOLD,
    top: queries.slice(0, BASIC_TOP).map(({ query, impressions: n }) => ({ query, impressions: n })),
  };
}

function buildBasicReport({ host, latest, basic, stale, noBrandTerms, forkLater, t, f }) {
  const b = t.basic;
  const n = f.int(basic.impressions);
  const min = f.int(basic.threshold);
  const top = basic.top.map((q) => `${b.quote(q.query)} ${f.int(q.impressions)}`).join(' · ');
  const md = [
    `# ${host} · ${t.title} · ${formatDate(latest.window.end, t.locale)}`,
    '',
    `**${t.happened}:** ${formatRange(latest.window.start, latest.window.end, t.locale)}: ${b.happened(n, min)}${stale ? ` · ${t.stale(formatDate(latest.window.end, t.locale))}` : ''}${noBrandTerms ? ` · ${b.noBrandTerms}` : ''}`,
    '',
    `**${t.propose}:** ${basic.proposeSystem ? `${b.proposeSystem(n, min, top)}${forkLater ? ` · ${b.forkLater}` : ''}` : b.stay(n, min)}`,
    '',
    `**${t.need}:** ${basic.proposeSystem ? b.needSystem : t.needNone}`,
    '',
    `## ${b.heading}`,
    '',
  ];
  if (!basic.top.length) md.push(b.none);
  else md.push(...table([t.head.query, t.head.impressions], basic.top.map((q) => [q.query, f.int(q.impressions)])));
  return md.join('\n') + '\n';
}

// Writes reports/<date>-improve.md, or -2, -3 … when taken; never overwrites.
async function writeReport(ws, date, markdown) {
  const dir = path.join(ws, 'reports');
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const file = path.join(dir, `${date}-improve${n === 1 ? '' : `-${n}`}.md`);
    try {
      await writeFile(file, markdown, { flag: 'wx' });
      return file;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

function planLine(c, t) {
  if (c.rule === 'gap') return t.plan.gap(c.subject, pathOf(c.numbers.page));
  if (c.rule === 'overlap') return t.plan.overlap(c.subject, c.numbers.pages.map((p) => pathOf(p.url)));
  if (['ctr', 'striking', 'decay'].includes(c.rule) && !c.numbers.editable) return t.plan[`${c.rule}Template`](pathOf(c.subject), c.numbers.template);
  if (c.rule === 'ctr' && c.numbers.test === 'absolute') return t.plan.ctrAbsolute(pathOf(c.subject));
  return t.plan[c.rule](pathOf(c.subject));
}

// The snapshot named in the newest improve log line that names one, or null.
async function lastImprovedSnapshot(ws) {
  let text = '';
  try {
    text = await readFile(path.join(ws, 'log.md'), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const named = text
    .split('\n')
    .filter((l) => IMPROVE_LINE_RE.test(l))
    .map((l) => l.match(SNAPSHOT_NAME_RE)?.[0])
    .filter(Boolean);
  return named.at(-1) ?? null;
}

const utcDay = (date) => Date.parse(date.toISOString().slice(0, 10));

export async function runImprove({ site, home, env = {}, now, print = () => {} }) {
  const host = siteHost(site);
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw improveError('IMPROVE_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);

  const uiLocale = STRINGS[config.ui_locale] ? config.ui_locale : 'en';
  const t = STRINGS[uiLocale];
  const { latest, latestName, before } = await loadSnapshots(ws, t);
  if ((await lastImprovedSnapshot(ws)) === latestName) {
    const message = t.unchanged(latestName);
    print(message);
    await appendLog(ws, { stage: 'improve', message, now });
    return { unchanged: true, snapshot: latestName };
  }
  const stale = (utcDay(now) - Date.parse(latest.window.end)) / DAY_MS > STALE_DAYS;
  if (config.mode === 'basic') {
    const brandTerms = (config.brand_terms ?? []).filter((term) => typeof term === 'string' && term.trim());
    const basic = basicNumbers(latest, brandTerms);
    // fork_note "system_later": the fork chose basic first and the system at this threshold.
    const markdown = buildBasicReport({
      host, latest, basic, stale, noBrandTerms: !brandTerms.length, forkLater: config.fork_note === 'system_later', t, f: numberFormat(uiLocale),
    });
    const reportPath = await writeReport(ws, now.toISOString().slice(0, 10), markdown);
    await appendLog(ws, { stage: 'improve', message: `${t.basic.log(basic.impressions, basic.threshold)} · ${latestName}`, now });
    return { reportPath, basic };
  }
  const inventory = new Map((await readJson(ws, 'pages.json', { pages: [] })).pages.map((p) => [p.url, p]));
  // inventory.json's surfaces name each page type's route; without it the type is unknown.
  let surfaces = [];
  try {
    surfaces = (await readJson(ws, 'inventory.json', null))?.surfaces ?? [];
  } catch {
    surfaces = [];
  }
  // audit.json as track reads it: ignored when it does not parse.
  let audit = null;
  try {
    audit = await readJson(ws, 'audit.json', null);
  } catch {
    audit = null;
  }

  const { found, audit_first } = findCandidates({ latest, before, inventory, surfaces, audit, brandTerms: config.brand_terms ?? [], now });
  const counts = {};
  const candidates = {};
  for (const rule of RULES) {
    counts[rule] = found[rule].length;
    candidates[rule] = found[rule].slice(0, CAP).map((c) => ({ ...c, plan: planLine(c, t) }));
  }
  candidates.audit_first = audit_first;

  // A STRATEGY.md that predates formats: the refresh is proposed (references/improve.md).
  const strategy = await readFile(path.join(ws, 'STRATEGY.md'), 'utf8').catch(() => null);
  const formats = byFormat(latest, inventory);
  const markdown = buildReport({
    host,
    latest,
    formats,
    refresh: strategy !== null && !hasFormats(strategy),
    kept: candidates,
    counts,
    auditFirst: audit_first,
    hasBefore: Boolean(before),
    stale,
    t,
    uiLocale,
    f: numberFormat(uiLocale),
  });
  const reportPath = await writeReport(ws, now.toISOString().slice(0, 10), markdown);
  await appendLog(ws, { stage: 'improve', message: `${countsLine(counts, t)} · ${latestName}`, now });

  return { reportPath, candidates, formats };
}

async function main() {
  const { args: { site }, unknown } = parseFlags(process.argv.slice(2), { values: { '--site': 'site' } });
  if (unknown !== undefined || !site) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const print = (line) => process.stdout.write(`${line}\n`);
    const result = await runImprove({ site, home: os.homedir(), env: process.env, now: new Date(), print });
    if (result.unchanged) process.exit(0);
    const head = (await readFile(result.reportPath, 'utf8')).split('\n').filter((l) => l.startsWith('**')).slice(0, 3);
    process.stdout.write([result.reportPath, ...head].join('\n') + '\n');
    process.exit(0);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
