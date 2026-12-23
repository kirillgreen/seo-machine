# How AI agents read the site

Part of `audit` (`references/audit.md`). Ten checks say whether ChatGPT, Claude and coding agents can open a page, find its content and read all of it. A failure here never blocks indexing: the run's status and exit code come from the audit's own checks.

The checks and their order follow the [Agent Visibility Check](https://evilmartians.com/chronicles/agent-visibility-check-a-free-10-point-scan-showing-how-chatgpt-and-claude-code-read-your-site) by Evil Martians, rebuilt from its public description, with our own code and prompts. Their open [`llms-visibility` skill](https://evilmartians.com/chronicles/how-to-make-your-website-visible-to-llms) (MIT) covers the same techniques.

## Run

| Command | When |
|---|---|
| `node <skill-dir>/scripts/audit.mjs --site <host>` | the normal audit; the agent checks are part of it |
| `node <skill-dir>/scripts/audit.mjs --site <host> --agents-only [--url <url>]...` | after a deploy that fixed something here: the same pages again, nothing else |
| `node <skill-dir>/scripts/audit.mjs --site <host> --no-agents` | the audit without them |
| `node <skill-dir>/scripts/audit.mjs --site <host> --compare` | also ask the original service about the same pages; read «Compare» below first |

The audit picks one page per template, at most four, from the pages it has just loaded: the home page, then one page of each surface, or one of each kind (collection, product, page, post) on a store or a basic site. When its page limit ends before it reaches a kind, as on a store with thirty collections, it reads one page of that kind just for these checks. With `--url`, only those pages. Pages built from one template share their problems, so more pages say little new.

It then asks the site a few questions of its own, after everything else: the `.md` address of each page, the page with `Accept: text/markdown` (and, when that brings Markdown, with two more `Accept` headers), `/llms.txt`, `/ai.txt` and `/.well-known/agent-skills/index.json`. It never opens an address it found in a page. When the site limits requests, these checks read «не проверено» and the audit itself stays as it was.

The report gets the section «Как сайт читают ИИ-агенты», and its head a few words («ИИ-агенты: 7 из 10»). When something failed, `reports/<date>-agents.md` holds a ready prompt per problem; the script prints its path last. `audit.json` keeps each page's result under `agents`, so the next run says what was fixed and what broke. `--agents-only` writes only that file and that key, and logs `audit agents`, so the monthly audit stays due.

## The ten checks

In priority order. «Fails» is what costs the point.

| # | Check | Fails when |
|---|---|---|
| 1 | robots.txt lets search and answer bots in | it closes the page to OAI-SearchBot, ChatGPT-User, Claude-SearchBot, Claude-User, PerplexityBot, Perplexity-User or Google-Extended, or answers a 5xx. GPTBot and ClaudeBot are about training and do not count |
| 2 | The text is in the server HTML | under 200 characters inside `<main>` or `<article>` (inside `<body>` when there is neither) before JavaScript runs |
| 3 | The markup shows the content | no `<main>` or `<article>`, or not exactly one `<h1>` |
| 4 | The page fits the reading limit | its main content ends after the first 100,000 characters of the page turned into Markdown. Inline styles, scripts and data count |
| 5 | The page has an `.md` version | the address plus `.md` (`/index.md` for one ending in `/`) does not answer 200 with `text/markdown`, or two pages get the same file: a server that answers everything |
| 6 | The server sends Markdown on request | `Accept: text/markdown` brings no Markdown, the answer lacks `Vary: Accept`, a client that prefers HTML gets something else, or `Accept: image/png` gets neither a 406 nor HTML. Two pages with the same Markdown fail here too |
| 7 | A `<link>` tag points to the Markdown | no `<link rel="alternate" type="text/markdown">` in `<head>`, or it names the page's own `.md` address and that brings no Markdown. Another address counts as is: the check never opens a link from the page |
| 8 | A `Link` header points to the Markdown | the same for the response header |
| 9 | Content-Signal allows search and AI answers | robots.txt has no line with `search=yes` and `ai-input=yes` in a group with Allow or Disallow for `*` or one of the bots of check 1. A `search=no` or `ai-input=no` in such a group fails even beside a line that says yes. `ai-train` does not count |
| 10 | There is an `llms.txt` | `/llms.txt` does not start with a `# …` title. The section's own file, such as `/docs/llms.txt`, counts for a page inside the section |

**The score is a count, not a weight.** A 9 without check 2 is worse than a 7 without 8–10: with an empty HTML response nothing else matters. The report puts the first failed check beside the score for that reason; talk about that one first.

**«Не проверено»** means the site did not let the check happen: a bot check, a 202, 401, 403 or 429, a timeout, an address with a query (it has no `.md` neighbour), a page over the size limit. It never counts as a failure, and the score says so: «7 из 10, 1 не проверена».

**A bot check** (Cloudflare, Vercel, AWS WAF, DataDome) stopped this audit. It proves nothing about ChatGPT or Claude: protection services know their bots and often treat them differently. Send the owner to the server log or the protection settings.

**Two limits in check 4.** Claude Code's docs (December 2026) say WebFetch reads the first 100,000 characters of a page, and its web-fetch subagent takes pages of up to about 48,000 whole. Over 100,000 fails; over 48,000 is a remark. Our count runs up to 6% above the original's, so the check fails only above 106,000 and says «у самого лимита» from 94,000.

**Unscored remarks:** a page closed to Google's AI answers (`nosnippet`, `max-snippet:0`, `noindex`), an `.md` version that can show up in search next to its page, an `llms.txt` that is too long or has no sections, a published list of agent skills, and things that can go because nothing reads them: `/ai.txt`, the `llms` and `ai-content-url` meta tags, a hidden note or an HTML comment for AI, a human/AI toggle.

## How far to trust it

**Against the original.** On 23 December 2026 both ran on the same 34 public pages: docs, media, shops, blogs, empty JavaScript pages. The original could read 29 of them, which makes 290 verdicts: 288 agreed, none disagreed, and every check had pages that pass and pages that fail. The other two are one site whose robots.txt answers with a redirect that leads nowhere; ours says «не проверено» there. Of the five pages the original could not read, ours read two and reported a bot check on three.

The checks say an agent **can** read the page. Whether agents come, and whether they quote it, they do not say.

The priority order rests on one site's logs: evilmartians.com, September–October 2026, about 61,700 agent requests. Markdown made up 56% of those reads, nearly all of it Claude Code; ChatGPT's reader took Markdown in 0.7% of its requests and reads HTML; `llms.txt` made up 0.3%. That is a site for developers. For a store, a local business or a consumer app checks 1–4 carry most of the value, and 5–10 are worth doing when they are cheap. Google says it does not use `llms.txt`. Nobody has measured a reader of the link tag, the Link header or Content-Signal.

Say it that way to the owner. Never promise traffic, citations or rankings from these checks (`references/rules.md`).

**Measure the site's own readers.** Server or CDN logs are the only source. Count requests by User-Agent: `ChatGPT-User`, `OAI-SearchBot`, `Claude-User`, `Claude-SearchBot`, `PerplexityBot`, `Perplexity-User`, `claude-code`, and requests whose `Accept` names `text/markdown`. Analytics scripts miss them, because agents do not run JavaScript. A User-Agent can be faked, so check a surprising number against the IP ranges the bot's owner publishes, where there are any.

## Who fixes what

| Check | Where the fix goes |
|---|---|
| 1, 9 | the basic PR may change robots.txt, **after asking the owner**: a closed bot can be a decision, and `ai-input=yes` is one |
| 3 | the basic PR, when the change is markup only and the look stays |
| 7 | the basic PR, once the `.md` addresses answer 200 |
| 10 | only when the owner asks for it |
| 2, 4, 5, 6, 8 | routes, build or server configuration: outside a basic PR. Give the owner `reports/<date>-agents.md` |

A blog from the skill's current scaffold has its Markdown copies: checks 5 and 7 pass on its pages, and on Next.js 6 and 8 too, unless the app has a proxy of its own or is a static export (`references/surfaces/nextjs-app.md`). On a static host 6 and 8 cannot pass, and a `noindex` page there has no copy (`references/surfaces/static-html.md`). When 5 and 7 fail on the skill's own blog, it was built before the copies: both files say how to add them with the next page.

On Shopify, Tilda, Webflow, Framer and Wix the SEO fields fix none of these. Name the first failed check and leave it to the platform or the theme's developer.

The prompts are for a session with the owner in it. They hold only our words, numbers and the site's addresses. A scheduled run never acts on them: it names the score in its report and stops there.

Two rules hold for every fix:
- **One page for everyone.** Never choose the version by User-Agent: a different page for bots is cloaking.
- **One source.** Build the Markdown from what builds the HTML. A second copy drifts.

## Compare

`--compare` asks the original service about the sampled pages and lists the checks where it disagrees with ours. Our score stays. Use it when a verdict looks wrong, or to check that the two have not drifted apart.

**Ask the owner first.** The service belongs to Evil Martians and records every address it scans, with its score. Never compare a page whose address is private. A scheduled run refuses it (`AUDIT_COMPARE_REFUSED`), and so does `--preview`.

It sends one page every 21 seconds, because the service limits scans per minute and per day. «Сравнить не удалось» names the reason and changes nothing else. The script reads only which checks passed; the rest of the answer, sales offers to agents included, is dropped.
