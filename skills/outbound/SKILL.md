---
name: outbound
description: "When the user wants replies to their Instantly cold email campaigns answered: an agent that follows one playbook per campaign, writes drafts for a person to send or sends by itself, and hands difficult threads over. Deploys a hosted app on the user's own Cloudflare account with an inbox, a playbook editor with a free-form test, and the leads of each campaign. About $0.01 to $0.02 per reply. Every campaign is off until the user turns it on. It does not write or start campaigns. For people who engage with LinkedIn posts, see post-engagers."
argument-hint: "[what the campaign offers, and its limits]"
---

# Cold email replies

An agent that answers the replies to Instantly campaigns. Each campaign has a playbook, a text that holds all the agent may
say, and a switch: off, drafts, or auto-send. A Next.js app serves the page and the JSON API from one container; Postgres
holds the playbooks, what was done with each message and what it cost. The page is private behind Cloudflare Access.
Instantly is called with the user's own key. The language model is billed in US dollars to Cloudflare AI Gateway. Nothing
here uses Monid.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Before you deploy

Ask the user, in one message:

- Do they have Instantly with running campaigns, on a plan with API access? The key is made in Instantly under Settings,
  Integrations, API Keys, as an API **v2** key with the scopes for campaigns (read), emails (read, create) and leads (read).
- For the first campaign: what is offered, at which terms, how far may the agent go, which one link may it send, who signs?
  Draft the playbook from their website and their campaign, and ask only for what is not there.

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
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN
printf %s "$INSTANTLY_API_KEY" | $RUN secret $APP INSTANTLY_API_KEY
```

The app also starts without the Instantly key. Never print a secret or write it into a commit. Turn on Cloudflare Access for
the Worker; until then the app answers 403. Running `deploy` again is an update; data stays.

The API works from a terminal, with the Access service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`:

```sh
URL=https://<app>
$RUN call $URL/api/health
$RUN call $URL/api/sync POST                       # the campaigns, from Instantly
$RUN call $URL/api/state                           # campaigns, switches, threads that need a person, dollars spent
```

## The first campaign

1. Write the playbook. Start from the one that comes with the campaign (`$RUN call $URL/api/campaigns/<id>`), fill in every
   part, and delete the line with `FILL IN BEFORE GOING LIVE`. Until that line is gone the campaign cannot be switched on.
   Show it to the user, then save it: `$RUN call $URL/api/campaigns/<id> PUT '{"playbook":"…"}'`.
2. Test it, about $0.02 each: a price question, a hard no, "take me off your list", and something the playbook does not
   answer. `$RUN call $URL/api/test '{"campaign":"<id>","message":"What does it cost?"}'` answers with a run;
   `$RUN call $URL/api/runs/<run>` has the decision. Nothing is sent. On the page this is the **Playbook** tab.
3. Switch on drafts: `$RUN call $URL/api/campaigns/<id> PUT '{"mode":"draft"}'`. Unread replies of the last 48 hours are
   taken up at the next check, or at once with `$RUN call $URL/api/check POST`.
4. The user reads the drafts on the page, changes what they like and presses Send.

**Set `"mode":"send"` only when the user asked for exactly that**, for that campaign: from then on the agent sends mail to
real people without asking. Recommend a few days of drafts first.

## What the agent does

Every 10 minutes it reads the unread replies of the campaigns that are on. For each thread it reads the whole
conversation and the playbook, and decides:

- **Reply**: a draft that waits, or a mail from the inbox that got the reply.
- **Leave it to a person**: what the playbook says to escalate, requests to be removed, the question whether it is a machine,
  a link that the playbook does not have. The thread stays quiet until the person answers it or gives it back.
- **No answer**: automatic replies and bounces.

After a clear no it stays quiet. After 20 answers in one thread it stops and asks for a person. A thread that a person
answered or took over is not touched. Switching a campaign off also stops the answer that is being written.

| What | Call |
| --- | --- |
| Threads of a campaign, those that need a person first | `GET /api/campaigns/<id>/threads` |
| One thread with its messages and the waiting draft | `GET /api/campaigns/<id>/threads/<thread>` |
| Keep a draft, or send an answer | `POST …/threads/<thread>/draft`, `…/send` with `{"body":"…"}` |
| Take a thread over, or give it back | `PUT …/threads/<thread>` with `{"status":"person"}` or `{"status":"open"}` |
| Leads | `GET /api/campaigns/<id>/leads?search=…` |

`…/send` sends a real mail. Ask before each one unless the user has given the text.

## Cost

US dollars, Cloudflare's list prices on 2026-12-29.

| What | First choice | Price | When it is down |
| --- | --- | --- | --- |
| Answer one thread, or one test | AI Gateway: Claude Sonnet | 0.01 to 0.02 | Gemini, then Claude Opus |
| Look at the inbox, send | Instantly | in the user's plan | the next check tries again |

`DAILY_LIMIT_USD` in `app.json` (3) is the most the models may cost in 24 hours. What is over it waits. While every campaign is
off the models cost nothing. The container (0.25 vCPU, 1 GB) wakes every 10 minutes for a few minutes in any case; for fewer
wake-ups, change `cron` in `app.json` before you deploy.

## Rules

- A message is never answered twice. When Instantly does not say whether a mail went out, the thread is marked
  **Sent or not?** and a person looks in the Sent folder. The app does not send it again.
- The agent says only what the playbook says, and never claims to be a human when somebody asks.
- The app does not remove anybody from a list. "Stop emailing me" goes to a person, who removes the lead in Instantly. Tell
  the user to do that the same day: it is the law in most countries.
- The app stores nothing about a brand in its code. One deploy can serve several brands, one playbook per campaign.

## Limits

Confirmed offline only, with stand-ins for Instantly and the models; the shapes come from Instantly's published API v2
description. Start with one campaign on drafts. It answers at most 10 threads per campaign in one check. Instantly allows 20
requests for mail a minute in the whole workspace, so a page may ask you to wait when a check is running. A reply that
somebody opened in Instantly is no longer unread, so the agent leaves it.

## Files

```
app/app.json               port, secrets, the daily limit, the job
app/packages/core/src/     api.ts (every address), outbound/ (Instantly, the agent, the check), jobs/, migrations/
app/packages/dashboard/    the page: campaigns, inbox, playbook, leads
app/smoke.mjs              read-only check inside the image
```

Read `app/AGENTS.md` before you change the code.

## Done

Reply with the app's URL, each campaign and its switch (off, drafts, auto-send), what the tests answered, and how many
threads wait for the user.
