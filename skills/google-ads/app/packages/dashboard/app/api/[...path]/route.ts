import { handleApi } from "@app/core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  // Another website cannot spend money or publish through the browser of somebody who is signed in here.
  if (req.method !== "GET" && req.headers.get("sec-fetch-site") === "cross-site") return Response.json({ error: "Not from another site." }, { status: 403 });
  let body: unknown = {};
  if (req.method === "POST" || req.method === "PUT") {
    const text = await req.text();
    if (text.length > 2 * 1024 * 1024) return Response.json({ error: "body too large" }, { status: 413 });
    if (text) {
      try { body = JSON.parse(text); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
    }
  }
  return handleApi(req.method, url, body, req.headers.get("x-forwarded-email")?.trim().toLowerCase() || "service");
}

export const GET = dispatch;
export const POST = dispatch;
export const PUT = dispatch;
export const DELETE = dispatch;
