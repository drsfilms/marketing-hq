// The smallest app that runs on the shared base. Replace the routes; keep /api/health and /api/busy.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

let running = 0;
/** Wrap work that goes on after its request has been answered, so the container is kept up until it ends. */
export async function background(work) {
  running++;
  try { return await work(); } finally { running--; }
}

const json = (res, body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

export const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://app");
  if (pathname === "/api/health") return json(res, { ok: true });
  if (pathname === "/api/busy") return json(res, { busy: running > 0 });
  // The Worker sets this header after the login and strips it from anyone else.
  if (pathname === "/api/me") return json(res, { email: req.headers["x-forwarded-email"] ?? null });
  if (pathname === "/webhooks/example") return json(res, { received: true });
  if (pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>My App</title><h1>My App</h1>");
  json(res, { error: "not found" }, 404);
});

if (import.meta.url === pathToFileURL(process.argv[1]).href) server.listen(process.env.PORT || 3000, "0.0.0.0");
