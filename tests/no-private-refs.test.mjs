// The tree carries no private references: no product, site or person the skill was
// first tried on. Every tracked text file is split into lowercase tokens, and a token
// whose SHA-256 is in DENIED fails the test with its file and line. The set holds hashes
// only, so the public repo never spells the terms out.
//
// To add a term, hash it lowercase and add the hex to DENIED:
//   printf %s <term> | shasum -a 256

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DENIED = new Set([
  '10aa1673abd2e687686966e74869e6f1070c316e3b835849c5aa12e32ae4f3e2',
  'b02be476e42cf77acb511534c2290b4cfc7b4b2b3cffb46a11ee3ad4675de8b0',
  '0abada005c00920125bdd7351cbbd82ba48298e86b912b39fb2e03421133864a',
  'c3ed4e434f1b3642d13ef25101af53e07231573c28a57e15330656d7fd17739e',
  'c4ddeffba8c2336a2af52d753c6079645d69db148800e2a79048e28196181b6e',
  '22d7cd5dcb608e2d9eb9631fc41e7a4336a576f3e512f7c2224ec2c02b5883da',
  'bff4308891cf4fe75203f86378122a2fcb6881312e2787646ed942926d9aca3a',
  '0e8212763bcaca61dba6bded61998f8cc097b441aab71edbc4a78cb61ffdfaca',
  '39467504f62f490e7314a74e83167bb90328e8ac5e918a757dc65a4daf96aca1',
  '41290bd9f8b769460ac6090fff1fde6b56966e69655ca32cf70dbe385de00a6d',
  '483f8cb832cc72556f7cfba2530817501db18b4fda7830a4463fb116843d8a98',
  '0b3a7b8b9dcb165c4bb95dd576ab9619efbe1dfbf3a1e39757e8f8211e74d14a',
  '2e912e23e726a5b90352009f181d448cce1bfe6ae5189958a3212ac137eec0b2',
  '5a89418f89e3cc393ad77b549d924b4dc86d3fcf91c6e5bfb448a2ca5bf86009',
  '8f30d460de4fe503480e9bbf5c3b1f0f1a73e8fd6c258868401bc3e8c40a459e',
  'cc0e5ce02e1d54a8d24312a6639a99f6470e0fee76cdb42195204da5b02a5009',
  '698a7a1e7ba9814cc4d50e9419d432a96c3766da864bb7a0b591ccd02410330b',
  'cfa7882b49ba701a8ccb802c7b53b976cb53ea61417b526b2c1764ce4edd3bed',
]);

// Tokens split on anything that is not a Latin or Cyrillic letter or a digit, and also
// where case changes inside a word (fooBar, FOOBar) or a letter meets a digit (id123),
// so a term inside an identifier or an App Store URL is still a token.
function tokens(line) {
  return line
    .replace(/(?<=[a-zа-яё])(?=[A-ZА-ЯЁ])|(?<=[A-ZА-ЯЁ])(?=[A-ZА-ЯЁ][a-zа-яё])/gu, ' ')
    .replace(/(?<=[A-Za-zА-Яа-яЁё])(?=\d)|(?<=\d)(?=[A-Za-zА-Яа-яЁё])/gu, ' ')
    .toLowerCase()
    .split(/[^0-9a-zа-яё]+/u)
    .filter(Boolean);
}

const sha = (text) => createHash('sha256').update(text).digest('hex');

function trackedFiles() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  return execFileSync('git', ['ls-files', '-z'], { cwd: REPO, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
}

test('the tokenizer splits on punctuation, case changes and letter-digit seams, Latin and Cyrillic', () => {
  assert.deepEqual(tokens('exampleScript id1234 KEY_NAME пример.рф'), ['example', 'script', 'id', '1234', 'key', 'name', 'пример', 'рф']);
  assert.deepEqual(tokens('https://apps.apple.com/app/id1234567890'), ['https', 'apps', 'apple', 'com', 'app', 'id', '1234567890']);
  assert.deepEqual(tokens('ПримерСайта github.com/kirillgreen'), ['пример', 'сайта', 'github', 'com', 'kirillgreen']);
  assert.deepEqual(tokens('HTMLParser a1b2'), ['html', 'parser', 'a', '1', 'b', '2']);
  assert.equal(DENIED.size, 18);
  for (const h of DENIED) assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok(!DENIED.has(sha('kirillgreen')), 'the public GitHub handle stays allowed');
});

test('no tracked text file names a denied term', { skip: !existsSync(path.join(REPO, '.git')) && 'not a git checkout' }, () => {
  const files = trackedFiles();
  assert.ok(files.length > 100, `git ls-files listed only ${files.length} files`);
  const seen = new Map();
  const hits = [];
  let scanned = 0;
  for (const rel of files) {
    let buf;
    try {
      buf = readFileSync(path.join(REPO, rel));
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    if (buf.includes(0)) continue;
    scanned++;
    buf.toString('utf8').split('\n').forEach((line, i) => {
      for (const tok of tokens(line)) {
        let bad = seen.get(tok);
        if (bad === undefined) seen.set(tok, (bad = DENIED.has(sha(tok))));
        if (bad) hits.push(`${rel}:${i + 1}: «${tok}»`);
      }
    });
  }
  assert.ok(scanned > 100, `only ${scanned} text files scanned`);
  assert.deepEqual(hits, [], `denied terms in the tree:\n${hits.join('\n')}`);
});
