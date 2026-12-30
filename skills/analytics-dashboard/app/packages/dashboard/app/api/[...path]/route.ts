import { handleApi } from "@app/core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  // Another website cannot change boards or files through the browser of somebody who is signed in here.
  if (req.method !== "GET" && req.headers.get("sec-fetch-site") === "cross-site") return Response.json({ error: "Not from another site." }, { status: 403 });
  let body: unknown = {};
  if (req.method === "POST" || req.method === "PUT") {
    const text = await req.text();
    if (text.length > 24 * 1024 * 1024) return Response.json({ error: "The file is too large. 10 MB is the most." }, { status: 413 });
    if (text) {
      try { body = JSON.parse(text); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
    }
  }
  return handleApi(req.method, url, body);
}

export const GET = dispatch;
export const POST = dispatch;
export const PUT = dispatch;
export const DELETE = dispatch;
