# connect

Connects the sources the numbers come from. Every connection ends with a verify-after line in the user's language. It is either «GSC читает N строк» or the state that applies (`references/states.md`). Never report a connection without reading data back through it.

## Search Console

`track` tries the tiers in order and uses the first that works. You only need to set up a tier when none works yet: the track report then says «нет данных — не подключено» and names the command. `"gsc": "later"` in `config.json` (the owner said «не сейчас») stops every script from trying any tier; when the owner connects, replace it with `{}` before the first `track`, which then writes `property`.

### Tier 1 · existing gcloud credentials

A user who already has gcloud Application Default Credentials with the `webmasters` scope needs nothing more. Check with `track`. If the report reads data, Search Console is connected. When Google asks for a quota project, the scripts report `GSC_QUOTA_PROJECT`: set `gsc.quota_project` in `config.json` to the id of a Cloud project where the Search Console API is enabled. `GSC_NO_ACCESS` is the other 403: the signed-in account is not a user of the property, so add it in Search Console → Settings → Users and permissions, or sign in with an account that is. Signing in again with the same account fixes neither.

Most people do not have this, and the default gcloud client is blocked for Search Console scopes. Do not send a non-developer down the gcloud path; use tier 2.

### Tier 2 · their own OAuth client (about 8 steps, once)

The user creates a Desktop OAuth client in their own Google Cloud project. Nothing is shared with anyone. Guide them one step at a time, and wait for «готово» between steps:

1. Open https://console.cloud.google.com/projectcreate, create a project (any name), then select it.
2. Enable two APIs: Search Console API and Site Verification API, both at https://console.cloud.google.com/apis/library.
3. Set up the consent screen under Google Auth Platform → Branding: app name and the user's email. Under Audience, choose External.
4. **Publish the app: Audience → Publish app → "In production".** It stays unverified, which is fine for a single user. In Testing mode Google expires the refresh token after 7 days and the weekly loop breaks. The consent screen will show an "unverified app" warning. That is expected: the user is approving their own app.
5. Under Data access, add the scopes `https://www.googleapis.com/auth/webmasters` and `https://www.googleapis.com/auth/siteverification`.
6. Create the client: Clients → Create client → **Desktop app**. Download the JSON.
7. Run `node <skill-dir>/scripts/gsc-auth.mjs --site <host> --client <path-to-downloaded.json>`. A browser opens. The user signs in with the Google account that owns the site in Search Console, clicks "Advanced → Go to (app)", and approves.
8. The script stores the token in `~/.config/seo-machine/<host>.json` (readable only by the user) and prints `GSC: <n> properties · <property>`. Delete the downloaded JSON or keep it private. It is the user's own client, but it is still a credential.

If the script prints `no property for <host>`, the site is not in this account's Search Console. Either they signed in with another account, or the property must be added: a URL-prefix property verified by an HTML file that ships in the setup PR. A domain property needs a DNS record and stays a manual step.

### A site on a hosted platform

A store on Shopify or a site on Framer, Webflow, Tilda or Wix has no repo, so there is no setup PR and no file at the site root to verify with. Two ways work:
- **A domain property.** In Search Console, add the domain (`example.com`, no `https://`). It shows a TXT record; the owner adds it in the DNS settings where the domain lives (the registrar, or the platform's domain settings when the domain was bought there) and presses Verify. DNS can take from minutes to a few hours. A domain property also covers `www` and every path, which is what `track` wants.
- **The platform's own Google connection,** when it has one: a field in the site settings for Google's verification tag, or an app that connects Search Console. Use it when the owner already has it set up.

Either way, the owner does it in their own accounts; you give the steps one at a time and read the property back with `track` afterwards.

Errors and what to say:
- `AUTH_BAD_CLIENT`: they downloaded a "Web application" client; create a Desktop app client.
- `AUTH_DENIED`: they declined on the consent screen; run it again.
- `AUTH_NO_REFRESH`: Google remembered an earlier approval. Remove the app at myaccount.google.com → Security → Third-party access, then run it again.
- `AUTH_TIMEOUT`: the browser step took over 5 minutes; run it again.

## IndexNow

IndexNow tells Bing, Yandex, Naver, Seznam, Amazon and Yep about new and changed pages in one call. Google does not take part. Google learns from the sitemap and Search Console.

- If the product already pings IndexNow in its own code, do nothing. `detect` sees it when the product's package has a file named after IndexNow (`stack.indexnow` in `inventory.json`, `surface.md` «After deploy»), and `publish` then leaves pinging to the product; `"indexnow": { "product_pings": true }` says the same when the owner tells you so. Nobody is asked: a second ping does no harm. A ping the team runs by hand does not count: the machine pings after each of its merged pages.
- Otherwise, the setup PR adds a key file `<key>.txt` at the site root, containing the key. Store the key in `config.json` as `indexnow.key`. The key is public by design.

## Conversions

The question behind everything is whether search brings users, not only visitors.

- Every machine page's CTA carries `?ref=seo-<page-id>`. The product must store `ref` at signup. If it does not, the report shows «Конверсии: нет данных — не подключено» with the exact fix: one field captured on the signup route. Offer that fix as its own PR.
- **An app whose conversion is an install from the App Store or Google Play** loses `?ref=` at the store, so installs are counted through the store's own campaign marks. On the App Store the page's link carries `pt=` (the provider token) and `ct=` (the page's campaign), and `track` reads installs per page from App Store Connect itself («App Store installs» below). Google Play stays out of scope for the scripts: its mark is `referrer=utm_source%3Dseo-<page-id>` on the store link, which Play Console reports and the app reads through the Install Referrer API, and the owner exports installs per campaign into `imports/`, with the campaign in a `ref` column. Until a source fills it, the line stays «нет данных — не подключено»; say once under «Что нужно от тебя» what would fill it.
- Until an analytics adapter exists, the user exports signups as a CSV (from the product's admin, a database query or a spreadsheet) into the workspace's `imports/` folder. `track` reads every top-level `.csv` file there that has a ref column, up to 20 MiB each. What the export needs:
  - **Columns,** matched case-insensitively:
    - `ref` or `utm_source` (required);
    - optionally `signups` or `registrations`, `cta_clicks` or `clicks`, and `date`, `created_at` or `timestamp`.
  - **Row shapes:**
    - One row per signup: no count columns. Each row is one signup.
    - One row per ref with counts: the values are summed. Counts are plain non-negative integers, with no thousands separators.
  - **Format:** comma, semicolon or tab separated. A UTF-8 BOM is fine.
  - **Dates:** must start with `YYYY-MM-DD`. Only rows inside the report window count. Without a date column, everything is counted over all time and the report says so.
  - **Privacy:** only refs, counts and dates reach the report. Other columns, emails included, are read and dropped.

### App Store installs

For an iOS app, `track` reads first-time downloads per page from the App Store Connect API (Analytics Reports) and shows them in the report's «Установки» column (`references/track.md`). Each page's App Store link is `https://apps.apple.com/app/id<app id>?pt=<provider token>&ct=<campaign>`, never `?ref=`, which the App Store drops. The campaign is `seo-<page-id>`; Apple keeps 30 characters of it, so a longer page id gets a short form that ends in a 4-character hash, and a page whose token another page's campaign already matches (in any case) gets a salted one, so no two pages share installs. `pr.mjs open` records the campaign in the page's `pages.json` row as `campaign`, once, and `validate-page` names the exact link a page must carry: one `pt=`, one `ct=`, no `ref=`. A store link to another app is left alone.

The owner sets it up once, in their own account; give the steps one at a time. The track report's need lines send the owner here with two phrases: «подключи App Store Connect» means these steps, «запусти отчёт App Store» means step 4 alone.
1. **config.json:** `"conversions": { "type": "app_store", "app_id": "<the digits after id in the store link>", "provider_token": null, "campaign_prefix": "seo-" }`, and the App Store link in `next_step_links` written bare, `https://apps.apple.com/app/id<app id>`.
2. **The provider token:** App Store Connect → the app → Analytics → Acquisition → Campaigns → «Generate campaign link». The number after `pt=` in the link it makes goes into `provider_token`. Until it is there, `validate-page` warns `app_store_pt`, the links carry `ct` alone, and the track report asks the owner for it once.
3. **An API key for the start:** App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys, a new key with the Admin role. Only an Admin key can start the report in step 4, and it is needed for that one command alone. Apple lets the owner download its `.p8` file once. It stays in the owner's own secret store, never in the workspace: three environment variables point to it, `ASC_KEY_ID` (the key's id), `ASC_ISSUER_ID` (the issuer id above the keys) and `ASC_KEY_PATH` (the path to the `.p8` file). With several apps on one machine, `conversions.asc_env` renames them: `"asc_env": { "key_path": "BOOKS_ASC_P8" }`. The scripts read the key file only to sign a token and never print, copy or write it; the scheduled run's profile denies reading any `.p8`.
4. **Start the report, once, in a session with the owner:** `node <skill-dir>/scripts/track.mjs --site <host> --setup-app-store` asks App Store Connect to collect the app's reports from now on. It prints `ASC_SETUP_CREATED` or `ASC_SETUP_EXISTS` and exits 0; `ASC_SETUP_FORBIDDEN` means the key can read but is not Admin, `ASC_SETUP_NO_ACCESS` that the key has no access to reports at all, `ASC_SETUP_NO_KEY` that the variables are not set, and the line under the code says the fix in the owner's words. `track` never starts the report itself: with none running, its need line asks for this step. A scheduled run never runs it: the script refuses under `SEO_MACHINE_UNATTENDED` and the run profile denies it.
5. **A key for the reads:** once the report is started, the owner makes a second key with the Sales and Reports role, points the three variables at it, and may revoke the Admin key (Users and Access → Integrations). Every scheduled `track` reads with that key; a restart after Apple stops the report (step 4 again) needs an Admin key for that one command.
6. **Wait 24–48 hours.** Apple makes the first report a day or two after the request; until then the column reads «данные появятся через 1–2 дня после подключения». Verify-after: the next `track` report shows a number or «меньше 5 — Apple не показывает» in «Установки».

What the numbers are: first-time downloads of the app with the page's campaign (no redownloads, no updates) from the «App Downloads Detailed» report. Track downloads the weekly and daily report files that may hold a day of the window and counts each row by its own `Date`: a row outside the window is left out, and a day two files give counts once. Days inside the covered range with no rows are named under the table; a file that fails to load is skipped, and the report says its numbers may be low. Apple shows no count below 5 users and adds noise to its reports, so a quiet page reads «меньше 5 — Apple не показывает» and small numbers are approximate; the report says so under the table, with the pages' share of all the app's first-time downloads. Downloaded reports are kept in `data/asc/`, added to the workspace's `.gitignore` when it has one, and never downloaded twice. Apple stops a report nobody read for a long time; the need line then says so, and `--setup-app-store` starts it again. When App Store Connect does not answer (a rate limit, a 5xx, a dropped connection), track tries three times, then the need line reads «App Store Connect сейчас не отвечает: установки появятся в следующем отчёте» and the report is written as usual. Without the key, the conversions line stays on the `imports/` path above and the need line asks the owner to connect App Store Connect.

## Demand data provider

Keyword volumes help rank ideas but never gate the method. The user chooses, and the choice goes into `config.json` as `demand.provider`.

| Provider | Cost | What it adds |
|---|---|---|
| `free` (default) | 0 | Search Console queries, Google/Bing autocomplete (unofficial, small and paced), SERP reading, competitor sitemaps. Volumes read «нет данных» in Google markets; in Russian markets `demand.mjs bukvarix` adds free Yandex frequencies (`references/research.md`) |
| `dataforseo` | their own API key; a 200-keyword run costs under $1; $50 minimum top-up | monthly volumes for the clustered queries (`demand.mjs volumes`), a competitor's ranked keywords (`competitors`, ≈ $0.06 for 500 rows) and results pages with «People also ask» (`serp`, ≈ $0.002 a query); the same caps cover all three |
| `openseo` | the OpenSEO MCP in their agent: hosted ($10/month plus a markup on data calls) or self-hosted with their own DataForSEO key | the same data through MCP tools |

With `dataforseo`, the volumes for the clustered queries come from one command:

```
node <skill-dir>/scripts/demand.mjs volumes --site <host> [--yes]
```

- Without `--yes` it is a dry run. It prints the estimate (requests, keywords, dollars), the skipped counts and every check the `--yes` run would fail (no caps, an estimate above a cap, no credentials), plus any reservation left in `spend.json` (below), sends nothing and writes nothing. Fix what it lists, show the estimate to the user and ask before you add `--yes`.
- With `--yes` it spends the user's money, so it runs only within two caps in `config.json`: `demand.cap_per_run` and `demand.cap_per_month`, both in USD. Without both caps it refuses. It also refuses when the estimate is above the run cap, or this month's spend plus the reservations in flight plus the estimate is above the month cap.
- The estimate uses `demand.price_per_request` (USD per request of up to 1,000 keywords; 0.09 when unset, DataForSEO's Live price on 2026-11-29: a flat price per task, so the estimate matches the charge). Prices (`price_per_request`, `price_serp`, `price_ranked_call`, `price_ranked_row`) must be numbers above 0 and caps numbers ≥ 0, both at most 1,000,000,000; anything else stops the run before it sends a request. DataForSEO's answer carries the real cost, so the caps are checked again before every request against the higher of the price and the highest cost charged so far in the run. The run stops before a request that could cross a cap.
- Before each request the run reserves its projected cost in `spend.json` (`months.<YYYY-MM>.reserved`: `id`, `pid`, `usd`, `at`), and the month cap counts every run's reservations, so two runs in parallel can never both pass it. The answer settles the reservation: the real cost goes to `usd` and `requests`, even when the request then fails. A request that charged nothing frees its reservation. A month entry whose `usd` is not an amount stops every paid run with `DEMAND_LEDGER_BAD`.
- Every write holds `spend.json.lock`, which names the holder's pid. A lock whose pid is no longer running (or, with no readable pid, older than 30 seconds) is taken over by one run; a lock held by a live run for over 10 seconds stops the charge with `DEMAND_LEDGER_LOCKED`. If the answer came but `spend.json` still cannot be written after three tries, the run keeps the paid data, writes the amount to `log.md` and stderr, and stops.
- A run that crashed mid-request leaves its reservation behind. The estimate run names it (`DEMAND_RESERVED`: amount, pid, time) and it keeps counting against the month cap. To clear it, check that no `demand.mjs` with that pid is running (`ps -p <pid>`), then delete that entry from `months.<YYYY-MM>.reserved` in `spend.json`; if `log.md` says its charge was not recorded, add that amount to `usd` and 1 to `requests` instead. A run that sent anything ends with one line in `log.md`: requests, volumes filled, keywords with no data, spend, and the error when it stopped.
- Every keyword DataForSEO answered gets `volume_checked` in `keywords.csv`, with or without a volume. A keyword with no data is not paid for again for 30 days. The free `bukvarix` run stamps only the rows it filled, so its misses stay open for a paid run.
- The login and password come only from `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` in the environment. The script never writes or prints them. Never store them in the workspace; they live in the environment or the user's own secret store.
