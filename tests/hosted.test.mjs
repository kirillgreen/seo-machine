// The content system on a hosted platform (detect --no-repo): no PR, no git. A page goes
// out as a paste pack the owner pastes into the platform; the owner's «ок» in a session
// moves it to ready_to_paste; publish --hosted verifies the live page the owner names and
// records it live. The weekly run makes write due as usual and counts packs toward the
// cap. Fakes only: every host is .invalid, no request leaves the process.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runPaste } from '../scripts/paste.mjs';
import { runPr } from '../scripts/pr.mjs';
import { runPublish } from '../scripts/publish.mjs';
import { runStart, parseLog, weeklyWrites, closesWrite } from '../scripts/run.mjs';
import { runValidatePage } from '../scripts/validate-page.mjs';
import { externalUrls } from '../scripts/lib/paste.mjs';

const SITE = 'tea.invalid';
const ORIGIN = `https://${SITE}`;
const NOW = new Date('2026-12-01T10:00:00Z');
const PAGE = 'kak-zavarivat-puer';
const URL_ = `${ORIGIN}/${PAGE}`;
const TITLE = 'Как заваривать шу пуэр в кружке: граммы и время';
const H1 = 'Как заваривать шу пуэр в кружке';
const DESCRIPTION = 'Сколько шу пуэра класть в кружку на 200 и 300 мл, какая вода и сколько настаивать, и что делать, если горчит.';

const DRAFT = `---
title: "${TITLE}"
description: "${DESCRIPTION}"
slug: ${PAGE}
---

# ${H1}

Положите 3–4 г листа на 200 мл и залейте кипятком. Остальное ниже: вода, время и таблица.

![Шу пуэр в белой кружке](https://${SITE}/img/puer.jpg)

## Таблица для кружки

| Кружка | Чай, г |
|---|---|
| 200 мл | 3–4 |

Выбрать чай можно [в нашем каталоге](https://${SITE}/tea?ref=seo-${PAGE}).
`;

const ARTEFACT = '<div id="quiz"><style>#quiz{font:inherit}</style><p>Сколько у вас воды?</p><script>document.getElementById("quiz").dataset.ready = "1";</script></div>\n';

async function hostedWs(t, { config = {}, draft = DRAFT, artefact = null, pages = [], log = null, plan = null } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-hosted-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(path.join(ws, 'drafts'), { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ origin: ORIGIN, ui_locale: 'ru', mode: 'system', gsc: 'later', next_step_links: [`https://${SITE}/tea?ref=seo-<page-id>`], ...config }, null, 2));
  await writeFile(path.join(ws, 'inventory.json'), JSON.stringify({ origin: ORIGIN, defaultLocale: 'ru', surfaces: [], no_repo: true }));
  await writeFile(path.join(ws, 'surface.md'), '---\nstatus: none\ntitle_suffix: " — Церемония"\n---\n\n# Hosted platform, no repo\n');
  await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  if (draft !== null) await writeFile(path.join(ws, 'drafts', `${PAGE}.md`), draft);
  if (artefact !== null) await writeFile(path.join(ws, 'drafts', `${PAGE}.artefact.html`), artefact);
  if (log !== null) await writeFile(path.join(ws, 'log.md'), `# Log\n\n${log}`);
  if (plan !== null) await writeFile(path.join(ws, 'plan.md'), plan);
  return { home, ws };
}

const pagesOf = async (ws) => JSON.parse(await readFile(path.join(ws, 'pages.json'), 'utf8')).pages;
const logOf = async (ws) => readFile(path.join(ws, 'log.md'), 'utf8').catch(() => '');

// ─── Validate without a repo ───

test('validate-page with no repo by design checks the draft in the workspace and says the surface checks are skipped', async (t) => {
  const { home, ws } = await hostedWs(t);
  const r = await runValidatePage({ site: SITE, home, env: {}, file: `drafts/${PAGE}.md` });
  assert.equal(r.fails, 0, JSON.stringify(r.checks.filter((c) => c.status === 'fail')));
  assert.equal(r.url, URL_);
  assert.equal(r.pageId, PAGE);
  const skipped = r.checks.find((c) => c.check === 'hosted');
  assert.equal(skipped?.status, 'skip');
  assert.match(skipped.reason, /no repo: the surface and build checks do not apply; the page goes out as a paste pack/);
  for (const name of ['title_length', 'tk_markers', 'cta_ref', 'next_step_link', 'outbound_links', 'raw_html']) {
    assert.ok(r.checks.some((c) => c.check === name), `${name} runs without a repo`);
  }
  assert.equal(r.checks.find((c) => c.check === 'title_length').status, 'ok', `${TITLE} — Церемония`);

  // The checks still bite: a leftover [TK] fails.
  await writeFile(path.join(ws, 'drafts', `${PAGE}.md`), DRAFT.replace('Положите', 'Положите [TK: сколько]'));
  assert.equal((await runValidatePage({ site: SITE, home, env: {}, file: `drafts/${PAGE}.md` })).checks.find((c) => c.check === 'tk_markers').status, 'fail');

  // A workspace that only lacks the repo setting (not hosted) still stops as before.
  const other = await hostedWs(t);
  await writeFile(path.join(other.ws, 'inventory.json'), JSON.stringify({ origin: ORIGIN, defaultLocale: 'ru', surfaces: [] }));
  await assert.rejects(runValidatePage({ site: SITE, home: other.home, env: {}, file: `drafts/${PAGE}.md` }), { code: 'VALIDATE_NO_REPO' });
});

test('the artefact block for a hosted page: inline script and style pass; anything that loads or sends from outside fails, however it is written', async (t) => {
  assert.deepEqual(externalUrls(ARTEFACT), []);
  assert.deepEqual(externalUrls('<script src="https://cdn.invalid/x.js"></script><link rel="stylesheet" href="//fonts.invalid/a.css"><iframe src="http://embed.invalid/v"></iframe>'),
    ['script https://cdn.invalid/x.js', 'link //fonts.invalid/a.css', 'iframe http://embed.invalid/v']);
  assert.deepEqual(externalUrls("<SCRIPT type=module src='https://cdn.invalid/m.js'></SCRIPT>"), ['script https://cdn.invalid/m.js']);
  assert.deepEqual(externalUrls('<a href="https://tea.invalid/tea">чай</a><a href="#step-2">дальше</a><img src="img/a.png" alt="a > b"><style>.g{fill:url(#grad)}</style>'), [],
    'a plain link, an anchor, a relative image and a same-page url() stay');
  // Each way a block can still load or send something from outside.
  for (const [html, found] of [
    ['<script src="&#x68;ttps://cdn.invalid/e.js"></script>', 'script https://cdn.invalid/e.js'],
    ['<script src="&#104;ttps&colon;//cdn.invalid/n.js"></script>', 'script https://cdn.invalid/n.js'],
    ['<iframe srcdoc="&lt;script src=x&gt;&lt;/script&gt;"></iframe>', 'iframe srcdoc'],
    ['<script src="data:text/javascript,alert(1)"></script>', 'script data:text/javascript,alert(1)'],
    ['<iframe src="javascript:alert(1)"></iframe>', 'iframe javascript:alert(1)'],
    ['<img alt="a > b" src="https://img.invalid/p.png">', 'img https://img.invalid/p.png'],
    ['<script src=https://cdn.invalid/u.js></script>', 'script https://cdn.invalid/u.js'],
    ['<script src=\\"https://cdn.invalid/b.js\\"></script>', 'script https://cdn.invalid/b.js'],
    ['<script src="https:\\/\\/cdn.invalid\\/s.js"></script>', 'script https://cdn.invalid/s.js'],
    ['<object data="//cdn.invalid/o.swf"></object>', 'object //cdn.invalid/o.swf'],
    ['<embed src="https://cdn.invalid/e.swf">', 'embed https://cdn.invalid/e.swf'],
    ['<form action="https://collect.invalid/f"></form>', 'form https://collect.invalid/f'],
    ['<base href="https://cdn.invalid/">', 'base https://cdn.invalid/'],
    ['<video><source src="https://cdn.invalid/v.mp4"></video>', 'source https://cdn.invalid/v.mp4'],
    ['<img srcset="a.png 1x, https://img.invalid/b.png 2x">', 'img https://img.invalid/b.png'],
    ['<meta http-equiv="refresh" content="0; url=https://elsewhere.invalid/">', 'meta refresh https://elsewhere.invalid/'],
    ['<style>@import url("https://fonts.invalid/a.css");</style>', 'style @import'],
    ['<style>.a{background:url( "//img.invalid/i.png")}</style>', 'style url( "//'],
    ['<div style="background:url(https://img.invalid/i.png)">x</div>', 'div style background:url(https://img.invalid/i.png)'],
    ['<script>fetch("https://api.invalid/x")</script>', 'script fetch('],
    ['<script>var r = new XMLHttpRequest();</script>', 'script XMLHttpRequest'],
    ['<script>import("https://cdn.invalid/m.js")</script>', 'script import('],
  ]) assert.ok(externalUrls(html).includes(found), `${html} → ${JSON.stringify(externalUrls(html))}`);

  const ok = await hostedWs(t, { artefact: ARTEFACT });
  const pass = await runValidatePage({ site: SITE, home: ok.home, env: {}, file: `drafts/${PAGE}.md` });
  assert.equal(pass.checks.find((c) => c.check === 'artefact_block')?.status, 'ok');
  const bad = await hostedWs(t, { artefact: '<div><script src="https://cdn.invalid/quiz.js"></script></div>' });
  const fail = await runValidatePage({ site: SITE, home: bad.home, env: {}, file: `drafts/${PAGE}.md` });
  const check = fail.checks.find((c) => c.check === 'artefact_block');
  assert.equal(check?.status, 'fail');
  assert.match(check.reason, /drafts\/kak-zavarivat-puer\.artefact\.html loads script https:\/\/cdn\.invalid\/quiz\.js from outside; the block must be self-contained/);
});

// ─── The paste pack ───

test('paste writes the pack with every piece, records the row as pack and logs a write line that closes the stage and counts once', async (t) => {
  const { home, ws } = await hostedWs(t, { artefact: ARTEFACT });
  const out = await runPaste({ site: SITE, home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  assert.equal(out.pack, `reports/2026-12-01-page-${PAGE}.md`);
  assert.match(out.head, /^[0-9a-f]{12}$/);
  const pack = await readFile(path.join(ws, out.pack), 'utf8');

  // The three-line head, the address, the texts with their counts.
  assert.match(pack, /^# tea\.invalid · страница для вставки · 1 декабря\n\n\*\*Что произошло:\*\* /);
  assert.match(pack, /\n\*\*Что предлагаю:\*\* /);
  assert.match(pack, /\n\*\*Что нужно от тебя:\*\* прочитать пакет и сказать «ок»/);
  assert.ok(pack.includes(`\`${PAGE}\``), 'the slug');
  assert.ok(pack.includes(URL_), 'the full address');
  assert.ok(pack.includes(`${TITLE} (${[...`${TITLE} — Церемония`].length} знаков вместе с « — Церемония»)`), 'title with its count and the suffix');
  assert.ok(pack.includes(`${DESCRIPTION} (${[...DESCRIPTION].length} знаков)`), 'description with its count');
  assert.ok(pack.includes(`Заголовок страницы (H1): ${H1}`));
  assert.ok(pack.includes(out.head), 'the version the owner says ok to');

  // The body as HTML (no h1: the platform's title or heading carries it) and as plain text.
  const html = /```html\n([\s\S]*?)\n```/.exec(pack)?.[1];
  assert.ok(html, 'an html block');
  assert.match(html, /<h2>Таблица для кружки<\/h2>/);
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /<h1/);
  assert.ok(pack.includes('## Таблица для кружки\n'), 'the plain text keeps its headings');

  // Where each piece goes, from basic.md's hosted platforms; the artefact block; images with alt.
  for (const platform of ['Shopify', 'Tilda', 'Webflow', 'Framer', 'Wix']) assert.ok(pack.includes(`**${platform}**`), platform);
  assert.match(pack, /Search engine listing/);
  assert.match(pack, /T123/);
  assert.ok(pack.includes(ARTEFACT.trim()), 'the artefact block, as it is');
  assert.ok(pack.includes('`https://tea.invalid/img/puer.jpg`, alt: «Шу пуэр в белой кружке»'));
  assert.doesNotMatch(pack, /\{\{|\}\}/, 'every placeholder filled');

  const [row] = await pagesOf(ws);
  assert.deepEqual({ url: row.url, page_id: row.page_id, state: row.state, source: row.source, pack: row.pack, title: row.title, h1: row.h1 },
    { url: URL_, page_id: PAGE, state: 'pack', source: 'machine', pack: out.pack, title: TITLE, h1: H1 });
  assert.equal(row.pack_hash.slice(0, 12), out.head);

  const entries = parseLog(await logOf(ws));
  const line = entries.at(-1);
  assert.equal(line.stage, 'write');
  assert.equal(line.message, `${PAGE} · пакет для вставки ${out.pack} · ждёт «ок» владельца`);
  assert.equal(closesWrite(line.message), true, 'the pack line ends the write stage for the page');
  assert.equal(weeklyWrites(entries, new Date('2026-11-30T00:00:00Z')), 1);

  // A revised pack the same day replaces the file, counts no second page and asks for a new OK.
  await writeFile(path.join(ws, 'drafts', `${PAGE}.md`), DRAFT.replace('Остальное ниже', 'Всё остальное ниже'));
  const again = await runPaste({ site: SITE, home, env: {}, now: new Date('2026-12-01T12:00:00Z'), file: `drafts/${PAGE}.md` });
  assert.notEqual(again.head, out.head);
  assert.equal((await readdir(path.join(ws, 'reports'))).length, 1);
  assert.equal(weeklyWrites(parseLog(await logOf(ws)), new Date('2026-11-30T00:00:00Z')), 1);
});

test('paste takes the H1 from the first heading outside a code block, else from the title', async (t) => {
  const code = '```bash\n# заварить в кружке\necho ok\n```\n\n';
  const before = await hostedWs(t, { draft: DRAFT.replace(`# ${H1}\n`, `${code}# ${H1}\n`) });
  await runPaste({ site: SITE, home: before.home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  assert.equal((await pagesOf(before.ws))[0].h1, H1);
  const pack = await readFile(path.join(before.ws, 'reports', `2026-12-01-page-${PAGE}.md`), 'utf8');
  assert.ok(pack.includes('# заварить в кружке'), 'the code block keeps its comment');

  const noHeading = await hostedWs(t, { draft: DRAFT.replace(`# ${H1}\n`, code) });
  await runPaste({ site: SITE, home: noHeading.home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  assert.equal((await pagesOf(noHeading.ws))[0].h1, TITLE, 'a # line inside code is no H1');
});

test('paste refuses a workspace with a repo, a draft outside the workspace, a page already live and an artefact block that loads code from outside', async (t) => {
  const withRepo = await hostedWs(t, { config: { repo: '/nonexistent/repo' } });
  await assert.rejects(runPaste({ site: SITE, home: withRepo.home, env: {}, now: NOW, file: `drafts/${PAGE}.md` }), { code: 'PASTE_HAS_REPO' });
  const outside = await hostedWs(t);
  await assert.rejects(runPaste({ site: SITE, home: outside.home, env: {}, now: NOW, file: '../escape.md' }), { code: 'PASTE_NO_FILE' });
  const live = await hostedWs(t, { pages: [{ url: URL_, page_id: PAGE, source: 'machine', state: 'live' }] });
  await assert.rejects(runPaste({ site: SITE, home: live.home, env: {}, now: NOW, file: `drafts/${PAGE}.md` }), { code: 'PASTE_LIVE' });
  // The block the owner would paste loads code from outside: no pack, no row, no line.
  const outsideCode = await hostedWs(t, { artefact: '<div><script src="&#x68;ttps://cdn.invalid/quiz.js"></script></div>' });
  await assert.rejects(runPaste({ site: SITE, home: outsideCode.home, env: {}, now: NOW, file: `drafts/${PAGE}.md` }),
    (err) => err.code === 'PASTE_ARTEFACT_EXTERNAL' && err.message.includes('script https://cdn.invalid/quiz.js'));
  assert.deepEqual(await pagesOf(outsideCode.ws), []);
  assert.deepEqual(await readdir(path.join(outsideCode.ws, 'reports')).catch(() => []), []);
  assert.equal(await logOf(outsideCode.ws), '');
});

// ─── The owner's OK ───

test('approve on a pack moves it to ready_to_paste only at the version the owner read, and never from a scheduled run', async (t) => {
  const { home, ws } = await hostedWs(t);
  const { head } = await runPaste({ site: SITE, home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  const approve = (extra) => runPr({ action: 'approve', site: SITE, home, now: NOW, page: PAGE, said: 'ок, вставлю', ...extra });

  await assert.rejects(approve({ env: { SEO_MACHINE_UNATTENDED: '1' }, approveHead: head }), { code: 'PR_APPROVE_REFUSED' });
  await assert.rejects(approve({ env: {}, approveHead: 'abcdef1234' }), (err) => err.code === 'PR_APPROVE_REFUSED' && /the version the owner was shown/.test(err.message));
  assert.equal((await pagesOf(ws))[0].state, 'pack');

  const out = await approve({ env: {}, approveHead: head });
  assert.equal(out.head.slice(0, 12), head);
  const [row] = await pagesOf(ws);
  assert.equal(row.state, 'ready_to_paste');
  assert.deepEqual({ by: row.approved.by, said: row.approved.said, url: row.approved.url }, { by: 'session', said: 'ок, вставлю', url: row.pack });
});

test('approve refuses a pack changed by one byte since the owner read it, at the version they read', async (t) => {
  const { home, ws } = await hostedWs(t);
  const { head, pack } = await runPaste({ site: SITE, home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  const file = path.join(ws, pack);
  const text = await readFile(file, 'utf8');
  await writeFile(file, text.replace('Положите 3–4 г', 'Положите 3–5 г'));
  await assert.rejects(runPr({ action: 'approve', site: SITE, home, env: {}, now: NOW, page: PAGE, approveHead: head, said: 'ок' }),
    (err) => err.code === 'PR_APPROVE_REFUSED' && /the version the owner was shown/.test(err.message));
  assert.equal((await pagesOf(ws))[0].state, 'pack');
});

test('validate-page after paste on the same draft: the page\'s own pack row is no collision', async (t) => {
  const { home } = await hostedWs(t);
  await runPaste({ site: SITE, home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  const r = await runValidatePage({ site: SITE, home, env: {}, file: `drafts/${PAGE}.md` });
  assert.equal(r.fails, 0, JSON.stringify(r.checks.filter((c) => c.status === 'fail')));
});

// ─── publish --hosted ───

const resolve = async (hostname) => {
  if (hostname !== SITE) throw new Error(`no fixture address for ${hostname}`);
  return ['93.184.216.34'];
};

function transport(script, log = []) {
  return async (url) => {
    log.push(url);
    const entry = script[url];
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
    const chunks = [new TextEncoder().encode(entry.body ?? '')];
    let index = 0;
    return {
      status: entry.status,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? entry.content_type ?? 'text/html; charset=utf-8' : entry.headers?.[name.toLowerCase()] ?? null) },
      body: {
        cancel: async () => {},
        [Symbol.asyncIterator]() {
          return { next: () => Promise.resolve(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }), return: async () => ({ done: true }) };
        },
      },
    };
  };
}

const livePage = ({ h1 = H1, title = `${TITLE} — Церемония`, canonical = URL_, robots = null } = {}) => '<!doctype html><html lang="ru"><head>'
  + `<title>${title}</title>${canonical ? `<link rel="canonical" href="${canonical}">` : ''}${robots ? `<meta name="robots" content="${robots}">` : ''}`
  + `</head><body>${h1 ? `<h1>${h1}</h1>` : ''}<p>Положите 3–4 г листа на 200 мл и залейте кипятком.</p></body></html>`;

const noNetwork = {
  exec: async () => { throw new Error('a hosted publish runs no git and no gh'); },
  fetch: async (url) => { throw new Error(`no request leaves the test: ${url}`); },
  sleep: async () => {},
};

async function readyWs(t) {
  const c = await hostedWs(t);
  const { head } = await runPaste({ site: SITE, home: c.home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  await runPr({ action: 'approve', site: SITE, home: c.home, env: {}, now: NOW, page: PAGE, approveHead: head, said: 'ок' });
  return c;
}

test('publish --hosted: a page that answers 200 with its title, canonical and own H1 goes live and is logged; nothing is written to any platform', async (t) => {
  const { home, ws } = await readyWs(t);
  const log = [];
  const script = { [URL_]: { status: 200, body: livePage() }, [`${ORIGIN}/robots.txt`]: { status: 404, body: '' } };
  const out = await runPublish({ site: SITE, home, env: {}, now: NOW, hosted: PAGE, url: URL_, seams: { transport: transport(script, log), resolve }, ...noNetwork });
  assert.equal(out.status, 'ok');
  assert.equal(out.live, true);
  const [row] = await pagesOf(ws);
  assert.equal(row.state, 'live');
  assert.equal(row.live.at, NOW.toISOString());
  assert.equal(row.receipts.gsc, 'not_connected');
  assert.deepEqual([...new Set(log)].filter((u) => u === URL_), [URL_], 'the page was read, only read');
  const line = parseLog(await logOf(ws)).at(-1);
  assert.equal(line.stage, 'publish');
  assert.match(line.message, new RegExp(`^${PAGE} · на сайте ${URL_.replace(/[.]/g, '\\.')} · `));
  assert.equal(weeklyWrites(parseLog(await logOf(ws)), new Date('2026-11-30T00:00:00Z')), 1, 'the page counts once, by its pack');
});

test('publish --hosted: a 404 or a page without its own H1 stays ready_to_paste, and the output says in plain words what is wrong', async (t) => {
  for (const [entry, words] of [
    [{ status: 404, body: 'not found' }, /страница отвечает 404/],
    [{ status: 200, body: livePage({ h1: 'Чай' }) }, /на странице нет заголовка «Как заваривать шу пуэр в кружке»/],
    [{ status: 200, body: livePage({ canonical: `${ORIGIN}/other` }) }, /страница называет своим другой адрес: https:\/\/tea\.invalid\/other/],
    [{ status: 200, body: livePage({ robots: 'noindex' }) }, /страница закрыта от поиска \(noindex\)/],
    [{ status: 200, body: livePage({ title: 'Церемония' }) }, /в title страницы нет «Как заваривать шу пуэр в кружке: граммы и время»/],
  ]) {
    const { home, ws } = await readyWs(t);
    const out = await runPublish({ site: SITE, home, env: {}, now: NOW, hosted: PAGE, url: URL_, seams: { transport: transport({ [URL_]: entry }), resolve }, ...noNetwork });
    assert.equal(out.live, false);
    assert.match(out.lines.join('\n'), words);
    const [row] = await pagesOf(ws);
    assert.equal(row.state, 'ready_to_paste');
    assert.equal(row.pasted.url, URL_);
    assert.match(row.paste_check.problems.join('; '), words);
    assert.deepEqual(await readdir(path.join(ws, 'reports')).then((f) => f.filter((n) => n.includes('publish'))), [], 'no report each time a check fails');
  }
});

// The page as a reader and a crawler see it, not as a substring search over the source.
const page = (head, body) => `<!doctype html><html lang="ru"><head>${head}</head><body>${body}<p>Положите 3–4 г листа.</p></body></html>`;
const TITLE_TAG = `<title>${TITLE} — Церемония</title>`;
const CANONICAL = `<link rel="canonical" href="${URL_}">`;

test('publish --hosted reads the page as a reader does: head title and canonical, the H1 outside code, every engine\'s robots', async (t) => {
  const check = async (entry) => {
    const { home, ws } = await readyWs(t);
    const out = await runPublish({ site: SITE, home, env: {}, now: NOW, hosted: PAGE, url: URL_, seams: { transport: transport({ [URL_]: entry, [`${ORIGIN}/robots.txt`]: { status: 404, body: '' } }), resolve }, ...noNetwork });
    return { out, row: (await pagesOf(ws))[0] };
  };
  for (const [entry, words] of [
    [{ status: 200, body: page(TITLE_TAG + CANONICAL, `<!-- <h1>${H1}</h1> --><h1>Чай</h1>`) }, /нет заголовка/],
    [{ status: 200, body: page(TITLE_TAG + CANONICAL, `<template><h1>${H1}</h1></template><noscript><h1>${H1}</h1></noscript><script>document.write("<h1>${H1}</h1>")</script>`) }, /нет заголовка/],
    [{ status: 200, body: page(TITLE_TAG + CANONICAL, `<h1>${H1} и в чайнике</h1>`) }, /нет заголовка/],
    [{ status: 200, body: page('<title>Церемония</title>' + CANONICAL, `<svg><title>${TITLE}</title></svg><h1>${H1}</h1>`) }, /в title страницы нет/],
    [{ status: 200, body: page(`<title>Купить чай | ${TITLE}</title>` + CANONICAL, `<h1>${H1}</h1>`) }, /в title страницы нет/],
    [{ status: 200, body: page(TITLE_TAG + CANONICAL + '<meta name="googlebot" content="noindex">', `<h1>${H1}</h1>`) }, /закрыта от поиска/],
    [{ status: 200, body: page(TITLE_TAG + CANONICAL + '<meta name="bingbot" content="none">', `<h1>${H1}</h1>`) }, /закрыта от поиска/],
    [{ status: 200, body: page(TITLE_TAG + CANONICAL, `<h1>${H1}</h1>`), headers: { 'x-robots-tag': 'noindex' } }, /закрыта от поиска/],
    [{ status: 200, body: page(TITLE_TAG + CANONICAL, `<h1>${H1}</h1>`), headers: { 'x-robots-tag': 'googlebot: noindex, nofollow' } }, /закрыта от поиска/],
    [{ status: 200, body: page(TITLE_TAG + CANONICAL + `<link rel="canonical" href="${ORIGIN}/other">`, `<h1>${H1}</h1>`) }, /на странице 2 canonical, нужен один/],
    [{ status: 200, body: page(TITLE_TAG + `<link rel="canonical" href="/${PAGE}-old">`, `<h1>${H1}</h1>`) }, /другой адрес: https:\/\/tea\.invalid\/kak-zavarivat-puer-old/],
  ]) {
    const { out, row } = await check(entry);
    assert.equal(out.live, false, entry.body);
    assert.equal(row.state, 'ready_to_paste');
    assert.match(row.paste_check.problems.join('; '), words, entry.body);
  }
  for (const entry of [
    // A relative canonical with one trailing slash more, the H1 in another case, spacing and quotes.
    { status: 200, body: page(TITLE_TAG + `<link rel="canonical" href="/${PAGE}/">`, '<h1>как  заваривать&nbsp;шу пуэр в кружке</h1>') },
    // Another bot's directive and a title the theme suffixes.
    { status: 200, body: page(`<title>${TITLE} | Церемония — чайная лавка</title>` + CANONICAL, `<h1>${H1}</h1>`), headers: { 'x-robots-tag': 'yandex: noindex' } },
  ]) {
    const { out, row } = await check(entry);
    assert.equal(out.live, true, `${entry.body}\n${out.lines.join('\n')}`);
    assert.equal(row.state, 'live');
  }
});

test('publish --hosted: a page with no canonical goes live with one plain note; a query or fragment in the address is dropped', async (t) => {
  const { home, ws } = await readyWs(t);
  const log = [];
  const script = { [URL_]: { status: 200, body: page(TITLE_TAG, `<h1>${H1}</h1>`) }, [`${ORIGIN}/robots.txt`]: { status: 404, body: '' } };
  const out = await runPublish({ site: SITE, home, env: {}, now: NOW, hosted: PAGE, url: `${URL_}?utm_source=shop#top`, seams: { transport: transport(script, log), resolve }, ...noNetwork });
  assert.equal(out.live, true);
  const [row] = await pagesOf(ws);
  assert.equal(row.url, URL_);
  assert.equal(row.pasted.url, URL_);
  assert.ok(!log.some((u) => u.includes('utm_source')), log.join('\n'));
  const note = `canonical на странице нет: поиск выберет адрес сам; если платформа позволяет, поставь canonical ${URL_}`;
  assert.deepEqual(row.live.notes, [note]);
  assert.ok((await readFile(out.reportPath, 'utf8')).includes(note), 'the report names it');
  assert.ok(parseLog(await logOf(ws)).at(-1).message.includes(note));
});

test('publish --hosted writes back only the rows it changed: a row another session wrote meanwhile stays', async (t) => {
  const { home, ws } = await readyWs(t);
  const other = { url: `${ORIGIN}/ulun`, page_id: 'ulun', source: 'machine', state: 'pack', pack: 'reports/2026-12-01-page-ulun.md' };
  const base = transport({ [URL_]: { status: 200, body: livePage() }, [`${ORIGIN}/robots.txt`]: { status: 404, body: '' } });
  const meanwhile = async (url) => {
    // While the page is read, another session adds its pack row.
    if (url === URL_) {
      const doc = JSON.parse(await readFile(path.join(ws, 'pages.json'), 'utf8'));
      await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages: [...doc.pages, other] }, null, 2));
    }
    return base(url);
  };
  const out = await runPublish({ site: SITE, home, env: {}, now: NOW, hosted: PAGE, url: URL_, seams: { transport: meanwhile, resolve }, ...noNetwork });
  assert.equal(out.live, true);
  const rows = await pagesOf(ws);
  assert.deepEqual(rows.map((r) => [r.page_id, r.state]), [[PAGE, 'live'], ['ulun', 'pack']]);
});

test('publish --hosted with gsc "later" tries no credential and calls no Search Console', async (t) => {
  const { home, ws } = await readyWs(t);
  const calls = [];
  const script = { [URL_]: { status: 200, body: livePage() }, [`${ORIGIN}/robots.txt`]: { status: 404, body: '' } };
  const out = await runPublish({
    site: SITE, home, env: {}, now: NOW, hosted: PAGE, url: URL_, seams: { transport: transport(script), resolve }, sleep: async () => {},
    // Credentials that would work: a token from gcloud and any API answer.
    exec: async (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return { stdout: 'ya29.fake-token\n', stderr: '' };
    },
    fetch: async (url) => {
      calls.push(`fetch ${url}`);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(out.live, true);
  assert.deepEqual(calls, []);
  assert.equal((await pagesOf(ws))[0].receipts.gsc, 'not_connected');
});

test('publish --hosted refuses a page the owner has not said ok to, and a URL off the site', async (t) => {
  const { home } = await hostedWs(t);
  await runPaste({ site: SITE, home, env: {}, now: NOW, file: `drafts/${PAGE}.md` });
  await assert.rejects(runPublish({ site: SITE, home, env: {}, now: NOW, hosted: PAGE, url: URL_, ...noNetwork }), (err) => err.code === 'PUBLISH_NOT_READY' && /«ок»/.test(err.message));
  const ready = await readyWs(t);
  await assert.rejects(runPublish({ site: SITE, home: ready.home, env: {}, now: NOW, hosted: PAGE, url: 'https://elsewhere.invalid/x', ...noNetwork }), { code: 'PUBLISH_BAD_ARGS' });
});

// ─── The weekly run ───

const PLAN = '# План\n\n## Бриф\n\n- [ ] пуэр в кружке · гайд · «как заваривать пуэр» · линия B · kak-zavarivat-puer · причина: кластер 1\n- [ ] улун · гайд · «улун» · линия B · ulun · причина: кластер 2\n';

test('run on a no-repo system workspace: write is due and ends in a paste pack; packs count toward the cap; a pack waiting to be pasted is named once per run', async (t) => {
  const fresh = await hostedWs(t, { plan: PLAN, log: '- 2026-11-30 09:00 UTC · audit · ok\n- 2026-11-30 09:00 UTC · research quick · ok\n- 2026-11-30 09:00 UTC · track · ok\n' });
  const start = await runStart({ site: SITE, home: fresh.home, env: {}, now: NOW, random: () => 'run1' });
  const write = start.due.find((d) => d.stage === 'write');
  assert.equal(write.status, 'due');
  assert.match(write.reason, /пакет для вставки/);

  const packed = await hostedWs(t, {
    plan: PLAN,
    log: `- 2026-11-30 09:00 UTC · audit · ok\n- 2026-11-30 09:00 UTC · research quick · ok\n- 2026-11-30 09:00 UTC · track · ok\n- 2026-11-30 11:00 UTC · write · ${PAGE} · пакет для вставки reports/2026-11-30-page-${PAGE}.md · ждёт «ок» владельца\n`,
    pages: [{ url: URL_, page_id: PAGE, source: 'machine', state: 'ready_to_paste', pack: `reports/2026-11-30-page-${PAGE}.md` }],
  });
  const second = await runStart({ site: SITE, home: packed.home, env: {}, now: NOW, random: () => 'run2' });
  const held = second.due.find((d) => d.stage === 'write');
  assert.equal(held.status, 'hold');
  assert.match(held.reason, /лимит недели 1 из 1/);
  const note = second.lines.filter((l) => l.startsWith('note paste — '));
  assert.equal(note.length, 1);
  assert.match(note[0], new RegExp(`${PAGE}: пакет reports/2026-11-30-page-${PAGE}\\.md ждёт вставки на сайт: создай страницу ${URL_.replace(/[.]/g, '\\.')}, вставь в неё куски из пакета и пришли адрес`));
});

test('run holds write while the packs waiting for the owner fill the open room, below the weekly cap; a pack waiting for the «ок» is named once', async (t) => {
  const rows = [
    { url: URL_, page_id: PAGE, source: 'machine', state: 'pack', pack: `reports/2026-11-24-page-${PAGE}.md` },
    { url: `${ORIGIN}/ulun`, page_id: 'ulun', source: 'machine', state: 'ready_to_paste', pack: 'reports/2026-11-24-page-ulun.md' },
  ];
  const PLAN3 = `${PLAN}- [ ] габа · гайд · «габа» · линия B · gaba · причина: кластер 3\n`;
  const c = await hostedWs(t, { config: { caps: { pages_per_week: 3, open_prs: 2 } }, pages: rows, plan: PLAN3,
    log: '- 2026-11-30 09:00 UTC · audit · ok\n- 2026-11-30 09:00 UTC · research quick · ok\n- 2026-11-30 09:00 UTC · track · ok\n' });
  const start = await runStart({ site: SITE, home: c.home, env: {}, now: NOW, random: () => 'run5' });
  const write = start.due.find((d) => d.stage === 'write');
  assert.equal(write.status, 'hold');
  assert.equal(write.reason, 'держу — 2 пакета для вставки ждут «ок» или вставки на сайт');
  assert.deepEqual(start.lines.filter((l) => l.startsWith('note paste — ') && l.includes('твоего')), [`note paste — ${PAGE}: пакет reports/2026-11-24-page-${PAGE}.md ждёт твоего «ок»`]);
});

test('run: a ready_to_paste page whose address the owner gave makes publish due; one that failed its check is named with what is wrong', async (t) => {
  const row = { url: URL_, page_id: PAGE, source: 'machine', state: 'ready_to_paste', pack: `reports/2026-11-30-page-${PAGE}.md`,
    pasted: { url: URL_, at: '2026-11-30T12:00:00.000Z' }, paste_check: { at: '2026-11-30T12:00:00.000Z', problems: ['страница отвечает 404'] } };
  const c = await hostedWs(t, { pages: [row], log: '- 2026-11-30 09:00 UTC · audit · ok\n- 2026-11-30 09:00 UTC · track · ok\n' });
  const start = await runStart({ site: SITE, home: c.home, env: {}, now: NOW, random: () => 'run3' });
  const publish = start.due.find((d) => d.stage === 'publish');
  assert.equal(publish.status, 'due');
  assert.match(publish.reason, /paste 1/);
  assert.ok(start.lines.includes(`note paste — ${PAGE}: страница ${URL_} пока не прошла проверку: страница отвечает 404`), start.lines.join('\n'));

  // Pasted and named, not checked yet: this run's publish checks it, so the owner is not asked to paste it again.
  const { paste_check: _, ...unchecked } = row;
  const d = await hostedWs(t, { pages: [unchecked], log: '- 2026-11-30 09:00 UTC · audit · ok\n- 2026-11-30 09:00 UTC · track · ok\n' });
  const again = await runStart({ site: SITE, home: d.home, env: {}, now: NOW, random: () => 'run4' });
  assert.match(again.due.find((x) => x.stage === 'publish').reason, /paste 1/);
  assert.deepEqual(again.lines.filter((l) => l.startsWith('note paste')), [], again.lines.join('\n'));
});
