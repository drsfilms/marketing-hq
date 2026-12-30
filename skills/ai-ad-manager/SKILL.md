---
name: ai-ad-manager
description: "When the user wants to review Meta and Google Ads spend, match it to HubSpot deals, stage ads for approval, pause weak Meta ads or manage Google Search campaigns. Runs in the user's Cloudflare account. Ad writes and the daily Google Ads agent start off."
argument-hint: "[channel and what to check or change]"
---

# AI Ad Manager

The app shows spend and results by channel. It keeps creatives, proposed launches and a record of changes. A person
reviews launches in Approvals. An approved ad can start spending immediately. A cloned ad or ad set starts paused.

`<skill-dir>` is this directory. `<repo>` is the repository root. See the shared [web app guide](../../shared/web/README.md)
and the [app README](app/README.md).

## Before you deploy

Find out which accounts the user wants to use, what counts as a conversion, which CRM fields to use and what daily ad
budget they allow. Confirm which actions they want to review themselves. Leave all write switches off for setup.

Check Node 22.13 or later, Docker and the user's Cloudflare account. Explain the cost of Workers Paid, a container,
Postgres and R2. Model and image edits and some keyword lookups cost extra. The default limit for these calls is $5 in
24 hours. It does not cover ad spend. Get approval for the deployment and costs first.

For PlanetScale, use the direct Postgres endpoint on port 5432. Port 6432 and PgBouncer in transaction mode
can switch sessions between queries. Session advisory locks are unsafe there. This app uses Postgres lease rows
for jobs and checks ownership again before each live write.

## Deploy

Follow [First deploy of an app](../../shared/web/README.md#first-deploy-of-an-app).

```sh
APP=<skill-dir>/app
RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP
$RUN deploy $APP --dry-run
$RUN deploy $APP
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
```

Require Cloudflare Access. Limit access to people who may see campaign and deal data. Use a Service Auth policy for
terminal calls. Set only the [secrets](app/README.md#connections) for the features in use. Keep their values out of chat,
logs and files in the repository.

## First run

1. In Connections, check each free read, pick the ad accounts and check missing HubSpot properties. In Account settings
   set the Meta launch date before choosing **Sync now**. Meta history starts there, up to 37 months back, or
   covers 90 days if left blank. Run sync again after moving the date earlier. The pause engine skips ads
   created before the first covered day and ads whose creation date is missing.
2. Check spend against the platforms for the same days. Confirm the conversion type and volume, landing pages, HubSpot
   fields and [UTM names](app/docs/utm_naming_convention.md). Sync again after changing CRM fields.
3. Preview the pause decisions, check the campaign ids and budget, and review a staged launch with writes locked.
4. Only enable the [write switches](app/README.md#write-switches) the user explicitly approved. Turn the daily agent
   on separately. Check the first run in the account and in the app.

For a report use `bin/pause-report.js`, `bin/gcore-report.js` or `bin/gagent-report.js` under the app directory.
For new ads read the [Meta rules](app/meta_ad_ruleset.md) and review the destination, spend limits and copy before
staging. Never approve a launch on the user's behalf without permission.

If a write has an unknown result, stop. Check the destination account and the recorded action in Account settings.
Only a person who knows the outcome should mark it applied or failed. Never replay the request to find out.

## Review a change

Save edits and check the complete card again, including files and every target. Use a new key for each upload.
A revision pauses the old ad in each target that succeeded. Check warnings for old ads still running.
Queue Reddit writes in Approvals too. Review the account, method, path and body.

Retry only failed or unsent targets. This includes dry runs and partial launches. For a clone that already
has a group or ad set, use **Finish the copy**. This applies the approved Meta audience and cap before copying
ads. History shows which retry covers each target. Check unknown sends first. Enter the confirmed id for a
created ad or copy in Settings. An uploaded image, video or creative still needs an ad. Reviewing a successful
revision can pause its old ad.

Set limits in the ad account currency. Enter the HubSpot home currency in Settings. The app shows return on
ad spend and cost per qualified deal only when the two currencies are known and match.
Check the first covered day and the sync notices before reporting return on spend. Choose a conversion present
in the imported history before enabling automatic pauses. Resume uses the manual switch. Only a person can edit
blocked promotion terms in Settings.
