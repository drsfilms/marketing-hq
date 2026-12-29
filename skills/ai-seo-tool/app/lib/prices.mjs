// About what a run costs in US dollars. The page shows it before a run (build-ui.mjs puts this file into the page), and the
// job's spending limit comes from it. Prices are the first endpoint's; see shared/web/client/seo.js.
const labs = (rows) => 0.012 + 0.00012 * rows;    // DataForSEO keyword and ranking reports
const links = (rows) => 0.024 + 0.000036 * rows;  // DataForSEO backlink reports
const SEARCH = 0.00015;                           // one page of Google or Google Maps
const ranked = (limit) => Math.ceil(limit / 1000) * 0.012 + limit * 0.00012;
const barrier = links(10);

export function estimate(kind, i = {}) {
  const comps = (i.competitors || []).length;
  switch (kind) {
    case "setup": return labs(40) + 0.005;
    case "domain": return ranked(Math.min(i.limit || 1000, 10000)) + labs(1) + links(1) + 0.012 + labs(30) + labs(300);
    case "keywords": { const n = Math.min(i.limit || 300, 1000); return 2 * labs(n) + labs(Math.min(n, 300)) + 5 * SEARCH + labs(50); }
    case "serp": return labs(1) + (Math.ceil((i.depth || 10) / 10) + 1) * SEARCH + (i.barrier === false ? 0 : barrier);
    case "gap": { const per = Math.min(i.perDomain || 1000, 5000); return comps * ranked(per) + ranked(Math.max(per, 2000)) + (i.barrierTop ?? 10) * (labs(1) + 2 * SEARCH + barrier) + 0.01; }
    case "backlinks": return (comps + 1) * links(1);
    case "links": { const n = Math.min(i.limit || 1000, 5000); return links(1) * (1 + comps) + 2 * links(n) + 2 * links(300) + 2 * links(60); }
    case "linkgap": return (comps + (comps > 1 ? 1 : 0)) * links(Math.min(i.limit || 1000, 5000));
    case "mentions": return (i.platforms || ["google", "chat_gpt"]).length * (0.1 + 0.001 * Math.min(i.limit || 50, 500)) + 0.12 + 0.12;
    case "local": return ((i.size || 5) ** 2 + 1) * SEARCH;
    case "audit": return i.lighthouse === false ? 0 : 0.02;
    case "rank": return (i.keywords || 1) * Math.ceil((i.depth || 20) / 10) * SEARCH;
    case "ai": return (i.prompts || 1) * (i.answers || 0); // answers: dollars for one prompt on every chosen engine
    default: return 0;
  }
}

// Room for some backup endpoints, which are dearer. A job stops there and says so.
export const spendingLimit = (usd) => Math.ceil((usd * 2 + 0.25) * 100) / 100;
