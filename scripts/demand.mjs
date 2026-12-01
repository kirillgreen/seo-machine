// Demand run: numbers for the queries research found, from four sources.
//
// - `bukvarix` (free) fills empty Russian-market volumes from the Bukvarix API.
// - `volumes` fills the `volume` column of research/keywords.csv from the user's
//   own DataForSEO account (Google Ads search volume, one task per request, up to
//   1000 keywords per task, at least 5 s apart).
// - `competitors` writes the keywords a competitor domain ranks for
//   (DataForSEO Labs) to research/ranked-<domain>.csv.
// - `serp` saves the Google results and People Also Ask questions of a list of
//   queries (DataForSEO SERP) under research/serp/dfs/ and research/serp-paa.csv.
//
// The three DataForSEO subcommands share one rule set. Without --yes they only
// print the estimate, with every check the --yes run would fail. With --yes they
// refuse to run without the caps the user set or above them, check the caps
// again before every request, record every charge in the one spend.json ledger
// (under a lock file) and append one line to log.md. Prices and caps must be
// finite numbers ≥ 0, or nothing runs. Money is counted in integer millionths
// of a dollar, so sub-cent prices add up exactly. The login and password come
// only from the environment and are never written or printed.

import { createHash } from 'node:crypto';
import { link, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveWorkspace, readJson, writeJson, appendLog, siteHost } from './lib/workspace.mjs';
import { formatCsv, parseCsv, safeCell, unsafeCell } from './lib/csv.mjs';
import { ruPlural, enPlural } from './lib/plural.mjs';
import { parseFlags } from './lib/args.mjs';

const DEFAULT_API_BASE = 'https://api.dataforseo.com';
const ENDPOINT = '/v3/keywords_data/google_ads/search_volume/live';
const LABS_ENDPOINT = '/v3/dataforseo_labs/google/ranked_keywords/live';
const SERP_ENDPOINT = '/v3/serp/google/organic/live/advanced';
// Google Ads search volume, Live mode: $0.09 a task of up to 1,000 keywords, no
// per-keyword part (dataforseo.com/pricing/keywords-data/google-ads, 2026-11-29;
// a real run was charged exactly $0.090).
const DEFAULT_PRICE = 0.09;
// Measured on a real account (2026-11-03): Labs ranked keywords ≈ $0.014 per
// call + $0.0001 per row; organic SERP advanced live ≈ $0.00215 per query.
const DEFAULT_RANKED_CALL = 0.014;
const DEFAULT_RANKED_ROW = 0.0001;
const DEFAULT_SERP = 0.00215;
const DEFAULT_RANKED_LIMIT = 500;
const MAX_RANKED_LIMIT = 1000;
const TASK_SIZE = 1000;
const PACE_MS = 5000;
const MAX_CHARS = 80;
const MAX_WORDS = 10;
const OK = 20000;
const MICRO = 1000000;
const DAY_MS = 86400000;
const RECHECK_DAYS = 30;
const SERP_FRESH_MS = 30 * DAY_MS;
// The largest price or cap taken as money: anything above is a typo, not a budget.
const MAX_MONEY = 1e9;
// A charge spend.json cannot record is retried this many times in all.
const SETTLE_TRIES = 3;
// spend.json lock: retried every LOCK_RETRY_MS for up to LOCK_WAIT_MS; a lock
// older than LOCK_STALE_MS is a crashed run's and is taken over.
const LOCK_RETRY_MS = 20;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const USAGE = [
  'usage: node scripts/demand.mjs volumes --site <host> [--yes]',
  '       node scripts/demand.mjs bukvarix --site <host> [--yes]',
  '       node scripts/demand.mjs competitors --site <host> --domain <domain> [--limit N] [--contains <word>] [--market <locale>] [--yes]',
  '       node scripts/demand.mjs serp --site <host> --file <queries.txt> [--market <locale>] [--yes]',
].join('\n');

// ISO 3166-1 numeric per gl; DataForSEO's location_code is 2000 + this.
const ISO_NUMERIC = {
  us: 840, gb: 826, ca: 124, au: 36, ie: 372, nz: 554, in: 356, de: 276, at: 40, ch: 756,
  fr: 250, es: 724, it: 380, pt: 620, br: 76, mx: 484, ar: 32, nl: 528, be: 56, pl: 616,
  se: 752, no: 578, dk: 208, fi: 246, cz: 203, ua: 804, ru: 643, kz: 398, by: 112, tr: 792,
  il: 376, ae: 784, sa: 682, jp: 392, kr: 410, cn: 156, sg: 702,
};

const STRINGS = {
  ru: {
    estimate: (tasks, keywords, usd) =>
      `оценка: ${tasks} ${ruPlural(tasks, 'запрос', 'запроса', 'запросов')} к DataForSEO · ${keywords} ${ruPlural(keywords, 'ключ', 'ключа', 'ключей')} · ~$${usd}`,
    nothing: 'нечего запрашивать',
    spent: 'потрачено',
    log: (s) => `dataforseo · запросов ${s.requests} · объёмы ${s.filled} · нет данных ${s.noData}${s.unmatched ? ` · без строки ${s.unmatched}` : ''} · потрачено $${s.spent} (оценка $${s.estimate}) · за месяц $${s.month} из $${s.cap}${s.stopped ? ` · остановлено ${s.stopped}` : ''}`,
    rankedEstimate: (rows, usd) => `оценка: 1 запрос к DataForSEO · до ${rows} ${ruPlural(rows, 'строки', 'строк', 'строк')} · ~$${usd}`,
    rankedDone: (rows, file) => `строк ${rows} → ${file}`,
    rankedLog: (s) => `dataforseo labs · ${s.domain} · ${s.market} · строк ${s.rows} из ${s.total} · потрачено $${s.spent} (оценка $${s.estimate}) · за месяц $${s.month} из $${s.cap}${s.stopped ? ` · остановлено ${s.stopped}` : ''}`,
    serpEstimate: (tasks, usd) =>
      `оценка: ${tasks} ${ruPlural(tasks, 'запрос', 'запроса', 'запросов')} к DataForSEO · ${tasks} ${ruPlural(tasks, 'ключ', 'ключа', 'ключей')} · ~$${usd}`,
    serpDone: (paa, file) => `вопросов PAA ${paa} → ${file}`,
    serpLog: (s) => `dataforseo serp · ${s.market} · запросов ${s.requests} · paa ${s.paa} · потрачено $${s.spent} (оценка $${s.estimate}) · за месяц $${s.month} из $${s.cap}${s.stopped ? ` · остановлено ${s.stopped}` : ''}`,
    notConfigured: (p) => `нет данных — не подключено: поставщик спроса ${p}, а не dataforseo; задай demand.provider "dataforseo" в config.json`,
    noCap: 'держу — платный запуск без лимитов: задай demand.cap_per_run и demand.cap_per_month (USD, числа ≥ 0) в config.json',
    capRun: (est, cap) => `держу — оценка $${est} выше cap_per_run $${cap}`,
    capMonth: (total, cap) => `держу — траты за месяц вместе с оценкой, $${total}, выше cap_per_month $${cap}`,
    nextRun: (next, total, cap) => `держу — следующий запрос (~$${next}) довёл бы этот запуск до $${total}, выше cap_per_run $${cap}`,
    nextMonth: (next, total, cap) => `держу — следующий запрос (~$${next}) довёл бы месяц до $${total}, выше cap_per_month $${cap}`,
    noCreds: 'нет данных — не подключено: для платного запуска задай DATAFORSEO_LOGIN и DATAFORSEO_PASSWORD в окружении',
    auth: (status) => `ошибка — DataForSEO не принял логин и пароль (HTTP ${status}); проверь DATAFORSEO_LOGIN и DATAFORSEO_PASSWORD`,
    api: (message) => `ошибка — DataForSEO: ${message}`,
    down: (cause) => `ошибка — DataForSEO недоступен (${cause}); проверь подключение к интернету и попробуй снова`,
    noMarket: (locales) => `держу — выбери рынок: --market ${locales.join(' | ')}`,
    unknownMarket: (m, locales) => `держу — в config.json нет локали страниц ${m}; есть: ${locales.join(', ')}`,
    noLocation: (m) => `держу — у рынка ${m} нет страны: задай market.gl или market.location_code для этой локали в config.json`,
    badDomain: (d) => `держу — ${JSON.stringify(d ?? '')} не похоже на домен; нужен вид example.com`,
    badLimit: (l) => `держу — --limit ${JSON.stringify(l)}: нужно целое число от 1 до ${MAX_RANKED_LIMIT}`,
    noFile: (f) => `держу — нет файла с запросами ${f ?? '(--file не задан)'}; положи запросы по одному на строку и передай --file`,
    badPrice: (key, v) => `держу — demand.${key} ${JSON.stringify(v)}: нужна цена в USD, число больше 0 и не больше ${MAX_MONEY}, или убери ключ, чтобы взять цену по умолчанию`,
    locked: (file) => `держу — ${file} занят другим запуском дольше ${LOCK_WAIT_MS / 1000} с; попробуй снова, когда он закончит`,
    ledgerBad: (month, field, v) => `держу — spend.json, месяц ${month}: ${field} ${JSON.stringify(v)} — не сумма в USD; поправь файл руками`,
    reserved: (h, month) => `в spend.json зарезервировано $${h.usd} запуском pid ${h.pid} с ${h.at}; резерв входит в лимит месяца. Если этот запуск уже не идёт, удали его запись из months.${month}.reserved`,
    unrecorded: (cost, code) => `трата $${cost} не записана в spend.json (${code}); её резерв остался в months.*.reserved — замени его этой суммой в usd и requests руками`,
  },
  en: {
    estimate: (tasks, keywords, usd) =>
      `estimate: ${tasks} DataForSEO ${enPlural(tasks, 'request', 'requests')} · ${keywords} ${enPlural(keywords, 'keyword', 'keywords')} · ~$${usd}`,
    nothing: 'nothing to request',
    spent: 'spent',
    log: (s) => `dataforseo · requests ${s.requests} · volumes ${s.filled} · no data ${s.noData}${s.unmatched ? ` · unmatched ${s.unmatched}` : ''} · spent $${s.spent} (estimate $${s.estimate}) · this month $${s.month} of $${s.cap}${s.stopped ? ` · stopped ${s.stopped}` : ''}`,
    rankedEstimate: (rows, usd) => `estimate: 1 DataForSEO request · up to ${rows} ${enPlural(rows, 'row', 'rows')} · ~$${usd}`,
    rankedDone: (rows, file) => `rows ${rows} → ${file}`,
    rankedLog: (s) => `dataforseo labs · ${s.domain} · ${s.market} · rows ${s.rows} of ${s.total} · spent $${s.spent} (estimate $${s.estimate}) · this month $${s.month} of $${s.cap}${s.stopped ? ` · stopped ${s.stopped}` : ''}`,
    serpEstimate: (tasks, usd) =>
      `estimate: ${tasks} DataForSEO ${enPlural(tasks, 'request', 'requests')} · ${tasks} ${enPlural(tasks, 'query', 'queries')} · ~$${usd}`,
    serpDone: (paa, file) => `PAA questions ${paa} → ${file}`,
    serpLog: (s) => `dataforseo serp · ${s.market} · queries ${s.requests} · paa ${s.paa} · spent $${s.spent} (estimate $${s.estimate}) · this month $${s.month} of $${s.cap}${s.stopped ? ` · stopped ${s.stopped}` : ''}`,
    notConfigured: (p) => `no data — not connected: the demand provider is ${p}, not dataforseo; set demand.provider to "dataforseo" in config.json`,
    noCap: 'holding — no caps for a paid run: set demand.cap_per_run and demand.cap_per_month (USD, numbers ≥ 0) in config.json',
    capRun: (est, cap) => `holding — the estimate $${est} is above cap_per_run $${cap}`,
    capMonth: (total, cap) => `holding — this month's spend plus the estimate, $${total}, is above cap_per_month $${cap}`,
    nextRun: (next, total, cap) => `holding — the next request (~$${next}) would take this run to $${total}, above cap_per_run $${cap}`,
    nextMonth: (next, total, cap) => `holding — the next request (~$${next}) would take this month to $${total}, above cap_per_month $${cap}`,
    noCreds: 'no data — not connected: set DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD in the environment for a paid run',
    auth: (status) => `error — DataForSEO refused the credentials (HTTP ${status}); check DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD`,
    api: (message) => `error — DataForSEO: ${message}`,
    down: (cause) => `error — DataForSEO is unreachable (${cause}); check the internet connection and try again`,
    noMarket: (locales) => `holding — pick a market: --market ${locales.join(' | ')}`,
    unknownMarket: (m, locales) => `holding — config.json has no page locale ${m}; it has: ${locales.join(', ')}`,
    noLocation: (m) => `holding — the market ${m} has no country: set market.gl or market.location_code for this locale in config.json`,
    badDomain: (d) => `holding — ${JSON.stringify(d ?? '')} is not a domain; expected example.com`,
    badLimit: (l) => `holding — --limit ${JSON.stringify(l)}: expected a whole number from 1 to ${MAX_RANKED_LIMIT}`,
    noFile: (f) => `holding — no queries file ${f ?? '(no --file given)'}; put one query per line and pass --file`,
    badPrice: (key, v) => `holding — demand.${key} ${JSON.stringify(v)}: expected a price in USD above 0 and at most ${MAX_MONEY}, or remove the key to use the default`,
    locked: (file) => `holding — another run has held ${file} for over ${LOCK_WAIT_MS / 1000} s; try again when it is done`,
    ledgerBad: (month, field, v) => `holding — spend.json, month ${month}: ${field} ${JSON.stringify(v)} is not an amount in USD; fix the file by hand`,
    reserved: (h, month) => `spend.json holds $${h.usd} reserved by pid ${h.pid} since ${h.at}; the month cap counts it. If that run is no longer going, delete its entry from months.${month}.reserved`,
    unrecorded: (cost, code) => `the charge of $${cost} is not recorded in spend.json (${code}); its reservation stays in months.*.reserved: replace it by hand with this amount in usd and requests`,
  },
};

function demandError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const toMicro = (amount) => Math.round(amount * MICRO);
// USD text: three decimals, more only when the amount needs them (up to six).
function usd(micro) {
  const [whole, frac = ''] = (micro / MICRO).toFixed(6).replace(/0+$/, '').split('.');
  return `${whole}.${frac.padEnd(3, '0')}`;
}
const rowKey = (market, keyword) => `${market}\u0000${keyword.toLowerCase()}`;
const isMoney = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_MONEY;
const isCap = isMoney;

// A configured price in millionths: the default when unset, else money of at least
// one millionth. A price of 0 would let every request through any cap.
function priceOf(demand, key, fallback, t) {
  const value = demand?.[key];
  if (value === undefined || value === null) return toMicro(fallback);
  if (!isMoney(value) || toMicro(value) < 1) throw demandError('DEMAND_BAD_PRICE', `seo-machine: ${t.badPrice(key, value)}`);
  return toMicro(value);
}

const stringsFor = (config) => STRINGS[config.ui_locale] ?? STRINGS.en;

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
  const [header = [], ...rows] = parseCsv(text ?? '');
  return { header, rows: rows.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i] ?? '']))) };
}

const tableCsv = (header, rows) => formatCsv([header, ...rows.map((r) => header.map((c) => r[c] ?? ''))]);
// keywords.csv and the Bukvarix sidecar store a query that starts like a formula with
// a leading ' (research.mjs writes it so): read the text, write it back safe.
const readQueryTable = (text) => {
  const table = readTable(text);
  return { ...table, rows: table.rows.map((r) => ({ ...r, query: unsafeCell(r.query ?? '') })) };
};
const queryCsv = (header, rows) => tableCsv(header, rows.map((r) => ({ ...r, query: safeCell(r.query) })));

// Page locale → { language_code, location_code }, location_code null when unknown.
function marketTargets(config) {
  const targets = new Map();
  for (const p of config.page_locales ?? []) {
    const m = p.market ?? {};
    const iso = ISO_NUMERIC[String(m.gl ?? '').toLowerCase()];
    const location = typeof m.location_code === 'number' ? m.location_code : iso ? 2000 + iso : null;
    targets.set(p.locale, { language_code: m.hl ?? p.locale, location_code: location });
  }
  return targets;
}

// The one market a competitors or serp run targets: the locale `market` names,
// or the site's only page locale.
function pickMarket(config, market, t) {
  const targets = marketTargets(config);
  const locales = [...targets.keys()];
  if (!market) {
    if (locales.length !== 1) throw demandError('DEMAND_NO_MARKET', `seo-machine: ${t.noMarket(locales)}`);
    [market] = locales;
  }
  const target = targets.get(market);
  if (!target) throw demandError('DEMAND_NO_MARKET', `seo-machine: ${t.unknownMarket(market, locales)}`);
  if (target.location_code === null) throw demandError('DEMAND_NO_MARKET', `seo-machine: ${t.noLocation(market)}`);
  return { market, ...target };
}

// True when `checked` (YYYY-MM-DD) is at most 30 whole UTC days before `today`.
function checkedRecently(checked, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checked ?? '')) return false;
  const days = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${checked}T00:00:00Z`)) / DAY_MS;
  return days >= 0 && days <= RECHECK_DAYS;
}

// Candidate rows grouped into tasks of at most 1000 keywords, plus skip counts.
// A row answered within the last 30 days, volume or not, is not paid for again.
function plan(rows, targets, today) {
  const skipped = { market: 0, length: 0, location: 0 };
  const groups = new Map();
  for (const row of rows) {
    if (!row.cluster || row.volume || row.brand === 'yes') continue;
    if (checkedRecently(row.volume_checked, today)) continue;
    if (row.market === 'all') {
      skipped.market += 1;
      continue;
    }
    const target = targets.get(row.market);
    if (!target) continue;
    if (row.query.length > MAX_CHARS || row.query.trim().split(/\s+/).length > MAX_WORDS) {
      skipped.length += 1;
      continue;
    }
    if (target.location_code === null) {
      skipped.location += 1;
      continue;
    }
    if (!groups.has(row.market)) groups.set(row.market, { target, keywords: new Map() });
    groups.get(row.market).keywords.set(row.query.toLowerCase(), row.query);
  }
  const tasks = [];
  for (const [market, { target, keywords }] of groups) {
    const list = [...keywords.values()];
    for (let i = 0; i < list.length; i += TASK_SIZE) tasks.push({ market, ...target, keywords: list.slice(i, i + TASK_SIZE) });
  }
  return { tasks, keywords: tasks.reduce((n, task) => n + task.keywords.length, 0), skipped };
}

// ─── The paid run shared by volumes, competitors and serp ───

function requireDataforseo(config, t) {
  const provider = config.demand?.provider;
  if (provider !== 'dataforseo') throw demandError('DEMAND_NOT_CONFIGURED', `seo-machine: ${t.notConfigured(provider ?? 'free')}`);
  return config.demand;
}

// spend.json is re-read before every check. Its month entry is { usd, requests,
// reserved? }: `reserved` lists the projected cost of each request in flight as
// { id, pid, usd, at }, so a run in another process counts it against the month cap
// before its own request. Every write happens under spend.json.lock.
//
// The lock file holds `<pid> <ms> <token>` and is created whole (a temp file
// hard-linked into place), so no reader sees it empty. It is stale when its pid is
// dead, or, with no readable pid, when it is older than the stale timeout. Stale
// locks are removed one run at a time (takeOver), and only the holder whose token
// is still in the file removes a live one. One held past the wait limit stops with
// DEMAND_LEDGER_LOCKED. A crashed run's reservation stays until a person removes it:
// the estimate run names it (DEMAND_RESERVED).
export function ledger(ws, now, { retryMs = LOCK_RETRY_MS, waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS, t = STRINGS.en } = {}) {
  const month = now.toISOString().slice(0, 7);
  const lockPath = path.join(ws, 'spend.json.lock');
  const bad = (field, value) => demandError('DEMAND_LEDGER_BAD', `seo-machine: ${t.ledgerBad(month, field, value)}`);
  const read = async () => {
    const book = await readJson(ws, 'spend.json', { months: {} });
    const entry = book.months?.[month] ?? {};
    const usdValue = 'usd' in entry ? entry.usd : 0;
    if (!isMoney(usdValue)) throw bad('usd', usdValue);
    const holds = entry.reserved ?? [];
    if (!Array.isArray(holds)) throw bad('reserved', holds);
    for (const h of holds) if (!isMoney(h?.usd)) throw bad('reserved.usd', h?.usd);
    return {
      book,
      spent: toMicro(usdValue),
      requests: entry.requests ?? 0,
      holds,
      reserved: holds.reduce((sum, h) => sum + toMicro(h.usd), 0),
    };
  };
  const write = async (current, { spent = current.spent, requests = current.requests, holds = current.holds }) => {
    const entry = { usd: spent / MICRO, requests, ...(holds.length ? { reserved: holds } : {}) };
    await writeJson(ws, 'spend.json', { ...current.book, months: { ...current.book.months, [month]: entry } });
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code !== 'ESRCH';
    }
  };
  const isStale = async (text) => {
    const pid = Number((text ?? '').split(/\s+/)[0]);
    if (Number.isInteger(pid) && pid > 0) return !alive(pid);
    const info = await stat(lockPath).catch(() => null);
    return Boolean(info) && Date.now() - info.mtimeMs > staleMs;
  };
  const unique = () => `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const newToken = () => `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}\n`;
  // Creates `file` holding `token` in one step; false when it exists.
  const create = async (file, token) => {
    const tmp = `${file}.tmp.${unique()}`;
    await writeFile(tmp, token, { flag: 'wx' });
    try {
      await link(tmp, file);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      return false;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  };
  // Removes the stale lock `seen`, one run at a time: under spend.json.lock.takeover
  // the lock is read again and removed only if it still holds `seen`, so a lock a
  // faster run created meanwhile is never removed. A takeover file whose pid is dead
  // (a run that crashed mid-takeover) is removed.
  const takeOver = async (seen) => {
    const guardPath = `${lockPath}.takeover`;
    const token = newToken();
    if (!(await create(guardPath, token))) {
      const guard = await readFile(guardPath, 'utf8').catch(() => null);
      const pid = Number((guard ?? '').split(/\s+/)[0]);
      if (guard !== null && Number.isInteger(pid) && pid > 0 && !alive(pid)) await unlink(guardPath).catch(() => {});
      return;
    }
    try {
      if ((await readFile(lockPath, 'utf8').catch(() => null)) === seen) await unlink(lockPath).catch(() => {});
    } finally {
      if ((await readFile(guardPath, 'utf8').catch(() => null)) === token) await unlink(guardPath).catch(() => {});
    }
  };
  const lock = async () => {
    await mkdir(ws, { recursive: true });
    const token = newToken();
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (await create(lockPath, token)) return token;
      const seen = await readFile(lockPath, 'utf8').catch(() => null);
      if (seen !== null && (await isStale(seen))) {
        await takeOver(seen);
        continue;
      }
      if (Date.now() >= deadline) throw demandError('DEMAND_LEDGER_LOCKED', `seo-machine: ${t.locked('spend.json')}`);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  };
  const locked = async (fn) => {
    const token = await lock();
    try {
      return await fn(await read());
    } finally {
      if ((await readFile(lockPath, 'utf8').catch(() => null)) === token) await unlink(lockPath).catch(() => {});
    }
  };
  // Reserves `projected` (millionths) when spent + reserved + projected stays
  // within capMonth: { id } on success, { id: null, total } when the cap refuses it.
  const reserve = (projected, capMonth) => locked(async (current) => {
    const total = current.spent + current.reserved + projected;
    if (total > capMonth) return { id: null, total };
    const id = unique();
    await write(current, { holds: [...current.holds, { id, pid: process.pid, usd: projected / MICRO, at: new Date().toISOString() }] });
    return { id, total };
  });
  const withoutHold = (current, id) => current.holds.filter((h) => h.id !== id);
  // The answer came: the reservation goes, the actual cost and one request are added.
  const settle = (id, cost) => locked((current) =>
    write(current, { spent: current.spent + cost, requests: current.requests + 1, holds: withoutHold(current, id) }));
  const release = (id) => locked((current) => write(current, { holds: withoutHold(current, id) }));
  const charge = (cost) => settle(null, cost);
  // A charge that could not be recorded: log.md and stderr say so, with the amount.
  const unrecorded = async (cost, err) => {
    const message = t.unrecorded(usd(cost), err.code ?? err.message);
    process.stderr.write(`seo-machine: ${message}\n`);
    await appendLog(ws, { stage: 'demand', message, now }).catch(() => {});
  };
  return { month, read, reserve, settle, release, charge, unrecorded };
}

// Every check a paid run must pass, in order, as [{ code, message }]: both caps
// set, the estimate within the run cap and within what is left of the month
// cap (with the reservations in flight), and the credentials present; then one
// DEMAND_RESERVED note per reservation, which does not block. Reads spend.json,
// writes nothing.
async function paidBlockers({ demand, estimate, book, env, t }) {
  const blockers = [];
  const block = (code, message) => blockers.push({ code, message: `seo-machine: ${message}` });
  const { cap_per_run: perRun, cap_per_month: perMonth } = demand;
  if (!isCap(perRun) || !isCap(perMonth)) block('DEMAND_NO_CAP', t.noCap);
  else {
    if (estimate > toMicro(perRun)) block('DEMAND_CAP_RUN', t.capRun(usd(estimate), usd(toMicro(perRun))));
    const { spent: monthSpent, reserved } = await book.read();
    const total = monthSpent + reserved + estimate;
    if (total > toMicro(perMonth)) block('DEMAND_CAP_MONTH', t.capMonth(usd(total), usd(toMicro(perMonth))));
  }
  if (!env.DATAFORSEO_LOGIN || !env.DATAFORSEO_PASSWORD) block('DEMAND_NO_CREDENTIALS', t.noCreds);
  // Reservations in flight or left by a crashed run: named, never blocking by themselves.
  for (const h of (await book.read()).holds) block('DEMAND_RESERVED', t.reserved({ ...h, usd: usd(toMicro(h.usd)) }, book.month));
  return blockers;
}

const NOTE_CODES = new Set(['DEMAND_RESERVED']);

// Before a paid run: the first blocker stops it; none gives the Authorization header.
async function preflight({ demand, estimate, book, env, t }) {
  const [first] = (await paidBlockers({ demand, estimate, book, env, t })).filter((b) => !NOTE_CODES.has(b.code));
  if (first) throw demandError(first.code, first.message);
  return `Basic ${Buffer.from(`${env.DATAFORSEO_LOGIN}:${env.DATAFORSEO_PASSWORD}`).toString('base64')}`;
}

// Sends the tasks one by one. Each task is { endpoint, body, price } with price
// in millionths; the next task is projected at the higher of its price and the
// highest cost charged so far in this run, checked against the run cap, then
// reserved in spend.json against the month cap (with every other run's
// reservations), so two runs can never both pass it. A charged answer settles
// its reservation before its status is judged; a request that charged nothing
// releases it. A charge spend.json cannot record is retried, then written to
// log.md and stderr; the paid answer is still handled, and the run stops.
// `onAnswer(task, answer)` handles a successful task. Returns { spent, requests,
// stopped } and never throws for a stop: the caller logs, then rethrows.
export async function sendPaid({ tasks, demand, book, authorization, fetch, apiBase, sleep, paceMs, t, onAnswer }) {
  const base = apiBase.replace(/\/+$/, '');
  const apiError = (message) => demandError('DEMAND_API', `seo-machine: ${t.api(message)}`);
  let spent = 0;
  let highest = 0;
  let requests = 0;
  try {
    if (!isCap(demand.cap_per_run) || !isCap(demand.cap_per_month)) throw demandError('DEMAND_NO_CAP', `seo-machine: ${t.noCap}`);
    const capRun = toMicro(demand.cap_per_run);
    const capMonth = toMicro(demand.cap_per_month);
    for (const [i, task] of tasks.entries()) {
      if (i > 0 && paceMs) await sleep(paceMs);
      const next = Math.max(task.price, highest);
      // A price that is not money above 0 would make every cap comparison pass.
      if (!isMoney(next) || !isMoney(task.price) || task.price < 1) {
        throw demandError('DEMAND_BAD_PRICE', `seo-machine: projected cost ${String(task.price)} is not a price above 0`);
      }
      if (spent + next > capRun) {
        throw demandError('DEMAND_CAP_RUN', `seo-machine: ${t.nextRun(usd(next), usd(spent + next), usd(capRun))}`);
      }
      const hold = await book.reserve(next, capMonth);
      if (hold.id === null) {
        throw demandError('DEMAND_CAP_MONTH', `seo-machine: ${t.nextMonth(usd(next), usd(hold.total), usd(capMonth))}`);
      }
      let held = true;
      let unrecorded = null;
      try {
        requests += 1;
        let res;
        try {
          res = await fetch(`${base}${task.endpoint}`, {
            method: 'POST',
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body: JSON.stringify([task.body]),
          });
        } catch (err) {
          throw demandError('DEMAND_API', `seo-machine: ${t.down(err.cause?.code ?? err.message)}`);
        }
        if (res.status === 401 || res.status === 403) throw demandError('DEMAND_AUTH', `seo-machine: ${t.auth(res.status)}`);
        let body;
        try {
          body = JSON.parse(await res.text());
        } catch {
          body = {};
        }
        if (res.ok) {
          const cost = isMoney(body.cost) ? toMicro(body.cost) : task.price;
          spent += cost;
          highest = Math.max(highest, cost);
          held = false;
          for (let attempt = 1; ; attempt++) {
            try {
              await book.settle(hold.id, cost);
              break;
            } catch (err) {
              if (attempt < SETTLE_TRIES) continue;
              unrecorded = err;
              await book.unrecorded(cost, err);
              break;
            }
          }
        }
        if (!res.ok || body.status_code !== OK) throw unrecorded ?? apiError(body.status_message ?? `HTTP ${res.status}`);
        const answer = body.tasks?.[0];
        if (answer?.status_code !== OK) throw unrecorded ?? apiError(answer?.status_message ?? 'no task in the response');
        await onAnswer(task, answer);
        if (unrecorded) throw unrecorded;
      } finally {
        // Nothing was charged: free the reservation. If even that fails, it stays visible.
        if (held) await book.release(hold.id).catch(() => {});
      }
    }
  } catch (err) {
    return { spent, requests, stopped: err };
  }
  return { spent, requests, stopped: null };
}

// ─── volumes ───

export async function runDemand({
  site, home, env = {}, now, yes = false, fetch = globalThis.fetch, apiBase = DEFAULT_API_BASE,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = (await readJson(ws, 'config.json', null)) ?? {};
  const t = stringsFor(config);
  const demand = requireDataforseo(config, t);

  const keywordsPath = path.join(ws, 'research', 'keywords.csv');
  const table = readQueryTable(await readText(keywordsPath));
  const today = now.toISOString().slice(0, 10);
  const { tasks, keywords, skipped } = plan(table.rows, marketTargets(config), today);
  const price = priceOf(demand, 'price_per_request', DEFAULT_PRICE, t);
  const estimate = tasks.length * price;
  const result = { estimate: estimate / MICRO, tasks: tasks.length, keywords, skipped, spent: 0, blockers: [] };
  const book = ledger(ws, now, { t });
  if (!yes) return tasks.length ? { ...result, blockers: await paidBlockers({ demand, estimate, book, env, t }) } : result;
  if (!tasks.length) return result;

  const authorization = await preflight({ demand, estimate, book, env, t });

  const header = [...table.header];
  for (const column of ['volume', 'volume_checked']) if (!header.includes(column)) header.push(column);
  const rowsByKey = new Map();
  for (const row of table.rows) {
    const key = rowKey(row.market, row.query);
    if (!rowsByKey.has(key)) rowsByKey.set(key, []);
    rowsByKey.get(key).push(row);
  }

  let filled = 0;
  let noData = 0;
  let unmatched = 0;
  const { spent, requests, stopped } = await sendPaid({
    tasks: tasks.map((task) => ({
      market: task.market,
      endpoint: ENDPOINT,
      body: { keywords: task.keywords, language_code: task.language_code, location_code: task.location_code },
      price,
    })),
    demand, book, authorization, fetch, apiBase, sleep, paceMs: PACE_MS, t,
    onAnswer: async (task, answer) => {
      for (const item of answer.result ?? []) {
        const rows = rowsByKey.get(rowKey(task.market, String(item.keyword))) ?? [];
        if (!rows.length) unmatched += 1;
        const hasVolume = typeof item.search_volume === 'number';
        if (!hasVolume) noData += 1;
        for (const row of rows) {
          row.volume_checked = today;
          if (!hasVolume) continue;
          row.volume = String(item.search_volume);
          filled += 1;
        }
      }
      await writeAtomic(keywordsPath, queryCsv(header, table.rows));
    },
  });

  // One log line for every run that sent a request, naming the stop if any.
  if (requests > 0) {
    await appendLog(ws, {
      stage: 'demand',
      message: t.log({
        requests, filled, noData, unmatched, spent: usd(spent), estimate: usd(estimate),
        month: usd((await book.read()).spent), cap: usd(toMicro(demand.cap_per_month)), stopped: stopped?.code,
      }),
      now,
    });
  }
  if (stopped) throw stopped;
  return { ...result, spent: spent / MICRO };
}

// ─── competitors: DataForSEO Labs ranked keywords ───

const RANKED_COLUMNS = ['keyword', 'market', 'volume', 'difficulty', 'intent', 'position', 'url', 'etv', 'source', 'fetched_at'];

// A competitor given as a host or URL → its bare host without `www.`.
function competitorHost(domain, t) {
  try {
    if (domain === undefined || domain === null || !String(domain).trim()) throw new Error('empty');
    return siteHost(domain).replace(/^www\./, '');
  } catch {
    throw demandError('DEMAND_BAD_DOMAIN', `seo-machine: ${t.badDomain(domain)}`);
  }
}

function rankedLimit(limit, t) {
  if (limit === undefined || limit === null) return DEFAULT_RANKED_LIMIT;
  const n = typeof limit === 'number' ? limit : /^\d+$/.test(String(limit)) ? Number(limit) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_RANKED_LIMIT) throw demandError('DEMAND_BAD_LIMIT', `seo-machine: ${t.badLimit(limit)}`);
  return n;
}

const cell = (value) => (value === null || value === undefined ? '' : String(value));

export async function runCompetitors({
  site, home, env = {}, now, yes = false, fetch = globalThis.fetch, apiBase = DEFAULT_API_BASE,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  domain, limit, contains, market,
}) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = (await readJson(ws, 'config.json', null)) ?? {};
  const t = stringsFor(config);
  const demand = requireDataforseo(config, t);
  const target = competitorHost(domain, t);
  const rows = rankedLimit(limit, t);
  const where = pickMarket(config, market, t);
  const estimate = priceOf(demand, 'price_ranked_call', DEFAULT_RANKED_CALL, t) + rows * priceOf(demand, 'price_ranked_row', DEFAULT_RANKED_ROW, t);
  const file = path.join('research', `ranked-${target}.csv`);
  const result = { estimate: estimate / MICRO, tasks: 1, rows, market: where.market, domain: target, file, spent: 0, written: 0, total: null, blockers: [] };
  const book = ledger(ws, now, { t });
  if (!yes) return { ...result, blockers: await paidBlockers({ demand, estimate, book, env, t }) };

  const authorization = await preflight({ demand, estimate, book, env, t });
  const body = {
    target,
    language_code: where.language_code,
    location_code: where.location_code,
    limit: rows,
    order_by: ['keyword_data.keyword_info.search_volume,desc'],
  };
  if (contains) body.filters = [['keyword_data.keyword', 'like', `%${contains}%`]];

  let written = 0;
  let total = null;
  const fetchedAt = now.toISOString();
  const { spent, requests, stopped } = await sendPaid({
    tasks: [{ endpoint: LABS_ENDPOINT, body, price: estimate }],
    demand, book, authorization, fetch, apiBase, sleep, paceMs: 0, t,
    onAnswer: async (_task, answer) => {
      const res = answer.result?.[0] ?? {};
      total = typeof res.total_count === 'number' ? res.total_count : null;
      const fresh = (res.items ?? []).map((item) => {
        const kd = item.keyword_data ?? {};
        const serp = item.ranked_serp_element?.serp_item ?? {};
        return {
          keyword: safeCell(kd.keyword),
          market: where.market,
          volume: safeCell(kd.keyword_info?.search_volume),
          difficulty: safeCell(kd.keyword_properties?.keyword_difficulty),
          intent: safeCell(kd.search_intent_info?.main_intent),
          position: safeCell(serp.rank_group),
          url: safeCell(serp.url),
          etv: safeCell(serp.etv),
          source: 'dataforseo_labs',
          fetched_at: fetchedAt,
        };
      });
      written = fresh.length;
      // Rows of the other markets stay; this market's rows are replaced.
      const existing = readTable(await readText(path.join(ws, file))).rows.filter((r) => r.market !== where.market);
      await writeAtomic(path.join(ws, file), tableCsv(RANKED_COLUMNS, [...existing, ...fresh]));
    },
  });

  if (requests > 0) {
    await appendLog(ws, {
      stage: 'demand',
      message: t.rankedLog({
        domain: target, market: where.market, rows: written, total: total ?? '?', spent: usd(spent), estimate: usd(estimate),
        month: usd((await book.read()).spent), cap: usd(toMicro(demand.cap_per_month)), stopped: stopped?.code,
      }),
      now,
    });
  }
  if (stopped) throw stopped;
  return { ...result, spent: spent / MICRO, written, total };
}

// ─── serp: DataForSEO organic SERP with People Also Ask ───

const PAA_COLUMNS = ['query', 'question', 'source_url', 'fetched_at'];

// A query → a file name: letters and digits of any script joined by `-`, at
// most 60 characters, then 10 hex of the query's sha1, so `c++`, `c#` and `c`,
// or `how-to x` and `how to x`, never share a file.
const queryHash = (query) => createHash('sha1').update(query).digest('hex').slice(0, 10);
const readableSlug = (query) => query.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
const serpSlug = (query) => `${readableSlug(query) || 'q'}-${queryHash(query)}`;
// The name runs before the hash was added used; still read, never written.
const legacySerpSlug = (query) => readableSlug(query) || `q-${queryHash(query)}`;

const normSerpQuery = (q) => q.trim().replace(/\s+/g, ' ').toLowerCase();

async function readQueries(file, t) {
  const text = file ? await readText(path.resolve(String(file))).catch(() => null) : null;
  if (text === null) throw demandError('DEMAND_NO_FILE', `seo-machine: ${t.noFile(file)}`);
  const queries = new Map();
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const q = normSerpQuery(line);
    if (q && !q.startsWith('#') && !queries.has(q)) queries.set(q, q);
  }
  return [...queries.values()];
}

// The saved SERP of a query is fresh when it holds this exact query, for the same
// market, under 30 days old. The current file name is read first, then the old one.
async function freshSerp(dir, query, market, now) {
  for (const name of [serpSlug(query), legacySerpSlug(query)]) {
    const text = await readText(path.join(dir, `${name}.json`));
    if (text === null) continue;
    try {
      const saved = JSON.parse(text);
      if (saved.query === query && saved.market === market && now.getTime() - Date.parse(saved.fetched_at) < SERP_FRESH_MS) return true;
    } catch {
      // An unreadable file is not fresh.
    }
  }
  return false;
}

// The organic items kept per SERP: position, title, URL, domain, and the
// questions of a People Also Ask box with the page each answer came from.
function slimItem(item) {
  const slim = { type: item.type, rank: item.rank_group, title: item.title, url: item.url, domain: item.domain };
  if (item.type === 'people_also_ask') {
    slim.questions = (item.items ?? []).map((q) => ({ question: cell(q.title), source_url: cell(q.expanded_element?.[0]?.url) }));
  }
  return Object.fromEntries(Object.entries(slim).filter(([, v]) => v !== undefined));
}

export async function runSerp({
  site, home, env = {}, now, yes = false, fetch = globalThis.fetch, apiBase = DEFAULT_API_BASE,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  file, market,
}) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = (await readJson(ws, 'config.json', null)) ?? {};
  const t = stringsFor(config);
  const demand = requireDataforseo(config, t);
  const queries = await readQueries(file, t);
  const where = pickMarket(config, market, t);
  const dir = path.join(ws, 'research', 'serp', 'dfs');

  const skipped = { recent: 0 };
  const todo = [];
  for (const query of queries) {
    if (await freshSerp(dir, query, where.market, now)) skipped.recent += 1;
    else todo.push(query);
  }
  const price = priceOf(demand, 'price_serp', DEFAULT_SERP, t);
  const estimate = todo.length * price;
  const paaRel = path.join('research', 'serp-paa.csv');
  const result = { estimate: estimate / MICRO, tasks: todo.length, queries: queries.length, market: where.market, skipped, spent: 0, paa: 0, file: paaRel, blockers: [] };
  const book = ledger(ws, now, { t });
  if (!yes) return todo.length ? { ...result, blockers: await paidBlockers({ demand, estimate, book, env, t }) } : result;
  if (!todo.length) return result;

  const authorization = await preflight({ demand, estimate, book, env, t });
  const paaPath = path.join(ws, paaRel);
  const fetchedAt = now.toISOString();
  let paa = 0;
  const { spent, requests, stopped } = await sendPaid({
    tasks: todo.map((query) => ({
      query,
      endpoint: SERP_ENDPOINT,
      body: { keyword: query, language_code: where.language_code, location_code: where.location_code, depth: 10, people_also_ask_click_depth: 1 },
      price,
    })),
    demand, book, authorization, fetch, apiBase, sleep, paceMs: 0, t,
    onAnswer: async (task, answer) => {
      const res = answer.result?.[0] ?? {};
      const items = (res.items ?? []).map(slimItem);
      await writeAtomic(path.join(dir, `${serpSlug(task.query)}.json`), `${JSON.stringify({
        query: task.query,
        market: where.market,
        language_code: where.language_code,
        location_code: where.location_code,
        fetched_at: fetchedAt,
        se_results_count: res.se_results_count ?? null,
        item_types: res.item_types ?? [],
        items,
      }, null, 2)}\n`);
      // New questions are appended; one already listed for this query is not.
      const text = await readText(paaPath);
      const known = new Set(readTable(text).rows.map((r) => `${normSerpQuery(unsafeCell(r.query))}\u0000${unsafeCell(r.question).trim().toLowerCase()}`));
      const lines = [];
      for (const item of items) {
        for (const q of item.questions ?? []) {
          const key = `${task.query}\u0000${q.question.trim().toLowerCase()}`;
          if (!q.question || known.has(key)) continue;
          known.add(key);
          lines.push([safeCell(task.query), safeCell(q.question), safeCell(q.source_url), fetchedAt]);
        }
      }
      paa += lines.length;
      if (text === null) await writeAtomic(paaPath, formatCsv([PAA_COLUMNS, ...lines]));
      else if (lines.length) await writeAtomic(paaPath, `${text.endsWith('\n') || !text ? text : `${text}\n`}${formatCsv(lines)}`);
    },
  });

  if (requests > 0) {
    await appendLog(ws, {
      stage: 'demand',
      message: t.serpLog({
        market: where.market, requests, paa, spent: usd(spent), estimate: usd(estimate),
        month: usd((await book.read()).spent), cap: usd(toMicro(demand.cap_per_month)), stopped: stopped?.code,
      }),
      now,
    });
  }
  if (stopped) throw stopped;
  return { ...result, spent: spent / MICRO, paa };
}

// ─── bukvarix: free Russian (Yandex) frequencies ───
//
// One GET per distinct query to the Bukvarix keyword API with its public key
// `free` (BUKVARIX_API_KEY overrides it). The answer lists phrases that contain
// the query's words, sorted by exact frequency; the row whose phrase equals the
// query gives the broad and exact frequency (worldwide, Yandex). `volume` takes
// the exact one: the phrase as typed, which is what one page competes for; the
// broad one adds every longer query with these words and makes a short head look
// many times bigger. Only a row that got a volume is stamped volume_checked: a
// miss stays open for a paid `volumes` run, and the sidecar keeps it. Bukvarix's terms
// block more than one request per 5 s and more than 500 list requests a day, so
// requests go 6 s apart and at most 500 per UTC day per workspace. Answers are
// cached 30 days under .cache/bukvarix/. No money is spent, so spend.json is
// never touched.

const BKX_API_BASE = 'https://api.bukvarix.com';
const BKX_ENDPOINT = '/v1/keywords/';
const BKX_ROWS = 1000;
const BKX_PACE_MS = 6000;
const BKX_DAILY = 500;
const BKX_CACHE_MS = 30 * DAY_MS;
const BKX_SIDECAR = ['query', 'broad_freq', 'exact_freq', 'match', 'source', 'fetched_at'];

const BKX_STRINGS = {
  ru: {
    time: (s) => (s < 60 ? `~${s} с` : `~${Math.ceil(s / 60)} мин`),
    estimate: (r, q, cached, time) =>
      `оценка: ${r} ${ruPlural(r, 'запрос', 'запроса', 'запросов')} к Bukvarix · ${q} ${ruPlural(q, 'ключ', 'ключа', 'ключей')} · из кэша ${cached} · ${time} · бесплатно`,
    today: (left, wait) =>
      `сегодня осталось ${left} из ${BKX_DAILY} запросов к Bukvarix; ${wait} ${ruPlural(wait, 'ключ подождёт', 'ключа подождут', 'ключей подождут')} до завтра (UTC)`,
    done: (filled, noExact) => `объёмы ${filled} · нет точной строки ${noExact}`,
    log: (s) => `bukvarix · запросов ${s.requests} · из кэша ${s.cached} · объёмы ${s.filled} · нет точной строки ${s.noExact}${s.stopped ? ` · остановлено ${s.stopped}` : ''}`,
    noMarket: 'нет данных — не подключено: Bukvarix знает только русскоязычные запросы, а в config.json нет локали страниц с market.hl "ru"',
    daily: (rest) => `держу — Bukvarix разрешает ${BKX_DAILY} запросов в сутки, сегодня использованы ${BKX_DAILY} из ${BKX_DAILY}; осталось ${rest} ${ruPlural(rest, 'ключ', 'ключа', 'ключей')}, запусти снова после 00:00 UTC`,
    limit: (status) => `держу — Bukvarix ответил HTTP ${status} (${status === 429 ? 'слишком часто' : 'лимит исчерпан'}); готовые ответы сохранены, попробуй завтра`,
    auth: 'ошибка — Bukvarix не принял ключ API (HTTP 401); проверь BUKVARIX_API_KEY или убери его, чтобы работать с бесплатным ключом',
    http: (status) => `ошибка — Bukvarix ответил HTTP ${status}; готовые ответы сохранены, попробуй позже`,
    garbled: 'ошибка — Bukvarix прислал ответ, который не читается как JSON; попробуй позже',
    down: (cause) => `ошибка — Bukvarix недоступен (${cause}); проверь подключение к интернету и попробуй снова`,
  },
  en: {
    time: (s) => (s < 60 ? `~${s} s` : `~${Math.ceil(s / 60)} min`),
    estimate: (r, q, cached, time) =>
      `estimate: ${r} Bukvarix ${enPlural(r, 'request', 'requests')} · ${q} ${enPlural(q, 'query', 'queries')} · ${cached} from cache · ${time} · free`,
    today: (left, wait) => `today: ${left} of ${BKX_DAILY} Bukvarix requests left; ${wait} ${enPlural(wait, 'query waits', 'queries wait')} for tomorrow (UTC)`,
    done: (filled, noExact) => `volumes ${filled} · no exact row ${noExact}`,
    log: (s) => `bukvarix · requests ${s.requests} · cached ${s.cached} · volumes ${s.filled} · no exact row ${s.noExact}${s.stopped ? ` · stopped ${s.stopped}` : ''}`,
    noMarket: 'no data — not connected: Bukvarix covers Russian-language queries only, and config.json has no page locale with market.hl "ru"',
    daily: (rest) => `holding — Bukvarix allows ${BKX_DAILY} requests a day and today's ${BKX_DAILY} of ${BKX_DAILY} are used; ${rest} ${enPlural(rest, 'query', 'queries')} left, run again after 00:00 UTC`,
    limit: (status) => `holding — Bukvarix answered HTTP ${status} (${status === 429 ? 'too many requests' : 'limit reached'}); the answers so far are saved, try again tomorrow`,
    auth: 'error — Bukvarix refused the API key (HTTP 401); check BUKVARIX_API_KEY, or unset it to use the free key',
    http: (status) => `error — Bukvarix answered HTTP ${status}; the answers so far are saved, try again later`,
    garbled: 'error — Bukvarix sent an answer that is not JSON; try again later',
    down: (cause) => `error — Bukvarix is unreachable (${cause}); check the internet connection and try again`,
  },
};

const normQuery = (q) => String(q).toLowerCase().replace(/ё/g, 'е').trim().replace(/\s+/g, ' ');

// Locales whose page market is Russian-language.
function russianLocales(config) {
  const locales = new Set();
  for (const p of config.page_locales ?? []) {
    const hl = String(p.market?.hl ?? p.locale ?? '').toLowerCase();
    if (hl === 'ru' || hl.startsWith('ru-')) locales.add(p.locale);
  }
  return locales;
}

async function readBkxCache(file, now) {
  const text = await readText(file);
  if (text === null) return null;
  try {
    const cached = JSON.parse(text);
    if (now.getTime() - Date.parse(cached.fetched_at) < BKX_CACHE_MS && typeof cached.match === 'string') return cached;
  } catch {
    // An unreadable cache file is a miss.
  }
  return null;
}

// The Bukvarix answer for one query → { broad, exact, match }. A phrase row with
// only a broad count is `no_exact_freq`: no volume, the broad count kept for the sidecar.
function exactRow(query, data) {
  const want = normQuery(query);
  const row = data.find((r) => Array.isArray(r) && normQuery(r[0]) === want);
  const number = (v) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  if (row && number(row[4]) !== null) return { broad: number(row[3]), exact: number(row[4]), match: 'exact' };
  if (row && number(row[3]) !== null) return { broad: number(row[3]), exact: null, match: 'no_exact_freq' };
  return { broad: null, exact: null, match: data.length >= BKX_ROWS ? 'not_in_top_1000' : 'no_exact_row' };
}

export async function runBukvarix({
  site, home, env = {}, now, yes = false, fetch = globalThis.fetch, apiBase = BKX_API_BASE,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = (await readJson(ws, 'config.json', null)) ?? {};
  const t = BKX_STRINGS[config.ui_locale] ?? BKX_STRINGS.en;
  const locales = russianLocales(config);
  if (!locales.size) throw demandError('DEMAND_NO_MARKET', `seo-machine: ${t.noMarket}`);

  const keywordsPath = path.join(ws, 'research', 'keywords.csv');
  const table = readQueryTable(await readText(keywordsPath));
  const today = now.toISOString().slice(0, 10);

  // Distinct queries (normalized) → the rows they answer, in first-seen order.
  const skipped = { market: 0 };
  const queries = new Map();
  for (const row of table.rows) {
    if (!row.cluster || row.volume || row.brand === 'yes') continue;
    if (checkedRecently(row.volume_checked, today)) continue;
    if (row.market === 'all') {
      if (row.query) skipped.market += 1;
      continue;
    }
    if (!locales.has(row.market) || !row.query.trim()) continue;
    const key = normQuery(row.query);
    if (!queries.has(key)) queries.set(key, { query: row.query.trim().toLowerCase().replace(/\s+/g, ' '), rows: [] });
    queries.get(key).rows.push(row);
  }

  const cacheDir = path.join(ws, '.cache', 'bukvarix');
  const cacheFile = (key) => path.join(cacheDir, `${createHash('sha1').update(key).digest('hex')}.json`);
  const answers = new Map();
  for (const key of queries.keys()) {
    const cached = await readBkxCache(cacheFile(key), now);
    if (cached) answers.set(key, cached);
  }
  const pending = [...queries.keys()].filter((key) => !answers.has(key));
  const dayPath = path.join(cacheDir, 'day.json');
  const readDay = async () => {
    let day;
    try {
      day = JSON.parse((await readText(dayPath)) ?? '{}');
    } catch {
      // The counter is written atomically; an unreadable one starts the day again
      // rather than locking the workspace out for good.
      return 0;
    }
    return day?.day === today && Number.isInteger(day.requests) ? day.requests : 0;
  };
  const result = {
    requests: pending.length,
    queries: queries.size,
    cached: answers.size,
    seconds: pending.length * (BKX_PACE_MS / 1000),
    todayLeft: Math.max(0, BKX_DAILY - (await readDay())),
    skipped,
    filled: 0,
    noExact: 0,
  };
  if (!yes || !queries.size) return result;

  const key = env.BUKVARIX_API_KEY || 'free';
  const base = apiBase.replace(/\/+$/, '');
  let requests = 0;
  let stopped = null;
  try {
    for (const [i, q] of pending.entries()) {
      const used = await readDay();
      if (used >= BKX_DAILY) throw demandError('DEMAND_DAILY_LIMIT', `seo-machine: ${t.daily(pending.length - i)}`);
      if (requests > 0) await sleep(BKX_PACE_MS);
      await mkdir(cacheDir, { recursive: true });
      await writeAtomic(dayPath, `${JSON.stringify({ day: today, requests: used + 1 })}\n`);
      requests += 1;
      const url = `${base}${BKX_ENDPOINT}?${new URLSearchParams({ q: queries.get(q).query, api_key: key, format: 'json', num: String(BKX_ROWS) })}`;
      let res;
      try {
        res = await fetch(url, { headers: { Accept: 'application/json' } });
      } catch (err) {
        throw demandError('DEMAND_API', `seo-machine: ${t.down(err.cause?.code ?? err.message)}`);
      }
      if (res.status === 402 || res.status === 429) throw demandError('DEMAND_BUKVARIX_LIMIT', `seo-machine: ${t.limit(res.status)}`);
      if (res.status === 401) throw demandError('DEMAND_AUTH', `seo-machine: ${t.auth}`);
      if (!res.ok) throw demandError('DEMAND_API', `seo-machine: ${t.http(res.status)}`);
      let body;
      try {
        body = JSON.parse((await res.text()).replace(/^﻿/, ''));
      } catch {
        body = null;
      }
      if (!Array.isArray(body?.data)) throw demandError('DEMAND_API', `seo-machine: ${t.garbled}`);
      const answer = { query: queries.get(q).query, fetched_at: now.toISOString(), ...exactRow(q, body.data) };
      await writeAtomic(cacheFile(q), `${JSON.stringify(answer)}\n`);
      answers.set(q, answer);
    }
  } catch (err) {
    stopped = err;
  }

  // Apply every answer we hold (cached or fresh) to its rows and the sidecar.
  let filled = 0;
  let noExact = 0;
  const sidecarPath = path.join(ws, 'research', 'volumes-bukvarix.csv');
  const sidecar = readQueryTable(await readText(sidecarPath));
  const sideRows = new Map(sidecar.rows.map((r) => [normQuery(r.query), r]));
  for (const [q, { rows }] of queries) {
    const answer = answers.get(q);
    if (!answer) continue;
    const hasVolume = answer.match === 'exact' && Number.isFinite(answer.exact);
    if (!hasVolume) noExact += 1;
    for (const row of rows) {
      if (!hasVolume) continue;
      row.volume = String(answer.exact);
      row.volume_checked = today;
      filled += 1;
    }
    sideRows.set(q, {
      query: answer.query,
      broad_freq: answer.broad ?? '',
      exact_freq: answer.exact ?? '',
      match: answer.match,
      source: 'bukvarix',
      fetched_at: String(answer.fetched_at).slice(0, 10),
    });
  }
  // Only a run that asked or filled something rewrites the files and logs: a re-run
  // answered wholly from the cache with nothing to fill changes nothing.
  const changed = requests > 0 || filled > 0;
  if (answers.size && changed) {
    const header = [...table.header];
    for (const column of ['volume', 'volume_checked']) if (!header.includes(column)) header.push(column);
    await writeAtomic(keywordsPath, queryCsv(header, table.rows));
    await writeAtomic(sidecarPath, queryCsv(BKX_SIDECAR, [...sideRows.values()]));
  }
  if (changed) {
    await appendLog(ws, { stage: 'demand', message: t.log({ requests, cached: result.cached, filled, noExact, stopped: stopped?.code }), now });
  }
  if (stopped) throw stopped;
  return { ...result, filled, noExact };
}

// ─── CLI ───

function parseArgs(argv) {
  const values = { '--site': 'site', '--domain': 'domain', '--limit': 'limit', '--contains': 'contains', '--file': 'file', '--market': 'market' };
  const { args, unknown } = parseFlags(argv, { values, booleans: { '--yes': 'yes' } });
  return { yes: false, ...args, unknown };
}

const uiStrings = async (ws, table) => table[(await readJson(ws, 'config.json', {})).ui_locale] ?? table.en;
const money = (amount) => usd(toMicro(amount));
// The estimate run's blockers, one line each, without the `seo-machine: ` prefix.
const blockerLines = (result) => (result.blockers ?? []).map((b) => b.message.replace(/^seo-machine: /, ''));

async function volumesCli({ site, yes, home, env }) {
  const result = await runDemand({ site, home, env, now: new Date(), yes });
  const t = await uiStrings(await resolveWorkspace({ site, env, home }), STRINGS);
  const lines = result.tasks ? [t.estimate(result.tasks, result.keywords, money(result.estimate))] : [t.nothing];
  for (const [reason, n] of Object.entries(result.skipped)) lines.push(`skipped_${reason} ${n}`);
  lines.push(...blockerLines(result));
  if (yes && result.tasks) lines.push(`${t.spent} $${money(result.spent)}`);
  return lines;
}

async function bukvarixCli({ site, yes, home, env }) {
  const result = await runBukvarix({ site, home, env, now: new Date(), yes });
  const ws = await resolveWorkspace({ site, env, home });
  const t = await uiStrings(ws, BKX_STRINGS);
  if (!result.queries) return [(await uiStrings(ws, STRINGS)).nothing];
  const lines = [t.estimate(result.requests, result.queries, result.cached, t.time(result.seconds))];
  if (result.requests > result.todayLeft) lines.push(t.today(result.todayLeft, result.requests - result.todayLeft));
  for (const [reason, n] of Object.entries(result.skipped)) lines.push(`skipped_${reason} ${n}`);
  if (yes) lines.push(t.done(result.filled, result.noExact));
  return lines;
}

async function competitorsCli({ site, yes, home, env, domain, limit, contains, market }) {
  const result = await runCompetitors({ site, home, env, now: new Date(), yes, domain, limit, contains, market });
  const t = await uiStrings(await resolveWorkspace({ site, env, home }), STRINGS);
  const lines = [t.rankedEstimate(result.rows, money(result.estimate)), `market ${result.market}`, ...blockerLines(result)];
  if (yes) lines.push(`${t.spent} $${money(result.spent)}`, t.rankedDone(result.written, result.file));
  return lines;
}

async function serpCli({ site, yes, home, env, file, market }) {
  const result = await runSerp({ site, home, env, now: new Date(), yes, file, market });
  const t = await uiStrings(await resolveWorkspace({ site, env, home }), STRINGS);
  const lines = result.tasks ? [t.serpEstimate(result.tasks, money(result.estimate))] : [t.nothing];
  lines.push(`market ${result.market}`);
  for (const [reason, n] of Object.entries(result.skipped)) lines.push(`skipped_${reason} ${n}`);
  lines.push(...blockerLines(result));
  if (yes && result.tasks) lines.push(`${t.spent} $${money(result.spent)}`, t.serpDone(result.paa, result.file));
  return lines;
}

const COMMANDS = {
  volumes: { run: volumesCli, needs: [] },
  bukvarix: { run: bukvarixCli, needs: [] },
  competitors: { run: competitorsCli, needs: ['domain'] },
  serp: { run: serpCli, needs: ['file'] },
};

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { unknown, ...args } = parseArgs(rest);
  const spec = COMMANDS[command];
  if (unknown !== undefined || !spec || !args.site || spec.needs.some((name) => !args[name])) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const lines = await spec.run({ ...args, home: os.homedir(), env: process.env });
    process.stdout.write(`${lines.join('\n')}\n`);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
