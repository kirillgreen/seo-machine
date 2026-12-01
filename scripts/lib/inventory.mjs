// Inventory library: sitemap parsing, sitemap candidates from robots.txt,
// URL classification into pages and templated collections, a frontmatter
// subset parser, content-surface inference and surface-to-URL matching.
// Pure functions — no network, no filesystem, no clock. Zero dependencies.

// A locale tag: 2–3 letters, optional subtag of 2 letters, 4 letters or 3 digits
// (`en`, `fil`, `pt-BR`, `zh-hans`, `es-419`). Case is kept, compared case-insensitively.
const LOCALE_TAG = '[a-z]{2,3}(?:-(?:[a-z]{2}|[a-z]{4}|\\d{3}))?';
const LOCALE_RE = new RegExp(`^${LOCALE_TAG}$`, 'i');
// `<slug>.<locale>.md(x)` → [, slug, locale, ext].
const SLUG_LOCALE_FILE_RE = new RegExp(`^(.+)\\.(${LOCALE_TAG})\\.(mdx?)$`, 'i');
const CONTENT_EXT_RE = /\.(mdx?)$/i;
const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' };

function invError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const isLocale = (segment) => LOCALE_RE.test(segment);

const safeDecode = (segment) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

// A frontmatter value usable as a locale: a non-empty string, trimmed.
const fmString = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

// Frontmatter keys that are never route fields: they have their own roles.
const NOT_FIELDS = new Set(['locale', 'language', 'title', 'description', 'slug']);
const MAX_FIELD_LENGTH = 80;

// A frontmatter value usable as a URL segment: a string or number, trimmed,
// non-empty, not `.` or `..`, without `/`, at most 80 characters. Null otherwise.
export function fieldValue(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (text === '' || text === '.' || text === '..') return null;
  return !text.includes('/') && text.length <= MAX_FIELD_LENGTH ? text : null;
}

// A surface's routes that a hand can get wrong: a route set where no route has a
// placeholder other than `<locale>` names one page, not a pattern. Returns those
// routes, or [] when at least one route is a pattern (or there are none).
export function literalRoutes(routes) {
  const list = (Array.isArray(routes) ? routes : []).filter((r) => typeof r === 'string' && r.trim() !== '');
  return list.some((r) => /<(?!locale>)[^<>]+>/.test(r)) ? [] : list;
}

function fieldsOf(frontmatter) {
  const fields = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    const text = NOT_FIELDS.has(key) ? null : fieldValue(value);
    if (text !== null) fields[key] = text;
  }
  return fields;
}

const decodeEntities = (s) => s.replace(/&(?:lt|gt|quot|apos|amp);/g, (m) => ENTITIES[m]);

const trimOrigin = (origin) => new URL(origin).origin;

// Splits an on-origin URL into its path segments; null when off-origin.
function pathSegments(url, origin) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== origin) return null;
  return parsed.pathname.split('/').filter(Boolean).map(safeDecode);
}

function splitLocale(segments) {
  if (segments.length && isLocale(segments[0])) return { locale: segments[0], rest: segments.slice(1) };
  return { locale: null, rest: segments };
}

// Sorts locales alphabetically with the unprefixed (null) locale first.
const sortLocales = (locales) => {
  const named = [...locales].filter((l) => l !== null).sort();
  return locales.has(null) ? [null, ...named] : named;
};

export function parseSitemap(xml) {
  const text = String(xml ?? '');
  let kind;
  if (/<sitemapindex[\s>]/i.test(text)) kind = 'index';
  else if (/<urlset[\s>]/i.test(text)) kind = 'urlset';
  else throw invError('INV_BAD_SITEMAP', 'Not a sitemap: no <urlset> or <sitemapindex> root');
  const locs = [];
  for (const m of text.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)) locs.push(decodeEntities(m[1].trim()));
  return { kind, locs };
}

export function sitemapCandidates({ origin, robotsTxt }) {
  const found = [];
  for (const line of String(robotsTxt ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
    if (m && !found.includes(m[1])) found.push(m[1]);
  }
  return found.length ? found : [`${trimOrigin(origin)}/sitemap.xml`];
}

export function classifyUrls(urls, { origin, collectionMin = 200 } = {}) {
  const base = trimOrigin(origin);
  const entries = [];
  const sections = new Map();
  for (const url of urls) {
    const segments = pathSegments(url, base);
    if (!segments) continue;
    const { locale, rest } = splitLocale(segments);
    const section = rest[0] ?? '';
    entries.push({ url, locale, section });
    sections.set(section, (sections.get(section) ?? 0) + 1);
  }
  const collected = new Set(
    [...sections].filter(([section, count]) => section && count >= collectionMin).map(([section]) => section),
  );
  const collections = [...collected].map((section) => {
    const inSection = entries.filter((e) => e.section === section);
    return {
      prefix: `/${section}/`,
      count: inSection.length,
      locales: sortLocales(new Set(inSection.map((e) => e.locale))),
    };
  });
  collections.sort((a, b) => b.count - a.count);
  return { pages: entries.filter((e) => !collected.has(e.section)), collections };
}

function scalar(raw) {
  const value = raw.trim();
  if (value === '' || value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  const quoted = value.match(/^"(.*)"$/) ?? value.match(/^'(.*)'$/);
  return quoted ? quoted[1] : value;
}

export function parseFrontmatter(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0].trim() !== '---') return null;
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) return null;
  const block = lines.slice(1, end);
  const result = {};
  block.forEach((line, i) => {
    // `key: value` or a bare `key:`; skips comments, indented and list lines.
    const m = line.match(/^([^\s#:][^:]*):(?:\s+(.*))?$/);
    if (!m) return;
    const key = m[1].trim();
    const value = m[2] ?? '';
    if (value.trim() === '') {
      // A bare key followed by an indented or list line holds a nested value.
      const next = block[i + 1];
      result[key] = next !== undefined && /^(\s+\S|-\s)/.test(next) ? true : null;
    } else {
      result[key] = scalar(value);
    }
  });
  return result;
}

const isUppercaseName = (name) => {
  const stem = name.replace(CONTENT_EXT_RE, '');
  return /[A-Z]/.test(stem) && !/[a-z]/.test(stem);
};

// Places one content file into its surface: directory, pattern, slug, locale.
function describeFile({ path, frontmatter }) {
  const parts = path.split('/');
  const name = parts.pop();
  const extMatch = name.match(CONTENT_EXT_RE);
  if (!extMatch || isUppercaseName(name)) return null;
  const ext = extMatch[1].toLowerCase();
  const fmLocale = fmString(frontmatter.locale) ?? fmString(frontmatter.language);
  const fmSlug = typeof frontmatter.slug === 'string' ? frontmatter.slug : null;
  const stem = name.replace(CONTENT_EXT_RE, '');
  const byName = name.match(SLUG_LOCALE_FILE_RE);
  let pattern = `<slug>.${ext}`;
  let slug = stem;
  let locale = null;
  if (byName) {
    pattern = `<slug>.<locale>.${ext}`;
    [, slug, locale] = byName;
  } else if (parts.length && isLocale(parts[parts.length - 1])) {
    pattern = `<locale>/<slug>.${ext}`;
    locale = parts.pop();
  }
  return {
    dir: parts.join('/'),
    pattern,
    item: { path, slug: fmSlug ?? slug, locale: fmLocale ?? locale, title: frontmatter.title, fields: fieldsOf(frontmatter) },
  };
}

function surfaceKeys(frontmatters) {
  const counts = new Map();
  for (const fm of frontmatters) for (const key of Object.keys(fm)) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts]
    .filter(([, n]) => n * 2 >= frontmatters.length)
    .map(([key]) => key)
    .sort();
}

export function inferSurfaces(files) {
  const groups = new Map();
  for (const file of files) {
    if (!file.frontmatter || typeof file.frontmatter.title !== 'string') continue;
    const described = describeFile(file);
    if (!described) continue;
    const id = `${described.dir}\n${described.pattern}`;
    if (!groups.has(id)) groups.set(id, { dir: described.dir, pattern: described.pattern, items: [], fms: [] });
    const group = groups.get(id);
    group.items.push(described.item);
    group.fms.push(file.frontmatter);
  }
  return [...groups.values()]
    .filter((g) => g.items.length >= 2)
    .map((g) => ({
      dir: g.dir,
      pattern: g.pattern,
      count: g.items.length,
      locales: [...new Set(g.items.map((i) => i.locale).filter((l) => l !== null))].sort(),
      keys: surfaceKeys(g.fms),
      items: g.items,
    }))
    .sort((a, b) => b.count - a.count);
}

// Ranks locale-normalised templates by item count, then by containing the
// surface folder's last segment, then by more `<…>` segments, then by length
// (then by plain string order when `byName`). A one-segment template (`/<slug>`,
// `/<key>`) needs at least 2 items; templates in `excluded` never rank. Returns
// the dominant template or null.
function dominantTemplate(candidates, folder, { byName = false, excluded = new Set() } = {}) {
  const counts = new Map();
  for (const hits of candidates) {
    for (const template of new Set(hits.map((h) => h.template))) counts.set(template, (counts.get(template) ?? 0) + 1);
  }
  const hasFolder = (template) => (folder && template.split('/').includes(folder) ? 1 : 0);
  const placeholders = (template) => template.split('/').filter((s) => s.startsWith('<')).length;
  const ranked = [...counts]
    .filter(([template, n]) => !excluded.has(template) && (template.split('/').filter(Boolean).length > 1 || n >= 2))
    .sort(([a, na], [b, nb]) => nb - na || hasFolder(b) - hasFolder(a) || placeholders(b) - placeholders(a)
      || a.length - b.length || (byName ? (a < b ? -1 : a > b ? 1 : 0) : 0));
  return ranked.length ? ranked[0][0] : null;
}

// The templates a published URL gives an item through its fields: a segment that
// equals (ignoring case) a field value becomes `<key>` — every such key, one
// template each — and the other segments stay literal. At least one field.
function fieldHits(item, page) {
  const fields = Object.entries(item.fields ?? {});
  let templates = [[]];
  let used = false;
  for (const segment of page.rest) {
    const keys = fields.filter(([, value]) => value.toLowerCase() === segment.toLowerCase()).map(([key]) => `<${key}>`);
    if (keys.length) used = true;
    const options = keys.length ? keys : [segment];
    templates = templates.flatMap((t) => options.map((o) => [...t, o]));
  }
  if (!used) return [];
  // A template that ends in a literal names one page, not a page per item.
  return templates.filter((parts) => parts[parts.length - 1].startsWith('<')).map((parts) => {
    const template = `/${parts.join('/')}${page.slash ?? ''}`;
    return { url: page.url, template, route: page.locale === null ? template : `/<locale>${template}` };
  });
}

// Field templates under which two items get the same URL: such a template names
// a listing, not a page of each item's own.
function sharedTemplates(candidates) {
  const owners = new Map();
  const shared = new Set();
  candidates.forEach((hits, i) => {
    for (const hit of hits) {
      const key = `${hit.template}\n${hit.url}`;
      if (!owners.has(key)) owners.set(key, i);
      else if (owners.get(key) !== i) shared.add(hit.template);
    }
  });
  return shared;
}

export function matchSurface(surface, urls, { origin, defaultLocale } = {}) {
  const base = trimOrigin(origin);
  const defaults = (Array.isArray(defaultLocale) ? defaultLocale : [defaultLocale])
    .filter((l) => typeof l === 'string')
    .map((l) => l.toLowerCase());
  const published = [];
  // Lower-cased segment value → the pages holding it, so field matching only
  // visits pages that share a value with the item.
  const bySegment = new Map();
  for (const url of urls) {
    const segments = pathSegments(url, base);
    if (!segments) continue;
    const { locale, rest } = splitLocale(segments);
    if (!rest.length) continue;
    // A page served as a folder (`/blog/<slug>/`) keeps its slash in the route.
    const slash = new URL(url).pathname.endsWith('/') ? '/' : '';
    const template = `/${[...rest.slice(0, -1), '<slug>'].join('/')}${slash}`;
    const route = locale === null ? template : `/<locale>${template}`;
    const page = { order: published.length, url, locale: locale?.toLowerCase() ?? null, rest, slug: rest[rest.length - 1], template, route, slash };
    published.push(page);
    for (const segment of rest) {
      const value = segment.toLowerCase();
      if (!bySegment.has(value)) bySegment.set(value, new Set());
      bySegment.get(value).add(page);
    }
  }
  const folder = String(surface.dir ?? '').split('/').filter(Boolean).pop() ?? '';
  const localeOf = (item) => {
    const locale = typeof item.locale === 'string' ? item.locale.toLowerCase() : null;
    return locale === null || defaults.includes(locale) ? null : locale;
  };
  const sharingPages = (item) => {
    const want = localeOf(item);
    const pages = new Set();
    for (const value of Object.values(item.fields ?? {})) {
      for (const page of bySegment.get(value.toLowerCase()) ?? []) if (page.locale === want) pages.add(page);
    }
    return [...pages].sort((a, b) => a.order - b.order);
  };
  const candidates = surface.items.map((item) => {
    const want = localeOf(item);
    return published.filter((p) => p.locale === want && p.slug === item.slug);
  });
  const dominant = dominantTemplate(candidates, folder);
  // Slug matching first; items with no hit under the dominant slug template fall back to their fields.
  const fieldCandidates = surface.items.map((item, i) =>
    candidates[i].some((h) => h.template === dominant) ? [] : sharingPages(item).flatMap((p) => fieldHits(item, p)));
  const fieldDominant = dominantTemplate(fieldCandidates, folder, { byName: true, excluded: sharedTemplates(fieldCandidates) });
  const matched = [];
  const unmatched = [];
  const routes = new Set();
  surface.items.forEach((item, i) => {
    const hit = candidates[i].find((h) => h.template === dominant)
      ?? fieldCandidates[i].find((h) => h.template === fieldDominant);
    if (!hit) {
      unmatched.push(item);
      return;
    }
    matched.push({ path: item.path, url: hit.url, locale: item.locale, title: item.title });
    routes.add(hit.route);
  });
  return { matched, unmatched, routes: [...routes].sort() };
}

// One App Router folder that adds no path of its own to a root layout above the
// pages: a dynamic segment (`[locale]`) or a route group (`(site)`). detect reads a
// root layout there; pr.mjs lets the nextjs-app scaffold's blog folder sit there.
export const ROOT_SEGMENT = /^(\[[\w-]+\]|\([\w-]+\))$/;
