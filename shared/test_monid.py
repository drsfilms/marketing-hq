"""Offline tests for the Monid client: no network, no key, no spend. Run: python3 shared/test_monid.py"""
import json, os, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import monid

DONE = {"runId": "r1", "provider": "p", "endpoint": "/e", "status": "COMPLETED"}
FULL = {**DONE, "output": {"ok": 1}, "cost": {"value": 0.25}, "providerResponse": {"httpStatus": 200}}


class Replay(unittest.TestCase):
    """POST /v1/run with a key that was already used, after that run finished, answers without output and cost."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.state, self.ledger = (os.path.join(self.dir.name, n) for n in ("state.json", "costs.jsonl"))
        self.calls = []
        real = monid._http
        self.addCleanup(lambda: setattr(monid, "_http", real))

    def api(self, post, get=None):
        def http(method, path, body=None, headers=None, tries=5):
            self.calls.append((method, path, (headers or {}).get("idempotency-key")))
            return post if method == "POST" else get
        monid._http = http

    def run_(self):
        return monid.run("p", "/e", body={"a": 1}, max_cost=1, state=self.state, ledger=self.ledger)

    def test_replayed_run_is_fetched_once(self):
        # a crash between saving the key and saving the runId leaves this state file
        inp = {"body": {"a": 1}}
        with open(self.state, "w") as f:
            json.dump({"request": monid._fingerprint("p", "/e", inp), "key": "k1"}, f)
        self.api(DONE, FULL)
        self.assertEqual(self.run_(), {"ok": 1})
        self.assertEqual(self.calls, [("POST", "/v1/run", "k1"), ("GET", "/v1/runs/r1", None)])
        self.assertEqual(monid.spent(self.ledger), 0.25)

    def test_replayed_failure_is_an_error_with_its_cost(self):
        self.api(DONE, {**FULL, "output": None, "providerResponse": {"httpStatus": 400, "error": "bad input"}})
        with self.assertRaisesRegex(monid.MonidError, "bad input"):
            self.run_()
        self.assertEqual(monid.spent(self.ledger), 0.25)

    def test_full_answer_is_not_fetched_again(self):
        self.api(FULL)
        self.assertEqual(self.run_(), {"ok": 1})
        self.assertEqual(len(self.calls), 1)


if __name__ == "__main__":
    unittest.main()
