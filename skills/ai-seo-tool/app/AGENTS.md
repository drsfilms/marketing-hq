# AI SEO Tool: reference for agents

An SEO research and tracking app. It runs on Cloudflare through `shared/web` at the root of the skills repository: one Worker,
one container, an outside Postgres. `app.json` describes it; read `shared/web/README.md` before you change how it runs. One
Node process serves the page (`public/index.html`), the JSON API, the MCP server at `/mcp` and the job worker. Postgres holds
projects, saved runs, the lookup cache, rank history and AI answers.

The app needs the Cloudflare Access login. Only `/mcp` is public (`publicPaths` in `app.json`), and `lib/mcp.mjs` refuses every
request there without a bearer token made on the Agent access page.

## Rules for changes

- **Every outside call goes through `lib/tools.mjs`** (`find()` for a lookup that is cached, `fresh()` for one that is not,
  `write()` for language models). They use the shared client, draw on the job's `Budget` and write the ledger. The lookups, with
  their backups, are in `@app/client/seo` and `@app/client/steps`. Read an endpoint's schema and price with Monid's
  `/v1/inspect` before you add one, and keep `lib/prices.mjs` right: the page's estimates and the jobs' limits come from it.
- **Never write "not ranking" from one source.** `lib/rank.mjs` asks a second one first. A failed check stays empty.
- Google's APIs are read-only and free; they go through `@app/client/google`.

## Pages

| Page | What it does | US dollars |
|---|---|---|
| Site Explorer | Domain overview, up to 10k organic keywords, top pages by traffic, competitors, backlink summary, technologies | 0.24 per 1k keywords |
| Keywords Explorer | Seed → ideas (filtered to the seed's words), suggestions, related, autocomplete; volume, difficulty, CPC, intent, 12-month trend | 0.09 to 0.16 |
| SERP checker | Top 10–50 with real URLs, AI Overview, People Also Ask and features + **link barrier**: median and weakest referring domains on page 1 | 0.037 |
| Backlinks | Referring domains, backlinks with anchors, anchors, top linked pages, 24-month history, new / lost per month, profile next to competitors | 0.27 |
| AI mentions | Google AI Overview and ChatGPT answers that cite a domain or cover a keyword: questions, answers, cited sites, most cited pages | 0.54 |
| Keyword lists | Save keywords from any table, refresh their metrics, see who ranks for the list, send them to the rank tracker | 0.012 + 0.00012 per keyword |
| Project: Overview | One-page report, printable | free |
| Project: Keyword gap | You + 1–4 competitors → candidates → brand filter → Haiku fit check → score → link barrier on the top N → top-20 shortlist | 0.40 with one competitor + 0.13 each more + 0.04 per barrier keyword |
| Project: Link gap | Sites that link to competitors and not to you (one call per competitor + one for all of them) | 0.06 per call |
| Project: Rank tracker | Daily checks of the Google results, depth 10–100, competitor positions, 60-day history, import keywords from Search Console | 0.00015 per 10 results per keyword per day |
| Project: Search Console + GA4 | Clicks and impressions vs the previous period, almost-there queries (positions 8–20, non-brand), lost clicks, cannibalization, pages joined with GA4 sessions and key events | free |
| Project: Site audit | Own crawler with 36 rules and a diff against the last audit; Lighthouse on the top 4 pages. The crawler only calls public addresses (every redirect hop and sitemap URL is checked) | crawl free, Lighthouse 0.02 |
| Project: AI visibility | Buyer prompts × ChatGPT, Perplexity, Gemini, Claude (web search on) × runs + Google AI Overview: mention rate, share of voice, competitor wins, cited sites, trend | 0.0015 per answer, Claude 0.02 |
| Project: Local rank grid | Google Maps rank of one business for one keyword on a 3×3, 5×5 or 7×7 grid (matched by place id), and who ranks around it | 0.00015 per grid point |
| Agent access | Make and revoke MCP tokens; the `claude mcp add` line | free |
| Spending | Dollars by lookup, by day, by run | free |

Every paid lookup is cached in `lookups` with a time to live per tool, so opening a saved run again costs nothing.

## Projects and Google

A project is one domain plus up to 4 competitors, in one market: a location (DataForSEO code, default 2840 United States) and a language (en, es, de, fr, nl, it, pt; default = the location's own language). Every research page has the same two fields. On create, `setupProject` (lib/jobs.mjs):

1. Looks for a Search Console site and a GA4 property that match the domain (`lib/gsc.mjs` `sources()` / `detect()`), among
   those that `GOOGLE_CREDENTIALS` can read. No match = those pages say "not connected".
2. Reads the home page and writes a short "about" with Claude Haiku.
3. Suggests competitors: competing domains minus big generic sites, then Haiku keeps real business competitors. Only when the
   user gave none.

`GOOGLE_CREDENTIALS` is explained in `shared/web/README.md` under "Google Search Console and Analytics". After it is set, open
the project's Settings page and pick the site and property, or make the project again. Search Console data is two to three
days behind, so every period ends on the last day that has data.

## Schedules

`app.json` has two jobs. They only queue work; the web process's worker runs it, and `/api/busy` keeps the container up until it is done. The weekly audit and the weekly AI check are **off** for a new project (they cost money every week); turn them on in Settings, or with `UPDATE projects SET weekly_audit = true`, after the user says yes.

- `ranks` (`node cron.mjs daily`, 6am): rank checks for every tracked keyword.
- `weekly` (`node cron.mjs weekly`, Mondays 7am): site audit and AI visibility for projects that turned them on.

The timezone of each job is in `app.json`.

## MCP

- Endpoint `<app url>/mcp`: streamable HTTP, JSON-RPC (`initialize`, `tools/list`, `tools/call`), no sessions.
- Token: Agent access page (shown one time; only its sha256 is stored in `api_tokens`), or `node cli.mjs token "<name>"`.
- `claude mcp add --transport http ai-seo-tool <app url>/mcp --header "Authorization: Bearer <token>"`
- Tools: `list_projects`, `create_project`, `site_overview`, `keyword_research`, `serp_check`, `keyword_gap`,
  `backlinks`, `link_gap`, `ai_mentions`, `local_rank_grid`, `rank_tracker`, `track_keywords`, `search_console`,
  `site_audit`, `ai_visibility`, `keyword_lists`, `get_job`, `spending`.
- `create_project`, `site_overview`, `keyword_research`, `serp_check` and `ai_mentions` take optional `location` and `language`.
- A tool waits up to 50 s. A longer run returns a `job_id`; call `get_job` until it is done. Results are trimmed;
  `get_job` with `section`, `offset`, `limit` pages through the full tables.

## Terminal

`node cli.mjs <command>` on a machine that has the keys and `DATABASE_URL` in its environment. Against a deployed app, use the
API below.

| Command | Does |
|---|---|
| `projects` | List projects |
| `add <domain> ["comp1, comp2"] [location] [language]` | New project (Google match, about, competitors) |
| `domain <domain> [limit]` | Site Explorer |
| `keywords <seed> [limit]` | Keywords Explorer |
| `serp "<keyword>" [domain]` | SERP + link barrier |
| `gap <projectId> [perDomain] [barrierTop]` | Keyword gap → top 20 |
| `links <domain> [limit]` | Backlinks |
| `linkgap <projectId>` | Link gap |
| `mentions "<domain or keyword>"` | AI mentions |
| `local "<business + city>" "<keyword>" [size]` | Local rank grid |
| `track <projectId> "<kw>, <kw>"` | Add tracked keywords |
| `ranks <projectId> [check]` | Rank table (`check` runs a check first) |
| `audit <projectId> [maxPages]` | Site audit |
| `ai <projectId> [runs]` | AI visibility run |
| `gsc <projectId> [days]` | Search Console + GA4 summary |
| `token "<name>"` | Make an MCP token (printed one time) |
| `jobs`, `job <id>`, `spending`, `sql "<select>"` | Saved runs, spend, read-only SQL |

Research commands run inline, print JSON and save the run as a job, so it shows in the page too. The job is inserted already running, so the web worker never runs it a second time.

## API

`node shared/web/app.mjs call <app url>/api/…` signs in with a service token. A body makes it a POST.

| Call | Does |
|---|---|
| `POST /api/projects` `{domain, competitors, location, language}` | New project; returns `id` and `setupJob` |
| `POST /api/jobs` `{kind, projectId, input}` | Start a run; returns the job. Kinds: `domain` {domain, limit}, `keywords` {seed, limit}, `serp` {keyword, domain}, `gap` {perDomain, barrierTop}, `links` {domain, limit}, `linkgap`, `mentions` {target, limit}, `local` {business, keyword, size}, `audit` {maxPages}, `ai` {runs}, `rank` |
| `GET /api/jobs/<id>` | Status, progress, `usd`, result |
| `GET /api/projects`, `/api/projects/<id>/report`, `/ranks`, `/gsc?days=28`, `/ai` | Saved data, free |
| `POST /api/projects/<id>/tracked` `{keywords}` | Track keywords and check them now |
| `GET /api/google/sources` | Sites and properties the Google key can read |
| `GET /api/spending` | Dollars by lookup, day and run |

## Data (Postgres)

| Table | Holds |
|---|---|
| `projects` | Domain, competitors, brand terms, Google links (`gsc_site`, `ga4_property`), settings |
| `jobs` | Every run: kind, input, status, progress, result JSON, dollars (`usd`) |
| `lookups` | Cached answers (lookup + input, expiry). An answer from a backup that knows less is kept one day. Two callers in one process that ask for the same uncached lookup share one paid call |
| `spending` | One row per paid call: what, dollars, job, project |
| `tracked`, `ranks` | Tracked keywords and their daily positions (with competitors) |
| `prompts`, `ai_runs` | AI visibility prompts and every engine answer with its analysis |
| `lists`, `list_keywords` | Keyword lists |
| `api_tokens` | MCP tokens (sha256 only) |

## Code

- `server.mjs`: HTTP API, the page, `/mcp`, the worker (3 slots; `NO_WORKER=1` turns it off).
- `lib/seo.mjs` research, `lib/links.mjs` backlinks + link gap, `lib/mentions.mjs` AI mentions, `lib/local.mjs`
  rank grid, `lib/lists.mjs`, `lib/mcp.mjs`, `lib/gsc.mjs` Google, `lib/rank.mjs`, `lib/audit.mjs`,
  `lib/ai.mjs`, `lib/jobs.mjs` (queue, project setup, schedules), `lib/tools.mjs` (shared client, cache, ledger),
  `lib/prices.mjs` (estimates and limits), `lib/db.mjs` (schema; PGlite when there is no `DATABASE_URL`).
- UI source in `ui/` (clay-tables look). **Run `node build-ui.mjs` after you change `ui/`**; it writes `public/index.html`.
- `test.mjs`: offline (fixtures in `fixtures/` stand in for every tool, in-memory Postgres). `smoke.mjs`: read-only
  check inside the image.

## Limits and gotchas

- DataForSEO's Google results come back with `google.com/goto?...` links, so positions come from other sources first.
- Google returns at most 10 results per call; deeper checks page through.
- The link gap makes one call per competitor and one for all of them, because the shared-links report returns only sites that
  link to every target.
- There is no Google Business Profile data.
- A run stops at its spending limit (`spendingLimit()` in `lib/prices.mjs`) and says so.
- An AI visibility run where every request fails ends as an error; a run with some failures shows how many failed and counts only the answers that came back.
- The crawler's address check runs before each request; it does not pin the connection to the checked address, so a host that changes its DNS answer between the check and the request is not covered.
- Local grid matches the business by `cid` / `placeId`; a title match would count every branch of a chain. A point whose lookup failed shows "?", not "not found".
- The page polls jobs.
