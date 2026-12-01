# Brief · <page-id>

- **Cluster:** <cluster> · **Format:** <the format from the strategy> · **Artefact:** <what the reader does on the page, or “none”> · **Market:** <locale> (<hl>-<gl>) · **Page type:** <type> · **Lane:** <A | B>
- **New or update:** <new | update <url>, because …>

## Reader and task

<who reads and what they are trying to do — in their words>

## Page research

Every source opened for this page and what it gave. At least three: the pain and interest map sections the format or cluster cites; the top 5 results for the main query, read in full; the «People also ask» questions when there are any; a primary source for every external claim.

- <URL or research/pain-map/<NN>-<slug>.md> — <what it gave: a number, the reader's phrasing, a gap in the results>

The product: `evidence/<page-id>.md`, what was run and what could not be verified.

## Queries

- Main: “<query>”
- Secondary: “…”, “…”

## What this page adds

<what the top 5 lack — from research/serp/<cluster>.md — and what we add>

## Outline

1. <the answer to the main query — first paragraph>
2. …

## Claims and sources

| Claim | Source | Where in the source | Quote | Level | Checked |
| --- | --- | --- | --- | --- | --- |
| <claim> | <URL> | <the passage or section> | <verbatim \| paraphrase> | <measured \| platform \| self-report \| vendor \| product \| our inference> | <YYYY-MM-DD> |

The level says what a number is worth: `measured` is a study with a method; `platform` is a service's data about its own users; `self-report` is what people say about themselves; `vendor` is a seller's claim; `product` is checked against the product's code, store listing or a run of it (`evidence/<page-id>.md`); `our inference` is our conclusion from the sources above.

`verbatim`: copied from the page itself. `paraphrase`: what a summarising tool (WebFetch) returned; never put it in quotation marks on the page. A claim with only a paraphrase behind it is re-read from the page or labelled as a summary.

## Numbers we do not use

From the pain and interest map's «Numbers that do not hold», plus any that came up in this page's research. The page has none of them.

- **<number>** <where it comes from and why it does not hold>

## Artefact

<!-- When the format has an artefact, design it here in full, in at least three lines: the test's questions, options and scoring and what each outcome gets; the calculator's formula and the sources of its numbers; the deck's or list's items with sources. No artefact: “**Artefact:** none” in the header, and this section goes; “none” passes only when the «Formats» table says none for the format too. -->

<the artefact in full>

## Title and description

- title: <text> (<N> characters with the site title suffix (`title_suffix` in `surface.md`), 30–60)
- description: <text> (<N> characters, up to 155)

## Links

- **Into this page** (2–3 existing):
  - from the surface, in this PR: <url> — <where>
  - from product pages, a suggested edit in the PR body: <file> — <where> — «<anchor text>» → <url>
- **Out of this page:** <where the reader goes next>

## Product action

<Lane B: a link to a related guide instead of the product>

<action from profile.md> → `<url>?ref=seo-<page-id>`

## Checks

Updated when the review ends.

- Written by: <the model by name, e.g. Claude Sonnet 5.5> · reviewed by: <the other model by name, e.g. Claude Opus 5.5>
- The reviewer's score: <N> of 8 (task <0–2> · new <0–2> · sources <0–2> · product <0–2>)
- Left open: <items from the triage, or “nothing”>
- Surface contract: <ok | what to fix>
- Preview audit: <ok | what to fix>
