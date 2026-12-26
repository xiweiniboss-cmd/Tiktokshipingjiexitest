import { normalizeMedia } from './media-hosts.js';

// 防滥用设备 ID：首次访问时在本机浏览器生成一个随机 UUID，解析时放在请求头 X-Device-Id
var jxDeviceUuid = (function () {
  var re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  var v = '';
  try { v = localStorage.getItem('jx_device_uuid') || ''; } catch (e) {}
  if (re.test(v)) return v;
  try {
    if (window.crypto && crypto.randomUUID) v = crypto.randomUUID();
    else {
      var b = new Uint8Array(16), h = [];
      crypto.getRandomValues(b);
      b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
      for (var i = 0; i < 16; i++) h.push((b[i] + 256).toString(16).slice(1));
      v = h.slice(0, 4).join('') + '-' + h.slice(4, 6).join('') + '-' + h.slice(6, 8).join('') + '-' + h.slice(8, 10).join('') + '-' + h.slice(10).join('');
    }
  } catch (e) { return ''; }
  try { localStorage.setItem('jx_device_uuid', v); } catch (e) {}
  return v;
})();
// 设备指纹（尽力而为，不用第三方库）：canvas 渲染 + 屏幕尺寸/色深 + 时区 + 语言 + CPU 核数 + 平台 + UA
// 拼起来算 SHA-256，取前 32 位十六进制，放在请求头 X-Device-Fp。算不出来（老浏览器 / 非 https）就不带。
var jxDeviceFp = '';
function prepareDeviceFp() {
  try {
    if (!window.crypto || !crypto.subtle || !window.TextEncoder) return;
    var parts = [];
    try {
      var c = document.createElement('canvas');
      c.width = 240; c.height = 60;
      var g = c.getContext('2d');
      g.textBaseline = 'top';
      g.font = '16px Arial, sans-serif';
      g.fillStyle = '#f60'; g.fillRect(100, 1, 62, 20);
      g.fillStyle = '#069'; g.fillText('jx-fp 解析 Ωπ ✓', 2, 15);
      g.fillStyle = 'rgba(102, 204, 0, 0.7)'; g.fillText('jx-fp 解析 Ωπ ✓', 4, 17);
      g.beginPath(); g.arc(50, 30, 20, 0, Math.PI * 2); g.stroke();
      parts.push(c.toDataURL());
    } catch (e) { parts.push('no-canvas'); }
    var sc = window.screen || {};
    var sw = sc.width || 0, sh = sc.height || 0;
    parts.push(Math.max(sw, sh) + 'x' + Math.min(sw, sh) + 'x' + (sc.colorDepth || 0));
    var tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    parts.push(tz, navigator.language || '', navigator.hardwareConcurrency || 0, navigator.platform || '', navigator.userAgent || '');
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|'))).then(function (buf) {
      var a = new Uint8Array(buf), hex = '';
      for (var i = 0; i < 16; i++) hex += (a[i] + 256).toString(16).slice(1);
      jxDeviceFp = hex;
    }, function () {});
  } catch (e) {}
}
// Keep canvas readback off the initial render path.
if (window.requestIdleCallback) window.requestIdleCallback(prepareDeviceFp, {timeout: 2000});
else window.addEventListener('load', function () { setTimeout(prepareDeviceFp, 0); }, {once:true});
function jxParseHeaders(h) {
  h = h || {};
  if (jxDeviceUuid) h['X-Device-Id'] = jxDeviceUuid;
  if (jxDeviceFp) h['X-Device-Fp'] = jxDeviceFp;
  return h;
}
// pet-chat.js is a classic script and cannot access module-scoped functions.
window.jxParseHeaders = jxParseHeaders;
(function(){
  "use strict";
  var $ = function(id){ return document.getElementById(id); };
  var urlInput = $('urlInput'), parseBtn = $('parseBtn'),
      loading = $('loading'), errorMsg = $('errorMsg'), result = $('result');

  // 走本站 Cloudflare Pages 函数代理，避免直连被拦截
  var API = '/api/parse?url=';

  // 纯文本显示（textContent），换行用 \n；接口/上游返回的文字绝不当 HTML
  function showError(msg){
    errorMsg.style.display = 'block';
    errorMsg.style.whiteSpace = 'pre-line';
    errorMsg.textContent = String(msg == null ? '' : msg);
    loading.style.display = 'none';
    result.style.display = 'none';
    resetParseBtn();
  }
  function hideError(){ errorMsg.style.display = 'none'; errorMsg.textContent = ''; }

  /* 人机验证（懒加载）：首屏不加载 Turnstile，输入时预取脚本，提交时才渲染。
     站点公钥从 /api/turnstile-key 取；后端没配公钥时返回空，这里就直接放行（后端也不会校验）。
     脚本全页只加载一次（重复引入会卡死组件）；每个需要验证的位置用 JxTs.make() 各自一个组件。 */
  var JxTs = (function(){
    var keyP = null, scriptP = null;
    function siteKey(){
      if (!keyP) keyP = fetch('/api/turnstile-key', {signal:AbortSignal.timeout(10000)}).then(function(r){ return r.json(); })
        .then(function(j){ return (j && j.ok && j.siteKey) ? String(j.siteKey) : ''; })
        .catch(function(){ keyP = null; return ''; });
      return keyP;
    }
    function script(){
      if (window.turnstile) return Promise.resolve();
      if (!scriptP) scriptP = new Promise(function(resolve, reject){
        var s = document.createElement('script');
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        s.async = true;
        var timer = setTimeout(function(){ s.onerror(); }, 15000);
        s.onload = function(){ clearTimeout(timer); resolve(); };
        s.onerror = function(){ clearTimeout(timer); s.remove(); scriptP = null; reject(new Error('人机验证组件加载失败，请检查网络后重试')); };
        document.head.appendChild(s);
      });
      return scriptP;
    }
    function make(boxId){
      var wid = null, waiters = [], generation = 0;
      function flush(ok, val){ var w = waiters; waiters = []; w.forEach(function(f){ ok ? f[0](val) : f[1](val); }); }
      // 取一个可用 token：需要时渲染组件并等验证完成；后端没配公钥时返回 ''
      function token(){
        return siteKey().then(function(k){
          if (!k) return '';
          return script().then(function(){
            return new Promise(function(resolve, reject){
              var timer = setTimeout(function(){ reject(new Error('人机验证超时，请完成验证后再点一次')); }, 120000);
              var done = function(t){ clearTimeout(timer); resolve(t); };
              var fail = function(e){ clearTimeout(timer); reject(e || new Error('人机验证未通过，请再点一次')); };
              if (wid === null) {
                var box = document.getElementById(boxId);
                if (!box) { fail(new Error('人机验证组件加载失败，请刷新页面重试')); return; }
                box.style.display = '';
                try {
                  var epoch = ++generation;
                  wid = turnstile.render(box, {
                    sitekey: k, action: 'parse', theme: ['paper','rossi'].includes(document.documentElement.dataset.skin) ? 'light' : 'dark', language: 'zh-cn',
                    callback: function(t){ if (epoch === generation) flush(true, t); },
                    'error-callback': function(){ if (epoch === generation) flush(false, new Error('人机验证出错，请再点一次')); return true; },
                    'expired-callback': function(){ if (epoch === generation) flush(false, new Error('人机验证已过期，请重试')); },
                    'timeout-callback': function(){ if (epoch === generation) flush(false, new Error('人机验证已超时，请重试')); }
                  });
                } catch (e) { fail(new Error('人机验证组件加载失败，请刷新页面重试')); return; }
              } else {
                var cur = '';
                try { cur = turnstile.getResponse(wid) || ''; } catch (e) {}
                if (cur) { done(cur); return; }
              }
              waiters.push([done, fail]);
            });
          });
        });
      }
      // token 只能用一次：请求发出后重置，下次会重新验证（通常无感自动完成）
      function remove(){
        generation++;
        waiters = [];
        if (wid === null) return;
        try { turnstile.remove(wid); } catch (e) {}
        wid = null;
        document.getElementById(boxId).style.display = 'none';
      }
      return { token: token, remove: remove };
    }
    return { siteKey: siteKey, script: script, make: make };
  })();

  var JxTsParse = JxTs.make('tsParseWidget');
  // 只预热公钥和脚本，不提前渲染验证组件或提交链接。
  function warmVerification(){
    JxTs.siteKey().then(function(key){ if(key) return JxTs.script(); }).catch(function(){});
  }
  document.getElementById('urlInput').addEventListener('focus', warmVerification, { once: true });
  document.getElementById('pasteBtn').addEventListener('pointerdown', warmVerification, { once: true });

  $('pasteBtn').onclick = function(){
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(function(t){ urlInput.value = t.trim(); globalThis.JxParseFetch?.edited?.(); })
        .catch(function(){ showError('无法读取剪贴板，请手动长按粘贴。'); });
    } else { showError('当前浏览器不支持一键粘贴，请手动长按粘贴。'); }
  };
  parseBtn.addEventListener('click', clearMedia);
  $('clearBtn').onclick = function(){ clearMedia(); urlInput.value=''; globalThis.JxParseFetch?.edited?.(); hideError(); result.style.display='none'; };

  function dlProxy(url, filename){
    return '/api/dl?url=' + encodeURIComponent(url) + '&filename=' + encodeURIComponent(filename);
  }

  // —— 下载核心：手机直连 TikTok（住宅 IP 不会被拦），多地址依次尝试 ——
  // 第1层：fetch + Web Share（一键分享保存，最顺滑）
  // 失败则高亮预览视频，引导长按保存（iOS 系统级能力，一定可用）
  var probeVersion = 0, probesActive = new Set();
  // 探测只用于选择下载方式。每个候选地址都按实际响应重新限量。
  var mediaVersion = 0, cancelRead = null, checkingSize = false;
  var selectedVideo;
  function changeMedia(key){
    mediaVersion++;
    if (checkingSize) { checkingSize = false; resetParseBtn(); }
    if (cancelRead) { cancelRead(); resetParseBtn(); }
    if (!key || key !== selectedVideo) window.JxVideoSave?.reset?.();
    selectedVideo = key;
    __hkHideBtn();
    hideDlProg();
    return mediaVersion;
  }
  function clearMedia(){
    changeMedia();
    probeVersion++;
    for (var ctrl of probesActive) ctrl.abort();
    probesActive.clear();
    _probeCache = {};
  }
  window.addEventListener('pagehide', clearMedia);

  async function fetchBlobProgress(url, onProgress, fetchOpts, videoOptions){
    if (typeof AbortController === 'undefined') return null;
    var controller = new AbortController();
    if (videoOptions && window.JxVideoSave?.readVideo) {
      var cancel = cancelRead = function(){ controller.abort(); };
      try { return await window.JxVideoSave.readVideo(url, controller.signal, onProgress, {...videoOptions,grouped:true}); }
      finally { if (cancelRead === cancel) cancelRead = null; }
    }
    var reader, res, timer, complete = false;
    function stop(){
      if (controller.signal.aborted) return;
      if (!complete) {
        try { (reader || res?.body)?.cancel()?.catch(function(){}); } catch(e){}
      }
      controller.abort();
    }
    function arm(){
      clearTimeout(timer);
      timer = setTimeout(stop, 45000);
    }
    cancelRead = stop;
    try {
      arm();
      res = await fetch(url, Object.assign({}, fetchOpts, {signal:controller.signal}));
      if (controller.signal.aborted) throw new Error('下载超时');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (res.status !== 200 || res.headers.has('Content-Range')) throw new Error('只收到了部分文件，请重试');
      var encoding = res.headers.get('Content-Encoding');
      var length = encoding && encoding !== 'identity' ? null : res.headers.get('Content-Length');
      var total = Number(length);
      if (length !== null && !(total > 0)) throw new Error('文件长度无效');
      var ctype = res.headers.get('Content-Type') || 'video/mp4';
      if (/json|html|text\//i.test(ctype)) throw new Error('返回的不是媒体文件');
      // 无流式接口时无法限制 blob() 的实际大小，交回原站下载链接。
      if (total > BIG_DL || !res.body?.getReader) return null;
      reader = res.body.getReader();
      var chunks = [], received = 0, nextPaint = 0;
      onProgress(0, total);
      for (;;) {
        var part = await reader.read();
        if (controller.signal.aborted) throw new Error('下载超时');
        if (part.done) { complete = true; break; }
        received += part.value.byteLength;
        if (received > BIG_DL) return null;
        if (total && received > total) throw new Error('文件长度不符，请重试');
        chunks.push(part.value);
        if (Date.now() >= nextPaint || received === total) {
          arm();
          nextPaint = Date.now() + 80;
          onProgress(received, total);
        }
      }
      if (total && received !== total) throw new Error('视频下载不完整，请重试');
      return new Blob(chunks, {type:ctype});
    } finally {
      clearTimeout(timer);
      if (cancelRead === stop) cancelRead = null;
      stop();
      reader?.releaseLock();
    }
  }
  // 苹果设备优先显示保存弹窗。组件未加载时保留原有分享和手动保存路径。
  var _pendingFile = null, pendingKey = null;
  function __hkMime(name, t){
    if (/\.m4a$/i.test(name)) return 'audio/mp4';
    if (/\.mp4$/i.test(name)) return 'video/mp4';
    return (t && t !== 'application/octet-stream') ? t : 'video/mp4';
  }
  function __hkLink(file){
    var objUrl = URL.createObjectURL(file);
    var a = document.createElement('a');
    a.href = objUrl; a.download = file.name;
    document.body.appendChild(a); a.click();
    if (/^video\//.test(file.type)) window.JxVideoSave?.report?.('save');
    setTimeout(function(){ document.body.removeChild(a); URL.revokeObjectURL(objUrl); }, 60000);
  }
  function __hkCanShare(file){
    try { return !!(navigator.share && navigator.canShare && navigator.canShare({ files: [file] })); } catch(e){ return false; }
  }
  function __hkShowBtn(file){
    _pendingFile = file;
    var btn = document.getElementById('saveBtn');
    btn.textContent = '下载完成，点这里保存（' + fmtMB(file.size) + '）';
    btn.style.display = 'block';
    btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  function __hkHideBtn(){ pendingKey = _pendingFile = null; var b = document.getElementById('saveBtn'); if (b) b.style.display = 'none'; }
  function __hkSaveFile(file, fromTap){
    if (!fromTap) __hkShowBtn(file);
    function discard(){ if (_pendingFile === file) __hkHideBtn(); }
    if (window.JxVideoSave?.present(file, discard)) return;
    if (__hkCanShare(file)) {
      return navigator.share({ files: [file], title: file.name }).then(function(){
        if (/^video\//.test(file.type)) window.JxVideoSave?.report?.('share');
        discard();
      }).catch(function(e){
        if (_pendingFile !== file || e?.name === 'AbortError') return;
        if (fromTap) __hkLink(file);
      });
    }
    __hkLink(file);
  }
  function __hkSave(blob, filename){
    if (!blob || blob.size < 1024) throw new Error('文件为空或已失效，请重新解析');
    if (/json|html/i.test(blob.type || '')) throw new Error('服务器返回的不是视频，请重新解析');
    __hkSaveFile(new File([blob], filename, { type: __hkMime(filename, blob.type) }), false);
  }
  window.__saveFile = function(){ if (_pendingFile) __hkSaveFile(_pendingFile, true); };
  $('saveBtn').onclick = window.__saveFile;
  function fmtMB(b){ return (b/1048576).toFixed(1) + ' MB'; }
  function drawDlProg(pct, hide){
    var bar = document.getElementById('dlProgBar');
    if (window.JxVideoSave?.progress) window.JxVideoSave.progress(bar, pct, hide);
    else {
      bar.style.width = (pct || 0) + '%';
      if (hide) hide();
    }
  }
  function completeDlProg(){
    document.getElementById('dlProgTxt').textContent = '下载完成 100%';
    drawDlProg(100, hideDlProg);
  }
  function setDlProg(received, total){
    var wrap = document.getElementById('dlProg');
    if(!wrap) return;
    var txt = document.getElementById('dlProgTxt');
    wrap.style.display = 'block';
    if(total > 0){
      var pct = Math.min(99, Math.floor(received / total * 100));
      drawDlProg(pct);
      txt.textContent = '下载中 ' + pct + '%（' + fmtMB(received) + ' / ' + fmtMB(total) + '）';
    }else{
      drawDlProg(null);
      txt.textContent = '下载中，已接收 ' + fmtMB(received) + '…';
    }
  }
  function resetDlProg(){
    var wrap = document.getElementById('dlProg');
    if(!wrap) return;
    drawDlProg(null);
    document.getElementById('dlProgTxt').textContent = '准备下载…';
    wrap.style.display = 'block';
  }
  function hideDlProg(){ var w = document.getElementById('dlProg'); if(w) w.style.display = 'none'; }

  // —— 大文件：先经本站 /api/dl 探测大小（Range: bytes=0-0），大于 BIG_DL 的交给浏览器原生下载 ——
  // 原生下载只用同源 /api/dl（带 attachment）；直连 TikTok CDN 的地址交给 <a> 在 iPhone 上只会打开播放，绝不用。
  // 探测全部失败：退回原来的「直连 → 代理」读进内存的路径；那条也全失败才报错。
  var BIG_DL = 100 * 1048576, HUGE_FILE = 500 * 1048576, PROBE_TIMEOUT = 8000;
  function fmtSize(b){ return b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1048576)) + ' MB'; }
  function probeProxied(href){
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    if (ctrl) probesActive.add(ctrl);
    var timer = setTimeout(function(){ if(ctrl) ctrl.abort(); }, PROBE_TIMEOUT);
    return fetch(href, { headers: { Range: 'bytes=0-0' }, signal: ctrl ? ctrl.signal : undefined }).then(function(res){
      var ct = res.headers.get('Content-Type') || '';
      var size = null;
      var m = /\/(\d+)\s*$/.exec(res.headers.get('Content-Range') || '');
      if(res.status === 206 && m) size = Number(m[1]);
      else if(res.status === 200){ var cl = Number(res.headers.get('Content-Length')); if(cl > 0) size = cl; }
      try { res.body?.cancel()?.catch(function(){}); } catch(e){}
      if(!(res.status === 200 || res.status === 206) || /json|html|text\//i.test(ct)) throw new Error('HTTP ' + res.status);
      return { href: href, etag: res.status === 206 ? res.headers.get('ETag') : null, size: (isFinite(size) && size > 0) ? size : null };
    }).finally(function(){ clearTimeout(timer); probesActive.delete(ctrl); });
  }
  // 依次探测各候选地址的代理链接，返回第一个能用的 { href, size }；全部失败返回 null
  function probeCandidates(url, filename, altUrls){
    var list = [];
    [url].concat(altUrls || []).forEach(function(u){
      if(u && /^https?:/i.test(u) && list.indexOf(u) < 0) list.push(u);
    });
    var i = 0, generation = probeVersion;
    function next(){
      if(generation !== probeVersion || i >= list.length) return Promise.resolve(null);
      var href = dlProxy(list[i++], filename);
      return probeProxied(href).catch(function(){ return next(); });
    }
    return next();
  }
  function showSize(size){
    if(size === null || size === undefined){ $('sizeLine').style.display = 'none'; $('sizeNote').style.display = 'none'; return; }
    var huge = size > HUGE_FILE;
    $('sizeVal').textContent = '约 ' + fmtSize(size);
    $('sizeLine').className = 'sizeline' + (huge ? ' is-warn' : '');
    $('sizeLine').style.display = 'block';
    if(huge){
      $('sizeNote').textContent = '这个文件异常大（约 ' + fmtSize(size) + '），下载会很慢、很占流量。可以等一分钟后重新解析一次再试。';
      $('sizeNote').style.display = 'block';
    } else $('sizeNote').style.display = 'none';
  }
  function nativeDownload(href, filename){
    var a = document.createElement('a');
    a.href = href; a.download = filename; a.rel = 'noopener';
    document.body.appendChild(a); a.click();
    setTimeout(function(){ document.body.removeChild(a); }, 2000);
    $('dlSent').style.display = 'block';
    $('iosHint').style.display = 'none';
  }
  var _probeCache = {};
  function probeOnce(url, filename, altUrls, verifiedSize, etag){
    var key = JSON.stringify([url, filename, altUrls]);
    if(Number.isSafeInteger(verifiedSize) && verifiedSize > 0){
      _probeCache[key] = Promise.resolve({href: dlProxy(url, filename), size: verifiedSize, etag:etag});
    }
    if(!_probeCache[key]) _probeCache[key] = probeCandidates(url, filename, altUrls);
    return _probeCache[key];
  }
  // 视频下载入口：大小未知限量读取，大文件使用同源代理原生下载；小文件 → 原来的内存路径；探测全失败 → 原来的内存路径
  function smartDownload(url, filename, altUrls, trigger){
    var key = JSON.stringify([url, filename, altUrls]);
    if (_pendingFile && pendingKey === key) return window.__saveFile();
    var version = changeMedia(key);
    hideError();
    $('dlSent').style.display = 'none';
    checkingSize = true;
    setParseBtn('正在检查文件大小…', true);
    // 探测只用于选路，不让串行的候选探测挡住下载。
    var timeout;
    var wait = new Promise(function(resolve){ timeout = setTimeout(function(){resolve(null);}, 350); });
    Promise.race([probeOnce(url, filename, altUrls), wait]).finally(function(){clearTimeout(timeout);}).then(function(p){
      if (version !== mediaVersion) return;
      checkingSize = false;
      resetParseBtn();
      if(p) showSize(p.size);
      if(p && p.size === null && window.JxVideoSave?.start(p.href, filename, {trigger})) return;
      if(p && p.size > BIG_DL && window.JxVideoSave?.large?.(p.href,filename))return;
      if(p && (p.size === null || p.size > BIG_DL)){ window.JxVideoSave?.report?.('native'); nativeDownload(p.href, filename); return; }
      downloadFile(url, filename, altUrls, p);
    }, function(){ if (version !== mediaVersion) return; checkingSize = false; resetParseBtn(); downloadFile(url, filename, altUrls); });
  }

  function downloadFile(url, filename, altUrls, probe){
    // 每个地址先手机直连；直连失败（跨域 / Failed to fetch / 4xx）再走本站 /api/dl 代理，然后才换下一个地址
    var urls = [];
    [url].concat(altUrls || []).forEach(function(u){
      if (!u || urls.some(function(x){ return x.src === u; })) return;
      urls.push({ src: u, href: u, via: '直连' });
      if (/^https?:/i.test(u)) urls.push({ src: u, href: dlProxy(u, filename), via: '代理' });
    });
    // 备用源胜出或大视频可分段时，优先使用实际探测通过的代理地址。
    var key = JSON.stringify([url, filename, altUrls]);
    if (_pendingFile && pendingKey === key) return window.__saveFile();
    if (probe && (probe.href !== dlProxy(url, filename) || (probe.etag && probe.size >= 12 * 1048576))) {
      var winner = urls.findIndex(function(item){ return item.href === probe.href; });
      if (winner > 0) urls.unshift(urls.splice(winner, 1)[0]);
    }
    var taskStarted=Date.now();
    var idx = 0;
    var version = changeMedia(key);
    setParseBtn('正在准备下载…', true);

    function tryNext(){
      if(idx >= urls.length){
        window.JxVideoSave?.taskResult?.('failed',taskStarted);
        resetParseBtn();
        // 全部直连失败：显示每个地址的具体错误，方便排查
        var preview = $('preview');
        if(preview){
          preview.scrollIntoView({ behavior: 'smooth', block: 'center' });
          preview.style.boxShadow = '0 0 0 3px var(--jx-accent)';
          setTimeout(function(){ if (version === mediaVersion) preview.style.boxShadow = 'none'; }, 3000);
        }
        showError('一键下载失败，各地址错误如下：\n' + errLog.join('\n') +
          '\n\n请长按上方视频 → 保存到照片，即可保存无水印视频到相册。');
        return;
      }
      var c = urls[idx++];
      var u = c.href;
      var shortUrl = c.via + ' ' + (c.src.length > 60 ? c.src.substring(0, 60) + '...' : c.src);
      resetDlProg();
      var hint = probe && probe.href === u ? probe : {};
      fetchBlobProgress(u, setDlProg, c.via === '直连' ? { referrerPolicy: 'no-referrer' } : {}, /\.mp4$/i.test(filename) ? hint : null).then(function(blob){
        if (version !== mediaVersion) return;
        if (!blob) {
          hideDlProg(); resetParseBtn();
          if (!/^https?:/i.test(c.src)) throw new Error('下载地址无效');
          if(!window.JxVideoSave?.large?.(dlProxy(c.src, filename),filename)) nativeDownload(dlProxy(c.src, filename), filename);
          return;
        }
        if (!blob || blob.size < 1024 || /json|html|text\//i.test(blob.type || '')) throw new Error('返回的不是视频');
        resetParseBtn();
        pendingKey = key;
        __hkSave(blob, filename);
        completeDlProg();
        window.JxVideoSave?.taskResult?.('ready',taskStarted);
      }).catch(function(e){
        if (version !== mediaVersion) return;
        hideDlProg();
        errLog.push('地址' + idx + ' (' + shortUrl + '): ' + (e.message || '网络错误'));
        tryNext(); // 这个地址不行，试下一个
      });
    }
    var errLog = [];
    tryNext();
  }

  function setParseBtn(t, disabled){
    parseBtn.textContent = t;
    parseBtn.disabled = !!disabled;
  }
  function resetParseBtn(){
    parseBtn.textContent = '开始解析';
    parseBtn.disabled = false;
  }

  function tikwmFromBrowser(link, signal){
    return fetch('https://www.tikwm.com/api/?hd=1&url=' + encodeURIComponent(link), { signal, referrerPolicy: 'no-referrer' })
      .then(function(r){ return r.json(); })
      .then(function(t){
        if(!t || t.code !== 0 || !t.data) throw new Error('tikwm ' + (t && t.code));
        var d = normalizeMedia(t.data, true);
        if(!d.images || !d.images.length){
          if(!d.play && d.hdplay) { d.play = d.hdplay; d.play_alts = d.play_alts.filter(url => url !== d.play); delete d.hdplay; }
          if(!d.play) throw new Error('no play');
          delete d._verifiedSize; // 浏览器兜底没有本站探测结果
        }
        d._source = 'tikwm-browser';
        return d;
      });
  }

  function fileName(base, ext){ return 'tiktok_' + base + '.' + ext; }

  parseBtn.onclick = function(){
    var url = urlInput.value.trim();
    hideError();
    if(!url){ showError('请先粘贴 TikTok 分享链接。'); return; }
    if(!/https:\/\/(?:[a-z0-9-]+\.)*tiktokv?\.com(?:[/?#]|$)/i.test(url)){
      showError('链接看起来不像 TikTok 分享链接，请检查后重试。');
      return;
    }
    if (parseBtn.disabled) return;
    const op = globalThis.JxParseFetch?.begin?.(url);
    if (op === null) return;
    setParseBtn('人机验证中…', true);
    JxTsParse.token().then(function(tsToken){
    if (op && !op.current()) { resetParseBtn(); JxTsParse.remove(); return; }
    loading.style.display = 'block';
    result.style.display = 'none';
    setParseBtn('解析中…', true);

    var apiUrl = API + encodeURIComponent(url);
    var headers = jxParseHeaders();
    if (tsToken) headers['X-Turnstile-Token'] = tsToken;
    const attempt = quotaSync.begin();
    var reusedParse = false;
    return (op ? op.fetch : fetch)(apiUrl, { signal: attempt.signal, headers: headers })
      .then(function(r){ reusedParse = !!(r.headers.get('X-Jx-Reuse') || r.headers.get('X-Jx-Refreshed'));
        return r.text().then(function(t){
          var j;
          try { j = JSON.parse(t); }
          catch(e){ throw new Error('服务器返回异常，可能是网络被拦截，请稍后重试'); }
          if (op && !op.current()) return;
          if(!op?.renewing && (j.code !== 0 || !j.data) && j.client_fallback === 'tikwm' && j.url){
            // 服务端那边 TikWM 额度用完了：用浏览器（用户自己的 IP）直接调一次 TikWM
            return tikwmFromBrowser(j.url, attempt.signal).catch(function(){ throw new Error(j.msg || '解析失败'); })
              .then(function(data){
                return fetch('/api/parse-quota', { method: 'POST', signal: attempt.signal, headers: { 'X-Parse-Receipt': j.receipt || '' } })
                  .then(async function(response){
                    const quota = await response.json();
                    attempt.received(response, typeof quota?.ok === 'boolean');
                    return quota;
                  })
                  .then(function(quota){
                    if (!quota.ok) throw new Error(quota.error || '解析额度确认失败');
                    return data;
                  });
              });
          }
          attempt.received(r, Number.isInteger(j.code) && (j.code !== 0 || j.data));
          if(j.code !== 0 || !j.data){ throw new Error(j.msg || '解析失败'); }
          return j.data;
        });
      })
      .then(function(data){
        loading.style.display = 'none';
        resetParseBtn();
        if (op && !op.current()) return;
        renderResult(data);
        try { if (window.JiexiHistory) window.JiexiHistory.add({ url: url, title: data.title, cover: data.cover || data.origin_cover }); } catch(e){}
        window.showOriginalWork(url, data);
        // 解析成功，本站计数 +1
        try {
          var el = $('parseCount');
          var n = parseInt(el.textContent, 10);
          if (!reusedParse && !isNaN(n)) el.textContent = n + 1;
        } catch(e){}
      })
      .catch(function(e){
        loading.style.display = 'none';
        showError('解析失败：' + (e.message || '网络错误') + '\n请确认链接有效，或稍后重试。');
      }).finally(function(){ attempt.finish(); JxTsParse.remove(); });
    }, function(e){
      JxTsParse.remove();
      showError(String((e && e.message) || '人机验证未完成，请再点一次'));
    }).finally(function(){ op?.finish(); });
  };
  // The initial /api/parse-quota response also supplies the public count.
  function renderResult(d){
    clearMedia();
    var generation = probeVersion;
    result.style.display = 'block';
    $('preview').style.boxShadow = 'none';
    $('vTitle').textContent = d.title || 'TikTok 视频';
    var author = (d.author && d.author.nickname) ? d.author.nickname : '';
    var dur = d.duration ? ' · ' + d.duration + 's' : '';
    $('vAuthor').textContent = (author ? '@' + author : '') + dur;

    var isImagePost = d.images && d.images.length > 0;
    $('videoBtns').style.display = isImagePost ? 'none' : 'block';
    $('imgGrid').style.display = isImagePost ? 'grid' : 'none';
    $('preview').style.display = isImagePost ? 'none' : 'block';
    $('iosHint').style.display = 'block';
    $('sizeLine').style.display = 'none';
    $('sizeNote').style.display = 'none';
    $('dlSent').style.display = 'none';

    if(isImagePost){
      var grid = $('imgGrid'); grid.innerHTML = '';
      d.images.forEach(function(src, i){
        var div = document.createElement('div');
        div.className = 'img-item';
        var img = document.createElement('img');
        img.src = src; img.loading = 'lazy'; img.alt = '图片 ' + (i+1);
        img.referrerPolicy = 'no-referrer';
        var btn = document.createElement('button');
        btn.textContent = '下载';
        btn.onclick = function(){ downloadFile(src, fileName(d.id + '_' + (i+1), 'jpg')); };
        div.appendChild(img); div.appendChild(btn);
        grid.appendChild(div);
      });
    } else {
      var preview = $('preview');
      preview.src = d.play;
      preview.poster = d.cover || d.origin_cover || '';
      $('dlBtn').onclick = function(){ smartDownload(d.play, fileName(d.id, 'mp4'), d.play_alts, this); };
      // 优先复用本站验证过的大小，缺失时再探测。
      probeOnce(d.play, fileName(d.id, 'mp4'), d.play_alts, d._verifiedSize, d._verifiedETag).then(function(p){ if(generation === probeVersion && p && result.style.display !== 'none'){ showSize(p.size); if(p.size === null || p.size > BIG_DL) $('iosHint').style.display = 'none'; } }, function(){});
      if(d.hdplay){
        $('dlHdBtn').style.display = 'block';
        $('dlHdBtn').onclick = function(){ smartDownload(d.hdplay, fileName(d.id + '_hd', 'mp4'), null, this); };
      } else { $('dlHdBtn').style.display = 'none'; }
      $('coverBtn').onclick = function(){
        downloadFile(d.origin_cover || d.cover, fileName(d.id + '_cover', 'jpg'));
      };
      $('musicBtn').onclick = function(){
        if(d.music) downloadFile(d.music, fileName(d.id + '_music', 'mp3'));
        else showError('该视频没有可下载的音乐。');
      };
    }
    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

})();

// 每日解析配额显示
const quotaSync = (() => {
  const count = document.getElementById('quotaCount');
  const note = document.getElementById('quotaNote');
  const dayMs = 86400000, offset = 8 * 3600000;
  const day = (now = Date.now()) => Math.floor((now + offset) / dayMs);
  let quotaRefresh = 0, active, snapshot, lastAttempt, midnight;
  let failed = false, settlementUnknown = false;

  function render() {
    const today = snapshot?.day === day();
    count.textContent = today ? String(snapshot.remaining) : '-';
    note.textContent = (today ? '' : '今日额度未知。') + (failed ? '额度可能未同步。' : '') +
      (settlementUnknown ? '此前解析结算未确认，次数仅为快照。' : '');
  }

  function valid(data) {
    if (data?.ok === true && data.unlimited === true) {
      return data.limit === null && data.remaining === null && Number.isSafeInteger(data.used) && data.used >= 0;
    }
    if (data?.ok !== true) return false;
    const { limit, used, remaining } = data;
    return Number.isSafeInteger(limit) && limit > 0 &&
      Number.isSafeInteger(used) && used >= 0 && used <= limit &&
      Number.isSafeInteger(remaining) && remaining === limit - used;
  }

  async function refresh(afterParse = false) {
    const now = Date.now(), today = day(now);
    // 恢复事件可合并。解析结束或跨日必须越过之前发出的查询。
    if (!afterParse && lastAttempt !== undefined && day(lastAttempt) === today) {
      const age = now - lastAttempt;
      // BFCache 可能暂停超时计时器，恢复时不再等待已过期的在途请求。
      const windowMs = active || failed || settlementUnknown ? 30000 : 60000;
      if (age >= 0 && age < windowMs) return;
    }
    const current = ++quotaRefresh;
    lastAttempt = now;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    const timer = setTimeout(() => controller.abort(), 12000);
    render();
    try {
      const response = await fetch(current === 1 ? '/api/parse-quota?stats=1' : '/api/parse-quota', {
        method: 'GET', cache: 'no-store', signal: controller.signal
      });
      const data = response.ok && await response.json();
      if (current !== quotaRefresh || today !== day()) return;
      if (!controller.signal.aborted && Number.isSafeInteger(data?.parseCount)) {
        document.getElementById('parseCount').textContent = data.parseCount;
      }
      failed = controller.signal.aborted || !valid(data);
      if (!failed) snapshot = { day: today, remaining: data.unlimited === true ? '∞' : data.remaining };
    } catch {
      if (current === quotaRefresh && today === day()) failed = true;
    } finally {
      clearTimeout(timer);
      if (current === quotaRefresh) {
        active = undefined;
        render();
        if (today !== day()) resume();
      }
    }
  }

  function resume() {
    clearTimeout(midnight);
    if (document.hidden) return;
    midnight = setTimeout(resume, dayMs - (Date.now() + offset) % dayMs);
    refresh();
  }

  // 短链与 RapidAPI、双域 TikWM、网页抓取及各通道探测合计约 160 秒，另留浏览器兜底和核销时间。
  const parseTimeoutMs = 55000;

  // 仅在本地校验和人机验证通过后创建。读完响应体之前，结算结果仍未知。
  function begin(controller = new AbortController()) {
    const timer = setTimeout(() => controller.abort(), parseTimeoutMs);
    let unknown = true;
    return {
      signal: controller.signal,
      received(response, recognized) {
        unknown = !recognized || response.status === 408 || response.status >= 500;
      },
      finish() {
        clearTimeout(timer);
        // GET 只能确认当时的余额，不能追认较早请求的最终结算。
        if (unknown || controller.signal.aborted) settlementUnknown = true;
        refresh(true);
      }
    };
  }

  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pageshow', resume);
  resume();
  return { begin };
})();
