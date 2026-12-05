import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fleetProblems, isNewer, problemsOf, releaseOf, worstSeverity } from '../src/health.js';

const healthy = (extra = {}) => ({
  instance: 'floor-1', reachable: true, version: '0.18.2', uptimeSeconds: 86_400,
  cameras: [{ name: 'hall-a', enabled: true, cameraFps: 5, detectionFps: 1.2 }],
  detectors: [{ name: 'ov', inferenceMs: 20 }],
  storage: [{ path: '/media/frigate/recordings', usedPercent: 40 }],
  ...extra,
});
const keys = (snapshot, thresholds) => problemsOf(snapshot, thresholds).map((p) => p.key);

test('a healthy instance has no problems', () => {
  assert.deepEqual(problemsOf(healthy()), []);
  assert.equal(worstSeverity([]), 'ok');
});

test('an instance that does not answer is one critical problem and nothing else', () => {
  const problems = problemsOf({ instance: 'floor-1', reachable: false, error: 'timeout after 10 s',
    cameras: [{ name: 'hall-a', enabled: true, cameraFps: 0, detectionFps: 0 }] });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].key, 'floor-1/unreachable');
  assert.equal(problems[0].severity, 'critical');
  assert.match(problems[0].summary, /timeout after 10 s/);
});

test('a camera with no video is down; a disabled one is not', () => {
  assert.deepEqual(keys(healthy({ cameras: [
    { name: 'hall-a', enabled: true, cameraFps: 0, detectionFps: 0 },
    { name: 'hall-b', enabled: true, cameraFps: null, detectionFps: null },
    { name: 'lobby', enabled: false, cameraFps: 0, detectionFps: 0 },
    { name: 'stairs', enabled: true, cameraFps: 5.1, detectionFps: 0 },
  ] })), ['floor-1/camera/hall-a/down', 'floor-1/camera/hall-b/down']);
});

test('cameras are not judged while Frigate is still starting', () => {
  const starting = healthy({ uptimeSeconds: 30, cameras: [{ name: 'hall-a', enabled: true, cameraFps: 0, detectionFps: 0 }] });
  assert.deepEqual(keys(starting), []);
  assert.deepEqual(keys({ ...starting, uptimeSeconds: 121 }), ['floor-1/camera/hall-a/down']);
  // Unknown uptime is not a reason to stay quiet.
  assert.deepEqual(keys({ ...starting, uptimeSeconds: null }), ['floor-1/camera/hall-a/down']);
});

test('a slow detector is a warning, at the configured limit', () => {
  const slow = healthy({ detectors: [{ name: 'ov', inferenceMs: 180 }, { name: 'cpu', inferenceMs: null }] });
  const [problem] = problemsOf(slow);
  assert.equal(problem.key, 'floor-1/detector/ov/slow');
  assert.equal(problem.severity, 'warning');
  assert.deepEqual(keys(slow, { detectorMaxMs: 200 }), []);
});

test('a filling disk warns at 85% and is critical at 95%, under one key', () => {
  const at = (usedPercent) => problemsOf(healthy({ storage: [{ path: '/rec', usedPercent }, { path: '/tmp/cache', usedPercent: null }] }));
  assert.deepEqual(at(84.9), []);
  assert.deepEqual(at(85).map((p) => [p.key, p.severity]), [['floor-1/storage//rec/full', 'warning']]);
  assert.deepEqual(at(95).map((p) => [p.key, p.severity]), [['floor-1/storage//rec/full', 'critical']]);
  assert.equal(worstSeverity(at(85)), 'warning');
  assert.equal(worstSeverity(at(99)), 'critical');
});

test('different versions across the fleet are flagged once, unreachable ones ignored', () => {
  assert.deepEqual(fleetProblems([healthy(), healthy({ instance: 'floor-2' })]), []);
  const [problem] = fleetProblems([
    healthy(), healthy({ instance: 'floor-2', version: '0.17.1' }),
    { instance: 'floor-3', reachable: false, version: '0.1.0' },
  ]);
  assert.equal(problem.key, 'fleet/version-mismatch');
  assert.match(problem.summary, /0\.18\.2 on floor-1; 0\.17\.1 on floor-2/);
});

test('frozen statistics are one critical problem, and the stale numbers are not judged', () => {
  const frozen = healthy({ statsFrozen: true, cameras: [{ name: 'hall-a', enabled: true, cameraFps: 0, detectionFps: 0 }] });
  assert.deepEqual(problemsOf(frozen).map((p) => [p.key, p.severity]), [['floor-1/stats-frozen', 'critical']]);
});

test('a poor connection is a warning, but a camera that is down is only reported as down', () => {
  const cams = (list) => keys(healthy({ cameras: list }));
  assert.deepEqual(cams([{ name: 'a', enabled: true, cameraFps: 4, quality: 'poor', reconnectsLastHour: 0 }]), ['floor-1/camera/a/unstable']);
  assert.deepEqual(cams([{ name: 'a', enabled: true, cameraFps: 0, quality: 'unusable' }]), ['floor-1/camera/a/down']);
  assert.deepEqual(cams([{ name: 'a', enabled: true, cameraFps: 5, quality: 'fair' }]), []);
  assert.deepEqual(cams([{ name: 'a', enabled: false, cameraFps: 5, quality: 'poor' }]), []);
});

test('a stuck detector is critical and is not also reported as slow', () => {
  const stuck = healthy({ detectors: [{ name: 'ov', inferenceMs: 900, stuckSeconds: 11 }] });
  assert.deepEqual(problemsOf(stuck).map((p) => [p.key, p.severity]), [['floor-1/detector/ov/stuck', 'critical']]);
  assert.deepEqual(keys(healthy({ detectors: [{ name: 'ov', inferenceMs: 20, stuckSeconds: 3 }] })), []);
  assert.deepEqual(keys(stuck, { detectorStuckSeconds: 30, detectorMaxMs: 1000 }), []);
});

test('the same release with different build hashes is not a version mismatch', () => {
  assert.deepEqual(fleetProblems([healthy({ version: '0.18.3-a19e23a' }), healthy({ instance: 'floor-2', version: '0.18.3-ffff000' })]), []);
  assert.equal(fleetProblems([healthy({ version: '0.18.3-a19e23a' }), healthy({ instance: 'floor-2', version: '0.18.2-1234567' })]).length, 1);
});

test('release numbers are compared as numbers', () => {
  assert.equal(releaseOf('0.18.3-a19e23a'), '0.18.3');
  assert.equal(isNewer('0.18.3', '0.18.2-abc'), true);
  assert.equal(isNewer('0.18.10', '0.18.9'), true);
  assert.equal(isNewer('0.19.0', '0.18.12'), true);
  assert.equal(isNewer('0.18.3', '0.18.3-a19e23a'), false);
  assert.equal(isNewer('0.18.2', '0.18.3'), false);
  assert.equal(isNewer('unknown', '0.18.3'), false);
  assert.equal(isNewer('0.18.3', 'dev-build'), false);
});
