// A stand-in for one Frigate instance: the login, statistics, config and
// review-summary endpoints, shaped like Frigate 0.18's answers.
import { createServer } from 'node:http';

export function stats(overrides = {}) {
  return {
    cameras: {
      hall_a: { camera_fps: 5.0, process_fps: 5.0, skipped_fps: 0, detection_fps: 0.8, detection_enabled: true, pid: 301,
        capture_pid: 302, ffmpeg_pid: 303, connection_quality: 'excellent', expected_fps: 5, reconnects_last_hour: 0, stalls_last_hour: 0 },
      hall_b: { camera_fps: 5.1, process_fps: 5.1, skipped_fps: 0, detection_fps: 0, detection_enabled: true, pid: 311,
        capture_pid: 312, ffmpeg_pid: 313, connection_quality: 'excellent', expected_fps: 5, reconnects_last_hour: 0, stalls_last_hour: 0 },
    },
    detectors: { ov: { inference_speed: 21.3, detection_start: 0, pid: 200 } },
    cpu_usages: { 'frigate.full_system': { cpu: '4.1', mem: '22.0' } },
    service: {
      uptime: 432_000, version: '0.18.3-a19e23a', latest_version: '0.18.3', last_updated: 1_800_000_000,
      storage: {
        '/media/frigate/recordings': { total: 1_900_000, used: 760_000, free: 1_140_000, mount_type: 'ext4' },
        '/tmp/cache': { total: 1000, used: 990, free: 10, mount_type: 'tmpfs' },
        '/dev/shm': { total: 256, used: 200, free: 56, mount_type: 'tmpfs' },
      },
    },
    ...overrides,
  };
}

/**
 * @param {{ users?: Record<string,string>, stats?: () => any, config?: any, summary?: any,
 *           configStatus?: number, summaryStatus?: number }} [options]
 *   users: when given, every /api path but /api/login needs the session cookie.
 */
export async function mockFrigate(options = {}) {
  const state = { ...options, logins: 0, requests: [], token: 'tok-1', hang: false };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    state.requests.push(`${req.method} ${req.url}`);
    if (state.hang) return; // never answers: the client has to time out
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof value === 'string' ? value : JSON.stringify(value));
    };
    if (req.url === '/api/login' && req.method === 'POST') {
      if (!state.users) return json(404, { detail: 'Not Found' });
      state.logins += 1;
      const { user, password } = JSON.parse(body || '{}');
      if (state.users[user] !== password) return json(401, { message: 'Login failed' });
      return json(200, '', { 'set-cookie': `frigate_token=${state.token}; HttpOnly; Path=/; SameSite=Lax` });
    }
    if (state.users && !(req.headers.cookie ?? '').includes(`frigate_token=${state.token}`)) {
      return json(401, { message: 'Unauthorized' });
    }
    if (req.method !== 'GET') return json(405, { message: 'the monitor must only read' });
    if (req.url === '/api/stats') return json(200, (state.stats ?? stats)());
    if (req.url === '/api/config') {
      return json(state.configStatus ?? 200, state.config ?? { cameras: { hall_a: { enabled: true }, hall_b: { enabled: true } } });
    }
    if (req.url === '/api/review/summary') {
      return json(state.summaryStatus ?? 200, state.summary ?? { last24Hours: { total_alert: 7, reviewed_alert: 4, total_detection: 30, reviewed_detection: 2 } });
    }
    return json(404, { detail: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
  return state;
}
