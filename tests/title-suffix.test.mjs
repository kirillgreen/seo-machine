// The site's title suffix (« | Example Trading»): what the layout adds to every page
// title, so a brief's count and validate-page's count match what audit reads.

import test from 'node:test';
import assert from 'node:assert/strict';

import { suffixFromTitle, suffixFromLayout, titleCount } from '../scripts/lib/title.mjs';

test('the home page title gives the suffix when its last part names the site', () => {
  assert.equal(suffixFromTitle('Торговые роботы для MetaTrader | Example Trading', 'https://trading.example.com'), ' | Example Trading');
  assert.equal(suffixFromTitle('Чай и посуда — Example Tea', 'https://www.tea.example.com'), ' — Example Tea');
  assert.equal(suffixFromTitle('Learn Portuguese · Acme App', 'https://acme.example'), ' · Acme App');
  assert.equal(suffixFromTitle('Acme — learn Portuguese', 'https://acme.example'), null, 'the brand first is no suffix');
  assert.equal(suffixFromTitle('Acme', 'https://acme.example'), null);
  assert.equal(suffixFromTitle('Tea | Shop', 'https://tea.example.com'), null, 'a tail that is not the site');
  assert.equal(suffixFromTitle(null, 'https://acme.example'), null);
});

test('a Next.js root layout\'s title template gives the suffix', () => {
  assert.equal(suffixFromLayout(`export const metadata = { title: { default: 'Example Trading', template: '%s | Example Trading' } };`), ' | Example Trading');
  assert.equal(suffixFromLayout('title: {\n    template: "%s — Acme",\n    default: "Acme",\n  }'), ' — Acme');
  assert.equal(suffixFromLayout('title: { template: `%s · Acme` }'), ' · Acme');
  assert.equal(suffixFromLayout("title: { template: '%s' }"), '');
  assert.equal(suffixFromLayout("export const metadata = { title: 'Acme' };"), null);
});

test('the count is the title plus the suffix, in characters', () => {
  assert.equal(titleCount('Скальпинг на MT5: как устроен робот и где он теряет', ' | Example Trading'), 69);
  assert.equal(titleCount('How to order coffee in Lisbon', ''), 29);
  assert.equal(titleCount('Ёлка', null), 4);
});
