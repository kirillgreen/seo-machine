// Track run: reads a site's workspace, finds a Search Console credential
// (ADC, then the stored OAuth refresh token), picks the property, pulls page and
// page+query Search Analytics over a trailing window, writes the dated Markdown
// report to reports/ and appends one line to log.md. When nothing is connected
// the report is still written and says how to connect. Conversion CSV exports
// dropped into imports/ fill the conversions section. With config.json
// `conversions` (an iOS app), App Store installs per page come from App Store
// Connect (lib/installs.mjs); --setup-app-store starts its report once. When Search
// Console answered, the raw rows are also saved as data/track-<window end>.json for
// improve. The access token never leaves the GSC client, the App Store key never
// leaves the ASC client.

import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createGscClient, pickProperty, tokenFromAdc, tokenFromRefresh, resolveToken, gscFix, gscLater } from './lib/gsc.mjs';
import { resolveWorkspace, readJson, writeJson, appendLog, credentialsPath, siteHost, writeDatedReport } from './lib/workspace.mjs';
import { buildTrackReport } from './lib/report.mjs';
import { addCounts, parseCsv, readConversions } from './lib/csv.mjs';
import { parseFlags } from './lib/args.mjs';
import { appStoreConfig } from './lib/campaign.mjs';
import { readAppStoreInstalls, setupAppStore, SETUP_LINES } from './lib/installs.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_DAYS = 28;
const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
const USAGE = 'usage: node scripts/track.mjs --site <site> [--days <n>] | --site <site> --setup-app-store';

const STRINGS = {
  ru: {
    report: 'отчёт',
    notConnected: 'нет данных — не подключено',
    impressions: 'показы',
    clicks: 'клики',
    connect: () => 'открой сессию с агентом и скажи «подключи Search Console»',
    noProperty: (site) => `в Search Console нет ресурса для ${site}`,
    error: (code) => `ошибка — ${code}`,
    importError: (code, file) => `ошибка — ${code} (imports/${file})`,
    signups: 'регистрации',
    installs: 'установки',
    noData: 'нет данных',
  },
  en: {
    report: 'report',
    notConnected: 'no data — not connected',
    impressions: 'impressions',
    clicks: 'clicks',
    connect: () => 'open a session with the agent and say "connect Search Console"',
    noProperty: (site) => `no Search Console property for ${site}`,
    error: (code) => `error — ${code}`,
    importError: (code, file) => `error — ${code} (imports/${file})`,
    signups: 'signups',
    installs: 'installs',
    noData: 'no data',
  },
};

function trackError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const isoDate = (date) => date.toISOString().slice(0, 10);

// Trailing window of `days` full days ending yesterday (UTC).
function trackWindow(now, days) {
  const end = new Date(now.getTime() - DAY_MS);
  const start = new Date(end.getTime() - (days - 1) * DAY_MS);
  return { startDate: isoDate(start), endDate: isoDate(end) };
}

// The log.md summary after the report path: totals, "not connected" or the needs.
function logOutcome({ status, tier, totals, needs, t }) {
  if (status === 'ok') return `GSC ${tier} · ${t.impressions} ${totals.impressions} · ${t.clicks} ${totals.clicks}`;
  if (status === 'not_connected') return `GSC ${t.notConnected}`;
  return `GSC ${tier} · ${needs.join('; ')}`;
}

// `· регистрации N` for the log line: summed signups, or "no data" when every value is null.
function signupsSuffix(conversions, t) {
  const values = conversions.map((c) => c.signups).filter((v) => v !== null);
  const total = conversions.length && !values.length ? t.noData : values.reduce((a, b) => a + b, 0);
  return ` · ${t.signups} ${total}`;
}

async function csvFileNames(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.csv'))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function readImportFile(file) {
  if ((await stat(file)).size > IMPORT_MAX_BYTES) {
    throw trackError('IMPORT_TOO_LARGE', 'seo-machine: import file exceeds 20 MiB');
  }
  return parseCsv(await readFile(file, 'utf8'));
}

function mergeByRef(rowSets) {
  const merged = new Map();
  for (const row of rowSets.flat()) {
    const prev = merged.get(row.ref);
    merged.set(
      row.ref,
      prev
        ? { ref: row.ref, signups: addCounts(prev.signups, row.signups), ctaClicks: addCounts(prev.ctaClicks, row.ctaClicks) }
        : { ...row },
    );
  }
  return [...merged.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

// Reads top-level imports/*.csv with a ref column. A file that fails to parse or is
// too large is left out with a need line; files without a ref column are ignored.
async function readImports({ ws, window, t }) {
  const dir = path.join(ws, 'imports');
  const results = [];
  const files = [];
  const needs = [];
  for (const name of await csvFileNames(dir)) {
    let result;
    try {
      result = readConversions(await readImportFile(path.join(dir, name)), { window });
    } catch (err) {
      if (err.code !== 'IMPORT_TOO_LARGE' && !String(err.code).startsWith('CSV_')) throw err;
      needs.push(t.importError(err.code, name));
      continue;
    }
    if (!result) continue;
    results.push(result);
    files.push(name);
  }
  if (!results.length) return { conversions: null, conversionNotes: undefined, needs };
  return {
    conversions: mergeByRef(results.map((r) => r.rows)),
    conversionNotes: {
      undated: results.some((r) => !r.dated),
      skipped: results.reduce((sum, r) => sum + r.skipped, 0),
      files,
    },
    needs,
  };
}

// data/track-<window end>.json: the rows as Search Console sent them, `page` named `url`,
// and the App Store installs per page when App Store Connect answered.
async function writeSnapshot({ ws, window, firstIncompleteDate, property, gsc, installs }) {
  const metrics = (r) => ({ impressions: r.impressions, clicks: r.clicks, ctr: r.ctr, position: r.position });
  await writeJson(path.join(ws, 'data'), `track-${window.endDate}.json`, {
    window: { start: window.startDate, end: window.endDate },
    first_incomplete_date: firstIncompleteDate ?? null,
    property,
    pages: gsc.pageRows.map((r) => ({ url: r.page, ...metrics(r) })),
    page_queries: gsc.pageQueryRows.map((r) => ({ url: r.page, query: r.query, ...metrics(r) })),
    ...(installs?.state === 'ok' ? {
      installs: {
        window: installs.covered,
        page_total: installs.pageTotal,
        app_total: installs.appTotal,
        pages: [...installs.byUrl].map(([url, n]) => ({ url, campaign: installs.campaigns.get(url), first_time_downloads: n })),
      },
    } : {}),
  });
}

async function fetchGsc({ client, window }) {
  const query = (dimensions) => client.searchAnalytics({ ...window, dimensions, dataState: 'all' });
  const [byPage, byPageQuery] = await Promise.all([query(['page']), query(['page', 'query'])]);
  const strip = ({ provisional, ...row }) => row;
  return {
    gsc: { pageRows: byPage.rows.map(strip), pageQueryRows: byPageQuery.rows.map(strip) },
    firstIncompleteDate: byPage.firstIncompleteDate ?? byPageQuery.firstIncompleteDate,
  };
}

export async function runTrack({ site, home, env = {}, now, days = SNAPSHOT_DAYS, fetch, exec, apiBase, tokenUrl, ascBase, ascSleep }) {
  const host = siteHost(site);
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw trackError('TRACK_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  const store = appStoreConfig(config, 'TRACK_BAD_CONFIG');

  const uiLocale = config.ui_locale ?? 'en';
  const t = STRINGS[uiLocale] ?? STRINGS.en;
  const brandTerms = config.brand_terms ?? [];
  const inventory = (await readJson(ws, 'pages.json', { pages: [] })).pages;
  const window = trackWindow(now, days);
  const credsPath = await credentialsPath({ site, home });

  // «Не сейчас» (`"gsc": "later"`): no credentials are tried at all.
  const auth = gscLater(config) ? { tier: 'none' } : await resolveToken([
    { name: 'adc', get: () => tokenFromAdc({ exec }) },
    { name: 'oauth', get: () => tokenFromRefresh({ credsPath, fetch, tokenUrl, site: host }) },
  ]);

  let status = 'not_connected';
  let property = config.gsc?.property ?? null;
  let gsc = null;
  let gscError = null;
  // A GSC need the owner reads as a plain fix, and the coded form the log keeps.
  let codedNeed = null;
  let firstIncompleteDate = null;
  const needs = [];

  if (auth.tier === 'none') {
    needs.push(t.connect());
  } else {
    const quotaProject = config.gsc?.quota_project;
    const client = (siteUrl) => createGscClient({ siteUrl, getToken: auth.getToken, fetch, apiBase, quotaProject });
    try {
      if (!property) {
        property = pickProperty(await client('').listSites(), host);
        if (!property) throw trackError('TRACK_NO_PROPERTY', t.noProperty(host));
        await writeJson(ws, 'config.json', { ...config, gsc: { ...config.gsc, property } });
      }
      ({ gsc, firstIncompleteDate } = await fetchGsc({ client: client(property), window }));
      status = 'ok';
    } catch (err) {
      if (err.code === 'TRACK_NO_PROPERTY') {
        needs.push(err.message);
        gscError = err.message;
      } else if (String(err.code).startsWith('GSC_')) {
        // The owner reads the fix in plain words; the code stays in «Что произошло» and the log.
        const fix = gscFix(err.code, { locale: uiLocale, property: property ?? host });
        needs.push(fix ?? t.error(err.code));
        if (fix) codedNeed = { fix, coded: `${t.error(err.code)}: ${fix}` };
        gscError = err.code;
      } else throw err;
      status = 'error';
    }
  }
  const appStore = await readAppStoreInstalls({ ws, store, env, fetch, ascBase, window, inventory, uiLocale, now, sleep: ascSleep });
  // Only the default window is saved: improve compares 28-day snapshots with each other.
  if (status === 'ok' && days === SNAPSHOT_DAYS) await writeSnapshot({ ws, window, firstIncompleteDate, property, gsc, installs: appStore.installs });

  const imports = await readImports({ ws, window, t });
  // audit.json from the audit run; ignored when it does not parse or has no pages object.
  let audit = null;
  try {
    const a = await readJson(ws, 'audit.json', null);
    if (a && typeof a.pages === 'object' && a.pages !== null && !Array.isArray(a.pages)) audit = a;
  } catch {
    audit = null;
  }

  const { markdown, totals } = buildTrackReport({
    site: host,
    uiLocale,
    window,
    firstIncompleteDate,
    gsc,
    inventory,
    brandTerms,
    conversions: imports.conversions,
    ...(imports.conversionNotes ? { conversionNotes: imports.conversionNotes } : {}),
    actions: [],
    ...(audit ? { audit } : {}),
    needs: [...needs, ...appStore.needs, ...imports.needs],
    ...(gscError ? { gscError } : {}),
    ...(appStore.installs ? { installs: appStore.installs } : {}),
  });

  const { reportName, reportPath } = await writeDatedReport(ws, isoDate(now), 'track', markdown);

  const signups = imports.conversions ? signupsSuffix(imports.conversions, t) : '';
  const installed = appStore.installs?.state === 'ok' ? ` · ${t.installs} ${appStore.installs.pageTotal}` : '';
  const storeCode = appStore.code ? ` · App Store ${appStore.code}` : '';
  const logNeeds = needs.map((need) => (codedNeed && need === codedNeed.fix ? codedNeed.coded : need));
  const outcome = logOutcome({ status, tier: auth.tier, totals, needs: logNeeds, t }) + installed + storeCode + signups;
  await appendLog(ws, { stage: 'track', message: `${t.report} reports/${reportName} · ${outcome}`, now });

  return { status, reportPath, tier: auth.tier, property, totals, installs: appStore.installs };
}

// track --setup-app-store: starts the app's App Store Connect report once (references/connect.md,
// «Conversions»). Returns { outcome, code, line }, line in the owner's language; logs one line.
// A scheduled run's wrapper exports SEO_MACHINE_UNATTENDED: the request is a write Apple keeps,
// so it is refused before anything is read or called.
export async function runSetupAppStore({ site, home, env = {}, now, fetch, ascBase }) {
  if (env?.SEO_MACHINE_UNATTENDED) {
    throw trackError('TRACK_SETUP_REFUSED', 'seo-machine: a scheduled run never starts the App Store report; the owner asks for it in a session.');
  }
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw trackError('TRACK_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  const store = appStoreConfig(config, 'TRACK_BAD_CONFIG');
  if (!store) {
    throw trackError('TRACK_NO_CONVERSIONS', 'seo-machine: config.json has no conversions block of type app_store, so there is no app to start the report for (references/connect.md, «Conversions»)');
  }
  const { outcome, code } = await setupAppStore({ ws, store, env, fetch, ascBase, now });
  const lines = SETUP_LINES[config.ui_locale] ?? SETUP_LINES.en;
  const line = typeof lines[outcome] === 'function' ? lines[outcome](code) : lines[outcome];
  await appendLog(ws, { stage: 'track', message: `App Store setup · ${outcome}${code ? ` (${code})` : ''}`, now });
  return { outcome, code, line };
}

async function main() {
  const { args, unknown } = parseFlags(process.argv.slice(2), {
    values: { '--site': 'site', '--days': 'days' },
    booleans: { '--setup-app-store': 'setup' },
  });
  const { site } = args;
  const days = args.days === undefined ? undefined : Number(args.days);
  if (unknown !== undefined || !site || (args.setup && days !== undefined)) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  if (args.setup) {
    try {
      const { outcome, line } = await runSetupAppStore({ site, home: os.homedir(), env: process.env, now: new Date() });
      process.stdout.write(`ASC_SETUP_${outcome.toUpperCase()}\n${line}\n`);
      process.exit(outcome === 'created' || outcome === 'exists' ? 0 : 1);
    } catch (err) {
      process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
      process.exit(1);
    }
  }
  try {
    const result = await runTrack({
      site,
      home: os.homedir(),
      env: process.env,
      now: new Date(),
      ...(days ? { days } : {}),
    });
    const head = (await readFile(result.reportPath, 'utf8')).split('\n').slice(0, 4);
    process.stdout.write([result.reportPath, ...head].join('\n') + '\n');
    process.exit(result.status === 'error' ? 1 : 0);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
