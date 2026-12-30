// Offline: node --test. Checks what each step asks and how it reads the answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as s from "./steps.js";

const samples = {
  webSearch: [s.webSearch({ q: "x" }), [
    { rows: [{ position: 1, title: "T", url: "https://a.com/p", snippet: "d" }] },
    [{ items: [{ type: "paid", url: "https://ad.com" }, { type: "organic", title: "T", url: "https://www.a.com/p", description: "d", domain: "www.a.com", rank_group: 1 }] }],
  ], (r) => r.length === 1 && r[0].title === "T" && r[0].domain === "a.com" && r[0].snippet === "d" && r[0].position === 1],
  news: [s.news({ q: "x" }), [
    { rows: [{ title: "T", url: "https://a.com", source: "A", published: "2026-12-01" }] },
    { articles: [{ title: "T", link: "https://a.com", source: "A", published_at: "2026-12-01" }] },
    [{ items: [{ type: "news_search", title: "T", url: "https://a.com", source: "A", time: "2 days ago" }] }],
  ], (r) => r[0].title === "T" && r[0].url === "https://a.com" && r[0].source === "A" && r[0].date],
  page: [s.page("a.com"), [
    { url: "https://a.com", title: "T", content: "hello", target_status: 200 }, { url: "https://a.com", title: "T", content: "hello" },
  ], (r) => r.text === "hello" && r.url === "https://a.com"],
  screenshot: [s.screenshot("a.com"), [
    { url: "https://a.com/", title: "T", screenshot: { download_link: "https://f.com/s.png" } }, { html: "<a href='https://a.com'>", image: "https://f.com/s.png" },
    { status: "ok", domain: "a.com", screenshot: "https://f.com/s.png", screenshotType: "fullPage" }, [{ items: [{ screenshot: "https://f.com/s.png" }] }],
  ], (r) => r.url === "https://f.com/s.png"],
  redditSearch: [s.redditSearch("x"), [
    { posts: [{ url: "https://r.com/1", title: "T", text: "hi", author: { handle: "ann" }, likes: 3 }] }, { posts: [{ url: "https://r.com/1", title: "T", selftext: "hi", author: "ann", score: 3 }] },
  ], (r) => r[0].url === "https://r.com/1" && r[0].author === "ann" && r[0].score === 3 && r[0].text === "hi"],
  redditComments: [s.redditComments("https://r.com/1"), [
    { comments: [{ text: "low", author: { handle: "bob" }, likes: 1, replies: 2 }, { text: "hi", author: { handle: "ann" }, likes: 3 }] },
    { post: {}, comments: [{ content_html: "<p>hi</p>", author: "ann", score: 3 }] },
    { comments: [{ body: "low", author: "bob", score: 1, replies: { items: [{ body: "hi", author: "ann", score: 3 }] } }] },
  ], (r) => r[0].text === "hi" && r[0].author === "ann" && r[0].url === "https://r.com/1"],
  youtubeSearch: [s.youtubeSearch("x"), Array(2).fill({ videos: [{ url: "https://y.com/1", title: "T", channel: { name: "C" } }] }), (r) => r[0].url === "https://y.com/1" && r[0].title === "T"],
  youtubeComments: [s.youtubeComments("https://y.com/1"), [
    { comments: [{ text: "hi", author: { name: "ann" }, likes: 3 }] }, { comments: [{ content: "hi", author: { name: "ann" }, engagement: { likes: 3 } }] },
  ], (r) => r[0].text === "hi" && r[0].author === "ann" && r[0].score === 3],
  linkedinPosts: [s.linkedinPosts("x"), [
    { found: true, data: { posts: [{ url: "https://l.com/1", text: "hi", authorName: "ann", reactionCount: 3 }] } }, { posts: [{ url: "https://l.com/1", description: "hi", author: { name: "ann" }, likeCount: 3 }] },
  ], (r) => r[0].text === "hi" && r[0].author === "ann" && r[0].score === 3],
  threadsPosts: [s.threadsPosts("x"), [
    { found: true, data: { posts: [{ url: "https://www.threads.net/post/a", text: "hi", username: "ann", likeCount: 3 }] } }, { posts: [{ code: "a", caption: { text: "hi" }, user: { username: "ann" }, like_count: 3 }] },
  ], (r) => r[0].text === "hi" && r[0].author === "ann" && r[0].score === 3 && r[0].url.endsWith("/post/a")],
  webPages: [s.webPages("x"), [{ results: [{ url: "https://a.com", title: "T", text: "hi" }] }], (r) => r[0].text === "hi" && r[0].url === "https://a.com"],
  answer: [s.answer("q?"), [
    { answer: "Yes.", citations: [{ title: "T", url: "https://a.com" }] },
    { text_blocks: [{ type: "paragraph", snippet: "Yes." }], references: [{ index: 0, source: "T", link: "https://a.com" }] },
  ], (r) => r.answer === "Yes." && r.citations[0].url === "https://a.com" && r.citations[0].title === "T"],
  maps: [s.maps({ query: "gym", location: "Austin" }), [
    { rows: [{ name: "G", website: "https://www.g.com", rating: "4.5", review_count: 9, region: "TX" }] },
    { found: true, data: { items: [{ name: "G", website: "https://www.g.com", rating: 4.5, reviewCount: 9, state: "TX" }] } },
  ], (r) => r[0].domain === "g.com" && r[0].rating === 4.5 && r[0].reviews === 9 && r[0].region === "TX"],
  company: [s.company("https://www.a.com/x"), [
    { matches: [{ company: { name: { display: "A" }, domain: "a.com", industry: "software", size: "11-50", founded: 2010, linkedin_url: "https://linkedin.com/company/a" } }] },
    { organization: { name: "A", primary_domain: "a.com", industry: "software", estimated_num_employees: 30, founded_year: 2010, linkedin_url: "https://linkedin.com/company/a" } },
  ], (r) => r.name === "A" && r.domain === "a.com" && r.industry === "software" && r.founded === 2010 && r.linkedin && (r.size || r.employees)],
  linkedinCompany: [s.linkedinCompany("https://linkedin.com/company/a"), [
    { name: "A", employeeCount: 30, industry: "software", headquarters: "Austin, TX" }, [{ name: "A", employee_count: 30, industries: ["software"], headquarters: { city: "Austin" } }],
  ], (r) => r.name === "A" && r.employees === 30 && r.industry === "software" && r.headquarters.startsWith("Austin")],
  techStack: [s.techStack("a.com"), [
    { technologies: [{ slug: "shopify", name: "Shopify" }] }, [{ technologies: { ecommerce: { platforms: ["Shopify"] } } }],
  ], (r) => r.length === 1 && r[0] === "Shopify"],
  funding: [s.funding("a.com"), [
    { found: true, data: { totalResults: 2, fundingRounds: [{ announcedUtc: "2024-01-02T00:00:00Z", stage: "Seed", amountUsd: 1 }, { announcedUtc: "2026-05-02T00:00:00Z", stage: "Series A", amountUsd: 5e6, companyInvestors: [{ name: "V" }] }] } },
    { data: [{ date: "2026-05-02", round_type: "Series A", total_round_raised: 5e6 }], meta: { total_count: 1 } },
  ], (r) => r[0].stage === "Series A" && r[0].usd === 5e6 && r[0].date === "2026-05-02"],
  siteTraffic: [s.siteTraffic("a.com"), [
    [{ items: [{ metrics: { organic: { count: 10, etv: 99.6, pos_1: 1, pos_2_3: 2, pos_4_10: 3 } } }] }], [{ monthly_visits: 100, global_rank: 5 }],
  ], (r) => r.traffic === 100 && r.top10 === 6 || r.visits === 100],
  jobs: [s.jobs({ domain: "a.com", titles: ["sales"] }), [{ data: [{ job_title: "Sales Lead", url: "https://a.com/j", city: "Austin", date_posted: "2026-12-01" }], metadata: {} }, { "Job Openings": 2, jobs: [{ title: "Sales Lead", url: "https://a.com/j", location: "Austin" }, { title: "Cook" }] }], (r) => r.length === 1 && r[0].title === "Sales Lead" && r[0].city === "Austin"],
  findCompanies: [s.findCompanies({ query: "bakeries" }), [
    { results: [{ name: "A", domain: "a.com", industries: ["Food"], employees: { count: null, min: 11, max: 50 }, headquarters: { city: "Austin", region: "Texas", country_code: "US" }, funding: { stage: "series_a", latest_round: { type: "series_a", date: "2026-12-01", amount_usd: 5e6 } } }], next_cursor: "c2" },
    { results: [{ url: "https://www.a.com", entities: [{ properties: { name: "A", headquarters: { address: "1 Main St, Austin, Texas 78701, US", city: "Austin" }, financials: { fundingLatestRound: { name: "Series A", date: "2026-12-01", amount: 5e6 } }, webTraffic: { visitsMonthly: 9, history: [{ value: 5 }, { value: 100 }, { value: 1 }, { value: 1 }, { value: 200 }] } } }] }] },
  ], (r) => { const c = r.companies[0]; return c.domain === "a.com" && c.state === "Texas" && c.lastRound.usd === 5e6 && (c.visitsGrowth === 100 ? r.next === null : r.next.cursor === "c2" && c.stage === "series a"); }],
  filterCompanies: [s.filterCompanies({ keywords: ["bakery"], sizes: ["11-50"], locations: ["Austin"] }), [
    { organizations: [{ id: "o1", name: "A", primary_domain: "a.com", organization_city: "Austin", organization_headcount_twelve_month_growth: 0.22 }, { id: "o2", name: "No site" }], accounts: [], pagination: { total_entries: 150, total_pages: 2 } },
    { results: [{ name: "A", domain: "a.com", headquarters: { city: "Austin" } }], next_cursor: null },
  ], (r) => r.companies.length === 1 && r.companies[0].city === "Austin" && (r.total ? r.next.page === 2 && r.companies[0].growth12 === 22 && r.companies[0].apolloId === "o1" : r.next === null)],
  fundedCompanies: [s.fundedCompanies({ since: "2026-12-01" }), [
    { organizations: [{ id: "o1", name: "A", primary_domain: "a.com", latest_funding_stage: "Seed", latest_funding_round_date: "2026-12-03T00:00:00.000+00:00" }], accounts: [], pagination: { total_pages: 1 } },
    { data: [{ title: "A raises", url: "https://n.com", published_date: "2026-12-03T00:00:00", company_mentions: [{ name: "A", website: "https://www.a.com", is_primary: true }, { website: "https://b.com", is_primary: false }] }] },
  ], (r) => r.companies.length === 1 && r.companies[0].domain === "a.com" && r.companies[0].date === "2026-12-03" && !r.more],
  siteVisits: [s.siteVisits("a.com"), [{ results: { domain: "a.com", monthly_visit_count: 100 } }, [{ items: [{ metrics: { organic: { count: 10, etv: 100 } } }] }]], (r) => r.visits === 100],
  instagramProfile: [s.instagramProfile("a"), [
    { results: { username: "a", display_name: "A", follower_count: 1200, is_verified: true } }, { success: true, data: { user: { username: "a", full_name: "A", edge_followed_by: { count: 1200 }, is_verified: true } } },
  ], (r) => r.followers === 1200 && r.username === "a" && r.verified === true],
  newlyFunded: [s.newlyFunded({ domains: ["a.com", "b.com"], since: "2026-12-01" }), [
    { organizations: [{ id: "o1", name: "A", primary_domain: "a.com" }] },
    { data: [{ title: "A raises", url: "https://n.com", published_date: "2026-12-03T00:00:00", company_mentions: [{ website: "https://www.a.com", is_primary: true }, { website: "https://b.com", is_primary: false }] }] },
  ], (r) => r.length === 1 && r[0].domain === "a.com"],
  findPeople: [s.findPeople({ domains: ["a.com"], levels: ["cxo"] }), [
    { profiles: [{ full_name: "Ann Lee", job_title: "CEO", linkedin_url: "linkedin.com/in/ann", job_company_name: "A", job_company_website: "a.com" }] },
    { people: [{ name: "Ann Lee", title: "CEO", linkedinUrl: "https://linkedin.com/in/ann", company: { name: "A", website: "https://a.com" } }] },
    { status: "found", company: { name: "A", domain: "a.com" }, data: [{ full_name: "Ann Lee", job_title: "CEO", linkedin_url: "https://linkedin.com/in/ann" }] },
  ], (r) => r[0].firstName === "Ann" && r[0].lastName === "Lee" && r[0].title === "CEO" && r[0].linkedin === "https://linkedin.com/in/ann" && r[0].company === "A" && r[0].domain === "a.com"],
  previewPeople: [s.previewPeople({ titles: ["ceo"] }).map((r) => ({ ...r, maxCost: 1 })), [{ total_entries: 1, people: [{ id: "1", first_name: "Ann", last_name_obfuscated: "Le***e", title: "CEO", organization: { name: "A" } }] }], (r) => r[0].apolloId === "1" && r[0].company === "A"],
  linkedinProfile: [s.linkedinProfile("https://linkedin.com/in/ann"), Array(3).fill({ found: true, data: { firstName: "Ann", currentPosition: [{ position: "CEO", companyName: "A" }] } }), (r) => r.title === "CEO" && r.company === "A"],
  verifyEmail: [s.verifyEmail("a@a.com"), [{ email_status: "valid" }, { data: { status: "valid" } }], (r) => r === "ok"],
  findEmail: [s.findEmail({ firstName: "Ann", lastName: "Lee", domain: "a.com" }), [
    { email_status: "valid", valid_email: "ann@a.com" },
    { matches: [{ person: { work_email: "ann@a.com" } }] },
    { found: { email: "ann@a.com", status: "catch-all" }, emails: [], phones: [] },
    { data: { email: "ann@a.com", verification: { status: "accept_all" } } },
    { person: { email: "ann@a.com", email_status: "verified" } },
  ], (r) => r.email === "ann@a.com"],
  findPhone: [s.findPhone({ linkedin: "https://linkedin.com/in/ann" }), [{ phones: [{ phone: "+1 512 555 0100", status: "valid" }], emails: [], found: {} }, { found: true, data: { phone: "+1 512 555 0100" } }], (r) => r.phone.endsWith("0100")],
  transcribe: [s.transcribe({ url: "https://f.com/a.mp3", seconds: 600, language: "en", speakers: true }), [
    { text: "<|speaker:0|> Hello, Ann.", segments: [{ text: "Hello", start: 0.1, end: 0.4 }, { text: "Ann", start: 0.5, end: 0.9 }], speaker_turns: [{ speaker: "speaker:0", text: "Hello, Ann.", start: 0.1, end: 0.9 }] },
    { text: "Hello, Ann.", words: [{ text: "Hello,", start: 0.1, end: 0.4, speaker_id: "speaker:0" }, { text: "Ann.", start: 0.5, end: 0.9, speaker_id: "speaker:0" }] },
    { words: [{ text: "Hello,", type: "word", start: 0.1, end: 0.4, speaker_id: "speaker:0" }, { text: " ", type: "spacing", start: 0.4, end: 0.5 }, { text: "Ann.", type: "word", start: 0.5, end: 0.9, speaker_id: "speaker:0" }] },
  ], (r) => r.words.length === 2 && r.words[0].word === "Hello," && r.words[1].word === "Ann." && r.words[1].start === 0.5 && r.words[1].speaker === "speaker:0" && r.seconds === 600],
};

for (const [name, [routes, outputs, right]] of Object.entries(samples)) {
  test(`${name}: every route reads its provider's answer into the same shape`, async () => {
    assert.equal(routes.length, outputs.length);
    for (const [i, r] of routes.entries()) {
      assert.ok(r.maxCost > 0 || /\/free\//.test(r.endpoint), `${r.provider} has a limit`);
      const got = await r.pick(outputs[i]);
      assert.ok(right(got), `${r.provider} ${r.endpoint}: ${JSON.stringify(got)}`);
      await assert.rejects(async () => r.pick({ something: "else" }), `${r.provider} ${r.endpoint} accepts an answer it cannot read`);
    }
  });
}

test("a sweep for new hires asks only for them, and reads the month they started in any spelling", () => {
  const routes = s.findPeople({ domains: ["a.com"], titles: ["CFO"], startedWithin: 12 });
  assert.equal(routes[0].body.filters.job_start_date, 12);
  assert.match(routes[2].body.query, /started this job in the last 12 months/);
  assert.deepEqual([routes.length, routes[1].body.filters.job_start_date], [3, 12]); // the source without that filter is left out
  const started = (extra) => routes[0].pick({ profiles: [{ full_name: "Ann Lee", ...extra }] })[0].started;
  assert.deepEqual([{ job_start_date: "2026-03-01" }, { current_job: { start_date: "2026-03" } }, { experience: [{ startDate: { month: "Mar", year: 2026 } }] }, { experience: [{ startDate: { text: "Mar 2026" } }] }].map(started), Array(4).fill("2026-03"));
  assert.equal(started({ job_start_date: "2026" }), undefined);
});

test("nothing found is not an error", () => {
  const at = (routes, i) => routes[i].pick;
  assert.deepEqual(at(s.webSearch({ q: "x" }), 1)([{ items_count: 0, items: null }]), []);
  assert.deepEqual(at(s.webSearch({ q: "x" }), 0)({ rows: [] }), []);
  assert.equal(at(s.company("a.com"), 0)({ matches: [] }), null);
  assert.equal(at(s.company("a.com"), 1)({ organization: null }), null);
  assert.equal(at(s.funding("a.com"), 0)({ found: false, data: null }), null);
  assert.deepEqual(at(s.techStack("a.com"), 0)({ technologies: [] }), []);
  assert.deepEqual(at(s.findPeople({ domains: ["a.com"] }), 0)({ profiles: [] }), []);
  assert.deepEqual(at(s.findPeople({ domains: ["a.com"] }), 2)({ status: "not_found", data: [] }), []);
  assert.deepEqual(at(s.jobs({ domain: "a.com" }), 0)({ data: [], metadata: {} }), []);
  assert.equal(at(s.linkedinProfile("u"), 0)({ found: false, data: null }), null);
  const mail = s.findEmail({ firstName: "Ann", lastName: "Lee", domain: "a.com" });
  assert.deepEqual([{ email_status: "not_found" }, { matches: [] }, { emails: [], found: null }, { data: { email: null } }, { person: null }].map((o, i) => mail[i].pick(o)), [null, null, null, null, null]);
});

test("company pages: the next page goes to the source that has it", () => {
  assert.deepEqual(s.filterCompanies({ next: { provider: "context.dev", cursor: "c2" } }).map((r) => r.provider), ["context.dev", "apollo"]);
  const [apollo, words] = s.filterCompanies({ keywords: ["dtc"], sizes: ["11-50", "51-200"], locations: ["Texas"], next: { provider: "apollo", page: 3 } });
  assert.equal(apollo.query.page, 3);
  assert.deepEqual(apollo.query["organization_num_employees_ranges[]"], ["11,50", "51,200"]);
  assert.deepEqual(words.body, { query: "dtc companies in Texas", filters: { employees_min: 11, employees_max: 200 } });
});

test("a dead page is a failure, so the next reader is asked", () => {
  assert.throws(() => s.page("a.com")[0].pick({ target_status: 404, content: "Not found" }), /404/);
});

test("finders that cannot use what is known are left out", () => {
  assert.deepEqual(s.findEmail({ linkedin: "https://linkedin.com/in/ann" }).map((r) => r.provider), ["anymailfinder", "outbound.dev", "apollo"]);
  assert.deepEqual(s.findEmail({ firstName: "Ann" }), []);
  assert.deepEqual(s.findEmail({ firstName: "Ann", lastName: "Lee", company: "A" }).map((r) => r.provider), ["anymailfinder", "datalegion", "outbound.dev", "apollo"]);
  assert.deepEqual(s.findPhone({ firstName: "Ann", lastName: "Lee", company: "A" }).map((r) => r.provider), ["outbound.dev"]);
  assert.deepEqual(s.findPeople({ about: "who run bakeries", countries: ["France"] }).map((r) => r.body.query), ["People who run bakeries in France"]);
});

test("an empty first page of the company search is not trusted, a later one is", () => {
  const pick = (next) => s.findCompanies({ query: "bakeries", next })[0].pick;
  assert.throws(() => pick()({ results: [] }), (e) => e.providerStatus === 404);
  assert.deepEqual(pick({ provider: "context.dev", cursor: "c2" })({ results: [], next_cursor: null }), { companies: [], next: null });
  assert.equal(s.findCompanies({ query: "bakeries" })[0].weakMiss, true);
});

test("a search answer with Google's redirect links only goes to the backup", () => {
  const goto = (u) => ({ type: "organic", title: "T", url: u });
  const pick = s.webSearch({ q: "x" })[1].pick;
  assert.equal(pick([{ items: [goto("https://www.google.com/goto?url=a"), goto("https://a.com/")] }]).length, 1);
  assert.throws(() => pick([{ items: [goto("https://www.google.com/goto?url=a")] }]), /redirect/);
});

test("transcription: who is asked first, what it may cost, long answers and quiet recordings", async () => {
  const names = (o) => s.transcribe({ url: "u", ...o }).map((r) => r.provider);
  assert.deepEqual(names({ seconds: 600 }), ["fishaudio", "elevenlabs"]);
  assert.deepEqual(names({ seconds: 600, language: "zh" }), ["fishaudio", "opusclip", "elevenlabs"]);
  assert.deepEqual(names({ seconds: 600, language: "en", fillers: true }), ["opusclip", "fishaudio", "elevenlabs"]);
  assert.deepEqual(names({ seconds: 7200, language: "en", speakers: true }), ["elevenlabs", "opusclip"]);
  const [opus, , eleven] = s.transcribe({ url: "u", seconds: 1800, language: "en", fillers: true });
  assert.ok(opus.maxCost > 0.05 && opus.maxCost < 0.06 && eleven.maxCost > 0.11 && eleven.maxCost < 0.13);
  assert.equal(opus.body.keep_fillers, true);
  const [fish] = s.transcribe({ url: "u", seconds: 60 });
  assert.deepEqual(fish.pick({ text: "", segments: [], speaker_turns: [] }).words, []);
  assert.throws(() => fish.pick({ text: "<|speaker:0|> Hello.", segments: [] }), /word times/);
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ words: [{ text: "Hi", start: 1, end: 2 }] }));
  try { assert.equal((await opus.pick({ download_link: "https://f.com/r.json" })).words[0].word, "Hi"); } finally { globalThis.fetch = real; }
});

test("people by title: the exact title first, then the words inside titles", async () => {
  const [exact, inside, words] = s.findPeople({ domains: ["a.com"], titles: ["Head of Marketing"] });
  assert.deepEqual(exact.body.filters.job_title, ["Head of Marketing"]);
  assert.equal(exact.weakMiss, true);
  assert.throws(() => exact.pick({ profiles: [], total: 0 }), (e) => e.providerStatus === 404);
  assert.deepEqual([inside.body.filters.keywords, inside.body.filters.job_title, inside.body.filters.job_company_website.length], [["Head of Marketing"], undefined, 1]);
  assert.deepEqual(inside.pick({ profiles: [] }), []);
  assert.equal(words.body.query, "Head of Marketing working at a.com");
});

test("answers seen in a trial: DataLegion's small letters, the list of a site scan", () => {
  const c = s.company("a.com")[0].pick({ matches: [{ company: { name: { cleaned: "bank of acme" }, description: { cleaned: "we make things. in 3 cities." }, domain: "a.com", size: "1001-5000", locations: [{ city: "new york", state: "new york", country: "united kingdom" }] } }] });
  assert.deepEqual([c.name, c.description, c.city, c.country, c.size, c.domain], ["Bank of Acme", "We make things. In 3 cities.", "New York", "United Kingdom", "1001-5000", "a.com"]);
  const scan = s.techStack("a.com")[0];
  assert.deepEqual(scan.pick({ domain: "a.com", detected: [{ slug: "shopify", name: "Shopify" }] }), ["Shopify"]);
  assert.deepEqual(scan.pick({ domain: "a.com", detected: [] }), []);
});
