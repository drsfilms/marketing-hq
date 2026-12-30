// Copied by the "Ask your agent" button. The user pastes it to their agent.
export function agentPrompt(origin: string): string {
  const call = `node <marketing-skills>/shared/web/app.mjs call ${origin}`;
  return [
    "You are setting up my Post Engagers app. Do the work yourself. Do not send me into the app to paste a URL and click Scrape engagers or Start tracking.",
    "",
    "What this app is",
    "It turns LinkedIn engagement into a verified lead list. A post URL pulls the people who reacted or commented (up to 100 of each), one row per person, opens the profile, and finds a work email with Anymail Finder, then Data Legion, then Apollo, then Hunter, and checks it. When a source is down the app uses the next one. A LinkedIn profile can be watched daily: each morning the app pulls that profile's new posts through the same pipeline. The list is searchable and exports to CSV. There is no LinkedIn login. Lookups are paid in US dollars from the Monid wallet.",
    "",
    `The app runs at ${origin}. Use the post-engagers skill.`,
    "",
    "How to help me",
    "First, in a few sentences, tell me what you can build here and ask what I want. If I already gave a LinkedIn post URL or a profile URL, use that. Otherwise ask one question: a post to scrape once, or a profile to watch every morning.",
    "The first scrape uses a profile cap of 25 unless I name a different cap. Tell me the cost in dollars and wait for my yes before you queue anything. Plan on about $0.005 per post and $0.02 per person with an email: about $0.55 for 25 people. Put the amount I agree to in maxUsd; the scrape stops there. Do not raise the cap or track more than one profile until I agree.",
    "",
    "Commands (<marketing-skills> is the folder of the skills repository; the login is a Cloudflare Access service token in CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, never print it):",
    `${call}/api/jobs '{"url":"<post url>","maxProfiles":25,"maxUsd":1}'`,
    `${call}/api/tracked '{"url":"https://www.linkedin.com/in/<user>","backfillDays":7,"maxProfiles":25}'`,
    `${call}/api/jobs`,
    `${call}/api/tracked`,
    "Read /api/jobs until the job is done or failed. Adding a tracked profile starts its first check immediately.",
    "",
    "When you are done, send me the app URL, what you queued, the job counters (people, emails, verified), and what it cost (usd).",
  ].join("\n");
}
