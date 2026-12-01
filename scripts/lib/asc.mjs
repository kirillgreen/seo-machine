// App Store Connect API client for the Analytics Reports track reads installs from: an
// ES256 JWT signed with the team's API key, JSON requests whose errors carry the codes
// track acts on, lists followed through links.next, the download of a report segment
// (gzip) and the TSV reader by header name. Zero runtime dependencies. The token never
// appears in errors, return values or console output, and it is sent to the API's own
// origin only: a links.next elsewhere and any redirect are refused, and a segment URL
// (presigned) gets none. A 429, a 5xx or a dropped connection is tried three times with a
// growing wait, as gsc.mjs does; a POST only after a 429.

import { createSign } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { isNetworkError, timeoutSignal } from './net.mjs';

export const ASC_API_BASE = 'https://api.appstoreconnect.apple.com';
// Apple refuses a token that lives longer than 20 minutes; 19 leaves room for clock skew.
const TOKEN_LIFETIME_S = 19 * 60;
const MAX_PAGES = 50;
// A segment of one app's downloads report is kilobytes; the cap stops a runaway gzip.
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = 1000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ascError(code, message, status) {
  const err = new Error(message);
  err.code = code;
  if (status !== undefined) err.status = status;
  return err;
}

const b64url = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

// The JWT App Store Connect takes as a Bearer token. privateKey is the .p8 key's PEM text
// (or a KeyObject); the caller reads it, this module never touches the disk.
export function ascJwt({ keyId, issuerId, privateKey, now = new Date() }) {
  const iat = Math.floor(now.getTime() / 1000);
  const head = b64url({ alg: 'ES256', kid: keyId, typ: 'JWT' });
  const body = b64url({ iss: issuerId, iat, exp: iat + TOKEN_LIFETIME_S, aud: 'appstoreconnect-v1' });
  const signature = createSign('SHA256').update(`${head}.${body}`).sign({ key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${signature.toString('base64url')}`;
}

// The answer's JSON. An error answer that is not JSON reads as {}, so its status still
// names it; a 2xx that is not JSON (a proxy's page, a cut body) is ASC_BAD_RESPONSE.
async function readJson(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    if (res.ok) throw ascError('ASC_BAD_RESPONSE', `App Store Connect API answered ${res.status} with a body that is not JSON`, res.status);
    return {};
  }
}

const CODES = { 401: 'ASC_UNAUTHORIZED', 403: 'ASC_FORBIDDEN', 404: 'ASC_NOT_FOUND', 409: 'ASC_CONFLICT', 429: 'ASC_RATE_LIMITED' };

function apiErrorMessage(body, status) {
  const first = Array.isArray(body?.errors) ? body.errors[0] : null;
  const text = [first?.title, first?.detail].filter((s) => typeof s === 'string' && s).join(': ');
  return text ? `App Store Connect API ${status}: ${text}` : `App Store Connect API ${status}`;
}

export function createAscClient({ keyId, issuerId, privateKey, fetch = globalThis.fetch, apiBase = ASC_API_BASE, clock = () => new Date(), maxPages = MAX_PAGES, sleep = defaultSleep }) {
  const base = apiBase.replace(/\/+$/, '');
  const origin = new URL(base).origin;

  // A path is joined to the API base; a full URL (links.next) must be on the API's origin.
  function resolve(pathOrUrl) {
    if (!/^https?:\/\//i.test(pathOrUrl)) return `${base}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    let url;
    try {
      url = new URL(pathOrUrl);
    } catch {
      throw ascError('ASC_BAD_LINK', 'App Store Connect API returned a link that is not a URL');
    }
    if (url.origin !== origin) throw ascError('ASC_BAD_LINK', `App Store Connect API returned a link to ${url.origin}, not to ${origin}; not followed`);
    return url.href;
  }

  // fetch with the retries: a GET (idempotent) after a 429, a 5xx or a network error; a POST
  // only after a 429. Returns the last response, or throws the last network error.
  async function withRetries(method, send) {
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= MAX_ATTEMPTS;
      let res;
      try {
        res = await send();
      } catch (err) {
        if (!isNetworkError(err) || method !== 'GET' || last) throw err;
        await sleep(BACKOFF_MS * 2 ** (attempt - 1));
        continue;
      }
      const retryable = res.status === 429 || (method === 'GET' && res.status >= 500);
      if (!retryable || last) return res;
      await res.text().catch(() => {});
      await sleep(BACKOFF_MS * 2 ** (attempt - 1));
    }
  }

  async function request(method, pathOrUrl, body) {
    const url = resolve(pathOrUrl);
    let res;
    try {
      res = await withRetries(method, () => {
        const headers = { authorization: `Bearer ${ascJwt({ keyId, issuerId, privateKey, now: clock() })}` };
        if (body !== undefined) headers['content-type'] = 'application/json';
        return fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: timeoutSignal() });
      });
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      throw ascError('ASC_NETWORK', `App Store Connect API unreachable: ${err.message}`);
    }
    const data = await readJson(res);
    if (!res.ok) throw ascError(CODES[res.status] ?? `ASC_HTTP_${res.status}`, apiErrorMessage(data, res.status), res.status);
    return data;
  }

  const get = (pathOrUrl) => request('GET', pathOrUrl);
  const post = (path, body) => request('POST', path, body);

  // Every page's `data` of a list, following links.next.
  async function getAll(path) {
    const out = [];
    let next = path;
    for (let page = 0; next; page++) {
      if (page >= maxPages) throw ascError('ASC_TOO_MANY_PAGES', `App Store Connect API list ${path} has more than ${maxPages} pages`);
      const data = await get(next);
      if (Array.isArray(data.data)) out.push(...data.data);
      next = typeof data.links?.next === 'string' && data.links.next ? data.links.next : null;
      if (next) resolve(next);
    }
    return out;
  }

  // A report segment's text: its URL is presigned, so it goes without the token.
  async function download(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (parsed?.protocol !== 'https:') throw ascError('ASC_BAD_SEGMENT', 'App Store Connect returned a segment URL that is not https');
    let res;
    try {
      res = await withRetries('GET', () => fetch(parsed.href, { signal: timeoutSignal() }));
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      throw ascError('ASC_NETWORK', `report segment unreachable: ${err.message}`);
    }
    if (!res.ok) {
      await res.text().catch(() => {});
      throw ascError(`ASC_SEGMENT_HTTP_${res.status}`, `report segment download answered ${res.status}`, res.status);
    }
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
      try {
        return gunzipSync(raw, { maxOutputLength: MAX_SEGMENT_BYTES }).toString('utf8');
      } catch (err) {
        throw ascError('ASC_BAD_SEGMENT', `report segment is not readable gzip: ${err.code ?? err.message}`);
      }
    }
    return raw.toString('utf8');
  }

  return { get, post, getAll, download };
}

// A TSV as { header, rows }, each row an object keyed by header name, so a report reads
// the same whatever order Apple puts its columns in. Blank lines are skipped.
export function parseTsv(text) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return { header: [], rows: [] };
  const header = lines[0].split('\t').map((h) => h.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = line.split('\t');
    return Object.fromEntries(header.map((h, i) => [h, (cells[i] ?? '').trim()]));
  });
  return { header, rows };
}

const COLUMNS = { date: 'Date', downloadType: 'Download Type', campaign: 'Campaign', counts: 'Counts' };
const APP_COLUMN = 'app apple identifier';

const columnsOf = (table) => {
  const byLower = new Map(table.header.map((h) => [h.toLowerCase(), h]));
  return { byLower, col: Object.fromEntries(Object.entries(COLUMNS).map(([key, name]) => [key, byLower.get(name.toLowerCase())])) };
};

// The columns firstTimeDownloads needs that the table lacks, by name; [] when it has them all.
export function missingColumns(table) {
  const { col } = columnsOf(table);
  return Object.entries(COLUMNS).filter(([key]) => !col[key]).map(([, name]) => name);
}

// A row's Date as YYYY-MM-DD (ISO, or the US MM/DD/YYYY form); null when it is neither.
function rowDate(value) {
  const text = String(value ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

// A count with or without a thousands separator (comma, space, no-break space).
const countOf = (value) => Number(String(value ?? '').replace(/[,\s\u00a0\u202f]/g, '') || NaN);

// First-time downloads of the app in an «App Downloads» report table: { byCampaign (a Map
// from the lower-cased campaign token to the sum of Counts), total (every first-time
// download of the app, with or without a campaign), dates (the Set of days the table gave
// rows of the app for, any download type) }. Redownloads and updates never count. Columns
// are found by name, case-insensitively; a row of another app is skipped. With `window`
// ({ start, end }), a row whose own Date is outside it or unreadable is skipped, and so is
// a row dated a day in `skip` (a day another instance already gave): Apple's processingDate
// says when an instance was made, not which days its rows are.
export function firstTimeDownloads(table, { appId, window, skip } = {}) {
  const missing = missingColumns(table);
  if (missing.length) throw ascError('ASC_REPORT_COLUMNS', `App Store Connect report has no ${missing.join(', ')} column`);
  const { byLower, col } = columnsOf(table);
  const appCol = byLower.get(APP_COLUMN);
  const byCampaign = new Map();
  const dates = new Set();
  let total = 0;
  for (const row of table.rows) {
    if (appId && appCol && row[appCol] !== String(appId)) continue;
    const date = rowDate(row[col.date]);
    if (window && (!date || date < window.start || date > window.end)) continue;
    if (skip && date && skip.has(date)) continue;
    if (date) dates.add(date);
    if (String(row[col.downloadType]).toLowerCase() !== 'first-time download') continue;
    const n = countOf(row[col.counts]);
    if (!Number.isFinite(n)) continue;
    total += n;
    const campaign = String(row[col.campaign] ?? '').toLowerCase();
    if (campaign) byCampaign.set(campaign, (byCampaign.get(campaign) ?? 0) + n);
  }
  return { byCampaign, total, dates };
}
