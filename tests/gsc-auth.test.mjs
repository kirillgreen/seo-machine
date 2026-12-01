// Search Console OAuth loopback — acceptance tests for scripts/gsc-auth.mjs.
//
// Harness: a fresh temp `home` per test; the mock server (tests/helpers/mock-server.mjs)
// plays the token endpoint (`${base}/token`) and the Search Console API (`apiBase`).
// `authBase` is never fetched. `random(n)` is deterministic (n bytes of 0x07), so the
// PKCE verifier, its S256 challenge and the state are computable here.
// `openBrowser(url)` is the test's browser: it parses the consent URL and drives the
// loopback listener over raw node:http (agent: false, so no pooled keep-alive socket
// can mask whether the listener closed).
// No real network, no real browser, no gcloud.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm, chmod, symlink } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { runGscAuth } from '../scripts/gsc-auth.mjs';
import { tokenFromRefresh } from '../scripts/lib/gsc.mjs';
import { credentialsPath } from '../scripts/lib/workspace.mjs';
import { startMockServer } from './helpers/mock-server.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/gsc-auth.mjs', import.meta.url));

const SITE = 'https://cards.example.com/';
const HOST = 'cards.example.com';
const AUTH_BASE = 'https://accounts.example/auth';
const NOW = new Date('2026-10-13T09:30:00.000Z');
const SCOPES = 'https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/siteverification';

const CLIENT_ID = 'cid-123.apps.googleusercontent.com';
const CLIENT_SECRET = 'csecret-XYZ';
const CODE = '4/0Acode-VALUE-777';
const REFRESH = '1//refresh-DEF';
const ACCESS = 'ya29.access-ABC';
const SECRETS = [CLIENT_SECRET, CODE, encodeURIComponent(CODE), REFRESH, encodeURIComponent(REFRESH), ACCESS];

const random = (n) => Buffer.alloc(n, 7);
const VERIFIER = Buffer.alloc(32, 7).toString('base64url');
const STATE = Buffer.alloc(16, 7).toString('hex');
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

const INSTALLED_CLIENT = {
  installed: {
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
    redirect_uris: ['http://localhost'],
  },
};

const TOKEN_BODY = {
  access_token: ACCESS,
  refresh_token: REFRESH,
  expires_in: 3599,
  scope: SCOPES,
  token_type: 'Bearer',
};

const CARDS_SITES = [{ siteUrl: 'https://cards.example.com/', permissionLevel: 'siteOwner' }];

// ─── Helpers ───────────────────────────────────────────────────────────

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t, { client = INSTALLED_CLIENT, tokenBody = TOKEN_BODY, sites = CARDS_SITES } = {}) {
  const home = await tempDir(t, 'gsc-auth-home-');
  const clientDir = await tempDir(t, 'gsc-auth-client-');
  const clientPath = path.join(clientDir, 'client_secret.json');
  await writeFile(clientPath, JSON.stringify(client));
  const srv = await startMockServer((req) => {
    if (req.method === 'POST' && req.url === '/token') return { status: 200, body: tokenBody };
    if (req.method === 'GET' && req.url === '/webmasters/v3/sites') return { status: 200, body: { siteEntry: sites } };
    return { status: 404, body: { error: { message: 'not found' } } };
  });
  t.after(() => srv.close());
  const credsPath = await credentialsPath({ site: SITE, home });
  return { home, clientPath, srv, credsPath };
}

function run(ctx, openBrowser, overrides = {}) {
  return runGscAuth({
    site: SITE,
    clientPath: ctx.clientPath,
    home: ctx.home,
    now: NOW,
    random,
    fetch: globalThis.fetch,
    openBrowser,
    authBase: AUTH_BASE,
    tokenUrl: `${ctx.srv.base}/token`,
    apiBase: ctx.srv.base,
    timeoutMs: 5000,
    ...overrides,
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`browser GET timed out: ${url}`)));
  });
}

function callbackUrl(redirect, params) {
  const u = new URL(redirect);
  u.pathname = '/';
  u.search = new URLSearchParams(params).toString();
  return u.href;
}

// A scripted browser. `script({ redirect, state, url })` returns steps: a URL string is
// fetched (response recorded in `responses`), a function is awaited (side probes).
function browser(script = () => []) {
  const calls = [];
  const responses = [];
  let done = Promise.resolve();
  const openBrowser = (url) => {
    calls.push(url);
    const u = new URL(url);
    const ctx = { url: u, redirect: u.searchParams.get('redirect_uri'), state: u.searchParams.get('state') };
    done = (async () => {
      for (const step of script(ctx)) {
        if (typeof step === 'function') await step(ctx);
        else responses.push(await httpGet(step));
      }
    })();
    done.catch(() => {});
  };
  return { openBrowser, calls, responses, finished: () => done };
}

const happyBrowser = () =>
  browser(({ redirect, state }) => [callbackUrl(redirect, { code: CODE, state })]);

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected runGscAuth to reject');
}

function assertNoSecrets(label, text) {
  for (const s of SECRETS) {
    assert.equal(String(text).includes(s), false, `${label} must not contain secret "${s}"`);
  }
}

function assertErrorClean(err) {
  assertNoSecrets('error message', err.message);
  assertNoSecrets('error own properties', JSON.stringify({ ...err }));
}

function tryConnect(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    sock.once('connect', () => {
      sock.destroy();
      resolve('connected');
    });
    sock.once('error', (err) => resolve(err.code));
    sock.setTimeout(2000, () => {
      sock.destroy();
      resolve('timeout');
    });
  });
}

function nonLoopbackIPv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) return a.address;
    }
  }
  return null;
}

const tokenRequests = (srv) => srv.requests.filter((r) => r.url.startsWith('/token'));

async function assertAbsent(file) {
  await assert.rejects(stat(file), { code: 'ENOENT' }, `${file} must not be written`);
}

function scopeString(scopes) {
  return Array.isArray(scopes) ? scopes.join(' ') : String(scopes);
}

// ─── Acceptance criteria ───────────────────────────────────────────────

test('reads the Desktop client JSON ({ installed: { client_id, client_secret } }) and uses both values', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = happyBrowser();

  await run(ctx, b.openBrowser);
  await b.finished();

  assert.equal(new URL(b.calls[0]).searchParams.get('client_id'), CLIENT_ID);
  const [tokenReq] = tokenRequests(ctx.srv);
  const form = new URLSearchParams(tokenReq.raw);
  assert.equal(form.get('client_id'), CLIENT_ID);
  assert.equal(form.get('client_secret'), CLIENT_SECRET);
});

test('openBrowser receives exactly one consent URL on authBase with the PKCE/offline parameters', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = happyBrowser();

  await run(ctx, b.openBrowser);
  await b.finished();

  assert.equal(b.calls.length, 1);
  const u = new URL(b.calls[0]);
  assert.equal(`${u.origin}${u.pathname}`, AUTH_BASE);
  const p = u.searchParams;
  assert.equal(p.get('client_id'), CLIENT_ID);
  assert.match(p.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('scope'), SCOPES);
  assert.equal(p.get('access_type'), 'offline');
  assert.equal(p.get('prompt'), 'consent');
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.equal(p.get('code_challenge'), CHALLENGE);
  assert.equal(p.get('state'), STATE);
  // The redirect_uri is the live listener: the callback sent to it was answered.
  assert.equal(b.responses[0].status, 200);
  // The client secret never travels in the consent URL.
  assertNoSecrets('consent URL', b.calls[0]);
});

test('the listener is on 127.0.0.1 and refuses connections on a non-loopback interface', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const lan = nonLoopbackIPv4();
  let lanProbe = null;
  const b = browser(({ redirect, state }) => [
    async () => {
      if (lan) lanProbe = await tryConnect(lan, Number(new URL(redirect).port));
    },
    callbackUrl(redirect, { code: CODE, state }),
  ]);

  await run(ctx, b.openBrowser);
  await b.finished();

  const redirect = new URL(new URL(b.calls[0]).searchParams.get('redirect_uri'));
  assert.equal(redirect.hostname, '127.0.0.1');
  assert.equal(b.responses[0].status, 200);
  if (lan) {
    assert.equal(lanProbe, 'ECONNREFUSED', `listener must not accept on ${lan}`);
  } else {
    t.diagnostic('no non-loopback IPv4 on this machine; interface sub-assertion skipped');
  }
});

test('the callback triggers one form-encoded token POST with code, client, redirect_uri and the PKCE verifier; the browser gets a 200 close-the-window page', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = happyBrowser();

  await run(ctx, b.openBrowser);
  await b.finished();

  const consent = new URL(b.calls[0]).searchParams;
  const reqs = tokenRequests(ctx.srv);
  assert.equal(reqs.length, 1);
  const [req] = reqs;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/token');
  assert.match(req.headers['content-type'], /^application\/x-www-form-urlencoded/);
  const form = new URLSearchParams(req.raw);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), CODE);
  assert.equal(form.get('client_id'), CLIENT_ID);
  assert.equal(form.get('client_secret'), CLIENT_SECRET);
  assert.equal(form.get('redirect_uri'), consent.get('redirect_uri'));
  assert.equal(form.get('code_verifier'), VERIFIER);
  assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), consent.get('code_challenge'));

  const [page] = b.responses;
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'] ?? '', /^text\/html/);
  assert.match(page.body, /close/i);
  assertNoSecrets('browser HTML', page.body);
  // Secrets only ever travel in a request body, never in a URL.
  for (const r of ctx.srv.requests) assertNoSecrets(`request URL ${r.method} ${r.url}`, r.url);
});

test('stores exactly { client_id, client_secret, refresh_token, scopes, created_at } at <home>/.config/seo-machine/<host>.json, file 0600, new dir 0700', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = happyBrowser();

  const result = await run(ctx, b.openBrowser);
  await b.finished();

  const expected = path.join(ctx.home, '.config', 'seo-machine', `${HOST}.json`);
  assert.equal(ctx.credsPath, expected);
  assert.equal(result.credentialsPath, expected);

  assert.equal((await stat(expected)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(expected))).mode & 0o777, 0o700);

  const stored = JSON.parse(await readFile(expected, 'utf8'));
  assert.deepEqual(Object.keys(stored).sort(), ['client_id', 'client_secret', 'created_at', 'refresh_token', 'scopes']);
  assert.equal(stored.client_id, CLIENT_ID);
  assert.equal(stored.client_secret, CLIENT_SECRET);
  assert.equal(stored.refresh_token, REFRESH);
  assert.equal(stored.created_at, NOW.toISOString());
  assert.equal(scopeString(stored.scopes), SCOPES);
});

test('tokenFromRefresh from scripts/lib/gsc.mjs reads the stored file and gets an access token', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = happyBrowser();

  const result = await run(ctx, b.openBrowser);
  await b.finished();
  const before = ctx.srv.requests.length;

  const token = await tokenFromRefresh({
    credsPath: result.credentialsPath,
    fetch: globalThis.fetch,
    tokenUrl: `${ctx.srv.base}/token`,
    site: SITE,
  });

  assert.equal(token, ACCESS);
  const refreshReq = ctx.srv.requests.slice(before).find((r) => r.url === '/token');
  const form = new URLSearchParams(refreshReq.raw);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), REFRESH);
  assert.equal(form.get('client_id'), CLIENT_ID);
  assert.equal(form.get('client_secret'), CLIENT_SECRET);
});

test('verify-after lists properties with the new token and returns { credentialsPath, sites, match } with no secrets', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = happyBrowser();

  const result = await run(ctx, b.openBrowser);
  await b.finished();

  const sitesReqs = ctx.srv.requests.filter((r) => r.url === '/webmasters/v3/sites');
  assert.equal(sitesReqs.length, 1);
  assert.equal(sitesReqs[0].method, 'GET');
  assert.equal(sitesReqs[0].headers.authorization, `Bearer ${ACCESS}`);

  assert.deepEqual(result, {
    credentialsPath: ctx.credsPath,
    sites: [{ siteUrl: 'https://cards.example.com/', permissionLevel: 'siteOwner' }],
    match: 'https://cards.example.com/',
  });
  assertNoSecrets('returned object', JSON.stringify(result));
});

test('match takes sc-domain:<host>, then https://<host>/, then http://<host>/ regardless of list order', { timeout: 20000 }, async (t) => {
  const cases = [
    {
      sites: [
        { siteUrl: 'http://cards.example.com/', permissionLevel: 'siteOwner' },
        { siteUrl: 'https://cards.example.com/', permissionLevel: 'siteOwner' },
        { siteUrl: 'sc-domain:cards.example.com', permissionLevel: 'siteFullUser' },
      ],
      match: 'sc-domain:cards.example.com',
    },
    {
      sites: [
        { siteUrl: 'http://cards.example.com/', permissionLevel: 'siteOwner' },
        { siteUrl: 'https://cards.example.com/', permissionLevel: 'siteOwner' },
      ],
      match: 'https://cards.example.com/',
    },
    {
      sites: [
        { siteUrl: 'https://other.example/', permissionLevel: 'siteOwner' },
        { siteUrl: 'http://cards.example.com/', permissionLevel: 'siteRestrictedUser' },
      ],
      match: 'http://cards.example.com/',
    },
  ];
  for (const c of cases) {
    const ctx = await setup(t, { sites: c.sites });
    const b = happyBrowser();
    const result = await run(ctx, b.openBrowser);
    await b.finished();
    assert.deepEqual(result.sites, c.sites);
    assert.equal(result.match, c.match);
  }
});

test('match is null when no property belongs to the host', { timeout: 15000 }, async (t) => {
  const sites = [
    { siteUrl: 'https://other.example/', permissionLevel: 'siteOwner' },
    { siteUrl: 'https://cards.example.com.example/', permissionLevel: 'siteOwner' },
    { siteUrl: 'https://cards.example.com/blog/', permissionLevel: 'siteOwner' },
  ];
  const ctx = await setup(t, { sites });
  const b = happyBrowser();

  const result = await run(ctx, b.openBrowser);
  await b.finished();

  assert.deepEqual(result.sites, sites);
  assert.equal(result.match, null);
  assert.equal(result.credentialsPath, ctx.credsPath);
});

test('after a successful callback the listener port refuses new connections', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = happyBrowser();

  await run(ctx, b.openBrowser);
  await b.finished();

  const port = Number(new URL(new URL(b.calls[0]).searchParams.get('redirect_uri')).port);
  assert.equal(b.responses[0].status, 200);
  assert.equal(await tryConnect('127.0.0.1', port), 'ECONNREFUSED');
});

// ─── Edge cases ────────────────────────────────────────────────────────

test('a request without code or error (/favicon.ico) gets 404 and the flow keeps waiting for the real callback', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = browser(({ redirect, state }) => [
    new URL('/favicon.ico', redirect).href,
    callbackUrl(redirect, { code: CODE, state }),
  ]);

  const result = await run(ctx, b.openBrowser);
  await b.finished();

  assert.equal(b.responses.length, 2);
  assert.equal(b.responses[0].status, 404);
  assert.equal(b.responses[1].status, 200);
  assert.equal(tokenRequests(ctx.srv).length, 1);
  assert.equal(result.match, 'https://cards.example.com/');
  for (const r of b.responses) assertNoSecrets('browser HTML', r.body);
});

test('an existing credential file for the host is replaced atomically (new inode, no temp left) and stays 0600', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const dir = path.dirname(ctx.credsPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(ctx.credsPath, JSON.stringify({ client_id: 'old', client_secret: 'old', refresh_token: 'old' }), { mode: 0o600 });
  const sibling = path.join(dir, 'other.example.json');
  await writeFile(sibling, '{"keep":true}', { mode: 0o600 });
  const oldIno = (await stat(ctx.credsPath)).ino;
  const b = happyBrowser();

  await run(ctx, b.openBrowser);
  await b.finished();

  const st = await stat(ctx.credsPath);
  assert.equal(st.mode & 0o777, 0o600);
  assert.notEqual(st.ino, oldIno, 'file must be replaced by rename, not rewritten in place');
  const stored = JSON.parse(await readFile(ctx.credsPath, 'utf8'));
  assert.equal(stored.refresh_token, REFRESH);
  assert.equal(stored.client_id, CLIENT_ID);
  assert.deepEqual((await readdir(dir)).sort(), [`${HOST}.json`, 'other.example.json']);
  assert.equal(await readFile(sibling, 'utf8'), '{"keep":true}');
});

// ─── Error cases ───────────────────────────────────────────────────────

test('a callback with a different state rejects AUTH_STATE_MISMATCH, browser gets 400, no token request, no file', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = browser(({ redirect }) => [callbackUrl(redirect, { code: CODE, state: 'f'.repeat(32) })]);

  const err = await rejection(run(ctx, b.openBrowser));
  await b.finished();

  assert.equal(err.code, 'AUTH_STATE_MISMATCH');
  assert.equal(b.responses.length, 1);
  assert.equal(b.responses[0].status, 400);
  assert.equal(tokenRequests(ctx.srv).length, 0);
  await assertAbsent(ctx.credsPath);
  assertErrorClean(err);
  assertNoSecrets('browser HTML', b.responses[0].body);
});

test('a { web: {...} } client rejects AUTH_BAD_CLIENT naming "Desktop app", before any listener or request', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t, { client: { web: { ...INSTALLED_CLIENT.installed } } });
  const b = happyBrowser();

  const err = await rejection(run(ctx, b.openBrowser));

  assert.equal(err.code, 'AUTH_BAD_CLIENT');
  assert.match(err.message, /Desktop app/);
  assert.equal(b.calls.length, 0);
  assert.equal(ctx.srv.requests.length, 0);
  await assertAbsent(ctx.credsPath);
  assertErrorClean(err);
});

test('an installed client missing client_id or client_secret rejects AUTH_BAD_CLIENT', { timeout: 15000 }, async (t) => {
  const { client_id, client_secret, ...rest } = INSTALLED_CLIENT.installed;
  const variants = [{ installed: { ...rest, client_secret } }, { installed: { ...rest, client_id } }];
  for (const client of variants) {
    const ctx = await setup(t, { client });
    const b = happyBrowser();

    const err = await rejection(run(ctx, b.openBrowser));

    assert.equal(err.code, 'AUTH_BAD_CLIENT');
    assert.match(err.message, /Desktop app/);
    assert.equal(b.calls.length, 0);
    assert.equal(ctx.srv.requests.length, 0);
    assertErrorClean(err);
  }
});

test('the CLI with a web client exits non-zero, names "Desktop app" and prints no secret', { timeout: 20000 }, async (t) => {
  const home = await tempDir(t, 'gsc-auth-cli-home-');
  const emptyBin = await tempDir(t, 'gsc-auth-cli-bin-');
  const clientPath = path.join(home, 'client_secret.json');
  await writeFile(clientPath, JSON.stringify({ web: { ...INSTALLED_CLIENT.installed } }));
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;

  const out = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, '--site', SITE, '--client', clientPath],
      { env, timeout: 15000 },
      (error, stdout, stderr) => resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr }),
    );
  });

  assert.notEqual(out.exitCode, 0);
  assert.match(out.stderr, /Desktop app/);
  assertNoSecrets('CLI stdout', out.stdout);
  assertNoSecrets('CLI stderr', out.stderr);
  await assertAbsent(await credentialsPath({ site: SITE, home }));
});

test('?error=access_denied rejects AUTH_DENIED, no token request, no file', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = browser(({ redirect, state }) => [callbackUrl(redirect, { error: 'access_denied', state })]);

  const err = await rejection(run(ctx, b.openBrowser));
  await b.finished();

  assert.equal(err.code, 'AUTH_DENIED');
  assert.equal(b.responses.length, 1);
  assert.equal(tokenRequests(ctx.srv).length, 0);
  await assertAbsent(ctx.credsPath);
  assertErrorClean(err);
  assertNoSecrets('browser HTML', b.responses[0].body);
});

test('a token response without refresh_token rejects AUTH_NO_REFRESH telling the user to remove access and rerun; no file', { timeout: 15000 }, async (t) => {
  const { refresh_token, ...noRefresh } = TOKEN_BODY;
  const ctx = await setup(t, { tokenBody: noRefresh });
  const b = happyBrowser();

  const err = await rejection(run(ctx, b.openBrowser));
  await b.finished();

  assert.equal(err.code, 'AUTH_NO_REFRESH');
  assert.match(err.message, /remov/i);
  assert.match(err.message, /access/i);
  assert.match(err.message, /Google account/i);
  assert.match(err.message, /again/i);
  assert.equal(tokenRequests(ctx.srv).length, 1);
  await assertAbsent(ctx.credsPath);
  assertErrorClean(err);
  for (const r of b.responses) assertNoSecrets('browser HTML', r.body);
});

test('no callback within timeoutMs rejects AUTH_TIMEOUT and the listener is closed', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const calls = [];
  const openBrowser = (url) => {
    calls.push(url);
  };

  const started = Date.now();
  const err = await rejection(run(ctx, openBrowser, { timeoutMs: 200 }));
  const elapsed = Date.now() - started;

  assert.equal(err.code, 'AUTH_TIMEOUT');
  assert.ok(elapsed < 3000, `should time out near 200 ms, took ${elapsed} ms`);
  assert.equal(calls.length, 1);
  const port = Number(new URL(new URL(calls[0]).searchParams.get('redirect_uri')).port);
  assert.equal(await tryConnect('127.0.0.1', port), 'ECONNREFUSED');
  assert.equal(ctx.srv.requests.length, 0);
  await assertAbsent(ctx.credsPath);
  assertErrorClean(err);
});

// ─── Security review hardening ─────────────────────────────────────────

const portOf = (redirect) => Number(new URL(redirect).port);

// One raw HTTP/1.1 exchange over a plain socket, so the test controls the
// request line and the Host header byte for byte. Resolves when the server
// closes the connection (or after 1.5 s without a close) with the status.
function rawHttp(port, text) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let buf = '';
    sock.setTimeout(1500, () => sock.destroy());
    sock.on('connect', () => sock.write(text));
    sock.on('data', (d) => {
      buf += d;
    });
    sock.on('error', () => {});
    sock.on('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(buf)?.[1] ?? 0), text: buf }));
  });
}

const settled = (promise) => promise.then(() => null, (err) => err);

test('M1: request paths that are not parseable URLs (//%5B/, //[, //a%20b/) get a 404, the process survives and the flow completes', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const raws = [];
  const b = browser(({ redirect, state }) => [
    async () => {
      const port = portOf(redirect);
      for (const p of ['//%5B/', '//[', '//a%20b/']) {
        raws.push(await rawHttp(port, `GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
      }
    },
    callbackUrl(redirect, { code: CODE, state }),
  ]);

  const result = await run(ctx, b.openBrowser);
  const browserErr = await settled(b.finished());

  assert.deepEqual(raws.map((r) => r.status), [404, 404, 404]);
  assert.equal(browserErr, null);
  assert.equal(b.responses[0].status, 200);
  assert.equal(tokenRequests(ctx.srv).length, 1);
  assert.equal(result.match, 'https://cards.example.com/');
  for (const r of raws) assertNoSecrets('raw response', r.text);
});

test('Host check: a callback whose Host is not 127.0.0.1:<port> gets 400 and is ignored even with the right state (DNS rebinding)', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const forged = [];
  const b = browser(({ redirect, state }) => [
    async () => {
      const port = portOf(redirect);
      for (const host of ['evil.example', `localhost:${port}`, '127.0.0.1']) {
        forged.push(await rawHttp(port, `GET /?code=EVIL-CODE&state=${state} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      }
    },
    callbackUrl(redirect, { code: CODE, state }),
  ]);

  const result = await run(ctx, b.openBrowser);
  const browserErr = await settled(b.finished());

  assert.deepEqual(forged.map((r) => r.status), [400, 400, 400]);
  assert.equal(browserErr, null);
  assert.equal(b.responses[0].status, 200);
  const reqs = tokenRequests(ctx.srv);
  assert.equal(reqs.length, 1);
  assert.equal(new URLSearchParams(reqs[0].raw).get('code'), CODE);
  assert.equal(result.match, 'https://cards.example.com/');
  for (const r of forged) assertNoSecrets('raw response', r.text);
});

test('M3: a token response whose scope lacks webmasters rejects AUTH_SCOPE_DENIED, writes no file and calls no Search Console API', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t, { tokenBody: { ...TOKEN_BODY, scope: 'https://www.googleapis.com/auth/siteverification' } });
  const b = happyBrowser();

  const err = await rejection(run(ctx, b.openBrowser));
  await b.finished();

  assert.equal(err.code, 'AUTH_SCOPE_DENIED');
  assert.match(err.message, /Search Console/);
  assert.match(err.message, /not granted/);
  assert.match(err.message, /again/);
  assert.match(err.message, /tick/i);
  assert.equal(tokenRequests(ctx.srv).length, 1);
  assert.equal(ctx.srv.requests.filter((r) => r.url.startsWith('/webmasters')).length, 0);
  await assertAbsent(ctx.credsPath);
  assertErrorClean(err);
});

test('M3: the stored scopes are the granted scope string; the requested scopes only when the response has no scope field', { timeout: 20000 }, async (t) => {
  const WEBMASTERS = 'https://www.googleapis.com/auth/webmasters';
  const cases = [
    { tokenBody: { ...TOKEN_BODY, scope: WEBMASTERS }, stored: WEBMASTERS },
    { tokenBody: (({ scope, ...rest }) => rest)(TOKEN_BODY), stored: SCOPES },
  ];
  for (const c of cases) {
    const ctx = await setup(t, { tokenBody: c.tokenBody });
    const b = happyBrowser();

    const result = await run(ctx, b.openBrowser);
    await b.finished();

    const stored = JSON.parse(await readFile(ctx.credsPath, 'utf8'));
    assert.equal(scopeString(stored.scopes), c.stored);
    assert.equal(result.match, 'https://cards.example.com/');
    assertNoSecrets('returned object', JSON.stringify(result));
  }
});

test('L1: an error value outside [a-z_]{1,64} is not echoed: AUTH_DENIED says "unknown" and carries no control bytes', { timeout: 20000 }, async (t) => {
  for (const error of ['\x1b[31mX', 'a'.repeat(65)]) {
    const ctx = await setup(t);
    const b = browser(({ redirect, state }) => [callbackUrl(redirect, { error, state })]);

    const err = await rejection(run(ctx, b.openBrowser));
    await b.finished();

    assert.equal(err.code, 'AUTH_DENIED');
    assert.equal(err.message.includes('\x1b'), false, `message must not carry ESC: ${JSON.stringify(err.message)}`);
    assert.equal(err.message.includes(error), false);
    assert.match(err.message, /\(unknown\)/);
    assertErrorClean(err);
  }
});

// Makes the next ServerResponse.end() in this process run `impl` instead of
// sending: it simulates a callback connection that drops, or a page that never
// flushes, between the listener deciding the outcome and the response finishing.
function interceptNextResponseEnd(t, impl) {
  const proto = http.ServerResponse.prototype;
  const original = proto.end;
  const restore = () => {
    proto.end = original;
  };
  proto.end = function intercepted() {
    restore();
    impl(this);
    return this;
  };
  t.after(restore);
}

const deadline = (ms) => new Promise((resolve) => setTimeout(() => resolve('hung'), ms).unref());

test('L2: a callback whose connection drops before the page is sent still settles the flow (the outcome is not lost)', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  const b = browser(({ redirect, state }) => [
    async () => {
      interceptNextResponseEnd(t, (res) => res.socket.destroy());
      await httpGet(callbackUrl(redirect, { code: CODE, state })).catch(() => {});
    },
  ]);

  const started = Date.now();
  const outcome = await Promise.race([run(ctx, b.openBrowser, { timeoutMs: 4000 }), deadline(3000)]);
  await b.finished();

  assert.notEqual(outcome, 'hung', 'the flow never settled after the callback connection dropped');
  assert.ok(Date.now() - started < 3000, 'settled on the dropped connection, not on the timeout');
  assert.equal(outcome.match, 'https://cards.example.com/');
  assert.equal(tokenRequests(ctx.srv).length, 1);
  assertNoSecrets('returned object', JSON.stringify(outcome));
});

test('L2: a callback whose page never finishes still settles by timeoutMs with the decided outcome, and the listener closes', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  let port;
  const b = browser(({ redirect }) => [
    async () => {
      port = portOf(redirect);
      interceptNextResponseEnd(t, () => {});
      await httpGet(callbackUrl(redirect, { code: CODE, state: 'f'.repeat(32) })).catch(() => {});
    },
  ]);

  const outcome = await Promise.race([settled(run(ctx, b.openBrowser, { timeoutMs: 400 })), deadline(3000)]);
  await b.finished();

  assert.notEqual(outcome, 'hung', 'the flow never settled although timeoutMs (400 ms) had passed');
  assert.equal(outcome.code, 'AUTH_STATE_MISMATCH');
  assert.equal(await tryConnect('127.0.0.1', port), 'ECONNREFUSED');
  assert.equal(tokenRequests(ctx.srv).length, 0);
  await assertAbsent(ctx.credsPath);
  assertErrorClean(outcome);
});

test('L4: an existing ~/.config/seo-machine with mode 0755 is tightened to 0700 by a successful run', { timeout: 15000, skip: process.platform === 'win32' }, async (t) => {
  const ctx = await setup(t);
  const dir = path.dirname(ctx.credsPath);
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o755);
  const b = happyBrowser();

  await run(ctx, b.openBrowser);
  await b.finished();

  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(ctx.credsPath)).mode & 0o777, 0o600);
});

test('L4: a ~/.config/seo-machine that is a symlink is refused with AUTH_UNSAFE_DIR and nothing is written through it', { timeout: 15000, skip: process.platform === 'win32' }, async (t) => {
  const ctx = await setup(t);
  const elsewhere = await tempDir(t, 'gsc-auth-elsewhere-');
  await mkdir(path.join(ctx.home, '.config'), { recursive: true });
  await symlink(elsewhere, path.dirname(ctx.credsPath));
  const b = happyBrowser();

  const err = await rejection(run(ctx, b.openBrowser));
  await b.finished();

  assert.equal(err.code, 'AUTH_UNSAFE_DIR');
  assert.deepEqual(await readdir(elsewhere), []);
  assertErrorClean(err);
});

test('L5: the CLI sets the exit code instead of calling process.exit (usage, missing client, bad client)', { timeout: 30000 }, async (t) => {
  const home = await tempDir(t, 'gsc-auth-cli-home-');
  const emptyBin = await tempDir(t, 'gsc-auth-cli-bin-');
  const spyDir = await tempDir(t, 'gsc-auth-cli-spy-');
  const spy = path.join(spyDir, 'exit-spy.mjs');
  await writeFile(
    spy,
    "import { writeSync } from 'node:fs';\nconst exit = process.exit;\nprocess.exit = (code) => {\n  writeSync(2, 'PROCESS_EXIT_CALLED\\n');\n  exit(code);\n};\n",
  );
  const webClient = path.join(home, 'web_client.json');
  await writeFile(webClient, JSON.stringify({ web: { ...INSTALLED_CLIENT.installed } }));
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;

  const cli = (args) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--import', pathToFileURL(spy).href, SCRIPT, ...args],
        { env, timeout: 15000 },
        (error, stdout, stderr) => resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr }),
      );
    });

  const cases = [
    { args: [], exitCode: 2, stderr: /usage/ },
    { args: ['--site', SITE], exitCode: 2, stderr: /--client/ },
    { args: ['--site', SITE, '--client', webClient], exitCode: 1, stderr: /Desktop app/ },
  ];
  for (const c of cases) {
    const out = await cli(c.args);
    assert.equal(out.stderr.includes('PROCESS_EXIT_CALLED'), false, `process.exit called for ${JSON.stringify(c.args)}`);
    assert.equal(out.exitCode, c.exitCode, `exit code for ${JSON.stringify(c.args)}: ${out.stderr}`);
    assert.match(out.stderr, c.stderr);
    assertNoSecrets('CLI stdout', out.stdout);
    assertNoSecrets('CLI stderr', out.stderr);
  }
  await assertAbsent(await credentialsPath({ site: SITE, home }));
});

const STORED_CLIENT_ID = 'stored-cid-456.apps.googleusercontent.com';
const STORED_SECRET = 'stored-csecret-QRS';
const OLD_REFRESH = '1//old-refresh-GHI';

test('L6: without a client file, re-auth reuses client_id and client_secret from the stored credential for the host', { timeout: 15000 }, async (t) => {
  const ctx = await setup(t);
  await mkdir(path.dirname(ctx.credsPath), { recursive: true, mode: 0o700 });
  await writeFile(
    ctx.credsPath,
    JSON.stringify({ client_id: STORED_CLIENT_ID, client_secret: STORED_SECRET, refresh_token: OLD_REFRESH, scopes: SCOPES, created_at: '2026-01-01T00:00:00.000Z' }),
    { mode: 0o600 },
  );
  const b = happyBrowser();

  const result = await run(ctx, b.openBrowser, { clientPath: undefined });
  await b.finished();

  assert.equal(new URL(b.calls[0]).searchParams.get('client_id'), STORED_CLIENT_ID);
  const form = new URLSearchParams(tokenRequests(ctx.srv)[0].raw);
  assert.equal(form.get('client_id'), STORED_CLIENT_ID);
  assert.equal(form.get('client_secret'), STORED_SECRET);
  const stored = JSON.parse(await readFile(ctx.credsPath, 'utf8'));
  assert.equal(stored.client_id, STORED_CLIENT_ID);
  assert.equal(stored.client_secret, STORED_SECRET);
  assert.equal(stored.refresh_token, REFRESH);
  assert.equal(stored.created_at, NOW.toISOString());
  assert.equal(result.match, 'https://cards.example.com/');
  for (const s of [STORED_SECRET, OLD_REFRESH]) {
    assert.equal(JSON.stringify(result).includes(s), false, 'returned object leaks a stored secret');
    assert.equal(b.calls[0].includes(s), false, 'consent URL leaks a stored secret');
  }
  assertNoSecrets('returned object', JSON.stringify(result));
});

test('L6: without a client file and with no complete stored client, rejects AUTH_NO_CLIENT naming --client, before any listener or request', { timeout: 20000 }, async (t) => {
  const stores = [
    null,
    JSON.stringify({ client_id: STORED_CLIENT_ID, refresh_token: OLD_REFRESH }),
    `{ "client_id": "${STORED_CLIENT_ID}", "client_secret": "${STORED_SECRET}", `,
  ];
  for (const content of stores) {
    const ctx = await setup(t);
    if (content !== null) {
      await mkdir(path.dirname(ctx.credsPath), { recursive: true, mode: 0o700 });
      await writeFile(ctx.credsPath, content, { mode: 0o600 });
    }
    const b = happyBrowser();

    const err = await rejection(run(ctx, b.openBrowser, { clientPath: undefined }));

    assert.equal(err.code, 'AUTH_NO_CLIENT');
    assert.match(err.message, /--client/);
    assert.equal(b.calls.length, 0);
    assert.equal(ctx.srv.requests.length, 0);
    assertErrorClean(err);
    for (const s of [STORED_SECRET, OLD_REFRESH]) {
      assert.equal(err.message.includes(s), false, 'error leaks a stored secret');
      assert.equal(JSON.stringify({ ...err }).includes(s), false, 'error properties leak a stored secret');
    }
  }
});
