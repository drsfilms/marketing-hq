// Background worker: one job at a time. Stages run in order and the job row records which
// stage is done, so a restart (deploy, crash) resumes where it stopped. Every Monid call
// carries an idempotency key, so a resumed stage replays finished runs instead of paying again.
// Scrape pages and profile batches commit their rows together with that progress, so a replay
// does not add people, comments, or cost a second time.
//
//   reactions → comments → profiles → emails (waterfall) → done
//
// Every call of a job draws on one Budget, jobs.max_usd. When it is used up the job stops and can be retried.
import { coreEnv, numberEnv } from "./config";
import { pool, refreshCounts, instanceId, saveScrapePage, profileBatchKey, PROFILE_BATCH, withTx, type JobRow } from "./store";
import { Budget, defaultLimit, pool as lanes, tool, STEPS, RATES, WIDTH, type Spend } from "./tools";
import { emailWaterfall, enrichPeople } from "./enrich";
import { parseReactions, parseComments, flattenProfile } from "./parse";

export { RATES, emailWaterfall };

// The most each endpoint returns for one post. It has no second page, so a bigger post is cut here.
export const ENGAGEMENT_CAP = 100;
const BATCHES_AT_ONCE = 2;

const STAGES = ["queued", "reactions", "comments", "profiles", "emails", "done"];
const after = (job: JobRow, stage: string) => STAGES.indexOf(job.stage) >= STAGES.indexOf(stage);

function refreshDays(): number {
  return numberEnv(coreEnv().PROFILE_REFRESH_DAYS, 30);
}

const setJob = (id: number, fields: Record<string, unknown>) => {
  const keys = Object.keys(fields);
  return pool.query(
    `UPDATE jobs SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, heartbeat_at = now() WHERE id = $1`,
    [id, ...keys.map((k) => fields[k])],
  );
};
// The `credits` column holds US dollars.
const addCredits = (id: number, n: number) => pool.query("UPDATE jobs SET credits = credits + $2 WHERE id = $1", [id, n]);

async function scrapeEngagement(job: JobRow, key: string, kind: "reaction" | "comment", budget: Budget): Promise<void> {
  if (Number(kind === "reaction" ? job.reactions_page : job.comments_page) > 0) return; // saved before a restart
  const step = kind === "reaction" ? STEPS.reactions : STEPS.comments;
  const spend: Spend = { usd: 0, budget };
  const answer = await tool(step(job.post_url, ENGAGEMENT_CAP), `${key}-${kind}`, spend)
    .catch(async (e) => { await addCredits(job.id, spend.usd); throw e; });
  if (answer === null) throw new Error("LinkedIn has no public post at this URL.");
  const items = answer.items;
  const rows = kind === "reaction" ? parseReactions(items) : parseComments(items);
  await saveScrapePage(job.id, { kind, rows, raw: items.length, credits: spend.usd, page: 1, total: null });
  await refreshCounts(job.id);
}

export interface ProfileBatch {
  batch_key: string;
  urns: string[];
}

// Fix the batch list before any profile call. A restart keeps that membership and
// replays its result, even if some of the people were already saved.
export async function planProfileBatches(job: Pick<JobRow, "id" | "max_profiles">): Promise<ProfileBatch[]> {
  const days = refreshDays();
  const { rows: freshRows } = await pool.query<{ fresh: number }>(
    `SELECT count(*)::int fresh FROM job_people jp JOIN people p ON p.urn = jp.urn
     WHERE jp.job_id = $1 AND p.profiled_at > now() - make_interval(days => $2)`,
    [job.id, days]);
  const fresh = freshRows[0]?.fresh ?? 0;
  const { rows: heldRows } = await pool.query<{ held: number }>(
    `SELECT count(DISTINCT u)::int held
     FROM profile_batches b
     CROSS JOIN LATERAL unnest(b.urns) AS u
     JOIN people p ON p.urn = u
     WHERE b.job_id = $1 AND NOT b.done
       AND (p.profiled_at IS NULL OR p.profiled_at <= now() - make_interval(days => $2))`,
    [job.id, days]);
  const held = heldRows[0]?.held ?? 0;
  const budget = Math.max(0, job.max_profiles - fresh - held);
  if (budget > 0) {
    const { rows } = await pool.query<{ urn: string }>(
      `SELECT p.urn FROM job_people jp JOIN people p ON p.urn = jp.urn
       WHERE jp.job_id = $1
         AND (p.profiled_at IS NULL OR p.profiled_at <= now() - make_interval(days => $2))
         AND (p.profile_failed_at IS NULL OR p.profile_failed_at <= now() - interval '7 days')
         AND NOT EXISTS (
           SELECT 1 FROM profile_batches b
           WHERE b.job_id = $1 AND NOT b.done AND p.urn = ANY(b.urns)
         )
       ORDER BY jp.commented DESC, p.urn LIMIT $3`,
      [job.id, days, budget]);
    for (let i = 0; i < rows.length; i += PROFILE_BATCH) {
      const ids = rows.slice(i, i + PROFILE_BATCH).map((r) => r.urn);
      await pool.query(
        `INSERT INTO profile_batches (job_id, batch_key, urns) VALUES ($1, $2, $3)
         ON CONFLICT (job_id, batch_key) DO NOTHING`,
        [job.id, profileBatchKey(ids), ids]);
    }
  }
  const { rows } = await pool.query<ProfileBatch>(
    "SELECT batch_key, urns FROM profile_batches WHERE job_id = $1 AND NOT done ORDER BY batch_key",
    [job.id]);
  return rows.map((row) => ({ ...row, urns: asTextArray(row.urns) }));
}

function asTextArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value.startsWith("{") && value.endsWith("}")) {
    return value.slice(1, -1).split(",").filter(Boolean);
  }
  return [];
}

// Save every profile in the batch, then mark the batch done and add its cost.
// Either all of that commits, or the batch stays open and the cost is not counted.
export async function applyProfileBatch(jobId: number, batch: ProfileBatch, items: Array<Record<string, unknown>>, usd: number): Promise<void> {
  const ids = asTextArray(batch.urns);
  await withTx(async (client) => {
    const seen = new Set<string>();
    for (const x of items) {
      const urn = x.id as string;
      if (!ids.includes(urn)) continue;
      seen.add(urn);
      const p = flattenProfile(x);
      await client.query(
        `UPDATE people SET data = $2::jsonb, name = COALESCE(NULLIF($3,''), name),
           headline = COALESCE(NULLIF($4,''), headline), profile_url = COALESCE(NULLIF($5,''), profile_url),
           enriched_at = CASE WHEN COALESCE(data->>'company','') = $6 THEN enriched_at ELSE NULL END,
           profiled_at = now(), profile_failed_at = NULL, updated_at = now() WHERE urn = $1`,
        [urn, JSON.stringify(p), p.name, p.headline, p.profileUrl, p.company || ""],
      );
    }
    const missed = ids.filter((u) => !seen.has(u));
    if (missed.length) await client.query("UPDATE people SET profile_failed_at = now() WHERE urn = ANY($1)", [missed]);
    const { rowCount } = await client.query(
      "UPDATE profile_batches SET done = true WHERE job_id = $1 AND batch_key = $2 AND NOT done",
      [jobId, batch.batch_key]);
    if (rowCount) await client.query("UPDATE jobs SET credits = credits + $2, heartbeat_at = now() WHERE id = $1", [jobId, usd]);
  });
  await refreshCounts(jobId);
}

async function scrapeProfiles(job: JobRow, key: string, budget: Budget): Promise<void> {
  await lanes(await planProfileBatches(job), BATCHES_AT_ONCE, async (batch) => {
    const { rows } = await pool.query<{ urn: string; profile_url: string | null }>("SELECT urn, profile_url FROM people WHERE urn = ANY($1)", [batch.urns]);
    const spend: Spend = { usd: 0, budget };
    const items: Array<Record<string, unknown>> = [];
    await lanes(rows, WIDTH, async (p) => {
      const url = p.profile_url || `https://www.linkedin.com/in/${p.urn}`;
      const profile = await tool(STEPS.profile(url), `${key}-p-${p.urn}`, spend);
      if (profile?.firstName) items.push({ ...profile, id: p.urn });
    }).catch(async (e) => { await addCredits(job.id, spend.usd); throw e; });
    await applyProfileBatch(job.id, batch, items, spend.usd);
  });
}

async function findEmails(job: JobRow, key: string, budget: Budget): Promise<void> {
  for (let round = 0; round < 1000; round++) {
    const { rows } = await pool.query(
      `SELECT p.urn, p.data FROM job_people jp JOIN people p ON p.urn = jp.urn
       WHERE jp.job_id = $1 AND p.profiled_at IS NOT NULL AND p.enriched_at IS NULL
       ORDER BY jp.commented DESC, p.urn LIMIT 50`, [job.id]);
    if (!rows.length) break;
    const spend: Spend = { usd: 0, budget };
    try {
      await enrichPeople(rows, `${key}-e`, spend, async (urn: string, r: { email: string; source: string | null; verify: string | null; tried: unknown; firmo: Record<string, unknown> }) => {
        await pool.query(
          `UPDATE people SET email = NULLIF($2,''), email_source = $3, email_verify = $4, enrich = $5::jsonb,
             data = data || $6::jsonb,
             enriched_at = now(), updated_at = now()
           WHERE urn = $1`,
          [urn, r.email, r.source, r.verify, JSON.stringify(r.tried), JSON.stringify(r.firmo)]);
      });
    } finally {
      await addCredits(job.id, spend.usd); // also what was spent before a failure
    }
    await refreshCounts(job.id);
  }
}

export async function runJob(job: JobRow): Promise<void> {
  const key = `pe-${instanceId}-${job.post_id}-j${job.id}-a${job.attempt}`;
  const beat = setInterval(() => pool.query("UPDATE jobs SET heartbeat_at = now() WHERE id = $1", [job.id]).catch(() => {}), 30_000);
  const next = async (stage: string) => { await setJob(job.id, { stage }); job.stage = stage; };
  const budget = new Budget(job.max_usd == null ? defaultLimit(job.max_profiles) : Number(job.max_usd));
  budget.usd = Number(job.credits);
  try {
    if (!after(job, "reactions")) await next("reactions");
    if (job.stage === "reactions") { await scrapeEngagement(job, key, "reaction", budget); await next("comments"); }
    if (job.stage === "comments") { await scrapeEngagement(job, key, "comment", budget); await next("profiles"); }
    if (job.stage === "profiles") { await scrapeProfiles(job, key, budget); await next("emails"); }
    if (job.stage === "emails") { await findEmails(job, key, budget); }
    await refreshCounts(job.id);
    await setJob(job.id, { stage: "done", status: "done", error: null, finished_at: new Date() });
    await pool.query("UPDATE posts SET scrapes = scrapes + 1, last_scraped_at = now() WHERE post_id = $1", [job.post_id]);
  } catch (e) {
    console.error(`job ${job.id} failed:`, e);
    const message = e instanceof Error ? e.message : String(e);
    await setJob(job.id, { status: "failed", error: message.slice(0, 1000), finished_at: new Date() });
  } finally {
    clearInterval(beat);
  }
}

export async function claim(): Promise<JobRow | undefined> {
  const { rows } = await pool.query<JobRow>(
    `UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, now()), heartbeat_at = now()
     WHERE id = (SELECT id FROM jobs
                 WHERE status = 'queued' OR (status = 'running' AND heartbeat_at < now() - interval '3 minutes')
                 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING *`);
  return rows[0];
}

// Asked by the Worker in front of the app (`busy` in app.json): true keeps the container from going to sleep.
export async function jobsWaiting(): Promise<boolean> {
  const { rows } = await pool.query("SELECT 1 FROM jobs WHERE status IN ('queued', 'running') LIMIT 1");
  return rows.length > 0;
}

export function startWorker(): void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      let job: JobRow | undefined;
      while ((job = await claim())) await runJob(job);
    } catch (e) {
      console.error("worker tick:", e);
    } finally {
      busy = false;
    }
  };
  setInterval(tick, 5000);
  tick();
}
