// The technical audit engine: the pinned extractor contract, the raw/rendered
// separation, the server vs client-only JSON-LD split, the canonical/noindex/locale/soft-404 checks and the sitemap
// validator's segment-safe origin/path matching. Module API from
// `scripts/lib/audit.mjs`, literal HTML/XML fixtures only — no network, no
// browser, no store. The known-good fixture embeds the old `renderDraft`
// output as a literal (the renderer itself is not part of this repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPage, blocked, extractPageFacts, validateSitemap } from '../scripts/lib/audit.mjs';

const ORIGIN = 'https://synthetic.example';
const PAGE = `${ORIGIN}/pt/decks/cafe`;
const EN_PAGE = `${ORIGIN}/en/decks/cafe`;

// The old draft renderer's output, captured verbatim from seo-machine
// `dist/content.js` (tag `archive/v0-platform`) for the cafe-ordering draft:
// title 'Ordering in a café', description 'A usable deck for ordering coffee.',
// one 'Phrases' section whose body is 'Um galão, por favor. ' x 12 (the
// renderer trims it), product action 'Copy the deck into your account.' and
// one fact citation located at `${PAGE}#phrases`. The body is long enough that
// the fragment's raw useful-text clears the 200 non-whitespace-character minimum.
const fragmentHtml = '<article><h1>Ordering in a café</h1><p>A usable deck for ordering coffee.</p>' +
  `<section><h2>Phrases</h2><p>${'Um galão, por favor. '.repeat(12).trim()}</p></section>` +
  '<p class="action">Copy the deck into your account.</p>' +
  `<ul class="sources"><li>${PAGE}#phrases</li></ul></article>`;

// The known-good fixture is a full synthetic page shell embedding the old renderer's
// real rendered fragment — the renderer's output must survive the audit.
const goodPage = `<!doctype html><html lang="pt"><head><title>Ordering in a café</title>` +
  `<meta name="description" content="A usable deck for ordering coffee.">` +
  `<link rel="canonical" href="${PAGE}">` +
  `<link rel="alternate" hreflang="pt" href="${PAGE}">` +
  `<link rel="alternate" hreflang="en" href="${EN_PAGE}">` +
  `<script type="application/ld+json">{"@type":"Article","headline":"Ordering in a café"}</script>` +
  `</head><body><nav><a href="${ORIGIN}/pt/decks">Decks</a></nav>${fragmentHtml}</body></html>`;

const shellPage = `<!doctype html><html lang="pt"><head><title>Ordering in a café</title>` +
  `<link rel="canonical" href="${PAGE}"></head><body><div id="root"></div>` +
  `<script>document.getElementById('root').textContent = 'hydrated'</script></body></html>`;

const hydrated = `<!doctype html><html lang="pt"><head><title>Ordering in a café</title></head><body><h1>Ordering in a café</h1>` +
  `<p>${'Order in Portuguese. '.repeat(12)}</p></body></html>`;

const renderedFull = `<!doctype html><html lang="pt"><head><title>Ordering in a café</title><meta name="description" content="A usable deck."></head><body><h1>Ordering in a café</h1><p>${'Order in Portuguese. '.repeat(12)}</p>` +
  `<script type="application/ld+json">{"@type":"FAQPage"}</script></body></html>`;

const GROUP = [{ locale: 'pt', url: PAGE }, { locale: 'en', url: EN_PAGE }];
const GOOD_INPUT = {
  url: PAGE, status: 200, html: goodPage, rendered_html: goodPage,
  expected_canonical: PAGE, expected_locale: 'pt', locale_group: GROUP,
  robots_txt: 'User-agent: *\nAllow: /',
};

const findingOf = (report, check) => (report.findings ?? []).find(entry => entry.check === check) ?? null;
const statusOf = (report, check) => findingOf(report, check)?.status ?? null;
const severityOf = (report, check) => findingOf(report, check)?.severity ?? null;

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const urlset = inner => `${XML_HEAD}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${inner}</urlset>`;
const u = (loc, lastmod = null) => `<url><loc>${loc}</loc>${lastmod === null ? '' : `<lastmod>${lastmod}</lastmod>`}</url>`;
const reasonOf = (result, url) => result.rejected?.find(entry => entry.url === url)?.reason ?? null;

const SITEMAP = urlset(
  u(PAGE, '2031-01-01T00:00:00.000Z') +
  u(`${ORIGIN}/s/private-token`) +
  u('https://other.example/pt/decks') +
  u(`${ORIGIN}/pt/decks/redirected`) +
  u(`${ORIGIN}/pt/decks/noncanonical`) +
  u(`${ORIGIN}/pt/decks/noindex`) +
  u(`${ORIGIN}/pt/decks/another`));
const SITEMAP_INPUT = {
  origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'],
  redirect_urls: [`${ORIGIN}/pt/decks/redirected`],
  noncanonical_urls: [`${ORIGIN}/pt/decks/noncanonical`],
  noindex_urls: [`${ORIGIN}/pt/decks/noindex`],
};

// ─── Row 1: the known-good page ─────────────────────────────────────────────

test('row 1: a known-good shell embedding a rendered draft fragment passes every check in the pinned order', () => {
  const report = auditPage(GOOD_INPUT);

  assert.deepEqual(
    (report.findings ?? []).map(entry => entry.check),
    ['status', 'robots_noindex', 'canonical', 'title', 'description', 'h1', 'useful_text', 'locale', 'hreflang', 'internal_links', 'json_ld'],
    'the check order is pinned');
  assert.deepEqual(
    (report.findings ?? []).map(entry => entry.status),
    ['pass', 'pass', 'pass', 'pass', 'pass', 'pass', 'pass', 'pass', 'pass', 'pass', 'pass'],
    'every check passes for the known-good page');
  assert.deepEqual(
    Object.fromEntries((report.findings ?? []).map(entry => [entry.check, entry.severity])),
    { status: 'hard', robots_noindex: 'hard', canonical: 'hard', title: 'editorial', description: 'editorial', h1: 'editorial', useful_text: 'hard', locale: 'editorial', hreflang: 'editorial', internal_links: 'editorial', json_ld: 'hard' },
    'the severity split is pinned');
  assert.equal(blocked(report), false);
  assert.equal(report.raw_shell, false);

  // A static page measures the same facts on both sides.
  assert.deepEqual(report.raw, report.rendered, 'raw and rendered facts are equal for a static page');
  assert.equal(report.raw.title, report.rendered.title);
  assert.equal(report.raw.text, report.rendered.text);

  // The rendered fragment survives the audit: its h1 and body text are reported.
  assert.equal(report.raw.h1, 1);
  assert.ok(report.raw.text.includes('Um galão'), 'the fragment body text is reported');
  assert.ok(report.raw.text.includes('Phrases'), 'the fragment heading text is reported');
  assert.ok(report.usable_text.raw_chars >= 200);
  assert.equal(report.usable_text.rendered_chars, report.usable_text.raw_chars);

  assert.equal(report.json_ld?.server?.length, 1, 'the server JSON-LD is reported');
  assert.equal(report.json_ld?.rendered_only?.length, 0, 'nothing is rendered-only for a static page');
  assert.equal(statusOf(report, 'json_ld'), 'pass');
});

// ─── Row 2: the raw shell vs the full DOM ──────────────────────────────

test('row 2: an empty raw shell fails useful_text on the raw side while the rendered side reports its text', () => {
  const shell = auditPage({ url: PAGE, status: 200, html: shellPage, rendered_html: hydrated, expected_canonical: PAGE, expected_locale: 'pt' });
  const useful = findingOf(shell, 'useful_text');
  assert.equal(useful?.status, 'fail', 'the raw shell fails useful_text');
  assert.equal(useful?.severity, 'hard');
  assert.equal(shell.raw_shell, true, 'raw_shell marks a raw capture below the useful-text minimum');
  assert.ok(shell.usable_text?.raw_chars < 200, 'the raw capture is below the minimum');
  assert.ok(shell.usable_text?.rendered_chars >= 200, 'the rendered capture is measured separately');
  assert.equal(shell.rendered?.text.includes('Order in Portuguese.'), true, 'the rendered side reports its text');
  assert.equal(blocked(shell), true, 'the shell blocks despite the rendered text — the rendered side never rescues the raw check');

  const noRendered = auditPage({ url: PAGE, status: 200, html: shellPage, rendered_html: null, robots_txt: 'Allow: /' });
  assert.equal(noRendered.rendered, null, 'an absent rendered capture stays null, never fabricated');
  assert.equal(noRendered.usable_text?.rendered_chars, null);
  assert.equal(noRendered.raw_shell, true);
  assert.equal(statusOf(noRendered, 'useful_text'), 'fail');
  assert.equal(blocked(noRendered), true);
});

// ─── Row 3: the extractor contract ──────────────────────────────────

test('row 3a: the extractor contract — svg subtrees, h1 opening tags, script anchors, comment/CDATA titles', () => {
  const svgH1 = `<html><body><svg><h1>Fake</h1></svg><p>${'x'.repeat(250)}</p></body></html>`;
  assert.equal(extractPageFacts(svgH1).h1, 0, 'an <svg> subtree is not element evidence');

  const threeH1 = `<html><body><h1>a<h1>b<h1>c<p>${'x'.repeat(250)}</p></body></html>`;
  assert.equal(extractPageFacts(threeH1).h1, 3, 'h1 counts opening tags, not pairs (an unclosed h1 counts)');

  const scriptAnchor = `<html><body><script>document.write('<a href="${ORIGIN}/x">x</a>')</script><p>${'x'.repeat(250)}</p></body></html>`;
  assert.deepEqual(extractPageFacts(scriptAnchor).anchors, [], 'a <script> subtree yields no anchors');

  const cdataTitle = `<html><head><title>Real</title></head><body><![CDATA[<title>Fake</title>]]></body></html>`;
  assert.equal(extractPageFacts(cdataTitle).title, 'Real', 'a CDATA region is not title evidence');

  const commentedTitle = `<html><head><!--<title>Fake</title>--><title>Real</title></head><body><p>${'x'.repeat(250)}</p></body></html>`;
  assert.equal(extractPageFacts(commentedTitle).title, 'Real', 'a commented <title> is not evidence');

  const rawHref = `<html><body><a href="/pt/decks">Decks</a><p>${'x'.repeat(250)}</p></body></html>`;
  assert.deepEqual(extractPageFacts(rawHref).anchors, ['/pt/decks'], 'anchors are raw href values');
});

test('row 3b: server JSON-LD arms — parse, @graph, src, charset, comment and shape failures', () => {
  const good = auditPage({ url: PAGE, status: 200, html: goodPage, robots_txt: 'Allow: /' });
  const goodFinding = findingOf(good, 'json_ld');
  assert.equal(goodFinding?.status, 'pass');
  assert.equal(goodFinding?.severity, 'hard');
  assert.match(goodFinding?.observed ?? '', /Article/, 'the @type is reported');

  const graph = goodPage.replace('{"@type":"Article","headline":"Ordering in a café"}', '{"@graph":[{"@type":"Article"},{"@type":"BreadcrumbList"}]}');
  const graphFinding = findingOf(auditPage({ url: PAGE, status: 200, html: graph, robots_txt: 'Allow: /' }), 'json_ld');
  assert.equal(graphFinding?.status, 'pass');
  assert.match(graphFinding?.observed ?? '', /Article/);
  assert.match(graphFinding?.observed ?? '', /BreadcrumbList/, '@graph types are flattened and reported');

  const broken = goodPage.replace('{"@type":"Article","headline":"Ordering in a café"}', '{not json');
  const brokenFinding = findingOf(auditPage({ url: PAGE, status: 200, html: broken, robots_txt: 'Allow: /' }), 'json_ld');
  assert.equal(brokenFinding?.status, 'fail', 'an unparseable block fails');
  assert.equal(brokenFinding?.severity, 'hard');
  assert.ok(typeof brokenFinding?.detail === 'string' && brokenFinding.detail.length > 0, 'the parse failure carries its reason');

  // A src-form or commented-out block is no block at all: structured data is
  // optional, so its absence passes with observed 'none' (it used to read unknown).
  const sourced = goodPage.replace('<script type="application/ld+json">', '<script src="/x.js" type="application/ld+json">');
  const sourcedFinding = findingOf(auditPage({ url: PAGE, status: 200, html: sourced, robots_txt: 'Allow: /' }), 'json_ld');
  assert.deepEqual([sourcedFinding?.status, sourcedFinding?.observed], ['pass', 'none'], 'a src-form script is not inline evidence');

  const charset = goodPage.replace('type="application/ld+json"', 'type="application/ld+json; charset=utf-8"');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: charset, robots_txt: 'Allow: /' }), 'json_ld'), 'pass', 'a MIME parameter does not hide the block');

  const commented = goodPage.replace('<script type="application/ld+json">', '<!--<script type="application/ld+json">').replace('</script>', '</script>-->');
  const commentedFinding = findingOf(auditPage({ url: PAGE, status: 200, html: commented, robots_txt: 'Allow: /' }), 'json_ld');
  assert.deepEqual([commentedFinding?.status, commentedFinding?.observed], ['pass', 'none'], 'a commented-out block is not server evidence');

  const scalar = goodPage.replace('{"@type":"Article","headline":"Ordering in a café"}', '"just a string"');
  const scalarFinding = findingOf(auditPage({ url: PAGE, status: 200, html: scalar, robots_txt: 'Allow: /' }), 'json_ld');
  assert.equal(scalarFinding?.status, 'fail', 'a non-object block is a shape failure');
  assert.ok(typeof scalarFinding?.detail === 'string' && scalarFinding.detail.length > 0);
});

// ─── Row 3d: no JSON-LD at all ───

test('row 3d: a page with no JSON-LD block passes json_ld with observed none; a broken block still fails, parsed blocks still pass', () => {
  const noJsonLd = goodPage.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '');
  const absent = auditPage({ url: PAGE, status: 200, html: noJsonLd, robots_txt: 'Allow: /' });
  const finding = findingOf(absent, 'json_ld');
  assert.equal(finding?.status, 'pass');
  assert.equal(finding?.observed, 'none');
  assert.equal(finding?.severity, 'hard');
  assert.equal(finding?.detail, null);
  assert.equal(blocked(absent), false);

  // A rendered capture without JSON-LD changes nothing: still no block at all.
  const bothEmpty = findingOf(auditPage({ url: PAGE, status: 200, html: noJsonLd, rendered_html: hydrated, robots_txt: 'Allow: /' }), 'json_ld');
  assert.deepEqual([bothEmpty?.status, bothEmpty?.observed], ['pass', 'none']);

  const broken = noJsonLd.replace('</head>', '<script type="application/ld+json">{not json</script></head>');
  const brokenReport = auditPage({ url: PAGE, status: 200, html: broken, robots_txt: 'Allow: /' });
  assert.deepEqual([statusOf(brokenReport, 'json_ld'), severityOf(brokenReport, 'json_ld')], ['fail', 'hard']);
  assert.equal(blocked(brokenReport), true);

  const parsed = findingOf(auditPage({ url: PAGE, status: 200, html: goodPage, robots_txt: 'Allow: /' }), 'json_ld');
  assert.deepEqual([parsed?.status, parsed?.observed], ['pass', 'Article']);
});

// A client-only block (no server block, a rendered one) is NOT "no block at
// all": the server check stays unknown, unchanged by the absent-case rule.
test('row 3c: a client-only block is rendered_only and the server check stays unknown; a whitespace-different copy is not', () => {
  const clientOnly = auditPage({ url: PAGE, status: 200, html: shellPage, rendered_html: renderedFull, robots_txt: 'Allow: /' });
  assert.equal(clientOnly.json_ld?.server?.length, 0, 'the server capture carries no JSON-LD');
  assert.equal(clientOnly.json_ld?.rendered_only?.length, 1, 'a client-only block is reported as rendered_only');
  assert.match(clientOnly.json_ld?.rendered_only?.[0] ?? '', /FAQPage/);
  assert.equal(statusOf(clientOnly, 'json_ld'), 'unknown', 'the server JSON-LD check is unknown, never a pass, when only the DOM has it');
  assert.equal(severityOf(clientOnly, 'json_ld'), 'hard');

  const whitespaceCopy = goodPage.replace('{"@type":"Article","headline":"Ordering in a café"}', '{ "@type" : "Article" , "headline" : "Ordering in a café" }');
  const reRendered = auditPage({ url: PAGE, status: 200, html: goodPage, rendered_html: whitespaceCopy, robots_txt: 'Allow: /' });
  assert.equal(reRendered.json_ld?.server?.length, 1);
  assert.equal(reRendered.json_ld?.rendered_only?.length, 0, 'a whitespace-different rendered copy is not rendered_only');
});

// ─── Row 4: canonical ───────────────────────────────────────────────────────

test('row 4: canonical — count, absoluteness, expected match, rel token list, defaulting and tracked URL', () => {
  const pass = findingOf(auditPage({ url: PAGE, status: 200, html: goodPage }), 'canonical');
  assert.equal(pass?.status, 'pass');
  assert.equal(pass?.severity, 'hard');
  assert.equal(pass?.observed, PAGE, 'the observed canonical is the href as written');

  const two = goodPage.replace('</head>', `<link rel="canonical" href="${PAGE}/2"></head>`);
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: two }), 'canonical'), 'fail', 'two canonicals fail');

  const relative = goodPage.replace(`href="${PAGE}"`, 'href="/pt/decks/cafe"');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: relative }), 'canonical'), 'fail', 'a relative canonical fails');

  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, expected_canonical: `${PAGE}/other` }), 'canonical'), 'fail', 'a canonical mismatch fails');

  const absent = goodPage.replace(/<link rel="canonical"[^>]*>/, '');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: absent }), 'canonical'), 'fail', 'an absent canonical fails');

  const tokenRel = goodPage.replace('rel="canonical"', 'rel="canonical nofollow"');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: tokenRel, expected_canonical: PAGE }), 'canonical'), 'pass', 'rel is a token list');

  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage }), 'canonical'), 'pass', 'an omitted expected_canonical defaults to the audited url');

  const tracked = findingOf(auditPage({ url: `${PAGE}?utm_source=news`, status: 200, html: goodPage, expected_canonical: PAGE }), 'canonical');
  assert.equal(tracked?.status, 'pass', 'a tracked URL with its clean canonical passes when expected_canonical is supplied');
  assert.equal(tracked?.observed, PAGE);
});

// Example Trading (stranger test, 2026-11-29): `https://trading.example.com/` with canonical `https://trading.example.com`
// raised a blocking mismatch. The two name one URL; `/a` and `/a/` are two URLs.
test('row 4: the canonical compares as a URL — host case, default port and the empty root path match; a trailing slash off the root does not', () => {
  const ORIGIN_ROOT = new URL(PAGE).origin;
  const at = (url, canonical) => statusOf(auditPage({
    url, status: 200, html: goodPage.replace(`href="${PAGE}"`, `href="${canonical}"`),
  }), 'canonical');
  assert.equal(at(`${ORIGIN_ROOT}/`, ORIGIN_ROOT), 'pass', 'the root with and without its slash is one URL');
  assert.equal(at(ORIGIN_ROOT, `${ORIGIN_ROOT}/`), 'pass', 'the same, the other way round');
  assert.equal(at(`${ORIGIN_ROOT}/`, ORIGIN_ROOT.replace('https://', 'https://www.')), 'fail', 'another host stays a mismatch');
  assert.equal(at(PAGE, PAGE.replace(new URL(PAGE).host, new URL(PAGE).host.toUpperCase())), 'pass', 'the host compares without case');
  assert.equal(at(PAGE, PAGE.replace(new URL(PAGE).host, `${new URL(PAGE).host}:443`)), 'pass', 'the default port is no difference');
  assert.equal(at(PAGE, `${PAGE}/`), 'fail', '/a and /a/ are different URLs');
  assert.equal(at(`${PAGE}/`, PAGE), 'fail', '/a/ and /a are different URLs');
  assert.equal(at(PAGE, PAGE.replace(new URL(PAGE).pathname, new URL(PAGE).pathname.toUpperCase())), 'fail', 'the path keeps its case');
  assert.equal(at(PAGE, PAGE.replace('https://', 'http://')), 'fail', 'another scheme stays a mismatch');
  const observed = findingOf(auditPage({ url: `${ORIGIN_ROOT}/`, status: 200, html: goodPage.replace(`href="${PAGE}"`, `href="${ORIGIN_ROOT}"`) }), 'canonical');
  assert.equal(observed?.observed, ORIGIN_ROOT, 'the observed canonical is still the href as written');
});

test('row 4: a page with no canonical is an editorial remark; two, relative or mismatched canonicals still block', () => {
  const absent = auditPage({ url: PAGE, status: 200, html: goodPage.replace(/<link rel="canonical"[^>]*>/, ''), robots_txt: 'User-agent: *\nAllow: /' });
  assert.deepEqual([statusOf(absent, 'canonical'), severityOf(absent, 'canonical')], ['fail', 'editorial'],
    'search engines choose a canonical themselves when none is given');
  assert.equal(blocked(absent), false, 'a missing canonical alone blocks nothing');

  const two = auditPage({ url: PAGE, status: 200, html: goodPage.replace('</head>', `<link rel="canonical" href="${PAGE}/2"></head>`) });
  const relative = auditPage({ url: PAGE, status: 200, html: goodPage.replace(`href="${PAGE}"`, 'href="/pt/decks/cafe"') });
  const elsewhere = auditPage({ url: PAGE, status: 200, html: goodPage, expected_canonical: `${PAGE}/other` });
  for (const [report, why] of [[two, 'two canonicals'], [relative, 'a relative canonical'], [elsewhere, 'a canonical to another URL']]) {
    assert.deepEqual([statusOf(report, 'canonical'), severityOf(report, 'canonical')], ['fail', 'hard'], why);
    assert.equal(blocked(report), true, `${why} blocks`);
  }
});

test('row 4: the known-bad control page (noindex, no title, no canonical) still blocks on its robots noindex; its missing canonical is a remark', () => {
  // The literal control page scripts/audit.mjs audits before every run.
  const controlHtml = '<!doctype html><html><head><meta name="robots" content="noindex"></head>'
    + '<body><h1>seo-machine control</h1><p>A page that must be blocked.</p></body></html>';
  const report = auditPage({ url: 'https://control.seo-machine.invalid/', status: 200, html: controlHtml, rendered_html: null, soft404: null });
  assert.equal(blocked(report), true);
  assert.deepEqual([statusOf(report, 'robots_noindex'), severityOf(report, 'robots_noindex')], ['fail', 'hard']);
  assert.deepEqual([statusOf(report, 'canonical'), severityOf(report, 'canonical')], ['fail', 'editorial']);
});

// ─── Row 5: robots and noindex ──────────────────────────────────────────────

test('row 5: robots — noindex/none tokens, duplicates, robots.txt groups, comments and path matching', () => {
  const withMeta = content => goodPage.replace('</head>', `${content}</head>`);
  const audited = robots_txt => auditPage({ url: PAGE, status: 200, html: goodPage, robots_txt });

  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: withMeta('<meta name="robots" content="noindex, follow">'), robots_txt: null }), 'robots_noindex'), 'fail', 'a noindex meta fails');
  assert.equal(severityOf(auditPage({ url: PAGE, status: 200, html: withMeta('<meta name="robots" content="noindex, follow">'), robots_txt: null }), 'robots_noindex'), 'hard');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: withMeta('<meta name="robots" content="none">'), robots_txt: null }), 'robots_noindex'), 'fail', 'content="none" is a noindex');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: withMeta('<meta name="robots" content="index"><meta name="robots" content="noindex">'), robots_txt: null }), 'robots_noindex'), 'fail', 'a duplicate robots meta carrying noindex fails');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, robots_txt: null }), 'robots_noindex'), 'unknown', 'absent meta and absent robots.txt is unknown');
  assert.equal(severityOf(auditPage({ url: PAGE, status: 200, html: goodPage, robots_txt: null }), 'robots_noindex'), 'hard');

  assert.equal(statusOf(audited('User-agent: *\nAllow: /'), 'robots_noindex'), 'pass', 'an allowing robots.txt passes');
  assert.equal(statusOf(audited('User-agent: *\nDisallow: / # block everything'), 'robots_noindex'), 'fail', 'a trailing comment does not hide Disallow: /');
  assert.equal(statusOf(audited('User-agent: Googlebot\nDisallow: /\nUser-agent: *\nAllow: /'), 'robots_noindex'), 'pass', 'a non-* UA group is ignored');
  assert.equal(statusOf(audited('User-agent: *\nDisallow: /pt/'), 'robots_noindex'), 'fail', 'a path-scoped disallow matching the audited path fails');
  assert.equal(statusOf(audited('User-agent: *\nDisallow: /pt/decks/secret'), 'robots_noindex'), 'pass', 'a disallow for another path does not fail the page');
  assert.equal(statusOf(audited('User-agent: *\nDisallow: /pt/\nAllow: /pt/decks/'), 'robots_noindex'), 'pass', 'the longest matching path wins, not the first rule');
});

// ─── Row 6: soft 404 ────────────────────────────────────────────────────────

test('row 6: soft 404 — the fingerprint fails a 200, a clean 200 passes, a blank marker is absent', () => {
  const clean = findingOf(auditPage({ url: PAGE, status: 200, html: goodPage, soft404: 'Page not found' }), 'status');
  assert.equal(clean?.status, 'pass', 'a 200 without the fingerprint passes');
  assert.equal(clean?.severity, 'hard');

  const shelled = findingOf(auditPage({ url: PAGE, status: 200, html: goodPage.replace('Um galão', 'Page not found'), soft404: 'Page not found' }), 'status');
  assert.equal(shelled?.status, 'fail', 'a 200 matching the soft-404 fingerprint fails');
  assert.ok(typeof shelled?.detail === 'string' && shelled.detail.length > 0, 'the soft-404 arm carries its reason');

  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, soft404: '' }), 'status'), 'pass', 'a blank soft-404 marker is treated as absent');
});

// ─── Row 7: locale and hreflang ─────────────────────────────────────────────

test('row 7: locale and hreflang — exactness, subtags, reciprocity and the self-reference', () => {
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, expected_locale: 'en' }), 'locale'), 'fail', 'a lang mismatch fails');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage.replace('lang="pt"', 'lang="pt-BR"'), expected_locale: 'pt' }), 'locale'), 'pass', 'a language subtag matches its family');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage }), 'locale'), 'not_applicable', 'an absent expected_locale is not applicable');

  const reciprocal = findingOf(auditPage({ url: PAGE, status: 200, html: goodPage, expected_locale: 'pt', locale_group: GROUP }), 'hreflang');
  assert.equal(reciprocal?.status, 'pass', 'a reciprocal group passes');
  assert.equal(reciprocal?.severity, 'editorial');

  const nonReciprocal = goodPage.replace(`<link rel="alternate" hreflang="en" href="${EN_PAGE}">`, '');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: nonReciprocal, expected_locale: 'pt', locale_group: GROUP }), 'hreflang'), 'fail', 'a non-reciprocal peer fails');

  const noSelf = goodPage.replace(`<link rel="alternate" hreflang="pt" href="${PAGE}">`, '');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: noSelf, expected_locale: 'pt', locale_group: GROUP }), 'hreflang'), 'fail', 'a missing self-referencing alternate fails');

  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage }), 'hreflang'), 'not_applicable', 'missing group data is not_applicable');
});

// ─── Row 8: blocking semantics, status arms, links ──────────────────────────

test('row 8: blocked() is true iff a hard check fails; unknown defers; boilerplate counts; anchors resolve by origin', () => {
  // A page without JSON-LD now passes json_ld (row 3d), so the hard unknown
  // here is robots_noindex: no robots meta and no robots.txt supplied.
  const unknownHard = auditPage({ url: PAGE, status: 200, html: goodPage, robots_txt: null });
  assert.equal(statusOf(unknownHard, 'robots_noindex'), 'unknown');
  assert.equal(severityOf(unknownHard, 'robots_noindex'), 'hard', 'a hard unknown is surfaced');
  assert.equal(blocked(unknownHard), false, 'a hard unknown does not block');

  const noTitle = goodPage.replace(/<title>[\s\S]*?<\/title>/, '');
  const editorial = auditPage({ url: PAGE, status: 200, html: noTitle, robots_txt: 'Allow: /' });
  assert.equal(statusOf(editorial, 'title'), 'fail');
  assert.equal(severityOf(editorial, 'title'), 'editorial');
  assert.equal(blocked(editorial), false, 'an editorial failure alone does not block');

  const noStatus = auditPage({ url: PAGE, html: goodPage, robots_txt: 'Allow: /' });
  assert.equal(statusOf(noStatus, 'status'), 'unknown', 'an absent status is unknown');
  assert.equal(severityOf(noStatus, 'status'), 'hard');
  assert.equal(blocked(noStatus), false, 'an absent status does not block');

  assert.equal(statusOf(auditPage({ url: PAGE, status: 404, html: goodPage, robots_txt: 'Allow: /' }), 'status'), 'fail');
  assert.equal(blocked(auditPage({ url: PAGE, status: 404, html: goodPage, robots_txt: 'Allow: /' })), true, 'a 404 blocks');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 500, html: goodPage, robots_txt: 'Allow: /' }), 'status'), 'fail');
  assert.equal(blocked(auditPage({ url: PAGE, status: 500, html: goodPage, robots_txt: 'Allow: /' })), true, 'a 500 blocks');

  const boilerplate = `<!doctype html><html lang="pt"><head><title>T</title></head><body><nav>${'Navigation chrome text. '.repeat(12)}</nav><footer>${'Footer chrome text. '.repeat(12)}</footer></body></html>`;
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: boilerplate, robots_txt: 'Allow: /' }), 'useful_text'), 'pass', 'useful_text is length-only: nav/footer chrome counts (pinned limitation)');

  const evilAnchor = goodPage.replace(`<a href="${ORIGIN}/pt/decks">Decks</a>`, `<a href="${ORIGIN}.evil.com/pt/decks">evil</a>`);
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: evilAnchor, robots_txt: 'Allow: /' }), 'internal_links'), 'fail', 'an evil-suffix host is not a same-origin anchor');

  const relAnchor = goodPage.replace(`<a href="${ORIGIN}/pt/decks">Decks</a>`, '<a href="/pt/decks">Decks</a>');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: relAnchor, robots_txt: 'Allow: /' }), 'internal_links'), 'pass', 'a relative anchor resolves against the page URL');
});

// ─── Row 9: the sitemap validator ───────────────────────────────────────────

test('row 9a: valid sitemap entries are preserved untouched, rejections carry their reasons and never leak', () => {
  const validated = validateSitemap({ xml: SITEMAP, ...SITEMAP_INPUT });
  assert.equal(validated.ok, true, JSON.stringify(validated.rejected));
  assert.equal(validated.entries?.length, 2, 'every valid entry is preserved');
  assert.deepEqual(validated.entries?.[0], { url: PAGE, lastmod: '2031-01-01T00:00:00.000Z' });
  assert.deepEqual(validated.entries?.[1], { url: `${ORIGIN}/pt/decks/another`, lastmod: null });
  assert.equal(validated.rejected?.length, 5);
  assert.equal(reasonOf(validated, `${ORIGIN}/s/private-token`), 'private');
  assert.equal(reasonOf(validated, 'https://other.example/pt/decks'), 'cross_origin');
  assert.equal(reasonOf(validated, `${ORIGIN}/pt/decks/redirected`), 'redirect');
  assert.equal(reasonOf(validated, `${ORIGIN}/pt/decks/noncanonical`), 'noncanonical');
  assert.equal(reasonOf(validated, `${ORIGIN}/pt/decks/noindex`), 'noindex');
  assert.equal(
    (validated.entries ?? []).every(entry => !(validated.rejected ?? []).some(rejected => rejected.url === entry.url)),
    true,
    'a rejected URL never appears in the entries');
});

test('row 9b: malformed XML, an unterminated <url> and a misconfigured call refuse FORMAT', () => {
  const malformed = validateSitemap({ xml: 'not xml', origin: ORIGIN, allowed_path_prefixes: ['/'] });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, 'FORMAT');
  assert.equal(malformed.path, '/xml');

  const openUrlset = validateSitemap({ xml: `${XML_HEAD}<urlset>${u(PAGE)}`, origin: ORIGIN, allowed_path_prefixes: ['/'] });
  assert.equal(openUrlset.ok, false);
  assert.equal(openUrlset.code, 'FORMAT');
  assert.equal(openUrlset.path, '/xml', 'an unterminated <url> block refuses FORMAT');

  const openUrl = validateSitemap({ xml: `${XML_HEAD}<urlset><url><loc>${PAGE}</loc></urlset>`, origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(openUrl.ok, false);
  assert.equal(openUrl.code, 'FORMAT');
  assert.equal(openUrl.path, '/xml', 'an unterminated <url> with a closed urlset still refuses FORMAT');

  const relativeLoc = validateSitemap({ xml: urlset(u('/pt/decks/cafe')), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(relativeLoc.rejected?.[0]?.reason, 'malformed', 'a relative loc is malformed');

  const emptyPrefixes = validateSitemap({ xml: SITEMAP, origin: ORIGIN, allowed_path_prefixes: [] });
  assert.equal(emptyPrefixes.ok, false);
  assert.equal(emptyPrefixes.code, 'FORMAT');
  assert.equal(emptyPrefixes.path, '/config', 'empty prefixes refuse the call (silent misconfiguration)');

  const badOrigin = validateSitemap({ xml: SITEMAP, origin: 'not a url', allowed_path_prefixes: ['/'] });
  assert.equal(badOrigin.ok, false);
  assert.equal(badOrigin.code, 'FORMAT');
  assert.equal(badOrigin.path, '/config', 'a non-absolute origin refuses the call');
});

test('row 9c: segment-safe paths, parsed origins, entity/CDATA locs, lastmod validation and the pinned reason order', () => {
  const segment = validateSitemap({ xml: urlset(u(`${ORIGIN}/pt/decks/x`)), origin: ORIGIN, allowed_path_prefixes: ['/pt/deck'] });
  assert.equal(segment.rejected?.length, 1);
  assert.equal(segment.rejected?.[0]?.reason, 'private', 'the prefix /pt/deck does not admit /pt/decks/x');
  assert.equal(segment.entries?.length, 0);

  const exactIndex = validateSitemap({ xml: urlset(u(`${ORIGIN}/pt/decks`)), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(exactIndex.ok, true);
  assert.equal(exactIndex.entries?.length, 1, 'the config-form prefix admits the exact index');
  assert.equal(exactIndex.entries?.[0]?.url, `${ORIGIN}/pt/decks`);

  const evilSuffix = validateSitemap({ xml: urlset(u('https://synthetic.example.evil.com/pt/decks/x')), origin: ORIGIN, allowed_path_prefixes: ['/'] });
  assert.equal(evilSuffix.rejected?.length, 1);
  assert.equal(evilSuffix.rejected?.[0]?.reason, 'cross_origin', 'a string-prefix origin does not admit an evil-suffix host');

  const portVariant = validateSitemap({ xml: urlset(u('https://synthetic.example:8443/pt/decks/x')), origin: ORIGIN, allowed_path_prefixes: ['/'] });
  assert.equal(portVariant.rejected?.length, 1);
  assert.equal(portVariant.rejected?.[0]?.reason, 'cross_origin', 'a port variant is a different origin');

  const decoded = validateSitemap({ xml: urlset(u(`${ORIGIN}/pt/decks/a&amp;b`)), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(decoded.ok, true);
  assert.equal(decoded.entries?.[0]?.url, `${ORIGIN}/pt/decks/a&b`, 'entities in loc are decoded');

  const cdata = validateSitemap({ xml: urlset(`<url><loc><![CDATA[${PAGE}]]></loc></url>`), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(cdata.ok, true);
  assert.equal(cdata.entries?.[0]?.url, PAGE, 'a CDATA loc is parsed');
  assert.equal(cdata.entries?.length, 1);

  const badLastmod = validateSitemap({ xml: urlset(u(`${ORIGIN}/pt/decks/x`, 'not-a-date')), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(badLastmod.rejected?.[0]?.reason, 'lastmod', 'an invalid lastmod rejects the entry');

  const duplicate = validateSitemap({ xml: urlset(u(PAGE) + u(PAGE)), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.entries?.length, 1, 'duplicate locs collapse to the first occurrence');
  assert.equal(duplicate.entries?.[0]?.url, PAGE);

  const commented = validateSitemap({ xml: `${XML_HEAD}<!-- generated -->${urlset(u(PAGE))}<!-- end -->`, origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(commented.ok, true);
  assert.equal(commented.entries?.length, 1, 'comments around the root are legal');

  const noLoc = validateSitemap({ xml: urlset('<url></url>'), origin: ORIGIN, allowed_path_prefixes: ['/'] });
  assert.equal(noLoc.rejected?.[0]?.reason, 'malformed', 'a block with no loc is malformed');

  const orderProbe = validateSitemap({ xml: urlset(u('https://other.example/x', 'not-a-date')), origin: ORIGIN, allowed_path_prefixes: ['/'] });
  assert.equal(orderProbe.rejected?.length, 1);
  assert.equal(orderProbe.rejected?.[0]?.reason, 'lastmod', 'the reason order is pinned: lastmod before cross_origin');
});

// ─── Row 10: determinism ────────────────────────────────────────────────────

test('row 10: the same input yields byte-identical reports and sitemap results', () => {
  assert.equal(JSON.stringify(auditPage(GOOD_INPUT)), JSON.stringify(auditPage(GOOD_INPUT)), 'the audit report is byte-identical across runs');
  assert.equal(
    JSON.stringify(validateSitemap({ xml: SITEMAP, ...SITEMAP_INPUT })),
    JSON.stringify(validateSitemap({ xml: SITEMAP, ...SITEMAP_INPUT })),
    'the sitemap result is byte-identical across runs');
  assert.equal(JSON.stringify(extractPageFacts(goodPage)), JSON.stringify(extractPageFacts(goodPage)), 'extraction is deterministic');
});

// ─── Row 11: repair-round coverage ────────────────────────────

test('row 11: the repair-round edge arms — boundaries, blank options, entities and loc leniency', () => {
  const at200 = `<html><body><p>${'x'.repeat(200)}</p></body></html>`;
  const at199 = `<html><body><p>${'x'.repeat(199)}</p></body></html>`;
  const report200 = auditPage({ url: PAGE, status: 200, html: at200, rendered_html: null });
  const report199 = auditPage({ url: PAGE, status: 200, html: at199, rendered_html: null });
  assert.equal(statusOf(report200, 'useful_text'), 'pass');
  assert.equal(report200.raw_shell, false);
  assert.equal(statusOf(report199, 'useful_text'), 'fail');
  assert.equal(report199.raw_shell, true);

  const relativeBoth = auditPage({ url: PAGE, status: 200, html: goodPage.replace(`href="${PAGE}"`, 'href="/pt/decks/cafe"'), rendered_html: null, expected_canonical: '/pt/decks/cafe' });
  assert.equal(statusOf(relativeBoth, 'canonical'), 'fail');

  const noindexMeta = goodPage.replace('</head>', '<meta name="robots" content="noindex"></head>');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: noindexMeta, rendered_html: null, robots_txt: 'User-agent: *\nAllow: /' }), 'robots_noindex'), 'fail');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, rendered_html: null, robots_txt: 'User-agent: *\nDisallow: /pt/\nAllow: /pt/' }), 'robots_noindex'), 'pass');

  assert.equal(statusOf(auditPage({ url: PAGE, status: 301, html: goodPage, rendered_html: null }), 'status'), 'fail');

  const blankTitle = goodPage.replace(/<title>[^<]*<\/title>/, '<title></title>');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: blankTitle, rendered_html: null }), 'title'), 'fail');
  const blankDescription = goodPage.replace('content="A usable deck for ordering coffee."', 'content=""');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: blankDescription, rendered_html: null }), 'description'), 'fail');

  const hrefLess = extractPageFacts(goodPage.replace(`<link rel="alternate" hreflang="en" href="${EN_PAGE}">`, '<link rel="alternate" hreflang="en">'));
  assert.deepEqual(hrefLess.hreflangs.map(entry => entry.hreflang), ['pt']);
  const selfTwice = auditPage({ url: PAGE, status: 200, html: goodPage, rendered_html: null, expected_locale: 'pt', locale_group: [{ locale: 'pt', url: PAGE }, { locale: 'pt', url: PAGE }, { locale: 'en', url: EN_PAGE }] });
  assert.equal(statusOf(selfTwice, 'hreflang'), 'pass');

  const twoH1 = goodPage.replace('</h1>', '</h1><h1>Second</h1>');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: twoH1, rendered_html: null }), 'h1'), 'fail');

  const trailingAngle = `<html><body><p>${'x'.repeat(150)}</p>${'y'.repeat(80)} <`;
  const trailingFacts = extractPageFacts(trailingAngle);
  assert.ok(trailingFacts.text.includes('y'.repeat(80)), 'text after a bare < is kept');

  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, rendered_html: null, expected_locale: '' }), 'locale'), 'not_applicable');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, rendered_html: null, locale_group: [] }), 'hreflang'), 'not_applicable');

  const shadowed = extractPageFacts('<a onclick="location.href=\'/bad\'" href="/good">x</a>');
  assert.deepEqual(shadowed.anchors, ['/good']);
  assert.equal(extractPageFacts('<html data-lang="en" lang="pt"></html>').lang, 'pt');
  const shadowedCanonical = extractPageFacts(`<link data-x="href='/bad'" rel="canonical" href="${PAGE}">`);
  assert.deepEqual(shadowedCanonical.canonicals, [PAGE], 'a quoted value carrying href= cannot shadow the real canonical');
  assert.equal(extractPageFacts('<a class="x"href="/y">z</a>').anchors[0], '/y', 'a missing space between attributes does not lose the later one');
  assert.equal(extractPageFacts('<link/rel="alternate" hreflang="fr" href="/fr/a">').hreflangs[0]?.href, '/fr/a', 'a slash before the first attribute is junk');

  const twoLocs = validateSitemap({ xml: urlset(`<url><loc>${PAGE}</loc><loc>${EN_PAGE}</loc></url>`), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(twoLocs.rejected?.[0]?.reason, 'malformed');
  const doubleEncoded = validateSitemap({ xml: urlset(u(`${ORIGIN}/pt/decks/a&amp;lt;b`)), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(doubleEncoded.entries?.[0]?.url, `${ORIGIN}/pt/decks/a&lt;b`);
  const midCdata = validateSitemap({ xml: urlset(`<url><loc>${ORIGIN}/pt/decks/a<![CDATA[${ORIGIN}/pt/decks/b]]>suffix</loc></url>`), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(midCdata.rejected?.length, 1, 'a loc whose value carries markup is malformed');
  assert.equal(midCdata.rejected?.[0]?.reason, 'malformed');
  const noDeclaration = validateSitemap({ xml: `<urlset>${u(PAGE)}</urlset>`, origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(noDeclaration.ok, true);
  assert.equal(noDeclaration.entries?.[0]?.url, PAGE);
  const twoRoots = validateSitemap({ xml: `${urlset(u(PAGE))}${urlset(u(EN_PAGE))}`, origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(twoRoots.code, 'FORMAT');
});

// ─── Row 11b: the additive X-Robots-Tag arm ─────────────────────
// `AuditInput` gains `x_robots_tag?: string | null`; the `robots_noindex`
// cascade becomes: any evidence carrying a `noindex`/`none` token → fail; else
// if any evidence is present → pass; else the robots_txt arm. The header is
// token-matched trimmed and lowercased, counts as present when non-empty after
// trimming, and outrides a robots.txt disallow for ANY non-empty directive
// value. A bot-scoped directive is global only with a token delimiter.

test('row 11b: the X-Robots-Tag truth table — tokens, presence, the outride and the headerless byte-identity', () => {
  const metaTag = content => goodPage.replace('</head>', `<meta name="robots" content="${content}"></head>`);
  const arm = (html, header, robots_txt) => statusOf(
    auditPage({ url: PAGE, status: 200, html, rendered_html: null, robots_txt, x_robots_tag: header }),
    'robots_noindex');
  const headerOnly = (header, robots_txt = null) => arm(goodPage, header, robots_txt);

  // The header alone: any noindex/none token fails, in any case, in a list.
  assert.equal(headerOnly('noindex'), 'fail');
  assert.equal(headerOnly('NOINDEX'), 'fail', 'the token match is case-insensitive');
  assert.equal(headerOnly('none'), 'fail', '`none` is a noindex token');
  assert.equal(headerOnly('noindex, nofollow'), 'fail', 'a directive list is token-matched');
  assert.equal(headerOnly('index'), 'pass', 'a bare index header passes');
  // A bot-scoped directive is global only when the token is delimited.
  assert.equal(headerOnly('googlebot: noindex'), 'fail', 'a delimited bot-scoped noindex counts as global');
  assert.equal(headerOnly('googlebot:noindex'), 'pass', 'no delimiter: present-but-allow');
  // Presence: '' and whitespace-only are absent, not evidence.
  assert.equal(headerOnly(''), 'unknown', 'an empty header is absent');
  assert.equal(headerOnly('   '), 'unknown', 'a whitespace-only header is absent');
  // The header outrides the robots.txt disallow for any non-empty directive.
  assert.equal(headerOnly('noindex', 'User-agent: *\nDisallow: /pt/'), 'fail', 'a noindex header fails regardless of robots.txt');
  assert.equal(headerOnly('index', 'User-agent: *\nDisallow: /pt/'), 'pass', 'the header outrides the disallow');
  assert.equal(headerOnly('noarchive', 'User-agent: *\nDisallow: /pt/'), 'pass', 'any other non-empty directive outrides');
  assert.equal(headerOnly('max-snippet:-1', 'User-agent: *\nDisallow: /pt/'), 'pass', 'a max-snippet directive outrides');

  // The meta column of the truth table.
  assert.equal(arm(metaTag('noindex'), 'index', 'User-agent: *\nAllow: /'), 'fail', 'a noindex meta wins over a header');
  assert.equal(arm(metaTag('index'), 'noindex', null), 'fail', 'a header noindex fails a meta index');
  assert.equal(arm(metaTag('index'), 'none', 'User-agent: *\nDisallow: /pt/'), 'fail', 'a header none fails a meta index');
  assert.equal(arm(metaTag('index'), 'index', 'User-agent: *\nDisallow: /pt/'), 'pass', 'meta and header index pass');
  assert.equal(headerOnly('noindex', 'User-agent: *\nAllow: /'), 'fail', 'an absent meta with a noindex header fails');
  assert.equal(arm(goodPage, null, null), 'unknown', 'absent everywhere is unknown');

  // The presence rule survives: a meta whose content trims to empty remains
  // present (pass, with the observed content), header or no header.
  const blankMeta = findingOf(auditPage({ url: PAGE, status: 200, html: metaTag(''), rendered_html: null, robots_txt: 'User-agent: *\nDisallow: /pt/' }), 'robots_noindex');
  assert.equal(blankMeta?.status, 'pass', 'a blank meta is present evidence, so the disallow does not apply');
  assert.equal(blankMeta?.observed, '', 'the observed content is the empty string');
  assert.equal(arm(metaTag(' '), null, null), 'pass', 'a whitespace meta is present evidence');
  assert.equal(arm(metaTag(''), 'noindex', null), 'fail', 'the header noindex still fails a present-but-blank meta');

  // The observed evidence names the header source.
  const observed = findingOf(auditPage({ url: PAGE, status: 200, html: goodPage, rendered_html: null, robots_txt: null, x_robots_tag: 'noindex' }), 'robots_noindex');
  assert.equal(observed?.status, 'fail');
  assert.match(observed?.observed ?? '', /header:?\s*noindex/i, 'the observed string names the header evidence');

  // No header supplied ⇒ every existing row is byte-identical: a null,
  // empty or whitespace header is indistinguishable from the omitted property.
  const headerless = { url: PAGE, status: 200, html: goodPage, rendered_html: null, robots_txt: 'User-agent: *\nDisallow: /pt/' };
  assert.equal(JSON.stringify(auditPage({ ...headerless, x_robots_tag: null })), JSON.stringify(auditPage(headerless)), 'a null header is byte-identical to the headerless report');
  assert.equal(JSON.stringify(auditPage({ ...headerless, x_robots_tag: '' })), JSON.stringify(auditPage(headerless)), 'an empty header is byte-identical to the headerless report');
  assert.equal(JSON.stringify(auditPage({ ...headerless, x_robots_tag: '  ' })), JSON.stringify(auditPage(headerless)), 'a whitespace-only header is byte-identical to the headerless report');
  assert.equal(statusOf(auditPage(headerless), 'robots_noindex'), 'fail', 'the disallow arm is unchanged');
  assert.equal(statusOf(auditPage({ url: PAGE, status: 200, html: goodPage, rendered_html: null, robots_txt: 'User-agent: *\nAllow: /' }), 'robots_noindex'), 'pass', 'the allow arm is unchanged');
});

test('row 12: adversarial markup is processed in linear time', { timeout: 5000 }, () => {
  const started = Date.now();
  const facts = extractPageFacts('<!--'.repeat(250000));
  assert.equal(typeof facts.text, 'string');
  const openers = extractPageFacts('<a'.repeat(200000));
  assert.equal(openers.h1, 0);
  const scripts = extractPageFacts('<script>'.repeat(40000));
  assert.equal(scripts.json_ld.length, 0);
  const scriptClose = extractPageFacts('<script>'.repeat(20000) + '</script>');
  assert.equal(scriptClose.json_ld.length, 0);
  const locs = validateSitemap({ xml: urlset(`<url>${'<loc>'.repeat(125000)}</url>`), origin: ORIGIN, allowed_path_prefixes: ['/'] });
  assert.equal(locs.rejected?.[0]?.reason, 'malformed');
  const lastmods = validateSitemap({ xml: urlset(`<url><loc>${PAGE}</loc>${'<lastmod>'.repeat(62500)}</url>`), origin: ORIGIN, allowed_path_prefixes: ['/pt/decks/'] });
  assert.equal(lastmods.ok, true);
  assert.ok(Date.now() - started < 5000, 'degenerate markup must not hit quadratic rescans');
});

test('the h1 finding says in words what is wrong, in the report language (en by default)', () => {
  const h1Of = (html, extra = {}) => findingOf(auditPage({ url: PAGE, status: 200, html, rendered_html: null, ...extra }), 'h1');
  const threeH1 = goodPage.replace('</h1>', '</h1><h1>Second</h1><h1>Third</h1>');
  const noH1 = goodPage.replace(/<h1>[^<]*<\/h1>/, '');

  assert.equal(h1Of(threeH1).detail, '3 h1 instead of one');
  assert.equal(h1Of(threeH1, { report_locale: 'en' }).detail, '3 h1 instead of one');
  assert.equal(h1Of(threeH1, { report_locale: 'ru' }).detail, '3 h1 вместо одного');
  assert.equal(h1Of(noH1).detail, 'no h1');
  assert.equal(h1Of(noH1, { report_locale: 'ru' }).detail, 'нет h1');
  // An unknown report language falls back to English.
  assert.equal(h1Of(noH1, { report_locale: 'de' }).detail, 'no h1');
  // The count stays in `observed`; a passing h1 carries no detail.
  assert.equal(h1Of(threeH1).observed, '3');
  assert.equal(h1Of(goodPage).status, 'pass');
  assert.equal(h1Of(goodPage).detail, null);
});
