export function connected(): boolean;

export interface HubspotRecord {
  id: string;
  /** Every value is text, as HubSpot gives it; an empty one is null. */
  properties: Record<string, string | null>;
  createdAt?: string;
  updatedAt?: string;
  archived: boolean;
  /** Ids of the linked records, one list for each object type asked for in `links`. */
  links?: Record<string, string[]>;
}
export interface HubspotFilter { propertyName: string; operator: string; value?: string; values?: string[]; highValue?: string }
export interface HubspotQuery {
  properties?: string[];
  /** Object types, such as "companies". */
  links?: string[];
  /** Only records changed since then. */
  since?: Date | number | string;
  /** At most 4, all of which must hold. */
  filters?: HubspotFilter[];
}

export function fields(object: string): Promise<Array<{ name: string; label: string; type: string; options: Array<{ value: string; label: string }> }>>;
export function linked(from: string, to: string, ids: Array<string | number>): Promise<Map<string, string[]>>;
export function pages(object: string, options?: HubspotQuery): AsyncGenerator<HubspotRecord[], void, void>;
export function records(object: string, options?: HubspotQuery & { limit?: number }): Promise<HubspotRecord[]>;
export function read(object: string, ids: Array<string | number>, options?: { properties?: string[]; idProperty?: string; links?: string[] }): Promise<HubspotRecord[]>;
export function contacts(options?: HubspotQuery & { limit?: number }): Promise<HubspotRecord[]>;
export function deals(options?: HubspotQuery & { limit?: number; won?: boolean; closedSince?: Date | number | string }): Promise<Array<HubspotRecord & { won: boolean; lost: boolean }>>;
export function owners(): Promise<Array<{ id: string; name: string | null; email: string | null; active: boolean; teams: Array<{ id: string; name: string }> }>>;
export function pipelines(object?: string): Promise<Array<{ id: string; label: string; stages: Array<{ id: string; label: string; probability: number | null }> }>>;
export function submissions(form: string, options?: { since?: Date | number | string; limit?: number }): Promise<Array<{ id: string; at: number; email: string | null; page: string | null; values: Record<string, string> }>>;
