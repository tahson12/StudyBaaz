FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates git python3 python3-pip python3-venv \
    && rm -rf /var/lib/apt/lists/*

COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -U yt-dlp bgutil-ytdlp-pot-provider

ENV PATH="/opt/venv/bin:${PATH}"

RUN git clone --depth 1 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil \
    && cd /opt/bgutil/server && npm ci && npx tsc

RUN useradd -m -u 1000 user
USER user
WORKDIR /home/user/app

COPY --chown=user server.ts .

EXPOSE 10000
CMD ["sh", "-c", "node /opt/bgutil/server/build/main.js & sleep 2 && deno run --allow-net --allow-run --allow-env --allow-read --allow-write=/tmp server.ts"]
