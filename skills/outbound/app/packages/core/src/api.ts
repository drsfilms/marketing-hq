import { coreEnv } from "./config";
import { testPlaybook, type ThreadMessage } from "./outbound/agent";
import { countNeedsYou, loadCampaigns, requireCampaign, saveCampaign, syncCampaigns } from "./outbound/campaigns";
import { checkInbox } from "./outbound/inbox";
import { getCampaignAnalytics, instantlyConnected, listCampaignLeads } from "./outbound/instantly";
import { playbookReady } from "./outbound/playbook";
import { busy, getRun, left, listRuns, messageOf, spending, startRun, withRun } from "./outbound/runs";
import { listThreads, readThread, setThreadStatus, writeReply } from "./outbound/threads";

// Everything the page does, as JSON. The page and `app.mjs call` use the same addresses.

class NotFound extends Error {}
type Body = Record<string, unknown>;
const isBody = (value: unknown): value is Body => typeof value === "object" && value !== null && !Array.isArray(value);

export async function handleApi(method: string, url: URL, input: unknown): Promise<Response> {
  try {
    const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "").split("/").map(decodeURIComponent);
    return Response.json(await route(method, path, isBody(input) ? input : {}, url.searchParams));
  } catch (error) {
    if (!(error instanceof NotFound)) console.error(`${method} ${url.pathname}: ${messageOf(error)}`);
    return Response.json({ error: messageOf(error) }, { status: error instanceof NotFound ? 404 : 400 });
  }
}

async function route(method: string, path: string[], body: Body, query: URLSearchParams): Promise<unknown> {
  const [what, id = "", part = "", thread = "", action = ""] = path;
  const after = query.get("after") || undefined;
  switch (`${method} ${[what, id && "x", part, thread && "x", action].filter(Boolean).join("/")}`) {
    case "GET health": return { ok: true };
    case "GET busy": return { busy: busy() };
    case "GET state": return state();
    case "GET analytics": return getCampaignAnalytics();
    case "POST sync": return syncCampaigns();
    case "POST check": return { run: await startCheck() };
    case "POST test": return { run: await startTest(body) };
    case "GET runs": return listRuns();
    case "GET runs/x": return (/^\d{1,9}$/.test(id) && (await getRun(Number(id)))) || missing("run");

    case "GET campaigns/x": return requireCampaign(id);
    case "PUT campaigns/x": return saveCampaign(id, body);
    case "GET campaigns/x/leads": await requireCampaign(id); return listCampaignLeads(id, { after, search: query.get("search")?.trim().slice(0, 200) || undefined });
    case "GET campaigns/x/threads": return listThreads(id, after);
    case "GET campaigns/x/threads/x": return readThread(id, thread);
    case "PUT campaigns/x/threads/x": return setThreadStatus(id, thread, body.status);
    case "POST campaigns/x/threads/x/draft": return writeReply(id, thread, { body: body.body, send: false });
    case "POST campaigns/x/threads/x/send": return writeReply(id, thread, { body: body.body, send: true });
    default: return missing("page");
  }
}

function missing(what: string): never {
  throw new NotFound(`There is no such ${what}.`);
}

async function state() {
  const [campaigns, needs, runs, spent] = await Promise.all([loadCampaigns(), countNeedsYou(), listRuns(), spending()]);
  return {
    connected: instantlyConnected(),
    campaigns: campaigns.map(({ playbook, ...c }) => ({ ...c, ready: playbookReady(playbook), needsYou: needs.get(c.id) ?? 0 })),
    runs,
    spent: { ...spent, limit24h: coreEnv().DAILY_LIMIT_USD },
  };
}

async function startCheck(): Promise<number> {
  if (!(await loadCampaigns()).some((c) => c.mode !== "off" && playbookReady(c.playbook))) throw new Error("No campaign is set to draft or send.");
  return startRun((onStart) => checkInbox(onStart));
}

function readHistory(value: unknown): ThreadMessage[] {
  if (!Array.isArray(value)) return [];
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
  return value.filter(isBody).filter((m) => (m.direction === "inbound" || m.direction === "outbound") && typeof m.body === "string" && m.body)
    .map((m) => ({ direction: m.direction as ThreadMessage["direction"], from: text(m.from, 300), subject: text(m.subject, 500), body: text(m.body, 8000), timestamp: text(m.timestamp, 40) })).slice(-12);
}

/** Asks the agent about a made-up message. `playbook` is the text in the editor, saved or not; without it, `campaign`'s own. */
async function startTest(body: Body): Promise<number> {
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 8000) : "");
  const playbook = typeof body.playbook === "string" ? body.playbook.slice(0, 60_000) : typeof body.campaign === "string" ? (await requireCampaign(body.campaign)).playbook : "";
  if (!playbook.trim()) throw new Error("Send playbook, or campaign to use the saved one.");
  if (!text(body.message).trim()) throw new Error("Write a message to test the playbook with.");
  const limitUsd = await left();
  return startRun((onStart) => withRun({ kind: "test", label: text(body.message).replace(/\s+/g, " ").slice(0, 100), limitUsd, onStart }, ({ budget }) =>
    testPlaybook({ playbook, history: readHistory(body.history), inbound: { from: text(body.from), subject: text(body.subject), body: text(body.message) }, budget })));
}
