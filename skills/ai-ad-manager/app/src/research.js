"use strict";

const { google,ai } = require("./platforms");
const seo = require("@app/client/seo");
const { withRun } = require("./paid");

async function lookup(path, task = {}) {
  const kind = String(path).split("/").at(-2);
  const supported = ["keywords_for_site","ranked_keywords","keyword_ideas","keywords_for_keywords","keyword_suggestions","related_keywords","search_volume","keyword_overview"];
  if (!supported.includes(kind)) throw new Error("Unsupported research report");
  const customer = require("./google").customerId();
  const target = task.target || task.url;
  const keywords = task.keywords || (task.keyword ? [task.keyword] : []);
  const language = task.language_code || task.languageCode || "en";
  const location = Number(task.location_code || task.locationCode || 2840);
  const envelope = (result, cost,provider) => ({ cost,provider,tasks:[{cost,result}] });
  const limit = Math.min(300, Math.max(1,Math.floor(Number(task.limit)||100)));
  if (customer) {
    try {
      let languageId = language==="en" ? "1000" : language;
      if (!/^\d+$/.test(languageId)) {
        const languages = await google.search(customer,"SELECT language_constant.id, language_constant.code FROM language_constant");
        languageId = languages.find(r=>r.languageConstant?.code===language)?.languageConstant.id;
        if (!languageId) throw new Error("No Google Ads language match");
      }
      const rows = await google.keywordIdeas(customer,{ url: target && (/^https?:/.test(target) ? target : "https://"+target),
        keywords:keywords.slice(0,20),language:languageId,locations:[String(location)],limit });
      if (rows.length) return envelope(rows.map(r => ({...r,search_volume:r.searches})),0,"Google Ads");
    } catch { /* Try the paid report within the same limit. */ }
  }
  const options = { keyword:keywords[0],keywords,language,domain:target,limit };
  const build = { keyword_suggestions:seo.keywordSuggestions,related_keywords:seo.relatedKeywords,
    search_volume:seo.keywordMetrics,keyword_overview:seo.keywordMetrics }[kind] || (target ? seo.rankedKeywords : seo.keywordIdeas);
  const routes = build(options).filter(r => r.provider==="dataforseo");
  for (const route of routes) route.body.location_code = location;
  return withRun("keywords",0.10,async budget => {
    const { output,usd } = await ai.runFirst(routes,{budget});
    return envelope((output.items || []).map(r => r.keyword_data || r),usd,"DataForSEO");
  });
}
module.exports = { lookup };
