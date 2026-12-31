---
name: social-post
description: "When the user wants to post, schedule, or queue content on TikTok, Instagram, YouTube, LinkedIn, X, Threads, Facebook, or another social account, check what is scheduled, or cancel a post: save it as a draft in Zernio, show a preview, and publish or schedule it only after the user approves. Takes any finished video or image and any project's accounts. To make the video first, see ai-story-shorts, ugc-video, or post-to-video."
argument-hint: "<video or image> [accounts] [time]"
---

# social-post

Finished media + text -> draft -> preview -> the user says yes -> scheduled or published.

Every call goes through `shared/zernio.py` at the root of this repository (`<repo>` below). Nothing about a brand is stored here: the text, the files and the accounts come from the user or their project.

## Rules

- **Never publish or schedule without a yes to that exact post**: its text, media, accounts and time. A yes to one post is not a yes to the next. A test post is a real post.
- `publish` needs the approval code that `preview` prints. The code changes when the post or the time changes; then preview again and ask again. Never run `preview` and `publish` in one go.
- **Money.** The first 2 connected accounts are free. A third is billed monthly, and posting to X is billed per post. Say the price and get a yes first. Do not add a card or funds.
- Do not rename, hide or delete anything that is already on the user's accounts.

## Setup, once

1. The user has a [Zernio](https://zernio.com) account and connects their social accounts at **Connections** in its dashboard. Instagram must be a Business or Creator account.
2. The key from [API Keys](https://zernio.com/dashboard/api-keys) goes in a network secret for `api.zernio.com`, or in the `ZERNIO_API_KEY` environment variable. Never ask for it in chat, and never write it in a file.
3. `python3 <repo>/shared/zernio.py accounts` lists what is connected.

Use one Zernio profile per project when several projects share one Zernio account.

## 1. Write post.json

The text: when the user gives none, write it with `python3 <repo>/shared/writing.py write --kind post` ([how](../../shared/WRITING.md); say the price first). A text of theirs stays as it is. `draft` checks both and does not save a text with a long dash or an open blank.

```json
{
  "text": "The caption, hashtags included.",
  "media": ["final.mp4"],
  "to": [
    {"account": "tiktok", "options": {"videoMadeWithAi": true}},
    {"account": "instagram:some_name", "text": "A caption for Instagram only.", "options": {"isAiGenerated": true}}
  ]
}
```

- `account` is a platform, `platform:username`, or a Zernio account id. When two accounts fit, the client stops: ask which one.
- `media` takes local files (relative to post.json) and public https links. Use the clean original, without another platform's watermark.
- Mark AI-made video or images: `videoMadeWithAi` on TikTok, `isAiGenerated` on Instagram, `madeWithAi` on X.
- Other options per platform: `https://docs.zernio.com/platforms/<platform>.md`. An unknown option is refused by name.

| | TikTok | Instagram |
| --- | --- | --- |
| Media | required; 1 video or up to 35 photos | required; 1 video (Reel), or up to 20 items |
| Caption | 2,200 characters | 2,200; the first 125 show |
| Video | 3 s to 10 min, 9:16 | up to 15 min, 300 MB |
| Private test | not for video; `"draft": true` sends it to the TikTok app's inbox to finish by hand | none |

## 2. Save the draft

```bash
python3 <repo>/shared/zernio.py draft post.json
```

It uploads the files, runs Zernio's check, and saves a draft. Nothing is public. Fix what the check calls an error, and tell the user about warnings.

## 3. Preview and ask

```bash
python3 <repo>/shared/zernio.py preview <postId> --at 2027-01-05T09:00 --tz America/Los_Angeles   # or --now
```

Show the user the text, the media, each account and the local time, then wait for the yes.

## 4. Publish

```bash
python3 <repo>/shared/zernio.py publish <postId> --at 2027-01-05T09:00 --tz America/Los_Angeles --approve <code>
```

If the answer is lost or the server fails, do not send it again: `get <postId>` shows whether it went through.

## 5. Report

`get <postId>` gives the status and the link per account. `published` is live, `partial` means some accounts failed, and each failure has its reason. A TikTok link can take a few minutes. Give the user the links, not only "done".

To cancel a scheduled post, `delete <postId>` at least a minute before its time (15 minutes for YouTube). To change one, delete it and start again from step 2.
