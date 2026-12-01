// STRATEGY.md's formats (references/strategy.md, «Formats»): the «Форматы» / "Formats"
// table, the format each cluster row names, the format a plan line or a brief names, and
// the per-format index gate a run applies before the next page of a format.
// Pure functions over text and pages.json rows; read-only.

import { isIndexed } from './inspection.mjs';
import { sectionOf } from './pain-map.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
export const FORMAT_GATE_DAYS = 28;

// A format name compared without quotes, emphasis, case or extra spaces.
export const normFormat = (name) => String(name ?? '')
  .replace(/[«»“”„"*_`]/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

const stripMarkup = (cell) => String(cell ?? '').replace(/[*_`]/g, '').trim();

// A format's name as the table writes it, without emphasis or quotes around the whole of
// it: what a pages.json row stores as `format`.
export const cleanFormat = (name) => {
  const v = stripMarkup(name).replace(/\s+/g, ' ');
  const wrapped = /^(?:«([^«»]*)»|“([^“”]*)”|"([^"]*)")$/.exec(v);
  return wrapped ? (wrapped[1] ?? wrapped[2] ?? wrapped[3]).trim() : v;
};

// A cell nobody filled: empty, a dash, the template's `<…>` or a `[…]` placeholder, or a
// word that stands for nothing yet (TBD, todo, n/a, ?, …, «нет данных», «позже»).
const BLANK_WORD = /^(tbd|todo|n\/a|\?+|…|\.{2,}|нет данных|позже|later)$/i;
const blank = (cell) => {
  const v = stripMarkup(cell);
  return v === '' || /^[-—–]$/.test(v) || /^<[^>]*>$/.test(v) || /^\[[^\]]*\]$/.test(v) || BLANK_WORD.test(v);
};
const NONE = /^(нет|none|no)$/i;

const splitRow = (line) => {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.trim());
};

// The first Markdown table in `body` as { header, rows }, header cells lower-cased; null
// when there is none.
function firstTable(body) {
  if (body === null) return null;
  const lines = body.split('\n');
  const start = lines.findIndex((l) => l.trim().startsWith('|'));
  if (start < 0) return null;
  const block = [];
  for (const l of lines.slice(start)) {
    if (!l.trim().startsWith('|')) break;
    block.push(l);
  }
  const [head, ...rest] = block;
  const rows = rest.filter((l) => !/^\|[\s:|-]+\|?$/.test(l.trim())).map(splitRow);
  return { header: splitRow(head).map((h) => stripMarkup(h).toLowerCase()), rows };
}

const column = (header, test) => header.findIndex(test);

const isFormatsHeading = (h) => /^(форматы|formats)(?!\p{L})/u.test(h);
const isClustersHeading = (h) => /^(кластеры|clusters)(?!\p{L})/u.test(h);

const isFormatColumn = (h) => /^(формат|format)/.test(h);
const isPainColumn = (h) => /(?<!\p{L})(боль|боли|болей|болью|pain|pains)(?!\p{L})/u.test(h);

// The formats table as rows of { num, name, pain, unique, artefact }, `artefact` null when
// the table has no «Артефакт» / "Artefact" column; null when STRATEGY.md has no «Форматы»
// / "Formats" table.
export function formatsOf(text) {
  const table = firstTable(sectionOf(String(text ?? ''), isFormatsHeading));
  if (!table) return null;
  const { header } = table;
  const at = {
    num: column(header, (h) => h === '#' || h === '№'),
    name: column(header, isFormatColumn),
    pain: column(header, isPainColumn),
    unique: column(header, (h) => /уникальн|unique/.test(h)),
    artefact: column(header, (h) => /^(артефакт|artefact|artifact)/.test(h)),
  };
  if (at.name < 0) return null;
  return table.rows.map((cells) => ({
    num: at.num >= 0 ? cells[at.num] ?? '' : '',
    name: cells[at.name] ?? '',
    pain: at.pain >= 0 ? cells[at.pain] ?? '' : '',
    unique: at.unique >= 0 ? cells[at.unique] ?? '' : '',
    artefact: at.artefact >= 0 ? cells[at.artefact] ?? '' : null,
  }));
}

// The names a format answers to: as written, and without a trailing bracket note or a
// dash suffix («Самотест (12 вопросов)», «Самотест — 12 вопросов»).
const withoutNote = (v) => v.replace(/\s*\([^()]*\)\s*$/, '').replace(/\s+[—–-]\s+.*$/, '').trim();
const namesOf = (value) => {
  const v = cleanFormat(value);
  return new Set([normFormat(v), normFormat(withoutNote(v))].filter(Boolean));
};

// The format of the table that `value` names, by name or by its number («2», «#2»), as
// cleanFormat writes it; null when the table has no such format.
export function resolveFormat(formats, value) {
  if (!formats || value == null) return null;
  const v = String(value).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
  const real = formats.filter((f) => !blank(f.name));
  const num = /^#?\s*(\d+)$/.exec(withoutNote(cleanFormat(v)));
  if (num) {
    const byNum = real.find((f) => f.num.replace(/\D/g, '') === num[1]);
    if (byNum) return cleanFormat(byNum.name);
  }
  const wanted = namesOf(v);
  const found = real.find((f) => [...namesOf(f.name)].some((n) => wanted.has(n)));
  return found ? cleanFormat(found.name) : null;
}

// The formats a cluster's cell names: a link's text, without bracket notes, «1, 2» as two.
// Returns [{ part, format }] with `format` null for a part the table does not have.
function cellFormats(formats, cell) {
  const v = String(cell ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\([^()]*\)/g, ' ').replace(/<[^>]*>/g, ' ');
  return v.split(/[,;]/).map((p) => p.trim()).filter((p) => !blank(p)).map((part) => ({ part, format: resolveFormat(formats, part) }));
}

export const hasFormats = (text) => formatsOf(text) !== null;

// The clusters table as rows of { num, cluster, format }, `format` null when the table has
// no «Формат» column; null when there is no clusters table.
export function clustersOf(text) {
  const table = firstTable(sectionOf(String(text ?? ''), isClustersHeading));
  if (!table) return null;
  const { header } = table;
  const at = {
    num: column(header, (h) => h === '#'),
    cluster: column(header, (h) => /^(кластер|cluster)/.test(h)),
    format: column(header, isFormatColumn),
  };
  return table.rows.map((cells) => ({
    num: at.num >= 0 ? cells[at.num] ?? '' : '',
    cluster: at.cluster >= 0 ? cells[at.cluster] ?? '' : cells[1] ?? '',
    format: at.format >= 0 ? cells[at.format] ?? '' : null,
  }));
}

const STRINGS = {
  ru: {
    noStrategy: 'стратегии ещё нет',
    noFormats: 'в стратегии нет таблицы «Форматы»: сначала форматы, которые отвечают на боли из карты, потом кластеры',
    emptyFormats: 'таблица «Форматы» пуста',
    noPain: (f) => `у формата «${f}» не сказано, какую боль он решает`,
    noUnique: (f) => `у формата «${f}» не сказано, что в нём уникального`,
    noArtefactColumn: 'в таблице «Форматы» нет колонки «Артефакт»: что читатель делает на странице формата, или «нет»',
    noArtefact: (f) => `у формата «${f}» не сказано, какой артефакт на его странице (или «нет»)`,
    noClusters: 'в стратегии нет таблицы кластеров',
    noClusterRows: 'в таблице кластеров нет ни одного кластера',
    noFormatColumn: 'в таблице кластеров нет колонки «Формат»',
    clusterNoFormat: (c) => `у кластера «${c}» не назван формат`,
    clusterUnknown: (c, f) => `кластер «${c}» называет формат «${f}», которого нет в таблице форматов`,
    badMark: (row, v) => `строка «${row}»: в «Решение» стоит «${v}», а нужно «да», «нет» или «позже» (комментарий можно после тире) или пусто, пока владелец не отметил`,
    mergedMark: (row, w) => `строка «${row}»: ячейки «Решение» нет, а «Спрос» кончается на «${w}»: похоже, пропала черта | перед решением`,
  },
  en: {
    noStrategy: 'there is no strategy yet',
    noFormats: 'the strategy has no «Formats» table: formats that answer the pains in the map come first, the clusters after them',
    emptyFormats: 'the «Formats» table is empty',
    noPain: (f) => `the format «${f}» does not say which pain it answers`,
    noUnique: (f) => `the format «${f}» does not say what is unique about it`,
    noArtefactColumn: 'the «Formats» table has no «Artefact» column: what the reader does on the format\'s page, or «none»',
    noArtefact: (f) => `the format «${f}» does not say which artefact its page carries (or «none»)`,
    noClusters: 'the strategy has no clusters table',
    noClusterRows: 'the clusters table has no cluster',
    noFormatColumn: 'the clusters table has no «Format» column',
    clusterNoFormat: (c) => `the cluster «${c}» names no format`,
    clusterUnknown: (c, f) => `the cluster «${c}» names the format «${f}», which the formats table does not have`,
    badMark: (row, v) => `the row «${row}»: «Decision» says «${v}», and it takes yes, no or later (a comment after a dash is fine), or stays empty until the owner marks it`,
    mergedMark: (row, w) => `the row «${row}»: there is no «Decision» cell, and «Demand» ends in «${w}»: a | before the decision looks lost`,
  },
};

// A mark the owner gave: да / нет / позже (yes / no / later), any case, a comment after a dash.
const MARK = /^(да|нет|позже|yes|no|later)(?:\s*[—–-]\s*.*)?$/iu;
const MARK_AT_END = /(?<!\p{L})(да|нет|позже|yes|no|later)$/iu;

// The «Решение» / "Decision" cells of both tables: empty (not marked yet) or a mark. A row
// with no decision cell whose demand cell ends in a mark lost a `|`: the mark merged into it.
// Null when neither table has a decision column.
function checkMarks(text, t) {
  const problems = [];
  let found = false;
  for (const [isHeading, nameOf] of [
    [isFormatsHeading, (cells, at) => cleanFormat(cells[at.name] ?? '') || cells[at.num] || '?'],
    [isClustersHeading, (cells, at) => cells[at.name] || cells[at.num] || '?'],
  ]) {
    const table = firstTable(sectionOf(String(text), isHeading));
    if (!table) continue;
    const at = {
      num: column(table.header, (h) => h === '#' || h === '№'),
      name: column(table.header, (h) => (isHeading === isFormatsHeading ? isFormatColumn(h) : /^(кластер|cluster)/.test(h))),
      demand: column(table.header, (h) => /^(спрос|demand)/.test(h)),
      decision: column(table.header, (h) => /^(решение|decision)/.test(h)),
    };
    if (at.decision < 0) continue;
    found = true;
    for (const cells of table.rows) {
      const row = stripMarkup(nameOf(cells, at));
      if (cells.length <= at.decision) {
        const merged = at.demand >= 0 ? MARK_AT_END.exec(stripMarkup(cells[at.demand] ?? '')) : null;
        if (merged) problems.push(t.mergedMark(row, merged[1]));
        continue;
      }
      const mark = stripMarkup(cells[at.decision]);
      if (mark && !MARK.test(mark)) problems.push(t.badMark(row, mark));
    }
  }
  return found ? { check: 'strategy_marks', status: problems.length ? 'fail' : 'ok', reason: problems.join('; ') } : null;
}

// The strategy's own checks (the map's come from checkPainMap): a formats table whose every
// format says its pain, what is unique and its artefact (or «нет»), a clusters table with at
// least one row, every row naming formats of that table, by name or by number, and the
// owner's marks in both read as да, нет, позже or not yet.
export function checkStrategyText(text, { locale = 'en' } = {}) {
  const t = STRINGS[locale] ?? STRINGS.en;
  const checks = strategyChecks(text, t);
  const marks = text === null ? null : checkMarks(text, t);
  if (marks) checks.push(marks);
  return checks;
}

function strategyChecks(text, t) {
  const checks = [];
  const add = (check, status, reason = '') => checks.push({ check, status, reason });
  if (text === null) {
    add('strategy_file', 'fail', t.noStrategy);
    return checks;
  }
  const formats = formatsOf(text);
  if (!formats) add('strategy_formats', 'fail', t.noFormats);
  else {
    const real = formats.filter((f) => !blank(f.name));
    const problems = [];
    if (!real.length) problems.push(t.emptyFormats);
    if (formats.length && formats[0].artefact === null) problems.push(t.noArtefactColumn);
    for (const f of formats) {
      const name = blank(f.name) ? f.num || '?' : cleanFormat(f.name);
      if (blank(f.pain)) problems.push(t.noPain(name));
      if (blank(f.unique)) problems.push(t.noUnique(name));
      if (f.artefact !== null && blank(f.artefact) && !NONE.test(stripMarkup(f.artefact))) problems.push(t.noArtefact(name));
    }
    add('strategy_formats', problems.length ? 'fail' : 'ok', problems.join('; '));
  }
  const clusters = clustersOf(text);
  if (!clusters) {
    add('strategy_clusters', 'fail', t.noClusters);
    return checks;
  }
  if (!clusters.length) {
    add('strategy_clusters', 'fail', t.noClusterRows);
    return checks;
  }
  if (clusters[0].format === null) {
    add('strategy_clusters', 'fail', t.noFormatColumn);
    return checks;
  }
  const problems = [];
  for (const c of clusters) {
    const name = blank(c.cluster) ? c.num || '?' : c.cluster;
    const named = cellFormats(formats, c.format);
    if (!named.length) problems.push(t.clusterNoFormat(name));
    else if (formats) for (const n of named.filter((x) => x.format === null)) problems.push(t.clusterUnknown(name, n.part));
  }
  add('strategy_clusters', problems.length ? 'fail' : 'ok', problems.join('; '));
  return checks;
}

// The format a plan line names: `формат «…»` (or “…”, "…", '…') or `формат: …` up to the
// next ` · `, read after the line's first ` · ` so a cluster title that says «формат» never
// counts. A `### Формат «…»` group heading names the format of the lines under it. Null
// when none.
const PLAN_FORMAT = /(?<![\p{L}\p{N}_])(?:формат|format)(?:\s+(?:«([^»]+)»|“([^”]+)”|"([^"]+)"|'([^']+)')|\s*:\s*(?:«([^»]+)»|“([^”]+)”|"([^"]+)"|'([^']+)'|([^·\n]+)))/iu;
export function planLineFormat(line) {
  const l = String(line ?? '');
  const heading = /^#{1,6}\s/.test(l);
  const at = l.indexOf(' · ');
  if (!heading && at < 0) return null;
  const m = PLAN_FORMAT.exec(heading ? l : l.slice(at + 3));
  const value = m ? m.slice(1).find((g) => g !== undefined).trim() : '';
  return value || null;
}

// The brief's format field: `**Формат:**` / `**Формат**:` (or Format) in a header bullet in
// the first BRIEF_HEADER_LINES lines. Returns the field's value, up to the next ` · ` or the
// line's end, or null when there is no field.
const BRIEF_HEADER_LINES = 10;
const BRIEF_FORMAT = /\*\*(?:Формат|Format)(?::\*\*|\*\*\s*:)\s*([^\n]*)/iu;
export function briefFormatField(text) {
  for (const l of String(text ?? '').split('\n').slice(0, BRIEF_HEADER_LINES)) {
    if (!/^\s*[-*+]\s/.test(l)) continue;
    const m = BRIEF_FORMAT.exec(l);
    if (m) return m[1].split(' · ')[0].trim();
  }
  return null;
}

// The format a brief names in its header field, without quotes or emphasis. Null when there
// is no field, or when it is empty, a placeholder or says there is none.
export function briefFormat(text) {
  const field = briefFormatField(text);
  if (field === null) return null;
  const value = field.replace(/[«»“”"*]/g, '').trim();
  if (!value || /^<[^>]*>$/.test(value) || /^(нет|без формата|none|no format|—|-)$/i.test(value)) return null;
  return value;
}

const timeOf = (iso) => (typeof iso === 'string' && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : null);
const pageIndexed = (p) => p.state === 'indexed' || Boolean(p.receipts?.inspection && !p.receipts.inspection.error && isIndexed(p.receipts.inspection));

// The per-format gate (Example Cards's «Доля индекса по типу»): for each format whose first page
// has been live FORMAT_GATE_DAYS days and is not indexed, `hold` when URL Inspection says
// so, `unchecked` when that page has no inspection to go by or only one taken before day
// FORMAT_GATE_DAYS − checkDays of its life (`stale`: a run checks the index every
// checkDays, so a later one was due). An unchecked gate does not block. Only the first
// page counts: a later page indexed does not clear it. Formats with no such page are left
// out. Returns [{ format, status, stale, page, liveAt, inspectedAt }].
export function formatGates({ pages, now, checkDays = 3 }) {
  const byFormat = new Map();
  for (const p of pages ?? []) {
    if (p?.source !== 'machine' || typeof p.format !== 'string' || !p.format.trim()) continue;
    if (!['live', 'indexed'].includes(p.state)) continue;
    const key = normFormat(p.format);
    if (!byFormat.has(key)) byFormat.set(key, []);
    byFormat.get(key).push(p);
  }
  const out = [];
  for (const list of byFormat.values()) {
    const dated = list.filter((p) => timeOf(p.live?.at) !== null).sort((a, b) => timeOf(a.live.at) - timeOf(b.live.at));
    const first = dated[0];
    if (!first || now.getTime() - timeOf(first.live.at) < FORMAT_GATE_DAYS * DAY_MS) continue;
    if (pageIndexed(first)) continue;
    const inspection = first.receipts?.inspection;
    const checked = Boolean(inspection && !inspection.error && typeof inspection.verdict === 'string');
    const takenAt = checked ? timeOf(inspection.at) : null;
    const stale = checked && (takenAt === null || takenAt < timeOf(first.live.at) + (FORMAT_GATE_DAYS - checkDays) * DAY_MS);
    out.push({
      format: first.format.trim(),
      status: checked && !stale ? 'hold' : 'unchecked',
      stale,
      page: first.url,
      liveAt: first.live.at,
      inspectedAt: checked ? inspection.at ?? null : null,
    });
  }
  return out.sort((a, b) => (a.format < b.format ? -1 : a.format > b.format ? 1 : 0));
}
