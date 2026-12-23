# SEO Machine

**English** · [Русский](README.ru.md)

An agent skill that brings people from search to your product. The agent works in your product's repo, through your own Claude Code or Codex, and first decides with you what the project needs. If it needs an SEO system, the agent finds out what your people search for, builds a strategy and a content plan, writes the pages, and after they go live tracks how they grow in search. If basic optimization is enough, it fixes titles, descriptions, markup and the sitemap in one PR and connects Search Console.

Every page and every fix reaches you as a pull request, and for a site built on Tilda, Webflow or a similar builder the agent prepares a list of fixes you paste in yourself. The content system works on such a site too: the agent sends each new page as a paste pack with the address, the title, the description, the body as HTML and where each piece goes. You read the pack and say "ok", paste the page and send its address, and the agent checks the page on the site and submits it to search engines. Readers see a new page only after your "ok": you read its PR, write "ok" in it, and the next run merges it on its own once the checks pass. If you'd rather press merge yourself, the agent leaves that button to you.

**Status: v0.9, beta.** The first session on your own product works from start to finish. Scheduled runs and Codex support are still in beta.

## What happens in the first session

You give the agent your site's address and the repo folder. It goes through three steps, or two for basic optimization, and records where it stopped after each one, so you can leave and come back.

1. **Profile, about ten minutes.** The agent reads the site, the sitemap, robots.txt and the repo on its own, shows what it found and asks up to ten questions: who comes from search, what that person wants to do, where to lead them in the product, what we never say, a sample of your writing, competitors, languages, how many pages a week you're ready to read, where your readers talk about the job they're doing, and what you already know about their pains.

   Then comes **the fork**: the agent proposes the content system or basic optimization, shows what it bases the choice on and waits for your decision.

2. **Content system: strategy.** Demand research and a `STRATEGY.md` with query clusters. You mark each cluster "yes", "no" or "later", and what you marked becomes the plan.
3. **Content system: first page.** A brief, a draft, a review by another model and a PR. If the site has no blog and the stack fits (a static site, Next.js with the App Router, Vite with React), the first page arrives together with a small blog in the same PR.

Basic optimization replaces steps 2 and 3: one PR of search fixes, a Search Console connection, sitemap and URL submission to search engines after the merge, and a draft store listing if people find the product through an app store.

## Can AI agents read your site

The site audit also checks how ChatGPT, Claude and coding agents read your pages. Ten checks in order of importance: whether robots.txt lets their bots in, whether the text is in the HTML before JavaScript runs, whether the page fits what an agent reads at once, whether it has a Markdown version, and so on. You get a score per page and a ready prompt for each problem, which ends with the command that proves the fix. After a deploy, `--agents-only` checks the same pages again and says what changed.

The checks follow the free [Agent Visibility Check](https://evilmartians.com/chronicles/agent-visibility-check-a-free-10-point-scan-showing-how-chatgpt-and-claude-code-read-your-site) by Evil Martians and run on your machine: no page address leaves it unless you ask for a comparison with their service. A good score means agents can read the page. It promises no visits.

## Installation

You need Node.js 20 or newer, git and the [GitHub CLI](https://cli.github.com) (`gh`), which the agent uses to open PRs.

Claude Code:

```bash
git clone https://github.com/kirillgreen/seo-machine ~/.claude/skills/seo-machine
```

Codex:

```bash
git clone https://github.com/kirillgreen/seo-machine ~/.agents/skills/seo-machine
```

To update: `git -C <skill folder> pull`.

In Codex you can also put the skill inside the product repo, in `.agents/skills/seo-machine`. The `workspace-write` sandbox needs network access and access to the skill's workspace (`~/seo-machine/<site>/`), and git hooks that write outside it will stop the PR: `references/codex.md` explains how to launch Codex and what to do in these cases.

## First run

Open the agent in your product's folder and write:

```
Connect SEO Machine to my product. Site: https://example.com, the repo is this folder.
```

The agent sets up a workspace at `~/seo-machine/<site>/` that holds the profile, the strategy, the plan, the briefs and the reports. Only pages and fixes reach the product repo, through PRs, so the strategy stays with you even if the repo is public.

## Demand data

- **Free, by default.** Google and Bing autocomplete, Search Console, competitors' sitemaps and reading the search results. This is enough to see which phrases people search for, but it gives no volumes: the strategy marks such clusters "no data".
- **DataForSEO, with your key.** Volumes, competitors' keywords, and search results with the "People also ask" block. The agent shows a cost estimate first and spends only within the per-run and monthly limits you set. On one small app, for example, a request for 106 phrases cost $0.09 and returned volumes for 71 of them; the rest had no data.
- **Bukvarix** for Russian-language queries and Yandex, free.

## Search Console

Without Search Console the agent writes pages and submits them to IndexNow, but it can't see impressions or clicks. If your `gcloud` already has access to Search Console, the connection works right away. Otherwise it takes about eight steps in Google Cloud with your own OAuth client, once, and the agent walks you through them when it gets there.

## What the agent never does

- It never merges without your "ok" and never deploys. After your "ok" it merges only the version of the PR you read, and only with green checks; if the PR has changed since, it asks you to read it again.
- It never spends money beyond your limits. On the free provider the limit is zero.
- It never writes a page without a review by another model and never makes up facts: every claim on a page has a source in the brief.
- It never calls a page "indexed" until Search Console confirms it, and never shows a zero where the source isn't connected.

## Scheduled runs (beta)

Once a week the agent can check the new numbers on its own, propose the next pages and write drafts as pull requests. It offers a schedule at the end of the first session, on either path, and sets everything up itself after your "yes".

- **`launchd` or `cron` with `claude -p`.** The launch script and the permissions file live in `~/.config/seo-machine/`, outside the workspace. This way Claude Code applies the permissions even if the folder was never trusted, and a run can't rewrite its own rules for next week. The script names the skill folder by its full path, without symlinks, because Claude Code launched like this doesn't see the skills in `~/.claude/skills`.
- **A scheduled task in the Claude app.** The task needs only the command `/seo-machine run --site <site>`. Open the workspace once in a regular session so the app trusts it.
- **Codex.** A scheduled run only counts and proposes, because the sandbox won't let it commit: write pages and publish them in a regular session.

The detailed recipes are in `references/run.md`.

## Where it has been tested

- **A flashcard app for learning foreign words.** The skill's method was first run on it by hand, and over three months its weekly impressions in Google grew dozens of times over. The skill is built from that run.
- **An ebook reader for iPhone whose site had no blog.** An agent standing in for a real user went through the first session: the profile, a strategy of six clusters, the first page with a cross-check by another model, and a PR together with the blog.

## How it works inside

`SKILL.md` leads the agent through the stages, `references/` describes each stage, and `scripts/` do the deterministic work (HTTP, Search Console, files, arithmetic) and never call a model. Tests: `npm test`.

## License

MIT
