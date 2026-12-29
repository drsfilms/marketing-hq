import { z } from "zod";
import { envSlice } from "../../config";
import type { Settings } from "../settings";
import type { CmsAdapter } from "../types";
import { createGhostAdapter } from "./ghost";
import { createStrapiAdapter } from "./strapi";
import { createWordPressAdapter } from "./wordpress";

// The secrets of a CMS. Which one is used is a setting; a missing secret is only an error for the CMS that is chosen.
export const CMS_SECRETS = {
  none: [],
  ghost: ["GHOST_API_URL", "GHOST_ADMIN_API_KEY"],
  wordpress: ["WP_URL", "WP_USERNAME", "WP_APPLICATION_PASSWORD"],
  strapi: ["STRAPI_API_URL", "STRAPI_API_TOKEN"],
} as const;

type Name = (typeof CMS_SECRETS)[keyof typeof CMS_SECRETS][number];
const names = Object.values(CMS_SECRETS).flat() as Name[];
const env = (): Partial<Record<Name, string>> => envSlice(z.object(Object.fromEntries(names.map((n) => [n, z.string().trim().optional()]))));

/** The secrets that the chosen CMS still needs. */
export function missingSecrets(type: Settings["cms"]["type"]): string[] {
  const have = env();
  return CMS_SECRETS[type].filter((name) => !have[name]);
}

export function resolveAdapter(settings: Settings): CmsAdapter | null {
  const { type } = settings.cms;
  if (type === "none") return null;
  const missing = missingSecrets(type);
  if (missing.length) throw new Error(`The CMS is not connected yet. Missing secrets: ${missing.join(", ")}.`);
  const have = env() as Record<Name, string>;
  if (type === "ghost") return createGhostAdapter({ apiUrl: base(have.GHOST_API_URL), adminApiKey: have.GHOST_ADMIN_API_KEY });
  if (type === "wordpress") return createWordPressAdapter({ url: base(have.WP_URL), username: have.WP_USERNAME, applicationPassword: have.WP_APPLICATION_PASSWORD });
  return createStrapiAdapter({ apiUrl: base(have.STRAPI_API_URL), apiToken: have.STRAPI_API_TOKEN, cms: settings.cms });
}

const base = (url: string): string => url.replace(/\/+$/, "");
