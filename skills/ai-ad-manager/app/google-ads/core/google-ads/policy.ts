import { reportsQuery } from "./reports";
import { wordKey, type ClientConfig } from "./types";

const customer = (client:ClientConfig) => client.google_ads.customer_id.replace(/-/g,"");

// Ignore wording and the reason supplied by the model.
function target(tool:string,raw:unknown) {
  const p = raw as Record<string,unknown>;
  const term = wordKey(String(p.term || ""));
  switch (tool) {
    case "add_negative": return [p.campaign,p.scope,p.scope==="campaign" ? null : p.adGroupId,term];
    case "remove_negative": return [p.campaign,p.scope,p.adGroupId ?? null,term];
    case "promote_search_term": return [term];
    case "pause_ad": return [p.adGroupId,p.adId];
    case "pause_ad_group": return [p.adGroupId];
    default: throw new Error("Unknown write tool");
  }
}

export async function recentDecision(client:ClientConfig,tool:string,payload:unknown,previous?:Amounts) {
  const {results} = await reportsQuery(`SELECT input,result->'detail' detail,undo_result FROM google_ads_actions
    WHERE customer_id=$1 AND tool=$2 AND (undone_at>=now()-interval '30 days'
      OR (review_status='rejected' AND resolved_at>=now()-interval '30 days'))`,[customer(client),tool]);
  return results.some(r=>{
    if (tool==="rebalance_budgets") {
      const d = r.detail as {previous?:Amounts; proposed?:Amounts};
      if (!previous || !d?.previous || !d.proposed) return false;
      for (const key of ["testingDaily","winnersDaily"] as const) {
        const move = (payload as Amounts)[key] - previous[key];
        if (move * (d.proposed[key] - d.previous[key]) > 0) return true;
      }
      return false;
    }
    const prior = r.input as Record<string,unknown>;
    if (tool==="remove_negative") {
      const resource = (payload as {resourceName:string}).resourceName;
      const undo = r.undo_result as {resourceNames?:string[]} | null;
      if (prior.resourceName===resource || undo?.resourceNames?.includes(resource)) return true;
    }
    const old = tool==="remove_negative" ? {...prior,...r.detail as object} : prior;
    return JSON.stringify(target(tool,old))===JSON.stringify(target(tool,payload));
  });
}

export async function appAdded(client:ClientConfig,resource:string) {
  const {results} = await reportsQuery(`SELECT 1 FROM google_ads_actions WHERE customer_id=$1
    AND tool IN ('add_negative','promote_search_term') AND undone_at IS NULL AND result->>'applied'='true'
    AND result->'resourceNames' ? $2 LIMIT 1`,[customer(client),resource]);
  return results.length>0;
}

export type Amounts = { testingDaily:number; winnersDaily:number };

export async function dayStart(client:ClientConfig):Promise<Amounts | undefined> {
  // A lost response can be confirmed later. Use the send time, not the review time.
  const {results} = await reportsQuery(`WITH changes AS (
    SELECT created_at AS sent, budget_before AS original FROM ad_actions
      WHERE source='google' AND account=$1 AND status='applied' AND budget_before IS NOT NULL
    UNION ALL
    SELECT coalesce(resolved_at,created_at), result->'detail'->'previous'
      FROM google_ads_actions WHERE customer_id=$1 AND tool='rebalance_budgets' AND result->>'applied'='true'
    )
    SELECT original FROM changes JOIN ad_accounts ON source='google' AND account=$1
      WHERE (sent AT TIME ZONE zone)::date=(now() AT TIME ZONE zone)::date
      ORDER BY sent LIMIT 1`,[customer(client)]);
  return results[0]?.original as Amounts | undefined;
}
