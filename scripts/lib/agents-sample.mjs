// Which of the pages a run has read get the agent checks, and what audit.json keeps of
// their results. Pure: no requests, no files.

import { agentsEntry } from './agents-text.mjs';

export const SAMPLE_PAGES = 4;

// `read` is what the run read, in order: { url, facts, loaded }, `facts` missing for a page
// that gave no answer. Each template gives its first loaded page; a page behind a bot check
// stands in only when its template has no loaded one, so the report can name the protection.
export function pickSample(read, templateOf) {
  const picked = new Map();
  read.forEach(({ url, facts, loaded }, place) => {
    if (!facts || !(loaded || facts.challenge)) return;
    const template = templateOf(url);
    const held = picked.get(template);
    if (!held || (loaded && !held.loaded)) picked.set(template, { facts, loaded, place });
  });
  return [...picked.values()].sort((a, b) => a.place - b.place).slice(0, SAMPLE_PAGES).map((p) => p.facts);
}

// Codes of a check our own run could not make. Such a result says less than an earlier
// complete one, so it only fills an empty place.
const NOT_MADE = ['skipped', 'refused', 'not_read'];

export function mergeEntries(saved, pages, date) {
  const merged = { ...saved };
  for (const page of pages) {
    const entry = agentsEntry(page, date);
    const partial = page.checks.some((c) => c.status === 'unknown' && NOT_MADE.includes(c.code));
    if (entry && !(partial && merged[page.url])) merged[page.url] = entry;
  }
  return merged;
}
