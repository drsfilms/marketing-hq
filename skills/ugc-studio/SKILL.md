---
name: ugc-studio
description: "When the user wants UGC-style video ads at scale, or asks for avatar or talking-head videos, many ad variations across scripts and avatars, or a HeyGen alternative. Deploys a hosted UGC Studio on the user's own Cloudflare account: campaigns are grids of scripts × avatars rendered in parallel as vertical 1080x1920 clips, 65 built-in avatars share one cloned voice (or upload your own), 'Write from website' turns the buyers' Reddit pain points into 10 scripts, and every clip a video model films is checked word by word against the script and fixed without a re-render. About $1.50 per 30 seconds of video. By default ask for the website and write the first scripts from the terminal. Never render before the user approves the cost. For one video from one script, see ugc-video."
argument-hint: "[website, e.g. \"https://acme.com\" | a script to render]"
---

# UGC Studio

A studio for talking-head ads that the agent deploys to the user's own Cloudflare account. A Next.js app serves the page
and the JSON API, and the render worker runs in that same server. Postgres holds avatars, scripts, campaigns and clips; R2
holds every file. The page is private behind Cloudflare Access. Calls to outside services are billed in US dollars to the
Monid wallet, the video model to the Venice account when it has a key, and the language model to Cloudflare AI Gateway.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Deploy

Check that Node 22.13+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`). Then follow "First
deploy of an app" in the [README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP                                     # offline and free; needs ffmpeg and python3
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
printf %s "$VENICE_API_KEY" | $RUN secret $APP VENICE_API_KEY    # optional: without it HeyGen films every clip
```

Never print a secret or write it into a commit. Turn on Cloudflare Access for the Worker; until then the app answers 403.
Running `deploy` again is an update; data stays.

The API works from a terminal, with the Access service token in `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`:

```sh
URL=https://<app>
$RUN call $URL/api/state                                             # avatars, the voice, the queue
$RUN call $URL/api/projects '{"url":"https://acme.com","n":10}'      # research + 10 scripts, answers with an id
$RUN call $URL/api/projects/<id>                                     # stage, pains, scripts with their ids, dollars
$RUN call $URL/api/projects/<id>/scripts '{"n":10}'                  # write more scripts
$RUN call $URL/api/estimate '{"items":[{"script_id":1}],"avatar_ids":[1,2],"pair":"all"}'       # free
$RUN call $URL/api/videos '{"items":[{"script_id":1}],"avatar_ids":[1,2],"pair":"all","confirm":true}'
$RUN call "$URL/api/videos?batch=<batch>"                            # progress, links, words that were not fixed
$RUN call $URL/api/videos/<id>/retry '{}'                            # also /cancel, and /rerender '{"confirm":true}'
```

## Default run

1. Ask for the user's website (and, if they have one, a script they already want to render).
2. Deploy after their yes. Give the user the URL.
3. Write the first scripts from the terminal, not the page: `POST /api/projects` (about $0.25, 3-6 minutes). Show the user the
   pains it found, the 10 scripts, and each script's `claims`: every number or claim they must be able to back up.
4. Estimate before any render. Tell the user the clip count, `usd`, the most it can cost (`max_usd`) and the time.
   **Render only after they say yes**: the same body to `/api/videos` with `"confirm": true`. A first test of 1-3 short clips is
   a good start.
5. When the clips finish, send the links, and say which clips have a word to listen to.

The user can do all of this on the page too: open a campaign, "+ Scripts" or "Write from website", "+ Avatars", pick cells,
press Generate (it shows the dollar cost and asks to confirm).

## The page

A sidebar (Outputs, Avatars, Scripts, then the Campaigns list and New campaign), a topbar, a toolbar, one scroll area and a
footer. Hash routes: `#/campaign/<id>`, `#/outputs`, `#/avatars`, `#/scripts`.

1. **Campaign.** Rows = scripts, columns = avatars, cell = the latest clip for that (script, avatar) pair from any campaign.
   - Rows: "+ Scripts" (paste, `---` between scripts, or pick saved ones) or "Write from website" (the 10 new scripts
     land as rows). Columns: "+ Avatars" (a sheet with the avatar grid, person filter, "Pick all shown", "Upload new").
   - Select: an empty cell, a script's checkbox (the row), an avatar header (the column), or "Select all empty".
     Too-long scripts and cells that already have a clip cannot be selected.
   - "Generate N · $X" estimates the pairs, asks to confirm, and queues them. 100 clips per batch at most.
   - Cells show progress and time left, the poster, "Listen" (a word the fixer could not repair), "Take failed",
     "Failed". Click a clip to play, download, take again, retry or delete.
2. **Outputs:** every clip as 9:16 poster cards, filters Done / Rendering / Failed, avatar, campaign, search.
3. **Avatars:** the library, person filter, Add avatar (a 9:16 selfie photo plus a "who they are" line the script
   writer uses), click to edit or remove.
4. **Scripts:** every saved script, search, New script, Write from website, "+ Campaign".

## How a clip is made

1. Spoken text: quotes removed, numbers spelled out (`engine/spoken.py`). About 105 words fit 30 s.
2. Voice: Fish Audio reads it with the shared cloned voice; HeyGen is the backup. The voice is cloned from its sample the first
   time it is needed (free), and again when a service has forgotten it.
3. Fit: pauses over 0.3 s trimmed, `atempo` up to 1.10× to fit ≤29 s.
4. Take, by one of two engines (`"engine"` in the estimate and render body):

   | Engine | Who films | Backups, in order |
   |---|---|---|
   | `scene` (default) | the model of step `ugc.clip` in [`shared/models.json`](../../shared/models.json): Muse Video 2 on Venice | HeyGen Avatar 6 Turbo, Avatar 6, Wan 2.7 (to 15 s), then Seedance 2.5 |
   | `avatar` | HeyGen Avatar 6 Turbo: the photo speaks our recording, 1080p | Avatar 6, Wan 2.7 (to 15 s) |

5. Word check + fix, only when a video model spoke the words: `engine/fix_words.py` transcribes the take with word times,
   splices wrong words in from the recording and cuts stutters as jump cuts. A take where more than 20% of the script is still
   wrong is marked "Take failed" instead of done; a new take usually reads right.
6. Finish: resize + light sharpen + phone grain to 1080x1920 (no AI, the face is not retouched).

Each step saves its file (`videos/<id>/…`), so a restart resumes, and a repeated paid call gets the finished run back for
free. "Try again" resumes; "New take" costs a full render.

## Costs

US dollars, from Monid's `/v1/inspect` and Venice's price quote on 2026-12-29.

| Step | About |
|---|---|
| Film: Muse Video 2 or HeyGen Avatar 6 Turbo | 0.05 a second (30 s = 1.50) |
| Film, backups: Avatar 6, Wan 2.7 / Seedance 2.5 | 0.10 a second / 0.10 to 0.13 a second |
| Voice | 0.015 per 1,000 characters (a clip is under 0.01) |
| Word check | under 0.01 a clip |
| Write from website | 0.05 to 0.25, at most 0.75 |
| Clone the voice | free |

Every clip has its own limit, twice the estimate plus $0.25: a dearer backup films only while it fits. The page shows both
numbers before a render, and each clip's real cost after it.

## Rules

- **Render only after the user approves the cost.** The API refuses without `"confirm": true`.
- **Clone a voice, or add a person's photo as an avatar, only with that person's permission.** `POST /api/voices/<id>/clone`
  takes `"confirm": true` as the user's word that the owner agreed.
- **The speaker is an actor, not a customer.** Never present a clip as a real review or testimonial, and check every line in
  `claims` against what the product does. Tell the user to turn on the platform's AI-content label when they publish; TikTok,
  Meta and YouTube ask for it, and several countries require it.
- The app makes files. It never posts them.

## Limits

- The container has 1 vCPU and 6 GB. Paid renders run 10 at a time (`VIDEO_LANES`); ffmpeg and the fixer run one job at a
  time (`HEAVY_LANES`). 10 clips take about 30-50 minutes.
- HeyGen films 20 clips an hour for one workspace. The app counts them and waits; the clip's log says how long.
- Whether Muse Video 2 follows the recording's voice as closely as Seedance is not proven by a paid run yet. The word fixer puts
  our recording over wrong words either way. If the lips are off, render with `"engine": "avatar"`.
- A model may refuse a photo as a real person's face. The next route is asked then, and the clip's log says which one filmed.
- Built-in avatars come from `app/seed/avatars/<slug>/` (`avatar.jpg` + `avatar.json` with name, persona, tags,
  version). Each is added once on boot. A higher `version` swaps the photo on the same avatar row.

## Files

```
app/app.json              port, size, variables for the shared Worker
app/packages/dashboard/   Next.js page (React)
app/packages/core/src/    database (Kysely), worker, clip pipeline, JSON API
app/cli.mjs               the same from a terminal next to the database (DATABASE_URL)
app/engine/               fix_words.py (word fixer), spoken.py
app/prompts/              script and shot prompts
app/seed/avatars/         built-in avatars
app/packages/core/src/ugc.test.ts   offline test with fake services (npm test)
app/uitest.mjs            the page in Chromium (Playwright)
app/smoke.mjs             check of a built image, no spend
```

## Done

Reply with the app URL, the website you researched, the pains it found, and the script ids. If you rendered, give
each clip's link, status and any "Listen at" times, plus the dollars spent.
