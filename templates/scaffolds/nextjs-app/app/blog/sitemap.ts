import type { MetadataRoute } from "next";

import { BLOG_PATH, SITE_URL, getPosts, postUrl } from "./_lib/posts";

// Served at /blog/sitemap.xml, next to whatever sitemap the site already has.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const posts = await getPosts();
  const latest = posts.map((p) => p.updated ?? p.date).sort().at(-1);
  return [
    { url: `${SITE_URL}${BLOG_PATH}`, lastModified: latest },
    ...posts.map((p) => ({ url: postUrl(p.slug), lastModified: p.updated ?? p.date })),
  ];
}
