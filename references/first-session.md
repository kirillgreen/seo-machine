# First session

The user brings one thing: the site URL (plus the repo path, or word that the site has no repo). The session has three stops, or two when the product takes basic optimization (the fork after Stop 1). Each one ends with a `log.md` line written by `scripts/log.mjs` (SKILL.md), so the user can leave and resume. The call always names the site, `--site <host>`, and passes the message as one quoted argument; each stop below shows it. A later session reads the log and continues from the stop it names.

Time the stops honestly. Profile is about 10 minutes, most of it the interview. Strategy is about half an hour of your work, longer on a big niche or without parallel agents, most of it the pain and interest map: 6–9 research threads, run in parallel where the host allows it, then measured demand on seeds from the map, the formats, and `STRATEGY.md`. The user answers the interview and may leave; tell them so, and that you call them back for the marks, which take a few minutes. Say it in their words: «Дальше я около получаса исследую твоих читателей и спрос, дольше, если ниша большая. Ты можешь уйти; позову, когда нужно будет отметить форматы и кластеры, это минут пять». First page is about 15 minutes. Tell the user the stop number as you go: «шаг 1 из 3».

## Stop 1 · Profile

1. Run `git -C <repo> fetch origin`, then `node <skill-dir>/scripts/detect.mjs --site <url> --repo <path>`. A site with no repo, such as a store on Shopify or a site on Framer, Webflow, Tilda or Wix, takes `node <skill-dir>/scripts/detect.mjs --site <url> --no-repo`: `detect` reads only the site, records no repo and writes `surface.md` as «Hosted platform, no repo», with no scaffold. With neither flag, `detect` takes the current folder only when it is a git checkout outside the skill; from the skill's own folder, a folder inside it or inside another checkout of the skill, it stops with `DETECT_SKILL_DIR`, from a folder that is not a checkout with `DETECT_NEEDS_REPO`, and both ask for one of the two flags. A `--repo` that points at the skill stops with `DETECT_SKILL_DIR` too. When the site limits requests (429), `detect` stops with `DETECT_RATE_LIMITED` and writes nothing: run it again a few minutes later.

   `detect` reads the checkout's files, and a checkout behind its remote gives wrong answers: on one landing it named a served folder the live site no longer used. After the fetch, `detect` compares HEAD with `origin/<default branch>` and prints `warn checkout — N commits behind …` when the checkout lacks commits; the log line then ends in `· behind origin/main N`. Do not pull into the user's checkout yourself, since it may hold their uncommitted work: ask them to update it, then run `detect` from that checkout again. Never run `detect` from a scratch or page worktree: the first run records its path as `repo`. `detect` refuses to record a folder under `<workspace>/worktrees` or a linked git worktree and prints `warn repo — …` instead. When the repo's `origin` remote is not on github.com (GitLab, a local folder, no remote at all), `detect` prints `warn github — origin is …, not a github.com remote`: `pr.mjs` opens PRs with `gh`, so ask the user in this stop for the GitHub repo the PRs go to, as `owner/name`, and record it as `github_repo` in `config.json`. Asked later, it stops the first page at `PR_NOT_GITHUB` after the page is written. A Next app whose `middleware.*` or `proxy.*` runs on `/blog/…` gets `warn middleware — <file>: matcher …`: it can redirect or rewrite the new pages, so ask the user in this stop, as `references/surfaces/nextjs-app.md` says. Unless `config.json` sets `merge_by` to something other than `agent`, `detect` also asks `gh` whether the default branch's ruleset or branch protection requires an approving review (it only reads: `gh api repos/<owner>/<name>/rules/branches/<branch>`, then `…/branches/<branch>/protection`) and prints `warn review — GitHub requires N approving reviews on <branch>` when it does. The agent merges with the owner's own `gh` login, and GitHub never counts an approval from the PR's author, so no page PR could merge. Tell the owner in this stop, in plain words and in `ui_locale`, with this sentence and the branch name put in: «Правила ветки main на GitHub требуют, чтобы каждый PR одобрил кто-то ещё. Свои PR я открываю от твоего имени, а одобрение автора GitHub не засчитывает, поэтому смержить их сам я не смогу. Выхода два: отключи обязательное одобрение в настройках ветки на GitHub (Settings → Rules или Branches), и я буду мержить PR после твоего «ок»; или мержи каждый PR сам, и я запомню, что мержишь ты.» / “GitHub’s rules for the main branch require someone else to approve every PR. I open the PRs under your account, and GitHub never counts the author’s approval, so I cannot merge them myself. There are two ways out: turn off the required approval in the branch settings on GitHub (Settings → Rules or Branches), and I merge each PR after your “ok”; or merge each PR yourself, and I note that you merge.” When the owner picks their own merge, record `"merge_by": "owner"` in `config.json`; when they turn the rule off, run `detect` again, and the line is gone.

   It reads robots.txt, the sitemaps, the home page and the repo's Markdown, then writes:
   - `pages.json`;
   - `inventory.json`;
   - a draft `surface.md` marked `status: inferred`, or `status: none` when the repo has no content folder or there is no repo (`--no-repo`: «Hosted platform, no repo», nothing more). With a repo and no content folder it names the stack, the folders the site serves (`served_dirs`) and the scaffold that fits (`suggested_scaffold`), and `inventory.json` carries the same two fields. A run that finds no surface leaves an existing `surface.md` alone unless it says `status: none`, and writes its text to `surface.inferred.md`: compare the two, because a run from the wrong checkout finds nothing;
   - a seed `config.json` with `origin` and `repo` (no `repo` with `--no-repo`).

2. Show the user one screen of what you found, in plain words and without the skill's own terms («поверхность», «скаффолд», `surface.md`). Build it from `inventory.json` and `surface.md`:
   - what the site publishes: pages, collections with counts («каталог `/yacht/` — 13 731 страница»), and whether the sitemap is in place;
   - where new articles would live: the folder and the address, one line per folder a site writes into (a site can have two, for example articles and card sets). If the routes read `not detected — confirm in the interview`, ask once where a page from that folder appears on the site. Folders under «Not page surfaces» are not offered;
   - how the site is built: the build command and the folder it puts the files in.

   For example:

   ```
   Вот что я нашёл на сайте и в репозитории:

   - На сайте одна страница, блога нет. Карта сайта на месте, в ней один адрес.
   - Сайт собирается командой `npm run build`, готовые файлы лежат в `landing-static/`.
   - Новым статьям пока негде жить. Если дойдём до статей, предложу маленький блог по адресу example.com/blog/.

   Так? Если что-то не так, поправь.
   ```

   Correct `surface.md` from the answer, remove the folders the user excluded, then set `status: confirmed`. A surface left in `surface.md` without routes in `inventory.json` cannot get a PR: record the confirmed route in that surface's `routes` list in `inventory.json` too. Ask nothing about IndexNow: `detect` already looked for the product's own ping, and a second ping does no harm (`references/connect.md`, «IndexNow»).

   A site with no repo gets a shorter screen: what the site publishes, and one line that its pages change in the platform's admin, so the fixes come as a checklist. Skip where new articles would live and how the site is built: they have no answer there.

   When there is no surface at all, say so plainly, as in the example. A line `note markdown — <folder> <count>, …` names up to three folders of Markdown files without a title in frontmatter, which `detect` skipped (`skipped_markdown` in `inventory.json`). When the site serves them as pages, the product builds them from its own data, like a catalog: ask the user how, and treat them as product pages, never as a blog to write into. Ask nothing about a blog scaffold here: it belongs to the content system, at the start of Stop 3, after the fork has chosen it.

3. Run `audit` (`references/audit.md`) on the home page and the surface pages (on a site with no surface, the store's own pages) before the interview, so the questions can cite what it found. First add `"ui_locale"` (the language of this conversation, `ru` or `en`) to `config.json`: the audit writes its report in that language, and without it the report comes out in English. A blocking finding goes into the session summary, because a page that cannot be indexed wastes the first page. So does the first failed check of «Как сайт читают ИИ-агенты» when it is one of 1–4 (`references/agents.md`): it means ChatGPT or Claude cannot read what gets written.

4. Interview: **at most 10 questions**, in reader language, one or two at a time. Never ask what you can detect. Ask in `ui_locale`; the Russian wording is in `templates/interview.ru.md`, the English in `templates/interview.en.md`. Under each question, say in one line what you already found that bears on it (the page title, the store link, the site's language), so the owner answers in one pass. The stack, routes, locales and build commands are confirmed, not asked.

   1. Кто читает? Who arrives from search, in one sentence about their situation, not a demographic. Read the minimum age first: the product's terms, its App Store or Google Play listing (the age rating), the signup page. Ask only when none of them says it, and never portray or write for readers below it. A 16+ service gets no pages for an exam taken at 15.
   2. Что этот человек пытается сделать в момент поиска? The job, in their words.
   3. Что он должен сделать дальше в продукте? The product action a good page leads to. This becomes the CTA and its `?ref=seo-<page-id>` tag. When the answer names links every page must carry (a store listing, the web app), they go into `config.json` as `next_step_links`; an App Store link goes in bare, and the app gets `conversions` too.
   4. Чего мы никогда не говорим? Red lines: claims, tone, competitors, promises.
   5. Дай кусок текста, который звучит как ты. A voice sample: a paragraph from the site, a post, a message.
   6. Кто конкуренты в поиске? Two to five sites the reader would otherwise land on.
   7. Для каких рынков и языков пишем? The page locales and their markets. Each page locale gets `market` (hl/gl).
   8. Сколько страниц ты готов прочитать и когда? The cap and the rhythm: as they come, or one sitting a week. The default is 1, and every page is a PR the user reads. A weekly sitting of N sets `caps.pages_per_week` to N: the weekly run writes the batch before the sitting, each page its own PR. Room for open PRs follows the weekly cap unless the user sets `caps.open_prs`.

   9. Где твои читатели говорят о своей задаче? Forums, communities, chats, reviews of competing products: the voice-of-the-customer thread of the pain and interest map starts there.
   10. Что ты уже знаешь об их болях? What the owner already hears, and whether they can share support mail; it feeds the map, names left out (`references/research.md`, «The pain and interest map»).

   Write `profile.md` from the answers in the user's words. When the answers come from the owner's documents instead of a conversation, mark each with its source and leave the gaps for the owner, as the last section of the interview template says: the profile is final only after the owner confirms it. The minimum age from question 1 gets its own line: strategy and the gates read it. Then complete `config.json`: `detect` wrote `origin` and `repo`, and you added `ui_locale` before the audit; now add `page_locales`, `brand_terms`, `caps`, `competitors`, `demand` and, when question 3 named them, `next_step_links`. When one of them is an App Store link, add `conversions` as well. When the repo's default branch is not `main`, record it as `default_branch`: `git -C <repo> symbolic-ref --short refs/remotes/origin/HEAD` names it. Every key the scripts read, with its shape:

   ```json
   {
     "origin": "https://example.com",
     "repo": "/Users/you/code/example-web",
     "default_branch": "main",
     "github_repo": "you/example-web",
     "ui_locale": "ru",
     "page_locales": [
       { "locale": "en", "market": { "hl": "en", "gl": "us" } },
       { "locale": "ru", "market": { "hl": "ru", "gl": "ru" } }
     ],
     "brand_terms": ["Example", "Экзампл"],
     "next_step_links": ["https://apps.apple.com/app/id1234567890", "https://app.example.com/signup?ref=seo-<page-id>"],
     "conversions": { "type": "app_store", "app_id": "1234567890", "provider_token": null, "campaign_prefix": "seo-" },
     "caps": { "pages_per_week": 1, "open_prs": 2 },
     "publish": { "index_check_days": 3 },
     "competitors": ["https://rival-one.com", "https://www.rival-two.com"],
     "demand": { "provider": "free" },
     "research": { "autocomplete": true },
     "gsc": { "property": "sc-domain:example.com", "quota_project": "example-seo" },
     "indexnow": { "key": "3f9c2b7e8a1d4c6f9e0b5a7d2c4e6f80" },
     "merge_by": "agent",
     "mode": "basic",
     "fork_note": "system_later",
     "scaffold": "static-html",
     "scaffold_public_dir": "public"
   }
   ```

   - `origin`: the site's address. `detect` writes it.
   - `repo`: the product repo's path. `detect` writes it; a site with no repo has none.
   - `paste_path`: only on a site with no repo that takes the content system: where the platform puts a new page, `/` (Tilda) or `/blogs/<blog>/` (a Shopify blog), as in `"paste_path": "/blogs/news/"`. The paste pack and `validate-page` build the page's address from it; absent, it reads as `/`.
   - `default_branch`: only when the repo's default branch is not `main`.
   - `github_repo`: `owner/name`, only when the repo's `origin` remote is not a github.com URL; PRs go there. Ask for it in Stop 1, when `detect` prints `warn github`, never at the first PR.
   - `ui_locale`: the language of this conversation, the reports and the log, `ru` or `en`.
   - `page_locales`: one entry per language the pages are written in, from question 7. `market.hl` is the search language and `market.gl` the country code in lower case; research asks autocomplete per market, and paid demand data needs `gl`. Each locale takes one `gl`: for a language read in several countries (a store selling in English across the EU and the US), pick the country most buyers come from and name the others in `profile.md`.
   - `brand_terms`: the product's name and its spellings. A query that contains one is a brand query and never a target.
   - `next_step_links`: the links question 3's answer asks for on every page, each an https URL written as `profile.md` gives it, with `<page-id>` where it asks for `?ref=seo-<page-id>`. An App Store link goes in bare, `https://apps.apple.com/app/id<app id>`, never with `?ref=`, which the App Store drops: with `conversions` the page carries it with `pt` and `ct`. `validate-page` fails a page that lacks one (`next_step_link`). Leave the key out when the product renders the CTA itself.
   - `conversions`: only for an app installed from the App Store. `app_id` is the digits after `id` in its store link; `provider_token` is the number after `pt=` in a campaign link from App Store Connect, `null` until the owner gives it; `campaign_prefix` stays `seo-`. `track` then reads installs per page from App Store Connect with the owner's API key, whose environment variable names `asc_env` can change (`references/connect.md`, «App Store installs»). Google Play has no such block: its installs come from an export in `imports/`.
   - `next_step_links_lanes`: these links apply to Lane A pages, and a Lane B page links to a guide instead (`references/write.md` §3); when profile.md's next step says «every page», ask once whether that includes Lane B, and on yes add `"next_step_links_lanes": ["A", "B"]`.
   - `caps`: `pages_per_week` from question 8, 1 when the user gives no number. Add `open_prs` only when the user sets it; otherwise it follows the weekly cap.
   - `publish`: `index_check_days`, how many days a submitted page waits before a scheduled run checks its index again, and a page no engine takes or a closed PR before the next try; 3 when left out. Add it only when the user asks for another pace.
   - `competitors`: the sites from question 6, each as `https://` and the host its home page ends up at. Research reads their sitemaps.
   - `demand`: `provider` is `free` until the user connects a paid one; `dataforseo` also needs `cap_per_run` and `cap_per_month` (`references/connect.md`).
   - `research`: `"autocomplete": false` turns autocomplete off. Leave the key out otherwise.
   - `gsc`: `track` or `research` writes `property` once they find the site in Search Console; add `quota_project` only when Google asks for one (`references/connect.md`). When the owner answers «не сейчас» to Search Console, write `"gsc": "later"` instead: no script then tries credentials it finds on the machine, and Search Console reads «нет данных — не подключено» until the owner connects it.
   - `indexnow`: `key` arrives with the setup PR. Leave `product_pings` out: when `detect` finds the product's own IndexNow code, `publish` already leaves pinging to the product. Add `"product_pings": true` only when the owner says the product pings after every deploy in a way `detect` cannot see (`references/connect.md`).
   - `merge_by`: who merges a page PR once the owner has read it. `agent`, the default with no key: the owner writes «ок» in the PR or says it in the session, and `publish` merges the PR when its checks are green (`references/publish.md`, «Merge after the OK»). Write `"owner"` only when the owner wants to press merge himself; any other value reads as `owner`.
   - `mode`: `system` or `basic`, from the fork after this stop; no key reads as `system`.
   - `fork_note`: `"system_later"`, only beside `"mode": "basic"`, when the fork chose «контент-система после базовой оптимизации»; `improve` recalls that choice when the site reaches its threshold (`references/basic.md`, «Choose»).
   - `scaffold`: only after the user's yes to a blog scaffold at the start of Stop 3.
   - `scaffold_public_dir`: the folder the host serves, relative to the repo root; only with `"scaffold": "static-html"`, and kept after the scaffold is merged so later pages can carry their generated HTML.
   - `scaffold_package_dir`: the Next app's folder in a monorepo, relative to the repo root, as `suggested_scaffold.package_dir` names it: `"scaffold": "nextjs-app", "scaffold_package_dir": "apps/web"`. Only for an app off the repo root, and never beside `scaffold_public_dir`, which belongs to static-html.

5. Log the stop: `node <skill-dir>/scripts/log.mjs --site <host> first-session "шаг 1 из 3 — профиль готов"`, which appends `- 2026-11-29 03:07 UTC · first-session · шаг 1 из 3 — профиль готов`.

## Fork · system or basic

After the profile, decide with the user whether the product needs the content system, «контент-система» (Stops 2 and 3), or basic optimization, «базовая оптимизация»: the technical base and the product's own pages described well, in one PR or, on a hosted platform, one checklist (`references/basic.md`). Use exactly these two names in Russian, the question included. A site on a hosted platform usually starts with basic optimization; the content system is open to it too, and its pages then go out as paste packs the owner pastes (`references/write.md`, «A site with no repo»). Recommend one from the criteria there, with what you checked, and ask; the third form, «контент-система после базовой оптимизации», starts with basic and returns to the system at the threshold. Record the answer as `"mode"` in `config.json`, with `"fork_note": "system_later"` for the third form. On `basic`, follow `references/basic.md` instead of Stops 2 and 3; the session then has two stops, and the log names them «шаг 2 из 2 — базовая оптимизация». Log the choice with `scripts/log.mjs`: `node <skill-dir>/scripts/log.mjs --site <host> first-session "развилка — базовая оптимизация, продукт находят по названию"`, which appends `- 2026-11-29 03:12 UTC · first-session · развилка — базовая оптимизация, продукт находят по названию`.

## Stop 2 · Strategy

The order is fixed: map → demand → formats → `STRATEGY.md` → marks.

1. **The pain and interest map**, deep, in the first session too (`references/research.md`, «The pain and interest map»): 6–9 threads, in parallel subagents where the host allows it, each writing `research/pain-map/<NN>-<slug>.md`, then the report `reports/<date>-pain-map.md`. It must pass `node <skill-dir>/scripts/research.mjs check-map --site <host>` before anything below starts.
2. `research --quick` (`references/research.md`): seeds from the map's quotes and the profile, autocomplete per market, Search Console queries when connected, and SERP reading for the top 3–5 clusters. Cluster only the rows that match those candidates and leave the rest blank.
3. **Formats**, then `STRATEGY.md` with the decision block on top: the «Форматы» table first, then the clusters, each naming its format (`references/strategy.md`). `node <skill-dir>/scripts/strategy.mjs check --site <host>` must pass before you show it.
4. The user marks formats and clusters «да / нет / позже» in one pass, in the file or in chat. Read the marks back into `plan.md`, grouped by format.
5. Log: `node <skill-dir>/scripts/log.mjs --site <host> first-session "шаг 2 из 3 — стратегия, кластеры отмечены"`, which appends `- 2026-11-29 04:05 UTC · first-session · шаг 2 из 3 — стратегия, кластеры отмечены`.

## Stop 3 · First page

1. With no surface (`surface.md` says `status: none` and `inventory.json` names a `suggested_scaffold`), start with the scaffold. The first page ships together with a small blog scaffold in one PR. Follow the recipe `suggested_scaffold` names in `inventory.json`: `references/surfaces/nextjs-app.md` for a Next.js App Router app, `references/surfaces/static-html.md` for a Vite or React SPA, a static landing or an Express app that serves a folder (`served_dirs` lists the candidates, best first). A stack neither recipe fits gets no scaffold: say so and stop. `detect` marks one such stack itself, a Next.js app on the Pages Router: `suggested_scaffold` reads `"name": "none"` with the `reason`, and `why` says how it decided. Offer the ways forward `references/surfaces/nextjs-app.md` lists for it instead of only stopping. In a monorepo `package_dir` names the Next app under `apps/` or `packages/`: the scaffold goes into that folder, and its yes also records `"scaffold_package_dir": "<package_dir>"` (`references/surfaces/nextjs-app.md`, «A monorepo»). Describe the folder, the route and the sitemap entry in plain words, and wait for the user's yes before writing any of it. That yes is recorded in `config.json` as `"scaffold": "nextjs-app"`, or as `"scaffold": "static-html"` together with `"scaffold_public_dir": "<the served folder>"`; without it, `pr.mjs` refuses the scaffold's files.
2. Pick the top «да» cluster in `plan.md`.
3. Write a brief, then a draft, then run the gates (`references/write.md`), then open a PR. With no surface, the scaffold and the page go in one PR; it is still «шаг 3 из 3».
   On a site with no repo there is no scaffold and no PR: the draft lives in `drafts/<page-id>.md` and the stop ends in a paste pack, which the owner reads and says «ок» to (`references/write.md`, «A site with no repo»). Its step line names the pack instead of a PR: «шаг 3 из 3 — пакет для вставки reports/<date>-page-<page-id>.md».
4. Log: `node <skill-dir>/scripts/log.mjs --site <host> first-session "шаг 3 из 3 — PR https://github.com/acme/web/pull/42"`, which appends `- 2026-11-29 04:30 UTC · first-session · шаг 3 из 3 — PR https://github.com/acme/web/pull/42`.

## Before the user leaves: the loop contract

One screen. Put the numbers in, never placeholders.

- **What runs when:** a weekly report plus up to N drafts as PRs. After the user writes «ок» in a PR, the next run merges it once its checks are green (with `"merge_by": "owner"`, the user merges), then checks the page is live and submits it.
- **What it never does:** merge without the user's «ок», deploy, or spend beyond the cap (zero on the `free` demand provider).
- **What it needs from the user:** read the PRs and answer each with «ок», what to change, or a close, about 15 minutes a week. On a site with no repo: read each paste pack and say «ок», paste the page and send its address.
- **What a scheduled run costs** from their subscription: duration and model, from `log.md` once there is a run.
- **The exact schedule command** for their setup (`references/run.md`).

Offer `connect` (`references/connect.md`) here if Search Console is not connected yet. «Не сейчас» goes into `config.json` as `"gsc": "later"`. `run` offers it again in week 1.
