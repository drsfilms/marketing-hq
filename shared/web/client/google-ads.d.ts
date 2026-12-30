type Id = string | number;
type Row = Record<string, any>;
/** YYYY-MM-DD, both days included. */
export interface Dates { start: string; end: string }

export function connected(): boolean;
export function customer(id: Id): string;
export function customers(): Promise<string[]>;
export function accountInfo(customer: Id): Promise<{
  id: string; name?: string; currency: string; timeZone: string; manager: boolean; testAccount: boolean; status: string;
  conversionTracking?: {
    conversionTrackingStatus?: string; conversionTrackingId?: string; crossAccountConversionTrackingId?: string;
    googleAdsConversionCustomer?: string;
  };
}>;

export function search<T = Row>(customer: Id, gaql: string, options?: { limitPages?: number }): Promise<T[]>;
/** Supply a URL, up to 20 keywords, or both. Defaults to English and the US. */
export function keywordIdeas(customer: Id, options: {
  url?: string; keywords?: string[]; language?: Id; locations?: Id[]; limit?: number;
}): Promise<Array<{
  keyword: string; searches: number | null; competition: string | null; competitionIndex: number | null;
  lowBid: number | null; highBid: number | null;
}>>;
/** A lost answer has sent: null. Check the account before trying again. */
export function mutate(customer: Id, operations: unknown[], options: { validateOnly: boolean }): Promise<Row>;
export function mutateResource(customer: Id, resource: string, operations: unknown[], options: {
  validateOnly: boolean; partialFailure?: boolean;
}): Promise<Row>;

interface CampaignRef { campaignId: string; campaignName: string }
interface GroupRef extends CampaignRef { adGroupId: string; adGroupName: string }
interface Keyword { criterionId: string; text: string; matchType: string }
interface Conversions { conversions: number; conversionsValue: number; allConversions: number; allConversionsValue: number }
interface Daily extends Conversions { date: string; cost: number; clicks: number; impressions: number }

export function campaigns(customer: Id): Promise<Array<{
  id: string; name: string; status: string; servingStatus: string; channelType: string; channelSubType?: string;
  biddingStrategyType: string; biddingStrategy?: string; targetCpa: number | null; targetRoas: number | null; cpcBidCeiling: number | null;
  impressionShareLocation: string | null; impressionShareFraction: number | null;
  budgetId?: string; budgetResourceName?: string; budgetAmount: number | null;
  targetGoogleSearch?: boolean; targetSearchNetwork?: boolean; targetContentNetwork?: boolean; targetPartnerSearchNetwork?: boolean;
  targetYoutube?: boolean; targetGoogleTvNetwork?: boolean; positiveGeoTargetType?: string; negativeGeoTargetType?: string; enableAiMax?: boolean;
}>>;
export function budgets(customer: Id): Promise<Array<{
  id: string; resourceName: string; name: string; amount: number | null; totalAmount: number | null; status: string; period: string;
  deliveryMethod: string; explicitlyShared: boolean; referenceCount: number;
}>>;
export function adGroups(customer: Id): Promise<Array<CampaignRef & {
  id: string; name: string; status: string; type: string; cpcBid: number | null; targetCpa: number | null; targetRoas: number | null;
}>>;
export function keywords(customer: Id): Promise<Array<GroupRef & Keyword & {
  adGroupStatus: string; status: string; negative: boolean; systemServingStatus?: string; approvalStatus?: string;
  qualityScore: number | null; cpcBid: number | null; resourceName: string;
}>>;
export function campaignNegatives(customer: Id): Promise<Array<CampaignRef & Keyword & { resourceName: string; status: string }>>;
export function sharedNegatives(customer: Id): Promise<Array<CampaignRef & {
  sharedSetId: string; sharedSetName: string; type: string; memberCount: number;
  criterionId: string | null; text: string | null; matchType: string | null;
}>>;
export function ads(customer: Id): Promise<Array<GroupRef & {
  adGroupStatus: string; id: string; name?: string; type: string; resourceName: string; status: string;
  finalUrls: string[]; headlines: string[]; descriptions: string[]; approvalStatus?: string; reviewStatus?: string;
}>>;
export function conversionActions(customer: Id): Promise<Array<{
  id: string; name: string; type: string; status: string; category: string; origin: string; primaryForGoal: boolean;
  includeInConversionsMetric: boolean; countingType: string;
}>>;

/** One row per campaign, date and network. Costs are in the account currency. */
export function campaignDays(customer: Id, dates: Dates): Promise<Array<CampaignRef & Daily & { adNetworkType: string }>>;
export function adGroupDays(customer: Id, dates: Dates): Promise<Array<GroupRef & Daily>>;
export function adDays(customer: Id, dates: Dates): Promise<Array<GroupRef & Daily & { adId: string }>>;
export function searchTermDays(customer: Id, dates: Dates): Promise<Array<GroupRef & Daily & {
  searchTerm: string; status: string; keyword: string | null; matchType: string | null;
}>>;
export function landingPageDays(customer: Id, dates: Dates): Promise<Array<CampaignRef & Daily & { unexpandedFinalUrl: string }>>;
export function conversionDays(customer: Id, dates: Dates): Promise<Array<GroupRef & Conversions & { date: string; conversionActionName: string }>>;
export function impressionShareDays(customer: Id, dates: Dates): Promise<Array<CampaignRef & {
  date: string; impressions: number; searchImpressionShare: number | null; searchTopImpressionShare: number | null;
  searchAbsoluteTopImpressionShare: number | null; searchExactMatchImpressionShare: number | null;
  searchBudgetLostImpressionShare: number | null; searchRankLostImpressionShare: number | null;
}>>;
/** At most 10,000 events in the last 30 days. */
export function changes(customer: Id, dates: Dates): Promise<Array<{
  resourceName: string; date: string; changeDateTime: string; campaignId?: string; adGroupId?: string;
  resourceType: string; changeResourceName: string; userEmail?: string; clientType: string; operation: string;
  changedFields?: string; oldResource?: Row; newResource?: Row;
}>>;
