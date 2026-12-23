import { indexMarkdown, markdownResponse } from "../_lib/markdown";
import { BLOG_DESCRIPTION, BLOG_PATH, BLOG_TITLE, SITE_URL, getPosts, postUrl } from "../_lib/posts";

// The blog index as Markdown. A rewrite in next.config serves it at /blog.md.
export async function GET() {
  const posts = (await getPosts()).map((post) => ({ ...post, date: post.updated ?? post.date, url: postUrl(post.slug) }));
  return markdownResponse(
    indexMarkdown({ title: BLOG_TITLE, description: BLOG_DESCRIPTION, posts }),
    `${SITE_URL}${BLOG_PATH}`,
  );
}
