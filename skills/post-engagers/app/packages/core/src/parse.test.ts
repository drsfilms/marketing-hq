// Offline check of the parsers.
import assert from "node:assert/strict";
import { parsePostUrl, parseReactions, parseComments, flattenProfile, seniorityOf, toCsv } from "./parse.ts";
import { companyDomain } from "./enrich.ts";
import { fetchSince, morePostPages, parseUsername } from "./tracker.ts";

assert.equal(parsePostUrl("https://www.linkedin.com/feed/update/urn:li:activity:7488547667665530882/").postId, "7488547667665530882");
assert.equal(parsePostUrl("https://www.linkedin.com/posts/jane-doe_ai-agents-activity-7488547667665530882-AbCd?utm_source=share").postId, "7488547667665530882");
assert.equal(parsePostUrl("https://www.linkedin.com/feed/update/urn%3Ali%3AugcPost%3A7460434027041431553").postId, "7460434027041431553");
assert.equal(parsePostUrl("https://www.linkedin.com/posts/acme_big-news-ugcPost-7329991434395160578-GnK7/").postId, "7329991434395160578");
assert.equal(parsePostUrl("7488547667665530882").postId, "7488547667665530882");
assert.equal(parsePostUrl("https://x.com/foo/status/123"), null);
assert.equal(parsePostUrl("not a url"), null);
assert.equal(parsePostUrl("https://www.linkedin.com/feed/update/%ZZ"), null);
assert.equal(parseUsername("https://www.linkedin.com/in/%ZZ"), null);
assert.equal(parseUsername("https://www.linkedin.com/in/Ada-Lovelace"), "ada-lovelace");
const since = new Date("2026-01-01T00:00:00Z");
assert.equal(morePostPages(new Date("2026-01-02T00:00:00Z"), "next", since), true);
assert.equal(morePostPages(new Date("2025-12-01T00:00:00Z"), "next", since), false);
assert.equal(morePostPages(new Date("2026-01-02T00:00:00Z"), null, since), false);
assert.equal(morePostPages(null, "next", since), false);
const created = new Date("2026-06-01T00:00:00Z");
assert.equal(fetchSince(created, 7, null, 20).toISOString(), "2026-05-25T00:00:00.000Z");
assert.equal(fetchSince(created, 7, new Date("2026-11-01T00:00:00Z"), 20).toISOString(), "2026-10-31T04:00:00.000Z");
assert.equal(seniorityOf("Co-Founder & CEO"), "Owner / Founder");
assert.equal(seniorityOf("VP Growth"), "VP");
assert.equal(seniorityOf("Head of Sales"), "Director");
assert.ok(toCsv([{ a: "=SUM(A1)" }], [["a", (r) => r.a]]).includes(`"'=SUM(A1)"`));

const actor = { id: "ACoAA1", name: "Jane Doe", position: "VP Growth at Acme", linkedinUrl: "https://www.linkedin.com/in/ACoAA1?x=1" };
const page = { id: "42", name: "Acme", linkedinUrl: "https://www.linkedin.com/company/acme" };
assert.deepEqual(parseReactions([{ actor, reactionType: "PRAISE" }, { actor: page, reactionType: "LIKE" }]),
  [{ urn: "ACoAA1", name: "Jane Doe", headline: "VP Growth at Acme", profileUrl: "https://www.linkedin.com/in/ACoAA1", reactionType: "PRAISE" }]);
assert.deepEqual(parseComments([{ actor, commentary: "nice", url: "https://l.example/c" }, { actor: page, commentary: "hi" }]),
  [{ urn: "ACoAA1", name: "Jane Doe", headline: "VP Growth at Acme", profileUrl: "https://www.linkedin.com/in/ACoAA1", comment: "nice", commentUrl: "https://l.example/c" }]);

const flat = flattenProfile({
  id: "ACoAA1", publicIdentifier: "jane-doe", url: "https://www.linkedin.com/in/jane-doe/", firstName: "Jane", lastName: "Doe",
  currentPosition: [{ position: "VP Growth", companyName: "Acme Inc" }], websites: ["https://www.acme.io/about"],
  city: "Austin", state: "Texas", country: "United States", skills: ["SEO", { name: "Ads" }],
  experience: [{ position: "VP Growth", companyName: "Acme Inc", startDate: "Feb 2024", endDate: "Present" }], education: [{ degree: "BA", school: "UT" }],
});
assert.equal(flat.title, "VP Growth");
assert.equal(flat.location, "Austin, Texas, United States");
assert.equal(flat.skills, "SEO, Ads");
assert.equal(flat.experience, "VP Growth @ Acme Inc (Feb 2024 – Present)");
assert.equal(flat.education, "BA @ UT");
assert.equal(companyDomain(flat), "acme.io");
assert.equal(companyDomain({ company: "Acme Inc", companySite: "janes-pottery.com" }), "");
assert.equal(companyDomain({ company: "Acme Inc", companySite: "linkedin.com" }), "");
console.log("ok");
