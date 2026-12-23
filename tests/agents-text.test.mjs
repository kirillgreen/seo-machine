// The words around the agent checks: the report section, the head line, the prompts file.
// Results are plain literals in the shape of agents.mjs; nothing here makes a request.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CHECK_IDS, AGENTS_VERSION } from '../scripts/lib/agents.mjs';
import { safeUrl, agentsEntry, agentsSection, agentsHead, hasFixes, fixPrompts, agentsDocument } from '../scripts/lib/agents-text.mjs';

const ORIGIN = 'https://cards.example.com';
const LOCALES = ['ru', 'en'];

const PASS = {
  robots: ['open', {}],
  serverHtml: ['text', { chars: 900, container: 'main' }],
  semantics: ['clean', { h1: 1, container: 'main' }],
  readBudget: ['fits', { chars: 5000 }],
  markdownUrl: ['markdown', { url: `${ORIGIN}/a.md`, search_safe: true }],
  negotiation: ['works', { parts: { markdown: 'pass', vary: 'pass', html: 'pass', image: 'pass' } }],
  linkTag: ['found', {}],
  linkHeader: ['found', {}],
  contentSignal: ['open', {}],
  llmsTxt: ['root', { sections: true, long: false }],
};

// Every code a check can fail with, with the data the spec gives it.
const parts = (over) => ({ parts: { markdown: 'pass', vary: 'pass', html: 'pass', image: 'pass', ...over } });
const md = { url: `${ORIGIN}/a.md` };
const FAILS = {
  robots: [['closed', { bots: ['OAI-SearchBot', 'Claude-User'] }], ['closed_gemini', { bots: ['Google-Extended'] }], ['server_error', { status: 503 }]],
  serverHtml: [['little_text', { chars: 156, container: null }]],
  semantics: [['no_container', { h1: 1, container: null }], ['h1_none', { h1: 0, container: 'main' }], ['h1_many', { h1: 3, container: 'main' }],
    ['no_container_h1_none', { h1: 0, container: null }], ['no_container_h1_many', { h1: 2, container: null }]],
  readBudget: [['too_long', { chars: 208759 }]],
  markdownUrl: [['status', { ...md, status: 404 }], ['html', md], ['wrong_type', { ...md, type: 'plain' }], ['wrong_type', { ...md, type: 'none' }], ['same_answer', md]],
  negotiation: [['server_error', { status: 500, ...parts({ markdown: 'fail', vary: 'na', html: 'na', image: 'na' }) }],
    ['no_markdown', parts({ markdown: 'fail', vary: 'na', html: 'na', image: 'na' })], ['parts', parts({ vary: 'fail', html: 'fail', image: 'fail' })], ['same_answer', parts()]],
  linkTag: [['in_body', {}], ['none', {}], ['broken', {}]],
  linkHeader: [['none', {}], ['broken', {}]],
  contentSignal: [['no_file', {}], ['closed', { keys: ['search', 'ai-input'] }], ['partial', { keys: ['ai-input'] }], ['between_agents', {}], ['no_rules', {}], ['none', {}]],
  llmsTxt: [['status', { status: 404 }], ['html', {}], ['no_title', {}]],
};
const UNKNOWNS = {
  robots: [['not_read', {}]],
  serverHtml: [['cut', {}]],
  semantics: [['cut', {}]],
  readBudget: [['cut', {}]],
  markdownUrl: [['query_url', {}], ['skipped', md], ['refused', { ...md, code: 'TIMEOUT' }], ['denied', { ...md, status: 403 }]],
  negotiation: [['skipped', {}], ['refused', { code: 'IO' }], ['denied', { status: 401 }], ['parts', parts({ image: 'unknown' })]],
  linkTag: [['cut', {}]],
  linkHeader: [],
  contentSignal: [['not_read', {}]],
  llmsTxt: [['skipped', {}], ['refused', { code: 'IO' }], ['denied', { status: 429 }]],
};

function page(path, over = {}, more = {}) {
  const checks = CHECK_IDS.map((id) => {
    const [status, code, data] = over[id] ?? ['pass', ...PASS[id]];
    return { id, status, code, data };
  });
  const count = (status) => checks.filter((c) => c.status === status).length;
  return {
    url: `${ORIGIN}${path}`, final_url: `${ORIGIN}${path}`, state: 'ok', challenge: null, checks,
    score: count('pass'), unknown: count('unknown'), known: 10 - count('unknown'),
    first_failed: checks.find((c) => c.status === 'fail')?.id ?? null, opt_out: null, debunked: [], ...more,
  };
}
const challengedPage = (path, challenge) => page(path,
  Object.fromEntries(CHECK_IDS.map((id) => [id, ['unknown', 'challenged', {}]])), { state: 'challenged', challenge, score: null, first_failed: null });
const result = (pages, over = {}) => ({ status: 'ok', pages, findings: { agent_skills: false, ai_txt: false }, limited: false, ...over });
const section = (pages, { locale = 'ru', ...over } = {}) => agentsSection({ result: result(pages), locale, ...over }).join('\n');
const holes = /undefined|(?<!\/dev\/)null|NaN|\[object/;

test('every code of every check has words in both languages, with no hole where a value belongs', () => {
  assert.equal(CHECK_IDS.length, 10);
  const heading = { ru: '### Что не так', en: '### What is wrong' };
  for (const locale of LOCALES) {
    for (const id of CHECK_IDS) {
      const cases = [...FAILS[id].map(([code, data]) => ['fail', code, data]), ...UNKNOWNS[id].map(([code, data]) => ['unknown', code, data])];
      const seen = new Set();
      for (const verdict of cases) {
        const text = section([page('/a', { [id]: verdict })], { locale });
        const line = text.slice(text.indexOf(heading[locale])).split('\n').find((l) => l.startsWith(`- **${CHECK_IDS.indexOf(id) + 1}.** `));
        assert.ok(line, `${locale} ${id} ${verdict[1]}: no line`);
        const words = line.replace(/^- \*\*\d+\.\*\* /, '').replace(/^(не проверено|not checked), /, '');
        assert.ok(words.length > 12, `${locale} ${id} ${verdict[1]}: «${words}»`);
        assert.doesNotMatch(line, holes, `${locale} ${id} ${verdict[1]}`);
        seen.add(line);
      }
      assert.equal(seen.size, cases.length, `${locale} ${id}: two codes read the same`);
    }
  }
});

test('every failing code gives one prompt that ends in a check with the page address in single quotes', () => {
  assert.equal(CHECK_IDS.length, 10);
  for (const locale of LOCALES) {
    for (const id of CHECK_IDS) {
      for (const [code, data] of FAILS[id]) {
        const prompts = fixPrompts({ result: result([page('/a', { [id]: ['fail', code, data] })]), locale });
        assert.deepEqual(prompts.map((p) => [p.id, p.number]), [[id, CHECK_IDS.indexOf(id) + 1]], `${locale} ${id} ${code}`);
        const last = prompts[0].text.split('\n').at(-1);
        assert.match(last, /curl -\S.*'https:\/\/cards\.example\.com\/[^']*'/, `${locale} ${id} ${code}: ${last}`);
        assert.doesNotMatch(prompts[0].text, holes, `${locale} ${id} ${code}`);
      }
      for (const [code, data] of UNKNOWNS[id]) {
        assert.deepEqual(fixPrompts({ result: result([page('/a', { [id]: ['unknown', code, data] })]), locale }), [], `${locale} ${id} ${code}`);
      }
    }
  }
});

test('the robots and Content-Signal prompts ask the owner before anything changes', () => {
  const ask = { ru: 'до ответа ничего не меняй', en: 'change nothing until I answer' };
  const cases = [
    ...FAILS.robots.filter(([code]) => code !== 'server_error').map(([code, data]) => ['robots', code, data]),
    ...FAILS.contentSignal.map(([code, data]) => ['contentSignal', code, data]),
  ];
  for (const locale of LOCALES) {
    for (const [id, code, data] of cases) {
      const [prompt] = fixPrompts({ result: result([page('/a', { [id]: ['fail', code, data] })]), locale });
      assert.ok(prompt.text.includes(ask[locale]), `${locale} ${id} ${code}`);
    }
  }
});

test('an address from a sitemap cannot leave its quotes, run a command or break a table', () => {
  const nasty = `/a$(touch%20x)\`id\`'"|<b>{1..9}*;[x](y)\\z?q=$(id)'"\`&r=1`;
  const all = Object.fromEntries(CHECK_IDS.map((id) => [id, ['fail', ...FAILS[id][0]]]));
  const raw = page(nasty, { ...all, markdownUrl: ['fail', 'status', { url: `${ORIGIN}${nasty}.md`, status: 404 }] });
  assert.equal(raw.url.includes('$('), true);
  for (const locale of LOCALES) {
    const doc = agentsDocument({ host: 'cards.example.com', date: '2026-12-01', result: result([raw]), locale });
    assert.doesNotMatch(doc, /\$\(|`id`|<b>|%20x\)/, locale);
    // Every address in the prompts: nothing a shell or Markdown would read.
    const urls = doc.match(/https:\/\/cards\.example\.com\/a[^\s,;»]*/g);
    assert.ok(urls.length >= 10, `${urls.length} addresses`);
    for (const url of urls) assert.match(url, /^https:\/\/cards\.example\.com\/a[A-Za-z0-9%._~/?&=;:+,!@-]*'?[.;»]?$/, url);
    for (const line of doc.split('\n').filter((l) => l.includes('curl '))) {
      const command = line.slice(line.indexOf('curl '), line.search(/ (показывает|shows|prints|lists) /));
      assert.equal((command.match(/'/g).length) % 2, 0, command);
    }
    for (const row of doc.split('\n').filter((l) => l.startsWith('| `/a'))) assert.equal(row.split('|').length, 6, row);
  }
});

test('safeUrl keeps an ordinary address as it is and gives nothing for a malformed one', () => {
  assert.equal(safeUrl('https://cards.example.com/decks/cafe?page=2&sort=new'), 'https://cards.example.com/decks/cafe?page=2&sort=new');
  assert.equal(safeUrl('https://cards.example.com/колоды'), 'https://cards.example.com/%D0%BA%D0%BE%D0%BB%D0%BE%D0%B4%D1%8B');
  assert.equal(safeUrl('not a url'), '');
});

test('pages that share a problem share one line and one prompt; the line names pages only when some are fine', () => {
  const none = ['fail', 'none', {}];
  const some = section([page('/a', { linkTag: none }), page('/b', { linkTag: none }), page('/c')]);
  assert.match(some, /^- \*\*7\.\*\* тега .* нет — `\/a`, `\/b`$/m);
  const every = section([page('/a', { linkTag: none }), page('/b', { linkTag: none })]);
  assert.match(every, /^- \*\*7\.\*\* тега [^—]* нет$/m);
  const prompts = fixPrompts({ result: result([page('/a', { linkTag: none }), page('/b', { linkTag: none })]), locale: 'ru' });
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].text.includes(`${ORIGIN}/a, ${ORIGIN}/b`));
});

test('the scores table shows the score, the unchecked count, the last result and the first failed check', () => {
  const now = page('/a', { semantics: ['fail', 'h1_none', { h1: 0, container: 'main' }], llmsTxt: ['fail', 'status', { status: 404 }], negotiation: ['unknown', 'skipped', {}] });
  const old = { date: '2026-11-01', version: AGENTS_VERSION, score: 6, unknown: 2, checks: { linkTag: 'fail', llmsTxt: 'pass', semantics: 'fail', negotiation: 'pass' } };
  const text = section([now], { previous: { [now.url]: old } });
  assert.ok(text.includes('| `/a` | 7 из 10, 1 не проверена | 6 из 10, 2 не проверены (2026-11-01) | 3. разметка показывает, где содержание |'), text);
  assert.ok(text.includes('С прошлого раза исправлено: тег link ведёт на Markdown.'));
  assert.ok(text.includes('С прошлого раза сломалось: есть llms.txt.'));
  const foreign = section([now], { previous: { [now.url]: { ...old, version: AGENTS_VERSION + 1 } } });
  assert.ok(foreign.includes('| `/a` | 7 из 10, 1 не проверена | — | 3. '));
  assert.doesNotMatch(foreign, /С прошлого раза/);
  for (const broken of ['text', 5, null, [], { version: AGENTS_VERSION }]) {
    assert.ok(section([now], { previous: { [now.url]: broken } }).includes('| — | 3. '), JSON.stringify(broken));
  }
});

test('a challenged page reads «не проверено» with the protection named, and says nothing about ChatGPT', () => {
  const names = { cloudflare: 'Cloudflare', vercel: 'Vercel', aws: 'AWS WAF', datadome: 'DataDome' };
  for (const [key, name] of Object.entries(names)) {
    const text = section([page('/'), challengedPage('/shop', key)]);
    assert.ok(text.includes(`| \`/shop\` | не проверено | — | сайт показал проверку на бота (${name}) |`), text);
    assert.ok(text.includes('Пускает ли сайт ChatGPT и Claude, по ней не понять'));
    assert.doesNotMatch(text, /^- .*`\/shop`/m);
  }
  assert.equal(agentsEntry(challengedPage('/shop', 'aws'), '2026-12-01'), null);
});

test('the head gives one score, a range or «не проверено»', () => {
  const none = ['fail', 'none', {}];
  const nine = page('/a', { linkTag: none });
  const eight = page('/b', { linkTag: none, linkHeader: none });
  const partly = page('/c', { linkTag: none, linkHeader: ['unknown', 'skipped', {}] });
  const head = (r, locale) => agentsHead({ result: r, locale });
  assert.equal(head(result([nine]), 'ru'), 'ИИ-агенты: 9 из 10');
  assert.equal(head(result([nine, eight]), 'ru'), 'ИИ-агенты: от 8 до 9 из 10');
  assert.equal(head(result([nine, eight]), 'en'), 'AI agents: 8 to 9 of 10');
  assert.equal(head(result([partly]), 'ru'), 'ИИ-агенты: 8 из 10, проверено не всё');
  assert.equal(head(result([nine, challengedPage('/shop', 'aws')]), 'en'), 'AI agents: 9 of 10, not everything checked');
  assert.equal(head(result([challengedPage('/shop', 'aws')]), 'ru'), 'ИИ-агенты: не проверено');
  assert.equal(head({ status: 'skipped', pages: [] }, 'en'), 'AI agents: not checked');
});

test('a section with nothing read says why in one line', () => {
  const only = (status, locale) => agentsSection({ result: { status, pages: [] }, locale });
  assert.deepEqual(only('skipped', 'ru'), ['## Как сайт читают ИИ-агенты', '', 'Не проверено: сайт ограничил запросы.']);
  assert.deepEqual(only('none', 'en'), ['## How AI agents read the site', '', 'Not checked: no page loaded.']);
  assert.deepEqual(only('failed', 'ru'), ['## Как сайт читают ИИ-агенты', '', 'Не проверено: проверка прервалась, остальной аудит она не затронула.']);
});

test('the remarks name what can go and what an agent will not see whole', () => {
  const all = page('/a', {
    readBudget: ['pass', 'over_soft', { chars: 61000 }], markdownUrl: ['pass', 'markdown', { ...md, search_safe: false }],
    llmsTxt: ['pass', 'root', { sections: false, long: true }],
  }, { opt_out: 'no_snippet', debunked: ['aiMetaTags', 'hiddenHint', 'aiComment', 'agentToggle'] });
  for (const locale of LOCALES) {
    const text = agentsSection({ result: result([all], { findings: { ai_txt: true, agent_skills: true } }), locale }).join('\n');
    const notes = text.slice(text.indexOf(locale === 'ru' ? '### Замечания' : '### Remarks')).split('\n').filter((l) => l.startsWith('- '));
    assert.equal(notes.length, 11, notes.join('\n'));
    assert.ok(notes[0].includes(locale === 'ru' ? '61 000' : '61,000'), notes[0]);
    assert.doesNotMatch(text, holes);
  }
  const near = section([page('/a', { readBudget: ['pass', 'near_limit', { chars: 101000 }] })]);
  assert.match(near, /- содержание заканчивается примерно на 101 000-м знаке, это у самого лимита в 100 000/);
  assert.doesNotMatch(section([page('/a')]), /### Замечания/);
});

test('the comparison lists each disagreement from both sides, and a failure by its reason', () => {
  const url = `${ORIGIN}/a`;
  const row = (over) => section([page('/a')], { compare: [{ url, outcome: 'ok', why: null, differs: [], compared: 10, ...over }] }).split('\n').at(-1);
  assert.equal(row({}), '- `/a`: совпали все 10');
  assert.equal(row({ differs: [{ id: 'linkTag', ours: 'pass', theirs: 'fail' }] }),
    '- `/a`: расходятся: тег link ведёт на Markdown (у нас «да», у них «нет»)');
  assert.equal(row({ outcome: 'failed', why: 'limit' }), '- `/a`: сравнить не удалось: их сервис ограничил запросы');
  assert.equal(row({ outcome: 'failed', why: 'format' }), '- `/a`: сравнить не удалось: формат их ответа изменился');
  assert.equal(row({ outcome: 'failed', why: 'outage' }), '- `/a`: сравнить не удалось: их сервис не ответил');
  assert.equal(row({ outcome: 'failed', why: 'not_checked' }), '- `/a`: не сравнивали: страница не проверена');
});

test('agentsEntry keeps the date, the version, the score and one status per check', () => {
  const entry = agentsEntry(page('/a', { linkTag: ['fail', 'none', {}], negotiation: ['unknown', 'skipped', {}] }), '2026-12-01');
  assert.deepEqual(entry, {
    date: '2026-12-01', version: AGENTS_VERSION, score: 8, unknown: 1,
    checks: { ...Object.fromEntries(CHECK_IDS.map((id) => [id, 'pass'])), linkTag: 'fail', negotiation: 'unknown' },
  });
});

test('the document holds the scores and a fenced prompt per problem, and says so when there is none', () => {
  const failing = result([page('/a', { linkTag: ['fail', 'none', {}], llmsTxt: ['fail', 'status', { status: 404 }] })]);
  assert.equal(hasFixes(failing), true);
  const doc = agentsDocument({ host: 'cards.example.com', date: '2026-12-01', result: failing, locale: 'ru' });
  assert.ok(doc.startsWith('# cards.example.com · ИИ-агенты 2026-12-01\n'));
  assert.deepEqual(doc.match(/^### \d+\. .*$/gm), ['### 7. тег link ведёт на Markdown', '### 10. есть llms.txt']);
  assert.equal(doc.match(/^```/gm).length, 4);
  const clean = result([page('/a')]);
  assert.equal(hasFixes(clean), false);
  assert.match(agentsDocument({ host: 'cards.example.com', date: '2026-12-01', result: clean, locale: 'en' }), /\nNothing to fix\.\n$/);
  assert.equal(hasFixes({ status: 'failed', pages: [] }), false);
});
