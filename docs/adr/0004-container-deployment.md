# 4. Container image and health

Date: 2026-12-05
Status: Accepted

## Context

ADR 0003 put each Account's files in `<DATA_DIR>/accounts/<account-id>/`. Running the bot in Docker needs an image that works on the hosts people actually have (x86 and ARM boxes), keeps all state in one mount, and recovers by itself when the process hangs: a stuck Chromium could leave the loop waiting forever with nothing noticing. Puppeteer's bundled Chrome is x86-only, and the loop killed stray browsers with `pkill -f chromium`, which also kills any other Chromium on the machine.

## Decision

- **Image.** `node:24-slim` (Debian) with Debian's `chromium` package; `PUPPETEER_SKIP_DOWNLOAD=true`, `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`; Puppeteer upgraded to current. The same Dockerfile builds on amd64 and arm64. Non-root UID/GID 10001, `DATA_DIR=/data`, code only in the image.
- **One mount.** Compose mounts `./data:/data`; config, attempt log, traces and screenshots all live there (ADR 0003). `env_file: .env` passes the global settings, `init: true` reaps Chromium's children.
- **Heartbeat.** The main loop touches `<DATA_DIR>/state/heartbeat` every iteration, including sleeps outside Operating hours. A Docker `HEALTHCHECK` (`healthcheck.js`) fails when it is older than 2 × `NEXT_SCHEDULE_POLL_MIN` + 30 min; an in-process watchdog exits the process at the same point (with one Telegram message), so `restart: unless-stopped` brings it back.
- **Shutdown.** SIGTERM and SIGINT stop the cron jobs, close any open browser and exit within Compose's 30 s grace period. A reschedule POST cut short is an unconfirmed reschedule, which the next check reconciles (ADR 0001).
- **Stops survive restarts.** An invalid attempt log stops checks; the process then stays up without checks, still beating, until a human restarts it, instead of exiting into a restart loop.
- **Own browsers only.** Each check closes the browser it opened; `pkill -f chromium` is removed.

## Consequences

- Puppeteer runs against the distro's Chromium rather than the one it was tested with; a dry run and `--capture-limit` are the smoke test after a Chromium bump.
- Backups of `data/` contain passwords and must be encrypted or skip `config.env`.
- How the image is built and shipped (local `--build`, a registry, CI) is left to whoever runs it.
