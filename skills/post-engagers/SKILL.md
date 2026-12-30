---
name: post-engagers
description: "When the user wants leads from LinkedIn engagement, or asks to track who reacts to or comments on a post or a profile every day: a LinkedIn engager tool for their team. Deploys a hosted Post Engagers app on the user's own Cloudflare account: paste a post or track profiles daily, and the people who reacted or commented land with a full profile and a work email from an Anymail Finder → Data Legion → Apollo → Hunter waterfall, checked, in a searchable table with CSV export. Lookups are paid through Monid. By default ask for a post or profile and queue the first list from the terminal; do not send the user into the app to paste the URL. For a one-off pull, see enrich-linkedin-engagers."
argument-hint: "[linkedin post url | linkedin profile url]"
---

# Post Engagers

A small web app the user deploys to their own Cloudflare account. It turns LinkedIn engagement into a verified lead list:

- **One post:** paste a post URL. The app pulls the people who reacted or commented, keeps one row per person, opens each
  profile, finds a work email, and checks it.
- **Tracking:** add a LinkedIn profile. Every morning a job pulls that profile's new posts and runs each one through the
  same pipeline. "Net new" means people first seen in a time window. The app shows them per profile and in one list for
  everyone, and exports them as CSV.

The app sits behind Cloudflare Access, so only the people the user allows can open it. Lookups are billed in US dollars to
the Monid wallet.

**Limit:** the app gets at most 100 reactions and 100 comments per post, and no replies to comments. Say so before the
user queues a post with more.

If the user only wants a one-off list as a file, use the `enrich-linkedin-engagers` skill instead.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

```
<skill-dir>/app/             the app
  app.json                   port, secrets, size, the daily track job
  packages/core              schema, worker, email waterfall, tracker, JSON API
  packages/dashboard         Next.js UI at / and the /api catch-all
  cli.mjs                    queue, status, track, export (used by the daily job and for local work)
  smoke.mjs                  read-only API smoke test inside the image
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
```

Never print a secret or write it into a file. Turn on Cloudflare Access for the Worker; until then it answers 403. Do not
add `publicPaths`: the app has no login of its own.

Prove it before you hand it over, with the service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`:

```sh
$RUN call https://<app>/api/health
$RUN call https://<app>/api/stats
```

`/api/health` answers `{"ok":true}` and `/api/stats` answers with zeros on a new database. Running `deploy` again is an
update. The database keeps every job, person, and tracked profile.

## 2. Set it up

Do this from the terminal. The page is how the user looks at the list afterward. Do not ask them to paste a URL and click
**Scrape engagers** or **Start tracking**. **Ask your agent**, in the top right of the app, copies a prompt that says the
same.

Unless the user already gave a LinkedIn post URL or a profile URL, ask one question: a post to scrape once, or a profile
to watch every morning.

The first scrape uses a profile cap of 25 unless they name a different cap. **Tell them the cost in dollars and wait for
a yes before you queue anything.** For 25 people plan on about
$0.55, and pass the amount they agree to as `maxUsd`. Do not raise the cap or track
more than one profile until they agree.

```sh
$RUN call https://<app>/api/jobs '{"url":"<post url>","maxProfiles":25,"maxUsd":1}'
$RUN call https://<app>/api/tracked '{"url":"https://www.linkedin.com/in/<user>","backfillDays":7,"maxProfiles":25}'
```

The app does the scraping, so closing the terminal does not stop it. Adding a tracked profile starts its first check
immediately and queues every post of the last `backfillDays` days, each with its own cap. Read the jobs until the status
is `done` or `failed`:

```sh
$RUN call https://<app>/api/jobs
```

`failed` means show that job's `error` and stop. Then reply with the app URL, what you queued, and the counters.

## 3. Use it

In the app: **New scrape**, **Tracking** (Check now, Pause), **Everyone** (lifetime list with net-new filters). Every view
has Export CSV. From the terminal:

| What | Call |
| --- | --- |
| Jobs, one job | `GET /api/jobs`, `GET /api/jobs/<id>` |
| People of a job, as CSV | `GET /api/jobs/<id>/people`, `GET /api/jobs/<id>/export.csv` |
| Try a job again | `POST /api/jobs/<id>/retry` |
| Everyone, as CSV | `GET /api/people`, `GET /api/people/export.csv` |
| Tracked profiles | `GET /api/tracked` |
| Check one now, pause or resume it | `POST /api/tracked/<id>/check`, `POST /api/tracked/<id>/toggle` |

`call` takes the method before the body: `$RUN call https://<app>/api/jobs/3/retry POST`. Ask before a retry or a check:
both can cost money.

Accepted post URLs: `linkedin.com/posts/<slug>-activity-<id>-…` (also `-ugcPost-` and `-share-`),
`feed/update/urn:li:activity:<id>`, `urn:li:ugcPost:<id>`, `urn:li:share:<id>`, or the bare post id.

## Cost

Prices from Monid's `/v1/inspect` on 2026-12-29. Every call carries a limit just above its price, so a price rise moves on
to the backup or stops the job instead of costing more.

| Step | First choice | US dollars | When it is down |
| --- | --- | --- | --- |
| Reactions and comments of a post | `anyapi /linkedin.post_reactions`, `/linkedin.post_comments` | about 0.005 per post | two other sources, up to 0.0077 |
| Profile | `anyapi /linkedin.profile`, cheapest working source | about 0.0015 per person | two other sources, about 0.004 |
| Email 1 | `anymailfinder /find-email/person` | 0.0195 per email found, already checked | the next email provider |
| Email 2 | `datalegion /person/work-email` | 0.01 per person found | the next one |
| Email 3 | `apollo /people/match` | 0.026 per match | the next one |
| Email 4 | `hunterio /email-finder` | 0.0245 per email found | |
| Check for emails 2 to 4 | `anymailfinder /verify-email` | 0.0039 per email | `hunterio /email-verifier`, 0.01225 |
| Tracked profile check | `anyapi /linkedin.profile_posts_full` | 0.004 per page of posts, 6 pages at most | another source, 0.005 |

Each email provider runs only for people whose search is still open (see [How it works](#how-it-works)). A person found at
the first provider costs about $0.02 in all; the worst case, where every provider finds an email and only the last is good,
is about $0.09.

**Every scrape has a spending limit.** Pass `maxUsd`, or leave it out for $0.02 plus $0.04 per person in the cap ($1.02 for
25). When the limit is reached the scrape stops and keeps what it has. A retry may spend that much again, or its own
`maxUsd`. Backups count toward the same limit.

The profile cap defaults to 50 and cannot go above 200. It limits the profile and email steps. People profiled in the last
30 days are reused across posts at no cost, and their email is not looked up again unless their company changed. The app
records what each job really cost. The cost of a tracked profile's check is not part of a job's total.

**Options** go into `vars` in `app.json`, as text, and apply with the next deploy:

| Name | Default | Meaning |
| --- | --- | --- |
| `EMAIL_WATERFALL` | `anymailfinder,datalegion,apollo,hunter` | which providers, in which order |
| `MAX_PROFILES_PER_JOB` | `50` | the default cap |
| `PROFILE_REFRESH_DAYS` | `30` | how long a profile is reused |
| `TRACK_MIN_AGE_HOURS` | `20` | how old a tracked post must be before it is scraped |

The time of the daily check is in `jobs` in `app.json`.

## How it works

- One job at a time. The job row stores which stage is done, so a restart resumes it. Each finished batch of ten people is
  saved with its cost. A `running` job without a heartbeat for 3 minutes is taken over.
- Every call carries an idempotency key built from a random per-database id, the job, the attempt and the input, so a
  resumed stage does not pay twice.
- When an endpoint is down, gone or too slow, the app asks the next one in the table. After three failures in a row it is
  asked last for ten minutes. The job stops, and can be retried, only when no source of a step answers, the wallet is empty
  or the spending limit is reached.
- One row per person, keyed on the LinkedIn member id (`ACoAA…`). Company pages that react are skipped.
- **Verified** means Anymail Finder's live check of the mailbox says `valid`. The addresses it finds itself are already
  checked. When the check cannot decide, the address is kept as unverified. If Apollo has confirmed such an address, the
  search ends there. Invalid and disposable addresses are dropped, and so are free mail addresses such as Gmail.
- An address at another company than the profile's current one, such as a side business, is only a fallback. Then the
  company domain stays empty.
- Hunter runs only when the employer's domain is known, from the profile's website list or from Apollo. Given only a
  company name it can pick another company and return an address there that passes the check.
- Company size is known only for people who reached Apollo.
- Tracking scrapes each post once, after it is 20 hours old, so most of its engagement is in. Posts by other authors are
  skipped.

A paid run on 2026-12-29 (one post, 5 people) confirmed the answers of the LinkedIn, Anymail Finder, Apollo and Hunter
endpoints. Not seen for real yet: the cheaper LinkedIn sources, Data Legion, Anymail Finder's check and the tracked
profile's posts. Look at the first scrape and the first tracked profile by hand. An answer without the expected list fails
the job; it does not look like an empty post.

## Done

Reply with the app URL, the health check, and, for a scrape, the job counters: engagements, unique people, new people,
profiles, emails found, verified, and the cost. If a stage failed, say which one and show the job's `error`.
