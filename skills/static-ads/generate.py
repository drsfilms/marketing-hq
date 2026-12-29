#!/usr/bin/env python3
"""Render every <name>.req.json in a folder with GPT Image, crop to Meta's 4:5 size, copy to ~/Downloads/<folder>/.

  generate.py <ads-dir> [downloads-folder] --dry-run        checks every request and prints the live price; free
  generate.py <ads-dir> [downloads-folder] --max-cost 0.6   renders what is missing; the amount the person said yes to

Request file (the endpoint's own input): {"prompt": "...", "size": "1536x2048", "quality": "high", "images": ["https://..."]}
An entry in "images" can also be a local file (a logo, a product photo): it is uploaded first (free).
Writes a 1080x1350 <name>.png next to each request, <name>.res.json, and costs.jsonl (the real cost of each run).
An ad that already has a .png is skipped. Delete the .png to render that ad again.
Every outside call goes through shared/monid.py.
"""
import argparse, json, os, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, os.environ.get("MARKETING_SKILLS_SHARED") or str(HERE.parents[1] / "shared"))
import monid  # the one client for every skill: shared/monid.py at the root of this repository

MODELS = ("gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2")
W, H = 1080, 1350
ANY_URL = "https://sfs.monid.ai/estimate.png"  # stands in for a local file when only the price is asked


def is_url(s):
    return s.startswith("https://")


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
    ap.add_argument("--max-cost", type=float, help="most this batch may cost, US dollars")
    ap.add_argument("--model", choices=MODELS, default=MODELS[0])
    a = ap.parse_args()
    d = Path(a.dir)
    target = ("openai", f"/v1/image/{a.model}-edit")
    names = sorted(p.name[:-len(".req.json")] for p in d.glob("*.req.json"))
    if not names:
        sys.exit(f"No *.req.json in {d}")
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg is missing: brew install ffmpeg")

    # Price and check every missing ad first, so a bad request stops the batch before anything is paid.
    todo, bad = {}, False
    for k in names:
        if (d / f"{k}.png").exists():
            print(f"{k}: exists, skip")
            continue
        try:
            req = json.loads((d / f"{k}.req.json").read_text())
            for i in req.get("images", []):
                if not is_url(i) and not (d / i).is_file():
                    raise ValueError(f"image not found: {i} (use an https link, or a path relative to {d})")
            todo[k] = monid.estimate(*target, body={**req, "images": [i if is_url(i) else ANY_URL for i in req.get("images", [])]})
            print(f"{k}: {req['size']} {req['quality']}, {len(req['prompt'])} chars, {len(req['images'])} refs, about ${todo[k]:.3f}")
        except (ValueError, monid.MonidError) as e:
            bad = True
            print(f"{k}: BAD REQUEST: {e}")
    total = sum(todo.values())
    print(f"{len(todo)} to render with {a.model}: about ${total:.2f} · wallet ${monid.balance():.2f}")
    if a.dry_run or bad:
        sys.exit(1 if bad else 0)
    if todo and a.max_cost is None:
        sys.exit("Tell the person this price. After a yes, add --max-cost <dollars>.")
    if todo and total > a.max_cost:
        sys.exit(f"Stopped: about ${total:.2f} is over --max-cost ${a.max_cost:.2f}. Nothing was charged.")
    if total > monid.balance():
        sys.exit("Stopped: the Monid wallet cannot pay for this. Top up at https://app.monid.ai/wallet")

    def render(k):
        try:
            req = json.loads((d / f"{k}.req.json").read_text())
            req["images"] = [i if is_url(i) else monid.upload(str(d / i), f"static-ads/{d.resolve().parent.name}/{Path(i).name}")
                             for i in req["images"]]
            res = monid.run(*target, body=req, max_cost=round(todo[k] * 1.2 + 0.001, 4), timeout=900, attempts=3,
                            state=str(d / f"{k}.run.json"), ledger=str(d / "costs.jsonl"), log=lambda m: print(f"{k}: {m}"))
            (d / f"{k}.res.json").write_text(json.dumps(res, indent=1))
            raw = d / f"{k}.raw"  # becomes the .png only when it is cropped: a .png on disk always means done
            monid.save_file(res, str(raw), "image", min_bytes=1000)
            crop(raw)
            raw.rename(d / f"{k}.png")
            (d / f"{k}.run.json").unlink(missing_ok=True)  # done: deleting the .png later means a new render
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
            if (d / f"{k}.png").exists():
                shutil.copy(d / f"{k}.png", dst)
        print(f"copied to {dst}")
    print(f"cost of this folder so far: ${monid.spent(str(d / 'costs.jsonl')):.2f}")
    sys.exit(0 if all(ok) else 1)


if __name__ == "__main__":
    try:
        main()
    except monid.MonidError as e:
        sys.exit(str(e))
