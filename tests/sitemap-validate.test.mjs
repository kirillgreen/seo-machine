// The `validateSitemap` parts of seo-machine's sitemap suite
// (`tests/acceptance/current/sitemap.test.mjs`, tag `archive/v0-platform`).
// There the validator is the emission self-check inside `emitSitemap`:
// the generator builds the document with `buildSitemap`, then refuses FORMAT
// whenever `validateSitemap` refuses the document or rejects any entry. The
// generator is not part of this repo, so each case feeds `validateSitemap` the
// exact document `buildSitemap` emitted for the old row's entries (captured
// verbatim from seo-machine `dist/sitemap.js`) and asserts the validator result
// that drove the old row's outcome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSitemap } from '../scripts/lib/audit.mjs';

const ORIGIN = 'https://synthetic.example';
const PREFIXES = ['/pt/decks/'];
const LAST_MOD = '2031-01-02T00:00:00.000Z';

// The 16a document grammar: the declaration, a urlset carrying the sitemap and
// xhtml namespaces, entries sorted by URL, an optional <lastmod> and the
// same-origin <xhtml:link> alternates.
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const URLSET_OPEN = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">';
const document = urls => `${XML_HEAD}${URLSET_OPEN}${urls}</urlset>`;
const loc = url => `<url><loc>${url}</loc></url>`;

// `buildSitemap(ENTRIES)` for the old suite's two entries: `/pt/decks/cafe`
// (lastmod + an `en` alternate) and `/pt/decks/bars` (null lastmod).
const EMITTED = document(
  loc(`${ORIGIN}/pt/decks/bars`) +
  `<url><loc>${ORIGIN}/pt/decks/cafe</loc><lastmod>${LAST_MOD}</lastmod>` +
  `<xhtml:link rel="alternate" hreflang="en" href="${ORIGIN}/en/decks/cafe"/></url>`);

test('row 3: the emitted 16a document passes the accepted validateSitemap self-check', () => {
  const validated = validateSitemap({ xml: EMITTED, origin: ORIGIN, allowed_path_prefixes: PREFIXES });
  assert.equal(validated.ok, true, JSON.stringify(validated));
  assert.equal(validated.rejected.length, 0);
  assert.deepEqual(validated.entries, [
    { url: `${ORIGIN}/pt/decks/bars`, lastmod: null },
    { url: `${ORIGIN}/pt/decks/cafe`, lastmod: LAST_MOD },
  ], 'both entries survive; the xhtml:link alternate is not a loc');
});

test('row 3: an entry outside the origin or outside the declared prefixes is rejected — the reason behind the emit FORMAT refusal', () => {
  const offOrigin = validateSitemap({ xml: document(loc('https://evil.example/pt/decks/x')), origin: ORIGIN, allowed_path_prefixes: PREFIXES });
  assert.equal(offOrigin.ok, true);
  assert.deepEqual(offOrigin.entries, []);
  assert.deepEqual(offOrigin.rejected, [{ url: 'https://evil.example/pt/decks/x', reason: 'cross_origin' }]);

  const offPrefix = validateSitemap({ xml: document(loc(`${ORIGIN}/pt/private/secret`)), origin: ORIGIN, allowed_path_prefixes: PREFIXES });
  assert.equal(offPrefix.ok, true);
  assert.deepEqual(offPrefix.entries, []);
  assert.deepEqual(offPrefix.rejected, [{ url: `${ORIGIN}/pt/private/secret`, reason: 'private' }]);
});

test('row 4/A26: a URL in any of the three evidence sets is rejected with its reason', () => {
  const hint = `${ORIGIN}/pt/decks/hint`;
  const xml = document(loc(hint));
  const clean = validateSitemap({ xml, origin: ORIGIN, allowed_path_prefixes: PREFIXES });
  assert.deepEqual(clean.entries, [{ url: hint, lastmod: null }], 'the control: no evidence, no rejection');
  for (const [key, reason] of [['redirect_urls', 'redirect'], ['noncanonical_urls', 'noncanonical'], ['noindex_urls', 'noindex']]) {
    const rejected = validateSitemap({ xml, origin: ORIGIN, allowed_path_prefixes: PREFIXES, [key]: [hint] });
    assert.equal(rejected.ok, true, key);
    assert.deepEqual(rejected.entries, [], `${key} must reject`);
    assert.deepEqual(rejected.rejected, [{ url: hint, reason }], key);
  }
});

test('row 4 / repair: a same-origin cross-prefix alternate and a percent-encoded path pass the self-check', () => {
  const crossPrefix = validateSitemap({
    xml: document(`<url><loc>${ORIGIN}/pt/decks/a</loc><xhtml:link rel="alternate" hreflang="en" href="${ORIGIN}/en/decks/a"/></url>`),
    origin: ORIGIN, allowed_path_prefixes: PREFIXES,
  });
  assert.equal(crossPrefix.ok, true);
  assert.equal(crossPrefix.rejected.length, 0, 'an alternate outside the loc prefixes is not checked as a loc');
  assert.deepEqual(crossPrefix.entries, [{ url: `${ORIGIN}/pt/decks/a`, lastmod: null }]);

  const encodedUrl = `${ORIGIN}/pt/decks/%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82`;
  const encoded = validateSitemap({ xml: document(loc(encodedUrl)), origin: ORIGIN, allowed_path_prefixes: PREFIXES });
  assert.equal(encoded.ok, true);
  assert.equal(encoded.rejected.length, 0, 'a percent-encoded path passes');
  assert.deepEqual(encoded.entries, [{ url: encodedUrl, lastmod: null }]);
});
