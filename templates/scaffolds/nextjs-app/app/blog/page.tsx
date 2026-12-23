import type { Metadata } from "next";
import Link from "next/link";

import { BLOG_DESCRIPTION, BLOG_PATH, BLOG_TITLE, SITE_URL, getPosts } from "./_lib/posts";

const url = `${SITE_URL}${BLOG_PATH}`;

export const metadata: Metadata = {
  title: BLOG_TITLE,
  description: BLOG_DESCRIPTION,
  alternates: { canonical: url, types: { "text/markdown": `${url}.md` } },
};

export default async function BlogIndex() {
  const posts = await getPosts();
  return (
    <>
      <h1>{BLOG_TITLE}</h1>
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
