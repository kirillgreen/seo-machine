// App Store campaign attribution: the `conversions` block of config.json, the
// campaign token (`ct`) a page's App Store link carries, and that link written with
// `pt` and `ct`. The App Store drops `?ref=`, so an app's install is counted per
// campaign by App Store Connect (references/connect.md, «Conversions»).
// Pure: no I/O, no clock.

import { createHash } from 'node:crypto';

// App Store Connect keeps at most 30 characters of a campaign token.
export const CT_MAX = 30;
export const DEFAULT_PREFIX = 'seo-';
const DEFAULT_ENV = { key_id: 'ASC_KEY_ID', issuer_id: 'ASC_ISSUER_ID', key_path: 'ASC_KEY_PATH' };
const ENV_KEYS = { key_id: 'keyId', issuer_id: 'issuerId', key_path: 'keyPath' };
// Letters, digits and . _ -: no space, so the token is the same in a link and in the report.
const PREFIX = /^[A-Za-z0-9._-]{0,20}$/;
const DIGITS = /^\d{1,20}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HELP = 'references/connect.md, «Conversions»';

const digitsOf = (value) => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && DIGITS.test(value.trim()) ? value.trim() : null;
};

// config.json `conversions`: null when the key is missing or null; else
// { appId, providerToken (null until the owner gives it), prefix, env: { keyId, issuerId,
// keyPath } }, where env holds the NAMES of the environment variables with the API key.
// Any other shape throws with `code` and a message that names the key.
export function appStoreConfig(config, code = 'CONVERSIONS_BAD_CONFIG') {
  const c = config?.conversions;
  if (c == null) return null;
  const fail = (what) => {
    const err = new Error(`seo-machine: config.json: ${what} (${HELP})`);
    err.code = code;
    return err;
  };
  if (typeof c !== 'object' || Array.isArray(c)) throw fail(`conversions is not an object; write { "type": "app_store", "app_id": "<digits>", "provider_token": "<digits or null>", "campaign_prefix": "seo-" }`);
  if (c.type !== 'app_store') {
    throw fail(`conversions.type ${JSON.stringify(c.type)} is not "app_store", the only type the scripts read; Google Play installs still come from the CSV exports in imports/`);
  }
  const appId = digitsOf(c.app_id);
  if (!appId) throw fail(`conversions.app_id ${JSON.stringify(c.app_id)} is not the app's Apple ID, the digits after "id" in its App Store link`);
  const providerToken = c.provider_token == null ? null : digitsOf(c.provider_token);
  if (c.provider_token != null && !providerToken) {
    throw fail(`conversions.provider_token ${JSON.stringify(c.provider_token)} is not digits; copy the number after pt= in App Store Connect's campaign link, or write null until the owner gives it`);
  }
  const prefix = c.campaign_prefix ?? DEFAULT_PREFIX;
  if (typeof prefix !== 'string' || !PREFIX.test(prefix)) {
    throw fail(`conversions.campaign_prefix ${JSON.stringify(prefix)} is not up to 20 letters, digits, ".", "_" or "-"`);
  }
  const names = { ...DEFAULT_ENV };
  if (c.asc_env != null) {
    if (typeof c.asc_env !== 'object' || Array.isArray(c.asc_env)) throw fail('conversions.asc_env is not an object of environment variable names');
    for (const [key, value] of Object.entries(c.asc_env)) {
      if (!Object.hasOwn(DEFAULT_ENV, key)) throw fail(`conversions.asc_env.${key} is not one of key_id, issuer_id, key_path`);
      if (typeof value !== 'string' || !ENV_NAME.test(value)) throw fail(`conversions.asc_env.${key} ${JSON.stringify(value)} is not an environment variable name`);
      names[key] = value;
    }
  }
  const env = Object.fromEntries(Object.entries(names).map(([key, value]) => [ENV_KEYS[key], value]));
  return { appId, providerToken, prefix, env };
}

// The page's campaign token: `<prefix><page id>` while it fits in 30 characters; else the
// id cut to fit, a hyphen and 4 base-36 characters of the id's SHA-256, so two long ids
// that share their start still get different tokens, and a page gets the same one every run.
// With a salt (2, 3, …) the hash is of `<id>#<salt>` and always added: freeCampaign's way
// out of a clash.
export function campaignToken(pageId, prefix = DEFAULT_PREFIX, salt) {
  const id = String(pageId);
  const full = `${prefix}${id}`;
  if (salt === undefined && full.length <= CT_MAX) return full;
  const n = parseInt(createHash('sha256').update(salt === undefined ? id : `${id}#${salt}`).digest('hex').slice(0, 12), 16) % 36 ** 4;
  const hash = n.toString(36).padStart(4, '0');
  const head = id.slice(0, CT_MAX - prefix.length - hash.length - 1).replace(/-+$/, '');
  return `${prefix}${head}-${hash}`;
}

// The campaign of a pages.json row: the one it recorded when its PR opened, else the token
// of its page id; null for a row with neither.
export function pageCampaign(row, prefix = DEFAULT_PREFIX) {
  if (typeof row?.campaign === 'string' && row.campaign) return row.campaign;
  return typeof row?.page_id === 'string' && row.page_id ? campaignToken(row.page_id, prefix) : null;
}

// The campaign for a page that records none yet: its token, unless another page's campaign
// is the same in any case (App Store Connect would fold their installs together); then the
// token salted 2, 3, … until free. `others` are the other rows' campaigns.
export function freeCampaign(pageId, prefix, others) {
  const taken = new Set([...others].filter((c) => typeof c === 'string').map((c) => c.toLowerCase()));
  let token = campaignToken(pageId, prefix);
  for (let salt = 2; taken.has(token.toLowerCase()); salt++) token = campaignToken(pageId, prefix, salt);
  return token;
}

const STORE_HOSTS = new Set(['apps.apple.com', 'itunes.apple.com']);

export function isAppStoreUrl(link) {
  try {
    return STORE_HOSTS.has(new URL(link).hostname.toLowerCase());
  } catch {
    return false;
  }
}

// The App Store link a page carries: the listed store link without ref, pt or ct, then
// pt (when the owner gave the provider token) and ct.
export function appStoreLink(link, { campaign, providerToken }) {
  const url = new URL(link);
  for (const key of ['ref', 'pt', 'ct']) url.searchParams.delete(key);
  if (providerToken) url.searchParams.set('pt', providerToken);
  url.searchParams.set('ct', campaign);
  return url.href;
}
