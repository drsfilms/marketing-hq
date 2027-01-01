import datetime
import json
import pathlib
import tempfile
import unittest

import build

HOST = "example.com"


class BodyTests(unittest.TestCase):
    def test_blocks(self):
        md = '## A question?\n\nText & [a guide](https://example.com/learn/x/).\n\n> "Quoted."\n> Me, email\n\n1. One\n2. Two\n\n- [ ] Box'
        out = build.body_html(md, HOST)
        self.assertIn("<h2>A question?</h2>", out)
        self.assertIn('Text &amp; <a href="/learn/x">a guide</a>.', out)
        self.assertEqual(out.count("<blockquote>"), 1)
        self.assertIn("<li>Two</li>", out)
        self.assertIn("<li>Box</li>", out)

    def test_unknown_markdown_stops(self):
        for md in ("### Deep", "**bold** text", "| a | b |", "<b>x</b>"):
            with self.assertRaises(SystemExit, msg=md):
                build.body_html(md, HOST)


class PageTests(unittest.TestCase):
    def read(self, byline):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "one"
            p.mkdir()
            (p / "final.md").write_text(f"note\n\n---\n\n# H\n\n**Title:** T\n\n**Meta:** M\n\n**Slug:** /learn/one\n\n---\n\n{byline}\n\nText.\n")
            return build.read_article(pathlib.Path(d), "one", HOST)

    def test_byline(self):
        self.assertEqual(self.read("By A B")["author"], "A B")
        self.assertEqual(self.read("By A B · Producer of X")["author"], "A B")
        for bad in ("Text without a byline.", "By the time the money came we had waited for two months and nobody had said a word."):
            with self.assertRaises(SystemExit, msg=bad):
                self.read(bad)

    def test_address_is_exact(self):
        cfg = build.config(["one", "two"], HOST)
        self.assertEqual([r["pattern"] for r in cfg["routes"]], ["example.com/learn/one*", "example.com/learn/two*"])
        self.assertFalse(cfg["workers_dev"] or cfg["preview_urls"])

    def test_header_and_footer_from_a_staged_page(self):
        with tempfile.TemporaryDirectory() as d:
            page = pathlib.Path(d) / "x.html"
            page.write_text('<header class="nav">new</header><main>old</main><footer>f</footer>')
            self.assertEqual(build.chrome(HOST, str(page)), ('<header class="nav">new</header>', "<footer>f</footer>"))
            page.write_text('<header class="nav">&lt;brand&gt;</header><footer>f</footer>')
            with self.assertRaises(SystemExit):
                build.chrome(HOST, str(page))

    def test_away(self):
        self.assertEqual(build.away(["one=/learn/two"], ["three"]), {"one": "/learn/two"})
        for bad in (["one"], ["one=https://elsewhere.example"], ["one=/a", "one=/b"], ["three=/a"], ["one=/learn/two", "two=/a"]):
            with self.assertRaises(SystemExit, msg=bad):
                build.away(bad, ["three"])

    def test_page(self):
        a = dict(title="T", meta='M "q"', path="/learn/one", h1="H", byline="By A B · Producer", author="A B", body="")
        page = build.render(a, datetime.date(2026, 12, 30), HOST, "<header></header>", "<footer></footer>")
        self.assertIn('content="M &quot;q&quot;"', page)
        self.assertIn("30 December 2026", page)
        ld = json.loads(page.split('ld+json">')[1].split("</script>")[0])
        self.assertEqual(ld["url"], "https://example.com/learn/one")
        self.assertEqual(ld["author"]["name"], "A B")


if __name__ == "__main__":
    unittest.main()
