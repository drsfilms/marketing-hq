# AGENTS.md

Guidance for coding agents working in this repository. This project is
**TAM Database**, a shared account database for a go-to-market team. It runs as
one container behind a Cloudflare Worker, described by `app.json`. What it does, the config files
and the admin runbook: [README.md](README.md). Instructions for teammates'
agents that query it: [TEAM_ACCOUNT_DATABASE.md](TEAM_ACCOUNT_DATABASE.md).

## Company-specific content lives in config

- **Never hardcode the seller.** The company name, site, competitors, pains,
  approved claims, offers, customer stories and website path rules come from
  `clients/company.json` through `packages/core/src/tam/company.ts`
  (`company()`, `competitorPatterns()`, `companyFacts()`, …). Model prompts
  start from `companyFacts()`.
- **Never hardcode the CRM.** The HubSpot portal id, sign-up
  form and portal-specific fields come from `clients/hubspot.json` through
  `packages/core/src/tam/hubspot.ts`. Read HubSpot properties with
  `hf(name, alias)` and custom ones with `hcf(role, alias)`, so the SQL runs on any portal.
- Tests swap both files with `setCompanyConfigForTest()` and
  `setHubspotConfigForTest()`; fixtures use neutral, made-up companies.
- `packages/core/src/tam/company.ts` reads files with `node:fs`: never import
  it (or a module that imports it) into a `"use client"` dashboard component.
  Read the config in a server component and pass values down as props.

## Golden rules

- **One client for paid calls.** Every outside lookup is an entry of `TOOLS` in
  `packages/core/src/tools.ts` with a price and a limit, built from the steps of
  `@app/client/steps`; model calls use `ask()` and `llm()` of `@app/client`.
  Never call a provider with `fetch` of your own. Look up a new endpoint with
  `discover()` and `inspect()` first: both are free.
- **Every step has a backup and a limit.** The limit covers the dearest source;
  `lookups.test.ts` checks that.
- **Money needs an approval.** A paid lookup goes through `runJob()` or
  `runAdhoc()`, a model call in a job through `reserveModelSpend()`: they hold the
  kill switch, the job's cap and the daily and monthly limits.
- **HubSpot is only read**, through `@app/client/hubspot` in `hubspot-sync.ts`. The
  other files read the copied `hs_…` tables.
- **`packages/client` is generated** from `shared/web/client` by `app.mjs`. Edits there
  are lost, and it is not committed.
- **Develop against a local Postgres**: `npm run db:local` (embedded, no Docker) or
  `docker compose up -d`, then `npm run release`. Model new migrations on
  `packages/core/src/migrations/0001_init.ts` and use the Kysely schema builder.
- **Never read `process.env` directly in app code.** Env goes through
  `packages/core/src/config.ts`: declare a zod schema and call `envSlice()`
  (see `coreEnv()` there for the pattern). The loader finds the project-root
  `.env` by walking up, and real environment variables always win.

## Project shape

One npm workspace (`packages/*`); a single root `npm install` covers
everything.

- `app.json` — port, secrets, public paths and the scheduled jobs. Its fields are
  explained in `shared/web/README.md`.
- `packages/core` (`@app/core`) — the shared library. `src/db/` has the
  Kysely instance (`getDb()`) and `src/db/types.ts`, the single registry of
  table types: add a row type per migration. `src/migrations/` holds numbered
  TypeScript migrations (`0002_*.ts`, ... exporting `up`/`down`), listed in
  `index.ts` and applied when the server starts (`src/db/release.ts`) or by
  `npm run release`. Never edit an applied migration; add a new numbered file and
  its line in `index.ts`.
  Domain logic (pipelines, external-API adapters) lives here too so jobs and
  dashboard routes share it.
- `packages/jobs` (`@app/jobs`) — one thin entrypoint per cron job in
  `src/<name>.ts`: import the logic from `@app/core`, call it, `destroyDb()`.
  Wire each job into `jobs` in `app.json` with
  `"command": "npm run job:<name>"`, plus the script in both
  `packages/jobs/package.json` (`tsx src/<name>.ts`) and a root proxy
  (`npm run -w @app/jobs job:<name>`). An admin command also goes into
  `ADMIN_SCRIPTS` in `packages/core/src/admin-run.ts`.
- `packages/dashboard` (`@app/dashboard`) — Next.js App Router. One route
  folder per capability under `app/`; register pages in `lib/plugins.ts`
  (nav registry) and the layout renders them grouped by `group`. Query the
  database via `@app/core`'s `getDb()` — never a second pool or copy of the
  table types.
- **UI components are shadcn/ui, always.** The dashboard is set up for it:
  `components/ui/` (button, card, badge, table, ...), `components.json`,
  `cn()` in `lib/utils.ts`, design tokens as CSS variables in
  `app/globals.css` (the registry house style shared with tam-map and
  enrichment-tables: zinc neutrals, orange `#ff7700` primary, light only).
  Compose the existing components
  first; when one is missing, add it with `npx shadcn@latest add <name>`
  rather than hand-rolling markup. No other component libraries, no inline
  `style=` attributes.
- Secrets are never committed. Declare the name in `env` in `app.json`, set the
  value with `app.mjs secret <app dir> <NAME>`, validate it with `envSlice()`. The
  Monid and AI Gateway keys stay in the Worker and never go into `env`.

## Checks

- `npm run typecheck`, `npx tsc --noEmit -p packages/dashboard`, and `npm test`
  against a local Postgres. The tests use no network and spend nothing.
- `node smoke.mjs` in the built image, with a `DATABASE_URL`: opens every page.
- Never start the app locally with real keys in the environment: jobs and account
  requests would spend money.

## Safety

- Jobs that cannot run twice have `"retries": 0` in `app.json`.
