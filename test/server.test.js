import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { emptyState, step } from '../src/alerts.js';
import { fleetProblems, problemsOf } from '../src/health.js';
import { createFleetServer, fleetView, metrics } from '../src/server.js';

const snapshots = [
  { instance: 'floor-1', url: 'https://10.0.0.5:8971', reachable: true, version: '0.18.2', uptimeSeconds: 7200,
    cameras: [{ name: 'hall-a', enabled: true, cameraFps: 5, detectionFps: 1 }, { name: 'hall-b', enabled: true, cameraFps: 0, detectionFps: 0 },
      { name: 'lobby', enabled: false, cameraFps: 0, detectionFps: 0 }],
    detectors: [{ name: 'ov', inferenceMs: 21.4 }], storage: [{ path: '/media/frigate/recordings', usedPercent: 91 }] },
  { instance: 'floor-2', url: 'http://10.0.0.6:5000', reachable: false, error: 'timed out after 10 s' },
];
const problems = [...snapshots.flatMap((s) => problemsOf(s)), ...fleetProblems(snapshots)];
let alertState = emptyState();
alertState = step(alertState, problems, 1000).state;
alertState = step(alertState, problems, 61_000).state;
let fleet = { snapshots, problems, alertState, updatedAt: 61_000, pollSeconds: 60 };

let server;
let base;
let clock = 70_000;
before(async () => {
  server = createFleetServer(() => fleet, { now: () => clock });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

test('the fleet view says what is wrong with each instance and overall', () => {
  const view = fleetView(fleet);
  assert.equal(view.state, 'critical');
  const [two, five] = view.instances;
  assert.equal(two.state, 'critical');
  assert.deepEqual(two.cameras.map((c) => [c.name, c.down]), [['hall-a', false], ['hall-b', true], ['lobby', false]]);
  assert.deepEqual(two.problems.map((p) => p.severity).sort(), ['critical', 'warning']);
  assert.equal(five.reachable, false);
  assert.equal(five.error, 'timed out after 10 s');
  assert.deepEqual(five.cameras, []);
  assert.deepEqual(view.open_faults.map((f) => f.severity), ['critical', 'critical', 'warning']);
});

test('GET /api/fleet serves that view as JSON, uncached', async () => {
  const response = await fetch(`${base}/api/fleet`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), JSON.parse(JSON.stringify(fleetView(fleet))));
});

test('GET / serves the dashboard with a strict content security policy', async () => {
  const response = await fetch(`${base}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /<title>Flotilla<\/title>/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  // The page builds everything with textContent: no instance-supplied text is ever parsed as HTML.
  assert.ok(!html.includes('innerHTML'));
});

test('metrics expose the numbers in Prometheus text format with escaped labels', async () => {
  const text = await (await fetch(`${base}/metrics`)).text();
  assert.match(text, /^flotilla_instance_up\{instance="floor-1"\} 1$/m);
  assert.match(text, /^flotilla_instance_up\{instance="floor-2"\} 0$/m);
  assert.match(text, /^flotilla_camera_fps\{instance="floor-1",camera="hall-b"\} 0$/m);
  assert.match(text, /^flotilla_storage_used_percent\{instance="floor-1",path="\/media\/frigate\/recordings"\} 91$/m);
  assert.match(text, /^flotilla_open_faults\{scope="fleet"\} 3$/m);
  const odd = metrics({ ...fleet, snapshots: [{ instance: 'a"b\\c', reachable: true }] });
  assert.match(odd, /instance="a\\"b\\\\c"/);
});

test('healthz is ok while the poller is fresh and 503 when it has stalled or never ran', async () => {
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  clock = 61_000 + 181_000;
  assert.equal((await fetch(`${base}/healthz`)).status, 503);
  clock = 70_000;
  const saved = fleet;
  fleet = { snapshots: [], problems: [], alertState: emptyState(), updatedAt: null, pollSeconds: 60 };
  assert.equal((await fetch(`${base}/healthz`)).status, 503);
  assert.equal((await (await fetch(`${base}/api/fleet`)).json()).state, 'ok');
  fleet = saved;
});

test('it is read-only and says where to go on an unknown path', async () => {
  assert.equal((await fetch(`${base}/api/fleet`, { method: 'POST' })).status, 405);
  const missing = await fetch(`${base}/nope`);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /\/api\/fleet/);
});
