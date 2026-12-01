// App Store installs per page for track: reads the ONGOING Analytics Reports request of
// the app in App Store Connect and the «App Downloads Detailed» report's weekly and daily
// instances that may hold a day of the window, sums first-time downloads per campaign by
// each row's own Date (a day two instances give counts once) and maps each campaign to its
// page through the pages.json `campaign` field (else the token of the page id). Instances
// are cached in data/asc/<instance id>.tsv. Track never creates the request: setupAppStore
// does, once, when the owner asks (track --setup-app-store). The API key comes from the
// environment variables config.json `conversions.asc_env` names; its text never leaves this
// module and the ASC client. No App Store failure stops the track report: it becomes a
// state, a need line in plain words and a code for the log.

import { appendFile, readFile } from 'node:fs/promises';
import { createPrivateKey } from 'node:crypto';
import path from 'node:path';

import { createAscClient, firstTimeDownloads, missingColumns, parseTsv } from './asc.mjs';
import { pageCampaign } from './campaign.mjs';
import { readJson, writeJson, writeText } from './workspace.mjs';

export const REPORT_NAME = 'App Downloads Detailed';
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CACHE_DIR = path.join('data', 'asc');
const PT_PATH = 'App Store Connect → приложение → Analytics → Acquisition → Campaigns → «Generate campaign link», число после pt=';
const PT_PATH_EN = 'App Store Connect → the app → Analytics → Acquisition → Campaigns → “Generate campaign link”, the number after pt=';

export const INSTALL_STRINGS = {
  ru: {
    noKey: 'установки из App Store не подключены: открой сессию с агентом и скажи «подключи App Store Connect»',
    keyUnreadable: (name) => `файл ключа App Store Connect из ${name} не читается: открой сессию с агентом и скажи «подключи App Store Connect»`,
    noRequest: 'App Store Connect ещё не собирает отчёт об установках, его нужно запустить один раз: открой сессию с агентом и скажи «запусти отчёт App Store»',
    noRequestAdmin: 'отчёт об установках в App Store Connect не запущен: запустить его может только ключ API с ролью Admin. Выдай ключу роль Admin (App Store Connect → Users and Access → Integrations) и скажи агенту «запусти отчёт App Store»',
    stopped: 'App Store Connect остановил отчёт об установках, потому что его долго никто не читал: открой сессию с агентом и скажи «запусти отчёт App Store»',
    unauthorized: 'App Store Connect не принял ключ API: проверь, что ключ не отозван, и скажи агенту «подключи App Store Connect»',
    forbidden: 'у ключа API App Store Connect нет доступа к отчётам: выдай ему роль Admin, Finance или Sales and Reports (App Store Connect → Users and Access → Integrations)',
    noProviderToken: `пришли номер провайдера для ссылок на App Store (${PT_PATH}): без него App Store не связывает установки со страницами`,
    transient: 'App Store Connect сейчас не отвечает: установки появятся в следующем отчёте',
    failed: 'установки из App Store Connect не прочитались: открой сессию с агентом и скажи «подключи App Store Connect»',
  },
  en: {
    noKey: 'App Store installs are not connected: open a session with the agent and say "connect App Store Connect"',
    keyUnreadable: (name) => `the App Store Connect key file in ${name} cannot be read: open a session with the agent and say "connect App Store Connect"`,
    noRequest: 'App Store Connect is not collecting the installs report yet; it has to be started once: open a session with the agent and say "start the App Store report"',
    noRequestAdmin: 'the installs report in App Store Connect is not started: only an API key with the Admin role can start it. Give the key the Admin role (App Store Connect → Users and Access → Integrations) and tell the agent "start the App Store report"',
    stopped: 'App Store Connect stopped the installs report because nobody read it for a long time: open a session with the agent and say "start the App Store report"',
    unauthorized: 'App Store Connect refused the API key: check that the key is not revoked and tell the agent "connect App Store Connect"',
    forbidden: 'the App Store Connect API key has no access to reports: give it the Admin, Finance or Sales and Reports role (App Store Connect → Users and Access → Integrations)',
    noProviderToken: `send the provider token for App Store links (${PT_PATH_EN}): without it the App Store does not tie installs to pages`,
    transient: 'App Store Connect is not answering right now: installs appear in the next report',
    failed: 'installs from App Store Connect could not be read: open a session with the agent and say "connect App Store Connect"',
  },
};

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day) => Date.parse(`${day}T00:00:00Z`);
const shift = (day, n) => isoDay(dayMs(day) + n * DAY_MS);
const dateOf = (i) => (DATE.test(i?.attributes?.processingDate ?? '') ? i.attributes.processingDate : null);
const isDaily = (i) => String(i?.attributes?.granularity ?? '').toUpperCase() === 'DAILY';

// A rate limit, a 5xx, a dropped connection or a bad segment passes by itself: the owner
// reads that the installs come next time. Any other code needs the agent.
const TRANSIENT = /^ASC_(RATE_LIMITED|HTTP_5\d\d|NETWORK|SEGMENT_HTTP_\d+|BAD_SEGMENT|BAD_RESPONSE)$/;
export const isTransient = (code) => TRANSIENT.test(String(code));
// A key App Store Connect refuses is the whole column's answer, never one instance's.
const KEY_CODES = new Set(['ASC_UNAUTHORIZED', 'ASC_FORBIDDEN']);

// The instances worth downloading for the window. Apple's processingDate is not trusted to
// name the days an instance holds (a week may be dated by its first day or its last, a day
// by itself or the day after), so this lists every weekly instance dated up to 6 days either
// side of the window and every daily one dated from the window's first day to the day after
// its last; the rows' own Date decides what counts. Weeks first, then days, each oldest
// first. Returns { instances }.
export function pickInstances(weekly, daily, { startDate, endDate }) {
  const byDate = (a, b) => (dateOf(a) < dateOf(b) ? -1 : dateOf(a) > dateOf(b) ? 1 : 0);
  const between = (list, from, to) => list.filter((i) => dateOf(i) && dateOf(i) >= from && dateOf(i) <= to).sort(byDate);
  return {
    instances: [...between(weekly, shift(startDate, -6), shift(endDate, 6)), ...between(daily, startDate, shift(endDate, 1))],
  };
}

// The API key from the environment variables conversions.asc_env names: { key } when all
// three are set and the file holds an EC private key (ES256 signs with nothing else), else
// { missing } or { unreadable }.
async function loadKey(store, env) {
  const keyId = env[store.env.keyId];
  const issuerId = env[store.env.issuerId];
  const keyPath = env[store.env.keyPath];
  if (!keyId || !issuerId || !keyPath) return { missing: true };
  try {
    const privateKey = createPrivateKey(await readFile(keyPath, 'utf8'));
    if (privateKey.asymmetricKeyType !== 'ec') return { unreadable: store.env.keyPath };
    return { key: { keyId, issuerId, privateKey } };
  } catch {
    return { unreadable: store.env.keyPath };
  }
}

// The app's ONGOING request, or null. After a restart Apple may list the stopped request
// beside the new one, so a running request comes first.
async function findRequest(client, appId) {
  const all = await client.getAll(`/v1/apps/${encodeURIComponent(appId)}/analyticsReportRequests?filter[accessType]=ONGOING`);
  const ongoing = all.filter((r) => r?.attributes?.accessType === 'ONGOING' || r?.attributes?.accessType === undefined);
  return ongoing.find((r) => r.attributes?.stoppedDueToInactivity !== true) ?? ongoing[0] ?? null;
}

const safeId = (id) => {
  const name = String(id).replace(/[^A-Za-z0-9._-]/g, '_');
  return /^\.+$/.test(name) || !name ? `_${name}` : name;
};

// One TSV for all segments of an instance: the header is every column in the order first seen.
function joinSegments(tables) {
  const header = [];
  for (const table of tables) for (const h of table.header) if (!header.includes(h)) header.push(h);
  const rows = tables.flatMap((table) => table.rows.map((row) => header.map((h) => row[h] ?? '').join('\t')));
  return [header.join('\t'), ...rows].join('\n') + '\n';
}

// A workspace kept in git does not commit the downloaded reports.
async function ignoreCache(ws) {
  const file = path.join(ws, '.gitignore');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return;
  }
  if (/^\/?data\/asc\/?$/m.test(text)) return;
  await appendFile(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}data/asc/\n`);
}

function installsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// The instance's table: from the cache when the cached file has the report's columns, else
// its segments downloaded and joined; only a table with the columns is cached, and a cache
// that cannot be written costs a download next run, nothing more. An instance with no
// segment yet is null and not cached: Apple may still be writing it.
async function instanceTable({ ws, client, instance }) {
  const name = `${safeId(instance.id)}.tsv`;
  const cached = await readFile(path.join(ws, CACHE_DIR, name), 'utf8').catch(() => null);
  if (cached !== null) {
    const table = parseTsv(cached);
    if (!missingColumns(table).length) return table;
  }
  const segments = await client.getAll(`/v1/analyticsReportInstances/${encodeURIComponent(instance.id)}/segments`);
  const tables = [];
  for (const segment of segments) {
    const url = segment?.attributes?.url;
    if (typeof url === 'string') tables.push(parseTsv(await client.download(url)));
  }
  if (!tables.length) return null;
  const text = joinSegments(tables);
  const table = parseTsv(text);
  const missing = missingColumns(table);
  if (missing.length) throw installsError('ASC_REPORT_COLUMNS', `App Store Connect report instance has no ${missing.join(', ')} column`);
  await writeText(path.join(ws, CACHE_DIR), name, text).catch(() => {});
  await ignoreCache(ws).catch(() => {});
  return table;
}

// The report's instances of one granularity, every page of 200. Apple refuses `sort` here:
// on Example Books's live account (2026-11-30) `sort=-processingDate` answered 400
// PARAMETER_ERROR.ILLEGAL, «The parameter 'sort' can not be used with this request». The
// order is unknown, so the list is read to its last page and pickInstances picks from it.
function listInstances(client, reportId, granularity) {
  return client.getAll(`/v1/analyticsReports/${encodeURIComponent(reportId)}/instances?filter[granularity]=${granularity}&limit=200`);
}

// Days from start to end that are not in the set, as [first, last] runs.
function gapRuns(dates, start, end) {
  const runs = [];
  for (let d = start; d <= end; d = shift(d, 1)) {
    if (dates.has(d)) continue;
    const last = runs[runs.length - 1];
    if (last && shift(last[1], 1) === d) last[1] = d;
    else runs.push([d, d]);
  }
  return runs;
}

// A page with a campaign: a machine row (it has a page id) or a row that recorded one.
// `recorded` holds the pages whose row recorded it when the PR opened under conversions.
function campaignPages(inventory, prefix) {
  const campaigns = new Map();
  const recorded = new Set();
  for (const row of inventory) {
    const campaign = row?.url ? pageCampaign(row, prefix) : null;
    if (!campaign) continue;
    campaigns.set(row.url, campaign);
    if (typeof row.campaign === 'string' && row.campaign) recorded.add(row.url);
  }
  return { campaigns, recorded };
}

// installs: null without conversions; else { state: 'none' | 'pending' | 'error' | 'ok',
// byUrl (Map url → first-time downloads, null until the data has started), campaigns
// (Map url → campaign), recorded (Set of urls whose row recorded its campaign), unlinked
// (no provider token: the links tie no install to a page), pageTotal, appTotal, covered
// ({ start, end } of the days the rows gave), gaps ([first, last] runs of days inside it
// with no row), partial (an instance failed and was skipped) }. needs: the lines for «Что
// нужно от тебя», in plain words. code: what the log line keeps (an error, a stop, or the
// first skipped instance's failure). Nothing in here throws: an unexpected failure is
// state 'error' with ASC_UNEXPECTED.
export async function readAppStoreInstalls({ ws, store, env = {}, fetch, ascBase, window, inventory, uiLocale, now = new Date(), sleep }) {
  if (!store) return { installs: null, needs: [], code: null };
  const t = INSTALL_STRINGS[uiLocale] ?? INSTALL_STRINGS.en;
  const { campaigns, recorded } = campaignPages(inventory, store.prefix);
  const blank = () => new Map([...campaigns.keys()].map((url) => [url, null]));
  const base = { campaigns, recorded, unlinked: !store.providerToken, pageTotal: null, appTotal: null, covered: null, gaps: [], partial: false };
  const needs = [];
  const done = (state, code, extra = {}) => {
    if (!store.providerToken) needs.push(t.noProviderToken);
    return { installs: { ...base, state, byUrl: blank(), ...extra }, needs, code };
  };
  const failed = (code) => {
    if (code === 'ASC_UNAUTHORIZED') needs.push(t.unauthorized);
    else if (code === 'ASC_FORBIDDEN') needs.push(t.forbidden);
    else needs.push(isTransient(code) ? t.transient : t.failed);
    return done('error', code);
  };

  try {
    const loaded = await loadKey(store, env);
    if (loaded.missing) {
      needs.push(t.noKey);
      return done('none', 'ASC_NO_KEY');
    }
    if (loaded.unreadable) {
      needs.push(t.keyUnreadable(loaded.unreadable));
      return done('none', 'ASC_KEY_UNREADABLE');
    }
    const client = createAscClient({ ...loaded.key, fetch, ...(ascBase ? { apiBase: ascBase } : {}), clock: () => now, ...(sleep ? { sleep } : {}) });

    const request = await findRequest(client, store.appId);
    if (!request) {
      const setup = await readJson(path.join(ws, CACHE_DIR), 'setup.json', null).catch(() => null);
      needs.push(setup?.outcome === 'forbidden' ? t.noRequestAdmin : t.noRequest);
      return done('none', 'ASC_NO_REQUEST');
    }
    // A stopped request keeps the instances it made: read them, and ask for a restart.
    const stopped = request.attributes?.stoppedDueToInactivity === true;
    if (stopped) needs.push(t.stopped);
    const pending = () => done('pending', stopped ? 'ASC_STOPPED' : 'ASC_PENDING');
    const reports = await client.getAll(`/v1/analyticsReportRequests/${encodeURIComponent(request.id)}/reports?filter[category]=COMMERCE`);
    const report = reports.find((r) => String(r?.attributes?.name ?? '').toLowerCase() === REPORT_NAME.toLowerCase());
    if (!report) return pending();
    const { instances } = pickInstances(await listInstances(client, report.id, 'WEEKLY'), await listInstances(client, report.id, 'DAILY'), window);
    if (!instances.length) return pending();

    const span = { start: window.startDate, end: window.endDate };
    const inWindow = (d) => d >= span.start && d <= span.end;
    const taken = new Set();
    const byCampaign = new Map();
    let appTotal = 0;
    let read = 0;
    let skipped = null;
    for (const instance of instances) {
      // A day another instance already gave is not downloaded again: a daily instance holds
      // its own date or the day before it.
      if (isDaily(instance) && [dateOf(instance), shift(dateOf(instance), -1)].filter(inWindow).every((d) => taken.has(d))) continue;
      let table;
      try {
        table = await instanceTable({ ws, client, instance });
      } catch (err) {
        if (!String(err?.code).startsWith('ASC_') || KEY_CODES.has(err.code)) throw err;
        skipped ??= err.code;
        continue;
      }
      if (!table) continue;
      read++;
      const sums = firstTimeDownloads(table, { appId: store.appId, window: span, skip: taken });
      for (const d of sums.dates) taken.add(d);
      appTotal += sums.total;
      for (const [campaign, n] of sums.byCampaign) byCampaign.set(campaign, (byCampaign.get(campaign) ?? 0) + n);
    }
    if (!read) return skipped ? failed(skipped) : pending();
    const byUrl = new Map([...campaigns].map(([url, campaign]) => [url, byCampaign.get(campaign.toLowerCase()) ?? 0]));
    const pageTotal = [...new Set([...campaigns.values()].map((c) => c.toLowerCase()))].reduce((sum, c) => sum + (byCampaign.get(c) ?? 0), 0);
    const days = [...taken].sort();
    const covered = days.length ? { start: days[0], end: days[days.length - 1] } : null;
    const gaps = covered ? gapRuns(taken, covered.start, covered.end) : [];
    if (!store.providerToken) needs.push(t.noProviderToken);
    return {
      installs: { ...base, state: 'ok', byUrl, pageTotal, appTotal, covered, gaps, partial: skipped !== null },
      needs,
      code: skipped ?? (stopped ? 'ASC_STOPPED' : null),
    };
  } catch (err) {
    return failed(String(err?.code).startsWith('ASC_') ? err.code : 'ASC_UNEXPECTED');
  }
}

const REQUEST_BODY = (appId) => ({
  data: { type: 'analyticsReportRequests', attributes: { accessType: 'ONGOING' }, relationships: { app: { data: { type: 'apps', id: appId } } } },
});

// Starts the app's ONGOING request, once; a stopped one is started again. The outcome
// ('created' | 'exists' | 'forbidden' | 'no_access' | 'unauthorized' | 'no_key' | 'conflict' | 'error')
// lands in data/asc/setup.json, so the next track run can say an Admin key is needed.
export async function setupAppStore({ ws, store, env = {}, fetch, ascBase, now = new Date() }) {
  const record = async (outcome, code = null) => {
    await writeJson(path.join(ws, CACHE_DIR), 'setup.json', { at: now.toISOString(), outcome, ...(code ? { code } : {}) });
    return { outcome, code };
  };
  const loaded = await loadKey(store, env);
  if (!loaded.key) return record('no_key', loaded.missing ? 'ASC_NO_KEY' : 'ASC_KEY_UNREADABLE');
  const client = createAscClient({ ...loaded.key, fetch, ...(ascBase ? { apiBase: ascBase } : {}), clock: () => now });
  let existing = null;
  let posted = false;
  try {
    existing = await findRequest(client, store.appId);
    if (existing && existing.attributes?.stoppedDueToInactivity !== true) return record('exists');
    posted = true;
    await client.post('/v1/analyticsReportRequests', REQUEST_BODY(store.appId));
    return record('created');
  } catch (err) {
    if (!String(err?.code).startsWith('ASC_')) throw err;
    // Only the POST needs Admin; a 403 on the list is a key with no access to reports at all.
    if (err.code === 'ASC_FORBIDDEN') return record(posted ? 'forbidden' : 'no_access', err.code);
    if (err.code === 'ASC_UNAUTHORIZED') return record('unauthorized', err.code);
    if (err.code === 'ASC_CONFLICT') return record(existing ? 'conflict' : 'exists', err.code);
    return record('error', err.code);
  }
}

export const SETUP_LINES = {
  ru: {
    created: 'отчёт об установках запущен; первые данные появятся через 1–2 дня',
    exists: 'отчёт об установках уже запущен',
    forbidden: INSTALL_STRINGS.ru.noRequestAdmin,
    no_access: INSTALL_STRINGS.ru.forbidden,
    unauthorized: INSTALL_STRINGS.ru.unauthorized,
    no_key: INSTALL_STRINGS.ru.noKey,
    conflict: 'App Store Connect отказал в новом отчёте об установках, пока за приложением числится остановленный: это разбирает агент в отдельной сессии',
    error: (code) => (isTransient(code)
      ? 'App Store Connect сейчас не отвечает: скажи «запусти отчёт App Store» ещё раз чуть позже'
      : 'App Store Connect не запустил отчёт об установках: агент разберёт ошибку по записи в log.md'),
  },
  en: {
    created: 'the installs report is started; the first data arrives in 1–2 days',
    exists: 'the installs report is already running',
    forbidden: INSTALL_STRINGS.en.noRequestAdmin,
    no_access: INSTALL_STRINGS.en.forbidden,
    unauthorized: INSTALL_STRINGS.en.unauthorized,
    no_key: INSTALL_STRINGS.en.noKey,
    conflict: 'App Store Connect refused a new installs report while the stopped one is still on the app: the agent sorts it out in a separate session',
    error: (code) => (isTransient(code)
      ? 'App Store Connect is not answering right now: say "start the App Store report" again a little later'
      : 'App Store Connect did not start the installs report: the agent looks into the error from the log.md entry'),
  },
};
