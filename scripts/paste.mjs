// Paste: the end of the write stage on a site with no repo (detect --no-repo, a hosted
// platform). From a validated, reviewed draft in the workspace (drafts/<page-id>.md) it
// writes the paste pack reports/<date>-page-<page-id>.md from templates/paste-pack.<locale>.md:
// the address, the title and description with their counts, the body as HTML and as plain
// text, where each piece goes on the hosted platforms, the artefact block
// (drafts/<page-id>.artefact.html) and the images with their alt texts. The pages.json row
// becomes `pack`, and one write line names the pack, which ends the write stage for the page
// and counts toward the weekly cap. The owner's «ок» (pr.mjs approve) then makes it
// `ready_to_paste`, and publish.mjs --hosted checks the page once it is on the site.
// Nothing is sent to any platform.

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveWorkspace, readJson, writeJson, writeText, appendLog } from './lib/workspace.mjs';
import { parseFrontmatter } from './lib/inventory.mjs';
import { parseFlags } from './lib/args.mjs';
import { formatDate } from './lib/dates.mjs';
import { ruPlural, enPlural } from './lib/plural.mjs';
import { titleCount } from './lib/title.mjs';
import { briefFormat, formatsOf, resolveFormat } from './lib/strategy.mjs';
import { externalUrls, packHash, pastePath, PACK_STATES, VERSION } from './lib/paste.mjs';
import { renderMarkdown } from '../templates/scaffolds/static-html/seo/build-blog.mjs';

const USAGE = 'usage: node scripts/paste.mjs --site <host> --file drafts/<page-id>.md';
const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;

const STRINGS = {
  ru: {
    count: (n) => `${n} ${ruPlural(n, 'знак', 'знака', 'знаков')}`,
    withSuffix: (suffix) => ` вместе с «${suffix}»`,
    noImages: 'В тексте картинок нет.',
    artefact: (html) => [
      '', '## Интерактивный блок', '',
      'Вставь его отдельным блоком HTML, если платформа разрешает свой код: на Tilda это блок T123, на Shopify HTML записи или страницы, на Webflow блок Embed. Скрипт и стили лежат внутри блока, внешних запросов нет. Если свой код платформа не разрешает, на странице остаётся статичная версия из текста.',
      '', '```html', html, '```', '',
    ].join('\n'),
    logLine: (page, pack) => `${page} · пакет для вставки ${pack} · ждёт «ок» владельца`,
  },
  en: {
    count: (n) => `${n} ${enPlural(n, 'character', 'characters')}`,
    withSuffix: (suffix) => ` with «${suffix}»`,
    noImages: 'The text has no images.',
    artefact: (html) => [
      '', '## The interactive block', '',
      'Paste it as its own HTML block when the platform allows custom code: an HTML block (T123) on Tilda, the post or page HTML on Shopify, an Embed on Webflow. Its script and styles are inside the block, and it makes no outside requests. When the platform allows no custom code, the page keeps the static version in the text.',
      '', '```html', html, '```', '',
    ].join('\n'),
    logLine: (page, pack) => `${page} · paste pack ${pack} · waits for the owner's ok`,
  },
};

function pasteError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const readMissing = (file) => readFile(file, 'utf8').catch((err) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

// The body after the frontmatter, and its first `# ` heading outside a fenced code block taken
// out of it as the H1 (a `# comment` in a shell example is code); null when there is none.
function splitBody(text) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '').split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && /^ {0,3}[`~]+\s*$/.test(lines[i])) fence = null;
      continue;
    }
    if (open) {
      fence = open[1];
      continue;
    }
    const heading = /^# (.+)$/.exec(lines[i]);
    if (heading) return { h1: heading[1].trim(), rest: [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n').trim() };
  }
  return { h1: null, rest: lines.join('\n').trim() };
}

const IMAGE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

export async function runPaste({ site, home, env = {}, now, file }) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw pasteError('PASTE_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  if (config.repo) throw pasteError('PASTE_HAS_REPO', `seo-machine: config.json names the repo ${config.repo}, so the page ships as a PR (pr.mjs), not as a paste pack.`);
  const t = STRINGS[config.ui_locale] ?? STRINGS.en;
  const locale = STRINGS[config.ui_locale] ? config.ui_locale : 'en';

  const rel = String(file ?? '').replace(/^\.\//, '');
  const abs = path.resolve(ws, rel);
  const inside = path.relative(ws, abs);
  const text = inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? await readMissing(abs) : null;
  if (text === null) throw pasteError('PASTE_NO_FILE', `seo-machine: ${rel} not found in the workspace ${ws}; the draft lives in drafts/<page-id>.md`);
  const fm = parseFrontmatter(text) ?? {};
  const page = typeof fm.slug === 'string' && fm.slug ? fm.slug : path.basename(rel).replace(/\.mdx?$/i, '');
  if (!PAGE_ID.test(page)) throw pasteError('PASTE_BAD_PAGE_ID', `seo-machine: page id ${JSON.stringify(page)} is not a lowercase slug (a-z, 0-9, -)`);
  const title = typeof fm.title === 'string' ? fm.title.trim() : '';
  const description = typeof fm.description === 'string' ? fm.description.trim() : '';
  if (!title || !description) throw pasteError('PASTE_NO_TITLE', `seo-machine: ${rel} needs a title and a description in its frontmatter`);

  const pages = (await readJson(ws, 'pages.json', { pages: [] })).pages ?? [];
  const prev = pages.find((p) => p.page_id === page);
  if (prev && !PACK_STATES.has(prev.state)) {
    throw pasteError('PASTE_LIVE', `seo-machine: ${page} is already ${prev.state} in pages.json; a paste pack is for a new page.`);
  }

  const origin = (config.origin ?? `https://${site}`).replace(/\/+$/, '');
  const url = `${origin}${pastePath(config)}${page}`;
  const { h1: heading, rest } = splitBody(text);
  const h1 = heading ?? title;
  const suffix = parseFrontmatter(await readMissing(path.join(ws, 'surface.md')) ?? '')?.title_suffix || null;
  const artefact = await readMissing(path.join(ws, 'drafts', `${page}.artefact.html`));
  // The owner pastes the block as it is, so the check validate-page runs holds here too.
  const outside = artefact === null ? [] : externalUrls(artefact);
  if (outside.length) {
    throw pasteError('PASTE_ARTEFACT_EXTERNAL', `seo-machine: drafts/${page}.artefact.html loads ${outside.join(', ')} from outside; the block must be self-contained: inline its script and style, or make the artefact static. No pack was written.`);
  }
  const images = [...rest.matchAll(IMAGE)].map((m) => `- \`${m[2]}\`, alt: «${m[1].trim()}»`);
  const date = now.toISOString().slice(0, 10);
  const values = {
    site: new URL(origin).host,
    date: formatDate(date, locale),
    title,
    h1,
    title_count: `${t.count(titleCount(title, suffix))}${suffix ? t.withSuffix(suffix) : ''}`,
    description,
    description_count: t.count([...description].length),
    slug: page,
    url,
    html: renderMarkdown(rest),
    text: rest,
    artefact: artefact === null ? '' : t.artefact(artefact.trim()),
    images: images.length ? images.join('\n') : t.noImages,
  };
  const template = await readFile(path.join(TEMPLATES, `paste-pack.${locale}.md`), 'utf8');
  // The version is the hash of the pack with its own version left out: what the owner reads.
  const fill = (head) => template.replace(/\{\{(\w+)\}\}/g, (whole, key) => (key === 'head' ? head : values[key] ?? whole));
  const hash = packHash(fill(''));
  const head = hash.slice(0, VERSION);
  const name = `reports/${date}-page-${page}.md`;
  await writeText(path.join(ws, 'reports'), path.basename(name), fill(head));

  const formats = formatsOf(await readMissing(path.join(ws, 'STRATEGY.md')));
  const brief = await readMissing(path.join(ws, 'briefs', `${page}.md`));
  const named = brief === null ? null : briefFormat(brief);
  const format = formats ? resolveFormat(formats, named) : named;
  const { approved: _a, pasted: _p, paste_check: _c, ...kept } = prev ?? {};
  const row = {
    ...kept,
    url, page_id: page, file: rel, title, h1, source: 'machine', surface: false, state: 'pack',
    pack: name, pack_hash: hash, packed_at: now.toISOString(), created_at: prev?.created_at ?? now.toISOString(),
    ...(format ? { format } : {}),
  };
  await writeJson(ws, 'pages.json', { pages: prev ? pages.map((p) => (p === prev ? row : p)) : [...pages, row] });
  await appendLog(ws, { stage: 'write', message: t.logLine(page, name), now });
  return { pack: name, head, url, packPath: path.join(ws, name) };
}

async function main() {
  const { args: { site, file }, unknown } = parseFlags(process.argv.slice(2), { values: { '--site': 'site', '--file': 'file' } });
  if (unknown !== undefined || !site || !file) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const out = await runPaste({ site, file, home: os.homedir(), env: process.env, now: new Date() });
    process.stdout.write(`${out.packPath}\nversion ${out.head}\n${out.url}\n`);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
