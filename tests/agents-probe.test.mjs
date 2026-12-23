// The requests behind the agent checks — acceptance tests for scripts/lib/agents-probe.mjs
// (spec section R). Integration style: the REAL politeFetcher and fetchBounded over a
// scripted `{ transport, resolve }` seam that answers by full URL AND by the request's
// Accept header. PageFacts are plain literals. Every request is logged and the exact
// ordered list is asserted, because «what was never asked» is half of this contract.
// A suite-level live-fetch trap must stay unhit (the `after` hook).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { probeAgents, PROBE_TIMEOUT_MS, PROBE_BYTES, INDEX_BYTES } from '../scripts/lib/agents-probe.mjs';
import { politeFetcher } from '../scripts/lib/polite.mjs';

const liveFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};
after(() => {
  globalThis.fetch = liveFetch;
  assert.equal(trappedFetchCalls, 0, 'the suite made a live fetch');
});

const ORIGIN = 'https://cards.example.com';
const OTHER = 'https://other.example.net';
const PUBLIC_IP = '93.184.216.34';
const POLICY = Object.freeze({ production_origin: ORIGIN, allowed_path_prefixes: ['/'] });
const ROBOTS = Object.freeze({
  status: 'ok', why: null,
  text: 'User-agent: *\nContent-Signal: search=yes, ai-input=yes\nAllow: /\n',
});

const at = (path) => `${ORIGIN}${path}`;
const LLMS = at('/llms.txt');
const AI_TXT = at('/ai.txt');
const SKILLS = at('/.well-known/agent-skills/index.json');

// The four Accept headers a probe may send; `def` is what fetchBounded sends by itself.
const ACCEPT = {
  def: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  md: 'text/markdown',
  html: 'text/html, text/markdown;q=0.5',
  image: 'image/png',
};
const KIND = new Map(Object.entries(ACCEPT).map(([kind, value]) => [value, kind]));

// ─── Answers ───
const HTML = '<!doctype html><html><head><title>Example Cards</title></head><body><main><h1>Example Cards</h1></main></body></html>';
const htmlPage = (status = 200) => ({ status, body: HTML });
const markdown = (title, headers = {}) => ({ status: 200, content_type: 'text/markdown; charset=utf-8', body: `# ${title}\n\nStudy cards.\n`, headers });
const plain = (body) => ({ status: 200, content_type: 'text/plain; charset=utf-8', body });
const json = (value) => ({ status: 200, content_type: 'application/json', body: JSON.stringify(value) });
const missing = { status: 404, content_type: 'text/plain', body: 'not found' };
const redirect = (location, status = 302) => ({ status, body: '', headers: { location } });
const tooMany = { status: 429, body: 'Too Many Requests', headers: { 'retry-after': '1' } };
const LLMS_OK = plain('# Example Cards\n\n## Docs\n\n- [Start](/docs/start.md)\n');

// ─── The harness ───
// `script[url]` is `{ def, md, html, image }`; `fallback` answers what the script does
// not name (without it an unknown URL or Accept throws).
function harness(script, { fallback } = {}) {
  const clock = { now: 1_000_000 };
  const sleeps = [];
  const log = [];
  const calls = [];
  const transport = async (url, init) => {
    const accept = init.headers.Accept;
    log.push([url, accept]);
    const entry = script[url]?.[KIND.get(accept)] ?? fallback;
    if (entry === undefined) throw new Error(`no fixture for ${accept} ${url}`);
    const chunks = [new TextEncoder().encode(entry.body ?? '')];
    let index = 0;
    return {
      status: entry.status,
      headers: {
        get: (name) => {
          const lower = name.toLowerCase();
          if (lower === 'content-type') return entry.content_type ?? 'text/html; charset=utf-8';
          return entry.headers?.[lower] ?? null;
        },
      },
      body: {
        cancel: async () => {},
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.resolve(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
            return: async () => ({ done: true }),
          };
        },
      },
    };
  };
  const inner = politeFetcher({
    transport,
    resolve: async () => [PUBLIC_IP],
    polite: { now: () => clock.now, sleep: async (ms) => { sleeps.push(ms); clock.now += ms; } },
  });
  // The real fetcher, with every call and the policy it got written down.
  const net = {
    fetch: (url, policy) => { calls.push({ url, policy }); return inner.fetch(url, policy); },
    robots: (policy) => inner.robots(policy),
    get limited() { return inner.limited; },
  };
  return { net, log, calls, sleeps };
}

// PageFacts as the spec describes them: a page that passes every check read from HTML.
function facts(path, over = {}) {
  return {
    url: at(path), final_url: at(path), status: 200, truncated: false, challenge: null,
    container: 'main', text_chars: 800, h1: 1, read_end: 5000,
    link_tags: [], link_tag_in_body: false, head_closed: true, link_headers: [],
    opt_out: null, debunked: [], ...over,
  };
}

const run = (net, pages, policy = POLICY) => probeAgents({ net, policy, robots: ROBOTS, pages });
const check = (out, index, id) => out.pages[index]?.checks.find((c) => c.id === id);
const verdict = (out, index, id) => {
  const found = check(out, index, id);
  return found === undefined ? undefined : [found.status, found.code];
};
const NO_FINDINGS = { agent_skills: false, ai_txt: false };

// ─── R-1: what is asked about a page ───

test('R-1: each page is asked for its .md address, then as Markdown, then with the HTML and image Accept headers', async () => {
  const canonical = { link: `<${at('/')}>; rel="canonical"` };
  const h = harness({
    [at('/index.md')]: { def: markdown('Home file', canonical) },
    [at('/')]: { md: markdown('Home negotiated', { vary: 'Accept' }), html: htmlPage(), image: { status: 406, body: '' } },
    [at('/docs/start.md')]: { def: markdown('Start file') },
    [at('/docs/start')]: { md: markdown('Start negotiated', { vary: 'Accept-Encoding, Accept' }), html: htmlPage(), image: htmlPage() },
    [LLMS]: { def: LLMS_OK },
    [AI_TXT]: { def: plain('User-agent: *\n') },
    [SKILLS]: { def: json({ skills: [{ name: 'study' }] }) },
  });
  const out = await run(h.net, [facts('/'), facts('/docs/start')]);

  assert.deepEqual(h.log, [
    [at('/index.md'), ACCEPT.def],
    [at('/'), ACCEPT.md],
    [at('/'), ACCEPT.html],
    [at('/'), ACCEPT.image],
    [at('/docs/start.md'), ACCEPT.def],
    [at('/docs/start'), ACCEPT.md],
    [at('/docs/start'), ACCEPT.html],
    [at('/docs/start'), ACCEPT.image],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(out.requests, 11);
  assert.equal(out.limited, false);
  assert.deepEqual(out.findings, { agent_skills: true, ai_txt: true });
  assert.deepEqual(out.pages.map((p) => p.url), [at('/'), at('/docs/start')]);
  assert.deepEqual(verdict(out, 0, 'markdownUrl'), ['pass', 'markdown']);
  assert.equal(check(out, 0, 'markdownUrl').data.url, at('/index.md'));
  assert.equal(check(out, 0, 'markdownUrl').data.search_safe, true, 'the captured Link header reaches the check');
  assert.equal(check(out, 1, 'markdownUrl').data.search_safe, false);
  assert.deepEqual(verdict(out, 1, 'negotiation'), ['pass', 'works']);
  assert.deepEqual(check(out, 1, 'negotiation').data.parts, { markdown: 'pass', vary: 'pass', html: 'pass', image: 'pass' });
  assert.deepEqual(verdict(out, 1, 'llmsTxt'), ['pass', 'root']);
});

test('R-1: the HTML and image requests are made only when the Markdown Accept brought real Markdown', async () => {
  const notMarkdown = {
    '/html-as-markdown': { status: 200, content_type: 'text/markdown', body: `\uFEFF  \n${HTML}` },
    '/plain-type': { status: 200, content_type: 'text/plain', body: '# Looks like Markdown\n' },
    '/not-found': { status: 404, content_type: 'text/markdown', body: '# Not found\n' },
  };
  const script = {
    [LLMS]: { def: LLMS_OK },
    [AI_TXT]: { def: missing },
    [SKILLS]: { def: missing },
    [at('/real')]: {
      md: { status: 200, content_type: 'Text/Markdown; Charset=UTF-8', body: '# Real\n' },
      html: htmlPage(), image: htmlPage(),
    },
    [at('/real.md')]: { def: missing },
  };
  for (const [path, answer] of Object.entries(notMarkdown)) {
    script[at(path)] = { md: answer };
    script[at(`${path}.md`)] = { def: missing };
  }
  const h = harness(script);
  const out = await run(h.net, [...Object.keys(notMarkdown), '/real'].map((path) => facts(path)));

  assert.deepEqual(h.log, [
    [at('/html-as-markdown.md'), ACCEPT.def],
    [at('/html-as-markdown'), ACCEPT.md],
    [at('/plain-type.md'), ACCEPT.def],
    [at('/plain-type'), ACCEPT.md],
    [at('/not-found.md'), ACCEPT.def],
    [at('/not-found'), ACCEPT.md],
    [at('/real.md'), ACCEPT.def],
    [at('/real'), ACCEPT.md],
    [at('/real'), ACCEPT.html],
    [at('/real'), ACCEPT.image],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.deepEqual(verdict(out, 0, 'negotiation'), ['fail', 'no_markdown']);
});

test('R-1: an SPA that answers 200 HTML to everything is never sent the HTML or image Accept', async () => {
  const h = harness({}, { fallback: htmlPage() });
  const out = await run(h.net, [facts('/about')]);

  assert.deepEqual(h.log, [
    [at('/about.md'), ACCEPT.def],
    [at('/about'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(out.requests, 5);
  assert.deepEqual(out.findings, NO_FINDINGS);
  assert.deepEqual(verdict(out, 0, 'markdownUrl'), ['fail', 'html']);
  assert.deepEqual(verdict(out, 0, 'negotiation'), ['fail', 'no_markdown']);
  assert.deepEqual(check(out, 0, 'negotiation').data.parts, { markdown: 'fail', vary: 'na', html: 'na', image: 'na' });
  assert.deepEqual(verdict(out, 0, 'llmsTxt'), ['fail', 'html']);
});

test('R-1: the final address is asked; a query page has no .md request and a challenged page no request', async () => {
  const h = harness({}, { fallback: missing });
  const out = await run(h.net, [
    facts('/old', { final_url: at('/new/') }),
    facts('/blocked', { challenge: 'cloudflare', status: 403 }),
    facts('/list?page=2'),
  ]);

  assert.deepEqual(h.log, [
    [at('/new/index.md'), ACCEPT.def],
    [at('/new/'), ACCEPT.md],
    [at('/list?page=2'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [at('/new/llms.txt'), ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(out.requests, 7);
  assert.equal(out.pages.length, 3);
  assert.equal(out.pages[1].state, 'challenged');
  assert.equal(out.pages[1].score, null);
  assert.deepEqual(out.pages[1].checks.map((c) => c.status), Array(10).fill('unknown'));
  assert.deepEqual(verdict(out, 2, 'markdownUrl'), ['unknown', 'query_url']);
});

// ─── R-2: what is asked once for the site ───

test('R-2: after the pages come llms.txt, each distinct section file, ai.txt and the skills index', async () => {
  const h = harness({}, { fallback: missing });
  const out = await run(h.net, [facts('/docs/a'), facts('/guides/b'), facts('/docs/c'), facts('/')]);

  assert.deepEqual(h.log, [
    [at('/docs/a.md'), ACCEPT.def],
    [at('/docs/a'), ACCEPT.md],
    [at('/guides/b.md'), ACCEPT.def],
    [at('/guides/b'), ACCEPT.md],
    [at('/docs/c.md'), ACCEPT.def],
    [at('/docs/c'), ACCEPT.md],
    [at('/index.md'), ACCEPT.def],
    [at('/'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [at('/docs/llms.txt'), ACCEPT.def],
    [at('/guides/llms.txt'), ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(out.requests, 13);
  assert.deepEqual(verdict(out, 0, 'llmsTxt'), ['fail', 'status']);
});

test('R-2: two pages of one section share one section llms.txt request', async () => {
  const section = at('/docs/llms.txt');
  const h = harness({ [section]: { def: LLMS_OK } }, { fallback: missing });
  const out = await run(h.net, [facts('/docs/a'), facts('/docs/b')]);

  assert.deepEqual(h.log.filter(([url]) => url.endsWith('/llms.txt')), [[LLMS, ACCEPT.def], [section, ACCEPT.def]]);
  assert.equal(out.requests, 8);
  for (const index of [0, 1]) {
    assert.deepEqual(verdict(out, index, 'llmsTxt'), ['pass', 'section']);
    assert.equal(check(out, index, 'llmsTxt').data.url, section);
  }
});

test('R-2: a well-formed root llms.txt stops the section requests; a titleless one does not', async () => {
  const good = harness({ [LLMS]: { def: plain('\uFEFF\n# Example Cards\n') } }, { fallback: missing });
  const first = await run(good.net, [facts('/docs/a')]);
  assert.deepEqual(good.log, [
    [at('/docs/a.md'), ACCEPT.def],
    [at('/docs/a'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.deepEqual(verdict(first, 0, 'llmsTxt'), ['pass', 'root']);

  const titleless = harness({ [LLMS]: { def: plain('Example Cards\n') } }, { fallback: missing });
  const second = await run(titleless.net, [facts('/docs/a')]);
  assert.deepEqual(titleless.log.slice(2), [
    [LLMS, ACCEPT.def],
    [at('/docs/llms.txt'), ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.deepEqual(verdict(second, 0, 'llmsTxt'), ['fail', 'no_title']);
});

test('R-2: a challenged page\'s section file is not requested', async () => {
  const h = harness({}, { fallback: missing });
  const out = await run(h.net, [facts('/about'), facts('/guides/b', { challenge: 'vercel', status: 429 })]);

  assert.deepEqual(h.log, [
    [at('/about.md'), ACCEPT.def],
    [at('/about'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(out.requests, 5);
});

test('R-2: with only challenged pages, or none, nothing is requested and both findings are false', async () => {
  for (const pages of [[facts('/docs/a', { challenge: 'datadome', status: 403 })], []]) {
    const h = harness({}, { fallback: LLMS_OK });
    const out = await run(h.net, pages);
    assert.deepEqual(h.log, []);
    assert.equal(out.requests, 0);
    assert.equal(out.limited, false);
    assert.deepEqual(out.findings, NO_FINDINGS);
    assert.equal(out.pages.length, pages.length);
  }
});

// ─── R-3: the policy of every request ───

test('R-3: every request keeps the policy and sets pin_origin, the timeout, the body cap and the captured headers', async () => {
  const h = harness({
    [at('/docs/a')]: { md: markdown('A'), html: htmlPage(), image: htmlPage() },
  }, { fallback: missing });
  const policy = { production_origin: ORIGIN, allowed_path_prefixes: ['/'], max_redirects: 2, timeout_ms: 20_000, max_body_bytes: 2_000_000 };
  const before = structuredClone(policy);
  await run(h.net, [facts('/docs/a')], policy);

  const sent = h.calls.map(({ url, policy: { accept, ...rest } }) => ({ url, accept, rest }));
  const expected = (url, accept, maxBody) => ({
    url,
    accept,
    rest: {
      ...before, pin_origin: ORIGIN, timeout_ms: 5000, max_body_bytes: maxBody,
      capture_headers: ['link', 'vary', 'x-robots-tag'],
    },
  });
  assert.deepEqual(sent, [
    expected(at('/docs/a.md'), undefined, 65536),
    expected(at('/docs/a'), ACCEPT.md, 65536),
    expected(at('/docs/a'), ACCEPT.html, 65536),
    expected(at('/docs/a'), ACCEPT.image, 65536),
    expected(LLMS, undefined, 524288),
    expected(at('/docs/llms.txt'), undefined, 524288),
    expected(AI_TXT, undefined, 65536),
    expected(SKILLS, undefined, 524288),
  ]);
  assert.deepEqual(policy, before, 'the audit\'s page policy is not changed');
  assert.deepEqual([PROBE_TIMEOUT_MS, PROBE_BYTES, INDEX_BYTES], [5000, 65536, 524288]);
});

test('R-3: a probe that redirects to another origin is not followed there', async () => {
  const h = harness({
    [at('/about.md')]: { def: redirect(`${OTHER}/about.md`) },
    [`${OTHER}/about.md`]: { def: markdown('Elsewhere') },
  }, { fallback: missing });
  const out = await run(h.net, [facts('/about')]);

  assert.deepEqual(h.log, [
    [at('/about.md'), ACCEPT.def],
    [at('/about'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.deepEqual(verdict(out, 0, 'markdownUrl'), ['unknown', 'refused']);
  assert.equal(check(out, 0, 'markdownUrl').data.code, 'POLICY');
});

// ─── R-4: addresses taken from the page ───

test('R-4: addresses named by a link tag, a Link header or a canonical are never requested', async () => {
  const named = [at('/evil.md'), `${OTHER}/x.md`];
  const fromHeader = [at('/header-evil.md'), `${OTHER}/header-x.md`];
  const canonical = at('/canonical-elsewhere');
  const script = {
    [at('/about.md')]: { def: markdown('About', { link: `<${canonical}>; rel="canonical"` }) },
    [canonical]: { def: markdown('Canonical') },
  };
  for (const url of [...named, ...fromHeader]) script[url] = { def: markdown('Bait') };
  const h = harness(script, { fallback: missing });
  const out = await run(h.net, [facts('/about', { link_tags: named, link_headers: fromHeader })]);

  assert.deepEqual(h.log, [
    [at('/about.md'), ACCEPT.def],
    [at('/about'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(out.requests, 5);
  assert.deepEqual(verdict(out, 0, 'linkTag'), ['pass', 'found']);
  assert.deepEqual(verdict(out, 0, 'linkHeader'), ['pass', 'found']);
});

// ─── R-5: limits and failures ───

test('R-5: a second 429 stops every further request and leaves the rest unknown', async () => {
  const h = harness({
    [at('/about.md')]: { def: markdown('About') },
    [at('/about')]: { md: tooMany },
  }, { fallback: LLMS_OK });
  const out = await run(h.net, [facts('/about'), facts('/docs/a')]);

  assert.deepEqual(h.log, [
    [at('/about.md'), ACCEPT.def],
    [at('/about'), ACCEPT.md],
    [at('/about'), ACCEPT.md],
  ]);
  assert.deepEqual(h.sleeps, [1000]);
  assert.equal(out.limited, true);
  assert.equal(out.requests, 2);
  assert.deepEqual(out.findings, NO_FINDINGS);
  assert.deepEqual(verdict(out, 0, 'markdownUrl'), ['pass', 'markdown'], 'what was read before the limit stays');
  assert.deepEqual(verdict(out, 0, 'negotiation'), ['unknown', 'refused']);
  assert.equal(check(out, 0, 'negotiation').data.code, 'RATE_LIMITED');
  assert.deepEqual(verdict(out, 1, 'markdownUrl'), ['unknown', 'skipped']);
  assert.deepEqual(verdict(out, 1, 'negotiation'), ['unknown', 'skipped']);
  assert.equal(check(out, 0, 'llmsTxt').status, 'unknown');
  assert.equal(check(out, 1, 'llmsTxt').status, 'unknown');
});

test('R-5: a fetcher that is already limited gets zero requests', async () => {
  const h = harness({}, { fallback: tooMany });
  await h.net.fetch(at('/warm-up'), POLICY);
  assert.equal(h.net.limited, true, 'the fixture really limited the fetcher');
  h.log.length = 0;
  h.calls.length = 0;

  const out = await run(h.net, [facts('/about')]);

  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.log, []);
  assert.equal(out.requests, 0);
  assert.equal(out.limited, true);
  assert.deepEqual(out.findings, NO_FINDINGS);
  assert.deepEqual(out.pages[0]?.checks.map((c) => [c.id, c.status]), [
    ['robots', 'pass'], ['serverHtml', 'pass'], ['semantics', 'pass'], ['readBudget', 'pass'],
    ['markdownUrl', 'unknown'], ['negotiation', 'unknown'], ['linkTag', 'fail'], ['linkHeader', 'fail'],
    ['contentSignal', 'pass'], ['llmsTxt', 'unknown'],
  ]);
  const { score, known, unknown, first_failed: firstFailed } = out.pages[0];
  assert.deepEqual({ score, known, unknown, firstFailed }, { score: 5, known: 7, unknown: 3, firstFailed: 'linkTag' });
});

test('R-5: when the fetcher becomes limited between two requests, nothing more is asked', async () => {
  const seen = [];
  const net = {
    fetch: async (url) => {
      seen.push(url);
      return {
        outcome: 'ok', requested_url: url, final_url: url, status: 404, content_type: 'text/plain', x_robots_tag: null,
        headers: { link: null, vary: null, 'x-robots-tag': null },
        body: 'not found', body_bytes: 9, body_truncated: false, redirect_chain: [],
      };
    },
    get limited() { return seen.length >= 3; },
  };
  const out = await run(net, [facts('/about'), facts('/docs/a')]);

  assert.deepEqual(seen, [at('/about.md'), at('/about'), at('/docs/a.md')]);
  assert.equal(out.requests, 3);
  assert.equal(out.limited, true);
  assert.deepEqual(verdict(out, 1, 'markdownUrl'), ['fail', 'status']);
  assert.deepEqual(verdict(out, 1, 'negotiation'), ['unknown', 'skipped']);
});

test('R-5: a transport that throws makes the probes unknown and the run still ends', async () => {
  const h = harness({});
  const out = await run(h.net, [facts('/docs/a')]);

  assert.deepEqual(h.log, [
    [at('/docs/a.md'), ACCEPT.def],
    [at('/docs/a'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [at('/docs/llms.txt'), ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(out.requests, 6);
  assert.equal(out.limited, false);
  assert.deepEqual(out.findings, NO_FINDINGS);
  assert.deepEqual(verdict(out, 0, 'markdownUrl'), ['unknown', 'refused']);
  assert.equal(check(out, 0, 'markdownUrl').data.code, 'IO');
  assert.deepEqual(verdict(out, 0, 'negotiation'), ['unknown', 'refused']);
  assert.equal(check(out, 0, 'llmsTxt').status, 'unknown');
});

for (const [label, fail] of [
  ['throws synchronously', () => { throw new Error('boom'); }],
  ['rejects', () => Promise.reject(new Error('boom'))],
]) {
  test(`R-5: a net.fetch that ${label} counts as refused IO and never rejects probeAgents`, async () => {
    const seen = [];
    const net = { limited: false, fetch: (url) => { seen.push(url); return fail(); } };
    const out = await run(net, [facts('/docs/a')]);

    assert.deepEqual(seen, [at('/docs/a.md'), at('/docs/a'), LLMS, at('/docs/llms.txt'), AI_TXT, SKILLS]);
    assert.equal(out.requests, 6);
    assert.equal(out.limited, false);
    assert.deepEqual(out.findings, NO_FINDINGS);
    assert.deepEqual(verdict(out, 0, 'markdownUrl'), ['unknown', 'refused']);
    assert.equal(check(out, 0, 'markdownUrl').data.code, 'IO');
    assert.deepEqual(verdict(out, 0, 'negotiation'), ['unknown', 'refused']);
    assert.equal(check(out, 0, 'negotiation').data.code, 'IO');
  });
}

// ─── R-6: the count ───

test('R-6: requests counts the calls to net.fetch, not the hops or retries under them', async () => {
  const h = harness({
    [at('/about.md')]: { def: redirect('/about-v2.md', 301) },
    [at('/about-v2.md')]: { def: markdown('About') },
    [at('/about')]: { md: htmlPage() },
    [LLMS]: { def: LLMS_OK },
    [AI_TXT]: { def: missing },
    [SKILLS]: { def: missing },
  });
  const out = await run(h.net, [facts('/about')]);

  assert.deepEqual(h.log, [
    [at('/about.md'), ACCEPT.def],
    [at('/about-v2.md'), ACCEPT.def],
    [at('/about'), ACCEPT.md],
    [LLMS, ACCEPT.def],
    [AI_TXT, ACCEPT.def],
    [SKILLS, ACCEPT.def],
  ]);
  assert.equal(h.calls.length, 5);
  assert.equal(out.requests, 5);
});
