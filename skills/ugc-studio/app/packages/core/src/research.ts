// @ts-nocheck
// Website → product brief → Reddit → pains, desired outcomes, angles.
// Port of reddit-pain-research/research.py + the studio's insight step.
import { ask, BEST, runFirst } from "@app/client";
import { page, redditComments, redditSearch } from "@app/client/steps";
import { lanes } from "./tools";
import { prompt } from "./prompts";

const SKIP_AUTHORS = new Set(["AutoModerator", "[deleted]", null, undefined, "None"]);
const SKIP_BODIES = new Set(["[deleted]", "[removed]", ""]);
const STOP = new Set("with your from that this what when have best help does guys into about they them just like brand brands people".split(" "));

const decode = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));

export async function fetchSite(url) {
  const u = /^https?:\/\//.test(url) ? url : "https://" + url;
  const r = await fetch(u, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`could not load ${u}: ${r.status}`);
  const s = await r.text();
  const out = [];
  const title = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title) out.push("TITLE: " + decode(title[1]).trim());
  const meta = s.match(/name="description"\s+content="([^"]+)/i);
  if (meta) out.push("META: " + decode(meta[1]));
  const body = s.replace(/<(script|style|svg|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  for (const m of body.matchAll(/<(h[1-3]|p|li|button|a)[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const t = decode(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (t.length >= 3 && t.length <= 400) out.push(`${m[1].toUpperCase()}: ${t}`);
  }
  return [...new Set(out)].join("\n").slice(0, 12000);
}

export async function readSite(url, { budget } = {}) {
  let failure;
  const text = await fetchSite(url).catch((e) => { failure = e; return ""; });
  if (text.length >= 400) return text;
  // Blocked, or a page that is written by JavaScript: ask a service that opens it in a browser.
  try {
    const { output } = await runFirst(page(/^https?:\/\//.test(url) ? url : "https://" + url, { chars: 12000 }), { budget });
    const more = [output.title && "TITLE: " + output.title, output.description && "META: " + output.description, output.text].filter(Boolean).join("\n");
    if (more.length > text.length) return more.slice(0, 12000);
  } catch (e) { failure ||= e; }
  if (!text) throw new Error(`could not read ${url}: ${failure?.message || "the page is empty"}`);
  return text;
}

const idOf = (url) => url.match(/\/comments\/(\w+)/)?.[1] || url.split("?")[0];
const subOf = (url) => url.match(/\/r\/([^/]+)/)?.[1] || "reddit";

export async function reddit(queries, { top = 25, key = "r", budget } = {}) {
  let failure, answered = 0;
  const results = await lanes(queries, 4, async (q, i) => {
    try {
      const { output } = await runFirst(redditSearch(q), { key: `${key}-s${i}`, budget });
      answered++;
      return [q, output];
    } catch (e) { failure = e; return [q, []]; }
  });
  if (queries.length && !answered) throw new Error(`Reddit could not be searched: ${failure.message}`);
  const posts = new Map();
  for (const [q, ps] of results) for (const p of ps) {
    if (!p.url) continue;
    const id = p.id = idOf(p.url);
    if (!posts.has(id)) posts.set(id, { id, subreddit: subOf(p.url), title: p.title || "", selftext: (p.text || "").trim(), url: p.url,
      score: +(p.score || 0), date: p.date, queries: [] });
    posts.get(id).queries.push(q);
  }
  // round-robin in Reddit's relevance order per query; drop posts sharing no keyword with the query
  const onTopic = (p, q) => {
    const text = (p.title + " " + p.selftext).toLowerCase();
    const terms = (q.toLowerCase().match(/[a-z]{4,}/g) || []).filter((t) => !STOP.has(t));
    return terms.filter((t) => text.includes(t) || text.includes(t.replace(/s$/, ""))).length >= Math.min(2, terms.length);
  };
  const lanesIds = results.map(([, ps]) => ps.map((p) => p.id));
  const picked = [], seen = new Set();
  for (let i = 0; picked.length < top && lanesIds.some((l) => i < l.length); i++) {
    results.forEach(([q], k) => {
      const id = lanesIds[k][i];
      if (picked.length >= top || !id || !posts.has(id) || seen.has(id)) return;
      seen.add(id);
      const p = posts.get(id);
      if (onTopic(p, q)) picked.push(p);
    });
  }
  await lanes(picked, 4, async (p) => {
    try {
      const { output } = await runFirst(redditComments(p.url), { key: `${key}-t${p.id}`, budget });
      p.comments = output.map((c) => ({ author: c.author, score: +(c.score || 0), body: (c.text || "").trim() }))
        .filter((c) => !SKIP_AUTHORS.has(c.author) && !SKIP_BODIES.has(c.body)).sort((a, b) => b.score - a.score);
    } catch { p.comments = []; }
  });
  const told = picked.filter((p) => p.comments.length || p.selftext.length > 200);
  const day = (d) => { const t = new Date(typeof d === "number" && d < 1e12 ? d * 1000 : d); return d && !Number.isNaN(t.getTime()) ? t.toISOString().slice(0, 10) : "?"; };
  const lines = [`# Reddit corpus — ${told.length} threads\n`];
  for (const p of told) {
    lines.push(`\n## ${p.title}\nr/${p.subreddit} · ${day(p.date)} · score ${p.score}\n${p.url}\n`);
    if (p.selftext) lines.push("\n" + p.selftext.slice(0, 1500) + "\n");
    for (const c of p.comments.slice(0, 15)) lines.push(`- (${c.score}) ${c.body.replace(/\s+/g, " ").slice(0, 600)}\n`);
  }
  return { corpus: lines.join(""), threads: told.length };
}

export const product = (url, site, budget) => ask({ prompt: prompt("product.md", { url, site }), model: BEST, maxTokens: 8000, json: true, budget });

export async function insights(url, prod, corpus, budget) {
  const r = await ask({ model: BEST, maxTokens: 12000, json: true, budget, prompt: prompt("insights.md", {
    brand: prod.brand, url, what: prod.what, buyers: prod.buyers, jobs: (prod.jobs || []).join("; "), corpus: corpus.slice(0, 150000) }) });
  const flat = corpus.toLowerCase().replace(/\W+/g, " ");
  for (const k of ["pains", "outcomes"]) for (const x of r.data[k] || []) {
    if (x.url && !corpus.includes(x.url)) x.url = "";  // never keep a link that is not in the corpus
    if (k === "pains" && x.quote) {
      const probe = x.quote.split("...")[0].toLowerCase().replace(/\W+/g, " ").trim().slice(0, 40);
      if (probe && !flat.includes(probe)) x.quote = "";
    }
  }
  return r;
}
