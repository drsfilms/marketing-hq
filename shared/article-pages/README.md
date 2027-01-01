# Article pages

Puts one finished article on a site as one static page, without rebuilding or releasing the site itself.

`build.py` reads `<articles>/<slug>/final.md`, copies the header and footer from an article that is live now, and writes
a folder with the pages and a `wrangler.json`. The Worker it describes has no code, only files, and answers only at the
exact address of each article (`<host>/learn/<slug>`). No other page can change. `--help` has the full command.

**`final.md`** has three parts split by `---`: a note for the team (never published), the head block (`# heading`,
`**Title**`, `**Meta**`, `**Slug:**`), and the body, which starts with a `By <name>` line (a credit may follow after ` · `; a blog post has the name alone).

**Going live.** Deploying is publishing: it needs the owner's yes for each article. From the build folder:

```
npx wrangler@4.177.0 deploy --dry-run
npx wrangler@4.177.0 deploy
```

- One deploy replaces the whole Worker. Name every article that is already live here in each build, or it goes away.
- To take an article down, build without it and deploy; with none left, delete the Worker.
- To take a page of the site itself off for a while, add `--away <slug>=/learn/<another page>`: readers get a temporary
  redirect (302). Deploying without it brings the page back. `--like` must name a page that stays.
- After the site itself is released with a new header or footer, build and deploy again. To have that build ready
  before the release, give `--like` a page of the staged site instead of an address.
- When the site's own release holds the article, drop it here, or this copy keeps answering first.
- The page is not in the site's sitemap and nothing links to it until the site adds both.
