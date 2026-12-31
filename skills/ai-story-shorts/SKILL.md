---
name: ai-story-shorts
description: "When the user wants a short animated story video, or asks to turn a true story, a legend or a 'crazy facts about…' topic into a 30–60 second vertical cartoon: faceless story shorts, animated history, this hand-inked cel style. Fact-checks the story, writes a fast narrated script, designs an original cast, makes one still per shot (Nano Banana 3), animates each (Muse Video 2), and edits it with a narrator voice, word-timed captions, whip transitions, music and a few sound effects. Uses Venice membership credits first, then Monid. For talking-head ads, see ugc-video. Also /ai-story-shorts."
argument-hint: "<story, person or topic> [length] [reference video]"
---

# ai-story-shorts

Story → script + fact check → `story.json` → character sheets → one still per shot → one clip per still → voice, word times, music → edit → `out/<slug>.mp4`.

## Models

| Step | Model | When Venice has no credits: Monid |
|---|---|---|
| `story.draft` | Seedream 5.5 | the same model |
| `story.sheet`, `story.still` | Nano Banana 3 | Nano Banana 2.1 (Monid has no Nano Banana 3) |
| `story.clip` | Muse Video 2, 720p | Seedance 2.5, 480p (Monid has no Muse) |

The switch is automatic, shot by shot. To change a model or the order of the providers for one project, put a `marketing-models.json` in the short's folder or above it, for example `{"steps": {"story.still": {"model": "krea-3"}}}`. `shared/models.json` lists the names, and `python3 <repo>/shared/media.py check <folder>` shows what each step would use now and its price, for free.

A 35-second short is about 15 shots. At live prices on 2026-12-29 the bundled example (35 s, 15 shots) comes to about **$5.90** on Venice credits, or about **$9.00** when everything runs on Monid. `make.py estimate` gives today's price for the story at hand.

## Money

Images and clips spend Venice credits first (100 credits are one dollar), then the Monid wallet. Voice, word times and music are always on Monid. All prices are in US dollars. **Never spend without a yes:** run `estimate`, tell the user the dollars, wait, then pass the amount they agreed to as `--max-cost`. It is the total for the short, with what it has cost already. The script stops before a paid step that would go over it, and also when the Monid wallet cannot cover its part.

## 1. Pick the story and check the facts

Ask for: the story or topic, the length (default 30–40 s), and whether they have a reference video for the look.

- If they give only a topic or a person, give 3–5 story ideas first, each with a title ("He [did X] for [Y]" or "How [someone] [outcome]") and a one-line hook. Wait for a pick.
- Find out who the person is before you write. If you cannot find a public figure by that name, say so and ask. **Never make a short about a private person or a real living person.** Historical figures who have died are fine as caricatures.
- Check every fact with a web search. Keep a list of what you confirmed and what sources disagree on, and tell the user. If sources disagree on a number or a date, leave it out of the script or say it loosely ("the late fifties").

## 2. Write the script

Put the confirmed facts in a file and write from them with `python3 <repo>/shared/writing.py write --kind script` ([how](../../shared/WRITING.md); say the price first). For a script you change by hand, run `python3 <repo>/shared/writing.py check`.

- Open in the middle of the strangest moment, in the present tense, in one line. Then who this is, what they wanted, the turn, the twist, and one closing line that lands the point.
- Short sentences, about 3.5 words a second: a 35-second short is about 120 words.
- Spell out numbers ("nineteen fifty-one", "six thousand dollars") so the voice reads them correctly.

Show the user the script, three titles and the fact notes. Wait for a yes.

## 3. Write `story.json`

Make a folder for the short (for example `shorts/<slug>/`) and write `story.json` in it. See `examples/rolls-royce-clock/story.json` for a complete one.

```json
{
  "title": "The loudest noise in this Rolls-Royce is the clock",
  "text": "<the full script>",
  "voice": "Deep_Voice_Man",
  "voice_speed": 1.12,
  "music": "<an instrumental music prompt that fits the era and the mood, no vocals, a bed under narration>",
  "characters": { "ogilvy": "<full visual description: build, face, hair, clothes, one feature you could spot across a room>" },
  "sfx": [["finds one line", "sting", 0.25]],
  "shots": [
    { "at": "the loudest", "ch": [], "st": "int", "img": "<what the still shows>", "mov": "<what moves and the camera move>" }
  ]
}
```

Rules:

- **Characters:** design an original cast for each story. Give each lead one strong silhouette and one feature you could spot across a room (a huge moustache, a top hat, a pipe). Vary the builds. Never copy a character from a reference video or another channel.
- **Shots:** one shot per clause, about one every 2 seconds, 14–18 shots for 35 seconds. Rotate close-up, wide, prop insert and reaction, and never use the same framing twice in a row. Put a second person reacting in at least a quarter of the shots.
- **`at`:** the first words of the clause where the shot starts, exactly as they appear in the script. The first shot always starts at 0. Do not start an `at` with a number: the transcript writes "38", not "thirty-eight". The run stops and names the shot if it cannot find the words.
- **`ch`:** the character keys in the shot. Those characters' model sheets are sent with the prompt. Leave it empty when the shot has no lead.
- **`st`:** `ext` (day outside), `int` (inside) or `night`. It picks the style frames.
- **`img`:** describe the frame: who, the expression, the pose, the set, the light. Everything that is a noun in the script gets a visual. No words on screen.
- **`mov`:** the acting and the camera, one or two sentences ("His jaw drops and the pipe tumbles out. Camera: quick punch-in.").
- **`sfx`:** keep it minimal: 0–3 effects for the whole short, on the biggest beats. Bundled sounds: `sting` (shock), `hit` (impact, slap), `stamp`. Each is `[words where it lands, sound, volume 0.2–0.45]`.

## 4. Estimate, then make the character sheets

```bash
python3 <skill>/scripts/make.py estimate shorts/<slug>                 # free: live prices, step by step, and who would make it
python3 <skill>/scripts/make.py sheets shorts/<slug> --max-cost <dollars>
```

Tell the user the estimate and wait for a yes before any paid step. If the Monid wallet is close to its part of the estimate, say so. `sheets` makes one model sheet per character (about $0.16 each) in `sheets/`. Show them to the user. If a design is wrong, change its description in `story.json`, delete that sheet, and run `sheets` again.

Optional: `make.py drafts shorts/<slug> --max-cost <dollars>` makes one cheap still per shot in `drafts/` (about $0.04 to $0.07 each), to check the framing before the finals. Fix `img` in `story.json` where a draft is wrong. The drafts are not used in the video.

## 5. Run

```bash
python3 <skill>/scripts/make.py run shorts/<slug> --max-cost <dollars>
```

This runs in order: voice (MiniMax speech-02-hd) → word times (ElevenLabs Scribe) → shot times → stills → clips (4 shots at a time) → music (ElevenLabs) → edit. It takes 15–30 minutes. Run it in the background and tell the user it is working.

- Finished steps are cached. If anything fails, run the same command again: it only redoes what is missing. A clip that was still rendering is picked up again, not paid twice.
- The log says which model and which provider made each picture and clip. If the credits ran out in the middle, some shots are Seedance clips at 480p and the rest are Muse at 720p. Tell the user which ones.
- `--parallel N` to change how many shots run at once.

## 6. Check it before you hand it over

Open `out/contact-sheet.jpg` (a frame every 2 seconds) and look at every frame:

- **A character from the style references or a reference video showing up in a new shot.** This is the most common failure. Remake the shot with `redo`, and in its `img` describe the person's look in more detail, or add "<X> is NOT in this shot".
- Text or letters on screen, a lead who looks different from his sheet, or a shot that does not match its line.

```bash
python3 <skill>/scripts/make.py redo shorts/<slug> s04 s09 --max-cost <new total>
```

`redo` deletes those shots' stills and clips, makes them again, and re-edits. Each redone shot costs about $0.35 on Venice and about $0.60 on Monid, so ask first. `--max-cost` counts what the short has cost so far.

Tell the user what came out weaker than planned and give them the MP4 path: `shorts/<slug>/out/<slug>.mp4`.

## Using a reference video

If the user gives a video in the style they want, look at frames from it, but **do not send its frames to the image model as style references when people are in them**: the model copies those people into new shots. The bundled `style/` frames have no main characters on purpose. You can describe the look you see in `img` instead.

## Known limits

- Pictures on Venice are tested with real calls (Seedream 5.5, with and without a reference picture). Clips are not: the requests follow the documentation, so check the first clip before you run the rest.
- Muse Video 2 always makes sound. The edit ignores the sound of every clip.
- A provider that refuses the content of a shot stops that shot. It is not sent to another provider. Change its `img` or `mov` and run again.
- Seedance on BytePlus sometimes answers "Internal Server Error" for a still with many people in it. The script tries again with a back-off. If a shot still fails, simplify the still (fewer people) and `redo` it.
- Stills and audio go to the vendors as signed links from Monid's free file system (`shared/monid.py upload`), so the Monid key is needed even when Venice makes everything. The links last a day; a later run signs new ones.
- A shot shorter than 4 seconds still renders 4 seconds of video (the minimum), so many very short shots raise the cost.
- Captions use Arial Rounded Bold on a Mac and DejaVu Sans Bold on Linux.

## Requirements

| Need | Install |
|---|---|
| Monid API key and wallet balance | a network secret for `api.monid.ai`, or `MONID_API_KEY` in the environment. Never write the key in a file |
| Venice API key (optional) | a network secret for `api.venice.ai`, or `VENICE_API_KEY`. Without it everything runs on Monid |
| `shared/` | in this repository. If only this skill folder is installed, set `MARKETING_SKILLS_SHARED` to the folder that holds `media.py`, `monid.py` and `models.json` |
| Python 3 with numpy and pillow | `pip3 install numpy pillow` (the script checks before any paid call) |
| ffmpeg + ffprobe | `brew install ffmpeg` |
