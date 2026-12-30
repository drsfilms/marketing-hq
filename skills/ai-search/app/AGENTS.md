# AI Search: reference for coding agents

AI Search tracks how AI answer engines answer a brand's buyer prompts, and joins that with what the brand's own Google Search
Console and GA4 data say. It runs on Cloudflare through `shared/web` at the root of the skills repository: one Worker, one
container, an outside Postgres, and short-lived sandboxes for the coding-agent tests. `app.json` describes it; read
`shared/web/README.md` before you change how it runs. One Node process (`server.mjs`) serves the page, the JSON API, the MCP
server (`/mcp`) and the job worker.

## Rules for changes

- **Every outside call goes through `lib/tools.mjs`** and the shared client, draws on the job's `Budget` and is written to the
  `spending` table. The assistants and their backups are in `@app/client/seo`. Read an endpoint's schema and price with Monid's
  `/v1/inspect` before you add one, and keep `lib/budget.mjs` right: the page's estimates and the jobs' limits come from it.
- The app's own fetches (site check, npm, webhooks) go through `lib/fetch.mjs`, which only calls public addresses.
- Model answers are written to an answer row as they came. A failed read stays unknown; never write it as "no".

## Engines

| id | Engine | First choice | When it is down | US dollars per answer |
|---|---|---|---|---|
| `chatgpt` | ChatGPT app, logged out | `anyapi` | `cloro`, then `dataforseo` | 0.0015 |
| `aio` | Google AI Overview | `litescrape` | `cloro`, then `dataforseo` | 0.00015 |
| `aimode` | Google AI Mode | `litescrape` | `cloro`, then `dataforseo` | 0.00015 |
| `gemini` | Gemini app | `cloro` | `dataforseo` | 0.0016 |
| `copilot` | Copilot (Bing) | `cloro` | `serpapi` | 0.002 |
| `perplexity` | Perplexity app | `anyapi` | Perplexity's API through `dataforseo` | 0.0025 |
| `claude` | Claude with web search | `dataforseo` | Claude through AI Gateway | 0.02 (off for new brands) |
| `gpt_api` | OpenAI's API with web search | AI Gateway | `dataforseo` | 0.012 |
| `gemini_api` | Google's API with web search | `dataforseo` | another Gemini model there | 0.02 |
| `agent_claude`, `agent_gpt`, `agent_gemini` | the model as a coding agent, no web, developer prompts only | AI Gateway | another model of the same maker | about 0.03 |

Reading an answer adds about 0.001. Eight answers are asked at a time. Each has an idempotency key made of the job, the prompt
and the engine, so a job that starts over gets an answer it already paid for without paying again. An engine whose sources all
fail is saved as a failure and does not count in any rate.

## How an answer is read

1. **Match** (`lib/analyze.mjs`): the brand and each competitor match by name, other names and domain.
   Domains and multi-word names match in any case. A one-word name must be capitalized and does not
   count at the start of a sentence or bullet (so "Different" the company is not "different" the word).
   Position = order of first mention among tracked brands.
2. **Cited**: the answer's sources (citation pills + source list), Google redirect links removed,
   text-fragment anchors and `utm_*` removed.
3. **Read by a small model** (one call per answer): sentiment per tracked brand with a reason, untracked brands the
   answer names, tracked names used as ordinary words (dropped), and claims about the brand that
   contradict its ground-truth facts.

## Metrics (`lib/metrics.mjs`)

All count answers that came back. Branded prompts (they name the brand; marked on save, editable on the
Prompts page) count for sentiment and the fact check only.

- **Visibility**: % of unbranded answers that name the brand.
- **Share of voice**: the brand's mentions / all tracked-brand mentions.
- **Position**: average rank among tracked brands in answers that name the brand (1 = first).
- **Cited**: % of answers that link to the brand's site.
- **Demand-weighted visibility**: visibility where each answer counts by its prompt's Google volume.
- **Opportunities**: prompts where competitors are named and the brand is named in under 1/3 of answers.

## Prompts

A brand has topics; a prompt has a topic, a source and tags (`funnel` top | middle | bottom, `intent`,
`persona`, `branded`, `volume`).

| Source | How it is made |
|---|---|
| `keywords` | Keyword research (`lib/keywords.mjs`): a small model writes seeds + "best X for Y" combos → suggestions for each seed and for "best <seed> for" → volume for the combos → commercial, 3+ words, volume ≥ 10, clusters merged → the model picks. About $0.28 per research. |
| `ai` | A model writes conversational prompts per topic (under 25 words, no brand names, no years). |
| `gsc` | Long question-style Search Console queries; a model keeps the ones a buyer would ask. |
| `manual` | Typed in the page, `add_prompts` (MCP) or `POST /api/brands/:id/prompts`. |

New brand setup (`setup` job, about $0.30): homepage → about, facts, other names, competitors, topics, personas → about 20
keyword prompts → about 10 conversational prompts → up to 10 Search Console prompts → the Search Console site and GA4 property
that match the domain.

## Schedules and the daily limit (`lib/budget.mjs`)

| Schedule (Settings) | What the daily job does |
|---|---|
| `off` (default) | nothing |
| `daily` | runs every active prompt |
| `weekly` | runs every active prompt on the chosen weekday (UTC) |
| `rotate` | runs a seventh of the prompts each day: each prompt once a week, charts move daily |

The daily limit (Settings, default $2, 0 = no limit): runs started by the schedule or by an agent, and agent rechecks, keep
whole prompts while they fit in what is left of the brand's spending today (UTC). The rest waits for the next run. A run
started with **Run now** shows the cost and the limit and is not held to it. Every job also stops at its own limit: twice its
estimate plus $0.25, which leaves room for some dearer backups.

`app.json` has one job, `daily` (6am, New York time): scheduled runs, the weekly site check, the release check and the watch.
It only queues work; the web process's worker runs it, and `/api/busy` keeps the container up until it is done.

## Google (`lib/google.mjs`, free)

- **GA4**: sessions, engaged sessions, key events and revenue where the source is an AI assistant (chatgpt / openai, gemini,
  copilot, perplexity, claude, meta.ai, deepseek, grok, you.com), and the landing pages they send people to.
- **Search Console**: clicks and impressions per day, question-style queries, clicks per page. Its data is two to three days
  behind, so every period ends on the last day that has data.
- **Join** (`joinPages`): each of the brand's pages that answers cite or AI assistants send visits to, with times cited, AI
  sessions (GA4) and Google clicks + impressions (Search Console), on the URL path.

Both need the `GOOGLE_CREDENTIALS` secret; `shared/web/README.md` says how to make it under "Google Search Console and
Analytics". Setup finds the site and property by domain; change them in Settings. Without the secret every other page works.

## Pages

Overview · Action plan · Prompts (prompt × engine grid, answer viewer, bulk run / pause / delete, keyword research, write
prompts) · Breakdown · Competitors (+ untracked brands, Track) · Citations (domains, outreach, pages, your pages) · Sentiment +
facts · API vs apps · Changes · AI traffic (GA4 + Search Console + the join) · Opportunities (+ briefs, about $0.07) · Outreach ·
Profiles · Site + crawlers · Bot logs · Coding agents · Settings (names, facts, competitors, engines, country, Google, schedule,
weekday, daily limit) · Agent access (MCP tokens) · Spending.

## MCP (`lib/mcp.mjs`)

`claude mcp add --transport http ai-search <app url>/mcp --header "Authorization: Bearer <aiv_…>"`

Tokens: Agent access page, or `node cli.mjs token "<name>"` (printed one time; only the hash is stored).

| Tool | US dollars |
|---|---|
| everything that reads: `list_brands`, `overview`, `prompts`, `answers`, `citations`, `sentiment`, `opportunities`, `ai_traffic`, `action_plan`, `estimate_run`, `get_job`, `spending` … | free |
| `add_prompts` | free (runs cost later) |
| `create_brand` | about 0.30 |
| `keyword_research` | about 0.28 |
| `run_prompts` | the `estimate_run` figure, held to the daily limit |
| `draft_fix`, `start_job` | the cost is in the tool's description |

Long jobs return a `job_id`: poll `get_job`.

## Terminal

`node cli.mjs <command>` on a machine that has the keys and `DATABASE_URL` in its environment (`node cli.mjs help` lists the
rest). Against a deployed app, use the API below.

```
brands
add <domain> [name] [--competitors "Name, rival.com; Other, other.com"] [--topics "a, b"] [--no-keywords]
estimate <brandId>
schedule <brandId> off|daily|weekly|rotate [dailyLimitInDollars]
prompts <brandId>
keywords <brandId> [--add] [--seeds a,b] [--audiences x,y] [--count 25] [--min-volume 10]
run <brandId> [--prompts 1,2] [--engines chatgpt,aio] [--force] [--retry-failed]
reanalyze <brandId> [days]          re-read saved answers after competitor / fact changes
overview <brandId> [days] | citations <brandId> [days] | traffic <brandId> [days]
token [name] | status | sql "<select …>"
```

## API

`node shared/web/app.mjs call <app url>/api/…` signs in with a service token. A body makes it a POST.

| Call | Does |
|---|---|
| `POST /api/brands` `{domain, name, competitors: [{name, domain}], topics, country}` | New brand; returns `id` and `setupJob` |
| `GET /api/brands/<id>/estimate` | What a full run costs, and what is left of today's limit |
| `POST /api/jobs` `{kind, brandId, input}` | Start a job. Kinds: `run` {promptIds, engines, force}, `keywords`, `prompts`, `site`, `plan`, `profiles`, `trace`, `outreach_build`, `mine`, `variants`, `compare`, `draft` {taskId}, `recheck` {taskId}, `agent_test` {testId, model}, `docs_audit`, `watch` … (`KINDS` in `lib/jobs.mjs`) |
| `GET /api/jobs/<id>`, `POST /api/jobs/<id>/cancel` | Status, progress, `usd`, result; stop it |
| `GET /api/brands/<id>/overview`, `/prompts`, `/citations`, `/sentiment`, `/opportunities`, `/traffic` `?days=` | Saved results, free |
| `GET /api/google/sources` | Sites and properties the Google key can read |
| `GET /api/spending` | Dollars by call, day and brand |

## Limits

- The answers of most endpoints follow Monid's documentation and were not seen in a paid run. Start with a few prompts.
- An assistant's answer changes from run to run and from source to source: a day answered by a backup can differ a little.
- No prompt volumes from AI chat logs, no ChatGPT Shopping, no Bing Webmaster Tools.
- The page polls jobs; there are no WebSockets.

## Run and test

```bash
node shared/web/app.mjs prepare <this folder> && npm install   # once: copies the shared client in
npm test                # offline: real saved answers, everything else faked
node build-ui.mjs       # after any change in ui/
node smoke.mjs          # read-only check of a running image, free
```

Deploying is in `../SKILL.md`.

## The full playbook

Everything an AI-search (GEO / AEO) program needs, in this one app. Each line is where it lives.

| Job | Where | How |
|---|---|---|
| What buyers really ask (not what they google) | Prompts → From calls, tickets, Reddit (`mine`) | A model reads pasted calls / tickets / chats / reviews, or Reddit threads, and writes the pre-purchase questions in the buyer's words; each prompt keeps the line it came from (shown on the Prompts page) |
| Plain words vs jargon; persona, budget, country, use case; best X / X vs Y / alternatives / pricing | Prompts → select → Variants (`variants`) → Breakdown | Variants link to their parent (`variant_of`); `qtype` is set on every prompt; a country variant is the same text asked from that country (API engines get it as the web search's location) |
| Branded prompts out of the score; wrong prices / made-up features | Prompts → Mark branded; Sentiment + facts | unchanged: branded answers count only for sentiment + the fact check |
| Consumer apps vs APIs | Engines `gpt_api`, `gemini_api` → API vs apps | same prompt + day on the app and the API: agreement on you, brand + source overlap, prompts where they differ |
| Mentions vs recommendations vs first pick vs citations | every metric | the answer read lists the products each answer recommends; a brand is recommended when its name, domain or alias is one of them (whole words); first pick = the first one. A failed read stays unknown and is left out of the rates |
| Questions nobody wins | Breakdown → Open questions | ≥ 50% of answers recommend nothing, or no brand wins a third |
| New competitors, model changes | Competitors (discovered), Changes | this window vs the one before: engines that moved 5+ points, prompts gained / lost, brands first seen |
| Domains AI trusts, and why | Citations → Why them (`compare`) | raw HTML signals (words, headings, tables, FAQ, schema, date, author), backlinks, a model writes the gap + changes |
| "Best X tools" articles, Reddit / YouTube threads, emailing authors | Citations → Reddit + YouTube tab; Outreach (`outreach_build`, `outreach`) | targets = pages cited in answers that name competitors and not you; Draft finds the author, finds and checks the email, writes the pitch / reply. Nothing is sent |
| G2, Capterra, GitHub, Crunchbase, LinkedIn, Wikipedia…; one description everywhere; namesake confusion | Profiles (`profiles`); the answer viewer flags confusion | each profile vs your facts; consistency score + a canonical description; pages about another company |
| robots.txt + Cloudflare per AI bot; works without JavaScript; llms.txt; canonicals, noindex, dead URLs; prices readable; docs + changelog age | Site + crawlers (`site`, free, Mondays when on) | robots.txt per bot and path; key pages fetched with 15 bot user agents (403 / challenge / tiny page = blocked); raw-HTML words + empty-shell check; sitemap crawl (≤ 500); your URLs that AI cites; lastmod / page dates |
| Server logs | Bot logs (upload, or a log drain to `/ingest/<token>`) | combined log format, JSON lines (Vercel, Cloudflare Logpush, Netlify, Fastly), CSV; rolled up per day × bot × path × status; live fetches vs crawlers; errors bots get; sitemap pages no bot read |
| Trace wrong claims to the source; get third parties to correct them | Sentiment + facts → Trace (`trace`) → Outreach (correction) | every page the wrong answer cites is read for the claim |
| Track AI referrals, signups, demos | AI traffic | GA4 sessions / key events / revenue from AI assistants (free) |
| Prioritize, write the fix, review, ship, rerun | Action plan (`plan`, `draft`, ship, `recheck`) | impact 0-100 = Google demand, funnel, how badly lost, rivals winning (severity for technical); a model drafts per task kind (page, comparison, rewrite, robots.txt + CDN steps, pricing table, llms.txt, correction, pitch, reply, docs fix); ship saves a baseline; recheck reruns the prompts (or the site check) |
| Devtools: do coding agents pick you; old code examples; deprecated calls; wrong versions; can an agent install from the docs | Coding agents; engines `agent_claude`, `agent_gpt`, `agent_gemini`; Settings → Developers | developer prompts (`audience = 'dev'`) run on the coding-agent engines; every install line + package.json in the answer is checked against npm / PyPI (old major, made-up package) and your deprecated-call patterns; agent tests: Claude Code, Codex or Cursor in a sandbox with only the docs, then a check command; where it got stuck, pages read off the docs |
| Repeat after every release | Settings → Developers → Watch releases / Test again after each release | daily npm / PyPI check; a new major / minor queues the agent tests + developer prompts |

### The rest of the checklist

| Job | Where | How |
|---|---|---|
| API vs app for every consumer app | API vs apps | ChatGPT + Copilot ↔ OpenAI API; Gemini, AI Overview, AI Mode ↔ Gemini API. Perplexity and Claude have no second engine to compare |
| Countries on the API engines | engines | the prompt's country goes to the web search as the user's location |
| Model changes | every answer, the watch | every answer keeps the model id that wrote it; a new id on an engine is an alert |
| Works without JavaScript (rendered vs raw) | Site + crawlers → What needs JavaScript | a page reader that runs JavaScript; sentences only the browser shows are listed per key page (about $0.001 a page) |
| Plan limits readable | Site + crawlers | seats / contacts / credits / requests… in the raw HTML vs only with JavaScript vs in your facts |
| Integrations current | Site + crawlers | integrations named in your facts that your site (/integrations, home, pricing) does not list |
| Docs + changelog vs releases | Site + crawlers | old package versions in the docs and llms.txt; the latest npm / PyPI release missing from the changelog |
| One description everywhere | Profiles | your own title, meta description, Organization schema, About page and llms.txt are compared with every profile |
| Reddit / YouTube threads | Outreach → Read threads (`threads`) | thread + comments: already named or not, which rivals, top comments; replies use them |
| Email the authors | Outreach → Send via Instantly | the draft goes to your Instantly campaign as a lead (`{{subject}}`, `{{body}}`); only `ok` emails; Sync replies reads replies back |
| Convince third parties | Outreach → Check pages after sending (`outreach_check`) | pages you pitched or asked to correct are read again; done ones turn to won |
| Old code agents copy | Coding agents → Find pages with old code (`code_sources`) | each old version / deprecated call is searched; your pages → action plan, others → Outreach |
| Agent-readable docs | Coding agents → Audit docs (`docs_audit`) | quickstart / auth / install pages as an agent reads them, markdown versions, 10 checks scored; fixes → action plan |
| Real APIs in agent tests | Settings → Developers → Test keys | names of the app's secrets (see below); the sandbox gets them as environment variables, and the app never saves them |
| Codex and Cursor | agent tests | Claude Code and OpenAI's Codex CLI ask their model through the app and AI Gateway; Cursor's CLI signs in with `CURSOR_API_KEY` |
| Original research | Opportunities → Research ideas (`research_ideas`); a `research` task | 5 studies AI would cite, one on this app's own AI-answer data (dataset attached) |
| Signups and demos from AI | AI traffic → Signups, demos and purchases | site snippet `/t.js` (first AI touch, 90 days, `aiv.track("demo")`) or `POST /ingest/conv/<trk_ key>` from a backend / CRM / booking tool |
| Gaps that cost customers | Settings → Money; action plan $ / month | Google volume × 25% AI share × answers without you × 10% visits × your rate (default 2%) × deal value. The two percentages are assumptions; no source has real AI query volumes |
| Ship the fix | task → Publish | webhook (JSON, signed with `AIV_WEBHOOK_SECRET`) or a GitHub pull request (`GITHUB_TOKEN`): branch + markdown file + PR, never merged |
| Repeat when models or rivals change | Settings → Alerts; Changes → Alerts (`watch`, daily) | model changes, engine moves, prompts won / lost, new brands, share-of-voice moves, competitor homepage / pricing page changes → Slack / webhook; optional reruns inside the daily limit |

### Agent tests in a sandbox

`lib/sandbox.mjs` starts a sandbox named `test-<run id>` from `sandbox/Dockerfile`, writes `/work/job.json` and starts
`runner.mjs`, which writes `steps.jsonl` and `result.json` there. The app reads them until the run ends, then closes the sandbox.
A job that starts over goes on with the sandbox that is already up. The sandbox holds no key of the app: the agent's model
requests go to `http://app.internal/sandbox/…`, where `answerAgent` checks the header that only the Worker can set, adds the
cost to the job and refuses more once the job's limit is reached. The test keys a person chose are in the runner's environment,
so run agent tests only on docs you trust. Cloudflare bills the sandbox's time on top, about $0.13 an hour.

## Secrets and public paths

| Secret | For |
|---|---|
| `GOOGLE_CREDENTIALS` | Search Console and GA4 |
| `INSTANTLY_API_KEY` | Outreach → Send via Instantly |
| `GITHUB_TOKEN` | Publish a fix as a pull request |
| `AIV_WEBHOOK_SECRET` | Sign the publish webhook |
| `CURSOR_API_KEY` | Agent tests with Cursor |
| your own test keys | Agent tests that call a real API |

All are optional. Set one with `node shared/web/app.mjs secret <this folder> NAME`. For a test key, first add its name to `env`
in `app.json` and deploy, then set it, then write the name under Settings → Developers → Test keys. The app refuses the names
of its own secrets there.

Public paths (`publicPaths` in `app.json`; all others need the Cloudflare Access login): `/mcp` (bearer token), `/ingest/<ing_
token>` (log drain, private token), `/ingest/conv/<trk_ key>` and `/t.js` (conversions; the tracking key is public and can only
add conversions).
