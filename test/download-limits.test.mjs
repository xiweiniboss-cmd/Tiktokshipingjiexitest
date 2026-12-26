import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { onRequest } from '../functions/api/dl.js';
import { sqliteD1 } from './helpers/d1.mjs';

const origin = 'https://tiktokshipingjiexi.pages.dev';
const ip = '2001:db8:1234:5678::1';
const source = 'https://v16.tiktokcdn.com/example.mp4';
function fixture(t) {
  const db = sqliteD1();
  t.after(() => db.db.close());
  const jobs = [];
  const active = () => db.db.prepare("SELECT COUNT(*) AS n FROM rate_counter WHERE k LIKE 'tiktok_media:%' AND n=1 AND exp>?").get(Date.now()).n;
  const send = ({ network = ip, method = 'GET', inline = false, headers = {}, signal, env = { PARSE_DB: db } } = {}) => {
    const url = new URL('/api/dl', origin);
    url.searchParams.set('url', source);
    if (inline) url.searchParams.set('inline', '1');
    const request = new Request(url, { method, headers: { 'CF-Connecting-IP': network, ...headers }, signal });
    return onRequest({ request, env, waitUntil(job) { jobs.push(job); } });
  };
  return { db, send, active, jobs };
}
const data = () => new Response(Uint8Array.of(7));

test('GET, inline, Range and HEAD share four slots until EOF or cancellation per IPv6 /64', async t => {
  const { send, active, jobs } = fixture(t);
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream()));
  const held = await Promise.all([send(), send({inline:true}), send({headers:{Range:'bytes=0-99'}}), send()]);
  assert.deepEqual(held.map(r => r.status), [200,200,200,200]);
  assert.equal(jobs.length, 4, 'register cleanup before a downstream disconnect');
  assert.equal(active(), 4);
  const denied = await send({network:'2001:0DB8:1234:5678:ff::7', method:'HEAD'});
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get('Retry-After')) > 0);
  assert.equal(calls.mock.callCount(), 4);
  calls.mock.mockImplementation(data);
  assert.equal((await send({network:'2001:db8:1234:5679::1', method:'HEAD'})).status, 200);
  await held.pop().body.cancel();
  assert.equal(active(), 3);
  assert.equal((await (await send()).arrayBuffer()).byteLength, 1);
  assert.equal(active(), 3);
  await Promise.all(held.map(r => r.body.cancel()));
  await Promise.all(jobs);
  assert.equal(active(), 0);
  assert.ok(jobs.length >= 6);
});

test('rolling minute includes completed HEAD and GET, mapped addresses cannot reset it', async t => {
  t.mock.timers.enable({ apis:['Date'], now:1800000000000 });
  const { send, active } = fixture(t);
  const calls = t.mock.method(globalThis, 'fetch', data);
  for (let i = 0; i < 60; i++) {
    const r = await send({ network:'192.0.2.1', method:i%2 ? 'HEAD' : 'GET' });
    assert.equal(r.status, 200);
    await r.arrayBuffer();
  }
  assert.equal(active(), 0);
  t.mock.timers.tick(59999);
  assert.equal((await send({network:'::FFFF:192.0.2.1'})).status, 429);
  assert.equal((await send({network:'0:0:0:0:0:ffff:c000:201'})).status, 429);
  assert.equal(calls.mock.callCount(), 60);
  t.mock.timers.tick(1);
  assert.equal((await send({network:'192.0.2.1',method:'HEAD'})).status, 200);
});

test('no hotlinking or unmetered fallback on missing IP, missing D1, SQL error or timeout', async t => {
  const { send, active, db } = fixture(t);
  const calls = t.mock.method(globalThis, 'fetch', data);
  for (const headers of [{Origin:'https://other.example'}, {'Sec-Fetch-Site':'cross-site'}])
    assert.equal((await send({headers})).status, 403);
  for (const network of ['', 'unknown', '256.0.0.8', ':::']) assert.equal((await send({network})).status, 503);
  assert.equal((await send({env:{}})).status, 503);
  const prepare = db.prepare;
  db.prepare = sql => {
    if (sql.includes('rate_counter')) throw Error('unavailable');
    return prepare(sql);
  };
  assert.equal((await send()).status, 503);
  db.prepare = sql => sql.includes('rate_counter') ?
    {bind() {return this;}, first() {return new Promise(() => {});}} : prepare(sql);
  t.mock.timers.enable({apis:['setTimeout']});
  const pending = send();
  await flush();
  t.mock.timers.tick(2001);
  assert.equal((await pending).status, 503);
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(active(), 0);
});

test('header deadline handles an unresponsive upstream and cancels a late response', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:1800000000000});
  const { send, active } = fixture(t);
  let signal, cancelled = false;
  const late = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', (_,init) => {
    signal = init.signal;
    return late.promise;
  });
  const response = send();
  await flush();
  assert.equal(active(), 1);
  t.mock.timers.tick(119999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal((await response).status, 504);
  assert.equal(signal.aborted, true);
  late.resolve(new Response(new ReadableStream({cancel(){cancelled=true;}})));
  await flush();
  assert.ok(cancelled);
  assert.equal(active(), 0);
});

test('client disconnect while waiting for a redirect stops the next hop', async t => {
  const { send, active, jobs } = fixture(t);
  const redirect = Promise.withResolvers();
  const calls = t.mock.method(globalThis, 'fetch', () => redirect.promise);
  const ctrl = new AbortController();
  const response = send({ signal: ctrl.signal });
  await flush();
  ctrl.abort();
  assert.equal((await response).status, 504);
  redirect.resolve(Response.redirect('https://v16.tiktokcdn.com/another.mp4'));
  await flush();
  await Promise.all(jobs);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(active(), 0);
});

test('120 second total budget survives headers, backpressure and a stalled body', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:1800000000000});
  const { send, db } = fixture(t);
  let cancelled = 0;
  const pending = Promise.withResolvers();
  t.mock.method(globalThis,'fetch',() => pending.promise);
  const r = send();
  await flush();
  t.mock.timers.tick(70000);
  pending.resolve(new Response(new ReadableStream({cancel(){cancelled++;}})));
  const reading = (await r).arrayBuffer();
  const rejected = assert.rejects(reading,/下载超时/);
  t.mock.timers.tick(49999);
  assert.equal(cancelled, 0);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(cancelled, 1);
  assert.equal(db.db.prepare('SELECT SUM(n) AS s FROM rate_counter').get().s, 0);
});

test('client abort, non-responsive cancellation and upstream error release exactly once', async t => {
  const { send, active, db } = fixture(t);
  let releases = 0, cancelled = false;
  const prepare = db.prepare;
  db.prepare = sql => {
    if (sql.startsWith('UPDATE rate_counter')) releases++;
    return prepare(sql);
  };
  const calls = t.mock.method(globalThis,'fetch',async () => new Response(new ReadableStream({
    cancel() {cancelled = true; return new Promise(() => {});}
  })));
  const ctrl = new AbortController();
  const res = await send({signal:ctrl.signal});
  assert.equal(active(), 1);
  ctrl.abort();
  assert.equal(cancelled, true);
  await assert.rejects(res.arrayBuffer());
  assert.equal(active(), 0);
  await (await send()).body.cancel();
  assert.equal(active(), 0);
  calls.mock.mockImplementation(() => new Response(new ReadableStream({
    start(c) {c.error(new Error('CDN disconnected'));}
  })));
  await assert.rejects((await send()).arrayBuffer(),/CDN disconnected/);
  assert.equal(active(), 0);
  assert.equal(releases, 3);
});

test('oversized headers, rejected media and unsafe redirects cancel without holding slots', async t => {
  const { send, active } = fixture(t);
  let next, cancelled = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    cancel() {cancelled++;}
  }), next));
  for (const [opts, status] of [
    [{headers:{'Content-Length':String(2*1024**3+1)}},413],
    [{headers:{'Content-Type':'text/html'}},502],
    [{status:302,headers:{Location:'https://other.example/video.mp4'}},403],
    [{status:416,headers:{'Content-Range':'bytes */512'}},416],
    [{status:206,headers:{'Content-Encoding':'gzip','Content-Range':'bytes 0-4/10'}},502],
  ]) {
    next = opts;
    assert.equal((await send()).status, status);
    assert.equal(active(), 0);
  }
  assert.equal(cancelled, 5);
});

test('2 GiB is enforced on chunked downloads without allocating or buffering a full file', async t => {
  const { send, active } = fixture(t);
  const chunk = new Uint8Array(1024**2);
  let cancelled = false;
  t.mock.method(globalThis,'fetch',() => new Response(new ReadableStream({
    pull(c) {c.enqueue(chunk);}, cancel() {cancelled = true;}
  })));
  const reader = (await send()).body.getReader();
  for (let i = 0; i < 2048; i++) assert.equal((await reader.read()).value.byteLength,chunk.length);
  await assert.rejects(reader.read(),/文件超过下载上限/);
  assert.equal(cancelled, true);
  assert.equal(active(), 0);
});
