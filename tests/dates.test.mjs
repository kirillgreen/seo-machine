// dates — the one place owner-facing dates are formatted: by ui_locale, prose or table.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { formatDate, formatRange } from '../scripts/lib/dates.mjs';

test('Russian prose reads «29 ноября», a table «29.11.2026»; English «November 29» and the short form', () => {
  assert.equal(formatDate('2026-11-29', 'ru'), '29 ноября');
  assert.equal(formatDate('2026-11-29', 'ru', 'table'), '29.11.2026');
  assert.equal(formatDate('2026-11-29T23:08:24.895Z', 'ru'), '29 ноября');
  assert.equal(formatDate('2026-11-29', 'en'), 'November 29');
  assert.equal(formatDate('2026-11-29', 'en', 'table'), '11/29/2026');
  assert.equal(formatDate(new Date('2026-01-05T00:00:00Z'), 'ru', 'table'), '05.01.2026');
});

test('an unknown locale falls back to English, and a value that is no date comes back as it is', () => {
  assert.equal(formatDate('2026-11-29', 'xx'), 'November 29');
  assert.equal(formatDate('', 'ru'), '');
  assert.equal(formatDate('soon', 'ru'), 'soon');
});

test('a window reads «1–28 ноября», across months «28 октября – 28 ноября»', () => {
  assert.equal(formatRange('2026-11-01', '2026-11-28', 'ru'), '1–28 ноября');
  assert.equal(formatRange('2026-10-28', '2026-11-28', 'ru'), '28 октября – 28 ноября');
  assert.equal(formatRange('2026-11-01', '2026-11-28', 'en'), 'November 1 – 28');
});

test('a day that does not exist is no date: it comes back as it is instead of rolling over', () => {
  assert.equal(formatDate('2026-02-30', 'ru'), '2026-02-30');
  assert.equal(formatDate('2026-13-01', 'en'), '2026-13-01');
  assert.equal(formatDate('2026-02-30T10:00:00Z', 'ru'), '2026-02-30T10:00:00Z');
  assert.equal(formatDate('2028-02-29', 'ru'), '29 февраля', 'a leap day exists');
});
