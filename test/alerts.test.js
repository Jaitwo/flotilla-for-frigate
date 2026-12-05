import assert from 'node:assert/strict';
import { test } from 'node:test';
import { duration, emptyState, formatNotice, openFaults, step } from '../src/alerts.js';

const MIN = 60_000;
const down = { key: 'floor-1/camera/hall-a/down', severity: 'critical', instance: 'floor-1', summary: 'floor-1: camera "hall-a" is sending no video' };
const disk = (severity) => ({ key: 'floor-1/storage//rec/full', severity, instance: 'floor-1', summary: `disk ${severity}` });

/** Runs polls one minute apart and returns the kinds of notice each produced. */
function run(polls, options, start = emptyState()) {
  let state = start;
  const kinds = [];
  polls.forEach((problems, i) => {
    const out = step(state, problems, i * MIN, options);
    state = out.state;
    kinds.push(out.notices.map((n) => n.kind));
  });
  return { kinds, state };
}

test('a problem is announced only once it has been seen twice in a row', () => {
  const { kinds, state } = run([[down], [down], [down]]);
  assert.deepEqual(kinds, [[], ['opened'], []]);
  assert.equal(openFaults(state).length, 1);
  assert.equal(openFaults(state)[0].since, 1 * MIN);
});

test('a blip that clears before it was announced says nothing and leaves nothing behind', () => {
  const { kinds, state } = run([[down], [], [down], []]);
  assert.deepEqual(kinds, [[], [], [], []]);
  assert.deepEqual(state.faults, {});
});

test('an open fault resolves after two clean polls, and a flap in between keeps it open', () => {
  const { kinds, state } = run([[down], [down], [], [down], [], []]);
  assert.deepEqual(kinds, [[], ['opened'], [], [], [], ['resolved']]);
  assert.deepEqual(state.faults, {});
});

test('a warning that becomes critical is announced as worse, once', () => {
  const { kinds } = run([[disk('warning')], [disk('warning')], [disk('critical')], [disk('critical')], [disk('warning')]]);
  assert.deepEqual(kinds, [[], ['opened'], ['worse'], [], []]);
});

test('an open fault is reminded about at the configured interval, counted from the last notice', () => {
  const polls = Array.from({ length: 12 }, () => [down]);
  const { kinds } = run(polls, { remindEveryMinutes: 5 });
  assert.deepEqual(kinds.map((k) => k[0] ?? '-'), ['-', 'opened', '-', '-', '-', '-', 'reminder', '-', '-', '-', '-', 'reminder']);
  const never = run(polls, { remindEveryMinutes: 0 });
  assert.equal(never.kinds.flat().filter((k) => k === 'reminder').length, 0);
});

test('thresholds are configurable, and the state survives being saved and loaded', () => {
  const first = run([[down], [down]], { openAfter: 3 });
  assert.deepEqual(first.kinds, [[], []]);
  const restored = JSON.parse(JSON.stringify(first.state));
  const out = step(restored, [down], 2 * MIN, { openAfter: 3 });
  assert.deepEqual(out.notices.map((n) => n.kind), ['opened']);
});

test('step does not mutate the state it is given', () => {
  const { state } = run([[down], [down]]);
  const copy = structuredClone(state);
  step(state, [], 5 * MIN);
  assert.deepEqual(state, copy);
});

test('open faults list critical ones first, then the oldest', () => {
  const other = { ...down, key: 'floor-2/unreachable', instance: 'floor-2' };
  let state = emptyState();
  state = step(state, [disk('warning')], 0).state;
  state = step(state, [disk('warning'), other], 1 * MIN).state;
  state = step(state, [disk('warning'), other, down], 2 * MIN).state;
  state = step(state, [disk('warning'), other, down], 3 * MIN).state;
  assert.deepEqual(openFaults(state).map((f) => f.key), ['floor-2/unreachable', down.key, 'floor-1/storage//rec/full']);
});

test('notices read as one plain line with how long the fault has lasted', () => {
  assert.equal(formatNotice({ kind: 'opened', summary: 'x is down', since: 0 }, 0), 'PROBLEM: x is down');
  assert.equal(formatNotice({ kind: 'resolved', summary: 'x is down', since: 0 }, 125 * MIN), 'RESOLVED: x is down (2 h 5 min)');
  assert.equal(duration(40_000), '1 min');
  assert.equal(duration(49 * 60 * MIN), '2 d 1 h');
  assert.equal(duration(-5), '0 min');
});
