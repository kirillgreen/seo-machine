# strategy

Turns research into a decision the user can make in one pass: which formats answer the readers' pains, which pages to write in them, in what order, and what we will not do. `STRATEGY.md` is read by someone who is not an SEO specialist, so the top of the file decides and the rest explains.

Read first: the pain and interest map (`reports/<date>-pain-map.md` and its threads), `profile.md`, `research/clusters.csv` (scored), `research/serp/*.md`, `pages.json` and the latest `reports/`.

The order is research → formats → pages: formats come from the map, and every page is written in one of them. Strategy work starts only on a map that passes `node <skill-dir>/scripts/research.mjs check-map --site <host>` (`references/research.md`, «The pain and interest map»), and `STRATEGY.md` is shown only once the whole check passes:

```
node <skill-dir>/scripts/strategy.mjs check --site <host>
```

It runs the map's checks, then fails, in plain words in `ui_locale`, when `STRATEGY.md` has no «Форматы» / "Formats" table, the table has no «Артефакт» / "Artefact" column, a format names no pain, nothing unique or no artefact, the clusters table has no row, or a cluster row names no format or one the table does not have. It also reads the marks: a «Решение» / "Decision" cell in either table is empty (not marked yet) or «да», «нет», «позже» (yes, no, later), any case, with a comment after a dash if the owner gave one (`да — сначала эту`); anything else fails and names the row. A row with no decision cell whose «Спрос» cell ends in such a word lost a `|` before the decision: the check says so. A cell with TBD, todo, n/a, ?, …, a `[…]` or `<…>` placeholder, «нет данных» or «позже» counts as empty. A cluster's «Формат» cell may name two formats («1, 2»), each by name or number; a link or a bracket note in it is read through. `--map-only` runs the map's checks alone, before `STRATEGY.md` exists.

## Formats

A format is a page type we repeat whose mechanism answers one pain from the map. Design the formats before clusters become pages. Each format has:
- its name;
- the pain it answers, with the map section that describes it;
- what is unique: the mechanism the top results lack;
- the artefact on the page: a self-test that sorts the reader into causes with a plan for each, a calculator with sourced curves, a deck or list used on the page, a checklist, a dated living comparison with a changelog, a product proof page that runs the real product; the «Артефакт» / "Artefact" column, or «нет» / "none" for a format without one. A brief that says «нет» for a format whose cell names an artefact fails `brief_research`. The artefact must be one the surface can host: on a hosted platform with no repo an interactive artefact (a self-test, a calculator) ships as one self-contained HTML block (script and style inline, no outside requests) that the owner pastes into the platform's HTML block where the platform allows custom code (Tilda T123, Shopify page or blog post HTML, a Webflow embed); otherwise the format takes a static version (a table, a printable checklist), and the «Артефакт» cell says which;
- the lane;
- demand evidence: the measured phrases it targets, or «нет данных»;
- effort.

A language-learning app is the worked example: its pain map showed learners who understand a language and cannot speak it, and the format that answered it was a six-question self-test that sorts the cause into four kinds (the words do not come, fast speech blurs, nothing to say, fear of sounding wrong), with a 14-day plan and a deck of phrases for each. A bookstore app might answer «I quit books halfway» with the same kind of self-test; a Shopify store might answer «which size fits me» with a calculator built on its own returns data; a SaaS might answer «is it worth switching» with a living comparison. Among formats with close scores, the ranking in «Page types an AI answer cannot replace» below breaks the tie.

**Living pages** (comparisons, lists, anything that goes stale) carry a date and a changelog on the page. The date moves only with a changelog entry for a real change: the material-change rule in `references/rules.md`, «Freshness».

**The per-format gate.** When the first page of a format has been live 28 days and URL Inspection still says it is not indexed (`receipts.inspection` in `pages.json`, read by `isIndexed` in `scripts/lib/inspection.mjs`), the next page of that format holds, and other formats go on: one pilot called it «доля индекса по типу», and it caught a page type Google would not index before more pages of it went out. `run start` applies it: a plan line of a held format is no idea for `write` this run, and `note format — …` says why in owner words, for the run report. With no inspection to go by, the gate does not block, and the note says the check is missing. Only the first page counts: a later page of the format indexed does not open the gate. An inspection taken before day 28 − `publish.index_check_days` of the page's life is too early to judge the 28 days: the gate does not block, and the note says the check is old; the next `publish` inspects the page again.



## STRATEGY.md

Start from `templates/STRATEGY.<ui_locale>.md` (`ru` or `en`; another language takes the `en` one, translated). Write it in `ui_locale`, in the reader's words; query text stays as people type it.

**The decision block (top of the file, one screen):**
- **Читатель:** one line, who reads and what they are trying to get done.
- **Позиция:** one line, how our pages differ from what ranks now: the gap from the SERP notes, not a slogan.
- **Форматы:** a table first, in the order you propose them, with the columns `#` · формат · какую боль решает · что уникального · артефакт · ведёт в продукт? · спрос · решение (the English template: Format · Pain it answers · What is unique · Artefact · Leads to the product? · Demand · Decision).
- **Кластеры:** a table in `priority_rank` order with these columns:
  - `#`;
  - the cluster in reader words;
  - its format: a name from the formats table, or its number;
  - page type (guide, comparison, template, tool page, glossary entry, item page);
  - lane: **A** when the product is honestly the reader's next step, **B** when the page earns trust and impressions with no product path. `STRATEGY.md` shows it to the owner as «Ведёт в продукт?»: «да» for A, «нет, зарабатывает доверие» for B; the brief and the plan line keep A or B;
  - 1–3 main queries;
  - why we can win, in one clause from the SERP note;
  - demand: the top query's volume from `top_volume` with the cluster's sum in brackets, and the source («720 (920), DataForSEO»), or «нет данных». A reader takes a single number for the page's traffic, and the sum of variants of one search overstates it;
  - the decision cell «да / нет / позже», left empty for the user.
- **Страниц в неделю:** from `config.json` caps.
- **Чего не делаем:** what we deliberately leave out and why. Examples: clusters big brands own, brand queries of competitors, topics outside the reader's job.

**Below the fold:**
- **Keyword → page map.** Each cluster maps to one page and one primary intent. Check `pages.json` first; the decision rules below apply.
- **Internal links.** Which existing pages link to each new page (2–3 in), and where each new page sends the reader next: the product action from `profile.md` for Lane A, a related guide for Lane B. A link from another page of the surface ships in the new page's PR; a link from a product page outside the surface is a suggested edit in the PR body, which the owner makes (`references/write.md` §5).
- **AI-answer readiness.** Lead each page with the direct answer. Name the entities (product, method, standard) plainly. Add schema only where the page really is that content type (`HowTo` only for real steps, `FAQPage` only for real questions). The strategy has no `llms.txt` step: Google's guidance says it is not used, and few agents read it. `audit` reports whether the file exists (`references/agents.md`), and it is written only when the owner asks.
- **How we will know.** Per page, Search Console impressions and clicks over 28-day windows. No judgement below 30 impressions («рано судить — N из 30»). Signups by the page's `ref`.

## Page types an AI answer cannot replace

An AI Overview answers a plain how-to on the results page, so the reader never clicks. Rank page types in this order when the scores are close:
1. **Interactive item pages**: a deck, a phrase list, a calculator, a checklist, a template the reader uses on the page or takes away. On one language-learning app the five strongest pages after two months were phrase decks; articles trailed them.
2. **Commercial intent**: comparisons, alternatives, «переезд с X», where the reader is choosing and the product is a real option.
3. **How-to guides**, only together with an interactive page they link to, or with an artefact of their own (a self-test, a plan).

## Two lanes

A young site needs impressions as much as qualified clicks, so the plan runs two lanes in parallel:
- **Lane A** (conversion-adjacent): the product can honestly be the next step. The page may end with the product.
- **Lane B** (authority): the reader's job has no product path. The page links only to a related guide; a product pitch there reads as bait and costs the trust the site is building.

Ship the Lane A pages with measured demand first. Pick Lane B pages by which one the site can make clearly better than the current top result, not by rank alone.

## Decision rules

- An existing page already serves the cluster's intent → **update** that page, never a second page for the same intent.
- Demand unknown and the fit is weak → **hold**, or state the hypothesis («проверяем: …») and what result would end it.
- The SERP shows a different intent than the cluster assumed → back to **research** for that cluster.
- Two pages with similar words but different intents stay separate. Textual similarity alone never forces a merge.
- The cluster's searchers are mostly below the minimum age in `profile.md` (an exam taken at 15 for a 16+ service) → **«Чего не делаем»**, whatever its demand.

## The user's marks

Show the decision block in chat and ask for «да / нет / позже» per format and per cluster, in one pass: on one pilot the owner picked the formats and the first pages in one artifact. Marks can come in the file or in the chat, in any form («форматы 1, 2 да; кластеры 1, 3 да, 2 позже»). A cluster under a format marked «нет» drops with it.

Then write the marks back into `research/clusters.csv` (`decision`) and `plan.md`:
- each «да» cluster becomes a plan item, grouped under its format in the order the formats were marked, in rank order inside a format;
- «позже» stays listed with a date to revisit;
- «нет» moves to «Чего не делаем» with the user's reason.

## plan.md

Start from `templates/plan.<ui_locale>.md`. One line per page, grouped by state: `идея → бриф → PR → опубликовано → измерено`. Under «Идея» the lines sit under a `### Формат «…»` subheading per format, in the order the formats were marked. Each line holds:
- the cluster;
- its format, `формат «…»` (`format “…”` in an English plan): `run start` reads it for the per-format gate;
- the page type;
- the main query;
- the lane, `линия A` or `линия B` (`lane A` in an English plan);
- the reason it is here: the cluster rank, or the report row that `improve` cited;
- once the brief exists, the page id; `validate-page` reads the lane from this line when the brief does not say it;
- once it exists, the PR link.

`write` takes the top line in «идея» that the per-format gate does not hold, `publish` moves merged pages on, and `improve` adds lines with their reasons. A line without its own format takes the one its `### Формат «…»` subheading names; `run start` reads a format by its name or its number in the table. The brief names the page's format (`**Формат:**`), and `pr.mjs open` records the table's name for it as `format` on the page's `pages.json` row, where the gate and `improve` read it.

## A strategy from before formats

Workspaces that wrote `STRATEGY.md` before this step have clusters and no formats. Their weekly runs go on unchanged: plan lines without a format are never held. `run start` asks once for the refresh (`note strategy — …`, logged as `strategy_refresh`), and the run report's need line carries it in plain words; `improve` proposes it in its report until it is done. The refresh is this whole stage: a new pain and interest map, formats, and one pass of marks.

## End

The three-line head: what the strategy says (the top three clusters and the pace), what you propose (the first page), and what you need (the marks). Log it with `scripts/log.mjs` (SKILL.md) once the marks are in: `node <skill-dir>/scripts/log.mjs --site <host> strategy "кластеров 5 · да 2, позже 1, нет 2"`, which appends `- 2026-11-29 04:05 UTC · strategy · кластеров 5 · да 2, позже 1, нет 2`.
