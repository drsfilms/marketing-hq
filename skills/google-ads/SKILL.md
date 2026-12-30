---
name: google-ads
description: "When the user wants to review one Google Ads account, find the first search keywords for Testing, move converting terms to Winners, block waste or check spending. Deploys a private app on the user's Cloudflare account. It shows spend, serving health, search terms, proposed changes and each run. Daily reviews and writes start off. A person can approve each change. Brand stays read-only."
argument-hint: "[website | Google Ads customer ID | keywords]"
---

# Google Ads

A daily review of one Google Ads account. Testing finds search terms. Winners gets exact matches for the terms that convert
at the right cost. Brand stays read-only. One Next.js container serves the page and the JSON API behind Cloudflare Access.
Postgres holds the reports, settings, decisions and what each run cost.

`<skill-dir>` is this skill's directory and `<repo>` is the root of the skills repository. The
[shared README](../../shared/web/README.md) explains how the apps run.

## Before you deploy

Ask the user in one message for what is missing.

- Which customer account and manager, if any? Are Testing, Winners and Brand already set up? A person creates these in Google Ads.
- What does the website offer, which searches fit, and which names belong to the user or to competitors?
- What is a conversion worth? Check the account currency, daily cap, landing page and ad copy with the user.
- Does Testing already have keywords? Start with those. Research and the first list are setup work.

Check Node 22.13+, Docker and the Cloudflare account. Explain the [cost](#cost), Workers Paid, Postgres and the separate
ad spend. Ask before deploying, paying for research, running a model or turning on a schedule or live changes.

## Deploy

Follow [First deploy of an app](../../shared/web/README.md#first-deploy-of-an-app). For Google Cloud access, manager access
and the developer token, see [Google Ads and Meta Ads](../../shared/web/README.md#google-ads-and-meta-ads). Start with
read-only access. Google may require write permission even to validate a change.

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
$RUN secret $APP GOOGLE_ADS_CREDENTIALS < key.json
printf %s "$GOOGLE_ADS_DEVELOPER_TOKEN" | $RUN secret $APP GOOGLE_ADS_DEVELOPER_TOKEN
printf %s "$GOOGLE_ADS_LOGIN_CUSTOMER_ID" | $RUN secret $APP GOOGLE_ADS_LOGIN_CUSTOMER_ID
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
```

Reviews need AI Gateway. If Overview lists `CLOUDFLARE_ACCOUNT_ID`, set the Cloudflare account ID for the Worker.

Only the database is required to start. Skip the manager ID for direct access and the developer token if Google does
not require it. Only the paid research backup uses Monid. Never print or commit a secret. Turn on Cloudflare Access for
the Worker. Until then it answers 403. Another account needs its own deploy, slug and database.

## First review

1. In **Settings**, save the customer ID, name, product and search intent. In **Overview**, press **Sync**. The first
   sync covers 90 complete days in the account's time zone. Check **Sync reports** and compare the totals with Google Ads.
2. Choose three distinct campaigns from the list. Testing and Winners must be Search campaigns. Check the amounts and
   shares. Add a landing page, a brand headline, at least two more distinct headlines and two descriptions.
3. In **Keywords**, check positives, negatives and search terms. If necessary, use [First keywords](#first-keywords).
4. Check the setup list on **Overview**. Keep writes off. With the user's approval, press **Run review**. Read the
   report, tool calls and cost in **Runs**, then inspect each request on **Changes**.
5. To run every morning, set `daily` to true. The job syncs first at 8 am New York time. A failed report stops that
   review. To change the time or zone, edit the job in `app.json` before deploying.

For the same steps from a terminal, set the Access service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.

```sh
URL=https://<app>
$RUN call $URL/api/health
$RUN call $URL/api/state
$RUN call $URL/api/settings
$RUN call $URL/api/settings PUT '{"google_ads":{"customer_id":"<ten digits>"}}'
$RUN call $URL/api/sync POST
$RUN call $URL/api/runs/<id>
$RUN call $URL/api/run POST                        # after checking the sync and cost
```

Send only changed settings. Sync and review return a run ID. A manual review uses the last sync.

## First keywords

**From account** lists enabled Testing keywords. You can also paste a list or enter a website. Keyword Planner accepts the website alone or with up to 20 phrases.
Set the research language in Settings. Codes can include a region, as in `zh_CN`.
If the result is thin, ask before pressing **DataForSEO**. It checks the domain's ranking keywords, tries related ideas
when there are fewer than ten rows, including none, and checks intent in batches of 25. Nothing calls the paid backup automatically.

Review the list with the user. Suggestions need at least two words. Website results need known volume, at least 10 searches
by default. Keep only terms the user wants to pay for. The first 25 eligible terms go to Testing as PHRASE by default.
The app skips duplicates and existing positives and negatives. It uses the selected enabled group or the first enabled
group. Changing Testing clears the group selection. If there is no enabled group, it creates Discovery and a responsive search ad in the same request. Sync again after applying.

| What | Call |
| --- | --- |
| Account keywords, negatives and search terms | `GET /api/keywords` |
| Preview account keywords or pasted terms | `POST /api/research` with `{"source":"account"}` or `{"source":"paste","terms":["…"]}` |
| Keyword Planner | `POST /api/research` with `{"source":"planner","url":"https://…","terms":[]}` |
| Paid backup | `POST /api/research` with `{"source":"paid","url":"https://…","limitUsd":0.25}` |
| Add the reviewed list | `POST /api/seed` with `{"terms":["…"],"reviewed":true}` |

## Changes

**Leave both locks off until the user specifically requests live writes.** For live use, a person grants suitable
Google Ads access. Set `WRITES_LIVE` to `"true"` in `app.json` and deploy again with permission. Then choose `writes.mode`.

| Mode | What happens |
| --- | --- |
| `off` or deploy lock off | Google validates the request. Nothing changes. |
| `ask` | Each change waits for a person. Start here. |
| `auto` | Budget increases and removing a negative the app did not add still need approval. Other changes within the limits apply immediately. |

On **Changes**, read the reason and exact request. Approval checks the guards and live resources again. It uses the
saved brand verdict for the same term and checks the current name lists. A changed plan or live state ends the proposal.
A read failure, old sync, drop in serving or exhausted run limit leaves it waiting. Check the error before approving again.

Undo can remove an added negative, resume a paused group or restore the exact previous budgets. In ask mode approve
the undo separately. Serving health never blocks undo. The agent skips changes a person declined or undid for 30 days.
This includes the same negative in the same campaign and group with a different match type, or budget changes in the
same direction for both campaigns. If just one campaign repeats a move, the change waits for approval even in auto.
**Propose again** lets a person request a fresh check. It waits for approval even in auto.
The page shows who submitted keywords, approved, refused, requested undo or checked a change. Calls without an email show `service`.

| What | Call |
| --- | --- |
| Newest 200 decisions plus all waiting and unknown | `GET /api/changes` |
| Approve or refuse | `POST /api/changes/<id>/approve` or `/refuse` |
| Propose a declined or undone change again | `POST /api/changes/<id>/reconsider` |
| Request undo | `POST /api/changes/<id>/undo` |
| After a person verified an unknown result in Google Ads | `POST /api/changes/<id>/checked` |

If a live change is `unknown`, stop. Look in the account and its change history. Only after a person verifies the outcome
should they mark it checked and sync. Never resend an unknown change. A lost validation answer is `refused` and leaves
the account unchanged.

## Cost

US dollars for app calls. Google bills ad spend separately in the account currency.

| Step | Service | Limit in US dollars |
| --- | --- | --- |
| Sync, account keywords, Keyword Planner, validation | Google Ads API | 0 |
| Review including brand and intent checks | AI Gateway, BEST by default with backups | 1 per run |
| Approve a promotion with a saved verdict | Google Ads API | 0 |
| Propose a promotion again or check an older proposal without a verdict | AI Gateway | 1 per run |
| Paid website backup including intent | Monid DataForSEO and AI Gateway | 0.25 per run |
| All paid calls together | `DAILY_LIMIT_USD` | 3 per rolling 24 hours |

A daily review alone has a limit of $30 over 30 days. Use models with known prices. The client counts reported usage
and the maximum cost of requests that went unanswered. The app estimates the cost of answers without usage.
Before each model the run needs room for three attempts.
Set a spending limit at AI Gateway too. Check **Runs** for usage, including failed runs.

## Rules

- The agent can read notes, numbers, health and keywords, check intent, add or remove negatives, promote, pause a Winners
  group and rebalance. It has no keyword research or seed tool. It cannot create campaigns or pause the last Winners group.
- A promotion uses all 30 days of spend and conversions for that term across Testing, including groups with no conversions.
  The total must meet the minimum conversions and CPA limits. Search terms over 30 characters stay out of headlines.
  Own names and blocked terms are refused. Competitors are refused
  by default. With `safe_copy` the keyword can be used without putting it in a headline. Check ignored names on Overview.
- A negative cannot block an enabled target. EXACT matches the whole term. PHRASE matches consecutive words.
  A spike needs zero conversions, at least half the waste threshold yesterday and more than twice the average of
  earlier days with spend. A new term only needs the floor and zero conversions.
- The agent cannot raise the combined daily budget. The cap includes Brand. A cut with no increase is allowed above
  the cap. By default each budget must stay within 10% of both its opening amount for the account day and its live
  amount. The daily step sets no floor across days, so allow for repeated cuts when choosing the step and how often to review.
  An exact restore skips the step check. A checked change counts if both requested amounts match the live budgets
  or the amounts just before the next applied change that day.
- Writes need all reports synced successfully in the last 12 hours. Reports through yesterday or the day before
  count in the account time zone. Gaps in campaign activity only warn. Overview checks the three chosen campaigns
  and other enabled campaigns with spend in the last 90 days.

## Limits

Tested offline only with stand-ins for Google Ads, Monid and AI Gateway. No live account, spend or deployment was tested.
Start with validation. Compare the first live change with Google Ads before enabling automatic changes. Shared lists and
shared budgets are read-only. Promotions and seed batches have no one-click undo.

## Files

```
app/app.json               port, secrets, write lock, daily limit and job
app/packages/core/src/     api.ts, google-ads/, jobs/, migrations/
app/packages/dashboard/    Overview, Changes, Runs, Keywords, Settings
app/smoke.mjs              read-only check inside the image
```

Read `app/AGENTS.md` before changing the code.

## Done

Reply with the URL, data age, what the first review found and cost, what waits for a person, whether the daily job is on
and the effective write mode.
