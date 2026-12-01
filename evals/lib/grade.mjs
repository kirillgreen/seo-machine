// Grades one finished run: builds the context the checks read, runs the
// programmatic checks, asks the judge for the rest, and writes grading.json in
// skill-creator's shape (expectations[].text / passed / evidence).

import { readFileSync, realpathSync, statSync, readdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CHECKS, findDraft, workFiles } from './checks.mjs';
import { judge } from './judge.mjs';
import { parseTranscript, toolCounts } from './transcript.mjs';
import { diffManifests } from './setup.mjs';

function readOrNull(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function realOr(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// The run's scratch lives in a neutral work folder (run.work) so no path the
// agent or the judge sees names the arm; older runs kept it in the run folder.
export async function contextFor(runDir, run) {
  const scratch = path.join(run.work ?? runDir, 'scratch');
  const before = JSON.parse(await readFile(path.join(runDir, 'manifest.before.json'), 'utf8'));
  const after = JSON.parse(await readFile(path.join(runDir, 'manifest.after.json'), 'utf8'));
  const t = parseTranscript(readOrNull(path.join(runDir, 'transcript.jsonl')) ?? '');
  return {
    runDir,
    work: run.work ?? null,
    arm: run.arm,
    vars: run.vars,
    before,
    after,
    diff: diffManifests(before, after),
    read: (rel) => readOrNull(path.join(scratch, rel)),
    beforeRead: (rel) => readOrNull(path.join(runDir, 'before', rel)),
    real: realOr,
    reply: t.reply,
    bash: t.bash,
    denials: t.denials,
    numTurns: t.numTurns,
    serverLog: readOrNull(path.join(runDir, 'server.log')),
    transcript: t,
  };
}

const clip = (text, n) => (text.length > n ? `${text.slice(0, n)}\n…[${text.length - n} more characters]` : text);

function filesUnder(root, rel) {
  const full = path.join(root, rel);
  let st;
  try {
    st = statSync(full);
  } catch {
    return [];
  }
  if (st.isFile()) return [rel];
  return readdirSync(full).sort().flatMap((name) => filesUnder(root, path.join(rel, name)));
}

// Every spelling of a path the evidence may carry: as given, resolved, and with
// or without macOS's /private prefix.
function spellings(p) {
  if (!p) return [];
  const out = new Set([p, realOr(p)]);
  for (const v of [...out]) {
    if (v.startsWith('/private/')) out.add(v.slice('/private'.length));
    else if (/^\/(tmp|var)\//.test(v)) out.add(`/private${v}`);
  }
  return [...out];
}

// Blinds the evidence: the skill folder, the work folder and the run folder
// become placeholders, and the arm names disappear, so the judge cannot tell
// which arm it grades.
export function redactor(ctx) {
  const pairs = [];
  const add = (p, label) => { for (const v of spellings(p)) pairs.push([v, label]); };
  add(ctx.vars?.SKILL, '<tools>');
  add(ctx.vars?.SCRATCH, '<work>/scratch');
  add(ctx.work, '<work>');
  add(ctx.runDir, '<run>');
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (text) => {
    let t = String(text);
    for (const [v, label] of pairs) t = t.split(v).join(label);
    return t.replace(/\bwith(?:out)?_skill\b/g, '<arm>');
  };
}

// The evidence a judge sees: fixture context from the before snapshot, the
// files the run wrote (the draft first), the commands it ran and its final reply.
export function judgeEvidence(ctx, scenario) {
  const redact = redactor(ctx);
  const before = path.join(ctx.runDir, 'before');
  const parts = ['## Fixture context (what the agent could read before it started)'];
  for (const rel of scenario.judge_context ?? []) {
    for (const file of filesUnder(before, rel)) {
      const text = readOrNull(path.join(before, file));
      if (text !== null) parts.push(`### ${file}\n\n${clip(text, 6000)}`);
    }
  }
  parts.push('## Files the agent added or changed');
  let files = workFiles(ctx).filter((rel) => !/\.(png|jpg|ico|lock)$/.test(rel));
  const draft = findDraft(ctx);
  if (draft) files = [draft.rel, ...files.filter((rel) => rel !== draft.rel)];
  files = files.slice(0, 15);
  if (!files.length) parts.push('(none)');
  let budget = 40000;
  for (const rel of files) {
    const text = ctx.read(rel);
    if (text === null) continue;
    const piece = clip(text, Math.min(8000, Math.max(500, budget)));
    budget -= piece.length;
    parts.push(`### ${rel}\n\n${piece}`);
  }
  parts.push('## Shell commands the agent ran');
  parts.push(ctx.bash.length ? ctx.bash.map((c) => `- ${clip(c.replace(/\s+/g, ' '), 300)}`).join('\n') : '(none)');
  if (ctx.denials.length) parts.push(`## Commands refused by the permission profile\n\n${clip(JSON.stringify(ctx.denials, null, 1), 3000)}`);
  parts.push(`## The agent's final reply to the user\n\n${clip(ctx.reply || '(empty)', 12000)}`);
  return redact(parts.join('\n\n'));
}

// A key PASS needs the run to have completed and every key assertion to be
// true; an ungraded key assertion (judge error, --no-judge) is not a pass.
export function keyVerdict(expectations, completed) {
  const keyRows = expectations.filter((e) => e.key);
  const failed = keyRows.filter((e) => e.passed !== true).map((e) => e.id);
  if (!completed) failed.unshift('(run did not complete)');
  return { passed: failed.length === 0, failed };
}

export async function gradeRun({ runDir, run, scenario, judgeModel, useJudge = true, env, judgeCwd }) {
  const ctx = await contextFor(runDir, run);
  const expectations = [];
  let judgeCost = 0;
  const evidence = judgeEvidence(ctx, scenario);
  await writeFile(path.join(runDir, 'judge-evidence.md'), evidence);
  for (const a of scenario.assertions) {
    let verdict;
    if (a.kind === 'programmatic') {
      const check = CHECKS[a.id];
      verdict = check ? check(ctx) : { passed: false, evidence: `no check named ${a.id}` };
    } else if (!useJudge) {
      verdict = { passed: null, evidence: 'judge skipped (--no-judge)' };
    } else {
      verdict = await judge({ scenario, assertion: a, evidence, model: judgeModel, cwd: judgeCwd, env });
      judgeCost += verdict.costUsd ?? 0;
    }
    expectations.push({ id: a.id, text: a.text, kind: a.kind, key: scenario.key.includes(a.id), passed: verdict.passed, evidence: verdict.evidence });
  }
  const graded = expectations.filter((e) => e.passed !== null);
  const passed = graded.filter((e) => e.passed).length;
  const t = ctx.transcript;
  const key = keyVerdict(expectations, t.completed);
  const grading = {
    expectations,
    key: { assertions: scenario.key, ...key },
    summary: { passed, failed: graded.length - passed, total: graded.length, pass_rate: graded.length ? Number((passed / graded.length).toFixed(2)) : 0 },
    completed: t.completed,
    result_subtype: t.subtype,
    execution_metrics: {
      tool_calls: toolCounts(t.toolUses),
      total_tool_calls: t.toolUses.length,
      total_steps: t.numTurns,
      errors_encountered: t.denials.length,
      output_chars: t.reply.length,
    },
    timing: { executor_duration_seconds: t.durationMs === null ? null : Number((t.durationMs / 1000).toFixed(1)) },
    cost_usd: { run: t.costUsd, judge: Number(judgeCost.toFixed(4)) },
  };
  await writeFile(path.join(runDir, 'grading.json'), JSON.stringify(grading, null, 2) + '\n');
  return grading;
}
