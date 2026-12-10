# 5. Date rules in their own file

Date: 2026-12-06
Status: Accepted
Amends: ADR 0003

## Context

ADR 0003 put every Account key in `config.env`, which only the human edits. The date limits (`NOTIFY_ON_DATE_BEFORE`, `EARLIEST_DATE_SHIFT`) and the new excluded dates (ADR 0002) change on short notice, and the bot changes them on request (Telegram commands `/exclude`, `/include`, `/before`, `/mindays`). If the bot wrote `config.env` it would share a file with the human, risking lost comments and colliding edits.

## Decision

- **Date rules.** Excluded dates, the latest date (`notifyBefore`) and the minimum days from today (`earliestDateShift`) are the Account's Date rules.
- **Own file.** They live in `date-rules.json` in the Account folder:
  ```json
  {"excludedDates": [{"from": "2027-01-10", "to": "2027-01-20"}], "notifyBefore": "2027-06-01",
   "earliestDateShift": 2, "updatedAt": "…", "updatedBy": "…"}
  ```
  `notifyBefore` may be `null` (no limit besides the booked appointment). Writes are atomic (temp file and rename), and ranges that have ended are dropped on every write. The file is re-read at the start of every check, so a change applies from the next check. Editing it by hand stays possible as a fallback.
- **One owner per key.** `config.env` keeps the login, schedule, facility and chat keys. The Date rules are read only from `date-rules.json`.
- **Upgrade.** On the first start with no `date-rules.json`, `NOTIFY_ON_DATE_BEFORE` and `EARLIEST_DATE_SHIFT` (and `EXCLUDED_DATES`, if present) are copied from `config.env` into it, with one Telegram message. After that, those keys in `config.env` are ignored with a warning, not refused.
- **Defaults.** Without the file: no exclusions, `notifyBefore: null`, `earliestDateShift: 2`.
- **Fail closed.** An invalid `date-rules.json` skips checks with one alert per distinct error, like an invalid `config.env`. The bot never overwrites an invalid file: Date rule commands are refused until it is fixed or deleted.

## Consequences

- ADR 0003's rules ("every Account key is required", "an unknown key is an error") no longer apply to the old date keys. The rest of ADR 0003 stands.
- Backups of the Account folder include `date-rules.json`; restoring an old `config.env` no longer restores old date limits.
