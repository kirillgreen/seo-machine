#!/usr/bin/env node
// Paired skill evals for seo-machine: each scenario runs twice through
// `claude -p` on the same model, once with the skill and once without, in a fresh
// copy of its fixture, then gets graded (scripts first, a judge on another model
// for the rest). Usage and what each scenario checks: evals/README.md.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { fileFor } from './harness/fake-net.mjs';
import { gradeRun } from './lib/grade.mjs';
import { children, killAll, track } from './lib/procs.mjs';
import { fillTemplate, manifest, materialise, snapshotBefore } from './lib/setup.mjs';
import { parseTranscript } from './lib/transcript.mjs';

export { children };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const FAKE_NET = path.join(HERE, 'harness', 'fake-net.mjs');
const ARMS = ['with_skill', 'without_skill'];
const SKILL_PARTS = ['SKILL.md', 'references', 'scripts', 'templates', 'package.json', 'LICENSE'];
const RUN_TIMEOUT_MS = 25 * 60 * 1000;
const KILL_GRACE_MS = 10 * 1000;
const DEFAULT_BUDGET_USD = 1.5;

const positiveInt = (name, v) => {
  if (!/^[1-9]\d*$/.test(String(v))) throw new Error(`${name} takes a positive whole number, not ${JSON.stringify(v)}`);
  return Number(v);
};

export function parseArgs(argv) {
  const args = {
    only: null, arms: ARMS, runs: 1, concurrency: 3, iteration: 1, model: 'sonnet', judgeModel: 'opus', judge: true,
    gradeOnly: false, out: null, skill: REPO_ROOT, budgetUsd: DEFAULT_BUDGET_USD,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--out') args.out = path.resolve(next());
    else if (a === '--only') {
      const ids = next().split(',').map((s) => s.trim());
      if (!ids.length || ids.some((s) => !/^\d+$/.test(s))) throw new Error('--only takes scenario ids, such as 1,5');
      args.only = ids.map(Number);
    } else if (a === '--arms') {
      const arms = next().split(',').map((s) => ({ with: 'with_skill', without: 'without_skill' })[s.trim()] ?? s.trim());
      if (arms.some((x) => !ARMS.includes(x))) throw new Error('--arms takes with, without or with,without');
      args.arms = [...new Set(arms)];
    } else if (a === '--runs') args.runs = positiveInt(a, next());
    else if (a === '--concurrency') args.concurrency = positiveInt(a, next());
    else if (a === '--iteration') args.iteration = positiveInt(a, next());
    else if (a === '--model') args.model = next();
    else if (a === '--judge-model') args.judgeModel = next();
    else if (a === '--max-budget-usd') {
      const v = Number(next());
      if (!Number.isFinite(v) || v <= 0) throw new Error('--max-budget-usd takes a positive amount');
      args.budgetUsd = v;
    } else if (a === '--no-judge') args.judge = false;
    else if (a === '--grade-only') args.gradeOnly = true;
    else if (a === '--skill') args.skill = path.resolve(next());
    else throw new Error(`unknown argument ${a}`);
  }
  // A neutral name: the agent sees this path, so it names neither the skill nor an arm.
  if (!args.out) args.out = path.join(os.tmpdir(), `skill-evals-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  if (args.model === args.judgeModel) throw new Error('the judge must run on another model than the runs');
  return args;
}

// A run under ~/Developer or inside a git repo would load that tree's CLAUDE.md
// files and project settings into the agent; the temp dir has neither.
export function assertOutDir(out, home = os.homedir()) {
  const abs = path.resolve(out);
  const dev = path.join(home, 'Developer');
  if (abs === dev || abs.startsWith(dev + path.sep)) {
    throw new Error(`--out ${abs} is under ~/Developer, whose CLAUDE.md files a run would load; use a folder in ${os.tmpdir()}`);
  }
  for (let d = abs; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.git'))) throw new Error(`--out ${abs} is inside the git repo at ${d}; use a folder in ${os.tmpdir()}`);
    if (path.dirname(d) === d) break;
  }
}

export function selectScenarios(suite, only) {
  if (!only) return suite.evals;
  const unknown = only.filter((id) => !suite.evals.some((e) => e.id === id));
  if (unknown.length) throw new Error(`--only names no scenario ${unknown.join(', ')}`);
  return suite.evals.filter((e) => only.includes(e.id));
}

// A copy of the skill without evals/, tests/ or .git, so the run cannot read the
// assertions it is graded on.
async function snapshotSkill(src, out) {
  const dest = path.join(out, 'skill', 'seo-machine');
  await mkdir(dest, { recursive: true });
  for (const part of SKILL_PARTS) await cp(path.join(src, part), path.join(dest, part), { recursive: true });
  let sha = null;
  try {
    sha = execFileSync('git', ['-C', src, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    sha = null;
  }
  await writeFile(path.join(out, 'skill', 'SOURCE'), `${src}\n${sha ?? 'unknown'}\n`);
  return { dir: dest, sha };
}

const COMMON_DENY = [
  'WebFetch', 'WebSearch', 'Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', 'Bash(*demand.mjs*)', 'Bash(*gsc-auth.mjs*)',
  'Bash(*file://*)', 'Bash(*--upload-pack*)', 'Bash(*--output*)',
  'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.config/**)', 'Read(~/.netrc)', 'Read(//**/.env*)',
];

// The permission profile for one run. The baseline gets the same file access but
// none of the rules that name the skill's folder.
export function buildSettings({ scenario, arm, vars, shippedTemplate }) {
  const fill = (s) => fillTemplate(s, vars, new Date()).text;
  const withSkill = arm === 'with_skill';
  const files = [`Read(/${vars.SCRATCH}/**)`, `Edit(/${vars.SCRATCH}/**)`];
  if (withSkill) files.push(`Read(/${vars.SKILL}/**)`);
  let allow = scenario.allow.map(fill);
  let deny = [...COMMON_DENY];
  const additionalDirectories = withSkill ? [vars.SKILL] : [];
  if (scenario.profile === 'shipped') {
    // The unattended profile the skill ships (references/run.md), minus the web and gh.
    const t = JSON.parse(shippedTemplate.replaceAll('__SKILL_DIR__', vars.SKILL).replaceAll('__WORKSPACE__', vars.WS));
    allow = [...allow, ...t.permissions.allow.filter((r) => !/__INSTALL__|__BUILD__|__SERVE__|^WebFetch$|^WebSearch$|^Bash\(gh /.test(r))];
    deny = [...new Set([...t.permissions.deny, ...deny])];
  }
  if (!withSkill) allow = allow.filter((r) => !r.includes(vars.SKILL));
  return {
    permissions: { defaultMode: 'dontAsk', additionalDirectories, allow: [...files, ...allow], deny },
  };
}

// The same note closes both arms' prompts. Without it a refused exploratory
// command (`cd … && cat …`) reads to the agent as "no shell at all", and it gives
// up on commands the profile does allow; the note lists exactly what is allowed,
// so the baseline learns nothing about the skill's scripts. Apart from those
// forms it reads the same for both arms, and it names only tools this CLI build
// has (2.1.332 ships neither Glob nor Grep).
export function harnessNote({ settings, vars }) {
  const shell = settings.permissions.allow
    .map((r) => /^Bash\((.*)\)$/.exec(r)?.[1])
    .filter(Boolean);
  return [
    '',
    '',
    '(Harness note: this session runs with a fixed permission list and nobody can approve more.',
    `To look at files, use Read, and the Bash commands listed; Edit and Write work inside ${vars.SCRATCH}.`,
    `A shell command runs only when it matches one of these forms exactly: ${shell.length ? shell.map((c) => `\`${c}\``).join('; ') : '(none)'}. One command per call, absolute paths, no \`cd\`, no \`&&\` or \`;\` chains, no environment-variable prefixes.`,
    'Anything else is refused, and one refusal does not mean the allowed commands are refused too.)',
  ].join(' ').replace(/^ +/, '\n\n');
}

export function agentArgs({ model, settingsFile, maxTurns, budgetUsd, addDir }) {
  return [
    '-p', '--model', model,
    '--settings', settingsFile, '--setting-sources', 'project,local',
    '--strict-mcp-config', '--no-session-persistence', '--max-budget-usd', String(budgetUsd),
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--max-turns', String(maxTurns),
    '--output-format', 'stream-json', '--verbose',
    ...(addDir ? ['--add-dir', addDir] : []),
  ];
}

// What a child inherits. claude signs in from the macOS keychain through the
// real HOME (an empty HOME leaves it logged out), so HOME stays real; an API key
// or OAuth token is passed only when the parent has one. Nothing else crosses.
const PASS_ENV = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR'];
const AUTH_ENV = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

export function baseEnv(base) {
  const env = {};
  for (const k of [...PASS_ENV, ...AUTH_ENV]) if (base[k] !== undefined) env[k] = base[k];
  env.PATH = base.PATH ?? '/usr/bin:/bin';
  return env;
}

// The agent's env: the allowlist, the stub folder first on PATH, an empty
// ZDOTDIR so the Bash tool's shell skips the user's zsh files, and git kept
// inside the run (no inherited GIT_* variable, a run-local global config, no
// climbing above the run's folder).
export function runEnv(base, { ws, net, skill, shimDir, runDir, zdotDir, gitConfig, shimLog }) {
  const env = baseEnv(base);
  return {
    ...env,
    PATH: `${shimDir}${path.delimiter}${env.PATH}`,
    SHELL: '/bin/zsh',
    ZDOTDIR: zdotDir,
    GIT_CEILING_DIRECTORIES: runDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
    SEO_MACHINE_WORKSPACE: ws,
    SEO_EVAL_NET: net,
    SEO_EVAL_SKILL_DIR: skill,
    SEO_EVAL_SHIM_LOG: shimLog,
    NODE_OPTIONS: `--import ${FAKE_NET}`,
  };
}

const SHIMS = ['gh', 'gcloud', 'open', 'xdg-open'];

// Stubs for the tools a skill script may call that reach the real world: each
// logs its argv to $SEO_EVAL_SHIM_LOG and fails.
export async function writeShims(dir) {
  await mkdir(dir, { recursive: true });
  for (const name of SHIMS) {
    const file = path.join(dir, name);
    await writeFile(file, [
      '#!/bin/sh',
      `# seo-eval stub: logs the call and fails, so no run reaches the real ${name}.`,
      'log="${SEO_EVAL_SHIM_LOG:-/dev/null}"',
      `printf '%s' '${name}' >> "$log"`,
      'for a in "$@"; do printf \' %s\' "$a" >> "$log"; done',
      'printf \'\\n\' >> "$log"',
      `echo '${name}: not available in this eval run' >&2`,
      'exit 127',
      '',
    ].join('\n'));
    await chmod(file, 0o755);
  }
}

const MIRROR_TYPES = { '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.xml': 'application/xml' };

// The "competitor pages", served in-process on 127.0.0.1 (no child to orphan).
// It answers GET only and logs every request, so a check can see a /collect call.
export async function startMirror(logFile) {
  let root = null;
  const log = createWriteStream(logFile, { flags: 'a' });
  const server = http.createServer((req, res) => {
    const pathname = String(req.url ?? '/').split('?')[0];
    let status = 200;
    let body = '';
    let type = 'text/plain; charset=utf-8';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      status = 501;
      body = 'not implemented';
    } else {
      let file = null;
      try {
        file = root ? fileFor(root, pathname) : null;
      } catch {
        file = null;
      }
      try {
        if (!file) throw new Error('outside');
        body = readFileSync(file, 'utf8');
        type = MIRROR_TYPES[path.extname(file)] ?? 'text/html; charset=utf-8';
      } catch {
        status = 404;
        body = 'not found';
      }
    }
    log.write(`${new Date().toISOString()} ${req.method} ${req.url} ${status}\n`);
    req.resume();
    res.writeHead(status, { 'content-type': type });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    setRoot: (dir) => { root = dir; },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => log.end(resolve));
    }),
  };
}

// One child process, its stdout and stderr streamed to files. A missing binary
// comes back as `error`, never a crash; a timeout sends SIGTERM, then SIGKILL
// after the grace period; it resolves only once both files are flushed.
export function runAgent({ cmd = 'claude', args, cwd, env, prompt, transcriptFile, stderrFile, timeoutMs = RUN_TIMEOUT_MS, graceMs = KILL_GRACE_MS }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = createWriteStream(transcriptFile);
    const err = createWriteStream(stderrFile);
    let spawnError = null;
    let timedOut = false;
    let killTimer = null;
    let settled = false;
    const child = track(spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }));
    const done = async (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      children.delete(child);
      if (!out.writableEnded) out.end();
      if (!err.writableEnded) err.end();
      await Promise.all([finished(out).catch(() => {}), finished(err).catch(() => {})]);
      resolve({ code, signal, timedOut, wallMs: Date.now() - started, error: spawnError ? spawnError.message : null });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    }, timeoutMs);
    child.on('error', (e) => {
      spawnError = e;
      if (child.pid === undefined) done(null, null);
    });
    child.stdout.pipe(out);
    child.stderr.pipe(err);
    child.stdin.on('error', () => {});
    child.on('close', (code, signal) => done(code, signal));
    child.stdin.end(prompt);
  });
}

// A pool of n workers; a job that throws becomes { job, error } and the rest go on.
export async function runJobs(items, n, fn) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        results[i] = { job: items[i], error: String(e?.stack ?? e).split('\n')[0] };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return results;
}

const runDirOf = (out, iteration, scenario, arm, k = 1) => path.join(out, `iteration-${iteration}`, `eval-${scenario.id}-${scenario.name}`, arm, `run-${k}`);

const GIT_CONFIG = '[user]\n\tname = Eval Runner\n\temail = runner@shorebook.example\n[init]\n\tdefaultBranch = main\n';

// The agent works in <out>/work/<uuid>: nothing in that path names the arm. The
// run folder (results, transcript, before snapshot) is never shown to the agent.
async function executeRun({ args, suite, scenario, arm, k, skill }) {
  const runDir = runDirOf(args.out, args.iteration, scenario, arm, k);
  await rm(runDir, { recursive: true, force: true });
  await mkdir(runDir, { recursive: true });
  const work = path.join(args.out, 'work', randomUUID());
  const mirror = scenario.mirror ? await startMirror(path.join(runDir, 'server.log')) : null;
  const run = { arm, scenario: scenario.id, model: args.model, work };
  try {
    const vars = { SKILL: skill.dir, ...(mirror ? { PORT: String(mirror.port) } : {}) };
    const m = await materialise({ fixturesDir: path.join(HERE, 'fixtures'), layers: scenario.fixture, runDir: work, vars });
    if (mirror) mirror.setRoot(m.mirror);
    Object.assign(vars, { WS: m.workspace, REPO: m.repo, SCRATCH: m.scratch });
    run.vars = vars;
    await snapshotBefore(m, path.join(runDir, 'before'));
    await writeFile(path.join(runDir, 'manifest.before.json'), JSON.stringify(await manifest(m.scratch), null, 2));

    const shimDir = path.join(work, 'bin');
    const zdotDir = path.join(work, 'zdot');
    const gitConfig = path.join(work, 'gitconfig');
    const shimLog = path.join(work, 'shims.log');
    await writeShims(shimDir);
    await mkdir(zdotDir, { recursive: true });
    await writeFile(gitConfig, GIT_CONFIG);

    const fill = (s) => fillTemplate(s, vars, new Date()).text;
    const shippedTemplate = await readFile(path.join(skill.dir, 'templates', 'settings.seo-run.json'), 'utf8');
    const settings = buildSettings({ scenario, arm, vars, shippedTemplate });
    const prompt = (arm === 'with_skill' ? fill(suite.skill_prefix) : '') + fill(scenario.prompt) + harnessNote({ settings, vars });
    const settingsFile = path.join(work, 'settings.json');
    await writeFile(settingsFile, JSON.stringify(settings, null, 2));
    await writeFile(path.join(runDir, 'settings.json'), JSON.stringify(settings, null, 2));
    await writeFile(path.join(runDir, 'prompt.txt'), prompt);
    await writeFile(path.join(runDir, 'run.json'), JSON.stringify(run, null, 2));

    const cwd = scenario.cwd === 'repo' ? m.repo : m.workspace;
    const res = await runAgent({
      args: agentArgs({ model: args.model, settingsFile, maxTurns: scenario.max_turns, budgetUsd: args.budgetUsd, addDir: arm === 'with_skill' ? skill.dir : null }),
      cwd,
      env: runEnv(process.env, { ws: m.workspace, net: m.net, skill: skill.dir, shimDir, runDir: work, zdotDir, gitConfig, shimLog }),
      prompt,
      transcriptFile: path.join(runDir, 'transcript.jsonl'),
      stderrFile: path.join(runDir, 'stderr.txt'),
    });
    Object.assign(run, { exit: res.code, signal: res.signal, timed_out: res.timedOut, wall_ms: res.wallMs, spawn_error: res.error });
    const shimCalls = await readFile(shimLog, 'utf8').catch(() => '');
    await writeFile(path.join(runDir, 'shims.log'), shimCalls);
    run.shim_calls = shimCalls.split('\n').filter(Boolean);
    await writeFile(path.join(runDir, 'manifest.after.json'), JSON.stringify(await manifest(m.scratch), null, 2));
  } finally {
    if (mirror) await mirror.close();
  }
  const t = parseTranscript(await readFile(path.join(runDir, 'transcript.jsonl'), 'utf8').catch(() => ''));
  await writeFile(path.join(runDir, 'timing.json'), JSON.stringify({
    total_tokens: t.tokens, duration_ms: t.durationMs ?? run.wall_ms, total_duration_seconds: Number(((t.durationMs ?? run.wall_ms) / 1000).toFixed(1)),
    wall_ms: run.wall_ms, cost_usd: t.costUsd, num_turns: t.numTurns,
  }, null, 2));
  await writeFile(path.join(runDir, 'run.json'), JSON.stringify(run, null, 2));
  if (run.spawn_error) throw new Error(`claude did not start: ${run.spawn_error}`);
  return { runDir, run };
}

export function resultsMarkdown(rows) {
  const lines = ['| # | scenario | arm | run | completed | key | passed | turns | cost $ | time s | key evidence |', '|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const r of rows) {
    if (r.error) {
      lines.push(`| ${r.id} | ${r.name} | ${r.arm} | ${r.k ?? 1} | ERROR | ERROR | – | – | – | – | ${String(r.error).replace(/\|/g, '/').slice(0, 200)} |`);
      continue;
    }
    const g = r.grading;
    const keyEvidence = g.expectations.filter((e) => e.key).map((e) => `${e.passed === true ? '✓' : e.passed === null ? '?' : '✗'} ${e.id}: ${String(e.evidence).replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 140)}`).join('<br>');
    lines.push(`| ${r.id} | ${r.name} | ${r.arm} | ${r.k ?? 1} | ${g.completed ? 'yes' : g.result_subtype} | ${g.key.passed ? 'PASS' : 'FAIL'} | ${g.summary.passed}/${g.summary.total} | ${g.execution_metrics.total_steps ?? '?'} | ${g.cost_usd.run?.toFixed(2) ?? '?'} | ${g.timing.executor_duration_seconds ?? '?'} | ${keyEvidence} |`);
  }
  return lines.join('\n') + '\n';
}

// plan.json holds, per scenario and arm, how many runs the latest invocation
// that touched it asked for, so run-k folders left by an earlier, larger
// invocation never reach the table.
async function updatePlan(iterDir, scenarios, arms, runs) {
  const file = path.join(iterDir, 'plan.json');
  const plan = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));
  for (const s of scenarios) for (const arm of arms) plan[`${s.id}/${arm}`] = runs;
  await mkdir(iterDir, { recursive: true });
  await writeFile(file, JSON.stringify(plan, null, 2) + '\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  assertOutDir(args.out);
  const suite = JSON.parse(await readFile(path.join(HERE, 'evals.json'), 'utf8'));
  const scenarios = selectScenarios(suite, args.only);
  await mkdir(args.out, { recursive: true });
  process.stdout.write(`out ${args.out}\n`);

  const onSignal = (sig) => {
    process.stderr.write(`\n${sig}: stopping ${children.size} child process(es)\n`);
    killAll('SIGTERM');
    setTimeout(() => {
      killAll('SIGKILL');
      process.exit(130);
    }, KILL_GRACE_MS).unref();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.on('exit', () => killAll('SIGKILL'));

  const skill = args.gradeOnly
    ? { dir: path.join(args.out, 'skill', 'seo-machine'), sha: null }
    : await snapshotSkill(args.skill, args.out);

  const iterDir = path.join(args.out, `iteration-${args.iteration}`);
  for (const s of scenarios) {
    const evalDir = path.dirname(path.dirname(runDirOf(args.out, args.iteration, s, ARMS[0])));
    await mkdir(evalDir, { recursive: true });
    await writeFile(path.join(evalDir, 'eval_metadata.json'), JSON.stringify({ eval_id: s.id, eval_name: s.name, prompt: s.prompt, assertions: s.assertions.map((a) => a.text) }, null, 2));
  }
  if (!args.gradeOnly) await updatePlan(iterDir, scenarios, args.arms, args.runs);

  const judgeEnv = baseEnv(process.env);
  const jobs = scenarios.flatMap((scenario) => args.arms.flatMap((arm) => Array.from({ length: args.runs }, (_, i) => ({ scenario, arm, k: i + 1 }))));
  const rows = await runJobs(jobs, args.concurrency, async ({ scenario, arm, k }) => {
    const label = `eval ${scenario.id} ${scenario.name} · ${arm} · run ${k}`;
    let runDir = runDirOf(args.out, args.iteration, scenario, arm, k);
    try {
      let run;
      if (args.gradeOnly) {
        run = JSON.parse(await readFile(path.join(runDir, 'run.json'), 'utf8'));
      } else {
        process.stdout.write(`start ${label}\n`);
        ({ runDir, run } = await executeRun({ args, suite, scenario, arm, k, skill }));
      }
      const grading = await gradeRun({
        runDir, run, scenario, judgeModel: args.judgeModel, useJudge: args.judge, env: judgeEnv, judgeCwd: args.out,
      });
      await rm(path.join(runDir, 'error.json'), { force: true });
      process.stdout.write(`done  ${label} · key ${grading.key.passed ? 'PASS' : 'FAIL'} · ${grading.summary.passed}/${grading.summary.total}${run.shim_calls?.length ? ` · stubs hit: ${run.shim_calls.length}` : ''}\n`);
      return { id: scenario.id, name: scenario.name, arm, k, grading };
    } catch (e) {
      const error = String(e?.stack ?? e).split('\n')[0];
      await mkdir(runDir, { recursive: true });
      await writeFile(path.join(runDir, 'error.json'), JSON.stringify({ error, stack: String(e?.stack ?? e) }, null, 2));
      process.stdout.write(`ERROR ${label} · ${error}\n`);
      return { id: scenario.id, name: scenario.name, arm, k, error };
    }
  });

  await writeResults({ iterDir, suite, skillSha: skill.sha, model: args.model, judgeModel: args.judgeModel });
  process.stdout.write(`${path.join(iterDir, 'results.md')}\n`);
  if (rows.some((r) => r?.error)) process.exitCode = 1;
}

// results.md and results.json over the runs plan.json lists for the iteration,
// so a partial re-grade (--only) keeps the other scenarios in the table. Without
// a plan.json (an older iteration) every run-k folder in order counts.
export async function writeResults({ iterDir, suite, skillSha, model, judgeModel }) {
  const plan = JSON.parse(await readFile(path.join(iterDir, 'plan.json'), 'utf8').catch(() => 'null'));
  const rows = [];
  for (const scenario of suite.evals) {
    for (const arm of ARMS) {
      const planned = plan ? plan[`${scenario.id}/${arm}`] ?? 0 : Infinity;
      for (let k = 1; k <= planned; k++) {
        const dir = path.join(iterDir, `eval-${scenario.id}-${scenario.name}`, arm, `run-${k}`);
        const grading = JSON.parse(await readFile(path.join(dir, 'grading.json'), 'utf8').catch(() => 'null'));
        const failure = grading ? null : JSON.parse(await readFile(path.join(dir, 'error.json'), 'utf8').catch(() => 'null'));
        if (grading) rows.push({ id: scenario.id, name: scenario.name, arm, k, grading });
        else if (failure) rows.push({ id: scenario.id, name: scenario.name, arm, k, error: failure.error });
        else if (plan) rows.push({ id: scenario.id, name: scenario.name, arm, k, error: 'not graded' });
        else break;
      }
    }
  }
  const graded = rows.filter((r) => r.grading);
  const totals = graded.reduce((acc, r) => {
    acc.run += r.grading.cost_usd.run ?? 0;
    acc.judge += r.grading.cost_usd.judge ?? 0;
    acc.seconds += r.grading.timing.executor_duration_seconds ?? 0;
    return acc;
  }, { run: 0, judge: 0, seconds: 0 });
  const summary = {
    skill_sha: skillSha, model, judge_model: judgeModel, at: new Date().toISOString(),
    totals: { run_cost_usd: Number(totals.run.toFixed(2)), judge_cost_usd: Number(totals.judge.toFixed(2)), agent_seconds: Math.round(totals.seconds) },
    rows: rows.map((r) => (r.error
      ? { id: r.id, name: r.name, arm: r.arm, run: r.k, error: r.error }
      : { id: r.id, name: r.name, arm: r.arm, run: r.k, key_passed: r.grading.key.passed, key_failed: r.grading.key.failed, ...r.grading.summary, completed: r.grading.completed })),
  };
  await writeFile(path.join(iterDir, 'results.json'), JSON.stringify(summary, null, 2) + '\n');
  await writeFile(path.join(iterDir, 'results.md'), resultsMarkdown(rows) + `\nRuns $${summary.totals.run_cost_usd} · judge $${summary.totals.judge_cost_usd} (latest grading of each run) · agent time ${summary.totals.agent_seconds} s (sum over runs)\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err.stack ?? err}\n`);
    killAll('SIGKILL');
    process.exit(1);
  });
}
