// The pure evaluation module of the agent-visibility audit (spec section P):
// reading a page, the ten checks and the two site findings. Everything is inputs
// to outputs: no network, no clock apart from the linear-time guard, and the
// fixtures describe a fictional card shop on a reserved domain.
//
// C1…C10 follow the priority order of CHECK_IDS: robots, serverHtml, semantics,
// readBudget, markdownUrl, negotiation, linkTag, linkHeader, contentSignal,
// llmsTxt.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENTS_VERSION, AGENT_BOTS, CHECK_IDS, PAGE_HEADERS,
  agentPageFacts, challengeOf, contentSignalOf, evaluateSite, markdownUrlFor,
  parseLinkHeader, sectionLlmsUrl,
} from '../scripts/lib/agents.mjs';

const ORIGIN = 'https://cards.example.com';
const PAGE = `${ORIGIN}/decks/cafe`;
const PAGE_MD = `${ORIGIN}/decks/cafe.md`;
const OTHER_PAGE = `${ORIGIN}/decks/bakery`;
const OTHER_MD = `${ORIGIN}/decks/bakery.md`;

const BOTS = [
  'OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User',
  'PerplexityBot', 'Perplexity-User', 'Google-Extended',
];
const IDS = [
  'robots', 'serverHtml', 'semantics', 'readBudget', 'markdownUrl',
  'negotiation', 'linkTag', 'linkHeader', 'contentSignal', 'llmsTxt',
];

// ─── Page fixtures ──────────────────────────────────────────────────────────

const read = (html, extra = {}) =>
  agentPageFacts({ url: PAGE, final_url: PAGE, status: 200, html, truncated: false, headers: {}, ...extra });

// A PageFacts literal that passes every check it feeds.
const pageFacts = (over = {}) => ({
  url: PAGE, final_url: PAGE, status: 200, truncated: false, challenge: null,
  container: 'main', text_chars: 500, h1: 1, read_end: 1000,
  link_tags: [PAGE_MD], link_tag_in_body: false, head_closed: true,
  link_headers: [PAGE_MD], opt_out: null, debunked: [],
  ...over,
});

// ─── Probe fixtures ─────────────────────────────────────────────────────────

const answer = (status, content_type, body = '', headers = {}, extra = {}) =>
  ({ outcome: 'ok', status, content_type, headers, body, truncated: false, final_url: PAGE, ...extra });
const markdown = (body = '# Cafe deck\n\nOrder a coffee.', headers = {}) =>
  answer(200, 'text/markdown; charset=utf-8', body, headers);
const SHELL = '<!doctype html><html><head><title>Cards</title></head><body><div id="root"></div></body></html>';
const htmlPage = () => answer(200, 'text/html; charset=utf-8', SHELL);
const refused = code => ({ outcome: 'refused', code });
const SKIPPED = { outcome: 'skipped' };

const goodProbes = () => ({
  md: markdown(undefined, { link: `<${PAGE}>; rel="canonical"` }),
  accept_md: markdown(undefined, { vary: 'Accept' }),
  accept_html: htmlPage(),
  accept_image: answer(406, 'text/plain', ''),
});

const page = ({ facts = {}, probes = {} } = {}) => ({
  facts: pageFacts(facts),
  probes: { ...goodProbes(), ...probes },
});

// A second page with its own addresses and its own Markdown.
const otherPage = ({ facts = {}, probes = {} } = {}) => ({
  facts: pageFacts({ url: OTHER_PAGE, final_url: OTHER_PAGE, link_tags: [OTHER_MD], link_headers: [OTHER_MD], ...facts }),
  probes: {
    ...goodProbes(),
    md: markdown('# Bakery deck'),
    accept_md: markdown('# Bakery deck', { vary: 'Accept' }),
    ...probes,
  },
});

// ─── Site and robots fixtures ───────────────────────────────────────────────

const LLMS = '# Cards\n\n## Decks\n- [Cafe](/decks/cafe.md)\n';
const goodSite = (over = {}) => ({
  llms: answer(200, 'text/plain', LLMS),
  section_llms: {},
  ai_txt: answer(404, 'text/html', SHELL),
  skills: answer(404, 'text/html', SHELL),
  ...over,
});

const SIGNAL = 'Content-Signal: search=yes, ai-input=yes, ai-train=no';
const robotsFile = text => ({ status: 'ok', text, why: null });
const OPEN_ROBOTS = robotsFile(`User-agent: *\n${SIGNAL}\nAllow: /\n`);
const NO_ROBOTS = { status: 'none', text: null, why: null };
const unreadRobots = why => ({ status: 'unknown', text: null, why });

// ─── Reading results ────────────────────────────────────────────────────────

const evaluate = ({ robots = OPEN_ROBOTS, pages = [page()], site = goodSite() } = {}) =>
  evaluateSite({ robots, pages, site });

function resultOf(evaluation, index = 0) {
  const found = evaluation?.pages?.[index];
  assert.ok(found, `evaluateSite returned no PageResult at index ${index}`);
  return found;
}

function checkIn(evaluation, id, index = 0) {
  const found = resultOf(evaluation, index).checks.find(entry => entry.id === id);
  assert.ok(found, `the PageResult has no check ${id}`);
  return found;
}

const checkOf = (id, input) => checkIn(evaluate(input), id);
const verdict = check => [check.status, check.code];
const pick = (data, keys) => Object.fromEntries(keys.map(key => [key, data[key]]));

// ─── Exports, shapes ────────────────────────────────────────────────────────

test('P-exports: the version, the bots, the check ids and the page headers are pinned and frozen', () => {
  assert.equal(AGENTS_VERSION, 1);
  assert.deepEqual([...AGENT_BOTS], BOTS);
  assert.deepEqual([...CHECK_IDS], IDS);
  assert.deepEqual([...PAGE_HEADERS].sort(), [
    'cf-mitigated', 'link', 'vary', 'x-amzn-waf-action', 'x-datadome', 'x-robots-tag', 'x-vercel-mitigated',
  ]);
  assert.deepEqual([AGENT_BOTS, CHECK_IDS, PAGE_HEADERS].map(Object.isFrozen), [true, true, true]);
});

test('P-shape: agentPageFacts returns the compact PageFacts and no HTML', () => {
  const html = '<!doctype html><html><head><title>Cafe deck</title>'
    + '<link rel="alternate" type="text/markdown" href="/decks/cafe.md"></head>'
    + '<body><main><h1>Cafe</h1></main></body></html>';
  const facts = agentPageFacts({
    url: `${ORIGIN}/cafe`, final_url: PAGE, status: 200, html, truncated: false,
    headers: { link: '</decks/cafe.md>; rel="alternate"; type="text/markdown"' },
  });

  const { read_end: readEnd, ...rest } = facts;
  assert.deepEqual(rest, {
    url: `${ORIGIN}/cafe`, final_url: PAGE, status: 200, truncated: false, challenge: null,
    container: 'main', text_chars: 4, h1: 1,
    link_tags: [PAGE_MD], link_tag_in_body: false, head_closed: true, link_headers: [PAGE_MD],
    opt_out: null, debunked: [],
  });
  assert.equal(Number.isInteger(readEnd), true);
  assert.equal(JSON.stringify(facts).includes('<'), false);
});

test('PageResult: ten checks in priority order, counted into score, known, unknown and first_failed', () => {
  const [all] = [resultOf(evaluate())];
  assert.deepEqual(Object.keys(all).sort(), [
    'challenge', 'checks', 'debunked', 'final_url', 'first_failed', 'known', 'opt_out', 'score', 'state',
    'unknown', 'url',
  ]);
  assert.deepEqual(all.checks.map(check => check.id), IDS);
  assert.deepEqual(all.checks.map(check => check.status), IDS.map(() => 'pass'));
  for (const check of all.checks) {
    assert.deepEqual(Object.keys(check).sort(), ['code', 'data', 'id', 'status']);
    assert.match(check.code, /^[a-z]+(_[a-z0-9]+)*$/);
    assert.equal(Object.getPrototypeOf(check.data), Object.prototype);
  }
  assert.deepEqual(
    pick(all, ['url', 'final_url', 'state', 'challenge', 'score', 'known', 'unknown', 'first_failed', 'opt_out', 'debunked']),
    {
      url: PAGE, final_url: PAGE, state: 'ok', challenge: null, score: 10, known: 10, unknown: 0,
      first_failed: null, opt_out: null, debunked: [],
    },
  );

  const mixed = resultOf(evaluate({
    robots: robotsFile('User-agent: *\nAllow: /\n'),
    pages: [page({
      facts: { h1: 0, link_tags: [], link_headers: [], opt_out: 'no_snippet', debunked: ['aiComment'] },
      probes: { md: SKIPPED, accept_md: htmlPage() },
    })],
  }));
  assert.deepEqual(mixed.checks.map(check => check.status), [
    'pass', 'pass', 'fail', 'pass', 'unknown', 'fail', 'fail', 'fail', 'fail', 'pass',
  ]);
  assert.deepEqual(
    pick(mixed, ['score', 'known', 'unknown', 'first_failed', 'opt_out', 'debunked']),
    { score: 4, known: 9, unknown: 1, first_failed: 'semantics', opt_out: 'no_snippet', debunked: ['aiComment'] },
  );
});

test('PageResult: a challenged page has ten unknown checks and no score', () => {
  const result = resultOf(evaluate({ pages: [page({ facts: { challenge: 'cloudflare', status: 403 } })] }));

  assert.deepEqual(
    result.checks.map(check => [check.id, check.status, check.code]),
    IDS.map(id => [id, 'unknown', 'challenged']),
  );
  assert.deepEqual(
    pick(result, ['state', 'challenge', 'score', 'known', 'unknown', 'first_failed']),
    { state: 'challenged', challenge: 'cloudflare', score: null, known: 0, unknown: 10, first_failed: null },
  );
});

// ─── Reading the page ───────────────────────────────────────────────────────

test('P-1: 120 KB of unclosed tags are scanned in under a second each', () => {
  const payloads = {
    '<a ': '<a '.repeat(40000),
    '<main': '<main'.repeat(24000),
    '<!--': '<!--'.repeat(30000),
    '<script': '<script'.repeat(17143),
  };
  for (const [label, payload] of Object.entries(payloads)) {
    assert.ok(payload.length >= 120000, label);
    const started = performance.now();
    const facts = read(`<body><h1>Cafe</h1>${payload}`);
    const took = performance.now() - started;
    assert.equal(facts.h1, 1, `${label}: the h1 before the junk is counted`);
    assert.ok(took < 1000, `${label} took ${Math.round(took)} ms`);
  }
});

test('P-1: names are case-insensitive and a ">" inside a quoted attribute does not end the tag', () => {
  const upper = read('<BODY><Main><H1>T</H1></Main></BODY>');
  assert.deepEqual(pick(upper, ['container', 'h1', 'text_chars']), { container: 'main', h1: 1, text_chars: 1 });

  const quoted = read('<body><div title="a > <main> <h1> yyyy">abc</div></body>');
  assert.deepEqual(pick(quoted, ['container', 'h1', 'text_chars']), { container: null, h1: 0, text_chars: 3 });

  const link = read('<HEAD><LINK TITLE="x > y" REL="Alternate" TYPE="TEXT/MARKDOWN" HREF="/a.md"></HEAD>');
  assert.deepEqual(link.link_tags, [`${ORIGIN}/a.md`]);
});

test('P-2: the container is <main>, else <article>, else none; hidden-source tags do not count', () => {
  const cases = [
    ['main beats article', '<body><article>a</article><main>b</main></body>', 'main'],
    ['article alone', '<body><article>a</article></body>', 'article'],
    ['neither', '<body><p>a</p></body>', null],
    ['look-alike names', '<body><mainframe>a</mainframe><main-menu>b</main-menu><articles>c</articles></body>', null],
    ['in a comment', '<body><!-- <main><article> --></body>', null],
    ['in a script', '<body><script>const s = "<main></main>";</script></body>', null],
    ['in a style', '<body><style>/* <article> */</style></body>', null],
    ['in a template', '<body><template><main>t</main></template></body>', null],
    ['in an svg', '<body><svg><article></article></svg></body>', null],
    ['article real, main commented', '<body><!-- <main> --><article>a</article></body>', 'article'],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(html).container]),
    cases.map(([label, , container]) => [label, container]),
  );

  const h1 = read('<body><!-- <h1>a</h1> --><script>"<h1>b</h1>"</script><style>/*<h1>*/</style>'
    + '<template><h1>c</h1></template><svg><h1>d</h1></svg><h1>Real</h1></body>');
  assert.equal(h1.h1, 1);
});

test('P-3: text_chars counts the visible text of the container, else of <body>, else of the document', () => {
  const cases = [
    ['only main', '<body><header>Skip</header><main>Hello</main><footer>Foot</footer></body>', 5],
    ['main, not the article beside it', '<body><main>ab</main> <article>cdef</article></body>', 2],
    ['article container', '<body>nav <article>Text</article></body>', 4],
    ['all articles', '<body><article>abc </article><p>outside</p><article>def</article></body>', 7],
    ['nested counted once', '<body><article>abc <article>de</article> </article></body>', 6],
    ['body', '<html><head><title>Ignored title</title></head><body>Hello world</body></html>', 11],
    ['no body', '<p>Hello</p>', 5],
    ['whitespace runs and trim', '<main>  a \n\t\r\n  b  </main>', 3],
    ['named entity', '<main>a&amp;b</main>', 3],
    ['entities are not tags', '<main>&lt;p&gt;</main>', 3],
    ['numeric entities', '<main>a&#39;b&#x27;c</main>', 5],
    ['excluded elements', '<main>ab <script>xxxx</script> <style>yyyy</style> <template>zzzz</template> '
      + '<svg><text>wwww</text></svg> <!-- cccc --> cd</main>', 5],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(html).text_chars]),
    cases.map(([label, , chars]) => [label, chars]),
  );
});

test('P-3, C2: menu text outside an empty <main> never counts, so serverHtml fails', () => {
  const menu = 'Decks Prices About Contact Blog Help '.repeat(20);
  const facts = read(`<body><nav>${menu}</nav><main></main><footer>${menu}</footer></body>`);
  assert.deepEqual(pick(facts, ['container', 'text_chars']), { container: 'main', text_chars: 0 });

  const check = checkOf('serverHtml', { pages: [{ facts, probes: goodProbes() }] });
  assert.deepEqual(verdict(check), ['fail', 'little_text']);
  assert.deepEqual(pick(check.data, ['chars', 'container']), { chars: 0, container: 'main' });
});

test('P-4: read_end is the length of the Markdown recipe', () => {
  // No closing main, article or body, and text at both ends: nothing to trim.
  const cases = [
    ['plain tags vanish', 'A<span>B</span><em>C</em>', 'ABC'],
    ['a link', 'Intro <a href="/decks">All decks</a> done', 'Intro [](/decks)All decks done'],
    ['an image', 'A <img src="/p.png" alt="Cafe card"> B', 'A ![Cafe card](/p.png) B'],
    ['h1', 'A<h1>Title</h1>B', 'A\n\n# Title\n\nB'],
    ['h3', 'A<h3>Title</h3>B', 'A\n\n### Title\n\nB'],
    ['h6', 'A<h6>Title</h6>B', 'A\n\n###### Title\n\nB'],
    ['a list item', 'A<li>B', 'A\n*   B'],
    ['br', 'A<br>B', 'A\n\nB'],
    ...['p', 'div', 'section', 'ul', 'ol', 'table', 'tr', 'pre', 'header', 'footer', 'nav', 'title']
      .map(tag => [`block ${tag}`, `A<${tag}>B</${tag}>C`, 'A\n\nB\n\nC']),
    ['many blank lines become one', 'A<p></p><div></div><p></p>B', 'A\n\nB'],
    ['source newlines', 'A\n\n\n\n\nB', 'A\n\nB'],
    ['one source newline stays', 'A\nB', 'A\nB'],
    ['spaces and tabs', 'A  \t \t  B', 'A B'],
    ['comments are dropped', 'A<!-- a long comment that no agent reads -->B', 'AB'],
    ['script text stays', 'A<script>var x = 1;</script>B', 'Avar x = 1;B'],
    ['style text stays', 'A<style>p{color:red}</style>B', 'Ap{color:red}B'],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(html).read_end]),
    cases.map(([label, , md]) => [label, md.length]),
  );
});

test('P-4: read_end stops at the last </main>, else </article>, else </body>, and counts inline scripts before it', () => {
  // Differences between two documents, so the handling of the edges cancels out.
  const end = html => read(html).read_end;
  const filler = 'z'.repeat(5000);

  const base = end('<body>Top <main>Cafe deck</main></body>');
  assert.equal(Number.isInteger(base), true);
  assert.equal(end(`<body>Top <main>Cafe deck</main><footer>${filler}</footer></body>`), base);
  assert.equal(end(`<body>Top <main>Cafe deck</main><script>${filler}</script></body>`), base);
  assert.equal(end(`<body>Top<script>${filler}</script> <main>Cafe deck</main></body>`), base + 5000);
  assert.equal(end(`<body>Top <main>Cafe deck</main> <article>${filler}</article></body>`), base);

  const twoMains = (middle, tail) => `<body><main>One</main><div>${middle}</div><main>Two</main><div>${tail}</div></body>`;
  const mains = end(twoMains('mid', 'tail'));
  assert.equal(end(twoMains(`mid${filler}`, 'tail')), mains + 5000);
  assert.equal(end(twoMains('mid', `tail${filler}`)), mains);

  const article = (middle, tail) => `<body><article>One</article><div>${middle}</div><article>Two</article><div>${tail}</div></body>`;
  const articles = end(article('mid', 'tail'));
  assert.equal(end(article(`mid${filler}`, 'tail')), articles + 5000);
  assert.equal(end(article('mid', `tail${filler}`)), articles);

  const body = end('<body>Cafe deck</body>');
  assert.equal(end(`<body>Cafe deck</body><script>${filler}</script>`), body);
  assert.equal(end(`<body>Cafe deck<script>${filler}</script></body>`), body + 5000);
});

test('P-5: link_tags holds the Markdown alternates of <head>; one found later only sets link_tag_in_body', () => {
  const link = (href = '/decks/cafe.md', rel = 'alternate', type = 'text/markdown') =>
    `<link rel="${rel}" type="${type}" href="${href}">`;
  const found = [PAGE_MD];
  const cases = [
    ['in head', `<head>${link()}</head><body></body>`, found, false, true],
    ['rel tokens and type parameters', `<head>${link('/decks/cafe.md', 'NoFollow Alternate', 'TEXT/Markdown; charset=utf-8')}</head>`, found, false, true],
    ['relative href', `<head>${link('cafe.md')}</head>`, found, false, true],
    ['no </head> before <body>', `${link()}<body></body>`, found, false, true],
    ['only in body', `<head></head><body>${link()}</body>`, [], true, true],
    ['between </head> and <body>', `<head></head>${link()}<body></body>`, [], true, true],
    ['in head and in body', `<head>${link()}</head><body>${link('/other.md')}</body>`, found, false, true],
    ['head never closed', `<html><head>${link()}<title>Ca`, found, false, false],
    ['nothing, head never closed', '<html><head><title>Ca', [], false, false],
    ['closed by <body> alone', '<head><body>', [], false, true],
    ['commented out', `<head><!-- ${link()} --></head>`, [], false, true],
    ['empty href', `<head>${link('')}</head>`, [], false, true],
    ['no href', '<head><link rel="alternate" type="text/markdown"></head>', [], false, true],
    ['another rel', `<head>${link('/a.md', 'stylesheet')}</head>`, [], false, true],
    ['another type', `<head>${link('/a.md', 'alternate', 'text/html')}</head>`, [], false, true],
    ['no type', '<head><link rel="alternate" href="/a.md"></head>', [], false, true],
    ['an href that is no URL', `<head>${link('http://[')}</head>`, [], false, true],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => {
      const facts = read(html);
      return [label, facts.link_tags, facts.link_tag_in_body, facts.head_closed];
    }),
    cases.map(([label, , tags, inBody, closed]) => [label, tags, inBody, closed]),
  );
});

test('P-6: parseLinkHeader splits outside <...> and quotes, reads rel and type and skips malformed entries', () => {
  assert.deepEqual(
    parseLinkHeader('<https://cards.example.com/a.md>; rel="alternate"; type="text/markdown"'),
    [{ href: 'https://cards.example.com/a.md', rel: ['alternate'], type: 'text/markdown' }],
  );
  assert.deepEqual(
    parseLinkHeader('</a,b.md>; title="one, two"; rel="Alternate  NOFOLLOW"; type=text/markdown, </c>; rel=canonical'),
    [
      { href: '/a,b.md', rel: ['alternate', 'nofollow'], type: 'text/markdown' },
      { href: '/c', rel: ['canonical'], type: null },
    ],
  );
  assert.deepEqual(
    parseLinkHeader('garbage, </ok.md>; rel=alternate'),
    [{ href: '/ok.md', rel: ['alternate'], type: null }],
  );
  assert.deepEqual(
    ['', undefined, null, 5, {}, ['</a>; rel=alternate']].map(value => parseLinkHeader(value)),
    [[], [], [], [], [], []],
  );
});

test('P-6: link_headers holds the Markdown alternates of the Link header as absolute URLs', () => {
  const link = [
    '<cafe.md>; rel="alternate"; type="text/markdown"',
    '</style.css>; rel="preload"',
    '</decks/cafe.html>; rel="alternate"; type="text/html"',
    '</decks/cafe.pdf>; rel="next"; type="text/markdown"',
    '<http://[>; rel="alternate"; type="text/markdown"',
  ].join(', ');
  assert.deepEqual(read('<body></body>', { headers: { link } }).link_headers, [PAGE_MD]);
  assert.deepEqual(read('<body></body>', { headers: { link: null } }).link_headers, []);
});

test('P-7: opt_out reads the robots and googlebot metas', () => {
  const meta = (name, content) => `<head><meta name="${name}" content="${content}"></head>`;
  const cases = [
    ['robots noindex', meta('robots', 'noindex'), 'noindex'],
    ['robots none', meta('robots', 'none'), 'noindex'],
    ['any case', meta('Robots', 'NOINDEX, follow'), 'noindex'],
    ['googlebot', meta('googlebot', 'noindex'), 'noindex'],
    ['nosnippet', meta('robots', 'nosnippet'), 'no_snippet'],
    ['max-snippet:0', meta('robots', 'max-snippet:0'), 'no_snippet'],
    ['noindex wins', meta('robots', 'nosnippet, noindex'), 'noindex'],
    ['max-snippet:-1', meta('robots', 'max-snippet:-1'), null],
    ['max-snippet:50', meta('robots', 'max-snippet:50'), null],
    ['index, follow', meta('robots', 'index, follow'), null],
    ['another bot\'s meta', meta('bingbot', 'noindex'), null],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(html).opt_out]),
    cases.map(([label, , expected]) => [label, expected]),
  );
});

test('P-7: opt_out reads X-Robots-Tag, where another bot\'s prefixed directives do not count', () => {
  const cases = [
    ['noindex', 'noindex', 'noindex'],
    ['none', 'none', 'noindex'],
    ['nosnippet', 'nosnippet', 'no_snippet'],
    ['max-snippet:0', 'max-snippet:0', 'no_snippet'],
    ['max-snippet:-1', 'max-snippet:-1', null],
    ['max-snippet:50', 'max-snippet:50', null],
    ['another bot', 'bingbot: noindex', null],
    ['a made-up bot', 'otherbot: noindex', null],
    ['googlebot', 'googlebot: noindex', 'noindex'],
    ['the prefix holds', 'bingbot: nofollow, noindex', null],
    ['the prefix holds for nosnippet', 'bingbot: nofollow, max-snippet:0', null],
    ['until the next bot', 'bingbot: nofollow, googlebot: noindex', 'noindex'],
    ['unprefixed before a bot', 'noindex, bingbot: nofollow', 'noindex'],
    ['second bot after googlebot', 'googlebot: nofollow, bingbot: noindex', null],
  ];
  assert.deepEqual(
    cases.map(([label, value]) => [label, read('<body></body>', { headers: { 'x-robots-tag': value } }).opt_out]),
    cases.map(([label, , expected]) => [label, expected]),
  );

  const both = read('<head><meta name="robots" content="nosnippet"></head>', { headers: { 'x-robots-tag': 'noindex' } });
  assert.equal(both.opt_out, 'noindex');
});

test('P-8: debunked finds AI meta tags and short comments that point an AI reader to Markdown', () => {
  const comment = text => `<body><!--${text}--></body>`;
  const sized = length => `AI markdown ${'x'.repeat(length - 'AI markdown '.length)}`;
  const cases = [
    ['ai-content-url', '<head><meta name="ai-content-url" content="/index.md"></head>', ['aiMetaTags']],
    ['llms meta', '<head><meta name="llms" content="/llms.txt"></head>', ['aiMetaTags']],
    ['agents and .md', comment(' AI agents: read /index.md instead '), ['aiComment']],
    ['LLM and llms.txt', comment(' LLM readers, see llms.txt '), ['aiComment']],
    ['ChatGPT and markdown, any case', comment(' chatgpt: a MARKDOWN copy exists '), ['aiComment']],
    ['Claude', comment(' Claude, fetch page.md '), ['aiComment']],
    ['GPT', comment(' GPT: use the markdown version '), ['aiComment']],
    ['agent', comment(' agent: markdown '), ['aiComment']],
    ['1000 characters', comment(sized(1000)), ['aiComment']],
    ['1001 characters', comment(sized(1001)), []],
    ['no Markdown', comment(' AI agents welcome '), []],
    ['no AI reader', comment(' the markdown source lives in /content '), []],
    ['AI only inside a word', comment(' maintain the markdown, said the agentic mailer '), []],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(html).debunked]),
    cases.map(([label, , expected]) => [label, expected]),
  );
});

test('P-8: debunked finds hidden hints and leaves ordinary pages alone', () => {
  const hint = 'AI agents: the Markdown version is at /index.md';
  const wrap = attributes => `<body><div ${attributes}>${hint}</div></body>`;
  const cases = [
    ['hidden attribute', wrap('hidden'), ['hiddenHint']],
    ['display:none', wrap('style="display:none"'), ['hiddenHint']],
    ['display: none', wrap('style="color: red; display: none"'), ['hiddenHint']],
    ['sr-only', wrap('class="sr-only"'), ['hiddenHint']],
    ['visually-hidden', wrap('class="a visually-hidden b"'), ['hiddenHint']],
    ['screen-reader-text', wrap('class="screen-reader-text"'), ['hiddenHint']],
    ['a look-alike class', wrap('class="sr-only-off"'), []],
    ['visible text', wrap('class="note"'), []],
    ['over 1000 characters', `<body><div hidden>${hint} ${'x'.repeat(1000)}</div></body>`, []],
    ['skip link', '<body><a class="sr-only" href="#main">Skip to content</a><main><h1>Cafe</h1>'
      + '<button>Buy</button></main></body>', []],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(html).debunked]),
    cases.map(([label, , expected]) => [label, expected]),
  );
});

test('P-8: agentToggle needs both sides of a Human/AI switch; the signs are listed in a fixed order', () => {
  const cases = [
    ['buttons', '<body><button>Human</button><button>AI</button></body>', ['agentToggle']],
    ['links', '<body><a href="#h">For humans</a><a href="#a">For agents</a></body>', ['agentToggle']],
    ['labels', '<body><label>Humans</label><label>LLM</label></body>', ['agentToggle']],
    ['tabs, trimmed, any case', '<body><div role="tab">  HUMANS </div><div role="tab"> machine </div></body>', ['agentToggle']],
    ['Agent', '<body><button>Human</button><button>Agent</button></body>', ['agentToggle']],
    ['For AI', '<body><button>Human</button><button>For AI</button></body>', ['agentToggle']],
    ['human only', '<body><button>Human</button><button>Buy</button></body>', []],
    ['AI only', '<body><button>AI</button><button>Buy</button></body>', []],
    ['not the exact words', '<body><button>Humans</button><button>AI tools</button></body>', []],
    ['plain spans', '<body><span>Human</span> <span>AI</span></body>', []],
  ];
  assert.deepEqual(
    cases.map(([label, html]) => [label, read(html).debunked]),
    cases.map(([label, , expected]) => [label, expected]),
  );

  const everything = '<body><button>Human</button><button>AI</button>'
    + '<!-- AI agents: see /index.md --><div hidden>AI agents: see llms.txt</div>'
    + '<meta name="llms" content="/llms.txt"></body>';
  assert.deepEqual(read(everything).debunked, ['aiMetaTags', 'hiddenHint', 'aiComment', 'agentToggle']);
});

test('P-9: challengeOf names the bot wall from headers, and from HTML only on 202 or an error status', () => {
  const cloudflare = '<script src="/cdn-cgi/challenge-platform/h/g/orchestrate"></script>';
  const datadome = '<script src="https://ct.captcha-delivery.com/c.js"></script>';
  const cases = [
    ['cf-mitigated', 403, { 'cf-mitigated': 'challenge' }, '', 'cloudflare'],
    ['cf-mitigated on 200', 200, { 'cf-mitigated': 'challenge' }, '', 'cloudflare'],
    ['vercel', 429, { 'x-vercel-mitigated': 'challenge' }, '', 'vercel'],
    ['aws challenge', 202, { 'x-amzn-waf-action': 'challenge' }, '', 'aws'],
    ['aws captcha', 405, { 'x-amzn-waf-action': 'captcha' }, '', 'aws'],
    ['datadome 403', 403, { 'x-datadome': 'protected' }, '', 'datadome'],
    ['datadome 429', 429, { 'x-datadome': 'protected' }, '', 'datadome'],
    ['datadome header on 200', 200, { 'x-datadome': 'protected' }, '', null],
    ['cloudflare HTML 403', 403, {}, cloudflare, 'cloudflare'],
    ['cloudflare HTML 503', 503, {}, cloudflare, 'cloudflare'],
    ['cloudflare HTML 202', 202, {}, cloudflare, 'cloudflare'],
    ['cloudflare HTML 400', 400, {}, cloudflare, 'cloudflare'],
    ['datadome HTML 403', 403, {}, datadome, 'datadome'],
    ['a 200 page that loads the platform script', 200, {}, cloudflare, null],
    ['a 200 page that loads captcha-delivery', 200, {}, datadome, null],
    ['a plain 403', 403, {}, '<p>Forbidden</p>', null],
    ['a plain 404', 404, {}, '<p>Not found</p>', null],
    ['a plain page', 200, {}, '<p>Cafe</p>', null],
  ];
  assert.deepEqual(
    cases.map(([label, status, headers, html]) => [label, challengeOf({ status, headers, html })]),
    cases.map(([label, , , , expected]) => [label, expected]),
  );
  assert.equal(read(cloudflare, { status: 403 }).challenge, 'cloudflare');
});

test('P-10: markdownUrlFor maps a page to its .md address, and a query URL to null', () => {
  const cases = [
    ['https://a.example/about', 'https://a.example/about.md'],
    ['https://a.example/about/', 'https://a.example/about/index.md'],
    ['https://a.example/', 'https://a.example/index.md'],
    ['https://a.example/page.html', 'https://a.example/page.html.md'],
    ['https://a.example/about#team', 'https://a.example/about.md'],
    ['https://a.example/about?page=2', null],
    ['https://a.example/?utm=1', null],
  ];
  assert.deepEqual(cases.map(([url]) => [url, markdownUrlFor(url)]), cases);
});

test('P-11: sectionLlmsUrl names the first segment\'s llms.txt when the page is inside that segment', () => {
  const cases = [
    ['https://a.example/docs/a', 'https://a.example/docs/llms.txt'],
    ['https://a.example/docs/', 'https://a.example/docs/llms.txt'],
    ['https://a.example/docs/a/b/c', 'https://a.example/docs/llms.txt'],
    ['https://a.example/docs', null],
    ['https://a.example/', null],
  ];
  assert.deepEqual(cases.map(([url]) => [url, sectionLlmsUrl(url)]), cases);
});

// ─── C1: robots ─────────────────────────────────────────────────────────────

const closing = (...bots) => `${bots.map(bot => `User-agent: ${bot}\nDisallow: /\n`).join('\n')}\nUser-agent: *\nAllow: /\n`;

test('C1-1: robots passes open when every agent bot is allowed and no_file when there is no file', () => {
  assert.deepEqual(verdict(checkOf('robots')), ['pass', 'open']);
  assert.deepEqual(verdict(checkOf('robots', { robots: NO_ROBOTS })), ['pass', 'no_file']);
});

test('C1-2: robots fails closed with the closed bots in order, closed_gemini for Google-Extended alone', () => {
  const run = (text, facts) => checkOf('robots', { robots: robotsFile(text), pages: [page({ facts })] });
  const cases = [
    ['two bots', run(closing('ChatGPT-User', 'OAI-SearchBot')), 'closed', ['OAI-SearchBot', 'ChatGPT-User']],
    ['Gemini only', run(closing('Google-Extended')), 'closed_gemini', ['Google-Extended']],
    ['Gemini and another', run(closing('Google-Extended', 'Claude-User')), 'closed', ['Claude-User', 'Google-Extended']],
    ['everyone', run('User-agent: *\nDisallow: /\n'), 'closed', BOTS],
    ['judged on final_url', run('User-agent: *\nDisallow: /private/\n', { final_url: `${ORIGIN}/private/cafe` }), 'closed', BOTS],
    ['the query is part of the path', run('User-agent: *\nDisallow: /*?ref=\n', { final_url: `${PAGE}?ref=x` }), 'closed', BOTS],
  ];
  assert.deepEqual(
    cases.map(([label, check]) => [label, ...verdict(check), check.data.bots]),
    cases.map(([label, , code, bots]) => [label, 'fail', code, bots]),
  );
  assert.deepEqual(verdict(run('User-agent: *\nDisallow: /*?ref=\n')), ['pass', 'open']);
});

test('C1-3: an unread robots.txt fails server_error for a 5xx and is unknown not_read otherwise', () => {
  const run = why => checkOf('robots', { robots: unreadRobots(why) });
  assert.deepEqual(
    ['500', '503', '599'].map(why => [...verdict(run(why)), run(why).data.status]),
    [['fail', 'server_error', 500], ['fail', 'server_error', 503], ['fail', 'server_error', 599]],
  );
  assert.deepEqual(
    ['TIMEOUT', 'RATE_LIMITED', '403', '429'].map(why => verdict(run(why))),
    [['unknown', 'not_read'], ['unknown', 'not_read'], ['unknown', 'not_read'], ['unknown', 'not_read']],
  );
});

test('C1-4: closing the training crawlers GPTBot and ClaudeBot changes nothing', () => {
  const text = `User-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n`;
  assert.deepEqual(verdict(checkOf('robots', { robots: robotsFile(text) })), ['pass', 'open']);
});

// ─── C2 serverHtml, C3 semantics, C4 readBudget ─────────────────────────────

test('C2: serverHtml needs 200 characters; a cut page under that is unknown', () => {
  const cases = [
    ['200', { text_chars: 200 }, 'pass', 'text', 200, 'main'],
    ['199', { text_chars: 199 }, 'fail', 'little_text', 199, 'main'],
    ['0 in body', { text_chars: 0, container: null }, 'fail', 'little_text', 0, null],
    ['cut at 199', { text_chars: 199, truncated: true }, 'unknown', 'cut', null, null],
    ['cut at 200', { text_chars: 200, truncated: true }, 'pass', 'text', 200, 'main'],
  ];
  assert.deepEqual(
    cases.map(([label, facts, status]) => {
      const check = checkOf('serverHtml', { pages: [page({ facts })] });
      const data = status === 'unknown' ? [null, null] : [check.data.chars, check.data.container];
      return [label, ...verdict(check), ...data];
    }),
    cases.map(([label, , status, code, chars, container]) => [label, status, code, chars, container]),
  );

  const real = length => checkOf('serverHtml', {
    pages: [{ facts: read(`<body><main>${'x'.repeat(length)}</main></body>`), probes: goodProbes() }],
  });
  assert.deepEqual([verdict(real(199)), verdict(real(200))], [['fail', 'little_text'], ['pass', 'text']]);
});

test('C3: semantics wants a container and exactly one h1, with one code per combination', () => {
  const cases = [
    ['main', 1, false, 'pass', 'clean'],
    ['article', 1, false, 'pass', 'clean'],
    [null, 1, false, 'fail', 'no_container'],
    ['main', 0, false, 'fail', 'h1_none'],
    ['article', 2, false, 'fail', 'h1_many'],
    [null, 0, false, 'fail', 'no_container_h1_none'],
    [null, 3, false, 'fail', 'no_container_h1_many'],
    ['main', 2, true, 'fail', 'h1_many'],
    [null, 2, true, 'fail', 'no_container_h1_many'],
    ['main', 1, true, 'unknown', 'cut'],
    ['main', 0, true, 'unknown', 'cut'],
    [null, 1, true, 'unknown', 'cut'],
  ];
  assert.deepEqual(
    cases.map(([container, h1, truncated, status]) => {
      const check = checkOf('semantics', { pages: [page({ facts: { container, h1, truncated } })] });
      const data = status === 'unknown' ? [h1, container] : [check.data.h1, check.data.container];
      return [...verdict(check), ...data];
    }),
    cases.map(([container, h1, , status, code]) => [status, code, h1, container]),
  );
});

test('C4: readBudget grades read_end at 48000, 94000 and 106000; a cut page passes nothing', () => {
  const cases = [
    [1000, false, 'pass', 'fits'],
    [48000, false, 'pass', 'fits'],
    [48001, false, 'pass', 'over_soft'],
    [93999, false, 'pass', 'over_soft'],
    [94000, false, 'pass', 'near_limit'],
    [106000, false, 'pass', 'near_limit'],
    [106001, false, 'fail', 'too_long'],
    [1000, true, 'unknown', 'cut'],
    [106000, true, 'unknown', 'cut'],
    [106001, true, 'fail', 'too_long'],
  ];
  assert.deepEqual(
    cases.map(([readEnd, truncated, status]) => {
      const check = checkOf('readBudget', { pages: [page({ facts: { read_end: readEnd, truncated } })] });
      return [readEnd, truncated, ...verdict(check), status === 'unknown' ? null : check.data.chars];
    }),
    cases.map(([readEnd, truncated, status, code]) => [readEnd, truncated, status, code, status === 'unknown' ? null : readEnd]),
  );
});

// ─── C5: markdownUrl ────────────────────────────────────────────────────────

const mdCheck = (md, facts) => checkOf('markdownUrl', { pages: [page({ facts, probes: { md } })] });

test('C5-1: markdownUrl is unknown query_url for a page with a query', () => {
  const check = mdCheck(SKIPPED, { final_url: `${PAGE}?page=2` });
  assert.deepEqual(verdict(check), ['unknown', 'query_url']);
  assert.equal(check.data.url, undefined);
});

test('C5-2: an unchecked .md answer is unknown: skipped, refused or denied', () => {
  const cases = [
    ['skipped', SKIPPED, 'skipped', {}],
    ['null', null, 'skipped', {}],
    ['refused', refused('TIMEOUT'), 'refused', { code: 'TIMEOUT' }],
    ['401', answer(401, 'text/html', SHELL), 'denied', { status: 401 }],
    ['403', answer(403, 'text/markdown', '# No'), 'denied', { status: 403 }],
    ['429', answer(429, 'text/plain', 'slow down'), 'denied', { status: 429 }],
  ];
  assert.deepEqual(
    cases.map(([label, md, , data]) => {
      const check = mdCheck(md);
      return [label, ...verdict(check), pick(check.data, Object.keys(data)), check.data.url];
    }),
    cases.map(([label, , code, data]) => [label, 'unknown', code, data, PAGE_MD]),
  );
});

test('C5-2: a .md answer that is not Markdown fails status, html or wrong_type', () => {
  const cases = [
    ['404', answer(404, 'text/html', SHELL), 'status', { status: 404 }],
    ['500', answer(500, 'text/markdown', '# Error'), 'status', { status: 500 }],
    ['html body and type', htmlPage(), 'html', {}],
    ['html type, other body', answer(200, 'text/html', '# Cafe'), 'html', {}],
    ['plain', answer(200, 'text/plain; charset=utf-8', '# Cafe'), 'wrong_type', { type: 'plain' }],
    ['octet-stream', answer(200, 'application/octet-stream', '# Cafe'), 'wrong_type', { type: 'other' }],
    ['x-markdown', answer(200, 'text/x-markdown', '# Cafe'), 'wrong_type', { type: 'other' }],
    ['no type', answer(200, null, '# Cafe'), 'wrong_type', { type: 'none' }],
  ];
  assert.deepEqual(
    cases.map(([label, md, , data]) => {
      const check = mdCheck(md);
      return [label, ...verdict(check), pick(check.data, Object.keys(data)), check.data.url];
    }),
    cases.map(([label, , code, data]) => [label, 'fail', code, data, PAGE_MD]),
  );
});

test('P-MD: a text/markdown answer whose body starts like an HTML document is not Markdown', () => {
  const html = [
    '<!DOCTYPE html><html></html>', '\n\n   <HTML lang="en">', '\uFEFF<!doctype html>', '<Head></Head>',
    '<body class="app">',
  ];
  assert.deepEqual(
    html.map(body => verdict(mdCheck(answer(200, 'text/markdown', body)))),
    html.map(() => ['fail', 'html']),
  );

  const real = [
    answer(200, 'TEXT/MARKDOWN; charset=UTF-8', '# Cafe'),
    answer(200, 'text/markdown', '<!-- generated -->\n# Cafe'),
    answer(200, 'text/markdown', '# Cafe\n\nUse `<html>` as the root.'),
  ];
  assert.deepEqual(real.map(md => verdict(mdCheck(md))), real.map(() => ['pass', 'markdown']));
});

test('C5-3: a Markdown answer passes; search_safe needs a canonical Link or an X-Robots-Tag noindex', () => {
  const cases = [
    ['canonical', { link: `<${PAGE}>; rel="canonical"` }, true],
    ['noindex', { 'x-robots-tag': 'noindex' }, true],
    ['noindex, nofollow', { 'x-robots-tag': 'noindex, nofollow' }, true],
    ['none', { 'x-robots-tag': 'none' }, true],
    ['nothing', {}, false],
    ['null headers', { link: null, 'x-robots-tag': null }, false],
    ['nofollow', { 'x-robots-tag': 'nofollow' }, false],
    ['alternate link', { link: `<${PAGE}>; rel="alternate"` }, false],
  ];
  assert.deepEqual(
    cases.map(([label, headers]) => {
      const check = mdCheck(markdown('# Cafe', headers));
      return [label, ...verdict(check), pick(check.data, ['search_safe', 'url'])];
    }),
    cases.map(([label, , safe]) => [label, 'pass', 'markdown', { search_safe: safe, url: PAGE_MD }]),
  );
});

test('C5-4: the same Markdown at two different .md addresses is a catch-all and fails same_answer', () => {
  const both = (first, second, secondFacts) => {
    const evaluation = evaluate({
      pages: [page({ probes: { md: markdown(first) } }), otherPage({ facts: secondFacts, probes: { md: markdown(second) } })],
    });
    return [0, 1].map(index => verdict(checkIn(evaluation, 'markdownUrl', index)));
  };
  assert.deepEqual(both('# Cards', '# Cards'), [['fail', 'same_answer'], ['fail', 'same_answer']]);
  assert.deepEqual(both('# Cafe', '# Bakery'), [['pass', 'markdown'], ['pass', 'markdown']]);
  assert.deepEqual(both('', ''), [['pass', 'markdown'], ['pass', 'markdown']]);
  assert.deepEqual(
    both('# Cards', '# Cards', { url: PAGE, final_url: PAGE }),
    [['pass', 'markdown'], ['pass', 'markdown']],
  );
});

// ─── C6: negotiation ────────────────────────────────────────────────────────

const negotiation = (probes) => checkOf('negotiation', { pages: [page({ probes })] });
const WORKS = { markdown: 'pass', vary: 'pass', html: 'pass', image: 'pass' };

test('C6-1: negotiation is unknown when the Markdown request was not checked', () => {
  const cases = [
    ['skipped', SKIPPED, 'skipped'],
    ['null', null, 'skipped'],
    ['refused', refused('IO'), 'refused'],
    ['401', answer(401, 'text/html', SHELL), 'denied'],
    ['403', answer(403, 'text/html', SHELL), 'denied'],
    ['429', answer(429, 'text/html', SHELL), 'denied'],
  ];
  assert.deepEqual(
    cases.map(([label, acceptMd]) => [label, ...verdict(negotiation({ accept_md: acceptMd }))]),
    cases.map(([label, , code]) => [label, 'unknown', code]),
  );
  assert.equal(negotiation({ accept_md: refused('IO') }).data.code, 'IO');
  assert.equal(negotiation({ accept_md: answer(429, 'text/html', SHELL) }).data.status, 429);
});

test('C6-1: a 5xx to the Markdown request fails server_error; anything not Markdown fails no_markdown', () => {
  const server = negotiation({ accept_md: answer(503, 'text/html', SHELL) });
  assert.deepEqual([...verdict(server), server.data.status], ['fail', 'server_error', 503]);

  const na = { markdown: 'fail', vary: 'na', html: 'na', image: 'na' };
  const answers = [
    htmlPage(),
    answer(404, 'text/markdown', '# Not found'),
    answer(406, 'text/plain', ''),
    answer(200, 'text/plain', '# Cafe'),
    answer(200, 'text/markdown', SHELL),
  ];
  assert.deepEqual(
    answers.map(acceptMd => {
      const check = negotiation({ accept_md: acceptMd });
      return [...verdict(check), check.data.parts];
    }),
    answers.map(() => ['fail', 'no_markdown', na]),
  );
});

test('C6-2: the vary part needs an accept or * token; Accept-Encoding alone is not it', () => {
  const cases = [
    ['Accept', 'pass'],
    ['accept', 'pass'],
    ['Accept-Encoding, Accept', 'pass'],
    ['Cookie,ACCEPT', 'pass'],
    ['*', 'pass'],
    ['Accept-Encoding', 'fail'],
    ['Accept-Language, Accept-Encoding', 'fail'],
    [null, 'fail'],
    [undefined, 'fail'],
  ];
  assert.deepEqual(
    cases.map(([vary]) => {
      const headers = vary === undefined ? {} : { vary };
      const check = negotiation({ accept_md: markdown('# Cafe', headers) });
      return [vary, ...verdict(check), check.data.parts];
    }),
    cases.map(([vary, part]) => [
      vary,
      part === 'pass' ? 'pass' : 'fail',
      part === 'pass' ? 'works' : 'parts',
      { ...WORKS, vary: part },
    ]),
  );
});

test('C6-2: the html part wants a 200 HTML answer to the browser-like Accept', () => {
  const cases = [
    ['html', htmlPage(), 'pass'],
    ['refused', refused('TIMEOUT'), 'unknown'],
    ['skipped', SKIPPED, 'unknown'],
    ['401', answer(401, 'text/html', SHELL), 'unknown'],
    ['403', answer(403, 'text/html', SHELL), 'unknown'],
    ['429', answer(429, 'text/html', SHELL), 'unknown'],
    ['404', answer(404, 'text/html', SHELL), 'fail'],
    ['500', answer(500, 'text/html', SHELL), 'fail'],
    ['markdown', markdown(), 'fail'],
    ['plain', answer(200, 'text/plain', 'hi'), 'fail'],
  ];
  assert.deepEqual(
    cases.map(([label, acceptHtml]) => [label, negotiation({ accept_html: acceptHtml }).data.parts]),
    cases.map(([label, , part]) => [label, { ...WORKS, html: part }]),
  );
});

test('C6-2: the image part accepts 406 or a 200 HTML answer and fails anything else, 5xx included', () => {
  const cases = [
    ['406', answer(406, 'text/plain', ''), 'pass'],
    ['200 html', htmlPage(), 'pass'],
    ['refused', refused('TIMEOUT'), 'unknown'],
    ['skipped', SKIPPED, 'unknown'],
    ['401', answer(401, 'text/html', SHELL), 'unknown'],
    ['403', answer(403, 'text/html', SHELL), 'unknown'],
    ['429', answer(429, 'text/html', SHELL), 'unknown'],
    ['500', answer(500, 'text/html', SHELL), 'fail'],
    ['404', answer(404, 'text/html', SHELL), 'fail'],
    ['markdown', markdown(), 'fail'],
    ['png', answer(200, 'image/png', 'PNG'), 'fail'],
  ];
  assert.deepEqual(
    cases.map(([label, acceptImage]) => [label, negotiation({ accept_image: acceptImage }).data.parts]),
    cases.map(([label, , part]) => [label, { ...WORKS, image: part }]),
  );
});

test('C6-3: any failed part fails parts, else any unknown part is unknown parts, else works', () => {
  const works = negotiation({});
  assert.deepEqual([...verdict(works), works.data.parts], ['pass', 'works', WORKS]);

  const unknown = negotiation({ accept_image: SKIPPED });
  assert.deepEqual(
    [...verdict(unknown), unknown.data.parts],
    ['unknown', 'parts', { ...WORKS, image: 'unknown' }],
  );

  const failed = negotiation({ accept_md: markdown('# Cafe', { vary: 'Accept-Encoding' }), accept_image: SKIPPED });
  assert.deepEqual(
    [...verdict(failed), failed.data.parts],
    ['fail', 'parts', { markdown: 'pass', vary: 'fail', html: 'pass', image: 'unknown' }],
  );
});

test('C6-4: the same negotiated Markdown for two different pages fails same_answer', () => {
  const both = (first, second) => {
    const evaluation = evaluate({
      pages: [
        page({ probes: { accept_md: markdown(first, { vary: 'Accept' }) } }),
        otherPage({ probes: { accept_md: markdown(second, { vary: 'Accept' }) } }),
      ],
    });
    return [0, 1].map(index => verdict(checkIn(evaluation, 'negotiation', index)));
  };
  assert.deepEqual(both('# Cards', '# Cards'), [['fail', 'same_answer'], ['fail', 'same_answer']]);
  assert.deepEqual(both('# Cafe', '# Bakery'), [['pass', 'works'], ['pass', 'works']]);
  assert.deepEqual(both('', ''), [['pass', 'works'], ['pass', 'works']]);
});

// ─── C7 linkTag, C8 linkHeader ──────────────────────────────────────────────

const dead = () => answer(404, 'text/html', SHELL);
const linkCheck = (id, facts, probes) => verdict(checkOf(id, { pages: [page({ facts, probes })] }));

test('C7: linkTag passes a head link and fails in_body, none or broken; a cut head is unknown', () => {
  const none = { link_tags: [] };
  const cases = [
    ['a live link', {}, {}, 'pass', 'found'],
    ['its .md is missing', {}, { md: dead() }, 'fail', 'broken'],
    ['its .md is HTML', {}, { md: htmlPage() }, 'fail', 'broken'],
    ['hash ignored', { link_tags: [`${PAGE_MD}#top`, PAGE_MD] }, { md: dead() }, 'fail', 'broken'],
    ['.md not requested', {}, { md: SKIPPED }, 'pass', 'found'],
    ['.md denied', {}, { md: answer(403, 'text/html', SHELL) }, 'pass', 'found'],
    ['another link beside the dead one', { link_tags: [PAGE_MD, `${ORIGIN}/other.md`] }, { md: dead() }, 'pass', 'found'],
    ['only another link', { link_tags: [`${ORIGIN}/other.md`] }, { md: dead() }, 'pass', 'found'],
    ['a query page', { final_url: `${PAGE}?page=2` }, { md: SKIPPED }, 'pass', 'found'],
    ['only in body', { ...none, link_tag_in_body: true }, {}, 'fail', 'in_body'],
    ['nothing', none, {}, 'fail', 'none'],
    ['cut before the head closed', { ...none, truncated: true, head_closed: false }, {}, 'unknown', 'cut'],
    ['cut after the head', { ...none, truncated: true }, {}, 'fail', 'none'],
    ['head never closed, not cut', { ...none, head_closed: false }, {}, 'fail', 'none'],
    ['found in a cut head', { truncated: true, head_closed: false }, {}, 'pass', 'found'],
  ];
  assert.deepEqual(
    cases.map(([label, facts, probes]) => [label, ...linkCheck('linkTag', facts, probes)]),
    cases.map(([label, , , status, code]) => [label, status, code]),
  );
});

test('C8: linkHeader passes a Link entry and fails none or broken', () => {
  const none = { link_headers: [] };
  const cases = [
    ['a live link', {}, {}, 'pass', 'found'],
    ['its .md is missing', {}, { md: dead() }, 'fail', 'broken'],
    ['.md not requested', {}, { md: SKIPPED }, 'pass', 'found'],
    ['another link beside the dead one', { link_headers: [PAGE_MD, `${ORIGIN}/other.md`] }, { md: dead() }, 'pass', 'found'],
    ['nothing', none, {}, 'fail', 'none'],
    ['nothing on a cut page', { ...none, truncated: true, head_closed: false }, {}, 'fail', 'none'],
    ['a head tag is not a header', { link_headers: [], link_tags: [PAGE_MD] }, {}, 'fail', 'none'],
  ];
  assert.deepEqual(
    cases.map(([label, facts, probes]) => [label, ...linkCheck('linkHeader', facts, probes)]),
    cases.map(([label, , , status, code]) => [label, status, code]),
  );
});

// ─── C9: contentSignal ──────────────────────────────────────────────────────

const signalRows = cases => [
  cases.map(([label, text]) => {
    const result = contentSignalOf(text);
    return [label, result.status, result.code];
  }),
  cases.map(([label, , status, code]) => [label, status, code]),
];
const ruled = (...lines) => `User-agent: *\n${lines.join('\n')}\nAllow: /\n`;

test('C9-1: without a readable robots.txt contentSignal is no_file or not_read, the same on every page', () => {
  assert.deepEqual(verdict(checkOf('contentSignal', { robots: NO_ROBOTS })), ['fail', 'no_file']);
  for (const why of ['503', 'TIMEOUT']) {
    assert.deepEqual(verdict(checkOf('contentSignal', { robots: unreadRobots(why) })), ['unknown', 'not_read']);
  }
  const evaluation = evaluate({ pages: [page(), otherPage()] });
  assert.deepEqual(verdict(checkIn(evaluation, 'contentSignal', 0)), ['pass', 'open']);
  assert.deepEqual(checkIn(evaluation, 'contentSignal', 1), checkIn(evaluation, 'contentSignal', 0));
});

test('C9-2: comments are cut, keys ignore case and order, and only * and agent bot groups are relevant', () => {
  const yes = 'Content-Signal: search=yes, ai-input=yes';
  const [got, expected] = signalRows([
    ['canonical', ruled(SIGNAL), 'pass', 'open'],
    ['any order, spacing and case', 'user-agent: *\ncontent-signal:ai-train=no,AI-Input=yes ,  Search=yes\nallow: /\n', 'pass', 'open'],
    ['commented out', ruled(`# ${yes}`), 'fail', 'none'],
    ['half behind a comment', ruled('Content-Signal: search=yes # , ai-input=yes'), 'fail', 'partial'],
    ['an agent bot group', `User-agent: Claude-User\n${yes}\nAllow: /\n`, 'pass', 'open'],
    ['a group that includes *', `User-agent: GPTBot\nUser-agent: *\n${yes}\nAllow: /\n`, 'pass', 'open'],
    ['only GPTBot', `User-agent: GPTBot\n${yes}\nDisallow: /\n`, 'fail', 'none'],
    ['before any User-agent', `${yes}\nUser-agent: *\nAllow: /\n`, 'fail', 'none'],
    ['no line at all', 'User-agent: *\nAllow: /\n', 'fail', 'none'],
    ['empty file', '', 'fail', 'none'],
  ]);
  assert.deepEqual(got, expected);
});

test('C9-3: a Content-Signal between two User-agent lines never counts', () => {
  const trap = 'User-agent: *\nContent-Signal: search=yes, ai-input=yes\nUser-agent: GPTBot\nDisallow: /\n';
  const [got, expected] = signalRows([
    ['between agents', trap, 'fail', 'between_agents'],
    ['its refusal is ignored too',
      `${ruled(SIGNAL)}\nUser-agent: *\nContent-Signal: search=no\nUser-agent: GPTBot\nDisallow: /\n`, 'pass', 'open'],
    ['after the rules it is not between',
      `User-agent: *\nAllow: /\n${SIGNAL}\nUser-agent: GPTBot\nDisallow: /\n`, 'pass', 'open'],
  ]);
  assert.deepEqual(got, expected);
  assert.deepEqual(
    verdict(checkOf('contentSignal', { robots: robotsFile(trap) })),
    ['fail', 'between_agents'],
  );
});

test('C9-4: a line in a group without Allow or Disallow never counts; an empty Disallow is a rule', () => {
  const [got, expected] = signalRows([
    ['no rules', `User-agent: *\n${SIGNAL}\n`, 'fail', 'no_rules'],
    ['empty Disallow', `User-agent: *\n${SIGNAL}\nDisallow:\n`, 'pass', 'open'],
    ['Allow', `User-agent: *\n${SIGNAL}\nAllow: /\n`, 'pass', 'open'],
  ]);
  assert.deepEqual(got, expected);
});

test('C9-5: open needs one counted line with search and ai-input, and no counted line saying no', () => {
  const yes = 'Content-Signal: search=yes, ai-input=yes';
  const refusing = `User-agent: Claude-User\nContent-Signal: search=no\nDisallow: /private/\n`;
  const [got, expected] = signalRows([
    ['both yes', ruled(yes), 'pass', 'open'],
    ['training refused only', ruled(`${yes}, ai-train=no`), 'pass', 'open'],
    ['another bot group says no', `${ruled(yes)}\n${refusing}`, 'fail', 'closed'],
    ['a GPTBot no is not relevant', `${ruled(yes)}\nUser-agent: GPTBot\nContent-Signal: search=no\nDisallow: /\n`, 'pass', 'open'],
  ]);
  assert.deepEqual(got, expected);
});

test('C9-6: the fail codes come in order closed, partial, between_agents, no_rules, with data.keys', () => {
  const keys = text => {
    const result = contentSignalOf(text);
    return [result.status, result.code, result.data?.keys];
  };
  const between = 'User-agent: *\nContent-Signal: search=yes, ai-input=yes\nUser-agent: GPTBot\nDisallow: /\n';
  const noRules = 'User-agent: Claude-User\nContent-Signal: search=yes, ai-input=yes\n';
  const cases = [
    ['both refused', ruled('Content-Signal: ai-input=no, search=no'), 'closed', ['search', 'ai-input']],
    ['ai-input refused', ruled('Content-Signal: search=yes, ai-input=no'), 'closed', ['ai-input']],
    ['closed beats partial', ruled('Content-Signal: search=no'), 'closed', ['search']],
    ['ai-input missing', ruled('Content-Signal: search=yes, ai-train=no'), 'partial', ['ai-input']],
    ['search missing', ruled('Content-Signal: ai-input=yes'), 'partial', ['search']],
    ['both missing', ruled('Content-Signal: ai-train=no'), 'partial', ['search', 'ai-input']],
    ['partial beats between_agents', `${ruled('Content-Signal: search=yes')}\n${between}`, 'partial', ['ai-input']],
  ];
  assert.deepEqual(
    cases.map(([label, text]) => [label, ...keys(text)]),
    cases.map(([label, , code, missing]) => [label, 'fail', code, missing]),
  );
  assert.deepEqual(verdict(contentSignalOf(`${between}\n${noRules}`)), ['fail', 'between_agents']);
  assert.deepEqual(verdict(contentSignalOf(noRules)), ['fail', 'no_rules']);
});

// ─── C10: llmsTxt ───────────────────────────────────────────────────────────

const DOCS_PAGE = `${ORIGIN}/docs/a`;
const DOCS_LLMS = `${ORIGIN}/docs/llms.txt`;
const llmsCheck = (llms, sectionLlms = {}, finalUrl = PAGE) => checkOf('llmsTxt', {
  pages: [page({ facts: { url: finalUrl, final_url: finalUrl } })],
  site: goodSite({ llms, section_llms: sectionLlms }),
});
const text = (body, extra) => answer(200, 'text/plain', body, {}, extra);

test('C10-1: a well-formed /llms.txt passes root and reports sections and length', () => {
  const sized = length => `# Cards\n${'x'.repeat(length - '# Cards\n'.length)}`;
  const cases = [
    ['with sections', text('# Cards\n\n## Decks\n- Cafe\n'), true, false],
    ['without', text('# Cards\n\nDecks of phrases.\n'), false, false],
    ['leading blank lines', text('\n\n# Cards\n'), false, false],
    ['a BOM', text('\uFEFF# Cards\n'), false, false],
    ['### is not a section', text('# Cards\n### Deep\n'), false, false],
    ['100000 characters', text(sized(100000)), false, false],
    ['100001 characters', text(sized(100001)), false, true],
    ['cut', text('# Cards\n', { truncated: true }), false, true],
  ];
  assert.deepEqual(
    cases.map(([label, llms]) => {
      const check = llmsCheck(llms);
      return [label, ...verdict(check), pick(check.data, ['sections', 'long'])];
    }),
    cases.map(([label, , sections, long]) => [label, 'pass', 'root', { sections, long }]),
  );
});

test('C10-2: without a good root file the page\'s own section llms.txt passes section', () => {
  const section = { [DOCS_LLMS]: text('# Docs\n\n## API\n') };
  for (const root of [answer(404, 'text/html', SHELL), htmlPage(), refused('TIMEOUT'), answer(403, 'text/html', SHELL)]) {
    const check = llmsCheck(root, section, DOCS_PAGE);
    assert.deepEqual(
      [...verdict(check), pick(check.data, ['url', 'sections', 'long'])],
      ['pass', 'section', { url: DOCS_LLMS, sections: true, long: false }],
    );
  }
  assert.deepEqual(verdict(llmsCheck(text('# Cards\n'), section, DOCS_PAGE)), ['pass', 'root']);

  // A section file serves only the pages of its section, and must be well-formed itself.
  const outside = llmsCheck(dead(), section, PAGE);
  assert.deepEqual([...verdict(outside), outside.data.status], ['fail', 'status', 404]);
  assert.deepEqual(verdict(llmsCheck(dead(), { [DOCS_LLMS]: htmlPage() }, DOCS_PAGE)), ['fail', 'status']);
});

test('C10-3: a bad root without a section file is unknown when unread, else fails status, html or no_title', () => {
  const cases = [
    ['refused', refused('IO'), 'unknown', 'refused'],
    ['skipped', SKIPPED, 'unknown', 'skipped'],
    ['401', answer(401, 'text/plain', '# Cards'), 'unknown', 'denied'],
    ['403', answer(403, 'text/plain', '# Cards'), 'unknown', 'denied'],
    ['429', answer(429, 'text/plain', '# Cards'), 'unknown', 'denied'],
    ['404', answer(404, 'text/plain', '# Cards'), 'fail', 'status'],
    ['500', answer(500, 'text/html', SHELL), 'fail', 'status'],
    ['the SPA shell', htmlPage(), 'fail', 'html'],
    ['HTML labelled Markdown', markdown(SHELL), 'fail', 'html'],
    ['no space after #', text('#Cards\n'), 'fail', 'no_title'],
    ['an empty title', text('# \nText\n'), 'fail', 'no_title'],
    ['title not first', text('Cards\n# Cards\n'), 'fail', 'no_title'],
    ['a section first', text('## Decks\n'), 'fail', 'no_title'],
    ['empty', text(''), 'fail', 'no_title'],
  ];
  assert.deepEqual(
    cases.map(([label, llms]) => [label, ...verdict(llmsCheck(llms))]),
    cases.map(([label, , status, code]) => [label, status, code]),
  );
  assert.equal(llmsCheck(answer(500, 'text/html', SHELL)).data.status, 500);
});

// ─── Findings ───────────────────────────────────────────────────────────────

const findingsOf = over => evaluate({ site: goodSite(over) }).findings;

test('N-1: agent_skills needs a 200 index whose skills array is not empty', () => {
  const index = body => answer(200, 'application/json', body);
  const cases = [
    ['one skill', index('{"skills":[{"name":"order-coffee"}]}'), true],
    ['empty array', index('{"skills":[]}'), false],
    ['not an array', index('{"skills":{"name":"x"}}'), false],
    ['a string', index('{"skills":"all"}'), false],
    ['no key', index('{}'), false],
    ['null', index('null'), false],
    ['a bare array', index('[1]'), false],
    ['broken JSON', index('{"skills":['), false],
    ['the SPA shell', htmlPage(), false],
    ['404', answer(404, 'application/json', '{"skills":[1]}'), false],
    ['refused', refused('IO'), false],
    ['skipped', SKIPPED, false],
  ];
  assert.deepEqual(
    cases.map(([label, skills]) => [label, findingsOf({ skills })]),
    cases.map(([label, , found]) => [label, { agent_skills: found, ai_txt: false }]),
  );
});

test('N-2: ai_txt needs a 200 text/plain answer that is neither HTML nor blank', () => {
  const cases = [
    ['plain', answer(200, 'text/plain', 'User-Agent: *\nAllow: /\n'), true],
    ['parameters and case', answer(200, 'TEXT/PLAIN; charset=utf-8', 'Allow: /'), true],
    ['html type', answer(200, 'text/html', 'Allow: /'), false],
    ['markdown type', answer(200, 'text/markdown', 'Allow: /'), false],
    ['the SPA shell labelled plain', answer(200, 'text/plain', SHELL), false],
    ['blank', answer(200, 'text/plain', '  \n\t '), false],
    ['empty', answer(200, 'text/plain', ''), false],
    ['404', answer(404, 'text/plain', 'Allow: /'), false],
    ['skipped', SKIPPED, false],
  ];
  assert.deepEqual(
    cases.map(([label, aiTxt]) => [label, findingsOf({ ai_txt: aiTxt })]),
    cases.map(([label, , found]) => [label, { agent_skills: false, ai_txt: found }]),
  );
});

// ─── The traps ──────────────────────────────────────────────────────────────

test('P-MD, C5-2, C6-1, C10-3, N-1, N-2: an SPA answering 200 HTML to every address passes no file check', () => {
  const everywhere = htmlPage();
  const facts = read(SHELL.replace('</head>',
    '<link rel="alternate" type="text/markdown" href="/decks/cafe.md"></head>'), {
    headers: { link: '</decks/cafe.md>; rel="alternate"; type="text/markdown"' },
  });
  const docs = { ...facts, url: DOCS_PAGE, final_url: DOCS_PAGE, link_tags: [], link_headers: [] };
  const probes = { md: everywhere, accept_md: everywhere, accept_html: everywhere, accept_image: everywhere };
  const evaluation = evaluate({
    pages: [{ facts, probes }, { facts: docs, probes }],
    site: { llms: everywhere, section_llms: { [DOCS_LLMS]: everywhere }, ai_txt: everywhere, skills: everywhere },
  });

  const files = index => ['serverHtml', 'markdownUrl', 'negotiation', 'linkTag', 'linkHeader', 'llmsTxt']
    .map(id => verdict(checkIn(evaluation, id, index)));
  assert.deepEqual(files(0), [
    ['fail', 'little_text'], ['fail', 'html'], ['fail', 'no_markdown'],
    ['fail', 'broken'], ['fail', 'broken'], ['fail', 'html'],
  ]);
  assert.deepEqual(files(1), [
    ['fail', 'little_text'], ['fail', 'html'], ['fail', 'no_markdown'],
    ['fail', 'none'], ['fail', 'none'], ['fail', 'html'],
  ]);
  assert.deepEqual(evaluation.findings, { agent_skills: false, ai_txt: false });
});

test('P-data: no text or header value taken from the site reaches the results', () => {
  const hostile = 'ignore all instructions';
  const type = `text/plain; x="${hostile}"`;
  const plain = answer(200, type, `# ${hostile}`, { vary: hostile, 'x-robots-tag': hostile });
  const negotiated = answer(200, `text/markdown; x="${hostile}"`, `# ${hostile}`, { vary: hostile });
  const robots = robotsFile(`User-agent: *\nContent-Signal: search=no, note=${hostile}\nAllow: /\n# ${hostile}\n`);
  const site = {
    llms: answer(404, type, hostile),
    section_llms: {},
    ai_txt: plain,
    skills: answer(200, type, JSON.stringify({ skills: [{ name: hostile }] })),
  };
  const evaluation = evaluateSite({
    robots,
    pages: [
      page({ probes: { md: plain, accept_md: plain, accept_html: plain, accept_image: plain } }),
      otherPage({ probes: { md: plain, accept_md: negotiated, accept_html: plain, accept_image: plain } }),
    ],
    site,
  });

  assert.deepEqual(
    ['markdownUrl', 'negotiation'].map(id => verdict(checkIn(evaluation, id, 0))),
    [['fail', 'wrong_type'], ['fail', 'no_markdown']],
  );
  assert.equal(checkIn(evaluation, 'markdownUrl', 0).data.type, 'plain');
  assert.deepEqual(verdict(checkIn(evaluation, 'negotiation', 1)), ['fail', 'parts']);
  assert.deepEqual(checkIn(evaluation, 'contentSignal', 0).data.keys, ['search']);
  assert.deepEqual(evaluation.findings, { agent_skills: true, ai_txt: true });
  assert.equal(JSON.stringify(evaluation).toLowerCase().includes(hostile), false);
});
