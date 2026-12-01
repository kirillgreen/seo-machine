// Publish run — acceptance tests for scripts/publish.mjs.
//
// Pinned API (the module under test does not exist yet, so this file fails to
// load until it does):
//
//   export async function runPublish({
//     site, home, env, now, url,          // url: the optional single --url row
//     exec,                               // (cmd, args) => Promise<{ stdout }>; rejects with err.stderr (string)
//     fetch, apiBase, tokenUrl,           // Search Console + IndexNow HTTP, same token tiers as track (ADC via exec, then OAuth)
//     seams,                              // { transport, resolve } for the bounded fetcher (site pages, robots.txt, sitemaps, key file)
//     sleep,                              // (ms) => Promise; the only wait between verification attempts
//     indexNowEndpoint,                   // default https://api.indexnow.org/indexnow
//   }) => Promise<{ status: 'ok' | 'error', reportPath: string, ... }>
//
//   git argv (exact):  ['-C', repo, 'fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]
//                      ['-C', repo, 'log', `origin/${branch}`, '-1', '--format=%H%x09%cI', '--', file]
//                      ['-C', repo, 'show', `${commit}:${file}`]
//                      ['-C', repo, 'merge-base', '--is-ancestor', head, `origin/${branch}`]
//   git argv (tolerant): rev-parse — the last argument is `<rev>:<file>`; flags before it are ignored
//   gh argv (tolerant):  ['pr', 'view', pr, ..., '--json', 'state,mergeCommit,mergedAt', ...]
//   A failing git call rejects with an Error carrying `stderr` (string), as
//   util.promisify(execFile) does. `git show` stdout is the file content, unmodified.
//
// Integration style: the run composes the REAL scripts/lib/{fetch,gsc,workspace}.mjs.
// Boundaries: a fresh temp home and temp repo dir per test, a fake `exec` that
// answers git (fetch/log/show) and gcloud (ADC token), a scripted transport and
// resolver keyed by full URL for every site request, a local node:http mock
// server standing in for Search Console (`apiBase`) and IndexNow
// (`indexNowEndpoint`) reached through a recording `fetch`, a fake `sleep` on a
// virtual clock, and a fixed `now`. A suite-level trap replaces
// `globalThis.fetch`; the last test asserts it was never reached.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, link, lstat, readdir, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runPublish } from '../scripts/publish.mjs';
import { startMockServer } from './helpers/mock-server.mjs';
import { QUOTA_PROJECT_403, INSPECT_OUTSIDE_PROPERTY_403, RATE_LIMIT_403 } from './helpers/gsc-errors.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH_SCRIPT = path.join(REPO_ROOT, 'scripts', 'publish.mjs');

// ─── The suite-level live-fetch trap ───
const realFetch = globalThis.fetch;
let trappedFetchCalls = 0;
globalThis.fetch = (...args) => {
  trappedFetchCalls += 1;
  throw new Error(`the suite must never make a live fetch: ${String(args[0])}`);
};

const SITE = 'cards.example.com';
const ORIGIN = 'https://cards.example.com';
const NOW = new Date('2026-10-13T09:00:00Z');
const NOW_ISO = NOW.toISOString();
const LOG_PREFIX = '- 2026-10-13 09:00 UTC · publish · ';
const REPORT_NAME = '2026-10-13-publish.md';
const PUBLIC_IP = '93.184.216.34';
const TOKEN = 'ya29.publish-test-token';
const PROPERTY = 'sc-domain:cards.example.com';
const KEY = '5f2c8e1a9b7d4c6e8f0a1b2c3d4e5f60';
const KEY_URL = `${ORIGIN}/${KEY}.txt`;
const SITEMAP_URL = `${ORIGIN}/sitemap.xml`;
const MERGED_AT = '2026-10-12T18:04:11+01:00';
const CARDS_SHELL_TITLE = 'Example Cards — AI Flashcards from Your Language Lessons';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const commitOf = (slug, n = 1) => createHash('sha1').update(`${slug}#${n}`).digest('hex');

const RU = {
  happened: '**Что произошло:** ',
  propose: '**Что предлагаю:** ',
  need: '**Что нужно от тебя:** ',
  // The state of a submitted page names the day it was sent: NOW's, unless a test says another.
  submitted: 'отправлено 13 октября, ещё не в индексе',
  submittedOn: (date) => `отправлено ${date}, ещё не в индексе`,
};
const EN = {
  happened: '**What happened:** ',
  propose: '**What I propose:** ',
  need: '**What I need from you:** ',
  submitted: 'submitted October 13, not indexed yet',
  submittedOn: (date) => `submitted ${date}, not indexed yet`,
};

// ─── Page fixtures: a merged Markdown file and the live HTML it renders to ───

// Frontmatter title (quoted: it holds a colon), curly apostrophe and `&`; the
// first paragraph wraps across lines and carries a link, inline code and
// emphasis. The HTML encodes `’` as &#8217; and `&` as &amp;, breaks the title
// over a newline and a tab, and puts a comma straight after the link's </a>.
const SER = {
  slug: 'ser-vs-estar',
  url: `${ORIGIN}/blog/ser-vs-estar`,
  file: 'src/content/blog/ser-vs-estar.md',
  md: [
    '---',
    'title: "Ser vs estar: what’s the difference & when to use each"',
    'description: "Two verbs for to be, and how to choose between them."',
    'date: 2026-10-12',
    '---',
    '',
    'Learning **Spanish** means choosing between [ser](https://cards.example.com/blog/ser),',
    '`estar` and the odd *haber* every day. Most learners mix them up for months.',
    '',
    '## When to use ser',
    '',
    'Use *ser* for identity and origin.',
    '',
  ].join('\n'),
  html: [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>Ser vs estar: what&#8217;s the difference &amp;',
    '\twhen to use each | Example Cards</title>',
    '<link rel="canonical" href="https://cards.example.com/blog/ser-vs-estar">',
    '<link rel="alternate" hreflang="ru" href="https://cards.example.com/ru/blog/ser-vs-estar">',
    '<script type="module" src="/assets/index.js"></script>',
    '</head>',
    '<body>',
    '<header><a href="/">Example Cards</a></header>',
    '<article>',
    '  <h1>Ser vs estar: what&#8217;s the difference &amp; when to use each</h1>',
    '  <p>Learning   <strong>Spanish</strong> means choosing between <a href="/blog/ser">ser</a>,',
    '     <code>estar</code> and the odd <em>haber</em>  every day. Most learners mix them up for months.</p>',
    '  <h2>When to use ser</h2>',
    '  <p>Use <em>ser</em> for identity and origin.</p>',
    '</article>',
    '</body>',
    '</html>',
    '',
  ].join('\n'),
};

// No frontmatter title: the first `# ` heading is the title. The live page has
// the app's generic <title>, so the title is found only in the <h1>, which
// wraps over lines. The first sentence ends at `!`.
const POR = {
  slug: 'por-vs-para',
  url: `${ORIGIN}/blog/por-vs-para`,
  file: 'src/content/blog/por-vs-para.md',
  md: [
    '---',
    'description: Cause or goal?',
    '---',
    '',
    '# Por vs para in Spanish',
    '',
    'You’ll use *por* for causes and _para_ for goals! The rest of this guide shows how.',
    '',
  ].join('\n'),
  html: [
    '<!doctype html><html lang="en"><head>',
    `<title>${CARDS_SHELL_TITLE}</title>`,
    '<link rel="canonical" href="https://cards.example.com/blog/por-vs-para">',
    '</head><body><main>',
    '<h1>',
    '    Por vs para',
    '    in Spanish',
    '</h1>',
    '<p>You&#8217;ll use <em>por</em> for causes and <em>para</em> for goals! The rest of this guide shows how.</p>',
    '</main></body></html>',
    '',
  ].join('\n'),
};

// The SPA app shell: 200 for any route, the homepage title, a canonical to the
// home page, no article.
const SHELL_HTML =
  `<!doctype html><html lang="en"><head><title>${CARDS_SHELL_TITLE}</title>` +
  '<link rel="canonical" href="https://cards.example.com/"></head>' +
  '<body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>';

// A plain article: frontmatter title and one paragraph; `canonicals` overrides
// the canonical links on the live page.
function article(slug, { title, sentence, canonicals } = {}) {
  const url = `${ORIGIN}/blog/${slug}`;
  const t = title ?? `Guide to ${slug.replace(/-/g, ' ')}`;
  const s = sentence ?? `This guide explains ${slug.replace(/-/g, ' ')} with real examples.`;
  const links = (canonicals ?? [url]).map((href) => `<link rel="canonical" href="${href}">`).join('');
  return {
    slug,
    url,
    file: `src/content/blog/${slug}.md`,
    md: `---\ntitle: "${t}"\n---\n\n${s} More text follows here.\n`,
    html: `<!doctype html><html lang="en"><head><title>${t} | Example Cards</title>${links}</head>` +
      `<body><h1>${t}</h1><p>${s} More text follows here.</p></body></html>`,
  };
}

const prRow = (page, n = 7) => ({
  url: page.url,
  source: 'machine',
  state: 'pr',
  file: page.file,
  pr: `https://github.com/example/cards/pull/${n}`,
  title: page.slug,
});

const EXISTING_ROW = { url: `${ORIGIN}/pricing`, locale: 'en', section: 'pricing', source: 'existing', surface: false };
// Not a machine row, though it looks like one: it must never be touched or git-logged.
const DECOY_ROW = {
  url: `${ORIGIN}/blog/legacy-guide`,
  source: 'existing',
  state: 'pr',
  file: 'src/content/blog/legacy-guide.md',
  surface: true,
};

// ─── Wire fixtures ───

const urlset = (urls, lastmod = '2026-10-12') =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  urls.map((u) => `  <url><loc>${u}</loc><lastmod>${lastmod}</lastmod></url>\n`).join('') + '</urlset>\n';

const robotsTxt = (sitemaps = [SITEMAP_URL]) =>
  `User-agent: *\nAllow: /\n\n${sitemaps.map((s) => `Sitemap: ${s}`).join('\n')}\n`;

// The site as the transport sees it: robots.txt, the sitemap, the IndexNow key
// file, and each page's HTML.
function siteScript(pages, overrides = {}) {
  const sitemapBody = urlset([`${ORIGIN}/`, ...pages.map((p) => p.url)]);
  return {
    [`${ORIGIN}/robots.txt`]: { status: 200, content_type: 'text/plain', body: robotsTxt() },
    [SITEMAP_URL]: { status: 200, content_type: 'application/xml', body: sitemapBody },
    [KEY_URL]: { status: 200, content_type: 'text/plain', body: `${KEY}\n` },
    ...Object.fromEntries(pages.map((p) => [p.url, { status: 200, body: p.html }])),
    ...overrides,
  };
}

const gitScript = (pages, { at = MERGED_AT, n = 1 } = {}) => ({
  log: Object.fromEntries(pages.map((p) => [p.file, `${commitOf(p.slug, n)}\t${at}\n`])),
  show: Object.fromEntries(pages.map((p) => [`${commitOf(p.slug, n)}:${p.file}`, p.md])),
});

const NOT_INDEXED = {
  verdict: 'NEUTRAL',
  coverageState: 'Discovered - currently not indexed',
  indexingState: 'INDEXING_ALLOWED',
  lastCrawlTime: '1970-01-01T00:00:00Z',
};

// ─── Harness ───

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// `h.git` and `h.site` are read on every call, so a test may swap them between runs.
function fakeExec(h, { adc = true } = {}) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, [...args]]);
    if (cmd === 'gcloud') {
      if (adc) return { stdout: `${TOKEN}\n`, stderr: '' };
      throw Object.assign(new Error('spawn gcloud ENOENT'), { code: 'ENOENT' });
    }
    if (cmd === 'gh') return ghAnswer(h, args);
    if (cmd !== 'git') throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
    const sub = args[2];
    const gitFail = (code, stderr) =>
      Object.assign(new Error(`Command failed: git ${args.join(' ')}`), { code, stdout: '', stderr });
    if (sub === 'merge-base') {
      // `--is-ancestor <head> origin/<branch>`: exit 0 = ancestor, 1 = not, 128 = unknown object.
      const [rev] = args.slice(3).filter((a) => !a.startsWith('-'));
      if (h.git.badObjects?.includes(rev)) throw gitFail(128, `fatal: bad object ${rev}\n`);
      if (h.git.ancestors?.includes(rev)) return { stdout: '', stderr: '' };
      throw gitFail(1, '');
    }
    if (sub === 'rev-parse') {
      const spec = args[args.length - 1];
      const [rev, ...rest] = spec.split(':');
      if (h.git.badObjects?.includes(rev)) throw gitFail(128, `fatal: bad object ${rev}\n`);
      if (h.git.blobs && Object.hasOwn(h.git.blobs, spec)) return { stdout: `${h.git.blobs[spec]}\n`, stderr: '' };
      throw gitFail(128, `fatal: path '${rest.join(':')}' does not exist in '${rev}'\n`);
    }
    if (sub === 'fetch') {
      if (h.git.fetchStderr) {
        throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), { code: 128, stdout: '', stderr: h.git.fetchStderr });
      }
      return { stdout: '', stderr: '' };
    }
    if (sub === 'log') return { stdout: h.git.log?.[args[args.length - 1]] ?? '', stderr: '' };
    if (sub === 'show') {
      const spec = args[3];
      if (h.git.show && Object.hasOwn(h.git.show, spec)) return { stdout: h.git.show[spec], stderr: '' };
      const [commit, ...rest] = spec.split(':');
      throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
        code: 128,
        stdout: '',
        stderr: `fatal: path '${rest.join(':')}' does not exist in '${commit}'\n`,
      });
    }
    throw new Error(`unexpected git ${sub}`);
  };
  return { exec, calls };
}

// `h.gh` maps a PR URL to what `gh pr view <pr> --json state,mergeCommit,mergedAt`
// prints, or to `{ fail: '<stderr>' }` for a non-zero exit. `gh pr merge` marks the entry
// merged (or fails with its `mergeFail`), and `pr view` then prints its `afterMerge`. With `h.gh` unset
// gh is not installed (ENOENT); a PR with no entry fails like an unknown PR.
// `gh api <path>` answers from `h.gh.api[<path>]` (a PR's review comments, the query left
// off), failing when absent; `{ pages: [[…], […]] }` prints one array per page, as an older
// gh does with --paginate.
function ghAnswer(h, args) {
  if (!h.gh) throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn gh', path: 'gh' });
  if (args[0] === 'api') {
    // An approving author's role: `h.gh.permissions[login]`, write by default.
    const role = /^repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(args[1]);
    if (role) {
      const name = h.gh.permissions?.[role[1]] ?? 'write';
      if (name === 'fail') throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}`), { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)\n' });
      return { stdout: `${JSON.stringify({ permission: name === 'maintain' ? 'write' : name, role_name: name })}\n`, stderr: '' };
    }
    const answer = h.gh.api?.[args.find((a) => a.startsWith('repos/')).split('?')[0]];
    if (answer === undefined) throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}`), { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)\n' });
    if (answer.pages) return { stdout: answer.pages.map((page) => JSON.stringify(page)).join('\n'), stderr: '' };
    return { stdout: `${JSON.stringify(answer)}\n`, stderr: '' };
  }
  // pr.mjs names a PR by number and --repo: read it as the PR's URL.
  const byNumber = (n) => (/^\d+$/.test(n) && args.includes('--repo') ? `https://github.com/${args[args.indexOf('--repo') + 1]}/pull/${n}` : n);
  if (args[0] === 'pr' && args[1] === 'merge') {
    const url = byNumber(args[2]);
    const entry = h.gh[url];
    if (!entry || entry.mergeFail) {
      throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}`), { code: 1, stdout: '', stderr: entry?.mergeFail ?? 'GraphQL: Could not resolve to a PullRequest\n' });
    }
    entry.merged = true;
    return { stdout: '', stderr: '' };
  }
  const pr = byNumber(args[args.indexOf('view') + 1]);
  const found = h.gh[pr];
  const answer = (found?.merged && found.afterMerge) || (found ?? { fail: `GraphQL: Could not resolve to a PullRequest (${pr})\n` });
  if (answer.fail) {
    throw Object.assign(new Error(`Command failed: gh ${args.join(' ')}`), { code: 1, stdout: '', stderr: answer.fail });
  }
  // Only the fields named in --json, as gh prints them: a field the script forgets is missing.
  const want = args.includes('--json') ? args[args.indexOf('--json') + 1].split(',') : null;
  const shown = want ? Object.fromEntries(Object.entries(answer).filter(([key]) => want.includes(key))) : answer;
  return { stdout: `${JSON.stringify(shown)}\n`, stderr: '' };
}

// Every site request is logged with the virtual clock; a URL with no entry throws.
function fixtureTransport(h) {
  return async (url, init) => {
    const href = new URL(url).href;
    h.siteLog.push({ url: href, at: h.clock });
    h.events.push({ kind: 'site', url: href });
    const table = Object.fromEntries(Object.entries(h.site).map(([u, e]) => [new URL(u).href, e]));
    // A list is served in order, the last entry repeating.
    const listed = table[href];
    const served = h.served[href] = (h.served[href] ?? -1) + 1;
    const entry = Array.isArray(listed) ? listed[Math.min(served, listed.length - 1)] : listed;
    if (entry === undefined) throw new Error(`no fixture for ${url}`);
    if (entry.throws) throw new Error('connect ECONNRESET');
    const chunks = [new TextEncoder().encode(entry.body ?? '')];
    let index = 0;
    return {
      status: entry.status,
      headers: {
        get: (name) => {
          const lower = name.toLowerCase();
          if (lower === 'location') return entry.location ?? null;
          if (lower === 'content-type') return entry.content_type ?? 'text/html; charset=utf-8';
          return null;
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

const fixtureResolve = async (hostname) => {
  if (['cards.example.com', 'example.com', 'www.example.com'].includes(hostname)) return [PUBLIC_IP];
  throw new Error(`no fixture address for ${hostname}`);
};

function inspectionBody(result) {
  return {
    inspectionResult: {
      indexStatusResult: {
        verdict: result.verdict,
        coverageState: result.coverageState,
        indexingState: result.indexingState,
        lastCrawlTime: result.lastCrawlTime,
        robotsTxtState: 'ALLOWED',
        pageFetchState: 'SUCCESSFUL',
        googleCanonical: null,
        userCanonical: null,
      },
    },
  };
}

function apiHandler(h) {
  return (record) => {
    h.events.push({ kind: 'api', method: record.method, url: record.url });
    if (record.method === 'PUT' && record.url.startsWith('/webmasters/v3/sites/')) return { status: 200, body: '' };
    if (record.method === 'POST' && record.url === '/v1/urlInspection/index:inspect') {
      const failWith = h.inspectStatus?.[record.json?.inspectionUrl];
      if (failWith) return { status: failWith, body: h.inspectBody?.[record.json?.inspectionUrl] ?? { error: { code: failWith, message: `inspection refused with ${failWith}` } } };
      return { status: 200, body: inspectionBody(h.inspections[record.json?.inspectionUrl] ?? NOT_INDEXED) };
    }
    if (record.method === 'POST' && record.url === '/indexnow') return { status: h.indexNowStatus ?? 202, body: '' };
    return { status: 404, body: { error: { code: 404, message: `unexpected ${record.method} ${record.url}` } } };
  };
}

const RU_CONFIG = (repo, extra = {}) => ({
  origin: ORIGIN,
  repo,
  ui_locale: 'ru',
  gsc: { property: PROPERTY },
  indexnow: { key: KEY },
  ...extra,
});

async function setup(t, { pages, config, inventory, site, git, gh, inspections = {}, adc = true, configFn, host = SITE } = {}) {
  const home = await tempDir(t, 'seo-publish-home-');
  const repo = await tempDir(t, 'seo-publish-repo-');
  const ws = path.join(home, 'seo-machine', host);
  await mkdir(ws, { recursive: true });
  const cfg = configFn ? configFn(repo) : (config ?? RU_CONFIG(repo));
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
  if (pages !== undefined) await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  if (inventory !== undefined) await writeFile(path.join(ws, 'inventory.json'), JSON.stringify(inventory, null, 2));

  const h = {
    home, repo, ws, host, config: cfg,
    site: site ?? {},
    git: git ?? {},
    gh,
    indexNowStatus: 202,
    fault: null, // (url, init) => Error | null: an error the injected fetch throws instead of sending
    inspections,
    clock: 0,
    served: {},
    sleeps: [],
    siteLog: [],
    events: [],
    fetchCalls: [],
    fetchInits: [],
  };
  h.execFake = fakeExec(h, { adc });
  h.transport = fixtureTransport(h);
  h.sleep = async (ms) => {
    h.sleeps.push(ms);
    h.clock += ms;
  };
  h.fetch = async (input, init) => {
    h.fetchCalls.push(String(input));
    h.fetchInits.push({ url: String(input), method: init?.method ?? 'GET', signal: init?.signal });
    const fault = h.fault?.(String(input), init);
    if (fault) throw fault;
    return realFetch(input, init);
  };
  h.srv = await startMockServer(apiHandler(h));
  t.after(() => h.srv.close());
  return h;
}

function opts(h, extra = {}) {
  return {
    site: h.host,
    home: h.home,
    env: {},
    now: NOW,
    exec: h.execFake.exec,
    fetch: h.fetch,
    apiBase: h.srv.base,
    tokenUrl: `${h.srv.base}/token`,
    seams: { transport: h.transport, resolve: fixtureResolve },
    sleep: h.sleep,
    indexNowEndpoint: `${h.srv.base}/indexnow`,
    // The clock a push reads: the pass's own time in these tests.
    clock: () => extra.now ?? NOW,
    ...extra,
  };
}

const publish = (h, extra) => runPublish(opts(h, extra));

const readJsonFile = async (file) => JSON.parse(await readFile(file, 'utf8'));
const pagesOf = async (h) => (await readJsonFile(path.join(h.ws, 'pages.json'))).pages;
function rowFor(pages, url) {
  const rows = pages.filter((p) => p.url === url);
  assert.equal(rows.length, 1, `expected exactly one pages.json row for ${url}`);
  return rows[0];
}
const readCache = (h) => readJsonFile(path.join(h.ws, '.cache', 'receipts.json'));
const engineKeys = (cache) => Object.keys(cache).filter((k) => /^(gsc|indexnow)\|/.test(k)).sort();
const exists = async (file) => access(file).then(() => true, () => false);
const logEntries = (text) => text.split('\n').filter((l) => l.startsWith('- '));
const gitCalls = (h) => h.execFake.calls.filter(([cmd]) => cmd === 'git').map(([, args]) => args);
const pageFetches = (h, url) => h.siteLog.filter((e) => e.url === new URL(url).href);
const apiCalls = (h, method, prefix) => h.srv.requests.filter((r) => r.method === method && r.url.startsWith(prefix));
const inspectCalls = (h) => apiCalls(h, 'POST', '/v1/urlInspection/index:inspect');
const indexNowPosts = (h) => apiCalls(h, 'POST', '/indexnow');
const sitemapPuts = (h) => apiCalls(h, 'PUT', '/webmasters/v3/sites/');
const sitemapPutPath = (sitemap) =>
  `/webmasters/v3/sites/${encodeURIComponent(PROPERTY)}/sitemaps/${encodeURIComponent(sitemap)}`;

function lineStartingWith(md, prefix) {
  const found = md.split('\n').filter((l) => l.startsWith(prefix));
  assert.equal(found.length, 1, `expected exactly one line starting with ${JSON.stringify(prefix)}`);
  return found[0];
}

// The one table row naming `url` (fixture URLs are never substrings of each other).
function tableLine(md, url) {
  const found = md.split('\n').filter((l) => l.startsWith('|') && l.includes(url));
  assert.equal(found.length, 1, `expected exactly one table row for ${url}`);
  return found[0];
}

// The State cell of the table row whose first cell is exactly `url`.
function stateCell(md, url) {
  const found = md.split('\n').filter((l) => l.startsWith(`| ${url} | `));
  assert.equal(found.length, 1, `expected exactly one table row for ${url}`);
  return found[0].split(' | ')[1];
}

// Title line, then the three head lines in order.
function assertHead(md, labels) {
  const lines = md.split('\n');
  assert.match(lines[0], /^# cards\.example\.com · \S.* · (13 октября|October 13)$/);
  const at = [labels.happened, labels.propose, labels.need].map((prefix) => {
    lineStartingWith(md, prefix);
    return lines.findIndex((l) => l.startsWith(prefix));
  });
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], `head lines out of order: ${at.join(', ')}`);
}

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [PUBLISH_SCRIPT, ...args], { env, cwd: REPO_ROOT, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr });
    });
  });
}

// ─── Merge: git only ───

test('a pull request whose file has a commit on the default branch becomes merged; git runs exactly fetch, log, show', async (t) => {
  const h = await setup(t, {
    configFn: (repo) => RU_CONFIG(repo, { default_branch: 'trunk' }),
    pages: [prRow(SER)],
    site: siteScript([SER]),
    git: gitScript([SER]),
  });
  const commit = commitOf(SER.slug);

  await publish(h);

  assert.deepEqual(gitCalls(h), [
    ['-C', h.repo, 'fetch', 'origin', '+refs/heads/trunk:refs/remotes/origin/trunk'],
    ['-C', h.repo, 'log', 'origin/trunk', '-1', '--format=%H%x09%cI', '--', SER.file],
    ['-C', h.repo, 'show', `${commit}:${SER.file}`],
  ]);
  // Only git (read-only) and gcloud (the ADC token) are ever spawned; never gh.
  assert.deepEqual([...new Set(h.execFake.calls.map(([cmd]) => cmd))].sort(), ['gcloud', 'git']);
  const row = rowFor(await pagesOf(h), SER.url);
  assert.deepEqual(row.merged, { commit, at: MERGED_AT });
});

// The scaffold recipes write surface.md as `status: scaffold <name>` until the scaffold PR
// merges, and nothing flipped it: a later detect then replaced the hand-written surface.md,
// since it keeps only `status: confirmed`. publish sees the merge, so it confirms the surface.
test('the first merged page of a scaffold confirms surface.md: status scaffold <name> becomes confirmed, the rest unchanged', async (t) => {
  const body = '\n# content/blog\n\n## Folder\ncontent/blog\n\n## Build and verify\ncorepack yarn build\n';
  const waiting = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([]) });
  await writeFile(path.join(waiting.ws, 'surface.md'), `---\nstatus: scaffold nextjs-app\n---\n${body}`);
  await publish(waiting);
  assert.equal(await readFile(path.join(waiting.ws, 'surface.md'), 'utf8'), `---\nstatus: scaffold nextjs-app\n---\n${body}`,
    'a PR that has not merged leaves the scaffold status');

  const h = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]) });
  await writeFile(path.join(h.ws, 'surface.md'), `---\nstatus: scaffold static-html\n---\n${body}`);
  await publish(h);
  assert.equal(rowFor(await pagesOf(h), SER.url).state === 'pr', false, 'the row merged');
  assert.equal(await readFile(path.join(h.ws, 'surface.md'), 'utf8'), `---\nstatus: confirmed\n---\n${body}`);

  // A surface.md in any other state is the user's: publish leaves it as it is.
  for (const status of ['inferred', 'none', 'confirmed']) {
    const other = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]) });
    await writeFile(path.join(other.ws, 'surface.md'), `---\nstatus: ${status}\n---\n${body}`);
    await publish(other);
    assert.equal(await readFile(path.join(other.ws, 'surface.md'), 'utf8'), `---\nstatus: ${status}\n---\n${body}`, status);
  }
});

// Review round 1: the confirmation wrote surface.md in place. It now writes a temp file and
// renames it over, like every workspace write, and leaves a symlinked surface.md alone.
test('confirming surface.md replaces the file by rename and never writes through a symlink', async (t) => {
  const body = '\n# content/blog\n';
  const h = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]) });
  const surface = path.join(h.ws, 'surface.md');
  await writeFile(surface, `---\nstatus: scaffold nextjs-app\n---\n${body}`);
  const other = path.join(h.ws, '..', 'surface-hardlink.md');
  await link(surface, other);
  await publish(h);
  assert.equal(await readFile(surface, 'utf8'), `---\nstatus: confirmed\n---\n${body}`);
  assert.equal(await readFile(other, 'utf8'), `---\nstatus: scaffold nextjs-app\n---\n${body}`,
    'a write in place would change every hard link to the old file; a rename leaves them');
  assert.deepEqual((await readdir(h.ws)).filter((f) => f.includes('surface') && f !== 'surface.md'), [], 'no temp file left');

  const linked = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]) });
  const target = path.join(linked.ws, '..', 'elsewhere.md');
  await writeFile(target, `---\nstatus: scaffold nextjs-app\n---\n${body}`);
  await symlink(target, path.join(linked.ws, 'surface.md'));
  await publish(linked);
  assert.equal(await readFile(target, 'utf8'), `---\nstatus: scaffold nextjs-app\n---\n${body}`, 'the symlink target changed');
  assert.equal((await lstat(path.join(linked.ws, 'surface.md'))).isSymbolicLink(), true);
});

test('several pull requests share one git fetch on main; a row with no commit on the branch stays pr; non-machine rows are untouched', async (t) => {
  const waiting = article('imperfect-tense');
  const h = await setup(t, {
    pages: [prRow(SER, 7), prRow(waiting, 8), DECOY_ROW, EXISTING_ROW],
    site: siteScript([SER]),
    git: gitScript([SER]), // no log entry for `waiting`: git log prints nothing
  });
  const before = await pagesOf(h);

  await publish(h);

  const calls = gitCalls(h);
  assert.deepEqual(calls[0], ['-C', h.repo, 'fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  assert.equal(calls.filter((a) => a[2] === 'fetch').length, 1);
  const logs = calls.filter((a) => a[2] === 'log');
  assert.deepEqual(
    logs.map((a) => a[a.length - 1]).sort(),
    [SER.file, waiting.file].sort(),
  );
  for (const args of logs) assert.deepEqual(args.slice(0, -1), ['-C', h.repo, 'log', 'origin/main', '-1', '--format=%H%x09%cI', '--']);
  assert.deepEqual([...new Set(calls.map((a) => a[2]))].sort(), ['fetch', 'log', 'show']);

  const after = await pagesOf(h);
  assert.equal(rowFor(after, SER.url).state, 'live');
  for (const url of [waiting.url, DECOY_ROW.url, EXISTING_ROW.url]) {
    assert.equal(JSON.stringify(rowFor(after, url)), JSON.stringify(rowFor(before, url)), `${url} must stay byte-identical`);
  }
});

test('with --url only that one row is checked', async (t) => {
  const h = await setup(t, {
    pages: [prRow(SER, 7), prRow(POR, 8)],
    site: siteScript([SER, POR]),
    git: gitScript([SER, POR]),
  });
  const before = await pagesOf(h);

  await publish(h, { url: POR.url });

  const files = gitCalls(h).filter((a) => a[2] !== 'fetch').map((a) => a[a.length - 1]);
  assert.equal(files.some((f) => f.includes(SER.file)), false);
  assert.equal(files.some((f) => f.includes(POR.file)), true);
  const after = await pagesOf(h);
  assert.equal(rowFor(after, POR.url).state, 'live');
  assert.equal(JSON.stringify(rowFor(after, SER.url)), JSON.stringify(rowFor(before, SER.url)));
  assert.equal(pageFetches(h, SER.url).length, 0);
});

// ─── Live verification ───

test('a merged page is live when its title, single canonical and first sentence are in the HTML, entities decoded and whitespace collapsed', async (t) => {
  const h = await setup(t, {
    pages: [prRow(SER, 7), prRow(POR, 8)],
    site: siteScript([SER, POR]),
    git: gitScript([SER, POR]),
  });

  await publish(h);

  const after = await pagesOf(h);
  for (const page of [SER, POR]) {
    const row = rowFor(after, page.url);
    assert.equal(row.state, 'live', `${page.slug} state`);
    assert.deepEqual(row.live, { at: NOW_ISO, commit: commitOf(page.slug) }, `${page.slug} live`);
    assert.equal(row.live_check, undefined, `${page.slug} has no live_check`);
    // Verified on the first attempt: one fetch, no waiting.
    assert.equal(pageFetches(h, page.url).length, 1, `${page.slug} fetched once`);
    assert.equal(pageFetches(h, page.url)[0].at, 0);
  }
});

test('an app shell answering 200 with the homepage title is not live: three attempts at 0, 30 s and 90 s, then merged with what was missing', async (t) => {
  const page = article('subjunctive-guide');
  const h = await setup(t, {
    pages: [prRow(page)],
    site: siteScript([page], { [page.url]: { status: 200, body: SHELL_HTML } }),
    git: gitScript([page]),
  });

  await publish(h);

  assert.deepEqual(pageFetches(h, page.url).map((e) => e.at), [0, 30000, 90000]);
  assert.equal(h.clock, 90000, 'no waiting after the third attempt');
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.state, 'merged');
  assert.deepEqual(row.merged, { commit: commitOf(page.slug), at: MERGED_AT });
  assert.equal(row.live, undefined);
  assert.deepEqual(row.live_check, { at: NOW_ISO, result: 'unknown', missing: ['title', 'canonical', 'sentence'] });
  // Nothing is submitted for a page that is not verified live.
  assert.equal(indexNowPosts(h).length, 0);
  assert.equal(inspectCalls(h).length, 0);
  assert.equal(sitemapPuts(h).length, 0);
});

test('two canonicals, or a canonical to another URL, fail only the canonical check even when title and sentence match', async (t) => {
  const double = article('two-canonicals');
  const doubled = { ...double, html: article('two-canonicals', { canonicals: [double.url, double.url] }).html };
  const other = article('canonical-elsewhere', { canonicals: [`${ORIGIN}/blog/`] });
  const h = await setup(t, {
    pages: [prRow(doubled, 7), prRow(other, 8)],
    site: siteScript([doubled, other]),
    git: gitScript([doubled, other]),
  });

  await publish(h);

  const after = await pagesOf(h);
  for (const page of [doubled, other]) {
    const row = rowFor(after, page.url);
    assert.equal(row.state, 'merged', `${page.slug} state`);
    assert.deepEqual(row.live_check, { at: NOW_ISO, result: 'unknown', missing: ['canonical'] }, `${page.slug} live_check`);
    assert.equal(pageFetches(h, page.url).length, 3, `${page.slug} attempts`);
  }
});

// The audit's URL comparison: host case and a default port make no difference;
// a trailing slash on the page's path still does.
test('the live canonical compares as a URL, as the audit does: host case and :443 match, a trailing slash does not', async (t) => {
  const cased = article('cased-canonical', { canonicals: [`https://CARDS.Example.com:443/blog/cased-canonical`] });
  const slash = article('slash-canonical', { canonicals: [`${ORIGIN}/blog/slash-canonical/`] });
  const h = await setup(t, {
    pages: [prRow(cased, 7), prRow(slash, 8)],
    site: siteScript([cased, slash]),
    git: gitScript([cased, slash]),
  });

  await publish(h);

  const after = await pagesOf(h);
  assert.equal(rowFor(after, cased.url).state, 'live');
  const row = rowFor(after, slash.url);
  assert.equal(row.state, 'merged');
  assert.deepEqual(row.live_check, { at: NOW_ISO, result: 'unknown', missing: ['canonical'] });
});

test('a fetch the bounded fetcher refuses is a failed attempt with only status missing', async (t) => {
  const page = article('refused-page');
  const h = await setup(t, {
    pages: [prRow(page)],
    site: siteScript([page], { [page.url]: { throws: true } }),
    git: gitScript([page]),
  });

  await publish(h);

  assert.deepEqual(pageFetches(h, page.url).map((e) => e.at), [0, 30000, 90000]);
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.state, 'merged');
  assert.deepEqual(row.live_check, { at: NOW_ISO, result: 'unknown', missing: ['status'] });
});

test('a page file missing at the merge commit stays merged with file missing and is never fetched', async (t) => {
  const page = article('renamed-later');
  const git = gitScript([page]);
  git.show = {}; // git show <commit>:<file> fails: the path does not exist there
  const h = await setup(t, { pages: [prRow(page)], site: siteScript([page]), git });

  await publish(h);

  assert.deepEqual(gitCalls(h).filter((a) => a[2] === 'show'), [['-C', h.repo, 'show', `${commitOf(page.slug)}:${page.file}`]]);
  assert.equal(pageFetches(h, page.url).length, 0);
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.state, 'merged');
  assert.deepEqual(row.merged, { commit: commitOf(page.slug), at: MERGED_AT });
  assert.deepEqual(row.live_check, { at: NOW_ISO, result: 'unknown', missing: ['file'] });
});

test('a live page whose merged file can no longer be read is never reported as submitted and asks for the repo to be checked', async (t) => {
  const h = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]) });
  await publish(h);
  assert.equal(rowFor(await pagesOf(h), SER.url).state, 'live');

  h.git.show = {}; // the merge commit no longer has the file
  const result = await publish(h);
  const report = await readFile(result.reportPath, 'utf8');

  assert.equal(stateCell(report, SER.url), 'на сайте, отправка не проверена — смерженный файл не читается');
  assert.ok(
    lineStartingWith(report, '**Что нужно от тебя:**').includes(`${SER.url}: не читается ${SER.file} в ${commitOf(SER.slug)}`),
    'the need line names the url, file and commit',
  );
  assert.equal(rowFor(await pagesOf(h), SER.url).state, 'live');
});

// ─── Submission: Search Console ───

test('for a live page the robots.txt sitemap is hashed and submitted, then the URL is inspected once; receipts land on the row', async (t) => {
  const site = siteScript([SER]);
  const h = await setup(t, { pages: [prRow(SER)], site, git: gitScript([SER]) });

  await publish(h);

  const puts = sitemapPuts(h);
  assert.deepEqual(puts.map((r) => r.url), [sitemapPutPath(SITEMAP_URL)]);
  assert.equal(puts[0].headers.authorization, `Bearer ${TOKEN}`);
  const inspections = inspectCalls(h);
  assert.equal(inspections.length, 1);
  assert.deepEqual(inspections[0].json, { inspectionUrl: SER.url, siteUrl: PROPERTY });
  assert.ok(h.srv.requests.indexOf(puts[0]) < h.srv.requests.indexOf(inspections[0]), 'the sitemap is submitted before the inspection');

  const row = rowFor(await pagesOf(h), SER.url);
  assert.equal(row.state, 'live');
  assert.deepEqual(row.receipts.gsc_sitemap, { at: NOW_ISO, sitemap: SITEMAP_URL, hash: sha256(site[SITEMAP_URL].body) });
  assert.deepEqual(row.receipts.inspection, {
    at: NOW_ISO,
    verdict: NOT_INDEXED.verdict,
    coverageState: NOT_INDEXED.coverageState,
    indexingState: NOT_INDEXED.indexingState,
    lastCrawlTime: NOT_INDEXED.lastCrawlTime,
  });

  // The Google Indexing API is never called: every HTTP call goes to the mock
  // Search Console / IndexNow server, and none of them is a urlNotifications call.
  assert.ok(h.fetchCalls.length > 0);
  for (const url of h.fetchCalls) {
    assert.ok(url.startsWith(h.srv.base), `unexpected HTTP target ${url}`);
    assert.equal(/indexing\.googleapis\.com|urlNotifications/.test(url), false);
  }
});

test('at most three on-origin sitemaps named in robots.txt are fetched and submitted', async (t) => {
  const sitemaps = [1, 2, 3, 4].map((i) => `${ORIGIN}/sitemap-${i}.xml`);
  const offOrigin = 'https://cdn.cards-assets.example/sitemap.xml';
  const site = siteScript([SER], {
    [`${ORIGIN}/robots.txt`]: { status: 200, content_type: 'text/plain', body: robotsTxt([offOrigin, ...sitemaps]) },
    ...Object.fromEntries(sitemaps.map((s, i) => [s, { status: 200, content_type: 'application/xml', body: urlset([`${ORIGIN}/p/${i}`, SER.url]) }])),
  });
  const h = await setup(t, { pages: [prRow(SER)], site, git: gitScript([SER]) });

  await publish(h);

  const fetched = h.siteLog.map((e) => e.url);
  assert.deepEqual(sitemaps.filter((s) => fetched.includes(s)), sitemaps.slice(0, 3));
  assert.deepEqual(sitemapPuts(h).map((r) => r.url).sort(), sitemaps.slice(0, 3).map(sitemapPutPath).sort());
});

test('without a Search Console connection the row records not_connected, nothing is sent to Search Console, and the run is not an error', async (t) => {
  const h = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]), adc: false });

  const result = await publish(h);

  assert.equal(result.status, 'ok');
  const row = rowFor(await pagesOf(h), SER.url);
  assert.equal(row.state, 'live');
  assert.equal(row.receipts.gsc, 'not_connected');
  assert.equal(row.receipts.gsc_sitemap, undefined);
  assert.equal(row.receipts.inspection, undefined);
  assert.equal(h.srv.requests.filter((r) => r.url.startsWith('/webmasters/') || r.url.startsWith('/v1/')).length, 0);
  // IndexNow still runs, and no gsc key is cached, so a later connected run submits.
  assert.equal(indexNowPosts(h).length, 1);
  assert.deepEqual(engineKeys(await readCache(h)), [`indexnow|${SER.url}|${sha256(SER.md)}`]);
});

// ─── Submission: IndexNow ───

test('IndexNow: the key file is checked first, then one POST carries every newly live URL; the receipt holds the status', async (t) => {
  const h = await setup(t, {
    pages: [prRow(SER, 7), prRow(POR, 8)],
    site: siteScript([SER, POR]),
    git: gitScript([SER, POR]),
  });

  await publish(h);

  const posts = indexNowPosts(h);
  assert.equal(posts.length, 1);
  const { urlList, ...rest } = posts[0].json;
  assert.deepEqual(rest, { host: SITE, key: KEY, keyLocation: KEY_URL });
  assert.deepEqual([...urlList].sort(), [POR.url, SER.url].sort());

  const keyAt = h.events.findIndex((e) => e.kind === 'site' && e.url === KEY_URL);
  const postAt = h.events.findIndex((e) => e.kind === 'api' && e.method === 'POST' && e.url === '/indexnow');
  assert.ok(keyAt !== -1 && keyAt < postAt, 'the key file is fetched before the POST');

  const after = await pagesOf(h);
  for (const page of [SER, POR]) {
    assert.deepEqual(rowFor(after, page.url).receipts.indexnow, { at: NOW_ISO, status: 202 }, page.slug);
  }
  assert.deepEqual(engineKeys(await readCache(h)), [
    `gsc|${POR.url}|${sha256(POR.md)}`,
    `gsc|${SER.url}|${sha256(SER.md)}`,
    `indexnow|${POR.url}|${sha256(POR.md)}`,
    `indexnow|${SER.url}|${sha256(SER.md)}`,
  ].sort());
});

test('IndexNow: a missing or mismatched key file records key_file and posts nothing; a matching one posts', async (t) => {
  const cases = [
    { name: 'missing', keyFile: { status: 404, content_type: 'text/plain', body: 'Not found' }, posts: 0 },
    { name: 'mismatched', keyFile: { status: 200, content_type: 'text/plain', body: 'another-key\n' }, posts: 0 },
    { name: 'matching', keyFile: { status: 200, content_type: 'text/plain', body: `  ${KEY}  \n` }, posts: 1 },
  ];
  for (const c of cases) {
    const h = await setup(t, { pages: [prRow(SER)], site: siteScript([SER], { [KEY_URL]: c.keyFile }), git: gitScript([SER]) });

    await publish(h);

    assert.equal(pageFetches(h, KEY_URL).length >= 1, true, `${c.name}: key file requested`);
    assert.equal(indexNowPosts(h).length, c.posts, `${c.name}: POSTs`);
    const receipt = rowFor(await pagesOf(h), SER.url).receipts.indexnow;
    if (c.posts === 0) {
      assert.deepEqual(receipt, { error: 'key_file' }, c.name);
      assert.equal(engineKeys(await readCache(h).catch(() => ({}))).some((k) => k.startsWith('indexnow|')), false, c.name);
    } else {
      assert.deepEqual(receipt, { at: NOW_ISO, status: 202 }, c.name);
    }
  }
});

test('IndexNow is skipped when the product already pings, from config or from the detected stack', async (t) => {
  const cases = [
    { name: 'config', configFn: (repo) => RU_CONFIG(repo, { indexnow: { key: KEY, product_pings: true } }), skipped: true },
    { name: 'stack', inventory: { origin: ORIGIN, stack: { framework: 'astro', indexnow: true } }, skipped: true },
    { name: 'control', inventory: { origin: ORIGIN, stack: { framework: 'astro', indexnow: false } }, skipped: false },
  ];
  for (const c of cases) {
    const h = await setup(t, {
      pages: [prRow(SER)],
      site: siteScript([SER]),
      git: gitScript([SER]),
      inventory: c.inventory,
      configFn: c.configFn,
    });

    await publish(h);

    const receipt = rowFor(await pagesOf(h), SER.url).receipts.indexnow;
    if (c.skipped) {
      assert.deepEqual(receipt, { skipped: 'product_pings' }, c.name);
      assert.equal(indexNowPosts(h).length, 0, `${c.name}: no POST`);
      assert.equal(pageFetches(h, KEY_URL).length, 0, `${c.name}: no key file fetch`);
    } else {
      assert.deepEqual(receipt, { at: NOW_ISO, status: 202 }, c.name);
      assert.equal(indexNowPosts(h).length, 1, `${c.name}: one POST`);
    }
  }
});

// ─── Idempotency ───

test('a repeat run submits nothing again but still inspects; an update PR waits for its own commit, then the changed page is submitted again', async (t) => {
  const site = siteScript([SER]);
  const h = await setup(t, { pages: [prRow(SER)], site, git: gitScript([SER]) });
  const hash1 = sha256(SER.md);

  // Run 1: merged → live → submitted.
  await publish(h);
  assert.equal(sitemapPuts(h).length, 1);
  assert.equal(indexNowPosts(h).length, 1);
  assert.equal(inspectCalls(h).length, 1);
  assert.deepEqual(engineKeys(await readCache(h)), [`gsc|${SER.url}|${hash1}`, `indexnow|${SER.url}|${hash1}`]);

  // Run 2: the same live row again. Nothing is re-sent; the URL is inspected
  // again, and this time Search Console says it is indexed.
  h.inspections[SER.url] = { verdict: 'PASS', coverageState: 'Submitted and indexed', indexingState: 'INDEXING_ALLOWED', lastCrawlTime: '2026-10-13T08:00:00Z' };
  await publish(h);
  assert.equal(rowFor(await pagesOf(h), SER.url).state, 'indexed');
  assert.equal(sitemapPuts(h).length, 1, 'run 2: no new sitemap submission');
  assert.equal(indexNowPosts(h).length, 1, 'run 2: no new IndexNow POST');
  assert.equal(inspectCalls(h).length, 2, 'run 2: the URL is inspected again');

  // Run 3: an update PR reopens the indexed row, as pr.mjs writes it: a new head
  // H2 and `update: true`. The default branch still has the old file from
  // commit #1, which touches the file, but H2 is neither its ancestor nor
  // blob-equal, and gh is not installed. So the row waits in `pr`.
  const changed = { ...SER, md: `${SER.md}\n## When to use estar\n\nUse *estar* for states and location.\n` };
  const head2 = commitOf(`${SER.slug}/head`, 2);
  h.inspections[SER.url] = NOT_INDEXED;
  const reopen = async (n) => {
    const pages = await pagesOf(h);
    const row = rowFor(pages, SER.url);
    Object.assign(row, { state: 'pr', pr: `https://github.com/example/cards/pull/${n}`, head: head2, update: true });
    await writeFile(path.join(h.ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  };
  await reopen(9);
  h.git = {
    ...gitScript([SER]),
    blobs: { [`origin/main:${SER.file}`]: sha256(`blob ${SER.md}`).slice(0, 40), [`${head2}:${SER.file}`]: sha256(`blob ${changed.md}`).slice(0, 40) },
  };
  const fetchesBefore3 = pageFetches(h, SER.url).length;
  const result3 = await publish(h);
  const row3 = rowFor(await pagesOf(h), SER.url);
  assert.equal(row3.state, 'pr', 'run 3: the update PR is not merged by the older commit');
  assert.equal(pageFetches(h, SER.url).length, fetchesBefore3, 'run 3: the live URL is not requested');
  assert.equal(sitemapPuts(h).length, 1, 'run 3: no sitemap submission');
  assert.equal(indexNowPosts(h).length, 1, 'run 3: no IndexNow POST');
  assert.equal(inspectCalls(h).length, 2, 'run 3: no inspection of a row waiting for its PR');
  assert.equal(result3.status, 'ok');
  // The row stayed `pr` and nothing else happened: a log line, no report file.
  assert.equal(result3.reportPath, null);
  assert.deepEqual(result3.counts, { checked: 1, merged: 0, live: 0, submitted: 0, indexed: 0, waiting: 1 });

  // Run 4: H2 is squash-merged — the default branch now has H2's blob at a new
  // commit #2. The row is merged by blob equality, goes live and, since its
  // hash is new, is submitted again.
  h.git = {
    ...gitScript([changed], { n: 2 }),
    blobs: { [`origin/main:${SER.file}`]: sha256(`blob ${changed.md}`).slice(0, 40), [`${head2}:${SER.file}`]: sha256(`blob ${changed.md}`).slice(0, 40) },
  };
  h.site = { ...site, [SITEMAP_URL]: { status: 200, content_type: 'application/xml', body: urlset([`${ORIGIN}/`, SER.url], '2026-10-13') } };
  await publish(h);
  const hash2 = sha256(changed.md);
  assert.equal(rowFor(await pagesOf(h), SER.url).state, 'live');
  assert.equal(sitemapPuts(h).length, 2, 'run 4: the changed sitemap is submitted');
  const posts = indexNowPosts(h);
  assert.equal(posts.length, 2, 'run 4: IndexNow POSTs again');
  assert.deepEqual(posts[1].json.urlList, [SER.url]);
  assert.equal(inspectCalls(h).length, 3);
  assert.deepEqual(engineKeys(await readCache(h)), [
    `gsc|${SER.url}|${hash1}`,
    `gsc|${SER.url}|${hash2}`,
    `indexnow|${SER.url}|${hash1}`,
    `indexnow|${SER.url}|${hash2}`,
  ].sort());
  const row4 = rowFor(await pagesOf(h), SER.url);
  assert.deepEqual(row4.merged, { commit: commitOf(SER.slug, 2), at: MERGED_AT });
  assert.deepEqual(row4.live, { at: NOW_ISO, commit: commitOf(SER.slug, 2) });
});

// ─── State in plain words ───

test('a page is indexed only on a PASS verdict whose coverage says indexed and not "not indexed"; the rest read "submitted, not indexed yet"', async (t) => {
  const crawl = '2026-10-12T22:10:05Z';
  const cases = [
    { slug: 'indexed-submitted', verdict: 'PASS', coverageState: 'Submitted and indexed', indexed: true },
    { slug: 'indexed-not-in-sitemap', verdict: 'PASS', coverageState: 'Indexed, not submitted in sitemap', indexed: true },
    { slug: 'crawled-not-indexed', verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed', indexed: false },
    { slug: 'unknown-to-google', verdict: 'PASS', coverageState: 'URL is unknown to Google', indexed: false },
    { slug: 'pass-discovered-not-indexed', verdict: 'PASS', coverageState: 'Discovered - currently not indexed', indexed: false },
    { slug: 'neutral-says-indexed', verdict: 'NEUTRAL', coverageState: 'Submitted and indexed', indexed: false },
  ].map((c) => ({ ...c, page: article(c.slug) }));
  const pages = cases.map((c) => c.page);
  const inspections = Object.fromEntries(cases.map((c) => [c.page.url, {
    verdict: c.verdict, coverageState: c.coverageState, indexingState: 'INDEXING_ALLOWED', lastCrawlTime: crawl,
  }]));
  const h = await setup(t, {
    configFn: (repo) => ({ ...RU_CONFIG(repo), ui_locale: 'en' }),
    pages: pages.map((p, i) => prRow(p, 20 + i)),
    site: siteScript(pages),
    git: gitScript(pages),
    inspections,
  });

  const result = await publish(h);

  const after = await pagesOf(h);
  const report = await readFile(result.reportPath, 'utf8');
  for (const c of cases) {
    const row = rowFor(after, c.page.url);
    assert.equal(row.receipts.inspection.verdict, c.verdict, c.slug);
    if (c.indexed) {
      assert.equal(row.state, 'indexed', c.slug);
      assert.deepEqual(row.indexed, { at: NOW_ISO }, c.slug);
      assert.equal(tableLine(report, c.page.url).includes(EN.submitted), false, c.slug);
    } else {
      assert.equal(row.state, 'live', c.slug);
      assert.equal(row.indexed, undefined, c.slug);
      assert.equal(tableLine(report, c.page.url).includes(EN.submitted), true, c.slug);
    }
  }
  const log = await readFile(path.join(h.ws, 'log.md'), 'utf8');
  assert.deepEqual(logEntries(log), [`${LOG_PREFIX}checked 6 · merged 6 · live 6 · submitted now 6 · indexed 2 · waiting for an OK or checks 0`]);
});

// ─── Report and log ───

test('the Russian report has the three-line head and a table with the plain state; one log line counts the run', async (t) => {
  const waiting = article('imperfect-tense');
  const h = await setup(t, {
    pages: [prRow(SER, 7), prRow(waiting, 8), DECOY_ROW, EXISTING_ROW],
    site: siteScript([SER]),
    git: gitScript([SER]),
  });

  const result = await publish(h);

  assert.equal(result.status, 'ok');
  assert.equal(result.reportPath, path.join(h.ws, 'reports', REPORT_NAME));
  const report = await readFile(result.reportPath, 'utf8');
  assertHead(report, RU);
  assert.equal(tableLine(report, SER.url).includes(RU.submitted), true);
  assert.equal(tableLine(report, waiting.url).includes(RU.submitted), false);
  assert.equal(report.includes(EXISTING_ROW.url), false, 'non-machine rows are not in the publish table');
  // The head says what moved in a sentence; the counters sit on one small line under the table.
  assert.equal(lineStartingWith(report, RU.happened), `${RU.happened}1 страница смержена, 1 страница вышла на сайт, 1 страница отправлена в поиск; 1 страница ждёт твоего «ок».`);
  assert.equal(tableLine(report, waiting.url).includes('ждёт твоего «ок»'), true);
  assert.equal(lineStartingWith(report, RU.propose), `${RU.propose}пока ничего`);
  const counters = '<sub>проверено 2 · смержено 1 · на сайте 1 · отправлено сейчас 1 · в индексе 0 · ждут «ок» или проверок 1</sub>';
  const rows = report.split('\n');
  assert.ok(rows.indexOf(counters) > rows.findIndex((l) => l.includes(waiting.url)), 'the counters line comes after the table');

  const log = await readFile(path.join(h.ws, 'log.md'), 'utf8');
  assert.deepEqual(logEntries(log), [
    `${LOG_PREFIX}проверено 2 · смержено 1 · на сайте 1 · отправлено сейчас 1 · в индексе 0 · ждут «ок» или проверок 1`,
  ]);
});

test('a merged page that is not on the site says what is missing in plain words, the answer\'s number included, never a raw code', async (t) => {
  const gone = article('gone-page');
  const shell = article('shell-page');
  const refused = article('refused-page');
  const cases = [
    ['ru', { [gone.url]: 'ответ 404', [shell.url]: 'заголовок, canonical-ссылка, первое предложение', [refused.url]: 'нет ответа' }, 'смержено, на сайте ещё нет — ', ' — нет: '],
    ['en', { [gone.url]: 'answered 404', [shell.url]: 'title, canonical link, first sentence', [refused.url]: 'no answer' }, 'merged, not on the site yet — ', ' — missing: '],
  ];
  for (const [locale, words, statePrefix, proposeJoin] of cases) {
    const h = await setup(t, {
      pages: [prRow(gone, 7), prRow(shell, 8), prRow(refused, 9)],
      site: siteScript([gone, shell, refused], {
        [gone.url]: { status: 404, body: '<html><body>Not found</body></html>' },
        [shell.url]: { status: 200, body: SHELL_HTML },
        [refused.url]: { throws: true },
      }),
      git: gitScript([gone, shell, refused]),
      configFn: (repo) => ({ ...RU_CONFIG(repo), ui_locale: locale }),
    });

    const result = await publish(h);

    const report = await readFile(result.reportPath, 'utf8');
    for (const [url, text] of Object.entries(words)) {
      assert.equal(stateCell(report, url), `${statePrefix}${text}`, `${locale} ${url}`);
      assert.ok(report.includes(`${url}${proposeJoin}${text}`), `${locale}: the propose line names ${text} for ${url}`);
    }
    assert.equal(/[—:,] (status|canonical|sentence|file)(?=[,;|]| \||$)/m.test(report), false, `${locale}: a raw reason code is in the report`);
    // pages.json keeps the codes: they are data, the words are for people.
    assert.deepEqual(rowFor(await pagesOf(h), gone.url).live_check.missing, ['status']);
  }
});

test('the log counts merged and live pages by their state, so two runs over the same merged page both say «смержено 1»; submitted counts this run\'s sends', async (t) => {
  const page = article('slow-deploy');
  const h = await setup(t, {
    pages: [prRow(page, 7)],
    site: siteScript([page], { [page.url]: { status: 404, body: '<html><body>Not found</body></html>' } }),
    git: gitScript([page]),
  });

  // A merged page waits for its deploy, not for an OK or checks: the last counter leaves it out.
  for (const run of [1, 2]) {
    await publish(h);
    assert.equal(await lastLogLine(h), `${LOG_PREFIX}проверено 1 · смержено 1 · на сайте 0 · отправлено сейчас 0 · в индексе 0 · ждут «ок» или проверок 0`, `run ${run}`);
  }

  h.site = siteScript([page]);
  await publish(h);
  assert.equal(await lastLogLine(h), `${LOG_PREFIX}проверено 1 · смержено 1 · на сайте 1 · отправлено сейчас 1 · в индексе 0 · ждут «ок» или проверок 0`, 'run 3: the deploy landed');

  await publish(h);
  assert.equal(await lastLogLine(h), `${LOG_PREFIX}проверено 1 · смержено 1 · на сайте 1 · отправлено сейчас 0 · в индексе 0 · ждут «ок» или проверок 0`, 'run 4: still live, nothing new sent');
});

test('nothing due: no report, git and the network are never touched, and the log line is still written', async (t) => {
  const done = { ...prRow(SER), state: 'indexed', merged: { commit: commitOf(SER.slug), at: MERGED_AT }, indexed: { at: '2026-10-01T09:00:00.000Z' } };
  const h = await setup(t, { pages: [done, DECOY_ROW, EXISTING_ROW], site: siteScript([SER]), git: gitScript([SER]) });
  const before = await pagesOf(h);

  const result = await publish(h);

  assert.equal(result.status, 'ok');
  assert.equal(result.reportPath, null);
  assert.equal(await exists(path.join(h.ws, 'reports')), false);
  assert.deepEqual(gitCalls(h), []);
  assert.deepEqual(h.siteLog, []);
  assert.deepEqual(h.srv.requests, []);
  const after = await pagesOf(h);
  for (const row of before) assert.equal(JSON.stringify(rowFor(after, row.url)), JSON.stringify(row));
  const log = await readFile(path.join(h.ws, 'log.md'), 'utf8');
  assert.deepEqual(logEntries(log), [
    `${LOG_PREFIX}проверено 0 · смержено 0 · на сайте 0 · отправлено сейчас 0 · в индексе 0 · ждут «ок» или проверок 0`,
  ]);
});

// ─── Errors ───

test('a failing git fetch leaves every row as it was, names the first stderr line in the need line, and the run is an error', async (t) => {
  const git = gitScript([SER]);
  git.fetchStderr = "fatal: unable to access 'https://github.com/example/cards.git/': Could not resolve host: github.com\nhint: check your network\n";
  const h = await setup(t, { pages: [prRow(SER), DECOY_ROW], site: siteScript([SER]), git });
  const before = await pagesOf(h);

  const result = await publish(h);

  assert.equal(result.status, 'error');
  const report = await readFile(result.reportPath, 'utf8');
  assert.equal(
    lineStartingWith(report, RU.need),
    `${RU.need}ошибка — git fetch: fatal: unable to access 'https://github.com/example/cards.git/': Could not resolve host: github.com`,
  );
  const after = await pagesOf(h);
  for (const row of before) assert.equal(JSON.stringify(rowFor(after, row.url)), JSON.stringify(row));
  assert.equal(pageFetches(h, SER.url).length, 0);
  assert.equal(indexNowPosts(h).length, 0);
});

test('the live check keeps the last answer\'s code, so a run whose git fetch fails still reports «ответ 404», never «нет ответа»', async (t) => {
  const page = article('slow-route');
  const other = article('other-page');
  const h = await setup(t, {
    pages: [prRow(page, 7)],
    site: siteScript([page], { [page.url]: { status: 404, body: '<html><body>Not found</body></html>' } }),
    git: gitScript([page]),
  });
  await publish(h);
  assert.deepEqual(rowFor(await pagesOf(h), page.url).live_check, { at: NOW_ISO, result: 'unknown', missing: ['status'], answer: 404 });

  // A new PR row makes the next run fetch, and the fetch fails: no live check runs.
  await writeFile(path.join(h.ws, 'pages.json'), JSON.stringify({ pages: [...await pagesOf(h), prRow(other, 8)] }, null, 2));
  h.git.fetchStderr = 'fatal: unable to access the remote\n';
  const result = await publish(h);

  assert.equal(result.status, 'error');
  assert.equal(stateCell(await readFile(result.reportPath, 'utf8'), page.url), 'смержено, на сайте ещё нет — ответ 404');
});

// Example Books, 2026-11-29 23:08: three pages merged, live and submitted earlier, still not
// in the index. The pass re-reads URL Inspection and changes nothing, so it logs its
// line and writes no report (references/publish.md §End).
test('a pass that changes no page writes its log line and no report file; the CLI says so first', async (t) => {
  const pages = ['fb2-reader-iphone', 'open-epub-on-iphone', 'public-domain-books'].map((slug) => article(slug));
  const h = await setup(t, { pages: pages.map((p, i) => prRow(p, 200 + i)), site: siteScript(pages), git: gitScript(pages) });
  const first = await publish(h);
  assert.equal(path.basename(first.reportPath), REPORT_NAME);
  const logBefore = await readFile(path.join(h.ws, 'log.md'), 'utf8');

  const quiet = await publish(h);

  assert.equal(quiet.status, 'ok');
  assert.equal(quiet.reportPath, null);
  assert.deepEqual(await readdir(path.join(h.ws, 'reports')), [REPORT_NAME]);
  assert.equal(inspectCalls(h).length, 6, 'the second pass still reads URL Inspection');
  const added = (await readFile(path.join(h.ws, 'log.md'), 'utf8')).slice(logBefore.length);
  assert.equal(added, `${LOG_PREFIX}проверено 3 · смержено 3 · на сайте 3 · отправлено сейчас 0 · в индексе 0 · ждут «ок» или проверок 0\n`);
  for (const p of pages) assert.equal(rowFor(await pagesOf(h), p.url).receipts.inspection.at, NOW_ISO);

  // A page that changes state in a later pass brings the report back.
  h.inspections[pages[0].url] = { verdict: 'PASS', coverageState: 'Submitted and indexed', indexingState: 'INDEXING_ALLOWED', lastCrawlTime: '2026-10-13T08:00:00Z' };
  const indexed = await publish(h);
  assert.equal(path.basename(indexed.reportPath), '2026-10-13-publish-2.md');
});

test('a pass that changes no page but has something to say still writes its report: a deploy to check, an error', async (t) => {
  const page = article('not-deployed');
  const h = await setup(t, { pages: [prRow(page)], site: siteScript([page], { [page.url]: { status: 404, body: 'Not found' } }), git: gitScript([page]) });
  await publish(h);
  const again = await publish(h);
  assert.equal(rowFor(await pagesOf(h), page.url).state, 'merged');
  assert.equal(path.basename(again.reportPath), '2026-10-13-publish-2.md');
  assert.match(lineStartingWith(await readFile(again.reportPath, 'utf8'), RU.propose), /ответ 404/);
});

test('a second publish the same day writes reports/<date>-publish-2.md and leaves the first report as it was; --basic numbers its reports the same way', async (t) => {
  const page = article('second-run');
  const h = await setup(t, { pages: [prRow(page, 7)], site: siteScript([page], { [page.url]: { status: 404, body: 'Not found' } }), git: gitScript([page]) });
  const first = await publish(h);
  const firstText = await readFile(first.reportPath, 'utf8');
  h.site = siteScript([page]);
  const second = await publish(h);

  assert.equal(path.basename(first.reportPath), REPORT_NAME);
  assert.equal(path.basename(second.reportPath), '2026-10-13-publish-2.md');
  assert.equal(await readFile(first.reportPath, 'utf8'), firstText);
  assert.notEqual(await readFile(second.reportPath, 'utf8'), firstText);

  const third = await publish(h, { basic: true, urls: [page.url] });
  assert.equal(path.basename(third.reportPath), '2026-10-13-publish-3.md');
});

test('no repo in config rejects with PUBLISH_NO_REPO before any git or network call', async (t) => {
  const h = await setup(t, {
    configFn: () => ({ origin: ORIGIN, ui_locale: 'ru', gsc: { property: PROPERTY }, indexnow: { key: KEY } }),
    pages: [prRow(SER)],
    site: siteScript([SER]),
    git: gitScript([SER]),
  });

  await assert.rejects(async () => publish(h), (err) => {
    assert.equal(err.code, 'PUBLISH_NO_REPO');
    return true;
  });
  assert.deepEqual(h.execFake.calls, []);
  assert.deepEqual(h.siteLog, []);
  assert.deepEqual(h.fetchCalls, []);
  assert.deepEqual(h.srv.requests, []);
});

// ─── Fixtures on example.com: recorded PR heads, submit truth, network ───

const EX_SITE = 'example.com';
const EX_ORIGIN = 'https://example.com';
const WWW_ORIGIN = 'https://www.example.com';
const EX_PROPERTY = 'sc-domain:example.com';
const EX_KEY = '0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f';
const EX_PR = (n) => `https://github.com/acme/web/pull/${n}`;
const GH_MERGED_AT = '2026-10-12T19:30:00Z';
const blobOf = (text) => createHash('sha1').update(`blob ${text}`).digest('hex');
const headOf = (slug, n = 1) => commitOf(`${slug}/head`, n);
const EN_WAITING = 'waiting for your OK';
const notSubmitted = (reasons) => `live, not submitted — ${reasons.join(', ')}`;
const notSubmittedRu = (reasons) => `на сайте, не отправлено — ${reasons.join(', ')}`;

// A guide page: `titleMd` is the raw frontmatter value (quotes and all),
// `titleHtml` / `sentenceHtml` are what the live HTML carries.
function exPage(slug, { origin = EX_ORIGIN, titleMd, titleHtml, sentenceMd, sentenceHtml } = {}) {
  const url = `${origin}/guides/${slug}`;
  const plainTitle = `Guide to ${slug.replace(/-/g, ' ')}`;
  const plainSentence = `This guide explains ${slug.replace(/-/g, ' ')} step by step.`;
  return {
    slug,
    url,
    file: `content/guides/${slug}.md`,
    md: `---\ntitle: ${titleMd ?? JSON.stringify(plainTitle)}\n---\n\n${sentenceMd ?? plainSentence} More text follows.\n`,
    html: `<!doctype html><html lang="en"><head><title>${titleHtml ?? plainTitle} | Example</title>` +
      `<link rel="canonical" href="${url}"></head>` +
      `<body><h1>${titleHtml ?? plainTitle}</h1><p>${sentenceHtml ?? plainSentence} More text follows.</p></body></html>`,
  };
}

function exSite(pages, { origin = EX_ORIGIN, sitemapBody, overrides = {} } = {}) {
  const sitemap = `${origin}/sitemap.xml`;
  return {
    [`${origin}/robots.txt`]: { status: 200, content_type: 'text/plain', body: robotsTxt([sitemap]) },
    [sitemap]: { status: 200, content_type: 'application/xml', body: sitemapBody ?? urlset([`${origin}/`, ...pages.map((p) => p.url)]) },
    [`${origin}/${EX_KEY}.txt`]: { status: 200, content_type: 'text/plain', body: `${EX_KEY}\n` },
    ...Object.fromEntries(pages.map((p) => [p.url, { status: 200, body: p.html }])),
    ...overrides,
  };
}

const exRow = (page, n, extra = {}) => ({
  url: page.url, source: 'machine', state: 'pr', file: page.file, pr: EX_PR(n), title: page.slug, ...extra,
});

const EX_CONFIG = (repo, extra = {}) => ({
  origin: EX_ORIGIN, repo, ui_locale: 'en', gsc: { property: EX_PROPERTY }, indexnow: { key: EX_KEY }, ...extra,
});

const exSetup = (t, { cfg = {}, ...rest } = {}) =>
  setup(t, { host: EX_SITE, configFn: (repo) => EX_CONFIG(repo, cfg), ...rest });

// The default branch has `page` at commit #1 (git log names it); the PR head
// `head` carries different content, so it is neither an ancestor nor blob-equal.
const updateGit = (pages, heads) => ({
  ...gitScript(pages),
  blobs: Object.fromEntries(pages.flatMap((p) => [
    [`origin/main:${p.file}`, blobOf(p.md)],
    [`${heads[p.slug]}:${p.file}`, blobOf(`${p.md}\nEdited in the PR.\n`)],
  ])),
});

const ghCalls = (h) => h.execFake.calls.filter(([cmd]) => cmd === 'gh').map(([, args]) => args);
const reportOf = (result) => readFile(result.reportPath, 'utf8');
const lastLogLine = async (h) => logEntries(await readFile(path.join(h.ws, 'log.md'), 'utf8')).at(-1);

// ─── Merge: the recorded PR head ───
//
// Reading: AC-1..AC-3 (merge-base, blob equality, then gh) apply to rows with a
// recorded `head`; a row without one is decided by the file-touch rule (or not
// at all, for `update: true`) and never asks gh. The existing first merge test
// (headless rows spawn only git and gcloud) depends on this reading.

test('a PR whose recorded head is an ancestor of the default branch is merged at the commit git log names, without asking gh', async (t) => {
  const merged = exPage('merge-commit');
  const open = exPage('open-update');
  const heads = { [merged.slug]: headOf(merged.slug), [open.slug]: headOf(open.slug) };
  const h = await exSetup(t, {
    pages: [exRow(merged, 11, { head: heads[merged.slug], update: true }), exRow(open, 12, { head: heads[open.slug], update: true })],
    site: exSite([merged, open]),
    git: { ...updateGit([merged, open], heads), ancestors: [heads[merged.slug]] },
    // gh would name another commit for #11, and fails for #12 (unknown PR).
    gh: { [EX_PR(11)]: { state: 'MERGED', mergeCommit: { oid: commitOf('gh-other') }, mergedAt: GH_MERGED_AT } },
  });

  const result = await publish(h);

  assert.ok(
    gitCalls(h).some((a) => JSON.stringify(a) === JSON.stringify(['-C', h.repo, 'merge-base', '--is-ancestor', heads[merged.slug], 'origin/main'])),
    'merge-base --is-ancestor <head> origin/main is asked',
  );
  assert.equal(ghCalls(h).some((a) => a.includes(EX_PR(11))), false, 'gh is not asked once git proved the merge');
  const after = await pagesOf(h);
  const row = rowFor(after, merged.url);
  assert.equal(row.state, 'live');
  assert.deepEqual(row.merged, { commit: commitOf(merged.slug), at: MERGED_AT });
  assert.deepEqual(row.live, { at: NOW_ISO, commit: commitOf(merged.slug) });
  // Near miss: same file history, head not an ancestor, blobs differ, gh fails.
  assert.equal(rowFor(after, open.url).state, 'pr');
  assert.equal(rowFor(after, open.url).merged, undefined);
  assert.equal(pageFetches(h, open.url).length, 0);
  assert.equal(stateCell(await reportOf(result), open.url), EN_WAITING);
});

test('a squashed or rebased PR is merged when the file blob on the default branch equals the blob at its head', async (t) => {
  const squashed = exPage('squashed-update');
  const open = exPage('still-open-update');
  const heads = { [squashed.slug]: headOf(squashed.slug), [open.slug]: headOf(open.slug) };
  const git = updateGit([squashed, open], heads);
  git.blobs[`${heads[squashed.slug]}:${squashed.file}`] = git.blobs[`origin/main:${squashed.file}`];
  const h = await exSetup(t, {
    pages: [exRow(squashed, 13, { head: heads[squashed.slug], update: true }), exRow(open, 14, { head: heads[open.slug], update: true })],
    site: exSite([squashed, open]),
    git,
  });

  await publish(h);

  const revParsed = gitCalls(h).filter((a) => a[2] === 'rev-parse').map((a) => a[a.length - 1]);
  assert.ok(revParsed.includes(`origin/main:${squashed.file}`), 'the default branch blob is read');
  assert.ok(revParsed.includes(`${heads[squashed.slug]}:${squashed.file}`), 'the head blob is read');
  const after = await pagesOf(h);
  assert.equal(rowFor(after, squashed.url).state, 'live');
  assert.deepEqual(rowFor(after, squashed.url).merged, { commit: commitOf(squashed.slug), at: MERGED_AT });
  assert.equal(rowFor(after, open.url).state, 'pr', 'blobs differ and gh is missing: still waiting');
  assert.equal(pageFetches(h, open.url).length, 0);
});

test('when git cannot tell, gh reporting MERGED marks the row merged at the merge commit and time gh gives; OPEN leaves it waiting', async (t) => {
  const merged = exPage('edited-on-github');
  const open = exPage('open-on-github');
  const heads = { [merged.slug]: headOf(merged.slug), [open.slug]: headOf(open.slug) };
  const squash = commitOf('squash-commit');
  const git = updateGit([merged, open], heads);
  git.show[`${squash}:${merged.file}`] = merged.md;
  const h = await exSetup(t, {
    pages: [exRow(merged, 15, { head: heads[merged.slug], update: true }), exRow(open, 16, { head: heads[open.slug], update: true })],
    site: exSite([merged, open]),
    git,
    gh: {
      [EX_PR(15)]: { state: 'MERGED', mergeCommit: { oid: squash }, mergedAt: GH_MERGED_AT },
      [EX_PR(16)]: { state: 'OPEN', mergeCommit: null, mergedAt: null },
    },
  });

  const result = await publish(h);

  const asked = ghCalls(h).find((a) => a.includes(EX_PR(15)));
  assert.ok(asked, 'gh pr view is asked for the PR');
  assert.deepEqual(asked.slice(0, 2), ['pr', 'view']);
  assert.equal(asked[asked.indexOf('--json') + 1], 'state,mergeCommit,mergedAt');
  const after = await pagesOf(h);
  const row = rowFor(after, merged.url);
  assert.equal(row.state, 'live');
  assert.deepEqual(row.merged, { commit: squash, at: GH_MERGED_AT });
  assert.deepEqual(row.live, { at: NOW_ISO, commit: squash });
  assert.ok(gitCalls(h).some((a) => a[2] === 'show' && a[3] === `${squash}:${merged.file}`), 'the live check reads the file at the gh merge commit');
  assert.equal(rowFor(after, open.url).state, 'pr');
  assert.equal(pageFetches(h, open.url).length, 0);
  assert.equal(result.status, 'ok');
});

test('a gh that is missing or fails leaves an undecided row in pr with no error and no need line', async (t) => {
  const cases = [
    { name: 'gh not installed', gh: undefined },
    { name: 'gh exits non-zero', gh: { [EX_PR(17)]: { fail: 'gh: To get started with GitHub CLI, please run:  gh auth login\n' } } },
  ];
  for (const c of cases) {
    const page = exPage('undecided-update');
    const heads = { [page.slug]: headOf(page.slug) };
    const h = await exSetup(t, {
      pages: [exRow(page, 17, { head: heads[page.slug], update: true })],
      site: exSite([page]),
      git: updateGit([page], heads),
      gh: c.gh,
    });

    const result = await publish(h);

    assert.equal(result.status, 'ok', c.name);
    const row = rowFor(await pagesOf(h), page.url);
    assert.equal(row.state, 'pr', c.name);
    assert.equal(row.merged, undefined, c.name);
    assert.equal(pageFetches(h, page.url).length, 0, `${c.name}: the URL is not requested`);
    // Nothing changed and nothing is asked: a log line, no report.
    assert.equal(result.reportPath, null, c.name);
    assert.equal(result.counts.merged, 0, c.name);
    assert.equal(result.counts.waiting, 1, c.name);
  }
});

test('a head missing from the local repo falls through to gh: merged when gh says so, otherwise the row stays pr and the run goes on', async (t) => {
  const cases = [
    { name: 'gh says merged', gh: (pr, oid) => ({ [pr]: { state: 'MERGED', mergeCommit: { oid }, mergedAt: GH_MERGED_AT } }), state: 'live' },
    { name: 'gh missing', gh: () => undefined, state: 'pr' },
  ];
  for (const c of cases) {
    const page = exPage('foreign-head');
    const heads = { [page.slug]: headOf(page.slug, 9) };
    const squash = commitOf('foreign-squash');
    const git = { ...updateGit([page], heads), badObjects: [heads[page.slug]] };
    git.show[`${squash}:${page.file}`] = page.md;
    const h = await exSetup(t, {
      pages: [exRow(page, 18, { head: heads[page.slug], update: true })],
      site: exSite([page]),
      git,
      gh: c.gh(EX_PR(18), squash),
    });

    const result = await publish(h);

    assert.equal(result.status, 'ok', c.name);
    const row = rowFor(await pagesOf(h), page.url);
    assert.equal(row.state, c.state, c.name);
    if (c.state === 'live') assert.deepEqual(row.merged, { commit: squash, at: GH_MERGED_AT }, c.name);
    else assert.equal(pageFetches(h, page.url).length, 0, c.name);
  }
});

test('an update PR is not merged by an older commit that touched its file: it stays pr across runs and its URL is never requested', async (t) => {
  const page = exPage('existing-guide');
  const heads = { [page.slug]: headOf(page.slug) };
  const h = await exSetup(t, {
    pages: [exRow(page, 19, { head: heads[page.slug], update: true })],
    site: exSite([page]),
    git: updateGit([page], heads),
  });

  for (const run of [1, 2]) {
    const result = await publish(h);
    const row = rowFor(await pagesOf(h), page.url);
    assert.equal(row.state, 'pr', `run ${run}`);
    assert.equal(row.merged, undefined, `run ${run}`);
    assert.equal(row.live, undefined, `run ${run}`);
    assert.equal(result.reportPath, null, `run ${run}: nothing changed, no report`);
    assert.equal(await lastLogLine(h), `${LOG_PREFIX}checked 1 · merged 0 · live 0 · submitted now 0 · indexed 0 · waiting for an OK or checks 1`, `run ${run}`);
  }
  assert.equal(pageFetches(h, page.url).length, 0);
  assert.equal(indexNowPosts(h).length, 0);
  assert.equal(inspectCalls(h).length, 0);
});

test('a row without a head that updates an existing page stays pr and the need block says the merge cannot be told; update false still merges by file touch', async (t) => {
  for (const locale of ['en', 'ru']) {
    const update = exPage(`headless-update-${locale}`);
    const fresh = exPage(`headless-new-${locale}`);
    const h = await exSetup(t, {
      cfg: { ui_locale: locale },
      pages: [exRow(update, 21, { update: true }), exRow(fresh, 22, { update: false })],
      site: exSite([update, fresh]),
      git: gitScript([update, fresh]), // both files have a commit on the default branch
    });

    const result = await publish(h);

    const after = await pagesOf(h);
    assert.equal(rowFor(after, update.url).state, 'pr', locale);
    assert.equal(rowFor(after, update.url).merged, undefined, locale);
    assert.equal(pageFetches(h, update.url).length, 0, locale);
    assert.equal(rowFor(after, fresh.url).state, 'live', `${locale}: a new page merges by the file-touch rule`);
    assert.deepEqual(rowFor(after, fresh.url).merged, { commit: commitOf(fresh.slug), at: MERGED_AT }, locale);
    const report = await reportOf(result);
    const expected = locale === 'en'
      ? `${EN.need}${update.url}: the PR has no head commit — cannot tell whether it merged`
      : `${RU.need}${update.url}: у PR нет head — не могу понять, смержен ли он`;
    assert.equal(lineStartingWith(report, locale === 'en' ? EN.need : RU.need), expected, locale);
  }
});

test('a PR closed without merge stays pr, records pr_closed and asks once whether to drop the page', async (t) => {
  for (const locale of ['en', 'ru']) {
    const page = exPage(`closed-update-${locale}`);
    const heads = { [page.slug]: headOf(page.slug) };
    const h = await exSetup(t, {
      cfg: { ui_locale: locale },
      pages: [exRow(page, 23, { head: heads[page.slug], update: true })],
      site: exSite([page]),
      git: updateGit([page], heads),
      gh: { [EX_PR(23)]: { state: 'CLOSED', mergeCommit: null, mergedAt: null } },
    });
    const need = locale === 'en' ? EN.need : RU.need;

    const first = await publish(h);

    const row = rowFor(await pagesOf(h), page.url);
    assert.equal(row.state, 'pr', locale);
    assert.equal(row.pr_closed, NOW_ISO, locale);
    assert.equal(pageFetches(h, page.url).length, 0, locale);
    assert.equal(
      lineStartingWith(await reportOf(first), need),
      locale === 'en'
        ? `${need}PR ${EX_PR(23)} was closed without merge — drop the page from the plan?`
        : `${need}PR ${EX_PR(23)} закрыт без merge — убрать страницу из плана?`,
      locale,
    );

    const second = await publish(h);

    assert.equal(rowFor(await pagesOf(h), page.url).state, 'pr', `${locale}: run 2`);
    // Run 2 does not ask again, so nothing is left to report.
    assert.equal(second.reportPath, null, `${locale}: run 2 does not ask again`);
  }
});

// ─── Submitted means submitted ───

test('a changed sitemap that does not list a page is submitted, but only the pages it lists count as submitted', async (t) => {
  const listed = exPage('listed-guide');
  const unlisted = exPage('unlisted-guide');
  const h = await exSetup(t, {
    cfg: { indexnow: undefined },
    pages: [exRow(listed, 24), exRow(unlisted, 25)],
    site: exSite([listed, unlisted], { sitemapBody: urlset([`${EX_ORIGIN}/`, listed.url, `${EX_ORIGIN}/about`]) }),
    git: gitScript([listed, unlisted]),
  });

  const result = await publish(h);

  assert.equal(sitemapPuts(h).length, 1, 'the changed sitemap is submitted');
  assert.deepEqual(engineKeys(await readCache(h)), [`gsc|${listed.url}|${sha256(listed.md)}`]);
  const report = await reportOf(result);
  assert.equal(stateCell(report, listed.url), EN.submitted);
  assert.equal(stateCell(report, unlisted.url), notSubmitted(['not in a sitemap', 'no IndexNow key']));
  assert.equal(result.counts.submitted, 1);
  assert.equal(await lastLogLine(h), `${LOG_PREFIX}checked 2 · merged 2 · live 2 · submitted now 1 · indexed 0 · waiting for an OK or checks 0`);
  const after = await pagesOf(h);
  assert.equal(rowFor(after, unlisted.url).state, 'live');
});

test('a page listed in a sitemap submitted on an earlier run counts as submitted when it goes live later; a sitemap index counts for every page', async (t) => {
  const first = exPage('first-guide');
  const later = exPage('later-guide');
  const h = await exSetup(t, {
    cfg: { indexnow: undefined },
    pages: [exRow(first, 26), exRow(later, 27)],
    site: exSite([first, later]), // the sitemap already lists both
    git: gitScript([first]), // run 1: only `first` has reached the default branch
  });

  const run1 = await publish(h);
  assert.equal(sitemapPuts(h).length, 1);
  assert.equal(run1.counts.submitted, 1);
  assert.equal(rowFor(await pagesOf(h), later.url).state, 'pr');

  h.git = gitScript([first, later]);
  const run2 = await publish(h);

  assert.equal(sitemapPuts(h).length, 1, 'the unchanged sitemap is not submitted again');
  assert.deepEqual(engineKeys(await readCache(h)), [`gsc|${first.url}|${sha256(first.md)}`, `gsc|${later.url}|${sha256(later.md)}`].sort());
  assert.equal(stateCell(await reportOf(run2), later.url), EN.submitted);
  assert.equal(run2.counts.submitted, 1, 'only the page that became submitted in this run is counted');

  // A sitemap index: the page is not listed in it, and it still counts.
  const indexed = exPage('index-listed-guide');
  const indexUrl = `${EX_ORIGIN}/sitemap_index.xml`;
  const indexBody = '<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    `  <sitemap><loc>${EX_ORIGIN}/sitemap-guides.xml</loc></sitemap>\n</sitemapindex>\n`;
  const h2 = await exSetup(t, {
    cfg: { indexnow: undefined },
    pages: [exRow(indexed, 28)],
    site: exSite([indexed], {
      overrides: {
        [`${EX_ORIGIN}/robots.txt`]: { status: 200, content_type: 'text/plain', body: robotsTxt([indexUrl]) },
        [indexUrl]: { status: 200, content_type: 'application/xml', body: indexBody },
        [`${EX_ORIGIN}/sitemap-guides.xml`]: { status: 200, content_type: 'application/xml', body: urlset([indexed.url]) },
      },
    }),
    git: gitScript([indexed]),
  });

  const run3 = await publish(h2);

  assert.equal(sitemapPuts(h2).length, 1);
  assert.deepEqual(engineKeys(await readCache(h2)), [`gsc|${indexed.url}|${sha256(indexed.md)}`]);
  assert.equal(stateCell(await reportOf(run3), indexed.url), EN.submitted);
  assert.equal(run3.counts.submitted, 1);
});

test('a live page that was not submitted says why, in English and Russian', async (t) => {
  const keyUrl = `${EX_ORIGIN}/${EX_KEY}.txt`;
  const cases = [
    { name: 'not connected, no key', adc: false, cfg: { indexnow: undefined }, en: ['Search Console not connected', 'no IndexNow key'], ru: ['Search Console не подключён', 'нет ключа IndexNow'] },
    { name: 'key file missing', adc: false, overrides: { [keyUrl]: { status: 404, content_type: 'text/plain', body: 'Not found' } }, en: ['Search Console not connected', 'IndexNow key file not found'], ru: ['Search Console не подключён', 'ключ IndexNow не найден на сайте'] },
    { name: 'IndexNow 503', adc: false, indexNowStatus: 503, en: ['Search Console not connected', 'IndexNow 503'], ru: ['Search Console не подключён', 'IndexNow 503'] },
    { name: 'product pings, not connected', adc: false, cfg: { indexnow: { key: EX_KEY, product_pings: true } }, en: ['Search Console not connected', 'IndexNow is done by the product'], ru: ['Search Console не подключён', 'IndexNow делает продукт'] },
    { name: 'product pings, not in a sitemap', adc: true, unlisted: true, cfg: { indexnow: { key: EX_KEY, product_pings: true } }, en: ['not in a sitemap', 'IndexNow is done by the product'], ru: ['нет в sitemap', 'IndexNow делает продукт'] },
    { name: 'product pings, in a submitted sitemap', adc: true, cfg: { indexnow: { key: EX_KEY, product_pings: true } }, submitted: true },
  ];
  for (const locale of ['en', 'ru']) {
    for (const c of cases) {
      const page = exPage('reasoned-guide');
      const h = await exSetup(t, {
        adc: c.adc,
        cfg: { ui_locale: locale, ...c.cfg },
        pages: [exRow(page, 29)],
        site: exSite([page], { overrides: c.overrides, sitemapBody: c.unlisted ? urlset([`${EX_ORIGIN}/`]) : undefined }),
        git: gitScript([page]),
      });
      if (c.indexNowStatus) h.indexNowStatus = c.indexNowStatus;

      const result = await publish(h);

      const label = `${locale}: ${c.name}`;
      assert.equal(rowFor(await pagesOf(h), page.url).state, 'live', label);
      const expected = c.submitted
        ? (locale === 'en' ? EN.submitted : RU.submitted)
        : (locale === 'en' ? notSubmitted(c.en) : notSubmittedRu(c.ru));
      assert.equal(stateCell(await reportOf(result), page.url), expected, label);
      assert.equal(result.counts.submitted, c.submitted ? 1 : 0, label);
    }
  }
});

// ─── IndexNow ───

test('a refused IndexNow ping is sent again once 3 days have passed, until it succeeds, then never again; a non-2xx is recorded, not cached', async (t) => {
  const page = exPage('retried-guide');
  const h = await exSetup(t, { adc: false, pages: [exRow(page, 30)], site: exSite([page]), git: gitScript([page]) });
  const indexNowKey = `indexnow|${page.url}|${sha256(page.md)}`;

  h.indexNowStatus = 503;
  const run1 = await publish(h);
  assert.equal(indexNowPosts(h).length, 1);
  assert.deepEqual(rowFor(await pagesOf(h), page.url).receipts.indexnow, { at: NOW_ISO, status: 503 });
  assert.equal(indexNowKey in (await readCache(h).catch(() => ({}))), false, 'a 503 is not cached');
  assert.equal(run1.counts.submitted, 0);
  assert.equal(stateCell(await reportOf(run1), page.url), notSubmitted(['Search Console not connected', 'IndexNow 503']));

  // Within 3 days (publish.index_check_days) the refused POST is not sent again.
  h.indexNowStatus = 200;
  const early = await publish(h, { now: new Date(NOW.getTime() + 60_000) });
  assert.equal(indexNowPosts(h).length, 1, 'a run within 3 days sends nothing');
  assert.equal(early.reportPath, null, 'and, already told, writes no report');

  const run2 = await publish(h, { now: new Date(NOW.getTime() + 3 * 24 * 60 * 60 * 1000) });
  const posts = indexNowPosts(h);
  assert.equal(posts.length, 2, 'run 2, 3 days on, POSTs the live URL again');
  assert.deepEqual(posts[1].json.urlList, [page.url]);
  assert.deepEqual(rowFor(await pagesOf(h), page.url).receipts.indexnow, { at: new Date(NOW.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString(), status: 200 });
  assert.deepEqual(engineKeys(await readCache(h)), [indexNowKey]);
  assert.equal(run2.counts.submitted, 1);
  assert.equal(stateCell(await reportOf(run2), page.url), EN.submittedOn('October 16'), 'the day the ping that took it was sent');

  const run3 = await publish(h);
  assert.equal(indexNowPosts(h).length, 2, 'run 3 sends nothing');
  assert.equal(run3.counts.submitted, 0);
  assert.equal(run3.reportPath, null, 'run 3 changes nothing and writes no report');
});

// A live page no engine took stayed due on every run: run 1 reported it, runs 2 and 3
// were quiet and POSTed IndexNow again each time.
const DAYS_3 = 3 * 24 * 60 * 60 * 1000;
const at3 = (n) => new Date(NOW.getTime() + n * DAYS_3);

test('a live page that cannot be submitted is told once with its reason, quiet within 3 days, told and retried again after', async (t) => {
  const keyUrl = `${EX_ORIGIN}/${EX_KEY}.txt`;
  const cases = [
    { name: 'IndexNow refused', adc: false, indexNowStatus: 403, reason: 'Search Console not connected, IndexNow 403', posts: [1, 1, 2] },
    { name: 'key file missing', adc: false, overrides: { [keyUrl]: { status: 404, content_type: 'text/plain', body: 'Not found' } }, reason: 'Search Console not connected, IndexNow key file not found', posts: [0, 0, 0] },
    { name: 'no key', adc: false, cfg: { indexnow: undefined }, reason: 'Search Console not connected, no IndexNow key', posts: [0, 0, 0] },
    { name: 'not in a sitemap, IndexNow refused', adc: true, unlisted: true, indexNowStatus: 422, reason: 'not in a sitemap, IndexNow 422', posts: [1, 1, 2] },
  ];
  for (const c of cases) {
    const page = exPage('stuck-guide');
    const h = await exSetup(t, {
      adc: c.adc,
      cfg: c.cfg,
      pages: [exRow(page, 31)],
      site: exSite([page], { overrides: c.overrides, sitemapBody: c.unlisted ? urlset([`${EX_ORIGIN}/`]) : undefined }),
      git: gitScript([page]),
    });
    if (c.indexNowStatus) h.indexNowStatus = c.indexNowStatus;
    const told = `${EN.need}${page.url} is not submitted to search engines: ${c.reason}; I try again every 3 days`;

    const run1 = await publish(h);
    assert.equal(lineStartingWith(await reportOf(run1), EN.need), told, `${c.name}: run 1`);
    assert.deepEqual(rowFor(await pagesOf(h), page.url).submit_blocked, { at: NOW_ISO, reason: c.reason }, c.name);
    assert.equal(indexNowPosts(h).length, c.posts[0], `${c.name}: run 1 posts`);

    const run2 = await publish(h, { now: new Date(NOW.getTime() + DAYS_3 - 60_000) });
    assert.equal(run2.reportPath, null, `${c.name}: run 2 within 3 days is quiet`);
    assert.equal(indexNowPosts(h).length, c.posts[1], `${c.name}: run 2 sends no new IndexNow POST`);

    const run3 = await publish(h, { now: at3(1) });
    assert.ok(run3.reportPath, `${c.name}: run 3 after 3 days tells again`);
    assert.equal(lineStartingWith(await reportOf(run3), EN.need), told, `${c.name}: run 3`);
    assert.equal(indexNowPosts(h).length, c.posts[2], `${c.name}: run 3 retries a refused IndexNow`);
  }
});

test('a new reason is told at once; a page the product pings, or one that gets through, raises nothing', async (t) => {
  const page = exPage('changing-guide');
  const keyUrl = `${EX_ORIGIN}/${EX_KEY}.txt`;
  const site = exSite([page]);
  const h = await exSetup(t, { adc: false, pages: [exRow(page, 32)], site, git: gitScript([page]) });
  h.indexNowStatus = 403;
  await publish(h);
  // Run 2, an hour later: the key file is gone, so the reason changed and is told now.
  site[keyUrl] = { status: 404, content_type: 'text/plain', body: 'Not found' };
  const run2 = await publish(h, { now: new Date(NOW.getTime() + 3600_000) });
  assert.equal(indexNowPosts(h).length, 1, 'the refused POST is not retried within 3 days');
  assert.equal(lineStartingWith(await reportOf(run2), EN.need), `${EN.need}${page.url} is not submitted to search engines: Search Console not connected, IndexNow key file not found; I try again every 3 days`);

  const pings = exPage('pinged-guide');
  const p = await exSetup(t, { adc: false, cfg: { indexnow: { key: EX_KEY, product_pings: true } }, pages: [exRow(pings, 33)], site: exSite([pings]), git: gitScript([pings]) });
  const pinged = await publish(p);
  assert.equal(lineStartingWith(await reportOf(pinged), EN.need), `${EN.need}nothing`);
  assert.equal(rowFor(await pagesOf(p), pings.url).submit_blocked, undefined);

  // Refused, then accepted after the window: the block is cleared.
  const later = exPage('accepted-guide');
  const a = await exSetup(t, { adc: false, pages: [exRow(later, 34)], site: exSite([later]), git: gitScript([later]) });
  a.indexNowStatus = 403;
  await publish(a);
  a.indexNowStatus = 200;
  await publish(a, { now: at3(1) });
  const row = rowFor(await pagesOf(a), later.url);
  assert.equal(row.submit_blocked, undefined);
  assert.deepEqual(row.receipts.indexnow, { at: at3(1).toISOString(), status: 200 });
});

test('a closed PR checked again: still closed, it is not asked about twice; reopened, it waits; merged, it moves on', async (t) => {
  const page = exPage('reopened-update');
  const heads = { [page.slug]: headOf(page.slug) };
  const git = updateGit([page], heads);
  const h = await exSetup(t, {
    pages: [exRow(page, 35, { head: heads[page.slug], update: true })],
    site: exSite([page]),
    git,
    gh: { [EX_PR(35)]: { state: 'CLOSED', mergeCommit: null, mergedAt: null } },
  });
  await publish(h);
  const again = await publish(h, { now: at3(1) });
  assert.equal(again.reportPath, null, 'still closed: not asked again');
  assert.equal(rowFor(await pagesOf(h), page.url).pr_checked, at3(1).toISOString());
  assert.equal(rowFor(await pagesOf(h), page.url).pr_closed, NOW_ISO);

  // gh cannot tell (logged out): the row is marked checked all the same, so it waits the interval.
  delete h.gh[EX_PR(35)];
  await publish(h, { now: at3(1.5) });
  assert.equal(rowFor(await pagesOf(h), page.url).pr_checked, at3(1.5).toISOString());

  h.gh[EX_PR(35)] = { state: 'OPEN', mergeCommit: null, mergedAt: null };
  await publish(h, { now: at3(2) });
  const open = rowFor(await pagesOf(h), page.url);
  assert.equal(open.pr_closed, undefined, 'reopened: an open PR again');
  assert.equal(open.pr_checked, undefined);

  const squash = commitOf('reopened-squash');
  git.show[`${squash}:${page.file}`] = page.md;
  h.gh[EX_PR(35)] = { state: 'MERGED', mergeCommit: { oid: squash }, mergedAt: GH_MERGED_AT };
  await publish(h, { now: at3(3) });
  assert.equal(rowFor(await pagesOf(h), page.url).state, 'live');
});

test('a connected Search Console clears the row\'s not_connected mark; a quiet pass inside a run leaves its line to the run', async (t) => {
  const page = exPage('reconnected-guide');
  const h = await exSetup(t, { pages: [exRow(page, 36, { receipts: { gsc: 'not_connected' } })], site: exSite([page]), git: gitScript([page]) });
  await publish(h);
  assert.equal(rowFor(await pagesOf(h), page.url).receipts.gsc, undefined);

  // Run 2 changes nothing. With a run's fresh lock in the workspace, no publish line is logged:
  // the lock carries it to run finish.
  await writeFile(path.join(h.ws, '.run.lock'), JSON.stringify({ pid: 'r1', startedAt: NOW_ISO, due: ['publish'] }));
  const logBefore = await readFile(path.join(h.ws, 'log.md'), 'utf8');
  const quiet = await publish(h, { now: new Date(NOW.getTime() + 60_000) });
  assert.equal(quiet.reportPath, null);
  assert.equal(await readFile(path.join(h.ws, 'log.md'), 'utf8'), logBefore);
  const lock = JSON.parse(await readFile(path.join(h.ws, '.run.lock'), 'utf8'));
  assert.deepEqual(lock.quiet, [{ stage: 'publish', message: 'checked 1 · merged 1 · live 1 · submitted now 0 · indexed 0 · waiting for an OK or checks 0' }]);
});

test('the IndexNow key file and host come from the configured origin, not from --site', async (t) => {
  const page = exPage('www-guide', { origin: WWW_ORIGIN });
  const h = await exSetup(t, {
    adc: false,
    cfg: { origin: WWW_ORIGIN },
    pages: [exRow(page, 31)],
    site: exSite([page], { origin: WWW_ORIGIN }),
    git: gitScript([page]),
  });

  await publish(h);

  assert.equal(pageFetches(h, `${WWW_ORIGIN}/${EX_KEY}.txt`).length, 1);
  assert.equal(pageFetches(h, `${EX_ORIGIN}/${EX_KEY}.txt`).length, 0);
  const posts = indexNowPosts(h);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].json, { host: 'www.example.com', key: EX_KEY, keyLocation: `${WWW_ORIGIN}/${EX_KEY}.txt`, urlList: [page.url] });
});

// ─── Network failures do not abort ───

test('a network error on the IndexNow POST still writes the report, pages and receipts, records the error on the row and makes the run an error', async (t) => {
  const cases = [
    {
      name: 'fetch failed', locale: 'en', adc: true, message: 'fetch failed',
      error: () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) }),
    },
    { name: 'AbortError', locale: 'en', adc: false, message: 'This operation was aborted', error: () => new DOMException('This operation was aborted', 'AbortError') },
    { name: 'TimeoutError', locale: 'ru', adc: true, message: 'The operation was aborted due to timeout', error: () => new DOMException('The operation was aborted due to timeout', 'TimeoutError') },
  ];
  for (const c of cases) {
    const page = exPage('unreachable-indexnow');
    const h = await exSetup(t, { adc: c.adc, cfg: { ui_locale: c.locale }, pages: [exRow(page, 32)], site: exSite([page]), git: gitScript([page]) });
    h.fault = (url) => (url.endsWith('/indexnow') ? c.error() : null);

    const result = await publish(h);

    assert.equal(result.status, 'error', c.name);
    const report = await reportOf(result);
    const need = c.locale === 'en' ? EN.need : RU.need;
    assert.equal(
      lineStartingWith(report, need),
      c.locale === 'en' ? `${need}IndexNow: network — ${c.message}` : `${need}IndexNow: сеть — ${c.message}`,
      c.name,
    );
    const row = rowFor(await pagesOf(h), page.url);
    assert.equal(row.state, 'live', c.name);
    assert.deepEqual(row.live, { at: NOW_ISO, commit: commitOf(page.slug) }, c.name);
    assert.deepEqual(row.receipts.indexnow, { at: NOW_ISO, error: 'network' }, c.name);
    assert.equal(await exists(path.join(h.ws, '.cache', 'receipts.json')), true, `${c.name}: receipts.json written`);
    const keys = engineKeys(await readCache(h));
    assert.deepEqual(keys, c.adc ? [`gsc|${page.url}|${sha256(page.md)}`] : [], c.name);
    if (!c.adc) assert.equal(stateCell(report, page.url), notSubmitted(['Search Console not connected', 'IndexNow: network']), c.name);
    assert.match(await lastLogLine(h), /publish/, `${c.name}: the log line is written`);
  }
});

test('a Search Console network failure is retried, then absorbed like any Search Console error: GSC_NETWORK in the need line and IndexNow still runs', async (t) => {
  const page = exPage('gsc-unreachable');
  const h = await exSetup(t, { pages: [exRow(page, 33)], site: exSite([page]), git: gitScript([page]) });
  h.fault = (url) => (url.startsWith(`${h.srv.base}/webmasters/`) ? new TypeError('fetch failed') : null);

  const result = await publish(h);

  assert.equal(result.status, 'error');
  assert.equal(lineStartingWith(await reportOf(result), EN.need), `${EN.need}error — GSC_NETWORK`);
  assert.equal(h.fetchInits.filter((f) => f.url.startsWith(`${h.srv.base}/webmasters/`)).length, 3, 'three attempts, as for a 5xx');
  assert.equal(indexNowPosts(h).length, 1);
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.state, 'live');
  assert.deepEqual(row.receipts.indexnow, { at: NOW_ISO, status: 202 });
});

test('every Search Console request and the IndexNow POST carry an AbortSignal', async (t) => {
  const page = exPage('signalled-guide');
  const h = await exSetup(t, { pages: [exRow(page, 34)], site: exSite([page]), git: gitScript([page]) });

  await publish(h);

  const kinds = ['/webmasters/v3/sites/', '/v1/urlInspection/index:inspect', '/indexnow'];
  for (const kind of kinds) assert.ok(h.fetchInits.some((f) => f.url.includes(kind)), `a ${kind} request was made`);
  for (const f of h.fetchInits) {
    assert.ok(f.signal instanceof AbortSignal, `${f.method} ${f.url} has an AbortSignal`);
    assert.equal(f.signal.aborted, false, `${f.method} ${f.url}: not aborted up front`);
  }
});

// ─── Fingerprint ───

test('typographic quotes, dashes, ellipses, non-breaking spaces and entity apostrophes on the live page match the plain Markdown', async (t) => {
  const pages = [
    exPage('curly-quotes', {
      titleMd: "Don't panic -- a calm guide", titleHtml: 'Don’t panic – a calm guide',
      sentenceMd: 'You don\'t need "rules" -- just practice.', sentenceHtml: 'You don’t need “rules” – just practice.',
    }),
    exPage('hex-apostrophe', { sentenceMd: "Most people don't start here.", sentenceHtml: 'Most people don&#x27;t start here.' }),
    exPage('named-apostrophe', { sentenceMd: "Most people don't start here.", sentenceHtml: 'Most people don&rsquo;t start here.' }),
    exPage('ellipsis-and-spaces', {
      titleMd: 'Wait... what about spacing?', titleHtml: 'Wait&hellip; what about spacing?',
      sentenceMd: 'It is 10 km away -- or close to it.', sentenceHtml: 'It is 10&nbsp;km away&nbsp;— or close to it.',
    }),
    exPage('other-marks', {
      sentenceMd: 'Say "yes" --- or "no" - to \'maybe\'.', sentenceHtml: 'Say «yes» ― or „no‟ − to ‚maybe‛.',
    }),
    exPage('primes', { sentenceMd: 'A 6\' 2" frame fits most riders.', sentenceHtml: 'A 6′ 2″ frame fits most riders.' }),
  ];
  // Near miss: a different word is still a different sentence.
  const control = exPage('different-word', { sentenceMd: "You don't need rules at all.", sentenceHtml: 'You don’t need tools at all.' });
  const all = [...pages, control];
  const h = await exSetup(t, {
    adc: false,
    cfg: { indexnow: undefined },
    pages: all.map((p, i) => exRow(p, 40 + i)),
    site: exSite(all),
    git: gitScript(all),
  });

  await publish(h);

  const after = await pagesOf(h);
  for (const page of pages) {
    const row = rowFor(after, page.url);
    assert.equal(row.state, 'live', `${page.slug}: ${JSON.stringify(row.live_check)}`);
  }
  assert.equal(rowFor(after, control.url).state, 'merged');
  assert.deepEqual(rowFor(after, control.url).live_check, { at: NOW_ISO, result: 'unknown', missing: ['sentence'] });
});

test('YAML-quoted frontmatter titles are unescaped before matching', async (t) => {
  const single = exPage('single-quoted-title', { titleMd: "'It''s easy'", titleHtml: "It's easy" });
  const double = exPage('double-quoted-title', { titleMd: '"Say \\"hi\\""', titleHtml: 'Say &quot;hi&quot;' });
  const h = await exSetup(t, {
    adc: false,
    cfg: { indexnow: undefined },
    pages: [exRow(single, 50), exRow(double, 51)],
    site: exSite([single, double]),
    git: gitScript([single, double]),
  });

  await publish(h);

  const after = await pagesOf(h);
  for (const page of [single, double]) {
    const row = rowFor(after, page.url);
    assert.equal(row.state, 'live', `${page.slug}: ${JSON.stringify(row.live_check)}`);
  }
});

// ─── CLI ───

test('the CLI exits 0 when nothing is due, says no report was written and writes none', async (t) => {
  const home = await tempDir(t, 'seo-publish-cli-');
  const repo = await tempDir(t, 'seo-publish-cli-repo-');
  const emptyBin = await tempDir(t, 'seo-publish-cli-bin-');
  const ws = path.join(home, 'seo-machine', 'cards.test');
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ origin: 'https://cards.test', repo, ui_locale: 'en' }));
  await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages: [{ ...EXISTING_ROW, url: 'https://cards.test/pricing' }] }));
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;

  const { code, stdout, stderr } = await runCli(['--site', 'cards.test'], env);

  assert.equal(code, 0, stderr);
  assert.deepEqual(stdout.split('\n').slice(0, 2), ['nothing changed — no report written', 'checked 0 · merged 0 · live 0 · submitted now 0 · indexed 0 · waiting for an OK or checks 0']);
  assert.equal(await exists(path.join(ws, 'reports')), false);
  assert.match(await readFile(path.join(ws, 'log.md'), 'utf8'), / · publish · checked 0 · merged 0 · live 0 · submitted now 0 · indexed 0 · waiting for an OK or checks 0\n/);
});

test('the CLI prints the report path first when the pass changed a page', async (t) => {
  const h = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]) });
  const result = await publish(h);
  assert.equal(path.basename(result.reportPath), REPORT_NAME);
  assert.equal(path.dirname(result.reportPath), path.join(h.ws, 'reports'));
  assert.equal(await exists(result.reportPath), true);
});

// ─── The basic path: --basic --url … (references/publish.md, «The basic path») ───
//
// Pinned API: runPublish({ ...as above, basic: true, urls: [url, …] }). It reads no
// pages.json and no product repo: each URL must answer 200 with HTML, its body hash
// keys the receipts, and section 3 runs for those URLs through the machine flow's
// own Search Console and IndexNow steps. Bad arguments reject PUBLISH_BAD_ARGS
// before any network call or write; the CLI exits 2 on them.

const HOME_PAGE = {
  url: `${ORIGIN}/`,
  html: '<!doctype html><html lang="ru"><head><title>Example Cards — карточки из уроков</title>' +
    `<link rel="canonical" href="${ORIGIN}/"></head><body><h1>Example Cards</h1><p>Карточки из ваших уроков.</p></body></html>`,
};
const PRICING_PAGE = {
  url: `${ORIGIN}/pricing`,
  html: '<!doctype html><html lang="ru"><head><title>Тарифы — Example Cards</title>' +
    `<link rel="canonical" href="${ORIGIN}/pricing"></head><body><h1>Тарифы</h1><p>Бесплатно и Pro.</p></body></html>`,
};
const BASIC_PAGES = [HOME_PAGE, PRICING_PAGE];

// The live site for the basic path: robots.txt naming one sitemap that lists both pages.
function basicSite(overrides = {}) {
  return {
    [`${ORIGIN}/robots.txt`]: { status: 200, content_type: 'text/plain', body: robotsTxt() },
    [SITEMAP_URL]: { status: 200, content_type: 'application/xml', body: urlset(BASIC_PAGES.map((p) => p.url)) },
    [KEY_URL]: { status: 200, content_type: 'text/plain', body: `${KEY}\n` },
    ...Object.fromEntries(BASIC_PAGES.map((p) => [p.url, { status: 200, body: p.html }])),
    ...overrides,
  };
}

// No repo in config: a basic site may have none, and the basic path never runs git.
const BASIC_CONFIG = (extra = {}) => ({ origin: ORIGIN, ui_locale: 'ru', mode: 'basic', gsc: { property: PROPERTY }, indexnow: { key: KEY }, ...extra });
const basicSetup = (t, { config = BASIC_CONFIG(), ...rest } = {}) => setup(t, { configFn: () => config, site: basicSite(), ...rest });
const publishBasic = (h, urls = BASIC_PAGES.map((p) => p.url), extra = {}) => publish(h, { basic: true, urls, ...extra });
const basicLog = async (h) => logEntries(await readFile(path.join(h.ws, 'log.md'), 'utf8'));

test('--basic: each URL is fetched, the robots.txt sitemap is submitted, each URL inspected and one IndexNow POST carries them all; receipts keyed by body hash', async (t) => {
  const h = await basicSetup(t);

  const result = await publishBasic(h);

  assert.equal(result.status, 'ok');
  assert.equal(await exists(path.join(h.ws, 'pages.json')), false, 'pages.json is never written');
  assert.deepEqual([...new Set(h.execFake.calls.map(([cmd]) => cmd))], ['gcloud'], 'no git, no gh');
  for (const p of BASIC_PAGES) assert.equal(pageFetches(h, p.url).length, 1, `${p.url} fetched once`);

  assert.deepEqual(sitemapPuts(h).map((r) => r.url), [sitemapPutPath(SITEMAP_URL)]);
  assert.deepEqual(inspectCalls(h).map((r) => r.json.inspectionUrl), BASIC_PAGES.map((p) => p.url));
  const posts = indexNowPosts(h);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].json, { host: SITE, key: KEY, keyLocation: KEY_URL, urlList: BASIC_PAGES.map((p) => p.url) });

  const keys = engineKeys(await readCache(h));
  assert.deepEqual(keys.map((k) => k.split('|').slice(0, 2).join('|')).sort(), BASIC_PAGES.flatMap((p) => [`gsc|${p.url}`, `indexnow|${p.url}`]).sort());
  for (const k of keys) assert.match(k.split('|')[2], /^[0-9a-f]{64}$/);

  const report = await readFile(result.reportPath, 'utf8');
  assert.equal(path.basename(result.reportPath), REPORT_NAME);
  assertHead(report, RU);
  for (const p of BASIC_PAGES) assert.equal(stateCell(report, p.url), RU.submitted);
  assert.equal(lineStartingWith(report, RU.need), `${RU.need}ничего не нужно`);

  const log = await basicLog(h);
  assert.equal(log.length, 1);
  assert.ok(log[0].startsWith(LOG_PREFIX), log[0]);
  assert.match(log[0], /базовый/);
  assert.match(log[0], new RegExp(`sitemap отправлен: ${SITEMAP_URL.replace(/[.]/g, '\\.')}`));
  assert.match(log[0], /быстрая отправка в поиск — отправлено 2/);
  assert.equal(log[0].includes('IndexNow'), false, 'the owner reads no IndexNow');
});

test('--basic: a repeat run sends nothing new but still inspects, and its log line does not claim a sitemap submission', async (t) => {
  const h = await basicSetup(t);
  await publishBasic(h);
  const before = { puts: sitemapPuts(h).length, posts: indexNowPosts(h).length, inspections: inspectCalls(h).length };

  const result = await publishBasic(h);

  assert.equal(sitemapPuts(h).length, before.puts);
  assert.equal(indexNowPosts(h).length, before.posts);
  assert.equal(inspectCalls(h).length, before.inspections + 2);
  const report = await readFile(result.reportPath, 'utf8');
  for (const p of BASIC_PAGES) assert.equal(stateCell(report, p.url), RU.submitted, 'a page sent earlier still reads submitted');
  const log = (await basicLog(h)).at(-1);
  assert.equal(log.includes('sitemap отправлен'), false, log);
  assert.equal(log.includes('быстрая отправка в поиск — отправлено'), false, log);
  assert.match(log, /sitemap не отправлен — страницы уже отправлены/);
});

test('--basic: a page body that changed is submitted to IndexNow again; an unchanged one is not', async (t) => {
  const h = await basicSetup(t);
  await publishBasic(h);
  h.site = basicSite({ [PRICING_PAGE.url]: { status: 200, body: PRICING_PAGE.html.replace('Бесплатно и Pro.', 'Бесплатно, Pro и Team.') } });

  await publishBasic(h);

  const posts = indexNowPosts(h);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].json.urlList, [PRICING_PAGE.url]);
});

test('--basic never reads pages.json: an unparseable one and its machine rows are left alone', async (t) => {
  const h = await basicSetup(t);
  await writeFile(path.join(h.ws, 'pages.json'), '{ not json');

  const result = await publishBasic(h);

  assert.equal(result.status, 'ok');
  assert.equal(await readFile(path.join(h.ws, 'pages.json'), 'utf8'), '{ not json');
});

test('--basic: a 404, a non-HTML answer, a redirect and a network failure are reported per URL and never submitted; the good URL still is', async (t) => {
  const missing = `${ORIGIN}/gone`;
  const json = `${ORIGIN}/api/status`;
  const moved = `${ORIGIN}/old-pricing`;
  const down = `${ORIGIN}/down`;
  const h = await basicSetup(t, {
    site: basicSite({
      [missing]: { status: 404, body: '<html><body>Not found</body></html>' },
      [json]: { status: 200, content_type: 'application/json', body: '{"ok":true}' },
      [moved]: { status: 301, location: PRICING_PAGE.url, body: '' },
      [down]: { throws: true },
    }),
  });

  const result = await publishBasic(h, [HOME_PAGE.url, missing, json, moved, down]);

  assert.equal(result.status, 'ok');
  const posts = indexNowPosts(h);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].json.urlList, [HOME_PAGE.url]);
  assert.deepEqual(inspectCalls(h).map((r) => r.json.inspectionUrl), [HOME_PAGE.url]);
  assert.deepEqual(engineKeys(await readCache(h)).filter((k) => !k.includes(`|${HOME_PAGE.url}|`)), []);

  const report = await readFile(result.reportPath, 'utf8');
  assert.equal(stateCell(report, HOME_PAGE.url), RU.submitted);
  assert.equal(stateCell(report, missing), 'отвечает 404 вместо 200');
  assert.equal(stateCell(report, json), 'отдаёт не HTML: application/json');
  assert.equal(stateCell(report, moved), `переадресует на ${PRICING_PAGE.url}`);
  assert.equal(stateCell(report, down), 'не отвечает: ошибка сети');
  const propose = lineStartingWith(report, RU.propose);
  for (const url of [missing, json, moved, down]) assert.ok(propose.includes(url), `${url} in the propose line`);
});

test('--basic without Search Console: not an error, the need line names it, IndexNow still goes, and the log says the sitemap was not sent', async (t) => {
  const h = await basicSetup(t, { adc: false });

  const result = await publishBasic(h);

  assert.equal(result.status, 'ok');
  assert.equal(sitemapPuts(h).length, 0);
  assert.equal(inspectCalls(h).length, 0);
  assert.equal(indexNowPosts(h).length, 1);
  const report = await readFile(result.reportPath, 'utf8');
  assert.match(lineStartingWith(report, RU.need), /Search Console/);
  const log = (await basicLog(h)).at(-1);
  assert.equal(log.includes('sitemap отправлен'), false, log);
  assert.match(log, /Search Console не подключён/);
});

test('--basic skips IndexNow when the product already pings, and needs the key file live otherwise', async (t) => {
  const pings = await basicSetup(t, { config: BASIC_CONFIG({ indexnow: { key: KEY, product_pings: true } }) });
  await publishBasic(pings);
  assert.equal(indexNowPosts(pings).length, 0);
  assert.equal(pageFetches(pings, KEY_URL).length, 0);
  assert.match((await basicLog(pings)).at(-1), /быстрая отправка в поиск не сделана — сайт отправляет страницы сам/);

  const noKeyFile = await basicSetup(t, { site: basicSite({ [KEY_URL]: { status: 404, content_type: 'text/plain', body: 'nope' } }) });
  await publishBasic(noKeyFile);
  assert.equal(indexNowPosts(noKeyFile).length, 0);
  assert.match((await basicLog(noKeyFile)).at(-1), /быстрая отправка в поиск не сделана — файл-ключ не найден на сайте/);
  assert.equal(sitemapPuts(noKeyFile).length, 1, 'Search Console still gets the sitemap');

  // Neither Search Console nor IndexNow: the page is live, not submitted, and the row says why.
  const neither = await basicSetup(t, { adc: false, site: basicSite({ [KEY_URL]: { status: 404, content_type: 'text/plain', body: 'nope' } }) });
  const result = await publishBasic(neither);
  assert.equal(
    stateCell(await readFile(result.reportPath, 'utf8'), HOME_PAGE.url),
    'на сайте, не отправлено — Search Console не подключён, файл-ключ не найден на сайте',
  );
  // No key at all reads in the same words, and the whole report names no IndexNow.
  const noKey = await basicSetup(t, { config: BASIC_CONFIG({ indexnow: undefined }) });
  const report = await readFile((await publishBasic(noKey)).reportPath, 'utf8');
  assert.match(lineStartingWith(report, RU.happened), /быстрая отправка в поиск не сделана — на сайте нет файла-ключа/);
  assert.equal(report.includes('IndexNow'), false, report);
});

test('--basic: an IndexNow network failure is reported and the report, receipts and log are still written', async (t) => {
  const h = await basicSetup(t);
  h.fault = (url) => (url.endsWith('/indexnow') ? Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }) : null);

  const result = await publishBasic(h);

  assert.equal(result.status, 'error');
  const report = await readFile(result.reportPath, 'utf8');
  assert.match(lineStartingWith(report, RU.need), /быстрая отправка в поиск не сделана — ошибка сети — /);
  assert.equal(report.includes('IndexNow'), false, report);
  assert.equal(engineKeys(await readCache(h)).some((k) => k.startsWith('indexnow|')), false);
  assert.equal((await basicLog(h)).length, 1);
});

test('--basic: the log names why no sitemap went: none in robots.txt, or the named one does not load', async (t) => {
  const none = await basicSetup(t, { site: basicSite({ [`${ORIGIN}/robots.txt`]: { status: 200, content_type: 'text/plain', body: 'User-agent: *\nAllow: /\n' } }) });
  await publishBasic(none);
  assert.equal(sitemapPuts(none).length, 0);
  assert.match((await basicLog(none)).at(-1), /sitemap не отправлен — в robots\.txt нет sitemap/);

  const broken = await basicSetup(t, { site: basicSite({ [SITEMAP_URL]: { status: 500, content_type: 'text/html', body: 'oops' } }) });
  await publishBasic(broken);
  assert.equal(sitemapPuts(broken).length, 0);
  assert.match((await basicLog(broken)).at(-1), new RegExp(`sitemap не отправлен — не загружается ${SITEMAP_URL.replace(/[.]/g, '\\.')}`));
});

test('--basic: a Search Console failure is an error named in the need line; IndexNow still goes and the log says the sitemap was not sent', async (t) => {
  const h = await basicSetup(t);
  h.fault = (url) => (url.startsWith(`${h.srv.base}/webmasters/`) ? new TypeError('fetch failed') : null);

  const result = await publishBasic(h);

  assert.equal(result.status, 'error');
  assert.equal(lineStartingWith(await readFile(result.reportPath, 'utf8'), RU.need), `${RU.need}ошибка — GSC_NETWORK`);
  assert.equal(indexNowPosts(h).length, 1);
  const log = (await basicLog(h)).at(-1);
  assert.match(log, /sitemap не отправлен — ошибка — GSC_NETWORK/);
  assert.match(log, /быстрая отправка в поиск — отправлено 2/);
});

test('--basic in English: the head, the plain states and the log line', async (t) => {
  const h = await basicSetup(t, { config: BASIC_CONFIG({ ui_locale: 'en' }) });

  const result = await publishBasic(h);

  const report = await readFile(result.reportPath, 'utf8');
  assertHead(report, EN);
  for (const p of BASIC_PAGES) assert.equal(stateCell(report, p.url), EN.submitted);
  const log = (await basicLog(h)).at(-1);
  assert.match(log, /basic/);
  assert.match(log, /sitemap submitted: /);
  assert.match(log, /quick submission to search engines — sent 2/);
  assert.equal(log.includes('IndexNow'), false, log);
});

test('--basic refuses bad arguments with PUBLISH_BAD_ARGS before any network call or write', async (t) => {
  const many = Array.from({ length: 26 }, (_, i) => `${ORIGIN}/p/${i}`);
  const cases = [
    ['no url', { urls: [] }],
    ['urls missing', { urls: undefined }],
    ['26 urls', { urls: many }],
    ['http', { urls: [`http://${SITE}/pricing`] }],
    ['another origin', { urls: [HOME_PAGE.url, 'https://cards-example.com/pricing'] }],
    ['a subdomain', { urls: [`https://www.${SITE}/`] }],
    ['not a url', { urls: ['/pricing'] }],
    ['with the machine flow', { urls: [HOME_PAGE.url], url: HOME_PAGE.url }],
  ];
  for (const [name, args] of cases) {
    const h = await basicSetup(t);
    await assert.rejects(async () => publish(h, { basic: true, ...args }), (err) => {
      assert.equal(err.code, 'PUBLISH_BAD_ARGS', name);
      return true;
    }, name);
    assert.deepEqual(h.siteLog, [], name);
    assert.deepEqual(h.srv.requests, [], name);
    assert.deepEqual(h.execFake.calls, [], name);
    assert.equal(await exists(path.join(h.ws, 'reports')), false, name);
    assert.equal(await exists(path.join(h.ws, 'log.md')), false, name);
  }
  // 25 is the limit, not over it.
  const h = await basicSetup(t, { site: basicSite(Object.fromEntries(many.slice(0, 25).map((u) => [u, { status: 404, body: '' }]))) });
  await publishBasic(h, many.slice(0, 25));
});

test('the CLI exits 2 on --basic without --url, on an off-origin --url, and on several --url without --basic; it touches nothing', async (t) => {
  const home = await tempDir(t, 'seo-publish-basic-cli-');
  const emptyBin = await tempDir(t, 'seo-publish-basic-bin-');
  const ws = path.join(home, 'seo-machine', 'cards.test');
  await mkdir(ws, { recursive: true });
  await writeFile(path.join(ws, 'config.json'), JSON.stringify({ origin: 'https://cards.test', ui_locale: 'en', mode: 'basic' }));
  const env = { ...process.env, HOME: home, PATH: emptyBin };
  delete env.SEO_MACHINE_WORKSPACE;

  const cases = [
    ['--site', 'cards.test', '--basic'],
    ['--site', 'cards.test', '--basic', '--url', 'https://evil.test/x'],
    ['--site', 'cards.test', '--url', 'https://cards.test/a', '--url', 'https://cards.test/b'],
  ];
  for (const args of cases) {
    const { code, stderr } = await runCli(args, env);
    assert.equal(code, 2, `${args.join(' ')}: ${stderr}`);
    assert.match(stderr, /--basic|--url/, args.join(' '));
  }
  assert.equal(await exists(path.join(ws, 'reports')), false);
  assert.equal(await exists(path.join(ws, 'log.md')), false);
});

// ─── Fix round: volatile bodies, per-page inspection errors, URL forms, plain words ───

test('item 1 · --basic: a body that differs only by a nonce, a CSRF token or a comment sends no new IndexNow POST and keeps the receipt keys', async (t) => {
  const volatile = (n) => HOME_PAGE.html
    .replace('</head>', `<meta name="csrf-token" content="tok-${n}"><script nonce="n${n}">window.__t=${n}</script><style>/*${n}*/</style></head>`)
    .replace('</body>', `<!-- rendered ${n} --></body>`);
  const h = await basicSetup(t, { site: basicSite({ [HOME_PAGE.url]: { status: 200, body: volatile(1) } }) });
  await publishBasic(h, [HOME_PAGE.url]);
  const keys = engineKeys(await readCache(h));

  h.site = basicSite({ [HOME_PAGE.url]: { status: 200, body: volatile(2) } });
  await publishBasic(h, [HOME_PAGE.url]);

  assert.equal(indexNowPosts(h).length, 1, 'no second POST for a nonce-only change');
  assert.deepEqual(engineKeys(await readCache(h)), keys);
});

test('item 1 · --basic: a changed title, description, canonical or h1 is a new version; the keys are a 64-hex hash per engine and page', async (t) => {
  const changes = [
    ['title', (html) => html.replace('<title>Example Cards — карточки из уроков</title>', '<title>Example Cards — новые карточки</title>')],
    ['description', (html) => html.replace('</head>', '<meta name="description" content="Карточки за минуту."></head>')],
    ['canonical', (html) => html.replace(`href="${ORIGIN}/"`, `href="${ORIGIN}/?ref=a"`)],
    ['h1', (html) => html.replace('<h1>Example Cards</h1>', '<h1>Example Cards Pro</h1>')],
  ];
  for (const [name, change] of changes) {
    const h = await basicSetup(t);
    await publishBasic(h, [HOME_PAGE.url]);
    for (const k of engineKeys(await readCache(h))) assert.match(k, new RegExp(`^(gsc|indexnow)\\|${HOME_PAGE.url.replace(/[.]/g, '\\.')}\\|[0-9a-f]{64}$`), name);
    h.site = basicSite({ [HOME_PAGE.url]: { status: 200, body: change(HOME_PAGE.html) } });
    await publishBasic(h, [HOME_PAGE.url]);
    assert.equal(indexNowPosts(h).length, 2, `${name}: a new POST`);
  }
});

test('item 2 · --basic: a 403 on URL 3 of 5 is recorded on its row and URLs 4 and 5 are still inspected', async (t) => {
  const urls = [1, 2, 3, 4, 5].map((i) => `${ORIGIN}/p${i}`);
  const page = (u) => `<!doctype html><html><head><title>${u}</title></head><body><h1>${u}</h1></body></html>`;
  const h = await basicSetup(t, { site: basicSite(Object.fromEntries(urls.map((u) => [u, { status: 200, body: page(u) }]))) });
  h.inspectStatus = { [urls[2]]: 403 };

  const result = await publishBasic(h, urls);

  assert.deepEqual(inspectCalls(h).map((r) => r.json.inspectionUrl), urls);
  const report = await readFile(result.reportPath, 'utf8');
  assert.match(tableLine(report, urls[2]), /GSC_HTTP_403/);
  for (const u of [urls[0], urls[1], urls[3], urls[4]]) assert.equal(tableLine(report, u).includes('GSC_HTTP_'), false, u);
  assert.match((await basicLog(h)).at(-1), /проверено в Search Console 4/);
});

test('item 2 · --basic: a 429 on URL 2 stays run-level: inspection stops, the need line names it and the run is an error', async (t) => {
  const urls = [1, 2, 3].map((i) => `${ORIGIN}/q${i}`);
  const page = (u) => `<!doctype html><html><head><title>${u}</title></head><body><h1>${u}</h1></body></html>`;
  const h = await basicSetup(t, { site: basicSite(Object.fromEntries(urls.map((u) => [u, { status: 200, body: page(u) }]))) });
  h.inspectStatus = { [urls[1]]: 429 };

  const result = await publishBasic(h, urls);

  assert.equal(result.status, 'error');
  assert.equal(inspectCalls(h).some((r) => r.json.inspectionUrl === urls[2]), false, 'URL 3 is never inspected');
  assert.match(lineStartingWith(await readFile(result.reportPath, 'utf8'), RU.need), /GSC_HTTP_429/);
});

test('item 2 · the machine flow keeps run-level inspection errors: a 403 on the first live page ends inspection for the run', async (t) => {
  const h = await setup(t, { pages: [prRow(SER, 7), prRow(POR, 8)], site: siteScript([SER, POR]), git: gitScript([SER, POR]) });
  h.inspectStatus = { [SER.url]: 403, [POR.url]: 403 };

  const result = await publish(h);

  assert.equal(result.status, 'error');
  assert.equal(inspectCalls(h).length, 1);
  assert.match(lineStartingWith(await readFile(result.reportPath, 'utf8'), RU.need), /GSC_HTTP_403/);
});

test('a quota-project 403 stops the machine flow\'s inspection and the need line names the config.json fix', async (t) => {
  const h = await setup(t, { pages: [prRow(SER, 7), prRow(POR, 8)], site: siteScript([SER, POR]), git: gitScript([SER, POR]) });
  h.inspectStatus = { [SER.url]: 403, [POR.url]: 403 };
  h.inspectBody = { [SER.url]: QUOTA_PROJECT_403, [POR.url]: QUOTA_PROJECT_403 };

  const result = await publish(h);

  assert.equal(result.status, 'error');
  assert.equal(inspectCalls(h).length, 1);
  const need = lineStartingWith(await readFile(result.reportPath, 'utf8'), RU.need);
  assert.ok(
    need === `${RU.need}Google не принимает нынешний вход в Search Console без своего проекта Google Cloud. Проще всего войти заново через окно Google: открой сессию с агентом и скажи «подключи Search Console». Если хочешь оставить нынешний вход, агент запишет проект Google Cloud, где включён Search Console API`,
    need,
  );
});

test('--basic: a quota-project 403 is run-level and names the fix; a 403 for a URL outside the property stays on its row', async (t) => {
  const urls = [1, 2, 3].map((i) => `${ORIGIN}/r${i}`);
  const page = (u) => `<!doctype html><html><head><title>${u}</title></head><body><h1>${u}</h1></body></html>`;

  const quota = await basicSetup(t, { site: basicSite(Object.fromEntries(urls.map((u) => [u, { status: 200, body: page(u) }]))) });
  quota.inspectStatus = { [urls[1]]: 403 };
  quota.inspectBody = { [urls[1]]: QUOTA_PROJECT_403 };
  const stopped = await publishBasic(quota, urls);
  assert.equal(stopped.status, 'error');
  assert.equal(inspectCalls(quota).some((r) => r.json.inspectionUrl === urls[2]), false, 'URL 3 is never inspected');
  assert.match(lineStartingWith(await readFile(stopped.reportPath, 'utf8'), RU.need), /^\*\*Что нужно от тебя:\*\* Google не принимает нынешний вход в Search Console без своего проекта Google Cloud\. Проще всего войти заново через окно Google/);

  const outside = await basicSetup(t, { site: basicSite(Object.fromEntries(urls.map((u) => [u, { status: 200, body: page(u) }]))) });
  outside.inspectStatus = { [urls[1]]: 403 };
  outside.inspectBody = { [urls[1]]: INSPECT_OUTSIDE_PROPERTY_403 };
  const going = await publishBasic(outside, urls);
  assert.deepEqual(inspectCalls(outside).map((r) => r.json.inspectionUrl), urls);
  assert.match(tableLine(await readFile(going.reportPath, 'utf8'), urls[1]), /GSC_NO_ACCESS/);
});

test('--basic: a rate-limit 403 on URL 2 stops inspection like a 429 instead of going on to every URL', async (t) => {
  const urls = [1, 2, 3].map((i) => `${ORIGIN}/s${i}`);
  const page = (u) => `<!doctype html><html><head><title>${u}</title></head><body><h1>${u}</h1></body></html>`;
  const h = await basicSetup(t, { site: basicSite(Object.fromEntries(urls.map((u) => [u, { status: 200, body: page(u) }]))) });
  h.inspectStatus = { [urls[1]]: 403 };
  h.inspectBody = { [urls[1]]: RATE_LIMIT_403 };

  const result = await publishBasic(h, urls);

  assert.equal(result.status, 'error');
  assert.equal(inspectCalls(h).some((r) => r.json.inspectionUrl === urls[2]), false, 'URL 3 is never inspected');
  assert.match(lineStartingWith(await readFile(result.reportPath, 'utf8'), RU.need), /GSC_HTTP_429/);
});

test('item 3 · --basic drops fragments and duplicates: /x#a, /x#b, /x and /x again are one page, fetched and sent once', async (t) => {
  const h = await basicSetup(t);

  const result = await publishBasic(h, [`${PRICING_PAGE.url}#a`, `${PRICING_PAGE.url}#b`, PRICING_PAGE.url, PRICING_PAGE.url]);

  assert.equal(pageFetches(h, PRICING_PAGE.url).length, 1);
  assert.deepEqual(indexNowPosts(h)[0].json.urlList, [PRICING_PAGE.url]);
  const rows = (await readFile(result.reportPath, 'utf8')).split('\n').filter((l) => l.startsWith(`| ${ORIGIN}`));
  assert.deepEqual(rows.map((l) => l.split(' | ')[0].slice(2)), [PRICING_PAGE.url]);
});

test('item 7 · --basic: an uppercase host, an explicit :443 and a trailing dot are the same page on the origin', async (t) => {
  const h = await basicSetup(t);

  await publishBasic(h, ['https://CARDS.EXAMPLE.COM/pricing', `https://${SITE}:443/pricing`, `https://${SITE}./pricing`, PRICING_PAGE.url]);

  assert.equal(pageFetches(h, PRICING_PAGE.url).length, 1);
  assert.deepEqual(indexNowPosts(h)[0].json.urlList, [PRICING_PAGE.url]);
});

test('item 4 · --basic refuses a URL with a user name or password and never echoes them', async (t) => {
  for (const u of [`https://user:s3cret-pw@${SITE}/pricing`, 'https://admin:hunter2@evil.example/x', `https://token-abc@${SITE}/`]) {
    const h = await basicSetup(t);
    await assert.rejects(async () => publishBasic(h, [u]), (err) => {
      assert.equal(err.code, 'PUBLISH_BAD_ARGS', u);
      for (const secret of ['s3cret-pw', 'hunter2', 'token-abc', 'user:', 'admin:']) assert.equal(err.message.includes(secret), false, `${u}: ${err.message}`);
      return true;
    });
    assert.deepEqual(h.siteLog, [], u);
    assert.equal(await exists(path.join(h.ws, 'reports')), false, u);
  }
});

test('item 5 · the machine flow also writes the receipts when a step after the sitemap PUT throws', async (t) => {
  const h = await setup(t, { pages: [prRow(SER)], site: siteScript([SER]), git: gitScript([SER]) });
  h.fault = (url) => (url.endsWith('/indexnow') ? new Error('a bug, not the network') : null);

  await assert.rejects(async () => publish(h), /a bug, not the network/);
  assert.equal(sitemapPuts(h).length, 1);
  assert.ok(`sitemap|${SITEMAP_URL}` in (await readCache(h)), 'the sitemap receipt survived the crash');

  h.fault = null;
  await publish(h);
  assert.equal(sitemapPuts(h).length, 1, 'no second sitemap PUT');
});

test('item 5 · --basic: a corrupt inventory.json reads as empty and IndexNow still goes', async (t) => {
  const h = await basicSetup(t);
  await writeFile(path.join(h.ws, 'inventory.json'), '{ broken');

  const result = await publishBasic(h);

  assert.equal(result.status, 'ok');
  assert.equal(indexNowPosts(h).length, 1);
});

test('item 5 · --basic: a crash after the sitemap PUT still writes the receipts, so the next run sends the sitemap no more', async (t) => {
  const h = await basicSetup(t);
  h.fault = (url) => (url.endsWith('/indexnow') ? new Error('a bug, not the network') : null);

  await assert.rejects(async () => publishBasic(h), /a bug, not the network/);
  assert.equal(sitemapPuts(h).length, 1);
  assert.ok(`sitemap|${SITEMAP_URL}` in (await readCache(h)), 'the sitemap receipt survived the crash');

  h.fault = null;
  await publishBasic(h);
  assert.equal(sitemapPuts(h).length, 1, 'no second sitemap PUT');
});

test('item 7 · --basic: a redirect off the origin is a «переадресует на …» row and is never requested', async (t) => {
  const moved = `${ORIGIN}/moved-away`;
  const target = 'https://elsewhere.example/pricing';
  const h = await basicSetup(t, { site: basicSite({ [moved]: { status: 301, location: target, body: '' } }) });

  const result = await publishBasic(h, [HOME_PAGE.url, moved]);

  assert.equal(stateCell(await readFile(result.reportPath, 'utf8'), moved), `переадресует на ${target}`);
  assert.equal(h.siteLog.some((e) => e.url === target), false);
});

test('item 8 · describeFetchProblem says each failure in plain words, in Russian and English', async () => {
  const { describeFetchProblem } = await import('../scripts/publish.mjs');
  const url = `${ORIGIN}/x`;
  const ok = (extra) => ({ outcome: 'ok', final_url: url, status: 200, content_type: 'text/html', ...extra });
  const refused = (code, p, detail = null) => ({ outcome: 'refused', code, path: p, detail });
  const cases = [
    [refused('IO', '/transport', 'connect ECONNRESET'), 'не отвечает: ошибка сети', 'no answer: network error'],
    [refused('TIMEOUT', '/timeout'), 'не ответил вовремя', 'did not answer in time'],
    [refused('LIMIT', '/redirects', 'more than 5 redirects'), 'слишком много переадресаций', 'too many redirects'],
    [refused('POLICY', '/url/host'), 'адрес закрыт правилами загрузки', 'the address is blocked by the fetch rules'],
    [refused('POLICY', '/redirect/origin', 'https://elsewhere.example/'), 'переадресует на https://elsewhere.example/', 'redirects to https://elsewhere.example/'],
    [ok({ status: 404 }), 'отвечает 404 вместо 200', 'answers 404 instead of 200'],
    [ok({ content_type: 'application/json' }), 'отдаёт не HTML: application/json', 'serves no HTML: application/json'],
    [ok({ content_type: null }), 'отдаёт не HTML: тип не указан', 'serves no HTML: no content type'],
    [ok({ final_url: `${ORIGIN}/y` }), `переадресует на ${ORIGIN}/y`, `redirects to ${ORIGIN}/y`],
    [ok(), null, null],
  ];
  for (const [res, ru, en] of cases) {
    assert.equal(describeFetchProblem(res, url, 'ru'), ru, JSON.stringify(res));
    assert.equal(describeFetchProblem(res, url, 'en'), en, JSON.stringify(res));
  }
});

test('item 8 · --basic with no page answering 200 is an error run, so the CLI exits non-zero', async (t) => {
  const gone = `${ORIGIN}/gone`;
  const h = await basicSetup(t, { site: basicSite({ [gone]: { status: 404, body: 'no' } }) });

  const result = await publishBasic(h, [gone]);

  assert.equal(result.status, 'error');
  assert.equal(stateCell(await readFile(result.reportPath, 'utf8'), gone), 'отвечает 404 вместо 200');
  assert.equal(indexNowPosts(h).length, 0);
});

// ─── A site that limits requests (notes 6) ───
//
// A 429 waits out retry-after once (a minute with no header) through the injected
// sleep, then asks again; a second 429 means the site limits us for now: nothing more
// is requested, the page says so in words, and the run is not an error.

const TOO_MANY = { status: 429, body: 'Too Many Requests' };

test('--basic: a page answering 429 twice names the limit, the next URL is never requested, and the run is not an error', async (t) => {
  const h = await basicSetup(t, { site: basicSite({ [HOME_PAGE.url]: TOO_MANY }) });

  const result = await publishBasic(h);

  assert.notEqual(result.status, 'error');
  assert.deepEqual(pageFetches(h, HOME_PAGE.url).map((e) => e.at), [0, 60000], 'one retry after the window');
  assert.equal(pageFetches(h, PRICING_PAGE.url).length, 0, 'nothing is requested once the site limits us');
  const report = await readFile(result.reportPath, 'utf8');
  assert.equal(stateCell(report, HOME_PAGE.url), 'сайт временно ограничил запросы, повторю на следующем запуске');
  assert.equal(indexNowPosts(h).length, 0);
  const { describeFetchProblem } = await import('../scripts/publish.mjs');
  assert.equal(describeFetchProblem({ outcome: 'refused', code: 'RATE_LIMITED', path: '/rate-limit', detail: null }, HOME_PAGE.url, 'en'),
    'the site limited requests for a while; I will try again on the next run');
});

test('the live check: a merged page answering 429 twice is asked twice, a minute apart, and stays merged with status missing', async (t) => {
  const page = article('limited-page');
  const h = await setup(t, {
    pages: [prRow(page)],
    site: siteScript([page], { [page.url]: TOO_MANY }),
    git: gitScript([page]),
  });

  const result = await publish(h);

  assert.deepEqual(pageFetches(h, page.url).map((e) => e.at), [0, 60000]);
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.state, 'merged');
  assert.deepEqual(row.live_check.missing, ['status']);
  assert.equal(row.live_check.limited, true);
  // The report names the limit, never «нет ответа», and proposes no deploy check.
  const report = await readFile(result.reportPath, 'utf8');
  assert.equal(stateCell(report, page.url), 'смержено, на сайте ещё не проверено — сайт временно ограничил запросы, повторю на следующем запуске');
  assert.equal(report.includes('нет ответа'), false);
  assert.equal(lineStartingWith(report, RU.propose), `${RU.propose}пока ничего`);
});

test('robots.txt, the sitemaps and the IndexNow key file share the live check\'s pace: a 429 after the one the live check waited out stops them all', async (t) => {
  const page = article('shared-limit');
  const h = await setup(t, {
    pages: [prRow(page)],
    site: siteScript([page], {
      [page.url]: [TOO_MANY, { status: 200, body: page.html }],
      [`${ORIGIN}/robots.txt`]: TOO_MANY,
    }),
    git: gitScript([page]),
  });

  const result = await publish(h);

  assert.equal(rowFor(await pagesOf(h), page.url).state, 'live');
  assert.deepEqual(h.sleeps.filter((ms) => ms === 60000), [60000], 'the run waits out one 429, the live check\'s');
  assert.equal(pageFetches(h, `${ORIGIN}/robots.txt`).length, 1, 'robots.txt is asked once');
  assert.equal(pageFetches(h, SITEMAP_URL).length, 0, 'no sitemap is requested after the limit');
  assert.equal(pageFetches(h, KEY_URL).length, 0, 'no key file is requested after the limit');
  assert.equal(indexNowPosts(h).length, 0);
  const report = await readFile(result.reportPath, 'utf8');
  assert.match(lineStartingWith(report, RU.need), /сайт временно ограничил запросы, повторю на следующем запуске/);
});

test('--basic: robots.txt limited after the pages were read: the sitemap and IndexNow parts name the limit', async (t) => {
  const h = await basicSetup(t, { site: basicSite({ [`${ORIGIN}/robots.txt`]: TOO_MANY }) });

  const result = await publishBasic(h);

  assert.notEqual(result.status, 'error');
  assert.equal(pageFetches(h, KEY_URL).length, 0);
  const happened = lineStartingWith(await readFile(result.reportPath, 'utf8'), RU.happened);
  assert.match(happened, /sitemap не отправлен — сайт временно ограничил запросы, повторю на следующем запуске/);
  assert.match(happened, /быстрая отправка в поиск не сделана — сайт временно ограничил запросы, повторю на следующем запуске/);
});

// ─── The suite never left the machine ───

test('the suite never reached the live fetch', () => {
  assert.equal(trappedFetchCalls, 0);
});


// ─── PR comments become revisions ───

const MARKER = '<!-- seo-machine -->';
const OWNER_COMMENT = { id: 'IC_1', author: { login: 'ana' }, authorAssociation: 'OWNER', body: 'Please add a section about Kindle.', createdAt: '2026-10-12T08:00:00Z', url: `${EX_PR(41)}#issuecomment-1` };
const AGENT_REPLY = { id: 'IC_2', author: { login: 'ana' }, authorAssociation: 'OWNER', body: `I added the Kindle section.\n\n${MARKER}`, createdAt: '2026-10-12T09:00:00Z', url: `${EX_PR(41)}#issuecomment-2` };
const REVIEW = { id: 'PRR_1', author: { login: 'bo' }, authorAssociation: 'MEMBER', body: 'The second table is wrong.', submittedAt: '2026-10-12T08:30:00Z', state: 'COMMENTED' };
const EMPTY_APPROVAL = { id: 'PRR_2', author: { login: 'bo' }, authorAssociation: 'MEMBER', body: '', submittedAt: '2026-10-12T08:40:00Z', state: 'APPROVED' };
const INLINE = { id: 9, node_id: 'PRRC_9', user: { login: 'bo' }, author_association: 'COLLABORATOR', body: 'Typo: "teh".', created_at: '2026-10-12T08:45:00Z', html_url: `${EX_PR(41)}#discussion_r9`, path: 'content/guides/x.md', line: 7 };

const openWithComments = (extra = {}) => ({
  [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, comments: [OWNER_COMMENT, AGENT_REPLY], reviews: [REVIEW, EMPTY_APPROVAL], ...extra },
  api: { 'repos/acme/web/pulls/41/comments': [INLINE] },
});

test('a new comment on an open PR marks the page revise with its text, author and URL; the agent\'s own reply and an empty approval are skipped', async (t) => {
  const page = exPage('commented-page');
  const heads = { [page.slug]: headOf(page.slug) };
  const h = await exSetup(t, {
    pages: [exRow(page, 41, { head: heads[page.slug], update: true, comments_seen_ids: [] })],
    site: exSite([page]),
    git: updateGit([page], heads),
    gh: openWithComments(),
  });

  const result = await publish(h);

  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.state, 'pr');
  assert.deepEqual(row.revise, [
    { at: '2026-10-12T08:00:00Z', author: 'ana', body: 'Please add a section about Kindle.', url: `${EX_PR(41)}#issuecomment-1` },
    { at: '2026-10-12T08:30:00Z', author: 'bo', body: 'The second table is wrong.', url: EX_PR(41) },
    { at: '2026-10-12T08:45:00Z', author: 'bo', body: 'Typo: "teh".', url: `${EX_PR(41)}#discussion_r9`, path: 'content/guides/x.md', line: 7 },
  ]);
  assert.deepEqual([...row.comments_seen_ids].sort(), ['IC_1', 'IC_2', 'PRRC_9', 'PRR_1', 'PRR_2'].sort(), 'every comment read is remembered by id');
  assert.equal(row.revise_head, heads[page.slug], 'the head before the revision is kept, so reply can tell nothing was pushed');
  assert.ok(ghCalls(h).some((a) => a[0] === 'api' && a.includes('--paginate') && a.some((x) => x.startsWith('repos/acme/web/pulls/41/comments'))), 'review comments are read, every page');
  assert.ok(result.reportPath, 'a new comment is news: the pass writes a report');
  assert.match(await reportOf(result), /#41/);
  assert.match(await reportOf(result), /^\*\*What happened:\*\* New comments on 1 PR; 1 page waits for your OK\.$/m);

  // The next pass reads the same comments: nothing is added twice.
  const again = await publish(h);
  assert.equal(rowFor(await pagesOf(h), page.url).revise.length, 3);
  assert.equal(again.reportPath, null);
});

test('only comments the last pass did not see are added, and none written by the agent', async (t) => {
  const page = exPage('replied-page');
  const heads = { [page.slug]: headOf(page.slug) };
  const later = { id: 'IC_3', author: { login: 'ana' }, authorAssociation: 'OWNER', body: 'Also shorten the intro.', createdAt: '2026-10-12T10:00:00Z', url: `${EX_PR(41)}#issuecomment-3` };
  const h = await exSetup(t, {
    pages: [exRow(page, 41, { head: heads[page.slug], update: true, comments_seen_ids: ['IC_1', 'IC_2', 'PRR_1', 'PRRC_9'] })],
    site: exSite([page]),
    git: updateGit([page], heads),
    gh: openWithComments({ comments: [OWNER_COMMENT, AGENT_REPLY, later], reviews: [REVIEW] }),
  });

  await publish(h);

  const row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(row.revise, [{ at: '2026-10-12T10:00:00Z', author: 'ana', body: 'Also shorten the intro.', url: `${EX_PR(41)}#issuecomment-3` }]);
  assert.deepEqual(row.comments_seen_ids, ['IC_1', 'IC_2', 'PRR_1', 'PRRC_9', 'IC_3']);
});

// One open PR, one pass: what the row's revise list holds afterwards.
async function reviseAfter(t, slug, gh, rowExtra = { comments_seen_ids: [] }) {
  const page = exPage(slug);
  const heads = { [page.slug]: headOf(page.slug) };
  const h = await exSetup(t, {
    pages: [exRow(page, 41, { head: heads[page.slug], update: true, ...rowExtra })],
    site: exSite([page]),
    git: updateGit([page], heads),
    gh,
  });
  const result = await publish(h);
  return { h, page, result, row: rowFor(await pagesOf(h), page.url) };
}

test('a bot\'s comment and an outside contributor\'s comment are no revision; neither is an approval that asks for nothing', async (t) => {
  const bot = { id: 'IC_7', author: { login: 'vercel[bot]' }, authorAssociation: 'NONE', body: 'Deployment preview ready: https://x.vercel.app', createdAt: '2026-10-12T08:00:00Z', url: `${EX_PR(41)}#issuecomment-7` };
  const botMember = { id: 'IC_8', author: { login: 'coderabbitai[bot]' }, authorAssociation: 'MEMBER', body: 'Consider rewording the intro.', createdAt: '2026-10-12T08:01:00Z', url: `${EX_PR(41)}#issuecomment-8` };
  const outsider = { id: 'IC_9', author: { login: 'drive-by' }, authorAssociation: 'CONTRIBUTOR', body: 'Please link my site here.', createdAt: '2026-10-12T08:02:00Z', url: `${EX_PR(41)}#issuecomment-9` };
  const botLine = { id: 10, node_id: 'PRRC_10', user: { login: 'netlify', type: 'Bot' }, author_association: 'OWNER', body: 'Build failed.', created_at: '2026-10-12T08:03:00Z', html_url: `${EX_PR(41)}#discussion_r10` };
  const approvals = ['', 'LGTM', 'lgtm 👍', '👍', '+1, thanks!', 'Отлично, спасибо'].map((body, i) => ({ id: `PRR_A${i}`, author: { login: 'ana' }, authorAssociation: 'OWNER', body, submittedAt: `2026-10-12T08:1${i}:00Z`, state: 'APPROVED' }));
  const { row, result } = await reviseAfter(t, 'ignored-comments', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, comments: [bot, botMember, outsider], reviews: approvals },
    api: { 'repos/acme/web/pulls/41/comments': [botLine] },
  });
  assert.equal(row.revise, undefined, JSON.stringify(row.revise));
  assert.equal(result.reportPath, null, 'nothing a person with a say asked: no news');
  assert.ok(row.comments_seen_ids.includes('IC_9'), 'ignored comments are still remembered');

  // One word past the approval makes it a request.
  const asked = await reviseAfter(t, 'approval-with-ask', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, comments: [], reviews: [{ ...approvals[1], body: 'LGTM, but fix the title' }] },
    api: { 'repos/acme/web/pulls/41/comments': [] },
  });
  assert.deepEqual(asked.row.revise?.map((c) => c.body), ['LGTM, but fix the title']);
});

test('the owner\'s «ок» and an APPROVED review are recorded as approved with the head they were given on, and ask for no revision', async (t) => {
  const HEAD_NOW = 'c'.repeat(40);
  const ok = { id: 'IC_30', author: { login: 'ana' }, authorAssociation: 'OWNER', body: 'ок', createdAt: '2026-10-12T08:00:00Z', url: `${EX_PR(41)}#issuecomment-30` };
  // The machine pushed HEAD_NOW before the comment, so the comment's OK stands for it.
  const bound = { comments_seen_ids: [], head: HEAD_NOW, pushed_at: '2026-10-11T08:00:00Z' };
  const { row, result } = await reviseAfter(t, 'owner-ok', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, headRefOid: HEAD_NOW, comments: [ok], reviews: [] },
    api: { 'repos/acme/web/pulls/41/comments': [] },
  }, bound);
  assert.deepEqual(row.approved, { by: 'ana', at: '2026-10-12T08:00:00Z', url: `${EX_PR(41)}#issuecomment-30`, head: HEAD_NOW });
  assert.equal(row.revise, undefined);
  assert.equal(row.state, 'pr', 'an OK merges nothing by itself');
  assert.equal(result.reportPath, null, 'no owner-facing copy about the OK yet');

  // An APPROVED review with an empty body carries the commit it was given on; «мержи» and
  // «Всё ок!» are OKs too, and an outside contributor's «ок» is none.
  const review = { id: 'PRR_31', author: { login: 'bo' }, authorAssociation: 'MEMBER', body: '', submittedAt: '2026-10-12T09:00:00Z', state: 'APPROVED', commit: { oid: 'd'.repeat(40) } };
  const approvedReview = await reviseAfter(t, 'approved-review', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, headRefOid: HEAD_NOW, comments: [ok], reviews: [review] },
    api: { 'repos/acme/web/pulls/41/comments': [] },
  });
  assert.deepEqual(approvedReview.row.approved, { by: 'bo', at: '2026-10-12T09:00:00Z', url: EX_PR(41), head: 'd'.repeat(40) });
  for (const body of ['мержи', 'Всё ок!', 'LGTM', '👍']) {
    const r = await reviseAfter(t, `ok-word-${body.length}-${body.codePointAt(0)}`, {
      [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, headRefOid: HEAD_NOW, comments: [{ ...ok, body }], reviews: [] },
      api: { 'repos/acme/web/pulls/41/comments': [] },
    }, bound);
    assert.equal(r.row.approved?.by, 'ana', body);
    assert.equal(r.row.revise, undefined, body);
  }
  const outsider = await reviseAfter(t, 'outsider-ok', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, headRefOid: HEAD_NOW, comments: [{ ...ok, authorAssociation: 'CONTRIBUTOR' }], reviews: [] },
    api: { 'repos/acme/web/pulls/41/comments': [] },
  });
  assert.equal(outsider.row.approved, undefined);
  // «ок, но поправь заголовок» asks for a change: a revision, no OK.
  const asks = await reviseAfter(t, 'ok-with-ask', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, headRefOid: HEAD_NOW, comments: [{ ...ok, body: 'ок, но поправь заголовок' }], reviews: [] },
    api: { 'repos/acme/web/pulls/41/comments': [] },
  });
  assert.equal(asks.row.approved, undefined);
  assert.deepEqual(asks.row.revise?.map((c) => c.body), ['ок, но поправь заголовок']);
});

test('a later push leaves the recorded OK as it was, for the merge stage to compare heads', async (t) => {
  const old = { by: 'ana', at: '2026-10-11T08:00:00Z', url: `${EX_PR(41)}#issuecomment-30`, head: 'c'.repeat(40) };
  const { row } = await reviseAfter(t, 'stale-ok', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, headRefOid: 'e'.repeat(40), comments: [], reviews: [] },
    api: { 'repos/acme/web/pulls/41/comments': [] },
  }, { comments_seen_ids: ['IC_30'], approved: old });
  assert.deepEqual(row.approved, old);
});

test('line comments from a review submitted after the last pass are new even though they were written before it', async (t) => {
  // The pass at 09:00 saw IC_1; the review's line comments were drafted at 08:45 and submitted at 09:30.
  const lateLine = { ...INLINE, id: 11, node_id: 'PRRC_11', created_at: '2026-10-12T08:45:00Z', html_url: `${EX_PR(41)}#discussion_r11` };
  const sameSecond = { ...OWNER_COMMENT, id: 'IC_12', body: 'And the H2.', url: `${EX_PR(41)}#issuecomment-12` };
  const { row } = await reviseAfter(t, 'late-review', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, comments: [OWNER_COMMENT, sameSecond], reviews: [] },
    api: { 'repos/acme/web/pulls/41/comments': [lateLine] },
  }, { comments_seen_ids: ['IC_1'] });
  assert.deepEqual(row.revise.map((c) => c.url), [`${EX_PR(41)}#issuecomment-12`, `${EX_PR(41)}#discussion_r11`]);
});

test('when the line comments cannot be read, nothing is added and the seen set stays as it was', async (t) => {
  const { row, h } = await reviseAfter(t, 'inline-fails', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, comments: [OWNER_COMMENT], reviews: [] },
    api: {},
  }, { comments_seen_ids: ['IC_0'] });
  assert.equal(row.revise, undefined);
  assert.deepEqual(row.comments_seen_ids, ['IC_0']);
  assert.ok(ghCalls(h).some((a) => a[0] === 'api'), 'the line comments were asked for');
});

test('a row from before the seen set takes today\'s comments as seen and asks for no revision; a later comment is new', async (t) => {
  const page = exPage('upgraded-row');
  const heads = { [page.slug]: headOf(page.slug) };
  const gh = openWithComments();
  const h = await exSetup(t, {
    pages: [exRow(page, 41, { head: heads[page.slug], update: true, opened_at: '2026-10-11T08:00:00Z' })],
    site: exSite([page]),
    git: updateGit([page], heads),
    gh,
  });
  const first = await publish(h);
  let row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.revise, undefined, 'the old thread is not replayed');
  assert.deepEqual([...row.comments_seen_ids].sort(), ['IC_1', 'IC_2', 'PRRC_9', 'PRR_1', 'PRR_2'].sort());
  assert.equal(first.reportPath, null);

  gh[EX_PR(41)].comments.push({ ...OWNER_COMMENT, id: 'IC_20', body: 'One more thing: the title.', createdAt: '2026-10-13T08:00:00Z' });
  await publish(h);
  row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(row.revise?.map((c) => c.body), ['One more thing: the title.']);
});

test('line comments on two pages of the API are all read', async (t) => {
  const second = { ...INLINE, id: 12, node_id: 'PRRC_12', body: 'Second page comment.', created_at: '2026-10-12T08:50:00Z', html_url: `${EX_PR(41)}#discussion_r12` };
  const { row } = await reviseAfter(t, 'two-pages', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, comments: [], reviews: [] },
    api: { 'repos/acme/web/pulls/41/comments': { pages: [[INLINE], [second]] } },
  });
  assert.deepEqual(row.revise.map((c) => c.body), ['Typo: "teh".', 'Second page comment.']);
});

test('a reopened PR drops the reason recorded when it was closed', async (t) => {
  const { row } = await reviseAfter(t, 'reopened', {
    [EX_PR(41)]: { state: 'OPEN', mergeCommit: null, mergedAt: null, comments: [], reviews: [] },
    api: { 'repos/acme/web/pulls/41/comments': [] },
  }, { comments_seen_ids: [], pr_closed: '2026-10-10T08:00:00Z', pr_checked: '2026-10-10T08:00:00Z', pr_closed_reason: { author: 'ana', body: 'Not now.', url: EX_PR(41) } });
  assert.equal(row.pr_closed, undefined);
  assert.equal(row.pr_closed_reason, undefined);
});

test('a PR closed without merge records the last comment by someone other than the agent as the reason and quotes it in the question', async (t) => {
  for (const locale of ['en', 'ru']) {
    const page = exPage(`closed-with-reason-${locale}`);
    const heads = { [page.slug]: headOf(page.slug) };
    const reason = { id: 'IC_5', author: { login: 'ana' }, authorAssociation: 'OWNER', body: 'We do not support Kindle,\nso this page misleads.', createdAt: '2026-10-12T07:00:00Z', url: `${EX_PR(42)}#issuecomment-5` };
    const h = await exSetup(t, {
      cfg: { ui_locale: locale },
      pages: [exRow(page, 42, { head: heads[page.slug], update: true })],
      site: exSite([page]),
      git: updateGit([page], heads),
      gh: { [EX_PR(42)]: { state: 'CLOSED', mergeCommit: null, mergedAt: null, comments: [reason, { ...AGENT_REPLY, createdAt: '2026-10-12T07:30:00Z' }, { id: 'IC_6', author: { login: 'vercel[bot]' }, authorAssociation: 'NONE', body: 'Preview removed.', createdAt: '2026-10-12T07:40:00Z', url: `${EX_PR(42)}#issuecomment-6` }], reviews: [] }, api: { 'repos/acme/web/pulls/42/comments': [] } },
    });

    const result = await publish(h);

    const row = rowFor(await pagesOf(h), page.url);
    assert.deepEqual(row.pr_closed_reason, { author: 'ana', body: 'We do not support Kindle, so this page misleads.', url: `${EX_PR(42)}#issuecomment-5` }, locale);
    const need = lineStartingWith(await reportOf(result), locale === 'en' ? EN.need : RU.need);
    assert.ok(need.includes('We do not support Kindle, so this page misleads.'), need);
    assert.match(need, locale === 'en' ? /drop the page from the plan\?/i : /убрать страницу из плана\?/i);
    assert.equal(row.revise, undefined, `${locale}: a closed PR is not revised`);
  }
});


// ─── The agent merges after the owner's OK (product decision, 2026-11-30) ───

const GREEN_CHECKS = [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'StatusContext', context: 'Vercel', state: 'SUCCESS' }];
const OK_COMMENT = { id: 'IC_30', author: { login: 'ana' }, authorAssociation: 'OWNER', body: 'ок', createdAt: '2026-10-13T08:00:00Z', url: `${EX_PR(41)}#issuecomment-30` };
const AGENT_MERGED_AT = '2026-10-13T08:59:00Z';
// When the machine pushed the head the owner read: before every OK comment here.
const PUSHED_AT = '2026-10-11T08:00:00Z';

// One open PR for `page` at `head`, with what `gh pr view` shows the merge stage; `view` overrides it.
function mergeSetup(t, { slug, cfg = {}, row = {}, view = {}, comments = [OK_COMMENT], viewHead } = {}) {
  const page = exPage(slug);
  const head = headOf(page.slug);
  const entry = {
    state: 'OPEN', mergeCommit: null, mergedAt: null, comments, reviews: [],
    headRefName: `seo/${page.slug}`, headRefOid: viewHead ?? head, baseRefName: 'main', isCrossRepository: false, reviewDecision: '',
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    body: '**What this page is for:** …\n', statusCheckRollup: GREEN_CHECKS,
    afterMerge: { state: 'MERGED', mergeCommit: { oid: commitOf(page.slug) }, mergedAt: AGENT_MERGED_AT },
    ...view,
  };
  return exSetup(t, {
    cfg: { github_repo: 'acme/web', ...cfg },
    pages: [exRow(page, 41, { page_id: page.slug, head, update: true, comments_seen_ids: [], pushed_at: PUSHED_AT, ...row })],
    site: exSite([page]),
    git: updateGit([page], { [page.slug]: head }),
    gh: { [EX_PR(41)]: entry, api: { 'repos/acme/web/pulls/41/comments': [] } },
  }).then((h) => ({ h, page, head }));
}
const mergeCalls = (h) => ghCalls(h).filter((a) => a[0] === 'pr' && a[1] === 'merge');

test('the owner\'s «ок» on a green PR: the same pass merges it with --match-head-commit, finds the page live and submits it; the head says what was merged and when', async (t) => {
  const { h, page, head } = await mergeSetup(t, { slug: 'agent-merged' });

  const result = await publish(h);

  const calls = mergeCalls(h);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), ['pr', 'merge', '41']);
  assert.equal(calls[0][calls[0].indexOf('--repo') + 1], 'acme/web');
  assert.ok(calls[0].includes('--squash'));
  assert.equal(calls[0][calls[0].indexOf('--match-head-commit') + 1], head);
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.merged_by, 'agent');
  assert.equal(row.merge_sha, commitOf(page.slug));
  assert.deepEqual(row.merged, { commit: commitOf(page.slug), at: AGENT_MERGED_AT });
  assert.equal(row.state, 'live', 'the deploy check and the submission ran on the merged file');
  assert.ok(gitCalls(h).filter((a) => a[2] === 'fetch').length >= 2, 'the merge commit is fetched before its file is read');
  const md = await reportOf(result);
  assert.match(lineStartingWith(md, EN.happened), /^\*\*What happened:\*\* Merged PR #41 on October 13 after the OK from ana, 1 page went live/);
  assert.doesNotMatch(md, /1 page merged/, 'the merge is told once, with its PR and date');
  const log = logEntries(await readFile(path.join(h.ws, 'log.md'), 'utf8'));
  assert.ok(log.includes(`- 2026-10-13 09:00 UTC · publish · ${page.slug} · merged PR ${EX_PR(41)} after the OK from ana · ${commitOf(page.slug).slice(0, 7)}`), log.join('\n'));
});

test('in Russian the head says «Смержил PR #41 13 октября по «ок» от ana»; an OK given in a session reads «по «ок» в сессии»', async (t) => {
  const { h } = await mergeSetup(t, { slug: 'agent-merged-ru', cfg: { ui_locale: 'ru' } });
  assert.match(lineStartingWith(await reportOf(await publish(h)), RU.happened), /^\*\*Что произошло:\*\* Смержил PR #41 13 октября по «ок» от ana, 1 страница вышла на сайт/);

  const session = await mergeSetup(t, { slug: 'session-ok-ru', cfg: { ui_locale: 'ru' }, comments: [], row: { approved: { by: 'session', at: '2026-10-13T07:00:00Z', url: EX_PR(41), head: headOf('session-ok-ru') } } });
  assert.match(lineStartingWith(await reportOf(await publish(session.h)), RU.happened), /^\*\*Что произошло:\*\* Смержил PR #41 13 октября по «ок» в сессии/);
});

test('a push after the OK: no merge, and the owner is asked once for a new OK in plain words', async (t) => {
  const old = 'c'.repeat(40);
  const { h, page } = await mergeSetup(t, { slug: 'stale-ok-merge', comments: [], row: { approved: { by: 'ana', at: '2026-10-12T08:00:00Z', url: `${EX_PR(41)}#issuecomment-30`, head: old } } });

  const first = await publish(h);

  assert.deepEqual(mergeCalls(h), []);
  const need = lineStartingWith(await reportOf(first), EN.need);
  assert.equal(need, `${EN.need}PR #41 changed after the OK: read the page again and write “ok” in the PR, and I merge it myself`);
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.approved.head, old);
  assert.equal(row.state, 'pr');

  const again = await publish(h);
  assert.equal(again.reportPath, null, 'asked once: the same stale OK is not asked about again');
});

test('pending checks wait for the next run without a report; red checks hold with what the owner can do', async (t) => {
  const pending = await mergeSetup(t, { slug: 'checks-pending', view: { statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null }] } });
  const quiet = await publish(pending.h);
  assert.deepEqual(mergeCalls(pending.h), []);
  assert.equal(quiet.reportPath, null);
  const row = rowFor(await pagesOf(pending.h), pending.page.url);
  assert.equal(row.state, 'pr');
  assert.equal(row.merge_hold, undefined);

  for (const [locale, want] of [
    ['en', 'the checks on PR #41 failed, so I do not merge it: open a session with the agent and say “look into the checks on PR #41”'],
    ['ru', 'проверки в PR #41 не прошли, поэтому я его не мержу: открой сессию с агентом и скажи «разбери проверки в PR #41»'],
  ]) {
    const red = await mergeSetup(t, { slug: `checks-red-${locale}`, cfg: { ui_locale: locale }, view: { statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }] } });
    const result = await publish(red.h);
    assert.deepEqual(mergeCalls(red.h), []);
    assert.equal(lineStartingWith(await reportOf(result), locale === 'en' ? EN.need : RU.need), `${locale === 'en' ? EN.need : RU.need}${want}`);
  }
});

test('merge_by "owner", an outside contributor\'s «ок» and a «Do not merge yet» first line never merge', async (t) => {
  const owner = await mergeSetup(t, { slug: 'owner-merges', cfg: { merge_by: 'owner' } });
  await publish(owner.h);
  assert.deepEqual(mergeCalls(owner.h), [], 'merge_by owner');
  assert.equal(rowFor(await pagesOf(owner.h), owner.page.url).approved.by, 'ana', 'the OK is still recorded');

  const outsider = await mergeSetup(t, { slug: 'outsider-ok-merge', comments: [{ ...OK_COMMENT, authorAssociation: 'CONTRIBUTOR' }] });
  await publish(outsider.h);
  assert.deepEqual(mergeCalls(outsider.h), []);
  assert.equal(rowFor(await pagesOf(outsider.h), outsider.page.url).approved, undefined);

  const notReady = await mergeSetup(t, { slug: 'not-ready-merge', view: { body: '**Do not merge yet.** The preview audit has not run.\n' } });
  const result = await publish(notReady.h);
  assert.deepEqual(mergeCalls(notReady.h), []);
  assert.equal(lineStartingWith(await reportOf(result), EN.propose), `${EN.propose}PR #41 is marked “Do not merge yet”: I merge it once the reason is gone`);
});

test('on a static-html site a PR behind its base is not merged as text: the head proposes the update and the rebuild', async (t) => {
  const { h } = await mergeSetup(t, { slug: 'static-behind', cfg: { scaffold_public_dir: 'public' }, view: { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } });
  const result = await publish(h);
  assert.deepEqual(mergeCalls(h), []);
  assert.equal(lineStartingWith(await reportOf(result), EN.propose), `${EN.propose}I bring PR #41 up to date with the main branch and rebuild the blog, then merge it`);
});

// ─── The basic PR merges after the owner's OK too (product decision, 2026-11-30) ───
//
// basic.json records the seo-basic/fixes PR (pr.mjs record --basic). While it is open,
// publish --basic merges it after the owner's «ок» and sends nothing: the fixes reach the
// site only after the merge and the deploy. The next pass checks the recorded pages,
// submits them and ends step 4's wait.

const BASIC_PR = 'https://github.com/acme/web/pull/7';
const BASIC_HEAD = 'b'.repeat(40);
const BASIC_MERGE = 'c'.repeat(40);
const basicPrEntry = (view = {}) => ({
  state: 'OPEN', headRefName: 'seo-basic/fixes', headRefOid: BASIC_HEAD, baseRefName: 'main', isCrossRepository: false, reviewDecision: '',
  isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  body: '**Зачем этот PR:** …\n', statusCheckRollup: GREEN_CHECKS, comments: [{ ...OK_COMMENT, url: `${BASIC_PR}#issuecomment-30` }], reviews: [],
  mergeCommit: null, mergedAt: null, afterMerge: { state: 'MERGED', mergeCommit: { oid: BASIC_MERGE }, mergedAt: AGENT_MERGED_AT }, ...view,
});
async function basicPrSetup(t, { config = {}, view = {}, basic = {} } = {}) {
  const h = await basicSetup(t, {
    config: BASIC_CONFIG({ github_repo: 'acme/web', repo: '/nonexistent/repo', ...config }),
    gh: { [BASIC_PR]: basicPrEntry(view), api: { 'repos/acme/web/pulls/7/comments': [] } },
  });
  await writeFile(path.join(h.ws, 'basic.json'), JSON.stringify({ pr: BASIC_PR, head: BASIC_HEAD, recorded_at: '2026-10-13T07:00:00Z', urls: BASIC_PAGES.map((p) => p.url), ...basic }, null, 2));
  return h;
}
const basicJsonOf = (h) => readJsonFile(path.join(h.ws, 'basic.json'));
const prMerges = (h) => ghCalls(h).filter((a) => a[0] === 'pr' && a[1] === 'merge');

test('--basic with a recorded PR: the owner\'s «ок» merges it and the pass sends nothing before the deploy; the next pass checks the recorded pages, submits them and ends step 4\'s wait', async (t) => {
  const h = await basicPrSetup(t);

  const result = await publish(h, { basic: true });

  assert.equal(prMerges(h).length, 1);
  assert.equal(prMerges(h)[0][prMerges(h)[0].indexOf('--match-head-commit') + 1], BASIC_HEAD);
  assert.deepEqual(sitemapPuts(h), []);
  assert.deepEqual(indexNowPosts(h), []);
  for (const p of BASIC_PAGES) assert.deepEqual(pageFetches(h, p.url), [], 'the pages are not read before the deploy');
  const report = await reportOf(result);
  assert.equal(lineStartingWith(report, RU.happened), `${RU.happened}смержил PR #7 13 октября по «ок» от ana; страницы проверю и отправлю в поиск после деплоя`);
  assert.deepEqual((await basicJsonOf(h)).merged, { commit: BASIC_MERGE, at: AGENT_MERGED_AT, by: 'agent' });
  const log = await basicLog(h);
  assert.ok(log.includes(`${LOG_PREFIX}базовая оптимизация · смержил PR ${BASIC_PR} по «ок» от ana · ${BASIC_MERGE.slice(0, 7)}`), log.join('\n'));
  assert.ok(log.includes(`- 2026-10-13 09:00 UTC · basic · шаг 4 ждёт — деплой после merge PR ${BASIC_PR}`), log.join('\n'));

  // The next pass: the pages answer, so they are submitted, and step 4's wait ends.
  await publish(h, { basic: true });
  assert.equal(prMerges(h).length, 1, 'no second merge');
  assert.equal(sitemapPuts(h).length, 1);
  assert.equal(indexNowPosts(h).length, 1);
  assert.equal((await basicJsonOf(h)).verified_at, NOW_ISO);
  const last = (await basicLog(h)).filter((l) => l.includes(' · basic · ')).at(-1);
  assert.match(last, /· basic · PR #7 смержен, страницы отвечают 200 · sitemap отправлен/);

  // Once verified, a pass is the plain basic flow again.
  await publish(h, { basic: true });
  assert.equal((await basicLog(h)).filter((l) => l.includes(' · basic · ')).length, 2);
});

test('--basic with a recorded PR still open: no «ок» or pending checks pass quietly, red checks and a request are told once, a draft waits; nothing is sent', async (t) => {
  const quiet = await basicPrSetup(t, { view: { comments: [] } });
  const none = await publish(quiet, { basic: true });
  assert.equal(none.reportPath, null);
  assert.deepEqual(prMerges(quiet), []);
  assert.deepEqual(sitemapPuts(quiet), []);
  assert.deepEqual(await basicLog(quiet), [`${LOG_PREFIX}базовый · PR #7 ещё не смержен: страницы отправлю в поиск после merge и деплоя`]);

  for (const [view, line, words] of [
    [{ statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }, RU.need, 'проверки в PR #7 не прошли, поэтому я его не мержу'],
    [{ comments: [{ ...OK_COMMENT, url: `${BASIC_PR}#issuecomment-30` }, { ...OK_COMMENT, id: 'IC_31', body: 'Поменяй заголовок на главной', createdAt: '2026-10-13T08:30:00Z' }] }, RU.need, 'в PR #7 просят поправить: открой сессию с агентом и скажи «поправь PR»'],
    [{ isDraft: true }, RU.propose, 'PR #7 ещё черновик: смержу его, когда он выйдет из черновика'],
  ]) {
    const h = await basicPrSetup(t, { view });
    const first = await publish(h, { basic: true });
    assert.ok(lineStartingWith(await reportOf(first), line).includes(words), words);
    assert.deepEqual(prMerges(h), []);
    assert.deepEqual(sitemapPuts(h), []);
    if (line === RU.need) assert.equal((await publish(h, { basic: true })).reportPath, null, `${words}: told once`);
  }
});

test('--basic: the PR moved past the recorded head and the «ок» came after the record: the report names the real fix, a session records the new version and asks again', async (t) => {
  for (const [locale, line, want] of [
    ['ru', RU.need, 'PR #7 изменился после того, как сессия его записала, поэтому твоё «ок» к новой версии пока не относится: открой сессию с агентом и скажи «покажи, что изменилось в PR #7», агент запишет новую версию, покажет её тебе и спросит «ок»'],
    ['en', EN.need, 'PR #7 changed after the session recorded it, so your “ok” does not cover the new version yet: open a session with the agent and say “show me what changed in PR #7”; the agent records the new version, shows it to you and asks for an “ok”'],
  ]) {
    const h = await basicPrSetup(t, { config: { ui_locale: locale }, view: { headRefOid: 'a'.repeat(40) } });
    const result = await publish(h, { basic: true });
    assert.deepEqual(prMerges(h), []);
    assert.equal(lineStartingWith(await reportOf(result), line), `${line}${want}`);
    assert.match((await basicJsonOf(h)).merge_hold.detail, /pr\.mjs record --basic/);
  }
});

test('--basic with merge_by "owner": the agent never merges; once gh says the owner merged, the pass records it and waits for the deploy', async (t) => {
  const h = await basicPrSetup(t, { config: { merge_by: 'owner' } });
  const open = await publish(h, { basic: true });
  assert.equal(open.reportPath, null);
  assert.deepEqual(prMerges(h), []);

  h.gh[BASIC_PR].merged = true;
  const merged = await publish(h, { basic: true });
  assert.deepEqual(prMerges(h), []);
  assert.equal(lineStartingWith(await reportOf(merged), RU.happened), `${RU.happened}PR #7 смержен 13 октября; страницы проверю и отправлю в поиск после деплоя`);
  assert.deepEqual((await basicJsonOf(h)).merged, { commit: BASIC_MERGE, at: AGENT_MERGED_AT, by: 'owner' });
  assert.deepEqual(sitemapPuts(h), []);
});

// ─── The review round on the agent's merge (2026-11-30) ───
//
// The OK is bound to what the owner read and to their last word: an objection after it voids
// it, a comment's OK stands only for a head the machine pushed before the comment, and nothing
// merges unless this pass read the whole thread.

const REQUEST_AFTER = { id: 'IC_40', author: { login: 'ana' }, authorAssociation: 'OWNER', body: 'Стоп, цена неверна', createdAt: '2026-10-13T08:30:00Z', url: `${EX_PR(41)}#issuecomment-40` };

test('H1: a request written after the OK drops it, in the same pass or a later one; nothing merges', async (t) => {
  const same = await mergeSetup(t, { slug: 'ok-then-objection', comments: [OK_COMMENT, REQUEST_AFTER] });
  await publish(same.h);
  assert.deepEqual(mergeCalls(same.h), []);
  const row = rowFor(await pagesOf(same.h), same.page.url);
  assert.equal(row.approved, undefined, 'the last word was an objection');
  assert.deepEqual(row.revise.map((c) => c.body), ['Стоп, цена неверна']);

  // The OK recorded last week; the objection came since. An «ок» after the objection would stand.
  const later = await mergeSetup(t, {
    slug: 'old-ok-new-objection', comments: [OK_COMMENT, REQUEST_AFTER],
    row: { comments_seen_ids: ['IC_30', 'IC_40'], approved: { by: 'ana', at: OK_COMMENT.createdAt, url: OK_COMMENT.url, head: headOf('old-ok-new-objection') } },
  });
  await publish(later.h);
  assert.deepEqual(mergeCalls(later.h), []);
  assert.equal(rowFor(await pagesOf(later.h), later.page.url).approved, undefined);
});

test('H2: an «ок» written before the machine\'s last push, or on a row with no push time, does not merge, and the owner is asked once for a new OK', async (t) => {
  for (const [slug, row] of [['ok-before-push', { pushed_at: '2026-10-13T08:30:00Z' }], ['ok-legacy-row', { pushed_at: undefined }]]) {
    const { h, page } = await mergeSetup(t, { slug, row });
    const result = await publish(h);
    assert.deepEqual(mergeCalls(h), [], slug);
    const recorded = rowFor(await pagesOf(h), page.url);
    assert.equal(recorded.approved.head, null, `${slug}: the OK names no head the owner read`);
    assert.equal(lineStartingWith(await reportOf(result), EN.need), `${EN.need}I see a new version of PR #41: read it and write “ok” in the PR, and I merge it myself`, slug);
    assert.equal((await publish(h)).reportPath, null, `${slug}: asked once`);
  }
  // The same «ок» after the push merges.
  const after = await mergeSetup(t, { slug: 'ok-after-push', row: { pushed_at: '2026-10-13T07:30:00Z' } });
  await publish(after.h);
  assert.equal(mergeCalls(after.h).length, 1);
});

test('a PR whose thread cannot be read: one pass stays silent, the second in a row asks for a session; a pass that reads it again clears the count', async (t) => {
  const { h, page } = await mergeSetup(t, { slug: 'thread-unread', cfg: { ui_locale: 'ru' } });
  const comments = h.gh.api['repos/acme/web/pulls/41/comments'];
  delete h.gh.api['repos/acme/web/pulls/41/comments'];
  const want = 'не могу прочитать комментарии в PR #41 несколько запусков подряд, поэтому не мержу его: открой сессию с агентом и скажи «проверь доступ gh к PR #41»';

  const first = await publish(h);
  assert.equal((first.reportPath ? lineStartingWith(await reportOf(first), RU.need) : '').includes(want), false, 'one failure stays silent');
  assert.equal(rowFor(await pagesOf(h), page.url).thread_unread, 1);

  const second = await publish(h);
  assert.equal(lineStartingWith(await reportOf(second), RU.need), `${RU.need}${want}`);
  assert.deepEqual(mergeCalls(h), []);

  h.gh.api['repos/acme/web/pulls/41/comments'] = comments;
  await publish(h);
  assert.equal(rowFor(await pagesOf(h), page.url).thread_unread, undefined);
  assert.equal(mergeCalls(h).length, 1);
});

test('--basic: the basic PR\'s thread unreadable two passes in a row asks for a session; one failure stays silent', async (t) => {
  const h = await basicPrSetup(t, { config: { ui_locale: 'en' } });
  delete h.gh.api['repos/acme/web/pulls/7/comments'];
  const want = 'I cannot read the comments on PR #7 for several runs in a row, so I do not merge it: open a session with the agent and say “check gh access to PR #7”';
  const first = await publish(h, { basic: true });
  assert.equal((first.reportPath ? lineStartingWith(await reportOf(first), EN.need) : '').includes(want), false);
  assert.equal((await basicJsonOf(h)).thread_unread, 1);
  const second = await publish(h, { basic: true });
  assert.equal(lineStartingWith(await reportOf(second), EN.need), `${EN.need}${want}`);
  assert.deepEqual(prMerges(h), []);
});

// ─── MED-1: a head the machine did not push gets its first sighting as its push time ───

const LATER = new Date('2026-10-13T10:00:00Z');
const NEW_OK = { ...OK_COMMENT, id: 'IC_31', createdAt: '2026-10-13T09:30:00Z', url: `${EX_PR(41)}#issuecomment-31` };
const NEW_VERSION_EN = 'I see a new version of PR #41: read it and write “ok” in the PR, and I merge it myself';
const NEW_VERSION_RU = 'вижу новую версию PR #41: прочитай её и напиши «ок» в PR, и я смержу его сам';

test('MED-1 legacy row: with no pushed_at the first pass records the head as seen; an «ок» older than that stays refused, one written after it merges', async (t) => {
  const { h, page, head } = await mergeSetup(t, { slug: 'seen-legacy', row: { pushed_at: undefined } });

  const first = await publish(h);
  assert.deepEqual(mergeCalls(h), []);
  let row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(row.head_seen, { oid: head, at: NOW_ISO });
  assert.equal(row.approved.head, null, 'the «ок» predates the first sighting');
  assert.equal(lineStartingWith(await reportOf(first), EN.need), `${EN.need}${NEW_VERSION_EN}`);

  h.gh[EX_PR(41)].comments.push(NEW_OK);
  await publish(h, { now: LATER });
  assert.equal(mergeCalls(h).length, 1);
  assert.equal(mergeCalls(h)[0][mergeCalls(h)[0].indexOf('--match-head-commit') + 1], head);
  row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(row.head_seen, { oid: head, at: NOW_ISO }, 'a later pass keeps the first sighting');
});

test('MED-1 owner push: a head someone else pushed to seo/<page> is recorded when first seen, and an «ок» written after that merges it', async (t) => {
  const theirs = 'e'.repeat(40);
  const { h, page } = await mergeSetup(t, { slug: 'seen-owner-push', viewHead: theirs, cfg: { ui_locale: 'ru' } });

  const first = await publish(h);
  assert.deepEqual(mergeCalls(h), []);
  const row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(row.head_seen, { oid: theirs, at: NOW_ISO });
  assert.equal(row.approved.head, null, 'the «ок» came before the pass that first saw this head');
  assert.equal(lineStartingWith(await reportOf(first), RU.need), `${RU.need}${NEW_VERSION_RU}`);
  assert.equal((await publish(h)).reportPath, null, 'asked once');

  h.gh[EX_PR(41)].comments.push(NEW_OK);
  await publish(h, { now: LATER });
  assert.equal(mergeCalls(h).length, 1);
  assert.equal(mergeCalls(h)[0][mergeCalls(h)[0].indexOf('--match-head-commit') + 1], theirs);
});

test('MED-1 «Update branch»: GitHub\'s merge commit on top of the approved head holds the merge, and a new «ок» after the first sighting merges it', async (t) => {
  const updated = 'f'.repeat(40);
  const approved = { by: 'ana', at: OK_COMMENT.createdAt, url: OK_COMMENT.url, head: headOf('seen-update-branch') };
  const { h, page } = await mergeSetup(t, { slug: 'seen-update-branch', viewHead: updated, row: { approved, comments_seen_ids: ['IC_30'] } });

  await publish(h);
  assert.deepEqual(mergeCalls(h), []);
  assert.deepEqual(rowFor(await pagesOf(h), page.url).head_seen, { oid: updated, at: NOW_ISO });

  h.gh[EX_PR(41)].comments.push(NEW_OK);
  await publish(h, { now: LATER });
  assert.equal(mergeCalls(h).length, 1);
  assert.equal(mergeCalls(h)[0][mergeCalls(h)[0].indexOf('--match-head-commit') + 1], updated);
});

test('H3: when the line comments cannot be read, an approved row is not merged and no comment is marked seen', async (t) => {
  const approved = { by: 'ana', at: OK_COMMENT.createdAt, url: OK_COMMENT.url, head: headOf('comments-unread') };
  const { h, page } = await mergeSetup(t, { slug: 'comments-unread', row: { approved, comments_seen_ids: ['IC_30'] } });
  delete h.gh.api['repos/acme/web/pulls/41/comments'];
  await publish(h);
  assert.deepEqual(mergeCalls(h), [], 'no merge on a thread this pass did not read whole');
  assert.equal(ghCalls(h).some((a) => a[1] === 'view' && a.join(' ').includes('statusCheckRollup')), false, 'the merge stage is not even asked');
  const row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(row.comments_seen_ids, ['IC_30']);
  assert.deepEqual(row.approved, approved);

  // An approving author whose permission gh cannot read: the same.
  const unknown = await mergeSetup(t, { slug: 'permission-unread' });
  unknown.h.gh.permissions = { ana: 'fail' };
  await publish(unknown.h);
  assert.deepEqual(mergeCalls(unknown.h), []);
  assert.deepEqual(rowFor(await pagesOf(unknown.h), unknown.page.url).comments_seen_ids, []);
});

test('an «ок» from a member who can only read the repo is no OK; one who can write is', async (t) => {
  const reader = await mergeSetup(t, { slug: 'reader-ok' });
  reader.h.gh.permissions = { ana: 'read' };
  await publish(reader.h);
  assert.deepEqual(mergeCalls(reader.h), []);
  assert.equal(rowFor(await pagesOf(reader.h), reader.page.url).approved, undefined);
  assert.ok(ghCalls(reader.h).some((a) => a[0] === 'api' && a[1] === 'repos/acme/web/collaborators/ana/permission'));

  const maintainer = await mergeSetup(t, { slug: 'maintainer-ok' });
  maintainer.h.gh.permissions = { ana: 'maintain' };
  await publish(maintainer.h);
  assert.equal(mergeCalls(maintainer.h).length, 1);
});

test('M2: «да» and «можно» are neither an OK nor a request, and a line comment «ок» approves nothing', async (t) => {
  for (const body of ['да', 'Можно', 'да!']) {
    const { h, page } = await mergeSetup(t, { slug: `bare-${body.length}-${body.codePointAt(0)}`, comments: [{ ...OK_COMMENT, body }] });
    await publish(h);
    const row = rowFor(await pagesOf(h), page.url);
    assert.equal(row.approved, undefined, body);
    assert.equal(row.revise, undefined, body);
    assert.deepEqual(mergeCalls(h), [], body);
  }
  const line = { id: 50, node_id: 'PRRC_50', user: { login: 'ana' }, author_association: 'OWNER', body: 'ок', created_at: '2026-10-13T08:00:00Z', html_url: `${EX_PR(41)}#discussion_r50`, path: 'content/guides/x.md', line: 3 };
  const inline = await mergeSetup(t, { slug: 'inline-ok', comments: [] });
  inline.h.gh.api['repos/acme/web/pulls/41/comments'] = [line];
  await publish(inline.h);
  assert.equal(rowFor(await pagesOf(inline.h), inline.page.url).approved, undefined);
  assert.deepEqual(mergeCalls(inline.h), []);
});

test('M3: a «Request changes» review with no text is a request: it drops the OK and asks for a revision', async (t) => {
  const review = { id: 'PRR_60', author: { login: 'ana' }, authorAssociation: 'OWNER', body: '', submittedAt: '2026-10-13T08:30:00Z', state: 'CHANGES_REQUESTED', commit: { oid: headOf('empty-changes') } };
  const { h, page } = await mergeSetup(t, { slug: 'empty-changes', view: { reviews: [review] } });
  await publish(h);
  const row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(mergeCalls(h), []);
  assert.equal(row.approved, undefined);
  assert.equal(row.revise?.length, 1);
});

test('M6: a PR closed after the OK loses it; reopened at the same head, it waits for a new OK', async (t) => {
  const approved = { by: 'ana', at: OK_COMMENT.createdAt, url: OK_COMMENT.url, head: headOf('closed-ok') };
  const { h, page } = await mergeSetup(t, { slug: 'closed-ok', comments: [], view: { state: 'CLOSED' }, row: { approved, comments_seen_ids: ['IC_30'] } });
  await publish(h);
  let row = rowFor(await pagesOf(h), page.url);
  assert.ok(row.pr_closed);
  assert.equal(row.approved, undefined, 'closing ends the OK');

  h.gh[EX_PR(41)].state = 'OPEN';
  await publish(h, { now: new Date('2026-10-20T09:00:00Z') });
  row = rowFor(await pagesOf(h), page.url);
  assert.deepEqual(mergeCalls(h), []);
  assert.equal(row.approved, undefined);
});

test('M7: with merge_by agent the report says what an open PR waits for, the owner\'s «ок» or its checks; with "owner" it waits for a merge', async (t) => {
  const red = [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const checks = await mergeSetup(t, { slug: 'waits-checks', cfg: { ui_locale: 'ru' }, view: { statusCheckRollup: red } });
  const result = await publish(checks.h);
  assert.match(lineStartingWith(await reportOf(result), RU.happened), /1 страница ждёт проверок\.$/);
  assert.equal(stateCell(await reportOf(result), checks.page.url), 'ждёт проверок');
  assert.match(await reportOf(result), /ждут «ок» или проверок 1/);

  const owner = await mergeSetup(t, { slug: 'waits-owner', cfg: { ui_locale: 'ru', merge_by: 'owner' }, comments: [{ ...REQUEST_AFTER, body: 'Добавь абзац про Kindle' }] });
  const ownerReport = await reportOf(await publish(owner.h));
  assert.match(lineStartingWith(ownerReport, RU.happened), /1 страница ждёт merge\.$/);
  assert.equal(stateCell(ownerReport, owner.page.url), 'ждёт merge');
  assert.match(ownerReport, /ждут merge 1/);
});

test('a merge gh does not confirm (no merge commit after it) is not told as the agent\'s merge in this pass; the next pass reads it as merged', async (t) => {
  const { h, page } = await mergeSetup(t, { slug: 'unconfirmed-merge', view: { afterMerge: { state: 'MERGED', mergeCommit: null, mergedAt: AGENT_MERGED_AT } } });
  const result = await publish(h);
  assert.equal(mergeCalls(h).length, 1);
  const row = rowFor(await pagesOf(h), page.url);
  assert.equal(row.state, 'pr', 'not merged on our side until a commit is known');
  assert.equal(row.merged_by, 'agent');
  assert.equal(row.merge_sha, null);
  const md = result.reportPath ? await reportOf(result) : '';
  assert.doesNotMatch(md, /Merged PR #41/, 'no merge claimed without its commit');
});
