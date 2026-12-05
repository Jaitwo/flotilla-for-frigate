import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient, normalize } from '../src/frigate.js';
import { problemsOf } from '../src/health.js';
import { mockFrigate, stats } from './mock-frigate.js';

const instance = (mock, extra = {}) => ({ name: 'floor-1', url: mock.url, username: null, password: null, insecureTls: false, timeoutMs: 2000, ...extra });

test('a healthy instance is read into a snapshot with no problems', async (t) => {
  const mock = await mockFrigate();
  t.after(mock.close);
  const snapshot = await createClient().poll(instance(mock));
  assert.equal(snapshot.reachable, true);
  assert.equal(snapshot.version, '0.18.3-a19e23a');
  assert.equal(snapshot.latestVersion, '0.18.3');
  assert.equal(snapshot.uptimeSeconds, 432_000);
  assert.equal(snapshot.unreviewedAlerts, 3);
  assert.deepEqual(snapshot.cameras.map((c) => [c.name, c.enabled, c.cameraFps, c.quality]),
    [['hall_a', true, 5, 'excellent'], ['hall_b', true, 5.1, 'excellent']]);
  assert.deepEqual(snapshot.detectors, [{ name: 'ov', inferenceMs: 21.3, stuckSeconds: null }]);
  // Only the real disk is watched: the RAM-backed cache and shared memory fill by design.
  assert.deepEqual(snapshot.storage, [{ path: '/media/frigate/recordings', usedPercent: 40 }]);
  assert.deepEqual(problemsOf(snapshot), []);
  assert.deepEqual(mock.requests, ['GET /api/stats', 'GET /api/config', 'GET /api/review/summary']);
});

test('it logs in once, reuses the session, and logs in again when the session expires', async (t) => {
  const mock = await mockFrigate({ users: { flotilla: 's3cret' } });
  t.after(mock.close);
  const client = createClient();
  const who = instance(mock, { username: 'flotilla', password: 's3cret' });
  assert.equal((await client.poll(who)).reachable, true);
  assert.equal((await client.poll(who)).reachable, true);
  assert.equal(mock.logins, 1);
  mock.token = 'tok-2'; // Frigate restarted: the old cookie is no longer accepted
  assert.equal((await client.poll(who)).reachable, true);
  assert.equal(mock.logins, 2);
  assert.ok(mock.requests.every((r) => r.startsWith('GET ') || r === 'POST /api/login'), 'only reads, plus the login');
});

test('login and access failures say what to change, without the password', async (t) => {
  const locked = await mockFrigate({ users: { flotilla: 's3cret' } });
  const open = await mockFrigate();
  t.after(locked.close);
  t.after(open.close);
  const client = createClient();
  const wrong = await client.poll(instance(locked, { username: 'flotilla', password: 'nope-nope' }));
  assert.deepEqual([wrong.reachable, wrong.error], [false, 'login refused: check username and password']);
  const anonymous = await client.poll(instance(locked));
  assert.equal(anonymous.error, 'this port needs a login: set username and password');
  const noAuthThere = await client.poll(instance(open, { username: 'flotilla', password: 's3cret' }));
  assert.match(noAuthThere.error, /this port has no login/);
  for (const s of [wrong, anonymous, noAuthThere]) assert.ok(!JSON.stringify(s).includes('s3cret') && !JSON.stringify(s).includes('nope-nope'));
});

test('an instance that is down, hangs or is not Frigate is unreachable with a reason', async (t) => {
  const mock = await mockFrigate();
  const client = createClient();
  const gone = { ...instance(mock), url: 'http://127.0.0.1:9' };
  assert.match((await client.poll(gone)).error, /connection refused|timed out|unreachable/);

  mock.hang = true;
  const slow = await client.poll(instance(mock, { timeoutMs: 300 }));
  assert.deepEqual([slow.reachable, slow.error], [false, 'timed out after 0 s']);
  mock.hang = false;

  mock.stats = () => '<html>router login</html>';
  assert.match((await client.poll(instance(mock))).error, /did not answer JSON/);
  await mock.close();
});

test('cameras switched off in Frigate are known from the config, and the config survives a failed read', async (t) => {
  const mock = await mockFrigate({ config: { cameras: { hall_a: { enabled: true }, hall_b: { enabled: false }, yard: { enabled: true } } } });
  t.after(mock.close);
  const client = createClient();
  const first = await client.poll(instance(mock));
  assert.deepEqual(first.cameras.map((c) => [c.name, c.enabled, c.cameraFps]), [['hall_a', true, 5], ['hall_b', false, 5.1], ['yard', true, null]]);
  // "yard" is configured but Frigate reports nothing for it: that is a camera down.
  assert.deepEqual(problemsOf(first).map((p) => p.key), ['floor-1/camera/yard/down']);

  mock.configStatus = 403; // a role that may not read the config
  mock.summaryStatus = 500;
  const second = await client.poll(instance(mock));
  assert.equal(second.reachable, true);
  assert.equal(second.cameras.find((c) => c.name === 'hall_b').enabled, false, 'the last config seen is kept');
  assert.equal(second.unreviewedAlerts, null);
});

test('a stuck detector and an unstable camera are read from the statistics', () => {
  const raw = stats();
  raw.detectors.ov.detection_start = raw.service.last_updated - 42;
  raw.cameras.hall_b.connection_quality = 'poor';
  raw.cameras.hall_b.reconnects_last_hour = 9;
  const snapshot = normalize('floor-1', 'http://x', raw, { cameras: { hall_a: {}, hall_b: {} } });
  assert.equal(snapshot.detectors[0].stuckSeconds, 42);
  assert.deepEqual(problemsOf(snapshot).map((p) => [p.key, p.severity]), [
    ['floor-1/camera/hall_b/unstable', 'warning'],
    ['floor-1/detector/ov/stuck', 'critical'],
  ]);
  assert.match(problemsOf(snapshot)[0].summary, /poor connection, 9 reconnects in the last hour/);
});

test('statistics that stop moving for three minutes mean Frigate is hung', async (t) => {
  const mock = await mockFrigate();
  t.after(mock.close);
  let clock = 0;
  const client = createClient({ now: () => clock });
  const poll = async (at) => { clock = at; return client.poll(instance(mock)); };
  assert.equal((await poll(0)).statsFrozen, undefined);
  assert.equal((await poll(120_000)).statsFrozen, undefined);
  const frozen = await poll(181_000);
  assert.equal(frozen.statsFrozen, true);
  assert.deepEqual(problemsOf(frozen).map((p) => p.key), ['floor-1/stats-frozen']);
  mock.stats = () => stats({ service: { ...stats().service, last_updated: 1_800_000_015 } });
  assert.equal((await poll(240_000)).statsFrozen, undefined);
});

test('clips and recordings on one disk are one disk; the update check being off is not a version', () => {
  const raw = stats();
  raw.service.latest_version = 'disabled';
  raw.service.storage = {
    '/media/frigate/clips': { total: 500_000, used: 384_000, free: 116_000, mount_type: 'ext4' },
    '/media/frigate/recordings': { total: 500_000, used: 384_000, free: 116_000, mount_type: 'ext4' },
    '/media/frigate/exports': { total: 100_000, used: 10_000, free: 90_000, mount_type: 'ext4' },
  };
  const snapshot = normalize('floor-1', 'http://x', raw);
  assert.equal(snapshot.latestVersion, null);
  assert.deepEqual(snapshot.storage, [
    { path: '/media/frigate/exports', usedPercent: 10 },
    { path: '/media/frigate/recordings', usedPercent: 76.8 },
  ]);
});

test('odd or missing fields become unknown, never a crash', () => {
  for (const raw of [null, {}, { cameras: 'x', detectors: null, service: { storage: 7, uptime: 'long' } }, []]) {
    const snapshot = normalize('floor-1', 'http://x', raw);
    assert.equal(snapshot.reachable, true);
    assert.deepEqual([snapshot.cameras, snapshot.detectors, snapshot.storage], [[], [], []]);
    assert.equal(snapshot.version, null);
    assert.deepEqual(problemsOf(snapshot), []);
  }
  const partial = normalize('floor-1', 'http://x', { cameras: { a: { camera_fps: '5' } }, service: { storage: { '/rec': { total: 0, used: 0 } } } });
  assert.deepEqual(partial.cameras, [{ name: 'a', enabled: true, cameraFps: null, detectionFps: null, quality: null, reconnectsLastHour: null }]);
  assert.deepEqual(partial.storage, [{ path: '/rec', usedPercent: null }]);
});
