// Google Ads REST. Reads can be repeated. A write whose answer was lost may already have taken effect.
import { CallError, timing } from "./index.js";
import { googleSignIn } from "./google.js";

const VERSION = "v26";
const signIn = googleSignIn("GOOGLE_ADS_CREDENTIALS", "https://www.googleapis.com/auth/adwords", true);
export const connected = () => Boolean(process.env.GOOGLE_ADS_CREDENTIALS?.trim());

export function customer(id) {
  const digits = String(id).trim().replace(/^customers\//, "").replace(/[- ]/g, "");
  if (!/^\d{10}$/.test(digits)) throw new CallError("Google Ads needs a ten-digit customer id");
  return digits;
}

/** Customer ids directly accessible to this sign-in. */
export async function customers() {
  const r = await api("customers:listAccessibleCustomers");
  return (r.resourceNames || []).map(customer);
}

export async function search(id, gaql, { limitPages = Infinity } = {}) {
  return pages(`customers/${customer(id)}/googleAds:search`, { query: gaql }, { limitPages });
}

async function pages(path, body, { limitPages = Infinity, limit = Infinity }) {
  const rows = [];
  const seen = new Set();
  let pageToken;
  for (let i = 0; i < limitPages && rows.length < limit; i++) {
    const r = await api(path, { ...body, ...(pageToken && { pageToken }) });
    for (const row of r.results || []) {
      rows.push(row);
      if (rows.length === limit) return rows;
    }
    pageToken = r.nextPageToken;
    if (!pageToken || i + 1 >= limitPages) break;
    if (typeof pageToken !== "string") throw new CallError("Google Ads returned an invalid page token");
    if (seen.has(pageToken)) throw new CallError("Google Ads repeated a page token");
    seen.add(pageToken);
  }
  return rows;
}

// Pages, retries and concurrent requests share the same one-second gap per customer.
const ideaStarts = new Map();
function waitForIdeas(path) {
  const previous = ideaStarts.get(path);
  const start = (async () => {
    if (previous) {
      const wait = (await previous) + timing.second - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return Date.now();
  })();
  ideaStarts.set(path, start);
  return start;
}

function target(kind, value) {
  const name = String(value);
  const id = name.startsWith(`${kind}/`) ? name.slice(kind.length + 1) : name;
  if (!/^\d+$/.test(id)) throw new CallError(`Google Ads needs a numeric id for ${kind}`);
  return `${kind}/${id}`;
}

/** Keyword Planner ideas for a page, up to 20 phrases, or both. Bids are in the account currency. */
export async function keywordIdeas(id, { url, keywords = [], language = "1000", locations = ["2840"], limit = 1000 } = {}) {
  const path = `customers/${customer(id)}:generateKeywordIdeas`;
  if (url != null && typeof url !== "string") throw new CallError("Expected a URL for keyword ideas");
  url = url?.trim();
  if (!Array.isArray(keywords) || keywords.some((k) => typeof k !== "string")) throw new CallError("Expected a list of keywords");
  keywords = keywords.map((k) => k.trim()).filter(Boolean);
  if (!url && !keywords.length) throw new CallError("Keyword ideas need a URL or keywords");
  if (keywords.length > 20) throw new CallError("Google Ads accepts at most 20 keywords");
  if (!Array.isArray(locations) || locations.length > 10) throw new CallError("Google Ads accepts up to 10 locations");
  if (!Number.isSafeInteger(limit) || limit < 0) throw new CallError("Keyword idea limit must be a nonnegative integer");

  const seed = !url ? { keywordSeed: { keywords } } : !keywords.length ? { urlSeed: { url } } : { keywordAndUrlSeed: { url, keywords } };
  const rows = await pages(path, {
    ...seed, language: target("languageConstants", language), geoTargetConstants: locations.map((v) => target("geoTargetConstants", v)),
    keywordPlanNetwork: "GOOGLE_SEARCH", includeAdultKeywords: false, pageSize: Math.min(limit, 10_000),
  }, { limit });
  return rows.map(({ text, keywordIdeaMetrics: m }) => ({
    keyword: text, searches: number(m?.avgMonthlySearches), competition: m?.competition ?? null,
    competitionIndex: number(m?.competitionIndex), lowBid: amount(m?.lowTopOfPageBidMicros), highBid: amount(m?.highTopOfPageBidMicros),
  }));
}

export async function mutate(id, operations, options) {
  return mutateResource(id, "googleAds", operations, options);
}

export async function mutateResource(id, resource, operations, options) {
  const { validateOnly, partialFailure } = options || {};
  if (typeof validateOnly !== "boolean") throw new CallError("Google Ads needs an explicit boolean validateOnly");
  if (typeof resource !== "string" || !/^[a-z][a-zA-Z0-9]*$/.test(resource)) throw new CallError("Invalid Google Ads resource");
  if (partialFailure !== undefined && typeof partialFailure !== "boolean") throw new CallError("partialFailure must be a boolean");
  const body = resource === "googleAds" ? { mutateOperations: operations } : { operations };
  return api(`customers/${customer(id)}/${resource}:mutate`, {
    ...body, validateOnly, ...(partialFailure !== undefined && { partialFailure }),
  }, { tries: 1 });
}

// ---------------------------------------------------------------- Account and settings

export async function accountInfo(id) {
  const [row] = await search(id, `SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone,
    customer.manager, customer.test_account, customer.status, customer.conversion_tracking_setting.conversion_tracking_status,
    customer.conversion_tracking_setting.conversion_tracking_id, customer.conversion_tracking_setting.cross_account_conversion_tracking_id,
    customer.conversion_tracking_setting.google_ads_conversion_customer FROM customer LIMIT 1`);
  const c = row?.customer;
  if (!c) throw new CallError("Google Ads returned no customer");
  return {
    id: String(c.id), name: c.descriptiveName, currency: c.currencyCode, timeZone: c.timeZone,
    manager: Boolean(c.manager), testAccount: Boolean(c.testAccount), status: c.status,
    conversionTracking: c.conversionTrackingSetting,
  };
}

const amount = (micros) => micros == null ? null : Number(micros) / 1e6;
const number = (n) => n == null ? null : Number(n);
const last = (resource) => resource?.split("/").pop();
const campaign = ({ campaign: c }) => ({ campaignId: String(c.id), campaignName: c.name });
const group = (r) => ({ ...campaign(r), adGroupId: String(r.adGroup.id), adGroupName: r.adGroup.name });
const CAMP = "campaign.id, campaign.name";
const GROUP = `${CAMP}, ad_group.id, ad_group.name`;

function bids(b) {
  const cpa = b.maximizeConversions || b.targetCpa;
  const roas = b.maximizeConversionValue || b.targetRoas;
  const share = b.targetImpressionShare;
  return {
    targetCpa: amount(cpa?.targetCpaMicros), targetRoas: number(roas?.targetRoas),
    cpcBidCeiling: amount((cpa || roas || share || b.targetSpend)?.cpcBidCeilingMicros),
    impressionShareLocation: share?.location ?? null, impressionShareFraction: amount(share?.locationFractionMicros),
  };
}

export async function campaigns(id) {
  const rows = await search(id, `SELECT ${CAMP}, campaign.status, campaign.serving_status,
    campaign.advertising_channel_type, campaign.advertising_channel_sub_type, campaign.bidding_strategy_type,
    campaign.bidding_strategy, campaign.target_cpa.target_cpa_micros, campaign.target_roas.target_roas,
    campaign.maximize_conversions.target_cpa_micros, campaign.maximize_conversion_value.target_roas,
    campaign.target_spend.cpc_bid_ceiling_micros, campaign.target_impression_share.location,
    campaign.target_impression_share.location_fraction_micros, campaign.target_impression_share.cpc_bid_ceiling_micros,
    campaign_budget.id, campaign_budget.resource_name, campaign_budget.amount_micros,
    campaign.network_settings.target_google_search, campaign.network_settings.target_search_network,
    campaign.network_settings.target_content_network, campaign.network_settings.target_partner_search_network,
    campaign.network_settings.target_youtube, campaign.network_settings.target_google_tv_network,
    campaign.geo_target_type_setting.positive_geo_target_type, campaign.geo_target_type_setting.negative_geo_target_type,
    campaign.ai_max_setting.enable_ai_max FROM campaign WHERE campaign.status != 'REMOVED'`);

  // Portfolio bids and their limits live on the shared strategy.
  const portfolios = new Map();
  if (rows.some((r) => r.campaign.biddingStrategy)) {
    const strategies = await search(id, `SELECT bidding_strategy.resource_name,
      bidding_strategy.target_cpa.target_cpa_micros, bidding_strategy.target_cpa.cpc_bid_ceiling_micros,
      bidding_strategy.target_roas.target_roas, bidding_strategy.target_roas.cpc_bid_ceiling_micros,
      bidding_strategy.maximize_conversions.target_cpa_micros, bidding_strategy.maximize_conversions.cpc_bid_ceiling_micros,
      bidding_strategy.maximize_conversion_value.target_roas, bidding_strategy.maximize_conversion_value.cpc_bid_ceiling_micros,
      bidding_strategy.target_spend.cpc_bid_ceiling_micros, bidding_strategy.target_impression_share.location,
      bidding_strategy.target_impression_share.location_fraction_micros, bidding_strategy.target_impression_share.cpc_bid_ceiling_micros
      FROM bidding_strategy`);
    for (const { biddingStrategy: b } of strategies) portfolios.set(b.resourceName, b);
  }
  return rows.map(({ campaign: c, campaignBudget: b }) => ({
    id: String(c.id), name: c.name, status: c.status, servingStatus: c.servingStatus,
    channelType: c.advertisingChannelType, channelSubType: c.advertisingChannelSubType,
    biddingStrategyType: c.biddingStrategyType, biddingStrategy: c.biddingStrategy, ...bids(portfolios.get(c.biddingStrategy) || c),
    budgetId: b?.id == null ? last(b?.resourceName) : String(b.id), budgetResourceName: b?.resourceName, budgetAmount: amount(b?.amountMicros),
    ...c.networkSettings, ...c.geoTargetTypeSetting, enableAiMax: c.aiMaxSetting?.enableAiMax,
  }));
}

export async function budgets(id) {
  const rows = await search(id, `SELECT campaign_budget.id, campaign_budget.resource_name, campaign_budget.name,
    campaign_budget.amount_micros, campaign_budget.total_amount_micros, campaign_budget.status, campaign_budget.period,
    campaign_budget.delivery_method, campaign_budget.explicitly_shared, campaign_budget.reference_count FROM campaign_budget`);
  return rows.map(({ campaignBudget: b }) => ({
    id: String(b.id), resourceName: b.resourceName, name: b.name, amount: amount(b.amountMicros), totalAmount: amount(b.totalAmountMicros),
    status: b.status, period: b.period, deliveryMethod: b.deliveryMethod, explicitlyShared: Boolean(b.explicitlyShared),
    referenceCount: Number(b.referenceCount || 0),
  }));
}

export async function adGroups(id) {
  const rows = await search(id, `SELECT ${GROUP}, ad_group.status, ad_group.type, ad_group.cpc_bid_micros,
    ad_group.target_cpa_micros, ad_group.target_roas FROM ad_group WHERE ad_group.status != 'REMOVED'`);
  return rows.map((r) => ({
    ...campaign(r), id: String(r.adGroup.id), name: r.adGroup.name, status: r.adGroup.status, type: r.adGroup.type,
    cpcBid: amount(r.adGroup.cpcBidMicros), targetCpa: amount(r.adGroup.targetCpaMicros), targetRoas: number(r.adGroup.targetRoas),
  }));
}

const keyword = (k) => ({ criterionId: String(k.criterionId), text: k.keyword.text, matchType: k.keyword.matchType });

export async function keywords(id) {
  const rows = await search(id, `SELECT ${GROUP}, ad_group.status, ad_group_criterion.criterion_id, ad_group_criterion.status,
    ad_group_criterion.negative, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
    ad_group_criterion.system_serving_status, ad_group_criterion.approval_status, ad_group_criterion.quality_info.quality_score,
    ad_group_criterion.cpc_bid_micros, ad_group_criterion.resource_name FROM ad_group_criterion
    WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED' AND ad_group.status != 'REMOVED'`);
  return rows.map((r) => {
    const k = r.adGroupCriterion;
    return {
      ...group(r), adGroupStatus: r.adGroup.status, ...keyword(k), status: k.status, negative: Boolean(k.negative),
      systemServingStatus: k.systemServingStatus, approvalStatus: k.approvalStatus, qualityScore: number(k.qualityInfo?.qualityScore),
      cpcBid: amount(k.cpcBidMicros), resourceName: k.resourceName,
    };
  });
}

export async function campaignNegatives(id) {
  const rows = await search(id, `SELECT ${CAMP}, campaign_criterion.criterion_id, campaign_criterion.resource_name,
    campaign_criterion.keyword.text, campaign_criterion.keyword.match_type, campaign_criterion.status FROM campaign_criterion
    WHERE campaign_criterion.type = 'KEYWORD' AND campaign_criterion.negative = TRUE AND campaign_criterion.status != 'REMOVED'`);
  return rows.map((r) => ({
    ...campaign(r), ...keyword(r.campaignCriterion), resourceName: r.campaignCriterion.resourceName, status: r.campaignCriterion.status,
  }));
}

/** One row per attached list and keyword. Empty lists have a null keyword. */
export async function sharedNegatives(id) {
  const lists = await search(id, `SELECT ${CAMP}, campaign_shared_set.shared_set, shared_set.id, shared_set.name,
    shared_set.member_count, shared_set.type FROM campaign_shared_set
    WHERE campaign_shared_set.status = 'ENABLED' AND shared_set.type = 'NEGATIVE_KEYWORDS'`);
  if (!lists.length) return [];
  const members = await search(id, `SELECT shared_criterion.shared_set, shared_criterion.criterion_id,
    shared_criterion.keyword.text, shared_criterion.keyword.match_type FROM shared_criterion WHERE shared_criterion.type = 'KEYWORD'`);
  const byList = new Map();
  for (const { sharedCriterion: k } of members) {
    if (!byList.has(k.sharedSet)) byList.set(k.sharedSet, []);
    byList.get(k.sharedSet).push(keyword(k));
  }
  return lists.flatMap((r) => {
    const s = r.sharedSet;
    const keys = byList.get(r.campaignSharedSet.sharedSet) || [{ criterionId: null, text: null, matchType: null }];
    return keys.map((k) => ({
      ...campaign(r), sharedSetId: String(s.id), sharedSetName: s.name, type: s.type, memberCount: Number(s.memberCount || 0), ...k,
    }));
  });
}

export async function ads(id) {
  const rows = await search(id, `SELECT ${GROUP}, ad_group.status, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type,
    ad_group_ad.resource_name, ad_group_ad.status, ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines,
    ad_group_ad.ad.responsive_search_ad.descriptions, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.review_status
    FROM ad_group_ad WHERE ad_group_ad.status != 'REMOVED' AND ad_group.status != 'REMOVED'`);
  return rows.map((r) => {
    const { ad, status, resourceName, policySummary } = r.adGroupAd;
    const rsa = ad.responsiveSearchAd;
    return {
      ...group(r), adGroupStatus: r.adGroup.status, id: String(ad.id), name: ad.name, type: ad.type, resourceName, status,
      finalUrls: ad.finalUrls || [], headlines: (rsa?.headlines || []).map((h) => h.text), descriptions: (rsa?.descriptions || []).map((d) => d.text),
      approvalStatus: policySummary?.approvalStatus, reviewStatus: policySummary?.reviewStatus,
    };
  });
}

export async function conversionActions(id) {
  const rows = await search(id, `SELECT conversion_action.id, conversion_action.name, conversion_action.status,
    conversion_action.type, conversion_action.category, conversion_action.origin, conversion_action.primary_for_goal,
    conversion_action.include_in_conversions_metric, conversion_action.counting_type FROM conversion_action`);
  return rows.map(({ conversionAction: a }) => ({
    id: String(a.id), name: a.name, status: a.status, type: a.type, category: a.category, origin: a.origin,
    primaryForGoal: Boolean(a.primaryForGoal), includeInConversionsMetric: Boolean(a.includeInConversionsMetric), countingType: a.countingType,
  }));
}

// ---------------------------------------------------------------- Daily reports

function dates({ start, end } = {}) {
  const day = (d) => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
  if (!day(start) || !day(end) || start > end) throw new CallError("Google Ads needs start and end in YYYY-MM-DD order");
  return { start, end };
}

const CONVERSIONS = "metrics.conversions, metrics.conversions_value, metrics.all_conversions, metrics.all_conversions_value";
const STATS = `metrics.impressions, metrics.clicks, metrics.cost_micros, ${CONVERSIONS}`;
const conversions = (m) => ({
  conversions: Number(m.conversions || 0), conversionsValue: Number(m.conversionsValue || 0),
  allConversions: Number(m.allConversions || 0), allConversionsValue: Number(m.allConversionsValue || 0),
});

async function daily(id, range, from, fields, dimensions, metrics = STATS, values = stats) {
  const { start, end } = dates(range);
  // Removed campaigns still count towards that day's spend.
  const rows = await search(id, `SELECT ${fields}, segments.date, ${metrics} FROM ${from}
    WHERE segments.date BETWEEN '${start}' AND '${end}' AND campaign.status IN ('ENABLED', 'PAUSED', 'REMOVED')`);
  return rows.map((r) => ({ date: r.segments.date, ...dimensions(r), ...values(r.metrics || {}) }));
}

function stats(m) {
  return {
    impressions: Number(m.impressions || 0), clicks: Number(m.clicks || 0), cost: amount(m.costMicros) ?? 0,
    ...conversions(m),
  };
}

/** One row per campaign, day and network, so Search Partners and Display spend can be seen. */
export const campaignDays = (id, range) => daily(id, range, "campaign", `${CAMP}, segments.ad_network_type`,
  (r) => ({ ...campaign(r), adNetworkType: r.segments.adNetworkType }));

export const adGroupDays = (id, range) => daily(id, range, "ad_group", GROUP, group);

export const adDays = (id, range) => daily(id, range, "ad_group_ad", `${GROUP}, ad_group_ad.ad.id`,
  (r) => ({ ...group(r), adId: String(r.adGroupAd.ad.id) }));

export const searchTermDays = (id, range) => daily(id, range, "search_term_view",
  `${GROUP}, search_term_view.search_term, search_term_view.status, segments.keyword.info.text, segments.keyword.info.match_type`,
  (r) => ({
    ...group(r), searchTerm: r.searchTermView.searchTerm, status: r.searchTermView.status,
    keyword: r.segments.keyword?.info?.text ?? null, matchType: r.segments.keyword?.info?.matchType ?? null,
  }));

export const landingPageDays = (id, range) => daily(id, range, "landing_page_view", `${CAMP}, landing_page_view.unexpanded_final_url`,
  (r) => ({ ...campaign(r), unexpandedFinalUrl: r.landingPageView.unexpandedFinalUrl }));

// Google cannot split costs or clicks by conversion action.
export const conversionDays = (id, range) => daily(id, range, "ad_group", `${GROUP}, segments.conversion_action_name`,
  (r) => ({ ...group(r), conversionActionName: r.segments.conversionActionName }), CONVERSIONS, conversions);

export const impressionShareDays = (id, range) => daily(id, range, "campaign", CAMP, campaign,
  `metrics.impressions, metrics.search_impression_share, metrics.search_top_impression_share,
    metrics.search_absolute_top_impression_share, metrics.search_exact_match_impression_share,
    metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share`,
  (m) => ({
    impressions: Number(m.impressions || 0), searchImpressionShare: number(m.searchImpressionShare),
    searchTopImpressionShare: number(m.searchTopImpressionShare), searchAbsoluteTopImpressionShare: number(m.searchAbsoluteTopImpressionShare),
    searchExactMatchImpressionShare: number(m.searchExactMatchImpressionShare), searchBudgetLostImpressionShare: number(m.searchBudgetLostImpressionShare),
    searchRankLostImpressionShare: number(m.searchRankLostImpressionShare),
  }));

/** The newest 10,000 changes within Google's 30-day window. */
export async function changes(id, range) {
  const { start, end } = dates(range);
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const since = iso(Math.max(Date.parse(start), Date.now() - 29 * 86400000));
  if (since > end || since > iso(Date.now())) return [];
  const until = iso(Math.min(Date.parse(end), Date.now()) + 86400000);
  const rows = await search(id, `SELECT change_event.resource_name, change_event.change_date_time, change_event.campaign,
    change_event.ad_group, change_event.change_resource_type, change_event.change_resource_name, change_event.user_email,
    change_event.client_type, change_event.resource_change_operation, change_event.changed_fields, change_event.old_resource,
    change_event.new_resource FROM change_event WHERE change_event.change_date_time >= '${since} 00:00:00'
    AND change_event.change_date_time < '${until} 00:00:00' ORDER BY change_event.change_date_time DESC LIMIT 10000`);
  return rows.map(({ changeEvent: e }) => ({
    resourceName: e.resourceName, date: e.changeDateTime.slice(0, 10), changeDateTime: e.changeDateTime,
    campaignId: last(e.campaign), adGroupId: last(e.adGroup), resourceType: e.changeResourceType, changeResourceName: e.changeResourceName,
    userEmail: e.userEmail, clientType: e.clientType, operation: e.resourceChangeOperation, changedFields: e.changedFields,
    oldResource: e.oldResource, newResource: e.newResource,
  }));
}

// Error details can quote the rejected input. Keep the field paths but scrub credentials before logging is possible.
function cleanError(error, key, developer) {
  if (!error) return;
  const secrets = [key, developer].filter(Boolean).flatMap((v) => [v, encodeURIComponent(v)]);
  return JSON.parse(JSON.stringify(error, (_, value) => {
    if (typeof value !== "string") return value;
    for (const secret of secrets) value = value.replaceAll(secret, "[redacted]");
    return value.replace(/(access_token=|Bearer )[^&\s]+/gi, "$1[redacted]");
  }));
}

// http() keeps only the top-level message. Google puts the useful errors and field paths one level deeper.
function failure(status, error) {
  const details = (error?.details || []).flatMap((d) => d.errors || []);
  const reasons = details.map((d) => {
    const code = Object.entries(d.errorCode || {}).map(([key, value]) => `${key}=${value}`).join(", ");
    const path = d.location?.fieldPathElements?.map((p) => p.fieldName + (p.index == null ? "" : `[${p.index}]`)).join(".");
    return [code, path, d.message].filter(Boolean).join(" ");
  });
  const hint = [401, 403].includes(status)
    ? " Check account access and GOOGLE_ADS_LOGIN_CUSTOMER_ID. Set GOOGLE_ADS_DEVELOPER_TOKEN from the manager's API Center if required." : "";
  const why = [error?.message, ...reasons].filter(Boolean).join(" — ") || "invalid response";
  return Object.assign(new CallError(`Google Ads ${status}: ${why}${hint}`, {
    providerStatus: status, code: error?.status, fatal: Boolean(hint), retry: status === 429 || status >= 500 || status < 300,
  }), { details });
}

async function api(path, body, { tries = 4 } = {}) {
  const version = process.env.GOOGLE_ADS_API_VERSION?.trim() || VERSION;
  if (!/^v\d+$/.test(version)) throw new CallError("Invalid GOOGLE_ADS_API_VERSION");
  const developer = process.env.GOOGLE_ADS_DEVELOPER_TOKEN?.trim();
  const login = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID?.trim();
  const headers = { "content-type": "application/json" };
  if (developer) headers["developer-token"] = developer;
  if (login) headers["login-customer-id"] = customer(login);
  const write = path.endsWith(":mutate");
  let key;
  try {
    ({ key } = await signIn());
  } catch (e) {
    // Concurrent reads may share this sign-in error. Don't change it for them.
    if (write) throw Object.assign(new CallError(e.message, { code: e.code, fatal: e.fatal }), { sent: false });
    throw e;
  }
  headers.authorization = `Bearer ${key}`;

  const url = `https://googleads.googleapis.com/${version}/${path}`;
  const init = { method: body ? "POST" : "GET", headers, body: JSON.stringify(body), redirect: "error" };
  for (let n = 1; ; n++) {
    if (path.endsWith(":generateKeywordIdeas")) await waitForIdeas(path);
    let res, data;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(330_000) });
      data = await res.json();
    } catch { /* a missing or unreadable answer is safe to retry only on reads */ }
    if (res?.ok && data && !data.error) return data;
    const error = res ? failure(res.status, cleanError(data?.error, key, developer))
      : new CallError("Google Ads unreachable", { retry: true, code: "UNREACHABLE" });
    // 408, 409 and 499 do not prove that nothing happened.
    if (write) throw Object.assign(error, { retry: false, sent: res && res.status >= 400 && res.status < 500 && ![408, 409, 499].includes(res.status) ? false : null });
    if (!error.retry || n >= tries) throw error;
    const wait = Number(res?.headers.get("retry-after")) || 3 * 2 ** (n - 1);
    await new Promise((resolve) => setTimeout(resolve, wait * timing.second));
  }
}
