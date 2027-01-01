// Daily Search Console snapshot. It has no public address: it runs on its schedule and writes to its R2 bucket.
//
//   SITES               JSON list of Search Console properties, e.g. ["sc-domain:example.com"]
//   GOOGLE_CREDENTIALS  secret: {"client_email":…,"private_key":…} of a service account that is a user of each site
//   SNAPSHOTS           R2: "<site>/latest.json", "<site>/<day>.json" and, after a failed run, "<site>/last-error.json"
import { snapshot } from "./lib.js";

export async function run(env, now = new Date()) {
  let sites;
  try { sites = JSON.parse(env.SITES || "[]"); } catch { sites = []; }
  const day = now.toISOString().slice(0, 10);
  const put = (key, value) => env.SNAPSHOTS.put(key, value, { httpMetadata: { contentType: "application/json" } });
  for (const site of sites) {
    try {
      const value = JSON.stringify(await snapshot(site, env.GOOGLE_CREDENTIALS, { now }));
      await put(`${site}/${day}.json`, value);
      await put(`${site}/latest.json`, value);
    } catch (e) {
      // The last good snapshot stays; the failure is kept beside it.
      await put(`${site}/last-error.json`, JSON.stringify({ site, at: now.toISOString(), error: String(e?.message || e) }));
    }
  }
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env)); },
  async fetch() { return new Response("Not found", { status: 404 }); },
};
