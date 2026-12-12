/* ══════════════ 静读 · 前端 ══════════════ */
'use strict';

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const H = document.documentElement;
/* 顶栏实际高度。界面缩放调大后顶栏会变高，定位不能写死。 */
const topPad = () => (document.getElementById('topbar').offsetHeight || 56) + 14;

/* ── 默认排版 ── */
const DEF = {
  fs: 20, lh: 1.8, ps: 1, padL: 22, padR: 22,
  weight: 400, track: 0, align: 'left',
  font: 'sans', theme: 'paper', bg: '', fg: '',
  ui: 1, imgw: 80, overlap: 2
};

const PRESETS = {
  comfort: { fs: 20, lh: 1.8, ps: 1, weight: 400, track: 0, padL: 22, padR: 22 },
  large: { fs: 28, lh: 1.9, ps: 1.1, weight: 400, track: 0.01, padL: 16, padR: 16 },
  xl: { fs: 38, lh: 2.0, ps: 1.2, weight: 500, track: 0.02, padL: 10, padR: 10 },
  xxl: { fs: 52, lh: 2.15, ps: 1.3, weight: 500, track: 0.03, padL: 5, padR: 5 },
  reset: { ...DEF }
};

const FONTS = [
  ['sans', '黑体 / 苹方', '-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","PingFang SC","Noto Sans SC","Microsoft YaHei",system-ui,sans-serif', 'PingFang SC'],
  ['yahei', '微软雅黑', '"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif', 'Microsoft YaHei'],
  ['song', '宋体 / 明体', 'Charter,"Iowan Old Style","Sitka Text",Georgia,"Songti SC","STSong","Noto Serif SC","SimSun",serif', 'Songti SC'],
  ['kai', '楷体', 'Charter,"Iowan Old Style",Georgia,"Kaiti SC","STKaiti","KaiTi",serif', 'Kaiti SC']
];

const UNIT = {
  fs: v => v + ' px', lh: v => (+v).toFixed(2), ps: v => (+v).toFixed(1) + ' 字',
  padL: v => (+v).toFixed(1) + '%', padR: v => (+v).toFixed(1) + '%',
  weight: v => ({ 300: '细', 400: '常规', 500: '中', 600: '半粗', 700: '粗' }[v] || v),
  track: v => (+v).toFixed(2) + ' 字',
  ui: v => Math.round(v * 100) + '%', imgw: v => v + '%', overlap: v => v + ' 行'
};

/* ── 状态 ── */
let S = { ...DEF };
let book = null, notes = [], tombstones = [], loadedSet = new Set(), firstCh = 0, lastCh = -1;
/* 繁转简开关。转换是逐字一一对应、长度不变的，所以划线位置和搜索偏移都不受影响。 */
let simpMode = false;
const sq = (join) => simpMode ? (join || '?') + 's=1' : '';
let loading = false, pendingSel = null, activeNoteId = null, srcMap = {};
let chapterLoadEpoch = 0;
// sessionStorage belongs to one browser tab; shared progress is only a fallback
// for a book this tab has never opened. Keep an in-memory fallback if storage is blocked.
const tabReadingPositions = new Map();
let readerNavigation = 0, readerPositionEpoch = 0, readerRestoring = false;
let closeBookCleanupT = 0, openBookAnimT = 0, lastClosedBookId = '';
try { history.scrollRestoration = 'manual'; } catch {}

// 全局异常自愈边界：防止偶发网络中断或第三方扩展异常导致恢复锁死在半途状态
window.addEventListener('unhandledrejection', ev => {
  const msg = String(ev?.reason?.message || ev?.reason || '');
  if (/AbortError|ResizeObserver/i.test(msg)) ev.preventDefault?.();
});
window.addEventListener('error', () => {
  if (loading) setTimeout(() => { loading = false; }, 800);
});
function readTabProgress(bid) {
  let p = tabReadingPositions.get(bid);
  if (!p) { try { p = JSON.parse(sessionStorage.getItem('jingdu.reading.'+bid) || 'null'); } catch {} }
  if (!p || !['ch','off','cr'].every(k=>Number.isSafeInteger(p[k]) && p[k]>=0)) return null;
  return {ch:p.ch,off:p.off,cr:p.cr,simp:!!p.simp};
}
function storeTabProgress(bid, p) {
  const value = {ch:p.ch||0,off:p.off||0,cr:p.cr||0,simp:!!p.simp};
  tabReadingPositions.set(bid,value);
  try { sessionStorage.setItem('jingdu.reading.'+bid,JSON.stringify(value)); } catch {}
}
function rememberTabProgress(anchor) {
  if (!book || readerRestoring || H.dataset.view !== 'reader') return;
  const a = anchor || currentAnchor(); if (!a) return;
  storeTabProgress(book.id,{...a,simp:simpMode,cr:chapterRevisions.get(a.ch) ?? book.contentRevision ?? 0});
}
let libraryCache = [];

/* ══════════════ 通用 ══════════════ */
/* ── 连不上服务时要明说 ──
   以前所有请求失败都被静默吞掉，服务一停，页面就变成"点什么都没反应但也不报错"，
   人只会以为是自己点错了。 */
let offline = false, pingTimer = null;

function setOffline(on) {
  if (offline === on) return;
  offline = on;
  const bar = $('#offlineBar');
  if (bar) bar.hidden = !on;
  H.dataset.offline = on ? '1' : '0';
  if (on && bar) setTimeout(() => H.style.setProperty('--offh', bar.offsetHeight + 'px'), 60);
  else if (!on) {
    if (book) setTimeout(reloadFailedChapters, 100);
    setTimeout(persistNotes, 0);
    if (progressDirty) setTimeout(() => retryPendingProgress(), 50);
  }
  clearInterval(pingTimer);
  if (on) {
    pingTimer = setInterval(async () => {
      try {
        const r = await fetch('/api/ping', { cache: 'no-store' });
        if (r.ok) { setOffline(false); toast('服务回来了'); }
      } catch { }
    }, 4000);
  }
}

/* 顺带给请求加个超时：服务半死不活时，fetch 可能永远不回来，页面就卡住了 */
async function fetchT(u, opt = {}, ms = 20000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(u, { ...opt, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

const api = async (u, opt) => {
  let r;
  try {
    r = await fetchT(u, opt);
  } catch (e) {
    setOffline(true);
    throw new Error('连不上静读服务');
  }
  setOffline(false);
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) { const error = new Error(j.error || ('HTTP ' + r.status)); error.status = r.status; throw error; }
  return j;
};
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

/* ── 繁简统一折叠 + 多词拆分（供书库、目录、本书笔记筛选共用） ── */
let t2sMap = null;
function loadT2SMap() {
  api('/api/t2s-map').then(d => {
    if (!d || !d.t || !d.s || d.t.length !== d.s.length) return;
    const m = new Map();
    for (let i = 0; i < d.t.length; i++) m.set(d.t[i], d.s[i]);
    t2sMap = m;
    if ($('#libSearch')?.value.trim()) renderLibrary();
    if (!$('#drawerNotes')?.hidden && $('#noteFilter')?.value.trim()) renderNotes();
    if (!$('#drawerToc')?.hidden && $('#tocFilter')?.value.trim()) renderToc(false);
  }).catch(() => {});
}
function toSimpFold(s) {
  const str = String(s || '');
  if (!t2sMap || !str) return str.toLowerCase();
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    out += t2sMap.get(ch) || ch;
  }
  return out.toLowerCase();
}
function parseSearchTerms(q) {
  const re = /"([^"]+)"|“([^”]+)”|([^\s"“”]+)/g;
  const out = [], seen = new Set();
  let m;
  while ((m = re.exec((q || '').trim()))) {
    const tok = (m[1] || m[2] || m[3] || '').trim();
    if (!tok) continue;
    const k = toSimpFold(tok);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= 8) break;
  }
  return out;
}
function foldMatch(text, query) {
  const terms = parseSearchTerms(query);
  if (!terms.length) return true;
  const hay = toSimpFold(text);
  return terms.every(t => hay.includes(t));
}
function markTerms(text, terms) {
  if (!text) return '';
  if (!terms || !terms.length) return esc(text);
  const uniq = [...new Set(terms.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!uniq.length) return esc(text);
  const re = new RegExp(uniq.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  let out = '', last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out += esc(text.slice(last, m.index));
    out += '<em>' + esc(m[0]) + '</em>';
    last = m.index + m[0].length;
    if (!m[0].length) re.lastIndex++;
  }
  return out + esc(text.slice(last));
}
/* 等一帧再量尺寸。标签页在后台时 rAF 不会触发，所以加一道超时兜底，
   否则"后台打开一本书"会永远卡在等待里。 */
const nextFrame = () => new Promise(res => {
  let done = false;
  const go = () => { if (!done) { done = true; res(); } };
  requestAnimationFrame(go);
  setTimeout(go, 80);
});

let toastT;
function toast(msg, ms = 1900) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => el.hidden = true, ms);
}
let modalPageNav = null;
function closeModal() { $('#modal').hidden = true; modalPageNav = null; }
function modal(title, html) {
  modalPageNav = null;
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  $('#modal').hidden = false;
}
$('#modalClose').onclick = closeModal;
$('#modal').onclick = e => { if (e.target.id === 'modal') closeModal(); };

const IS_TOUCH = matchMedia('(hover:none)').matches;
/* 让 CSS 和 JS 用同一个判断源，免得两边各判一次、口径还不一样 */
if (IS_TOUCH) H.dataset.touch = '1';

async function copyText(t) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(t);
      return true;
    }
  } catch { }
  /* 手机走局域网是明文 http，iOS Safari 里 navigator.clipboard 根本不存在，
     只能退回 execCommand；而 iOS 要求先用 Range 选中 contentEditable 才认账。 */
  try {
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.contentEditable = 'true';
    ta.readOnly = false;
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
    document.body.appendChild(ta);
    const rg = document.createRange();
    rg.selectNodeContents(ta);
    const sel = getSelection();
    sel.removeAllRanges(); sel.addRange(rg);
    ta.setSelectionRange(0, 999999);
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) return true;
  } catch { }
  // 实在写不进剪贴板，就把文字摊开让人长按自己复制，别假装成功
  modal('手动复制', '<p class="muted" style="margin-top:0">这台设备不让网页直接写剪贴板，长按选中下面的文字复制即可。</p>'
    + '<textarea readonly style="width:100%;min-height:12em;font-size:16px;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:.7em;line-height:1.7"></textarea>');
  const box = $('#modalBody textarea');
  box.value = t; box.focus(); box.setSelectionRange(0, 999999);
  return false;
}

/* ══════════════ 排版设置 ══════════════ */
function applySettings() {
  const r = H.style;
  r.setProperty('--fs', S.fs + 'px');
  r.setProperty('--lh', S.lh);
  r.setProperty('--ps', S.ps);
  r.setProperty('--padL', S.padL);
  r.setProperty('--padR', S.padR);
  r.setProperty('--weight', S.weight);
  r.setProperty('--track', S.track + 'em');
  r.setProperty('--align', S.align);
  r.setProperty('--ui', S.ui);
  r.setProperty('--imgw', S.imgw);
  const f = FONTS.find(x => x[0] === S.font) || FONTS[0];
  r.setProperty('--font', f[2]);

  S.theme = (S.theme === 'black' || S.theme === 'night') ? 'black' : 'paper';
  S.bg = '';
  S.fg = '';
  H.dataset.theme = S.theme;
  r.removeProperty('--bg');
  r.removeProperty('--fg');
  $('#fsRead').textContent = S.fs;
  syncPanel();
}

/* 排版撤销：调乱了能退回上一步，不用把整套恢复默认再重调 */
let typeHistory = [];
let lastPush = 0;
function pushType() {
  const now = Date.now();
  if (now - lastPush < 700 && typeHistory.length) return;   // 连续拖滑杆算一步
  lastPush = now;
  typeHistory.push(JSON.stringify(S));
  if (typeHistory.length > 30) typeHistory.shift();
  const b = $('#btnUndoType');
  if (b) b.disabled = false;
}
function undoType() {
  const prev = typeHistory.pop();
  if (!prev) return;
  queueRestore();
  Object.assign(S, JSON.parse(prev));
  applySettings();
  saveSettings();
  queueRestore();
  const b = $('#btnUndoType');
  if (b) b.disabled = !typeHistory.length;
  toast('已退回上一步排版');
}

function set(k, v) {
  if (S[k] === v) return;
  pushType();
  queueRestore();
  S[k] = v;
  applySettings();
  saveSettings();
  if (['fs', 'lh', 'ps', 'padL', 'padR', 'track'].includes(k)) queueRestore();
}

/* 改排版会让内容重排 → 保持视线所在的那一句不动 */
let keepAnchor = null;
function queueRestore() {
  if (!book) return;
  if (!keepAnchor) keepAnchor = currentAnchor();
  clearTimeout(queueRestore._t);
  queueRestore._t = setTimeout(() => {
    if (keepAnchor) { scrollToOffset(keepAnchor.ch, keepAnchor.off); keepAnchor = null; }
  }, 60);
}

function syncPanel() {
  $$('.ctl[data-k]').forEach(c => {
    const k = c.dataset.k, inp = $('input', c), out = $('output', c);
    if (!inp) return;
    if (document.activeElement !== inp) inp.value = S[k];
    if (out) out.textContent = (UNIT[k] || (x => x))(S[k]);
  });
  segOn('#segAlign', S.align);
  $$('#themeRow button').forEach(b => b.classList.toggle('on', b.dataset.theme === S.theme));
  $('#fontSel').value = S.font;
}
function segOn(sel, v) { $$(sel + ' button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); }

function initPanel() {
  $$('.ctl[data-k]').forEach(c => {
    const k = c.dataset.k, inp = $('input', c);
    if (!inp) return;
    inp.addEventListener('input', () => set(k, +inp.value));
  });
  $$('.fsbtn').forEach(b => b.onclick = () => bumpFont(+b.dataset.step));
  $$('.preset[data-preset]').forEach(b => b.onclick = () => {
    pushType();
    queueRestore();
    Object.assign(S, PRESETS[b.dataset.preset]);
    applySettings(); saveSettings(); queueRestore();
  });
  $('#btnUndoType').onclick = undoType;
  $$('#segAlign button').forEach(b => b.onclick = () => set('align', b.dataset.v));
  $$('#themeRow button').forEach(b => b.onclick = () => set('theme', b.dataset.theme));
  const padL = $('.ctl[data-k="padL"] input'), padR = $('.ctl[data-k="padR"] input');
  padL.addEventListener('input', () => { if ($('#lockPad').checked) set('padR', +padL.value); });
  padR.addEventListener('input', () => { if ($('#lockPad').checked) set('padL', +padR.value); });

  const sel = $('#fontSel');
  FONTS.forEach(f => {
    // 触屏 iOS 设备不展示 Windows 专属的「微软雅黑」重复项
    if (IS_TOUCH && f[0] === 'yahei') return;
    const o = document.createElement('option');
    o.value = f[0];
    const ok = IS_TOUCH ? true : (document.fonts && document.fonts.check ? document.fonts.check('16px "' + f[3] + '"') : true);
    o.textContent = f[1] + (ok ? '' : '（未安装）');
    o.style.fontFamily = f[2];
    sel.appendChild(o);
  });
  sel.onchange = () => set('font', sel.value);
  $('#btnShortcuts').onclick = showShortcuts;
}
function bumpFont(d) {
  set('fs', Math.min(96, Math.max(14, S.fs + d)));
}

function showShortcuts() {
  modal('快捷键', `<table>
  <tr><td><kbd>空格</kbd><kbd>PageDown</kbd></td><td>下翻一屏（带重叠行，不丢行）</td></tr>
  <tr><td><kbd>Shift+空格</kbd><kbd>PageUp</kbd></td><td>上翻一屏</td></tr>
  <tr><td><kbd>←</kbd> <kbd>→</kbd></td><td>上一章 / 下一章</td></tr>
  <tr><td><kbd>Ctrl</kbd>+<kbd>F</kbd> 或 <kbd>F</kbd></td><td>全书搜索</td></tr>
  <tr><td><kbd>T</kbd></td><td>目录</td></tr>
  <tr><td><kbd>N</kbd></td><td>笔记</td></tr>
  <tr><td><kbd>S</kbd> 或 <kbd>A</kbd></td><td>排版面板</td></tr>
  <tr><td><kbd>+</kbd> <kbd>−</kbd></td><td>字号增减（其余间距等比跟随）</td></tr>
  <tr><td><kbd>P</kbd></td><td>对照 PDF 原页（只在 PDF 书里有）</td></tr>
  <tr><td><kbd>B</kbd></td><td>在当前位置加／取消书签（书签列在目录面板顶部）</td></tr>
  <tr><td><kbd>Esc</kbd></td><td>关面板 / 回书库</td></tr>
  <tr><td colspan="2" style="padding-top:1em;color:var(--muted)">选中文字后会跳出小工具条：五色划线、批注、复制、引用复制（自动带书名章节）、搜本书。文字不设任何复制限制。</td></tr>
  </table>`);
}

/* ══════════════ 文本偏移 ⇄ DOM ══════════════ */
function textNodes(root) {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const out = []; let n;
  while ((n = w.nextNode())) out.push(n);
  return out;
}
/* 把 (节点, 偏移) 换算成该章纯文本里的字符位置。
   用 Range 求长度，和服务端算搜索索引的口径完全一致。 */
function absOffset(root, container, offset) {
  const r = document.createRange();
  r.selectNodeContents(root);
  try { r.setEnd(container, offset); } catch { return 0; }
  return r.toString().length;
}
function pointAt(root, off) {
  let acc = 0;
  const nodes = textNodes(root);
  for (const n of nodes) {
    const L = n.nodeValue.length;
    if (off < acc + L) return { node: n, offset: off - acc };
    acc += L;
  }
  const last = nodes[nodes.length - 1];
  return last ? { node: last, offset: last.nodeValue.length } : null;
}

/* 量出某个字符位置在屏幕上的矩形。

   不能直接对该位置建 Range 就完事：偏移常常正好落在段落之间的换行符上，
   那种空白在渲染时被折叠掉，Range 量出来是 0×0，会让"回到上次位置"退化成"回到本章开头"。
   所以从该位置往后找第一个真正有形状的字符。 */
function rectAtOffset(art, off) {
  const nodes = textNodes(art);
  let acc = 0, idx = 0;
  for (; idx < nodes.length; idx++) {
    const L = nodes[idx].nodeValue.length;
    if (off < acc + L) break;
    acc += L;
  }
  for (let i = idx; i < nodes.length && i < idx + 80; i++) {
    const n = nodes[i];
    const L = n.nodeValue.length;
    let start = (i === idx) ? Math.max(0, off - acc) : 0;
    while (start < L && /\s/.test(n.nodeValue[start])) start++;   // 跳过折叠空白
    if (start >= L) continue;
    const r = document.createRange();
    const cpLen = (n.nodeValue.codePointAt(start) || 0) > 0xffff ? 2 : 1;
    try { r.setStart(n, start); r.setEnd(n, Math.min(L, start + cpLen)); } catch { continue; }
    const rect = r.getClientRects()[0];
    if (rect && rect.height) return rect;
  }
  return null;
}

/* ══════════════ 章节渲染 ══════════════ */
const doc = $('#doc');
const artOf = ch => doc.querySelector('article.chap[data-ch="' + ch + '"]');

const CHAP_FAIL = '<p class="muted">（连不上静读服务，这一节没能读出来）</p>';

/* 保留视口附近和相邻章节。远处正文可随时从原章节重载，不保留离屏 DOM。
   选文、编辑和面板操作期间不回收，避免破坏 Range 或编辑目标。 */
function trimChapters() {
  if (!book || loading || readerRestoring || H.dataset.view !== 'reader' ||
      paragraphEditMode || anyPanelOpen() || pendingSel || activeNoteId) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const arts = $$('article.chap', doc);
  const anchor = arts.find(a => a.getBoundingClientRect().bottom > topPad() + 4);
  if (!anchor) return;
  const ch = +anchor.dataset.ch, top = anchor.getBoundingClientRect().top;
  // 连续区间只从两端缩短；可见章节和前后各一章始终保留。
  while (arts.length > 1) {
    const a = arts[0];
    if (+a.dataset.ch >= ch - 1 || a.getBoundingClientRect().bottom >= -innerHeight * 2 || a.querySelector('.tts-reading')) break;
    loadedSet.delete(+a.dataset.ch); chapterRevisions.delete(+a.dataset.ch);
    a.remove(); arts.shift();
  }
  while (arts.length > 1) {
    const a = arts[arts.length - 1];
    if (+a.dataset.ch <= ch + 1 || a.getBoundingClientRect().top <= innerHeight * 3 || a.querySelector('.tts-reading')) break;
    loadedSet.delete(+a.dataset.ch); chapterRevisions.delete(+a.dataset.ch);
    a.remove(); arts.pop();
  }
  firstCh = +arts[0].dataset.ch;
  lastCh = +arts[arts.length - 1].dataset.ch;
  $('#endnote').hidden = lastCh < book.spine.length - 1;
  // 使用实际屏幕坐标差，也兼容浏览器已自动补偿滚动锚点的情况；同步更新 lastY 防止被误判为向上滚而弹出顶栏。
  const delta = anchor.getBoundingClientRect().top - top;
  if (Math.abs(delta) > 0.5) {
    window.scrollBy(0, delta);
    lastY = window.scrollY;
  }
}
const scheduleChapterTrim = debounce(trimChapters, 180);

async function fetchChapter(ch) {
  const bid = book.id;
  const epoch = chapterLoadEpoch;
  try {
    const r = await fetchT('/api/book/' + encodeURIComponent(bid) + '/chapter/' + ch + sq());
    setOffline(false);
    if (r.ok && book?.id === bid && epoch === chapterLoadEpoch) chapterRevisions.set(ch, +(r.headers.get('X-Jingdu-Revision') || 0));
    return r.ok ? await r.text() : '<p class="muted">（这一节读不出来）</p>';
  } catch {
    setOffline(true);
    return CHAP_FAIL;
  }
}

/* 服务回来以后，把断线期间没读出来的章节补上——
   否则它们会一直停在错误提示上，除非你正好离开再回来。 */
async function reloadFailedChapters() {
  const bid = book?.id;
  const epoch = chapterLoadEpoch;
  if (!bid) return;
  for (const a of $$('#doc article.chap[data-failed]')) {
    const ch = +a.dataset.ch;
    const html = await fetchChapter(ch);
    if (!book || book.id !== bid || epoch !== chapterLoadEpoch || !a.isConnected) return;
    if (html === CHAP_FAIL) return;
    const h0 = document.documentElement.scrollHeight;
    const y0 = window.scrollY;
    a.innerHTML = html;
    delete a.dataset.failed;
    bindArticle(a, ch);
    applyHighlights(a);
    // 内容从"一行提示"变回整章，下面的东西会被顶走，这里补回滚动位置
    if (a.offsetTop < y0) window.scrollTo(0, y0 + (document.documentElement.scrollHeight - h0));
  }
}

function makeArticle(ch, html) {
  const a = document.createElement('article');
  a.className = 'chap';
  a.dataset.ch = ch;
  a.innerHTML = html;
  if (html === CHAP_FAIL) a.dataset.failed = '1';
  bindArticle(a, ch);
  return a;
}

function bindArticle(a, ch) {
  // 书内互链：脚注、尾注、"见第 X 章"
  a.querySelectorAll('a[data-x]').forEach(el => {
    el.addEventListener('click', async ev => {
      ev.preventDefault();
      const raw = el.dataset.x || '';
      const i = raw.indexOf('#');
      const file = i < 0 ? raw : raw.slice(0, i);
      const anchor = i < 0 ? '' : raw.slice(i + 1);
      const t = file ? srcMap[file] : ch;
      if (t === undefined) return toast('这个链接指向的位置不在书里');
      if (anchor && (el.querySelector('sup') || /fn-ref|noteref|footnote/i.test(el.getAttribute('role') || el.className || '')) && await showFootnote(t, anchor)) return;
      pushBack();
      jumpTo(t, anchor);
    });
  });
  /* md 正文里指向本地文件的链接（笔记之间互相引用最常见）。
     直接放出去点了就是 404，所以点的时候现问服务端：
     这个文件已经在书库里就跳过去，没导过就说清它在哪、能不能导。 */
  a.querySelectorAll('a.filelink[data-path]').forEach(el => {
    el.addEventListener('click', async ev => {
      ev.preventDefault();
      const p = el.dataset.path || '';
      const 短 = p.length > 60 ? '…' + p.slice(-58) : p;
      let r;
      try { r = await api('/api/resolve?path=' + encodeURIComponent(p)); }
      catch { return toast('查不到这个链接指向哪', 3000); }
      if (r.local === false) return toast('本地文件链接只能在那台电脑上打开', 3500);
      if (!r.exists) return toast('这个文件不在了：' + 短, 4000);
      if (r.id) { pushBack(); return openBook(r.id, true); }
      if (r.importable) return offerImport(p, 短);
      toast('这是个静读读不了的文件：' + 短, 4000);
    });
  });
  // 同一章内的锚点（排除已绑定书内跨章跳转 data-x 的链接，避免手机端重复入栈与跳错章）
  a.querySelectorAll('a[href^="#"]:not([data-x])').forEach(el => {
    el.addEventListener('click', ev => {
      ev.preventDefault();
      pushBack();
      jumpTo(ch, el.getAttribute('href').slice(1));
    });
  });
}

/* 链接指向的文件还没导入书库：与其干瞪眼，不如就地问一句要不要导。
   导完自动翻开那本，读者不用回书库自己找。 */
function offerImport(path, 短) {
  modal('这篇还没导入静读', `
    <p style="margin-top:0">链接指向的是这个文件：</p>
    <pre style="white-space:pre-wrap;word-break:break-all;background:var(--bg);padding:.7em;border-radius:8px;font-size:.85em">${esc(path)}</pre>
    <p class="muted" style="font-size:.9em">导进来之后，以后再点这个链接就直接翻开了。</p>
    <div style="text-align:right;margin-top:1em">
      <button class="btn tiny" id="flImport">导入并打开</button>
    </div>`);
  $('#flImport').onclick = async () => {
    $('#modal').hidden = true;
    toast('正在导入…');
    try {
      const job = await api('/api/import', {
        method: 'POST', body: JSON.stringify({ paths: [path], skip_existing: false })
      });
      for (let i = 0; i < 600; i++) {
        const j = await api('/api/job/' + job.id);
        if (j.finished) {
          const first = (j.results || []).find(r => r.ok);
          if (!first) return toast('没能导进来：' + ((j.results[0] || {}).error || '未知原因'), 5000);
          await loadLibrary();
          pushBack();
          return openBook(first.id, true);
        }
        await new Promise(r => setTimeout(r, 400));
      }
      toast('导入超时了，去书库看看', 4000);
    } catch (e) { toast('导入失败：' + e.message, 4000); }
  };
}

/* ── 跳转栈（隐藏屏幕浮动返回/前进胶囊，保持阅读面洁净无遮挡） ── */
let backStack = [];
function updateBackBtn() {
  const b1 = $('#btnBackJump'), b2 = $('#btnForwardJump');
  if (b1) b1.hidden = true;
  if (b2) b2.hidden = true;
}
function pushBack() {
  if (!book) return;
  const a = currentAnchor();
  if (!a) return;
  a.bid = book.id;                     // 记下是哪本书，跨书跳转才回得来
  const last = backStack[backStack.length - 1];
  if (last && last.bid === a.bid && last.ch === a.ch && Math.abs(last.off - a.off) < 200) return;
  forwardStack = [];
  backStack.push(a);
  if (backStack.length > 60) backStack.shift();
  updateBackBtn();
}
async function popBack() {
  const here = currentAnchor();
  if (backStack.length && here && book) forwardStack.push({ ...here, bid: book.id });
  const a = backStack.pop();
  updateBackBtn();
  if (!a) return;
  // 跨书返回：openBook 会清空返回栈（从书库进新书时本该如此），
  // 所以先把剩下的历史存起来，开完书再放回去。
  if (a.bid && (!book || book.id !== a.bid)) {
    const keep = backStack.slice();
    let opened = false;
    try { opened = (await openBook(a.bid, true)) !== false; } catch { return toast('那本书不在书库里了', 3000); }
    if (!opened) return;
    backStack = keep;
    updateBackBtn();
  }
  goto(a.ch, a.off);
}

async function jumpTo(ch, anchor) {
  await goto(ch, 0);
  if (!anchor) return;
  await nextFrame();
  const art = artOf(ch);
  let el = null;
  try { el = art && art.querySelector('#' + CSS.escape(anchor)); } catch { }
  if (!el) return;
  window.scrollBy(0, el.getBoundingClientRect().top - topPad() - 24);
  const host = el.closest('p,li,blockquote,td,h1,h2,h3,h4,h5,h6') || el;
  host.classList.add('anchor-flash');
  setTimeout(() => host.classList.remove('anchor-flash'), 1600);
  markProgressDirty();
  saveProgress();
}

async function renderFrom(ch) {
  const epoch = ++chapterLoadEpoch;
  loading = true;
  doc.innerHTML = '';
  loadedSet.clear();
  firstCh = lastCh = ch;
  try {
    const html = await fetchChapter(ch);
    if (epoch !== chapterLoadEpoch || !book) return;
    const a = makeArticle(ch, html);
    doc.appendChild(a);
    loadedSet.add(ch);
    applyHighlights(a);
    $('#endnote').hidden = !(ch >= book.spine.length - 1);
    updateTocCurrent(ch);
  } finally {
    if (epoch === chapterLoadEpoch) loading = false;
  }
}

async function appendNext() {
  if (loading || !book || lastCh >= book.spine.length - 1) return;
  loading = true;
  const ch = lastCh + 1;
  const epoch = chapterLoadEpoch;
  try {
    const html = await fetchChapter(ch);
    if (epoch !== chapterLoadEpoch || !book) return;
    const a = makeArticle(ch, html);
    doc.appendChild(a);
    lastCh = ch; loadedSet.add(ch);
    applyHighlights(a);
    if (ch >= book.spine.length - 1) $('#endnote').hidden = false;
  } finally { if (epoch === chapterLoadEpoch) { loading = false; scheduleChapterTrim(); } }
}

let prependGuard = false;
async function prependPrev() {
  if (loading || prependGuard || !book || firstCh <= 0) return;
  loading = true; prependGuard = true;
  const ch = firstCh - 1;
  const epoch = chapterLoadEpoch;
  try {
    const html = await fetchChapter(ch);
    if (epoch !== chapterLoadEpoch || !book) return;
    const a = makeArticle(ch, html);
    const anchor = doc.firstElementChild;
    const top = anchor ? anchor.getBoundingClientRect().top : 0;
    doc.insertBefore(a, doc.firstChild);
    firstCh = ch; loadedSet.add(ch);
    applyHighlights(a);
    if (anchor) {
      window.scrollBy(0, anchor.getBoundingClientRect().top - top);
      lastY = window.scrollY;
    }
  } finally {
    if (epoch === chapterLoadEpoch) loading = false;
    scheduleChapterTrim();
    setTimeout(() => { prependGuard = false; }, 300);
  }
}

async function goto(ch, off = 0, flashLen = 0) {
  const posEpoch = ++readerPositionEpoch;
  if (!loadedSet.has(ch)) await renderFrom(ch);
  if (posEpoch !== readerPositionEpoch || !book) return;
  await nextFrame();
  if (posEpoch !== readerPositionEpoch || !book) return;
  scrollToOffset(ch, off);
  if (flashLen) flashRange(ch, off, off + flashLen);
  markProgressDirty();
  saveProgress();
}

function scrollToOffset(ch, off) {
  const a = artOf(ch);
  if (!a) return;
  const toTop = () => window.scrollTo(0, Math.max(0, a.offsetTop - topPad() - 12));
  if (!off) return toTop();
  const rect = rectAtOffset(a, off);
  if (!rect) return toTop();
  const targetPad = Math.max(topPad() + 32, Math.round(window.innerHeight * 0.28));
  window.scrollBy(0, rect.top - targetPad);
}

function clearFlashMarks() {
  $$('mark.flash', doc).forEach(m => {
    const parent = m.parentNode;
    if (!parent) return;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    m.remove();
    parent.normalize();
  });
}

function flashRange(ch, s, e) {
  clearFlashMarks();
  const a = artOf(ch); if (!a) return;
  const marks = wrapRange(a, s, e, 'flash', '');
  setTimeout(() => marks.forEach(m => {
    const parent = m.parentNode;
    if (!parent) return;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    m.remove(); parent.normalize();
  }), 3200);
}

/* ══════════════ 划线渲染 ══════════════ */
function wrapRange(root, s, e, cls, id) {
  const nodes = textNodes(root);
  const targets = [];
  let acc = 0;
  for (const n of nodes) {
    const L = n.nodeValue.length, a = acc, b = acc + L;
    acc = b;
    if (b <= s) continue;
    if (a >= e) break;
    targets.push({ node: n, from: Math.max(0, s - a), to: Math.min(L, e - a) });
  }
  const made = [];
  for (const t of targets) {
    if (t.to <= t.from) continue;
    let node = t.node;
    if (t.to < node.nodeValue.length) node.splitText(t.to);
    if (t.from > 0) node = node.splitText(t.from);
    const m = document.createElement('mark');
    m.className = (cls === 'flash' ? 'flash' : 'hl ' + cls);
    if (id) m.dataset.id = id;
    node.parentNode.insertBefore(m, node);
    m.appendChild(node);
    made.push(m);
  }
  return made;
}

/* 在整章文本里找 needle，取离 near 最近的那一处。 */
function findNearest(hay, needle, near) {
  if (!needle) return -1;
  let best = -1, bd = Infinity, i = hay.indexOf(needle);
  while (i >= 0) {
    const d = Math.abs(i - near);
    if (d < bd) { bd = d; best = i; }
    if (bd === 0) break;
    i = hay.indexOf(needle, i + 1);
  }
  return best;
}

let reanchored = 0;

/* 繁简转换只动汉字：标点、数字、英文、空格一个都不变，而且逐字对应、长度不变。
   所以「长度一致 + 所有非汉字位置完全相同」＝ 同一段文字换了个字体，位置仍然有效。

   ⚠ 不能只看 simpMode 这个开关。它只覆盖了「存的是繁体、页面显简体」一个方向；
   反过来在简体模式下划的线存的是简体，等你关掉「简」按钮，simpMode 已经是 false，
   字面对不上就被判成失效——一关按钮，这本书的划线会整片变成「原文已变动」。 */
const CJK_CP_RE = /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]/u;
function sameButForHan(a, b) {
  if (a.length !== b.length) return false;
  const ca = [...a], cb = [...b];
  if (ca.length !== cb.length) return false;
  for (let i = 0; i < ca.length; i++) {
    if (ca[i] === cb[i]) continue;
    if (!CJK_CP_RE.test(ca[i]) || !CJK_CP_RE.test(cb[i])) return false;
  }
  return true;
}

/* 划线只存字符位置，书一换新版（精校 v2、重新导入）位置就全错。
   所以渲染前先拿存下来的原文校一遍：对得上直接用；对不上就在本章里
   找回最近的一处；实在找不到就标成"失效"——宁可显示失效，也绝不悄悄画错地方。 */
function applyHighlights(art) {
  const ch = +art.dataset.ch;
  const txt = art.textContent;
  const list = notes.filter(n => n.ch === ch);
  let moved = 0;

  for (const n of list) {
    // A replaced quote must not attach to an identical sentence elsewhere.
    if (n.edit_stale) { n.stale = true; continue; }
    if (!n.text) { n.stale = false; continue; }
    if (txt.slice(n.start, n.end) === n.text) { n.stale = false; continue; }
    // 繁简切换过：字面不同但只差在汉字上，位置仍然是对的（两个方向都算）
    if (book && book.trad && sameButForHan(txt.slice(n.start, n.end), n.text)) { n.stale = false; continue; }
    let idx = findNearest(txt, n.text, n.start);
    let needle = n.text;
    if (idx < 0) {
      /* 2026-08-02 之前存下的跨段落划线，原文是用 Selection.toString() 取的，
         段落之间比 textContent 多几个换行，照原样找必然找不到。
         把多余的空行压掉再找一次，顺手把 text 修正成正确口径。 */
      const alt = n.text.replace(/\n{2,}/g, '\n');
      if (alt !== n.text) {
        idx = findNearest(txt, alt, n.start);
        if (idx >= 0) needle = alt;
      }
    }
    if (idx >= 0) {
      n.start = idx; n.end = idx + needle.length; n.text = needle;
      n.mt = Date.now(); n.stale = false; moved++;
    } else {
      n.stale = true;
    }
  }

  // 书签也参与上面的重新定位（书换新版后它同样会漂），但不在正文里画出来
  for (const n of list.filter(x => !x.stale && !x.mark).sort((a, b) => b.start - a.start)) {
    wrapRange(art, n.start, n.end, n.color + (n.note ? ' note' : ''), n.id);
  }

  if (moved) {
    reanchored += moved;
    touchNotes();
    clearTimeout(applyHighlights._t);
    applyHighlights._t = setTimeout(() => {
      if (reanchored) toast('这本书的内容有变动，' + reanchored + ' 条划线已自动重新定位', 4000);
      reanchored = 0;
    }, 600);
  }
}
function repaintChapter(ch) {
  const a = artOf(ch); if (!a) return;
  a.querySelectorAll('mark.hl').forEach(m => {
    const p = m.parentNode;
    while (m.firstChild) p.insertBefore(m.firstChild, m);
    m.remove();
  });
  a.normalize();
  applyHighlights(a);
}

/* ══════════════ 选择工具条 ══════════════ */
function clearSelTool() { $('#selTool').hidden = true; pendingSel = null; }

/* 某个节点落在哪一章里（不在正文里就返回 null） */
const art0 = n => {
  const el = !n ? null : (n.nodeType === 1 ? n : n.parentElement);
  return el ? el.closest('article.chap') : null;
};

const isMobileReaderContext = () =>
  (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) || window.innerWidth <= 760;

/* 精准判定选区所属的正文段落（兼容电脑端三击整段选中时浏览器将 endContainer 落到下一段 offset 0 的行为） */
function resolveSelectionParagraphPid(range, art) {
  if (!range || !art) return { pid: null, multi: false };
  const pids = new Set();
  const w = document.createTreeWalker(art, NodeFilter.SHOW_TEXT, null);
  let n;
  while ((n = w.nextNode())) {
    const len = n.nodeValue.length;
    if (!len) continue;
    let s = 0, e = 0;
    try {
      s = n === range.startContainer ? range.startOffset : (range.comparePoint(n, 0) === 0 ? 0 : len);
      e = n === range.endContainer ? range.endOffset : (range.comparePoint(n, len) === 0 ? len : 0);
    } catch { continue; }
    if (e <= s) continue;
    if (!n.nodeValue.slice(s, e).trim()) continue;
    const host = n.parentElement?.closest('[data-jd-edit]');
    if (!host || !art.contains(host)) return { pid: null, multi: false };
    pids.add(host.dataset.jdEdit);
    if (pids.size > 1) return { pid: null, multi: true };
  }
  if (pids.size === 1) return { pid: [...pids][0], multi: false };
  const para = node => (node?.nodeType === 1 ? node : node?.parentElement)?.closest('[data-jd-edit]');
  const first = para(range.startContainer), last = para(range.endContainer);
  if (first && first === last && art.contains(first)) return { pid: first.dataset.jdEdit, multi: false };
  return { pid: null, multi: false };
}

/* 手指一按到工具条上，浏览器可能顺手把选区清掉（iOS 尤其爱这么干）。
   要是照常走 clearSelTool，pendingSel 就没了，按钮点下去等于没点——
   而且没有任何提示，人只会觉得"这破按钮又失灵了"。 */
let holdingTool = false, holdT;
document.addEventListener('pointerdown', e => {
  if (e.target.closest && e.target.closest('#selTool,#notePop')) {
    holdingTool = true;
    clearTimeout(holdT);
    holdT = setTimeout(() => { holdingTool = false; }, 1500);
  }
}, true);

document.addEventListener('selectionchange', debounce(() => {
  if (H.dataset.view !== 'reader' || paragraphEditorOpen() || shareCardOpen() || paragraphEditMode) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) {
    scheduleChapterTrim();
    if (!$('#notePop').hidden) return;
    if (holdingTool) return;        // 正在按工具条，别把选区状态清掉
    clearSelTool(); return;
  }
  const r = sel.getRangeAt(0);
  const art = art0(r.startContainer);
  if (!art || !doc.contains(art)) { clearSelTool(); return; }
  // 选区拖过了章节分隔线时，下面的 Math.min 会把它截到本章末尾——
  // 偏移基准是"某一章的正文"，跨章没法锚定，截断比划错地方好。
  const text = sel.toString();
  if (!text.trim()) { clearSelTool(); return; }
  const ch = +art.dataset.ch;
  const total = (art.textContent || '').length;
  const start = absOffset(art, r.startContainer, r.startOffset);
  /* ⚠ 结束位置必须也用 Range 量，不能写成 start + text.length。
     `Selection.toString()` 给的是"看起来的样子"——段落之间会按渲染补换行，
     跨 5 段就比 textContent 多出 8 个字符。而偏移基准是 textContent，
     用它的长度推 end 就会越推越偏，存下来的原文也对不上，
     结果是跨段落的划线一律校验失败、findNearest 也找不回来 = 划了等于没划。 */
  const end = Math.min(absOffset(art, r.endContainer, r.endOffset), total);
  if (end <= start) { clearSelTool(); return; }
  pendingSel = {
    ch, start, end,
    text: (art.textContent || '').slice(start, end),   // 与偏移同一口径，锚定才靠得住
    raw: text,                                          // 你眼睛看到的样子，复制时用这个
    page: pageOf(r.startContainer),
    cr: chapterRevisions.get(ch) ?? book.contentRevision ?? 0,
  };
  const selPara = isMobileReaderContext() ? { pid: null, multi: false } : resolveSelectionParagraphPid(r, art);
  pendingSel.pid = selPara.pid;
  pendingSel.multiPara = selPara.multi;
  const editBtn = $('#selEditParagraph');
  if (editBtn) {
    editBtn.hidden = isMobileReaderContext();
    editBtn.disabled = false;
    editBtn.classList.toggle('is-disabled', !pendingSel.pid);
    editBtn.setAttribute('aria-disabled', String(!pendingSel.pid));
    editBtn.title = pendingSel.pid
      ? '替换这一整段正文'
      : (selPara.multi ? '一次只能修改一个段落，请只选中同一段内的文字' : '当前选区不是可独立替换的正文段落');
  }
  showSelTool(r);
}, 90));

function pageOf(node) {
  let el = node.nodeType === 1 ? node : node.parentElement;
  const art = el && el.closest('article.chap');
  if (!art) return '';
  const pgs = [...art.querySelectorAll('.pg')];
  let last = '';
  for (const p of pgs) {
    if (p.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) last = p.dataset.p;
    else break;
  }
  return last;
}

function showSelTool(range) {
  const t = $('#selTool');
  t.hidden = false;
  /* 手机上不跟选区跑，固定在屏幕底部。
     iOS（Safari 和 Chrome 都是 WebKit）在选中文字后会弹系统的「拷贝／搜索」菜单，
     那个菜单关不掉——没有任何 API 能禁用它。它优先占选区上方，上方不够就翻到下方，
     所以"贴着选区放"无论放哪都可能被它压住。挪到屏幕底部就彻底不抢地盘了，
     位置固定也更好按（不用每次去找工具条飞到哪儿了）。 */
  if (IS_TOUCH) {
    t.style.left = ''; t.style.top = '';
    // 底栏会盖住屏幕最下面那几行，选区正好在那一带就往上让一让，别让人看不见自己选了什么
    nextFrame().then(() => {
      if (t.hidden) return;
      const bar = t.getBoundingClientRect();
      const rs = [...range.getClientRects()];
      const last = rs[rs.length - 1];
      if (last && last.bottom > bar.top - 10) {
        window.scrollBy({ top: last.bottom - bar.top + 28, behavior: 'smooth' });
      }
    });
    return;
  }
  const rects = [...range.getClientRects()];
  const w = t.offsetWidth, h = t.offsetHeight;

  /* 落点跟着「你鼠标最后停的地方」走，也就是选区的焦点端：
     正着拖是尾巴，反着拖是开头。
     原来固定用 rects[0]（选区开头），拖选一大段时开头早就滚出屏幕上方了，
     工具条就飞到看不见的地方，非得往回滚才点得到。 */
  const sel = window.getSelection();
  let rect = null;
  if (sel && sel.focusNode && art0(sel.focusNode)) {
    try {
      const fr = document.createRange();
      const fo = sel.focusOffset;
      const len = sel.focusNode.nodeType === 3 ? sel.focusNode.nodeValue.length : 0;
      fr.setStart(sel.focusNode, Math.max(0, Math.min(fo, len) - 1));
      fr.setEnd(sel.focusNode, Math.min(fo, len));
      rect = fr.getClientRects()[0] || null;
    } catch { }
  }
  if (!rect) rect = rects[rects.length - 1] || range.getBoundingClientRect();

  let x = rect.left + window.scrollX + rect.width / 2 - w / 2;
  // 默认摆在落点下方（手不用抬回去）；下面塞不下就翻到上方
  let y = rect.bottom + window.scrollY + 10;
  if (rect.bottom + h + 18 > innerHeight) y = rect.top + window.scrollY - h - 10;
  // 兜底：无论如何都得留在视口里，飘到屏幕外等于没显示
  y = Math.max(window.scrollY + topPad(),
               Math.min(y, window.scrollY + innerHeight - h - 12));
  x = Math.max(8 + window.scrollX, Math.min(x, window.scrollX + innerWidth - w - 8));
  t.style.left = x + 'px'; t.style.top = y + 'px';
}

/* 触屏手势已统一由 mobile-ux.js 处理（轻点中央呼出菜单、轻点上下区翻页、左缘右滑返回） */

$$('#selTool .dot').forEach(b => b.onclick = () => addNote(b.dataset.c, ''));
$$('#selTool button[data-act]').forEach(b => b.onclick = async () => {
  const act = b.dataset.act;
  if (!pendingSel) return;
  // 复制给人看的用 raw（保留段落间的空行），锚定用的 text 是 textContent 口径
  const 原文 = pendingSel.raw || pendingSel.text;
  if (act === 'copy') { if (await copyText(原文)) toast('已复制'); clearSelTool(); }
  else if (act === 'quote') {
    const chT = book.spine[pendingSel.ch] ? book.spine[pendingSel.ch].title : '';
    const loc = pendingSel.page ? `第 ${pendingSel.page} 页` : `${pctOf(pendingSel.ch, pendingSel.start)}%`;
    const ok = await copyText(`“${原文.replace(/\s*\n\s*/g, ' ')}”\n—— 《${book.title}》${chT ? ' · ' + chT : ''} · ${loc}`);
    if (ok) toast('已复制（带出处）');
    clearSelTool();
  }
  else if (act === 'share') { openShareCard(pendingSel); }
  else if (act === 'find') { $('#searchScope').value = 'book'; $('#searchInput').value = pendingSel.text.slice(0, 40); openPanel('searchPanel'); doSearch(); clearSelTool(); }
  else if (act === 'edit') {
    if (isMobileReaderContext()) return;
    if (pendingSel.pid) {
      openParagraphEditor(pendingSel.ch, pendingSel.pid);
    } else {
      toast(pendingSel.multiPara
        ? '一次只能修改一个段落，请只选中同一段内的文字（或点顶栏「改文」点选段落）'
        : '当前选区不在可替换段落内，可点顶栏「改文」点选段落', 3200);
    }
  }
  else if (act === 'note') {
    const id = addNote('y', '', true);
    openNotePop(id);
  }
});

function addNote(color, text, keepOpen) {
  if (!pendingSel) return null;
  const id = 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  notes.push({
    id, ch: pendingSel.ch, start: pendingSel.start, end: pendingSel.end,
    text: pendingSel.text, color, note: text || '', page: pendingSel.page || '',
    stale: false,
    cr: pendingSel.cr ?? book.contentRevision ?? 0,
    ts: Date.now(), mt: Date.now()
  });
  touchNotes();
  repaintChapter(pendingSel.ch);
  renderNotes();
  if (!keepOpen) { window.getSelection().removeAllRanges(); clearSelTool(); toast('已划线'); }
  return id;
}

/* ── 批注气泡 ── */
function openNotePop(id) {
  const n = notes.find(x => x.id === id);
  if (!n) return;
  activeNoteId = id;
  const pop = $('#notePop');
  $('#npQuote').textContent = n.text;
  $('#npText').value = n.note || '';
  $$('#notePop .dot').forEach(d => d.classList.toggle('on', d.dataset.c === n.color));
  pop.hidden = false;
  const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&');
  const m = doc.querySelector('mark[data-id="' + safeId + '"]');
  const rect = m ? m.getBoundingClientRect() : { left: innerWidth / 2 - 100, bottom: innerHeight / 2, top: innerHeight / 2 };
  let x = rect.left + window.scrollX;
  let y = rect.bottom + window.scrollY + 8;
  x = Math.max(8, Math.min(x, window.scrollX + innerWidth - pop.offsetWidth - 8));
  if (y + pop.offsetHeight > window.scrollY + innerHeight) y = Math.max(window.scrollY + 8, rect.top + window.scrollY - pop.offsetHeight - 8);
  pop.style.left = x + 'px'; pop.style.top = y + 'px';
  clearSelTool();
  setTimeout(() => $('#npText').focus(), 30);
}
function closeNotePop() {
  const wasOpen = !$('#notePop').hidden;
  $('#notePop').hidden = true;
  activeNoteId = null;
  if (wasOpen && notesDirty) persistNotes();
}
$('#npShare').onclick = () => {
  const n = notes.find(x => x.id === activeNoteId);
  if (n) openShareCard({ ...n, note: $('#npText').value });
};
$('#npSave').onclick = () => {
  const n = notes.find(x => x.id === activeNoteId);
  if (n) { n.note = $('#npText').value.trim(); n.mt = Date.now(); touchNotes(); repaintChapter(n.ch); renderNotes(); }
  closeNotePop(); toast(notesDirty ? '批注已记录，正在保存到书库' : '已保存');
};
$('#npDelete').onclick = () => {
  const n = notes.find(x => x.id === activeNoteId);
  if (n) {
    tombstones.push({ id: n.id, mt: Date.now() });   // 记成墓碑，别的设备才不会把它复活
    notes = notes.filter(x => x.id !== n.id);
    touchNotes(); repaintChapter(n.ch); renderNotes();
  }
  closeNotePop(); toast('已删除');
};
$$('#notePop .dot').forEach(d => d.onclick = () => {
  const n = notes.find(x => x.id === activeNoteId);
  if (!n) return;
  n.color = d.dataset.c; n.mt = Date.now(); touchNotes(); repaintChapter(n.ch); renderNotes();
  $$('#notePop .dot').forEach(x => x.classList.toggle('on', x === d));
});
$('#npText').addEventListener('input', () => {
  const note = notes.find(item => item.id === activeNoteId);
  if (note) { note.note = $('#npText').value; note.mt = Date.now(); touchNotes(true); }
});
$('#npText').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('#npSave').click(); }
  if (e.key === 'Escape') { e.stopPropagation(); closeNotePop(); }
});

doc.addEventListener('click', e => {
  const m = e.target.closest('mark.hl');
  if (m && m.dataset.id) { e.preventDefault(); openNotePop(m.dataset.id); }
  else if (!e.target.closest('#notePop')) closeNotePop();
});

/* ══════════════ 笔记面板 ══════════════ */

const saveNotes = debounce(persistNotes, 350);
const saveNotesTyping = debounce(persistNotes, 1500);

/* 顶栏不挂角标了（用户不想要）。条数只在笔记面板标题里显示。
   ⚠ 必须刨掉书签：书签是 mark:true 的笔记条目，但它不进笔记列表。
   直接用 notes.length 的话，加了 3 个书签就会显示「笔记 5」而列表里只有 2 条。 */
const noteTotal = () => notes.filter(n => !n.mark).length;
function updateBadge() {
  const el = $('#noteCount');
  if (el && !$('#noteAll').checked) el.textContent = noteTotal();   // 跨书模式下的总数另算
}

function adoptNotes(items) {
  notes = items;
  $$('article.chap', doc).forEach(a => repaintChapter(+a.dataset.ch));
  renderNotes();
  updateBadge();
}

function canonicalNotesSig(arr) {
  return JSON.stringify((arr || []).map(n => [
    n.id, n.ch || 0, n.start || 0, n.end || 0, n.text || '',
    n.note || '', n.color || 'y', !!n.mark, !!n.stale, n.mt || n.ts || 0
  ]));
}

/* 切回这个标签页时对一次账：另一台设备上的增删在这里同步过来，
   顺便清掉本页可能已经过期的状态（气泡数对不上的根源）。 */
async function refreshNotes() {
  if (!book || notesDirty || paragraphEditorOpen() || editReloading) return;
  if (!$('#notePop').hidden || !$('#selTool').hidden) return;
  const activeSel = window.getSelection?.();
  if (activeSel && !activeSel.isCollapsed) return;
  const bid = book.id;
  try {
    const r = await api('/api/book/' + encodeURIComponent(bid) + '/notes');
    if (!book || book.id !== bid || notesDirty) return;
    if (await refreshEditedReader(r.contentRevision || 0)) return;
    if (Array.isArray(r.deleted)) tombstones = r.deleted;
    const server = r.items || [];
    if (canonicalNotesSig(server) !== canonicalNotesSig(notes)) adoptNotes(server);
  } catch { }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshNotes(); });
window.addEventListener('focus', refreshNotes);
/* 浏览器前进/后退会从缓存里整页复活（连 JS 变量一起），此时不会触发上面两个事件，
   页面会带着过期的划线和条数回来，所以这里也要对一次账。 */
window.addEventListener('pageshow', e => { if (e.persisted) refreshNotes(); });
/* 窗口一直保持焦点时上面两个事件都不会触发，手机上的增删就传不过来，
   所以再挂一个轻量轮询（只读一个小 json，开着才跑）。 */
setInterval(() => { if (!document.hidden) refreshNotes(); }, 20000);

/* 进度百分比。优先用带图片权重的那套：纯按字数算的话，
   画册和扫描件翻了半本，进度条才走三成。 */
function pctOf(ch, off) {
  if (!book) return 0;
  if (book.wcum && book.wtotal) {
    const base = book.wcum[ch] != null ? book.wcum[ch] : 0;
    return Math.round(Math.min(1, (base + off) / book.wtotal) * 100);
  }
  if (!book.chars) return 0;
  const base = (book.cum && book.cum[ch] != null) ? book.cum[ch] : 0;
  return Math.round((base + off) / book.chars * 100);
}

/* 本节读到哪 —— 全书百分比对一章几万字的大部头没什么参考价值 */
function chapPct(ch, off) {
  const s = book && book.spine[ch];
  if (!s || !s.chars) return null;
  return Math.min(100, Math.round(off / s.chars * 100));
}

/* 跨书翻检：写文章要在几本书之间来回引用，只能按本看是不够的。 */
const noteColors = new Set();

const renderAllNotes = debounce(async () => {
  const q = $('#noteFilter').value.trim();
  const mode = $('#noteSort').value;
  const box = $('#noteList');
  box.innerHTML = '<div class="empty">正在翻…</div>';
  let r;
  try {
    r = await api('/api/notes/search?q=' + encodeURIComponent(q) +
      '&colors=' + encodeURIComponent([...noteColors].join(',')));
  }
  catch (e) { box.innerHTML = '<div class="empty">出错：' + esc(e.message) + '</div>'; return; }

  let total = 0;
  const html = r.books.map(b => {
    let items = b.items;
    if (mode === 'hasnote') items = items.filter(n => n.note);
    if (mode === 'new') items = items.slice().reverse();
    if (!items.length) return '';
    total += items.length;
    return `<div class="hit-group">${esc(b.title)} <span class="muted">${items.length} 条${
      b.shown < b.count ? `（本书共 ${b.count} 条，只列前 ${b.shown} 条）` : ''}</span></div>` +
      items.map(n => `<div class="note-item${n.stale ? ' stale' : ''}" data-b="${esc(b.id)}"
          data-ch="${n.ch}" data-s="${n.start}" data-l="${n.end - n.start}" data-c="${esc(n.color)}">
        <div class="nq">${esc((n.text || '').replace(/\s*\n\s*/g, ' ').slice(0, 300))}</div>
        ${n.note ? `<div class="nn">${esc(n.note)}</div>` : ''}
        <div class="nmeta"><span>${esc((n.chTitle || '').slice(0, 24)) || '—'}</span>${
          n.page ? `<span>第 ${esc(n.page)} 页</span>` : ''}${
          n.stale ? '<span class="badge-stale">原文已变动</span>' : ''}</div>
      </div>`).join('');
  }).join('');

  $('#noteCount').textContent = total;
  box.innerHTML = html || '<div class="empty">没有匹配的笔记</div>';
  $$('#noteList .note-item').forEach(el => el.onclick = async () => {
    const bid = el.dataset.b;
    if (!book || book.id !== bid) {
      pushBack();
      if ((await openBook(bid, true)) === false) return;
    } else pushBack();
    if (el.classList.contains('stale')) {
      await goto(+el.dataset.ch, 0);
      toast('这段原文在新版里找不到了，先跳到该章开头', 3000);
    } else {
      await goto(+el.dataset.ch, +el.dataset.s, +el.dataset.l);
    }
    if (innerWidth < 900) closePanels();
  });
}, 220);

function renderNotes() {
  if ($('#noteAll').checked || !book) return renderAllNotes();
  const q = $('#noteFilter').value.trim();
  const mode = $('#noteSort').value;
  let list = notes.filter(n => !n.mark);          // 书签不算笔记
  if (noteColors.size) list = list.filter(n => noteColors.has(n.color));
  if (q) list = list.filter(n => foldMatch(n.text + ' ' + (n.note || ''), q));
  if (mode === 'hasnote') list = list.filter(n => n.note);
  if (mode === 'new') list.sort((a, b) => b.ts - a.ts);
  else list.sort((a, b) => a.ch - b.ch || a.start - b.start);

  updateBadge();

  $('#noteList').innerHTML = list.length ? list.map(n => {
    const t = book.spine[n.ch] ? book.spine[n.ch].title : '';
    const loc = n.page ? `第 ${esc(n.page)} 页` : `${pctOf(n.ch, n.start)}%`;
    return `<div class="note-item${n.stale ? ' stale' : ''}" data-id="${esc(n.id)}" data-c="${esc(n.color)}">
      <div class="nq">${esc((n.text || '').replace(/\s*\n\s*/g, ' ').slice(0, 300))}</div>
      ${n.note ? `<div class="nn">${esc(n.note)}</div>` : ''}
      <div class="nmeta"><span>${esc(t.slice(0, 24)) || '—'}</span><span>${loc}</span>${
        n.stale ? '<span class="badge-stale">原文已变动</span>' : ''}</div>
    </div>`;
  }).join('') : '<div class="empty">还没有笔记<br><span class="muted" style="font-size:.85em">选中正文即可划线、批注</span></div>';

  $$('#noteList .note-item').forEach(el => el.onclick = () => {
    const n = notes.find(x => x.id === el.dataset.id);
    if (!n) return;
    pushBack();
    if (n.stale) { goto(n.ch, 0); toast('这段原文在新版里找不到了，先跳到该章开头', 3000); }
    else goto(n.ch, n.start, n.end - n.start);
  });
}
$('#noteFilter').addEventListener('input', renderNotes);
$('#noteSort').addEventListener('change', renderNotes);

$('#noteAll').addEventListener('change', renderNotes);
const btnAllNotes = $('#btnAllNotes');
if (btnAllNotes) btnAllNotes.onclick = () => { $('#noteAll').checked = true; openPanel('drawerNotes'); };
$$('#noteColors .dot').forEach(d => d.onclick = () => {
  const c = d.dataset.c;
  if (noteColors.has(c)) noteColors.delete(c); else noteColors.add(c);
  d.classList.toggle('on', noteColors.has(c));
  renderNotes();
});

$('#btnExportAll').onclick = async () => {
  try {
    const r = await api('/api/notes/export_all', { method: 'POST' });
    if (!r.count) return toast('还没有任何笔记');
    modal('已导出全部笔记', `<p style="margin-top:0">${r.books} 本书 · 共 ${r.count} 条，已写到：</p>
      <pre style="white-space:pre-wrap;background:var(--bg);padding:.7em;border-radius:8px;font-size:.85em">${esc(r.path)}</pre>
      <div style="margin:1em 0"><button class="btn tiny" id="mCopyAll">复制全文到剪贴板</button></div>
      <pre style="white-space:pre-wrap;background:var(--bg);padding:1em;border-radius:8px;max-height:24em;overflow:auto;font-size:.85em">${esc(r.markdown)}</pre>`);
    $('#mCopyAll').onclick = async () => { if (await copyText(r.markdown)) toast('已复制'); };
  } catch (e) { toast(e.message, 4000); }
};

$('#btnExportMd').onclick = async () => {
  if (!book) return toast('这个按钮导当前这本书，先打开一本');
  try {
    const r = await api('/api/book/' + encodeURIComponent(book.id) + '/export', { method: 'POST' });
    modal('已导出 Markdown', `<p style="margin-top:0">文件已写到：</p>
      <pre style="white-space:pre-wrap;background:var(--bg);padding:.7em;border-radius:8px;font-size:.85em">${esc(r.path)}</pre>
      <div style="display:flex;gap:.5em;margin:1em 0">
        <button class="btn tiny" id="mCopy">复制全文到剪贴板</button>
      </div>
      <pre style="white-space:pre-wrap;background:var(--bg);padding:1em;border-radius:8px;max-height:26em;overflow:auto;font-size:.85em">${esc(r.markdown)}</pre>`);
    $('#mCopy').onclick = async () => { if (await copyText(r.markdown)) toast('已复制'); };
  } catch (e) { toast(e.message, 4000); }
};
$('#btnCopyAll').onclick = async () => {
  if (!book) return toast('这个按钮复制当前这本书的笔记，先打开一本');
  try {
    const r = await api('/api/book/' + encodeURIComponent(book.id) + '/export', { method: 'POST' });
    if (await copyText(r.markdown)) toast('已复制 ' + noteTotal() + ' 条笔记');
  } catch (e) { toast(e.message, 4000); }
};

/* ══════════════ 书签 ══════════════ */
/* 书签就是"记个地方待会儿回来"，和划线是两回事：不进笔记列表、不进导出。
   实现上仍然挂在笔记那套里（mark:true），这样多端同步和换新版重新定位都是现成的。 */
function currentSnippet(len = 46) {
  const a = currentAnchor();
  if (!a) return '';
  const art = artOf(a.ch);
  if (!art) return '';
  const full = art.textContent || '';
  let s = Math.max(0, Math.min(full.length, a.off));
  if (s > 0 && s < full.length) {
    const c0 = full.charCodeAt(s);
    if (c0 >= 0xdc00 && c0 <= 0xdfff) s--;
  }
  let e = Math.min(full.length, s + len);
  if (e > s && e < full.length) {
    const c1 = full.charCodeAt(e - 1);
    if (c1 >= 0xd800 && c1 <= 0xdbff) e++;
  }
  return full.slice(s, e).replace(/\s+/g, ' ').trim();
}

function toggleBookmark() {
  if (!book) return;
  const a = currentAnchor();
  if (!a) return;
  const near = notes.find(n => n.mark && n.ch === a.ch && Math.abs(n.start - a.off) < 500);
  if (near) {
    tombstones.push({ id: near.id, mt: Date.now() });
    notes = notes.filter(n => n.id !== near.id);
    touchNotes(); renderMarks(); toast('书签已取消');
    return;
  }
  const text = currentSnippet() || ('第 ' + (a.ch + 1) + ' 节');
  notes.push({
    id: 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    ch: a.ch, start: a.off, end: a.off + text.length, text, note: '',
    color: 'bm', mark: true, page: currentPageNo() || '',
    cr: chapterRevisions.get(a.ch) ?? book.contentRevision ?? 0,
    ts: Date.now(), mt: Date.now()
  });
  touchNotes(); renderMarks(); toast('已加书签');
}

function updateMarkBtnState() {
  const btn = $('#btnMark');
  if (!btn) return;
  if (!book || H.dataset.view !== 'reader') {
    btn.classList.remove('on');
    return;
  }
  const a = currentAnchor();
  const hasNear = !!(a && notes.some(n => n.mark && n.ch === a.ch && Math.abs(n.start - a.off) < 500));
  btn.classList.toggle('on', hasNear);
}

function renderMarks() {
  const marks = notes.filter(n => n.mark).sort((a, b) => a.ch - b.ch || a.start - b.start);
  const cnt = $('#markCount');
  if (cnt) cnt.textContent = marks.length;
  paintMarks($('#markList'), marks, false);
  paintMarks($('#markPanel'), marks, true);
  updateMarkBtnState();
}

function paintMarks(box, marks, full) {
  if (!box) return;
  if (!marks.length) {
    box.innerHTML = full ? '<div class="empty">还没有书签<br><span class="muted" style="font-size:.85em">读到想记住的地方按 B</span></div>' : '';
    return;
  }
  box.innerHTML = (full ? '' : '<div class="mark-head">书签 ' + marks.length + '</div>') + marks.map(n => {
    const t = book.spine[n.ch] ? book.spine[n.ch].title : '';
    const loc = n.page ? `第 ${esc(n.page)} 页` : `${pctOf(n.ch, n.start)}%`;
    return `<div class="mark-item" data-id="${esc(n.id)}">
      <div class="mk-t">${esc((n.text || '').slice(0, 60)) || '—'}</div>
      <div class="mk-m"><span>${esc(t.slice(0, 20))}</span><span>${loc}</span>
        <button class="mk-x" title="删除书签">✕</button></div>
    </div>`;
  }).join('');
  $$('.mark-item', box).forEach(el => el.onclick = e => {
    const n = notes.find(x => x.id === el.dataset.id);
    if (!n) return;
    if (e.target.classList.contains('mk-x')) {
      e.stopPropagation();
      tombstones.push({ id: n.id, mt: Date.now() });
      notes = notes.filter(x => x.id !== n.id);
      touchNotes(); renderMarks();
      return;
    }
    pushBack();
    goto(n.ch, n.start);
    if (innerWidth < 900) closePanels();
  });
}

/* ══════════════ 目录 ══════════════ */
$('#tocFilter').addEventListener('input', renderToc);
function updateTocCurrent(ch) {
  const items = $$('#tocList .toc-item');
  if (!items.length) return;
  const art = artOf(ch);
  let best = null;
  for (const el of items) {
    const c = +el.dataset.ch;
    if (c > ch) break;
    if (c < ch) { best = el; continue; }
    // 同一章里挂了多个目录项（大部头 EPUB 常见）：再按锚点位置细分
    if (!el.dataset.a || !art) { best = el; continue; }
    const t = art.querySelector('#' + CSS.escape(el.dataset.a));
    if (!t) { best = best || el; continue; }
    if (t.getBoundingClientRect().top <= topPad() + 80) best = el; else break;
  }
  items.forEach(e => e.classList.toggle('cur', e === best));
}

/* ══════════════ 搜索 ══════════════ */
function hitHTML(h, bid) {
  const last = Number.isSafeInteger(h.endPage) && h.endPage > h.page ? '–' + h.endPage : '';
  const page = Number.isSafeInteger(h.page) && h.page > 0 ? '第 ' + h.page + last + ' 页' : '';
  const fuzzyTag = h.fuzzy ? '疑似错字' : '';
  const location = [page, h.chTitle, fuzzyTag].filter((s, i, arr) => s && arr.indexOf(s) === i).join(' · ');
  const extra = h.terms && h.terms.length > 1 ? h.terms : null;
  const pre = extra ? markTerms(h.pre, extra) : esc(h.pre);
  const post = extra ? markTerms(h.post, extra) : esc(h.post);
  return `<button class="hit" data-b="${esc(bid)}" data-ch="${h.ch}" data-s="${h.start}" data-l="${h.end - h.start}">
    ${pre}<em>${esc(h.hit)}</em>${post}
    <span class="hc">${esc(location)}</span></button>`;
}
/* ══════════════ 面板开合 ══════════════ */
const PANELS = ['drawerToc', 'drawerNotes', 'drawerMarks', 'panelType', 'searchPanel'];
function closePanels() {
  PANELS.forEach(id => $('#' + id).hidden = true);
  $('#scrim').hidden = true;
}
function openPanel(id) {
  const wasOpen = !$('#' + id).hidden;
  closePanels();
  if (wasOpen) return;
  $('#' + id).hidden = false;
  if (innerWidth < 900) $('#scrim').hidden = false;
  if (id === 'drawerToc') renderToc();
  if (id === 'drawerMarks') renderMarks();
  if (id === 'drawerNotes') renderNotes();
  if (id === 'searchPanel') prepareSearchPanel();
  showChrome();
}
$$('[data-close]').forEach(b => b.onclick = () => { $('#' + b.dataset.close).hidden = true; $('#scrim').hidden = true; });
$('#scrim').onclick = closePanels;

/* 点正文（或书库空白处）就把展开的面板收起来。
   用 pointerdown 记住按下的位置：拖排版滑杆时手指经常松在面板外边，
   那不该算成"点了正文"，否则调字号会一调一收。 */
const PANEL_SAFE = '.drawer,#topbar,#mobileBar,#selTool,#notePop,#modal,#shareCard,.lib-tools,#scrim,#statusbar';
let downInPanel = false;
document.addEventListener('pointerdown', e => {
  downInPanel = !!(e.target.closest && e.target.closest(PANEL_SAFE));
}, true);
document.addEventListener('click', e => {
  if (!anyPanelOpen() || downInPanel) return;
  if (e.target.closest && e.target.closest(PANEL_SAFE)) return;
  closePanels();
});
$('#btnToc').onclick = () => openPanel('drawerToc');
$('#btnNotes').onclick = () => openPanel('drawerNotes');
$('#btnBackups').onclick = () => showReadingBackups();
$('#btnType').onclick = () => openPanel('panelType');
$('#btnSearch').onclick = () => openPanel('searchPanel');
$('#btnBack').onclick = () => toLibrary();
$('#btnBackJump').onclick = popBack;
/* 繁转简。逐字一一对应、长度不变，所以已有的划线和书签位置照旧对得上；
   重锚校验时也放宽成「长度一致即认」，免得切换后被误判成失效。 */
let simpBusy = false;
async function toggleSimp() {
  if (!book || !book.trad || simpBusy) return;
  simpBusy = true;
  const bid = book.id;
  const nav = readerNavigation;
  const a = currentAnchor();
  simpMode = !simpMode;
  $('#btnSimp').classList.toggle('on', simpMode);
  $('#btnSimp').title = simpMode ? '点一下还原成繁体' : '把繁体转成简体';
  try {
    try {
      const r = await api('/api/book/' + encodeURIComponent(bid) + sq());
      if (!book || book.id !== bid || nav !== readerNavigation) return;
      book = r.book;
    } catch {
      if (!book || book.id !== bid || nav !== readerNavigation) return;
    }
    $('#tbTitle').textContent = book.title + (book.author ? '　·　' + book.author : '');
    document.title = book.title + ' · 静读';
    await renderFrom(a ? a.ch : 0);
    if (!book || book.id !== bid || nav !== readerNavigation) return;
    if (a && a.off) {
      await nextFrame();
      if (!book || book.id !== bid || nav !== readerNavigation) return;
      scrollToOffset(a.ch, a.off);
    }
    renderToc();
    markProgressDirty();
    saveProgress();
    toast(simpMode ? '已转成简体，可在 Aa 中另存简体 EPUB' : '已还原繁体', 3500);
  } finally {
    simpBusy = false;
  }
}
$('#btnSimp').onclick = toggleSimp;
let simplifiedExportBusy = false;
$('#btnSaveSimp').onclick = async () => {
  if(!book || simplifiedExportBusy)return;
  if(paragraphEditorOpen())return toast('请先保存或关闭正在编辑的内容，再另存电子书');
  const bid=book.id, button=$('#btnSaveSimp');
  simplifiedExportBusy=true;button.disabled=true;button.textContent='正在生成…';
  toast('正在逐章生成简体 EPUB，大部头书籍可能需要稍等',5000);
  try {
    const response=await fetchT('/api/book/'+encodeURIComponent(bid)+'/export-simplified',{method:'POST'},600000);
    const rawTxt=await response.text();
    let result={};
    try{result=JSON.parse(rawTxt);}catch{result={error:'服务返回格式异常'};}
    if(!response.ok)throw new Error(result.error || '生成失败，请重试');
    toast('简体 EPUB 已保存，可下载到本机',3000);
    modal('简体电子书已保存',`<p>已保存全书 ${result.chapters} 节，包含已保存的正文与图片修订。原书保留。</p><p>文件位置：</p><p class="muted" style="overflow-wrap:anywhere">${esc(result.path)}</p><p><a class="btn" id="downloadSimplifiedEpub" href="${esc(result.url)}" download="${esc(result.downloadName)}">下载简体 EPUB</a></p>${(result.warnings || []).map(w=>'<p class="muted">'+esc(w)+'</p>').join('')}`);
  } catch(e) {toast(e.name==='AbortError'?'生成尚未返回，请稍后到工作 / 电子书导出 / 成果查看，或重试':e.message,6500);}
  finally {simplifiedExportBusy=false;button.disabled=false;button.textContent='另存简体 EPUB';}
};
$('#btnMark').onclick = () => openPanel('drawerMarks');
$('#btnAddMark').onclick = toggleBookmark;
$('#btnShelf').onclick = () => toLibrary();
$('#offRetry').onclick = async () => {
  try {
    const r = await fetchT('/api/ping', { cache: 'no-store' }, 5000);
    if (r.ok) { setOffline(false); toast('服务回来了'); if (!book) loadLibrary(); }
  } catch { toast('还是连不上——请回电脑启动静读', 3000); }
};

/* ══════════════ 图片放大 ══════════════ */
const LB = { scale: 1, x: 0, y: 0, fit: 1, dragging: false, moved: false, downX: 0, downY: 0, sx: 0, sy: 0, ptrs: new Map(), pinchDist: 0 };
function lbApply() {
  $('#lbImg').style.transform = `translate(${LB.x}px,${LB.y}px) scale(${LB.scale})`;
}
function lbZoomAt(factor, cx = innerWidth / 2, cy = innerHeight / 2) {
  const ns = Math.min(LB.fit * 12, Math.max(LB.fit * 0.5, LB.scale * factor));
  LB.x = cx - (cx - LB.x) * (ns / LB.scale);
  LB.y = cy - (cy - LB.y) * (ns / LB.scale);
  LB.scale = ns;
  lbApply();
}
function lbFit() {
  const img = $('#lbImg');
  const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  if (!w || !h) return;
  LB.fit = Math.min(innerWidth * 0.94 / w, innerHeight * 0.9 / h, 4);
  LB.scale = LB.fit;
  LB.x = (innerWidth - w * LB.scale) / 2;
  LB.y = (innerHeight - h * LB.scale) / 2;
  lbApply();
}
function openLightbox(src) {
  const box = $('#lightbox'), img = $('#lbImg');
  LB.ptrs.clear(); LB.dragging = false; LB.moved = false; LB.pinchDist = 0;
  box.hidden = false;
  img.onload = lbFit;
  img.src = src;
  if (img.complete) lbFit();
}
function closeLightbox() { LB.ptrs.clear(); LB.dragging = false; LB.moved = false; $('#lightbox').hidden = true; $('#lbImg').removeAttribute('src'); }
$('#lbClose').onclick = closeLightbox;
$('#lbZoomIn').onclick = () => lbZoomAt(1.3);
$('#lbZoomOut').onclick = () => lbZoomAt(1 / 1.3);
$('#lbZoomReset').onclick = lbFit;
$('#lightbox').addEventListener('click', e => {
  if (LB.moved) { LB.moved = false; return; }
  if (e.target.id === 'lightbox') closeLightbox();
});
$('#lightbox').addEventListener('wheel', e => {
  e.preventDefault();
  lbZoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY);
}, { passive: false });
$('#lightbox').addEventListener('pointerdown', e => {
  if (e.target.closest('.lb-bar')) return;
  LB.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  try { $('#lightbox').setPointerCapture(e.pointerId); } catch {}
  if (LB.ptrs.size === 1) {
    LB.dragging = true; LB.moved = false; LB.downX = e.clientX; LB.downY = e.clientY;
    LB.sx = e.clientX - LB.x; LB.sy = e.clientY - LB.y;
  } else if (LB.ptrs.size >= 2) {
    LB.dragging = false; LB.moved = true;
    const [a, b] = [...LB.ptrs.values()];
    LB.pinchDist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  }
});
$('#lightbox').addEventListener('pointermove', e => {
  if (!LB.ptrs.has(e.pointerId)) return;
  LB.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (LB.ptrs.size === 2) {
    LB.moved = true;
    const [a, b] = [...LB.ptrs.values()];
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    if (LB.pinchDist > 0 && dist > 0) {
      lbZoomAt(dist / LB.pinchDist, (a.x + b.x) / 2, (a.y + b.y) / 2);
      LB.pinchDist = dist;
    }
    return;
  }
  if (!LB.dragging) return;
  if (Math.hypot(e.clientX - LB.downX, e.clientY - LB.downY) > 5) LB.moved = true;
  LB.x = e.clientX - LB.sx; LB.y = e.clientY - LB.sy; lbApply();
});
const lbPointerEnd = e => {
  LB.ptrs.delete(e.pointerId);
  if (LB.ptrs.size < 2) LB.pinchDist = 0;
  if (LB.ptrs.size === 1) {
    const [p] = [...LB.ptrs.values()];
    LB.dragging = true; LB.sx = p.x - LB.x; LB.sy = p.y - LB.y;
  } else {
    LB.dragging = false;
  }
};
$('#lightbox').addEventListener('pointerup', lbPointerEnd);
$('#lightbox').addEventListener('pointercancel', lbPointerEnd);
$('#lbImg').addEventListener('dblclick', lbFit);

doc.addEventListener('click', e => {
  if (paragraphEditMode || paragraphEditorOpen()) return;
  const img = e.target.closest('img');
  if (img && img.src) { e.preventDefault(); openLightbox(img.src); }
}, true);

/* ══════════════ 滚动 · 进度 · 辅助 ══════════════ */
function currentChapter() {
  const a = currentAnchor(); return a ? a.ch : firstCh;
}
function currentAnchor() {
  const arts = $$('article.chap', doc);
  for (const a of arts) {
    const r = a.getBoundingClientRect();
    if (r.bottom > topPad() + 4) {
      const kids = a.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,figure,pre,table,img,.pg');
      let best = null;
      for (const k of kids) { if (k.getBoundingClientRect().bottom > topPad() + 4) { best = k; break; } }
      const off = best ? absOffset(a, best, 0) : 0;
      return { ch: +a.dataset.ch, off };
    }
  }
  return arts.length ? { ch: +arts[0].dataset.ch, off: 0 } : null;
}

let progressDirty = false;
let pendingExitProgress = null;
window.lastUserReadTs = 0;
function markProgressDirty() {
  if (!book || readerRestoring || H.dataset.view !== 'reader') return;
  progressDirty = true;
  pendingExitProgress = null;
  window.lastUserReadTs = Date.now() / 1000;
}

function retryPendingProgress() {
  if (!progressDirty) return;
  if (book && !readerRestoring && H.dataset.view === 'reader' && (!pendingExitProgress || pendingExitProgress.bid === book.id)) {
    saveProgress();
    return;
  }
  if (pendingExitProgress) {
    const snap = pendingExitProgress;
    progressDirty = false;
    fetch(snap.url, { method: 'POST', body: snap.body, keepalive: true }).then(r => {
      if (!r || !r.ok) {
        progressDirty = true;
        if (!r || r.status >= 500) setOffline(true);
      } else {
        if (pendingExitProgress === snap) pendingExitProgress = null;
        if (offline) setOffline(false);
      }
    }).catch(() => { progressDirty = true; setOffline(true); });
  }
}

const saveProgress = debounce(() => {
  if (!book || readerRestoring || H.dataset.view !== 'reader' || !progressDirty) return;
  const a = currentAnchor(); if (!a) return;
  rememberTabProgress(a);
  const ts = window.lastUserReadTs || (Date.now() / 1000);
  const curBid = book.id;
  progressDirty = false;
  fetch('/api/book/' + encodeURIComponent(curBid) + '/progress', {
    method: 'POST', body: JSON.stringify({ ch: a.ch, off: a.off, pct: pctOf(a.ch, a.off), simp: simpMode,
      cr: chapterRevisions.get(a.ch) ?? book.contentRevision ?? 0, ts })
  }).then(r => {
    if (!r || !r.ok) {
      progressDirty = true;
      if (!r || r.status >= 500) setOffline(true);
    } else {
      if (pendingExitProgress && pendingExitProgress.bid === curBid) pendingExitProgress = null;
      if (offline) setOffline(false);
    }
  }).catch(() => { progressDirty = true; setOffline(true); });
}, 900);

/* 关标签页 / 切走 / 回书库时立刻落一次，别把还在防抖里排队的那次读到的位置丢掉。
   用 sendBeacon，页面正在卸载时普通请求会被浏览器掐断。 */
function flushProgress() {
  if (!book || readerRestoring || H.dataset.view !== 'reader' || !progressDirty) return;
  const a = currentAnchor(); if (!a) return;
  rememberTabProgress(a);
  const ts = window.lastUserReadTs || (Date.now() / 1000);
  progressDirty = false;
  const url = '/api/book/' + encodeURIComponent(book.id) + '/progress';
  const body = JSON.stringify({ ch: a.ch, off: a.off, pct: pctOf(a.ch, a.off), simp: simpMode,
    cr: chapterRevisions.get(a.ch) ?? book.contentRevision ?? 0, ts });
  const snap = { bid: book.id, url, body };
  pendingExitProgress = snap;
  if (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) {
    try { localStorage.setItem('jingdu.fastProgress.' + book.id, body); } catch { }
  }
  try {
    if (navigator.sendBeacon &&
        navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))) {
      if (pendingExitProgress === snap) pendingExitProgress = null;
      return;
    }
  } catch { }
  fetch(url, { method: 'POST', body, keepalive: true }).then(r => {
    if (!r || !r.ok) {
      progressDirty = true;
      if (!r || r.status >= 500) setOffline(true);
    } else {
      if (pendingExitProgress === snap) pendingExitProgress = null;
      if (offline) setOffline(false);
    }
  }).catch(() => { progressDirty = true; setOffline(true); });
}
window.addEventListener('pagehide', flushProgress);
window.addEventListener('beforeunload', flushProgress);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushProgress(); });

let lastY = 0, chromeT;
function showChrome() {
  H.dataset.chrome = '1';
  clearTimeout(chromeT);
  chromeT = setTimeout(() => { if (window.scrollY > 120 && !anyPanelOpen()) H.dataset.chrome = '0'; }, 2600);
}
function anyPanelOpen() {
  return shareCardOpen() || paragraphEditorOpen() || PANELS.some(id => !$('#' + id).hidden);
}

let scrollRaf = 0, lastScrollStatus = 0, scrollStatusTimer = 0;
function updateScrollStatus() {
  lastScrollStatus = performance.now();
  if (H.dataset.view !== 'reader' || !book) return;
  const a = currentAnchor();
  if (!a) return;
  rememberTabProgress(a);
  const pct = pctOf(a.ch, a.off);
  $('#progressline i').style.width = pct + '%';
  const cp = chapPct(a.ch, a.off) ?? 0;
  $('#stChap').textContent = '';
  $('#stPct').textContent = `${cp}% / ${pct}%`;
  const sp = book.spine[a.ch];
  $('#stChapter').textContent = (sp ? sp.title : '') + (book.kind && book.kind.startsWith('pdf') ? nearestPage() : '');
  updateTocCurrent(a.ch);
  updateMarkBtnState();
}

window.addEventListener('scroll', () => {
  if (H.dataset.view !== 'reader') return;
  if (!scrollRaf) {
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (H.dataset.view !== 'reader') return;
      const y = window.scrollY;
      const de = document.documentElement;
      if (!readerRestoring) {
        if (de.scrollHeight - y - innerHeight < innerHeight * 1.6) appendNext();
        if (y < 400) prependPrev();
      }
      if (y > lastY + 24 && y > 140) { if (!anyPanelOpen()) H.dataset.chrome = '0'; lastY = y; }
      else if (y < lastY - 24) { showChrome(); lastY = y; }
    });
  }
  const now = performance.now();
  if (now - lastScrollStatus >= 100) {
    clearTimeout(scrollStatusTimer);
    updateScrollStatus();
  } else {
    clearTimeout(scrollStatusTimer);
    scrollStatusTimer = setTimeout(updateScrollStatus, 110);
  }
  if (!readerRestoring) markProgressDirty();
  saveProgress();
  scheduleChapterTrim();
}, { passive: true });

function currentPageNo() {
  let last = '';
  for (const p of $$('#doc .pg')) {
    if (p.getBoundingClientRect().top < topPad() + 60) last = p.dataset.p; else break;
  }
  return last;
}
function nearestPage() {
  const p = currentPageNo();
  return p ? '　·　第 ' + p + ' 页' : '';
}

/* PDF 的矢量图表抽不成文字，用渲染出来的原页兜底对照 */
function openPageView(n) {
  const max = book.pages || 1;
  n = Math.max(1, Math.min(max, n | 0 || 1));
  const apiBase = (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ? './api/book/' : '/api/book/';
  const url = apiBase + encodeURIComponent(book.id) + '/page/' + n;
  modal('原页　第 ' + n + ' / ' + max + ' 页', `
    <div style="display:flex;gap:.5em;align-items:center;margin-bottom:.9em;flex-wrap:wrap">
      <button class="btn tiny ghost" id="pgPrev" ${n <= 1 ? 'disabled' : ''}>← 上一页</button>
      <button class="btn tiny ghost" id="pgNext" ${n >= max ? 'disabled' : ''}>下一页 →</button>
      <span class="grow"></span>
      <button class="btn tiny ghost" id="pgZoom">放大看</button>
      <a class="btn tiny ghost" href="${url}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">新标签</a>
    </div>
    <img id="pgImg" src="${url}" style="width:100%;border:1px solid var(--line);border-radius:6px;background:#fff;cursor:zoom-in"/>
    <p class="muted" style="font-size:.85em;margin-bottom:0">正文里的图表若是矢量绘制的，重排时抽不出来；这里看原页，支持 ← / → 翻页。</p>`);
  modalPageNav = delta => {
    const next = n + delta;
    if (next >= 1 && next <= max) openPageView(next);
  };
  $('#pgPrev').onclick = () => openPageView(n - 1);
  $('#pgNext').onclick = () => openPageView(n + 1);
  $('#pgZoom').onclick = () => openLightbox(url);
  $('#pgImg').onclick = () => openLightbox(url);
}
$('#btnPage').onclick = () => openPageView(+currentPageNo() || 1);

document.addEventListener('mousemove', e => { if (H.dataset.view === 'reader') showChromeIfTop(e.clientY); });
function showChromeIfTop(y) { if (y < 60) showChrome(); }

/* ══════════════ 键盘 ══════════════ */
document.addEventListener('keydown', e => {
  if (paragraphEditorOpen()) {
    if (e.key === 'Escape' && !$('#imageEditor')?.open) { e.preventDefault(); closeParagraphEditor(); }
    return;
  }
  if (shareCardOpen() || $('#footnotePreview').open) return;
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;

  if (e.key === 'Escape') {
    if (!$('#lightbox').hidden) { closeLightbox(); return; }
    if (!$('#modal').hidden) { closeModal(); return; }
    if (!$('#notePop').hidden) { closeNotePop(); return; }
    if (typeof imageInsertionMode !== 'undefined' && imageInsertionMode) { e.preventDefault(); setImageInsertionMode(false); return; }
    if (paragraphEditMode) { setParagraphEditMode(false); return; }
    if (anyPanelOpen()) { closePanels(); return; }
    if (H.dataset.view === 'reader') toLibrary();
    return;
  }
  if (!$('#modal').hidden && modalPageNav && !typing) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); modalPageNav(-1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); modalPageNav(1); return; }
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && H.dataset.view === 'reader') {
    e.preventDefault();
    if ($('#searchPanel').hidden) openPanel('searchPanel');
    else $('#searchInput').select();
    return;
  }
  if (typing) return;
  if (H.dataset.view !== 'reader') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const step = innerHeight - topPad() - S.overlap * S.fs * S.lh;
  switch (e.key) {
    case ' ': case 'PageDown':
      e.preventDefault(); window.scrollBy({ top: e.shiftKey ? -step : step, behavior: 'smooth' }); break;
    case 'PageUp':
      e.preventDefault(); window.scrollBy({ top: -step, behavior: 'smooth' }); break;
    case 'ArrowRight': e.preventDefault(); jumpChapter(1); break;
    case 'ArrowLeft': e.preventDefault(); jumpChapter(-1); break;
    case 'Backspace': e.preventDefault(); popBack(); break;
    case '+': case '=': e.preventDefault(); bumpFont(2); break;
    case '-': case '_': e.preventDefault(); bumpFont(-2); break;
    default:
      const k = e.key.toLowerCase();
      if (k === 't') { e.preventDefault(); openPanel('drawerToc'); }
      else if (k === 'n') { e.preventDefault(); openPanel('drawerNotes'); }
      else if (k === 's' || k === 'a') { e.preventDefault(); openPanel('panelType'); }
      else if (k === 'f') { e.preventDefault(); openPanel('searchPanel'); }
      else if (k === 'p' && !$('#btnPage').hidden) { e.preventDefault(); openPageView(+currentPageNo() || 1); }
      else if (k === 'b') { e.preventDefault(); toggleBookmark(); }
  }
});
function jumpChapter(d) {
  const ch = Math.max(0, Math.min(book.spine.length - 1, currentChapter() + d));
  goto(ch, 0);
}

/* ══════════════ 打开 / 关闭书 ══════════════ */
/* keepBack：从另一本书跳过来的，别把返回栈清掉（否则「↩返回」回不去上一本）。
   从书库点开一本书时不传，那种情况本来就该重新开始。 */
let suppressHashRoute = 0;
function setLocationHashQuiet(nextHash) {
  const cur = location.hash || '';
  const normNext = nextHash || '';
  if (cur === normNext || (cur === '#' && normNext === '')) return;
  suppressHashRoute++;
  if (!normNext) {
    history.pushState(null, '', location.pathname + location.search);
    suppressHashRoute = Math.max(0, suppressHashRoute - 1);
  } else {
    location.hash = normNext;
    setTimeout(() => { suppressHashRoute = Math.max(0, suppressHashRoute - 1); }, 0);
  }
}

async function openBook(id, keepBack) {
  if (closeBookCleanupT) {
    clearTimeout(closeBookCleanupT);
    closeBookCleanupT = 0;
  }
  $('#reader').classList.remove('book-closing-layer', 'book-open-enter');
  $('#page').style.marginTop = '';
  $('#library').classList.remove('shelf-return-enter');
  if (H.dataset.view === 'library' && typeof CSS !== 'undefined' && CSS.escape) {
    const cardEl = document.querySelector(`#grid .card[data-id="${CSS.escape(id)}"]`);
    if (cardEl) cardEl.classList.add('opening-card');
    $('#library').classList.add('shelf-leaving');
  }
  if (book && book.id !== id) flushProgress();
  persistNotes();
  rememberLibraryView();
  rememberTabProgress();
  const navigation = ++readerNavigation;
  const positionEpoch = ++readerPositionEpoch;
  readerRestoring = true;
  try {
  chapterLoadEpoch++;
  if (book?.id !== id) setParagraphEditMode(false);
  const ownProgress = readTabProgress(id);
  const query = new URLSearchParams();
  if (ownProgress) {
    query.set('rp', JSON.stringify(ownProgress));
    if (ownProgress.simp) query.set('s', '1');
  } else {
    query.set('s', 'auto');
  }
  const snapshotURL = () => '/api/book/' + encodeURIComponent(id) + (query.size ? '?'+query : '');
  const r = await api(snapshotURL());
  if (navigation !== readerNavigation) return false;
  simpMode = !!(r.simp ?? (r.book && r.book.trad && r.progress && r.progress.simp));
  book = r.book;
  applyBookSettings(r.preferences);
  chapterRevisions.clear();
  $('#btnSimp').hidden = !book.trad;
  $('#btnSimp').classList.toggle('on', simpMode);
  $('#btnSimp').title = simpMode ? '点一下还原成繁体' : '把繁体转成简体';
  const restoredNotes = mergePendingNotes(r.notes || {}, id);
  notes = restoredNotes.items;
  tombstones = restoredNotes.deleted;
  updateNoteSaveStatus();
  srcMap = {};
  book.spine.forEach(s => { if (s.src) srcMap[s.src] = s.i; });
  $('#library').classList.remove('shelf-leaving');
  $$('#grid .card.opening-card').forEach(el => el.classList.remove('opening-card'));
  H.dataset.view = 'reader';
  $('#reader').hidden = false;
  $('#library').hidden = true;
  $('#reader').classList.remove('book-open-enter');
  void $('#reader').offsetWidth;
  $('#reader').classList.add('book-open-enter');
  clearTimeout(openBookAnimT);
  openBookAnimT = setTimeout(() => $('#reader').classList.remove('book-open-enter'), 310);
  $('#tbTitle').textContent = book.title + (book.author ? '　·　' + book.author : '');
  document.title = book.title + ' · 静读';
  updateBadge();
  if (!keepBack) { backStack = []; forwardStack = []; }
  updateBackBtn();
  reanchored = 0;
  $('#endnote').hidden = true;
  $('#btnPage').hidden = book.kind !== 'pdf';
  closePanels(); closeNotePop(); clearSelTool();

  const p = r.progress || {};
  progressDirty = false;
  window.lastUserReadTs = p.ts || 0;
  storeTabProgress(id,{...p,cr:book.contentRevision||0,simp:simpMode});
  await renderFrom(p.ch || 0);
  if (navigation !== readerNavigation) return false;
  if (p.off) {
    await nextFrame();
    if (navigation !== readerNavigation) return false;
    scrollToOffset(p.ch, p.off);
    // 图片和字体加载完会把内容撑高，落点会往上漂，隔一会儿再校两次。
    // 但如果这期间你已经自己滚动了，就不抢你的位置。
    let mine = Math.round(scrollY);
    const recheck = () => {
      if (!book || book.id !== id || navigation !== readerNavigation || positionEpoch !== readerPositionEpoch) return;
      if (Math.abs(Math.round(scrollY) - mine) > 8) return;
      const prevRest = readerRestoring;
      readerRestoring = true;
      try {
        scrollToOffset(p.ch, p.off);
        mine = Math.round(scrollY);
      } finally {
        readerRestoring = prevRest;
      }
    };
    setTimeout(recheck, 350);
    setTimeout(recheck, 1200);
  } else {
    window.scrollTo(0, 0);
  }
  window.dispatchEvent(new Event('scroll'));   // 让进度条和状态栏立刻有数
  showChrome();
  if (book.note) setTimeout(() => toast(book.note, 6000), 500);
  if (book.editWarnings?.length) setTimeout(() => toast(book.editWarnings[0] + '；点改文 → 修订记录查看', 8000), 600);
  setLocationHashQuiet('#/book/' + encodeURIComponent(id));
  return true;
  } catch (err) {
    $('#library').classList.remove('shelf-leaving');
    $$('#grid .card.opening-card').forEach(el => el.classList.remove('opening-card'));
    throw err;
  } finally { if (navigation === readerNavigation) readerRestoring = false; }
}

function toLibrary() {
  const closingBid = book?.id || '';
  const wasReaderVisible = !$('#reader').hidden && H.dataset.view === 'reader';
  const savedReaderY = window.scrollY || 0;
  const allowMotion = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  persistNotes();
  flushProgress();
  readerNavigation++; readerRestoring = false;
  chapterLoadEpoch++;
  setParagraphEditMode(false);
  H.dataset.view = 'library';
  $('#library').hidden = false;
  $('#library').classList.remove('shelf-leaving', 'shelf-return-enter');
  document.title = '静读';
  closePanels(); closeNotePop(); clearSelTool();
  book = null;
  lastClosedBookId = closingBid;

  if (wasReaderVisible && allowMotion) {
    $('#library').classList.add('shelf-return-enter');
    $('#reader').classList.remove('book-open-enter');
    $('#page').style.marginTop = (-savedReaderY) + 'px';
    $('#reader').classList.add('book-closing-layer');
    clearTimeout(closeBookCleanupT);
    closeBookCleanupT = setTimeout(() => {
      closeBookCleanupT = 0;
      if (H.dataset.view === 'library' && !book) {
        $('#reader').classList.remove('book-closing-layer');
        $('#reader').hidden = true;
        $('#page').style.marginTop = '';
        doc.replaceChildren();
      }
      $('#library').classList.remove('shelf-return-enter');
    }, 245);
  } else {
    $('#reader').classList.remove('book-closing-layer', 'book-open-enter');
    $('#reader').hidden = true;
    $('#page').style.marginTop = '';
    doc.replaceChildren();
  }

  loadedSet.clear(); chapterRevisions.clear();
  firstCh = 0; lastCh = -1; loading = false;
  srcMap = {};
  window.getSelection()?.removeAllRanges();
  closeLightbox();
  $('#modal').hidden = true;
  $('#modalBody').replaceChildren();
  resetSearch();
  for (const id of ['tocList', 'noteList']) $('#' + id).replaceChildren();
  setLocationHashQuiet('');
  S = { ...defaultReadingSettings };
  applySettings();
  updateNoteSaveStatus();
  const returnPosition = { ...libraryViewState };
  loadLibrary().then(() => {
    if (H.dataset.view !== 'library') return;
    libraryViewState = returnPosition;
    restoreLibraryScroll();
    if (closingBid && allowMotion && typeof CSS !== 'undefined' && CSS.escape) {
      const closedCard = document.querySelector(`#grid .card[data-id="${CSS.escape(closingBid)}"]`);
      if (closedCard) {
        closedCard.classList.add('just-closed');
        setTimeout(() => closedCard.classList.remove('just-closed'), 420);
      }
    }
  }).catch(() => {});
}

/* ══════════════ 多选 ══════════════ */
let picking = false;
const picked = new Set();

function setPicking(on) {
  picking = on;
  if (!on) picked.clear();
  H.dataset.picking = on ? '1' : '0';
  $('#pickBar').hidden = !on;
  $('#btnPick').textContent = on ? '退出选择' : '选择';
  $('#btnPick').classList.toggle('on', on);
  renderLibrary();
}
function refreshPickBar() {
  $('#pickCount').textContent = '已选 ' + picked.size + ' 本';
  ['pickPin', 'pickDel'].forEach(id => $('#' + id).disabled = !picked.size);
  const allPinned = picked.size > 0 && [...picked].every(id => libraryCache.find(b => b.id === id)?.pinned);
  $('#pickPin').textContent = allPinned ? '取消置顶' : '置顶';
  const hasMore = libraryRenderedCount < libraryRenderedList.length;
  $('#pickAll').textContent = hasMore ? '全选已展开' : '全选';
  $('#pickFiltered').hidden = !hasMore;
  if (hasMore) $('#pickFiltered').textContent = '全选全部 (' + libraryRenderedList.length + ')';
}

async function pinPicked() {
  if (!picked.size) return;
  const allPinned = [...picked].every(id => libraryCache.find(b => b.id === id)?.pinned);
  const want = !allPinned;
  try {
    await api('/api/books/pin', { method: 'POST', body: JSON.stringify({ ids: [...picked], pinned: want }) });
    setPicking(false);
    await loadLibrary();
    toast(want ? '已置顶到书架最前' : '已取消置顶');
  } catch (e) { toast(e.message, 4000); }
}

async function toggleBookPin(b) {
  const want = !b.pinned;
  try {
    await api('/api/book/' + encodeURIComponent(b.id) + '/preferences', {
      method: 'POST', body: JSON.stringify({ pinned: want })
    });
    b.pinned = want;
    b.pinnedAt = want ? Date.now() / 1000 : 0;
    renderLibrary();
    toast(want ? `《${b.title}》已置顶` : `《${b.title}》已取消置顶`);
  } catch (e) { toast(e.message, 4000); }
}

async function delPicked() {
  if (!picked.size) return;
  if (!confirm(`把选中的 ${picked.size} 本书移到回收站？\n\n`
    + `笔记会保留：以后重新导入同一本，划线批注会自动接回来。\n回收站里 30 天后自动清理，期间随时可以恢复。`)) return;
  try {
    const r = await api('/api/books/trash', { method: 'POST', body: JSON.stringify({ ids: [...picked] }) });
    setPicking(false);
    await loadLibrary();
    if (r.failed) {
      toast(`已移到回收站 ${r.removed} 本；有 ${r.failed} 本挪不动（文件被别的程序占用），`
        + `还在书库里，过会儿再试`, 6000);
    } else {
      toast('已移到回收站 ' + r.removed + ' 本');
    }
  } catch (e) {
    toast(e.message, 4500);
  }
}

$('#btnPick').onclick = () => setPicking(!picking);
$('#pickCancel').onclick = () => setPicking(false);
$('#pickPin').onclick = pinPicked;
$('#pickDel').onclick = delPicked;
$('#pickAll').onclick = () => {
  const 本页 = $$('#grid .card').map(card => card.dataset.id);
  const 全选了 = 本页.every(id => picked.has(id));
  本页.forEach(id => 全选了 ? picked.delete(id) : picked.add(id));
  renderLibrary();
};

/* ══════════════ 书库 ══════════════ */
async function loadLibrary() {
  const r = await api('/api/library');
  libraryCache = r.books;
  renderLibrary();
}
/* 当前筛选条件下真正显示出来的书（全选、计数都以它为准） */
function visibleBooks() {
  const q = $('#libSearch').value.trim();
  const kind = $('#kindFilter').value;
  return libraryCache.filter(b => {
    if (q && !foldMatch(b.title + ' ' + b.author, q)) return false;
    if (kind && b.kind !== kind) return false;
    return true;
  });
}

let lastLibraryFilters = null;
let libraryRenderedList = [];
let libraryRenderedCount = 0;
let libraryScrollObserver = null;

function renderBookCard(b) {
  const kindName = { epub: 'EPUB', pdf: 'PDF', 'pdf-scan': '扫描件', docx: 'WORD',
                     txt: 'TXT', md: 'MD', html: 'HTML' }[b.kind] || (b.kind || '').toUpperCase();
  const cleanTitle = String(b.title || '').replace(/^《(.+)》$/, '$1').trim() || b.title || '';
  const isStandalone = (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE);
  const apiBookPrefix = isStandalone ? './api/book/' : '/api/book/';
  const instantCov = (isStandalone && b.cover && typeof window.getInstantCoverUrl === 'function')
    ? window.getInstantCoverUrl(b.id)
    : '';
  let cov;
  if (b.cover) {
    if (instantCov) {
      cov = `<img class="cov-img ready instant" src="${instantCov}" alt="" decoding="sync"/>`;
    } else if (isStandalone) {
      cov = `<div class="fallback">${esc(cleanTitle).slice(0, 26)}</div><img class="cov-img" src="${apiBookPrefix}${encodeURIComponent(b.id)}/cover?w=260" alt="" decoding="async" onload="this.classList.add('ready')" onerror="this.classList.remove('ready')"/>`;
    } else {
      cov = `<div class="fallback">${esc(cleanTitle).slice(0, 26)}</div><img class="cov-img" src="${apiBookPrefix}${encodeURIComponent(b.id)}/cover?w=360" alt="" loading="lazy" decoding="async" onload="this.classList.add('ready')" onerror="this.classList.remove('ready')"/>`;
    }
  } else {
    cov = `<div class="fallback">${esc(cleanTitle).slice(0, 30)}</div>`;
  }
  const cachedTitleBadge = (isStandalone && b.cached)
    ? `<span class="cached-mark" title="已缓存" aria-label="已缓存"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.35"/><path d="M5.15 8.15l1.9 1.9 3.8-3.9"/></svg></span>`
    : '';
  return `<div class="card${picked.has(b.id) ? ' picked' : ''}${b.pinned ? ' pinned' : ''}" data-id="${esc(b.id)}">
    <div class="cover">${cov}<span class="tag">${esc(kindName)}</span>
      ${picking ? `<span class="tick">${picked.has(b.id) ? '✓' : ''}</span>` : `
      ${b.pinned ? `<span class="pin on" aria-label="已置顶"><svg viewBox="0 0 24 24"><path d="M12 17v5M9 3h6l1 7 3 2v2H5v-2l3-2z"/></svg></span>` : ''}
      <button class="more" title="改名 / 置顶 / 重新关联源文件">⋯</button>
      <button class="del" title="移到回收站">✕</button>`}
      ${b.srcOk === false ? '<span class="warn-src">源文件失联</span>' : ''}
    </div>
    <h3 title="${esc(cleanTitle)}">${b.pinned ? '<span class="pin-label">置顶 · </span>' : ''}${cachedTitleBadge}${esc(cleanTitle)}</h3>
  </div>`;
}

function updateLibraryLoader() {
  const loader = $('#libraryPager');
  const total = libraryRenderedList.length;
  const hasMore = libraryRenderedCount < total;
  if (libraryScrollObserver) libraryScrollObserver.disconnect();
  if (!total) {
    loader.hidden = true;
    loader.innerHTML = '';
    return;
  }
  if (hasMore) {
    loader.hidden = false;
    loader.innerHTML = '<button class="btn tiny ghost" id="libraryLoadMore">继续展开更多（已显示 ' + libraryRenderedCount + ' / ' + total + ' 本）</button>';
    $('#libraryLoadMore').onclick = () => appendMoreBooks();
    if ('IntersectionObserver' in window) {
      if (!libraryScrollObserver) {
        libraryScrollObserver = new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting)) appendMoreBooks();
        }, { rootMargin: '600px 0px' });
      }
      libraryScrollObserver.observe(loader);
    }
  } else if (total > libraryBatchSize) {
    loader.hidden = false;
    loader.innerHTML = '<span class="muted">已显示全部 ' + total + ' 本</span>';
  } else {
    loader.hidden = true;
    loader.innerHTML = '';
  }
}

function appendMoreBooks() {
  if (H.dataset.view !== 'library') return;
  if (libraryRenderedCount >= libraryRenderedList.length) return;
  const nextCount = Math.min(libraryRenderedList.length, libraryRenderedCount + libraryBatchSize);
  const chunk = libraryRenderedList.slice(libraryRenderedCount, nextCount);
  $('#grid').insertAdjacentHTML('beforeend', chunk.map(renderBookCard).join(''));
  libraryRenderedCount = nextCount;
  libraryShownCount = Math.max(libraryShownCount, nextCount);
  updateLibraryLoader();
  rememberLibraryView();
  if (picking) refreshPickBar();
  if (typeof window.onJingduLibraryRendered === 'function') window.onJingduLibraryRendered();
}

$('#grid').onclick = e => {
  const c = e.target.closest('.card');
  if (!c) return;
  const b = libraryCache.find(x => x.id === c.dataset.id);
  if (!b) return;
  // 多选模式下，点卡片＝勾选，不打开书
  if (picking) {
    e.preventDefault();
    picked.has(b.id) ? picked.delete(b.id) : picked.add(b.id);
    c.classList.toggle('picked', picked.has(b.id));
    const tick = c.querySelector('.tick');
    if (tick) tick.textContent = picked.has(b.id) ? '✓' : '';
    refreshPickBar();
    return;
  }
  if (e.target.classList.contains('del')) {
    e.stopPropagation();
    if (!confirm(`把《${b.title}》移到回收站？\n\n笔记会保留：以后重新导入同一本书，划线批注会自动接回来。\n回收站里 30 天后自动清理，期间随时可以恢复。`)) return;
    api('/api/book/' + encodeURIComponent(b.id), { method: 'DELETE' })
      .then(() => { toast('已移到回收站'); loadLibrary(); })
      .catch(err => toast(err.message, 5000));
    return;
  }
  if (e.target.classList.contains('more')) { e.stopPropagation(); relinkMenu(b); return; }
  openBook(b.id).catch(err => toast(err.message, 4500));
};

function renderLibrary() {
  if (picked.size) {
    const validIds = new Set(libraryCache.map(x => x.id));
    for (const pid of [...picked]) {
      if (!validIds.has(pid)) picked.delete(pid);
    }
  }
  const filters = JSON.stringify([$('#libSearch').value, $('#kindFilter').value, $('#libSort').value]);
  if (lastLibraryFilters !== null && lastLibraryFilters !== filters) libraryShownCount = libraryBatchSize;
  lastLibraryFilters = filters;
  const list = visibleBooks();
  const cmpMap = {
    // 最近阅读（默认）：按 max(最近阅读, 导入时间) 倒序，确保新导入的书自动排在置顶书后面最前面
    last: (a, b) => Math.max(b.last || 0, b.added || 0) - Math.max(a.last || 0, a.added || 0) || (b.added || 0) - (a.added || 0),
    added: (a, b) => (b.added || 0) - (a.added || 0),
    title: (a, b) => (a.title || '').localeCompare(b.title || '', 'zh')
  };
  const cmp = cmpMap[$('#libSort').value] || cmpMap.last;
  list.sort((a,b) => Number(b.pinned) - Number(a.pinned) || (cmp ? cmp(a,b) : 0));
  libraryRenderedList = list;

  $('#libEmpty').hidden = list.length > 0;
  $('#libEmpty').textContent = libraryCache.length ? '没有符合筛选条件的书' : '书库还是空的 · 拖一本书进来试试';
  if (!libraryCache.length && !(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) {
    $('#dropzone').hidden = false;
  }
  const showCount = Math.min(list.length, Math.max(libraryBatchSize, libraryShownCount));
  $('#grid').classList.remove('book-list');
  $('#grid').innerHTML = list.slice(0, showCount).map(renderBookCard).join('');
  libraryRenderedCount = showCount;
  updateLibraryLoader();
  rememberLibraryView();
  if (picking) refreshPickBar();
  if (typeof window.onJingduLibraryRendered === 'function') window.onJingduLibraryRendered();
}

/* 书的小菜单：改名 / 重新关联源文件 */
function relinkMenu(b) {
  modal(b.title, `
    <h4 style="margin:0 0 .5em;font-size:.82em;letter-spacing:.16em;color:var(--muted)">书名</h4>
    <div class="ctl row" style="grid-template-columns:3.6em 1fr;margin-bottom:.4em">
      <label>书名</label><input class="inp" id="bmTitle" value="${esc(b.title)}"/>
    </div>
    <div class="ctl row" style="grid-template-columns:3.6em 1fr">
      <label>作者</label><input class="inp" id="bmAuthor" value="${esc(b.author || '')}" placeholder="可留空"/>
    </div>
    <div style="text-align:right;margin:.6em 0 1.4em"><button class="btn tiny" id="bmRename">保存</button></div>

    <div class="book-preferences">
      <span class="muted" style="font-size:.88em">${b.pinned ? '已置顶在书架最前' : '置顶后会排在书架最前面'}</span>
      <button id="bmPinToggle" class="btn tiny ${b.pinned ? 'ghost' : ''}">${b.pinned ? '取消置顶' : '置顶本书'}</button>
    </div>
    <h4 style="margin:0 0 .5em;font-size:.82em;letter-spacing:.16em;color:var(--muted)">源文件</h4>
    <p class="muted" style="font-size:.85em;margin:0 0 .6em;word-break:break-all">
      ${b.srcOk === false
      ? '⚠ 原来的文件已经不在了。PDF 的「原页」功能需要它；重新指过去即可。'
      : '文件在位。若你挪动过它，可以在这里重新指定。'}
    </p>
    <div style="display:flex;gap:.5em">
      <input class="inp" id="bmPath" placeholder="D:\\...\\书.epub"/>
      <button class="btn tiny" id="bmRelink">重新关联</button>
    </div>`);
  $('#bmPinToggle').onclick = async () => {
    $('#modal').hidden = true;
    await toggleBookPin(b);
  };
  $('#bmRename').onclick = async () => {
    const title = $('#bmTitle').value.trim();
    if (!title) return toast('书名不能为空');
    try {
      await api('/api/book/' + encodeURIComponent(b.id) + '/rename', {
        method: 'POST', body: JSON.stringify({ title, author: $('#bmAuthor').value.trim() })
      });
      $('#modal').hidden = true; toast('已改名'); loadLibrary();
    } catch (e) { toast(e.message, 3000); }
  };
  $('#bmRelink').onclick = async () => {
    const p = $('#bmPath').value.trim();
    if (!p) return toast('先填路径');
    try {
      await api('/api/book/' + encodeURIComponent(b.id) + '/relink', { method: 'POST', body: JSON.stringify({ path: p }) });
      $('#modal').hidden = true; toast('已重新关联'); loadLibrary();
    } catch (e) { toast(e.message, 3500); }
  };
}

/* 回收站 */
async function showTrash() {
  let r;
  try { r = await api('/api/trash'); }
  catch (e) { return toast(e.message, 4000); }
  const rows = r.items.length ? r.items.map(t => `
    <div style="display:flex;align-items:center;gap:.7em;padding:.7em 0;border-bottom:1px solid var(--line)">
      <div style="flex:1;min-width:0">
        <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.title)}</div>
        <div class="muted" style="font-size:.8em">${esc(t.when.replace(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2}).*$/, '$1-$2-$3 $4:$5'))}${t.author ? ' · ' + esc(t.author) : ''}</div>
      </div>
      <button class="btn tiny" data-restore="${esc(t.name)}">恢复</button>
      <button class="btn tiny ghost" data-purge="${esc(t.name)}">彻底删除</button>
    </div>`).join('') : '<div class="empty">回收站是空的</div>';
  modal('回收站', `<p class="muted" style="margin-top:0;font-size:.88em">删掉的书先放这里，30 天后自动清理。笔记始终保留在 <code>笔记\\</code> 里，重新导入同一本书会自动接回。</p>${rows}
    ${r.items.length ? '<div style="text-align:right;margin-top:1em"><button class="btn tiny ghost" id="trPurgeAll">清空回收站</button></div>' : ''}`);
  $$('#modalBody [data-restore]').forEach(el => el.onclick = async () => {
    try {
      await api('/api/trash/restore', { method: 'POST', body: JSON.stringify({ name: el.dataset.restore }) });
      toast('已恢复'); closeModal(); loadLibrary();
    } catch (e) { toast(e.message, 4000); }
  });
  $$('#modalBody [data-purge]').forEach(el => el.onclick = async () => {
    if (!confirm('彻底删除后无法恢复，确定？')) return;
    try {
      await api('/api/trash/' + encodeURIComponent(el.dataset.purge), { method: 'DELETE' });
      showTrash();
    } catch (e) { toast(e.message, 4000); }
  });
  const pa = $('#trPurgeAll');
  if (pa) pa.onclick = async () => {
    if (!confirm('清空回收站？无法恢复。')) return;
    try {
      await api('/api/trash/purge', { method: 'POST', body: '{}' });
      showTrash(); loadLibrary();
    } catch (e) { toast(e.message, 4000); }
  };
}
$('#btnTrash').onclick = showTrash;

/* 清缓存：只清能随时重建的东西，书和笔记不动 */
const mb = n => (n / 1048576).toFixed(1) + ' MB';
async function showCache() {
  let c;
  try { c = await api('/api/cache'); }
  catch (e) { return toast(e.message, 4000); }
  const rows = [
    ['cloud', '云同步冗余包缓存', c.cloud || 0, '已同步上云后的本地临时包（清理不影响云盘与签名指纹）'],
    ['tts', '朗读语音缓存', c.tts || 0, '本地合成的语音片段，清理后需要时自动重新合成'],
    ['pages', '扫描件原页图', c.pages, '按需渲染出来的页面图片，删了下次翻到再生成'],
    ['inbox', '收件箱里的原文件', c.inbox, '拖拽导入时留下的副本，书已经在书库里了'],
    ['exports', '简体 EPUB 导出副本', c.exports || 0, '「另存简体 EPUB」留在工作目录里的副本，需要时可再生成'],
    ['trash', '回收站', c.trash, '删掉的书（删了就真没了，笔记仍然保留）'],
    ['mem', '内存里的搜索索引', c.mem, '搜索用的正文缓存，清掉下次搜索会重读一次盘']
  ];
  const totalBytes = (c.cloud || 0) + (c.tts || 0) + c.pages + c.inbox + (c.exports || 0) + c.trash + c.mem;
  modal('清缓存', `<p class="muted" style="margin-top:0;font-size:.9em">这些都是可以随时重建的，<b>书和笔记不受影响</b>。</p>
    ${rows.map(([k, name, size, note]) => `
      <div style="display:flex;align-items:center;gap:.7em;padding:.7em 0;border-bottom:1px solid var(--line)">
        <div style="flex:1;min-width:0"><div>${name} <b>${mb(size)}</b></div>
          <div class="muted" style="font-size:.8em">${note}</div></div>
        <button class="btn tiny ghost" data-clear="${k}" ${size ? '' : 'disabled'}>清理</button>
      </div>`).join('')}
    <div style="text-align:right;margin-top:1em">
      <button class="btn tiny" id="clrAll">全部清理（共 ${mb(totalBytes)}）</button>
    </div>`);
  const doClear = async what => {
    try {
      const r = await api('/api/cache', { method: 'POST', body: JSON.stringify({ what }) });
      const retainedCnt = Array.isArray(r.retained) ? r.retained.length : 0;
      toast(retainedCnt
        ? `已清出 ${mb(r.freed)}（保留 ${retainedCnt} 本尚未完成归档的 PDF 原件以保护原页）`
        : '已清出 ' + mb(r.freed), retainedCnt ? 4200 : 2400);
      showCache(); loadLibrary();
    } catch (e) { toast(e.message, 4000); }
  };
  $$('#modalBody [data-clear]').forEach(el => el.onclick = () => doClear(el.dataset.clear));
  $('#clrAll').onclick = () => { if (confirm('全部清理？回收站里的书会被彻底删除。')) doClear('all'); };
}
$('#btnCache').onclick = () => {
  if ((typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) && typeof window.openMobileCacheModal === 'function') {
    window.openMobileCacheModal();
  } else {
    showCache();
  }
};
$('#libSearch').addEventListener('input', renderLibrary);
$('#pickFiltered').onclick = () => { visibleBooks().forEach(item => picked.add(item.id)); renderLibrary(); };
$('#kindFilter').addEventListener('change', renderLibrary);
$('#libSort').addEventListener('change', renderLibrary);
$('#btnGlobalSearch').onclick = () => { $('#searchScope').value = 'all'; openPanel('searchPanel'); };

/* ── 导入 ── */
const log = (html, cls) => {
  const box = $('#importLog'); box.hidden = false;
  const d = document.createElement('div');
  d.className = cls || ''; d.innerHTML = html;
  const rt = d.querySelector('.retry');
  if (rt) rt.onclick = () => { rt.disabled = true; runImport({ paths: [rt.dataset.p], skip_existing: false }); };
  box.appendChild(d); box.scrollTop = box.scrollHeight;
};

async function uploadFiles(files) {
  const paths = [];
  for (const f of files) {
    log(`上传 ${esc(f.name)}（${(f.size / 1048576).toFixed(1)} MB）…`);
    try {
      const r = await api('/api/upload', {
        method: 'POST', body: f,
        headers: { 'X-Filename': encodeURIComponent(f.name) }
      });
      paths.push(r.path);
    } catch (e) { log(esc(f.name) + '：' + esc(e.message), 'bad'); }
  }
  if (paths.length) runImport({ paths, ...importOpts() });
}

async function runImport(payload, confirmed = false) {
  if (!confirmed) return previewImport(payload);
  let job;
  try { job = await api('/api/import', { method: 'POST', body: JSON.stringify(payload) }); }
  catch (e) { log(esc(e.message), 'bad'); return; }
  if (job.note) log(esc(job.note), 'bad');   // 比如"超过单次上限，剩下的请再导一次"
  followJob(job.id);
}

/* 盯着一个导入任务。从系统双击或右键「用静读打开」大体积新书时直接展示极简阅读加载面，
   导完无缝切入正文，不再中转闪现书架页。 */
async function followJob(jobId, openWhenDone, bookLabel = '') {
  let line = null;
  if (openWhenDone) {
    H.dataset.view = 'reader';
    $('#library').hidden = true;
    $('#reader').hidden = false;
    $('#tbTitle').textContent = bookLabel || '正在打开…';
    doc.innerHTML = `<div class="empty" style="padding:18vh 1.5em">
      <div style="font-size:1.08em;color:var(--fg);margin-bottom:.55em">正在打开${bookLabel ? '《' + esc(bookLabel) + '》' : '电子书'}…</div>
      <div class="muted" id="directOpenStat" style="font-size:.9em">正在解析章节与排版…</div>
    </div>`;
  } else {
    line = document.createElement('div');
    line.className = 'warn';
    $('#importLog').hidden = false;
    $('#importLog').appendChild(line);
  }
  const seen = new Set();
  const tick = async () => {
    let j;
    try { j = await api('/api/job/' + jobId); }
    catch (e) {
      if (openWhenDone) {
        const st = $('#directOpenStat');
        if (st) st.textContent = '连不上服务：' + e.message;
      } else if (line) {
        line.textContent = '连不上服务：' + e.message;
      }
      return;
    }
    const statusText = j.finished ? ''
      : `处理中 ${j.done}/${j.total}${j.skipped ? '（跳过 ' + j.skipped + ' 本已有的）' : ''}　${j.current}　${j.msg}`;
    if (openWhenDone) {
      const st = $('#directOpenStat');
      if (st && statusText) st.textContent = j.msg || j.current || statusText;
    } else if (line) {
      line.textContent = statusText;
    }
    j.results.forEach((r, i) => {
      if (seen.has(i)) return; seen.add(i);
      if (!openWhenDone || !r.ok) {
        if (r.ok) log(`《${esc(r.title)}》 · ${r.chapters} 节${r.note ? '　<span class="warn">' + esc(r.note) + '</span>' : ''}`, 'ok');
        else log(`${esc(r.file)}：${esc(r.error)}` +
          (r.path ? ` <button class="btn tiny ghost retry" data-p="${esc(r.path)}">重试</button>` : ''), 'bad');
      }
    });
    if (j.finished) {
      if (line) line.remove();
      libraryShownCount = libraryBatchSize;
      if (openWhenDone) {
        const first = j.results.find(r => r.ok);
        if (first) {
          await openBook(first.id).catch(err => toast(err.message, 4500));
          setTimeout(() => { loadLibrary().catch(() => {}); }, 450);
        } else {
          H.dataset.view = 'library';
          $('#reader').hidden = true;
          $('#library').hidden = false;
          doc.replaceChildren();
          loadLibrary();
          toast('这本没能导进来，看上面的原因', 4000);
        }
      } else {
        loadLibrary();
        toast('导入完成');
      }
    } else {
      setTimeout(tick, openWhenDone ? 120 : 180);
    }
  };
  tick();
}

$('#btnImport').onclick = () => {
  const dzEl = $('#dropzone');
  if (dzEl && dzEl.hidden) {
    dzEl.hidden = false;
  } else {
    $('#filePicker').click();
  }
};
const btnPickFiles = $('#btnPickFiles');
if (btnPickFiles) btnPickFiles.onclick = () => $('#filePicker').click();
const btnMobileCache = $('#btnMobileCache');
if (btnMobileCache) btnMobileCache.onclick = () => {
  if (typeof window.openMobileCacheModal === 'function') window.openMobileCacheModal();
  else showCache();
};
const btnHideDz = $('#btnHideDropzone');
if (btnHideDz) btnHideDz.onclick = () => { $('#dropzone').hidden = true; };
$('#filePicker').onchange = e => { uploadFiles([...e.target.files]); e.target.value = ''; };
const importOpts = () => ({
  skip_existing: $('#optSkipExisting').checked
});
$('#btnPathImport').onclick = () => {
  const p = $('#pathInput').value.trim();
  if (!p) return toast('先填个路径');
  runImport({ dir: p, deep: $('#deepScan').checked, ...importOpts() });
};
$('#pathInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btnPathImport').click(); });

const dz = $('#dropzone');
['dragenter', 'dragover'].forEach(ev => document.addEventListener(ev, e => {
  if (H.dataset.view !== 'library') return;
  if (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) return;
  e.preventDefault();
  dz.hidden = false;
  dz.classList.add('hot');
}));
['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => {
  e.preventDefault();
  if (ev === 'dragleave' && e.relatedTarget) return;
  dz.classList.remove('hot');
}));
document.addEventListener('drop', e => {
  if (H.dataset.view !== 'library') return;
  e.preventDefault();
  const files = [...(e.dataTransfer.files || [])];
  if (files.length) uploadFiles(files);
});

/* ══════════════ 启动 ══════════════ */
initParagraphEditor();
initShareCard();
(async function init() {
  const isStandalone = typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE;
  const urlParams = new URLSearchParams(location.search);
  const job = urlParams.get('job') || '';
  const jobBookName = urlParams.get('name') || '';
  const hashMatch = (location.hash || '').match(/^#\/book\/(.+)$/);
  let directBid = '';
  if (hashMatch) {
    try { directBid = decodeURIComponent(hashMatch[1]); } catch { directBid = ''; }
  }
  const isDirectReaderBoot = !!(directBid || job);

  // 1. 首帧 0ms 先套用本机 localStorage 排版与主题，彻底消除白屏/亮暗闪烁
  const normalizeLoadedSettings = target => {
    if (target.measure !== undefined || target.width !== undefined) {
      const w = innerWidth || 1280;
      const want = (target.measure || 34) * (target.fs || 20);
      const pct = Math.round(Math.max(0, Math.min(46, (1 - want / w) / 2 * 100)) * 2) / 2;
      if (target.width !== 'margin') { target.padL = pct; target.padR = pct; }
    }
    for (const k of Object.keys(target)) if (!(k in DEF)) delete target[k];
  };
  let localCachedSet = null;
  try {
    localCachedSet = JSON.parse(localStorage.getItem('jingdu.settings') || 'null');
    S = { ...DEF, ...(localCachedSet || {}) };
    normalizeLoadedSettings(S);
  } catch { S = { ...DEF }; }

  if (isDirectReaderBoot) {
    H.dataset.view = 'reader';
    $('#library').hidden = true;
    $('#reader').hidden = false;
  }

  initPanel();
  initReadingPreferences();
  applySettings();
  initNoteSync();
  initSearch();
  initNavigation();

  // 手机通过 ?k=密钥 首次进入后已种好 HttpOnly Cookie，或双击带入临时 ?job= 参数，统一清理地址栏
  if (urlParams.has('k') || urlParams.has('job') || urlParams.has('open') || urlParams.has('name')) {
    urlParams.delete('k');
    urlParams.delete('job');
    urlParams.delete('open');
    urlParams.delete('name');
    const clean = location.pathname + (urlParams.size ? '?' + urlParams : '') + location.hash;
    history.replaceState(null, '', clean);
  }

  window.addEventListener('hashchange', () => {
    if (suppressHashRoute > 0) { suppressHashRoute = Math.max(0, suppressHashRoute - 1); return; }
    const hm = (location.hash || '').match(/^#\/book\/(.+)$/);
    if (hm) {
      let targetId = '';
      try { targetId = decodeURIComponent(hm[1]); } catch { return; }
      if (targetId && (!book || book.id !== targetId)) openBook(targetId).catch(() => {});
    } else if (H.dataset.view === 'reader') {
      toLibrary();
    }
  });

  // 后台异步对账服务端全局设置（与打开书籍/书架完全并行，零串行阻塞）
  const syncRemoteSettings = api('/api/settings').then(remote => {
    if (!remote || !Object.keys(remote).length) return;
    if (!isStandalone && !localStorage.getItem('jingdu.pc.unifiedTypeMigrated.v1')) {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('jingdu.book-settings.')) localStorage.removeItem(k);
      }
      localStorage.setItem('jingdu.settings', JSON.stringify(remote));
      localStorage.setItem('jingdu.pc.unifiedTypeMigrated.v1', '1');
    }
    const merged = isStandalone
      ? { ...DEF, ...remote, ...(localCachedSet || {}) }
      : { ...DEF, ...(localCachedSet || {}), ...remote };
    normalizeLoadedSettings(merged);
    if (!isStandalone) {
      try { localStorage.setItem('jingdu.settings', JSON.stringify(merged)); } catch {}
    }
    if (JSON.stringify(merged) !== JSON.stringify(S)) {
      S = merged;
      if (typeof defaultReadingSettings !== 'undefined') defaultReadingSettings = { ...S };
      applySettings();
    }
  }).catch(() => {});

  // 2. 直达阅读模式（双击电子书）：跳过首屏书架渲染与几十张封面并发争抢，直接秒开正文！
  if (job) {
    followJob(job, true, jobBookName);
    loadT2SMap();
    return;
  }
  if (directBid) {
    try {
      await openBook(directBid);
    } catch {
      H.dataset.view = 'library';
      $('#reader').hidden = true;
      $('#library').hidden = false;
      await loadLibrary();
    }
    setTimeout(() => {
      loadLibrary().catch(() => {});
      loadT2SMap();
    }, 450);
    return;
  }

  // 3. 常规书架首页启动：设置对账与书架列表并行拉取
  const initialLibraryPosition = { ...libraryViewState };
  await Promise.all([loadLibrary(), syncRemoteSettings]);
  libraryViewState = initialLibraryPosition;
  restoreLibraryScroll();
  loadT2SMap();
})();
