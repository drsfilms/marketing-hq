// The app's timezone and the daily run's hour come from app.json (the `daily` job), so that file is the one place to
// change them. APP_TIMEZONE overrides the timezone.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const job = JSON.parse(fs.readFileSync(path.join(here, "..", "app.json"), "utf8")).jobs.find((j) => j.name === "daily");

const valid = (tz) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } };
export const TIMEZONE = [process.env.APP_TIMEZONE, job.timezone, "America/New_York"].find((t) => t && valid(t));

const [minute, hour] = job.cron.split(" ").map(Number);
const short = new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, timeZoneName: "short" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value || TIMEZONE;
// "7am EST"
export const DAILY_LABEL = `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, "0")}` : ""}${hour < 12 ? "am" : "pm"} ${short}`;

// YYYY-MM-DD in the app's timezone.
export const todayLocal = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: TIMEZONE });
