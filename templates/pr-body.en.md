**Before the merge:** <what comes first and why, e.g.: PR #199 is needed first; without it /blog/<slug>/ answers 404>

**Do not merge yet.** <why, e.g.: I have not built the site with this page yet, so I have not checked how a search engine sees it. I will say so here and in the report once the check passes.>

**What this page is for:** <one line: the reader's task it solves>

- **Main query:** “<query>” (<market>)
- **Reader:** <who, and what they are trying to do>
- **What it adds over the results:** <one line>
- **Checked by another model:** <the reviewer model by name, e.g. Claude Opus 5.5>. Written by <the writer model by name, e.g. Claude Sonnet 5.5>.
- **The reviewer's score:** <N> of 8 (task <0–2> · new <0–2> · sources <0–2> · product <0–2>)
- **Checks:** I checked the claims about the product against <the repo, the store listing, the site> and the outside claims against the primary sources the page cites: <N> held, <K> fixed, <L> cut.

**How Google will show it**

> **<title>**
> <domain> › <path, parts joined by ›>
> <description>

**Opening:** <the page's first 2–3 sentences>

**Preview:** <the preview deploy link from the PR's checks> | no preview link: the page appears at <page URL> after the merge

**Claims and sources**

- <claim> — <source>

**Left open**

- <an item the review left open, and why it is not on the page>

**Links for you to add** (product pages are outside what I may change)

- `<file>` — <where on the page> — «<anchor text>» → <page URL>

**What your answer means**

- **You like the page:** write “ok”: the next run merges the PR and submits the page to search engines after the deploy.
- **Comment on the PR:** write in the PR what to change: the next run edits the page in this same PR and answers here.
- **Close pull request:** the page leaves the plan, and I take the reason from your last comment.

---

<details><summary>Brief and checks</summary>

<the full brief, score N of 8, surface contract, preview audit>

</details>
