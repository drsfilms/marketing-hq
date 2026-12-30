export function connected(): boolean;

export function searchSites(): Promise<string[]>;
export type SearchDimension = "date" | "query" | "page" | "country" | "device" | "searchAppearance";
export interface SearchRow {
  date?: string; query?: string; page?: string; country?: string; device?: string;
  clicks: number; impressions: number; ctr: number; position: number;
}
export function searchAnalytics(site: string, options: {
  /** YYYY-MM-DD, both days included. */
  start: string;
  end: string;
  dimensions?: SearchDimension[];
  filters?: Array<{ dimension: string; operator?: string; expression: string }>;
  limit?: number;
  type?: "web" | "image" | "video" | "news" | "discover" | "googleNews";
}): Promise<SearchRow[]>;

export function analyticsProperties(): Promise<Array<{ property: string; name: string; account: string }>>;
export function analyticsReport(property: string, options: {
  /** YYYY-MM-DD, or a word Google knows, such as "28daysAgo". */
  start: string;
  end: string;
  dimensions?: string[];
  metrics: string[];
  orderBy?: string;
  limit?: number;
  filter?: Record<string, unknown>;
}): Promise<Array<Record<string, any>>>;
