# AGENTS.md

SEO articles: a Next.js app that runs in one container on Cloudflare through `shared/web` at the root of the skills
repository. `app.json` describes it. Read `shared/web/README.md` before you change how it runs.

## Golden rules

- **Every outside call goes through `@app/client`** (a copy of `shared/web/client`, made by `app.mjs prepare`; change it
  there, never here). Searches and pages come from `@app/client/seo` and `@app/client/steps`, which hold the backups. Read
  an endpoint's schema and price with Monid's `/v1/inspect` before you add one. The CMSs are the exception: they are the
  user's own site, and `seo/cms/http.ts` is the only way to them.
- **Every paid run is a row in `seo_runs` with a `Budget`.** Start it with `withRun()`; a new paid step takes the budget as
  an argument.
- **Nothing leaves the app by itself.** `publish`, `daily` and `refresh.mode` start as off, 0 and report. A new feature that
  writes to the user's site is off by default too.
- **Never write over a person's work.** Publishing does not touch the text of a post that exists. A rewrite compares the
  text in the CMS with `cms_body_hash` first.
- **Making a post is not repeatable.** Look for the slug first, save the post's id at once, and never retry a create blindly.
- **Rules that must hold live in code, not in the playbooks** (`generate.ts`): no links, no dashes, the call to action.
- **No brand in the code.** Everything about the brand is a setting (`seo/settings.ts`).
- **Schema changes are Kysely migrations** in `packages/core/src/migrations/`, registered in `db/migrate.ts`. Never edit one
  that has been applied; add a file.
- **Do not read `process.env` in app code.** Use `envSlice()` from `config.ts`, and add the name to `env` in `app.json`.

## Project shape

- `packages/core` (`@app/core`): `api.ts` answers every address, for the page and for the terminal alike. `seo/pipeline.ts`
  takes keywords, `generate.ts` writes, `publish.ts` moves articles to and from the CMS, `cms/` has one adapter each.
  `refresh.ts` decides and is pure; `refresh-loop.ts` gathers and writes.
- `packages/core/src/jobs`: the two daily jobs. They run in the same container as separate processes, so they share only the
  database with the server.
- `packages/dashboard` (`@app/dashboard`): Next.js App Router. `boot.ts` migrates and picks up runs that a restart cut off.
- An article is `generated` (only here), `draft` (in the CMS) or `published`. Its keyword has the same status.
- `DATABASE_URL` selects Postgres. Without it the process uses embedded PGlite, so `npm test` needs no database server.

## Another CMS

Add `seo/cms/<name>.ts` that returns a `CmsAdapter` (`seo/types.ts`): find by slug, get, create, change the body, set live.
Register it in `cms/index.ts` with its secrets, add the name to `cms.type` in `settings.ts` and to `env` in `app.json`, and
extend the fake CMS in `seo.test.ts`.

## Checks

`npm test` is offline and free: it runs the whole app against stand-ins for Monid, AI Gateway, Google and the three CMSs.
`npm run typecheck`, and in a built image `node smoke.mjs`, which writes nothing.

## UI

React in `packages/dashboard/app/`, controls in `components/ui/`. Light and dark follow the system. Money is US dollars.
