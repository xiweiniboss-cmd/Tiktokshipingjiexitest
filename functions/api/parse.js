import { mediaUnconsumed, mediaDispatch, mediaDeadline, mediaTask, mediaRanking, mediaSample } from '../../lib/media-dispatch.js';
import { ipLimitKey } from '../../lib/security.js';
import { createFallbackReceipt, rateTake, rateConfirm, turnstileDisabled } from '../../lib/rate-limit.js';
import { createParseLog, plPass, plMeta } from '../../lib/parse-log.js';

// 解析记录 + 拉黑（D1 parse_log，绑定名 PARSE_DB，allfeedback 后台「解析记录」「黑名单」「解析失败」里看）；预览部署不提供解析
// 只记有效链接：和 handleParse 开头的本地校验同一套判断（空 / 没链接 / 不是 TikTok → 400，不记）
const pl = createParseLog('tiktok', { valid: (t) => { const l = String(t).trim() && extractFirstLink(t); return !!l && isTikTokUrl(l); } });
// Cloudflare Pages Function: 解析代理（三通道）
// 通道1: RapidAPI tiktok-api23（独立额度，需配置 RAPIDAPI_KEY 环境变量）
// 通道2: TikWM 公开接口（双域名+重试）
// 通道3: 直抓 TikTok 页面（备用）
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const RAPID_HOST = 'tiktok-api23.p.rapidapi.com';

// 只认 TikTok 自家域名（解析 hostname 后精确后缀匹配）
const TIKTOK_PAGE_HOSTS = ['tiktok.com', 'tiktokv.com'];
function isTikTokUrl(u) {
  try {
    const x = new URL(u);
    const h = x.hostname.toLowerCase().replace(/\.$/, '');
    return (x.protocol === 'https:' || x.protocol === 'http:') && TIKTOK_PAGE_HOSTS.some((d) => h === d || h.endsWith('.' + d));
  } catch {
    return false;
  }
}
// 从整段分享文字里抽出第一条 http(s) 链接（和其他站一致），去掉结尾的中英文标点
function extractFirstLink(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
  if (!m) return '';
  return m[0].replace(/[),.;!?\]}>»」』】，。；：？！）、]+$/, '');
}
async function verifyTurnstile(token, secret, request) {
  if (token.length > 2048) return false;
  try {
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', signal:AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, remoteip: request.headers.get('cf-connecting-ip') || '' }),
    });
    if (!resp.ok) return false;
    const j = await resp.json();
    return j?.success === true && j.hostname === new URL(request.url).hostname;
  } catch {
    return false;
  }
}

export async function onRequest(context) {
  const env = context.env || {};
  return pl.wrap(context.request, env, context, () => handleParse(context));
}


function parseRateError(rate, json) {
  const response = json({ code: -1, msg: rate.msg }, rate.status);
  if (rate.retryAfter) response.headers.set('Retry-After', String(rate.retryAfter));
  return response;
}

// 只有非关键统计可在响应后完成。额度和计费仍须同步确认。
async function recordParseStats(kv, cf, ip, deviceId) {
  const cc = String(cf.country || 'XX').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || 'XX';
  const entry = { t: Date.now(), ip, dev: deviceId || '', cc, region: cf.region || '', city: cf.city || '' };
  async function increment(key) {
    const current = Number((await kv.get(key)) || 0);
    await kv.put(key, String(current + 1));
  }
  async function history() {
    const key = 'parsehist_tiktok';
    const raw = await kv.get(key);
    let list;
    try { list = JSON.parse(raw || '[]'); } catch {}
    await kv.put(key, JSON.stringify([entry, ...(Array.isArray(list) ? list.slice(0, 19) : [])]));
  }
  await Promise.allSettled([increment('stats_parse_tiktok'), increment('geoparse_tiktok_' + cc), history()]);
}

async function handleParse(context) {
  const rawInput = new URL(context.request.url).searchParams.get('url') || '';
  // 用户常贴整段分享文字：先抽第一条链接，再走域名白名单
  const target = extractFirstLink(rawInput);
  const env = context.env || {};

  const json = (obj, status) =>
    new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });

  if (!rawInput.trim()) return json({ code: -1, msg: '请先粘贴 TikTok 分享链接' }, 400);
  if (!target) return json({ code: -1, msg: '没有找到链接，请粘贴完整的 TikTok 分享链接' }, 400);
  if (!isTikTokUrl(target)) {
    return json({ code: -1, msg: '链接看起来不像 TikTok 分享链接' }, 400);
  }

  // 人机验证：配了 TURNSTILE_SECRET_KEY 才校验
  const tsSecret = String(env.TURNSTILE_SECRET_KEY || '').trim();
  if (!tsSecret && !turnstileDisabled(env)) return json({ code: -1, msg: '人机验证未配置，暂停解析' }, 503);
  if (tsSecret) {
    const tsToken = context.request.headers.get('X-Turnstile-Token') || '';
    if (!tsToken && new URL(context.request.url).searchParams.has('turnstile')) return mediaUnconsumed(context.request, json({ code: -1, msg: '请刷新页面后重新完成人机验证' }, 400));
    if (!tsToken) return mediaUnconsumed(context.request, json({ code: -1, msg: '请先完成人机验证' }, 400));
    const ok = await verifyTurnstile(tsToken, tsSecret, context.request);
    if (!ok) return mediaUnconsumed(context.request, json({ code: -1, msg: '人机验证未通过，请重试' }, 403));
  }

  // 频控：先记录冷却，成功后再计入日额度
  const parseIp = context.request.headers.get('cf-connecting-ip') || '';
  const kv = env.FEEDBACK_KV;
  const deviceId = new URL(context.request.url).searchParams.get('deviceId') || '';
  const task=await mediaTask(context.request,env,context,'tiktok',rawInput);
  if (task.error) return task.error;
  const rl = await rateTake(env, 'tiktok', parseIp, undefined, task.renew ? 0 : undefined);
  if (!rl.ok) return parseRateError(rl, json);
  plPass(context.request); // 人机验证 + 冷却 + 每日次数都过了：这次解析才记进 D1 parse_log
  const succeed = async (obj) => {
    const completed = task.renew ? {ok:true} : await rateConfirm(env, rl);
    if (!completed.ok) return parseRateError(completed, json);
    // 预览卡片（allfeedback「解析记录」）：封面 / 标题 / 类型（TikWM 偶尔给 /video/cover/… 相对路径，补成 tikwm.com 绝对地址）
    try {
      const d = (obj && obj.data) || {};
      let cover = String(d.cover || d.origin_cover || d.ai_dynamic_cover || '');
      if (/^\/[^/]/.test(cover) && d._source === 'tikwm') cover = 'https://www.tikwm.com' + cover;
      const imgs = Array.isArray(d.images) ? d.images : [];
      if (!cover && typeof imgs[0] === 'string') cover = imgs[0];
      plMeta(context.request, { cover, title: d.title, media: imgs.length ? (imgs.length > 1 ? 'images' : 'image') : 'video' });
    } catch {}
    if (kv && !task.renew) {
      const stats = recordParseStats(kv, context.request.cf || {}, parseIp, deviceId);
      if (context?.waitUntil) context.waitUntil(stats);
      else await stats;
    }
    return task.finish(json(obj));
  };

  // 「解析成功」不再等于「拿到地址」：视频帖先用小范围 GET 验证候选直链能读到视频数据，
  // 同一通道的地址都读不到就换下一个通道；所有通道都没验证通过时返回 code -2（不算成功、不进成功统计）。
  const budget=mediaDeadline(30000);
  const tested = new Set();
  const rapid = mediaDispatch(context.request,env,'tiktok','rapid',context);
  const tikwm = mediaDispatch(context.request,env,'tiktok','tikwm',context);
  let unverified = false;
  const accept = async (data, source) => {
    data._source = source;
    // 不管 TikWM 接口这次成没成功：只要拿到视频 ID，就把 TikWM 的 /video/media/play/<id>.mp4 放进候选。
    // RapidAPI / 直抓页面给的是要配 cookie 才能读的网页版直链，大概率读不到，所以把它排在最前面。
    if (source !== 'tikwm' && /^\d+$/.test(String(data.id || '')) && !(Array.isArray(data.images) && data.images.length)) {
      const media = 'https://www.tikwm.com/video/media/play/' + data.id + '.mp4';
      const rest = [data.play, ...(data.play_alts || [])].filter((u) => u && u !== media);
      data.play = media;
      data.play_alts = rest;
    }
    const ok = await verifyPlayable(data, source, tested, budget);
    if (ok) return succeed({ code: 0, msg: 'success', data });
    unverified = true;
    return null;
  };

  let tikwmOk=false;
  const routes = env.RAPIDAPI_KEY ? ['tt_rapid','tt_tikwm','tt_page'] : ['tt_tikwm','tt_page'];
  const order = await mediaRanking(env,'tiktok',routes);
  // Each metered route is tried at most once. A healthy response must pass
  // media validation, not just an HTTP or JSON status check.
  let invalid=false;
  for (const route of order) {
    if (budget.left < 1000) break;
    const started=Date.now();
    let passed=false;
    try {
      let data, source;
      if (route==='tt_rapid') {
        const id=await resolveVideoId(target,budget);
        if(id && budget.left>1000) data=await fetchRapidApi(env.RAPIDAPI_KEY,id,rapid,budget);
        source='rapidapi';
      } else if(route==='tt_page') {
        data=await scrapeTikTok(target,budget);
        source='scrape';
      } else {
        source='tikwm';
        for(const host of ['https://www.tikwm.com/api/','https://tikwm.com/api/']) {
          if (budget.left<1000) break;
          let tw;
          try {tw=await fetchTikwm(host,target,tikwm,budget);}
          catch(e) {
            if(e.protectedStatus || e.name==='AbortError' || e.name==='TimeoutError') break;
            continue;
          }
          if (tw?.code===0 && tw.data) {
            tikwmOk=true;
            data=tw.data;
            if (data.id && !data.images) {
              data.play_alts=[...new Set([...(Array.isArray(data.play_alts)?data.play_alts:[]),data.hdplay,
                'https://www.tikwm.com/video/media/play/'+encodeURIComponent(String(data.id))+'.mp4']
                .filter(u=>u && u!==data.play && u!==data.wmplay))];
            }
            break;
          }
          if (tw?.limited || +tw?.code===429 || /api limit|too many requests/i.test(tw?.msg||'')) break;
          if (/parsing is failed|invalid/i.test(tw?.msg||'')) { invalid=true; break; }
        }
      }
      if (data) {
        const result=await accept(data,source);
        if (result) {passed=result.ok;return result;}
      }
    } catch { /* The next route shares the remaining deadline. */ }
    finally {mediaSample(env,context,'tiktok',route,passed,started);}
  }
  if(invalid && !unverified)return json({code:-1,msg:'解析失败，请确认作品公开且链接有效'},422);

  // TikWM 这次没从服务端拿到结果：告诉前端改由浏览器直接调 TikWM（用户自己的 IP，有自己的额度）
  // 浏览器沿用原来的兜底通道，拿到结果后凭一次性凭据确认成功次数。
  const receipt = tikwmOk || task.renew ? null : await createFallbackReceipt(env, rl);
  const fallback = receipt ? { client_fallback: 'tikwm', url: target, receipt } : {};
  if (unverified) {
    // 拿到了视频信息，但没有一个下载地址能读到数据：明确报错，别让调用方拿着坏链接去下载
    return json({ code: -2, msg: '找到了视频，但下载地址暂时都不可用，请稍后重新解析', ...fallback }, 502);
  }
  return json({
    code: -1,
    msg: '解析服务暂时不可用，请稍后再试',
    ...fallback,
  }, 503);
}

// 允许验证 / 代理的媒体域名（与 /api/dl 保持一致）
const MEDIA_HOSTS = ['tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokv.com', 'tiktokv.us', 'tiktokv.eu', 'tiktok.com', 'tikwm.com', 'byteoversea.com', 'ibytedtos.com', 'ibyteimg.com'];
function mediaHostAllowed(host) {
  host = String(host || '').toLowerCase().replace(/\.$/, '');
  if (MEDIA_HOSTS.some((d) => host === d || host.endsWith('.' + d))) return true;
  return /^v\d+[a-z0-9-]*\.akamaized\.net$/.test(host);
}

// 小范围 GET（只要前 1KB）：2xx 且不是 HTML/JSON 才算能下载。返回 { ok, status, host }
async function probeMedia(url, timeoutMs, signal) {
  let host = '';
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  signal.addEventListener('abort', cancel, {once:true});
  const timer = setTimeout(cancel, Math.max(1, Math.min(8000, timeoutMs)));
  try {
    let cur = String(url);
    for (let hop = 0; hop <= 5; hop++) {
      const u = new URL(cur);
      host = u.hostname;
      if (u.protocol !== 'https:' || u.username || u.password || u.port || !mediaHostAllowed(host)) return { ok: false, status: 'host', host };
      const r = await fetch(u.toString(), {
        headers: { 'User-Agent': MOBILE_UA, Referer: 'https://www.tiktok.com/', Range: 'bytes=0-1023', 'Accept-Encoding':'identity' },
        redirect: 'manual',
        signal: ctrl.signal,
      });
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc) {
        try { if (r.body) await r.body.cancel(); } catch {}
        cur = new URL(loc, u).toString();
        continue;
      }
      const ct = String(r.headers.get('content-type') || '');
      let ok = false;
      if ((r.status === 200 || r.status === 206) && r.body && !/html|json|text\/|xml|image\//i.test(ct)) {
        // Empty responses or an HTML/JSON error mislabeled as media must not win.
        const reader = r.body.getReader();
        try {
          const prefix = new Uint8Array(64);
          let n = 0;
          while (n < prefix.length) {
            const {done,value} = await reader.read();
            if (done) break;
            const part = value.subarray(0,prefix.length-n);
            prefix.set(part,n);
            n += part.length;
          }
          ok = n >= 12 && !/^\s*[<{\[]/.test(new TextDecoder().decode(prefix.subarray(0,n)));
        } finally { reader.cancel().catch(() => {}); }
      } else { r.body?.cancel().catch(() => {}); }
      // 只复用胜出地址的完整大小，绝不把 206 的分片长度当作总长。
      const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(r.headers.get('content-range') || '');
      const bytes = r.status === 206
        ? (range && Number(range[1]) < Number(range[2]) ? Number(range[2]) : 0)
        : Number(r.headers.get('content-length'));
      const size = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
      return { ok, status:r.status, host, size, etag:r.status === 206 ? r.headers.get('etag') : null };
    }
    return { ok: false, status: 'hops', host };
  } catch (e) {
    return { ok: false, status: e && e.name === 'AbortError' ? 'timeout' : 'error', host };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort',cancel);
  }
}

// 每条通道的验证总时限：超了就直接换下一条通道，不让用户一直转圈
const PROBE_BUDGET_MS = 6500;
// Start a second probe only for a slow first candidate. Never race paid parsers.
async function verifyPlayable(data, source, tested, budget) {
  if (Array.isArray(data.images) && data.images.length) return true;
  const candidates = [...new Set([data.play, ...(Array.isArray(data.play_alts) ? data.play_alts : [])])].filter(v => {
    if (typeof v !== 'string' || v === data.wmplay) return false;
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && !u.port && !u.username && !u.password && mediaHostAllowed(u.hostname);
    } catch { return false; }
  });
  const queue = candidates.filter(u => !tested.has(u)).slice(0,6);
  if (!queue.length) return false;
  const controller = new AbortController();
  const deadline = Date.now() + Math.min(budget.left, PROBE_BUDGET_MS);
  let winner, timer;
  const log = [];
  async function lane() {
    while (!controller.signal.aborted && queue.length && Date.now() < deadline) {
      const url = queue.shift();
      tested.add(url);
      const p = await probeMedia(url,deadline-Date.now(),controller.signal);
      if (controller.signal.aborted) return;
      log.push(p.host + ':' + p.status);
      if (p.ok) {
        winner = {url,p};
        controller.abort();
        return;
      }
    }
  }
  const first = lane();
  const backup = new Promise(resolve => {
    timer = setTimeout(() => resolve(lane()),250);
    first.finally(() => { clearTimeout(timer); resolve(); });
  });
  try { await Promise.all([first,backup]); }
  finally { clearTimeout(timer); controller.abort(); }
  try { console.log(JSON.stringify({ev:'tiktok_probe',source,ok:!!winner,tries:log})); } catch {}
  if (!winner) return false;
  data.play = winner.url;
  data.play_alts = candidates.filter(u => u !== winner.url);
  data._verifiedSize = winner.p.size;
  data._verifiedETag = winner.p.etag || null;
  data._verified = true;
  return true;
}

// 从分享链接提取视频 ID（完整链接直接正则，短链取跳转 Location）
async function resolveVideoId(shareUrl, budget) {
  // 完整链接：/video/123 或 /photo/123
  let m = shareUrl.match(/\/(video|photo)\/(\d+)/);
  if (m) return m[2];

  // 短链：手动跟随一次跳转，读 Location 头
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), budget.limit(4500));
  try {
    const r = await fetch(shareUrl, {
      headers: { 'User-Agent': MOBILE_UA },
      redirect: 'manual',
      signal: ctrl.signal,
    });
    const loc = r.headers.get('location') || r.headers.get('Location') || '';
    if (loc && !isTikTokUrl(new URL(loc, shareUrl).toString())) return null;
    m = loc.match(/\/(video|photo)\/(\d+)/);
    if (m) return m[2];
    // 有些短链返回 200 + JS 跳转，尝试从 body 找
    if (r.ok) {
      const text = await r.text();
      m = text.match(/\/(video|photo)\/(\d+)/);
      if (m) return m[2];
    }
  } catch (e) {
  } finally {
    clearTimeout(timer);
  }
  return null;
}

async function fetchRapidApi(apiKey, videoId, send, budget) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), budget.limit(8500));
  try {
    const r = await send(
      `https://${RAPID_HOST}/api/post/detail?videoId=${encodeURIComponent(videoId)}`,
      {
        headers: {
          'x-rapidapi-key': apiKey,
          'x-rapidapi-host': RAPID_HOST,
        },
        signal: ctrl.signal,
      }
    );
    const j = await r.json();
    const item = j?.itemInfo?.itemStruct;
    if (!item) return null;

    const video = item.video || {};
    const author = item.author || {};
    const music = item.music || {};
    const base = {
      id: String(item.id || videoId),
      title: item.desc || 'TikTok 视频',
      cover: video.cover || '',
      origin_cover: video.originCover || '',
      author: { nickname: author.nickname || '', unique_id: author.uniqueId || '' },
      duration: video.duration || 0,
      music: music.playUrl || '',
      _source: 'rapidapi',
    };

    // 图集帖
    const postImages = item.imagePost?.images;
    if (postImages && postImages.length) {
      const images = postImages.map((img) => img?.imageURL?.urlList?.[0]).filter(Boolean);
      if (images.length) return { ...base, images };
    }

    // 视频帖：preview 用 CDN 直链（<video> 标签可直接播放），
    // 下载时再依次尝试 aweme 官方地址和其他 CDN 备用地址
    const urlList = video.PlayAddrStruct?.UrlList || [];
    const awemeUrl = urlList.find((u) => u.includes('/aweme/v1/play/'));
    const cdnUrls = [...new Set([video.playAddr, ...urlList.filter((u) => !u.includes('/aweme/v1/play/'))].filter(Boolean))];
    if (!cdnUrls.length) return null;
    return {
      ...base,
      play: cdnUrls[0],
      play_alts: [awemeUrl, ...cdnUrls.slice(1)].filter(Boolean),
      wmplay: video.downloadAddr || '',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTikwm(host, shareUrl, send, budget) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), budget.limit(5500));
  try {
    const r = await send(host + '?url=' + encodeURIComponent(shareUrl), {
      headers: { 'User-Agent': MOBILE_UA },
      signal: ctrl.signal,
    });
    if (r.status === 429 || r.status === 401 || r.status === 402) {
      await r.body?.cancel().catch(() => {});
      return {limited:true};
    }
    const text = await r.text();
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

async function scrapeTikTok(shareUrl, budget) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), budget.limit(7000));
  try {
    const r = await fetch(shareUrl, {
      headers: { 'User-Agent': MOBILE_UA, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('tiktok page status ' + r.status);
    const html = await r.text();
    const m = html.match(
      /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
    );
    if (!m) throw new Error('no rehydration data');
    const data = JSON.parse(m[1]);
    const detail = data?.__DEFAULT_SCOPE__?.['webapp.reflow.video.detail'];
    const item = detail?.itemInfo?.itemStruct;
    if (!item) throw new Error('no itemStruct');

    const video = item.video || {};
    const author = item.author || {};
    const music = item.music || {};
    const base = {
      id: String(item.id || ''),
      title: item.desc || 'TikTok 视频',
      cover: video.cover || '',
      origin_cover: video.originCover || '',
      author: { nickname: author.nickname || '', unique_id: author.uniqueId || '' },
      duration: video.duration || 0,
      music: music.playUrl || '',
      _source: 'scrape',
    };

    const postImages = item.imagePost?.images;
    if (postImages && postImages.length) {
      const images = postImages
        .map((img) => img?.imageURL?.urlList?.[0])
        .filter(Boolean);
      if (images.length) return { ...base, images };
    }

    if (!video.playAddr) throw new Error('no playAddr');
    return {
      ...base,
      play: video.playAddr,
      wmplay: video.downloadAddr || '',
    };
  } finally {
    clearTimeout(timer);
  }
}
