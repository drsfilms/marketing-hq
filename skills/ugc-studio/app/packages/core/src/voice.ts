// @ts-nocheck
// The cloned voice. Fish Audio reads the script, HeyGen is its backup. Cloning is free at both, so a voice is cloned
// from its sample the first time it is needed, and again when a service has forgotten it.
import { linkIn } from "@app/client/files";
import { run, runFirst, timing } from "@app/client";
import { pool, one } from "./db/sql";
import * as store from "./storage";
import { sleep } from "./tools";

export const TTS_PER_1K_CHARS = 0.015; // US dollars, at both services

const audio = (o) => {
  const url = o?.audio?.download_link || o?.audio_url || linkIn(o);
  if (!url) throw new Error(`answered without a recording: ${JSON.stringify(o)?.slice(0, 200)}`);
  return url;
};
const cost = (text) => Math.ceil(Buffer.byteLength(text) * TTS_PER_1K_CHARS * 1.2) / 1000 + 0.001;

const SERVICES = [
  {
    name: "Fish Audio", column: "voice_id", provider: "fishaudio", clone: (name, url) => ({ name, audio_urls: [url] }),
    say: (voice_id, text) => ({ provider: "fishaudio", endpoint: "/text-to-speech", body: { text, model: "s3-pro", voice_id, prosody: { speed: 1 } }, maxCost: cost(text), timeout: 300, pick: audio }),
  },
  {
    name: "HeyGen", column: "backup_id", provider: "heygen", clone: (name, url) => ({ name, audio: [{ type: "url", url }] }),
    say: (voice_id, text) => ({ provider: "heygen", endpoint: "/text-to-speech", body: { voice_id, text, language: "en", model: "heygen-voice-1" }, maxCost: cost(text), timeout: 300, pick: audio }),
  },
];

const cloning = new Map(); // ten clips that start together make one clone
async function clone(service, id) {
  const k = `${service.name}|${id}`;
  if (!cloning.has(k)) {
    cloning.set(k, (async () => {
      const v = await one("SELECT * FROM voices WHERE id = $1", [id]);
      if (!v?.ref_key) throw new Error(`voice '${id}' has no sample to clone`);
      const url = await store.share(v.ref_key);
      const { output } = await run(service.provider, "/voices/clone", { body: service.clone(v.name, url), maxCost: 0.01, timeout: 600 });
      const made = output?.voice_id || output?.voice?.voice_id || output?.data?.voice_id;
      if (!made) throw new Error(`${service.name} gave no voice id: ${JSON.stringify(output)?.slice(0, 200)}`);
      await pool.query(`UPDATE voices SET ${service.column} = $2, status = 'ready', error = NULL, updated_at = now() WHERE id = $1`, [id, made]);
      return made;
    })().finally(() => cloning.delete(k)));
  }
  return cloning.get(k);
}

// A new clone is not ready for its first seconds (HeyGen: 409 voice_not_ready).
async function say(service, voiceId, text, options) {
  for (let n = 0; ; n++) {
    try {
      return await runFirst([service.say(voiceId, text)], options);
    } catch (e) {
      if (n >= 6 || !/not[_ ]ready/i.test(e.message)) throw e;
      await sleep(10 * timing.second);
    }
  }
}

/** The text, read by the voice → { url, usd, service }. */
export async function speak(id, text, { key, budget }) {
  let failure;
  for (const service of SERVICES) {
    try {
      const v = await one("SELECT * FROM voices WHERE id = $1", [id]);
      const known = v?.[service.column];
      const read = async (voiceId) => {
        const r = await say(service, voiceId, text, { key: `${key}|${voiceId}`, budget });
        return { url: r.output, usd: r.usd, service: service.name };
      };
      if (known) {
        try {
          return await read(known);
        } catch (e) {
          if (e.fatal || (e.providerStatus !== 404 && !/voice.*(not found|not exist|invalid|deleted|expired)/i.test(e.message))) throw e;
        }
      }
      return await read(await clone(service, id));
    } catch (e) {
      if (e.fatal) throw e;
      console.warn(`${service.name}: ${e.message}`);
      failure = e;
    }
  }
  throw new Error(`no service could read the script: ${failure.message}`);
}

/** Clone a voice from a new sample. The ids of the old one are dropped. */
export async function cloneVoice(id) {
  let failure;
  for (const service of SERVICES) {
    try { return await clone(service, id); } catch (e) { failure = e; }
  }
  throw failure;
}
