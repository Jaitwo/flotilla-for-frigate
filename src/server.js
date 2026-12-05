// The fleet's own small web server: a dashboard, a JSON view, a liveness
// check and Prometheus metrics. Read-only, and it never serves video or
// images: only the numbers the poller collected.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openFaults } from './alerts.js';
import { isNewer, worstSeverity } from './health.js';

const PAGE = readFileSync(fileURLToPath(new URL('./web/index.html', import.meta.url)), 'utf8');

/**
 * What the dashboard and /api/fleet show: one entry per instance, plus the
 * faults that have been announced and are still open.
 * @param {{ snapshots: object[], problems: object[], alertState: object, updatedAt: number|null, pollSeconds: number }} fleet
 */
export function fleetView(fleet) {
  return {
    updated_at: fleet.updatedAt,
    poll_seconds: fleet.pollSeconds,
    state: worstSeverity(fleet.problems),
    instances: fleet.snapshots.map((s) => {
      const own = fleet.problems.filter((p) => p.instance === s.instance);
      return {
        name: s.instance,
        url: s.url ?? null,
        reachable: s.reachable,
        error: s.error ?? null,
        state: worstSeverity(own),
        version: s.version ?? null,
        update_available: s.version && s.latestVersion && isNewer(s.latestVersion, s.version) ? s.latestVersion : null,
        uptime_seconds: s.uptimeSeconds ?? null,
        unreviewed_alerts: s.unreviewedAlerts ?? null,
        cameras: (s.cameras ?? []).map((c) => ({
          name: c.name,
          enabled: c.enabled,
          camera_fps: c.cameraFps,
          detection_fps: c.detectionFps,
          down: own.some((p) => p.key === `${s.instance}/camera/${c.name}/down`),
          unstable: own.some((p) => p.key === `${s.instance}/camera/${c.name}/unstable`),
        })),
        detectors: (s.detectors ?? []).map((d) => ({ name: d.name, inference_ms: d.inferenceMs })),
        storage: (s.storage ?? []).map((d) => ({ path: d.path, used_percent: d.usedPercent })),
        problems: own.map((p) => ({ severity: p.severity, summary: p.summary })),
      };
    }),
    fleet_problems: fleet.problems.filter((p) => p.instance === 'fleet').map((p) => ({ severity: p.severity, summary: p.summary })),
    open_faults: openFaults(fleet.alertState),
  };
}

const label = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

/** Prometheus text exposition of the same numbers. */
export function metrics(fleet) {
  const lines = [];
  const metric = (name, help, rows) => {
    if (!rows.length) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const [labels, value] of rows) {
      const text = Object.entries(labels).map(([k, v]) => `${k}="${label(v)}"`).join(',');
      lines.push(`${name}{${text}} ${value}`);
    }
  };
  const up = [], cams = [], fps = [], det = [], disk = [], alerts = [];
  for (const s of fleet.snapshots) {
    up.push([{ instance: s.instance }, s.reachable ? 1 : 0]);
    if (s.unreviewedAlerts != null) alerts.push([{ instance: s.instance }, s.unreviewedAlerts]);
    for (const c of s.cameras ?? []) {
      if (c.cameraFps != null) fps.push([{ instance: s.instance, camera: c.name }, c.cameraFps]);
      cams.push([{ instance: s.instance, camera: c.name }, c.enabled ? 1 : 0]);
    }
    for (const d of s.detectors ?? []) if (d.inferenceMs != null) det.push([{ instance: s.instance, detector: d.name }, d.inferenceMs]);
    for (const d of s.storage ?? []) if (d.usedPercent != null) disk.push([{ instance: s.instance, path: d.path }, d.usedPercent]);
  }
  metric('flotilla_instance_up', 'Whether the instance answered the last poll.', up);
  metric('flotilla_camera_enabled', 'Whether the camera is enabled in Frigate.', cams);
  metric('flotilla_camera_fps', 'Frames per second Frigate receives from the camera.', fps);
  metric('flotilla_detector_inference_ms', 'Detector inference time in milliseconds.', det);
  metric('flotilla_storage_used_percent', 'How full a storage path is.', disk);
  metric('flotilla_unreviewed_alerts', 'Alerts of the last 24 hours nobody has reviewed.', alerts);
  metric('flotilla_open_faults', 'Announced faults that are not resolved.', [[{}, openFaults(fleet.alertState).length]]
    .map(([l, v]) => [{ scope: 'fleet', ...l }, v]));
  return lines.join('\n') + '\n';
}

/**
 * @param {() => object} getFleet  returns the poller's current state
 * @param {{ now?: () => number }} [deps]
 */
export function createFleetServer(getFleet, deps = {}) {
  const now = deps.now ?? Date.now;
  return createServer((req, res) => {
    const send = (status, type, body) => {
      res.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:",
      });
      res.end(body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain; charset=utf-8', 'Read-only: GET only.\n');
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const fleet = getFleet();
    if (path === '/') return send(200, 'text/html; charset=utf-8', PAGE);
    if (path === '/api/fleet') return send(200, 'application/json; charset=utf-8', JSON.stringify(fleetView(fleet)));
    if (path === '/metrics') return send(200, 'text/plain; version=0.0.4; charset=utf-8', metrics(fleet));
    if (path === '/healthz') {
      // Alive means the poller is still polling: three missed rounds is not.
      const stale = fleet.updatedAt == null || now() - fleet.updatedAt > fleet.pollSeconds * 3000;
      return send(stale ? 503 : 200, 'text/plain; charset=utf-8', stale ? 'stale: the poller has not finished a round recently\n' : 'ok\n');
    }
    return send(404, 'text/plain; charset=utf-8', 'Not found. Try /, /api/fleet, /metrics or /healthz.\n');
  });
}
