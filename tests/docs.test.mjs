// Docs that an agent follows literally: the log lines it is told to append and
// the config.json shape it is told to write must match what the scripts read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseLog, prOfLine, closesWrite, weeklyWrites } from '../scripts/run.mjs';
import { packOfLine } from '../scripts/lib/paste.mjs';
import { AGENT_BOTS, CHECK_IDS, MIN_TEXT, READ_LIMIT, READ_NEAR, READ_SOFT } from '../scripts/lib/agents.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function docs() {
  const refs = (await readdir(path.join(REPO, 'references'))).filter((f) => f.endsWith('.md')).map((f) => path.join('references', f));
  const files = ['SKILL.md', ...refs];
  return Promise.all(files.map(async (f) => ({ file: f, text: await readFile(path.join(REPO, f), 'utf8') })));
}

// Inline code spans that show a log.md line: starting `- <digit>` or `· `, with a ` · ` in them.
function logExamples(text) {
  return [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((s) => (/^- \d/.test(s) || s.startsWith('· ')) && s.includes(' · '));
}

// The docs that tell the agent to log, and how many lines each shows at least.
const LOGGING_DOCS = {
  'SKILL.md': 1,
  'references/first-session.md': 3,
  'references/research.md': 1,
  'references/strategy.md': 1,
  'references/improve.md': 1,
  'references/write.md': 1,
};

test('every log.md line the docs tell an agent to append has the scripts\' format, which run.mjs reads', async () => {
  for (const { file, text } of await docs()) {
    const examples = logExamples(text);
    assert.ok(examples.length >= (LOGGING_DOCS[file] ?? 0), `${file}: ${examples.length} log examples, expected ${LOGGING_DOCS[file]}`);
    for (const example of examples) {
      const entries = parseLog(example);
      assert.equal(entries.length, 1, `${file}: ${example} — run.mjs does not read this line`);
      assert.ok(entries[0].message, `${file}: ${example} — no message after the stage`);
    }
  }
});

test('every write line write.md shows names a PR or a paste pack, so the weekly cap counts it', async () => {
  const text = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const writes = logExamples(text).flatMap((e) => parseLog(e)).filter((e) => e.stage === 'write');
  assert.ok(writes.length >= 1, 'write.md shows no write log line');
  for (const e of writes) assert.ok(prOfLine(e.message) ?? packOfLine(e.message), `write.md: «${e.message}» names no PR and no pack, so the weekly cap would not count it`);
});

test('every doc that tells the agent to log a judgment line names scripts/log.mjs', async () => {
  for (const { file, text } of await docs()) {
    if (logExamples(text).length) assert.ok(text.includes('scripts/log.mjs'), `${file} shows a log line but not how to write it`);
  }
});

// Top-level config.json keys read anywhere in scripts/: `config.<key>`,
// `config?.<key>` and `'<key>' in config`. File names such as `next.config.ts` are not keys.
async function configKeysRead() {
  const keys = new Set();
  const dirs = ['scripts', path.join('scripts', 'lib')];
  for (const dir of dirs) {
    for (const f of (await readdir(path.join(REPO, dir))).filter((n) => n.endsWith('.mjs'))) {
      const text = await readFile(path.join(REPO, dir, f), 'utf8');
      for (const m of text.matchAll(/(?<![.\w])config\??\.([a-z_]+)\b/g)) {
        if (!['json', 'js', 'ts', 'mjs', 'cjs'].includes(m[1])) keys.add(m[1]);
      }
      for (const m of text.matchAll(/'([a-z_]+)' in config\b/g)) keys.add(m[1]);
    }
  }
  return keys;
}

async function configExample() {
  const text = await readFile(path.join(REPO, 'references', 'first-session.md'), 'utf8');
  const blocks = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  const example = blocks.map((b) => JSON.parse(b)).find((b) => b && typeof b === 'object' && 'origin' in b);
  assert.ok(example, 'references/first-session.md has no ```json config.json example with "origin"');
  return { example, text };
}

// Keys explained with their own one-line example instead of in the shared block:
// scaffold_package_dir belongs to nextjs-app, the block shows static-html.
// next_step_links_lanes is optional beside next_step_links, so the block leaves it out.
// paste_path belongs only to a site with no repo, and the block's site has one.
const OWN_EXAMPLE = ['scaffold_package_dir', 'next_step_links_lanes', 'paste_path'];

test('first-session.md shows a config.json example with every top-level key the scripts read, each explained', async () => {
  const keys = await configKeysRead();
  // The scan must see the keys the friction report was about.
  for (const k of ['page_locales', 'brand_terms', 'caps', 'competitors', 'demand', 'gsc']) assert.ok(keys.has(k), `scan missed ${k}`);
  const { example, text } = await configExample();
  for (const k of keys) {
    const line = text.split('\n').find((l) => l.trimStart().startsWith(`- \`${k}\``));
    assert.ok(line, `config.json example: no explanation line for ${k}`);
    // A key that does not belong beside the others shows its own one-line example in its line.
    if (!OWN_EXAMPLE.includes(k)) assert.ok(Object.hasOwn(example, k), `config.json example lacks ${k}, which scripts read`);
    else assert.match(line, new RegExp(`\`[^\`]*"${k}": ("[^"]+"|\\[[^\\]]+\\])[^\`]*\``), `${k}: its explanation line shows no "${k}": example`);
  }
  for (const k of Object.keys(example)) assert.ok(keys.has(k), `config.json example has ${k}, which no script reads`);
});

test('the config.json example has the shapes the scripts expect', async () => {
  const { example } = await configExample();
  assert.ok(Array.isArray(example.page_locales) && example.page_locales.length > 0);
  for (const p of example.page_locales) {
    assert.equal(typeof p.locale, 'string');
    assert.equal(typeof p.market?.hl, 'string');
    assert.equal(typeof p.market?.gl, 'string');
  }
  assert.ok(Array.isArray(example.brand_terms) && example.brand_terms.every((b) => typeof b === 'string'));
  assert.ok(Array.isArray(example.competitors) && example.competitors.every((c) => /^https:\/\/[^/]+$/.test(c)));
  assert.ok(Number.isInteger(example.caps?.pages_per_week));
  assert.ok(['free', 'dataforseo', 'openseo'].includes(example.demand?.provider));
});

test('every log.mjs command the docs show passes the message as one quoted argument', async () => {
  let seen = 0;
  for (const { file, text } of await docs()) {
    for (const m of text.matchAll(/`([^`\n]*scripts\/log\.mjs --site[^`\n]*)`/g)) {
      seen += 1;
      assert.match(m[1], /--site \S+ \S+ "[^"]+"$/, `${file}: ${m[1]} — quote the message`);
    }
  }
  assert.ok(seen >= 1, 'no log.mjs command found in the docs');
});

// A bare log line leaves the agent to guess the call, and log.mjs refuses one without
// --site. SKILL.md shows the general form with placeholders.
test('every log line a judgment doc shows comes with the log.mjs call that writes it', async () => {
  for (const { file, text } of await docs()) {
    if (file === 'SKILL.md') continue;
    // A `<placeholder>` in the call's message stands for any text.
    const calls = [...text.matchAll(/`node <skill-dir>\/scripts\/log\.mjs --site <host> (\S+) "([^"]+)"`/g)].map((m) =>
      new RegExp(`^${m[1]} · ${m[2].split(/<[^>]+>/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`));
    for (const example of logExamples(text)) {
      const [entry] = parseLog(example);
      if (!entry) continue;
      // paste.mjs writes the pack line itself (tests/hosted.test.mjs), so no log.mjs call goes with it.
      if (entry.stage === 'write' && packOfLine(entry.message)) continue;
      assert.ok(calls.some((re) => re.test(`${entry.stage} · ${entry.message}`)), `${file}: ${example} — show the log.mjs call that writes it`);
    }
  }
});

test('the config.json example never shows both scaffolds\' folder keys at once', async () => {
  const { example } = await configExample();
  assert.equal(Object.hasOwn(example, 'scaffold_public_dir') && Object.hasOwn(example, 'scaffold_package_dir'), false);
});

test('the cross-check counts only a verbatim ledger row as support, in both brief languages', async () => {
  const text = await readFile(path.join(REPO, 'templates', 'crosscheck.md'), 'utf8');
  for (const word of ['verbatim', 'paraphrase', 'дословно', 'пересказ']) assert.ok(text.includes(word), `crosscheck.md does not name ${word}`);
  assert.match(text, /no Quote mark/i, 'crosscheck.md does not say what a row with no Quote mark counts as');
});

// The scheduled run's profile allows a command by its text. A script a run stage's
// reference calls and the profile does not allow holds that stage; a `gh pr` line
// cannot work from the workspace folder and invites a `--repo` the profile denies.
test('the scheduled-run profile allows every script the run stages\' references call, except the paid and auth ones, and no gh pr command', async () => {
  const profile = JSON.parse(await readFile(path.join(REPO, 'templates', 'settings.seo-run.json'), 'utf8'));
  const { allow, deny } = profile.permissions;
  const called = new Set();
  for (const stage of ['run', 'track', 'improve', 'publish', 'audit', 'research', 'write']) {
    const text = await readFile(path.join(REPO, 'references', `${stage}.md`), 'utf8');
    for (const m of text.matchAll(/scripts\/([a-z-]+)\.mjs/g)) called.add(m[1]);
  }
  for (const name of ['demand', 'gsc-auth']) {
    assert.ok(deny.some((rule) => rule.includes(`${name}.mjs`)), `${name}.mjs is not denied`);
    called.delete(name);
  }
  assert.ok(called.has('log'), 'the scan should see log.mjs');
  for (const name of called) assert.ok(allow.includes(`Bash(node __SKILL_DIR__/scripts/${name}.mjs *)`), `${name}.mjs is called by a run stage but the profile does not allow it`);
  assert.deepEqual(allow.filter((rule) => /\bgh\b/.test(rule)), [], 'the profile allows a gh command');
});

// The unattended recipe that worked on Claude Code 2.1.332: the profile from outside
// the workspace, the skill named by path (user skills do not load under
// --setting-sources project,local), and one run report per run.
test('run.md\'s CLI wrapper passes the profile from ~/.config, names the skill by path and never relies on /seo-machine; each run writes its own report', async () => {
  const text = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  const wrapper = [...text.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes('claude -p'));
  assert.ok(wrapper, 'run.md has no claude -p wrapper');
  for (const part of ['--add-dir "$SKILL"', '--settings "$HOME/.config/seo-machine/run-<host>.settings.json"', '--setting-sources project,local', '--permission-mode dontAsk --permission-prompts none', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1', 'Use the seo-machine skill at $SKILL']) {
    assert.ok(wrapper.includes(part), `the wrapper lacks ${part}`);
  }
  assert.equal(wrapper.includes('/seo-machine run'), false, 'the CLI wrapper relies on skill discovery');
  assert.match(text, /Copy `templates\/settings\.seo-run\.json` to `~\/\.config\/seo-machine\/run-<host>\.settings\.json`/);
  assert.match(text, /`reports\/<date>-run-<run id>\.md`/);
  assert.equal(text.includes('<date>-run.md'), false, 'a fixed run report name is overwritten by a second run that day');
});

// Example Trading (stranger test, 2026-11-29): a root layout under src/app/[locale]/ read as the
// Pages Router, and the recipe only said stop. The recipe names the rule detect applies
// and gives the user ways forward from the Pages Router.
test('nextjs-app.md names the root-layout rule and gives ways forward from the Pages Router, not only a stop', async () => {
  const text = await readFile(path.join(REPO, 'references', 'surfaces', 'nextjs-app.md'), 'utf8');
  assert.match(text, /`src\/app\/\[locale\]\/layout\.jsx`/);
  assert.match(text, /route group/);
  const start = text.indexOf('**The Pages Router only**');
  assert.ok(start >= 0, 'nextjs-app.md has no Pages Router paragraph');
  const options = text.slice(start).split('\n\n')[0].split('\n').filter((l) => l.startsWith('- **'));
  assert.ok(options.length >= 2, `the Pages Router paragraph offers ${options.length} ways forward`);
  assert.match(text, /`middleware\.\*` or `proxy\.\*`/, 'the i18n proxy that redirects /blog is not named');
  assert.match(text, /`detect` prints `warn middleware` with the file and its matcher/, 'the detect warning for a middleware that catches /blog is not named');
});

// The stranger's first audit came out in English to a Russian-speaking user: ui_locale
// was only set after the interview, which comes after the audit.
test('first-session.md sets ui_locale before the first audit', async () => {
  const text = await readFile(path.join(REPO, 'references', 'first-session.md'), 'utf8');
  const step = text.split('\n').find((l) => l.startsWith('3. Run `audit`'));
  assert.ok(step, 'first-session.md has no audit step');
  assert.match(step, /add `"ui_locale"`/, 'the audit step does not set ui_locale first');
  assert.ok(text.indexOf('add `"ui_locale"`') < text.indexOf('4. Interview'), 'ui_locale is set after the interview, after the audit');
});

test('audit.md says a blocking problem always reaches the head\'s need line', async () => {
  const text = await readFile(path.join(REPO, 'references', 'audit.md'), 'utf8');
  assert.match(text, /скажи, исправлять ли то, что блокирует индексацию/);
});

// PR_NOT_GITHUB came at the end of pr.mjs open, after the page was written: the
// question belongs to Stop 1, where detect's warn github line raises it.
test('first-session.md asks for github_repo in Stop 1 when detect warns that origin is not on GitHub', async () => {
  const text = await readFile(path.join(REPO, 'references', 'first-session.md'), 'utf8');
  const stop1 = text.slice(text.indexOf('## Stop 1'), text.indexOf('## Fork'));
  assert.match(stop1, /`warn github — origin is …, not a github\.com remote`/);
  assert.match(stop1, /`warn middleware — <file>: matcher …`/, 'Stop 1 does not name the middleware warning');
  assert.match(stop1.split('\n').find((l) => l.trimStart().startsWith('- `github_repo`')) ?? '', /Stop 1/);
});

// A default branch that requires an approving review blocks every agent merge,
// since GitHub never counts the author's approval. Stop 1 relays detect's warn review line.
test('first-session.md Stop 1 tells the owner about warn review and offers "merge_by": "owner"', async () => {
  const text = await readFile(path.join(REPO, 'references', 'first-session.md'), 'utf8');
  const stop1 = text.slice(text.indexOf('## Stop 1'), text.indexOf('## Fork'));
  const line = stop1.split('\n').find((l) => l.includes('`warn review — GitHub requires N approving reviews on <branch>`')) ?? '';
  assert.ok(line, 'Stop 1 does not name the warn review line');
  assert.match(line, /in plain words/);
  assert.match(line, /`"merge_by": "owner"`/);
  assert.match(line, /only reads/);
  // The ready sentence, in both locales, names both ways out in plain words.
  for (const part of ['отключи обязательное одобрение в настройках ветки', 'или мержи каждый PR сам', 'turn off the required approval in the branch settings', 'or merge each PR yourself']) {
    assert.ok(stop1.includes(part), `Stop 1 lacks the ready sentence part «${part}»`);
  }
});

// A staged edit is not undone by `git checkout -- <file>`; the table gives the command that is.
test('write.md tells the agent to undo a refused path with git restore --staged --worktree', async () => {
  const text = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const row = text.split('\n').find((l) => l.startsWith('| `PR_PATH_REFUSED` |'));
  assert.ok(row?.includes('`git restore --staged --worktree -- <path>`'), row);
});

// surface.md stayed `status: scaffold <name>` forever: nothing said who flips it. publish does.
test('both scaffold recipes and publish.md say publish confirms surface.md when the scaffold PR merges', async () => {
  for (const name of ['nextjs-app', 'static-html']) {
    const text = await readFile(path.join(REPO, 'references', 'surfaces', `${name}.md`), 'utf8');
    assert.ok(text.includes(`status: scaffold ${name}`), name);
    assert.match(text, /`publish` records the merge and sets `status: confirmed` itself/, name);
  }
  const publish = await readFile(path.join(REPO, 'references', 'publish.md'), 'utf8');
  assert.match(publish, /sets `status: confirmed`/);
});

// run.md said both «end with the head» and «always write a run report» for a run with
// nothing due. The plan's gate: with nothing due, a run writes one line and stops.
test('run.md: a run with nothing due ends with its log line and the head, and writes no report file', async () => {
  const text = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  assert.doesNotMatch(text, /Call it always/, 'finish is not for a run with nothing due');
  assert.match(text, /Call it after every run that took the lock and ran stages/);
  const bullet = text.split('\n').find((l) => l.startsWith('- **`ничего не нужно` / `nothing due`:**'));
  assert.match(bullet ?? '', /write no report file/);
  const report = text.slice(text.indexOf('## 4. Report'), text.indexOf('## Scheduling'));
  assert.match(report, /After a run that did stages, write `reports\/<date>-run-<run id>\.md`/);
  assert.match(report, /nothing due writes no report/);
});

// Example Trading: write.md asked for inbound links from existing pages in the same PR, and
// pr.mjs refused components/trading/footer.tsx. The allowlist stays narrow; the docs
// send product-page links to the PR body as suggested edits.
test('inbound links from product pages go to the PR body as suggested edits, in write.md, nextjs-app.md, strategy.md and both PR body templates', async () => {
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  assert.match(write, /\*\*Links from product pages\*\* come as a short list of suggested edits/);
  assert.equal(write.includes('the inbound-link edits on existing pages'), false, 'write.md still puts product-page link edits in the PR');
  const next = await readFile(path.join(REPO, 'references', 'surfaces', 'nextjs-app.md'), 'utf8');
  assert.match(next.slice(next.indexOf('## Opening the PR')), /suggested edits for the owner/);
  const strategy = await readFile(path.join(REPO, 'references', 'strategy.md'), 'utf8');
  assert.match(strategy, /suggested edit in the PR body/);
  for (const [lang, word] of [['en', 'Links for you to add'], ['ru', 'Ссылки, которые стоит добавить тебе']]) {
    const body = await readFile(path.join(REPO, 'templates', `pr-body.${lang}.md`), 'utf8');
    assert.ok(body.includes(word), `pr-body.${lang}.md has no suggested-links block`);
  }
});

// The Codex run could not install or build: the docs said neither what a heavy build is
// nor what happens when it cannot run.
test('rules.md and nextjs-app.md say what happens when the build cannot run: a draft PR naming the gates, never a ready one', async () => {
  const rules = await readFile(path.join(REPO, 'references', 'rules.md'), 'utf8');
  const next = await readFile(path.join(REPO, 'references', 'surfaces', 'nextjs-app.md'), 'utf8');
  for (const [name, text] of [['rules.md', rules], ['nextjs-app.md', next]]) {
    assert.match(text, /`next build` is a heavy command|`next build` compiles the whole app/, name);
    assert.match(text, /draft/, name);
    assert.match(text, /an unrun hard gate never yields a ready PR/i, name);
  }
  assert.ok(next.includes('## Build and verify'), 'nextjs-app.md has no Build and verify section');
});

// The recipe said «use the app's own package manager» and nothing more.
test('nextjs-app.md gives the dependency commands for npm, yarn berry via corepack, pnpm and bun, chosen from packageManager, with the pin style kept', async () => {
  const text = await readFile(path.join(REPO, 'references', 'surfaces', 'nextjs-app.md'), 'utf8');
  for (const cmd of ['npm --prefix <worktree> install', 'corepack yarn@<version> --cwd <worktree> add', 'corepack pnpm@<version> --dir <worktree> add',
    'pnpm --dir <worktree> add', 'bun add --cwd <worktree>', 'corepack yarn@<version> --cwd <worktree> install --immutable']) {
    assert.ok(text.includes(cmd), `no ${cmd} command`);
  }
  // corepack picks the version from the folder it runs in, never from --cwd/--dir: run from the
  // workspace, a bare `corepack yarn` is Yarn 1 and writes a v1 lockfile into a berry project.
  assert.doesNotMatch(text, /corepack (yarn|pnpm) --(cwd|dir)/, 'a corepack command without the pinned version');
  assert.match(text, /corepack picks the version from the folder the command runs in/);
  assert.match(text, /`packageManager` in `package\.json`/);
  assert.match(text, /--save-exact/);
  assert.match(text, /Two lockfiles/);
});

test('a revised draft gets one more review on the same other model, two rounds at most, then the page holds', async () => {
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const gates = write.slice(write.indexOf('## 4. Gates'), write.indexOf('## 5.'));
  assert.match(gates, /review the revision once more/);
  assert.match(gates, /the same other model gets the revised draft/);
  assert.match(gates, /Two rounds at most: when the second still scores below 6\/8[^.]*the page holds/);
  const rules = await readFile(path.join(REPO, 'references', 'rules.md'), 'utf8');
  assert.match(rules, /a revised draft is reviewed once more by the same model/);
  assert.match(rules, /\| Reader utility ≥ 6\/8, no zero \| hard \| revise and review again, two rounds at most/);
});

test('rules.md Claims: the license decides «open source», and source-available is not open source', async () => {
  const rules = await readFile(path.join(REPO, 'references', 'rules.md'), 'utf8');
  const claims = rules.slice(rules.indexOf('## Claims'), rules.indexOf('## Writing'));
  assert.match(claims, /Before calling a product, library or dataset open source, read its license file/);
  assert.match(claims, /OSI-approved license/);
  assert.match(claims, /is source-available, and the page calls it that or states the terms/);
  assert.match(claims, /«Бесплатно» needs the price or plan page/);
});

test('the review on another model names a form for Claude Code and for Codex, and codex.md covers what a Codex run needs', async () => {
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const gates = write.slice(write.indexOf('## 4. Gates'), write.indexOf('## 5.'));
  assert.doesNotMatch(gates, /fresh session/, 'Codex has no session primitive to start; name the subagent or codex exec');
  assert.match(gates, /In Claude Code, that is a subagent pinned to another model/);
  assert.match(gates, /In Codex, a subagent on another model, or `codex exec -m <model>` started from an interactive session/);
  const skill = await readFile(path.join(REPO, 'SKILL.md'), 'utf8');
  assert.match(skill, /`references\/codex\.md`/);
  for (const f of ['README.md', 'README.ru.md']) {
    assert.match(await readFile(path.join(REPO, f), 'utf8'), /`references\/codex\.md`/, `${f} does not point to references/codex.md`);
  }
  const codex = await readFile(path.join(REPO, 'references', 'codex.md'), 'utf8');
  for (const needle of [
    '~/.agents/skills/seo-machine',
    '`.agents/skills/seo-machine`',
    '-s workspace-write',
    'sandbox_workspace_write.network_access=true',
    'PR_COMMIT_FAILED',
    'PR_GIT_FAILED',
    'keeps `.git` read-only',
    'approve the command when Codex asks to run it outside the sandbox',
    'A stop counts as answered only when the prompt already gives that stop',
  ]) assert.ok(codex.includes(needle), `codex.md: ${needle}`);
});

test('first-session.md explains the note markdown line detect prints for skipped untitled Markdown', async () => {
  const text = await readFile(path.join(REPO, 'references', 'first-session.md'), 'utf8');
  assert.match(text, /`note markdown — <folder> <count>, …`/);
  assert.match(text, /`skipped_markdown` in `inventory\.json`/);
});

// Example Books gate, 2026-11-29: runs 1 and 2 called finish while the write stage's
// reviewer was still out. finish now refuses while a due write has logged neither
// a PR line nor a hold line; the docs must show both lines in a form it reads,
// and the hold lines must not use up the weekly cap.
test('write.md shows the hold lines for a page and for the stage; every write line it shows closes the stage for finish, and a hold never counts toward the week', async () => {
  const text = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  // A real hold reason can name a PR (PR_GH_FAILED after the push): it must still read as a hold.
  const fill = (m) => m.replaceAll('<page-id>', 'epub-on-iphone').replaceAll('<PR url>', 'https://github.com/acme/web/pull/42')
    .replaceAll('<score>', '8').replaceAll('<reason>', 'PR_GH_FAILED twice, PR https://github.com/acme/web/pull/43 not opened');
  const messages = [...text.matchAll(/`node <skill-dir>\/scripts\/log\.mjs --site <host> write "([^"]+)"`/g)].map((m) => fill(m[1]));
  const holds = messages.filter((m) => !m.includes('рубрика'));
  assert.ok(holds.some((m) => m.startsWith('epub-on-iphone · ')), `write.md shows no hold line for a page: ${messages.join(' | ')}`);
  assert.ok(holds.some((m) => m.startsWith('hold: ')), `write.md shows no hold line for the stage: ${messages.join(' | ')}`);
  assert.ok(holds.some((m) => / · dropped: /.test(m)), `write.md shows no line for a page dropped on PR_NOTHING: ${messages.join(' | ')}`);
  for (const m of messages) assert.ok(closesWrite(m), `«${m}» does not tell run.mjs finish that write ended`);
  const monday = new Date('2026-11-23T00:00:00Z');
  const entries = holds.map((message) => ({ at: new Date('2026-11-29T05:10:00Z'), stage: 'write', message }));
  assert.equal(weeklyWrites(entries, monday), 0, 'a hold line counts toward the weekly cap');
});

test('run.md §3: finish comes last, never while a subagent runs, and RUN_STAGE_OPEN is explained; write.md waits for the reviewer in the foreground', async () => {
  const run = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  const finish = run.slice(run.indexOf('## 3. Finish'), run.indexOf('## 4. Report'));
  assert.match(finish, /RUN_STAGE_OPEN: write/);
  assert.match(finish, /--force/);
  assert.match(finish, /[Nn]ever call it while a subagent you started/);
  assert.match(finish, /foreground/);
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  assert.match(write, /reviewer in the foreground/);
  assert.match(write, /Never start it in the background/);
});

// Claude Code's Bash rule matching, as its permissions docs state and four probes
// on 2.1.332 confirmed (2026-11-29): outside a `*` the rule is literal text, a `*`
// matches any text (spaces and slashes too, in the middle of a word as well), and a
// rule whose only `*` is a trailing ` *` also matches the bare command.
function bashRuleMatches(rule, command) {
  const m = /^Bash\((.*)\)$/s.exec(rule);
  if (!m) return false;
  const pattern = m[1];
  const stars = pattern.split('*').length - 1;
  if (stars === 1 && pattern.endsWith(' *') && command === pattern.slice(0, -2)) return true;
  const re = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*');
  return new RegExp(`^${re}$`).test(command);
}

const SKILL = '/Users/ana/.claude/skills/seo-machine';
const WS = '/Users/ana/seo-machine/example.com';
const WORKTREE = `${WS}/worktrees/epub-on-iphone`;
const fillRule = (rule) => rule.replaceAll('__SKILL_DIR__', SKILL).replaceAll('__WORKSPACE__', WS);
const fillCommand = (cmd) => cmd.replaceAll('<skill-dir>', SKILL).replaceAll('<worktree>', WORKTREE)
  .replaceAll('<public>', 'landing-static').replaceAll('<port>', '3100');

// The install, build and serve values run.md gives per scaffold: the rows of its
// table that start with a placeholder, one column per scaffold.
async function scaffoldRules() {
  const text = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  const header = text.split('\n').find((l) => /^\| Placeholder \| static-html \| nextjs-app/.test(l));
  assert.ok(header, 'run.md has no placeholder table with a static-html and a nextjs-app column');
  const rows = text.split('\n').filter((l) => /^\| `__(INSTALL|BUILD|SERVE)__` \|/.test(l));
  assert.equal(rows.length, 3, 'run.md gives no __INSTALL__, __BUILD__ and __SERVE__ row each');
  const cell = (row, i) => [...row.split('|')[i + 2].matchAll(/`([^`]+)`/g)].map((c) => `Bash(${c[1]})`);
  return { static: rows.flatMap((r) => cell(r, 0)), next: rows.flatMap((r) => cell(r, 1)) };
}

// Example Books gate, 2026-11-29: the profile allowed the worktree's own seo/build-blog.mjs
// and one exact --check command; the session ran the skill's builder without --check,
// as the recipe says, and the build and the preview held every run.
test('run.md\'s static-html rules match every build and serve command static-html.md tells a page\'s worktree to run', async () => {
  const { static: rules } = await scaffoldRules();
  const recipe = await readFile(path.join(REPO, 'references', 'surfaces', 'static-html.md'), 'utf8');
  const blocks = [...recipe.matchAll(/```\n([\s\S]*?)```/g)].map((m) => m[1]);
  const commands = blocks.flatMap((b) => b.split('\n')).filter((l) => /^(node <skill-dir>\/templates\/scaffolds\/static-html\/seo\/build-blog\.mjs --root <worktree>|python3 -m http\.server)/.test(l));
  assert.ok(commands.length >= 3, `static-html.md: ${commands.length} build and serve commands found`);
  for (const cmd of commands.map(fillCommand)) {
    assert.ok(rules.some((r) => bashRuleMatches(fillRule(r), cmd)), `no static-html rule in run.md matches ${cmd}`);
  }
  // The rules keep the worktree folder: building or serving another folder stays refused.
  for (const cmd of [`node ${SKILL}/templates/scaffolds/static-html/seo/build-blog.mjs --root /Users/ana`, 'python3 -m http.server 4173 --bind 127.0.0.1 --directory /Users/ana']) {
    assert.ok(!rules.some((r) => bashRuleMatches(fillRule(r), cmd)), `a static-html rule also allows ${cmd}`);
  }
});

test('run.md\'s nextjs-app rules match the npm install, build and start commands nextjs-app.md gives for a worktree', async () => {
  const { next: rules } = await scaffoldRules();
  const recipe = await readFile(path.join(REPO, 'references', 'surfaces', 'nextjs-app.md'), 'utf8');
  const section = recipe.slice(recipe.indexOf('## Build and verify'), recipe.indexOf('## The workspace after the scaffold'));
  const commands = [...section.matchAll(/`(npm --prefix <worktree> [^`]+)`/g)].map((m) => fillCommand(m[1]));
  for (const verb of [' ci', ' run build', ' run start']) assert.ok(commands.some((c) => c.includes(verb)), `nextjs-app.md gives no npm${verb} command for a worktree`);
  for (const cmd of commands) assert.ok(rules.some((r) => bashRuleMatches(fillRule(r), cmd)), `no nextjs-app rule in run.md matches ${cmd}`);
  assert.ok(!rules.some((r) => bashRuleMatches(fillRule(r), `npm --prefix ${WORKTREE} exec evil`)), 'a nextjs-app rule allows any npm command');
});

// `Bash(node * demand.mjs*)` needs a space right before demand.mjs, so it never
// matched `node <skill-dir>/scripts/demand.mjs …` (probe 4, 2026-11-29): the paid
// call was refused in dontAsk only because nothing allowed it, and the desktop
// app's Auto mode would have let its classifier decide.
test('every deny rule in the profile template matches the command form it is there for', async () => {
  const profile = JSON.parse(await readFile(path.join(REPO, 'templates', 'settings.seo-run.json'), 'utf8'));
  const deny = profile.permissions.deny.filter((r) => r.startsWith('Bash(')).map(fillRule);
  const meant = [
    `node ${SKILL}/scripts/demand.mjs --site example.com --yes`,
    `node ${SKILL}/scripts/gsc-auth.mjs --site example.com`,
    `node ${SKILL}/scripts/track.mjs --site example.com --from ../x`,
    'git push origin main',
    'gh pr create --fill',
    'gh pr merge 42 --squash',
    'gh pr review 42 --approve',
    'gh pr ready 42',
    // A reply on a PR goes through pr.mjs reply, which checks the PR is the page's own.
    'gh pr comment 42 --body "done"',
    // A scheduled run has no owner in the session, so it never records an OK itself.
    `node ${SKILL}/scripts/pr.mjs approve --site example.com --page p`,
    // Starting the App Store report is a write Apple keeps: only the owner asks for it.
    `node ${SKILL}/scripts/track.mjs --site example.com --setup-app-store`,
    'gh api repos/acme/web',
    'gh pr view 42 -R acme/web',
    'gh pr view 42 --repo acme/web',
  ];
  for (const cmd of meant) assert.ok(deny.some((r) => bashRuleMatches(r, cmd)), `no deny rule matches ${cmd}`);
  // Each deny rule stops at least one of those commands: none is dead.
  for (const r of deny) assert.ok(meant.some((cmd) => bashRuleMatches(r, cmd)), `${r} matches none of the commands it is meant for`);
  // The allowed run commands stay allowed, a log line that names a paid script among them.
  for (const cmd of [`node ${SKILL}/scripts/log.mjs --site example.com write "hold: demand.mjs and gsc-auth.mjs are denied"`, `node ${SKILL}/scripts/run.mjs start --site example.com`, `node ${SKILL}/scripts/pr.mjs reply --site example.com --page p`, `node ${SKILL}/scripts/pr.mjs merge --site example.com --page p`, `node ${SKILL}/scripts/track.mjs --site example.com`, `node ${SKILL}/scripts/track.mjs --site example.com --days 7`, `node ${SKILL}/scripts/pr.mjs open --site example.com --page p --file content/blog/p.md --url https://example.com/blog/p/`]) {
    assert.ok(!deny.some((r) => bashRuleMatches(r, cmd)), `a deny rule refuses ${cmd}`);
  }
});

test('the matcher this file uses agrees with the permissions docs\' own examples', () => {
  const rows = [
    ['Bash(npm run *)', 'npm run build', true], ['Bash(npm run *)', 'npm run', true], ['Bash(npm run *)', 'npm install', false],
    ['Bash(git log * main)', 'git log --oneline main', true], ['Bash(git log * main)', 'git log main', false],
    ['Bash(ls *)', 'lsof', false], ['Bash(ls*)', 'lsof', true], ['Bash(* --help *)', 'npm --help', false],
    ['Bash(node /s/p.mjs --root /s/wt/*)', 'node /s/p.mjs --root /s/wt/abc', true], ['Bash(node * p.mjs*)', 'node /s/p.mjs y', false],
    ['Bash(node *p2.mjs*)', 'node /s/p2.mjs y', true], ['Bash(*..*)', 'node /s/p.mjs x a..b', true],
  ];
  for (const [rule, cmd, want] of rows) assert.equal(bashRuleMatches(rule, cmd), want, `${rule} vs ${cmd}`);
});

// Example Books gate, 2026-11-29: the unattended session still loaded the user's CLAUDE.md
// and tried what it asked for; --setting-sources scopes settings, not memory.
test('run.md says user memory files still load in a scheduled run and the profile, not the memory, bounds it', async () => {
  const text = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  const para = text.split('\n\n').find((p) => p.includes('--setting-sources project,local') && /memory/i.test(p));
  assert.ok(para, 'run.md does not say what --setting-sources leaves loaded');
  assert.match(para, /CLAUDE\.md/);
  assert.match(para, /still load/);
  assert.match(para, /profile, not the memory/);
});

// Example Books gate, 2026-11-29: an app's conversion is a store install, and the
// conversions line read «нет данных — не подключено» with no word on why.
test('connect.md says what the ref line can measure for a store app, that the owner sets it up, and what the line reads until then', async () => {
  const text = await readFile(path.join(REPO, 'references', 'connect.md'), 'utf8');
  const section = text.slice(text.indexOf('## Conversions'), text.indexOf('## Demand data provider'));
  const para = section.split('\n').find((l) => /App Store/.test(l));
  assert.ok(para, 'connect.md Conversions says nothing about an app installed from a store');
  for (const part of ['pt=', 'ct=', 'referrer', 'Google Play', 'owner', '«нет данных — не подключено»', 'out of scope', 'imports/']) assert.ok(para.includes(part), `the store-app line lacks ${part}`);
});

// Installs per page for an iOS app come from the App Store Connect API. The
// owner does the setup in their own account, so connect.md gives every step it needs.
test('connect.md «App Store installs» gives the key, its role, the provider token\'s place, the one-time start, the wait and Apple\'s threshold', async () => {
  const text = await readFile(path.join(REPO, 'references', 'connect.md'), 'utf8');
  const start = text.indexOf('### App Store installs');
  assert.ok(start > text.indexOf('## Conversions'), 'connect.md has no «App Store installs» under Conversions');
  const section = text.slice(start, text.indexOf('## Demand data provider'));
  for (const part of [
    'Users and Access → Integrations → App Store Connect API', 'Admin role', '`.p8`', '`ASC_KEY_ID`', '`ASC_ISSUER_ID`', '`ASC_KEY_PATH`', '`conversions.asc_env`',
    'App Store Connect → the app → Analytics → Acquisition → Campaigns → «Generate campaign link»', 'The number after `pt=`',
    '--setup-app-store', '`ASC_SETUP_FORBIDDEN`', '24–48 hours', 'below 5 users', '«меньше 5 — Apple не показывает»',
    '«данные появятся через 1–2 дня после подключения»', 'never `?ref=`', '30 characters', '`data/asc/`', '«подключи App Store Connect»', '«запусти отчёт App Store»',
    // Review round: the Admin key starts the report once; a Sales and Reports key reads it after.
    'Sales and Reports', 'revoke the Admin key', '`ASC_SETUP_NO_ACCESS`', 'scheduled run', 'its own `Date`', 'salted',
  ]) assert.ok(section.includes(part), `connect.md «App Store installs» lacks ${part}`);
});

// The track report's App Store cells, as the owner reads them, are the words track.md explains.
test('track.md explains the «Установки» column in the words the report writes', async () => {
  const track = await readFile(path.join(REPO, 'references', 'track.md'), 'utf8');
  const report = await readFile(path.join(REPO, 'scripts', 'lib', 'report.mjs'), 'utf8');
  for (const words of ['меньше 5 — Apple не показывает', 'данные появятся через 1–2 дня после подключения', 'ошибка — App Store Connect', 'не отслеживается', 'ещё не связана с App Store']) {
    assert.ok(report.includes(`'${words}'`), `report.mjs no longer writes «${words}»`);
    assert.ok(track.includes(`«${words}»`), `track.md does not explain «${words}»`);
  }
  // The owner's lines after an App Store Connect failure, and the setup outcomes, as the scripts write them.
  const installs = await readFile(path.join(REPO, 'scripts', 'lib', 'installs.mjs'), 'utf8');
  for (const words of ['App Store Connect сейчас не отвечает: установки появятся в следующем отчёте']) {
    assert.ok(installs.includes(`'${words}'`), `installs.mjs no longer writes «${words}»`);
    assert.ok(track.includes(`«${words}»`), `track.md does not explain «${words}»`);
  }
  for (const part of ['`ASC_SETUP_NO_ACCESS`', '`SEO_MACHINE_UNATTENDED`', 'часть данных App Store Connect не загрузилась', 'не прислал данных']) assert.ok(track.includes(part), `track.md lacks ${part}`);
  assert.match(track, /--setup-app-store/);
  assert.match(track, /`· установки N`/);
});

// The App Store drops ?ref=, and first-session.md once taught it on the store link.
test('no doc teaches ?ref= on an App Store link', async () => {
  const dirs = ['references', path.join('references', 'surfaces'), 'templates'];
  const files = ['SKILL.md'];
  for (const dir of dirs) for (const f of (await readdir(path.join(REPO, dir))).filter((n) => n.endsWith('.md'))) files.push(path.join(dir, f));
  assert.ok(files.length > 20, `only ${files.length} docs scanned`);
  for (const file of files) {
    const text = await readFile(path.join(REPO, file), 'utf8');
    const bad = text.match(/https:\/\/apps\.apple\.com\/[^\s"'`)<>]*[?&]ref=/g);
    assert.equal(bad, null, `${file} teaches ${bad?.[0]}`);
  }
});

test('write.md: holding a page and stopping the stage on VALIDATE_ROUTE_LITERAL both say to log the hold line, so finish does not refuse', async () => {
  const text = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const holdMeans = text.split('\n').find((l) => l.includes('**Hold the page** means'));
  assert.ok(holdMeans, 'write.md has no «Hold the page means» paragraph');
  assert.match(holdMeans, /log the page's hold line/);
  const route = text.split('\n').find((l) => l.startsWith('- `VALIDATE_ROUTE_LITERAL`'));
  assert.match(route, /log the stage's hold line/);
});

test('run.md §3 says finish waits for every due page, or one stage-level hold', async () => {
  const run = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  const finish = run.slice(run.indexOf('## 3. Finish'), run.indexOf('## 4. Report'));
  assert.match(finish, /every page the write line made due/);
  assert.match(finish, /forced: write open/);
});

// Example Books, 2026-11-29: three submitted pages made every run mark publish due and write a
// publish report and a run report that said nothing new.
test('run.md and publish.md: publish is due only when a pass can change something, and a pass or run that changed nothing writes no report', async () => {
  const run = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  const row = run.split('\n').find((l) => l.startsWith('| `publish` |')) ?? '';
  for (const part of ['an open PR', 'a merged page not yet verified', 'a live page not submitted', 'last checked 3 days ago or more', '`publish.index_check_days`']) {
    assert.ok(row.includes(part), `run.md publish row: ${part}`);
  }
  const report = run.slice(run.indexOf('## 4. Report'), run.indexOf('## Scheduling'));
  assert.match(report, /every due stage changed nothing/);
  assert.match(report, /`ничего не изменилось — отчёт не записан`[^.]*\. Call `finish` as usual, end with the head and write no report file/);
  const publish = await readFile(path.join(REPO, 'references', 'publish.md'), 'utf8');
  const end = publish.slice(publish.indexOf('## End'));
  assert.match(end, /A pass that moved no page, sent nothing and has nothing to propose or ask writes no report/);
  assert.match(end, /`ничего не изменилось — отчёт не записан` \(`nothing changed — no report written`\)/);
  assert.match(publish, /calls it only when a pass can change something \(`references\/run\.md` §2\)/);
  // What cannot move on every run is paced by the same interval, and a quiet pass in a run logs one line.
  for (const part of ['a live page no engine takes', 'a PR closed without merge is checked again', 'With Search Console not connected there is no index to check', '«следующая попытка отправить <date>»']) {
    assert.ok(row.includes(part), `run.md publish row: ${part}`);
  }
  assert.match(report, /`finish` puts it on the run line \(`- … · run · 2 мин · publish: проверено 3 · …`\), so the log gets one line/);
  assert.match(publish, /A refused ping \(any other answer\) is sent again only after `publish\.index_check_days`/);
  assert.match(end, /`<url> не отправлена в поиск: Search Console не подключён, IndexNow 403; пробую снова раз в 3 дн\.`/);
  assert.match(publish, /checks it again every `publish\.index_check_days` without asking again/);
});

// Example Books, 2026-11-29: profile.md asked for both links on every page and a page shipped
// without the App Store link. The first session writes them as next_step_links.
test('first-session.md writes next_step_links from question 3, and write.md lists the next_step_link check', async () => {
  const { example, text } = await configExample();
  // A web link carries ?ref=seo-<page-id>; the App Store link goes in bare, and conversions names its app.
  assert.ok(Array.isArray(example.next_step_links) && example.next_step_links.length >= 2);
  for (const link of example.next_step_links) {
    const store = /^https:\/\/apps\.apple\.com\/app\/id(\d+)$/.exec(link);
    if (store) assert.equal(store[1], example.conversions?.app_id, 'the App Store link\'s app is conversions.app_id');
    else assert.match(link, /^https:\/\/\S+\?ref=seo-<page-id>$/);
  }
  assert.ok(example.next_step_links.some((l) => l.startsWith('https://apps.apple.com/')), 'the example shows an App Store link');
  assert.equal(example.conversions.type, 'app_store');
  assert.match(text, /, `demand` and, when question 3 named them, `next_step_links`\. When one of them is an App Store link, add `conversions` as well\./);
  assert.match(text, /3\. Что он должен сделать дальше в продукте\?[^\n]*`next_step_links`/);
  assert.match(text, /, `demand` and, when question 3 named them, `next_step_links`\./);
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const checks = write.slice(write.indexOf('## 3. Draft'), write.indexOf('## 4. Gates'));
  assert.match(checks, /^- `next_step_link`: when `config\.json` lists `next_step_links`[^\n]*A page that lacks one fails/m);
});

// write.md §4 and rules.md: after the fixes, one more review on the same other model,
// two rounds at most, then the page holds. The template the reviewer gets says how.
test('the crosscheck template has a round-2 section: a verdict per earlier finding, new findings, the score, held or not', async () => {
  const text = await readFile(path.join(REPO, 'templates', 'crosscheck.md'), 'utf8');
  const start = text.indexOf('## round 2');
  assert.ok(start > 0, 'crosscheck.md has no «## round 2» section');
  const round2 = text.slice(start, text.indexOf('\n---\n', start));
  assert.match(round2, /the same model as round 1 gets the revised draft/);
  assert.match(round2, /There is no round 3/);
  const json = JSON.parse(round2.match(/```json\n([\s\S]*?)```/)[1].replace(/0-2/g, '0'));
  assert.equal(json.check, 'round-2');
  assert.deepEqual(Object.keys(json.earlier[0]), ['quote', 'triage', 'verdict', 'note']);
  assert.deepEqual(Object.keys(json.score), ['task', 'gain', 'sources', 'product']);
  assert.ok(Array.isArray(json.findings) && 'holds' in json);
  assert.match(round2, /`holds`:\*\* `true` when the score is below 6 of 8, any part scores 0, or a `high` finding is not fixed/);
  assert.match(text.slice(text.indexOf('## Triage')), /round 2 goes to the same model with this triage[^.]*under «Round 2»/);
});

test('nextjs-app.md says the blog folder may sit under one [segment] or (group), what changes under [locale], and that the segment\'s own files stay refused', async () => {
  const text = await readFile(path.join(REPO, 'references', 'surfaces', 'nextjs-app.md'), 'utf8');
  const bullet = text.split('\n').find((l) => l.startsWith('- **The blog inside the segment or group instead**')) ?? '';
  assert.match(bullet, /`app\/\[locale\]\/blog\/`, `app\/\(site\)\/blog\/`/);
  assert.match(bullet, /set `BLOG_PATH` to the page locale's path/);
  assert.match(bullet, /add one `\.\.\/` to the import in `posts\.ts`/);
  // The path the bullet gives is the scaffold's own import, one folder deeper.
  const posts = await readFile(path.join(REPO, 'templates', 'scaffolds', 'nextjs-app', 'app', 'blog', '_lib', 'posts.ts'), 'utf8');
  const scaffoldImport = /import\(`((?:\.\.\/)+)content\/blog\/\$\{slug\}\.mdx`\)/.exec(posts);
  assert.ok(scaffoldImport, 'posts.ts no longer imports content/blog/${slug}.mdx by a relative path');
  assert.ok(bullet.includes(`\`../${scaffoldImport[1]}content/blog/\${slug}.mdx\` from \`app/[locale]/blog/_lib/\``), bullet);
  assert.match(bullet, /`app\/\[locale\]\/page\.tsx` is still refused/);
});

// The owner reads one merge verb. «слить» reads as "leak" or "drain"
// to a lay reader; product decision: «смержить / смержен / merge».
test('no Russian surface uses «слить» for a merge: docs, templates, scripts and the review page say «смержить» or merge', async () => {
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!['node_modules', '.git', 'tests'].includes(e.name)) await walk(rel);
      } else if (/\.(md|mjs|html|json)$/.test(e.name)) files.push(rel);
    }
  };
  await walk('.');
  assert.ok(files.includes(path.join('templates', 'review-page.html')) && files.includes(path.join('scripts', 'publish.mjs')), 'the scan sees the templates and the scripts');
  const BANNED = /(^|[^а-яё])(слить|слито|слита|слиты|слит ли|слитый|слитая|слитое|сливаешь|сливает|сливать|слей|слил|слила|слили)([^а-яё]|$)/i;
  for (const f of files) {
    const text = await readFile(path.join(REPO, f), 'utf8');
    const line = text.split('\n').find((l) => BANNED.test(l));
    assert.equal(line, undefined, `${f} uses «слить» for a merge: ${line}`);
  }
  // The scan can fail: the old review-page lede would trip it.
  assert.ok(BANNED.test('Публикуешь ты сам: сливаешь PR.'));
});

// After the owner's «ок» the agent merges (scripts/pr.mjs mergeApproved),
// so no owner-facing surface asks the owner to merge, and the PR body says what «ок» does.
test('no owner-facing surface tells the owner to merge: the agent merges after their «ок»', async () => {
  const files = ['SKILL.md', 'README.md', 'README.ru.md'];
  const walk = async (dir, ext) => {
    for (const e of await readdir(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) await walk(rel, ext);
      else if (ext.test(e.name)) files.push(rel);
    }
  };
  await walk('references', /\.md$/);
  await walk('templates', /\.(md|html)$/);
  await walk('scripts', /\.mjs$/);
  assert.ok(files.includes(path.join('templates', 'pr-body.ru.md')) && files.includes(path.join('scripts', 'publish.mjs')), 'the scan sees the templates and the scripts');
  // «смержи», «смержите», «смержишь», and the old README promise of the owner's button.
  const BANNED = /(^|[^а-яё])(смержи|смержите|смержишь|смерживай)([^а-яё]|$)|нажм[её]шь merge|твоей кнопкой/i;
  for (const f of files) {
    const line = (await readFile(path.join(REPO, f), 'utf8')).split('\n').find((l) => BANNED.test(l));
    assert.equal(line, undefined, `${f} tells the owner to merge: ${line}`);
  }
  // The scan can fail: the old template example and the old README line trip it.
  assert.ok(BANNED.test('например: сначала смержи #199, без него'));
  assert.ok(BANNED.test('Не мержит и не деплоит. Merge остаётся твоей кнопкой.'));
  const en = await readFile(path.join(REPO, 'templates', 'pr-body.en.md'), 'utf8');
  assert.doesNotMatch(en, /before you merge|merge #\d+ first/i, 'pr-body.en.md tells the owner to merge');
  // The basic PR merges after the owner's «ок» too (product decision, 2026-11-30): its body and basic.md.
  for (const [lang, first, ok] of [['ru', '**Перед merge:**', '- **Правки подходят:** напиши «ок» в PR, и я смержу его сам, когда пройдут проверки.'], ['en', '**Before the merge:**', '- **The fixes look right:** write “ok” in the PR, and I merge it myself once its checks pass.']]) {
    const body = await readFile(path.join(REPO, 'templates', `pr-body-basic.${lang}.md`), 'utf8');
    assert.ok(body.startsWith(first), `pr-body-basic.${lang}.md opens with ${first}`);
    assert.ok(body.includes(ok), `pr-body-basic.${lang}.md lacks the OK answer`);
    assert.doesNotMatch(body, /\*\*Merge pull request:\*\*|before you merge/i, `pr-body-basic.${lang}.md tells the owner to merge`);
  }
  // basic.json holds the basic PR's OK: a scheduled session may not write it.
  const profile = JSON.parse(await readFile(path.join(REPO, 'templates', 'settings.seo-run.json'), 'utf8'));
  assert.ok(profile.permissions.deny.includes('Edit(/__WORKSPACE__/basic.json)'), 'the profile lets a run edit basic.json');
  const basicMd = await readFile(path.join(REPO, 'references', 'basic.md'), 'utf8');
  assert.doesNotMatch(basicMd, /the user merges|\(merge the PR,/, 'basic.md says the owner merges');
  for (const part of ['pr.mjs record --site <host> --basic --pr <PR url> --url <page URL>', 'publish.mjs --site <host> --basic', 'напиши «ок» в PR — я смержу сам', '`"merge_by": "owner"`']) {
    assert.ok(basicMd.includes(part), `basic.md lacks ${part}`);
  }
  // The head's ask is the OK, in the owner's words, and the agent merges.
  for (const f of ['SKILL.md', path.join('references', 'write.md')]) {
    assert.ok((await readFile(path.join(REPO, f), 'utf8')).includes('напиши «ок» в PR — я смержу сам'), `${f} lacks the OK ask`);
  }
  const run = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  assert.match(run, /\| the weekly cap, open PRs waiting \| прочитай PR, которые ждут, и напиши в каждом «ок» или что поправить: #12, #14 \|/);
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  // approve runs only on the owner's own words in the session; GitHub refuses a self-approval.
  assert.match(write, /pr\.mjs approve --site <host> --page <page-id>/);
  assert.match(write, /only when the owner says it in this session, in their own words/);
  assert.match(write, /GitHub does not let anyone approve their own PR/);
  // merge_by owner keeps the owner's button and the old answer.
  assert.match(write, /`"merge_by": "owner"`[^\n]*«\*\*Merge pull request:\*\* публикуем/);
  const publish = await readFile(path.join(REPO, 'references', 'publish.md'), 'utf8');
  for (const part of ['### Merge after the OK', '--match-head-commit', '`merged_by: "agent"`', '`merge_sha`', '`merge_hold`', '«Пока не мержи»', 'start` and `open`']) assert.ok(publish.includes(part), `publish.md lacks ${part}`);
  const html = await readFile(path.join(REPO, 'templates', 'review-page.html'), 'utf8');
  assert.match(html, /напишешь «ок» в её PR/);
  assert.match(html, /смержу их сам/);
  const changelog = (await readFile(path.join(REPO, 'CHANGELOG.md'), 'utf8')).split('\n## ')[1];
  assert.match(changelog, /\*\*The agent merges after the owner's OK\.\*\*/);
});

// A page claimed a format and a platform the product did not have. Every claim
// is checked against its primary source before the PR, and the PR body says so.
test('«facts checked» is a hard gate before the PR: write.md runs the pass, rules.md lists it, the crosscheck file records it, the PR body names it', async () => {
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const gates = write.slice(write.indexOf('## 4. Gates'), write.indexOf('## 5. The PR'));
  assert.match(gates, /- \*\*Facts checked before the PR\.\*\*/);
  for (const part of ['formats, prices, plans, features, platforms', "the product's own sources: its repo, its store listing, its site", 'a primary source the page cites', '`holds`, `fix` or `cut`', 'cut it or reword it to what the source says', '«Fact pass»']) {
    assert.ok(gates.includes(part), `write.md §4 fact pass lacks ${part}`);
  }
  const rules = await readFile(path.join(REPO, 'references', 'rules.md'), 'utf8');
  const row = rules.split('\n').find((l) => l.startsWith('| Facts checked'));
  assert.ok(row, 'rules.md gates table has no «Facts checked» row');
  assert.match(row, /\| hard \|/);
  // It sits beside the other-model review, before the PR.
  const table = rules.slice(rules.indexOf('## Gates before a PR'));
  assert.ok(table.indexOf('| Facts checked') > table.indexOf('| Reviewed by another model'), 'the fact gate sits after the review row');
  const crosscheck = await readFile(path.join(REPO, 'templates', 'crosscheck.md'), 'utf8');
  assert.match(crosscheck, /^## Fact pass \(the writer's session, before the PR\)$/m);
  assert.match(crosscheck, /<claim> — holds\|fix\|cut — <source URL or file>/);
  for (const [lang, line] of [['ru', '- **Проверки:** я сверил факты о продукте с <репозиторием, страницей в сторе, сайтом>, а внешние факты с первоисточниками, на которые ссылается страница: <N> подтвердились, <K> исправил, <L> убрал.'], ['en', '- **Checks:** I checked the claims about the product against <the repo, the store listing, the site> and the outside claims against the primary sources the page cites: <N> held, <K> fixed, <L> cut.']]) {
    const body = await readFile(path.join(REPO, 'templates', `pr-body.${lang}.md`), 'utf8');
    assert.ok(body.includes(line), `pr-body.${lang}.md lacks the checks line`);
  }
});

// What a lab participant reads in a page PR (H1-B, H2, H3, M10): the answers are true,
// the preview is there without plumbing, and both models are named as people say them.
test('the page PR templates say what each answer does, show the preview, allow a first line before merge, and name both models', async () => {
  for (const [lang, words] of [
    ['ru', { first: ['**Перед merge:**', '**Пока не мержи.**'], preview: ['**Так страницу покажет Google**', '**Первый абзац:**', 'ссылки на превью нет: страница появится на'], models: ['**Проверила другая модель:**', 'Писала'], score: 'задача <0–2> · новое <0–2>', answers: ['**Страница нравится:** напиши «ок»: следующий запуск смержит PR и отправит страницу в поиск после деплоя.', '**Комментарий в PR:**', 'следующий запуск поправит страницу в этом же PR и ответит здесь', '**Close pull request:**', 'причину я возьму из твоего последнего комментария'] }],
    ['en', { first: ['**Before the merge:**', '**Do not merge yet.**'], preview: ['**How Google will show it**', '**Opening:**', 'no preview link: the page appears at'], models: ['**Checked by another model:**', 'Written by'], score: 'task <0–2> · new <0–2>', answers: ['**You like the page:** write “ok”: the next run merges the PR and submits the page to search engines after the deploy.', '**Comment on the PR:**', 'the next run edits the page in this same PR and answers here', '**Close pull request:**', 'I take the reason from your last comment'] }],
  ]) {
    const body = await readFile(path.join(REPO, 'templates', `pr-body.${lang}.md`), 'utf8');
    for (const w of [...words.first, ...words.preview, ...words.models, words.score, ...words.answers]) assert.ok(body.includes(w), `pr-body.${lang}.md lacks ${w}`);
    assert.ok(body.startsWith(words.first[0]), `pr-body.${lang}.md does not open with the optional first line`);
    assert.doesNotMatch(body, /briefs\/|worktrees\/|127\.0\.0\.1|localhost|merge = /, `pr-body.${lang}.md shows workspace plumbing or the old answer codes`);
    assert.doesNotMatch(body, /рубрика|rubric/i, `pr-body.${lang}.md names the score by its internal name`);
  }
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  assert.match(write, /«Пока не мержи», the answers block at the end is replaced by one line, «Ответ пока не нужен\.»/);
  assert.match(write, /### A revision from PR comments/);
  assert.match(write, /pr\.mjs reply --site <host> --page <page-id>/);
  // A basic PR's comment line is true too: no scheduled run reads its comments.
  const basic = await readFile(path.join(REPO, 'templates', 'pr-body-basic.ru.md'), 'utf8');
  assert.match(basic, /По расписанию я комментарии к этому PR не читаю: запуск только напомнит о них в отчёте/);
  assert.match(basic, /Open Graph/);
  assert.match(basic, /canonical/);
});

// M4, M13, H4: the run report a participant opens, and what a held stage says.
test('run.md links the run-report templates; they carry a human date, «Что сделано» and the closing line; the head never names a refused command', async () => {
  const run = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  assert.match(run, /templates\/run-report\.<ui_locale>\.md/);
  assert.match(run, /Остальным этапам сегодня нечего делать\./);
  assert.match(run, /never the command, and never how a step went around anything/);
  assert.match(run, /открой сессию с агентом и скажи «почини запуск по расписанию»/);
  for (const [lang, done, closing, h1] of [['ru', '## Что сделано', 'Остальным этапам сегодня нечего делать.', /^# <host> · запуск <дата словами>, <ЧЧ:ММ> UTC$/m], ['en', '## What was done', 'The other stages had nothing to do today.', /^# <host> · run of <date in words>, <HH:MM> UTC$/m]]) {
    const text = await readFile(path.join(REPO, 'templates', `run-report.${lang}.md`), 'utf8');
    assert.match(text, h1);
    assert.ok(text.includes(done) && text.trim().endsWith(closing), `run-report.${lang}.md`);
    assert.doesNotMatch(text, /run id|<id>|<run/i, `run-report.${lang}.md puts the run id in the text`);
  }
  const skill = await readFile(path.join(REPO, 'SKILL.md'), 'utf8');
  assert.match(skill, /\*\*Что произошло:\*\* …\n\n\*\*Что предлагаю:\*\* …[^\n]*\n\n\*\*Что нужно от тебя:\*\*/);
  assert.match(skill, /scripts\/lib\/dates\.mjs/);
});

// M12, M10, M11: the strategy and brief a participant reads say things in their words.
test('the strategy template defines a cluster, asks «Ведёт в продукт?», gives the demand source; the brief names both models and the axis «новое»', async () => {
  for (const [lang, words, banned] of [
    ['ru', ['Кластер — группа запросов', '| Ведёт в продукт? |', '<да / нет, зарабатывает доверие>', '«30 в месяц, DataForSEO»', 'ссылка на продукт несёт метку страницы'], /\| Линия \||`ref`|<YYYY-MM-DD>/],
    ['en', ['A cluster is a group of queries', '| Leads to the product? |', '<yes / no, earns trust>', '«30 a month, DataForSEO»', 'the link to the product carries the page\'s tag'], /\| Lane \||`ref`|<YYYY-MM-DD>/],
  ]) {
    const text = await readFile(path.join(REPO, 'templates', `STRATEGY.${lang}.md`), 'utf8');
    for (const w of words) assert.ok(text.includes(w), `STRATEGY.${lang}.md lacks ${w}`);
    assert.doesNotMatch(text, banned, `STRATEGY.${lang}.md shows an internal field`);
    // The cluster is defined before the table that lists clusters.
    assert.ok(text.indexOf(words[0]) < text.indexOf('| # |'), `STRATEGY.${lang}.md defines the cluster after the table`);
  }
  for (const [lang, axis, by] of [['ru', 'новое <0–2>', 'Писала: <модель по имени'], ['en', 'new <0–2>', 'Written by: <the model by name']]) {
    const brief = await readFile(path.join(REPO, 'templates', `brief.${lang}.md`), 'utf8');
    assert.ok(brief.includes(axis) && brief.includes(by), `brief.${lang}.md`);
    assert.doesNotMatch(brief, /model id|id модели|Rubric|Рубрика/);
  }
});

// Review round, 2026-11-30: the docs say what the scripts now enforce. approve names the head
// the owner was shown and their words; a run exports SEO_MACHINE_UNATTENDED; «да» and «можно»
// are no OK; a comment's OK needs a push before it; a reply drops the OK.
test('the docs pin approve --head/--said, SEO_MACHINE_UNATTENDED in the wrapper and the profile, and the OK rules publish applies', async () => {
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  assert.ok(write.includes('pr.mjs approve --site <host> --page <page-id> --head <sha> --said "<the owner\'s words>"'), 'write.md lacks approve --head/--said');
  assert.match(write, /show the owner the PR and its head as 7 characters/);
  assert.match(write, /A `reply` drops the OK too/);
  const skill = await readFile(path.join(REPO, 'SKILL.md'), 'utf8');
  assert.match(skill, /pr\.mjs approve --head <sha> --said/);
  const basic = await readFile(path.join(REPO, 'references', 'basic.md'), 'utf8');
  assert.ok(basic.includes('pr.mjs approve --site <host> --basic --head <sha> --said'), 'basic.md lacks approve --head');

  const run = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  const wrapper = [...run.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes('claude -p'));
  assert.ok(wrapper.includes('export SEO_MACHINE_UNATTENDED=1'), 'the claude -p wrapper does not mark the run unattended');
  const codex = [...run.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes('codex exec'));
  assert.ok(codex.includes('SEO_MACHINE_UNATTENDED=1 codex exec'), 'the Codex wrapper does not mark the run unattended');
  assert.match(run, /`note merge_by — /);
  const profile = JSON.parse(await readFile(path.join(REPO, 'templates', 'settings.seo-run.json'), 'utf8'));
  assert.equal(profile.env?.SEO_MACHINE_UNATTENDED, '1', 'the profile does not set SEO_MACHINE_UNATTENDED');
  assert.ok(profile.permissions.deny.includes('Bash(node __SKILL_DIR__/scripts/pr.mjs approve*)'), 'the deny line stays as the second layer');
  assert.ok(profile.permissions.deny.includes('Bash(node __SKILL_DIR__/scripts/track.mjs *--setup-app-store*)'), 'the profile lets a run start the App Store report');
  assert.ok(profile.permissions.deny.includes('Read(//**/*.p8)'), 'the profile lets a run read an App Store Connect key file');

  const publish = await readFile(path.join(REPO, 'references', 'publish.md'), 'utf8');
  const okList = publish.slice(publish.indexOf("The owner's OK ("), publish.indexOf('asks for no revision', publish.indexOf("The owner's OK (")));
  assert.ok(okList.length > 0, 'publish.md lists no OK words');
  assert.doesNotMatch(okList, /«да»|«можно»,/, 'publish.md still lists «да» or «можно» as an OK');
  for (const part of ['`pushed_at`', 'A «Request changes» review is a request even with no text', 'a line comment never carries an OK', 'It merges only on a thread it read whole', '(not a fork)', '`BLOCKED`', 'at least 10 minutes old', 'A PR closed without merge drops the OK']) {
    assert.ok(publish.includes(part), `publish.md lacks ${part}`);
  }
  const states = await readFile(path.join(REPO, 'references', 'states.md'), 'utf8');
  assert.match(states, /ждёт твоего «ок»: PR #12/);
});

// Product decision, 2026-11-30: the method from one pilot product. The pain and interest map runs in every strategy,
// the first session included; formats come between the map and the pages; every page has its
// own research. The templates feed the checks, so they are pinned to the parsers that read them.
test('the pain and interest map is mandatory in the first session, before demand, and web research is free tools first', async () => {
  const first = await readFile(path.join(REPO, 'references', 'first-session.md'), 'utf8');
  const stop2 = first.slice(first.indexOf('## Stop 2'), first.indexOf('## Stop 3'));
  assert.match(stop2, /map → demand → formats → `STRATEGY\.md` → marks/);
  assert.ok(stop2.indexOf('The pain and interest map') < stop2.indexOf('research --quick'), 'the map comes after demand in Stop 2');
  assert.match(stop2, /research\.mjs check-map --site <host>/);
  assert.match(first, /Strategy is about half an hour of your work, longer on a big niche or without parallel agents/);
  assert.match(first, /«Дальше я около получаса исследую/);
  assert.doesNotMatch(first, /60–90|час-полтора/);
  const skillMd = await readFile(path.join(REPO, 'SKILL.md'), 'utf8');
  assert.match(skillMd, /about half an hour of agent work, longer on a big niche or without parallel agents/);
  assert.match(skillMd, /the owner answers the interview and can leave, and you call them back for the marks/);
  assert.match(first, /The user answers the interview and may leave/);
  for (const lang of ['ru', 'en']) {
    const interview = await readFile(path.join(REPO, 'templates', `interview.${lang}.md`), 'utf8');
    assert.match(interview, lang === 'ru' ? /Где твои читатели говорят[\s\S]*письма из поддержки/ : /Where do your readers talk[\s\S]*support mail/, `interview.${lang}.md`);
  }
  const research = await readFile(path.join(REPO, 'references', 'research.md'), 'utf8');
  assert.match(research, /Every strategy starts from the same series, the first session included/);
  assert.match(research, /\*\*Web research is free tools first\.\*\*[^\n]*never assume it/);
  assert.match(research, /A map younger than 90 days is reused/);
  const skill = await readFile(path.join(REPO, 'SKILL.md'), 'utf8');
  assert.match(skill, /The stage order[^\n]*pain and interest map[^\n]*→ formats[^\n]*→ each page researched on its own → the brief → the page/);
});

test('the pain map templates carry the headings the map check reads', async () => {
  const { sectionOf, unreliableNumbers } = await import('../scripts/lib/pain-map.mjs');
  for (const [lang, quotes, reliable] of [['ru', 'их словами', 'цифры, которые выдерживают проверку'], ['en', 'in their own words', 'numbers that survive a second look']]) {
    const text = await readFile(path.join(REPO, 'templates', `pain-map.${lang}.md`), 'utf8');
    assert.notEqual(sectionOf(text, (h) => h === quotes), null, `pain-map.${lang}.md lacks ${quotes}`);
    assert.notEqual(sectionOf(text, (h) => h === reliable), null, `pain-map.${lang}.md lacks ${reliable}`);
    assert.notEqual(unreliableNumbers(text), null, `pain-map.${lang}.md lacks the «do not hold» section`);
  }
});

test('both STRATEGY templates put the formats table first, with its columns, and every cluster row names a format; the strategy check reads them', async () => {
  const { formatsOf, clustersOf } = await import('../scripts/lib/strategy.mjs');
  for (const [lang, head, clusterHead] of [
    ['ru', '| # | Формат | Какую боль решает | Что уникального | Артефакт | Ведёт в продукт? | Спрос | Решение |', '| # | Кластер | Формат |'],
    ['en', '| # | Format | Pain it answers | What is unique | Artefact | Leads to the product? | Demand | Decision |', '| # | Cluster | Format |'],
  ]) {
    const text = await readFile(path.join(REPO, 'templates', `STRATEGY.${lang}.md`), 'utf8');
    assert.ok(text.includes(head), `STRATEGY.${lang}.md lacks the formats table`);
    assert.ok(text.indexOf(head) < text.indexOf(clusterHead), `STRATEGY.${lang}.md puts the clusters before the formats`);
    const formats = formatsOf(text);
    assert.equal(formats?.length, 1, `STRATEGY.${lang}.md: the check reads no formats row`);
    assert.ok(formats[0].pain && formats[0].unique, `STRATEGY.${lang}.md: the check reads no pain or «unique» column`);
    assert.ok(formats[0].artefact, `STRATEGY.${lang}.md: the check reads no artefact column`);
    assert.notEqual(clustersOf(text)?.[0]?.format, null, `STRATEGY.${lang}.md: the check reads no format column in the clusters`);
    assert.match(text, lang === 'ru' ? /28 дней; если Google её за это время не проиндексировал, следующую страницу этого формата я не пишу/ : /28 days; if Google has not indexed it by then, I write no next page of that format/);
  }
  const { planLineFormat } = await import('../scripts/lib/strategy.mjs');
  for (const lang of ['ru', 'en']) {
    const plan = await readFile(path.join(REPO, 'templates', `plan.${lang}.md`), 'utf8');
    const idea = plan.split('\n').find((l) => l.startsWith('- [ ]'));
    assert.notEqual(planLineFormat(idea), null, `plan.${lang}.md: the run reads no format on the idea line`);
    assert.match(plan, /^### (Формат|Format) /m, `plan.${lang}.md does not group ideas by format`);
  }
});

test('the per-format gate is worded the same in strategy.md, run.md and the run report templates', async () => {
  const strategy = await readFile(path.join(REPO, 'references', 'strategy.md'), 'utf8');
  assert.match(strategy, /\*\*The per-format gate\.\*\* When the first page of a format has been live 28 days and URL Inspection still says it is not indexed[^\n]*the next page of that format holds, and other formats go on/);
  assert.match(strategy, /With no inspection to go by, the gate does not block, and the note says the check is missing/);
  assert.match(strategy, /Only the first page counts: a later page of the format indexed does not open the gate/);
  assert.match(strategy, /taken before day 28 − `publish\.index_check_days` of the page's life is too early/);
  assert.match(strategy, /- the artefact on the page[^\n]*the «Артефакт» \/ "Artefact" column, or «нет» \/ "none"/);
  assert.match(strategy, /A cluster's «Формат» cell may name two formats \(«1, 2»\)/);
  assert.match(strategy, /strategy\.mjs check --site <host>/);
  assert.match(strategy, /## A strategy from before formats/);
  const run = await readFile(path.join(REPO, 'references', 'run.md'), 'utf8');
  for (const note of ['`note format — …`', '`note strategy — …`', '`note pain-map — …`']) assert.ok(run.includes(note), `run.md does not explain ${note}`);
  assert.match(run, /the last index check of that page was taken too early to judge the 28 days/);
  for (const [lang, line] of [['ru', '- **Формат «<название>»:**'], ['en', '- **Format “<name>”:**']]) {
    assert.ok((await readFile(path.join(REPO, 'templates', `run-report.${lang}.md`), 'utf8')).includes(line), `run-report.${lang}.md has no format line`);
  }
  const rules = await readFile(path.join(REPO, 'references', 'rules.md'), 'utf8');
  assert.match(rules.slice(rules.indexOf('## Freshness')), /\*\*Living pages\*\*/);
});

test('both brief templates carry the page research sections the validator reads', async () => {
  const { checkBriefResearch, isResearchBrief } = await import('../scripts/lib/brief-research.mjs');
  for (const [lang, words] of [
    ['ru', ['**Формат:**', '**Артефакт:**', '## Ресёрч страницы', '| Уровень |', '## Цифры, которые не берём', '## Артефакт', 'символов вместе с хвостом сайта (`title_suffix` в `surface.md`), 30–60', '`evidence/<page-id>.md`']],
    ['en', ['**Format:**', '**Artefact:**', '## Page research', '| Level |', '## Numbers we do not use', '## Artefact', 'characters with the site title suffix (`title_suffix` in `surface.md`), 30–60', '`evidence/<page-id>.md`']],
  ]) {
    const brief = await readFile(path.join(REPO, 'templates', `brief.${lang}.md`), 'utf8');
    for (const w of words) assert.ok(brief.includes(w), `brief.${lang}.md lacks ${w}`);
    assert.ok(isResearchBrief(brief), `brief.${lang}.md is not read as a research brief`);
    // The unfilled template fails on its placeholders only, never on a section the validator cannot find.
    const { reason } = checkBriefResearch({ brief, pageText: '' });
    assert.match(reason, /lists 0 opened sources/, `brief.${lang}.md: ${reason}`);
    assert.match(reason, /section designs the artefact in 0 real lines/, `brief.${lang}.md: the instruction under «Артефакт» counts as the design: ${reason}`);
    assert.doesNotMatch(reason, /has no «Ресёрч|no claim ledger|no «Уровень»|has no «Артефакт» \/ «Artefact» section/, `brief.${lang}.md: ${reason}`);
    assert.match(brief.slice(brief.indexOf(lang === 'ru' ? '## Артефакт' : '## Artefact')), /^<!--[^]*?-->/m, `brief.${lang}.md: the instruction under «Артефакт» is no HTML comment`);
  }
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  assert.match(write, /## 2\. Research the page, then brief\n\n### Research the page/);
  assert.match(write, /Read the top 5 results\*\* for this page's main query in full/);
  assert.match(write, /- `brief_research`: /);
  assert.match(write, /When `STRATEGY\.md` has a formats table, every new page needs a brief whose header names one of its formats/);
  assert.match(write, /`PR_BRIEF_MISSING`, `PR_BRIEF_NO_FORMAT` or `PR_BRIEF_UNKNOWN_FORMAT`/);
  assert.match(write, /a row at the level «продукт» \/ "product" needs `evidence\/<page-id>\.md`/);
  const improve = await readFile(path.join(REPO, 'references', 'improve.md'), 'utf8');
  assert.match(improve, /Live and indexed pages whose `pages\.json` row names a format/);
});

test('the map check\'s thresholds are worded in research.md and the pain map templates say where a quote\'s link goes', async () => {
  const research = await readFile(path.join(REPO, 'references', 'research.md'), 'utf8');
  assert.match(research, /fewer than 10 distinct source URLs across the threads/);
  assert.match(research, /fewer than 8 verbatim quotes with a URL from at least 5 distinct sources/);
  assert.match(research, /a quote whose URL no thread file has/);
  assert.match(research, /no «Цифры, которые выдерживают проверку» section or no number line in it/);
  for (const [lang, where] of [['ru', /ссылка в той же строке, что и цитата/], ['en', /the link on the quote's line/]]) {
    const text = await readFile(path.join(REPO, 'templates', `pain-map.${lang}.md`), 'utf8');
    assert.match(text, where, `pain-map.${lang}.md does not say where the link goes`);
  }
});

test('strategy.md lists every column of the template\'s formats table, the artefact included', async () => {
  const strategy = await readFile(path.join(REPO, 'references', 'strategy.md'), 'utf8');
  const line = strategy.split('\n').find((l) => l.startsWith('- **Форматы:**'));
  assert.ok(line, 'strategy.md has no «Форматы» line in the decision block');
  for (const lang of ['ru', 'en']) {
    const template = await readFile(path.join(REPO, 'templates', `STRATEGY.${lang}.md`), 'utf8');
    const header = template.split('\n').find((l) => /^\| # \| (Формат|Format) \|/.test(l));
    for (const cell of header.split('|').map((c) => c.trim()).filter((c) => c && c !== '#')) {
      assert.ok(line.toLowerCase().includes(cell.toLowerCase()), `strategy.md's formats columns lack «${cell}» (STRATEGY.${lang}.md)`);
    }
  }
});

test('strategy.md and research.md say how the marks and the quotes are read', async () => {
  const strategy = await readFile(path.join(REPO, 'references', 'strategy.md'), 'utf8');
  assert.match(strategy, /a «Решение» \/ "Decision" cell in either table is empty \(not marked yet\) or «да», «нет», «позже»/);
  const research = await readFile(path.join(REPO, 'references', 'research.md'), 'utf8');
  assert.match(research, /a quote whose first eight words are not in a thread file that has its URL/);
  assert.match(research, /two words of five letters or more from the item's bold head/);
  assert.match(research, /It asks only for rows that already have a cluster, so run it after clustering/);
});

test('the content system on a hosted platform is in every doc that routes a page, with the commands the scripts take', async () => {
  const read = (f) => readFile(path.join(REPO, f), 'utf8');
  const write = await read('references/write.md');
  assert.match(write, /\n### A site with no repo\n/);
  for (const command of [
    'node <skill-dir>/scripts/validate-page.mjs --site <host> --file drafts/<page-id>.md',
    'node <skill-dir>/scripts/paste.mjs --site <host> --file drafts/<page-id>.md',
    'node <skill-dir>/scripts/pr.mjs approve --site <host> --page <page-id> --head <pack version> --said "<the owner\'s words>"',
    'node <skill-dir>/scripts/publish.mjs --site <host> --hosted <page-id> --url <page URL>',
  ]) assert.ok(write.includes(command), `write.md lacks ${command}`);
  assert.match(write, /Shopify Admin API[^.]*not built/);
  const packLine = /`(- \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · write · [^`]*пакет для вставки[^`]*)`/.exec(write)?.[1];
  assert.ok(packLine, 'write.md shows the pack log line');
  const [entry] = parseLog(packLine);
  assert.equal(closesWrite(entry.message), true);
  assert.equal(weeklyWrites([entry], new Date(0)), 1);

  const first = await read('references/first-session.md');
  assert.match(first, /usually starts with basic optimization; the content system is open to it too/);
  assert.match(first, /paste pack/);
  assert.match(first, /`paste_path`/);
  assert.match(await read('references/run.md'), /note paste — /);
  assert.match(await read('references/publish.md'), /\n## A site with no repo\n/);
  assert.match(await read('SKILL.md'), /scripts\/paste\.mjs/);
  assert.match(await read('README.md'), /as a paste pack/);
  assert.match(await read('README.ru.md'), /пакетом для вставки/);
  const strategy = await read('references/strategy.md');
  assert.match(strategy, /one self-contained HTML block \(script and style inline, no outside requests\)/);
  assert.match(strategy, /a static version/);
});

// An unfilled scaffold placeholder shipped as a live link; open refuses it, and write.md says what to do.
test('write.md\'s error table has PR_PLACEHOLDER with the recipes that replace the placeholders', async () => {
  const write = await readFile(path.join(REPO, 'references', 'write.md'), 'utf8');
  const row = write.split('\n').find((l) => l.startsWith('| `PR_PLACEHOLDER` |'));
  assert.ok(row, 'write.md has no PR_PLACEHOLDER row');
  assert.match(row, /references\/surfaces\/nextjs-app\.md/);
  assert.match(row, /«Replace the placeholders»/);
});

// detect leaves a confirmed surface.md alone, so the title suffix reaches it only by the agent's hand.
test('both surface recipes say to add title_suffix to a confirmed surface.md by hand', async () => {
  for (const name of ['nextjs-app', 'static-html']) {
    const recipe = await readFile(path.join(REPO, 'references', 'surfaces', `${name}.md`), 'utf8');
    assert.match(recipe, /`status: confirmed` is the user's, so `detect` leaves it alone and writes the line only into `surface\.inferred\.md`: add the `title_suffix` line to the confirmed file yourself/, name);
  }
});

// The matcher catches a copied claim, never a paraphrase: research.md says so, so nobody reads a pass as proof.
test('research.md names the unreliable-number matcher\'s trade-off and its number-only fallback', async () => {
  const research = await readFile(path.join(REPO, 'references', 'research.md'), 'utf8');
  assert.match(research, /a restatement that keeps the number but drops one of the two claim words passes too/);
  assert.match(research, /a head that is only the number takes the words of the whole item, its source left out/);
});

test('agents.md describes the checks the code makes: ten rows, the same bots, the same limits, every agent flag', async () => {
  const doc = await readFile(path.join(REPO, 'references', 'agents.md'), 'utf8');
  const table = doc.split('\n## ').find((s) => s.startsWith('The ten checks\n'));
  const rows = table.split('\n').filter((l) => /^\| \d+ \|/.test(l));
  assert.deepEqual(rows.map((l) => Number(l.split('|')[1])), CHECK_IDS.map((_, i) => i + 1));
  assert.equal(rows.length, 10);
  for (const bot of AGENT_BOTS) assert.ok(rows[0].includes(bot), `check 1 does not name ${bot}`);
  const thousands = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ',');
  assert.ok(rows[1].includes(`under ${MIN_TEXT} characters`));
  assert.ok(rows[3].includes(thousands(READ_LIMIT)));
  for (const n of [READ_SOFT, ...READ_NEAR]) assert.ok(doc.includes(thousands(n)), thousands(n));
  const usage = (await readFile(path.join(REPO, 'scripts', 'audit.mjs'), 'utf8')).match(/^const USAGE = '(.*)';$/m)[1];
  for (const flag of ['--agents-only', '--no-agents', '--compare']) {
    assert.ok(usage.includes(flag), `the usage line has no ${flag}`);
    assert.ok(doc.includes(`audit.mjs --site <host> ${flag}`), `agents.md shows no command with ${flag}`);
  }
});

test('nobody acts on the agent prompts or sends addresses out without the owner', async () => {
  const read = (name) => readFile(path.join(REPO, 'references', name), 'utf8');
  const run = (await read('run.md')).split('\n').find((l) => l.startsWith('| `audit` |'));
  assert.match(run, /A run never acts on them and never passes `--compare`/);
  const agents = await read('agents.md');
  assert.match(agents, /A scheduled run never acts on them/);
  assert.match(agents, /\*\*Ask the owner first\.\*\* The service belongs to Evil Martians and records every address it scans/);
  assert.match(agents, /\| 1, 9 \| the basic PR may change robots\.txt, \*\*after asking the owner\*\*/);
});
