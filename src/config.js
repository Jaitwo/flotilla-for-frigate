// Reads and checks the YAML config. Every mistake is reported with the path
// of the setting and what to change, and all of them at once, so a first run
// doesn't turn into fixing one line at a time.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { DEFAULT_ALERTING } from './alerts.js';
import { DEFAULT_THRESHOLDS } from './health.js';

export class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Config has ${problems.length} problem${problems.length === 1 ? '' : 's'}:\n` + problems.map((p) => `  - ${p}`).join('\n'));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const NOTIFIERS = {
  telegram: ['bot_token', 'chat_id'],
  ntfy: ['url'],
  webhook: ['url'],
};
const THRESHOLD_KEYS = {
  camera_min_fps: 'cameraMinFps',
  detector_max_ms: 'detectorMaxMs',
  detector_stuck_seconds: 'detectorStuckSeconds',
  storage_warn_percent: 'storageWarnPercent',
  storage_critical_percent: 'storageCriticalPercent',
  warmup_seconds: 'warmupSeconds',
};
const ALERTING_KEYS = {
  open_after: 'openAfter',
  resolve_after: 'resolveAfter',
  remind_every_minutes: 'remindEveryMinutes',
};

/**
 * @param {string} path
 * @param {Record<string, string|undefined>} [env]
 */
export function loadConfig(path, env = process.env) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new ConfigError([`cannot read ${path}: ${e.code === 'ENOENT' ? 'no such file. Copy config.example.yml to start' : e.message}`]);
  }
  return parseConfig(text, env);
}

/**
 * @param {string} text  YAML
 * @param {Record<string, string|undefined>} [env]
 */
export function parseConfig(text, env = {}) {
  /** @type {string[]} */
  const problems = [];
  let raw;
  try {
    raw = parse(text);
  } catch (e) {
    throw new ConfigError([`not valid YAML: ${String(e.message).split('\n')[0]}`]);
  }
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(['the file must be a YAML mapping with an "instances" list']);
  }

  // ${NAME} is replaced from the environment, so secrets stay out of the file.
  const fill = (value, where) => {
    if (typeof value !== 'string') return value;
    return value.replace(ENV_RE, (_, name) => {
      if (env[name] == null || env[name] === '') {
        problems.push(`${where}: environment variable ${name} is not set`);
        return '';
      }
      return env[name];
    });
  };
  const known = (object, allowed, where) => {
    for (const key of Object.keys(object)) {
      if (!allowed.includes(key)) problems.push(`${where}: unknown setting "${key}" (allowed: ${allowed.join(', ')})`);
    }
  };
  const numbers = (object, map, defaults, where) => {
    const out = { ...defaults };
    if (object == null) return out;
    if (typeof object !== 'object' || Array.isArray(object)) {
      problems.push(`${where}: must be a mapping`);
      return out;
    }
    known(object, Object.keys(map), where);
    for (const [key, target] of Object.entries(map)) {
      if (object[key] === undefined) continue;
      if (typeof object[key] !== 'number' || !Number.isFinite(object[key]) || object[key] < 0) {
        problems.push(`${where}.${key}: must be a number, 0 or more`);
      } else {
        out[target] = object[key];
      }
    }
    return out;
  };

  known(raw, ['instances', 'poll_seconds', 'thresholds', 'alerting', 'notify', 'server', 'state_file'], 'config');

  const instances = [];
  if (!Array.isArray(raw.instances) || raw.instances.length === 0) {
    problems.push('instances: list at least one Frigate instance');
  } else {
    const names = new Set();
    raw.instances.forEach((item, i) => {
      const where = `instances[${i}]`;
      if (item == null || typeof item !== 'object' || Array.isArray(item)) {
        problems.push(`${where}: must be a mapping with name and url`);
        return;
      }
      known(item, ['name', 'url', 'username', 'password', 'insecure_tls', 'timeout_seconds'], where);
      const name = item.name;
      if (typeof name !== 'string' || !NAME_RE.test(name)) {
        problems.push(`${where}.name: use lowercase letters, digits, "-" or "_" (for example floor-1)`);
      } else if (names.has(name)) {
        problems.push(`${where}.name: "${name}" is used twice`);
      } else {
        names.add(name);
      }
      let url = null;
      try {
        url = new URL(String(fill(item.url, `${where}.url`)));
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
        if (url.username || url.password) {
          problems.push(`${where}.url: put the login in username and password, not in the URL`);
        }
      } catch {
        problems.push(`${where}.url: must be an http:// or https:// address, for example https://192.168.1.20:8971`);
        url = null;
      }
      const username = fill(item.username, `${where}.username`);
      const password = fill(item.password, `${where}.password`);
      if ((username == null) !== (password == null)) {
        problems.push(`${where}: set both username and password, or neither (for Frigate's unauthenticated port)`);
      }
      for (const [key, value] of [['username', username], ['password', password]]) {
        if (value != null && typeof value !== 'string') problems.push(`${where}.${key}: must be text (quote it if it is a number)`);
      }
      if (item.insecure_tls !== undefined && typeof item.insecure_tls !== 'boolean') {
        problems.push(`${where}.insecure_tls: must be true or false`);
      }
      const timeout = item.timeout_seconds ?? 10;
      if (typeof timeout !== 'number' || timeout <= 0 || timeout > 120) {
        problems.push(`${where}.timeout_seconds: must be a number between 1 and 120`);
      }
      instances.push({
        name,
        url: url ? url.href.replace(/\/+$/, '') : '',
        username: username ?? null,
        password: password ?? null,
        insecureTls: item.insecure_tls === true,
        timeoutMs: (typeof timeout === 'number' ? timeout : 10) * 1000,
      });
    });
  }

  const pollSeconds = raw.poll_seconds ?? 60;
  if (typeof pollSeconds !== 'number' || pollSeconds < 10 || pollSeconds > 3600) {
    problems.push('poll_seconds: must be a number between 10 and 3600');
  }

  const thresholds = numbers(raw.thresholds, THRESHOLD_KEYS, DEFAULT_THRESHOLDS, 'thresholds');
  if (thresholds.storageWarnPercent > thresholds.storageCriticalPercent) {
    problems.push('thresholds: storage_warn_percent must not be above storage_critical_percent');
  }
  const alerting = numbers(raw.alerting, ALERTING_KEYS, DEFAULT_ALERTING, 'alerting');
  for (const key of ['openAfter', 'resolveAfter']) {
    if (!Number.isInteger(alerting[key]) || alerting[key] < 1) {
      problems.push(`alerting.${key === 'openAfter' ? 'open_after' : 'resolve_after'}: must be a whole number, 1 or more`);
    }
  }

  const notify = [];
  if (raw.notify != null && !Array.isArray(raw.notify)) {
    problems.push('notify: must be a list');
  } else {
    (raw.notify ?? []).forEach((item, i) => {
      const where = `notify[${i}]`;
      const required = item && typeof item === 'object' ? NOTIFIERS[item.type] : undefined;
      if (!required) {
        problems.push(`${where}.type: must be one of ${Object.keys(NOTIFIERS).join(', ')}`);
        return;
      }
      known(item, ['type', ...required, 'only'], where);
      const out = { type: item.type, only: item.only ?? 'all' };
      if (!['all', 'critical'].includes(out.only)) problems.push(`${where}.only: must be "all" or "critical"`);
      for (const key of required) {
        const value = fill(item[key] == null ? item[key] : String(item[key]), `${where}.${key}`);
        if (typeof value !== 'string' || value === '') {
          if (item[key] == null) problems.push(`${where}.${key}: is required for ${item.type}`);
        } else if (key === 'url' && !/^https?:\/\//.test(value)) {
          problems.push(`${where}.url: must start with http:// or https://`);
        }
        out[key] = value;
      }
      notify.push(out);
    });
  }

  const serverRaw = raw.server ?? {};
  let server = { host: '127.0.0.1', port: 8380 };
  if (typeof serverRaw !== 'object' || Array.isArray(serverRaw)) {
    problems.push('server: must be a mapping with host and port');
  } else {
    known(serverRaw, ['host', 'port'], 'server');
    server = { host: serverRaw.host ?? '127.0.0.1', port: serverRaw.port ?? 8380 };
    if (typeof server.host !== 'string') problems.push('server.host: must be text, for example 127.0.0.1');
    if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
      problems.push('server.port: must be a whole number between 1 and 65535');
    }
  }

  const stateFile = raw.state_file ?? 'data/state.json';
  if (typeof stateFile !== 'string' || stateFile === '') problems.push('state_file: must be a file path');

  if (problems.length) throw new ConfigError(problems);
  return { instances, pollSeconds, thresholds, alerting, notify, server, stateFile };
}
