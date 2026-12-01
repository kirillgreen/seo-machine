// Conversions CSV reader — acceptance tests for scripts/lib/csv.mjs.
// Pure module: no mocks, no fs. Literal inputs; exact-value assertions.
// readConversions takes parseCsv-shaped rows (header first) so each test pins
// one layer; the result is read field by field (rows / dated / skipped) and
// does not pin any extra fields the implementation may add.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseCsv, readConversions } from '../scripts/lib/csv.mjs';

const WINDOW = { startDate: '2026-09-15', endDate: '2026-10-12' };

const read = (rows) => readConversions(rows, { window: WINDOW });

// ─── Acceptance criteria ───

test('parseCsv returns string cells — CRLF, quoted comma, doubled quotes, embedded newline, BOM, no trailing empty row', () => {
  assert.deepEqual(parseCsv('a,b\r\n1,"x, y"\n'), [
    ['a', 'b'],
    ['1', 'x, y'],
  ]);
  assert.deepEqual(parseCsv('"say ""hi"""'), [['say "hi"']]);
  assert.deepEqual(parseCsv('a\n"1\n2"'), [['a'], ['1\n2']]);
  assert.deepEqual(parseCsv('﻿ref,signups\r\nseo-a,1\r\n'), [
    ['ref', 'signups'],
    ['seo-a', '1'],
  ]);
});

test('delimiter from the first line outside quotes — semicolon, tab, comma on a tie or when none occurs', () => {
  assert.deepEqual(parseCsv('ref;signups\nseo-a;2'), [
    ['ref', 'signups'],
    ['seo-a', '2'],
  ]);
  assert.deepEqual(parseCsv('ref\tsignups\nseo-a\t2\n'), [
    ['ref', 'signups'],
    ['seo-a', '2'],
  ]);
  // Two commas inside quotes, one semicolon outside → semicolon wins.
  assert.deepEqual(parseCsv('"a,b,c";ref\nx;seo-a'), [
    ['a,b,c', 'ref'],
    ['x', 'seo-a'],
  ]);
  // Tie (one comma, one semicolon) → comma.
  assert.deepEqual(parseCsv('a,b;c\n1,2;3'), [
    ['a', 'b;c'],
    ['1', '2;3'],
  ]);
  // No delimiter in the first line → comma.
  assert.deepEqual(parseCsv('ref\nseo-a,x'), [['ref'], ['seo-a', 'x']]);
});

test('header cells are normalised and aliases resolve ref / signups / cta clicks / date', () => {
  // `Ref,CTA Clicks,Created-At` — all three resolve.
  const a = read([
    ['Ref', 'CTA Clicks', 'Created-At'],
    ['seo-a', '3', '2026-10-01'],
    ['seo-a', '2', '2026-08-01'], // out of window → proves the date column resolved
  ]);
  assert.deepEqual(a.rows, [{ ref: 'seo-a', signups: null, ctaClicks: 3 }]);
  assert.equal(a.dated, true);

  // utm_source / registrations / timestamp, with padding and a run of spaces.
  const b = read([
    ['  UTM_Source ', 'Registrations', 'Timestamp'],
    ['seo-b', '4', '2026-09-20T10:00:00Z'],
  ]);
  assert.deepEqual(b.rows, [{ ref: 'seo-b', signups: 4, ctaClicks: null }]);
  assert.equal(b.dated, true);

  // ref / clicks / date, with `Signups` in mixed case.
  const c = read([
    ['ref', 'Signups', 'clicks', 'date'],
    ['seo-c', '1', '7', '2026-10-12'],
  ]);
  assert.deepEqual(c.rows, [{ ref: 'seo-c', signups: 1, ctaClicks: 7 }]);
  assert.equal(c.dated, true);

  // A run of spaces and hyphens collapses to one underscore: `Created  -  At` → created_at.
  const d = read([
    ['ref', 'Created  -  At'],
    ['seo-d', '2026-10-02'],
    ['seo-d', '2026-01-02'],
  ]);
  assert.deepEqual(d.rows, [{ ref: 'seo-d', signups: 1, ctaClicks: null }]);
  assert.equal(d.dated, true);
});

test('event shape — each seo- row is one signup, refs trimmed, prefix case-sensitive, sorted by ref', () => {
  const result = read([['ref'], ['seo-b'], ['seo-a'], [' seo-b '], ['direct'], [''], ['SEO-c'], ['seo-a']]);
  assert.deepEqual(result.rows, [
    { ref: 'seo-a', signups: 2, ctaClicks: null },
    { ref: 'seo-b', signups: 2, ctaClicks: null },
  ]);
  assert.equal(result.dated, false);
  assert.equal(result.skipped, 0);

  // The spec's literal example.
  const spec = read([['ref'], ['seo-a'], ['seo-b'], ['seo-a'], ['direct'], ['']]);
  assert.deepEqual(spec.rows, [
    { ref: 'seo-a', signups: 2, ctaClicks: null },
    { ref: 'seo-b', signups: 1, ctaClicks: null },
  ]);
});

test('aggregate shape — counts summed per ref; a missing column is null, never 0; a real 0 stays 0', () => {
  const clicksOnly = read([
    ['ref', 'cta_clicks'],
    ['seo-a', '4'],
    ['seo-a', '1'],
  ]);
  assert.deepEqual(clicksOnly.rows, [{ ref: 'seo-a', signups: null, ctaClicks: 5 }]);
  assert.equal(clicksOnly.dated, false);

  const both = read([
    ['ref', 'signups', 'cta_clicks'],
    ['seo-b', '2', '7'],
    ['seo-a', '1', '0'],
    ['seo-b', '3', '1'],
    ['direct', '9', '9'],
  ]);
  assert.deepEqual(both.rows, [
    { ref: 'seo-a', signups: 1, ctaClicks: 0 },
    { ref: 'seo-b', signups: 5, ctaClicks: 8 },
  ]);
  assert.equal(both.skipped, 0);
});

test('with a date column only rows inside the window count (first 10 chars, inclusive) and dated is true', () => {
  const result = read([
    ['ref', 'created_at'],
    ['seo-a', '2026-09-14T23:59:59Z'], // day before start → out
    ['seo-a', '2026-09-15T00:00:00Z'], // start → in
    ['seo-a', '2026-10-12T23:30:00-05:00'], // first 10 chars = endDate → in (no TZ conversion)
    ['seo-a', '2026-10-13'], // day after end → out
    ['seo-b', '2026-10-01 08:15:00'],
  ]);
  assert.deepEqual(result.rows, [
    { ref: 'seo-a', signups: 2, ctaClicks: null },
    { ref: 'seo-b', signups: 1, ctaClicks: null },
  ]);
  assert.equal(result.dated, true);
  assert.equal(result.skipped, 0);

  // No date column → every row counts, dated false.
  const undated = read([['ref'], ['seo-a'], ['seo-a'], ['seo-a']]);
  assert.deepEqual(undated.rows, [{ ref: 'seo-a', signups: 3, ctaClicks: null }]);
  assert.equal(undated.dated, false);
});

test('unparsable dates and non-integer / negative / empty count cells are skipped and counted', () => {
  const result = read([
    ['ref', 'signups', 'date'],
    ['seo-a', '2', '2026-10-01'], // counted
    ['seo-a', '', '2026-10-02'], // empty count in aggregate shape → skipped
    ['seo-a', '1.5', '2026-10-03'], // not an integer → skipped
    ['seo-a', '-1', '2026-10-04'], // negative → skipped
    ['seo-a', 'abc', '2026-10-05'], // not a number → skipped
    ['seo-b', '3', 'yesterday'], // unparsable date → skipped
    ['seo-b', '0', '2026-10-06'], // 0 is a valid count
  ]);
  assert.deepEqual(result.rows, [
    { ref: 'seo-a', signups: 2, ctaClicks: null },
    { ref: 'seo-b', signups: 0, ctaClicks: null },
  ]);
  assert.equal(result.skipped, 5);
  assert.equal(result.dated, true);

  // Event shape: a bad date is skipped too.
  const events = read([['ref', 'timestamp'], ['seo-a', '2026-10-01'], ['seo-a', '12.10.2026']]);
  assert.deepEqual(events.rows, [{ ref: 'seo-a', signups: 1, ctaClicks: null }]);
  assert.equal(events.skipped, 1);
});

// ─── Edge cases ───

test('a header with no data rows yields rows [] and nothing skipped', () => {
  const result = read(parseCsv('ref,signups\n'));
  assert.deepEqual(result.rows, []);
  assert.equal(result.skipped, 0);
  assert.equal(result.dated, false);
});

test('duplicate header aliases — the first matching column from the left wins', () => {
  const refFirst = read([
    ['utm_source', 'ref', 'signups'],
    ['seo-x', 'direct', '2'],
    ['other', 'seo-y', '5'],
  ]);
  assert.deepEqual(refFirst.rows, [{ ref: 'seo-x', signups: 2, ctaClicks: null }]);

  const refLeft = read([
    ['ref', 'utm_source', 'signups'],
    ['seo-x', 'direct', '2'],
    ['other', 'seo-y', '5'],
  ]);
  assert.deepEqual(refLeft.rows, [{ ref: 'seo-x', signups: 2, ctaClicks: null }]);
});

// ─── Error cases ───

test('an unterminated quote throws CSV_UNTERMINATED_QUOTE', () => {
  assert.throws(
    () => parseCsv('ref\n"seo-a\nseo-b'),
    (err) => err instanceof Error && err.code === 'CSV_UNTERMINATED_QUOTE',
  );
  assert.throws(
    () => parseCsv('ref,signups\nseo-a,"3'),
    (err) => err instanceof Error && err.code === 'CSV_UNTERMINATED_QUOTE',
  );
});
