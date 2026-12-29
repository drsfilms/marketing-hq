---
name: static-ads
description: "When the user wants static image ads, or pastes a brand URL or Ad Library link and asks for ad ideas, a brand or ad style guide, or ads made with GPT Image: pull the brand's current Meta ads and website style, write a short ad style guide, come up with 5 static ads aimed at gaps in their current ads, and render them with GPT Image 2.5. Outside calls go through Monid. To track competitor ads, see ad-spy. For video ads, see ugc-video."
argument-hint: "<brand url> [ad library url or page id]"
---

# static-ads

Brand URL → Ad Library page → style guide → 5 ideas → GPT Image 2.5 → crop to 1080×1350 → `~/Downloads/<slug>-ads/`.

## Tools and money

Every outside call goes through `shared/monid.py` at the root of this repository (`<repo>` below) and is billed in US dollars to the Monid wallet. The key comes from a network secret for `api.monid.ai` or from `MONID_API_KEY`; never write it in a file. Tell the user the price and get a yes before a paid call. `monid.py estimate <provider> <endpoint> --query/--body '<json>'` prints it for free.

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

Use one line each: the visual, the headline (3–8 words, caps), the sub-line and the CTA. Aim each one at a pain their current ads don't cover. Show the user the list before generating unless they already said to make them.

## 4. Generate

Write one `clients/<slug>/ads/<n>-<name>.req.json` per ad:

```json
{
  "prompt": "<scene: layout, UI elements, exact headline/sub/CTA text> <style block>",
  "size": "1536x2048",
  "quality": "high",
  "images": ["<og:image url>"]
}
```

`images` takes 1 to 16 https links or local files (a path relative to the ads folder). Local files are uploaded for free.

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
python3 <skill-dir>/generate.py clients/<slug>/ads <slug>-ads --dry-run           # checks the requests, prints the price; free
python3 <skill-dir>/generate.py clients/<slug>/ads <slug>-ads --max-cost <dollars>  # about $0.09 an ad
```

`<skill-dir>` is the folder this SKILL.md is in.

`--dry-run` checks every request against the live schema and prints its price. It renders nothing and spends nothing. Tell the user the total, wait for a yes, then pass that amount as `--max-cost`.

The real run renders the ads in parallel. A bad request stops the batch before anything is paid; a run that fails prints `FAILED` and the rest finish. It center-crops each PNG to 1080×1350 and copies the files to `~/Downloads/<slug>-ads/`. It skips an ad that already has a PNG. `costs.jsonl` in the ads folder holds the real cost of each run.

## 5. Review

View every PNG at reduced size: `ffmpeg -i <png> -vf scale=900:-1 <scratchpad>/prev-<png>`. Check for:
- Misspelled text
- Made-up handles or URLs, such as a fake `@brand` or `shop.brand.ai`. Flag those to the user.
- A wordmark that doesn't match
- Copied customer logos
- The file is 1080×1350

Read the script output for `FAILED`. Run the same command again to render only those. To render a finished ad again, delete its `.png`; that is a new paid run, so ask first.

## Gotchas

- **Model:** the default is GPT Image 2.5 Sunburst, the precise one that keeps the reference and its text. `--model gpt-image-2` pins the older model at about three times the price; `--model gpt-image-2.5-flare` is the fast one.
- **Size:** both sides must be multiples of 16, so 1080×1350 cannot be asked for directly. Generate at `1536x2048` (3:4); `generate.py` crops it to the Meta 4:5 size with ffmpeg. Keep text away from the top and bottom 3%.
- **Interrupted run:** run the same command again. `<name>.run.json` remembers the run, so it is picked up and not paid twice.
- **Ad Library data:** the scrapecreators company endpoint returns no impressions or spend, so the sort order in the Ad Library URL is ignored.
- **Deliverables:** text-only answers when the user asks for just the text. Short md files, not HTML pages.
