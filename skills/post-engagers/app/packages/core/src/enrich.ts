// @ts-nocheck
// Email waterfall for profiled people, cheapest first: anymailfinder → datalegion → apollo → hunter. The next
// provider runs only while the search is open. Anymail Finder has already checked the address it returns, so that one
// is taken as it is. Everyone else's address is checked, and "invalid" is dropped. An address at the person's current
// employer ends the search when the check says "ok", or when the check cannot decide and the provider has confirmed the
// address itself. Anything else is kept as a fallback while later providers try.
//
// A provider that is down is skipped like one that finds nobody. Only when none of them answered is the person left
// unfinished, and the job stops.
import { createHash } from "node:crypto";
import { coreEnv } from "./config.ts";
import { tool, pool as lanes, STEPS as CALLS, WIDTH } from "./tools.ts";

export function emailWaterfall(): string[] {
  return String(coreEnv().EMAIL_WATERFALL || "anymailfinder,datalegion,apollo,hunter")
    .split(",").map((s) => s.trim().toLowerCase()).filter((s) => s in STEPS);
}

// Link-in-bio and social hosts that show up in a profile's websites but are not the employer.
const NOT_COMPANY = /(^|\.)(linktr\.ee|taap\.it|bit\.ly|calendly\.com|cal\.com|medium\.com|substack\.com|github\.com|youtube\.com|youtu\.be|linkedin\.com|lnkd\.in|x\.com|twitter\.com|instagram\.com|facebook\.com|tiktok\.com|notion\.site|beacons\.ai|stan\.store|carrd\.co|wixsite\.com|wordpress\.com|blogspot\.com|gumroad\.com|hubspot\.com|google\.com|forms\.gle|bento\.me|link\.me|lu\.ma|eventbrite\.com|amazon\.com|apple\.com|spotify\.com)$/i;
const FREE = /@(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|aol|proton|protonmail|gmx|yandex|mail|zoho)\./i;
const RANK = { ok: 3, catch_all: 2, unknown: 1 };
const CONFIRMED = new Set(["valid", "verified"]); // Anymail Finder's word, Apollo's word
const norm = (u) => String(u || "").toLowerCase().replace(/^https?:\/\/(www\.)?/, "").split("?")[0].replace(/\/$/, "");
const hash = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12);
// LinkedIn shortens some surnames to an initial ("Jane D."). No finder can build an address from that.
const hasName = (d) => Boolean(d.firstName && d.lastName) && !/^\p{L}\.?$/u.test(d.lastName);
// "Cloudflare" and "Cloudflare, Inc." are the same employer.
const first = (name) => String(name || "").toLowerCase().replace(/^the\s+/, "").split(/[^\p{L}\p{N}]+/u).find(Boolean);
export const sameCompany = (a, b) => Boolean(first(a)) && first(a) === first(b);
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
    const body = hasName(d) && at ? { first_name: d.firstName, last_name: d.lastName, ...at }
      : publicUrl(d) ? { linkedin_url: publicUrl(d) } : null;
    if (!body) return { skipped: "no company or name" };
    const r = await tool(CALLS.anymailfinder(body), `${key}-${hash(body)}`, spend);
    return { email: r?.valid_email || null, status: r?.email_status, company: r?.person_company_name, checked: "ok" };
  },
  async datalegion(d, key, spend) {
    if (!hasName(d) || !d.company) return { skipped: "no company or name" };
    const body = { first_name: d.firstName, last_name: d.lastName, company: d.company };
    const p = await tool(CALLS.datalegion(body), `${key}-${hash(body)}`, spend);
    const url = publicUrl(d);
    if (!p || (p.linkedin_url && url && norm(p.linkedin_url) !== norm(url))) return { email: null };
    return { email: p.work_email || null, status: p.work_email && "database", company: p.company_name };
  },
  // Only with a domain. Given a company name, Hunter guesses the domain and can pick another company's; it then builds
  // an address there that even passes the check.
  async hunter(d, key, spend, domain) {
    const at = employer(d)?.domain || domain;
    if (!hasName(d) || !at) return { skipped: "no domain or name" };
    const query = { first_name: d.firstName, last_name: d.lastName, domain: at };
    const r = await tool(CALLS.hunter(query), `${key}-${hash(query)}`, spend);
    return { email: r?.email || null, status: r?.verification?.status };
  },
  async apollo(d, key, spend) {
    const url = publicUrl(d);
    if (!url && !(d.firstName && d.lastName && d.company)) return { skipped: "no public URL, company or name" };
    const query = Object.fromEntries(Object.entries({
      linkedin_url: url, first_name: d.firstName, last_name: d.lastName, organization_name: d.company, ...employer(d),
    }).filter(([, v]) => v));
    const p = (await tool(CALLS.apollo(query), `${key}-${hash(query)}`, spend))?.person;
    if (!p || (p.linkedin_url && url && norm(p.linkedin_url) !== norm(url))) return { email: null };
    const org = p.organization || {};
    const current = !d.company || sameCompany(org.name, d.company);
    return {
      email: p.email || null, status: p.email_status, company: org.name,
      firmo: current ? { ...(org.estimated_num_employees && { companySize: String(org.estimated_num_employees) }), ...(org.primary_domain && { companyDomain: org.primary_domain }) } : {},
    };
  },
};

// people: [{ urn, data }] with data = flattenProfile() output. Adds the real cost to `spend`.
export async function enrichPeople(people, key, spend, onDone) {
  // A provider found an email: check it and keep it if it beats what we have.
  const consider = async (s, found, source) => {
    const email = String(found.email || "").trim().toLowerCase();
    if (!email.includes("@") || FREE.test(email) || s.best?.email === email) return;
    const v = found.checked || await tool(CALLS.verify(email), `${key}-v-${email}`, spend).catch((e) => {
      if (e.fatal) throw e;
      return "unknown"; // both checkers are down: keep the address, unverified
    });
    s.tried[source] = { ...s.tried[source], email, verify: v };
    if (v === "invalid" || v === "disposable") return;
    const elsewhere = Boolean(found.company && s.d.company && !sameCompany(found.company, s.d.company));
    const rank = (elsewhere ? 0 : 10) + (RANK[v] || 0);
    if (s.best && rank <= s.best.rank) return;
    s.best = { email, source, verify: v, rank, elsewhere };
    s.closed = !elsewhere && (v === "ok" || CONFIRMED.has(found.status));
  };

  const steps = emailWaterfall();
  await lanes(people, WIDTH, async (p) => {
    const s = { urn: p.urn, d: p.data || {}, best: null, closed: false, tried: {}, firmo: {} };
    let answered = !steps.length, failure;
    for (const name of steps) {
      if (s.closed) break;
      try {
        const { firmo, checked, ...found } = await STEPS[name](s.d, `${key}-${name}-${s.urn}`, spend, s.firmo.companyDomain);
        s.tried[name] = found;
        answered ||= !found.skipped;
        if (firmo) s.firmo = firmo;
        if (found.email) await consider(s, { ...found, checked }, name);
      } catch (e) {
        if (e.fatal) throw e;
        failure = e;
        s.tried[name] = { error: e.message };
      }
    }
    if (failure && !answered) throw failure;
    // The employer's domain: Apollo's, or that of a work email that belongs to the employer.
    if (!s.firmo.companyDomain && s.best && !s.best.elsewhere) s.firmo.companyDomain = s.best.email.split("@")[1];
    s.firmo.companyDomain ||= ""; // clears one from an earlier search
    await onDone(s.urn, { email: s.best?.email || "", source: s.best?.source || null, verify: s.best?.verify || null, firmo: s.firmo, tried: s.tried });
  });
}
