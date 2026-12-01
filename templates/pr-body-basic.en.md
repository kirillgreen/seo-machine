**Before the merge:** <what comes first and why; or drop the line>

**Why this PR:** Google, Bing, Yandex and AI assistants will understand what the product is and show a clear title and description in the results.

**What changes on the pages**

| Page | Before | After |
|---|---|---|
| <url> | <title and description now> | <title and description after> |

**The rest:** <canonical, Open Graph, the site details search engines read (the logo, the social profile links), sitemap.xml, robots.txt, the key file for sending pages to search engines quickly: one line per change, only what changes>

- <the change and what it does, e.g. “Open Graph: a link to the site in Telegram or Slack shows as a card with a picture” or “canonical: search engines stop counting copies of a page as separate pages”>

**What I ask you to do separately:** <fixes that touch logic, page addresses or the build, such as prerendering; or “nothing”>

**What your answer means**

- **The fixes look right:** write “ok” in the PR, and I merge it myself once its checks pass. After the deploy I check the pages and submit the sitemap and the URLs to search engines.
- **Comment on the PR:** write in the PR what to change, then tell the agent in a session “fix the PR”. Scheduled runs do not act on comments on this PR: a run only reminds you of them in its report and does not merge the PR until you write “ok” again.
- **Close pull request:** the site stays as it is. Say in a comment what did not fit, and I take it into account in the next session.
