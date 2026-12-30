---
name: ai-marketing-agent
description: "When the user wants an AI teammate in Slack, or asks for a Slack bot that pulls their numbers, does research and makes files: an AI employee, an AI marketing agent, 'Claude in our Slack that can use our data'. Deploys a Slack app on the user's own Cloudflare account that runs Claude Code in a private sandbox with about 40 marketing tools (search, companies, people and emails, keywords, backlinks, AI answers, Search Console, GA4, images, transcripts), shows each step in plain English while it works, answers in the thread with text, files, tables, charts and next-step buttons, keeps a shared company memory, stops at a spending limit per request and per day, and refuses guests and other workspaces by default."
argument-hint: "[the company website, e.g. \"acme.com\"]"
---

# AI Marketing Agent

An AI teammate the agent deploys to the user's own Cloudflare account and connects to their Slack workspace. One Node service
gets Slack's events, queues each request in Postgres and starts **Claude Code** in a Cloudflare sandbox. The sandbox has
Python, ffmpeg and a `tools` command; it holds no key. Its model requests and tool calls come back to the service, which adds
the key, books the dollars and stops at the limit. The answer and its files go back to the Slack thread.

- **Memory:** one shared memory (`~/brain/CLAUDE.md` plus notes, scripts and its own skills), kept in R2. The agent adds what
  it learns. Every thread also keeps its session and work folder, so a reply in the thread goes on where it stopped.
- **Cards:** when the answer is data, the agent also makes a card: a header, key numbers, a data table, charts and buttons, as
  native Slack blocks. A click on a button sends its label as that person's next request in the thread.
- **Status page** (behind Cloudflare Access): the Slack setup, settings, runs with their steps and answers, dollars by day and
  by person, the memory, the sandboxes, and a box to ask without Slack.
- **Public surface:** `/slack/events` and `/slack/actions` only. Each request must carry Slack's signature.

The full reference (files, tools, settings, API, security, limits) is `app/AGENTS.md`.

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
openssl rand -hex 32 | tr -d '\n' | $RUN secret $APP TOKEN_KEY   # once: it encrypts the Slack values saved on the page
$RUN secret $APP GOOGLE_CREDENTIALS < key.json     # optional: Search Console and GA4
```

Never print a secret or write it into a commit, and never replace `TOKEN_KEY` later: values saved with the old one cannot be
read any more. Turn on Cloudflare Access for the Worker, with a bypass for `/slack/events` and `/slack/actions` only; until
then the app answers 403. Running `deploy` again is an update; the database, the memory and the secrets stay.

The commands below use the app's API from a terminal, with the service token in `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`:

```sh
URL=https://<app>; $RUN call $URL/api/state        # setup, settings, runs, dollars
```

## Default run

You do the setup. The person does only what Slack makes them do: create the app, allow it, and copy two values.

1. **Ask, in one message:** the company's website, the email they use in Slack (for the test message), who may use the agent
   (every full member of the workspace, or a list), and a name for it (default "Marketing Agent"). Say what is under
   **What the user must know**, and get a yes.
2. **Deploy** (above). Then set the name before the Slack app is made, because its link is built from it:
   `$RUN call $URL/api/settings '{"name":"Vera","site":"https://<app>"}'`.
3. **Connect Slack.** Give the person the status page's URL. It shows three steps with direct links:
   1. **Create the Slack app:** the button opens Slack with everything filled in. They pick the workspace, then **Next**,
      **Create**.
   2. **Copy two values:** on Install App, **Install**, **Allow**, and copy the **Bot User OAuth Token**; on Basic Information,
      copy the **Signing Secret**.
   3. **Paste them** into the page and press **Connect**. It checks them, keeps them encrypted and uses them at once.

   With browser tools you may do step 1 after their yes. Stop there: Slack shows both values in plain text, so do not look at,
   read or take a picture of the Install App and Basic Information pages after the install. The person copies them.
4. **Teach it the company** (about $0.50): `$RUN call $URL/api/setup/memory '{"website":"acme.com"}'` starts a run that reads the site and the
   connected Google data and writes the memory. Check `$RUN call $URL/api/runs/<id>` until `status` is `done`, then show the
   person the memory (`$RUN call $URL/api/brain`).
5. **Test it in Slack:** `$RUN call $URL/api/setup/hello '{"who":"<their Slack email or member id>"}'`. The bot sends them a
   direct message and answers a first question in that thread, end to end.
6. **Settings** they asked for: `$RUN call $URL/api/settings '{"allowed":"U0123,U0456","run_limit":"2","day_limit":"10"}'`.
7. **Report** (see Done), and ask them to invite the bot to one channel (`/invite @<handle>`).

## What the user must know (say it before the deploy)

- **It spends money, up to a limit.** A request stops at $3 and a day at $20 (models, tools and sandbox time together); both
  are settings. A simple question is about $0.10 to $0.30. The agent asks before a batch of lookups over about $1.
- **Whoever may talk to it can use its access:** the paid tools up to the limit, the Search Console and GA4 data of the Google
  key, and the shared memory. In a large or mixed workspace, set the allow list.
- **It only looks things up and makes files.** Endpoints that send, post, buy, change or delete are refused until the setting
  `actions` is on.

## What the user sees

- **In Slack:** `@<handle> <request>` in a channel, or a direct message. A status line shows what it is doing in plain English
  ("Checking last week's search traffic"), then "Done in 40s · 6 steps · $0.18". The answer is a thread reply; files it made
  (CSV, PNG, PDF, MP4) are uploaded there. A data answer also gets a card. Files attached to the request are given to the
  agent. Reply in the thread to continue. Write `stop` to cancel.
- **Status page:** the setup steps until Slack is connected, every run, today's dollars and the limit, the last 7 days by day and
  by person, settings, the memory, the sandboxes.

## Costs

US dollars. Tool prices come from Monid's `/v1/inspect` on 2026-12-29; the agent sees the price of each tool.

| What | About |
|---|---|
| A simple question (3 to 6 model calls, Claude Sonnet 5.6) | 0.10 to 0.30, estimated from the model's prices |
| A long task | up to the request's limit (3 by default) |
| A web search, a web page, a Reddit or YouTube search | 0.0004 (backup 0.002), under 0.001, free |
| A person's work email, an email check | 0.02, 0.005 |
| Keyword ideas, the keywords a site ranks for, its backlinks | 0.06, 0.15, 0.07 |
| Sandbox time | 0.13 an hour, only while it runs; it stops 5 minutes after the last request of the thread |
| `smoke.mjs` | free; `--sandbox` under 0.01 |

`model` in the settings changes the model: `claude-haiku-5-5` costs a twentieth of Sonnet per token, `claude-opus-5-6` twice as much.

## Rules

- **The person copies the two Slack values.** Do not read one from a screen, and do not type or paste one into a web page. When
  they paste them to you in chat, save them as the secrets `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` with `$RUN secret`;
  never print, repeat or write them anywhere else. Secrets win over values saved on the page, and only count as a pair.
- **Ask before you click for them.** Creating the Slack app and installing it each need the person's yes first.
- **Do the rest yourself:** memory, settings, the Slack test and the checks are commands you run.
- **Say the cost before the deploy, the memory run and the test**, and get a yes. Raise a limit or turn on `actions` only when
  the user asks for it.
- **Workspace members only, by default.** Turn `guests` on, or add an outside person to `allowed`, only when the user names them.
- **One workspace per app.** For a second workspace, deploy a copy with another `slug` in `app.json`.
- **The memory is the user's.** Show them a new `CLAUDE.md` before you save it with `/api/brain`. `{"reset":true}` puts the
  empty template back and keeps the old copy in storage.

## Limits

- 3 runs at the same time, one per Slack thread; more wait in the queue. A run is 25 minutes at most.
- One card per answer: 1 table (100 rows, 20 columns), 2 charts, 10 key numbers, 5 buttons. More rows go in a CSV file. A card that
  does not pass the check, or that Slack refuses, is left out or sent as plain text; the written answer always arrives.
- Search Console and GA4 need the `GOOGLE_CREDENTIALS` secret; [how to make it](../../shared/web/README.md#google-search-console-and-analytics).
  Without it the agent does not have those tools. Other company data (ads, CRM, payments) is not connected; attach a file, or
  ask for it to be added.
- The app sleeps after 5 quiet minutes. The first message after that waits a few seconds longer; Slack sends an event again when
  the app was too slow.
- The answers of most tools follow Monid's documentation and were not seen in a paid run. Start with a few small requests.

## Files

```
app/server.mjs            Slack events, access, queue, the sandbox's requests, status page API
app/lib/tools.mjs         the tools the agent has, their inputs, prices and backups
app/lib/sandbox.mjs       one Cloudflare sandbox per Slack thread
app/lib/slack.mjs         Slack Web API, signature check, user lookup
app/lib/slackapp.mjs      the "create the Slack app" link
app/lib/settings.mjs      settings in Postgres
app/lib/spend.mjs         dollars per run and day, the limits
app/lib/storage.mjs       the memory, work folders and files, in R2
app/lib/ui.mjs            card -> Slack blocks (json-render + the Chat SDK Slack renderer)
app/sandbox/              the sandbox's image: worker.mjs (runs Claude Code), tools.mjs (the `tools` command), the card check
app/handbook.md           the agent's instructions
app/brain-seed/CLAUDE.md  the empty memory template
app/slack-manifest.json   the Slack app
app/public/index.html     the status page
app/app.json              port, secrets, Slack paths, sandbox size
app/cli.mjs               settings, runs and spending from a terminal with DATABASE_URL
app/test.mjs              offline tests (npm test)
app/smoke.mjs             check of a running image
app/AGENTS.md             the full reference
```

## Done

Reply with the status page's URL, the agent's Slack handle, who may use it, the two spending limits, what you wrote in its memory,
the dollars spent on setup, and any step still open on the user's side.
