// @ts-nocheck
// Ad library adapters. Each platform: find the brand, then page through its ads and return them in one normalized
// shape. Every list has backup sources. A backup's rows are first turned into ScrapeCreators' field names, so the
// normalizers and the saved raw row work the same whoever answered.
import { runFirst } from "@app/client";
import { lanes } from "./tools";

const day = 86400_000;
const iso = (v) => { if (v == null || v === "") return null; const d = typeof v === "number" ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v); return isNaN(d) ? null : d.toISOString(); };
const domainOf = (u) => { try { return new URL(/^https?:/i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, "").toLowerCase(); } catch { return null; } };
const isUrl = (u) => typeof u === "string" && /^https?:\/\//i.test(u);
const lower = (s) => (s ? String(s).toLowerCase() : null);
const daysBetween = (a, b) => (a && b ? Math.max(1, Math.round((new Date(b) - new Date(a)) / day) + 1) : null);

// ───────────────────────── routes ─────────────────────────
// Prices are per call (Monid, December 2026); the limit is a little above the listed price. A "not found" from one
// library source is not trusted: the next one is asked.

const limit = (usd) => usd * 1.15;
const sc = (endpoint, query, pick) => ({ provider: "scrapecreators", endpoint, query, maxCost: limit(0.00188), pick, weakMiss: true });
const everyinfra = (endpoint, body, usd, pick) => ({ provider: "everyinfra", endpoint, body, maxCost: limit(usd), pick, weakMiss: true });
const anyapi = (endpoint, body, usd, pick) => ({ provider: "anyapi", endpoint, body: { ...body, max_cost_usd: usd }, maxCost: usd, pick, weakMiss: true });
const dataforseo = (endpoint, body, usd, pick) => ({ provider: "dataforseo", endpoint, body, maxCost: limit(usd), pick, weakMiss: true, timeout: 180 });
const need = (rows, name) => { if (!Array.isArray(rows)) throw new Error(`no ${name} in the answer`); return rows; };
const items = (o) => { const r = Array.isArray(o) ? o[0] : o?.result?.[0] || o; if (!r || !("items" in r)) throw new Error("no items in the answer"); return r.items || []; };

/**
 * Read a paged list from the first source that works. `sources`: [{ page(cursor) → route }], and a route's pick gives
 * { ads, next, partial }. A cursor belongs to one source, so when a source fails halfway the next one starts at its own
 * first page and ads that are already here are skipped. `complete` is true only when the whole list was read: an empty
 * list counts when a second source also says so.
 */
export async function listPages(sources, { id, max, stop, key, budget }) {
  const rows = new Map();
  let usd = 0; let left = [...sources]; let empty = false;
  const ask = async (routes) => {
    try { const r = await runFirst(routes, { key, budget }); usd += r.usd; return r; } catch (e) { usd += e.usd || 0; throw e; }
  };
  const end = (complete) => ({ rows: [...rows.values()].slice(0, max), usd, complete: complete && rows.size <= max });
  while (left.length) {
    let r;
    try { r = await ask(left.map((s) => ({ ...s.page(null), source: s }))); } catch (e) {
      // Part of the list is better than none.
      if (rows.size || empty || e.providerStatus === 404) return end(false);
      throw Object.assign(e, { usd });
    }
    const { source } = r.route;
    left = left.filter((s) => s !== source);
    for (let n = 1; ; n++) {
      const { ads, next, partial } = r.output;
      for (const a of ads) if (!rows.has(id(a))) rows.set(id(a), a);
      if (!ads.length && !rows.size) {
        if (empty) return end(true);
        empty = true;
        break;
      }
      if (!next || !ads.length) return end(!partial);
      if (rows.size >= max || n >= 100 || (stop && (await stop(ads)))) return end(false);
      try { r = await ask([source.page(next)]); } catch (e) {
        if (e.fatal || e.code === "BUDGET") return end(false);
        break;
      }
    }
  }
  return end(false);
}

// ───────────────────────── brand lookup (Add brand dialog) ─────────────────────────

export async function findBrand(query, { budget } = {}) {
  const q = String(query || "").trim();
  const domain = /\.[a-z]{2,}$/i.test(q) ? domainOf(q) : null;
  const name = domain ? domain.split(".")[0] : q;
  let usd = 0;
  const look = async (routes, none) => {
    try { const r = await runFirst(routes, { budget }); usd += r.usd; return r.output; } catch (e) {
      usd += e.usd || 0;
      return e.providerStatus === 404 ? none : { ...none, error: e.message };
    }
  };
  const [fb, google, linkedin] = await Promise.all([
    look([
      sc("/facebook-ads/search-companies", { query: name }, (o) => ({ pages: need(o?.searchResults, "searchResults").map((p) => ({
        id: p.page_id, name: p.name, logo: p.image_uri, likes: p.likes, category: p.category, ig: p.ig_username, igFollowers: p.ig_followers, verified: p.verification === "BLUE_VERIFIED" })) })),
      anyapi("/facebook.search_companies", { query: name }, 0.0011, (o) => ({ pages: o?.found === false ? [] : need(o?.data?.companies, "companies").filter((p) => !p.pageDeleted).map((p) => ({
        id: p.pageId, name: p.name, logo: p.imageUrl, likes: p.likes, category: p.category, ig: p.igUsername, igFollowers: p.igFollowers, verified: /^(BLUE_)?VERIFIED$/i.test(p.verification) })) })),
    ], { pages: [] }),
    look([
      sc("/google-ads/search-advertisers", { query: name }, (o) => ({
        advertisers: need(o?.advertisers || (o?.websites && []), "advertisers").map((a) => ({ id: a.advertiser_id, name: a.name, region: a.region, ads: a.number_of_ads_estimate })),
        domains: (o.websites || []).map((w) => w.domain) })),
      dataforseo("/serp/google-ads-advertisers", { keyword: name, location_code: 2840 }, 0.0024, (o) => {
        const rows = items(o);
        return { advertisers: rows.filter((a) => a.advertiser_id).map((a) => ({ id: a.advertiser_id, name: a.title || a.name, region: a.location, ads: a.approx_ads_count })),
          domains: rows.flatMap((a) => [a.domain, ...(a.domains || [])]) };
      }),
    ], { advertisers: [], domains: [] }),
    look(linkedinSources({ linkedin_company: name }).map((s) => s.page(null)), { ads: [] }),
  ]);
  const li = new Map();
  for (const a of linkedin.ads || []) {
    const id = String(a.advertiserLinkedinPage || "").match(/company\/(\d+)/)?.[1] || a.advertiserId;
    if (!id) continue;
    const cur = li.get(id) || { id, name: a.advertiser, logo: a.advertiserLogo, ads: 0 };
    cur.ads++;
    li.set(id, cur);
  }
  return {
    query: q, domain, usd,
    facebook: fb.pages.slice(0, 8),
    google: { advertisers: google.advertisers.slice(0, 8), domains: [...new Set([domain, ...google.domains].filter(Boolean))].slice(0, 6) },
    linkedin: [...li.values()],
    errors: [fb.error, google.error, linkedin.error].filter(Boolean),
  };
}

// ───────────────────────── Facebook / Instagram (Meta Ad Library) ─────────────────────────

export function normalizeFacebook(r) {
  const s = r.snapshot || {};
  const media = [];
  for (const v of s.videos || []) media.push({ kind: "video", src: v.video_hd_url || v.video_sd_url, sd: v.video_sd_url, poster: v.video_preview_image_url });
  for (const i of s.images || []) media.push({ kind: "image", src: i.original_image_url || i.resized_image_url });
  for (const c of s.cards || []) {
    if (c.video_hd_url || c.video_sd_url) media.push({ kind: "video", src: c.video_hd_url || c.video_sd_url, sd: c.video_sd_url, poster: c.video_preview_image_url, title: c.title, body: c.body });
    else if (c.original_image_url || c.resized_image_url) media.push({ kind: "image", src: c.original_image_url || c.resized_image_url, title: c.title, body: c.body });
  }
  const fmt = lower(s.display_format);
  const card0 = (s.cards || [])[0] || {};
  const started = iso(r.start_date_string || r.start_date);
  const ended = iso(r.end_date_string || r.end_date);
  const body = s.body?.text && !/^\{\{.*\}\}$/.test(s.body.text.trim()) ? s.body.text : card0.body || s.body?.text || null;
  return {
    platform: "facebook",
    external_id: String(r.ad_archive_id),
    url: r.url || `https://www.facebook.com/ads/library/?id=${r.ad_archive_id}`,
    format: fmt === "dco" || fmt === "dpa" ? (media.some((m) => m.kind === "video") ? "video" : media.length > 1 ? "carousel" : "image")
      : fmt === "carousel" || (s.cards || []).length > 1 ? "carousel" : fmt === "video" ? "video" : fmt === "image" ? "image" : fmt || "image",
    is_active: !!r.is_active,
    started_at: started,
    ended_at: ended,
    days_running: daysBetween(started, r.is_active ? new Date().toISOString() : ended),
    headline: s.title && !/^\{\{/.test(s.title) ? s.title : card0.title || s.title || null,
    body,
    cta: s.cta_text || card0.cta_text || null,
    link_url: s.link_url || card0.link_url || null,
    landing_domain: domainOf(s.link_url || card0.link_url || s.caption || ""),
    placements: (r.publisher_platform || []).map(lower),
    impressions: r.impressions_with_index?.impressions_text || null,
    variants: r.collation_count || null,
    media: media.filter((m) => isUrl(m.src)).slice(0, 10),
    youtube_url: null,
    page_name: r.page_name || s.page_name,
    page_logo: s.page_profile_picture_url,
    raw: r,
  };
}

// Meta's own field names, from AnyAPI's.
function fromAnyapiMeta(a) {
  const cards = (a.creatives || []).map((c) => ({ title: c.title, body: c.body, cta_text: c.ctaText, link_url: c.linkUrl, original_image_url: c.image, video_hd_url: c.videoUrl, video_preview_image_url: c.videoUrl && c.image }));
  const media = cards.length > 1 && cards.some((c) => c.original_image_url || c.video_hd_url) ? [] : a.media || [];
  return {
    ad_archive_id: String(a.id), url: a.sourceUrl, is_active: a.active, start_date: a.startDate, end_date: a.endDate, publisher_platform: a.platforms, collation_count: a.adCount, page_name: a.pageName,
    snapshot: {
      title: a.title, body: { text: a.text }, caption: a.caption, cta_text: a.ctaText, link_url: a.linkUrl, display_format: a.displayFormat, page_profile_picture_url: a.pageProfilePicture, cards,
      videos: media.filter((m) => m.videoUrl).map((m) => ({ video_hd_url: m.videoUrl, video_preview_image_url: m.url })),
      images: media.filter((m) => !m.videoUrl).map((m) => ({ original_image_url: m.url })),
    },
  };
}

const facebookSources = (brand, max) => [
  // $0.00188 for 30 ads. Also gives a small copy of each video.
  { page: (cursor) => sc("/facebook-ads/company-ads", { pageId: brand.fb_page_id, status: "ACTIVE", trim: false, ...(cursor && { cursor }) }, (o) => ({ ads: need(o?.results, "results"), next: o.cursor })) },
  // $0.00077 a page.
  { page: (cursor) => anyapi("/facebook.company_ads", { pageId: brand.fb_page_id, status: "ACTIVE", ...(cursor && { cursor }) }, 0.0009, (o) => (o?.found === false ? { ads: [] } : { ads: need(o?.data?.ads, "ads").map(fromAnyapiMeta), next: o.data.nextCursor })) },
  // $0.00075 an ad, all in one slow run. It answers in Meta's own field names.
  { page: () => {
    const count = Math.max(10, max);
    return { provider: "apify", endpoint: "/curious_coder/facebook-ads-library-scraper", maxCost: limit(0.00075 * count), timeout: 330, weakMiss: true,
      body: { urls: [{ url: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&view_all_page_id=${brand.fb_page_id}` }], count, "scrapePageAds.activeStatus": "active" },
      pick: (o) => {
        const rows = need(o, "list");
        const ads = rows.filter((r) => r.ad_archive_id && r.snapshot);
        if (rows.length && !ads.length && !rows.some((r) => /ADS_NOT_FOUND/.test(JSON.stringify(r)))) throw new Error("no ads in the answer");
        return { ads, partial: ads.length >= count };
      } };
  } },
];

// Reads the whole list of running ads, or up to `max`.
export async function listFacebook(brand, { max, stop, key, budget }) {
  const r = await listPages(facebookSources(brand, max), { id: (a) => String(a.ad_archive_id), max, stop: stop && ((rows) => stop(rows.map(normalizeFacebook))), key, budget });
  return { ads: r.rows.map(normalizeFacebook), usd: r.usd, complete: r.complete };
}

// ───────────────────────── Google (Ads Transparency Center) ─────────────────────────

export function normalizeGoogle(item, detail) {
  const vars = (detail?.variations || []).filter((v) => v && Object.keys(v).length);
  const v = vars.find((x) => x.youtubeUrl) || vars.find((x) => x.headline) || vars[0] || {};
  const yt = vars.map((x) => x.youtubeUrl).find(Boolean) || null;
  const ytId = yt && (yt.match(/[?&]v=([\w-]{6,})/) || [])[1];
  const img = item.imageUrl || vars.map((x) => x.imageUrl || x.image).find(isUrl) || null;
  const media = [];
  if (ytId) media.push({ kind: "image", src: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`, youtube: yt });
  if (img) media.push({ kind: "image", src: img });
  const started = iso(detail?.firstShown || item.firstShown);
  const last = iso(detail?.lastShown || item.lastShown);
  const imp = detail?.overallImpressions;
  const placements = new Set();
  for (const r of detail?.regionStats || []) for (const p of r.platformImpressions || []) placements.add(lower(p.platform));
  const dest = v.destinationUrl || vars.map((x) => x.destinationUrl).find(Boolean) || null;
  return {
    platform: "google",
    external_id: String(item.creativeId),
    url: item.adUrl || detail?.url,
    format: lower(item.format || detail?.format) || "text",
    is_active: !!last && Date.now() - new Date(last) < 3 * day,
    started_at: started,
    ended_at: last,
    days_running: daysBetween(started, last),
    headline: v.headline || null,
    body: v.description || v.allText || null,
    cta: v.callToAction || null,
    link_url: dest,
    landing_domain: domainOf(dest || item.domain || ""),
    placements: [...placements],
    impressions: imp && (imp.min || imp.max) ? `${imp.min || 0}-${imp.max || "?"}` : null,
    variants: vars.length || null,
    media,
    youtube_url: yt,
    page_name: item.advertiserName,
    raw: { item, detail },
  };
}

const googleSources = (brand, max) => {
  const who = brand.google_advertiser_id || brand.google_domain;
  return [
    // $0.00188 a page.
    { page: (cursor) => sc("/google-ads/company-ads", { ...(brand.google_advertiser_id ? { advertiser_id: who } : { domain: who }), ...(cursor && { cursor }) }, (o) => ({ ads: need(o?.ads, "ads"), next: o.cursor })) },
    // $0.00068 for the newest 100, without further pages.
    { page: () => everyinfra("/google_ads_transparency/ads", { advertiser: who, limit: Math.min(100, max) }, 0.000681, (o) => {
      const ads = need(o?.results, "results").map((a) => ({ creativeId: a.ad_id, advertiserId: a.advertiser_id, advertiserName: a.advertiser_name, domain: a.domain, format: a.format, adUrl: a.url, imageUrl: a.image_url, firstShown: a.first_shown_at, lastShown: a.last_shown_at }));
      return { ads, partial: ads.length >= Math.min(100, max) };
    }) },
    // $0.0024 for every 40.
    { page: () => {
      const depth = Math.min(700, Math.max(40, max));
      return dataforseo("/serp/google-ads-search", { ...(brand.google_advertiser_id ? { advertiser_ids: [who] } : { target: who }), depth }, 0.0024 * Math.ceil(depth / 40), (o) => {
        const ads = items(o).filter((a) => a.creative_id).map((a) => ({ creativeId: a.creative_id, advertiserId: a.advertiser_id, advertiserName: a.title, format: a.format, adUrl: a.url, imageUrl: a.preview_image?.url, firstShown: a.first_shown, lastShown: a.last_shown }));
        return { ads, partial: ads.length >= depth };
      });
    } },
  ];
};

// Copy, YouTube link and impressions of one ad.
const googleDetail = (item) => [
  sc("/google-ads/ad", { url: item.adUrl }, (o) => { need(o?.variations, "variations"); return o; }),
  everyinfra("/google_ads_transparency/ad_detail", { ad_id: String(item.creativeId), with_content: true }, 0.001597, (o) => {
    const rows = Array.isArray(o?.results) ? o.results : [o];
    const a = rows[0];
    if (!a?.ad_id) throw new Error("no ad in the answer");
    const lines = [].concat(a.variants || rows);
    return { url: a.url, format: a.format, firstShown: a.first_shown_at, lastShown: a.last_shown_at, overallImpressions: { min: a.impression_count_min, max: a.impression_count_max },
      variations: lines.map((v) => ({ headline: v.title, description: v.text, destinationUrl: v.landing_url, imageUrl: v.image_url, ...(v.youtube_video_id && { youtubeUrl: `https://www.youtube.com/watch?v=${v.youtube_video_id}` }) })) };
  }),
  anyapi("/google_ads.ad_details", { url: item.adUrl }, 0.0013, (o) => {
    const d = o?.data;
    return { url: d?.url, format: d?.format, firstShown: d?.firstShown, lastShown: d?.lastShown, overallImpressions: { min: d?.impressionsMin, max: d?.impressionsMax },
      creativeRegions: (d?.regions || []).map((r) => ({ regionName: r.name })), variations: need(d?.variations, "variations") };
  }),
];

export async function listGoogle(brand, { max, stop, known, key, budget }) {
  const r = await listPages(googleSources(brand, max), { id: (a) => String(a.creativeId), max, stop: stop && ((rows) => stop(rows.map((a) => ({ external_id: String(a.creativeId) })))), key, budget });
  // Details only for ads we have not stored yet. Without them an ad keeps the fields of the list.
  let usd = r.usd;
  const ads = new Array(r.rows.length);
  await lanes(r.rows, 4, async (item, i) => {
    let detail = null;
    if (!known?.has(String(item.creativeId))) {
      try { const d = await runFirst(googleDetail(item), { key, budget }); detail = d.output; usd += d.usd; } catch (e) { usd += e.usd || 0; }
    }
    ads[i] = normalizeGoogle(item, detail);
  });
  return { ads, usd, complete: r.complete };
}

// ───────────────────────── LinkedIn (Ad Library) ─────────────────────────

export function normalizeLinkedin(a) {
  const media = [];
  const vids = (a.videoSources || []).filter((v) => isUrl(v.src)).sort((x, y) => (y.bitrate || 0) - (x.bitrate || 0));
  const video = vids[0]?.src || (isUrl(a.video) ? a.video : null);
  const poster = (a.thumbnailSources || [])[0] || null;
  if (video) media.push({ kind: "video", src: video, sd: vids[vids.length - 1]?.src || video, poster });
  else if (poster) media.push({ kind: "image", src: poster });
  for (const i of a.imageSources || []) if (isUrl(i)) media.push({ kind: "image", src: i });
  if (!a.imageSources?.length && isUrl(a.image) && !poster) media.push({ kind: "image", src: a.image });
  for (const c of a.carouselImages || []) { const u = typeof c === "string" ? c : c?.url || c?.src || c?.image; if (isUrl(u)) media.push({ kind: "image", src: u, title: c?.title }); }
  const started = iso(a.startDate);
  const ended = iso(a.endDate);
  // Without any date it is not known whether the ad still runs.
  const active = !started && !ended ? null : !ended || Date.now() - new Date(ended) < 3 * day;
  const t = String(a.adType || "").toLowerCase();
  const dest = a.destinationUrl || a.landingPage || null;
  return {
    platform: "linkedin",
    external_id: String(a.id),
    url: a.url,
    format: t.includes("video") ? "video" : t.includes("carousel") || (a.carouselImages || []).length > 1 ? "carousel" : t.includes("text") ? "text" : t.includes("message") || t.includes("conversation") ? "text" : "image",
    is_active: active,
    started_at: started,
    ended_at: ended,
    days_running: daysBetween(started, active ? new Date().toISOString() : ended),
    headline: a.headline || null,
    body: a.description || null,
    cta: a.cta || null,
    link_url: dest,
    landing_domain: domainOf(dest || ""),
    placements: ["linkedin"],
    impressions: a.totalImpressions || null,
    variants: null,
    media: media.slice(0, 10),
    youtube_url: null,
    page_name: a.advertiser,
    page_logo: a.advertiserLogo,
    poster: a.poster ? `${a.poster}${a.posterTitle ? ` · ${a.posterTitle}` : ""}` : null,
    raw: a,
  };
}

function linkedinSources(brand) {
  const by = brand.linkedin_company_id ? { companyId: brand.linkedin_company_id } : { company: brand.linkedin_company };
  const name = brand.linkedin_company || brand.name;
  return [
    // $0.00188 a page.
    { page: (cursor) => sc("/linkedin-ads/search", { ...by, ...(cursor && { paginationToken: cursor }) }, (o) => ({ ads: need(o?.ads, "ads"), next: o.isLastPage ? null : o.paginationToken })) },
    // $0.00107 a page.
    { page: (cursor) => anyapi("/linkedin.ads_search", { ...by, ...(cursor && { cursor }) }, 0.0012, (o) => (o?.found === false ? { ads: [] } : { ads: need(o?.data?.ads, "ads").filter((a) => a.id), next: o.data.nextCursor })) },
    // $0.00094 for 24 ads. It knows companies by name only, so a brand with an id keeps just that company's ads.
    ...(name ? [{ page: (cursor) => everyinfra("/linkedin/ads", { advertiser: name, ...(cursor && { page_token: cursor }) }, 0.000944, (o) => {
      const rows = need(o?.results, "results");
      const own = rows.filter((a) => !brand.linkedin_company_id || String(a.advertiser_id) === String(brand.linkedin_company_id));
      if (rows.length && !own.length) throw new Error(`these are the ads of another ${name}`);
      return { next: o.next_page_token, ads: own.map((a) => ({
        id: a.id, url: a.url, adType: a.ad_format_text || a.ad_format || a.creative_type, description: a.text, headline: a.headline, cta: a.cta_text, advertiser: a.advertiser_name, advertiserId: a.advertiser_id,
        advertiserLogo: a.advertiser_logo_url, imageSources: a.video_url ? [] : a.image_urls, video: a.video_url, thumbnailSources: a.video_url && a.thumbnail_url ? [a.thumbnail_url] : [],
        carouselImages: (a.carousel_items || []).map((c) => ({ url: c.image_url || c.url || c.image, title: c.title || c.headline })), destinationUrl: [].concat(a.links || []).map((l) => l?.url || l).find(isUrl) })) };
    }) }] : []),
  ];
}

export async function listLinkedin(brand, { max, stop, key, budget }) {
  const r = await listPages(linkedinSources(brand), { id: (a) => String(a.id), max, stop: stop && ((rows) => stop(rows.map(normalizeLinkedin))), key, budget });
  return { ads: r.rows.map(normalizeLinkedin), usd: r.usd, complete: r.complete };
}

export const PLATFORMS = {
  facebook: { ready: (b) => !!b.fb_page_id, list: listFacebook },
  google: { ready: (b) => !!(b.google_domain || b.google_advertiser_id), list: listGoogle },
  linkedin: { ready: (b) => !!(b.linkedin_company_id || b.linkedin_company), list: listLinkedin },
};
