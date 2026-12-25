export function safeHttps(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password;
}

const MEDIA_HOSTS = [
  'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com',
  'tiktokv.com', 'tiktokv.us', 'tiktokv.eu', 'tiktok.com',
  'tikwm.com', 'byteoversea.com', 'ibytedtos.com', 'ibyteimg.com',
];
export function mediaHostAllowed(host) {
  host = host.toLowerCase().replace(/\.$/, '');
  return MEDIA_HOSTS.some(d => host === d || host.endsWith('.' + d)) ||
    /^v\d+[a-z0-9-]*\.akamaized\.net$/.test(host);
}

// Both the API and the browser fallback consume TikWM results. Keep the URL
// policy and shape checks identical before probing, rendering or downloading.
export function normalizeMedia(data, tikwm = false) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid media result');
  const mediaUrl = value => {
    if (typeof value !== 'string') return '';
    try {
      const url = new URL(tikwm && /^\/[^/]/.test(value) ? 'https://www.tikwm.com' + value : value);
      return safeHttps(url) && mediaHostAllowed(url.hostname) ? url.href : '';
    } catch { return ''; }
  };
  for (const key of ['play','hdplay','wmplay','music','cover','origin_cover','ai_dynamic_cover']) {
    if (key in data) data[key] = mediaUrl(data[key]);
  }
  for (const key of ['images','play_alts']) {
    if (Array.isArray(data[key])) data[key] = data[key].map(mediaUrl).filter(Boolean);
    else delete data[key];
  }
  if (data.hdplay === data.play || data.hdplay === data.wmplay) delete data.hdplay;
  if (!data.images?.length) {
    const alternatives = [...(data.play_alts || []), data.hdplay];
    if (tikwm && /^\d+$/.test(String(data.id || ''))) {
      alternatives.push('https://www.tikwm.com/video/media/play/' + data.id + '.mp4');
    }
    data.play_alts = [...new Set(alternatives.filter(url => url && url !== data.play && url !== data.wmplay))];
  }
  return data;
}
