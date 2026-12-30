import type { HubspotRecord } from "@app/client/hubspot";
import type { Kysely } from "kysely";
import type { Database } from "../src/db/types";
import type { HubspotSource } from "../src/tam/hubspot-sync";
import { syncHubspot } from "../src/tam/hubspot-sync";

type Props = Record<string, string | null | undefined>;
type Seed = { id: string; at?: string; companies?: string[] } & { props: Props };
export type Portal = {
  companies?: Seed[]; deals?: Seed[]; contacts?: Seed[]; notes?: Seed[];
  owners?: Awaited<ReturnType<HubspotSource["owners"]>>;
  pipelines?: Array<{ id: string; label: string }>;
  submissions?: Array<{ id: string; at: number; email: string | null }>;
  /** Custom properties the account has; every property that a record carries is there too. */
  custom?: Record<string, string[]>;
};
export const company = (id: string, domain: string | null, props: Props = {}, at?: string): Seed => ({ id, at, props: { domain, ...props } });

/** A made-up HubSpot account that answers like @app/client/hubspot. `calls` lists what it was asked. */
export function fakeHubspot(portal: Portal): HubspotSource & { calls: string[]; portal: Portal; fail?: string } {
  const list = (object: string) => (portal[object as "companies"] ?? []) as Seed[];
  const names = (object: string) => new Set([...(portal.custom?.[object] ?? []), ...list(object).flatMap((r) => Object.keys(r.props))]);
  const record = (object: string, r: Seed, properties: string[] = [], links: string[] = []): HubspotRecord => ({
    id: r.id, archived: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: r.at ?? "2026-01-01T00:00:00Z",
    properties: Object.fromEntries(properties.filter((p) => names(object).has(p)).map((p) => [p, r.props[p] ?? null])),
    ...(links.length && { links: { companies: r.companies ?? [] } }),
  });
  const self = {
    calls: [] as string[], portal, fail: undefined as string | undefined,
    async fields(object: string) { self.calls.push(`fields ${object}`); return [...names(object)].map((name) => ({ name, label: name, type: "string", options: [] })); },
    async *pages(object: string, o: { properties?: string[]; links?: string[]; since?: Date | number | string; filters?: Array<{ propertyName: string }> } = {}) {
      self.calls.push(`pages ${object}${o.since === undefined ? "" : " since"}${o.filters?.length ? ` ${o.filters.map((f) => f.propertyName).join("+")}` : ""}`);
      if (self.fail === object) throw new Error(`HubSpot ${object} is down`);
      const rows = list(object).filter((r) => (o.since === undefined || Date.parse(r.at ?? "2026-01-01T00:00:00Z") >= new Date(o.since).getTime()) && (o.filters ?? []).every((f) => r.props[f.propertyName]));
      for (let i = 0; i < rows.length; i += 100) yield rows.slice(i, i + 100).map((r) => record(object, r, o.properties, o.links));
    },
    async read(object: string, ids: Array<string | number>, o: { properties?: string[]; idProperty?: string; links?: string[] } = {}) {
      self.calls.push(`read ${object} ${ids.length}`);
      const want = new Set(ids.map(String));
      return list(object).filter((r) => want.has(o.idProperty ? (r.props[o.idProperty] ?? "").toLowerCase() : r.id)).map((r) => record(object, r, o.properties, o.links));
    },
    async linked(from: string, _to: string, ids: Array<string | number>) {
      self.calls.push(`linked ${from} ${ids.length}`);
      const want = new Set(ids.map(String));
      return new Map(list(from).filter((r) => want.has(r.id) && r.companies?.length).map((r) => [r.id, r.companies!]));
    },
    async owners() { self.calls.push("owners"); return portal.owners ?? []; },
    async pipelines() { self.calls.push("pipelines"); return (portal.pipelines ?? []).map((p) => ({ ...p, stages: [] })); },
    async submissions(_form: string, o: { since?: Date | number | string } = {}) {
      self.calls.push(`submissions${o.since === undefined ? "" : " since"}`);
      return (portal.submissions ?? []).filter((s) => o.since === undefined || s.at >= new Date(o.since).getTime()).map((s) => ({ ...s, page: null, values: {} }));
    },
  };
  return self;
}

/** Empties the hs_* tables and fills them from a made-up account, through the real sync. */
export async function seedHubspot(db: Kysely<Database>, portal: Portal): Promise<void> {
  for (const t of ["hs_company", "hs_deal", "hs_contact", "hs_note", "hs_link", "hs_submission"] as const) await db.deleteFrom(t).execute();
  await db.deleteFrom("app_settings").where("key", "=", "hubspot_sync").execute();
  const report = await syncHubspot(db, { mode: "daily", source: fakeHubspot(portal) });
  if (report.failed.length) throw new Error(report.failed.join("; "));
}
