// A pain and interest map that passes `checkPainMap`, and the parts a test breaks.

export const url = (i) => `https://forum.invalid/t/${i}`;

// The voice-of-the-customer thread (01) holds the quotes the report cites, with their links.
export const THREAD = (n) => [
  `# Thread ${n}`,
  '',
  `- A finding ([source](${url(`${n}-1`)}))`,
  `- Another ([source](${url(`${n}-2`)}))`,
  `- A third ([source](${url(`${n}-3`)}))`,
  ...(n === 1 ? Array.from({ length: 8 }, (_, i) => `- «Я читаю, но не могу закончить книгу ${i}» ([форум](${url(`q${i}`)}))`) : []),
  '',
  '## What we could not verify',
  '',
  '- the prevalence',
  '',
].join('\n');

export const QUOTES = Array.from({ length: 8 }, (_, i) => `- «Я читаю, но не могу закончить книгу ${i}» ([форум](${url(`q${i}`)}))`);

export function reportText({ quotes = QUOTES, levels = true, unreliable = true } = {}) {
  return [
    '# Читатели бросают на середине',
    '',
    '## Их словами',
    '',
    ...quotes,
    '',
    '## Цифры, которые выдерживают проверку',
    '',
    '| Что меряет | Цифра | Источник | Уровень |',
    '| --- | --- | --- | --- |',
    `| Дочитывают книгу | 40 % | [опрос](${url('n1')}) | ${levels ? 'самоотчёт' : 'опрос издателя'} |`,
    `| Возвращаются в приложение | 12 % | [AppMagic](${url('n2')}) | платформа |`,
    '',
    ...(unreliable ? ['## Цифры, которые не держатся', '', '- **80 %** бросают книгу на первой главе — первоисточник не найден', '- «Чтение 6 минут снижает стресс на **68%**» — пересказ без исследования', ''] : []),
    '## Насколько можно доверять карте',
    '',
    'Выборка смещена к отзывам.',
    '',
  ].join('\n');
}

// Writes a passing map into a workspace folder.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function writeMap(ws, { threads = 6, report = reportText(), reportName = '2026-11-20-pain-map.md' } = {}) {
  await mkdir(path.join(ws, 'research', 'pain-map'), { recursive: true });
  await mkdir(path.join(ws, 'reports'), { recursive: true });
  for (let i = 1; i <= threads; i++) await writeFile(path.join(ws, 'research', 'pain-map', `0${i}-thread-${i}.md`), THREAD(i));
  if (report !== null) await writeFile(path.join(ws, 'reports', reportName), report);
}
