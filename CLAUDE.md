# Flotilla for Frigate

Watches several Frigate NVR instances and alerts on health problems. Node.js, no build step, one dependency. `npm test` runs everything against a stand-in Frigate.

Rules that matter most:

- Read-only towards Frigate: after the login, only `GET`. Never request or store video, snapshots, clips or recordings.
- No secret (password, bot token, session cookie) in any log line or error message.
- No real camera names, addresses, credentials or footage in tests, issues or pull requests.
- A field Frigate does not report is unknown, not a fault.
- Every health or alerting rule has a test, including the case where it must stay quiet.

Do not rename the project to something that starts with "Frigate": Frigate's trademark guidance asks third-party projects to use "X for Frigate".
