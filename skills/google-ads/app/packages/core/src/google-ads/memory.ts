import { getDb } from "../db/index";
export async function memoryGet(
  clientKey: string,
  keys?: string[],
): Promise<{ key: string; value: string; updatedAt: string }[]> {
  let query = getDb()
    .selectFrom("google_ads_memory")
    .select(["key", "value", "updated_at"])
    .where("client_key", "=", clientKey);
  if (keys && keys.length > 0) {
    query = query.where("key", "in", keys);
  }
  const rows = await query.orderBy("key").execute();
  return rows.map((row) => ({
    key: row.key,
    value: row.value,
    updatedAt: row.updated_at.toISOString(),
  }));
}

export async function memorySet(
  clientKey: string,
  key: string,
  value: string,
): Promise<{ key: string; updatedAt: string }> {
  const row = await getDb()
    .insertInto("google_ads_memory")
    .values({ client_key: clientKey, key, value })
    .onConflict((oc) =>
      oc.columns(["client_key", "key"]).doUpdateSet({
        value,
        updated_at: new Date(),
      }),
    )
    .returning(["key", "updated_at"])
    .executeTakeFirstOrThrow();
  return { key: row.key, updatedAt: row.updated_at.toISOString() };
}

