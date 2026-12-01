// The strategy check (scripts/strategy.mjs, scripts/lib/strategy.mjs) and the format
// helpers the run, the validator and improve share. Temp workspaces; no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runStrategyCheck } from '../scripts/strategy.mjs';
import { checkStrategyText, formatsOf, clustersOf, planLineFormat, briefFormat, formatGates, normFormat, resolveFormat } from '../scripts/lib/strategy.mjs';
import { writeMap } from './helpers/pain-map-fixture.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'scripts', 'strategy.mjs');
const SITE = 'shelf.invalid';
const NOW = new Date('2026-11-30T09:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

export function strategyText({ formats, clusters } = {}) {
  const f = formats ?? [
    '| 1 | Диагностика «почему бросаю книгу» | Бросают на середине (карта: «Где застревают») | Тест из 6 вопросов раскладывает на 4 причины, план на каждую | тест из 6 вопросов | да | 2 275 в месяц, Bukvarix | |',
    '| 2 | Живое сравнение читалок | Не знают, какую читалку взять (карта: «Что уже пробовали») | Датированная таблица с журналом изменений | нет | да | нет данных | |',
  ];
  const c = clusters ?? [
    '| 1 | бросаю книгу на середине | Диагностика «почему бросаю книгу» | интерактивная | да | «бросаю книги» | пробел | нет данных | |',
    '| 2 | какую читалку выбрать | 2 | сравнение | да | «лучшая читалка» | пробел | нет данных | |',
  ];
  return [
    '# Стратегия · shelf.invalid · 30 ноября',
    '',
    '## Форматы',
    '',
    '| # | Формат | Какую боль решает | Что уникального | Артефакт | Ведёт в продукт? | Спрос | Решение |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...f,
    '',
    '## Кластеры',
    '',
    '| # | Кластер | Формат | Тип страницы | Ведёт в продукт? | Главные запросы | Почему можем выиграть | Спрос | Решение |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...c,
    '',
  ].join('\n');
}

const failing = (checks) => checks.filter((c) => c.status === 'fail').map((c) => c.check);
const reason = (checks, name) => checks.find((c) => c.check === name)?.reason ?? '';

test('a strategy with formats and clusters that name them passes, by name or by number', () => {
  assert.deepEqual(failing(checkStrategyText(strategyText(), { locale: 'ru' })), []);
  assert.deepEqual(formatsOf(strategyText()).map((f) => [f.name, f.artefact]), [['Диагностика «почему бросаю книгу»', 'тест из 6 вопросов'], ['Живое сравнение читалок', 'нет']]);
  assert.deepEqual(clustersOf(strategyText()).map((c) => c.format), ['Диагностика «почему бросаю книгу»', '2']);
});

test('no STRATEGY.md and no formats table each fail in plain words', () => {
  assert.deepEqual(failing(checkStrategyText(null, { locale: 'ru' })), ['strategy_file']);
  const legacy = '# Стратегия\n\n## Кластеры\n\n| # | Кластер | Тип страницы | Решение |\n| --- | --- | --- | --- |\n| 1 | бросаю книгу | гайд | да |\n';
  const checks = checkStrategyText(legacy, { locale: 'ru' });
  assert.ok(failing(checks).includes('strategy_formats'));
  assert.match(reason(checks, 'strategy_formats'), /нет таблицы «Форматы»/);
  assert.match(reason(checks, 'strategy_clusters'), /нет колонки «Формат»/);
});

test('a format without its pain or without «что уникального» fails strategy_formats, naming it', () => {
  const formats = [
    '| 1 | Диагностика | | Тест из 6 вопросов | тест | да | нет данных | |',
    '| 2 | Живое сравнение читалок | Не знают, что взять | <что уникального> | нет | да | нет данных | |',
  ];
  const checks = checkStrategyText(strategyText({ formats, clusters: ['| 1 | бросаю книгу | 1 | гайд | да | «x» | пробел | нет данных | |'] }), { locale: 'ru' });
  assert.deepEqual(failing(checks), ['strategy_formats']);
  assert.match(reason(checks, 'strategy_formats'), /«Диагностика» не сказано, какую боль/);
  assert.match(reason(checks, 'strategy_formats'), /«Живое сравнение читалок» не сказано, что в нём уникального/);
});

test('a cluster row with no format, or a format not in the table, fails strategy_clusters', () => {
  const clusters = [
    '| 1 | бросаю книгу | | гайд | да | «x» | пробел | нет данных | |',
    '| 2 | какую читалку выбрать | Подборка цитат | сравнение | да | «y» | пробел | нет данных | |',
  ];
  const checks = checkStrategyText(strategyText({ clusters }), { locale: 'ru' });
  assert.deepEqual(failing(checks), ['strategy_clusters']);
  assert.match(reason(checks, 'strategy_clusters'), /у кластера «бросаю книгу» не назван формат/);
  assert.match(reason(checks, 'strategy_clusters'), /«какую читалку выбрать» называет формат «Подборка цитат», которого нет/);
});

test('English headings and columns read the same way', () => {
  const text = [
    '## Formats', '', '| # | Format | Pain it answers | What is unique | Artefact | Leads to the product? | Demand | Decision |', '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | Self-test | Readers quit midway | A 6-question sorter | a 6-question test | yes | no data | |', '',
    '## Clusters', '', '| # | Cluster | Format | Page type | Decision |', '| --- | --- | --- | --- | --- |', '| 1 | quit books midway | Self-test | interactive | |', '',
  ].join('\n');
  assert.deepEqual(failing(checkStrategyText(text, { locale: 'en' })), []);
});

// ─── Stranger runs: the marks read strictly ───

test('a «Решение» cell is empty, да, нет or позже (a comment after a dash allowed); anything else fails naming the row', () => {
  const formats = [
    '| 1 | Диагностика | боль | механизм | тест | да | нет данных | Да — сначала она |',
    '| 2 | Живое сравнение читалок | боль | механизм | нет | да | нет данных | может быть |',
  ];
  const clusters = [
    '| 1 | бросаю книгу | 1 | гайд | да | «x» | пробел | нет данных | позже |',
    '| 2 | какую читалку выбрать | 2 | сравнение | да | «y» | пробел | нет данных | ок |',
    '| 3 | читалка для pdf | 2 | сравнение | да | «z» | пробел | нет данных | |',
  ];
  const checks = checkStrategyText(strategyText({ formats, clusters }), { locale: 'ru' });
  assert.deepEqual(failing(checks), ['strategy_marks']);
  assert.match(reason(checks, 'strategy_marks'), /строка «Живое сравнение читалок»: в «Решение» стоит «может быть»/);
  assert.match(reason(checks, 'strategy_marks'), /строка «какую читалку выбрать»: в «Решение» стоит «ок»/);
  assert.doesNotMatch(reason(checks, 'strategy_marks'), /Диагностика|бросаю книгу|читалка для pdf/);
  const en = checkStrategyText(strategyText({ formats: ['| 1 | Self-test | pain | mechanism | a test | yes | no data | YES - first |'], clusters: ['| 1 | quit midway | 1 | guide | yes | «x» | gap | no data | maybe |'] }), { locale: 'en' });
  assert.match(reason(en, 'strategy_marks'), /the row «quit midway»: «Decision» says «maybe»/);
  assert.equal(checkStrategyText(strategyText(), { locale: 'ru' }).find((c) => c.check === 'strategy_marks').status, 'ok');
});

test('a row whose decision merged into the demand cell fails with a hint', () => {
  const clusters = [
    '| 1 | бросаю книгу | 1 | гайд | да | «x» | пробел | 3 004, Яндекс, Bukvarix да |',
    '| 2 | какую читалку выбрать | 2 | сравнение | да | «y» | пробел | нет данных | нет |',
  ];
  const checks = checkStrategyText(strategyText({ clusters }), { locale: 'ru' });
  assert.deepEqual(failing(checks), ['strategy_marks']);
  assert.match(reason(checks, 'strategy_marks'), /строка «бросаю книгу»: ячейки «Решение» нет, а «Спрос» кончается на «да»/);
});

async function workspace(t, { map = true, strategy = strategyText() } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-strategy-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ ui_locale: 'ru' }));
  if (map) await writeMap(ws);
  if (strategy !== null) await writeFile(path.join(ws, 'STRATEGY.md'), strategy);
  return { home, ws };
}

test('the strategy check fails when the pain map check fails, and passes with both in place', async (t) => {
  const bad = await workspace(t, { map: false });
  const result = await runStrategyCheck({ site: SITE, home: bad.home, env: {}, now: NOW });
  assert.ok(failing(result.checks).includes('pain_map_report'));
  assert.ok(failing(result.checks).includes('pain_map_threads'));
  const good = await workspace(t);
  const ok = await runStrategyCheck({ site: SITE, home: good.home, env: {}, now: NOW });
  assert.equal(ok.fails, 0, JSON.stringify(ok.checks));
});

test('--map-only checks the map alone, before STRATEGY.md exists', async (t) => {
  const { home } = await workspace(t, { strategy: null });
  const result = await runStrategyCheck({ site: SITE, home, env: {}, now: NOW, mapOnly: true });
  assert.equal(result.fails, 0);
  const full = await runStrategyCheck({ site: SITE, home, env: {}, now: NOW });
  assert.deepEqual(failing(full.checks), ['strategy_file']);
});

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, cwd: REPO, timeout: 20_000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

test('CLI: check prints a line per check and exits 3 on a failure, 0 when it passes, 2 on usage', async (t) => {
  const { home, ws } = await workspace(t, { strategy: '# Стратегия\n' });
  const env = { ...process.env, HOME: home };
  delete env.SEO_MACHINE_WORKSPACE;
  const bad = await runCli(['check', '--site', SITE], env);
  assert.equal(bad.code, 3, bad.stderr);
  assert.match(bad.stdout, /^strategy check: 2 fail · 0 warn\n/);
  assert.match(bad.stdout, /\nfail strategy_formats — в стратегии нет таблицы «Форматы»/);
  await writeFile(path.join(ws, 'STRATEGY.md'), strategyText());
  const good = await runCli(['check', '--site', SITE], env);
  assert.equal(good.code, 0, good.stdout);
  assert.equal((await runCli(['frobnicate', '--site', SITE], env)).code, 2);
});

test('a plan line and a brief name their format; «нет» in a brief names none', () => {
  assert.equal(planLineFormat('- [ ] бросаю книгу · формат «Диагностика» · интерактивная · «бросаю книги» · линия A'), 'Диагностика');
  assert.equal(planLineFormat('- [ ] quit books · format “Self-test” · lane A'), 'Self-test');
  assert.equal(planLineFormat('- [ ] quit books · format "Self-test" · lane A'), 'Self-test');
  assert.equal(planLineFormat('- [ ] old line · guide · «a query» · линия A'), null);
  assert.equal(briefFormat('- **Кластер:** x · **Формат:** Диагностика · **Артефакт:** тест\n'), 'Диагностика');
  assert.equal(briefFormat('- **Format:** “Self-test”\n'), 'Self-test');
  assert.equal(briefFormat('- **Формат:** нет\n'), null);
  assert.equal(briefFormat('- **Формат:** <формат из стратегии>\n'), null);
  assert.equal(briefFormat('no field'), null);
  assert.equal(normFormat(' «Живая  Страница» '), 'живая страница');
});

const live = (url, format, daysAgo, extra = {}) => ({ url, page_id: url.split('/').pop(), source: 'machine', state: 'live', format, live: { at: new Date(NOW.getTime() - daysAgo * DAY).toISOString() }, ...extra });
const notIndexed = { inspection: { at: '2026-11-28T00:00:00Z', verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed' } };
const indexed = { inspection: { at: '2026-11-28T00:00:00Z', verdict: 'PASS', coverageState: 'Submitted and indexed' } };

test('the format gate holds a format whose first page is live 28 days and not indexed, and only that format', () => {
  const pages = [
    live('https://s.invalid/blog/a', 'Диагностика', 30, { receipts: notIndexed }),
    live('https://s.invalid/blog/b', 'Живое сравнение', 40, { receipts: indexed }),
  ];
  const gates = formatGates({ pages, now: NOW });
  assert.deepEqual(gates.map((g) => [g.format, g.status]), [['Диагностика', 'hold']]);
  assert.equal(gates[0].page, 'https://s.invalid/blog/a');
});

test('the format gate waits for 28 days, reads the first page only, and says «unchecked» without an inspection', () => {
  assert.deepEqual(formatGates({ pages: [live('https://s.invalid/a', 'Диагностика', 27, { receipts: notIndexed })], now: NOW }), []);
  assert.deepEqual(formatGates({
    pages: [live('https://s.invalid/a', 'Диагностика', 40, { state: 'indexed' }), live('https://s.invalid/b', 'диагностика', 10, { receipts: notIndexed })],
    now: NOW,
  }), []);
  // A later page indexed does not clear a first page Google left out.
  assert.deepEqual(formatGates({
    pages: [live('https://s.invalid/a', 'Диагностика', 40, { receipts: notIndexed }), live('https://s.invalid/b', 'диагностика', 10, { state: 'indexed' })],
    now: NOW,
  }).map((g) => [g.page, g.status]), [['https://s.invalid/a', 'hold']]);
  const unchecked = formatGates({ pages: [live('https://s.invalid/a', 'Диагностика', 40, { receipts: { gsc: 'not_connected' } })], now: NOW });
  assert.deepEqual(unchecked.map((g) => g.status), ['unchecked']);
  const errored = formatGates({ pages: [live('https://s.invalid/a', 'Диагностика', 40, { receipts: { inspection: { at: 'x', error: 'GSC_NETWORK' } } })], now: NOW });
  assert.deepEqual(errored.map((g) => g.status), ['unchecked']);
  assert.deepEqual(formatGates({ pages: [live('https://s.invalid/a', undefined, 40, { receipts: notIndexed })], now: NOW }), []);
});

// ─── Review round: blank cells, header markup, cluster format cells, artefacts, plan and brief fields, the gate ───

const fmtRow = (name, pain = 'боль', unique = 'механизм', artefact = 'нет', num = '1') => `| ${num} | ${name} | ${pain} | ${unique} | ${artefact} | да | нет данных | |`;
const clRow = (format, num = '1') => `| ${num} | кластер ${num} | ${format} | гайд | да | «x» | пробел | нет данных | |`;

test('TBD, todo, n/a, ?, …, [..], «нет данных» and «позже» are blank cells', () => {
  for (const v of ['TBD', 'todo', 'n/a', '?', '…', '...', '[боль]', 'нет данных', 'позже']) {
    const checks = checkStrategyText(strategyText({ formats: [fmtRow('Самотест', v)], clusters: [clRow('Самотест')] }), { locale: 'ru' });
    assert.deepEqual(failing(checks), ['strategy_formats'], v);
    assert.match(reason(checks, 'strategy_formats'), /«Самотест» не сказано, какую боль/, v);
  }
});

test('the artefact column: a blank cell fails, «нет» passes, and a formats table without the column fails', () => {
  const blankCell = checkStrategyText(strategyText({ formats: [fmtRow('Самотест', 'боль', 'механизм', '')], clusters: [clRow('Самотест')] }), { locale: 'ru' });
  assert.deepEqual(failing(blankCell), ['strategy_formats']);
  assert.match(reason(blankCell, 'strategy_formats'), /у формата «Самотест» не сказано, какой артефакт/);
  assert.deepEqual(failing(checkStrategyText(strategyText({ formats: [fmtRow('Самотест', 'боль', 'механизм', 'нет')], clusters: [clRow('Самотест')] }), { locale: 'ru' })), []);
  const noColumn = '## Форматы\n\n| # | Формат | Какую боль решает | Что уникального |\n| --- | --- | --- | --- |\n| 1 | Самотест | боль | механизм |\n\n## Кластеры\n\n| # | Кластер | Формат |\n| --- | --- | --- |\n| 1 | к | Самотест |\n';
  const checks = checkStrategyText(noColumn, { locale: 'ru' });
  assert.deepEqual(failing(checks), ['strategy_formats']);
  assert.match(reason(checks, 'strategy_formats'), /нет колонки «Артефакт»/);
});

test('header cells read without markup and by their start: «Формат страницы», **Формат**; «Больше всего» is no pain column', () => {
  for (const head of ['Формат страницы', '**Формат**']) {
    const text = strategyText().replace('| # | Формат | Какую боль решает |', `| # | ${head} | Какую боль решает |`);
    assert.deepEqual(failing(checkStrategyText(text, { locale: 'ru' })), [], head);
  }
  const clash = formatsOf('## Форматы\n\n| # | Формат | Что уникального | Больше всего ищут |\n|-|-|-|-|\n| 1 | A | M | да |\n');
  assert.equal(clash[0].pain, '');
});

test('a clusters table with no rows fails', () => {
  const checks = checkStrategyText(strategyText({ clusters: [] }), { locale: 'ru' });
  assert.deepEqual(failing(checks), ['strategy_clusters']);
  assert.match(reason(checks, 'strategy_clusters'), /в таблице кластеров нет ни одного кластера/);
});

test('a cluster format cell resolves through a link, a bracket note, and «1, 2» as two formats that must both exist', () => {
  const formats = [fmtRow('Самотест'), fmtRow('Калькулятор', 'боль', 'механизм', 'нет', '2')];
  for (const cell of ['1, 2', 'Самотест (тест)', '[Самотест](#1)', '«самотест»', '#2']) {
    assert.deepEqual(failing(checkStrategyText(strategyText({ formats, clusters: [clRow(cell)] }), { locale: 'ru' })), [], cell);
  }
  const checks = checkStrategyText(strategyText({ formats, clusters: [clRow('1, 3')] }), { locale: 'ru' });
  assert.deepEqual(failing(checks), ['strategy_clusters']);
  assert.match(reason(checks, 'strategy_clusters'), /называет формат «3», которого нет/);
});

test('resolveFormat finds the table\'s name by name or number, without quotes, a bracket note or a dash suffix', () => {
  const formats = formatsOf(strategyText());
  assert.equal(resolveFormat(formats, 'Живое сравнение читалок'), 'Живое сравнение читалок');
  assert.equal(resolveFormat(formats, '2'), 'Живое сравнение читалок');
  assert.equal(resolveFormat(formats, '2 (сравнение)'), 'Живое сравнение читалок');
  assert.equal(resolveFormat(formats, '#1'), 'Диагностика «почему бросаю книгу»');
  assert.equal(resolveFormat(formats, '«живое сравнение читалок» (вариант B)'), 'Живое сравнение читалок');
  assert.equal(resolveFormat(formats, 'Живое сравнение читалок — 12 читалок'), 'Живое сравнение читалок');
  assert.equal(resolveFormat(formats, 'Подборка'), null);
  assert.equal(resolveFormat(formats, null), null);
});

test('a plan line names its format in any quotes or after a colon, never inside the cluster title; a group heading names it too', () => {
  assert.equal(planLineFormat("- [ ] к · формат 'A' · guide"), 'A');
  assert.equal(planLineFormat('- [ ] к · Формат: A · guide'), 'A');
  assert.equal(planLineFormat('- [ ] к · Формат «A» · guide'), 'A');
  assert.equal(planLineFormat('- [ ] как выбрать формат «epub» или pdf · формат «Сравнение» · guide'), 'Сравнение');
  assert.equal(planLineFormat('- [ ] как выбрать формат «epub» или pdf · guide · «epub или pdf»'), null);
  assert.equal(planLineFormat('### Формат «Живое сравнение»'), 'Живое сравнение');
  assert.equal(planLineFormat('### Format "Self-test"'), 'Self-test');
});

test('a brief\'s format field sits in a header bullet near the top, with the colon inside or outside the bold', () => {
  assert.equal(briefFormat('- **Формат**: Самотест\n'), 'Самотест');
  assert.equal(briefFormat('# Бриф\n\n- **Кластер:** x · **Format:** Self-test · **Артефакт:** нет\n'), 'Self-test');
  assert.equal(briefFormat('# Бриф\n\n## Запросы\n\nMainly **Format:** PDF vs EPUB comparison'), null);
  assert.equal(briefFormat(`# Бриф\n${'\n'.repeat(12)}- **Формат:** Самотест\n`), null);
});

test('the gate reads an inspection taken too early as stale: «unchecked», said so; one taken late enough holds', () => {
  const at = (daysAgo) => new Date(NOW.getTime() - daysAgo * DAY).toISOString();
  const inspected = (daysAgo) => ({ inspection: { at: at(daysAgo), verdict: 'NEUTRAL', coverageState: 'Discovered - currently not indexed' } });
  // Live 40 days; with index_check_days 3 an inspection counts from day 25 of the page's life (15 days ago).
  const early = formatGates({ pages: [live('https://s.invalid/a', 'Диагностика', 40, { receipts: inspected(38) })], now: NOW, checkDays: 3 });
  assert.deepEqual(early.map((g) => [g.status, g.stale]), [['unchecked', true]]);
  const late = formatGates({ pages: [live('https://s.invalid/a', 'Диагностика', 40, { receipts: inspected(14) })], now: NOW, checkDays: 3 });
  assert.deepEqual(late.map((g) => [g.status, g.stale]), [['hold', false]]);
  const tighter = formatGates({ pages: [live('https://s.invalid/a', 'Диагностика', 40, { receipts: inspected(14) })], now: NOW, checkDays: 0 });
  assert.deepEqual(tighter.map((g) => g.status), ['unchecked']);
});

test('a cluster cell that is still the template\'s placeholder names no format, a comma inside it included', () => {
  const checks = checkStrategyText(strategyText({ clusters: [clRow('<a format from the table above, or its number>')] }), { locale: 'en' });
  assert.deepEqual(failing(checks), ['strategy_clusters']);
  assert.match(reason(checks, 'strategy_clusters'), /the cluster «кластер 1» names no format/);
});
