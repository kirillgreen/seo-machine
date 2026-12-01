// The page research a brief carries (references/write.md §2, «Research the page»):
// the sources opened for this page, a level on every claim in the ledger, the artefact
// designed in full when the format has one, and the numbers the page must not cite.
// `checkBriefResearch` is validate-page's `brief_research` check. The workspace decides
// where it applies: when STRATEGY.md has a formats table, every new page needs a brief
// that names one of its formats (`required`); in a workspace without one, only a brief
// written from the research template (its header names the format) is checked, and older
// briefs keep passing.
// Pure functions over text; read-only.

import { sectionOf, numberList, citedUnreliable } from './pain-map.mjs';
import { briefFormat, briefFormatField, cleanFormat, resolveFormat } from './strategy.mjs';

export const MIN_PAGE_SOURCES = 3;
export const MIN_ARTEFACT_LINES = 3;

const ARTEFACT_FIELD = /\*\*(?:Артефакт|Artefact|Artifact)(?::\*\*|\*\*\s*:)\s*([^\n]*)/iu;
const NONE = /^(нет|без артефакта|none|no artefact|no artifact|—|-)$/i;
const URL_RE = /https?:\/\/[^\s)\]>"'«»“”|]+/g;
// The ledger's levels: what was measured, what a platform reports, what people say about
// themselves, what a seller claims, what the product's own source shows, what we infer.
// A cell starts with its level; a note may follow («замерено, n = 48»).
const LEVEL = /^(замерено|платформа|самоотч[её]т|вендор|продукт|наш вывод|measured|platform|self[- ]report(?:ed)?|vendor|product|our inference)(?![\p{L}])/iu;
const PRODUCT = /^(продукт|product)(?![\p{L}])/iu;
// A line that stands for nothing yet.
const PLACEHOLDER = /^(<[^>]*>|\[[^\]]*\]|tbd|todo|n\/a|\?+|…|\.{2,}|нет данных|позже|later)$/i;

const isResearchHeading = (h) => /^(ресёрч страницы|ресерч страницы|исследование страницы|page research)(?!\p{L})/u.test(h);
const isLedgerHeading = (h) => /^(факты и источники|claims and sources)(?!\p{L})/u.test(h);
const isArtefactHeading = (h) => /^(артефакт|artefact|artifact)(?!\p{L})/u.test(h);
const isSkipHeading = (h) => /^(цифры, которые не берём|цифры, которые не берем|numbers we do not use|numbers we don't use)(?!\p{L})/u.test(h);

// A brief written from the research template: its header has the format field.
export const isResearchBrief = (brief) => typeof brief === 'string' && briefFormatField(brief) !== null;

const stripMarkup = (cell) => String(cell ?? '').replace(/[*_`]/g, '').trim();
const splitRow = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());

// The ledger as { level: column found, rows: [{ claim, level }] }; null without the section.
function ledgerOf(body) {
  if (body === null) return null;
  const table = body.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('|'));
  if (!table.length) return { level: false, rows: [] };
  const header = splitRow(table[0]).map((h) => stripMarkup(h).toLowerCase());
  const at = header.findIndex((h) => /^(уровень|level)(?!\p{L})/u.test(h));
  const rows = table.slice(1)
    .filter((l) => !/^\|[\s:|-]+\|?$/.test(l))
    .map(splitRow)
    .map((cells) => ({ claim: cells[0] ?? '', level: at >= 0 ? stripMarkup(cells[at]) : '' }));
  return { level: at >= 0, rows };
}

// Distinct opened URLs, a bare site root («https://example.com/») left out.
function openedSources(text) {
  const urls = new Set();
  for (const raw of text.match(URL_RE) ?? []) {
    const u = raw.replace(/[.,;:!?]+$/, '');
    try {
      const parsed = new URL(u);
      if ((parsed.pathname === '/' || parsed.pathname === '') && !parsed.search) continue;
      urls.add(`${parsed.origin}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`);
    } catch {
      // Not a URL after all.
    }
  }
  return urls.size;
}

// The section's lines that say something: HTML comments, placeholders, table separator
// rows and bare list markers left out.
const realLines = (body) => body
  .replace(/<!--[\s\S]*?-->/g, '')
  .split('\n')
  .map((l) => l.trim().replace(/^([-*+]|\d+[.)])\s*/, '').trim())
  .filter((l) => l && !/^\|?[\s:|-]+\|?$/.test(l) && !PLACEHOLDER.test(stripMarkup(l)));

const short = (s) => (s.length > 60 ? `${s.slice(0, 57)}…` : s);

// null when the check does not apply; else { status: 'ok' | 'fail', reason }.
// `formats`: STRATEGY.md's formats table (formatsOf), or null without one. `required`: a new
// page in a workspace with formats, which must have a research brief. `mapList`: the map's
// «Numbers that do not hold» (unreliableNumbers), or null without a map. `evidence`: whether
// evidence/<page-id>.md exists. `briefFile`: the brief's path as the reason names it.
export function checkBriefResearch({ brief, pageText, mapList = null, formats = null, required = false, evidence = false, briefFile = 'briefs/<page-id>.md', evidenceFile = 'evidence/<page-id>.md' }) {
  if (brief === null || brief === undefined) {
    return required ? { status: 'fail', reason: `there is no brief (${briefFile}): STRATEGY.md has formats, so every new page is written from a research brief that names its format` } : null;
  }
  if (!isResearchBrief(brief)) {
    return required ? { status: 'fail', reason: `в шапке нет поля Формат: the brief's header names no format (**Формат:** / **Format:**), and STRATEGY.md has formats, so every new page names one of them` } : null;
  }
  const problems = [];

  const named = briefFormat(brief);
  const format = formats ? resolveFormat(formats, named) : named;
  if (formats && named === null) problems.push('the format field is empty: name a format of the STRATEGY.md formats table');
  else if (formats && format === null) problems.push(`the brief names the format «${short(named)}», which the STRATEGY.md formats table does not have`);

  const research = sectionOf(brief, isResearchHeading);
  const sources = research === null ? 0 : openedSources(research);
  if (research === null) problems.push('the brief has no «Ресёрч страницы» / «Page research» section with the sources opened for this page');
  else if (sources < MIN_PAGE_SOURCES) problems.push(`«Ресёрч страницы» lists ${sources} opened sources, at least ${MIN_PAGE_SOURCES} needed`);

  const ledger = ledgerOf(sectionOf(brief, isLedgerHeading));
  if (ledger === null) problems.push('the brief has no claim ledger («Факты и источники» / «Claims and sources»)');
  else if (!ledger.level) problems.push('the claim ledger has no «Уровень» / «Level» column');
  else if (!ledger.rows.length) problems.push('the claim ledger has no row: every claim the page makes, with its source and level');
  else {
    const bad = ledger.rows.filter((r) => !LEVEL.test(r.level));
    if (bad.length) problems.push(`ledger rows without a level (замерено, платформа, самоотчёт, вендор, продукт, наш вывод): ${bad.slice(0, 3).map((r) => short(r.claim)).join(' · ')}`);
    if (!evidence && ledger.rows.some((r) => PRODUCT.test(r.level))) problems.push(`a ledger row has the level «product» and there is no ${evidenceFile}: write what was run and what could not be checked`);
  }

  const field = ARTEFACT_FIELD.exec(brief);
  const value = field ? field[1].split(' · ')[0].replace(/[«»“”"*]/g, '').trim() : '';
  const noArtefact = field && NONE.test(value);
  const row = formats && format ? formats.find((f) => cleanFormat(f.name) === format) : null;
  const tableArtefact = row && row.artefact !== null ? stripMarkup(row.artefact) : '';
  if (noArtefact) {
    if (tableArtefact && !NONE.test(tableArtefact) && !PLACEHOLDER.test(tableArtefact)) {
      problems.push(`the artefact field says «${value}», and STRATEGY.md gives the format «${format}» the artefact «${short(tableArtefact)}»: design it in an «Артефакт» / «Artefact» section`);
    }
  } else {
    const body = sectionOf(brief, isArtefactHeading);
    const lines = body === null ? 0 : realLines(body).length;
    if (!field && lines < MIN_ARTEFACT_LINES) problems.push('the brief names no artefact: write «Артефакт: нет» / «Artefact: none», or design it in an «Артефакт» / «Artefact» section');
    else if (body === null) problems.push(`the format has an artefact («${short(value) || '?'}») and the brief has no «Артефакт» / «Artefact» section designing it`);
    else if (lines < MIN_ARTEFACT_LINES) problems.push(`the «Артефакт» / «Artefact» section designs the artefact in ${lines} real lines, at least ${MIN_ARTEFACT_LINES} needed (comments and placeholders do not count)`);
  }

  const skip = [...(mapList ?? []), ...(numberList(brief, isSkipHeading) ?? [])];
  const cited = citedUnreliable(pageText ?? '', skip);
  if (cited.length) problems.push(`the page cites numbers the pain map lists as not holding: ${[...new Set(cited.map((i) => short(i.text)))].join(' · ')}`);

  return { status: problems.length ? 'fail' : 'ok', reason: problems.join('; ') };
}
