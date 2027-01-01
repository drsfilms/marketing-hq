# How texts are written here

Every text that a person outside the work will read goes this way: a post, an article, a page, an email, an ad, a script. The aim is a text that says something specific and sounds like the person who signs it. It is not to fool AI detectors, and nothing here pretends that a human wrote it.

1. **Facts first.** Put what is true in a file: numbers, names, dates, what happened, the person's own words. No facts, no text.
2. **GPT writes** from those facts with the shared rules.
3. **Claude reads.** A model that did not write the text compares it with the facts and the rules. GPT fixes what it found, twice at most, and the best version is kept. What is still open is printed.
4. **The machine check** looks for what a script can see: long dashes, blanks nobody filled in, stock phrases, "it's not X, it's Y".
5. **The person who signs says yes.** Nothing here publishes.

```sh
python3 shared/writing.py write --kind post --facts facts.md --dry-run          # free: the price
python3 shared/writing.py write --kind post --facts facts.md --max-cost 0.15 --out post.md
python3 shared/writing.py write --kind page --draft old.md --max-cost 0.25      # rewrite what is there
python3 shared/writing.py write --kind post --draft own.md --own --max-cost 0.15  # the signer wrote it: keep their sentences
python3 shared/writing.py check post.md                                         # free, any text from anywhere
python3 shared/writing.py rules --kind post                                     # free: the rules, for another writer such as Codex
```

Kinds: `post`, `article` (how to do something), `blog` (a personal experience, told as a story), `page`, `email`, `ad`, `script`.

**Your own GPT first.** On a computer where the Codex program is signed in with ChatGPT, `write` uses that subscription and pays nothing. This costs nothing at all, and the agent that started it, a Claude, does step 3 itself:

```sh
python3 shared/writing.py write --kind post --facts facts.md --max-cost 0 --no-reader --out post.md
```

It needs that computer to be on. A cloud session or a deployed app cannot reach it. A Codex that is signed in with an API key is not used, because that is billed per use.

**Money.** Elsewhere `write` uses Venice membership credits first (100 credits are one dollar), then Cloudflare AI Gateway. Say the price and get a yes first. The real cost goes to `costs.jsonl` in the current folder.

**Private words stay here.** Facts and `--voice` go to an outside model. Give it public texts and what the person cleared for this text, never their mail, chats or a private voice card.

## What the check says

| Level | Meaning |
| --- | --- |
| `MUST FIX` | exit code 1. `shared/zernio.py draft` does not save a post with it |
| `fix` | a stock phrase. The writer is asked to change it. A person may keep it |
| `look at` | only a hint |

What stands in quotation marks belongs to whoever said it: stock phrases in it are left alone, and only `MUST FIX` looks inside. After `write`, a quote of four words or more that is not in the material word for word is reported.

A clean check is not a good text. Read it aloud before you show it: what the person who signs would not say, goes.

## A draft the person wrote themselves

Run `check` first. When it finds nothing and nothing is missing, show the draft exactly as it was typed and say that the check was clean. "Not one word changed" is a good result. Otherwise start from their sentences: cut, reorder, add the missing request (`--own`), and never say their point more elegantly. Show the final text with at most three lines on what was cut and why. Showing a text is not a yes to send it.

## Rules of one project

Put a `marketing-writing.json` in the project's folder, and work there or add `--project <folder>`. What is personal belongs in that file, not in this repository. It adds to [`writing.json`](writing.json):

```json
{
  "rules": ["Write we, never I.", "British spelling."],
  "kinds": {"post": ["At most 60 words."]},
  "find": [{"id": "price", "level": "block", "why": "no prices in posts", "match": "\\$\\d"}],
  "allow": ["seamless"],
  "writer": ["gpt-6.2-sol", "claude-sonnet-5.6"]
}
```

`"strict": true` turns every `fix` into `MUST FIX`: for texts under a person's own name, where one stock phrase is one too many.

For a `blog`, let the check stop the author's name, and the credit lines under quotes, too. The name goes into the project's own file, never into this repository:

```json
{"strict": true, "find": [{"id": "author-name", "level": "block", "why": "the author is not named in the text", "match": "\\bjane doe\\b"}]}
```

The check cannot see whether a text tells a story or reads like a record. Whoever reads the draft answers that, with the sentence that proves it.

Nor can it see whether a colleague could tell who a `blog` is about. Before it goes out, somebody who has read only the post and the byline tries to name the person, company, project and deal. One right guess, or one detail that narrows it down, and the post is told again as the common case.

`match` is a regular expression that Python and JavaScript both read; upper and lower case are the same. `allow` lists phrases the check lets through. When a project has its own cards, samples or check, those win, and this is the floor under them.

## In the web apps

`askCopy()` from `@app/client/writing` is `ask()` with all of this except the second reader. See [`web/README.md`](web/README.md).

`writing-examples.json` holds texts with what must be found in them. Both languages are tested on it, so add an example with every new phrase.
