# 2. Date selection and excluded dates

Date: 2026-12-05
Status: Accepted

## Context

The bot spends at most limit − Reserve reschedules (2 of the portal's 3), so where each one goes matters. A check looked only at the single earliest date from `days/{FACILITY_ID}.json`. It fetched times for that date even when it was later than the booked appointment, and gave up if that date failed any rule, even when a later date in the same list would have qualified. There was no way to say "not these dates" (a trip, an exam).

The date list comes back whole in one request; only the times lookup costs a request per date.

## Decision

- **Excluded dates.** A list of ISO dates and inclusive ranges (`2026-03-10`, `2026-04-01..2026-04-07`), kept with the other Date rules in `date-rules.json` (ADR 0005). Past entries are ignored.
- **Selection rule.** From the full date list, drop every date that is excluded, earlier than today + `earliestDateShift`, not before booked appointment − 2 days, or not before `notifyBefore`. The earliest date left is the Candidate date. Filtering costs no requests.
- **One times lookup.** Times are fetched only for the Candidate date, and only when one exists. If it has no times (the slot was just taken), the check ends and the next check tries again with fresh data.
- **Same date for alerts and reschedules.** Notify-only alerts (ADR 0001) use the Candidate date, so an excluded date never triggers an alert. `alertedDate` tracks the Candidate date.
- **Earlier only.** Exclusions only filter where the bot may move. It never moves to a date later than the booked appointment, even when the booked appointment itself falls in an excluded range.
- **Logging.** The `earliest available date found:` line keeps reporting the raw earliest date, because the daily uptime statistic in `cronJob.js` reads it. A new line reports `selected date: X` or `selected date: none (reason)`. The attempt log records both (`earliestDate`, `candidateDate`); `dates.csv` records the Candidate date with its times. The dry-run message reports the Candidate date and why other dates were skipped.

## Consequences

- A reschedule can land on a date that is not the portal's earliest, when earlier ones are excluded or too soon.
- The closest-dates summary shows dates the bot could take, not raw availability; the raw earliest is still in the log.
- Moving the bot to a later date (e.g. out of an excluded week) would be a new decision that supersedes "earlier only".
