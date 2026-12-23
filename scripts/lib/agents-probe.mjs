// The few extra requests behind the agent checks: each page's `.md` address and its
// answers to other Accept headers, then llms.txt, ai.txt and the agent skills index once
// for the site. Every address is built here from the site's own origin; one found in a
// page (a link tag, a Link header, a canonical) is judged but never requested. The
// audit's fetcher is shared, so once the site limits us nothing more is asked and the
// rest counts as skipped. Nothing here rejects.

import { evaluateSite, markdownUrlFor, sectionLlmsUrl } from './agents.mjs';

export const PROBE_TIMEOUT_MS = 5000;
export const PROBE_BYTES = 65536;
export const INDEX_BYTES = 524288;

const CAPTURE = ['link', 'vary', 'x-robots-tag'];
const SKIPPED = Object.freeze({ outcome: 'skipped' });

export async function probeAgents({ net, policy, robots, pages }) {
  // config.json may write the origin with a trailing slash.
  const { origin } = new URL(policy.production_origin);
  let requests = 0;

  const probe = async (url, { accept, bytes = PROBE_BYTES } = {}) => {
    if (net.limited) return SKIPPED;
    requests += 1;
    let result;
    try {
      result = await net.fetch(url, {
        ...policy,
        pin_origin: origin,
        timeout_ms: PROBE_TIMEOUT_MS,
        max_body_bytes: bytes,
        capture_headers: CAPTURE,
        ...(accept === undefined ? {} : { accept }),
      });
    } catch {
      return { outcome: 'refused', code: 'IO' };
    }
    if (result.outcome === 'refused') return { outcome: 'refused', code: result.code };
    return {
      outcome: 'ok', status: result.status, content_type: result.content_type, headers: result.headers,
      body: result.body, truncated: result.body_truncated, final_url: result.final_url,
    };
  };

  // What counts as Markdown and as a well-formed llms.txt is decided by the checks
  // themselves, so the requests can never disagree with the score.
  const checkOf = (facts, id, probes, site) =>
    evaluateSite({ robots, pages: [{ facts, probes }], site }).pages[0]?.checks.find((check) => check.id === id);
  const isMarkdown = (facts, answer) =>
    checkOf(facts, 'negotiation', { accept_md: answer }, {})?.data.parts?.markdown === 'pass';
  const isLlmsFile = (facts, answer) => checkOf(facts, 'llmsTxt', {}, { llms: answer })?.code === 'root';

  const read = [];
  for (const facts of pages) {
    const probes = { md: SKIPPED, accept_md: SKIPPED, accept_html: SKIPPED, accept_image: SKIPPED };
    read.push({ facts, probes });
    if (facts.challenge) continue;
    const mdUrl = markdownUrlFor(facts.final_url);
    if (mdUrl !== null) probes.md = await probe(mdUrl);
    probes.accept_md = await probe(facts.final_url, { accept: 'text/markdown' });
    if (!isMarkdown(facts, probes.accept_md)) continue;
    probes.accept_html = await probe(facts.final_url, { accept: 'text/html, text/markdown;q=0.5' });
    probes.accept_image = await probe(facts.final_url, { accept: 'image/png' });
  }

  const site = { llms: SKIPPED, section_llms: {}, ai_txt: SKIPPED, skills: SKIPPED };
  const open = pages.filter((facts) => !facts.challenge);
  if (open.length > 0) {
    site.llms = await probe(`${origin}/llms.txt`, { bytes: INDEX_BYTES });
    if (!isLlmsFile(open[0], site.llms)) {
      const sections = new Set(open.map((facts) => sectionLlmsUrl(facts.final_url)).filter((url) => url !== null));
      for (const url of sections) site.section_llms[url] = await probe(url, { bytes: INDEX_BYTES });
    }
    site.ai_txt = await probe(`${origin}/ai.txt`);
    site.skills = await probe(`${origin}/.well-known/agent-skills/index.json`, { bytes: INDEX_BYTES });
  }

  const { pages: results, findings } = evaluateSite({ robots, pages: read, site });
  return { pages: results, findings, limited: net.limited === true, requests };
}
