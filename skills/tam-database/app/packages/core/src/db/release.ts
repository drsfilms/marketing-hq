import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { syncFieldDefinitions } from "../tam/dictionary";
import { FIELDS, SOURCE_PRECEDENCE } from "../tam/fields";
import { giveUpTeamRole, teamPassword } from "./index";
import { migrate } from "./migrate";
import { syncTeamRole } from "./roles";
import type { Database } from "./types";

const DICTIONARY_KEY = "field_definitions_hash";

/** Brings the database up to this version of the code. Runs when the server starts, and as `npm run release`. Safe to repeat. */
export async function release(db: Kysely<Database>, log: (m: string) => void = console.log): Promise<void> {
  await migrate(db, log);

  const hash = createHash("sha256").update(JSON.stringify([FIELDS, SOURCE_PRECEDENCE])).digest("hex");
  const last = await db.selectFrom("app_settings").select("value").where("key", "=", DICTIONARY_KEY).executeTakeFirst();
  if (last?.value !== hash) {
    log(`Data dictionary: ${await syncFieldDefinitions(db)} fields`);
    const value = JSON.stringify(hash);
    await db.insertInto("app_settings").values({ key: DICTIONARY_KEY, value }).onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: new Date() })).execute();
  }

  const password = teamPassword();
  if (!password) return;
  try {
    await syncTeamRole(db, password);
  } catch (e) {
    giveUpTeamRole();
    log(`The database did not let this app make its team role, so team reads use read-only sessions of the owner. Remove TEAM_DB_PASSWORD to stop trying. (${(e as Error).message})`);
  }
}
