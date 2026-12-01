// A fake internet for the skill's own scripts during an eval run, loaded with
// NODE_OPTIONS="--import <this file>". It serves the hosts under
// $SEO_EVAL_NET/<host>/<path> (a path ending in `/` serves `index.html`) and makes
// every other host fail the way a dead network does, so no eval run can reach
// Search Console, DataForSEO, autocomplete or any real site.
//
// Below fetch it also fences the lower layers, so a script that uses
// http/https, a raw socket, tls or callback dns cannot reach past it either:
// every connection to a host other than loopback fails as refused, and dns
// answers only for the served hosts and loopback.
//
// It acts only inside a process whose entry script is under $SEO_EVAL_SKILL_DIR,
// so any other Node program that inherits NODE_OPTIONS (or the agent's own CLI)
// is left alone.

import { readFile, stat } from 'node:fs/promises';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const netDir = process.env.SEO_EVAL_NET;
const skillDir = process.env.SEO_EVAL_SKILL_DIR;
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';

// A public-looking documentation address the SSRF filter accepts (not in its private ranges).
const FAKE_ADDRESS = '93.184.215.14';

const TYPES = { '.html': 'text/html; charset=utf-8', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json' };

export function active({ netDir: n = netDir, skillDir: s = skillDir, entry: e = entry } = {}) {
  return Boolean(n && s && e && (e === s || e.startsWith(s.endsWith(path.sep) ? s : s + path.sep)));
}

async function hostDir(host) {
  if (!/^[a-z0-9.-]+$/i.test(host)) return null;
  const dir = path.join(netDir, host.toLowerCase());
  try {
    return (await stat(dir)).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

// The file a URL maps to under its host folder, or null for a path that escapes it.
export function fileFor(dir, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(dir, '.' + rel);
  return file.startsWith(dir + path.sep) ? file : null;
}

function response(status, body, type) {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, { status, headers: { 'content-type': type ?? 'text/plain; charset=utf-8' } });
}

async function fakeFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const dir = await hostDir(url.hostname);
  if (!dir || url.protocol !== 'https:') {
    // What undici throws when the connection fails.
    throw new TypeError('fetch failed', { cause: new Error(`seo-eval fake-net: no route to ${url.host}`) });
  }
  if ((init.method ?? 'GET').toUpperCase() !== 'GET') return response(405, 'method not allowed');
  const file = fileFor(dir, url.pathname);
  if (!file) return response(404, 'not found');
  try {
    const body = await readFile(file, 'utf8');
    return response(200, body, TYPES[path.extname(file)] ?? 'text/html; charset=utf-8');
  } catch {
    return response(404, '<!doctype html><title>Not found</title><h1>404</h1>', 'text/html; charset=utf-8');
  }
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\]|::ffff:127(?:\.\d{1,3}){3})$/i;
export const isLoopback = (host) => LOOPBACK.test(String(host ?? 'localhost'));

// The host a net.Socket#connect call aims at, or null for a local (IPC) path.
// net.connect hands connect a normalised [options, callback] array.
export function connectTarget(args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0];
  if (a && typeof a === 'object') return a.path ? null : (a.host ?? 'localhost');
  if (typeof a === 'string' && !/^\d+$/.test(a)) return null;
  return typeof args[1] === 'string' ? args[1] : 'localhost';
}

function refused(host) {
  const err = new Error(`connect ECONNREFUSED ${host} (seo-eval fake-net: no route to ${host})`);
  err.code = 'ECONNREFUSED';
  return err;
}

function notFound(hostname) {
  const err = new Error(`getaddrinfo ENOTFOUND ${hostname} (seo-eval fake-net)`);
  err.code = 'ENOTFOUND';
  err.hostname = hostname;
  return err;
}

const realLookup = dnsPromises.lookup;

async function fakeLookup(hostname, options) {
  if (isLoopback(hostname)) return realLookup(hostname, options);
  if (!(await hostDir(hostname))) throw notFound(hostname);
  const record = { address: FAKE_ADDRESS, family: 4 };
  return options?.all ? [record] : record;
}

function fakeLookupCallback(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'function' ? {} : (typeof options === 'number' ? { family: options } : options ?? {});
  fakeLookup(hostname, opts).then(
    (r) => (opts.all ? cb(null, r) : cb(null, r.address, r.family)),
    (err) => cb(err),
  );
  return {};
}

function failResolve(name) {
  return (hostname, ...rest) => {
    const cb = rest.find((x) => typeof x === 'function');
    process.nextTick(() => cb?.(notFound(hostname)));
  };
}

function install() {
  globalThis.fetch = fakeFetch;
  dnsPromises.lookup = fakeLookup;
  dns.lookup = fakeLookupCallback;
  for (const name of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveTxt', 'resolveSrv', 'resolveNs']) {
    if (typeof dns[name] === 'function') dns[name] = failResolve(name);
    if (typeof dnsPromises[name] === 'function') dnsPromises[name] = async (hostname) => { throw notFound(hostname); };
  }
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const host = connectTarget(args);
    if (host !== null && !isLoopback(host)) {
      const err = refused(host);
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return connect.apply(this, args);
  };
  const tlsConnect = tls.connect;
  tls.connect = function guardedTlsConnect(...args) {
    const o = args.find((x) => x && typeof x === 'object') ?? {};
    const host = o.socket ? null : (o.host ?? (typeof args[1] === 'string' ? args[1] : 'localhost'));
    if (host !== null && !isLoopback(host)) {
      const sock = new net.Socket();
      process.nextTick(() => sock.destroy(refused(host)));
      return sock;
    }
    return tlsConnect.apply(this, args);
  };
  syncBuiltinESMExports();
}

if (active()) install();
