// A small HTTP client on node:http/https. Global fetch cannot accept one
// instance's self-signed certificate without changing TLS for the whole
// process, and Frigate's authenticated port ships with a self-signed one.
import http from 'node:http';
import https from 'node:https';

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string,string>, body?: string,
 *           insecureTls?: boolean, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, text: string }>}
 */
export function request(url, options = {}) {
  const target = new URL(url);
  const lib = target.protocol === 'https:' ? https : http;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    const req = lib.request(target, {
      method: options.method ?? 'GET',
      headers: { accept: 'application/json', ...(options.body ? { 'content-length': Buffer.byteLength(options.body) } : {}), ...options.headers },
      ...(target.protocol === 'https:' ? { rejectUnauthorized: !options.insecureTls } : {}),
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy(new Error('response larger than 8 MB'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    // One deadline for the whole exchange, not per idle gap.
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

/** A short reason a person can act on, with no address or secret in it. */
export function explain(error, timeoutMs = 10_000) {
  const code = error?.code ?? '';
  if (code === 'ETIMEDOUT') return `timed out after ${Math.round(timeoutMs / 1000)} s`;
  if (code === 'ECONNREFUSED') return 'connection refused (is Frigate running, and is the port right?)';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'host name not found';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'host unreachable (network or VPN down?)';
  if (code === 'ECONNRESET') return 'connection reset';
  if (TLS_CODES.has(code)) return "TLS certificate not trusted (for Frigate's self-signed certificate set insecure_tls: true)";
  if (code === 'EPROTO' || code === 'ERR_SSL_WRONG_VERSION_NUMBER') return 'TLS handshake failed (is the URL http:// on an https port, or the reverse?)';
  return String(error?.message ?? error ?? 'unknown error').slice(0, 120);
}
