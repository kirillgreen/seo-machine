// Workspace library — acceptance tests for scripts/lib/workspace.mjs.
// Real temp directories, no fs mocking. home / env / now / pid are passed explicitly.
// Every call is awaited, so the tests hold whether an export is sync or async.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  siteHost,
  resolveWorkspace,
  credentialsPath,
  readJson,
  writeJson,
  appendLog,
  upsertPages,
  acquireLock,
  releaseLock,
  repoSubdir,
} from '../scripts/lib/workspace.mjs';

const T0 = new Date('2026-10-14T09:00:00.000Z');
const minutes = (n) => n * 60 * 1000;
const later = (date, ms) => new Date(date.getTime() + ms);

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'seo-ws-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A workspace directory that already exists.
async function tempWorkspace(t) {
  const root = await tempDir(t);
  const ws = path.join(root, 'ws');
  await mkdir(ws);
  return ws;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function readLock(ws) {
  return JSON.parse(await readFile(path.join(ws, '.run.lock'), 'utf8'));
}

// ─── Acceptance criteria ───────────────────────────────────────────────

test('resolveWorkspace puts the site folder under <home>/seo-machine/<site>', async () => {
  const ws = await resolveWorkspace({ site: 'cards.example.com', env: {}, home: '/h' });
  assert.equal(ws, '/h/seo-machine/cards.example.com');
});

test('SEO_MACHINE_WORKSPACE overrides the location whatever the site', async () => {
  const env = { SEO_MACHINE_WORKSPACE: '/w' };
  assert.equal(await resolveWorkspace({ site: 'cards.example.com', env, home: '/h' }), '/w');
  assert.equal(await resolveWorkspace({ site: 'yachts.example.com', env, home: '/h' }), '/w');
});

test('credentialsPath returns <home>/.config/seo-machine/<site>.json', async () => {
  const file = await credentialsPath({ site: 'cards.example.com', home: '/h' });
  assert.equal(file, '/h/.config/seo-machine/cards.example.com.json');
});

test('writeJson creates the workspace, writes 2-space JSON with a newline in given key order, leaves no temp file', async (t) => {
  const root = await tempDir(t);
  const ws = path.join(root, 'not-yet-created');

  await writeJson(ws, 'config.json', { b: 1, a: 2 });

  const bytes = await readFile(path.join(ws, 'config.json'), 'utf8');
  assert.equal(bytes, '{\n  "b": 1,\n  "a": 2\n}\n');
  assert.deepEqual(await readdir(ws), ['config.json']);
});

test('readJson returns what writeJson wrote, and the fallback for a missing file', async (t) => {
  const ws = await tempWorkspace(t);
  const value = { b: 1, a: 2, nested: { list: [1, 'two'] } };

  await writeJson(ws, 'config.json', value);

  assert.deepEqual(await readJson(ws, 'config.json'), value);
  assert.deepEqual(await readJson(ws, 'missing.json', { pages: [] }), { pages: [] });
});

test('appendLog creates log.md with a header, then appends one line keeping earlier bytes', async (t) => {
  const ws = await tempWorkspace(t);
  const logFile = path.join(ws, 'log.md');

  await appendLog(ws, { stage: 'track', message: 'report written', now: new Date('2026-10-14T09:05:00Z') });
  const first = await readFile(logFile, 'utf8');
  assert.equal(first, '# Log\n\n- 2026-10-14 09:05 UTC · track · report written\n');

  await appendLog(ws, { stage: 'audit', message: 'audit done', now: new Date('2026-10-15T17:30:00Z') });
  const second = await readFile(logFile, 'utf8');
  assert.equal(
    second,
    '# Log\n\n- 2026-10-14 09:05 UTC · track · report written\n- 2026-10-15 17:30 UTC · audit · audit done\n',
  );
  assert.equal(second.startsWith(first), true);
});

test('upsertPages creates pages.json, then merges by url and sorts by url', async (t) => {
  const ws = await tempWorkspace(t);
  const pagesFile = path.join(ws, 'pages.json');

  await upsertPages(ws, [{ url: 'https://x/b', title: 'B', source: 'existing' }]);
  assert.deepEqual(JSON.parse(await readFile(pagesFile, 'utf8')), {
    pages: [{ url: 'https://x/b', title: 'B', source: 'existing' }],
  });

  await upsertPages(ws, [
    { url: 'https://x/b', merged: true },
    { url: 'https://x/a', title: 'A', source: 'machine' },
  ]);
  assert.deepEqual(JSON.parse(await readFile(pagesFile, 'utf8')), {
    pages: [
      { url: 'https://x/a', title: 'A', source: 'machine' },
      { url: 'https://x/b', title: 'B', source: 'existing', merged: true },
    ],
  });
});

test('acquireLock writes .run.lock; a second pid 10 minutes later is refused and the file is unchanged', async (t) => {
  const ws = await tempWorkspace(t);
  const lockFile = path.join(ws, '.run.lock');

  const first = await acquireLock(ws, { pid: 111, now: T0 });
  assert.deepEqual(first, { acquired: true });
  assert.deepEqual(await readLock(ws), { pid: 111, startedAt: T0.toISOString() });
  const bytesBefore = await readFile(lockFile, 'utf8');

  const second = await acquireLock(ws, { pid: 222, now: later(T0, minutes(10)) });
  assert.deepEqual(second, {
    acquired: false,
    holder: { pid: 111, startedAt: '2026-10-14T09:00:00.000Z' },
  });
  assert.equal(await readFile(lockFile, 'utf8'), bytesBefore);
});

test('takes over a lock older than 30 minutes with the default staleMs', async (t) => {
  const ws = await tempWorkspace(t);
  const oldIso = T0.toISOString();
  await writeFile(path.join(ws, '.run.lock'), JSON.stringify({ pid: 111, startedAt: oldIso }, null, 2) + '\n');
  const now = later(T0, minutes(31));

  const result = await acquireLock(ws, { pid: 222, now });

  assert.deepEqual(result, { acquired: true, tookOverStale: { pid: 111, startedAt: oldIso } });
  assert.deepEqual(await readLock(ws), { pid: 222, startedAt: now.toISOString() });
});

test('releaseLock deletes only the lock held by the same pid', async (t) => {
  const ws = await tempWorkspace(t);
  const lockFile = path.join(ws, '.run.lock');
  assert.deepEqual(await acquireLock(ws, { pid: 111, now: T0 }), { acquired: true });

  assert.deepEqual(await releaseLock(ws, { pid: 222 }), { released: false });
  assert.equal(await exists(lockFile), true);
  assert.deepEqual(await readLock(ws), { pid: 111, startedAt: T0.toISOString() });

  assert.deepEqual(await releaseLock(ws, { pid: 111 }), { released: true });
  assert.equal(await exists(lockFile), false);
});

// ─── Edge cases ────────────────────────────────────────────────────────

test('URL-prefix and sc-domain sites normalise to a bare host for folder and credential names', async () => {
  assert.equal(
    await resolveWorkspace({ site: 'https://cards.example.com/', env: {}, home: '/h' }),
    '/h/seo-machine/cards.example.com',
  );
  assert.equal(
    await resolveWorkspace({ site: 'sc-domain:yachts.example.com', env: {}, home: '/h' }),
    '/h/seo-machine/yachts.example.com',
  );
  assert.equal(
    await credentialsPath({ site: 'https://cards.example.com/', home: '/h' }),
    '/h/.config/seo-machine/cards.example.com.json',
  );
  assert.equal(
    await credentialsPath({ site: 'sc-domain:yachts.example.com', home: '/h' }),
    '/h/.config/seo-machine/yachts.example.com.json',
  );
});

test('a .run.lock holding invalid JSON is taken over as corrupt', async (t) => {
  const ws = await tempWorkspace(t);
  await writeFile(path.join(ws, '.run.lock'), '{ not json');

  const result = await acquireLock(ws, { pid: 222, now: T0 });

  assert.deepEqual(result, { acquired: true, tookOverStale: { corrupt: true } });
  assert.deepEqual(await readLock(ws), { pid: 222, startedAt: T0.toISOString() });
});

test('two concurrent acquireLock calls on a free workspace yield exactly one acquired: true', async (t) => {
  const ws = await tempWorkspace(t);

  const results = await Promise.all([
    acquireLock(ws, { pid: 1, now: T0 }),
    acquireLock(ws, { pid: 2, now: T0 }),
  ]);

  const winners = results.filter((r) => r.acquired === true);
  const losers = results.filter((r) => r.acquired === false);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  const winnerPid = results[0].acquired ? 1 : 2;
  assert.deepEqual(await readLock(ws), { pid: winnerPid, startedAt: T0.toISOString() });
  assert.deepEqual(losers[0].holder, { pid: winnerPid, startedAt: T0.toISOString() });
});

// ─── Error cases ───────────────────────────────────────────────────────

test('readJson on corrupt JSON throws WS_BAD_JSON naming the file and never returns the fallback', async (t) => {
  const ws = await tempWorkspace(t);
  const file = path.join(ws, 'config.json');
  await writeFile(file, '{ "a": 1,, }');

  await assert.rejects(
    async () => readJson(ws, 'config.json', { fallback: true }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.code, 'WS_BAD_JSON');
      assert.equal(err.message.includes(file), true, `message should contain ${file}: ${err.message}`);
      return true;
    },
  );
});

test('resolveWorkspace with an empty site throws WS_NO_SITE', async () => {
  await assert.rejects(
    async () => resolveWorkspace({ site: '', env: {}, home: '/h' }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.code, 'WS_NO_SITE');
      return true;
    },
  );
});

// ─── Site validation (security review M2) ──────────────────────────────
// The host names a folder under <home>/seo-machine/ and a file under
// <home>/.config/seo-machine/, so it must be a plain hostname: anything that
// could climb out of those folders or name a sub-path is refused.

const BAD_SITES = [
  '../../x',
  'sc-domain:../gcloud/application_default_credentials',
  'example.com/blog/',
  'https://../',
  'https://%2e%2e/',
  '..',
  'a..b',
  '-cards.example.com',
  'cards-.example.com',
  'exa_mple.com',
  'cards.example.com:8080',
  'http://[::1]/',
  'sc-domain:',
  `${'a'.repeat(64)}.com`,
  `${'a'.repeat(63)}.`.repeat(4) + 'com',
];

test('M2: siteHost, credentialsPath and resolveWorkspace refuse traversal, sub-paths, ports and malformed hosts with WS_BAD_SITE naming the value', async () => {
  for (const site of BAD_SITES) {
    const calls = {
      siteHost: async () => siteHost(site),
      credentialsPath: async () => credentialsPath({ site, home: '/h' }),
      resolveWorkspace: async () => resolveWorkspace({ site, env: {}, home: '/h' }),
    };
    for (const [name, call] of Object.entries(calls)) {
      await assert.rejects(call, (err) => {
        assert.equal(err.code, 'WS_BAD_SITE', `${name}(${JSON.stringify(site)}) must reject WS_BAD_SITE, got ${err.code}`);
        assert.ok(err.message.includes(site), `message must name ${JSON.stringify(site)}: ${err.message}`);
        return true;
      }, `${name}(${JSON.stringify(site)}) must reject`);
    }
  }
});

test('M2: siteHost lowercases, reduces a URL to its hostname and keeps sc-domain and bare hosts', async () => {
  assert.equal(siteHost('Cards.Example.com'), 'cards.example.com');
  assert.equal(siteHost('https://example.com/blog/'), 'example.com');
  assert.equal(siteHost('HTTPS://Example.COM:8443/x?y#z'), 'example.com');
  assert.equal(siteHost('sc-domain:Yachts.Example.com'), 'yachts.example.com');
  assert.equal(siteHost('  cards.example.com/  '), 'cards.example.com');
  assert.equal(siteHost('https://пример.рф/'), 'xn--e1afmkfd.xn--p1ai');
  assert.equal(siteHost('http://127.0.0.1:8080/'), '127.0.0.1');
  assert.equal(siteHost('localhost'), 'localhost');
  assert.equal(await credentialsPath({ site: 'Cards.Example.com', home: '/h' }), '/h/.config/seo-machine/cards.example.com.json');
  assert.equal(await resolveWorkspace({ site: 'Cards.Example.com', env: {}, home: '/h' }), '/h/seo-machine/cards.example.com');
});

test('M2: every path credentialsPath and resolveWorkspace return sits directly inside their base folder', async () => {
  const sites = [
    ...BAD_SITES,
    'cards.example.com',
    'https://cards.example.com/',
    'sc-domain:yachts.example.com',
    'Cards.Example.com',
    '.',
    'sc-domain:..',
    'https://./',
    '../../x/../..',
    'https://x/../../',
  ];
  for (const site of sites) {
    for (const [name, call, base] of [
      ['credentialsPath', () => credentialsPath({ site, home: '/h' }), '/h/.config/seo-machine'],
      ['resolveWorkspace', () => resolveWorkspace({ site, env: {}, home: '/h' }), '/h/seo-machine'],
    ]) {
      let out;
      try {
        out = await call();
      } catch (err) {
        assert.equal(err.code, 'WS_BAD_SITE', `${name}(${JSON.stringify(site)}) threw ${err.code}`);
        continue;
      }
      assert.equal(path.dirname(out), base, `${name}(${JSON.stringify(site)}) = ${out} escapes ${base}`);
    }
  }
});

// ─── Lock robustness ───────────────────────────────────────────────────
// releaseLock takes an optional `afterRead` hook: an async function it awaits
// once, after it has read the lock and found `pid` as the holder and before it
// takes the lock away. The test uses it to swap the holder in that window.

test('acquireLock takes over a lock whose holder has no parseable startedAt, or an empty lock file, as corrupt', async (t) => {
  for (const holder of ['{}', '42', 'null', '{"pid":"x"}', '{"pid":"x","startedAt":"garbage"}', '']) {
    const ws = await tempWorkspace(t);
    await writeFile(path.join(ws, '.run.lock'), holder);

    const result = await acquireLock(ws, { pid: 222, now: T0 });

    assert.deepEqual(result, { acquired: true, tookOverStale: { corrupt: true } }, `lock ${JSON.stringify(holder)}`);
    assert.deepEqual(await readLock(ws), { pid: 222, startedAt: T0.toISOString() }, `lock ${JSON.stringify(holder)}`);
  }

  // Near miss: a fresh holder with a parseable startedAt is still busy.
  const ws = await tempWorkspace(t);
  const fresh = JSON.stringify({ pid: 'x', startedAt: T0.toISOString() });
  await writeFile(path.join(ws, '.run.lock'), fresh);
  assert.deepEqual(await acquireLock(ws, { pid: 222, now: later(T0, minutes(1)) }), {
    acquired: false,
    holder: { pid: 'x', startedAt: T0.toISOString() },
  });
  assert.equal(await readFile(path.join(ws, '.run.lock'), 'utf8'), fresh);
});

test('releaseLock leaves intact a lock another holder took over between its read and its removal', async (t) => {
  // Control: with nothing in between, the holder's release leaves an empty workspace.
  const plain = await tempWorkspace(t);
  assert.deepEqual(await acquireLock(plain, { pid: 'A', now: T0 }), { acquired: true });
  let calls = 0;
  assert.deepEqual(await releaseLock(plain, { pid: 'A', afterRead: async () => { calls++; } }), { released: true });
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(plain), []);

  const ws = await tempWorkspace(t);
  const lockFile = path.join(ws, '.run.lock');
  assert.deepEqual(await acquireLock(ws, { pid: 'A', now: T0 }), { acquired: true });
  const replacement = JSON.stringify({ pid: 'B', startedAt: later(T0, minutes(200)).toISOString() }, null, 2) + '\n';

  const result = await releaseLock(ws, {
    pid: 'A',
    afterRead: async () => {
      await rm(lockFile);
      await writeFile(lockFile, replacement);
    },
  });

  assert.deepEqual(result, { released: false });
  assert.equal(await readFile(lockFile, 'utf8'), replacement);
  assert.deepEqual(await readdir(ws), ['.run.lock']);
});

// ─── repoSubdir: a folder inside the product repo, as config.json names it ───

test('repoSubdir keeps a plain relative folder, normalised, and "." for the root', () => {
  assert.equal(repoSubdir('apps/web'), 'apps/web');
  assert.equal(repoSubdir('apps/web/'), 'apps/web');
  assert.equal(repoSubdir('./apps/./web'), 'apps/web');
  assert.equal(repoSubdir('.'), '.');
  assert.equal(repoSubdir('packages/web-app_2'), 'packages/web-app_2');
});

test('repoSubdir refuses any .. segment, even one that normalises away inside the repo', () => {
  for (const raw of ['apps/../web', 'apps/..', 'apps/../packages/x', '..', '../web', 'apps/web/..']) {
    assert.equal(repoSubdir(raw), null, JSON.stringify(raw));
  }
});

test('repoSubdir refuses format characters, a space at either end of a segment, a trailing dot, and a colon', () => {
  const bad = [
    'apps/\u200bweb', 'apps/web\u200e', '\ufeffapps/web', 'apps/\u2028web',
    'apps/web ', ' apps/web', 'apps /web', 'apps/ web',
    'apps./web', 'apps/web.', 'apps/web../x',
    'C:/apps', 'apps/c:web', 'apps:web',
    '.git ', '.git.', '.g\u200bit', 'apps/.GIT/x',
  ];
  for (const raw of bad) assert.equal(repoSubdir(raw), null, JSON.stringify(raw));
  // A space or dot inside a segment is a plain name.
  assert.equal(repoSubdir('apps/my web'), 'apps/my web');
  assert.equal(repoSubdir('apps/web.v2'), 'apps/web.v2');
});
