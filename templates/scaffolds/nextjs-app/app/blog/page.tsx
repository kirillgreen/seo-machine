import type { Metadata } from "next";
import Link from "next/link";

import { BLOG_PATH, SITE_URL, getPosts } from "./_lib/posts";

export const metadata: Metadata = {
  title: "__BLOG_TITLE__",
  description: "__BLOG_DESCRIPTION__",
  alternates: { canonical: `${SITE_URL}${BLOG_PATH}` },
};

export default async function BlogIndex() {
  const posts = await getPosts();
  return (
    <>
      <h1>__BLOG_TITLE__</h1>
      <ul className="blog-list">
        {posts.map((post) => (
          <li key={post.slug}>
            <Link href={`${BLOG_PATH}/${post.slug}`}>{post.title}</Link>
            <p>{post.description}</p>
          </li>
        ))}
      </ul>
    </>
  );
}
