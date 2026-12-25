/* ===== 历史解析（localStorage，各站独立 key；只存 原链接/标题/封面/时间） ===== */
(function(){
/* JIEXI_HISTORY_CORE_BEGIN */
var JiexiHistoryCore = (function(){
  var MAX = 50;
  var STOP = '"<>' + "'" + '，。！？；、（）【】「」《》“”‘’';
  function noCtl(s){ for (var i = 0; i < s.length; i++) { if (s.charCodeAt(i) <= 32) return false; } return true; }
  function isHttp(u){ return typeof u === 'string' && u.length <= 2048 && /^https?:[/][/][^/]/i.test(u) && noCtl(u); }
  function oneLine(s, n){
    s = String(s == null ? '' : s); var o = '';
    for (var i = 0; i < s.length && o.length < n + 1; i++) { var c = s.charCodeAt(i); o += (c < 32 || c === 127) ? ' ' : s.charAt(i); }
    o = o.replace(/ +/g, ' ').replace(/^ | $/g, '');
    return o.length > n ? o.slice(0, n) + '…' : o;
  }
  function firstUrl(text){
    var s = String(text == null ? '' : text);
    var m = /https?:[/][/]/i.exec(s);
    if (!m) return '';
    var j = m.index;
    while (j < s.length && s.charCodeAt(j) > 32 && STOP.indexOf(s.charAt(j)) < 0) j++;
    var u = s.slice(m.index, j);
    while (u.length && '.,;!?)'.indexOf(u.charAt(u.length - 1)) >= 0) u = u.slice(0, -1);
    return isHttp(u) ? u : '';
  }
  function esc(s){
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  /* 只留白名单字段：url / title / cover / time，别的（cookie、直链、token）一律丢掉。
     strict（读 localStorage 时）：字段类型不对或链接不是 http(s) 就整条跳过；
     宽松（新解析写入时）：从分享文案里取第一个 http(s) 链接，标题转成字符串。
     封面不是 http(s)（javascript: / data: 等）只丢封面，不丢记录。 */
  function clean(e, strict){
    if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
    var url, title, cover = e.cover, t = e.time;
    if (strict) {
      if (typeof e.url !== 'string' || !isHttp(e.url)) return null;
      if (e.title != null && typeof e.title !== 'string') return null;
      if (cover != null && typeof cover !== 'string') return null;
      if (t != null && typeof t !== 'number') return null;
      url = e.url; title = e.title;
    } else {
      url = firstUrl(typeof e.url === 'string' ? e.url : '');
      title = (typeof e.title === 'string' || typeof e.title === 'number') ? e.title : '';
      t = Number(t);
    }
    if (!url) return null;
    return { url: url, title: oneLine(title, 120), cover: isHttp(cover) ? cover : '', time: (t > 0 && isFinite(t)) ? Math.floor(t) : 0 };
  }
  function probe(ls){
    try { if (!ls) return null; var k = '__jxh_probe__'; ls.setItem(k, '1'); ls.removeItem(k); return ls; } catch (e) { return null; }
  }
  function load(ls, key){
    if (!ls) return [];
    var raw; try { raw = ls.getItem(key); } catch (e) { return []; }
    if (!raw || typeof raw !== 'string') return [];
    var arr; try { arr = JSON.parse(raw); } catch (e) { return []; }
    if (!Array.isArray(arr)) return [];
    var out = [], seen = {};
    for (var i = 0; i < arr.length && out.length < MAX; i++) {
      var c = null; try { c = clean(arr[i], true); } catch (e) { c = null; }
      if (c && !seen['u' + c.url]) { seen['u' + c.url] = 1; out.push(c); }
    }
    return out;
  }
  function save(ls, key, list){
    if (!ls) return false;
    try { ls.setItem(key, JSON.stringify(list.slice(0, MAX))); return true; }
    catch (e) {
      /* 空间满了就砍一半再试一次 */
      try { ls.setItem(key, JSON.stringify(list.slice(0, Math.floor(MAX / 2)))); return true; } catch (e2) { return false; }
    }
  }
  function add(list, entry, now){
    var c = clean({ url: entry && entry.url, title: entry && entry.title, cover: entry && entry.cover, time: now || Date.now() });
    if (!c) return list.slice(0, MAX);
    var out = [c];
    for (var i = 0; i < list.length && out.length < MAX; i++) { if (list[i].url !== c.url) out.push(list[i]); }
    return out;
  }
  function remove(list, url){
    var out = [];
    for (var i = 0; i < list.length; i++) { if (list[i].url !== url) out.push(list[i]); }
    return out;
  }
  function pad(n){ return (n < 10 ? '0' : '') + n; }
  function fmtTime(t, now){
    if (!t) return '';
    now = now || Date.now();
    var d = now - t;
    if (d >= 0 && d < 60000) return '刚刚';
    if (d >= 0 && d < 3600000) return Math.floor(d / 60000) + ' 分钟前';
    var a = new Date(t), b = new Date(now);
    var hm = pad(a.getHours()) + ':' + pad(a.getMinutes());
    if (a.toDateString() === b.toDateString()) return '今天 ' + hm;
    var md = pad(a.getMonth() + 1) + '-' + pad(a.getDate());
    return (a.getFullYear() === b.getFullYear() ? md : a.getFullYear() + '-' + md) + ' ' + hm;
  }
  function renderItems(list, now){
    var h = '';
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      h += '<li class="jxh-item">' +
        '<div class="jxh-cover">' + (e.cover ? '<img src="' + esc(e.cover) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '') + '</div>' +
        '<div class="jxh-main">' +
          '<div class="jxh-title">' + esc(e.title || '（无标题）') + '</div>' +
          '<div class="jxh-url">' + esc(e.url) + '</div>' +
          '<div class="jxh-meta">' + esc(fmtTime(e.time, now)) + '</div>' +
          '<div class="jxh-acts">' +
            '<button type="button" class="jxh-re" data-act="reparse" data-i="' + i + '">重新解析</button>' +
            '<a href="' + esc(e.url) + '" target="_blank" rel="noopener noreferrer" data-act="open" data-i="' + i + '">打开原链接</a>' +
            '<button type="button" data-act="copy" data-i="' + i + '">复制链接</button>' +
            '<button type="button" class="jxh-del" data-act="del" data-i="' + i + '">删除</button>' +
          '</div>' +
        '</div>' +
      '</li>';
    }
    return h;
  }
  return { MAX: MAX, isHttp: isHttp, firstUrl: firstUrl, esc: esc, clean: clean, probe: probe, load: load, save: save, add: add, remove: remove, fmtTime: fmtTime, renderItems: renderItems };
})();
/* JIEXI_HISTORY_CORE_END */
window.showOriginalWork = function (source, data) {
  var box = document.getElementById('result');
  var old = box.querySelector('.original-work');
  if (old) old.remove();
  var url = JiexiHistoryCore.firstUrl(source);
  if (!url) return;
  var row = document.createElement('p');
  row.className = 'original-work';
  var link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = '查看原作品';
  row.appendChild(link);

  box.appendChild(row);
};

  var CFG = {"key": "jiexi_history_tiktok_v1", "input": "urlInput", "btn": "parseBtn"};
  var C = JiexiHistoryCore;
  var ls = null; try { ls = C.probe(window.localStorage); } catch (e) { ls = null; }
  var list = C.load(ls, CFG.key);
  var root = document.getElementById('jxHist');
  if (!root) { window.JiexiHistory = { add: function(){}, list: function(){ return list.slice(); } }; return; }
  var $j = function(id){ return document.getElementById(id); };
  var toggle = $j('jxhToggle'), body = $j('jxhBody'), ul = $j('jxhList'), empty = $j('jxhEmpty'), clearBtn = $j('jxhClear'), msg = $j('jxhMsg');
  var OPEN_KEY = CFG.key + '_open';
  var open = false; try { open = !!ls && ls.getItem(OPEN_KEY) === '1'; } catch (e) {}
  var msgTimer = null, armTimer = null;
  if (!ls) $j('jxhWarn').hidden = false;

  function say(t){ msg.textContent = t; clearTimeout(msgTimer); msgTimer = setTimeout(function(){ msg.textContent = ''; }, 2200); }
  function setOpen(v){
    open = v; body.hidden = !v; root.classList.toggle('open', v); toggle.setAttribute('aria-expanded', v ? 'true' : 'false');
    try { if (ls) ls.setItem(OPEN_KEY, v ? '1' : '0'); } catch (e) {}
  }
  function disarm(){ clearTimeout(armTimer); clearBtn.classList.remove('armed'); clearBtn.textContent = '清空历史'; }
  function render(){
    $j('jxhCount').textContent = String(list.length);
    ul.innerHTML = C.renderItems(list, Date.now());
    empty.hidden = list.length > 0;
    clearBtn.hidden = list.length === 0;
    disarm();
  }
  function persist(){ if (ls && !C.save(ls, CFG.key, list)) say('本地存储已满，历史没能保存'); }
  function copy(text){
    function fallback(){
      var ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', '');
      ta.style.position = 'fixed'; ta.style.top = '-1000px'; document.body.appendChild(ta); ta.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
      ta.remove(); say(ok ? '链接已复制' : '复制失败，请长按链接手动复制');
    }
    try {
      if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(function(){ say('链接已复制'); }, fallback); return; }
    } catch (e) {}
    fallback();
  }
  function reparse(url){
    var inp = $j(CFG.input), btn = $j(CFG.btn);
    if (!inp || !btn) return;
    inp.value = url;
    try { inp.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    try { inp.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    say('已填入原链接，正在重新解析…');
    btn.click();
  }
  toggle.addEventListener('click', function(){ setOpen(!open); });
  clearBtn.addEventListener('click', function(){
    if (!clearBtn.classList.contains('armed')) {
      clearBtn.classList.add('armed'); clearBtn.textContent = '再点一次确认清空';
      clearTimeout(armTimer); armTimer = setTimeout(disarm, 3000); return;
    }
    list = []; persist(); render(); say('历史已清空');
  });
  ul.addEventListener('click', function(ev){
    var t = ev.target;
    while (t && t !== ul && !(t.getAttribute && t.getAttribute('data-act'))) t = t.parentNode;
    if (!t || t === ul) return;
    var e = list[+t.getAttribute('data-i')];
    if (!e) return;
    var act = t.getAttribute('data-act');
    if (act === 'open') return; /* 交给 <a target=_blank> */
    ev.preventDefault();
    if (act === 'reparse') reparse(e.url);
    else if (act === 'copy') copy(e.url);
    else if (act === 'del') { list = C.remove(list, e.url); persist(); render(); say('已删除 1 条'); }
  });
  /* 封面加载失败（过期 / 防盗链）就隐藏，露出占位图标 */
  ul.addEventListener('error', function(ev){ var t = ev.target; if (t && t.tagName === 'IMG') t.style.display = 'none'; }, true);

  window.JiexiHistory = {
    add: function(entry){
      try { list = C.add(list, entry || {}, Date.now()); persist(); render(); } catch (e) {}
    },
    list: function(){ return list.slice(); }
  };
  render(); setOpen(open);
})();

// 预填：总入口 alljiexi 跳过来时带 #url=<分享文字>（也兼容 ?url=），只填进输入框，不自动解析，人机验证照常由用户完成
(function () {
  try {
    var h = location.hash.replace(/^#/, ''), v = '';
    if (/(^|&)url=/.test(h)) v = new URLSearchParams(h).get('url') || '';
    if (!v && location.search) v = new URLSearchParams(location.search).get('url') || '';
    if (!v) return;
    v = String(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, 2000);
    var el = document.getElementById('urlInput');
    if (el && !el.value.trim()) {
      el.value = v;
      try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
      try { el.focus({ preventScroll: true }); } catch (e) {}
    }
    if (history.replaceState) history.replaceState(null, '', location.pathname);
  } catch (e) {}
})();
