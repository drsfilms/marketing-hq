// @ts-nocheck
// Small helpers. Paid calls go through @app/client, each with a Budget (US dollars): voice.ts, films.ts, render.ts,
// research.ts and writer.ts.

/** What a job may spend when it is expected to cost `usd`: room for a backup service, not for a second try of everything. */
export const spendingLimit = (usd) => Math.ceil((usd * 2 + 0.25) * 100) / 100;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Run fn over items with at most n in flight.
export async function lanes(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// One heavy local job at a time (ffmpeg / python fixer): the container has 1 CPU.
export function semaphore(n) {
  let active = 0; const waiting = [];
  return async (fn) => {
    if (active >= n) await new Promise((r) => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; const w = waiting.shift(); if (w) w(); }
  };
}

// Work outside the two queues (seeding, cloning, extra scripts). /api/busy counts it, so the container does not go to
// sleep in the middle. The worker and the routes are separate bundles: what they share is on globalThis.
export async function working(promise) {
  globalThis.__ugcWork = (globalThis.__ugcWork || 0) + 1;
  try { return await promise; } finally { globalThis.__ugcWork--; }
}
/** Budgets of the clips that are being rendered, by video id: the word check's calls count on them. */
export const budgets = () => (globalThis.__ugcBudgets ??= new Map());
