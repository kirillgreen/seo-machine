// CSV reader and writer: parses an exported CSV (comma, semicolon or tab;
// quoted fields; CRLF; UTF-8 BOM), counts signups / CTA clicks per `seo-`
// ref inside a report window, and formats rows back to comma CSV.
// Pure: no fs, no clock.

const DELIMITERS = [',', ';', '\t'];
const REF_PREFIX = 'seo-';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COUNT_RE = /^\d+$/;

const ALIASES = {
  ref: ['ref', 'utm_source'],
  signups: ['signups', 'registrations'],
  ctaClicks: ['cta_clicks', 'clicks'],
  date: ['date', 'created_at', 'timestamp'],
};

function csvError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// RFC 4180 minimal quoting: a cell with a comma, quote or line break is quoted.
const quoteCell = (cell) => {
  const text = String(cell ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// A cell from a third party that a spreadsheet would run as a formula (it starts
// with = + - @, tab or CR) gets a leading '; one that already starts with quotes
// before such a character gets one more, so unsafeCell always gives back the text.
const FORMULA_START = /^'*[=+\-@\t\r]/;
export const safeCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return FORMULA_START.test(text) ? `'${text}` : text;
};
// The text a safe cell was made from.
export const unsafeCell = (text) => (/^'+[=+\-@\t\r]/.test(text) ? text.slice(1) : text);

// rows: arrays of cells, header first. Comma-separated, `\n` after every line.
export function formatCsv(rows) {
  return rows.map((row) => row.map(quoteCell).join(',') + '\n').join('');
}

// Most frequent of `,` `;` `\t` on the first line outside quotes; `,` on a tie or none.
function detectDelimiter(text) {
  const counts = new Map(DELIMITERS.map((d) => [d, 0]));
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === '\n' || ch === '\r')) break;
    else if (!inQuotes && counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
  }
  let best = ',';
  for (const d of DELIMITERS) if (counts.get(d) > counts.get(best)) best = d;
  return best;
}

export function parseCsv(text) {
  const src = text.startsWith('﻿') ? text.slice(1) : text;
  const delimiter = detectDelimiter(src);
  const rows = [];
  let row = [];
  let field = '';
  let started = false;
  let inQuotes = false;

  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
    started = false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch !== '"') field += ch;
      else if (src[i + 1] === '"') field += src[++i];
      else inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      started = true;
    } else if (ch === delimiter) {
      endField();
      started = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRow();
    } else {
      field += ch;
      started = true;
    }
  }
  if (inQuotes) throw csvError('CSV_UNTERMINATED_QUOTE', 'seo-machine: unterminated quote in CSV');
  if (started) endRow();
  return rows;
}

// Header cell → canonical key: trim, lowercase, runs of spaces or hyphens → `_`.
const normaliseHeader = (cell) => cell.trim().toLowerCase().replace(/[\s-]+/g, '_');

// Column index per field: the first alias match from the left, or -1.
function resolveColumns(header) {
  const names = header.map(normaliseHeader);
  return Object.fromEntries(
    Object.entries(ALIASES).map(([key, aliases]) => [key, names.findIndex((n) => aliases.includes(n))]),
  );
}

const byRef = (a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

// rows: parseCsv output, header first. Returns { rows, dated, skipped }, or null
// when the header has no ref column (not a conversions export).
export function readConversions(rows, { window } = {}) {
  const [header = [], ...data] = rows;
  const col = resolveColumns(header);
  if (col.ref === -1) return null;

  const dated = col.date !== -1;
  const aggregate = col.signups !== -1 || col.ctaClicks !== -1;
  const totals = new Map();
  let skipped = 0;

  for (const cells of data) {
    const ref = (cells[col.ref] ?? '').trim();
    if (!ref.startsWith(REF_PREFIX)) continue;

    if (dated) {
      const day = (cells[col.date] ?? '').slice(0, 10);
      if (!DATE_RE.test(day)) {
        skipped++;
        continue;
      }
      if (day < window.startDate || day > window.endDate) continue;
    }

    let signups = 1;
    let ctaClicks = null;
    if (aggregate) {
      const count = (i) => (i === -1 ? null : cells[i] ?? '');
      [signups, ctaClicks] = [count(col.signups), count(col.ctaClicks)];
      if ([signups, ctaClicks].some((v) => v !== null && !COUNT_RE.test(v))) {
        skipped++;
        continue;
      }
      [signups, ctaClicks] = [signups, ctaClicks].map((v) => (v === null ? null : Number(v)));
    }

    const prev = totals.get(ref) ?? { ref, signups: null, ctaClicks: null };
    totals.set(ref, {
      ref,
      signups: addCounts(prev.signups, signups),
      ctaClicks: addCounts(prev.ctaClicks, ctaClicks),
    });
  }

  return { rows: [...totals.values()].sort(byRef), dated, skipped };
}

// null + number = number, null + null = null.
export function addCounts(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}
