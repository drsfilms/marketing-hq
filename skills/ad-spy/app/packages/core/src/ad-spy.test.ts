// @ts-nocheck
// Offline tests: a fake Monid and AI Gateway behind fetch, in-memory PGlite (PGLITE_DIR=memory), local files
// (FILES_DIR). Run with `npm test`, which sets that env.
import assert from "node:assert/strict";
import http from "node:http";

// A tiny local file server stands in for the ad CDNs.
const down = new Set();
const cdn = http.createServer((req, res) => {
  if (down.has(req.url)) { res.writeHead(500); return res.end("down"); }
  if (req.url.endsWith("broken.png")) { res.writeHead(200, { "content-type": "text/html" }); return res.end("<p>no</p>"); }
  if (req.url.endsWith("shot.png")) { const b = Buffer.alloc(64); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(1280, 16); b.writeUInt32BE(4000, 20); res.writeHead(200, { "content-type": "image/png" }); return res.end(b); }
  if (req.url.endsWith(".mp4")) { res.writeHead(200, { "content-type": "video/mp4" }); return res.end(Buffer.alloc(2048, 1)); }
  res.writeHead(200, { "content-type": "image/jpeg" }); res.end(Buffer.alloc(512, 2));
}).listen(0);
await new Promise((r) => cdn.once("listening", r));
const C = `http://localhost:${cdn.address().port}`;

process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
const { forgetHealth, timing } = await import("@app/client");
timing.second = 0;
console.warn = () => {}; // failures below are made on purpose
const { q, one, pool } = await import("./db/sql");
const { migrate } = await import("./db/migrate");
const { normalizeFacebook, normalizeGoogle, normalizeLinkedin } = await import("./sources");
const { pullBrand } = await import("./pull");
const { drain } = await import("./analyze");

const fbAd = (id, fmt = "VIDEO") => ({
  ad_archive_id: id, is_active: true, start_date_string: "2026-10-01T07:00:00.000Z", end_date_string: "2026-11-08T08:00:00.000Z",
  publisher_platform: ["FACEBOOK", "INSTAGRAM"], collation_count: 3, page_name: "Acme",
  snapshot: { title: "Big headline", body: { text: "Body copy" }, cta_text: "Shop now", link_url: "https://acme.com/x", display_format: fmt,
    page_profile_picture_url: `${C}/logo.jpg`, cards: [],
    videos: fmt === "VIDEO" ? [{ video_hd_url: `${C}/${id}.mp4`, video_sd_url: `${C}/${id}-sd.mp4`, video_preview_image_url: `${C}/${id}.jpg` }] : [],
    images: fmt === "IMAGE" ? [{ original_image_url: `${C}/${id}.jpg` }] : [] },
});

let fbPages = [[fbAd("1"), fbAd("2", "IMAGE")]];
let googleCursor = null;
let toolCalls = [];
let modelCalls = [];
const offline = new Set(); // "provider/endpoint" or a model that is down
const notFound = { status: 404, body: { message: "not found" } };
let videoWatched = true;
const tools = {
  "scrapecreators /facebook-ads/company-ads": ({ query }) => { const i = query.cursor ? Number(query.cursor) : 0; return { results: fbPages[i] || [], cursor: fbPages[i + 1] ? String(i + 1) : null }; },
  "anyapi /facebook.company_ads": () => ({ found: true, data: { ads: anyapiAds, nextCursor: null } }),
  "scrapecreators /google-ads/company-ads": () => ({ ads: [{ creativeId: "CR1", format: "video", adUrl: "https://adstransparency.google.com/x", advertiserName: "Acme", firstShown: "2026-01-01T00:00:00Z", lastShown: new Date().toISOString() }], cursor: googleCursor }),
  "scrapecreators /google-ads/ad": () => ({ variations: [{ headline: "G headline", description: "G desc", youtubeUrl: "https://www.youtube.com/watch?v=abc123XYZ", destinationUrl: "https://acme.com" }], overallImpressions: { min: "1000", max: "2000" } }),
  "scrapecreators /linkedin-ads/search": () => ({ ads: [{ id: "L1", adType: "Single Image Ad", description: "LI body", imageSources: [`${C}/li.jpg`], url: "https://linkedin.com/ad-library/detail/L1", startDate: "2026-02-01T00:00:00Z", endDate: null }], isLastPage: true }),
  "litescrape /web/screenshot": () => ({ url: "https://acme.com", screenshot: { download_url: `${C}/broken.png` } }),
  "mrscraper /scrape/screenshot": () => ({ image: `${C}/shot.png` }),
  "litescrape /web/fetch": () => ({ target_status: 200, content: "# Acme\nBuy the thing", title: "Acme home" }),
};
let anyapiAds = [];
const USD = 0.0005;
const catalog = {
  transcript: "hello world", on_screen_text: "SALE", visual_description: "a person talks", summary: "s", hook: "hello",
  hook_type: "Question", angle: "a", offer: "none", cta: "Shop", creative_style: "UGC talking head", target_audience: "moms",
  emotions: ["joy"], pain_points: ["slow"], benefits: ["fast"], tags: ["Acme", "sale"], duration_seconds: 21, language: "English" };
let modelAnswer = null; // (text) → JSON, for the research tests
function answerOf(text) {
  if (modelAnswer) { const own = modelAnswer(text); if (own) return own; }
  if (text.includes("CRO and positioning strategist")) return { overview: "o", patterns: [{ title: "t", detail: "d", brands: ["Acme"] }], playbook: ["p"] };
  if (text.includes("conversion-rate expert")) {
    return { page_type: "Homepage", headline: "Buy the thing", primary_cta: "Start free",
      primary_cta_goal: "free trial", offer: "none", form: { present: false }, length: "long", score: 72, message_match: { score: 55, notes: "n" },
      sections: [{ type: "Hero", title: "x" }, { type: "weird", title: "y" }], summary: "s" };
  }
  return catalog;
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith(C)) return realFetch(url, init);
  const body = init?.body && JSON.parse(init.body);
  if (u.startsWith("https://api.monid.ai/")) {
    const id = `${body.provider} ${body.endpoint}`;
    toolCalls.push(id);
    const input = { body: body.input?.body || {}, query: body.input?.queryParams || {} };
    assert.ok(body.maxCost >= 0, "every call has a limit");
    let out = offline.has(id) || !tools[id] ? { status: 503, body: { message: "down" } } : tools[id](input);
    if (!out.body || !out.status) out = { status: 200, body: out };
    const ok = out.status === 200;
    return Response.json({ runId: `r${toolCalls.length}`, status: "COMPLETED", output: out.body, providerResponse: { httpStatus: out.status }, cost: { value: ok ? Math.min(USD, body.maxCost) : 0 } });
  }
  if (u.endsWith("/accounts/acc/ai/run")) {
    const parts = body.input.contents[0].parts;
    const text = parts.at(-1).text;
    modelCalls.push({ model: body.model, media: parts.slice(0, -1).map((p) => p.inlineData?.mimeType || p.fileData?.fileUri), text });
    if (!videoWatched || offline.has(body.model)) return Response.json({ errors: [{ message: "cannot read this video" }] }, { status: 400 });
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(answerOf(text)) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4000, candidatesTokenCount: 800 } });
  }
  if (u.includes("/ai/v1/chat/completions")) {
    const content = body.messages.at(-1).content;
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const text = parts.find((p) => p.type === "text").text;
    modelCalls.push({ model: body.model, media: parts.filter((p) => p.type === "image_url").map(() => "image"), text });
    return Response.json({ choices: [{ message: { content: JSON.stringify(answerOf(text)) }, finish_reason: "stop" }], usage: { prompt_tokens: 4000, completion_tokens: 800 } });
  }
  throw new Error(`unexpected request ${u}`);
};

await migrate();
const b = await one("INSERT INTO brands (name, fb_page_id, google_domain, linkedin_company_id, max_ads) VALUES ('Acme', '123', 'acme.com', '999', 50) RETURNING id");

// Normalizers
const n = normalizeFacebook(fbAd("9"));
assert.equal(n.format, "video"); assert.equal(n.media[0].kind, "video"); assert.deepEqual(n.placements, ["facebook", "instagram"]);
const g = normalizeGoogle({ creativeId: "C", format: "video", lastShown: new Date().toISOString() }, { variations: [{}, { youtubeUrl: "https://www.youtube.com/watch?v=k40dfSJUfhE", headline: "H" }] });
assert.equal(g.youtube_url, "https://www.youtube.com/watch?v=k40dfSJUfhE"); assert.equal(g.headline, "H"); assert.ok(g.is_active);
assert.equal(normalizeLinkedin({ id: "x", adType: "Video Ad", videoSources: [{ src: "https://v/1.mp4", bitrate: 1 }, { src: "https://v/2.mp4", bitrate: 9 }] }).media[0].src, "https://v/2.mp4");

// First pull: 2 FB + 1 Google + 1 LinkedIn, media stored, all queued.
let r = await pullBrand(b.id);
assert.equal(r.facebook.new, 2); assert.equal(r.google.new, 1); assert.equal(r.linkedin.new, 1);
const ads = await q("SELECT * FROM ads ORDER BY id");
assert.equal(ads.length, 4);
assert.ok(ads.every((a) => a.analysis_status === "queued"));
const v = ads.find((a) => a.external_id === "1");
assert.equal(v.media[0].kind, "video"); assert.ok(v.media[0].key.endsWith(".mp4")); assert.ok(v.media[0].poster);
assert.ok((await one("SELECT logo_key FROM brands WHERE id = $1", [b.id])).logo_key);

// Analysis fills typed columns; enums normalized; "none" offer dropped.
assert.equal(await drain({ lanes: 2 }), 4);
const a1 = await one("SELECT * FROM ads WHERE external_id = '1'");
assert.equal(a1.analysis_status, "done"); assert.equal(a1.hook_type, "question"); assert.equal(a1.creative_style, "ugc talking head");
assert.equal(a1.offer, null); assert.deepEqual(a1.tags, ["acme", "sale"]); assert.ok(Math.abs(a1.usd - 0.006) < 1e-9);
// Videos go to Gemini (the file, or the YouTube link), pictures to the cheapest model.
assert.deepEqual(modelCalls.map((c) => [c.model, c.media.join()]).sort(), [
  ["anthropic/claude-haiku-5.5", "image"], ["anthropic/claude-haiku-5.5", "image"],
  ["google/gemini-3.8-flash", "https://www.youtube.com/watch?v=abc123XYZ"], ["google/gemini-3.8-flash", "video/mp4"],
]);

// Second pull: ad 2 stopped, ad 3 is new → ad 2 inactive, only ad 3 fetched as new.
fbPages = [[fbAd("1"), fbAd("3", "IMAGE")]];
toolCalls = [];
r = await pullBrand(b.id);
assert.equal(r.facebook.new, 1);
assert.equal((await one("SELECT is_active FROM ads WHERE external_id = '2'")).is_active, false);
assert.equal(toolCalls.filter((t) => t.endsWith("/google-ads/ad")).length, 0, "known Google ads are not re-fetched");

// Read-only transactions (the `sql` CLI command uses one) reject writes.
const { withTx } = await import("./db/sql");
await assert.rejects(withTx(async (c) => { await c.query("SET TRANSACTION READ ONLY"); await c.query("DELETE FROM ads"); }));
assert.equal((await q("SELECT count(*)::int n FROM ads"))[0].n, 5);

const { handleApi } = await import("./api");
const sql = async (text) => { const res = await handleApi("POST", new URL("http://x/api/sql"), { sql: text }); return [res.status, await res.json()]; };
assert.deepEqual(await sql("select count(*)::int n from ads;"), [200, { rows: [{ n: 5 }] }]);
assert.equal((await sql("delete from ads"))[0], 400);
assert.equal((await sql("with x as (delete from ads returning id) select * from x"))[0], 400);
assert.equal((await q("SELECT count(*)::int n FROM ads"))[0].n, 5);

// Agent prompt points at the sql command and names the gap tables.
const { agentPrompt } = await import("./prompt");
assert.ok(agentPrompt("https://x").includes("cli.mjs sql") && agentPrompt("https://x").includes("https://x/api/sql") && agentPrompt("https://x").includes("voice_tags"));

// API: state, ads and gaps answer as JSON.
const st = await (await handleApi("GET", new URL("http://x/api/state"), {})).json();
assert.equal(st.brands.length, 1); assert.equal(st.totals.ads, 5);
assert.ok(st.totals.usd > 0 && st.spending.usd > 0 && st.spending.limit === 5 && !st.spending.over);
assert.deepEqual(await (await handleApi("GET", new URL("http://x/api/busy"), {})).json(), { busy: false });
const apiAds = await (await handleApi("GET", new URL("http://x/api/ads?platform=facebook"), {})).json();
assert.equal(apiAds.total, 3); assert.ok(apiAds.ads[0].thumb.url.startsWith("/m/ads/facebook/"));
const media = await handleApi("GET", new URL(`http://x${apiAds.ads.find((a) => a.thumb.kind === "image").thumb.url}`), {});
assert.equal(media.status, 200);
assert.equal(media.headers.get("cache-control"), "public, max-age=31536000, immutable");
const vid = apiAds.ads.find((a) => a.thumb.kind === "video").thumb.url;
const part = await handleApi("GET", new URL(`http://x${vid}`), {}, { range: "bytes=0-99" });
assert.equal(part.status, 206); assert.equal((await part.arrayBuffer()).byteLength, 100); assert.match(part.headers.get("content-range"), /^bytes 0-99\//);
for (const bad of ["ads/none.jpg", "out/result.json", "ads/../../x"]) assert.equal((await handleApi("GET", new URL(`http://x/m/${encodeURIComponent(bad)}`), {})).status, 404);
// Before thumbnails exist the card falls back to the original image / video poster.
assert.ok(apiAds.ads.every((a) => !a.thumb || a.thumb.src), "every card has something to show");

// Thumbnails (needs ffmpeg; the fake CDN serves junk bytes, so pull-time thumbs fail quietly).
{
  const { hasFfmpeg, makeThumb, jpegSize, imageSize, get, put, stills, shrink } = await import("./storage");
  const { backfillThumbs } = await import("./pull");
  const { spawnSync } = await import("node:child_process");
  if (await hasFfmpeg()) {
    const img = spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=1200x800", "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-"]).stdout;
    assert.deepEqual(jpegSize(img), { w: 1200, h: 800 });
    const t = await makeThumb(img, "ads/test/x");
    assert.deepEqual(t, { key: "ads/test/x-t.jpg", w: 480, h: 320 });
    const vid = spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=320x568:d=3", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "-"], { maxBuffer: 1e8 }).stdout;
    assert.deepEqual(await makeThumb(vid, "ads/test/v", { video: true }), { key: "ads/test/v-t.jpg", w: 320, h: 568 });
    assert.equal((await stills(vid)).length, 6);
    assert.deepEqual(await stills(Buffer.from("no video")), []);
    assert.deepEqual(imageSize(await shrink(img, 600)), { w: 600, h: 400 });
    assert.equal(await makeThumb(Buffer.from("not an image"), "ads/test/bad"), null);

    // Backfill: give one stored image real bytes; it gets a thumb, the junk files fail quietly.
    const imgAd = await one("SELECT id, media FROM ads WHERE media->0->>'kind' = 'image' ORDER BY id LIMIT 1");
    await put(imgAd.media[0].key, img);
    assert.equal((await get(imgAd.media[0].key)).length, img.length);
    const bf = await backfillThumbs({});
    assert.ok(bf.made >= 1 && bf.failed >= 1, JSON.stringify(bf));
    const card = (await (await handleApi("GET", new URL(`http://x/api/ads?ids=${imgAd.id}`), {})).json()).ads[0];
    assert.ok(card.thumb.src.endsWith("-t.jpg")); assert.equal(card.thumb.w, 480); assert.equal(card.thumb.h, 320);
    const tm = await handleApi("GET", new URL(`http://x${card.thumb.src}`), {});
    assert.equal(tm.status, 200); assert.equal(tm.headers.get("content-type"), "image/jpeg");
    assert.equal((await backfillThumbs({})).made, 0, "a second backfill only retries files that failed");
  } else console.log("skip thumbnail tests: no ffmpeg");
}


// Gap scoring: loud + uncovered beats loud + covered; quiet + covered is "crowded".
const { score, matrix } = await import("./gaps");
const sc = score([{ weight: 10, strength: 0 }, { weight: 10, strength: 10 }, { weight: 1, strength: 8 }]);
assert.equal(sc[0].gap, 1); assert.equal(sc[1].gap, 0); assert.ok(sc[2].crowded);

// Matrix query over a tiny market: 2 personas × 2 themes, voices in cell A, an ad in cell B.
const mk = await one("INSERT INTO markets (url, status, stage) VALUES ('https://acme.com', 'done', 'done') RETURNING id");
const p1 = await one("INSERT INTO personas (market_id, name, position) VALUES ($1, 'Busy mom', 0) RETURNING id", [mk.id]);
const p2 = await one("INSERT INTO personas (market_id, name, position) VALUES ($1, 'Gym bro', 1) RETURNING id", [mk.id]);
const t1 = await one("INSERT INTO themes (market_id, kind, name, position) VALUES ($1, 'pain', 'No time', 0) RETURNING id", [mk.id]);
const t2 = await one("INSERT INTO themes (market_id, kind, name, position) VALUES ($1, 'outcome', 'Look good', 1) RETURNING id", [mk.id]);
for (let i = 0; i < 3; i++) {
  const v = await one("INSERT INTO voices (market_id, source, text, hash) VALUES ($1, 'reddit', $2, $3) RETURNING id", [mk.id, `I never have time ${i}`, `h${i}`]);
  await pool.query("INSERT INTO voice_tags (voice_id, persona_id, theme_id, intensity, quote) VALUES ($1,$2,$3,2,'never have time')", [v.id, p1.id, t1.id]);
}
const anyAd = await one("SELECT id FROM ads LIMIT 1");
await pool.query("INSERT INTO ad_tags (market_id, ad_id, persona_id, theme_id, strength) VALUES ($1,$2,$3,$4,3)", [mk.id, anyAd.id, p2.id, t2.id]);
const mx = await matrix(mk.id);
assert.equal(mx.cells.length, 4);
assert.equal(mx.gaps[0].p, p1.id); assert.equal(mx.gaps[0].t, t1.id); assert.equal(mx.gaps[0].voices, 3); assert.equal(mx.gaps[0].ads, 0);
assert.equal(mx.gaps[0].quote.quote, "never have time");
assert.equal(mx.cells.find((c) => c.p === p2.id && c.t === t2.id).ads, 1);

// The active-ad count must not overwrite the brand's pause flag.
await pool.query("UPDATE brands SET active = false WHERE id = $1", [b.id]);
const paused = await (await handleApi("GET", new URL("http://x/api/state"), {})).json();
assert.equal(paused.brands[0].active, false);
assert.ok(paused.brands[0].activeAds > 0);
await pool.query("UPDATE brands SET active = true WHERE id = $1", [b.id]);

// An incomplete Google list must not expire ads on a later page.
await pool.query("INSERT INTO ads (brand_id, platform, external_id, is_active, ended_at, media, analysis_status) VALUES ($1, 'google', 'LATER', true, now() - interval '10 days', '[]', 'done')", [b.id]);
googleCursor = "next";
await pullBrand(b.id);
assert.equal((await one("SELECT is_active FROM ads WHERE external_id = 'LATER'")).is_active, true);
googleCursor = null;

// One source that lists nothing is not believed: a second one is asked, and it still has ad 1.
fbPages = [[]];
anyapiAds = [{ id: "1", active: true, startDate: 1790000000, platforms: ["facebook"], text: "Body copy", media: [{ type: "photo", url: `${C}/1.jpg` }] }];
await pullBrand(b.id);
assert.equal((await one("SELECT is_active FROM ads WHERE external_id = '1'")).is_active, true);
anyapiAds = [];

// No source that answers says nothing about the ads.
offline.add("anyapi /facebook.company_ads");
await pullBrand(b.id);
assert.equal((await one("SELECT is_active FROM ads WHERE external_id = '1'")).is_active, true);
offline.clear(); forgetHealth();

// A complete Meta pull that lists nothing marks every stored Meta ad inactive.
fbPages = [[]];
await pullBrand(b.id);
for (const id of ["1", "2", "3"]) assert.equal((await one("SELECT is_active FROM ads WHERE external_id = $1", [id])).is_active, false);

// A creative whose files fail to download is saved, then the next pull stores the files.
down.add("/miss.mp4");
down.add("/miss-sd.mp4");
fbPages = [[fbAd("miss")]];
await pullBrand(b.id);
assert.deepEqual((await one("SELECT media FROM ads WHERE external_id = 'miss'")).media, []);
down.clear();
await pullBrand(b.id);
assert.ok((await one("SELECT media FROM ads WHERE external_id = 'miss'")).media.length > 0);
assert.equal((await one("SELECT raw->>'_media_incomplete' incomplete FROM ads WHERE external_id = 'miss'")).incomplete, null);

// A fresh heartbeat cannot be claimed twice. An explicit rerun can take it.
const { claimMarket } = await import("./research");
const market = await one("INSERT INTO markets (url) VALUES ('https://acme.com') RETURNING id");
assert.equal(await claimMarket(market.id), true);
assert.equal(await claimMarket(market.id), false);
assert.equal(await claimMarket(market.id, { force: true }), true);

// Two mappers cannot both claim the same ad.
const ad = await one("SELECT id FROM ads LIMIT 1");
const first = await one(
  "INSERT INTO ad_mapped (market_id, ad_id, pending) VALUES ($1, $2, true) ON CONFLICT (market_id, ad_id) DO NOTHING RETURNING ad_id",
  [market.id, ad.id]);
const second = await one(
  "INSERT INTO ad_mapped (market_id, ad_id, pending) VALUES ($1, $2, true) ON CONFLICT (market_id, ad_id) DO NOTHING RETURNING ad_id",
  [market.id, ad.id]);
assert.equal(Number(first.ad_id), Number(ad.id));
assert.equal(second, null);

// An older Google row with empty media and no incomplete flag is still retried from the saved detail.
await pool.query(
  `INSERT INTO ads (brand_id, platform, external_id, is_active, media, raw, analysis_status)
   VALUES ($1, 'google', 'HIDDEN', true, '[]', $2, 'done')`,
  [b.id, JSON.stringify({ item: { creativeId: "HIDDEN", adUrl: "https://adstransparency.google.com/hidden" }, detail: { variations: [{ imageUrl: `${C}/hidden.jpg` }] } })]);
toolCalls = [];
await pullBrand(b.id);
const hidden = await one("SELECT media, raw->>'_media_incomplete' incomplete FROM ads WHERE external_id = 'HIDDEN'");
assert.ok(hidden.media.length > 0, "unseen google creative is retried from saved detail");
assert.equal(hidden.incomplete, null);
assert.equal(toolCalls.filter((t) => t.endsWith("/google-ads/ad")).length, 0);

// An unseen row that already has one of two files, and no incomplete flag, still gets the rest.
await pool.query(
  `INSERT INTO ads (brand_id, platform, external_id, is_active, media, raw, analysis_status)
   VALUES ($1, 'facebook', 'PARTIAL', true, $2, $3, 'done')`,
  [b.id,
    JSON.stringify([{ kind: "image", key: "ads/facebook/PARTIAL/0.jpg", type: "image/jpeg", bytes: 10 }]),
    JSON.stringify({ ad_archive_id: "PARTIAL", snapshot: { images: [{ original_image_url: `${C}/partial-a.jpg` }, { original_image_url: `${C}/partial-b.jpg` }] } })]);
await pullBrand(b.id);
const partial = await one("SELECT media FROM ads WHERE external_id = 'PARTIAL'");
assert.equal(partial.media.length, 2, "unseen partial creative is filled from saved snapshot");

// A legacy LinkedIn row stores the file on video/image, not videoSources/imageSources.
await pool.query(
  `INSERT INTO ads (brand_id, platform, external_id, is_active, media, raw, analysis_status)
   VALUES ($1, 'linkedin', 'LI-PARTIAL', true, $2, $3, 'done')`,
  [b.id,
    JSON.stringify([{ kind: "video", key: "ads/linkedin/LI-PARTIAL/0.mp4", type: "video/mp4", bytes: 10 }]),
    JSON.stringify({ id: "LI-PARTIAL", video: `${C}/li-partial.mp4`, image: `${C}/li-partial.jpg` })]);
await pullBrand(b.id);
const liPartial = await one("SELECT media FROM ads WHERE external_id = 'LI-PARTIAL'");
assert.equal(liPartial.media.length, 2, "unseen partial linkedin creative is filled from video and image");

// New ads are saved even when many old downloads are waiting, and only four of those are retried.
fbPages = [[fbAd("NEW1")]];
for (let i = 0; i < 6; i++) {
  down.add(`/dead-${i}.jpg`);
  await pool.query(
    `INSERT INTO ads (brand_id, platform, external_id, is_active, media, raw, analysis_status)
     VALUES ($1, 'facebook', $2, true, '[]', $3, 'done')`,
    [b.id, `DEAD-${i}`, JSON.stringify({ ad_archive_id: `DEAD-${i}`, snapshot: { images: [{ original_image_url: `${C}/dead-${i}.jpg` }] } })]);
}
await pullBrand(b.id);
assert.ok(await one("SELECT id FROM ads WHERE external_id = 'NEW1'"), "a new ad is saved before old retries finish");
const retried = await q("SELECT external_id FROM ads WHERE external_id LIKE 'DEAD-%' AND raw->>'_media_retry_at' IS NOT NULL ORDER BY external_id");
assert.deepEqual(retried.map((r) => r.external_id), ["DEAD-0", "DEAD-1", "DEAD-2", "DEAD-3"]);

// Landing pages: URL normalization, ads → pages sync, analysis, report, API.
const L = await import("./landing");
assert.equal(L.normalizeUrl("https://www.Acme.com/x/?utm_source=li&trk=abc&plan=pro#top"), "https://www.acme.com/x?plan=pro");
assert.equal(L.normalizeUrl("www.sumologic.com/log-analytics/observability"), "https://www.sumologic.com/log-analytics/observability");
assert.equal(L.normalizeUrl("http://Acme.com:8080/x/"), "http://acme.com:8080/x", "scheme, host and port stay as the ad has them");
assert.equal(L.normalizeUrl("https://l.facebook.com/l.php?u=https%3A%2F%2Facme.com%2F%3Ffbclid%3D1"), "https://acme.com/");
assert.equal(L.normalizeUrl("https://www.linkedin.com/company/acme"), null);
assert.equal(L.normalizeUrl("https://tryatria.com/?nb_placement=%7B%7Bplacement%7D%7D&nbt=nb%3Afb&x={{ad.id}}"), "https://tryatria.com/");
assert.equal(L.normalizeUrl("Shop now"), null);
assert.equal(await L.syncPages(), 2, "acme.com/x and acme.com (Google) become two pages");
assert.equal(await L.syncPages(), 0, "sync is idempotent");
const dup = await one("INSERT INTO landing_pages (brand_id, url) VALUES ($1, 'https://acme.com/x?nbt=1') RETURNING id", [b.id]);
await pool.query("UPDATE ads SET landing_page_id = $1 WHERE external_id = '1'", [dup.id]);
await L.syncPages();
assert.equal(await one("SELECT id FROM landing_pages WHERE id = $1", [dup.id]), null, "duplicate under old normalization is merged");
const linked = await one("SELECT count(*)::int n FROM ads WHERE landing_page_id IS NOT NULL");
const withLink = await one("SELECT count(*)::int n FROM ads WHERE link_url IS NOT NULL AND link_url <> ''");
assert.equal(linked.n, withLink.n, "every ad with a web link points at a landing page");
await pool.query("UPDATE landing_pages SET status = 'running', heartbeat_at = now() WHERE url = 'https://acme.com/'");
assert.equal((await L.requeuePages("url = $1", ["https://acme.com/"])).length, 0, "a running page is not queued a second time");
await pool.query("UPDATE landing_pages SET status = 'queued' WHERE url = 'https://acme.com/'");
assert.equal((toolCalls = [], modelCalls = [], await L.drainPages({ limit: 1 })), 1, "four lanes still stop at the limit");
assert.equal(await L.drainPages(), 1);
const lp = await one("SELECT * FROM landing_pages WHERE url = 'https://acme.com/x'");
assert.equal(lp.status, "done"); assert.equal(lp.page_type, "homepage"); assert.equal(lp.score, 72); assert.equal(lp.message_match, 55);
assert.equal(lp.offer, null); assert.equal(lp.shot_height, 4000); assert.ok(lp.screenshot_key.startsWith("pages/")); assert.equal(lp.title, "Acme home");
assert.deepEqual(lp.analysis.sections.map((x) => x.type), ["hero", "other"]);
assert.ok(lp.usd > 0.006, "screenshots, text and the model are counted");
assert.ok(toolCalls.includes("litescrape /web/screenshot") && toolCalls.includes("mrscraper /scrape/screenshot"), "a file that is no picture sends us to the next provider");
assert.deepEqual(modelCalls.map((c) => [c.model, c.media.join()]), Array(2).fill(["google/gemini-3.8-flash", "image/png"]));
await L.writeReport();
const rep = await one("SELECT * FROM lp_reports ORDER BY id DESC LIMIT 1");
assert.equal(rep.status, "done"); assert.equal(rep.pages, 2); assert.equal(rep.content.overview, "o");
assert.deepEqual(L.cleanReport({ overview: "x", patterns: "not a list", standouts: [null, { brand: "A", why: "w" }], playbook: ["p", 3] }),
  { overview: "x", patterns: [], standouts: [{ brand: "A", url: "", why: "w" }], by_brand: [], white_space: [], playbook: ["p", "3"] });
const stuck = await one("INSERT INTO lp_reports (status, created_at) VALUES ('running', now() - interval '1 hour') RETURNING id");
await L.failStaleReports();
assert.equal((await one("SELECT status FROM lp_reports WHERE id = $1", [stuck.id])).status, "error", "a report cut off by a restart is marked failed");
await pool.query("DELETE FROM lp_reports WHERE id = $1", [stuck.id]);
const ov = await (await handleApi("GET", new URL("http://x/api/pages"), {})).json();
assert.equal(ov.stats.done, 2); assert.equal(ov.report.status, "done"); assert.equal(ov.pages[0].brand, "Acme");
assert.equal(ov.stats.goals[0].k, "free trial");
const shotRes = await handleApi("GET", new URL(`http://x${ov.pages[0].shot}`), {});
assert.equal(shotRes.status, 200);
const pd = await (await handleApi("GET", new URL(`http://x/api/pages/${lp.id}`), {})).json();
const pageAdsRes = await (await handleApi("GET", new URL(`http://x/api/ads?landing=${lp.id}&limit=1`), {})).json();
assert.ok(pd.adCount >= 1 && pd.analysis.headline === "Buy the thing");
assert.equal(pageAdsRes.total, pd.adCount, "the drawer can page through every linked ad");
const adWithPage = await (await handleApi("GET", new URL(`http://x/api/ads/${pageAdsRes.ads[0].id}`), {})).json();
assert.equal(adWithPage.landingPageId, lp.id);

// ───────────── fallback, limits, research ─────────────
const S = await import("./sources");
const { Budget } = await import("@app/client");
const page = (provider, pages) => ({ page: (cursor) => ({ provider, endpoint: "/list", query: { cursor }, maxCost: 0.01, weakMiss: true, pick: (o) => o }), pages });
const lists = async (spec, opts = {}) => {
  toolCalls = []; forgetHealth();
  const sources = Object.entries(spec).map(([name, pages]) => {
    tools[`${name} /list`] = ({ query }) => { const x = pages[query.cursor || 0]; return x === undefined ? { status: 503, body: { message: "down" } } : x; };
    return page(name);
  });
  const r = await S.listPages(sources, { id: (a) => a.id, max: 50, key: "t", budget: new Budget(1), ...opts });
  return [r.rows.map((a) => a.id).join(""), r.complete, toolCalls.length];
};
const pg = (ids, next) => ({ ads: [...ids].map((id) => ({ id })), next });
assert.deepEqual(await lists({ one: [pg("ab", 1), pg("c")] }), ["abc", true, 2]);
assert.deepEqual((await lists({ one: [pg("ab", 1)], two: [pg("ab", 1), pg("cd")] })).slice(0, 2), ["abcd", true], "the second source starts over and adds what is missing");
assert.deepEqual((await lists({ one: [pg("ab", 1)] })).slice(0, 2), ["ab", false], "half a list is kept but not complete");
assert.deepEqual((await lists({ one: [pg("")], two: [pg("")] })).slice(0, 2), ["", true]);
assert.deepEqual((await lists({ one: [pg("")], two: [notFound] })).slice(0, 2), ["", false]);
assert.deepEqual((await lists({ one: [notFound], two: [notFound] })).slice(0, 2), ["", false]);
assert.deepEqual((await lists({ one: [pg("ab", 1), pg("cd")] }, { max: 3 })).slice(0, 2), ["abc", false]);
assert.deepEqual(await lists({ one: [pg("ab", 1), pg("cd")] }, { stop: async (ads) => ads.length > 0 }), ["ab", false, 1]);
assert.deepEqual((await lists({ one: [pg("ab", 1), pg("cd")] }, { budget: new Budget(0.0104) })).slice(0, 2), ["ab", false], "the limit ends the list");
await assert.rejects(lists({ one: [] }));

// Every backup's rows come out as the same normalized ad.
forgetHealth();
const acme = { name: "Acme", fb_page_id: "1", google_domain: "acme.com", linkedin_company_id: "999", linkedin_company: "Acme" };
const only = async (list, id, answer) => {
  for (const k of Object.keys(tools)) if (!k.endsWith("/google-ads/ad")) offline.add(k);
  offline.delete(id); tools[id] = () => answer; forgetHealth();
  const r = await list(acme, { max: 50, key: "t", budget: new Budget(1) });
  offline.clear();
  return r.ads[0];
};
const meta = await only(S.listFacebook, "anyapi /facebook.company_ads", { found: true, data: { ads: [{ id: "77", active: true, startDate: 1790000000, title: "T", text: "B", ctaText: "Shop", linkUrl: "https://acme.com/a", pageName: "Acme", platforms: ["FACEBOOK"], adCount: 2, displayFormat: "VIDEO", media: [{ type: "video", url: "https://c/p.jpg", videoUrl: "https://c/v.mp4" }] }] } });
assert.deepEqual([meta.external_id, meta.format, meta.headline, meta.body, meta.cta, meta.landing_domain, meta.media[0].src, meta.media[0].poster, meta.variants, meta.is_active], ["77", "video", "T", "B", "Shop", "acme.com", "https://c/v.mp4", "https://c/p.jpg", 2, true]);
const metaActor = await only(S.listFacebook, "apify /curious_coder/facebook-ads-library-scraper", [{ ...fbAd("78"), start_date: 1790000000 }]);
assert.deepEqual([metaActor.external_id, metaActor.format, metaActor.headline], ["78", "video", "Big headline"]);
const goog = await only(S.listGoogle, "everyinfra /google_ads_transparency/ads", { results: [{ ad_id: "CR9", advertiser_name: "Acme", domain: "acme.com", format: "image", url: "https://adstransparency.google.com/9", image_url: "https://c/9.jpg", first_shown_at: "2026-01-01", last_shown_at: new Date().toISOString() }] });
assert.deepEqual([goog.external_id, goog.format, goog.page_name, goog.headline, goog.media.at(-1).src, goog.is_active], ["CR9", "image", "Acme", "G headline", "https://c/9.jpg", true]);
const googDfs = await only(S.listGoogle, "dataforseo /serp/google-ads-search", [{ items: [{ type: "ads_search", creative_id: "CR8", title: "Acme", format: "text", url: "https://adstransparency.google.com/8", preview_image: { url: "https://c/8.jpg" }, first_shown: "2026-01-01 00:00:00 +00:00", last_shown: "2026-01-02 00:00:00 +00:00" }] }]);
assert.deepEqual([googDfs.external_id, googDfs.format, googDfs.is_active, googDfs.days_running], ["CR8", "text", false, 2]);
offline.add("scrapecreators /google-ads/ad");
tools["everyinfra /google_ads_transparency/ad_detail"] = () => ({ ad_id: "CR9", format: "video", title: "E headline", text: "E text", landing_url: "https://acme.com/e", youtube_video_id: "abc123XYZ", impression_count_min: 10, impression_count_max: 20 });
const detail = (await S.listGoogle(acme, { max: 50, key: "t", budget: new Budget(1) })).ads[0];
assert.deepEqual([detail.headline, detail.body, detail.link_url, detail.youtube_url, detail.impressions], ["E headline", "E text", "https://acme.com/e", "https://www.youtube.com/watch?v=abc123XYZ", "10-20"]);
offline.clear(); delete tools["everyinfra /google_ads_transparency/ad_detail"];
const li = await only(S.listLinkedin, "everyinfra /linkedin/ads", { results: [{ id: "L7", advertiser_id: "5" }, { id: "L8", advertiser_id: "999", advertiser_name: "Acme", url: "https://linkedin.com/ad-library/detail/L8", ad_format_text: "Video Ad", text: "Body", headline: "H", video_url: "https://c/v.mp4", thumbnail_url: "https://c/t.jpg" }] });
assert.deepEqual([li.external_id, li.format, li.body, li.media.length, li.media[0].src, li.is_active], ["L8", "video", "Body", 1, "https://c/v.mp4", null], "another company with the same name is left out, and unknown dates stay unknown");
forgetHealth();

// Looking a brand up: one library that is down does not hide the others.
tools["scrapecreators /facebook-ads/search-companies"] = () => ({ searchResults: [{ page_id: "1", name: "Acme", likes: 5, verification: "BLUE_VERIFIED" }] });
tools["dataforseo /serp/google-ads-advertisers"] = () => [{ items: [{ type: "ads_advertiser", title: "Acme Inc", advertiser_id: "AR1", location: "US", approx_ads_count: 12 }, { type: "ads_domain", domain: "acme.com" }] }];
for (const id of ["scrapecreators /linkedin-ads/search", "everyinfra /linkedin/ads"]) offline.add(id);
const found = await S.findBrand("acme.com");
assert.deepEqual([found.facebook[0].id, found.facebook[0].verified, found.google.advertisers[0].id, found.google.domains, found.linkedin.length, found.errors.length], ["1", true, "AR1", ["acme.com"], 0, 1]);
offline.clear(); forgetHealth();

// A video no model can watch is judged from its poster (this one has no readable frames), and the note says so.
await pool.query("UPDATE ads SET analysis_status = 'done'");
await pool.query("UPDATE ads SET analysis_status = 'queued' WHERE external_id IN ('1', 'CR1')");
videoWatched = false; modelCalls = [];
assert.equal(await drain(), 2);
videoWatched = true;
const notes = await q("SELECT analysis_status s, analysis->>'analysis_note' note FROM ads WHERE external_id IN ('1', 'CR1')");
assert.ok(notes.every((x) => x.s === "done" && /not watched/.test(x.note)), JSON.stringify(notes));
assert.ok(modelCalls.some((c) => c.model === "google/gemini-3.5-flash") && modelCalls.some((c) => c.model.includes("haiku")));

// The daily limit stops pulls and analysis, and leaves the queue for later.
process.env.DAILY_BUDGET_USD = "0.001";
const { resetCoreEnvCache } = await import("./config");
resetCoreEnvCache();
await pool.query("UPDATE ads SET analysis_status = 'queued' WHERE external_id = '1'");
assert.equal(await drain(), 0);
assert.deepEqual(await pullBrand(b.id), { skipped: "daily limit reached" });
assert.equal((await one("SELECT analysis_status s FROM ads WHERE external_id = '1'")).s, "queued");
delete process.env.DAILY_BUDGET_USD; resetCoreEnvCache();
await pool.query("UPDATE ads SET analysis_status = 'done' WHERE external_id = '1'");

// Research, from the website to the matrix, with the free Reddit source, Exa and the site itself down.
const { runMarket, createMarket } = await import("./research");
const long = (s) => `${s} and I never have enough time to do it all myself`;
Object.assign(tools, {
  "scrapecreators /reddit/search": ({ query }) => ({ posts: [{ url: `https://www.reddit.com/r/x/comments/${query.query.length}/`, title: `Post ${query.query}`, selftext: long("text"), author: "ann", score: 9 }] }),
  "sft /free/reddit/comments": () => ({ comments: Array.from({ length: 10 }, (_, i) => ({ text: long(`comment ${i}`), author: { handle: `u${i}` }, likes: i })) }),
  "sft /free/youtube/search": () => ({ videos: [{ url: "https://www.youtube.com/watch?v=1", title: "V" }] }),
  "sft /free/youtube/comments": () => notFound,
  "anyapi /linkedin.web_search_posts": () => ({ found: true, data: { posts: [{ url: "https://linkedin.com/1", text: long("li"), authorName: "Li" }] } }),
  "anyapi /threads.search": () => ({ found: false }),
  "dataforseo /serp/google-organic": () => ({ status: 503, body: {} }),
});
modelAnswer = (text) => {
  if (text.includes("Read this company's website")) { assert.match(text, /Buy the thing/); return { name: "Acme", one_liner: "x", category: "c", reddit_queries: ["a", "bb"], youtube_queries: ["y"], social_queries: ["s"], web_queries: ["w"] }; }
  if (text.includes("You build persona matrices")) return { personas: [{ name: "Busy", description: "d" }], pains: [{ name: "No time", description: "d" }], outcomes: [{ name: "Calm", description: "d" }] };
  if (text.includes("Tag customer comments")) return { tags: [{ c: 1, persona: "P1", themes: [{ t: "T1", intensity: 3 }], quote: "never have enough time" }] };
  if (text.includes("Map competitor ads")) return { ads: [...text.matchAll(/^#(\d+) /gm)].map((m) => ({ a: Number(m[1]), cells: [{ p: "P1", t: "T2", s: 2 }] })) };
};
tools["litescrape /web/fetch"] = () => ({ target_status: 200, content: `# Acme\nBuy the thing. ${"It is good. ".repeat(20)}`, title: "Acme home" });
const site = await createMarket("research.test");
await runMarket(site, { log: () => {} });
const done = await one("SELECT * FROM markets WHERE id = $1", [site]);
assert.equal(done.status, "done", done.error);
assert.ok(done.usd > 0.01 && done.usd < 0.5, String(done.usd));
const by = Object.fromEntries((await q("SELECT source, count(*)::int n FROM voices WHERE market_id = $1 GROUP BY 1", [site])).map((r) => [r.source, r.n]));
assert.ok(by.reddit >= 20 && by.linkedin === 1, JSON.stringify(by));
assert.ok(!done.progress.done.includes("web:w") && done.progress.done.includes("reddit:a"), "a step whose every source is down stays open");
const g2 = await matrix(site);
assert.equal(g2.gaps[0]?.theme ?? g2.cells.find((c) => c.voices).t !== undefined, g2.gaps[0]?.theme ?? true);

cdn.close();
console.log("ALL TESTS PASS");
process.exit(0);
