// Does a Next.js middleware (or Next 16 proxy) file run on the blog? Static reading only:
// the file is never executed. Comments are dropped (strings, templates and regex literals
// are read around, so a quote in a regex opens nothing), the literal after `matcher:` is read
// (a string, or an array of strings and `{ source }` objects), and each source is turned
// into a regex the way path-to-regexp reads it: `:name`, `:name*`, `:name+`, `:name?`,
// `:name(re)` and raw `(re)` groups. Anything else is `unread`, never a guess.

// Where `/` starts a regex literal rather than a division: after nothing, an operator or
// an opening bracket, or after a keyword such as `return`.
const REGEX_AFTER = /(^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|new|delete|void|throw|yield|await))\s*$/;

// The text twice, at the same length: `code` with every comment turned into spaces
// (newlines kept), and `blank`, the same with the inside of each string, template and
// regex literal turned into spaces too, so a search in `blank` never lands in a string.
// A string whose whole content is `matcher` stays, for a quoted `"matcher":` key.
function scan(text) {
  let code = '';
  let blank = '';
  let unclosed = false;
  let i = 0;
  const spaces = (part) => part.replace(/[^\n]/g, ' ');
  const keep = (part) => { code += part; blank += part; };
  const literal = (part, open, close) => {
    code += part;
    const inner = part.slice(open, part.length - close);
    blank += part.slice(0, open) + (inner === 'matcher' ? inner : spaces(inner)) + part.slice(part.length - close);
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      let j = i;
      while (j < text.length && text[j] !== '\n') j += 1;
      code += spaces(text.slice(i, j));
      blank += spaces(text.slice(i, j));
      i = j;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) unclosed = true;
      const j = end < 0 ? text.length : end + 2;
      code += spaces(text.slice(i, j));
      blank += spaces(text.slice(i, j));
      i = j;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, text.length);
      literal(text.slice(i, j), 1, text[j - 1] === c && j - 1 > i ? 1 : 0);
      i = j;
    } else if (c === '/' && REGEX_AFTER.test(code)) {
      // A regex literal: to the closing `/` outside a [class], on one line.
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== '\n' && (inClass || text[j] !== '/')) {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        j += 1;
      }
      if (text[j] !== '/') {
        keep(c);
        i += 1;
        continue;
      }
      j += 1;
      while (/[a-z]/i.test(text[j] ?? '')) j += 1;
      literal(text.slice(i, j), 1, j - text.lastIndexOf('/', j - 1));
      i = j;
    } else {
      keep(c);
      i += 1;
    }
  }
  return { code, blank, unclosed };
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

// A tiny literal reader: strings, arrays, plain objects, booleans, null and numbers
// (`locale: false` in a matcher object). Throws a reason on anything else.
function readLiteral(text, start) {
  let i = start;
  const skip = () => { while (/\s/.test(text[i] ?? '')) i += 1; };
  let depth = 0;
  const value = () => {
    skip();
    const c = text[i];
    if ((c === '[' || c === '{') && ++depth > 32) throw new Error('nested too deep');
    if (c === '"' || c === "'" || c === '`') {
      let s = '';
      i += 1;
      while (i < text.length && text[i] !== c) {
        if (c === '`' && text[i] === '$' && text[i + 1] === '{') throw new Error('a template with ${…}');
        if (text[i] === '\\') {
          const e = text[i + 1];
          const hex = e === 'u' ? /^u(?:\{([0-9a-f]+)\}|([0-9a-f]{4}))/i.exec(text.slice(i + 1)) : e === 'x' ? /^x([0-9a-f]{2})/i.exec(text.slice(i + 1)) : null;
          if (hex) {
            s += String.fromCodePoint(parseInt(hex[1] ?? hex[2] ?? hex[1], 16));
            i += 1 + hex[0].length;
            continue;
          }
          s += ESCAPES[e] ?? e;
          i += 2;
        } else {
          s += text[i];
          i += 1;
        }
      }
      if (text[i] !== c) throw new Error('an unclosed string');
      i += 1;
      return s;
    }
    if (c === '[') {
      i += 1;
      const items = [];
      for (;;) {
        skip();
        if (text[i] === ']') { i += 1; depth -= 1; return items; }
        items.push(value());
        skip();
        if (text[i] === ',') i += 1;
        else if (text[i] !== ']') throw new Error('not a string, an array or an object');
      }
    }
    if (c === '{') {
      i += 1;
      const obj = {};
      for (;;) {
        skip();
        if (text[i] === '}') { i += 1; depth -= 1; return obj; }
        let key;
        if (text[i] === '"' || text[i] === "'") key = value();
        else {
          const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i));
          if (!m) throw new Error('not a string, an array or an object');
          key = m[0];
          i += key.length;
        }
        skip();
        if (text[i] !== ':') throw new Error('not a string, an array or an object');
        i += 1;
        obj[key] = value();
        skip();
        if (text[i] === ',') i += 1;
        else if (text[i] !== '}') throw new Error('not a string, an array or an object');
      }
    }
    const word = /^(true|false|null|-?\d+(\.\d+)?)\b/.exec(text.slice(i));
    if (word) {
      i += word[0].length;
      return JSON.parse(word[0]);
    }
    throw new Error('not a string, an array or an object');
  };
  return value();
}

const escapeRe = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// The index just past the `)` closing the group that opens at `start`, or -1.
function groupEnd(pattern, start) {
  let depth = 0;
  for (let i = start; i < pattern.length; i += 1) {
    if (pattern[i] === '\\') { i += 1; continue; }
    if (pattern[i] === '(') depth += 1;
    if (pattern[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

// A path-to-regexp source as an anchored RegExp, or null when its shape is not one read here.
export function matcherRegex(pattern) {
  let out = '';
  let i = 0;
  const modifier = () => (/[*+?]/.test(pattern[i] ?? '') ? pattern[i++] : '');
  while (i < pattern.length) {
    const c = pattern[i];
    const named = c === ':' || (c === '/' && pattern[i + 1] === ':');
    if (named) {
      const prefix = c === '/';
      i += prefix ? 2 : 1;
      const name = /^\w+/.exec(pattern.slice(i));
      if (!name) return null;
      i += name[0].length;
      let body = '[^/]+';
      if (pattern[i] === '(') {
        const end = groupEnd(pattern, i);
        if (end < 0) return null;
        body = pattern.slice(i + 1, end - 1);
        i = end;
      }
      const mod = modifier();
      const seg = `${prefix ? '\\/' : ''}(?:${body})`;
      out += mod === '*' || mod === '+' ? `(?:${seg})${mod}` : mod === '?' ? `(?:${seg})?` : seg;
    } else if (c === '(') {
      const end = groupEnd(pattern, i);
      if (end < 0) return null;
      const body = pattern.slice(i + 1, end - 1);
      i = end;
      out += `(?:${body})${modifier()}`;
    } else if (c === '\\') {
      if (i + 1 >= pattern.length) return null;
      out += escapeRe(pattern[i + 1]);
      i += 2;
    } else if ('{}*+?)'.includes(c)) {
      return null;
    } else {
      out += escapeRe(c);
      i += 1;
    }
  }
  try {
    return new RegExp(`^${out}\\/?$`);
  } catch {
    return null;
  }
}

// What a middleware file's matcher does for `probe`:
//   { status: 'catches', matcher, path } · { status: 'misses', matcher }
//   { status: 'every' } (it exports no config, or a literal config with no matcher:
//   it runs on every route) · { status: 'unread', reason }
export function middlewareReach(text, probe) {
  const { code, blank, unclosed } = scan(text);
  if (unclosed) return { status: 'unread', reason: 'a comment is never closed' };
  const at = /(?:\bmatcher|(["'])matcher\1)\s*:/.exec(blank);
  if (!at) {
    if (/\bmatcher\b/.test(blank)) return { status: 'unread', reason: 'the matcher is not a literal in the config object' };
    return configWithoutMatcher(code, blank);
  }
  let value;
  try {
    value = readLiteral(code, at.index + at[0].length);
  } catch (err) {
    return { status: 'unread', reason: err.message };
  }
  const list = Array.isArray(value) ? value : [value];
  const matcher = list.map((m) => (typeof m === 'string' ? m : typeof m?.source === 'string' ? m.source : null));
  if (!list.length || matcher.includes(null)) return { status: 'unread', reason: 'not a string, an array of strings or { source } objects' };
  const unreadable = matcher.filter((source) => !matcherRegex(source));
  if (matcher.some((source) => matcherRegex(source)?.test(probe))) return { status: 'catches', matcher, path: probe };
  if (unreadable.length) return { status: 'unread', reason: `the pattern ${unreadable[0]} uses syntax detect does not read`, matcher };
  return { status: 'misses', matcher };
}

// No `matcher:` in the file. With no `config` export at all, or a literal config
// object here (`{ runtime: 'nodejs' }`), the middleware runs on every route. A config
// taken from another name or file may still carry a matcher, so that one is unread.
function configWithoutMatcher(code, blank) {
  if (/\bexport\s*\{[^}]*\bconfig\b[^}]*\}/.test(blank) || /\bexport\s*\*\s*from\b/.test(blank)) {
    return { status: 'unread', reason: 'the config is exported from another file' };
  }
  if (!/\bexport\s+(?:const|let|var)\s+config\b/.test(blank)) return { status: 'every' };
  const literal = /\bexport\s+(?:const|let|var)\s+config\s*(?::[^=]*)?=\s*\{/.exec(blank);
  if (!literal) return { status: 'unread', reason: 'the config is another name, not an object written here' };
  try {
    readLiteral(code, literal.index + literal[0].length - 1);
  } catch {
    return { status: 'unread', reason: 'the config object is not written as plain values' };
  }
  return { status: 'every' };
}
