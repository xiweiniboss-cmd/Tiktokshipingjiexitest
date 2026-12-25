import test from 'node:test';
import assert from 'node:assert/strict';
import { sqliteD1 } from './helpers/d1.mjs';
import { onRequest } from '../functions/api/parse.js';

test('域名验证先于配额检查，日限额响应给出剩余等待时间', async (t) => {
  const hostname = 'tiktokshipingjiexi.pages.dev';
  let now = Date.parse('2026-12-01T23:59:42+08:00');
  t.mock.method(Date, 'now', () => now);
  const db = sqliteD1();
  const env = { PARSE_DB: db, TURNSTILE_SITE_KEY: 'public', TURNSTILE_SECRET_KEY: 'test', REDFOX_API_KEY: 'test' };
  const ip = '203.0.113.22';
  const url = new URL('/api/parse', 'https://' + hostname);
  url.searchParams.set('url', 'https://www.tiktok.com/@a/video/7300000000000000001');
  const request = new Request(url, { headers: { 'cf-connecting-ip': ip, 'X-Turnstile-Token': 'test' } });
  const parse = (requestToSend = request) => onRequest({ request: requestToSend, env, waitUntil() {} });
  let verifiedHost = 'other.example';
  t.mock.method(globalThis, 'fetch', async (endpoint) => {
    assert.equal(String(endpoint), 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    return Response.json({ success: true, hostname: verifiedHost, action:'parse' });
  });
  const legacyUrl = new URL(url);
  legacyUrl.searchParams.set('turnstile', 'legacy');
  const legacy = await parse(new Request(legacyUrl, { headers: { 'cf-connecting-ip': ip } }));
  assert.equal(legacy.status, 400);
  assert.equal((await parse()).status, 403);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM rate_counter').get().n, 0);
  const denied = new Request(request);
  denied.headers.set('X-Jx-Task','1');
  denied.headers.set('X-Jx-Renew',crypto.randomUUID());
  assert.equal((await parse(denied)).headers.get('X-Jx-Renew-State'),'unconsumed');
  verifiedHost = hostname;
  db.db.prepare('INSERT INTO rate_counter (k,n,last,exp) VALUES (?,100,0,?)')
    .run('tiktok:' + ip + ':2026-12-01', now + 86400000);
  const limited = await parse();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '18');
  db.db.prepare('UPDATE rate_counter SET last=?').run(now);
  now += 18000;
  const afterMidnight = await parse();
  assert.equal(afterMidnight.status, 429);
  assert.equal(afterMidnight.headers.get('Retry-After'), '42');
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM rate_counter').get().n, 1);
});
