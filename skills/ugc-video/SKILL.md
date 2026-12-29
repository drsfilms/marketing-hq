---
name: ugc-video
description: "When the user gives a script and wants a UGC video, a talking-head ad, an avatar video or a testimonial-style clip: render a finished vertical 1080x1920 MP4 (no captions). The bundled avatar's cloned voice reads the script (Fish Audio TTS), a video model renders her speaking it (Muse Video 2, or Seedance 2.5 as the fallback), local whisper checks every word, and ffmpeg fixes mistakes without a re-render, then upscales with a no-AI resize + grain. About $1.50 per 30 seconds on Venice credits, about $3.10 on Monid. For many videos at once, see ugc-studio. Also /ugc-video."
argument-hint: "<script text or .txt> [--avatar <name>] [--caps Brand1,Brand2]"
---

# ugc-video

Script in, finished vertical UGC ad out. The render goes through `shared/media.py` (Venice credits first, then Monid)
and the voice through `shared/monid.py`; everything else runs on the user's machine (ffmpeg, whisper.cpp).

```bash
python3 <skill-dir>/scripts/make_ugc.py --script script.txt --dry-run     # length, cost, prompt — no spend
python3 <skill-dir>/scripts/make_ugc.py --script script.txt --max-cost 4  # full run, 5–10 min; the dollars the user said yes to
```

`<skill-dir>` is the folder this SKILL.md is in. Output: `./ugc-videos/<slug>/<slug>.mp4`.

## Workflow

1. **Write the script clean.** Periods, commas, question marks and apostrophes only — **no quotation marks**
   (the script removes any it finds). Numbers can be digits; they are spelled out for speech
   (`24/7` → twenty-four seven, `2am` → two a.m., `9:45 p.m.` → nine forty-five p.m.). Write `twelve hundred
   dollars` if that is how it should be said; `$1,200` is read "one thousand two hundred dollars".
2. **Dry run first, always.** Tell the user the word count, the expected length and the cost in dollars, and wait for a yes. Pass the amount
   they agreed to as `--max-cost`: the script stops before a paid step that would go over it. Over ~110 words
   is tight; over ~115 does not fit 30 s — show them what to cut. If `python3` is missing, show `brew install python`
   and wait — the dry run cannot start without it. If ffmpeg or whisper is missing, the dry run lists those
   install commands first. Show those to the user and wait. Do not add `--no-fix` yourself. That flag
   is only after the user says to skip the word check.
3. **Run for real in the background** (5–10 min).
4. **Read the end of the output.** It lists every fix (`fixed:` / `cut:`) and anything **NOT FIXED** with its
   time in the video. Tell the user exactly where to listen.
5. **Never re-render on your own.** If something is not fixed, tell the user the spot, the reason, and the
   cost of a new take (about $1.50 / 30 s on Venice, $3.10 on Monid). Run `--rerender --max-cost <new total>` **only if they say yes**. It keeps the old take
   and reuses the same MP3.
6. Hand over `ugc-videos/<slug>/<slug>.mp4`.

## What the script does

| # | Step | Where | Cost |
|---|---|---|---|
| 0 | Preflight: `ffmpeg`, `whisper-cli`, whisper model. Prints install commands for anything missing | local | free |
| 1 | Quotes removed, numbers spelled out, word count + length + cost estimate | local | free |
| 2 | MP3: `fishaudio /text-to-speech` (`s3-pro`) with a clone of the avatar's `voice-ref.mp3`, speed 1.0. The first run makes the clone (free) | Monid | ~$0.01 |
| 3 | Fit: pauses over 0.3 s trimmed to 0.25 s, then `atempo` to ≤ 29.0 s (limit 1.10×). Over the limit it stops and says how many words to cut | local ffmpeg | free |
| 4 | Render: Muse Video 2 at 720p on Venice, 9:16, the avatar still as reference picture (`@Image1`), the MP3 as reference audio (`@Audio1`), duration = MP3 length rounded up. Without Venice credits: Seedance 2.5 at 480p on Monid with the same references. Prompt: `prompts/talking-head.txt` | Venice, then Monid | $0.05/s, ~$0.10/s |
| 5 | Check: local whisper on the render and on our MP3, compared with the script | local whisper | free |
| 6 | Fix: wrong word → same word spliced from the MP3 (video untouched). Stutter / extra words → cut from video + audio as a jump cut. Each fix is tried at several timings and kept only if a whole-file transcript then reads right | local | free |
| 7 | Upscale: `resize-grain.sh` (Lanczos + light sharpen + phone grain) to 1080x1920 | local ffmpeg | free |

Steps are resumable: an existing `voice.mp3` or `raw.mp4` in the output folder is reused, and a render that was still going is picked up again.

The model is the step `ugc.clip` in `shared/models.json`. To change it for one project, put a `marketing-models.json` in the
output folder or above it: `{"steps": {"ugc.clip": {"model": "seedance-2.5"}}}`.

## Rules (learned from test runs with Seedance, Oct 2026)

Muse Video 2 has not been tried here yet. Its documentation says it takes reference audio, not that it follows the words
one by one, so check the first take against the script before you make more.

- **Seedance never plays back the MP3.** It makes its own read, guided by the MP3's voice and timing, and her
  lips match its own read. That is why the final audio is Seedance's, patched, and not the MP3 laid on top.
- **No pronunciation hints in the prompt.** A spelled hint ("S-L-ack") was read aloud as a stutter, "SL Slack".
  Hints did not reduce mistakes either. The prompt only says to say every word as written.
- **No quotation marks in the script.** The dialogue is already inside quotes in the prompt.
- `--caps Brand1,Brand2` writes those names in caps in the dialogue of the video prompt only (the MP3 text stays normal).
  Optional; it was used in the clean test runs.
- **Whisper spellings are not errors.** Whisper writes "Klaviyo" as "Clavio" and "focaccia" as "facaccia" in our
  own MP3 too; the check only flags a word when the render is heard differently from the MP3.
- **Cut times come from short clips, never the full file.** whisper.cpp word times drift up to ~0.5 s over a
  long file, by a different amount in each track. The fixer times every cut on ~3.5 s clips and tries several.
- **Run locally.** ffmpeg and whisper run on the user's machine. If either is missing, the dry run and a real
  run print the install command. Show that to the user and let them install it. `--no-fix` skips the word
  check only after they ask, or when Whisper is installed and too slow. A slow machine can instead transcribe
  with `elevenlabs /v1/speech-to-text` through `shared/monid.py` (under $0.01 per clip; ask first).

## Avatars

Each folder in `avatars/` is one speaker:

| File | Purpose |
|---|---|
| `avatar.jpg` | The still, `@Image1` in the video prompt |
| `avatar.json` | `voice_id` (null = clone `voice-ref.mp3`; or a fixed Fish Audio voice id), `speaker` (prompt line), persona notes |
| `voice-ref.mp3` | The sample the voice is cloned from |

| Avatar | Who |
|---|---|
| `latina-kitchen` (default) | Woman in her 30s, long wavy dark hair, black polo, restaurant back kitchen, selfie angle |

**The clone** is private to one Monid workspace, free, and does not expire. Its id is kept in
`~/.config/marketing-skills/voices.json`, not in this repository. If the TTS step fails on the voice id, run
`make_ugc.py --clone-voice` to make a new one.

## Flags

| Flag | Default | Notes |
|---|---|---|
| `--script` | required | A .txt path or the text itself |
| `--max-cost` | none | Most this video may cost in total, US dollars. A paid step does not start without it |
| `--dry-run` | off | Length, cost and the full prompt; no upload, no spend |
| `--avatar` | latina-kitchen | Folder in `avatars/` |
| `--caps` | none | Brand names to write in caps in the dialogue of the video prompt |
| `--slug` / `--out-dir` | first words / `./ugc-videos` | |
| `--rerender` | off | New take with the same MP3. **Only after the user says yes** |
| `--no-fix` | off | Skip the whisper check. Only if the user asks, or Whisper is installed and too slow |
| `--no-upscale` | off | Keep the size the model rendered |
| `--clone-voice` | — | New voice id from `voice-ref.mp3` |

## Output (`ugc-videos/<slug>/`)

`<slug>.mp4` (final, 1080x1920) · `raw.mp4` (the take) · `fixed.mp4` · `voice.mp3` (the fitted
MP3) · `script.txt` · `script-spoken.txt` · `check.json` (splices, cuts, and anything not fixed) ·
`prompt.txt` · `costs.jsonl` (cost of each run). A re-render keeps the old take as `raw-take<n>.mp4`.

## Requirements

| Need | Install |
|---|---|
| Monid API key and wallet balance | a network secret for `api.monid.ai`, or `MONID_API_KEY` in the environment. Never write the key in a file |
| Venice API key (optional) | a network secret for `api.venice.ai`, or `VENICE_API_KEY`. Without it everything runs on Monid |
| `shared/` | in this repository. If only this skill folder is installed, set `MARKETING_SKILLS_SHARED` to the folder that holds `media.py`, `monid.py` and `models.json` |
| Python 3 | `brew install python` if `python3` is missing. No extra packages |
| ffmpeg + ffprobe | `brew install ffmpeg` |
| whisper.cpp | `brew install whisper-cpp` |
| whisper small model | `mkdir -p ~/whisper-models && curl -L -o ~/whisper-models/ggml-small.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin` (466 MB; another path via `WHISPER_MODEL`) |

## Known limits

- Rare brand names are the weak spot (Seedance said "Calendly" wrong 3 times out of 3 in tests). The fixer
  usually splices them; check `check.json` and listen.
- About 1 take in 4 needs a fix. A fix that does not read right is not used; that spot is reported instead.
- A jump cut removes up to ~1 s of video; listen to the join.
- Moved from fal MiniMax to Fish Audio for the voice because Monid has no MiniMax voice clone. The speech rate used
  for the length estimate (3.6 words/s) was measured on the old clone; correct `WORDS_PER_SEC` after a few reads.
- A video model can refuse a reference picture with a photorealistic face (Seedance on Monid says so in its notes). The run stops
  and does not try another provider. Tell the user; do not keep retrying.
- Planned: WhisperX (forced alignment) for exact word times.
