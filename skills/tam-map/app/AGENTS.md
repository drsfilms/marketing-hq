# TAM Map: reference for agents

TAM + signals app. It runs on Cloudflare through `shared/web` at the root of the skills repository: one Worker, one
container, an outside Postgres. `app.json` describes it; read `shared/web/README.md` before you change how it runs. One Node
process (`server.mjs`) serves the UI, the JSON API, the read-only team API and the inbound webhook, and runs the job
worker. The cron job (`cron.mjs daily`) only queues work; the worker runs it.

## Rules for changes

- **Every outside call goes through `lib/tools.mjs`** (`find()` for lookups, `write()` for language models). They use the
  shared client, draw on the job's `Budget` and write the ledger. The lookups, with their backups, are in
  `@app/client/steps`. Read an endpoint's schema and price with Monid's `/v1/inspect` before you add one.
- **A key names what it asks**, so a replayed job gets the paid answers back instead of paying again.
- A failed optional lookup never fails the account; only a reached spending limit stops the job.

## Model

- **Workspace** = one company you sell for (website, ICP, settings). Setup reads the website and writes the
  ICP, hiring roles, tools to watch, 2-3 custom yes/no signals and 3-5 proposed segments (one Claude Sonnet call,
  about $0.05).
- **Segment** = one search that adds companies to the TAM. **Test** adds the first 25; **Run all** adds the rest.
- **Account** = one company (unique per workspace by domain). Gets firmographics, signals, contacts, a fit score,
  a heat score, a tier, a rank.
- **Job** = queued work (`setup`, `segment`, `enrich`, `signals`, `fit`, `rescore`, `today`, `daily`), each with a
  spending limit in dollars ($1 when none is given). A job stops at its limit and keeps what it has. Running jobs heartbeat; a job without a heartbeat for 5 min
  is queued again, and idempotency keys make the replayed calls free.

## Sources (Build TAM)

| Source | First choice | Dollars | Backup |
|---|---|---|---|
| Firmographic search | `apollo /mixed_companies/search` (keyword tags, headcount, HQ) | 0.026 / 100 companies | `context.dev /company/search`, by words |
| Plain-English search | `context.dev /company/search` ("B2B companies that make fasteners") | 0.004 / 10 companies | `exa /search`, category company |
| Lookalikes of customers | reads each customer's site → Claude Haiku writes searches → plain-English search | 0.004 / 10 companies | the same |
| Import domains | customers, CRM, inbox | free | |

## Enrich and signals

`apollo /organizations/enrich` ($0.026): industry, headcount, revenue, funding rounds with investors, tech stack,
department headcount, 6/12/24-month headcount growth. When it is down: `datalegion /company/enrich/base`, plus a funding and
a tech stack lookup, without headcount growth. Signals are deduped; re-runs add no duplicates.

| Signal | Source | Dollars per account | Default weight |
|---|---|---|---|
| Demo request / sign-up / form / email reply / web visit | inbound webhook | free | 60 / 45 / 40 / 35 / 25 |
| Champion job change | LinkedIn profile + company page of each champion, weekly | 0.004 / champion | 40 |
| Funding round | enrich, the company search, and a check of all accounts for new rounds | in enrich; 0.026 / 500 accounts | 35 |
| Hiring for a role | `jobspipe /jobs/search`, backup `clay`; matched to the hiring roles | up to 0.01 | 30 |
| M&A | news events of the type acquisition | in news | 25 |
| Tech stack change | technologies, diff vs the last enrich | in enrich | 20 |
| News event | Google News + Claude Haiku (expansion, launch, leadership, partnership …) | 0.002 | 15 |
| Headcount growth | Apollo 12-month growth ≥ 15% | in enrich | 15 |
| Web traffic growth | Exa company search only, 3-month trend ≥ 30% | in the search | 10 |
| Uses a watched tool | technologies ∩ tools to watch | in enrich | 12 |
| Shared investor | investors of the funding rounds ∩ your investors | in enrich | 15 |
| Custom yes/no | `exa /answer` per question, answer + citations on the account | 0.005 / question | 15 |
| Warm path | LinkedIn `Connections.csv` per owner, matched by email domain then company name | free | 25 |

Buyers: `fuseai /people/search` by domain + the ICP buyer titles, up to 5 people, exact-domain matches only (up to $0.01).
Then the best `settings.buyerEmails` people without an address (default 1) get an email search: `anymailfinder` ($0.0195
when found), then the next finders. An address the finder is not sure of is checked.

## Scores

- **Fit** 0-100 = ICP rules 50% + Claude Haiku fit 50% → tier **A** ≥ 75 · **B** ≥ 55 · **C** ≥ 35 · **D**.
- **Heat** 0-100 = signal points × recency decay (half-life 30 days; static signals count once) → **Hot** ≥ 50 ·
  **Warm** ≥ 20 · Cold.
- **Rank** by 0.55 × fit + 0.45 × heat. Every score keeps its reasons (`fit_reasons`, `heat_reasons`).
- Weights, half-life and growth thresholds are editable per workspace (ICP & signals page).

## Daily refresh

**Off for a new workspace.** Turn it on with ICP & signals → Daily refresh → On, or
`node cli.mjs daily <ws> on`. Then every morning (time in `app.json`, job `daily`): new funding rounds,
enrich new tier A/B accounts, re-check signals on A/B accounts older than 7 days, rescore, and (when the Today
rules say so) build Today's list. All of it inside `settings.dailyBudget` (default $1 a day).

The app's timezone is the `daily` job's `timezone` in `app.json` (`APP_TIMEZONE` overrides). It sets the day
of Today's list and the time shown in the UI.

## Outbound layer

- **Today** = the morning list. Tier A+B accounts with a why-now signal in the last 30 days (decaying types) or
  a warm path, ranked by signal count, tier, priority. Per account: why today, 2-line summary, sources, best
  contact (a checked address first, then buyer-title order), subject + first email (one Claude Sonnet call per 5
  accounts), motion (warm path → Ask for intro, person tiers → Person, else Automated OK). **Nothing sends.**
  Approve / edit / Copy / Mark sent / Skip; then Interested / Meeting / Not interested. Approved drafts → CSV.
  About $0.03 per account. Open drafts expire after 7 days.
- **Touch cap**: every send is a touch. An account stays off Today for `cooldownDays` (45). List size =
  min(`todaySize` 25, cap − accounts sent to in 30 days − open drafts); cap = `monthlyCapPct` (10%) of the tier
  A+B market.
- **Offer tests**: offer lines rotate across drafts (`Hi {first}, {opener} {offer line} {cta}`). Contacts per lead
  = sends ÷ interested people. Too early < 1,000 sends · good < 500 · offer problem ≥ 2,000; after 14 days the
  bottom 60% of offers with 1,000+ sends get a kill flag.
- **Warm intros**: upload a LinkedIn `Connections.csv` per owner → `warm_path` signal + a forwardable intro ask.

## Public paths (own auth)

`publicPaths` in `app.json` opens only these; the rest needs the Cloudflare Access login.

**Read-only team API** `/v1/*`: `Authorization: Bearer tam_…` (keys on the Team API page or
`node cli.mjs key <name>`; SHA-256 stored, shown once, revocable). GET only, other methods → 405. `GET /v1` lists
the endpoints:

```
/v1/workspaces
/v1/workspaces/:slug/overview
/v1/workspaces/:slug/accounts        ?tier=A,B&heat=Hot,Warm&status&segment&state&city&industry&q&quadrant&signal=hiring,funding&sort=priority|heat|fit|name|movers|recent&limit≤5000&offset
/v1/workspaces/:slug/accounts/:id
/v1/workspaces/:slug/accounts.csv    same filters
/v1/workspaces/:slug/buyers.csv      ?tier=A,B&ok=1
/v1/workspaces/:slug/signals         ?type&days&tier&limit≤2000
/v1/workspaces/:slug/segments
/v1/workspaces/:slug/today
/v1/workspaces/:slug/offers
/v1/signal-types
```

**Inbound webhook** `POST /api/inbound/<token>` (token per workspace, shown and replaced on the Team API page).
Body: one event, an array, or `{ "events": [...] }` (≤ 500).

```json
{ "type": "demo_request|signup|form|email_reply|web_visit", "domain": "acme.com", "email": "a@acme.com",
  "company": "Acme", "detail": "pricing page", "url": "…", "at": "2026-11-20T15:00:00Z", "id": "dedupe-key", "source": "rb2b" }
{ "type": "email_sent", "email": "a@acme.com", "offer": 3, "id": "…" }
{ "type": "email_reply", "email": "a@acme.com", "outcome": "positive|meeting|negative|reply|bounced", "id": "…" }
```

`id` dedupes. A reply takes the offer of the last send to that person or account. Positive → ENGAGED, meeting →
OPPORTUNITY. RB2B, Vector, Cal.com, HubSpot, Zapier or any tool that can POST JSON can feed it.

## Terminal

```
node cli.mjs <cmd>
  workspaces | add <website> [--notes "…"] | segments <ws> | run <ws> <segment_id> test|all [--budget n]
  runall <ws> [--budget n] | job <ws> enrich|signals|fit|rescore [--tiers A,B] [--limit 25] [--types hiring,news] [--budget 1.50]
  top <ws> [n] | signals <ws> [n] | status <ws> | setup <ws> [--website url] [--reset]
  buyers <ws> [--tier A,B] [--ok] | today <ws> [--limit 25] [--budget 1] | drafts <ws> | offers <ws>
  daily <ws> on|off | key <name> | sql "<select …>"   [--out x.txt]
```

Budgets are in dollars. With `DATABASE_URL` the CLI works on that database and the web server runs the jobs. Without it, jobs
run in the CLI process on an embedded PGlite. On the deployed app, use the JSON API (`/api/…`, the routes at the top of
`server.mjs`) with `app.mjs call`.

## Tables

`workspaces` (icp, settings, inbound_token) · `segments` · `accounts` · `signals` · `contacts` · `geo` (geocode
cache) · `api_keys` · `ledger` (every paid call: what, dollars, job) · `jobs` · `offers` · `drafts` · `touches` ·
`connections`.

## Files

```
server.mjs        UI, JSON API, /v1, inbound webhook; starts the worker
cron.mjs          daily: queues one job per workspace with the daily refresh on
cli.mjs           terminal access
lib/tools.mjs     the shared client: lookups and language models, with the ledger
lib/sources.mjs   TAM sources + cost estimates
lib/icp.mjs       website → ICP, signals, segments
lib/signals.mjs   enrich, signal collectors, inbound, AI fit, rescoring
lib/score.mjs     pure scoring: fit rules, heat decay, priority, offer verdicts
lib/outbound.mjs  Today, touches, offers, warm intros
lib/runner.mjs    job queue, worker, spending limits
lib/views.mjs     read models for the UI and /v1
lib/geo.mjs       city / state → map point (Claude Haiku once, cached)
lib/tz.mjs        timezone + daily time from app.json
lib/db.mjs        Postgres (PGlite locally) + schema
public/index.html the UI (map shapes from us-atlas on jsDelivr)
test.mjs          offline tests (npm test)     smoke.mjs  read-only check of the image
```
