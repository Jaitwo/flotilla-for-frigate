import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig, parseConfig } from '../src/config.js';

const MINIMAL = `
instances:
  - name: floor-1
    url: http://10.0.1.10:5000
`;
const problemsOf = (text, env) => {
  try {
    parseConfig(text, env);
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    return e.problems;
  }
  return [];
};
const has = (problems, pattern) => assert.ok(problems.some((p) => pattern.test(p)), `expected ${pattern} in ${JSON.stringify(problems)}`);

test('a minimal config gets sensible defaults', () => {
  const config = parseConfig(MINIMAL);
  assert.deepEqual(config.instances, [{ name: 'floor-1', url: 'http://10.0.1.10:5000', username: null, password: null, insecureTls: false, timeoutMs: 10_000 }]);
  assert.equal(config.pollSeconds, 60);
  assert.equal(config.thresholds.storageWarnPercent, 85);
  assert.equal(config.alerting.openAfter, 2);
  assert.deepEqual(config.notify, []);
  assert.deepEqual(config.server, { host: '127.0.0.1', port: 8380 });
  assert.equal(config.stateFile, 'data/state.json');
});

test('secrets come from the environment, and a missing one is named without printing others', () => {
  const text = `
instances:
  - name: floor-1
    url: https://10.0.0.5:8971/
    username: monitor
    password: \${FLOOR1_PASSWORD}
    insecure_tls: true
notify:
  - type: telegram
    bot_token: \${TG_TOKEN}
    chat_id: 12345
    only: critical
`;
  const config = parseConfig(text, { FLOOR1_PASSWORD: 'p4ss', TG_TOKEN: 'abc:def' });
  assert.equal(config.instances[0].password, 'p4ss');
  assert.equal(config.instances[0].url, 'https://10.0.0.5:8971');
  assert.equal(config.instances[0].insecureTls, true);
  assert.deepEqual(config.notify, [{ type: 'telegram', only: 'critical', bot_token: 'abc:def', chat_id: '12345' }]);

  const problems = problemsOf(text, { TG_TOKEN: 'abc:def' });
  assert.deepEqual(problems, ['instances[0].password: environment variable FLOOR1_PASSWORD is not set']);
  assert.ok(!problems.join(' ').includes('abc:def'));
});

test('every mistake is reported at once, with where it is', () => {
  const problems = problemsOf(`
instances:
  - name: Floor 2
    url: ftp://x
    username: monitor
  - name: floor-2
    url: http://user:pw@10.0.0.6:5000
    timeout_seconds: 0
  - name: floor-2
    url: http://10.0.0.7:5000
    colour: blue
poll_seconds: 2
thresholds: { storage_warn_percent: 99, storage_critical_percent: 90, camera_min_fps: "one" }
alerting: { open_after: 0 }
notify:
  - type: pager
  - type: ntfy
  - type: webhook
    url: example.org/hook
server: { port: 99999 }
extra: true
`);
  has(problems, /instances\[0\]\.name: use lowercase/);
  has(problems, /instances\[0\]\.url: must be an http/);
  has(problems, /instances\[0\]: set both username and password/);
  has(problems, /instances\[1\]\.url: put the login in username and password/);
  has(problems, /instances\[1\]\.timeout_seconds/);
  has(problems, /instances\[2\]\.name: "floor-2" is used twice/);
  has(problems, /instances\[2\]: unknown setting "colour"/);
  has(problems, /poll_seconds: must be a number between 10 and 3600/);
  has(problems, /thresholds\.camera_min_fps: must be a number/);
  has(problems, /storage_warn_percent must not be above/);
  has(problems, /alerting\.open_after: must be a whole number/);
  has(problems, /notify\[0\]\.type: must be one of telegram, ntfy, webhook/);
  has(problems, /notify\[1\]\.url: is required for ntfy/);
  has(problems, /notify\[2\]\.url: must start with http/);
  has(problems, /server\.port/);
  has(problems, /config: unknown setting "extra"/);
});

test('broken or empty files say what is wrong', () => {
  has(problemsOf('instances: [oops'), /not valid YAML/);
  has(problemsOf(''), /must be a YAML mapping/);
  has(problemsOf('instances: []'), /list at least one Frigate instance/);
  assert.throws(() => loadConfig('does-not-exist.yml'), /no such file\. Copy config\.example\.yml/);
});
