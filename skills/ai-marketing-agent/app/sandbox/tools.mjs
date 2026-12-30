// The agent's `tools` command. It has no key and knows no endpoint: it sends the words to the app, which makes the call
// within this request's spending limit.  tools | tools <name> <words> [--flag value] [--out file] | tools share <file>
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const APP = process.env.APP_URL || "http://app.internal/sandbox";
const MAX_PRINT = 30_000;
const [name, ...rest] = process.argv.slice(2);
const fail = (message) => { console.error(message); process.exit(1); };

async function app(where, init = {}) {
  const r = await fetch(`${APP}/${where}`, init).catch((e) => fail(`the app did not answer: ${e.cause?.message || e.message}`));
  const j = await r.json().catch(() => ({ error: `the app answered ${r.status}` }));
  if (j.error) fail(j.error);
  return j;
}
const isFile = (p) => typeof p === "string" && !/^https?:/.test(p) && fs.existsSync(p) && fs.statSync(p).isFile();
const share = async (file) => (await app(`share?name=${encodeURIComponent(path.basename(file))}`, { method: "POST", body: fs.readFileSync(file) })).url;
const seconds = (file) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }).trim());

const words = [], flags = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--") || rest[i].length === 2) { words.push(rest[i]); continue; }
  const [flag, ...value] = rest[i].slice(2).split("=");
  if (value.length) flags[flag] = value.join("=");
  else if (rest[i + 1] === undefined || rest[i + 1].startsWith("--")) flags[flag] = true;
  else flags[flag] = rest[++i];
}
const out = flags.out;
delete flags.out;

if (!name || name === "help" || name === "--help") {
  console.log((await app("tools")).text);
  console.log("- `tools share <file>`: an https link to a file here, for an endpoint that wants a link (free, ends with this request)");
  console.log("Add `--out <file>` to save the whole answer in a file.");
} else if (name === "share") {
  if (!isFile(words[0])) fail("usage: tools share <file>");
  console.log(await share(words[0]));
} else {
  if (name === "transcribe" && words[0]) {
    let file = words[0];
    if (!flags.seconds) flags.seconds = seconds(file);
    if (isFile(file)) {
      // the sound alone is a small upload
      const sound = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sound-")), "sound.mp3");
      execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-b:a", "64k", sound]);
      words[0] = await share(sound);
    }
  }
  if (name === "image" && typeof flags.images === "string") flags.images = await Promise.all(flags.images.split(",").map((p) => (isFile(p.trim()) ? share(p.trim()) : p.trim())));
  if (["image", "screenshot"].includes(name) && typeof out !== "string") fail(`${name} makes a file: say where to put it with --out <file>`);
  const r = await app("tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, words, flags }) });
  if (r.file) {
    fs.writeFileSync(out, Buffer.from(r.file, "base64"));
    console.log(`saved ${out}`);
  } else {
    const text = typeof r.output === "string" ? r.output : JSON.stringify(r.output, null, 1);
    if (typeof out === "string") {
      fs.writeFileSync(out, text);
      console.log(`saved ${out} (${Array.isArray(r.output) ? `${r.output.length} rows, ` : ""}${text.length} characters)`);
    } else if (text.length > MAX_PRINT) console.log(`${text.slice(0, MAX_PRINT)}\n… cut at ${MAX_PRINT} of ${text.length} characters. Run it again with --out <file> to have all of it; that is free.`);
    else console.log(r.output === null ? "nothing found" : text);
  }
  console.error(`cost $${r.usd.toFixed(4)}; this request has spent $${r.spent.toFixed(2)} of $${r.limit.toFixed(2)}`);
}
