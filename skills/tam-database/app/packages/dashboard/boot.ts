/** Before the server answers its first request: migrations, the data dictionary, the team role. */
export async function boot(): Promise<void> {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { getDb } = await import("@app/core");
  const { release } = await import("@app/core/db/release");
  await release(getDb());
}
