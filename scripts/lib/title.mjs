// The title suffix: what a site's layout adds after every page title (« | Example Trading»).
// A brief counts its title with it and validate-page counts the same way, so both
// agree with audit, which reads the title the live page serves. surface.md records
// it as `title_suffix`; detect infers it from the Next.js root layout's title
// template, else from the home page's <title>.

const SEPARATORS = [' | ', ' — ', ' – ', ' · ', ' - ', ' :: '];

const key = (text) => text.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');

// The site's own name in its host: www.tea.example.com → tea.
const hostLabel = (origin) => {
  try {
    return key(new URL(origin).hostname.replace(/^www\./, '').split('.')[0]);
  } catch {
    return '';
  }
};

// The home title's last part after a separator, with the separator, when that part
// names the site (« | Example Trading» on trading.example.com); null otherwise. A brand that comes
// first («Acme — learn Portuguese») says nothing about the other pages.
export function suffixFromTitle(title, origin) {
  if (typeof title !== 'string') return null;
  const label = hostLabel(origin);
  let at = -1;
  for (const sep of SEPARATORS) at = Math.max(at, title.lastIndexOf(sep));
  if (at <= 0 || label.length < 3) return null;
  const sep = SEPARATORS.find((s) => title.startsWith(s, at));
  const tail = key(title.slice(at + sep.length));
  if (tail.length < 3 || tail.length > 40) return null;
  return tail.includes(label) || label.includes(tail) ? title.slice(at) : null;
}

// A Next.js layout's `title: { template: '%s | Example Trading' }`: the text after %s,
// '' for a bare '%s', null when the layout has no template.
export function suffixFromLayout(source) {
  const m = /\btemplate\s*:\s*(['"`])%s([^'"`\n]*)\1/.exec(String(source ?? ''));
  return m ? m[2] : null;
}

export const titleCount = (title, suffix) => [...`${title}${suffix ?? ''}`].length;
