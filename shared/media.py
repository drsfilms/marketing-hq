#!/usr/bin/env python3
"""Images and video for every skill: membership credits first (Venice), Monid when they run out.

models.json next to this file says which model each step uses, and in which order the providers are tried. A project
overrides any part of it with a marketing-models.json in its folder (or a folder above the work folder):

  {"steps": {"story.still": {"model": "krea-3"}, "ugc.clip": {"model": "seedance-2.5", "providers": ["monid"]}}}

  media.py check [work-folder]     free: the models, providers and prices each step would use now, and what is left

A provider is skipped when it has no key, no credits, not that model, or an outage. When no provider can make the
step's model, its "fallback" model is tried the same way. A content refusal stops the step; it is never sent on to
another provider. Everything that is not an image or a video (voice, transcripts, music, data) stays on monid.py.

TopView is last by default, because its Ultra and Team plan credits do not count for the API. With a Basic to Business
plan or a bought credit pack, move it up: {"providers": ["venice", "topview", "monid"]}.

Money: every price is in US dollars. Venice counts 100 credits to the dollar. TopView credits are counted at
"topview_usd_per_credit" (what a credit costs on the Plus plan; change it to yours). `max_cost` covers all providers.

Keys: a network secret for api.venice.ai adds "Authorization: Bearer ..."; one for api.topview.ai adds that and
"Topview-Uid". Otherwise VENICE_API_KEY, TOPVIEW_API_KEY and TOPVIEW_UID are read from the environment. Keys are
never printed, logged or written to disk.
"""
import contextlib, functools, hashlib, json, os, random, re, sys, threading, time, urllib.error, urllib.parse, urllib.request, uuid

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import monid
from monid import MonidError

HERE = os.path.dirname(os.path.realpath(__file__))
PROVIDERS = ("venice", "topview", "monid")
VENICE, TOPVIEW = "https://api.venice.ai/api/v1", "https://api.topview.ai"
ANY_URL = "https://sfs.monid.ai/estimate.png"  # stands in for a file when only the price is asked
REFUSED = re.compile(r"polic|moderat|sensitive|nsfw|safety|prohibited|violat", re.I)


class Skip(Exception):
    """This provider cannot do it now, and nothing is left running there. down: do not ask it again in this process.
    busy: it answered 429 or 5xx to every try, so a job that is already there may still be fine."""

    def __init__(self, why, down=False, busy=False):
        super().__init__(why)
        self.down, self.busy = down, busy


# ---------------------------------------------------------------- config
def load_config(work_dir="."):
    """models.json, with the nearest marketing-models.json from the work folder upwards laid over it."""
    with open(os.path.join(HERE, "models.json")) as f:
        cfg = json.load(f)
    d, own = os.path.abspath(work_dir), None
    while own is None:
        p = os.path.join(d, "marketing-models.json")
        if os.path.isfile(p):
            own = p
        elif os.path.dirname(d) == d:
            break
        d = os.path.dirname(d)
    if own:
        with open(own) as f:
            mine = json.load(f)
        for k, v in mine.items():
            if k in ("steps", "models"):
                for name, part in v.items():
                    cfg[k][name] = {**cfg[k].get(name, {}), **part}
                    if k == "steps" and "model" in part and "resolution" not in part:
                        cfg[k][name].pop("resolution", None)  # the old model's resolution may not exist on the new one
            else:
                cfg[k] = v
    cfg["file"] = own
    bad = [f"step {s}: unknown model {c.get('model')}" for s, c in cfg["steps"].items() if c.get("model") not in cfg["models"]]
    bad += [f"model {m}: unknown fallback {c['fallback']}" for m, c in cfg["models"].items() if c.get("fallback", m) not in cfg["models"]]
    for where, order in [("providers", cfg["providers"])] + [(f"step {s}", c["providers"]) for s, c in cfg["steps"].items() if "providers" in c]:
        bad += [f"{where}: unknown provider {p}" for p in order if p not in PROVIDERS]
    if bad:
        raise MonidError(f"{own or 'models.json'}: " + "; ".join(bad))
    return cfg


# ---------------------------------------------------------------- HTTP
def _send(url, body=None, headers=None, timeout=60, method=None):
    data = body if body is None or isinstance(body, bytes) else json.dumps(body).encode()
    h = {"user-agent": monid.UA, **({"content-type": "application/json"} if data and not isinstance(body, bytes) else {}), **(headers or {})}
    return urllib.request.urlopen(urllib.request.Request(url, data=data, method=method or ("POST" if data else "GET"), headers=h), timeout=timeout)


def _wait(n):
    time.sleep(min(60, 4 * 2 ** n) + random.uniform(0, 3))


def _unknown(provider, e):
    return MonidError(f"{provider} did not answer ({type(e).__name__}). It may have started and charged for this one, so nothing else "
                      "was tried. Look at the usage page there, then run the same command again.", code="UNKNOWN_CHARGE")


def _venice(path, body=None, paid=False, timeout=60, tries=4):
    """(content type, headers, body bytes). `paid`: a lost answer may mean a charge, so it is not sent again."""
    key = os.environ.get("VENICE_API_KEY", "").strip()
    h = {"authorization": "Bearer " + key} if key else {}
    for n in range(tries):
        try:
            with _send(VENICE + path, body, h, timeout) as r:
                return r.headers.get_content_type(), r.headers, r.read()
        except urllib.error.HTTPError as e:
            raw = e.read().decode(errors="replace")
            try:
                d = json.loads(raw)
            except ValueError:
                d = {}
            err = d.get("error") or raw[:200]
            code = d.get("code") or (err.get("code") if isinstance(err, dict) else "") or ""
            why = f"HTTP {e.code} {code} {err if isinstance(err, str) else json.dumps(err)}"[:300]
            if e.code == 402 and "x402Version" in d or e.code == 401 and code != "PRO_ONLY_MODEL":
                raise Skip("no valid key", down=True)
            if e.code == 402:
                raise Skip("out of credits, or the key's own spend limit is reached", down=True)
            if e.code == 422 or REFUSED.search(why):
                raise MonidError(f"Venice refused the content: {why}", code="REFUSED")
            if (e.code == 429 or e.code >= 500) and n < tries - 1 and "credits_refunded" not in d:
                _wait(n)
                continue
            raise Skip(why, busy=e.code == 429 or e.code >= 500 and "credits_refunded" not in d)
        except urllib.error.URLError as e:  # never connected, so nothing was charged
            if n < tries - 1 and "403" not in str(e):
                _wait(n)
                continue
            raise Skip(f"unreachable: {e.reason}", down=True)
        except (TimeoutError, ConnectionError) as e:
            if paid:
                raise _unknown("Venice", e)
            if n == tries - 1:
                raise Skip("no answer", down=True)
            _wait(n)


def _topview(path, body=None, paid=False, tries=4):
    """The `result` of one TopView call."""
    key, uid = (os.environ.get(k, "").strip() for k in ("TOPVIEW_API_KEY", "TOPVIEW_UID"))
    h = {**({"authorization": "Bearer " + key} if key else {}), **({"topview-uid": uid} if uid else {})}
    for n in range(tries):
        try:
            with _send(TOPVIEW + path, body, h) as r:
                d = json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise Skip("no valid key or Topview-Uid", down=True)
            if (e.code == 429 or e.code >= 500) and n < tries - 1:
                _wait(n)
                continue
            raise Skip(f"HTTP {e.code} {e.read().decode(errors='replace')[:200]}")
        except urllib.error.URLError as e:
            if n < tries - 1 and "403" not in str(e):
                _wait(n)
                continue
            raise Skip(f"unreachable: {e.reason}", down=True)
        except (TimeoutError, ConnectionError) as e:
            if paid:
                raise _unknown("TopView", e)
            if n == tries - 1:
                raise Skip("no answer", down=True)
            _wait(n)
            continue
        code, msg = str(d.get("code")), str(d.get("message"))
        if code == "200":
            return d.get("result")
        if code == "4100":
            raise Skip("out of credits (Ultra and Team plan credits do not count for the API)", down=True)
        if code == "6001" or REFUSED.search(msg):
            raise MonidError(f"TopView refused the content: {code} {msg}", code="REFUSED")
        if code in ("4007", "5003", "5105") and n < tries - 1:  # busy, or too many tasks at once
            _wait(n + 1)
            continue
        raise Skip(f"{code} {msg[:200]}")


@functools.lru_cache(None)
def _venice_images():
    """Venice's live image prices: model id -> pricing. Public, no key needed."""
    return {m["id"]: m["model_spec"]["pricing"] for t in ("image", "inpaint") for m in json.loads(_venice(f"/models?type={t}")[2])["data"]}


@functools.lru_cache(None)
def _venice_quote(model, seconds, resolution, aspect, mute):
    body = {"model": model, "duration": f"{seconds}s", "resolution": resolution, **({"aspect_ratio": aspect} if aspect else {}),
            **({"audio": False} if mute else {})}
    return json.loads(_venice("/video/quote", body)[2])["quote"]


# ---------------------------------------------------------------- requests: one plain request -> each provider's own fields
class Req:
    """What a step asks for, in no provider's words. refs, first_frame and audio are local paths or https links.
    A prompt names its reference files @Image1, @Image2, ... and @Audio1."""

    def __init__(self, prompt="x", refs=(), aspect=None, first_frame=None, audio=None, seconds=None, sound=True):
        self.prompt, self.refs, self.aspect, self.first_frame = prompt, list(refs), aspect, first_frame
        self.audio, self.seconds, self.sound = audio, seconds, sound

    def print_(self, step_model):
        def of(f):
            if not f or f.startswith("https://"):
                return f
            with open(f, "rb") as h:
                return hashlib.sha256(h.read()).hexdigest()
        return hashlib.sha256(json.dumps([step_model, self.prompt, [of(r) for r in self.refs], self.aspect, of(self.first_frame),
                                          of(self.audio), self.seconds, self.sound]).encode()).hexdigest()

    @property
    def mode(self):
        return "first_frame" if self.first_frame else "refs" if self.refs or self.audio else "text"


def pixels(aspect, resolution):
    """Exact WIDTHxHEIGHT for an aspect ratio at about 1, 4 or 8 megapixels, both sides multiples of 16."""
    a, b = map(int, aspect.split(":"))
    area = {"1K": 1024 ** 2, "2K": 2048 ** 2, "4K": 8_000_000}[resolution]
    w = (area * a / b) ** 0.5
    return f"{round(w / 16) * 16}x{round(w * b / a / 16) * 16}"


def monid_body(endpoint, q, res, link):
    if "/seedream" in endpoint:
        return {"prompt": q.prompt, "size": pixels(q.aspect, res), "output_format": "png", **({"image": [link(r) for r in q.refs]} if q.refs else {})}
    if "/nano-banana" in endpoint:
        return {"prompt": q.prompt, "image_size": res, "aspect_ratio": q.aspect, **({"images": [link(r) for r in q.refs]} if q.refs else {})}
    if "/seedance" in endpoint:
        media = [{"type": "image_url", "image_url": {"url": link(q.first_frame)}, "role": "first_frame"}] if q.first_frame else \
            [{"type": "image_url", "image_url": {"url": link(r)}, "role": "reference_image"} for r in q.refs] + \
            ([{"type": "audio_url", "audio_url": {"url": link(q.audio)}, "role": "reference_audio"}] if q.audio else [])
        return {"content": [{"type": "text", "text": q.prompt}, *media], "resolution": res, "duration": q.seconds,
                "ratio": "adaptive" if q.first_frame else q.aspect,  # with a first frame, a fixed ratio is refused
                **({} if q.first_frame else {"omni_reference_task_type": "reference"}),
                "generate_audio": q.sound, "watermark": False, "output_format": "mp4"}
    raise MonidError(f"media.py does not know the input of {endpoint}: inspect it, then add it to monid_body()")


def venice_body(model, m, q, res, link):
    if m["kind"] == "image":
        if q.refs:
            return "/image/multi-edit", {"modelId": model, "prompt": q.prompt, "images": [link(r) for r in q.refs],
                                         "aspect_ratio": q.aspect, "resolution": res, "output_format": "png"}
        return "/image/generate", {"model": model, "prompt": q.prompt, "aspect_ratio": q.aspect, "resolution": res, "format": "png",
                                   "return_binary": True, "hide_watermark": True}
    b = {"model": model, "prompt": q.prompt, "duration": f"{q.seconds}s", "resolution": res}
    if q.first_frame:
        b["image_url"] = link(q.first_frame)
    else:
        b.update(aspect_ratio=q.aspect, reference_image_urls=[link(r) for r in q.refs])
        if q.audio:
            b["reference_audio_urls"] = [link(q.audio)]
    if m.get("can_mute") and not q.sound:
        b["audio"] = False
    return "/video/queue", b


def topview_body(name, m, q, res, file_id):
    if m["kind"] == "image":
        b = {"model": name, "prompt": q.prompt, "aspectRatio": q.aspect, "resolution": res, "generateCount": 1}
        if q.refs:
            return "/v1/common_task/image_edit/task/", {**b, "inputImageFileIds": [file_id(r) for r in q.refs]}
        return "/v1/common_task/text2image/task/", b
    b = {"model": name, "prompt": re.sub(r"@((?:Image|Audio)\d+)", r"<<<\1>>>", q.prompt), "resolution": int(res[:-1]),
         "duration": q.seconds, "generatingCount": 1}
    if q.first_frame:
        return "/v2/common_task/image2video/task/", {**b, "firstFrameFileId": file_id(q.first_frame), "sound": "on" if q.sound else "off"}
    return "/v1/common_task/omni_reference/task/", {
        **b, "aspectRatio": q.aspect, "inputImages": [{"fileId": file_id(r), "name": f"Image{i + 1}"} for i, r in enumerate(q.refs)],
        **({"inputAudios": [{"fileId": file_id(q.audio), "name": "Audio1"}]} if q.audio else {})}


# ---------------------------------------------------------------- the router
class Media:
    """One work folder: its config, its cost ledger (costs.jsonl), its running jobs (.runs/) and its dollar limit."""

    def __init__(self, work_dir, max_cost=None, log=print, remote=None):
        self.dir, self.max_cost, self.log = os.path.abspath(work_dir), max_cost, log
        self.cfg = load_config(work_dir)
        self.ledger = os.path.join(self.dir, "costs.jsonl")
        self.remote = remote or "media/" + hashlib.sha256(self.dir.encode()).hexdigest()[:12]
        self.down, self.held, self.files, self.prices, self.lock = {}, 0.0, {}, {}, threading.RLock()

    # ---- which model, where
    def chain(self, step, only=None):
        """[(provider, model name, resolution)] in the order they are tried."""
        s = self.cfg["steps"][step]
        name, res, out, seen = s["model"], s.get("resolution"), [], set()
        while name and name not in seen:
            seen.add(name)
            m = self.cfg["models"][name]
            out += [(p, name, res or m["resolution"]) for p in s.get("providers", self.cfg["providers"]) if p in m and p in (only or PROVIDERS)]
            name, res = m.get("fallback"), res if m["kind"] == "image" else None  # 720p costs twice as much on Seedance
        return out

    def price(self, entry, q):
        """US dollars for this request there, or Skip when that provider cannot take it."""
        p, name, res = entry
        m = self.cfg["models"][name]
        if p == "topview":
            rate = m[p].get("credits", m[p].get("credits_per_second", {})).get(res)
            if rate is None:
                raise Skip(f"no {res} price for {name}")
            return rate * (q.seconds or 1) * self.cfg["topview_usd_per_credit"]
        target = m[p].get(q.mode)
        if not target:
            raise Skip(f"{name} takes no {q.mode} request there")
        if p == "monid":
            k = (target, res, q.mode, q.aspect, len(q.refs), bool(q.audio), q.seconds, q.sound, len(q.prompt) // 1000)  # what the price depends on
            if k not in self.prices:
                try:
                    self.prices[k] = monid.estimate(m[p]["provider"], target, body=monid_body(target, q, res, lambda f: ANY_URL))
                except MonidError as x:
                    raise Skip(str(x)[:300], down=_monid_down(x))
            return self.prices[k]
        if m["kind"] == "video":
            return _venice_quote(target, q.seconds, res, None if q.first_frame else q.aspect, bool(m.get("can_mute") and not q.sound))
        pr = _venice_images().get(target)
        if not pr or res not in pr.get("resolutions", {}):
            raise Skip(f"no live {res} price for {target}")
        more = pr.get("inputImages") or {}
        return pr["resolutions"][res]["usd"] + max(0, len(q.refs) - more.get("included", 0)) * (more.get("additional") or {}).get("usd", 0)

    def left(self, p):
        """US dollars a provider can still spend. Skip when it has no key."""
        if p == "monid":
            try:
                return monid.balance()
            except MonidError as x:
                raise Skip(str(x)[:300], down=True)
        if p == "venice":
            b = json.loads(_venice("/api_keys/rate_limits")[2])["data"]["balances"]
            return sum(v for v in b.values() if isinstance(v, (int, float)))
        return float(_topview("/user/credit/detail")["remainCredit"]) * self.cfg["topview_usd_per_credit"]

    def quote(self, items, only=None):
        """Free. items: [(step, Req)]. Where each would run now, given what every provider has left:
        [(provider, model, resolution, dollars)]. Monid is quoted even when its wallet is too small; gate() stops that."""
        left, why, rows = {}, {}, []
        for step, q in items:
            reasons = []
            for e in self.chain(step, only):
                p = e[0]
                try:
                    if p not in left and p not in why:
                        left[p] = self.left(p)
                    if p in why:
                        raise Skip(why[p])
                    usd = self.price(e, q)
                except Skip as x:
                    if x.down:
                        why[p] = str(x)
                    reasons.append(f"{p}: {x}")
                    continue
                if usd > left[p] and p != "monid":
                    reasons.append(f"{p}: ${left[p]:.2f} left")
                    continue
                left[p] -= usd
                rows.append((*e, usd))
                break
            else:
                raise MonidError(f"{step}: no provider can make it. " + "; ".join(reasons))
        return rows

    def monid_only(self, items):
        """What the same work costs when no membership credit is left. None when the config rules Monid out."""
        try:
            return sum(r[3] for r in self.quote(items, only=("monid",)))
        except MonidError:
            return None

    def gate(self, rows, what, other=0.0):
        """Stop before spending when this folder would end above max_cost, or the Monid wallet cannot pay its part.
        other: dollars of Monid calls outside this file (voice, music)."""
        done, cost = monid.spent(self.ledger), sum(r[3] for r in rows) + other
        on_monid = sum(r[3] for r in rows if r[0] == "monid") + other
        if self.max_cost is None:
            raise SystemExit(f"{what}: about ${cost:.2f} more (${on_monid:.2f} of it from Monid; ${done:.2f} spent so far). "
                             "Ask the person, then run again with --max-cost <total dollars>.")
        if done + cost > self.max_cost:
            raise SystemExit(f"Stopped before {what}: ${done:.2f} spent + about ${cost:.2f} to go is over --max-cost ${self.max_cost:.2f}. "
                             "Nothing more was charged. Ask the person before you raise it.")
        if on_monid:
            wallet = monid.balance()
            if on_monid > wallet:
                raise SystemExit(f"Stopped before {what}: about ${on_monid:.2f} of it is on Monid, but the wallet has ${wallet:.2f}. "
                                 "Top up at https://app.monid.ai/wallet")
        self.log(f"{what}: ${done:.2f} spent, about ${cost:.2f} to go (${on_monid:.2f} on Monid), limit ${self.max_cost:.2f}")

    # ---- spending
    @contextlib.contextmanager
    def _hold(self, usd, what, paid=False):
        """Set the price aside until the cost is in the ledger, so parallel calls and a dearer fallback can never pass
        max_cost together. paid: the job is already bought, so it only counts and is never refused."""
        with self.lock:
            done = monid.spent(self.ledger)
            room = (self.max_cost or 0) - done - self.held - usd
            if room < -1e-9 and not paid:
                raise MonidError(f"{what}: ${usd:.3f} more would pass --max-cost ${self.max_cost or 0:.2f} (${done:.2f} spent, "
                                 f"${self.held:.2f} running). Not started.", code="OVER_LIMIT")
            self.held += usd
        h = {"usd": usd, "cap": round(usd + min(usd * 0.2 + 0.001, max(room, 0)), 6)}  # cap: Monid's own ceiling for one run
        try:
            yield h
        finally:
            with self.lock:
                self.held -= h["usd"]

    def _book(self, h, p, name, run_id, usd, **more):
        with self.lock:
            with open(self.ledger, "a") as f:
                f.write(json.dumps({"runId": f"{p}:{run_id}", "endpoint": f"{p} {name}", "status": "COMPLETED", "usd": round(usd, 6), **more}) + "\n")
            self.held, h["usd"] = self.held - h["usd"], 0

    def _state(self, name):
        os.makedirs(os.path.join(self.dir, ".runs"), exist_ok=True)
        return os.path.join(self.dir, ".runs", name + ".json")

    def forget(self, name):
        """Drop a remembered job, so the next make() starts a new one."""
        for f in (self._state(name), self._state(name + ".monid")):
            if os.path.exists(f):
                os.remove(f)

    def monid(self, name, target, body, timeout=900, attempts=5):
        """A paid Monid call that is not an image or a video, under the same limit and ledger."""
        with self._hold(monid.estimate(*target, body=body), name) as h:
            return monid.run(*target, body=body, max_cost=h["cap"], timeout=timeout, attempts=attempts, log=lambda m: self.log(f"{name} {m}"),
                             state=self._state(name), ledger=self.ledger)

    def make(self, step, name, path, q, min_bytes=1000):
        """Make one image or video and write it to `path`. `name` is the job's name in .runs/: a call that died while a
        video was rendering picks that same job up again. Returns (provider, model)."""
        state, fp = self._state(name), q.print_(self.cfg["steps"][step]["model"])
        saved = {}
        if os.path.exists(state):
            with open(state) as f:
                saved = json.load(f)
            if saved.get("request") != fp:
                saved = {}
        chain, why = self.chain(step), []
        if saved:  # finish the job that is already paid for, wherever it runs, before starting another
            chain = [tuple(saved["entry"])] + [e for e in chain if list(e) != saved["entry"]]
        for e in chain:
            p, model, res = e
            if p in self.down and not saved:
                why.append(f"{p}: {self.down[p]}")
                continue
            job, saved = (saved if saved else {"request": fp, "entry": list(e)}), {}
            try:
                getattr(self, "_" + p)(e, q, name, path, state, job, min_bytes)
                self.forget(name)
                self.log(f"{name}: {model} {res} on {p}")
                return p, model
            except Skip as x:
                monid._drop(state)
                why.append(f"{p} {model}: {x}")
                if x.down and p not in self.down:
                    self.down[p] = str(x)
                    self.log(f"{p} is skipped from here on: {x}")
                elif not x.down:
                    self.log(f"{name}: {model} on {p} did not work: {x}")
        raise MonidError(f"{name}: no provider could make it. " + "; ".join(why), retry=True)

    # ---- Monid
    def _monid(self, e, q, name, path, state, job, min_bytes):
        _, model, res = e
        t = self.cfg["models"][model]["monid"]
        end = t.get(q.mode)
        if not end:
            raise Skip(f"no {q.mode} endpoint")
        with self._hold(self.price(e, q), name) as h:
            try:
                monid._save(state, job)  # which provider has it; monid.run keeps the run itself in <name>.monid.json
                out = monid.run(t["provider"], end, body=monid_body(end, q, res, self.link), max_cost=h["cap"], timeout=1800, attempts=4,
                                state=self._state(name + ".monid"), ledger=self.ledger, log=lambda m: self.log(f"{name} {m}"))
            except MonidError as x:
                # still running, refused, or the answer to the start was lost: another provider could mean paying twice
                if x.code == "WAIT_TIMEOUT" or REFUSED.search(str(x)) or "unreachable" in str(x):
                    raise
                raise Skip(str(x)[:300], down=_monid_down(x))
        monid.save_file(out, path, "image", "video_url", min_bytes=min_bytes)

    # ---- Venice
    def _venice(self, e, q, name, path, state, job, min_bytes):
        _, model, res = e
        m = self.cfg["models"][model]
        if not m["venice"].get(q.mode):
            raise Skip(f"no {q.mode} model")
        paid = bool(job.get("id"))
        with self._hold(job["usd"] if paid else self.price(e, q), name, paid) as h:
            if not paid:
                where, body = venice_body(m["venice"][q.mode], m, q, res, self.link)
                ctype, head, raw = _venice(where, body, paid=True, timeout=600)
                if m["kind"] == "image":
                    if not ctype.startswith("image/"):
                        raise MonidError(f"Venice answered {ctype} instead of an image: {raw[:200]!r}")
                    self._book(h, "venice", model, uuid.uuid4().hex, h["usd"])
                    if (head.get("x-venice-is-content-violation") or "").lower() == "true":
                        raise MonidError(f"{name}: Venice refused the content", code="REFUSED")
                    return _write(path, raw, min_bytes)
                d = json.loads(raw)
                job.update(id=d["queue_id"], url=d.get("download_url"), usd=h["usd"], model=d["model"])
                monid._save(state, job)
            self._venice_wait(name, model, path, state, job, h, min_bytes)

    def _venice_wait(self, name, model, path, state, job, h, min_bytes):
        end = time.time() + 1800
        while time.time() < end:
            try:
                ctype, _, raw = _venice("/video/retrieve", {"model": job["model"], "queue_id": job["id"]}, timeout=600)
            except (Skip, MonidError) as x:
                if isinstance(x, Skip) and (x.down or x.busy):  # a lost connection or key: the job itself is still there
                    raise MonidError(f"{name}: Venice job {job['id']} cannot be read now ({x}). Run the same command again to resume it.", retry=True)
                monid._drop(state)
                raise
            if ctype.startswith("video/"):
                _write(path, raw, min_bytes)
                break
            if json.loads(raw).get("status") == "COMPLETED":
                if not job.get("url"):
                    raise MonidError(f"{name}: Venice says the video is ready but gave no file")
                monid.download(job["url"], path, min_bytes)
                break
            time.sleep(8)
        else:
            raise MonidError(f"{name}: Venice job {job['id']} is still going. Run the same command again to resume it.", retry=True, code="WAIT_TIMEOUT")
        self._book(h, "venice", model, job["id"], job["usd"])

    # ---- TopView
    def _topview(self, e, q, name, path, state, job, min_bytes):
        _, model, res = e
        m = self.cfg["models"][model]
        paid = bool(job.get("id"))
        with self._hold(job["usd"] if paid else self.price(e, q), name, paid) as h:
            if not paid:
                where, body = topview_body(m["topview"]["name"], m, q, res, self.file_id)
                job.update(id=_topview(where + "submit", body, paid=True)["taskId"], url=where, usd=h["usd"])
                monid._save(state, job)
            self._topview_wait(name, model, path, state, job, h, min_bytes)

    def _topview_wait(self, name, model, path, state, job, h, min_bytes):
        end = time.time() + 1800
        while time.time() < end:
            try:
                r = _topview(f"{job['url']}query?" + urllib.parse.urlencode({"taskId": job["id"]}))
            except Skip as x:
                raise MonidError(f"{name}: TopView task {job['id']} cannot be read now ({x}). Run the same command again to resume it.", retry=True)
            if r.get("status") in ("success", "fail"):
                break
            time.sleep(5)
        else:
            raise MonidError(f"{name}: TopView task {job['id']} is still going. Run the same command again to resume it.", retry=True, code="WAIT_TIMEOUT")
        files = [f for f in (r.get("images") or r.get("videos") or []) if f.get("status") == "success" and f.get("filePath")]
        if r["status"] == "fail" or not files:  # TopView gives the credits of a failed task back
            monid._drop(state)
            why = str(r.get("errorMsg") or "failed without a reason")
            if REFUSED.search(why):
                raise MonidError(f"{name}: TopView refused the content: {why[:300]}", code="REFUSED")
            raise Skip(why[:300], down="credit" in why.lower())
        monid.download(files[0]["filePath"], path, min_bytes)
        credits = float(r.get("costCredit") or job["usd"] / self.cfg["topview_usd_per_credit"])
        self._book(h, "topview", model, job["id"], credits * self.cfg["topview_usd_per_credit"], credits=credits)

    # ---- files
    def _once(self, kind, f, make):
        """Upload a file once per process; it is uploaded again when it has changed."""
        key = (kind, f, None if f.startswith("https://") else os.path.getmtime(f))
        with self.lock:
            lock = self.files.setdefault(key, [threading.Lock(), None])
        with lock[0]:
            if lock[1] is None:
                lock[1] = make()
            return lock[1]

    def link(self, f):
        """An https link that Venice and Monid can fetch: Monid's free file storage."""
        return f if f.startswith("https://") else self._once("link", f, lambda: monid.upload(f, f"{self.remote}/{_short(f)}"))

    def file_id(self, f):
        """TopView takes files only through its own upload."""
        def up():
            src, tmp = f, None
            if f.startswith("https://"):
                src = tmp = os.path.join(self.dir, ".runs", uuid.uuid4().hex)
                os.makedirs(os.path.dirname(tmp), exist_ok=True)
                monid.download(f, tmp)
            with open(src, "rb") as h:
                data = h.read()
            if tmp:
                os.remove(tmp)
            ext = "png" if data[:4] == b"\x89PNG" else "jpg" if data[:2] == b"\xff\xd8" else "webp" if data[8:12] == b"WEBP" else \
                "wav" if data[8:12] == b"WAVE" else os.path.splitext(urllib.parse.urlsplit(f).path)[1].lstrip(".").lower() or "png"
            c = _topview("/v1/upload/credential?" + urllib.parse.urlencode({"format": ext}))
            try:
                # the link is signed for the host only, so an empty content type is right, as in TopView's own curl example
                _send(c["uploadUrl"], data, {"content-type": ""}, 300, "PUT").close()
            except (urllib.error.URLError, TimeoutError, ConnectionError) as x:
                raise Skip(f"upload failed: {getattr(x, 'code', x)}")
            if _topview("/v1/upload/check?" + urllib.parse.urlencode({"fileId": c["fileId"]})) is not True:
                raise Skip("upload was not confirmed")
            return c["fileId"]
        return self._once("topview", f, up)


def _monid_down(x):
    return bool(re.search(r"Monid 40[12] |unreachable", str(x)))


def _short(f):
    """A storage name that two different files never share."""
    return hashlib.sha256(os.path.abspath(f).encode()).hexdigest()[:10] + "-" + re.sub(r"[^A-Za-z0-9.-]+", "-", os.path.basename(f))


def _write(path, raw, min_bytes):
    if len(raw) < min_bytes:
        raise MonidError(f"{os.path.basename(str(path))}: only {len(raw)} bytes came back")
    with open(str(path) + ".part", "wb") as f:
        f.write(raw)
    os.replace(str(path) + ".part", path)


def by_provider(rows):
    """'venice $1.20 (nano-banana-3), monid $0.10 (nano-banana-2.1)'"""
    sums = {}
    for p, m, _, usd in rows:
        s = sums.setdefault(p, [0, []])
        s[0] += usd
        s[1] += [m] if m not in s[1] else []
    return ", ".join(f"{p} ${u:.2f} ({', '.join(ms)})" for p, (u, ms) in sums.items()) or "nothing"


def main():
    if len(sys.argv) < 2 or sys.argv[1] != "check" or len(sys.argv) > 3:
        sys.exit(__doc__)
    try:
        m = Media(sys.argv[2] if len(sys.argv) > 2 else ".")
        print("project config:", m.cfg["file"] or "none, models.json as it is")
        for p in PROVIDERS:
            try:
                print(f"{p}: ${m.left(p):.2f} left")
            except Skip as x:
                m.down[p] = str(x)
                print(f"{p}: not available ({x})")
        for step, c in m.cfg["steps"].items():
            video = m.cfg["models"][c["model"]]["kind"] == "video"
            q = Req(first_frame=ANY_URL, seconds=5, sound=False) if step == "story.clip" else \
                Req(refs=[ANY_URL], audio=ANY_URL, seconds=5, aspect="9:16") if video else Req(refs=[ANY_URL], aspect="3:4")
            print(f"\n{step} ({'5 s video' if video else 'one image, one reference'})")
            for e in m.chain(step):
                try:
                    print(f"  {e[0]:8}{e[1]} {e[2]}  ${m.price(e, q):.3f}" + ("  (skipped now)" if e[0] in m.down else ""))
                except Skip as x:
                    print(f"  {e[0]:8}{e[1]} {e[2]}  {x}")
    except MonidError as x:
        sys.exit(str(x))


if __name__ == "__main__":
    main()
