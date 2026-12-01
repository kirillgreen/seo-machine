// Google Search Console client: sites list, Search Analytics with pagination,
// sitemap submit, URL inspection, retry on 429/5xx and network errors (each
// request times out after 30 s); access tokens from gcloud
// ADC or a stored OAuth refresh token, tried in tiers and cached. Zero runtime
// dependencies. The access token never appears in errors, return values or
// console output.

import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';

import { isNetworkError, timeoutSignal } from './net.mjs';

const DEFAULT_API_BASE = 'https://searchconsole.googleapis.com';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_ROW_LIMIT = 25000;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = 1000;
const TOKEN_TTL_MS = 50 * 60 * 1000;

function gscError(code, message, status) {
  const err = new Error(message);
  err.code = code;
  if (status !== undefined) err.status = status;
  return err;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultExec(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, stdout) => (err ? reject(err) : resolve({ stdout })));
  });
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function apiErrorMessage(body, status) {
  const msg = body?.error?.message ?? body?.error_description ?? (typeof body?.error === 'string' ? body.error : null);
  return msg ? `GSC API ${status}: ${msg}` : `GSC API ${status}`;
}

// A 403 has three causes with different answers. A rate limit (its reason says
// so, whatever the text) reads as GSC_HTTP_429, so the run stops as it does on a
// 429 instead of trying every URL. Google names the quota project (ADC user
// credentials without one) or says the API is off in that project:
// GSC_QUOTA_PROJECT. It says the user lacks permission for the site:
// GSC_NO_ACCESS. Anything else stays GSC_HTTP_403.
const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'quotaExceeded']);
const QUOTA_PROJECT_TEXT = /quota project|x-goog-user-project|has not been used in project|API .*is disabled/i;
const QUOTA_PROJECT_REASONS = new Set(['SERVICE_DISABLED', 'USER_PROJECT_DENIED', 'accessNotConfigured']);
const NO_ACCESS_TEXT = /sufficient permission|do not own this site|not part of this property/i;

function forbiddenCode(body) {
  const e = body?.error ?? {};
  const text = typeof e.message === 'string' ? e.message : '';
  const reasons = [...(Array.isArray(e.details) ? e.details : []), ...(Array.isArray(e.errors) ? e.errors : [])].map((d) => d?.reason);
  if (reasons.some((r) => RATE_LIMIT_REASONS.has(r))) return 'GSC_HTTP_429';
  if (QUOTA_PROJECT_TEXT.test(text) || reasons.some((r) => QUOTA_PROJECT_REASONS.has(r))) return 'GSC_QUOTA_PROJECT';
  if (NO_ACCESS_TEXT.test(text)) return 'GSC_NO_ACCESS';
  return 'GSC_HTTP_403';
}

const FIXES = {
  en: {
    GSC_QUOTA_PROJECT: () => 'Google refuses the current Search Console sign-in without a Google Cloud project of your own. The simplest fix is to sign in again through the Google window: open a session with the agent and say "connect Search Console". To keep the current sign-in, the agent records a Google Cloud project that has the Search Console API on',
    GSC_NO_ACCESS: (property) => `the signed-in account has no access to ${property}; add it in Search Console → Settings → Users and permissions, or sign in with an account that has access`,
  },
  ru: {
    GSC_QUOTA_PROJECT: () => 'Google не принимает нынешний вход в Search Console без своего проекта Google Cloud. Проще всего войти заново через окно Google: открой сессию с агентом и скажи «подключи Search Console». Если хочешь оставить нынешний вход, агент запишет проект Google Cloud, где включён Search Console API',
    GSC_NO_ACCESS: (property) => `у вошедшего аккаунта нет доступа к ${property}; добавь его в Search Console → Настройки → Пользователи и разрешения или войди аккаунтом с доступом`,
  },
};

// The fix for a GSC error code in the user's language, or null when the code has none.
// The owner reads it in place of the code. «подключи Search Console» is the connect
// stage's tier 2 (references/connect.md); the current sign-in is gcloud's (tier 1).
// config.json `"gsc": "later"`: the owner said «не сейчас» to Search Console. No script then
// tries ambient or stored credentials; Search Console reads as not connected until connect
// removes the mark.
export const gscLater = (config) => config?.gsc === 'later';

export function gscFix(code, { locale, property }) {
  const fix = (FIXES[locale] ?? FIXES.en)[code];
  return fix ? fix(property) : null;
}

export function createGscClient({
  siteUrl,
  getToken,
  fetch = globalThis.fetch,
  apiBase = DEFAULT_API_BASE,
  quotaProject,
  sleep = defaultSleep,
}) {
  const base = apiBase.replace(/\/+$/, '');
  const sitePath = `${base}/webmasters/v3/sites/${encodeURIComponent(siteUrl)}`;

  async function request(method, url, body) {
    for (let attempt = 1; ; attempt++) {
      const headers = { Authorization: `Bearer ${await getToken()}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (quotaProject) headers['x-goog-user-project'] = quotaProject;

      let res;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: timeoutSignal(),
        });
      } catch (err) {
        if (!isNetworkError(err)) throw err;
        if (attempt < MAX_ATTEMPTS) {
          await sleep(BACKOFF_MS * 2 ** (attempt - 1));
          continue;
        }
        throw gscError('GSC_NETWORK', `GSC API unreachable: ${err.message}`);
      }

      if (res.ok) return res;

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < MAX_ATTEMPTS) {
        await res.text().catch(() => {});
        await sleep(BACKOFF_MS * 2 ** (attempt - 1));
        continue;
      }
      const errBody = await readJson(res);
      const code = res.status === 403 ? forbiddenCode(errBody) : `GSC_HTTP_${res.status}`;
      throw gscError(code, apiErrorMessage(errBody, res.status), res.status);
    }
  }

  async function listSites() {
    const res = await request('GET', `${base}/webmasters/v3/sites`);
    const data = await readJson(res);
    return (data.siteEntry ?? []).map(({ siteUrl: url, permissionLevel }) => ({ siteUrl: url, permissionLevel }));
  }

  async function searchAnalytics({ startDate, endDate, dimensions = [], dataState = 'final', rowLimit = DEFAULT_ROW_LIMIT }) {
    const rawRows = [];
    let firstIncompleteDate = null;
    for (let startRow = 0; ; startRow += rowLimit) {
      const res = await request('POST', `${sitePath}/searchAnalytics/query`, {
        startDate,
        endDate,
        dimensions,
        rowLimit,
        startRow,
        dataState,
      });
      const data = await readJson(res);
      if (data.metadata?.firstIncompleteDate) firstIncompleteDate ??= data.metadata.firstIncompleteDate;
      const page = data.rows ?? [];
      rawRows.push(...page);
      if (page.length < rowLimit) break;
    }

    const dateIndex = dimensions.indexOf('date');
    const rows = rawRows.map(({ keys = [], clicks, impressions, ctr, position }) => {
      const row = {};
      dimensions.forEach((dim, i) => {
        row[dim] = keys[i];
      });
      Object.assign(row, { clicks, impressions, ctr, position });
      row.provisional = Boolean(firstIncompleteDate && dateIndex >= 0 && keys[dateIndex] >= firstIncompleteDate);
      return row;
    });
    return { rows, firstIncompleteDate };
  }

  async function submitSitemap(feedpath) {
    const res = await request('PUT', `${sitePath}/sitemaps/${encodeURIComponent(feedpath)}`);
    await res.text().catch(() => {});
    return { ok: true, status: res.status };
  }

  async function inspectUrl(inspectionUrl) {
    const res = await request('POST', `${base}/v1/urlInspection/index:inspect`, { inspectionUrl, siteUrl });
    const data = await readJson(res);
    const r = data.inspectionResult?.indexStatusResult ?? {};
    return {
      verdict: r.verdict ?? null,
      coverageState: r.coverageState ?? null,
      indexingState: r.indexingState ?? null,
      lastCrawlTime: r.lastCrawlTime ?? null,
      googleCanonical: r.googleCanonical ?? null,
      userCanonical: r.userCanonical ?? null,
    };
  }

  return { listSites, searchAnalytics, submitSitemap, inspectUrl };
}

// The property a host is verified under, preferring the Domain property over
// the https and http URL-prefix ones; null when the account has none of them.
export function pickProperty(siteEntries, host) {
  const urls = new Set(siteEntries.map((entry) => entry.siteUrl));
  return [`sc-domain:${host}`, `https://${host}/`, `http://${host}/`].find((url) => urls.has(url)) ?? null;
}

export async function tokenFromAdc({ exec = defaultExec } = {}) {
  let stdout;
  try {
    ({ stdout } = await exec('gcloud', ['auth', 'application-default', 'print-access-token']));
  } catch {
    throw gscError('GSC_ADC_UNAVAILABLE', 'gcloud Application Default Credentials are unavailable');
  }
  const token = String(stdout ?? '').trim();
  if (!token) throw gscError('GSC_ADC_UNAVAILABLE', 'gcloud returned no access token');
  return token;
}

export async function tokenFromRefresh({ credsPath, fetch = globalThis.fetch, tokenUrl = DEFAULT_TOKEN_URL, site }) {
  // A complete stored credential lets gsc-auth reuse its client, so re-auth
  // needs only --site; without one the user's client file must be passed.
  const reauth = `node scripts/gsc-auth.mjs --site ${site}`;
  const connect = `${reauth} --client <client_secret.json>`;
  let creds;
  try {
    creds = JSON.parse(await readFile(credsPath, 'utf8'));
  } catch {
    throw gscError('GSC_NO_CREDENTIALS', `No readable OAuth credentials at ${credsPath}; run ${connect}`);
  }
  const { client_id, client_secret, refresh_token } = creds ?? {};
  if (!client_id || !client_secret || !refresh_token) {
    throw gscError('GSC_NO_CREDENTIALS', `Incomplete OAuth credentials at ${credsPath}; run ${connect}`);
  }

  let res;
  try {
    res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id, client_secret, refresh_token }).toString(),
      signal: timeoutSignal(),
    });
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    throw gscError('GSC_NETWORK', `Token endpoint unreachable: ${err.message}`);
  }
  const data = await readJson(res);
  if (!res.ok) {
    if (data.error === 'invalid_grant') {
      throw gscError('GSC_REAUTH_REQUIRED', `Refresh token rejected (invalid_grant); re-authorize with: ${reauth}`, res.status);
    }
    throw gscError(`GSC_HTTP_${res.status}`, apiErrorMessage(data, res.status), res.status);
  }
  if (!data.access_token) throw gscError('GSC_NO_CREDENTIALS', 'Token endpoint returned no access_token');
  return data.access_token;
}

// Access tokens live ~60 minutes; reuse one for 50 so each request does not
// spawn gcloud or hit the token endpoint. A failed refresh is not cached.
function cachingGetter(get, firstToken) {
  let current = Promise.resolve(firstToken);
  let expiresAt = Date.now() + TOKEN_TTL_MS;
  return () => {
    if (Date.now() >= expiresAt) {
      expiresAt = Date.now() + TOKEN_TTL_MS;
      current = get();
      current.catch(() => {
        expiresAt = 0;
      });
    }
    return current;
  };
}

export async function resolveToken(tiers) {
  const reasons = [];
  for (const { name, get } of tiers) {
    try {
      const token = await get();
      return { tier: name, getToken: cachingGetter(get, token) };
    } catch (err) {
      reasons.push({ name, code: err?.code ?? 'UNKNOWN' });
    }
  }
  return { tier: 'none', reasons };
}
