/** Plain-English line for one tool call (shown in Slack while the agent works). No commands, no paths. */
export function summarize(name, input = {}) {
  const cut = (s, n = 120) => {
    const t = String(s ?? "").replace(/[`*_~]/g, "").replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  };
  const base = (p) => String(p || "").split("/").filter(Boolean).pop() || "a file";
  const host = (u) => {
    try {
      return new URL(u).hostname.replace(/^www\./, "");
    } catch {
      return "a web page";
    }
  };
  const tool = String(name).replace(/^mcp__[^_]+__/, "").replace(/^mcp__/, "");
  switch (name) {
    case "Bash":
      return input.description ? cut(input.description) : guessCommand(String(input.command || ""));
    case "Read":
      return `Reading ${base(input.file_path)}`;
    case "Write":
      return `Writing ${base(input.file_path)}`;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `Editing ${base(input.file_path || input.notebook_path)}`;
    case "Glob":
      return "Looking for files";
    case "Grep":
      return input.pattern ? `Searching files for "${cut(input.pattern, 40)}"` : "Searching files";
    case "WebFetch":
      return `Reading ${host(input.url)}`;
    case "WebSearch":
      return input.query ? `Searching the web for "${cut(input.query, 60)}"` : "Searching the web";
    case "Task":
    case "Agent":
      return input.description ? `Helper: ${cut(input.description, 80)}` : "Starting a helper";
    case "Skill":
      return `Using the ${cut(input.skill || input.command, 40)} skill`;
    case "TodoWrite": {
      const now = (input.todos || []).find((t) => t.status === "in_progress");
      return now ? cut(now.activeForm || now.content) : "Planning the steps";
    }
    case "ToolSearch":
      return "Looking for the right tool";
    default:
      return `Using ${cut(tool.replace(/[_-]+/g, " "), 50)}`;
  }
}

/** Fallback when a Bash call has no description. */
export function guessCommand(cmd) {
  const c = cmd.trim();
  const tool = /\btools\s+([a-z-]+)/.exec(c)?.[1];
  if (tool) {
    if (/^(search|serp|answer|news)$/.test(tool)) return "Searching the web";
    if (/^(page|screenshot)$/.test(tool)) return "Reading a web page";
    if (/^(reddit|youtube|linkedin-posts|threads)/.test(tool)) return "Reading what people say";
    if (/^(company|companies|maps|linkedin-company|tech|funding|jobs)$/.test(tool)) return "Looking up companies";
    if (/^(people|profile|email|verify|phone)$/.test(tool)) return "Looking up people";
    if (/^(search-|analytics)/.test(tool)) return "Pulling your website's numbers";
    if (/^(keywords|volumes|rankings|traffic|competitors|top-pages|backlink)/.test(tool)) return "Checking search data";
    if (tool === "ask-ai") return "Asking an AI assistant";
    if (tool === "image") return "Making a picture";
    if (tool === "transcribe") return "Writing down what is said";
    return "Looking things up";
  }
  if (/^(curl|wget)\b/.test(c)) return "Calling a web service";
  if (/^(python3?|node|npx|tsx)\b/.test(c)) return "Running a script";
  if (/^(npm|pnpm|pip3?|apt(-get)?)\s+(i|install|add)\b/.test(c)) return "Installing software";
  if (/^(ls|find|tree|du)\b/.test(c)) return "Looking at files";
  if (/^(cat|head|tail|less|wc|jq)\b/.test(c)) return "Reading a file";
  if (/^(grep|rg)\b/.test(c)) return "Searching files";
  if (/^(mkdir|cp|mv|rm|touch|tar|unzip|zip)\b/.test(c)) return "Organizing files";
  if (/^git\b/.test(c)) return "Working with code history";
  if (/^(sleep)\b/.test(c)) return "Waiting";
  return "Working on it";
}
