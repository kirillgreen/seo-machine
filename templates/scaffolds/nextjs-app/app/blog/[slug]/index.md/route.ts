import { markdownResponse, pageMarkdown } from "../../_lib/markdown";
import { getPost, getSlugs, getSource, postUrl } from "../../_lib/posts";

export function generateStaticParams() {
  return getSlugs().map((slug) => ({ slug }));
}

// One page as Markdown. A rewrite in next.config serves it at /blog/<slug>.md.
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = await getPost(slug);
  const url = postUrl(slug);
  if (!post) return markdownResponse(null, url);
  const { title, description, date, updated } = post.frontmatter;
  return markdownResponse(pageMarkdown({ title, description, date: updated ?? date, url, source: getSource(slug) }), url);
}
