import { createRequire } from "node:module";
import { adsCredentials } from "./config";
import type { ClientConfig } from "./types";

// The server and agent share one customer and write guard.
type GoogleConnector = {
  apiVersion: string;
  configured: () => boolean;
  ready: () => Promise<unknown>;
  customerId: () => string | null;
  post: (path: string, body: object, options?: { customer?: string }) => Promise<unknown>;
};
const requireCjs = createRequire(import.meta.url);
const google = requireCjs("../../../src/google.js") as GoogleConnector;

export class AdsApiError extends Error {
  code?: "api_budget";

  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "AdsApiError";
  }
}

function budgetError(kind: "read" | "write"): AdsApiError {
  const error = new AdsApiError(`API ${kind} operation budget exhausted`);
  error.code = "api_budget";
  return error;
}

export const snapshot = requireCjs("../../../src/google_reports.js") as {
  read:<T>(name:string,options:{ids?:string[],start?:string,end?:string,group?:string})=>Promise<T[]>;
  isoDaysAgo:(days:number)=>string;
};
export type AdsClient = {
  report?: typeof snapshot.read;
  search: <T>(query: string) => Promise<T[]>;
  mutate: (
    operations: unknown[],
    validateOnly: boolean,
    budgetBefore?: import("./policy").Amounts,
  ) => Promise<{ resourceNames: string[] }>;
};

export async function createAdsClient(
  client: ClientConfig,
  maxOperations: number,
): Promise<AdsClient | null> {
  await google.ready();
  const creds = adsCredentials();
  if (!creds) return null;

  const customerId = client.google_ads.customer_id.replace(/-/g, "");

  const envCustomer = google.customerId();
  if (envCustomer && envCustomer !== customerId) {
    throw new AdsApiError(
      `client.config customer_id ${customerId} does not match GOOGLE_ADS_CUSTOMER_ID ${envCustomer}`,
    );
  }

  let writesUsed = 0;
  let readsUsed = 0;

  const reserveWrite = (count: number): boolean => {
    if (writesUsed + count > maxOperations) return false;
    writesUsed += count;
    return true;
  };

  const reserveRead = (count: number): boolean => {
    if (readsUsed + count > maxOperations) return false;
    readsUsed += count;
    return true;
  };

  // google.post carries the call on the active transport (the app connection, or the service's own keys)
  // and returns the REST JSON shape either way.
  const post = async (path: string, body: object): Promise<unknown> => {
    try {
      return await google.post(path, body, { customer: customerId });
    } catch (error) {
      const err = error as Error & { google?: unknown };
      const detail = err.google ? JSON.stringify(err.google) : "";
      throw new AdsApiError(`Google Ads API: ${err.message}`.slice(0, 500), undefined, detail);
    }
  };

  return {
    report:snapshot.read,
    search: async <T>(query: string) => {
      const rows: T[] = [];
      let pageToken: string | undefined;
      do {
        if (!reserveRead(1)) {
          throw budgetError("read");
        }
        const payload = (await post("googleAds:search", {
          query,
          ...(pageToken ? { pageToken } : {}),
        })) as { results?: T[]; nextPageToken?: string };
        rows.push(...(payload.results ?? []));
        pageToken = payload.nextPageToken;
      } while (pageToken);
      return rows;
    },
    mutate: async (operations, validateOnly, budgetBefore) => {
      if (!reserveWrite(Math.max(operations.length, 1))) {
        throw budgetError("write");
      }
      const payload = (await post("googleAds:mutate", {
        mutateOperations: operations,
        budgetBefore,
        validateOnly,
      })) as { validateOnly?:boolean;mutateOperationResponses?: Record<string, unknown>[] };
      if(!validateOnly && payload.validateOnly) throw new AdsApiError("Writes were disabled during this run");
      return { resourceNames: resourceNamesFromMutate(payload) };
    },
  };
}

function resourceNameOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("resourceName" in value)) return null;
  const name = value.resourceName;
  return typeof name === "string" ? name : null;
}

function resourceNamesFromMutate(payload: {
  mutateOperationResponses?: Record<string, unknown>[];
}): string[] {
  const names: string[] = [];
  for (const row of payload.mutateOperationResponses ?? []) {
    const top = resourceNameOf(row);
    if (top) names.push(top);
    for (const value of Object.values(row)) {
      const nested = resourceNameOf(value);
      if (nested) names.push(nested);
    }
  }
  return [...new Set(names)];
}
