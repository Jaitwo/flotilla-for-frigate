// Turns what one Frigate instance reported into a list of problems.
// Pure functions: no network, no clock, so every rule is easy to test.

/**
 * @typedef {object} CameraState
 * @property {string} name
 * @property {boolean} enabled   false when the camera is switched off in Frigate
 * @property {number|null} cameraFps     frames per second Frigate receives from the camera
 * @property {number|null} detectionFps  frames per second run through the detector
 * @property {string|null} [quality]     Frigate's own verdict: excellent, fair, poor, unusable
 * @property {number|null} [reconnectsLastHour]
 *
 * @typedef {object} Snapshot  One poll of one instance, already normalized.
 * @property {string} instance   the name given in the config
 * @property {boolean} reachable
 * @property {string} [error]    why it was not reachable
 * @property {string|null} [version]
 * @property {number|null} [uptimeSeconds]
 * @property {boolean} [statsFrozen]   it answers, but its statistics stopped updating
 * @property {string|null} [latestVersion]   the newest release Frigate itself knows of
 * @property {number|null} [unreviewedAlerts]  alerts of the last 24 h nobody has reviewed
 * @property {CameraState[]} [cameras]
 * @property {{name: string, inferenceMs: number|null, stuckSeconds?: number|null}[]} [detectors]
 * @property {{path: string, usedPercent: number|null}[]} [storage]
 *
 * @typedef {object} Problem
 * @property {string} key       stable id: the same fault gives the same key on every poll
 * @property {'critical'|'warning'} severity
 * @property {string} instance
 * @property {string} summary   one line a person can act on
 */

export const DEFAULT_THRESHOLDS = Object.freeze({
  // A camera delivering fewer frames per second than this counts as down.
  cameraMinFps: 1,
  // Detector inference slower than this (ms) means it is overloaded.
  detectorMaxMs: 150,
  // A detection that has been running this long (s) is stuck. Frigate's own
  // watchdog restarts a detector at 10 s.
  detectorStuckSeconds: 10,
  // Recording disks: warn, then call it critical.
  storageWarnPercent: 85,
  storageCriticalPercent: 95,
  // A Frigate that restarted less than this many seconds ago is still warming
  // up: its cameras report 0 fps for a moment and must not raise an alarm.
  warmupSeconds: 120,
});

/**
 * @param {Snapshot} snapshot
 * @param {Partial<typeof DEFAULT_THRESHOLDS>} [thresholds]
 * @returns {Problem[]}
 */
export function problemsOf(snapshot, thresholds = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const instance = snapshot.instance;
  /** @type {Problem[]} */
  const problems = [];

  if (!snapshot.reachable) {
    problems.push({
      key: `${instance}/unreachable`,
      severity: 'critical',
      instance,
      // "Cannot be read" covers both a machine that is down and one that refuses the login.
      summary: `${instance} cannot be read${snapshot.error ? `: ${snapshot.error}` : ''}`,
    });
    // Nothing else is known about an instance that did not answer.
    return problems;
  }

  if (snapshot.statsFrozen) {
    problems.push({
      key: `${instance}/stats-frozen`,
      severity: 'critical',
      instance,
      summary: `${instance} answers, but its statistics have stopped updating (Frigate may be hung)`,
    });
    // The numbers below are old: judging cameras by them would mislead.
    return problems;
  }

  const warmingUp = snapshot.uptimeSeconds != null && snapshot.uptimeSeconds < t.warmupSeconds;

  for (const camera of snapshot.cameras ?? []) {
    if (!camera.enabled || warmingUp) continue;
    // null means Frigate reported nothing for the camera, which is a fault too.
    if (camera.cameraFps == null || camera.cameraFps < t.cameraMinFps) {
      problems.push({
        key: `${instance}/camera/${camera.name}/down`,
        severity: 'critical',
        instance,
        summary: `${instance}: camera "${camera.name}" is sending no video (${camera.cameraFps ?? 'no'} fps)`,
      });
    } else if (camera.quality === 'poor' || camera.quality === 'unusable') {
      const reconnects = camera.reconnectsLastHour ? `, ${camera.reconnectsLastHour} reconnects in the last hour` : '';
      problems.push({
        key: `${instance}/camera/${camera.name}/unstable`,
        severity: 'warning',
        instance,
        summary: `${instance}: camera "${camera.name}" has a ${camera.quality} connection${reconnects}`,
      });
    }
  }

  for (const detector of snapshot.detectors ?? []) {
    if (detector.stuckSeconds != null && detector.stuckSeconds > t.detectorStuckSeconds) {
      problems.push({
        key: `${instance}/detector/${detector.name}/stuck`,
        severity: 'critical',
        instance,
        summary: `${instance}: detector "${detector.name}" has been stuck on one frame for ${Math.round(detector.stuckSeconds)} s`,
      });
      continue;
    }
    if (detector.inferenceMs != null && detector.inferenceMs > t.detectorMaxMs) {
      problems.push({
        key: `${instance}/detector/${detector.name}/slow`,
        severity: 'warning',
        instance,
        summary: `${instance}: detector "${detector.name}" takes ${Math.round(detector.inferenceMs)} ms per frame (limit ${t.detectorMaxMs} ms)`,
      });
    }
  }

  for (const disk of snapshot.storage ?? []) {
    if (disk.usedPercent == null) continue;
    const critical = disk.usedPercent >= t.storageCriticalPercent;
    if (critical || disk.usedPercent >= t.storageWarnPercent) {
      problems.push({
        // One key for both levels, so going from warning to critical is the same fault getting worse.
        key: `${instance}/storage/${disk.path}/full`,
        severity: critical ? 'critical' : 'warning',
        instance,
        summary: `${instance}: ${disk.path} is ${Math.round(disk.usedPercent)}% full`,
      });
    }
  }

  return problems;
}

/**
 * Fleet-wide checks that need every instance at once.
 * @param {Snapshot[]} snapshots
 * @returns {Problem[]}
 */
export function fleetProblems(snapshots) {
  const versions = new Map();
  for (const s of snapshots) {
    if (!s.reachable || !s.version) continue;
    // "0.18.3-a19e23a" and "0.18.3" are the same release.
    const release = releaseOf(s.version);
    versions.set(release, [...(versions.get(release) ?? []), s.instance]);
  }
  if (versions.size < 2) return [];
  const parts = [...versions].map(([version, names]) => `${version} on ${names.join(', ')}`);
  return [{
    key: 'fleet/version-mismatch',
    severity: 'warning',
    instance: 'fleet',
    summary: `Instances run different Frigate versions: ${parts.join('; ')}`,
  }];
}

/** "0.18.3-a19e23a" -> "0.18.3". */
export function releaseOf(version) {
  return String(version).split('-')[0];
}

/** True when `latest` is a higher release number than `current`. */
export function isNewer(latest, current) {
  const parts = (v) => releaseOf(v).split('.').map((n) => Number.parseInt(n, 10));
  const [a, b] = [parts(latest), parts(current)];
  if (a.some(Number.isNaN) || b.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

const RANK = { critical: 2, warning: 1 };

/** Overall state of an instance for the dashboard: 'ok' | 'warning' | 'critical'. */
export function worstSeverity(problems) {
  let worst = 0;
  for (const p of problems) worst = Math.max(worst, RANK[p.severity] ?? 0);
  return worst === 2 ? 'critical' : worst === 1 ? 'warning' : 'ok';
}
