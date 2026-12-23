// The words around the agent checks: the section in the audit report, the
// <date>-agents.md file with its fix prompts, and the line in the report's head.
// Pure: results from agents.mjs in, Markdown lines out.
//
// The prompts are pasted into a coding agent, so they hold only our own words, numbers
// and URLs. A URL comes from the site's sitemap and may carry `$(…)`, a quote or a
// backtick: safeUrl percent-encodes what a shell or Markdown would read, and every URL
// in a command stands in single quotes.

import { CHECK_IDS, AGENTS_VERSION } from './agents.mjs';
import { ruPlural, enPlural } from './plural.mjs';

// ─── URLs ───

const UNSAFE = /[`'"$\\|<>(){}[\]*\s]/g;
const percent = (char) => [...new TextEncoder().encode(char)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');

export function safeUrl(url) {
  try {
    const parsed = new URL(url);
    // No request sends the part after `#`, and a redirect could write anything there.
    parsed.hash = '';
    return parsed.href.replace(UNSAFE, percent);
  } catch {
    return '';
  }
}

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};

// The path and query of a page, for a table cell.
function label(url) {
  const safe = safeUrl(url);
  return safe ? `\`${safe.slice(originOf(safe).length)}\`` : '—';
}

// ─── Words ───

const CHALLENGE_NAMES = { cloudflare: 'Cloudflare', vercel: 'Vercel', aws: 'AWS WAF', datadome: 'DataDome' };
const TYPE_NAMES = {
  ru: { markdown: 'text/markdown', html: 'text/html', plain: 'text/plain', other: 'другой тип', none: 'без типа' },
  en: { markdown: 'text/markdown', html: 'text/html', plain: 'text/plain', other: 'another type', none: 'no type' },
};

const num = (n, locale) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, locale === 'ru' ? ' ' : ',');

const RU = {
  heading: 'Как сайт читают ИИ-агенты',
  lead: 'Десять проверок, первые важнее последних. На индексацию в поиске они не влияют.',
  pagesHead: ['Страница', 'Оценка', 'В прошлый раз', 'Начни с'],
  checksHead: ['№', 'Проверка'],
  yes: 'да',
  no: 'нет',
  unknown: 'не проверено',
  none: '—',
  score: (score, unknown) => `${score} из 10${unknown ? `, ${unknown} не ${ruPlural(unknown, 'проверена', 'проверены', 'проверено')}` : ''}`,
  before: (score, unknown, date) => `${RU.score(score, unknown)} (${date})`,
  wrong: 'Что не так',
  notes: 'Замечания',
  fixed: (list) => `С прошлого раза исправлено: ${list}.`,
  broken: (list) => `С прошлого раза сломалось: ${list}.`,
  prompts: (name) => `Готовые задания для агента, по одному на проблему: [${name}](${name}).`,
  skipped: 'Не проверено: сайт ограничил запросы.',
  failed: 'Не проверено: проверка прервалась, остальной аудит она не затронула.',
  noPages: 'Не проверено: ни одна страница не загрузилась.',
  limited: 'Сайт ограничил запросы, поэтому часть проверок не сделана.',
  challenged: (name) => `сайт показал проверку на бота (${name})`,
  challengedNote: 'Проверку на бота получил этот аудит. Пускает ли сайт ChatGPT и Claude, по ней не понять: посмотри журнал сервера или настройки защиты.',
  head: (low, high, unknown) => `ИИ-агенты: ${low === high ? `${low} из 10` : `от ${low} до ${high} из 10`}${unknown ? ', проверено не всё' : ''}`,
  headNone: 'ИИ-агенты: не проверено',
  docTitle: 'ИИ-агенты',
  docPrompts: 'Задания для агента',
  docPromptsLead: 'Скопируй задание целиком в сессию с агентом, у которого открыт код сайта. В конце каждого стоит команда, которая показывает, что исправление работает. После выкладки запусти проверку ещё раз.',
  docClean: 'Исправлять нечего.',
  checks: {
    robots: 'robots.txt пускает роботов поиска и ответов ИИ',
    serverHtml: 'текст страницы есть в HTML с сервера',
    semantics: 'разметка показывает, где содержание',
    readBudget: 'страница помещается в лимит чтения агента',
    markdownUrl: 'у страницы есть версия .md',
    negotiation: 'сервер отдаёт Markdown по запросу',
    linkTag: 'тег link ведёт на Markdown',
    linkHeader: 'заголовок Link ведёт на Markdown',
    contentSignal: 'Content-Signal разрешает поиск и ответы ИИ',
    llmsTxt: 'есть llms.txt',
  },
  details: {
    robots: {
      closed: (d) => `robots.txt закрывает страницу для ${d.bots.join(', ')}`,
      closed_gemini: () => 'robots.txt закрывает страницу для Google-Extended: её не прочитает Gemini. На поиск Google это не влияет, решает владелец',
      server_error: (d) => `robots.txt отвечает ${d.status}: пока он не работает, роботы могут считать закрытым весь сайт`,
    },
    serverHtml: {
      little_text: (d) => `в HTML с сервера ${num(d.chars, 'ru')} ${ruPlural(d.chars, 'знак', 'знака', 'знаков')} текста, нужно хотя бы 200: ассистенты в чатах не запускают JavaScript`,
    },
    semantics: {
      no_container: () => 'содержание не лежит в `<main>` или `<article>`',
      h1_none: () => 'на странице нет `<h1>`',
      h1_many: (d) => `на странице ${d.h1} \`<h1>\`, нужен один`,
      no_container_h1_none: () => 'содержание не лежит в `<main>` или `<article>`, и нет `<h1>`',
      no_container_h1_many: (d) => `содержание не лежит в \`<main>\` или \`<article>\`, и на странице ${d.h1} \`<h1>\``,
    },
    readBudget: {
      too_long: (d) => `содержание заканчивается примерно на ${num(d.chars, 'ru')}-м знаке, а Claude Code читает первые 100 000`,
    },
    markdownUrl: {
      status: (d) => `адрес .md отвечает ${d.status}`,
      html: () => 'по адресу .md приходит HTML',
      wrong_type: (d) => `адрес .md отдаёт тип ${TYPE_NAMES.ru[d.type] ?? TYPE_NAMES.ru.other}, нужен text/markdown`,
      same_answer: () => 'разные адреса .md отдают один и тот же текст',
    },
    negotiation: {
      server_error: (d) => `на \`Accept: text/markdown\` сервер отвечает ${d.status}`,
      no_markdown: () => 'на `Accept: text/markdown` приходит не Markdown',
      parts: (d) => partsText(d.parts, {
        vary: 'в ответе нет `Vary: Accept`, и кэш может отдать Markdown браузеру',
        html: 'клиент, который предпочитает HTML, получает не HTML',
        image: 'на `Accept: image/png` приходит не 406 и не HTML',
      }),
      same_answer: () => 'разные страницы отдают один и тот же Markdown',
    },
    linkTag: {
      in_body: () => 'тег стоит вне `<head>`',
      none: () => 'тега `<link rel="alternate" type="text/markdown">` нет',
      broken: () => 'тег ведёт на адрес .md, который не отдаёт Markdown',
    },
    linkHeader: {
      none: () => 'в ответе нет такого заголовка',
      broken: () => 'заголовок ведёт на адрес .md, который не отдаёт Markdown',
    },
    contentSignal: {
      no_file: () => 'robots.txt нет, поэтому и строки Content-Signal нет',
      closed: (d) => `строка запрещает ${d.keys.join(' и ')}: это решение владельца`,
      partial: (d) => `в строке не хватает ${d.keys.join(' и ')}`,
      between_agents: () => 'строка стоит между строками User-agent, и роботы её не учтут',
      no_rules: () => 'строка стоит в группе без Allow и Disallow',
      none: () => 'строки Content-Signal нет',
    },
    llmsTxt: {
      status: (d) => `\`/llms.txt\` отвечает ${d.status}`,
      html: () => 'по адресу `/llms.txt` приходит HTML',
      no_title: () => 'файл не начинается с заголовка `# …`',
    },
  },
  unknownDetails: {
    not_read: 'robots.txt не прочитан',
    query_url: 'у адреса с параметрами нет соседнего .md',
    challenged: 'сайт показал проверку на бота',
    skipped: 'сайт ограничил запросы раньше',
    refused: 'сайт не ответил',
    denied: (d) => `сайт ответил ${d.status}`,
    cut: 'страница слишком большая, прочитано только начало',
    parts: 'сервер ответил не на все запросы',
  },
  noteTexts: {
    near_limit: (d) => `содержание заканчивается примерно на ${num(d.chars, 'ru')}-м знаке, это у самого лимита в 100 000`,
    over_soft: (d) => `содержание заканчивается примерно на ${num(d.chars, 'ru')}-м знаке: быстрый режим чтения Claude Code берёт целиком страницы до 48 000`,
    search_safe: 'у версии .md нет ни canonical на страницу, ни noindex, и она может попасть в поиск рядом со страницей',
    long: '`llms.txt` длиннее 100 000 знаков, агент прочитает только начало',
    sections: 'в `llms.txt` нет разделов `## …` со ссылками',
    noindex: 'страница закрыта от поиска Google (noindex), поэтому и от его ответов ИИ',
    no_snippet: 'страница запрещает сниппеты (nosnippet или max-snippet:0), и Google не покажет её в ответах ИИ',
    agent_skills: 'сайт публикует список навыков для агентов: `/.well-known/agent-skills/index.json`',
    ai_txt: '`/ai.txt` можно убрать: ни один известный инструмент его не читает',
    aiMetaTags: 'мета-теги `llms` и `ai-content-url` можно убрать: их никто не читает',
    hiddenHint: 'скрытую подсказку для ИИ можно убрать: по замерам Evil Martians агенты ей не следуют',
    aiComment: 'комментарий для ИИ в HTML можно убрать: агенты читают текст страницы, комментарии туда не попадают',
    agentToggle: 'переключатель «человек / ИИ» можно убрать: агенты не нажимают кнопки',
  },
  compare: {
    heading: 'Сверка с Agent Visibility Check',
    same: (n) => `совпали все ${n}`,
    differs: (list) => `расходятся: ${list}`,
    pair: (name, ours) => `${name} (у нас «${ours === 'pass' ? 'да' : 'нет'}», у них «${ours === 'pass' ? 'нет' : 'да'}»)`,
    failed: { limit: 'сравнить не удалось: их сервис ограничил запросы', format: 'сравнить не удалось: формат их ответа изменился', outage: 'сравнить не удалось: их сервис не ответил', not_checked: 'не сравнивали: страница не проверена' },
  },
};

const EN = {
  heading: 'How AI agents read the site',
  lead: 'Ten checks, the first ones matter most. None of them affects indexing in search.',
  pagesHead: ['Page', 'Score', 'Last time', 'Start with'],
  checksHead: ['#', 'Check'],
  yes: 'yes',
  no: 'no',
  unknown: 'not checked',
  none: '—',
  score: (score, unknown) => `${score} of 10${unknown ? `, ${unknown} not checked` : ''}`,
  before: (score, unknown, date) => `${EN.score(score, unknown)} (${date})`,
  wrong: 'What is wrong',
  notes: 'Remarks',
  fixed: (list) => `Fixed since last time: ${list}.`,
  broken: (list) => `Broken since last time: ${list}.`,
  prompts: (name) => `Ready prompts for a coding agent, one per problem: [${name}](${name}).`,
  skipped: 'Not checked: the site limited requests.',
  failed: 'Not checked: the check stopped halfway; the rest of the audit is unaffected.',
  noPages: 'Not checked: no page loaded.',
  limited: 'The site limited requests, so some checks were not made.',
  challenged: (name) => `the site showed a bot check (${name})`,
  challengedNote: 'This audit got the bot check. It does not tell you whether the site lets ChatGPT and Claude in: look at the server log or the protection settings.',
  head: (low, high, unknown) => `AI agents: ${low === high ? `${low} of 10` : `${low} to ${high} of 10`}${unknown ? ', not everything checked' : ''}`,
  headNone: 'AI agents: not checked',
  docTitle: 'AI agents',
  docPrompts: 'Prompts for a coding agent',
  docPromptsLead: 'Paste a whole prompt into a session with an agent that has the site’s code open. Each ends with the command that shows the fix works. After the deploy, run the check again.',
  docClean: 'Nothing to fix.',
  checks: {
    robots: 'robots.txt lets search and AI answer bots in',
    serverHtml: 'the page text is in the server HTML',
    semantics: 'the markup shows where the content is',
    readBudget: 'the page fits an agent’s reading limit',
    markdownUrl: 'the page has an .md version',
    negotiation: 'the server sends Markdown on request',
    linkTag: 'a link tag points to the Markdown',
    linkHeader: 'a Link header points to the Markdown',
    contentSignal: 'Content-Signal allows search and AI answers',
    llmsTxt: 'there is an llms.txt',
  },
  details: {
    robots: {
      closed: (d) => `robots.txt closes the page to ${d.bots.join(', ')}`,
      closed_gemini: () => 'robots.txt closes the page to Google-Extended, so Gemini cannot use it. Google Search is unaffected; the owner decides',
      server_error: (d) => `robots.txt answers ${d.status}: while it fails, crawlers may treat the whole site as closed`,
    },
    serverHtml: {
      little_text: (d) => `the server HTML holds ${num(d.chars, 'en')} ${enPlural(d.chars, 'character', 'characters')} of text, at least 200 are needed: chat assistants do not run JavaScript`,
    },
    semantics: {
      no_container: () => 'the content is not in a `<main>` or `<article>`',
      h1_none: () => 'the page has no `<h1>`',
      h1_many: (d) => `the page has ${d.h1} \`<h1>\`, it needs one`,
      no_container_h1_none: () => 'the content is not in a `<main>` or `<article>`, and there is no `<h1>`',
      no_container_h1_many: (d) => `the content is not in a \`<main>\` or \`<article>\`, and the page has ${d.h1} \`<h1>\``,
    },
    readBudget: {
      too_long: (d) => `the content ends at about character ${num(d.chars, 'en')}, and Claude Code reads the first 100,000`,
    },
    markdownUrl: {
      status: (d) => `the .md address answers ${d.status}`,
      html: () => 'the .md address returns HTML',
      wrong_type: (d) => `the .md address is served as ${TYPE_NAMES.en[d.type] ?? TYPE_NAMES.en.other}, it needs text/markdown`,
      same_answer: () => 'different .md addresses return the same text',
    },
    negotiation: {
      server_error: (d) => `\`Accept: text/markdown\` gets a ${d.status}`,
      no_markdown: () => '`Accept: text/markdown` gets no Markdown',
      parts: (d) => partsText(d.parts, {
        vary: 'the answer has no `Vary: Accept`, so a cache can hand the Markdown to a browser',
        html: 'a client that prefers HTML gets something else',
        image: '`Accept: image/png` gets neither a 406 nor HTML',
      }),
      same_answer: () => 'different pages return the same Markdown',
    },
    linkTag: {
      in_body: () => 'the tag sits outside `<head>`',
      none: () => 'there is no `<link rel="alternate" type="text/markdown">`',
      broken: () => 'the tag names an .md address that returns no Markdown',
    },
    linkHeader: {
      none: () => 'the response has no such header',
      broken: () => 'the header names an .md address that returns no Markdown',
    },
    contentSignal: {
      no_file: () => 'there is no robots.txt, so no Content-Signal line either',
      closed: (d) => `the line refuses ${d.keys.join(' and ')}: the owner's decision`,
      partial: (d) => `the line leaves out ${d.keys.join(' and ')}`,
      between_agents: () => 'the line sits between User-agent lines, where crawlers skip it',
      no_rules: () => 'the line sits in a group with no Allow or Disallow',
      none: () => 'there is no Content-Signal line',
    },
    llmsTxt: {
      status: (d) => `\`/llms.txt\` answers ${d.status}`,
      html: () => '`/llms.txt` returns HTML',
      no_title: () => 'the file does not start with a `# …` title',
    },
  },
  unknownDetails: {
    not_read: 'robots.txt was not read',
    query_url: 'an address with a query has no .md neighbour',
    challenged: 'the site showed a bot check',
    skipped: 'the site limited requests before this check',
    refused: 'the site did not answer',
    denied: (d) => `the site answered ${d.status}`,
    cut: 'the page is too large, only its start was read',
    parts: 'the server did not answer every request',
  },
  noteTexts: {
    near_limit: (d) => `the content ends at about character ${num(d.chars, 'en')}, right at the 100,000 limit`,
    over_soft: (d) => `the content ends at about character ${num(d.chars, 'en')}: Claude Code's quick reader takes pages of up to 48,000 whole`,
    search_safe: 'the .md version has neither a canonical to the page nor noindex, so it can show up in search next to the page',
    long: '`llms.txt` is over 100,000 characters, so an agent reads only its start',
    sections: '`llms.txt` has no `## …` sections with links',
    noindex: 'the page is closed to Google Search (noindex), and so to its AI answers',
    no_snippet: 'the page forbids snippets (nosnippet or max-snippet:0), so Google leaves it out of its AI answers',
    agent_skills: 'the site publishes a list of agent skills: `/.well-known/agent-skills/index.json`',
    ai_txt: '`/ai.txt` can go: no known tool reads it',
    aiMetaTags: 'the `llms` and `ai-content-url` meta tags can go: nothing reads them',
    hiddenHint: 'the hidden note for AI can go: Evil Martians measured no agent following one',
    aiComment: 'the HTML comment for AI can go: agents read the page text, and comments are not in it',
    agentToggle: 'the human/AI toggle can go: agents do not press buttons',
  },
  compare: {
    heading: 'Compared with the Agent Visibility Check',
    same: (n) => `all ${n} agree`,
    differs: (list) => `differ: ${list}`,
    pair: (name, ours) => `${name} (ours “${ours === 'pass' ? 'yes' : 'no'}”, theirs “${ours === 'pass' ? 'no' : 'yes'}”)`,
    failed: { limit: 'could not compare: their service limited requests', format: 'could not compare: the format of their answer changed', outage: 'could not compare: their service did not answer', not_checked: 'not compared: the page was not checked' },
  },
};

function partsText(parts, words) {
  return ['vary', 'html', 'image'].filter((p) => parts[p] === 'fail').map((p) => words[p]).join('; ');
}

const wordsFor = (locale) => (locale === 'ru' ? RU : EN);

// A page behind a bot check has no checks of its own to report.
const checkedPages = (pages) => pages.filter((p) => p.state === 'ok');

// One check of one page, in words; '' when there is nothing to say.
function detailOf(check, w) {
  if (check.status === 'pass') return '';
  // An unchecked answer never borrows the words of a failure with the same code.
  const own = check.status === 'fail' ? w.details[check.id]?.[check.code] : null;
  if (own) return own(check.data);
  const shared = w.unknownDetails[check.code] ?? '';
  return typeof shared === 'function' ? shared(check.data) : shared;
}

// ─── The state file ───

// What audit.json keeps per page, so the next run can say what changed. Null for a page
// that was not checked: such a result never replaces a checked one.
export function agentsEntry(page, date) {
  if (page.state !== 'ok') return null;
  return {
    date, version: AGENTS_VERSION, score: page.score, unknown: page.unknown,
    checks: Object.fromEntries(page.checks.map((c) => [c.id, c.status])),
  };
}

const comparable = (entry) => entry && typeof entry === 'object' && entry.version === AGENTS_VERSION
  && Number.isInteger(entry.score) && Number.isInteger(entry.unknown) && typeof entry.date === 'string' && entry.checks && typeof entry.checks === 'object';

// ─── The section ───

const table = (head, rows) => {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)];
};

// The same text once, with every page it holds for; the page list is left out when
// it holds for all of them.
function grouped(pairs, total) {
  const map = new Map();
  for (const [text, url] of pairs) {
    if (!map.has(text)) map.set(text, new Set());
    map.get(text).add(url);
  }
  return [...map].map(([text, urls]) => ({ text, urls: [...urls], all: urls.size === total }));
}

function wrongLines(pages, w) {
  const checked = checkedPages(pages);
  return CHECK_IDS.flatMap((id, i) => {
    const pairs = checked.map((p) => [p.checks[i], p]).filter(([c]) => c.status !== 'pass')
      .map(([c, p]) => [`${c.status === 'unknown' ? `${w.unknown}, ` : ''}${detailOf(c, w)}`, p.url]);
    return grouped(pairs, checked.length)
      .map((g) => `- **${i + 1}.** ${g.text}${g.all ? '' : ` — ${g.urls.map(label).join(', ')}`}`);
  });
}

function noteLines(pages, findings, w) {
  const checked = checkedPages(pages);
  const n = w.noteTexts;
  const pairs = checked.flatMap((p) => {
    const by = Object.fromEntries(p.checks.map((c) => [c.id, c]));
    const out = [];
    if (['near_limit', 'over_soft'].includes(by.readBudget.code)) out.push(n[by.readBudget.code](by.readBudget.data));
    if (by.markdownUrl.status === 'pass' && by.markdownUrl.data.search_safe === false) out.push(n.search_safe);
    if (by.llmsTxt.status === 'pass' && by.llmsTxt.data.long) out.push(n.long);
    if (by.llmsTxt.status === 'pass' && !by.llmsTxt.data.sections) out.push(n.sections);
    if (p.opt_out) out.push(n[p.opt_out]);
    out.push(...p.debunked.map((d) => n[d]));
    return out.map((text) => [text, p.url]);
  });
  const site = [...(findings?.ai_txt ? [n.ai_txt] : []), ...(findings?.agent_skills ? [n.agent_skills] : [])];
  return [
    ...grouped(pairs, checked.length).map((g) => `- ${g.text}${g.all ? '' : ` — ${g.urls.map(label).join(', ')}`}`),
    ...site.map((text) => `- ${text}`),
  ];
}

function changes(pages, previous, w) {
  const fixed = new Set();
  const broken = new Set();
  for (const p of pages) {
    const old = previous?.[p.url];
    if (p.state !== 'ok' || !comparable(old)) continue;
    for (const c of p.checks) {
      if (old.checks[c.id] === 'fail' && c.status === 'pass') fixed.add(c.id);
      if (old.checks[c.id] === 'pass' && c.status === 'fail') broken.add(c.id);
    }
  }
  const names = (set) => CHECK_IDS.filter((id) => set.has(id)).map((id) => w.checks[id]).join('; ');
  return [...(fixed.size ? [w.fixed(names(fixed))] : []), ...(broken.size ? [w.broken(names(broken))] : [])];
}

function compareLines(compare, w) {
  if (!compare) return [];
  const line = (row) => {
    if (row.outcome !== 'ok') return w.compare.failed[row.why] ?? w.compare.failed.outage;
    if (!row.differs.length) return w.compare.same(row.compared);
    return w.compare.differs(row.differs.map((d) => w.compare.pair(w.checks[d.id], d.ours)).join('; '));
  };
  return ['', `### ${w.compare.heading}`, '', ...compare.map((row) => `- ${label(row.url)}: ${line(row)}`)];
}

function body({ result, previous, compare, w }) {
  if (result.status !== 'ok') return [w[{ skipped: 'skipped', failed: 'failed', none: 'noPages' }[result.status] ?? 'failed']];
  const { pages, findings, limited } = result;
  const rows = pages.map((p) => {
    if (p.state !== 'ok') return [label(p.url), w.unknown, w.none, w.challenged(CHALLENGE_NAMES[p.challenge] ?? '—')];
    const old = previous?.[p.url];
    return [
      label(p.url), w.score(p.score, p.unknown),
      comparable(old) ? w.before(old.score, old.unknown, old.date) : w.none,
      p.first_failed ? `${CHECK_IDS.indexOf(p.first_failed) + 1}. ${w.checks[p.first_failed]}` : w.none,
    ];
  });
  const cell = (c) => (c.status === 'pass' ? w.yes : c.status === 'fail' ? w.no : w.unknown);
  const checked = checkedPages(pages);
  const out = [w.lead, '', ...table(w.pagesHead, rows)];
  if (checked.length) {
    out.push('', ...table([...w.checksHead, ...checked.map((p) => label(p.url))],
      CHECK_IDS.map((id, i) => [String(i + 1), w.checks[id], ...checked.map((p) => cell(p.checks[i]))])));
  }
  const changed = changes(pages, previous, w);
  if (changed.length) out.push('', ...changed);
  if (limited) out.push('', w.limited);
  if (pages.some((p) => p.state !== 'ok')) out.push('', w.challengedNote);
  const wrong = wrongLines(pages, w);
  if (wrong.length) out.push('', `### ${w.wrong}`, '', ...wrong);
  const notes = noteLines(pages, findings, w);
  if (notes.length) out.push('', `### ${w.notes}`, '', ...notes);
  out.push(...compareLines(compare, w));
  return out;
}

// The section of the audit report, from its heading on.
export function agentsSection({ result, previous = null, promptsName = null, compare = null, locale }) {
  const w = wordsFor(locale);
  return [`## ${w.heading}`, '', ...body({ result, previous, compare, w }), ...(promptsName ? ['', w.prompts(promptsName)] : [])];
}

// The few words for the report's head.
export function agentsHead({ result, locale }) {
  const w = wordsFor(locale);
  const checked = result.status === 'ok' ? checkedPages(result.pages) : [];
  if (!checked.length) return w.headNone;
  const scores = checked.map((p) => p.score);
  return w.head(Math.min(...scores), Math.max(...scores), checked.some((p) => p.unknown) || checked.length < result.pages.length);
}

export const hasFixes = (result) => result.status === 'ok' && result.pages.some((p) => p.checks.some((c) => c.status === 'fail'));

// ─── The prompts ───

// Content-Signal results where the file has a line of its own to correct.
const HAS_SIGNAL_LINE = new Set(['closed', 'partial']);

const PROMPTS = {
  ru: {
    robots: ({ code, data, closed, robotsUrl }) => {
      if (code === 'server_error') {
        return [
          `${robotsUrl} отвечает ${data.status}. Пока файл не работает, роботы могут считать закрытым весь сайт. Найди причину и сделай так, чтобы адрес отвечал 200 с правилами или 404, если файла нет.`,
          `Проверь: curl -s -o /dev/null -w '%{http_code}\\n' '${robotsUrl}' показывает 200 или 404.`,
        ];
      }
      const who = [`${robotsUrl} закрывает ${closed.map((c) => `${c.urls} для ${c.bots}`).join('; ')}.`];
      if (closed.some((c) => c.answers)) who.push('Роботы ChatGPT, Claude и Perplexity открывают страницы, чтобы отвечать людям.');
      if (closed.some((c) => c.gemini)) who.push('Google-Extended решает, может ли Gemini опираться на страницы сайта. На поиск Google он не влияет.');
      return [
        `${who.join(' ')} Сначала спроси меня, нарочно ли это сделано, и до ответа ничего не меняй. Если нет, открой этим роботам публичные страницы. Правила для GPTBot и ClaudeBot (обучение моделей) и закрытые разделы оставь как есть. CDN, например Cloudflare, может дописывать в файл свои правила, поэтому сравни файл в репозитории с тем, что отдаёт сайт.`,
        `Проверь: curl -s '${robotsUrl}' показывает новые правила.`,
      ];
    },
    serverHtml: ({ urls, url }) => [
      `В HTML, который сервер отдаёт для ${urls}, почти нет текста. Ассистенты в чатах читают этот ответ и не запускают JavaScript, поэтому видят пустую страницу. Собирай страницу на сервере или при сборке сайта, чтобы её настоящий текст был в ответе. Всем читателям отдавай одну и ту же страницу: другая версия для роботов по User-Agent считается обманом поисковика.`,
      `Проверь: curl -s '${url}' показывает текст страницы.`,
    ],
    semantics: ({ urls, url }) => [
      `Поправь разметку ${urls}. Положи содержание в один <main> (для статьи подойдёт <article>), а меню, шапку и подвал оставь снаружи. На странице нужен ровно один <h1> с её названием, остальные <h1> сделай <h2> или ниже. Внешний вид не меняй.`,
      `Проверь: curl -s '${url}' | grep -oiE '<(main|article|h1)[ >]' показывает один <h1 и <main или <article.`,
    ],
    readBudget: ({ urls, url }) => [
      `Claude Code переводит страницу в Markdown и читает первые 100 000 знаков, а содержание ${urls} заканчивается дальше. В счёт идут и стили, скрипты и данные, вписанные прямо в HTML. Вынеси их в файлы, а если длинный сам текст, раздели его на несколько страниц.`,
      `Проверь: curl -s '${url}' | wc -c показывает заметно меньше, чем раньше.`,
    ],
    markdownUrl: ({ urls, md }) => [
      `Отдавай Markdown-версию каждой страницы с содержанием по её адресу с .md на конце (для адреса, который заканчивается на /, это index.md). Начни с ${urls}. Тип ответа: Content-Type: text/markdown; charset=utf-8. Собирай Markdown из того же источника, что и HTML, чтобы версии не разошлись. Добавь к ответу заголовок Link с адресом страницы и rel="canonical" или X-Robots-Tag: noindex, чтобы в поиске осталась сама страница. Несуществующий адрес .md должен отвечать 404.`,
      `Проверь: curl -si '${md}' | head -20 показывает 200 и text/markdown.`,
    ],
    negotiation: ({ urls, url }) => [
      `Сделай так, чтобы ${urls} по запросу с Accept: text/markdown отдавали Markdown по тому же адресу. Сравнивай веса q, поиск подстроки здесь ошибается: «text/html, text/markdown;q=0.5» означает, что клиент хочет HTML. При равных весах отдавай Markdown, только если клиент назвал text/markdown явно: браузер с */* должен получить HTML. Когда не подходит ни то ни другое, отвечай 406 или HTML. Ошибка 5xx здесь недопустима. К обоим ответам добавь Vary: Accept и проверь, что CDN его учитывает. По User-Agent формат не выбирай.`,
      'Проверь три ответа:',
      `curl -si -H 'Accept: text/markdown' '${url}' | head -20 показывает text/markdown и Vary: Accept`,
      `curl -si -H 'Accept: text/html, text/markdown;q=0.5' '${url}' | head -20 показывает text/html`,
      `curl -si -H 'Accept: image/png' '${url}' | head -20 показывает 406 или text/html`,
    ],
    linkTag: ({ urls, url }) => [
      `Добавь в <head> каждой страницы с содержанием тег <link rel="alternate" type="text/markdown" href="…"> с адресом её .md-версии. Начни с ${urls}. Делай это после того, как адреса .md начнут отвечать 200.`,
      `Проверь: curl -s '${url}' | grep -i 'text/markdown' показывает этот тег внутри <head>.`,
    ],
    linkHeader: ({ urls, url }) => [
      `Отдавай с каждой страницей заголовок Link: <адрес её .md-версии>; rel="alternate"; type="text/markdown". Начни с ${urls}. Другие значения Link сохрани. Делай это после того, как адреса .md начнут отвечать 200.`,
      `Проверь: curl -sI '${url}' | grep -i '^link' показывает этот заголовок.`,
    ],
    contentSignal: ({ code, robotsUrl }) => (HAS_SIGNAL_LINE.has(code) ? [
      `Сначала спроси меня, хочу ли я, чтобы сайт показывали в поиске и в ответах ИИ, и до ответа ничего не меняй. Если да, исправь в ${robotsUrl} строку Content-Signal, которая там уже есть: в ней должны стоять search=yes и ai-input=yes. Вторую строку не добавляй: «no» в любой из них перевешивает. Значение ai-train не трогай. Если в репозитории такой строки нет, её дописывает CDN, например Cloudflare: скажи мне, какую настройку там поменять.`,
      `Проверь: curl -s '${robotsUrl}' | grep -i content-signal показывает search=yes, ai-input=yes и ни одного «no» для этих двух значений.`,
    ] : [
      `Сначала спроси меня, хочу ли я, чтобы сайт показывали в поиске и в ответах ИИ, и до ответа ничего не меняй. Если да, добавь в ${robotsUrl} одну строку: Content-Signal: search=yes, ai-input=yes. Поставь её в группу User-agent: *, где есть Allow или Disallow, ниже всех её строк User-agent. Значение ai-train не трогай, а если его нет, спроси меня и про обучение моделей. Проверь, не дописывает ли CDN свою строку Content-Signal с другими значениями.`,
      `Проверь: curl -s '${robotsUrl}' показывает эту строку.`,
    ]),
    llmsTxt: ({ llmsUrl }) => [
      `Добавь ${llmsUrl}. Первая строка: # и название сайта. Дальше одна строка о сайте, которая начинается с >, и разделы ## со списками ссылок вида - [Название](адрес): что внутри. Выбери страницы, которые стоит прочитать первыми, карту сайта не копируй. Этот файл читают немногие агенты, поэтому делай его последним.`,
      `Проверь: curl -s '${llmsUrl}' | head -5 показывает строку с # и названием.`,
    ],
  },
  en: {
    robots: ({ code, data, closed, robotsUrl }) => {
      if (code === 'server_error') {
        return [
          `${robotsUrl} answers ${data.status}. While it fails, crawlers may treat the whole site as closed. Find the cause and make the address answer 200 with the rules, or 404 when there is no file.`,
          `Confirm: curl -s -o /dev/null -w '%{http_code}\\n' '${robotsUrl}' prints 200 or 404.`,
        ];
      }
      const who = [`${robotsUrl} closes ${closed.map((c) => `${c.urls} to ${c.bots}`).join('; ')}.`];
      if (closed.some((c) => c.answers)) who.push('The bots of ChatGPT, Claude and Perplexity open pages to answer people.');
      if (closed.some((c) => c.gemini)) who.push("Google-Extended decides whether Gemini may draw on the site's pages. Google Search ignores it.");
      return [
        `${who.join(' ')} Ask me first whether the block is deliberate, and change nothing until I answer. If it is not, let them read the public pages. Leave the rules for GPTBot and ClaudeBot (model training) and the private sections as they are. A CDN such as Cloudflare can add rules of its own, so compare the file in the repo with the one the site serves.`,
        `Confirm: curl -s '${robotsUrl}' shows the new rules.`,
      ];
    },
    serverHtml: ({ urls, url }) => [
      `The HTML the server sends for ${urls} holds almost no text. Chat assistants read that response and do not run JavaScript, so they see an empty page. Render the page on the server or at build time, so its real text is in the response. Give every reader the same page: another version for bots, picked by User-Agent, is cloaking.`,
      `Confirm: curl -s '${url}' shows the page's text.`,
    ],
    semantics: ({ urls, url }) => [
      `Fix the markup of ${urls}. Put the content in one <main> (an <article> works for a post) and leave the menu, the header and the footer outside it. The page needs exactly one <h1> with its name; turn any other <h1> into an <h2> or lower. Keep the look as it is.`,
      `Confirm: curl -s '${url}' | grep -oiE '<(main|article|h1)[ >]' lists one <h1 and a <main or <article.`,
    ],
    readBudget: ({ urls, url }) => [
      `Claude Code turns a page into Markdown and reads the first 100,000 characters, and the content of ${urls} ends later than that. Styles, scripts and data written into the HTML count too. Move them to files, and if the text itself is that long, split it into several pages.`,
      `Confirm: curl -s '${url}' | wc -c prints a much smaller number than before.`,
    ],
    markdownUrl: ({ urls, md }) => [
      `Serve a Markdown version of every content page at its address plus .md (index.md for an address that ends in /). Start with ${urls}. Send it with Content-Type: text/markdown; charset=utf-8. Build the Markdown from the same source as the HTML, so the two cannot drift apart. Add a Link header with the page's address and rel="canonical", or X-Robots-Tag: noindex, so search keeps the page itself. An .md address that does not exist must answer 404.`,
      `Confirm: curl -si '${md}' | head -20 shows a 200 and text/markdown.`,
    ],
    negotiation: ({ urls, url }) => [
      `Make ${urls} answer a request with Accept: text/markdown with Markdown at the same address. Compare the q weights, a substring search gets this wrong: "text/html, text/markdown;q=0.5" means the client wants HTML. On equal weights send Markdown only when the client named text/markdown: a browser with */* must get HTML. When neither fits, answer 406 or HTML, never a 5xx. Add Vary: Accept to both answers and check that the CDN respects it. Do not pick the format by User-Agent.`,
      'Confirm three answers:',
      `curl -si -H 'Accept: text/markdown' '${url}' | head -20 shows text/markdown and Vary: Accept`,
      `curl -si -H 'Accept: text/html, text/markdown;q=0.5' '${url}' | head -20 shows text/html`,
      `curl -si -H 'Accept: image/png' '${url}' | head -20 shows a 406 or text/html`,
    ],
    linkTag: ({ urls, url }) => [
      `Add <link rel="alternate" type="text/markdown" href="…"> with the address of the .md version to the <head> of every content page. Start with ${urls}. Do it once the .md addresses answer 200.`,
      `Confirm: curl -s '${url}' | grep -i 'text/markdown' shows the tag inside <head>.`,
    ],
    linkHeader: ({ urls, url }) => [
      `Send the header Link: <address of the .md version>; rel="alternate"; type="text/markdown" with every content page. Start with ${urls}. Keep the other Link values. Do it once the .md addresses answer 200.`,
      `Confirm: curl -sI '${url}' | grep -i '^link' shows the header.`,
    ],
    contentSignal: ({ code, robotsUrl }) => (HAS_SIGNAL_LINE.has(code) ? [
      `Ask me first whether I want the site shown in search and in AI answers, and change nothing until I answer. If I do, change the Content-Signal line that is already in ${robotsUrl}: it must hold search=yes and ai-input=yes. Do not add a second line: a "no" in any of them wins. Leave ai-train as it is. If the repo has no such line, a CDN such as Cloudflare adds it: tell me which setting to change there.`,
      `Confirm: curl -s '${robotsUrl}' | grep -i content-signal shows search=yes, ai-input=yes and no "no" for these two.`,
    ] : [
      `Ask me first whether I want the site shown in search and in AI answers, and change nothing until I answer. If I do, add one line to ${robotsUrl}: Content-Signal: search=yes, ai-input=yes. Put it in the User-agent: * group that has Allow or Disallow, below all of its User-agent lines. Leave ai-train as it is; if it is missing, ask me about model training too. Check whether the CDN adds a Content-Signal line of its own with other values.`,
      `Confirm: curl -s '${robotsUrl}' shows the line.`,
    ]),
    llmsTxt: ({ llmsUrl }) => [
      `Add ${llmsUrl}. First line: # and the site's name. Then one line about the site that starts with >, and ## sections with lists of links like - [Title](address): what is inside. Pick the pages worth reading first; do not copy the sitemap. Few agents read this file, so do it last.`,
      `Confirm: curl -s '${llmsUrl}' | head -5 shows the line with # and the name.`,
    ],
  },
};

// robots.txt can close different pages to different bots: [{ bots, urls, answers, gemini }].
function closedPages(pages) {
  const groups = new Map();
  for (const p of pages) {
    const { bots } = p.checks[CHECK_IDS.indexOf('robots')].data;
    if (!bots) continue;
    const key = bots.join(', ');
    if (!groups.has(key)) groups.set(key, { bots, urls: [] });
    groups.get(key).urls.push(safeUrl(p.final_url));
  }
  return [...groups].map(([names, { bots, urls }]) => ({
    bots: names,
    urls: urls.join(', '),
    answers: bots.some((bot) => bot !== 'Google-Extended'),
    gemini: bots.includes('Google-Extended'),
  }));
}

// One prompt per failed check, whatever number of pages share it, in priority order.
export function fixPrompts({ result, locale }) {
  if (result.status !== 'ok') return [];
  const w = wordsFor(locale);
  const texts = PROMPTS[locale === 'ru' ? 'ru' : 'en'];
  const checked = checkedPages(result.pages);
  return CHECK_IDS.flatMap((id, i) => {
    const failing = checked.filter((p) => p.checks[i].status === 'fail');
    if (!failing.length) return [];
    const [lead] = failing;
    const url = safeUrl(lead.final_url);
    const origin = originOf(url);
    const lines = texts[id]({
      code: lead.checks[i].code,
      data: lead.checks[i].data,
      url,
      urls: failing.map((p) => safeUrl(p.final_url)).join(', '),
      closed: id === 'robots' ? closedPages(failing) : [],
      md: safeUrl(lead.checks[CHECK_IDS.indexOf('markdownUrl')].data.url ?? url),
      robotsUrl: `${origin}/robots.txt`,
      llmsUrl: `${origin}/llms.txt`,
    });
    return [{ id, number: i + 1, title: w.checks[id], text: lines.join('\n') }];
  });
}

// reports/<date>-agents.md: the table, then the prompts.
export function agentsDocument({ host, date, result, previous = null, compare = null, locale }) {
  const w = wordsFor(locale);
  const prompts = fixPrompts({ result, locale });
  const md = [`# ${host} · ${w.docTitle} ${date}`, '', ...body({ result, previous, compare, w })];
  if (prompts.length) {
    md.push('', `## ${w.docPrompts}`, '', w.docPromptsLead);
    for (const p of prompts) md.push('', `### ${p.number}. ${p.title}`, '', '```text', p.text, '```');
  } else if (result.status === 'ok' && result.pages.some((p) => p.state === 'ok' && !p.unknown)) {
    md.push('', w.docClean);
  }
  return md.join('\n') + '\n';
}
