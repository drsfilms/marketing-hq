---
name: ai-search
description: "When the user wants to be named and cited in AI answers, or asks whether ChatGPT, Google AI Overviews, AI Mode, Gemini, Copilot, Perplexity or Claude recommend them, who AI names instead, or which pages AI cites: AI search visibility, GEO / AEO, AI share of voice, AI referral traffic, a Profound / Peec / Otterly alternative. Deploys a hosted AI Search app on the user's own Cloudflare account (plus an MCP server) that runs real buyer prompts on every engine, reads each answer for mentions, position, sentiment, citations and wrong facts, joins GA4 and Search Console, checks the site and AI crawlers, and turns it into a ranked action plan with drafted fixes, outreach and a recheck. By default ask for the domain and competitors, deploy, say the cost, and run the first check. For classic keyword and backlink research, see ai-seo-tool."
argument-hint: "[the brand's domain and competitors, e.g. \"acme.com vs rival.com, other.com\"]"
---

# AI Search

The whole AI-search job in one app the agent deploys to the user's own Cloudflare account: research what buyers ask, measure
every engine, find what is wrong (content, off-site, technical, facts, developer docs), draft the fixes, and recheck after they
ship. One Node process serves the page, the JSON API, an MCP server and the job worker. Postgres holds brands, prompts, every
answer, cited sources, jobs and what was spent. The app sits behind Cloudflare Access, except `/mcp`, which refuses every
request without a bearer token, and the log and conversion endpoints, which need a private token. Lookups are billed in US
dollars to the Monid wallet, language models to Cloudflare's AI Gateway.

The full reference (engines, how an answer is read, metrics, schedules, MCP tools, API, limits) is `app/AGENTS.md`.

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

Never print a secret or write it into a commit. `INSTANTLY_API_KEY`, `GITHUB_TOKEN`, `CURSOR_API_KEY` and `AIV_WEBHOOK_SECRET`
are optional too, each for one button; `app/AGENTS.md` lists them. Turn on Cloudflare Access for the Worker, with a bypass for
the paths in `publicPaths` of `app.json` only; until then the app answers 403. The daily job runs at 6am New York time; for
another zone, change `timezone` in `app.json` before you deploy. Running `deploy` again is an update; data stays.

The commands below use the app's API from a terminal, with the service token in `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`. A job answers with its `id` at once and goes on in the app:

```sh
URL=https://<app>; $RUN call $URL/health
$RUN call $URL/api/jobs/<id>                       # status, progress, result and `usd`
```

## Where the data comes from

| Data | First choice | When it is down |
|---|---|---|
| ChatGPT, Gemini, Copilot, Perplexity, AI Overview, AI Mode answers | the logged-out apps through `anyapi`, `cloro` and `litescrape` | other sources of the same assistant |
| Claude answers, OpenAI and Gemini API answers | `dataforseo`, AI Gateway | the other of the two, or another model of the same maker |
| Coding-agent answers, reading answers, drafts | Claude, GPT and Gemini through AI Gateway | another model |
| "best X for Y" prompts with volume, backlinks | `dataforseo` | `ahrefs` and others where they have the same report |
| Google results, web pages | `litescrape` | `crawl4ai`, `keenable` and others |
| Reddit and YouTube threads | `sft` (free) | other readers |
| Author emails | Anymail Finder | Hunter |
| Coding-agent install tests | a Cloudflare sandbox | none |
| Site + crawler check, bot logs, npm / PyPI versions, watch, publish | the app's own fetches, free | none needed |
| AI-assistant sessions, key events, revenue; Google clicks and questions | Google's own GA4 and Search Console APIs, free | none needed |

GA4 and Search Console need the `GOOGLE_CREDENTIALS` secret;
[how to make it](../../shared/web/README.md#google-search-console-and-analytics). Without it every other page works and the AI
traffic page says "not connected".

## Default run

1. **Ask first.**
   - The brand's domain, and 3–6 real competitors (businesses that sell the same thing to the same buyers). If
     they have none, setup suggests some; check them with the user, because a guess from the homepage can be wrong.
   - The country they sell in (default US) and their timezone, for the daily job.
   - Do they want GA4 / Search Console connected? It is free, and it is their real data.
2. **Deploy** (once per account, after their yes). Give the user the URL.
3. **Set up the brand** (about $0.30; say so first):
   `$RUN call $URL/api/brands '{"name":"Acme","domain":"acme.com","competitors":[{"name":"Rival","domain":"rival.com"}],"country":"US"}'`.
   It returns the brand `id` and `setupJob`. Setup writes the about text and facts, picks topics, researches about 20 keyword
   prompts with Google volume, writes about 10 conversational prompts, adds buyer-style Search Console questions, and finds the
   GA4 property and Search Console site. Say what it found. Ask the user to check the facts (Settings), because the fact check
   compares every answer against them.
4. **Say the cost, then run the first check:** `$RUN call $URL/api/brands/1/estimate` (about $0.013 per prompt on the default 6
   engines; 30 prompts are about $0.40). On a yes: `$RUN call $URL/api/jobs '{"kind":"run","brandId":1,"input":{}}'`. A full run
   takes from a few minutes to an hour; it keeps going in the cloud.
5. **Report.** The app URL, visibility and share of voice per engine, the prompts where competitors are named and
   the brand is not, the sites those answers cite (the outreach list), any wrong claims, and AI-assistant sessions
   from GA4.
6. **Run the free checks:** the site + crawler check (`{"kind":"site","brandId":1}`) and the action plan (`{"kind":"plan","brandId":1}`), both to
   `$URL/api/jobs`. Report the top 5 tasks.
7. **Offer, do not start:** profile check, outreach drafts, buyer questions from their calls or tickets, variants
   by country / persona, coding-agent tests (devtools only), a schedule (Settings), with its cost a
   day and a month; keyword research for more prompts; a content brief for a lost prompt; an MCP token so their
   coding agent can read the results.

## What the user sees

- **Brands** (sidebar), each with: Overview · **Action plan** · Measure (Prompts · Breakdown · Competitors ·
  Citations · Sentiment + facts · API vs apps · Changes · AI traffic) · Fix (Opportunities · Outreach · Profiles ·
  Site + crawlers · Bot logs · Coding agents) · Settings.
- **Action plan**: every finding as a task with impact 0-100 (Google demand, funnel stage, how badly the prompts
  are lost, how many rivals win them; severity for technical issues). Open one → Draft the fix → edit →
  Approve → Mark shipped (saves the prompts' numbers as the baseline) → Recheck (runs the same prompts, or the
  site check) → before / after. Tasks that are no longer found close themselves.
- **Prompts**: a grid of every prompt × engine (named and position / not named / no answer), Google volume,
  topic, funnel stage; click a row for the full answers with the brand and competitors highlighted. Buttons:
  Research keywords, Write prompts, Add prompts, Run now; bulk run, pause, delete.
- **Agent access**: make or revoke MCP tokens, with the `claude mcp add` line. **Spending**: dollars by call, day and brand.

## MCP

`claude mcp add --transport http ai-search <app url>/mcp --header "Authorization: Bearer <aiv_…>"`

Make the token on the Agent access page (shown one time). 34 tools:
list_brands, create_brand, overview, prompts, answers, add_prompts, keyword_research, estimate_run, run_prompts,
citations, sentiment, opportunities, ai_traffic, action_plan, task, draft_fix, update_task, recheck_task,
start_job (site, profiles, trace, outreach_build, outreach, compare, mine, variants, dev_prompts, agent_test,
releases, reanalyze, plan, threads, outreach_check, code_sources, research_ideas, docs_audit, watch, sync_replies),
site_report, bot_logs, breakdown, open_questions, api_vs_app, changes, coding_agents, outreach_list, profiles,
send_outreach, publish_fix, conversions, alerts, get_job, spending. Reading is free. `run_prompts` stops at the
brand's daily limit. A long run returns a `job_id`; call `get_job` until it is done.

## Costs

US dollars, from Monid's `/v1/inspect` on 2026-12-29. The page shows the estimate before every run, and each job stops at its
own limit: twice the estimate plus $0.25, which leaves room for some dearer backups.

| Run | About |
|---|---|
| New brand (with keyword research) | 0.30 |
| Keyword research | 0.28 |
| One answer | ChatGPT 0.0015, Gemini 0.0016, Perplexity 0.0025, Copilot 0.002, AI Overview and AI Mode 0.00015, Claude 0.02, OpenAI API 0.012, Gemini API 0.02, a coding agent 0.03; reading it 0.001 |
| One prompt on the 6 default engines | 0.013 |
| One prompt on all 7 public engines (Claude on) | 0.034 |
| Buyer questions from calls, tickets or Reddit | 0.05 per batch |
| Content brief, drafted fix, docs audit, research ideas | 0.07 each |
| Profile check / page compare / claim trace | 0.05 / 0.12 / 0.20 |
| Outreach target (author + email + pitch) | 0.04 |
| Coding-agent install test (one model) | up to about 1, and the sandbox's time (0.13 an hour) |
| Site + crawler check, action plan, bot logs, release watch, GA4 + Search Console, every page and MCP read | free or under 0.01 |

Schedules: daily = the full run every day; weekly and rotate = the full run once a week (rotate spreads it over 7 days).
Example: 100 prompts on 6 engines are about $1.35 per full run: daily about $40 a month, weekly or rotate about $6.

## Rules

- **Money first.** Say the cost before setup, keyword research, a run, and any schedule (per day and per month).
  Get a yes. Reading saved results is free; do not run again to read.
- **Recurring costs are opt-in.** A new brand has schedule off, Claude off and a $2 daily limit. Change
  them only after the user says yes.
- **Small first.** Start with 20–50 prompts. Use rotate for more than about 200: each prompt still runs once a week.
- **Competitors are businesses.** Not marketplaces, review sites or big generic sites; those belong in citations.
- **Facts matter.** Wrong facts in Settings make false "wrong claim" flags. Check them with the user.
- **Nothing goes out on its own.** Outreach is sent (Instantly) and fixes are published (webhook, GitHub PR) only
  when a person presses the button or asks the agent; ask the user before `send_outreach` or `publish_fix`. Only
  `ok` emails are sent. A GitHub fix is a pull request for review, never merged.
- **Agent tests run code from the docs.** Run them only on the user's own docs. The sandbox holds no key of the app,
  but it does get the test keys the user chose.
- **Tokens are secrets.** Keep MCP tokens out of commits, logs and chat. Revoke one the user no longer needs.
- **Say which number comes from where.** Visibility comes from sampled AI answers (they change run to run);
  sessions and clicks come from GA4 and Search Console.

## Limits

- Claude, the OpenAI API and the Gemini API are API answers with web search, not the consumer apps.
- The answers of most endpoints follow Monid's documentation and were not seen in a paid run. Start with a few prompts.
- Not built: prompt volumes from real AI chat logs, ChatGPT Shopping, Bing Webmaster Tools.
- The site check fetches from Cloudflare with each bot's user agent, not from the bots' IP ranges: a firewall
  rule that allows "verified bots" by IP can differ. Server logs (Bot logs page) show what the real bots got.
- Coding-agent tests run Claude Code, OpenAI's Codex CLI or Cursor's CLI (needs the `CURSOR_API_KEY` secret; Cursor bills its own
  account, so its model calls are not in the run's dollars).
- Revenue at stake uses two assumptions (25% of Google volume asked to AI, 10% of answer readers click); say so.

## Files

```
app/server.mjs          page, JSON API, /mcp, job worker
app/lib/engines.mjs     the engines, asking them side by side, sources
app/lib/analyze.mjs     brand matching, reading (sentiment, other brands, fact check), site types
app/lib/metrics.mjs     every dashboard number
app/lib/keywords.mjs    "best X for Y" keyword research (DataForSEO)
app/lib/google.mjs      GA4 + Search Console from Google, the page join
app/lib/budget.mjs      cost estimates, the daily limit, rotate slots
app/lib/jobs.mjs        setup, run, keywords, prompts, brief, reanalyze, queue, schedules, every playbook job
app/lib/research.mjs    buyer questions (calls, tickets, Reddit), variants, profiles, why-them compare, claim trace, outreach
app/lib/site.mjs        robots.txt per bot, bot user agents (CDN blocks), no-JS text, llms.txt, pricing, sitemap, dead cited URLs
app/lib/logs.mjs        server / CDN log parsing and the log drain
app/lib/plan.mjs        action plan: tasks, impact, drafts, ship, recheck
app/lib/devtools.mjs    code checks, npm / PyPI release watch, coding-agent tests
app/lib/sandbox.mjs     the agent test's sandbox, and its model requests
app/lib/fetch.mjs       public-only fetcher (every redirect hop checked) + HTML reading
app/lib/publish.mjs     Instantly send + reply sync, publish by webhook or GitHub PR, Slack / webhook alerts
app/lib/watch.mjs       the daily watch: model changes, moves, new brands, competitor pages, reruns
app/lib/conversions.mjs signups / demos from AI: site snippet, ingest endpoint, report
app/sandbox/            image of the agent tests: runner.mjs (Claude Code, Codex or Cursor), events.mjs (reads their JSON)
app/lib/mcp.mjs         MCP server and tokens
app/lib/tools.mjs       the shared client: lookups and language models, with cache and spending
app/lib/db.mjs          the app's database setup
app/ui/                 page source (run node build-ui.mjs after a change)
app/app.json            port, secrets, public paths, daily job, sandbox size
app/cli.mjs             the same operations for local work
app/cron.mjs            the daily job (queues scheduled runs for the worker)
app/test.mjs            offline tests with fixtures (npm test)
app/smoke.mjs           read-only check of the image
app/AGENTS.md           the full reference
```

## Done

Reply with the app URL, the brand id, the top 5 action-plan tasks, what setup found (competitors, topics, prompt count, GA4 property, Search
Console site), visibility and share of voice per engine, the top 5 prompts competitors win with the sites those
answers cite, the dollars spent, and what you offered to set up next.
