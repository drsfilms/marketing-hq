import { handleApi } from "@app/core";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Stored ad media. Browsers ask for a video in parts.
export const GET = (req: Request): Promise<Response> =>
  handleApi("GET", new URL(req.url), {}, { range: req.headers.get("range") });
