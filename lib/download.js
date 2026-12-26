import { ipLimitKey, originAllowed, withTimeout } from './security.js';

const TRANSFER_MS = 120_000;
const D1_MS = 2_000;
const PER_MINUTE = 60;
const CONCURRENT = 4;
export const MAX_TRANSFER_BYTES = 2 * 1024 ** 3;

function networkKey(ip) {
  if (!ip) return '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    return ip.split('.').every(n => String(+n) === n && +n < 256) ? ip : '';
  }
  if (!/^[a-f\d:.]{2,45}$/i.test(ip)) return '';
  let address;
  try { address = new URL('http://[' + ip + ']').hostname.slice(1, -1); }
  catch { return ''; }
  const mapped = /^::ffff:([a-f\d]+):([a-f\d]+)$/.exec(address);
  if (mapped) {
    const a = parseInt(mapped[1], 16), b = parseInt(mapped[2], 16);
    return [a >> 8, a & 255, b >> 8, b & 255].join('.');
  }
  return ipLimitKey(address);
}

function deny(status, error) {
  const headers = { 'Cache-Control': 'no-store' };
  if (status === 429) headers['Retry-After'] = '5';
  return Response.json({ ok: false, error }, { status, headers });
}

// D1 arbitrates GET, HEAD, inline and Range together, including across isolates.
// A finished request counts towards the minute, but no longer occupies a slot.
export async function reserveDownload(context) {
  const { request, env } = context;
  const origin = request.headers.get('Origin');
  if (origin !== null ? !originAllowed(origin, request, env) :
      request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    return deny(403, '禁止跨站下载');
  }
  const network = networkKey(request.headers.get('CF-Connecting-IP'));
  const db = env?.PARSE_DB;
  if (!network || !db?.prepare) return deny(503, '下载服务暂不可用');
  const now = Date.now();
  const prefix = 'tiktok_media:' + network + ':';
  const since = t => prefix + String(Math.max(t, 0)).padStart(13, '0');
  const key = since(now) + ':' + crypto.randomUUID();
  const expires = now + TRANSFER_MS;
  try {
    const admitted = await withTimeout(db.prepare(
      'INSERT INTO rate_counter(k,n,last,exp) SELECT ?,1,?,? WHERE ' +
      '(SELECT COUNT(*) FROM rate_counter WHERE k>=? AND k<? AND last>?) < ? AND ' +
      '(SELECT COUNT(*) FROM rate_counter WHERE k>=? AND k<? AND n=1 AND exp>?) < ? RETURNING k'
    ).bind(key, now, expires,
      since(now - 60000), prefix + '~', now - 60000, PER_MINUTE,
      since(now - TRANSFER_MS), prefix + '~', now, CONCURRENT
    ).first(), D1_MS);
    if (!admitted) return deny(429, '下载请求过多，请稍后重试');
  } catch { return deny(503, '下载服务暂不可用'); }

  const ctrl = new AbortController();
  const abort = () => ctrl.abort(request.signal.reason);
  if (request.signal?.aborted) abort();
  else request.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => ctrl.abort(new Error('下载超时')), Math.max(0, expires - Date.now()));
  // Register before returning the stream. On disconnect workerd may otherwise
  // discard the pipe's cancellation callback before the D1 write can start.
  let settle;
  const done = new Promise(resolve => { settle = resolve; });
  try { context.waitUntil?.(done); } catch { /* Best effort after disconnect. */ }
  async function clearSlot() {
    try {
      await withTimeout(db.prepare('UPDATE rate_counter SET n=0 WHERE k=?').bind(key).run(), D1_MS);
    } catch { /* A failed write cannot keep the slot beyond expires. */ }
  }
  let released = false;
  function release() {
    if (released) return;
    released = true;
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', abort);
    settle(clearSlot());
  }
  return { signal: ctrl.signal, release };
}

// The same deadline covers redirects, response headers and all body reads.
// Stop waiting even if a pending upstream ignores abort or stalls on cancel.
export async function awaitHeaders(signal, start) {
  if (signal.aborted) throw signal.reason;
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const pending = start().then(response => {
      if (signal.aborted) {
        response?.body?.cancel().catch(() => {});
        throw signal.reason;
      }
      return response;
    });
    return await Promise.race([pending, stopped]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function downloadBody(body, size, { signal, release }) {
  const reader = body.getReader();
  let controller, ended = false, bytes = 0;
  function finish() {
    ended = true;
    signal.removeEventListener('abort', abort);
    release();
  }
  function fail(error) {
    if (ended) return;
    finish();
    reader.cancel(error).catch(() => {});
    controller.error(error);
  }
  function abort() { fail(signal.reason); }
  const stream = new ReadableStream({
    start(c) {
      controller = c;
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(c) {
      try {
        const { done, value } = await reader.read();
        if (ended) return;
        if (done) {
          if (size !== null && bytes !== size) throw new RangeError('文件传输不完整');
          finish();
          c.close();
          return;
        }
        bytes += value.byteLength;
        if (bytes > MAX_TRANSFER_BYTES) throw new RangeError('文件超过下载上限');
        if (size !== null && bytes > size) throw new RangeError('文件长度不符');
        c.enqueue(value);
      } catch (err) { fail(err); }
    },
    cancel(reason) {
      finish();
      reader.cancel(reason).catch(() => {});
    },
  }, { highWaterMark: 0 });

  // Workers derives Content-Length from a fixed-length stream, not the header.
  if (typeof FixedLengthStream === 'function' && size > 0) {
    const { readable, writable } = new FixedLengthStream(size);
    stream.pipeTo(writable).catch(() => {});
    return readable;
  }
  return stream;
}
