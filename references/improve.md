# improve

Turns what `track` measured into the next few things worth doing. The script finds candidates by fixed rules and shows the numbers behind each one. You judge which ones are real for this product and its reader, propose a few, and put the accepted ones into `plan.md` with their numbers as the reason.

```
node <skill-dir>/scripts/improve.mjs --site <host>
```

It needs a Search Console snapshot: `track` saves one in `data/track-<date>.json` whenever it is connected. With none, the script stops with `IMPROVE_NO_DATA`; run `track` first. A snapshot that does not parse, or lacks its window or rows, stops it with `IMPROVE_BAD_DATA`.

Only 28-day snapshots count, so every comparison is between equal windows. The latest is the newest 28-day snapshot.

Improve works once per snapshot. When the latest one is the snapshot its last log line names, it writes no report and prints «нового среза нет — последний track-<date>.json»: run `track` first. When the latest snapshot ends more than 10 days ago, the head's «Что произошло» line adds «данные устарели: последний срез заканчивается <date>». The candidates are still listed; say that they rest on old numbers.

## What the script looks for

A **content page** is a page in `pages.json` that is a surface page, a machine page, or a page whose path fits a route of an `inventory.json` surface with at least one literal segment (`/blog/<slug>`, `/блог/<slug>`; a route of placeholders only, `/<slug>`, fits `/pricing` and `/login` too, so it makes no page content by itself). Paths are compared decoded, so `/%D0%B1%D0%BB%D0%BE%D0%B3/x` fits `/блог/<slug>`, and only a whole `<name>` segment is a placeholder: `/tags/<3/<slug>` keeps `<3` as text. The product generates such a page from its own data, so it shows how its template does in search, but the skill cannot edit it, and its `ctr`, `striking` and `decay` plan lines hand the change to whoever owns the template. The **floor** is 30 impressions in the 28-day window. Below it, a page's CTR and position are «рано судить»: `ctr` and `striking` never pick it. `gap`, `overlap`, `not_indexed` and `decay` use their own thresholds, given in the table. Brand queries (`config.brand_terms`, case-insensitive) never count as a `gap` or an `overlap`.

| Rule | Candidate when | What it usually means |
|---|---|---|
| `ctr` | A content page at or above the floor, in position band [1, 3], (3, 6] or (6, 10], that fails one of two tests, both on its non-brand numbers (counted as in `traction`). `median`: at least 30 non-brand impressions and a non-brand CTR under half the band's median. The median counts every page in the snapshot at or above the floor in that band, content or not; a band with fewer than 3 such pages has no median («—»). `absolute`: 300 non-brand impressions or more (ten floors, so a few missing clicks are not noise) and a non-brand CTR under 1 %. Brand clicks would hide a dead snippet, and brand impressions would make one. When brand rows change the numbers, the «Тест» cell shows them: `absolute (без бренда: 1 500 · 0,3 %)`. It catches a young site, where most top-10 pages have no clicks yet and the band median is 0. When both hold, the candidate says `median`; the «Тест» column names the test. | The page already ranks, but its snippet does not promise what the searcher wants. Rewrite the title and description. |
| `striking` | A content page at or above the floor, in position 8–20. | The page is close to the first page. Deepen the answer, add the missing section, and link to it from 2–3 related pages. |
| `gap` | A non-brand query with at least 30 impressions summed over our pages, no row from any content page, and our best position worse than 10. | No content page answers it. The report names the page of ours that ranks best, often a catalog or product page. Weigh a new page that links to it against strengthening that page. |
| `overlap` | A non-brand query where at least two of our pages each have 10 or more impressions and at least 20 % of the query's impressions, and one of those pages is a content page. | Two pages may compete for one intent. Check this before anything else. |
| `not_indexed` | A machine page live for more than 14 days that URL Inspection does not show as indexed. A page never inspected counts. There is no impressions floor. | Inspect the cause: canonical, internal links, quality or crawl. |
| `decay` | A content page with 10 or more clicks in the earlier window that lost 30 % or more of them. It is judged on clicks only. | The page aged or a competitor overtook it. Refresh it. |
| `traction` | A content page with 100 or more non-brand impressions. Search Console hides rare queries, so a page's query rows cover only part of its impressions, on a young site often a quarter, and the hidden ones are long-tail and almost never the brand. The non-brand impressions and clicks are therefore the page total from `pages` (the page row, or the sum of its query rows when that is larger) minus its brand query rows. The position is the impressions-weighted position of the non-brand query rows when they cover at least half of the non-brand impressions; otherwise it is the page row's, which still mixes in the brand, and the table marks it «(вся страница)». Brand queries never count, and a page blocked by audit goes to «сначала аудит». The threshold is more than three floors: demand beyond noise. The report shows the page's route from `inventory.json`, which names its type («—» when none fits), and its top 5 non-brand queries with the share of the non-brand impressions they cover («запросы видны для 26 % показов»). A page with no visible query still qualifies on its total and shows «запросы скрыты Search Console». The head counts it as «сильные». | The page type found demand. Write its siblings: pages of the same type for neighbouring reader tasks. |

Each rule keeps its 10 largest by impressions, and the report says how many more there were. The report's section headings are sentences the owner reads («Почти в топе», «Запрос без своей страницы»), never the rule codes, and a rule that found nothing has no section; the head says how many places were found and of which kind. `decay` needs an earlier, non-overlapping snapshot. Until there is one, its section says «рано судить — нет прошлого окна».

A page that `audit` found blocked from indexing never appears under `ctr`, `striking` or `decay`. If it would have, it is listed once under «сначала аудит» with its blocking codes, because nothing written on it matters until search can index it.

The `median` test compares a page with this site's own pages: positions, snippets and SERP features differ too much across sites for a borrowed curve to set the bar. The `absolute` test is a floor far below any such curve. Sistrix measured average organic CTR over more than 80 million keywords at 28.5 % for position 1 and 2.5 % for position 10, the lowest on the first page (https://www.sistrix.com/blog/why-almost-everything-you-knew-about-google-ctr-is-no-longer-valid/). A top-10 page under 1 % with 300 impressions loses its clicks by any standard, so the fix is the snippet.

## By format

Live and indexed pages whose `pages.json` row names a format (`pr.mjs open` records it from the brief) are summed per format under «По форматам» / "By format": pages, impressions, clicks, and installs when the snapshot has App Store installs. The format that brings most clicks comes first. Read it to scale formats, not single pages: a format whose pages bring clicks or installs earns its next pages first in your proposals; a format whose pages bring nothing after two snapshots is a question for the strategy, raised in chat, never a plan line on its own. Signups by `ref` sit in the track report, per page: add them to a format by hand when they decide the proposal.

When `STRATEGY.md` predates formats, the report proposes the refresh under «Обновить стратегию» / "Refresh the strategy", and the need line asks for a decision on it: a new pain and interest map, formats, and one pass of marks (`references/strategy.md`, «A strategy from before formats»). Put it among your proposals until the owner decides.

## Your judgment

Read `reports/<date>-improve.md` with `profile.md`, `STRATEGY.md`, `plan.md` and `pages.json` open. For each candidate, ask:
- **Is the intent ours?** A `gap` query from a reader the product does not serve is not a gap. Drop it and say why.
- **Is it already planned?** A `gap` that matches a planned cluster raises that plan line instead of adding one.
- **Is the overlap real?** Two pages that share words but serve different jobs stay as they are. A real overlap becomes a proposal to merge with a redirect, which the user decides.
- **Is the cause on the page?** A `ctr` drop can come from a new SERP feature or a seasonal swing. Say what you see in the queries before proposing a rewrite.
- **Which siblings does a `traction` page call for?** It shows that its page type works for this reader. Propose 2–3 pages of the same type (the route in the report) that serve neighbouring reader tasks, read off its top queries and its cluster in `STRATEGY.md`: a phrase deck on answering «How are you» calls for decks on «thank you» and «nice to meet you». Never a near-duplicate of the winner: check `pages.json` and drop a topic an existing page already serves. When the queries cover a small share of the impressions, or Search Console hid them all, the visible ones are a sample: read the rest of the demand off the page's own topic and its cluster. Each sibling becomes its own line in `plan.md`, with the winner's numbers as the reason.

Propose 3–5 actions, most valuable first. Value is the impressions at stake times how sure you are of the fix. Fewer is fine. If nothing holds up, say so: «пока ничего — <why>».

## Into plan.md

Each accepted action becomes one line under «Идея» (a new page or a refresh) with its reason:

```
- [ ] <cluster or page> · <action> · «<main query>» · причина: reports/<date>-improve.md · <rule> · <numbers>
```

The numbers are the ones the script printed, for example `показы 412 · CTR 0,7 % при медиане 2,9 % · позиция 4,1`. The next report can then show whether the action moved them.

- **Refresh and rewrite** are edits of an existing page. They go through `write` as an update, the same PR flow. A refresh is a material change under `references/rules.md`, so the dates move. A title rewrite alone is not material: it changes the snippet, not the content.
- **Merge** is never automatic. It is a proposal in chat with both URLs, the shared queries and the redirect, decided by the user.
- **Not indexed** is an investigation first, written as a plan line only once the cause is known.

## End

The three-line head:
- **What happened:** how many candidates per rule, and what the numbers say in one sentence.
- **What you propose:** the 3–5 actions.
- **What you need:** the user's yes per action, or nothing.

The script has already logged what it found (`improve · кандидатов … · track-<date>.json`). Log a second `improve` line for your judgment with `scripts/log.mjs` (SKILL.md): `node <skill-dir>/scripts/log.mjs --site <host> improve "предложено 3 · принято 2"`, which appends `- 2026-12-07 09:30 UTC · improve · предложено 3 · принято 2`. In an unattended run, M is 0 and the line says «ждёт ответа», because acceptance happens in the next conversation (`references/run.md`).

## A site on basic optimization

With `"mode": "basic"` in `config.json`, `improve` writes no page proposals. It checks one thing: at least 300 non-brand Search Console impressions in the latest 28-day snapshot, counted as the rules count them: each page's total (its page row, or the sum of its query rows when that is larger) minus its brand rows, so the queries Search Console hides count too. When that holds, the head proposes the content system (`references/basic.md`, «Afterwards») with the number and the top three non-brand queries by impressions, ties by query; below it, the head says the site stays on basic, with the number. With `brand_terms` empty or missing, the number includes searches for the product's name, and the head says so.
