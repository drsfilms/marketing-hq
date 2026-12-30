// Offline: node --test. Checks how each route reads the answers its provider gives (shapes from their documentation).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as s from "./seo.js";

// Every route of a step gets one sample answer, in order; all of them must read the same.
const check = (name, routes, answers, want) => test(name, () => {
  assert.equal(routes.length, answers.length, "one answer for each route");
  routes.forEach((r, i) => {
    assert.ok(r.maxCost > 0 && r.maxCost < 0.5, `${r.endpoint} has a limit`);
    want(r.pick(answers[i]), r);
    assert.throws(() => r.pick({ message: "changed" }), undefined, `${r.provider} ${r.endpoint} reads anything`);
  });
});
const m = { country: "UK", language: "en" };

test("countries", () => {
  assert.deepEqual(s.market("UK"), { location: 2826, gl: "gb" });
  assert.deepEqual(s.market("zz"), { location: 2840, gl: "us" });
  assert.equal(s.rankedKeywords({ domain: "a.com", ...m })[0].body.location_code, 2826);
});

const google = { search_metadata: {}, organic_results: [{ position: 1, title: "Ad", link: "https://www.google.com/goto?url=x" }, { position: 2, title: "T", link: "https://www.a.com/p", snippet: "d" }], related_questions: [{ question: "Why?" }], ai_overview: { text_blocks: [{ type: "paragraph", snippet: "Yes." }, { type: "list", list: [{ title: "One", snippet: "two" }] }], references: [{ link: "https://b.com/", source: "B" }] } };
check("searchPage", s.searchPage({ q: "x", ...m }), [google, { rows: [{ position: 2, title: "T", url: "https://www.a.com/p", snippet: "d" }] }, google], (r, route) => {
  assert.deepEqual(r.organic, [{ position: 2, title: "T", url: "https://www.a.com/p", domain: "a.com", snippet: "d", date: null }]);
  if (route.provider !== "crawl4ai") {
    assert.deepEqual(r.questions, ["Why?"]);
    assert.deepEqual(r.aio, { text: "Yes.\nOne\ntwo", citations: [{ url: "https://b.com/", title: "B" }] });
    assert.deepEqual(r.features, ["organic", "ai_overview", "people_also_ask"]);
  }
});
test("positions go on over the pages, and an empty page is no error", () => {
  const [r, backup] = s.searchPage({ q: "x", page: 3 });
  assert.equal(r.query.start, 20);
  assert.equal(r.pick(google).organic[0].position, 22);
  assert.equal(backup.provider, "serpapi", "the middle backup cannot page");
  assert.deepEqual(r.pick({ search_metadata: {}, search_information: {} }).organic, []);
});

check("aiOverview", s.aiOverview({ q: "x" }), [google, [{ items: [{ type: "organic" }, { type: "ai_overview", markdown: "Yes.", references: [{ url: "https://b.com/", title: "B" }] }] }]], (r) => {
  assert.match(r.text, /^Yes\./);
  assert.deepEqual(r.citations, [{ url: "https://b.com/", title: "B" }]);
});
test("no AI Overview is an answer", () => {
  const [a, b] = s.aiOverview({ q: "x" });
  assert.deepEqual([a.pick({ search_metadata: {} }), b.pick([{ items: [] }])], Array(2).fill({ text: "", citations: [] }));
});

check("autocomplete", s.autocomplete({ q: "x" }), [{ suggestions: ["seo tools"] }, [{ items: [{ type: "autocomplete", suggestion: "seo tools" }] }], { suggestions: [{ value: "seo tools" }] }], (r) => assert.deepEqual(r, ["seo tools"]));

const places = { local_results: [{ sponsored: true, title: "Ad" }, { title: "G", place_id: "p", data_cid: "9", gps_coordinates: { latitude: 1, longitude: 2 }, rating: 4.5, reviews: 9, type: "Gym", website: "https://g.com" }] };
check("mapsNear", s.mapsNear({ q: "gym", lat: 1, lng: 2 }), [places, [{ items: [{ type: "maps_paid_item", title: "Ad" }, { type: "maps_search", title: "G", place_id: "p", cid: "9", latitude: 1, longitude: 2, rating: { value: 4.5, votes_count: 9 }, category: "Gym", url: "https://g.com" }] }], places], (r) => assert.deepEqual(r, [{ title: "G", placeId: "p", cid: "9", lat: 1, lng: 2, rating: 4.5, reviews: 9, type: "Gym", website: "https://g.com" }]));
test("the searcher's place is sent", () => {
  const [a, b] = s.mapsNear({ q: "gym", lat: 1, lng: 2 });
  assert.equal(a.query.ll, "@1.000000,2.000000,14z");
  assert.equal(b.body.location_coordinate, "1.000000,2.000000,14z");
  assert.equal(s.mapsNear({ q: "gym" })[1].body.location_code, 2840);
});

const kd = { keyword: "crm", keyword_info: { search_volume: 90, cpc: 1.5 }, keyword_properties: { keyword_difficulty: 20 }, search_intent_info: { main_intent: "commercial" }, serp_info: { serp_item_types: ["ai_overview"] } };
const ah = { keyword: "crm", volume: 90, cpc: 150, difficulty: 20, intents: { commercial: true }, serp_features: ["ai_overview"] };
const sameKeyword = (k) => {
  assert.equal(k.keyword, "crm");
  assert.equal(k.keyword_info.search_volume, 90);
  assert.equal(k.keyword_info.cpc, 1.5);
  assert.equal(k.keyword_properties.keyword_difficulty, 20);
  assert.equal(k.search_intent_info.main_intent, "commercial");
  assert.ok(k.serp_info.serp_item_types.includes("ai_overview"));
};
for (const [name, routes] of Object.entries({ keywordIdeas: s.keywordIdeas({ keyword: "x" }), keywordSuggestions: s.keywordSuggestions({ keyword: "x" }), keywordMetrics: s.keywordMetrics({ keywords: ["crm"] }) })) {
  check(name, routes, [[{ total_count: 1, items: [kd] }], { keywords: [ah] }], (r, route) => {
    sameKeyword(r.items[0]);
    assert.equal(r.partial, route.provider === "ahrefs" ? "Ahrefs" : undefined);
  });
}
check("rankedKeywords", s.rankedKeywords({ domain: "a.com" }), [
  [{ total_count: 1, items: [{ keyword_data: kd, ranked_serp_element: { serp_item: { rank_group: 3, url: "https://a.com/p", etv: 5 } } }] }],
  { keywords: [{ ...ah, difficulty: undefined, keyword_difficulty: 20, intents: undefined, is_commercial: true, best_position: 3, best_position_url: "https://a.com/p", sum_traffic: 5 }] },
], (r) => {
  sameKeyword(r.items[0].keyword_data);
  const { rank_group, url, etv } = r.items[0].ranked_serp_element.serp_item;
  assert.deepEqual([rank_group, url, etv], [3, "https://a.com/p", 5]);
});
check("domainOverview", s.domainOverview({ domain: "a.com" }), [[{ items: [{ metrics: { organic: { count: 7, etv: 50 } } }] }], { metrics: { org_keywords: 7, org_traffic: 50, org_cost: 100 } }], (r) => assert.deepEqual([r.items[0].metrics.organic.count, r.items[0].metrics.organic.etv], [7, 50]));
check("searchCompetitors", s.searchCompetitors({ domain: "a.com" }), [[{ items: [{ domain: "b.com", intersections: 4 }] }], { competitors: [{ competitor_domain: "b.com", keywords_common: 4 }] }], (r) => assert.deepEqual([r.items[0].domain, r.items[0].intersections], ["b.com", 4]));
check("topPages", s.topPages({ domain: "a.com" }), [[{ items: [{ page_address: "https://a.com/", metrics: { organic: { count: 4, etv: 9 } } }] }], { pages: [{ url: "https://a.com/", keywords: 4, sum_traffic: 9 }] }], (r) => assert.deepEqual([r.items[0].page_address, r.items[0].metrics.organic.etv], ["https://a.com/", 9]));
check("backlinkSummary", s.backlinkSummary("a.com"), [[{ target: "a.com", backlinks: 8, referring_domains: 3 }], { metrics: { live: 8, live_refdomains: 3 } }], (r) => assert.deepEqual([r.target, r.backlinks, r.referring_domains], ["a.com", 8, 3]));
check("backlinks", s.backlinks({ target: "a.com" }), [[{ items: [{ url_from: "https://b.com/x", domain_from: "b.com", dofollow: true }] }], { backlinks: [{ url_from: "https://www.b.com/x", is_dofollow: true }] }], (r) => assert.deepEqual([r.items[0].domain_from, r.items[0].dofollow], ["b.com", true]));
check("referringDomains", s.referringDomains({ target: "a.com" }), [[{ items: [{ domain: "b.com", backlinks: 2 }] }], { refdomains: [{ domain: "b.com", links_to_target: 2 }] }], (r) => assert.deepEqual([r.items[0].domain, r.items[0].backlinks], ["b.com", 2]));
check("anchors", s.anchors({ target: "a.com" }), [[{ items: [{ anchor: "hi", backlinks: 2 }] }], { anchors: [{ anchor: "hi", links_to_target: 2 }] }], (r) => assert.deepEqual([r.items[0].anchor, r.items[0].backlinks], ["hi", 2]));
check("linkedPages", s.linkedPages({ target: "a.com" }), [[{ items: [{ url: "https://a.com/", referring_domains: 2 }] }], { pages: [{ url_to: "https://a.com/", refdomains_target: 2 }] }], (r) => assert.deepEqual([r.items[0].url, r.items[0].referring_domains], ["https://a.com/", 2]));
check("referringCounts", s.referringCounts(["https://a.com/p"]), [[{ items: [{ target: "https://a.com/p", referring_domains: 2 }] }], { targets: [{ url: "https://a.com/p", refdomains: 2 }] }], (r) => assert.deepEqual([r.items[0].target, r.items[0].referring_domains], ["https://a.com/p", 2]));
check("technologies", s.technologies("a.com"), [[{ title: "A", technologies: { ecommerce: { shops: ["Shopify"] } } }], { technologies: [{ name: "Shopify" }] }], (r) => assert.deepEqual(Object.values(Object.values(r.technologies)[0])[0], ["Shopify"]));

test("a report DataForSEO does not have is no error", () => {
  assert.throws(() => s.backlinkSummary("a.com")[0].pick([]), (e) => e.providerStatus === 404);
});

const cloro = { success: true, result: { text: "Try Acme.", sources: [{ url: "https://a.com/?utm_source=chatgpt.com", label: "A", footnote: false }, { url: "https://read.com/", footnote: true }] } };
const live = [{ items: [], markdown: "Try Acme.", sources: [{ url: "https://a.com/", title: "A" }] }];
const message = [{ items: [{ type: "reasoning", sections: [{ text: "hmm" }] }, { type: "message", sections: [{ type: "text", text: "Try Acme.", annotations: [{ url: "https://a.com/", title: "A" }] }] }] }];
const blocks = { search_metadata: {}, text_blocks: [{ snippet: "Try Acme." }], references: [{ link: "https://a.com/", title: "A" }] };
const any = { found: true, data: { answer: "Try Acme.", citations: [{ url: "https://a.com/", title: "A" }] } };
const answers = {
  chatgpt: [any, cloro, live],
  perplexity: [any, message],
  gemini: [cloro, live],
  claude: [message, { content: [{ type: "server_tool_use" }, { type: "text", text: "Try Acme.", citations: [{ url: "https://a.com/", title: "A" }] }] }],
  copilot: [cloro, blocks],
  aimode: [blocks, cloro, [{ items: [{ type: "ai_overview", markdown: "Try Acme.", references: [{ url: "https://a.com/", title: "A" }] }] }]],
};
for (const [id, list] of Object.entries(answers)) {
  test(`askAssistant ${id}`, () => {
    const routes = s.askAssistant(id, "best crm?", m);
    assert.equal(routes.length, list.length);
    routes.forEach((r, i) => {
      const got = r.pick(list[i]);
      assert.deepEqual([got.text, got.citations], ["Try Acme.", [{ url: "https://a.com/", title: "A" }]], `${r.provider} ${r.endpoint}`);
      assert.throws(() => r.pick({ result: { text: " " } }), /without|undefined/);
    });
  });
}
test("every assistant in the list can be asked", () => {
  for (const a of s.ASSISTANTS) assert.ok(s.askAssistant(a.id, "x").length > 1, `${a.id} has a backup`);
  assert.throws(() => s.askAssistant("eliza", "x"), /unknown/);
});

test("askModel reads both answer shapes and says which model answered", () => {
  const [gateway, backup] = s.askModel("openai", "best crm?", m);
  const got = gateway.pick({ model: "gpt-6-luna", output: [{ type: "web_search_call", action: { queries: ["crm 2026"] } }, { type: "message", content: [{ type: "output_text", text: "Try Acme.", annotations: [{ type: "url_citation", url: "https://a.com/", title: "A" }] }] }] });
  assert.deepEqual(got, { text: "Try Acme.", citations: [{ url: "https://a.com/", title: "A" }], queries: ["crm 2026"], model: "gpt-6-luna" });
  assert.equal(backup.pick([{ ...message[0], model_name: "gpt-6-luna-x" }]).model, "gpt-6-luna-x");
  assert.equal(s.askModel("google", "x").length, 2);
  assert.throws(() => s.askModel("eliza", "x"), /unknown/);
});
