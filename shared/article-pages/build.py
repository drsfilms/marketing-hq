#!/usr/bin/env python3
"""Build article pages, and the Worker config that serves them, from <articles>/<slug>/final.md.

  python3 -B build.py --brand <site repo>/brand.json --articles <folder> --like /learn/<a live article> \\
    --date YYYY-MM-DD --out <new folder> [--away <slug>=/learn/<other>] <slug> [<slug> ...]

The header and footer are copied from the live article named in --like, so a build
matches the site it joins. --like also takes a file: a page of the staged next
release, for a build that goes out right after it. The host comes from brand.json only. Nothing here
deploys. Markdown this builder does not know is an error, never a guess.
"""
import argparse
import datetime
import html
import json
import pathlib
import re
import sys
import urllib.request

WORKER = "article-pages"


def die(msg):
    sys.exit(f"STOP: {msg}")


def inline(text, host):
    """Links only. Everything else is escaped as plain text."""
    out, last = [], 0
    for m in re.finditer(r"\[([^\]]+)\]\((\S+?)\)", text):
        out.append(html.escape(text[last:m.start()], quote=False))
        href = m.group(2).removeprefix(f"https://{host}")
        if href.startswith("/learn/"):
            href = href.rstrip("/")
        out.append(f'<a href="{html.escape(href)}">{html.escape(m.group(1), quote=False)}</a>')
        last = m.end()
    out.append(html.escape(text[last:], quote=False))
    joined = "".join(out)
    if re.search(r"\*\*|(?<!\w)_\w|`|!\[", joined):
        die(f"markdown this builder does not know: {text[:80]}")
    return joined


def body_html(md, host):
    out = []
    for block in re.split(r"\n\s*\n", md.strip()):
        lines = block.strip().split("\n")
        if lines[0].startswith("## "):
            if len(lines) != 1:
                die(f"text glued to a heading: {lines[0]}")
            out.append(f"<h2>{inline(lines[0][3:], host)}</h2>")
        elif lines[0].startswith("> "):
            if not all(l.startswith("> ") for l in lines):
                die(f"broken quote: {lines[0][:60]}")
            out.append("<blockquote>")
            out += [f"<p>{inline(l[2:], host)}</p>" for l in lines]
            out.append("</blockquote>")
        elif re.match(r"1\. ", lines[0]):
            items = [re.fullmatch(r"\d+\. (.+)", l) for l in lines]
            if not all(items):
                die(f"broken numbered list: {lines[0][:60]}")
            out += ["<ol>", *(f"<li>{inline(m.group(1), host)}</li>" for m in items), "</ol>"]
        elif lines[0].startswith("- "):
            items = [re.fullmatch(r"- (?:\[ \] )?(.+)", l) for l in lines]
            if not all(items):
                die(f"broken list: {lines[0][:60]}")
            out += ["<ul>", *(f"<li>{inline(m.group(1), host)}</li>" for m in items), "</ul>"]
        elif re.match(r"[#>|<*]", lines[0]):
            die(f"markdown this builder does not know: {lines[0][:60]}")
        else:
            out.append(f"<p>{inline(' '.join(lines), host)}</p>")
    return "\n".join("    " + l for l in out)


def read_article(folder, slug, host):
    text = (folder / slug / "final.md").read_text(encoding="utf-8")
    parts = re.split(r"(?m)^---$", text, maxsplit=2)
    if len(parts) != 3:
        die(f"{slug}: final.md needs a note, the head block and the body, split by ---")
    _, head, body = parts

    def field(pattern, name):
        found = re.findall(pattern, head, re.M)
        if len(found) != 1:
            die(f"{slug}: expected one {name}, found {len(found)}")
        return found[0].strip()

    title = field(r"^\*\*Title[^*]*\*\*(.+)$", "Title")
    meta = field(r"^\*\*Meta[^*]*\*\*(.+)$", "Meta")
    path = field(r"^\*\*Slug:\*\*(.+)$", "Slug")
    h1 = field(r"^# (.+)$", "heading")
    if path != f"/learn/{slug}":
        die(f"{slug}: Slug line says {path}")
    if len(title) > 60 or len(meta) > 160:
        die(f"{slug}: title {len(title)} or meta {len(meta)} is too long")
    byline, _, rest = body.strip().partition("\n")
    author = re.fullmatch(r"By ([^·]+?)(?: · .+)?", byline.strip())
    if not author or len(author.group(1)) > 60:
        die(f"{slug}: the body must start with the byline")
    if chr(0x2014) in head + body:
        die(f"{slug}: em dash")
    return dict(title=title, meta=meta, path=path, h1=h1, byline=byline, author=author.group(1), body=body_html(rest, host))


def chrome(host, like):
    """The header and footer of a live page, or of a page in a staged copy of the next release."""
    if pathlib.Path(like).is_file():
        page = pathlib.Path(like).read_text(encoding="utf-8")
        if "<brand>" in page or "&lt;brand&gt;" in page:
            die(f"{like} is a source page, stage the site first")
    else:
        req = urllib.request.Request(f"https://{host}{like}", headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            page = r.read().decode("utf-8")
    header = re.findall(r'(?s)<header class="nav">.*?</header>', page)
    footer = re.findall(r"(?s)<footer>.*?</footer>", page)
    if len(header) != 1 or len(footer) != 1:
        die("the live page's header or footer changed shape")
    return header[0], footer[0]


def render(a, date, host, header, footer):
    url = f"https://{host}{a['path']}"
    e = lambda s: html.escape(s, quote=True)
    ld = {
        "@context": "https://schema.org",
        "@type": "Article",
        "@id": f"{url}#article",
        "headline": a["h1"],
        "mainEntityOfPage": url,
        "url": url,
        "dateModified": date.isoformat(),
        "author": {"@type": "Person", "name": a["author"]},
        "publisher": {"@id": f"https://{host}/#organization"},
        "inLanguage": "en",
    }
    shown = f"{date.day} {date:%B} {date.year}"
    poster = f"https://{host}/media/one-line-poster.jpg"
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>{html.escape(a['title'], quote=False)}</title>
<meta name="description" content="{e(a['meta'])}">
<link rel="canonical" href="{url}">
<meta property="og:type" content="article">
<meta property="og:url" content="{url}">
<meta property="og:title" content="{e(a['title'])}">
<meta property="og:description" content="{e(a['meta'])}">
<meta property="og:image" content="{poster}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/media/one-line-poster.jpg" type="image/jpeg">
<link rel="stylesheet" href="/fonts/fonts.css">
<link rel="stylesheet" href="/styles.css">
<script src="/brand.js" defer></script>
<script type="application/ld+json">
{json.dumps(ld, indent=2, ensure_ascii=False)}
</script>
</head>
<body>

{header}
<main>
<article class="learn">
  <div class="wrap">
    <h1>{html.escape(a['h1'], quote=False)}</h1>
    <p class="byline"><em>{html.escape(a['byline'], quote=False)}</em></p>
    <p class="byline">Updated <time datetime="{date.isoformat()}">{shown}</time></p>
{a['body']}
  </div>
</article>
</main>
{footer}
</body>
</html>
"""


def config(slugs, host):
    """One exact address per article, so no other page of the site can change."""
    return {
        "name": WORKER,
        "compatibility_date": "2026-12-01",
        "workers_dev": False,
        "preview_urls": False,
        "assets": {"directory": "./assets"},
        "routes": [{"pattern": f"{host}/learn/{s}*", "zone_name": host} for s in slugs],
    }


def away(pairs, slugs):
    """Lines for the Worker's _redirects file: a page taken off for now sends readers to another page (302)."""
    out = {}
    for pair in pairs:
        slug, _, target = pair.partition("=")
        if not re.fullmatch(r"[a-z0-9-]+", slug) or not re.fullmatch(r"/[a-z0-9/-]*", target):
            die(f"--away wants <slug>=/path, not {pair}")
        if slug in slugs or slug in out:
            die(f"{slug} is named twice")
        out[slug] = target
    for slug, target in out.items():
        if target.removeprefix("/learn/") in out:
            die(f"{slug} points to a page that is away too")
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--brand", required=True, type=pathlib.Path)
    p.add_argument("--articles", required=True, type=pathlib.Path)
    p.add_argument("--like", required=True)
    p.add_argument("--date", required=True, type=datetime.date.fromisoformat)
    p.add_argument("--out", required=True, type=pathlib.Path)
    p.add_argument("--away", action="append", default=[], metavar="SLUG=/PATH")
    p.add_argument("slugs", nargs="*")
    a = p.parse_args()
    gone = away(a.away, a.slugs)
    if not a.slugs and not gone:
        die("name an article or an --away page")
    host = json.loads(a.brand.read_text())["domain"]
    if a.out.exists():
        die(f"{a.out} exists, use a new folder")
    header, footer = chrome(host, a.like)
    pages = {s: render(read_article(a.articles, s, host), a.date, host, header, footer) for s in a.slugs}
    (a.out / "assets" / "learn").mkdir(parents=True)
    for slug, page in pages.items():
        (a.out / "assets" / "learn" / f"{slug}.html").write_text(page, encoding="utf-8")
        print(f"built /learn/{slug} ({len(page)} bytes)")
    if gone:
        rules = [f"/learn/{s}{end} {t} 302" for s, t in gone.items() for end in ("", "/", ".html")]
        (a.out / "assets" / "_redirects").write_text("\n".join(rules) + "\n")
        print("\n".join(f"away  /learn/{s} -> {t}" for s, t in gone.items()))
    (a.out / "wrangler.json").write_text(json.dumps(config([*a.slugs, *gone], host), indent=2) + "\n")


if __name__ == "__main__":
    main()
