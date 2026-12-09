FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp

RUN useradd -m -u 1000 user
USER user
WORKDIR /home/user/app

COPY --chown=user server.ts .

EXPOSE 10000
CMD ["deno", "run", "--allow-net", "--allow-run", "--allow-env", "--allow-read", "--allow-write=/tmp", "server.ts"]