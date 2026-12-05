# Security

Please report vulnerabilities privately through GitHub's "Report a vulnerability" button on the Security tab. Do not open a public issue.

What to know when deploying:

- Flotilla holds a login for each Frigate instance. Use a dedicated Frigate user with the `viewer` role, and pass passwords through the environment (`${NAME}` in the config).
- The dashboard has no authentication. It listens on `127.0.0.1` by default. Expose it only on a private network, a VPN, or behind a reverse proxy that adds authentication.
- `insecure_tls: true` accepts any certificate for that instance. It is meant for Frigate's self-signed certificate on a network you control.
- Flotilla never requests or stores video, images or recordings.
