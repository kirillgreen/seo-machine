// The opt-in referee behind `audit.mjs --compare`: the original public service scores
// the same pages, and we say where the two disagree. Its answer is untrusted text that
// also carries a sales offer aimed at agents, so only `checks[].id` and
// `checks[].passed` are read, ids are matched against ours, and every string returned
// from here is our own. Nothing here rejects: a failure is an entry with a `why`.

import { defaultTransport } from './fetch.mjs';
import { politeFetcher } from './polite.mjs';

export const REFEREE_ORIGIN = 'https://agent-visibility-check.netlify.app';
export const REFEREE_INTERVAL_MS = 21000; // the service limits scans per minute
const REFEREE_TIMEOUT_MS = 30_000;
const LIMIT_ERRORS = ['daily-limit', 'minute-limit'];

const POLICY = Object.freeze({
  production_origin: REFEREE_ORIGIN,
  allowed_path_prefixes: ['/api/agent-visibility'],
  pin_origin: REFEREE_ORIGIN,
  timeout_ms: REFEREE_TIMEOUT_MS,
  accept: 'application/json',
});

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parse(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

// { why } or { passed: Map(our id → boolean) }.
function readAnswer(answer, ids) {
  if (answer.outcome === 'refused') return { why: answer.code === 'RATE_LIMITED' ? 'limit' : 'outage' };
  const value = parse(answer.body);
  const error = value?.error ?? null;
  if (LIMIT_ERRORS.includes(error)) return { why: 'limit' };
  if (answer.status !== 200 || error !== null) return { why: 'outage' };
  if (!Array.isArray(value?.checks)) return { why: 'format' };
  const passed = new Map();
  for (const check of value.checks) {
    if (!ids.includes(check?.id)) continue;
    if (passed.has(check.id) || typeof check.passed !== 'boolean') return { why: 'format' };
    passed.set(check.id, check.passed);
  }
  return passed.size === ids.length ? { passed } : { why: 'format' };
}

export async function compareWithReferee({ pages, seams = {} }) {
  const now = seams.polite?.now ?? Date.now;
  const sleep = seams.polite?.sleep ?? realSleep;
  const minIntervalMs = seams.polite?.minIntervalMs ?? (seams.transport ? 0 : REFEREE_INTERVAL_MS);
  const send = seams.transport ?? defaultTransport;
  let last = null;
  const transport = (url, init) => {
    last = now();
    return send(url, init);
  };
  const net = politeFetcher({ ...seams, transport, polite: { ...seams.polite, minIntervalMs } });

  const ask = async (page) => {
    try {
      // The fetcher keeps the pace inside a request's timeout, where a 21 second wait
      // would leave 9 of the 30 seconds for the scan. So we wait before asking.
      const wait = last === null ? 0 : last + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      const url = `${REFEREE_ORIGIN}/api/agent-visibility?url=${encodeURIComponent(page.final_url)}`;
      return readAnswer(await net.fetch(url, POLICY), page.checks.map((check) => check.id));
    } catch {
      return { why: 'outage' };
    }
  };

  const out = [];
  let limited = false;
  for (const page of pages) {
    let answer;
    if (page.state === 'challenged') answer = { why: 'not_checked' };
    else if (limited) answer = { why: 'limit' };
    else answer = await ask(page);
    if (answer.why === 'limit') limited = true;
    if (answer.why !== undefined) {
      out.push({ url: page.url, outcome: 'failed', why: answer.why, differs: [], compared: 0 });
      continue;
    }
    const compared = page.checks.filter((check) => check.status !== 'unknown');
    const differs = compared
      .map((check) => ({ id: check.id, ours: check.status, theirs: answer.passed.get(check.id) ? 'pass' : 'fail' }))
      .filter((entry) => entry.ours !== entry.theirs);
    out.push({ url: page.url, outcome: 'ok', why: null, differs, compared: compared.length });
  }
  return out;
}
