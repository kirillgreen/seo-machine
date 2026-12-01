// App Store campaign attribution — unit tests for scripts/lib/campaign.mjs: the
// `conversions` block of config.json, the campaign token (`ct`) a page's App Store
// link carries, and that link with `pt` and `ct`. Pure functions, no I/O.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { appStoreConfig, campaignToken, pageCampaign, appStoreLink, isAppStoreUrl, freeCampaign } from '../scripts/lib/campaign.mjs';

const LONG_ID = 'how-to-read-epub-books-on-an-old-kindle-without-wifi';
const LONG_ID_2 = 'how-to-read-epub-books-on-an-old-kindle-with-calibre';

test('campaignToken is <prefix><page id> while it fits in 30 characters', () => {
  assert.equal(campaignToken('epub-on-iphone', 'seo-'), 'seo-epub-on-iphone');
  assert.equal(campaignToken('epub-on-iphone'), 'seo-epub-on-iphone', 'seo- is the default prefix');
  const exactly30 = 'a'.repeat(26);
  assert.equal(campaignToken(exactly30, 'seo-'), `seo-${exactly30}`);
  assert.equal(campaignToken(exactly30, 'seo-').length, 30);
});

test('a page id that does not fit gets a stable short form: truncated, a 4-character hash, at most 30 characters, unique per page', () => {
  const a = campaignToken(LONG_ID, 'seo-');
  const b = campaignToken(LONG_ID_2, 'seo-');
  for (const ct of [a, b]) {
    assert.ok(ct.length <= 30, `${ct} is ${ct.length} characters`);
    assert.match(ct, /^seo-[a-z0-9-]+-[a-z0-9]{4}$/);
    assert.doesNotMatch(ct, /--/, 'a truncation that ends in a hyphen does not double it');
  }
  // The two ids share their first 26 characters, so only the hash tells them apart.
  assert.notEqual(a, b);
  assert.equal(campaignToken(LONG_ID, 'seo-'), a, 'the same page gets the same token on every run');
  assert.ok(a.startsWith('seo-how-to-read-epub'), a);
  // One character over the limit already takes the short form.
  const over = 'a'.repeat(27);
  assert.notEqual(campaignToken(over, 'seo-'), `seo-${over}`);
  assert.ok(campaignToken(over, 'seo-').length <= 30);
  // A long prefix leaves less room, never more than 30 in total.
  assert.ok(campaignToken(LONG_ID, 'reader-blog-seo-').length <= 30);
});

test('pageCampaign takes the campaign a pages.json row recorded, else the token of its page id', () => {
  assert.equal(pageCampaign({ page_id: 'epub-on-iphone', campaign: 'seo-old-name' }, 'seo-'), 'seo-old-name');
  assert.equal(pageCampaign({ page_id: 'epub-on-iphone' }, 'blog-'), 'blog-epub-on-iphone');
  assert.equal(pageCampaign({ page_id: LONG_ID }, 'seo-'), campaignToken(LONG_ID, 'seo-'));
  assert.equal(pageCampaign({ url: 'https://books.example.com/' }, 'seo-'), null, 'a row with no page id and no campaign has none');
});

test('appStoreLink writes pt and ct on the store link and drops ref; without a provider token it writes ct alone', () => {
  assert.equal(
    appStoreLink('https://apps.apple.com/app/apple-store/id1234567890?ref=seo-x', { campaign: 'seo-epub', providerToken: '123456789' }),
    'https://apps.apple.com/app/apple-store/id1234567890?pt=123456789&ct=seo-epub',
  );
  assert.equal(
    appStoreLink('https://apps.apple.com/app/id1234567890?pt=1&ct=old', { campaign: 'seo-epub', providerToken: null }),
    'https://apps.apple.com/app/id1234567890?ct=seo-epub',
  );
  assert.equal(isAppStoreUrl('https://apps.apple.com/app/id1'), true);
  assert.equal(isAppStoreUrl('https://Apps.Apple.com/app/id1'), true);
  assert.equal(isAppStoreUrl('https://apps.apple.com.evil.invalid/app/id1'), false);
  assert.equal(isAppStoreUrl('https://web.books.example.com/?ref=seo-x'), false);
  // The older store host still serves app links.
  assert.equal(isAppStoreUrl('https://itunes.apple.com/us/app/example-books/id1234567890'), true);
  assert.equal(isAppStoreUrl('https://itunes.apple.com.evil.invalid/app/id1'), false);
  assert.equal(isAppStoreUrl('not a url'), false);
});

test('appStoreConfig: no conversions block is null; a full one is read with its defaults', () => {
  assert.equal(appStoreConfig({}), null);
  assert.equal(appStoreConfig({ conversions: null }), null);
  assert.deepEqual(appStoreConfig({ conversions: { type: 'app_store', app_id: '1234567890', provider_token: '123456789', campaign_prefix: 'seo-' } }), {
    appId: '1234567890',
    providerToken: '123456789',
    prefix: 'seo-',
    env: { keyId: 'ASC_KEY_ID', issuerId: 'ASC_ISSUER_ID', keyPath: 'ASC_KEY_PATH' },
  });
  // A number is read as its digits; a null token and a missing prefix take the defaults.
  assert.deepEqual(appStoreConfig({ conversions: { type: 'app_store', app_id: 1234567890, provider_token: null, asc_env: { key_path: 'BOOKS_ASC_P8' } } }), {
    appId: '1234567890',
    providerToken: null,
    prefix: 'seo-',
    env: { keyId: 'ASC_KEY_ID', issuerId: 'ASC_ISSUER_ID', keyPath: 'BOOKS_ASC_P8' },
  });
});

test('appStoreConfig refuses a bad shape with a plain error that names the key, under the caller\'s code', () => {
  const cases = [
    [{ conversions: 'app_store' }, /conversions is not an object/],
    [{ conversions: { type: 'google_play', app_id: '1' } }, /conversions\.type "google_play"[^]*imports\//],
    [{ conversions: { type: 'app_store' } }, /conversions\.app_id/],
    [{ conversions: { type: 'app_store', app_id: 'id1234567890' } }, /conversions\.app_id "id1234567890"/],
    [{ conversions: { type: 'app_store', app_id: '1', provider_token: 'abc' } }, /conversions\.provider_token "abc"/],
    [{ conversions: { type: 'app_store', app_id: '1', campaign_prefix: 'a prefix that is far too long' } }, /conversions\.campaign_prefix/],
    [{ conversions: { type: 'app_store', app_id: '1', campaign_prefix: 'seo ' } }, /conversions\.campaign_prefix/],
    [{ conversions: { type: 'app_store', app_id: '1', asc_env: { key_path: 'not a name' } } }, /conversions\.asc_env\.key_path/],
    [{ conversions: { type: 'app_store', app_id: '1', asc_env: { password: 'X' } } }, /conversions\.asc_env\.password/],
  ];
  for (const [config, message] of cases) {
    assert.throws(() => appStoreConfig(config, 'TRACK_BAD_CONFIG'), (err) => {
      assert.equal(err.code, 'TRACK_BAD_CONFIG', JSON.stringify(config));
      assert.match(err.message, message);
      return true;
    });
  }
});

// LOW: two pages must never share a campaign, or App Store Connect folds their installs into
// one. The 4-character hash makes a clash rare; freeCampaign makes it impossible.
test('long ids that share their start almost never share a token, and freeCampaign never lets two pages share one', () => {
  const head = 'how-to-read-epub-books-on-an-old-kindle-';
  const ids = Array.from({ length: 3000 }, (_, i) => `${head}${i}`);
  const tokens = ids.map((id) => campaignToken(id, 'seo-'));
  const distinct = new Set(tokens).size;
  // 36^4 hashes: about 3 clashes are expected in 3000; a 1-character hash gives at most 36 tokens.
  assert.ok(distinct >= 2985, `${distinct} distinct tokens of 3000`);
  const taken = [];
  for (const id of ids) taken.push(freeCampaign(id, 'seo-', taken));
  assert.equal(new Set(taken.map((c) => c.toLowerCase())).size, 3000);
  for (const c of taken) assert.ok(c.length <= 30 && /^seo-[a-z0-9-]+$/.test(c), c);
});

test('freeCampaign: the token when it is free; another row\'s campaign in any case salts it, the same way every run', () => {
  assert.equal(freeCampaign('second-post', 'seo-', ['seo-first-post', null]), 'seo-second-post');
  const salted = freeCampaign('second-post', 'seo-', ['SEO-Second-Post']);
  assert.notEqual(salted.toLowerCase(), 'seo-second-post');
  assert.equal(salted, campaignToken('second-post', 'seo-', 2));
  assert.match(salted, /^seo-second-post-[a-z0-9]{4}$/);
  assert.equal(freeCampaign('second-post', 'seo-', ['seo-second-post']), salted, 'stable');
  // The salted token taken too: the next salt.
  assert.equal(freeCampaign('second-post', 'seo-', ['seo-second-post', salted]), campaignToken('second-post', 'seo-', 3));
  // A long id's short form clashing works the same way.
  const long = campaignToken(LONG_ID, 'seo-');
  const next = freeCampaign(LONG_ID, 'seo-', [long]);
  assert.notEqual(next, long);
  assert.ok(next.length <= 30);
});
