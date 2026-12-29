#!/usr/bin/env python3
"""Script in, finished UGC talking-head ad out (1080x1920 MP4).

  0 preflight      ffmpeg, whisper-cli + model
  1 script         quotes removed, numbers spelled out, word count
  2 MP3            Fish Audio TTS with a clone of the avatar's voice-ref.mp3 (cloned once, free, on the first run)
  3 fit            pause trim + atempo to <= 29.0 s (cap 1.10x), local ffmpeg
  4 Seedance 2.5   ByteDance ModelArk, 480p, @Image1 avatar + @Audio1 MP3, bundled prompt, no pronunciation hints
  5 check          local whisper on the render and the MP3, compared with the script
  6 fix            wrong words spliced from the MP3, stutters cut as jump cuts, each one re-checked
  7 upscale        resize-grain.sh to 1080x1920

Never re-renders on its own. Words it can't fix are listed with their time; --rerender runs Seedance again
with the same MP3, and only after the person says yes.

Usage:
  make_ugc.py --script script.txt --dry-run          # length, cost, prompt; no spend
  make_ugc.py --script script.txt --max-cost 4       # full run; the dollar limit the person said yes to
  make_ugc.py --script script.txt --slug my-ad --rerender --max-cost 8   # new Seedance take, same MP3 (ask first)
  make_ugc.py --clone-voice                          # clone the avatar's voice-ref.mp3 again (free)

Every outside call goes through shared/monid.py. --max-cost is the total for this video, with what it has cost already.
Output: ./ugc-videos/<slug>/<slug>.mp4 + raw-480p.mp4, fixed-480p.mp4, voice.mp3, script*.txt, check.json,
seedance.body.json, costs.jsonl (real cost of each run)
"""
import argparse, json, math, os, re, shutil, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILL = HERE.parent
sys.path.insert(0, str(HERE))
from spoken import speakable
sys.path.insert(0, os.environ.get("MARKETING_SKILLS_SHARED") or str(SKILL.parents[1] / "shared"))
import monid  # the one client for every skill: shared/monid.py at the root of this repository

AVATARS = SKILL / "avatars"
PROMPT = SKILL / "prompts" / "seedance.txt"
RESIZE = HERE / "resize-grain.sh"
DEFAULT_AVATAR = "latina-kitchen"
VOICES = Path.home() / ".config" / "marketing-skills" / "voices.json"  # cloned voice ids; they belong to one Monid workspace
MODEL = os.path.expanduser(os.environ.get("WHISPER_MODEL", "~/whisper-models/ggml-small.bin"))

CLONE = ("fishaudio", "/voices/clone")
TTS = ("fishaudio", "/text-to-speech")
SEEDANCE = ("bytedance", "/v1/video/seedance-2.5")
TARGET, MAX_TEMPO = 29.0, 1.10
WORDS_PER_SEC = 3.6           # measured on 6 scripts with the earlier MiniMax clone; check it again on the first Fish Audio reads
ANY_URL = "https://sfs.monid.ai/estimate.png"  # stands in for a file when only the price is asked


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


def seedance_body(prompt, image_url, audio_url, seconds):
    # The roles decide the task: a first_frame would pin the still as frame one, reference_* keeps it a talking clip.
    # Seedance has no negative_prompt: the "no text overlays, no halo, ..." lines are in prompts/seedance.txt.
    return {"content": [{"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": image_url}, "role": "reference_image"},
                        {"type": "audio_url", "audio_url": {"url": audio_url}, "role": "reference_audio"}],
            "omni_reference_task_type": "reference", "resolution": "480p", "ratio": "9:16", "duration": seconds,
            "generate_audio": True, "watermark": False, "output_format": "mp4"}


def call(target, body, out_dir, tag, timeout):
    """One paid run. Its state file lets a re-run pick up a run that was still going, so a dropped connection never
    pays twice; its real cost goes in costs.jsonl."""
    (out_dir / f"{tag}.body.json").write_text(json.dumps(body, indent=1))
    cap = round(monid.estimate(*target, body=body) * 1.2 + 0.001, 4)
    return monid.run(*target, body=body, max_cost=cap, timeout=timeout, attempts=3, log=lambda m: log("  " + m),
                     state=str(out_dir / f"{tag}.run.json"), ledger=str(out_dir / "costs.jsonl"))


def gate(out_dir, cost, max_cost, what):
    """Stop before spending if this video would end above --max-cost, or the wallet cannot pay for it."""
    done = monid.spent(str(out_dir / "costs.jsonl"))
    if max_cost is None:
        sys.exit(f"{what}: about ${cost:.2f} more (${done:.2f} spent so far). Ask the person, then add --max-cost <total dollars>.")
    if done + cost > max_cost:
        sys.exit(f"Stopped before {what}: ${done:.2f} spent + about ${cost:.2f} to go is over --max-cost ${max_cost:.2f}. "
                 "Nothing more was charged.")
    left = monid.balance()
    if cost > left:
        sys.exit(f"Stopped before {what}: about ${cost:.2f} to go, but the Monid wallet has ${left:.2f}. Top up at https://app.monid.ai/wallet")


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
    ap.add_argument("--caps", default="", help="comma list of brand names to write in caps in the Seedance dialogue")
    ap.add_argument("--slug", help="output folder name")
    ap.add_argument("--out-dir", default="ugc-videos", help="parent folder for output (default ./ugc-videos)")
    ap.add_argument("--max-cost", type=float, help="most this video may cost in total, US dollars (what the person said yes to)")
    ap.add_argument("--dry-run", action="store_true", help="length, cost and prompt only; no upload, no spend")
    ap.add_argument("--rerender", action="store_true", help="new Seedance take with the same MP3 (only after the person says yes)")
    ap.add_argument("--no-fix", action="store_true", help="skip the whisper check and fixes; keep the raw take")
    ap.add_argument("--no-upscale", action="store_true", help="stop at 480p")
    ap.add_argument("--clone-voice", action="store_true", help="clone avatars/<name>/voice-ref.mp3 again (free)")
    a = ap.parse_args()

    if a.clone_voice:
        voice_id(a.avatar, again=True)
        return
    if not a.script:
        ap.error("--script is required")

    # 1 script
    original = Path(a.script).read_text().strip() if Path(a.script).is_file() else a.script.strip()
    no_quotes = re.sub(r'["“”]', "", original)  # quotes confuse the Seedance Dialogue line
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
        est = monid.estimate(*TTS, body=tts_body(spoken, "0" * 32)) + \
            monid.estimate(*SEEDANCE, body=seedance_body("x", ANY_URL, ANY_URL, est_secs))
        log(f"estimate at Monid's live prices: ${est:.2f} · wallet ${monid.balance():.2f}")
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

    raw_v = out / "raw-480p.mp4"
    seedance_cost = lambda secs: monid.estimate(*SEEDANCE, body=seedance_body("x", ANY_URL, ANY_URL, secs))
    if not (out / "voice.mp3").exists() or not raw_v.exists() or a.rerender:
        gate(out, seedance_cost(est_secs), a.max_cost, "voice and Seedance render")

    # 2 MP3 (kept between runs, so a re-render reuses it)
    voice = out / "voice.mp3"
    if not voice.exists():
        res = call(TTS, tts_body(spoken, voice_id(a.avatar)), out, "tts", 300)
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

    # 4 Seedance
    if raw_v.exists() and a.rerender:
        n = 1
        while (out / f"raw-480p-take{n}.mp4").exists():
            n += 1
        raw_v.rename(out / f"raw-480p-take{n}.mp4")
        (out / "seedance.run.json").unlink(missing_ok=True)  # a new take is a new run, not the old one resumed
        log(f"  kept the old take as raw-480p-take{n}.mp4")
    if not raw_v.exists():
        key = f"ugc-video/{slug}"
        au = monid.upload(str(voice), f"{key}/voice.mp3")
        im = monid.upload(str(image), f"{key}/avatar{image.suffix.lower()}")
        prompt = template.format(dialogue=dialogue, duration=seconds, speaker=meta["speaker"])
        cost = seedance_cost(seconds)
        gate(out, cost, a.max_cost, "Seedance render")
        log(f"4 Seedance: {seconds}s at 480p, ~${cost:.2f}, usually 5-10 min")
        res = call(SEEDANCE, seedance_body(prompt, im, au, seconds), out, "seedance", 1800)
        monid.save_file(res, str(raw_v), "video_url", min_bytes=10000)
        log(f"4 Seedance: done, {dur(raw_v):.2f}s")
    else:
        log("4 Seedance: reusing raw-480p.mp4 (use --rerender for a new take, only after the person says yes)")

    # 5 + 6 check and fix
    fixed = out / "fixed-480p.mp4"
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
        log(f"A new Seedance take costs ~${seedance_cost(seconds):.2f}. Ask the person first; "
            f"if they say yes: make_ugc.py --script ... --slug {slug} --rerender --max-cost <total>")
    log(f"cost of this video so far: ${monid.spent(str(out / 'costs.jsonl')):.2f}")


if __name__ == "__main__":
    try:
        main()
    except monid.MonidError as e:
        sys.exit(str(e))
