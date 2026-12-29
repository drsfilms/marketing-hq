---
name: seo
description: "When the user wants SEO articles written from a list of keywords, a content queue that publishes to Ghost, WordPress or Strapi, or a check and refresh of posts that are already live. Deploys a hosted app on the user's own Cloudflare account: each keyword goes through research on Google's first page, outline, draft, edit and fact-check, then stays in the app, becomes a draft in the CMS, or goes live, as the user chooses. A daily check compares published articles with the pages that rank now. About $0.20 per article. Publishing, the daily job and rewriting are off until the user turns them on. For keyword gaps, backlinks and rank tracking, see ai-seo-tool."
argument-hint: "[website | a keyword or a CSV of keywords]"
---

# SEO articles

A queue of keywords that turns into articles. A Next.js app serves the page and the JSON API from one container; Postgres
holds the queue, the articles, the writing instructions and what every run cost. The page is private behind Cloudflare
Access. Searches are billed in US dollars to the Monid wallet, the language model to Cloudflare AI Gateway.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Before you deploy

Ask the user, in one message:

- Their website, who the articles are for, and how the brand sounds. Read the site and propose the last two.
- The country and language they write for (default United States, English).
- Where the articles go: **Ghost**, **WordPress**, **Strapi**, or nowhere yet. Without a CMS the app keeps the articles.
- Do they want Search Console connected? It is free, and the app works without it.

Check that Node 22.13+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`). Tell the user the
[cost](#cost), plus Cloudflare's Workers Paid plan and a small Postgres. Deploy only after they say yes.

## Deploy

Follow "First deploy of an app" in the [README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP                                     # offline and free
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN
$RUN secret $APP GOOGLE_CREDENTIALS < key.json     # optional: Search Console
```

The secrets of the CMS, stored the same way:

| CMS | Secrets | Where they come from |
| --- | --- | --- |
| Ghost | `GHOST_API_URL`, `GHOST_ADMIN_API_KEY` | Settings, Integrations, a custom integration: the Admin API key, `id:secret` |
| WordPress | `WP_URL`, `WP_USERNAME`, `WP_APPLICATION_PASSWORD` | the user's profile, Application Passwords |
| Strapi | `STRAPI_API_URL`, `STRAPI_API_TOKEN` | Settings, API Tokens: find, create and update on the one collection |

Never print a secret or write it into a commit. Turn on Cloudflare Access for the Worker; until then the app answers 403.
The check runs at 6am and the daily articles at noon, New York time. For another zone, change both `timezone` values in
`app.json` before you deploy. Running `deploy` again is an update; data stays.

The API works from a terminal, with the Access service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`:

```sh
URL=https://<app>
$RUN call $URL/api/health
$RUN call $URL/api/state                           # settings, queue, checks, runs, dollars spent
```

## First article

1. Fill in the settings. Send only what changes; the names are in `GET /api/settings`:

   ```sh
   $RUN call $URL/api/settings PUT '{"client":{"name":"Acme","siteUrl":"https://acme.com","audience":"Owners of small plumbing firms","brandVoice":"Plain. Short sentences."},"content":{"ctaText":"Try Acme","ctaUrl":"https://acme.com/start"},"market":{"country":"us","language":"en"}}'
   ```

2. Put keywords in the queue, one per line, optionally `keyword,slug,priority` (1 comes first):
   `$RUN call $URL/api/keywords '{"csv":"best crm for plumbers,,1\nplumbing invoice template"}'`
3. **Ask before you write the first one: it costs about $0.20, at most $0.60.** Then `$RUN call $URL/api/write POST`
   takes the next keyword and answers with a run. `$RUN call $URL/api/runs/<id>` shows its steps, its result and `usd`.
   It takes a few minutes and goes on when the terminal closes.
4. Read the article with the user: `$RUN call $URL/api/articles/<id>`, or the queue on the page. If the tone is off,
   change the instructions of a step (**Playbook** on the page, or `PUT /api/playbooks/<stage>` with `{"content":"…"}`),
   and try them with `POST /api/test` and `{"keyword":"…"}`, which costs the same and touches neither the queue nor the CMS.

## Publishing

`publish` in the settings decides what happens to an article once it is written: `off` keeps it in the app, `draft` puts it
into the CMS as a draft, `live` puts it on the site. `daily` is how many keywords the noon job writes, 0 for none.

**Set `live`, `daily` above 0, or refresh `write` only when the user asked for exactly that**: each works from then on
without asking. Say what it costs a month. Recommend `draft` and one article read by a person before each goes live.

| What | Call |
| --- | --- |
| Put one article into the CMS as a draft / on the site / off the site | `POST /api/articles/<id>/draft`, `/publish`, `/unpublish` |
| Ask the CMS what a person published, unpublished or deleted there | `POST /api/cms/check` |
| Remove a keyword and its article from the app | `DELETE /api/keywords/<id>` |

`call` takes the method before the body: `$RUN call $URL/api/articles/3/draft POST`.

A post that is in the CMS already is never written over by publishing. When another post has the same address, the app
stops and names it. Strapi cannot unpublish over its API: do it in Strapi, then check the CMS.

**Strapi** has no fixed kind of post, so the settings must say where each part goes. Read the content type in the user's
repository (`src/api/<name>/content-types/<name>/schema.json`), ask for its field list, or look at one entry:
`curl "$STRAPI_API_URL/api/articles?pagination[pageSize]=1" -H "Authorization: Bearer $STRAPI_API_TOKEN"`. Then set `cms`:

- `collection`: the plural API name, such as `articles`.
- `fields`: the names of `title`, `slug`, `excerpt`, `body` and `metaDescription` there. Leave `excerpt` or
  `metaDescription` empty when there is none; Strapi refuses names it does not know.
- `bodyFormat`: `blocks` for Strapi 5's rich text blocks, `markdown`, or `html`.
- `publicUrlPattern`: such as `https://acme.com/blog/{slug}`. Strapi does not know the public address of a post.

## Keeping articles fresh

Every morning the app takes up to 8 published articles (`refresh.batch`) that it has not looked at for 7 days, asks Google
for the keyword, reads the pages that rank, and writes down one decision each:

- **Duplicate** (`dedupe`): a weaker copy of another article with the same title or slug. A rewrite links to the stronger one.
- **Too thin** (`expand`): under 500 words.
- **Has gaps** (`refresh`): the ranking pages cover something that this article does not.
- **Leave as it is** (`leave`): nothing to add, or Google's results could not be read.

`refresh.mode` is `report` by default: decisions only. `write` also rewrites the text on the site. Title, address and
publish state stay. A rewrite that is shorter than 60% of the article, or loses its headings or its link, is thrown away,
and so is one for an article that somebody edited in the CMS since the app last wrote it. The text before the first rewrite
stays in the database. From a terminal: `POST /api/refresh` with `{}` for a report, or `{"write":true,"slug":"…"}` for one
article; `"overwrite":true` also replaces a person's edits.

With Search Console connected ([how](../../shared/web/README.md#google-search-console-and-analytics)), the page shows
indexed articles, impressions and clicks of the last 28 days, and the check starts with the articles that are seen most.

## Cost

US dollars, from Monid's `/v1/inspect` and Cloudflare's list prices on 2026-12-29.

| Step | First choice | Price | When it is down |
| --- | --- | --- | --- |
| Google's first page | `litescrape /google/search` | 0.00015 | `crawl4ai`, 0.0004; then `serpapi`, 0.015 |
| Read a ranking page (5) | `litescrape /web/fetch` | 0.00015 each | `keenable`, 0.001; then Exa, 0.004 for five |
| Outline, draft, edit, fact-check | AI Gateway: Claude Sonnet | 0.15 to 0.20 an article | Gemini, then Claude Opus |
| Check one published article | the search, 5 pages, Claude Haiku | about 0.003 | GPT and Gemini small models |
| Rewrite one | AI Gateway: Claude Sonnet | about 0.10 | Gemini, then Claude Opus |

Limits stop a run before it goes past them: $0.60 an article, $0.05 a check, $0.50 a rewrite. One article a day is about $6
a month. A keyword that fails three times is not tried again by itself.

## Rules

- Nothing in an article may be made up: the fact-check removes or softens every number, date, price and named claim that is
  not in the research. Its corrections are shown with the article. Still have a person read it before it goes live.
- The text has no links except the user's own call to action, which the code adds.
- The app stores nothing about a brand in its code. Another brand is another deploy with its own `slug` and database.

## Limits

Confirmed offline only, with stand-ins for Google, Monid, the models and the three CMSs. Check the first draft in the real
CMS before you turn on anything automatic. It makes no images and does not track ranks; for ranks, see `ai-seo-tool`.

## Files

```
app/app.json               port, secrets, the two daily jobs
app/packages/core/src/     api.ts (every address), seo/ (steps, CMS adapters, refresh), jobs/, migrations/
app/packages/dashboard/    the page: queue, refresh, playbook, settings
app/smoke.mjs              read-only check inside the image
```

Read `app/AGENTS.md` before you change the code.

## Done

Reply with the app's URL, the first article's title and what it cost, where it is now (app, draft or live), and what is
switched on: `publish`, `daily` and `refresh.mode`.
