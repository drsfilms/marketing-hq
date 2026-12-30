#!/usr/bin/env python3
"""AI story short: story.json -> voice -> word times -> character sheets -> stills -> clips -> music -> edit (edit.py).

Images and clips go through shared/media.py: membership credits first (Venice), Monid when they run out.
shared/models.json says which model each step uses (story.draft, story.sheet, story.still, story.clip); a
marketing-models.json in the short's folder, or above it, changes that. Voice, word times and music go through
shared/monid.py.

  make.py estimate <dir>                  live prices for everything that is still missing; free
  make.py sheets   <dir> --max-cost 1     character model sheets only (look at them before the full run)
  make.py drafts   <dir> --max-cost 1     one cheap still per shot in drafts/, to check the framing before the finals
  make.py run      <dir> --max-cost 10    everything; finished steps are cached, so a re-run only redoes what is missing
  make.py redo     <dir> s03 s07 --max-cost 12   delete those shots (still + clip) and make them again, then re-edit

--max-cost is the most this short may cost in total, in US dollars, with what it has cost already (costs.jsonl). The
script stops before a paid step that would go over it. Use the amount the person said yes to.
Option: --parallel N (shots at once, default 4)."""
import argparse, json, math, os, re, subprocess, sys, time, uuid
from concurrent.futures import ThreadPoolExecutor

SKILL = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.environ.get("MARKETING_SKILLS_SHARED") or os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(SKILL))), "shared"))
import media, monid  # the clients every skill shares: shared/ at the root of this repository
from media import Req

TTS = ("minimax", "/v1/t2a_v2")
STT = ("elevenlabs", "/v1/speech-to-text")
MUSIC = ("elevenlabs", "/v1/music")
ANY_URL = media.ANY_URL  # stands in for a file when only the price is asked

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


def still_req(st, shot, refs):
    chars = "; ".join(f"{k.upper()}: {st['characters'][k]}" for k in shot.get("ch", []))
    return Req("Vertical 9:16 frame from an animated short. " + (f"Characters (draw them exactly as on their model sheets): {chars}. " if chars else "")
               + shot["img"] + " Keep the lower third of the frame free of faces and hands (captions go there). " + STYLE, refs, "9:16")


def clip_req(mov, still, seconds):
    return Req(MOTION + mov, first_frame=still, seconds=seconds, sound=False)


def done(path, min_bytes=1000):
    return os.path.exists(path) and os.path.getsize(path) >= min_bytes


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


def missing(d, st, plan=None, only=None):
    """What is not done yet: ({step: [(media step, request)]}, US dollars on Monid for voice, word times and music, clip lengths).
    Before the voice exists the clip lengths are a guess from the word count; after that they are exact."""
    have = lambda *p: os.path.exists(os.path.join(d, *p))
    secs = plan[-1]["t1"] if plan else len(st["text"].split()) / 3.4 + 1
    n = len(st["shots"])
    clips = [p["clip"] for p in plan] if plan else [max(4, math.ceil(secs / n + 0.9))] * n
    todo = {"sheets": [("story.sheet", Req(refs=[ANY_URL] * 4, aspect="3:2")) for k in st["characters"] if not have("sheets", k + ".png")],
            "stills": [("story.still", Req(refs=[ANY_URL] * (len(s.get("ch", [])) + 2), aspect="9:16")) for k, s in enumerate(st["shots"])
                       if not have("stills", f"s{k+1:02d}.png")],
            "clips": [("story.clip", clip_req("", ANY_URL, clips[k])) for k in range(n) if not have("clips", f"s{k+1:02d}.mp4")]}
    other = {}
    if st.get("music") and not have("audio", "music.mp3"):
        other["music"] = monid.estimate(*MUSIC, body=music_body(st["music"], secs + 2))
    if not have("audio", "vo.wav"):
        other["voice"] = monid.estimate(*TTS, body=tts_body(st))
    if not have("audio", "words.json"):
        other["words"] = monid.estimate(*STT, body=stt_body(ANY_URL, secs))
    return todo, other, secs


def price(m, todo, guess):
    """Quote rows for the missing images and clips. A guessed clip length gets 20% on top, because real shots vary."""
    items = [i for part in todo.values() for i in part]
    return [(p, model, res, usd * (1.2 if guess and step == "story.clip" else 1)) for (step, _), (p, model, res, usd) in zip(items, m.quote(items))]


# ---------------------------------------------------------------- steps
def prefix(d):
    """A folder in the Monid file system unique to this short, saved in the folder so retries reuse it (folder names can repeat)."""
    f = os.path.join(d, ".storage-prefix")
    if not os.path.exists(f):
        open(f, "w").write(f"ai-story-shorts/{re.sub(r'[^a-z0-9-]+', '-', os.path.basename(d).lower())}-{uuid.uuid4().hex[:10]}")
    return open(f).read().strip()


def style(k):
    return os.path.join(SKILL, "style", k + ".jpg")


def make_sheets(d, st, m):
    os.makedirs(os.path.join(d, "sheets"), exist_ok=True)
    refs = [style(k) for k in ("night-street", "day-exterior", "interior-desk", "interior-shop")]

    def one(item):
        k, desc = item
        path = os.path.join(d, "sheets", k + ".png")
        p = (f"Character model sheet for an animated short. {desc}. Show the SAME character five times on a plain warm cream paper "
             f"background: full body front view, full body three-quarter view, and three head close-ups (neutral, sly grin, shocked "
             f"with mouth open). Consistent design in every view. A caricature, not a portrait from a real photo. {STYLE}")
        if not done(path):
            m.make("story.sheet", "sheet-" + k, path, Req(p, refs, "3:2"))
        return path
    with ThreadPoolExecutor(4) as ex:
        for r in ex.map(one, st["characters"].items()):
            log("sheet", os.path.relpath(r, d))


def shot_refs(d, shot):
    """The shot's character sheets (those that exist) and its style frames."""
    sheets = [os.path.join(d, "sheets", c + ".png") for c in shot.get("ch", [])]
    return [p for p in sheets if os.path.exists(p)] + [style(k) for k in STYLE_REFS[shot.get("st", "int")]]


def make_drafts(d, st, m, parallel):
    os.makedirs(os.path.join(d, "drafts"), exist_ok=True)
    todo = {f"s{k+1:02d}": still_req(st, s, shot_refs(d, s)) for k, s in enumerate(st["shots"]) if not done(os.path.join(d, "drafts", f"s{k+1:02d}.png"))}
    m.gate(m.quote([("story.draft", q) for q in todo.values()]), "draft stills")

    def one(item):
        k, q = item
        try:
            m.make("story.draft", "draft-" + k, os.path.join(d, "drafts", k + ".png"), q)
            return True
        except Exception as e:
            log(k, "FAILED", str(e)[:300])
            return False
    with ThreadPoolExecutor(parallel) as ex:
        ok = list(ex.map(one, todo.items()))
    if not all(ok):
        sys.exit("some drafts are missing: run the same command again")
    log(f"drafts in {os.path.join(d, 'drafts')} · cost of this short so far ${monid.spent(m.ledger):.2f}")


def run(d, st, a, m):
    A = lambda *p: os.path.join(d, *p)
    for sub in ("audio", "stills", "clips", "out"):
        os.makedirs(A(sub), exist_ok=True)
    slug = os.path.basename(os.path.abspath(d))
    pre = prefix(d)
    todo, other, _ = missing(d, st)
    m.gate(price(m, todo, guess=True), "the whole short", sum(other.values()))
    # 1 voice (MiniMax), pauses tightened to ~3.5 words a second
    if not os.path.exists(A("audio", "vo.wav")):
        monid.save_file(m.monid("voice", TTS, tts_body(st), 300), A("audio", "raw.mp3"), "audio", "audio_url", min_bytes=1000)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", A("audio", "raw.mp3"), "-af",
                        "silenceremove=start_periods=1:start_threshold=-40dB:stop_periods=-1:stop_duration=0.14:stop_threshold=-38dB:stop_silence=0.12,atempo=1.07",
                        "-ar", "48000", A("audio", "vo.wav")], check=True)
        log("voice done")
    vo_len = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", A("audio", "vo.wav")],
                                  capture_output=True, text=True).stdout)
    # 2 word times (ElevenLabs Scribe)
    if not os.path.exists(A("audio", "words.json")):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", A("audio", "vo.wav"), "-b:a", "160k", A("audio", "vo.mp3")], check=True)
        out = m.monid("words", STT, stt_body(monid.upload(A("audio", "vo.mp3"), f"{pre}/vo.mp3"), vo_len), 600)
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
    json.dump(dict(title=st["title"], end=end, shots=plan, sfx=st.get("sfx", [])), open(A("plan.json"), "w"), indent=1)
    log(f"{len(plan)} shots, {end}s, {sum(p['clip'] for p in plan)}s of video to render")
    todo, other, _ = missing(d, st, plan)
    m.gate(price(m, todo, guess=False), "stills, clips and music", sum(other.values()))
    # 3 character sheets (if missing)
    if todo["sheets"]:
        make_sheets(d, st, m)

    def music():
        mp3 = A("audio", "music.mp3")
        if os.path.exists(mp3) or not st.get("music"):
            return
        monid.save_file(m.monid("music", MUSIC, music_body(st["music"], end + 2), 900), mp3, "audio", min_bytes=1000)
        log("music done")

    def shot(p):
        png, mp4 = A("stills", p["id"] + ".png"), A("clips", p["id"] + ".mp4")
        if not done(png):
            m.make("story.still", "still-" + p["id"], png, still_req(st, p, shot_refs(d, p)))
        if not done(mp4, 10000):
            m.make("story.clip", "clip-" + p["id"], mp4, clip_req(p["mov"], png, p["clip"]), min_bytes=10000)
        return p["id"]

    def safe(p):
        try:
            return shot(p) + " ok"
        except Exception as e:
            return f"{p['id']} FAILED {str(e)[:300]}"

    with ThreadPoolExecutor(a.parallel + 1) as ex:
        fm = ex.submit(music)
        for r in ex.map(safe, plan):
            log(r)
        fm.result()
    lost = [p["id"] for p in plan if not os.path.exists(A("clips", p["id"] + ".mp4"))]
    if lost:
        sys.exit(f"missing clips {lost}: run the same command again (finished shots are kept)")
    subprocess.run([sys.executable, os.path.join(SKILL, "scripts", "edit.py"), d], check=True)
    log("DONE", A("out", slug + ".mp4"), f"· cost ${monid.spent(m.ledger):.2f}")


def estimate(d, st, m):
    todo, other, secs = missing(d, st)
    print(f"~{secs:.0f}s video, {len(st['shots'])} shots")
    guess = {"clips": 1.2}  # the clip lengths are a guess before the voice exists
    total, all_monid = sum(other.values()), sum(other.values())
    for part, items in todo.items():
        if items:
            rows = [(p, model, res, usd * guess.get(part, 1)) for p, model, res, usd in m.quote(items)]
            only = m.monid_only(items)
            total += sum(r[3] for r in rows)
            all_monid = None if only is None or all_monid is None else all_monid + only * guess.get(part, 1)
            print(f"  {part:7} {len(items):3}  {media.by_provider(rows)}")
    print("  on Monid: " + ", ".join(f"{k} ${v:.3f}" for k, v in other.items()))
    drafts = m.quote([("story.draft", Req(refs=[ANY_URL] * 3, aspect="9:16"))])[0]
    spent = monid.spent(m.ledger)
    print(f"total ~ ${total:.2f}" + (f" (+ ${spent:.2f} already spent)" if spent else "")
          + (f" · ${all_monid:.2f} if everything ran on Monid" if all_monid is not None else ""))
    print(f"optional draft stills: ${drafts[3]:.3f} each ({drafts[1]} on {drafts[0]})")
    print(f"Monid wallet: ${monid.balance():.2f}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["estimate", "sheets", "drafts", "run", "redo"])
    ap.add_argument("dir")
    ap.add_argument("shots", nargs="*")
    ap.add_argument("--max-cost", type=float, help="most this short may cost in total, US dollars (what the person said yes to)")
    ap.add_argument("--parallel", type=int, default=4)
    a = ap.parse_args()
    d = os.path.abspath(a.dir)
    st = load_story(d)
    m = media.Media(d, a.max_cost, log)
    if a.cmd == "estimate":
        return estimate(d, st, m)
    preflight()
    if a.cmd == "sheets":
        m.gate(m.quote(missing(d, st)[0]["sheets"]), "character sheets")
        return make_sheets(d, st, m)
    if a.cmd == "drafts":
        return make_drafts(d, st, m, a.parallel)
    if a.cmd == "redo":
        if a.max_cost is None:  # before anything is deleted
            one = m.quote([("story.still", Req(refs=[ANY_URL] * 3, aspect="9:16")), ("story.clip", clip_req("", ANY_URL, 4))])
            sys.exit(f"redo of {len(a.shots)} shots: ask the person, then add --max-cost <total dollars> "
                     f"(${monid.spent(m.ledger):.2f} spent so far, about ${sum(r[3] for r in one):.2f} a shot).")
        for s in a.shots:
            for f in (f"stills/{s}.png", f"clips/{s}.mp4"):
                if os.path.exists(os.path.join(d, f)):
                    os.remove(os.path.join(d, f))
            m.forget("still-" + s)
            m.forget("clip-" + s)
    run(d, st, a, m)


if __name__ == "__main__":
    try:
        main()
    except monid.MonidError as e:
        sys.exit(str(e))
