// How AI agents read a page: ten checks in priority order. Pure: a fetched page becomes
// compact facts, and the facts plus the answers to a few extra requests become verdicts.
//
// The input comes from any site on the web, so every scan walks forward once, nothing
// throws, and a verdict's `data` holds only numbers, booleans, our own words and URLs.

import { attr, decodeEntities, findMarker, findTagEnd } from './audit.mjs';
import { robotsVerdict } from './robots.mjs';

export const AGENTS_VERSION = 1;

// The bots that open a page to answer a person. Training crawlers are the owner's choice.
export const AGENT_BOTS = Object.freeze([
  'OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User',
  'PerplexityBot', 'Perplexity-User', 'Google-Extended',
]);

// The one place that sets the order; CHECK_IDS follows it.
const CHECKS = Object.freeze([
  ['robots', checkRobots],
  ['serverHtml', checkServerHtml],
  ['semantics', checkSemantics],
  ['readBudget', checkReadBudget],
  ['markdownUrl', checkMarkdownUrl],
  ['negotiation', checkNegotiation],
  ['linkTag', checkLinkTag],
  ['linkHeader', checkLinkHeader],
  ['contentSignal', (page, site) => site.contentSignal],
  ['llmsTxt', checkLlmsTxt],
]);
export const CHECK_IDS = Object.freeze(CHECKS.map(([id]) => id));

export const PAGE_HEADERS = Object.freeze([
  'link', 'vary', 'x-robots-tag', 'cf-mitigated', 'x-vercel-mitigated', 'x-amzn-waf-action', 'x-datadome',
]);

export const MIN_TEXT = 200;
export const READ_LIMIT = 100000;
export const READ_NEAR = Object.freeze([94000, 106000]);
export const READ_SOFT = 48000;

const pass = (code, data = {}) => ({ status: 'pass', code, data });
const fail = (code, data = {}) => ({ status: 'fail', code, data });
const unknown = (code, data = {}) => ({ status: 'unknown', code, data });

const words = (text) => text.toLowerCase().split(/\s+/).filter(Boolean);

function headerOf(headers, name) {
  const value = headers?.[name];
  return typeof value === 'string' ? value : '';
}

// ─── Tokens ──────────────────────────────────────────────────────────────────
// One forward walk splits the page into text, tags, comments and the raw source of
// <script> and <style>. One walk rather than one per element, so a `<!--` inside a
// script or a `<main>` inside a comment cannot confuse the next reader.

const RAW_SOURCE = new Set(['script', 'style']);
const NOT_CONTENT = new Set(['template', 'svg']);

const isSpace = (code) => code === 32 || (code >= 9 && code <= 13);
const isLetter = (code) => (code | 32) >= 97 && (code | 32) <= 122;
const endsName = (code) => Number.isNaN(code) || isSpace(code) || code === 47 || code === 62;

function rawSourceEnd(html, name, from) {
  for (let cursor = from; ;) {
    const at = findMarker(html, `</${name}`, cursor);
    if (at === -1) return html.length;
    cursor = at + name.length + 2;
    if (endsName(html.charCodeAt(cursor))) return at;
  }
}

function tokenize(html) {
  const tokens = [];
  const push = (type, from, to) => { if (to > from) tokens.push({ type, text: html.slice(from, to), live: type === 'text' }); };
  let cursor = 0;
  while (cursor < html.length) {
    const at = html.indexOf('<', cursor);
    if (at === -1) { push('text', cursor, html.length); break; }
    push('text', cursor, at);
    if (html.startsWith('<!--', at)) {
      // From at + 2: `<!-->` is a whole comment. An unclosed one runs to the end.
      const end = html.indexOf('-->', at + 2);
      push('comment', at + 4, end === -1 ? html.length : end);
      cursor = end === -1 ? html.length : end + 3;
      continue;
    }
    const next = html[at + 1];
    const close = next === '/';
    const nameAt = at + (close ? 2 : 1);
    if (!isLetter(html.charCodeAt(nameAt))) {
      // A doctype or another declaration has no text; a lone `<` is text.
      const end = close || next === '!' || next === '?' ? html.indexOf('>', at) : at;
      if (end === at) push('text', at, at + 1);
      cursor = end === -1 ? html.length : end + 1;
      continue;
    }
    let nameEnd = nameAt;
    while (!endsName(html.charCodeAt(nameEnd))) nameEnd += 1;
    const end = findTagEnd(html, nameEnd);
    if (end === -1) break; // a tag cut in the middle ends the page
    const name = html.slice(nameAt, nameEnd).toLowerCase();
    tokens.push({ type: 'tag', name, close, raw: html.slice(at, end + 1), live: true });
    cursor = end + 1;
    if (!close && RAW_SOURCE.has(name)) {
      cursor = rawSourceEnd(html, name, end + 1);
      push('source', end + 1, cursor);
    }
  }
  return silence(tokens);
}

// What stands inside <template> and <svg> is not page content: `live` turns false. An
// opener with no closer after it hides nothing, or one broken icon would hide the page.
function silence(tokens) {
  const lastClose = new Map();
  tokens.forEach((token, i) => { if (token.close && NOT_CONTENT.has(token.name)) lastClose.set(token.name, i); });
  let inside = null;
  let depth = 0;
  tokens.forEach((token, i) => {
    if (inside === null) {
      const opening = NOT_CONTENT.has(token.name) && !token.close && !token.raw.endsWith('/>');
      if (!opening || !(lastClose.get(token.name) > i)) return;
      inside = token.name;
    }
    token.live = false;
    if (token.name !== inside) return;
    if (token.close) depth -= 1;
    else if (!token.raw.endsWith('/>')) depth += 1;
    if (depth === 0 || lastClose.get(inside) === i) { inside = null; depth = 0; }
  });
  return tokens;
}

const opens = (name) => (token) => token.live && token.name === name && !token.close;
const closes = (name) => (token) => token.live && token.name === name && token.close;

// ─── What an agent reads ─────────────────────────────────────────────────────

const HEADING = /^h[1-6]$/;
const BLOCKS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'br', 'tr', 'section', 'ul', 'ol', 'table', 'pre',
  'main', 'article', 'header', 'footer', 'nav', 'title',
]);

function bodyTokens(tokens) {
  const from = tokens.findIndex(opens('body'));
  if (from === -1) return tokens;
  const to = tokens.findLastIndex(closes('body'));
  return tokens.slice(from + 1, to > from ? to : tokens.length);
}

function containerTokens(tokens, name) {
  let depth = 0;
  return tokens.filter((token) => {
    if (opens(name)(token)) depth += 1;
    else if (closes(name)(token) && depth > 0) { depth -= 1; return true; } // the closer still separates texts
    return depth > 0;
  });
}

// What <noscript> says to a browser without JavaScript («turn it on») is not the page.
function textChars(tokens) {
  let inNoscript = false;
  const text = tokens
    .map((token) => {
      if (token.name === 'noscript') inNoscript = !token.close;
      if (token.type === 'text') return token.live && !inNoscript ? token.text : '';
      return BLOCKS.has(token.name) ? ' ' : '';
    })
    .join('')
    .replace(/&(?:#x[0-9a-f]{1,8}|#\d{1,8}|[a-z][a-z0-9]{0,31});/gi, 'x')
    .replace(/\s+/g, ' ')
    .trim();
  return [...text].length;
}

function markdownOfTag({ name, close, raw }) {
  if (HEADING.test(name)) return close ? '\n\n' : `\n\n${'#'.repeat(Number(name[1]))} `;
  if (name === 'li') return '\n';
  if (BLOCKS.has(name)) return '\n\n';
  if (close) return '';
  if (name === 'a') {
    const href = attr(raw, 'href');
    return href === null ? '' : `[](${href})`;
  }
  if (name === 'img') {
    const src = attr(raw, 'src');
    return src === null ? '' : `![${attr(raw, 'alt') ?? ''}](${src})`;
  }
  return '';
}

// The length of the Markdown an agent gets. Agents cut by length, and inline scripts and
// styles count, so the question is where the main content ends, not how long it is.
function readEnd(tokens) {
  const end = ['main', 'article', 'body']
    .map((name) => tokens.findLastIndex(closes(name)))
    .find((at) => at !== -1) ?? tokens.length;
  const out = [];
  let spaced = false;
  const add = (text) => {
    const collapsed = text.replace(/[ \t]+/g, ' ');
    const piece = spaced && collapsed[0] === ' ' ? collapsed.slice(1) : collapsed;
    if (piece === '') return;
    out.push(piece);
    spaced = piece.endsWith(' ');
  };
  for (const token of tokens.slice(0, end)) {
    if (token.type === 'comment') continue;
    add(token.type === 'tag' ? markdownOfTag(token) : token.text);
    if (token.name === 'li' && !token.close) {
      out.push('*   '); // past add(): its spaces must survive the collapsing
      spaced = true;
    }
  }
  return out.join('').replace(/\n{3,}/g, '\n\n').trim().length;
}

// ─── Links to the Markdown copy ──────────────────────────────────────────────

const mediaType = (value) => (typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '');

function parseUrl(href, base) {
  try {
    const url = new URL(href, base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

const absolute = (href, base) => (href.trim() === '' ? null : parseUrl(href, base)?.href ?? null);

function markdownLinkOf({ raw }, base) {
  if (!words(attr(raw, 'rel') ?? '').includes('alternate')) return null;
  if (mediaType(attr(raw, 'type')) !== 'text/markdown') return null;
  return absolute(decodeEntities(attr(raw, 'href') ?? ''), base);
}

function readLinkTags(tokens, base) {
  const inHead = [];
  let inBody = false;
  let closed = false;
  for (const token of tokens) {
    if (closes('head')(token) || opens('body')(token)) closed = true;
    if (!opens('link')(token)) continue;
    const href = markdownLinkOf(token, base);
    if (href === null) continue;
    if (closed) inBody = true;
    else inHead.push(href);
  }
  return { link_tags: inHead, link_tag_in_body: inBody && inHead.length === 0, head_closed: closed };
}

// Splits on a separator that stands outside `<…>` and outside quotes.
function splitOutside(text, separator) {
  const parts = [];
  let start = 0;
  let until = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (until !== null) {
      if (char === '\\' && until === '"') i += 1;
      else if (char === until) until = null;
    } else if (char === '"') until = '"';
    else if (char === '<') until = '>';
    else if (char === separator) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function linkParam(params, name) {
  for (const param of params) {
    const eq = param.indexOf('=');
    if (eq === -1 || param.slice(0, eq).trim().toLowerCase() !== name) continue;
    const value = param.slice(eq + 1).trim();
    return value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  }
  return null;
}

export function parseLinkHeader(value) {
  if (typeof value !== 'string') return [];
  return splitOutside(value, ',').flatMap((part) => {
    const entry = part.trim();
    const end = entry.indexOf('>');
    const href = entry.slice(1, end).trim();
    if (!entry.startsWith('<') || end === -1 || href === '') return [];
    const params = splitOutside(entry.slice(end + 1), ';');
    return [{ href, rel: words(linkParam(params, 'rel') ?? ''), type: linkParam(params, 'type') }];
  });
}

const markdownLinkHeaders = (headers, base) => parseLinkHeader(headerOf(headers, 'link'))
  .filter((entry) => entry.rel.includes('alternate') && mediaType(entry.type) === 'text/markdown')
  .map((entry) => absolute(entry.href, base))
  .filter((href) => href !== null);

// ─── Opt-outs ────────────────────────────────────────────────────────────────

const VALUE_DIRECTIVES = new Set(['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after']);
const BOT_NAME = /^[a-z0-9_.*-]+$/;

// The directives of one robots meta or X-Robots-Tag value that concern Google or everyone.
// A bot's name opens its own list and holds until the next name, in the header only.
function directivesOf(value, { bots }) {
  let counts = true;
  return value.toLowerCase().split(',').flatMap((part) => {
    let rest = part.trim();
    let colon = rest.indexOf(':');
    const name = rest.slice(0, Math.max(colon, 0)).trim();
    if (bots && BOT_NAME.test(name) && !VALUE_DIRECTIVES.has(name)) {
      counts = name === 'googlebot';
      rest = rest.slice(colon + 1).trim();
      colon = rest.indexOf(':');
    }
    if (!counts) return [];
    return colon === -1 ? words(rest) : [`${rest.slice(0, colon).trim()}:${rest.slice(colon + 1).trim()}`];
  });
}

function optOutOf(directives) {
  if (directives.includes('noindex') || directives.includes('none')) return 'noindex';
  return directives.includes('nosnippet') || directives.includes('max-snippet:0') ? 'no_snippet' : null;
}

const headerDirectives = (headers) => directivesOf(headerOf(headers, 'x-robots-tag'), { bots: true });

const metaName = (token) => (attr(token.raw, 'name') ?? '').trim().toLowerCase();

function pageOptOut(metas, headers) {
  const fromMetas = metas
    .filter((token) => ['robots', 'googlebot'].includes(metaName(token)))
    .flatMap((token) => directivesOf(attr(token.raw, 'content') ?? '', { bots: false }));
  return optOutOf([...fromMetas, ...headerDirectives(headers)]);
}

// ─── Tricks that do nothing ──────────────────────────────────────────────────

const HINT_MAX = 1000;
const TOGGLE_MAX = 20; // longer than every toggle word
// Characters of short texts put together for one page. A real page stays far below; one
// that nests thousands of hidden elements would ask for the same text at every level.
const SHORT_TEXT_BUDGET = 8_000_000;
// The French «j'ai» is no AI.
const AI_READER = /(?<!['’])\b(?:AI|LLMs?|agents?|ChatGPT|Claude|GPT)\b/i;
const MARKDOWN_COPY = /\.md\b|llms\.txt|\bmarkdown\b/i;
const HUMAN_SIDE = new Set(['human', 'humans', 'for humans']);
const AGENT_SIDE = new Set(['ai', 'agent', 'agents', 'machine', 'llm', 'for agents', 'for ai']);
const HIDING_CLASSES = ['sr-only', 'visually-hidden', 'screen-reader-text'];
const TOGGLE_TAGS = new Set(['button', 'a', 'label']);
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr',
]);

const collapse = (text) => decodeEntities(text).replace(/\s+/g, ' ');

function isHint(text) {
  const shown = collapse(text).trim();
  return shown.length <= HINT_MAX && AI_READER.test(shown) && MARKDOWN_COPY.test(shown);
}

// attr() answers null both for a bare `hidden` and for none at all. With a marked
// `hidden` added last, null or any other value means the tag had its own.
const hasHidden = (raw) => attr(`${raw.slice(0, -1)} hidden="ours">`, 'hidden') !== 'ours';

function isHidden(raw) {
  if (hasHidden(raw)) return true;
  const classes = words(attr(raw, 'class') ?? '');
  if (HIDING_CLASSES.some((name) => classes.includes(name))) return true;
  const styles = (attr(raw, 'style') ?? '').toLowerCase().replace(/\s+/g, '').split(';');
  return styles.includes('display:none') || styles.includes('display:none!important');
}

const roleOf = (raw) => (attr(raw, 'role') ?? '').trim().toLowerCase();
const isToggle = ({ name, raw }) => TOGGLE_TAGS.has(name) || roleOf(raw) === 'tab';

// A hidden note holds one link at most. A button, a menu or a second link makes it a closed
// menu, such as «Copy as Markdown, Open in ChatGPT», which people open and use.
const MENU_CONTROLS = 2;
function controlsIn({ name, raw }) {
  if (name === 'button' || roleOf(raw).startsWith('menu')) return MENU_CONTROLS;
  return name === 'a' ? 1 : 0;
}

// The short texts of the elements that `limitOf` gives a length limit, as { text, controls }.
// An element's text is a span of one running list, and a span over its limit is never
// put together.
function shortTexts(tokens, limitOf) {
  const found = [];
  const stack = [];
  const openCount = new Map();
  const chunks = [];
  let length = 0;
  let controls = 0;
  let budget = SHORT_TEXT_BUDGET;
  const add = (text) => {
    const piece = length > 0 && chunks.at(-1).endsWith(' ') ? text.trimStart() : text;
    if (piece === '') return;
    chunks.push(piece);
    length += piece.length;
  };
  const closeLast = () => {
    const { token, limit, chunk, start, before } = stack.pop();
    openCount.set(token.name, openCount.get(token.name) - 1);
    // Two more for the spaces at the ends.
    if (limit === 0 || length - start > limit + 2 || budget <= 0) return;
    budget -= length - start;
    found.push({ text: chunks.slice(chunk).join('').trim(), controls: controls - before });
  };
  for (const token of tokens) {
    if (!token.live) continue;
    if (token.type === 'text') { add(collapse(token.text)); continue; }
    if (!token.close) {
      if (!VOID_TAGS.has(token.name)) {
        stack.push({ token, limit: limitOf(token), chunk: chunks.length, start: length, before: controls });
        controls += controlsIn(token);
        openCount.set(token.name, (openCount.get(token.name) ?? 0) + 1);
      }
    } else if (openCount.get(token.name) > 0) {
      // A closer also ends what was left open inside its element; a stray one ends nothing.
      while (stack.at(-1).token.name !== token.name) closeLast();
      closeLast();
    }
    if (BLOCKS.has(token.name)) add(' ');
  }
  while (stack.length > 0) closeLast();
  return found;
}

function debunkedOf(tokens, metas) {
  const toggles = shortTexts(tokens, (token) => (isToggle(token) ? TOGGLE_MAX : 0)).map(({ text }) => text.toLowerCase());
  const signs = {
    aiMetaTags: metas.some((token) => ['ai-content-url', 'llms'].includes(metaName(token))),
    hiddenHint: shortTexts(tokens, (token) => (isHidden(token.raw) ? HINT_MAX : 0))
      .some(({ text, controls }) => controls < MENU_CONTROLS && isHint(text)),
    aiComment: tokens.some((token) => token.type === 'comment' && isHint(token.text)),
    agentToggle: toggles.some((text) => HUMAN_SIDE.has(text)) && toggles.some((text) => AGENT_SIDE.has(text)),
  };
  return Object.keys(signs).filter((sign) => signs[sign]);
}

// ─── The page ────────────────────────────────────────────────────────────────

// A bot wall. The marks in the HTML count only on an answer that is not the page:
// Cloudflare adds its script to ordinary pages too.
export function challengeOf({ status, headers, html }) {
  const header = (name) => headerOf(headers, name).trim().toLowerCase();
  if (header('cf-mitigated') === 'challenge') return 'cloudflare';
  if (header('x-vercel-mitigated') === 'challenge') return 'vercel';
  if (['challenge', 'captcha'].includes(header('x-amzn-waf-action'))) return 'aws';
  if ((status === 403 || status === 429) && header('x-datadome') !== '') return 'datadome';
  // A missing page says 404 with that script in it, too.
  if (typeof html !== 'string' || !(status === 202 || status >= 400) || status === 404 || status === 410) return null;
  if (findMarker(html, '/cdn-cgi/challenge-platform/', 0) !== -1) return 'cloudflare';
  if (findMarker(html, 'captcha-delivery.com', 0) !== -1) return 'datadome';
  return null;
}

export function agentPageFacts({ url, final_url, status, html, truncated, headers }) {
  const tokens = tokenize(typeof html === 'string' ? html : '');
  const metas = tokens.filter(opens('meta'));
  const container = ['main', 'article'].find((name) => tokens.some(opens(name))) ?? null;
  return {
    url,
    final_url,
    status,
    truncated: truncated === true,
    challenge: challengeOf({ status, headers, html }),
    container,
    text_chars: textChars(container === null ? bodyTokens(tokens) : containerTokens(tokens, container)),
    h1: tokens.filter(opens('h1')).length,
    read_end: readEnd(tokens),
    ...readLinkTags(tokens, final_url),
    link_headers: markdownLinkHeaders(headers, final_url),
    opt_out: pageOptOut(metas, headers),
    debunked: debunkedOf(tokens, metas),
  };
}

// ─── Addresses ───────────────────────────────────────────────────────────────

export function markdownUrlFor(finalUrl) {
  const url = parseUrl(finalUrl);
  if (url === null || url.search !== '') return null;
  return `${url.origin}${url.pathname}${url.pathname.endsWith('/') ? 'index.md' : '.md'}`;
}

export function sectionLlmsUrl(finalUrl) {
  const url = parseUrl(finalUrl);
  const section = /^\/[^/]+\//.exec(url?.pathname ?? '');
  return section === null ? null : `${url.origin}${section[0]}llms.txt`;
}

// ─── Answers to the extra requests ───────────────────────────────────────────

const TYPE_CLASSES = new Map([
  ['', 'none'], ['text/markdown', 'markdown'], ['text/html', 'html'], ['application/xhtml+xml', 'html'], ['text/plain', 'plain'],
]);
const typeClass = (probe) => TYPE_CLASSES.get(mediaType(probe.content_type)) ?? 'other';

const bodyOf = (probe) => (typeof probe.body === 'string' ? probe.body : '');
const HTML_STARTS = ['<!doctype', '<html', '<head', '<body'];
// trimStart() takes the BOM too.
function isHtmlBody(probe) {
  const start = bodyOf(probe).trimStart().slice(0, 9).toLowerCase();
  return HTML_STARTS.some((tag) => start.startsWith(tag));
}

const isOk = (probe) => probe?.outcome === 'ok' && probe.status === 200;
const isMarkdown = (probe) => isOk(probe) && typeClass(probe) === 'markdown' && !isHtmlBody(probe);

// An answer that says nothing about the site: no request, no reply, or a closed door.
// A 202 is how AWS WAF asks a browser to prove itself; a page or a file never answers it.
function notChecked(probe) {
  if (probe?.outcome === 'refused') return unknown('refused', { code: probe.code });
  if (probe?.outcome !== 'ok') return unknown('skipped');
  return [202, 401, 403, 429].includes(probe.status) ? unknown('denied', { status: probe.status }) : null;
}

// ─── The checks ──────────────────────────────────────────────────────────────

function checkRobots({ facts }, { robots }) {
  if (robots.status === 'none') return pass('no_file');
  if (robots.status !== 'ok') {
    return /^5\d\d$/.test(robots.why ?? '') ? fail('server_error', { status: Number(robots.why) }) : unknown('not_read');
  }
  const url = parseUrl(facts.final_url);
  const path = url === null ? '/' : `${url.pathname}${url.search}`;
  const bots = AGENT_BOTS.filter((bot) => robotsVerdict(robots.text, bot, path) === 'disallow');
  if (bots.length === 0) return pass('open');
  return fail(bots.length === 1 && bots[0] === 'Google-Extended' ? 'closed_gemini' : 'closed', { bots });
}

function checkServerHtml({ facts }) {
  const data = { chars: facts.text_chars, container: facts.container };
  if (facts.text_chars >= MIN_TEXT) return pass('text', data);
  return facts.truncated ? unknown('cut') : fail('little_text', data);
}

function checkSemantics({ facts }) {
  const { h1, container } = facts;
  // The rest of a cut page can add a container or an h1, but cannot take one away.
  if (facts.truncated && h1 <= 1) return unknown('cut');
  const problems = [];
  if (container === null) problems.push('no_container');
  if (h1 !== 1) problems.push(h1 > 1 ? 'h1_many' : 'h1_none');
  return problems.length === 0 ? pass('clean', { h1, container }) : fail(problems.join('_'), { h1, container });
}

function checkReadBudget({ facts }) {
  const data = { chars: facts.read_end };
  if (facts.read_end > READ_NEAR[1]) return fail('too_long', data);
  if (facts.truncated) return unknown('cut');
  if (facts.read_end >= READ_NEAR[0]) return pass('near_limit', data);
  return pass(facts.read_end > READ_SOFT ? 'over_soft' : 'fits', data);
}

// The page's own `.md` answer alone, before it is compared with the other pages'.
function judgeMarkdownFile(probe) {
  const skipped = notChecked(probe);
  if (skipped !== null) return skipped;
  if (probe.status !== 200) return fail('status', { status: probe.status });
  if (isHtmlBody(probe) || typeClass(probe) === 'html') return fail('html');
  if (typeClass(probe) !== 'markdown') return fail('wrong_type', { type: typeClass(probe) });
  // Otherwise a search engine may index the copy beside the page.
  const canonical = parseLinkHeader(headerOf(probe.headers, 'link')).some((entry) => entry.rel.includes('canonical'));
  return pass('markdown', { search_safe: canonical || optOutOf(headerDirectives(probe.headers)) === 'noindex' });
}

function checkMarkdownUrl(page, site) {
  const url = markdownUrlFor(page.facts.final_url);
  if (url === null) return unknown('query_url');
  if (site.sameFile.has(page)) return fail('same_answer', { url });
  const verdict = judgeMarkdownFile(page.probes.md);
  return { ...verdict, data: { ...verdict.data, url } };
}

function negotiationParts({ accept_md, accept_html, accept_image }) {
  const vary = headerOf(accept_md.headers, 'vary').toLowerCase().split(',').map((token) => token.trim());
  const part = (probe, good) => (notChecked(probe) !== null ? 'unknown' : good(probe) ? 'pass' : 'fail');
  const isHtml = (probe) => isOk(probe) && typeClass(probe) === 'html';
  return {
    markdown: 'pass',
    vary: vary.includes('accept') || vary.includes('*') ? 'pass' : 'fail',
    html: part(accept_html, isHtml),
    image: part(accept_image, (probe) => probe.status === 406 || isHtml(probe)),
  };
}

function checkNegotiation(page, site) {
  const { accept_md: answer } = page.probes;
  const skipped = notChecked(answer);
  if (skipped !== null) return skipped;
  if (!isMarkdown(answer)) {
    const parts = { markdown: 'fail', vary: 'na', html: 'na', image: 'na' };
    return answer.status >= 500 ? fail('server_error', { status: answer.status, parts }) : fail('no_markdown', { parts });
  }
  const parts = negotiationParts(page.probes);
  if (site.sameNegotiated.has(page)) return fail('same_answer', { parts });
  const states = Object.values(parts);
  if (states.includes('fail')) return fail('parts', { parts });
  return states.includes('unknown') ? unknown('parts', { parts }) : pass('works', { parts });
}

// The pages whose Markdown answer another address gave too: a catch-all, not a copy.
function sharedAnswers(pages, probeName, addressOf) {
  const addresses = new Map();
  // Of a file cut at the size limit only the start is known, and that proves nothing.
  const answered = pages.filter(({ facts, probes }) => addressOf(facts.final_url) !== null
    && isMarkdown(probes[probeName]) && bodyOf(probes[probeName]) !== '' && !probes[probeName].truncated);
  for (const { facts, probes } of answered) {
    const body = bodyOf(probes[probeName]);
    addresses.set(body, (addresses.get(body) ?? new Set()).add(addressOf(facts.final_url)));
  }
  return new Set(answered.filter(({ probes }) => addresses.get(bodyOf(probes[probeName])).size > 1));
}

// A link that leads only to the page's own `.md` address is worth what that address
// answered. We never request a link's address, so any other one gets the benefit of doubt.
function isBroken(links, { facts, probes }) {
  const own = markdownUrlFor(facts.final_url);
  return links.every((link) => link.split('#')[0] === own) && judgeMarkdownFile(probes.md).status === 'fail';
}

function checkLinkTag(page) {
  const { link_tags: links, link_tag_in_body: inBody, head_closed: closed, truncated } = page.facts;
  if (links.length > 0) return isBroken(links, page) ? fail('broken') : pass('found');
  if (inBody) return fail('in_body');
  return truncated && !closed ? unknown('cut') : fail('none');
}

function checkLinkHeader(page) {
  const { link_headers: links } = page.facts;
  if (links.length === 0) return fail('none');
  return isBroken(links, page) ? fail('broken') : pass('found');
}

// ─── Content-Signal ──────────────────────────────────────────────────────────

const SIGNAL_KEYS = ['search', 'ai-input'];
const SIGNAL_AGENTS = new Set(['*', ...AGENT_BOTS.map((bot) => bot.toLowerCase())]);

function parseSignal(value) {
  const signal = { yes: new Set(), no: new Set() };
  for (const pair of value.toLowerCase().split(',')) {
    const eq = pair.indexOf('=');
    const answer = eq === -1 ? '' : pair.slice(eq + 1).trim();
    if (answer === 'yes' || answer === 'no') signal[answer].add(pair.slice(0, eq).trim());
  }
  return signal;
}

// Content-Signal lines by group. Groups are cut the way robots.mjs cuts them: only an
// Allow or a Disallow ends the list of agents, so a line before the next User-agent
// stands between agents and belongs to nobody.
function signalGroups(text) {
  const groups = [];
  let group = null;
  for (const raw of text.split('\n')) {
    const line = raw.split('#', 1)[0];
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (group === null || group.ruled) {
        group = { relevant: false, ruled: false, between: 0, signals: [] };
        groups.push(group);
      }
      group.between += group.signals.length;
      group.signals = [];
      if (SIGNAL_AGENTS.has(value.split('/')[0].trim().toLowerCase())) group.relevant = true;
    } else if (group !== null && (key === 'allow' || key === 'disallow')) group.ruled = true;
    else if (group !== null && key === 'content-signal') group.signals.push(parseSignal(value));
  }
  return groups.filter((entry) => entry.relevant);
}

export function contentSignalOf(robotsText) {
  const groups = signalGroups(typeof robotsText === 'string' ? robotsText : '');
  const counted = groups.filter((group) => group.ruled).flatMap((group) => group.signals);
  const refused = SIGNAL_KEYS.filter((key) => counted.some((signal) => signal.no.has(key)));
  if (refused.length > 0) return fail('closed', { keys: refused });
  const missing = counted.map((signal) => SIGNAL_KEYS.filter((key) => !signal.yes.has(key)));
  if (missing.some((keys) => keys.length === 0)) return pass('open');
  if (missing.length > 0) return fail('partial', { keys: missing[0] });
  if (groups.some((group) => group.between > 0)) return fail('between_agents');
  return fail(groups.some((group) => group.signals.length > 0) ? 'no_rules' : 'none');
}

function siteContentSignal(robots) {
  if (robots.status === 'none') return fail('no_file');
  return robots.status === 'ok' ? contentSignalOf(robots.text) : unknown('not_read');
}

// ─── llms.txt ────────────────────────────────────────────────────────────────

// The extra facts of a well-formed llms.txt, or null.
function readLlms(probe) {
  if (!isOk(probe) || isHtmlBody(probe)) return null;
  const body = bodyOf(probe);
  const lines = body.replace(/^\uFEFF/, '').split('\n');
  const title = lines.find((line) => line.trim() !== '') ?? '';
  if (!title.startsWith('# ') || title.slice(2).trim() === '') return null;
  return {
    sections: lines.some((line) => line.startsWith('## ')),
    long: body.length > READ_LIMIT || probe.truncated === true,
  };
}

function checkLlmsTxt({ facts }, { llms, sectionLlms }) {
  const root = readLlms(llms);
  if (root !== null) return pass('root', root);
  const url = sectionLlmsUrl(facts.final_url);
  const section = url === null ? null : readLlms(sectionLlms?.[url]);
  if (section !== null) return pass('section', { url, ...section });
  const skipped = notChecked(llms);
  if (skipped !== null) return skipped;
  if (llms.status !== 200) return fail('status', { status: llms.status });
  return fail(isHtmlBody(llms) || typeClass(llms) === 'html' ? 'html' : 'no_title');
}

// ─── The site ────────────────────────────────────────────────────────────────

function hasAgentSkills(probe) {
  if (!isOk(probe)) return false;
  try {
    const skills = JSON.parse(bodyOf(probe))?.skills;
    return Array.isArray(skills) && skills.length > 0;
  } catch {
    return false;
  }
}

const hasAiTxt = (probe) =>
  isOk(probe) && typeClass(probe) === 'plain' && !isHtmlBody(probe) && bodyOf(probe).trim() !== '';

function pageResult(page, site) {
  const { url, final_url, challenge, opt_out, debunked } = page.facts;
  const challenged = challenge !== null;
  const checks = CHECKS.map(([id, check]) => ({ id, ...(challenged ? unknown('challenged') : check(page, site)) }));
  const count = (status) => checks.filter((check) => check.status === status).length;
  return {
    url,
    final_url,
    state: challenged ? 'challenged' : 'ok',
    challenge,
    checks,
    score: challenged ? null : count('pass'),
    known: checks.length - count('unknown'),
    unknown: count('unknown'),
    first_failed: checks.find((check) => check.status === 'fail')?.id ?? null,
    opt_out,
    debunked,
  };
}

export function evaluateSite({ robots, pages, site }) {
  const read = pages.filter(({ facts }) => facts.challenge === null);
  const shared = {
    robots,
    contentSignal: siteContentSignal(robots),
    llms: site.llms,
    sectionLlms: site.section_llms,
    sameFile: sharedAnswers(read, 'md', markdownUrlFor),
    sameNegotiated: sharedAnswers(read, 'accept_md', (url) => url),
  };
  return {
    pages: pages.map((page) => pageResult(page, shared)),
    findings: { agent_skills: hasAgentSkills(site.skills), ai_txt: hasAiTxt(site.ai_txt) },
  };
}
