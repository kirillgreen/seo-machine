// The skill's own agent checks on pages of a site, answered by `respond(url, headers)`,
// which returns a Response. The fetcher, the page reader and the requests are the real
// ones, so what passes here passes in audit.mjs --agents-only.

import { agentPageFacts, PAGE_HEADERS } from '../../scripts/lib/agents.mjs';
import { probeAgents } from '../../scripts/lib/agents-probe.mjs';
import { politeFetcher } from '../../scripts/lib/polite.mjs';

const PUBLIC_IP = '93.184.216.34';

// → per path, in order: { check id: check }.
export async function agentChecks({ origin, paths, respond, robotsTxt = 'User-agent: *\nAllow: /\n' }) {
  const policy = { production_origin: origin, allowed_path_prefixes: ['/'] };
  let now = 1_000_000;
  const net = politeFetcher({
    transport: (url, init) => respond(new URL(url), init.headers),
    resolve: async () => [PUBLIC_IP],
    polite: { now: () => now, sleep: async (ms) => { now += ms; } },
  });
  const pages = [];
  for (const p of paths) {
    const url = `${origin}${p}`;
    const got = await net.fetch(url, { ...policy, capture_headers: PAGE_HEADERS });
    if (got.outcome === 'refused') throw new Error(`${url}: ${got.code}`);
    pages.push(agentPageFacts({
      url, final_url: got.final_url, status: got.status, html: got.body, truncated: got.body_truncated, headers: got.headers,
    }));
  }
  const out = await probeAgents({ net, policy, robots: { status: 'ok', why: null, text: robotsTxt }, pages });
  return out.pages.map((page) => Object.fromEntries(page.checks.map((check) => [check.id, check])));
}
