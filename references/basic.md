# basic

Not every product needs a content machine. A bot found through Telegram, an app found in the App Store, a club tool used by forty people known by name: none of them wins readers by publishing guides every week. They still need search engines and AI assistants to read the site correctly when someone looks the product up by name. That is basic optimization: the technical base, the product's own pages described well, the webmaster tools connected. It takes one PR (on a hosted platform, a checklist the owner pastes) and about an hour, and it ends there until the numbers say otherwise.

The choice between the system and basic is made once, after the profile (`references/first-session.md`, «Fork · system or basic»). It is the agent's recommendation and the user's decision.

## Choose

Recommend **basic** when most of these hold:
- People find the product by its name or by recommendation, not by searching for the job it does. Check: autocomplete gives nothing for the job in the reader's words (two or three seeds in `research/seeds.txt`, then `research.mjs collect --site <host> --quick`, a minute), and Search Console, when connected, shows mostly brand queries.
- A store or a platform brings the people: Telegram, the App Store, Google Play, RuStore, the Chrome Web Store, a plugin catalogue. Then the listing is the search page, and work on it pays more than a blog.
- The audience is small and known by name: a club, a team, a lab.
- The product has one scenario and one page that describes it.

Recommend the **system** when two or more of these hold:
- Readers ask many questions of one shape («how to X with Y», «A vs B», «X for Z»), and the product has something real to show for each: data, a tool, a calculation, experience.
- People start a purchase or an install with a search, and choosing wrong costs them (money, health, legal matters, hours of setup).
- The pages ranking today are thin, and the product's agent can do better.
- The product owns data no one can copy.
- The owner can wait months: indexing and impressions take weeks, and the first clicks come after.

**Content system, after basic optimization.** Sometimes the system criteria hold, but the site cannot show it yet: the brand is a few weeks old, a marketplace (Etsy, Amazon, a store) brings the people today, and Search Console has no data. Then recommend «контент-система после базовой оптимизации»: basic now, and the system once the site gets 300 non-brand impressions over four weeks, the threshold `improve` already watches («Afterwards»). Record it as `"mode": "basic"` plus `"fork_note": "system_later"`; when the threshold is reached, improve's head recalls this choice.

**The red line.** When the system would need hundreds of pages and there is no real data behind each one, it becomes scaled content abuse by Google's spam policies ([Google Search Central](https://developers.google.com/search/docs/essentials/spam-policies#scaled-content)). Recommend basic then, and say why.

Show the user one screen: the recommendation, the two or three criteria it rests on, with what you checked («автокомплит по "фото еды калории" молчит; в Search Console 92 % запросов с названием»), and what the other path would cost them. Name the two paths the same way every time: «контент-система» and «базовая оптимизация». Ask «Берём базовую оптимизацию?», «Берём контент-систему?» or «Начнём с базовой оптимизации, а к контент-системе вернёмся на пороге?». Record the answer in `config.json` as `"mode": "basic"`, `"mode": "system"`, or `"mode": "basic"` with `"fork_note": "system_later"` (no `mode` reads as `system`, so older workspaces keep working).

## The basic path

### 1. Audit

`audit` already ran in Stop 1. Read its report again with one question: what stops a search engine or an AI assistant from reading the product's pages, and what makes the snippet weak? List every page the site wants found (home, pricing, the product's main pages, docs), at most 25; for a bigger site, the templates behind them.

### 2. The fixes, as one PR

One branch `seo-basic/fixes` in a worktree cut from `origin/<default branch>`, one PR, which the agent merges after the owner's «ок» (with `"merge_by": "owner"`, the owner merges). Both names sit outside what `pr.mjs` uses (`seo/<page-id>`, `worktrees/<page-id>`), so a later switch to the system never meets a leftover. The PR carries only what search reads, and only what the audit or your reading of the raw HTML showed missing or wrong:

| What | The bar |
|---|---|
| `<title>` | unique per page, the product's name plus what the page is about, about 30–60 characters |
| `<meta name="description">` | unique per page, says what the reader gets, about 70–160 characters |
| One `<h1>` | the page's subject in the reader's words |
| Canonical | absolute, pointing to the page itself |
| `lang` on `<html>`; `hreflang` when the site has several languages | the page's language |
| Open Graph | `og:title`, `og:description`, `og:image`, `og:url`, so a shared link has a card |
| JSON-LD | `Organization` or `Person` on the home page; `SoftwareApplication` (with the store link) or `Product` where it fits; `WebSite` with the name. Only facts the site states: no invented ratings, prices or reviews |
| `sitemap.xml` | every page that should be found, absolute URLs, named in robots.txt |
| `robots.txt` | search crawlers and AI retrieval crawlers allowed (Googlebot, Bingbot, YandexBot, OAI-SearchBot, ChatGPT-User, PerplexityBot, Perplexity-User, Claude-SearchBot, Claude-User); Google-Extended (whether Gemini may use the pages) and training crawlers are the owner's choice, ask; the `Sitemap:` line |
| Raw HTML | the text a reader needs is in the HTML before JavaScript runs. A client-only SPA whose pages are empty without JS gets one line in the PR body naming prerendering as the fix; never rebuild the app in a basic PR |
| IndexNow key file | `<key>.txt` at the site root (`references/connect.md`), unless the product already pings after deploys |

Rules for this PR:
- Change markup, metadata, `sitemap.xml`, `robots.txt` and the IndexNow key file only. Never the app's logic, routes, dependencies or build config. A fix that needs one of those becomes a line in the PR body for the owner.
- `pr.mjs` serves content pages and refuses these paths, so this PR goes through the agent's ordinary git: a worktree at the workspace's `worktrees/_basic`, `git add` of the named files only, `gh pr create`. Never push to the default branch, never force-push, and never merge by hand: the merge goes through `publish.mjs --basic` or `pr.mjs merge --basic` after the owner's «ок».
- From the report's «Как сайт читают ИИ-агенты» this PR takes checks 1 and 9 (robots.txt) after asking the owner, 3 (one `<main>`, one `<h1>`) when only markup changes, and 7 once the `.md` addresses answer 200. The rest needs routes or server configuration: name the first failed check to the owner and give them `reports/<date>-agents.md` (`references/agents.md`, «Who fixes what»).
- Interactive sessions only. A scheduled run never edits product code; it reports what the audit found.
- The body follows `templates/pr-body-basic.<ui_locale>.md`: each change with the page and the before/after text of titles and descriptions, so the owner reads the snippets, not the diff, and the three answers for this PR.
- Texts follow `profile.md`: the voice sample, the red lines, the reader's words.
- A site on a hosted platform has no repo to change: the same table becomes a checklist («Sites on a hosted platform» below).

Check locally before opening it: build the site, serve it, and run `audit.mjs --preview` (`references/audit.md`) on the changed pages.

Right after `gh pr create`, and after every later push to the branch, record the PR: `node <skill-dir>/scripts/pr.mjs record --site <host> --basic --pr <PR url> --url <page URL> [--url <page URL> …]`, naming the changed pages (at most 25, https on the site's origin). It writes `basic.json` with the PR's head, the time and the pages, and first rewrites the body's «Правки подходят» answer and its comment line for `merge_by` (`gh pr edit`): with `"owner"` they become the merge button and lose the promise that an «ок» merges, so write the body from the template as it is. An «ок» in the PR counts only when it was written after the last record, so a push after the owner's OK voids it, as on a page PR.

**The owner's OK and the merge.** The owner writes «ок» in the PR, or an approving review, and the next `publish.mjs --site <host> --basic` merges it, with the checks a page PR passes (`references/publish.md`, «Merge after the OK»): open at the recorded head, not a draft, no «Пока не мержи» first line, every check green, mergeable, brought up to date with the base without force when it falls behind. A request written after the OK holds it, and the report asks for a session. When the PR moved past the recorded head (a push nobody recorded) and the owner's «ок» came after the record, that «ок» stands for the recorded head: the merge holds with the fix in `merge_hold.detail`, and the report asks for a session, which runs `record --basic` for the new head, shows the owner what changed and asks for an «ок». When the owner says «ок» in this session instead, in their own words, show them the PR's head as 7 characters (`head` in `basic.json`) and record it with `node <skill-dir>/scripts/pr.mjs approve --site <host> --basic --head <sha> --said "<the owner's words>"`, which refuses when the PR moved past that head, then run `publish.mjs --site <host> --basic` or `pr.mjs merge --site <host> --basic`; a scheduled run never runs `approve`. With `"merge_by": "owner"` nothing merges here: the owner presses merge, and `publish --basic` notices it.

When the PR is open, log the stop so a later session waits for the merge instead of starting over: `node <skill-dir>/scripts/log.mjs --site <host> first-session "шаг 2 из 2 — базовая оптимизация · PR https://github.com/acme/web/pull/7"`. Then log that step 4 waits for the owner: `node <skill-dir>/scripts/log.mjs --site <host> basic "шаг 4 ждёт — PR <url>"`, or for a checklist `node <skill-dir>/scripts/log.mjs --site <host> basic "шаг 4 ждёт — чеклист у владельца"` (in English, `step 4 waiting — …`). It writes `- 2026-11-29 21:40 UTC · basic · шаг 4 ждёт — чеклист у владельца`. While it is the latest `basic` line, `run` prints `hold basic — шаг 4 ждёт с 2026-11-29: чеклист у владельца`, so a scheduled session does not ask again; the line step 4 logs after the merge or the paste ends the wait. After 14 days of waiting, `run` prints `due basic — шаг 4 ждёт с 2026-11-29: чеклист у владельца — больше 14 дней, спроси владельца, что с этим`: ask the owner once, in plain words, whether the checklist or the PR is still coming, then log the answer as a new `шаг 4 ждёт — …` line, which holds step 4 for another 14 days, or drop the wait with a `basic` line that says why.

### Sites on a hosted platform

A store or a site on Shopify, Framer, Webflow, Tilda or Wix has no repo the skill can change: `detect` ran with `--no-repo`, and `surface.md` says «Hosted platform, no repo». Step 2 then gives a checklist instead of a PR: `reports/<date>-basic-checklist.md`, following `templates/checklist-basic.<ui_locale>.md`, with the exact texts the owner pastes into the platform's SEO fields, page by page.

On Shopify each field has its place:
- products, collections, pages and blog posts: «Search engine listing» at the bottom of each item's page in the admin (page title, meta description, URL handle);
- the home page: Online Store › Preferences (homepage title and meta description).

Framer, Webflow, Tilda and Wix keep the same two texts in each page's SEO settings.

What the owner cannot change from those fields goes to the checklist's «needs a theme edit or the platform» list, one plain line each, in the owner's words as the template has them (no JSON-LD, IndexNow or h1; file names such as `robots.txt.liquid` stay):
- the logo and the social profiles in the JSON-LD (`logo`, `sameAs`): the theme writes that markup;
- `robots.txt`: on Shopify it changes only through the theme file `robots.txt.liquid`;
- what `sitemap.xml` lists: the platform builds it, and a page leaves it only when it is hidden or unpublished;
- the IndexNow key file: the platform serves no file at the site root, so leave `indexnow` out of `config.json`; `publish` then sends nothing to IndexNow and its basic report says «быстрая отправка в поиск не сделана — на сайте нет файла-ключа», while Search Console and the sitemap still carry Google;
- the page's `<h1>`: the theme template sets it.

The theme may add « – Brand» to every title. After pasting, the owner checks one page in the platform's preview or on the live site, and step 4's audit checks them all.

Read a hosted store politely: Shopify answers a burst of requests with 429 and then a bot check that lasts longer with every early retry. `audit`, `detect` and `publish` pace their requests and wait out one 429 themselves; never fetch the site in a loop of your own, and when a script reports «сайт временно ограничил запросы», leave the site alone until the next session.

### 3. Connect

- **Search Console** (`references/connect.md`): connect it now, so step 4 can submit the sitemap and `track` reads the site from then on. A site on a hosted platform verifies through DNS or the platform (`references/connect.md`, «A site on a hosted platform»). Not connected is fine: step 4 then names it under «Что нужно от тебя».
- **Bing Webmaster Tools** and, for a Russian-speaking audience, **Yandex Webmaster**: offer them as optional; each takes a few minutes by hand (`references/publish.md`, «By hand, when the user has the accounts»).

### 4. After the merge or the paste

A recorded PR goes through `node <skill-dir>/scripts/publish.mjs --site <host> --basic` first. While the PR is open, that pass only merges it after the owner's OK and sends nothing, because the fixes reach the site with the deploy. A pass that merges the PR logs `basic "шаг 4 ждёт — деплой после merge PR <url>"`, and its report says «смержил PR #7 30 ноября по «ок» от <login>; страницы проверю и отправлю в поиск после деплоя». A scheduled run makes `publish` due for the recorded PR on every run until its pages answer: the next pass after the deploy checks them, submits them and logs `basic "PR #7 смержен, страницы отвечают 200 · <what was sent>"`, which ends step 4's wait. In an interactive session, wait for the deploy, then go on with the steps below.

1. Run `audit.mjs` on the live pages. The fixes count as done when the hard checks pass and the titles and descriptions on the live site are the ones in the PR or the checklist. When the site limits requests, the audit is not finished: it keeps what it read, stays due, and exits 4 when not a single page was read; leave the site until the next session and never re-run it in a loop.
2. Submit them with `node <skill-dir>/scripts/publish.mjs --site <host> --basic`, which takes the pages the PR recorded; after a checklist, which records nothing, name the changed pages with `--url <url> [--url <url> …]` (at most 25, on the site's origin). It checks each page answers 200, submits the sitemaps named in robots.txt to Search Console when their content changed, reads URL Inspection, and pings IndexNow once the key file is live, unless `config.json` says the product already pings. Receipts go to `.cache/receipts.json`, so a repeat sends nothing new. Never build these calls by hand.
3. Log what the report says happened, for example `node <skill-dir>/scripts/log.mjs --site <host> basic "PR смержен, аудит чистый, sitemap отправлен"`, which writes `- 2026-11-29 06:10 UTC · basic · PR смержен, аудит чистый, sitemap отправлен`. Write «sitemap отправлен» only when the publish report shows the submission.

### 5. Store listings

When a store brings the people, the listing is the page that ranks. Offer to draft it from `profile.md` and the reader's words: the name and subtitle (App Store: 30 characters each; RuStore: name up to 30, subtitle up to 80), the App Store keyword field (100 characters, comma-separated, no words repeated from the name), the first lines of the description, and the screenshot captions. The owner pastes it into the store console; the skill never logs into a store.

## Afterwards

On `"mode": "basic"`, `run` keeps `track` weekly and `audit` monthly and never schedules `research`, `strategy` or `write`. `improve` writes no page proposals: it watches one number, at least 300 Search Console impressions over four weeks on queries without a brand term (counted as `references/improve.md` counts them, hidden queries included), and when that holds its head proposes the system with the number and the top three non-brand queries (`references/improve.md`, «A site on basic optimization»). A store listing that has hit its ceiling while the owner wants more is the other reason to switch; no script sees it, so raise it in conversation. The user switches by setting `"mode": "system"` and running Stop 2 (`references/first-session.md`).

End the path with the three-line head (SKILL.md): what was fixed and where, what to watch, what the owner needs to do («прочитай PR и напиши «ок» в PR — я смержу сам», or «скажи мне «ок» здесь»; with `"merge_by": "owner"`, «нажми Merge в PR»; add the site in Search Console if they have not). Then give the loop contract (`references/first-session.md`, «Before the user leaves: the loop contract») in its basic form: a weekly track report and a monthly audit, no drafts and no spend, about five minutes a week, and the exact schedule command.
