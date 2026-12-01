// The bounded fetcher: the pinned policy (authorization and SSRF
// on the initial URL and every hop), the limits (one deadline per call, the
// body cap, the redirect budget), the request shape, `fetchRobotsTxt` and the
// `AuditInput` assembly the audit consumes. Rows 1–12 inject a scripted
// transport/resolver — no network, no socket, no temp server, no clock/random
// read. `scripts/lib/fetch.mjs` is the module this suite pins.
//
// Rows 1–12 live here (ported from seo-machine
// `tests/acceptance/current/fetch.test.mjs`, tag `archive/v0-platform`); the
// `x_robots_tag` truth table is the additive block in `audit.test.mjs`. Row 13
// covers the `allow_loopback` local-preview mode: one arm runs the DEFAULT seams
// against a `node:http` server bound to 127.0.0.1 (a local socket only), the
// rest use the scripted seams.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { auditPage } from '../scripts/lib/audit.mjs';
import {
  FETCH_BODY_HARD_MAX_BYTES, FETCH_MAX_BODY_BYTES, FETCH_MAX_REDIRECTS, FETCH_REDIRECT_HARD_MAX,
  FETCH_TIMEOUT_MAX_MS, FETCH_TIMEOUT_MS, ROBOTS_MAX_BODY_BYTES, USER_AGENT,
  fetchBounded, fetchForAudit, fetchRobotsTxt,
} from '../scripts/lib/fetch.mjs';

// ─── The suite-level live-fetch trap ─────────────────
// Every row injects both seams; any live call is a bug. The trap stays
// installed for the life of the module (node --test gives each suite file its
// own process) and row 12 asserts it was never reached. The one deliberate
// exception is row 13's local-server arm, which restores the real fetch for
// the duration of a single loopback request and re-installs the trap after.
const liveFetch = globalThis.fetch;
let trappedFetchCalls = 0;
const fetchTrap = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};
globalThis.fetch = fetchTrap;

const ORIGIN = 'https://synthetic.example';
const PAGE = `${ORIGIN}/pt/decks/cafe`;
const EN_PAGE = `${ORIGIN}/en/decks/cafe`;
const ROBOTS_URL = `${ORIGIN}/robots.txt`;
const PUBLIC_IP = '93.184.216.34';
const ACCEPT_HEADER = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const USER_AGENT_PINNED = 'seo-machine-audit/1.0';

const POLICY = { production_origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] };
const FIXTURE_ORIGIN = 'http://localhost:8787';
const FIXTURE_POLICY = { production_origin: FIXTURE_ORIGIN, allowed_path_prefixes: ['/fixture/'], allow_local_fixtures: true };

const ROBOTS = 'User-agent: *\nAllow: /\n';
const ROBOTS_DISALLOW = 'User-agent: *\nDisallow: /pt/\n';

const byteLength = text => new TextEncoder().encode(text).length;

// The known-good page: its own canonical and its reciprocal hreflang pair, so
// the assembled `AuditInput` can be audited through the real audit engine.
const goodHtml = `<!doctype html><html lang="pt"><head><title>Ordering in a café</title>` +
  `<meta name="description" content="A usable deck for ordering coffee.">` +
  `<link rel="canonical" href="${PAGE}">` +
  `<link rel="alternate" hreflang="pt" href="${PAGE}">` +
  `<link rel="alternate" hreflang="en" href="${EN_PAGE}">` +
  `<script type="application/ld+json">{"@type":"Article"}</script></head>` +
  `<body><h1>Ordering in a café</h1><p>${'Um galão, por favor. '.repeat(12)}</p><a href="${ORIGIN}/pt/decks">Decks</a></body></html>`;

const soft404Html = `<html><body><h1>Page not found</h1><p>${'x'.repeat(250)}</p></body></html>`;

// ─── The scripted seams (the spike's fixture shapes) ────────────────────────

// `script` maps a URL to its entry: `status`, `location`, `content_type`,
// `x_robots_tag`, `chunks`/`body`, `pending` (the call never settles) and
// `pendingBody` (the read never yields). The entry records `cancelled` so a row
// can prove the reader or the hop was closed.
function fixtureTransport(script, log) {
  return async (url, init) => {
    log.push({ url, method: init.method, headers: init.headers });
    const entry = script[url];
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
    entry.requests = (entry.requests ?? 0) + 1;
    if (entry.pending === true) return new Promise(() => {});
    const chunks = (entry.chunks ?? [entry.body ?? '']).map(part => new TextEncoder().encode(part));
    let index = 0;
    return {
      status: entry.status,
      headers: {
        get: name => {
          const lower = name.toLowerCase();
          if (lower === 'location') return entry.location ?? null;
          if (lower === 'content-type') return entry.content_type ?? 'text/html; charset=utf-8';
          if (lower === 'x-robots-tag') return entry.x_robots_tag ?? null;
          return null;
        },
      },
      body: {
        cancel: async () => { entry.cancelled = true; },
        [Symbol.asyncIterator]() {
          return {
            next: () => (entry.pendingBody === true
              ? new Promise(() => {})
              : Promise.resolve(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true })),
            return: async () => { entry.cancelled = true; return { done: true }; },
          };
        },
      },
    };
  };
}

// An address map; `received` (when supplied) records the hostname argument, so
// a row can assert the resolver sees the bracket-stripped bare host.
function fixtureResolver(map, received) {
  return async hostname => {
    if (received !== undefined) received.push(hostname);
    if (!(hostname in map)) throw new Error(`no fixture address for ${hostname}`);
    return map[hostname];
  };
}

const publicResolver = () => fixtureResolver({ 'synthetic.example': [PUBLIC_IP] });
const okScript = () => ({ [PAGE]: { status: 200, body: goodHtml } });

// A refusal probe: an empty transport script (any fetch is a fixture miss and a
// test failure) with the log returned for the unfetched assertion.
async function probe(target, resolve, policy = POLICY) {
  const log = [];
  const script = {};
  const result = await fetchBounded(target, policy, { transport: fixtureTransport(script, log), resolve });
  return { result, log, script };
}

const findingOf = (report, check) => (report.findings ?? []).find(entry => entry.check === check) ?? null;
const statusOf = (report, check) => findingOf(report, check)?.status ?? null;

// ─── Row 1: the 200 GET and the pinned request shape ────────────────────────

test('row 1: a 200 GET returns the pinned FetchResult shape and exactly the pinned request headers', async () => {
  const script = okScript();
  const log = [];
  const result = await fetchBounded(PAGE, POLICY, { transport: fixtureTransport(script, log), resolve: publicResolver() });

  assert.equal(result.outcome, 'ok');
  assert.equal(result.requested_url, PAGE);
  assert.equal(result.final_url, PAGE);
  assert.equal(result.status, 200);
  assert.equal(result.content_type, 'text/html; charset=utf-8');
  assert.equal(result.x_robots_tag, null);
  assert.equal(result.body, goodHtml);
  assert.equal(result.body_bytes, byteLength(goodHtml));
  assert.equal(result.body_truncated, false);
  assert.deepEqual(result.redirect_chain, [{ url: PAGE, status: 200, location: null }]);
  assert.deepEqual(
    Object.keys(result).sort(),
    ['body', 'body_bytes', 'body_truncated', 'content_type', 'final_url', 'outcome', 'redirect_chain', 'requested_url', 'status', 'x_robots_tag'],
    'the ok FetchResult shape is pinned');

  assert.equal(log.length, 1, 'one hop, one transport call');
  assert.equal(log[0].url, PAGE);
  assert.equal(log[0].method, 'GET', 'GET only');
  assert.deepEqual(log[0].headers, { 'User-Agent': USER_AGENT, Accept: ACCEPT_HEADER, 'Accept-Encoding': 'identity' },
    'the request headers are exactly the pinned set');
  assert.equal(USER_AGENT, USER_AGENT_PINNED, 'the UA is the pinned non-spoofing one');
  const names = Object.keys(log[0].headers).map(name => name.toLowerCase());
  assert.deepEqual(names.filter(name => ['cookie', 'authorization', 'referer'].includes(name)), [],
    'no cookie, no auth, no referer');
});

// ─── Row 2: redirects ───────────────────────────────────────────────────────

test('row 2: a 301 → 302 → 200 chain records every hop and resolves the relative Location', async () => {
  const A = `${ORIGIN}/pt/decks/a`;
  const B = `${ORIGIN}/pt/decks/b`;
  const script = { [A]: { status: 301, location: B }, [B]: { status: 302, location: '/pt/decks/cafe' }, [PAGE]: { status: 200, body: goodHtml } };
  const log = [];
  const result = await fetchBounded(A, POLICY, { transport: fixtureTransport(script, log), resolve: publicResolver() });

  assert.equal(result.outcome, 'ok');
  assert.equal(result.requested_url, A);
  assert.equal(result.final_url, PAGE);
  assert.equal(result.status, 200);
  assert.equal(result.body, goodHtml);
  assert.deepEqual(result.redirect_chain, [
    { url: A, status: 301, location: B },
    { url: B, status: 302, location: '/pt/decks/cafe' },
    { url: PAGE, status: 200, location: null },
  ], 'every hop is recorded with its location and the relative Location resolved against the hop');
  assert.equal(log.length, 3, 'every hop fetched exactly once');
  assert.deepEqual(log.map(entry => entry.url), [A, B, PAGE]);
  assert.deepEqual(log.map(entry => entry.method), ['GET', 'GET', 'GET']);
});

// ─── Row 3: a disallowed redirect hop ───────────────────────────────────────

test('row 3: a redirect to a disallowed origin or path refuses POLICY and never fetches the hop', async () => {
  const A = `${ORIGIN}/pt/decks/a`;
  const foreign = 'https://evil.example/pt/decks/x';
  const foreignScript = { [A]: { status: 302, location: foreign }, [foreign]: { status: 200, body: 'never' } };
  const foreignLog = [];
  const foreignResult = await fetchBounded(A, POLICY, { transport: fixtureTransport(foreignScript, foreignLog), resolve: publicResolver() });
  assert.equal(foreignResult.outcome, 'refused');
  assert.equal(foreignResult.code, 'POLICY');
  assert.equal(foreignResult.path, '/url/origin');
  assert.equal(foreignResult.requested_url, A);
  assert.deepEqual(foreignResult.redirect_chain, [{ url: A, status: 302, location: foreign }], 'the chain stops at the refused hop');
  assert.equal(foreignLog.length, 1, 'the disallowed hop is never fetched');
  assert.equal(foreignScript[foreign].requests, undefined, 'the foreign origin was never called');

  const escape = `${ORIGIN}/s/private-token`;
  const escapeScript = { [A]: { status: 302, location: escape }, [escape]: { status: 200, body: 'never' } };
  const escapeLog = [];
  const escapeResult = await fetchBounded(A, POLICY, { transport: fixtureTransport(escapeScript, escapeLog), resolve: publicResolver() });
  assert.equal(escapeResult.outcome, 'refused');
  assert.equal(escapeResult.code, 'POLICY');
  assert.equal(escapeResult.path, '/url/path');
  assert.equal(escapeLog.length, 1, 'a redirect outside the allowed prefixes is refused unfetched');
});

// ─── Row 4: redirect limits and loops ───────────────────────────────────────

test('row 4: too many redirects and a redirect loop refuse LIMIT with the chain recorded to the refusal', async () => {
  const A = `${ORIGIN}/pt/decks/a`;
  const B = `${ORIGIN}/pt/decks/b`;

  const loopLog = [];
  const loop = await fetchBounded(A, POLICY, { transport: fixtureTransport({ [A]: { status: 302, location: B }, [B]: { status: 302, location: A } }, loopLog), resolve: publicResolver() });
  assert.equal(loop.outcome, 'refused');
  assert.equal(loop.code, 'LIMIT');
  assert.equal(loop.path, '/redirects');
  assert.equal(typeof loop.detail, 'string');
  assert.ok(loop.detail.length > 0, 'the loop refusal carries its reason');
  assert.equal(loopLog.length, 2, 'the loop is detected on the revisit, not fetched again');
  assert.deepEqual(loop.redirect_chain.map(hop => hop.url), [A, B]);

  const chain = {};
  for (let hop = 0; hop < 8; hop += 1) chain[`${ORIGIN}/pt/decks/h${hop}`] = { status: 302, location: `${ORIGIN}/pt/decks/h${hop + 1}` };
  chain[`${ORIGIN}/pt/decks/h8`] = { status: 200, body: 'x' };
  const overLog = [];
  const over = await fetchBounded(`${ORIGIN}/pt/decks/h0`, { ...POLICY, max_redirects: 2 }, { transport: fixtureTransport(chain, overLog), resolve: publicResolver() });
  assert.equal(over.outcome, 'refused');
  assert.equal(over.code, 'LIMIT');
  assert.equal(over.path, '/redirects');
  assert.equal(over.redirect_chain.length, 3, 'the chain holds max_redirects + 1 hops');
  assert.equal(overLog.length, 3, 'the hop past the budget is never fetched');

  // The default budget is the pinned 5 redirects.
  const defaultChain = {};
  for (let hop = 0; hop < 6; hop += 1) defaultChain[`${ORIGIN}/pt/decks/d${hop}`] = { status: 302, location: `${ORIGIN}/pt/decks/d${hop + 1}` };
  defaultChain[`${ORIGIN}/pt/decks/d6`] = { status: 200, body: 'x' };
  const defaultLog = [];
  const defaulted = await fetchBounded(`${ORIGIN}/pt/decks/d0`, POLICY, { transport: fixtureTransport(defaultChain, defaultLog), resolve: publicResolver() });
  assert.equal(defaulted.code, 'LIMIT');
  assert.equal(defaulted.redirect_chain.length, FETCH_MAX_REDIRECTS + 1, 'every 3xx hop inside the budget is recorded');
  assert.equal(defaultLog.length, 6);
});

// ─── Row 5: SSRF and the authorization rule ─────────────────────────────────

test('row 5: SSRF and authorization — the address classes, the fixture identity, the encoded separator and the recorded residuals', async () => {
  // Every non-public class the spec names, in its pinned spellings.
  for (const address of [
    '10.0.0.7', '192.168.1.10', '172.16.0.1', '100.64.0.1', '169.254.169.254',
    'fe80::1', 'fc00::1', 'fd00:ec2::254', '::1', '::', '0.0.0.0',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '2002:a00:1::', '2001:0:1::1',
    '224.0.0.1', '255.255.255.255', '192.0.2.1', '198.51.100.7', '203.0.113.9', '2001:db8::1',
  ]) {
    const arm = await probe(PAGE, fixtureResolver({ 'synthetic.example': [address] }));
    assert.equal(arm.result.outcome, 'refused', `${address} must refuse`);
    assert.equal(arm.result.code, 'POLICY', address);
    assert.equal(arm.result.path, '/resolve', address);
    assert.equal(arm.log.length, 0, `${address}: a non-public address never fetches the hop`);
  }

  // The empty list and the throwing resolver are IO /resolve, never a pass.
  const empty = await probe(PAGE, async () => []);
  assert.equal(empty.result.outcome, 'refused');
  assert.equal(empty.result.code, 'IO');
  assert.equal(empty.result.path, '/resolve', 'an empty address list is never a vacuous pass');
  const thrown = await probe(PAGE, async () => { throw new Error('dns'); });
  assert.equal(thrown.result.code, 'IO');
  assert.equal(thrown.result.path, '/resolve');

  // A resolver that never settles is TIMEOUT within the budget, never a hang.
  const hangStarted = Date.now();
  const watchdog = () => new Promise(resolve => setTimeout(() => resolve('watchdog'), 2000));
  const hang = await Promise.race([
    fetchBounded(PAGE, { ...POLICY, timeout_ms: 40 }, { transport: fixtureTransport({}, []), resolve: () => new Promise(() => {}) }),
    watchdog(),
  ]);
  assert.equal(hang.outcome, 'refused', 'the resolver deadline fired');
  assert.equal(hang.code, 'TIMEOUT');
  assert.ok(Date.now() - hangStarted < 500, 'the deadline bounds an unsettled resolver');

  // A private SECOND hop refuses before it is fetched.
  const A = `${ORIGIN}/pt/decks/a`;
  const hopLog = [];
  const secondHop = await fetchBounded(A, POLICY, {
    transport: fixtureTransport({ [A]: { status: 302, location: `${ORIGIN}/pt/decks/b` } }, hopLog),
    resolve: async hostname => (hostname === 'synthetic.example' && hopLog.length >= 1 ? ['192.168.1.10'] : [PUBLIC_IP]),
  });
  assert.equal(secondHop.outcome, 'refused');
  assert.equal(secondHop.code, 'POLICY');
  assert.equal(secondHop.path, '/resolve');
  assert.equal(hopLog.length, 1, 'the private second hop is never fetched');

  // Numeric hosts are canonicalized by the URL parser before the rule and then
  // fail the literal-host rule without any resolve.
  assert.equal(new URL('https://2130706433/pt/decks/x').hostname, '127.0.0.1', 'the parser canonicalizes the numeric host');
  assert.equal(new URL('https://[0:0:0:0:0:ffff:7f00:1]/').hostname, '[::ffff:7f00:1]', 'the parser canonicalizes the mapped literal');
  const numericReceived = [];
  const numericLog = [];
  const numeric = await fetchBounded('https://2130706433/pt/decks/x', POLICY, {
    transport: fixtureTransport({}, numericLog),
    resolve: fixtureResolver({ '127.0.0.1': ['127.0.0.1'] }, numericReceived),
  });
  assert.equal(numeric.outcome, 'refused');
  assert.equal(numeric.code, 'POLICY');
  assert.equal(numeric.path, '/url/host');
  assert.equal(numericLog.length, 0);
  assert.deepEqual(numericReceived, [], 'a literal host is refused before any resolve');

  // The fixture form: loopback http is authorized only at the policy's own host
  // and port, and the resolver receives the bare (bracket-stripped) host.
  const local = await fetchBounded(`${FIXTURE_ORIGIN}/fixture/page`, FIXTURE_POLICY, {
    transport: fixtureTransport({ [`${FIXTURE_ORIGIN}/fixture/page`]: { status: 200, body: 'local' } }, []),
    resolve: fixtureResolver({ localhost: ['127.0.0.1'] }),
  });
  assert.equal(local.outcome, 'ok');
  assert.equal(local.body, 'local');

  const v6Received = [];
  const v6 = await fetchBounded('http://[::1]:8787/fixture/page', FIXTURE_POLICY, {
    transport: fixtureTransport({ 'http://[::1]:8787/fixture/page': { status: 200, body: 'v6' } }, []),
    resolve: fixtureResolver({ '::1': ['::1'] }, v6Received),
  });
  assert.equal(v6.outcome, 'ok');
  assert.equal(v6.body, 'v6');
  assert.deepEqual(v6Received, ['::1'], 'the resolver receives the bare host');

  const publicFixture = await probe(`${FIXTURE_ORIGIN}/fixture/page`, fixtureResolver({ localhost: [PUBLIC_IP] }), FIXTURE_POLICY);
  assert.equal(publicFixture.result.code, 'POLICY', 'a fixture host resolving public is refused');

  const otherHost = await probe('http://evil.localhost:9200/fixture/page', fixtureResolver({ 'evil.localhost': ['127.0.0.1'] }), FIXTURE_POLICY);
  assert.equal(otherHost.result.code, 'POLICY', 'a second fixture host is never authorized');
  assert.equal(otherHost.log.length, 0);

  const otherPort = await probe('http://127.0.0.1:9200/fixture/page', fixtureResolver({ '127.0.0.1': ['127.0.0.1'] }), FIXTURE_POLICY);
  assert.equal(otherPort.result.code, 'POLICY');
  assert.equal(otherPort.result.path, '/url/port', 'a fixture host on another port is never authorized');

  // The non-fixture authorization arms.
  const httpArm = await probe(`http://${ORIGIN.slice('https://'.length)}/pt/decks/cafe`, publicResolver());
  assert.equal(httpArm.result.code, 'POLICY');
  assert.equal(httpArm.result.path, '/url/scheme', 'a non-fixture http target is refused');

  const portArm = await probe('https://synthetic.example:8443/pt/decks/x', publicResolver());
  assert.equal(portArm.result.code, 'POLICY');
  assert.equal(portArm.result.path, '/url/port');

  const credentials = await probe('https://user:pw@synthetic.example/pt/decks/x', publicResolver());
  assert.equal(credentials.result.code, 'POLICY');
  assert.equal(credentials.result.path, '/url/credentials');

  const foreign = await probe('https://other.example/pt/decks/x', fixtureResolver({ 'other.example': [PUBLIC_IP] }));
  assert.equal(foreign.result.code, 'POLICY');
  assert.equal(foreign.result.path, '/url/origin', 'a foreign origin is refused');

  const outside = await probe(`${ORIGIN}/s/private-token`, publicResolver());
  assert.equal(outside.result.code, 'POLICY');
  assert.equal(outside.result.path, '/url/path');

  // The policy origin is validated once, before anything is fetched.
  for (const origin of ['https://foo.test', 'https://93.184.216.34', 'https://synthetic.example.', 'http://synthetic.example', 'https://synthetic.example:8443', 'https://user:pw@synthetic.example', 'not a url']) {
    const fault = await probe(PAGE, publicResolver(), { ...POLICY, production_origin: origin });
    assert.equal(fault.result.outcome, 'refused', origin);
    assert.equal(fault.result.code, 'FORMAT', origin);
    assert.equal(fault.result.path, '/policy/production_origin', origin);
    assert.equal(fault.log.length, 0, `${origin}: a policy fault is validated before any fetch`);
  }

  // Encoded separators and dots: how a literal prefix could route outside the
  // allowlist on a server that decodes. Refused unfetched.
  for (const target of [
    `${ORIGIN}/pt/decks/x%2F..%2F..%2Fs/private`,
    `${ORIGIN}/pt/decks/x%2f..%2f..%2fs/private`,
    `${ORIGIN}/pt/decks/x%5c..%5cs/private`,
    `${ORIGIN}/pt/decks/%2e%2e/s`,
    `${ORIGIN}/pt/decks/%2E%2E/s`,
  ]) {
    const traversal = await probe(target, publicResolver());
    assert.equal(traversal.result.outcome, 'refused', target);
    assert.equal(traversal.result.code, 'POLICY', target);
    assert.equal(traversal.result.path, '/url/path', target);
    assert.equal(traversal.log.length, 0, `${target}: refused unfetched`);
  }

  // The recorded residuals: double-encoded separators
  // and overlong UTF-8 are NOT refused by the encoded-path rule — the pinned
  // behavior is a fetch, because the escape needs a server that decodes twice.
  for (const target of [`${ORIGIN}/pt/decks/x%252f..%252fs/private`, `${ORIGIN}/pt/decks/x%c0%afy`]) {
    const log = [];
    const residual = await fetchBounded(target, POLICY, { transport: fixtureTransport({ [target]: { status: 200, body: 'residual' } }, log), resolve: publicResolver() });
    assert.equal(residual.outcome, 'ok', `${target}: a recorded residual fetches`);
    assert.equal(residual.body, 'residual');
    assert.equal(log.length, 1);
  }

  // An encoded space is not a non-canonical separator: it still fetches.
  const spaceTarget = `${ORIGIN}/pt/decks/x%20y`;
  const spaceLog = [];
  const space = await fetchBounded(spaceTarget, POLICY, { transport: fixtureTransport({ [spaceTarget]: { status: 200, body: 'ok' } }, spaceLog), resolve: publicResolver() });
  assert.equal(space.outcome, 'ok');
  assert.equal(spaceLog.length, 1);
});

// ─── Row 6: the body cap ────────────────────────────────────────────────────

test('row 6: the body read caps at max_body_bytes, cancels the reader and reports the truncation', async () => {
  const cappedScript = { [PAGE]: { status: 200, chunks: ['a'.repeat(150), 'b'.repeat(150)] } };
  const capped = await fetchBounded(PAGE, { ...POLICY, max_body_bytes: 200 }, { transport: fixtureTransport(cappedScript, []), resolve: publicResolver() });
  assert.equal(capped.outcome, 'ok');
  assert.equal(capped.body_truncated, true);
  assert.equal(capped.body_bytes, 200, 'the byte count is the cap, never the stream total');
  assert.equal(capped.body, `${'a'.repeat(150)}${'b'.repeat(50)}`, 'the kept bytes are the prefix of the stream');
  assert.equal(cappedScript[PAGE].cancelled, true, 'the cap cancels the reader');

  const smallScript = { [PAGE]: { status: 200, chunks: ['a'.repeat(300)] } };
  const small = await fetchBounded(PAGE, POLICY, { transport: fixtureTransport(smallScript, []), resolve: publicResolver() });
  assert.equal(small.outcome, 'ok');
  assert.equal(small.body_truncated, false, 'a body under the cap is whole');
  assert.equal(small.body_bytes, 300);
  assert.equal(small.body, 'a'.repeat(300));
});

// ─── Row 7: the deadline and the policy overrides ───────────────────────────

test('row 7: one deadline per call covers resolve, transport and read; the overrides are integers validated before any fetch', async () => {
  const watchdog = () => new Promise(resolve => setTimeout(() => resolve('watchdog'), 2000));

  const pendingStarted = Date.now();
  const pendingScript = { [PAGE]: { status: 200, pending: true } };
  const pending = await Promise.race([
    fetchBounded(PAGE, { ...POLICY, timeout_ms: 40 }, { transport: fixtureTransport(pendingScript, []), resolve: publicResolver() }),
    watchdog(),
  ]);
  assert.equal(pending.outcome, 'refused', 'the transport deadline fired');
  assert.equal(pending.code, 'TIMEOUT');
  assert.equal(pending.path, '/timeout');
  assert.ok(Date.now() - pendingStarted < 500, 'a never-settling transport refuses TIMEOUT at the deadline');

  const stalledScript = { [PAGE]: { status: 200, pendingBody: true } };
  const stalled = await Promise.race([
    fetchBounded(PAGE, { ...POLICY, timeout_ms: 40 }, { transport: fixtureTransport(stalledScript, []), resolve: publicResolver() }),
    watchdog(),
  ]);
  assert.equal(stalled.outcome, 'refused', 'the read is covered by the same deadline');
  assert.equal(stalled.code, 'TIMEOUT');
  assert.equal(stalled.path, '/timeout');
  assert.equal(stalledScript[PAGE].cancelled, true, 'the deadline cancels the body reader');

  const atMax = await fetchBounded(PAGE, { ...POLICY, timeout_ms: FETCH_TIMEOUT_MAX_MS }, { transport: fixtureTransport({ [PAGE]: { status: 200, body: 'x' } }, []), resolve: publicResolver() });
  assert.equal(atMax.outcome, 'ok', 'the hard maximum itself is accepted');

  // Every non-integer (and every out-of-bound) override refuses FORMAT at its
  // own field path, for all three fields, before any clamping or fetch.
  for (const [field, path, values] of [
    ['timeout_ms', '/policy/timeout_ms', [0, -1, 12.5, Number.NaN, '5000', FETCH_TIMEOUT_MAX_MS + 1]],
    ['max_body_bytes', '/policy/max_body_bytes', [0, -1, 1.5, Number.NaN, '1024', FETCH_BODY_HARD_MAX_BYTES + 1]],
    ['max_redirects', '/policy/max_redirects', [-1, 0, 1.5, Number.NaN, '1', FETCH_REDIRECT_HARD_MAX + 1]],
  ]) {
    for (const value of values) {
      const log = [];
      const arm = await fetchBounded(PAGE, { ...POLICY, [field]: value }, { transport: fixtureTransport({ [PAGE]: { status: 200, body: 'x' } }, log), resolve: publicResolver() });
      assert.equal(arm.outcome, 'refused', `${field}=${String(value)}`);
      assert.equal(arm.code, 'FORMAT', `${field}=${String(value)}`);
      assert.equal(arm.path, path, `${field}=${String(value)}`);
      assert.equal(log.length, 0, `${field}=${String(value)}: validated before any fetch`);
    }
  }

  // `max_redirects: 0` is not a bypass; the smallest legal budget is 1.
  const oneHop = { [PAGE]: { status: 200, body: 'x' } };
  const minBudget = await fetchBounded(PAGE, { ...POLICY, max_redirects: 1 }, { transport: fixtureTransport(oneHop, []), resolve: publicResolver() });
  assert.equal(minBudget.outcome, 'ok');
  assert.equal(minBudget.status, 200);
});

// ─── Row 8: robots.txt ──────────────────────────────────────────────────────

test('row 8: fetchRobotsTxt — the status union, the robots cap, the pre-clamp validation and the path exemption', async () => {
  const okLog = [];
  const ok = await fetchRobotsTxt(POLICY, { transport: fixtureTransport({ [ROBOTS_URL]: { status: 200, body: ROBOTS, content_type: 'text/plain' } }, okLog), resolve: publicResolver() });
  assert.equal(ok.outcome, 'ok');
  assert.equal(ok.robots_txt, ROBOTS);
  assert.equal(ok.status, 200);
  assert.equal(ok.truncated, false);
  assert.deepEqual(Object.keys(ok).sort(), ['outcome', 'robots_txt', 'status', 'truncated'], 'the ok RobotsResult shape is pinned');
  assert.deepEqual(okLog.map(entry => entry.url), [ROBOTS_URL], 'the policy origin plus the exempt /robots.txt path');

  const missing = await fetchRobotsTxt(POLICY, { transport: fixtureTransport({ [ROBOTS_URL]: { status: 404, body: 'nope' } }, []), resolve: publicResolver() });
  assert.equal(missing.outcome, 'ok');
  assert.equal(missing.robots_txt, null, 'a 404 is absence, never fabricated text');
  assert.equal(missing.status, 404, 'the status is recorded');

  const error = await fetchRobotsTxt(POLICY, { transport: fixtureTransport({ [ROBOTS_URL]: { status: 500, body: 'boom' } }, []), resolve: publicResolver() });
  assert.equal(error.outcome, 'ok');
  assert.equal(error.robots_txt, null);
  assert.equal(error.status, 500);
  assert.equal(error.truncated, false);

  const capped = await fetchRobotsTxt({ ...POLICY, max_body_bytes: 1000 }, { transport: fixtureTransport({ [ROBOTS_URL]: { status: 200, body: 'a'.repeat(2000) } }, []), resolve: publicResolver() });
  assert.equal(capped.outcome, 'ok');
  assert.equal(capped.truncated, true);
  assert.equal(capped.robots_txt.length, 1000, 'a caller cap stricter than the robots cap wins');

  const robotsCap = await fetchRobotsTxt(POLICY, { transport: fixtureTransport({ [ROBOTS_URL]: { status: 200, body: 'a'.repeat(ROBOTS_MAX_BODY_BYTES + 100) } }, []), resolve: publicResolver() });
  assert.equal(robotsCap.outcome, 'ok');
  assert.equal(robotsCap.truncated, true);
  assert.equal(robotsCap.robots_txt.length, ROBOTS_MAX_BODY_BYTES, 'the robots cap bounds the default body cap');

  const fault = await fetchRobotsTxt({ ...POLICY, max_body_bytes: FETCH_BODY_HARD_MAX_BYTES + 1 }, { transport: fixtureTransport({}, []), resolve: publicResolver() });
  assert.equal(fault.outcome, 'refused');
  assert.equal(fault.code, 'FORMAT');
  assert.equal(fault.path, '/policy/max_body_bytes', 'the policy is validated before any clamping');

  // The refusal union under each of the three codes.
  const robotsTimeout = await fetchRobotsTxt({ ...POLICY, timeout_ms: 40 }, { transport: fixtureTransport({ [ROBOTS_URL]: { status: 200, pendingBody: true } }, []), resolve: publicResolver() });
  assert.equal(robotsTimeout.outcome, 'refused');
  assert.equal(robotsTimeout.code, 'TIMEOUT');
  assert.equal(robotsTimeout.path, '/timeout');

  const robotsPolicy = await fetchRobotsTxt(POLICY, { transport: fixtureTransport({}, []), resolve: fixtureResolver({ 'synthetic.example': ['10.0.0.7'] }) });
  assert.equal(robotsPolicy.outcome, 'refused');
  assert.equal(robotsPolicy.code, 'POLICY');
  assert.equal(robotsPolicy.path, '/resolve');

  const robotsIo = await fetchRobotsTxt(POLICY, { transport: async () => { throw new Error('boom'); }, resolve: publicResolver() });
  assert.equal(robotsIo.outcome, 'refused');
  assert.equal(robotsIo.code, 'IO');
  assert.equal(robotsIo.path, '/transport');
  assert.equal(typeof robotsIo.detail, 'string');
});

// ─── Row 9: the AuditInput assembly ─────────────────────────────────────────

test('row 9: fetchForAudit pairs the final URL with the audit and a robots refusal never fails the page', async () => {
  const script = { [PAGE]: { status: 200, body: goodHtml, content_type: 'text/html; charset=utf-8' }, [ROBOTS_URL]: { status: 200, body: ROBOTS, content_type: 'text/plain' } };
  const log = [];
  const assembled = await fetchForAudit(PAGE, POLICY, { transport: fixtureTransport(script, log), resolve: publicResolver() });
  assert.equal(assembled.outcome, 'ok');
  assert.deepEqual(Object.keys(assembled).sort(), ['fetch', 'input', 'outcome', 'robots'], 'the assembled union shape');
  assert.equal(assembled.input.url, PAGE);
  assert.equal(assembled.input.status, 200);
  assert.equal(assembled.input.html, goodHtml);
  assert.equal(assembled.input.rendered_html, null, 'no browser: the rendered capture is absent, never fabricated');
  assert.equal(assembled.input.robots_txt, ROBOTS);
  assert.equal(assembled.input.x_robots_tag, null);
  assert.equal(assembled.fetch.outcome, 'ok');
  assert.equal(assembled.fetch.requested_url, PAGE);
  assert.equal(assembled.fetch.final_url, PAGE);
  assert.equal(assembled.robots.outcome, 'ok');
  assert.equal(assembled.robots.status, 200);
  assert.deepEqual(log.map(entry => entry.url), [PAGE, ROBOTS_URL], 'the page is fetched before robots.txt');

  const report = auditPage(assembled.input);
  assert.equal(statusOf(report, 'status'), 'pass', 'the assembled input audits through the real engine');
  assert.equal(statusOf(report, 'canonical'), 'pass');

  const softScript = { [PAGE]: { status: 200, body: soft404Html }, [ROBOTS_URL]: { status: 404, body: '' } };
  const soft = await fetchForAudit(PAGE, POLICY, { transport: fixtureTransport(softScript, []), resolve: publicResolver() });
  assert.equal(soft.input.robots_txt, null);
  assert.equal(statusOf(auditPage({ ...soft.input, soft404: 'Page not found' }), 'status'), 'fail', 'a soft-404 body flows into the status check');

  // The 301 → 200 pairing: `input.url` is the FINAL url, so the page's own
  // canonical and its hreflang self-reference resolve against it.
  const A = `${ORIGIN}/pt/decks/a`;
  const redirectScript = { [A]: { status: 301, location: PAGE }, [PAGE]: { status: 200, body: goodHtml }, [ROBOTS_URL]: { status: 200, body: ROBOTS } };
  const redirected = await fetchForAudit(A, POLICY, { transport: fixtureTransport(redirectScript, []), resolve: publicResolver() });
  assert.equal(redirected.input.url, PAGE, 'the input carries the final URL');
  assert.equal(redirected.fetch.requested_url, A, 'the requested URL stays on the fetch result');
  const redirectedReport = auditPage({
    ...redirected.input, expected_canonical: PAGE, expected_locale: 'pt',
    locale_group: [{ locale: 'pt', url: PAGE }, { locale: 'en', url: EN_PAGE }],
  });
  assert.equal(statusOf(redirectedReport, 'canonical'), 'pass', 'the final-URL pairing passes the canonical check');
  assert.equal(statusOf(redirectedReport, 'hreflang'), 'pass', 'the hreflang self-reference pairs with the final URL');

  // A robots refusal surfaces on the robots union; the page stays ok.
  const robotsRefusal = await fetchForAudit(PAGE, { ...POLICY, timeout_ms: 40 }, {
    transport: fixtureTransport({ [PAGE]: { status: 200, body: goodHtml }, [ROBOTS_URL]: { status: 200, pendingBody: true } }, []),
    resolve: publicResolver(),
  });
  assert.equal(robotsRefusal.outcome, 'ok');
  assert.equal(robotsRefusal.robots.outcome, 'refused');
  assert.equal(robotsRefusal.robots.code, 'TIMEOUT');
  assert.equal(robotsRefusal.input.robots_txt, null, 'a robots refusal leaves the input null, never fabricated');

  // A page refusal returns the page refusal and never reads robots.txt.
  const refusalLog = [];
  const refusedPage = await fetchForAudit('https://evil.example/pt/decks/x', POLICY, { transport: fixtureTransport({}, refusalLog), resolve: publicResolver() });
  assert.equal(refusedPage.outcome, 'refused');
  assert.equal(refusedPage.code, 'POLICY');
  assert.equal(refusedPage.path, '/url/origin');
  assert.equal(refusalLog.length, 0, 'an unauthorized target refuses before any fetch');
});

// ─── Row 10: X-Robots-Tag capture and flow ──────────────────────────────────

test('row 10: the final X-Robots-Tag is captured verbatim and drives the audit cascade', async () => {
  const headerValue = 'index, max-snippet:-1';
  const headerScript = { [PAGE]: { status: 200, body: goodHtml, x_robots_tag: headerValue }, [ROBOTS_URL]: { status: 200, body: ROBOTS } };
  const assembled = await fetchForAudit(PAGE, POLICY, { transport: fixtureTransport(headerScript, []), resolve: publicResolver() });
  assert.equal(assembled.fetch.x_robots_tag, headerValue, 'the header is captured verbatim');
  assert.equal(assembled.input.x_robots_tag, headerValue);
  assert.equal(statusOf(auditPage(assembled.input), 'robots_noindex'), 'pass', 'an index header alone passes');

  const absent = await fetchForAudit(PAGE, POLICY, { transport: fixtureTransport({ [PAGE]: { status: 200, body: goodHtml }, [ROBOTS_URL]: { status: 404, body: '' } }, []), resolve: publicResolver() });
  assert.equal(absent.fetch.x_robots_tag, null);
  assert.equal(absent.input.x_robots_tag, null);

  const deniedScript = { [PAGE]: { status: 200, body: goodHtml, x_robots_tag: 'noindex, nofollow' }, [ROBOTS_URL]: { status: 200, body: ROBOTS } };
  const denied = await fetchForAudit(PAGE, POLICY, { transport: fixtureTransport(deniedScript, []), resolve: publicResolver() });
  assert.equal(denied.input.x_robots_tag, 'noindex, nofollow');
  assert.equal(statusOf(auditPage(denied.input), 'robots_noindex'), 'fail', 'a noindex header fails');

  const outrideScript = { [PAGE]: { status: 200, body: goodHtml, x_robots_tag: 'index' }, [ROBOTS_URL]: { status: 200, body: ROBOTS_DISALLOW } };
  const outride = await fetchForAudit(PAGE, POLICY, { transport: fixtureTransport(outrideScript, []), resolve: publicResolver() });
  assert.equal(outride.input.robots_txt, ROBOTS_DISALLOW);
  assert.equal(statusOf(auditPage(outride.input), 'robots_noindex'), 'pass', 'a non-empty header outrides the robots.txt disallow');
});

// ─── Row 11: refusals never throw ───────────────────────────────────────────

test('row 11: every refusal is a value — FORMAT, POLICY, LIMIT, TIMEOUT and IO never reject', async () => {
  const A = `${ORIGIN}/pt/decks/a`;
  const B = `${ORIGIN}/pt/decks/b`;
  const arms = [];
  arms.push(['FORMAT', '/policy/production_origin', await fetchBounded(PAGE, { ...POLICY, production_origin: 'https://foo.test' }, { transport: fixtureTransport({}, []), resolve: publicResolver() })]);
  arms.push(['FORMAT', '/policy/timeout_ms', await fetchBounded(PAGE, { ...POLICY, timeout_ms: 0 }, { transport: fixtureTransport({}, []), resolve: publicResolver() })]);
  arms.push(['FORMAT', '/url', await fetchBounded('not a url', POLICY, { transport: fixtureTransport({}, []), resolve: publicResolver() })]);
  arms.push(['POLICY', '/resolve', await fetchBounded(PAGE, POLICY, { transport: fixtureTransport({}, []), resolve: fixtureResolver({ 'synthetic.example': ['10.0.0.7'] }) })]);
  arms.push(['LIMIT', '/redirects', await fetchBounded(A, POLICY, { transport: fixtureTransport({ [A]: { status: 302, location: B }, [B]: { status: 302, location: A } }, []), resolve: publicResolver() })]);
  arms.push(['TIMEOUT', '/timeout', await fetchBounded(PAGE, { ...POLICY, timeout_ms: 40 }, { transport: fixtureTransport({ [PAGE]: { status: 200, pending: true } }, []), resolve: publicResolver() })]);
  arms.push(['IO', '/transport', await fetchBounded(PAGE, POLICY, { transport: async () => { throw new Error('boom'); }, resolve: publicResolver() })]);

  for (const [code, path, result] of arms) {
    assert.equal(result.outcome, 'refused', `${code} ${path}`);
    assert.equal(result.code, code);
    assert.equal(result.path, path);
    assert.equal(typeof result.requested_url, 'string', `${code} ${path}: the requested URL is echoed`);
    assert.ok(Array.isArray(result.redirect_chain), `${code} ${path}: the chain is always an array`);
    assert.deepEqual(
      Object.keys(result).sort(),
      ['code', 'detail', 'outcome', 'path', 'redirect_chain', 'requested_url'],
      `${code} ${path}: the refused FetchResult shape is pinned`);
  }
  assert.equal(arms[2][2].requested_url, 'not a url', 'a malformed target is echoed, never dropped');

  // A transport that throws synchronously is a value too.
  let thrown = null;
  try {
    await fetchBounded(PAGE, POLICY, { transport: () => { throw new Error('sync boom'); }, resolve: publicResolver() });
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown, null, 'a synchronous transport throw never rejects');

  // A malformed policy object is a FORMAT refusal, not a throw.
  let malformedPolicy = null;
  try {
    malformedPolicy = await fetchBounded(PAGE, { allowed_path_prefixes: ['/pt/decks/'] }, { transport: fixtureTransport({}, []), resolve: publicResolver() });
  } catch (error) {
    malformedPolicy = error;
  }
  assert.equal(malformedPolicy.outcome, 'refused');
  assert.equal(malformedPolicy.code, 'FORMAT');
  assert.equal(malformedPolicy.path, '/policy/production_origin');
});

// ─── Row 12: determinism, the pinned constants and the live-fetch trap ──────

test('row 12: byte-identical results, the pinned constants and the untouched globalThis.fetch trap', async () => {
  const make = () => fetchBounded(PAGE, POLICY, { transport: fixtureTransport(okScript(), []), resolve: publicResolver() });
  const first = await make();
  const second = await make();
  assert.equal(JSON.stringify(first), JSON.stringify(second), 'the same fixture sequence yields byte-identical results');

  assert.equal(USER_AGENT, USER_AGENT_PINNED);
  assert.equal(FETCH_TIMEOUT_MS, 10_000);
  assert.equal(FETCH_TIMEOUT_MAX_MS, 30_000);
  assert.equal(FETCH_MAX_BODY_BYTES, 2 * 1024 * 1024);
  assert.equal(FETCH_BODY_HARD_MAX_BYTES, 50 * 1024 * 1024); // the sitemap protocol maximum
  assert.equal(FETCH_MAX_REDIRECTS, 5);
  assert.equal(FETCH_REDIRECT_HARD_MAX, 10);
  assert.equal(ROBOTS_MAX_BODY_BYTES, 512 * 1024);
  assert.equal(FETCH_TIMEOUT_MAX_MS > FETCH_TIMEOUT_MS, true, 'the timeout default sits below its hard max');
  assert.equal(FETCH_BODY_HARD_MAX_BYTES > FETCH_MAX_BODY_BYTES, true, 'the body default sits below its hard max');
  assert.equal(FETCH_REDIRECT_HARD_MAX > FETCH_MAX_REDIRECTS, true, 'the redirect default sits below its hard max');

  assert.equal(trappedFetchCalls, 0, 'the suite never reached the live-fetch trap');
});

// ─── Row 13: the allow_loopback local-preview mode ───────────────────────────
// `allow_loopback: true` lets a plain-http `localhost` / `127.0.0.1` / `[::1]`
// target on any port past the scheme/host/port/origin rules so the skill can
// audit a local preview server; it must still resolve to loopback, sit inside
// the allowed prefixes and carry no credentials. Off (the default, or any
// non-`true` value) such a target is refused exactly as in rows 1–12. The
// rule is re-applied on every redirect hop.

const LOOPBACK_POLICY = { ...POLICY, allow_loopback: true };
const loopbackResolver = received => fixtureResolver({
  'synthetic.example': [PUBLIC_IP], localhost: ['127.0.0.1'], '127.0.0.1': ['127.0.0.1'], '::1': ['::1'],
}, received);

// A `node:http` server bound to 127.0.0.1 on an ephemeral port; every request
// is recorded so a row can prove a refused target never reached it.
async function withLocalServer(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    return await fn({ port, origin: `http://127.0.0.1:${port}`, requests });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(() => resolve()));
  }
}

test('row 13a: allow_loopback — a node:http server on 127.0.0.1 is fetched through the default seams when true and refused POLICY when false', async () => {
  await withLocalServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(goodHtml);
  }, async ({ origin, requests }) => {
    const target = `${origin}/pt/decks/cafe`;

    // Off: the omitted flag, an explicit false and a non-boolean truthy value
    // all refuse POLICY before any resolve or transport call (the trap stays
    // installed, so a transport call would also fail the row).
    for (const policy of [POLICY, { ...POLICY, allow_loopback: false }, { ...POLICY, allow_loopback: 'true' }]) {
      const refused = await fetchBounded(target, policy);
      assert.equal(refused.outcome, 'refused', JSON.stringify(policy));
      assert.equal(refused.code, 'POLICY', 'the policy-refusal code');
      assert.equal(refused.path, '/url/scheme', 'refused exactly as a non-fixture http target');
      assert.equal(refused.requested_url, target);
      assert.deepEqual(refused.redirect_chain, []);
    }
    assert.equal(requests.length, 0, 'a refused loopback target never reaches the server');
    assert.equal(trappedFetchCalls, 0, 'the refusal happens before any transport call');

    // On: the default transport (globalThis.fetch, redirect: 'manual') and the
    // default resolver (node:dns lookup of the literal) fetch the preview.
    globalThis.fetch = liveFetch;
    let result;
    try {
      result = await fetchBounded(target, LOOPBACK_POLICY);
    } finally {
      globalThis.fetch = fetchTrap;
    }
    assert.equal(result.outcome, 'ok', JSON.stringify(result));
    assert.equal(result.requested_url, target);
    assert.equal(result.final_url, target);
    assert.equal(result.status, 200);
    assert.equal(result.content_type, 'text/html; charset=utf-8');
    assert.equal(result.x_robots_tag, null);
    assert.equal(result.body, goodHtml);
    assert.equal(result.body_bytes, byteLength(goodHtml));
    assert.equal(result.body_truncated, false);
    assert.deepEqual(result.redirect_chain, [{ url: target, status: 200, location: null }]);

    assert.equal(requests.length, 1, 'exactly one request reached the server');
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, '/pt/decks/cafe');
    assert.equal(requests[0].headers['user-agent'], USER_AGENT, 'the pinned UA on the wire');
    assert.equal(requests[0].headers.accept, ACCEPT_HEADER);
    assert.equal(requests[0].headers['accept-encoding'], 'identity');
    assert.equal(requests[0].headers.cookie, undefined, 'no cookie');
    assert.equal(requests[0].headers.authorization, undefined, 'no auth');

    // The preview's bytes audit through the real engine against the
    // production canonical they declare.
    const report = auditPage({ url: result.final_url, status: result.status, html: result.body, rendered_html: null, expected_canonical: PAGE });
    assert.equal(statusOf(report, 'status'), 'pass');
    assert.equal(statusOf(report, 'canonical'), 'pass');
  });
  assert.equal(trappedFetchCalls, 0, 'the live-fetch trap was never reached');
});

test('row 13b: allow_loopback — localhost, 127.0.0.1 and [::1] on any port pass when true and refuse POLICY when false', async () => {
  for (const [target, host, address] of [
    ['http://localhost:3000/pt/decks/cafe', 'localhost', '127.0.0.1'],
    ['http://127.0.0.1:4321/pt/decks/cafe', '127.0.0.1', '127.0.0.1'],
    ['http://[::1]:5173/pt/decks/cafe', '::1', '::1'],
    ['http://localhost/pt/decks/cafe', 'localhost', '::1'],
  ]) {
    const received = [];
    const log = [];
    const on = await fetchBounded(target, LOOPBACK_POLICY, {
      transport: fixtureTransport({ [target]: { status: 200, body: 'preview' } }, log),
      resolve: fixtureResolver({ [host]: [address] }, received),
    });
    assert.equal(on.outcome, 'ok', `${target}: ${JSON.stringify(on)}`);
    assert.equal(on.final_url, target);
    assert.equal(on.body, 'preview');
    assert.deepEqual(received, [host], `${target}: the resolver receives the bare host`);
    assert.equal(log.length, 1);

    for (const policy of [POLICY, { ...POLICY, allow_loopback: false }]) {
      const off = await probe(target, fixtureResolver({ [host]: [address] }), policy);
      assert.equal(off.result.outcome, 'refused', target);
      assert.equal(off.result.code, 'POLICY', target);
      assert.equal(off.result.path, '/url/scheme', target);
      assert.equal(off.log.length, 0, `${target}: refused unfetched when the flag is off`);
    }
  }

  // The mode covers plain-http loopback only: https loopback and every other
  // private host keep their existing refusals with the flag on.
  for (const [target, path] of [
    ['https://localhost:8443/pt/decks/cafe', '/url/port'],
    ['https://localhost/pt/decks/cafe', '/url/host'],
    ['http://evil.localhost:3000/pt/decks/cafe', '/url/scheme'],
    ['http://10.0.0.7:3000/pt/decks/cafe', '/url/scheme'],
    ['http://192.168.1.10/pt/decks/cafe', '/url/scheme'],
  ]) {
    const arm = await probe(target, fixtureResolver({}), LOOPBACK_POLICY);
    assert.equal(arm.result.outcome, 'refused', target);
    assert.equal(arm.result.code, 'POLICY', target);
    assert.equal(arm.result.path, path, target);
    assert.equal(arm.log.length, 0, `${target}: refused unfetched`);
  }
});

test('row 13c: allow_loopback keeps the path, encoding, credentials and loopback-resolve rules and leaves public targets unchanged', async () => {
  const outside = await probe('http://127.0.0.1:3000/s/private-token', loopbackResolver(), LOOPBACK_POLICY);
  assert.equal(outside.result.code, 'POLICY');
  assert.equal(outside.result.path, '/url/path', 'the allowed prefixes still bound a loopback target');
  assert.equal(outside.log.length, 0);

  const encoded = await probe('http://127.0.0.1:3000/pt/decks/x%2F..%2F..%2Fs/private', loopbackResolver(), LOOPBACK_POLICY);
  assert.equal(encoded.result.code, 'POLICY');
  assert.equal(encoded.result.path, '/url/path', 'the encoded-separator rule still applies');
  assert.equal(encoded.log.length, 0);

  const credentials = await probe('http://user:pw@localhost:3000/pt/decks/x', loopbackResolver(), LOOPBACK_POLICY);
  assert.equal(credentials.result.code, 'POLICY');
  assert.equal(credentials.result.path, '/url/credentials', 'credentials are refused on a loopback target');
  assert.equal(credentials.log.length, 0);

  // A loopback name must resolve to loopback only, every address checked.
  for (const addresses of [[PUBLIC_IP], ['10.0.0.7'], ['127.0.0.1', PUBLIC_IP]]) {
    const rebound = await probe('http://localhost:3000/pt/decks/x', fixtureResolver({ localhost: addresses }), LOOPBACK_POLICY);
    assert.equal(rebound.result.code, 'POLICY', addresses.join(','));
    assert.equal(rebound.result.path, '/resolve', addresses.join(','));
    assert.equal(rebound.log.length, 0, `${addresses.join(',')}: never fetched`);
  }

  // Public targets behave exactly as in rows 1–12 with the flag on.
  const publicOk = await fetchBounded(PAGE, LOOPBACK_POLICY, { transport: fixtureTransport(okScript(), []), resolve: publicResolver() });
  assert.equal(publicOk.outcome, 'ok');
  assert.equal(publicOk.body, goodHtml);
  const foreign = await probe('https://other.example/pt/decks/x', fixtureResolver({ 'other.example': [PUBLIC_IP] }), LOOPBACK_POLICY);
  assert.equal(foreign.result.path, '/url/origin');
  const privateAddress = await probe(PAGE, fixtureResolver({ 'synthetic.example': ['10.0.0.7'] }), LOOPBACK_POLICY);
  assert.equal(privateAddress.result.path, '/resolve', 'a production host resolving private is still refused');
  const httpPublic = await probe(`http://${ORIGIN.slice('https://'.length)}/pt/decks/cafe`, publicResolver(), LOOPBACK_POLICY);
  assert.equal(httpPublic.result.path, '/url/scheme', 'http stays refused for every non-loopback host');
});

test('row 13d: allow_loopback is re-checked per redirect hop — a public hop redirecting to loopback is refused when false and followed when true', async () => {
  const A = `${ORIGIN}/pt/decks/a`;
  for (const loopbackTarget of ['http://127.0.0.1:4321/pt/decks/cafe', 'http://localhost:3000/pt/decks/cafe', 'http://[::1]:5173/pt/decks/cafe']) {
    for (const policy of [POLICY, { ...POLICY, allow_loopback: false }]) {
      const script = { [A]: { status: 302, location: loopbackTarget }, [loopbackTarget]: { status: 200, body: 'never' } };
      const log = [];
      const refused = await fetchBounded(A, policy, { transport: fixtureTransport(script, log), resolve: loopbackResolver() });
      assert.equal(refused.outcome, 'refused', loopbackTarget);
      assert.equal(refused.code, 'POLICY', loopbackTarget);
      assert.equal(refused.path, '/url/scheme', loopbackTarget);
      assert.equal(refused.requested_url, A);
      assert.deepEqual(refused.redirect_chain, [{ url: A, status: 302, location: loopbackTarget }], 'the chain stops at the refused hop');
      assert.equal(log.length, 1, `${loopbackTarget}: the loopback hop is never fetched`);
      assert.equal(script[loopbackTarget].requests, undefined, `${loopbackTarget}: the loopback target was never called`);
    }
  }

  // The same chain with the flag on: the hop passes the same rule and is followed.
  const target = 'http://127.0.0.1:4321/pt/decks/cafe';
  const followed = await fetchBounded(A, LOOPBACK_POLICY, {
    transport: fixtureTransport({ [A]: { status: 302, location: target }, [target]: { status: 200, body: 'preview' } }, []),
    resolve: loopbackResolver(),
  });
  assert.equal(followed.outcome, 'ok', JSON.stringify(followed));
  assert.equal(followed.final_url, target);
  assert.equal(followed.body, 'preview');
  assert.deepEqual(followed.redirect_chain, [
    { url: A, status: 302, location: target },
    { url: target, status: 200, location: null },
  ]);

  // Flag on, a loopback hop: another loopback port is followed; a foreign
  // origin, a path outside the prefixes and a non-loopback resolve are refused.
  const other = 'http://localhost:5173/pt/decks/cafe';
  const crossPort = await fetchBounded(target, LOOPBACK_POLICY, {
    transport: fixtureTransport({ [target]: { status: 301, location: other }, [other]: { status: 200, body: 'moved' } }, []),
    resolve: loopbackResolver(),
  });
  assert.equal(crossPort.outcome, 'ok');
  assert.equal(crossPort.final_url, other);

  for (const [location, path, resolve] of [
    ['https://evil.example/pt/decks/x', '/url/origin', fixtureResolver({ '127.0.0.1': ['127.0.0.1'], 'evil.example': [PUBLIC_IP] })],
    ['/s/private-token', '/url/path', loopbackResolver()],
    ['http://localhost:3000/pt/decks/cafe', '/resolve', fixtureResolver({ '127.0.0.1': ['127.0.0.1'], localhost: ['10.0.0.7'] })],
  ]) {
    const next = new URL(location, target).href;
    const script = { [target]: { status: 302, location }, [next]: { status: 200, body: 'never' } };
    const log = [];
    const refused = await fetchBounded(target, LOOPBACK_POLICY, { transport: fixtureTransport(script, log), resolve });
    assert.equal(refused.outcome, 'refused', location);
    assert.equal(refused.code, 'POLICY', location);
    assert.equal(refused.path, path, location);
    assert.equal(log.length, 1, `${location}: the refused hop is never fetched`);
  }
});
