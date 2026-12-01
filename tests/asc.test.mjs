// App Store Connect client — unit tests for scripts/lib/asc.mjs: the ES256 JWT, JSON
// requests with the error codes track acts on, lists followed through links.next, the
// segment download (gzip) and the TSV reader by header name. fetch is faked: no
// request leaves the process, and every URL is on a .invalid host. The signing key is
// generated here; no .p8 file is read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { ascJwt, createAscClient, parseTsv, firstTimeDownloads, missingColumns } from '../scripts/lib/asc.mjs';

const API = 'https://asc.invalid';
const NOW = new Date('2026-11-30T10:00:00Z');

function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey };
}

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

// A fake fetch: `routes` maps "METHOD url" to a function (request) → Response; every call is recorded.
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const call = { method, url: String(url), headers: { ...(init.headers ?? {}) }, body: init.body, redirect: init.redirect };
    calls.push(call);
    const route = routes[`${method} ${url}`];
    if (!route) throw new Error(`unexpected ${method} ${url}`);
    return route(call);
  };
  return { fetch, calls };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('ascJwt: ES256 header with kid, payload iss/iat/exp/aud with exp at most 20 minutes on, and a signature the public key verifies', () => {
  const { pem, publicKey } = testKey();
  const token = ascJwt({ keyId: 'KEY123', issuerId: 'issuer-uuid', privateKey: pem, now: NOW });
  const [head, body, sig] = token.split('.');
  assert.deepEqual(decode(head), { alg: 'ES256', kid: 'KEY123', typ: 'JWT' });
  const payload = decode(body);
  const iat = Math.floor(NOW.getTime() / 1000);
  assert.equal(payload.iss, 'issuer-uuid');
  assert.equal(payload.iat, iat);
  assert.equal(payload.aud, 'appstoreconnect-v1');
  assert.ok(payload.exp > iat && payload.exp - iat <= 1200, `exp - iat = ${payload.exp - iat}`);
  const raw = Buffer.from(sig, 'base64url');
  assert.equal(raw.length, 64, 'ES256 signs as r||s, 64 bytes (ieee-p1363), never DER');
  assert.equal(verify('SHA256', Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, raw), true);
  // Positive control: another key does not verify it.
  assert.equal(verify('SHA256', Buffer.from(`${head}.${body}`), { key: testKey().publicKey, dsaEncoding: 'ieee-p1363' }, raw), false);
});

test('getAll follows links.next on the API\'s own origin and returns every page\'s data; each request carries a Bearer JWT', async () => {
  const { pem } = testKey();
  const first = `${API}/v1/apps/1/analyticsReportRequests?filter[accessType]=ONGOING`;
  const second = `${API}/v1/apps/1/analyticsReportRequests?filter[accessType]=ONGOING&cursor=Mg`;
  const { fetch, calls } = fakeFetch({
    [`GET ${first}`]: () => json({ data: [{ id: 'a' }], links: { next: second } }),
    [`GET ${second}`]: () => json({ data: [{ id: 'b' }, { id: 'c' }], links: {} }),
  });
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW });
  const all = await client.getAll('/v1/apps/1/analyticsReportRequests?filter[accessType]=ONGOING');
  assert.deepEqual(all.map((r) => r.id), ['a', 'b', 'c']);
  assert.deepEqual(calls.map((c) => c.url), [first, second]);
  for (const c of calls) assert.match(c.headers.authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
});

test('a links.next to another host is refused before anything is sent there, so the token never leaves the API', async () => {
  const { pem } = testKey();
  const first = `${API}/v1/apps/1/analyticsReportRequests`;
  const { fetch, calls } = fakeFetch({
    [`GET ${first}`]: () => json({ data: [{ id: 'a' }], links: { next: 'https://evil.invalid/steal' } }),
  });
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW });
  await assert.rejects(client.getAll('/v1/apps/1/analyticsReportRequests'), (err) => err.code === 'ASC_BAD_LINK');
  assert.deepEqual(calls.map((c) => c.url), [first]);
});

test('HTTP errors map to the codes track acts on, and no error message carries the token', async () => {
  const { pem } = testKey();
  for (const [status, code] of [[401, 'ASC_UNAUTHORIZED'], [403, 'ASC_FORBIDDEN'], [404, 'ASC_NOT_FOUND'], [409, 'ASC_CONFLICT'], [429, 'ASC_RATE_LIMITED'], [500, 'ASC_HTTP_500']]) {
    let sent;
    const { fetch } = fakeFetch({
      [`GET ${API}/v1/x`]: (call) => {
        sent = call.headers.authorization.slice('Bearer '.length);
        return json({ errors: [{ code: 'FORBIDDEN_ERROR', title: 'nope', detail: 'role' }] }, status);
      },
    });
    const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW, sleep: async () => {} });
    const err = await client.get('/v1/x').catch((e) => e);
    assert.equal(err.code, code, String(status));
    assert.equal(err.status, status);
    assert.equal(err.message.includes(sent), false, 'the token is in the error message');
  }
  // A connection that fails is ASC_NETWORK.
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch: async () => { throw new TypeError('fetch failed'); }, apiBase: API, sleep: async () => {} });
  assert.equal((await client.get('/v1/x').catch((e) => e)).code, 'ASC_NETWORK');
});

test('post sends JSON with the Bearer token and returns the answer', async () => {
  const { pem } = testKey();
  const { fetch, calls } = fakeFetch({ [`POST ${API}/v1/analyticsReportRequests`]: () => json({ data: { id: 'req-1' } }, 201) });
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW });
  const out = await client.post('/v1/analyticsReportRequests', { data: { type: 'analyticsReportRequests' } });
  assert.equal(out.data.id, 'req-1');
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].body), { data: { type: 'analyticsReportRequests' } });
});

test('download fetches a segment without the token, gunzips it, and also reads a plain one', async () => {
  const { pem } = testKey();
  const tsv = 'Date\tCampaign\tCounts\n2026-11-02\tseo-a\t7\n';
  const { fetch, calls } = fakeFetch({
    'GET https://segments.invalid/one.gz': () => new Response(gzipSync(Buffer.from(tsv)), { status: 200 }),
    'GET https://segments.invalid/two': () => new Response(tsv, { status: 200 }),
    'GET https://segments.invalid/gone': () => new Response('', { status: 403 }),
  });
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW });
  assert.equal(await client.download('https://segments.invalid/one.gz'), tsv);
  assert.equal(await client.download('https://segments.invalid/two'), tsv);
  for (const c of calls) assert.equal(c.headers.authorization, undefined, 'a presigned segment URL gets no token');
  assert.equal((await client.download('https://segments.invalid/gone').catch((e) => e)).code, 'ASC_SEGMENT_HTTP_403');
  assert.equal((await client.download('http://segments.invalid/plain').catch((e) => e)).code, 'ASC_BAD_SEGMENT');
});

test('parseTsv reads rows by header name, with a BOM, CRLF line ends and a trailing blank line', () => {
  const table = parseTsv('﻿Counts\tCampaign\tDownload Type\r\n3\tseo-a\tFirst-time download\r\n\r\n');
  assert.deepEqual(table.header, ['Counts', 'Campaign', 'Download Type']);
  assert.deepEqual(table.rows, [{ Counts: '3', Campaign: 'seo-a', 'Download Type': 'First-time download' }]);
  assert.deepEqual(parseTsv(''), { header: [], rows: [] });
});

test('firstTimeDownloads sums Counts of first-time downloads per campaign, by header name in any column order, Download Type matched case-insensitively', () => {
  const ordered = [
    'Date\tApp Apple Identifier\tDownload Type\tSource Type\tCampaign\tPage Type\tTerritory\tCounts',
    '2026-11-02\t1234567890\tFirst-time download\tWeb referrer\tseo-a\tProduct page\tUS\t7',
    '2026-11-02\t1234567890\tfirst-time DOWNLOAD\tWeb referrer\tseo-a\tProduct page\tDE\t5',
    '2026-11-02\t1234567890\tRedownload\tWeb referrer\tseo-a\tProduct page\tUS\t40',
    '2026-11-02\t1234567890\tAuto-update\tApp Store search\t\tProduct page\tUS\t900',
    '2026-11-02\t1234567890\tFirst-time download\tApp Store search\t\tProduct page\tUS\t100',
    '2026-11-02\t1234567890\tFirst-time download\tWeb referrer\tSEO-B\tProduct page\tUS\t6',
    // Another app's row never counts for this one.
    '2026-11-02\t1111111111\tFirst-time download\tWeb referrer\tseo-a\tProduct page\tUS\t50',
  ].join('\n');
  // The same rows with the columns in another order.
  const header = ['Counts', 'Campaign', 'Territory', 'Download Type', 'App Apple Identifier', 'Date'];
  const shuffled = parseTsv(ordered).rows.map((r) => header.map((h) => r[h]).join('\t'));
  for (const text of [ordered, [header.join('\t'), ...shuffled].join('\n')]) {
    const { byCampaign, total } = firstTimeDownloads(parseTsv(text), { appId: '1234567890' });
    assert.deepEqual(Object.fromEntries(byCampaign), { 'seo-a': 12, 'seo-b': 6 });
    assert.equal(total, 118, 'every first-time download of the app, with or without a campaign');
  }
});

test('firstTimeDownloads names the columns a report lacks, Date among them', () => {
  assert.throws(() => firstTimeDownloads(parseTsv('Date\tCounts\n2026-11-02\t3\n')), (err) => {
    assert.equal(err.code, 'ASC_REPORT_COLUMNS');
    assert.match(err.message, /Download Type, Campaign/);
    return true;
  });
  assert.deepEqual(missingColumns(parseTsv('Download Type\tCampaign\tCounts\nFirst-time download\tseo-a\t3\n')), ['Date']);
  assert.deepEqual(missingColumns(parseTsv('date\tdownload type\tcampaign\tcounts\n')), [], 'found case-insensitively');
  assert.deepEqual(missingColumns(parseTsv('')), ['Date', 'Download Type', 'Campaign', 'Counts']);
});

// M2: processingDate is not trusted; each row's own Date decides. LOW (c): Apple may write
// a count with a thousands separator.
test('firstTimeDownloads keeps only rows dated inside the window, skips dates another instance gave, and returns the dates it took', () => {
  const text = [
    'Date\tApp Apple Identifier\tDownload Type\tCampaign\tCounts',
    '2026-11-01\t1234567890\tFirst-time download\tseo-a\t1000',
    '2026-11-02\t1234567890\tFirst-time download\tseo-a\t7',
    '2026-11-03\t1234567890\tFirst-time download\tseo-a\t"1,234"'.replace(/"/g, ''),
    '2026-11-03\t1234567890\tRedownload\tseo-b\t9',
    '2026-11-04\t1234567890\tFirst-time download\tseo-a\t500',
    '2026-11-05\t1234567890\tRedownload\t\t2',
    '11/06/2026\t1234567890\tFirst-time download\tseo-a\t3',
    'not a date\t1234567890\tFirst-time download\tseo-a\t800',
    '2026-11-30\t1234567890\tFirst-time download\tseo-a\t900',
  ].join('\n');
  const { byCampaign, total, dates } = firstTimeDownloads(parseTsv(text), {
    appId: '1234567890', window: { start: '2026-11-02', end: '2026-11-29' }, skip: new Set(['2026-11-04']),
  });
  assert.deepEqual(Object.fromEntries(byCampaign), { 'seo-a': 7 + 1234 + 3 });
  assert.equal(total, 7 + 1234 + 3);
  // A date with only a redownload is still a date this instance covers.
  assert.deepEqual([...dates].sort(), ['2026-11-02', '2026-11-03', '2026-11-05', '2026-11-06']);
  // Without a window nothing is clipped, and a space as the separator reads too.
  const plain = firstTimeDownloads(parseTsv('Date\tDownload Type\tCampaign\tCounts\n2026-01-01\tFirst-time download\tseo-a\t2 345\n'));
  assert.equal(plain.total, 2345);
});

test('a 2xx answer that is not JSON is ASC_BAD_RESPONSE; an empty one is an empty object; an error page keeps its status code', async () => {
  const { pem } = testKey();
  const { fetch } = fakeFetch({
    [`GET ${API}/v1/html`]: () => new Response('<html>maintenance</html>', { status: 200 }),
    [`GET ${API}/v1/empty`]: () => new Response('', { status: 200 }),
    [`GET ${API}/v1/missing`]: () => new Response('<html>not found</html>', { status: 404 }),
  });
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW });
  assert.equal((await client.get('/v1/html').catch((e) => e)).code, 'ASC_BAD_RESPONSE');
  assert.deepEqual(await client.get('/v1/empty'), {});
  assert.equal((await client.get('/v1/missing').catch((e) => e)).code, 'ASC_NOT_FOUND');
});

// LOW (e): a redirect could carry the Bearer token to another host.
test('API requests refuse redirects', async () => {
  const { pem } = testKey();
  const { fetch, calls } = fakeFetch({
    [`GET ${API}/v1/x`]: () => json({ data: [] }),
    [`POST ${API}/v1/y`]: () => json({ data: {} }, 201),
  });
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW });
  await client.get('/v1/x');
  await client.post('/v1/y', {});
  assert.deepEqual(calls.map((c) => c.redirect), ['error', 'error']);
});

// Like gsc.mjs: a rate limit, a 5xx or a dropped connection is tried three times with a
// growing wait. A POST is retried only after a 429, which Apple sends before doing anything.
test('a 429, a 5xx and a network error are retried with backoff; a POST only after a 429; a segment download too', async () => {
  const { pem } = testKey();
  const answers = (list) => {
    let n = 0;
    return () => {
      const next = list[Math.min(n++, list.length - 1)];
      if (next === 'net') throw new TypeError('fetch failed');
      return typeof next === 'number' ? json({ errors: [{ title: 'busy' }] }, next) : next();
    };
  };
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const { fetch, calls } = fakeFetch({
    [`GET ${API}/v1/flaky`]: answers([503, 'net', () => json({ data: [{ id: 'a' }] })]),
    [`GET ${API}/v1/limited`]: answers([429]),
    [`POST ${API}/v1/busy`]: answers([503, () => json({ data: {} }, 201)]),
    [`POST ${API}/v1/limited`]: answers([429, () => json({ data: { id: 'p' } }, 201)]),
    'GET https://segments.invalid/s.gz': answers([500, () => new Response(gzipSync(Buffer.from('Date\n')), { status: 200 })]),
  });
  const client = createAscClient({ keyId: 'K', issuerId: 'I', privateKey: pem, fetch, apiBase: API, clock: () => NOW, sleep });
  assert.deepEqual((await client.get('/v1/flaky')).data, [{ id: 'a' }]);
  assert.deepEqual(waits, [1000, 2000]);
  const limited = await client.get('/v1/limited').catch((e) => e);
  assert.equal(limited.code, 'ASC_RATE_LIMITED');
  assert.equal(calls.filter((c) => c.url === `${API}/v1/limited` && c.method === 'GET').length, 3, 'three attempts, then the code');
  assert.equal((await client.post('/v1/busy', {}).catch((e) => e)).code, 'ASC_HTTP_503');
  assert.equal(calls.filter((c) => c.url === `${API}/v1/busy`).length, 1, 'a POST after a 5xx is not sent again');
  assert.equal((await client.post('/v1/limited', {})).data.id, 'p');
  assert.equal(await client.download('https://segments.invalid/s.gz'), 'Date\n');
  assert.equal(calls.filter((c) => c.url === 'https://segments.invalid/s.gz').length, 2);
});

