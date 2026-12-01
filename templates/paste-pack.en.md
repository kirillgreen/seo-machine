# {{site}} · page to paste · {{date}}

**What happened:** I wrote the page «{{h1}}» from its brief, checked its facts and had another model review the text. The site has no repo, so this pack stands in for a PR.
**What I propose:** create the page {{url}} on the site and move the pieces below into it, as «Where each piece goes» says.
**What I need from you:** read the pack and say «ok» in the session if it is right. Once it is pasted, send me the page's address: I check it on the site and submit it to search.

Pack version: `{{head}}`. When the text changes, the version changes too, and the page needs a new «ok».

## Address

- The page's address (slug; on Shopify, the URL handle): `{{slug}}`
- Full address: {{url}}

## Title and description

- Page heading (H1): {{h1}}
- Search title: {{title}} ({{title_count}})
- Description: {{description}} ({{description_count}})

## Where each piece goes

- **Shopify**, a blog post: the H1 goes into the post's title, the HTML below into its content, pasted as HTML; «Search engine listing» at the bottom of the post holds the title, the description and the address (URL handle).
- **Tilda**: the page settings' SEO section holds the title, the description and the address; the text goes into an HTML block (T123), with an H1 heading above it.
- **Webflow**, **Framer** and **Wix**: the page's SEO settings hold the title and the description; the text and the H1 go into the page itself.

The theme or the platform may add the site's name to every title. I counted the length with that suffix when `surface.md` records it.

## The text as HTML

```html
{{html}}
```

## The text for a plain text block

When the platform takes no HTML, copy the text from here: headings, lists and the table keep their formatting.

{{text}}
{{artefact}}
## Images

{{images}}
