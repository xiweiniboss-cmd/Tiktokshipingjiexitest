import test from 'node:test';
import assert from 'node:assert/strict';
import { sqliteD1 } from './helpers/d1.mjs';
import { onRequest } from '../functions/api/parse.js';
import { onRequestGet, onRequestPost } from '../functions/api/parse-quota.js';

const origin = 'https://tiktokshipingjiexi.pages.dev';
const ip = '203.0.113.125';
const day = '2026-12-01';
const quotaPath = '/api/parse-quota';
const link = 'https://www.tiktok.com/@a/video/7123456789012345678';

test('成功才扣日额度，前 30 次成功，第 31 次拒绝，零点恢复', async (t) => {
  let now = Date.parse(day + 'T12:00:00+08:00');
  let healthy = false;
  let upstreamCalls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (target) => {
    if (String(target).includes('tikwm.com/api/')) {
      upstreamCalls++;
      return Response.json(healthy ? { code: 0, data: { images: ['https://p16.tiktokcdn.com/a.jpg'] } } : { code: -1, msg: 'invalid' });
    }
    return new Response('', { status: 404 });
  });

  const env = { PARSE_DB: sqliteD1(), TURNSTILE_DISABLED: '1', REDFOX_API_KEY: 'test' };
  function call(path) {
    const url = new URL(path, origin);
    if (path === '/api/parse') url.searchParams.set('url', link);
    const request = new Request(url, { headers: { 'cf-connecting-ip': ip } });
    const context = { request, env, waitUntil() {} };
    return path === '/api/parse' ? onRequest(context) : onRequestGet(context);
  }
  const quota = async () => {
    const data = await (await call(quotaPath)).json();
    return [data.limit, data.used, data.remaining];
  };

  assert.deepEqual(await quota(), [30, 0, 30]);
  let body = await (await call('/api/parse')).json();
  assert.equal(body.code === 0, false);
  assert.ok(upstreamCalls > 0);
  assert.deepEqual(await quota(), [30, 0, 30]);
  const cooling = await call('/api/parse');
  assert.equal(cooling.status, 429);
  assert.equal(cooling.headers.get('Retry-After'), '60');
  healthy = true;
  for (let attempt = 1; attempt <= 30; attempt++) {
    now += 60000;
    const response = await call('/api/parse');
    body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.code === 0, true, JSON.stringify(body));
    assert.deepEqual(await quota(), [30, attempt, 30 - attempt]);
  }

  now += 60000;
  const calls = upstreamCalls;
  const rejected = await call('/api/parse');
  body = await rejected.json();
  assert.equal(rejected.status, 429);
  assert.match(body.msg, /今日解析次数已用完（30 次）/);
  assert.ok(Number(rejected.headers.get('Retry-After')) > 0);
  assert.equal(upstreamCalls, calls);

  now = Date.parse('2026-12-02T00:00:00+08:00');
  assert.deepEqual(await quota(), [30, 0, 30]);
  body = await (await call('/api/parse')).json();
  assert.equal(body.code === 0, true, JSON.stringify(body));
  assert.deepEqual(await quota(), [30, 1, 29]);
});

test('TikTok 浏览器兜底只有确认成功才扣次，凭据与网络绑定且只能用一次', async (t) => {
  let now = Date.parse(day + 'T14:00:00+08:00');
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', (target) => String(target).includes('tikwm.com/api/')
    ? Response.json({ code: -1, msg: 'Free Api Limit: 10000 request/ 1 day.' })
    : new Response('', { status: 404 }));
  const env = { PARSE_DB: sqliteD1(), TURNSTILE_DISABLED: '1' };
  const used = async () => (await (await onRequestGet({ request: new Request(origin + quotaPath, {
    headers: { 'cf-connecting-ip': ip },
  }), env })).json()).used;
  const fallback = async () => {
    const request = new Request(origin + '/api/parse?url=' + encodeURIComponent(link), { headers: { 'cf-connecting-ip': ip } });
    const response = await onRequest({ request, env, waitUntil() {} });
    const body = await response.json();
    assert.equal(body.client_fallback, 'tikwm');
    return body.receipt;
  };
  const confirm = (receipt, network = ip, source = origin) => onRequestPost({ env, request: new Request(origin + quotaPath, {
    method: 'POST', headers: { Origin: source, 'cf-connecting-ip': network, 'X-Parse-Receipt': receipt },
  }) });

  const expired = await fallback();
  assert.equal(await used(), 0);
  now += 120000;
  assert.equal((await confirm(expired)).status, 409);
  const receipt = await fallback();
  assert.equal((await confirm(receipt, '203.0.113.126')).status, 409);
  assert.equal((await confirm(receipt, ip, 'https://other.example')).status, 403);
  assert.equal(await used(), 0);
  const submitted = await Promise.all([confirm(receipt), confirm(receipt)]);
  assert.deepEqual(submitted.map(response => response.status).sort(), [200, 409]);
  assert.equal(await used(), 1);
});

test('TikWM renewal failure never grants a client fallback receipt or a second use', async t=>{
  t.mock.method(Date,'now',()=>Date.parse(day+'T12:00:00+08:00'));
  const env = {PARSE_DB:sqliteD1(),TURNSTILE_DISABLED:'1',REDFOX_API_KEY:'mock'};
  env.PARSE_DB.db.exec('CREATE TABLE media_guard(k TEXT PRIMARY KEY, exp INTEGER NOT NULL)');
  let calls = 0;
  t.mock.method(globalThis,'fetch',async target=>{
    if (!String(target).includes('tikwm.com/api/')) return new Response('',{status:404});
    calls++;
    return Response.json(calls===1 ? {code:0,data:{images:['https://p16.tiktokcdn.com/a.jpg']}} : {code:429});
  });
  const run = id=>onRequest({env,waitUntil(){},request:new Request(origin+'/api/parse?url='+encodeURIComponent(link),{
    headers:{'CF-Connecting-IP':ip,'X-Jx-Task':'1',...id && {'X-Jx-Renew':id}}
  })});
  const id = (await run()).headers.get('X-Jx-Renew');
  assert.ok(id);
  const failed = await run(id);
  const data = await failed.json();
  assert.ok(!data.receipt && !data.client_fallback);
  assert.equal(failed.headers.get('X-Jx-Renew'),null);
  assert.equal(failed.headers.get('X-Jx-Renew-State'),null);
  assert.equal((await run(id)).status,409);
  assert.equal(calls,2);
  assert.equal(env.PARSE_DB.db.prepare("SELECT n FROM rate_counter WHERE k=?").get('tiktok:'+ip+':'+day).n,1);
});
