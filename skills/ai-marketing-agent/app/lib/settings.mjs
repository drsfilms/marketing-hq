// Settings an admin changes on the status page or through /api/settings, without a deploy.
// A value in the settings table wins, then an environment variable, then the default.
export const MODELS = ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"];
export const KEYS = {
  name: { env: "AGENT_NAME", def: "Marketing Agent", help: "the agent's name in Slack and on this page" },
  model: { env: "MODEL", def: "claude-sonnet-5-6", help: `the model that does the work: ${MODELS.join(", ")} (cheapest first)` },
  run_limit: { env: "RUN_LIMIT_USD", def: "3", help: "US dollars one request may spend on models and tools" },
  day_limit: { env: "DAY_LIMIT_USD", def: "20", help: "US dollars a day (UTC); no new request starts after that" },
  actions: { env: "ALLOW_ACTIONS", def: "off", help: "on = the agent may use tools that act outside: send, post, buy, change or delete" },
  allowed: { env: "ALLOWED_USERS", def: "", help: "Slack user ids, comma separated; when set, only they can use the agent" },
  guests: { env: "ALLOW_GUESTS", def: "off", help: "on = guests and Slack Connect users may use the agent" },
  site: { env: "PUBLIC_URL", def: "", help: "this app's public https address, where Slack sends its events (found on the first page view)" },
  slack_app: { env: "SLACK_APP_ID", def: "", help: "the Slack app's ID (A0…, in its api.slack.com address), for direct links to its pages" },
};

const TTL_MS = 10_000;
const cache = new WeakMap();

export function validate(key, value) {
  if (!Object.hasOwn(KEYS, key)) throw new Error(`unknown setting "${key}" (one of: ${Object.keys(KEYS).join(", ")})`);
  const v = String(value ?? "").trim();
  switch (key) {
    case "name":
      if (!v || v.length > 35 || /[\r\n<>@#]/.test(v)) throw new Error("name is 1 to 35 characters, without < > @ #");
      return v;
    case "model":
      if (!MODELS.includes(v)) throw new Error(`model must be one of ${MODELS.join(", ")}`);
      return v;
    case "run_limit":
    case "day_limit": {
      const n = Number(v);
      if (!v || !Number.isFinite(n) || n <= 0 || n > 1000) throw new Error(`${key} is a number of US dollars, above 0 and at most 1000`);
      return String(n);
    }
    case "guests":
    case "actions":
      if (!["on", "off"].includes(v)) throw new Error(`${key} must be on or off`);
      return v;
    case "slack_app":
      if (v && !/^A[A-Z0-9]{6,20}$/.test(v)) throw new Error("slack_app is the app ID from the Slack address (api.slack.com/apps/<app ID>/…)");
      return v;
    case "site": {
      const s = v.replace(/\/$/, "");
      if (s && !/^https:\/\/[^\s/]+$/.test(s) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(s)) throw new Error("site must look like https://host");
      return s;
    }
    default: {
      const ids = v.split(",").map((x) => x.trim()).filter(Boolean);
      for (const id of ids) if (!/^[UW][A-Z0-9]{5,}$/.test(id)) throw new Error(`"${id}" is not a Slack user id (they look like U0123ABCD)`);
      return ids.join(",");
    }
  }
}

/** { name, model, runLimit, dayLimit, actions, allowed: [ids], guests, site, slackApp } */
export async function getSettings(d, { fresh = false } = {}) {
  const hit = cache.get(d);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const { rows } = await d.q("select key, value from settings");
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const raw = {};
  for (const [k, { env, def }] of Object.entries(KEYS)) {
    raw[k] = stored[k];
    if (raw[k] != null) continue;
    raw[k] = def;
    // a wrong value in the environment must not switch a limit off
    if (process.env[env]?.trim()) try { raw[k] = validate(k, process.env[env]); } catch (e) { console.log(`${env} is ignored: ${e.message}`); }
  }
  const value = {
    name: raw.name,
    model: raw.model,
    runLimit: Number(raw.run_limit),
    dayLimit: Number(raw.day_limit),
    actions: raw.actions === "on",
    allowed: raw.allowed.split(",").filter(Boolean),
    guests: raw.guests === "on",
    site: raw.site,
    slackApp: raw.slack_app,
  };
  cache.set(d, { at: Date.now(), value, raw });
  return value;
}

/** Every setting with its value and what it does, for the status page. */
export async function listSettings(d) {
  await getSettings(d, { fresh: true });
  const { raw } = cache.get(d);
  return Object.entries(KEYS).map(([key, { help }]) => ({ key, value: raw[key], help }));
}

export async function setSetting(d, key, value) {
  const v = validate(key, value);
  await d.q(
    `insert into settings (key, value) values ($1, $2)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [key, v],
  );
  cache.delete(d);
  return v;
}
