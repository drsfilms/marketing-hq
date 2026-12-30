// Meta Graph API. The token travels in a header, including on the second page.
import { CallError, timing } from "./index.js";

const VERSION = "v27.0";
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, timing.second * seconds));
export const connected = () => Boolean(process.env.META_ACCESS_TOKEN?.trim());

export function account(id) {
  const digits = String(id).trim().replace(/^act_/, "");
  if (!/^\d+$/.test(digits)) throw new CallError("Meta needs a numeric ad account id");
  return `act_${digits}`;
}

function graphUrl(path, params, token) {
  if (!/^(?:me|(?:act_)?\d+)(?:\/[a-zA-Z0-9_-]+)*$/.test(path)) throw new CallError("Refusing invalid Meta Graph path");
  const version = process.env.META_API_VERSION?.trim() || VERSION;
  if (!/^v\d+\.\d+$/.test(version)) throw new CallError("Invalid META_API_VERSION");
  const url = new URL(`https://graph.facebook.com/${version}/${path}`);
  for (const [k, v] of Object.entries(params || {})) {
    if (k.toLowerCase() === "access_token") throw new CallError("Meta access tokens belong in the Authorization header");
    if (/^_?method$/i.test(k)) throw new CallError("Meta reads cannot override the HTTP method");
    if (v == null) continue;
    const value = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (value === token || /access_token=/i.test(value)) throw new CallError("Refusing a Meta query containing an access token");
    url.searchParams.set(k, value);
  }
  return url.toString();
}

function cleanMessage(message, token) {
  return String(message).replaceAll(token, "[redacted]").replaceAll(encodeURIComponent(token), "[redacted]")
    .replace(/(access_token=|Bearer )[^&\s]+/gi, "$1[redacted]");
}

const limited = (code) => [4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014);

// App usage is one object. Business usage is a list per business.
function busy(headers) {
  for (const name of ["x-business-use-case-usage", "x-app-usage"]) {
    let data;
    try { data = JSON.parse(headers.get(name)); } catch { continue; }
    if (!data) continue;
    const shares = name === "x-app-usage" ? [data] : Object.values(data).flat();
    if (shares.some((v) => v?.call_count > 90 || v?.total_cputime > 90 || v?.total_time > 90)) return true;
  }
  return false;
}

// Graph reports throttling in both headers and JSON, sometimes with HTTP 400.
async function request(method, path, params, body) {
  const token = process.env.META_ACCESS_TOKEN?.trim();
  const url = graphUrl(path, params, token);
  if (!token) throw new CallError("Meta Ads is not connected: set META_ACCESS_TOKEN", { code: "NOT_CONNECTED", fatal: true });
  if (token.length >= 8 && (url.includes(token) || decodeURIComponent(url.replaceAll("+", " ")).includes(token))) {
    throw new CallError("Refusing a Meta URL containing the access token");
  }
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const read = method === "GET";
  const init = { method, headers, body: JSON.stringify(body), redirect: "error" };
  for (let n = 0; ; n++) {
    let res, data;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(330_000) });
      data = await res.json();
    } catch { /* a lost answer to a write is not safe to retry */ }
    const pause = res && busy(res.headers) ? 60 : 0;
    if (res?.ok && data != null && !data.error) {
      // Keep tokens out of paging links returned to callers of get() too.
      for (const side of ["next", "previous"]) {
        const link = data.paging?.[side];
        if (typeof link !== "string" || !/[?&]access_token=/i.test(link)) continue;
        let page;
        try { page = new URL(link, url); } catch { throw new CallError("Invalid Meta paging link"); }
        for (const key of [...page.searchParams.keys()]) if (key.toLowerCase() === "access_token") page.searchParams.delete(key);
        data.paging[side] = page.href;
      }
      if (pause) await sleep(pause);
      return data;
    }
    const e = data?.error;
    const status = res?.status;
    const retry = read && (!res || status >= 500 || status === 429 || limited(Number(e?.code)) || (res.ok && data == null));
    if (!retry || n >= 4) {
      const why = e?.error_user_msg || e?.error_user_title || e?.message || (res ? "invalid response" : "unreachable");
      const error = new CallError(`Meta Ads ${status || ""}: ${cleanMessage(why, token)}`, {
        retry, code: e?.code != null ? String(e.code) : !res ? "UNREACHABLE" : undefined,
        providerStatus: status, fatal: !retry && (status === 401 || status === 403 || e?.code === 190),
      });
      // A timeout or an error Meta calls temporary does not prove that nothing happened.
      const refused = status < 500 && (status >= 400 || e) && ![408, 409, 499].includes(status) && !e?.is_transient && ![1, 2].includes(Number(e?.code));
      if (!read) error.sent = refused ? false : null;
      throw error;
    }
    await sleep(Math.max(pause + 3 * 2 ** n, Number(res?.headers.get("retry-after")) || 0));
  }
}

export const get = (path, params) => request("GET", path, params);
export const post = (path, body) => request("POST", path, undefined, body);
export const remove = (path) => request("DELETE", path);

export async function all(path, params = {}, { max = Infinity } = {}) {
  const rows = [];
  const seen = new Set([params?.after]);
  while (rows.length < max) {
    const { data, paging } = await get(path, params);
    for (const row of data || []) {
      rows.push(row);
      if (rows.length >= max) return rows;
    }
    if (!paging?.next) break;
    // Some edges put the cursor only in next. Never send that URL.
    let after = paging.cursors?.after;
    if (!after) {
      try { after = new URL(paging.next).searchParams.get("after"); } catch { /* no usable cursor */ }
    }
    if (typeof after !== "string" || !after || seen.has(after)) throw new CallError("Meta returned a missing or repeated paging cursor");
    seen.add(after);
    params = { ...params, after };
  }
  return rows;
}

const ACCOUNT = "id,account_id,name,currency,timezone_name,account_status";
const OBJECT = "id,name,status,effective_status,created_time,updated_time,issues_info";
export const accounts = () => all("me/adaccounts", { fields: ACCOUNT, limit: 100 });
export const accountInfo = (id) => get(account(id), { fields: ACCOUNT });
export const campaigns = (id) => all(`${account(id)}/campaigns`, {
  fields: `${OBJECT},objective,daily_budget,lifetime_budget,buying_type,special_ad_categories`, limit: 200,
});
export const adSets = (id) => all(`${account(id)}/adsets`, {
  fields: `${OBJECT},campaign_id,daily_budget,lifetime_budget,optimization_goal,billing_event`, limit: 200,
});
export const ads = (id) => all(`${account(id)}/ads`, {
  fields: `${OBJECT},campaign_id,adset_id,creative{id}`, limit: 200,
});

// ---------------------------------------------------------------- Insights

async function report(path, params) {
  const { report_run_id: run } = await post(path, params);
  if (!/^\d+$/.test(run)) throw new CallError("Meta gave no report run id");
  for (let n = 0; n < 60; n++) {
    const r = await get(run, { fields: "async_status,async_percent_completion" });
    if (r.async_status === "Job Completed") return all(`${run}/insights`, { limit: 500 });
    if (["Job Failed", "Job Skipped", "Job Canceled"].includes(r.async_status)) {
      throw new CallError(`Meta report ${run}: ${r.async_status}`, { runId: run });
    }
    await sleep(Math.min(15, 2 + n));
  }
  throw new CallError(`Meta report ${run} is still running`, { code: "WAIT_TIMEOUT", runId: run, retry: true });
}

function insight(r) {
  const actions = {};
  for (const a of r.actions || []) actions[a.action_type] = Number(a.value || 0);
  return {
    ...r, date: r.date_start, spend: Number(r.spend || 0), impressions: Number(r.impressions || 0),
    reach: Number(r.reach || 0), frequency: Number(r.frequency || 0), clicks: Number(r.clicks || 0),
    inline_link_clicks: Number(r.inline_link_clicks || 0), actions,
  };
}

/** One row per object and day, split further by any requested breakdowns. */
export async function insights(id, { start, end, level = "account", days = true, breakdowns } = {}) {
  const path = `${account(id)}/insights`;
  const levels = ["account", "campaign", "adset", "ad"];
  if (!levels.includes(level)) throw new CallError("Meta needs level account, campaign, adset or ad");
  const day = (d) => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
  if (!day(start) || !day(end) || start > end) throw new CallError("Meta needs start and end in YYYY-MM-DD order");
  const objects = levels.slice(0, levels.indexOf(level) + 1).map((l) => `${l}_id,${l}_name`).join(",");
  const params = {
    level, fields: `${objects},date_start,date_stop,spend,impressions,reach,frequency,clicks,inline_link_clicks,actions`,
    ...(days && { time_increment: 1 }), ...(breakdowns?.length && { breakdowns: Array.isArray(breakdowns) ? breakdowns.join(",") : breakdowns }),
  };
  const first = Date.parse(start), last = Date.parse(end), DAY = 86400000;
  if (level !== "ad" || last - first < 30 * DAY) {
    return (await all(path, { ...params, time_range: { since: start, until: end }, limit: 500 })).map(insight);
  }

  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const rows = [];
  for (let t = first; t <= last; t += 30 * DAY) {
    const time_range = { since: iso(t), until: iso(Math.min(last, t + 29 * DAY)) };
    for (const row of await report(path, { ...params, time_range })) rows.push(insight(row));
  }
  return rows;
}
