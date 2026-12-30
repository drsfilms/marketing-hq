import { runFirst } from "@app/client";
import { keywordIdeas, search } from "@app/client/google-ads";
import * as seo from "@app/client/seo";
import { z } from "zod";
import { accountKeywords } from "./keywords";
import { classifyTerms } from "./model";
import { filterResearchKeywords, SITE_KEYWORDS_TOOL } from "./research";
import { withRun } from "./runs";
import { previewTestingSeeds } from "./seed";
import { connectionProblems, loadClient } from "./settings";

export const RESEARCH_LIMIT = 0.25;
const request = z.strictObject({
  source: z.enum(["account", "paste", "planner", "paid"]),
  url: z.string().trim().max(2000).optional(),
  terms: z.array(z.string().trim().min(1).max(80)).max(500).default([]),
  limitUsd: z.literal(RESEARCH_LIMIT).optional(),
});

export async function research(body: unknown) {
  const { source, url, terms, limitUsd } = request.parse(body);
  const s = await loadClient(), id = s.google_ads.customer_id;
  if (source === "account" || source === "paste") {
    const list = source === "account" ? (await accountKeywords(id)).positives.filter((r) => r.status === "ENABLED" && r.campaignId === s.campaigns.testing_campaign_id).map((r) => r.term) : terms;
    return previewTestingSeeds(s, { fromPayload: { payload: list.map((term) => ({ term })), source: "site" }, classify: async () => [] });
  }
  const target = url || s.seed.target || s.promotion.landing_page_url;
  if (!target) throw new Error("Enter a website.");
  const page = new URL(/^https?:\/\//i.test(target) ? target : "https://" + target);
  if (page.username || page.password || !page.hostname.includes(".")) throw new Error("Enter a website without login details.");
  const language = s.seed.language_code;
  if (source === "planner") {
    const missing = connectionProblems(s);
    if (missing.length) throw new Error(missing.join(" "));
    // Only a two or three letter language code can reach this query.
    const code = z.string().regex(/^[a-z]{2,3}$/).parse(language);
    const languageId = code === "en" ? "1000" : (await search(id,
      `SELECT language_constant.id FROM language_constant WHERE language_constant.code = '${code}'`))[0]?.languageConstant?.id;
    if (!languageId) throw new Error("Check the language code.");
    const rows = await keywordIdeas(id, { url: page.href, keywords: terms, language: languageId, locations: [s.seed.location_code] });
    const picks = filterResearchKeywords(rows.map((r) => ({
      term: r.keyword, searchVolume: r.searches ?? 0, volumeKnown: r.searches != null, competition: r.competition,
      cpc: null, lowBid: r.lowBid, highBid: r.highBid, source: "site" as const,
    })), s, { dropUnknownVolume: true });
    return { keywords: picks.slice(0, s.seed.max_keywords) };
  }
  if (limitUsd !== RESEARCH_LIMIT) throw new Error("Confirm the paid research limit first.");
  const domain = page.hostname.replace(/^www\./i, "");
  return withRun({ kind: "research", limitUsd }, async (run) => {
    const result = await previewTestingSeeds(s, {
      target: domain,
      classify: (client, words) => classifyTerms(client, words, run.budget),
      run: async (name, input) => {
        const routes = name === SITE_KEYWORDS_TOOL
          ? seo.rankedKeywords({ domain, language, limit: 200 })
          : seo.keywordIdeas({ keyword: (input.keywords as string[])[0], language, limit: 200 });
        const dfs = routes.filter((r) => r.provider === "dataforseo").map((r) => ({
          ...r, body: { ...r.body, location_code: s.seed.location_code, ...(input.keywords && { keywords: input.keywords }) },
        }));
        await run.emit(name, domain);
        try {
          const { output } = await runFirst(dfs, { budget: run.budget, key: `ads-${run.id}-${name}` });
          return output;
        } catch (error) {
          if ((error as { providerStatus?: number }).providerStatus === 404) return [];
          throw error;
        }
      },
    });
    return { ...result, usd: run.budget.usd };
  });
}
