// `owner/name` from a github.com remote URL, shared by pr.mjs (where the PR goes)
// and detect.mjs (which says at the first stop when origin is not on GitHub).

// `owner/name` from a github.com remote URL (scp-style, https or ssh), else null.
export function githubRepoFromUrl(url) {
  const m =
    url.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/) ??
    url.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/) ??
    url.match(/^ssh:\/\/git@github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

// The hidden line the machine ends every PR reply with, so a later pass never reads
// its own reply as a request. The author cannot tell: the session often posts with the
// owner's own gh login.
export const REPLY_MARKER = '<!-- seo-machine -->';

const PULL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;

// `{ repo: 'owner/name', number }` from a github.com PR URL, else null.
export function pullOf(url) {
  const m = PULL.exec(String(url ?? ''));
  return m ? { repo: `${m[1]}/${m[2]}`, number: Number(m[3]) } : null;
}

// Who may ask for a revision: the repo's owner, its members and collaborators. A bot
// (Vercel, Netlify, CodeRabbit) and an outside contributor only ever leave text.
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

// The words of a comment that asks for nothing: an approval, a thanks, a thumbs-up.
// Kept short on purpose: one word outside this list makes the comment a request.
// «да» and «можно» answer a question as often as they approve, so they ask nothing and approve nothing.
const NOTHING_ASKED = new Set([
  'lgtm', '+1', 'approve', 'approved', 'ok', 'okay', 'ship', 'it', 'looks', 'good', 'to', 'me', 'great', 'thanks', 'thank', 'you',
  'ок', 'окей', 'спасибо', 'отлично', 'супер', 'хорошо', 'норм', 'одобряю', 'да', 'можно',
]);

// True when the body is only approval words and emoji («LGTM», «👍», "+1, thanks!").
export function asksNothing(body) {
  const words = String(body ?? '')
    .toLowerCase()
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, ' ')
    .split(/[^\p{L}\p{N}+]+/u)
    .filter(Boolean);
  return words.every((word) => NOTHING_ASKED.has(word));
}

// The owner's OK: an issue comment or a review body that is only one of these, by someone with
// a say, or an APPROVED review. Only unambiguous words: «да» and «можно» answer questions too.
// A line comment never carries an OK: «ок» on one paragraph is about that paragraph.
const OK_WORDS = new Set([
  'ок', 'ok', 'окей', 'okay', 'мержи', 'можно мержить', 'merge', 'lgtm', 'approve', 'approved', '👍', '+1', 'годится', 'всё ок', 'все ок',
]);
const isOkWord = (body) => OK_WORDS.has(String(body ?? '').trim().toLowerCase().replace(/[\s.!,)]+$/u, '').replace(/\uFE0F/g, '').replace(/\s+/g, ' '));

// Every comment on a PR as { id, at, author, body, url, mine, request, approval[, head, path,
// line] }, oldest first: issue comments and review bodies from `gh pr view --json
// comments,reviews`, line comments from `gh api repos/<repo>/pulls/<n>/comments`. An empty
// body is no comment, except an APPROVED or CHANGES_REQUESTED review; `mine` marks the
// machine's own replies; `request` is a comment that asks for a change: by the owner, a member
// or a collaborator, not a bot, not the machine's, and more than an approval (a «Request
// changes» review is one even with no text); `approval` is that person's OK, never from a line
// comment, with the commit an APPROVED review was given on as `head`.
export function prComments(view, inline, prUrl) {
  const out = [];
  const add = (id, at, author, association, bot, body, url, extra = {}, review = null, line = false) => {
    if (typeof body !== 'string' || typeof at !== 'string') return;
    const approved = review === 'APPROVED';
    const changes = review === 'CHANGES_REQUESTED';
    if (!body.trim() && !approved && !changes) return;
    const login = typeof author === 'string' ? author : '';
    const link = typeof url === 'string' && url ? url : prUrl;
    const mine = body.includes(REPLY_MARKER);
    const trusted = TRUSTED.has(association) && !bot && !/\[bot\]$/i.test(login) && !mine;
    const approval = trusted && !line && !changes && (approved || isOkWord(body));
    out.push({
      id: typeof id === 'string' || Number.isInteger(id) ? String(id) : `${link}@${at}`,
      at, author: login, body, url: link, mine,
      request: trusted && (changes || (body.trim() !== '' && !isOkWord(body) && !asksNothing(body))),
      approval,
      ...extra,
    });
  };
  for (const c of Array.isArray(view?.comments) ? view.comments : []) {
    add(c?.id, c?.createdAt, c?.author?.login, c?.authorAssociation, c?.author?.is_bot === true, c?.body, c?.url);
  }
  for (const r of Array.isArray(view?.reviews) ? view.reviews : []) {
    const head = typeof r?.commit?.oid === 'string' ? { head: r.commit.oid } : {};
    add(r?.id, r?.submittedAt, r?.author?.login, r?.authorAssociation, r?.author?.is_bot === true, r?.body ?? '', null, head, r?.state);
  }
  for (const c of Array.isArray(inline) ? inline : []) {
    const where = {};
    if (typeof c?.path === 'string') where.path = c.path;
    if (Number.isInteger(c?.line)) where.line = c.line;
    add(c?.node_id ?? c?.id, c?.created_at, c?.user?.login, c?.author_association, c?.user?.type === 'Bot', c?.body, c?.html_url, where, null, true);
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

// GitHub's roles that can push and merge; `read` and `triage` cannot.
const WRITERS = new Set(['admin', 'maintain', 'write']);
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

// A PR's whole thread, read by publish and by every merge: { view, comments }, with `view` what
// `gh <viewArgs>` printed and `comments` as prComments gives them, each OK kept only when its
// author can write to the repo (an OWNER, MEMBER or COLLABORATOR may have read access only).
// null when gh could not read all of it: the view, every page of line comments, or the
// permission of an approving author. A pass that read part of a thread acts on none of it.
export async function readThread(exec, { viewArgs, url }) {
  const pull = pullOf(url);
  let view;
  let inline = [];
  try {
    view = JSON.parse(String((await exec('gh', viewArgs)).stdout));
    if (pull) inline = paginatedArray((await exec('gh', ['api', '--paginate', `repos/${pull.repo}/pulls/${pull.number}/comments?per_page=100`])).stdout);
  } catch {
    return null;
  }
  const comments = prComments(view, inline, url);
  const writes = new Map();
  for (const c of comments) {
    if (!c.approval || writes.has(c.author)) continue;
    if (!pull || !LOGIN.test(c.author)) {
      writes.set(c.author, false);
      continue;
    }
    try {
      const p = JSON.parse(String((await exec('gh', ['api', `repos/${pull.repo}/collaborators/${c.author}/permission`])).stdout));
      writes.set(c.author, WRITERS.has(p?.role_name) || WRITERS.has(p?.permission));
    } catch {
      return null;
    }
  }
  return { view, comments: comments.map((c) => (c.approval && !writes.get(c.author) ? { ...c, approval: false } : c)) };
}

// An issue comment's OK names no commit. It stands for the PR's head only when it came after
// the owner could first have read that head: after the machine's push of it (row.pushed_at,
// when row.head is that head) and after the first pass that saw it (row.head_seen, for a head
// someone else pushed, GitHub's «Update branch», or a row from before pushed_at), whichever is
// later. Otherwise its head is null, and the merge asks for a new OK. A review's OK keeps the
// commit it was given on.
export function bindOks(comments, row, headNow) {
  const times = [];
  if (typeof headNow === 'string' && row?.head === headNow && typeof row.pushed_at === 'string') times.push(Date.parse(row.pushed_at));
  if (typeof headNow === 'string' && row?.head_seen?.oid === headNow && typeof row.head_seen.at === 'string') times.push(Date.parse(row.head_seen.at));
  const since = times.length && times.every(Number.isFinite) ? Math.max(...times) : NaN;
  return comments.map((c) => {
    if (!c.approval || c.head) return c;
    return { ...c, head: Number.isFinite(since) && Date.parse(c.at) > since ? headNow : null };
  });
}

// The first sighting of a head the machine did not push (references/publish.md): what a row
// records as head_seen, or null when nothing changes. A head the machine pushed, with its push
// time, needs none; one already recorded keeps its first time.
export function headSeen(row, headNow, at) {
  if (typeof headNow !== 'string' || !headNow) return null;
  if (row?.head === headNow && typeof row.pushed_at === 'string') return null;
  if (row?.head_seen?.oid === headNow) return null;
  return { oid: headNow, at };
}

// True when time `a` (ISO) is later than `b`; GitHub's and Date's ISO forms differ in their milliseconds.
export const laterThan = (a, b) => Date.parse(a) > Date.parse(b);

// The JSON `gh api --paginate` prints: one merged array (gh 2.x today) or one array per
// page back to back (older gh). Every value is read and the arrays are joined.
export function paginatedArray(text) {
  const out = [];
  const s = String(text);
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let depth = 0;
    let inString = false;
    let j = i;
    for (; j < s.length; j++) {
      const ch = s[j];
      if (inString) {
        if (ch === '\\') j++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    const value = JSON.parse(s.slice(i, j + 1));
    if (!Array.isArray(value)) throw new Error('gh api --paginate printed a value that is not a list');
    out.push(...value);
    i = j + 1;
  }
  return out;
}
