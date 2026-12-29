# What the agent finds in its sandbox: Node, Python with the usual data packages, ffmpeg, git, and `tools`, its way to
# every outside service. Keep the versions of the card packages the same as in the app's package.json.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates curl ffmpeg fonts-dejavu-core git jq procps python3-pip python3-venv ripgrep unzip zip && rm -rf /var/lib/apt/lists/*
RUN pip install --break-system-packages --no-cache-dir pandas requests openpyxl matplotlib beautifulsoup4 lxml
WORKDIR /opt/agent
RUN npm init -y >/dev/null && npm i --no-fund --no-audit @anthropic-ai/claude-agent-sdk@0.3.358 zod@4 chat@4.45.0 @json-render/core@0.23.2 @json-render/chat@0.23.2
COPY *.mjs ./
RUN printf '#!/bin/sh\nexec node /opt/agent/tools.mjs "$@"\n' >/usr/local/bin/tools && chmod +x /usr/local/bin/tools
