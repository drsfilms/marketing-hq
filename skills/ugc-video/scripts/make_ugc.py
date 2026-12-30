#!/usr/bin/env python3
"""Script in, finished UGC talking-head ad out (1080x1920 MP4).

  0 preflight      ffmpeg, whisper-cli + model
  1 script         quotes removed, numbers spelled out, word count
  2 MP3            Fish Audio TTS with a clone of the avatar's voice-ref.mp3 (cloned once, free, on the first run)
  3 fit            pause trim + atempo to <= 29.0 s (cap 1.10x), local ffmpeg
  4 render         the video model with @Image1 avatar + @Audio1 MP3, bundled prompt, no pronunciation hints
  5 check          local whisper on the render and the MP3, compared with the script
  6 fix            wrong words spliced from the MP3, stutters cut as jump cuts, each one re-checked
  7 upscale        resize-grain.sh to 1080x1920

Never re-renders on its own. Words it can't fix are listed with their time; --rerender makes a new take
with the same MP3, and only after the person says yes.

Usage:
  make_ugc.py --script script.txt --dry-run          # length, cost, prompt; no spend
  make_ugc.py --script script.txt --max-cost 4       # full run; the dollar limit the person said yes to
  make_ugc.py --script script.txt --slug my-ad --rerender --max-cost 8   # new take, same MP3 (ask first)
  make_ugc.py --clone-voice                          # clone the avatar's voice-ref.mp3 again (free)

The render goes through shared/media.py: membership credits first (Venice), Monid when they run out. Its model is the
step ugc.clip in shared/models.json (Muse Video 2, then Seedance 2.5); a marketing-models.json in the output folder, or
above it, changes that. The voice goes through shared/monid.py. --max-cost is the total for this video, with what it has
cost already.
Output: ./ugc-videos/<slug>/<slug>.mp4 + raw.mp4, fixed.mp4, voice.mp3, script*.txt, check.json, prompt.txt,
costs.jsonl (cost of each run)
"""
import argparse, json, math, os, re, shutil, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILL = HERE.parent
sys.path.insert(0, str(HERE))
from spoken import speakable
sys.path.insert(0, os.environ.get("MARKETING_SKILLS_SHARED") or str(SKILL.parents[1] / "shared"))
import media, monid  # the clients every skill shares: shared/ at the root of this repository

AVATARS = SKILL / "avatars"
PROMPT = SKILL / "prompts" / "talking-head.txt"
RESIZE = HERE / "resize-grain.sh"
DEFAULT_AVATAR = "latina-kitchen"
VOICES = Path.home() / ".config" / "marketing-skills" / "voices.json"  # cloned voice ids; they belong to one Monid workspace
MODEL = os.path.expanduser(os.environ.get("WHISPER_MODEL", "~/whisper-models/ggml-small.bin"))

CLONE = ("fishaudio", "/voices/clone")
TTS = ("fishaudio", "/text-to-speech")
TARGET, MAX_TEMPO = 29.0, 1.10
WORDS_PER_SEC = 3.6           # measured on 6 scripts with the earlier MiniMax clone; check it again on the first Fish Audio reads


def log(msg):
    print(msg, flush=True)


def sh(cmd, check=True):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(map(str, cmd[:4]))} failed:\n{(r.stderr or r.stdout).strip()[-800:]}")
    return r


def dur(p):
    return float(sh(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p]).stdout)


# ---------- 0 preflight ----------

def missing_tools(need_whisper):
    missing = []
    for tool, fix in (("ffmpeg", "brew install ffmpeg"), ("ffprobe", "brew install ffmpeg")):
        if not shutil.which(tool):
            missing.append(f"  {tool}: {fix}")
    if need_whisper:
        if not shutil.which("whisper-cli"):
            missing.append("  whisper-cli: brew install whisper-cpp")
        if not Path(MODEL).is_file():
            missing.append(f"  whisper model {MODEL}: mkdir -p ~/whisper-models && curl -L -o ~/whisper-models/ggml-small.bin "
                           "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin")
    return missing


def tts_body(text, voice_id):
    return {"text": text, "model": "s3-pro", "voice_id": voice_id, "prosody": {"speed": 1}}


def clip(prompt, image, audio, seconds):
    """The avatar and the MP3 go in as references: a first frame would pin the still as frame one. There is no
    negative_prompt: the "no text overlays, no halo, ..." lines are in prompts/talking-head.txt."""
    return "ugc.clip", media.Req(prompt, [image], "9:16", audio=audio, seconds=seconds)


def slugify(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:40]


def load_avatar(name):
    d = AVATARS / name
    if not d.is_dir():
        have = ", ".join(sorted(p.name for p in AVATARS.iterdir() if p.is_dir()))
        sys.exit(f"No avatar '{name}'. Bundled: {have}")
    meta = json.loads((d / "avatar.json").read_text())
    image = next((p for p in sorted(d.glob("avatar.*")) if p.suffix.lower() in (".jpg", ".jpeg", ".png")), None)
    if not image:
        sys.exit(f"{d} has no avatar.jpg/png")
    return d, meta, image


def voice_id(name, again=False):
    """The avatar's cloned voice in this Monid workspace. Cloned from voice-ref.mp3 the first time (free), then reused."""
    d, meta, _ = load_avatar(name)
    if meta.get("voice_id") and not again:
        return meta["voice_id"]  # a public Fish Audio voice or a fixed one, set by hand
    ids = json.loads(VOICES.read_text()) if VOICES.is_file() else {}
    if name in ids and not again:
        return ids[name]
    ref = d / "voice-ref.mp3"
    if not ref.is_file():
        sys.exit(f"No {ref} to clone from")
    url = monid.upload(str(ref), f"ugc-video/voices/{name}/voice-ref.mp3")
    res = monid.run(*CLONE, body={"name": f"{name} (ugc-video)", "audio_urls": [url]}, max_cost=0, attempts=2)
    if not res.get("voice_id"):
        sys.exit(f"No voice id in {res}")
    ids[name] = res["voice_id"]
    VOICES.parent.mkdir(parents=True, exist_ok=True)
    VOICES.write_text(json.dumps(ids, indent=1))
    log(f"cloned {name}'s voice (free), id saved in {VOICES}")
    return ids[name]


# ---------- the run ----------

def main():
    ap = argparse.ArgumentParser(description="Script in, UGC talking-head video out (Monid + local ffmpeg/whisper).")
    ap.add_argument("--script", help="path to a .txt file, or the script text itself")
    ap.add_argument("--avatar", default=DEFAULT_AVATAR, help=f"folder in avatars/ (default {DEFAULT_AVATAR})")
    ap.add_argument("--caps", default="", help="comma list of brand names to write in caps in the dialogue of the video prompt")
    ap.add_argument("--slug", help="output folder name")
    ap.add_argument("--out-dir", default="ugc-videos", help="parent folder for output (default ./ugc-videos)")
    ap.add_argument("--max-cost", type=float, help="most this video may cost in total, US dollars (what the person said yes to)")
    ap.add_argument("--dry-run", action="store_true", help="length, cost and prompt only; no upload, no spend")
    ap.add_argument("--rerender", action="store_true", help="new take with the same MP3 (only after the person says yes)")
    ap.add_argument("--no-fix", action="store_true", help="skip the whisper check and fixes; keep the raw take")
    ap.add_argument("--no-upscale", action="store_true", help="keep the size the model rendered")
    ap.add_argument("--clone-voice", action="store_true", help="clone avatars/<name>/voice-ref.mp3 again (free)")
    a = ap.parse_args()

    if a.clone_voice:
        voice_id(a.avatar, again=True)
        return
    if not a.script:
        ap.error("--script is required")

    # 1 script
    original = Path(a.script).read_text().strip() if os.path.isfile(a.script) else a.script.strip()
    no_quotes = re.sub(r'["“”]', "", original)  # quotes confuse the Dialogue line in the video prompt
    if no_quotes != original:
        log("removed quotation marks from the script")
    spoken = " ".join(speakable(no_quotes).split())
    words = len(spoken.split())
    est_read = words / WORDS_PER_SEC
    est_secs = min(30, max(4, math.ceil(min(est_read, TARGET))))
    log(f"1 script: {words} words spoken, read ~{est_read:.1f}s -> ~{est_secs}s video")
    if est_read > TARGET * MAX_TEMPO:
        sys.exit(f"Too long: ~{est_read:.0f}s of speech fits 29 s only above {MAX_TEMPO}x. "
                 f"Cut about {math.ceil(words - TARGET * MAX_TEMPO * WORDS_PER_SEC)} words.")
    if words > 110:
        log("  note: over 110 words; the read may need a speed-up close to the 1.10x limit")

    d_av, meta, image = load_avatar(a.avatar)
    dialogue = spoken
    for w in [x.strip() for x in a.caps.split(",") if x.strip()]:
        dialogue = re.sub(rf"\b{re.escape(w)}\b", w.upper(), dialogue)
    slug = a.slug or slugify(" ".join(spoken.split()[:6]))
    out = Path(a.out_dir).expanduser().resolve() / slug
    template = PROMPT.read_text()

    if a.dry_run:
        m = media.Media(str(out))
        rows, tts = m.quote([clip("x", media.ANY_URL, media.ANY_URL, est_secs)]), monid.estimate(*TTS, body=tts_body(spoken, "0" * 32))
        only = m.monid_only([clip("x", media.ANY_URL, media.ANY_URL, est_secs)])
        log(f"estimate at live prices: ${rows[0][3] + tts:.2f}: video {media.by_provider(rows)}, voice ${tts:.3f} on Monid"
            + (f" · ${only + tts:.2f} if everything ran on Monid" if only is not None else "") + f" · Monid wallet ${monid.balance():.2f}")
        log(f"avatar {a.avatar} · output {out}/{slug}.mp4")
        missing = missing_tools(True)
        if missing:
            log("Install these before a real run:\n" + "\n".join(missing))
            log("Show these install commands to the user and wait. Do not add --no-fix to skip them.")
        log("prompt:\n" + template.format(dialogue=dialogue, duration=est_secs, speaker=meta["speaker"]))
        return

    # ffmpeg is required even with --no-fix. Whisper is required unless the user asked to skip the check.
    required = missing_tools(not a.no_fix)
    if required:
        sys.exit("Install these before a real run:\n" + "\n".join(required) +
                 "\nShow these install commands to the user and wait. Do not add --no-fix to skip them.")
    if a.no_fix:
        skipped = [line for line in missing_tools(True) if line not in required]
        if skipped:
            log("Whisper is not installed, so --no-fix skips the word check:\n" + "\n".join(skipped))
    out.mkdir(parents=True, exist_ok=True)
    (out / "script.txt").write_text(original + "\n")
    (out / "script-spoken.txt").write_text(spoken + "\n")

    m = media.Media(str(out), a.max_cost, lambda s: log("  " + s))
    raw_v = out / "raw.mp4"
    clip_cost = lambda secs: m.quote([clip("x", media.ANY_URL, media.ANY_URL, secs)])
    has_voice = (out / "voice.mp3").exists()
    if not has_voice or not raw_v.exists() or a.rerender:
        m.gate(clip_cost(est_secs), "the render" if has_voice else "voice and render",
               0 if has_voice else monid.estimate(*TTS, body=tts_body(spoken, "0" * 32)))

    # 2 MP3 (kept between runs, so a re-render reuses it)
    voice = out / "voice.mp3"
    if not voice.exists():
        res = m.monid("tts", TTS, tts_body(spoken, voice_id(a.avatar)), 300, 3)
        monid.save_file(res, str(out / "voice-raw.mp3"), "audio", min_bytes=1000)
        raw = dur(out / "voice-raw.mp3")
        # 3 fit
        sh(["ffmpeg", "-y", "-i", out / "voice-raw.mp3", "-af",
            "silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=-1:stop_duration=0.3:"
            "stop_threshold=-45dB:stop_silence=0.25", "-ar", "44100", out / "voice-trim.wav"])
        trim = dur(out / "voice-trim.wav")
        tempo = max(1.0, trim / TARGET)
        if tempo > MAX_TEMPO:
            sys.exit(f"The read is {trim:.1f}s; fitting 29 s needs {tempo:.3f}x, over the {MAX_TEMPO}x limit. "
                     f"Cut about {math.ceil((trim - TARGET * MAX_TEMPO) * WORDS_PER_SEC)} words and run again.")
        sh(["ffmpeg", "-y", "-i", out / "voice-trim.wav", "-af", f"atempo={tempo:.4f}", "-c:a", "libmp3lame",
            "-b:a", "192k", voice])
        log(f"2 MP3: {raw:.2f}s -> pause trim {trim:.2f}s -> atempo {tempo:.3f} -> {dur(voice):.2f}s")
    else:
        log(f"2 MP3: reusing {voice.name} ({dur(voice):.2f}s)")
    seconds = min(30, max(4, math.ceil(dur(voice))))

    # 4 render
    if raw_v.exists() and a.rerender:
        n = 1
        while (out / f"raw-take{n}.mp4").exists():
            n += 1
        raw_v.rename(out / f"raw-take{n}.mp4")
        m.forget("clip")  # a new take is a new run, not the old one resumed
        log(f"  kept the old take as raw-take{n}.mp4")
    if not raw_v.exists():
        prompt = template.format(dialogue=dialogue, duration=seconds, speaker=meta["speaker"])
        (out / "prompt.txt").write_text(prompt)
        rows = clip_cost(seconds)
        m.gate(rows, "the render")
        log(f"4 render: {seconds}s, {media.by_provider(rows)}, usually 5-10 min")
        step, q = clip(prompt, str(image), str(voice), seconds)
        provider, model = m.make(step, "clip", str(raw_v), q, min_bytes=10000)
        log(f"4 render: done, {dur(raw_v):.2f}s of {model} from {provider}")
    else:
        log("4 render: reusing raw.mp4 (use --rerender for a new take, only after the person says yes)")

    # 5 + 6 check and fix
    fixed = out / "fixed.mp4"
    report = {"splices": [], "cuts": [], "unfixed": []}
    if a.no_fix:
        shutil.copy(raw_v, fixed)
        log("5-6 check/fix: skipped (--no-fix)")
    else:
        import fix_words
        log("5-6 check/fix:")
        report = fix_words.fix(raw_v, voice, out / "script-spoken.txt", fixed, log=lambda m: log("  " + m))
        (out / "check.json").write_text(json.dumps(report, indent=1))

    # 7 upscale
    final = fixed
    if not a.no_upscale:
        final = out / f"{slug}.mp4"
        sh([RESIZE, fixed, final])
    log(f"\ndone -> {final} ({dur(final):.1f}s)")
    for s in report["splices"]:
        log(f"  fixed: '{s['heard']}' -> '{s['script']}' at {s['at']:.1f}s (spliced from the MP3)")
    for c in report["cuts"]:
        log(f"  cut: stutter '{c['heard']}' {c['removed'][0]:.2f}-{c['removed'][1]:.2f}s (jump cut)")
    if report["unfixed"]:
        log("NOT FIXED (listen to these spots):")
        for u in report["unfixed"]:
            log(f"  {u['at']:.1f}s  {u['kind']}: heard '{u['heard']}'" + (f", script '{u['script']}'" if u.get("script") else "")
                + f" — {u['why']}")
        log(f"A new take costs ~${clip_cost(seconds)[0][3]:.2f}. Ask the person first; "
            f"if they say yes: make_ugc.py --script ... --slug {slug} --rerender --max-cost <total>")
    log(f"cost of this video so far: ${monid.spent(m.ledger):.2f}")


if __name__ == "__main__":
    try:
        main()
    except monid.MonidError as e:
        sys.exit(str(e))
