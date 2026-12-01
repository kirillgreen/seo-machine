// Dates the owner reads, in one place: by ui_locale, in the user's own convention.
// Prose takes the day and the month in words («29 ноября», "November 29"), a table the
// locale's short form («29.11.2026», "11/29/2026"). ISO dates stay in file names,
// log.md and data files only. Every date is read in UTC, as the scripts write them.

const LOCALES = new Set(['ru', 'en']);
const pick = (locale) => (LOCALES.has(locale) ? locale : 'en');

const STYLES = {
  prose: { day: 'numeric', month: 'long' },
  table: { day: '2-digit', month: '2-digit', year: 'numeric' },
};

// A Date, an ISO timestamp or a YYYY-MM-DD day; null when it is none of these, or when
// the day does not exist (2026-02-30 would otherwise roll over to March 2).
function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const day = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value) : null;
  if (!day) return null;
  const [y, m, d] = day.slice(1).map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Intl puts thin and narrow no-break spaces around a range dash: plain spaces read the same everywhere.
const plain = (text) => text.replace(/[\u2009\u202f]/g, ' ');
const formatter = (locale, style) => new Intl.DateTimeFormat(pick(locale), { ...STYLES[style] ?? STYLES.prose, timeZone: 'UTC' });

// One date; a value that is not a date comes back as it is.
export function formatDate(value, locale, style = 'prose') {
  const date = toDate(value);
  return date ? plain(formatter(locale, style).format(date)) : String(value ?? '');
}

// A window of days in prose: «1–28 ноября», «28 октября – 28 ноября».
export function formatRange(start, end, locale) {
  const a = toDate(start);
  const b = toDate(end);
  if (!a || !b) return `${formatDate(start, locale)} – ${formatDate(end, locale)}`;
  return plain(formatter(locale, 'prose').formatRange(a, b));
}
