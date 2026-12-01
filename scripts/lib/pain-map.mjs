// The pain and interest map (references/research.md, «The pain and interest map»):
// research/pain-map/<NN>-<slug>.md, one file per research thread, and the report
// reports/<YYYY-MM-DD>-pain-map.md. `checkPainMap` decides whether the map can carry a
// strategy: enough threads, each with its sources, verbatim quotes with their URLs, a
// level on every number that survives, and the list of numbers that do not hold.
// `unreliableNumbers` reads that list, which validate-page keeps off every page.
// Read-only: no network, nothing written.

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

export const MAP_FRESH_DAYS = 90;
export const MIN_THREADS = 6;
export const MIN_THREAD_SOURCES = 3;
export const MIN_QUOTES = 8;
export const MIN_QUOTE_SOURCES = 5;
export const MIN_MAP_SOURCES = 10;

const DAY_MS = 24 * 60 * 60 * 1000;
const REPORT_RE = /^(\d{4}-\d{2}-\d{2})-pain-map(?:-(\d+))?\.md$/;
const THREAD_RE = /^\d{2}-[^/]+\.md$/;
const URL_RE = /https?:\/\/[^\s)\]>"'«»“”]+/g;
// A level the reader can weigh a number by: what was measured, what a platform reports,
// what people say about themselves, what a seller claims. Both languages, any report.
// A list item carries it in a part of its own, after a dash, a dot, a bracket, a colon or
// a comma («— самоотчёт», «(замерено)»); a table, in its «Уровень» / "Level" column.
const LEVEL_RE = /^(замерено|платформа|самоотч[её]т|вендор|measured|platform|self[- ]report(?:ed)?|vendor)(?![\p{L}])/iu;
const LEVEL_PART = /\s[—–-]\s|\s·\s|[(;:,]/;
const QUOTE_RE = /«[^»\n]{3,}»|“[^”\n]{3,}”|„[^“\n]{3,}“|"[^"\n]{3,}"/g;

const STRINGS = {
  ru: {
    noReport: 'карты болей и интересов ещё нет',
    threads: (n) => `веток исследования ${n}, нужно не меньше ${MIN_THREADS}: каждая ветка — отдельный проход (почему бросают, что уже пробовали, механика задачи, сегменты, рынки, голос клиента, доказательная база, интересы)`,
    threadSources: (name, n) => `ветка ${name}: источников ${n}, нужно не меньше ${MIN_THREAD_SOURCES} ссылок`,
    mapSources: (n) => `во всех ветках вместе разных ссылок на источники ${n}, нужно не меньше ${MIN_MAP_SOURCES}`,
    quotes: (n, urls, heading) => (heading
      ? `в разделе «Их словами» дословных цитат со ссылкой ${n}, разных источников у них ${urls}; нужно не меньше ${MIN_QUOTES} цитат из ${MIN_QUOTE_SOURCES} источников. Ссылка стоит в той же строке, что и цитата (до неё или после), или в строке «>» сразу под цитатой`
      : 'нет раздела «Их словами» с дословными цитатами читателей и ссылкой на каждую'),
    quoteTrace: (urls) => `ссылок из «Их словами» нет ни в одной ветке research/pain-map: ${urls.join(' · ')}. Цитату берут из ветки вместе с её ссылкой`,
    quoteText: (list) => `цитаты нет в ветке рядом с её ссылкой: ${list.join(' · ')}. Цитату переносят из ветки дословно, вместе с её ссылкой`,
    noReliable: 'нет раздела «Цифры, которые выдерживают проверку»: каждая цифра, на которую опирается карта, строкой списка или таблицы с уровнем',
    noNumbers: 'в разделе «Цифры, которые выдерживают проверку» нет ни одной цифры строкой списка или таблицы',
    levels: (lines) => `у цифр нет уровня (замерено, платформа, самоотчёт или вендор; в таблице колонкой «Уровень», в списке отдельной частью строки, например «— самоотчёт»): ${lines.join(' · ')}`,
    unreliable: 'нет раздела «Цифры, которые не держатся»: список цифр, которые ходят по рынку, но не выдерживают проверки, нужен даже пустым',
    stale: (date, days) => `карте болей и интересов ${days} дней (от ${date}): старше ${MAP_FRESH_DAYS} дней её обновляют перед новой стратегией`,
  },
  en: {
    noReport: 'there is no pain and interest map yet',
    threads: (n) => `${n} research threads, at least ${MIN_THREADS} needed: each thread is its own pass (why people quit, what they tried, the mechanics of the job, segments, markets, voice of the customer, the evidence base, interests)`,
    threadSources: (name, n) => `thread ${name}: ${n} sources, at least ${MIN_THREAD_SOURCES} links needed`,
    mapSources: (n) => `the threads together link ${n} distinct sources, at least ${MIN_MAP_SOURCES} needed`,
    quotes: (n, urls, heading) => (heading
      ? `«In their own words» has ${n} verbatim quotes with a link from ${urls} distinct sources, at least ${MIN_QUOTES} quotes and ${MIN_QUOTE_SOURCES} sources needed. The link goes on the quote's line (before or after it), or on a «>» line right under the quote`
      : 'there is no «In their own words» section with the readers\' verbatim quotes and a link for each'),
    quoteTrace: (urls) => `links in «In their own words» that no research/pain-map thread has: ${urls.join(' · ')}. A quote comes from a thread with its link`,
    quoteText: (list) => `quotes not in the thread that has its link: ${list.join(' · ')}. A quote is copied from its thread word for word, with its link`,
    noReliable: 'there is no «Numbers that survive a second look» section: every number the map rests on, as a list or table line with its level',
    noNumbers: '«Numbers that survive a second look» has no number as a list or table line',
    levels: (lines) => `numbers without a level (measured, platform, self-report or vendor; in a table as the «Level» column, in a list as a part of its own, such as «— self-report»): ${lines.join(' · ')}`,
    unreliable: 'there is no «Numbers that do not hold» section: the list of numbers that circulate and fail a second look is needed, even when empty',
    stale: (date, days) => `the pain and interest map is ${days} days old (from ${date}): past ${MAP_FRESH_DAYS} days it is refreshed before a new strategy`,
  },
};

const stringsFor = (locale) => STRINGS[locale] ?? STRINGS.en;

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function listOptional(dir) {
  try {
    return await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// The newest reports/<YYYY-MM-DD>-pain-map[-N].md as { name, date }, or null.
export async function latestPainMap(ws) {
  const found = (await listOptional(path.join(ws, 'reports')))
    .map((name) => ({ name, m: REPORT_RE.exec(name) }))
    .filter((r) => r.m)
    .map((r) => ({ name: r.name, date: r.m[1], n: Number(r.m[2] ?? 1) }))
    .sort((a, b) => (a.date === b.date ? a.n - b.n : a.date < b.date ? -1 : 1));
  const last = found.at(-1);
  return last ? { name: last.name, date: last.date } : null;
}

// Whole days from the map's date to `now`.
export const painMapAge = (date, now) => Math.floor((now.getTime() - Date.parse(`${date}T00:00:00Z`)) / DAY_MS);

const cleanUrl = (u) => u.replace(/[.,;:!?]+$/, '');
const urlsOf = (text) => new Set((text.match(URL_RE) ?? []).map(cleanUrl));
// A line without its links: markdown link targets and bare URLs go, the link text stays.
const withoutUrls = (line) => line.replace(/\]\([^)]*\)/g, ']').replace(URL_RE, ' ');

// The body of every heading whose text passes `test`: the lines up to the next heading of
// the same or a higher level. Null when no heading matches.
export function sectionOf(text, test) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const h = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
    // Compared lower-cased, with a typographic apostrophe as a plain one and no «2. » number.
    if (!h || !test(h[2].trim().toLowerCase().replace(/’/g, "'").replace(/^\d+[.)]\s+/, ''))) continue;
    const body = [];
    for (const l of lines.slice(i + 1)) {
      const next = /^(#{1,6})\s/.exec(l);
      if (next && next[1].length <= h[1].length) break;
      body.push(l);
    }
    return body.join('\n');
  }
  return null;
}

const isQuotesHeading = (h) => /их словами|in their own words/.test(h);
const isUnreliableHeading = (h) => /(цифры|numbers).*(не держатся|не выдерживают|do not hold|don't hold|do not survive|don't survive|fail)/.test(h);
const isReliableHeading = (h) => !isUnreliableHeading(h)
  && /(цифры|numbers)/.test(h)
  && /(?<!(?:^|[^\p{L}])(?:не|not|n't)\s+)(?:выдерживают|держатся|survive|hold)/u.test(h);

// The section's lines with a blockquote's «>» lines joined into one: a quote and its link
// on the next «>» line read as one line.
function logicalLines(text) {
  const out = [];
  let quote = null;
  for (const line of text.split('\n')) {
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      quote = quote === null ? q[1] : `${quote} ${q[1]}`;
      continue;
    }
    if (quote !== null) out.push(quote);
    quote = null;
    out.push(line);
  }
  if (quote !== null) out.push(quote);
  return out;
}

// Verbatim quotes that carry a link, as distinct { quote, url } pairs: a quoted span with a
// URL after it on the same line before the next quote starts, or, for the line's first
// quote, a URL before it («[reddit](…): «…»»).
export function linkedQuotes(text) {
  const pairs = new Map();
  for (const line of logicalLines(text)) {
    const spans = [...line.matchAll(QUOTE_RE)];
    spans.forEach((m, i) => {
      const end = m.index + m[0].length;
      const stop = i + 1 < spans.length ? spans[i + 1].index : line.length;
      const after = line.slice(end, stop).match(URL_RE);
      const before = i === 0 ? line.slice(0, m.index).match(URL_RE) : null;
      const url = after?.[0] ?? before?.at(-1);
      if (!url) return;
      const quote = m[0].slice(1, -1).replace(/\s+/g, ' ').trim().toLowerCase();
      pairs.set(`${quote}\n${cleanUrl(url)}`, { quote, url: cleanUrl(url) });
    });
  }
  return [...pairs.values()];
}

export const countLinkedQuotes = (text) => linkedQuotes(text).length;

// How many of a quote's first words must stand in its thread.
const QUOTE_WORDS = 8;
// A quote or a thread as words to compare: lower case, no quote marks or emphasis, an
// ellipsis as a space, one space between words.
const quoteKey = (text) => String(text).toLowerCase()
  .replace(/[«»“”„‟"'’‘`*_]/g, '')
  .replace(/…|\.{3}/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
// A quote's first words as the message names it.
function quoteStart(quote) {
  if (!quoteKey(quote)) return String(quote).trim();
  const words = quoteKey(quote).split(' ');
  return words.length > QUOTE_WORDS ? `${words.slice(0, QUOTE_WORDS).join(' ')}…` : words.join(' ');
}

const LIST_ITEM = /^([-*+]|\d+[.)])\s+(?=\S)/;
const SEPARATOR_ROW = /^\|[\s:|-]+\|?$/;
const splitRow = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
const stripMarkup = (cell) => String(cell ?? '').replace(/[*_`]/g, '').trim();
const hasDigit = (line) => /\d/.test(withoutUrls(line));

// The number lines of a section, each { line, level }: table rows past the header and its
// separator, and list items, either only when it carries a digit outside its links. `level`
// is the row's «Уровень» / "Level" cell (null when its table has none), or for a list item
// the item itself.
function numberLines(body) {
  const out = [];
  let header = null;
  for (const raw of body.split('\n')) {
    const l = raw.trim();
    if (l.startsWith('|')) {
      if (header === null) {
        header = splitRow(l).map((h) => stripMarkup(h).toLowerCase());
        continue;
      }
      if (SEPARATOR_ROW.test(l) || !hasDigit(l)) continue;
      const at = header.findIndex((h) => /^(уровень|level)(?!\p{L})/u.test(h));
      out.push({ line: l, table: true, level: at >= 0 ? stripMarkup(splitRow(l)[at]) : null });
    } else {
      header = null;
      if (LIST_ITEM.test(l) && hasDigit(l)) out.push({ line: l, table: false, level: l.replace(LIST_ITEM, '') });
    }
  }
  return out;
}

// A list item's level stands in a part of its own: some part after a separator starts with
// it. A table cell starts with it.
function levelled({ table, level }) {
  if (level === null) return false;
  if (table) return LEVEL_RE.test(level);
  const parts = stripMarkup(withoutUrls(level)).split(LEVEL_PART).slice(1);
  return parts.some((p) => LEVEL_RE.test(p.trim()));
}

// Thousands written in groups of three (1 000, 10,000, 1.000.000) read as one number; a
// space between two numbers that are not such groups («2019 40%») keeps them apart.
const GROUPED = /(?<![\d.,])\d{1,3}(?:[ \u00a0\u202f\u2009,.]\d{3})+(?!\d)/g;
// One number as a page prints it, with its unit when it has one (%, ×, x).
const NUMBER = /(?<![\p{L}\p{N}])(?:\d{1,3}(?:[ \u00a0\u202f\u2009,.]\d{3})+(?!\d)|\d+(?:[.,]\d+)?)(?:[ \u00a0\u202f\u2009]?(?:%|×|x(?![\p{L}])))?/gu;

// A number as a page would print it: thousands without separators, spaces collapsed, no
// space before a unit, lower-cased.
export function normaliseNumber(text) {
  return String(text)
    .replace(GROUPED, (m) => m.replace(/\D/g, ''))
    .replace(/[\s\u00a0\u202f\u2009]+/g, ' ')
    .replace(/(\d) (?=[%×x](?![\p{L}]))/gu, '$1')
    .trim()
    .toLowerCase();
}

const hasUnit = (token) => /[%×x]$/.test(token);

// «90 процентов» (any case form: процента, процентам, процентами…), "90 percent" and "90 per
// cent" read as 90%.
const percentWords = (text) => String(text).replace(/(\d)[ \u00a0\u202f\u2009]*(?:процент[а-яё]*|percent|per cent)(?![\p{L}])/giu, '$1%');

// The number an item is about: in its first bold span that has a digit, else in the whole
// item (without its list marker and links). The first number with a unit wins, else the
// first of two or more digits; '' when there is none.
function itemToken(item) {
  const text = percentWords(withoutUrls(item));
  const bold = [...text.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1]).find((b) => /\d/.test(b));
  const numbers = [...(bold ?? text).matchAll(NUMBER)].map((m) => normaliseNumber(m[0]));
  return numbers.find(hasUnit) ?? numbers.find((n) => n.replace(/\D/g, '').length >= 2) ?? '';
}

// The «Numbers that do not hold» list: each list item or table row is one number that
// circulates and fails a second look. Items without a number are kept with an empty token
// and match nothing.
export const unreliableNumbers = (reportText) => numberList(reportText, isUnreliableHeading);

// The list items and table rows under the first heading that passes `test`, each as
// { text, token } the way unreliableNumbers reads them (a brief's «Цифры, которые не
// берём» too). Null when there is no such heading.
export function numberList(text, test) {
  const body = sectionOf(text, test);
  if (body === null) return null;
  const out = [];
  let header = true;
  for (const raw of body.split('\n')) {
    const l = raw.trim();
    if (l.startsWith('|')) {
      if (header || SEPARATOR_ROW.test(l)) {
        header = false;
        continue;
      }
      const item = splitRow(l).join(' | ');
      out.push({ text: item, token: itemToken(item) });
      continue;
    }
    header = true;
    if (!LIST_ITEM.test(l)) continue;
    const item = l.replace(LIST_ITEM, '');
    out.push({ text: item, token: itemToken(item) });
  }
  return out;
}

// Words too common to tell one claim from another; a content word has five letters or more.
const STOP_WORDS = new Set([
  'который', 'которая', 'которое', 'которые', 'которых', 'потому', 'чтобы', 'этого', 'этому', 'после', 'перед',
  'между', 'более', 'менее', 'можно', 'нужно', 'очень', 'только', 'также', 'через', 'около', 'среди', 'почти',
  'всего', 'своих', 'своей', 'когда', 'тогда', 'здесь', 'процент', 'процента', 'процентов', 'тысяч', 'тысячи',
  'about', 'after', 'before', 'which', 'their', 'there', 'these', 'those', 'would', 'could', 'should', 'other',
  'every', 'being', 'where', 'while', 'under', 'still', 'percent', 'thousand', 'without', 'within', 'between',
]);
const STEM = 5;
// The stems of an item's content words: lower-cased, ё as е, cut to five letters.
const stemsOf = (text) => new Set((String(text).toLowerCase().replace(/ё/g, 'е').match(/\p{L}+/gu) ?? [])
  .filter((w) => w.length >= STEM && !STOP_WORDS.has(w))
  .map((w) => w.slice(0, STEM)));

// The words that name an item's claim: its bold head (a bold span that opens it), else its
// first clause, the text before a colon, a dash, a bracket, a semicolon or a table cell break.
// A head or clause that is only the number (`**30 req/s** — Coinbase limit`, a table row
// whose first cell is the number) gives the words of the whole item, its source in brackets
// and after «источник» / "source" left out; empty only when the item has no content word.
function labelStems(item) {
  const text = withoutUrls(item).trim();
  const head = /^[«"„“]?\*\*([^*]+)\*\*/.exec(text)?.[1];
  const headStems = head ? stemsOf(head) : new Set();
  if (headStems.size) return headStems;
  const clause = stemsOf(stripMarkup(text).split(/:\s|\s[—–-]\s|\s\|\s|[(;]/)[0]);
  if (clause.size) return clause;
  return stemsOf(stripMarkup(text).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/(?<![\p{L}])(?:источник\p{L}*|sources?)\s*:.*$/iu, ' '));
}

// The page as sentences: a table row is one, a heading or list item is split on its own, and
// the lines of a paragraph are joined before they are split.
function sentencesOf(text) {
  const out = [];
  const split = (s) => out.push(...s.split(/(?<=[.!?…])\s+/u));
  let para = [];
  const flush = () => {
    if (para.length) split(para.join(' '));
    para = [];
  };
  for (const raw of String(text).split('\n')) {
    const l = raw.trim();
    if (!l) flush();
    else if (l.startsWith('|')) {
      flush();
      out.push(l);
    } else if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(l)) {
      flush();
      split(l);
    } else para.push(l);
  }
  flush();
  return out;
}

// Whether `token` stands in `flat` as a number of its own: never part of a longer number,
// and without a unit never inside a date, a time or a path.
function holdsNumber(flat, token) {
  const unit = hasUnit(token);
  const at = (from) => flat.indexOf(token, from);
  for (let i = at(0); i >= 0; i = at(i + 1)) {
    const before = flat.slice(Math.max(0, i - 2), i);
    const after = flat.slice(i + token.length, i + token.length + 2);
    if (/\d$|\d[.,]$/.test(before)) continue;
    if (unit) return true;
    if (/[\p{L}_\-/:#=]$/u.test(before)) continue;
    if (/^[\p{L}\p{N}_%×]|^[.,\-/:]\d/u.test(after)) continue;
    return true;
  }
  return false;
}

// The items of `list` the page cites: one sentence (or table row) of `text`, links left out,
// holds the item's number (compared without thousands separators, «N процентов» as N%) and
// two content words of its label (one when the label has one). A number alone is no citation:
// the page's own «30 trades» is not a «30 requests a second» limit. An item whose label has
// no content word is matched by its number.
export function citedUnreliable(text, list) {
  const sentences = sentencesOf(withoutUrls(String(text ?? ''))).map((s) => ({
    flat: normaliseNumber(percentWords(s)),
    stems: stemsOf(s),
  }));
  return list.filter((item) => {
    if (!item.token) return false;
    const label = labelStems(item.text ?? '');
    const need = Math.min(2, label.size);
    return sentences.some((s) => holdsNumber(s.flat, item.token)
      && [...label].filter((w) => s.stems.has(w)).length >= need);
  });
}

// { report: { name, date } | null, threads, checks: [{ check, status, reason }] }.
export async function checkPainMap(ws, { locale = 'en', now = new Date() } = {}) {
  const t = stringsFor(locale);
  const checks = [];
  const add = (check, status, reason = '') => checks.push({ check, status, reason });

  const threadNames = (await listOptional(path.join(ws, 'research', 'pain-map'))).filter((n) => THREAD_RE.test(n)).sort();
  add('pain_map_threads', threadNames.length >= MIN_THREADS ? 'ok' : 'fail', threadNames.length >= MIN_THREADS ? '' : t.threads(threadNames.length));
  const thin = [];
  const threadUrls = new Set();
  const threadTexts = [];
  for (const name of threadNames) {
    const threadText = (await readOptional(path.join(ws, 'research', 'pain-map', name))) ?? '';
    const urls = urlsOf(threadText);
    // A quote kept as a «>» block in the thread reads as one run of words.
    threadTexts.push({ urls, text: quoteKey(threadText.replace(/^[ \t]*>[ \t]?/gm, '')) });
    for (const u of urls) threadUrls.add(u);
    if (urls.size < MIN_THREAD_SOURCES) thin.push(t.threadSources(name.replace(/\.md$/, ''), urls.size));
  }
  if (threadNames.length && threadUrls.size < MIN_MAP_SOURCES) thin.push(t.mapSources(threadUrls.size));
  if (threadNames.length) add('pain_map_sources', thin.length ? 'fail' : 'ok', thin.join('; '));

  const report = await latestPainMap(ws);
  if (!report) {
    add('pain_map_report', 'fail', t.noReport);
    return { report: null, threads: threadNames.length, checks };
  }
  add('pain_map_report', 'ok');
  const text = (await readOptional(path.join(ws, 'reports', report.name))) ?? '';

  const quotes = sectionOf(text, isQuotesHeading);
  const pairs = quotes === null ? [] : linkedQuotes(quotes);
  const quoteUrls = [...new Set(pairs.map((p) => p.url))];
  const quoteProblems = [];
  if (pairs.length < MIN_QUOTES || quoteUrls.length < MIN_QUOTE_SOURCES) quoteProblems.push(t.quotes(pairs.length, quoteUrls.length, quotes !== null));
  const untraced = quoteUrls.filter((u) => !threadUrls.has(u));
  if (untraced.length) quoteProblems.push(t.quoteTrace(untraced.slice(0, 5)));
  // A quote's first words stand in a thread that has its link: a real URL under made-up words
  // fails. The words are the run before the quote's first ellipsis (what follows an omission is
  // elsewhere in the source), or the first run after it when the quote opens with one; a quote
  // with no word at all fails.
  const unfound = pairs.filter((p) => threadUrls.has(p.url)).filter((p) => {
    const run = String(p.quote).split(/…|\.{3}/).map(quoteKey).find(Boolean) ?? '';
    const words = run.split(' ').slice(0, QUOTE_WORDS).join(' ');
    return !/[\p{L}\p{N}]/u.test(words) || !threadTexts.some((th) => th.urls.has(p.url) && th.text.includes(words));
  });
  if (unfound.length) quoteProblems.push(t.quoteText(unfound.slice(0, 5).map((p) => `«${quoteStart(p.quote)}» (${p.url})`)));
  add('pain_map_quotes', quoteProblems.length ? 'fail' : 'ok', quoteProblems.join('; '));

  const reliable = sectionOf(text, isReliableHeading);
  const lines = reliable === null ? [] : numberLines(reliable);
  const unlevelled = lines.filter((l) => !levelled(l)).map((l) => l.line);
  const shorten = (l) => (l.length > 80 ? `${l.slice(0, 77)}…` : l);
  let levelReason = '';
  if (reliable === null) levelReason = t.noReliable;
  else if (!lines.length) levelReason = t.noNumbers;
  else if (unlevelled.length) levelReason = t.levels(unlevelled.slice(0, 5).map(shorten));
  add('pain_map_levels', levelReason ? 'fail' : 'ok', levelReason);

  const list = unreliableNumbers(text);
  add('pain_map_unreliable', list === null ? 'fail' : 'ok', list === null ? t.unreliable : '');

  const age = painMapAge(report.date, now);
  if (age > MAP_FRESH_DAYS) add('pain_map_age', 'warn', t.stale(report.date, age));
  return { report, threads: threadNames.length, checks };
}
