// Terminal access to the app's database. Set DATABASE_URL to it first.
//   settings                 show the settings and what they do
//   set <key> <value>        change one
//   runs                     last 20 runs
//   show <run_id>            one run: steps, answer, error
//   spend                    US dollars today, per day and per person
//   slack-link               the Slack "create app from manifest" link
// Everything else is on the status page and its API (AGENTS.md): node shared/web/app.mjs call https://<app>/api/…
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { db } from "./lib/db.mjs";
import { getSettings, listSettings, setSetting } from "./lib/settings.mjs";
import { slackLink } from "./lib/slackapp.mjs";
import { spentToday, spendReport, fmtUsd } from "./lib/spend.mjs";

const [cmd, ...args] = process.argv.slice(2);
const print = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

const COMMANDS = {
  async settings(d) {
    for (const s of await listSettings(d)) print(`${s.key} = ${s.value || "(empty)"}\n    ${s.help}`);
  },
  async set(d) {
    print(`${args[0]} = ${(await setSetting(d, args[0], args.slice(1).join(" "))) || "(empty)"}`);
  },
  async runs(d) {
    console.table((await d.q(
      `select id, status, user_name, left(prompt, 60) as prompt, step_count as steps, round(coalesce(cost, usd), 3) as usd, created_at from runs order by created_at desc limit 20`)).rows);
  },
  async show(d) {
    const { rows: [r] } = await d.q("select * from runs where id = $1", [args[0]]);
    if (!r) throw new Error(`no run "${args[0]}"`);
    const { token, done_body, ...rest } = r;
    print({ ...rest, steps: r.steps.map((s) => s.text) });
  },
  async spend(d) {
    const t = await spentToday(d), { dayLimit } = await getSettings(d);
    print(`Today (UTC): ${fmtUsd(t.total)} of $${dayLimit} (models ${fmtUsd(t.llm)}, tools ${fmtUsd(t.tools)}, sandbox ${fmtUsd(t.sandbox)})`);
    const { days, people } = await spendReport(d);
    console.table(days);
    console.table(people);
  },
  async "slack-link"(d) {
    const st = await getSettings(d);
    if (!st.site) throw new Error("the app's public address is not known yet: open its status page once");
    print(slackLink(st).url);
  },
};

if (!Object.hasOwn(COMMANDS, cmd || "")) print(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).join("\n"));
else try {
  await COMMANDS[cmd](await db());
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exitCode = 1;
}
process.exit();
