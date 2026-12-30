import { companyName } from "@app/core/tam/company";

// Who is using the dashboard. Every teammate signs in through Cloudflare Access, but the app does not check who it was,
// and any header a client sends could be forged. So no request header is trusted as an identity: every team action is
// logged as "<company> team".

export function viewerEmail(): string | null {
  return null;
}

/** A display label for logs: "<company> team". */
export function viewerLabel(): string {
  return viewerEmail() ?? `${companyName()} team`;
}
