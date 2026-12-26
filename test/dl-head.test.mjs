import { sqliteD1, testRequest } from './helpers/d1.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/dl.js';

const db = sqliteD1();
test.after(() => db.db.close());

test('HEAD /api/dl：上游一律用 GET（TikTok CDN 对 HEAD 回 503），回给浏览器的包体为空', async () => {
  const orig = globalThis.fetch;
  const methods = [];
  let cancelled = false;
  globalThis.fetch = async (u, init = {}) => {
    methods.push((init.method || 'GET').toUpperCase());
    if ((init.method || 'GET').toUpperCase() === 'HEAD') return new Response(null, { status: 503 });
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1234)); }, cancel() { cancelled = true; } });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': '1234', 'Accept-Ranges': 'bytes' } });
  };
  try {
    const request = new Request('https://example.com/api/dl?url=' + encodeURIComponent('https://v16-webapp.tiktokcdn.com/a/b.mp4') + '&filename=' + encodeURIComponent('测试.mp4'), { method: 'HEAD' });
    const r = await onRequest({ request:testRequest(request), env: {PARSE_DB:db}, waitUntil() {} });
    assert.equal(r.status, 200);
    assert.ok(methods.length > 0);
    assert.ok(methods.every((m) => m === 'GET'), 'upstream methods: ' + methods.join(','));
    assert.equal(r.headers.get('Content-Length'), '1234');
    assert.equal(r.body, null);
    assert.match(r.headers.get('Content-Disposition') || '', /filename\*=UTF-8''/);
    await new Promise((res) => setTimeout(res, 10));
    assert.ok(cancelled, 'upstream body should be cancelled');
  } finally { globalThis.fetch = orig; }
});

test('GET /api/dl Range：透传上游 206 与 Content-Range', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (u, init = {}) => {
    assert.equal((init.method || 'GET').toUpperCase(), 'GET');
    assert.equal(init.headers.Range || init.headers.get?.('Range'), 'bytes=0-99');
    return new Response(new Uint8Array(100), {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': '100',
        'Content-Range': 'bytes 0-99/2953029',
        'Accept-Ranges': 'bytes',
      },
    });
  };
  try {
    const request = new Request(
      'https://example.com/api/dl?url=' + encodeURIComponent('https://v16-webapp.tiktokcdn.com/a/b.mp4') + '&filename=t.mp4',
      { headers: { Range: 'bytes=0-99' } },
    );
    const r = await onRequest({ request:testRequest(request), env: {PARSE_DB:db}, waitUntil() {} });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('Content-Range'), 'bytes 0-99/2953029');
    assert.equal(r.headers.get('Content-Length'), '100');
    assert.equal(r.headers.get('Accept-Ranges'), 'bytes');
    const buf = new Uint8Array(await r.arrayBuffer());
    assert.equal(buf.length, 100);
  } finally { globalThis.fetch = orig; }
});

test('POST /api/dl → 405', async () => {
  const r = await onRequest({
    request: new Request('https://example.com/api/dl?url=https://v16-webapp.tiktokcdn.com/a.mp4', { method: 'POST' }),
    env: {},
    waitUntil() {},
  });
  assert.equal(r.status, 405);
});
