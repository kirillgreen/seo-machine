import type { MetadataRoute } from "next";

import { SITE_URL } from "./blog/_lib/posts";

// Added only when the site had no robots.txt: allow everything, as before,
// and name the blog sitemap so crawlers find the pages.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: `${SITE_URL}/blog/sitemap.xml`,
  };
}
