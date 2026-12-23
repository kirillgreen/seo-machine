// The Markdown copies of the blog, for AI agents. Plain functions with no Node
// imports: the proxy uses this file too, and on Next.js 15 it runs on the edge.

// True when the Accept header names text/markdown and does not rank HTML above it.
// A browser, a search crawler and a bare */* never name it, so they get the page.
export function prefersMarkdown(accept: string | null): boolean {
  const ranks = new Map<string, number>();
  for (const range of (accept ?? "").toLowerCase().split(",")) {
    const [type, ...params] = range.split(";").map((part) => part.trim());
    const q = params.find((param) => param.startsWith("q="));
    const rank = q === undefined ? 1 : Number(q.slice(2));
    ranks.set(type, rank >= 0 && rank <= 1 ? rank : 0);
  }
  const markdown = ranks.get("text/markdown") ?? 0;
  const html = ranks.get("text/html") ?? ranks.get("text/*") ?? ranks.get("*/*") ?? 0;
  return markdown > 0 && markdown >= html;
}

type Entry = { title: string; description: string; date: string; url: string };

const plain = (text: string) => text.replace(/[\\`*_[\]<]/g, "\\$&");
const join = (blocks: string[]) => `${blocks.join("\n\n")}\n`;

// Fenced code, an escaped character, inline code (never past a blank line, a heading or a
// list item), or an MDX comment, in this order: what the first three take is no comment.
const CODE_OR_COMMENT =
  /^(?:[ \t>]|[-*+][ \t]|\d+[.)][ \t])*(`{3,}(?=[^`\n]*$)|~{3,})[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t]*$|$(?![\s\S]))|\\[\s\S]|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*(?:\n|#{1,6}[ \t]|[-*+][ \t]|\d+[.)][ \t]))[\s\S])*?(?<!`)\2(?!`)|\{(?:\s*\/\*(?:(?!\*\/)[\s\S])*\*\/)+\s*\}/gm;

// `source` is the .mdx file. Comments are notes to the authors, so they stay out.
export function pageMarkdown({ title, description, date, url, source }: Entry & { source: string }): string {
  const body = source
    .replace(/\r\n/g, "\n")
    .replace(/^\uFEFF?---\n[\s\S]*?\n---[ \t]*(?:\n|$)/, "")
    .replace(CODE_OR_COMMENT, (match) => (match.startsWith("{") ? "" : match));
  return join([`# ${plain(title)}`, plain(description), `${date} · ${url}`, body.trim()]);
}

export function indexMarkdown({ title, description, posts }: { title: string; description: string; posts: Entry[] }): string {
  const list = posts.map((post) => `- [${plain(post.title)}](${post.url}) (${post.date}): ${plain(post.description)}`);
  return join([`# ${plain(title)}`, plain(description), list.join("\n")]);
}

// The canonical link keeps the copy from competing with the page in search. The page's
// own address answers with either form, so no shared cache may keep the Markdown one: a
// cache that ignores Vary would hand it to browsers and search engines.
export function markdownResponse(body: string | null, page: string): Response {
  const rules = { Vary: "Accept", "Cache-Control": "private, no-cache" };
  if (body === null) {
    return new Response("Not found\n", { status: 404, headers: { ...rules, "Content-Type": "text/plain; charset=utf-8" } });
  }
  return new Response(body, {
    headers: { ...rules, "Content-Type": "text/markdown; charset=utf-8", Link: `<${page}>; rel="canonical"` },
  });
}
