// Search Console and Google Analytics 4, read straight from Google's own APIs. Free and read-only.
//
// GOOGLE_CREDENTIALS holds one JSON text, either kind works:
//   a service account key   {"type":"service_account","client_email":…,"private_key":…}. Its address must be added as a
//                           user of the Search Console site and of the GA4 property.
//   a person's sign-in      {"type":"authorized_user","client_id":…,"client_secret":…,"refresh_token":…}. Sees what that
//                           person sees.
import { createSign } from "node:crypto";
import { CallError, http } from "./index.js";

const SCOPES = "https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly";
const TOKEN = "https://oauth2.googleapis.com/token";

/** True when the app has been given Google credentials. */
export const connected = () => Boolean(process.env.GOOGLE_CREDENTIALS?.trim());

function credentials(name, raw) {
  if (!raw) throw new CallError(`Google is not connected: set the ${name} secret`, { fatal: true, code: "NOT_CONNECTED" });
  let c;
  try { c = JSON.parse(raw); } catch { throw new CallError(`${name} is not JSON`, { fatal: true }); }
  if (c?.private_key && c.client_email) return c;
  if (c?.refresh_token && c.client_id && c.client_secret) return c;
  throw new CallError(`${name} has neither a private key nor a refresh token`, { fatal: true });
}

const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function assertion(c, scope, sub) {
  const now = Math.floor(Date.now() / 1000);
  const text = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: c.client_email, scope, ...(sub && { sub }), aud: TOKEN, iat: now - 10, exp: now + 3000 })}`;
  return `${text}.${createSign("RSA-SHA256").update(text).sign(c.private_key, "base64url")}`;
}

// Each API has its own scopes and shares one sign-in across concurrent calls.
export function googleSignIn(name, scope, delegate = false) {
  let access;
  return async () => {
    const raw = process.env[name]?.trim();
    if (access && access.raw === raw && access.until > Date.now()) return access.token;
    const c = credentials(name, raw);
    let form;
    try {
      form = c.private_key
        ? { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(c, scope, delegate && c.subject) }
        : { grant_type: "refresh_token", client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token };
    } catch {
      throw new CallError(`Cannot sign with the private key in ${name}`, { fatal: true });
    }
    const token = http(TOKEN, { who: "Google sign-in", tries: 3, body: new URLSearchParams(form) }).then((r) => {
      if (!r.access_token) throw new CallError("Google sign-in gave no access token", { fatal: true });
      return { key: r.access_token, quotaProject: !c.private_key && c.quota_project_id };
    }, (e) => {
      // The sign-in endpoint can echo a rejected form value.
      for (const value of [form.assertion, form.refresh_token, form.client_secret]) {
        if (value) e.message = e.message.replaceAll(value, "[redacted]").replaceAll(encodeURIComponent(value), "[redacted]");
      }
      throw e;
    });
    const mine = access = { raw, token, until: Date.now() + 45 * 60_000 };
    token.catch(() => { if (access === mine) access = undefined; });
    return token;
  };
}

const signIn = googleSignIn("GOOGLE_CREDENTIALS", SCOPES);

async function api(url, body) {
  const { key, quotaProject } = await signIn();
  return http(url, {
    method: body ? "POST" : "GET", body, key, who: "Google", tries: 4,
    headers: quotaProject ? { "x-goog-user-project": quotaProject } : {},
    hints: { 403: ". Check that the account can see this site or property, and that the Search Console, Analytics Data and Analytics Admin APIs are on." },
  });
}

// ---------------------------------------------------------------- Search Console

const SC = "https://searchconsole.googleapis.com/webmasters/v3/sites";

/** Every site the account can read → ["sc-domain:acme.com", "https://www.acme.com/"] */
export async function searchSites() {
  const r = await api(SC);
  return (r.siteEntry || []).filter((s) => s.permissionLevel !== "siteUnverifiedUser").map((s) => s.siteUrl);
}

/**
 * Rows of the performance report, most clicks first → [{ query, page, …, clicks, impressions, ctr, position }], with one
 * field for each dimension asked for: date, query, page, country, device. `filters` is
 * [{ dimension, operator, expression }], all of which must hold. Google keeps the newest two or three days back.
 */
export async function searchAnalytics(site, { start, end, dimensions = ["query"], filters = [], limit = 25_000, type = "web" }) {
  const rows = [];
  while (rows.length < limit) {
    const ask = Math.min(25_000, limit - rows.length);
    const r = await api(`${SC}/${encodeURIComponent(site)}/searchAnalytics/query`, {
      startDate: start, endDate: end, dimensions, type, rowLimit: ask, startRow: rows.length,
      ...(filters.length && { dimensionFilterGroups: [{ filters }] }),
    });
    const got = r.rows || [];
    for (const { keys = [], ...m } of got) rows.push({ ...Object.fromEntries(dimensions.map((d, i) => [d, keys[i]])), ...m });
    if (got.length < ask) break;
  }
  return rows;
}

// ---------------------------------------------------------------- Google Analytics 4

/** Every GA4 property the account can read → [{ property: "properties/123", name, account }] */
export async function analyticsProperties() {
  const out = [];
  for (let page = ""; ;) {
    const r = await api(`https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200${page && `&pageToken=${encodeURIComponent(page)}`}`);
    for (const a of r.accountSummaries || []) for (const p of a.propertySummaries || []) out.push({ property: p.property, name: p.displayName, account: a.displayName });
    page = r.nextPageToken;
    if (!page) return out;
  }
}

/**
 * One GA4 report → [{ pagePath, …, sessions, … }]: dimensions as text, metrics as numbers. `orderBy` is a metric, highest
 * first. `filter` is a FilterExpression on the dimensions, as Google writes it.
 */
export async function analyticsReport(property, { start, end, dimensions = [], metrics, orderBy, limit = 10_000, filter }) {
  const id = String(property).replace(/^properties\//, "");
  if (!/^\d+$/.test(id)) throw new CallError(`not a GA4 property: ${property}`);
  const rows = [];
  while (rows.length < limit) {
    const ask = Math.min(100_000, limit - rows.length);
    const r = await api(`https://analyticsdata.googleapis.com/v1beta/properties/${id}:runReport`, {
      dateRanges: [{ startDate: start, endDate: end }], limit: String(ask), offset: String(rows.length),
      dimensions: dimensions.map((name) => ({ name })), metrics: metrics.map((name) => ({ name })),
      ...(orderBy && { orderBys: [{ metric: { metricName: orderBy }, desc: true }] }), ...(filter && { dimensionFilter: filter }),
    });
    const got = r.rows || [];
    for (const row of got) {
      rows.push(Object.fromEntries([
        ...dimensions.map((d, i) => [d, row.dimensionValues?.[i]?.value]),
        ...metrics.map((m, i) => [m, Number(row.metricValues?.[i]?.value) || 0]),
      ]));
    }
    if (got.length < ask) break;
  }
  return rows;
}
