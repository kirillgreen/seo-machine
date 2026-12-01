// validate-page — the App Store link of a page when config.json has `conversions`
// (type app_store). The App Store drops ?ref=, so the store link carries pt (the
// provider token) and ct (the page's campaign), and App Store Connect counts installs
// per campaign. Fixtures mirror Example Books's static blog. Each test builds its repo and
// workspace in a fresh temp home. No network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runValidatePage } from '../scripts/validate-page.mjs';
import { campaignToken } from '../scripts/lib/campaign.mjs';

const SITE = 'books.invalid';
const ORIGIN = 'https://books.invalid';
const STORE = 'https://apps.apple.com/app/id1234567890';
const WEB = 'https://web.books.invalid?ref=seo-<page-id>';
const CONVERSIONS = { type: 'app_store', app_id: '1234567890', provider_token: '123456789', campaign_prefix: 'seo-' };
const SURFACE = { dir: 'content/blog', pattern: '<slug>.md', count: 1, locales: [], keys: ['date', 'description', 'title'], routes: ['/blog/<slug>/'] };
const LONG_ID = 'how-to-read-epub-books-on-an-old-kindle-without-wifi';

const doc = (lines, body) => ['---', ...lines, '---', '', body].join('\n');
const page = (storeUrl, id = 'public-domain-books', extra = '', web = true) => doc(
  ['title: "Public domain books in EPUB"', 'description: "Where to download them."', 'date: 2026-11-30', 'cta:', '  - text: "Get Example Books"', `    url: "${storeUrl}"`],
  `Public domain books are free.\n\n${web ? `Read them in the [web app](https://web.books.invalid?ref=seo-${id}).\n` : ''}${extra}`,
);

async function storeCase(t, { storeUrl, id = 'public-domain-books', config = {}, pages = [], extra = '', web = true }) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'seo-validate-store-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const file = `content/blog/${id}.md`;
  await mkdir(path.join(repo, 'content/blog'), { recursive: true });
  await writeFile(path.join(repo, 'content/blog/open-epub-on-iphone.md'), doc(['title: "Open EPUB"', 'description: "How."', 'date: 2026-11-29'], 'Answer.\n'));
  await writeFile(path.join(repo, file), page(storeUrl, id, extra, web));
  const ws = path.join(home, 'seo-machine', SITE);
  await mkdir(ws, { recursive: true });
  const cfg = { origin: ORIGIN, repo, next_step_links: [STORE, WEB], conversions: CONVERSIONS, ...config };
  for (const [key, value] of Object.entries(cfg)) if (value === undefined) delete cfg[key];
  await writeFile(path.join(ws, 'config.json'), JSON.stringify(cfg, null, 2));
  await writeFile(path.join(ws, 'inventory.json'), JSON.stringify({ origin: ORIGIN, defaultLocale: 'en', surfaces: [SURFACE] }, null, 2));
  await writeFile(path.join(ws, 'pages.json'), JSON.stringify({ pages }, null, 2));
  return { home, repo, file };
}

const validate = (ctx, extra = {}) => runValidatePage({ site: SITE, home: ctx.home, env: {}, file: ctx.file, repo: ctx.repo, ...extra });
const find = (r, name) => r.checks.find((c) => c.check === name);
const statusOf = (r, name) => find(r, name)?.status;
const WANT = `${STORE}?pt=123456789&ct=seo-public-domain-books`;

test('a page whose App Store link carries pt and the page\'s campaign as ct passes; the result names the campaign', async (t) => {
  const r = await validate(await storeCase(t, { storeUrl: WANT }));
  assert.equal(statusOf(r, 'next_step_link'), 'ok', find(r, 'next_step_link')?.reason);
  assert.equal(statusOf(r, 'cta_ref'), 'ok', 'ct on the App Store link is the page\'s tag there');
  assert.equal(find(r, 'app_store_pt'), undefined);
  assert.equal(r.campaign, 'seo-public-domain-books');
  assert.equal(r.fails, 0);
});

test('an App Store link with ref= instead of ct= fails next_step_link, naming the link to write', async (t) => {
  const r = await validate(await storeCase(t, { storeUrl: `${STORE}?ref=seo-public-domain-books` }));
  assert.equal(statusOf(r, 'next_step_link'), 'fail');
  const reason = find(r, 'next_step_link').reason;
  assert.match(reason, /carries ref= instead of ct=seo-public-domain-books/);
  assert.ok(reason.includes(WANT), reason);
  // ref beside a right ct is still ref on a store link, which the App Store drops.
  const both = await validate(await storeCase(t, { storeUrl: `${WANT}&ref=seo-public-domain-books` }));
  assert.equal(statusOf(both, 'next_step_link'), 'fail');
  assert.match(find(both, 'next_step_link').reason, /carries ref=/);
});

test('a ct other than the page\'s campaign fails next_step_link and cta_ref', async (t) => {
  const r = await validate(await storeCase(t, { storeUrl: `${STORE}?pt=123456789&ct=seo-another-page` }));
  assert.equal(statusOf(r, 'next_step_link'), 'fail');
  assert.match(find(r, 'next_step_link').reason, /ct=seo-another-page, not the page's campaign seo-public-domain-books/);
  assert.equal(statusOf(r, 'cta_ref'), 'fail');
  assert.match(find(r, 'cta_ref').reason, /ct is not seo-public-domain-books/);
});

test('no pt while config.json has the provider token fails next_step_link; another pt fails too', async (t) => {
  const r = await validate(await storeCase(t, { storeUrl: `${STORE}?ct=seo-public-domain-books` }));
  assert.equal(statusOf(r, 'next_step_link'), 'fail');
  assert.match(find(r, 'next_step_link').reason, /no pt=; write pt=123456789/);
  const other = await validate(await storeCase(t, { storeUrl: `${STORE}?pt=999&ct=seo-public-domain-books` }));
  assert.equal(statusOf(other, 'next_step_link'), 'fail');
  assert.match(find(other, 'next_step_link').reason, /pt=999, not conversions\.provider_token 123456789/);
});

test('with no provider token yet the link with ct alone passes, and a warning asks for the token', async (t) => {
  const ctx = await storeCase(t, { storeUrl: `${STORE}?ct=seo-public-domain-books`, config: { conversions: { ...CONVERSIONS, provider_token: null } } });
  const r = await validate(ctx);
  assert.equal(statusOf(r, 'next_step_link'), 'ok', find(r, 'next_step_link')?.reason);
  assert.equal(statusOf(r, 'app_store_pt'), 'warn');
  assert.match(find(r, 'app_store_pt').reason, /provider_token/);
  assert.match(find(r, 'app_store_pt').reason, /Generate campaign link/);
  assert.equal(r.fails, 0);
});

test('a page id longer than the campaign allows takes the short form; the full id as ct fails', async (t) => {
  const ct = campaignToken(LONG_ID, 'seo-');
  assert.ok(ct.length <= 30);
  const ok = await validate(await storeCase(t, { id: LONG_ID, storeUrl: `${STORE}?pt=123456789&ct=${ct}` }));
  assert.equal(statusOf(ok, 'next_step_link'), 'ok', find(ok, 'next_step_link')?.reason);
  assert.equal(ok.campaign, ct);
  const full = await validate(await storeCase(t, { id: LONG_ID, storeUrl: `${STORE}?pt=123456789&ct=seo-${LONG_ID}` }));
  assert.equal(statusOf(full, 'next_step_link'), 'fail');
  assert.ok(find(full, 'next_step_link').reason.includes(`ct=${ct}`), find(full, 'next_step_link').reason);
});

test('the campaign a pages.json row recorded wins over the token of the page id', async (t) => {
  const url = `${ORIGIN}/blog/public-domain-books/`;
  const pages = [{ url, page_id: 'public-domain-books', campaign: 'seo-pd-books' }];
  const r = await validate(await storeCase(t, { storeUrl: `${STORE}?pt=123456789&ct=seo-pd-books`, pages }), { update: true });
  assert.equal(statusOf(r, 'next_step_link'), 'ok', find(r, 'next_step_link')?.reason);
  assert.equal(r.campaign, 'seo-pd-books');
});

test('without conversions an App Store link keeps the old check and warns that the store drops ref', async (t) => {
  const ctx = await storeCase(t, {
    storeUrl: `${STORE}?ref=seo-public-domain-books`,
    config: { conversions: undefined, next_step_links: [`${STORE}?ref=seo-<page-id>`, WEB] },
  });
  const r = await validate(ctx);
  assert.equal(statusOf(r, 'next_step_link'), 'ok', find(r, 'next_step_link')?.reason);
  assert.equal(statusOf(r, 'app_store_link'), 'warn');
  assert.match(find(r, 'app_store_link').reason, /conversions/);
  assert.equal(r.campaign, null);
  assert.equal(r.fails, 0);
});

test('a conversions block of the wrong shape stops the run with VALIDATE_BAD_CONFIG', async (t) => {
  const ctx = await storeCase(t, { storeUrl: WANT, config: { conversions: { type: 'app_store', app_id: 'id1234567890' } } });
  await assert.rejects(validate(ctx), (err) => err.code === 'VALIDATE_BAD_CONFIG' && /conversions\.app_id/.test(err.message));
});

// M4: the review round's App Store link rules.
test('a link with ct or pt twice fails next_step_link, even when one of them is right', async (t) => {
  const twice = await validate(await storeCase(t, { storeUrl: `${WANT}&ct=seo-other` }));
  assert.equal(statusOf(twice, 'next_step_link'), 'fail');
  assert.match(find(twice, 'next_step_link').reason, /has ct= 2 times \(seo-public-domain-books, seo-other\); keep only ct=seo-public-domain-books/);
  assert.equal(statusOf(twice, 'cta_ref'), 'fail');
  const pt = await validate(await storeCase(t, { storeUrl: `${WANT}&pt=999` }));
  assert.equal(statusOf(pt, 'next_step_link'), 'fail');
  assert.match(find(pt, 'next_step_link').reason, /has pt= 2 times \(123456789, 999\); keep only pt=123456789/);
});

test('the ct rule applies to the listed app only: another app\'s store link with its own ct passes', async (t) => {
  const extra = 'Also try [Partner app](https://apps.apple.com/app/id1111111111?ct=partner-blog).\n';
  const r = await validate(await storeCase(t, { storeUrl: WANT, extra }));
  assert.equal(statusOf(r, 'cta_ref'), 'ok', find(r, 'cta_ref')?.reason);
  assert.equal(statusOf(r, 'next_step_link'), 'ok', find(r, 'next_step_link')?.reason);
  // The listed app under another path form (country and slug) is still the listed app.
  const own = 'Or [the app](https://apps.apple.com/us/app/example-books/id1234567890?ct=seo-wrong).\n';
  const wrong = await validate(await storeCase(t, { storeUrl: WANT, extra: own }));
  assert.equal(statusOf(wrong, 'cta_ref'), 'fail');
  assert.match(find(wrong, 'cta_ref').reason, /ct is not seo-public-domain-books/);
});

test('a store link with pt but no ct gets its own message', async (t) => {
  const r = await validate(await storeCase(t, { storeUrl: `${STORE}?pt=123456789` }));
  assert.equal(statusOf(r, 'next_step_link'), 'fail');
  assert.match(find(r, 'next_step_link').reason, /has no ct=; write ct=seo-public-domain-books/);
});

test('with no tag at all, the cta_ref warning on a page with the store link asks for ct, not ref', async (t) => {
  const r = await validate(await storeCase(t, { storeUrl: `${STORE}?pt=123456789`, web: false }));
  assert.equal(statusOf(r, 'cta_ref'), 'warn');
  assert.match(find(r, 'cta_ref').reason, /App Store link .* has no ct=seo-public-domain-books/);
  assert.doesNotMatch(find(r, 'cta_ref').reason, /\?ref=/);
});

test('a campaign another pages.json row uses, in any case, is salted here as pr open salts it', async (t) => {
  const salted = campaignToken('public-domain-books', 'seo-', 2);
  assert.notEqual(salted, 'seo-public-domain-books', 'a salt changes the token');
  const pages = [{ url: `${ORIGIN}/blog/old/`, page_id: 'old', campaign: 'SEO-Public-Domain-Books' }];
  const r = await validate(await storeCase(t, { storeUrl: `${STORE}?pt=123456789&ct=${salted}`, pages }));
  assert.equal(r.campaign, salted);
  assert.equal(statusOf(r, 'next_step_link'), 'ok', find(r, 'next_step_link')?.reason);
});
