---
name: ai-ad-studio
description: "When the user wants a static ad they can edit, or asks to make a Facebook, Instagram or Meta ad from product photos and a one-line brief, to split a finished ad into layers, or for an AdCreative.ai or Canva-style ad maker: layered static ads, editable AI ads, product ads for a sale or a holiday. Deploys AI Ad Studio on the user's own Cloudflare account: a model plans the copy and layout, Seedream 5.5 (drafts) or Nano Banana 3 (finals) makes a text-free scene with the real product, and the app splits it into a clean background, a product cutout and live text layers (headline, benefits, CTA) in a browser editor that exports a PNG. About $0.12 a draft and $0.24 a final, paid with Venice credits and Monid: say the cost and get a yes before the first one. For ad ideas from a brand's Ad Library, see static-ads; for competitors' ads, see ad-spy."
argument-hint: "[product images + brief, e.g. \"~/Desktop/mug.jpg, Facebook ad for Christmas, 4:5\" | a flat ad to split]"
---

# AI Ad Studio

A static ad app the agent deploys to the user's own Cloudflare account. One small Node process serves the editor and the
JSON API and makes the ads (up to 3 at once). Postgres holds the ads (each ad is one JSON document of layers); the app's
own R2 bucket holds every image. The app sits behind Cloudflare Access, with no public paths. Images are paid with Venice
membership credits while there are any, then with US dollars from the Monid wallet; language models go to Cloudflare's AI
Gateway.

`<skill-dir>` is this skill's own directory and `<repo>` is the root of the skills repository. The base that every web app
shares is in `<repo>/shared/web`; its [README](../../shared/web/README.md) explains `app.mjs` and `app.json`.

## Deploy

Check that Node 22.13+ and Docker run, and that wrangler can reach the account (`npx wrangler whoami`). R2 must be turned on
once in the Cloudflare dashboard; the first deploy makes the bucket. Then follow "First deploy of an app" in the
[README](../../shared/web/README.md#first-deploy-of-an-app). In short:

```sh
APP=<skill-dir>/app; RUN="node <repo>/shared/web/app.mjs"
$RUN test $APP                                     # offline and free
$RUN deploy $APP --dry-run
$RUN deploy $APP                                   # after the user's yes
printf %s "$DATABASE_URL" | $RUN secret $APP DATABASE_URL
printf %s "$MONID_API_KEY" | $RUN secret $APP MONID_API_KEY
printf %s "$AI_GATEWAY_TOKEN" | $RUN secret $APP AI_GATEWAY_TOKEN
printf %s "$VENICE_API_KEY" | $RUN secret $APP VENICE_API_KEY         # optional: use Venice credits first
```

Never print a secret or write it into a file. Turn on Cloudflare Access for the Worker; until then it answers 403. Do not
add `publicPaths`: the app has no login of its own. Running `deploy` again is an update; the ads stay.

The commands below use the app's API from a terminal, with the service token in `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`:

```sh
URL=https://<app>; $RUN call $URL/health; $RUN call $URL/api/config; $RUN call $URL/api/ads
```

## How one ad is made

**Generate** (brief + up to 6 reference images, 1:1, 4:5 or 9:16):

1. **Plan.** A strong model (Claude Sonnet 5.6; Gemini 3.5 Flash or Claude Opus 5.6 when it is down) sees the brief and the
   images and writes the ad: a title, the copy blocks (headline lines with `[bracket]` words on a highlight box, a benefits
   row, a CTA) with a box for each on a 0-1000 grid, an accent color, and a **text-free** scene prompt that keeps the text
   zones empty.
2. **Scene.** The chosen image model renders the scene with the reference images, so the real product keeps its shape and
   color: Seedream 5.5 for a draft (the default), Nano Banana 3 for the final version, or Krea 3. Each is made on Venice
   first. When the credits are used up or Venice is down, Monid makes it: Seedream 5.5 itself, Nano Banana 2.1 in place of
   Nano Banana 3, and Seedream 5.5 in place of Krea 3. Seedream 5.5 and Nano Banana 2.1 back each other up.
3. **Split.** Seedream 5.5 Layers takes the scene apart in one call: the product on its own with its place in the picture,
   and the background with that place painted in. When it is down, Topaz cuts out every object of the scene and an image
   model removes the product to make the clean background.
4. **Product cutout** (`lib/mask.mjs`): the shape comes from the cutout, the pixels from the scene, so the product is not
   redrawn. On the backup route, only what changed between the scene and the clean background is the product, so props (a
   plant, a gift box) stay in the background.
5. **Document**: the background, the product as its own image layer, every copy block as live text.

**Split a flat ad** (upload a finished ad): Gemini 3.8 Flash reads every text block (text, box, font, weight, size,
colors, highlight boxes), the image model removes all the text, then steps 3-5. The ad keeps its own shape: a
1:1, 4:5 or 9:16 ad gets that canvas, any other (a 1.91:1 link ad) a canvas 1080 wide at its own ratio.

## Cost (say it before the first ad)

The page shows the cost next to Generate, from Venice's live price list. The prices here are Venice's and Monid's list
prices of 2026-12-29, not yet compared with a paid run. 100 Venice credits are $1.

| Step | US dollars |
|------|---------|
| Plan the ad / read a flat ad | about 0.04 / 0.01 |
| Seedream 5.5 image, 1K | 0.03, and 0.012 for each reference image (Monid: 0.02 and 0.008) |
| Nano Banana 3 image, 2K | about 0.15 (Monid: Nano Banana 2.1, 0.075) |
| Krea 3 image, 1K | 0.07, and 0.025 for each reference image (Monid: Seedream 5.5) |
| Split into layers, or Remove background on an image layer | 0.048 (backup, Topaz: 0.10) |
| Rewrite with AI (4 copy options) | about 0.01 |
| **One ad** | **about 0.12 as a draft, 0.24 as a final** |

One ad never spends more than $0.50, credits and backups included (`AD_LIMIT` in `lib/tools.mjs`); a Retry gets a new limit.

## Default run

1. **Ask first.** The product images (a clean product photo works best; a logo or a past ad for the brand look
   helps), the brief (product, offer, occasion, audience), the size (1:1 feed, 4:5 feed, 9:16 stories / reels),
   and how many variations. Say the cost (table above) and get a yes.
2. **Deploy** (once per account, after their yes) and give the user the URL.
3. **Make the ads.** Either the user does it on the page (Create tab: drop images, type the brief, pick the size
   and model, Generate), or from the terminal:
   ```sh
   APP_URL=$URL node $APP/scripts/upload.mjs ~/Desktop/mug.jpg ~/Desktop/logo.png       # prints the keys
   $RUN call $URL/api/ads '{"mode":"generate","prompt":"Travel mug Facebook ad for Christmas, 20% off","refs":["<key1>","<key2>"],"aspect":"4:5"}'
   ```
   Add `"model":"nano-banana-3"` for the final version, or `"krea-3"`. Split a flat ad: upload it the same way, then
   `$RUN call $URL/api/ads '{"mode":"split","source":"<key>"}'`.
4. **Wait** a few minutes an ad. `$RUN call $URL/api/ads` shows each ad's stage and cost; `$RUN call $URL/api/ads/<id>` shows
   the plan, the layers and any error. `$RUN call $URL/api/ads/<id>/retry POST` runs a failed ad again from the step that
   failed.
5. **Check before you report.** Open the scene (`original` in the ad, at `$URL/media/…`) and look at it: the product looks like the reference, no text or garbled letters in the scene, and the text zones are empty.
   Then open the ad in the editor: the product layer moves on its own and the background under it is clean.
6. **Report.** The app URL with `#ad/<id>` for each ad, its title and cost, and what you are not sure about.
   Tell the user to finish in the editor (move the product, change words) and to press Export PNG.

## What the user sees

- **Topbar**: ad title, 1:1 / 4:5 / 9:16 (layers keep their place), undo / redo, saved state, Compare original
  (or hold C), Export PNG (1080 wide).
- **Left**: Create tab (reference images: upload, drag or paste; brief; model; Generate with the cost; "Upload flat
  ad to split into layers"; the Layers list: show / hide, lock, drag to reorder) and Your ads (thumbnails, delete,
  New blank ad).
- **Canvas**: click to select (transparent pixels of the product fall through to the layer below), drag to move
  (snaps to the centre lines), corners to scale, top dot to rotate. Keys: ⌘Z / ⌘⇧Z, ⌘D duplicate, Backspace
  delete, arrows nudge, Esc deselect. Bottom bar: checkerboard, zoom, Fit, + Add image.
- **Inspector**: text layers have font (10 web fonts), weight, align, text, size and color per line, highlight
  color, line box, wrap width, shadow, scale / rotation / opacity, and **Rewrite with AI**. Image layers have
  replace, **Remove background**, flip, use as background, scale / rotation / opacity. Canvas panel: + Add
  headline, + Add benefits row, + Add CTA button, + Upload image.

Text layer kinds: `stack` (lines; `[words]` sit on a highlight box), `row` (columns with dividers, `\n` breaks a
column), `button` (pill). A new ad's text carries a `fit` box: on first open each block is scaled to the box the
model planned, once the web fonts have loaded.

## Rules the app follows (do not undo them)

- **The scene is always text-free.** All copy is live text in the editor. Image models misspell words; a word baked
  into the scene cannot be edited.
- **One renderer.** The canvas on screen and the exported PNG use the same draw code, so the export matches what the
  user sees.
- **Images go through the app** (`/media/<key>`, same origin). An image from another host taints the canvas and Export
  PNG then fails.
- **The backup cutout needs both signals.** The scene-vs-plate difference alone keeps shadows and changed background pixels;
  a background remover alone keeps every prop. On either route a cutout that covers more than 75% of the scene is dropped,
  and the ad keeps the full scene as its background. When the split fails there is no product layer either, and the
  editor says why when the ad opens.
- **Boxes stay inside the canvas.** Planned boxes are clamped to a 1.5% margin and grown to fit their text.
- **Nothing finished is paid twice.** The plan and every finished image are saved at once, and a restarted ad or a Retry
  goes on from there. Every image call on Monid has an idempotency key that starts with a hash of the app's own database,
  so a worker restart replays an unfinished call and two installs on one Monid account never share results. Venice has no
  such key: an image that was being made there during a restart is made again. Running ads with no
  heartbeat for 2 minutes go back in the queue (checked every minute).
- **Images leave the app only as signed links** that the image tools need: a copy in the Monid workspace's file space
  (free, 1 GB), removed when the ad is done or deleted. A failed ad keeps its links for the Retry, up to 7 days.

## Limits

- Image models keep the product close to the reference, not pixel-exact. Small text on the product (a logo, a label)
  can change. For an exact product, upload a clean cutout and place it with + Upload image.
- The clean background is an AI edit: where the product stood, the background is painted in, and its edges can be soft.
- Upload cap 25 MB; images are stored at most 2048 px. A draft scene is about 1K, a
  final one 2K. Seedream has no 4:5 on Venice, so a 4:5 draft is made at 3:4 and the canvas trims it.
- English-first prompts. Other languages work for the copy but are not tested.
- The planner and the reader are set in `lib/tools.mjs`. The image models, their backups and the order of the providers are
  in `shared/models.json` (steps `ad.draft` and `ad.final`); a `marketing-models.json` in the project's folder overrides it
  at the next `deploy`. See [the client](../../shared/web/README.md#the-client).

## Data

Postgres `ads`: id, title, mode (generate | split | blank), prompt, refs (storage keys), source_key, aspect, model,
status (queued | running | done | error), stage, error, original_key, thumb_key, steps
(finished images), tries, **doc** (the layered ad: size,
background color, layers), plan (what the model planned or read), usd. R2 bucket: `uploads/` (reference images and
flat ads), `ads/<id>/` (scene, clean plate, product cutout, thumbnails).

## Develop

`$RUN test $APP` (offline, no paid calls: product cutout on a synthetic scene, document building, server routes, whole ads
on fake tools with the backups, the CLI). `$RUN dev $APP` runs the app on this machine; without `DATABASE_URL` it uses
PGlite and keeps images in `.data/files` (see `env.example`). To look at the editor with no paid calls:
`node scripts/seed-demo.mjs <dir with scene.png plate.png cut.png blocks.json>`. A copy on this machine also has
`node cli.mjs` (list, show, generate, split, retry, delete, cost, and `sql "<select …>"`, read-only).
