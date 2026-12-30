---
name: tam-database
description: "When the user's sales team already has a list of target accounts (a TAM sheet, a CSV or XLSX export, HubSpot) and wants one shared account database for people and agents: one row per company with the source and date of every value, HubSpot stage and owner on each account so customers and open deals stay hidden, plays and a ranked list of accounts to work now, briefs and opening lines, and a read-only API their agents ask before they research anything. Deploys a hosted app on the user's own Cloudflare account. Importing and HubSpot are free; missing data costs about $0.001 to $0.03 a field group and is bought only after a dry run and an approved cap. To build a list from scratch from a website, see tam-map."
argument-hint: "[path to the TAM file, e.g. \"~/Downloads/tam.csv\"]"
---

# TAM Database

One place for a sales team's account data, so nobody buys the same data twice, no agent researches a customer, and every
number has a source and a date. A Next.js app serves the pages and the read API from one container; Postgres holds the
data. The pages are private behind Cloudflare Access. Lookups are paid in US dollars from the Monid wallet, and the
language model through Cloudflare AI Gateway. HubSpot is read with the user's own key and never written.

- **One account per domain**, with every value the team ever got. The current value follows fixed rules: a person's
  correction, then the TAM sheet, then a provider, then a guess of a model; between estimates the newest.
- **HubSpot on every account**: stage, owner and last contact, every morning and every hour in business hours. Customers,
  open deals, churned, disqualified and competitors are hidden from every list, export and API call unless asked for.
- **Ask first, buy last**: enrichment fills only missing or old fields of a chosen list, after a dry run with the cost, an
  approval and a hard cap. It starts switched off.
- **What to do with it**: plays, a ranked `/top` list with the reason to write now, a brief, and an opening line that uses
  only the company's own approved claims.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Before you deploy

Ask the user, in one message:

- Where is the account list (CSV or XLSX, with a domain or website column), and on which day was it made?
- The company's name and website, who buys, the competitors, two or three claims reps may make, and public customer
  stories with links. None is fine.
- Do they use HubSpot? Then they need a Service Key with read scopes, which a super admin makes in a minute. See
  [HubSpot](../../shared/web/README.md#hubspot). The app also works without it, but then it cannot hide customers.
- Optional, each with a key of their own: Factors (which companies visit the website), Store Leads, Primer (ad audiences).

Check that Node 22.13+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`). Tell the user the
[cost](#cost), plus Cloudflare's Workers Paid plan and a small Postgres. Deploy only after they say yes.

## The company's facts

The app is built with two config files in it, so work on a copy that belongs to the user, outside the skill:

```sh
mkdir -p apps && cp -R <skill-dir>/app apps/tam-database
```

| File | What it holds |
| --- | --- |
| `clients/company.json` | Name, site, own domains, one-liner, buyers and their titles, competitors, pains, approved claims (`value_props`), offers, customer stories (`proof`), page classes of the website. Every prompt, play, brief and opener reads it. The build stops while `name` is empty |
| `clients/hubspot.json` | Portal id (for links), sign-up form, `min_companies`, custom stages, the names of custom properties |

Read the user's website (home, pricing, customers, comparisons) and fill `company.json` in their words; the `_key` notes in
the file say what each one means. `value_props`, `offers` and `proof` hold only what the user confirmed, because openers
repeat them to prospects. A story needs a public `url`. Show the file to the user before you go on. All keys are explained in
`app/README.md`.

To update the code later, copy `<skill-dir>/app` over the folder again without `clients/`, and keep changes to `app.json`.

## Deploy

Follow "First deploy of an app" in the [README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=apps/tam-database; RUN="node <repo>/shared/web/app.mjs"
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN
export ADMIN_KEY=$(openssl rand -hex 24); printf %s "$ADMIN_KEY" | $RUN secret $APP ADMIN_KEY
printf %s "$HUBSPOT_TOKEN" | $RUN secret $APP HUBSPOT_TOKEN      # optional
```

`ADMIN_KEY` opens `/admin` and the admin commands; the user keeps it in their password manager. Never print a secret or write
it into a commit. Turn on Cloudflare Access for the Worker; until then the app answers 403. Only `/api/v1/…` is public, and
every call there needs a key of its own. The database is brought up to date each time the app starts, and data stays.

## Admin commands

They run in the deployed app and print here. The terminal needs `ADMIN_KEY` and the Access service token in
`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`:

```sh
ADMIN="node <skill-dir>/scripts/admin.mjs https://<app>"
$ADMIN import --file ~/Downloads/tam.csv --as-of 2026-01-31      # sends the file, then imports it
$ADMIN crm                                                       # HubSpot, now
$ADMIN admin stats
```

One command runs at a time. All of them are in `app/README.md`.

## First run

1. **Import the list.** `--as-of` is the day the list was made. The same file twice changes nothing. Rows without a usable
   domain wait in the review queue (`$ADMIN admin review`): show them to the user.
2. **Read HubSpot** with `$ADMIN crm`. It prints the HubSpot teams; run it again with `--ae-teams <ids>` for the teams whose
   owners are account executives. Set `min_companies` to half of the companies it read and deploy again: a later read with
   fewer counts as an outage and changes nothing. All of this is
   free. Only with paid lookups enabled does a model also read recorded sales calls and lost deals, about $0.001 each and
   at most $15 a month.
3. **Give out access.** `$ADMIN admin keys create --name "<person or agent>" --by "<admin>"` shows a read key once. Give the
   user `app/TEAM_ACCOUNT_DATABASE.md` with the app's URL filled in: teammates add it to their agent's instructions.
4. **Offer, do not start:** a trial of enrichment on 1 account and then 10, written openers for the top accounts
   (`$ADMIN openers --top 10 --dry-run`), and the optional jobs for Factors, Store Leads and Primer.

## Paid enrichment

Only with the user's yes, and never a whole segment at once:

```sh
$ADMIN enrich plan --domains brand.com --groups revenue,competitor_tech --stage trial_1 --by "<you>"      # a dry run
$ADMIN admin limits set --daily 1 --monthly 5 --by "<you>"
$ADMIN admin paid enable --by "<you>"
$ADMIN enrich approve --job 1 --cap 0.05 --by "<approver>" --text "<their yes, in their words>"
$ADMIN enrich run --job 1
$ADMIN enrich report --job 1
$ADMIN admin paid disable --by "<you>"
```

One account, a look at the result, ten accounts, another look, then small approved batches. A run stops before it could pass
its cap. **While paid lookups are enabled, everybody who can open the app can also press Enrich on an account page**, at most
$0.25 a time and within the daily and monthly limits, and the morning job reads new sales calls. Say so when you ask whether to leave it on.

## Cost

US dollars, list prices on 2026-12-29. `$ADMIN enrich prices` compares them with the live ones, free.

| What | First choice | Price | When it is down |
| --- | --- | --- | --- |
| Import, HubSpot, plays, `/top`, the API | | free | |
| Technologies on a website | Jobspipe | 0.0098 | DataForSEO, at most 0.0138 |
| Employees, LinkedIn page, founding year | Data Legion | 0.01 | Apollo, 0.026 |
| Revenue and funding | Apollo; for a Shopify store its own prices and visits | 0.026; 0.0006 | |
| Instagram followers; a web search; a question answered from the web | everyinfra; DataForSEO; Exa | 0.0006; 0.002; 0.005 | another source, at most 0.0022; 0.0023; 0.0058 |
| Find people by title | Fuse | 0.0019 a person | outbound.dev |
| Work email, only when found; check an email | Anymail Finder | 0.0195; 0.0039 | Data Legion; Hunter |
| Opening line for one account | AI Gateway: Claude Opus | 0.01 to 0.02 | Claude Sonnet, then Gemini |
| Read one sales call or lost deal | AI Gateway | about 0.001 | the next model in the list |

A new install spends nothing until paid lookups are enabled; only `openers` spends without that switch, with its own cap ($3 a
run, or `--cap`). The optional daily jobs have monthly limits in the code: $5 to find emails, $5 to check them, $20 for companies that visited
the website. The container (0.25 vCPU, 1 GB) wakes for the jobs and for visits.

## Rules

- **Answer from the database**, with source and date. A missing value is a gap or a refresh request, not a reason to call a
  provider.
- **Money needs a yes**: show the dry run and the cap. The approval is stored with the job in the user's words.
- **Hidden stays hidden.** Do not switch off the HubSpot exclusions to make a list longer.
- **Claims come from the user.** Never invent a claim, a number or a customer.
- **Nothing is pushed out.** The app does not write to HubSpot or to email tools, and to an ad audience only when the user
  turns on the Primer job.

## Limits

- One deploy is for one selling company. Segments are `ecommerce`, `saas` and `b2b`.
- HubSpot is the only CRM. Tested with stand-ins only, for HubSpot and for the answers of most lookups: start with one account.
- A file to import may have 95 MB. An admin command may take six hours. Its output is lost when the app restarts, its work
  is not.
- Team pages read with the app's own database login in read-only sessions. That guards against bugs, not against somebody who
  changes the code. `TEAM_DB_PASSWORD` gives them a login with fewer rights when the database allows it.
- The app does not know which teammate is signed in, so it logs a change as "<company> team".

## Files

```
scripts/admin.mjs                   runs an admin command in the deployed app
app/app.json                        port, secrets, the HubSpot jobs
app/clients/                        company.json and hubspot.json
app/packages/core/src/tools.ts      every paid lookup, its price and its limit
app/packages/core/src/tam/          import, current values, filters, enrichment, HubSpot, plays, openers
app/packages/core/src/migrations/   the database
app/packages/jobs/src/              the admin commands and the scheduled jobs
app/packages/dashboard/             the pages and /api/v1
app/README.md                       all settings and commands    app/TEAM_ACCOUNT_DATABASE.md   for teammates' agents
```

Read `app/AGENTS.md` before you change the code.

## Done

Reply with the app's URL, how many accounts were imported, how many matched HubSpot and how many are hidden as customers or
open deals, the rows in the review queue, the keys you made, and that paid enrichment is off.
