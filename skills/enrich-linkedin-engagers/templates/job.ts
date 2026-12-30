import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { destroyDb, projectRoot } from "@app/core";
import {
  BudgetError,
  excludeEmailsFile,
  influencersFile,
  MAX_COST,
  runLinkedinEngagersJob,
  type ToolRunner,
} from "@app/core/linkedin-engagers-pipeline";

// Copy to packages/jobs/src/linkedin-engagers.ts.
// Wire `npm run job:linkedin-engagers` the same way as job:example-daily:
// a script in packages/jobs/package.json and a root proxy of
// `npm run -w @app/jobs job:linkedin-engagers`.
//
// The job reads linkedin-engagers/influencers.txt from the repo root.
// npm runs this file with cwd = packages/jobs, so the path goes through
// projectRoot() inside influencersFile().
//
// Every outside call goes through the shared client, shared/monid.py. Copy it
// to <project root>/shared/monid.py, or point MONID_CLIENT at it.
//
// LINKEDIN_ENGAGERS_MAX_COST is the most one job may spend, in US dollars. The
// job does not start without it: it is the amount the person said yes to.

function monidTools(budget: number): { tools: ToolRunner; spent: () => number } {
  const client =
    process.env.MONID_CLIENT ?? join(projectRoot(), "shared", "monid.py");
  if (!existsSync(client)) {
    throw new Error(`No Monid client at ${client}. Set MONID_CLIENT.`);
  }
  const folder = mkdtempSync(join(tmpdir(), "engagers-"));
  const ledger = join(folder, "costs.jsonl");
  const spent = () =>
    existsSync(ledger)
      ? readFileSync(ledger, "utf8")
          .split("\n")
          .filter(Boolean)
          .reduce((sum, line) => sum + (JSON.parse(line) as { usd: number }).usd, 0)
      : 0;
  process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
  return {
    spent,
    tools: {
      async run<T>(
        tool: string,
        input: { body?: object; query?: object },
        options?: { timeoutSeconds?: number },
      ): Promise<T> {
        const maxCost = MAX_COST[tool];
        if (maxCost === undefined) throw new Error(`No price limit for ${tool}`);
        if (spent() + maxCost > budget) {
          throw new BudgetError(
            `Stopped at $${spent().toFixed(2)}: the next call could go over LINKEDIN_ENGAGERS_MAX_COST ($${budget})`,
          );
        }
        const args = [client, "run", ...tool.split(" ")];
        if (input.body) args.push("--body", JSON.stringify(input.body));
        if (input.query) args.push("--query", JSON.stringify(input.query));
        args.push("--max-cost", String(maxCost), "--ledger", ledger);
        args.push("--timeout", String(options?.timeoutSeconds ?? 120));
        return JSON.parse(await python(args)) as T;
      },
    },
  };
}

function python(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(err.trim() || `monid.py exit ${code}`)),
    );
  });
}

async function main(): Promise<void> {
  const budget = Number(process.env.LINKEDIN_ENGAGERS_MAX_COST);
  if (!(budget > 0)) {
    throw new Error("Set LINKEDIN_ENGAGERS_MAX_COST: the most this job may spend, in US dollars.");
  }
  const { tools, spent } = monidTools(budget);
  const excludePath = excludeEmailsFile();
  const summary = await runLinkedinEngagersJob({
    tools,
    influencersPath: influencersFile(),
    excludeEmailsPath: existsSync(excludePath) ? excludePath : undefined,
  });
  console.log(JSON.stringify({ ...summary, usd: Number(spent().toFixed(4)) }));
  await destroyDb();
  if (summary.runs.some((run) => run.status === "failed")) {
    process.exitCode = 1;
  }
}

main().catch(async (error: unknown) => {
  console.error(error);
  await destroyDb();
  process.exit(1);
});
