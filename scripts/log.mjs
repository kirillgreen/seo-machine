// Appends one judgment-stage line to log.md in the scripts' format,
// `- YYYY-MM-DD HH:MM UTC · <stage> · <message>`, the only form run.mjs counts
// (the weekly write cap, the stage rules). Scripts log their own stages; the
// agent logs first-session stops, strategy, research, write and improve lines here.

import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveWorkspace, appendLog } from './lib/workspace.mjs';
import { siteArg } from './lib/args.mjs';

// The message goes in as one quoted argument: unquoted, zsh expands its globs
// (`?`, `*`) and ends the command at a `;`.
const USAGE = 'usage: node scripts/log.mjs --site <host> <stage> "<message>"';

function logError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export async function runLog({ site, home, env = {}, now, stage, message }) {
  const s = String(stage ?? '').trim();
  const m = String(message ?? '').trim();
  if (!s || /[·\r\n]/.test(s)) throw logError('LOG_BAD_LINE', `seo-machine: the stage must be one word or phrase without «·» or a line break, got ${JSON.stringify(stage)}`);
  if (!m || /[\r\n]/.test(m)) throw logError('LOG_BAD_LINE', `seo-machine: the message must be one non-empty line, got ${JSON.stringify(message)}`);
  const ws = await resolveWorkspace({ site, env, home });
  await appendLog(ws, { stage: s, message: m, now });
  const iso = now.toISOString();
  return { logPath: path.join(ws, 'log.md'), line: `- ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC · ${s} · ${m}` };
}

async function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--site');
  const site = i >= 0 && argv[i + 1] !== undefined ? siteArg(argv[i + 1]) : undefined;
  const rest = i >= 0 ? [...argv.slice(0, i), ...argv.slice(i + 2)] : argv;
  const [stage, ...words] = rest;
  // Any other flag is unknown: the message goes in as one quoted argument, never as flags.
  if (!site || !stage || !words.length || rest.some((word) => /^--[a-z]/i.test(word))) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const message = words.join(' ');
  if (!message.trim()) {
    process.stderr.write(`LOG_BAD_LINE: seo-machine: the message is empty; pass it as one quoted argument: node scripts/log.mjs --site ${site} ${stage} "<message>"\n`);
    process.exitCode = 1;
    return;
  }
  try {
    const { line } = await runLog({ site, home: os.homedir(), env: process.env, now: new Date(), stage, message });
    process.stdout.write(`${line}\n`);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
