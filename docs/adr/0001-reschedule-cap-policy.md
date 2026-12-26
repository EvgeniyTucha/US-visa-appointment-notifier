# 1. Reschedule cap policy

Date: 2026-12-05
Status: Accepted

## Context

The portal allows 3 Reschedules per appointment (cancellations included) and then locks the appointment permanently. The remaining count ("You have N remaining attempt(s)") appears only on the Scheduling Limit Warning at `GET /appointment`, and reading it does not use up a Reschedule. Until now the bot stopped after its first confirmed Reschedule and never used the count.

## Decision

- **Source of truth.** The portal count is authoritative. On each Check the bot reads it and uses whichever is lower: the portal count, or limit − Reschedules counted in the log. When the two disagree, it sends a Telegram alert.
- **Read every Check.** The count is read on every Check (one extra GET, which spends nothing) and read again right before the POST.
- **Unconfirmed counts as spent.** A POST whose outcome can't be verified is logged as `unconfirmed`. It counts as spent and blocks further automatic Reschedules until the next portal reading settles it. If the count didn't drop, the Reschedule is released and the mismatch is reported.
- **Reserve.** `RESERVE` is an env var, default 1. Startup refuses any value below 1. The limit itself isn't configured; it comes from the portal.
- **Notify-only mode.** When remaining ≤ Reserve, or the count can't be read (fail closed), the bot keeps running Checks but never POSTs. It sends a Telegram alert for qualifying dates, using the same filters as an automatic Reschedule, and only when a date is earlier than the last one already alerted for the current booked date (`alertedDate`).
- **Manual Reschedules.** A drop in the portal count, or a booked date that changed without the bot doing it, is logged as `manual-reschedule` and sent as an alert. The new booked date becomes the comparison point.
- **No stop after the first Reschedule.** The bot may make up to limit − Reserve automatic Reschedules. A cool-down of `RESCHEDULE_COOLDOWN_HOURS` (default 12) follows any `rescheduled`, `unconfirmed` or `manual-reschedule` entry.
- **Log as state.** Every log entry carries `remaining` (number or `null`) and `bookedDate`. Log-counted Reschedules are `rescheduled` + `unconfirmed` + `manual-reschedule` entries since the last `reset` entry, which `npm run reset-cap` appends. Older entries stay valid. `dry-run` entries never count toward the cap.
- **Dry run.** The dry-run message includes the remaining count, the Reserve, and whether the bot would reschedule and why.

## Consequences

- A lost or reused log can't make the bot spend the Reserve, because the portal count limits it. A wrongly high portal reading can't either, because the log count limits it.
- A portal text change (the count stops being readable) turns automatic rescheduling off rather than on.
- Clearing the log by hand after each Reschedule is no longer the normal workflow. `reset-cap` replaces it for a new appointment or Account.
- Tracking the cap per Account is left to the multiple-Accounts work.
