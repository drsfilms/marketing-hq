import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z, type ZodType } from "zod";

// Environment access for every process type (jobs, dashboard routes, scripts).
//
// Precedence: variables already present in the environment always win; a
// project-root .env fills the gaps in local development. On Cloudflare the
// Worker injects env directly and no .env exists — loading is a no-op there.
//
// Convention: never read process.env from app code. Each domain declares a
// zod schema and calls envSlice() — validated at first use, so the dashboard
// boots without job-only secrets and a job fails fast naming what it needs.

export function projectRoot(from: string = process.cwd()): string {
  let dir = resolve(from);
  while (true) {
    if (existsSync(join(dir, "app.json")) || existsSync(join(dir, ".env"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(from);
    dir = parent;
  }
}

let envLoaded = false;

export function loadLocalEnv(): void {
  if (envLoaded) return;
  envLoaded = true;
  const envFile = join(projectRoot(), ".env");
  if (!existsSync(envFile)) return;
  process.loadEnvFile(envFile);
}

export function envSlice<S extends ZodType>(schema: S): z.infer<S> {
  loadLocalEnv();
  const result = schema.safeParse(process.env);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(env)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment:\n${issues}`);
  }
  return result.data;
}

const coreEnvSchema = z.object({
  // Cloud: a Worker secret. Local and tests omit it and use embedded PGlite.
  DATABASE_URL: z.string().optional(),
  PGLITE_DIR: z.string().optional(),
  // The only credential of an outside service. Without it the page works and shows no mail.
  INSTANTLY_API_KEY: z.string().trim().optional(),
  /** The most the model may cost in 24 hours, tests included. In `vars` in app.json. */
  DAILY_LIMIT_USD: z.coerce.number().min(0).max(1000).default(3),
});

let cachedCoreEnv: z.infer<typeof coreEnvSchema> | null = null;

export function coreEnv(): z.infer<typeof coreEnvSchema> {
  cachedCoreEnv ??= envSlice(coreEnvSchema);
  return cachedCoreEnv;
}

/** Tests swap DATABASE_URL before the first connection. */
export function resetCoreEnvCache(): void {
  cachedCoreEnv = null;
}
