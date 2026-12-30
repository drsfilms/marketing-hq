const EVERY = 5 * 60_000;

export async function boot(): Promise<void> {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { migrate, recoverRuns } = await import("@app/core");
  await migrate();
  const recover = () => recoverRuns().catch((error) => console.error(error));
  await recover();
  setInterval(recover, EVERY).unref();
}
