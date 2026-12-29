// @ts-nocheck
// Email waterfall for profiled people: each provider in EMAIL_WATERFALL order (default
// anymailfinder → hunter → apollo) runs only for people still without an "ok" email. Every
// email found is checked with Hunter's verifier: "ok" ends the waterfall for that person,
// "catch_all" is kept as a fallback while later providers try, "invalid" is dropped.
import { createHash } from "node:crypto";
import { coreEnv } from "./config.ts";
import { tool, pool as lanes, TOOLS, WIDTH } from "./tools.ts";

export function emailWaterfall(): string[] {
  return String(coreEnv().EMAIL_WATERFALL || "anymailfinder,hunter,apollo")
    .split(",").map((s) => s.trim().toLowerCase()).filter((s) => s in STEPS);
}

// Link-in-bio and social hosts that show up in a profile's websites but are not the employer.
const NOT_COMPANY = /(^|\.)(linktr\.ee|taap\.it|bit\.ly|calendly\.com|cal\.com|medium\.com|substack\.com|github\.com|youtube\.com|youtu\.be|linkedin\.com|lnkd\.in|x\.com|twitter\.com|instagram\.com|facebook\.com|tiktok\.com|notion\.site|beacons\.ai|stan\.store|carrd\.co|wixsite\.com|wordpress\.com|blogspot\.com|gumroad\.com|hubspot\.com|google\.com|forms\.gle|bento\.me|link\.me|lu\.ma|eventbrite\.com|amazon\.com|apple\.com|spotify\.com)$/i;
const FREE = /@(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|aol|proton|protonmail|gmx|yandex|mail|zoho)\./i;
const RANK = { ok: 3, catch_all: 2, unknown: 1 };
const VERDICT = { valid: "ok", accept_all: "catch_all" }; // Hunter's words → the ones this app stores
const norm = (u) => String(u || "").toLowerCase().replace(/^https?:\/\/(www\.)?/, "").split("?")[0].replace(/\/$/, "");
const hash = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12);
const publicUrl = (d) => (/linkedin\.com\/in\/(?!ACoA)/i.test(d.profileUrl || "") ? d.profileUrl : "");

// The profile lists the person's websites, which can be a side project. Use one as the employer's domain only when
// it carries the employer's name; otherwise the finders get the company name.
export function companyDomain(d) {
  const site = String(d.companySite || "").toLowerCase();
  if (!site || NOT_COMPANY.test(site)) return "";
  const word = String(d.company || "").toLowerCase().split(/[^a-z0-9]+/).find((w) => w.length > 2 && w !== "the");
  return word && site.replace(/[^a-z0-9]/g, "").includes(word) ? site : "";
}

function employer(d) {
  const domain = companyDomain(d);
  return domain ? { domain } : null;
}

const STEPS = {
  async anymailfinder(d, key, spend) {
    const at = employer(d) || (d.company ? { company_name: d.company } : null);
    const body = d.firstName && d.lastName && at ? { first_name: d.firstName, last_name: d.lastName, ...at }
      : publicUrl(d) ? { linkedin_url: publicUrl(d) } : null;
    if (!body) return { skipped: "no company or name" };
    const r = await tool(TOOLS.anymailfinder, { body }, `${key}-${hash(body)}`, spend);
    return { email: r?.valid_email || null, status: r?.email_status };
  },
  async hunter(d, key, spend) {
    const at = employer(d) || (d.company?.length >= 3 ? { company: d.company } : null);
    if (!d.firstName || !d.lastName || !at) return { skipped: "no company or name" };
    const query = { first_name: d.firstName, last_name: d.lastName, ...at };
    const r = await tool(TOOLS.hunter, { query }, `${key}-${hash(query)}`, spend);
    return { email: r?.email || null, status: r?.verification?.status };
  },
  async apollo(d, key, spend) {
    const url = publicUrl(d);
    if (!url && !(d.firstName && d.lastName && d.company)) return { skipped: "no public URL, company or name" };
    const query = Object.fromEntries(Object.entries({
      linkedin_url: url, first_name: d.firstName, last_name: d.lastName, organization_name: d.company, ...employer(d),
    }).filter(([, v]) => v));
    const p = (await tool(TOOLS.apollo, { query }, `${key}-${hash(query)}`, spend))?.person;
    if (!p || (p.linkedin_url && url && norm(p.linkedin_url) !== norm(url))) return { email: null };
    const size = p.organization?.estimated_num_employees;
    return { email: p.email || null, status: p.email_status, companySize: size ? String(size) : "" };
  },
};

async function verify(email, key, spend) {
  const r = await tool(TOOLS.verify, { query: { email } }, key, spend);
  const status = String(r?.status || "unknown");
  return VERDICT[status] || status;
}

// people: [{ urn, data }] with data = flattenProfile() output. Adds the real cost to `spend`.
export async function enrichPeople(people, key, spend, onDone) {
  const all = people.map((p) => ({ urn: p.urn, d: p.data || {}, best: null, tried: {}, firmo: {} }));

  // A provider found an email: verify it and keep it if it beats what we have.
  const consider = async (s, email, source) => {
    email = String(email || "").trim().toLowerCase();
    if (!email.includes("@") || FREE.test(email) || s.best?.email === email) return;
    const v = await verify(email, `${key}-v-${email}`, spend);
    s.tried[source] = { ...s.tried[source], email, verify: v };
    if (v === "invalid" || v === "disposable") return;
    if (!s.best || (RANK[v] || 0) > (RANK[s.best.verify] || 0)) s.best = { email, source, verify: v };
  };

  for (const name of emailWaterfall()) {
    const open = all.filter((s) => s.best?.verify !== "ok");
    await lanes(open, WIDTH, async (s) => {
      const { companySize, ...found } = await STEPS[name](s.d, `${key}-${name}-${s.urn}`, spend);
      s.tried[name] = found;
      if (companySize) s.firmo = { companySize };
      if (found.email) await consider(s, found.email, name);
    });
  }

  for (const s of all) {
    await onDone(s.urn, { email: s.best?.email || "", source: s.best?.source || null, verify: s.best?.verify || null, firmo: s.firmo, tried: s.tried });
  }
}
