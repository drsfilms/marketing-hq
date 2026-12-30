// The Slack bot token and signing secret a person pastes on the setup page are kept in Postgres, encrypted. The
// key is the app's secret TOKEN_KEY (any random text of 32 characters or more, set once). So a database dump, a
// backup or a SQL query shows nothing usable; reading a value needs the database and the secret together.
// AES-256-GCM, a new random nonce per value, and the field name bound in, so values cannot be swapped.
import crypto from "node:crypto";

const PREFIX = "enc:v1:";
export const NO_KEY =
  "The key that protects saved tokens is not set. Set the secret TOKEN_KEY to a random text of 32 characters or more (`node shared/web/app.mjs secret <app dir> TOKEN_KEY`), or set SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET as secrets.";

function key() {
  const k = String(process.env.TOKEN_KEY || "").trim();
  if (k.length < 32) return null;
  return crypto.createHash("sha256").update(`slack tokens v1\n${k}`).digest();
}

export const vaultReady = () => key() !== null;
export const isSealed = (v) => typeof v === "string" && v.startsWith(PREFIX);

export function seal(plain, label) {
  const k = key();
  if (!k) throw Object.assign(new Error(NO_KEY), { status: 503 });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", k, iv);
  c.setAAD(Buffer.from(String(label)));
  const body = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return PREFIX + [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

/** The value back, or null when it cannot be read (no key, another key, a changed or moved value). */
export function unseal(stored, label) {
  const k = key();
  if (!k || !isSealed(stored)) return null;
  try {
    const [iv, tag, body] = stored.slice(PREFIX.length).split(".").map((x) => Buffer.from(x, "base64url"));
    const c = crypto.createDecipheriv("aes-256-gcm", k, iv);
    c.setAAD(Buffer.from(String(label)));
    c.setAuthTag(tag);
    return Buffer.concat([c.update(body), c.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * What was pasted on the setup page: { bot, secret, unreadable }.
 * unreadable = a value is stored but this service cannot read it (the key is missing or was replaced):
 * the person pastes both again.
 */
export async function readSlackTokens(d) {
  const row = (await d.q("select bot_token, signing_secret from slack_tokens where id = 1")).rows[0] || {};
  const bot = unseal(row.bot_token, "bot_token");
  const secret = unseal(row.signing_secret, "signing_secret");
  return { bot, secret, unreadable: Boolean((row.bot_token && bot === null) || (row.signing_secret && secret === null)) };
}

/** Save the pair, encrypted. Throws NO_KEY (status 503) without the key. */
export async function saveSlackTokens(d, { bot, secret, team = null, teamId = null, appId = null }) {
  await d.q(
    `insert into slack_tokens (id, bot_token, signing_secret, team, team_id, app_id, updated_at) values (1, $1, $2, $3, $4, $5, now())
     on conflict (id) do update set bot_token = excluded.bot_token, signing_secret = excluded.signing_secret, team = excluded.team,
       team_id = excluded.team_id, app_id = excluded.app_id, updated_at = now()`,
    [seal(bot, "bot_token"), seal(secret, "signing_secret"), team, teamId, appId],
  );
}
