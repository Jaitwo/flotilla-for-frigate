import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mockFrigate, stats } from './mock-frigate.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = (args, env = {}) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 20_000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
});
const configFile = (text) => {
  const path = join(mkdtempSync(join(tmpdir(), 'flotilla-cli-')), 'config.yml');
  writeFileSync(path, text);
  return path;
};

test('--check prints each instance and exits 0 when all are healthy', async (t) => {
  const mock = await mockFrigate({ users: { flotilla: 'pw-from-env' } });
  t.after(mock.close);
  const path = configFile(`instances:\n  - { name: floor-1, url: "${mock.url}", username: flotilla, password: "\${FLOOR1}" }\n`);
  const result = await run(['--check', '--config', path], { FLOOR1: 'pw-from-env' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^OK\s+floor-1\s+Frigate 0\.18\.3-a19e23a, 2 cameras$/m);
  assert.ok(!(result.stdout + result.stderr).includes('pw-from-env'));
});

test('--check says how many cameras are switched off, so a quiet instance is not mistaken for an empty one', async (t) => {
  const off = await mockFrigate({ config: { cameras: { hall_a: { enabled: false }, hall_b: { enabled: true } } } });
  const one = await mockFrigate({ config: { cameras: { hall_a: { enabled: true } } }, stats: () => {
    const s = stats();
    delete s.cameras.hall_b;
    return s;
  } });
  t.after(off.close);
  t.after(one.close);
  const result = await run(['--check', '-c', configFile(`instances:
  - { name: a, url: "${off.url}" }
  - { name: b, url: "${one.url}" }
`)]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^OK\s+a\s+Frigate \S+, 1 of 2 cameras switched on$/m);
  assert.match(result.stdout, /^OK\s+b\s+Frigate \S+, 1 camera$/m);
});

test('--check exits 2 on a critical problem and 1 on warnings only, listing them', async (t) => {
  const down = stats();
  down.cameras.hall_a.camera_fps = 0;
  const shaky = stats();
  shaky.cameras.hall_a.connection_quality = 'poor';
  const a = await mockFrigate({ stats: () => down });
  const b = await mockFrigate({ stats: () => shaky });
  t.after(a.close);
  t.after(b.close);
  const critical = await run(['--check', '-c', configFile(`instances:\n  - { name: a, url: "${a.url}" }\n  - { name: gone, url: "http://127.0.0.1:9", timeout_seconds: 2 }\n`)]);
  assert.equal(critical.code, 2);
  assert.match(critical.stdout, /^PROBLEM\s+a\s/m);
  assert.match(critical.stdout, /- a: camera "hall_a" is sending no video \(0 fps\)/);
  assert.match(critical.stdout, /^PROBLEM\s+gone\s+no data: /m);
  const warning = await run(['--check', '-c', configFile(`instances:\n  - { name: b, url: "${b.url}" }\n`)]);
  assert.equal(warning.code, 1);
  assert.match(warning.stdout, /^WARNING\s+b\s/m);
});

test('a bad or missing config exits 3 and says what to fix', async () => {
  const missing = await run(['--check', '-c', join(tmpdir(), 'flotilla-nope.yml')]);
  assert.equal(missing.code, 3);
  assert.match(missing.stderr, /no such file\. Copy config\.example\.yml/);
  const bad = await run(['--check', '-c', configFile('instances:\n  - { name: "Bad Name", url: nope }\n')]);
  assert.equal(bad.code, 3);
  assert.match(bad.stderr, /instances\[0\]\.name/);
  assert.match(bad.stderr, /instances\[0\]\.url/);
  assert.equal((await run(['--frobnicate'])).code, 3);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Not affiliated with Frigate/);
});

test('the example config is valid once its secrets are set', async () => {
  const { parseConfig } = await import('../src/config.js');
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('../config.example.yml', import.meta.url), 'utf8');
  const config = parseConfig(text, { FLOOR1_PASSWORD: 'a', FLOOR2_PASSWORD: 'b', TELEGRAM_BOT_TOKEN: 'c' });
  assert.equal(config.instances.length, 2);
  assert.equal(config.notify[0].type, 'telegram');
});
