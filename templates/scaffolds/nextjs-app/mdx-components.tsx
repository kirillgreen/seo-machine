import type { MDXComponents } from "mdx/types";

// Required by @next/mdx in the App Router. Map Markdown elements to the site's
// own components here when the blog should look like the rest of the product.
const components: MDXComponents = {};

export function useMDXComponents(): MDXComponents {
  return components;
}
