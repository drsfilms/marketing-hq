// The Slack app a team makes for its own workspace, from slack-manifest.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** "Marketing Agent" → "marketing-agent": the bot's @handle. */
export const handleOf = (name) => String(name).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "agent";

/** Slack's "create an app from this manifest" link. `site` is where Slack sends its events. */
export function slackLink({ name, site }) {
  const m = JSON.parse(fs.readFileSync(path.join(here, "..", "slack-manifest.json"), "utf8"));
  const handle = handleOf(name);
  m.display_information.name = name;
  m.features.bot_user.display_name = handle;
  m.settings.event_subscriptions.request_url = `${site}/slack/events`;
  m.settings.interactivity.request_url = `${site}/slack/actions`;
  return { name, handle, manifest: m, url: `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(m))}` };
}
