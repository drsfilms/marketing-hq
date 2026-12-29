#!/usr/bin/env python3
"""The one Monid client. Every skill calls outside tools through this file; do not write a second one.

HTTP only (https://api.monid.ai), standard library only, no CLI needed:
  discover -> inspect -> run -> poll GET /v1/runs/{runId}

  monid.py discover "text to video"                         free
  monid.py inspect bytedance /v1/video/seedance-2.5         free: input schema, price, notes
  monid.py balance                                          free
  monid.py estimate hunterio /email-verifier --query '{"email":"a@b.com"}'    free: checks the input, prints the price
  monid.py upload ref.png my-skill/ref.png                  free: prints a signed https link other tools can fetch
  monid.py run hunterio /email-verifier --query '{"email":"a@b.com"}' --max-cost 0.02
  monid.py get <runId>                                      free: a run that is still going, or a finished one

Spending: `run` always needs a max cost in US dollars, and Monid refuses the call (nothing charged) when its own
estimate is higher. Metered endpoints bill actual usage. Say the price to the person and get a yes before any run
with a max cost above 0.

Key: a network secret for api.monid.ai adds the Authorization header by itself. Otherwise the MONID_API_KEY
environment variable is used. The key is never printed, logged or written to disk.
"""
import argparse, base64, hashlib, json, mimetypes, os, random, re, sys, time, urllib.error, urllib.request, uuid

API = "https://api.monid.ai"
UA = "marketing-skills/1.0"
GOING = {"READY", "RUNNING", "STOPPING"}


class MonidError(RuntimeError):
    """`retry`: True when the same request may work later. `run_id`: set when a run exists."""

    def __init__(self, msg, retry=False, run_id=None, code=None):
        super().__init__(msg)
        self.retry, self.run_id, self.code = retry, run_id, code


# ---------------------------------------------------------------- HTTP
def _http(method, path, body=None, headers=None, tries=5):
    """One API request. Retries network errors, 429 and 5xx: safe because every POST /v1/run carries an Idempotency-Key.
    A /v1/run answer that holds a runId is returned whatever its HTTP status (that status is the provider's)."""
    h = {"content-type": "application/json", "user-agent": UA, **(headers or {})}
    key = os.environ.get("MONID_API_KEY", "").strip()
    if key:
        h["authorization"] = "Bearer " + key
    data = None if body is None else json.dumps(body).encode()
    for n in range(tries):
        wait = min(60, 3 * 2 ** n) + random.uniform(0, 2)
        try:
            with urllib.request.urlopen(urllib.request.Request(API + path, data=data, method=method, headers=h), timeout=330) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            raw = e.read().decode(errors="replace")
            try:
                d = json.loads(raw)
            except ValueError:
                d = {"message": raw[:300]}
            if isinstance(d, dict) and d.get("runId"):
                return d
            code = d.get("errorCode") if isinstance(d, dict) else None
            msg = f"Monid {e.code} {code or ''}: {d.get('message') if isinstance(d, dict) else raw[:300]}"
            if e.code == 401:
                raise MonidError(msg + ". No valid key: set MONID_API_KEY, or a network secret for api.monid.ai.", code=code)
            if e.code == 402:
                raise MonidError(msg + ". Top up at https://app.monid.ai/wallet", code=code)
            retry = e.code == 429 or e.code >= 500 or code == "IDEMPOTENCY_KEY_IN_USE"
            if not retry or n == tries - 1:
                raise MonidError(msg, retry=retry, code=code)
            ra = e.headers.get("Retry-After") or ""
            wait = float(ra) + 1 if ra.isdigit() else wait
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if n == tries - 1:
                raise MonidError(f"Monid unreachable: {e}", retry=True)
        time.sleep(wait)


def discover(query):
    return _http("POST", "/v1/discover", {"query": query})["results"]


def inspect(provider, endpoint):
    return _http("POST", "/v1/inspect", {"provider": provider, "endpoint": endpoint})


def balance():
    """Spendable US dollars."""
    return _http("GET", "/v1/wallet/balance")["balance"]["value"]


def estimate(provider, endpoint, *, body=None, query=None, path=None):
    """What Monid would hold for this exact request, in US dollars. Also checks the input against the live schema.
    Never runs or charges anything: the request goes out with maxCost 0, which a priced endpoint always refuses."""
    price = inspect(provider, endpoint).get("price") or {}
    if not (price.get("amount") or {}).get("value"):
        return 0.0  # free or unpriced: with maxCost 0 it would really run
    inp = {k: v for k, v in (("body", body), ("queryParams", query), ("pathParams", path)) if v is not None}
    try:
        _http("POST", "/v1/run", {"provider": provider, "endpoint": endpoint, "input": inp, "maxCost": 0}, {"idempotency-key": uuid.uuid4().hex})
    except MonidError as e:
        m = re.search(r"at least ([\d.]+\d)", str(e))
        if e.code == "MAX_COST_EXCEEDED" and m:
            return float(m.group(1))
        raise
    return 0.0


def get(run_id):
    return _http("GET", f"/v1/runs/{run_id}")


# ---------------------------------------------------------------- run
def _finish(r):
    """The output of a finished run, or a MonidError that says what happened."""
    rid, st = r.get("runId"), r.get("status")
    pr = r.get("providerResponse") or {}
    http = pr.get("httpStatus") or 200
    if st == "COMPLETED" and http < 400:
        return r.get("output")
    why = pr.get("error") or r.get("reason") or r.get("message") or r.get("output") or ""
    why = why if isinstance(why, str) else json.dumps(why, ensure_ascii=False)
    retry = st in ("FAILED", "TIMED_OUT") or (st == "COMPLETED" and (http == 429 or http >= 500))
    raise MonidError(f"{r.get('provider')} {r.get('endpoint')} run {rid} {st} (provider HTTP {http}): {why[:500]}", retry=retry, run_id=rid)


def _fingerprint(provider, endpoint, inp):
    """Same request, same print. Signed file links change on every upload, so they are left out."""
    s = re.sub(r"https://sfs\.monid\.ai/[^\"]+", "sfs", json.dumps([provider, endpoint, inp], sort_keys=True))
    return hashlib.sha256(s.encode()).hexdigest()


def run(provider, endpoint, *, body=None, query=None, path=None, max_cost, state=None, timeout=1800, attempts=1, log=None,
        ledger=None):
    """Start a run, wait for it, return its output.

    max_cost  US dollars. Required. 0 allows only free endpoints.
    state     a JSON file that remembers the run. If this process dies, the next call with the same request picks the
              same run up again instead of paying for another one. Removed when the run failed.
    timeout   seconds to wait. On timeout the run keeps going at Monid; call again with the same `state` to resume.
    ledger    a .jsonl file that gets one line per finished run with its real cost; spent(ledger) adds it up.
    attempts  how many times to try when the provider answers 429 / 5xx or the run fails. Each try is a new run.
    """
    inp = {k: v for k, v in (("body", body), ("queryParams", query), ("pathParams", path)) if v is not None}
    print_ = _fingerprint(provider, endpoint, inp)
    for n in range(attempts):
        try:
            return _run_once(provider, endpoint, inp, max_cost, state, print_, timeout, ledger)
        except MonidError as e:
            if not e.retry or e.code == "WAIT_TIMEOUT" or n == attempts - 1:
                raise
            if log:
                log(f"retry {n + 1}: {str(e)[:200]}")
            time.sleep(20 * (n + 1) + random.uniform(0, 15))


def _run_once(provider, endpoint, inp, max_cost, state, print_, timeout, ledger):
    saved = {}
    if state and os.path.exists(state):
        saved = json.load(open(state))
        if saved.get("request") != print_:
            saved = {}
    key = saved.get("key") or uuid.uuid4().hex
    if saved.get("runId"):
        r = get(saved["runId"])
    else:
        _save(state, {"request": print_, "key": key})  # before the call: a crash here replays the same key
        try:
            r = _http("POST", "/v1/run", {"provider": provider, "endpoint": endpoint, "input": inp, "maxCost": max_cost},
                      {"idempotency-key": key})
        except MonidError as e:
            if not e.retry or e.code == "IDEMPOTENCY_KEY_REUSED":
                _drop(state)  # refused before it ran: nothing to resume
            raise
        _save(state, {"request": print_, "key": key, "runId": r["runId"]})
    end, pause = time.time() + timeout, 3
    while r.get("status") in GOING:
        if time.time() > end:
            raise MonidError(f"run {r['runId']} is still going after {timeout}s; it is not lost, resume it with: monid.py get {r['runId']}",
                             retry=True, run_id=r["runId"], code="WAIT_TIMEOUT")
        time.sleep(pause)
        pause = min(15, pause * 1.4)
        r = get(r["runId"])
    if r.get("output") is None and r.get("cost") is None:
        r = get(r["runId"])  # a replayed idempotency key answers without output, cost and providerResponse once the run is over
    if ledger:
        with open(ledger, "a") as f:
            f.write(json.dumps({"runId": r["runId"], "endpoint": f"{provider} {endpoint}", "status": r.get("status"),
                                "usd": (r.get("cost") or {}).get("value") or 0}) + "\n")
    try:
        return _finish(r)
    except MonidError:
        _drop(state)  # that run is over; a retry must be a new one
        raise


def spent(ledger):
    """Real dollars in a ledger. A resumed run can be in it twice; it counts once."""
    if not os.path.exists(ledger):
        return 0.0
    with open(ledger) as f:
        return sum({d["runId"]: d["usd"] for d in map(json.loads, f)}.values())


def _save(state, d):
    if state:
        with open(state + ".tmp", "w") as f:
            json.dump(d, f)
        os.replace(state + ".tmp", state)


def _drop(state):
    if state and os.path.exists(state):
        os.remove(state)


# ---------------------------------------------------------------- files
def upload(local, remote, ttl="1d"):
    """Put a local file in the workspace file system (free, 1 GB) and return a signed https link for other tools."""
    size = os.path.getsize(local)
    out = run("sfs", "/put", body={"path": remote, "sizeBytes": size, "ttl": "1h"}, max_cost=0, attempts=3)
    ctype = mimetypes.guess_type(remote)[0] or "application/octet-stream"
    for n in range(4):
        try:
            with open(local, "rb") as f:
                req = urllib.request.Request(out["uploadUrl"], data=f.read(), method="PUT",
                                             headers={"content-type": ctype, "user-agent": UA})
            urllib.request.urlopen(req, timeout=300).close()
            break
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if n == 3:
                raise MonidError(f"upload of {os.path.basename(local)} failed: {getattr(e, 'code', e)}", retry=True)
            time.sleep(3 * 2 ** n)
    return link(remote, ttl)


def link(remote, ttl="1d"):
    """A fresh signed link for a file that is already uploaded. ttl: 1h, 1d, 7d or 30d."""
    out = run("sfs", "/cat", body={"path": remote, "ttl": ttl, "extension": True}, max_cost=0, attempts=3)
    url = file_url(out)
    if not url:
        raise MonidError(f"no link in the /cat answer (keys: {list(out) if isinstance(out, dict) else type(out)})")
    return url


def file_url(out, *keys):
    """The first file link in a run's output. Monid artifacts ({download_link, ...}) and plain links both count.
    `keys` are tried first, in order, at any depth: file_url(out, "video_url")."""
    def walk(o):
        if isinstance(o, dict):
            yield o
            for v in o.values():
                yield from walk(v)
        elif isinstance(o, list):
            for v in o:
                yield from walk(v)

    def as_url(v):
        if isinstance(v, dict):
            v = v.get("download_link") or v.get("url")
        if isinstance(v, list) and v:
            return as_url(v[0])
        return re.sub(r"^http://", "https://", v) if isinstance(v, str) and re.match(r"https?://", v) else None
    for k in (*keys, "download_link", "downloadUrl", "url"):
        for d in walk(out):
            u = as_url(d.get(k))
            if u:
                return u
    return None


def download(url, path, min_bytes=1):
    """Download to a temp file and rename it only when complete, so a broken download never looks finished."""
    tmp = str(path) + ".part"
    for n in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": UA}), timeout=300) as r, open(tmp, "wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
            if os.path.getsize(tmp) >= min_bytes:
                os.replace(tmp, path)
                return path
            err = f"only {os.path.getsize(tmp)} bytes"
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            err = str(getattr(e, "code", e))
        time.sleep(3 * 2 ** n)
    raise MonidError(f"download of {os.path.basename(str(path))} failed: {err}", retry=True)


def save_file(out, path, *keys, min_bytes=1):
    """Write the file in a run's output to `path`: from its link, or from <key>_base64 when Monid could not store it."""
    url = file_url(out, *keys)
    if url:
        return download(url, path, min_bytes)
    for k in keys:
        b64 = isinstance(out, dict) and out.get(k + "_base64")
        if b64:
            with open(str(path) + ".part", "wb") as f:
                f.write(base64.b64decode(b64))
            os.replace(str(path) + ".part", path)
            return path
    raise MonidError(f"no file link in the output: {json.dumps(out)[:300]}")


# ---------------------------------------------------------------- command line
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("discover"); p.add_argument("query"); p.add_argument("--json", action="store_true")
    p = sub.add_parser("inspect"); p.add_argument("provider"); p.add_argument("endpoint")
    sub.add_parser("balance")
    p = sub.add_parser("get"); p.add_argument("run_id"); p.add_argument("--out")
    p = sub.add_parser("upload"); p.add_argument("local"); p.add_argument("remote"); p.add_argument("--ttl", default="1d")
    est = sub.add_parser("estimate", help="free: checks the input and prints the price in US dollars")
    p = sub.add_parser("run", help="needs --max-cost; get a yes from the person first when it is above 0")
    for q in (est, p):
        q.add_argument("provider"); q.add_argument("endpoint")
        q.add_argument("--body", help="JSON, @file.json or - for stdin")
        q.add_argument("--query", help="JSON query parameters")
        q.add_argument("--path", help="JSON path parameters")
    p.add_argument("--max-cost", type=float, required=True, help="US dollars")
    p.add_argument("--state", help="file that remembers the run, so a second call resumes instead of paying again")
    p.add_argument("--ledger", help="append the real cost of the run to this .jsonl file")
    p.add_argument("--timeout", type=int, default=1800)
    p.add_argument("--out", help="write the output JSON here instead of printing it")
    a = ap.parse_args()

    def arg(s):
        if s is None:
            return None
        return json.loads(sys.stdin.read() if s == "-" else open(s[1:]).read() if s.startswith("@") else s)

    def show(o, out=None):
        s = json.dumps(o, indent=1, ensure_ascii=False)
        if out:
            with open(out, "w") as f:
                f.write(s)
            print(out)
        else:
            print(s)
    try:
        if a.cmd == "discover":
            res = discover(a.query)
            if a.json:
                return show(res)
            for r in res:
                pr = r.get("price") or {}
                print(f"{r['provider']} {r['endpoint']}\n    {pr.get('type')} from ${(pr.get('amount') or {}).get('value')} · {r['description']}")
        elif a.cmd == "inspect":
            show(inspect(a.provider, a.endpoint))
        elif a.cmd == "balance":
            print(f"${balance():.2f}")
        elif a.cmd == "get":
            r = get(a.run_id)
            if r.get("status") in GOING:
                sys.exit(f"{a.run_id} {r['status']}: still going")
            show(_finish(r), a.out)
        elif a.cmd == "upload":
            print(upload(a.local, a.remote, a.ttl))
        elif a.cmd == "estimate":
            print(f"${estimate(a.provider, a.endpoint, body=arg(a.body), query=arg(a.query), path=arg(a.path)):.6f}")
        elif a.cmd == "run":
            show(run(a.provider, a.endpoint, body=arg(a.body), query=arg(a.query), path=arg(a.path), max_cost=a.max_cost,
                     state=a.state, timeout=a.timeout, ledger=a.ledger), a.out)
    except MonidError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
