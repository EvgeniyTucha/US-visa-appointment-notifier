# US-visa-appointment-notifier

This is forked from [theoomoregbee/US-visa-appointment-notifier](https://github.com/theoomoregbee/US-visa-appointment-notifier) (thanks [theoomoregbee](https://github.com/theoomoregbee) for creating it!!).

I made some adjustments to fit on what I wanted, you can check the differences [here](https://github.com/theoomoregbee/US-visa-appointment-notifier/compare/main...jluiz20:US-visa-appointment-notifier:main), but the main ones are:

- changed time interval from milliseconds to minutes (I wanted to check every 15 minutes)
- closed the browser after each check (as I am using a bigger time internal, made more sense close it and always log in)
- ignore errors (catch and retry on next interval) (page can be in maintenance, for example)

## original readme

This is just a script I put together to check and notify me via email ([MailGun](https://www.mailgun.com/)) when there's an earlier date before my initial appointment date. It doesn't handle **rescheduling**.

```log
$ npm start
=====>>> Step: starting process with 250 tries left
=====>>> Step: logging in
=====>>> Step: checking for schedules
[{"date":"2023-02-08","business_day":true},{"date":"2023-04-26","business_day":true},{"date":"2023-10-11","business_day":true}]
=====>>> Step: starting process with 249 tries left
=====>>> Step: checking for schedules
[{"date":"2023-04-26","business_day":true},{"date":"2023-10-11","business_day":true}]
=====>>> Step: starting process with 248 tries left
=====>>> Step: checking for schedules
[{"date":"2023-10-11","business_day":true}]
=====>>> Step: sending an email to schedule for 2023-10-11
...
```

![email notification sample](./email-screen-shot.png)

## Telegram chatbot notification setup

- setup NOTIFY_TG_CHAT_ID and NOTIFY_TG_TOKEN
- you can get the NOTIFY_TG_CHAT_ID by sending a /start command to the bot @userinfobot


### Telegram commands

The bot answers commands sent from the Account's chat (`NOTIFY_TG_CHAT_ID`) and ignores every other chat:

| Command | What it does |
|---|---|
| `/pause` | Pause: no Checks until `/resume`. A Check already running finishes first. |
| `/pause 3h`, `/pause 90m`, `/pause 2d`, `/pause 2026-12-20` | Pause until then (a date means midnight at the start of that day); it ends on its own, with a message. |
| `/resume` | End the Pause. |
| `/status` | Paused or running, the next Check, any Login stop, and the stats of the last hour. |
| `/check` | A Dry run now: never reschedules and never counts toward the Reschedule limit. Works while paused and outside Operating hours; refused during a Login stop, while a Check runs, or within 10 minutes of the last Check. |
| `/rules` | The Date rules: Excluded dates, the latest date and the minimum days from today. |
| `/excluded` | The Excluded dates. |
| `/exclude 2027-01-10`, `/exclude 2027-01-10..2027-01-20`, `/exclude 2027-01-10, 2027-02-01..2027-02-03` | Never book these dates. Overlapping ranges are merged. Warns when they cover the Booked appointment: the bot only moves earlier, so a later date must be booked by hand. |
| `/include <same forms>` | Allow excluded dates again; may split a range. Says "nothing to remove" when none matched. |
| `/before 2027-06-01`, `/before none` | Only dates before this one (`none`: only the Booked appointment limits). A date after the Booked appointment is accepted but has no effect. |
| `/mindays 2` | Only dates at least this many days from today (0-60). |

Date rule changes apply at once, from the next Check, and every reply shows the new rules. They are kept in `<DATA_DIR>/accounts/<account-id>/date-rules.json` ([ADR 0005](docs/adr/0005-date-rules-file.md)), written only by the bot (atomically) and re-read every Check; ranges that have ended are dropped whenever it is written. You may edit it by hand as a fallback: `{"excludedDates": [{"from": "2027-01-10", "to": "2027-01-20"}], "notifyBefore": "2027-06-01", "earliestDateShift": 2, "updatedAt": "…", "updatedBy": "@name"}` (`notifyBefore` may be `null`). If it becomes invalid, Checks are skipped with one alert and Date rule commands are refused until it is fixed or deleted (deleted means the defaults: no exclusions, no latest date, 2 days).

The Pause is kept in `<DATA_DIR>/accounts/<account-id>/paused`, so it survives restarts. Hourly stats keep coming while paused (`Mode: paused since …`). Only one process may poll a bot token: a second one gets `409 Conflict`, stops its commands with one alert and keeps checking. Set `TELEGRAM_COMMANDS=off` for a local run while another instance of the bot is running. `--dry-run` and `--capture-limit` never poll.


## How it works

- Logs you into the portal
- checks for schedules by day
- If there's a date before your initial appointment, it notifies you via email
- If no dates found, the process waits `NEXT_SCHEDULE_POLL_MIN` minutes before the next check.

> see `config.js` or `.env.example` for values you can configure

## Configuration

Two files (see [docs/adr/0003-per-account-config-folder.md](docs/adr/0003-per-account-config-folder.md)):

- **Global settings** in `.env`: copy `.env.example` to `.env` and replace the values.
- **The Account** (portal login, schedule, Telegram chat) in `data/accounts/<account-id>/config.env`: copy `accounts/example/config.env.example` there. `<account-id>` is a short name of your choice. The file is re-read before every check, so edits apply without a restart.
- **The Date rules** in `data/accounts/<account-id>/date-rules.json` ([docs/adr/0005-date-rules-file.md](docs/adr/0005-date-rules-file.md)), also re-read before every check:
  ```json
  {"excludedDates": [{"from": "2027-01-10", "to": "2027-01-20"}], "notifyBefore": "2027-06-01", "earliestDateShift": 2}
  ```
  Each check takes the earliest available date that is not excluded, at least `earliestDateShift` days from today, before your booked appointment − 2 days and before `notifyBefore` (`null`: no limit), and fetches times only for that date ([docs/adr/0002-date-selection-and-excluded-dates.md](docs/adr/0002-date-selection-and-excluded-dates.md)). Without the file: no exclusions, no latest date, 2 days.

Everything the bot writes for the Account (`attempt-log.jsonl`, `dates.csv`, `traces/`, `captures/`, `screenshots/`) lives next to its `config.env`.

**Upgrading from the single `.env`:** move `EMAIL`, `PASSWORD`, `COUNTRY_CODE`, `SCHEDULE_ID`, `FACILITY_ID`, `NOTIFY_ON_DATE_BEFORE`, `EARLIEST_DATE_SHIFT` and `NOTIFY_TG_CHAT_ID` from `.env` into the Account's `config.env`. On the first start `NOTIFY_ON_DATE_BEFORE` and `EARLIEST_DATE_SHIFT` are copied from there into `date-rules.json`; delete them from `config.env` afterwards. On the first start an old `attempt-log.jsonl` or `dates.csv` in the app directory is moved into the Account folder.

### Reschedule-limit capture

```powershell
npm run capture-limit
```

Signs in once and opens the account, continue-actions and appointment pages, then the reschedule form behind the "Scheduling Limit Warning" (the same GET its Continue button sends), with plain page loads only: no form is submitted, nothing is sent to Telegram, and the attempt log is not touched. It writes `captures/limit-<timestamp>.json` in the Account folder with each page's URL, headings, any text mentioning remaining attempts, limits or rescheduling, and its form fields. Emails, long numbers and form values (other than `confirmed_limit_message`, `use_consulate_appointment_capacity`, `utf8`, `_method`, `commit`) are redacted, but names can't be detected automatically, so review the file before sharing it.

### Diagnostic traces

Every check that tries to reschedule, ends in an error, or is a dry run saves a trace to `traces/<start time>-<outcome>.json` in the Account folder (`rescheduled`, `error` or `dry-run`). Ordinary checks with no eligible slot save nothing. A trace lists, in order: the portal pages and JSON requests the bot made with their status codes and redirects, the earliest date and times found, the remaining attempts shown on the Scheduling Limit Warning, the fields and target of the reschedule POST and the portal's response, the booked date read back afterwards, any error with its stack, and redacted snapshots (headings, limit text, form fields) of the appointment pages and of whatever page was open when an error happened.

Traces use the same redaction as the limit capture (emails, long numbers and form values hidden) and are git-ignored, but review one before sharing it. Set `TRACE_KEEP` (default 200) to change how many of the newest are kept per Account.

### MailGun config values

You can create a free account with <https://www.mailgun.com/> which should be sufficient and use the provided sandbox domain on your dashboard. The `MAILGUN_API_KEY` can be found in your Mailgun dashboard, it starts with `key-xxxxxx`. You'll need to add authorised recipients to your sandbox domain for free accounts

## FAQ

- How do I get my facility ID - <https://github.com/theoomoregbee/US-visa-appointment-notifier/issues/3>
- How do I get my schedule ID - <https://github.com/theoomoregbee/US-visa-appointment-notifier/issues/8>, <https://github.com/theoomoregbee/US-visa-appointment-notifier/issues/7#issuecomment-1372565292>
- How to setup Mailgun Authorised recipients - <https://github.com/theoomoregbee/US-visa-appointment-notifier/issues/5>

## How to use it

- clone the repo
- run `npm i` within the cloned repo directory
- with latest portal updates new module is required, run
  `npm install puppeteer-extra puppeteer-extra-plugin-stealth node-telegram-bot-api`
- start the process with `npm start`
- `npm run dry-run` does one check that changes nothing: it reports the Candidate date, its times, the remaining reschedule attempts and whether the bot would reschedule, and opens the reschedule form without submitting it
- every failed check is classified as `login`, `portal-down`, `page-changed`, `timeout` or `unexpected` and alerted once per streak of the same kind (`page-changed`, `login` and `unexpected` at once, `timeout` after 5 in a row, `portal-down` never). Two rejected sign-ins in a row set a Login stop: the bot stops logging in, so the portal account is not locked, until `EMAIL`, `PASSWORD`, `COUNTRY_CODE` or `SCHEDULE_ID` in `config.env` changes
- Telegram gets hourly stats inside `OPERATING_HOURS` and a nightly summary 5 minutes after they end, built from the attempt log: checks by outcome, failures by kind, the best Candidate dates, the booked date, remaining attempts and the mode (auto, notify-only or stopped)
- the portal allows 3 reschedules per appointment and then locks it. The bot reads the remaining count on every check and never spends the last `RESERVE` (default 1) attempts itself; then it only notifies you about earlier dates. Each check is logged to the Account's `attempt-log.jsonl`; after booking a new appointment run `npm run reset-cap`. See [docs/adr/0001-reschedule-cap-policy.md](docs/adr/0001-reschedule-cap-policy.md)

## Running in Docker

```bash
mkdir -p data/accounts/<account-id>
cp accounts/example/config.env.example data/accounts/<account-id>/config.env   # then fill it in
cp .env.example .env                                                           # global settings
sudo chown -R 10001:10001 data
docker compose up -d --build
```

The image ([Dockerfile](Dockerfile)) builds on amd64 and arm64 with Debian's Chromium and runs as UID 10001. Everything the bot keeps is in the one mounted folder, `./data:/data`, so rebuilds keep the reschedule history. The loop touches `data/state/heartbeat` every iteration; the container is marked unhealthy, and the bot exits so `restart: unless-stopped` brings it back, when the heartbeat is older than 2 × `NEXT_SCHEDULE_POLL_MIN` + 30 min. `docker compose stop` closes the browser and exits cleanly. See [docs/adr/0004-container-deployment.md](docs/adr/0004-container-deployment.md).
