# Surface: static HTML, no content yet

Use this when `detect` found no content surface and the site's host serves files from a folder in the repo:
- a Vite or React SPA (Lovable, Netlify, Vercel, Cloudflare Pages): `public/`, which the build copies as it is;
- a static landing on plain hosting or GitHub Pages: the folder that holds its `index.html`;
- an Express (or other Node) server that serves a folder with `express.static`.

`detect` names the candidates in `inventory.json`: `served_dirs`, best first, and `suggested_scaffold`. A Next.js App Router app takes `references/surfaces/nextjs-app.md` instead.

The scaffold adds a `/blog/` collection of plain HTML pages built from Markdown. A small script in the repo, `seo/build-blog.mjs`, writes them into the served folder, and the PR commits the HTML with its source, so the site's own build and deploy stay as they are. It ships in the same PR as the first page: «шаг 1 из 1». Merging it is the user's yes to both.

Stop and ask the user instead when:
- **the site lives outside the repo.** A site builder (Framer, Webflow, Tilda, Wix) or a hosted CMS publishes the pages, and nothing in the repo reaches the live site.
- **the served folder is unclear.** `served_dirs` is empty, or two candidates both look right. An empty list can mean the local checkout is behind the live site: `detect` matches folder titles against the live home page, so run `git fetch` and compare with the remote default branch before asking. Ask which folder the host publishes. To confirm one, pick a file only that folder has (`robots.txt`, `favicon.ico`, an image) and check `curl -sI <origin>/<that file>` answers 200.
- **a catch-all would shadow `/blog/…`.** Most hosts serve a real file before their SPA fallback; these do not:
  - a forced rewrite in Netlify `_redirects` (`/* /index.html 200!`);
  - a `vercel.json` rewrite of every path;
  - an Express route registered before `express.static` (`app.get('*', …)` above it).
- **the server does not serve a folder's `index.html`.** `express.static(dir, { index: false })`, or a hand-written handler that only maps `/` to `index.html`, answers 404 or the home page at `/blog/<slug>/` even when the file is there. Read the server code that serves the folder. The fix (serve `<path>index.html` for a path ending in `/`, redirect `<path>` to `<path>/` when that folder has one) is server code the scaffold cannot carry: propose it to the user as its own small PR, merged before the blog PR.

  Read those files in the repo. After the merge, `curl -sI <origin>/blog/<slug>/` must answer 200 and the raw HTML must hold the page's title; `publish` checks exactly that, and a failure there means the fallback won.
- **the repo already has a `/blog` route or a content folder.** That is a surface, so re-run `detect`.

## What the PR adds

From `templates/scaffolds/static-html/`, plus what the build writes:

| File | What it does |
|---|---|
| `seo/build-blog.mjs` | the builder: Markdown in, HTML out; Node 20+, no dependencies |
| `seo/blog.config.json` | the site's address, the served folder and the blog's names |
| `content/blog/<slug>.md` | the first page, the source of truth |
| `<public>/blog/<slug>/index.html` | the page: title, description, canonical, Open Graph, Article JSON-LD, one `h1`, the CTA; no JavaScript |
| `<public>/blog/index.html` | the index, newest first |
| `<public>/blog/<slug>/index.md`, `<public>/blog/index.md` | the same page and index as Markdown, for AI agents; the HTML names them in its head |
| `<public>/blog/sitemap.xml` | the blog's sitemap, beside any sitemap the site already has |
| `<public>/robots.txt` | one added line naming the blog sitemap (below) |

Replace the placeholders in `seo/blog.config.json`:
- `__ORIGIN__`: the production origin, such as `https://example.com`, with no path.
- `__PUBLIC_DIR__`: the served folder, relative to the repo root (`public`, `landing-static`, or `.` for the root itself).
- `__SITE_NAME__`: the product's name as the site writes it.
- `__BLOG_TITLE__` and `__BLOG_DESCRIPTION__`: written in the page locale.
- `__LOCALE__`: the page locale, such as `en` or `pt-BR`.

The build refuses to run while a placeholder is left.

**No dependencies and no config change.** The PR touches no `package.json`, lockfile or build config.

## Build

```
node <skill-dir>/templates/scaffolds/static-html/seo/build-blog.mjs --root <worktree>
node <skill-dir>/templates/scaffolds/static-html/seo/build-blog.mjs --root <worktree> --check
```

In a page's worktree, run the skill's own copy of the builder with `--root`, as above, never the worktree's `seo/build-blog.mjs`: the branch `seo/<page>` may hold commits someone else pushed, and its copy of the script is checked against the skill's only when `open` runs. This is the form the unattended profile allows. In the owner's checkout the script is the same bytes, and `node seo/build-blog.mjs` and `node seo/build-blog.mjs --check` build that checkout; without `--root` the script finds the repo from its own path, so it runs from any folder. It writes only the files whose content changed, and the same input always gives the same bytes. `--check` changes nothing and exits 1 when the HTML is out of date; run it before `open`. A broken page (no title, a bad date, a CTA URL that is not `https://`, `http://` or a path starting with a single `/`, a source above 256 KB) stops the build before anything is written, and the message names the file.

When a page's Markdown is deleted, the next build removes its folder. It never touches a file under `blog/` that it did not write, except an `index.html` at a page's own address. Four guards stop the build without changing anything:
- `BLOG_NO_CONTENT`: `content/blog/` is missing, empty or unreadable while `blog/` still holds built pages. A moved or emptied source folder never deletes the blog; restore the Markdown, or ask the user if the blog is meant to go.
- `BLOG_NOT_OURS`: an `index.md` the build did not write sits at the address of a Markdown copy. Someone wrote Markdown for agents by hand: ask the user whether to move it or delete it, in their own commit.
- `BLOG_SYMLINK`: `blog/`, a page folder or a page file is a symlink.
- `BLOG_BAD_PAGE` for a file name that is not a slug (`Notes.md`, `my_post.md`): rename it. `README.md` and names starting with `_` or `.` are never pages, but a page PR refuses them too: keep such files out of `content/blog/` in a PR.

## Robots and sitemaps

- **`<public>/robots.txt` exists:** add `Sitemap: <origin>/blog/sitemap.xml` and leave its rules alone. The build prints a note while the line is missing.
- **No robots.txt in the folder:** run `curl -s <origin>/robots.txt` first. A 404 means none is served: create `<public>/robots.txt` with `User-agent: *`, `Allow: /`, a blank line and the `Sitemap:` line. When the live site serves one from somewhere else (server code, the host's settings), ask the user where to add the line.
- **`<public>/sitemap.xml` is a sitemap index** (`<sitemapindex>`): add `<sitemap><loc><origin>/blog/sitemap.xml</loc></sitemap>`. A plain `<urlset>` stays as it is: never overwrite an existing sitemap; the robots line is enough.

`pr.mjs` accepts these two files only in their plain form. `sitemap.xml` starts with the XML declaration and holds one `<urlset>` or `<sitemapindex>` in the sitemaps.org namespace, whose entries carry only `<loc>` (an absolute http or https URL) and an optional `<lastmod>`: no DOCTYPE, comment, stylesheet instruction, `<changefreq>`, `<priority>` or other namespace. `robots.txt` is UTF-8 text with no `<` outside a `#` comment. When the existing sitemap index has more than that, leave it alone and rely on the robots line.

`publish` submits `/blog/sitemap.xml` and the page after the merge.

## Check locally

Serve the folder and audit the page as production will serve it. With Python:

```
python3 -m http.server 4173 --bind 127.0.0.1 --directory <worktree>/<public>
```

Or with Node alone:

```
node -e "const h=require('http'),f=require('fs'),p=require('path'),r=p.resolve(process.argv[1]);h.createServer((q,s)=>{let u=decodeURIComponent(new URL(q.url,'http://x').pathname),x=p.join(r,u);if(!x.startsWith(r))return s.writeHead(403).end();if(u.endsWith('/'))x=p.join(x,'index.html');f.readFile(x,(e,b)=>e?s.writeHead(404).end('not found'):s.writeHead(200,{'content-type':/\.html$/.test(x)?'text/html; charset=utf-8':/\.md$/.test(x)?'text/markdown; charset=utf-8':/\.xml$/.test(x)?'application/xml':'application/octet-stream'}).end(b))}).listen(4173,'127.0.0.1')" <worktree>/<public>
```

Then:

```
node <skill-dir>/scripts/audit.mjs --site <host> --preview http://127.0.0.1:4173 --url <origin>/blog/<slug>/
```

An old Python (3.9 among them) sends `.md` files with no Markdown type, and check 5 of `references/agents.md` then fails in the preview alone; the Node line sends it.

On a fresh scaffold the preview audit finds nothing blocking and no remark, and `validate-page` passes the first page with one warning, `no_examples`.

## Writing the Markdown

- **Frontmatter:** `title`, `description`, `date` (`YYYY-MM-DD`); `updated` on a material change; `locale` only when it differs from `default_locale`; `cta` (below); `noindex: true` to build a page that stays out of the index and the sitemap and gets no Markdown copy; `draft: true` to skip it. Quote a value that contains `:` or `#`.
- **The CTA** is one button or two, side by side (stacked on a phone), at the end of the page. Each has `text` and `url`, the product action with `?ref=seo-<page-id>`; the URL starts with `https://`, `http://` or a single `/`. One button:

  ```
  cta:
    text: Try Acme free
    url: "https://app.acme.example/signup?ref=seo-<page-id>"
  ```

  Two, when the profile names two product actions (an app store and the web app). The App Store link carries `pt` and the page's campaign as `ct`, never `?ref=`, which the App Store drops; `validate-page` names the exact link (`references/write.md` §3):

  ```
  cta:
    - text: Download on the App Store
      url: "https://apps.apple.com/app/id000?pt=<provider token>&ct=<campaign>"
    - text: Open the web app
      url: "https://app.acme.example/?ref=seo-<page-id>"
  ```

  A third is refused; put any other link in the body.
- **The file name is the slug:** `content/blog/<slug>.md`, lowercase letters, digits and hyphens. `README.md` and files starting with `_` or `.` stay out of the blog, and `pr.mjs` refuses them in a page PR.
- **The page and the index** show the same date: `updated` when it is later than `date`, else `date`. The index lists pages newest `date` first.
- **The body** starts with the direct answer and uses `##` for sections. The page renders the `title` as its only `h1`; a `#` in the body becomes `h2`.
- **The Markdown subset:** headings, paragraphs, emphasis, links, images, inline code and fenced code blocks, lists, blockquotes, tables, horizontal rules. Indented code, setext headings, footnotes and raw HTML are not supported: raw HTML shows as text, and `validate-page` fails it as `raw_html`.
- **Images:** the build copies none, and `pr.mjs` refuses any file under `<public>/blog/` the build does not write, so a page PR ships no image. Link an image the site already serves, or ask the user to add one in their own commit (outside `blog/`, for example `<public>/images/`) and link it by that path.

## Adjust to the site

- **The builder stays the skill's.** `pr.mjs` rebuilds the blog with the skill's own copy of `build-blog.mjs` and refuses a repo whose `seo/build-blog.mjs` differs from it (`PR_BUILDER_DIFFERS`), so do not edit the script. A newer skill version updates it only through a PR opened with `--scaffold static-html`:
  1. With the user's yes, set `"scaffold": "static-html"` in `config.json` again.
  2. In the worktree of the next page, copy the skill's `build-blog.mjs` over `seo/build-blog.mjs` and run the build.
  3. Open that page's PR with `--scaffold static-html`. It carries the page, the new builder and what the new builder changes in the older pages; say so in the PR body.
  4. Remove `scaffold` after the merge.

  A blog from before the Markdown copies gets them this way.
- **Fonts and colours go in with the scaffold.** A page PR may not touch `seo/blog.config.json`, so set `fonts`, `font`, `font_head` and `theme` in the scaffold PR. Changing them later takes another PR opened with `--scaffold static-html`, with the user's yes and `"scaffold": "static-html"` in `config.json` again for that PR.
- **Fonts:** set them in `seo/blog.config.json`. `fonts` lists the faces to load, each `{ "family", "weight", "style", "src" }`; `src` is a path in the served folder (`/_ext/fonts/ptsans.woff2`) or a file on `https://fonts.gstatic.com/`, ending in `.woff2`, `.woff`, `.ttf` or `.otf`. The build writes one `@font-face` rule per face with `font-display: swap`. `font` sets the body stack and `font_head` the stack for `h1`–`h3` (it defaults to `font`):

  ```json
  "fonts": [
    { "family": "PT Sans", "weight": 400, "src": "/_ext/fonts/ptsans-regular.woff2" },
    { "family": "PT Sans", "weight": 700, "src": "/_ext/fonts/ptsans-bold.woff2" }
  ],
  "font": "\"PT Sans\", system-ui, sans-serif",
  "font_head": "\"PT Sans\", system-ui, sans-serif"
  ```

  The build refuses any other host, a `src` that is not a plain path, and a family name with characters other than letters, digits, spaces and `. _ ' -` (`BLOG_BAD_CONFIG`). The font files themselves stay outside `blog/`: the user adds them, or they are already on the site.
- **Colours:** set them in `seo/blog.config.json` under `theme`. The keys are `bg` (page background), `fg` (text), `muted` (dates, the header links, quotes) and `accent` (links and the CTA button), and the same four with `_dark` for `prefers-color-scheme: dark`. Each value is a hex colour written `#rgb` or `#rrggbb`; a named colour, `#rrggbbaa`, `var()`, `url()` or anything else stops the build with `BLOG_BAD_CONFIG`. A missing key keeps the builder's default, and a light colour without its `_dark` twin keeps the default dark value, so the dark scheme stays readable. With no `theme` the pages are exactly what the builder writes by default. Fonts and colours together, for a site with black text and a warm grey:

  ```json
  "theme": { "bg": "#ffffff", "fg": "#000000", "muted": "#6b5f57", "accent": "#000000" },
  "fonts": [
    { "family": "PT Sans", "weight": 400, "src": "/_ext/fonts/ptsans-regular.woff2" }
  ],
  "font": "\"PT Sans\", system-ui, sans-serif"
  ```

  Take the values from the site's own stylesheet; ask the user when it names none.
- **The served folder at the repo root:** `"public_dir": "."` in `seo/blog.config.json` and `"scaffold_public_dir": "."` in `config.json`.
- **Another word than "blog":** not supported; the path is fixed in the builder and in `pr.mjs`. Ask the user to keep `/blog/`.

## Behaviour to know

- **The trailing slash.** A page is a folder with `index.html`, so its address is `/blog/<slug>/`. The canonical, the sitemap, `--url` and the route in `inventory.json` all use that form. Most hosts redirect `/blog/<slug>` to it (Express, GitHub Pages, Netlify); some serve both, and the canonical settles which one counts.
- **An unknown slug** gets the host's own 404, or its SPA fallback answering 200. The audit's soft-404 probe asks for a made-up URL at the root, which tells you which.
- **The HTML and the copies are generated.** A hand edit in `<public>/blog/` is lost at the next build; edit the Markdown.
- **The Markdown copies.** `index.md` beside each `index.html` holds the title, the description, the date, the page's address, the body as written and the CTA links. That is the address agents try for a page ending in `/`, so checks 5 and 7 of `references/agents.md` pass. After the merge, `curl -sI <origin>/blog/<slug>/index.md` must answer 200 with `content-type: text/markdown`; a host that sends another type fails check 5, and the type is the owner's host setting.
- **Checks 6 and 8 stay failed here.** A file host answers every request for an address with the same file, so it cannot send Markdown on `Accept: text/markdown`, and the scaffold ships no server code or host settings that could add a `Link` header. Say so when the owner asks about the score.
- **The copies and search.** A file cannot carry a canonical of its own, so the copy names the page's address in its text, and neither the sitemap nor a visible link leads to it. When the host takes header rules (`_headers` on Netlify and Cloudflare Pages, `headers` in `vercel.json`), suggest one to the owner in the PR body: `X-Robots-Tag: noindex` for `/blog/*.md` addresses alone, never for `/blog/*`. It is their own edit; `pr.mjs` refuses the file.
- **GitHub Pages from a branch runs Jekyll.** `gh api repos/<owner>/<repo>/pages --jq .build_type` says `legacy` for it. Jekyll leaves the built HTML and the copies as they are, but it runs `{{ … }}` and `{% … %}` in every Markdown file it is given, and one tag it does not know stops the build of the whole site. An empty `.nojekyll` file at the root of the served folder turns Jekyll off: ask the owner to add it in their own commit before the first page, unless the site is built with Jekyll (a `_config.yml`, `_layouts/`). There, keep both out of the pages, code blocks included.
- **Signup attribution.** The CTA link carries `?ref=seo-<page-id>`. Storing `ref` at signup is product code. Propose it in the PR body as a separate step; never put it in the scaffold.

## The workspace after the scaffold

The surface exists only in the PR, so write it down by hand instead of re-running `detect`.

Until you do, `validate-page` checks the first page against the surface the scaffold adds, as long as `config.json` names the scaffold, and warns `scaffold_surface`. Without a surface and without `scaffold` it stops with `VALIDATE_NO_SURFACE`. Copy the blocks below as they are: the route stays the pattern `/blog/<slug>/`, never the first page's own URL. A route with no `<slug>` names one page, every later page would get its URL, and `validate-page` stops with `VALIDATE_ROUTE_LITERAL` (`detect` warns `routes` about such a `surface.md`).

**`inventory.json`:** add to `surfaces`:

```json
{ "dir": "content/blog", "pattern": "<slug>.md", "count": 1, "locales": ["<locale>"],
  "keys": ["date", "description", "title"], "matched": 0, "routes": ["/blog/<slug>/"] }
```

**`surface.md`** (`title_suffix` is what the build adds after every page title, ` · ` and `site_name` from `seo/blog.config.json`; `validate-page` counts the title with it). A `surface.md` already marked `status: confirmed` is the user's, so `detect` leaves it alone and writes the line only into `surface.inferred.md`: add the `title_suffix` line to the confirmed file yourself, right under its `status` line, with the value `detect` printed in `note title`.:

```
---
status: scaffold static-html
title_suffix: " · <site_name>"
---

# content/blog

## Folder
content/blog

## File name
<slug>.md

## Frontmatter
title, description, date, updated (on a material change), locale (when not the default), cta (text, url)

## Routes
/blog/<slug>/

## Build and verify
node <skill-dir>/templates/scaffolds/static-html/seo/build-blog.mjs --root <worktree>
node <skill-dir>/templates/scaffolds/static-html/seo/build-blog.mjs --root <worktree> --check
python3 -m http.server 4173 --bind 127.0.0.1 --directory <worktree>/<public>, then audit --preview against it

## After deploy
publish submits /blog/sitemap.xml and the page
```

`status: scaffold static-html` holds while the surface exists only in the PR. When the PR merges, `publish` records the merge and sets `status: confirmed` itself; nobody edits it by hand. From then on `detect` leaves this `surface.md` alone, as it does every confirmed one.

Every later page follows the same loop: write the Markdown, run the build, and open the PR with both the source and the generated files.

## Opening the PR

The scaffold touches files outside the surface: `seo/`, the served folder's `blog/`, `robots.txt` and `sitemap.xml`. With the user's yes, set two keys in `config.json`:

```json
"scaffold": "static-html",
"scaffold_public_dir": "<public>"
```

Then open with `--scaffold static-html` (`references/write.md` §5). `pr.mjs` refuses the scaffold with `PR_NO_PUBLIC_DIR` while `scaffold_public_dir` is missing and with `PR_BAD_PUBLIC_DIR` when it leaves the repo.

Once the scaffold PR is merged, remove `scaffold` from `config.json` and keep `scaffold_public_dir`. Later pages then carry their Markdown and their generated `<public>/blog/` files and nothing else of the scaffold, so a scheduled run cannot change the builder or robots.txt.

**How `pr.mjs` checks the blog.** The build is deterministic, so `pr.mjs` rebuilds it: it runs the skill's own `build-blog.mjs` on the staged `content/blog/*.md` and `seo/blog.config.json` in a temp folder, and every staged file under `<public>/blog/` must be byte for byte what that build writes. It refuses, as `PR_PATH_REFUSED` with the path named:
- an `index.md` of the site's own that the build would replace;
- a generated file that differs from the build: a hand edit, or Markdown changed after the last build;
- a file the build writes that is missing or out of date, and a built page whose Markdown is gone;
- anything else under `<public>/blog/`, images included;
- the deletion of a file under `<public>/blog/` that the build did not write (a page without the builder's `generator` tag, a copy without its closing `seo-machine build-blog` comment);
- in `content/blog/`, any name but `<slug>.md`; in `seo/`, anything but `build-blog.mjs` (byte for byte the skill's copy) and `blog.config.json`;
- a page source in `content/blog/` above 256 KB, before anything is built;
- above 2 MB: a file the build writes under `<public>/blog/`, `seo/blog.config.json`, and the served folder's `robots.txt` and `sitemap.xml`.

It runs the check on the staged index and again on the commit it pushes. The build runs in a separate Node process with a 60-second limit. Sources that do not build stop it with `PR_BUILD_FAILED` and the builder's message, and so does a build that runs past the limit. Before any path is checked, `seo/blog.config.json` must name the site's own origin (the one in `config.json`) and a `public_dir` that normalises to exactly `scaffold_public_dir` (`./public/` counts as `public`); anything else is `PR_BUILD_FAILED` with both values named. The fix is always the same: correct the Markdown or the config, run the build, and `open` again; never edit a built file.

**The repo's git hooks run.** `pr.mjs` commits in the worktree with plain `git commit`, so the repo's own hooks (`pre-commit`, `commit-msg` and the rest, from `.git/hooks` or `core.hooksPath`) run on every `open`, including the commit of a base merge. `open` checks the commit after the hooks ran, so a hook that changes the blog is caught before the push. Hooks that live in the repo's files (a `core.hooksPath` folder inside the repo, a hook manager's config) come from the checked-out branch, and a branch someone else pushed to `seo/<page>` can change them. When a `seo/` branch holds commits you did not make, run `pr.mjs remove --discard` and `pr.mjs start` fresh before any build or `open`, and redo the edit. `start` checks out `origin/seo/<page>` when it exists, so if the same commits come back and they are not a reviewer's revision you were asked to work on, hold the page and ask the user.

**Parallel page PRs.** Every page PR rewrites `blog/index.html`, `blog/index.md` and `blog/sitemap.xml`, so once one merges, the others conflict there. `open` handles it: on a site with `scaffold_public_dir`, when `origin/<default branch>` has moved, it merges the base into the page branch, rebuilds the blog with the skill's builder from what the merge staged (a file git does not track, an ignored draft included, never reaches the build) and commits it as `Merge origin/<base> into seo/<page>; rebuild the blog` before the check and the push. If any step fails, the merge is aborted; when even the abort fails, `open` stops with `PR_GIT_FAILED` saying the worktree is mid-merge, and `pr.mjs remove --discard` then `pr.mjs start` recover it. For a PR that was already open when another merged, run `pr.mjs start` and `pr.mjs open` for it again; the PR then merges cleanly. A conflict outside the generated blog (two PRs editing the same Markdown) stops `open` with `PR_BASE_CONFLICT`: hold the page and ask the user.
