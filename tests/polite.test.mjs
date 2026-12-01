// Polite reading of one site (notes 6): a Shopify store answered a burst with 429 and
// `retry-after: 60`, then 403 «Verifying your connection», and each early retry restarted
// the block. The scripts pace their requests, wait out retry-after once (capped at 90 s),
// never retry inside the window, and stop reading the site on a second 429 or a 403 after
// one, reporting «сайт временно ограничил запросы, повторю на следующем запуске» instead
// of failing the run. A fake clock and sleep stand in for time; a scripted transport for
// the network. A suite-level trap replaces `globalThis.fetch`; the last test asserts it
// was never reached.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { politeFetcher, retryAfterMs, MAX_WAIT_MS, MIN_INTERVAL_MS, LIMIT_WINDOW_MS } from '../scripts/lib/polite.mjs';
import { runAudit, exitCode } from '../scripts/audit.mjs';
import { runStart } from '../scripts/run.mjs';
import { runDetect } from '../scripts/detect.mjs';

const liveFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const SITE = 'shop.example.com';
const ORIGIN = 'https://shop.example.com';
const HOME = `${ORIGIN}/`;
const NOW = new Date('2026-11-29T23:12:00Z');
const POLICY = { production_origin: ORIGIN, allowed_path_prefixes: ['/'] };
const PROBE_URL = `${ORIGIN}/seo-machine-check-abababababababab`;
const SITEMAP_URL = `${ORIGIN}/sitemap.xml`;
const PRODUCTS = Array.from({ length: 6 }, (_, i) => `${ORIGIN}/products/p${i + 1}`);
const BOT_CHECK = '<!doctype html><html><head><title>Just a moment...</title></head><body>Verifying your connection</body></html>';

const page = (url) => '<!doctype html><html lang="en"><head><title>Handmade Cotton Rope Cat Scratchers – Example Shop</title>' +
  '<meta name="description" content="Cat scratchers that look like art: hand-laid cotton rope on a plywood base, for the wall.">' +
  `<link rel="canonical" href="${url}"><meta property="og:image" content="https://cdn.shop.example.com/a.jpg"></head>` +
  `<body><h1>Example Shop</h1><p>${'Hand-laid cotton rope on a plywood base. '.repeat(8)}</p><a href="${HOME}">Home</a></body></html>`;
const urlset = (urls) => '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
  urls.map((u) => `<url><loc>${u}</loc></url>`).join('') + '</urlset>\n';

// `script[url]` is one entry or a list served in order (the last repeats). An entry:
// { status, body, headers }. Each request is logged with the fake clock's time.
function scripted(script, clock, log) {
  const served = {};
  return async (url) => {
    log.push({ url, at: clock.now });
    const value = script[url];
    if (value === undefined) throw new Error(`no fixture for ${url}`);
    const list = Array.isArray(value) ? value : [value];
    const i = served[url] = (served[url] ?? -1) + 1;
    const entry = list[Math.min(i, list.length - 1)];
    const chunks = [new TextEncoder().encode(entry.body ?? '')];
    let index = 0;
    return {
      status: entry.status,
      headers: {
        get: (name) => {
          const lower = name.toLowerCase();
          if (lower === 'content-type') return entry.content_type ?? 'text/html; charset=utf-8';
          return entry.headers?.[lower] ?? null;
        },
      },
      body: {
        cancel: async () => {},
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.resolve(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
            return: async () => ({ done: true }),
          };
        },
      },
    };
  };
}

function harness(script, { minIntervalMs } = {}) {
  const clock = { now: 1_000_000 };
  const sleeps = [];
  const log = [];
  const polite = {
    now: () => clock.now,
    sleep: async (ms) => { sleeps.push(ms); clock.now += ms; },
    ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
  };
  const seams = { transport: scripted(script, clock, log), resolve: async () => ['93.184.216.34'], polite };
  return { seams, sleeps, log, clock };
}

const ok = (url) => ({ status: 200, body: page(url) });
const tooMany = (retryAfter) => ({ status: 429, body: 'Too Many Requests', headers: retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) } });

// ─── The fetcher ───

test('retry-after reads seconds or an HTTP date; anything else is no answer', () => {
  const now = Date.parse('2026-11-29T23:00:00Z');
  assert.equal(retryAfterMs('60', now), 60_000);
  assert.equal(retryAfterMs(' 0 ', now), 0);
  assert.equal(retryAfterMs('Sun, 29 Nov 2026 23:00:30 GMT', now), 30_000);
  assert.equal(retryAfterMs('Sun, 29 Nov 2026 22:59:00 GMT', now), 0, 'a date in the past waits nothing');
  assert.equal(retryAfterMs(null, now), null);
  assert.equal(retryAfterMs('soon', now), null);
  assert.equal(retryAfterMs('-5', now), null);
  // The three HTTP-date shapes parse; text that only contains a number does not.
  assert.equal(retryAfterMs('Sunday, 29-Nov-26 23:00:45 GMT', now), 45_000);
  assert.equal(retryAfterMs('Sun Nov 29 23:01:00 2026', now), 60_000);
  assert.equal(retryAfterMs('Tue Dec  1 23:00:00 2026', now), 2 * 86_400_000);
  assert.equal(retryAfterMs('foo 1', now), null);
  assert.equal(retryAfterMs('in 30 seconds', now), null);
  assert.equal(retryAfterMs('Sun, 29 Nov 2026', now), null);
});

test('a 429 with retry-after 60 waits the whole window, then asks once more and gets the page', async () => {
  const url = PRODUCTS[0];
  const h = harness({ [url]: [tooMany(60), ok(url)] });
  const fetcher = politeFetcher(h.seams);
  const res = await fetcher.fetch(url, POLICY);
  assert.equal(res.outcome, 'ok');
  assert.equal(res.status, 200);
  assert.deepEqual(h.sleeps, [60_000]);
  assert.equal(h.log.length, 2);
  assert.ok(h.log[1].at - h.log[0].at >= 60_000, 'never inside the window');
  assert.equal(fetcher.limited, false);
});

test('a second 429, a retry-after past the 90 s cap, or a 403 after a 429 stops reading the site: no more requests', async () => {
  // A second 429.
  let h = harness({ [PRODUCTS[0]]: tooMany(30), [PRODUCTS[1]]: ok(PRODUCTS[1]) });
  let fetcher = politeFetcher(h.seams);
  let res = await fetcher.fetch(PRODUCTS[0], POLICY);
  assert.deepEqual([res.outcome, res.code], ['refused', 'RATE_LIMITED']);
  assert.equal(fetcher.limited, true);
  const after = await fetcher.fetch(PRODUCTS[1], POLICY);
  assert.equal(after.code, 'RATE_LIMITED');
  assert.deepEqual(h.log.map((e) => e.url), [PRODUCTS[0], PRODUCTS[0]], 'nothing is requested once the site limits us');

  // A window longer than the cap: no wait, no retry.
  h = harness({ [PRODUCTS[0]]: tooMany(MAX_WAIT_MS / 1000 + 30) });
  fetcher = politeFetcher(h.seams);
  res = await fetcher.fetch(PRODUCTS[0], POLICY);
  assert.equal(res.code, 'RATE_LIMITED');
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.log.length, 1);

  // The bot check after a 429, on the retry or on a later page.
  h = harness({ [PRODUCTS[0]]: [tooMany(10), ok(PRODUCTS[0])], [PRODUCTS[1]]: { status: 403, body: BOT_CHECK } });
  fetcher = politeFetcher(h.seams);
  assert.equal((await fetcher.fetch(PRODUCTS[0], POLICY)).status, 200);
  res = await fetcher.fetch(PRODUCTS[1], POLICY);
  assert.equal(res.code, 'RATE_LIMITED');

  // Positive control: a 403 with no 429 before it is the site's answer, returned as it is.
  h = harness({ [PRODUCTS[1]]: { status: 403, body: 'Forbidden' } });
  fetcher = politeFetcher(h.seams);
  res = await fetcher.fetch(PRODUCTS[1], POLICY);
  assert.deepEqual([res.outcome, res.status], ['ok', 403]);
  assert.equal(fetcher.limited, false);
});

test('a 429 with no retry-after waits a minute before the one retry', async () => {
  const h = harness({ [PRODUCTS[0]]: [tooMany(), ok(PRODUCTS[0])] });
  const res = await politeFetcher(h.seams).fetch(PRODUCTS[0], POLICY);
  assert.equal(res.status, 200);
  assert.deepEqual(h.sleeps, [60_000]);
});

test('requests are paced: at most a few a second, robots.txt included', async () => {
  const script = { [`${ORIGIN}/robots.txt`]: { status: 200, body: 'User-agent: *\nAllow: /\n', content_type: 'text/plain' } };
  for (const url of PRODUCTS) script[url] = ok(url);
  const h = harness(script, { minIntervalMs: MIN_INTERVAL_MS });
  const fetcher = politeFetcher(h.seams);
  await fetcher.robots(POLICY);
  for (const url of PRODUCTS) await fetcher.fetch(url, POLICY);
  const gaps = h.log.slice(1).map((e, i) => e.at - h.log[i].at);
  assert.equal(gaps.length, PRODUCTS.length);
  for (const gap of gaps) assert.ok(gap >= MIN_INTERVAL_MS, `gap ${gap}`);
  assert.ok(MIN_INTERVAL_MS >= 250 && MIN_INTERVAL_MS <= 1000, 'a few requests a second');
  // A scripted transport without a pace asks for none: the fixtures have no server to spare.
  const quiet = harness(script);
  const q = politeFetcher(quiet.seams);
  for (const url of PRODUCTS) await q.fetch(url, POLICY);
  assert.deepEqual(quiet.sleeps, []);
});

test('concurrent calls keep the pace and each reads its own retry-after', async () => {
  const script = {};
  for (const url of PRODUCTS) script[url] = ok(url);
  const h = harness(script, { minIntervalMs: MIN_INTERVAL_MS });
  const fetcher = politeFetcher(h.seams);
  await Promise.all(PRODUCTS.map((url) => fetcher.fetch(url, POLICY)));
  const gaps = h.log.slice(1).map((e, i) => e.at - h.log[i].at);
  assert.equal(gaps.length, PRODUCTS.length - 1);
  for (const gap of gaps) assert.ok(gap >= MIN_INTERVAL_MS, `gaps ${gaps}`);

  // A 429 with retry-after 5 next to a page whose header says an hour: the 429 waits 5 s.
  const both = harness({
    [PRODUCTS[0]]: [tooMany(5), ok(PRODUCTS[0])],
    [PRODUCTS[1]]: { ...ok(PRODUCTS[1]), headers: { 'retry-after': '3600' } },
  });
  const f = politeFetcher(both.seams);
  const [a, b] = await Promise.all([f.fetch(PRODUCTS[0], POLICY), f.fetch(PRODUCTS[1], POLICY)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual(both.sleeps, [5_000]);
  assert.equal(f.limited, false);
});

test('one 429 is waited out per run: a 429 on a later page stops reading without a second wait', async () => {
  const h = harness({
    [PRODUCTS[0]]: [tooMany(10), ok(PRODUCTS[0])],
    [PRODUCTS[1]]: [tooMany(10), ok(PRODUCTS[1])],
    [PRODUCTS[2]]: ok(PRODUCTS[2]),
  });
  const fetcher = politeFetcher(h.seams);
  assert.equal((await fetcher.fetch(PRODUCTS[0], POLICY)).status, 200);
  assert.equal((await fetcher.fetch(PRODUCTS[1], POLICY)).code, 'RATE_LIMITED');
  assert.equal((await fetcher.fetch(PRODUCTS[2], POLICY)).code, 'RATE_LIMITED');
  assert.deepEqual(h.sleeps, [10_000], 'the budget of one wait is spent on page 1');
  assert.deepEqual(h.log.map((e) => e.url), [PRODUCTS[0], PRODUCTS[0], PRODUCTS[1]]);
});

test('a call that slept through a 429 asks nothing more when a concurrent call found the site limited meanwhile', async () => {
  const h = harness({ [PRODUCTS[0]]: [tooMany(10), ok(PRODUCTS[0])], [PRODUCTS[1]]: [tooMany(10), ok(PRODUCTS[1])] });
  // The sleep ends on a later macrotask, so the other call's 429 lands while this one waits.
  h.seams.polite.sleep = (ms) => new Promise((resolve) => setTimeout(() => { h.sleeps.push(ms); h.clock.now += ms; resolve(); }, 0));
  const fetcher = politeFetcher(h.seams);
  const [a, b] = await Promise.all([fetcher.fetch(PRODUCTS[0], POLICY), fetcher.fetch(PRODUCTS[1], POLICY)]);
  assert.deepEqual([a.code, b.code], ['RATE_LIMITED', 'RATE_LIMITED']);
  assert.deepEqual(h.log.map((e) => e.url), [PRODUCTS[0], PRODUCTS[1]], 'no retry after the site limited us');
});

test('a 403 counts as the limit only within five minutes of the last 429', async () => {
  assert.equal(LIMIT_WINDOW_MS, 5 * 60_000);
  const script = { [PRODUCTS[0]]: [tooMany(10), ok(PRODUCTS[0])], [PRODUCTS[1]]: { status: 403, body: 'Forbidden' } };
  const h = harness(script);
  const fetcher = politeFetcher(h.seams);
  assert.equal((await fetcher.fetch(PRODUCTS[0], POLICY)).status, 200);
  h.clock.now += LIMIT_WINDOW_MS + 1_000;
  const res = await fetcher.fetch(PRODUCTS[1], POLICY);
  assert.deepEqual([res.outcome, res.status], ['ok', 403], 'a 403 long after the 429 is the page\'s own answer');
  assert.equal(fetcher.limited, false);
});

// ─── audit ───

async function tempHome(t, prefix = 'seo-polite-') {
  const home = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function storeScript(overrides = {}) {
  const script = {
    [`${ORIGIN}/robots.txt`]: { status: 200, body: `User-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`, content_type: 'text/plain' },
    [PROBE_URL]: { status: 404, body: 'not found' },
    [SITEMAP_URL]: { status: 200, body: urlset([HOME, ...PRODUCTS]), content_type: 'application/xml' },
    [HOME]: ok(HOME),
  };
  for (const url of PRODUCTS) script[url] = ok(url);
  return { ...script, ...overrides };
}

async function auditStore(t, script, ui_locale = 'ru') {
  const home = await tempHome(t);
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ origin: ORIGIN, ui_locale, mode: 'basic' }));
  await writeFile(path.join(ws, 'pages.json'), JSON.stringify({
    pages: [HOME, ...PRODUCTS].map((url) => ({ url, locale: null, section: url === HOME ? '' : 'products', source: 'existing', surface: false })),
  }));
  const h = harness(script);
  const result = await runAudit({ site: SITE, home, env: {}, now: NOW, random: (n) => Buffer.alloc(n, 0xab), seams: h.seams });
  return { result, ws, h, md: await readFile(result.reportPath, 'utf8') };
}

// What the next session's run says about the audit, a day later.
async function auditDue(result, ws) {
  const home = path.dirname(path.dirname(ws));
  const start = await runStart({ site: SITE, home, env: {}, now: new Date('2026-11-30T09:00:00Z'), random: () => 'r1' });
  const { status, reason } = start.due.find((d) => d.stage === 'audit');
  return { status, reason };
}

test('audit: a site that limits requests mid-run gets a report of what was read, the limit named in the head, and no hard failure', async (t) => {
  const script = storeScript({ [PRODUCTS[2]]: tooMany(30), [PRODUCTS[3]]: { status: 403, body: BOT_CHECK } });
  const { result, ws, h, md } = await auditStore(t, script);
  assert.deepEqual(result.pages.map((p) => p.url), [HOME, PRODUCTS[0], PRODUCTS[1]], 'the pages read before the limit');
  assert.equal(result.limited, true);
  assert.equal(result.status, 'limited', 'a partial audit is not a finished one');
  assert.equal(exitCode(result), 0, 'pages were read: the report is worth reading, exit 0');
  const happened = md.split('\n').find((l) => l.startsWith('**Что произошло:**'));
  assert.match(happened, /проверено 3 из 7 страниц/);
  assert.match(happened, /сайт временно ограничил запросы, повторю на следующем запуске/);
  assert.equal(h.log.filter((e) => e.url === PRODUCTS[2]).length, 2, 'one retry after the window');
  for (const url of [PRODUCTS[3], PRODUCTS[4], PRODUCTS[5], PROBE_URL, SITEMAP_URL]) {
    assert.equal(h.log.some((e) => e.url === url), false, `${url} is not requested after the limit`);
  }
  // Pages that were not read keep no verdict in audit.json.
  const state = JSON.parse(await readFile(path.join(ws, 'audit.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.pages).sort(), [HOME, PRODUCTS[0], PRODUCTS[1]].sort());
  const log = await readFile(path.join(ws, 'log.md'), 'utf8');
  assert.match(log, /· audit limited · .*сайт ограничил запросы/);
  assert.equal(/· audit · /.test(log), false, 'no line that run counts as a finished audit');
  // The next session still has the audit due: a partial audit does not start the 30 days.
  assert.deepEqual(await auditDue(result, ws), { status: 'due', reason: 'ещё не запускался' });

  const en = await auditStore(t, script, 'en');
  assert.match(en.md, /the site limited requests for a while; I will try again on the next run/);
});

test('audit: a site that limits requests from the first one reads 0 pages, counts as no audit, and exits non-zero', async (t) => {
  const script = storeScript({ [`${ORIGIN}/robots.txt`]: [tooMany(30), tooMany(30)] });
  const { result, ws, h } = await auditStore(t, script);
  assert.deepEqual([result.status, result.limited, result.pages.length], ['limited', true, 0]);
  assert.equal(exitCode(result), 4);
  assert.deepEqual(h.log.map((e) => e.url), [`${ORIGIN}/robots.txt`, `${ORIGIN}/robots.txt`]);
  assert.deepEqual(await auditDue(result, ws), { status: 'due', reason: 'ещё не запускался' });
});

test('audit: a 429 the retry clears changes nothing in the report', async (t) => {
  const { result, md, ws } = await auditStore(t, storeScript({ [PRODUCTS[0]]: [tooMany(5), ok(PRODUCTS[0])] }));
  assert.equal(result.limited, false);
  assert.deepEqual([result.status, exitCode(result)], ['ok', 0]);
  // Positive control: a finished audit starts the 30 days.
  assert.deepEqual(await auditDue(result, ws), { status: 'skip', reason: '2026-11-29' });
  assert.equal(result.pages.length, 7);
  assert.equal(md.includes('ограничил запросы'), false);
});

// ─── detect ───

test('detect: a site that limits requests writes no workspace file and rejects DETECT_RATE_LIMITED with the limit in words', async (t) => {
  const home = await tempHome(t);
  const repo = await tempHome(t, 'seo-polite-repo-');
  const script = {
    [`${ORIGIN}/robots.txt`]: { status: 200, body: `User-agent: *\nSitemap: ${SITEMAP_URL}\n`, content_type: 'text/plain' },
    [SITEMAP_URL]: [tooMany(20), tooMany(20)],
    [HOME]: ok(HOME),
  };
  const h = harness(script);
  await assert.rejects(
    async () => runDetect({ site: ORIGIN, repo, home, env: {}, now: NOW, seams: h.seams }),
    (err) => {
      assert.equal(err.code, 'DETECT_RATE_LIMITED');
      assert.match(err.message, /limited requests/);
      return true;
    },
  );
  assert.equal(h.log.some((e) => e.url === HOME), false, 'nothing is requested after the limit');
  const ws = path.join(home, 'seo-machine', SITE);
  for (const name of ['pages.json', 'inventory.json', 'surface.md', 'config.json']) {
    await assert.rejects(access(path.join(ws, name)), `${name} is not written`);
  }
});

test('the live-fetch trap was never hit', () => {
  assert.equal(trappedFetchCalls, 0);
  globalThis.fetch = liveFetch;
});
