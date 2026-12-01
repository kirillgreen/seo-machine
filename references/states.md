# Plain-language states

A non-expert reads the reports, PRs and chat, so every number carries one of five states, and a page waiting for its merge says «ждёт merge». Use the same words everywhere: the user learns them once. Always include the reason and the number.

| State | RU | EN | Use when | Never |
|---|---|---|---|---|
| Not connected | нет данных — не подключено | no data — not connected | The source (Search Console, analytics, signups, demand provider) is not set up or cannot be read | show 0, a dash or an empty cell |
| Too early | рано судить — N из M | too early — N of M | A sample is below the minimum (30 impressions per page, 14 days after publish, 100 impressions per query cluster) | draw a conclusion, rank or recommend from it |
| Submitted | отправлено <дата>, ещё не в индексе | submitted <date>, not indexed yet | A URL was sent to Google (sitemap) or IndexNow and Search Console does not yet report it indexed; reports, the track table included, keep saying it until the page is indexed | call it indexed or live in search |
| Holding | держу — причина | holding — reason | The machine deliberately does not act: unknown demand, a missing source for a claim, a cap reached, a lock held | stay silent about it |
| Error | ошибка — что сломалось и как починить | error — what broke and how to fix it | A call failed, a check could not run, the data is contradictory | retry silently forever, or hide it behind "no data" |

## Examples

- `CTR: нет данных — не подключено` (не `0 %`)
- `/blog/ser-vs-estar — рано судить — 12 из 30 показов`
- `https://example.com/blog/x — отправлено 14 октября, ещё не в индексе`
- `/blog/ser-vs-estar — ждёт твоего «ок»: PR #12 открыт с 3 ноября` (a page in an open PR; EN `waiting for your OK`; once the OK stands, `ждёт проверок` / `waiting for checks`; with `"merge_by": "owner"`, `ждёт merge` / `waiting for merge`)
- `Объём запроса «anki alternative» — держу: нет данных о спросе, гипотеза проверяется показами`
- `Search Console — у вошедшего аккаунта нет доступа к sc-domain:example.com; добавь его в Search Console → Настройки → Пользователи и разрешения или войди аккаунтом с доступом`
- `Search Console — Google не принимает нынешний вход в Search Console без своего проекта Google Cloud. Проще всего войти заново через окно Google: открой сессию с агентом и скажи «подключи Search Console». Если хочешь оставить нынешний вход, агент запишет проект Google Cloud, где включён Search Console API`

## Data freshness

Search Console's last 2–3 days are incomplete. Name them: «дни с 11 октября ещё неполные». Never compare a partial week with a full one.
