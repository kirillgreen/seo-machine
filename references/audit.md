# audit

Answers whether search engines and AI assistants can read the site and its content pages. A page that cannot be indexed wastes every hour spent writing it, so `audit` runs in three situations:
- in the first session, before the first page;
- after a deploy;
- monthly.

## Run

```
node <skill-dir>/scripts/audit.mjs --site <host> [--url <url>]... [--limit 25]
     [--no-agents | --agents-only] [--compare]
```

The run also checks how AI agents read up to four of these pages: ten checks, a score and fix prompts, described in `references/agents.md` with the three agent flags. They come after everything else and never change the status or the exit code.

With no `--url`, it checks the home page and the surface pages in `pages.json`, up to the limit. The order makes a short sample show every surface in the language most readers see: the home page first, then the surface pages in the default locale of `inventory.json`, alternating between surfaces (one from each, then the next of each), then the remaining surface pages the same way. Without a default locale or surfaces in `inventory.json`, the surface pages go in `pages.json` order. On `"mode": "basic"`, or when `pages.json` has no surface page (a store, a landing, a site on a hosted platform), there is nothing to sample by surface: the run takes every `pages.json` row up to the limit, whatever its `surface` flag, as a store shows itself: the home page, collections or sections, products, other pages, blog posts. A file the sitemap lists, such as `/agents.md`, `/feed.xml` or an image, is skipped; a dot elsewhere, as in `/products/ball-1.5m`, is still a page. Rows that differ only by a trailing slash or by tracking parameters (`utm_*`, `variant`, `fbclid`, `gclid`) count as one page; any other query, such as `?p=12`, routes to a page of its own. Explicit `--url` targets keep the order given. The report says when it checked fewer than exist: «проверено 25 из 40 страниц».

The run reads the site politely: a few requests a second at most. A hosted store answers a burst with 429 and then a bot check (403), and every early retry restarts the block, so on the first 429 of the run the script waits as long as `retry-after` says (a minute when the header is missing, never more than 90 seconds) and asks once more. A second 429 anywhere in the run, a longer window, or a 403 within five minutes of a 429 means the site limits requests for now: nothing more is requested, the report keeps the pages read so far and says «сайт временно ограничил запросы, повторю на следующем запуске», and the site checks not reached read «пропущено — сайт ограничил запросы». Such an audit is not finished: the run returns status `limited`, logs the line under the stage `audit limited`, which `run` does not count, so the next session still has the audit due, and exits 4 when not a single page was read. `audit.json` gets only the pages read.

Before trusting itself, the script audits a built-in broken page. If the engine does not flag it, the run stops with `AUDIT_CONTROL_FAILED`, because an audit that cannot fail proves nothing. Report that as an error; never as a pass.

The report goes to `reports/<date>-audit.md`. A second run on the same date writes `reports/<date>-audit-2.md`, then `-3`, and so on, so a report is never overwritten. The first line of the output is the path of the file actually written; read that one.

After the report, the run writes `audit.json`: `{ pages: { <url>: { date, blocked, error } } }`, keyed by the requested URL. `date` is the run date. `blocked` lists the page's failing hard checks, `redirect` included. `error` is the fetch error code, or `null`. Pages checked in this run replace their earlier entries; the rest are kept, so a single-page re-check does not erase them. The `agents` key holds the agent checks (`references/agents.md`), and any other key stays as it is. `track` reads this file. If it cannot be written, the run fails with `AUDIT_STATE_WRITE`, and the report already exists.

Exit codes:
- 0: report written, nothing blocks (checks that could not be made, alone, included);
- 3: report written, something blocks indexing;
- 4: report written, but the site limited requests before a single page was read;
- 1: the run failed, no report;
- 2: usage.

## Preview

```
node <skill-dir>/scripts/audit.mjs --site <host> --preview http://127.0.0.1:<port> --url <production URL> [--url …]
```

`write` runs it on a built page before the PR, when the page is not live yet. The preview origin is a loopback server (`127.0.0.1`, `localhost` or `[::1]`) with a port and no path; every `--url` is a production URL on the site's origin. Anything else fails with `AUDIT_BAD_PREVIEW` before any request. `--preview` with no `--url` is a usage error (`AUDIT_NO_URLS` from the function). More distinct URLs than `--limit` (default 25) fail with `AUDIT_PREVIEW_LIMIT` before any request; nothing is cut off silently.

Only the page is fetched from the preview server, at the production URL's path and query. It is judged as the production URL: the canonical must point to the production URL, and robots rules come from the production robots.txt, the only production request. A redirect is followed only within the preview origin (scheme, host and port). A hop to any other origin, production or another loopback port or host, is never requested: the page fails `redirect`, and the report shows the full target URL. Site checks (soft-404, sitemaps, the robots matrix) are skipped; the report says «превью <origin>: проверены только страницы, сайт не проверялся».

It is a gate, so a hard check that could not run blocks, like a hard failure or a page that did not load (exit 3). Such a page counts in the head's blocking number, and «Что нужно от тебя» names the checks: «не удалось проверить: `json_ld`». It never writes `audit.json`: a preview says nothing about the live URL. The report goes to `reports/<date>-audit-preview.md`, then `-audit-preview-2.md`, numbered apart from the normal reports.

## What it checks

**Per page (raw HTML, as a crawler first sees it).** Each check is either hard or editorial.

- **Hard:**
  - a 2xx status;
  - not `noindex` (meta or `X-Robots-Tag`);
  - not disallowed by robots.txt;
  - a canonical that points to itself. Two canonicals, a relative one or one pointing to another URL block. The comparison is by URL: the host's case, a default port, the root's slash (`https://example.com` and `https://example.com/`) and the case of percent-encoded octets (`/blogs/%D0%BD…` and `/blogs/%d0%bd…`) make no difference, while `/a` and `/a/` are two URLs. A missing canonical is only an editorial remark: search engines then choose one themselves;
  - usable text (at least 200 characters in the raw HTML);
  - JSON-LD that parses. A page with no JSON-LD block at all passes: structured data is optional. A block that appears only after JavaScript runs stays «не проверено»;
  - no redirect to another path. A trailing slash or a query alone does not count. The page reads «/old-post → /new-post», and the fix asks to restore the page or drop it from the sitemap.
- **Editorial:** a title, exactly one h1, a description, internal links, and what the search result shows, against the bars in `references/basic.md`:
  - `title_length`: the title outside 30–60 characters;
  - `title_cut`: a title the theme cut before the brand («… | Fra – Example Shop», «… Hanging fo – Example Shop»);
  - `description_length`: the description outside 70–160 characters;
  - `description_glued`: a description glued from listing text («53 cmWidth», «rope.Hang», «KEY FEATURES»);
  - `og_description`: an `og:description` that only repeats `og:site_name` or a brand term;
  - `og_image`: no `og:image` on the home page.

  Each reads in plain words under «Замечания» («title 77 знаков, нужно 30–60»), and so do the other editorial checks («нет canonical-ссылки», «нет h1»): the column names no check ids, since the owner may read it. `audit.json` and the «Блокирует» column keep the ids. The cut-title and glued-text rules are conservative: a title cut on a whole word passes them, and `title_length` catches it.

`lang` and hreflang are not checked by audit in v1.

A check the engine cannot decide is `unknown`, listed in the «Не проверено» column, never as a pass. Content that appears only after JavaScript runs is not seen in v1. A page whose text needs JS reads `useful_text: fail` on the raw side. For AI crawlers that do not run JS, that is the truth, not a false alarm.

**Site:**
- **Robots matrix.** robots.txt is read once per run, before the pages, and every page is judged against that one read. Each crawler kind is checked against `/` and one path of the main surface: the first `pages.json` page under `surfaces[0].dir` of `inventory.json`, in the default locale. Without one, the first surface page; without any, `/` alone. The kinds:
  - `search`: Googlebot, Bingbot;
  - `retrieval`: the bots that fetch pages to answer a user in ChatGPT, Perplexity and Claude;
  - `training`.

  The table reads «открыто» or «закрыто для <bot>» per kind and path. A search or retrieval bot that is blocked counts as blocking. A blocked training bot is the owner's choice, so report it without calling it an error.

  If there is no robots.txt (a 4xx), everything is open, for the matrix and for every page. If robots.txt cannot be read (a 5xx or a refused fetch), the crawlers stay unchecked and the report says so. It is never shown as a pass. On a 5xx the report adds that crawlers may treat the whole site as closed until the file answers (not with `--no-agents`).
- **Soft-404.** A made-up URL must answer 404 or 410. A 200, including a redirect that ends in a 200, means every typo URL is a thin duplicate page.
- **Sitemaps.** The first 10 sitemaps named in robots.txt, at most 60 sitemap fetches per run, each URL fetched and listed once. A sitemap past the 60 reads «пропущено — лимит 60 карт». A sitemap may be up to 50 MB; a larger one reads «не проверено — больше 50 МБ». An index is listed with its child sitemaps, up to 50; a larger one reads «индекс · 50 из 120 карт». Each sitemap is listed as readable, with its URL count, or as unreadable. Rejected entries are summarised as a count per reason (off-origin, private address, malformed URL, a bad `lastmod`) with up to 10 example URLs and «+N». Sitemap problems are reported but do not block.

A site check that could not be made (robots.txt unreadable, an inconclusive soft-404 probe, a sitemap over 50 MB) is never counted as fine. The head names it last: «… · сайт: 0 проблем · не проверено: robots.txt, soft-404». The need reads «не удалось проверить: robots.txt, soft-404 — повтори аудит позже». Tell the reader what was not checked and suggest running the audit again later.

A page the fetcher could not load is shown as «ошибка — <CODE>» in the pages table, and the head adds «не загружено: N». The run counts as blocked (exit 3), but it does not add a fix: first find out why the page did not load.

**AI agents.** Whether ChatGPT, Claude and coding agents can open a page, find its content and read all of it: `references/agents.md`. A failure there blocks nothing.

## Talk about it

Lead with what blocks, in the reader's terms. For example: «Google видит страницу блога, но ChatGPT не может её прочитать — robots.txt закрывает `/blog/` для OAI-SearchBot».

Every blocking problem also reaches the head: «Что нужно от тебя» names the first three, then «+N», and asks whether to fix them («скажи, исправлять ли то, что блокирует индексацию: canonical не указывает на саму страницу»), so a head never says «ничего не нужно» above a blocking fix. A page that did not load makes the run blocked too, and the head says so («не загрузились страницы: 1 — смотри «Страницы» и повтори аудит»). A preview report leaves both lines out: its page is the writer's to fix in the PR.

Each blocking problem becomes one numbered fix in the report («Исправления»): one per failing hard check and one for redirects, however many pages share it. A fix names how many audited pages have the problem and up to 3 of them, then «+N»: «… (`json_ld`): 12 страниц — `/a`, `/b`, `/c` +9». Fixes with more pages come first. Blocking site problems follow. The pages table still lists every page. Offer the fix as a PR in the product repo; the human merges it. Never weaken a check to make a page pass.
