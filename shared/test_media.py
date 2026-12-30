"""Offline tests for the model router: no network, no key, no spend. Run: python3 shared/test_media.py"""
import io, json, os, sys, tempfile, unittest, urllib.error
from concurrent.futures import ThreadPoolExecutor
from email.message import Message

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import media, monid
from media import Req
from monid import MonidError

PNG, MP4 = b"\x89PNG" + b"0" * 2000, b"0000ftyp" + b"0" * 2000
VENICE_PRICES = {i: {"resolutions": {"1K": {"usd": 0.13}, "2K": {"usd": 0.15}}, "inputImages": {"included": 1, "additional": {"usd": 0.01}}}
                 for i in ("nano-banana-3", "nano-banana-3-edit", "nano-banana-2-1", "nano-banana-2-1-edit")}


class Answer(io.BytesIO):
    def __init__(self, data, ctype="application/json"):
        super().__init__(data if isinstance(data, bytes) else json.dumps(data).encode())
        self.headers = Message()
        self.headers["content-type"] = ctype


def write(path, data):
    with open(path, "wb") as f:
        f.write(data)


def http_error(code, body):
    return urllib.error.HTTPError("https://x", code, "no", Message(), io.BytesIO(json.dumps(body).encode()))


class Router(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.dir = t.name
        self.sent, self.monid_runs, self.venice, self.topview = [], [], {}, {}
        real = [(media, "_send"), (media, "_wait"), (media, "_venice_images"), (media, "_venice_quote")] + \
            [(monid, k) for k in ("estimate", "balance", "run", "upload", "download", "save_file")] + [(media.time, "sleep")]
        for o, k in real:
            self.addCleanup(setattr, o, k, getattr(o, k))
        media._send, media._wait, media.time.sleep = self.send, lambda n: None, lambda s: None
        media._venice_images = lambda: VENICE_PRICES
        media._venice_quote = lambda model, seconds, res, aspect, mute: 0.05 * seconds
        monid.estimate = lambda p, e, body=None, **k: 0.5 if "video" in e else 0.06
        monid.balance = lambda: 9.0
        monid.upload = lambda f, remote, ttl="1d": "https://sfs/" + remote
        monid.run = self.monid_run
        monid.download = lambda url, path, min_bytes=1: write(path, MP4)
        monid.save_file = lambda out, path, *k, **kw: write(path, PNG)
        self.ref = os.path.join(self.dir, "ref.png")
        with open(self.ref, "wb") as f:
            f.write(PNG)

    def send(self, url, body=None, headers=None, timeout=60, method=None):
        self.sent.append((url, body))
        table, base = (self.venice, media.VENICE) if url.startswith(media.VENICE) else (self.topview, media.TOPVIEW)
        for path, answers in table.items():
            if url.startswith(base + path) or path in url:
                a = answers.pop(0) if isinstance(answers, list) and len(answers) > 1 else answers[0] if isinstance(answers, list) else answers
                if isinstance(a, Exception):
                    raise a
                return Answer(*a) if isinstance(a, tuple) else Answer(a)
        raise http_error(401, {"error": "Authentication failed"})

    def monid_run(self, provider, endpoint, *, body, max_cost, state=None, ledger=None, **k):
        self.monid_runs.append((endpoint, body, max_cost))
        with open(ledger, "a") as f:
            f.write(json.dumps({"runId": f"m{len(self.monid_runs)}", "usd": 0.06}) + "\n")
        return {}

    def media(self, max_cost=5, **own):
        if own:
            with open(os.path.join(self.dir, "marketing-models.json"), "w") as f:
                json.dump(own, f)
        return media.Media(self.dir, max_cost, log=lambda *a: None)

    def out(self, name="a.png"):
        return os.path.join(self.dir, name)

    def paths(self):
        return [u.split("/api/v1")[-1].split("topview.ai")[-1].split("?")[0] for u, _ in self.sent]

    # ---- config
    def test_project_file_changes_one_step_only(self):
        m = self.media(steps={"story.still": {"model": "krea-3"}, "story.clip": {"providers": ["monid"]}})
        self.assertEqual(m.chain("story.still")[0], ("venice", "krea-3", "1K"))
        self.assertEqual(m.chain("story.clip"), [("monid", "seedance-2.5", "480p")])
        self.assertEqual(m.chain("ad.final")[0], ("venice", "nano-banana-3", "2K"))

    def test_project_file_with_a_typo_stops(self):
        with self.assertRaisesRegex(MonidError, "unknown model nano"):
            self.media(steps={"ad.final": {"model": "nano"}})

    def test_every_default_step_ends_on_monid(self):
        m = self.media()
        for step in m.cfg["steps"]:
            self.assertIn("monid", [p for p, _, _ in m.chain(step)], step)

    # ---- which provider
    def test_venice_makes_it(self):
        self.venice = {"/image/multi-edit": (PNG, "image/png")}
        m = self.media()
        self.assertEqual(m.make("story.still", "s", self.out(), Req("p", [self.ref] * 3, "9:16")), ("venice", "nano-banana-3"))
        body = self.sent[-1][1]
        self.assertEqual((body["modelId"], body["aspect_ratio"], body["resolution"], len(body["images"])), ("nano-banana-3-edit", "9:16", "1K", 3))
        self.assertAlmostEqual(monid.spent(m.ledger), 0.15)  # 0.13 + 2 more references
        self.assertEqual(self.monid_runs, [])

    def test_no_keys_goes_to_monid_and_asks_the_others_once(self):
        m = self.media()
        for k in "ab":
            self.assertEqual(m.make("story.still", k, self.out(k), Req("p", [self.ref], "9:16")), ("monid", "nano-banana-2.1"))
        self.assertEqual(self.paths().count("/image/multi-edit"), 1)
        self.assertEqual(self.monid_runs[0][0], "/v1/image/nano-banana-2.1-edit")

    def test_credits_run_out_in_the_middle(self):
        self.venice = {"/image/multi-edit": [(PNG, "image/png"), http_error(402, {"error": "Insufficient balance"})]}
        m = self.media()
        got = [m.make("story.still", str(k), self.out(str(k)), Req(f"p{k}", [self.ref], "9:16"))[0] for k in range(3)]
        self.assertEqual(got, ["venice", "monid", "monid"])

    def test_topview_ultra_credits_are_not_enough(self):
        self.topview = {"/v1/upload/credential": {"code": "200", "result": {"fileId": "f", "uploadUrl": media.TOPVIEW + "/put"}},
                        "/v1/upload/check": {"code": "200", "result": True}, "/put": {},
                        "/v1/common_task/image_edit/task/submit": {"code": "4100", "message": "credit not enough"}}
        m = self.media(providers=["topview", "monid"])
        self.assertEqual(m.make("story.still", "s", self.out(), Req("p", [self.ref], "9:16"))[0], "monid")
        self.assertIn("Ultra", m.down["topview"])

    def test_refused_content_is_not_sent_elsewhere(self):
        self.venice = {"/image/multi-edit": http_error(422, {"error": "content policy violation"})}
        with self.assertRaisesRegex(MonidError, "refused the content"):
            self.media().make("story.still", "s", self.out(), Req("p", [self.ref], "9:16"))
        self.assertEqual(self.monid_runs, [])

    def test_lost_answer_to_a_paid_call_is_not_repeated(self):
        self.venice = {"/image/multi-edit": TimeoutError()}
        with self.assertRaisesRegex(MonidError, "may have started and charged"):
            self.media().make("story.still", "s", self.out(), Req("p", [self.ref], "9:16"))
        self.assertEqual((self.paths().count("/image/multi-edit"), self.monid_runs), (1, []))

    # ---- video jobs
    def test_venice_video_resumes_the_paid_job(self):
        self.venice = {"/video/queue": {"model": "muse", "queue_id": "q1"}, "/video/retrieve": http_error(503, {"error": "busy"})}
        q = lambda: Req("p", first_frame=self.ref, seconds=5, sound=False)
        with self.assertRaisesRegex(MonidError, "resume"):
            self.media().make("story.clip", "c", self.out("c.mp4"), q())
        self.assertEqual(self.sent[0][1]["duration"], "5s")
        self.assertNotIn("aspect_ratio", self.sent[0][1])
        self.venice["/video/retrieve"] = [{"status": "PROCESSING"}, (MP4, "video/mp4")]
        m = self.media()
        self.assertEqual(m.make("story.clip", "c", self.out("c.mp4"), q()), ("venice", "muse-video-2"))
        self.assertEqual((self.paths().count("/video/queue"), monid.spent(m.ledger), self.monid_runs), (1, 0.25, []))
        self.assertFalse(os.path.exists(m._state("c")))

    def test_failed_venice_job_falls_back_to_seedance_on_monid(self):
        self.venice = {"/video/queue": [{"model": "muse", "queue_id": "q1"}, http_error(402, {"error": "Insufficient balance"})],
                       "/video/retrieve": http_error(500, {"error": "failed", "credits_refunded": True})}
        m = self.media()
        self.assertEqual(m.make("story.clip", "c", self.out("c.mp4"), Req("p", first_frame=self.ref, seconds=5, sound=False)),
                         ("monid", "seedance-2.5"))
        body = self.monid_runs[0][1]
        self.assertEqual((body["ratio"], body["resolution"], body["duration"], body["generate_audio"]), ("adaptive", "480p", 5, False))

    def test_topview_reference_video(self):
        self.topview = {"/v1/upload/credential": {"code": "200", "result": {"fileId": "f", "uploadUrl": media.TOPVIEW + "/put"}},
                        "/v1/upload/check": {"code": "200", "result": True}, "/put": {},
                        "/v1/common_task/omni_reference/task/submit": {"code": "200", "result": {"taskId": "t"}},
                        "/v1/common_task/omni_reference/task/query": [{"code": "200", "result": {"status": "running"}},
                            {"code": "200", "result": {"status": "success", "costCredit": 2, "videos": [{"status": "success", "filePath": "https://f/v.mp4"}]}}]}
        m = self.media(providers=["topview"])
        self.assertEqual(m.make("ugc.clip", "c", self.out("c.mp4"), Req("@Image1 speaks @Audio1", [self.ref], "9:16", audio=self.ref, seconds=10)),
                         ("topview", "muse-video-2"))
        body = next(b for u, b in self.sent if u.endswith("omni_reference/task/submit"))
        self.assertEqual((body["prompt"], body["resolution"], body["inputAudios"]), ("<<<Image1>>> speaks <<<Audio1>>>", 720, [{"fileId": "f", "name": "Audio1"}]))
        self.assertAlmostEqual(monid.spent(m.ledger), 2 * 0.36)

    # ---- money
    def test_limit_covers_every_provider(self):
        self.venice = {"/image/multi-edit": (PNG, "image/png")}
        m = self.media(max_cost=0.2)
        m.make("story.still", "a", self.out("a"), Req("p", [self.ref], "9:16"))
        with self.assertRaisesRegex(MonidError, "would pass --max-cost"):
            m.make("story.still", "b", self.out("b"), Req("p", [self.ref], "9:16"))

    def test_parallel_calls_stay_under_the_limit(self):
        self.venice = {"/image/multi-edit": (PNG, "image/png")}
        m = self.media(max_cost=0.40)

        def one(k):
            try:
                return m.make("story.still", str(k), self.out(str(k)), Req("p", [self.ref], "9:16"))[0]
            except MonidError:
                return None
        with ThreadPoolExecutor(8) as ex:
            got = list(ex.map(one, range(8)))
        self.assertEqual(got.count("venice"), 3)
        self.assertLessEqual(monid.spent(m.ledger), 0.40)

    def test_quote_spends_the_membership_first(self):
        self.venice = {"/api_keys/rate_limits": {"data": {"balances": {"USD": 0, "DIEM": None, "BUNDLED_CREDITS": 0.3}}}}
        m = self.media()
        rows = m.quote([("story.still", Req(refs=[media.ANY_URL], aspect="9:16"))] * 4)
        self.assertEqual([r[0] for r in rows], ["venice", "venice", "monid", "monid"])
        self.assertAlmostEqual(m.monid_only([("story.still", Req(refs=[media.ANY_URL], aspect="9:16"))] * 4), 0.24)

    def test_gate_needs_a_limit_and_enough_monid_money(self):
        rows = [("monid", "x", "1K", 20.0)]
        with self.assertRaisesRegex(SystemExit, "Ask the person"):
            self.media(max_cost=None).gate(rows, "it")
        with self.assertRaisesRegex(SystemExit, "wallet has"):
            self.media(max_cost=50).gate(rows, "it")


if __name__ == "__main__":
    unittest.main()
