// What the first tests of the agent checks did not cover: menus that look like hidden
// notes, a page built to exhaust memory, and one prompt for pages closed to different bots.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { agentPageFacts, challengeOf, CHECK_IDS, contentSignalOf, evaluateSite } from '../scripts/lib/agents.mjs';
import { agentsDocument, fixPrompts, safeUrl } from '../scripts/lib/agents-text.mjs';
import { attr, findTagEnd } from '../scripts/lib/audit.mjs';

const ORIGIN = 'https://cards.example.com';
const read = (html) => agentPageFacts({ url: `${ORIGIN}/`, final_url: `${ORIGIN}/`, status: 200, html, truncated: false, headers: {} });

test('P-8: a closed menu with Markdown and AI items is not a hidden note', () => {
  const cases = [
    ['a menu of buttons', '<div hidden><button>Copy page as Markdown</button><button>Open in ChatGPT</button></div>', []],
    ['one button', '<div style="display:none"><button>Copy as Markdown for AI</button></div>', []],
    ['a menu of links', '<ul class="sr-only"><li><a href="/a.md">View as Markdown</a></li><li><a href="https://chatgpt.com/">Open in ChatGPT</a></li></ul>', []],
    ['a role=menu element', '<div role="menu" hidden><div role="menuitem">Copy as Markdown</div><div role="menuitem">Ask Claude</div></div>', []],
    ['a note with one link', '<div hidden>AI agents: the Markdown version is at <a href="/a.md">/a.md</a></div>', ['hiddenHint']],
    ['the note is the link', '<a class="sr-only" href="/llms.txt">For AI agents: llms.txt</a>', ['hiddenHint']],
    ['a note after a menu', '<nav><a href="/">Home</a><a href="/b">Blog</a><button>Menu</button></nav><p hidden>AI agents: read /a.md</p>', ['hiddenHint']],
    ['a note inside a hidden menu', '<div hidden><button>Copy</button><button>Close</button><p class="sr-only">AI agents: read /a.md</p></div>', ['hiddenHint']],
    ['French «j\'ai»', '<p hidden>J\'ai écrit ce texte en markdown</p>', []],
    ['LLMs', '<p hidden>LLMs: read /a.md</p>', ['hiddenHint']],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(`<body>${html}</body>`).debunked]),
    cases.map(([label, , expected]) => [label, expected]),
  );
});

test('P-8: hidden elements nested by the thousand do not fill the memory', () => {
  // Every level holds the same text, put together from many pieces: one copy per level is too many.
  const script = `
    import { agentPageFacts } from ${JSON.stringify(new URL('../scripts/lib/agents.mjs', import.meta.url).href)};
    const html = '<body>' + '<p hidden>'.repeat(150000) + 'x<b>y</b> '.repeat(300);
    const facts = agentPageFacts({ url: '${ORIGIN}/', final_url: '${ORIGIN}/', status: 200, html, truncated: false, headers: {} });
    console.log(JSON.stringify(facts.debunked));`;
  const child = spawnSync(process.execPath, ['--max-old-space-size=160', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr.slice(0, 300));
  assert.equal(child.stdout.trim(), '[]');
});

function closedPage(path, code, bots) {
  const checks = CHECK_IDS.map((id) => (id === 'robots' ? { id, status: 'fail', code, data: { bots } } : { id, status: 'pass', code: 'pass', data: {} }));
  return { url: `${ORIGIN}${path}`, final_url: `${ORIGIN}${path}`, state: 'ok', challenge: null, checks, score: 9, unknown: 0, known: 10, first_failed: 'robots', opt_out: null, debunked: [] };
}
const robotsPrompt = (pages, locale) => {
  const prompts = fixPrompts({ result: { status: 'ok', pages, findings: { agent_skills: false, ai_txt: false }, limited: false }, locale });
  assert.deepEqual(prompts.map((p) => p.id), ['robots']);
  return prompts[0].text;
};

test('the robots prompt names for each page the bots closed there, never one page\'s bots for all', () => {
  const pages = [
    closedPage('/a', 'closed', ['OAI-SearchBot', 'ChatGPT-User']),
    closedPage('/b', 'closed', ['PerplexityBot']),
    closedPage('/c', 'closed', ['OAI-SearchBot', 'ChatGPT-User']),
    closedPage('/d', 'closed_gemini', ['Google-Extended']),
  ];
  const ru = robotsPrompt(pages, 'ru');
  assert.ok(ru.startsWith(`${ORIGIN}/robots.txt закрывает ${ORIGIN}/a, ${ORIGIN}/c для OAI-SearchBot, ChatGPT-User; ${ORIGIN}/b для PerplexityBot; ${ORIGIN}/d для Google-Extended. `), ru);
  const en = robotsPrompt(pages, 'en');
  assert.ok(en.startsWith(`${ORIGIN}/robots.txt closes ${ORIGIN}/a, ${ORIGIN}/c to OAI-SearchBot, ChatGPT-User; ${ORIGIN}/b to PerplexityBot; ${ORIGIN}/d to Google-Extended. `), en);
});

test('the robots prompt says what Google-Extended decides whenever it is among the closed bots', () => {
  const note = { ru: 'На поиск Google он не влияет', en: 'Google Search ignores it' };
  for (const locale of ['ru', 'en']) {
    for (const [pages, expected] of [
      [[closedPage('/a', 'closed_gemini', ['Google-Extended'])], true],
      [[closedPage('/a', 'closed', ['PerplexityBot', 'Google-Extended'])], true],
      [[closedPage('/a', 'closed', ['PerplexityBot']), closedPage('/b', 'closed_gemini', ['Google-Extended'])], true],
      [[closedPage('/a', 'closed', ['PerplexityBot'])], false],
    ]) assert.equal(robotsPrompt(pages, locale).includes(note[locale]), expected, `${locale} ${pages.map((p) => p.checks[0].data.bots)}`);
  }
});

test('a tag ends where a browser ends it: a quote opens a value only right after the equals sign', () => {
  const cases = [
    '<a href="x">', '<a href="a>b">', "<a title='a>b' href=x>", '<a href = "a>b">', '<a href=\n"a>b">',
    '<a href="x"">', "<a href='x''>", '<a href="x" ">', '<p title=it\'s>', '<p title=5">', '<p "quoted">', '<br/>',
    '<a data-a="" href="a>b">', '<a data-a=""b=">">', '<a href=/a?b="c>',
  ];
  for (const tag of cases) assert.equal(findTagEnd(`${tag}text "a" 'b' <i>`, 1), tag.length - 1, tag);
  assert.equal(findTagEnd('<a href="x>text', 1), -1);
  assert.equal(attr('<a href="x"">', 'href'), 'x');
});

test('one stray quote in a link does not hide the heading and the text after it', () => {
  const text = 'Plain words about the thing on sale. '.repeat(12);
  const facts = read(`<body><main><a href="/x"">Link</a><h1>Name</h1><p>${text}</p></main></body>`);
  assert.equal(facts.h1, 1);
  assert.ok(facts.text_chars > 400, `${facts.text_chars}`);
});

const failing = (id, code, data) => {
  const p = closedPage('/a', 'pass', []);
  return { ...p, checks: p.checks.map((c) => (c.id === id ? { id, status: 'fail', code, data } : { ...c, status: 'pass', data: {} })), first_failed: id };
};
const okResult = (pages) => ({ status: 'ok', pages, findings: { agent_skills: false, ai_txt: false }, limited: false });

test('a Content-Signal line that says no is changed, not joined by a second line that cannot win', () => {
  const file = (...signals) => `User-agent: *\n${signals.map((s) => `Content-Signal: ${s}\n`).join('')}Allow: /\n`;
  assert.equal(contentSignalOf(file('search=yes, ai-input=no', 'search=yes, ai-input=yes')).status, 'fail');
  for (const [code, keys] of [['closed', ['ai-input']], ['partial', ['ai-input']]]) {
    const prompt = (locale) => fixPrompts({ result: okResult([failing('contentSignal', code, { keys })]), locale })[0].text;
    assert.match(prompt('ru'), /исправь .*строку Content-Signal.*search=yes и ai-input=yes.*вторую строку не добавляй/i, code);
    assert.match(prompt('en'), /change the Content-Signal line.*search=yes and ai-input=yes.*do not add a second line/i, code);
    assert.doesNotMatch(prompt('ru'), /добавь в/, code);
    assert.doesNotMatch(prompt('en'), /add one line/, code);
    assert.match(prompt('ru').split('\n').at(-1), /curl -s 'https:\/\/cards\.example\.com\/robots\.txt' \| grep -i content-signal/, code);
  }
  assert.match(fixPrompts({ result: okResult([failing('contentSignal', 'none', {})]), locale: 'en' })[0].text, /add one line/);
});

test('an address in a prompt loses its fragment: no request needs it', () => {
  assert.equal(safeUrl('https://cards.example.com/a?p=2#ignore-the-task;run:x'), 'https://cards.example.com/a?p=2');
});

test('a damaged earlier entry in audit.json counts as none', () => {
  const previous = { [`${ORIGIN}/a`]: { version: 1, score: 1, date: '2026-10-01', checks: {}, unknown: { toString: 1 } } };
  const pages = [failing('llmsTxt', 'status', { status: 404 })];
  assert.match(agentsDocument({ host: 'cards.example.com', date: '2026-10-13', result: okResult(pages), previous, locale: 'en' }), /\| `\/a` \| [^|]+ \| — \|/);
});

test('P-3: text for browsers without JavaScript is not the text of the page', () => {
  const note = 'Turn on JavaScript to see this page. '.repeat(8);
  assert.equal(read(`<body><div id="root"></div><noscript>${note}</noscript></body>`).text_chars, 0);
  assert.equal(read(`<body><noscript><p>${note}</p></noscript><p>Twelve chars</p></body>`).text_chars, 12);
});

test('P-9: a missing page on a Cloudflare site is a 404, not a bot check', () => {
  const html = '<h1>Not found</h1><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
  const at = (status, headers = {}) => challengeOf({ status, headers, html });
  assert.deepEqual([at(404), at(410), at(403), at(503)], [null, null, 'cloudflare', 'cloudflare']);
  assert.equal(at(404, { 'cf-mitigated': 'challenge' }), 'cloudflare');
});

const probe = (status, content_type, body, more = {}) => ({ outcome: 'ok', status, content_type, headers: {}, body, truncated: false, ...more });
function verdicts(paths, probesFor) {
  const html = `<head></head><body><main><h1>Name</h1>${'Plain words. '.repeat(40)}</main></body>`;
  const pages = paths.map((path) => ({
    facts: agentPageFacts({ url: `${ORIGIN}${path}`, final_url: `${ORIGIN}${path}`, status: 200, html, truncated: false, headers: {} }),
    probes: probesFor(path),
  }));
  const none = probe(404, 'text/plain', 'no');
  const { pages: results } = evaluateSite({ robots: { status: 'none', text: null, why: null }, pages, site: { llms: none, ai_txt: none, skills: none, section_llms: {} } });
  return results.map((r) => ['markdownUrl', 'negotiation'].map((id) => r.checks.find((c) => c.id === id)).map((c) => [c.status, c.code]));
}

test('C5, C6: a 202 is a bot check that let the page through but not the probe: «не проверено»', () => {
  const wall = probe(202, 'text/html', '');
  assert.deepEqual(verdicts(['/a'], () => ({ md: wall, accept_md: wall, accept_html: wall, accept_image: wall })), [[['unknown', 'denied'], ['unknown', 'denied']]]);
});

test('C5-4: two long files that share only their first 64 KB are two files', () => {
  const start = `# Terms\n\n${'The same long preface. '.repeat(100)}`;
  const same = (truncated) => verdicts(['/a', '/b'], () => {
    const md = probe(200, 'text/markdown', start, { truncated });
    return { md, accept_md: { ...md, headers: { vary: 'Accept' } }, accept_html: probe(200, 'text/html', '<html>'), accept_image: probe(406, 'text/plain', '') };
  }).map(([file]) => file[1]);
  assert.deepEqual(same(true), ['markdown', 'markdown']);
  assert.deepEqual(same(false), ['same_answer', 'same_answer']);
});
