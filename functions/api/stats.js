import { withTimeout } from '../../lib/security.js';

export async function readParseCount(env) {
  const kv = env?.FEEDBACK_KV;
  if (!kv) return null;
  try {
    const count = Number((await withTimeout(kv.get('stats_parse_tiktok'), 500)) || 0);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch { return null; }
}

// Retain compatibility with older cached pages.
export async function onRequestGet({ env }) {
  return Response.json({ok:true, bound:!!env?.FEEDBACK_KV, parseCount:await readParseCount(env)},
    {headers:{'Cache-Control':'no-store'}});
}
