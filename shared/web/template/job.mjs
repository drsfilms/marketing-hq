// The scheduled job from app.json. It runs inside the app's container; exit code 0 means done.
// A paid call goes through the shared client, always with a limit in dollars:
//   import { run } from "@app/client";
//   const { output, usd } = await run("provider", "/endpoint", { body: {}, maxCost: 0.01 });
console.log(`daily job ran at ${new Date().toISOString()}`);
