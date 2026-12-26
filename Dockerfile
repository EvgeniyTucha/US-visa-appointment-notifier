# US visa appointment bot (docs/adr/0004). Builds on linux/amd64 and linux/arm64:
# Debian's chromium package replaces Puppeteer's bundled Chrome, which is x86-only.
FROM node:24-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-liberation ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    NODE_ENV=prod \
    DATA_DIR=/data

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Code only: config, state and logs live in the /data mount, never next to the code.
COPY *.js ./

# Fixed non-root UID/GID so the host can own ./data (chown -R 10001:10001 data).
RUN groupadd --gid 10001 bot \
    && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/bot --shell /usr/sbin/nologin bot \
    && mkdir -p /data && chown 10001:10001 /data
USER 10001:10001

VOLUME ["/data"]

# Fails when /data/state/heartbeat is older than 2 x NEXT_SCHEDULE_POLL_MIN + 30 min.
# The bot's own watchdog exits at the same point, so the restart policy recovers it.
HEALTHCHECK --interval=5m --timeout=30s --start-period=5m --retries=1 CMD ["node", "healthcheck.js"]

CMD ["node", "index.js"]
