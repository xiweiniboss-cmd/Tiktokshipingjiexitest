// Convert the original JSON number token before binary floating-point rounding.
// A fractional smallest unit is charged as one whole unit. Bound parsing work;
// unrepresentable or malformed receipts require reconciliation with the fuse off.
function receiptUnits(source, scale) {
  if (!source || source.length > 256 || !Number.isSafeInteger(scale) || scale <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) return null;
  const [, integer, fraction = '', exponent = '0'] = match;
  const coefficient = BigInt(integer + fraction) * BigInt(scale);
  if (coefficient === 0n) return 0;
  const digits = coefficient.toString();
  const decimalPoint = digits.length + Number(exponent) - fraction.length;
  if (decimalPoint <= 0) return 1;
  if (decimalPoint > 16) return null;
  const whole = digits.slice(0,decimalPoint).padEnd(decimalPoint,'0');
  const units = Number(whole) + Number(/[1-9]/.test(digits.slice(decimalPoint)));
  return Number.isSafeInteger(units) ? units : null;
}

// JSON.parse has validated the document but discarded duplicate members and
// rounded numbers. Walk the original text for exactly one top-level billing key.
// Skip entire strings (including escaped quotes) at every depth.
function readCharge(body, payload, field, scale) {
  if (!payload || Array.isArray(payload) || !Object.hasOwn(payload, field) ||
      typeof payload[field] !== 'number') return null;
  let depth = 0, source;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === '"') {
      const start = i;
      while (++i < body.length && body[i] !== '"') {
        if (body[i] === '\\') i++;
      }
      if (depth !== 1) continue;
      let j = i + 1;
      while (/\s/.test(body[j])) j++;
      if (body[j] !== ':' || JSON.parse(body.slice(start, i + 1)) !== field) continue;
      if (source !== undefined) return null;
      j++;
      while (/\s/.test(body[j])) j++;
      const begin = j;
      while (j < body.length && /[0-9.eE+-]/.test(body[j])) j++;
      source = body.slice(begin, j);
    }
  }
  return receiptUnits(source, scale);
}

// BEGIN shared media reliability
function mediaSample(env, ctx, site, route, success, started, micros = null) {
  const time = Date.now();
  if (!env.PARSE_DB?.prepare) return;
  const ms = Math.max(0,Math.min(time-started,3600000));
  try {
    const priced = Number.isSafeInteger(micros) && micros>=0 && micros<=1000000000000;
    const job = env.PARSE_DB.prepare('INSERT INTO media_window(slot,site,route,n,ok,ms,slow,priced,micros) VALUES(?,?,?,1,?,?,?,?,?) '+
      'ON CONFLICT(slot,site,route) DO UPDATE SET n=n+1,ok=ok+excluded.ok,ms=ms+excluded.ms,slow=slow+excluded.slow,priced=priced+excluded.priced,micros=micros+excluded.micros')
      .bind(Math.floor(time/300000),site,route,+!!success,ms,+(ms>8000),+priced,priced?micros:0).run().catch(()=>{});
    ctx?.waitUntil?.(job);
  } catch { /* No retries or changes to quota on metric failure. */ }
}

async function mediaRanking(env,site,routes) {
  const original = routes.slice();
  let timer;
  try {
    const query=env.PARSE_DB.prepare('SELECT route,sum(n) n,sum(ok) ok,sum(ms) ms,sum(priced) priced,sum(micros) micros FROM media_window '+
      'WHERE slot BETWEEN ? AND ? AND site=? GROUP BY route');
    const slot=Math.floor(Date.now()/300000);
    const rows=await Promise.race([query.bind(slot-11,slot,site).all(),new Promise(resolve=>{
      timer=setTimeout(()=>resolve(null),350);
    })]);
    const scores=new Map();
    const usage=new Map((rows?.results||[]).map(r=>[r.route,r]));
    const chargeRoute={xhs_media:'rf_media',xhs_detail:'rf_detail'};
    for(const r of rows?.results || []) {
      if(r.n<5 || !routes.includes(r.route)) continue;
      // Give new routes a neutral prior. A reduced priority never removes a fallback.
      const c=usage.get(chargeRoute[r.route]) || r;
      const cost=c.priced===c.n ? Math.min(0.12, c.micros/1e6/c.n*0.015) : 0;
      scores.set(r.route,(r.ok+2)/(r.n+4)-Math.min(.2,r.ms/r.n/60000)-cost);
    }
    const score = k=>scores.get(k) ?? .5;
    const best=original.slice().sort((a,b)=>score(b)-score(a));
    return score(best[0])-score(original[0])>.12 ? best : original;
  } catch {return original;}
  finally {clearTimeout(timer);}
}

// Only call on a verification rejection BEFORE mediaTask. Never infer this
// from the HTTP status of an admission, storage or upstream failure.
function mediaUnconsumed(request, response) {
  if (request.headers.has('X-Jx-Renew')) {
    response.headers.set('X-Jx-Renew-State','unconsumed');
    response.headers.set('Cache-Control','private, no-store');
  }
  return response;
}

// Single-use recovery after a successful, fully authenticated parse. Only opaque
// digests are stored. No renewal creates a successor ticket or retries on its own.
async function mediaTask(request,env,ctx,site,input) {
  const start=Date.now(), db=env.PARSE_DB;
  const raw=request.headers.get('X-Jx-Renew');
  const renew=raw!==null;
  const ip=request.headers.get('CF-Connecting-IP');
  const enabled=db?.prepare && ip && request.headers.get('X-Jx-Task')==='1';
  const bad=()=>Response.json({ok:false,code:-1,msg:'刷新凭据已失效，请重新解析',error:'刷新凭据已失效，请重新解析'},
    {status:409,headers:{'Cache-Control':'no-store'}});
  const day=Math.floor((start+28800000)/86400000);
  async function digest(token) {
    const msg=JSON.stringify(['renew-v1',day,site,ip,new URL(request.url).origin,input,token]);
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(msg));
    return 'renew:'+btoa(String.fromCharCode(...new Uint8Array(bytes)));
  }
  if(renew) {
    if(!enabled || !/^[a-f0-9-]{36}$/.test(raw))return {error:bad()};
    try {
      const used=await db.prepare('DELETE FROM media_guard WHERE k=? AND exp>? RETURNING k').bind(await digest(raw),Date.now()).first();
      if(!used?.k) return {error:bad()};
    } catch {return {error:bad()};}
  }
  return {renew, async finish(response) {
    mediaSample(env,ctx,site,renew?'refreshed':'parsed',true,start);
    if (renew) {
      response.headers.set('X-Jx-Refreshed','1');
      response.headers.set('X-Jx-Server-Time',String(Date.now()));
    }
    if(!enabled || renew || !response.ok) return response;
    try {
      const id=crypto.randomUUID();
      const expiration=Math.min(Date.now()+60*60000,(day+1)*86400000-28800000);
      const key=await digest(id);
      const ticket=await db.prepare('INSERT INTO media_guard(k,exp) VALUES(?,?) RETURNING k').bind(key,expiration).first();
      const now=Date.now();
      if(ticket?.k===key && now<expiration) {
        response.headers.set('X-Jx-Server-Time',String(now));
        response.headers.set('X-Jx-Renew',id);
        response.headers.set('X-Jx-Valid-For',String(expiration-now));
        response.headers.set('Cache-Control','private, no-store');
      }
    } catch { /* Keep the completed result even if optional renewal is unavailable. */ }
    return response;
  }};
}

function mediaDeadline(ms) {
  const until=Date.now()+ms;
  return {
    get left(){return Math.max(0,until-Date.now());},
    limit(max){return Math.max(1,Math.min(max,this.left));},
    signal(prior) {
      if(!this.left)throw new DOMException('解析已超时','TimeoutError');
      const hard=AbortSignal.timeout(this.limit(30000));
      if(!prior)return hard;
      if(AbortSignal.any)return AbortSignal.any([prior,hard]);
      const control=new AbortController();
      const done=()=>{
        prior.removeEventListener('abort',done);
        hard.removeEventListener('abort',done);
        control.abort(prior.aborted?prior.reason:hard.reason);
      };
      if(prior.aborted || hard.aborted)done();
      else for(const input of [prior,hard])input.addEventListener('abort',done,{once:true});
      return control.signal;
    }
  };
}
// END shared media reliability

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
      const input = ['media-v1',provider,route,request.headers.get('cf-connecting-ip'),candidate,request.headers.get('X-Jx-Renew') || ''];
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
    if (site==='balance' || !db?.prepare) {
      const response = await fetch(url,init);
      if (inspect) await inspect(response,await response.clone().json().catch(()=>null));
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
    const began=Date.now();
    let response, cost=null, ok=false;
    const metric = provider==='redfox' ? (path.endsWith('/queryWorkDetail')?'rf_detail':'rf_media') : provider;
    try {
      [response] = await Promise.all([fetch(url,init),count(provider)]);
    } catch(e) {
      mediaSample(env,ctx,site,metric,false,began);
      throw e;
    }
    let pause = [401,402,429].includes(response.status);
    try {
      if (provider === 'redfox') {
        const text=await response.clone().text().catch(()=>null);
        let payload;
        try {payload=JSON.parse(text);} catch {}
        const field=env.REDFOX_RECEIPT_FIELD;
        if(typeof field==='string' && field && text && payload) {
          try { cost=readCharge(text,payload,field,1000000); } catch {}
        }
        if (inspect) await inspect(response,payload);
        const code=Number(payload?.code ?? 0);
        pause ||= [401,402,429,4001,3106,3107].includes(code);
        ok=response.ok && !!payload && [0,2000].includes(code);
      } else {
        if (inspect) await inspect(response);
        ok=response.ok;
      }
      return response;
    } catch (e) {
      pause ||= ['auth','balance','rate_limit'].includes(e.reason);
      throw e;
    } finally {
      mediaSample(env,ctx,site,metric,ok,began,cost);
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

export { mediaUnconsumed, mediaTask, mediaRanking, mediaDeadline, mediaDispatch, mediaSample };
