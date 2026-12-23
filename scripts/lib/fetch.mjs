// the bounded fetcher: the deterministic network edge (SSRF
// filtering on the initial URL and every redirect hop, timeout/body/redirect
// limits, no auth, no UA spoofing) and the `AuditInput` assembly the audit consumes.
// Every test injects the transport/resolver seams; the defaults are
// `globalThis.fetch` with `redirect: 'manual'` and the system resolver.
// `fetchBounded` never throws — every failure is a refusal value.
//
// Ported from seo-machine `src/fetch.ts` (tag `archive/v0-platform`): type
// annotations removed, logic unchanged, except (a) `isProductionOrigin` is
// inlined from `src/config.ts` and (b) the `allow_loopback` local-preview mode.

import { lookup } from 'node:dns/promises';
import { pathMatches } from './audit.mjs';

// @typedef-start
/** @typedef {import('./audit.mjs').AuditInput} AuditInput */

/**
 * @typedef {object} FetchPolicy
 * @property {string} production_origin   https, isProductionOrigin rules; the ONLY authorized origin
 * @property {string[]} allowed_path_prefixes  the config grammar (trailing slash; segment-safe matching)
 * @property {boolean} [allow_local_fixtures]  tests only, default false: http + localhost fixtures permitted
 * @property {boolean} [allow_loopback]  local preview, default false: http://localhost, http://127.0.0.1 and
 *   http://[::1] on any port pass the scheme/host/port/origin rules and must resolve to loopback;
 *   the path allowlist still applies, on every hop
 * @property {number} [timeout_ms]      default FETCH_TIMEOUT_MS, refused above FETCH_TIMEOUT_MAX_MS
 * @property {number} [max_body_bytes]  default FETCH_MAX_BODY_BYTES, refused above the hard max
 * @property {number} [max_redirects]   default FETCH_MAX_REDIRECTS, refused above the hard max
 * @property {string} [pin_origin]      optional: a redirect to any other origin is not requested; it is
 *   refused POLICY at '/redirect/origin' with the target URL as the detail
 * @property {string} [accept]          optional: replaces the default Accept header on every hop
 * @property {string[]} [capture_headers]  optional: names of the final hop's headers to return in `headers`
 */

/** @typedef {{ url: string, status: number, location: string | null }} FetchHop */
/** @typedef {'FORMAT' | 'POLICY' | 'LIMIT' | 'TIMEOUT' | 'IO'} FetchRefusalCode */

/**
 * @typedef {{ outcome: 'ok', requested_url: string, final_url: string, status: number,
 *     content_type: string | null, x_robots_tag: string | null,
 *     body: string, body_bytes: number, body_truncated: boolean,
 *     redirect_chain: FetchHop[], headers?: Record<string, string | null> }
 *   | { outcome: 'refused', code: FetchRefusalCode, path: string, detail: string | null,
 *     requested_url: string, redirect_chain: FetchHop[] }} FetchResult
 */

/**
 * @typedef {{ outcome: 'ok', robots_txt: string | null, status: number, truncated: boolean }
 *   | { outcome: 'refused', code: FetchRefusalCode, path: string, detail: string | null }} RobotsResult
 */

/**
 * @typedef {object} TransportResponse
 * @property {number} status
 * @property {{ get(name: string): string | null }} headers
 * @property {AsyncIterable<Uint8Array> | null} body
 */

/**
 * @typedef {(url: string, init: { method: 'GET', signal: AbortSignal, headers: Record<string, string> })
 *   => Promise<TransportResponse>} Transport
 */

/**
 * @typedef {object} FetchSeams
 * @property {Transport} [transport]  default: globalThis.fetch with redirect: 'manual'
 * @property {(hostname: string) => Promise<string[]>} [resolve]  default: node:dns/promises lookup, all addresses
 */
// @typedef-end

export const USER_AGENT = 'seo-machine-audit/1.0';
export const FETCH_TIMEOUT_MS = 10_000;                 // default; per-call override capped
export const FETCH_TIMEOUT_MAX_MS = 30_000;
export const FETCH_MAX_BODY_BYTES = 2 * 1024 * 1024;    // default; hard cap below
export const FETCH_BODY_HARD_MAX_BYTES = 50 * 1024 * 1024; // the sitemap protocol maximum (50 MB uncompressed)
export const FETCH_MAX_REDIRECTS = 5;                   // default; hard cap below
export const FETCH_REDIRECT_HARD_MAX = 10;
export const ROBOTS_MAX_BODY_BYTES = 512 * 1024;

const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

// ─── The default seams ──────────────────────────────────────────────────────

export const defaultTransport = (url, init) => globalThis.fetch(url, { ...init, redirect: 'manual' });

async function defaultResolve(hostname) {
  const records = await lookup(hostname, { all: true });
  return records.map(record => record.address);
}

// ─── The policy rules ───────────────────────────────────────────────────────

// (a) Inlined from seo-machine `src/config.ts` `isProductionOrigin`, logic
// unchanged: an https origin written in its canonical form, with no path,
// credentials, query, fragment or port, on a dotted public-looking host.
const PRODUCTION_IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isProductionOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.pathname !== '/') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.search !== '' || url.hash !== '') return false;
  if (url.port !== '') return false;
  if (value !== url.origin) return false;
  const host = url.hostname;
  if (!host.includes('.')) return false;
  if (host.endsWith('.')) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local')) return false;
  if (host.endsWith('.internal')) return false;
  if (host.endsWith('.test')) return false;
  if (PRODUCTION_IPV4_PATTERN.test(host)) return false;
  if (host.startsWith('[') && host.endsWith(']')) return false;
  return true;
}

function isFixtureHost(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '');
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1';
}

const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;

function isFixturePolicy(policy) {
  if (policy.allow_local_fixtures !== true) return false;
  let url;
  try {
    url = new URL(policy.production_origin);
  } catch {
    return false;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && isFixtureHost(url.hostname);
}

// (b) The local-preview mode: with `allow_loopback: true`, a plain-http target
// on `localhost`, `127.0.0.1` or `[::1]` (any port) is a loopback target. It
// skips the scheme/host/port/origin rules and must resolve to loopback only;
// the encoded-path, credentials and path-allowlist rules still apply. The
// rule is evaluated per hop, so a redirect is held to it too. Off (the
// default), such a target is refused exactly as before.
function isLoopbackTarget(parsed, policy) {
  return policy.allow_loopback === true && parsed.protocol === 'http:' && isFixtureHost(parsed.hostname);
}

function isPublicIPv4(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (m === null) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if ([a, b, c, d].some(n => n > 255)) return null;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function expandIPv6(address) {
  let head = address;
  let tail = null;
  const dd = address.indexOf('::');
  if (dd !== -1) {
    head = address.slice(0, dd);
    tail = address.slice(dd + 2);
  }
  const headParts = head === '' ? [] : head.split(':');
  if (headParts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const groups = headParts.map(part => parseInt(part, 16));
  if (tail === null) return groups.length === 8 ? groups : null;
  const tailParts = tail === '' ? [] : tail.split(':');
  if (tailParts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 1) return null;
  for (let i = 0; i < missing; i += 1) groups.push(0);
  for (const part of tailParts) groups.push(parseInt(part, 16));
  return groups;
}

function isPublicAddress(address) {
  const normalized = address.toLowerCase();
  if (normalized.includes(':')) {
    if (normalized === '::' || normalized === '::1') return false;
    const dottedMapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(normalized);
    if (dottedMapped !== null) {
      const mapped = dottedMapped[1];
      return mapped !== undefined && isPublicIPv4(mapped) === true;
    }
    const groups = expandIPv6(normalized);
    if (groups === null || groups.length !== 8) return false;
    const at = (index) => groups[index] ?? 0;
    if ([0, 1, 2, 3, 4].every(index => at(index) === 0) && at(5) === 0xffff) {
      const v4 = `${at(6) >> 8}.${at(6) & 0xff}.${at(7) >> 8}.${at(7) & 0xff}`;
      return isPublicIPv4(v4) === true;
    }
    if ([0, 1, 2, 3, 4].every(index => at(index) === 0)) return false;
    if (at(0) === 0x64 && at(1) === 0xff9b && [2, 3, 4, 5].every(index => at(index) === 0)) return false;
    if (at(0) === 0x2002) return false;
    if (at(0) === 0x2001 && at(1) === 0) return false;
    if (at(0) === 0x2001 && at(1) === 0xdb8) return false;
    if ((at(0) & 0xff00) === 0xff00) return false;
    if ((at(0) & 0xffc0) === 0xfe80) return false;
    if ((at(0) & 0xfe00) === 0xfc00) return false;
    return true;
  }
  return isPublicIPv4(normalized) === true;
}

function authorizeHop(url, policy) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, code: 'FORMAT', path: '/url', detail: 'the target is not a URL' };
  }
  const fixtures = isFixturePolicy(policy);
  const loopback = isLoopbackTarget(parsed, policy);
  if (parsed.protocol !== 'https:' && !(fixtures && parsed.protocol === 'http:') && !loopback) {
    return { ok: false, code: 'POLICY', path: '/url/scheme', detail: 'https only' };
  }
  // A non-canonical encoding is refused before matching: `%2f`/`%5c` (a
  // separator a server may decode) and `%2e` (an encoded dot) are how a
  // literal prefix can route outside the allowlist.
  if (/%(2f|5c|2e)/i.test(parsed.pathname)) {
    return { ok: false, code: 'POLICY', path: '/url/path', detail: 'a non-canonical path encoding' };
  }
  if (loopback) {
    if (parsed.username !== '' || parsed.password !== '') {
      return { ok: false, code: 'POLICY', path: '/url/credentials', detail: null };
    }
    const match = policy.allowed_path_prefixes.some(entry => pathMatches(parsed.pathname, entry));
    if (!match) return { ok: false, code: 'POLICY', path: '/url/path', detail: 'outside the allowed prefixes' };
    return { ok: true, parsed };
  }
  if (fixtures && isFixtureHost(parsed.hostname)) {
    const fixtureOrigin = new URL(policy.production_origin);
    if (parsed.port !== fixtureOrigin.port) {
      return { ok: false, code: 'POLICY', path: '/url/port', detail: 'a fixture host on another port' };
    }
    const match = policy.allowed_path_prefixes.some(entry => pathMatches(parsed.pathname, entry));
    if (!match) return { ok: false, code: 'POLICY', path: '/url/path', detail: 'outside the allowed prefixes' };
    return { ok: true, parsed };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, code: 'POLICY', path: '/url/credentials', detail: null };
  }
  if (parsed.port !== '') return { ok: false, code: 'POLICY', path: '/url/port', detail: null };
  if (parsed.hostname === 'localhost' || !parsed.hostname.includes('.') || parsed.hostname.endsWith('.local') ||
      parsed.hostname.endsWith('.internal') || parsed.hostname.endsWith('.test') || IPV4_PATTERN.test(parsed.hostname) ||
      parsed.hostname.startsWith('[')) {
    return { ok: false, code: 'POLICY', path: '/url/host', detail: null };
  }
  if (parsed.origin !== policy.production_origin || !isProductionOrigin(policy.production_origin)) {
    return { ok: false, code: 'POLICY', path: '/url/origin', detail: null };
  }
  if (!policy.allowed_path_prefixes.some(entry => pathMatches(parsed.pathname, entry))) {
    return { ok: false, code: 'POLICY', path: '/url/path', detail: 'outside the allowed prefixes' };
  }
  return { ok: true, parsed };
}

function readHeader(headers, name) {
  try {
    return { ok: true, value: headers.get(name) ?? null };
  } catch {
    return { ok: false, value: null };
  }
}

async function checkAddresses(parsed, policy, seams) {
  const resolve = seams.resolve ?? defaultResolve;
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  let addresses = [];
  try {
    const resolvedAddresses = await resolve(bareHost);
    if (!Array.isArray(resolvedAddresses) || resolvedAddresses.some(entry => typeof entry !== 'string')) {
      return { ok: false, code: 'IO', path: '/resolve', detail: 'the resolver returned a malformed result' };
    }
    addresses = resolvedAddresses;
  } catch {
    return { ok: false, code: 'IO', path: '/resolve', detail: 'the resolver failed' };
  }
  if (addresses.length === 0) return { ok: false, code: 'IO', path: '/resolve', detail: 'no addresses' };
  const fixtures = isFixturePolicy(policy);
  const loopback = isLoopbackTarget(parsed, policy);
  for (const address of addresses) {
    if (loopback) {
      if (!(address === '127.0.0.1' || address === '::1')) {
        return { ok: false, code: 'POLICY', path: '/resolve', detail: 'a loopback host may resolve to loopback only' };
      }
      continue;
    }
    if (fixtures && isFixtureHost(parsed.hostname)) {
      if (!(address === '127.0.0.1' || address === '::1')) {
        return { ok: false, code: 'POLICY', path: '/resolve', detail: 'a fixture host may resolve to loopback only' };
      }
      continue;
    }
    if (!isPublicAddress(address)) {
      return { ok: false, code: 'POLICY', path: '/resolve', detail: `non-public address ${address}` };
    }
  }
  return { ok: true };
}

// ─── The bounded fetch ──────────────────────────────────────────────────────

async function readBody(body, cap, aborted) {
  const chunks = [];
  let total = 0;
  let truncated = false;
  if (body === null) return { text: '', bytes: 0, truncated: false };
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done === true) break;
      const chunk = next.value;
      if (!(chunk instanceof Uint8Array)) throw new TypeError('the body must yield Uint8Array');
      if (total + chunk.length > cap) {
        const room = cap - total;
        if (room > 0) chunks.push(chunk.subarray(0, room));
        total = cap;
        truncated = true;
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    if (typeof iterator.return === 'function') {
      await Promise.race([iterator.return(), aborted]).catch(() => {
        /* the reader is gone, or the deadline fired */
      });
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { text: new TextDecoder().decode(merged), bytes: total, truncated };
}

function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function validatePolicy(policy) {
  if (policy === null || typeof policy !== 'object') {
    return { code: 'FORMAT', path: '/policy/production_origin' };
  }
  if (!Array.isArray(policy.allowed_path_prefixes)) {
    return { code: 'FORMAT', path: '/policy/allowed_path_prefixes' };
  }
  if (!isProductionOrigin(policy.production_origin) && !isFixturePolicy(policy)) {
    return { code: 'FORMAT', path: '/policy/production_origin' };
  }
  const override = (value, max) =>
    value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max);
  if (!override(policy.timeout_ms, FETCH_TIMEOUT_MAX_MS)) return { code: 'FORMAT', path: '/policy/timeout_ms' };
  if (!override(policy.max_body_bytes, FETCH_BODY_HARD_MAX_BYTES)) return { code: 'FORMAT', path: '/policy/max_body_bytes' };
  if (!override(policy.max_redirects, FETCH_REDIRECT_HARD_MAX)) return { code: 'FORMAT', path: '/policy/max_redirects' };
  // A line break in a header value would let the caller's string add headers.
  if (policy.accept !== undefined
    && (typeof policy.accept !== 'string' || policy.accept.trim() === '' || /[\r\n]/.test(policy.accept))) {
    return { code: 'FORMAT', path: '/policy/accept' };
  }
  if (policy.capture_headers !== undefined
    && (!Array.isArray(policy.capture_headers)
      || !policy.capture_headers.every(name => typeof name === 'string' && /^[A-Za-z0-9-]+$/.test(name)))) {
    return { code: 'FORMAT', path: '/policy/capture_headers' };
  }
  return null;
}

// The redirect hop's body is cancelled before following it; the pinned
// `TransportResponse.body` is a plain async iterable, so `cancel` is read
// structurally (undici's ReadableStream carries it).

/**
 * @param {string} url
 * @param {FetchPolicy} policy
 * @param {FetchSeams} [seams]
 * @returns {Promise<FetchResult>}
 */
export async function fetchBounded(url, policy, seams = {}) {
  const bag = seams ?? {};
  const transport = bag.transport ?? defaultTransport;
  const redirectChain = [];
  const refused = (code, path, detail) =>
    ({ outcome: 'refused', code, path, detail, requested_url: url, redirect_chain: redirectChain });
  const policyFault = validatePolicy(policy);
  if (policyFault !== null) return refused(policyFault.code, policyFault.path, null);
  const timeoutMs = policy.timeout_ms ?? FETCH_TIMEOUT_MS;
  const maxBodyBytes = policy.max_body_bytes ?? FETCH_MAX_BODY_BYTES;
  const maxRedirects = policy.max_redirects ?? FETCH_MAX_REDIRECTS;

  const controller = new AbortController();
  let timedOut = false;
  const aborted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  aborted.catch(() => { /* a deadline with no live consumer must not become an unhandled rejection */ });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    let current = url;
    const seen = new Set();
    for (let hop = 0; ; hop += 1) {
      if (hop > maxRedirects) return refused('LIMIT', '/redirects', `more than ${maxRedirects} redirects`);
      if (seen.has(current)) return refused('LIMIT', '/redirects', 'a redirect loop');
      seen.add(current);
      const authorized = authorizeHop(current, policy);
      if (!authorized.ok) return refused(authorized.code, authorized.path, authorized.detail);
      const resolved = await Promise.race([checkAddresses(authorized.parsed, policy, seams), aborted]).catch(() => null);
      if (resolved === null || timedOut) return refused('TIMEOUT', '/timeout', null);
      if (!resolved.ok) return refused(resolved.code, resolved.path, resolved.detail);
      let response;
      try {
        response = await Promise.race([
          transport(current, {
            method: 'GET',
            signal: controller.signal,
            headers: { 'User-Agent': USER_AGENT, Accept: policy.accept ?? ACCEPT, 'Accept-Encoding': 'identity' },
          }),
          aborted,
        ]);
      } catch (error) {
        if (timedOut) return refused('TIMEOUT', '/timeout', null);
        return refused('IO', '/transport', messageOf(error));
      }
      const shape = response;
      if (shape === null || typeof shape !== 'object' || typeof shape.status !== 'number'
        || shape.headers === null || typeof shape.headers !== 'object' || typeof shape.headers.get !== 'function') {
        return refused('IO', '/transport', 'a malformed transport response');
      }
      const locationRead = readHeader(response.headers, 'location');
      if (!locationRead.ok) return refused('IO', '/transport', 'the response headers are unreadable');
      const location = locationRead.value;
      redirectChain.push({ url: current, status: response.status, location });
      if (response.status >= 300 && response.status < 400) {
        let next = null;
        try {
          next = location === null || location.trim() === '' ? null : new URL(location, current).href;
        } catch {
          next = null;
        }
        if (next !== null) {
          const hopBody = response.body;
          if (hopBody !== null && typeof hopBody.cancel === 'function') {
            await Promise.race([hopBody.cancel(), aborted]).catch(() => {
              /* the hop body is gone, or the deadline fired */
            });
          }
          if (policy.pin_origin !== undefined && new URL(next).origin !== policy.pin_origin) {
            return refused('POLICY', '/redirect/origin', next);
          }
          current = next;
          continue;
        }
      }
      let body;
      try {
        body = await readBody(response.body, maxBodyBytes, aborted);
      } catch (error) {
        if (timedOut) return refused('TIMEOUT', '/timeout', null);
        return refused('IO', '/body', messageOf(error));
      }
      if (timedOut) return refused('TIMEOUT', '/timeout', null);
      const typeRead = readHeader(response.headers, 'content-type');
      const robotsRead = readHeader(response.headers, 'x-robots-tag');
      if (!typeRead.ok || !robotsRead.ok) return refused('IO', '/transport', 'the response headers are unreadable');
      const captured = {};
      for (const name of policy.capture_headers ?? []) {
        const read = readHeader(response.headers, name);
        if (!read.ok) return refused('IO', '/transport', 'the response headers are unreadable');
        captured[name.toLowerCase()] = read.value;
      }
      return {
        outcome: 'ok', requested_url: url, final_url: current, status: response.status,
        content_type: typeRead.value, x_robots_tag: robotsRead.value,
        body: body.text, body_bytes: body.bytes, body_truncated: body.truncated, redirect_chain: redirectChain,
        ...(policy.capture_headers === undefined ? {} : { headers: captured }),
      };
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {FetchPolicy} policy
 * @param {FetchSeams} [seams]
 * @returns {Promise<RobotsResult>}
 */
export async function fetchRobotsTxt(policy, seams = {}) {
  const policyFault = validatePolicy(policy);
  if (policyFault !== null) return { outcome: 'refused', code: policyFault.code, path: policyFault.path, detail: null };
  const robotsPolicy = { ...policy, allowed_path_prefixes: ['/robots.txt'] };
  const cap = Math.min(policy.max_body_bytes ?? FETCH_MAX_BODY_BYTES, ROBOTS_MAX_BODY_BYTES);
  const result = await fetchBounded(`${policy.production_origin}/robots.txt`, { ...robotsPolicy, max_body_bytes: cap }, seams);
  if (result.outcome === 'refused') {
    return { outcome: 'refused', code: result.code, path: result.path, detail: result.detail };
  }
  if (result.status >= 200 && result.status < 300) {
    return { outcome: 'ok', robots_txt: result.body, status: result.status, truncated: result.body_truncated };
  }
  return { outcome: 'ok', robots_txt: null, status: result.status, truncated: false };
}

/**
 * @param {string} target_url
 * @param {FetchPolicy} policy
 * @param {FetchSeams} [seams]
 * @returns {Promise<{ outcome: 'ok', input: AuditInput, fetch: FetchResult, robots: RobotsResult }
 *   | { outcome: 'refused', code: FetchRefusalCode, path: string, detail: string | null }>}
 */
export async function fetchForAudit(target_url, policy, seams = {}) {
  const page = await fetchBounded(target_url, policy, seams);
  if (page.outcome === 'refused') {
    return { outcome: 'refused', code: page.code, path: page.path, detail: page.detail };
  }
  const robots = await fetchRobotsTxt(policy, seams);
  const robotsTxt = robots.outcome === 'ok' ? robots.robots_txt : null;
  return {
    outcome: 'ok',
    fetch: page,
    robots,
    input: {
      url: page.final_url, status: page.status, html: page.body, rendered_html: null,
      robots_txt: robotsTxt, x_robots_tag: page.x_robots_tag,
    },
  };
}
