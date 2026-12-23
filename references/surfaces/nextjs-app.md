# Surface: Next.js App Router, no content yet

Use this when the product is a Next.js App Router app and `detect` found no content surface. The scaffold adds a `/blog` collection of MDX pages. It ships in the same PR as the first page. Merging it is the user's yes to both.

Proven on a stock `create-next-app@16.4.0`: TypeScript, Tailwind 4, Turbopack and Cache Components on. On that starter:
- `next build` prerenders the page;
- `audit --preview` finds nothing blocking;
- `validate-page` passes.

The Markdown copies pass checks 5 to 8 of `references/agents.md` in production builds of Next.js 16.5.3, with and without Cache Components, and 15.5.31. On the 15 dev server a post fails check 7, because dev streams the tag into the body: check a build.

`detect` decides the router by the root layout: `layout.*` in `app/` or `src/app/`, or one level down under a dynamic segment or a route group (`src/app/[locale]/layout.jsx`, `app/(site)/layout.tsx`). Its output names the file it found: `scaffold nextjs-app — root layout at src/app/[locale]/layout.jsx → App Router`.

Stop and ask the user instead when:
- the app already has a `/blog` route or a content folder (that is a surface, so re-run `detect`);
- `next` is older than 15.

**The Pages Router only** (`scaffold none — no root layout …`). The scaffold needs the App Router, and `pr.mjs` lets no root layout through, so offer the user these ways forward and let them pick:
- **Add the App Router beside the Pages Router.** Next.js runs both in one app. The user (or their developer) adds a root `app/layout.tsx` that renders `<html>` and `<body>` and merges it. Then run `detect` again: it reads App Router, and the blog scaffold goes in as usual.
- **Basic optimization** (`references/basic.md`): titles, descriptions, markup and the sitemap for the pages the app already has, in one PR, with no new route.
- **A blog in its own folder or subdomain**, outside this app: a separate project the user sets up; once it exists, run `detect` on its repo.

## What the PR adds

From `templates/scaffolds/nextjs-app/`:

| File | What it does |
|---|---|
| `mdx-components.tsx` | required by `@next/mdx` in the App Router |
| `app/blog/_lib/posts.ts` | lists `content/blog/*.mdx` and loads one page; holds `SITE_URL` |
| `app/blog/page.tsx` | the index, newest first |
| `app/blog/[slug]/page.tsx` | one page: metadata, absolute canonical, Article JSON-LD, and a 404 for an unknown slug |
| `app/blog/index.md/route.ts`, `app/blog/[slug]/index.md/route.ts` | the Markdown copies for AI agents, made from the same `.mdx`: `/blog.md` and `/blog/<slug>.md`, through the two rewrites below |
| `proxy.ts` | the `Link` header, and the copy to a client that asks for Markdown; only when the app has no `proxy.*` and no `middleware.*` («The proxy» below) |
| `app/blog/sitemap.ts` | `/blog/sitemap.xml`, beside any sitemap the site already has; it never names the copies |
| `app/blog/layout.tsx`, `blog.css` | readable type, scoped to `.blog`; a link to the home page and to the product's next step |
| `app/robots.ts` | only when the site has no robots.txt: allow all, name the blog sitemap |
| `content/blog/<slug>.mdx` | the first page |

Replace the placeholders:
- `__SITE_URL__`: the production origin, with no trailing slash. With a `basePath` in the config, add it (`https://example.com/docs`), so the canonical, the sitemap and the address of the Markdown copy hold it.
- `__BLOG_TITLE__` and `__BLOG_DESCRIPTION__`: written in the page locale.
- `__SITE_NAME__`: the site's name as its own header shows it; the layout links it to the home page, so the blog is never a page with no link into the rest of the site.
- `__CTA_URL__` and `__CTA_TEXT__`: the product's next step, the first of `next_step_links` in `config.json` tagged `seo-blog` where a page would carry its own id (`?ref=seo-blog`; an App Store link takes `ct=seo-blog`), and its button text in the page locale. With no `next_step_links`, set both to an empty string and the layout renders no such link.

**Dependencies.** Pin `@next/mdx` to the app's own `next` version, and add the rest at these majors: `@mdx-js/loader@3 @mdx-js/react@3 remark-gfm@4 remark-frontmatter@5 remark-mdx-frontmatter@5`, plus `@types/mdx@2` as a dev dependency. Below, `<deps>` stands for that runtime list.

Pick the package manager from `packageManager` in `package.json` (`"yarn@4.5.3"`, `"pnpm@9.15.0"`), else from the lockfile: `package-lock.json` npm, `yarn.lock` yarn, `pnpm-lock.yaml` pnpm, `bun.lock` or `bun.lockb` bun. Two lockfiles: use the one `packageManager` names (with no `packageManager`, the one `detect` reported in `inventory.json` `stack.manager`), leave the other alone, and tell the user in the PR body that the repo has both. Keep the repo's pin style, dependency by dependency: when the existing dependencies are exact versions (no `^` or `~`), add exact ones with the flag in brackets; when they use ranges, add ranges. Never loosen a pin the repo already has: if the install rewrote an existing exact `next` or `react` to a range, put the exact version back before the commit.

| Manager | Runtime dependencies | Dev dependency |
| --- | --- | --- |
| npm | `npm --prefix <worktree> install [--save-exact] <deps>` | `npm --prefix <worktree> install -D [--save-exact] @types/mdx@2` |
| yarn 2+ (berry) | `corepack yarn@<version> --cwd <worktree> add [-E] <deps>` | `corepack yarn@<version> --cwd <worktree> add -D [-E] @types/mdx@2` |
| yarn 1 (classic) | `yarn --cwd <worktree> add [-E] <deps>` | `yarn --cwd <worktree> add -D [-E] @types/mdx@2` |
| pnpm, named in `packageManager` | `corepack pnpm@<version> --dir <worktree> add [-E] <deps>` | `corepack pnpm@<version> --dir <worktree> add -D [-E] @types/mdx@2` |
| pnpm, lockfile only | `pnpm --dir <worktree> add [-E] <deps>` | `pnpm --dir <worktree> add -D [-E] @types/mdx@2` |
| bun | `bun add --cwd <worktree> [-E] <deps>` | `bun add --cwd <worktree> -d [-E] @types/mdx@2` |

`packageManager` naming yarn 2 or later, or a `yarn.lock` that starts with `__metadata`, means berry: run it through `corepack`. `<version>` is the exact version `packageManager` names (`"yarn@4.5.3"` → `corepack yarn@4.5.3`), and it is always written out: corepack picks the version from the folder the command runs in, never from `--cwd` or `--dir`, so a bare `corepack yarn` run from the workspace is Yarn 1 and writes a v1 lockfile into a berry project. A berry `yarn.lock` with no `packageManager` gives no version to pin: ask the user which Yarn the repo uses before installing. A monorepo installs in the app's folder or with the workspace's own command («A monorepo» below).

**`next.config`.** Keep everything that is there, and wrap the export:

```ts
import createMDX from "@next/mdx";

const withMDX = createMDX({
  options: { remarkPlugins: ["remark-gfm", "remark-frontmatter", "remark-mdx-frontmatter"] },
});

export default withMDX(nextConfig);
```

Name the plugins as strings. Turbopack cannot take plugin functions, and `@next/mdx` 16 types accept the names.

Add two rewrites to `nextConfig`, so the copies answer at the page's address plus `.md`:

```ts
async rewrites() {
  return [
    { source: "/blog.md", destination: "/blog/index.md" },
    { source: "/blog/:slug.md", destination: "/blog/:slug/index.md" },
  ];
},
```

When the config already has `rewrites`, put these two first in the list it returns (first in `afterFiles` when it returns an object) and leave the owner's own as they are.

**The proxy.** Add `proxy.ts` only when the app has no `proxy.*` and no `middleware.*`, at the root or under `src/`. Next.js runs one such file, so a second one could switch off the owner's sign-in or locale routing. It goes beside `app/`, and is called `middleware.ts` on Next.js 15. Its matcher takes the blog index and the blog's pages and nothing else of the site.

An app that has its own keeps it untouched: leave `proxy.ts` out, and `pr.mjs` refuses it there anyway. The `.md` addresses and the link tag work without it; checks 6 and 8 of `references/agents.md` stay failed. Say so in the PR body in one line, and offer the few lines of `proxy.ts` as a suggested edit to the owner's own file.

## Adjust to the app

- **`src/` layout:** put `app/blog/*` under `src/app/blog/`, and `mdx-components.tsx` and `proxy.ts` under `src/`. Keep `content/` at the root, and add one `../` to the import in `posts.ts`.
- **A root layout under a segment or group** (`src/app/[locale]/layout.jsx`): `app/blog/` has no layout above it, so `app/blog/layout.tsx` becomes a root layout and renders `<html lang="<page locale>">` and `<body>` around the blog, with the site's global CSS imported when the blog should share it. Then read the app's `middleware.*` or `proxy.*` (Next 16 renamed it): i18n routing often sends every path to a locale prefix, and a matcher that catches `/blog` redirects the new route to `/<locale>/blog`, which does not exist. That file is product code `pr.mjs` refuses, so ask the user to exclude `blog` from the matcher, in their own PR, before the scaffold PR is reviewed. `detect` prints `warn middleware` with the file and its matcher when the matcher catches `/blog/…`, and `note middleware` when it cannot read the matcher.
- **The blog inside the segment or group instead** (`app/[locale]/blog/`, `app/(site)/blog/`), when the user wants it under the app's own layout: put the scaffold's `app/blog/*` there, keep `app/blog/layout.tsx` without `<html>`, and add one `../` to the import in `posts.ts` for the extra folder: `../../../../content/blog/${slug}.mdx` from `app/[locale]/blog/_lib/`, and one more under `src/app/[locale]/`. Under a group the routes stay `/blog/<slug>`. Under `[locale]` every page answers at `/<locale>/blog/<slug>`: set `BLOG_PATH` to the page locale's path (`"/en/blog"`) and write the routes as `/en/blog/<slug>`, so the canonical and the sitemap name that address. The two rewrites and the matcher in `proxy.ts` take the same path, and its import the folder (`./app/[locale]/blog/_lib/markdown`). `pr.mjs` lets the scaffold's blog folder through under one dynamic segment or route group, the shape `detect` reads, and nothing else of that folder: `app/[locale]/page.tsx` is still refused.
- **An existing robots.txt** (`public/robots.txt` or `app/robots.ts`): do not add `app/robots.ts`. Add `Sitemap: <origin>/blog/sitemap.xml` to the one that is there. Leave its rules alone.
- **A monorepo:** when `suggested_scaffold` names a `package_dir` (`apps/web`), every scaffold file goes into that folder: `apps/web/app/blog/`, `apps/web/mdx-components.tsx`, `apps/web/proxy.ts`, `apps/web/next.config.*`, `apps/web/package.json`, and the pages in `apps/web/content/blog/`, because `posts.ts` reads `content/blog` from the folder `next build` runs in. Install with `npm --prefix <worktree>/apps/web …` or the workspace's own command (`corepack pnpm@<version> --dir <worktree> --filter <app> add …`, or plain `pnpm` with no `packageManager`); the lockfile it changes may be the one at the repo root. Record the folder in `config.json` as `"scaffold_package_dir": "apps/web"` together with `"scaffold": "nextjs-app"`. The surface in `inventory.json` and `surface.md` is then `apps/web/content/blog`.
- **Another word than "blog"** (`/guides`, `/learn`): rename `app/blog`, `content/blog` and `BLOG_PATH` together, with the rewrites and the matcher and import in `proxy.ts`.
- **`output: "export"`** in the config: a static export has no rewrites and no proxy. Leave out both, the two `index.md` folders and the `types` line of `alternates` in the two pages; checks 5 to 8 stay failed.
- **The site's own look:** map Markdown elements to the product's components in `mdx-components.tsx` when the user asks. `blog.css` is a readable default, not a design.

## Behaviour to know

- **Unknown slugs.** With Cache Components on, an unknown `/blog/<slug>` answers 200 with Next's not-found page and `<meta name="robots" content="noindex">`. The shell has already streamed, so the status cannot change. Google accepts `noindex` on an error page that cannot send a 404. Without Cache Components the same page answers 404. Never export `dynamicParams`: with Cache Components it fails the build.
- **The Markdown copies.** Each holds the title, the description, the date, the page's address and the body of the `.mdx` as written, without the frontmatter and the `{/* … */}` comments. A new page gets its copy by itself. Every copy answers with `Link: <page>; rel="canonical"`, so it does not compete with the page in search.
- **Two answers at one address.** With `proxy.ts` in place, a page's own address gives Markdown to a client whose `Accept` header names `text/markdown` and does not rank HTML above it. A browser and a search crawler do not name it and get the page as before. The Markdown answer carries `Vary: Accept` and `Cache-Control: private, no-cache`, so a CDN does not keep it and hand it to a reader. The HTML answer cannot carry `Vary: Accept`: Next.js writes that header itself and drops what a proxy or a header rule adds. At worst a CDN gives an agent the HTML it has stored, and the `Link` header in it still names the copy. A CDN rule that ignores the site's cache headers and stores everything under `/blog` breaks that: when the owner has one, leave `proxy.ts` out.
- **Without Cache Components** Next.js makes the copies of the posts at build and the copy of the index on each request. `export const dynamic = "force-static";` in `app/blog/index.md/route.ts` makes that one at build too. With Cache Components that line is an error.
- **`trailingSlash: true`** needs no change: the copy answers both at `/blog/<slug>/index.md`, the address the agent checks try there, and at the `/blog/<slug>.md` the page names.
- **Indexing.** The audit's soft-404 probe asks for a made-up URL at the root, and the root still answers 404.
- **Signup attribution.** The CTA link carries `?ref=seo-<page-id>`. Storing `ref` at signup is product code. Propose it in the PR body as a separate step; never put it in the scaffold.

## Writing MDX

The page format is MDX, not plain Markdown:
- `{`, `}` and `<` start JSX. Write `\{`, `\}` and `&lt;` in prose.
- HTML comments break the build; use `{/* … */}`.
- Frontmatter is YAML: quote a value that contains `:`. Dates are `YYYY-MM-DD`.
- Start the body with the direct answer, and use `##` for sections. The page renders the `title` as its `h1`, so the body has no `#`.

## Build and verify

`next build` is a heavy command: it compiles the whole app, takes minutes and several GB of memory, and needs the dependencies installed first. Install from the lockfile (`npm --prefix <worktree> ci`, `corepack yarn@<version> --cwd <worktree> install --immutable`, `corepack pnpm@<version> --dir <worktree> install --frozen-lockfile` (plain `pnpm` with no `packageManager`), `bun install --cwd <worktree> --frozen-lockfile`) once the scaffold's dependencies are in the lockfile, build (`npm --prefix <worktree> run build`), serve with the app's `start` script, which runs `next start` (`npm --prefix <worktree> run start -- -p <port>`), and run `audit --preview` against it (`references/write.md` §4). When the `start` script already names a port (`next start -p 3000`), a second `-p` does not override it: run `next start -p <port>` directly from the worktree (`npx --prefix <worktree> next start <worktree> -p <port>`, or the manager's own `exec`). Stop the preview server you started once the audit is done; never leave it running between pages. The repo's own checks (a `checks` or `lint` script, CI's steps) run the same way when its instructions ask for them.

`next build` rewrites `next-env.d.ts` (the routes types line). That file is not part of the page, and `pr.mjs open` refuses it as a path outside the scaffold: restore it before `open` with `git -C <worktree> checkout -- next-env.d.ts`. Restore it again after every rebuild.

When the build cannot run in this environment (a sandbox that refuses the command or has no network for the install, a user who rules out heavy jobs, a build that needs secrets the session lacks), its gates have not passed, and `references/rules.md` «Gates before a PR» decides:
- the PR opens as a draft (`pr.mjs open … --draft`);
- its body says which gates did not run and why: the install and the lockfile, `next build`, the preview audit, the repo's checks;
- the run report and the head name the same gates under «Что нужно от тебя».

The PR leaves draft only after the gates have run and passed. An unrun hard gate never yields a ready PR.

## The workspace after the scaffold

The surface exists only in the PR, so write it down by hand instead of re-running `detect`.

Until you do, `validate-page` checks the first page against the surface the scaffold adds, as long as `config.json` names the scaffold, and warns `scaffold_surface`. Without a surface and without `scaffold` it stops with `VALIDATE_NO_SURFACE`. Copy the blocks below as they are: the route stays the pattern `/blog/<slug>`, never the first page's own URL. A route with no `<slug>` names one page, every later page would get its URL, and `validate-page` stops with `VALIDATE_ROUTE_LITERAL` (`detect` warns `routes` about such a `surface.md`).

**`inventory.json`:** add to `surfaces`:

```json
{ "dir": "content/blog", "pattern": "<slug>.mdx", "count": 1, "locales": ["<locale>"],
  "keys": ["date", "description", "title"], "matched": 0, "routes": ["/blog/<slug>"] }
```

**`surface.md`** (keep the `title_suffix` line `detect` wrote: the root layout's `title.template` adds it after every page title, the scaffold's included, and `validate-page` counts the title with it; drop the line when the root layout has no template). A `surface.md` already marked `status: confirmed` is the user's, so `detect` leaves it alone and writes the line only into `surface.inferred.md`: add the `title_suffix` line to the confirmed file yourself, right under its `status` line, with the value `detect` printed in `note title`.:

```
---
status: scaffold nextjs-app
title_suffix: "<the root layout template after %s>"
---

# content/blog

## Folder
content/blog

## File name
<slug>.mdx

## Frontmatter
title, description, date, updated (on a material change)

## Routes
/blog/<slug>

## Build and verify
<install command>
<build command>
<start command> -p <port>, then audit --preview against it

## After deploy
publish submits /blog/sitemap.xml and the page
```

`status: scaffold nextjs-app` holds while the surface exists only in the PR. When the PR merges, `publish` records the merge and sets `status: confirmed` itself; nobody edits it by hand. From then on `detect` leaves this `surface.md` alone, as it does every confirmed one.

`validate-page` then passes the first page with one warning, `no_examples`, until there are other pages to learn from.

## Opening the PR

The scaffold touches files outside the surface: `package.json`, the lockfile, `next.config.*`, `mdx-components.tsx`, `app/blog/` (or the same folder under one segment or group), `proxy.ts`, robots. CI runs these, so `pr.mjs` lets them through only when the user enabled the scaffold. The proxy goes through only as a new file in an app that has none: an edit of the owner's own, or a second one beside it, is `PR_PATH_REFUSED`. One that reached the default branch after the page's branch was made counts too: delete the scaffold's and open again. Nothing else of the app goes in: a link to the blog from the header, the footer or the home page is product code, and `pr.mjs` refuses it (`PR_PATH_REFUSED`). Put those links in the PR body as suggested edits for the owner, one line each with the file, the place, the anchor text and the target (`references/write.md` §5). With the user's yes, set `"scaffold": "nextjs-app"` in `config.json`, then open with `--scaffold nextjs-app` (`references/write.md` §5).

In a monorepo, `"scaffold_package_dir": "apps/web"` moves every one of those paths into the app's folder; the lockfiles are allowed there and at the repo root, since a workspace keeps one lockfile at the root. The same files at the repo root are then refused. A value that is not a plain folder inside the repo (absolute, `..`, `.git`, a control character) stops `open` with `PR_BAD_PACKAGE_DIR`.

Once the scaffold PR is merged, remove `scaffold` from `config.json`. Later pages need only the surface folder, and a scheduled run can never widen what it pushes. `scaffold_package_dir` may stay: without `scaffold` it allows nothing.

**A blog from before the Markdown copies** works as it did, and its pages fail checks 5 to 8. To add the copies, with the user's yes set `"scaffold": "nextjs-app"` in `config.json` again and put them in the next page's PR, opened with `--scaffold nextjs-app`: `_lib/markdown.ts`, the two `index.md` folders, `getSource`, `BLOG_TITLE` and `BLOG_DESCRIPTION` in `_lib/posts.ts`, the `alternates` line of the two pages, the rewrites, and `proxy.ts` under the rule above. Keep what the owner changed in those files since. Remove `scaffold` after the merge.
