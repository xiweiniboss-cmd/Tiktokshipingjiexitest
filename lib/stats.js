// Generated from allfeedback/shared/backend/stats.js.
import { withTimeout } from './security.js';
const budgetDeadline = promise => withTimeout(promise, 2000);

// Worker KV is eventually consistent. Use one atomic SQL statement for the
// lifetime and country totals. Keep the existing KV keys for legacy readers.
// No personal data is written into these aggregate counters.
const STATS_KEY = 'jx_stats:';
function statNumber(raw) {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
async function statKv(kv, key) {
  try { return await kv?.get(key); } catch { return null; }
}
async function recordParseStats(env, site, cf, ip, deviceId) {
  const kv = env.FEEDBACK_KV;
  if (!kv) return;
  const cc = /^[A-Z]{2}$/.test(cf.country) ? cf.country : 'XX';
  async function totals() {
    const keys = ['stats_parse_' + site, 'geoparse_' + site + '_' + cc];
    const base = await Promise.all(keys.map(async key => statNumber(await statKv(kv, key)) + 1));
    const values = new Map(keys.map((key, i) => [key, base[i]]));
    try {
      const rows = await budgetDeadline(env.PARSE_DB.prepare(
        'INSERT INTO rate_counter(k,n,last,exp) VALUES(?,?,0,253402300799999),(?,?,0,253402300799999) ' +
        'ON CONFLICT(k) DO UPDATE SET n=MAX(rate_counter.n+1,excluded.n) RETURNING k,n'
      ).bind(STATS_KEY + keys[0], base[0], STATS_KEY + keys[1], base[1]).all());
      for (const { k, n } of rows.results) values.set(k.slice(STATS_KEY.length), n);
    } catch { /* Statistics only. Legacy KV updates remain available during D1 outages. */ }
    await Promise.allSettled(keys.map(key => kv.put(key, String(values.get(key)))));
  }
  async function history() {
    const key = 'parsehist_' + site;
    let entries;
    try { entries = JSON.parse(await kv.get(key) || '[]'); } catch { return; }
    const item = { t: Date.now(), ip, dev: deviceId, cc, region: cf.region || '', city: cf.city || '' };
    await kv.put(key, JSON.stringify([item, ...(Array.isArray(entries) ? entries.slice(0, 19) : [])]));
  }
  await Promise.allSettled([totals(), history()]);
}

export { recordParseStats };
