// Profile tracking: pull a tracked profile's latest posts and queue a scrape job for each new
// one. The web worker then runs it like any other job (engagers → profiles → email waterfall).
//
// Each post is scraped once, after it is MIN_AGE_HOURS old (default 20), so most of its
// engagement is in. Called by the daily "track" cron and by "Check now" in the UI.
import { coreEnv, numberEnv } from "./config";
import { pool, instanceId, queueTrackedJob } from "./store";
import { itemsOf, tool, TOOLS, type Spend } from "./tools";
import { parsePostUrl } from "./parse";

export interface TrackedProfile {
  id: number;
  username: string;
  name: string | null;
  headline: string | null;
  active: boolean;
  backfill_days: number;
  max_profiles: number;
  last_checked_at: string | Date | null;
  fetched_at: string | Date | null;
  last_error: string | null;
  created_at: string | Date;
}

export function parseUsername(input: string): string | null {
  const s = String(input || "").trim();
  const m = s.match(/linkedin\.com\/in\/([^/?#]+)/i);
  let decoded: string;
  try { decoded = decodeURIComponent(m ? m[1] : s); } catch { return null; }
  const u = decoded.replace(/\/$/, "").toLowerCase();
  return /^[a-z0-9][a-z0-9\-_%.]{1,99}$/i.test(u) && !u.startsWith("acoa") ? u : null;
}

const MAX_POST_PAGES = 6; // 50 posts each

// Read on when there is another page and this one's oldest post is still inside the window.
export function morePostPages(oldest: Date | null, cursor: string | null | undefined, since: Date): boolean {
  return !!cursor && !!oldest && oldest >= since;
}

// The first check walks back through the backfill. After that, fetched_at is the
// last time posts were saved. A claim that dies before then does not move it, so
// the next run still covers the posts that were never stored. The overlap is one
// minimum age, for a post that was missing from the feed.
export function fetchSince(createdAt: Date, backfillDays: number, fetchedAt: Date | null, minAgeHours: number): Date {
  const backfill = new Date(createdAt.getTime() - backfillDays * 86400_000);
  if (!fetchedAt) return backfill;
  const recent = new Date(fetchedAt.getTime() - minAgeHours * 3600_000);
  return recent > backfill ? recent : backfill;
}

interface FeedPost {
  id?: string; url?: string; text?: string; type?: string;
  author?: { handle?: string; name?: string; headline?: string };
  engagement?: { reactions?: number; comments?: number };
  createdUtc?: number; // seconds
}

const postedAtOf = (it: FeedPost): Date | null => (it.createdUtc ? new Date(it.createdUtc * 1000) : null);
const byAuthor = (it: FeedPost, username: string) => String(it.author?.handle || "").toLowerCase() === username;

// Posts saved while they were too new have no job yet. Once they are old enough,
// queue them even if a later check no longer returns them on the first page.
export async function queueSavedPosts(tp: TrackedProfile, minAgeHours: number): Promise<number> {
  const since = new Date(new Date(tp.created_at).getTime() - tp.backfill_days * 86400_000);
  const { rows } = await pool.query<{ url: string; post_id: string }>(
    `SELECT url, post_id FROM posts
     WHERE tracked_id = $1
       AND posted_at IS NOT NULL
       AND posted_at <= now() - make_interval(hours => $2::int)
       AND posted_at >= $3
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.post_id = posts.post_id)
     ORDER BY posted_at`,
    [tp.id, minAgeHours, since],
  );
  let queued = 0;
  for (const row of rows) queued += await queueTrackedJob(row.url, row.post_id, tp.max_profiles, tp.id);
  return queued;
}

export async function checkProfile(tp: TrackedProfile): Promise<{ username: string; posts?: number; queued?: number; usd?: number; error?: string }> {
  const day = new Date().toISOString().slice(0, 13);
  const minAgeHours = numberEnv(coreEnv().TRACK_MIN_AGE_HOURS, 20);
  try {
    const since = fetchSince(
      new Date(tp.created_at),
      tp.backfill_days,
      tp.fetched_at ? new Date(tp.fetched_at) : null,
      minAgeHours,
    );
    const posts = new Map<string, FeedPost>(); // pages can overlap
    const spend: Spend = { usd: 0 };
    let cursor: string | null | undefined;
    for (let page = 1; page <= MAX_POST_PAGES; page++) {
      const answer = await tool(TOOLS.profilePosts,
        { body: { url: `https://www.linkedin.com/in/${encodeURIComponent(tp.username)}`, includeReposts: false, ...(cursor && { cursor }) } },
        `pe-${instanceId}-tp${tp.id}-${day}-p${page}`, spend);
      if (answer === null) throw new Error("LinkedIn has no public profile with this name.");
      const before = posts.size;
      const found: FeedPost[] = itemsOf(answer, TOOLS.profilePosts);
      for (const it of found) posts.set(String(it.id || it.url), it);
      const times = found.map((it) => postedAtOf(it)?.getTime()).filter((t): t is number => !!t);
      cursor = answer.nextCursor;
      if (posts.size === before || !morePostPages(times.length ? new Date(Math.min(...times)) : null, cursor, since)) break;
    }
    const items = [...posts.values()];
    let queued = 0, seen = 0;
    for (const it of items) {
      if (it.author?.handle && !byAuthor(it, tp.username)) continue;
      const post = parsePostUrl(it.url) || parsePostUrl(String(it.id || "").match(/\d{16,22}/)?.[0]);
      if (!post) continue;
      const postedAt = postedAtOf(it);
      if (!postedAt || postedAt < since) continue;
      seen++;
      const { rows } = await pool.query(
        `INSERT INTO posts (post_id, tracked_id, url, posted_at, post_type, snippet, reactions, comments)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (post_id) DO UPDATE SET reactions = EXCLUDED.reactions, comments = EXCLUDED.comments,
           tracked_id = COALESCE(posts.tracked_id, EXCLUDED.tracked_id)
         RETURNING *`,
        [post.postId, tp.id, post.url, postedAt, it.type || null, String(it.text || "").slice(0, 280),
         it.engagement?.reactions ?? null, it.engagement?.comments ?? null]);
      const row = rows[0] as { url: string };
      const ageH = (Date.now() - postedAt.getTime()) / 3600_000;
      if (ageH < minAgeHours) continue;
      queued += await queueTrackedJob(row.url, post.postId, tp.max_profiles, tp.id);
    }
    queued += await queueSavedPosts(tp, minAgeHours);
    const author = items.find((it) => byAuthor(it, tp.username))?.author;
    await pool.query(
      `UPDATE tracked_profiles SET last_checked_at = now(), fetched_at = now(), last_error = NULL,
         name = COALESCE($2, name), headline = COALESCE($3, headline) WHERE id = $1`,
      [tp.id, author?.name || null, author?.headline || null]);
    return { username: tp.username, posts: seen, queued, usd: spend.usd };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await pool.query("UPDATE tracked_profiles SET last_checked_at = now(), last_error = $2 WHERE id = $1",
      [tp.id, message.slice(0, 500)]);
    return { username: tp.username, error: message };
  }
}

// Claim one profile that is due. last_checked_at becomes "now" so two runs do not
// pick it at once. fetched_at stays at the last completed fetch.
export async function claimDueProfile(): Promise<TrackedProfile | undefined> {
  const { rows } = await pool.query<TrackedProfile>(
    `UPDATE tracked_profiles SET last_checked_at = now()
     WHERE id = (SELECT id FROM tracked_profiles
                 WHERE active AND (last_checked_at IS NULL OR last_checked_at < now() - interval '20 hours')
                 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING *`);
  return rows[0];
}

export async function checkDue(): Promise<Array<{ username: string; posts?: number; queued?: number; usd?: number; error?: string }>> {
  const out = [];
  for (;;) {
    const tp = await claimDueProfile();
    if (!tp) break;
    out.push(await checkProfile(tp));
  }
  return out;
}
