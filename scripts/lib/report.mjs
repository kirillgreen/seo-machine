// Track report builder: turns Search Console data, the page inventory, App Store
// installs per page and conversion counts into a localized Markdown report — summary,
// actions, content state, top pages, queries, conversions. Pure function: no I/O, no clock.

import { ruPlural } from './plural.mjs';
import { formatDate, formatRange } from './dates.mjs';
import { submittedReceipt } from './submitted.mjs';

const QUERY_LIMIT = 10;
const CONTENT_LIMIT = 30;

const STRINGS = {
  ru: {
    title: (range) => `поиск за ${range}`,
    happened: 'Что произошло',
    propose: 'Что предлагаю',
    need: 'Что нужно от тебя',
    proposeNone: 'пока ничего',
    proposeSome: (n) => `${n} ${ruPlural(n, 'действие', 'действия', 'действий')} — см. «Действия»`,
    needNone: 'ничего не нужно',
    totals: (imp, clicks, brand) => `показы ${imp} · клики ${clicks} · с названием продукта ${brand}`,
    brandShare: (pct) => `${pct} показов`,
    submitted: (date) => `отправлено ${date}, ещё не в индексе`,
    noData: 'нет данных',
    notConnected: 'нет данных — не подключено',
    gscError: (reason) => `ошибка — Search Console: ${reason}`,
    incomplete: (date) => ` (дни с ${date} ещё неполные)`,
    actions: 'Действия',
    content: 'Контент',
    topPages: 'Топ страниц',
    queries: 'Запросы',
    conversions: 'Конверсии',
    contentHead: ['Страница', 'Показы', 'Клики', 'CTR', 'Позиция', 'Состояние'],
    topHead: ['Страница', 'Показы', 'Клики', 'CTR', 'Позиция'],
    queryHead: ['Запрос', 'Страница', 'Показы', 'Клики', 'С названием'],
    convHead: ['Ref', 'Клики CTA', 'Регистрации'],
    noSignups: 'за период нет регистраций с ref seo-…',
    source: (files) => `источник: ${files}`,
    undated: 'в файле нет дат — посчитано за всё время',
    skipped: (n) => `пропущено строк: ${n}`,
    enough: 'достаточно данных',
    early: (n, min) => `рано судить — ${n} из ${min} показов`,
    morePages: (n) => `…и ещё ${n} ${ruPlural(n, 'страница', 'страницы', 'страниц')} с показами`,
    closed: (d) => `закрыта от индексации (аудит ${d})`,
    blocks: (codes, d) => `блокирует индексацию — ${codes.join(', ')} (аудит ${d})`,
    loadError: (e, d) => `не загрузилась при аудите (${e}) ${d}`,
    moreContent: (n, m) => {
      const head = `…и ещё ${n} ${ruPlural(n, 'страница', 'страницы', 'страниц')} контента`;
      if (m === null) return head;
      return m ? `${head} — у ${m} есть показы` : `${head} без показов`;
    },
    auditNote: (k, a) => {
      const checked = ruPlural(a, 'проверенной страницы', 'проверенных страниц', 'проверенных страниц');
      return `аудит: ${k} из ${a} ${checked} контента ${ruPlural(k, 'закрыта', 'закрыты', 'закрыты')} от индексации`;
    },
    noPages: 'нет страниц с показами',
    noQueries: 'нет запросов',
    brand: 'да',
    percentSep: ' ',
    installsHead: 'Установки',
    installsPending: 'данные появятся через 1–2 дня после подключения',
    installsHidden: 'меньше 5 — Apple не показывает',
    installsUntracked: 'не отслеживается',
    installsUnlinked: 'ещё не связана с App Store',
    installsError: 'ошибка — App Store Connect',
    installsPartial: 'часть данных App Store Connect не загрузилась, поэтому установки за этот период могут быть меньше настоящих; следующий отчёт загрузит их снова',
    installsGaps: (days) => `App Store Connect не прислал данных за ${days}, поэтому установки за эти дни не посчитаны`,
    installsNoise: (range) => `установки — первые загрузки приложения по ссылке со страницы за ${range}; Apple не показывает число меньше 5 и добавляет в отчёты шум, поэтому небольшие числа приблизительны`,
    installsShare: (pages, app) => `со страниц ${pages} из ${app} первых загрузок приложения за этот период`,
  },
  en: {
    title: (range) => `search, ${range}`,
    happened: 'What happened',
    propose: 'What I propose',
    need: 'What I need from you',
    proposeNone: 'nothing yet',
    proposeSome: (n) => `${n} ${n === 1 ? 'action' : 'actions'} — see “Actions”`,
    needNone: 'nothing',
    totals: (imp, clicks, brand) => `impressions ${imp} · clicks ${clicks} · with the product's name ${brand}`,
    brandShare: (pct) => `${pct} of impressions`,
    submitted: (date) => `submitted ${date}, not indexed yet`,
    noData: 'no data',
    notConnected: 'no data — not connected',
    gscError: (reason) => `error — Search Console: ${reason}`,
    incomplete: (date) => ` (days from ${date} still incomplete)`,
    actions: 'Actions',
    content: 'Content',
    topPages: 'Top pages',
    queries: 'Queries',
    conversions: 'Conversions',
    contentHead: ['Page', 'Impressions', 'Clicks', 'CTR', 'Position', 'State'],
    topHead: ['Page', 'Impressions', 'Clicks', 'CTR', 'Position'],
    queryHead: ['Query', 'Page', 'Impressions', 'Clicks', 'With the name'],
    convHead: ['Ref', 'CTA clicks', 'Signups'],
    noSignups: 'no signups with an seo-… ref in this window',
    source: (files) => `source: ${files}`,
    undated: 'the file has no dates — counted over all time',
    skipped: (n) => `rows skipped: ${n}`,
    enough: 'enough data',
    early: (n, min) => `too early — ${n} of ${min} impressions`,
    morePages: (n) => `…and ${n} more ${n === 1 ? 'page' : 'pages'} with impressions`,
    closed: (d) => `closed to indexing (audit ${d})`,
    blocks: (codes, d) => `blocks indexing — ${codes.join(', ')} (audit ${d})`,
    loadError: (e, d) => `did not load in the audit (${e}) ${d}`,
    moreContent: (n, m) => {
      const head = `…and ${n} more content ${n === 1 ? 'page' : 'pages'}`;
      if (m === null) return head;
      return m ? `${head}, ${m} with impressions` : `${head} with no impressions`;
    },
    auditNote: (k, a) =>
      `audit: ${k} of ${a} checked content ${a === 1 ? 'page' : 'pages'} ${k === 1 ? 'is' : 'are'} closed to indexing`,
    noPages: 'no pages with impressions',
    noQueries: 'no queries',
    brand: 'yes',
    percentSep: '',
    installsHead: 'Installs',
    installsPending: 'data arrives 1–2 days after connecting',
    installsHidden: 'under 5 — Apple does not show it',
    installsUntracked: 'not tracked',
    installsUnlinked: 'not linked to the App Store yet',
    installsError: 'error — App Store Connect',
    installsPartial: 'part of the App Store Connect data did not load, so the installs for this period may be lower than the real ones; the next report loads it again',
    installsGaps: (days) => `App Store Connect sent no data for ${days}, so installs on those days are not counted`,
    installsNoise: (range) => `installs are the app's first-time downloads through the page's link, ${range}; Apple does not show a number under 5 and adds noise to its reports, so small numbers are approximate`,
    installsShare: (pages, app) => `pages brought ${pages} of the app's ${app} first-time downloads in this period`,
  },
};

function reportError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function formatters(locale, t) {
  const fixed = (digits) =>
    new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const int = fixed(0);
  const one = fixed(1);
  return {
    int: (n) => int.format(n),
    dec: (n) => one.format(n),
    pct: (share, digits) => `${fixed(digits).format(share * 100)}${t.percentSep}%`,
  };
}

// Track's number format for a ui_locale: grouped integers, one-decimal positions, CTR with «%».
export function numberFormat(uiLocale) {
  return formatters(uiLocale, STRINGS[uiLocale] ?? STRINGS.en);
}

export function pathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

// A Markdown table cell: `|` escaped so a query or title cannot shift the columns.
export const escapeCell = (value) => String(value).replaceAll('|', '\\|');

function table(head, rows) {
  const line = (cells) => `| ${cells.map(escapeCell).join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)];
}

function byImpressionsDesc(a, b) {
  return b.impressions - a.impressions;
}

export function isBrand(query, terms) {
  const q = query.toLowerCase();
  return terms.some((term) => term && q.includes(term.toLowerCase()));
}

// A GSC-backed section: placeholder when not connected or empty, table otherwise.
function gscSection(heading, rows, { notConnectedText, emptyText, render }) {
  const lines = ['', `## ${heading}`, ''];
  if (rows === null) return [...lines, notConnectedText];
  if (!rows.length) return [...lines, emptyText];
  return [...lines, ...render(rows)];
}

// Closing lines of the conversions section: source files, then the undated / skipped notes.
function conversionNoteLines(notes, t, f) {
  const lines = [t.source(notes.files.map((file) => `imports/${file}`).join(', '))];
  if (notes.undated) lines.push(t.undated);
  if (notes.skipped > 0) lines.push(t.skipped(f.int(notes.skipped)));
  return ['', ...lines];
}

function computeTotals(gsc, brandTerms) {
  if (!gsc) return { impressions: null, clicks: null, brandShare: null };
  const sum = (rows, key) => rows.reduce((acc, r) => acc + r[key], 0);
  const queryImpressions = sum(gsc.pageQueryRows, 'impressions');
  const brandImpressions = sum(
    gsc.pageQueryRows.filter((r) => isBrand(r.query, brandTerms)),
    'impressions',
  );
  return {
    impressions: sum(gsc.pageRows, 'impressions'),
    clicks: sum(gsc.pageRows, 'clicks'),
    brandShare: queryImpressions > 0 ? brandImpressions / queryImpressions : null,
  };
}

function contentPages(inventory, gsc, minImpressions) {
  return inventory
    .filter((p) => p.surface || p.source === 'machine')
    .map((p) => {
      if (!gsc) {
        return { url: p.url, impressions: null, clicks: null, ctr: null, position: null, state: 'not_connected' };
      }
      const row = gsc.pageRows.find((r) => r.page === p.url);
      const impressions = row?.impressions ?? 0;
      return {
        url: p.url,
        impressions,
        clicks: row?.clicks ?? 0,
        ctr: row?.ctr ?? null,
        position: row?.position ?? null,
        state: impressions >= minImpressions ? 'enough' : 'early',
      };
    });
}

export function buildTrackReport({
  site,
  uiLocale,
  window,
  firstIncompleteDate,
  gsc,
  inventory,
  brandTerms,
  conversions,
  conversionNotes,
  actions,
  needs,
  minImpressions = 30,
  topPages = 20,
  audit = null,
  gscError = null,
  installs = null,
}) {
  const t = STRINGS[uiLocale];
  if (!t) throw reportError('REPORT_BAD_LOCALE', `seo-machine: unsupported report locale "${uiLocale}"`);
  const f = formatters(uiLocale, t);
  const orDash = (v, fmt) => (v === null ? '—' : fmt(v));

  const totals = computeTotals(gsc, brandTerms);
  const pages = contentPages(inventory, gsc, minImpressions);

  let happened;
  if (!gsc) {
    happened = gscError ? t.gscError(gscError) : t.notConnected;
  } else {
    const brand = totals.brandShare === null ? t.noData : t.brandShare(f.pct(totals.brandShare, 0));
    happened = t.totals(f.int(totals.impressions), f.int(totals.clicks), brand);
  }
  const incomplete =
    firstIncompleteDate && firstIncompleteDate <= window.endDate ? t.incomplete(formatDate(firstIncompleteDate, uiLocale)) : '';

  const md = [
    `# ${site} · ${t.title(formatRange(window.startDate, window.endDate, uiLocale))}`,
    '',
    `**${t.happened}:** ${happened}${incomplete}`,
    '',
    `**${t.propose}:** ${actions.length ? t.proposeSome(actions.length) : t.proposeNone}`,
    '',
    `**${t.need}:** ${needs.length ? needs.join('; ') : t.needNone}`,
  ];

  if (actions.length) {
    md.push('', `## ${t.actions}`, '', ...actions.map((a, i) => `${i + 1}. ${a.text}`));
  }

  const titles = new Map(inventory.map((p) => [p.url, p.title]));
  // A page sent to search engines and not indexed yet says so, with the day it was sent:
  // the receipt run.mjs counts as sent, never a refused or failed IndexNow ping.
  const submittedOn = new Map(inventory.filter((p) => p.state === 'live').flatMap((p) => {
    const sent = submittedReceipt(p)?.at;
    return typeof sent === 'string' ? [[p.url, t.submitted(formatDate(sent.slice(0, 10), uiLocale))]] : [];
  }));
  const auditPages = audit?.pages ?? {};
  const auditOf = (url) => (Object.hasOwn(auditPages, url) ? auditPages[url] : null);
  const isClosed = (entry) => Array.isArray(entry?.blocked) && entry.blocked.includes('robots_noindex');
  // The audit's verdict for a blocked page; null leaves today's state.
  const auditState = (url) => {
    const entry = auditOf(url);
    if (Array.isArray(entry?.blocked) && entry.blocked.length) {
      return isClosed(entry) ? t.closed(entry.date) : t.blocks(entry.blocked, entry.date);
    }
    return entry?.error ? t.loadError(entry.error, entry.date) : null;
  };
  const ordered = [...pages].sort(
    (a, b) => (b.impressions ?? 0) - (a.impressions ?? 0) || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
  );
  // With conversions, the App Store installs of each page go after its clicks; a page with no
  // campaign gets a dash. Under 5 Apple leaves the row out, so a 0 reads as hidden; with no
  // provider token the links tie nothing to a page yet, and a page from before conversions
  // recorded no campaign, so its link may carry none.
  const installsCell = (url) => {
    if (!installs.byUrl.has(url)) return '—';
    if (installs.state === 'ok') {
      const n = installs.byUrl.get(url);
      if (n > 0) return f.int(n);
      if (installs.unlinked) return t.installsUnlinked;
      return installs.recorded && !installs.recorded.has(url) ? t.installsUntracked : t.installsHidden;
    }
    if (installs.state === 'pending') return t.installsPending;
    return installs.state === 'error' ? t.installsError : t.notConnected;
  };
  const withInstalls = (cells, url) => (installs ? [...cells.slice(0, 3), installsCell(url), ...cells.slice(3)] : cells);
  const contentRows = ordered.slice(0, CONTENT_LIMIT).map((p) => {
    const link = `[${titles.get(p.url)}](${p.url})`;
    const audited = auditState(p.url) ?? submittedOn.get(p.url) ?? null;
    if (p.state === 'not_connected') return withInstalls([link, ...Array(4).fill(t.notConnected), audited ?? t.notConnected], p.url);
    return withInstalls([
      link,
      f.int(p.impressions),
      f.int(p.clicks),
      orDash(p.ctr, (v) => f.pct(v, 1)),
      orDash(p.position, f.dec),
      audited ?? (p.state === 'enough' ? t.enough : t.early(p.impressions, minImpressions)),
    ], p.url);
  });
  const contentHead = installs ? [...t.contentHead.slice(0, 3), t.installsHead, ...t.contentHead.slice(3)] : t.contentHead;
  md.push('', `## ${t.content}`, '', ...table(contentHead, contentRows));
  if (installs?.state === 'ok') {
    const range = installs.covered ? formatRange(installs.covered.start, installs.covered.end, uiLocale) : '';
    md.push('', t.installsNoise(range), '', t.installsShare(f.int(installs.pageTotal), f.int(installs.appTotal)));
    if (installs.gaps?.length) md.push('', t.installsGaps(installs.gaps.map(([a, b]) => formatRange(a, b, uiLocale)).join(', ')));
    if (installs.partial) md.push('', t.installsPartial);
  }
  const folded = ordered.slice(CONTENT_LIMIT);
  if (folded.length) {
    const shown = gsc ? folded.filter((p) => p.impressions > 0).length : null;
    md.push('', t.moreContent(folded.length, shown));
  }
  const checked = pages.filter((p) => auditOf(p.url));
  const closed = checked.filter((p) => isClosed(auditOf(p.url))).length;
  if (closed) md.push('', t.auditNote(closed, checked.length));

  md.push(
    ...gscSection(t.topPages, gsc ? gsc.pageRows : null, {
      notConnectedText: t.notConnected,
      emptyText: t.noPages,
      render: (rows) => {
        const sorted = [...rows].sort(byImpressionsDesc);
        const shown = sorted
          .slice(0, topPages)
          .map((r) => [pathOf(r.page), f.int(r.impressions), f.int(r.clicks), f.pct(r.ctr, 1), f.dec(r.position)]);
        const more = sorted.length > topPages ? ['', t.morePages(sorted.length - topPages)] : [];
        return [...table(t.topHead, shown), ...more];
      },
    }),
  );

  md.push(
    ...gscSection(t.queries, gsc ? gsc.pageQueryRows : null, {
      notConnectedText: t.notConnected,
      emptyText: t.noQueries,
      render: (rows) => {
        const top = [...rows].sort(byImpressionsDesc).slice(0, QUERY_LIMIT);
        const shown = top.map((r) => [
          r.query,
          pathOf(r.page),
          f.int(r.impressions),
          f.int(r.clicks),
          isBrand(r.query, brandTerms) ? t.brand : '',
        ]);
        return table(t.queryHead, shown);
      },
    }),
  );

  md.push('');
  if (!conversions) {
    md.push(`**${t.conversions}:** ${t.notConnected}`);
  } else {
    const cell = (v) => (v === undefined || v === null ? t.noData : f.int(v));
    const rows = conversions.map((c) => [c.ref, cell(c.ctaClicks), cell(c.signups)]);
    md.push(`## ${t.conversions}`, '', ...(rows.length ? table(t.convHead, rows) : [t.noSignups]));
    if (conversionNotes) md.push(...conversionNoteLines(conversionNotes, t, f));
  }

  return { markdown: md.join('\n') + '\n', totals, pages };
}
