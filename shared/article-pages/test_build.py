import datetime
import json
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
    def test_address_is_exact(self):
        cfg = build.config(["one", "two"], HOST)
        self.assertEqual([r["pattern"] for r in cfg["routes"]], ["example.com/learn/one*", "example.com/learn/two*"])
        self.assertFalse(cfg["workers_dev"] or cfg["preview_urls"])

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
