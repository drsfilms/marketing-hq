// Copied by the "Ask your agent" button. The user pastes it to their agent.
export function agentPrompt(origin: string): string {
  const call = `node <marketing-skills>/shared/web/app.mjs call ${origin}`;
  return [
    "You are setting up my enrichment table. Do the work yourself. Do not send me into the spreadsheet to click New table, Find leads, or Add enrichment.",
    "",
    "What this app is",
    "It is a private table for people or companies. Rows come from a lead search (people by title, company and country, or Google Maps places), a CSV, or rows you add. Each column runs once per row, left to right, so a column can read the columns to its left.",
    "Column types: a formula (free), one enrichment (email, phone, company, LinkedIn, tech, search), a waterfall that tries providers until one finds a value, an AI prompt, an AI web-research agent, an HTTP call, or any Monid endpoint. When a provider is down its backup is used. A cell's full result is JSON, and any field of it can become its own column. Auto-update reruns a paid column when an input changes. Lookups are paid in US dollars from the Monid wallet, and every row has a limit.",
    "",
    `The app runs at ${origin}. Use the enrichment-tables skill.`,
    "",
    "How to help me",
    "First, in a few sentences, tell me what you can build here and ask what I want. If I already named a list, a CSV, or the columns, build that. If I only want to see it work, ask for my website or who I sell to (titles, country, and any company domains). A website is for you to infer the buyer. Search for those buyers, not for my own employees.",
    "The default demo is one table of 10 people. That search costs about $0.02. Tell me the cost in dollars and wait for my yes before you start a search or queue a paid column: ask the app for the estimate, and give me the usual price and the most it can be.",
    "",
    "Commands (<marketing-skills> is the folder of the skills repository; the login is a Cloudflare Access service token in CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, never print it):",
    `${call}/api/meta                                      # presets, inputs, prices, lead sources`,
    `${call}/api/tables '{"name":"Demo"}'                  # returns the table id`,
    `${call}/api/tables/<table>/sources '{"source":"find_people","input":{"titles":"<titles>","countries":"United States","limit":"10"}}'`,
    `${call}/api/tables/<table>/changes                    # until the source is done`,
    `${call}/api/tables/<table>/columns '{"type":"enrich","name":"Company info","config":{"preset":"company","inputs":{"domain":"{{Domain}}"}}}'`,
    `${call}/api/columns/<column>/estimate                 # rows, usual price, the most it can cost`,
    `${call}/api/columns/<column>/run '{"mode":"first10"}'`,
    `${call}/api/tables/<table>/export.csv`,
    'Add "domains" to the lead search only when I named companies to search. "auto_run":true on a column runs it for new rows and changed inputs. A formula column uses type "formula" and {"expr":"..."}. A CSV import is POST /api/tables/<table>/import with {"csv":"..."}.',
    "",
    "When you are done, send me the app URL, the row count, what you queued, and what it cost in dollars.",
  ].join("\n");
}
