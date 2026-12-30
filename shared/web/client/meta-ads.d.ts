type Id = string | number;
type Row = Record<string, any>;
export function connected(): boolean;
export function account(id: Id): string;

export interface Account {
  id: string; account_id: string; name: string; currency: string; timezone_name: string; account_status: number;
}
export function accounts(): Promise<Account[]>;
export function accountInfo(account: Id): Promise<Account>;

export function get<T = Row>(path: string, params?: Row): Promise<T>;
export function all<T = Row>(path: string, params?: Row, options?: { max?: number }): Promise<T[]>;
/** Writes are sent once. Check the account if the error has sent: null. */
export function post<T = Row>(path: string, body: Row): Promise<T>;
export function remove<T = Row>(path: string): Promise<T>;

interface AdObject {
  id: string; name: string; status: string; effective_status: string; created_time: string; updated_time: string;
  issues_info?: Row[];
}
interface Budget { daily_budget?: string; lifetime_budget?: string }
export function campaigns(account: Id): Promise<Array<AdObject & Budget & {
  objective: string; buying_type: string; special_ad_categories?: string[];
}>>;
export function adSets(account: Id): Promise<Array<AdObject & Budget & {
  campaign_id: string; optimization_goal: string; billing_event: string;
}>>;
export function ads(account: Id): Promise<Array<AdObject & {
  campaign_id: string; adset_id: string; creative?: { id: string };
}>>;

export interface Insight {
  date: string; date_start: string; date_stop: string; account_id: string; account_name: string;
  campaign_id?: string; campaign_name?: string; adset_id?: string; adset_name?: string; ad_id?: string; ad_name?: string;
  spend: number; impressions: number; reach: number; frequency: number; clicks: number; inline_link_clicks: number;
  actions: Record<string, number>;
  [breakdown: string]: unknown;
}
export function insights(account: Id, options: {
  /** YYYY-MM-DD, both days included. */
  start: string; end: string; level?: "account" | "campaign" | "adset" | "ad"; days?: boolean; breakdowns?: string[] | string;
}): Promise<Insight[]>;
