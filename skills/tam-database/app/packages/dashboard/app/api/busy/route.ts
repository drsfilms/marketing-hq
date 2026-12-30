import { isBusy } from "@app/core/admin-run";

export const dynamic = "force-dynamic";

/** True while a command or an account request runs. The container is not stopped until it is false. */
export function GET(): Response {
  return Response.json({ busy: isBusy() });
}
