// Supplementary cost controls for sites without a daily upstream ledger.
// No URLs, tokens, network addresses or account keys are stored in D1.
function mediaDispatch(request, env, site, provider, ctx) {
  const db = env.PARSE_DB;
  const secret = env.REDFOX_NETWORK_SECRET || env.RAPIDAPI_KEY || env.REDFOX_API_KEY;
  async function count(kind) {
    try {
      const task = db.prepare('INSERT INTO media_quality(day,site,kind,n,ms) VALUES(?,?,?,1,0) ' +
        'ON CONFLICT(day,site,kind) DO UPDATE SET n=n+1')
        .bind(Math.floor((Date.now()+28800000)/86400000),site,kind).run().catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(task);
      else await task;
    } catch { /* An observability failure must not replay an upstream call. */ }
  }
  async function lease(route, candidate) {
    const now = Date.now();
    let key = '';
    if (secret && provider !== 'tikwm') {
      const enc = new TextEncoder();
      const hmac = await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
      const input = ['media-v1',provider,route,request.headers.get('cf-connecting-ip'),candidate];
      const digest = await crypto.subtle.sign('HMAC',hmac,enc.encode(JSON.stringify(input)));
      key = 'op:' + btoa(String.fromCharCode(...new Uint8Array(digest)));
      const row = await db.prepare('INSERT INTO media_guard(k,exp) SELECT ?,? WHERE NOT EXISTS ' +
        '(SELECT 1 FROM media_guard WHERE k=? AND exp>?) ON CONFLICT(k) DO UPDATE SET exp=excluded.exp ' +
        'WHERE media_guard.exp<=? RETURNING k').bind(key,now+30000,route,now,now).first();
      if (row?.k === key) return;
    }
    const cool = await db.prepare('SELECT exp FROM media_guard WHERE k=? AND exp>?').bind(route,now).first();
    if (cool) return { protectedStatus:429, retryAt:cool.exp, reason:'backoff' };
    if (key) return { protectedStatus:409, retryAt:now+30000, reason:'duplicate' };
  }
  return async function dispatch(url, init = {}, inspect) {
    if (!db?.prepare) {
      const response = await fetch(url,init);
      if (inspect) await inspect(response);
      return response;
    }
    const path = new URL(url).pathname;
    const route = 'cool:' + site + ':' + provider + ':' + path;
    let body = init.body || new URL(url).search;
    // Ignore only our own site tag, preserving signatures and distinct fallback inputs.
    if (provider === 'redfox' && typeof init.body === 'string') {
      try { const item = JSON.parse(body); delete item.source; body = JSON.stringify(item); } catch {}
    }
    let blocked;
    try { blocked = await lease(route,body); }
    catch {
      // Older schema or unavailable extra table. Existing admission, reservation,
      // mandatory ledger and rate-limit checks are never bypassed here.
      await count('guard_error');
    }
    if (blocked) {
      await count(blocked.reason);
      const duplicate = blocked.protectedStatus === 409;
      throw Object.assign(new Error(duplicate ? '这次解析已受理，请勿重复提交' : '上游暂时限流，请稍后重试'),
        blocked,{ retry:Math.max(1,Math.ceil((blocked.retryAt-Date.now())/1000)) });
    }
    init.signal?.throwIfAborted?.();
    const [response] = await Promise.all([fetch(url,init),count(provider)]);
    let pause = [401,402,429].includes(response.status);
    try {
      if (inspect) await inspect(response);
      return response;
    } catch (e) {
      pause ||= ['auth','balance','rate_limit'].includes(e.reason);
      throw e;
    } finally {
      if (pause) {
        const seconds = Math.min(300,Math.max(60,Number(response.headers.get('retry-after')) || 0));
        try {
          await db.prepare('INSERT INTO media_guard(k,exp) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET exp=max(exp,excluded.exp)')
            .bind(route,Date.now()+seconds*1000).run();
        } catch { await count('guard_error'); }
      }
    }
  };
}

export { mediaDispatch };
