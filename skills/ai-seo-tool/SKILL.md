---
name: ai-seo-tool
description: "When the user wants keyword research, backlinks, rank tracking or an SEO audit, or asks what a competitor ranks for, which keywords or links they are missing, or why a page won't rank: an Ahrefs / Semrush alternative, keyword gap, link gap, local rank grid, an SEO MCP server for their agent. Deploys a hosted AI SEO Tool on the user's own Cloudflare account with Site Explorer, Keywords Explorer, a SERP checker, backlinks, AI mentions, daily rank tracking, a weekly site audit with Lighthouse, and Search Console + GA4 from Google's own APIs. Lookups are paid through Monid. By default ask for the domain and 2-4 competitors, run a site overview and the keyword gap, and give the shortlist. Say the cost before any run over $0.10. For AI answer tracking in depth, see ai-search."
argument-hint: "[your domain and competitors, e.g. \"acme.com vs rival.com, other.com\" | a keyword to research]"
---

# AI SEO Tool

An SEO app the agent deploys to the user's own Cloudflare account. One Node process serves the page, the JSON API, an MCP
server and the job worker. Postgres holds projects, every saved run, a cache of every paid lookup, rank history and AI
answers. The app sits behind Cloudflare Access, except `/mcp`, which refuses every request without a bearer token. Lookups
are billed in US dollars to the Monid wallet, language models to Cloudflare's AI Gateway.

The full reference (every page, MCP tool, API call, table and limit) is `app/AGENTS.md`.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Deploy

Check that Node 22.13+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`). Then follow "First
deploy of an app" in the [README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP                                     # offline and free
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN
$RUN secret $APP GOOGLE_CREDENTIALS < key.json     # optional: Search Console and GA4
```

Never print a secret or write it into a commit. Turn on Cloudflare Access for the Worker, with a bypass for `/mcp` only;
until then the app answers 403. Ranks are checked at 6am and the weekly jobs run on Monday at 7am, New York time. For another
zone, change both `timezone` values in `app.json` before you deploy. Running `deploy` again is an update; data stays.

The commands below use the app's API from a terminal, with the service token in `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`. A run answers with its job `id` at once and goes on in the app:

```sh
URL=https://<app>; $RUN call $URL/health
$RUN call $URL/api/jobs/<id>                       # status, progress, result and `usd`
```

## Where the data comes from

| Data | First choice | When it is down |
|---|---|---|
| Google results and positions, Maps rankings, suggestions | `litescrape` | `crawl4ai` or `dataforseo`, then `serpapi` |
| Keywords, rankings, competitors, difficulty, top pages | `dataforseo` | `ahrefs` and others where they have the same report |
| Backlinks, referring domains, anchors, link gap, history | `dataforseo` | `ahrefs` |
| AI mentions | `dataforseo` | none; the page says so |
| AI visibility answers | the public ChatGPT, Perplexity and Gemini apps through `anyapi` and `cloro`; Claude with web search | other sources of the same assistant |
| Fit checks, summaries | Claude through AI Gateway | another model |
| Clicks, impressions, queries, sessions, key events | Google's own Search Console and GA4 APIs, free | none needed |

"Not ranking" is written down only after a second source says so too. A failed check leaves the day empty.

Search Console and GA4 need the `GOOGLE_CREDENTIALS` secret; [how to make it](../../shared/web/README.md#google-search-console-and-analytics).
Without it every other page works and those pages say "not connected".

## Default run


1. **Ask first.**
   - Their domain, and 2-4 real business competitors (not big generic sites). If they have none, the app suggests
     some; check the suggestions with the user.
   - The country and language they sell in (default United States, English).
   - Their timezone, for the daily rank check.
   - Do they want Search Console / GA4 connected? It is free, and it is their real data.
2. **Deploy** (once per account, after their yes). Give the user the URL.
3. **Make the project** (about $0.02):
   `$RUN call $URL/api/projects '{"domain":"acme.com","competitors":["rival.com","other.com"],"location":2840,"language":"en"}'`.
   It returns the project `id` and `setupJob`. Setup finds the Search Console site and GA4 property and writes a short
   "about". Say what it found.
4. **Run the first research** (say the cost first, about $1.10 with two competitors):
   - Where they stand now, about $0.24: `$RUN call $URL/api/jobs '{"kind":"domain","projectId":1,"input":{"domain":"acme.com"}}'`
   - The keyword gap and the top-20 shortlist, about $0.85:
     `$RUN call $URL/api/jobs '{"kind":"gap","projectId":1,"input":{"barrierTop":10}}'`
   - With Search Console, free: `$RUN call $URL/api/projects/1/gsc` gives almost-there queries and lost clicks.
5. **Report.** The app URL, the 5 keywords to go after first and why (volume, difficulty, fit, the referring
   domains page 1 needs), the almost-there queries, and what each page of the app is for.
6. **Offer, do not start:** the weekly site audit and weekly AI check are off for a new project; turn one on in Settings only
   after the user says yes to the weekly cost. Also offer tracking the shortlist in the rank tracker ($0.00015 per keyword
   per day at top 10), a site audit, AI visibility prompts, a link gap, the local grid for a business with a Maps listing,
   and an MCP token so their coding agent can use the app.

## What the user sees

- **Research** (sidebar): Site Explorer, Keywords Explorer, SERP checker, Backlinks, AI mentions, Keyword lists.
  Every keyword table can save rows to a list or send them to the rank tracker.
- **Projects**: Overview (printable report), Keyword gap, Link gap, Backlinks, Rank tracker, Search Console,
  Site audit, AI visibility, Local grid, Settings (competitors, brand terms, location and language, Search Console site and
  GA4 property, rank depth, weekly audit and AI check on / off).
- **History** on every research page: past runs open again for free.
- **Agent access**: make or revoke MCP tokens, with the `claude mcp add` line. **Spending**: dollars by lookup and day.

## MCP

`claude mcp add --transport http ai-seo-tool <app url>/mcp --header "Authorization: Bearer <seo_…>"`

Make the token on the Agent access page (shown one time). 18 tools: projects,
site overview, keyword research, SERP check, keyword gap, backlinks, link gap, AI mentions, local rank grid, rank
tracker, track keywords, Search Console, site audit, AI visibility, keyword lists, get job, spending. A long run
returns a `job_id`; call `get_job` until it is done.

## Costs

US dollars, from Monid's `/v1/inspect` on 2026-12-29. The page shows the estimate before every run, and each run stops at its
own limit: twice the estimate plus $0.25, which leaves room for some dearer backups.

| Run | About |
|---|---|
| New project | 0.02 |
| Site Explorer | 0.24 per 1,000 keywords |
| Keywords Explorer | 0.09 for 100 keywords, 0.16 for 300 |
| SERP check with link barrier | 0.037 |
| Keyword gap | 0.40 with one competitor, 0.13 for each more, 0.04 per keyword checked for the link barrier |
| Backlinks | 0.27 |
| Link gap | 0.06 per competitor, and 0.06 once for all of them together |
| AI mentions | 0.54 |
| Rank tracker | 0.00015 per keyword per day per 10 results of depth |
| Site audit | crawl free, Lighthouse 0.02 for the top 4 pages |
| AI visibility, per answer | ChatGPT 0.0015, Gemini 0.0016, Perplexity 0.0025, Claude 0.02, AI Overview 0.00015 |
| Local rank grid | 0.004 for 5x5 |
| Search Console + GA4, opening saved runs | free |

## Rules

- **Money first.** Say the cost before a run over $0.10, and before anything that repeats (tracking, weekly
  AI checks). Get a yes. A saved run opens for free; do not run it again.
- **Recurring costs are opt-in.** New projects have the weekly audit and weekly AI check off. Rank tracking starts only for keywords someone adds.
- **Small first.** Track 10–20 keywords, not hundreds. Run AI visibility with a few prompts and 1 run before 3.
- **Competitors are businesses.** Drop generic sites (Wikipedia, Reddit, YouTube, Stack Overflow, big news) from
  a competitor list; they make the gap noise.
- **Tokens are secrets.** Keep MCP tokens out of commits, logs and chat. Revoke one the user no longer needs.
- **Use Search Console for their own site.** It is real data; the traffic numbers of every other source are estimates.
  Say which one a number comes from.

## Limits

- No Google Business Profile data. The local grid uses Maps results.
- A long run returns a job id; poll it.
- AI mentions has no second source. When it is down, the run fails and says so.
- The answer of most endpoints follows Monid's documentation and was not seen in a paid run. Start with one small run of each.

## Files

```
app/server.mjs        page, JSON API, /mcp, job worker
app/lib/seo.mjs       Site Explorer, Keywords Explorer, SERP + link barrier, keyword gap
app/lib/links.mjs     backlinks explorer, link gap
app/lib/mentions.mjs  AI mentions
app/lib/local.mjs     local rank grid
app/lib/lists.mjs     keyword lists
app/lib/rank.mjs      rank tracker
app/lib/gsc.mjs       Search Console + GA4 from Google
app/lib/audit.mjs     crawler, 36 rules, Lighthouse
app/lib/ai.mjs        AI visibility engines and analysis
app/lib/mcp.mjs       MCP server and tokens
app/lib/jobs.mjs      job queue, project setup, schedules
app/lib/tools.mjs     the shared client: lookups and language models, with cache and ledger
app/lib/prices.mjs    what a run costs, and its limit
app/lib/db.mjs        Postgres schema
app/ui/               page source (run node build-ui.mjs after a change)
app/app.json          port, secrets, public path, jobs
app/cli.mjs           the same operations for local work
app/cron.mjs          daily + weekly jobs (queue work for the worker)
app/test.mjs          offline tests with fixtures (npm test)
app/smoke.mjs         read-only check of the image
app/AGENTS.md         the full reference
```

## Done

Reply with the app URL, the project id, what Google data was found, the top 5 keywords with their numbers,
the dollars spent, and what you offered to set up next.
