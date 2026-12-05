# Flotilla for Frigate

One health view and one set of alerts for several [Frigate](https://frigate.video) NVR instances. No Home Assistant, no Prometheus stack, nothing to install on the Frigate machines.

Frigate is built around a single instance. If you run one per floor, per building or per site, nobody tells you that the camera at the end of the third-floor corridor stopped sending video on Saturday night. Flotilla does.

```console
$ flotilla --check
OK       floor-1              Frigate 0.18.3, 6 cameras
PROBLEM  floor-2              Frigate 0.18.3, 6 cameras
         - floor-2: camera "hall_c" is sending no video (0 fps)
WARNING  lobby            Frigate 0.18.3, 2 cameras
         - lobby: /media/frigate/recordings is 88% full
PROBLEM  floor-3              no data: timed out after 10 s
```

An independent project. Not affiliated with, endorsed by or supported by Frigate, Inc.

## What it watches

Flotilla polls each instance's statistics over HTTP and tells you when:

| Problem | Level |
|---|---|
| An instance cannot be read: it is down, unreachable, or refuses the login | critical |
| An instance answers but its statistics have stopped updating (Frigate is hung) | critical |
| A camera is sending no video | critical |
| A detector has been stuck on one frame | critical |
| A camera's connection is poor (Frigate's own verdict), with its reconnect count | warning |
| A detector is slower than your limit | warning |
| A recordings disk is filling up | warning at 85%, critical at 95% |
| Instances run different Frigate versions | warning |

It also shows, per instance, how many alerts of the last 24 hours nobody has reviewed, with a link to that Frigate's review page, and whether Frigate reports a newer release.

A camera you switched off in Frigate is not a camera that is down. A camera that drops for one poll and comes back is not news. A fault is announced once it has lasted, reminded about while it stays open, and announced again when it is resolved:

```text
PROBLEM: floor-2: camera "hall_c" is sending no video (0 fps)
STILL OPEN: floor-2: camera "hall_c" is sending no video (0 fps) (4 h 2 min)
RESOLVED: floor-2: camera "hall_c" is sending no video (0 fps) (5 h 47 min)
```

## What it does not do

- **No video, no images.** Flotilla never requests live streams, snapshots, clips or recordings, and stores none. It reads numbers. That keeps it small and keeps footage of people where it already is.
- **It changes nothing in Frigate.** After logging in, every request is a `GET`. Give it a `viewer` account.
- **It is not a combined live view.** Aggregating video across instances is a different, much larger project.

## Quick start

Needs Node.js 22 or later.

```console
git clone https://github.com/Jaitwo/flotilla-for-frigate
cd flotilla-for-frigate
npm install
cp config.example.yml config.yml     # then edit it
FLOOR1_PASSWORD=... npm start -- --check
FLOOR1_PASSWORD=... npm start
```

Open http://127.0.0.1:8380/ for the dashboard.

To try a one-off check without cloning anything:

```console
npx --yes https://github.com/Jaitwo/flotilla-for-frigate/archive/refs/heads/main.tar.gz --check --config ./config.yml
```

On Windows PowerShell with script execution disabled, use `npx.cmd` instead of `npx`.

With Docker:

```console
docker build -t flotilla-for-frigate .
docker run -d --name flotilla -p 127.0.0.1:8380:8380 \
  -v "$PWD/config.yml:/app/config.yml:ro" -v flotilla-data:/app/data \
  -e FLOOR1_PASSWORD=... flotilla-for-frigate
```

In a container, set `server.host: 0.0.0.0` in the config and keep the published port bound to `127.0.0.1` or a private network, as above.

## Configuration

A minimal `config.yml`:

```yaml
instances:
  - name: floor-1
    url: https://10.0.1.10:8971
    username: flotilla
    password: ${FLOOR1_PASSWORD}
    insecure_tls: true        # accept Frigate's self-signed certificate

notify:
  - type: telegram
    bot_token: ${TELEGRAM_BOT_TOKEN}
    chat_id: "123456789"
```

`${NAME}` is filled from the environment, so no secret has to live in the file. [config.example.yml](config.example.yml) lists every setting with its default. If the config has mistakes, Flotilla lists all of them with the setting's path and what to change, and does not start.

### Connecting to Frigate

| Frigate port | Login | Use it when |
|---|---|---|
| `8971` (authenticated, TLS) | A Frigate user. Create one with the **viewer** role for Flotilla. | Always, if you can. Frigate's certificate is self-signed unless you replaced it: set `insecure_tls: true` for that instance. |
| `5000` (internal, no login) | None: leave out `username` and `password`. | Only when that port is reachable from the Flotilla machine alone. Frigate treats every request there as an administrator. |

Flotilla reads three endpoints: `/api/stats`, `/api/config` (to know which cameras are switched off) and `/api/review/summary` (the count of unreviewed alerts).

### Notifications

| Type | Settings | Notes |
|---|---|---|
| `telegram` | `bot_token`, `chat_id` | |
| `ntfy` | `url` (the topic URL) | Critical problems are sent with high priority |
| `webhook` | `url` | `POST` with JSON: `{ "text": "...", "notices": [...] }` |

Add `only: critical` to a channel to keep warnings off it.

## Dashboard and endpoints

| Path | What it serves |
|---|---|
| `/` | The dashboard: every instance, its cameras, detector and disks, and what needs attention |
| `/api/fleet` | The same as JSON |
| `/metrics` | Prometheus metrics (`flotilla_instance_up`, `flotilla_camera_fps`, ...) |
| `/healthz` | `200` while the poller is running, `503` if it has stalled. Point an uptime monitor here to watch the watcher. |

The dashboard has no login of its own. It listens on `127.0.0.1` by default; keep it on a private network, a VPN or behind a reverse proxy that adds authentication.

`flotilla --check` polls once, prints what it found and exits `0` (healthy), `1` (warnings), `2` (critical) or `3` (bad config). It sends no notifications, so it also works as a cron job or a monitoring probe.

## Compatibility

Developed against Frigate 0.18. Fields that an older or newer Frigate does not report are shown as unknown rather than raising a false alarm.

## Development

```console
npm install
npm test
```

The tests run against a stand-in Frigate (`test/mock-frigate.js`), including login, session expiry, timeouts and a restart in the middle of an incident. One runtime dependency (`yaml`), no build step. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). "Frigate" is a trademark of Frigate, Inc.; it is used here only to say what this project works with.
