// Polite reading of one site. A hosted store answers a burst with 429 and
// `retry-after`, then a 403 bot check, and every early retry restarts the block.
// So every request waits MIN_INTERVAL_MS after the one before it, concurrent calls
// included; the first 429 of a run waits out retry-after once (a minute when the
// header is missing) and asks again. A second 429 anywhere in the run, a window past
// MAX_WAIT_MS, or a 403 within LIMIT_WINDOW_MS of the last 429 means the site limits
// us for now (a 403 later than that is the page's own answer). From then on nothing
// is requested and every call returns a RATE_LIMITED refusal; the caller reports
// «сайт временно ограничил запросы, повторю на следующем запуске» and keeps what it
// already read. One fetcher is one run: make a new one per run.
//
// `seams.polite` ({ minIntervalMs, sleep, now }) stands in for the clock in tests;
// an injected transport gets no pacing unless it asks for some.

import { fetchBounded, fetchRobotsTxt, defaultTransport } from './fetch.mjs';

export const MIN_INTERVAL_MS = 350;
export const MAX_WAIT_MS = 90_000;
export const DEFAULT_WAIT_MS = 60_000;
export const LIMIT_WINDOW_MS = 5 * 60_000;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The three HTTP-date shapes (RFC 9110 § 5.6.7); asctime carries no zone and means GMT.
const DAY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const IMF_DATE = new RegExp(`^${DAY}, \\d{2} ${MONTH} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT$`);
const RFC850_DATE = new RegExp(`^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \\d{2}-${MONTH}-\\d{2} \\d{2}:\\d{2}:\\d{2} GMT$`);
const ASCTIME_DATE = new RegExp(`^${DAY} ${MONTH} [ \\d]\\d \\d{2}:\\d{2}:\\d{2} \\d{4}$`);

// retry-after in ms: delta seconds or an HTTP date; null when it says neither.
export function retryAfterMs(value, now) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = IMF_DATE.test(text) || RFC850_DATE.test(text) ? text : ASCTIME_DATE.test(text) ? `${text} GMT` : null;
  if (date === null) return null;
  const at = Date.parse(date);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export function politeFetcher(seams = {}) {
  const opts = seams.polite ?? {};
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const minIntervalMs = opts.minIntervalMs ?? (seams.transport ? 0 : MIN_INTERVAL_MS);
  const base = seams.transport ?? defaultTransport;
  let last = null;
  let slot = Promise.resolve();
  let waited = false;
  let last429 = null;
  let limited = false;

  // Every request, redirect hops and robots.txt included, takes the next slot in
  // one chain, so concurrent calls keep the pace too.
  const paced = (url, init) => {
    const turn = slot.then(async () => {
      if (last !== null && minIntervalMs > 0) {
        const wait = last + minIntervalMs - now();
        if (wait > 0) await sleep(wait);
      }
      last = now();
    });
    slot = turn.catch(() => {});
    return turn.then(() => base(url, init));
  };

  const header = (response) => {
    try {
      return response?.headers?.get?.('retry-after') ?? null;
    } catch {
      return null;
    }
  };

  const refusal = (url) => ({
    outcome: 'refused', code: 'RATE_LIMITED', path: '/rate-limit',
    detail: 'the site limited requests for a while', requested_url: url, redirect_chain: [],
  });

  // `run(seams)` makes one request through the seams it is given; each attempt gets
  // its own transport, so it reads the retry-after of its own last response.
  async function polite(url, run) {
    if (limited) return refusal(url);
    const attempt = async () => {
      const seen = { retryAfter: null };
      const transport = async (u, init) => {
        const response = await paced(u, init);
        seen.retryAfter = header(response);
        return response;
      };
      return { result: await run({ ...seams, transport }), retryAfter: seen.retryAfter };
    };
    let { result, retryAfter } = await attempt();
    if (result.outcome === 'ok' && result.status === 429) {
      last429 = now();
      const wait = retryAfterMs(retryAfter, now()) ?? DEFAULT_WAIT_MS;
      if (waited || wait > MAX_WAIT_MS) {
        limited = true;
        return refusal(url);
      }
      waited = true;
      await sleep(wait);
      // A concurrent call may have found the site limited while this one slept.
      if (limited) return refusal(url);
      ({ result } = await attempt());
      if (result.outcome === 'ok' && result.status === 429) {
        last429 = now();
        limited = true;
        return refusal(url);
      }
    }
    if (last429 !== null && now() - last429 <= LIMIT_WINDOW_MS && result.outcome === 'ok' && result.status === 403) {
      limited = true;
      return refusal(url);
    }
    return result;
  }

  return {
    fetch: (url, policy) => polite(url, (s) => fetchBounded(url, policy, s)),
    robots: (policy) => polite(`${policy.production_origin}/robots.txt`, (s) => fetchRobotsTxt(policy, s)),
    get limited() { return limited; },
  };
}
