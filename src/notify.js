// Sends notices to the channels in the config. A channel that fails must not
// stop the others or the poller, and must never put a secret in the log:
// Telegram's address carries the bot token, so errors name the channel only.
import { formatNotice } from './alerts.js';

/**
 * @param {object[]} channels  from the config
 * @param {import('./alerts.js').Notice[]} notices
 * @param {number} now
 * @param {{ fetch?: typeof fetch, log?: (line: string) => void }} [deps]
 * @returns {Promise<{ sent: number, failed: string[] }>}
 */
export async function sendNotices(channels, notices, now, deps = {}) {
  const doFetch = deps.fetch ?? fetch;
  const log = deps.log ?? ((line) => console.error(line));
  let sent = 0;
  const failed = [];
  for (const [index, channel] of channels.entries()) {
    const wanted = notices.filter((n) => channel.only !== 'critical' || n.severity === 'critical');
    if (!wanted.length) continue;
    const text = wanted.map((n) => formatNotice(n, now)).join('\n');
    const label = `notify[${index}] (${channel.type})`;
    try {
      const response = await doFetch(...request(channel, text, wanted));
      if (!response.ok) throw new Error(`answered HTTP ${response.status}`);
      sent += 1;
    } catch (e) {
      // e.message from fetch never includes the URL; the label never includes a secret.
      failed.push(label);
      log(`${label} failed: ${e.name === 'TimeoutError' ? 'timed out' : e.message}`);
    }
  }
  return { sent, failed };
}

/** @returns {[string, RequestInit]} */
function request(channel, text, notices) {
  const signal = AbortSignal.timeout(15_000);
  if (channel.type === 'telegram') {
    return [`https://api.telegram.org/bot${channel.bot_token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: channel.chat_id, text, disable_web_page_preview: true }),
      signal,
    }];
  }
  if (channel.type === 'ntfy') {
    const worst = notices.some((n) => n.severity === 'critical' && n.kind !== 'resolved');
    return [channel.url, {
      method: 'POST',
      headers: { title: 'Flotilla', priority: worst ? 'high' : 'default', tags: worst ? 'rotating_light' : 'information_source' },
      body: text,
      signal,
    }];
  }
  return [channel.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, notices }),
    signal,
  }];
}
