import { AdminError, saveUpload } from "@app/core/admin-run";
import { withAdminKey } from "@/lib/admin-api";

export const dynamic = "force-dynamic";

/** The body is the file, ?name= its name. Answers with the path to pass to a command. */
export const POST = withAdminKey(async (req) => {
  if (!req.body) throw new AdminError("send the file as the body");
  return Response.json(await saveUpload(new URL(req.url).searchParams.get("name") ?? "", req.body));
});
