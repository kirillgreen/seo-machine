// Robots evaluator: RFC 9309 group selection (product token, named group
// replaces `*`, merged and shared groups), longest-match rule precedence with
// allow winning ties, `*` / `$` wildcards, and a per-crawler verdict matrix.
// Pure functions, zero dependencies, no I/O.

export const CRAWLERS = Object.freeze(
  [
    ['Googlebot', 'search'],
    ['Bingbot', 'search'],
    ['OAI-SearchBot', 'retrieval'],
    ['ChatGPT-User', 'retrieval'],
    ['PerplexityBot', 'retrieval'],
    ['Claude-SearchBot', 'retrieval'],
    ['Claude-User', 'retrieval'],
    ['GPTBot', 'training'],
    ['ClaudeBot', 'training'],
    ['Google-Extended', 'training'],
    ['Applebot-Extended', 'training'],
    ['CCBot', 'training'],
  ].map(([token, kind]) => Object.freeze({ token, kind })),
);

function robotsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// `GPTBot/1.2` → `gptbot`; `*` stays `*`.
function productToken(value) {
  return value.split('/')[0].trim().toLowerCase();
}

// Groups as `{ agents: string[], rules: { allow: boolean, pattern: string }[] }`.
function parseGroups(robotsTxt) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(productToken(value));
      lastWasAgent = true;
    } else if (key === 'allow' || key === 'disallow') {
      lastWasAgent = false;
      if (current && value) current.rules.push({ allow: key === 'allow', pattern: value });
    }
  }
  return groups;
}

function rulesFor(groups, token) {
  const wanted = token.toLowerCase();
  const pick = (name) => groups.filter((g) => g.agents.includes(name)).flatMap((g) => g.rules);
  return groups.some((g) => g.agents.includes(wanted)) ? pick(wanted) : pick('*');
}

// `*` stands for any characters, a final `$` for the end of the path. Each part between
// stars takes its first place after the previous one, so nothing is ever tried twice. A
// regular expression made from the site's own rule could run for hours on `/*a*a*a*b`.
function patternMatches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const [start, ...parts] = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(start)) return false;
  if (anchored && parts.length === 0) return path === start;
  const end = anchored ? parts.pop() : '';
  let from = start.length;
  for (const part of parts) {
    const at = path.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return path.length - end.length >= from && path.endsWith(end);
}

export function robotsVerdict(robotsTxt, token, path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw robotsError('ROBOTS_BAD_PATH', `robots path must start with "/": ${JSON.stringify(path)}`);
  }
  if (!robotsTxt) return 'allow';
  let best = null;
  for (const rule of rulesFor(parseGroups(robotsTxt), token)) {
    if (!patternMatches(rule.pattern, path)) continue;
    const len = rule.pattern.length;
    if (!best || len > best.len || (len === best.len && rule.allow)) best = { len, allow: rule.allow };
  }
  return !best || best.allow ? 'allow' : 'disallow';
}

export function crawlerMatrix(robotsTxt, paths) {
  return CRAWLERS.flatMap(({ token, kind }) =>
    paths.map((path) => ({ token, kind, path, verdict: robotsVerdict(robotsTxt, token, path) })),
  );
}
