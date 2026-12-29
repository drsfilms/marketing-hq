# AGENTS.md

Cold email replies: a Next.js app that runs in one container on Cloudflare through `shared/web` at the root of the skills
repository. `app.json` describes it. Read `shared/web/README.md` before you change how it runs.

## Golden rules

- **The model is asked only through `@app/client`** (a copy of `shared/web/client`, made by `app.mjs prepare`; change it
  there, never here). Instantly is the exception to the Monid rule: it is the user's own account, and
  `outbound/instantly.ts` is the only way to it.
- **Sending is not repeatable.** Write the row in `outbound_activity` as `sending` before the request. An error with
  `sent: null` (`InstantlyError`) means nobody knows: the row becomes `unknown`, a person looks, and the code never sends
  again. Only `sent: false` may be tried again, three times. The job has `retries: 0` for the same reason.
- **One row per message, made by whoever takes it** (`claim`). A message with a row is never answered again.
- **Off is off.** Read the campaign and the thread again right before sending: a person may have switched it off or answered.
- **New campaigns are off**, and a campaign with the marker line in its playbook cannot be switched on. A sync never changes
  a playbook or a switch.
- **Mail is untrusted.** Its text goes to the model as data, never into HTML. `strangeLink` in `agent.ts` stops an answer
  with a link that the playbook does not have. Rules that must hold live in code, not in the playbook.
- **Every paid run is a row in `outbound_runs` with a `Budget`.** Start it with `withRun()`. The daily limit counts them all.
- **Respect Instantly's 20 mail requests a minute.** The job waits its turn (`pace: "job"`); the page does not wait and says so.
- **Schema changes are Kysely migrations** in `packages/core/src/migrations/`, registered in `db/migrate.ts`. Never edit one
  that has been applied; add a file.
- **Do not read `process.env` in app code.** Use `config.ts`, and add the name to `env` or `vars` in `app.json`.

## Project shape

- `packages/core` (`@app/core`): `api.ts` answers every address, for the page and for the terminal alike. `outbound/inbox.ts`
  is the check, `agent.ts` the prompt and its guards, `threads.ts` what a person sees and sends, `campaigns.ts` the switches.
- `packages/core/src/jobs/replies.ts`: the check every 10 minutes. It runs in the same container as a separate process, so
  it shares only the database with the server. A unique index allows one check at a time.
- `packages/dashboard` (`@app/dashboard`): Next.js App Router. `boot.ts` migrates and ends runs that a restart cut off.
- `outcome` in `outbound_activity`: `claimed`, `sending`, `sent`, `draft`, `escalated`, `ignored`, `skipped`, `failed`,
  `unknown`, `settled`. `NEEDS_YOU` in `campaigns.ts` lists those that wait for a person.
- `status` in `outbound_threads`: `open`, `closed` (agreed, still answered), `declined`, `escalated`, `person`.
- `DATABASE_URL` selects Postgres. Without it the process uses embedded PGlite, so `npm test` needs no database server.

## Checks

`npm test` is offline and free: it runs the whole app against stand-ins for Instantly and AI Gateway.
`npm run typecheck`, and in a built image `node smoke.mjs`, which writes nothing.

## UI

React in `packages/dashboard/app/`, controls in `components/ui/`. Light and dark follow the system. Money is US dollars.
