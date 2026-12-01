// Track report builder — acceptance tests for scripts/lib/report.mjs.
// Pure function: no mocks, no server. Small literal inputs; assertions on exact
// Markdown lines / table cells and exact values in `totals` and `pages`.
//
// Spacing contract: the spec writes `5,0 %` and `83 %` with a plain U+0020 space.
// Intl.NumberFormat('ru', { style: 'percent' }) emits U+00A0 there, so the
// implementation must normalise to the spec's literal characters.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { buildTrackReport } from '../scripts/lib/report.mjs';
import { ruPlural } from '../scripts/lib/plural.mjs';

const SITE = 'cards.example.com';
const HOME = 'https://cards.example.com/';
const PRICING = 'https://cards.example.com/pricing';
const MACHINE = 'https://cards.example.com/blog/flashcards-guide';
const LEGAL = 'https://cards.example.com/legal';
const APP = 'https://cards.example.com/app';

const NC_RU = 'нет данных — не подключено';
const NC_EN = 'no data — not connected';

// pageRows: 120 + 12 + 49 = 181 impressions; 6 + 1 + 6 = 13 clicks.
// pageQueryRows: brand impressions 100 + 40 + 10 = 150 of 181 → 82.87 % → «83 %».
function fixtureGsc() {
  return {
    pageRows: [
      { page: HOME, clicks: 6, impressions: 120, ctr: 0.05, position: 7.24 },
      { page: APP, clicks: 6, impressions: 49, ctr: 6 / 49, position: 4.1 },
      { page: PRICING, clicks: 1, impressions: 12, ctr: 1 / 12, position: 15.3 },
    ],
    pageQueryRows: [
      { page: HOME, query: 'example cards', clicks: 5, impressions: 100, ctr: 0.05, position: 1.2 },
      { page: APP, query: 'Example Cards flashcards', clicks: 4, impressions: 40, ctr: 0.1, position: 2.0 },
      { page: HOME, query: 'flashcard maker', clicks: 1, impressions: 20, ctr: 0.05, position: 30.0 },
      { page: PRICING, query: 'example cards app', clicks: 1, impressions: 10, ctr: 0.1, position: 3.0 },
      { page: APP, query: 'spaced repetition app', clicks: 2, impressions: 9, ctr: 2 / 9, position: 12.0 },
      { page: PRICING, query: 'anki alternative', clicks: 0, impressions: 2, ctr: 0, position: 40.0 },
    ],
  };
}

function fixtureInventory() {
  return [
    { url: HOME, title: 'Example Cards — AI flashcards', source: 'existing', surface: true },
    { url: PRICING, title: 'Pricing', source: 'existing', surface: true },
    { url: MACHINE, title: 'How to make flashcards', source: 'machine', surface: false },
    { url: LEGAL, title: 'Legal', source: 'existing', surface: false },
  ];
}

function input(overrides = {}) {
  return {
    site: SITE,
    uiLocale: 'ru',
    window: { startDate: '2026-09-15', endDate: '2026-10-12' },
    firstIncompleteDate: null,
    gsc: fixtureGsc(),
    inventory: fixtureInventory(),
    brandTerms: ['example cards'],
    conversions: null,
    actions: [],
    needs: [],
    ...overrides,
  };
}

// ─── Markdown helpers ───

function lines(md) {
  return md.split('\n');
}

function lineStartingWith(md, prefix) {
  const found = lines(md).filter((l) => l.startsWith(prefix));
  assert.equal(found.length, 1, `expected exactly one line starting with ${JSON.stringify(prefix)}`);
  return found[0];
}

// Lines from the `## heading` line up to (not including) the next `#`/`##` heading.
function section(md, heading) {
  const all = lines(md);
  const start = all.indexOf(heading);
  assert.notEqual(start, -1, `missing section ${JSON.stringify(heading)}`);
  const rest = all.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2} /.test(l));
  return end === -1 ? rest : rest.slice(0, end);
}

// Table data rows: `|`-lines minus the header row and the `|---|` separator.
function dataRows(sectionLines) {
  const table = sectionLines.filter((l) => l.trimStart().startsWith('|'));
  assert.ok(table.length >= 2, 'expected a Markdown table with header and separator');
  assert.match(table[1], /^\s*\|[\s:|-]+\|?\s*$/, 'second table line must be the separator');
  return table.slice(2);
}

function cells(row) {
  const parts = row.trim().split('|').map((c) => c.trim());
  return parts.slice(1, parts.at(-1) === '' ? -1 : undefined);
}

// The page cell may show the URL, the path, the title, or a Markdown link
// `[label](url)` — matched exactly, since HOME is a prefix of every other URL.
function rowForPage(rows, url, title) {
  const path = new URL(url).pathname;
  const found = rows.filter((r) => {
    const first = cells(r)[0];
    return [url, path, title].includes(first) || first.endsWith(`](${url})`);
  });
  assert.equal(found.length, 1, `expected exactly one row for ${url}`);
  return found[0];
}

function contentRows(md) {
  return dataRows(section(md, '## Контент'));
}

const ENOUGH_RU = 'достаточно данных';

// ─── Acceptance criteria ───

test('heading followed by the three summary lines (ru and en)', () => {
  const ru = buildTrackReport(input()).markdown;
  const ruLines = lines(ru);
  assert.equal(ruLines[0], '# cards.example.com · поиск за 15 сентября – 12 октября');
  const ruNext = ruLines.slice(1).filter((l) => l.trim() !== '').slice(0, 3);
  assert.ok(ruNext[0].startsWith('**Что произошло:**'), ruNext[0]);
  assert.ok(ruNext[1].startsWith('**Что предлагаю:**'), ruNext[1]);
  assert.ok(ruNext[2].startsWith('**Что нужно от тебя:**'), ruNext[2]);

  const en = buildTrackReport(input({ uiLocale: 'en' })).markdown;
  const enLines = lines(en);
  assert.equal(enLines[0], '# cards.example.com · search, September 15 – October 12');
  const enNext = enLines.slice(1).filter((l) => l.trim() !== '').slice(0, 3);
  assert.ok(enNext[0].startsWith('**What happened:**'), enNext[0]);
  assert.ok(enNext[1].startsWith('**What I propose:**'), enNext[1]);
  assert.ok(enNext[2].startsWith('**What I need from you:**'), enNext[2]);
});

test('«Что произошло» names the page totals and the share of impressions from queries with the product name; the window is in the title', () => {
  const { markdown } = buildTrackReport(input());
  assert.equal(
    lineStartingWith(markdown, '**Что произошло:**'),
    '**Что произошло:** показы 181 · клики 13 · с названием продукта 83 % показов',
  );
});

test('«Что предлагаю» — nothing yet, or a count pointing to a numbered «Действия» section', () => {
  const none = buildTrackReport(input()).markdown;
  assert.equal(lineStartingWith(none, '**Что предлагаю:**'), '**Что предлагаю:** пока ничего');

  const actions = [{ text: 'Add FAQ to /pricing' }, { text: 'Rewrite the home title' }];
  const two = buildTrackReport(input({ actions })).markdown;
  assert.equal(lineStartingWith(two, '**Что предлагаю:**'), '**Что предлагаю:** 2 действия — см. «Действия»');
  const items = section(two, '## Действия').filter((l) => /^\d+\. /.test(l));
  assert.deepEqual(items, ['1. Add FAQ to /pricing', '2. Rewrite the home title']);

  const enNone = buildTrackReport(input({ uiLocale: 'en' })).markdown;
  assert.equal(lineStartingWith(enNone, '**What I propose:**'), '**What I propose:** nothing yet');
  const enTwo = buildTrackReport(input({ uiLocale: 'en', actions })).markdown;
  assert.equal(lineStartingWith(enTwo, '**What I propose:**'), '**What I propose:** 2 actions — see “Actions”');
});

test('«Что нужно от тебя» — nothing, or the needs joined by "; "', () => {
  const none = buildTrackReport(input()).markdown;
  assert.equal(lineStartingWith(none, '**Что нужно от тебя:**'), '**Что нужно от тебя:** ничего не нужно');

  const needs = ['подключи Search Console', 'проверь заголовок главной'];
  const some = buildTrackReport(input({ needs })).markdown;
  assert.equal(
    lineStartingWith(some, '**Что нужно от тебя:**'),
    '**Что нужно от тебя:** подключи Search Console; проверь заголовок главной',
  );

  const en = buildTrackReport(input({ uiLocale: 'en' })).markdown;
  assert.equal(lineStartingWith(en, '**What I need from you:**'), '**What I need from you:** nothing');
});

test('«Контент» lists surface + machine pages with locale-formatted metrics', () => {
  const { markdown } = buildTrackReport(input());
  const rows = contentRows(markdown);
  assert.equal(rows.length, 3, 'home, pricing (surface) and the machine page; not /legal, not /app');
  for (const r of rows) assert.equal(cells(r).length, 6, `six columns: ${r}`);
  assert.ok(!rows.some((r) => r.includes(LEGAL) || r.includes('Legal')), 'non-surface existing page is excluded');
  assert.ok(!rows.some((r) => r.includes(APP)), 'page outside the inventory is excluded');
  rowForPage(rows, MACHINE, 'How to make flashcards');

  const home = rowForPage(rows, HOME, 'Example Cards — AI flashcards');
  assert.ok(home.includes(`| 120 | 6 | 5,0 % | 7,2 | ${ENOUGH_RU}`), home);

  const en = buildTrackReport(input({ uiLocale: 'en' })).markdown;
  const enRows = en.split('\n').filter((l) => l.includes('| 120 | 6 | 5.0% | 7.2 | enough data'));
  assert.equal(enRows.length, 1, 'one English content row for the home page');
});

test('below the sample floor reads «рано судить — N из 30 показов»; a page without rows shows 0', () => {
  const { markdown } = buildTrackReport(input());
  const rows = contentRows(markdown);

  const pricing = cells(rowForPage(rows, PRICING, 'Pricing'));
  assert.equal(pricing[1], '12');
  assert.equal(pricing[5], 'рано судить — 12 из 30 показов');

  const machine = cells(rowForPage(rows, MACHINE, 'How to make flashcards'));
  assert.equal(machine[1], '0');
  assert.equal(machine[5], 'рано судить — 0 из 30 показов');

  const en = buildTrackReport(input({ uiLocale: 'en' })).markdown;
  assert.ok(en.split('\n').some((l) => l.endsWith('too early — 12 of 30 impressions |') || l.endsWith('too early — 12 of 30 impressions')));
  assert.ok(en.includes('too early — 0 of 30 impressions'));
});

test('gsc null — metric cells and totals read «нет данных — не подключено», never 0', () => {
  const { markdown } = buildTrackReport(input({ gsc: null }));
  const rows = contentRows(markdown);
  assert.equal(rows.length, 3);
  for (const r of rows) {
    const c = cells(r);
    assert.deepEqual(c.slice(1, 5), [NC_RU, NC_RU, NC_RU, NC_RU], r);
    assert.ok(!c.slice(1).some((x) => /\b0\b/.test(x)), `no 0 in metric/state cells: ${r}`);
  }
  const happened = lineStartingWith(markdown, '**Что произошло:**');
  const afterWindow = happened.slice('**Что произошло:**'.length);
  assert.ok(afterWindow.includes(NC_RU), happened);
  assert.ok(!/\b0\b/.test(afterWindow), `no 0 in totals: ${happened}`);

  const en = buildTrackReport(input({ gsc: null, uiLocale: 'en' })).markdown;
  const enHappened = lineStartingWith(en, '**What happened:**');
  assert.ok(enHappened.includes(NC_EN), enHappened);
  const enRows = en.split('\n').filter((l) => l.includes(`| ${NC_EN} | ${NC_EN} | ${NC_EN} | ${NC_EN} |`));
  assert.equal(enRows.length, 3);
});

test('«Топ страниц» sorts pageRows by impressions desc, caps at topPages, counts the rest', () => {
  const pageRows = [50, 900, 10, 300, 70, 20, 600, 40, 5].map((impressions, i) => ({
    page: `https://cards.example.com/p${i}`,
    clicks: 1,
    impressions,
    ctr: 1 / impressions,
    position: 9,
  }));
  const gsc = { pageRows, pageQueryRows: [] };

  const capped = buildTrackReport(input({ gsc, topPages: 2 })).markdown;
  const top = section(capped, '## Топ страниц');
  const rows = dataRows(top);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].includes('/p1') && rows[0].includes('900'), rows[0]); // 900
  assert.ok(rows[1].includes('/p6') && rows[1].includes('600'), rows[1]); // 600
  assert.ok(top.includes('…и ещё 7 страниц с показами'), top.join('\n'));

  const enCapped = buildTrackReport(input({ gsc, topPages: 2, uiLocale: 'en' })).markdown;
  assert.ok(enCapped.split('\n').includes('…and 7 more pages with impressions'));

  const all = buildTrackReport(input()).markdown;
  const allTop = section(all, '## Топ страниц');
  const allRows = dataRows(allTop);
  assert.equal(allRows.length, 3);
  assert.ok(allRows[0].includes('120'), allRows[0]);
  assert.ok(allRows[1].includes('49'), allRows[1]);
  assert.ok(allRows[2].includes('12'), allRows[2]);
  assert.ok(!allTop.some((l) => l.startsWith('…')), 'no overflow line when everything fits');
});

test('«Запросы» lists the top 10 queries by impressions with a brand marker', () => {
  const imps = [11, 95, 3, 60, 44, 80, 1, 27, 70, 15, 33, 52];
  const pageQueryRows = imps.map((impressions, i) => ({
    page: HOME,
    query: i % 3 === 0 ? `Example Cards q${i}` : `generic q${i}`,
    clicks: i,
    impressions,
    ctr: i / impressions,
    position: 5,
  }));
  const gsc = { pageRows: fixtureGsc().pageRows, pageQueryRows };
  const { markdown } = buildTrackReport(input({ gsc }));
  const rows = dataRows(section(markdown, '## Запросы'));
  assert.equal(rows.length, 10);

  const expected = imps
    .map((impressions, i) => ({ i, impressions }))
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);
  rows.forEach((r, k) => {
    const c = cells(r);
    const { i, impressions } = expected[k];
    assert.equal(c.length, 5, r);
    assert.equal(c[0], i % 3 === 0 ? `Example Cards q${i}` : `generic q${i}`);
    assert.equal(c[2], String(impressions));
    assert.equal(c[3], String(i));
    assert.equal(c[4], i % 3 === 0 ? 'да' : '');
  });
  assert.ok(!rows.some((r) => r.includes('q6') || r.includes('q2 ')), 'the two smallest (1, 3) are cut');
});

test('conversions — not connected line, or a «Конверсии» table with «нет данных» for gaps', () => {
  const none = buildTrackReport(input()).markdown;
  assert.ok(lines(none).includes(`**Конверсии:** ${NC_RU}`));

  const conversions = [
    { ref: 'hero', ctaClicks: 5, signups: 2 },
    { ref: 'footer', ctaClicks: 3 },
  ];
  const md = buildTrackReport(input({ conversions })).markdown;
  const rows = dataRows(section(md, '## Конверсии'));
  assert.deepEqual(rows.map(cells), [
    ['hero', '5', '2'],
    ['footer', '3', 'нет данных'],
  ]);
});

test('incomplete recent days are named only when firstIncompleteDate <= endDate', () => {
  const happened = (o) => lineStartingWith(buildTrackReport(input(o)).markdown, '**Что произошло:**');
  assert.ok(happened({ firstIncompleteDate: '2026-10-11' }).endsWith(' (дни с 11 октября ещё неполные)'));
  assert.ok(happened({ firstIncompleteDate: '2026-10-12' }).endsWith(' (дни с 12 октября ещё неполные)'));
  assert.ok(!happened({ firstIncompleteDate: null }).includes('неполные'));
  assert.ok(!happened({ firstIncompleteDate: '2026-10-13' }).includes('неполные'));

  const en = lineStartingWith(
    buildTrackReport(input({ uiLocale: 'en', firstIncompleteDate: '2026-10-11' })).markdown,
    '**What happened:**',
  );
  assert.ok(en.endsWith(' (days from October 11 still incomplete)'), en);
});

test('returns totals { impressions, clicks, brandShare } and per-page states', () => {
  const { totals, pages } = buildTrackReport(input());
  assert.deepEqual(Object.keys(totals).sort(), ['brandShare', 'clicks', 'impressions']);
  assert.equal(totals.impressions, 181);
  assert.equal(totals.clicks, 13);
  assert.ok(Math.abs(totals.brandShare - 150 / 181) < 1e-9, String(totals.brandShare));

  assert.equal(pages.length, 3);
  const byUrl = Object.fromEntries(pages.map((p) => [p.url, p]));
  assert.deepEqual(byUrl[HOME], { url: HOME, impressions: 120, clicks: 6, ctr: 0.05, position: 7.24, state: 'enough' });
  assert.equal(byUrl[PRICING].impressions, 12);
  assert.equal(byUrl[PRICING].state, 'early');
  assert.equal(byUrl[MACHINE].impressions, 0);
  assert.equal(byUrl[MACHINE].state, 'early');
  for (const p of pages) assert.deepEqual(Object.keys(p).sort(), ['clicks', 'ctr', 'impressions', 'position', 'state', 'url']);

  const off = buildTrackReport(input({ gsc: null }));
  assert.equal(off.totals.brandShare, null);
  assert.deepEqual(off.pages.map((p) => p.state), ['not_connected', 'not_connected', 'not_connected']);
});

// ─── Edge cases ───

test('connected but empty rows — zero totals, brand «нет данных», every page early at 0', () => {
  const { markdown } = buildTrackReport(input({ gsc: { pageRows: [], pageQueryRows: [] } }));
  assert.ok(lineStartingWith(markdown, '**Что произошло:**').includes('показы 0 · клики 0 · с названием продукта нет данных'));
  const rows = contentRows(markdown);
  assert.equal(rows.length, 3);
  for (const r of rows) assert.equal(cells(r)[5], 'рано судить — 0 из 30 показов', r);
});

test('exactly 30 impressions is enough data; 29 is too early', () => {
  const gsc = {
    pageRows: [
      { page: HOME, clicks: 3, impressions: 30, ctr: 0.1, position: 5 },
      { page: PRICING, clicks: 1, impressions: 29, ctr: 1 / 29, position: 6 },
    ],
    pageQueryRows: [],
  };
  const { markdown, pages } = buildTrackReport(input({ gsc }));
  const rows = contentRows(markdown);
  assert.equal(cells(rowForPage(rows, HOME, 'Example Cards — AI flashcards'))[5], ENOUGH_RU);
  assert.equal(cells(rowForPage(rows, PRICING, 'Pricing'))[5], 'рано судить — 29 из 30 показов');
  assert.equal(pages.find((p) => p.url === HOME).state, 'enough');
  assert.equal(pages.find((p) => p.url === PRICING).state, 'early');
});

test('no brand terms — brand share 0 % and no brand marker', () => {
  const { markdown, totals } = buildTrackReport(input({ brandTerms: [] }));
  assert.equal(totals.brandShare, 0);
  assert.ok(lineStartingWith(markdown, '**Что произошло:**').endsWith('с названием продукта 0 % показов'));
  const rows = dataRows(section(markdown, '## Запросы'));
  assert.equal(rows.length, 6);
  for (const r of rows) assert.equal(cells(r)[4], '', r);
});

// ─── Error cases ───

test('unsupported uiLocale throws REPORT_BAD_LOCALE', () => {
  assert.throws(
    () => buildTrackReport(input({ uiLocale: 'de' })),
    (err) => err instanceof Error && err.code === 'REPORT_BAD_LOCALE',
  );
});

// ─── Conversions import ───
// Additive options: `conversions: []` renders a sentence instead of an empty
// table; `conversionNotes: { undated, skipped, files }` closes the section with a
// source line and optional notes. Whether the notes sit on separate lines or one
// line is not pinned — their text and order are.

const NO_SIGNUPS_RU = 'за период нет регистраций с ref seo-…';
const NO_SIGNUPS_EN = 'no signups with an seo-… ref in this window';
const UNDATED_RU = 'в файле нет дат — посчитано за всё время';
const UNDATED_EN = 'the file has no dates — counted over all time';

const IMPORT_CONVERSIONS = [
  { ref: 'seo-a', ctaClicks: 4, signups: 1 },
  { ref: 'seo-b', ctaClicks: null, signups: 2 },
];

// Non-empty, non-table lines of a conversions section (the text after the table).
function conversionNotesText(md, heading) {
  return section(md, heading).filter((l) => l.trim() !== '' && !l.trimStart().startsWith('|'));
}

function assertInOrder(text, fragments) {
  let at = -1;
  for (const fragment of fragments) {
    const i = text.indexOf(fragment, at + 1);
    assert.ok(i > at, `expected ${JSON.stringify(fragment)} after position ${at} in:\n${text}`);
    at = i;
  }
}

test('conversions [] renders «## Конверсии» and the no-signups sentence instead of an empty table (ru and en)', () => {
  const ru = buildTrackReport(input({ conversions: [] })).markdown;
  const ruSection = section(ru, '## Конверсии');
  assert.equal(ruSection.some((l) => l.trimStart().startsWith('|')), false, 'no table for an empty list');
  assert.deepEqual(ruSection.filter((l) => l.trim() !== ''), [NO_SIGNUPS_RU]);
  assert.equal(lines(ru).includes(`**Конверсии:** ${NC_RU}`), false);

  const en = buildTrackReport(input({ conversions: [], uiLocale: 'en' })).markdown;
  const enSection = section(en, '## Conversions');
  assert.equal(enSection.some((l) => l.trimStart().startsWith('|')), false);
  assert.deepEqual(enSection.filter((l) => l.trim() !== ''), [NO_SIGNUPS_EN]);
});

test('conversionNotes adds «источник: imports/<file>» after the table; without notes the section is unchanged', () => {
  // Control: without conversionNotes the section ends at the last table row, as today.
  const plain = buildTrackReport(input({ conversions: IMPORT_CONVERSIONS })).markdown;
  assert.ok(plain.endsWith('| seo-b | нет данных | 2 |\n'), plain.slice(-200));
  assert.deepEqual(conversionNotesText(plain, '## Конверсии'), []);

  const md = buildTrackReport(
    input({ conversions: IMPORT_CONVERSIONS, conversionNotes: { undated: false, skipped: 0, files: ['signups.csv'] } }),
  ).markdown;
  assert.deepEqual(dataRows(section(md, '## Конверсии')).map(cells), [
    ['seo-a', '4', '1'],
    ['seo-b', 'нет данных', '2'],
  ]);
  assert.deepEqual(conversionNotesText(md, '## Конверсии'), ['источник: imports/signups.csv']);
  const nonEmpty = lines(md).filter((l) => l.trim() !== '');
  assert.equal(nonEmpty.at(-1), 'источник: imports/signups.csv', 'the source line ends the section');

  const en = buildTrackReport(
    input({
      uiLocale: 'en',
      conversions: IMPORT_CONVERSIONS,
      conversionNotes: { undated: false, skipped: 0, files: ['signups.csv'] },
    }),
  ).markdown;
  assert.deepEqual(conversionNotesText(en, '## Conversions'), ['source: imports/signups.csv']);
});

test('undated and skipped notes follow the source line in order; skipped 0 adds nothing (ru and en)', () => {
  const notes = { undated: true, skipped: 3, files: ['a-clicks.csv', 'b-signups.csv'] };
  const ru = buildTrackReport(input({ conversions: IMPORT_CONVERSIONS, conversionNotes: notes })).markdown;
  const ruNotes = conversionNotesText(ru, '## Конверсии');
  assert.ok(ruNotes[0].startsWith('источник: imports/'), ruNotes[0]);
  const ruText = ruNotes.join('\n');
  assertInOrder(ruText, ['источник: imports/', 'a-clicks.csv', 'b-signups.csv', UNDATED_RU, 'пропущено строк: 3']);

  const en = buildTrackReport(
    input({ uiLocale: 'en', conversions: IMPORT_CONVERSIONS, conversionNotes: notes }),
  ).markdown;
  const enText = conversionNotesText(en, '## Conversions').join('\n');
  assert.ok(enText.startsWith('source: imports/'), enText);
  assertInOrder(enText, ['source: imports/', 'a-clicks.csv', 'b-signups.csv', UNDATED_EN, 'rows skipped: 3']);

  // Dated, nothing skipped → only the source line.
  const quiet = buildTrackReport(
    input({ conversions: [], conversionNotes: { undated: false, skipped: 0, files: ['x.csv'] } }),
  ).markdown;
  assert.deepEqual(conversionNotesText(quiet, '## Конверсии'), [NO_SIGNUPS_RU, 'источник: imports/x.csv']);
});

// ─── Audit states and the folded content table ───
// `audit` has the workspace audit.json shape: { pages: { <url>: { date, blocked, error } } }.
// `blocked` holds hard codes only (an absent canonical is editorial and never in it).
// Layout pinned below: the content table, then a blank line and the fold line
// (only past 30 content pages), then a blank line and the audit note (only
// when a content page is closed by noindex), then the blank line before the
// next heading. Both extra lines stand on their own paragraph, so Markdown
// never reads them as a table row.

const INSIGHT = (slug) => `https://cards.example.com/insights/${slug}`;
const pad = (i) => String(i).padStart(2, '0');

// `count` surface pages /insights/p00…; impressions from `imps(i)` (0 → no GSC row).
// The inventory lists them in REVERSE url order so inventory order never equals
// the expected order by accident.
function manyPages(count, imps) {
  const pages = Array.from({ length: count }, (_, i) => ({ url: INSIGHT(`p${pad(i)}`), title: `P${pad(i)}`, impressions: imps(i) }));
  const inventory = [...pages].reverse().map((p) => ({ url: p.url, title: p.title, source: 'existing', surface: true }));
  const pageRows = pages
    .filter((p) => p.impressions > 0)
    .map((p) => ({ page: p.url, clicks: 0, impressions: p.impressions, ctr: 0, position: 10 }));
  return { pages, inventory, gsc: { pageRows, pageQueryRows: [] } };
}

const expectedOrder = (pages) =>
  [...pages].sort((a, b) => b.impressions - a.impressions || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0)).map((p) => p.url);

const rowUrl = (row) => cells(row)[0].match(/\]\((.+)\)$/)[1];

// The content section after its table: every line following the last `|` row.
function afterTable(md, heading = '## Контент') {
  const sec = section(md, heading);
  const last = sec.findLastIndex((l) => l.trimStart().startsWith('|'));
  assert.notEqual(last, -1, 'expected a content table');
  return sec.slice(last + 1);
}

const entry = (date, blocked, error = null) => ({ date, blocked, error });

test('a content page the audit found noindex reads «закрыта от индексации (аудит <date>)» whatever its impressions (ru and en)', () => {
  const audit = {
    pages: {
      // 120 impressions would read «достаточно данных»; noindex wins over the other codes too.
      [HOME]: entry('2026-10-10', ['robots_noindex', 'useful_text']),
      [MACHINE]: entry('2026-10-11', ['robots_noindex']),
    },
  };
  const rows = contentRows(buildTrackReport(input({ audit })).markdown);
  assert.equal(cells(rowForPage(rows, HOME, 'Example Cards — AI flashcards'))[5], 'закрыта от индексации (аудит 2026-10-10)');
  assert.deepEqual(cells(rowForPage(rows, MACHINE, 'How to make flashcards')).slice(1),
    ['0', '0', '—', '—', 'закрыта от индексации (аудит 2026-10-11)']);
  // Positive control: the page without an entry keeps its sample-floor state.
  assert.equal(cells(rowForPage(rows, PRICING, 'Pricing'))[5], 'рано судить — 12 из 30 показов');

  const enRows = contentRows_en(buildTrackReport(input({ uiLocale: 'en', audit })).markdown);
  assert.equal(cells(rowForPage(enRows, HOME, 'Example Cards — AI flashcards'))[5], 'closed to indexing (audit 2026-10-10)');
  assert.equal(cells(rowForPage(enRows, MACHINE, 'How to make flashcards'))[5], 'closed to indexing (audit 2026-10-11)');
});

function contentRows_en(md) {
  return dataRows(section(md, '## Content'));
}

test('other blocking codes read «блокирует индексацию — <codes> (аудит <date>)» in their order; an empty list changes nothing, an error alone reads «не загрузилась при аудите»', () => {
  const audit = {
    pages: {
      [MACHINE]: entry('2026-10-09', ['canonical', 'useful_text', 'redirect']),
      [PRICING]: entry('2026-10-09', []),
      [HOME]: entry('2026-10-09', [], 'TIMEOUT'),
    },
  };
  const rows = contentRows(buildTrackReport(input({ audit })).markdown);
  assert.equal(cells(rowForPage(rows, MACHINE, 'How to make flashcards'))[5],
    'блокирует индексацию — canonical, useful_text, redirect (аудит 2026-10-09)');
  assert.equal(cells(rowForPage(rows, PRICING, 'Pricing'))[5], 'рано судить — 12 из 30 показов');
  assert.equal(cells(rowForPage(rows, HOME, 'Example Cards — AI flashcards'))[5], 'не загрузилась при аудите (TIMEOUT) 2026-10-09');

  const enRows = contentRows_en(buildTrackReport(input({ uiLocale: 'en', audit })).markdown);
  assert.equal(cells(rowForPage(enRows, MACHINE, 'How to make flashcards'))[5],
    'blocks indexing — canonical, useful_text, redirect (audit 2026-10-09)');
  assert.equal(cells(rowForPage(enRows, HOME, 'Example Cards — AI flashcards'))[5], 'did not load in the audit (TIMEOUT) 2026-10-09');
  assert.equal(cells(rowForPage(enRows, PRICING, 'Pricing'))[5], 'too early — 12 of 30 impressions');
});

test('audit entries for pages outside the content table change nothing and add no note', () => {
  const plain = buildTrackReport(input()).markdown;
  const audit = {
    pages: {
      [LEGAL]: entry('2026-10-10', ['robots_noindex']), // in the inventory, not a content page
      [APP]: entry('2026-10-10', ['robots_noindex']), // not in the inventory at all
    },
  };
  assert.equal(buildTrackReport(input({ audit })).markdown, plain);
  assert.equal(buildTrackReport(input({ uiLocale: 'en', audit })).markdown, buildTrackReport(input({ uiLocale: 'en' })).markdown);

  // Positive control: the same entry on a content page does change the report.
  const closed = buildTrackReport(input({ audit: { pages: { [PRICING]: entry('2026-10-10', ['robots_noindex']) } } })).markdown;
  assert.notEqual(closed, plain);
});

test('content rows are ordered by impressions descending, then URL; exactly 30 pages are all shown with no fold line', () => {
  // Two ties (40 and 0) whose inventory order is the reverse of URL order.
  const { pages, inventory, gsc } = manyPages(30, (i) => (i === 3 || i === 7 ? 40 : i % 4 === 0 ? 0 : 5 + ((i * 37) % 90)));
  const md = buildTrackReport(input({ inventory, gsc })).markdown;
  const rows = contentRows(md);
  assert.equal(rows.length, 30);
  assert.deepEqual(rows.map(rowUrl), expectedOrder(pages));
  const p03 = rows.map(rowUrl).indexOf(INSIGHT('p03'));
  assert.equal(rows.map(rowUrl)[p03 + 1], INSIGHT('p07'), 'the 40-impression tie goes by URL');
  assert.deepEqual(afterTable(md), [''], 'nothing follows the table but the blank line before the next heading');
});

test('31 content pages show the top 30, then a blank line and «…и ещё 1 страница контента без показов» (ru and en)', () => {
  const { pages, inventory, gsc } = manyPages(31, (i) => (i === 30 ? 0 : 100 + i));
  const md = buildTrackReport(input({ inventory, gsc })).markdown;
  const rows = contentRows(md);
  assert.equal(rows.length, 30);
  assert.deepEqual(rows.map(rowUrl), expectedOrder(pages).slice(0, 30));
  assert.equal(rows.some((r) => r.includes(INSIGHT('p30'))), false, 'the page with no impressions is folded');
  assert.deepEqual(afterTable(md), ['', '…и ещё 1 страница контента без показов', '']);

  const en = buildTrackReport(input({ uiLocale: 'en', inventory, gsc })).markdown;
  assert.deepEqual(afterTable(en, '## Content'), ['', '…and 1 more content page with no impressions', '']);
});

test('the fold line counts the folded pages that have impressions: «…и ещё 4 страницы контента — у 2 есть показы» (ru and en)', () => {
  // 34 pages: 32 with impressions 3…, two with 0 → folded: the two smallest positives and the two zeros.
  const { pages, inventory, gsc } = manyPages(34, (i) => (i === 5 || i === 9 ? 0 : 3 + i));
  const md = buildTrackReport(input({ inventory, gsc })).markdown;
  const rows = contentRows(md);
  assert.deepEqual(rows.map(rowUrl), expectedOrder(pages).slice(0, 30));
  assert.deepEqual(afterTable(md), ['', '…и ещё 4 страницы контента — у 2 есть показы', '']);

  const en = buildTrackReport(input({ uiLocale: 'en', inventory, gsc })).markdown;
  assert.deepEqual(afterTable(en, '## Content'), ['', '…and 4 more content pages, 2 with impressions', '']);
});

test('the fold line follows the Russian plural forms: 2 страницы, 5 страниц, 21 страница; English page/pages', () => {
  const foldLine = (count, uiLocale) => {
    const { inventory, gsc } = manyPages(count, () => 0);
    const md = buildTrackReport(input({ uiLocale, inventory, gsc })).markdown;
    return afterTable(md, uiLocale === 'en' ? '## Content' : '## Контент')[1];
  };
  assert.equal(foldLine(32, 'ru'), '…и ещё 2 страницы контента без показов');
  assert.equal(foldLine(35, 'ru'), '…и ещё 5 страниц контента без показов');
  assert.equal(foldLine(51, 'ru'), '…и ещё 21 страница контента без показов');
  assert.equal(foldLine(32, 'en'), '…and 2 more content pages with no impressions');
});

test('a note under the table counts noindex pages among the audited content pages: «аудит: 2 из 5 …» (ru and en)', () => {
  const { inventory, gsc } = manyPages(8, (i) => 10 * (i + 1));
  const audit = {
    pages: {
      [INSIGHT('p00')]: entry('2026-10-10', ['robots_noindex']),
      [INSIGHT('p01')]: entry('2026-10-10', ['robots_noindex', 'canonical']),
      [INSIGHT('p02')]: entry('2026-10-10', ['canonical']),
      [INSIGHT('p03')]: entry('2026-10-10', []),
      [INSIGHT('p04')]: entry('2026-10-10', [], 'TIMEOUT'),
      // Not content pages: neither counted above nor below the line.
      [LEGAL]: entry('2026-10-10', ['robots_noindex']),
      'https://cards.example.com/elsewhere': entry('2026-10-10', ['robots_noindex']),
    },
  };
  const inv = [...inventory, { url: LEGAL, title: 'Legal', source: 'existing', surface: false }];
  const md = buildTrackReport(input({ inventory: inv, gsc, audit })).markdown;
  assert.equal(contentRows(md).length, 8, 'no fold under 30 pages');
  assert.deepEqual(afterTable(md), ['', 'аудит: 2 из 5 проверенных страниц контента закрыты от индексации', '']);

  const en = buildTrackReport(input({ uiLocale: 'en', inventory: inv, gsc, audit })).markdown;
  assert.deepEqual(afterTable(en, '## Content'), ['', 'audit: 2 of 5 checked content pages are closed to indexing', '']);

  // No noindex among the content pages → no note, even with other entries.
  const { [INSIGHT('p00')]: _a, [INSIGHT('p01')]: _b, ...rest } = audit.pages;
  const quiet = buildTrackReport(input({ inventory: inv, gsc, audit: { pages: rest } })).markdown;
  assert.deepEqual(afterTable(quiet), ['']);
});

test('with a fold and a note, the fold line comes first, then the note, each after a blank line', () => {
  const { inventory, gsc } = manyPages(35, (i) => (i < 33 ? 50 + i : 0));
  const audit = {
    pages: {
      [INSIGHT('p33')]: entry('2026-10-10', ['robots_noindex']), // folded (0 impressions), still counted
      [INSIGHT('p34')]: entry('2026-10-10', ['robots_noindex']),
      [INSIGHT('p32')]: entry('2026-10-10', ['canonical']),
    },
  };
  const md = buildTrackReport(input({ inventory, gsc, audit })).markdown;
  assert.deepEqual(afterTable(md), [
    '',
    '…и ещё 5 страниц контента — у 3 есть показы',
    '',
    'аудит: 2 из 3 проверенных страниц контента закрыты от индексации',
    '',
  ]);
});

test('Search Console not connected: the cells stay «нет данных — не подключено» but an audited page shows its audit state', () => {
  const audit = {
    pages: {
      [PRICING]: entry('2026-10-10', ['robots_noindex']),
      [MACHINE]: entry('2026-10-10', ['useful_text']),
    },
  };
  const md = buildTrackReport(input({ gsc: null, audit })).markdown;
  const rows = contentRows(md);
  assert.deepEqual(cells(rowForPage(rows, PRICING, 'Pricing')).slice(1), [NC_RU, NC_RU, NC_RU, NC_RU, 'закрыта от индексации (аудит 2026-10-10)']);
  assert.deepEqual(cells(rowForPage(rows, MACHINE, 'How to make flashcards')).slice(1),
    [NC_RU, NC_RU, NC_RU, NC_RU, 'блокирует индексацию — useful_text (аудит 2026-10-10)']);
  assert.deepEqual(cells(rowForPage(rows, HOME, 'Example Cards — AI flashcards')).slice(1), Array(5).fill(NC_RU));

  const en = buildTrackReport(input({ uiLocale: 'en', gsc: null, audit })).markdown;
  assert.deepEqual(cells(rowForPage(contentRows_en(en), PRICING, 'Pricing')).slice(1),
    [NC_EN, NC_EN, NC_EN, NC_EN, 'closed to indexing (audit 2026-10-10)']);
});

test('Search Console not connected: content rows go by URL, and past 30 pages the table still folds', () => {
  const { pages, inventory } = manyPages(33, () => 0);
  const md = buildTrackReport(input({ gsc: null, inventory })).markdown;
  const rows = contentRows(md);
  assert.deepEqual(rows.map(rowUrl), pages.map((p) => p.url).sort().slice(0, 30));
  const after = afterTable(md);
  assert.equal(after.length, 3, after.join('\n'));
  assert.equal(after[0], '');
  assert.ok(after[1].startsWith('…и ещё 3 страницы контента'), after[1]);
  assert.equal(after[2], '');
});

// ─── Audit errors, escaped cells, one plural ───
// Fixtures on example.com.

const EX = (p) => `https://example.com${p}`;

function exInput(overrides = {}) {
  return input({
    site: 'example.com',
    brandTerms: ['example'],
    inventory: [
      { url: EX('/'), title: 'Example home', source: 'existing', surface: true },
      { url: EX('/pricing'), title: 'Pricing', source: 'existing', surface: true },
      { url: EX('/guide'), title: 'Guide', source: 'machine', surface: false },
    ],
    gsc: {
      pageRows: [
        { page: EX('/'), clicks: 6, impressions: 120, ctr: 0.05, position: 7.24 },
        { page: EX('/pricing'), clicks: 1, impressions: 12, ctr: 1 / 12, position: 15.3 },
      ],
      pageQueryRows: [
        { page: EX('/'), query: 'example', clicks: 5, impressions: 100, ctr: 0.05, position: 1.2 },
        { page: EX('/pricing'), query: 'flashcards | decks', clicks: 1, impressions: 50, ctr: 0.02, position: 9.0 },
      ],
    },
    ...overrides,
  });
}

// A table row split on unescaped pipes only.
function mdCells(row) {
  return row.trim().split(/(?<!\\)\|/).map((c) => c.trim()).slice(1, -1);
}

test('a content page whose audit entry has an error and no codes reads «не загрузилась при аудите (<error>) <date>», not its normal state (ru and en)', () => {
  const audit = { pages: { [EX('/')]: entry('2026-10-12', [], 'IO') } };
  const rowOf = (md, heading) => dataRows(section(md, heading)).find((r) => r.startsWith(`| [Example home](${EX('/')}) |`));

  const ru = buildTrackReport(exInput({ audit })).markdown;
  assert.deepEqual(cells(rowOf(ru, '## Контент')).slice(1), ['120', '6', '5,0 %', '7,2', 'не загрузилась при аудите (IO) 2026-10-12']);
  const en = buildTrackReport(exInput({ uiLocale: 'en', audit })).markdown;
  assert.equal(cells(rowOf(en, '## Content'))[5], 'did not load in the audit (IO) 2026-10-12');

  // Positive control: without the entry the page reads its normal state.
  assert.equal(cells(rowOf(buildTrackReport(exInput()).markdown, '## Контент'))[5], ENOUGH_RU);
});

test('an audit entry with blocking codes keeps today\'s text even when it also has an error (ru and en)', () => {
  const audit = {
    pages: {
      [EX('/')]: entry('2026-10-12', ['robots_noindex'], 'IO'),
      [EX('/pricing')]: entry('2026-10-12', ['canonical'], 'IO'),
    },
  };
  const ru = dataRows(section(buildTrackReport(exInput({ audit })).markdown, '## Контент'));
  assert.equal(cells(rowForPage(ru, EX('/'), 'Example home'))[5], 'закрыта от индексации (аудит 2026-10-12)');
  assert.equal(cells(rowForPage(ru, EX('/pricing'), 'Pricing'))[5], 'блокирует индексацию — canonical (аудит 2026-10-12)');
  const en = dataRows(section(buildTrackReport(exInput({ uiLocale: 'en', audit })).markdown, '## Content'));
  assert.equal(cells(rowForPage(en, EX('/'), 'Example home'))[5], 'closed to indexing (audit 2026-10-12)');
});

test('a page title with «|» stays in its column of the content table, written as «\\|» (ru and en)', () => {
  const inventory = [
    { url: EX('/'), title: 'Example | Home', source: 'existing', surface: true },
    { url: EX('/pricing'), title: 'Pricing', source: 'existing', surface: true },
  ];
  for (const [uiLocale, heading] of [
    ['ru', '## Контент'],
    ['en', '## Content'],
  ]) {
    const table = section(buildTrackReport(exInput({ uiLocale, inventory })).markdown, heading).filter((l) => l.startsWith('|'));
    const width = mdCells(table[0]).length;
    assert.equal(width, 6);
    for (const row of table.slice(2)) assert.equal(mdCells(row).length, width, row);
    const home = table.slice(2).find((r) => r.includes(EX('/') + ')'));
    assert.equal(mdCells(home)[0], `[Example \\| Home](${EX('/')})`, home);
  }
});

test('a query with «|» stays in its column of the queries table, written as «\\|»', () => {
  const table = section(buildTrackReport(exInput()).markdown, '## Запросы').filter((l) => l.startsWith('|'));
  const width = mdCells(table[0]).length;
  assert.equal(width, 5);
  const row = table.slice(2).find((r) => r.includes('flashcards'));
  assert.deepEqual(mdCells(row), ['flashcards \\| decks', '/pricing', '50', '1', '']);
  for (const r of table.slice(2)) assert.equal(mdCells(r).length, width, r);
});

test('Russian plural outputs stay as they were for 0, 1, 2, 5, 11, 21, 22 and 111', () => {
  const forms = ['действие', 'действия', 'действий'];
  assert.equal(ruPlural(0, ...forms), 'действий');
  const propose = (n) => {
    const actions = Array.from({ length: n }, (_, i) => ({ text: `a${i}` }));
    return lineStartingWith(buildTrackReport(exInput({ actions })).markdown, '**Что предлагаю:** ');
  };
  const expected = { 1: 'действие', 2: 'действия', 5: 'действий', 11: 'действий', 21: 'действие', 22: 'действия', 111: 'действий' };
  for (const [n, word] of Object.entries(expected)) {
    assert.equal(propose(Number(n)), `**Что предлагаю:** ${n} ${word} — см. «Действия»`);
  }
  const more = (n) => {
    const pageRows = Array.from({ length: n + 1 }, (_, i) => ({ page: EX(`/p${i}`), clicks: 0, impressions: 1000 - i, ctr: 0, position: 5 }));
    const md = buildTrackReport(exInput({ topPages: 1, gsc: { pageRows, pageQueryRows: [] } })).markdown;
    return section(md, '## Топ страниц').find((l) => l.startsWith('…'));
  };
  const pages = { 1: 'страница', 2: 'страницы', 5: 'страниц', 11: 'страниц', 21: 'страница', 22: 'страницы', 111: 'страниц' };
  for (const [n, word] of Object.entries(pages)) assert.equal(more(Number(n)), `…и ещё ${n} ${word} с показами`);
});

test('report.mjs takes the Russian plural from plural.mjs and has none of its own', async () => {
  const source = await readFile(new URL('../scripts/lib/report.mjs', import.meta.url), 'utf8');
  const importsIt = /import\s*\{[^}]*\bruPlural\b[^}]*\}\s*from\s*['"]\.\/plural\.mjs['"]/;
  const ownPlural = /function\s+\w*plural\w*\s*\(|(?:const|let|var)\s+\w*plural\w*\s*=/i;
  // Positive controls: each pattern trips on what it is meant to catch.
  assert.match("import { ruPlural } from './plural.mjs';", importsIt);
  assert.match('function plural(n, one, few, many) {', ownPlural);
  assert.match('const ruPlural2 = (n) => n;', ownPlural);

  assert.match(source, importsIt);
  assert.doesNotMatch(source, ownPlural);
});

// A participant read «бренд 83 %» as a share of queries and «Бренд» as a yes/no flag
// about the page: the share is a share of impressions, and the column says what it marks.
test('the query column is «С названием»; a live page sent to search engines reads «отправлено <date>, ещё не в индексе» until it is indexed', () => {
  const live = { url: MACHINE, title: 'How to make flashcards', source: 'machine', surface: false, state: 'live', receipts: { indexnow: { at: '2026-10-09T05:00:00Z', status: 200 }, gsc_sitemap: { at: '2026-10-10T05:00:00Z' } } };
  const indexed = { ...live, state: 'indexed' };
  const ru = buildTrackReport(input({ inventory: [...fixtureInventory().filter((p) => p.url !== MACHINE), live] })).markdown;
  assert.ok(section(ru, '## Запросы').some((l) => l.startsWith('| Запрос | Страница | Показы | Клики | С названием |')));
  assert.equal(cells(rowForPage(contentRows(ru), MACHINE, live.title))[5], 'отправлено 9 октября, ещё не в индексе');

  const after = buildTrackReport(input({ inventory: [...fixtureInventory().filter((p) => p.url !== MACHINE), indexed] })).markdown;
  assert.equal(cells(rowForPage(contentRows(after), MACHINE, live.title))[5], 'рано судить — 0 из 30 показов');

  const en = buildTrackReport(input({ uiLocale: 'en', inventory: [live] })).markdown;
  assert.ok(en.includes('| submitted October 9, not indexed yet |'), en);
  assert.ok(en.includes('with the product\'s name 83% of impressions'), en);
});

// «Отправлено» is what run.mjs counts as sent: an IndexNow refusal or a network error is
// no submission, and the date is the one of the receipt that counts.
test('a live page whose IndexNow ping was refused or never answered is not «отправлено»; a sitemap receipt gives its own date', () => {
  const base = { url: MACHINE, title: 'How to make flashcards', source: 'machine', surface: false, state: 'live', live: { at: '2026-10-08T05:00:00Z', commit: 'c1' } };
  const stateOf = (receipts) => {
    const ru = buildTrackReport(input({ inventory: [...fixtureInventory().filter((p) => p.url !== MACHINE), { ...base, receipts }] })).markdown;
    return cells(rowForPage(contentRows(ru), MACHINE, base.title))[5];
  };
  assert.doesNotMatch(stateOf({ indexnow: { at: '2026-10-09T05:00:00Z', status: 403 } }), /отправлено/);
  assert.doesNotMatch(stateOf({ indexnow: { at: '2026-10-09T05:00:00Z', error: 'connect ECONNRESET' } }), /отправлено/);
  assert.equal(stateOf({ indexnow: { at: '2026-10-09T05:00:00Z', status: 403 }, gsc_sitemap: { at: '2026-10-10T05:00:00Z' } }), 'отправлено 10 октября, ещё не в индексе');
  // A receipt from before the version that is live went out for the old page.
  assert.doesNotMatch(stateOf({ gsc_sitemap: { at: '2026-10-01T05:00:00Z' } }), /отправлено/);
});
