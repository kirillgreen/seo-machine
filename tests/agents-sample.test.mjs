// The pages the agent checks read, where the audit's own list falls short, and the
// promise that a crash in the agent part stays there.

import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { exitCode, runAudit } from '../scripts/audit.mjs';
import { pickSample } from '../scripts/lib/agents-sample.mjs';

const SITE = 'shop.example.com';
const ORIGIN = `https://${SITE}`;
const at = (p) => `${ORIGIN}${p}`;
const NOW = new Date('2026-10-13T09:00:00Z');

const html = (url) => '<!doctype html><html lang="en"><head><title>Example shop: a page about one thing</title>'
  + `<meta name="description" content="A page of the example shop, long enough to be a fair description of it."><link rel="canonical" href="${url}">`
  + `</head><body><main><h1>Example</h1><p>${'Plain words about the thing on sale. '.repeat(12)}</p></main></body></html>`;

// Every page answers, no agent file does. `answer(url, accept)` goes first.
function harness(answer = () => undefined) {
  const log = [];
  const transport = async (url, init) => {
    log.push(url);
    const missing = /\.(md|txt|xml)$|\/\.well-known\/|\/seo-machine-check-/.test(url);
    const { status = missing ? 404 : 200, body = missing ? 'no' : html(url), headers = {} } = answer(url, init.headers.Accept) ?? {};
    const all = { 'content-type': missing ? 'text/plain' : 'text/html', ...headers };
    return {
      status,
      headers: { get: (name) => all[name.toLowerCase()] ?? null },
      body: { cancel: async () => {}, async* [Symbol.asyncIterator]() { yield new TextEncoder().encode(body); } },
    };
  };
  return { log, seams: { transport, resolve: async () => ['93.184.216.34'], polite: { sleep: async () => {} } } };
}

async function workspace(t, { paths, config = {}, row = () => ({}), inventory }) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-agents-sample-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(ws, { recursive: true });
  const write = (name, value) => writeFile(path.join(ws, name), JSON.stringify(value));
  await write('config.json', { origin: ORIGIN, ui_locale: 'en', ...config });
  await write('pages.json', { pages: paths.map((p) => ({ url: at(p), surface: false, ...row(p) })) });
  if (inventory) await write('inventory.json', inventory);
  return { home, ws };
}

const run = (home, h, extra = {}) =>
  runAudit({ site: SITE, home, env: {}, now: NOW, random: (n) => Buffer.alloc(n, 0xab), seams: h.seams, agents: true, ...extra });
const readJson = async (ws, name) => JSON.parse(await readFile(path.join(ws, name), 'utf8'));
const sampled = (result) => result.agents.pages.map((p) => p.url);

const collections = Array.from({ length: 30 }, (_, i) => `/collections/c${i + 1}`);
const STORE = [...collections, '/products/x', '/products/z', '/pages/about', '/blogs/news/first'];

test('I-18: a store whose collections fill the audit still gets a product and a page in the sample', async (t) => {
  const { home, ws } = await workspace(t, { paths: STORE, config: { mode: 'basic' } });
  const h = harness();

  const result = await run(home, h);

  const sample = ['/', '/collections/c1', '/products/x', '/pages/about'].map(at);
  assert.deepEqual(sampled(result), sample);
  assert.equal(result.pages.length, 25);
  const state = await readJson(ws, 'audit.json');
  assert.deepEqual(state.agents.sample, sample);
  assert.equal(Object.keys(state.pages).length, 25);
  assert.equal(at('/products/x') in state.pages, false);
  // Read once, after the audit's own last request, and one page per template only.
  assert.ok(h.log.indexOf(at('/products/x')) > h.log.indexOf(at('/sitemap.xml')));
  assert.equal(h.log.includes(at('/products/z')), false);
  assert.equal(h.log.includes(at('/blogs/news/first')), false);
});

test('I-18: a missing template whose page fails is left out, and the audit does not hear of it', async (t) => {
  const { home } = await workspace(t, { paths: STORE, config: { mode: 'basic' } });
  const h = harness((url) => (url.startsWith(at('/products/x')) ? { status: 500, body: 'error' } : undefined));

  const result = await run(home, h);

  assert.deepEqual(sampled(result), ['/', '/collections/c1', '/pages/about', '/blogs/news/first'].map(at));
  assert.equal(result.status, 'ok');
  assert.equal(result.pages.some((p) => p.url === at('/products/x')), false);
});

test('I-18: the search for missing templates stops after 12 pages, however many fail', async (t) => {
  // Outside every surface each first segment is a template, so flat addresses are all missing.
  const flat = Array.from({ length: 60 }, (_, i) => `/page-${i + 1}`);
  const { home } = await workspace(t, { paths: flat, row: (p) => ({ surface: true, file: `content${p}.md` }), inventory: { surfaces: [{ dir: 'elsewhere' }] } });
  const h = harness((url) => (/\/page-\d+$/.test(url) ? { status: 500, body: 'error' } : undefined));

  const result = await run(home, h);

  const asked = h.log.filter((url) => /\/page-\d+$/.test(url));
  assert.equal(new Set(asked).size, asked.length);
  assert.equal(asked.length, result.pages.length - 1 + 12);
  assert.deepEqual(sampled(result), [at('/')]);
});

test('I-18: explicit urls beyond the limit are not read, and nothing extra is without agents', async (t) => {
  const { home } = await workspace(t, { paths: STORE, config: { mode: 'basic' } });
  const explicit = harness();
  await run(home, explicit, { urls: ['/collections/c1', '/products/x'].map(at), limit: 1 });
  assert.equal(explicit.log.includes(at('/collections/c1')), true);
  assert.equal(explicit.log.includes(at('/products/x')), false);

  const off = harness();
  await run(home, off, { agents: false });
  assert.equal(off.log.includes(at('/products/x')), false);
});

test('I-4: outside every surface the template is the first segment after the page\'s own locale', async (t) => {
  const { home } = await workspace(t, {
    paths: ['/en/blog/a', '/en/blog/b', '/en/docs/a'],
    row: (p) => ({ surface: true, locale: 'en', file: `content${p}.md` }),
    inventory: { defaultLocale: 'en', surfaces: [{ dir: 'elsewhere' }] },
  });

  assert.deepEqual(sampled(await run(home, harness())), ['/', '/en/blog/a', '/en/docs/a'].map(at));
});

test('I-9: a crash inside the agent part leaves the audit as it was, and the section says the check stopped', async (t) => {
  const plain = await workspace(t, { paths: [] });
  const expected = await run(plain.home, harness(), { agents: false });

  const { home, ws } = await workspace(t, { paths: [] });
  const h = harness((url) => { if (url === at('/llms.txt')) armed = true; });
  let armed = false;
  const { polite } = h.seams;
  Object.defineProperty(h.seams, 'polite', { get() { if (armed) throw new Error('broken on purpose'); return polite; } });

  const result = await run(home, h, { compare: true });

  assert.equal(armed, true, 'the agent part ran');
  assert.deepEqual(result.agents, { status: 'failed', pages: [], promptsPath: null });
  assert.deepEqual([result.status, result.limited, exitCode(result)], [expected.status, expected.limited, exitCode(expected)]);
  const state = await readJson(ws, 'audit.json');
  assert.deepEqual(state, await readJson(plain.ws, 'audit.json'));
  const report = await readFile(result.reportPath, 'utf8');
  assert.ok(report.includes('## How AI agents read the site'));
  assert.equal(report.includes('broken on purpose'), false);
});

test('I-9: a page the agent checks cannot parse leaves the audit as it was', async (t) => {
  // No input is known to break the parser, so a copy of the scripts gets one that always throws.
  const copy = await mkdtemp(path.join(os.tmpdir(), 'seo-agents-broken-'));
  t.after(() => rm(copy, { recursive: true, force: true }));
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const part of ['scripts', 'templates', 'package.json']) await cp(path.join(repo, part), path.join(copy, part), { recursive: true }).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  const file = path.join(copy, 'scripts', 'lib', 'agents.mjs');
  const source = await readFile(file, 'utf8');
  const broken = source.replace('export function agentPageFacts(', "export function agentPageFacts() { throw new Error('broken on purpose'); }\nfunction neverCalled(");
  assert.notEqual(broken, source);
  await writeFile(file, broken);
  const { runAudit: runBroken } = await import(pathToFileURL(path.join(copy, 'scripts', 'audit.mjs')).href);

  const plain = await workspace(t, { paths: ['/a'] });
  const expected = await run(plain.home, harness(), { agents: false });
  const { home } = await workspace(t, { paths: ['/a'] });
  const result = await runBroken({ site: SITE, home, env: {}, now: NOW, random: (n) => Buffer.alloc(n, 0xab), seams: harness().seams, agents: true });

  assert.equal(result.agents.status, 'failed');
  assert.deepEqual(result.pages, expected.pages);
  assert.deepEqual([result.status, exitCode(result)], [expected.status, exitCode(expected)]);
});

test('I-14: a site that limited our requests is not sent to the other service', async (t) => {
  const { home } = await workspace(t, { paths: [] });
  const h = harness((url) => (url === at('/llms.txt') ? { status: 429, body: 'slow down', headers: { 'retry-after': '1' } } : undefined));

  const result = await run(home, h, { compare: true });

  assert.equal(result.agents.pages.length, 1);
  assert.deepEqual(h.log.filter((url) => !url.startsWith(ORIGIN)), []);
});

test('pickSample: a loaded page takes the place of a challenged one, four at most, in the order read', () => {
  const page = (url, loaded, challenge = null) => ({ url, loaded, facts: { url, challenge } });
  const template = (url) => url[0];
  const read = [page('a1', false, 'cloudflare'), page('b1', true), { url: 'c0', loaded: false }, page('c1', false), page('a2', true),
    page('a3', true), page('d1', false, 'vercel'), page('e1', true), page('f1', true)];
  assert.deepEqual(pickSample(read, template).map((f) => f.url), ['b1', 'a2', 'd1', 'e1']);
});
