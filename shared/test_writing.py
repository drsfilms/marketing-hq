"""Offline tests for the writing rules: no network, no key, no spend. Run: python3 shared/test_writing.py"""
import contextlib, io, json, os, sys, tempfile, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import media, writing
from writing import WritingError

REAL_CODEX = writing.codex


def answer(text, tokens=(1000, 1000), end="stop"):
    return "application/json", {}, json.dumps({"id": "r", "choices": [{"message": {"content": text}, "finish_reason": end}],
                                               "usage": {"prompt_tokens": tokens[0], "completion_tokens": tokens[1]}}).encode()


class Check(unittest.TestCase):
    def test_examples(self):
        cfg = writing.load(HERE)
        with open(os.path.join(HERE, "writing-examples.json"), encoding="utf-8") as f:
            for e in json.load(f):
                self.assertEqual([x["id"] for x in writing.check(e["text"], cfg)], e["finds"], e["text"])

    def test_line_and_order(self):
        found = writing.check("A seamless day.\nNo.\nWe wait \u2014 again.", writing.load(HERE))
        self.assertEqual([(f["level"], f["line"]) for f in found], [("block", 3), ("fix", 1)])

    def test_strict(self):
        cfg = writing.load(tempfile.gettempdir())
        writing.merge(cfg, {"strict": True})
        self.assertEqual([f["level"] for f in writing.check('A seamless day. He said "seamless".', cfg)], ["block"])

    def test_misquoted(self):
        facts = 'She wrote: “i dont wait for nobody on set”.'
        self.assertEqual(writing.misquoted('He said "I dont wait for nobody on set."', facts), [])
        self.assertEqual(writing.misquoted('It is called "Set day".', facts), [])
        self.assertEqual([f["id"] for f in writing.misquoted('He said "I never wait for anybody on set."', facts)], ["misquoted"])

    def test_project_file(self):
        with tempfile.TemporaryDirectory() as d:
            own = os.path.join(d, "marketing-writing.json")
            with open(own, "w") as f:
                json.dump({"allow": ["Seamless"], "rules": ["Write we."], "kinds": {"post": ["40 words."], "memo": ["Short."]},
                           "find": [{"id": "price", "level": "block", "why": "no prices", "match": "\\$\\d"}]}, f)
            os.mkdir(os.path.join(d, "sub"))
            cfg = writing.load(os.path.join(d, "sub"))
            self.assertEqual([f["id"] for f in writing.check("A seamless $5 day.", cfg)], ["price"])
            self.assertIn("- 40 words.", writing.rules("post", cfg))
            self.assertIn("- Write we.\n- Short.", writing.rules("memo", cfg))
            for bad in ({"rule": []}, {"writer": ["nobody"]}, {"find": [{"id": "x", "level": "no", "why": "y", "match": "z"}]}):
                with open(own, "w") as f:
                    json.dump(bad, f)
                with self.assertRaises(WritingError):
                    writing.load(d)


class Blog(unittest.TestCase):
    def test_blog(self):
        cfg = writing.load(HERE)
        text = writing.rules("blog", cfg)
        for part in ("not a record", "Never name the author", "open inside the situation", "Nothing is made up", "Nobody may be recognised", "not a log of actions"):
            self.assertIn(part, text)
        self.assertNotIn("Never name the author", writing.rules("article", cfg))
        writing.merge(cfg, {"find": [{"id": "author-name", "level": "block", "why": "not named", "match": "\\bjane doe\\b"}]})
        self.assertEqual([f["id"] for f in writing.check("Jane Doe lost the file.", cfg)], ["author-name"])


class Write(unittest.TestCase):
    def setUp(self):
        self.cfg, self.sent = writing.load(HERE), []
        self.answers = []
        p = mock.patch.object(media, "_venice", self.venice)
        p.start()
        self.addCleanup(p.stop)
        no_codex = mock.patch.object(writing, "codex", lambda: None)
        no_codex.start()
        self.addCleanup(no_codex.stop)
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("CLOUDFLARE_ACCOUNT_ID", None)

    def venice(self, path, body=None, paid=False, timeout=60, tries=4):
        self.assertTrue(paid)
        self.sent.append(body)
        a = self.answers.pop(0)
        if isinstance(a, Exception):
            raise a
        return a

    def go(self, **k):
        return writing.write("post", "The day costs 5 dollars.", self.cfg, k.pop("max_cost", 1), log=lambda s: None, **k)

    def models(self):
        return [b["model"] for b in self.sent]

    def test_clean_first_time(self):
        self.answers = [answer("A day costs 5 dollars."), answer('{"points": []}')]
        r = self.go()
        self.assertEqual(self.models(), ["openai-gpt-62-sol", "claude-sonnet-5-6"])
        self.assertEqual((r["text"], r["points"], r["problem"], r["usd"]), ("A day costs 5 dollars.", [], None, 0.024))
        self.assertIn("No long dash", self.sent[0]["messages"][0]["content"])

    def test_quote_given_in_the_ask(self):
        self.answers = [answer('Ask them "What are you waiting for?" first.'), answer('{"points": []}')]
        self.assertEqual(self.go(ask='Say it like this: "What are you waiting for?"')["found"], [])
        self.assertEqual(len(self.sent), 2)

    def test_both_checks_reach_the_second_version(self):
        self.answers = [answer("A seamless day costs 6 dollars."), answer('x {"points": [{"quote": "6", "wrong": "it is 5", "fix": "5"}]}'),
                        answer("A day costs 5 dollars."), answer('{"points": []}')]
        r = self.go()
        again = self.sent[2]["messages"][1]["content"]
        self.assertIn('"seamless": a stock phrase', again)
        self.assertIn('"6": it is 5. 5', again)
        self.assertEqual((r["text"], r["found"], r["points"]), ("A day costs 5 dollars.", [], []))

    def test_own_draft_is_kept(self):
        with self.assertRaisesRegex(WritingError, "needs a --draft"):
            self.go(own_draft=True)
        self.answers = [answer("We pay 5 a day"), answer('{"points": []}')]
        r = self.go(draft="We pay 5 a day", own_draft=True)
        self.assertEqual(r["text"], "We pay 5 a day")
        self.assertIn("return the draft unchanged", self.sent[0]["messages"][1]["content"])
        self.assertIn("reworded without need", self.sent[1]["messages"][0]["content"])

    def test_subscription_first(self):
        with tempfile.TemporaryDirectory() as d:
            exe = os.path.join(d, "codex")
            with open(exe, "w") as f:
                f.write("""#!/bin/sh
if [ "$1" = login ]; then echo "Logged in using ${LOGIN:-ChatGPT}"; exit; fi
[ -z "$OPENAI_API_KEY" ] || exit 9
while [ "$1" != -o ]; do shift; done
[ -n "$DOWN" ] || { grep -c "Do not run commands" >/dev/null && echo "A day costs 5 dollars." > "$2"; }
""")
            os.chmod(exe, 0o755)
            os.environ.update(PATH=d + os.pathsep + os.environ["PATH"], OPENAI_API_KEY="x")
            with mock.patch.object(writing, "codex", REAL_CODEX.__wrapped__):
                r = self.go(max_cost=0, reader=False)
                self.assertEqual((r["text"], r["model"], r["usd"], self.sent), ("A day costs 5 dollars.", "gpt-6.3-astra", 0, []))
                self.assertEqual(writing.estimate("post", "x", self.cfg, reader=False), (0, 0))
                os.environ["DOWN"] = "1"
                with self.assertRaisesRegex(WritingError, "Codex.*limit of"):
                    self.go(max_cost=0, reader=False)
                os.environ["LOGIN"] = "an API key"  # billed per use: not taken
                self.assertIsNone(writing.codex())

    def test_what_is_left_is_told(self):
        point = answer('{"points": [{"quote": "6", "wrong": "it is 5"}]}')
        self.answers = [answer("6 dollars \u2014 cheap."), point, answer("6 dollars, cheap."), point, answer("6 dollars \u2014 cheap."), point]
        r = self.go()
        self.assertEqual(([f["id"] for f in r["found"]], len(r["points"]), len(self.sent)), ([], 1, 6))
        self.assertEqual(r["text"], "6 dollars, cheap.")  # the best version, not the last one

    def test_next_model_and_reader_of_another_family(self):
        self.answers = [media.Skip("HTTP 500"), answer("", end="length"), answer("Ok."), answer('{"points": []}')]
        r = self.go()
        self.assertEqual(self.models(), ["openai-gpt-62-sol", "openai-gpt-61-sol", "claude-sonnet-5-6", "claude-opus-5-6"])
        self.assertEqual((r["model"], r["reader"]), ("claude-sonnet-5.6", "claude-opus-5.6"))

    def test_gateway_takes_over(self):
        self.answers = [media.Skip("out of credits", down=True)]
        with mock.patch.object(writing, "_gateway", side_effect=[answer("Ok.")[2], answer('{"points": []}')[2]]) as g:
            r = self.go()
        self.assertEqual([c.args[0]["model"] for c in g.call_args_list], ["openai/gpt-6.2-sol", "anthropic/claude-sonnet-5.6"])
        self.assertEqual((len(self.sent), r["text"]), (1, "Ok."))

    def test_limit(self):
        with self.assertRaisesRegex(WritingError, "too low"):
            self.go(max_cost=0.01)
        self.assertEqual(self.sent, [])
        self.answers = [answer("Ok.", (1000, 5000))]
        r = self.go(max_cost=0.065)  # enough to write, not to read
        self.assertEqual((r["text"], r["points"]), ("Ok.", None))
        self.assertIn("not read by a second model", r["problem"])

    def test_reader_answer_unreadable(self):
        self.answers = [answer("Ok."), answer("I like it")]
        self.assertIn("could not be read", self.go()["problem"])

    def test_command_line(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "a.md")
            with open(f, "w") as x:
                x.write("Wait \u2014 what?")
            with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaises(SystemExit) as e:
                writing.main(["check", f])
            self.assertEqual((e.exception.code, "MUST FIX: line 1" in out.getvalue()), (1, True))
            with contextlib.redirect_stdout(io.StringIO()) as out:
                writing.main(["write", "--kind", "post", "--draft", f, "--dry-run"])
            self.assertIn("at most $", out.getvalue())
            with self.assertRaisesRegex(SystemExit, "--max-cost"):
                writing.main(["write", "--kind", "post", "--draft", f])
        self.assertEqual(self.sent, [])


if __name__ == "__main__":
    unittest.main()
