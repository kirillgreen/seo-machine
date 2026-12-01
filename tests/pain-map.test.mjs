// The pain and interest map's check: scripts/lib/pain-map.mjs and `research.mjs check-map`.
// A fresh temp workspace per test; no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkPainMap, latestPainMap, unreliableNumbers, citedUnreliable, countLinkedQuotes } from '../scripts/lib/pain-map.mjs';
import { runResearchCheckMap } from '../scripts/research.mjs';
import { url, THREAD, QUOTES, reportText } from './helpers/pain-map-fixture.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'scripts', 'research.mjs');
const SITE = 'shelf.invalid';
const NOW = new Date('2026-11-30T09:00:00Z');

async function workspace(t, { threads = 6, report = reportText(), reportName = '2026-11-20-pain-map.md', threadText = THREAD, config = { ui_locale: 'ru' } } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-painmap-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(path.join(ws, 'research', 'pain-map'), { recursive: true });
  await mkdir(path.join(ws, 'reports'), { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(config));
  for (let i = 1; i <= threads; i++) await writeFile(path.join(ws, 'research', 'pain-map', `0${i}-thread-${i}.md`), threadText(i));
  if (report !== null) await writeFile(path.join(ws, 'reports', reportName), report);
  return { home, ws };
}

const failing = (checks) => checks.filter((c) => c.status === 'fail').map((c) => c.check);

test('a complete map passes every check', async (t) => {
  const { ws } = await workspace(t);
  const { checks, report, threads } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), []);
  assert.equal(report.name, '2026-11-20-pain-map.md');
  assert.equal(threads, 6);
});

test('no report fails pain_map_report in plain words', async (t) => {
  const { ws } = await workspace(t, { report: null });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), ['pain_map_report']);
  assert.match(checks.find((c) => c.check === 'pain_map_report').reason, /карты болей и интересов ещё нет/);
});

test('fewer than 6 thread files fail pain_map_threads', async (t) => {
  const { ws } = await workspace(t, { threads: 5 });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), ['pain_map_threads']);
  assert.match(checks.find((c) => c.check === 'pain_map_threads').reason, /веток исследования 5, нужно не меньше 6/);
});

test('a thread with fewer than 3 distinct source URLs fails pain_map_sources and names it', async (t) => {
  const thin = (n) => (n === 3 ? `# Thread 3\n\n- one ([a](${url('x')}))\n- same again ([a](${url('x')}))\n- two ([b](${url('y')}))\n` : THREAD(n));
  const { ws } = await workspace(t, { threadText: thin });
  const { checks } = await checkPainMap(ws, { locale: 'en', now: NOW });
  assert.deepEqual(failing(checks), ['pain_map_sources']);
  assert.match(checks.find((c) => c.check === 'pain_map_sources').reason, /thread 03-thread-3: 2 sources, at least 3/);
});

test('fewer than 8 verbatim quotes with a URL fail pain_map_quotes; a quote without a link does not count', async (t) => {
  const quotes = [...QUOTES.slice(0, 7), '- «Без ссылки цитата не считается»'];
  const { ws } = await workspace(t, { report: reportText({ quotes }) });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), ['pain_map_quotes']);
  assert.match(checks.find((c) => c.check === 'pain_map_quotes').reason, /дословных цитат со ссылкой 7, разных источников у них 7; нужно не меньше 8 цитат из 5 источников/);
});

test('quotes in a paragraph count one per quote followed by its own link', () => {
  const line = `"I've studied for years" ([YouTube](${url(1)})). "Still can't speak" ([Bluesky](${url(2)})). "No link here." Then «и ещё» (${url(3)}).`;
  assert.equal(countLinkedQuotes(line), 3);
});

test('a number line without a level fails pain_map_levels, quoting the line', async (t) => {
  const { ws } = await workspace(t, { report: reportText({ levels: false }) });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), ['pain_map_levels']);
  assert.match(checks.find((c) => c.check === 'pain_map_levels').reason, /Дочитывают книгу/);
});

test('a report without «Цифры, которые не держатся» fails pain_map_unreliable', async (t) => {
  const { ws } = await workspace(t, { report: reportText({ unreliable: false }) });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), ['pain_map_unreliable']);
});

test('an English report reads its own headings and levels', async (t) => {
  const report = [
    '## In their own words', '', ...QUOTES.map((q) => q.replace('«', '"').replace('»', '"')), '',
    '## Numbers that survive a second look', '', '- 12% day-30 retention — platform estimate', '- 37% estimate their level accurately — measured, a preprint', '',
    '## Numbers that do not hold', '', '- **10,000 words** to be fluent — a native-speaker count', '',
  ].join('\n');
  const { ws } = await workspace(t, { report, config: { ui_locale: 'en' } });
  const { checks } = await checkPainMap(ws, { locale: 'en', now: NOW });
  assert.deepEqual(failing(checks), []);
});

test('the newest report by date wins, a -2 the same day after the first; an old map warns and still passes', async (t) => {
  const { ws } = await workspace(t, { reportName: '2026-08-01-pain-map.md' });
  await writeFile(path.join(ws, 'reports', '2026-07-01-pain-map.md'), '');
  assert.equal((await latestPainMap(ws)).name, '2026-08-01-pain-map.md');
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), []);
  assert.match(checks.find((c) => c.check === 'pain_map_age').reason, /121 дней/);
  await writeFile(path.join(ws, 'reports', '2026-08-01-pain-map-2.md'), '');
  assert.equal((await latestPainMap(ws)).name, '2026-08-01-pain-map-2.md');
});

test('the unreliable list takes the number in bold, else the first number, and a page citing one is caught in any spacing', () => {
  const list = unreliableNumbers(reportText());
  assert.deepEqual(list.map((i) => i.token), ['80%', '68%']);
  assert.deepEqual(citedUnreliable('Говорят, 80 % бросают на первой главе.', list).map((i) => i.token), ['80%']);
  assert.deepEqual(citedUnreliable('Из 180% роста и 0.68% доли ничего не следует.', list), []);
  const en = unreliableNumbers('## Numbers that do not hold\n\n- **10,000 words** to be fluent\n- 3,000–5,000 hours a year\n');
  assert.deepEqual(en.map((i) => i.token), ['10000', '3000']);
  assert.equal(citedUnreliable('You need 10 000 words.', en).length, 1);
  assert.equal(unreliableNumbers('# no such section'), null);
});

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, cwd: REPO, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('CLI check-map prints a line per check and exits 3 on a failure, 0 when the map passes', async (t) => {
  const { home, ws } = await workspace(t, { threads: 5 });
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;
  const bad = await runCli(['check-map', '--site', SITE], env);
  assert.equal(bad.code, 3, bad.stderr);
  assert.match(bad.stdout, /^pain-map 2026-11-20-pain-map\.md: 1 fail · 0 warn\n/);
  assert.match(bad.stdout, /\nfail pain_map_threads — веток исследования 5/);
  await writeFile(path.join(ws, 'research', 'pain-map', '06-thread-6.md'), THREAD(6));
  const good = await runCli(['check-map', '--site', SITE], env);
  assert.equal(good.code, 0, good.stdout);
  assert.match(good.stdout, /\nok pain_map_quotes\n/);
  const usage = await runCli(['check-map', '--site', SITE, '--full'], env);
  assert.equal(usage.code, 2);
});

test('runResearchCheckMap speaks the workspace ui_locale', async (t) => {
  const { home } = await workspace(t, { report: null, config: { ui_locale: 'en' } });
  const result = await runResearchCheckMap({ site: SITE, home, env: {}, now: NOW });
  assert.equal(result.fails, 1);
  assert.match(result.checks.find((c) => c.check === 'pain_map_report').reason, /there is no pain and interest map yet/);
});

// ─── Review round: parsers that passed or failed the wrong input ───

test('an unreliable item yields one number: no list marker, a bold span without a digit falls back, a unit wins over a year, a bare number needs two digits', () => {
  const un = (md) => unreliableNumbers(`## Цифры, которые не держатся\n\n${md}`).map((i) => i.token);
  assert.deepEqual(un('1. 95% of learners forget in a week'), ['95%']);
  assert.deepEqual(un('- **Стили обучения** работают у 80% людей'), ['80%']);
  assert.deepEqual(un('- In 2019, 40% of users quit'), ['40%']);
  assert.deepEqual(un('- 10 minutes a day is enough'), ['10']);
  assert.deepEqual(un('- **7** причин бросить'), ['']);
  assert.deepEqual(un('| Цифра | Почему |\n| --- | --- |\n| 95% | миф |\n| **2 500** слов | нет метода |'), ['95%', '2500']);
});

test('a cited number is found next to a year, and a bare one never inside a date, a time or a link', () => {
  assert.equal(citedUnreliable('In 2019 40% of users quit', [{ text: 'x', token: '40%' }]).length, 1);
  assert.equal(citedUnreliable('Updated 2024-10-05.', [{ text: 'x', token: '10' }]).length, 0);
  assert.equal(citedUnreliable('Обновлено 10.05.2024 в 12:10.', [{ text: 'x', token: '10' }]).length, 0);
  assert.equal(citedUnreliable('See [the study](https://x.invalid/10/) and https://y.invalid/?p=10', [{ text: 'x', token: '10' }]).length, 0);
  assert.equal(citedUnreliable('Хватит 10 минут в день.', [{ text: 'x', token: '10' }]).length, 1);
  assert.equal(citedUnreliable('Нужно 15 000 слов.', [{ text: 'x', token: '15000' }]).length, 1);
  assert.equal(citedUnreliable('Около 95,5% читателей.', [{ text: 'x', token: '95%' }]).length, 0);
});

const quotesReport = (quoteLines, reliable = '## Цифры, которые выдерживают проверку\n\n| Цифра | Уровень |\n| --- | --- |\n| 40% | замерено |') => [
  '# Карта', '', '## Их словами', '', ...quoteLines, '', reliable, '', '## Цифры, которые не держатся', '', '- **99%** миф', '',
].join('\n');
const qUrl = (i) => url(`q${i}`);

test('a blockquote with its link on the next «>» line counts, and so does a link before the quote', async (t) => {
  // The voice-of-the-customer thread holds each quote next to its link.
  const threadText = (n) => `${THREAD(n)}${n === 1 ? Array.from({ length: 8 }, (_, i) => `- «цитата номер ${i}» ${qUrl(i)}`).join('\n') : ''}\n`;
  const block = Array.from({ length: 8 }, (_, i) => `> «цитата номер ${i}»\n> — u/x, ${qUrl(i)}\n`);
  const a = await workspace(t, { report: quotesReport(block), threadText });
  assert.deepEqual(failing((await checkPainMap(a.ws, { locale: 'ru', now: NOW })).checks), []);
  const before = Array.from({ length: 8 }, (_, i) => `- [reddit](${qUrl(i)}): «цитата номер ${i}»`);
  const b = await workspace(t, { report: quotesReport(before), threadText });
  assert.deepEqual(failing((await checkPainMap(b.ws, { locale: 'ru', now: NOW })).checks), []);
});

test('quotes count as distinct quote and link pairs from at least 5 sources, and the message says where the link goes', async (t) => {
  const same = await workspace(t, { report: quotesReport(Array.from({ length: 8 }, () => `- «одна и та же» ${qUrl(1)}`)) });
  const r1 = await checkPainMap(same.ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(r1.checks), ['pain_map_quotes']);
  assert.match(r1.checks.find((c) => c.check === 'pain_map_quotes').reason, /дословных цитат со ссылкой 1, разных источников у них 1.*в той же строке, что и цитата/);
  const four = await workspace(t, { report: quotesReport(Array.from({ length: 8 }, (_, i) => `- «цитата номер ${i}» ${qUrl(i % 4)}`)) });
  const r2 = await checkPainMap(four.ws, { locale: 'en', now: NOW });
  assert.deepEqual(failing(r2.checks), ['pain_map_quotes']);
  assert.match(r2.checks.find((c) => c.check === 'pain_map_quotes').reason, /8 verbatim quotes with a link from 4 distinct sources/);
});

test('the numbers that survive: a missing section, a section with no number line, and claim text that only mentions a level word all fail', async (t) => {
  const lines = QUOTES;
  for (const [name, reliable, re] of [
    ['missing', '', /нет раздела «Цифры, которые выдерживают проверку»/],
    ['prose', '## Цифры, которые выдерживают проверку\n\n40% людей бросают через неделю.', /нет ни одной цифры строкой/],
    ['claim text', '## Цифры, которые выдерживают проверку\n\n- 40% of people open the platform daily', /нет уровня.*40% of people open the platform daily/],
    ['no level column', '## Цифры, которые выдерживают проверку\n\n| Цифра | Источник |\n| --- | --- |\n| 40% | замерено в опросе |', /нет уровня/],
  ]) {
    const { ws } = await workspace(t, { report: quotesReport(lines, reliable) });
    const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
    assert.deepEqual(failing(checks), ['pain_map_levels'], name);
    assert.match(checks.find((c) => c.check === 'pain_map_levels').reason, re, name);
  }
  for (const [name, reliable] of [
    ['nested source bullet', '## Цифры, которые выдерживают проверку\n\n- 40% бросают (замерено)\n  - Источник: https://x.invalid/1'],
    ['bold level cell', '## Цифры, которые выдерживают проверку\n\n| Цифра | **Уровень** |\n| --- | --- |\n| 40% | **замерено** |'],
    ['level after a dash', '## Цифры, которые выдерживают проверку\n\n- 40% бросают ([опрос](https://x.invalid/1)) — самоотчёт, n = 300'],
  ]) {
    const { ws } = await workspace(t, { report: quotesReport(lines, reliable) });
    assert.deepEqual(failing((await checkPainMap(ws, { locale: 'ru', now: NOW })).checks), [], name);
  }
});

test('headings: «не выдерживают», "do not survive", "fail" and a typographic apostrophe all name the numbers that do not hold', async (t) => {
  for (const heading of ['Цифры, которые не выдерживают проверку', 'Numbers that don’t hold', 'Numbers that do not survive', 'Numbers that fail a second look']) {
    const report = quotesReport(QUOTES).replace('## Цифры, которые не держатся', `## ${heading}`);
    const { ws } = await workspace(t, { report });
    const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
    assert.deepEqual(failing(checks), [], heading);
    assert.deepEqual(unreliableNumbers(report).map((i) => i.token), ['99%'], heading);
  }
});

test('the threads together need 10 distinct sources, and every quote link must come from a thread', async (t) => {
  const shared = (n) => `# Thread ${n}\n\n- a ${url('s1')}\n- b ${url('s2')}\n- c ${url('s3')}\n${n === 1 ? QUOTES.join('\n') : ''}\n`;
  const narrow = await workspace(t, { threadText: (n) => (n === 1 ? shared(1) : shared(n)) });
  const r1 = await checkPainMap(narrow.ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(r1.checks), []);
  const tiny = await workspace(t, { threadText: (n) => `# Thread ${n}\n\n- a ${url('s1')}\n- b ${url('s2')}\n- c ${url('s3')}\n` });
  const r2 = await checkPainMap(tiny.ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(r2.checks), ['pain_map_sources', 'pain_map_quotes']);
  assert.match(r2.checks.find((c) => c.check === 'pain_map_sources').reason, /во всех ветках вместе разных ссылок на источники 3, нужно не меньше 10/);
  assert.match(r2.checks.find((c) => c.check === 'pain_map_quotes').reason, /ссылок из «Их словами» нет ни в одной ветке/);
});

// ─── Stranger runs: a number alone is no citation ───
// A «do not hold» item matches a page sentence (or table row) only when that sentence holds
// its number and two distinctive words of its label: its bold head, else its first clause.

test('the stranger collisions pass: the same number in another claim is no citation', () => {
  const coinbase = unreliableNumbers('## Цифры, которые не держатся\n\n- **Лимит Coinbase Advanced Trade 30 запросов в секунду:** есть только в сторонних профилях.\n');
  assert.deepEqual(coinbase.map((i) => i.token), ['30']);
  assert.deepEqual(citedUnreliable('We count a strategy only after 30 trades. Fewer trades say nothing.', coinbase), []);
  const trend = unreliableNumbers('## Numbers that do not hold\n\n- **78 % win rate у TrendRider после правок**: оценка автора без метода.\n');
  assert.deepEqual(citedUnreliable('About 78 % of trades opened and closed on the same bar (MQL5, section 3).', trend), []);
  const tea = unreliableNumbers('## Цифры, которые не держатся\n\n- **«Шу всегда заваривать 94 °C»** как закон: источники дают от 90,5 °C до кипятка.\n');
  assert.deepEqual(tea.map((i) => i.token), ['94']);
  assert.deepEqual(citedUnreliable('Lady.mail.ru советует заваривать шу «практически кипятком (94 оC)».', tea), []);
});

test('a page restating the unreliable claim with its context is caught, in a sentence or a table row', () => {
  const coinbase = unreliableNumbers('## Цифры, которые не держатся\n\n- **Лимит Coinbase Advanced Trade 30 запросов в секунду:** есть только в сторонних профилях.\n');
  assert.equal(citedUnreliable('Учтите лимит Coinbase: 30 запросов в секунду, не больше.', coinbase).length, 1);
  assert.equal(citedUnreliable('| Биржа | Лимит |\n| --- | --- |\n| Coinbase Advanced | 30 запросов в секунду |', coinbase).length, 1);
  // The words and the number in different sentences are no citation.
  assert.equal(citedUnreliable('У Coinbase свой лимит запросов. Мы ждём 30 секунд.', coinbase).length, 0);
  const tea = unreliableNumbers('## Цифры, которые не держатся\n\n- **«Шу всегда заваривать 94 °C»** как закон: источники дают от 90,5 °C до кипятка.\n');
  assert.equal(citedUnreliable('Шу всегда заваривают при 94 °C.', tea).length, 1);
  // A label of one word asks for that one word; a number with no words left keeps the old rule.
  const one = unreliableNumbers('## Numbers that do not hold\n\n- **10,000 words** to be fluent\n');
  assert.equal(citedUnreliable('You need 10 000 words.', one).length, 1);
  assert.equal(citedUnreliable('We tested 10 000 users.', one).length, 0);
});

test('«N процентов», "N percent" and "N per cent" read as N%', () => {
  const list = unreliableNumbers('## Цифры, которые не держатся\n\n- **90 % трейдеров теряют деньги**: первоисточника нет.\n');
  assert.equal(citedUnreliable('Говорят, что 90 процентов трейдеров теряют деньги.', list).length, 1);
  const en = unreliableNumbers('## Numbers that do not hold\n\n- **90 percent of traders lose money** — no source\n');
  assert.equal(citedUnreliable('They say 90% of traders lose their money.', en).length, 1);
  assert.equal(citedUnreliable('They say 90 per cent of traders lose their money.', en).length, 1);
  assert.equal(citedUnreliable('They say 90 percent of traders lose their money.', en).length, 1);
  assert.deepEqual(en.map((i) => i.token), ['90%']);
});

// ─── Stranger runs: a quote must be in the thread its link comes from ───

test('a fabricated quote with a real thread URL fails pain_map_quotes and the message names it', async (t) => {
  const quotes = QUOTES.map((q, i) => (i === 2 ? `- «Читать по вечерам мне никогда не хватало сил и времени» ([форум](${url('q2')}))` : q));
  const { ws } = await workspace(t, { report: reportText({ quotes }) });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), ['pain_map_quotes']);
  assert.match(checks.find((c) => c.check === 'pain_map_quotes').reason, /цитаты нет в ветке рядом с её ссылкой: «читать по вечерам мне никогда не хватало сил…» \(https:\/\/forum\.invalid\/t\/q2\)/);
  const en = await checkPainMap(ws, { locale: 'en', now: NOW });
  assert.match(en.checks.find((c) => c.check === 'pain_map_quotes').reason, /not in the thread that has its link: «читать по вечерам/);
});

test('a real quote passes with other typographic quotes, case, spacing and an ellipsis', async (t) => {
  const threadText = (n) => THREAD(n).replace('## What we could not verify', `- "It's  the Middle… of the book where I stop, every single time" (${url(`m${n}`)})\n\n## What we could not verify`);
  const quotes = [...QUOTES.slice(0, 7), `- “it’s the middle of the book where i stop, every single time” ([reddit](${url('m4')}))`];
  const { ws } = await workspace(t, { report: reportText({ quotes }), threadText });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), [], checks.find((c) => c.check === 'pain_map_quotes').reason);
});

// ─── Review round: number-only heads, every case of «процент», quotes across «>» lines and ellipses ───

test('a head that is only the number takes the words of the whole item; a bare number only when the item has no word', () => {
  const head = unreliableNumbers('## Numbers that do not hold\n\n- **30 req/s** — Coinbase Advanced limit, only on third-party profiles (Medium, 2023)\n');
  assert.deepEqual(head.map((i) => i.token), ['30']);
  assert.deepEqual(citedUnreliable('We count a strategy only after 30 trades.', head), []);
  assert.equal(citedUnreliable('Coinbase Advanced allows 30 req/s per key.', head).length, 1);
  const bare = unreliableNumbers('## Цифры, которые не держатся\n\n- **30** — лимит запросов Coinbase в секунду\n');
  assert.deepEqual(citedUnreliable('Мы ждём 30 секунд между сделками.', bare), []);
  assert.equal(citedUnreliable('Лимит Coinbase: 30 запросов, не больше.', bare).length, 1);
  const row = unreliableNumbers('## Цифры, которые не держатся\n\n| Цифра | О чём | Где ходит |\n|---|---|---|\n| 30 | лимит запросов Coinbase | профили на Medium |\n');
  assert.deepEqual(row.map((i) => i.token), ['30']);
  assert.deepEqual(citedUnreliable('Стратегию считаем после 30 сделок.', row), []);
  assert.equal(citedUnreliable('| Биржа | Лимит |\n|---|---|\n| Coinbase | 30 запросов |', row).length, 1);
  const none = unreliableNumbers('## Numbers that do not hold\n\n- **30**\n');
  assert.equal(citedUnreliable('We wait 30 days.', none).length, 1, 'no word anywhere: the number alone');
});

test('every case form of «процент» reads as %', () => {
  const list = unreliableNumbers('## Цифры, которые не держатся\n\n- **90 % трейдеров теряют деньги**: первоисточника нет.\n');
  for (const form of ['процент', 'процента', 'процентов', 'процентам', 'процентами', 'процентах']) {
    assert.equal(citedUnreliable(`Говорят, к 90 ${form} трейдеров теряют деньги.`, list).length, 1, form);
  }
});

test('check-map reads a quote across «>» lines of a thread, compares the run before an ellipsis, and fails a quote with no word', async (t) => {
  const threadText = (n) => THREAD(n).replace('## What we could not verify', `> «Я читаю по вечерам,\n> но к середине книги бросаю» (${url(`m${n}`)})\n\n«Читаю каждый вечер, а потом всё равно бросаю на середине» (${url(`e${n}`)})\n\n## What we could not verify`);
  const quotes = [...QUOTES.slice(0, 6), `- «Я читаю по вечерам, но к середине книги бросаю» ([форум](${url('m4')}))`, `- «Читаю каждый вечер … бросаю на середине» ([форум](${url('e4')}))`];
  const { ws } = await workspace(t, { report: reportText({ quotes }), threadText });
  const { checks } = await checkPainMap(ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(checks), [], checks.find((c) => c.check === 'pain_map_quotes').reason);

  // «...» counts as a quote (three characters) and has no word to look for.
  const empty = QUOTES.map((q, i) => (i === 2 ? `- «...» ([форум](${url('q2')}))` : q));
  const e = await workspace(t, { report: reportText({ quotes: empty }) });
  const r = await checkPainMap(e.ws, { locale: 'ru', now: NOW });
  assert.deepEqual(failing(r.checks), ['pain_map_quotes']);
  assert.match(r.checks.find((c) => c.check === 'pain_map_quotes').reason, /цитаты нет в ветке рядом с её ссылкой: «\.\.\.» \(https:\/\/forum\.invalid\/t\/q2\)/);
});
