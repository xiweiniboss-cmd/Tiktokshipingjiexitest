import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequest as middleware } from '../functions/_middleware.js';
import { onRequest as parse } from '../functions/api/parse.js';
import { onRequest as download } from '../functions/api/dl.js';
import { onRequestGet as quota } from '../functions/api/parse-quota.js';
import { sqliteD1 } from './helpers/d1.mjs';

const origin = 'https://tiktokshipingjiexi.pages.dev';
const link = 'https://www.tiktok.com/@user/video/7123456789012345678';
const ip = '192.0.2.77';
const request = (path, headers = {}) => new Request(origin + path, {headers:{'CF-Connecting-IP':ip,...headers}});
const profile = t => {
  const db = sqliteD1();
  t.after(() => db.db.close());
  return {PARSE_DB:db,TURNSTILE_DISABLED:'1'};
};
const context = (env, url = link, headers = {}) => ({
  env, request:request('/api/parse?url=' + encodeURIComponent(url),headers), waitUntil() {},
});

test('retired admin, diagnostic and cross-site KV routes never reach a fallback handler', async () => {
  for (const path of ['/dashboard','/api/admin/login','/api/admin/logout','/api/diag','/api/geo-stats','/api/stats-all','/api/parse-history']) {
    const res = await middleware({request:request(path),next(){assert.fail('legacy route reached fallback');}});
    assert.equal(res.status,410);
    assert.equal(res.headers.get('cache-control'),'no-store');
  }
});

test('all scripts are external, CSP restricts scripts and APIs receive independent security headers', async () => {
  const html = readFileSync('index.html','utf8');
  const app = readFileSync('app.js','utf8');
  const headers = readFileSync('_headers','utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|\sonclick\s*=/i);
  assert.doesNotMatch(app, /device_id|&deviceId=|openComplaint|fetch\(['"]\/api\/stats/);
  assert.match(headers,/script-src 'self' https:\/\/challenges\.cloudflare\.com;/);
  assert.match(headers,/img-src [^;]*blob:/);
  const res = await middleware({request:request('/api/stats',{origin:'https://other.example'}),env:{},
    next:async()=>Response.json({})});
  assert.equal(res.headers.get('X-Content-Type-Options'),'nosniff');
  assert.equal(res.headers.get('X-Frame-Options'),'DENY');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'),null);
  assert.match(res.headers.get('Content-Security-Policy'),/sandbox/);
});

test('non-HTTPS, credentialed and non-default-port links fail before parsing or downloading', async t => {
  const env=profile(t);
  const mock = t.mock.method(globalThis,'fetch',()=>{throw new Error('unexpected network');});
  for (const target of ['http://www.tiktok.com/v','https://www.tiktok.com:9000/v',
    'https://me@www.tiktok.com/v','https://user:pass@www.tiktok.com/v']) {
    assert.equal((await parse(context(env,target))).status,400);
    assert.equal((await download({env,request:request('/api/dl?url='+encodeURIComponent(target))})).status,400);
  }
  assert.equal(mock.mock.callCount(),0);
});

test('both page and media redirects are manual and revalidate protocol, authority and host', async t => {
  const env=profile(t);
  const seen=[];
  t.mock.method(globalThis,'fetch',async (target,init)=>{
    seen.push([new URL(target).hostname, init.redirect]);
    if (String(target).includes('tikwm.com/api/')) return new Response(null,{status:429});
    return Response.redirect('https://cdn.tiktokcdn.com:8443/forbidden',302);
  });
  const page = await parse(context(env));
  assert.equal(page.status,503);
  const media = await download({env,request:request('/api/dl?url=https%3A%2F%2Fv16.tiktokcdn.com%2Fvideo')});
  assert.equal(media.status,403);
  assert.deepEqual(seen,[['www.tikwm.com','manual'],['www.tiktok.com','manual'],['v16.tiktokcdn.com','manual']]);
});

test('media proxy refuses active content even on a valid host',async t=>{
  const env=profile(t);
  t.mock.method(globalThis,'fetch',async ()=>new Response('<html></html>',{headers:{'Content-Type':'text/html'}}));
  const response = await download({env,request:request('/api/dl?inline=1&url=https%3A%2F%2Fv16.tiktokcdn.com%2Fvideo')});
  assert.equal(response.status,502);
});

test('TikWM receives hd=1 and exposes a distinct, approved HD URL without a second probe', async t => {
  const env=profile(t), received=[];
  t.mock.method(globalThis,'fetch',async target=>{
    const url = new URL(target);
    received.push(url);
    if (url.pathname==='/api/') return Response.json({code:0,data:{id:'7123',play:'/play.mp4',hdplay:'/hd.mp4'}});
    return new Response(new Uint8Array(1024),{status:206,headers:{'Content-Type':'video/mp4'}});
  });
  const res=await parse(context(env));
  assert.equal(res.status,200);
  const {data}=await res.json();
  assert.equal(data.hdplay,'https://www.tikwm.com/hd.mp4');
  assert.equal(received[0].searchParams.get('hd'),'1');
  assert.equal(received.length,2);
});

test('quota snapshot can include statistics, and unavailable KV never rejects valid quota', async t => {
  const env=profile(t);
  env.FEEDBACK_KV={get:async()=> '987'};
  const snapshot = async path => (await quota({env,request:request(path)})).json();
  assert.equal((await snapshot('/api/parse-quota?stats=1')).parseCount,987);
  assert.equal((await snapshot('/api/parse-quota')).parseCount,undefined);
  env.FEEDBACK_KV.get=async()=>{throw new Error('unavailable');};
  const response = await snapshot('/api/parse-quota?stats=1');
  assert.equal(response.ok,true);
  assert.equal(response.parseCount,null);
});

test('feedback tokens cannot authorize paid parse calls', async t => {
  const env=profile(t);
  env.TURNSTILE_SECRET_KEY='mock';
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({
    success:true, hostname:new URL(origin).hostname, action:'feedback',
  }));
  const res = await parse(context(env,link,{'X-Turnstile-Token':'wrong action'}));
  assert.equal(res.status,403);
  assert.equal(mock.mock.callCount(),1);
  assert.equal(env.PARSE_DB.db.prepare('SELECT count(*) AS n FROM rate_counter').get().n,0);
});

test('concurrent data-plane totals preserve prior KV counters and count each completion once', async t => {
  const {recordParseStats} = await import('../lib/stats.js');
  const env = profile(t);
  const values = new Map([['stats_parse_tiktok','100'],['geoparse_tiktok_CN','4']]);
  env.FEEDBACK_KV = {get:async k=>values.get(k),put:async(k,v)=>values.set(k,v)};
  await Promise.all(Array.from({length:12},()=>recordParseStats(env,'tiktok',{country:'CN'},ip,'mock')));
  const counts = env.PARSE_DB.db.prepare('SELECT n FROM rate_counter WHERE k=?');
  assert.equal(counts.get('jx_stats:stats_parse_tiktok').n,112);
  assert.equal(counts.get('jx_stats:geoparse_tiktok_CN').n,16);
});

test('API and browser normalize malformed TikWM lists and reject unsafe candidates', async () => {
  const { normalizeMedia } = await import('../media-hosts.js');
  const data = normalizeMedia({ images:'example', play_alts:{}, play:'/video',
    hdplay:'https://user@www.tikwm.com/hd', cover:'//example.org/cover' }, true);
  assert.equal(data.images, undefined);
  assert.deepEqual(data.play_alts, []);
  assert.equal(data.play, 'https://www.tikwm.com/video');
  assert.ok(!data.hdplay && !data.cover);
  assert.deepEqual(normalizeMedia({images:['/img',null,'http://www.tiktok.com/p']},true).images, ['https://www.tikwm.com/img']);
});

test('TikTok forwards the share URL without closing punctuation or captions', async t => {
  const url = 'https://www.tiktok.com/@nasa/video/7675478347278863629?lang=en&x=a%2Bb';
  const forwarded = [];
  t.mock.method(globalThis, 'fetch', async target => {
    const u = new URL(target);
    if (u.pathname === '/api/') {
      forwarded.push(u.searchParams.get('url'));
      return Response.json({code:0, data:{id:'7675478347278863629', play:'/test.mp4'}});
    }
    return new Response(new Uint8Array(1024), {status:206,headers:{'Content-Type':'video/mp4'}});
  });
  const response = await parse(context(profile(t), '分享【' + url + '】，点开试试'));
  assert.equal(response.status,200);
  assert.deepEqual(forwarded,[url]);
});
