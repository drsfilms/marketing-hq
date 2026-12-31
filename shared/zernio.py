#!/usr/bin/env python3
"""The one Zernio client: drafts, schedules and publishes social posts. Do not write a second one.

HTTP only (https://api.zernio.com/v2), standard library only. Docs: https://docs.zernio.com

  zernio.py accounts                         the connected accounts, and how many of the free ones are used
  zernio.py check post.json                  Zernio's own check of the post; uploads local media, creates no post
  zernio.py draft post.json                  uploads local media and saves a draft; nothing goes public. Text that
                                             shared/writing.py stops (a long dash, a blank left open) is not saved
  zernio.py preview <postId>                 what would go out and where, and the approval code for one time
      [--at 2027-01-05T09:00 --tz America/Los_Angeles | --now]
  zernio.py publish <postId> --approve CODE  the only command that can make something public; same time options
  zernio.py get <postId>                     status and public link per account
  zernio.py posts [--status scheduled]       recent posts
  zernio.py delete <postId>                  drops a draft or cancels a scheduled post; never touches a live one

post.json: {"text": "...", "media": ["clip.mp4", "https://..."],
            "to": ["tiktok", {"account": "instagram:some_name", "text": "...", "options": {"isAiGenerated": true}}]}
An account is a platform, platform:username, or a Zernio account id. `options` are Zernio's platformOptions.

Approval: show the person the preview and get a yes before `publish`. The code covers the text, media, accounts,
options and time, so any change after the yes needs a new preview and a new yes.

Key: a network secret for api.zernio.com adds the Authorization header by itself. Otherwise the ZERNIO_API_KEY
environment variable is used. The key is never printed, logged or written to disk.
"""
import argparse, datetime as dt, hashlib, json, mimetypes, os, random, re, sys, time, urllib.error, urllib.parse, \
    urllib.request, uuid, zoneinfo

import writing

API = "https://api.zernio.com/v2"
UA = "marketing-skills/1.0"
FREE_ACCOUNTS = 2  # https://zernio.com/pricing, read 2026-12-29
SOON = 120  # seconds. Zernio publishes a time in the past at once, so a time this close is refused


class ZernioError(RuntimeError):
    def __init__(self, msg, code=None, status=None):
        super().__init__(msg)
        self.code, self.status = code, status


# ---------------------------------------------------------------- HTTP
def _http(method, path, body=None, key=None, tries=4):
    """One API request. GET, and POST with an idempotency key, are retried on network errors, 429 and 5xx.
    PATCH and DELETE are sent once: after a lost answer nobody knows whether a post went out."""
    h = {"content-type": "application/json", "user-agent": UA}
    token = os.environ.get("ZERNIO_API_KEY", "").strip()
    if token:
        h["authorization"] = "Bearer " + token
    if key:
        h["idempotency-key"] = key
    if method != "GET" and not key:
        tries = 1
    data = None if body is None else json.dumps(body).encode()
    for n in range(tries):
        wait = 2 * 2 ** n + random.uniform(0, 1)
        try:
            with urllib.request.urlopen(urllib.request.Request(API + path, data=data, method=method, headers=h), timeout=120) as r:
                raw = r.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            err = _error(e)
            again = e.code == 429 or e.code >= 500 or err.code == "idempotency_conflict"
            if not again or n == tries - 1:
                raise err from None
            after = e.headers.get("Retry-After") or ""
            wait = min(60, float(after)) if after.isdigit() else wait
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if n == tries - 1:
                raise ZernioError(f"no answer from Zernio: {e}", code="no_answer") from None
        time.sleep(wait)


def _error(e):
    raw = e.read().decode(errors="replace")
    try:
        d = json.loads(raw).get("error")
    except (ValueError, AttributeError):
        d = None
    d = d if isinstance(d, dict) else {"message": str(d or raw[:300])}
    msg = f"Zernio {e.code} {d.get('code') or ''}: {d.get('message')}"
    for i in d.get("issues") or []:
        msg += f"\n  {i.get('path')}: {i.get('message')}"
    if e.code == 401:
        msg += "\nNo valid key: add a network secret for api.zernio.com, or set ZERNIO_API_KEY."
    if e.code == 402:
        msg += "\nThis needs a payment. Ask the person; do not add a card or funds."
    return ZernioError(msg, code=d.get("code"), status=e.code)


# ---------------------------------------------------------------- accounts
def accounts():
    out, cursor = [], None
    while True:
        q = {"limit": 100, "category": "social", "excludeHidden": "true", **({"cursor": cursor} if cursor else {})}
        d = _http("GET", "/accounts?" + urllib.parse.urlencode(q))
        out += d["data"]
        cursor = (d.get("pagination") or {}).get("nextCursor")
        if not cursor:
            return out


def find_account(name, accts):
    """`tiktok`, `tiktok:username` or an account id. Never guesses between two accounts."""
    platform, _, user = name.partition(":")
    user = user.lstrip("@").lower()
    hits = [a for a in accts if a["id"] == name] or [
        a for a in accts if a["platform"] == platform.lower() and (not user or (a["username"] or "").lower() == user)]
    if len(hits) == 1:
        if hits[0]["status"] != "connected" or hits[0].get("needsReconnection"):
            raise ZernioError(f"{label(hits[0])} must be connected again in the Zernio dashboard")
        return hits[0]
    have = ", ".join(label(a) for a in accts) or "none"
    raise ZernioError(f"{'more than one account fits' if hits else 'no connected account fits'} \"{name}\". Connected: {have}")


def label(a):
    return f"{a['platform']}:{a['username']}"


# ---------------------------------------------------------------- posts
def upload(path):
    """Put a local file in Zernio's storage and return its public url. An unused upload is deleted after 7 days."""
    size = os.path.getsize(path)
    if not size:
        raise ZernioError(f"{path} is empty")
    ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
    up = _http("POST", "/media/uploads", {"filename": os.path.basename(path), "contentType": ctype, "size": size}, key=uuid.uuid4().hex)
    for n in range(3):
        try:
            with open(path, "rb") as f:
                req = urllib.request.Request(up["uploadUrl"], data=f, method="PUT",
                                             headers={"content-type": ctype, "content-length": str(size), "user-agent": UA})
                urllib.request.urlopen(req, timeout=900).close()
            break
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if n == 2:
                raise ZernioError(f"upload of {os.path.basename(path)} failed: {getattr(e, 'code', e)}") from None
            time.sleep(3 * 2 ** n)
    return _http("POST", f"/media/uploads/{urllib.parse.quote(up['id'], safe='')}/complete", {}, key=uuid.uuid4().hex)["url"]


def build(spec, base=".", accts=None, put=upload):
    """The request body for a post.json. Local media paths are relative to `base` and go through `put`."""
    extra = set(spec) - {"text", "media", "to", "title"}
    if extra:
        raise ZernioError(f"unknown field in the post: {', '.join(sorted(extra))}")
    if not spec.get("to"):
        raise ZernioError('the post needs "to": at least one account')
    accts = accounts() if accts is None else accts
    legs = []
    for t in spec["to"]:
        t = {"account": t} if isinstance(t, str) else t
        extra = set(t) - {"account", "text", "options"}
        if extra:
            raise ZernioError(f"unknown field in \"to\": {', '.join(sorted(extra))}")
        a = find_account(t["account"], accts)
        if any(leg["accountId"] == a["id"] for leg in legs):
            raise ZernioError(f"{label(a)} is listed twice")
        leg = {"platform": a["platform"], "accountId": a["id"]}
        if t.get("text"):
            leg["customContent"] = t["text"]
        if t.get("options"):
            leg["platformOptions"] = t["options"]
        legs.append(leg)
    files = [m if re.match(r"https?://", m) else os.path.join(base, m) for m in spec.get("media") or []]
    for f in files:
        if not re.match(r"https?://", f) and not os.path.isfile(f):
            raise ZernioError(f"no such file: {f}")
    body = {"content": spec.get("text") or "", "platforms": legs}
    if spec.get("title"):
        body["title"] = spec["title"]
    if files:
        body["mediaItems"] = [{"url": f if re.match(r"https?://", f) else put(f)} for f in files]
    return body


def check(body):
    return _http("POST", "/posts/validations", body, key=uuid.uuid4().hex)


def copy_found(post, project="."):
    """What shared/writing.py finds in the texts of a post, with the rules of the project whose folder this is."""
    cfg, out = writing.load(project), []
    for text in dict.fromkeys(t for t in [post.get("content"), post.get("title"), *(p.get("customContent") for p in post["platforms"])] if t):
        out += writing.check(text, cfg)
    return out


def save_draft(body):
    p = _http("POST", "/posts", {**body, "isDraft": True}, key=uuid.uuid4().hex)
    if p["status"] != "draft":
        raise ZernioError(f"post {p['id']} was saved as {p['status']}, not as a draft: check it now")
    return p


def get(post_id):
    return _http("GET", f"/posts/{urllib.parse.quote(post_id, safe='')}?include=platformOptions")


def when(at=None, tz=None, now=False, clock=None):
    """'now', or the publish time as UTC ISO text. A time needs an offset or a timezone, and must be ahead."""
    if bool(at) == bool(now):
        raise ZernioError("give a time with --at, or --now")
    if now:
        return "now"
    try:
        t = dt.datetime.fromisoformat(at.replace("Z", "+00:00"))
        zone = zoneinfo.ZoneInfo(tz) if tz else None
    except (ValueError, zoneinfo.ZoneInfoNotFoundError) as e:
        raise ZernioError(f"bad time or timezone: {e}") from None
    if t.tzinfo is None:
        if not zone:
            raise ZernioError("the time has no timezone: add --tz, for example --tz America/Los_Angeles")
        t = t.replace(tzinfo=zone)
    t = t.astimezone(dt.timezone.utc)
    if (t - (clock or dt.datetime.now(dt.timezone.utc))).total_seconds() < SOON:
        raise ZernioError("that time is past or less than 2 minutes away; Zernio would publish it at once")
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def approval_code(post, time_):
    """Changes when anything the person approved changes."""
    seen = {"content": post.get("content"), "media": [m.get("url") for m in post.get("mediaItems") or []], "time": time_,
            "recycling": post.get("recycling"),
            "to": sorted(([p["platform"], p["accountId"], p.get("customContent"), p.get("scheduledFor"),
                           [m.get("url") for m in p.get("customMedia") or []], p.get("platformOptions")]
                          for p in post["platforms"]), key=lambda x: x[1])}
    return hashlib.sha256(json.dumps(seen, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:10]


def publish(post_id, time_, code, pay_x=False):
    """Schedule a draft, or publish it now. Refused unless `code` is the one `preview` printed for this post and time."""
    post = get(post_id)
    if post["status"] != "draft":
        raise ZernioError(f"post {post_id} is {post['status']}, not a draft. Nothing was sent")
    if not post["platforms"]:
        raise ZernioError("the draft has no account to publish to")
    if code != approval_code(post, time_):
        raise ZernioError("the approval code does not match this post and time. Run preview again and ask the person again")
    if any(p["platform"] == "twitter" for p in post["platforms"]) and not pay_x:
        raise ZernioError("posting to X costs money ($0.015, or $0.20 with a link). Get a yes, then add --pay-x")
    body = {"isDraft": False, **({"publishNow": True} if time_ == "now" else {"scheduledFor": time_})}
    try:
        return _http("PATCH", f"/posts/{urllib.parse.quote(post_id, safe='')}", body)
    except ZernioError as e:
        if e.code == "no_answer" or (e.status or 0) >= 500:
            raise ZernioError(f"{e}\nIt may have gone through. Look with: zernio.py get {post_id}", e.code, e.status) from None
        raise


# ---------------------------------------------------------------- command line
def describe(post):
    lines = [f"post {post['id']}  {post['status']}" + (f"  for {post['scheduledFor']}" if post["status"] == "scheduled" else "")]
    if post.get("content"):
        lines += ["text:", post["content"]]
    lines += [f"media: {m.get('url')}" for m in post.get("mediaItems") or []]
    if (post.get("recycling") or {}).get("enabled"):
        lines.append("REPEATS: " + json.dumps(post["recycling"]))
    for p in post["platforms"]:
        lines.append(f"to {p['platform']}:{p.get('username') or p['accountId']}  {p['status']}"
                     + (f"  {p['platformPostUrl']}" if p.get("platformPostUrl") else ""))
        if p.get("customContent"):
            lines += ["  its own text:", "  " + p["customContent"]]
        if p.get("platformOptions"):
            lines.append("  options: " + json.dumps(p["platformOptions"], ensure_ascii=False))
        if p.get("error"):
            lines.append("  error: " + p["error"]["message"])
    return "\n".join(lines + [f"warning: {w}" for w in post.get("warnings") or []])


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("accounts")
    for c in ("check", "draft"):
        sub.add_parser(c).add_argument("file", help="post.json")
    for c in ("preview", "publish"):
        p = sub.add_parser(c); p.add_argument("post_id")
        p.add_argument("--at", help="ISO time, for example 2027-01-05T09:00"); p.add_argument("--tz", help="IANA timezone of --at")
        p.add_argument("--now", action="store_true")
    p.add_argument("--approve", required=True, metavar="CODE", help="from preview, after the person said yes")
    p.add_argument("--pay-x", action="store_true", help="the person accepted what X charges for this post")
    for c in ("get", "delete"):
        sub.add_parser(c).add_argument("post_id")
    p = sub.add_parser("posts"); p.add_argument("--status"); p.add_argument("--limit", type=int, default=20)
    a = ap.parse_args(argv)
    try:
        if a.cmd == "accounts":
            accts = accounts()
            for x in accts:
                print(f"{label(x)}  {x['id']}  {x['status']}" + ("  RECONNECT" if x.get("needsReconnection") else ""))
            print(f"{len(accts)} connected; the first {FREE_ACCOUNTS} are free, each one after that is billed monthly")
        elif a.cmd in ("check", "draft"):
            with open(a.file, encoding="utf-8") as f:
                spec = json.load(f)
            found = copy_found({"content": spec.get("text"), "title": spec.get("title"),
                                "platforms": [{"customContent": t.get("text")} for t in spec.get("to") or [] if isinstance(t, dict)]}, os.path.dirname(os.path.abspath(a.file)))
            if found:
                print(writing.show(found))
            if any(f["level"] == "block" for f in found):
                sys.exit("fix the text first, nothing uploaded or saved")
            body = build(spec, os.path.dirname(os.path.abspath(a.file)))
            res = check(body)
            for i in res.get("issues") or []:
                print(f"{i.get('severity')}: {i.get('message')}")
            if not res.get("valid"):
                sys.exit("not valid, nothing saved")
            print("valid" if a.cmd == "check" else describe(save_draft(body)))
        elif a.cmd == "preview":
            t, post = when(a.at, a.tz, a.now), get(a.post_id)
            print(describe(post))
            found = copy_found(post)
            if found:
                print("the text:\n" + writing.show(found))
            print(f"publish time: {t}" + (f" ({a.at} {a.tz or ''})" if a.at else ""))
            print(f"approval code: {approval_code(post, t)}  (use it only after the person said yes to all of the above)")
        elif a.cmd == "publish":
            print(describe(publish(a.post_id, when(a.at, a.tz, a.now), a.approve, a.pay_x)))
        elif a.cmd == "get":
            print(describe(get(a.post_id)))
        elif a.cmd == "delete":
            _http("DELETE", f"/posts/{urllib.parse.quote(a.post_id, safe='')}")
            print(f"{a.post_id} deleted from Zernio")
        elif a.cmd == "posts":
            q = {"limit": a.limit, **({"status": a.status} if a.status else {})}
            for post in _http("GET", "/posts?" + urllib.parse.urlencode(q))["data"]:
                print(describe(post) + "\n")
    except (ZernioError, writing.WritingError) as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
