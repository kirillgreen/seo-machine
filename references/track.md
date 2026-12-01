# track

Answers «как мы?» with numbers the user can trust, page by page.

## Run

```
node <skill-dir>/scripts/track.mjs --site <host> [--days 28]
node <skill-dir>/scripts/track.mjs --site <host> --setup-app-store
```

The script does the following:
- reads `config.json` and `pages.json`;
- finds a Search Console credential: gcloud Application Default Credentials first, then the stored OAuth token;
- picks the property: the configured one, or one discovered in the user's account and written back to `config.json`;
- pulls page rows and page × query rows for the window ending yesterday, recent incomplete days included and named;
- with `conversions` in `config.json` (an iOS app), reads first-time downloads per page from App Store Connect (`references/connect.md`, «App Store installs»); it only reads, and never starts the report;
- writes `reports/<today>-track.md`, or `-2`, `-3` for a later run that day, and one `log.md` line naming that file. The first line of its output is the path it wrote; read that one.

When Search Console is connected, track also saves its raw page and page × query rows as `data/track-<window end>.json` for `improve`, and, when App Store Connect answered, the installs per page under `installs`. Only the default 28-day window is saved: a `--days 7` run writes its report and log line, but no snapshot, so `improve` always compares equal windows.

`--setup-app-store` starts the app's App Store Connect report once and does nothing else: it prints `ASC_SETUP_CREATED`, `ASC_SETUP_EXISTS`, `ASC_SETUP_FORBIDDEN` (the key may read but is not Admin, so it cannot start the report), `ASC_SETUP_NO_ACCESS` (the key has no access to reports at all), `ASC_SETUP_UNAUTHORIZED`, `ASC_SETUP_NO_KEY`, `ASC_SETUP_CONFLICT` or `ASC_SETUP_ERROR`, then one line in the owner's language, and exits 0 for the first two, 1 otherwise. Run it when the owner says «запусти отчёт App Store», never on your own in a scheduled run: under `SEO_MACHINE_UNATTENDED` it stops with `TRACK_SETUP_REFUSED` before it calls anything, and the run profile denies it.

A Search Console 403 has two causes, and the need line gives the fix for each in plain words, without the code; the log line keeps the code. `GSC_QUOTA_PROJECT` offers the owner the Google window («подключи Search Console», tier 2 in `references/connect.md`) or, to keep the gcloud sign-in, `gsc.quota_project` in `config.json` (tier 1); `GSC_NO_ACCESS` says the signed-in account has no access to the property. Signing in again with the same account fixes neither. When Search Console answers with an error, or has no property for the site, the report's first line reads «ошибка — Search Console: <code or cause>». It reads «нет данных — не подключено» only when no credentials exist.

Exit codes:
- 0: a report was written, connected or not;
- 1: an error was recorded in the report;
- 2: usage.

## Read the report, then talk

The report's title names the window in words («example.com · поиск за 1–28 ноября»), and the three-line head follows. «Что произошло» gives impressions, clicks and the share of impressions that came from queries with the product's name («с названием продукта 83 % показов»): a share of impressions, never of queries. Below it:

- **Контент** — every surface page and every machine page, with impressions, clicks, CTR, position and state. Below 30 impressions a page reads «рано судить — N из 30». A surface page with no row at all is still listed, at 0 impressions. It exists, and search has not shown it yet.

  With `conversions`, an «Установки» column follows the clicks: the app's first-time downloads through the page's App Store link, by its campaign. A page with no campaign (not a machine page) reads «—». A page Apple has no count for reads «меньше 5 — Apple не показывает»: Apple leaves out every count below 5. While `conversions.provider_token` is null, such a page reads «ещё не связана с App Store» instead: without `pt=` the App Store ties no install to a page. A machine page whose row recorded no campaign (its PR opened before `conversions`, so its link may carry no `ct=`) reads «не отслеживается» when it has no count. Before the first report exists the cells read «данные появятся через 1–2 дня после подключения»; with no key or no report started, «нет данных — не подключено»; after an App Store Connect error, «ошибка — App Store Connect». Under the table go two lines once data has come: that the numbers are first-time downloads for the days the data covers, that Apple hides counts below 5 and adds noise, and «со страниц N из M первых загрузок приложения за этот период». Days inside that range with no rows get «App Store Connect не прислал данных за …»; when one of Apple's report files failed to load and was skipped, «часть данных App Store Connect не загрузилась, поэтому установки за этот период могут быть меньше настоящих…» follows. Each row counts by its own `Date`, so a day two report files give counts once. The need line says what is missing, in the owner's words: the API key («подключи App Store Connect»), the report not started or stopped by Apple for inactivity («запусти отчёт App Store»), an Admin key when `--setup-app-store` was refused, a key App Store Connect refused or one with no access to reports, and the provider token, once, while `conversions.provider_token` is null. A rate limit, a 5xx, a dropped connection or a file that would not download reads «App Store Connect сейчас не отвечает: установки появятся в следующем отчёте»; any other failure asks for a session («подключи App Store Connect»). The need line never shows a code: the log line keeps it, adding `· установки N` (the pages' total) and `· App Store <code>` when there is one. No App Store failure stops the report.

  Rows go by impressions, most first. Past 30 pages the rest fold into one line: «…и ещё 368 страниц контента — у 4 есть показы». The state comes from `audit.json` when the audit found the page blocked: «закрыта от индексации (аудит <date>)» for `noindex`, «блокирует индексацию — <checks> (аудит <date>)» otherwise. Such a page will not collect impressions, so «рано судить» would be false. A live page sent to search engines and not indexed yet reads «отправлено 9 ноября, ещё не в индексе» until Search Console reports it indexed. When any audited content page is closed, a note follows: «аудит: 392 из 398 проверенных страниц контента закрыты от индексации». An old audit date means the state may be stale; offer a fresh `audit`.
- **Топ страниц** — every page with impressions, surface or not. On product sites the catalogue usually dominates. Say so instead of implying the content drives the traffic.
- **Запросы** — top 10 queries; the column «С названием» marks a query that contains the product's name. A high share means search knows the name but not the problems the product solves. That is the gap the content exists to close.

  The name is matched by `brand_terms` in `config.json`. Add the misspellings and transliterations people type («акме», «acme app», «akme» and «экми»), or those queries count as demand for the content.
- **Конверсии** — signups (and CTA clicks, when the export has them) per `seo-` ref, read from the CSV exports in `imports/` (`references/connect.md`); App Store installs are in «Установки» above, and Google Play installs still come from an export here. With no export, the section reads «нет данных — не подключено». With an export but no matching rows in the window, it reads «за период нет регистраций с ref seo-…». That is a real zero, not a gap. The section ends with its source files and, when they apply, «в файле нет дат — посчитано за всё время» and «пропущено строк: N». A file that cannot be read adds a need line, `ошибка — CSV_UNTERMINATED_QUOTE (imports/<file>)` or `IMPORT_TOO_LARGE`, and the rest of the report is still written.

When you summarize for the user:
- Lead with what changed and what it means for the reader-facing content, not the totals.
- Compare windows only when both are complete.
- Never call a submitted page indexed. If the user asks whether a page is in Google, URL Inspection answers it (`publish` records it).
- If «Что нужно от тебя» asks to connect Search Console, offer `connect` now.

Then hand off to `improve` (`references/improve.md`), which turns rows into actions.

## When nothing is connected

The report is still written: every metric reads «нет данных — не подключено», and the need line asks the owner in plain words to open a session and say «подключи Search Console». In that session, `connect` runs `node <skill-dir>/scripts/gsc-auth.mjs --site <host> --client <client_secret.json>`; the client file comes from tier 2 in `references/connect.md`. Once a client is stored, `--site <host>` alone re-authorizes. That is a valid weekly report for a site that has not connected Search Console yet. Do not fill the gap with estimates.
