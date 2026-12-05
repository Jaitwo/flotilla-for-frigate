#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { openFaults } from './alerts.js';
import { ConfigError, loadConfig } from './config.js';
import { createClient } from './frigate.js';
import { worstSeverity } from './health.js';
import { createPoller } from './poller.js';
import { createFleetServer } from './server.js';

const HELP = `Flotilla for Frigate: one health view and one set of alerts for several Frigate instances

Usage
  flotilla [--config <file>]           Run: poll, alert, and serve the dashboard
  flotilla --check [--config <file>]   Poll every instance once, print what it found, and exit

Options
  -c, --config <file>   Config file (default: config.yml, or $FLOTILLA_CONFIG)
      --check           One round, no alerts sent, nothing saved.
                        Exit code 0 healthy, 1 warnings, 2 critical, 3 bad config
  -h, --help

Not affiliated with Frigate.`;

let args;
try {
  args = parseArgs({ options: {
    config: { type: 'string', short: 'c' },
    check: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  } }).values;
} catch (e) {
  console.error(`flotilla: ${e.message}\nRun "flotilla --help" for usage.`);
  process.exit(3);
}
if (args.help) {
  console.log(HELP);
  process.exit(0);
}

let config;
try {
  config = loadConfig(args.config ?? process.env.FLOTILLA_CONFIG ?? 'config.yml');
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(`flotilla: ${e.message}`);
  process.exit(3);
}

const client = createClient();

if (args.check) {
  // A dry run: nothing is announced and no state file is touched.
  const poller = createPoller({ ...config, notify: [] }, client, { log: () => {}, save: () => {}, load: () => ({ faults: {} }) });
  await poller.round();
  for (const s of poller.fleet.snapshots) {
    const own = poller.fleet.problems.filter((p) => p.instance === s.instance);
    const state = worstSeverity(own);
    const cameras = s.cameras ?? [];
    const on = cameras.filter((c) => c.enabled).length;
    // "0 cameras" on a healthy line would hide that every camera is switched off.
    const count = on === cameras.length ? `${on} camera${on === 1 ? '' : 's'}` : `${on} of ${cameras.length} cameras switched on`;
    const detail = s.reachable ? `Frigate ${s.version ?? '?'}, ${count}` : `no data: ${s.error}`;
    console.log(`${state === 'ok' ? 'OK      ' : state === 'warning' ? 'WARNING ' : 'PROBLEM '} ${s.instance.padEnd(20)} ${detail}`);
    for (const p of own) if (s.reachable) console.log(`         - ${p.summary}`);
  }
  for (const p of poller.fleet.problems.filter((p) => p.instance === 'fleet')) console.log(`WARNING  ${p.summary}`);
  const worst = worstSeverity(poller.fleet.problems);
  process.exit(worst === 'critical' ? 2 : worst === 'warning' ? 1 : 0);
}

const poller = createPoller(config, client);
const server = createFleetServer(() => poller.fleet);
server.on('error', (e) => {
  console.error(`flotilla: cannot listen on ${config.server.host}:${config.server.port}: ${e.code === 'EADDRINUSE' ? 'the port is already in use' : e.message}`);
  process.exit(1);
});
server.listen(config.server.port, config.server.host, () => {
  const still = openFaults(poller.fleet.alertState).length;
  console.log(`Flotilla is watching ${config.instances.length} instance${config.instances.length === 1 ? '' : 's'} every ${config.pollSeconds} s`
    + (still ? ` (${still} fault${still === 1 ? '' : 's'} still open from the last run)` : ''));
  console.log(`Dashboard: http://${config.server.host}:${config.server.port}/`);
  if (!config.notify.length) console.log('No notification channel is configured: problems show on the dashboard only.');
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.server.host)) {
    console.log('The dashboard has no login of its own. Keep it on a private network or behind a reverse proxy.');
  }
  poller.start();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    poller.stop();
    server.close(() => process.exit(0));
    // Open dashboard tabs hold connections; do not wait for them forever.
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
