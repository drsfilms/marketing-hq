#!/usr/bin/env python3
"""AI story short: story.json -> voice -> word times -> character sheets -> stills (GPT Image 2.5) -> clips (Seedance 2.5)
-> music -> edit (edit.py). Every outside call goes through shared/monid.py and is billed in US dollars to the Monid wallet.

  make.py estimate <dir>                  live prices from Monid for everything that is still missing; free
  make.py sheets   <dir> --max-cost 1     character model sheets only (look at them before the full run)
  make.py run      <dir> --max-cost 10    everything; finished steps are cached, so a re-run only redoes what is missing
  make.py redo     <dir> s03 s07 --max-cost 12   delete those shots (still + clip) and make them again, then re-edit

--max-cost is the most this short may cost in total, in US dollars, with what it has cost already (costs.jsonl). The
script stops before a paid step that would go over it. Use the amount the person said yes to.
Options: --res 480p|720p (default 480p), --model seedance-2.5|seedance-2.5-flash (flash costs about a third less),
         --quality low|medium|high (stills and sheets, default high), --parallel N (shots at once, default 4)."""
import argparse, functools, json, math, os, re, subprocess, sys, time, uuid
from concurrent.futures import ThreadPoolExecutor

SKILL = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.environ.get("MARKETING_SKILLS_SHARED") or os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(SKILL))), "shared"))
import monid  # the one client for every skill: shared/monid.py at the root of this repository

IMG = ("openai", "/v1/image/gpt-image-2.5-flare-edit")
TTS = ("minimax", "/v1/t2a_v2")
STT = ("elevenlabs", "/v1/speech-to-text")
MUSIC = ("elevenlabs", "/v1/music")
STILL_SIZE, SHEET_SIZE = "864x1536", "2016x1344"  # 9:16 and 3:2; both sides must be multiples of 16
ANY_URL = "https://sfs.monid.ai/estimate.png"      # stands in for a reference file when only the price is asked

STYLE = ("Match the rendering style of the style reference images: a modern adult-animation look like a hand-inked cartoon cel. "
         "Thin warm sepia-black ink outlines with a slight hand wobble, flat colour fills with hard-edged two-tone shading, "
         "salmon / hot-pink skin on every character, cobalt and periwinkle blues, cream, gold and red accents, "
         "short tick-mark texture for hair, stubble, pores, fabric weave and wood grain, rich patterned cloth, "
         "warm cinematic light with soft bloom and a light film grain, painterly atmospheric backgrounds with depth. "
         "Caricature proportions: big lumpy heads, small features crowded in the middle, small hooded eyes with lilac whites. "
         "Use the style reference images ONLY for drawing style, palette, texture and lighting; never copy a person, face, clothing, "
         "vehicle, setting or text from them. If a character model sheet is given, draw that character exactly as on the sheet. "
         "Absolutely no text, no captions, no subtitles, no letters, no logos, no signs with words, no watermark.")
MOTION = ("2D hand-drawn cartoon animation. Keep the exact art style, colours, ink line work and character designs of the first frame. "
          "Snappy, expressive cartoon acting with quick poses and overshoot. No text, no captions, no new characters. ")
STYLE_REFS = {"ext": ["day-exterior", "night-street"], "int": ["interior-desk", "interior-shop"], "night": ["night-street", "interior-shop"]}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def preflight():
    """Stop before any paid call if a local tool is missing."""
    miss = [t for t in ("ffmpeg", "ffprobe") if subprocess.run(["which", t], capture_output=True).returncode]
    if subprocess.run([sys.executable, "-c", "import numpy, PIL"], capture_output=True).returncode:
        miss.append(f"numpy + pillow for {sys.executable} (pip3 install numpy pillow)")
    if miss:
        sys.exit("Missing: " + ", ".join(miss))


# ---------------------------------------------------------------- requests (the estimate and the real run use the same ones)
def tts_body(st):
    return {"model": "speech-02-hd", "text": st["text"],
            "voice_setting": {"voice_id": st.get("voice", "Deep_Voice_Man"), "speed": st.get("voice_speed", 1.12), "vol": 1, "pitch": 0}}


def stt_body(url, seconds):
    # expected_duration_minutes only sizes the hold; without it Monid holds the price of an hour
    return {"audio_url": url, "language_code": "en", "timestamps_granularity": "word", "tag_audio_events": False,
            "expected_duration_minutes": round(seconds / 60 + 0.1, 2)}


def music_body(prompt, seconds):
    return {"prompt": prompt, "music_length_ms": int(seconds * 1000), "force_instrumental": True}


def image_body(prompt, refs, size, quality):
    return {"prompt": prompt, "images": refs, "size": size, "quality": quality}


def video_body(prompt, first_frame_url, seconds, res):
    # a first frame needs the adaptive ratio (the still's own 9:16); 9:16 is refused
    return {"content": [{"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": first_frame_url}, "role": "first_frame"}],
            "resolution": res, "ratio": "adaptive", "duration": seconds, "generate_audio": False, "watermark": False,
            "output_format": "mp4"}


def seedance(a):
    return "bytedance", "/v1/video/" + a.model


@functools.lru_cache(None)
def clip_price(model, seconds, res):
    return monid.estimate("bytedance", "/v1/video/" + model, body=video_body(MOTION, ANY_URL, seconds, res))


@functools.lru_cache(None)
def image_price(n_refs, size, quality):
    return monid.estimate(*IMG, body=image_body(STYLE * 2, [ANY_URL] * n_refs, size, quality))


def call(d, name, target, body, timeout=900):
    """One paid run. Its state file lets a re-run pick up a run that was still going; its real cost goes in costs.jsonl."""
    os.makedirs(os.path.join(d, ".runs"), exist_ok=True)
    cap = round(monid.estimate(*target, body=body) * 1.2 + 0.001, 4)
    return monid.run(*target, body=body, max_cost=cap, timeout=timeout, attempts=5, log=lambda m: log(name, m),
                     state=os.path.join(d, ".runs", name + ".json"), ledger=os.path.join(d, "costs.jsonl"))


def image(d, name, path, prompt, refs, size, quality):
    if not os.path.exists(path):
        monid.save_file(call(d, name, IMG, image_body(prompt, refs, size, quality), 600), path, "image", min_bytes=1000)
    return path


def video(d, name, path, first_frame_url, prompt, seconds, a):
    if not (os.path.exists(path) and os.path.getsize(path) > 10000):
        monid.save_file(call(d, name, seedance(a), video_body(prompt, first_frame_url, seconds, a.res), 1800), path, "video_url",
                        min_bytes=10000)
    return path


# ---------------------------------------------------------------- story + timing
def load_story(d):
    st = json.load(open(os.path.join(d, "story.json")))
    for k in ("title", "text", "characters", "shots"):
        if k not in st:
            sys.exit(f"story.json needs '{k}'")
    for i, s in enumerate(st["shots"]):
        for c in s.get("ch", []):
            if c not in st["characters"]:
                sys.exit(f"shot {i+1}: unknown character '{c}'")
        if s.get("st", "int") not in STYLE_REFS:
            sys.exit(f"shot {i+1}: st must be one of {list(STYLE_REFS)}")
    return st


def norm(w):
    return re.sub(r"[^a-z0-9']", "", w.lower().replace("’", "'"))


def anchor_times(words, shots):
    """Each shot starts on its 'at' words, searched in order. The first shot always starts at 0."""
    toks = [norm(w["word"]) for w in words]
    starts, pos = [], 0
    for k, s in enumerate(shots):
        if k == 0:
            starts.append(0)
            continue
        want = [norm(x) for x in s["at"].split()]
        found = next((i for i in range(pos, len(toks)) if toks[i:i + len(want)] == want), None)
        if found is None:  # stop before any paid clip: a guessed start would shift this shot and the ones after it
            heard = " ".join(toks[pos:pos + 12])
            raise RuntimeError(f"shot {k+1}: words '{s['at']}' not found after word {pos} (next words heard: '{heard}'). "
                               "Change 'at' to words from audio/words.json (numbers come back as digits) and run again.")
        starts.append(found)
        pos = found + 1
    return [0.0 if k == 0 else max(0.0, words[i]["start"] - 0.06) for k, i in enumerate(starts)]


def segments(out):
    """Scribe's word list -> the {segments: [{words: [{word, start, end}]}]} shape that the edit reads."""
    raw = out.get("words") or next((t["words"] for t in out.get("transcripts") or [] if t.get("words")), None)
    words = []
    for w in raw or []:
        t = (w.get("text") or "").strip()
        if not t or w.get("type", "word") != "word" or w.get("start") is None:
            continue
        if words and not norm(t):
            words[-1]["word"] += t  # punctuation on its own belongs to the word before it
        else:
            words.append({"word": t, "start": w["start"], "end": w.get("end")})
    if not words:
        raise monid.MonidError(f"no word times in the transcript (keys: {list(out)})")
    return {"segments": [{"words": words}]}


def missing_cost(d, st, a, plan=None):
    """US dollars for each step that is not done yet, at Monid's live prices. Before the voice exists the clip lengths
    are a guess from the word count (+20%, because real shots vary); after that they are exact."""
    have = lambda *p: os.path.exists(os.path.join(d, *p))
    secs = plan[-1]["t1"] if plan else len(st["text"].split()) / 3.4 + 1
    n = len(st["shots"])
    clips = [p["clip"] for p in plan] if plan else [max(4, math.ceil(secs / n + 0.9))] * n
    todo = [k for k in range(n) if not have("clips", f"s{k+1:02d}.mp4")]
    c = dict(clips=sum(clip_price(a.model, clips[k], a.res) for k in todo) * (1 if plan else 1.2),
             stills=sum(image_price(len(s.get("ch", [])) + 2, STILL_SIZE, a.quality) for k, s in enumerate(st["shots"])
                        if not have("stills", f"s{k+1:02d}.png")),
             sheets=sum(image_price(4, SHEET_SIZE, a.quality) for k in st["characters"] if not have("sheets", k + ".png")))
    if st.get("music") and not have("audio", "music.mp3"):
        c["music"] = monid.estimate(*MUSIC, body=music_body(st["music"], secs + 2))
    if not have("audio", "vo.wav"):
        c["voice"] = monid.estimate(*TTS, body=tts_body(st))
    if not have("audio", "words.json"):
        c["words"] = monid.estimate(*STT, body=stt_body(ANY_URL, secs))
    return secs, sum(clips[k] for k in todo), c


def gate(d, a, cost, what):
    """Stop before spending if this short would end above --max-cost, or the wallet cannot pay for it."""
    done = monid.spent(os.path.join(d, "costs.jsonl"))
    if a.max_cost is None:
        sys.exit(f"{what}: about ${cost:.2f} more (${done:.2f} spent so far). Ask the person, then run again with --max-cost <total dollars>.")
    if done + cost > a.max_cost:
        sys.exit(f"Stopped before {what}: ${done:.2f} spent + about ${cost:.2f} to go is over --max-cost ${a.max_cost:.2f}. "
                 "Nothing more was charged. Ask the person before you raise it.")
    left = monid.balance()
    if cost > left:
        sys.exit(f"Stopped before {what}: about ${cost:.2f} to go, but the Monid wallet has ${left:.2f}. Top up at https://app.monid.ai/wallet")
    log(f"{what}: ${done:.2f} spent, about ${cost:.2f} to go, limit ${a.max_cost:.2f}")


# ---------------------------------------------------------------- steps
def prefix(d):
    """A folder in the Monid file system unique to this short, saved in the folder so retries reuse it (folder names can repeat)."""
    f = os.path.join(d, ".storage-prefix")
    if not os.path.exists(f):
        open(f, "w").write(f"ai-story-shorts/{re.sub(r'[^a-z0-9-]+', '-', os.path.basename(d).lower())}-{uuid.uuid4().hex[:10]}")
    return open(f).read().strip()


def refs_for(d, st):
    """Fresh links for style frames and character sheets."""
    u = {}
    for k in sorted({x for v in STYLE_REFS.values() for x in v}):
        u[k] = monid.upload(os.path.join(SKILL, "style", k + ".jpg"), f"ai-story-shorts/style/{k}.jpg")
    for k in st["characters"]:
        p = os.path.join(d, "sheets", k + ".png")
        if os.path.exists(p):
            u["char:" + k] = monid.upload(p, f"{prefix(d)}/sheets/{k}.png")
    return u


def make_sheets(d, st, a):
    os.makedirs(os.path.join(d, "sheets"), exist_ok=True)
    u = refs_for(d, st)
    refs = [u[k] for k in ("night-street", "day-exterior", "interior-desk", "interior-shop")]

    def one(item):
        k, desc = item
        p = (f"Character model sheet for an animated short. {desc}. Show the SAME character five times on a plain warm cream paper "
             f"background: full body front view, full body three-quarter view, and three head close-ups (neutral, sly grin, shocked "
             f"with mouth open). Consistent design in every view. A caricature, not a portrait from a real photo. {STYLE}")
        return image(d, "sheet-" + k, os.path.join(d, "sheets", k + ".png"), p, refs, SHEET_SIZE, a.quality)
    with ThreadPoolExecutor(4) as ex:
        for r in ex.map(one, st["characters"].items()):
            log("sheet", os.path.relpath(r, d))


def run(d, st, a):
    A = lambda *p: os.path.join(d, *p)
    for sub in ("audio", "stills", "clips", "out"):
        os.makedirs(A(sub), exist_ok=True)
    slug = os.path.basename(os.path.abspath(d))
    pre = prefix(d)
    gate(d, a, sum(missing_cost(d, st, a)[2].values()), "the whole short")
    # 1 voice (MiniMax), pauses tightened to ~3.5 words a second
    if not os.path.exists(A("audio", "vo.wav")):
        monid.save_file(call(d, "voice", TTS, tts_body(st), 300), A("audio", "raw.mp3"), "audio", "audio_url", min_bytes=1000)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", A("audio", "raw.mp3"), "-af",
                        "silenceremove=start_periods=1:start_threshold=-40dB:stop_periods=-1:stop_duration=0.14:stop_threshold=-38dB:stop_silence=0.12,atempo=1.07",
                        "-ar", "48000", A("audio", "vo.wav")], check=True)
        log("voice done")
    vo_len = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", A("audio", "vo.wav")],
                                  capture_output=True, text=True).stdout)
    # 2 word times (ElevenLabs Scribe)
    if not os.path.exists(A("audio", "words.json")):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", A("audio", "vo.wav"), "-b:a", "160k", A("audio", "vo.mp3")], check=True)
        out = call(d, "words", STT, stt_body(monid.upload(A("audio", "vo.mp3"), f"{pre}/vo.mp3"), vo_len), 600)
        json.dump(segments(out), open(A("audio", "words.json"), "w"), indent=1)
        log("word times done")
    words = [w for s in json.load(open(A("audio", "words.json")))["segments"] for w in s["words"] if "start" in w]
    end = round(vo_len + 0.9, 2)
    t = anchor_times(words, st["shots"])
    plan = []
    for k, s in enumerate(st["shots"]):
        t0, t1 = t[k], (t[k + 1] if k + 1 < len(t) else end)
        plan.append(dict(id=f"s{k+1:02d}", t0=round(t0, 3), t1=round(t1, 3), clip=max(4, min(10, math.ceil(t1 - t0 + 0.9))),
                         ch=s.get("ch", []), st=s.get("st", "int"), at=s["at"], img=s["img"], mov=s["mov"]))
    json.dump(dict(title=st["title"], end=end, shots=plan, sfx=st.get("sfx", []), res=a.res), open(A("plan.json"), "w"), indent=1)
    log(f"{len(plan)} shots, {end}s, {sum(p['clip'] for p in plan)}s of video to render at {a.res}")
    gate(d, a, sum(missing_cost(d, st, a, plan)[2].values()), "stills, clips and music")
    # 3 character sheets (if missing), then fresh links
    if any(not os.path.exists(A("sheets", k + ".png")) for k in st["characters"]):
        make_sheets(d, st, a)
    u = refs_for(d, st)

    def music():
        mp3 = A("audio", "music.mp3")
        if os.path.exists(mp3) or not st.get("music"):
            return
        monid.save_file(call(d, "music", MUSIC, music_body(st["music"], end + 2), 900), mp3, "audio", min_bytes=1000)
        log("music done")

    def shot(p):
        png = A("stills", p["id"] + ".png")
        chars = "; ".join(f"{k.upper()}: {st['characters'][k]}" for k in p["ch"])
        prompt = ("Vertical 9:16 frame from an animated short. " + (f"Characters (draw them exactly as on their model sheets): {chars}. " if chars else "")
                  + p["img"] + " Keep the lower third of the frame free of faces and hands (captions go there). " + STYLE)
        refs = [u["char:" + c] for c in p["ch"]] + [u[k] for k in STYLE_REFS[p["st"]]]
        image(d, "still-" + p["id"], png, prompt, refs, STILL_SIZE, a.quality)
        ff = monid.upload(png, f"{pre}/stills/{p['id']}.png")
        video(d, "clip-" + p["id"], A("clips", p["id"] + ".mp4"), ff, MOTION + p["mov"], p["clip"], a)
        return p["id"]

    def safe(p):
        try:
            return shot(p) + " ok"
        except Exception as e:
            return f"{p['id']} FAILED {str(e)[:200]}"

    with ThreadPoolExecutor(a.parallel + 1) as ex:
        fm = ex.submit(music)
        for r in ex.map(safe, plan):
            log(r)
        fm.result()
    missing = [p["id"] for p in plan if not os.path.exists(A("clips", p["id"] + ".mp4"))]
    if missing:
        sys.exit(f"missing clips {missing}: run the same command again (finished shots are kept)")
    subprocess.run([sys.executable, os.path.join(SKILL, "scripts", "edit.py"), d], check=True)
    log("DONE", A("out", slug + ".mp4"), f"· cost ${monid.spent(A('costs.jsonl')):.2f}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["estimate", "sheets", "run", "redo"])
    ap.add_argument("dir")
    ap.add_argument("shots", nargs="*")
    ap.add_argument("--max-cost", type=float, help="most this short may cost in total, US dollars (what the person said yes to)")
    ap.add_argument("--res", default="480p", choices=["480p", "720p"])
    ap.add_argument("--model", default="seedance-2.5", choices=["seedance-2.5", "seedance-2.5-flash"])
    ap.add_argument("--quality", default="high", choices=["low", "medium", "high"])
    ap.add_argument("--parallel", type=int, default=4)
    a = ap.parse_args()
    d = os.path.abspath(a.dir)
    st = load_story(d)
    if a.cmd == "estimate":
        secs, clip_s, c = missing_cost(d, st, a)
        done = monid.spent(os.path.join(d, "costs.jsonl"))
        print(f"~{secs:.0f}s video, {len(st['shots'])} shots, ~{clip_s}s of {a.model} at {a.res} to render")
        print("US dollars:", {k: round(v, 3) for k, v in c.items()}, f"total ~ ${sum(c.values()):.2f}" + (f" (+ ${done:.2f} already spent)" if done else ""))
        print(f"Monid wallet: ${monid.balance():.2f}")
        return
    preflight()
    if a.cmd == "sheets":
        gate(d, a, missing_cost(d, st, a)[2]["sheets"], "character sheets")
        make_sheets(d, st, a)
        return
    if a.cmd == "redo":
        if a.max_cost is None:  # before anything is deleted
            sys.exit(f"redo of {len(a.shots)} shots: ask the person, then add --max-cost <total dollars> "
                     f"(${monid.spent(os.path.join(d, 'costs.jsonl')):.2f} spent so far, about $0.60 a shot at 480p).")
        for s in a.shots:
            for f in (f"stills/{s}.png", f"clips/{s}.mp4", f".runs/still-{s}.json", f".runs/clip-{s}.json"):
                if os.path.exists(os.path.join(d, f)):
                    os.remove(os.path.join(d, f))
    try:
        run(d, st, a)
    except monid.MonidError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
