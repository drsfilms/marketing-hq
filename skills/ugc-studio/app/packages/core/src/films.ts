// @ts-nocheck
// Who films the clip. Two engines, each with backups:
//   scene    a video model films the avatar speaking (the model of step "ugc.clip" in shared/models.json: Muse Video 2 on
//            Venice). It can get words wrong, so the take goes through the word fixer. Backups: the engine below, then
//            the model's own backup (Seedance 2.5).
//   avatar   HeyGen Avatar 6 lets the photo speak our recording: the words are always right. Backup: Wan 2.7 (to 15 s).
import { run, timing } from "@app/client";
import { TALKING_USD, talkingPhoto, video, videoModel } from "@app/client/video";
import { pool, one } from "./db/sql";
import { prompt } from "./prompts";
import { sleep } from "./tools";
import { TTS_PER_1K_CHARS } from "./voice";

export const ENGINES = ["scene", "avatar"];
export const engineOf = (e) => (ENGINES.includes(e) ? e : "scene");
/** These speak our MP3 itself, so there is nothing to check. */
export const speaksOurs = (model) => /^(heygen|wan)/.test(model || "");

export const PER_HOUR = 19; // HeyGen takes 20 an hour from one workspace
let turn = Promise.resolve();
async function take() {
  const r = await one(`SELECT count(*)::int AS n, extract(epoch FROM min(at) + interval '1 hour' - now())::float8 AS wait
    FROM (SELECT at FROM films ORDER BY at DESC LIMIT $1) x WHERE at > now() - interval '1 hour'`, [PER_HOUR]);
  if (r.n >= PER_HOUR) return Math.max(1, r.wait);
  await pool.query("INSERT INTO films DEFAULT VALUES");
  await pool.query("DELETE FROM films WHERE at < now() - interval '1 day'");
  return 0;
}
async function slot({ alive, log }) {
  for (let told = false; ;) {
    const mine = turn.then(take);
    turn = mine.catch(() => {});
    const wait = await mine;
    if (!wait) return;
    if (!told) await log(`HeyGen takes ${PER_HOUR + 1} clips an hour: waiting about ${Math.ceil(wait / 60)} min`);
    told = true;
    await sleep(Math.min(wait, 30) * timing.second);
    await alive();
  }
}
const paced = (r, o) => (r.provider !== "heygen" ? r : {
  ...r,
  send: async ({ timeout }) => {
    await slot(o);
    return run(r.provider, r.endpoint, { body: r.body, maxCost: r.maxCost, key: `${o.key}|${r.label}`, timeout });
  },
});

/** The routes for one take, best first. `audio` and `image` are links, `length` the recording's seconds. */
export async function filmRoutes(engine, { image, audio, length, dialogue = "" }, o) {
  const talking = talkingPhoto({ image, audio, seconds: length, prompt: prompt("avatar.txt") }).map((r) => paced(r, o));
  if (engine === "avatar") return talking;
  const seconds = Math.min(30, Math.max(4, Math.ceil(length)));
  const text = prompt("scene.txt").replace("{duration}", String(seconds)).replace("{dialogue}", () => dialogue);
  const scenes = await video({ step: "ugc.clip", prompt: text, images: [image], audio, seconds, aspect: "9:16" }, { key: o.key })
    .catch((e) => { console.warn(e.message); return []; });
  const own = scenes.filter((r) => r.label === videoModel("ugc.clip"));
  return [...own, ...talking, ...scenes.filter((r) => !own.includes(r))];
}

/** What a clip is expected to cost, in US dollars: the first route's price, the voice and the word check. */
export async function clipUsd(engine, { read, secs }, chars) {
  let film = TALKING_USD * Math.min(read, 29);
  if (engine !== "avatar") {
    const x = "https://example.com/x";
    const [r] = await filmRoutes(engine, { image: x, audio: x, length: secs }, { key: "estimate" });
    if (r.provider === "venice") film = r.maxCost;
  }
  return Math.round((film + (chars * TTS_PER_1K_CHARS) / 1000 + (engine === "avatar" ? 0 : 0.01)) * 1e4) / 1e4;
}
