import { readdirSync } from "node:fs";
import path from "node:path";
import type { ComponentType } from "react";

// The production origin. Canonical URLs, the sitemap and the JSON-LD use it,
// so a preview or a local build never names itself as the page's home.
export const SITE_URL = "__SITE_URL__";
export const BLOG_PATH = "/blog";

// One .mdx file per page; the file name is the URL slug.
const CONTENT_DIR = path.join(process.cwd(), "content", "blog");

export type Frontmatter = {
  title: string;
  description: string;
  date: string; // first published, YYYY-MM-DD
  updated?: string; // last material change, YYYY-MM-DD
};

type PostModule = { default: ComponentType; frontmatter: Frontmatter };

export function getSlugs(): string[] {
  return readdirSync(CONTENT_DIR)
    .filter((file) => file.endsWith(".mdx"))
    .map((file) => file.slice(0, -".mdx".length))
    .sort();
}

// null for a slug with no file, so the page can answer 404.
export async function getPost(slug: string): Promise<PostModule | null> {
  if (!getSlugs().includes(slug)) return null;
  return (await import(`../../../content/blog/${slug}.mdx`)) as PostModule;
}

export async function getPosts(): Promise<(Frontmatter & { slug: string })[]> {
  const posts = await Promise.all(
    getSlugs().map(async (slug) => ({ slug, ...(await getPost(slug))!.frontmatter })),
  );
  return posts.sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
}

export const postUrl = (slug: string) => `${SITE_URL}${BLOG_PATH}/${slug}`;
