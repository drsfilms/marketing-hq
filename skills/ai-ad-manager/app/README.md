# AI Ad Manager

Express serves the pages and JSON API. The server and jobs use one Postgres database. R2 holds creatives, editable
source and reference files. Cloudflare Access signs people in. The app reads `x-forwarded-email` from the Worker.

## Run

See the [shared guide](../../../shared/web/README.md) for setup, secrets and deployment. From the repository root run

```sh
APP=skills/ai-ad-manager/app
node shared/web/app.mjs test "$APP"
node shared/web/app.mjs dev "$APP"
node shared/web/app.mjs deploy "$APP" --dry-run
```

After approval, deploy without `--dry-run`. Allow only the intended users in Access. The only public path is
`/api/reddit/callback`. If using Reddit, bypass Access for exactly that path. The callback checks a single-use state.
Set `DATABASE_URL` through `app.mjs secret`. Use the direct Postgres endpoint on port 5432. The server and jobs run
the migration under a transaction advisory lock on startup. Jobs and live sends use rows in `job_leases`.
Each lease lasts two minutes and renews every 30 seconds. Before each live write the app checks the account
lease and any job leases. If the check fails the write stops. A crashed worker's lease expires on its own.

With dependencies and the generated client present, `npm test` runs the app, connections, PGlite integration and Google
Ads tests offline. `npm run typecheck` checks the TypeScript. Local tests use a temporary database and local files.
Without `DATABASE_URL` the development server uses in-memory PGlite. Data goes away on restart. The deployed image
requires Postgres. Run `node smoke.mjs` inside the image for a read-only check of the pages and reports.

## Connections

Give the Worker secrets through `printf %s "$VALUE" | node shared/web/app.mjs secret "$APP" NAME`. Supply the value
privately. A missing provider can be configured later. Select an account in Connections. The app stores the choice and
time zone in Postgres. Changing an account turns off its write switches. Changing the Google account also stops the daily agent.

| Service | Settings |
| --- | --- |
| Meta | `META_ACCESS_TOKEN` with access to the account. Optional `META_AD_ACCOUNT_ID`, `META_PAGE_ID`, `META_IG_ACTOR_ID` and `META_API_VERSION`. |
| Google Ads | `GOOGLE_ADS_CREDENTIALS` as one JSON service account or authorized user credential. Set `GOOGLE_ADS_DEVELOPER_TOKEN` and the manager's `GOOGLE_ADS_LOGIN_CUSTOMER_ID` as needed. `GOOGLE_ADS_CUSTOMER_ID` is the fallback. |
| HubSpot | `HUBSPOT_TOKEN` with read access to deals, contacts, companies, associations and property definitions. See [attribution](docs/hubspot_attribution.md). |
| Reddit | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_REDIRECT_URI` and a long random `TOKEN_KEY`. Sign in through Connections. The encrypted grant is a private R2 file. Changing the key requires signing in again. |
| Models and media | `AI_GATEWAY_TOKEN` for AI Gateway and `MONID_API_KEY` for image work, file sharing and paid research. These stay on the Worker. |

For `bin/` set `APP_URL` to the app's HTTPS origin. Set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` for an Access
service token with a Service Auth policy. Use `stage-creative.js` for library entries, `attach-source.js` for editable HTML,
`complete-sizes.js` for missing images, and `stage-launch.js` or `stage-google-launch.js` for the approval queue.
`stage-video.js` needs ffmpeg and ffprobe. Review the targets first. With writes enabled it can **archive paused ads**
to fit the 50-ad limit and upload videos before approval. Use `--print` on the video tool to check the groups first.

## Settings and data

Account settings shows sync results, costs, write locks and unresolved actions. `GET /api/config` reads the current
settings. `PUT /api/config/:name` merges objects and replaces arrays. It rejects unknown keys. The JSON files under
`clients/` supply defaults only. A server refreshes within a minute. Jobs refresh at startup. Advanced settings include
the [UTM registry](docs/utm_naming_convention.md), Google setup plans, dated adjustments, campaign rules and copy.

The six-hour sync also updates the PMax and video asset reports. Search jobs skip these reports.
The first ad sync covers 90 days by default. Set `sources.meta.launch_date` to start Meta reports on the launch
day, up to 37 months ago. The API also accepts `sources.launch_date`. Moving the date earlier fills missing
days at the next sync. Account settings shows the first covered day, including days without impressions.
The app reads ad reports in periods of up to 14 days. Subsequent syncs read 14 days of
impression share and 30 days of reports that include conversions. HubSpot gets a full read daily and a 15-minute overlap on incremental reads.
Each ad report period is replaced in a transaction. Removed rows drop out of that period. Current objects keep a history of changes to watched settings.
An error marks that report stale while the rest continue. A day follows the ad account's time zone. Year-to-date and
lifetime numbers only cover imported history. Reach sums daily campaign reach and can count the same person more than
once. Use accounts in the same currency for comparisons. The app does no currency conversion.

| Job | America/New_York | Work |
| --- | --- | --- |
| `sync` | Every six hours | Refresh connected sources. The same action is available in Settings. |
| `pause-sweep` | 09:00 | Sync Meta, check active ads and record decisions. |
| `gads-core-daily` | 09:00 | Sync, check selected campaigns and propose exact negatives. Missing CRM data blocks proposals. |
| `google-ads-daily` | 10:00 | Skip unless `client.agent.enabled` is on. Sync Google Ads before running. |

## Write switches

`ACTUATOR_LIVE` and `PAUSER_LIVE` are strings in `app.json`. Both start at `"false"`. A change needs a deployment.
Every real write needs `ACTUATOR_LIVE=true` and its own setting below. All start off.

| Action | Required setting |
| --- | --- |
| Manual launches, clones, status changes, Reddit and video preparation | `sources.writes_enabled` |
| Automatic Meta pauses | `PAUSER_LIVE=true`, `sources.pauser.enabled` and a counted conversion |
| Approved core negatives and undo | `core_automation.apply_enabled` |
| Agent, Google setup and adjustments | `client.writes.enabled` |

With a lock closed the app previews the Meta payload, uses Google validation or refuses an apply. Approval of a new ad
can create an **active** ad. Clones start paused. Set the agent's two campaign ids, brand terms, conversion actions,
landing pages, headlines, descriptions and total daily budget cap before enabling it. It does not create campaigns.

The app blocks writes when required reports are missing, failed or older than 12 hours. It records the action before
sending. A lost answer blocks more writes to the account. Check the platform, including the object id, status and time.
In Account settings mark the action applied or failed only after confirming the result. This only updates the record.
The next sync, status check or send marks an interrupted send unknown once its lease is free. Jobs have no automatic retries. `/health` shows the locks and
`/api/busy` reports work in progress.

The [pause report](commands/ad-pause.md) explains how to preview or review a sweep. The engine protects converters
and the last active ad in each set. It skips ads created before the first covered day or missing a creation
date. Moving the launch date later changes the spend window but keeps known conversions protected.
It checks dead clicks, low click-through rate in both windows, spend without a
conversion across the same concept, and crowding. Quality decisions get the pause allowance first. A live pause checks
the current ad status again.

## Google Ads changes

Review budget increases and requests to remove negatives the agent cannot trace to this app in Changes.
Approval checks serving health again. A failed approval stays pending. For 30 days after a rejection or undo,
the agent skips the same negative across match types and budget moves in the same direction for that campaign.
The daily step applies to both the live amounts and the amounts before the first change of the account day.
A write confirmed later counts on the day it was sent. Undo skips serving health and the step limit. It checks
that the live amounts still match the change and that the restored amounts fit the cap.

The agent totals spend and conversions for a search term across Testing before promoting it. A negative must leave
enabled target keywords alone. It needs zero conversions and the configured waste spend, or a spike. For a spike,
yesterday must exceed twice the prior seven-day average, with a positive average and at least the larger of $10
and half the waste limit.

## Cost and files

The shared client uses backup models. The agent stops at the first answer without tools or after 24 steps.
Allow $2 per agent run, $0.60 per HTML edit and $1 per image edit. Google Keyword Planner runs first for free.
A DataForSEO fallback has a $0.10 limit per lookup. `DAILY_LIMIT_USD` defaults to $5 across a rolling 24 hours.
The app reserves the run limit and records costs in `paid_runs`. Token costs are estimates. The shared client
counts lost requests. The app estimates answers without usage and keeps the reservation for an interrupted run. A last answer
can cross a limit. These limits exclude ad spend, hosting and database charges.

Upload bytes to `PUT /api/uploads/<key>` under `creatives/` or `references/`. For large files send `?op=start`, then
`?op=part&id=…&n=1` and subsequent parts, then `?op=join&id=…` with the JSON list in `parts`. Use 16 MiB parts.
The media route `/api/storage/image?key=…` accepts ranges. Meta video uploads and image edits use temporary shared
links. The shared client's link creation copies the object into memory and has a 1 GB workspace limit. Explicit
share links for external previews may last seven days. Keep them private.
