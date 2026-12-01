// Improve run: acceptance tests for scripts/improve.mjs.
//
// API under test (pinned):
//   runImprove({ site, home, env, now }) → Promise<{ reportPath, candidates }>
//     candidates = { ctr, striking, gap, overlap, not_indexed, decay, traction, audit_first }
//     Each rule list holds at most 10 candidates, ordered by impressions descending,
//     then subject ascending. A candidate is
//       { rule, subject, numbers, plan }
//     rule    = the list's key ('ctr', 'striking', …);
//     subject = the page URL (ctr, striking, not_indexed, decay) or the query (gap, overlap);
//     numbers = an object with the values it was judged on; the keys pinned here are
//       ctr/striking: impressions, clicks, ctr, position (ctr adds median, null without
//         a band of 3, and test: 'median' or 'absolute')
//       gap: impressions (summed over our pages), position (our best)
//       overlap: impressions (summed), pages: [{ url, impressions }] (the qualifying pages)
//       decay: clicks_before (comparison snapshot), clicks (latest)
//     plan    = the one suggested plan line (a string).
//     audit_first items are { rule: 'audit_first', subject: <url>, blocked: [codes] }.
//   CLI: node scripts/improve.mjs --site <host>
//     stdout: the report path, then the three head lines. Exit 0 written, 2 usage,
//     1 IMPROVE_NO_CONFIG / IMPROVE_NO_DATA / IMPROVE_BAD_DATA (code on stderr).
//
// Readings pinned here:
//   - Snapshots are <ws>/data/track-<window end>.json, the shape track writes. The latest is
//     the one with the latest window end; the comparison is the latest one whose window.end
//     is strictly before the latest window.start (an end equal to the start overlaps).
//   - The floor is impressions >= 30. CTR bands are [1, 3], (3, 6], (6, 10]; a band median
//     counts every snapshot page at or above the floor in that band, the page itself and
//     pages missing from pages.json included; a band of fewer than 3 such pages yields no
//     median; a `median` candidate needs ctr < median / 2 (exactly half is not one). An
//     `absolute` candidate is a content page in a band with impressions >= 300 and ctr < 0.01,
//     whatever the band holds; when both hold the test is `median`.
//   - The ctr and position numbers are the snapshot's own values.
//   - gap: summed impressions >= 30, best (lowest) position > 10, no content-page row.
//   - overlap: a page qualifies with impressions >= 10 and impressions / query total >= 0.2;
//     the shares are of impressions, never clicks; one qualifying page must be content.
//   - not_indexed: source 'machine', state 'live', now - live.at > 14 days strictly, and the
//     inspection is not (verdict PASS and coverageState saying indexed). Its impressions
//     for ordering are the latest snapshot's page impressions, 0 when the page has no row.
//   - decay: content page, comparison clicks >= 10, (latest - comparison) / comparison <= -0.30,
//     judged on clicks only; ordering uses the latest snapshot's impressions.
//   - Blocked = audit.json pages[url].blocked is a non-empty array. audit_first lists, once,
//     each blocked page that would otherwise be a ctr, striking or decay candidate; a blocked
//     page that qualifies for none of them is not listed.
//   - Rule counts in the head and the log are the counts found before the cap of 10;
//     «кандидатов N» is the sum of the seven rules and does not include audit_first.
//   - Report: <ws>/reports/<now date>-improve.md, then -improve-2.md, -improve-3.md …
//     The head is the three bold lines of track's style before the first «## » heading.
//     Each rule section has a «## » heading that is a sentence with no rule code
//     (HEADINGS below), in the order ctr, striking, gap, overlap, not_indexed, decay,
//     traction; audit first has a «## » heading containing «сначала аудит» / «audit first»
//     (any case). A rule section with candidates has a table and each candidate's `plan`
//     string; one over the cap has a line «ещё N» (EN «N more»); a rule with none has no
//     section, except decay without an earlier window, which says it is too early.
//   - The head names the window and what was found in words («нашёл N мест, где можно
//     добрать клики: …»), dates in the user's convention; the log line keeps the counts.
//   - Numbers in the tables use track's format: integers grouped per locale, CTR with one
//     decimal and «%» (RU «0,5 %», EN «0.5%»), position with one decimal.
//   - Log line: «- <date> <time> UTC · improve · кандидатов … · track-<end>.json» through
//     appendLog, the exact words of the spec, no report path; it ends with the snapshot used.
//   - Only 28-day snapshots count (end − start + 1 = 28). improve runs once per snapshot:
//     when the newest improve log line that names a snapshot names the latest one, it
//     writes no report, returns { unchanged: true, snapshot } and logs
//     «нового среза нет — последний <name>» / "no new snapshot — latest <name>".
//   - Stale: (now's UTC date − latest window.end) > 10 days adds
//     «данные устарели: последний срез заканчивается <end>» to the «Что произошло» line.
//   - A `|` in any table cell is written as `\|`.
//
// Boundaries: a fresh temp home per test, snapshots written as JSON fixtures, a fixed
// clock. No network at all. The module is imported lazily per test, so each test fails
// on its own while scripts/improve.mjs does not exist.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMPROVE_SCRIPT = path.join(REPO, 'scripts', 'improve.mjs');
const load = () => import('../scripts/improve.mjs');

const SITE = 'cards.example.com';
const NOW = new Date('2026-10-13T09:00:00Z');
const REPORT_NAME = '2026-10-13-improve.md';
const U = (p) => `https://cards.example.com${p}`;

const RU_CONFIG = { ui_locale: 'ru', brand_terms: ['example cards'], gsc: { property: 'https://cards.example.com/' } };
const EN_CONFIG = { ...RU_CONFIG, ui_locale: 'en' };

const LATEST = { start: '2026-09-15', end: '2026-10-12' };
const PRIOR = { start: '2026-08-18', end: '2026-09-14' };

const RULE_KEYS = ['ctr', 'striking', 'gap', 'overlap', 'not_indexed', 'decay', 'traction'];
// The section headings the owner reads, RU and EN: sentences, no rule codes.
const HEADINGS = {
  ctr: ['Заголовок и описание собирают мало кликов', 'Title and description earn few clicks'],
  striking: ['Почти в топе', 'Almost in the top'],
  gap: ['Запрос без своей страницы', 'A query without its own page'],
  overlap: ['Две страницы на один запрос', 'Two pages on one query'],
  not_indexed: ['На сайте, но не в индексе', 'Live but not indexed'],
  decay: ['Клики падают', 'Clicks are falling'],
  traction: ['Страница набирает показы: рядом можно написать ещё', 'A page gains impressions: more can go next to it'],
};
const isRuleHeading = (line, rule) => HEADINGS[rule].some((h) => line === `## ${h}`);
const HEAD_RU = ['**Что произошло:**', '**Что предлагаю:**', '**Что нужно от тебя:**'];
const HEAD_EN = ['**What happened:**', '**What I propose:**', '**What I need from you:**'];

// ─── Fixture builders ───

const content = (p, extra = {}) => ({ url: U(p), title: p, source: 'existing', surface: true, ...extra });
const nonContent = (p) => ({ url: U(p), title: p, source: 'existing', surface: false });
const machine = (p, extra = {}) => ({ url: U(p), title: p, source: 'machine', surface: false, ...extra });

// [path, impressions, clicks, position] → snapshot page row.
const page = (p, impressions, clicks, position) => ({
  url: U(p),
  impressions,
  clicks,
  ctr: impressions ? clicks / impressions : 0,
  position,
});
// [path, query, impressions, clicks, position] → snapshot page+query row.
const pq = (p, query, impressions, clicks, position) => ({
  url: U(p),
  query,
  impressions,
  clicks,
  ctr: impressions ? clicks / impressions : 0,
  position,
});

function snapshot(window, pages = [], pageQueries = []) {
  return {
    window,
    first_incomplete_date: null,
    property: 'https://cards.example.com/',
    pages,
    page_queries: pageQueries,
  };
}

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-improve-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

const wsDir = (home, site = SITE) => path.join(home, 'seo-machine', site);

// snapshots: array of snapshot objects (named by window.end) or [name, rawText] pairs.
async function setup(t, { site = SITE, config = RU_CONFIG, pages, audit, snapshots = [], plan } = {}) {
  const home = await tempHome(t);
  const ws = wsDir(home, site);
  await mkdir(ws, { recursive: true });
  if (config !== null) await writeFile(path.join(ws, 'config.json'), JSON.stringify(config, null, 2));
  if (pages !== undefined) await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  if (audit !== undefined) await writeFile(path.join(ws, 'audit.json'), JSON.stringify(audit, null, 2));
  if (plan !== undefined) await writeFile(path.join(ws, 'plan.md'), plan);
  if (snapshots.length) {
    const dir = path.join(ws, 'data');
    await mkdir(dir, { recursive: true });
    for (const s of snapshots) {
      if (Array.isArray(s)) await writeFile(path.join(dir, s[0]), s[1]);
      else await writeFile(path.join(dir, `track-${s.window.end}.json`), JSON.stringify(s, null, 2));
    }
  }
  return { home, ws };
}

async function run(home, extra = {}) {
  const { runImprove } = await load();
  return runImprove({ site: SITE, home, env: {}, now: NOW, ...extra });
}

const subjects = (list) => list.map((c) => c.subject);

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function logEntries(text) {
  return text.split('\n').filter((l) => l.startsWith('- '));
}

// Lines of the «## » section whose heading contains `needle` (string or RegExp), up to the next heading.
function section(md, needle) {
  const all = md.split('\n');
  const matches = (l) => l.startsWith('## ') && (needle instanceof RegExp ? needle.test(l) : l.includes(needle));
  const starts = all.map((l, i) => (matches(l) ? i : -1)).filter((i) => i !== -1);
  assert.equal(starts.length, 1, `expected one heading matching ${needle}`);
  const rest = all.slice(starts[0] + 1);
  const end = rest.findIndex((l) => /^#{1,2} /.test(l));
  return end === -1 ? rest : rest.slice(0, end);
}
const ruleSection = (md, rule) => section(md, new RegExp(`^## (${HEADINGS[rule].map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`));
const tableRows = (lines) => lines.filter((l) => l.startsWith('|')).slice(2);
const nonEmpty = (lines) => lines.filter((l) => l.trim() !== '');

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [IMPROVE_SCRIPT, ...args], { env, cwd: REPO, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

async function cliEnv(home) {
  const emptyBin = path.join(home, 'empty-bin');
  await mkdir(emptyBin, { recursive: true });
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;
  return env;
}

// ─── The full fixture: every rule has candidates, counts differ per rule ───
// ctr 1 · striking 2 · gap 1 · overlap 1 · not_indexed 3 · decay 1 → 9; one page audit-first.

const FULL_PAGES = [
  content('/ctr-low'),
  content('/near'),
  content('/near2'),
  content('/fading'),
  content('/blocked'),
  nonContent('/a2'),
  machine('/m-old', {
    state: 'live',
    live: { at: '2026-09-01T10:00:00Z' },
    receipts: { inspection: { at: '2026-10-01T10:00:00Z', verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed' } },
  }),
  machine('/m-two', { state: 'live', live: { at: '2026-09-02T10:00:00Z' } }),
  machine('/m-three', { state: 'live', live: { at: '2026-09-03T10:00:00Z' } }),
];
const FULL_AUDIT = { pages: { [U('/blocked')]: { date: '2026-10-12', blocked: ['robots_noindex'], error: null } } };
const FULL_LATEST = snapshot(
  LATEST,
  [
    page('/ctr-low', 200, 2, 2.0), // ctr 0.01 in [1,3] with two pages at 0.2 → median 0.2
    page('/a1', 100, 20, 1.5), // not in pages.json
    page('/a2', 100, 20, 2.5), // in pages.json, not content
    page('/near', 150, 3, 12),
    page('/near2', 40, 0, 18),
    page('/fading', 380, 12, 5.5),
    page('/blocked', 90, 1, 9),
  ],
  [
    pq('/a1', 'flashcards for spanish', 20, 0, 14),
    pq('/a2', 'flashcards for spanish', 25, 0, 11),
    pq('/near', 'spaced repetition', 60, 2, 9),
    pq('/a2', 'spaced repetition', 20, 0, 13),
    pq('/a1', 'example cards app', 100, 10, 15),
  ],
);
const FULL_PRIOR = snapshot(PRIOR, [page('/fading', 400, 40, 5), page('/near', 100, 3, 14)]);

function fullFixture(t, extra = {}) {
  return setup(t, {
    pages: FULL_PAGES,
    audit: FULL_AUDIT,
    snapshots: [FULL_PRIOR, FULL_LATEST],
    ...extra,
  });
}

// ─── Inputs, candidates and output ─────────────────────────────────────

describe('improve: result and report', () => {
  test('returns the report path and the candidates of every rule, each with its rule, subject, numbers and plan line', async (t) => {
    const { home, ws } = await fullFixture(t);

    const result = await run(home);

    assert.equal(result.reportPath, path.join(ws, 'reports', REPORT_NAME));
    assert.deepEqual(Object.keys(result.candidates).sort(), [...RULE_KEYS, 'audit_first'].sort());
    const c = result.candidates;
    assert.deepEqual(subjects(c.ctr), [U('/ctr-low')]);
    assert.deepEqual(subjects(c.striking), [U('/near'), U('/near2')]);
    assert.deepEqual(subjects(c.gap), ['flashcards for spanish']);
    assert.deepEqual(subjects(c.overlap), ['spaced repetition']);
    assert.deepEqual(subjects(c.not_indexed), [U('/m-old'), U('/m-three'), U('/m-two')]);
    assert.deepEqual(subjects(c.decay), [U('/fading')]);
    assert.deepEqual(c.audit_first.map((a) => [a.subject, a.blocked]), [[U('/blocked'), ['robots_noindex']]]);
    for (const rule of RULE_KEYS) {
      for (const cand of c[rule]) {
        assert.equal(cand.rule, rule);
        assert.equal(typeof cand.numbers, 'object');
        assert.notEqual(cand.numbers, null);
        assert.equal(typeof cand.plan, 'string');
        assert.notEqual(cand.plan.trim(), '', `${rule} plan line`);
      }
    }
    // The numbers it was judged on.
    assert.equal(c.ctr[0].numbers.impressions, 200);
    assert.equal(c.ctr[0].numbers.ctr, 0.01);
    assert.equal(c.ctr[0].numbers.position, 2);
    assert.equal(c.ctr[0].numbers.median, 0.2);
    assert.equal(c.ctr[0].numbers.test, 'median');
    assert.equal(c.gap[0].numbers.impressions, 45);
    assert.equal(c.gap[0].numbers.position, 11);
    assert.equal(c.overlap[0].numbers.impressions, 80);
    assert.deepEqual(c.decay[0].numbers.clicks_before, 40);
    assert.deepEqual(c.decay[0].numbers.clicks, 12);
  });

  test('writes one Russian log line with the count per rule', async (t) => {
    const { home, ws } = await fullFixture(t);

    await run(home);

    assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
      '- 2026-10-13 09:00 UTC · improve · кандидатов 12 · ctr 1 · рядом с топом 2 · пробелы 1 · пересечения 1 · не в индексе 3 · спад 1 · сильные 3 · track-2026-10-12.json',
    ]);
  });

  test('writes the log line in English when ui_locale is en', async (t) => {
    const { home, ws } = await fullFixture(t, { config: EN_CONFIG });

    await run(home);

    assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
      '- 2026-10-13 09:00 UTC · improve · candidates 12 · ctr 1 · striking 2 · gaps 1 · overlaps 1 · not indexed 3 · decay 1 · traction 3 · track-2026-10-12.json',
    ]);
  });

  test('the report opens with the three-line head, then one section per rule in rule order with a table and the plan lines', async (t) => {
    const { home } = await fullFixture(t);

    const result = await run(home);
    const md = await readFile(result.reportPath, 'utf8');
    const lines = md.split('\n');
    const firstSection = lines.findIndex((l) => l.startsWith('## '));
    assert.notEqual(firstSection, -1);
    const bold = lines.slice(0, firstSection).filter((l) => l.startsWith('**'));
    assert.deepEqual(bold.map((l) => HEAD_RU.find((h) => l.startsWith(h)) ?? l), HEAD_RU);

    const headingAt = RULE_KEYS.map((rule) => lines.findIndex((l) => isRuleHeading(l, rule)));
    assert.ok(!lines.some((l) => l.startsWith('## ') && l.includes('`')), 'no rule code in a heading');
    assert.ok(headingAt.every((i) => i !== -1), `every rule has a heading: ${headingAt}`);
    assert.deepEqual([...headingAt].sort((a, b) => a - b), headingAt, 'sections in rule order');

    for (const rule of RULE_KEYS) {
      const sec = ruleSection(md, rule);
      assert.equal(tableRows(sec).length, result.candidates[rule].length, `${rule} table rows`);
      for (const cand of result.candidates[rule]) {
        assert.ok(sec.some((l) => l.includes(cand.plan)), `${rule} section carries the plan line ${cand.plan}`);
      }
    }
    const audit = section(md, /сначала аудит/i).join('\n');
    assert.ok(audit.includes(U('/blocked')) || audit.includes('/blocked'), audit);
    assert.ok(audit.includes('robots_noindex'), audit);
  });

  test('a rule without candidates has no section; the head says what was found in words', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/only')],
      snapshots: [snapshot(LATEST, [page('/only', 100, 1, 12)])],
    });

    const result = await run(home);
    const md = await readFile(result.reportPath, 'utf8');

    assert.deepEqual(subjects(result.candidates.striking), [U('/only')]);
    for (const rule of ['ctr', 'gap', 'overlap', 'not_indexed']) {
      assert.deepEqual(result.candidates[rule], [], rule);
      assert.equal(md.split('\n').some((l) => isRuleHeading(l, rule)), false, `${rule}: no section`);
    }
    assert.equal(happenedLine(md).replace(/^\*\*Что произошло:\*\* [^:]+: /, ''), 'нашёл 2 места, где можно добрать клики: почти в топе 1, набирают показы 1');
    assert.equal(md.split('\n').find((l) => l.startsWith('**Что предлагаю:**')), '**Что предлагаю:** нашёл 2 места, где можно добрать клики: список ниже');
    // Positive control: the rule with a candidate has a table.
    assert.equal(tableRows(ruleSection(md, 'striking')).length, 1);
  });

  test('numbers in the report use the Russian format: grouped impressions, «0,5 %», «2,0»', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/big')],
      snapshots: [
        snapshot(LATEST, [page('/big', 1200, 6, 2), page('/p1', 1000, 300, 2), page('/p2', 1000, 300, 2), page('/p3', 1000, 300, 2)]),
      ],
    });

    const result = await run(home);
    const md = await readFile(result.reportPath, 'utf8');

    assert.deepEqual(subjects(result.candidates.ctr), [U('/big')]);
    const rows = tableRows(ruleSection(md, 'ctr')).filter((l) => l.includes('/big'));
    assert.equal(rows.length, 1);
    assert.ok(rows[0].includes('1 200'), rows[0]);
    assert.ok(rows[0].includes('0,5 %'), rows[0]);
    assert.ok(rows[0].includes('2,0'), rows[0]);
  });

  test('numbers in the report use the English format: «1,200», «0.5%», «2.0»', async (t) => {
    const { home } = await setup(t, {
      config: EN_CONFIG,
      pages: [content('/big')],
      snapshots: [
        snapshot(LATEST, [page('/big', 1200, 6, 2), page('/p1', 1000, 300, 2), page('/p2', 1000, 300, 2), page('/p3', 1000, 300, 2)]),
      ],
    });

    const result = await run(home);
    const md = await readFile(result.reportPath, 'utf8');

    const rows = tableRows(ruleSection(md, 'ctr')).filter((l) => l.includes('/big'));
    assert.equal(rows.length, 1);
    assert.ok(rows[0].includes('1,200'), rows[0]);
    assert.ok(rows[0].includes('0.5%'), rows[0]);
    assert.ok(rows[0].includes('2.0'), rows[0]);
    const lines = md.split('\n');
    const bold = lines.slice(0, lines.findIndex((l) => l.startsWith('## '))).filter((l) => l.startsWith('**'));
    assert.deepEqual(bold.map((l) => HEAD_EN.find((h) => l.startsWith(h)) ?? l), HEAD_EN);
  });

  test('a second and third run on the same day write -2 and -3 and never overwrite the first report', async (t) => {
    const { home, ws } = await fullFixture(t);
    // Each run needs a new snapshot: improve works once per snapshot.
    const newer = async (start, end) =>
      writeFile(path.join(ws, 'data', `track-${end}.json`), JSON.stringify({ ...FULL_LATEST, window: { start, end } }));

    const first = await run(home);
    await writeFile(first.reportPath, 'FIRST REPORT SENTINEL\n');
    await newer('2026-09-16', '2026-10-13');
    const second = await run(home);
    await newer('2026-09-17', '2026-10-14');
    const third = await run(home);

    assert.equal(first.reportPath, path.join(ws, 'reports', REPORT_NAME));
    assert.equal(second.reportPath, path.join(ws, 'reports', '2026-10-13-improve-2.md'));
    assert.equal(third.reportPath, path.join(ws, 'reports', '2026-10-13-improve-3.md'));
    assert.equal(await readFile(first.reportPath, 'utf8'), 'FIRST REPORT SENTINEL\n');
    assert.deepEqual((await readdir(path.join(ws, 'reports'))).sort(), [
      '2026-10-13-improve-2.md',
      '2026-10-13-improve-3.md',
      REPORT_NAME,
    ]);
    assert.equal(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')).length, 3);
  });

  test('never writes plan.md: an existing one stays byte for byte, a missing one is not created', async (t) => {
    const planText = '# План\n\n- [ ] /pricing · переписать\n';
    const withPlan = await fullFixture(t, { plan: planText });
    await run(withPlan.home);
    assert.equal(await readFile(path.join(withPlan.ws, 'plan.md'), 'utf8'), planText);

    const withoutPlan = await fullFixture(t);
    const result = await run(withoutPlan.home);
    assert.equal(await exists(path.join(withoutPlan.ws, 'plan.md')), false);
    // Positive control: the same run did write its report.
    assert.equal(await exists(result.reportPath), true);
  });

  test('the script makes no network call: it imports no HTTP client and no Search Console client', async () => {
    const source = await readFile(IMPROVE_SCRIPT, 'utf8');
    const forbidden = [/\bfetch\s*\(/, /['"]node:https?['"]/, /['"]node:net['"]/, /lib\/gsc\.mjs/, /lib\/fetch\.mjs/];
    // Positive control: each pattern trips on a line it is meant to catch.
    const trips = ["await fetch('x')", "import http from 'node:http'", "import net from 'node:net'", "from './lib/gsc.mjs'", "from './lib/fetch.mjs'"];
    forbidden.forEach((re, i) => assert.match(trips[i], re));
    for (const re of forbidden) assert.doesNotMatch(source, re);
  });
});

// ─── ctr ───────────────────────────────────────────────────────────────

describe('improve: ctr (title and description)', () => {
  test('a content page at the floor of 30 impressions qualifies, one at 29 does not', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/c30'), content('/c29')],
      snapshots: [
        snapshot(LATEST, [
          page('/c30', 30, 0, 2),
          page('/c29', 29, 0, 2),
          page('/b1', 100, 20, 2),
          page('/b2', 100, 20, 2),
          page('/b3', 100, 20, 2),
        ]),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.ctr), [U('/c30')]);
  });

  test('CTR exactly half the band median is not a candidate; just below half is', async (t) => {
    const peers = [page('/m1', 100, 10, 2), page('/m2', 200, 20, 2)]; // both 0.1 → median 0.1 with the page
    const atHalf = await setup(t, {
      pages: [content('/half')],
      snapshots: [snapshot(LATEST, [page('/half', 100, 5, 2), ...peers])], // 0.05
    });
    const below = await setup(t, {
      pages: [content('/below')],
      snapshots: [snapshot(LATEST, [page('/below', 101, 5, 2), ...peers])], // 0.0495
    });

    assert.deepEqual((await run(atHalf.home)).candidates.ctr, []);
    assert.deepEqual(subjects((await run(below.home)).candidates.ctr), [U('/below')]);
  });

  test('the median is taken within the position band, not over all pages', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/top'), content('/low7')],
      snapshots: [
        snapshot(LATEST, [
          // [1,3]: 0.1, 0.3, 0.3, 0.3 → median 0.3 → /top (0.1 < 0.15) is a candidate
          page('/top', 100, 10, 2),
          page('/h1', 100, 30, 1.5),
          page('/h2', 100, 30, 2),
          page('/h3', 100, 30, 2.5),
          // (6,10]: 0.04, 0.05, 0.05 → median 0.05 → /low7 (0.04 ≥ 0.025) is not
          page('/low7', 100, 4, 7),
          page('/n7a', 100, 5, 8),
          page('/n7b', 100, 5, 9),
        ]),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.ctr), [U('/top')]);
  });

  test('a band with 2 pages gives no candidate; a third page missing from pages.json completes it', async (t) => {
    const two = await setup(t, {
      pages: [content('/lone'), nonContent('/x1')],
      snapshots: [snapshot(LATEST, [page('/lone', 100, 1, 2), page('/x1', 100, 20, 2)])],
    });
    assert.deepEqual((await run(two.home)).candidates.ctr, []);

    const three = await setup(t, {
      pages: [content('/lone'), nonContent('/x1')],
      snapshots: [snapshot(LATEST, [page('/lone', 100, 1, 2), page('/x1', 100, 20, 2), page('/ghost', 100, 20, 2.5)])],
    });
    const { candidates } = await run(three.home);
    assert.deepEqual(subjects(candidates.ctr), [U('/lone')]);
    // A page missing from pages.json is never a candidate itself.
    assert.equal(subjects(candidates.ctr).includes(U('/ghost')), false);
  });

  test('band edges: 3 is in [1, 3], 3.01 and 6 in (3, 6], 6.01 and 10 in (6, 10], 10.01 in none', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/at3'), content('/at301'), content('/at6'), content('/at601'), content('/at10'), content('/at1001')],
      snapshots: [
        snapshot(LATEST, [
          page('/a1', 100, 30, 1.5),
          page('/a2', 100, 30, 1.5),
          page('/a3', 100, 30, 1.5),
          page('/b1', 100, 5, 5),
          page('/b2', 100, 5, 5),
          page('/b3', 100, 5, 5),
          page('/c1', 100, 30, 8),
          page('/c2', 100, 30, 8),
          page('/c3', 100, 30, 8),
          page('/at3', 200, 20, 3), // [1,3] median 0.3 → 0.1 is a candidate
          page('/at301', 100, 10, 3.01), // (3,6] median 0.05 → not
          page('/at6', 100, 10, 6), // (3,6] → not
          page('/at601', 120, 12, 6.01), // (6,10] median 0.3 → candidate
          page('/at10', 150, 15, 10), // (6,10] → candidate
          page('/at1001', 110, 1, 10.01), // past 10 → not
        ]),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.ctr), [U('/at3'), U('/at10'), U('/at601')]);
  });

  // A young site: most top-10 pages have no clicks yet, so the band median is 0 and
  // «under half the median» can never hold. The absolute test catches a page that
  // ranks in the top 10 with 300+ impressions (10 × the floor) and a CTR under 1 %.
  test('band median 0: a top-10 content page with 300+ impressions and CTR under 1 % is an absolute candidate', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/ranked'), content('/edge300'), content('/at1pct'), content('/under300'), content('/past10'), nonContent('/catalog')],
      snapshots: [
        snapshot(LATEST, [
          page('/ranked', 2000, 7, 7.3), // 0.35 % → absolute
          page('/edge300', 300, 2, 8), // 0.67 % at exactly 300 → absolute
          page('/at1pct', 400, 4, 9), // exactly 1 % → not
          page('/under300', 299, 0, 7), // under 300 → not
          page('/past10', 1000, 0, 10.5), // past position 10 → not
          page('/catalog', 900, 0, 6.5), // not content → not
          page('/z1', 40, 0, 7),
          page('/z2', 50, 0, 8),
          page('/z3', 60, 0, 9),
        ]),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.ctr), [U('/ranked'), U('/edge300')]);
    const [ranked] = candidates.ctr;
    assert.equal(ranked.numbers.test, 'absolute');
    assert.equal(ranked.numbers.median, 0);
    assert.equal(ranked.numbers.impressions, 2000);
    assert.equal(ranked.numbers.position, 7.3);
  });

  test('the absolute test needs no band of 3: a lone top-3 page with 500 impressions and 1 click qualifies', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/lone')],
      snapshots: [snapshot(LATEST, [page('/lone', 500, 1, 2)])],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.ctr), [U('/lone')]);
    assert.equal(candidates.ctr[0].numbers.test, 'absolute');
    assert.equal(candidates.ctr[0].numbers.median, null);
  });

  test('a page under half the band median says median, also when the absolute test holds too', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/big'), content('/small')],
      snapshots: [
        snapshot(LATEST, [
          page('/big', 1200, 6, 2), // 0.5 %: under half the median and under 1 % at 300+
          page('/small', 100, 2, 2.5), // 2 %: under half the median only
          page('/p1', 1000, 300, 2),
          page('/p2', 1000, 300, 2),
          page('/p3', 1000, 300, 2),
        ]),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(candidates.ctr.map((c) => [c.subject, c.numbers.test]), [
      [U('/big'), 'median'],
      [U('/small'), 'median'],
    ]);
  });

  test('the ctr table names the test that fired, and an absolute candidate’s plan line asks for a snippet rewrite of a page that already ranks', async (t) => {
    const ru = await setup(t, {
      pages: [content('/ranked')],
      snapshots: [snapshot(LATEST, [page('/ranked', 2000, 7, 7.3), page('/z1', 40, 0, 7)])], // a band of 2: no median
    });
    const en = await setup(t, {
      config: EN_CONFIG,
      pages: [content('/ranked')],
      snapshots: [snapshot(LATEST, [page('/ranked', 2000, 7, 7.3), page('/z1', 40, 0, 7)])], // a band of 2: no median
    });

    const ruResult = await run(ru.home);
    const enResult = await run(en.home);

    for (const [result, testHead, ranks] of [
      [ruResult, 'Тест', /топ-10/],
      [enResult, 'Test', /top 10/],
    ]) {
      const sec = ruleSection(await readFile(result.reportPath, 'utf8'), 'ctr');
      const header = sec.find((l) => l.startsWith('|'));
      assert.ok(header.includes(testHead), header);
      const row = tableRows(sec)[0];
      assert.ok(row.includes('absolute'), row);
      assert.ok(row.includes('—'), `no band median shows «—»: ${row}`);
      const [cand] = result.candidates.ctr;
      assert.match(cand.plan, /\/ranked/);
      assert.match(cand.plan, /title/);
      assert.match(cand.plan, ranks);
      assert.ok(sec.some((l) => l.includes(cand.plan)), sec.join('\n'));
    }
  });
});

// ─── striking ──────────────────────────────────────────────────────────

describe('improve: striking (near the top)', () => {
  test('positions 8 and 20 qualify, 7.9 and 20.1 do not', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/p79'), content('/p8'), content('/p20'), content('/p201')],
      snapshots: [snapshot(LATEST, [page('/p79', 100, 1, 7.9), page('/p8', 100, 1, 8), page('/p20', 90, 1, 20), page('/p201', 100, 1, 20.1)])],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.striking), [U('/p8'), U('/p20')]);
  });

  test('a page at the floor of 30 impressions qualifies, 29 does not, and a page missing from pages.json never does', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/s30'), content('/s29'), nonContent('/existing')],
      snapshots: [snapshot(LATEST, [page('/s30', 30, 0, 12), page('/s29', 29, 0, 12), page('/ghost', 500, 1, 12), page('/existing', 400, 1, 12)])],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.striking), [U('/s30')]);
  });

  test('a machine page counts as content', async (t) => {
    const { home } = await setup(t, {
      pages: [machine('/m', { state: 'live', live: { at: '2026-10-10T00:00:00Z' } })],
      snapshots: [snapshot(LATEST, [page('/m', 60, 0, 15)])],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.striking), [U('/m')]);
  });

  test('ties on impressions are ordered by URL ascending', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/d'), content('/b'), content('/c'), content('/a')],
      snapshots: [snapshot(LATEST, [page('/d', 50, 0, 12), page('/b', 50, 0, 12), page('/c', 70, 0, 12), page('/a', 50, 0, 12)])],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.striking), [U('/c'), U('/a'), U('/b'), U('/d')]);
  });

  test('at most 10 are kept, the section says «ещё 2» and the log counts all 12', async (t) => {
    const names = Array.from({ length: 12 }, (_, i) => `/s${String(i + 1).padStart(2, '0')}`);
    const { home, ws } = await setup(t, {
      pages: [...names].reverse().map((n) => content(n)),
      snapshots: [snapshot(LATEST, [...names].reverse().map((n, i) => page(n, 80 + i * 10, 0, 12)))], // /s01 has 190
    });

    const result = await run(home);

    assert.deepEqual(subjects(result.candidates.striking), names.slice(0, 10).map(U));
    const sec = ruleSection(await readFile(result.reportPath, 'utf8'), 'striking');
    assert.equal(tableRows(sec).length, 10);
    assert.ok(sec.some((l) => /ещё 2(?!\d)/.test(l)), sec.join('\n'));
    assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
      '- 2026-10-13 09:00 UTC · improve · кандидатов 22 · ctr 0 · рядом с топом 12 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0 · сильные 10 · track-2026-10-12.json',
    ]);
  });
});

// ─── gap ───────────────────────────────────────────────────────────────

describe('improve: gap (a query without a page)', () => {
  test('best position exactly 10 is not a gap, 10.1 is; 30 summed impressions are enough, 29 are not; a content row or a better best position rules it out', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/content'), nonContent('/n1')],
      snapshots: [
        snapshot(
          LATEST,
          [],
          [
            pq('/n1', 'gap at ten', 40, 0, 10),
            pq('/n1', 'gap past ten', 40, 0, 10.1),
            pq('/n1', 'gap thirty', 15, 0, 12),
            pq('/n2', 'gap thirty', 15, 0, 14),
            pq('/n1', 'gap twenty nine', 14, 0, 12),
            pq('/n2', 'gap twenty nine', 15, 0, 13),
            pq('/n1', 'served', 50, 0, 15),
            pq('/content', 'served', 1, 0, 40),
            pq('/n1', 'best counts', 20, 0, 8),
            pq('/n2', 'best counts', 20, 0, 30),
          ],
        ),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.gap), ['gap past ten', 'gap thirty']);
    const thirty = candidates.gap[1];
    assert.equal(thirty.numbers.impressions, 30);
    assert.equal(thirty.numbers.position, 12);
  });

  test('a gap names the page of ours that ranks best for it, in the numbers, the table row and the plan line', async (t) => {
    const { home } = await setup(t, {
      pages: [nonContent('/yachts/mangusta-165')],
      snapshots: [
        snapshot(
          LATEST,
          [],
          [
            pq('/yachts/mangusta-165', 'mangusta 165', 300, 0, 18.1),
            pq('/yachts', 'mangusta 165', 51, 0, 24),
          ],
        ),
      ],
    });

    const result = await run(home);

    const [gap] = result.candidates.gap;
    assert.equal(gap.numbers.page, U('/yachts/mangusta-165'));
    assert.match(gap.plan, /\/yachts\/mangusta-165/);
    const md = await readFile(result.reportPath, 'utf8');
    const row = md.split('\n').find((l) => l.startsWith('|') && l.includes('mangusta 165'));
    assert.ok(row, 'the gap table has a row for the query');
    assert.match(row, /\/yachts\/mangusta-165/);
    assert.doesNotMatch(row, /\/yachts \|/);
  });

  test('ties on impressions are ordered by query ascending', async (t) => {
    const { home } = await setup(t, {
      pages: [],
      snapshots: [
        snapshot(
          LATEST,
          [],
          [pq('/n', 'zeta', 40, 0, 15), pq('/n', 'beta', 40, 0, 15), pq('/n', 'mid', 60, 0, 15), pq('/n', 'alpha', 40, 0, 15)],
        ),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.gap), ['mid', 'alpha', 'beta', 'zeta']);
  });
});

// ─── overlap ───────────────────────────────────────────────────────────

describe('improve: overlap (two pages on one query)', () => {
  const overlapSnapshot = snapshot(
    LATEST,
    [],
    [
      // 50 total: /n1 has 10 = 20 % → a candidate. Clicks all on /c.
      pq('/c', 'exact share', 40, 8, 5),
      pq('/n1', 'exact share', 10, 0, 5),
      // 51 total: /n1 has 10 = 19.6 % → not.
      pq('/c', 'share below', 41, 8, 5),
      pq('/n1', 'share below', 10, 0, 5),
      // 45 total: /n1 has 9 = 20 % but under 10 impressions → not.
      pq('/c', 'imps below', 36, 8, 5),
      pq('/n1', 'imps below', 9, 0, 5),
      // two qualifying pages, none content → not.
      pq('/n1', 'no content', 30, 3, 5),
      pq('/n2', 'no content', 30, 3, 5),
      // the content page does not qualify itself → not.
      pq('/n1', 'content too small', 40, 4, 5),
      pq('/n2', 'content too small', 40, 4, 5),
      pq('/c', 'content too small', 5, 0, 5),
    ],
  );

  test('20 % and 10 impressions exactly make a candidate; just below either does not; a content page must be among the qualifying pages', async (t) => {
    const { home } = await setup(t, { pages: [content('/c'), nonContent('/n1')], snapshots: [overlapSnapshot] });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.overlap), ['exact share']);
    const cand = candidates.overlap[0];
    assert.equal(cand.numbers.impressions, 50);
    assert.deepEqual(cand.numbers.pages.map((p) => p.url).sort(), [U('/c'), U('/n1')]);
  });

  test('the suggested line says «проверить намерения», never «объединить»; in English «check intents», never merge', async (t) => {
    const ru = await setup(t, { pages: [content('/c')], snapshots: [overlapSnapshot] });
    const en = await setup(t, { config: EN_CONFIG, pages: [content('/c')], snapshots: [overlapSnapshot] });

    const [ruCand] = (await run(ru.home)).candidates.overlap;
    const [enCand] = (await run(en.home)).candidates.overlap;

    assert.ok(ruCand.plan.includes('проверить намерения'), ruCand.plan);
    assert.doesNotMatch(ruCand.plan, /объедин/i);
    assert.ok(enCand.plan.includes('check intents'), enCand.plan);
    assert.doesNotMatch(enCand.plan, /merge/i);
  });
});

// ─── brand queries ─────────────────────────────────────────────────────

describe('improve: brand queries', () => {
  test('a query containing a brand term in any case is neither a gap nor an overlap', async (t) => {
    const { home } = await setup(t, {
      config: { ui_locale: 'ru', brand_terms: ['Example Cards'] },
      pages: [content('/c')],
      snapshots: [
        snapshot(
          LATEST,
          [],
          [
            pq('/n', 'example cards deck', 50, 0, 15),
            pq('/n', 'EXAMPLE CARDS anki', 50, 0, 15),
            pq('/n', 'anki deck', 50, 0, 15),
            pq('/c', 'example cards vs anki', 30, 0, 5),
            pq('/n', 'example cards vs anki', 30, 0, 5),
            pq('/c', 'anki vs quizlet', 30, 0, 5),
            pq('/n', 'anki vs quizlet', 30, 0, 5),
          ],
        ),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.gap), ['anki deck']);
    assert.deepEqual(subjects(candidates.overlap), ['anki vs quizlet']);
  });
});

// ─── not_indexed ───────────────────────────────────────────────────────

describe('improve: not_indexed', () => {
  test('a live machine page more than 14 days old without an indexed inspection is a candidate; exactly 14 days is not', async (t) => {
    const { home } = await setup(t, {
      pages: [
        machine('/m14', { state: 'live', live: { at: '2026-09-29T09:00:00Z' } }),
        machine('/m14m', { state: 'live', live: { at: '2026-09-29T08:59:00Z' } }),
        machine('/mindexed', {
          state: 'live',
          live: { at: '2026-09-01T00:00:00Z' },
          receipts: { inspection: { at: '2026-10-10T00:00:00Z', verdict: 'PASS', coverageState: 'Submitted and indexed' } },
        }),
        machine('/mneutral', {
          state: 'live',
          live: { at: '2026-09-01T00:00:00Z' },
          receipts: { inspection: { at: '2026-10-10T00:00:00Z', verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed' } },
        }),
        // Not live now (a later check moved it back), though it carries an old live.at.
        machine('/mmerged', { state: 'merged', merged: { commit: 'abc', at: '2026-09-01T00:00:00Z' }, live: { at: '2026-09-01T00:00:00Z' } }),
        content('/surface', { state: 'live', live: { at: '2026-09-01T00:00:00Z' } }),
      ],
      snapshots: [snapshot(LATEST, [page('/mneutral', 50, 0, 40)])],
    });

    const { candidates } = await run(home);

    // /mneutral has 50 impressions, /m14m none.
    assert.deepEqual(subjects(candidates.not_indexed), [U('/mneutral'), U('/m14m')]);
  });
});

// ─── decay ─────────────────────────────────────────────────────────────

describe('improve: decay', () => {
  test('a drop of exactly 30 % is a candidate, 29 % is not; 10 prior clicks are enough, 9 are not; impressions alone never count', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/d30'), content('/d29'), content('/d10'), content('/d9'), content('/dimp')],
      snapshots: [
        snapshot(PRIOR, [
          page('/d30', 200, 20, 30),
          page('/d29', 1000, 100, 30),
          page('/d10', 100, 10, 30),
          page('/d9', 100, 9, 30),
          page('/dimp', 1000, 50, 30),
          page('/dghost', 500, 50, 30), // not in pages.json
        ]),
        snapshot(LATEST, [
          page('/d30', 200, 14, 30),
          page('/d29', 1000, 71, 30),
          page('/d10', 100, 0, 30),
          page('/d9', 100, 0, 30),
          page('/dimp', 100, 50, 30),
          page('/dghost', 500, 0, 30),
        ]),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.decay), [U('/d30'), U('/d10')]);
    assert.equal(candidates.decay[0].numbers.clicks_before, 20);
    assert.equal(candidates.decay[0].numbers.clicks, 14);
  });

  test('the comparison is the latest snapshot that ends before the latest window starts; overlapping ones are skipped', async (t) => {
    const fade = (clicks) => page('/fade', 300, clicks, 30);
    const { home } = await setup(t, {
      pages: [content('/fade'), content('/only-a'), content('/only-d')],
      snapshots: [
        snapshot({ start: '2026-07-21', end: '2026-08-17' }, [fade(60), page('/only-d', 100, 50, 30)]),
        snapshot(PRIOR, [fade(20)]), // ends 2026-09-14 → the comparison
        snapshot({ start: '2026-08-19', end: '2026-09-15' }, [fade(30)]), // ends on the latest start → overlaps
        snapshot({ start: '2026-09-08', end: '2026-10-05' }, [fade(40), page('/only-a', 100, 50, 30)]),
        snapshot(LATEST, [fade(5), page('/only-a', 100, 0, 30), page('/only-d', 100, 0, 30)]),
      ],
    });

    const { candidates } = await run(home);

    assert.deepEqual(subjects(candidates.decay), [U('/fade')]);
    assert.equal(candidates.decay[0].numbers.clicks_before, 20);
    assert.equal(candidates.decay[0].numbers.clicks, 5);
  });

  test('with no earlier window the section says «рано судить — нет прошлого окна»', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/fade')],
      snapshots: [
        snapshot({ start: '2026-09-08', end: '2026-10-05' }, [page('/fade', 300, 40, 30)]), // overlaps → not a comparison
        snapshot(LATEST, [page('/fade', 300, 5, 30)]),
      ],
    });

    const result = await run(home);

    assert.deepEqual(result.candidates.decay, []);
    const sec = ruleSection(await readFile(result.reportPath, 'utf8'), 'decay');
    assert.ok(sec.some((l) => l.includes('рано судить — нет прошлого окна')), sec.join('\n'));
  });

  test('in English, with a single snapshot, it says «too early — no earlier window»', async (t) => {
    const { home } = await setup(t, {
      config: EN_CONFIG,
      pages: [content('/fade')],
      snapshots: [snapshot(LATEST, [page('/fade', 300, 5, 30)])],
    });

    const result = await run(home);

    const sec = ruleSection(await readFile(result.reportPath, 'utf8'), 'decay');
    assert.ok(sec.some((l) => l.includes('too early — no earlier window')), sec.join('\n'));
  });
});

// ─── audit first ───────────────────────────────────────────────────────

describe('improve: audit first', () => {
  test('a blocked page leaves ctr, striking and decay and is listed once under «сначала аудит» with its codes', async (t) => {
    const blocked = (codes) => ({ date: '2026-10-12', blocked: codes, error: null });
    const { home, ws } = await setup(t, {
      pages: [
        content('/blk-ctr'),
        content('/blk-strike'),
        content('/blk-decay'),
        content('/blk-both'),
        content('/blk-none'),
        content('/ok-strike'),
        content('/audited-clean'),
      ],
      audit: {
        pages: {
          [U('/blk-ctr')]: blocked(['robots_noindex']),
          [U('/blk-strike')]: blocked(['canonical', 'robots_noindex']),
          [U('/blk-decay')]: blocked(['http_status']),
          [U('/blk-both')]: blocked(['robots_noindex']),
          [U('/blk-none')]: blocked(['robots_noindex']),
          [U('/audited-clean')]: blocked([]),
        },
      },
      snapshots: [
        snapshot(PRIOR, [page('/blk-decay', 100, 30, 30)]),
        snapshot(LATEST, [
          page('/blk-ctr', 100, 1, 2), // [1,3] with three at 0.3 → would be ctr
          page('/p1', 100, 30, 2),
          page('/p2', 100, 30, 2),
          page('/p3', 100, 30, 2),
          page('/blk-strike', 100, 1, 12), // would be striking
          page('/blk-decay', 100, 0, 30), // would be decay
          page('/blk-both', 100, 1, 9), // would be ctr and striking
          page('/q1', 100, 30, 8),
          page('/q2', 100, 30, 8),
          page('/blk-none', 10, 0, 12), // under the floor: would be nothing
          page('/ok-strike', 80, 0, 14),
          page('/audited-clean', 60, 0, 15),
        ]),
      ],
    });

    const result = await run(home);
    const c = result.candidates;

    assert.deepEqual(c.ctr, []);
    assert.deepEqual(subjects(c.striking), [U('/ok-strike'), U('/audited-clean')]);
    assert.deepEqual(c.decay, []);
    const listed = c.audit_first.map((a) => [a.subject, a.blocked]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    assert.deepEqual(listed, [
      [U('/blk-both'), ['robots_noindex']],
      [U('/blk-ctr'), ['robots_noindex']],
      [U('/blk-decay'), ['http_status']],
      [U('/blk-strike'), ['canonical', 'robots_noindex']],
    ]);
    const md = await readFile(result.reportPath, 'utf8');
    const sec = section(md, /сначала аудит/i).join('\n');
    for (const [url, codes] of listed) {
      assert.ok(sec.includes(new URL(url).pathname), `${url} listed`);
      for (const code of codes) assert.ok(sec.includes(code), `${code} listed`);
    }
    assert.ok(!sec.includes('/blk-none'), 'a blocked page that qualifies for nothing is not listed');
    // The log counts candidates, not the audit-first list.
    assert.deepEqual(logEntries(await readFile(path.join(ws, 'log.md'), 'utf8')), [
      '- 2026-10-13 09:00 UTC · improve · кандидатов 2 · ctr 0 · рядом с топом 2 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0 · сильные 0 · track-2026-10-12.json',
    ]);
  });
});

// ─── Edge cases ────────────────────────────────────────────────────────

describe('improve: edge cases', () => {
  test('a snapshot with empty page_queries gives no gap or overlap and no error', async (t) => {
    const { home } = await setup(t, {
      pages: [content('/near')],
      snapshots: [snapshot(LATEST, [page('/near', 100, 1, 12)], [])],
    });

    const { candidates } = await run(home);

    assert.deepEqual(candidates.gap, []);
    assert.deepEqual(candidates.overlap, []);
    // Positive control: page rules still run.
    assert.deepEqual(subjects(candidates.striking), [U('/near')]);
  });
});

// ─── Errors ────────────────────────────────────────────────────────────

describe('improve: errors', () => {
  test('no snapshot rejects IMPROVE_NO_DATA telling to run track with Search Console connected, and writes nothing', async (t) => {
    const { home, ws } = await setup(t, { pages: [content('/a')] });
    await mkdir(path.join(ws, 'data'), { recursive: true });
    await writeFile(path.join(ws, 'data', 'notes.json'), '{}');

    await assert.rejects(
      async () => run(home),
      (err) => {
        assert.equal(err.code, 'IMPROVE_NO_DATA');
        assert.match(err.message, /track/);
        assert.match(err.message, /Search Console/);
        return true;
      },
    );
    assert.equal(await exists(path.join(ws, 'reports')), false);
    assert.equal(await exists(path.join(ws, 'log.md')), false);
  });

  test('a latest snapshot that does not parse rejects IMPROVE_BAD_DATA naming the file, and writes nothing', async (t) => {
    const { home, ws } = await setup(t, {
      pages: [content('/a')],
      snapshots: [snapshot(PRIOR, [page('/a', 100, 20, 12)]), ['track-2026-10-12.json', '{ "window": ']],
    });

    await assert.rejects(
      async () => run(home),
      (err) => {
        assert.equal(err.code, 'IMPROVE_BAD_DATA');
        assert.ok(err.message.includes('track-2026-10-12.json'), err.message);
        return true;
      },
    );
    assert.equal(await exists(path.join(ws, 'reports')), false);
    assert.equal(await exists(path.join(ws, 'log.md')), false);
  });

  test('a comparison snapshot that does not parse rejects IMPROVE_BAD_DATA naming it', async (t) => {
    const { home, ws } = await setup(t, {
      pages: [content('/a')],
      snapshots: [['track-2026-09-14.json', 'not json'], snapshot(LATEST, [page('/a', 100, 1, 12)])],
    });

    await assert.rejects(
      async () => run(home),
      (err) => {
        assert.equal(err.code, 'IMPROVE_BAD_DATA');
        assert.ok(err.message.includes('track-2026-09-14.json'), err.message);
        return true;
      },
    );
    assert.equal(await exists(path.join(ws, 'log.md')), false);
  });

  test('no config.json rejects IMPROVE_NO_CONFIG and writes nothing', async (t) => {
    const { home, ws } = await setup(t, { config: null, snapshots: [snapshot(LATEST, [])] });

    await assert.rejects(
      async () => run(home),
      (err) => {
        assert.equal(err.code, 'IMPROVE_NO_CONFIG');
        return true;
      },
    );
    assert.equal(await exists(path.join(ws, 'reports')), false);
    assert.equal(await exists(path.join(ws, 'log.md')), false);
  });
});

// ─── CLI ───────────────────────────────────────────────────────────────

describe('improve: CLI', () => {
  test('without --site it exits 2 with usage on stderr', async (t) => {
    const home = await tempHome(t);

    const { code, stdout, stderr } = await runCli([], await cliEnv(home));

    assert.equal(code, 2);
    assert.match(stderr, /usage/i);
    assert.match(stderr, /--site/);
    assert.equal(stdout, '');
  });

  test('with snapshots it exits 0 and prints the report path, then the three head lines', async (t) => {
    const { home, ws } = await fullFixture(t);

    const { code, stdout } = await runCli(['--site', SITE], await cliEnv(home));

    assert.equal(code, 0);
    const out = stdout.split('\n');
    assert.equal(path.dirname(out[0]), path.join(ws, 'reports'));
    assert.match(path.basename(out[0]), /^\d{4}-\d{2}-\d{2}-improve\.md$/);
    const md = (await readFile(out[0], 'utf8')).split('\n');
    const head = md.slice(0, md.findIndex((l) => l.startsWith('## '))).filter((l) => l.startsWith('**'));
    assert.equal(head.length, 3);
    const printed = out.slice(1).filter((l) => l.trim() !== '');
    assert.deepEqual(printed.slice(0, 3), head);
    assert.ok(head[0].startsWith(HEAD_RU[0]), head[0]);
  });

  test('with no snapshot it exits 1 with IMPROVE_NO_DATA on stderr', async (t) => {
    const { home } = await setup(t, { pages: [] });

    const { code, stderr } = await runCli(['--site', SITE], await cliEnv(home));

    assert.equal(code, 1);
    assert.match(stderr, /IMPROVE_NO_DATA/);
  });
});

// ─── Once per snapshot, stale data, 28-day windows, escaped cells ─────────
// These fixtures live on example.com. Every window below is 28 days long unless its
// comment says otherwise. The latest 28-day snapshot ends 2026-10-12, so it is named
// track-2026-10-12.json.

const EX_SITE = 'example.com';
const X = (p) => `https://example.com${p}`;
const exContent = (p) => ({ url: X(p), title: p, source: 'existing', surface: true });
const exPage = (p, impressions, clicks, position) => ({ ...page(p, impressions, clicks, position), url: X(p) });
const exPq = (p, query, impressions, clicks, position) => ({ ...pq(p, query, impressions, clicks, position), url: X(p) });
const exSnapshot = (window, pages = [], pageQueries = []) => ({
  ...snapshot(window, pages, pageQueries),
  property: 'https://example.com/',
});
const EX_CONFIG_RU = { ui_locale: 'ru', brand_terms: ['example'], gsc: { property: 'https://example.com/' } };
const EX_CONFIG_EN = { ...EX_CONFIG_RU, ui_locale: 'en' };
const SNAP_RE = /track-\d{4}-\d{2}-\d{2}\.json/;

// One striking candidate (/near) in the latest window and one in the earlier one.
function exFixture(t, { config = EX_CONFIG_RU, snapshots, log } = {}) {
  return setup(t, {
    site: EX_SITE,
    config,
    pages: [exContent('/near')],
    snapshots: snapshots ?? [exSnapshot(PRIOR, [exPage('/near', 90, 2, 13)]), exSnapshot(LATEST, [exPage('/near', 100, 1, 12)])],
  }).then(async (ctx) => {
    if (log !== undefined) await writeFile(path.join(ctx.ws, 'log.md'), `# Log\n\n${log.map((l) => `${l}\n`).join('')}`);
    return ctx;
  });
}
const exRun = (home, extra = {}) => run(home, { site: EX_SITE, ...extra });
const readLog = async (ws) => logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
const reportFiles = async (ws) => ((await exists(path.join(ws, 'reports'))) ? (await readdir(path.join(ws, 'reports'))).sort() : []);
const happenedLine = (md) => md.split('\n').find((l) => l.startsWith('**Что произошло:**') || l.startsWith('**What happened:**'));

const RU_LINE = 'кандидатов 2 · ctr 0 · рядом с топом 1 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0 · сильные 1';
const EN_LINE = 'candidates 2 · ctr 0 · striking 1 · gaps 0 · overlaps 0 · not indexed 0 · decay 0 · traction 1';

// A Markdown table row split on unescaped pipes only.
function mdCells(row) {
  const parts = row.trim().split(/(?<!\\)\|/).map((c) => c.trim());
  return parts.slice(1, -1);
}

describe('improve: once per snapshot', () => {
  test('the log line names the snapshot it used last, after « · », in Russian and in English', async (t) => {
    for (const [config, counts] of [
      [EX_CONFIG_RU, RU_LINE],
      [EX_CONFIG_EN, EN_LINE],
    ]) {
      const { home, ws } = await exFixture(t, { config });

      await exRun(home);

      const entries = await readLog(ws);
      assert.deepEqual(entries, [`- 2026-10-13 09:00 UTC · improve · ${counts} · track-2026-10-12.json`]);
      // The first snapshot-shaped name in the line is the one used.
      assert.equal(entries[0].match(SNAP_RE)[0], 'track-2026-10-12.json');
    }
  });

  test('a second run on the same snapshot writes no report, returns unchanged and logs «нового среза нет — последний <name>»', async (t) => {
    const { home, ws } = await exFixture(t);

    const first = await exRun(home);
    assert.equal(first.reportPath, path.join(ws, 'reports', REPORT_NAME));
    // The agent's own improve line names no snapshot and does not hide the script's line.
    await writeFile(path.join(ws, 'log.md'), '- 2026-10-13 09:00 UTC · improve · предложено 1 · принято 0\n', { flag: 'a' });

    const second = await exRun(home);

    assert.deepEqual(second, { unchanged: true, snapshot: 'track-2026-10-12.json' });
    assert.deepEqual(await reportFiles(ws), [REPORT_NAME]);
    assert.deepEqual(await readLog(ws), [
      `- 2026-10-13 09:00 UTC · improve · ${RU_LINE} · track-2026-10-12.json`,
      '- 2026-10-13 09:00 UTC · improve · предложено 1 · принято 0',
      '- 2026-10-13 09:00 UTC · improve · нового среза нет — последний track-2026-10-12.json',
    ]);
  });

  test('in English the unchanged run logs «no new snapshot — latest <name>»', async (t) => {
    const { home, ws } = await exFixture(t, { config: EX_CONFIG_EN });

    await exRun(home);
    const second = await exRun(home);

    assert.deepEqual(second, { unchanged: true, snapshot: 'track-2026-10-12.json' });
    assert.deepEqual(await reportFiles(ws), [REPORT_NAME]);
    assert.deepEqual(await readLog(ws), [
      `- 2026-10-13 09:00 UTC · improve · ${EN_LINE} · track-2026-10-12.json`,
      '- 2026-10-13 09:00 UTC · improve · no new snapshot — latest track-2026-10-12.json',
    ]);
  });

  test('the CLI prints the one unchanged line and exits 0 without a report', async (t) => {
    const { home, ws } = await exFixture(t, {
      log: ['- 2026-10-12 09:00 UTC · improve · кандидатов 0 · ctr 0 · рядом с топом 0 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0 · track-2026-10-12.json'],
    });

    const { code, stdout } = await runCli(['--site', EX_SITE], await cliEnv(home));

    assert.equal(code, 0);
    assert.equal(stdout, 'нового среза нет — последний track-2026-10-12.json\n');
    assert.deepEqual(await reportFiles(ws), []);
    const entries = await readLog(ws);
    assert.equal(entries.length, 2);
    assert.match(entries[1], / UTC · improve · нового среза нет — последний track-2026-10-12\.json$/);
  });

  test('only the newest improve line that names a snapshot counts; older improve lines and other stages do not', async (t) => {
    const { home, ws } = await exFixture(t, {
      log: [
        '- 2026-10-01 09:00 UTC · improve · кандидатов 1 · ctr 0 · рядом с топом 1 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0 · track-2026-10-12.json',
        '- 2026-10-06 09:00 UTC · improve · кандидатов 1 · ctr 0 · рядом с топом 1 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0 · track-2026-10-05.json',
        '- 2026-10-13 08:00 UTC · run · 3 минуты · improve track-2026-10-12.json',
      ],
    });

    const result = await exRun(home);

    // The newest improve line names 2026-10-05, so 2026-10-12 is a new snapshot.
    assert.equal(result.reportPath, path.join(ws, 'reports', REPORT_NAME));
    assert.deepEqual(subjects(result.candidates.striking), [X('/near')]);
    assert.equal((await readLog(ws)).at(-1), `- 2026-10-13 09:00 UTC · improve · ${RU_LINE} · track-2026-10-12.json`);
  });

  test('a new snapshot after an unchanged run gives a normal report again, naming the new snapshot', async (t) => {
    const { home, ws } = await exFixture(t);

    await exRun(home);
    const unchanged = await exRun(home);
    assert.equal(unchanged.unchanged, true);
    await writeFile(
      path.join(ws, 'data', 'track-2026-10-13.json'),
      JSON.stringify(exSnapshot({ start: '2026-09-16', end: '2026-10-13' }, [exPage('/near', 120, 1, 11)])),
    );

    const third = await exRun(home);

    assert.equal(third.reportPath, path.join(ws, 'reports', '2026-10-13-improve-2.md'));
    assert.equal(third.candidates.striking[0].numbers.impressions, 120);
    assert.equal((await readLog(ws)).at(-1), `- 2026-10-13 09:00 UTC · improve · ${RU_LINE} · track-2026-10-13.json`);
  });

  test('an improve log line from before snapshot names does not count: the first run writes a report, the next one is unchanged', async (t) => {
    const { home, ws } = await exFixture(t, {
      log: ['- 2026-10-06 09:00 UTC · improve · кандидатов 1 · ctr 0 · рядом с топом 1 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0'],
    });

    const first = await exRun(home);
    assert.equal(first.reportPath, path.join(ws, 'reports', REPORT_NAME));

    // Positive control: now the log names the snapshot, so the next run is unchanged.
    const second = await exRun(home);
    assert.deepEqual(second, { unchanged: true, snapshot: 'track-2026-10-12.json' });
    assert.deepEqual(await reportFiles(ws), [REPORT_NAME]);
  });
});

describe('improve: stale data', () => {
  // NOW is 2026-10-13 09:00 UTC. A window ending 2026-10-02 is 11 UTC days old,
  // one ending 2026-10-03 is exactly 10.
  const OLD_11 = { start: '2026-09-05', end: '2026-10-02' };
  const OLD_10 = { start: '2026-09-06', end: '2026-10-03' };
  const staleFixture = (t, window, config = EX_CONFIG_RU) =>
    exFixture(t, { config, snapshots: [exSnapshot(window, [exPage('/near', 100, 1, 12)])] });

  test('a latest snapshot more than 10 days old adds «данные устарели» to «Что произошло» and still lists the candidates', async (t) => {
    const { home } = await staleFixture(t, OLD_11);

    const result = await exRun(home);
    const md = await readFile(result.reportPath, 'utf8');

    assert.ok(happenedLine(md).includes('данные устарели: последний срез заканчивается 2 октября'), happenedLine(md));
    assert.deepEqual(subjects(result.candidates.striking), [X('/near')]);
    assert.equal(tableRows(ruleSection(md, 'striking')).length, 1);
  });

  test('exactly 10 days old adds no stale note', async (t) => {
    const { home } = await staleFixture(t, OLD_10);

    const result = await exRun(home);
    const md = await readFile(result.reportPath, 'utf8');

    assert.equal(md.includes('данные устарели'), false, happenedLine(md));
    assert.equal(md.includes('stale data'), false);
    assert.deepEqual(subjects(result.candidates.striking), [X('/near')]);
  });

  test('in English the note reads «stale data: the latest snapshot ends <end>», and not at exactly 10 days', async (t) => {
    const old = await staleFixture(t, OLD_11, EX_CONFIG_EN);
    const md = await readFile((await exRun(old.home)).reportPath, 'utf8');
    assert.ok(happenedLine(md).includes('stale data: the latest snapshot ends October 2'), happenedLine(md));

    const edge = await staleFixture(t, OLD_10, EX_CONFIG_EN);
    const edgeMd = await readFile((await exRun(edge.home)).reportPath, 'utf8');
    assert.equal(edgeMd.includes('stale data'), false, happenedLine(edgeMd));
  });
});

describe('improve: 28-day windows only', () => {
  test('snapshots of another length are ignored: the latest is the newest 28-day one, and a re-run on it is unchanged', async (t) => {
    const { home, ws } = await exFixture(t, {
      snapshots: [
        exSnapshot({ start: '2026-09-08', end: '2026-10-05' }, [exPage('/near', 100, 1, 12)]), // 28 days
        exSnapshot({ start: '2026-09-13', end: '2026-10-11' }, [exPage('/twentynine', 100, 1, 12)]), // 29 days
        exSnapshot({ start: '2026-10-06', end: '2026-10-12' }, [exPage('/seven', 100, 1, 12)]), // 7 days
      ],
    });
    await writeFile(
      path.join(ws, 'pages.json'),
      JSON.stringify({ pages: [exContent('/near'), exContent('/twentynine'), exContent('/seven')] }),
    );

    const result = await exRun(home);
    const md = await readFile(result.reportPath, 'utf8');

    assert.deepEqual(subjects(result.candidates.striking), [X('/near')]);
    assert.equal(md.split('\n')[0], '# example.com · что улучшить · 5 октября');
    assert.ok(happenedLine(md).startsWith('**Что произошло:** 8 сентября – 5 октября: '), happenedLine(md));
    assert.equal((await readLog(ws)).at(-1), `- 2026-10-13 09:00 UTC · improve · ${RU_LINE} · track-2026-10-05.json`);

    // The newest file is still the 7-day one, but the latest snapshot has not changed.
    assert.deepEqual(await exRun(home), { unchanged: true, snapshot: 'track-2026-10-05.json' });
  });

  test('with no 28-day snapshot at all it rejects IMPROVE_NO_DATA and writes nothing', async (t) => {
    const { home, ws } = await exFixture(t, {
      snapshots: [exSnapshot({ start: '2026-10-06', end: '2026-10-12' }, [exPage('/near', 100, 1, 12)])], // 7 days
    });

    await assert.rejects(
      async () => exRun(home),
      (err) => {
        assert.equal(err.code, 'IMPROVE_NO_DATA');
        return true;
      },
    );
    assert.equal(await exists(path.join(ws, 'reports')), false);
    assert.equal(await exists(path.join(ws, 'log.md')), false);
  });

  test('the earlier snapshot for decay is the last 28-day one that ends before the latest starts', async (t) => {
    const fade = (clicks) => exPage('/fade', 300, clicks, 30);
    const { home, ws } = await exFixture(t, {
      snapshots: [
        exSnapshot({ start: '2026-07-21', end: '2026-08-17' }, [fade(60)]), // 28 days → the comparison
        exSnapshot({ start: '2026-09-01', end: '2026-09-07' }, [fade(15)]), // 7 days, newer, ends before the latest starts
        exSnapshot(LATEST, [fade(30)]),
      ],
    });
    await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages: [exContent('/fade')] }));

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.decay), [X('/fade')]);
    assert.equal(candidates.decay[0].numbers.clicks_before, 60);
    assert.equal(candidates.decay[0].numbers.clicks, 30);
  });
});

describe('improve: table cells', () => {
  test('a query with «|» keeps the gap and overlap tables column count, written as «\\|»', async (t) => {
    const { home } = await exFixture(t, {
      snapshots: [
        exSnapshot(
          LATEST,
          [exPage('/near', 100, 1, 12)],
          [
            exPq('/catalog', 'cards | decks', 45, 0, 12), // gap: no content page, best position 12
            exPq('/near', 'tips | tricks', 40, 1, 9), // overlap: two qualifying pages, one content
            exPq('/catalog', 'tips | tricks', 30, 0, 14),
          ],
        ),
      ],
    });

    const result = await exRun(home);
    const md = await readFile(result.reportPath, 'utf8');

    assert.deepEqual(subjects(result.candidates.gap), ['cards | decks']);
    assert.deepEqual(subjects(result.candidates.overlap), ['tips | tricks']);
    for (const [rule, query, columns] of [
      ['gap', 'cards \\| decks', 4],
      ['overlap', 'tips \\| tricks', 3],
    ]) {
      const table = ruleSection(md, rule).filter((l) => l.startsWith('|'));
      assert.equal(mdCells(table[0]).length, columns, table[0]);
      const rows = table.slice(2);
      assert.equal(rows.length, 1, rows.join('\n'));
      assert.equal(mdCells(rows[0]).length, columns, rows[0]);
      assert.equal(mdCells(rows[0])[0], query, rows[0]);
    }
  });
});

describe('improve: documentation', () => {
  test('references/improve.md documents IMPROVE_BAD_DATA', async () => {
    const doc = await readFile(path.join(REPO, 'references', 'improve.md'), 'utf8');
    assert.match(doc, /IMPROVE_BAD_DATA/);
  });
});

// ─── traction: a content page whose type earned demand ─────────────────
// Readings pinned here:
//   - A candidate is a content page with >= 100 non-brand impressions in the latest
//     window (99 is not one): the page total (its page row, or the sum of its query rows
//     when that is larger or the row is missing) minus its brand query rows. A page with
//     no query rows qualifies on its page row. A page missing from pages.json or not
//     content never qualifies.
//   - numbers: impressions and clicks (page total minus brand rows), position (the page
//     row's; without one, the impressions-weighted mean of the non-brand rows), template
//     (the inventory.json surface route the URL fits, or null), queries: the top 5
//     non-brand rows as { query, impressions, clicks, position }, by impressions
//     descending, then query; query_share: the visible non-brand rows' impressions over
//     the non-brand impressions (0 when none is visible).
//   - Blocked by audit → «сначала аудит», like ctr, striking and decay.
//   - The section heading carries `traction`; its table has the route (in backticks) in a «Тип
//     страницы» / «Page type» column and the queries in «Главные запросы» / «Top queries».
// The fixtures live on example.com.

const TR_CONFIG_RU = { ui_locale: 'ru', brand_terms: ['Acme'], gsc: { property: 'https://example.com/' } };
const TR_CONFIG_EN = { ...TR_CONFIG_RU, ui_locale: 'en' };
const exNonContent = (p) => ({ url: X(p), title: p, source: 'existing', surface: false });
const exMachine = (p) => ({ url: X(p), title: p, source: 'machine', surface: true, state: 'live', live: { at: '2026-10-10T00:00:00Z' } });
const TR_INVENTORY = {
  origin: 'https://example.com',
  defaultLocale: 'en',
  surfaces: [
    { dir: 'content/decks', routes: ['/<locale>/decks/<target>/<level>/<topic>', '/decks/<target>/<level>/<topic>'] },
    { dir: 'content/blog', routes: ['/blog/<slug>'] },
    { dir: 'content/drafts', routes: [] },
  ],
};

async function trSetup(t, { config = TR_CONFIG_RU, pages, audit, pageQueries, pageRows = [], inventory = TR_INVENTORY } = {}) {
  const ctx = await setup(t, { site: EX_SITE, config, pages, audit, snapshots: [exSnapshot(LATEST, pageRows, pageQueries)] });
  if (inventory) await writeFile(path.join(ctx.ws, 'inventory.json'), JSON.stringify(inventory, null, 2));
  return ctx;
}

describe('improve: traction (siblings of a page with demand)', () => {
  test('100 non-brand impressions summed over the page’s queries qualify, 99 do not', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/blog/hundred'), exContent('/blog/ninety-nine'), exContent('/blog/single')],
      pageQueries: [
        exPq('/blog/hundred', 'first question', 60, 3, 4),
        exPq('/blog/hundred', 'second question', 40, 1, 6),
        exPq('/blog/ninety-nine', 'third question', 50, 2, 4),
        exPq('/blog/ninety-nine', 'fourth question', 49, 2, 5),
        exPq('/blog/single', 'fifth question', 100, 0, 9),
      ],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.traction), [X('/blog/hundred'), X('/blog/single')]);
    const [hundred] = candidates.traction;
    assert.equal(hundred.rule, 'traction');
    assert.equal(hundred.numbers.impressions, 100);
    assert.equal(hundred.numbers.clicks, 4);
    assert.equal(hundred.numbers.position, 4.8); // (60·4 + 40·6) / 100
  });

  test('brand queries never count, in any case: their rows come off the page total', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/blog/brand-heavy'), exContent('/blog/mixed')],
      pageRows: [exPage('/blog/brand-heavy', 1150, 395, 1.2), exPage('/blog/mixed', 900, 50, 3)],
      pageQueries: [
        exPq('/blog/brand-heavy', 'ACME flashcards', 800, 300, 1),
        exPq('/blog/brand-heavy', 'acme app', 300, 90, 1),
        exPq('/blog/brand-heavy', 'flashcards for travel', 49, 2, 12),
        exPq('/blog/mixed', 'Acme decks', 500, 40, 1),
        exPq('/blog/mixed', 'how to say thank you', 70, 4, 5),
        exPq('/blog/mixed', 'thank you phrases', 30, 1, 8),
      ],
    });

    const { candidates } = await exRun(home);

    // brand-heavy: 1150 − 1100 brand = 50 non-brand, under 100, though its page row has 1150.
    assert.deepEqual(subjects(candidates.traction), [X('/blog/mixed')]);
    const [mixed] = candidates.traction;
    assert.equal(mixed.numbers.impressions, 400); // 900 − 500 brand
    assert.equal(mixed.numbers.clicks, 10); // 50 − 40 brand
    assert.deepEqual(mixed.numbers.queries.map((q) => q.query), ['how to say thank you', 'thank you phrases']);
  });

  // Search Console hides rare queries, so a page's query rows cover only part of its
  // impressions. Non-brand impressions are the page total minus its brand rows.
  test('a page whose visible queries sum to far less than its page total counts by the total minus brand rows', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/decks/es/b1/how-are-you'), exContent('/blog/long-tail'), exContent('/blog/thin')],
      pageRows: [
        exPage('/decks/es/b1/how-are-you', 2000, 8, 7.3),
        exPage('/blog/long-tail', 500, 1, 9.1),
        exPage('/blog/thin', 300, 0, 8),
      ],
      pageQueries: [
        exPq('/decks/es/b1/how-are-you', 'how are you reply', 300, 3, 6),
        exPq('/decks/es/b1/how-are-you', 'acme how are you', 100, 2, 1),
        exPq('/decks/es/b1/how-are-you', 'fine thanks and you', 120, 1, 8),
        exPq('/blog/long-tail', 'long tail question', 80, 1, 9),
        exPq('/blog/thin', 'acme thin', 250, 0, 2),
      ],
    });

    const { candidates } = await exRun(home);

    // /blog/thin: 300 − 250 brand = 50 → not a candidate.
    assert.deepEqual(subjects(candidates.traction), [X('/decks/es/b1/how-are-you'), X('/blog/long-tail')]);
    const [deck, tail] = candidates.traction;
    assert.equal(deck.numbers.impressions, 1900); // 2000 − 100 brand
    assert.equal(deck.numbers.clicks, 6); // 8 − 2 brand
    assert.equal(deck.numbers.position, 7.3); // the page row's
    assert.deepEqual(deck.numbers.queries.map((q) => q.query), ['how are you reply', 'fine thanks and you']);
    assert.equal(deck.numbers.query_share, 420 / 1900); // visible non-brand rows / non-brand impressions
    assert.equal(tail.numbers.impressions, 500);
    assert.equal(tail.numbers.query_share, 80 / 500);
  });

  test('a page with no query rows but 100+ page impressions qualifies with its queries hidden; 99 does not', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/blog/hidden'), exContent('/blog/hidden99')],
      pageRows: [exPage('/blog/hidden', 150, 1, 9), exPage('/blog/hidden99', 99, 0, 9)],
      pageQueries: [],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.traction), [X('/blog/hidden')]);
    const [hidden] = candidates.traction;
    assert.equal(hidden.numbers.impressions, 150);
    assert.equal(hidden.numbers.position, 9);
    assert.deepEqual(hidden.numbers.queries, []);
    assert.equal(hidden.numbers.query_share, 0);
  });

  test('the queries cell says how much of the impressions its queries cover, or that Search Console hid them', async (t) => {
    const fixture = (config) =>
      trSetup(t, {
        config,
        pages: [exContent('/decks/es/b1/how-are-you'), exContent('/blog/hidden')],
        pageRows: [exPage('/decks/es/b1/how-are-you', 2000, 8, 7.3), exPage('/blog/hidden', 150, 1, 9)],
        pageQueries: [
          exPq('/decks/es/b1/how-are-you', 'how are you reply', 300, 3, 6),
          exPq('/decks/es/b1/how-are-you', 'acme how are you', 100, 2, 1),
          exPq('/decks/es/b1/how-are-you', 'fine thanks and you', 120, 1, 8),
        ],
      });
    const ru = await fixture(TR_CONFIG_RU);
    const en = await fixture(TR_CONFIG_EN);

    for (const [ctx, visible, hidden] of [
      [ru, 'запросы видны для 22 % показов', 'запросы скрыты Search Console'],
      [en, 'queries visible for 22% of impressions', 'queries hidden by Search Console'],
    ]) {
      const result = await exRun(ctx.home);
      const sec = ruleSection(await readFile(result.reportPath, 'utf8'), 'traction');
      const header = sec.find((l) => l.startsWith('|'));
      const rows = tableRows(sec);
      const deckCells = mdCells(rows.find((l) => l.includes('/decks/es/b1/how-are-you')));
      const hiddenCells = mdCells(rows.find((l) => l.includes('/blog/hidden')));
      assert.equal(deckCells.length, mdCells(header).length);
      assert.ok(deckCells.at(-1).includes('how are you reply') && deckCells.at(-1).includes(visible), deckCells.at(-1));
      assert.ok(!deckCells.at(-1).includes('acme'), deckCells.at(-1));
      assert.equal(hiddenCells.at(-1), hidden);
    }
  });

  test('a page that is not content, or is missing from pages.json, is never a candidate; a machine page is', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exNonContent('/pricing'), exMachine('/blog/machine-made')],
      pageQueries: [
        exPq('/pricing', 'flashcard app price', 400, 10, 3),
        exPq('/catalog', 'flashcard catalog', 300, 5, 4),
        exPq('/blog/machine-made', 'how are you answers', 150, 6, 7),
      ],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.traction), [X('/blog/machine-made')]);
  });

  test('the top 5 non-brand queries go with the page, by impressions descending, ties by query', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/decks/es/a1/how-are-you')],
      pageQueries: [
        exPq('/decks/es/a1/how-are-you', 'que tal answer', 40, 1, 6),
        exPq('/decks/es/a1/how-are-you', 'how are you in spanish', 700, 30, 3),
        exPq('/decks/es/a1/how-are-you', 'como estas reply', 40, 2, 5),
        exPq('/decks/es/a1/how-are-you', 'acme spanish', 900, 200, 1),
        exPq('/decks/es/a1/how-are-you', 'answer como estas', 40, 0, 7),
        exPq('/decks/es/a1/how-are-you', 'spanish greetings', 120, 4, 9),
        exPq('/decks/es/a1/how-are-you', 'bien y tu', 10, 0, 11),
      ],
    });

    const { candidates } = await exRun(home);

    const [deck] = candidates.traction;
    assert.deepEqual(deck.numbers.queries, [
      { query: 'how are you in spanish', impressions: 700, clicks: 30, position: 3 },
      { query: 'spanish greetings', impressions: 120, clicks: 4, position: 9 },
      { query: 'answer como estas', impressions: 40, clicks: 0, position: 7 },
      { query: 'como estas reply', impressions: 40, clicks: 2, position: 5 },
      { query: 'que tal answer', impressions: 40, clicks: 1, position: 6 },
    ]);
    // The totals count every non-brand row, the sixth too.
    assert.equal(deck.numbers.impressions, 950);
    assert.equal(deck.numbers.clicks, 37);
  });

  test('the page type is the inventory.json route its URL fits, the localized one included; none fits → null', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/decks/es/a1/how-are-you'), exContent('/de/decks/es/a1/thank-you'), exContent('/blog/phrases'), exContent('/guides/odd/one')],
      pageQueries: [
        exPq('/decks/es/a1/how-are-you', 'how are you in spanish', 400, 10, 3),
        exPq('/de/decks/es/a1/thank-you', 'danke auf spanisch', 300, 9, 4),
        exPq('/blog/phrases', 'spanish phrases', 200, 8, 5),
        exPq('/guides/odd/one', 'odd guide', 150, 1, 9),
      ],
    });

    const { candidates } = await exRun(home);

    const byUrl = Object.fromEntries(candidates.traction.map((c) => [c.subject, c.numbers.template]));
    assert.deepEqual(byUrl, {
      [X('/decks/es/a1/how-are-you')]: '/decks/<target>/<level>/<topic>',
      [X('/de/decks/es/a1/thank-you')]: '/<locale>/decks/<target>/<level>/<topic>',
      [X('/blog/phrases')]: '/blog/<slug>',
      [X('/guides/odd/one')]: null,
    });
  });

  test('without inventory.json the page type is null and the candidate still stands', async (t) => {
    const { home } = await trSetup(t, {
      inventory: null,
      pages: [exContent('/blog/phrases')],
      pageQueries: [exPq('/blog/phrases', 'spanish phrases', 200, 8, 5)],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(candidates.traction.map((c) => [c.subject, c.numbers.template]), [[X('/blog/phrases'), null]]);
  });

  test('a page the audit found blocked goes to «сначала аудит» instead', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/blog/blocked'), exContent('/blog/open')],
      audit: { pages: { [X('/blog/blocked')]: { date: '2026-10-12', blocked: ['robots_noindex'], error: null } } },
      pageQueries: [exPq('/blog/blocked', 'blocked question', 300, 3, 4), exPq('/blog/open', 'open question', 200, 2, 4)],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.traction), [X('/blog/open')]);
    assert.deepEqual(candidates.audit_first.map((a) => [a.subject, a.blocked]), [[X('/blog/blocked'), ['robots_noindex']]]);
  });

  test('at most 10 are kept, ordered by non-brand impressions; the section says «ещё 2» and the log counts all 12', async (t) => {
    const names = Array.from({ length: 12 }, (_, i) => `/blog/p${String(i + 1).padStart(2, '0')}`);
    const { home, ws } = await trSetup(t, {
      pages: names.map((n) => exContent(n)),
      pageQueries: names.map((n, i) => exPq(n, `question ${n}`, 300 - i * 10, 1, 5)),
    });

    const result = await exRun(home);

    assert.deepEqual(subjects(result.candidates.traction), names.slice(0, 10).map(X));
    const sec = ruleSection(await readFile(result.reportPath, 'utf8'), 'traction');
    assert.equal(tableRows(sec).length, 10);
    assert.ok(sec.some((l) => /ещё 2(?!\d)/.test(l)), sec.join('\n'));
    assert.deepEqual(await readLog(ws), [
      '- 2026-10-13 09:00 UTC · improve · кандидатов 12 · ctr 0 · рядом с топом 0 · пробелы 0 · пересечения 0 · не в индексе 0 · спад 0 · сильные 12 · track-2026-10-12.json',
    ]);
  });

  test('the Russian section shows the page, its type, the numbers, the top queries and the plan line', async (t) => {
    const { home } = await trSetup(t, {
      pages: [exContent('/decks/es/a1/how-are-you')],
      pageQueries: [
        exPq('/decks/es/a1/how-are-you', 'how are you in spanish', 1000, 30, 3),
        exPq('/decks/es/a1/how-are-you', 'como estas | reply', 200, 6, 6),
      ],
    });

    const result = await exRun(home);
    const md = await readFile(result.reportPath, 'utf8');
    const sec = ruleSection(md, 'traction');

    const heading = md.split('\n').find((l) => isRuleHeading(l, 'traction'));
    assert.match(heading, /рядом можно написать ещё/);
    const header = sec.find((l) => l.startsWith('|'));
    assert.ok(header.includes('Тип страницы') && header.includes('Главные запросы'), header);
    const rows = tableRows(sec);
    assert.equal(rows.length, 1);
    const cells = mdCells(rows[0]);
    assert.equal(cells.length, mdCells(header).length, rows[0]);
    assert.equal(cells[0], '/decks/es/a1/how-are-you');
    assert.equal(cells[1], '`/decks/<target>/<level>/<topic>`'); // in backticks: a renderer keeps `<…>`
    assert.ok(cells.includes('1\u00a0200'), rows[0]); // RU groups with a no-break space
    assert.ok(cells.includes('36'), rows[0]);
    assert.ok(cells.includes('3,5'), rows[0]); // (1000·3 + 200·6) / 1200
    assert.ok(rows[0].includes('how are you in spanish 1\u00a0000 · como estas \\| reply 200'), rows[0]);
    const [cand] = result.candidates.traction;
    assert.match(cand.plan, /\/decks\/es\/a1\/how-are-you/);
    assert.match(cand.plan, /соседн/);
    assert.ok(sec.some((l) => l.includes(cand.plan)), sec.join('\n'));
    assert.match(happenedLine(md), /набирают показы 1/);
  });

  test('the English section reads «Page type», «Top queries», English numbers and a sibling plan line; no type shows «—»', async (t) => {
    const { home, ws } = await trSetup(t, {
      config: TR_CONFIG_EN,
      inventory: null,
      pages: [exContent('/blog/phrases')],
      pageQueries: [exPq('/blog/phrases', 'spanish phrases', 1500, 45, 2), exPq('/blog/phrases', 'acme phrases', 900, 300, 1)],
    });

    const result = await exRun(home);
    const md = await readFile(result.reportPath, 'utf8');
    const sec = ruleSection(md, 'traction');

    const header = sec.find((l) => l.startsWith('|'));
    assert.ok(header.includes('Page type') && header.includes('Top queries'), header);
    const cells = mdCells(tableRows(sec)[0]);
    assert.equal(cells[1], '—');
    assert.ok(cells.includes('1,500'), cells.join(' | '));
    assert.ok(cells.includes('2.0'), cells.join(' | '));
    assert.ok(cells.at(-1).includes('spanish phrases 1,500') && !cells.at(-1).includes('acme'), cells.at(-1));
    const [cand] = result.candidates.traction;
    assert.match(cand.plan, /sibling/);
    assert.ok(sec.some((l) => l.includes(cand.plan)), sec.join('\n'));
    assert.deepEqual(await readLog(ws), [
      '- 2026-10-13 09:00 UTC · improve · candidates 1 · ctr 0 · striking 0 · gaps 0 · overlaps 0 · not indexed 0 · decay 0 · traction 1 · track-2026-10-12.json',
    ]);
  });

  test('references/improve.md documents the traction rule and its threshold', async () => {
    const doc = await readFile(path.join(REPO, 'references', 'improve.md'), 'utf8');
    const row = doc.split('\n').find((l) => l.startsWith('| `traction`'));
    assert.ok(row, 'the rules table has a traction row');
    assert.match(row, /100/);
    assert.match(doc, /«сильные»|сильные/);
    assert.match(row, /page total|`pages`/, 'traction counts from the page total');
    assert.match(row, /скрыты Search Console/);
  });

  test('references/improve.md documents the absolute ctr test with its thresholds and a click-through source', async () => {
    const doc = await readFile(path.join(REPO, 'references', 'improve.md'), 'utf8');
    const row = doc.split('\n').find((l) => l.startsWith('| `ctr`'));
    assert.ok(row, 'the rules table has a ctr row');
    assert.match(row, /`absolute`/);
    assert.match(row, /`median`/);
    assert.match(row, /300/);
    assert.match(row, /1 %/);
    assert.match(doc, /https:\/\/www\.sistrix\.com\//);
  });
});

// ─── content: pages a product generates on a surface's route template ──
// Readings pinned here:
//   - A page in pages.json counts as content when surface === true, source === 'machine',
//     or its URL path fits a route of an inventory.json surface (the same matching as the
//     traction «Тип страницы» column). A surface: false page that fits no route is not
//     content, and a page missing from pages.json never is, route or not.
//   - Such a template page is a ctr, striking and traction candidate like any other. Its
//     ctr plan line says the skill cannot edit it: the title and description come from
//     the product's code or data, so the rewrite goes to whoever owns the template; its
//     striking and decay lines say the same of their change. A surface page keeps the
//     plain lines.

describe('improve: content includes pages on a surface route template', () => {
  const generated = (p) => ({ url: X(p), title: p, source: 'existing', surface: false });

  test('a generated page that fits a surface route is an absolute ctr candidate whose plan line hands the rewrite to the template owner', async (t) => {
    const fixture = (config) =>
      trSetup(t, {
        config,
        pages: [exContent('/decks/es/b1/how-are-you'), generated('/de/decks/es/b1/thank-you'), generated('/pricing')],
        pageRows: [
          exPage('/decks/es/b1/how-are-you', 2000, 7, 7.3), // surface page, absolute
          exPage('/de/decks/es/b1/thank-you', 505, 0, 7.3), // generated, fits /<locale>/decks/…, absolute
          exPage('/pricing', 900, 0, 6.5), // generated, fits no route → not content
          exPage('/decks/es/a2/airport', 800, 0, 8), // fits a route but missing from pages.json → never
        ],
      });
    const ru = await fixture(TR_CONFIG_RU);
    const en = await fixture(TR_CONFIG_EN);

    const ruResult = await exRun(ru.home);
    const enResult = await exRun(en.home);

    assert.deepEqual(subjects(ruResult.candidates.ctr), [X('/decks/es/b1/how-are-you'), X('/de/decks/es/b1/thank-you')]);
    const [ruSurface, ruGenerated] = ruResult.candidates.ctr;
    assert.equal(ruGenerated.numbers.test, 'absolute');
    assert.equal(ruSurface.plan, '/decks/es/b1/how-are-you · переписать title и description: страница уже в топ-10, а сниппет не собирает клики');
    assert.match(ruGenerated.plan, /^\/de\/decks\/es\/b1\/thank-you · /);
    assert.match(ruGenerated.plan, /`\/<locale>\/decks\/<target>\/<level>\/<topic>`/);
    assert.match(ruGenerated.plan, /не правит/);
    assert.match(ruGenerated.plan, /владельц/);
    const [enSurface, enGenerated] = enResult.candidates.ctr;
    assert.equal(enSurface.plan, '/decks/es/b1/how-are-you · rewrite the title and description: the page already ranks in the top 10, but its snippet draws no clicks');
    assert.match(enGenerated.plan, /`\/<locale>\/decks\/<target>\/<level>\/<topic>`/);
    assert.match(enGenerated.plan, /cannot edit/);
    assert.match(enGenerated.plan, /owns the template/);
    const sec = ruleSection(await readFile(ruResult.reportPath, 'utf8'), 'ctr');
    assert.ok(sec.some((l) => l.includes(ruGenerated.plan)), sec.join('\n'));
  });

  test('a median ctr candidate on a generated page gets the template-owner line too', async (t) => {
    const { home } = await trSetup(t, {
      pages: [generated('/blog/generated')],
      pageRows: [
        exPage('/blog/generated', 100, 2, 2), // 2 % against a 30 % median
        exPage('/p1', 1000, 300, 2),
        exPage('/p2', 1000, 300, 2),
      ],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(candidates.ctr.map((c) => [c.subject, c.numbers.test]), [[X('/blog/generated'), 'median']]);
    assert.match(candidates.ctr[0].plan, /`\/blog\/<slug>`/);
    assert.match(candidates.ctr[0].plan, /не правит/);
  });

  test('traction counts a generated page that fits a surface route, with its route as the page type', async (t) => {
    const { home } = await trSetup(t, {
      pages: [generated('/de/decks/es/b1/thank-you'), generated('/pricing')],
      pageRows: [exPage('/de/decks/es/b1/thank-you', 505, 0, 7.3), exPage('/pricing', 900, 0, 6.5)],
      pageQueries: [exPq('/de/decks/es/b1/thank-you', 'danke auf spanisch', 83, 0, 7)],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(candidates.traction.map((c) => [c.subject, c.numbers.template, c.numbers.impressions]), [
      [X('/de/decks/es/b1/thank-you'), '/<locale>/decks/<target>/<level>/<topic>', 505],
    ]);
  });

  test('striking picks a generated page that fits a surface route; one that fits none it never does', async (t) => {
    const { home } = await trSetup(t, {
      pages: [generated('/blog/near'), generated('/pricing')],
      pageRows: [exPage('/blog/near', 80, 1, 12), exPage('/pricing', 80, 1, 12)],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.striking), [X('/blog/near')]);
  });

  test('striking and decay on a generated page hand the change to the template owner; surface pages keep their lines', async (t) => {
    const fixture = async (config) => {
      const ctx = await setup(t, {
        site: EX_SITE,
        config,
        pages: [exContent('/blog/near'), generated('/de/decks/es/b1/near'), exContent('/blog/fading'), generated('/decks/es/a2/fading')],
        snapshots: [
          exSnapshot(PRIOR, [exPage('/blog/fading', 400, 40, 5), exPage('/decks/es/a2/fading', 300, 30, 5)]),
          exSnapshot(LATEST, [
            exPage('/blog/near', 80, 1, 12),
            exPage('/de/decks/es/b1/near', 60, 1, 14),
            exPage('/blog/fading', 380, 12, 5.5),
            exPage('/decks/es/a2/fading', 250, 6, 5.5),
          ]),
        ],
      });
      await writeFile(path.join(ctx.ws, 'inventory.json'), JSON.stringify(TR_INVENTORY, null, 2));
      return ctx;
    };
    const ru = await fixture(TR_CONFIG_RU);
    const en = await fixture(TR_CONFIG_EN);

    const ruResult = await exRun(ru.home);
    const enResult = await exRun(en.home);

    const planOf = (result, rule, p) => result.candidates[rule].find((c) => c.subject === X(p))?.plan;
    assert.deepEqual(subjects(ruResult.candidates.striking), [X('/blog/near'), X('/de/decks/es/b1/near')]);
    assert.deepEqual(subjects(ruResult.candidates.decay), [X('/blog/fading'), X('/decks/es/a2/fading')]);
    // Surface pages: the lines as before.
    assert.equal(planOf(ruResult, 'striking', '/blog/near'), '/blog/near · углубить ответ, добавить недостающий раздел, сослаться с 2–3 близких страниц');
    assert.equal(planOf(ruResult, 'decay', '/blog/fading'), '/blog/fading · обновить страницу');
    assert.equal(planOf(enResult, 'striking', '/blog/near'), '/blog/near · deepen the answer, add the missing section, link to it from 2–3 related pages');
    assert.equal(planOf(enResult, 'decay', '/blog/fading'), '/blog/fading · refresh the page');
    // Generated pages: what to change, the template, and who changes it.
    const ruStriking = planOf(ruResult, 'striking', '/de/decks/es/b1/near');
    assert.match(ruStriking, /^\/de\/decks\/es\/b1\/near · углубить ответ/);
    assert.match(ruStriking, /`\/<locale>\/decks\/<target>\/<level>\/<topic>`/);
    assert.match(ruStriking, /не правит/);
    assert.match(ruStriking, /владельц/);
    const ruDecay = planOf(ruResult, 'decay', '/decks/es/a2/fading');
    assert.match(ruDecay, /^\/decks\/es\/a2\/fading · обновить страницу/);
    assert.match(ruDecay, /`\/decks\/<target>\/<level>\/<topic>`/);
    assert.match(ruDecay, /не правит/);
    assert.match(ruDecay, /владельц/);
    const enStriking = planOf(enResult, 'striking', '/de/decks/es/b1/near');
    assert.match(enStriking, /deepen the answer/);
    assert.match(enStriking, /`\/<locale>\/decks\/<target>\/<level>\/<topic>`/);
    assert.match(enStriking, /cannot edit/);
    assert.match(enStriking, /owns the template/);
    const enDecay = planOf(enResult, 'decay', '/decks/es/a2/fading');
    assert.match(enDecay, /refresh the page/);
    assert.match(enDecay, /`\/decks\/<target>\/<level>\/<topic>`/);
    assert.match(enDecay, /cannot edit/);
    assert.match(enDecay, /owns the template/);
    const md = await readFile(ruResult.reportPath, 'utf8');
    assert.ok(ruleSection(md, 'striking').some((l) => l.includes(ruStriking)));
    assert.ok(ruleSection(md, 'decay').some((l) => l.includes(ruDecay)));
  });

  test('references/improve.md says a page on a surface route template counts as content', async () => {
    const doc = await readFile(path.join(REPO, 'references', 'improve.md'), 'utf8');
    const definition = doc.split('\n').find((l) => l.startsWith('A **content page**'));
    assert.ok(definition, 'the content page definition');
    assert.match(definition, /inventory\.json/);
    assert.match(definition, /route/);
  });
});

// ─── routes: decoded segments, literal-only content, brand-free numbers ──
// Readings pinned here:
//   - inventory.json routes carry decoded literal segments (`/блог/<slug>`); a page URL
//     is compared segment by segment after a safe percent-decode. A route segment is a
//     placeholder only when it is a whole `<name>`; a literal such as `<3` stays literal.
//   - A route counts toward «content» only with at least one literal segment: `/<slug>`
//     fits every one-segment page, so `/pricing` on it is not content. A surface page
//     (surface: true) or a machine page stays content whatever route it fits.
//   - traction position: the impressions-weighted position of the non-brand rows when
//     they cover at least half of the non-brand impressions (position_source 'queries'),
//     else the page row's (position_source 'page', and the table says «вся страница» /
//     «whole page»).
//   - The absolute ctr test judges the page total minus its brand rows: numbers.non_brand
//     = { impressions, clicks, ctr }; the median test and the shown numbers stay the page row's.

describe('improve: routes and brand-free numbers', () => {
  const generated = (p) => ({ url: X(p), title: p, source: 'existing', surface: false });

  test('a Cyrillic page fits its decoded route and is content; a literal `<3` segment is not a placeholder', async (t) => {
    const cyr = '/%D0%B1%D0%BB%D0%BE%D0%B3/%D1%81%D0%BB%D0%BE%D0%B2%D0%BE';
    const { home } = await trSetup(t, {
      config: TR_CONFIG_EN,
      inventory: { origin: 'https://example.com', surfaces: [{ dir: 'content/blog', routes: ['/блог/<slug>', '/tags/<3/<slug>'] }] },
      pages: [generated(cyr), generated('/tags/%3C3/love'), generated('/tags/other/love')],
      pageRows: [exPage(cyr, 2000, 7, 7.3), exPage('/tags/%3C3/love', 900, 2, 6), exPage('/tags/other/love', 800, 1, 5)],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.ctr), [X(cyr), X('/tags/%3C3/love')]);
    assert.equal(candidates.ctr[0].numbers.template, '/блог/<slug>');
    assert.equal(candidates.ctr[1].numbers.template, '/tags/<3/<slug>');
    assert.match(candidates.ctr[0].plan, /`\/блог\/<slug>`/);
  });

  test('a /<slug> route makes no page content by itself: /pricing and /login are not candidates, a surface page on it still is', async (t) => {
    const { home } = await trSetup(t, {
      config: TR_CONFIG_EN,
      inventory: { origin: 'https://example.com', surfaces: [{ dir: 'content', routes: ['/<slug>', '/blog/<slug>'] }] },
      pages: [generated('/pricing'), generated('/login'), exContent('/about-the-method'), generated('/blog/generated-post')],
      pageRows: [
        exPage('/pricing', 3000, 3, 4),
        exPage('/login', 2500, 1, 2),
        exPage('/about-the-method', 1000, 2, 5),
        exPage('/blog/generated-post', 900, 1, 6),
      ],
    });

    const { candidates } = await exRun(home);

    assert.deepEqual(subjects(candidates.ctr), [X('/about-the-method'), X('/blog/generated-post')]);
    assert.equal(candidates.ctr.some((c) => /template/.test(c.plan) && c.subject === X('/pricing')), false);
  });

  test('traction position comes from the non-brand rows when they cover half the non-brand impressions, else from the page row, marked', async (t) => {
    const ctx = await trSetup(t, {
      config: TR_CONFIG_EN,
      pages: [exContent('/blog/covered'), exContent('/blog/hidden-tail')],
      pageRows: [exPage('/blog/covered', 1000, 120, 2), exPage('/blog/hidden-tail', 2000, 100, 3)],
      pageQueries: [
        exPq('/blog/covered', 'acme reader', 400, 100, 1),
        exPq('/blog/covered', 'read epub on iphone', 500, 15, 8),
        exPq('/blog/covered', 'epub iphone app', 100, 5, 10),
        exPq('/blog/hidden-tail', 'acme', 1000, 90, 1),
        exPq('/blog/hidden-tail', 'one visible query', 200, 2, 9),
      ],
    });

    const result = await exRun(ctx.home);
    const byUrl = Object.fromEntries(result.candidates.traction.map((c) => [c.subject, c.numbers]));

    // covered: 1000 − 400 brand = 600 non-brand, all visible → (500·8 + 100·10) / 600.
    assert.equal(byUrl[X('/blog/covered')].position, (500 * 8 + 100 * 10) / 600);
    assert.equal(byUrl[X('/blog/covered')].position_source, 'queries');
    // hidden-tail: 2000 − 1000 = 1000 non-brand, 200 visible (20 %) → the page row's 3.
    assert.equal(byUrl[X('/blog/hidden-tail')].position, 3);
    assert.equal(byUrl[X('/blog/hidden-tail')].position_source, 'page');
    const rows = tableRows(ruleSection(await readFile(result.reportPath, 'utf8'), 'traction'));
    assert.ok(mdCells(rows.find((l) => l.includes('/blog/hidden-tail'))).includes('3.0 (whole page)'), rows.join('\n'));
    assert.ok(mdCells(rows.find((l) => l.includes('/blog/covered'))).includes('8.3'), rows.join('\n'));
  });

  test('the absolute ctr test subtracts brand rows: brand clicks no longer hide a dead snippet, brand impressions no longer make one', async (t) => {
    const ctx = await trSetup(t, {
      config: TR_CONFIG_EN,
      pages: [exContent('/blog/brand-clicks'), exContent('/blog/brand-impressions')],
      pageRows: [exPage('/blog/brand-clicks', 2000, 300, 3), exPage('/blog/brand-impressions', 400, 2, 12)],
      pageQueries: [
        exPq('/blog/brand-clicks', 'acme epub', 500, 295, 1),
        exPq('/blog/brand-clicks', 'epub reader', 1500, 5, 4),
        exPq('/blog/brand-impressions', 'acme', 150, 0, 1),
      ],
    });
    // brand-impressions sits past position 10, so move it into the top 10 for the ctr rule.
    const snapFile = path.join(ctx.ws, 'data', 'track-2026-10-12.json');
    const snap = JSON.parse(await readFile(snapFile, 'utf8'));
    snap.pages = snap.pages.map((r) => (r.url === X('/blog/brand-impressions') ? { ...r, position: 7 } : r));
    await writeFile(snapFile, JSON.stringify(snap));

    const result = await exRun(ctx.home);

    // brand-clicks: 1500 non-brand impressions, 5 clicks (0.33 %) → absolute, though its page CTR is 15 %.
    // brand-impressions: 250 non-brand impressions, under 300 → not, though its page CTR is 0.5 % at 400.
    assert.deepEqual(subjects(result.candidates.ctr), [X('/blog/brand-clicks')]);
    const [c] = result.candidates.ctr;
    assert.equal(c.numbers.test, 'absolute');
    assert.deepEqual(c.numbers.non_brand, { impressions: 1500, clicks: 5, ctr: 5 / 1500 });
    assert.equal(c.numbers.impressions, 2000);
    const row = tableRows(ruleSection(await readFile(result.reportPath, 'utf8'), 'ctr'))[0];
    assert.ok(row.includes('absolute (non-brand: 1,500 · 0.3%)'), row);
  });

  test('the median ctr test judges the non-brand CTR: brand clicks no longer lift a page over half the band median', async (t) => {
    const ctx = await trSetup(t, {
      config: TR_CONFIG_EN,
      pages: [exContent('/blog/brand-median'), exContent('/blog/a'), exContent('/blog/b'), exContent('/blog/c')],
      pageRows: [
        exPage('/blog/brand-median', 1000, 100, 2),
        exPage('/blog/a', 1000, 80, 2), exPage('/blog/b', 1000, 80, 2), exPage('/blog/c', 1000, 80, 2),
      ],
      pageQueries: [
        exPq('/blog/brand-median', 'acme cards', 200, 84, 1),
        exPq('/blog/brand-median', 'cards app', 800, 16, 2),
      ],
    });
    const result = await exRun(ctx.home);
    // Band median 8 %, half of it 4 %. The page CTR is 10 %, but without the brand rows
    // it is 16 / 800 = 2 %: under half the median (and above the 1 % absolute floor).
    assert.deepEqual(subjects(result.candidates.ctr), [X('/blog/brand-median')]);
    assert.equal(result.candidates.ctr[0].numbers.test, 'median');
  });
});

// ─── A site on basic optimization (references/improve.md, «A site on basic optimization») ───
//
// Pinned for "mode": "basic":
//   - the number is the sum of impressions over the latest 28-day snapshot's page_queries
//     rows whose query has no brand term (the same isBrand filter the rules use);
//   - ≥ 300 → «Что предлагаю» proposes the content system with the number and the top
//     three non-brand queries (impressions summed over pages, descending, ties by query);
//     «Что нужно от тебя» asks for the decision;
//   - < 300 → «Что предлагаю» says the site stays on basic, with the number; nothing needed;
//   - no rule section, no plan line, no «plan.md»; the log line is
//     «базовый режим · показы без бренда N · порог 300 · track-<end>.json».

describe('improve: a site on basic optimization', () => {
  const BASIC_RU = { ...RU_CONFIG, mode: 'basic' };
  const BASIC_EN = { ...EN_CONFIG, mode: 'basic' };
  // Pages and queries that give the system rules candidates (ctr, striking, gap), so a
  // basic report without them proves the rules were not run, not that they found nothing.
  const PAGES = [content('/ctr-low'), content('/near'), content('/a1'), content('/a2')];
  const BRAND_ROWS = [
    pq('/', 'example cards', 5000, 900, 1), // brand: never counts
    pq('/', 'Example Cards flashcards', 700, 80, 1.2), // brand in any case
  ];
  // Each page row is the sum of its query rows, so nothing is hidden and the non-brand
  // total is the sum of the non-brand rows; `pageOverrides` replaces page rows by path.
  const rows = (nonBrand, pageOverrides = []) => {
    const queries = [...BRAND_ROWS, ...nonBrand];
    const byUrl = new Map();
    for (const r of queries) {
      const e = byUrl.get(r.url) ?? { impressions: 0, clicks: 0, weighted: 0 };
      e.impressions += r.impressions;
      e.clicks += r.clicks;
      e.weighted += r.position * r.impressions;
      byUrl.set(r.url, e);
    }
    const overridden = new Set(pageOverrides.map((r) => r.url));
    const pages = [...byUrl]
      .filter(([url]) => !overridden.has(url))
      .map(([url, e]) => ({ url, impressions: e.impressions, clicks: e.clicks, ctr: e.clicks / e.impressions, position: e.weighted / e.impressions }));
    return snapshot(LATEST, [...pages, ...pageOverrides], queries);
  };
  const OVER = [
    pq('/near', 'spanish flashcards', 120, 2, 12),
    pq('/a1', 'spanish flashcards', 80, 3, 9), // same query on another page: summed to 200
    pq('/a2', 'anki alternative', 90, 1, 15),
    pq('/a1', 'ser vs estar cards', 60, 1, 18), // ties 60 with the one below, inserted first:
    pq('/near', 'flashcards from lessons', 60, 0, 14), // the tie goes by query, not by order
    pq('/a2', 'verb drills', 12, 0, 30),
  ]; // 422 non-brand
  const UNDER = [pq('/near', 'spanish flashcards', 200, 2, 12), pq('/a2', 'anki alternative', 99, 1, 15)]; // 299

  const headLine = (md, prefix) => md.split('\n').find((l) => l.startsWith(prefix));

  test('300 or more non-brand impressions: the head proposes the content system with the number and the top three non-brand queries', async (t) => {
    const { home, ws } = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(OVER)] });

    const result = await run(home);
    const md = await readFile(result.reportPath, 'utf8');

    assert.equal(path.basename(result.reportPath), REPORT_NAME);
    assert.equal(md.split('\n')[0], '# cards.example.com · что улучшить · 12 октября');
    assert.match(headLine(md, HEAD_RU[0]), /^\*\*Что произошло:\*\* 15 сентября – 12 октября: /);
    const propose = headLine(md, HEAD_RU[1]);
    // The product's name for the path is «контент-система».
    assert.match(propose, /перейти на контент-систему: /);
    assert.doesNotMatch(propose, /контентн\S* систем/);
    assert.match(propose, /422/);
    assert.match(propose, /«spanish flashcards» 200 · «anki alternative» 90 · «flashcards from lessons» 60/);
    assert.equal(propose.includes('ser vs estar cards'), false, 'only three queries');
    assert.equal(propose.includes('example cards'), false, 'no brand query');
    assert.match(headLine(md, HEAD_RU[0]), /базовый режим/);
    assert.notEqual(headLine(md, HEAD_RU[2]), `${HEAD_RU[2]} ничего не нужно`);
    assert.match(headLine(md, HEAD_RU[2]), /"mode": "system"/);

    assert.deepEqual(result.basic, {
      impressions: 422,
      threshold: 300,
      proposeSystem: true,
      top: [
        { query: 'spanish flashcards', impressions: 200 },
        { query: 'anki alternative', impressions: 90 },
        { query: 'flashcards from lessons', impressions: 60 },
      ],
    });
    const log = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
    assert.deepEqual(log, ['- 2026-10-13 09:00 UTC · improve · базовый режим · показы без бренда 422 · порог 300 · track-2026-10-12.json']);
  });

  test('basic writes no page proposals: no rule section, no plan line, no «plan.md» line', async (t) => {
    const { home } = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(OVER)] });
    const md = await readFile((await run(home)).reportPath, 'utf8');

    for (const rule of RULE_KEYS) assert.equal(md.includes(`\`${rule}\``), false, `${rule} section`);
    assert.equal(/plan\.md|3–5/.test(md), false);
    assert.equal(md.includes('переписать title'), false);

    // The same snapshot on the system does find candidates: the rules were skipped, not empty.
    const sys = await setup(t, { config: RU_CONFIG, pages: PAGES, snapshots: [rows(OVER)] });
    const { candidates } = await run(sys.home);
    assert.ok(RULE_KEYS.some((r) => candidates[r].length > 0));
  });

  test('under 300 non-brand impressions: the head says the site stays on basic, with the number, and nothing is needed', async (t) => {
    const { home, ws } = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(UNDER)] });

    const result = await run(home);
    const md = await readFile(result.reportPath, 'utf8');

    const propose = headLine(md, HEAD_RU[1]);
    assert.match(propose, /остаётся на базовой/);
    assert.match(propose, /299/);
    assert.equal(/систем/.test(propose), false);
    assert.equal(headLine(md, HEAD_RU[2]), `${HEAD_RU[2]} ничего не нужно`);
    assert.equal(result.basic.proposeSystem, false);
    assert.equal(result.basic.impressions, 299);
    const log = logEntries(await readFile(path.join(ws, 'log.md'), 'utf8'));
    assert.deepEqual(log, ['- 2026-10-13 09:00 UTC · improve · базовый режим · показы без бренда 299 · порог 300 · track-2026-10-12.json']);
  });

  test('in English the head reads basic mode, proposes the content system at 300 and keeps basic below it', async (t) => {
    const over = await setup(t, { config: BASIC_EN, pages: PAGES, snapshots: [rows(OVER)] });
    const mdOver = await readFile((await run(over.home)).reportPath, 'utf8');
    assert.equal(mdOver.split('\n')[0], '# cards.example.com · what to improve · October 12');
    assert.match(headLine(mdOver, HEAD_EN[0]), /basic mode/);
    assert.match(headLine(mdOver, HEAD_EN[1]), /content system/);
    assert.match(headLine(mdOver, HEAD_EN[1]), /422/);
    assert.match(headLine(mdOver, HEAD_EN[1]), /“spanish flashcards” 200 · “anki alternative” 90 · “flashcards from lessons” 60/);

    const under = await setup(t, { config: BASIC_EN, pages: PAGES, snapshots: [rows(UNDER)] });
    const mdUnder = await readFile((await run(under.home)).reportPath, 'utf8');
    assert.match(headLine(mdUnder, HEAD_EN[1]), /stays on basic/);
    assert.match(headLine(mdUnder, HEAD_EN[1]), /299/);
    assert.equal(headLine(mdUnder, HEAD_EN[2]), `${HEAD_EN[2]} nothing`);
    const log = logEntries(await readFile(path.join(under.ws, 'log.md'), 'utf8'));
    assert.deepEqual(log, ['- 2026-10-13 09:00 UTC · improve · basic mode · non-brand impressions 299 · threshold 300 · track-2026-10-12.json']);
  });

  test('exactly 300 proposes the system; only the latest 28-day snapshot counts', async (t) => {
    const older = snapshot(PRIOR, [], [pq('/near', 'old query', 5000, 10, 5)]);
    const exactly = [pq('/near', 'spanish flashcards', 201, 2, 12), pq('/a2', 'anki alternative', 99, 1, 15)];
    const { home } = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [older, rows(exactly)] });
    const result = await run(home);
    assert.equal(result.basic.impressions, 300);
    assert.equal(result.basic.proposeSystem, true);
  });

  test('basic with no snapshot keeps improve\'s no-data behaviour: IMPROVE_NO_DATA, nothing written', async (t) => {
    const { home, ws } = await setup(t, { config: BASIC_RU, pages: PAGES });
    await assert.rejects(async () => run(home), (err) => err.code === 'IMPROVE_NO_DATA');
    assert.equal(await exists(path.join(ws, 'reports')), false);
    assert.equal(await exists(path.join(ws, 'log.md')), false);
  });

  test('a basic re-run on the same snapshot is unchanged, as on the system', async (t) => {
    const { home, ws } = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(OVER)] });
    await run(home);
    const second = await run(home);
    assert.deepEqual(second, { unchanged: true, snapshot: 'track-2026-10-12.json' });
    assert.equal((await readdir(path.join(ws, 'reports'))).length, 1);
  });

  test('fork_note system_later: at the threshold the head recalls the fork («контент-система после базовой оптимизации»); below it, nothing changes', async (t) => {
    const later = { fork_note: 'system_later' };
    const over = await setup(t, { config: { ...BASIC_RU, ...later }, pages: PAGES, snapshots: [rows(OVER)] });
    const propose = headLine(await readFile((await run(over.home)).reportPath, 'utf8'), HEAD_RU[1]);
    assert.match(propose, /мы начали с базовой оптимизации и договорились вернуться к контент-системе на этом пороге, и сайт до него дошёл/);
    assert.equal(propose.includes('развилк'), false, 'the owner never saw «развилка»');
    const en = await setup(t, { config: { ...BASIC_EN, ...later }, pages: PAGES, snapshots: [rows(OVER)] });
    assert.match(headLine(await readFile((await run(en.home)).reportPath, 'utf8'), HEAD_EN[1]),
      /we started with basic optimization and agreed to return to the content system at this threshold, and the site has reached it/);
    const under = await setup(t, { config: { ...BASIC_RU, ...later }, pages: PAGES, snapshots: [rows(UNDER)] });
    assert.equal(headLine(await readFile((await run(under.home)).reportPath, 'utf8'), HEAD_RU[1]).includes('договорились вернуться'), false);
    // Without the note, the head at the threshold says nothing of the fork.
    const plain = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(OVER)] });
    assert.equal(headLine(await readFile((await run(plain.home)).reportPath, 'utf8'), HEAD_RU[1]).includes('договорились вернуться'), false);
  });

  test('mode system, or any value other than basic, runs the page rules as before', async (t) => {
    for (const mode of ['system', 'BASIC', 1]) {
      const { home } = await setup(t, { config: { ...RU_CONFIG, mode }, pages: PAGES, snapshots: [rows(OVER)] });
      const result = await run(home);
      assert.equal(result.basic, undefined, String(mode));
      assert.ok(RULE_KEYS.some((r) => result.candidates[r].length > 0), String(mode));
    }
  });

  test('item 6 · hidden non-brand impressions count as the rules count them: page total over its query rows, minus brand rows', async (t) => {
    // UNDER sums to 299 visible non-brand; the home page row shows one impression more than
    // its two brand rows, a hidden query: 300, and the head proposes the system.
    const { home } = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(UNDER, [page('/', 5701, 980, 1.1)])] });
    const result = await run(home);
    assert.equal(result.basic.impressions, 300);
    assert.equal(result.basic.proposeSystem, true);

    // A page with no query rows at all counts by its page row.
    const tail = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(UNDER, [page('/long-tail', 120, 1, 9)])] });
    assert.equal((await run(tail.home)).basic.impressions, 419);
  });

  test('item 6 · without brand terms the head says so in one line, because the number then holds brand searches', async (t) => {
    for (const [config, label] of [[{ ui_locale: 'ru', mode: 'basic' }, 'missing'], [{ ui_locale: 'ru', mode: 'basic', brand_terms: [] }, 'empty']]) {
      const { home } = await setup(t, { config, pages: PAGES, snapshots: [rows(UNDER)] });
      const result = await run(home);
      const md = await readFile(result.reportPath, 'utf8');
      assert.equal(result.basic.impressions, 5999, label);
      assert.match(headLine(md, HEAD_RU[0]), /brand_terms/, label);
      assert.equal(md.split('\n').filter((l) => l.includes('brand_terms')).length, 1, `${label}: one line`);
    }
    const en = await setup(t, { config: { ui_locale: 'en', mode: 'basic' }, pages: PAGES, snapshots: [rows(UNDER)] });
    assert.match(headLine(await readFile((await run(en.home)).reportPath, 'utf8'), HEAD_EN[0]), /brand_terms/);

    const withBrand = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(UNDER)] });
    assert.equal((await readFile((await run(withBrand.home)).reportPath, 'utf8')).includes('brand_terms'), false);
  });

  test('the CLI on basic prints the report path and the three head lines', async (t) => {
    const { home, ws } = await setup(t, { config: BASIC_RU, pages: PAGES, snapshots: [rows(OVER)] });
    const { code, stdout, stderr } = await runCli(['--site', SITE], await cliEnv(home));
    assert.equal(code, 0, stderr);
    const out = stdout.split('\n').filter(Boolean);
    // The CLI runs on the real clock: the report is dated today.
    assert.equal(path.dirname(out[0]), path.join(ws, 'reports'));
    assert.match(path.basename(out[0]), /^\d{4}-\d{2}-\d{2}-improve\.md$/);
    assert.deepEqual(out.slice(1).map((l) => l.slice(0, l.indexOf(':**') + 3)), HEAD_RU);
    assert.match(out[2], /перейти на контент-систему.*422/);
  });
});

// ─── By format (references/improve.md, «By format») ───
// Pages whose pages.json row names a format are summed per format, so the owner scales
// formats, not single pages; a STRATEGY.md that predates formats gets the refresh proposed.

test('the report sums clicks, impressions and installs per format, the format bringing most clicks first', async (t) => {
  const snap = {
    ...snapshot(LATEST, [page('/t1', 400, 40, 3), page('/t2', 200, 10, 6), page('/c1', 300, 60, 2), page('/old', 900, 90, 2)]),
    installs: { window: LATEST, page_total: 7, app_total: 30, pages: [{ url: U('/c1'), campaign: 'seo-c1', first_time_downloads: 5 }, { url: U('/t1'), campaign: 'seo-t1', first_time_downloads: 2 }] },
  };
  const pages = [
    machine('/t1', { format: 'Self-test', state: 'live' }),
    machine('/t2', { format: 'self-test', state: 'live' }),
    machine('/c1', { format: 'Living comparison', state: 'live' }),
    content('/old'),
  ];
  const { home } = await setup(t, { config: EN_CONFIG, pages, snapshots: [snap] });
  const result = await run(home);
  const md = await readFile(result.reportPath, 'utf8');
  const sec = section(md, '## By format');
  const rows = tableRows(sec).map(mdCells);
  assert.deepEqual(mdCells(sec.find((l) => l.startsWith('|'))), ['Format', 'Pages', 'Impressions', 'Clicks', 'Installs']);
  assert.deepEqual(rows, [['Living comparison', '1', '300', '60', '5'], ['Self-test', '2', '600', '50', '2']]);
  assert.deepEqual(result.formats.map((f) => [f.format, f.clicks]), [['Living comparison', 60], ['Self-test', 50]]);
});

test('without installs the table has no installs column; with no format on any row there is no section', async (t) => {
  const { home } = await setup(t, { config: RU_CONFIG, pages: [machine('/t1', { format: 'Диагностика', state: 'live' })], snapshots: [snapshot(LATEST, [page('/t1', 400, 40, 3)])] });
  const md = await readFile((await run(home)).reportPath, 'utf8');
  const sec = section(md, '## По форматам');
  assert.deepEqual(mdCells(sec.find((l) => l.startsWith('|'))), ['Формат', 'Страниц', 'Показы', 'Клики']);
  const none = await setup(t, { config: RU_CONFIG, pages: [machine('/t1', { state: 'live' })], snapshots: [snapshot(LATEST, [page('/t1', 400, 40, 3)])] });
  assert.equal((await readFile((await run(none.home)).reportPath, 'utf8')).includes('## По форматам'), false);
});

test('a STRATEGY.md without formats gets the refresh proposed in the report and in the need line; one with formats does not', async (t) => {
  const legacy = await setup(t, { config: RU_CONFIG, pages: [], snapshots: [snapshot(LATEST, [])] });
  await writeFile(path.join(legacy.ws, 'STRATEGY.md'), '# Стратегия\n\n## Кластеры\n\n| # | Кластер | Решение |\n| --- | --- | --- |\n| 1 | x | да |\n');
  const md = await readFile((await run(legacy.home)).reportPath, 'utf8');
  const sec = nonEmpty(section(md, '## Обновить стратегию'));
  assert.match(sec.join('\n'), /стратегию писали без карты болей и интересов и без форматов/);
  assert.match(md, /\*\*Что нужно от тебя:\*\* .*решить, обновляем ли стратегию/);

  const fresh = await setup(t, { config: RU_CONFIG, pages: [], snapshots: [snapshot(LATEST, [])] });
  await writeFile(path.join(fresh.ws, 'STRATEGY.md'), '## Форматы\n\n| # | Формат | Какую боль решает | Что уникального |\n| --- | --- | --- | --- |\n| 1 | Тест | бросают | сортер |\n');
  const md2 = await readFile((await run(fresh.home)).reportPath, 'utf8');
  assert.equal(md2.includes('Обновить стратегию'), false);
  assert.equal(/обновляем ли стратегию/.test(md2), false);
});

test('a format counts only its live and indexed pages: an open PR or a dropped page adds no page to it', async (t) => {
  const pages = [
    machine('/t1', { format: 'Self-test', state: 'live' }),
    machine('/t2', { format: 'Self-test', state: 'indexed' }),
    machine('/t3', { format: 'Self-test', state: 'pr' }),
    machine('/t4', { format: 'Self-test', state: 'dropped' }),
    machine('/c1', { format: 'Living comparison', state: 'pr' }),
  ];
  const { home } = await setup(t, { config: EN_CONFIG, pages, snapshots: [snapshot(LATEST, [page('/t1', 400, 40, 3), page('/t2', 100, 10, 3), page('/t3', 50, 5, 3)])] });
  const result = await run(home);
  assert.deepEqual(result.formats.map((f) => [f.format, f.pages, f.impressions, f.clicks]), [['Self-test', 2, 500, 50]]);
});
