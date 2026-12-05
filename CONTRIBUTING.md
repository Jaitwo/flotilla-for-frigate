# Contributing

Bug reports, new notification channels and fixes for other Frigate versions are all welcome.

## Setup

```console
npm install
npm test
```

Node.js 22 or later. There is no build step and one runtime dependency; please keep it that way unless there is a strong reason.

## How the code is laid out

| File | What it does |
|---|---|
| `src/frigate.js` | Talks to one Frigate instance and normalizes its answers into a snapshot |
| `src/health.js` | Pure rules: a snapshot in, a list of problems out |
| `src/alerts.js` | Pure state machine: when a problem is worth announcing, reminding about, or closing |
| `src/notify.js` | Sends notices to Telegram, ntfy or a webhook |
| `src/poller.js` | The loop that ties those together and saves state |
| `src/server.js`, `src/web/` | The dashboard, JSON view, metrics and liveness check |
| `src/config.js` | Reads and checks `config.yml` |

## Rules

- **Read-only towards Frigate.** After the login, Flotilla only sends `GET` requests. A change that writes to Frigate will not be merged.
- **No video or images.** Do not add requests for streams, snapshots, clips or recordings, or anything that stores them.
- **No secrets in logs or errors.** A Telegram URL contains the bot token; an error message must never include it, a password or a session cookie. There are tests for this: add one when you add a channel.
- **No real data in the repository.** Tests, fixtures, issues and pull requests use invented camera names, addresses and credentials. Never paste a real `config.yml`, a real `/api/config` answer, or a screenshot that shows people or a real site.
- **Every rule gets a test**, including the case where it must stay quiet.
- **Unknown is not a fault.** If Frigate does not report a field, treat it as unknown. A false alarm at 3 a.m. costs more than a missing nicety.

## Adding a notification channel

Add its required settings to `NOTIFIERS` in `src/config.js`, build its request in `src/notify.js`, document it in the README table, and extend `test/notify.test.js` (including the failure case).

## Reporting a problem with a Frigate version

Say which Frigate version, and include the relevant part of `/api/stats` with camera names and addresses replaced. `flotilla --check` output helps too.
