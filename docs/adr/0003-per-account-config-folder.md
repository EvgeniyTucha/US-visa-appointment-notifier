# 3. Per-Account config folder

Date: 2026-12-05
Status: Accepted

## Context

All settings lived in one `.env`, read once at startup: the portal login and the date limits needed a restart to change, and the bot's state (`dates.csv`, later `attempt-log.jsonl`) sat next to the code, where a fresh checkout or a container rebuild loses it. The bot is also meant to serve several Accounts later.

## Decision

- **Layout.** Each Account has a folder `<DATA_DIR>/accounts/<account-id>/` (`DATA_DIR` defaults to `./data`). `<account-id>` is a short name chosen by the human, used in logs and Telegram messages. Everything that belongs to the Account lives there:
  ```
  <DATA_DIR>/accounts/<account-id>/
    config.env  attempt-log.jsonl  dates.csv  screenshots/
  <DATA_DIR>/state/   # process-wide files
  ```
  `screenshots/` keeps the newest 50.
- **Format.** dotenv `KEY=value`, parsed with `dotenv` without touching `process.env`. Comments are allowed.
- **Split.** `config.env` holds `EMAIL`, `PASSWORD`, `COUNTRY_CODE`, `SCHEDULE_ID`, `FACILITY_ID`, `NOTIFY_ON_DATE_BEFORE`, `EARLIEST_DATE_SHIFT` and `NOTIFY_TG_CHAT_ID`. Everything else stays in the global env: `NODE_ENV`, `DATA_DIR`, `OPERATING_HOURS`, `NEXT_SCHEDULE_POLL_MIN`, `MAX_NUMBER_OF_POLL`, `NOTIFY_TG_TOKEN`, `RESERVE`, `RESCHEDULE_COOLDOWN_HOURS`.
- **No fallback.** `config.env` must contain every Account key; a missing or malformed key is an error naming the Account. Account keys in the global env are ignored, never read, because generic names like `PASSWORD` can collide with unrelated machine-wide variables.
- **Reload.** `config.env` is re-read at the start of every check. If it is invalid, that check is skipped (no login, no reschedule) and one Telegram alert names the Account and the error; checks keep retrying until it is fixed. An invalid file at startup stops the bot.
- **Single Account for now.** The bot uses the only folder in `accounts/`; zero or several folders stop startup. With none, the error lists the Account keys still found in `.env`.
- **One-time move.** On first start, an `attempt-log.jsonl` or `dates.csv` found in the app directory is moved into the Account folder, with one Telegram alert, so the reschedule history survives the upgrade.
- **Secrets.** `PASSWORD` is plaintext in the file, as in `.env` before. `data/` is git-ignored; a warning is logged when `config.env` is readable by group or others.

## Consequences

- Upgrading needs one manual step: move the Account keys from `.env` into `config.env`. The bot does not copy credentials itself.
- Account settings change without a restart.
- Backing up or removing an Account is one folder. Backups contain the password.
- Running several Accounts and the cap per Account are left for later; this layout is where they would build on.
