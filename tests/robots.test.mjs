// Robots evaluator: RFC 9309 group selection (named group replaces `*`,
// case-insensitive product token, merged and shared groups), longest-match
// rule precedence with allow winning ties, `*` / `$` wildcards, and the
// 12-crawler × N-path matrix. Module API from `scripts/lib/robots.mjs`.
// Literal robots.txt fixtures only (one mirrors cards.example.com) — no network, no filesystem, no clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { robotsVerdict, crawlerMatrix, CRAWLERS } from '../scripts/lib/robots.mjs';

// ─── Fixtures ───

// Mirrors cards.example.com: every named group allows `/` and repeats the private
// Disallow list; the training bots GPTBot and ClaudeBot are shut out; the
// remaining crawlers fall through to `*`.
const CARDS_ROBOTS = [
  '# https://cards.example.com/robots.txt',
  'User-agent: *',
  'Allow: /',
  'Disallow: /signin',
  'Disallow: /dashboard',
  'Disallow: /admin',
  'Disallow: /j/',
  '',
  ...['Googlebot', 'Bingbot', 'OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'Claude-SearchBot', 'Claude-User']
    .flatMap((bot) => [
      `User-agent: ${bot}`,
      'Allow: /',
      'Disallow: /signin',
      'Disallow: /dashboard',
      'Disallow: /admin',
      'Disallow: /j/',
      '',
    ]),
  'User-agent: GPTBot',
  'Disallow: /',
  '',
  'User-agent: ClaudeBot',
  'Disallow: /',
  '',
  'Sitemap: https://cards.example.com/sitemap.xml',
  '',
].join('\n');

const EXPECTED_CRAWLERS = [
  ['Googlebot', 'search'],
  ['Bingbot', 'search'],
  ['OAI-SearchBot', 'retrieval'],
  ['ChatGPT-User', 'retrieval'],
  ['PerplexityBot', 'retrieval'],
  ['Claude-SearchBot', 'retrieval'],
  ['Claude-User', 'retrieval'],
  ['GPTBot', 'training'],
  ['ClaudeBot', 'training'],
  ['Google-Extended', 'training'],
  ['Applebot-Extended', 'training'],
  ['CCBot', 'training'],
];

// ─── no file ───

test('a missing (null) or empty robots.txt allows everything', () => {
  assert.equal(robotsVerdict(null, 'GPTBot', '/'), 'allow');
  assert.equal(robotsVerdict(null, 'Googlebot', '/admin/x'), 'allow');
  assert.equal(robotsVerdict('', 'GPTBot', '/'), 'allow');
  assert.equal(robotsVerdict('', 'CCBot', '/dashboard'), 'allow');
});

// ─── star group ───

test('the `*` group applies to any token', () => {
  const txt = 'User-agent: *\nDisallow: /admin';
  for (const token of ['GPTBot', 'Googlebot', 'PerplexityBot', 'SomeUnknownBot']) {
    assert.equal(robotsVerdict(txt, token, '/admin/x'), 'disallow', `${token} /admin/x`);
    assert.equal(robotsVerdict(txt, token, '/blog'), 'allow', `${token} /blog`);
  }
});

// ─── named group replaces star ───

test('a named group replaces `*` entirely for that token', () => {
  const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: OAI-SearchBot\nAllow: /';
  assert.equal(robotsVerdict(txt, 'OAI-SearchBot', '/blog'), 'allow');
  assert.equal(robotsVerdict(txt, 'GPTBot', '/blog'), 'disallow');
});

// ─── token match ───

test('token match is case-insensitive, ignores a version suffix, and is not a prefix match', () => {
  const lower = 'User-agent: *\nDisallow: /\n\nUser-agent: gptbot\nAllow: /';
  assert.equal(robotsVerdict(lower, 'GPTBot', '/x'), 'allow');

  const versioned = 'User-agent: *\nDisallow: /\n\nUser-agent: GPTBot/1.2\nAllow: /';
  assert.equal(robotsVerdict(versioned, 'GPTBot', '/x'), 'allow');

  // GPTBot-Extended is a different product token: GPTBot falls back to `*`.
  const longer = 'User-agent: *\nDisallow: /private\n\nUser-agent: GPTBot-Extended\nDisallow: /';
  assert.equal(robotsVerdict(longer, 'GPTBot', '/x'), 'allow');
  assert.equal(robotsVerdict(longer, 'GPTBot', '/private/a'), 'disallow');
  assert.equal(robotsVerdict(longer, 'GPTBot-Extended', '/x'), 'disallow');

  // With no `*` group at all, the non-matching named group leaves GPTBot unrestricted.
  assert.equal(robotsVerdict('User-agent: GPTBot-Extended\nDisallow: /', 'GPTBot', '/x'), 'allow');
});

// ─── merged groups ───

test('two groups naming the same token are merged', () => {
  const txt = 'User-agent: CCBot\nDisallow: /a\n\nUser-agent: CCBot\nDisallow: /b';
  assert.equal(robotsVerdict(txt, 'CCBot', '/a'), 'disallow');
  assert.equal(robotsVerdict(txt, 'CCBot', '/b'), 'disallow');
  assert.equal(robotsVerdict(txt, 'CCBot', '/c'), 'allow');
});

// ─── shared group ───

test('consecutive User-agent lines share the rules that follow', () => {
  const txt = 'User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /';
  assert.equal(robotsVerdict(txt, 'GPTBot', '/x'), 'disallow');
  assert.equal(robotsVerdict(txt, 'ClaudeBot', '/x'), 'disallow');
  assert.equal(robotsVerdict(txt, 'CCBot', '/x'), 'allow');
});

// ─── longest match ───

test('the longest matching rule wins', () => {
  const txt = 'User-agent: *\nDisallow: /blog\nAllow: /blog/public';
  assert.equal(robotsVerdict(txt, 'Googlebot', '/blog/public/a'), 'allow');
  assert.equal(robotsVerdict(txt, 'Googlebot', '/blog/private'), 'disallow');
  // Order of rules does not matter, only length.
  const reversed = 'User-agent: *\nAllow: /blog/public\nDisallow: /blog';
  assert.equal(robotsVerdict(reversed, 'Googlebot', '/blog/public/a'), 'allow');
  assert.equal(robotsVerdict(reversed, 'Googlebot', '/blog/private'), 'disallow');
});

// ─── tie ───

test('allow wins a tie between equally long rules', () => {
  assert.equal(robotsVerdict('User-agent: *\nAllow: /page\nDisallow: /page', 'Googlebot', '/page'), 'allow');
  assert.equal(robotsVerdict('User-agent: *\nDisallow: /page\nAllow: /page', 'Googlebot', '/page'), 'allow');
});

// ─── wildcards ───

test('`*` matches any sequence and `$` anchors the end', () => {
  const pdf = 'User-agent: *\nDisallow: /*.pdf$';
  assert.equal(robotsVerdict(pdf, 'Googlebot', '/files/a.pdf'), 'disallow');
  assert.equal(robotsVerdict(pdf, 'Googlebot', '/files/a.pdf?x=1'), 'allow');

  const search = 'User-agent: *\nDisallow: /search*';
  assert.equal(robotsVerdict(search, 'Googlebot', '/search?q=1'), 'disallow');
  // Patterns are anchored at the start of the path.
  assert.equal(robotsVerdict(search, 'Googlebot', '/research'), 'allow');
});

// ─── matrix ───

test('CRAWLERS is the frozen 12-entry list in spec order', () => {
  assert.deepEqual(CRAWLERS.map((c) => [c.token, c.kind]), EXPECTED_CRAWLERS);
  assert.equal(Object.isFrozen(CRAWLERS), true);
});

test('crawlerMatrix returns 24 entries, crawler order then path order', () => {
  const matrix = crawlerMatrix('User-agent: *\nDisallow: /admin', ['/', '/blog/x']);
  assert.equal(matrix.length, 24);
  assert.deepEqual(matrix[0], { token: 'Googlebot', kind: 'search', path: '/', verdict: 'allow' });
  assert.deepEqual(
    matrix.map((e) => [e.token, e.kind, e.path]),
    EXPECTED_CRAWLERS.flatMap(([token, kind]) => [
      [token, kind, '/'],
      [token, kind, '/blog/x'],
    ]),
  );
  for (const entry of matrix) assert.deepEqual(Object.keys(entry).sort(), ['kind', 'path', 'token', 'verdict']);
});

test('cards.example.com matrix gives per-bot verdicts on `/` and `/dashboard/x`', () => {
  const shutOut = new Set(['GPTBot', 'ClaudeBot']);
  const expected = EXPECTED_CRAWLERS.flatMap(([token, kind]) => [
    { token, kind, path: '/', verdict: shutOut.has(token) ? 'disallow' : 'allow' },
    { token, kind, path: '/dashboard/x', verdict: 'disallow' },
  ]);
  assert.deepEqual(crawlerMatrix(CARDS_ROBOTS, ['/', '/dashboard/x']), expected);

  // Spot-check the same fixture through robotsVerdict directly.
  assert.equal(robotsVerdict(CARDS_ROBOTS, 'OAI-SearchBot', '/'), 'allow');
  assert.equal(robotsVerdict(CARDS_ROBOTS, 'ChatGPT-User', '/dashboard/x'), 'disallow');
  assert.equal(robotsVerdict(CARDS_ROBOTS, 'GPTBot', '/'), 'disallow');
  assert.equal(robotsVerdict(CARDS_ROBOTS, 'CCBot', '/'), 'allow');
  assert.equal(robotsVerdict(CARDS_ROBOTS, 'CCBot', '/j/abc'), 'disallow');
});

// ─── syntax tolerance ───

test('comments, blank lines in a group, CRLF, leading whitespace and directive case are tolerated', () => {
  const txt = [
    '# top comment',
    '  User-Agent: GPTBot   # trailing comment on the UA line',
    '',
    '   disallow: /private # keep out',
    '# a comment inside the group',
    '',
    'DISALLOW: /tmp',
    'ALLOW: /private/open',
    '',
  ].join('\r\n');
  assert.equal(robotsVerdict(txt, 'GPTBot', '/private/a'), 'disallow');
  assert.equal(robotsVerdict(txt, 'GPTBot', '/tmp/x'), 'disallow');
  assert.equal(robotsVerdict(txt, 'GPTBot', '/private/open/a'), 'allow');
  assert.equal(robotsVerdict(txt, 'GPTBot', '/blog'), 'allow');
  assert.equal(robotsVerdict(txt, 'CCBot', '/private/a'), 'allow');
});

// ─── empty Disallow ───

test('an empty `Disallow:` is no rule, so the group allows everything', () => {
  assert.equal(robotsVerdict('User-agent: *\nDisallow:', 'Googlebot', '/'), 'allow');
  assert.equal(robotsVerdict('User-agent: *\nDisallow:', 'Googlebot', '/anything/at/all'), 'allow');
  // The empty named group still replaces `*`.
  const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nDisallow:';
  assert.equal(robotsVerdict(txt, 'GPTBot', '/x'), 'allow');
  assert.equal(robotsVerdict(txt, 'CCBot', '/x'), 'disallow');
});

// ─── orphan rules and unknown directives ───

test('rules before any User-agent and unknown directives are ignored', () => {
  const txt = [
    'Disallow: /',
    'Sitemap: https://example.com/sitemap.xml',
    '',
    'User-agent: *',
    'Crawl-delay: 10',
    'Disallow: /admin',
    'Noindex: /x',
    'Host: example.com',
    'Disallow: /tmp',
    '',
    'Sitemap: https://example.com/sitemap-2.xml',
  ].join('\n');
  assert.equal(robotsVerdict(txt, 'Googlebot', '/'), 'allow');
  assert.equal(robotsVerdict(txt, 'Googlebot', '/blog'), 'allow');
  assert.equal(robotsVerdict(txt, 'Googlebot', '/admin/a'), 'disallow');
  assert.equal(robotsVerdict(txt, 'Googlebot', '/tmp/a'), 'disallow');
});

// ─── rules a hostile site writes ───

test('a rule with many wildcards is judged at once: the time does not grow with the number of stars', () => {
  // One star more made the old regex about ten times slower: with these it never returned,
  // so the runs that would hang live in a child process with a deadline.
  const script = `
    import { robotsVerdict } from ${JSON.stringify(new URL('../scripts/lib/robots.mjs', import.meta.url).href)};
    const path = '/' + 'a'.repeat(2000);
    const verdict = (rule) => robotsVerdict('User-agent: *\\nDisallow: ' + rule, 'Googlebot', path);
    console.log([verdict('/' + '*a'.repeat(40) + '*b'), verdict('/' + '*a'.repeat(40) + '$'), verdict('/' + '*'.repeat(5000) + 'b$')].join());`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.error, undefined, 'judging the rules took over 5 seconds');
  assert.equal(child.stdout.trim(), 'allow,disallow,allow', child.stderr);
});

test('a rule half a megabyte long is judged, not thrown on', () => {
  const long = `/${'a'.repeat(500000)}`;
  assert.equal(robotsVerdict(`User-agent: *\nDisallow: ${long}`, 'Googlebot', '/blog'), 'allow');
  assert.equal(robotsVerdict(`User-agent: *\nDisallow: ${long}`, 'Googlebot', long), 'disallow');
});

test('wildcards and the end anchor: what matches and what does not', () => {
  const cases = [
    ['/*', '/', true], ['/*$', '/any', true], ['/$', '/', true], ['/$', '/a', false],
    ['/a*b', '/ab', true], ['/a*b', '/axxb/c', true], ['/a*b$', '/axxb/c', false], ['/a*b$', '/abxb', true],
    ['/*.pdf$', '/x.pdf', true], ['/*.pdf$', '/x.pdf?y', false], ['/*.pdf', '/x.pdf?y', true],
    // The end needs its own characters: one `ab` cannot serve as both parts.
    ['/*ab*ab$', '/ab', false], ['/*ab*ab$', '/abab', true], ['/ab*b$', '/ab', false],
    ['*/x', '/a/x', true], ['/a**b', '/a1b', true], ['/a$b', '/a$b', true], ['/a$b', '/a', false],
    ['/a.b', '/axb', false], ['/a+(b)[c]', '/a+(b)[c]/d', true],
  ];
  for (const [rule, path, matches] of cases) {
    assert.equal(robotsVerdict(`User-agent: *\nDisallow: ${rule}`, 'Googlebot', path), matches ? 'disallow' : 'allow', `${rule} on ${path}`);
  }
});

// ─── bad path ───

test('a path that does not start with `/` throws ROBOTS_BAD_PATH', () => {
  const txt = 'User-agent: *\nDisallow: /admin';
  for (const path of ['admin', '', 'https://cards.example.com/admin']) {
    assert.throws(() => robotsVerdict(txt, 'Googlebot', path), { code: 'ROBOTS_BAD_PATH' }, JSON.stringify(path));
  }
  // The path is validated even when there is no robots.txt.
  assert.throws(() => robotsVerdict(null, 'Googlebot', 'blog'), { code: 'ROBOTS_BAD_PATH' });
});
