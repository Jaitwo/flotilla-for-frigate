import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.js';
import { createClient } from '../src/frigate.js';
import { createPoller, loadState, saveState } from '../src/poller.js';
import { mockFrigate, stats } from './mock-frigate.js';

test('end to end: a camera goes down, is announced once, and is announced as resolved', async (t) => {
  const two = await mockFrigate();
  const five = await mockFrigate();
  t.after(two.close);
  t.after(five.close);
  const dir = mkdtempSync(join(tmpdir(), 'flotilla-'));
  const config = parseConfig(`
instances:
  - { name: floor-1, url: "${two.url}" }
  - { name: floor-2, url: "${five.url}" }
notify:
  - { type: webhook, url: "https://hooks.example/x" }
state_file: ${JSON.stringify(join(dir, 'state.json'))}
`);
  let clock = 1_000_000;
  const sent = [];
  const make = () => createPoller(config, createClient(), {
    now: () => clock, log: () => {},
    notify: async (channels, notices) => { sent.push(notices.map((n) => `${n.kind} ${n.key}`)); },
  });
  let poller = make();
  const round = async () => { clock += 60_000; return (await poller.round()).map((n) => n.kind); };

  assert.deepEqual(await round(), []);
  assert.equal(poller.fleet.snapshots.length, 2);
  assert.deepEqual(poller.fleet.problems, []);

  const broken = stats();
  broken.cameras.hall_b.camera_fps = 0;
  five.stats = () => broken;
  assert.deepEqual(await round(), [], 'seen once: not announced yet');
  assert.deepEqual(await round(), ['opened']);
  assert.deepEqual(await round(), []);

  // A restart in the middle of an incident must not announce it again.
  poller = make();
  assert.deepEqual(await round(), []);
  assert.equal(JSON.parse(readFileSync(config.stateFile, 'utf8')).faults['floor-2/camera/hall_b/down'].open, true);

  five.stats = undefined;
  assert.deepEqual(await round(), []);
  assert.deepEqual(await round(), ['resolved']);
  assert.deepEqual(sent, [['opened floor-2/camera/hall_b/down'], ['resolved floor-2/camera/hall_b/down']]);
});

test('one instance that hangs does not hold up the others', async (t) => {
  const quick = await mockFrigate();
  const stuck = await mockFrigate();
  t.after(quick.close);
  t.after(stuck.close);
  stuck.hang = true;
  const config = parseConfig(`
instances:
  - { name: quick, url: "${quick.url}" }
  - { name: stuck, url: "${stuck.url}", timeout_seconds: 1 }
`);
  const poller = createPoller(config, createClient(), { log: () => {}, save: () => {}, load: () => ({ faults: {} }) });
  const started = Date.now();
  await poller.round();
  assert.ok(Date.now() - started < 2500, 'the round takes one timeout, not one per instance');
  assert.deepEqual(poller.fleet.snapshots.map((s) => [s.instance, s.reachable]), [['quick', true], ['stuck', false]]);
});

test('a state file that cannot be saved is logged, and polling goes on', async (t) => {
  const mock = await mockFrigate();
  t.after(mock.close);
  const lines = [];
  const config = parseConfig(`instances:\n  - { name: a, url: "${mock.url}" }\n`);
  const poller = createPoller(config, createClient(), {
    log: (line) => lines.push(line), load: () => ({ faults: {} }),
    save: () => { throw new Error('disk is read-only'); },
  });
  await poller.round();
  assert.equal(poller.fleet.snapshots[0].reachable, true);
  assert.deepEqual(lines, ['could not save data/state.json: disk is read-only']);
});

test('saved state round-trips, and a missing or broken file starts clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flotilla-'));
  const path = join(dir, 'nested', 'state.json');
  assert.deepEqual(loadState(path), { faults: {} });
  const state = { faults: { 'a/unreachable': { bad: 3, good: 0, open: true, openedAt: 5, notifiedAt: 5, severity: 'critical', summary: 'a', instance: 'a' } } };
  saveState(path, state);
  assert.deepEqual(loadState(path), state);
  writeFileSync(path, '{"faults": [oops');
  assert.deepEqual(loadState(path), { faults: {} });
  writeFileSync(path, '{"faults": null}');
  assert.deepEqual(loadState(path), { faults: {} });
});
