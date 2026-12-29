# AGENTS.md

Ad Spy: a competitor ad library plus a positioning-gaps heat map. It runs on Cloudflare from `app.json`, through
`shared/web` of the skills repository. The page at `/` is a React client app inside Next.js. Keep its behavior.

## Golden rules

- **Paid calls go through `@app/client`** (`packages/client`, copied from `shared/web/client` by `app.mjs prepare`; never
  edit the copy). Every call names a limit in dollars and belongs to a `Budget`. Every step has a backup source.
- **Look up a new endpoint first** with Monid's `/v1/discover` and `/v1/inspect`. Both are free. Do not guess fields.
- **Migrations are TypeScript Kysely modules**, modeled on `packages/core/src/migrations/0001_ad_spy.ts`. Register a new
  file in `packages/core/src/db/migrate.ts`. Never edit a migration that has already been applied. The server applies
  them when it starts.
- **Never read `process.env` directly in app code.** Env goes through `packages/core/src/config.ts`.
- **No chat in the app.** Agents query the database with `POST /api/sql` (one read-only SELECT).

## Project shape

One npm workspace (`packages/*`).

- `packages/core` (`@app/core`)
  - `sources.ts` ad library adapters (Meta, Google, LinkedIn), their backups, `listPages` → one ad shape
  - `tools.ts` spending limits, `look()` = one JSON answer about media (video model → still frames → text)
  - `pull.ts` list → new ads → media to file storage + a 480px grid thumbnail (ffmpeg) → rows → queue analysis;
    `backfillThumbs` makes thumbnails for older ads
  - `analyze.ts` a model watches / reads each creative → typed columns
  - `landing.ts` ad links → one landing page per brand + URL → full-page screenshot + text → grade; `writeReport` =
    takeaways across every page (`lp_reports`)
  - `research.ts` business URL → voice of customer → persona matrix → tag comments and ads
  - `gaps.ts` gap scores, cell evidence, ad concepts
  - `storage.ts` media copies, thumbnails, frames, on top of `@app/client/files` (R2, or a local folder)
  - `api.ts` JSON API, read-only SQL, `/m/<key>` media (with ranges); `cli.ts` daily job and terminal commands
- `packages/dashboard` (`@app/dashboard`): Next.js App Router. `app/page.tsx` renders `components/spy`.
  `app/api/[...path]/route.ts` and `app/m/[...key]/route.ts` call `handleApi`.
- The worker (analysis queue, landing pages, research resume, ad mapping) starts inside the Next server
  (`packages/dashboard/boot.ts`). The `daily-pull` job runs `node cli.mjs daily`. `/api/busy` keeps the container awake
  while work is running.

## UI

Hash routes: `#/gaps` (home: onboarding, then the heat map), `#/all`, `#/new`, `#/pages`,
`#/brand/<id>`. Any route + `/ad/<id>` opens that ad (`#/ad/<id>` alone opens it over All ads);
opening and closing an ad rewrites the hash with `replaceState`, so the view behind keeps its
scroll. The library grid shows only thumbnails (`thumb.src` with `w` / `h`), 24 cards a page,
more on scroll; analysis progress updates cards in place.
Styles in `app/ad-spy.css` (shadcn tokens, white + orange, light only).
