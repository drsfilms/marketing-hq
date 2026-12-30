// Rank tracker: ten Google results a call. "Not in the results" is only written down after a second source says so too.
import { searchPage } from "@app/client/seo";
import { q, one, pool } from "./db.mjs";
import { find, lanes, maybe } from "./tools.mjs";
import { marketOf, cleanDomain } from "./seo.mjs";

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const isSite = (host, d) => host === d || host.endsWith("." + d);

/** `last` is the position of the check before, or null. */
export async function checkKeyword(p, keyword, ctx, last = null) {
  const depth = [10, 20, 30, 50, 100].includes(Number(p.rank_depth)) ? Number(p.rank_depth) : 20;
  const domain = cleanDomain(p.domain), comps = (p.competitors || []).map(cleanDomain);
  const market = marketOf({ loc: p.location, lang: p.language });
  const row = (o) => ({ pos: o.position, domain: hostOf(o.url), url: o.url, title: o.title });
  const top = [];
  for (let page = 1; page <= depth / 10; page++) {
    const r = await find(ctx, "google results", searchPage({ q: keyword, page, ...market }), { ttlDays: 0.5 });
    const org = r?.organic || [];
    top.push(...org.map(row));
    if (org.length < 5) break; // ran out of results
  }
  let mine = top.find((t) => isSite(t.domain, domain));
  if (!mine) {
    // The page it was on last time; page 1 when it never ranked, which the cheap second source can answer.
    const page = last && last <= depth ? Math.ceil(last / 10) : 1;
    const again = await maybe(ctx, "google results, second source", searchPage({ q: keyword, page, ...market }).slice(1), { ttlDays: 0.5 });
    mine = (again?.organic || []).map(row).find((t) => isSite(t.domain, domain));
  }
  const competitors = {};
  for (const c of comps) { const hit = top.find((t) => isSite(t.domain, c)); competitors[c] = hit ? hit.pos : null; }
  return { position: mine ? mine.pos : null, url: mine ? mine.url : null, depth, competitors, top: top.slice(0, 20) };
}

export async function checkRanks(p, ctx, progress = () => {}, ids = null) {
  const tracked = await q(`SELECT * FROM tracked WHERE project_id = $1 ${ids ? "AND id = ANY($2::int[])" : ""} ORDER BY id`, ids ? [p.id, ids] : [p.id]);
  let done = 0;
  const errors = [];
  await lanes(tracked, 4, async (t) => {
    const last = await one("SELECT position FROM ranks WHERE tracked_id = $1 AND day < current_date ORDER BY day DESC LIMIT 1", [t.id]);
    const r = await checkKeyword(p, t.keyword, ctx, last?.position).catch((e) => ({ error: e.message }));
    progress(`checked ${++done} of ${tracked.length}`);
    if (r.error) return void errors.push(`${t.keyword}: ${r.error}`);
    await pool.query(
      `INSERT INTO ranks (tracked_id, day, position, url, depth, competitors, top) VALUES ($1, current_date, $2, $3, $4, $5, $6)
       ON CONFLICT (tracked_id, day) DO UPDATE SET position = $2, url = $3, depth = $4, competitors = $5, top = $6`,
      [t.id, r.position, r.url, r.depth, JSON.stringify(r.competitors), JSON.stringify(r.top)]);
  });
  // A failed check is not "not ranking": the day stays empty, and the run says so.
  if (errors.length && errors.length === tracked.length) throw new Error(`every rank check failed. ${errors[0]}`);
  return { checked: tracked.length - errors.length, failed: errors.length, errors: errors.slice(0, 5) };
}

export async function rankTable(projectId) {
  const rows = await q(`
    SELECT t.id, t.keyword, t.created_at,
      (SELECT row_to_json(r) FROM (SELECT day, position, url, competitors FROM ranks WHERE tracked_id = t.id ORDER BY day DESC LIMIT 1) r) AS last,
      (SELECT position FROM ranks WHERE tracked_id = t.id AND day <= current_date - 1 ORDER BY day DESC LIMIT 1) AS d1,
      (SELECT position FROM ranks WHERE tracked_id = t.id AND day <= current_date - 7 ORDER BY day DESC LIMIT 1) AS d7,
      (SELECT position FROM ranks WHERE tracked_id = t.id AND day <= current_date - 30 ORDER BY day DESC LIMIT 1) AS d30,
      (SELECT min(position) FROM ranks WHERE tracked_id = t.id) AS best,
      (SELECT coalesce(json_agg(json_build_array(day, position) ORDER BY day), '[]') FROM ranks WHERE tracked_id = t.id AND day > current_date - 60) AS history
    FROM tracked t WHERE t.project_id = $1 ORDER BY t.keyword`, [projectId]);
  return rows.map((r) => {
    const pos = r.last ? r.last.position : null;
    const ch = (old) => (pos != null && old != null ? old - pos : null);
    return { id: r.id, keyword: r.keyword, position: pos, url: r.last ? r.last.url : null, checked: r.last ? r.last.day : null,
      competitors: r.last ? r.last.competitors : {}, change1: ch(r.d1), change7: ch(r.d7), change30: ch(r.d30), best: r.best, history: r.history };
  });
}
