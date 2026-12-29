import assert from "node:assert/strict";
import { agentPrompt } from "./prompt.ts";

const text = agentPrompt("https://post-engagers.example.com");
assert.match(text, /Do not send me into the app/);
assert.match(text, /post to scrape once, or a profile to watch/);
assert.match(text, /profile cap of 25/);
assert.match(text, /wait for my yes before you queue/);
assert.match(text, /app\.mjs call https:\/\/post-engagers\.example\.com\/api\/jobs '\{"url":"<post url>","maxProfiles":25,"maxUsd":1\}'/);
assert.match(text, /\/api\/tracked '\{"url":"https:\/\/www\.linkedin\.com\/in\/<user>","backfillDays":7,"maxProfiles":25\}'/);
console.log("ok");
