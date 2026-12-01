import Link from "next/link";

import "./blog.css";

// Links back into the site: the home page, and the product's next step when the
// recipe fills CTA_URL (left empty or unfilled, the link is not rendered).
const SITE_NAME = "__SITE_NAME__";
const CTA_URL: string = "__CTA_URL__";
const CTA_TEXT = "__CTA_TEXT__";

export default function BlogLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="blog">
      <nav className="blog-nav">
        <Link href="/">{SITE_NAME}</Link>
        {CTA_URL !== "" && !/^__[A-Z_]+__$/.test(CTA_URL) && <a href={CTA_URL}>{CTA_TEXT}</a>}
      </nav>
      {children}
    </main>
  );
}
