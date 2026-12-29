# What a coding agent finds when a test starts: Node, Python, git and the agent programs. The Cursor CLI has no versioned
# package; lib/sandbox.mjs installs it for a Cursor test.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates curl git jq python3-pip python3-venv && rm -rf /var/lib/apt/lists/*
RUN npm i -g --no-fund --no-audit @openai/codex@0.180.0
WORKDIR /opt/agent
RUN npm init -y >/dev/null && npm i --no-fund --no-audit @anthropic-ai/claude-agent-sdk@0.3.358
COPY *.mjs ./
