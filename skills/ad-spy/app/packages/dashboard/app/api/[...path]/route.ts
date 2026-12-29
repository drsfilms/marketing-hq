import { handleApi } from "@app/core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  // The address the user sees; req.url has the container's own.
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host");
  if (host) url.host = host;
  if (req.headers.get("x-forwarded-proto") === "https") url.protocol = "https:";
  let body: unknown = {};
  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
    const text = await req.text();
    if (text.length > 60 * 1024 * 1024) return Response.json({ error: "body too large" }, { status: 413 });
    if (text) {
      try { body = JSON.parse(text); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
    }
  }
  return handleApi(req.method, url, body);
}

export const GET = dispatch;
export const POST = dispatch;
export const PUT = dispatch;
export const PATCH = dispatch;
export const DELETE = dispatch;
