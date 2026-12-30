import "server-only";
import { AdminError } from "@app/core/admin-run";
import { adminConfigured, checkAdminKey, loginAllowed, takeLoginAttempt } from "@/lib/admin";

/** For /api/admin/*: these sit behind the login like every page, and need the header x-admin-key on every request too. */
export function withAdminKey(handler: (req: Request) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    const no = (status: number, error: string) => Response.json({ error }, { status });
    if (!adminConfigured()) return no(503, "ADMIN_KEY is not set for this app");
    if (!loginAllowed()) return no(429, "too many wrong keys: try again in 10 minutes");
    if (!checkAdminKey(req.headers.get("x-admin-key") ?? "")) {
      takeLoginAttempt();
      return no(401, "send the admin key in the header x-admin-key");
    }
    try {
      return await handler(req);
    } catch (e) {
      if (e instanceof AdminError) return no(e.status, e.message);
      console.error(e);
      return no(500, "it failed: see the app's log");
    }
  };
}
