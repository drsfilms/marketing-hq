# AGENTS.md

UGC Studio: a Next.js app that runs in one container on Cloudflare. The page is React. The JSON API and the render worker run
in that same server. Kysely talks to Postgres when `DATABASE_URL` is set and to embedded PGlite when it is not, so `npm test`
needs no database server. How it is deployed: `app.json` here and `shared/web/README.md` in the skills repository.

## Golden rules

- **Every outside call goes through `@app/client`** (a copy of `shared/web/client`, made by `app.mjs prepare`; change it there,
  never here). Each call has a `maxCost`, a backup and a key of its own, so a restarted job gets a finished run back for free.
  Never add a vendor SDK or a vendor key: the Worker adds the keys on the way out.
- **Every clip and every research job has a `Budget`** in US dollars. A new paid step takes it as an argument.
- **Rendering costs money.** `POST /api/videos` and `node cli.mjs render` refuse to run without `confirm: true` / `--yes`. Only
  send that after the user approved the estimate.
- **Models are not named in code.** The scene engine films with step `ugc.clip` of `shared/models.json`.
- **Schema changes are Kysely migrations** in `packages/core/src/migrations/`, registered in `db/migrate.ts`.
  `ensureSchema` is idempotent. Never edit a migration that has already been applied; add a new file.
- **Do not read `process.env` in app code.** Add the key to the zod schema in `packages/core/src/config.ts`.
- **One database.** `initDb()` / `getDb()` in `packages/core/src/db/index.ts`.
- **The worker runs inside the Next server** (`packages/dashboard/boot.ts`). It is not a cron job. `/api/busy` must be true
  while anything runs, or the container may go to sleep in the middle: wrap work outside the two queues in `working()`.
- **Files are private.** `/files/…` serves photos, voices and clips behind Access. A service gets a link from `share()`; take
  the recording's link back with `unshare()` when the film is done.
- **Grid geometry is set from React** (a ref writes `transform` / size). Do not put column or row geometry in a
  `style=` attribute. `app/studio.css` is the page layout.

## Layout

- `packages/dashboard/` Next.js App Router. `app/page.tsx` renders the studio. `app/api/[...path]/route.ts` is the JSON API.
- `packages/core/src/` database, worker, plans, research, writer. A clip: `render.ts` (steps), `voice.ts` (reading and
  cloning), `films.ts` (engines, backups, HeyGen's hourly limit, prices).
- `cli.mjs` reads and queues from a terminal that can reach the database. The web worker renders.
- `engine/` python word fixer (needs ffmpeg + python3, both in the Dockerfile). It asks the app for transcripts over loopback.
- `seed/avatars/<slug>/` built-in avatars (`avatar.jpg` + `avatar.json`), `seed/voice-ref.mp3` the shared voice sample.

## Checks

`npm test` (offline, fake services, real ffmpeg), `node uitest.mjs` (Chromium through Playwright), and in a built image
`node smoke.mjs`. All three are free.
