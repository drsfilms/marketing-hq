---
name: static-ads
description: "When the user wants static image ads, or pastes a brand URL or Ad Library link and asks for ad ideas, a brand or ad style guide, or image ads to test on Meta: pull the brand's current Meta ads and website style, write a short ad style guide, come up with 5 static ads aimed at gaps in their current ads, and render them: cheap drafts with Seedream 5.5, finals with Nano Banana 3. Uses Venice membership credits first, then Monid. To track competitor ads, see ad-spy. For video ads, see ugc-video."
argument-hint: "<brand url> [ad library url or page id]"
---

# static-ads

Brand URL → Ad Library page → style guide → 5 ideas → drafts (Seedream 5.5) → finals (Nano Banana 3) → crop to 1080×1350 → `~/Downloads/<slug>-ads/`.

## Tools and money

The Ad Library calls go through `shared/monid.py` at the root of this repository (`<repo>` below) and are billed in US dollars to the Monid wallet. The images go through `shared/media.py`: Venice credits first (100 credits are one dollar), Monid when they run out. The keys come from network secrets for `api.monid.ai` and `api.venice.ai`, or from `MONID_API_KEY` and `VENICE_API_KEY`; never write them in a file. Tell the user the price and get a yes before a paid call. `monid.py estimate <provider> <endpoint> --query/--body '<json>'` prints it for free.

## 1. Pull their current ads

You need a Facebook page id. Do not look up another way to pull the Ad Library.

If the user pasted an Ad Library URL, read `view_all_page_id=`.

If they only gave a brand URL or name, search the Ad Library for the page:

```bash
python3 <repo>/shared/monid.py run scrapecreators /facebook-ads/search-companies --max-cost 0.003 \
  --query '{"query":"<brand name>"}' --out data/ad-library/company-search.json
```

Costs about $0.002. Read `searchResults` before pulling ads. Match `page_alias` or `ig_username` to the brand domain. A name that only contains the brand is a different page. If more than one result fits, ask. Use that result's `page_id`.

Then pull that page's ads:

```bash
python3 <repo>/shared/monid.py run scrapecreators /facebook-ads/company-ads --max-cost 0.003 \
  --query '{"pageId":"<pageId>","country":"US","status":"ALL"}' --out data/ad-library/<pageId>/raw-1.json
```

- Costs about $0.002 per call. The ads are in `results`. If the response has a `cursor`, call again with `"cursor"` in the query and write `raw-2.json`, then `raw-3.json`. Stop after 3 pages. Combine the files into `ads.csv`. Reusing one output path replaces the previous page.
- Flatten the result to `ads.csv` with these columns: id, active, start, end, format, title, body, cta, link, media URL.
- Video ads (optional): run `scrapecreators /facebook-ads/ad-transcript` the same way with `--query '{"id":"<ad_archive_id>"}'`. About $0.002 per ad.
- Note what the ads lead with: proof, pain, or offer. The new ads should target the angles they don't cover yet.

## 2. Brand style from the site

Use curl only, never the browser.

- `curl -sL <url>` to fetch the page. Then grep the HTML for:
  - Hex and rgb colors, plus Framer `--token-*` values
  - `font-family`, and the size/weight/letter-spacing combos
  - `<h1>`–`<h3>` text
  - `og:image`
- The `og:image` URL is the style reference for every render.
- Download the og image and view it to confirm the look.
- Write `clients/<slug>/ad-style-guide.md`. Keep it short: colors, fonts, layout, copy rules and imagery, about 40 lines.

## 3. Five static ideas

Headlines and sub-lines follow `python3 <repo>/shared/writing.py rules --kind ad`. Run `python3 <repo>/shared/writing.py check` on the list before you show it.

Use one line each: the visual, the headline (3–8 words, caps), the sub-line and the CTA. Aim each one at a pain their current ads don't cover. Show the user the list before generating unless they already said to make them.

## 4. Generate

Write one `clients/<slug>/ads/<n>-<name>.req.json` per ad:

```json
{
  "prompt": "<scene: layout, UI elements, exact headline/sub/CTA text> <style block>",
  "images": ["<og:image url>"]
}
```

`images` takes 0 to 10 https links or local files (a path relative to the ads folder). Local files are uploaded for free.

The style block, filled from the guide:
- Brand colors with hex values
- Headline font description and case
- Small wordmark at the top "exactly like the reference"
- The CTA pill
- "No drop shadows, no robots, no glowing AI imagery"
- "Use ONLY the wordmark and look from the reference, do not copy its headline or logos"
- "Render all text exactly as written"

Then run:

```bash
python3 <skill-dir>/generate.py clients/<slug>/ads <slug>-ads --dry-run                       # checks the requests, prints the price; free
python3 <skill-dir>/generate.py clients/<slug>/ads <slug>-ads --draft --max-cost <dollars>   # <name>.draft.png, about $0.03 to $0.04 an ad
python3 <skill-dir>/generate.py clients/<slug>/ads <slug>-ads --max-cost <dollars>           # the finals, about $0.15 an ad on Venice, $0.08 on Monid
```

`<skill-dir>` is the folder this SKILL.md is in.

`--dry-run` checks every request and prints its price and who would make it (add `--draft` for the drafts). It renders nothing and spends nothing. Tell the user the total, wait for a yes, then pass that amount as `--max-cost`. It is the total for the folder, drafts included.

Show the drafts first, fix the prompts, then render the finals.

The real run renders the ads in parallel. A bad request stops the batch before anything is paid; a run that fails prints `FAILED` and the rest finish. It center-crops each PNG to 1080×1350 and copies the files to `~/Downloads/<slug>-ads/`. It skips an ad that already has a PNG. `costs.jsonl` in the ads folder holds the cost of each image.

## 5. Review

View every PNG at reduced size: `ffmpeg -i <png> -vf scale=900:-1 <scratchpad>/prev-<png>`. Check for:
- Misspelled text
- Made-up handles or URLs, such as a fake `@brand` or `shop.brand.ai`. Flag those to the user.
- A wordmark that doesn't match
- Copied customer logos
- The file is 1080×1350

Read the script output for `FAILED`. Run the same command again to render only those. To render a finished ad again, delete its `.png`; that is a new paid run, so ask first.

## Gotchas

- **Model:** `ad.draft` is Seedream 5.5 at 1K and `ad.final` is Nano Banana 3 at 2K. Monid has no Nano Banana 3, so there the finals fall back to Nano Banana 2.1. To change it for one client, put a `marketing-models.json` in `clients/<slug>/`, for example `{"steps": {"ad.final": {"model": "krea-3"}}}`. The names are in `<repo>/shared/models.json`.
- **Size:** every image is made at 3:4, because not every model has 4:5. `generate.py` crops it to the Meta 4:5 size with ffmpeg. Keep text away from the top and bottom 4%.
- **Interrupted run:** run the same command again. Finished ads are kept, and a run that was still going at Monid is picked up and not paid twice.
- **Ad Library data:** the scrapecreators company endpoint returns no impressions or spend, so the sort order in the Ad Library URL is ignored.
- **Deliverables:** text-only answers when the user asks for just the text. Short md files, not HTML pages.
