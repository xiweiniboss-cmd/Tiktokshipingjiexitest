// 下载直链验证：TikWM 给的直链读不到（403）时，换 TikWM 自家 /video/media/play/<id>.mp4，验证通过才算解析成功
import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/parse.js';
import { sqliteD1 } from './helpers/d1.mjs';

async function parseWith(d1, handler) {
  const jobs = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (u) => handler(String(u && u.url ? u.url : u));
  try {
    const request = new Request('https://x.pages.dev/api/parse?url=' + encodeURIComponent('https://www.tiktok.com/@a/video/7123'), { headers: { 'cf-connecting-ip': '198.51.100.' + Math.floor(Math.random() * 200 + 2) } });
    const r = await onRequest({ request, env: { TURNSTILE_DISABLED: '1', PARSE_DB: d1 }, waitUntil: (p) => jobs.push(p) });
    while (jobs.length) await jobs.shift();
    return r.json();
  } finally { globalThis.fetch = orig; }
}

test('所有下载地址都读不到：返回 code -2，不算成功；带水印的 wmplay 不会被拿来顶替', async () => {
  const d1 = sqliteD1();
  const seen = [];
  const j = await parseWith(d1, (u) => {
    seen.push(u);
    if (u.includes('tikwm.com/api/')) return new Response(JSON.stringify({ code: 0, msg: 'success', data: { id: '7123', title: 't', play: 'https://v16m.tiktokcdn.com/dead.mp4', wmplay: 'https://v16m.tiktokcdn.com/wm.mp4' } }));
    if (u.includes('wm.mp4')) return new Response(new Uint8Array(1024), { status: 206, headers: { 'content-type': 'video/mp4' } });
    return new Response('nope', { status: 403, headers: { 'content-type': 'text/html' } });
  });
  assert.equal(j.code, -2);
  assert.ok(!seen.some((u) => u.includes('wm.mp4')), 'wmplay 不应被验证或返回');
  const row = d1.db.prepare('SELECT ok FROM parse_log').get();
  assert.equal(row.ok, 0);
});

test('首个直链 403：自动换到能读到视频数据的备选地址', async () => {
  const d1 = sqliteD1();
  const jobs = [];
  const orig = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (u, init) => {
    u = String(u && u.url ? u.url : u);
    seen.push(u);
    if (u.includes('tikwm.com/api/')) return new Response(JSON.stringify({ code: 0, msg: 'success', data: { id: '7123', title: 't', play: 'https://v16m.tiktokcdn.com/dead.mp4' } }));
    if (u.includes('dead.mp4')) return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/html' } });
    if (u.includes('tikwm.com/video/media/play/7123.mp4')) return new Response(null, { status: 302, headers: { location: 'https://v19.tiktokcdn-us.com/good.mp4' } });
    if (u.includes('good.mp4')) return new Response(new Uint8Array(1024), { status: 206, headers: { 'content-type': 'video/mp4' } });
    return new Response('', { status: 404 });
  };
  try {
    const request = new Request('https://x.pages.dev/api/parse?url=' + encodeURIComponent('https://www.tiktok.com/@a/video/7123'), { headers: { 'cf-connecting-ip': '198.51.100.99' } });
    const r = await onRequest({ request, env: { TURNSTILE_DISABLED: '1', PARSE_DB: d1 }, waitUntil: (p) => jobs.push(p) });
    while (jobs.length) await jobs.shift();
    const j = await r.json();
    assert.equal(j.code, 0);
    assert.equal(j.data.play, 'https://www.tikwm.com/video/media/play/7123.mp4');
    assert.equal(j.data._verified, true);
    assert.ok(j.data.play_alts.includes('https://v16m.tiktokcdn.com/dead.mp4'));
  } finally { globalThis.fetch = orig; }
});

test('TikWM 接口失败也能下：直抓页面拿到视频 ID，就先试 TikWM 的 media 地址', async () => {
  const d1 = sqliteD1();
  const html = '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">' + JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.reflow.video.detail': { itemInfo: { itemStruct: { id: '7123', desc: 't', video: { playAddr: 'https://v16-webapp.tiktok.com/needcookie.mp4' }, author: {}, music: {} } } } } }) + '</script>';
  const j = await parseWith(d1, (u) => {
    if (u.includes('tikwm.com/api/')) return new Response('rate limited', { status: 429 });
    if (u.includes('www.tiktok.com/@a/video')) return new Response(html, { headers: { 'content-type': 'text/html' } });
    if (u.includes('tikwm.com/video/media/play/7123.mp4')) return new Response(null, { status: 302, headers: { location: 'https://v19.tiktokcdn-us.com/good.mp4' } });
    if (u.includes('good.mp4')) return new Response(new Uint8Array(1024), { status: 206, headers: { 'content-type': 'video/mp4' } });
    return new Response('nope', { status: 403, headers: { 'content-type': 'text/html' } });
  });
  assert.equal(j.code, 0);
  assert.equal(j.data.play, 'https://www.tikwm.com/video/media/play/7123.mp4');
  assert.equal(j.data._source, 'scrape');
});

test('TikWM 日限额用完：不重试，返回 client_fallback 让浏览器自己调 TikWM', async () => {
  const d1 = sqliteD1();
  let tikwmCalls = 0;
  const j = await parseWith(d1, (u) => {
    if (u.includes('tikwm.com/api/')) { tikwmCalls++; return new Response(JSON.stringify({ code: -1, msg: 'Free Api Limit: 10000 request/ 1 day.' })); }
    return new Response('nope', { status: 403, headers: { 'content-type': 'text/html' } });
  });
  assert.equal(tikwmCalls, 1);
  assert.notEqual(j.code, 0);
  assert.equal(j.client_fallback, 'tikwm');
  assert.equal(j.url, 'https://www.tiktok.com/@a/video/7123');
});

test('only the verified candidate supplies file size; never use the partial body length', async () => {
  for (const [range, expected] of [['bytes 0-1023/8123456',8123456],['bytes 0-1023/*',null],['bytes 0-1023/23',null]]) {
    const j = await parseWith(sqliteD1(), u => {
      if (u.includes('tikwm.com/api/')) return Response.json({code:0,data:{
        id:'7123', play:'https://v16m.tiktokcdn.com/video.mp4', _verifiedSize:123
      }});
      return new Response(new Uint8Array(1024),{status:206,headers:{
        'content-type':'video/mp4','content-length':'1024','content-range':range
      }});
    });
    assert.equal(j.code,0);
    assert.equal(j.data._verifiedSize,expected);
  }
});

test('staggered backup cancels the slow first probe and wins with its own length', async t => {
  const d1 = sqliteD1();
  let cancelled = false, active = 0, peak = 0;
  const jobs = [];
  t.mock.method(globalThis,'fetch', async (u,init) => {
    if (u.includes('tikwm.com/api/')) return Response.json({code:0,data:{
      id:'7123',play:'https://v16m.tiktokcdn.com/slow',hdplay:'https://v16m.tiktokcdn.com/fast'
    }});
    peak = Math.max(peak,++active);
    if (u.endsWith('/slow')) return new Promise((resolve,reject) => {
      init.signal.addEventListener('abort',()=>{ active--; cancelled=true; reject(init.signal.reason); });
    });
    assert.ok(u.endsWith('/fast'));
    active--;
    return new Response(new Uint8Array(1024),{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-1023/234567'}});
  });
  const request=new Request('https://x.pages.dev/api/parse?url='+encodeURIComponent('https://www.tiktok.com/@a/video/7123'),{headers:{'cf-connecting-ip':'198.51.100.11'}});
  const r = await onRequest({request,env:{TURNSTILE_DISABLED:'1',PARSE_DB:d1},waitUntil:p=>jobs.push(p)});
  await Promise.all(jobs);
  const j=await r.json();
  assert.equal(j.data.play,'https://v16m.tiktokcdn.com/fast');
  assert.equal(j.data._verifiedSize,234567);
  assert.ok(cancelled);
  assert.equal(peak,2);
  assert.equal(active,0);
});
test('HTTP 429 stops retries and disguised error bodies cannot count as success', async () => {
  let calls=0;
  const j=await parseWith(sqliteD1(),u=>{
    if (u.includes('tikwm.com/api/')) { calls++; return new Response('',{status:429}); }
    return new Response('not available',{status:404});
  });
  assert.equal(calls,1);
  assert.notEqual(j.code,0);
  const bad=await parseWith(sqliteD1(),u=>{
    if (u.includes('tikwm.com/api/')) return Response.json({code:0,data:{id:'7123',play:'https://v16m.tiktokcdn.com/bad'}});
    return new Response('<html>permission denied</html>',{headers:{'content-type':'video/mp4'}});
  });
  assert.equal(bad.code,-2);
});
