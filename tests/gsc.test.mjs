// GSC client library — acceptance tests for scripts/lib/gsc.mjs.
// Integration style: a real node:http server on port 0 per test; fetch is the
// real globalThis.fetch, pointed at the server through apiBase / tokenUrl.
// Only exec (gcloud) and sleep (retry backoff) are injected fakes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createGscClient, tokenFromAdc, tokenFromRefresh, resolveToken, gscFix } from '../scripts/lib/gsc.mjs';
import { startMockServer } from './helpers/mock-server.mjs';
import { QUOTA_PROJECT_403, API_DISABLED_403, NO_ACCESS_403, RATE_LIMIT_403 } from './helpers/gsc-errors.mjs';

const SITE = 'sc-domain:example.com';
const SITE_PATH = 'sc-domain%3Aexample.com';
const SA_PATH = `/webmasters/v3/sites/${SITE_PATH}/searchAnalytics/query`;

function recordingSleep() {
  const calls = [];
  const sleep = async (ms) => {
    calls.push(ms);
  };
  return { sleep, calls };
}

async function withServer(t, handler) {
  const srv = await startMockServer(handler);
  t.after(() => srv.close());
  return srv;
}

function makeClient(base, extra = {}) {
  const { sleep, calls } = recordingSleep();
  const client = createGscClient({
    siteUrl: SITE,
    getToken: async () => 'T',
    fetch: globalThis.fetch,
    apiBase: base,
    sleep,
    ...extra,
  });
  return { client, sleepCalls: calls };
}

async function tempCreds(t, contents) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gsc-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'creds.json');
  await writeFile(file, JSON.stringify(contents));
  return file;
}

// ─── Acceptance criteria ───────────────────────────────────────────────

test('searchAnalytics sends one POST with bearer + JSON headers and the exact default body', async (t) => {
  const srv = await withServer(t, [{ status: 200, body: { rows: [] } }]);
  const { client } = makeClient(srv.base);

  await client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page', 'query'] });

  assert.equal(srv.requests.length, 1);
  const [req] = srv.requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, SA_PATH);
  assert.equal(req.headers.authorization, 'Bearer T');
  assert.match(req.headers['content-type'], /^application\/json/);
  assert.deepEqual(req.json, {
    startDate: '2026-09-01',
    endDate: '2026-09-28',
    dimensions: ['page', 'query'],
    rowLimit: 25000,
    startRow: 0,
    dataState: 'final',
  });
});

test('pages with startRow 0, 2, 4 and returns 5 rows in server order', async (t) => {
  const pages = {
    0: [{ keys: ['/a'], clicks: 1, impressions: 10, ctr: 0.1, position: 1 },
        { keys: ['/b'], clicks: 2, impressions: 10, ctr: 0.2, position: 2 }],
    2: [{ keys: ['/c'], clicks: 3, impressions: 10, ctr: 0.3, position: 3 },
        { keys: ['/d'], clicks: 4, impressions: 10, ctr: 0.4, position: 4 }],
    4: [{ keys: ['/e'], clicks: 5, impressions: 10, ctr: 0.5, position: 5 }],
  };
  const srv = await withServer(t, (req) => ({ status: 200, body: { rows: pages[req.json?.startRow] ?? [] } }));
  const { client } = makeClient(srv.base);

  const result = await client.searchAnalytics({
    startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'], rowLimit: 2,
  });

  assert.equal(srv.requests.length, 3);
  assert.deepEqual(srv.requests.map((r) => r.json.startRow), [0, 2, 4]);
  assert.deepEqual(srv.requests.map((r) => r.json.rowLimit), [2, 2, 2]);
  assert.deepEqual(result.rows.map((r) => r.page), ['/a', '/b', '/c', '/d', '/e']);
});

test('normalizes each row to an object keyed by dimension name with provisional false', async (t) => {
  const srv = await withServer(t, [{
    status: 200,
    body: { rows: [{ keys: ['/a', 'q1'], clicks: 3, impressions: 40, ctr: 0.075, position: 7.2 }] },
  }]);
  const { client } = makeClient(srv.base);

  const result = await client.searchAnalytics({
    startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page', 'query'],
  });

  assert.deepEqual(result.rows, [
    { page: '/a', query: 'q1', clicks: 3, impressions: 40, ctr: 0.075, position: 7.2, provisional: false },
  ]);
});

test('dataState all returns firstIncompleteDate and flags rows on/after it as provisional', async (t) => {
  const srv = await withServer(t, [{
    status: 200,
    body: {
      rows: [
        { keys: ['2026-09-26'], clicks: 1, impressions: 5, ctr: 0.2, position: 3 },
        { keys: ['2026-09-27'], clicks: 2, impressions: 6, ctr: 0.3, position: 4 },
        { keys: ['2026-09-28'], clicks: 3, impressions: 7, ctr: 0.4, position: 5 },
      ],
      metadata: { firstIncompleteDate: '2026-09-27' },
    },
  }]);
  const { client } = makeClient(srv.base);

  const result = await client.searchAnalytics({
    startDate: '2026-09-20', endDate: '2026-09-28', dimensions: ['date'], dataState: 'all',
  });

  assert.equal(srv.requests[0].json.dataState, 'all');
  assert.equal(result.firstIncompleteDate, '2026-09-27');
  assert.deepEqual(
    result.rows.map((r) => [r.date, r.provisional]),
    [['2026-09-26', false], ['2026-09-27', true], ['2026-09-28', true]],
  );
});

test('submitSitemap PUTs the encoded sitemap path and resolves ok with the status (200 and 204)', async (t) => {
  const srv = await withServer(t, [{ status: 204 }, { status: 200, body: '' }]);
  const { client } = makeClient(srv.base);

  const first = await client.submitSitemap('https://example.com/sitemap.xml');
  const second = await client.submitSitemap('https://example.com/sitemap.xml');

  assert.equal(srv.requests.length, 2);
  const [req] = srv.requests;
  assert.equal(req.method, 'PUT');
  assert.equal(req.url, `/webmasters/v3/sites/${SITE_PATH}/sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml`);
  assert.equal(req.headers.authorization, 'Bearer T');
  assert.deepEqual(first, { ok: true, status: 204 });
  assert.deepEqual(second, { ok: true, status: 200 });
});

test('inspectUrl POSTs to urlInspection and maps indexStatusResult, null for omitted fields', async (t) => {
  const srv = await withServer(t, [{
    status: 200,
    body: {
      inspectionResult: {
        indexStatusResult: {
          verdict: 'PASS',
          coverageState: 'Submitted and indexed',
          indexingState: 'INDEXING_ALLOWED',
          googleCanonical: 'https://example.com/a',
          userCanonical: 'https://example.com/a',
          // lastCrawlTime omitted on purpose
        },
      },
    },
  }]);
  const { client } = makeClient(srv.base);

  const result = await client.inspectUrl('https://example.com/a');

  assert.equal(srv.requests.length, 1);
  const [req] = srv.requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/urlInspection/index:inspect');
  assert.equal(req.headers.authorization, 'Bearer T');
  assert.deepEqual(req.json, { inspectionUrl: 'https://example.com/a', siteUrl: 'sc-domain:example.com' });
  assert.deepEqual(result, {
    verdict: 'PASS',
    coverageState: 'Submitted and indexed',
    indexingState: 'INDEXING_ALLOWED',
    lastCrawlTime: null,
    googleCanonical: 'https://example.com/a',
    userCanonical: 'https://example.com/a',
  });
});

test('listSites GETs /webmasters/v3/sites and maps siteEntry; missing siteEntry gives []', async (t) => {
  const srv = await withServer(t, [
    {
      status: 200,
      body: {
        siteEntry: [
          { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner', extra: 'x' },
          { siteUrl: 'https://cards.example.com/', permissionLevel: 'siteFullUser' },
        ],
      },
    },
    { status: 200, body: {} },
  ]);
  const { client } = makeClient(srv.base);

  const sites = await client.listSites();
  const empty = await client.listSites();

  assert.equal(srv.requests[0].method, 'GET');
  assert.equal(srv.requests[0].url, '/webmasters/v3/sites');
  assert.deepEqual(sites, [
    { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
    { siteUrl: 'https://cards.example.com/', permissionLevel: 'siteFullUser' },
  ]);
  assert.deepEqual(empty, []);
});

test('quotaProject adds x-goog-user-project to every request; absent otherwise', async (t) => {
  const handler = (req) => {
    if (req.url === '/webmasters/v3/sites') return { status: 200, body: { siteEntry: [] } };
    if (req.url.includes('/searchAnalytics/')) return { status: 200, body: { rows: [] } };
    if (req.url.includes('/sitemaps/')) return { status: 204 };
    return { status: 200, body: { inspectionResult: { indexStatusResult: {} } } };
  };
  const runAll = async (client) => {
    await client.listSites();
    await client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] });
    await client.submitSitemap('https://example.com/sitemap.xml');
    await client.inspectUrl('https://example.com/a');
  };

  const withQuota = await withServer(t, handler);
  await runAll(makeClient(withQuota.base, { quotaProject: 'proj-1' }).client);
  assert.equal(withQuota.requests.length, 4);
  assert.deepEqual(withQuota.requests.map((r) => r.headers['x-goog-user-project']), ['proj-1', 'proj-1', 'proj-1', 'proj-1']);

  const without = await withServer(t, handler);
  await runAll(makeClient(without.base).client);
  assert.equal(without.requests.length, 4);
  assert.deepEqual(without.requests.map((r) => 'x-goog-user-project' in r.headers), [false, false, false, false]);
});

test('tokenFromAdc runs gcloud auth application-default print-access-token and trims stdout', async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, args]);
    return { stdout: 'ya29.x\n' };
  };

  const token = await tokenFromAdc({ exec });

  assert.equal(token, 'ya29.x');
  assert.deepEqual(calls, [['gcloud', ['auth', 'application-default', 'print-access-token']]]);
});

test('tokenFromRefresh posts a form-encoded refresh_token grant and resolves access_token', async (t) => {
  const srv = await withServer(t, [{ status: 200, body: { access_token: 'ya29.fresh', expires_in: 3599, token_type: 'Bearer' } }]);
  const credsPath = await tempCreds(t, { client_id: 'cid', client_secret: 'csec', refresh_token: 'rtok' });

  const token = await tokenFromRefresh({ credsPath, fetch: globalThis.fetch, tokenUrl: `${srv.base}/token`, site: SITE });

  assert.equal(token, 'ya29.fresh');
  assert.equal(srv.requests.length, 1);
  const [req] = srv.requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/token');
  assert.match(req.headers['content-type'], /^application\/x-www-form-urlencoded/);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(req.raw)), {
    grant_type: 'refresh_token',
    client_id: 'cid',
    client_secret: 'csec',
    refresh_token: 'rtok',
  });
});

test('resolveToken falls through to the first working tier, or returns none with reasons in order', async () => {
  const rejectWith = (code) => async () => {
    throw Object.assign(new Error(code), { code });
  };

  const picked = await resolveToken([
    { name: 'adc', get: rejectWith('GSC_ADC_UNAVAILABLE') },
    { name: 'oauth', get: async () => 'T2' },
  ]);
  assert.equal(picked.tier, 'oauth');
  assert.equal(await picked.getToken(), 'T2');

  const none = await resolveToken([
    { name: 'adc', get: rejectWith('GSC_ADC_UNAVAILABLE') },
    { name: 'oauth', get: rejectWith('GSC_NO_CREDENTIALS') },
  ]);
  assert.deepEqual(none, {
    tier: 'none',
    reasons: [
      { name: 'adc', code: 'GSC_ADC_UNAVAILABLE' },
      { name: 'oauth', code: 'GSC_NO_CREDENTIALS' },
    ],
  });
});

// ─── Edge cases ────────────────────────────────────────────────────────

test('response without rows resolves { rows: [], firstIncompleteDate: null } after one request', async (t) => {
  const srv = await withServer(t, [{ status: 200, body: {} }]);
  const { client } = makeClient(srv.base);

  const result = await client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] });

  assert.equal(srv.requests.length, 1);
  assert.deepEqual(result, { rows: [], firstIncompleteDate: null });
});

test('URL-prefix property https://cards.example.com/ is encoded as https%3A%2F%2Fcards.example.com%2F', async (t) => {
  const srv = await withServer(t, [{ status: 200, body: { rows: [] } }]);
  const { client } = makeClient(srv.base, { siteUrl: 'https://cards.example.com/' });

  await client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] });

  assert.equal(srv.requests[0].url, '/webmasters/v3/sites/https%3A%2F%2Fcards.example.com%2F/searchAnalytics/query');
});

test('a 429 then 200 retries once after sleep(ms > 0) and succeeds', async (t) => {
  const srv = await withServer(t, [
    { status: 429, body: { error: { message: 'Quota exceeded' } } },
    { status: 200, body: { rows: [{ keys: ['/a'], clicks: 1, impressions: 2, ctr: 0.5, position: 1 }] } },
  ]);
  const { client, sleepCalls } = makeClient(srv.base);

  const result = await client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] });

  assert.equal(srv.requests.length, 2);
  assert.equal(sleepCalls.length, 1);
  assert.equal(typeof sleepCalls[0], 'number');
  assert.ok(sleepCalls[0] > 0, `sleep ms must be positive, got ${sleepCalls[0]}`);
  assert.deepEqual(result.rows.map((r) => r.page), ['/a']);
});

test('persistent 5xx stops after 3 attempts in total and rejects', async (t) => {
  const srv = await withServer(t, [{ status: 503, body: { error: { message: 'Backend unavailable' } } }]);
  const { client, sleepCalls } = makeClient(srv.base);

  await assert.rejects(
    client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] }),
    (err) => {
      assert.equal(err.code, 'GSC_HTTP_503');
      assert.equal(err.status, 503);
      return true;
    },
  );
  assert.equal(srv.requests.length, 3);
  assert.equal(sleepCalls.length, 2);
});

// ─── Error cases ───────────────────────────────────────────────────────

test('a permission 403 rejects with GSC_NO_ACCESS, status 403, the API message, and never the token', async (t) => {
  const TOKEN = 'ya29.SECRET-token-must-not-leak';
  const srv = await withServer(t, [{
    status: 403,
    body: { error: { message: 'User does not have sufficient permission for site' } },
  }]);
  const { client } = makeClient(srv.base, { getToken: async () => TOKEN });

  let caught;
  try {
    await client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] });
  } catch (err) {
    caught = err;
  }

  // Positive control: the token really was sent, so its absence below is meaningful.
  assert.equal(srv.requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(caught instanceof Error, 'expected an Error to be thrown');
  assert.equal(caught.code, 'GSC_NO_ACCESS');
  assert.equal(caught.status, 403);
  assert.match(caught.message, /User does not have sufficient permission for site/);
  assert.equal(caught.message.includes(TOKEN), false, 'token leaked into message');
  assert.equal(JSON.stringify(caught).includes(TOKEN), false, 'token leaked into JSON.stringify(err)');
  for (const [key, value] of Object.entries(caught)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
    assert.equal(text.includes(TOKEN), false, `token leaked into err.${key}`);
  }
});

test('a 403 that names a quota project, or the API off in the quota project, is GSC_QUOTA_PROJECT; a permission 403 is GSC_NO_ACCESS; a rate-limit 403 is GSC_HTTP_429; any other 403 stays GSC_HTTP_403', async (t) => {
  const cases = [
    ['quota project missing', QUOTA_PROJECT_403, 'GSC_QUOTA_PROJECT'],
    ['API disabled in the quota project', API_DISABLED_403, 'GSC_QUOTA_PROJECT'],
    ['no access to the property', NO_ACCESS_403, 'GSC_NO_ACCESS'],
    ['a rate limit worded with quota', RATE_LIMIT_403, 'GSC_HTTP_429'],
    ['a per-user rate limit that also names a quota project', { error: { code: 403, message: 'User rate limit exceeded; the quota project is billed', errors: [{ reason: 'userRateLimitExceeded' }] } }, 'GSC_HTTP_429'],
    ['RATE_LIMIT_EXCEEDED in details', { error: { code: 403, message: 'Rate limit', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED' }] } }, 'GSC_HTTP_429'],
    ['quotaExceeded', { error: { code: 403, message: 'Daily limit', errors: [{ reason: 'quotaExceeded' }] } }, 'GSC_HTTP_429'],
    ['a 403 with an unknown reason', { error: { code: 403, message: 'Forbidden', errors: [{ reason: 'forbidden' }] } }, 'GSC_HTTP_403'],
    ['no body', '', 'GSC_HTTP_403'],
  ];
  for (const [name, body, code] of cases) {
    const srv = await withServer(t, [{ status: 403, body }]);
    const { client } = makeClient(srv.base);
    await assert.rejects(client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28' }), (err) => {
      assert.equal(err.code, code, name);
      assert.equal(err.status, 403, name);
      return true;
    });
    assert.equal(srv.requests.length, 1, `${name}: a 403 is not retried`);
  }
});

test('gscFix names the fix for a quota-project and a no-access 403 in English and Russian, and nothing for another code', () => {
  const property = 'sc-domain:example.com';
  assert.equal(
    gscFix('GSC_QUOTA_PROJECT', { locale: 'en', property }),
    'Google refuses the current Search Console sign-in without a Google Cloud project of your own. The simplest fix is to sign in again through the Google window: open a session with the agent and say "connect Search Console". To keep the current sign-in, the agent records a Google Cloud project that has the Search Console API on',
  );
  assert.equal(
    gscFix('GSC_QUOTA_PROJECT', { locale: 'ru', property }),
    'Google не принимает нынешний вход в Search Console без своего проекта Google Cloud. Проще всего войти заново через окно Google: открой сессию с агентом и скажи «подключи Search Console». Если хочешь оставить нынешний вход, агент запишет проект Google Cloud, где включён Search Console API',
  );
  assert.equal(
    gscFix('GSC_NO_ACCESS', { locale: 'en', property }),
    'the signed-in account has no access to sc-domain:example.com; add it in Search Console → Settings → Users and permissions, or sign in with an account that has access',
  );
  assert.equal(
    gscFix('GSC_NO_ACCESS', { locale: 'ru', property }),
    'у вошедшего аккаунта нет доступа к sc-domain:example.com; добавь его в Search Console → Настройки → Пользователи и разрешения или войди аккаунтом с доступом',
  );
  assert.equal(gscFix('GSC_HTTP_403', { locale: 'en', property }), null);
  assert.equal(gscFix('GSC_NO_ACCESS', { locale: 'de', property }).startsWith('the signed-in account'), true, 'an unknown locale reads English');
});

test('tokenFromRefresh with a missing credsPath rejects GSC_NO_CREDENTIALS', async (t) => {
  const srv = await withServer(t, [{ status: 200, body: { access_token: 'never' } }]);
  const credsPath = path.join(os.tmpdir(), `gsc-missing-${process.pid}-${Date.now()}`, 'creds.json');

  await assert.rejects(
    tokenFromRefresh({ credsPath, fetch: globalThis.fetch, tokenUrl: `${srv.base}/token`, site: SITE }),
    (err) => {
      assert.equal(err.code, 'GSC_NO_CREDENTIALS');
      return true;
    },
  );
  assert.equal(srv.requests.length, 0);
});

test('GSC_NO_CREDENTIALS names the connect command with --client, which works as printed when no client is stored', async (t) => {
  const srv = await withServer(t, [{ status: 200, body: { access_token: 'never' } }]);
  const missing = path.join(os.tmpdir(), `gsc-missing-${process.pid}-${Date.now()}`, 'creds.json');
  const incomplete = await tempCreds(t, { client_id: 'cid' });
  const command = 'node scripts/gsc-auth.mjs --site https://cards.example.com/ --client <client_secret.json>';

  for (const credsPath of [missing, incomplete]) {
    await assert.rejects(
      tokenFromRefresh({ credsPath, fetch: globalThis.fetch, tokenUrl: `${srv.base}/token`, site: 'https://cards.example.com/' }),
      (err) => {
        assert.equal(err.code, 'GSC_NO_CREDENTIALS');
        assert.ok(err.message.includes(command), `message must name ${command}, got: ${err.message}`);
        return true;
      },
    );
  }
  assert.equal(srv.requests.length, 0);
});

test('invalid_grant rejects GSC_REAUTH_REQUIRED naming node scripts/gsc-auth.mjs --site <site>', async (t) => {
  const srv = await withServer(t, [{ status: 400, body: { error: 'invalid_grant' } }]);
  const credsPath = await tempCreds(t, { client_id: 'cid', client_secret: 'csec', refresh_token: 'revoked' });

  await assert.rejects(
    tokenFromRefresh({ credsPath, fetch: globalThis.fetch, tokenUrl: `${srv.base}/token`, site: 'https://cards.example.com/' }),
    (err) => {
      assert.equal(err.code, 'GSC_REAUTH_REQUIRED');
      assert.ok(
        err.message.includes('node scripts/gsc-auth.mjs --site https://cards.example.com/'),
        `message must name the re-auth command, got: ${err.message}`,
      );
      return true;
    },
  );
  assert.equal(srv.requests.length, 1);
});

test('tokenFromAdc rejects GSC_ADC_UNAVAILABLE when exec rejects or stdout is empty', async () => {
  const failing = async () => {
    throw Object.assign(new Error('spawn gcloud ENOENT'), { code: 'ENOENT' });
  };
  await assert.rejects(tokenFromAdc({ exec: failing }), (err) => {
    assert.equal(err.code, 'GSC_ADC_UNAVAILABLE');
    return true;
  });

  const empty = async () => ({ stdout: '  \n' });
  await assert.rejects(tokenFromAdc({ exec: empty }), (err) => {
    assert.equal(err.code, 'GSC_ADC_UNAVAILABLE');
    return true;
  });
});

// ─── Network failures and timeouts ─────────────────────────────────────
//
// A network error is a TypeError whose message is `fetch failed`, or an error
// named AbortError or TimeoutError. It is retried like a 5xx and, when the
// attempts run out, becomes GSC_NETWORK. Any other thrown error propagates.

const NETWORK_ERRORS = [
  ['fetch failed', () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND searchconsole.googleapis.com'), { code: 'ENOTFOUND' }) })],
  ['AbortError', () => new DOMException('This operation was aborted', 'AbortError')],
  ['TimeoutError', () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
];

// A fetch that throws `error()` for the first `times` calls, then forwards to the real one.
function throwingFetch(error, times = Infinity) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length <= times) throw error();
    return globalThis.fetch(url, init);
  };
  return { fetch, calls };
}

test('a network error from fetch is retried like a 5xx and, when the attempts run out, rejects GSC_NETWORK', async (t) => {
  // The 5xx schedule on the same client, for comparison.
  const srv = await withServer(t, [{ status: 503, body: { error: { message: 'Backend unavailable' } } }]);
  const fiveXx = makeClient(srv.base);
  await assert.rejects(fiveXx.client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] }));
  assert.equal(srv.requests.length, 3);

  for (const [name, error] of NETWORK_ERRORS) {
    const { fetch, calls } = throwingFetch(error);
    const { client, sleepCalls } = makeClient('https://example.invalid', { fetch });

    await assert.rejects(
      client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] }),
      (err) => {
        assert.equal(err.code, 'GSC_NETWORK', name);
        return true;
      },
    );
    assert.equal(calls.length, 3, `${name}: three attempts in total`);
    assert.deepEqual(sleepCalls, fiveXx.sleepCalls, `${name}: the same backoff as a 5xx`);
  }
});

test('a network error followed by a good answer recovers after one backoff', async (t) => {
  const srv = await withServer(t, [{ status: 200, body: { siteEntry: [{ siteUrl: SITE, permissionLevel: 'siteOwner' }] } }]);
  const { fetch, calls } = throwingFetch(() => new TypeError('fetch failed'), 1);
  const { client, sleepCalls } = makeClient(srv.base, { fetch });

  const sites = await client.listSites();

  assert.deepEqual(sites, [{ siteUrl: SITE, permissionLevel: 'siteOwner' }]);
  assert.equal(calls.length, 2);
  assert.equal(srv.requests.length, 1);
  assert.equal(sleepCalls.length, 1);
});

test('a refused connection to the API surfaces as GSC_NETWORK', async () => {
  const srv = await startMockServer([{ status: 200, body: {} }]);
  const base = srv.base;
  await srv.close();
  const { client, sleepCalls } = makeClient(base);

  await assert.rejects(client.submitSitemap('https://example.com/sitemap.xml'), (err) => {
    assert.equal(err.code, 'GSC_NETWORK');
    return true;
  });
  assert.equal(sleepCalls.length, 2);
});

test('any other error thrown by fetch propagates unchanged, without a retry', async () => {
  const others = [
    () => new TypeError("Cannot read properties of undefined (reading 'rows')"),
    () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }),
    () => new TypeError('Failed to parse URL from ::'),
  ];
  for (const make of others) {
    const thrown = make();
    const { fetch, calls } = throwingFetch(() => thrown);
    const { client, sleepCalls } = makeClient('https://example.invalid', { fetch });

    await assert.rejects(client.inspectUrl('https://example.com/a'), (err) => {
      assert.equal(err, thrown, thrown.message);
      return true;
    });
    assert.equal(calls.length, 1, thrown.message);
    assert.deepEqual(sleepCalls, [], thrown.message);
  }
});

test('every Search Console request carries an AbortSignal', async (t) => {
  const srv = await withServer(t, () => ({ status: 200, body: {} }));
  const signals = [];
  const fetch = (url, init) => {
    signals.push({ url: String(url), signal: init?.signal });
    return globalThis.fetch(url, init);
  };
  const { client } = makeClient(srv.base, { fetch });

  await client.listSites();
  await client.searchAnalytics({ startDate: '2026-09-01', endDate: '2026-09-28', dimensions: ['page'] });
  await client.submitSitemap('https://example.com/sitemap.xml');
  await client.inspectUrl('https://example.com/a');

  assert.equal(signals.length, 4);
  for (const { url, signal } of signals) {
    assert.ok(signal instanceof AbortSignal, `${url} has an AbortSignal`);
    assert.equal(signal.aborted, false, url);
  }
});

test('a network failure while refreshing the OAuth token rejects GSC_NETWORK', async (t) => {
  const credsPath = await tempCreds(t, { client_id: 'cid', client_secret: 'csec', refresh_token: '1//refresh' });

  for (const [name, error] of NETWORK_ERRORS) {
    await assert.rejects(
      tokenFromRefresh({ credsPath, fetch: throwingFetch(error).fetch, tokenUrl: 'https://example.invalid/token', site: 'example.com' }),
      (err) => {
        assert.equal(err.code, 'GSC_NETWORK', name);
        return true;
      },
    );
  }
});
