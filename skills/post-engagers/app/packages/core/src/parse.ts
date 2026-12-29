// @ts-nocheck
// Pure parsing helpers: provider answers → engager rows and flat person records. No I/O here.
// Field names follow the output notes of Monid's inspect for the AnyAPI LinkedIn endpoints.

// LinkedIn post URL → canonical post URL the scrapers accept. Accepts
// linkedin.com/posts/<slug>-activity-<id>-xxxx, feed/update/urn:li:activity:<id>,
// feed/update/urn:li:ugcPost:<id>, urn:li:share:<id>, or a bare 19-digit id.
export function parsePostUrl(input) {
  const s = String(input || "").trim();
  if (/^\d{16,22}$/.test(s)) return { postId: s, url: `https://www.linkedin.com/feed/update/urn:li:activity:${s}/` };
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
  let path;
  try { path = decodeURIComponent(u.pathname); } catch { return null; }
  let m = path.match(/urn:li:(activity|ugcPost|share):(\d{16,22})/);
  if (m) return { postId: m[2], url: `https://www.linkedin.com/feed/update/urn:li:${m[1]}:${m[2]}/` };
  m = path.match(/(?:activity|ugcPost|share)-(\d{16,22})/i);
  if (m) return { postId: m[1], url: `https://www.linkedin.com${u.pathname}` };
  return null;
}

const clean = (u) => String(u || "").split("?")[0].replace(/\/$/, "");

const isPerson = (url) => /linkedin\.com\/in\//.test(url); // company pages react and comment too; skip them

// Reactions → [{ urn, name, headline, profileUrl, reactionType }]
export function parseReactions(items) {
  const out = [];
  for (const it of items) {
    const a = it?.actor;
    const url = clean(a?.linkedinUrl);
    if (!a?.id || !isPerson(url)) continue;
    out.push({ urn: String(a.id), name: a.name || "", headline: a.position || "", profileUrl: url, reactionType: it.reactionType || "LIKE" });
  }
  return out;
}

// Comments → [{ urn, name, headline, profileUrl, comment, commentUrl }]. Replies are not in this answer.
export function parseComments(items) {
  const out = [];
  for (const it of items) {
    const a = it?.actor;
    const url = clean(a?.linkedinUrl);
    if (!a?.id || !isPerson(url)) continue;
    out.push({
      urn: String(a.id), name: a.name || "", headline: a.position || "", profileUrl: url,
      comment: String(it.commentary || "").slice(0, 2000), commentUrl: it.url || "",
    });
  }
  return out;
}

// Seniority + function from a job title. Rough rules; good enough to filter on.
export function seniorityOf(title) {
  const t = ` ${String(title || "").toLowerCase()} `;
  if (/\b(founder|co-founder|cofounder|owner|partner|proprietor)\b/.test(t)) return "Owner / Founder";
  if (/\b(ceo|cto|cfo|coo|cmo|cro|cpo|cio|ciso|chief|president)\b/.test(t)) return "C-Suite";
  if (/\b(vp|svp|evp|vice president)\b/.test(t)) return "VP";
  if (/\b(head of|director|gm|general manager)\b/.test(t)) return "Director";
  if (/\b(manager|lead|principal|supervisor)\b/.test(t)) return "Manager";
  if (/\b(intern|student|trainee)\b/.test(t)) return "Entry";
  if (t.trim()) return "Individual contributor";
  return "";
}

export function functionOf(title) {
  const t = String(title || "").toLowerCase();
  const rules = [
    ["Marketing", /market|growth|brand|seo|content|demand|social media|paid|ppc|communications|pr\b/],
    ["Sales", /sales|account exec|business development|bdr|sdr|revenue|partnership|account manager/],
    ["Engineering", /engineer|developer|software|devops|architect|cto|technical|data scien|machine learning|\bai\b/],
    ["Product", /product|ux|ui\b|design/],
    ["Operations", /operations|\bops\b|revops|supply|logistics|coo\b/],
    ["Recruiting / HR", /recruit|talent|people|hr\b|human resources/],
    ["Finance", /finance|accountant|cfo|controller|accounting|investor|venture|vc\b/],
    ["Founder / Executive", /founder|ceo|owner|president|chief/],
    ["Consulting", /consult|advisor|coach|freelanc|agency/],
  ];
  for (const [name, re] of rules) if (re.test(t)) return name;
  return "";
}

const hostOf = (site) => {
  const text = typeof site === "string" ? site : site?.url || site?.link || site?.website || "";
  try { return new URL(/^https?:/i.test(text) ? text : `https://${text}`).hostname.replace(/^www\./, ""); } catch { return ""; }
};
const nameOf = (x) => String((typeof x === "string" ? x : x?.name || x?.language) || "").trim();

// LinkedIn profile → flat person record (what the table and CSV show). `id` is the member id the app asked for.
export function flattenProfile(x) {
  const cur = x.currentPosition?.[0] || x.experience?.[0] || {};
  const title = cur.position || "";
  const span = (e) => [e.startDate, e.endDate].filter(Boolean).join(" – ");
  const place = typeof x.location === "string" ? x.location : "";
  return {
    urn: x.id,
    publicId: x.publicIdentifier || "",
    profileUrl: clean(x.url) || (x.publicIdentifier ? `https://www.linkedin.com/in/${x.publicIdentifier}` : ""),
    name: `${x.firstName || ""} ${x.lastName || ""}`.replace(/\s+/g, " ").trim(),
    firstName: String(x.firstName || "").trim(),
    lastName: String(x.lastName || "").trim(),
    headline: x.headline || "",
    title,
    company: cur.companyName || "",
    companyLinkedin: cur.companyLinkedinUrl || "",
    companyDomain: "", // filled from the work email once one is found
    companySite: (x.websites || []).map(hostOf).find(Boolean) || "",
    industry: nameOf(x.industry),
    seniority: seniorityOf(title),
    jobFunction: functionOf(title || x.headline),
    location: place || [x.city, x.state, x.country].filter(Boolean).join(", "),
    city: x.city || "",
    state: x.state || "",
    country: x.country || "",
    countryCode: x.countryCode || "",
    followers: x.followerCount ?? null,
    connections: x.connectionsCount ?? null,
    openToWork: !!x.openToWork,
    hiring: !!x.hiring,
    premium: !!x.premium,
    about: String(x.about || "").slice(0, 2000),
    experience: (x.experience || []).slice(0, 5).map((e) => `${e.position || ""} @ ${e.companyName || ""}${span(e) ? ` (${span(e)})` : ""}`).join("; "),
    education: (x.education || []).slice(0, 3).map((e) => [[e.degree, e.fieldOfStudy].filter(Boolean).join(", "), e.school].filter(Boolean).join(" @ ")).join("; "),
    skills: (x.skills || []).slice(0, 15).map(nameOf).filter(Boolean).join(", "),
    languages: (x.languages || []).map(nameOf).filter(Boolean).join(", "),
    photo: x.photo || "",
  };
}

// CSV, spreadsheet-safe: quotes every field, neutralises leading = + - @ (formula injection).
export function toCsv(rows, columns) {
  const esc = (v) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return "﻿" + [columns.map((c) => esc(c[0])).join(","), ...rows.map((r) => columns.map((c) => esc(c[1](r))).join(","))].join("\r\n") + "\r\n";
}
