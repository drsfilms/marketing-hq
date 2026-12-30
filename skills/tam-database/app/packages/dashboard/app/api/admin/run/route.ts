import { AdminError, getRun, readRun, startRun } from "@app/core/admin-run";
import { withAdminKey } from "@/lib/admin-api";

export const dynamic = "force-dynamic";
const WAIT_MS = 20_000; // a quick command answers at once; a slow one is asked again

/** { script, args } starts a command. */
export const POST = withAdminKey(async (req) => {
  const body = (await req.json().catch(() => null)) as { script?: unknown; args?: unknown } | null;
  if (!body || typeof body !== "object") throw new AdminError('send JSON: {"script":"admin","args":["stats"]}');
  return Response.json(await readRun(startRun(body.script, body.args ?? []), 0, WAIT_MS));
});

/** ?id=…&from=… is the output of a run from character `from` on. */
export const GET = withAdminKey(async (req) => {
  const q = new URL(req.url).searchParams;
  return Response.json(await readRun(getRun(q.get("id") ?? ""), Math.max(0, Number(q.get("from")) || 0), WAIT_MS));
});
