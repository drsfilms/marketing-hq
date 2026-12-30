// Sign-ins (a Google refresh token, a Fireflies / Fathom / Granola API key) are kept in Postgres, encrypted. The key
// is the app's secret TOKEN_KEY (any random text of 32 characters or more, set once), so a database dump, a backup
// or a SQL query shows nothing usable. AES-256-GCM, a new random nonce per value, and the connection it belongs to
// bound in, so values cannot be swapped.
import crypto from "node:crypto";

const PREFIX = "enc:v1:";
export const NO_KEY = "The key that protects saved sign-ins is not set. Set the secret TOKEN_KEY to a random text of 32 characters or more (`node shared/web/app.mjs secret <app dir> TOKEN_KEY`).";

const key = (use) => {
  const k = String(process.env.TOKEN_KEY || "").trim();
  return k.length < 32 ? null : crypto.createHash("sha256").update(`ai-crm ${use} v1\n${k}`).digest();
};
const need = (use) => key(use) || (() => { throw Object.assign(new Error(NO_KEY), { code: 503 }); })();
export const vaultReady = () => key("connections") !== null;

export function seal(plain, label) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", need("connections"), iv);
  c.setAAD(Buffer.from(String(label)));
  const body = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return PREFIX + [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}
/** The value back, or null when it cannot be read (no key, another key, a changed or moved value). */
export function unseal(stored, label) {
  const k = key("connections");
  if (!k || !String(stored || "").startsWith(PREFIX)) return null;
  try {
    const [iv, tag, body] = stored.slice(PREFIX.length).split(".").map((x) => Buffer.from(x, "base64url"));
    const c = crypto.createDecipheriv("aes-256-gcm", k, iv);
    c.setAAD(Buffer.from(String(label)));
    c.setAuthTag(tag);
    return Buffer.concat([c.update(body), c.final()]).toString("utf8");
  } catch { return null; }
}

// A signed note that goes to Google and comes back with the person: who asked for the sign-in, good for 15 minutes.
const mac = (t) => crypto.createHmac("sha256", need("state")).update(t).digest("base64url");
export function signState(member_id) {
  const t = `${member_id}.${Date.now() + 15 * 60e3}.${crypto.randomBytes(9).toString("base64url")}`;
  return `${t}.${mac(t)}`;
}
export function readState(s) {
  const parts = String(s || "").split("."), got = Buffer.from(parts.pop() || ""), want = Buffer.from(mac(parts.join(".")));
  if (parts.length !== 3 || got.length !== want.length || !crypto.timingSafeEqual(got, want) || Number(parts[1]) < Date.now()) return null;
  return { member_id: Number(parts[0]) };
}
