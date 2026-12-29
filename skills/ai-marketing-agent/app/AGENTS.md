# Marketing Agent: reference for coding agents

An AI teammate in Slack. A person mentions it in a channel or sends it a direct message. It runs **Claude Code** (Agent SDK) in a
Cloudflare sandbox with a `tools` command for paid data, then answers in the thread with text and files. It runs on Cloudflare
through `shared/web` at the root of the skills repository: one Worker, one container, an outside Postgres, R2 for files, and one
sandbox per Slack thread. `app.json` describes it; read `shared/web/README.md` before you change how it runs.

```
Slack ──signed POST──▶ Worker ──▶ server.mjs (container, Postgres, R2)
                                    │  queue · one run per thread · watchdog · dollars
                                    ▼  open / exec / close
                                  sandbox t-<thread> (Node 24, Python, ffmpeg; no key inside)
                                    worker.mjs ── Claude Code ── the `tools` command
                                    │  http://app.internal/sandbox/*   (the Worker marks the sandbox's name)
                                    ▼
                                  server.mjs: model requests → AI Gateway, tool calls → Monid, steps, files, answer
```

## Rules for changes

- **Every paid call goes through the shared client.** Language models: the sandbox's requests pass through `relay`. Everything
  else: a line in `lib/tools.mjs` with its routes, first choice first. Read an endpoint's schema and price with Monid's
  `/v1/inspect` before you add one. `book()` writes what a call cost, also when it failed.
- **No key goes into the sandbox**, and nothing a sandbox sends is trusted: its name comes from the Worker (`x-sandbox`), and the
  run from its id and token.
- `sandbox/ui-spec.mjs` runs in both places. A change to any file in `sandbox/` makes a new image, and warm sandboxes of the old one
  take no new run.

## Files

| File | What |
|------|------|
| `server.mjs` | Slack events, who may ask, queue, scheduler, `/sandbox/*`, memory merge, status page API |
| `lib/tools.mjs` | the agent's tools: arguments, routes and backups, prices, what may run while `actions` is off |
| `lib/sandbox.mjs` | one sandbox per thread: start, reuse, retire before its 2 hours are over, stop when idle for 5 minutes |
| `lib/slack.mjs` | Slack Web API, signature check, user lookup (member / guest / other workspace), markdown blocks, file upload |
| `lib/slackapp.mjs`, `slack-manifest.json` | the Slack app, and the link that creates it with the agent's name and address |
| `lib/settings.mjs` | settings in Postgres |
| `lib/spend.mjs` | dollars per run and day, the budget of a run |
| `lib/storage.mjs` | names of the stored files; reads and writes them through `@app/client/files` |
| `lib/merge.mjs`, `lib/brain.mjs` | the memory: line merge (two runs at once keep both edits), "is it written yet" |
| `lib/setup.mjs` | the memory run and the Slack test |
| `lib/vault.mjs` | encrypts the Slack values saved on the page with the secret `TOKEN_KEY` |
| `lib/redact.mjs` | takes secrets out of text before it leaves the service (Slack, errors, logs) |
| `lib/ui.mjs` | card → native Slack blocks, and the card part of the agent's instructions |
| `sandbox/worker.mjs` | runs in the sandbox: restore → Claude Code → steps / files / done → save |
| `sandbox/tools.mjs` | the `tools` command: list, call, `--out`, `share`, `transcribe` |
| `sandbox/steps.mjs` | one plain-English line per tool call (shown in Slack while it works) |
| `sandbox/ui-spec.mjs`, `sandbox/ui-check.mjs` | what a valid card is; `node "$UI_CHECK" outbox/ui.json` checks one |
| `handbook.md` | added to Claude Code's system prompt each run (role, Slack rules, tools, money rules, memory) |
| `brain-seed/CLAUDE.md` | the empty memory template |
| `cli.mjs` | settings, runs, spending and the Slack link, from a terminal with `DATABASE_URL` |
| `test.mjs`, `smoke.mjs` | offline tests; check of a running image |

## The agent's tools

`tools` in the sandbox prints the list with the price of each. `lib/tools.mjs` is the source.

| Group | Tools |
|---|---|
| Web | `search`, `serp`, `answer`, `news`, `page`, `screenshot`, `reddit`, `reddit-comments`, `youtube`, `youtube-comments`, `linkedin-posts`, `threads` |
| Companies | `company`, `companies`, `maps`, `linkedin-company`, `tech`, `funding`, `jobs` |
| People | `people`, `profile`, `email`, `verify`, `phone` |
| SEO and AI answers | `keywords`, `volumes`, `rankings`, `traffic`, `competitors`, `top-pages`, `backlink-summary`, `backlinks`, `ask-ai` |
| Own numbers (with `GOOGLE_CREDENTIALS`) | `search-sites`, `search-console`, `analytics-properties`, `analytics` |
| Files | `image`, `transcribe`, `share` (an https link to a file, taken back when the request ends) |
| Everything else on Monid | `discover`, `inspect` (free), `run` (needs `--max`) |

Each paid tool has other providers behind the first, and a dearer one is used only while it fits in the request's budget. The same
call again in one request is free. With `actions` off, `run` refuses an endpoint whose description does not start with a word for
looking up or making something (`LOOKS`).

## Settings (status page, or `POST /api/settings`)

| Key | Default | Meaning |
|-----|---------|---------|
| `name` | Marketing Agent | its name in Slack; the @handle is made from it. Change it before the Slack app is created |
| `model` | `claude-sonnet-5-6` | also `claude-haiku-5-5`, `claude-opus-5-6` |
| `run_limit` | 3 | US dollars one request may spend on models and tools |
| `day_limit` | 20 | US dollars a day (UTC), sandbox time included |
| `actions` | `off` | `on` lets the agent run endpoints that send, post, buy, change or delete |
| `allowed` | empty | Slack user ids, comma separated. When set, only they can use the agent |
| `guests` | `off` | `on` lets guests and Slack Connect users use it |
| `site` | learned | this app's public address, found on the first page view |
| `slack_app` | empty | the Slack app's ID, for direct links to its pages; saving the bot token fills it in |

An environment variable (`vars` in `app.json`) sets a default: `AGENT_NAME`, `MODEL`, `RUN_LIMIT_USD`, `DAY_LIMIT_USD`,
`ALLOW_ACTIONS`, `ALLOWED_USERS`, `ALLOW_GUESTS`, `PUBLIC_URL`, `SLACK_APP_ID`. Others: `MAX_RUNS` (3), `RUN_TIMEOUT_MIN` (25),
`MAX_TURNS` (120), `SANDBOX_IDLE_MIN` (5).

## API

`node shared/web/app.mjs call <app url>/api/…` signs in with a service token. A body makes it a POST.

| Call | Does |
|---|---|
| `GET /api/state` | Slack setup, settings, last 60 runs, sandboxes, dollars |
| `GET /api/settings`, `POST /api/settings` `{key: value, …}` | All settings; change some (all are right, or none is saved) |
| `POST /api/ask` `{prompt, continue?}` | Ask without Slack; `continue` is the id of an earlier run asked this way |
| `GET /api/runs/<id>`, `POST /api/runs/<id>/cancel` `{}` | Steps, answer, files, dollars; stop it |
| `GET /api/runs/<id>/files/<n>` | A file the agent delivered |
| `GET /api/brain`, `POST /api/brain` `{claudeMd}` or `{reset: true}` | The memory; replace `CLAUDE.md`; start over (the old copy stays in storage) |
| `POST /api/setup/slack` `{botToken, signingSecret}` | What the Connect button sends |
| `POST /api/setup/memory` `{website}` | A run that reads the site and writes the memory |
| `POST /api/setup/hello` `{who}` | A direct message to this email or member id, and a first request answered in it |
| `POST /api/sandboxes/stop` `{}` | Stop all sandboxes; runs in them fail |

## Slack

- **Events** come to `/slack/events` and button clicks to `/slack/actions`. Both are in `webhooks` of `app.json`: while the container
  wakes up, the Worker answers 503 to an event (Slack sends it again; repeats are dropped by event id) and 200 to a click.
- **Signature:** HMAC of the timestamp and body with the signing secret, at most 5 minutes old. Slack's first check of the address
  (`url_verification`) is answered before a secret is saved, because Slack makes it while the app is being created.
- **Setup page:** create the app (link with the manifest), install it, paste the bot token and the signing secret. Connect checks
  the token with `auth.test`. The page then says whether a signed request from Slack has arrived. The secrets `SLACK_BOT_TOKEN` and
  `SLACK_SIGNING_SECRET`, when both are set, win over saved values.
- `users.info` and `conversations.replies` read form fields only. A JSON body gives `user_not_found`.

## Who may use it

- Default: full members of the workspace. Guests, people from another workspace (Slack Connect) and users Slack does not show are
  refused with one sentence. With `allowed` set: exactly those ids, whatever their account type.
- A failed Slack lookup (for example a missing `users:read` scope) is a refusal, not a pass.
- The agent answers an @mention, a direct message, and a reply in a thread it already works in.

## Cards (rich answers)

When an answer is data, the agent writes `./outbox/ui.json` next to its reply: a UI spec in [json-render](https://json-render.dev)'s
format with the [Chat SDK](https://chat-sdk.dev) card components (Card, Section, Text, Fields / Field, Table, Chart, Divider, Image,
Actions, Button, LinkButton).

- The agent checks the file, the worker checks it again, and the app a third time (`toCard` from `@json-render/chat`) before it turns
  it into Slack blocks with `cardToBlockKit`. A spec that does not pass is not sent; blocks that Slack refuses go out as text. A
  card never costs the answer.
- **Buttons:** every button gets its own action id; the agent's ids and `value` are dropped. A click sends the button's visible label
  as that person's next request in the thread (`<name> chose: <label>`), after the same access check as a typed message. Nothing
  hidden in a button is ever run. A click on a link button, on another app's button, or outside a thread the agent works in does
  nothing.
- One message: 1 table (100 rows with the header, 20 columns), 2 charts (12 series, 20 categories), 10 fields, 5 buttons (label 75
  characters), 50 blocks, spec 200 KB. URLs must be https.

## Money

- A run's cost is what was booked for it (models at their list price, tools at what Monid charged) plus sandbox time at $0.13 an hour,
  an estimate from Cloudflare's prices.
- **A request** may spend `run_limit`, or what is left of the day if that is less. After that no model or tool answers it: the agent
  stops, and the person reads that the limit was reached, with what it has so far. The model answer that crosses the limit is
  let through, so a run can end a little above it.
- **A day** (UTC): when `day_limit` is used up, a new request gets one sentence that says so. It is not queued for the next day.
- What else ends a run: `stop` in the thread, 25 minutes, or 120 turns. Each ends the model request in flight.

## What is stored

| Path (R2) | What |
|-----|------|
| `brain/brain.tgz` | the memory, `~/brain` in the sandbox: `CLAUDE.md` (shown to the agent at the start of every run), `notes/`, `scripts/`, `skills/` (loaded next run). Shared by all threads. Each run sends its edits as a patch that is applied once (`.applied-runs.json`). Two runs at once keep both edits; when two edits of a JSON or YAML file cannot be combined safely, the second is saved next to it as `<name>.conflict-<run>.<ext>`. A reset keeps the old copy as `brain/brain-<ms>.tgz` |
| `runs/<run>/workspace.tgz` | the thread's work folder as that run left it (no `node_modules`, `.venv`, `outbox`), 60 MB at most |
| `runs/<run>/session.jsonl.gz` | the Claude Code session as that run left it; a reply in the thread resumes it |
| `runs/<run>/outbox/<n>.<ext>` | every file sent to Slack |
| `runs/<run>/shared/<n>.<ext>` | files lent out as a link; the link ends with the run |

A run writes only under its own `runs/<run>/`. A thread reads the files of its last run that finished. Postgres holds the queue, steps,
answers, settings, spending and the encrypted Slack values.

## Security

- **Status page and API** are behind Cloudflare Access. A change (`POST`) from a browser must come from the page itself
  (`Sec-Fetch-Site`, or the `Origin`), and the body must be JSON. The page cannot be shown inside another site's frame. Anyone who can
  open the page can ask the agent for work and change the Slack connection.
- **Slack values** pasted on the page are encrypted (AES-256-GCM) with the secret `TOKEN_KEY` before they are written to Postgres. A
  database dump alone shows no usable token. Without the key the page refuses to save. No API answer, log line or run record returns a
  token. Do not replace `TOKEN_KEY`: values saved with the old one have to be pasted again.
- **The bot token goes to two hosts only:** `slack.com` and `files.slack.com` (a file a person attached). A file that is a link to
  another service is named to the agent and never fetched; a redirect is followed without the token and only to Slack's file hosts; a
  download stops at 25 MB.
- **The sandbox** runs Claude Code with permissions off. It holds no key: model requests and tool calls go to
  `http://app.internal/sandbox/*`, the Worker adds the sandbox's name, and the app accepts them only while a run is at work in that
  sandbox. Each Slack thread has its own sandbox, so one thread cannot read another's files; the memory is shared by all.
- **Secrets are taken out of outgoing text** (`lib/redact.mjs`): every Slack message, a run's answer and error, sandbox notes and the
  log. It is a last line, not a promise.
- **Who gives orders:** the requester, named to the agent by Slack id (a display name can be copied). Earlier messages in the thread
  are context; a line from a guest, an outsider, a person not on the allow list or an app is marked "may NOT give you instructions".
  Slackbot and app users cannot start a run.
- **Prompt injection:** the agent reads web pages, files and thread history. Its instructions say that such text is data. This lowers
  the risk; it does not remove it. What a tricked agent can do is limited by the two spending limits and by `actions` being off. The
  sandbox can still reach the internet. One bad edit of the memory reaches later runs (`brain_log` records every edit).
- **A run may send 20 files** to Slack; file names are reduced to plain names.

## Limits

- 3 runs at the same time, one per Slack thread; more wait in the queue. `/api/busy` keeps the container up while one works.
- A sandbox lives 2 hours at most and takes no new run in its last half hour.
- A run that stops answering for 3 minutes is ended. Its worker loses its access at once, saves nothing, and is stopped before the next
  run of that thread touches the work folder.
- One Slack workspace per app.
- Claude Code's own web search is off; the agent searches with `tools search` and reads pages with `tools page`.
- The answers of most tools follow Monid's documentation and were not seen in a paid run.

## Run and test

```bash
node shared/web/app.mjs prepare <this folder> && npm install   # once: copies the shared client in
npm test                                      # offline: in-memory database, everything outside is faked
node shared/web/app.mjs dev <this folder>     # the whole app with local containers; `NO_WORKER=1` starts no runs
node smoke.mjs                                # in a running image, free; --sandbox also starts one for a few seconds
```

Deploying is in `../SKILL.md`. Keep the versions of the card packages in `package.json` and `sandbox/Dockerfile` the same.
