import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { getPost, getSlugs, postUrl } from "../_lib/posts";

type Props = { params: Promise<{ slug: string }> };

export function generateStaticParams() {
  return getSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) return {};
  const { title, description, date, updated } = post.frontmatter;
  const url = postUrl(slug);
  return {
    title,
    description,
    alternates: { canonical: url, types: { "text/markdown": `${url}.md` } },
    openGraph: { type: "article", url, title, description, publishedTime: date, modifiedTime: updated ?? date },
  };
}

export default async function Page({ params }: Props) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  const { default: Body, frontmatter } = post;
  const { title, description, date, updated } = frontmatter;
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: title,
    description,
    datePublished: date,
    dateModified: updated ?? date,
    mainEntityOfPage: postUrl(slug),
  };

  return (
    <article>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }}
      />
      <h1>{title}</h1>
      <p className="blog-meta">
        <time dateTime={updated ?? date}>{updated ?? date}</time>
      </p>
      <Body />
    </article>
  );
}
