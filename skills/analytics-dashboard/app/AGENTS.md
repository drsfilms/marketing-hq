# AGENTS.md

Analytics: a Next.js app that runs in one container on Cloudflare through `shared/web` at the root of the skills
repository. `app.json` describes it. Read `shared/web/README.md` before you change how it runs.

## Golden rules

- **Sources are read, never written.** Every question to the user's own database goes through `readOnly()` in
  `sources/sql.ts`: a read-only transaction with a statement timeout. Keep it that way for a new source.
- **A name of a table or a column never comes from a request.** It is looked up in what the database (or the uploaded file)
  says it has, and quoted with `sql.id`. Dates, labels and everything else are parameters.
- **Google goes through `@app/client/google`** (a copy of `shared/web/client`, made by `app.mjs prepare`; change it there,
  never here).
- **Only what adds up is a measure.** Users, rates, averages and positions cannot be summed over days, so
  `sources/google.ts` does not offer them. A group that counts one thing several times says so with `only`.
- **Never invent a number.** A day without rows is absent from the line, the area and the spread, and blank in the calendar.
  A measured zero is drawn. Shares are not drawn when the groups are negative or overlap (`donutSlices`).
- **Sample numbers are labelled.** They come from `sources/sample.ts` only, and cannot be saved as a board.
- **No brand in the code.**
- **Schema changes are Kysely migrations** in `packages/core/src/migrations/`, registered in `db/migrate.ts`. Never edit one
  that has been applied; add a file.
- **Do not read `process.env` in app code.** Use `envSlice()` from `config.ts`, and add the name to `env` in `app.json`.

## Project shape

- `packages/core` (`@app/core`): `api.ts` answers every address, for the page and for the terminal alike. `boards.ts` checks,
  saves and reads boards. `types.ts` holds `layoutOf()`, the choice between boards A, B and C.
- `sources/`: one `Source` each: `google.ts` (two of them), `postgres.ts`, `datasets.ts` (CSV, with the parser in `csv.ts`)
  and `sample.ts`. `sql.ts` writes the questions for both kinds of tables.
- `dates.ts`: windows. `cache.ts`: answers are kept for `Source.keep` minutes in the app's own database, and for a day in
  case the source is down.
- `packages/dashboard` (`@app/dashboard`): Next.js App Router. `boot.ts` migrates when the server starts.
- `DATABASE_URL` is the app's own Postgres. Without it the process uses embedded PGlite, so `npm test` needs no database
  server. `SOURCE_DATABASE_URL` is the user's, and optional.

## Another source

Write a `Source` (`types.ts`): `tables()`, `fields()` and `load()`. Register it in `SOURCES` in `boards.ts`, add its name to
`SourceKind`, to the `source` list of the board's schema, to the form (`board-form.tsx`) and to the Data page. `load()` gets
the first day of the previous window as `from`, so that one question covers both.

## Checks

`npm test` is offline: it runs the whole app with a second in-memory database as the user's, and a stand-in for Google.
`npm run typecheck`, and in a built image `node smoke.mjs`, which writes nothing.

## UI

React in `packages/dashboard/app/`, controls in `components/ui/`. The charts are inline SVG in `charts.tsx`; do not add a
chart library. The page uses the full width. Light and dark follow the system. The board and its days are in the address, so
that a link shows the same thing.
