---
name: enrich-linkedin-engagers
description: "When the user wants the people who engaged with a LinkedIn profile or post, or asks who liked or commented and how to reach them: scrape the engagers, find their emails, and verify them with Hunter. For a hosted tool the team reuses every day, see post-engagers. Also /enrich-linkedin-engagers."
argument-hint: "<linkedin profile or post url>"
---

# Enrich LinkedIn engagers

One LinkedIn profile or one post in. A folder of verified contacts out.

Scrape who commented or reacted, match emails, leave out people already in the CRM when the user asks, then verify the rest with Hunter. Each run writes its own artifact so the user can come back to it.

When they gave you a profile or post, do these three things even if they only pasted a URL:

1. Ask whether they want to connect their CRM so existing contacts are excluded.
2. Write a new artifact folder for this enrichment.
3. Tell them this same workflow can run daily on a cron that watches one or more LinkedIn influencers.

Setting up the tables, dashboard, and cron does not need a URL. If that is what they asked for, do sections 6 and 7 and stop. Do not invent a profile to scrape.

## Before you start

Every outside call goes through one client, `shared/monid.py` at the root of this repository (`<repo>` below), and is billed in US dollars to the Monid wallet. The key comes from a network secret for `api.monid.ai` or from `MONID_API_KEY`. Never write it in a file.

1. `python3 <repo>/shared/monid.py balance` prints the wallet. If it says there is no valid key, stop and tell the user.
2. Prices below were read on 2026-12-29. Read the current ones, and each input schema, before the first call. This is free:

   ```sh
   python3 <repo>/shared/monid.py inspect anyapi /linkedin.profile_posts_full
   python3 <repo>/shared/monid.py inspect anyapi /linkedin.post_comments
   python3 <repo>/shared/monid.py inspect anyapi /linkedin.post_reactions
   python3 <repo>/shared/monid.py inspect apollo /people/match
   python3 <repo>/shared/monid.py inspect hunterio /email-verifier
   ```

3. **Get a yes before you spend.** Tell the user the price in dollars before the scrape, and again before the emails. `run` needs `--max-cost` and refuses a call that would cost more.

| Step | Price |
| --- | --- |
| A profile's recent posts | $0.005 a call |
| Comments, or reactions, of one post | $0.004 a call each, up to 100 people |
| Email match | $0.026 a person, nothing for a miss |
| Email check | $0.012 an email, nothing for `unknown`, `webmail` or `disposable` |

## 1. What to scrape

Use the LinkedIn profile or post the user already gave. If they gave neither, ask for one:

- A profile (`https://www.linkedin.com/in/<username>` or the username). Pull that person's recent posts, then the people who engaged with those posts.
- A post URL. Scrape engagers on that post only.

For a profile, ask how many recent posts to include. Default to 5. Skip any post whose URL contains `groupPost`.

## 2. CRM exclusion

Before any paid call, ask whether they want to connect their CRM so people already in it are left off this list.

- If they say no, skip exclusion and write `crm.enabled: false` in the artifact.
- If they say yes, ask which CRM. HubSpot and Salesforce are the usual ones. Use a connector the user already has for it, or a CSV export of its contacts. Do not guess a table or a column.
- Find the contact email column, and a LinkedIn URL column when one exists.
- If you cannot reach that CRM, say so and ask for a CSV export. Continue the enrichment without the exclusion only if they say to.
- When you have a real contact list, drop an engager whose email or LinkedIn URL is already in it. Reason: `crm`. Do this after emails are found and before Hunter, so excluded people are not verified.

## 3. Scrape engagers

Profile posts:

```sh
python3 <repo>/shared/monid.py run anyapi /linkedin.profile_posts_full --max-cost 0.006 --out posts.json \
  --body '{"url":"https://www.linkedin.com/in/<username>","limit":5,"route":"harvestapi"}'
```

The posts are in `output.data.items`. `limit` can be ignored by a source that returns whole pages, so keep only the newest posts you were asked for (`createdUtc` is in seconds). For each post, scrape comments and reactions with the post's `url`:

```sh
python3 <repo>/shared/monid.py run anyapi /linkedin.post_comments --max-cost 0.005 --out comments.json \
  --body '{"url":"<post url>","limit":100,"route":"harvestapi"}'

python3 <repo>/shared/monid.py run anyapi /linkedin.post_reactions --max-cost 0.005 --out reactions.json \
  --body '{"url":"<post url>","limit":100,"route":"harvestapi"}'
```

100 is the most each call returns, and there is no next page. If a post has more, tell the user the list is the first 100 of each. If a reactions call fails, keep the comments you already have and record the skip. Do not fail the whole run for one post. `route` fixes the price per call; without it the price is per person.

Normalize each person:

- `linkedin_url` from `actor.linkedinUrl`
- `full_name` from `actor.name`
- `title` from `actor.position`
- `engagement_type`: `comment` or `reaction`
- `comment_text` from `commentary` for comments, empty for reactions
- `source_post_url`

Dedupe on `linkedin_url`. When the same person both commented and reacted, keep the comment. Drop rows with no profile URL, and companies (`/company/` URLs). Drop URN-only profiles (`/in/ACo`) from email matching and list them in the artifact as `skipped_urn`.

Tell the user the counts and the dollars before you spend on emails: engagers, unique profiles, URN skips. Each person costs at most about $0.04 (match plus check), so 100 people is about $4. Wait for a yes before matching.

## 4. Find emails

Match LinkedIn URLs with Apollo, one person a call:

```sh
python3 <repo>/shared/monid.py run apollo /people/match --max-cost 0.03 \
  --query '{"linkedin_url":"https://www.linkedin.com/in/example"}'
```

Do not set `reveal_personal_emails` or `reveal_phone_number`: both cost extra. Read `email`, `email_status`, `organization.name`, and `country` from `person`. Leave people who have no email in the artifact as `not_found`. Do not send them to Hunter.

Apply the CRM exclusion from step 2 here, before verification.

## 5. Verify with Hunter

Verify every email that is still in the list, one call each:

```sh
python3 <repo>/shared/monid.py run hunterio /email-verifier --max-cost 0.015 --query '{"email":"ada@example.com"}'
```

A slow mail server can keep a run going for a minute. If the command says the run is still going, get it later with `monid.py get <runId>`. That is free. Do not start a second check for the same email.

Store Hunter's status in these words: `valid` is `ok`, `accept_all` is `catch_all`, and `invalid`, `webmail`, `disposable` and `unknown` stay as they are. Treat `ok` and `catch_all` as deliverable. Keep the others in the artifact with their status. Do not drop them silently. `webmail` means a Gmail-type address that Hunter does not judge.

## 6. Save the run in Postgres

The record of a run is two tables, not a file on disk.

The templates fit the TypeScript scaffold in `<repo>/scaffold/files` (npm workspaces: `packages/core`, `packages/jobs`, `packages/dashboard`, Postgres through `DATABASE_URL`). Any Postgres works.

Copy the templates shipped next to this skill. On a fresh scaffold, copy them as-is. Do not rewrite the TypeScript. If the project already has other tables or nav entries, merge `templates/types.ts`, `templates/core-index.ts`, and `templates/plugins.ts` instead of replacing those three.

| Template | Destination |
| --- | --- |
| `templates/migration.ts` | `packages/core/src/migrations/<next>_linkedin_engagers.ts` |
| `templates/types.ts` | `packages/core/src/db/types.ts` |
| `templates/persist.ts` | `packages/core/src/linkedin-engagers.ts` |
| `templates/pipeline.ts` | `packages/core/src/linkedin-engagers-pipeline.ts` |
| `templates/core-index.ts` | `packages/core/src/index.ts` |
| `templates/dashboard-page.tsx` | `packages/dashboard/app/linkedin-engagers/page.tsx` |
| `templates/plugins.ts` | `packages/dashboard/lib/plugins.ts` |
| `templates/self-check.ts` | `packages/jobs/src/linkedin-engagers-self-check.ts` |
| `templates/jobs-package.json` | `packages/jobs/package.json` |

`<next>` is one higher than the latest migration already in that directory. If the latest file is `0001_init.ts`, name this one `0002_linkedin_engagers.ts`. Never edit an applied migration. The pipeline and persist filenames have to stay `linkedin-engagers-pipeline.ts` and `linkedin-engagers.ts`. `@app/core/*` maps onto `packages/core/src/*.ts`.

Add this root script next to `job:example-daily`:

```json
"job:linkedin-engagers-self-check": "npm run -w @app/jobs job:linkedin-engagers-self-check"
```

`npm install` from the repo root, start Postgres with `docker compose up -d`, copy `env.example` to `.env` if `.env` is missing, then `npm run db:migrate`.

`insertEngagerRun` opens the run. `replaceEngagers` writes the people in one transaction, so a failed insert does not leave the run empty. `finishEngagerRun` stores counts.

Prove the copy before you trust it:

```sh
npm run job:linkedin-engagers-self-check
```

The last line is JSON and includes `"ok": true`. That command does not call paid tools. It writes one synthetic run (Ada Fixture, Grace Fixture, and a URN skip) into the database `DATABASE_URL` points at. The dashboard route is `/linkedin-engagers`.

For the session you are in, also write this folder so the user can open the CSVs. It is a copy of the rows you inserted. Do not commit it unless they ask. Do not treat it as the copy the daily job keeps.

```
linkedin-engagers/
  <yyyy-mm-dd>-<slug>/
    README.md
    engagers.csv
    verified.csv
    excluded.csv
```

`<slug>` is the profile username or `post-<activity id>`. If that slug already exists, append `-2`, `-3`, and so on. The same slug is the unique `linkedin_engager_runs.slug`.

`engagers.csv` is everyone scraped: name, title, company, country, linkedin_url, engagement_type, comment_text, source_post_url, email, email_status, verification_result.

`verified.csv` is `ok` and `catch_all`, not excluded. `excluded.csv` is CRM matches, with `excluded_reason`.

Show the user the new run id and `SELECT id, slug, status, engagers, emails, verified, excluded, not_found, created_at FROM linkedin_engager_runs ORDER BY created_at DESC`.

## 7. Daily cron

After the run is saved, tell the user this can be deployed as a cron job that tracks one or more LinkedIn influencers every day. Each run pulls their new posts, scrapes engagers, finds emails, excludes CRM contacts when they asked for that, verifies with Hunter, and inserts a new `linkedin_engager_runs` row plus its people. The daily pass only processes posts that are between 24 and 72 hours old.

Ask if they want that job. If they do, keep the influencer usernames in `linkedin-engagers/influencers.txt` in the repo, one per line (`templates/influencers.txt` is the empty starter). Optional: `linkedin-engagers/exclude-emails.txt`, one email per line, is applied before verification.

Copy `templates/job.ts` to `packages/jobs/src/linkedin-engagers.ts`. `templates/jobs-package.json` already adds the script. Copy `<repo>/shared/monid.py` to `shared/monid.py` in the project, or set `MONID_CLIENT` to its path: the job calls that same client. Add the root proxy next to the self-check script:

```json
"job:linkedin-engagers": "npm run -w @app/jobs job:linkedin-engagers"
```

`npm run` executes that script with the working directory set to `packages/jobs`. The job resolves `linkedin-engagers/influencers.txt` from `projectRoot()`, not from the jobs package. It then calls `runLinkedinEngagersJob`: scrape posts that are 24–72 hours old, drop `groupPost` URLs, dedupe (a comment wins over a reaction), skip `/in/ACo` URLs for email matching, match with Apollo, verify each email with Hunter, and insert one `linkedin_engager_runs` row per influencer.

**The job spends money without asking each time.** It does not start without `LINKEDIN_ENGAGERS_MAX_COST`, the most one job may spend in US dollars. Agree on that number with the user first. When the next call could go over it, the run stops as `failed` and keeps everyone found so far.

```sh
LINKEDIN_ENGAGERS_MAX_COST=2 npm run job:linkedin-engagers
```

Run it once a day with whatever scheduler the project has, for example a crontab line. It needs Python 3, `DATABASE_URL`, and the Monid key in its environment. Do not let the scheduler retry a failed job: a retry pays for the scraping and matching again. Do not schedule or deploy it unless the user explicitly says to.

## Done

Reply with the Postgres run id, the session folder path, and the counts: scraped, emailed, verified, excluded, not found. Repeat the cron offer if you have not already made it. Give the dollars it cost. If a stage failed, say which one.
