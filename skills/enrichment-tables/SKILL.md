---
name: enrichment-tables
description: "When the user wants to enrich a list of people or companies, or asks for verified work emails, phone numbers, company data or AI research on every row: a Clay alternative, an email or phone waterfall over a CSV, a prospect list. Deploys a hosted, Clay-style enrichment table on the user's own Cloudflare account where each column runs once per row (find people or local businesses, an email waterfall with verification, firmographics, AI web research, first lines) and exports CSV. Lookups are paid through Monid, with no other vendor keys. By default ask for the website or ICP and build a 10-person demo from the terminal; do not send the user into the spreadsheet to set that up. For whole-market account lists, see tam-map."
argument-hint: "[website or ICP, e.g. \"https://acme.com\" or \"heads of growth in the US\" | path to a CSV]"
---

# Enrichment tables

A small web app the user deploys to their own Cloudflare account. It works like a Clay table:

- **Rows** are people or companies. They come from a CSV, from typing, or from a lead search (people by title, company and
  country, or Google Maps places).
- **Columns** run once per row: formulas, enrichments, waterfalls (try providers in order until one finds a value), AI
  prompts (with an optional web research agent), and HTTP calls.
- A cell's full result is JSON. Click a cell, then add any field of the result as its own column.
- **Auto-update** runs paid columns on new rows and when an input changes.

The app sits behind Cloudflare Access, so only the people the user allows can open it. Lookups are billed in US dollars to
the Monid wallet, AI columns to Cloudflare's AI Gateway.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

```
<skill-dir>/app/             the app
  app.json                   port, secrets, size
  packages/core              @app/core: domain logic, shared by the dashboard and the CLI
    src/migrations/          0001_enrichment.ts (up/down). The server applies it when it starts
    src/tables.ts            queue, money, change cursor
    src/worker.ts            left-to-right order, auto-update, resume after a deploy
    src/runner.ts            one cell: formula | enrich | waterfall | ai | http
    src/formula.ts           the expression interpreter
    src/template.ts          {{Column}} templates, JSON paths, CSV
    src/presets.ts           enrichment library and lead sources
    src/tools.ts             the shared client: Monid, AI Gateway, budgets
  packages/dashboard         Next.js. The spreadsheet at / and the /api catch-all
  cli.mjs                    the same operations for local work
  smoke.mjs                  read-only check inside the image
```

## Before you start

1. Check that Node 20.12+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`).
2. Test the app. It is offline and free: `node <repo>/shared/web/app.mjs test <skill-dir>/app`
3. Tell the user what it costs: the [table below](#cost), plus Cloudflare's Workers Paid plan and a small Postgres.
   Deploy only after they say yes.

## 1. Deploy

Follow "First deploy of an app" in the [README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN     # for the AI columns
```

Never print a secret or write it into a file. Turn on Cloudflare Access for the Worker; until then it answers 403. Do not
add `publicPaths`: the app has no login of its own.

Prove it before you hand it over, with the service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`:

```sh
$RUN call https://<app>/api/health
$RUN call https://<app>/api/meta
```

Running `deploy` again is an update. The database keeps every table, row and cell.

## 2. Build a table

Do this from the terminal. The spreadsheet is how the user looks at the list afterward. Do not ask them to click **New
table**, **Find leads**, or **Add enrichment** to create the demo. **Ask your agent**, in the top right of the app, copies
a prompt that says the same.

### Default: a 10-person demo

Unless the user already named the list, a CSV, or a column to run, ask one question before you write anything: their
website, or who they sell to (the ICP). A URL is for you to infer the buyer. Search for those buyers, not for the user's
own employees.

The search costs about $0.02 for 10 people. **Tell the user the cost and wait for a yes before you start it**, and again
before every paid column. Then create one table and search:

```sh
$RUN call https://<app>/api/tables '{"name":"Heads of growth"}'                       # returns the id
$RUN call https://<app>/api/tables/<id>/sources '{"source":"find_people","input":{"titles":"head of growth, vp growth","countries":"United States","limit":"10"}}'
$RUN call https://<app>/api/tables/<id>/changes                                       # until the source is done
```

Set the name, `titles` and `countries` (full names) from their answer. `domains` is a comma separated list of company
domains; leave it out for a title search. `about` takes anything else in plain English. Every input value is a string, and
`limit` stays `"10"` for the demo. One search returns 100 people at most; run several with different titles or countries for
more.

The app runs the search, so closing the terminal does not stop it. `error` means show that error and stop. When it is
`done`, read `/api/tables/<id>/export.csv` and reply with the app URL, the row count, and a few sample rows.

If they handed you a CSV instead of an ICP, skip the search and post it: `/api/tables/<id>/import` with
`{"csv":"<the file's text>"}`. It creates the text columns.

### A paid column

Create it without running it, ask for the estimate, tell the user, and run it after their yes:

```sh
$RUN call https://<app>/api/tables/<id>/columns '{"type":"enrich","name":"Company info","config":{"preset":"company","inputs":{"domain":"{{Domain}}"}}}'
$RUN call 'https://<app>/api/columns/<column>/estimate?mode=all'      # rows, total = usual price, max = the most it can be
$RUN call https://<app>/api/columns/<column>/run '{"mode":"first10"}'  # then "all", or "empty" for blanks and errors
```

`"auto_run":true` runs the column for new rows and changed inputs, which spends money without asking again. A formula
column always auto-runs, for free.

### What to add after the demo

Only after they want more. A cell runs only after every column to its left in that row is done, so inputs must sit to the
left:

1. **Enrich company (basics)** (`company`) on `{{Domain}}`, or **(full)** (`apollo_company`) for revenue and funding. List
   the fields to add as columns in `outputs`, such as `[{"name":"Industry","path":"industry"}]`.
2. **Find work email**, type `waterfall`: a step for each finder, with `verify` on. A good order is `anymail_email`,
   `datalegion_email`, `apollo_email`. `ok` stops the waterfall, `catch_all` is kept as a fallback, and `invalid` is
   dropped. When the table already has addresses, make `column_value` the first step. A formula column
   `{{Work email.verify}}` shows the result.
   `{"kind":"email","verify":true,"steps":[{"preset":"anymail_email","inputs":{"firstName":"{{First name}}","lastName":"{{Last name}}","domain":"{{Domain}}"}}]}`
3. **AI web research agent**, type `ai` with `"web":true` and output `fields` such as `what_they_sell, growth_signal,
   source_url`. Each field can become a column. An empty `source_url` means the agent did not read the signal on a page, so
   check it by hand.
4. **Use AI** for the first line, with `{{Research.what_they_sell}}` in the `prompt`. Ask for varied sentence structure, or
   every line comes out in the same shape.
5. **Export CSV**: `/api/tables/<id>/export.csv`.

`/api/meta` lists every enrichment with its inputs, price and endpoints, and
`/api/tables/<id>/guess?preset=<preset>` maps a table's columns to an enrichment's inputs. The same columns are in the app
under **Add enrichment**. Run 10 rows first, read the results, then run the rest.

Other column types:

- **Formula** (`{"expr":"…"}`): one expression, not arbitrary code. `{{Column}}` is the cell text, `{{Column.path}}` is a
  field inside a JSON result. Helpers: `domainOf emailDomain firstName lastName lower upper num empty`, plus comparisons,
  `&&` / `||`, and ternaries. "Describe it" writes the formula with AI.
- **HTTP API**: any URL per row, for webhooks or a CRM.
- **Custom endpoint**: any Monid endpoint: `{"preset":"custom","tool":"exa /answer","body":"{\"body\":{\"query\":\"…\"}}","maxUsd":0.006}`.
  Read its schema and price with Monid's `/v1/inspect` first.

Every column also takes a **Run condition** (`runIf`, a formula; the row runs only when it is true). Rows with empty
required inputs are skipped and cost nothing.

| What | Call |
| --- | --- |
| Tables, one table with its columns and what each cost | `GET /api/tables`, `GET /api/tables/<id>` |
| Rows | `GET /api/tables/<id>/rows?limit=50` |
| One cell with its full result and error | `GET /api/cells/<row>/<column>` |
| Stop a column | `POST /api/columns/<column>/stop` |

`call` takes the method before the body: `$RUN call https://<app>/api/columns/3/stop POST`.

## Cost

US dollars, from Monid's `/v1/inspect` on 2026-12-29. Every call carries a limit just above its price, so a price rise moves
on to the backup or fails the cell instead of costing more.

| Enrichment | First choice | Per row | When it is down |
| --- | --- | --- | --- |
| Find people (lead source) | `fuseai /people/search` | 0.0019 | another source, 0.002 |
| Preview people (lead source) | `apollo /mixed_people/api_search` | 0, last names hidden | |
| Local businesses (lead source) | `crawl4ai /google/maps-places` | 0.0001 per search | `anyapi /maps.search`, 0.0005, 20 places |
| Work email | `anymailfinder /find-email/person` | 0.0195 when found, already checked | the next finder |
| Work email | `datalegion /person/work-email` | 0.01 when found | the next finder |
| Work email | `outbound.dev`, `hunterio /email-finder`, `apollo /people/match` | 0.02, 0.0245, 0.026 when found | the next finder |
| Verify email | `anymailfinder /verify-email` | 0.0039 | `hunterio /email-verifier`, 0.01225 |
| Phone | `outbound.dev`, `anyapi /mobile_phone.ai_ark` | 0.05 when found, 0.084 always | each other |
| LinkedIn profile, company page | `anyapi /linkedin.profile`, `scrapecreators /linkedin/company` | 0.0015, 0.0019 | two other sources up to 0.005; `everyinfra` |
| Person by role | `fuseai /people/search` | 0.0019 | another source, 0.002 |
| Company, basics / full | `datalegion /company/enrich/base` / `apollo /organizations/enrich` | 0.01 / 0.026 | each other |
| Tech stack | `jobspipe /stack/scan` | 0.0098 | `dataforseo`, 0.012 |
| Funding | `anyapi /company_enrichment.aviato_funding_rounds` | 0.012 | `fundable`, up to 0.30 |
| SEO overview | `dataforseo /labs/domain-rank-overview` | 0.0121 | `everyinfra`, 0.0014 |
| Google search | `crawl4ai` | 0.0004 | `dataforseo`, 0.002 |
| Google news | `crawl4ai` | 0.0001 | `litescrape`, then `dataforseo`, 0.002 |
| Read a web page | `litescrape /web/fetch` | 0.0002 | `keenable`, 0.001 |
| Web answer | `exa /answer` | 0.005 | `litescrape`, 0.0002 |
| AI prompt | AI Gateway: Claude Haiku / Sonnet | about 0.0005 / 0.01 | another model |
| AI web research | the same, plus searches and pages | about 0.012 / 0.08 | another model |

**Every cell has a spending limit**: the price of each of its endpoints asked once, or $0.10 for an AI prompt and $0.25
for web research. `maxUsd` in a column's `config` sets another one. The app shows the usual price and the most it can be,
and asks before any run of one cent or more.

## How the worker runs

- `cells.status` is the queue: `queued → running → done | error | skipped`. Twelve lanes run at once, continuously.
- A cell is claimed only when no column to its left in the same row is queued or running, so `{{Column}}` inputs are final
  before a column reads them.
- When a cell finishes or a text cell is edited, every auto-update column that reads that column is queued for the same
  row. If that cell is already running, the result for the old inputs is dropped and the row runs again when the current
  attempt finishes.
- The dollars on a cell are the total spent across attempts, failed ones included.
- When an endpoint is down, gone or too slow, the app asks its backup. After three failures in a row it is asked last for
  ten minutes. In a waterfall the other steps are the backups. When nobody found a value and one provider was down, the cell
  is an error, not a blank, and **Run empty** tries it again.
- Every call carries an idempotency key built from a random per-database id, the row, the column, the attempt and the
  input, so a restart replays a finished lookup instead of paying again. Running a column again is a new, paid attempt. A
  deploy ends cells in flight; after 5 minutes with no heartbeat they are queued again with the same attempt.
- A lead search tags each imported row. Replaying that search after a restart does not insert the same people again, and
  does not rerun columns that already have a cell.
- "No match" is an empty cell, not an error, and usually free.
- A cell result over 400 KB is stored as a preview.

The answers of Anymail Finder, Hunter, Apollo's person match and `anyapi /linkedin.profile` were confirmed by a paid run.
The others follow Monid's documentation: run 10 rows and read them before a whole column.

## Add an enrichment

Read the endpoint's schema and price with `/v1/inspect`. If another app may need it, add the lookup with a backup to
`<repo>/shared/web/client/steps.js`. Then add an entry to `PRESETS` in `packages/core/src/presets.ts` with `inputs` (each
with a `match` regex that guesses which column to map), `routes`, `pick` (the path to the cell value), `outputs` (fields
offered as columns), and `rate`. Run the tests and deploy again. For a one-off, use a custom endpoint column instead. Do not
edit `0001_enrichment.ts` after it has been applied; add `0002_….ts` exporting `up` and `down`, and register it in
`packages/core/src/db/migrate.ts`.

## Done

Reply with the app URL and the health check. For the demo, also give the table name, the ICP or site you used, the row
count, and a few sample rows. If you ran paid columns, give filled cells and errors for each, the dollars spent, and, when a
column has errors, the error from one cell.
