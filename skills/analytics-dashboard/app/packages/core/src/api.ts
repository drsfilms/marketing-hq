import { deleteBoard, readBoard, saveBoard, sourceOf, state } from "./boards";
import { busy, deleteDataset, Gone, importCsv } from "./sources/datasets";
import { canWrite } from "./sources/postgres";

// Everything the page does, as JSON. The page and `app.mjs call` use the same addresses.

type Body = Record<string, unknown>;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function handleApi(method: string, url: URL, input: unknown): Promise<Response> {
  const body: Body = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Body) : {};
  try {
    const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "").split("/").map(decodeURIComponent);
    return Response.json(await route(method, path, url.searchParams, body), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (!(error instanceof Gone)) console.error(`${method} ${url.pathname}: ${messageOf(error)}`);
    return Response.json({ error: messageOf(error) }, { status: error instanceof Gone ? 404 : 400 });
  }
}

const number = (value: string): number => {
  if (!/^\d{1,9}$/.test(value)) throw new Gone("Not found.");
  return Number(value);
};

async function route(method: string, [what, id = "", ...rest]: string[], query: URLSearchParams, body: Body): Promise<unknown> {
  if (rest.length) throw new Gone("There is no such page.");
  switch (`${method} ${what}${id && "/x"}`) {
    case "GET health": return { ok: true };
    case "GET busy": return { busy: busy() };
    case "GET state": return state();

    case "GET tables/x": return sourceOf(id).tables();
    case "GET fields/x": return sourceOf(id).fields(query.get("table") ?? "");
    case "GET database": return { canWrite: await canWrite() };

    case "GET boards/x": return readBoard(id === "sample" ? id : number(id), { start: query.get("start") ?? undefined, end: query.get("end") ?? undefined, fresh: query.has("fresh") });
    case "POST boards": return saveBoard(body);
    case "PUT boards/x": return saveBoard(body, number(id));
    case "DELETE boards/x": return deleteBoard(number(id));

    case "POST datasets": return importCsv(body);
    case "PUT datasets/x": return importCsv(body, number(id));
    case "DELETE datasets/x": return deleteDataset(number(id));
    default: throw new Gone("There is no such page.");
  }
}
