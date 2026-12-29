// The coding-agent tests' sandboxes: one for each run, named after it, so a job that starts over finds its own again.
// The agent works in the background (sandbox/runner.mjs); this side looks for its result file.
// No key goes into a sandbox except the test keys the brand's settings name: the agent asks its model through this app
// (http://app.internal/sandbox/v1/…), which answers within the job's spending limit.
import { close, exec, open, read, relay, write } from "@app/client/sandbox";
import { book } from "./tools.mjs";

const tests = new Map(); // sandbox name → ctx of the job that runs it
const lines = (buf) => String(buf || "").split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

/** Starts the test, or goes on with one that is still running → { resumed }. `env` holds the test keys. */
export async function startTest(name, { env = {}, ...job }, ctx) {
  tests.set(name, ctx);
  const { fresh } = await open(name, { minutes: 40 });
  if (!fresh && (await read(name, "/work/job.json"))) return { resumed: true };
  // Cursor's CLI installs from its own script, only for a Cursor test.
  if (job.harness === "cursor") await exec(name, "command -v cursor-agent || curl -fsS https://cursor.com/install | bash", { timeout: 180 });
  await write(name, "/work/job.json", JSON.stringify(job));
  const r = await exec(name, "cd /opt/agent && setsid nohup node runner.mjs /work > /work/log.txt 2>&1 < /dev/null & echo launched", { env });
  if (!r.stdout.includes("launched")) throw new Error(`the agent did not start: ${r.stderr.slice(0, 300)}`);
  return { resumed: false };
}

/** One look at a running test → { result } once it is done, else { steps }. */
export async function pollTest(name) {
  try {
    const done = await read(name, "/work/result.json");
    if (done) return { result: JSON.parse(done) };
    return { steps: lines(await read(name, "/work/steps.jsonl")) };
  } catch (e) {
    if (e.code !== "GONE") throw e;
    return { result: { ok: false, error: "the sandbox ended before the agent was done", steps: [] } };
  }
}

export async function stopTest(name) {
  tests.delete(name);
  await close(name).catch((e) => console.error("stop sandbox", e.message));
}

/** A model request of an agent. `name` is the x-sandbox header, which only the Worker can set. */
export async function answerAgent(name, path, headers, body) {
  const ctx = tests.get(name);
  if (!ctx) return Response.json({ error: { message: "no such test" } }, { status: name ? 503 : 403 }); // 503: the app is starting over
  if (path === "/v1/messages/count_tokens") return Response.json({ input_tokens: Math.ceil(body.length / 3.5) });
  const api = { "/v1/messages": "messages", "/v1/responses": "responses" }[path];
  if (!api) return Response.json({ error: { message: "not found" } }, { status: 404 });
  return relay({ api, body, headers }, { budget: ctx.budget, onCost: (usd, model) => book(ctx, `agent test: ${model}`, usd).catch((e) => console.error("spending", e.message)) });
}
