export async function boot(): Promise<void> {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { migrate } = await import("@app/core");
  await migrate();
}
