// Pages Functions 共用的安全辅助（由 functions/* 引入；不含任何密钥）
/* ================= 安全辅助（Round 2）：IP 归一 / CORS 白名单 / 管理员 Cookie 登录 / 跳转逐跳校验 ================= */
// 限流用的 IP 键：IPv4 原样；IPv6 归一到 /64（同一用户通常独占一个 /64，换后 64 位就能拿新配额）
export function ipLimitKey(ip) {
  ip = String(ip || '').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  let s = ip.split('%')[0];
  const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4 && /^::(ffff:)?[\d.]+$/.test(s)) return v4[1]; // IPv4-mapped，按 IPv4 算
  if (v4) s = s.slice(0, -v4[1].length) + '0:0';
  const halves = s.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  let parts = head;
  if (halves.length > 1) {
    const tail = halves[1] ? halves[1].split(':') : [];
    parts = head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
  }
  parts = parts.slice(0, 4).map((x) => (parseInt(x || '0', 16) || 0).toString(16));
  while (parts.length < 4) parts.push('0');
  return parts.join(':') + '::/64';
}
export function clientIpKey(request) {
  return ipLimitKey(request.headers.get('cf-connecting-ip') || '');
}

// CORS：只给本站来源回显 Origin（同源、站点 pages.dev 域名及其预览子域、环境变量 ALLOWED_ORIGINS 里的自定义域名）
export const SITE_ORIGINS = ["https://tiktokshipingjiexi.pages.dev"];
export function originAllowed(origin, request, env) {
  if (!origin) return false;
  let o;
  try { o = new URL(origin); } catch { return false; }
  if (origin === new URL(request.url).origin) return true;
  const extra = String((env && env.ALLOWED_ORIGINS) || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (SITE_ORIGINS.includes(origin) || extra.includes(origin)) return true;
  return o.protocol === 'https:' && SITE_ORIGINS.some((s) => o.hostname.endsWith('.' + new URL(s).hostname));
}
export function applyCors(request, env, resp) {
  if (!resp || !new URL(request.url).pathname.startsWith('/api/')) return resp;
  const origin = request.headers.get('Origin') || '';
  const r = new Response(resp.body, resp);
  r.headers.delete('Access-Control-Allow-Origin');
  if (originAllowed(origin, request, env)) r.headers.set('Access-Control-Allow-Origin', origin);
  r.headers.append('Vary', 'Origin');
  return r;
}

// 代理抓取：手动跟随跳转（最多 maxHops 次），每一跳都只允许 https + 白名单域名，否则返回 null
export async function fetchAllowedHops(url, init, isAllowed, maxHops = 5) {
  let cur = String(url);
  for (let hop = 0; hop <= maxHops; hop++) {
    let u;
    try { u = new URL(cur); } catch { return null; }
    if (u.protocol !== 'https:' || !isAllowed(u.hostname)) return null;
    const resp = await fetch(u.toString(), { ...init, redirect: 'manual' });
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc) {
      try { if (resp.body) await resp.body.cancel(); } catch {}
      try { cur = new URL(loc, u).toString(); } catch { return null; }
      continue;
    }
    return resp;
  }
  return null;
}

// 管理员登录：POST /api/admin/login 校验 Turnstile + FEEDBACK_ADMIN_KEY 后下发 HttpOnly Cookie（HMAC 签名，12 小时有效）；
// 已全面加固：D1 原子先占位防并发爆破（单站单 IP 10 次/15分 + 跨站全局 af_fail:global 60 次/15分，fail-closed 503）、
// 随机 key HMAC-SHA256 双摘要定长恒时比对、严格同源（拒绝无 Origin 裸 POST）、流式 4KB 请求体上限、
// 登出立即服务端吊销 Cookie（jx_rev:*）、彻底下线 URL ?key= 明文密码登录。
export const ADMIN_COOKIE = 'jx_admin';
export const ADMIN_SESSION_SECS = 12 * 3600;
export const ADMIN_FAIL_MAX = 10; // 同一 IP（IPv6 /64）15 分钟内最多输错 10 次
const ADMIN_FAIL_GLOBAL_MAX = 60; // 与 allfeedback 共享的跨站全局 15 分钟上限
const ADMIN_FAIL_WINDOW_SECS = 900;
const ADMIN_BODY_MAX = 4096;
const ADMIN_KEY_MAX = 256;
const ADMIN_TS_ACTION = 'admin_login';
const ADMIN_IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
function adminNormIp(raw) {
  const v = String(raw == null ? '' : raw).trim().toLowerCase();
  if (ADMIN_IPV4_RE.test(v)) return v;
  if (/^[0-9a-f:.]{2,45}(::\/64)?$/.test(v) && v.includes(':')) {
    const k = ipLimitKey(v.replace(/::\/64$/, '::'));
    return /^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){3}::\/64$/.test(k) ? k : '';
  }
  return '';
}
function adminFlagOn(v) { return /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim()); }
export function safeEqual(a, b) {
  a = String(a); b = String(b);
  const len = Math.max(a.length, b.length);
  let x = a.length ^ b.length;
  for (let i = 0; i < len; i++) x |= (i < a.length ? a.charCodeAt(i) : 0) ^ (i < b.length ? b.charCodeAt(i) : 0);
  return x === 0;
}
async function adminTimingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const nonce = new Uint8Array(32);
  crypto.getRandomValues(nonce);
  const k = await crypto.subtle.importKey('raw', nonce, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const [da, db] = await Promise.all([
    crypto.subtle.sign('HMAC', k, enc.encode(String(a))),
    crypto.subtle.sign('HMAC', k, enc.encode(String(b))),
  ]);
  const ua = new Uint8Array(da), ub = new Uint8Array(db);
  let x = 0;
  for (let i = 0; i < ua.length; i++) x |= ua[i] ^ ub[i];
  return x === 0;
}
async function adminSha256(msg) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(msg)));
  let out = '';
  for (const b of new Uint8Array(d)) out += b.toString(16).padStart(2, '0');
  return out;
}
export async function adminSig(secret, exp) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('jx-admin|' + exp)));
  let s = '';
  for (const b of sig) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function adminCookieValue(request) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === ADMIN_COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
async function adminIsRevoked(db, raw) {
  if (!db || typeof db.prepare !== 'function' || !raw) return false;
  try {
    const rev = await db.prepare('SELECT exp FROM rate_counter WHERE k = ?').bind('jx_rev:' + (await adminSha256(raw))).first();
    return !!(rev && Number(rev.exp) > Date.now());
  } catch (e) {
    if (/no such table/i.test(String((e && e.message) || e))) return false;
    return true;
  }
}
export async function isAdmin(request, env) {
  const secret = String((env && env.FEEDBACK_ADMIN_KEY) || '');
  if (!secret) return false;
  const raw = adminCookieValue(request);
  const m = raw.match(/^(\d{9,11})\.([A-Za-z0-9_-]{20,})$/);
  if (!m || Number(m[1]) < Math.floor(Date.now() / 1000)) return false;
  if (!(await adminTimingSafeEqual(m[2], await adminSig(secret, m[1])))) return false;
  if (await adminIsRevoked(env && env.PARSE_DB, raw)) return false;
  return true;
}
export async function adminSetCookie(env) {
  const secret = String(env.FEEDBACK_ADMIN_KEY);
  const db = env && env.PARSE_DB;
  let exp = Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECS;
  if (db && typeof db.prepare === 'function') {
    for (let i = 0; i < 5; i++) {
      const val = exp + '.' + (await adminSig(secret, exp));
      if (!(await adminIsRevoked(db, val))) break;
      exp++;
    }
  }
  return ADMIN_COOKIE + '=' + exp + '.' + (await adminSig(secret, exp)) +
    '; Path=/; Max-Age=' + ADMIN_SESSION_SECS + '; HttpOnly; Secure; SameSite=Strict';
}
export function adminClearCookie() {
  return ADMIN_COOKIE + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict';
}
async function adminReadJson(request, maxBytes) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413, error: '请求内容过大' };
  let raw = '';
  try {
    if (request.body && typeof request.body.getReader === 'function') {
      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { try { await reader.cancel(); } catch {} return { ok: false, status: 413, error: '请求内容过大' }; }
        chunks.push(value);
      }
      const buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
      raw = new TextDecoder().decode(buf);
    } else {
      raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > maxBytes) return { ok: false, status: 413, error: '请求内容过大' };
    }
  } catch { return { ok: false, status: 400, error: '请求格式错误' }; }
  let data;
  try { data = JSON.parse(raw); } catch { return { ok: false, status: 400, error: '请求格式错误' }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, status: 400, error: '请求格式错误' };
  return { ok: true, data };
}
async function adminVerifyTurnstile(token, env, request) {
  if (env && adminFlagOn(env.TURNSTILE_DISABLED)) return { ok: true };
  const site = String((env && env.TURNSTILE_SITE_KEY) || '').trim();
  const secret = String((env && env.TURNSTILE_SECRET_KEY) || '').trim();
  if (!site || !secret) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证未就绪，请稍后再试' };
  if (typeof token !== 'string' || !token.trim() || token.trim().length > 2048) {
    return { ok: false, status: 400, code: 'HUMAN_REQUIRED', error: '请先完成人机验证后再登录' };
  }
  try {
    const fd = new URLSearchParams({ secret, response: token.trim() });
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (ip) fd.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: fd,
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' };
    const j = await r.json().catch(() => null);
    if (!j || j.success !== true) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证未通过，请重新验证' };
    const reqHost = new URL(request.url).hostname.toLowerCase();
    if (!j.hostname || String(j.hostname).toLowerCase() !== reqHost) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证域名不匹配，请刷新重试' };
    if (String(j.action || '') !== ADMIN_TS_ACTION) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证场景不匹配，请重新验证' };
    return { ok: true };
  } catch { return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' }; }
}
async function adminReserveSlot(db, key, limit, nowMs, winMs) {
  const got = await db.prepare(
    'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ' +
    'ON CONFLICT(k) DO UPDATE SET ' +
    '  n = CASE WHEN rate_counter.exp <= ? THEN 1 ELSE rate_counter.n + 1 END, ' +
    '  last = excluded.last, ' +
    '  exp = CASE WHEN rate_counter.exp <= ? THEN excluded.exp ELSE rate_counter.exp END ' +
    'WHERE rate_counter.exp <= ? OR rate_counter.n < ? ' +
    'RETURNING n, exp'
  ).bind(key, nowMs, nowMs + winMs, nowMs, nowMs, nowMs, limit).first();
  if (got) return { ok: true };
  const cur = await db.prepare('SELECT exp FROM rate_counter WHERE k = ?').bind(key).first();
  return { ok: false, retryAfter: Math.max(1, Math.ceil(((Number(cur && cur.exp) || (nowMs + winMs)) - nowMs) / 1000)) };
}
// 校验登录密码（D1 原子先占位后验密，fail-closed）：返回 { ok } 或 { ok:false, status, error, retryAfter? }
export async function adminCheckPassword(request, env, key) {
  const secret = String((env && env.FEEDBACK_ADMIN_KEY) || '');
  if (!secret) return { ok: false, status: 500, error: '未配置管理密码 FEEDBACK_ADMIN_KEY' };
  if (typeof key !== 'string' || !key) return { ok: false, status: 400, error: '请输入管理密码' };
  if (key.length > ADMIN_KEY_MAX) return { ok: false, status: 400, error: '密码长度超出限制' };
  const ipk = adminNormIp(request.headers.get('cf-connecting-ip') || '');
  if (!ipk) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
  const host = new URL(request.url).hostname.toLowerCase();
  const db = env && env.PARSE_DB;
  const kv = env && env.FEEDBACK_KV;
  const ipKey = 'jx_fail:' + host + ':' + ipk;
  const globalKey = 'af_fail:global';
  let usedD1 = false;
  if (db && typeof db.prepare === 'function') {
    const nowMs = Date.now(), winMs = ADMIN_FAIL_WINDOW_SECS * 1000;
    try {
      const s1 = await adminReserveSlot(db, ipKey, ADMIN_FAIL_MAX, nowMs, winMs);
      if (!s1.ok) return { ok: false, status: 429, error: '密码错误次数过多，请 15 分钟后再试', retryAfter: s1.retryAfter };
      const s2 = await adminReserveSlot(db, globalKey, ADMIN_FAIL_GLOBAL_MAX, nowMs, winMs);
      if (!s2.ok) {
        try { await db.prepare('UPDATE rate_counter SET n = MAX(0, n - 1) WHERE k = ?').bind(ipKey).run(); } catch {}
        return { ok: false, status: 429, error: '当前登录尝试过于频繁，请稍后再试', retryAfter: s2.retryAfter };
      }
      usedD1 = true;
    } catch (e) {
      if (!(/no such table/i.test(String((e && e.message) || e)) && kv)) {
        return { ok: false, status: 503, error: '登录保护服务繁忙，请稍后重试' };
      }
    }
  }
  const fk = 'admfail_' + host + '_' + ipk;
  let fails = 0;
  if (!usedD1) {
    if (!kv) return { ok: false, status: 503, error: '登录保护服务暂不可用，请稍后重试' };
    try { fails = Number((await kv.get(fk)) || 0); } catch { return { ok: false, status: 503, error: '登录保护服务繁忙，请稍后重试' }; }
    if (fails >= ADMIN_FAIL_MAX) return { ok: false, status: 429, error: '密码错误次数过多，请 15 分钟后再试', retryAfter: ADMIN_FAIL_WINDOW_SECS };
  }
  if (!(await adminTimingSafeEqual(key, secret))) {
    if (!usedD1) {
      try { await kv.put(fk, String(fails + 1), { expirationTtl: ADMIN_FAIL_WINDOW_SECS }); }
      catch { return { ok: false, status: 503, error: '登录保护服务繁忙，请稍后重试' }; }
    }
    return { ok: false, status: 403, error: '密码错误' };
  }
  if (usedD1) {
    try {
      await db.prepare('DELETE FROM rate_counter WHERE k = ?').bind(ipKey).run();
      await db.prepare('UPDATE rate_counter SET n = MAX(0, n - 1) WHERE k = ?').bind(globalKey).run();
    } catch {}
  }
  return { ok: true };
}
// 严格同源判断：必须具备同源 Origin 或 Sec-Fetch-Site: same-origin，拒绝无来源裸脚本 POST
export function adminSameOrigin(request) {
  const sfs = request.headers.get('Sec-Fetch-Site');
  if (sfs && sfs !== 'same-origin') return false;
  const o = request.headers.get('Origin');
  if (o && o !== new URL(request.url).origin) return false;
  if (!o && sfs !== 'same-origin') return false;
  return true;
}
export function adminJson(data, status, cookie, extra) {
  const h = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  });
  if (cookie) h.append('Set-Cookie', cookie);
  if (extra) for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(JSON.stringify(data), { status: status || 200, headers: h });
}
export async function handleAdminLogin(request, env) {
  if (request.method !== 'POST') return adminJson({ ok: false, error: '方法不支持' }, 405);
  const ct = request.headers.get('content-type') || '';
  if (!ct.toLowerCase().includes('application/json')) return adminJson({ ok: false, error: '请求格式错误' }, 415);
  if (!adminSameOrigin(request)) return adminJson({ ok: false, error: '禁止跨站登录' }, 403);
  if (!String((env && env.FEEDBACK_ADMIN_KEY) || '')) return adminJson({ ok: false, error: '未配置管理密码 FEEDBACK_ADMIN_KEY' }, 500);
  const parsed = await adminReadJson(request, ADMIN_BODY_MAX);
  if (!parsed.ok) return adminJson({ ok: false, error: parsed.error }, parsed.status);
  const key = parsed.data.key;
  if (typeof key !== 'string' || !key) return adminJson({ ok: false, error: '请输入管理密码' }, 400);
  if (key.length > ADMIN_KEY_MAX) return adminJson({ ok: false, error: '密码长度超出限制' }, 400);
  const rawTs = request.headers.get('X-Turnstile-Token') ||
    (typeof parsed.data.turnstile === 'string' ? parsed.data.turnstile : '') ||
    (typeof parsed.data['cf-turnstile-response'] === 'string' ? parsed.data['cf-turnstile-response'] : '');
  const ts = await adminVerifyTurnstile(rawTs, env, request);
  if (!ts.ok) return adminJson({ ok: false, code: ts.code, error: ts.error }, ts.status);
  const r = await adminCheckPassword(request, env, key);
  if (!r.ok) return adminJson({ ok: false, error: r.error }, r.status, '', r.retryAfter ? { 'Retry-After': String(r.retryAfter) } : undefined);
  return adminJson({ ok: true }, 200, await adminSetCookie(env));
}
export async function handleAdminLogout(request, env) {
  if (request.method !== 'POST') return adminJson({ ok: false, error: '方法不支持' }, 405);
  if (!adminSameOrigin(request)) return adminJson({ ok: false, error: '禁止跨站请求' }, 403);
  const db = env && env.PARSE_DB;
  if (db && typeof db.prepare === 'function' && (await isAdmin(request, env))) {
    const raw = adminCookieValue(request);
    const m = raw.match(/^(\d{9,11})\.[A-Za-z0-9_-]{20,}$/);
    if (m) {
      const expMs = Math.max(Date.now() + 60000, Number(m[1]) * 1000);
      try {
        await db.prepare('INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ON CONFLICT(k) DO UPDATE SET last = excluded.last, exp = excluded.exp')
          .bind('jx_rev:' + (await adminSha256(raw)), Date.now(), expMs).run();
      } catch {}
    }
  }
  return adminJson({ ok: true }, 200, adminClearCookie());
}
export const ADMIN_PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};
export const ADMIN_LOGIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">
<title>管理登录</title>
<style>body{margin:0;font-family:-apple-system,"PingFang SC",sans-serif;background:#0f0f13;color:#f1f1f3;display:flex;min-height:100vh;align-items:center;justify-content:center}
form{background:#1a1a21;border-radius:16px;padding:24px 20px;width:min(350px,92vw)}h1{font-size:18px;margin:0 0 14px}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #2a2a34;background:#0f0f13;color:#f1f1f3;font-size:15px}
#tsWrap{margin-top:12px;display:none;justify-content:center;min-height:65px}
button{margin-top:12px;width:100%;padding:12px;border:none;border-radius:10px;background:#FE2C55;color:#fff;font-size:15px;cursor:pointer}
button:disabled{opacity:.6;cursor:not-allowed}
#err{color:#ff8ba0;font-size:13px;min-height:18px;margin-top:8px}</style></head>
<body><form id="f" novalidate><h1>管理后台登录</h1><input type="password" id="k" maxlength="256" spellcheck="false" autocomplete="current-password" placeholder="管理密码" required>
<div id="tsWrap"><div id="tsBox"></div></div>
<button type="submit" id="btn">登录</button><div id="err"></div></form>
<script>
(function(){
  var q = new URLSearchParams(location.search).get('err');
  var M = { wrong: '密码错误', locked: '密码错误次数过多，请 15 分钟后再试', nokey: '本站未配置管理密码', cross: '请直接打开本站后台再登录' };
  if (q) document.getElementById('err').textContent = M[q] || '登录失败';
})();
var wid = null, tsTok = '', waiters = [], cfgP = null, scP = null;
function flush(ok, v){ var l = waiters; waiters = []; l.forEach(function(p){ ok ? p[0](v) : p[1](v); }); }
function loadCfg(){
  if (!cfgP) cfgP = fetch('/api/turnstile-key', { cache: 'no-store' }).then(function(r){ return r.json(); })
    .then(function(j){ return (j && j.ok && j.siteKey) ? String(j.siteKey).trim() : ''; })
    .catch(function(){ cfgP = null; return ''; });
  return cfgP;
}
function loadSc(){
  if (window.turnstile) return Promise.resolve();
  if (!scP) scP = new Promise(function(res, rej){
    var s = document.createElement('script'); s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true;
    s.onload = res; s.onerror = function(){ scP = null; rej(new Error('人机验证组件加载失败')); };
    document.head.appendChild(s);
  });
  return scP;
}
function ensureTs(){
  return loadCfg().then(function(sk){
    if (!sk) return '';
    document.getElementById('tsWrap').style.display = 'flex';
    return loadSc().then(function(){
      if (wid === null) {
        wid = window.turnstile.render('#tsBox', {
          sitekey: sk, action: 'admin_login', theme: 'dark', language: 'zh-cn',
          callback: function(t){ tsTok = t || ''; flush(true, tsTok); },
          'error-callback': function(){ tsTok = ''; flush(false, new Error('人机验证未通过，请重试')); return true; },
          'expired-callback': function(){ tsTok = ''; try { window.turnstile.reset(wid); } catch(e){} }
        });
      }
      return sk;
    });
  });
}
ensureTs().catch(function(){});
document.getElementById('f').onsubmit = async function(e){
  e.preventDefault();
  var err = document.getElementById('err'), btn = document.getElementById('btn'), kv = document.getElementById('k').value;
  err.textContent = '';
  if (!kv) { err.textContent = '请输入管理密码'; return; }
  btn.disabled = true; btn.textContent = '验证中…';
  var tok = '';
  try {
    var sk = await ensureTs();
    if (sk) {
      tok = tsTok || (wid !== null && window.turnstile ? (window.turnstile.getResponse(wid) || '') : '');
      if (!tok) tok = await new Promise(function(res, rej){
        var tm = setTimeout(function(){ rej(new Error('请先完成人机验证后再点登录')); }, 90000);
        waiters.push([function(v){ clearTimeout(tm); res(v); }, function(er){ clearTimeout(tm); rej(er); }]);
      });
    }
    btn.textContent = '登录中…';
    var hdr = { 'Content-Type': 'application/json' };
    if (tok) hdr['X-Turnstile-Token'] = tok;
    var r = await fetch('/api/admin/login', { method: 'POST', headers: hdr, body: JSON.stringify({ key: kv, turnstile: tok }), credentials: 'same-origin' });
    var j = await r.json().catch(function(){ return null; });
    if (tok && wid !== null && window.turnstile) { tsTok = ''; try { window.turnstile.reset(wid); } catch(x){} }
    if (j && j.ok) location.replace(location.pathname);
    else { err.textContent = (j && j.error) || '登录失败'; document.getElementById('k').select(); }
  } catch (x) {
    err.textContent = (x && x.message) || '网络错误';
  }
  btn.disabled = false; btn.textContent = '登录';
};
<\/script></body></html>`;
// /dashboard：已登录给页面；未登录给登录页。不再接受地址栏 ?key= 明文密码，遇到直接剥离跳转
export async function serveAdminPage(request, env, html) {
  const url = new URL(request.url);
  if (url.searchParams.has('key')) {
    return new Response(null, { status: 302, headers: { Location: url.pathname, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  }
  if (!(await isAdmin(request, env))) return new Response(ADMIN_LOGIN_HTML, { status: 401, headers: ADMIN_PAGE_HEADERS });
  return new Response(html, { headers: ADMIN_PAGE_HEADERS });
}
/* ================= 安全辅助结束 ================= */
