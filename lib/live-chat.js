// 在线对话 + 桌宠素材服务模块（原件，各解析站内嵌同一份）
// 依赖绑定：PARSE_DB（D1 parse_log，含 chat_sessions / chat_messages / chat_presence / blocklist / rate_counter）
//          FEEDBACK_BUCKET（R2 xhs-feedback-files，用于 chat/ 聊天截图与 pet/ 桌宠动图）

// ==== live-chat v1 BEGIN ====
function createLiveChat(site, opts = {}) {
  const SAFE_ATTACH_TYPE = /^(image\/(png|jpe?g|pjpeg|gif|webp|heic|heif|avif|bmp)|video\/[a-z0-9.+-]+)$/i;
  const TYPE_TO_EXT = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg',
    'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
    'image/avif': 'avif', 'image/bmp': 'bmp',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/ogg': 'ogv',
    'video/x-matroska': 'mkv', 'video/x-m4v': 'm4v', 'video/3gpp': '3gp',
  };
  const PET_FILES = new Set(['idle.webp', 'interact.webp', 'happy.webp']);
  const SID_RE = /^ch_[a-z0-9_]{6,64}$/;
  const TOKEN_RE = /^[a-f0-9]{32,96}$/;
  const FILE_MAX = 20 * 1024 * 1024;
  const BODY_MAX = 2000;
  const ONLINE_WINDOW_MS = 35000;
  const DAILY_MSG_LIMIT = 120;
  const MSG_COOLDOWN_MS = 1200;
  const now = opts.now || (() => Date.now());

  const lcJson = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });

  const lcStr = (v, n) => String(v == null ? '' : v).slice(0, n);
  const lcCleanPreview = (v) =>
    Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
      .slice(0, 120)
      .join('');

  function lcSafePage(p) {
    p = lcStr(p, 300).trim();
    try {
      const u = new URL(p);
      return u.protocol === 'https:' || u.protocol === 'http:' ? p : '';
    } catch {
      return '';
    }
  }

  function lcIpKey(ip) {
    ip = String(ip || '').trim().toLowerCase();
    if (!ip.includes(':')) return ip;
    let s = ip.split('%')[0];
    const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (v4 && /^::(ffff:)?[\d.]+$/.test(s)) return v4[1];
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

  function lcSafeEqual(a, b) {
    a = String(a || '');
    b = String(b || '');
    if (a.length !== b.length) return false;
    let x = 0;
    for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return x === 0;
  }

  function lcRandHex(bytes) {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    let out = '';
    for (const b of buf) out += b.toString(16).padStart(2, '0');
    return out;
  }

  async function lcSha256(str) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
    let out = '';
    for (const b of new Uint8Array(d)) out += b.toString(16).padStart(2, '0');
    return out;
  }

  function lcSameOrigin(request) {
    const sfs = request.headers.get('Sec-Fetch-Site');
    if (sfs && sfs !== 'same-origin') return false;
    const o = request.headers.get('Origin');
    if (o && o !== new URL(request.url).origin) return false;
    return true;
  }

  async function isAdminOnline(db) {
    try {
      const r = await db.prepare("SELECT last_seen FROM chat_presence WHERE k = 'admin'").first();
      const ts = Number(r && r.last_seen) || 0;
      return ts > 0 && now() - ts < ONLINE_WINDOW_MS;
    } catch {
      return false;
    }
  }

  async function authSession(db, sid, token) {
    if (!SID_RE.test(sid) || !TOKEN_RE.test(token)) return { ok: false, exists: false, row: null };
    const row = await db.prepare('SELECT id, token_hash, status, unread_user FROM chat_sessions WHERE id = ?').bind(sid).first();
    if (!row) return { ok: true, exists: false, row: null };
    const hash = await lcSha256(token);
    if (!lcSafeEqual(hash, row.token_hash)) return { ok: false, exists: true, row: null };
    return { ok: true, exists: true, row };
  }

  async function isBlocked(db, rawIp, deviceId, fp) {
    const conds = [], args = [];
    const ip = String(rawIp || '').trim().toLowerCase();
    const ip64 = lcIpKey(ip);
    if (ip) { conds.push("(type = 'ip' AND value = ?)"); args.push(ip); }
    if (ip64 && ip64 !== ip) { conds.push("(type = 'ip' AND value = ?)"); args.push(ip64); }
    const dev = String(deviceId || '').trim().toLowerCase();
    if (dev) { conds.push("(type = 'device' AND value = ?)"); args.push(dev); }
    const f = String(fp || '').trim().toLowerCase();
    if (/^[0-9a-f]{32}$/.test(f)) { conds.push("(type = 'fp' AND value = ?)"); args.push(f); }
    if (!conds.length) return false;
    try {
      const r = await db.prepare('SELECT 1 AS hit FROM blocklist WHERE ' + conds.join(' OR ') + ' LIMIT 1').bind(...args).first();
      return !!(r && r.hit);
    } catch {
      return false;
    }
  }

  async function takeMsgQuota(db, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!ip) return { ok: true };
    const t = now();
    const day = new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const k = 'chat:' + ip + ':' + day;
    const cutoff = t - MSG_COOLDOWN_MS;
    try {
      const got = await db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ' +
        'ON CONFLICT(k) DO UPDATE SET n = n + 1, last = excluded.last ' +
        'WHERE rate_counter.n < ? AND rate_counter.last <= ? RETURNING n'
      ).bind(k, t, t + 2 * 86400000, DAILY_MSG_LIMIT, cutoff).first();
      if (got) return { ok: true };
      const cur = await db.prepare('SELECT n, last FROM rate_counter WHERE k = ?').bind(k).first();
      if (cur && Number(cur.n) >= DAILY_MSG_LIMIT) return { ok: false, status: 429, error: '今日发送消息过多，请明天再试' };
      return { ok: false, status: 429, error: '发送太快了，请稍等一下' };
    } catch {
      return { ok: true };
    }
  }

  async function handlePetAsset(file, env) {
    if (!PET_FILES.has(file)) return new Response('Not Found', { status: 404 });
    if (!env || !env.FEEDBACK_BUCKET) return new Response('未绑定存储', { status: 500 });
    const obj = await env.FEEDBACK_BUCKET.get('pet/' + file);
    if (!obj) return new Response('素材未上传', { status: 404 });
    const h = new Headers({
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=604800',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (obj.size) h.set('Content-Length', String(obj.size));
    return new Response(obj.body, { status: 200, headers: h });
  }

  async function handleStatus(request, env) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);
    const sp = new URL(request.url).searchParams;
    const sid = sp.get('sessionId') || '';
    const token = request.headers.get('X-Chat-Token') || sp.get('token') || '';
    const adminOnline = await isAdminOnline(db);
    let unreadUser = 0, sessionStatus = '', exists = false;
    if (sid && token) {
      const auth = await authSession(db, sid, token);
      if (auth.ok && auth.exists && auth.row) {
        exists = true;
        unreadUser = Number(auth.row.unread_user) || 0;
        sessionStatus = auth.row.status || 'open';
      }
    }
    return lcJson({ ok: true, adminOnline, unreadUser, sessionStatus, exists });
  }

  async function handleMessages(request, env) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);
    const sp = new URL(request.url).searchParams;
    const sid = sp.get('sessionId') || '';
    const token = request.headers.get('X-Chat-Token') || '';
    const afterId = Math.max(0, parseInt(sp.get('afterId') || '0', 10) || 0);
    const adminOnline = await isAdminOnline(db);
    const auth = await authSession(db, sid, token);
    if (!auth.ok) return lcJson({ ok: false, error: '会话校验失败' }, 403);
    if (!auth.exists) return lcJson({ ok: true, exists: false, adminOnline, status: '', messages: [] });
    const rows = await db.prepare(
      'SELECT id, sender, body, att_key, att_type, att_name, att_size, created_at FROM chat_messages WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT 100'
    ).bind(sid, afterId).all();
    const list = ((rows && rows.results) || []).map((m) => ({
      id: Number(m.id),
      sender: m.sender,
      body: m.body || '',
      attKey: m.att_key || '',
      attType: m.att_type || '',
      attName: m.att_name || '',
      attSize: Number(m.att_size) || 0,
      createdAt: Number(m.created_at) || 0,
    }));
    if (Number(auth.row.unread_user) > 0) {
      try { await db.prepare('UPDATE chat_sessions SET unread_user = 0 WHERE id = ?').bind(sid).run(); } catch {}
    }
    return lcJson({ ok: true, exists: true, status: auth.row.status || 'open', adminOnline, messages: list });
  }

  async function handleSend(request, env) {
    if (request.method !== 'POST') return lcJson({ ok: false, error: '方法不支持' }, 405);
    if (!lcSameOrigin(request)) return lcJson({ ok: false, error: '禁止跨站请求' }, 403);
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);

    const ct = (request.headers.get('content-type') || '').toLowerCase();
    let sid = '', token = request.headers.get('X-Chat-Token') || '', body = '', page = '', deviceId = '', file = null;
    if (ct.includes('multipart/form-data')) {
      let form;
      try { form = await request.formData(); } catch { return lcJson({ ok: false, error: '请求格式错误' }, 400); }
      sid = lcStr(form.get('sessionId'), 80).trim();
      if (!token) token = lcStr(form.get('token'), 120).trim();
      body = lcStr(form.get('body'), BODY_MAX + 1).trim();
      page = lcSafePage(form.get('page'));
      deviceId = lcStr(form.get('deviceId'), 64).trim();
      const f = form.get('image');
      if (f && typeof f !== 'string' && f.size > 0) file = f;
    } else {
      let jsonBody;
      try { jsonBody = await request.json(); } catch { return lcJson({ ok: false, error: '请求格式错误' }, 400); }
      if (!jsonBody || typeof jsonBody !== 'object') return lcJson({ ok: false, error: '请求格式错误' }, 400);
      sid = lcStr(jsonBody.sessionId, 80).trim();
      if (!token) token = lcStr(jsonBody.token, 120).trim();
      body = lcStr(jsonBody.body, BODY_MAX + 1).trim();
      page = lcSafePage(jsonBody.page);
      deviceId = lcStr(jsonBody.deviceId, 64).trim();
    }

    if (!body && !file) return lcJson({ ok: false, error: '请先输入消息或选择图片/视频' }, 400);
    if (body.length > BODY_MAX) return lcJson({ ok: false, error: '消息太长，请精简到 2000 字以内' }, 400);
    if (file) {
      if (!SAFE_ATTACH_TYPE.test(file.type || '')) return lcJson({ ok: false, error: '目前只支持发送常见格式的图片和视频' }, 400);
      if (file.size > FILE_MAX) return lcJson({ ok: false, error: '单个文件不能超过 20MB' }, 400);
      if (!env.FEEDBACK_BUCKET) return lcJson({ ok: false, error: '附件功能暂未启用' }, 500);
    }

    const clientIp = request.headers.get('cf-connecting-ip') || '';
    const fp = request.headers.get('X-Device-Fp') || '';
    if (await isBlocked(db, clientIp, deviceId, fp)) return lcJson({ ok: false, error: '访问受限' }, 403);
    const quota = await takeMsgQuota(db, clientIp);
    if (!quota.ok) return lcJson({ ok: false, error: quota.error }, quota.status || 429);

    const t = now();
    let newToken = '';
    let activeSid = '';
    if (sid && token) {
      const auth = await authSession(db, sid, token);
      if (!auth.ok) return lcJson({ ok: false, error: '会话校验失败，请刷新页面重试' }, 403);
      if (auth.exists) activeSid = sid;
    }

    let created = false;
    if (!activeSid) {
      activeSid = 'ch_' + t.toString(36) + '_' + lcRandHex(8);
      newToken = lcRandHex(24);
      const tokenHash = await lcSha256(newToken);
      const cf = request.cf || {};
      const country = lcStr(cf.country, 8).toUpperCase().replace(/[^A-Z]/g, '');
      const region = lcStr(cf.region, 60);
      const city = lcStr(cf.city, 60);
      const ua = lcStr(request.headers.get('user-agent'), 200);
      await db.prepare(
        'INSERT INTO chat_sessions (id, token_hash, site, page, ip, country, region, city, device_id, ua, status, unread_admin, unread_user, last_msg, last_sender, last_msg_at, created_at, updated_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, 0, '', '', 0, ?, ?)"
      ).bind(activeSid, tokenHash, site, page, lcStr(clientIp, 64), country, region, city, deviceId, ua, t, t).run();
      created = true;
    }

    let attKey = '', attType = '', attName = '', attSize = 0;
    if (file) {
      attType = (file.type || 'application/octet-stream').toLowerCase();
      const ext = TYPE_TO_EXT[attType] || (attType.startsWith('video/') ? 'mp4' : 'png');
      attKey = 'chat/' + activeSid + '/' + t + '_' + lcRandHex(4) + '.' + ext;
      attName = lcStr(file.name || ('file.' + ext), 120);
      attSize = Number(file.size) || 0;
      try {
        await env.FEEDBACK_BUCKET.put(attKey, file.stream(), { httpMetadata: { contentType: attType } });
      } catch {
        if (created) { try { await db.prepare('DELETE FROM chat_sessions WHERE id = ?').bind(activeSid).run(); } catch {} }
        return lcJson({ ok: false, error: '附件上传失败，请稍后重试' }, 500);
      }
    }

    let msgId = 0;
    try {
      const ins = await db.prepare(
        "INSERT INTO chat_messages (session_id, sender, body, att_key, att_type, att_name, att_size, created_at) VALUES (?, 'user', ?, ?, ?, ?, ?, ?) RETURNING id"
      ).bind(activeSid, body, attKey, attType, attName, attSize, t).first();
      msgId = Number(ins && ins.id) || 0;
      const preview = lcCleanPreview(body || (attKey ? (attType.startsWith('video/') ? '[视频]' : '[图片]') : ''));
      await db.prepare(
        "UPDATE chat_sessions SET status = 'open', unread_admin = unread_admin + 1, last_msg = ?, last_sender = 'user', last_msg_at = ?, updated_at = ? WHERE id = ?"
      ).bind(preview, t, t, activeSid).run();
    } catch {
      if (attKey) { try { await env.FEEDBACK_BUCKET.delete(attKey); } catch {} }
      return lcJson({ ok: false, error: '消息保存失败，请稍后重试' }, 500);
    }

    const adminOnline = await isAdminOnline(db);
    return lcJson({
      ok: true,
      sessionId: activeSid,
      ...(newToken ? { token: newToken } : {}),
      adminOnline,
      message: { id: msgId, sender: 'user', body, attKey, attType, attName, attSize, createdAt: t },
    });
  }

  async function handleFile(request, env) {
    if (request.method !== 'GET') return new Response('方法不支持', { status: 405 });
    const db = env && env.PARSE_DB;
    if (!db || !env.FEEDBACK_BUCKET) return new Response('未绑定存储', { status: 500 });
    const sp = new URL(request.url).searchParams;
    const key = sp.get('key') || '';
    const sid = sp.get('sid') || '';
    const token = request.headers.get('X-Chat-Token') || sp.get('token') || '';
    const m = key.match(/^chat\/(ch_[a-z0-9_]{6,64})\/[A-Za-z0-9._-]{1,120}$/);
    if (!m || m[1] !== sid || key.includes('..')) return new Response('参数错误', { status: 400 });
    const auth = await authSession(db, sid, token);
    if (!auth.ok || !auth.exists) return new Response('无权访问', { status: 403 });
    let range = null;
    const rm = (request.headers.get('Range') || '').match(/^bytes=(\d*)-(\d*)$/);
    if (rm && (rm[1] || rm[2])) {
      if (rm[1]) { range = { offset: Number(rm[1]) }; if (rm[2]) range.length = Number(rm[2]) - Number(rm[1]) + 1; }
      else range = { suffix: Number(rm[2]) };
      if (range.length !== undefined && !(range.length > 0)) range = null;
    }
    let obj;
    try { obj = await env.FEEDBACK_BUCKET.get(key, range ? { range } : undefined); }
    catch { range = null; obj = await env.FEEDBACK_BUCKET.get(key); }
    if (!obj) return new Response('文件不存在', { status: 404 });
    const type = (obj.httpMetadata && obj.httpMetadata.contentType) || '';
    const h = new Headers({
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, max-age=300',
    });
    if (SAFE_ATTACH_TYPE.test(type)) {
      h.set('Content-Type', type);
    } else {
      h.set('Content-Type', 'application/octet-stream');
      h.set('Content-Disposition', 'attachment; filename="file.bin"');
    }
    let status = 200;
    if (range && obj.range && obj.size) {
      const r = obj.range;
      const start = r.suffix !== undefined ? Math.max(0, obj.size - r.suffix) : (r.offset || 0);
      const len = r.suffix !== undefined ? obj.size - start : (r.length !== undefined ? r.length : obj.size - start);
      const end = Math.min(obj.size - 1, start + len - 1);
      if (start >= obj.size) return new Response('范围无效', { status: 416, headers: { 'Content-Range': 'bytes */' + obj.size } });
      status = 206;
      h.set('Content-Range', 'bytes ' + start + '-' + end + '/' + obj.size);
      h.set('Content-Length', String(end - start + 1));
    } else if (obj.size) h.set('Content-Length', String(obj.size));
    return new Response(obj.body, { status, headers: h });
  }

  async function handle(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p.startsWith('/api/pet/')) return handlePetAsset(p.slice('/api/pet/'.length), env);
    if (p === '/api/chat/status' && request.method === 'GET') return handleStatus(request, env);
    if (p === '/api/chat/messages' && request.method === 'GET') return handleMessages(request, env);
    if (p === '/api/chat/send') return handleSend(request, env);
    if (p === '/api/chat/file') return handleFile(request, env);
    return null;
  }

  return { handle };
}
// ==== live-chat v1 END ====

export { createLiveChat };
