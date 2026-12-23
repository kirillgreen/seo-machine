// The technical audit engine: the pinned extractor contract, the raw/rendered
// separation, the server vs client-only JSON-LD split, the check set and the
// sitemap validator's segment-safe origin/path matching. Pure functions over
// caller-supplied bytes — no network, no browser, no store.
//
// Ported verbatim from seo-machine `src/audit.ts` (tag `archive/v0-platform`):
// type annotations removed. Two changes since: a missing canonical is an
// editorial finding, not a hard one, and the canonical compares as a URL.

import { ruPlural } from './plural.mjs';

// @typedef-start
/**
 * @typedef {object} AuditInput
 * @property {string} url
 * @property {number} [status]
 * @property {string} html
 * @property {string | null} rendered_html
 * @property {string | null} [robots_txt]
 * @property {string | null} [x_robots_tag]
 * @property {string | null} [expected_canonical]
 * @property {string | null} [expected_locale]
 * @property {{ locale: string, url: string }[] | null} [locale_group]
 * @property {string | null} [soft404]
 * @property {string | null} [report_locale] the language of finding details: 'ru' or 'en' (default)
 */

/**
 * @typedef {object} PageFacts
 * @property {string | null} title
 * @property {string | null} description
 * @property {string[]} robots
 * @property {boolean} noindex
 * @property {string[]} canonicals
 * @property {{ hreflang: string, href: string }[]} hreflangs
 * @property {string | null} lang
 * @property {number} h1
 * @property {string[]} anchors
 * @property {string[]} json_ld
 * @property {string} text
 */

/** @typedef {'pass' | 'fail' | 'unknown' | 'not_applicable'} CheckStatus */

/**
 * @typedef {object} Finding
 * @property {string} check
 * @property {CheckStatus} status
 * @property {'hard' | 'editorial'} severity
 * @property {string | null} expected
 * @property {string | null} observed
 * @property {string | null} detail
 */

/**
 * @typedef {object} AuditReport
 * @property {string} url
 * @property {Finding[]} findings
 * @property {PageFacts} raw
 * @property {PageFacts | null} rendered
 * @property {boolean} raw_shell
 * @property {{ server: string[], rendered_only: string[] }} json_ld
 * @property {{ raw_chars: number, rendered_chars: number | null }} usable_text
 */
// @typedef-end

const USEFUL_TEXT_MIN = 200;

// The `noindex`/`none` token rule, shared by the robots meta and the
// `X-Robots-Tag` header: a delimited token, never a substring.
const NOINDEX_TOKENS = /(^|[,\s])(noindex|none)([,\s]|$)/;

// ─── The pinned extractor ──────────────────────────────────────────────
// One forward-only cursor scan per concern: every scan is an indexOf-style
// walk, so degenerate markup cannot force tail rescans (the
// `<script>` tail and the sitemap lazy scans are bounded in repair round 2).
// Attribute names are parsed structurally, not searched (F2): a value can
// never be read as an attribute.

export function findMarker(text, marker, from) {
  const m = marker.length;
  const n = text.length;
  outer: for (let i = from; i + m <= n; i += 1) {
    for (let j = 0; j < m; j += 1) {
      let a = text.charCodeAt(i + j);
      const b = marker.charCodeAt(j);
      if (a === b) continue;
      if (a >= 65 && a <= 90) a += 32;
      const folded = b >= 65 && b <= 90 ? b + 32 : b;
      if (a !== folded) continue outer;
    }
    return i;
  }
  return -1;
}

function isNameChar(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordChar(code) {
  return isNameChar(code) || code === 95;
}

// The `>` that ends a tag, where a browser finds it: only a quote that starts a value can
// hide a `>`, so a stray one, as in `<a href="x"">`, does not swallow the tags after it.
export function findTagEnd(text, from) {
  let quote = 0;
  let value = ''; // 'next' right after an equals sign, 'bare' inside a value with no quotes
  for (let i = from; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 62) return i;
    else if (ATTR_SPACE.has(code)) {
      if (value === 'bare') value = '';
    } else if (value === 'next') {
      if (code === 34 || code === 39) { quote = code; value = ''; } else value = 'bare';
    } else if (value === '' && code === 61) value = 'next';
  }
  return -1;
}

function dropRegion(html, open, close) {
  let out = '';
  let cursor = 0;
  for (;;) {
    const at = findMarker(html, open, cursor);
    if (at === -1) return out + html.slice(cursor);
    const end = findMarker(html, close, at + open.length);
    if (end === -1) return out + html.slice(cursor);
    out += `${html.slice(cursor, at)} `;
    cursor = end + close.length;
  }
}

function stripComments(html) {
  return dropRegion(dropRegion(html, '<!--', '-->'), '<![CDATA[', ']]>');
}

// `<scriptx>` is not `<script\b` (the old regex boundary): an opener followed
// by a name character is literal text.
function dropElement(html, name) {
  let out = '';
  let cursor = 0;
  for (;;) {
    const at = findMarker(html, `<${name}`, cursor);
    if (at === -1) return out + html.slice(cursor);
    if (isWordChar(html.charCodeAt(at + name.length + 1))) {
      out += html.slice(cursor, at + 1);
      cursor = at + 1;
      continue;
    }
    const end = findMarker(html, `</${name}>`, at + name.length + 1);
    if (end === -1) return out + html.slice(cursor);
    out += `${html.slice(cursor, at)} `;
    cursor = end + name.length + 3;
  }
}

function deprose(html) {
  let clean = stripComments(html);
  for (const name of ['script', 'style', 'svg']) clean = dropElement(clean, name);
  return clean;
}

function stripTags(html) {
  let out = '';
  let cursor = 0;
  for (;;) {
    const at = html.indexOf('<', cursor);
    if (at === -1) { out += html.slice(cursor); break; }
    const end = html.indexOf('>', at + 1);
    if (end === -1) { out += html.slice(cursor); break; }
    out += `${html.slice(cursor, at)} `;
    cursor = end + 1;
  }
  return out.replace(/&[a-z]{1,32};/gi, ' ').replace(/\s+/g, ' ');
}

const ATTR_SPACE = new Set([32, 9, 10, 13]);

// Structural attribute parse: walk the tag after its name, consuming
// `name = value` pairs and quoted values whole, so `data-x="href='…'"`
// cannot shadow the real `href`.
export function attr(tag, name) {
  const wanted = name.toLowerCase();
  let cursor = 1;
  while (cursor < tag.length && isNameChar(tag.charCodeAt(cursor))) cursor += 1;
  while (cursor < tag.length) {
    const skip = tag.charCodeAt(cursor);
    if (ATTR_SPACE.has(skip) || skip === 47) { cursor += 1; continue; }
    if (skip === 62) return null;
    const nameStart = cursor;
    while (cursor < tag.length) {
      const code = tag.charCodeAt(cursor);
      if (code === 61 || code === 47 || code === 62 || ATTR_SPACE.has(code)) break;
      cursor += 1;
    }
    const attrName = tag.slice(nameStart, cursor).toLowerCase();
    while (cursor < tag.length && ATTR_SPACE.has(tag.charCodeAt(cursor))) cursor += 1;
    let value = null;
    if (tag.charCodeAt(cursor) === 61) {
      cursor += 1;
      while (cursor < tag.length && ATTR_SPACE.has(tag.charCodeAt(cursor))) cursor += 1;
      const quote = tag.charCodeAt(cursor);
      if (quote === 34 || quote === 39) {
        const end = tag.indexOf(String.fromCharCode(quote), cursor + 1);
        value = end === -1 ? tag.slice(cursor + 1) : tag.slice(cursor + 1, end);
        cursor = end === -1 ? tag.length : end + 1;
      } else {
        const start = cursor;
        while (cursor < tag.length && !ATTR_SPACE.has(tag.charCodeAt(cursor)) && tag.charCodeAt(cursor) !== 62) cursor += 1;
        value = tag.slice(start, cursor);
      }
    } else if (attrName === '' || cursor === nameStart) {
      cursor += 1;
    }
    if (attrName === wanted) return value;
  }
  return null;
}

function extractJsonLd(html) {
  const blocks = [];
  let from = 0;
  for (;;) {
    const open = findMarker(html, '<script', from);
    if (open === -1) return blocks;
    if (isWordChar(html.charCodeAt(open + 7))) { from = open + 1; continue; }
    const tagEnd = findTagEnd(html, open + 7);
    if (tagEnd === -1) return blocks;
    const close = findMarker(html, '</script>', tagEnd + 1);
    if (close === -1) return blocks;
    const tag = html.slice(open, tagEnd + 1);
    const type = attr(tag, 'type');
    if (type !== null && type.toLowerCase().startsWith('application/ld+json') && attr(tag, 'src') === null) {
      blocks.push(html.slice(tagEnd + 1, close).trim());
    }
    from = close + '</script>'.length;
  }
}

function elementText(text, name) {
  let from = 0;
  for (;;) {
    const open = findMarker(text, `<${name}`, from);
    if (open === -1) return null;
    if (isWordChar(text.charCodeAt(open + name.length + 1))) { from = open + 1; continue; }
    const tagEnd = findTagEnd(text, open + name.length + 1);
    if (tagEnd === -1) return null;
    const close = findMarker(text, `</${name}>`, tagEnd + 1);
    if (close === -1) return null;
    return text.slice(tagEnd + 1, close);
  }
}

function extractTitle(clean) {
  const raw = elementText(clean, 'title');
  return raw === null ? null : stripTags(raw).trim() || null;
}

/**
 * @param {string} html
 * @returns {PageFacts}
 */
export function extractPageFacts(html) {
  const clean = deprose(html);
  const metaTags = [];
  const linkTags = [];
  const anchorTags = [];
  let htmlRaw = null;
  let h1 = 0;
  let cursor = 0;
  for (;;) {
    const at = clean.indexOf('<', cursor);
    if (at === -1) break;
    let scan = at + 1;
    const isClose = clean.charCodeAt(scan) === 47;
    if (isClose) scan += 1;
    const nameStart = scan;
    while (scan < clean.length && isNameChar(clean.charCodeAt(scan))) scan += 1;
    const name = clean.slice(nameStart, scan).toLowerCase();
    const tagEnd = findTagEnd(clean, scan);
    if (tagEnd === -1) break;
    if (!isClose && name !== '') {
      const raw = clean.slice(at, tagEnd + 1);
      if (name === 'h1') h1 += 1;
      else if (name === 'meta') metaTags.push(raw);
      else if (name === 'link') linkTags.push(raw);
      else if (name === 'a') anchorTags.push(raw);
      else if (name === 'html' && htmlRaw === null) htmlRaw = raw;
    }
    cursor = tagEnd + 1;
  }
  const anchors = anchorTags
    .map(tag => attr(tag, 'href'))
    .filter((href) => href !== null);
  const robots = metaTags
    .filter(tag => (attr(tag, 'name') ?? '').toLowerCase() === 'robots')
    .map(tag => (attr(tag, 'content') ?? '').toLowerCase());
  const relTokens = (tag) => (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const descriptionTag = metaTags.find(tag => (attr(tag, 'name') ?? '').toLowerCase() === 'description');
  // Open Graph reads `property` (the protocol's attribute) or, as some themes write it, `name`.
  // The first tag with content wins: a theme that prints an empty tag first still has a value.
  const ogValue = (key) => metaTags
    .filter(t => [attr(t, 'property'), attr(t, 'name')].some(v => (v ?? '').toLowerCase() === key))
    .map(t => (attr(t, 'content') ?? '').trim())
    .find(Boolean) ?? null;
  return {
    title: extractTitle(clean),
    description: descriptionTag === undefined ? null : ((attr(descriptionTag, 'content') ?? '').trim() || null),
    robots,
    noindex: robots.some(content => NOINDEX_TOKENS.test(content)),
    canonicals: linkTags
      .filter(tag => relTokens(tag).includes('canonical'))
      .map(tag => attr(tag, 'href'))
      .filter((href) => href !== null),
    hreflangs: linkTags
      .filter(tag => relTokens(tag).includes('alternate') && attr(tag, 'hreflang') !== null)
      .map(tag => ({ hreflang: attr(tag, 'hreflang'), href: attr(tag, 'href') }))
      .filter((entry) => entry.hreflang !== null && entry.href !== null),
    lang: htmlRaw === null ? null : attr(htmlRaw, 'lang'),
    h1,
    anchors,
    json_ld: extractJsonLd(stripComments(html)),
    text: stripTags(clean).trim(),
    og: { description: ogValue('og:description'), site_name: ogValue('og:site_name'), image: ogValue('og:image') },
  };
}

// ─── The snippet (editorial, outside the pinned check list) ──────────────────
// What a search result shows: the title and description against the bars in
// references/basic.md (30–60 and 70–160 characters), a title the theme cut before
// the brand, a description glued from listing text, an og:description that only
// repeats the site's name, and the home page's og:image. Never blocking.

export const TITLE_BAR = [30, 60];
export const DESCRIPTION_BAR = [70, 160];

const SNIPPET_WORDS = {
  ru: {
    title_length: (n) => `title ${n} ${ruPlural(n, 'знак', 'знака', 'знаков')}, нужно ${TITLE_BAR.join('–')}`,
    title_cut: 'title обрезан перед названием бренда',
    description_length: (n) => `description ${n} ${ruPlural(n, 'знак', 'знака', 'знаков')}, нужно ${DESCRIPTION_BAR.join('–')}`,
    description_glued: 'description похож на склеенный текст листинга',
    og_description: 'og:description повторяет название сайта',
    og_image: 'нет og:image: ссылка на главную придёт без картинки',
  },
  en: {
    title_length: (n) => `the title is ${n} characters, the bar is ${TITLE_BAR.join('–')}`,
    title_cut: 'the title looks cut before the brand',
    description_length: (n) => `the description is ${n} characters, the bar is ${DESCRIPTION_BAR.join('–')}`,
    description_glued: 'the description reads like glued listing text',
    og_description: 'og:description only repeats the site name',
    og_image: 'no og:image: a shared link to the home page has no picture',
  },
};

const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
export const decodeEntities = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, name) => {
  if (name[0] === '#') {
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  }
  return ENTITIES[name.toLowerCase()] ?? m;
});
const visible = (text) => decodeEntities(text).replace(/\s+/g, ' ').trim();
const length = (text) => [...text].length;

// The brand separator: the last « – », « — », « | » or « - » whose tail is a name of up
// to four words. The fragment rules read the text before it:
// - a separator and one to three characters at its end («… | Fra», «…, 40», «… | 3»),
//   unless they are a size (S, XL) or a quantity with a unit («, 1kg»);
// - a last word of two letters that is not a short English or Russian word
//   («… Hanging fo», «… Balls in Pi»), a size, or a unit after a number («1 kg»);
// - a last word of one letter only after a word that needs one more («… for C»), so
//   «Vitamin D» and «Size S» stay whole.
const BRAND_SEPARATOR = / [–—|-] (?=[^–—|]+$)/u;
const SHORT_WORDS = new Set([
  'a', 'i', 'an', 'as', 'at', 'be', 'by', 'do', 'go', 'he', 'if', 'in', 'is', 'it', 'me', 'my', 'no', 'of', 'ok', 'on',
  'or', 'so', 'to', 'up', 'us', 'we', 'tv', 'uk', 'eu', 'uv', 'pc',
  'в', 'и', 'к', 'с', 'у', 'о', 'а', 'я', 'на', 'по', 'до', 'от', 'за', 'не', 'из', 'ко', 'со', 'во', 'об', 'но', 'да', 'то', 'же', 'ли', 'бы',
]);
const SIZE = /^(?:X{0,3}S|M|X{0,3}L)$/;
const UNIT = '(?:mm|cm|m|km|g|kg|mg|ml|l|oz|lb|in|ft|pcs|мм|см|м|г|кг|мл|л|шт)';
const QUANTITY = new RegExp(`^\\d+(?:[.,]\\d+)?${UNIT}$`, 'iu');
const UNIT_AFTER_NUMBER = new RegExp(`\\d\\s+${UNIT}$`, 'iu');
const UNIT_WORD = new RegExp(`^${UNIT}$`, 'u');
const BEFORE_LETTER = new Set(['for', 'of', 'in', 'with', 'and', 'the', 'to', 'a', 'для', 'на', 'в', 'с', 'и', 'из', 'по']);
function looksCut(title) {
  const at = title.search(BRAND_SEPARATOR);
  if (at <= 0) return false;
  const tail = title.slice(at + 3).trim();
  if (!tail || tail.split(/\s+/).length > 4) return false;
  const head = title.slice(0, at).trim();
  const fragment = /[|/—–,]\s*([^\s|/—–,]{1,3})$/u.exec(head);
  if (fragment !== null) return !SIZE.test(fragment[1]) && !QUANTITY.test(fragment[1]);
  const last = /(?:^|\s)(?:(\S+)\s+)?(\p{L}{1,2})$/u.exec(head);
  if (last === null || SIZE.test(last[2]) || UNIT_AFTER_NUMBER.test(head)) return false;
  if ([...last[2]].length === 1) return BEFORE_LETTER.has((last[1] ?? '').toLowerCase());
  return !SHORT_WORDS.has(last[2].toLowerCase());
}

// Listing text glued without spaces:
// - a lower-case word that turns into a capitalised one of four letters or more: a unit
//   after a number («53 cmWidth»), or a head of four letters or more («designLovers»);
//   brand casing (reMarkable, airBnB, iPhone, eBay, macOS), after a number too («2 iPhone
//   cases»), and units alone (mmHg, mmWave) stay silent;
// - a sentence run into the next («rope.Hang»);
// - three shouted words in a row, a shouted word of four letters or more before a colon
//   («KEY FEATURES:»; «USA:» is a country), or one of five letters or more glued to lower
//   case («FEATURESHand»; «DIYers» is a plural); two acronyms (USB HDMI, LED RGB) and a
//   shouted phrase of two words (ПОДАРОЧНЫЙ СЕРТИФИКАТ) are real text.
const CASE_TURN = /(?<!\p{L})(\p{Ll}+)\p{Lu}\p{Ll}{3,}(?!\p{L})/gu;
const GLUED = [
  /\p{Ll}{2}[.!?]\p{Lu}\p{Ll}/u,
  /(?<!\p{L})\p{Lu}{3,}(?:\s+\p{Lu}{2,}){2,}(?!\p{L})/u,
  /(?<!\p{L})(?:\p{Lu}{4,}:|\p{Lu}{5,}\p{Ll}{2,})/u,
];
function looksGlued(text) {
  for (const m of text.matchAll(CASE_TURN)) {
    if ([...m[1]].length >= 4) return true;
    if (/\d\s?$/.test(text.slice(0, m.index)) && UNIT_WORD.test(m[1])) return true;
  }
  return GLUED.some((re) => re.test(text));
}

/**
 * @param {{ url: string, facts: PageFacts, home: boolean, siteNames?: string[], locale?: string | null }} input
 * @returns {Finding[]} editorial findings, one per snippet check that applies
 */
export function snippetFindings({ facts, home, siteNames = [], locale = null }) {
  const words = SNIPPET_WORDS[locale] ?? SNIPPET_WORDS.en;
  const out = [];
  const add = (check, ok, expected, observed, detail) =>
    out.push(finding(check, ok ? 'pass' : 'fail', 'editorial', expected, observed, ok ? null : detail));
  const within = (n, [min, max]) => n >= min && n <= max;
  if (facts.title !== null) {
    const title = visible(facts.title);
    const n = length(title);
    add('title_length', within(n, TITLE_BAR), TITLE_BAR.join('–'), String(n), words.title_length(n));
    add('title_cut', !looksCut(title), 'a whole title before the brand', title, words.title_cut);
  }
  if (facts.description !== null) {
    const description = visible(facts.description);
    const n = length(description);
    add('description_length', within(n, DESCRIPTION_BAR), DESCRIPTION_BAR.join('–'), String(n), words.description_length(n));
    add('description_glued', !looksGlued(description), 'sentences with spaces', description, words.description_glued);
  }
  const og = facts.og ?? {};
  if (og.description !== null && og.description !== undefined) {
    const names = [og.site_name, ...siteNames].filter((v) => typeof v === 'string' && v.trim()).map((v) => visible(v).toLowerCase());
    const own = visible(og.description).toLowerCase();
    add('og_description', !names.includes(own), 'more than the site name', og.description, words.og_description);
  }
  if (home) add('og_image', Boolean(og.image), 'an og:image on the home page', og.image ?? null, words.og_image);
  return out;
}

// ─── The audit (pinned checks, in order) ────────────────────────────────────

// What is wrong with the h1 count, in words, in the report language.
const H1_DETAIL = {
  ru: { none: 'нет h1', many: (n) => `${n} h1 вместо одного` },
  en: { none: 'no h1', many: (n) => `${n} h1 instead of one` },
};
function h1Detail(count, locale) {
  const words = H1_DETAIL[locale] ?? H1_DETAIL.en;
  return count === 0 ? words.none : words.many(count);
}

function finding(
  check, status, severity,
  expected, observed, detail = null,
) {
  return { check, status, severity, expected, observed, detail };
}

// robots.txt: comments stripped; only the `*` group applies (the audited
// UA is unspecified); empty-path rules are ignored; the longest matching path
// wins, ties go to Allow.
function robotsDisallows(robotsTxt, urlPath) {
  const groups = new Map([['*', []]]);
  let group = null;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const field = (match[1] ?? '').toLowerCase();
    const value = (match[2] ?? '').trim();
    if (field === 'user-agent') {
      group = value.toLowerCase();
      if (!groups.has(group)) groups.set(group, []);
    } else if ((field === 'allow' || field === 'disallow') && group !== null) {
      const list = groups.get(group);
      if (list !== undefined) list.push({ allow: field === 'allow', path: value });
    }
  }
  const rules = (groups.get('*') ?? []).filter(rule => rule.path !== '');
  let best = null;
  for (const rule of rules) {
    if (!urlPath.startsWith(rule.path)) continue;
    if (best === null || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) best = rule;
  }
  return best !== null && !best.allow;
}

function jsonLdTypes(value) {
  if (Array.isArray(value)) {
    const parts = [];
    for (const entry of value) {
      const entryTypes = jsonLdTypes(entry);
      if (entryTypes === null) return null;
      parts.push(...entryTypes);
    }
    return parts;
  }
  if (value === null || typeof value !== 'object') return null;
  const record = value;
  if (Array.isArray(record['@graph'])) {
    const parts = [];
    for (const entry of record['@graph']) {
      const entryTypes = jsonLdTypes(entry);
      if (entryTypes === null) return null;
      parts.push(...entryTypes);
    }
    return parts;
  }
  const type = record['@type'];
  if (typeof type === 'string') return [type];
  if (Array.isArray(type) && type.every(entry => typeof entry === 'string')) return type;
  return ['unknown'];
}

// Two absolute URLs name the same page when they parse to the same href: the host
// compares without case, a default port drops out and an empty root path is `/`.
// The path keeps its case and its trailing slash: `/a` and `/a/` are two URLs.
// Percent-encoded octets compare as RFC 3986 §6.2.2 normalises them: the hex
// without case (`%d0%bd` is `%D0%BD`), and an encoded unreserved character as the
// character itself (`%7E` is `~`). publish and validate-page compare canonicals with it too.
const UNRESERVED = /[A-Za-z0-9\-._~]/;
const normalOctets = (href) => href.replace(/%[0-9a-fA-F]{2}/g, (octet) => {
  const char = String.fromCharCode(parseInt(octet.slice(1), 16));
  return UNRESERVED.test(char) ? char : octet.toUpperCase();
});

export function sameUrl(a, b) {
  try {
    return normalOctets(new URL(a).href) === normalOctets(new URL(b).href);
  } catch {
    return a === b;
  }
}

/**
 * @param {AuditInput} input
 * @returns {AuditReport}
 */
export function auditPage(input) {
  const raw = extractPageFacts(input.html);
  const rendered = input.rendered_html == null ? null : extractPageFacts(input.rendered_html);
  const pageUrl = new URL(input.url);
  const findings = [];

  const status = input.status ?? null;
  if (status === null) {
    findings.push(finding('status', 'unknown', 'hard', '2xx', null, 'no fetch status supplied'));
  } else {
    const marker = typeof input.soft404 === 'string' && input.soft404.trim() !== '' ? input.soft404 : null;
    const softShell = marker !== null && raw.text.includes(marker);
    findings.push(finding('status', status >= 200 && status < 300 && !softShell ? 'pass' : 'fail', 'hard',
      '2xx and not the soft-404 shell', `${status}${softShell ? ' (soft-404 shell)' : ''}`,
      softShell ? 'the body matches the supplied soft-404 fingerprint' : null));
  }

  const headerRaw = typeof input.x_robots_tag === 'string' ? input.x_robots_tag : null;
  const headerTokens = headerRaw === null ? null : headerRaw.trim().toLowerCase();
  const headerPresent = headerTokens !== null && headerTokens !== '';
  if (raw.robots.length > 0 || headerPresent) {
    const sources = raw.robots.filter(content => content !== '');
    if (headerPresent && headerRaw !== null) sources.push(`header: ${headerRaw}`);
    const noindex = raw.noindex || (headerTokens !== null && NOINDEX_TOKENS.test(headerTokens));
    findings.push(finding('robots_noindex', noindex ? 'fail' : 'pass', 'hard', 'indexable', sources.join(' | ')));
  } else if (input.robots_txt == null) {
    findings.push(finding('robots_noindex', 'unknown', 'hard', 'indexable', null, 'no robots meta and no robots.txt supplied'));
  } else {
    const disallowed = robotsDisallows(input.robots_txt, pageUrl.pathname);
    findings.push(finding('robots_noindex', disallowed ? 'fail' : 'pass', 'hard', 'indexable',
      disallowed ? 'robots.txt disallows the path' : 'robots.txt allows the path'));
  }

  const canonical = raw.canonicals.length === 1 ? (raw.canonicals[0] ?? null) : null;
  if (canonical === null) {
    // No canonical is a remark (engines pick one); two or more still block.
    const severity = raw.canonicals.length === 0 ? 'editorial' : 'hard';
    findings.push(finding('canonical', 'fail', severity, 'exactly one absolute canonical', `count ${raw.canonicals.length}`));
  } else {
    const absolute = /^https?:\/\//.test(canonical);
    const expected = input.expected_canonical ?? input.url;
    findings.push(finding('canonical', absolute && sameUrl(canonical, expected) ? 'pass' : 'fail', 'hard', expected, canonical,
      absolute ? null : 'the canonical is not absolute'));
  }

  findings.push(finding('title', raw.title === null ? 'fail' : 'pass', 'editorial', 'a non-blank title', raw.title));
  findings.push(finding('description', raw.description === null ? 'fail' : 'pass', 'editorial', 'a non-blank description', raw.description));
  findings.push(finding('h1', raw.h1 === 1 ? 'pass' : 'fail', 'editorial', 'exactly one h1', String(raw.h1),
    raw.h1 === 1 ? null : h1Detail(raw.h1, input.report_locale)));

  const rawChars = raw.text.replace(/\s/g, '').length;
  const renderedChars = rendered === null ? null : rendered.text.replace(/\s/g, '').length;
  findings.push(finding('useful_text', rawChars >= USEFUL_TEXT_MIN ? 'pass' : 'fail', 'hard',
    `>= ${USEFUL_TEXT_MIN} non-whitespace characters in the raw response`,
    `${rawChars} raw chars${renderedChars === null ? '' : `, ${renderedChars} rendered`}`));

  const localeRaw = input.expected_locale == null ? '' : String(input.expected_locale);
  const locale = localeRaw.trim() === '' ? null : localeRaw;
  if (locale === null) {
    findings.push(finding('locale', 'not_applicable', 'editorial', null, raw.lang));
  } else {
    const matches = raw.lang !== null && (raw.lang === locale || raw.lang.startsWith(`${locale}-`));
    findings.push(finding('locale', matches ? 'pass' : 'fail', 'editorial', locale, raw.lang));
  }

  if (input.locale_group == null || input.locale_group.length === 0) {
    findings.push(finding('hreflang', 'not_applicable', 'editorial', null, null));
  } else {
    const peers = input.locale_group.filter(member => member.url !== input.url).map(member => member.url);
    const observed = raw.hreflangs.map(entry => entry.href);
    const reciprocal = peers.every(url => observed.includes(url)) && observed.includes(input.url);
    findings.push(finding('hreflang', reciprocal ? 'pass' : 'fail', 'editorial', [input.url, ...peers].join(', '), observed.join(', '),
      reciprocal ? null : 'the alternate set is not reciprocal (self included)'));
  }

  const internalCount = raw.anchors.filter(href => {
    try { return new URL(href, input.url).origin === pageUrl.origin; } catch { return false; }
  }).length;
  findings.push(finding('internal_links', internalCount > 0 ? 'pass' : 'fail', 'editorial', '>= 1 same-origin link', String(internalCount)));

  const types = [];
  let jsonLdFailure = null;
  for (const block of raw.json_ld) {
    try {
      const parsed = JSON.parse(block);
      const blockTypes = jsonLdTypes(parsed);
      if (blockTypes === null) jsonLdFailure = 'a block is not an object (or array of objects)';
      else types.push(...blockTypes);
    } catch (error) {
      jsonLdFailure = error instanceof Error ? error.message : String(error);
    }
  }
  // No block anywhere: structured data is optional, so its absence passes.
  if (raw.json_ld.length === 0 && (rendered === null || rendered.json_ld.length === 0)) {
    findings.push(finding('json_ld', 'pass', 'hard', 'server JSON-LD parses', 'none', null));
  } else {
    findings.push(finding('json_ld', jsonLdFailure !== null ? 'fail' : (types.length > 0 ? 'pass' : 'unknown'), 'hard',
      'server JSON-LD parses', types.join(', '), jsonLdFailure));
  }

  const canonicalForm = (block) => {
    try { return JSON.stringify(JSON.parse(block)); } catch { return block; }
  };
  const rawForms = new Set(raw.json_ld.map(canonicalForm));
  const renderedOnly = rendered === null ? [] : rendered.json_ld.filter(block => !rawForms.has(canonicalForm(block)));

  return {
    url: input.url, findings, raw, rendered,
    raw_shell: rawChars < USEFUL_TEXT_MIN,
    json_ld: { server: raw.json_ld, rendered_only: renderedOnly },
    usable_text: { raw_chars: rawChars, rendered_chars: renderedChars },
  };
}

/**
 * @param {AuditReport} report
 * @returns {boolean}
 */
export function blocked(report) {
  return report.findings.some(entry => entry.severity === 'hard' && entry.status === 'fail');
}

// ─── The sitemap validator ─────────────────────────────────────────

// Path-segment prefix match (REQ-023): exact, or the config form's index, or
// prefix + `/` — never a bare string prefix. Exported for the fetcher (one
// rule, never re-implemented).
/**
 * @param {string} path
 * @param {string} entry
 * @returns {boolean}
 */
export function pathMatches(path, entry) {
  if (path === entry) return true;
  if (entry.endsWith('/') && path === entry.slice(0, -1)) return true;
  const prefix = entry.endsWith('/') ? entry : `${entry}/`;
  return path.startsWith(prefix);
}

const LOC_ENTITIES = { amp: '&', lt: '<', gt: '>' };

// The whole-value CDATA wrapper is unwrapped; a loc whose capture still carries
// markup (`<`) is malformed; entities decode in one pass (`&amp;lt;` stays a
// literal `&lt;`).
function decodeLoc(value) {
  const trimmed = value.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(trimmed);
  const raw = cdata === null ? trimmed : (cdata[1] ?? '').trim();
  if (raw.includes('<')) return { malformed: true, url: raw };
  return { malformed: false, url: raw.replace(/&(amp|lt|gt);/g, (_match, name) => LOC_ENTITIES[name] ?? '') };
}

/**
 * @param {{ xml: string, origin: string, allowed_path_prefixes: string[],
 *   redirect_urls?: string[], noncanonical_urls?: string[], noindex_urls?: string[] }} input
 * @returns {{ ok: true, entries: { url: string, lastmod: string | null }[],
 *   rejected: { url: string, reason: 'malformed' | 'lastmod' | 'cross_origin' | 'private' | 'redirect' | 'noncanonical' | 'noindex' }[] }
 *   | { ok: false, code: 'FORMAT', path: string }}
 */
export function validateSitemap(input) {
  const configOrigin = (() => {
    try {
      const parsed = new URL(input.origin);
      return /^https?:$/.test(parsed.protocol) ? parsed : null;
    } catch { return null; }
  })();
  if (configOrigin === null || !Array.isArray(input.allowed_path_prefixes) || input.allowed_path_prefixes.length === 0) {
    return { ok: false, code: 'FORMAT', path: '/config' };
  }
  const xml = dropRegion(input.xml, '<!--', '-->');
  if (!/^\s*(?:<\?xml\b[\s\S]*?\?>\s*)?<urlset\b/i.test(xml) || !/<\/urlset>\s*$/i.test(xml)) {
    return { ok: false, code: 'FORMAT', path: '/xml' };
  }
  if ((xml.match(/<urlset\b/gi) ?? []).length !== 1) return { ok: false, code: 'FORMAT', path: '/xml' };
  const openCount = (xml.match(/<url\b/gi) ?? []).length;
  const closeCount = (xml.match(/<\/url>/gi) ?? []).length;
  if (openCount !== closeCount) return { ok: false, code: 'FORMAT', path: '/xml' };
  const urlBlocks = xml.match(/<url\b[\s\S]*?<\/url>/gi) ?? [];
  const entries = [];
  const rejected = [];
  const seen = new Set();
  for (const block of urlBlocks) {
    const rawLocs = [];
    let locCursor = 0;
    for (;;) {
      const open = findMarker(block, '<loc', locCursor);
      if (open === -1) break;
      if (isWordChar(block.charCodeAt(open + 4))) { locCursor = open + 1; continue; }
      const tagEnd = findTagEnd(block, open + 4);
      if (tagEnd === -1) break;
      const close = findMarker(block, '</loc>', tagEnd + 1);
      if (close === -1) break;
      rawLocs.push(block.slice(tagEnd + 1, close));
      locCursor = close + '</loc>'.length;
    }
    if (rawLocs.length !== 1) {
      rejected.push({ url: (rawLocs[0] ?? '').trim(), reason: 'malformed' });
      continue;
    }
    const decoded = decodeLoc(rawLocs[0] ?? '');
    if (decoded.malformed) {
      rejected.push({ url: decoded.url, reason: 'malformed' });
      continue;
    }
    const url = decoded.url;
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (parsed === null || !/^https?:$/.test(parsed.protocol)) {
      rejected.push({ url, reason: 'malformed' });
      continue;
    }
    const lastmodRaw = elementText(block, 'lastmod');
    const lastmod = lastmodRaw === null ? null : lastmodRaw.trim();
    if (lastmod !== null && (Number.isNaN(Date.parse(lastmod)) || !/^\d{4}-\d{2}-\d{2}/.test(lastmod))) {
      rejected.push({ url, reason: 'lastmod' });
      continue;
    }
    if (parsed.origin !== configOrigin.origin) {
      rejected.push({ url, reason: 'cross_origin' });
      continue;
    }
    if (!input.allowed_path_prefixes.some(prefix => pathMatches(parsed.pathname, prefix))) {
      rejected.push({ url, reason: 'private' });
      continue;
    }
    if ((input.redirect_urls ?? []).includes(url)) {
      rejected.push({ url, reason: 'redirect' });
      continue;
    }
    if ((input.noncanonical_urls ?? []).includes(url)) {
      rejected.push({ url, reason: 'noncanonical' });
      continue;
    }
    if ((input.noindex_urls ?? []).includes(url)) {
      rejected.push({ url, reason: 'noindex' });
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, lastmod });
  }
  return { ok: true, entries, rejected };
}
