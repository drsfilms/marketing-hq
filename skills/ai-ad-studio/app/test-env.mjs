// Imported first by test.mjs (imports run in order, before the test body). The offline tests must never reach a real
// database, bucket or paid API. Child processes inherit this env.
import { rmSync } from "node:fs";
for (const k of Object.keys(process.env)) if (["DATABASE_URL", "FILES_URL", "MONID_API_KEY", "VENICE_API_KEY"].includes(k) || k.startsWith("PG") || k.startsWith("CLOUDFLARE_")) delete process.env[k];
process.env.PGLITE_DIR = "memory";
process.env.FILES_DIR = "./.data/test-files";
process.env.MONID_API_KEY = "test";
process.env.CLOUDFLARE_ACCOUNT_ID = "test";
process.env.CLOUDFLARE_API_TOKEN = "test";
rmSync(process.env.FILES_DIR, { recursive: true, force: true });
