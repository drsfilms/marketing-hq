import * as ads from "@app/client/google-ads";
import { stateRows } from "./sync";
import { campaignId, type ClientConfig } from "./types";

export type Group = Awaited<ReturnType<typeof ads.adGroups>>[number];
type Keyword = Awaited<ReturnType<typeof ads.keywords>>[number];
type CampaignNegative = Awaited<ReturnType<typeof ads.campaignNegatives>>[number];
type SharedNegative = Awaited<ReturnType<typeof ads.sharedNegatives>>[number];

export function keywords(rows: Keyword[], campaign: CampaignNegative[], shared: SharedNegative[]) {
  const group = rows.filter((r) => r.status !== "REMOVED").map((r) => ({ ...r, term: r.text, scope: "ad_group" }));
  return {
    positives: group.filter((r) => !r.negative),
    negatives: [
      ...group.filter((r) => r.negative),
      ...campaign.filter((r) => r.status !== "REMOVED").map((r) => ({ ...r, term: r.text, scope: "campaign", adGroupId: "" })),
      ...shared.filter((r) => r.text).map((r) => ({ ...r, term: r.text!, scope: "shared", adGroupId: "", resourceName: "" })),
    ],
  };
}
export type Keywords = ReturnType<typeof keywords>;

export async function accountKeywords(source: string) {
  return keywords(await stateRows(source, "keywords"), await stateRows(source, "campaignNegatives"), await stateRows(source, "sharedNegatives"));
}

export function forCampaign(list: Keywords, id: string | null, kind = "both") {
  return { positives: kind === "negatives" ? [] : list.positives.filter((r) => r.campaignId === id),
    negatives: kind === "positives" ? [] : list.negatives.filter((r) => r.campaignId === id) };
}

export async function listKeywords(s: ClientConfig, campaign: "testing" | "winners", kind: string) {
  return forCampaign(await accountKeywords(s.google_ads.customer_id), campaignId(s, campaign), kind);
}
