import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "./config";
import type { EngagerPersonInput } from "./linkedin-engagers";
import {
  finishEngagerRun,
  insertEngagerRun,
  replaceEngagers,
} from "./linkedin-engagers";

// Copy to packages/core/src/linkedin-engagers-pipeline.ts.
//
// npm runs job scripts with cwd = packages/jobs. Resolve repo files from
// projectRoot(), which walks up to the .env (or the scaffold's manifest).

// Monid endpoints, "<provider> <endpoint>". The LinkedIn ones name a route, so
// each call has one flat price instead of a price per row.
export const POSTS_TOOL = "anyapi /linkedin.profile_posts_full";
export const COMMENTS_TOOL = "anyapi /linkedin.post_comments";
export const REACTIONS_TOOL = "anyapi /linkedin.post_reactions";
export const MATCH_TOOL = "apollo /people/match";
export const VERIFY_TOOL = "hunterio /email-verifier";
const ROUTE = "harvestapi";

/** Most one call may cost, US dollars: the live price on 2026-12-29 plus a small margin. */
export const MAX_COST: Record<string, number> = {
  [POSTS_TOOL]: 0.006,
  [COMMENTS_TOOL]: 0.005,
  [REACTIONS_TOOL]: 0.005,
  [MATCH_TOOL]: 0.03,
  [VERIFY_TOOL]: 0.015,
};
const DAILY_POSTS_FETCH = 20;
const MAX_FAILURES_IN_A_ROW = 3;
const HOUR_MS = 60 * 60 * 1000;

export interface ToolInput {
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
}

export interface ToolRunOptions {
  timeoutSeconds?: number;
}

/** What the job uses to call Monid. Tests pass a fake. */
export interface ToolRunner {
  run<T = unknown>(
    tool: string,
    input: ToolInput,
    options?: ToolRunOptions,
  ): Promise<T>;
}

/** The next call would go over the dollar limit for this job. Never swallowed. */
export class BudgetError extends Error {
  override name = "BudgetError";
}

export interface EngagerRunSummary {
  runId: number;
  slug: string;
  status: "running" | "succeeded" | "failed";
  engagers: number;
  emails: number;
  verified: number;
  excluded: number;
  notFound: number;
  skippedUrn: number;
  lastError?: string;
}

export interface EngagerJobResult {
  runs: EngagerRunSummary[];
}

export interface ScrapedPost {
  activityId: string;
  postUrl: string;
  postedAt: string | null;
  groupPost: boolean;
}

export function influencersFile(from: string = process.cwd()): string {
  return join(projectRoot(from), "linkedin-engagers", "influencers.txt");
}

export function excludeEmailsFile(from: string = process.cwd()): string {
  return join(projectRoot(from), "linkedin-engagers", "exclude-emails.txt");
}

export function isUrnUrl(linkedinUrl: string | null | undefined): boolean {
  return Boolean(linkedinUrl && linkedinUrl.toLowerCase().includes("/in/aco"));
}

export function isDeliverable(result: string | null | undefined): boolean {
  return result === "ok" || result === "catch_all";
}

/** Only people have an /in/ or /pub/ page. Companies react too; they cannot be matched to an email. */
export function isPersonUrl(linkedinUrl: string): boolean {
  return /linkedin\.com\/(in|pub)\/[^/?#]+/i.test(linkedinUrl);
}

export function canonicalLinkedinUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

export function parseInfluencerLine(line: string): string {
  const trimmed = line.trim();
  const match = trimmed.match(/linkedin\.com\/in\/([^/?#]+)/i);
  return (match?.[1] ?? trimmed).replace(/\/$/, "");
}

export function readNameList(filePath: string): string[] {
  if (!existsSync(filePath)) {
    throw new Error(`Missing ${filePath}`);
  }
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map(parseInfluencerLine)
    .filter((line) => line.length > 0);
}

export function isPostInDailyWindow(
  postedAt: string | null,
  now: Date,
): boolean {
  if (!postedAt) return false;
  const posted = new Date(postedAt);
  if (Number.isNaN(posted.getTime())) return false;
  const ageMs = now.getTime() - posted.getTime();
  return ageMs >= 24 * HOUR_MS && ageMs < 72 * HOUR_MS;
}

export function activityIdFromText(value: string): string | null {
  const urn = value.match(/urn:li:activity:(\d+)/);
  if (urn?.[1]) return urn[1];
  const dashed = value.match(/activity-(\d+)/);
  if (dashed?.[1]) return dashed[1];
  return null;
}

export function extractPosts(body: unknown): ScrapedPost[] {
  const posts: ScrapedPost[] = [];
  for (const row of asRows(body)) {
    const url = readString(row.url) ?? readString(row.publicationUrl) ?? "";
    const id = String(row.id ?? "");
    const activityId =
      activityIdFromText(url) ??
      activityIdFromText(readString(row.publicationUrl) ?? "") ??
      activityIdFromText(id) ??
      (/^\d+$/.test(id) ? id : null);
    if (!activityId) continue;
    posts.push({
      activityId,
      postUrl: `https://www.linkedin.com/feed/update/urn:li:activity:${activityId}/`,
      postedAt: readPostedAt(row),
      groupPost: url.includes("groupPost"),
    });
  }
  return posts;
}

export function selectDailyPosts(posts: ScrapedPost[], now: Date): ScrapedPost[] {
  return posts.filter(
    (post) => !post.groupPost && isPostInDailyWindow(post.postedAt, now),
  );
}

export function dedupeEngagers(
  people: EngagerPersonInput[],
): EngagerPersonInput[] {
  const byUrl = new Map<string, EngagerPersonInput>();
  for (const person of people) {
    if (!person.linkedinUrl?.trim()) continue;
    const key = canonicalLinkedinUrl(person.linkedinUrl);
    const previous = byUrl.get(key);
    if (!previous) {
      byUrl.set(key, person);
      continue;
    }
    if (
      previous.engagementType === "reaction" &&
      person.engagementType === "comment"
    ) {
      byUrl.set(key, { ...person, linkedinUrl: person.linkedinUrl });
    }
  }
  return [...byUrl.values()];
}

/** URN profiles stay on the run but are not sent to Apollo or Hunter. */
export function markUrnSkips(people: EngagerPersonInput[]): EngagerPersonInput[] {
  return people.map((person) =>
    isUrnUrl(person.linkedinUrl)
      ? { ...person, excludedReason: person.excludedReason ?? "skipped_urn" }
      : person,
  );
}

export function markExclusions(
  people: EngagerPersonInput[],
  emails: ReadonlySet<string>,
): EngagerPersonInput[] {
  return people.map((person) => {
    const email = person.email?.trim().toLowerCase();
    if (!email || !emails.has(email) || person.excludedReason === "skipped_urn") {
      return person;
    }
    return { ...person, excludedReason: person.excludedReason ?? "crm" };
  });
}

export function countEngagers(people: EngagerPersonInput[]): {
  engagers: number;
  emails: number;
  verified: number;
  excluded: number;
  notFound: number;
  skippedUrn: number;
} {
  return {
    engagers: people.length,
    emails: people.filter((person) => Boolean(person.email)).length,
    verified: people.filter(
      (person) =>
        isDeliverable(person.verificationResult) &&
        person.excludedReason !== "crm",
    ).length,
    excluded: people.filter((person) => person.excludedReason === "crm").length,
    notFound: people.filter(
      (person) =>
        !person.email &&
        person.excludedReason !== "crm" &&
        person.excludedReason !== "skipped_urn",
    ).length,
    skippedUrn: people.filter((person) => person.excludedReason === "skipped_urn")
      .length,
  };
}

export async function runLinkedinEngagersJob(options: {
  tools: ToolRunner;
  influencersPath: string;
  excludeEmailsPath?: string;
  now?: Date;
}): Promise<EngagerJobResult> {
  const now = options.now ?? new Date();
  const usernames = readNameList(options.influencersPath);
  const excluded = readExcludedEmails(options.excludeEmailsPath);
  const runs: EngagerRunSummary[] = [];
  for (const username of usernames) {
    runs.push(
      await enrichInfluencer({
        tools: options.tools,
        username,
        excluded,
        now,
      }),
    );
  }
  return { runs };
}

/** Answers in the shape Monid documents for each endpoint. No network, no spend. */
export function fixtureToolRunner(now = new Date()): ToolRunner {
  const hoursAgo = (hours: number) =>
    Math.floor((now.getTime() - hours * HOUR_MS) / 1000);
  const items = (rows: unknown[]) => ({ output: { data: { items: rows } } });
  return {
    async run<T>(tool: string, input: ToolInput): Promise<T> {
      const url = String(input.body?.url ?? "");
      if (tool === POSTS_TOOL) {
        return items([
          post("1001", hoursAgo(36), false),
          post("1002", hoursAgo(2), false),
          post("1003", hoursAgo(100), false),
          post("1004", hoursAgo(36), true),
        ]) as T;
      }
      if (tool === COMMENTS_TOOL) {
        if (!url.includes("1001")) return items([]) as T;
        return items([
          {
            commentary: "Useful writeup",
            actor: {
              linkedinUrl: "https://www.linkedin.com/in/ada-fixture",
              name: "Ada Fixture",
              position: "Engineer",
            },
          },
          { commentary: "no profile" },
        ]) as T;
      }
      if (tool === REACTIONS_TOOL) {
        if (!url.includes("1001")) return items([]) as T;
        return items([
          reaction("https://www.linkedin.com/in/ada-fixture", "Ada Fixture", "Engineer"),
          reaction(
            "https://www.linkedin.com/in/ACoFIXTUREURN",
            "Urn Fixture",
            "Hidden",
          ),
          reaction(
            "https://www.linkedin.com/in/grace-fixture",
            "Grace Fixture",
            "Operator",
          ),
          reaction(
            "https://www.linkedin.com/company/fixture-labs",
            "Fixture Labs",
            "100 followers",
          ),
        ]) as T;
      }
      if (tool === MATCH_TOOL) {
        const profile = String(input.query?.linkedin_url ?? "");
        if (!profile.includes("ada-fixture")) return { person: null } as T;
        return {
          person: {
            email: "ada.fixture@example.com",
            email_status: "verified",
            organization: { name: "Fixture Labs" },
            country: "US",
          },
        } as T;
      }
      if (tool === VERIFY_TOOL) {
        const email = String(input.query?.email ?? "");
        return {
          data: {
            email,
            status: email === "ada.fixture@example.com" ? "valid" : "invalid",
          },
        } as T;
      }
      throw new Error(`fixture has no tool ${tool}`);
    },
  };
}

async function enrichInfluencer(options: {
  tools: ToolRunner;
  username: string;
  excluded: Set<string>;
  now: Date;
}): Promise<EngagerRunSummary> {
  const sourceUrl = `https://www.linkedin.com/in/${options.username}`;
  const slug = await insertUniqueSlug({
    sourceUrl,
    sourceKind: "profile",
    slug: `${slugPart(options.username)}-${options.now.toISOString().slice(0, 10)}`,
    crmEnabled: options.excluded.size > 0,
    crmSystem: options.excluded.size > 0 ? "exclude-file" : null,
  });
  let people: EngagerPersonInput[] = [];
  try {
    const postsBody = await options.tools.run(
      POSTS_TOOL,
      { body: { url: sourceUrl, limit: DAILY_POSTS_FETCH, route: ROUTE } },
      { timeoutSeconds: 120 },
    );
    const posts = selectDailyPosts(extractPosts(postsBody), options.now);
    const scraped: EngagerPersonInput[] = [];
    for (const post of posts) {
      scraped.push(...(await scrapePost(options.tools, post)));
    }
    people = markUrnSkips(dedupeEngagers(scraped));
    await replaceEngagers(slug.id, people);
    await attachEmails(
      people.filter((person) => !person.excludedReason),
      options.tools,
    );
    people = markExclusions(people, options.excluded);
    await verifyEmails(people, options.tools);
    await replaceEngagers(slug.id, people);
    const counts = countEngagers(people);
    await finishEngagerRun(slug.id, { status: "succeeded", ...counts });
    console.log(JSON.stringify({ influencer: options.username, runId: slug.id, ...counts }));
    return { runId: slug.id, slug: slug.slug, status: "succeeded", ...counts };
  } catch (error) {
    const lastError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    // Whatever was found before the failure is paid for. Keep it on the run.
    people = markExclusions(people, options.excluded);
    if (people.length > 0) await replaceEngagers(slug.id, people);
    const counts = countEngagers(people);
    await finishEngagerRun(slug.id, { status: "failed", ...counts, lastError });
    console.error(
      JSON.stringify({ influencer: options.username, runId: slug.id, failed: lastError }),
    );
    return { runId: slug.id, slug: slug.slug, status: "failed", ...counts, lastError };
  }
}

/** Up to 100 comments and 100 reactions a post, which is the most these endpoints return. */
async function scrapePost(
  tools: ToolRunner,
  post: ScrapedPost,
): Promise<EngagerPersonInput[]> {
  const input = { body: { url: post.postUrl, limit: 100, route: ROUTE } };
  const comments = asRows(
    await tools.run(COMMENTS_TOOL, input, { timeoutSeconds: 120 }),
  ).map((row) => normalizeEngager(row, "comment", post.postUrl));
  let reactions: (EngagerPersonInput | null)[] = [];
  try {
    reactions = asRows(
      await tools.run(REACTIONS_TOOL, input, { timeoutSeconds: 240 }),
    ).map((row) => normalizeEngager(row, "reaction", post.postUrl));
  } catch (error) {
    if (error instanceof BudgetError) throw error;
    console.warn(
      `reactions failed for ${post.activityId}; keeping its comments: ${String(error)}`,
    );
  }
  return [...comments, ...reactions].filter(
    (person): person is EngagerPersonInput => person !== null,
  );
}

/**
 * Runs `step` for each person. One bad answer does not lose the rest, but
 * several in a row (no key, empty wallet, provider down) stop the run.
 */
async function forEachPerson(
  people: EngagerPersonInput[],
  step: (person: EngagerPersonInput) => Promise<void>,
  onError: (person: EngagerPersonInput) => void,
): Promise<void> {
  let failures = 0;
  for (const person of people) {
    try {
      await step(person);
      failures = 0;
    } catch (error) {
      failures += 1;
      onError(person);
      if (error instanceof BudgetError || failures >= MAX_FAILURES_IN_A_ROW) {
        throw error;
      }
      console.warn(`${person.linkedinUrl}: ${String(error)}`);
    }
  }
}

async function attachEmails(
  people: EngagerPersonInput[],
  tools: ToolRunner,
): Promise<void> {
  await forEachPerson(
    people,
    async (person) => {
      const body = await tools.run(
        MATCH_TOOL,
        { query: { linkedin_url: person.linkedinUrl } },
        { timeoutSeconds: 120 },
      );
      const extracted = extractApolloEmail(unwrapPerson(body));
      person.email = extracted.email;
      person.emailStatus = extracted.email ? extracted.emailStatus : "not_found";
      person.company = person.company ?? extracted.company;
      person.country = person.country ?? extracted.country;
    },
    (person) => {
      person.emailStatus = "error";
    },
  );
}

async function verifyEmails(
  people: EngagerPersonInput[],
  tools: ToolRunner,
): Promise<void> {
  await forEachPerson(
    people.filter((person) => person.email && !person.excludedReason),
    async (person) => {
      const body = await tools.run(
        VERIFY_TOOL,
        { query: { email: person.email } },
        { timeoutSeconds: 180 },
      );
      person.verificationResult = readVerifierResult(body);
    },
    (person) => {
      person.verificationResult = "unknown";
    },
  );
}

async function insertUniqueSlug(input: {
  sourceUrl: string;
  sourceKind: "post" | "profile";
  slug: string;
  crmEnabled: boolean;
  crmSystem: string | null;
}): Promise<{ id: number; slug: string }> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const slug = attempt === 0 ? input.slug : `${input.slug}-${attempt + 1}`;
    try {
      const id = await insertEngagerRun({ ...input, slug });
      return { id, slug };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new Error(`Could not allocate a slug for ${input.slug}`);
}

function readExcludedEmails(filePath: string | undefined): Set<string> {
  if (!filePath || !existsSync(filePath)) return new Set();
  return new Set(
    readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
}

function normalizeEngager(
  row: Record<string, unknown>,
  engagementType: "comment" | "reaction",
  postUrl: string,
): EngagerPersonInput | null {
  const actor =
    row.actor && typeof row.actor === "object"
      ? (row.actor as Record<string, unknown>)
      : null;
  const linkedinUrl = readString(actor?.linkedinUrl);
  if (!linkedinUrl || !isPersonUrl(linkedinUrl)) return null;
  return {
    linkedinUrl,
    fullName: readString(actor?.name),
    title: readString(actor?.position),
    commentText: engagementType === "comment" ? readString(row.commentary) : null,
    engagementType,
    sourcePostUrl: postUrl,
  };
}

function extractApolloEmail(person: Record<string, unknown> | null): {
  email: string | null;
  emailStatus: string | null;
  company: string | null;
  country: string | null;
} {
  if (!person) {
    return { email: null, emailStatus: null, company: null, country: null };
  }
  const personal = Array.isArray(person.personal_emails)
    ? person.personal_emails
    : [];
  const personalEmail = personal
    .map((entry) =>
      entry && typeof entry === "object"
        ? readString((entry as Record<string, unknown>).email)
        : null,
    )
    .find((email): email is string => Boolean(email));
  const email = readString(person.email) ?? personalEmail ?? null;
  const organization =
    person.organization && typeof person.organization === "object"
      ? (person.organization as Record<string, unknown>)
      : null;
  return {
    email,
    emailStatus: email ? readString(person.email_status) ?? "unknown" : null,
    company: readString(organization?.name),
    country: readString(person.country),
  };
}

function unwrapPerson(body: unknown): Record<string, unknown> | null {
  const record = asRecord(body);
  if (!record) return null;
  if ("person" in record) return asRecord(record.person);
  for (const key of ["output", "data"]) {
    if (asRecord(record[key])) return unwrapPerson(record[key]);
  }
  return record;
}

/**
 * Hunter's status, in the words this skill stores. `ok` and `catch_all` count
 * as deliverable. Hunter gives no verdict on webmail (Gmail and the like), so
 * that stays `webmail`: not verified, not dropped.
 */
export function readVerifierResult(body: unknown): string {
  let record = asRecord(body);
  while (record && !readString(record.status)) {
    record = asRecord(record.data) ?? asRecord(record.output);
  }
  const status = readString(record?.status)?.toLowerCase() ?? "unknown";
  if (status === "valid") return "ok";
  if (status === "accept_all") return "catch_all";
  return status;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The rows of an answer: an array, or the one under output.data.items. */
function asRows(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter(
      (row): row is Record<string, unknown> => asRecord(row) !== null,
    );
  }
  const record = asRecord(body);
  if (!record) return [];
  for (const key of ["items", "data", "output"]) {
    if (record[key] && typeof record[key] === "object") return asRows(record[key]);
  }
  return [];
}

function readPostedAt(row: Record<string, unknown>): string | null {
  return typeof row.createdUtc === "number"
    ? new Date(row.createdUtc * 1000).toISOString()
    : readString(row.createdUtc);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function slugPart(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 48) || "profile";
}

function isUniqueViolation(error: unknown): boolean {
  const candidates = [error, error instanceof Error ? error.cause : null];
  return candidates.some((candidate) => {
    if (candidate === null || typeof candidate !== "object") return false;
    return (
      "code" in candidate && (candidate as { code?: string }).code === "23505"
    );
  });
}

function post(activityId: string, createdUtc: number, groupPost: boolean) {
  return {
    id: activityId,
    url: groupPost
      ? `https://www.linkedin.com/feed/update/urn:li:groupPost:${activityId}/`
      : `https://www.linkedin.com/feed/update/urn:li:activity:${activityId}/`,
    text: "Fixture post",
    createdUtc,
  };
}

function reaction(linkedinUrl: string, name: string, position: string) {
  return { reactionType: "LIKE", actor: { linkedinUrl, name, position } };
}
