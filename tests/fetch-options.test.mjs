// The two optional policy fields of `fetchBounded` (spec section F): `accept`
// replaces the default Accept header, `capture_headers` returns chosen response
// headers of the final hop. Every test injects the transport and resolver seams,
// so there is no network. The helpers are a trimmed copy of the ones in
// fetch.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchBounded } from '../scripts/lib/fetch.mjs';
import { politeFetcher } from '../scripts/lib/polite.mjs';

// Every test injects both seams, so any live call is a bug.
globalThis.fetch = (...args) => {
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const ORIGIN = 'https://cards.example.com';
const PAGE = `${ORIGIN}/decks/cafe`;
const OLD_PAGE = `${ORIGIN}/decks/coffee`;
const PUBLIC_IP = '93.184.216.34';
const USER_AGENT_PINNED = 'seo-machine-audit/1.0';
const DEFAULT_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const POLICY = { production_origin: ORIGIN, allowed_path_prefixes: ['/decks/'] };

// The keys of an `ok` result before this feature.
const OK_KEYS = [
  'body', 'body_bytes', 'body_truncated', 'content_type', 'final_url', 'outcome',
  'redirect_chain', 'requested_url', 'status', 'x_robots_tag',
];

// `script` maps a URL to `{ status, location, headers, body }`; header names in
// `headers` are lowercase and `get` ignores case, as the real Headers does.
// `throwOn` names a header whose read throws.
function fixtureTransport(script, log) {
  return async (url, init) => {
    log.push({ url, headers: init.headers });
    const entry = script[url];
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
    const bytes = new TextEncoder().encode(entry.body ?? '');
    let sent = false;
    return {
      status: entry.status,
      headers: {
        get: name => {
          const lower = name.toLowerCase();
          if (lower === entry.throwOn) throw new Error('unreadable header');
          if (lower === 'location') return entry.location ?? null;
          return entry.headers?.[lower] ?? null;
        },
      },
      body: {
        cancel: async () => {},
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              if (sent) return { done: true };
              sent = true;
              return { done: false, value: bytes };
            },
            return: async () => ({ done: true }),
          };
        },
      },
    };
  };
}

const resolver = (seen = []) => async hostname => {
  seen.push(hostname);
  return [PUBLIC_IP];
};

const okScript = () => ({ [PAGE]: { status: 200, body: 'a deck', headers: { 'content-type': 'text/html' } } });

// One request against a fresh log.
async function run(policy, script = okScript(), url = PAGE) {
  const log = [];
  const resolved = [];
  const result = await fetchBounded(url, policy, { transport: fixtureTransport(script, log), resolve: resolver(resolved) });
  return { result, log, resolved };
}

const headersWith = accept => ({ 'User-Agent': USER_AGENT_PINNED, Accept: accept, 'Accept-Encoding': 'identity' });

test('F-1: policy.accept replaces the Accept header on every hop and leaves the others', async () => {
  const script = {
    [OLD_PAGE]: { status: 301, location: '/decks/cafe' },
    [PAGE]: { status: 200, body: '# Cafe' },
  };
  const { result, log } = await run({ ...POLICY, accept: 'text/markdown' }, script, OLD_PAGE);

  assert.equal(result.outcome, 'ok');
  assert.deepEqual(log.map(entry => [entry.url, entry.headers]), [
    [OLD_PAGE, headersWith('text/markdown')],
    [PAGE, headersWith('text/markdown')],
  ]);
});

test('F-2: policy.capture_headers adds the final hop\'s headers under lowercased names, null when absent', async () => {
  const script = {
    [OLD_PAGE]: {
      status: 301,
      location: '/decks/cafe',
      headers: { link: '</first-hop>', vary: 'first-hop', 'x-datadome': 'first-hop' },
    },
    [PAGE]: {
      status: 200,
      body: 'a deck',
      headers: { link: '</decks/cafe.md>; rel="alternate"', vary: 'Accept', 'x-robots-tag': 'noindex' },
    },
  };
  const { result } = await run(
    { ...POLICY, capture_headers: ['Link', 'VARY', 'x-robots-tag', 'X-Datadome'] }, script, OLD_PAGE,
  );

  assert.equal(result.outcome, 'ok');
  assert.deepEqual(result.headers, {
    link: '</decks/cafe.md>; rel="alternate"',
    vary: 'Accept',
    'x-robots-tag': 'noindex',
    'x-datadome': null,
  });
  assert.equal(result.x_robots_tag, 'noindex');
});

test('F-3: with neither field the ok result has today\'s keys and the default Accept is sent', async () => {
  // Control: the same request with the fields set differs, so the assertions
  // below cannot be satisfied by a fetcher that ignores both.
  const control = await run({ ...POLICY, accept: 'text/markdown', capture_headers: ['vary'] });
  assert.equal(control.log[0].headers.Accept, 'text/markdown');
  assert.deepEqual(Object.keys(control.result).sort(), [...OK_KEYS, 'headers'].sort());

  const { result, log } = await run(POLICY);
  assert.deepEqual(Object.keys(result).sort(), OK_KEYS);
  assert.deepEqual(log[0].headers, headersWith(DEFAULT_ACCEPT));
});

test('F-4: an unusable accept is refused FORMAT at /policy/accept before any request', async () => {
  const cases = [
    ['a number', 5],
    ['null', null],
    ['an array', ['text/markdown']],
    ['empty', ''],
    ['only spaces', '   '],
    ['CRLF', 'text/markdown\r\nX-Injected: 1'],
    ['LF', 'text/markdown\nX-Injected: 1'],
    ['CR', 'text/markdown\rX-Injected: 1'],
    ['trailing LF', 'text/markdown\n'],
  ];
  const got = [];
  for (const [label, accept] of cases) {
    const { result, log, resolved } = await run({ ...POLICY, accept });
    got.push([label, result.outcome, result.code, result.path, log.length, resolved.length]);
  }
  assert.deepEqual(got, cases.map(([label]) => [label, 'refused', 'FORMAT', '/policy/accept', 0, 0]));
});

test('F-5: an unusable capture_headers is refused FORMAT at /policy/capture_headers before any request', async () => {
  const cases = [
    ['a string', 'link'],
    ['an object', { link: true }],
    ['null', null],
    ['a number', 7],
    ['an empty name', ['']],
    ['a number inside', ['link', 5]],
    ['null inside', [null]],
    ['a space', ['link', 'bad name']],
    ['a colon', ['vary:']],
    ['an underscore', ['x_robots_tag']],
    ['CRLF', ['vary\r\n']],
    ['a non-ASCII letter', ['liné']],
  ];
  const got = [];
  for (const [label, capture_headers] of cases) {
    const { result, log, resolved } = await run({ ...POLICY, capture_headers });
    got.push([label, result.outcome, result.code, result.path, log.length, resolved.length]);
  }
  assert.deepEqual(got, cases.map(([label]) => [label, 'refused', 'FORMAT', '/policy/capture_headers', 0, 0]));

  // Every allowed character class passes.
  const { result } = await run({ ...POLICY, capture_headers: ['X-Amzn-Waf-Action', 'abc-09'] });
  assert.deepEqual(result.headers, { 'x-amzn-waf-action': null, 'abc-09': null });
});

test('F-6: a captured header whose read throws is refused IO at /transport', async () => {
  const script = () => ({ [PAGE]: { status: 200, body: 'a deck', throwOn: 'vary' } });

  const refused = await run({ ...POLICY, capture_headers: ['link', 'vary'] }, script());
  assert.deepEqual(
    [refused.result.outcome, refused.result.code, refused.result.path],
    ['refused', 'IO', '/transport'],
  );

  // The same response is fine when that header is not asked for.
  const fine = await run({ ...POLICY, capture_headers: ['link'] }, script());
  assert.equal(fine.result.outcome, 'ok');
  assert.deepEqual(fine.result.headers, { link: null });
});

test('F-1, F-2: politeFetcher().fetch passes accept and capture_headers through', async () => {
  const log = [];
  const script = { [PAGE]: { status: 200, body: '# Cafe', headers: { vary: 'Accept' } } };
  const net = politeFetcher({ transport: fixtureTransport(script, log), resolve: resolver() });

  const result = await net.fetch(PAGE, { ...POLICY, accept: 'text/markdown', capture_headers: ['Vary'] });

  assert.equal(result.outcome, 'ok');
  assert.equal(result.body, '# Cafe');
  assert.deepEqual(log.map(entry => entry.headers), [headersWith('text/markdown')]);
  assert.deepEqual(result.headers, { vary: 'Accept' });
});
