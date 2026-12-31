import { fetchAllowedHops, safeHttps, mediaHostAllowed } from '../../lib/security.js';
import { awaitHeaders, downloadBody, MAX_TRANSFER_BYTES, reserveDownload } from '../../lib/download.js';
import { createParseLog } from '../../lib/parse-log.js';

// 被拉黑的 IP / 设备 / 指纹也不能下载（只查黑名单，不记）
const pl = createParseLog('tiktok');
// Cloudflare Pages Function: 下载代理
// 中转 TikTok CDN 文件并加上 Content-Disposition，iPhone 上会弹出下载提示
// 仅允许 TikTok 相关域名，防止被当成公开代理滥用。
// 精确后缀匹配：host 等于某个域名，或以「.域名」结尾（以前用 includes 关键字，tiktok.com.evil.com 也能过）
export async function onRequest(context) {
  return pl.guard(context.request, context.env || {}, context, () => handleDl(context));
}

// Content-Disposition：filename 给 ASCII 兜底，filename* 给 UTF-8 原名（RFC 6266 / 5987）
function contentDisposition(type, name) {
  const safe = String(name || '').replace(/[\x00-\x1f\x7f"\\/]/g, '');
  const raw = Array.from(safe).slice(0, 80).join('') || 'download';
  const ascii = raw.replace(/[^\x20-\x7e]/g, '_').replace(/[;%]/g, '_') || 'download';
  const star = encodeURIComponent(raw).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return type + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + star;
}

// BEGIN shared/backend/media-range.js
// A decompressed 206 or an unrelated slice cannot be appended to a local file.
// Accept a shorter prefix of the requested interval (some CDNs cap each part).
function validMediaPart(response, request) {
  const headers = response.headers;
  if ((headers.get('Content-Encoding') || 'identity').toLowerCase() !== 'identity') return false;
  const actual = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(headers.get('Content-Range') || '');
  const wanted = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('Range') || '');
  if (!actual || !wanted || !(wanted[1] || wanted[2])) return false;
  const start = Number(actual[1]), end = Number(actual[2]);
  const total = actual[3] === '*' ? null : Number(actual[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return false;
  if (total !== null && (!Number.isSafeInteger(total) || end >= total)) return false;
  const length = headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) !== end - start + 1)) return false;
  if (wanted[1]) return start === Number(wanted[1]) && (!wanted[2] || end <= Number(wanted[2]));
  return total !== null && start === Math.max(0, total - Number(wanted[2])) && end === total - 1;
}
// END shared/backend/media-range.js

async function handleDl(context) {
  const req = context.request;
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const isHead = method === 'HEAD';
  const sp = new URL(req.url).searchParams;
  const target = sp.get('url') || '';
  const filename = sp.get('filename') || 'tiktok.mp4';
  const inline = sp.get('inline') === '1';

  let u;
  try {
    u = new URL(target);
  } catch (e) {
    return new Response('bad url', { status: 400 });
  }
  if (!safeHttps(u)) return new Response('bad protocol', { status: 400 });
  if (!mediaHostAllowed(u.hostname)) return new Response('host not allowed', { status: 403 });

  const lease = await reserveDownload(context);
  if (lease instanceof Response) return lease;
  let r, streaming = false;
  try {
    const upHeaders = {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      Referer: 'https://www.tiktok.com/',
    };
    // 转发客户端的 Range（拖进度条 / 断点 / 大小探测都靠它）；格式不对的 Range 直接忽略
    const range = req.headers.get('Range') || '';
    if (/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) upHeaders.Range = range;
    upHeaders['Accept-Encoding'] = 'identity';
    const ifRange = req.headers.get('If-Range');
    if (upHeaders.Range && ifRange && ifRange.length <= 512) upHeaders['If-Range'] = ifRange;
    // 手动跟随跳转（最多 5 跳），每一跳都重新校验 https + 域名白名单
    // 上游一律用 GET：TikTok CDN（Akamai）对 HEAD 回 503；客户端 HEAD 在下面取消包体，只回响应头
    r = await awaitHeaders(lease.signal, () => fetchAllowedHops(u.toString(), {
      method: 'GET',
      signal: lease.signal,
      headers: upHeaders,
    }, host => !lease.signal.aborted && mediaHostAllowed(host)));
    if (!r) return new Response('host not allowed', { status: 403 });
    if (r.status === 416) {
      const h416 = new Headers({ 'Cache-Control': 'no-store' });
      const cr = r.headers.get('Content-Range');
      if (cr) h416.set('Content-Range', cr);
      return new Response(null, { status: 416, headers: h416 });
    }
    if (![200, 206].includes(r.status) || (!isHead && !r.body)) {
      // 记下媒体域名和上游状态码，方便在 Cloudflare 日志里看是哪一路给了不可用的直链
      try { console.log(JSON.stringify({ ev: 'tiktok_dl_fail', host: u.hostname, status: r.status })); } catch {}
      return new Response('upstream fetch failed: ' + r.status, { status: 502, headers: { 'X-Upstream-Status': String(r.status) } });
    }

    const type = (r.headers.get('Content-Type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    if (!/^(?:(?:video|audio)\/[a-z0-9.+-]+|image\/(?:jpeg|png|webp|gif|avif|heic|heif)|application\/octet-stream)$/.test(type)) {
      return new Response('unexpected media type', { status: 502 });
    }
    const h = new Headers();
    h.set('Content-Type', type);
    const len = r.headers.get('Content-Length');
    if (len !== null && !/^\d+$/.test(len)) return new Response('invalid length', { status: 502 });
    if (Number(len) > MAX_TRANSFER_BYTES) return new Response('file too large', { status: 413 });
    if (len !== null) h.set('Content-Length', len);
    for (const key of ['etag', 'last-modified']) {
      if (r.headers.has(key)) h.set(key, r.headers.get(key));
    }
    const ar = r.headers.get('Accept-Ranges');
    if (ar) h.set('Accept-Ranges', ar);
    const status = r.status;
    if (status === 206) {
      if (!validMediaPart(r, req)) return new Response('invalid range', { status: 502 });
      h.set('Content-Range', r.headers.get('Content-Range'));
      h.set('Accept-Ranges', 'bytes');
    }
    h.set('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', filename));
    h.set('Cache-Control', 'no-store');
    h.set('X-Content-Type-Options', 'nosniff');
    const identity = (r.headers.get('content-encoding') || 'identity').toLowerCase() === 'identity';
    if (!identity) {
      for (const key of ['etag','last-modified','content-length','accept-ranges']) h.delete(key);
    }
    const size = identity && len !== null ? Number(len) : null;
    const body = isHead ? null : downloadBody(r.body, size, lease);
    const result = new Response(body, { status, headers: h });
    streaming = !isHead;
    return result;
  } catch {
    return new Response('proxy error', { status: lease.signal.aborted ? 504 : 502 });
  } finally {
    if (!streaming) {
      lease.release();
      r?.body?.cancel().catch(() => {});
    }
  }
}
