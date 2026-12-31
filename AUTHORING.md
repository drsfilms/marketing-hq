# Writing and changing skills

## Layout

```
skills/<name>/
  SKILL.md            the runbook the agent follows, with YAML front matter
  app/                only for web apps: the code that runs on Cloudflare
  thumbnails/         light.webp and dark.webp, shown in the README
  ...                 scripts and assets the skill needs
shared/
  monid.py            the client for Monid, for every Python skill
  media.py            images and video: Venice first, then Monid
  models.json         which model each step uses, and the order of the providers
  writing.py          texts that people read: GPT writes, Claude checks the facts, a script finds stock phrases
  writing.json        the writing rules and the phrases, for Python and the web apps
  zernio.py           posting to social accounts
  web/                the base of the web apps, with its own README.md
.claude-plugin/       plugin and marketplace manifest for Claude Code
.codex-plugin/        plugin manifest for Codex
.agents/plugins/      marketplace manifest for Codex
```

`<name>` is lowercase with hyphens, and the same in the folder and in the front matter.

## SKILL.md

```yaml
---
name: my-skill
description: When the user wants to … Also use for "…". For …, see other-skill.
---
```

- `description` decides when an agent picks the skill. Say what the user would ask for, name the related skill to use instead, and stay within 1,024 characters.
- Write steps the agent can run, with the exact command and what a good result looks like.
- Say what the user must decide, and stop there. An agent must not guess a brand, an account or a budget.

## Rules

- **One client.** Python skills call outside tools through `shared/monid.py` and make images and video through `shared/media.py`. Web apps use `shared/web/client`. Do not add a second client or a vendor's own SDK for something these can do.
- **One way to write.** A skill that makes text for people uses `shared/writing.py`, a web app `askCopy()`. Do not write a second list of banned words in a skill. See [`shared/WRITING.md`](shared/WRITING.md).
- **Read the schema first.** Run `monid.py discover` and `monid.py inspect` before you use an endpoint. Both are free. Do not guess parameters or prices.
- **Price first.** A paid step has a dollar limit, and the skill tells the agent to say the price and wait for a yes. The same goes for sending email, posting, changing ads and deploying.
- **A backup for every step.** When one endpoint is down, the next one takes over, inside the same dollar limit.
- **No secrets in the repository.** Keys come from the environment or from a network secret. Never print them.
- **No brand in the code.** Names, colours, logos and domains come from a file the project gives, or from a question to the user.
- **No real people or customers** in examples, tests and pictures.

## Web apps

Start from `shared/web/template` and follow [`shared/web/README.md`](shared/web/README.md). An app has an `app.json`, a `Dockerfile` and tests that run offline. `node shared/web/app.mjs test <app dir>` must pass before a pull request.

## Thumbnails

Two pictures, `light.webp` and `dark.webp`, 1200 x 750 pixels, under 150 KB each. Show the app or its result with made-up data, in type that can still be read at a third of the size.

## Tests

```sh
cd shared && python3 -m unittest                                      # the Python clients
cd shared/web && node --test client/*.test.js worker/*.test.js        # the web base
node shared/web/app.mjs test skills/<name>/app                        # one web app
```

All of them are offline and free.

## When you add a skill

1. Add it to the table, the list under "Skill Categories" and the first table in [README.md](README.md). These are edited by hand.
2. Raise `version` in `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` and `.claude-plugin/marketplace.json`, the same number in all three.
