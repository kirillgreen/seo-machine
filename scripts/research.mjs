// Research run. `collect` gathers real queries per market from four free
// sources (research/seeds.txt, Google and Bing autocomplete, the site's own
// Search Console queries, competitor sitemaps) into research/keywords.csv and
// appends one line to log.md. Autocomplete is paced, cached for 30 days and
// capped by a request budget. A Search Console error is logged and the other
// sources still land; a property found through the API is saved to config.json.
// With no property in config.json, credentials that cannot see this site (401,
// 403, no matching property) mean Search Console is not connected, not an error.
// Each competitor gets its phrase count or the plain reason it gave none in the
// log line. Autocomplete suggestions in another alphabet than their market are
// dropped and counted. A re-run keeps existing rows and the agent's cells.
// `score` ranks the clusters the agent wrote to research/clusters.csv.
// Unknown demand is never imputed.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { fetchBounded, fetchRobotsTxt } from './lib/fetch.mjs';
import { parseSitemap, sitemapCandidates } from './lib/inventory.mjs';
import { createGscClient, pickProperty, tokenFromAdc, tokenFromRefresh, resolveToken, gscFix, gscLater } from './lib/gsc.mjs';
import { resolveWorkspace, readJson, writeJson, appendLog, credentialsPath, siteHost } from './lib/workspace.mjs';
import { formatCsv, parseCsv, safeCell, unsafeCell } from './lib/csv.mjs';
import { parseFlags } from './lib/args.mjs';
import { checkPainMap } from './lib/pain-map.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const GSC_DAYS = 90;
const GSC_ROW_LIMIT = 1000;
const CACHE_TTL_MS = 30 * DAY_MS;
const PACE_MS = 1000;
// Requests per run. Quick asks every seed bare and with the first two modifiers
// in both engines (6 per seed and market), within 40–120: about a minute per
// engine at the pace. Full is a flat 150. Skipped phrases are asked by the next
// run, since cached answers cost no budget.
const QUICK_PER_SEED = 6;
const BUDGET = { quick: { min: 40, max: 120 }, full: { min: 150, max: 150 } };
const budgetFor = (mode, seedCount) => {
  const { min, max } = BUDGET[mode] ?? BUDGET.quick;
  return Math.min(max, Math.max(min, seedCount * QUICK_PER_SEED));
};
const SITEMAP_MAX_BYTES = 10 * 1024 * 1024;
const MAX_SITEMAPS = 3;
const MAX_CHILDREN = 3;
const MAX_PHRASES = 200;
const USAGE = 'usage: node scripts/research.mjs collect --site <host> [--quick|--full]\n       node scripts/research.mjs score --site <host>\n       node scripts/research.mjs check-map --site <host>';

const KEYWORD_COLUMNS = ['query', 'market', 'source', 'seed', 'brand', 'impressions', 'clicks', 'position', 'volume', 'difficulty', 'intent', 'cluster', 'fit', 'notes'];
const SCORE_COLUMNS = ['queries', 'gsc_impressions', 'volume', 'top_volume', 'top_query', 'base', 'priority_rank'];
const SOURCE_ORDER = ['gsc', 'google_ac', 'bing_ac', 'competitor', 'seed'];
const NO_PROPERTY = 'no property';

const MODIFIERS = {
  en: ['how', 'why', 'what', 'best', 'vs', 'for', 'without', 'free'],
  ru: ['как', 'почему', 'что', 'лучший', 'или', 'для', 'без', 'бесплатно'],
};

const ENGINES = {
  google: {
    source: 'google_ac',
    policy: { production_origin: 'https://suggestqueries.google.com', allowed_path_prefixes: ['/complete/search'] },
    url: ({ hl, gl }, q) =>
      `https://suggestqueries.google.com/complete/search?client=firefox&hl=${encodeURIComponent(hl)}&gl=${encodeURIComponent(gl)}&q=${encodeURIComponent(q)}`,
  },
  bing: {
    source: 'bing_ac',
    policy: { production_origin: 'https://api.bing.com', allowed_path_prefixes: ['/osjson.aspx'] },
    url: ({ hl, gl }, q) =>
      `https://api.bing.com/osjson.aspx?query=${encodeURIComponent(q)}&mkt=${encodeURIComponent(gl ? `${hl}-${gl.toUpperCase()}` : hl)}`,
  },
};

// Market languages by alphabet. In a Latin market a suggestion with a letter of
// another alphabet is another language's echo; in a Cyrillic market Latin is
// normal (brands, formats) but a third alphabet is not. Greek letters (β-carotene,
// ω-3, π) and letter-like symbols of no script (µ, ℵ) are notation, not a
// language, so both markets keep them; a run of three Greek letters is a Greek
// word, and the mathematical alphanumerics (𝐛𝐨𝐥𝐝, U+1D400–1D7FF) and the katakana
// long mark ー / ｰ, though of no script, are styled text and Japanese. Other markets
// are left alone. A majority rule would not do: `epub vs fb2 что лучше` is half
// Cyrillic and `epub vs fb2 怎么` is two letters in ten, yet both are echoes.
const FOREIGN_ANYWHERE = /\p{Script=Greek}{3,}|[\u{1D400}-\u{1D7FF}\u30FC\uFF70]/u;
const LATIN_LANGS = new Set(['af', 'ca', 'cs', 'cy', 'da', 'de', 'en', 'es', 'et', 'eu', 'fi', 'fil', 'fr', 'ga', 'gl', 'hr', 'hu', 'id', 'is', 'it', 'lt', 'lv', 'ms', 'mt', 'nb', 'nl', 'nn', 'no', 'pl', 'pt', 'ro', 'sk', 'sl', 'sq', 'sv', 'sw', 'tl', 'tr', 'vi']);
const CYRILLIC_LANGS = new Set(['be', 'bg', 'kk', 'ky', 'mk', 'mn', 'ru', 'sr', 'tg', 'uk']);
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Greek}\p{Script=Common}\p{Script=Inherited}]/u;
const NON_LATIN_CYRILLIC_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Common}\p{Script=Inherited}]/u;

function fitsAlphabet(query, hl) {
  const lang = String(hl).toLowerCase().split('-')[0];
  if (LATIN_LANGS.has(lang)) return !NON_LATIN_LETTER.test(query) && !FOREIGN_ANYWHERE.test(query);
  if (CYRILLIC_LANGS.has(lang)) return !NON_LATIN_CYRILLIC_LETTER.test(query) && !FOREIGN_ANYWHERE.test(query);
  return true;
}

const STRINGS = {
  ru: {
    autocomplete: 'автодополнение',
    autocompleteOff: 'автодополнение выкл',
    cached: 'из кэша',
    skipped: 'пропущено',
    otherAlphabet: 'другой алфавит',
    notConnected: 'не подключено',
    error: 'ошибка',
    noProperty: 'нет ресурса',
    noAccess: (code) => `нет доступа (${code})`,
    competitors: 'конкуренты',
    competitorWhy: {
      no_sitemap: 'нет карты сайта',
      blocked: (status) => `не пускает, HTTP ${status}`,
      unavailable: (status) => `карта сайта недоступна, HTTP ${status}`,
      timeout: 'не ответил вовремя',
      other_host: 'карта сайта на другом домене',
      unreadable: 'карта сайта не читается',
      unreachable: 'недоступен',
      not_public: 'не публичный https-адрес',
      no_phrases: 'нет подходящих адресов',
    },
    newRows: 'новых строк',
    total: 'всего',
  },
  en: {
    autocomplete: 'autocomplete',
    autocompleteOff: 'autocomplete off',
    cached: 'cached',
    skipped: 'skipped',
    otherAlphabet: 'other alphabet',
    notConnected: 'not connected',
    error: 'error',
    noProperty: 'no property',
    noAccess: (code) => `no access (${code})`,
    competitors: 'competitors',
    competitorWhy: {
      no_sitemap: 'no sitemap',
      blocked: (status) => `blocked, HTTP ${status}`,
      unavailable: (status) => `sitemap unavailable, HTTP ${status}`,
      timeout: 'timed out',
      other_host: 'sitemap on another host',
      unreadable: 'sitemap unreadable',
      unreachable: 'unreachable',
      not_public: 'not a public https site',
      no_phrases: 'no matching URLs',
    },
    newRows: 'new rows',
    total: 'total',
  },
};

function researchError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const isoDate = (date) => date.toISOString().slice(0, 10);
const normalise = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
// UTF-16 code unit order.
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rowKey = (market, query) => `${market}\u0000${query}`;
const isOk = (res) => res.outcome === 'ok' && res.status >= 200 && res.status < 300;

async function readText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function writeAtomic(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(tmp, text, { flag: 'wx' });
  await rename(tmp, file);
}

// CSV text → { header, rows } with rows as objects keyed by the header.
function readTable(text) {
  const [header = [], ...rows] = parseCsv(text);
  return { header, rows: rows.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i] ?? '']))) };
}

async function loadWorkspace({ site, home, env }) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw researchError('RESEARCH_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  return { ws, config };
}

// ─── Markets and seeds ───

function marketsOf(config) {
  const ui = config.ui_locale ?? 'en';
  if (!Array.isArray(config.page_locales) || !config.page_locales.length) return [{ locale: ui, market: { hl: ui, gl: '' } }];
  return config.page_locales.map((p) => ({ locale: p.locale, market: { hl: p.market?.hl ?? p.locale, gl: p.market?.gl ?? '' } }));
}

// seeds.txt → Map(locale → seeds in file order). A `<locale>:` prefix counts
// only for a configured locale; any other line seeds every locale.
function seedsByLocale(text, markets) {
  const seeds = new Map(markets.map((m) => [m.locale, []]));
  const push = (list, seed) => {
    if (seed && !list.includes(seed)) list.push(seed);
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const prefixed = /^([^:\s]+):\s*(.+)$/.exec(line);
    if (prefixed && seeds.has(prefixed[1])) push(seeds.get(prefixed[1]), normalise(prefixed[2]));
    else for (const list of seeds.values()) push(list, normalise(line));
  }
  return seeds;
}

// The bare seed, then one phrase per modifier of the market's primary language.
function phrasesOf(seed, hl) {
  const lang = String(hl).toLowerCase().split('-')[0];
  return [seed, ...(MODIFIERS[lang] ?? []).map((m) => `${seed} ${m}`)];
}

// `[phrase, [suggestion, …], …]` → the suggestions, or null for any other shape.
function parseSuggestions(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(data) || typeof data[0] !== 'string' || !Array.isArray(data[1])) return null;
  return data[1].every((s) => typeof s === 'string') ? data[1] : null;
}

// ─── Autocomplete ───

// Round-robin: modifier rank, then market, then seed; Google before Bing.
function autocompleteQueue(markets, seeds) {
  const queue = [];
  const ranks = Math.max(0, ...markets.map((m) => phrasesOf('', m.market.hl).length));
  for (let rank = 0; rank < ranks; rank++) {
    for (const m of markets) {
      for (const seed of seeds.get(m.locale)) {
        const phrases = phrasesOf(seed, m.market.hl);
        if (rank < phrases.length) for (const engine of ['google', 'bing']) queue.push({ engine, market: m, seed, phrase: phrases[rank] });
      }
    }
  }
  return queue;
}

async function readCache(file, now) {
  const text = await readText(file);
  if (text === null) return null;
  try {
    const cached = JSON.parse(text);
    if (now.getTime() - Date.parse(cached.fetched_at) < CACHE_TTL_MS && Array.isArray(cached.suggestions)) return cached.suggestions;
  } catch {
    // An unreadable cache file is a miss.
  }
  return null;
}

async function collectAutocomplete({ ws, markets, seeds, budget, seams, sleep, now, add }) {
  const counts = { google: 0, bing: 0, cached: 0, skipped: 0 };
  const dropped = new Set();
  // Pacing runs on a clock made only of our own waits, so it holds whatever the transport takes.
  const lastAt = { google: -Infinity, bing: -Infinity };
  let clock = 0;
  let made = 0;
  for (const { engine, market, seed, phrase } of autocompleteQueue(markets, seeds)) {
    const { hl, gl } = market.market;
    const { source, policy, url } = ENGINES[engine];
    const hash = createHash('sha1').update(`${hl}|${gl}|${phrase}`).digest('hex');
    const cacheFile = path.join(ws, '.cache', 'autocomplete', `${engine}-${hash}.json`);
    const addAll = (suggestions) => {
      for (const s of suggestions) {
        if (fitsAlphabet(s, hl)) add({ query: s, market: market.locale, source, seed });
        else dropped.add(rowKey(market.locale, normalise(s)));
      }
    };

    const cached = await readCache(cacheFile, now);
    if (cached) {
      counts.cached += 1;
      addAll(cached);
      continue;
    }
    if (made >= budget) {
      counts.skipped += 1;
      continue;
    }
    made += 1;
    counts[engine] += 1;
    const wait = lastAt[engine] + PACE_MS - clock;
    if (wait > 0) {
      await sleep(wait);
      clock += wait;
    }
    lastAt[engine] = clock;

    const res = await fetchBounded(url(market.market, phrase), policy, seams);
    const suggestions = isOk(res) ? parseSuggestions(res.body) : null;
    if (!suggestions) continue;
    await writeAtomic(cacheFile, JSON.stringify({ fetched_at: now.toISOString(), suggestions }));
    addAll(suggestions);
  }
  return { ...counts, otherAlphabet: dropped.size };
}

// ─── Search Console ───

// { rows } with the query rows for the 90 days ending yesterday. Not connected
// gives { rows: null, notConnected }: no credentials (reason null), or, with no
// property in config.json, credentials that get 401/403 listing properties
// (the code) or have no property for this host (NO_PROPERTY). Any other GSC_
// error gives { rows: [], failure }, a 403 that wants a quota project
// (GSC_QUOTA_PROJECT) included: config.json fixes it, not a connection. A
// configured property that fails is a failure. `"gsc": "later"` tries nothing.
// A property found through listSites is saved to config.json at once, as track does.
async function collectGsc({ ws, config, site, home, now, exec, fetch, apiBase, tokenUrl, sleep }) {
  if (gscLater(config)) return { rows: null, notConnected: null };
  const host = siteHost(site);
  const credsPath = await credentialsPath({ site, home });
  const auth = await resolveToken([
    { name: 'adc', get: () => tokenFromAdc({ exec }) },
    { name: 'oauth', get: () => tokenFromRefresh({ credsPath, fetch, tokenUrl, site: host }) },
  ]);
  if (auth.tier === 'none') return { rows: null, notConnected: null };
  const client = (siteUrl) => createGscClient({ siteUrl, getToken: auth.getToken, fetch, apiBase, quotaProject: config.gsc?.quota_project, sleep });
  let property = config.gsc?.property;
  if (!property) {
    try {
      property = pickProperty(await client('').listSites(), host);
    } catch (err) {
      if (!String(err.code).startsWith('GSC_')) throw err;
      if (['GSC_HTTP_401', 'GSC_HTTP_403', 'GSC_NO_ACCESS'].includes(err.code)) return { rows: null, notConnected: err.code };
      return { rows: [], failure: err.code };
    }
    if (!property) return { rows: null, notConnected: NO_PROPERTY };
    await writeJson(ws, 'config.json', { ...config, gsc: { ...config.gsc, property } });
  }
  try {
    const end = new Date(now.getTime() - DAY_MS);
    const start = new Date(end.getTime() - (GSC_DAYS - 1) * DAY_MS);
    const { rows } = await client(property).searchAnalytics({
      startDate: isoDate(start),
      endDate: isoDate(end),
      dimensions: ['query'],
      dataState: 'all',
      rowLimit: GSC_ROW_LIMIT,
    });
    return { rows };
  } catch (err) {
    if (!String(err.code).startsWith('GSC_')) throw err;
    return { rows: [], failure: err.code, property };
  }
}

// ─── Competitors ───

// A URL's last path segment as a phrase of two or more words, or null for
// one word, a number or a hash.
function phraseOf(url) {
  let segment;
  try {
    segment = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');
  } catch {
    return null;
  }
  const words = segment.split(/[-_]+/).filter(Boolean);
  if (words.length < 2) return null;
  const joined = words.join('');
  if (/^\d+$/.test(joined)) return null;
  if (/^[0-9a-f]{8,}$/i.test(joined) && /\d/.test(joined)) return null;
  return normalise(words.join(' '));
}

const BLOCKED_STATUSES = new Set([401, 403, 429, 451]);
// When a competitor gave no URLs, the reason shown is the most telling failure seen.
const WHY_ORDER = ['blocked', 'timeout', 'other_host', 'unreadable', 'unavailable', 'unreachable', 'not_public', 'no_sitemap'];

// One failed sitemap read → { kind, status? }.
function failureOf(res) {
  if (res.outcome === 'refused') {
    if (res.code === 'TIMEOUT') return { kind: 'timeout' };
    if (res.code === 'FORMAT') return { kind: 'not_public' };
    if (res.code === 'POLICY' && /origin$/.test(res.path ?? '')) return { kind: 'other_host' };
    if (res.code === 'POLICY') return { kind: 'not_public' };
    return { kind: 'unreachable' };
  }
  if (BLOCKED_STATUSES.has(res.status)) return { kind: 'blocked', status: res.status };
  if (res.status === 404 || res.status === 410) return { kind: 'no_sitemap' };
  if (res.status < 200 || res.status >= 300) return { kind: 'unavailable', status: res.status };
  return { kind: 'unreadable' };
}

// `https://` is assumed when the entry has no scheme. Any other scheme gives
// null: `file:`, `data:` and unknown schemes have the origin "null", and the
// fetcher reads https only.
function competitorOrigin(entry) {
  const text = String(entry ?? '').trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    return url.protocol === 'https:' && url.origin !== 'null' ? url.origin : null;
  } catch {
    return null;
  }
}

// → { phrases, why }: why is null when the sitemaps gave phrases, else the
// plain reason ({ kind, status? }) they gave none.
async function competitorPhrases(base, seams) {
  const policy = { production_origin: base, allowed_path_prefixes: ['/'], max_body_bytes: SITEMAP_MAX_BYTES };
  const robots = await fetchRobotsTxt(policy, seams);
  // A policy the fetcher refuses refuses every sitemap too.
  if (robots.outcome === 'refused' && robots.code === 'FORMAT') return { phrases: [], why: { kind: 'not_public' } };
  const failures = [];
  if (robots.outcome === 'refused') failures.push(failureOf(robots));
  else if (BLOCKED_STATUSES.has(robots.status)) failures.push({ kind: 'blocked', status: robots.status });
  const readSitemap = async (url) => {
    const res = await fetchBounded(url, policy, seams);
    if (!isOk(res)) {
      failures.push(failureOf(res));
      return null;
    }
    try {
      const doc = parseSitemap(res.body);
      if (doc?.kind === 'urlset' || doc?.kind === 'index') return doc;
    } catch {
      // An unparseable body (gzip, HTML) is unreadable.
    }
    failures.push({ kind: 'unreadable' });
    return null;
  };
  const urls = [];
  const robotsTxt = robots.outcome === 'ok' ? robots.robots_txt : null;
  let sawUrlset = false;
  for (const candidate of sitemapCandidates({ origin: base, robotsTxt }).slice(0, MAX_SITEMAPS)) {
    const doc = await readSitemap(candidate);
    if (doc?.kind === 'urlset') {
      sawUrlset = true;
      urls.push(...doc.locs);
    } else if (doc?.kind === 'index') {
      for (const child of doc.locs.slice(0, MAX_CHILDREN)) {
        const sub = await readSitemap(child);
        if (sub?.kind === 'urlset') {
          sawUrlset = true;
          urls.push(...sub.locs);
        }
      }
    }
  }
  const phrases = [];
  for (const url of urls) {
    if (phrases.length >= MAX_PHRASES) break;
    const phrase = phraseOf(url);
    if (phrase && !phrases.includes(phrase)) phrases.push(phrase);
  }
  if (phrases.length) return { phrases, why: null };
  if (sawUrlset) return { phrases, why: { kind: 'no_phrases' } };
  const why = WHY_ORDER.map((kind) => failures.find((f) => f.kind === kind)).find(Boolean) ?? { kind: 'no_sitemap' };
  return { phrases, why };
}

// ─── collect ───

// `gsc`, `google_ac`, `bing_ac`, `competitor:*` in config order, `seed`.
function sortSources(sources, competitorSources) {
  const rank = (s) => {
    if (s.startsWith('competitor:')) return [SOURCE_ORDER.indexOf('competitor'), competitorSources.indexOf(s)];
    return [SOURCE_ORDER.indexOf(s), 0];
  };
  return [...sources].sort((a, b) => {
    const [ra, ia] = rank(a);
    const [rb, ib] = rank(b);
    return ra - rb || ia - ib;
  });
}

export async function runResearchCollect({
  site, home, env = {}, now, mode = 'quick', seams = {}, exec, fetch, apiBase, tokenUrl,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const { ws, config } = await loadWorkspace({ site, home, env });
  const t = STRINGS[config.ui_locale] ?? STRINGS.en;
  const markets = marketsOf(config);
  const seedsText = await readText(path.join(ws, 'research', 'seeds.txt'));
  const { rows: gscRows, failure: gscFailure, notConnected: gscNotConnected, property: gscProperty } = await collectGsc({ ws, config, site, home, now, exec, fetch, apiBase, tokenUrl, sleep });
  if (seedsText === null && (gscRows === null || gscFailure)) {
    const why = gscFailure ? `failed (${gscFailure})` : `is not connected${gscNotConnected ? ` (${gscNotConnected})` : ''}`;
    throw researchError('RESEARCH_NO_SEEDS', `seo-machine: no research/seeds.txt and Search Console ${why}`);
  }
  const seeds = seedsByLocale(seedsText ?? '', markets);
  const brandTerms = (config.brand_terms ?? []).map((b) => String(b).toLowerCase()).filter(Boolean);

  // (market, query) → { query, market, sources, seed, numbers }
  const found = new Map();
  const add = ({ query, market, source, seed = '', numbers = null }) => {
    const q = normalise(query);
    if (!q) return;
    const key = rowKey(market, q);
    if (!found.has(key)) found.set(key, { query: q, market, sources: [], seed: '', numbers: null });
    const row = found.get(key);
    if (!row.sources.includes(source)) row.sources.push(source);
    if (!row.seed) row.seed = seed;
    if (numbers) row.numbers = numbers;
  };

  for (const m of markets) for (const seed of seeds.get(m.locale)) add({ query: seed, market: m.locale, source: 'seed', seed });
  for (const r of gscRows ?? []) {
    add({ query: r.query, market: 'all', source: 'gsc', numbers: { impressions: r.impressions, clicks: r.clicks, position: r.position } });
  }

  let autocompleteSegment = t.autocompleteOff;
  if (config.research?.autocomplete !== false) {
    const c = await collectAutocomplete({ ws, markets, seeds, budget: budgetFor(mode, markets.reduce((n, m) => n + seeds.get(m.locale).length, 0)), seams, sleep, now, add });
    const alphabet = c.otherAlphabet ? `, ${t.otherAlphabet} ${c.otherAlphabet}` : '';
    autocompleteSegment = `${t.autocomplete} ${c.google + c.bing + c.cached} (google ${c.google}, bing ${c.bing}, ${t.cached} ${c.cached}, ${t.skipped} ${c.skipped}${alphabet})`;
  }

  const competitorSources = [];
  const competitorNotes = [];
  let competitorCount = 0;
  for (const entry of config.competitors ?? []) {
    const base = competitorOrigin(entry);
    if (!base) {
      competitorNotes.push(`${entry} — ${t.competitorWhy.not_public}`);
      continue;
    }
    const host = new URL(base).hostname;
    const source = `competitor:${host}`;
    competitorSources.push(source);
    const { phrases, why } = await competitorPhrases(base, seams);
    competitorCount += phrases.length;
    for (const phrase of phrases) add({ query: phrase, market: 'all', source });
    const reason = why && t.competitorWhy[why.kind];
    competitorNotes.push(why ? `${host} — ${typeof reason === 'function' ? reason(why.status) : reason}` : `${host} ${phrases.length}`);
  }
  const competitorSegment = `${t.competitors} ${competitorCount}${competitorNotes.length ? ` (${competitorNotes.join('; ')})` : ''}`;

  // Existing rows keep their order and every cell; only Search Console numbers refresh.
  const keywordsPath = path.join(ws, 'research', 'keywords.csv');
  const existingText = await readText(keywordsPath);
  let header = KEYWORD_COLUMNS;
  let existing = [];
  if (existingText?.trim()) {
    const table = readTable(existingText);
    header = [...KEYWORD_COLUMNS, ...table.header.filter((c) => !KEYWORD_COLUMNS.includes(c))];
    // A query starting like a formula is stored with a leading ' (safeCell); compare the text.
    existing = table.rows.map((r) => ({ ...r, query: unsafeCell(r.query ?? '') }));
  }
  const existingKeys = new Set(existing.map((r) => rowKey(r.market, r.query)));
  for (const row of existing) {
    const numbers = found.get(rowKey(row.market, row.query))?.numbers;
    if (numbers) Object.assign(row, { impressions: String(numbers.impressions), clicks: String(numbers.clicks), position: String(numbers.position) });
  }

  const fresh = [...found.values()]
    .filter((r) => !existingKeys.has(rowKey(r.market, r.query)))
    .sort((a, b) => compare(a.market, b.market) || compare(a.query, b.query))
    .map((r) => ({
      query: r.query,
      market: r.market,
      source: sortSources(r.sources, competitorSources).join('+'),
      seed: r.seed,
      brand: brandTerms.some((b) => r.query.includes(b)) ? 'yes' : '',
      impressions: r.numbers ? String(r.numbers.impressions) : '',
      clicks: r.numbers ? String(r.numbers.clicks) : '',
      position: r.numbers ? String(r.numbers.position) : '',
    }));
  const all = [...existing, ...fresh];
  await writeAtomic(keywordsPath, formatCsv([header, ...all.map((r) => header.map((c) => (c === 'query' ? safeCell(r.query) : r[c] ?? '')))]));

  // A code with a known fix (GSC_QUOTA_PROJECT, GSC_NO_ACCESS) carries it, as track and publish do.
  const fixOf = (code) => {
    const fix = gscFix(code, { locale: config.ui_locale, property: gscProperty ?? config.gsc?.property ?? siteHost(site) });
    return fix ? `: ${fix}` : '';
  };
  let gscSegment = `gsc ${gscRows === null ? t.notConnected : gscRows.length}`;
  if (gscNotConnected) gscSegment += ` — ${gscNotConnected === NO_PROPERTY ? t.noProperty : `${t.noAccess(gscNotConnected)}${fixOf(gscNotConnected)}`}`;
  if (gscFailure) gscSegment = `gsc ${t.error} — ${gscFailure}${fixOf(gscFailure)}`;
  await appendLog(ws, {
    stage: `research ${mode}`,
    message: `${autocompleteSegment} · ${gscSegment} · ${competitorSegment} · ${t.newRows} ${fresh.length} · ${t.total} ${all.length}`,
    now,
  });
  return { keywordsPath };
}

// ─── score ───

// A 0–3 integer cell; an empty optional cell is null.
function scoreCell(row, column, { optional = false } = {}) {
  const value = row[column] ?? '';
  if (optional && value === '') return null;
  if (!/^[0-3]$/.test(value)) {
    throw researchError('RESEARCH_BAD_SCORE', `seo-machine: clusters.csv cluster ${row.cluster}: ${column} must be an integer 0–3, got ${JSON.stringify(value)}`);
  }
  return Number(value);
}

// Sum of a column's non-empty cells as a string, empty when none has a number.
function sumColumn(rows, column) {
  const values = rows.map((r) => r[column]).filter((v) => v !== '' && v !== undefined);
  return values.length ? String(values.reduce((sum, v) => sum + Number(v), 0)) : '';
}

// The row with the largest volume, as [volume, query] strings; ties go to the first
// query in plain order; both empty when no row has a volume. A cluster's rows are often
// variants of one search, so their sum overstates what one page can reach.
function topVolume(rows) {
  const top = rows
    .filter((r) => r.volume !== '' && r.volume !== undefined)
    .sort((a, b) => Number(b.volume) - Number(a.volume) || compare(a.query, b.query))[0];
  return top ? [String(Number(top.volume)), safeCell(top.query)] : ['', ''];
}

export async function runResearchScore({ site, home, env = {} }) {
  const { ws } = await loadWorkspace({ site, home, env });
  const clustersPath = path.join(ws, 'research', 'clusters.csv');
  const clusters = readTable(await readFile(clustersPath, 'utf8'));
  const columns = clusters.header.filter((c) => !SCORE_COLUMNS.includes(c));
  const keywordsText = await readText(path.join(ws, 'research', 'keywords.csv'));
  const keywords = keywordsText ? readTable(keywordsText).rows.map((r) => ({ ...r, query: unsafeCell(r.query ?? '') })) : [];

  const scored = clusters.rows
    .filter((row) => Object.values(row).some((v) => v !== ''))
    .map((row) => {
      const demand = scoreCell(row, 'demand', { optional: true });
      const base = scoreCell(row, 'fit') + scoreCell(row, 'winnability') + (3 - scoreCell(row, 'effort'));
      const mine = keywords.filter((k) => k.cluster === row.cluster);
      return {
        row, demand, base, queries: String(mine.length), gscImpressions: sumColumn(mine, 'impressions'), volume: sumColumn(mine, 'volume'), top: topVolume(mine),
      };
    });
  // base desc, then known demand desc with unknown after, then cluster name.
  scored.sort((a, b) => {
    if (a.base !== b.base) return b.base - a.base;
    if (a.demand !== b.demand) {
      if (a.demand === null) return 1;
      if (b.demand === null) return -1;
      return b.demand - a.demand;
    }
    return compare(a.row.cluster, b.row.cluster);
  });

  const out = scored.map((s, i) => [...columns.map((c) => s.row[c]), s.queries, s.gscImpressions, s.volume, ...s.top, String(s.base), String(i + 1)]);
  await writeAtomic(clustersPath, formatCsv([[...columns, ...SCORE_COLUMNS], ...out]));
  return { clustersPath };
}

// The pain and interest map's check (references/research.md): whether the map can carry
// a strategy. Read-only.
export async function runResearchCheckMap({ site, home, env = {}, now = new Date() }) {
  const { ws, config } = await loadWorkspace({ site, home, env });
  const result = await checkPainMap(ws, { locale: config.ui_locale ?? 'en', now });
  return {
    ...result,
    fails: result.checks.filter((c) => c.status === 'fail').length,
    warns: result.checks.filter((c) => c.status === 'warn').length,
  };
}

export const checkLines = (head, result) => [
  `${head}: ${result.fails} fail · ${result.warns} warn`,
  ...result.checks.map((c) => (c.status === 'ok' ? `ok ${c.check}` : `${c.status} ${c.check} — ${c.reason}`)),
];

// ─── CLI ───

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { args: { site, full, quick }, unknown } = parseFlags(rest, {
    values: { '--site': 'site' }, booleans: { '--full': 'full', '--quick': 'quick' },
  });
  const mode = full ? 'full' : 'quick';
  if (unknown !== undefined || (full && quick) || !['collect', 'score', 'check-map'].includes(command) || !site || (command === 'check-map' && (full || quick))) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const base = { site, home: os.homedir(), env: process.env, now: new Date() };
    if (command === 'check-map') {
      const result = await runResearchCheckMap(base);
      process.stdout.write(checkLines(`pain-map ${result.report?.name ?? '—'}`, result).join('\n') + '\n');
      process.exit(result.fails ? 3 : 0);
    }
    const outPath = command === 'collect'
      ? (await runResearchCollect({ ...base, mode })).keywordsPath
      : (await runResearchScore(base)).clustersPath;
    process.stdout.write(`${outPath}\n`);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
