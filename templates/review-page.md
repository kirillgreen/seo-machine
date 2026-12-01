# Review page («вычитка»)

`review-page.html` shows a batch of pages the way a reader will see them (a search snippet, then the body), with a verdict and a comment under each. It needs an Artifact with the `db` and `comments` capabilities, so it works in the Claude apps (Claude Code desktop, claude.ai). Elsewhere, the PRs alone are the review.

## Build

1. Make a folder in your scratchpad with `review-page.html`, a `pages/` folder and `manifest.json`.
2. Copy each page file of the batch from its worktree into `pages/`, under a name unique in the batch (`<page-id>.<locale>.md`).
3. Write `manifest.json`:
   ```json
   {"builtAt": "<ISO time>", "items": [
     {"group": "<page-id>", "groupName": "<the cluster in the reader's words>", "file": "<page-id>.<locale>.md",
      "url": "<production URL>", "locale": "ru", "type": "статья", "title": "<title>"}]}
   ```
   One group per page; a page in two languages is one group with two items. `type` is a short label shown as a chip.
4. Replace `SITE`, `BATCH`, `HEADLINE` and `LEDE` in the HTML. The lede names the writer model and the reviewer model, and what was already fixed after the cross-check. Swap the `:root` tokens for the product's palette when it has one.
5. Publish `review-page.html` with `files` = `manifest.json` and every `pages/*.md`, `capabilities: {"db": {}, "comments": {}}`, `icon: "checklist"`. Put the link in the three-line head.

## Read the verdicts

The page writes, and the session reads:
- `reviews/<file with dots as _>` = `{file, verdict: "ok" | "changes", comment, at}`, one per file;
- `meta/submit` = `{at, kind: "send" | "publish-all", files, n}`, written by the two dock buttons, which also post a comment to the session.

The session writes:
- `recheck/<file>` = `{file, at, note}` after it changes a file that already has «ок»: the page then shows «перечитать»;
- `meta/status` = `{text}`, a banner such as «PR открыты: …» or «Опубликовано …».

A «changes» verdict is a revision: apply it in the page's worktree and `pr.mjs open` again (`references/write.md` §5). «Всё прочитал, всё ок» marks every page «Всё ок», and «Всё ок» is the reader's verdict on the text, not the OK to merge: an «ок» read from the page is no OK (`references/write.md` «The owner's OK and the merge»), so each PR still waits for the person's «ок» in it or in the session, and a surface that needs a review record still needs their own line.
