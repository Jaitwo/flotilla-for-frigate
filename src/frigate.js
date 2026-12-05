// Talks to one Frigate instance and turns its answers into a Snapshot
// (see health.js). Read-only: it logs in when the instance needs it, then
// only ever GETs statistics, the camera list and the count of unreviewed
// alerts. It never requests video, snapshots, clips or recordings.
import { explain, request as defaultRequest } from './http.js';

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const STATS_FROZEN_MS = 180_000;

/**
 * Normalizes Frigate's /api/stats (and, when available, /api/config) answers.
 * Tolerant on purpose: a field Frigate renames or drops becomes null, which
 * the health rules treat as "unknown", never as a crash.
 * @param {string} instance
 * @param {string} url
 * @param {any} stats
 * @param {any} [config]
 * @param {any} [reviewSummary]  /api/review/summary
 * @returns {import('./health.js').Snapshot & { url: string, lastUpdated: number|null }}
 */
export function normalize(instance, url, stats, config, reviewSummary) {
  const service = stats?.service ?? {};
  const configured = config?.cameras && typeof config.cameras === 'object' ? config.cameras : null;
  const reported = stats?.cameras && typeof stats.cameras === 'object' ? stats.cameras : {};
  // A camera in the config but missing from the stats has no process at all.
  const names = [...new Set([...(configured ? Object.keys(configured) : []), ...Object.keys(reported)])].sort();
  const cameras = names.map((name) => ({
    name,
    // Without the config, a camera Frigate reports on is taken as enabled.
    enabled: configured ? configured[name]?.enabled !== false : true,
    cameraFps: num(reported[name]?.camera_fps),
    detectionFps: num(reported[name]?.detection_fps),
    quality: typeof reported[name]?.connection_quality === 'string' ? reported[name].connection_quality : null,
    reconnectsLastHour: num(reported[name]?.reconnects_last_hour),
  }));
  // Both times come from Frigate's own clock, so the difference is safe to
  // take even when this machine's clock disagrees with the instance's.
  const lastUpdated = num(service.last_updated);
  const detectors = Object.entries(stats?.detectors && typeof stats.detectors === 'object' ? stats.detectors : {})
    .map(([name, d]) => {
      // detection_start is 0 while idle and the start time while a frame is in the detector.
      const started = num(d?.detection_start);
      return {
        name,
        inferenceMs: num(d?.inference_speed),
        stuckSeconds: started && lastUpdated != null ? Math.max(0, lastUpdated - started) : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const storage = Object.entries(service.storage && typeof service.storage === 'object' ? service.storage : {})
    // Shared memory and the in-RAM cache fill and empty by design; only real disks matter.
    .filter(([path, d]) => !path.startsWith('/dev/shm') && !path.startsWith('/tmp') && d?.mount_type !== 'tmpfs')
    .map(([path, d]) => {
      const total = num(d?.total);
      const used = num(d?.used);
      return { path, total, used, usedPercent: total && used != null ? Math.round((used / total) * 1000) / 10 : null };
    })
    .sort((a, b) => a.path.localeCompare(b.path))
    // Frigate reports whole-filesystem figures, so clips and recordings on
    // one disk are the same disk twice. Keep one line per disk, and prefer
    // the recordings path as its name.
    .filter((disk, _, all) => {
      if (disk.total == null || disk.used == null) return true;
      const same = all.filter((d) => d.total === disk.total && d.used === disk.used);
      const keep = same.find((d) => d.path.endsWith('/recordings')) ?? same[0];
      return keep === disk;
    })
    .map(({ path, usedPercent }) => ({ path, usedPercent }));
  return {
    instance,
    url,
    reachable: true,
    version: typeof service.version === 'string' ? service.version : null,
    // "unknown" or "disabled" when Frigate's own update check is off.
    latestVersion: typeof service.latest_version === 'string' && /^\d/.test(service.latest_version) ? service.latest_version : null,
    uptimeSeconds: num(service.uptime),
    lastUpdated,
    unreviewedAlerts: unreviewed(reviewSummary),
    cameras,
    detectors,
    storage,
  };
}

/** Alerts of the last 24 hours that nobody has marked as reviewed, or null when unknown. */
function unreviewed(summary) {
  const day = summary?.last24Hours;
  const total = num(day?.total_alert);
  const reviewed = num(day?.reviewed_alert);
  return total == null || reviewed == null ? null : Math.max(0, total - reviewed);
}

/**
 * A client that remembers each instance's session between polls.
 * @param {{ request?: typeof defaultRequest, now?: () => number }} [deps]
 */
export function createClient(deps = {}) {
  const request = deps.request ?? defaultRequest;
  /** @type {Map<string, string>} instance name -> Cookie header */
  const sessions = new Map();
  /** @type {Map<string, any>} instance name -> last config seen */
  const configs = new Map();
  /** @type {Map<string, {lastUpdated: number, at: number}>} when the stats last moved */
  const moved = new Map();
  const now = deps.now ?? Date.now;

  async function login(instance) {
    const response = await request(`${instance.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: instance.username, password: instance.password }),
      insecureTls: instance.insecureTls,
      timeoutMs: instance.timeoutMs,
    });
    if (response.status === 401 || response.status === 403 || response.status === 400) {
      throw Object.assign(new Error('login refused: check username and password'), { final: true });
    }
    if (response.status === 404) {
      throw Object.assign(new Error('this port has no login (authentication is off there): remove username and password, or use the authenticated port'), { final: true });
    }
    if (response.status < 200 || response.status >= 300) {
      throw Object.assign(new Error(`login answered HTTP ${response.status}`), { final: true });
    }
    const cookies = [response.headers['set-cookie'] ?? []].flat().map((c) => String(c).split(';')[0]).filter(Boolean);
    if (!cookies.length) throw Object.assign(new Error('login gave no session cookie'), { final: true });
    sessions.set(instance.name, cookies.join('; '));
  }

  async function get(instance, path) {
    const call = () => request(`${instance.url}${path}`, {
      headers: sessions.has(instance.name) ? { cookie: sessions.get(instance.name) } : {},
      insecureTls: instance.insecureTls,
      timeoutMs: instance.timeoutMs,
    });
    if (instance.username && !sessions.has(instance.name)) await login(instance);
    let response = await call();
    if (response.status === 401 && instance.username) {
      // The session expired: log in once more and retry once.
      sessions.delete(instance.name);
      await login(instance);
      response = await call();
    }
    if (response.status === 401 || response.status === 403) {
      throw Object.assign(new Error(instance.username
        ? `not allowed to read ${path} (HTTP ${response.status})`
        : 'this port needs a login: set username and password'), { final: true });
    }
    if (response.status < 200 || response.status >= 300) {
      throw Object.assign(new Error(`${path} answered HTTP ${response.status}`), { final: true });
    }
    try {
      return JSON.parse(response.text);
    } catch {
      throw Object.assign(new Error(`${path} did not answer JSON (is this URL a Frigate instance?)`), { final: true });
    }
  }

  /**
   * One poll of one instance. Never throws: a failure is a Snapshot with
   * reachable false and the reason.
   * @param {object} instance  from the config
   */
  async function poll(instance) {
    try {
      const stats = await get(instance, '/api/stats');
      let config = configs.get(instance.name);
      try {
        // The camera list says which cameras are switched off. If it cannot be
        // read (a viewer account without access), the last one seen is kept.
        config = await get(instance, '/api/config');
        configs.set(instance.name, config);
      } catch {
        /* keep the previous config, or none */
      }
      let summary = null;
      try {
        summary = await get(instance, '/api/review/summary');
      } catch {
        /* the count of unreviewed alerts is a nicety: unknown is fine */
      }
      const snapshot = normalize(instance.name, instance.url, stats, config, summary);
      // Frigate refreshes its statistics every 15 s. If the timestamp has not
      // moved for three minutes while it keeps answering, it is hung.
      if (snapshot.lastUpdated != null) {
        const seen = moved.get(instance.name);
        if (!seen || seen.lastUpdated !== snapshot.lastUpdated) {
          moved.set(instance.name, { lastUpdated: snapshot.lastUpdated, at: now() });
        } else if (now() - seen.at >= STATS_FROZEN_MS) {
          snapshot.statsFrozen = true;
        }
      }
      return snapshot;
    } catch (e) {
      return {
        instance: instance.name,
        url: instance.url,
        reachable: false,
        error: e.final ? e.message : explain(e, instance.timeoutMs),
      };
    }
  }

  return { poll };
}
