---
name: ad-spy
description: "When the user wants to track competitors' ads, or asks what ads a rival is running, which hooks and angles they test, where their ads send traffic, or where their own messaging has gaps: a Foreplay-style ad spy, competitor ad research, an ad swipe file, positioning gaps. Deploys a hosted Ad Spy app on the user's own Cloudflare account that pulls Meta, Google and LinkedIn ads every day, has a model watch, transcribe and tag each creative, screenshots and grades every landing page the ads point to, and maps what buyers say on Reddit, YouTube, LinkedIn and review sites against what competitor ads say, with ad ideas for each open gap. By default ask for the user's website and 2-4 competitors and set both up from the terminal. Paid through Monid and Cloudflare AI Gateway: say the cost and get a yes first. To make the ads, see static-ads or ai-ad-studio."
argument-hint: "[your website] [competitor, competitor, …]"
---

# Ad Spy

A small web app on the user's own Cloudflare account: one Next.js container, Postgres, and an R2 bucket for the media.
Most ad spy tools only help you copy. This one also shows what nobody in the category is saying yet.

- **Ad library:** track a competitor. Every morning a cron job pulls its net-new ads from the Meta (Facebook +
  Instagram), Google (Ads Transparency) and LinkedIn ad libraries, copies every image and video into the bucket (ad CDN
  links expire), and queues each ad for a model. Gemini watches a video with its sound, Claude Haiku looks at images; both
  read the copy and fill typed columns: transcript, on-screen text, hook, hook type, angle, offer, creative style,
  audience, emotions, pain points, benefits, tags. The grid shows a small thumbnail per creative (ffmpeg, made at pull
  time), 24 cards at a time with more loading as you scroll.
- **Landing pages:** every link in a competitor ad becomes one landing page per brand (tracking parameters stripped, so 40
  ads to the same page are one row). Each page gets a full-page screenshot and its text, and Gemini grades it: page type,
  hero headline, main CTA and what it asks for, offer, form, social proof, sections top to bottom, a 0-100 conversion
  score, and a 0-100 message match (does the page keep the ad's promise). **Write takeaways** has Claude read every page
  at once: patterns, standout pages, white space no competitor covers, and a playbook for the user's own pages.
- **Positioning gaps (home page):** the user pastes their business URL once. The app reads the site, collects what buyers
  say about the problem (Reddit threads and comments, YouTube comments, LinkedIn and Threads posts, web pages), builds a
  persona × pain / desired outcome matrix from those comments, then tags every comment and every competitor ad into its
  cells. The heat map shows demand (customers) against coverage (competitor ads). A cell that is loud with customers and
  quiet in the ads is an opening. Click it for the customer quotes, the competitor ads in it, and **Write ad concepts**
  (3 concepts in the customers' own words that avoid what competitors already say).
- **No chat in the app.** The user's coding agent queries the database through a read-only SQL route. **Ask your agent** in
  the sidebar copies that prompt with the table list.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Deploy

Check that Node 22.13+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`). R2 must be turned on
once in the Cloudflare dashboard; the first deploy makes the bucket. Then follow "First deploy of an app" in the
[README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP                                     # offline and free
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN
```

Never print a secret or write it into a file. Turn on Cloudflare Access for the Worker; until then it answers 403. Do not
add `publicPaths`: the app has no login of its own. The server migrates the database when it starts. Running `deploy`
again is an update; brands, ads, files and markets stay.

## Set it up

Do this from the terminal, with the Access service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. The page
is how the user looks at the results afterward. Unless the user already gave them, ask two things: their website, and 2-4
competitors (names or websites). Say the cost (table below) and get a yes.

```sh
URL=https://<app>; $RUN call $URL/api/health; $RUN call $URL/api/state
```

### Competitors

Look each competitor up in all three ad libraries, pick the right Meta page, Google domain or advertiser id, and LinkedIn
company id from the answer, then add it with a small cap for the first pull:

```sh
$RUN call $URL/api/brands/find '{"query":"<name or domain>"}'
$RUN call $URL/api/brands '{"name":"<Name>","fbPageId":"<id>","googleDomain":"<domain>","linkedinCompanyId":"<id>","maxAds":20}'
```

Leave out a platform the brand does not advertise on. `googleAdvertiserId` (AR…) takes the place of the domain. Adding a
brand starts its first pull; `$RUN call $URL/api/brands/<id>` shows each library's result, cost and error. The web worker
then analyzes the ads, links each one to its landing page and analyzes new pages, 4 at a time. Raise the cap only after the
user agrees: `$RUN call $URL/api/brands/<id> PATCH '{"maxAds":150}'` (per platform per pull; 150 is the default).

### Positioning gaps

```sh
$RUN call $URL/api/market '{"url":"<their website>"}'
$RUN call $URL/api/market       # stage, progress, cost
$RUN call $URL/api/gaps         # the matrix, with the top openings under "gaps"
```

The research runs 5 stages and resumes where it stopped: `site` (read the URL, plan queries, name 4-8 competitors) →
`collect` → `matrix` (4-6 buyer personas × 6-9 pains + 5-8 desired outcomes) → `tag_voices` → `tag_ads`. The UI can start
the same run: the home page asks for the website when no market exists. `$RUN call $URL/api/market/rerun '{"from":"matrix"}'`
starts again from a stage.

### Landing pages

Nothing to set up: pages are found from the ads. `$RUN call $URL/api/pages` lists them. Once most are done,
`$RUN call $URL/api/pages/report POST` writes the market takeaways.

Reply with the app URL, the brands and ad counts, the matrix size, the top 3 gaps with one customer quote each, and the top
3 takeaways (pattern, white space, playbook line).

## Use it

In the app:

- **Positioning gaps** (home): onboarding, research progress, suggested competitors (one-click
  Track), the 6 biggest openings, and the heat map with three views (Gaps, Customer demand,
  Competitor ads) and filters (competitor, platform, active only). Click a cell for quotes,
  competitor ads, and **Write ad concepts**. **Re-run** collects new conversations, rebuilds
  the matrix, re-maps ads, or starts over with a different website.
- **All ads / New this week / a brand page:** Foreplay-style grid with platform, format,
  status, creative style and sort filters, and full-text search over copy, transcripts, hooks
  and tags. Cards are thumbnails; hover a video card for a muted preview. A brand page adds
  active ads, new this week, longest running, the format mix, ads launched per week, and
  creative style and hook type breakdowns. Click an ad for the player and the Analysis,
  Transcript, Copy and Details tabs. **Copy link** gives a link to that one ad
  (`#/ad/<id>`, works on any view), and **Landing page analysis** jumps to the page it sends
  traffic to.
- **Landing pages:** every page competitor ads point to, as screenshot cards with type, CTA,
  active ad count, message match and conversion score. Filter by competitor and page type; sort
  by most active ads, score, or weakest message match. Above the grid: market takeaways, the
  page type / CTA goal / CTA text breakdowns, and averages. Click a page for the full
  screenshot and the Analysis, Sections, Ads and Page text tabs.
- **Ask your agent** copies the database prompt for Claude Code or Cursor.

From the terminal, on the deployed app:

```sh
$RUN call $URL/api/pull-all POST                    # what the daily job does first
$RUN call $URL/api/reanalyze-errors POST            # queue failed ads again; /api/pages/retry POST for pages
$RUN call $URL/api/sql '{"sql":"select hook, days_running from ads where is_active order by days_running desc limit 10"}'
```

`/api/sql` runs one SELECT in a transaction that cannot write, for at most 20 seconds. On a machine that has the app's
`DATABASE_URL`, `node cli.mjs` in the app folder lists more commands: `status`, `pull`, `pages`, `research`, `gaps`, `sql`,
`export-market`, `import-market`.

## Cost (say it before the first pull)

US dollars. Library, screenshot and search prices are Monid's list prices of 2026-12-29. Model costs are worked out from
the token prices and have not been compared with a real run yet.

| Step | US dollars |
| --- | --- |
| Ad library page (Meta 30 ads, Google 40, LinkedIn 10) | 0.002 |
| Google ad detail (copy, YouTube link, impressions), new ads only | 0.002 an ad |
| Look a brand up in all three libraries | 0.006 |
| Read an image or text ad (Claude Haiku) | about 0.001 |
| Watch a video ad (Gemini 3.8 Flash), 30 seconds | about 0.02 |
| Landing page: screenshot, text, grade | about 0.02 |
| Landing page market takeaways (Claude Sonnet) | about 0.10 |
| Gaps research (site, about 60 searches, matrix, tagging) | about 0.30 |
| One set of 3 ad concepts | about 0.03 |

A first pull of 20 ads per platform for one brand is about $0.50 to $1, most of it for watching the videos, plus the landing
pages. A quiet day is about 1 cent per brand. Meta is listed in full every day (only running ads are listed, so a missing ad
means it stopped); Google and LinkedIn stop at the first page with nothing new.

Limits that hold with every backup included, set in `vars` of `app.json`:

- `PULL_BUDGET_USD` (0.50): one ad library of one brand, one pull.
- `RESEARCH_BUDGET_USD` (2): one market research run.
- `DAILY_BUDGET_USD` (5): pulls, ad and page analysis, and reports together in 24 hours. When it is reached, waiting ads
  stay in the queue and go on later; the sidebar says so. Research and ad concepts have their own limits.

## Backups

Every step moves on to the next source by itself when one is down, too slow, or answers something unusable.

| Step | Sources, in order |
| --- | --- |
| Meta ads | ScrapeCreators, AnyAPI, an Apify actor |
| Google ads / one ad's details | ScrapeCreators, EveryInfra, DataForSEO / ScrapeCreators, EveryInfra, AnyAPI |
| LinkedIn ads | ScrapeCreators, AnyAPI, EveryInfra |
| Page screenshot / page text | LiteScrape, MrScraper, Context.dev, DataForSEO / LiteScrape, Keenable |
| Reddit, YouTube | a free tool (200 calls a day), then ScrapeCreators; LiteScrape for Reddit comments |
| LinkedIn and Threads posts | AnyAPI, ScrapeCreators |
| Web pages | Exa, then the shared web search and page reader |
| Watching a video | Gemini 3.8 Flash, Gemini 3.5 Flash, then six still frames for Claude Haiku |
| Reading, tagging / writing | Claude Haiku, GPT-6 Luna, Gemini / Claude Sonnet, Gemini 3.5 Flash, Claude Opus |

## How the gap score works

Per persona × theme cell: demand = Σ comment intensity (1-3), coverage = Σ ad strength (1-3),
both scaled 0-1 across the matrix. `gap = demand × (1 − coverage)`. A cell with high coverage
and little demand is marked CROWDED. Openings need at least 2 customer comments. Personas must
be buyers: comments from non-buyers (workers worried about their jobs, vendors, students) are
skipped.

## Rules the app follows (do not undo them)

- **An empty Meta list is checked with a second source** before every stored ad is marked as stopped. A list that broke off
  halfway, or that no source could confirm, changes no ad's status.
- **Page cursors belong to one source.** When a source fails in the middle of a list, the next one starts at its own first
  page and the ads that are already there are skipped.
- **Backup rows are turned into ScrapeCreators' field names** before they are normalized and saved in `ads.raw`, so the
  retry of a failed download works the same whoever answered.
- **Ad links carry tracking.** Landing page URLs drop `utm_*`, `fbclid`, `gclid`, `li_fat_id`, `hsa_*`, unfilled
  `{{ad.id}}` macros and the like, unwrap `l.facebook.com/l.php?u=`, and skip social, app store and link-shortener hosts.
  Lead-form ads have no link and no page.
- **One request to Gemini holds 20 MB.** Videos go inline as base64 (×1.33), so the inline limit is 14 MB. A bigger Meta
  video also stores its SD file for analysis.
- **Google video ads are YouTube links.** Gemini takes them directly, the first 3 minutes. For a private one the ad is
  analyzed from its thumbnail and copy, and `analysis.analysis_note` says so.
- **Meta DCO ads** keep their creatives in `snapshot.cards`; `{{product.name}}` placeholders are skipped.
- **Media keys never change content**, so `/m/<key>` is cached by the browser for a year. Grid thumbnails are a 480px JPEG
  per creative (`<key>-t.jpg`).

## Limits

- Some LinkedIn video ads have no video file in the library, only a cover image. EveryInfra's LinkedIn rows have no dates.
- Exa cannot read Reddit; Reddit has its own sources. Threads search often returns nothing for B2B categories.
- The answers of the backup sources, and video through Cloudflare, are read by their documentation and were not seen in a
  paid run yet.

## Develop

`$RUN test $APP` (offline, no paid calls). `$RUN dev $APP` runs the app on this machine with an embedded database.
`docker run --rm <image> node smoke.mjs` checks a built image without writing anything. `app/AGENTS.md` has the code map.

## Done

Reply with the app URL, each brand with its ad count and cost, and, after research, the matrix size and the top gaps
(persona × theme, customers vs competitor ads, one quote). If a stage failed, say which one and show its error.
