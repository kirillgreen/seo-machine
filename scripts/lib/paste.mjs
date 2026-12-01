// The content system on a hosted platform (references/write.md, «A site with no repo»):
// the paste pack's log line as run.mjs reads it, the pack's version, the external-code
// check for an artefact block, and the owner's OK on a pack.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// The pack a write line names: `<page-id> · пакет для вставки reports/<date>-page-<page-id>.md`
// (`paste pack …` in English). Its key is the page, so a revised pack counts no second page.
const PACK_IN_LINE = /\breports\/\d{4}-\d{2}-\d{2}-page-([a-z0-9][a-z0-9-]*)\.md\b/;
export function packOfLine(message) {
  const m = PACK_IN_LINE.exec(message ?? '');
  return m ? `pack:${m[1]}` : null;
}

export const packHash = (text) => createHash('sha256').update(text).digest('hex');
// The hex digits of the pack's hash shown to the owner as its version.
export const VERSION = 12;

// Where the platform puts a new page: config.json `paste_path` (`/blogs/news/` on a Shopify
// blog), else the site root. Always with a slash at both ends.
export function pastePath(config) {
  const raw = typeof config?.paste_path === 'string' ? config.paste_path.trim() : '';
  const inner = raw.replace(/^\/+|\/+$/g, '');
  return inner ? `/${inner}/` : '/';
}

// States of a hosted page before it is live: `pack` waits for the owner's OK, `ready_to_paste`
// waits for the owner to paste it and name its address.
export const PACK_STATES = new Set(['pack', 'ready_to_paste']);

// What an artefact block would load or send from outside the page, as `<tag> <what>`; an
// empty list means the block is self-contained. The block is parsed as HTML: entities are
// decoded, quoted values may hold `>`, unquoted and backslash-escaped values are read too.
// It finds an absolute or protocol-relative URL in a URL attribute of script, link, iframe,
// frame, img, object, embed, form, base, source, video, audio, track or input, any `srcdoc`,
// a `data:` or `javascript:` URL in script, iframe, frame, object or embed, a meta refresh to
// an absolute URL, an outside `url(` or `@import` in a style element or attribute, and a
// script that fetches (`fetch(`, XMLHttpRequest, `import(`, WebSocket, EventSource,
// sendBeacon, importScripts). A relative URL, an anchor and a plain link (`<a href>`) stay.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', sol: '/', bsol: '\\', period: '.', lpar: '(', rpar: ')', tab: '\t', newline: '\n', nbsp: ' ' };
export const decode = (text) => String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (whole, name) => {
  if (name[0] === '#') {
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  }
  return NAMED[name.toLowerCase()] ?? whole;
});
// A URL as a browser reads it: entities decoded, `\/` as `/`, tabs and newlines dropped,
// outer spaces, quotes and backslashes trimmed.
const urlOf = (raw) => decode(raw).replace(/\\\//g, '/').replace(/[\t\n\r]/g, '').replace(/^[\s\\"']+|[\s\\"']+$/g, '');
const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const RUNS_CODE = /^(?:data|javascript|vbscript):/i;
const LOADING_TAGS = new Set(['script', 'link', 'iframe', 'frame', 'img', 'object', 'embed', 'form', 'base', 'source', 'video', 'audio', 'track', 'input']);
const CODE_TAGS = new Set(['script', 'iframe', 'frame', 'object', 'embed']);
const URL_ATTRS = new Set(['src', 'href', 'data', 'action', 'formaction', 'poster', 'background', 'codebase', 'xlink:href', 'manifest']);
const STYLE_OUT = /@import|url\(\s*\\?["']?\s*(?:[a-z][a-z0-9+.-]*:)?(?:\/\/|\\\/\\\/)/i;
const SCRIPT_OUT = [/\bfetch\s*\(/, /\bXMLHttpRequest\b/, /\bimport\s*\(/, /\bWebSocket\b/, /\bEventSource\b/, /\bsendBeacon\b/, /\bimportScripts\b/];

// The tags of `html` with their attributes, comments skipped; for script and style also the
// raw text up to the closing tag.
export function tagsOf(html) {
  const out = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      i = close === -1 ? html.length : close + 3;
      continue;
    }
    const name = /^<([a-z][a-z0-9:-]*)/i.exec(html.slice(lt, lt + 64))?.[1];
    if (!name) {
      i = lt + 1;
      continue;
    }
    let j = lt + 1 + name.length;
    const attrs = [];
    while (j < html.length && html[j] !== '>') {
      if (/[\s/]/.test(html[j])) {
        j++;
        continue;
      }
      const attr = /^[^\s/>=]+/.exec(html.slice(j))?.[0] ?? html[j];
      j += attr.length;
      while (/\s/.test(html[j] ?? '')) j++;
      let value = '';
      if (html[j] === '=') {
        j++;
        while (/\s/.test(html[j] ?? '')) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const close = html.indexOf(q, j + 1);
          value = html.slice(j + 1, close === -1 ? html.length : close);
          j = close === -1 ? html.length : close + 1;
        } else {
          value = /^[^\s>]*/.exec(html.slice(j))[0];
          j += value.length;
        }
      }
      attrs.push([attr.toLowerCase(), value]);
    }
    const tag = { name: name.toLowerCase(), attrs, text: '' };
    i = j + 1;
    if (tag.name === 'script' || tag.name === 'style') {
      const close = html.toLowerCase().indexOf(`</${tag.name}`, i);
      tag.text = html.slice(i, close === -1 ? html.length : close);
      i = close === -1 ? html.length : close;
    }
    out.push(tag);
  }
  return out;
}

export function externalUrls(html) {
  const out = [];
  for (const { name, attrs, text } of tagsOf(String(html ?? ''))) {
    const get = (key) => attrs.find(([k]) => k === key)?.[1];
    for (const [key, raw] of attrs) {
      if (key === 'srcdoc') out.push(`${name} srcdoc`);
      else if (key === 'style' && STYLE_OUT.test(decode(raw))) out.push(`${name} style ${decode(raw).trim()}`);
      else if (LOADING_TAGS.has(name) && (URL_ATTRS.has(key) || key === 'srcset')) {
        const urls = key === 'srcset' ? decode(raw).split(',').map((part) => part.trim().split(/\s+/)[0]) : [raw];
        for (const u of urls.map(urlOf)) {
          if (ABSOLUTE.test(u) || (CODE_TAGS.has(name) && RUNS_CODE.test(u))) out.push(`${name} ${u}`);
        }
      }
    }
    if (name === 'meta' && /^refresh$/i.test(urlOf(get('http-equiv') ?? ''))) {
      const target = /url\s*=\s*(.+)$/i.exec(decode(get('content') ?? ''))?.[1];
      if (target && (ABSOLUTE.test(urlOf(target)) || RUNS_CODE.test(urlOf(target)))) out.push(`meta refresh ${urlOf(target)}`);
    }
    if (name === 'style' && STYLE_OUT.test(text)) out.push(`style ${STYLE_OUT.exec(text)[0]}`);
    if (name === 'script') {
      for (const re of SCRIPT_OUT) {
        const m = re.exec(text);
        if (m) out.push(`script ${m[0].replace(/\s+/g, '')}`);
      }
    }
  }
  return out;
}

// The owner's «ок» on a pack, said in a session about the version shown (`head`, a prefix of
// the pack's sha256): the row goes to ready_to_paste. The pack file is read again, so a pack
// rewritten after the owner read it is refused. Returns the updated row and the full hash.
export async function approvePack({ ws, row, head, words, now, error }) {
  if (row?.state !== 'pack' || typeof row.pack !== 'string') {
    throw error('PR_NO_PR', `seo-machine: ${row?.page_id ?? 'the page'} has no paste pack waiting for an OK in pages.json, so there is nothing to approve.`);
  }
  const text = await readFile(path.join(ws, row.pack), 'utf8').catch(() => null);
  if (text === null) throw error('PR_APPROVE_REFUSED', `seo-machine: the pack ${row.pack} is missing; write it again with paste.mjs and show it to the owner.`);
  // The pack's version line is left out of its hash (paste.mjs), so take it out the same way.
  const hash = typeof row.pack_hash === 'string' ? packHash(text.replace(row.pack_hash.slice(0, VERSION), '')) : '';
  if (hash !== row.pack_hash || !hash.startsWith(head)) {
    throw error('PR_APPROVE_REFUSED', `seo-machine: ${row.pack} is at version ${hash.slice(0, 12)}, not at ${head.slice(0, 12)}, the version the owner was shown; nothing was recorded. Show the owner the pack as it is now and ask again.`);
  }
  const { paste_check: _, ...rest } = row;
  return { hash, row: { ...rest, state: 'ready_to_paste', approved: { by: 'session', at: now.toISOString(), url: row.pack, head: hash, ...(words ? { said: words } : {}) } } };
}
