import { readParseCount } from './stats.js';
import { christmasUnlimited, rlDate, confirmFallbackReceipt, rateUsed, RL_DAILY_LIMIT } from '../../lib/rate-limit.js';
// 每日解析配额查询：GET /api/parse-quota（和解析接口同一个 D1 计数）
export async function onRequestGet(context) {
  const { request, env } = context;
  const DAILY_LIMIT = RL_DAILY_LIMIT;
  const [used, parseCount] = await Promise.all([
    rateUsed(env, 'tiktok', request.headers.get('cf-connecting-ip') || ''),
    new URL(request.url).searchParams.has('stats') ? readParseCount(env) : undefined,
  ]);
  if (used === null) return new Response(JSON.stringify({ok:false,error:'服务繁忙，请稍后再试'}),{status:503,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
  return new Response(
    JSON.stringify(christmasUnlimited(rlDate())
    ? { ok: true, parseCount, unlimited: true, limit: null, used, remaining: null }
    : { ok: true, parseCount, limit: DAILY_LIMIT, used, remaining: Math.max(0, DAILY_LIMIT - used) }),
    { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }
  );
}

export async function onRequestPost({ request, env }) {
  const headers = { 'Cache-Control': 'no-store' };
  if (request.headers.get('Origin') !== new URL(request.url).origin) {
    return Response.json({ ok: false, error: '请求来源无效' }, { status: 403, headers });
  }
  const result = await confirmFallbackReceipt(env, request.headers.get('cf-connecting-ip') || '', request.headers.get('X-Parse-Receipt') || '');
  if (result.retryAfter) headers['Retry-After'] = String(result.retryAfter);
  return result.ok ? Response.json({ ok: true }, { headers }) :
    Response.json({ ok: false, error: result.msg }, { status: result.status, headers });
}
