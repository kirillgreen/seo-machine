import { NextResponse, type NextRequest } from "next/server";

import { prefersMarkdown } from "./app/blog/_lib/markdown";

// seo-machine: the blog's Markdown copies. Runs on the blog index and its pages alone.
// A client whose Accept header prefers text/markdown gets the copy; everyone else gets
// the page as before, with a Link header that names the copy.
export default function proxy(request: NextRequest) {
  const { basePath, pathname } = request.nextUrl;
  const page = `${basePath}${pathname}`.replace(/\/$/, "");
  if (prefersMarkdown(request.headers.get("accept"))) {
    // A plain URL: a clone of nextUrl would turn into a redirect under trailingSlash.
    return NextResponse.rewrite(new URL(`${page}/index.md`, request.url));
  }
  return NextResponse.next({ headers: { Link: `<${page}.md>; rel="alternate"; type="text/markdown"` } });
}

export const config = { matcher: ["/blog", "/blog/:slug([^/.]+)"] };
