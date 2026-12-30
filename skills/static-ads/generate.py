#!/usr/bin/env python3
"""Render every <name>.req.json in a folder, crop to Meta's 4:5 size, copy to ~/Downloads/<folder>/.

  generate.py <ads-dir> [downloads-folder] --dry-run        checks every request and prints the live price; free
  generate.py <ads-dir> [downloads-folder] --draft --max-cost 0.3   cheap drafts, <name>.draft.png
  generate.py <ads-dir> [downloads-folder] --max-cost 0.9   the finals; the amount the person said yes to

Request file: {"prompt": "...", "images": ["https://...", "logo.png"]}   (images: 0 to 10 links or local files)
Writes a 1080x1350 <name>.png next to each request, and costs.jsonl (the cost of each image). An ad that already has a
.png is skipped. Delete the .png to render that ad again. --max-cost is the total for this folder, drafts included.

Every image goes through shared/media.py: membership credits first (Venice), Monid when they run out. The models are the
steps ad.draft and ad.final in shared/models.json; a marketing-models.json in the ads folder, or above it, changes them.
"""
import argparse, json, os, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, os.environ.get("MARKETING_SKILLS_SHARED") or str(HERE.parents[1] / "shared"))
import media, monid  # the clients every skill shares: shared/ at the root of this repository

W, H = 1080, 1350
ASPECT = "3:4"  # every model has it; 4:5 is not on Seedream. crop() takes the last 6% off the height


def load(d, k):
    """The request in <k>.req.json, or a ValueError that says what is wrong with it."""
    req = json.loads((d / f"{k}.req.json").read_text())
    if not isinstance(req.get("prompt"), str) or not req["prompt"].strip():
        raise ValueError('"prompt" is missing')
    images = req.get("images", [])
    if len(images) > 10:
        raise ValueError(f"{len(images)} images: 10 is the most every model takes")
    files = []
    for i in images:
        if not i.startswith("https://") and not (d / i).is_file():
            raise ValueError(f"image not found: {i} (use an https link, or a path relative to {d})")
        files.append(i if i.startswith("https://") else str((d / i).resolve()))
    return media.Req(req["prompt"], files, ASPECT)


def crop(png):
    """Center-crop to 1080x1350. Writes a new file first, so a failed crop never leaves a half-written PNG."""
    tmp = png.with_name(png.name + ".crop.png")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(png), "-frames:v", "1", "-vf",
                    f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=lanczos,crop={W}:{H}", str(tmp)], check=True)
    os.replace(tmp, png)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("dir", help="folder with the *.req.json files")
    ap.add_argument("downloads", nargs="?", help="folder name to copy the PNGs to in ~/Downloads")
    ap.add_argument("--dry-run", action="store_true", help="check the requests and print the price; no spend")
    ap.add_argument("--draft", action="store_true", help="cheap drafts (step ad.draft) instead of the finals")
    ap.add_argument("--max-cost", type=float, help="most this folder may cost in total, US dollars")
    a = ap.parse_args()
    d = Path(a.dir)
    step, ext = ("ad.draft", ".draft.png") if a.draft else ("ad.final", ".png")
    names = sorted(p.name[:-len(".req.json")] for p in d.glob("*.req.json"))
    if not names:
        sys.exit(f"No *.req.json in {d}")
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg is missing: brew install ffmpeg")
    m = media.Media(str(d), a.max_cost)

    # Check and price every missing ad first, so a bad request stops the batch before anything is paid.
    todo, bad = {}, False
    for k in names:
        if (d / (k + ext)).exists():
            print(f"{k}: exists, skip")
            continue
        try:
            todo[k] = load(d, k)
        except ValueError as e:
            bad = True
            print(f"{k}: BAD REQUEST: {e}")
    rows = m.quote([(step, q) for q in todo.values()])
    for (k, q), (p, model, res, usd) in zip(todo.items(), rows):
        print(f"{k}: {model} {res} on {p}, {len(q.prompt)} chars, {len(q.refs)} refs, about ${usd:.3f}")
    print(f"{len(todo)} to render: about ${sum(r[3] for r in rows):.2f}: {media.by_provider(rows)}")
    if a.dry_run or bad:
        sys.exit(1 if bad else 0)
    if todo:
        m.gate(rows, "the ads")

    def render(k):
        try:
            raw = d / f"{k}.raw"  # becomes the .png only when it is cropped: a .png on disk always means done
            m.make(step, k + ext, str(raw), todo[k])
            crop(raw)
            raw.rename(d / (k + ext))
            print(f"{k}: done")
            return True
        except (monid.MonidError, subprocess.CalledProcessError, OSError) as e:
            print(f"{k}: FAILED: {e}")
            return False

    with ThreadPoolExecutor(6) as ex:
        ok = list(ex.map(render, todo))
    if a.downloads:
        dst = Path.home() / "Downloads" / a.downloads
        dst.mkdir(parents=True, exist_ok=True)
        for k in names:
            if (d / (k + ext)).exists():
                shutil.copy(d / (k + ext), dst)
        print(f"copied to {dst}")
    print(f"cost of this folder so far: ${monid.spent(m.ledger):.2f}")
    sys.exit(0 if all(ok) else 1)


if __name__ == "__main__":
    try:
        main()
    except monid.MonidError as e:
        sys.exit(str(e))
