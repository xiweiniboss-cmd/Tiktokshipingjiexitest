// 所有 /api/* 响应统一走 CORS 白名单（本站 pages.dev / 预览子域 / 同源 / 环境变量 ALLOWED_ORIGINS），不再是 Access-Control-Allow-Origin: *
import { applyCors } from '../lib/security.js';
export async function onRequest(context) {
  // Retired endpoints must not fall through to a SPA page or an old admin route.
  const { request, env } = context;
  if (/^\/(?:dashboard|api\/(?:admin(?:\/.*)?|diag|stats-all|geo-stats|parse-history))\/?$/.test(new URL(request.url).pathname)) {
    return new Response(null, { status: 410, headers: { 'Cache-Control': 'no-store' } });
  }
  return applyCors(request, env, await context.next());
}
