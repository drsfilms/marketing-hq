// Offline: node --test. Checks what each step asks and how it reads the answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as s from "./steps.js";

const samples = {
  webSearch: [s.webSearch({ q: "x" }), [
    [{ items: [{ type: "paid", url: "https://ad.com" }, { type: "organic", title: "T", url: "https://www.a.com/p", description: "d", domain: "www.a.com", rank_group: 1 }] }],
    { rows: [{ position: 1, title: "T", url: "https://a.com/p", snippet: "d" }] },
  ], (r) => r.length === 1 && r[0].title === "T" && r[0].domain === "a.com" && r[0].snippet === "d" && r[0].position === 1],
  news: [s.news({ q: "x" }), [
    [{ items: [{ type: "news_search", title: "T", url: "https://a.com", source: "A", time: "2 days ago" }] }],
    { rows: [{ title: "T", url: "https://a.com", source: "A", published: "2026-12-01" }] },
    { articles: [{ title: "T", link: "https://a.com", source: "A", published_at: "2026-12-01" }] },
  ], (r) => r[0].title === "T" && r[0].url === "https://a.com" && r[0].source === "A" && r[0].date],
  page: [s.page("a.com"), [
    { url: "https://a.com", title: "T", content: "hello", target_status: 200 }, { url: "https://a.com", title: "T", content: "hello" },
  ], (r) => r.text === "hello" && r.url === "https://a.com"],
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
  jobs: [s.jobs({ domain: "a.com", titles: ["sales"] }), [{ data: [{ job_title: "Sales Lead", url: "https://a.com/j", city: "Austin", date_posted: "2026-12-01" }], metadata: {} }], (r) => r[0].title === "Sales Lead" && r[0].date === "2026-12-01"],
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
};

for (const [name, [routes, outputs, right]] of Object.entries(samples)) {
  test(`${name}: every route reads its provider's answer into the same shape`, () => {
    assert.equal(routes.length, outputs.length);
    for (const [i, r] of routes.entries()) {
      assert.ok(r.maxCost > 0, `${r.provider} has a limit`);
      const got = r.pick(outputs[i]);
      assert.ok(right(got), `${r.provider} ${r.endpoint}: ${JSON.stringify(got)}`);
      assert.throws(() => r.pick({ something: "else" }), `${r.provider} ${r.endpoint} accepts an answer it cannot read`);
    }
  });
}

test("nothing found is not an error", () => {
  const at = (routes, i) => routes[i].pick;
  assert.deepEqual(at(s.webSearch({ q: "x" }), 0)([{ items_count: 0, items: null }]), []);
  assert.deepEqual(at(s.webSearch({ q: "x" }), 1)({ rows: [] }), []);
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
