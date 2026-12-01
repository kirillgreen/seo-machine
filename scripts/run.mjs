// Run: the machine's scheduled entry point. `start` takes the workspace lock
// under a fresh run id and lists every stage as due, held or skipped with its
// reason, decided by fixed rules over the dates in log.md, the machine rows in
// pages.json, the open ideas in plan.md, the unmarked clusters in
// research/clusters.csv and the caps in config.json. When nothing is due it logs
// so and releases the lock; otherwise it records the due stages in the lock.
// `finish` logs how long the run took and which stages left a log line, then
// releases the lock. While a due write has logged neither a PR nor a hold line
// since the run started, `finish` refuses (`--force` overrides). The script runs
// no stage itself.
// On `"mode": "basic"` in config.json (references/basic.md) research, strategy
// and write are never due; any other value, or none, reads as the system.

import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveWorkspace, readJson, writeJson, appendLog, acquireLock, releaseLock, indexCheckDays, RUN_STALE_MS } from './lib/workspace.mjs';
import { parseCsv } from './lib/csv.mjs';
import { ruPlural, enPlural } from './lib/plural.mjs';
import { parseFlags } from './lib/args.mjs';
import { submittedReceipt } from './lib/submitted.mjs';
import { agentMerges } from './pr.mjs';
import { formatGates, formatsOf, normFormat, planLineFormat, resolveFormat } from './lib/strategy.mjs';
import { latestPainMap, painMapAge, MAP_FRESH_DAYS } from './lib/pain-map.mjs';
import { packOfLine, PACK_STATES } from './lib/paste.mjs';

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MIN_MS;
const BASIC_ASK_DAYS = 14;
const TRACK_DAYS = 6;
const AUDIT_DAYS = 30;
const RESEARCH_DAYS = 90;
const LOCK = '.run.lock';
const USAGE = 'usage: node scripts/run.mjs start --site <site> | finish --site <site> --run <id> [--force]';

const STRINGS = {
  ru: {
    busy: 'занято',
    busyLog: (holder, at) => `занято — запуск ${holder} с ${at}`,
    tookOver: (holder, at) => `снял зависший запуск ${holder} с ${at}`,
    tookOverCorrupt: 'снял повреждённую блокировку',
    neverRun: 'ещё не запускался',
    trackDue: 'track в этом запуске',
    newSnapshot: (name) => `новый срез ${name}`,
    noNewSnapshot: 'нового среза нет',
    nothingToPublish: 'нечего публиковать',
    indexCheck: (n) => `проверка индекса ${n}`,
    indexCheckNext: (date) => `следующая проверка индекса ${date}`,
    submitRetryNext: (date) => `следующая попытка отправить ${date}`,
    researchFull: (date) => `--full, последний ${date}`,
    last: (date) => `последний ${date}`,
    firstSession: 'первая сессия',
    waitingMarks: (n) => `ждёт отметок: ${n} ${ruPlural(n, 'кластер', 'кластера', 'кластеров')}`,
    noMarksNeeded: 'все кластеры отмечены',
    noClusters: 'кластеров ещё нет',
    ideaReady: (k) => `есть идея в плане — до ${k} ${ruPlural(k, 'страницы', 'страниц', 'страниц')} за запуск`,
    revisions: (n) => `комментарий в PR просит правку — ${n} ${ruPlural(n, 'страница', 'страницы', 'страниц')} за запуск`,
    planEmpty: 'держу — план пуст',
    planHeld: (n) => `держу — в плане на паузе ${n} ${ruPlural(n, 'идея', 'идеи', 'идей')}`,
    weeklyCap: (n, m) => `держу — лимит недели ${n} из ${m}`,
    openPrs: (n) => `держу — ${ruPlural(n, 'ждёт', 'ждут', 'ждут')} решения ${n} PR`,
    openPrsOff: 'держу — caps.open_prs = 0 в config.json',
    openPacks: (n) => `держу — ${n} ${ruPlural(n, 'пакет для вставки ждёт', 'пакета для вставки ждут', 'пакетов для вставки ждут')} «ок» или вставки на сайт`,
    viaPack: 'сайт без репозитория, страница уйдёт как пакет для вставки',
    packWaiting: (page, pack) => `${page}: пакет ${pack} ждёт твоего «ок»`,
    pasteWaiting: (page, pack, url) => `${page}: пакет ${pack} ждёт вставки на сайт: создай страницу ${url}, вставь в неё куски из пакета и пришли адрес`,
    pasteFailed: (page, url, problems) => `${page}: страница ${url} пока не прошла проверку: ${problems}`,
    nothingDue: 'ничего не нужно',
    formatsHeld: (list) => `держу — все идеи в плане из форматов, чья первая страница ждёт индекса: ${list}`,
    formatHold: (f, page, date) => `следующую страницу формата «${f}» держу: первая (${page}) живёт с ${date}, и за 28 дней Google её не проиндексировал; другие форматы идут дальше`,
    formatUnchecked: (f, page, date) => `формат «${f}»: первая страница (${page}) живёт с ${date}, проверки индекса для неё нет (URL Inspection не подключена или не ответила), поэтому следующую страницу формата не держу`,
    formatStale: (f, page, date) => `формат «${f}»: последняя проверка индекса первой страницы (${page}) была ${date}, слишком рано, чтобы судить о 28 днях, поэтому следующую страницу формата не держу; следующий publish проверит её снова`,
    // Asked once, of a workspace whose STRATEGY.md predates formats (references/strategy.md).
    strategyNote: 'стратегию писали без карты болей и интересов и без форматов. Предлагаю обновить её: я соберу карту и предложу форматы (около получаса моей работы), а ты отметишь их вместе с кластерами. Еженедельные запуски идут как шли',
    mapMissing: 'карты болей и интересов нет: её соберёт следующий research --full, в недельный бюджет это не входит',
    mapStale: (days, date) => `карте болей и интересов ${days} ${ruPlural(days, 'день', 'дня', 'дней')} (от ${date}): обновлю её в следующем research --full, в недельный бюджет это не входит`,
    // Told once to a workspace set up before the agent merged (config.json has no merge_by).
    mergeByNote: 'теперь я мержу PR сам после твоего «ок»; чтобы мержить самому, поставь "merge_by": "owner" в config.json',
    minutes: 'мин',
    nothingDone: 'ничего не сделано',
    notHolder: (id) => `запуск ${id} не держит блокировку`,
    stageOpen: (at, closed, pages) => `write в этом запуске не закончен: с ${at} в log.md ${pages > 1 ? `закрыто ${closed} из ${pages} страниц (строки write с PR, hold или dropped) и нет строки hold на всю стадию` : 'нет строки write с PR, hold или dropped'}. Дождись конца стадии (ревьюер тоже), запиши строку и вызови finish снова; --force снимет блокировку всё равно`,
    basicMode: 'базовый режим',
    basicWaiting: (since, what) => `шаг 4 ждёт с ${since}: ${what}`,
    basicAsk: (since, what) => `шаг 4 ждёт с ${since}: ${what} — больше ${BASIC_ASK_DAYS} дней, спроси владельца, что с этим`,
  },
  en: {
    busy: 'busy',
    busyLog: (holder, at) => `busy — run ${holder} since ${at}`,
    tookOver: (holder, at) => `took over stale run ${holder} since ${at}`,
    tookOverCorrupt: 'took over a corrupt lock',
    neverRun: 'never run',
    trackDue: 'track runs in this run',
    newSnapshot: (name) => `new snapshot ${name}`,
    noNewSnapshot: 'no new snapshot',
    nothingToPublish: 'nothing to publish',
    indexCheck: (n) => `index check ${n}`,
    indexCheckNext: (date) => `next index check ${date}`,
    submitRetryNext: (date) => `next submission try ${date}`,
    researchFull: (date) => `--full, last ${date}`,
    last: (date) => `last ${date}`,
    firstSession: 'first session',
    waitingMarks: (n) => `waiting for marks: ${n} ${enPlural(n, 'cluster', 'clusters')}`,
    noMarksNeeded: 'every cluster is marked',
    noClusters: 'no clusters yet',
    ideaReady: (k) => `an idea is ready in the plan — up to ${k} ${enPlural(k, 'page', 'pages')} this run`,
    revisions: (n) => `a PR comment asks for a revision — ${n} ${enPlural(n, 'page', 'pages')} this run`,
    planEmpty: 'holding — plan empty',
    planHeld: (n) => `holding — ${n} ${enPlural(n, 'idea', 'ideas')} in the plan on hold`,
    weeklyCap: (n, m) => `holding — weekly cap ${n} of ${m}`,
    openPrs: (n) => `holding — ${n} ${enPlural(n, 'PR awaits', 'PRs await')} a decision`,
    openPrsOff: 'holding — caps.open_prs = 0 in config.json',
    openPacks: (n) => `holding — ${n} ${enPlural(n, 'paste pack awaits', 'paste packs await')} an OK or the paste`,
    viaPack: 'the site has no repo, so the page goes out as a paste pack',
    packWaiting: (page, pack) => `${page}: the pack ${pack} waits for your «ok»`,
    pasteWaiting: (page, pack, url) => `${page}: the pack ${pack} waits to be pasted: create the page ${url}, paste the pieces from the pack into it and send me the address`,
    pasteFailed: (page, url, problems) => `${page}: the page ${url} has not passed its check yet: ${problems}`,
    nothingDue: 'nothing due',
    formatsHeld: (list) => `holding — every idea in the plan is of a format waiting for its first page to be indexed: ${list}`,
    formatHold: (f, page, date) => `holding the next page of the format «${f}»: its first page (${page}) has been live since ${date}, and 28 days on Google has not indexed it; other formats go on`,
    formatUnchecked: (f, page, date) => `format «${f}»: its first page (${page}) has been live since ${date} and has no index check (URL Inspection is not connected or did not answer), so the next page of the format is not held`,
    formatStale: (f, page, date) => `the format «${f}»: the last index check of its first page (${page}) is from ${date}, too early to judge the 28 days, so the next page of the format is not held; the next publish checks it again`,
    strategyNote: 'the strategy was written without a pain and interest map and without formats. I suggest refreshing it: I build the map and propose formats (about half an hour of my work), and you mark them with the clusters. Weekly runs go on as before',
    mapMissing: 'there is no pain and interest map: the next research --full builds it, outside the weekly budget',
    mapStale: (days, date) => `the pain and interest map is ${days} ${enPlural(days, 'day', 'days')} old (from ${date}): I refresh it in the next research --full, outside the weekly budget`,
    mergeByNote: 'I now merge a PR myself after your OK; to merge it yourself, set "merge_by": "owner" in config.json',
    minutes: 'min',
    nothingDone: 'nothing done',
    notHolder: (id) => `run ${id} does not hold the lock`,
    stageOpen: (at, closed, pages) => `write is due in this run and has not ended: ${pages > 1 ? `since ${at} log.md has closed ${closed} of ${pages} pages (a write line with a PR, a hold or a dropped page) and holds no stage` : `log.md has no write line with a PR, a hold or a dropped page since ${at}`}. Wait for the stage to end (its reviewer too), log the line, then call finish again; --force releases the lock anyway`,
    basicMode: 'basic mode',
    basicWaiting: (since, what) => `step 4 waiting since ${since}: ${what}`,
    basicAsk: (since, what) => `step 4 waiting since ${since}: ${what} — over ${BASIC_ASK_DAYS} days, ask the owner where it stands`,
  },
};

function runError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const isoDate = (date) => date.toISOString().slice(0, 10);
const hhmm = (date) => `${date.toISOString().slice(11, 16)} UTC`;
const floorMinute = (date) => Math.floor(date.getTime() / MIN_MS) * MIN_MS;

// ─── log.md ───

const LOG_LINE = /^- (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC · ([^·]*?) ·/;

// Log lines as { at, stage } in file order; the stage is the second field verbatim.
export function parseLog(text) {
  const entries = [];
  for (const raw of text.split('\n')) {
    const m = LOG_LINE.exec(raw);
    if (m) entries.push({ at: new Date(`${m[1]}T${m[2]}:00Z`), stage: m[3].trim(), message: raw.slice(m[0].length).trim() });
  }
  return entries;
}

// `research quick` and `research full` count as `research`; everything else as written.
const stageKey = (stage) => (/^research (quick|full)$/.test(stage) ? 'research' : stage);

function latest(entries, stage) {
  let last = null;
  for (const e of entries) if (stageKey(e.stage) === stage && (!last || e.at > last)) last = e.at;
  return last;
}

const PULL_URL = /https?:\/\/[^\s/·]+\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i;
const PR_URL = /\bPR\s+(https?:\/\/[^\s·]+)/;
// `PR owner/repo#N`: the word PR first, and an owner that is a GitHub login (no
// dots, not only digits), so a path or anchor such as `blog/post.md#3` is no PR.
const SHORT_PR = /\bPR\s+\(?([A-Za-z0-9-]*[A-Za-z-][A-Za-z0-9-]*)\/([\w.-]+)#(\d+)\b/;

// The PR a write line names, as one key for both forms: a pull url on any host
// (github.com, www.github.com, an Enterprise host) and `PR owner/repo#N` read as
// `owner/repo#n`; another url after `PR` is its own key. Null when the line
// names no PR.
export function prOfLine(message) {
  const text = message ?? '';
  const pr = PULL_URL.exec(text) ?? SHORT_PR.exec(text);
  if (pr) return `${pr[1]}/${pr[2]}#${pr[3]}`.toLowerCase();
  return PR_URL.exec(text)?.[1].replace(/[/.,;)]+$/, '') ?? null;
}

// A write hold or dropped line (`<page-id> · hold: <reason>`, `hold: <reason>`,
// `<page-id> · dropped: <reason>`). Its reason may name a PR; it is still a hold.
const HOLD_LINE = /(?:^|· )(?:hold|dropped): \S/;
const isHoldLine = (message) => HOLD_LINE.test(message ?? '');

// The page a write line finished: its PR, or on a site with no repo its paste pack
// (`reports/<date>-page-<page-id>.md`, keyed by the page); null for a progress note.
const finishedPage = (message) => prOfLine(message) ?? packOfLine(message);

// Write lines since `monday` that count toward the weekly cap: only a line that
// names a PR or a paste pack, once per PR or page. A line naming a PR an earlier
// write line already named is a revision of that page, and so is a second pack of
// the same page; a progress note names none, and a hold or dropped line never
// counts, whatever PR its reason names.
export function weeklyWrites(entries, monday) {
  const seen = new Set();
  let n = 0;
  for (const e of entries) {
    if (e.stage !== 'write' || isHoldLine(e.message)) continue;
    const pr = finishedPage(e.message);
    if (!pr || seen.has(pr)) continue;
    seen.add(pr);
    if (e.at >= monday) n++;
  }
  return n;
}

// Monday 00:00 UTC of the ISO week holding `now`.
function weekStart(now) {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(day - ((now.getUTCDay() + 6) % 7) * DAY_MS);
}

// ─── Due rules (pure: facts in, decision out) ───

// "No line newer than N days before now": a line exactly N days old is not newer.
const staleSince = (last, now, days) => !last || !(last.getTime() > now.getTime() - days * DAY_MS);

export function trackRule({ lastTrack, now, t }) {
  return {
    stage: 'track',
    status: staleSince(lastTrack, now, TRACK_DAYS) ? 'due' : 'skip',
    reason: lastTrack ? isoDate(lastTrack) : t.neverRun,
  };
}

const SNAPSHOT_IN_LINE = /track-\d{4}-\d{2}-\d{2}\.json/;

// The snapshot named by the newest improve line that names one, or null.
export function improvedSnapshot(entries) {
  let best = null;
  for (const e of entries) {
    if (e.stage !== 'improve') continue;
    const m = SNAPSHOT_IN_LINE.exec(e.message ?? '');
    if (m && (!best || e.at >= best.at)) best = { at: e.at, name: m[0] };
  }
  return best ? best.name : null;
}

export function improveRule({ trackDue, latestSnapshot, improved, t }) {
  if (trackDue) return { stage: 'improve', status: 'due', reason: t.trackDue };
  if (latestSnapshot && latestSnapshot !== improved) return { stage: 'improve', status: 'due', reason: t.newSnapshot(latestSnapshot) };
  return { stage: 'improve', status: 'skip', reason: t.noNewSnapshot };
}

const timeOf = (iso) => (typeof iso === 'string' && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : null);

// The last time publish tried to submit a live row that is not submitted: an IndexNow
// answer at this version (a network error is no answer, so the next run tries again),
// or the pass that told the user why it cannot be sent.
function lastSubmitTry(row) {
  const since = timeOf(row.live?.at) ?? 0;
  const ping = Number.isInteger(row.receipts?.indexnow?.status) ? timeOf(row.receipts.indexnow.at) : null;
  const tries = [ping !== null && ping >= since ? ping : null, timeOf(row.submit_blocked?.at)].filter((x) => x !== null);
  return tries.length ? new Date(Math.max(...tries)) : null;
}

// Publish is due only when a pass can change something:
// - `merge`: an open PR the owner said OK to, with no revision open, which publish merges
//   when the agent merges (`merge_by`, references/publish.md); counted apart from `pr`;
// - basic mode: the recorded basic PR counts as `pr` while open and `merged` until
//   publish --basic finds its pages answering (references/basic.md §4);
// - `pr`: an open PR to check for a merge, or a PR closed without merge whose last
//   check is `days` old (it may have been reopened and merged);
// - `paste`: on a site with no repo, a page the owner pasted and named the address of,
//   not verified live yet (publish --hosted checks it again);
// - `merged`: a merged page not verified live;
// - `live`: a live page not submitted at its version, on its first try and then once
//   every `days` (IndexNow refused it, no key, Search Console not connected);
// - `index check`: a submitted page whose index was last checked `days` ago or more.
//   The last check is the row's URL Inspection, or the last publish line when the row
//   has none; with Search Console not connected there is no check to make.
export function publishRule({ pages, lastPublish = null, now, days = indexCheckDays(null), mergeBy, basicPr = null, t }) {
  const counts = { merge: 0, pr: 0, paste: 0, merged: 0, live: 0 };
  const merging = agentMerges({ merge_by: mergeBy });
  let checks = 0;
  let nextCheck = null;
  let nextTry = null;
  const earlier = (a, b) => (!a || b < a ? b : a);
  for (const p of pages) {
    if (p.source !== 'machine') continue;
    if (p.state === 'pr') {
      const checked = p.pr_closed ? new Date(timeOf(p.pr_checked) ?? timeOf(p.pr_closed) ?? 0) : null;
      if (merging && !p.pr_closed && typeof p.approved?.head === 'string' && !(Array.isArray(p.revise) && p.revise.length)) counts.merge += 1;
      else if (!checked || staleSince(checked, now, days)) counts.pr += 1;
      else nextCheck = earlier(nextCheck, checked);
    } else if (p.state === 'ready_to_paste' && typeof p.pasted?.url === 'string') counts.paste += 1;
    else if (p.state === 'merged') counts.merged += 1;
    else if (p.state === 'live' && !submittedReceipt(p)) {
      const tried = lastSubmitTry(p);
      if (staleSince(tried, now, days)) counts.live += 1;
      else nextTry = earlier(nextTry, tried);
    } else if (p.state === 'live' && p.receipts?.gsc !== 'not_connected') {
      const inspected = timeOf(p.receipts?.inspection?.at);
      const checked = inspected === null ? lastPublish : new Date(inspected);
      if (staleSince(checked, now, days)) checks += 1;
      else nextCheck = earlier(nextCheck, checked);
    }
  }
  // The basic PR (basic.json): open until it merges, then merged until its pages answer.
  if (typeof basicPr?.pr === 'string' && !basicPr.closed_at) {
    if (!basicPr.merged) counts.pr += 1;
    else if (!basicPr.verified_at) counts.merged += 1;
  }
  const parts = ['merge', 'pr', 'paste', 'merged', 'live'].filter((s) => counts[s]).map((s) => `${s} ${counts[s]}`);
  if (checks) parts.push(t.indexCheck(checks));
  if (parts.length) return { stage: 'publish', status: 'due', reason: parts.join(', ') };
  const after = (d) => isoDate(new Date(d.getTime() + days * DAY_MS));
  let reason = t.nothingToPublish;
  if (nextTry && (!nextCheck || nextTry < nextCheck)) reason = t.submitRetryNext(after(nextTry));
  else if (nextCheck) reason = t.indexCheckNext(after(nextCheck));
  return { stage: 'publish', status: 'skip', reason };
}

export function auditRule({ lastAudit, now, t }) {
  return {
    stage: 'audit',
    status: staleSince(lastAudit, now, AUDIT_DAYS) ? 'due' : 'skip',
    reason: lastAudit ? isoDate(lastAudit) : t.neverRun,
  };
}

export function researchRule({ lastResearch, now, t }) {
  if (!lastResearch) return { stage: 'research', status: 'skip', reason: t.firstSession };
  if (now.getTime() - lastResearch.getTime() > RESEARCH_DAYS * DAY_MS) {
    return { stage: 'research', status: 'due', reason: t.researchFull(isoDate(lastResearch)) };
  }
  return { stage: 'research', status: 'skip', reason: t.last(isoDate(lastResearch)) };
}

// `unmarked` is null when research has not written clusters.csv yet.
export function strategyRule({ unmarked, t }) {
  if (unmarked === null) return { stage: 'strategy', status: 'skip', reason: t.noClusters };
  return unmarked > 0
    ? { stage: 'strategy', status: 'hold', reason: t.waitingMarks(unmarked) }
    : { stage: 'strategy', status: 'skip', reason: t.noMarksNeeded };
}

// A due write names how many pages this run may write: the least of what is
// left of the week, the open-PR room and the ideas in the plan. A user who reads
// once a week gets the week's pages from one run. `held` counts the plan lines
// marked `(hold: …)`, which are not ideas. An open-PR cap of 0 leaves no
// room at all; the hold names that cap, so nobody looks for PRs that are not there.
// A page whose open PR got a comment (`revise` in pages.json, set by publish) comes
// first and counts toward no cap: its PR is already open and already counted this week.
export function writeRule({ revisions = 0, ...facts }) {
  const fresh = newPagesRule(facts);
  if (!revisions) return fresh;
  const { t } = facts;
  const due = fresh.status === 'due';
  return { stage: 'write', status: 'due', reason: due ? `${t.revisions(revisions)}; ${fresh.reason}` : t.revisions(revisions), pages: revisions + (due ? fresh.pages : 0) };
}

function newPagesRule({ ideas, held = 0, gated = [], writesThisWeek, pagesPerWeek, openPrs, openPrCap, hosted = false, t }) {
  const hold = (reason) => ({ stage: 'write', status: 'hold', reason });
  if (!ideas && gated.length) return hold(t.formatsHeld(gated.map((f) => `«${f}»`).join(', ')));
  if (!ideas) return hold(held ? t.planHeld(held) : t.planEmpty);
  if (writesThisWeek >= pagesPerWeek) return hold(t.weeklyCap(writesThisWeek, pagesPerWeek));
  if (openPrCap < 1) return hold(t.openPrsOff);
  if (openPrs >= openPrCap) return hold(hosted ? t.openPacks(openPrs) : t.openPrs(openPrs));
  const pages = Math.min(pagesPerWeek - writesThisWeek, openPrCap - openPrs, ideas);
  return { stage: 'write', status: 'due', reason: hosted ? `${t.ideaReady(pages)}; ${t.viaPack}` : t.ideaReady(pages), pages };
}

// A cap from config.json: a whole number of 0 or more (a digit string counts),
// else the default.
function cap(value, fallback) {
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

const HELD = /\(hold:[^)]*\)/i;

// The unchecked `- [ ]` lines under the plan's first `## ` heading, split into
// open ideas and the lines a run marked `(hold: <reason>)`. A line names its format, or
// takes the one its `### Формат «…»` group heading names; with STRATEGY.md's formats table
// (`formats`) a name or number reads as the table's name. An idea whose format is in
// `heldFormats` (normalised names the per-format gate holds) is no idea this run; `gated`
// lists those formats.
function planLines(text, heldFormats = new Set(), formats = null) {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.startsWith('## '));
  const counts = { ideas: 0, held: 0, gated: [] };
  if (first < 0) return counts;
  let group = null;
  for (const l of lines.slice(first + 1)) {
    if (l.startsWith('## ')) break;
    if (/^#{3,6}\s/.test(l)) {
      group = planLineFormat(l);
      continue;
    }
    if (!l.startsWith('- [ ]')) continue;
    if (HELD.test(l)) {
      counts.held++;
      continue;
    }
    const named = planLineFormat(l) ?? group;
    const format = named === null ? null : resolveFormat(formats, named) ?? named;
    if (format && heldFormats.has(normFormat(format))) {
      if (!counts.gated.includes(format)) counts.gated.push(format);
    } else counts.ideas++;
  }
  return counts;
}

// The open ideas: unchecked lines under the first heading that carry no hold mark.
export const planIdeas = (text) => planLines(text).ideas;

// Rows of clusters.csv whose `decision` cell is empty.
export function countUnmarked(text) {
  const [header, ...rows] = parseCsv(text);
  const col = (header ?? []).findIndex((h) => h.trim().toLowerCase() === 'decision');
  if (col < 0) return 0;
  return rows.filter((r) => r.some((c) => c.trim()) && !(r[col] ?? '').trim()).length;
}

// Only the exact string `basic` is basic; a missing key or any other value is the system.
const isBasic = (mode) => mode === 'basic';

// What basic step 4 waits for and since when, or null: the latest `basic` line in log.md,
// when it is `шаг 4 ждёт — <what>` or `step 4 waiting — <what>` (references/basic.md §2).
// Any later basic line, such as the one after the merge, ends the wait.
const BASIC_WAITING = /^(?:шаг 4 ждёт|step 4 waiting)\s+—\s+(.+)$/;
function basicWaiting(entries) {
  let last = null;
  for (const e of entries) if (e.stage === 'basic' && (!last || e.at >= last.at)) last = e;
  const what = last ? BASIC_WAITING.exec(last.message)?.[1] ?? null : null;
  return what === null ? null : { what, at: last.at };
}

// Step 4 is held while it waits; after BASIC_ASK_DAYS the session asks the owner instead.
function basicRule(waiting, now, t) {
  const since = isoDate(waiting.at);
  return staleSince(waiting.at, now, BASIC_ASK_DAYS)
    ? { stage: 'basic', status: 'due', reason: t.basicAsk(since, waiting.what) }
    : { stage: 'basic', status: 'hold', reason: t.basicWaiting(since, waiting.what) };
}

// `hosted`: a site with no repo by design (detect --no-repo), whose pages go out as paste packs.
export function decideStages({ entries, pages, planText, clustersText, latestSnapshot = null, caps, publish, mode, mergeBy, basicPr = null, formats = null, hosted = false, now, t }) {
  const lastTrack = latest(entries, 'track');
  const track = trackRule({ lastTrack, now, t });

  const machine = pages.filter((p) => p.source === 'machine');
  const counts = {};
  for (const p of machine) counts[p.state] = (counts[p.state] ?? 0) + 1;

  const monday = weekStart(now);
  const writesThisWeek = weeklyWrites(entries, monday);
  const pagesPerWeek = cap(caps?.pages_per_week, 1);
  // The per-format gate (references/strategy.md): a format whose first page has been live
  // 28 days and is not indexed holds its next page.
  const heldFormats = new Set(formatGates({ pages, now, checkDays: indexCheckDays({ publish }) }).filter((g) => g.status === 'hold').map((g) => normFormat(g.format)));
  const plan = planText ? planLines(planText, heldFormats, formats) : { ideas: 0, held: 0, gated: [] };

  const kept = [
    track,
    improveRule({ trackDue: track.status === 'due', latestSnapshot, improved: improvedSnapshot(entries), t }),
    publishRule({ pages, lastPublish: latest(entries, 'publish'), now, days: indexCheckDays({ publish }), mergeBy, basicPr: isBasic(mode) ? basicPr : null, t }),
    auditRule({ lastAudit: latest(entries, 'audit'), now, t }),
  ];
  // A basic site never schedules the content stages; the rest keep their rules.
  // While step 4 waits for the owner, it is held, so a session does not ask again,
  // until it has waited BASIC_ASK_DAYS.
  if (isBasic(mode)) {
    const waiting = basicWaiting(entries);
    return [
      ...kept,
      ...['research', 'strategy', 'write'].map((stage) => ({ stage, status: 'skip', reason: t.basicMode })),
      ...(waiting ? [basicRule(waiting, now, t)] : []),
    ];
  }

  return [
    ...kept,
    researchRule({ lastResearch: latest(entries, 'research'), now, t }),
    strategyRule({ unmarked: clustersText === null ? null : countUnmarked(clustersText), t }),
    writeRule({
      revisions: machine.filter((p) => p.state === 'pr' && !p.pr_closed && Array.isArray(p.revise) && p.revise.length).length,
      ideas: plan.ideas,
      held: plan.held,
      gated: plan.gated,
      writesThisWeek,
      pagesPerWeek,
      // On a site with no repo the pages waiting for the owner are the packs (an OK, a paste).
      openPrs: hosted ? machine.filter((p) => PACK_STATES.has(p.state)).length : counts.pr ?? 0,
      hosted,
      // Unset, the open-PR room follows the weekly cap: a weekly batch can all wait.
      openPrCap: cap(caps?.open_prs, Math.max(2, pagesPerWeek)),
      t,
    }),
  ];
}

// ─── I/O ───

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

const SNAPSHOT_FILE = /^track-\d{4}-\d{2}-\d{2}\.json$/;

// The newest data/track-YYYY-MM-DD.json by the date in its name, or null.
async function latestSnapshotName(ws) {
  let names;
  try {
    names = await readdir(path.join(ws, 'data'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const snapshots = names.filter((n) => SNAPSHOT_FILE.test(n)).sort();
  return snapshots.at(-1) ?? null;
}

async function loadConfig(ws) {
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw runError('RUN_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  return config;
}

const MERGE_BY_TOLD = 'merge_by · ';
const STRATEGY_REFRESH = 'strategy_refresh · ';

// The notes about the strategy a run prints (references/run.md §1), none in basic mode:
// each format the gate holds or cannot check (no inspection, or only one taken too early);
// for a STRATEGY.md that predates formats, the refresh, asked once (`ask`, which the caller
// logs); for one with formats, a missing or stale pain map, named every run and never
// logged.
async function strategyNotes({ ws, config, pages, strategy, entries, now, t }) {
  const notes = [];
  if (isBasic(config.mode)) return { notes, ask: null };
  for (const g of formatGates({ pages, now, checkDays: indexCheckDays(config) })) {
    if (g.stale) notes.push(`note format — ${t.formatStale(g.format, g.page, isoDate(new Date(g.inspectedAt)))}`);
    else notes.push(`note format — ${(g.status === 'hold' ? t.formatHold : t.formatUnchecked)(g.format, g.page, isoDate(new Date(g.liveAt)))}`);
  }
  if (strategy === null) return { notes, ask: null };
  if (formatsOf(strategy) === null) {
    const asked = entries.some((e) => e.stage === 'run' && e.message.includes(STRATEGY_REFRESH.trim()));
    if (asked) return { notes, ask: null };
    notes.push(`note strategy — ${t.strategyNote}`);
    return { notes, ask: `${STRATEGY_REFRESH}${t.strategyNote}` };
  }
  const map = await latestPainMap(ws);
  if (!map) notes.push(`note pain-map — ${t.mapMissing}`);
  else {
    const age = painMapAge(map.date, now);
    if (age > MAP_FRESH_DAYS) notes.push(`note pain-map — ${t.mapStale(age, map.date)}`);
  }
  return { notes, ask: null };
}

const stringsFor = (config) => STRINGS[config.ui_locale ?? 'en'] ?? STRINGS.en;

export async function runStart({ site, home, env = {}, now, random = () => randomBytes(8).toString('hex') }) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = await loadConfig(ws);
  const t = stringsFor(config);
  const runId = random();

  const lock = await acquireLock(ws, { pid: runId, now, staleMs: RUN_STALE_MS });
  if (!lock.acquired) {
    const h = lock.holder ?? {};
    const at = Number.isFinite(Date.parse(h.startedAt)) ? hhmm(new Date(h.startedAt)) : '?';
    await appendLog(ws, { stage: 'run', message: t.busyLog(h.pid ?? '?', at), now });
    return { runId: null, busy: true, due: [], lines: [t.busy] };
  }

  try {
    const lines = [`run ${runId}`];
    if (lock.tookOverStale) {
      const stale = lock.tookOverStale;
      const message = stale.corrupt ? t.tookOverCorrupt : t.tookOver(stale.pid, hhmm(new Date(stale.startedAt)));
      await appendLog(ws, { stage: 'run', message, now });
      lines.push(message);
    }

    const [logText, pagesJson, planText, clustersText, latestSnapshot, basicPr, strategy, inventory] = await Promise.all([
      readOptional(path.join(ws, 'log.md')),
      readJson(ws, 'pages.json', { pages: [] }),
      readOptional(path.join(ws, 'plan.md')),
      readOptional(path.join(ws, 'research', 'clusters.csv')),
      latestSnapshotName(ws),
      readJson(ws, 'basic.json', null),
      readOptional(path.join(ws, 'STRATEGY.md')),
      readJson(ws, 'inventory.json', null).catch(() => null),
    ]);
    const hosted = !config.repo && inventory?.no_repo === true;
    const entries = parseLog(logText ?? '');
    // A due write carries its page count for the lock; the printed entry stays stage, status, reason.
    const decided = decideStages({
      entries,
      pages: pagesJson.pages ?? [],
      planText,
      clustersText,
      latestSnapshot,
      caps: config.caps,
      publish: config.publish,
      mode: config.mode,
      mergeBy: config.merge_by,
      basicPr,
      formats: formatsOf(strategy),
      hosted,
      now,
      t,
    });
    const writePages = decided.find((d) => d.stage === 'write' && d.status === 'due')?.pages;
    const due = decided.map(({ pages, ...d }) => d);
    for (const d of due) lines.push(`${d.status} ${d.stage} — ${d.reason}`);

    // A workspace from before the agent merged has no merge_by, so the agent merges now. The owner
    // hears it once, while a PR is open (references/run.md §1); merge_by is theirs to write.
    const openPr = (pagesJson.pages ?? []).some((p) => p.source === 'machine' && p.state === 'pr')
      || (typeof basicPr?.pr === 'string' && !basicPr.merged && !basicPr.closed_at);
    if (config.merge_by === undefined && openPr && !entries.some((e) => e.stage === 'run' && e.message.startsWith(MERGE_BY_TOLD))) {
      lines.push(`note merge_by — ${t.mergeByNote}`);
      await appendLog(ws, { stage: 'run', message: `${MERGE_BY_TOLD}${t.mergeByNote}`, now });
    }

    const { notes, ask } = await strategyNotes({ ws, config, pages: pagesJson.pages ?? [], strategy, entries, now, t });
    lines.push(...notes);
    // A pack still waiting for the owner's «ок»; one they said «ок» to and have not got live: what
    // to paste where, or what its check found. Once per run, for the run report's need line
    // (references/run.md §1). A page pasted and named but not checked yet gets no note: this
    // run's publish checks it.
    for (const p of pagesJson.pages ?? []) {
      if (p.source === 'machine' && p.state === 'pack') lines.push(`note paste — ${t.packWaiting(p.page_id, p.pack)}`);
      if (p.source !== 'machine' || p.state !== 'ready_to_paste') continue;
      const problems = Array.isArray(p.paste_check?.problems) ? p.paste_check.problems : [];
      if (typeof p.pasted?.url !== 'string') lines.push(`note paste — ${t.pasteWaiting(p.page_id, p.pack, p.url)}`);
      else if (problems.length) lines.push(`note paste — ${t.pasteFailed(p.page_id, p.pasted.url, problems.join('; '))}`);
    }

    if (!due.some((d) => d.status === 'due')) {
      const held = due.filter((d) => d.status === 'hold').map((d) => d.reason);
      // A nothing-due run keeps one log line: the ask rides on it.
      await appendLog(ws, { stage: 'run', message: [t.nothingDue, ...held, ...(ask ? [ask] : [])].join(' · '), now });
      await releaseLock(ws, { pid: runId });
      lines.push(t.nothingDue);
    } else {
      if (ask) await appendLog(ws, { stage: 'run', message: ask, now });
      // finish reads which stages were due; the lock is replaced whole, never half-written.
      const stages = due.filter((d) => d.status === 'due').map((d) => d.stage);
      await writeJson(ws, LOCK, { pid: runId, startedAt: now.toISOString(), due: stages, ...(writePages ? { write_pages: writePages } : {}) });
    }

    return { runId, busy: false, due, lines };
  } catch (err) {
    // The lock goes with the failed run; a failing release never hides the cause.
    try {
      await releaseLock(ws, { pid: runId });
    } catch {
      // keep the original error
    }
    throw err;
  }
}

// Distinct stages (other than `run`) logged at or after `sinceMs`, in first-appearance order.
export function stagesSince(entries, sinceMs) {
  const seen = [];
  for (const e of entries) {
    const stage = stageKey(e.stage);
    if (stage !== 'run' && e.at.getTime() >= sinceMs && !seen.includes(stage)) seen.push(stage);
  }
  return seen;
}

// A write line that ends the stage for its page or for the run: one naming a PR
// (write.md §End) or a paste pack (paste.mjs), a hold (`<page-id> · hold: <reason>` or `hold: <reason>`) or a
// page dropped on PR_NOTHING (`<page-id> · dropped: <reason>`). A progress note
// is none of these.
export const closesWrite = (message) => isHoldLine(message) || finishedPage(message) !== null;
// A stage-level hold (`hold: <reason>`, no page id) ends the whole stage.
const holdsStage = (message) => /^hold: \S/.test(message ?? '');

export async function runFinish({ site, home, env = {}, now, runId, force = false }) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', {});
  const t = stringsFor(config ?? {});

  let holder = null;
  try {
    holder = await readJson(ws, LOCK, null);
  } catch {
    holder = null;
  }
  if (!holder || holder.pid !== runId) throw runError('RUN_NOT_HOLDER', `seo-machine: ${t.notHolder(runId)}`);

  const startedAt = new Date(holder.startedAt);
  const minutes = Math.max(1, Math.ceil((now.getTime() - startedAt.getTime()) / MIN_MS));
  const entries = parseLog((await readOptional(path.join(ws, 'log.md'))) ?? '');
  const since = floorMinute(startedAt);
  // A lock from a start that recorded no due stages has nothing to wait for. A
  // due write waits for a closing line per page it made due (a lock with no
  // count, one), or for one stage-level hold.
  const writeDue = Array.isArray(holder.due) && holder.due.includes('write');
  const writeLines = entries.filter((e) => e.stage === 'write' && e.at.getTime() >= since).map((e) => e.message);
  const pages = Number.isInteger(holder.write_pages) && holder.write_pages > 0 ? holder.write_pages : 1;
  // One page per page id (the text before the first ` · `): a revision that logs its PR again closes no new page.
  const closed = new Set(writeLines.filter(closesWrite).map((m) => m.split(' · ')[0])).size;
  const writeOpen = writeDue && closed < pages && !writeLines.some(holdsStage);
  if (writeOpen && !force) throw runError('RUN_STAGE_OPEN', `seo-machine: ${t.stageOpen(hhmm(startedAt), closed, pages)}`);
  const stages = stagesSince(entries, since);
  // A stage whose pass changed nothing left its line in the lock (publish's quiet pass):
  // it goes on the run line, so such a run logs one line.
  const quiet = (Array.isArray(holder.quiet) ? holder.quiet : [])
    .filter((q) => typeof q?.stage === 'string' && typeof q?.message === 'string')
    .map((q) => `${q.stage}: ${q.message}`);
  const parts = [...stages, ...quiet];

  const done = parts.length ? parts.join(', ') : t.nothingDone;
  await appendLog(ws, { stage: 'run', message: `${minutes} ${t.minutes} · ${done}${writeOpen ? ' · forced: write open' : ''}`, now });
  await releaseLock(ws, { pid: runId });
  return { minutes, stages };
}

// ─── CLI ───

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { args: { site, run, force }, unknown } = parseFlags(rest, { values: { '--site': 'site', '--run': 'run' }, booleans: { '--force': 'force' } });
  const valid = unknown === undefined && ((command === 'start' && site && !force) || (command === 'finish' && site && run));
  if (!valid) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  const base = { site, home: os.homedir(), env: process.env, now: new Date() };
  try {
    if (command === 'start') {
      const result = await runStart(base);
      process.stdout.write(result.lines.join('\n') + '\n');
      process.exit(result.busy ? 3 : 0);
    }
    await runFinish({ ...base, runId: run, force: force === true });
    process.exit(0);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
