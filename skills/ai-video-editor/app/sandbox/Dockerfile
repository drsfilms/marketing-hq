# The render machine: ffmpeg, bash and curl. render.mjs sends each one a script and reads its results.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates curl ffmpeg && rm -rf /var/lib/apt/lists/*
