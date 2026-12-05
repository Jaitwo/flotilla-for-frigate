import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendNotices } from '../src/notify.js';

const critical = { kind: 'opened', key: 'a', instance: 'floor-1', severity: 'critical', summary: 'floor-1 does not answer', since: 0 };
const warning = { kind: 'opened', key: 'b', instance: 'floor-1', severity: 'warning', summary: 'floor-1: /rec is 86% full', since: 0 };
const ok = { ok: true, status: 200 };

function recorder(answers = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const answer = answers[calls.length - 1] ?? ok;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, fetch };
}

test('each channel gets one message with every notice, in its own format', async () => {
  const { calls, fetch } = recorder();
  const channels = [
    { type: 'telegram', only: 'all', bot_token: 'SECRET', chat_id: '42' },
    { type: 'ntfy', only: 'all', url: 'https://ntfy.example/fleet' },
    { type: 'webhook', only: 'all', url: 'https://hooks.example/x' },
  ];
  const result = await sendNotices(channels, [critical, warning], 0, { fetch, log: () => {} });
  assert.deepEqual(result, { sent: 3, failed: [] });

  const telegram = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].url, 'https://api.telegram.org/botSECRET/sendMessage');
  assert.equal(telegram.chat_id, '42');
  assert.equal(telegram.text, 'PROBLEM: floor-1 does not answer\nPROBLEM: floor-1: /rec is 86% full');

  assert.equal(calls[1].init.body, telegram.text);
  assert.equal(calls[1].init.headers.priority, 'high');

  const hook = JSON.parse(calls[2].init.body);
  assert.equal(hook.notices.length, 2);
  assert.equal(hook.text, telegram.text);
});

test('a critical-only channel skips warnings, and is not called when nothing is left', async () => {
  const { calls, fetch } = recorder();
  const channels = [{ type: 'ntfy', only: 'critical', url: 'https://ntfy.example/fleet' }];
  await sendNotices(channels, [warning], 0, { fetch, log: () => {} });
  assert.equal(calls.length, 0);
  await sendNotices(channels, [critical, warning], 0, { fetch, log: () => {} });
  assert.equal(calls[0].init.body, 'PROBLEM: floor-1 does not answer');
});

test('a failing channel is reported without its secret and does not stop the rest', async () => {
  const { calls, fetch } = recorder({ 0: { ok: false, status: 401 }, 1: new Error('getaddrinfo ENOTFOUND') });
  const lines = [];
  const channels = [
    { type: 'telegram', only: 'all', bot_token: 'SECRET', chat_id: '42' },
    { type: 'ntfy', only: 'all', url: 'https://ntfy.example/fleet' },
    { type: 'webhook', only: 'all', url: 'https://hooks.example/x' },
  ];
  const result = await sendNotices(channels, [critical], 0, { fetch, log: (line) => lines.push(line) });
  assert.equal(calls.length, 3);
  assert.deepEqual(result, { sent: 1, failed: ['notify[0] (telegram)', 'notify[1] (ntfy)'] });
  assert.deepEqual(lines, ['notify[0] (telegram) failed: answered HTTP 401', 'notify[1] (ntfy) failed: getaddrinfo ENOTFOUND']);
  assert.ok(!lines.join(' ').includes('SECRET'));
});

test('a resolved notice is not sent as high priority', async () => {
  const { calls, fetch } = recorder();
  await sendNotices([{ type: 'ntfy', only: 'all', url: 'https://ntfy.example/fleet' }],
    [{ ...critical, kind: 'resolved' }], 5 * 60_000, { fetch, log: () => {} });
  assert.equal(calls[0].init.headers.priority, 'default');
  assert.equal(calls[0].init.body, 'RESOLVED: floor-1 does not answer (5 min)');
});
