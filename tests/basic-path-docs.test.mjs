// The docs for the basic path on a hosted store with no repo (the shop.example.com first session,
// 2026-11-29): the no-repo form of detect, the hosted-platform checklist, Search Console
// on a hosted site, the fork's names and its third form, the step-4 waiting line run
// reads, the first screen in plain words, interview provenance and polite fetching.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseLog } from '../scripts/run.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(REPO, rel), 'utf8');
const between = (text, from, to) => {
  const start = text.indexOf(from);
  assert.ok(start >= 0, `no «${from}»`);
  const end = to ? text.indexOf(to, start + from.length) : text.length;
  return text.slice(start, end < 0 ? text.length : end);
};

test('first-session.md Stop 1 gives the no-repo form of detect and the codes it refuses with', async () => {
  const stop1 = between(await read('references/first-session.md'), '## Stop 1', '## Fork');
  assert.match(stop1, /`node <skill-dir>\/scripts\/detect\.mjs --site <url> --no-repo`/);
  for (const code of ['DETECT_SKILL_DIR', 'DETECT_NEEDS_REPO', 'DETECT_RATE_LIMITED']) assert.ok(stop1.includes(`\`${code}\``), code);
  assert.match(stop1, /«Hosted platform, no repo»/);
});

test('Stop 1\'s screen says what was found in plain words, asks nothing about IndexNow, and the scaffold yes waits for Stop 3', async () => {
  const text = await read('references/first-session.md');
  const stop1 = between(text, '## Stop 1', '## Fork');
  assert.ok(stop1.includes('Вот что я нашёл на сайте и в репозитории:'), 'the example screen');
  assert.ok(stop1.includes('Так? Если что-то не так, поправь.'));
  assert.equal(/ask when it runs|after every deploy, or by hand/.test(stop1), false, 'the IndexNow question is gone');
  const screen = between(stop1, '2. Show the user', '3. Run `audit`');
  assert.equal(/"scaffold": "(nextjs-app|static-html)"|wait for the user's yes/.test(screen), false, 'no scaffold yes on the first screen');
  assert.match(stop1, /Ask nothing about a blog scaffold here/);
  assert.match(stop1, /Skip where new articles would live and how the site is built/, 'the no-repo screen skips what has no answer');
  const stop3 = between(text, '## Stop 3', '## Before the user leaves');
  assert.match(stop3.split('\n').find((l) => l.startsWith('1. ')) ?? '', /start with the scaffold.*"scaffold": "nextjs-app"/);
  assert.match(text, /`scaffold`: only after the user's yes to a blog scaffold at the start of Stop 3/);
  assert.match(text, /Leave `product_pings` out/);
});

test('the fork names the two paths «контент-система» and «базовая оптимизация», and its third form is recorded as fork_note system_later', async () => {
  const basic = await read('references/basic.md');
  const first = await read('references/first-session.md');
  for (const [file, text] of [['basic.md', basic], ['first-session.md', first]]) {
    assert.ok(text.includes('«контент-система»') && text.includes('«базовая оптимизация»'), file);
    assert.ok(text.includes('«контент-система после базовой оптимизации»'), file);
    assert.ok(text.includes('"fork_note": "system_later"'), file);
    assert.equal(/контентн(ая|ую) систем/.test(text), false, `${file}: one name for the system`);
  }
  for (const q of ['«Берём базовую оптимизацию?»', '«Берём контент-систему?»']) assert.ok(basic.includes(q), q);
  assert.equal(/«Берём (базовую|систему)\?»/.test(basic), false, 'the old short questions');
  assert.match(first, /`- 2026-11-29 03:12 UTC · first-session · развилка — базовая оптимизация, /);
});

test('basic.md: a section for hosted platforms names Shopify\'s fields, the theme-edit list, the checklist template and the pacing rule', async () => {
  const basic = await read('references/basic.md');
  const hosted = between(basic, '### Sites on a hosted platform', '### 3.');
  for (const platform of ['Shopify', 'Framer', 'Webflow', 'Tilda', 'Wix']) assert.ok(hosted.includes(platform), platform);
  assert.match(hosted, /«Search engine listing».*products, collections, pages and blog posts|products, collections, pages and blog posts: «Search engine listing»/);
  assert.match(hosted, /Online Store › Preferences/);
  for (const item of ['`sameAs`', '`robots.txt.liquid`', '`sitemap.xml`', 'IndexNow key file', '`<h1>`']) assert.ok(hosted.includes(item), item);
  assert.match(hosted, /«needs a theme edit or the platform»/);
  assert.match(hosted, /`templates\/checklist-basic\.<ui_locale>\.md`/);
  assert.match(hosted, /« – Brand»/);
  assert.match(hosted, /pace their requests/);
  assert.match(hosted, /«сайт временно ограничил запросы»/);
  assert.equal(/слит|слито|слива/.test(basic), false, 'the merge verb is «смержить»');
});

test('basic.md §2 shows the step-4 waiting line in the form log.mjs writes and run reads', async () => {
  const basic = await read('references/basic.md');
  const example = '- 2026-11-29 21:40 UTC · basic · шаг 4 ждёт — чеклист у владельца';
  assert.ok(basic.includes(`\`${example}\``));
  assert.deepEqual(parseLog(example).map((e) => [e.stage, e.message]), [['basic', 'шаг 4 ждёт — чеклист у владельца']]);
  assert.ok(basic.includes('`hold basic — шаг 4 ждёт с 2026-11-29: чеклист у владельца`'));
  assert.ok(basic.includes('`due basic — шаг 4 ждёт с 2026-11-29: чеклист у владельца — больше 14 дней, спроси владельца, что с этим`'));
  assert.ok(basic.includes('`step 4 waiting — …`'));
});

test('the checklist templates have the three-line head, how to paste, the order, the page table, the theme-edit list and the check', async () => {
  const heads = {
    ru: ['**Что произошло:**', '**Что предлагаю:**', '**Что нужно от тебя:**'],
    en: ['**What happened:**', '**What I propose:**', '**What I need from you:**'],
  };
  const sections = {
    ru: ['## Как вставлять', '## Порядок', '## Тексты по страницам', '## Нужна правка темы или платформы', '## Как проверить после вставки'],
    en: ['## How to paste', '## Order', '## Texts by page', '## Needs a theme edit or the platform', '## How to check after pasting'],
  };
  const table = { ru: '| Страница | Где | Сейчас | Новый title | Новое description |', en: '| Page | Where | Now | New title | New description |' };
  for (const locale of ['ru', 'en']) {
    const lines = (await read(`templates/checklist-basic.${locale}.md`)).split('\n');
    heads[locale].forEach((head, i) => assert.ok(lines[2 + i].startsWith(head), `${locale}: ${lines[2 + i]}`));
    let at = -1;
    for (const s of sections[locale]) {
      const i = lines.indexOf(s);
      assert.ok(i > at, `${locale}: ${s} in order`);
      at = i;
    }
    assert.ok(lines.includes(table[locale]), `${locale} table`);
    assert.ok(lines.some((l) => l.includes('« – <')), `${locale}: the theme suffix`);
  }
});

test('the checklist\'s theme-edit list speaks the owner\'s words: no JSON-LD, IndexNow or h1; file names stay', async () => {
  const words = {
    ru: ['данные о магазине для поиска (логотип, ссылки на соцсети)', 'файл-ключ для быстрой отправки страниц в поиск', 'главный заголовок страницы'],
    en: ['the shop details search engines read (the logo, the social profile links)', 'the key file for sending pages to search engines quickly', 'the main heading of the page'],
  };
  const heading = { ru: '## Нужна правка темы или платформы', en: '## Needs a theme edit or the platform' };
  for (const locale of ['ru', 'en']) {
    const list = between(await read(`templates/checklist-basic.${locale}.md`), heading[locale], '## ');
    assert.equal(/JSON-LD|IndexNow|\bh1\b/.test(list), false, `${locale}: ${list}`);
    for (const w of words[locale]) assert.ok(list.includes(w), `${locale}: ${w}`);
    assert.ok(list.includes('robots.txt.liquid') && list.includes('sitemap.xml'), `${locale}: the file names stay`);
  }
});

test('the basic PR body names the rest of the changes in the owner\'s words: no JSON-LD or IndexNow', async () => {
  const rest = { ru: '**Остальное:**', en: '**The rest:**' };
  const words = {
    ru: ['данные о сайте для поиска (логотип, ссылки на соцсети)', 'файл-ключ для быстрой отправки страниц в поиск'],
    en: ['the site details search engines read (the logo, the social profile links)', 'the key file for sending pages to search engines quickly'],
  };
  for (const locale of ['ru', 'en']) {
    const line = (await read(`templates/pr-body-basic.${locale}.md`)).split('\n').find((l) => l.startsWith(rest[locale]));
    assert.ok(line, `${locale}: ${rest[locale]}`);
    assert.equal(/JSON-LD|IndexNow/.test(line), false, `${locale}: ${line}`);
    for (const w of words[locale]) assert.ok(line.includes(w), `${locale}: ${w}`);
    assert.ok(line.includes('sitemap.xml') && line.includes('robots.txt'), `${locale}: the file names stay`);
  }
});

test('run.md §2: a basic step 4 waiting over 14 days is asked under «Что нужно от тебя», logs nothing, and is no work done; audit exit 4 is named', async () => {
  const section = between(await read('references/run.md'), '## 2. The due stages', '## 3. Finish');
  const row = section.split('\n').find((l) => l.startsWith('| `basic` |'));
  assert.ok(row, 'run.md §2 has a basic row');
  assert.match(row, /`due basic — шаг 4 ждёт с <date>: /);
  assert.match(row, /14 days/);
  assert.match(row, /«Что нужно от тебя»/);
  assert.match(row, /no `шаг 4 ждёт — …` line/);
  assert.match(row, /not work done/);
  const audit = section.split('\n').find((l) => l.startsWith('| `audit` |'));
  assert.match(audit, /exits 4/);
  assert.match(between(await read('references/basic.md'), '### 4. After the merge or the paste', '### 5.'), /exits 4/);
});

test('connect.md verifies a site on a hosted platform by DNS or the platform, with no PR and no root file', async () => {
  const hosted = between(await read('references/connect.md'), '### A site on a hosted platform', '## ');
  assert.match(hosted, /TXT record/);
  assert.match(hosted, /domain property/);
  assert.match(hosted, /no setup PR and no file at the site root/);
});

test('the interview templates mark where a drafted answer came from, and what the owner still has to answer', async () => {
  const ru = await read('templates/interview.ru.md');
  const en = await read('templates/interview.en.md');
  assert.ok(ru.includes('`[источник: <файл>]`') && ru.includes('`[уточнить у владельца]`'));
  assert.ok(en.includes('`[source: <file>]`') && en.includes('`[ask the owner]`'));
  assert.match(ru, /только после его подтверждения/);
  assert.match(en, /only after they confirm it/);
});

test('first-session.md says one gl per page locale and what to do for a language sold in several countries', async () => {
  const text = await read('references/first-session.md');
  assert.match(text.split('\n').find((l) => l.trimStart().startsWith('- `page_locales`')) ?? '', /Each locale takes one `gl`/);
});

test('audit.md and publish.md say what a site that limits requests gets', async () => {
  for (const file of ['references/audit.md', 'references/publish.md']) {
    const text = await read(file);
    assert.ok(text.includes('«сайт временно ограничил запросы, повторю на следующем запуске»'), file);
  }
  assert.match(await read('references/audit.md'), /`retry-after`.*90 seconds/);
});
