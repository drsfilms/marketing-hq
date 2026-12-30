---
name: analytics-dashboard
description: "When the user wants a dashboard, KPIs or charts from their own data, or wants to see their marketing numbers in one place. Deploys a hosted app on the user's own Cloudflare account that reads Google Analytics 4, Search Console, any Postgres database (such as the one of another app) and uploaded CSV files. A person picks what to add up, a date and a group on the page, and the app draws the board: trend, calendar, weekdays, spread, shares, bars and groups by week, with a date range and a comparison with the days before. It reads and never writes to a source. No model and no paid calls: the only cost is hosting."
argument-hint: "[what to measure | a CSV file]"
---

# Analytics dashboard

Boards from the user's own numbers. A Next.js app serves the page and the JSON API from one container; Postgres holds the
boards, the uploaded files and recent answers of the sources. The page is private behind Cloudflare Access, so a link to a
board opens only for people who can sign in.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Before you deploy

Ask the user, in one message:

- Which numbers do they look at most, and where are they: Google Analytics, Search Console, a Postgres database, or a tool
  that exports CSV? One source is enough to start, and the app works with none.
- Who should see the boards?

Check that Node 22.13+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`). Tell the user the
[cost](#cost). Deploy only after they say yes.

## Deploy

Follow "First deploy of an app" in the [README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP                                     # offline and free
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
```

`DATABASE_URL` is a database of the app's own. Then connect the sources that the user named:

| Source | Secret | How |
| --- | --- | --- |
| Google Analytics, Search Console | `GOOGLE_CREDENTIALS` | One service account key for both: [steps](../../shared/web/README.md#google-search-console-and-analytics). `$RUN secret $APP GOOGLE_CREDENTIALS < key.json`, then delete the file |
| A Postgres database | `SOURCE_DATABASE_URL` | Its connection string, with a login that may only read (below) |
| Anything else | none | Upload a CSV on the page, under **Data** |

```sql
create role analytics_reader login password '…';
grant usage on schema public to analytics_reader;
grant select on all tables in schema public to analytics_reader;   -- or only the tables that boards need
```

The app asks everything in a read-only transaction, but make the login read-only as well; the Data page warns when it is
not. Tables with personal data that no board needs are better left out of the grant.

Never print a secret or write it into a commit. Turn on Cloudflare Access for the Worker; until then the app answers 403.
Running `deploy` again is an update; boards and files stay.

## First board

Until there is a board, the page shows a sample one with made-up numbers, labelled as such. Make the first real one with the
user, on the page (**New board**) or from a terminal, with the Access service token in `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`:

```sh
URL=https://<app>
$RUN call $URL/api/tables/analytics                # GA4 properties; also: search, postgres, csv
$RUN call "$URL/api/fields/analytics?table=properties/123"
$RUN call $URL/api/boards '{"name":"Sessions by channel","source":"analytics","table":"properties/123","measure":"sessions","date":"date","group":"sessionDefaultChannelGroup"}'
$RUN call "$URL/api/boards/1?start=2026-01-01&end=2026-01-31"
```

Use only tables and columns that `tables` and `fields` list. `measure` is a `number` field, or `"*"` to count rows (database
and CSV). `date` is a `date` field. `group` is a `text` field; pick one with few different values. When the user named a
business number ("revenue") and two columns could be it, ask which one.

`date` and `group` decide the charts:

| Board | Has | Shows |
| --- | --- | --- |
| A | a date and a group | line, calendar, weekdays, spread, groups by week, shares, bars |
| B | a date | area, calendar, weekdays, spread |
| C | a group | the total, shares, bars |

A and B also have the total, the same number of days before, a date range, and 7, 30 and 90 days.

| What | Call |
| --- | --- |
| Boards, files, and what is connected | `GET /api/state` |
| Change or delete a board | `PUT /api/boards/<id>` with the whole board, `DELETE /api/boards/<id>` |
| Ask the source again instead of using the kept answer | `GET /api/boards/<id>?fresh=1` |
| Import a CSV, or replace the rows of one | `POST /api/datasets` with `{"name":"…","csv":"…"}`, `PUT /api/datasets/<id>` |

`call` takes the method before the body: `$RUN call $URL/api/boards/1 DELETE`. Upload larger files on the page.

## How the numbers are made

- The line under a board's name says which table and columns it adds up.
- A window ends today (UTC) and has 30 days unless changed, 366 at most. Search Console's ends three days earlier, because
  Google holds back the newest days and the comparison would look like a fall. GA4 counts days in the property's time zone,
  Search Console in Pacific time, a database in UTC.
- Days without rows stay blank; they are not drawn as zero.
- Users, rates and average position are not offered: adding them up over days gives a wrong number. For the same reason
  sessions cannot be grouped by page. Search Console leaves rare queries out of a list, so the groups can be less than the
  total; the rest is "Other". When groups overlap, shares are not drawn.
- Google's answers are kept for 30 minutes, a database's for 5. When a source does not answer, the page shows the last
  numbers of that day and says so.
- CSV columns get their type on import. A date like 03/04/2026 is read as month/day unless the column shows otherwise, and
  the Data page says when it had to guess. One word among the numbers makes a column text; the page names it.

## Cost

No model, no Monid, and Google's APIs are free. What is left is hosting: Cloudflare's Workers Paid plan, the container while
somebody uses it, and a small Postgres. Questions to the user's database use that database's own capacity.

## Limits

Tested with stand-ins for Google; no real GA4 property or Search Console site was read yet. Compare the first Google board
with Google's own report. One database per deploy; another one is another deploy with its own `slug`. Materialized views are
not listed. A board adds up one column of one table: for a join or a ratio, make a view in the database. A question to the
database stops after 20 seconds; an index on the date column helps. A CSV has at most 10 MB, 100,000 rows and 60 columns.
Everyone who can sign in can change every board.

## Files

```
app/app.json               port and secrets
app/packages/core/src/     api.ts (every address), boards.ts, sources/ (Google, Postgres, CSV, sample), migrations/
app/packages/dashboard/    the page: boards, the board form, data, charts
app/smoke.mjs              read-only check inside the image
```

Read `app/AGENTS.md` before you change the code.

## Done

Reply with the app's URL, a link to the first board with its total for the last 30 days, and which sources are connected.
