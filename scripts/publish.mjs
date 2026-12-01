// Publish run: takes the machine's pages from pull request to verified-live and
// submitted. For each due machine row in pages.json it checks with read-only git
// (and `gh`, when installed) that the PR reached the default branch, proves the live URL serves that
// page (title, single canonical and first sentence from the merged file, found in
// the raw HTML), then tells Search Console (changed sitemaps, URL Inspection) and
// IndexNow. Submissions are keyed by engine, URL and the merged file's hash in
// .cache/receipts.json, so a repeat run sends nothing new. A page is marked
// indexed only on a URL Inspection PASS that says indexed. The dated report goes
// to reports/ and one line to log.md. An open PR the owner said OK to is merged through
// pr.mjs's mergeApproved when config.merge_by lets the agent merge (references/publish.md);
// the run never pushes anything else and never deploys.
//
// --basic --url <url> [--url <url> …] is the basic path (references/basic.md §4):
// no pages.json and no git. Each named page (at most 25, https on the site's
// origin) must answer 200 with HTML; its body hash keys the receipts, and the
// same Search Console and IndexNow steps run for those pages. The log line says
// what was actually sent, so a sitemap is logged as sent only when it was.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { FETCH_BODY_HARD_MAX_BYTES } from './lib/fetch.mjs';
import { politeFetcher } from './lib/polite.mjs';
import { extractPageFacts, sameUrl } from './lib/audit.mjs';
import { createGscClient, tokenFromAdc, tokenFromRefresh, resolveToken, gscFix, gscLater } from './lib/gsc.mjs';
import { isNetworkError, timeoutSignal } from './lib/net.mjs';
import { resolveWorkspace, readJson, writeJson, writeText, appendLog, credentialsPath, siteHost, writeDatedReport, indexCheckDays, foldIntoRun, RUN_STALE_MS } from './lib/workspace.mjs';
import { isIndexed } from './lib/inspection.mjs';
import { parseFlags } from './lib/args.mjs';
import { ruPlural, enPlural } from './lib/plural.mjs';
import { bindOks, headSeen, laterThan, pullOf, readThread } from './lib/github.mjs';
import { formatDate } from './lib/dates.mjs';
import { agentMerges, mergeApproved, mergeBasic } from './pr.mjs';
import { decode, tagsOf } from './lib/paste.mjs';

const USAGE = 'usage: node scripts/publish.mjs --site <host> [--url <url>]\n       node scripts/publish.mjs --site <host> --basic --url <url> [--url <url> …]\n       node scripts/publish.mjs --site <host> --hosted <page-id> --url <url>';
const BASIC_MAX_URLS = 25;
const DUE = new Set(['pr', 'merged', 'live']);
// Verification attempts, as offsets from the first one: now, after 30 s, at 90 s.
const ATTEMPTS_MS = [0, 30_000, 90_000];
// The comment ids a row remembers: far more than one page's PR collects.
const SEEN_IDS_CAP = 500;
// Passes in a row with a PR thread gh could not read before the report asks for a session.
const THREAD_UNREAD_TELL = 2;
const MAX_SITEMAPS = 3;
const SENTENCE_MAX = 200;
const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
const DAY_MS = 24 * 60 * 60 * 1000;

const STRINGS = {
  ru: {
    title: 'публикация',
    quiet: 'ничего не изменилось — отчёт не записан',
    notSubmitted: (url, reasons, days) => `${url} не отправлена в поиск: ${reasons}; пробую снова раз в ${days} дн.`,
    happened: 'Что произошло',
    propose: 'Что предлагаю',
    need: 'Что нужно от тебя',
    proposeNone: 'пока ничего',
    proposeDeploy: (url, missing) => `проверить деплой и маршрут ${url} — нет: ${missing}`,
    needNone: 'ничего не нужно',
    error: (m) => `ошибка — ${m}`,
    threadUnread: (pr) => `не могу прочитать комментарии в ${pr} несколько запусков подряд, поэтому не мержу его: открой сессию с агентом и скажи «проверь доступ gh к ${pr}»`,
    counts: ['проверено', 'смержено', 'на сайте', 'отправлено сейчас', 'в индексе', 'ждут merge'],
    // With merge_by agent an open PR waits for the owner's «ок», or, once it has one, for its checks.
    countsAgent: 'ждут «ок» или проверок',
    // «Что произошло» as a sentence: what moved this pass, then what still waits for a merge.
    sentence: {
      merged: (n) => `${n} ${ruPlural(n, 'страница смержена', 'страницы смержены', 'страниц смержены')}`,
      live: (n) => `${n} ${ruPlural(n, 'страница вышла', 'страницы вышли', 'страниц вышли')} на сайт`,
      submitted: (n) => `${n} ${ruPlural(n, 'страница отправлена', 'страницы отправлены', 'страниц отправлено')} в поиск`,
      indexed: (n) => `${n} ${ruPlural(n, 'страница попала', 'страницы попали', 'страниц попали')} в индекс`,
      comments: (n) => `в ${n} PR новые комментарии`,
      nothing: 'новостей нет',
      waiting: (n) => `${n} ${ruPlural(n, 'страница ждёт', 'страницы ждут', 'страниц ждут')} merge`,
      waitingOk: (n) => `${n} ${ruPlural(n, 'страница ждёт', 'страницы ждут', 'страниц ждут')} твоего «ок»`,
      waitingChecks: (n) => `${n} ${ruPlural(n, 'страница ждёт', 'страницы ждут', 'страниц ждут')} проверок`,
      agentMerged: (pr, date, by) => `смержил ${pr} ${date} по «ок» ${by === 'session' ? 'в сессии' : `от ${by}`}`,
    },
    // The merge after the owner's OK: needs (they wait for a person) and the machine's own next steps.
    merge: {
      stale: (pr) => `${pr} изменился после «ок»: прочитай страницу ещё раз и напиши «ок» в PR, и я смержу его сам`,
      new_version: (pr) => `вижу новую версию ${pr}: прочитай её и напиши «ок» в PR, и я смержу его сам`,
      red: (pr) => `проверки в ${pr} не прошли, поэтому я его не мержу: открой сессию с агентом и скажи «разбери проверки в ${pr}»`,
      conflict: (pr) => `${pr} конфликтует с основной веткой: открой сессию с агентом и скажи «разбери конфликт в ${pr}»`,
      failed: (pr) => `GitHub не дал смержить ${pr}: открой сессию с агентом и скажи «разберись, почему ${pr} не мержится»`,
      notReady: (pr) => `${pr} помечен «Пока не мержи»: смержу его, когда причина уйдёт`,
      draft: (pr) => `${pr} ещё черновик: смержу его, когда он выйдет из черновика`,
      rebuild: (pr) => `обновлю ${pr} от основной ветки и пересоберу блог, потом смержу`,
      updated: (pr) => `${pr} обновлён от основной ветки; смержу, когда пройдут проверки`,
      changes_requested: (pr) => `ревью в ${pr} всё ещё просит правок, поэтому я его не мержу: смержу, когда автор ревью одобрит PR или ревью снимут`,
      blocked: (pr) => `GitHub не даёт смержить ${pr}: правила ветки требуют ревью или проверку, которых у него нет. Открой сессию с агентом и скажи «разберись, почему ${pr} заблокирован»`,
    },
    pages: 'Страницы',
    columns: ['Страница', 'Состояние', 'Что произошло'],
    state: {
      pr: 'ждёт merge',
      prOk: 'ждёт твоего «ок»',
      prChecks: 'ждёт проверок',
      merged: 'смержено, на сайте ещё не проверено',
      mergedMissing: (missing) => `смержено, на сайте ещё нет — ${missing}`,
      live: (date) => (date ? `отправлено ${date}, ещё не в индексе` : 'отправлено, ещё не в индексе'),
      liveNotSubmitted: (reasons) => `на сайте, не отправлено — ${reasons}`,
      liveUnreadable: 'на сайте, отправка не проверена — смерженный файл не читается',
      indexed: (date) => `в индексе с ${date}`,
    },
    reasons: {
      gscNotConnected: 'Search Console не подключён',
      notInSitemap: 'нет в sitemap',
      noKey: 'нет ключа IndexNow',
      keyFile: 'ключ IndexNow не найден на сайте',
      status: (status) => `IndexNow ${status}`,
      network: 'IndexNow: сеть',
      productPings: 'IndexNow делает продукт',
    },
    // What the live check did not find, in words; `status` carries the answer's code.
    missing: {
      status: (code) => (code ? `ответ ${code}` : 'нет ответа'),
      title: 'заголовок',
      canonical: 'canonical-ссылка',
      sentence: 'первое предложение',
      file: 'файл не читается в репозитории',
    },
    noHead: (url) => `${url}: у PR нет head — не могу понять, смержен ли он`,
    unreadable: (url, file, commit) => `${url}: не читается ${file} в ${commit} — проверить репозиторий`,
    prClosed: (pr) => `PR ${pr} закрыт без merge — убрать страницу из плана?`,
    prClosedReason: (pr, author, text) => `PR ${pr} закрыт без merge, последний комментарий ${author}: «${text}». Убрать страницу из плана?`,
    proposeRevision: (pr) => `поправлю страницу по комментариям в PR ${pr} и отвечу там`,
    indexNowNetwork: (m) => `IndexNow: сеть — ${m}`,
    events: { comments: (n) => `${n} ${ruPlural(n, 'новый комментарий', 'новых комментария', 'новых комментариев')} в PR`, merged: 'смержено', live: 'на сайте', submitted: 'отправлено', inspected: 'проверено в Search Console', indexed: 'в индексе', surfaceConfirmed: 'surface.md подтверждён' },
    hosted: {
      notReady: (page, state) => (state === 'pack'
        ? `${page}: пакет ещё ждёт «ок» владельца, без «ок» страницу не проверяю (pr.mjs approve)`
        : `${page}: в pages.json нет страницы, готовой к вставке (ready_to_paste)`),
      page: (problem) => `страница ${problem}`,
      noTitle: (title) => `в title страницы нет «${title}»`,
      otherCanonical: (url) => `страница называет своим другой адрес: ${url}`,
      manyCanonicals: (n) => `на странице ${n} canonical, нужен один`,
      noH1: (h1) => `на странице нет заголовка «${h1}»`,
      noindex: 'страница закрыта от поиска (noindex)',
      noCanonical: (url) => `canonical на странице нет: поиск выберет адрес сам; если платформа позволяет, поставь canonical ${url}`,
      live: (page, url, sent) => `${page} · на сайте ${url} · ${sent}`,
      notLive: (page, url, problems) => `${page} · ещё не прошла проверку на ${url}: ${problems}`,
      sent: 'отправлена в поиск',
      notSent: (why) => `в поиск не отправлена: ${why}`,
      happened: (h1, url, sent) => `страница «${h1}» на сайте, ${url}; ${sent}`,
      nothingLive: 'ни одна страница не прошла проверку',
    },
    basic: {
      mode: 'базовый',
      // The recorded basic PR (basic.json): open, merged in this pass, checked after the deploy.
      prOpen: (pr) => `${pr} ещё не смержен: страницы отправлю в поиск после merge и деплоя`,
      afterMerge: 'страницы проверю и отправлю в поиск после деплоя',
      ownerMerged: (pr, date) => `${pr} смержен ${date}`,
      revise: (pr) => `в ${pr} просят поправить: открой сессию с агентом и скажи «поправь PR»`,
      unrecorded: (pr) => `${pr} изменился после того, как сессия его записала, поэтому твоё «ок» к новой версии пока не относится: открой сессию с агентом и скажи «покажи, что изменилось в ${pr}», агент запишет новую версию, покажет её тебе и спросит «ок»`,
      closed: (pr) => `${pr} закрыт без merge, страницы остались как были: открой сессию с агентом и скажи, что не подошло`,
      deployWait: (url) => `шаг 4 ждёт — деплой после merge PR ${url}`,
      verified: (pr) => `${pr} смержен, страницы отвечают 200`,
      counts: (n, ok) => `страниц ${n} · отвечают 200 ${ok}`,
      problem: {
        status: (code) => `отвечает ${code} вместо 200`,
        notHtml: (type) => `отдаёт не HTML: ${type ?? 'тип не указан'}`,
        redirect: (to) => `переадресует на ${to}`,
        network: 'не отвечает: ошибка сети',
        timeout: 'не ответил вовремя',
        limit: 'слишком много переадресаций',
        rateLimited: 'сайт временно ограничил запросы, повторю на следующем запуске',
        refused: 'адрес закрыт правилами загрузки',
      },
      inspectError: (code) => `проверка Search Console: ошибка ${code}`,
      checkUrl: (url, problem) => `проверить ${url} — ${problem}`,
      indexed: (date) => `в индексе по проверке ${date}`,
      sitemapSent: (list) => `sitemap отправлен: ${list.join(', ')}`,
      sitemapNot: (why) => `sitemap не отправлен — ${why}`,
      sitemapWhy: {
        unchanged: 'без изменений',
        none: 'в robots.txt нет sitemap',
        unreadable: (list) => `не загружается ${list.join(', ')}`,
        before: 'страницы уже отправлены',
        nothingLive: 'нет страниц с ответом 200',
      },
      // The basic report goes to the site's owner: IndexNow in plain words.
      indexNowSent: (n) => `быстрая отправка в поиск — отправлено ${n}`,
      indexNowNot: (why) => `быстрая отправка в поиск не сделана — ${why}`,
      indexNowReasons: {
        noKey: 'на сайте нет файла-ключа',
        keyFile: 'файл-ключ не найден на сайте',
        status: (status) => `поиск ответил ${status}`,
        network: 'ошибка сети',
        productPings: 'сайт отправляет страницы сам',
      },
      indexNowWhy: { sent_before: 'страницы уже отправлены' },
      inspected: (n) => `проверено в Search Console ${n}`,
      indexedCount: (n) => `в индексе ${n}`,
      needGsc: 'подключить Search Console (references/connect.md), чтобы отправить sitemap и читать проверку страниц',
    },
    badArgs: {
      noUrl: '--basic нужен хотя бы один --url',
      tooMany: (n, max) => `--basic принимает не больше ${max} --url, дано ${n}`,
      offOrigin: (url, origin) => `${url}: не https-адрес на ${origin}`,
      userinfo: (url) => `${url}: адрес с именем пользователя или паролем не принимаю, уберите их`,
      machine: '--basic не совмещается с проверкой машинных страниц: страницы задаёт только --url',
      severalUrls: 'несколько --url — только вместе с --basic',
      hostedRepo: '--hosted — для сайта без репозитория, а в config.json указан repo',
      hostedUrl: '--hosted <page-id> и --url <адрес страницы> идут вместе',
    },
  },
  en: {
    title: 'publish',
    quiet: 'nothing changed — no report written',
    notSubmitted: (url, reasons, days) => `${url} is not submitted to search engines: ${reasons}; I try again every ${days} days`,
    happened: 'What happened',
    propose: 'What I propose',
    need: 'What I need from you',
    proposeNone: 'nothing yet',
    proposeDeploy: (url, missing) => `check the deploy and route of ${url} — missing: ${missing}`,
    needNone: 'nothing',
    error: (m) => `error — ${m}`,
    threadUnread: (pr) => `I cannot read the comments on ${pr} for several runs in a row, so I do not merge it: open a session with the agent and say “check gh access to ${pr}”`,
    counts: ['checked', 'merged', 'live', 'submitted now', 'indexed', 'waiting for merge'],
    countsAgent: 'waiting for an OK or checks',
    sentence: {
      merged: (n) => `${n} ${enPlural(n, 'page', 'pages')} merged`,
      live: (n) => `${n} ${enPlural(n, 'page', 'pages')} went live`,
      submitted: (n) => `${n} ${enPlural(n, 'page', 'pages')} submitted to search engines`,
      indexed: (n) => `${n} ${enPlural(n, 'page', 'pages')} indexed`,
      comments: (n) => `new comments on ${n} ${enPlural(n, 'PR', 'PRs')}`,
      nothing: 'nothing new',
      waiting: (n) => `${n} ${enPlural(n, 'page waits', 'pages wait')} for a merge`,
      waitingOk: (n) => `${n} ${enPlural(n, 'page waits', 'pages wait')} for your OK`,
      waitingChecks: (n) => `${n} ${enPlural(n, 'page waits', 'pages wait')} for checks`,
      agentMerged: (pr, date, by) => `merged ${pr} on ${date} after the OK ${by === 'session' ? 'in a session' : `from ${by}`}`,
    },
    merge: {
      stale: (pr) => `${pr} changed after the OK: read the page again and write “ok” in the PR, and I merge it myself`,
      new_version: (pr) => `I see a new version of ${pr}: read it and write “ok” in the PR, and I merge it myself`,
      red: (pr) => `the checks on ${pr} failed, so I do not merge it: open a session with the agent and say “look into the checks on ${pr}”`,
      conflict: (pr) => `${pr} conflicts with the main branch: open a session with the agent and say “resolve the conflict in ${pr}”`,
      failed: (pr) => `GitHub did not let me merge ${pr}: open a session with the agent and say “find out why ${pr} does not merge”`,
      notReady: (pr) => `${pr} is marked “Do not merge yet”: I merge it once the reason is gone`,
      draft: (pr) => `${pr} is still a draft: I merge it once it is out of draft`,
      rebuild: (pr) => `I bring ${pr} up to date with the main branch and rebuild the blog, then merge it`,
      updated: (pr) => `${pr} is now up to date with the main branch; I merge it once its checks pass`,
      changes_requested: (pr) => `a review on ${pr} still asks for changes, so I do not merge it: I merge it once the reviewer approves the PR or the review is dismissed`,
      blocked: (pr) => `GitHub does not let me merge ${pr}: the branch rules require a review or a check it does not have. Open a session with the agent and say “find out why ${pr} is blocked”`,
    },
    pages: 'Pages',
    columns: ['Page', 'State', 'What happened'],
    state: {
      pr: 'waiting for merge',
      prOk: 'waiting for your OK',
      prChecks: 'waiting for checks',
      merged: 'merged, not verified on the site yet',
      mergedMissing: (missing) => `merged, not on the site yet — ${missing}`,
      live: (date) => (date ? `submitted ${date}, not indexed yet` : 'submitted, not indexed yet'),
      liveNotSubmitted: (reasons) => `live, not submitted — ${reasons}`,
      liveUnreadable: 'live, submission not checked — merged file unreadable',
      indexed: (date) => `indexed since ${date}`,
    },
    reasons: {
      gscNotConnected: 'Search Console not connected',
      notInSitemap: 'not in a sitemap',
      noKey: 'no IndexNow key',
      keyFile: 'IndexNow key file not found',
      status: (status) => `IndexNow ${status}`,
      network: 'IndexNow: network',
      productPings: 'IndexNow is done by the product',
    },
    missing: {
      status: (code) => (code ? `answered ${code}` : 'no answer'),
      title: 'title',
      canonical: 'canonical link',
      sentence: 'first sentence',
      file: 'file unreadable in the repo',
    },
    noHead: (url) => `${url}: the PR has no head commit — cannot tell whether it merged`,
    unreadable: (url, file, commit) => `${url}: cannot read ${file} at ${commit} — check the repo`,
    prClosed: (pr) => `PR ${pr} was closed without merge — drop the page from the plan?`,
    prClosedReason: (pr, author, text) => `PR ${pr} was closed without merge; the last comment, by ${author}: “${text}”. Drop the page from the plan?`,
    proposeRevision: (pr) => `revise the page from the comments on PR ${pr} and answer there`,
    indexNowNetwork: (m) => `IndexNow: network — ${m}`,
    events: { comments: (n) => `${n} new ${enPlural(n, 'comment', 'comments')} on the PR`, merged: 'merged', live: 'live', submitted: 'submitted', inspected: 'inspected', indexed: 'indexed', surfaceConfirmed: 'surface.md confirmed' },
    hosted: {
      notReady: (page, state) => (state === 'pack'
        ? `${page}: its pack still waits for the owner's «ok»; without it the page is not checked (pr.mjs approve)`
        : `${page}: pages.json has no page ready to paste (ready_to_paste) by that id`),
      page: (problem) => `the page ${problem}`,
      noTitle: (title) => `the page's title lacks «${title}»`,
      otherCanonical: (url) => `the page names another address as its own: ${url}`,
      manyCanonicals: (n) => `the page has ${n} canonicals, it needs one`,
      noH1: (h1) => `the page has no heading «${h1}»`,
      noindex: 'the page is closed to search (noindex)',
      noCanonical: (url) => `the page has no canonical: search picks the address itself; where the platform allows it, set the canonical to ${url}`,
      live: (page, url, sent) => `${page} · live at ${url} · ${sent}`,
      notLive: (page, url, problems) => `${page} · has not passed its check at ${url}: ${problems}`,
      sent: 'submitted to search',
      notSent: (why) => `not submitted to search: ${why}`,
      happened: (h1, url, sent) => `the page «${h1}» is live at ${url}; ${sent}`,
      nothingLive: 'no page passed its check',
    },
    basic: {
      mode: 'basic',
      prOpen: (pr) => `${pr} is not merged yet: I submit the pages after the merge and the deploy`,
      afterMerge: 'I check the pages and submit them after the deploy',
      ownerMerged: (pr, date) => `${pr} merged on ${date}`,
      revise: (pr) => `${pr} asks for changes: open a session with the agent and say “fix the PR”`,
      unrecorded: (pr) => `${pr} changed after the session recorded it, so your “ok” does not cover the new version yet: open a session with the agent and say “show me what changed in ${pr}”; the agent records the new version, shows it to you and asks for an “ok”`,
      closed: (pr) => `${pr} was closed without a merge and the pages stay as they were: open a session with the agent and say what did not fit`,
      deployWait: (url) => `step 4 waiting — the deploy after the merge of PR ${url}`,
      verified: (pr) => `${pr} merged, the pages answer 200`,
      counts: (n, ok) => `pages ${n} · answering 200 ${ok}`,
      problem: {
        status: (code) => `answers ${code} instead of 200`,
        notHtml: (type) => `serves no HTML: ${type ?? 'no content type'}`,
        redirect: (to) => `redirects to ${to}`,
        network: 'no answer: network error',
        timeout: 'did not answer in time',
        limit: 'too many redirects',
        rateLimited: 'the site limited requests for a while; I will try again on the next run',
        refused: 'the address is blocked by the fetch rules',
      },
      inspectError: (code) => `Search Console inspection: error ${code}`,
      checkUrl: (url, problem) => `check ${url} — ${problem}`,
      indexed: (date) => `indexed per inspection on ${date}`,
      sitemapSent: (list) => `sitemap submitted: ${list.join(', ')}`,
      sitemapNot: (why) => `sitemap not submitted — ${why}`,
      sitemapWhy: {
        unchanged: 'unchanged',
        none: 'robots.txt names no sitemap',
        unreadable: (list) => `cannot load ${list.join(', ')}`,
        before: 'the pages were sent before',
        nothingLive: 'no page answered 200',
      },
      indexNowSent: (n) => `quick submission to search engines — sent ${n}`,
      indexNowNot: (why) => `quick submission to search engines not sent — ${why}`,
      indexNowReasons: {
        noKey: 'the site has no key file',
        keyFile: 'the key file is not on the site',
        status: (status) => `the search engine answered ${status}`,
        network: 'network error',
        productPings: 'the site sends its pages itself',
      },
      indexNowWhy: { sent_before: 'the pages were sent before' },
      inspected: (n) => `inspected in Search Console ${n}`,
      indexedCount: (n) => `indexed ${n}`,
      needGsc: 'connect Search Console (references/connect.md) so the sitemap can be submitted and the pages inspected',
    },
    badArgs: {
      noUrl: '--basic needs at least one --url',
      tooMany: (n, max) => `--basic takes at most ${max} --url, got ${n}`,
      offOrigin: (url, origin) => `${url}: not an https address on ${origin}`,
      userinfo: (url) => `${url}: an address with a user name or password is refused; drop them`,
      machine: '--basic does not combine with the machine-page check: --url names its pages',
      severalUrls: 'several --url need --basic',
      hostedRepo: '--hosted is for a site with no repo, and config.json names a repo',
      hostedUrl: '--hosted <page-id> and --url <the page address> go together',
    },
  },
};

function publishError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const execFileAsync = promisify(execFile);
const defaultExec = (cmd, args) => execFileAsync(cmd, args, { maxBuffer: 16 * 1024 * 1024 });
const isOk = (res) => res.outcome === 'ok' && res.status >= 200 && res.status < 300;
// A comment as one line for a report or a need, at most 300 characters.
const oneLine = (text) => {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
};
// `#41` for a github.com PR URL, else the URL.
const prLabel = (url) => {
  const pull = pullOf(url);
  return pull ? `#${pull.number}` : url;
};
const firstStderrLine = (err) =>
  String(err?.stderr || err?.message || '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';

// ─── Fingerprint of the merged Markdown file ───

function stripMarkdown(text) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(\*|_)(.+?)\1/g, '$2');
}

// A YAML scalar title: single-quoted doubles its quotes, double-quoted escapes with a backslash.
function yamlScalar(raw) {
  if (/^'.*'$/.test(raw)) return raw.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/.test(raw)) return raw.slice(1, -1).replace(/\\(.)/g, '$1');
  return raw;
}

// title: frontmatter `title` (unquoted), else the first `# ` heading; sentence:
// the first sentence of the first body paragraph, Markdown marks removed.
export function fingerprint(markdown, url) {
  let body = markdown.replace(/\r\n?/g, '\n');
  let title = null;
  const frontmatter = body.match(/^---\n([\s\S]*?)\n---\n?/);
  if (frontmatter) {
    body = body.slice(frontmatter[0].length);
    const line = frontmatter[1].match(/^title:\s*(.+)$/m);
    if (line) title = yamlScalar(line[1].trim());
  }
  if (!title) title = body.match(/^# (.+)$/m)?.[1].trim() ?? null;

  const blocks = body.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const paragraph = blocks.find((b) => !/^(#|```|>|[-*+] |\d+\. |!\[|<|import |export )/.test(b)) ?? '';
  const text = stripMarkdown(paragraph.replace(/\n/g, ' ')).replace(/\s+/g, ' ').trim();
  const sentence = (text.match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] ?? text).slice(0, SENTENCE_MAX);
  return { title, sentence, canonical: url };
}

// ─── Live HTML matching ───

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// Typography a site renderer adds (curly quotes, dashes, ellipses, odd spaces)
// is folded to plain ASCII on both sides, so it never decides a match.
const fold = (text) => text
  .replace(/[’‘‚‛′]/g, "'")
  .replace(/[“”„‟″«»]/g, '"')
  .replace(/[–—―−]|-{2,3}/g, '-')
  .replace(/…/g, '...')
  .replace(/[\u00a0\u202f\u2009]/g, ' ');

const normalize = (text) => fold(decodeEntities(text)).replace(/\s+/g, ' ').trim();
const stripTags = (html) => html.replace(/<[^>]*>/g, '');

function elementTexts(html, name) {
  const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'gi');
  return [...html.matchAll(re)].map((m) => normalize(stripTags(m[1])));
}

// What the fetched page lacks, in the order status, title, canonical, sentence.
function missingParts(res, fp) {
  if (!isOk(res)) return ['status'];
  const html = res.body;
  const missing = [];
  const title = fp.title ? normalize(fp.title) : '';
  const headings = [...elementTexts(html, 'title'), ...elementTexts(html, 'h1')];
  if (!title || !headings.some((text) => text.includes(title))) missing.push('title');
  const canonicals = extractPageFacts(html).canonicals;
  if (!(canonicals.length === 1 && sameUrl(canonicals[0], fp.canonical))) missing.push('canonical');
  const text = normalize(stripTags(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')));
  if (!fp.sentence || !text.includes(normalize(fp.sentence))) missing.push('sentence');
  return missing;
}

// ─── Receipts cache ───

async function readReceipts(ws) {
  try {
    return await readJson(path.join(ws, '.cache'), 'receipts.json', {});
  } catch (err) {
    // A corrupt cache only costs a repeated, harmless submission.
    if (err.code === 'WS_BAD_JSON') return {};
    throw err;
  }
}

function sitemapsFromRobots(robotsTxt, origin) {
  const named = [];
  for (const line of (robotsTxt ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
    if (!m) continue;
    let url;
    try {
      url = new URL(m[1]);
    } catch {
      continue;
    }
    if (url.origin === origin && !named.includes(url.href)) named.push(url.href);
  }
  return named.slice(0, MAX_SITEMAPS);
}

// Whether a fetched sitemap covers `url`: it lists it in a <loc>, or it is a
// sitemap index (Search Console reads the child sitemaps itself).
function sitemapCovers(body, url) {
  if (body.includes('<sitemapindex')) return true;
  return [...body.matchAll(/<loc>\s*([^<]*?)\s*<\/loc>/g)].some((m) => decodeEntities(m[1]) === url);
}

// ─── Submission (section 3), shared by machine pages and the basic path ───
//
// Each item is { url, hash, receipts, reasons }: `hash` keys the receipts in
// .cache/receipts.json, `receipts` and `reasons` are filled in place.

const receiptKey = (engine, it) => `${engine}|${it.url}|${it.hash}`;

// A Search Console client through the same token tiers as track, or null when not connected
// (`"gsc": "later"` tries no tier).
async function gscClient({ host, home, config, exec, fetch, apiBase, tokenUrl, sleep }) {
  if (gscLater(config)) return null;
  const credsPath = await credentialsPath({ site: host, home });
  const auth = await resolveToken([
    { name: 'adc', get: () => tokenFromAdc({ exec }) },
    { name: 'oauth', get: () => tokenFromRefresh({ credsPath, fetch, tokenUrl, site: host }) },
  ]);
  if (auth.tier === 'none') return null;
  return createGscClient({
    siteUrl: config.gsc?.property ?? `sc-domain:${host}`,
    getToken: auth.getToken,
    fetch,
    apiBase,
    quotaProject: config.gsc?.quota_project,
    sleep,
  });
}

function markGscNotConnected(items, t) {
  for (const it of items) {
    it.receipts.gsc = 'not_connected';
    it.reasons.gsc = t.reasons.gscNotConnected;
  }
}

// Up to three on-origin sitemaps named in robots.txt, submitted when their content
// changed; an item counts as sent to Search Console once a sitemap lists it.
// Returns { checked, named, submitted, unreadable, limited }: `checked` is false when
// every item was already sent and robots.txt was not read; `limited` when the site
// limited requests before the sitemaps were read. Reads go through the run's `net`.
async function submitSitemaps({ client, items, cache, policy, origin, net, at, t }) {
  const unsent = items.filter((it) => !(receiptKey('gsc', it) in cache));
  const out = { checked: false, named: [], submitted: [], unreadable: [], limited: false };
  if (!unsent.length) return out;
  out.checked = true;
  const robots = await net.robots(policy);
  out.limited = robots.code === 'RATE_LIMITED';
  out.named = sitemapsFromRobots(robots.outcome === 'ok' ? robots.robots_txt : null, origin);
  for (const sitemap of out.named) {
    const res = await net.fetch(sitemap, { ...policy, max_body_bytes: FETCH_BODY_HARD_MAX_BYTES });
    if (res.code === 'RATE_LIMITED') {
      out.limited = true;
      break;
    }
    if (!isOk(res)) {
      out.unreadable.push(sitemap);
      continue;
    }
    const hash = sha256(res.body);
    // Unchanged since an earlier submission: not sent again, but it
    // still covers the pages it lists.
    if (cache[`sitemap|${sitemap}`] !== hash) {
      await client.submitSitemap(sitemap);
      cache[`sitemap|${sitemap}`] = hash;
      out.submitted.push(sitemap);
    }
    for (const it of unsent) {
      if (!sitemapCovers(res.body, it.url)) continue;
      if (it.receipts.gsc_sitemap?.at !== at) it.receipts.gsc_sitemap = { at, sitemap, hash };
      cache[receiptKey('gsc', it)] = at;
    }
  }
  const why = out.limited ? t.basic.problem.rateLimited : t.reasons.notInSitemap;
  for (const it of unsent) if (!(receiptKey('gsc', it) in cache)) it.reasons.gsc = why;
  return out;
}

// An inspection error that belongs to one page (a 4xx such as 403 for a URL outside the
// property), not to the run: the network, a rate limit (429), auth (401) and 5xx after
// the client's retries stop the run as before.
// A quota-project 403 (GSC_QUOTA_PROJECT) belongs to the run; a no-access one about
// an inspected URL (GSC_NO_ACCESS) belongs to that page.
const isPageInspectionError = (code) => code === 'GSC_NO_ACCESS' || (/^GSC_HTTP_4\d\d$/.test(code) && !['GSC_HTTP_401', 'GSC_HTTP_429'].includes(code));

// The need line for a Search Console error: its fix in plain words when it has one, else the code.
function gscNeed(code, { t, config, host }) {
  return gscFix(code, { locale: config.ui_locale, property: config.gsc?.property ?? `sc-domain:${host}` }) ?? t.error(code);
}

// One URL Inspection read per item; `onIndexed` runs for each one Search Console says is
// indexed. With `onPageError` a page-level error is recorded on that item and the loop goes
// on; without it (the machine flow) any error ends the inspection for the run.
async function inspectUrls({ client, items, at, onIndexed, onPageError }) {
  for (const it of items) {
    let r;
    try {
      r = await client.inspectUrl(it.url);
    } catch (err) {
      if (!onPageError || !isPageInspectionError(String(err.code))) throw err;
      it.receipts.inspection = { at, error: err.code };
      onPageError(it, err.code);
      continue;
    }
    it.receipts.inspection = {
      at, verdict: r.verdict, coverageState: r.coverageState, indexingState: r.indexingState, lastCrawlTime: r.lastCrawlTime,
    };
    if (isIndexed(r)) onIndexed(it);
  }
}

// IndexNow: one POST for every item not yet accepted at this version, so a
// failed ping is sent again on the next run. Skipped when the product already
// pings; needs the key file live. Returns { sent, accepted, skipped, networkError }:
// `sent` the URLs posted, `accepted` how many IndexNow took (2xx), `skipped` the
// reason nothing was posted, `networkError` the message of a failed POST.
async function pingIndexNow({ items, cache, config, ws, origin, policy, net, fetch, indexNowEndpoint, at, t, retryMs = null, words = t.reasons }) {
  // A corrupt inventory.json says nothing about the product's own pings: read it as empty.
  const inventory = await readJson(ws, 'inventory.json', {}).catch((err) => {
    if (err.code === 'WS_BAD_JSON') return {};
    throw err;
  });
  const key = config.indexnow?.key;
  // A POST IndexNow refused (a non-2xx answer) is sent again only `retryMs` after it.
  const refusedLately = (it) => {
    const r = it.receipts.indexnow;
    return retryMs !== null && Number.isInteger(r?.status) && !(r.status >= 200 && r.status < 300)
      && Date.parse(at) - Date.parse(r.at) < retryMs;
  };
  const todo = items.filter((it) => !(receiptKey('indexnow', it) in cache));
  const out = { sent: [], accepted: 0, skipped: null, networkError: null };
  if (config.indexnow?.product_pings === true || inventory?.stack?.indexnow === true) {
    for (const it of todo) {
      it.receipts.indexnow = { skipped: 'product_pings' };
      it.reasons.indexnow = words.productPings;
    }
    out.skipped = 'product_pings';
    return out;
  }
  if (!key) {
    for (const it of todo) it.reasons.indexnow = words.noKey;
    out.skipped = 'no_key';
    return out;
  }
  if (!todo.length) {
    out.skipped = 'sent_before';
    return out;
  }
  const keyLocation = `${origin}/${key}.txt`;
  const keyFile = await net.fetch(keyLocation, policy);
  if (keyFile.code === 'RATE_LIMITED') {
    for (const it of todo) it.reasons.indexnow = t.basic.problem.rateLimited;
    out.skipped = 'rate_limited';
    return out;
  }
  if (!isOk(keyFile) || keyFile.body.trim() !== key) {
    for (const it of todo) {
      it.receipts.indexnow = { error: 'key_file' };
      it.reasons.indexnow = words.keyFile;
    }
    out.skipped = 'key_file';
    return out;
  }
  const waiting = todo.filter(refusedLately);
  for (const it of waiting) it.reasons.indexnow = words.status(it.receipts.indexnow.status);
  const post = todo.filter((it) => !waiting.includes(it));
  if (!post.length) {
    out.skipped = 'refused_lately';
    return out;
  }
  let res;
  try {
    res = await fetch(indexNowEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: new URL(origin).hostname, key, keyLocation, urlList: post.map((it) => it.url) }),
      signal: timeoutSignal(),
    });
    await res.text().catch(() => {});
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    out.networkError = err.message;
  }
  out.sent = post.map((it) => it.url);
  for (const it of post) {
    if (!res) {
      it.receipts.indexnow = { at, error: 'network' };
      it.reasons.indexnow = words.network;
      continue;
    }
    it.receipts.indexnow = { at, status: res.status };
    if (res.ok) {
      cache[receiptKey('indexnow', it)] = at;
      out.accepted += 1;
    } else {
      it.reasons.indexnow = words.status(res.status);
    }
  }
  return out;
}

// ─── Run ───

// The scaffold recipes write surface.md with `status: scaffold <name>`: the surface exists
// only in the scaffold PR, which carries the first page. When a machine PR merges, that PR
// has merged, so the status becomes `confirmed`; detect then leaves the file alone. Any
// other status, and a surface.md that is not a plain file (a symlink), is left as it is.
// true when the file changed.
async function confirmScaffoldSurface(ws) {
  const file = path.join(ws, 'surface.md');
  if (!(await lstat(file).catch(() => null))?.isFile()) return false;
  const text = await readFile(file, 'utf8').catch(() => null);
  const head = text?.match(/^---\r?\n(?:(?!---\r?\n)[^\n]*\n)*?status:[ \t]*scaffold[ \t]+[a-z-]+[ \t]*(\r?\n)/);
  if (!head) return false;
  const line = head[0].lastIndexOf('status:');
  await writeText(ws, 'surface.md', `${text.slice(0, line)}status: confirmed${head[1]}${text.slice(head[0].length)}`);
  return true;
}

export async function runPublish({
  site, home, env = {}, now, url,
  exec = defaultExec, fetch = globalThis.fetch, apiBase, tokenUrl,
  seams = {}, sleep = defaultSleep, indexNowEndpoint = INDEXNOW_ENDPOINT,
  basic = false, urls, hosted, clock = () => new Date(),
}) {
  const host = siteHost(site);
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw publishError('PUBLISH_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  const t = STRINGS[config.ui_locale ?? 'en'] ?? STRINGS.en;
  const uiLocale = STRINGS[config.ui_locale] ? config.ui_locale : 'en';
  if (basic) {
    if (url !== undefined) throw publishError('PUBLISH_BAD_ARGS', `seo-machine: ${t.badArgs.machine}`);
    return runBasic({ host, ws, config, t, locale: STRINGS[config.ui_locale] ? config.ui_locale : 'en', now, clock, urls, home, exec, fetch, apiBase, tokenUrl, seams, sleep, indexNowEndpoint });
  }
  if (urls !== undefined) throw publishError('PUBLISH_BAD_ARGS', `seo-machine: ${t.badArgs.severalUrls}`);
  // A site with no repo by design (detect --no-repo): its pages are paste packs the owner pastes.
  const noRepoByDesign = !config.repo && (await readJson(ws, 'inventory.json', null).catch(() => null))?.no_repo === true;
  if (hosted !== undefined || noRepoByDesign) {
    if (config.repo) throw publishError('PUBLISH_BAD_ARGS', `seo-machine: ${t.badArgs.hostedRepo}`);
    if ((hosted === undefined) !== (url === undefined)) throw publishError('PUBLISH_BAD_ARGS', `seo-machine: ${t.badArgs.hostedUrl}`);
    return runHosted({ host, ws, config, t, locale: uiLocale, now, page: hosted, url, home, exec, fetch, apiBase, tokenUrl, seams, sleep, indexNowEndpoint });
  }
  if (!config.repo) throw publishError('PUBLISH_NO_REPO', 'seo-machine: config.json has no repo (the product repo path)');

  const at = now.toISOString();
  const origin = (config.origin ?? `https://${host}`).replace(/\/+$/, '');
  const branch = config.default_branch ?? 'main';
  const days = indexCheckDays(config);
  const git = (args) => exec('git', ['-C', config.repo, ...args]);
  const policy = { production_origin: origin, allowed_path_prefixes: ['/'] };

  const doc = await readJson(ws, 'pages.json', { pages: [] });
  const rows = doc.pages;
  const work = rows
    .map((row, i) => ({ i, row: structuredClone(row), happened: [] }))
    .filter(({ row }) => row.source === 'machine' && DUE.has(row.state) && (!url || row.url === url));
  const counts = { checked: work.length, merged: 0, live: 0, submitted: 0, indexed: 0, waiting: 0 };
  const needs = [];
  // Proposals known before the live check: the revisions a PR comment asked for.
  const proposalsBefore = [];
  let status = 'ok';
  let cache = {};
  const keyOf = (engine, w) => `${engine}|${w.row.url}|${w.hash}`;
  const isSubmitted = (w) => keyOf('gsc', w) in cache || keyOf('indexnow', w) in cache;
  // The day a submitted row was first sent at this version, for «отправлено <дата>».
  const sentOn = (w) => [cache[keyOf('gsc', w)], cache[keyOf('indexnow', w)]].filter((v) => typeof v === 'string').sort()[0];

  const gitOrNull = (args) => git(args).catch(() => null);
  const lastCommit = async (file) => {
    const { stdout } = await git(['log', `origin/${branch}`, '-1', '--format=%H%x09%cI', '--', file]);
    const line = String(stdout).trim();
    if (!line) return null;
    const [commit, committedAt] = line.split('\t');
    return { commit, at: committedAt };
  };

  // A row with a recorded PR head is merged when the head is an ancestor of the
  // default branch (merge commit, fast-forward), when the file's blob there
  // equals the blob at the head (squash, rebase), or when gh says MERGED. Any
  // commit touching the file would also match the old page of an update PR, so
  // that rule is kept only for rows without a head that create a page.
  async function mergeVerdict(row) {
    if (!row.head) {
      if (row.update === true) return { noHead: true };
      return { merged: await lastCommit(row.file) };
    }
    if (await gitOrNull(['merge-base', '--is-ancestor', row.head, `origin/${branch}`])) {
      return { merged: await lastCommit(row.file) };
    }
    const onBranch = await gitOrNull(['rev-parse', `origin/${branch}:${row.file}`]);
    const atHead = onBranch && await gitOrNull(['rev-parse', `${row.head}:${row.file}`]);
    if (atHead && String(onBranch.stdout).trim() === String(atHead.stdout).trim()) {
      return { merged: await lastCommit(row.file) };
    }
    if (!row.pr) return {};
    // gh is optional: missing, logged out or failing, the row just waits.
    let pr;
    try {
      const { stdout } = await exec('gh', ['pr', 'view', row.pr, '--json', 'state,mergeCommit,mergedAt']);
      pr = JSON.parse(String(stdout));
    } catch {
      return {};
    }
    if (pr?.state === 'MERGED' && pr.mergeCommit?.oid) return { merged: { commit: pr.mergeCommit.oid, at: pr.mergedAt } };
    if (pr?.state === 'CLOSED') return { closed: true };
    if (pr?.state === 'OPEN') return { open: true };
    return {};
  }

  // The PR's comments (references/write.md, «A revision from a PR comment»), or null when
  // gh cannot read all of them: a pass that saw only some must not mark the rest as seen.
  // An OK in a comment stands for the head the owner could read before it (bindOks): one the
  // machine pushed, or one this pass or an earlier one saw first (row.head_seen, recorded here).
  async function readComments(row) {
    const thread = await readThread(exec, { viewArgs: ['pr', 'view', row.pr, '--json', 'comments,reviews,headRefOid'], url: row.pr });
    if (!thread) return null;
    const headNow = typeof thread.view?.headRefOid === 'string' ? thread.view.headRefOid : null;
    const seen = headSeen(row, headNow, at);
    if (seen) row.head_seen = seen;
    return bindOks(thread.comments, row, headNow);
  }

  let fetchError = null;
  if (work.some((w) => w.row.state === 'pr')) {
    try {
      await git(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    } catch (err) {
      fetchError = firstStderrLine(err);
    }
  }

  if (fetchError !== null) {
    needs.push(t.error(`git fetch: ${fetchError}`));
    status = 'error';
  } else {
    // 1. Merged? The first rule that holds decides; see mergeVerdict.
    let agentMerged = false;
    for (const w of work.filter((x) => x.row.state === 'pr')) {
      let verdict = await mergeVerdict(w.row);
      if (verdict.noHead) needs.push(t.noHead(w.row.url));
      if (verdict.closed && !w.row.pr_closed) {
        w.row.pr_closed = at;
        // The reason is the last request someone with a say left on the PR, never the machine's or a bot's.
        const last = (await readComments(w.row))?.filter((c) => c.request).at(-1);
        delete w.row.revise;
        delete w.row.revise_head;
        // Closing ends the OK: a PR reopened later waits for a new one.
        delete w.row.approved;
        delete w.row.merge_hold;
        if (last) w.row.pr_closed_reason = { author: last.author, body: oneLine(last.body), url: last.url };
        needs.push(last ? t.prClosedReason(w.row.pr, last.author, oneLine(last.body)) : t.prClosed(w.row.pr));
      }
      // A request on an open PR asks for a revision: the next write applies it and answers there.
      // Comments are told apart by id: a review submitted late carries line comments created
      // before the last pass. A row with no seen set yet (a PR opened before this field) takes
      // today's comments as seen, so an old thread is not replayed as new.
      let commentsRead = false;
      if (verdict.open) {
        const comments = await readComments(w.row);
        if (comments) {
          commentsRead = true;
          const known = Array.isArray(w.row.comments_seen_ids) ? w.row.comments_seen_ids : null;
          const seen = new Set(known ?? comments.map((c) => c.id));
          const fresh = comments.filter((c) => c.request && !seen.has(c.id));
          // The owner's OK is recorded for the merge stage and asks for no revision. A later
          // push leaves it as it is: the merge stage compares its head with the PR's.
          const ok = comments.filter((c) => c.approval && !seen.has(c.id)).at(-1);
          if (ok) w.row.approved = { by: ok.author, at: ok.at, url: ok.url, head: ok.head ?? null };
          // The latest word decides: a request written after the OK (a comment, a review, «Request
          // changes») voids it, and the owner says «ок» again once the revision is answered.
          const lastRequest = comments.filter((c) => c.request).at(-1);
          if (w.row.approved && lastRequest && laterThan(lastRequest.at, w.row.approved.at)) delete w.row.approved;
          if (fresh.length) {
            if (!w.row.revise?.length) w.row.revise_head = w.row.head;
            w.row.revise = [...(w.row.revise ?? []), ...fresh.map(({ id, mine, request, approval, head, ...c }) => c)];
            w.happened.push(t.events.comments(fresh.length));
            w.commented = true;
            proposalsBefore.push(t.proposeRevision(prLabel(w.row.pr)));
          }
          const ids = [...(known ?? []), ...comments.map((c) => c.id).filter((id) => !(known ?? []).includes(id))];
          w.row.comments_seen_ids = ids.slice(-SEEN_IDS_CAP);
          delete w.row.comments_seen;
          delete w.row.thread_unread;
        } else {
          // One unreadable thread is gh having a bad moment; two passes in a row need a person.
          w.row.thread_unread = (Number.isInteger(w.row.thread_unread) ? w.row.thread_unread : 0) + 1;
          if (w.row.thread_unread >= THREAD_UNREAD_TELL) needs.push(t.threadUnread(`PR ${prLabel(w.row.pr)}`));
        }
      }
      // The owner said OK and the agent merges (merge_by): one attempt per pass, and only on a
      // thread this pass read whole. What waits for the owner is told once per head; what waits
      // for checks says nothing.
      if (verdict.open && commentsRead && w.row.approved && agentMerges(config)) {
        const pr = `PR ${prLabel(w.row.pr)}`;
        const m = await mergeApproved({ ws, config, row: w.row, exec, now, clock }).catch((err) => {
          needs.push(t.error(`${pr}: ${err?.message ?? err}`));
          return null;
        });
        if (m) {
          const by = w.row.approved.by;
          w.row = m.row;
          if (m.outcome === 'merged') {
            // Without the merge commit gh did not confirm it: the next pass reads it as merged.
            if (m.commit) {
              w.agentMerge = { at: m.at, by };
              verdict = { merged: { commit: m.commit, at: m.at } };
              agentMerged = true;
            }
          } else if (m.tell && t.merge[m.outcome]) needs.push(t.merge[m.outcome](pr));
          else if (m.outcome === 'not_ready') proposalsBefore.push(t.merge.notReady(pr));
          else if (m.outcome === 'draft') proposalsBefore.push(t.merge.draft(pr));
          else if (m.outcome === 'rebuild') proposalsBefore.push(t.merge.rebuild(pr));
          else if (m.outcome === 'updated') proposalsBefore.push(t.merge.updated(pr));
        }
      }
      // A closed PR is checked again every `days` (run.mjs): still closed (or gh cannot
      // tell), it is not asked about twice; reopened, it waits like any open PR.
      if (verdict.closed || (w.row.pr_closed && !verdict.open && !verdict.merged)) w.row.pr_checked = at;
      if (verdict.open || verdict.merged) {
        delete w.row.pr_closed;
        delete w.row.pr_checked;
        delete w.row.pr_closed_reason;
      }
      if (!verdict.merged) continue;
      w.row.state = 'merged';
      w.row.merged = verdict.merged;
      w.happened.push(t.events.merged);
      if (await confirmScaffoldSurface(ws)) w.happened.push(t.events.surfaceConfirmed);
    }
    // A merge made in this pass is on the remote only: fetch it before its file is read.
    if (agentMerged) await git(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]).catch(() => {});

    // The merged file: its fingerprint, and its hash for the receipt keys.
    for (const w of work.filter((x) => x.row.state === 'merged' || x.row.state === 'live')) {
      try {
        const { stdout } = await git(['show', `${w.row.merged.commit}:${w.row.file}`]);
        w.content = String(stdout);
        w.hash = sha256(w.content);
        w.fp = fingerprint(w.content, w.row.url);
      } catch {
        if (w.row.state === 'merged') w.row.live_check = { at, result: 'unknown', missing: ['file'] };
        else needs.push(t.unreadable(w.row.url, w.row.file, w.row.merged?.commit ?? '?'));
      }
    }

    // 2. Live? Up to three attempts, waiting only through `sleep`.
    let pending = work.filter((w) => w.row.state === 'merged' && w.content !== undefined);
    let elapsed = 0;
    const net = politeFetcher({ ...seams, polite: { sleep, ...seams.polite } });
    for (const offset of ATTEMPTS_MS) {
      if (!pending.length || net.limited) break;
      if (offset > elapsed) await sleep(offset - elapsed);
      elapsed = offset;
      const still = [];
      for (const w of pending) {
        const res = await net.fetch(w.row.url, policy);
        w.answer = res.outcome === 'ok' ? res.status : null;
        w.limited = res.code === 'RATE_LIMITED';
        w.missing = missingParts(res, w.fp);
        if (w.missing.length) {
          still.push(w);
          continue;
        }
        w.row.state = 'live';
        w.row.live = { at, commit: w.row.merged.commit };
        delete w.row.live_check;
        w.happened.push(t.events.live);
      }
      pending = still;
    }
    // The answer's code is saved in pages.json beside the missing parts, so the
    // report and a later reader of pages.json name what the page answered.
    for (const w of pending) {
      w.row.live_check = { at, result: 'unknown', missing: w.missing };
      if (w.missing.includes('status') && w.answer) w.row.live_check.answer = w.answer;
      if (w.limited) w.row.live_check.limited = true;
    }

    // 3. Submitted: only rows verified live. A row counts as submitted once a
    // gsc or indexnow key exists for its URL and file hash; until then
    // `w.reasons` says why not, Search Console first, then IndexNow.
    const live = work.filter((w) => w.row.state === 'live' && w.content !== undefined);
    cache = await readReceipts(ws);
    const wasSubmitted = new Set(live.filter((w) => isSubmitted(w)));

    // The receipts are written even when a step below throws, so a sitemap already
    // submitted is not sent again on the next run.
    if (live.length) try {
      for (const w of live) {
        w.row.receipts = { ...w.row.receipts };
        w.reasons = {};
      }
      // The submission steps the basic path shares see each row as { url, hash, receipts, reasons }.
      const items = live.map((w) => ({ url: w.row.url, hash: w.hash, receipts: w.row.receipts, reasons: w.reasons, w }));

      // Search Console, through the same token tiers as track.
      const client = await gscClient({ host, home, config, exec, fetch, apiBase, tokenUrl, sleep });
      if (!client) {
        markGscNotConnected(items, t);
      } else {
        for (const it of items) delete it.receipts.gsc;
        try {
          await submitSitemaps({ client, items, cache, policy, origin, net, at, t });
          // URL Inspection is a read: once per row per run, whatever the cache says.
          await inspectUrls({ client, items, at, onIndexed: (it) => {
            it.w.row.state = 'indexed';
            it.w.row.indexed = { at };
            counts.indexed += 1;
            it.w.happened.push(t.events.indexed);
          } });
        } catch (err) {
          if (!String(err.code).startsWith('GSC_')) throw err;
          needs.push(gscNeed(err.code, { t, config, host }));
          status = 'error';
        }
      }

      const indexNow = await pingIndexNow({ items, cache, config, ws, origin, policy, net, fetch, indexNowEndpoint, at, t, retryMs: days * DAY_MS });
      if (indexNow.networkError) {
        needs.push(t.indexNowNetwork(indexNow.networkError));
        status = 'error';
      }
      for (const w of live) {
        if (wasSubmitted.has(w) || !isSubmitted(w)) continue;
        counts.submitted += 1;
        w.happened.push(t.events.submitted);
      }
      // A live page no engine took (and the product does not ping) is told to the user
      // when its reason first shows or changes, and again at most every `days`.
      // A network error is already a need, and the next run tries again.
      for (const w of indexNow.networkError ? [] : live) {
        if (w.row.state !== 'live' || isSubmitted(w) || w.row.receipts.indexnow?.skipped === 'product_pings') {
          delete w.row.submit_blocked;
          continue;
        }
        const reason = [w.reasons.gsc, w.reasons.indexnow].filter(Boolean).join(', ');
        const told = w.row.submit_blocked;
        if (told?.reason === reason && Date.parse(at) - Date.parse(told.at) < days * DAY_MS) continue;
        needs.push(t.notSubmitted(w.row.url, reason, days));
        w.row.submit_blocked = { at, reason };
      }
    } finally {
      await writeJson(path.join(ws, '.cache'), 'receipts.json', cache);
    }

    for (const w of work) rows[w.i] = w.row;
    if (work.length) await writeJson(ws, 'pages.json', { ...doc, pages: rows });
  }
  // Merged and live count the checked pages in that state or past it, so a page that
  // stays merged reads the same each run; submitted and indexed count this run's events.
  counts.merged = work.filter((w) => ['merged', 'live', 'indexed'].includes(w.row.state)).length;
  counts.live = work.filter((w) => ['live', 'indexed'].includes(w.row.state)).length;
  // With merge_by agent an open PR waits for the owner's «ок», or for its checks once the OK
  // stands for the head it has; the owner's merge is no longer what it waits for.
  const agent = agentMerges(config);
  const hasOk = (row) => typeof row.approved?.head === 'string' && row.merge_hold?.reason !== 'stale' && !row.revise?.length;
  const waitingOk = work.filter((w) => w.row.state === 'pr' && !hasOk(w.row)).length;
  const waitingChecks = work.filter((w) => w.row.state === 'pr' && hasOk(w.row)).length;
  counts.waiting = agent ? waitingOk + waitingChecks : work.filter((w) => w.row.state === 'pr' || w.row.state === 'merged').length;

  // Report and log.
  const date = at.slice(0, 10);
  const values = [counts.checked, counts.merged, counts.live, counts.submitted, counts.indexed, counts.waiting];
  const labels = agent ? [...t.counts.slice(0, 5), t.countsAgent] : t.counts;
  const summary = labels.map((label, i) => `${label} ${values[i]}`).join(' · ');
  // A page the site would not let us read is not missing: no deploy check for it.
  const notOnSite = work.filter((w) => w.row.state === 'merged' && w.row.live_check && !w.row.live_check.limited);
  const limitedRows = work.filter((w) => w.row.state === 'merged' && w.row.live_check?.limited);
  const missingText = (w) => w.row.live_check.missing.map((code) => (code === 'status' ? t.missing.status(w.row.live_check.answer) : t.missing[code] ?? code)).join(', ');
  const proposals = [...proposalsBefore, ...notOnSite.map((w) => t.proposeDeploy(w.row.url, missingText(w)))];
  const stateText = (w) => {
    const row = w.row;
    if (row.state === 'live' && w.hash === undefined) return t.state.liveUnreadable;
    if (row.state === 'live' && !isSubmitted(w)) {
      return t.state.liveNotSubmitted([w.reasons?.gsc, w.reasons?.indexnow].filter(Boolean).join(', '));
    }
    if (row.state === 'merged' && row.live_check?.limited) return `${t.state.merged} — ${t.basic.problem.rateLimited}`;
    if (row.state === 'merged') return row.live_check ? t.state.mergedMissing(missingText(w)) : t.state.merged;
    if (row.state === 'indexed') return t.state.indexed(formatDate(String(row.indexed?.at ?? '').slice(0, 10), uiLocale));
    if (row.state === 'live') return t.state.live(sentOn(w) ? formatDate(sentOn(w).slice(0, 10), uiLocale) : null);
    if (row.state === 'pr' && agent) return hasOk(row) ? t.state.prChecks : t.state.prOk;
    return t.state[row.state] ?? row.state;
  };
  // A pass that moved no page, sent nothing and has nothing to propose or ask
  // logs its line and writes no report: a scheduled run that only re-read URL
  // Inspection has nothing new for the user.
  // Inside a run, the line goes to the run's own line instead (run.md §4).
  if (!needs.length && !proposals.length && !limitedRows.length && !work.some((w) => w.agentMerge) && work.every((w) => !w.happened.length)) {
    if (!(await foldIntoRun(ws, { stage: 'publish', message: summary }, { now, staleMs: RUN_STALE_MS }))) {
      await appendLog(ws, { stage: 'publish', message: summary, now });
    }
    return { status, reportPath: null, counts, lines: [t.quiet, summary] };
  }
  // What moved this pass, in a sentence; the counters go on one line under the table.
  const moved = (event) => work.filter((w) => w.happened.includes(event)).length;
  // A merge the agent made names its PR and date; the rest are counted.
  const byAgent = work.filter((w) => w.agentMerge);
  const parts = [
    ['merged', moved(t.events.merged) - byAgent.filter((w) => w.happened.includes(t.events.merged)).length],
    ['live', moved(t.events.live)],
    ['submitted', counts.submitted],
    ['indexed', counts.indexed],
    ['comments', work.filter((w) => w.commented).length],
  ].filter(([, n]) => n).map(([key, n]) => t.sentence[key](n));
  parts.unshift(...byAgent.map((w) => t.sentence.agentMerged(`PR ${prLabel(w.row.pr)}`, formatDate(String(w.agentMerge.at).slice(0, 10), uiLocale), w.agentMerge.by)));
  const waits = agent
    ? [...(waitingOk ? [t.sentence.waitingOk(waitingOk)] : []), ...(waitingChecks ? [t.sentence.waitingChecks(waitingChecks)] : [])]
    : counts.waiting ? [t.sentence.waiting(counts.waiting)] : [];
  const sentence = [parts.length ? parts.join(', ') : t.sentence.nothing, ...waits].join('; ');
  const md = [
    `# ${host} · ${t.title} · ${formatDate(date, uiLocale)}`,
    '',
    `**${t.happened}:** ${sentence[0].toUpperCase()}${sentence.slice(1)}.`,
    '',
    `**${t.propose}:** ${proposals.length ? proposals.join('; ') : t.proposeNone}`,
    '',
    `**${t.need}:** ${needs.length ? needs.join('; ') : t.needNone}`,
  ];
  if (work.length) {
    md.push('', `## ${t.pages}`, '', `| ${t.columns.join(' | ')} |`, `| ${t.columns.map(() => '---').join(' | ')} |`);
    for (const w of work) md.push(`| ${w.row.url} | ${stateText(w)} | ${w.happened.join(', ') || '—'} |`);
  }
  md.push('', `<sub>${summary}</sub>`);
  const { reportPath } = await writeDatedReport(ws, date, 'publish', md.join('\n') + '\n');
  await appendLog(ws, { stage: 'publish', message: summary, now });

  return { status, reportPath, counts };
}

// ─── A site with no repo: the pasted page ───

const NOINDEX = /(^|[,\s])(noindex|none)([,\s]|$)/i;
// The robots metas and X-Robots-Tag agents that speak for the engines publish submits to.
const ROBOT_NAMES = new Set(['robots', 'googlebot', 'bingbot']);

// The page as a reader and a crawler see it: comments, templates, noscript, svg, script and
// style taken out, so text in code or a hidden template matches nothing.
function visibleHtml(html) {
  let out = String(html).replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  for (const name of ['template', 'noscript', 'svg', 'script', 'style']) {
    out = out.replace(new RegExp(`<${name}\\b[\\s\\S]*?(?:</${name}\\s*>|$)`, 'gi'), '');
  }
  return out;
}
// The <head>: up to </head>, or to <body> when the page leaves the closing tag out.
const headOf = (html) => /<head\b[^>]*>([\s\S]*?)(?:<\/head\s*>|<body\b|$)/i.exec(html)?.[1] ?? html.split(/<body\b/i)[0];
// Text compared as a reader reads it: entities, typography, case and spacing do not count.
const plainText = (text) => normalize(stripTags(text)).toLowerCase();
// An address compared as one page: the fragment dropped and one trailing slash ignored.
function samePage(a, b) {
  const key = (u) => {
    const url = new URL(u);
    url.hash = '';
    if (url.pathname.length > 1 && url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);
    return url.href;
  };
  try {
    return sameUrl(key(a), key(b));
  } catch {
    return false;
  }
}
// X-Robots-Tag closes the page when a directive with no agent, or for robots, googlebot or
// bingbot, says noindex or none (`googlebot: noindex`); another bot's directive does not.
function headerNoindex(value) {
  return String(value ?? '').split(/,(?=\s*[a-z-]+\s*:)/i).some((part) => {
    const agent = /^\s*([a-z-]+)\s*:(?!\/\/)\s*(.*)$/i.exec(part);
    if (agent && !/^(?:noindex|none|nofollow|noarchive|nosnippet|unavailable_after|max-[a-z-]+)$/i.test(agent[1])) {
      return ROBOT_NAMES.has(agent[1].toLowerCase()) && NOINDEX.test(agent[2]);
    }
    return NOINDEX.test(part);
  });
}

// What the live page lacks against its pack, in plain words, and what it passes with a note:
// it answers 200 with HTML at its own address; the <title> in its head starts with the pack's
// title (a suffix the theme adds is fine); it has one canonical in its head that is its own
// address, relative or with one trailing slash more or less, or none (a note: the engine
// picks the address); an <h1> outside code reads as the pack's H1; no robots, googlebot or
// bingbot meta and no X-Robots-Tag closes it to search.
function hostedProblems(res, row, url, h, locale) {
  const fetched = describeFetchProblem(res, url, locale);
  if (fetched) return { problems: [h.page(fetched)], notes: [] };
  const html = visibleHtml(res.body);
  const head = headOf(html);
  const headTags = tagsOf(head);
  const problems = [];
  const notes = [];
  const attr = (tag, key) => decode(tag.attrs.find(([k]) => k === key)?.[1] ?? '').trim();
  const title = plainText(row.title ?? '');
  const pageTitle = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head)?.[1];
  if (!title || pageTitle === undefined || !plainText(pageTitle).startsWith(title)) problems.push(h.noTitle(row.title ?? ''));
  const canonicals = headTags.filter((tag) => tag.name === 'link' && attr(tag, 'rel').toLowerCase().split(/\s+/).includes('canonical')).map((tag) => attr(tag, 'href'));
  if (canonicals.length > 1) problems.push(h.manyCanonicals(canonicals.length));
  else if (canonicals.length === 1) {
    let named = null;
    try {
      named = new URL(canonicals[0], url).href;
    } catch {
      // an address that does not parse is another address
    }
    if (named === null || !samePage(named, url)) problems.push(h.otherCanonical(named ?? canonicals[0]));
  } else notes.push(h.noCanonical(url));
  const h1 = plainText(row.h1 ?? row.title ?? '');
  const headings = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/gi)].map((m) => plainText(m[1]));
  if (!h1 || !headings.includes(h1)) problems.push(h.noH1(row.h1 ?? row.title ?? ''));
  const robots = tagsOf(html).filter((tag) => tag.name === 'meta' && ROBOT_NAMES.has(attr(tag, 'name').toLowerCase()));
  if (robots.some((tag) => NOINDEX.test(attr(tag, 'content'))) || headerNoindex(res.x_robots_tag)) problems.push(h.noindex);
  return { problems, notes };
}

// One pass for a site with no repo. With `page` (publish --hosted <page-id> --url <url>) the
// owner said where they pasted that page: the address is recorded and checked now. Without
// it (a scheduled pass), each ready_to_paste page with an address is checked again. A page
// that passes goes live at that address, its version (the page as read) keys the receipts,
// and the live pages are sent to Search Console and IndexNow as on the machine flow. A page
// that fails stays ready_to_paste with what is wrong in `paste_check`; run prints it as a
// need, so no report is written for it. Nothing is written to the platform.
async function runHosted({ host, ws, config, t, locale, now, page, url, home, exec, fetch, apiBase, tokenUrl, seams, sleep, indexNowEndpoint }) {
  const h = t.hosted;
  const at = now.toISOString();
  const origin = (config.origin ?? `https://${host}`).replace(/\/+$/, '');
  const doc = await readJson(ws, 'pages.json', { pages: [] });
  const rows = (doc.pages ?? []).map((row) => structuredClone(row));
  // The rows this pass changes; only they are written back (below).
  const changed = new Set();
  if (page !== undefined) {
    const row = rows.find((p) => p.page_id === page);
    if (row?.state !== 'ready_to_paste') throw publishError('PUBLISH_NOT_READY', `seo-machine: ${h.notReady(page, row?.state)}`);
    const [named] = basicUrls([url], origin, t);
    // The page's address as search should list it: no query (a tracking tag) and no fragment.
    const clean = new URL(named);
    clean.search = '';
    clean.hash = '';
    row.pasted = { url: clean.href, at };
    changed.add(row.page_id);
  }
  const mine = (row) => row.source === 'machine' && (page === undefined || row.page_id === page);
  const policy = { production_origin: origin, allowed_path_prefixes: ['/'] };
  const net = politeFetcher({ ...seams, polite: { sleep, ...seams.polite } });
  const lines = [];
  const needs = [];
  const wentLive = [];
  let status = 'ok';

  for (const row of rows.filter((r) => mine(r) && r.state === 'ready_to_paste' && typeof r.pasted?.url === 'string')) {
    const res = await net.fetch(row.pasted.url, { ...policy, pin_origin: origin });
    const { problems, notes } = hostedProblems(res, row, row.pasted.url, h, locale);
    changed.add(row.page_id);
    if (problems.length) {
      row.paste_check = { at, problems, ...(notes.length ? { notes } : {}) };
      lines.push(h.notLive(row.page_id, row.pasted.url, [...problems, ...notes].join('; ')));
      continue;
    }
    row.url = row.pasted.url;
    row.state = 'live';
    row.live = { at, hash: pageVersion(res.body), ...(notes.length ? { notes } : {}) };
    delete row.paste_check;
    wentLive.push(row);
  }

  // Submitted: every live page of a pack, keyed by the version read when it went live.
  const live = rows.filter((r) => mine(r) && r.state === 'live' && typeof r.pack === 'string' && typeof r.live?.hash === 'string');
  const items = live.map((row) => {
    changed.add(row.page_id);
    row.receipts = { ...row.receipts };
    return { url: row.url, hash: row.live.hash, receipts: row.receipts, reasons: {}, row };
  });
  const cache = await readReceipts(ws);
  const isSubmitted = (it) => receiptKey('gsc', it) in cache || receiptKey('indexnow', it) in cache;
  if (items.length) try {
    const client = await gscClient({ host, home, config, exec, fetch, apiBase, tokenUrl, sleep });
    if (!client) markGscNotConnected(items, t);
    else {
      for (const it of items) delete it.receipts.gsc;
      try {
        await submitSitemaps({ client, items, cache, policy, origin, net, at, t });
        await inspectUrls({ client, items, at, onIndexed: (it) => {
          it.row.state = 'indexed';
          it.row.indexed = { at };
        } });
      } catch (err) {
        if (!String(err.code).startsWith('GSC_')) throw err;
        needs.push(gscNeed(err.code, { t, config, host }));
        status = 'error';
      }
    }
    const ping = await pingIndexNow({ items, cache, config, ws, origin, policy, net, fetch, indexNowEndpoint, at, t });
    if (ping.networkError) {
      needs.push(t.indexNowNetwork(ping.networkError));
      status = 'error';
    }
  } finally {
    await writeJson(path.join(ws, '.cache'), 'receipts.json', cache);
  }
  // pages.json as it is now, with this pass's rows put in: a session that wrote another row
  // while the pages were read keeps its change.
  const current = await readJson(ws, 'pages.json', { pages: [] });
  const mineById = new Map(rows.filter((r) => changed.has(r.page_id)).map((r) => [r.page_id, r]));
  await writeJson(ws, 'pages.json', { ...current, pages: (current.pages ?? []).map((p) => mineById.get(p.page_id) ?? p) });

  const sentText = (row) => {
    const it = items.find((i) => i.row === row);
    return it && isSubmitted(it) ? h.sent : h.notSent([it?.reasons.gsc, it?.reasons.indexnow].filter(Boolean).join(', ') || '—');
  };
  for (const row of wentLive) {
    const line = h.live(row.page_id, row.url, [sentText(row), ...(row.live.notes ?? [])].join('; '));
    lines.unshift(line);
    await appendLog(ws, { stage: 'publish', message: line, now });
  }
  if (!wentLive.length) {
    // Nothing went live: one line, on the run's own line inside a run (run.md §4).
    const message = lines.length ? lines.join(' · ') : h.nothingLive;
    if (!(await foldIntoRun(ws, { stage: 'publish', message }, { now, staleMs: RUN_STALE_MS }))) {
      await appendLog(ws, { stage: 'publish', message, now });
    }
    return { status, reportPath: null, live: false, lines: lines.length ? lines : [h.nothingLive] };
  }
  const date = at.slice(0, 10);
  const md = [
    `# ${host} · ${t.title} · ${formatDate(date, locale)}`,
    '',
    `**${t.happened}:** ${wentLive.map((row) => h.happened(row.h1 ?? row.title ?? row.page_id, row.url, [sentText(row), ...(row.live.notes ?? [])].join('; '))).join('; ')}.`,
    '',
    `**${t.propose}:** ${t.proposeNone}`,
    '',
    `**${t.need}:** ${needs.length ? needs.join('; ') : t.needNone}`,
  ];
  const { reportPath } = await writeDatedReport(ws, date, 'publish', md.join('\n') + '\n');
  return { status, reportPath, live: true, lines };
}

// ─── The basic path ───

// A URL as it may be echoed: any `user:password@` part removed, parseable or not.
const withoutUserinfo = (raw) => String(raw).replace(/\/\/[^/?#]*@/, '//');

// The named pages, each an https URL on the site's origin, at most 25. The host's case,
// a default :443 and a trailing dot are normalised, the fragment is dropped, and each
// page is kept once. A URL carrying a user name or password is refused without echoing them.
function basicUrls(urls, origin, t) {
  const bad = (message) => publishError('PUBLISH_BAD_ARGS', `seo-machine: ${message}`);
  if (!Array.isArray(urls) || !urls.length) throw bad(t.badArgs.noUrl);
  if (urls.length > BASIC_MAX_URLS) throw bad(t.badArgs.tooMany(urls.length, BASIC_MAX_URLS));
  const want = new URL(origin);
  const out = [];
  for (const raw of urls) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw bad(t.badArgs.offOrigin(withoutUserinfo(raw), origin));
    }
    if (u.username || u.password) throw bad(t.badArgs.userinfo(withoutUserinfo(raw)));
    if (u.hostname.endsWith('.')) u.hostname = u.hostname.slice(0, -1);
    u.hash = '';
    if (u.protocol !== 'https:' || want.protocol !== 'https:' || u.origin !== want.origin) throw bad(t.badArgs.offOrigin(withoutUserinfo(raw), origin));
    if (!out.includes(u.href)) out.push(u.href);
  }
  return out;
}

// Why a fetched page cannot be submitted, in plain words in `locale`, or null: it must
// answer 200 with HTML at its own address.
export function describeFetchProblem(res, url, locale) {
  const p = (STRINGS[locale] ?? STRINGS.en).basic.problem;
  if (res.outcome !== 'ok') {
    if (res.path === '/redirect/origin') return p.redirect(res.detail);
    return { IO: p.network, TIMEOUT: p.timeout, LIMIT: p.limit, RATE_LIMITED: p.rateLimited }[res.code] ?? p.refused;
  }
  if (res.final_url && res.final_url !== url) return p.redirect(res.final_url);
  if (res.status !== 200) return p.status(res.status);
  if (!/^\s*(text\/html|application\/xhtml\+xml)\b/i.test(res.content_type ?? '')) return p.notHtml(res.content_type);
  return null;
}

// A basic page's version for the receipts: a hash of what search engines read, normalised
// (title, meta description, canonicals, the h1 texts, the visible text), so a nonce, a CSRF
// token, a comment or a script change is not a new version and sends nothing again.
function pageVersion(html) {
  const facts = extractPageFacts(html);
  const clean = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  return sha256(JSON.stringify({
    title: facts.title === null ? null : normalize(facts.title),
    description: facts.description === null ? null : normalize(facts.description),
    canonicals: facts.canonicals,
    h1: elementTexts(clean, 'h1'),
    text: normalize(facts.text),
  }));
}

async function runBasic({ host, ws, config, t, locale, now, clock, urls, home, exec, fetch, apiBase, tokenUrl, seams, sleep, indexNowEndpoint }) {
  const origin = (config.origin ?? `https://${host}`).replace(/\/+$/, '');
  const b = t.basic;
  const at = now.toISOString();
  // The recorded basic PR (pr.mjs record --basic): its pages stand in for --url, and while it
  // is open the fixes are not on the site, so the pass only merges it after the owner's OK.
  let recorded = await readJson(ws, 'basic.json', null);
  if (recorded?.pr && !recorded.merged && !recorded.closed_at) {
    const pass = await basicPrPass({ host, ws, config, t, locale, now, clock, exec, recorded });
    if (pass.done) return pass.result;
    recorded = pass.recorded;
  }
  const named = basicUrls(urls?.length ? urls : recorded?.urls ?? [], origin, t);
  const policy = { production_origin: origin, allowed_path_prefixes: ['/'] };
  const needs = [];
  let status = 'ok';

  // The fetcher never throws: a network failure, or a redirect off the origin, comes back refused.
  const items = [];
  const net = politeFetcher({ ...seams, polite: { sleep, ...seams.polite } });
  for (const url of named) {
    const res = await net.fetch(url, { ...policy, pin_origin: origin });
    const item = { url, receipts: {}, reasons: {}, happened: [], problem: describeFetchProblem(res, url, locale) };
    if (!item.problem) item.hash = pageVersion(res.body);
    items.push(item);
  }
  const live = items.filter((it) => !it.problem);

  const cache = await readReceipts(ws);
  const isSubmitted = (it) => receiptKey('gsc', it) in cache || receiptKey('indexnow', it) in cache;
  const sentOn = (it) => [cache[receiptKey('gsc', it)], cache[receiptKey('indexnow', it)]].filter((v) => typeof v === 'string').sort()[0];
  const wasSubmitted = new Set(live.filter(isSubmitted));
  let sitemapPart = b.sitemapNot(b.sitemapWhy.nothingLive);
  let indexNowPart = b.indexNowNot(b.sitemapWhy.nothingLive);
  let inspected = 0;
  let indexed = 0;
  // Nothing to submit: the run did not do its job, so the agent never reads success.
  // A site that limits requests is no failure: the next run reads it again.
  if (!live.length && !net.limited) status = 'error';

  // The receipts are written even when a step below throws, so a sitemap already
  // submitted is not sent again on the next run.
  if (live.length) try {
    const client = await gscClient({ host, home, config, exec, fetch, apiBase, tokenUrl, sleep });
    if (!client) {
      markGscNotConnected(live, t);
      sitemapPart = b.sitemapNot(t.reasons.gscNotConnected);
      needs.push(b.needGsc);
    } else {
      let sent = null;
      let gscError = null;
      try {
        sent = await submitSitemaps({ client, items: live, cache, policy, origin, net, at, t });
        await inspectUrls({
          client, items: live, at,
          onIndexed: (it) => {
            it.indexed = true;
            indexed += 1;
            it.happened.push(t.events.indexed);
          },
          onPageError: (it, code) => {
            it.inspectionError = code;
            it.happened.push(b.inspectError(code));
          },
        });
        inspected = live.filter((it) => !it.inspectionError).length;
        for (const it of live) if (!it.indexed && !it.inspectionError) it.happened.push(t.events.inspected);
      } catch (err) {
        if (!String(err.code).startsWith('GSC_')) throw err;
        gscError = err.code;
        needs.push(gscNeed(err.code, { t, config, host }));
        status = 'error';
      }
      if (sent?.submitted.length) sitemapPart = b.sitemapSent(sent.submitted);
      else if (!sent) sitemapPart = b.sitemapNot(t.error(gscError));
      else if (!sent.checked) sitemapPart = b.sitemapNot(b.sitemapWhy.before);
      else if (sent.limited) sitemapPart = b.sitemapNot(b.problem.rateLimited);
      else if (!sent.named.length) sitemapPart = b.sitemapNot(b.sitemapWhy.none);
      else if (sent.unreadable.length === sent.named.length) sitemapPart = b.sitemapNot(b.sitemapWhy.unreadable(sent.unreadable));
      else sitemapPart = b.sitemapNot(b.sitemapWhy.unchanged);
    }

    const ping = await pingIndexNow({ items: live, cache, config, ws, origin, policy, net, fetch, indexNowEndpoint, at, t, words: b.indexNowReasons });
    if (ping.networkError) {
      needs.push(`${b.indexNowNot(b.indexNowReasons.network)} — ${ping.networkError}`);
      status = 'error';
    }
    if (ping.accepted) indexNowPart = b.indexNowSent(ping.accepted);
    else if (ping.networkError) indexNowPart = b.indexNowNot(b.indexNowReasons.network);
    else if (ping.sent.length) indexNowPart = b.indexNowNot(live.find((it) => it.reasons.indexnow)?.reasons.indexnow ?? '');
    else {
      const why = { product_pings: b.indexNowReasons.productPings, no_key: b.indexNowReasons.noKey, key_file: b.indexNowReasons.keyFile, rate_limited: b.problem.rateLimited, sent_before: b.indexNowWhy.sent_before };
      indexNowPart = b.indexNowNot(why[ping.skipped]);
    }

    for (const it of live) {
      if (wasSubmitted.has(it) || !isSubmitted(it)) continue;
      it.happened.unshift(t.events.submitted);
    }
  } finally {
    await writeJson(path.join(ws, '.cache'), 'receipts.json', cache);
  }

  // Report and log: the log line says what was actually sent.
  const date = at.slice(0, 10);
  const parts = [b.mode, b.counts(items.length, live.length), sitemapPart, indexNowPart];
  if (inspected) parts.push(b.inspected(inspected));
  if (indexed) parts.push(b.indexedCount(indexed));
  const summary = parts.join(' · ');
  const proposals = items.filter((it) => it.problem).map((it) => b.checkUrl(it.url, it.problem));
  const stateText = (it) => {
    if (it.problem) return it.problem;
    if (it.indexed) return b.indexed(formatDate(date, locale));
    if (isSubmitted(it)) return t.state.live(sentOn(it) ? formatDate(sentOn(it).slice(0, 10), locale) : null);
    return t.state.liveNotSubmitted([it.reasons.gsc, it.reasons.indexnow].filter(Boolean).join(', '));
  };
  const md = [
    `# ${host} · ${t.title} · ${formatDate(date, locale)}`,
    '',
    `**${t.happened}:** ${summary}`,
    '',
    `**${t.propose}:** ${proposals.length ? proposals.join('; ') : t.proposeNone}`,
    '',
    `**${t.need}:** ${needs.length ? needs.join('; ') : t.needNone}`,
    '',
    `## ${t.pages}`,
    '',
    `| ${t.columns.join(' | ')} |`,
    `| ${t.columns.map(() => '---').join(' | ')} |`,
    ...items.map((it) => `| ${it.url} | ${stateText(it)} | ${it.happened.join(', ') || '—'} |`),
  ];
  const { reportPath } = await writeDatedReport(ws, date, 'publish', md.join('\n') + '\n');
  await appendLog(ws, { stage: 'publish', message: summary, now });
  // After the merge: every recorded page answers, so step 4's wait ends with what was sent.
  if (recorded?.merged && !recorded.verified_at && items.length && live.length === items.length) {
    await writeJson(ws, 'basic.json', { ...recorded, verified_at: at });
    await appendLog(ws, { stage: 'basic', message: `${b.verified(`PR ${prLabel(recorded.pr)}`)} · ${sitemapPart}`, now });
  }

  return { status, reportPath, counts: { checked: items.length, live: live.length, submitted: live.filter((it) => !wasSubmitted.has(it) && isSubmitted(it)).length, indexed } };
}

// One pass over the recorded basic PR while it is open: the agent's merge after the owner's
// OK (mergeBasic), or the owner's own merge read from gh. Returns { done, result } when the
// pass ends here (still open, or merged now: the deploy comes first), or { recorded } when the
// PR merged before this pass and the pages can be checked.
async function basicPrPass({ host, ws, config, t, locale, now, clock, exec, recorded }) {
  const b = t.basic;
  const at = now.toISOString();
  const date = at.slice(0, 10);
  const pr = `PR ${prLabel(recorded.pr)}`;
  const happened = [];
  const needs = [];
  const proposals = [];
  let row = recorded;
  let m = null;
  if (agentMerges(config)) {
    m = await mergeBasic({ ws, config, basic: recorded, exec, now, clock }).catch((err) => {
      needs.push(t.error(`${pr}: ${err?.message ?? err}`));
      return null;
    });
  }
  if (m) row = m.row;
  if (m?.outcome === 'gh') {
    row = { ...row, thread_unread: (Number.isInteger(row.thread_unread) ? row.thread_unread : 0) + 1 };
    if (row.thread_unread >= THREAD_UNREAD_TELL) needs.push(t.threadUnread(pr));
  } else if (m && !['owner', 'no_repo'].includes(m.outcome) && row.thread_unread !== undefined) {
    const { thread_unread: _, ...read } = row;
    row = read;
  }
  if (m?.outcome === 'merged') {
    happened.push(t.sentence.agentMerged(pr, formatDate(String(m.at).slice(0, 10), locale), m.by));
  } else if (!m || m.outcome === 'not_open' || m.outcome === 'owner') {
    // The owner merged it, or closed it: gh says which.
    let view = null;
    const pull = pullOf(recorded.pr);
    if (pull) {
      try {
        view = JSON.parse(String((await exec('gh', ['pr', 'view', String(pull.number), '--repo', pull.repo, '--json', 'state,mergeCommit,mergedAt'])).stdout));
      } catch {
        view = null;
      }
    }
    if (view?.state === 'MERGED' && typeof view.mergeCommit?.oid === 'string') {
      row = { ...row, merged: { commit: view.mergeCommit.oid, at: view.mergedAt ?? at, by: 'owner' } };
      happened.push(b.ownerMerged(pr, formatDate(String(view.mergedAt ?? at).slice(0, 10), locale)));
    } else if (view?.state === 'CLOSED') {
      row = { ...row, closed_at: at };
      needs.push(b.closed(pr));
    }
  } else if (m.tell && m.outcome === 'revise') needs.push(b.revise(pr));
  else if (m.tell && m.outcome === 'stale' && m.row.merge_hold?.next === 'record') needs.push(b.unrecorded(pr));
  else if (m.tell && t.merge[m.outcome]) needs.push(t.merge[m.outcome](pr));
  else if (m.outcome === 'not_ready') proposals.push(t.merge.notReady(pr));
  else if (m.outcome === 'draft') proposals.push(t.merge.draft(pr));
  else if (m.outcome === 'updated') proposals.push(t.merge.updated(pr));
  if (row !== recorded) await writeJson(ws, 'basic.json', row);

  if (row.merged && !recorded.merged) {
    happened.push(b.afterMerge);
    await appendLog(ws, { stage: 'basic', message: b.deployWait(recorded.pr), now });
  }
  const summary = `${b.mode} · ${row.merged ? happened.join('; ') : b.prOpen(pr)}`;
  if (!happened.length && !needs.length && !proposals.length) {
    await appendLog(ws, { stage: 'publish', message: summary, now });
    return { done: true, result: { status: 'ok', reportPath: null, counts: { checked: 0, live: 0, submitted: 0, indexed: 0 } } };
  }
  const md = [
    `# ${host} · ${t.title} · ${formatDate(date, locale)}`,
    '',
    `**${t.happened}:** ${happened.length ? happened.join('; ') : b.prOpen(pr)}`,
    '',
    `**${t.propose}:** ${proposals.length ? proposals.join('; ') : t.proposeNone}`,
    '',
    `**${t.need}:** ${needs.length ? needs.join('; ') : t.needNone}`,
  ];
  const { reportPath } = await writeDatedReport(ws, date, 'publish', md.join('\n') + '\n');
  await appendLog(ws, { stage: 'publish', message: summary, now });
  return { done: true, result: { status: 'ok', reportPath, counts: { checked: 0, live: 0, submitted: 0, indexed: 0 } } };
}

async function main() {
  const { args: { site, urls, basic, hosted }, unknown } = parseFlags(process.argv.slice(2), {
    values: { '--site': 'site', '--hosted': 'hosted' }, lists: { '--url': 'urls' }, booleans: { '--basic': 'basic' },
  });
  if (unknown !== undefined || !site) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  // The machine flow takes one --url; several go to --basic, which runPublish checks.
  const pick = basic ? { basic: true, urls: urls ?? [] } : urls?.length > 1 ? { urls } : { url: urls?.[0] };
  if (hosted !== undefined) pick.hosted = hosted;
  try {
    const result = await runPublish({ site, ...pick, home: os.homedir(), env: process.env, now: new Date() });
    // A pass that changed nothing wrote no report: say so first, then its log line.
    const head = result.reportPath ? [result.reportPath, ...(await readFile(result.reportPath, 'utf8')).split('\n').slice(0, 7)] : result.lines;
    process.stdout.write(head.join('\n') + '\n');
    process.exit(result.status === 'error' ? 1 : 0);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    if (err.code === 'PUBLISH_BAD_ARGS') process.stderr.write(`${USAGE}\n`);
    process.exit(err.code === 'PUBLISH_BAD_ARGS' ? 2 : 1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
