"""Offline tests for the Zernio client: no network, no key, nothing posted. Run: python3 shared/test_zernio.py"""
import contextlib, copy, datetime as dt, io, json, os, sys, tempfile, unittest, urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import zernio
from zernio import ZernioError

ACCTS = [{"id": "a" * 24, "platform": "tiktok", "username": "one", "status": "connected"},
         {"id": "b" * 24, "platform": "instagram", "username": "one", "status": "connected"},
         {"id": "c" * 24, "platform": "instagram", "username": "two", "status": "connected"}]
DRAFT = {"id": "p1", "status": "draft", "content": "hello", "mediaItems": [{"url": "https://m/1.mp4"}], "recycling": None,
         "platforms": [{"platform": "tiktok", "accountId": "a" * 24, "username": "one", "status": "pending", "customContent": None,
                        "customMedia": [], "platformOptions": {"videoMadeWithAi": True}, "scheduledFor": None}]}
T = "2027-01-05T17:00:00Z"


class Api(unittest.TestCase):
    def setUp(self):
        self.calls, self.post = [], copy.deepcopy(DRAFT)
        p = mock.patch.object(zernio, "_http", self.http)
        p.start()
        self.addCleanup(p.stop)

    def http(self, method, path, body=None, key=None, tries=4):
        self.calls.append((method, path, body))
        if method == "PATCH":
            return {**self.post, "status": "scheduled", "scheduledFor": body.get("scheduledFor")}
        if method == "POST" and path == "/posts":
            return {**self.post, "status": "draft"}
        if path == "/posts/validations":
            return {"valid": True, "issues": []}
        return self.post

    def writes(self):
        return [c for c in self.calls if c[0] == "PATCH"]


class Approval(Api):
    def test_right_code_schedules(self):
        zernio.publish("p1", T, zernio.approval_code(self.post, T))
        self.assertEqual(self.writes(), [("PATCH", "/posts/p1", {"isDraft": False, "scheduledFor": T})])

    def test_now(self):
        zernio.publish("p1", "now", zernio.approval_code(self.post, "now"))
        self.assertEqual(self.writes()[0][2], {"isDraft": False, "publishNow": True})

    def test_any_change_after_the_yes_is_refused(self):
        code = zernio.approval_code(self.post, T)

        def text(p): p["content"] = "other"
        def media(p): p["mediaItems"][0]["url"] = "https://m/2.mp4"
        def account(p): p["platforms"][0]["accountId"] = "c" * 24
        def option(p): p["platforms"][0]["platformOptions"] = {}
        def own_text(p): p["platforms"][0]["customContent"] = "x"
        def own_time(p): p["platforms"][0]["scheduledFor"] = "2027-01-01T00:00:00Z"
        def repeats(p): p["recycling"] = {"enabled": True, "gap": 1}
        for change in (text, media, account, option, own_text, own_time, repeats):
            with self.subTest(change.__name__):
                self.post = copy.deepcopy(DRAFT)
                change(self.post)
                with self.assertRaisesRegex(ZernioError, "does not match"):
                    zernio.publish("p1", T, code)
        self.post = copy.deepcopy(DRAFT)
        for time_ in ("now", "2027-01-05T18:00:00Z"):
            with self.assertRaisesRegex(ZernioError, "does not match"):
                zernio.publish("p1", time_, code)
        self.assertEqual(self.writes(), [])

    def test_only_a_draft_can_go_out(self):
        self.post["status"] = "scheduled"
        with self.assertRaisesRegex(ZernioError, "not a draft"):
            zernio.publish("p1", T, zernio.approval_code(self.post, T))
        self.assertEqual(self.writes(), [])

    def test_x_costs_money(self):
        self.post["platforms"][0]["platform"] = "twitter"
        code = zernio.approval_code(self.post, T)
        with self.assertRaisesRegex(ZernioError, "costs money"):
            zernio.publish("p1", T, code)
        self.assertEqual(self.writes(), [])
        zernio.publish("p1", T, code, pay_x=True)
        self.assertEqual(len(self.writes()), 1)

    def test_draft_command_never_publishes(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "post.json")
            with open(f, "w") as h:
                json.dump({"text": "hi", "media": ["https://m/1.mp4"], "to": ["tiktok"]}, h)
            with mock.patch.object(zernio, "accounts", lambda: ACCTS), contextlib.redirect_stdout(io.StringIO()):
                zernio.main(["draft", f])
        body = [c[2] for c in self.calls if c[:2] == ("POST", "/posts")][0]
        self.assertIs(body["isDraft"], True)
        self.assertFalse({"publishNow", "scheduledFor", "queuedFromProfile"} & set(body))


    def test_draft_stops_at_text_that_must_be_fixed(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "post.json")
            for post in ({"text": "wait \u2014 what", "to": ["tiktok"]}, {"text": "ok", "to": [{"account": "tiktok", "text": "Hi [Your Name]"}]}):
                with open(f, "w") as h:
                    json.dump(post, h)
                with contextlib.redirect_stdout(io.StringIO()) as out, self.assertRaisesRegex(SystemExit, "fix the text"):
                    zernio.main(["draft", f])
                self.assertIn("MUST FIX", out.getvalue())
            self.assertEqual(self.calls, [])
            with open(os.path.join(d, "marketing-writing.json"), "w") as h:
                json.dump({"allow": ["\u2014"]}, h)
            with open(f, "w") as h:
                json.dump({"text": "wait \u2014 what", "to": ["tiktok"]}, h)
            with mock.patch.object(zernio, "accounts", lambda: ACCTS), contextlib.redirect_stdout(io.StringIO()):
                zernio.main(["draft", f])
        self.assertEqual(len([c for c in self.calls if c[:2] == ("POST", "/posts")]), 1)


class Build(unittest.TestCase):
    def test_accounts_media_and_own_text(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "a.mp4"), "w").close()
            body = zernio.build({"text": "t", "media": ["a.mp4", "https://m/b.png"],
                                 "to": ["tiktok", {"account": "instagram:@Two", "text": "ig", "options": {"isAiGenerated": True}}]},
                                d, ACCTS, put=lambda p: "https://up/" + os.path.basename(p))
        self.assertEqual(body["mediaItems"], [{"url": "https://up/a.mp4"}, {"url": "https://m/b.png"}])
        self.assertEqual(body["platforms"], [
            {"platform": "tiktok", "accountId": "a" * 24},
            {"platform": "instagram", "accountId": "c" * 24, "customContent": "ig", "platformOptions": {"isAiGenerated": True}}])

    def test_refusals(self):
        for spec, why in (({"to": ["instagram"]}, "more than one"), ({"to": ["youtube"]}, "no connected"), ({"text": "x"}, "needs"),
                          ({"to": ["tiktok", "tiktok:one"]}, "twice"), ({"to": ["tiktok"], "media": ["gone.mp4"]}, "no such file"),
                          ({"to": ["tiktok"], "publishNow": True}, "unknown field")):
            with self.subTest(why), self.assertRaisesRegex(ZernioError, why):
                zernio.build(spec, ".", ACCTS, put=self.fail)

    def test_an_account_that_lost_its_login(self):
        for bad in ({"status": "disconnected"}, {"needsReconnection": True}):
            with self.assertRaisesRegex(ZernioError, "connected again"):
                zernio.find_account("tiktok", [{**ACCTS[0], **bad}])


class When(unittest.TestCase):
    clock = dt.datetime(2027, 1, 5, 12, tzinfo=dt.timezone.utc)

    def test_timezones(self):
        for at, tz in (("2027-01-05T09:00", "America/Los_Angeles"), ("2027-01-05T17:00:00Z", None), ("2027-01-05T18:00+01:00", None)):
            self.assertEqual(zernio.when(at, tz, clock=self.clock), T)

    def test_refusals(self):
        for a in (("2027-01-05T09:00", None), ("2027-01-05T11:00Z", None), ("2027-01-05T12:01Z", None), ("soon", None),
                  ("2027-01-05T19:00", "Mars/Base"), (None, None), ("2027-01-05T19:00Z", None, True)):
            with self.subTest(a), self.assertRaises(ZernioError):
                zernio.when(*a, clock=self.clock)


class Http(unittest.TestCase):
    def send(self, method, key=None, code=503):
        sent = []

        def urlopen(req, timeout=None):
            sent.append(req)
            raise urllib.error.HTTPError(req.full_url, code, "", {}, io.BytesIO(b'{"error":{"code":"c","message":"m"}}'))
        with mock.patch("urllib.request.urlopen", urlopen), mock.patch("time.sleep"), \
                mock.patch.dict(os.environ, {"ZERNIO_API_KEY": "sk_secret"}):
            with self.assertRaises(ZernioError) as e:
                zernio._http(method, "/x", {}, key)
        self.assertNotIn("sk_secret", str(e.exception))
        return len(sent)

    def test_a_publish_is_never_sent_twice(self):
        self.assertEqual(self.send("PATCH"), 1)
        self.assertEqual(self.send("DELETE"), 1)
        self.assertEqual(self.send("POST"), 1)

    def test_safe_requests_are_retried(self):
        self.assertEqual(self.send("GET"), 4)
        self.assertEqual(self.send("POST", key="k"), 4)
        self.assertEqual(self.send("GET", code=400), 1)


if __name__ == "__main__":
    unittest.main()
