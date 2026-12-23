// Builds the blog as plain HTML files the site's host already serves.
//
//   node seo/build-blog.mjs           write the pages
//   node seo/build-blog.mjs --check   change nothing; exit 1 when the HTML is out of date
//   node build-blog.mjs --root <repo>  build another checkout (seo-machine builds a
//                                      page worktree with its own copy this way)
//
// Source: content/blog/<slug>.md, Markdown with frontmatter (title, description,
// date, and optionally updated, locale, cta: {text, url} or a list of up to two,
// noindex, draft). README.md and names starting with _ or . are not pages.
// Settings: seo/blog.config.json (origin, public_dir, site_name, blog_title,
// blog_description, default_locale; optionally fonts, font, font_head, theme).
// Output, inside public_dir: blog/<slug>/index.html, blog/index.html (newest
// first) and blog/sitemap.xml, and an index.md beside each index.html: the same text as
// Markdown, for AI agents (a noindex page has none). Commit them with the source; the host
// serves them as they are, so the site's own build and deploy do not change.
//
// The same input always gives the same bytes: no clock, no randomness, and a
// file is only written when its content differs. Markdown is a small subset
// (headings, paragraphs, emphasis, links, images, fenced code, lists,
// blockquotes, tables, rules); raw HTML in the source is shown as text, never
// passed through. A body `#` renders as h2: the title is the page's only h1.
// Node 20 or newer, no dependencies. Written by seo-machine; edit it freely.

import { lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GENERATOR = 'seo-machine build-blog';
// What tells a file this build wrote from one it must leave alone: a tag in the head, and
// the last line of a copy (a text may quote it anywhere else).
const HTML_MARK = `<meta name="generator" content="${GENERATOR}">`;
const COPY_MARK = `<!-- ${GENERATOR} -->`;
const OURS = {
  'index.html': (text) => text.includes(HTML_MARK),
  'index.md': (text) => text.trimEnd().endsWith(COPY_MARK),
};
const BLOG = 'blog';
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
// A page source above this is refused: the Markdown parser stays fast below it.
const MAX_PAGE = 256 * 1024;
// A link's text or target longer than this is not a link, which keeps each scan short.
const MAX_LINK = 2048;
// An emphasis span longer than this stays plain text, for the same reason.
const MAX_EMPHASIS = 1000;
const CONFIG_KEYS = ['origin', 'public_dir', 'site_name', 'blog_title', 'blog_description', 'default_locale'];
// fonts[].src: a path in the served folder or a file on fonts.gstatic.com, nothing that can close url("…").
const FONT_SRC = /^(?:\/(?!\/)|https:\/\/fonts\.gstatic\.com\/)[A-Za-z0-9._~\/-]+\.(woff2|woff|ttf|otf)$/;
const FONT_FORMAT = { woff2: 'woff2', woff: 'woff', ttf: 'truetype', otf: 'opentype' };
const FONT_FAMILY = /^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,63}$/u;
const FONT_WEIGHT = /^(?:normal|bold|[1-9]00(?: [1-9]00)?)$/;
// theme: the four colour tokens, light and dark; each a #rgb or #rrggbb hex colour.
const THEME_TOKENS = ['bg', 'fg', 'muted', 'accent'];
const THEME_DARK_DEFAULTS = { bg: '#141416', fg: '#ececf0', muted: '#a1a1aa', accent: '#8ab4f8' };
const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const FONT_STACK_ITEM = /^(?:"[\p{L}\p{N} ._'-]{1,64}"|'[\p{L}\p{N} ._-]{1,64}'|[A-Za-z][A-Za-z0-9-]*(?: [A-Za-z][A-Za-z0-9-]*)*)$/u;

function blogError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// ─── Escaping ───

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (text) => String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);

// A link or image target, or null when its scheme could run code (javascript:,
// data:, vbscript: …). Control characters and spaces cannot hide a scheme.
function safeUrl(raw) {
  const url = String(raw).trim();
  const probe = url.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
  const scheme = probe.match(/^([a-z][a-z0-9+.-]*):/);
  if (scheme && !SAFE_SCHEMES.has(scheme[1])) return null;
  return url.replace(/ /g, '%20');
}

// A CTA target: https://, http:// or a path on this site (one /, never //host).
function ctaUrl(raw) {
  const url = String(raw).trim();
  if (/[\u0000-\u0020\u007f\\]/.test(url)) return null;
  if (/^https?:\/\/[^/]/i.test(url) || /^\/(?!\/)/.test(url)) return url;
  return null;
}

// ─── Frontmatter ───

function unquote(raw, where) {
  const value = raw.trim();
  if (value.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(value)) throw where('an unclosed double quote');
    return value.slice(1, -1).replace(/\\(.)/g, (m, c) => ({ n: '\n', t: '\t' })[c] ?? c);
  }
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) throw where('an unclosed single quote');
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return null;
}

function scalar(raw, where) {
  const quoted = unquote(raw, where);
  if (quoted !== null) return quoted;
  const value = raw.replace(/\s+#.*$/, '').trim();
  if (value === '' || value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

// `{ a: 1, b: "two, three" }` → { a: '1', b: 'two, three' }: commas inside quotes stay.
function flowMap(raw, where) {
  const inner = raw.trim().slice(1, -1);
  const parts = [];
  let buf = '';
  let quote = null;
  for (const c of inner) {
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ',') {
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += c;
  }
  if (buf.trim()) parts.push(buf);
  const out = {};
  for (const part of parts) {
    const m = part.match(/^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!m) throw where(`an unreadable entry ${JSON.stringify(part.trim())}`);
    out[m[1]] = scalar(m[2], where);
  }
  return out;
}

// The frontmatter subset pages use: `key: value` scalars, `key:` with indented
// `sub: value` lines under it, or with a list of `- sub: value` items, and
// `key: { a: b }`. Returns { data, body }.
export function parseFrontmatter(text) {
  const lines = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0].trim() !== '---') return { data: {}, body: lines.join('\n') };
  const end = lines.findIndex((line, i) => i > 0 && (line.trim() === '---' || line.trim() === '...'));
  if (end === -1) throw blogError('BLOG_BAD_FRONTMATTER', 'the frontmatter has no closing --- line');
  const data = {};
  let parent = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const where = (what) => blogError('BLOG_BAD_FRONTMATTER', `frontmatter line ${i + 1}: ${what}`);
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\t/.test(line)) throw where('a tab indent; indent with spaces');
    // `  - key: value` (or `  - { … }`) starts a list item under the open key.
    const item = line.match(/^ *- +(.*)$/);
    if (item && parent) {
      if (!Array.isArray(data[parent])) {
        if (Object.keys(data[parent]).length) throw where('a list item after map entries; use one or the other');
        data[parent] = [];
      }
      const rest = item[1].trim();
      if (rest.startsWith('{') && rest.endsWith('}')) {
        data[parent].push(flowMap(rest, where));
        continue;
      }
      const kv = rest.match(/^([A-Za-z_][\w-]*)\s*:(?:\s+(.*))?$/);
      if (!kv) throw where(`cannot read the list item ${JSON.stringify(rest)}`);
      data[parent].push({ [kv[1]]: scalar(kv[2] ?? '', where) });
      continue;
    }
    const nested = line.match(/^ +([A-Za-z_][\w-]*)\s*:(?:\s+(.*))?$/);
    if (nested && parent) {
      const target = Array.isArray(data[parent]) ? data[parent][data[parent].length - 1] : data[parent];
      target[nested[1]] = scalar(nested[2] ?? '', where);
      continue;
    }
    const top = line.match(/^([A-Za-z_][\w-]*)\s*:(?:\s+(.*))?$/);
    if (!top) throw where(`cannot read ${JSON.stringify(line.trim())}`);
    const value = (top[2] ?? '').trim();
    parent = null;
    if (value === '') {
      data[top[1]] = {};
      parent = top[1];
    } else if (value.startsWith('{') && value.endsWith('}')) {
      data[top[1]] = flowMap(value, where);
    } else {
      data[top[1]] = scalar(value, where);
    }
  }
  // A bare `key:` with nothing under it is empty, not an empty map.
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && !Object.keys(value).length) data[key] = null;
  }
  return { data, body: lines.slice(end + 1).join('\n') };
}

// ─── Markdown: inline ───

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

// [text](target "title") starting at src[i] === '['; null when it is not a link.
// Every scan stops after MAX_LINK characters, and all scans in one inline run share
// `budget` (a few dozen steps per source character), so a run of [ or ( stays linear:
// once it is spent, the rest of the text has no links.
const LINK_TITLE = new RegExp(`[ \\t]+("(?:[^"\\\\]|\\\\.){0,${MAX_LINK}}"|'(?:[^'\\\\]|\\\\.){0,${MAX_LINK}}'|\\((?:[^()\\\\]|\\\\.){0,${MAX_LINK}}\\))`, 'y');
const LINK_CLOSE = /[ \t]*\)/y;
function parseLink(src, i, budget) {
  let depth = 0;
  let j = i;
  const textEnd = Math.min(src.length, i + MAX_LINK);
  for (; j < textEnd; j++) {
    if (--budget.left < 0) return null;
    const c = src[j];
    if (c === '\\') {
      j++;
      continue;
    }
    if (c === '[') depth++;
    else if (c === ']' && --depth === 0) break;
  }
  if (j >= textEnd || src[j + 1] !== '(') return null;
  const text = src.slice(i + 1, j);
  let k = j + 2;
  while (src[k] === ' ') k++;
  let target = '';
  if (src[k] === '<') {
    let close = k + 1;
    const limit = Math.min(src.length, k + MAX_LINK);
    while (close < limit && src[close] !== '>' && src[close] !== '\n') {
      if (--budget.left < 0) return null;
      close++;
    }
    if (close >= limit || src[close] !== '>') return null;
    target = src.slice(k + 1, close);
    k = close + 1;
  } else {
    let parens = 0;
    const start = k;
    const limit = Math.min(src.length, k + MAX_LINK);
    for (; k < limit; k++) {
      if (--budget.left < 0) return null;
      const c = src[k];
      if (c === '\\' && k + 1 < src.length) {
        k++;
        continue;
      }
      if (/\s/.test(c)) break;
      if (c === '(') parens++;
      else if (c === ')') {
        if (parens === 0) break;
        parens--;
      }
    }
    if (k >= limit && k < src.length) return null;
    target = src.slice(start, k);
  }
  let title = null;
  LINK_TITLE.lastIndex = k;
  let m = LINK_TITLE.exec(src);
  if (m) {
    title = m[1].slice(1, -1).replace(/\\(.)/g, '$1');
    k += m[0].length;
  }
  LINK_CLOSE.lastIndex = k;
  m = LINK_CLOSE.exec(src);
  if (!m) return null;
  return { text, target, title, end: k + m[0].length };
}

// Each span is at most MAX_EMPHASIS characters, so an unclosed run stays linear.
const SPAN = `([\\s\\S]{0,${MAX_EMPHASIS}}?\\S)`;
const EDGE = '(^|[^\\p{L}\\p{N}_])';
const EMPHASIS = [
  [new RegExp(`\\*\\*\\*(?=\\S)${SPAN}\\*\\*\\*`, 'g'), '<strong><em>$1</em></strong>'],
  [new RegExp(`\\*\\*(?=\\S)${SPAN}\\*\\*`, 'g'), '<strong>$1</strong>'],
  [new RegExp(`${EDGE}__(?=\\S)${SPAN}__(?![\\p{L}\\p{N}_])`, 'gu'), '$1<strong>$2</strong>'],
  [new RegExp(`\\*(?=\\S)${SPAN}\\*`, 'g'), '<em>$1</em>'],
  [new RegExp(`${EDGE}_(?=\\S)${SPAN}_(?![\\p{L}\\p{N}_])`, 'gu'), '$1<em>$2</em>'],
  [new RegExp(`~~(?=\\S)${SPAN}~~`, 'g'), '<del>$1</del>'],
];
function emphasis(html) {
  return EMPHASIS.reduce((out, [re, to]) => out.replace(re, to), html);
}

// One left-to-right pass turns escapes, code spans, autolinks, images and links
// into finished HTML held in slots; the remaining text is escaped, takes
// emphasis, and gets its slots back. A slot marker uses NUL, which the source
// cannot contain (renderMarkdown replaces it).
function inline(src) {
  const budget = { left: 32 * src.length + 4 * MAX_LINK };
  const slots = [];
  const put = (html) => `\u0000${slots.push(html) - 1}\u0000`;
  let text = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      const next = src[i + 1];
      if (next === '\n') {
        text += put('<br>') + '\n';
        i += 2;
        continue;
      }
      if (next !== undefined && PUNCT.test(next)) {
        text += put(esc(next));
        i += 2;
        continue;
      }
    }
    if (c === '\n') {
      const hard = / {2,}$/.test(text);
      text = text.replace(/ +$/, '') + (hard ? put('<br>') : '') + '\n';
      i++;
      continue;
    }
    if (c === '`') {
      let run = 1;
      while (src[i + run] === '`') run++;
      const fence = '`'.repeat(run);
      let close = -1;
      for (let k = src.indexOf(fence, i + run); k !== -1; k = src.indexOf(fence, k + 1)) {
        if (src[k - 1] !== '`' && src[k + run] !== '`') {
          close = k;
          break;
        }
      }
      if (close === -1) {
        text += fence;
        i += run;
        continue;
      }
      let code = src.slice(i + run, close).replace(/\n/g, ' ');
      if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
      text += put(`<code>${esc(code)}</code>`);
      i = close + run;
      continue;
    }
    if (c === '<') {
      const m = src.slice(i).match(/^<((?:https?|mailto):[^\s<>]*)>/i);
      if (m) {
        text += put(`<a href="${esc(m[1])}">${esc(m[1])}</a>`);
        i += m[0].length;
        continue;
      }
    }
    if (c === '!' && src[i + 1] === '[') {
      const link = parseLink(src, i + 1, budget);
      if (link) {
        const alt = link.text.replace(/\\(.)/g, '$1');
        const href = safeUrl(link.target);
        text += put(href === null
          ? esc(alt)
          : `<img src="${esc(href)}" alt="${esc(alt)}"${link.title === null ? '' : ` title="${esc(link.title)}"`} loading="lazy">`);
        i = link.end;
        continue;
      }
    }
    if (c === '[') {
      const link = parseLink(src, i, budget);
      if (link) {
        const href = safeUrl(link.target);
        const inner = inline(link.text);
        text += put(href === null
          ? inner
          : `<a href="${esc(href)}"${link.title === null ? '' : ` title="${esc(link.title)}"`}>${inner}</a>`);
        i = link.end;
        continue;
      }
    }
    text += c;
    i++;
  }
  return emphasis(esc(text)).replace(/\u0000(\d+)\u0000/g, (m, n) => slots[Number(n)]);
}

// ─── Markdown: blocks ───

const isBlank = (line) => line.trim() === '';
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const MARKER = /^( {0,3})([-*+]|(\d{1,9})([.)]))(?:([ \t]+)(.*)|$)/;

function listMarker(line) {
  const m = line.match(MARKER);
  if (!m) return null;
  const ordered = m[3] !== undefined;
  const gap = m[5] ?? '';
  const spaces = gap.length > 4 || gap.length === 0 ? 1 : gap.length;
  return {
    ordered,
    char: ordered ? m[4] : m[2],
    start: ordered ? Number(m[3]) : null,
    indent: m[1].length,
    content: m[1].length + m[2].length + spaces,
    first: gap.length > 4 ? ' '.repeat(gap.length - 1) + (m[6] ?? '') : (m[6] ?? ''),
  };
}

// Cells split on `|`, except an escaped `\|` and a pipe inside a code span.
function splitRow(line) {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells = [];
  let cell = '';
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (c === '\\' && row[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (c === '`') {
      let run = 1;
      while (row[i + run] === '`') run++;
      const close = row.indexOf('`'.repeat(run), i + run);
      const end = close === -1 ? i + run : close + run;
      cell += row.slice(i, end);
      i = end - 1;
    } else if (c === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += c;
    }
  }
  cells.push(cell.trim());
  return cells;
}
const isDelimiterRow = (line) => line.includes('-') && /^[\s|:-]+$/.test(line) && splitRow(line).every((c) => /^:?-+:?$/.test(c));
const startsTable = (lines, i) => i + 1 < lines.length && lines[i].includes('|') && isDelimiterRow(lines[i + 1])
  && splitRow(lines[i]).length === splitRow(lines[i + 1]).length;

// A line that ends a paragraph: a blank, or the start of another block. An
// ordered list interrupts a paragraph only when it starts at 1.
function interrupts(lines, i) {
  const line = lines[i];
  if (isBlank(line) || FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || startsTable(lines, i)) return true;
  const marker = listMarker(line);
  return Boolean(marker && marker.first.trim() && (!marker.ordered || marker.start === 1));
}

const stripIndent = (line, n) => {
  let k = 0;
  while (k < n && line[k] === ' ') k++;
  return line.slice(k);
};

function renderBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = line.match(FENCE);
    if (fence && !(fence[2][0] === '`' && fence[3].includes('`'))) {
      const [, indent, marks, info] = fence;
      const body = [];
      i++;
      while (i < lines.length) {
        const close = lines[i].match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (close && close[1][0] === marks[0] && close[1].length >= marks.length) {
          i++;
          break;
        }
        body.push(stripIndent(lines[i], indent.length));
        i++;
      }
      const lang = info.trim().split(/\s+/)[0];
      const code = body.length ? `${body.join('\n')}\n` : '';
      out.push(`<pre><code${lang ? ` class="language-${esc(lang)}"` : ''}>${esc(code)}</code></pre>`);
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const level = Math.max(2, heading[1].length);
      const text = (heading[2] ?? '').replace(/(^|[ \t]+)#+$/, '').trim();
      out.push(`<h${level}>${inline(text)}</h${level}>`);
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length) {
        if (QUOTE.test(lines[i])) inner.push(lines[i].replace(QUOTE, ''));
        else if (!isBlank(lines[i]) && inner.length && !isBlank(inner[inner.length - 1]) && !interrupts(lines, i)) inner.push(lines[i]);
        else break;
        i++;
      }
      out.push(`<blockquote>\n${renderBlocks(inner).join('\n')}\n</blockquote>`);
      continue;
    }

    if (startsTable(lines, i)) {
      const head = splitRow(lines[i]);
      const align = splitRow(lines[i + 1]).map((c) => {
        if (c.startsWith(':') && c.endsWith(':')) return 'center';
        if (c.endsWith(':')) return 'right';
        if (c.startsWith(':')) return 'left';
        return null;
      });
      const style = (n) => (align[n] ? ` style="text-align:${align[n]}"` : '');
      const rows = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const cells = (row, tag) => head.map((_, n) => `<${tag}${style(n)}>${inline(row[n] ?? '')}</${tag}>`).join('');
      out.push([
        '<div class="table"><table>', '<thead>', `<tr>${cells(head, 'th')}</tr>`, '</thead>',
        ...(rows.length ? ['<tbody>', ...rows.map((row) => `<tr>${cells(row, 'td')}</tr>`), '</tbody>'] : []),
        '</table></div>',
      ].join('\n'));
      continue;
    }

    const marker = listMarker(line);
    if (marker) {
      const items = [];
      let loose = false;
      let current = null;
      while (i < lines.length) {
        const l = lines[i];
        const m = listMarker(l);
        const sameList = m && m.ordered === marker.ordered && m.char === marker.char;
        if (sameList && (!current || m.indent < current.content)) {
          if (current && current.gapBefore) loose = true;
          current = { content: m.content, lines: [m.first], gapBefore: false };
          items.push(current);
          i++;
          continue;
        }
        if (isBlank(l)) {
          let k = i + 1;
          while (k < lines.length && isBlank(lines[k])) k++;
          if (k >= lines.length) break;
          const nm = listMarker(lines[k]);
          const nested = lines[k].length - lines[k].trimStart().length >= current.content;
          const sibling = nm && nm.ordered === marker.ordered && nm.char === marker.char && nm.indent < current.content;
          if (!nested && !sibling) break;
          if (nested) {
            for (let n = i; n < k; n++) current.lines.push('');
            loose = true;
          } else {
            current.gapBefore = true;
          }
          i = k;
          continue;
        }
        const indent = l.length - l.trimStart().length;
        if (indent >= current.content) {
          current.lines.push(stripIndent(l, current.content));
          i++;
          continue;
        }
        const last = current.lines[current.lines.length - 1];
        if (last !== undefined && !isBlank(last) && !interrupts(lines, i)) {
          current.lines.push(l.trim());
          i++;
          continue;
        }
        break;
      }
      const tag = marker.ordered ? 'ol' : 'ul';
      const start = marker.ordered && marker.start !== 1 ? ` start="${marker.start}"` : '';
      const lis = items.map((item) => {
        const blocks = renderBlocks(item.lines);
        const shown = loose ? blocks : blocks.map((b) => (b.startsWith('<p>') && b.endsWith('</p>') ? b.slice(3, -4) : b));
        return `<li>${shown.join('\n')}</li>`;
      });
      out.push([`<${tag}${start}>`, ...lis, `</${tag}>`].join('\n'));
      continue;
    }

    const para = [line.replace(/^[ \t]+/, '')];
    i++;
    while (i < lines.length && !interrupts(lines, i)) {
      para.push(lines[i].replace(/^[ \t]+/, ''));
      i++;
    }
    out.push(`<p>${inline(para.join('\n').replace(/[ \t]+$/, ''))}</p>`);
  }
  return out;
}

export function renderMarkdown(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').replace(/\u0000/g, '\uFFFD').split('\n');
  return renderBlocks(lines).join('\n');
}

// ─── Config and pages ───

function checkConfig(raw, root) {
  const bad = (what) => blogError('BLOG_BAD_CONFIG', `seo/blog.config.json: ${what}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('is not a JSON object');
  for (const key of CONFIG_KEYS) {
    if (typeof raw[key] !== 'string' || raw[key].trim() === '') throw bad(`${key} must be a non-empty string`);
    if (/__[A-Z_]+__/.test(raw[key])) throw bad(`${key} still holds the placeholder ${raw[key]}; fill it in`);
  }
  let origin;
  try {
    origin = new URL(raw.origin);
  } catch {
    throw bad(`origin ${JSON.stringify(raw.origin)} is not an absolute URL such as https://example.com`);
  }
  if (!['https:', 'http:'].includes(origin.protocol) || origin.pathname !== '/' || origin.search || origin.hash || origin.username) {
    throw bad(`origin ${JSON.stringify(raw.origin)} must be the site's address alone, such as https://example.com`);
  }
  const publicDir = raw.public_dir.trim();
  if (path.isAbsolute(publicDir) || publicDir.includes('\\')) throw bad(`public_dir ${JSON.stringify(publicDir)} must be a folder inside the repo`);
  const publicAbs = path.resolve(root, publicDir);
  const rel = path.relative(root, publicAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw bad(`public_dir ${JSON.stringify(publicDir)} must be a folder inside the repo`);
  if (!LOCALE.test(raw.default_locale)) throw bad(`default_locale ${JSON.stringify(raw.default_locale)} is not a language tag such as en or pt-BR`);
  const fonts = [];
  if (raw.fonts != null) {
    if (!Array.isArray(raw.fonts) || raw.fonts.length > 12) throw bad('fonts must be a list of at most 12 { family, weight, style, src } entries');
    raw.fonts.forEach((font, n) => {
      const at = `fonts[${n}]`;
      if (!font || typeof font !== 'object' || Array.isArray(font)) throw bad(`${at} is not an object with family and src`);
      if (typeof font.family !== 'string' || !FONT_FAMILY.test(font.family)) throw bad(`${at}.family ${JSON.stringify(font.family)} may hold only letters, digits, spaces and . _ ' -`);
      const weight = font.weight == null ? 'normal' : String(font.weight);
      if (!FONT_WEIGHT.test(weight)) throw bad(`${at}.weight ${JSON.stringify(font.weight)} is not normal, bold, 100…900 or a range such as "100 900"`);
      const style = font.style == null ? 'normal' : font.style;
      if (!['normal', 'italic', 'oblique'].includes(style)) throw bad(`${at}.style ${JSON.stringify(font.style)} is not normal, italic or oblique`);
      const src = typeof font.src === 'string' ? font.src : '';
      const m = src.match(FONT_SRC);
      if (!m || src.split('/').some((seg) => seg === '.' || seg === '..')) {
        throw bad(`${at}.src ${JSON.stringify(font.src)} must be a path in the served folder such as /fonts/face.woff2, or an https://fonts.gstatic.com/ URL, ending in .woff2, .woff, .ttf or .otf`);
      }
      fonts.push({ family: font.family, weight, style, src, format: FONT_FORMAT[m[1]] });
    });
  }
  const stack = (key) => {
    if (raw[key] == null) return null;
    const ok = typeof raw[key] === 'string' && raw[key].length <= 300 && raw[key].split(',').every((part) => FONT_STACK_ITEM.test(part.trim()));
    if (!ok) throw bad(`${key} ${JSON.stringify(raw[key])} must be a font list such as "PT Sans", system-ui, sans-serif`);
    return raw[key].split(',').map((part) => part.trim()).join(', ');
  };
  const theme = {};
  if (raw.theme != null) {
    if (typeof raw.theme !== 'object' || Array.isArray(raw.theme)) throw bad('theme must be an object such as { "bg": "#ffffff", "accent": "#0b57d0" }');
    const known = THEME_TOKENS.flatMap((k) => [k, `${k}_dark`]);
    for (const [key, value] of Object.entries(raw.theme)) {
      if (!known.includes(key)) throw bad(`theme.${key} is not one of ${known.join(', ')}`);
      if (typeof value !== 'string' || !HEX_COLOUR.test(value)) throw bad(`theme.${key} ${JSON.stringify(value)} must be a hex colour written #rgb or #rrggbb`);
      theme[key] = value;
    }
  }
  return {
    theme,
    fonts,
    font: stack('font'),
    fontHead: stack('font_head'),
    origin: origin.origin,
    publicDir: rel === '' ? '.' : rel.split(path.sep).join('/'),
    publicAbs,
    siteName: raw.site_name.trim(),
    blogTitle: raw.blog_title.trim(),
    blogDescription: raw.blog_description.trim(),
    defaultLocale: raw.default_locale,
  };
}

const realDate = (value) => {
  const m = typeof value === 'string' ? value.match(DATE) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

function readPage(file, text, config) {
  const rel = `content/${BLOG}/${file}`;
  const bad = (what) => blogError('BLOG_BAD_PAGE', `${rel}: ${what}`);
  let parsed;
  try {
    parsed = parseFrontmatter(text);
  } catch (err) {
    throw bad(err.message);
  }
  const fm = parsed.data;
  const fromFrontmatter = typeof fm.slug === 'string' && fm.slug !== '';
  const slug = fromFrontmatter ? fm.slug : file.replace(/\.md$/, '');
  if (!SLUG.test(slug)) {
    throw bad(fromFrontmatter
      ? `the slug ${JSON.stringify(slug)} in its frontmatter must be lowercase letters, digits and hyphens; fix the slug: line`
      : `the file name ${JSON.stringify(file)} is not a slug (lowercase letters, digits and hyphens); rename the file, or keep the file out of content/blog/ in a page PR`);
  }
  for (const key of ['title', 'description']) {
    if (typeof fm[key] !== 'string' || !fm[key].trim()) throw bad(`${key} is missing`);
  }
  if (!realDate(fm.date)) throw bad(`date must be a real date written YYYY-MM-DD, not ${JSON.stringify(fm.date ?? null)}`);
  if (fm.updated != null && !realDate(fm.updated)) throw bad(`updated must be a real date written YYYY-MM-DD, not ${JSON.stringify(fm.updated)}`);
  const locale = fm.locale == null ? config.defaultLocale : fm.locale;
  if (typeof locale !== 'string' || !LOCALE.test(locale)) throw bad(`locale ${JSON.stringify(locale)} is not a language tag such as en or pt-BR`);
  // One button ({ text, url }) or a list of up to two, side by side.
  const cta = [];
  if (fm.cta != null) {
    const items = Array.isArray(fm.cta) ? fm.cta : [fm.cta];
    if (!items.length) throw bad('cta is an empty list');
    if (items.length > 2) throw bad(`cta takes at most two buttons, not ${items.length}`);
    for (const item of items) {
      const ok = item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()
        && typeof item.url === 'string' && ctaUrl(item.url) !== null;
      if (!ok) throw bad('cta needs text and a url that starts with https://, http:// or / for each button');
      cta.push({ text: item.text.trim(), url: item.url.trim() });
    }
  }
  return {
    slug,
    title: fm.title.trim(),
    description: fm.description.trim(),
    date: fm.date,
    modified: fm.updated != null && fm.updated > fm.date ? fm.updated : fm.date,
    locale,
    cta,
    noindex: fm.noindex === true,
    draft: fm.draft === true,
    body: parsed.body,
  };
}

// ─── HTML ───

const STYLE = `
:root{--bg:#ffffff;--fg:#1d1d1f;--muted:#6e6e73;--accent:#0b57d0;--font:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--font-head:var(--font)}
@media (prefers-color-scheme: dark){:root{--bg:#141416;--fg:#ececf0;--muted:#a1a1aa;--accent:#8ab4f8}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:400 1.0625rem/1.65 var(--font)}
.wrap{max-width:42rem;margin:0 auto;padding:1.5rem 1rem 4rem}
header.site{display:flex;gap:.75rem;flex-wrap:wrap;font-size:.9375rem;margin-bottom:2.5rem}
header.site a{color:var(--muted);text-decoration:none}
header.site a:hover{color:var(--fg)}
a{color:var(--accent);text-underline-offset:.15em}
h1,h2,h3,h4,h5,h6{line-height:1.25;margin:2em 0 .6em;font-weight:650;letter-spacing:-.01em}
h1,h2,h3{font-family:var(--font-head)}
h1{font-size:2.125rem;margin-top:0}
h2{font-size:1.5rem}
h3{font-size:1.25rem}
h4,h5,h6{font-size:1.0625rem}
p,ul,ol,blockquote,pre,.table{margin:0 0 1.15em}
ul,ol{padding-left:1.4em}
li+li{margin-top:.3em}
blockquote{margin-left:0;padding-left:1em;border-left:3px solid color-mix(in srgb,var(--fg) 18%,transparent);color:var(--muted)}
code{font:400 .9em/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:color-mix(in srgb,var(--fg) 7%,transparent);padding:.1em .3em;border-radius:4px}
pre{overflow-x:auto;padding:1em;border-radius:8px;background:color-mix(in srgb,var(--fg) 7%,transparent)}
pre code{background:none;padding:0}
img{max-width:100%;height:auto}
hr{border:0;border-top:1px solid color-mix(in srgb,var(--fg) 15%,transparent);margin:2.5em 0}
.table{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:.9375rem}
th,td{padding:.5em .75em;border-bottom:1px solid color-mix(in srgb,var(--fg) 12%,transparent);text-align:left;vertical-align:top}
.meta{color:var(--muted);font-size:.9375rem;margin:-.25em 0 2em}
.cta{display:flex;flex-wrap:wrap;gap:.75em;margin:2.5em 0 0;padding:1.25em;border-radius:10px;background:color-mix(in srgb,var(--accent) 10%,var(--bg))}
.cta a{display:inline-block;padding:.6em 1.1em;border-radius:8px;background:var(--accent);color:var(--bg);font-weight:600;text-decoration:none}
@media (max-width:30rem){.cta{flex-direction:column}.cta a{text-align:center}}
.posts{list-style:none;padding:0}
.posts li{margin:0 0 1.75em}
.posts a{font-size:1.25rem;font-weight:600;text-decoration:none}
.posts p{margin:.25em 0 0;color:var(--muted)}
footer.site{margin-top:3rem;font-size:.9375rem}
footer.site a{color:var(--muted)}
`.trim();

// The site's look from blog.config.json: @font-face rules, the colour tokens and
// the font stacks. Every value was checked in checkConfig, so none can leave its
// string, url() or declaration. No theme and no fonts: nothing is added.
function themeCss(config) {
  const rules = config.fonts.map((f) =>
    `@font-face{font-family:"${f.family}";src:url("${f.src}") format("${f.format}");font-weight:${f.weight};font-style:${f.style};font-display:swap}`);
  const light = THEME_TOKENS.filter((k) => config.theme[k]);
  const vars = [
    ...light.map((k) => `--${k}:${config.theme[k]}`),
    config.font && `--font:${config.font}`,
    config.fontHead && `--font-head:${config.fontHead}`,
  ].filter(Boolean);
  if (vars.length) rules.push(`:root{${vars.join(';')}}`);
  // The light override comes after the stylesheet's dark block, so every token it
  // sets is set again for dark: the dark key when given, else the default dark value.
  const dark = THEME_TOKENS.filter((k) => config.theme[k] || config.theme[`${k}_dark`]);
  if (dark.length) {
    rules.push(`@media (prefers-color-scheme: dark){:root{${dark.map((k) => `--${k}:${config.theme[`${k}_dark`] ?? THEME_DARK_DEFAULTS[k]}`).join(';')}}}`);
  }
  return rules.join('\n');
}

const jsonLd = (data) => JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
const ogLocale = (locale) => locale.replace('-', '_');

// `copy`: the page has a Markdown copy beside it, and the head names it.
function shell({ lang, title, description, canonical, copy = true, head = [], body, css = '' }) {
  return [
    '<!doctype html>',
    `<html lang="${esc(lang)}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}">`,
    `<link rel="canonical" href="${esc(canonical)}">`,
    ...(copy ? [`<link rel="alternate" type="text/markdown" href="${esc(canonical)}index.md">`] : []),
    HTML_MARK,
    ...head,
    `<style>\n${STYLE}${css ? `\n${css}` : ''}\n</style>`,
    '</head>',
    '<body>',
    '<div class="wrap">',
    ...body,
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function siteHeader(config) {
  return `<header class="site"><a href="/">${esc(config.siteName)}</a><a href="/${BLOG}/">${esc(config.blogTitle)}</a></header>`;
}

function pageHtml(page, config) {
  const canonical = `${config.origin}/${BLOG}/${page.slug}/`;
  const org = { '@type': 'Organization', name: config.siteName, url: `${config.origin}/` };
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: page.title,
    description: page.description,
    datePublished: page.date,
    dateModified: page.modified,
    inLanguage: page.locale,
    mainEntityOfPage: canonical,
    author: org,
    publisher: org,
  };
  return shell({
    lang: page.locale,
    title: `${page.title} · ${config.siteName}`,
    description: page.description,
    canonical,
    copy: !page.noindex,
    css: themeCss(config),
    head: [
      ...(page.noindex ? ['<meta name="robots" content="noindex">'] : []),
      '<meta property="og:type" content="article">',
      `<meta property="og:title" content="${esc(page.title)}">`,
      `<meta property="og:description" content="${esc(page.description)}">`,
      `<meta property="og:url" content="${esc(canonical)}">`,
      `<meta property="og:site_name" content="${esc(config.siteName)}">`,
      `<meta property="og:locale" content="${esc(ogLocale(page.locale))}">`,
      `<script type="application/ld+json">${jsonLd(ld)}</script>`,
    ],
    body: [
      siteHeader(config),
      '<main>',
      '<article>',
      `<h1>${esc(page.title)}</h1>`,
      `<p class="meta"><time datetime="${page.modified}">${page.modified}</time></p>`,
      renderMarkdown(page.body),
      ...(page.cta.length ? [`<aside class="cta">${page.cta.map((c) => `<a href="${esc(c.url)}">${esc(c.text)}</a>`).join('')}</aside>`] : []),
      '</article>',
      '</main>',
      `<footer class="site"><a href="/${BLOG}/">← ${esc(config.blogTitle)}</a></footer>`,
    ],
  });
}

function indexHtml(listed, config) {
  const canonical = `${config.origin}/${BLOG}/`;
  return shell({
    lang: config.defaultLocale,
    title: `${config.blogTitle} · ${config.siteName}`,
    description: config.blogDescription,
    canonical,
    css: themeCss(config),
    head: [
      '<meta property="og:type" content="website">',
      `<meta property="og:title" content="${esc(config.blogTitle)}">`,
      `<meta property="og:description" content="${esc(config.blogDescription)}">`,
      `<meta property="og:url" content="${esc(canonical)}">`,
      `<meta property="og:site_name" content="${esc(config.siteName)}">`,
    ],
    body: [
      siteHeader(config),
      '<main>',
      `<h1>${esc(config.blogTitle)}</h1>`,
      `<p class="meta">${esc(config.blogDescription)}</p>`,
      '<ul class="posts">',
      ...listed.map((p) => `<li><a href="/${BLOG}/${p.slug}/">${esc(p.title)}</a><p>${esc(p.description)}</p>` +
        `<p><time datetime="${p.modified}">${p.modified}</time></p></li>`),
      '</ul>',
      '</main>',
      `<footer class="site"><a href="/">← ${esc(config.siteName)}</a></footer>`,
    ],
  });
}

// The Markdown copies: the page's own source under its title, description, date and address.
// No frontmatter: tools that look for content would take a copy for a second source. The
// address is the page's, so a reader of the copy quotes the page.
const plain = (text) => text.replace(/[\\`*_[\]<]/g, '\\$&');
const markdown = (blocks) => `${[...blocks.filter(Boolean), COPY_MARK].join('\n\n')}\n`;

const pageMarkdown = (page, config) => markdown([
  `# ${plain(page.title)}`,
  plain(page.description),
  `${page.modified} · ${config.origin}/${BLOG}/${page.slug}/`,
  page.body.trim(),
  ...page.cta.map((c) => `[${plain(c.text)}](${c.url})`),
]);

const indexMarkdown = (listed, config) => markdown([
  `# ${plain(config.blogTitle)}`,
  plain(config.blogDescription),
  listed.map((p) => `- [${plain(p.title)}](${config.origin}/${BLOG}/${p.slug}/) (${p.modified}): ${plain(p.description)}`).join('\n'),
]);

function sitemapXml(listed, config) {
  const lastmod = listed.reduce((max, p) => (p.modified > max ? p.modified : max), '');
  const url = (loc, mod) => `  <url><loc>${esc(loc)}</loc>${mod ? `<lastmod>${mod}</lastmod>` : ''}</url>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    url(`${config.origin}/${BLOG}/`, lastmod),
    ...listed.map((p) => url(`${config.origin}/${BLOG}/${p.slug}/`, p.modified)),
    '</urlset>',
    '',
  ].join('\n');
}

// ─── The build ───

async function readIfFile(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

// Not a page source: README.md, and names starting with _ or . (notes, drafts kept aside).
const skipped = (file) => /^[_.]/.test(file) || file.toLowerCase() === 'readme.md';

// blog/, each folder under it and each file the build writes must be real, never a
// symlink: writeFile follows one out of the served folder.
async function assertNoSymlinks(root, rels) {
  const seen = new Set();
  for (const rel of rels) {
    const parts = rel.split('/');
    const start = parts.indexOf(BLOG);
    for (let n = start + 1; n <= parts.length; n++) {
      const sub = parts.slice(0, n).join('/');
      if (seen.has(sub)) continue;
      seen.add(sub);
      let info;
      try {
        info = await lstat(path.join(root, sub));
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
      if (info.isSymbolicLink()) throw blogError('BLOG_SYMLINK', `${sub} is a symlink; the build writes only into real folders. Replace it with a folder or remove it.`);
    }
  }
}

// The served folder must resolve inside the repo, symlinks followed.
async function assertInside(root, dir) {
  const realRoot = await realpath(root);
  let probe = dir;
  while (true) {
    try {
      const real = await realpath(probe);
      const rel = path.relative(realRoot, path.join(real, path.relative(probe, dir)));
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw blogError('BLOG_BAD_CONFIG', 'seo/blog.config.json: public_dir leads outside the repo through a symlink');
      }
      return;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      probe = path.dirname(probe);
    }
  }
}

export async function buildBlog({ root, check = false }) {
  const configText = await readIfFile(path.join(root, 'seo', 'blog.config.json'));
  if (configText === null) throw blogError('BLOG_NO_CONFIG', 'seo/blog.config.json is missing');
  let rawConfig;
  try {
    rawConfig = JSON.parse(configText);
  } catch (err) {
    throw blogError('BLOG_BAD_CONFIG', `seo/blog.config.json is not valid JSON: ${err.message}`);
  }
  const config = checkConfig(rawConfig, root);
  await assertInside(root, config.publicAbs);

  const contentDir = path.join(root, 'content', BLOG);
  // Only a missing folder means "no pages"; any other failure stops the build.
  const listing = await readdir(contentDir).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw blogError('BLOG_NO_CONTENT', `content/${BLOG} cannot be read (${err.code ?? err.message}); nothing was changed`);
  });
  const files = listing.filter((f) => f.endsWith('.md') && !skipped(f)).sort();
  const pages = [];
  for (const file of files) {
    if ((await stat(path.join(contentDir, file))).size > MAX_PAGE) {
      throw blogError('BLOG_BAD_PAGE', `content/${BLOG}/${file}: larger than 256 KB; split it into several pages`);
    }
    const page = readPage(file, await readFile(path.join(contentDir, file), 'utf8'), config);
    if (pages.some((p) => p.slug === page.slug)) throw blogError('BLOG_BAD_PAGE', `content/${BLOG}/${file}: the slug ${page.slug} is taken by another file`);
    if (!page.draft) pages.push(page);
  }
  const listed = pages.filter((p) => !p.noindex)
    .sort((a, b) => (a.date === b.date ? (a.slug < b.slug ? -1 : 1) : a.date < b.date ? 1 : -1));

  const prefix = config.publicDir === '.' ? '' : `${config.publicDir}/`;
  const outputs = new Map();
  for (const page of pages) {
    outputs.set(`${prefix}${BLOG}/${page.slug}/index.html`, pageHtml(page, config));
    // A page kept out of search gets no second address that search could find.
    if (!page.noindex) outputs.set(`${prefix}${BLOG}/${page.slug}/index.md`, pageMarkdown(page, config));
  }
  outputs.set(`${prefix}${BLOG}/index.html`, indexHtml(listed, config));
  outputs.set(`${prefix}${BLOG}/index.md`, indexMarkdown(listed, config));
  outputs.set(`${prefix}${BLOG}/sitemap.xml`, sitemapXml(listed, config));

  // Files written by this builder that it would not write now: the source is gone or hidden.
  const blogDir = path.join(config.publicAbs, BLOG);
  const stale = [];
  for (const entry of await readdir(blogDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    for (const [name, ours] of Object.entries(OURS)) {
      const rel = `${prefix}${BLOG}/${entry.name}/${name}`;
      if (outputs.has(rel)) continue;
      const text = await readIfFile(path.join(root, rel));
      if (text !== null && ours(text)) stale.push(rel);
    }
  }
  // No source at all while built pages exist: a moved or emptied content folder,
  // never a reason to delete the blog.
  if (!files.length && stale.length) {
    const count = new Set(stale.map((rel) => path.posix.dirname(rel))).size;
    throw blogError('BLOG_NO_CONTENT', `content/${BLOG} has no page source, but ${prefix}${BLOG}/ holds ${count} built page(s); nothing was deleted. Restore the Markdown, or delete the pages by hand if the blog is meant to go.`);
  }

  await assertNoSymlinks(root, [...outputs.keys(), ...stale]);

  const changed = [];
  for (const [rel, text] of [...outputs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const old = await readIfFile(path.join(root, rel));
    if (old === text) continue;
    // An owner may have written Markdown for agents by hand before the blog came.
    if (old !== null && rel.endsWith('.md') && !OURS['index.md'](old)) {
      throw blogError('BLOG_NOT_OURS', `${rel} is there already and this build did not write it; nothing was changed. Move or delete that file, or ask its owner.`);
    }
    changed.push(rel);
  }

  const notes = [];
  const robots = await readIfFile(path.join(config.publicAbs, 'robots.txt'));
  const sitemapUrl = `${config.origin}/${BLOG}/sitemap.xml`;
  const named = robots !== null && robots.split(/\r?\n/).some((l) => l.replace(/^\s*sitemap\s*:\s*/i, '').trim() === sitemapUrl && /^\s*sitemap\s*:/i.test(l));
  if (robots !== null && !named) notes.push(`${prefix}robots.txt does not name the blog sitemap: add the line "Sitemap: ${sitemapUrl}"`);

  const built = pages.map((p) => p.slug).sort();
  if (check) return { pages: built, stale: [...changed, ...stale].sort(), notes };

  for (const rel of changed) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, outputs.get(rel));
  }
  for (const rel of stale) {
    const file = path.join(root, rel);
    if ((await lstat(file)).isFile()) await rm(file);
    await rmdir(path.dirname(file)).catch(() => {});
  }
  return { pages: built, written: changed, removed: stale.sort(), notes };
}

async function main() {
  const args = process.argv.slice(2);
  let check = false;
  let rootArg = null;
  let bad = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') check = true;
    else if (args[i] === '--root' && i + 1 < args.length && rootArg === null) rootArg = args[++i];
    else bad = true;
  }
  if (bad) {
    process.stderr.write('usage: node seo/build-blog.mjs [--check] [--root <repo>]\n');
    process.exit(2);
  }
  const root = rootArg === null ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') : path.resolve(rootArg);
  try {
    const result = await buildBlog({ root, check });
    if (check) {
      for (const rel of result.stale) process.stderr.write(`out of date: ${rel}\n`);
      for (const note of result.notes) process.stdout.write(`note: ${note}\n`);
      if (result.stale.length) {
        process.stderr.write('run node seo/build-blog.mjs and commit the result\n');
        process.exit(1);
      }
      process.stdout.write(`blog up to date: ${result.pages.length} pages\n`);
      return;
    }
    for (const rel of result.written) process.stdout.write(`wrote ${rel}\n`);
    for (const rel of result.removed) process.stdout.write(`removed ${rel}\n`);
    for (const note of result.notes) process.stdout.write(`note: ${note}\n`);
    process.stdout.write(`blog built: ${result.pages.length} pages, ${result.written.length} files changed\n`);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
