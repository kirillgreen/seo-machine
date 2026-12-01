// Command-line flags, shared by every script. A token the script does not know (an
// unknown flag, a stray word, a value flag with nothing after it) is returned as
// `unknown`, and the script exits 2 with its usage line before doing anything:
// `improve.mjs --list` once ran a normal run and wrote a log line.
//
// `--site` takes the site's host or its URL (`example.com`, `https://example.com/blog`) and is
// read as the host, once, here; a value that names no site stays as given, so the workspace
// refuses it with its own message. `rawSite: true` keeps the value as given: detect reads the
// site at the URL the user named, scheme and port included.
//
// spec: { values: { '--site': 'site' }, lists: { '--url': 'urls' }, booleans: { '--yes': 'yes' }, rawSite: false }

import { siteHost } from './workspace.mjs';

export function siteArg(raw) {
  try {
    return siteHost(raw);
  } catch {
    return raw;
  }
}

export function parseFlags(argv, { values = {}, lists = {}, booleans = {}, rawSite = false } = {}) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (Object.hasOwn(values, token) && i + 1 < argv.length) args[values[token]] = token === '--site' && !rawSite ? siteArg(argv[++i]) : argv[++i];
    else if (Object.hasOwn(lists, token) && i + 1 < argv.length) (args[lists[token]] ??= []).push(argv[++i]);
    else if (Object.hasOwn(booleans, token)) args[booleans[token]] = true;
    else return { args, unknown: token };
  }
  return { args };
}
