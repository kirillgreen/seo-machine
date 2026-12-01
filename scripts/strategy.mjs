#!/usr/bin/env node
// Strategy check (references/strategy.md): strategy work starts from a pain and interest
// map that passes its own check (research.mjs check-map), and STRATEGY.md holds a formats
// table, each format with the pain it answers and what is unique about it, and a clusters
// table whose every row names one of those formats. `check` runs both and prints one line
// per check, as validate-page does; it exits 3 on a failure. Read-only.

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveWorkspace, readJson } from './lib/workspace.mjs';
import { parseFlags } from './lib/args.mjs';
import { checkPainMap } from './lib/pain-map.mjs';
import { checkStrategyText } from './lib/strategy.mjs';

const USAGE = 'usage: node scripts/strategy.mjs check --site <host> [--map-only]';

function strategyError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// `mapOnly`: the gate before strategy work starts, when STRATEGY.md is not written yet.
export async function runStrategyCheck({ site, home, env = {}, now = new Date(), mapOnly = false }) {
  const ws = await resolveWorkspace({ site, env, home });
  const config = await readJson(ws, 'config.json', null);
  if (!config) throw strategyError('STRATEGY_NO_CONFIG', `seo-machine: no config.json at ${path.join(ws, 'config.json')}`);
  const locale = config.ui_locale ?? 'en';
  const map = await checkPainMap(ws, { locale, now });
  const checks = [...map.checks, ...(mapOnly ? [] : checkStrategyText(await readOptional(path.join(ws, 'STRATEGY.md')), { locale }))];
  return {
    checks,
    report: map.report,
    fails: checks.filter((c) => c.status === 'fail').length,
    warns: checks.filter((c) => c.status === 'warn').length,
  };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { args: { site, mapOnly }, unknown } = parseFlags(rest, { values: { '--site': 'site' }, booleans: { '--map-only': 'mapOnly' } });
  if (unknown !== undefined || command !== 'check' || !site) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const result = await runStrategyCheck({ site, home: os.homedir(), env: process.env, mapOnly: mapOnly === true });
    const lines = [
      `strategy check: ${result.fails} fail · ${result.warns} warn`,
      ...result.checks.map((c) => (c.status === 'ok' ? `ok ${c.check}` : `${c.status} ${c.check} — ${c.reason}`)),
    ];
    process.stdout.write(lines.join('\n') + '\n');
    process.exit(result.fails ? 3 : 0);
  } catch (err) {
    process.stderr.write(`${err.code ?? 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
