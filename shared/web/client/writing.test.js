// Offline: node --test client/writing.test.js. It tests the copy that app.mjs makes, because writing.json is part of it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { prepare, writing } from "../app.mjs";

const dir = mkdtempSync(join(tmpdir(), "client-"));
prepare(dir);
const at = (file) => pathToFileURL(join(dir, "packages/client", file)).href;
const { timing } = await import(at("index.js"));
const { askCopy, check, READER, rules, WRITER } = await import(at("writing.js"));
timing.second = 0;
process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
const real = globalThis.fetch;
after(() => { globalThis.fetch = real; rmSync(dir, { recursive: true, force: true }); });

let sent, answers;
beforeEach(() => {
  sent = [];
  globalThis.fetch = async (_, init) => {
    sent.push(JSON.parse(init.body));
    const a = answers.shift();
    return a === undefined ? new Response("no", { status: 400 }) : Response.json({ choices: [{ message: { content: a }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
  };
});

test("finds the same as shared/writing.py", () => {
  for (const e of JSON.parse(readFileSync(new URL("../../writing-examples.json", import.meta.url), "utf8"))) assert.deepEqual(check(e.text).map((f) => f.id), e.finds, e.text);
  assert.deepEqual(check("A seamless day.\nNo.\nWe wait \u2014 again.").map((f) => [f.level, f.line]), [["block", 3], ["fix", 1]]);
});

test("GPT writes with the rules, and a clean text costs one call", async () => {
  answers = ["A day costs 5 dollars."];
  const r = await askCopy({ kind: "post", system: "You are Acme.", prompt: "Write." });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].model, "openai/gpt-6.2-sol");
  assert.match(sent[0].messages[0].content, /^You are Acme\.\n\nRules for the text[\s\S]*No long dash/);
  assert.deepEqual([r.text, r.found], ["A day costs 5 dollars.", []]);
  assert.ok(READER.every((m) => !m.startsWith("openai/")) && WRITER.length > 1);
  assert.throws(() => rules("poem"), /unknown kind/);
});

test("what must be fixed is asked for once more, in the picked texts only", async () => {
  answers = ['{"why":"a seamless fit","mail":"We wait \u2014 again."}', '{"why":"a seamless fit","mail":"We wait again."}'];
  const r = await askCopy({ kind: "email", prompt: "Write.", json: true, pick: (d) => [d.mail] });
  assert.equal(sent.length, 2);
  const more = sent[1].messages.at(-1).content;
  assert.match(more, /^Write\.\n\nYou answered this before:/);
  assert.ok(more.includes("long dash") && !more.includes("stock phrase"));
  assert.deepEqual([r.data.mail, r.found], ["We wait again.", []]);
  assert.ok(Math.abs(r.usd - 0.006) < 1e-9);
});

test("the first answer stays when the second is no better, broken, or lost", async () => {
  for (const second of ['{"items":["seamless","cutting-edge"]}', '{"other":1}', "no json", undefined]) {
    answers = ['{"items":["A seamless day.","Fine."]}', second];
    const r = await askCopy({ kind: "ad", prompt: "Write.", json: true, pick: (d) => d.items.map((x) => x), model: ["openai/gpt-6.2-sol"] });
    assert.deepEqual(r.data.items, ["A seamless day.", "Fine."]);
    assert.deepEqual(r.found.map((f) => f.id), ["cliche"]);
  }
});

test("a project's marketing-writing.json is added to the shared rules", () => {
  const project = mkdtempSync(join(tmpdir(), "project-"));
  const own = (v) => writeFileSync(join(project, "marketing-writing.json"), JSON.stringify(v));
  try {
    own({ allow: ["seamless"], rules: ["Write we."], kinds: { post: ["40 words."] }, writer: ["claude-sonnet-5.6"] });
    const w = writing(project), shared = writing(join(project, ".."));
    assert.deepEqual([w.allow, w.rules.at(-1), w.kinds.post.at(-1), w.writer], [["seamless"], "Write we.", "40 words.", ["claude-sonnet-5.6"]]);
    assert.equal(w.rules.length, shared.rules.length + 1);
    own({ writer: ["nobody"], rule: [] });
    assert.throws(() => writing(project), /unknown field rule; unknown writer nobody/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
