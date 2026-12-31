# Shared base for the web apps

Every web app in this repository runs the same way on Cloudflare:

- **One Worker** in front: login through Cloudflare Access, no changes sent by other websites, public paths, scheduled jobs, API keys.
- **One container** behind it, built from the app's own Dockerfile. It starts on the first visit and stops when idle.
- **Postgres** outside, reached with `DATABASE_URL`. The apps keep their SQL. Neon and PlanetScale work; so does any other Postgres.
- **Monid** for every outside tool, and **Cloudflare AI Gateway** for language models, through one client.

| Path | What it is |
| --- | --- |
| `app.mjs` | the only command: `prepare`, `test`, `dev`, `deploy`, `secret`, `call` |
| `client/index.js` | `run()` and `runFirst()` for Monid, `llm()` and `ask()` for AI Gateway. The JavaScript twin of `shared/monid.py` |
| `client/steps.js` | common lookups (search, news, company, people, emails, phones …), each with its backup endpoints |
| `client/seo.js` | Google results, keywords, rankings, backlinks, Lighthouse, and questions to ChatGPT, Perplexity, Gemini, Claude and others |
| `client/google.js` | Search Console and Google Analytics 4 from Google's own APIs. Free, read-only |
| `client/google-ads.js` | Google Ads accounts, settings, daily reports and changes |
| `client/meta-ads.js` | Meta ad accounts, campaigns, ad sets, ads and insights |
| `client/hubspot.js` | Contacts, companies, deals, notes, owners and form submissions from HubSpot's own API. Free, read-only |
| `client/files.js` | files an app keeps: R2 on Cloudflare, a folder elsewhere; `share()` makes a link for outside tools |
| `client/sandbox.js` | short-lived second containers for coding agents and video renders, and `relay()` for the agents' own model calls |
| `client/images.js` | make, edit and cut out images: Venice credits first, then Monid, each model with a backup |
| `client/writing.js` | text that people will read: GPT first, the shared writing rules, and a check. The rules are in `../writing.json` |
| `client/video.js` | make video clips the same way, and let a photo speak a recording |
| `../models.json` | which image model each step uses, and the order of the providers. Shared with the Python skills |
| `worker/` | the Worker and the container's life. Copied into `<app>/.cloudflare` when it is needed |
| `template/` | the smallest app that works. Copy it to start a new one |

Node 20.12+ and Docker are needed. `app.mjs` fetches wrangler itself.

## Commands

```sh
node shared/web/app.mjs test   <app dir>              # install, test and typecheck a copy; nothing is left behind
node shared/web/app.mjs dev    <app dir>              # Worker + container on this machine, signed in as DEV_EMAIL
node shared/web/app.mjs deploy <app dir> --dry-run    # build everything, upload nothing
node shared/web/app.mjs deploy <app dir>              # ask the user first
printf %s "$VALUE" | node shared/web/app.mjs secret <app dir> <NAME>
node shared/web/app.mjs call   https://<app>/api/...  # signs in with a service token
```

`prepare` copies the client into `<app>/packages/client`, which npm needs before `npm install`. The other commands do it
themselves. `packages/client` and `.cloudflare` are generated: they are in `.gitignore`, and edits there are lost.

`dev` reads secrets from `<app>/.cloudflare/.dev.vars`. A paid call made from `dev` costs real money.

## app.json

| Field | Meaning |
| --- | --- |
| `slug`, `name` | the Worker's name and the title |
| `port`, `health` | where the app listens, and a path that answers 200 once it is ready |
| `busy` | a path that answers `{"busy": true}` while work goes on in the background. The container stays up until it is false |
| `files` | `true` gives the app its own R2 bucket, made at the first deploy. Used through `@app/client/files` |
| `sandbox` | the size of the app's sandboxes, for example `standard-2`. What is in them is `sandbox/Dockerfile`. See [Sandboxes](#sandboxes) |
| `start` | a shell command to use instead of the image's `CMD`, for example `npm run db:migrate && exec node server.js` |
| `size` | `lite` (256 MB), `basic` (1 GB, the default), `standard-1` (4 GB) and up |
| `sleepMinutes` | idle time before the container stops; 10 by default |
| `env` | names of secrets and variables the container may see |
| `required` | the ones in `env` it cannot run without. Until they are set the app says so and does not start |
| `vars` | values that are not secret, each in quotes. The container sees them too |
| `publicPaths` | regular expressions for paths without a login, such as webhooks. The app must check those requests itself |
| `webhooks` | public paths whose sender waits only a few seconds, such as Slack's: `{"^/slack/events$": 503}`. When the app does not answer in 2.5 s because it is still starting, the sender gets that status and the request goes on. 503 for a sender that tries again (the app must drop repeats), 200 for one that does not |
| `jobs` | `name`, `command`, `cron` in the job's own `timezone`, `timeoutSeconds`, `retries`. With `needs`, a list of names from `env`, the job waits until one of them is set |

## Keys

`MONID_API_KEY` and `AI_GATEWAY_TOKEN` are secrets of the Worker. The container never gets them: its requests to
`api.monid.ai` and to this account's AI Gateway pass through the Worker, which adds the key. An app that asks for one of
them in `env` is refused.

`VENICE_API_KEY` is optional and works the same way, for apps that make images or video. Its Venice membership credits are used
first. Without it, or when the credits are used up, the same step goes on with Monid.

`AI_GATEWAY_TOKEN` is a Cloudflare API token with the AI Gateway permissions only. Set `AI_GATEWAY_ID` in `vars` to use a
gateway other than `default`, and set a spending limit on that gateway in the dashboard.

## The client

```js
import { run, runFirst, lookup, ask, llm, FAST, Budget, CallError } from "@app/client";
import { company } from "@app/client/steps";

const { output, usd } = await run("provider", "/endpoint", { body: { ... }, maxCost: 0.01, key: "job-7-step-2" });
const { data } = await ask({ system: "...", prompt: "...", model: FAST, json: true }); // the next model answers when one is down
const { output: acme } = await lookup(company("acme.com"), { key: "job-7-company" });   // null when nobody knows it

const budget = new Budget(0.5); // dollars for the whole job
const { output: email } = await runFirst([
  { provider: "cheap", endpoint: "/a", body: { ... }, maxCost: 0.01, pick: (o) => o.email },
  { provider: "backup", endpoint: "/b", query: { ... }, maxCost: 0.03, pick: (o) => o.data.email },
], { budget, key: "job-7-step-2" });
```

- Every paid call names a limit in dollars. Monid refuses a dearer call without charging.
- Every call carries an idempotency key. Pass your own `key` when a restart must not pay twice: the same key and input
  returns the first run's answer for free.
- `runFirst()` asks the same question of several endpoints, cheapest first. It moves on when one is down, gone, too slow,
  dearer than its limit, or answers something `pick` cannot use. It stops at "no such person" (404), an empty wallet,
  a missing key, and the job's `Budget`. After three failures in a row an endpoint is asked last for ten minutes.
- `lookup()` is `runFirst()` with a miss given back as `null`.
- `@app/client/files`: `put`, `get`, `open` (for a media route, with ranges), `remove`. The container's own disk is lost when
  it stops, so keep nothing there. `share(key)` gives a tool that fetches its input a signed link; `unshare(key)` ends it.
- `@app/client/images`: `makeImage({ step: "ad.draft", prompt, images, width, height })` and `cutout()`. The step's model is
  in `shared/models.json`. It is tried on every provider in order, then its backup model is. A content refusal stops the
  step. To use other models in one project, put a `marketing-models.json` with only the keys that differ in its folder and
  run `app.mjs` from there: `{"steps": {"ad.final": {"model": "krea-3"}}, "providers": ["monid"]}`.
- `@app/client/video`: `makeVideo({ step: "ugc.clip", prompt, images, audio, seconds })` makes one clip with the step's
  model, and `film(talkingPhoto({ image, audio, seconds }))` lets a photo speak a recording, word for word. The files go
  in as https links (`share()`). A clip takes minutes: give a `key`, so that a restarted job waits for the clip that is
  already being made. No clip was made with it in a paid run yet.
- `@app/client/writing`: `askCopy({ kind: "email", prompt, json: true, pick: (d) => [d.subject, d.body] })` is `ask()` for text
  that people will read. GPT writes, the shared rules go in with the prompt, and when the check finds a stock phrase the
  answer is asked for once more, so leave room for two calls in the budget. `check(text)` and `rules(kind)` are free. To let
  another model family check the facts, `ask()` with `READER`. See [`../WRITING.md`](../WRITING.md).
- Look in `steps.js` before mapping an endpoint yourself. Every route of a step answers in the same shape.
- `@app/client/seo` and `@app/client/steps` give the routes of a lookup; pass them to `runFirst()` or `lookup()`. A market is
  `{ country: "us", language: "en" }` everywhere. `askAssistant("chatgpt", question, market)` asks the assistant with web
  search on and returns its answer and its sources; `ASSISTANTS` lists them with their prices. `askModel("openai", …)`
  asks the bare model over its API.
- `@app/client/google`: `searchAnalytics(site, …)` and `analyticsReport(property, …)`. They need `GOOGLE_CREDENTIALS` in the
  app's `env`; `connected()` says whether it is there. See [Google](#google-search-console-and-analytics).
- `@app/client/hubspot`: `contacts({ since })`, `deals({ won: true, closedSince })`, `records("companies", { properties, links })`,
  `owners()`, `submissions(form)`. `pages()` gives the same page by page, for an account with many records. It needs
  `HUBSPOT_TOKEN` in the app's `env`. See [HubSpot](#hubspot).
- `llm()` takes one model or a list of them, and returns `usd`, worked out from the tokens. `ask()` is the short form for
  a prompt in, text or JSON out. `watch()` is `ask()` with videos, sound, images or YouTube links.
- An error is a `CallError` with `retry`, `code`, `providerStatus` and what the failed call cost.
- Files larger than 100 MB cannot come in one request. Take them in parts: `startParts()`, `putPart()`, `joinParts()` in
  `@app/client/files`.
- Look up a new endpoint's schema and price with `discover(query)` and `inspect(provider, endpoint)` first. Both are free.

## Sandboxes

For work that must not run inside the app: a coding agent that installs what it likes, or a render that needs its own CPU.

```js
import { open, exec, write, read, close, relay } from "@app/client/sandbox";
await open("run-7", { minutes: 30 });                       // or finds it still running after a restart of the app
await write("run-7", "/work/job.json", JSON.stringify(job));
await exec("run-7", "cd /work && setsid nohup node run.mjs >log.txt 2>&1 &"); // long work goes to the background
const done = await read("run-7", "/work/result.json");      // null until it is there
await close("run-7");
```

- It is stopped after `minutes`, whatever happens to the app. Its disk is lost then; a later call fails with the code `GONE`.
- It has the internet, but no key and no login. `http://app.internal/sandbox/…` is the app itself. The Worker marks those
  requests with `x-sandbox: <name>` and removes that header from everyone else's, so the app must check it is there.
- Its agents ask models through the app: point Claude Code (`ANTHROPIC_BASE_URL`) or Codex (`base_url`) at a path under
  `http://app.internal/sandbox/` and answer it with `relay()`, which adds the cost to the job's `Budget`.
- `open(name, { files: true })` also gives it all the app's stored files at `http://files.internal/<key>`. Not for agents.
- Cloudflare bills the time a sandbox is up, about $0.13 an hour for `standard-2` at full use. That is not in a `Budget`.
- They work on Cloudflare and under `app.mjs dev`, not in a bare `node server.mjs`; `available()` tells.

## Google Search Console and Analytics

`GOOGLE_CREDENTIALS` is one JSON text: a service account key, or a person's sign-in (`authorized_user`). It is optional, and
one key serves every app. To make a service account key:

1. In a Google Cloud project, turn on the **Google Search Console API**, the **Google Analytics Data API** and the **Google
   Analytics Admin API**. Create a service account without any role, and a JSON key for it.
2. Add its address as a user of the site in Search Console (**Settings**, **Users and permissions**, Restricted is enough),
   and as a **Viewer** of the GA4 property.
3. `app.mjs secret <app dir> GOOGLE_CREDENTIALS < key.json`, then delete the file.

## Google Ads and Meta Ads

List the names in the app's `env` and store the values with `app.mjs secret`. Leave writes off until the app explicitly
enables them. Google mutations require `validateOnly` every time. Only `false` applies changes. If a write to either
service fails with `sent: null`, check the account before trying again.

- **Google Ads** (`@app/client/google-ads`). Enable the Google Ads API in Google Cloud. For `GOOGLE_ADS_CREDENTIALS`,
  use a service account JSON key from **IAM & Admin → Service Accounts → Keys**, or an `authorized_user` JSON with
  the OAuth client ID and secret from **Google Auth Platform → Clients** and a refresh token granted for
  `https://www.googleapis.com/auth/adwords`. Give the address **Read-only** access in Google Ads under **Admin →
  Access and security**. With domain-wide delegation, put the user's address in the key's `subject` field.
  If required, get `GOOGLE_ADS_DEVELOPER_TOKEN` from the manager account's **API Center**. For access through a
  manager, set `GOOGLE_ADS_LOGIN_CUSTOMER_ID` to the manager's ten-digit ID in the account switcher.
- **Meta Ads** (`@app/client/meta-ads`). In Meta Business Settings under **Users → System users**, assign the ad
  account with **View performance** access. Choose **Generate new token** for the app with just `ads_read` and
  save it as `META_ACCESS_TOKEN`.

## HubSpot

`HUBSPOT_TOKEN` is optional, and one key serves every app. The client only reads. To make one, a super admin opens
**Settings**, **Integrations**, **Service Keys** in HubSpot and creates a key with these scopes: `crm.objects.contacts.read`,
`crm.objects.companies.read`, `crm.objects.deals.read`, `crm.objects.owners.read`, the `crm.schemas.….read` of the same
objects, and `forms` when the app reads form submissions. The token of an older private app works too. Store it with
`app.mjs secret <app dir> HUBSPOT_TOKEN`. No real account was read with it yet.

## First deploy of an app

1. Ask the user. A deploy, a database and every paid call need their yes.
2. Create the Postgres database and copy its connection string. Neon's free plan is enough
   to start: one project per app, and the direct host (without `-pooler`) in the string. For PlanetScale: **Hyperdrive**
   in the Cloudflare dashboard, **Create PlanetScale**; one cluster can hold one database per app.
3. `app.mjs deploy <app dir>`. The Worker answers 403 to everyone until the next step.
4. Turn on the login: **Workers & Pages**, the Worker, its Access setting. Allow the people who may use the app.
   With public paths or webhooks, add a bypass for exactly those paths.
5. Store the secrets with `app.mjs secret`: `DATABASE_URL`, `MONID_API_KEY`, and whatever else the app lists.
6. For calls from a terminal, create an Access service token, add a **Service Auth** policy for it to the same Access
   application, and put it in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.

A later `deploy` replaces the container when no work is running in it.

## Tests

```sh
cd shared/web && node --test client/*.test.js worker/*.test.js
```

They are offline and free.
