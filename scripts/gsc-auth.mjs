// Search Console OAuth for users without gcloud ADC: runs the installed-app
// loopback flow with the user's own Desktop client (PKCE S256, random state,
// one-shot listener on 127.0.0.1), stores the refresh token in a 0600 file under
// ~/.config/seo-machine/ and proves it by listing Search Console properties.
// A re-auth without --client reuses the client stored with the host's credential.
// The client secret, auth code, refresh and access tokens never reach stdout,
// stderr, errors, return values or the browser page.

import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createGscClient, pickProperty } from './lib/gsc.mjs';
import { credentialsPath, siteHost } from './lib/workspace.mjs';
import { parseFlags } from './lib/args.mjs';

const DEFAULT_AUTH_BASE = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const WEBMASTERS_SCOPE = 'https://www.googleapis.com/auth/webmasters';
const SCOPE = `${WEBMASTERS_SCOPE} https://www.googleapis.com/auth/siteverification`;
const USAGE = [
  'usage: node scripts/gsc-auth.mjs --site <site> [--client <client_secret.json>]',
  '  --client is required the first time; a re-auth reuses the client stored for the site',
].join('\n');

const PAGES = {
  done: 'Search Console is connected. You can close this window.',
  denied: 'Access was not granted. You can close this window.',
  mismatch: 'This sign-in response does not belong to the running command. You can close this window.',
};

function authError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const badClient = (detail) =>
  authError('AUTH_BAD_CLIENT', `${detail}; expected an OAuth client of type "Desktop app" ({ "installed": { ... } })`);

// The Desktop client's id and secret. A parse failure is reported without the
// parser's message, which can quote the file (and the secret) back.
async function readClient(clientPath) {
  let json;
  try {
    json = JSON.parse(await readFile(clientPath, 'utf8'));
  } catch (err) {
    if (err.code) throw err;
    throw badClient(`${clientPath} is not valid JSON`);
  }
  const { client_id, client_secret } = json?.installed ?? {};
  if (!json?.installed) throw badClient(`${clientPath} has no "installed" client`);
  if (!client_id || !client_secret) throw badClient(`${clientPath} lacks client_id or client_secret`);
  return { client_id, client_secret };
}

// The client stored with an earlier credential for the host, for a re-auth
// without the client file. A read or parse failure counts as no stored client;
// its message is dropped because it can quote the file.
async function storedClient(credsPath, host) {
  let stored = null;
  try {
    stored = JSON.parse(await readFile(credsPath, 'utf8'));
  } catch {}
  const { client_id, client_secret } = stored ?? {};
  if (typeof client_id === 'string' && client_id && typeof client_secret === 'string' && client_secret) {
    return { client_id, client_secret };
  }
  throw authError('AUTH_NO_CLIENT', `No stored OAuth client for ${host}; pass --client <client_secret.json> (the Desktop client file)`);
}

function pkce(random) {
  const verifier = Buffer.from(random(32)).toString('base64url');
  const state = Buffer.from(random(16)).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, state, challenge };
}

function sendPage(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
  res.end(`<!doctype html><meta charset="utf-8"><title>seo-machine</title><p>${text}</p>\n`);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' });
  res.end(text);
}

// Starts the one-shot listener on 127.0.0.1. `redirectUri` is known once it is
// listening; `code` settles with the auth code, or rejects on a mismatched state,
// a denial or the timeout. The listener is closed in every case.
async function startListener({ state, timeoutMs }) {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const origin = `127.0.0.1:${port}`;

  const closed = new Promise((resolve) => server.once('close', resolve));
  let timer;
  const shutdown = () => {
    clearTimeout(timer);
    if (!server.listening) return closed;
    server.close();
    server.closeAllConnections();
    return closed;
  };

  const code = new Promise((resolve, reject) => {
    // The first callback decides the outcome, which runs once its response has
    // closed: sent, or its connection dropped. The timer stays armed until the
    // outcome runs, so a response that never closes cannot stall the flow.
    let decided = null;
    let done = false;
    const finish = (outcome) => {
      if (done) return;
      done = true;
      shutdown().then(outcome);
    };
    const timedOut = () => reject(authError('AUTH_TIMEOUT', `No sign-in response within ${timeoutMs} ms`));
    timer = setTimeout(() => finish(decided ?? timedOut), timeoutMs);

    const settle = (res, status, page, outcome) => {
      decided = outcome;
      res.once('close', () => finish(outcome));
      sendPage(res, status, page);
    };

    server.on('request', (req, res) => {
      // A page on another origin that resolves to 127.0.0.1 (DNS rebinding)
      // carries its own Host; only the redirect URI's origin is answered.
      if (req.headers.host !== origin) return sendText(res, 400, 'Bad request\n');
      // The query is parsed without URL: a path like //%5B/ makes URL throw.
      const q = req.url.indexOf('?');
      const params = new URLSearchParams(q === -1 ? '' : req.url.slice(q + 1));
      if (decided || (!params.has('code') && !params.has('error'))) return sendText(res, 404, 'Not found\n');
      if (params.get('state') !== state) {
        settle(res, 400, PAGES.mismatch, () =>
          reject(authError('AUTH_STATE_MISMATCH', 'The sign-in response carried an unexpected state; run the command again')),
        );
      } else if (params.has('error')) {
        // Google's error codes are lowercase words; anything else is not echoed.
        const reason = /^[a-z_]{1,64}$/.test(params.get('error')) ? params.get('error') : 'unknown';
        settle(res, 200, PAGES.denied, () => reject(authError('AUTH_DENIED', `Google sign-in was not granted (${reason})`)));
      } else {
        const value = params.get('code');
        settle(res, 200, PAGES.done, () => resolve(value));
      }
    });
  });

  return { redirectUri: `http://${origin}`, code, shutdown };
}

function consentUrl({ authBase, client_id, redirectUri, challenge, state }) {
  const url = new URL(authBase);
  url.search = new URLSearchParams({
    client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state,
  }).toString();
  return url.href;
}

async function exchangeCode({ fetch, tokenUrl, code, client, redirectUri, verifier }) {
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = typeof data.error === 'string' ? `: ${data.error}` : '';
    throw authError(`AUTH_HTTP_${res.status}`, `Token exchange failed with HTTP ${res.status}${reason}`);
  }
  // The consent screen lets the user untick each scope; `scope` lists what was
  // granted. Without the field the requested scopes stand.
  const scopes = typeof data.scope === 'string' ? data.scope : SCOPE;
  if (!scopes.split(/\s+/).includes(WEBMASTERS_SCOPE)) {
    throw authError(
      'AUTH_SCOPE_DENIED',
      'Search Console access was not granted on the consent screen; run the command again and tick the Search Console permission',
    );
  }
  if (!data.refresh_token) {
    throw authError(
      'AUTH_NO_REFRESH',
      "Google returned no refresh token. Remove this app's access in your Google Account (Security → Third-party access), then run the command again",
    );
  }
  return { access_token: data.access_token, refresh_token: data.refresh_token, scopes };
}

// The credentials folder must be a real directory of this user, not a symlink
// to somewhere else; one created earlier with a looser mode is tightened.
async function securePrivateDir(dir) {
  const st = await lstat(dir);
  const owned = process.platform === 'win32' || st.uid === process.getuid();
  if (!st.isDirectory() || !owned) {
    throw authError('AUTH_UNSAFE_DIR', `${dir} is not a directory owned by you; remove it, then run the command again`);
  }
  await chmod(dir, 0o700);
}

// Writes the credential atomically: a 0600 temp file in the same 0700 dir,
// renamed over the target.
async function storeCredentials(file, creds) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await securePrivateDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(creds, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function runGscAuth({
  site,
  clientPath,
  home,
  now,
  fetch = globalThis.fetch,
  openBrowser,
  random = randomBytes,
  authBase = DEFAULT_AUTH_BASE,
  tokenUrl = DEFAULT_TOKEN_URL,
  apiBase,
  timeoutMs = 300000,
}) {
  const host = siteHost(site);
  const credsPath = await credentialsPath({ site, home });
  const client = clientPath ? await readClient(clientPath) : await storedClient(credsPath, host);
  const { verifier, state, challenge } = pkce(random);

  const listener = await startListener({ state, timeoutMs });
  const { redirectUri } = listener;
  let code;
  try {
    openBrowser(consentUrl({ authBase, client_id: client.client_id, redirectUri, challenge, state }));
    code = await listener.code;
  } finally {
    await listener.shutdown();
  }

  const tokens = await exchangeCode({ fetch, tokenUrl, code, client, redirectUri, verifier });
  await storeCredentials(credsPath, {
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: tokens.refresh_token,
    scopes: tokens.scopes,
    created_at: now.toISOString(),
  });

  const gsc = createGscClient({ siteUrl: '', getToken: async () => tokens.access_token, fetch, apiBase });
  const sites = await gsc.listSites();
  return { credentialsPath: credsPath, sites, match: pickProperty(sites, host) };
}

// Prints the consent URL and tries the system browser; a missing opener is fine.
function defaultOpenBrowser(url) {
  process.stdout.write(`Open this URL to authorize Search Console access:\n${url}\n`);
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (opener) execFile(opener, [url], () => {});
}

// Sets process.exitCode and returns rather than calling process.exit(), which
// can cut off output still queued for a piped stdout or stderr.
async function main() {
  const { args: { site, clientPath }, unknown } = parseFlags(process.argv.slice(2), { values: { '--site': 'site', '--client': 'clientPath' } });
  if (unknown !== undefined || !site) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    const result = await runGscAuth({
      site,
      clientPath,
      home: os.homedir(),
      now: new Date(),
      openBrowser: defaultOpenBrowser,
    });
    const match = result.match ?? `no property for ${siteHost(site)}`;
    process.stdout.write(`GSC: ${result.sites.length} properties · ${match}\n`);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    if (err.code === 'AUTH_NO_CLIENT') process.stderr.write(`${USAGE}\n`);
    process.exitCode = err.code === 'AUTH_NO_CLIENT' ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
