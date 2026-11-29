/* ══════════════ 静读 · 云盘同步与手机离线引擎 (cloud.js) ══════════════
 * 双模合一：
 * - 电脑本地模式（连 server.py）：提供「☁ 云同步」配置面板、OAuth 一键连接、实时上传进度、
 *   手机静态站点包导出、配对码复制，以及切回窗口时的跨设备进度续读提醒。
 * - 手机独立 PWA 模式（JINGDU_CLOUD_ONLY）：完全脱离电脑运行，由 IndexedDB 承载本地书库、
 *   章节、图片、全文搜索与离线笔记队列，通过 Google Drive REST API v3 双向无冲突同步。
 */
'use strict';

const IS_CLOUD_STANDALONE = !!window.JINGDU_CLOUD_ONLY ||
  document.querySelector('meta[name="jingdu-cloud-only"]')?.content === '1';

(() => {
  const DB_NAME = 'jingdu-cloud-v1';
  const DB_VERSION = 1;
  const AUTH_LS_KEY = 'jingdu.cloud.auth.v1';
  const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
  const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
  const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

  // 与 server.py 完全一致的繁简特殊词修正表（保持逐字等长、绝不错位划线偏移）
  const GAN_KEEP = ['乾隆', '乾坤', '乾嘉', '乾德', '乾元', '乾陵'];
  const SIMP_FIX = [
    ['着作', '著作'], ['着名', '著名'], ['显着', '显著'], ['名着', '名著'],
    ['专着', '专著'], ['编着', '编著'], ['论着', '论著'], ['原着', '原著'],
    ['巨着', '巨著'], ['钜着', '巨著'], ['土着', '土著'], ['着述', '著述'],
    ['着录', '著录'], ['着者', '著者'], ['着有', '著有'], ['遗着', '遗著'],
    ['着书', '著书'], ['着称', '著称'], ['昭着', '昭著'], ['卓着', '卓著']
  ];

  const rawFetch = window.fetch.bind(window);
  let t2sCharMap = null;
  let t2sRawPayload = null;

  function normSec(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 1e11 ? n / 1000 : n;
  }

  function normMs(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  }

  function fmtTime(secOrMs) {
    const ms = normMs(secOrMs);
    if (!ms) return '尚未同步';
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtMB(bytes) {
    return (Number(bytes || 0) / 1048576).toFixed(1) + ' MB';
  }

  async function ensureT2SLoaded() {
    if (t2sCharMap) return t2sCharMap;
    try {
      const r = await rawFetch('./web/t2s-map.json');
      if (r.ok) {
        const d = await r.json();
        t2sRawPayload = d;
        if (d && d.t && d.s && d.t.length === d.s.length) {
          const m = new Map();
          for (let i = 0; i < d.t.length; i++) m.set(d.t[i], d.s[i]);
          t2sCharMap = m;
        }
      }
    } catch { }
    if (!t2sCharMap) t2sCharMap = new Map();
    return t2sCharMap;
  }

  function cloudToSimp(str) {
    if (!str || !t2sCharMap || !t2sCharMap.size) return str || '';
    let s = String(str);
    const hasGan = s.includes('乾');
    if (hasGan) {
      for (const w of GAN_KEEP) s = s.split(w).join('\x00' + w.slice(1));
    }
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      out += t2sCharMap.get(ch) || ch;
    }
    if (hasGan) {
      for (const w of GAN_KEEP) out = out.split('\x00' + w.slice(1)).join(w);
    }
    if (out.includes('着')) {
      for (const [a, b] of SIMP_FIX) out = out.split(a).join(b);
    }
    return out.length === str.length ? out : str;
  }

  function cloudSimpHtml(htmlStr) {
    if (!htmlStr) return '';
    return String(htmlStr).split(/(<[^>]*>)/g)
      .map(part => part.startsWith('<') ? part : cloudToSimp(part))
      .join('');
  }

  /* ══════════════════════ IndexedDB 存储层（含内存兜底，兼容无痕浏览与冷启动） ══════════════════════ */
  let dbInst = null;
  const memFallback = {
    kv: new Map(), covers: new Map(), books: new Map(),
    chapters: new Map(), assets: new Map(), texts: new Map(), notes: new Map()
  };
  let useMemFallback = false;

  function openCloudDB() {
    if (useMemFallback) return Promise.resolve(null);
    if (dbInst) return dbInst;
    if (typeof indexedDB === 'undefined') {
      useMemFallback = true;
      return Promise.resolve(null);
    }
    dbInst = new Promise(resolve => {
      let settled = false;
      const fallbackTimer = setTimeout(() => {
        if (!settled) { settled = true; useMemFallback = true; dbInst = null; resolve(null); }
      }, 2500);
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const name of ['kv', 'covers', 'books', 'chapters', 'assets', 'texts', 'notes']) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
          }
        };
        req.onsuccess = () => {
          clearTimeout(fallbackTimer);
          const db = req.result;
          db.onclose = () => { dbInst = null; };
          db.onversionchange = () => { try { db.close(); } catch { } dbInst = null; };
          if (!settled) { settled = true; resolve(db); }
        };
        req.onerror = () => {
          clearTimeout(fallbackTimer);
          if (!settled) { settled = true; useMemFallback = true; dbInst = null; resolve(null); }
        };
        req.onblocked = () => {
          clearTimeout(fallbackTimer);
          if (!settled) { settled = true; useMemFallback = true; dbInst = null; resolve(null); }
        };
      } catch {
        clearTimeout(fallbackTimer);
        settled = true; useMemFallback = true; dbInst = null; resolve(null);
      }
    });
    return dbInst;
  }

  async function idbGet(store, key, retried = false) {
    const db = await openCloudDB();
    if (!db) return memFallback[store]?.get(key);
    try {
      return await new Promise((res, rej) => {
        const req = db.transaction(store, 'readonly').objectStore(store).get(key);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
    } catch (err) {
      if (!retried && /InvalidStateError|closing/i.test(String(err?.name || err?.message || ''))) {
        dbInst = null;
        return idbGet(store, key, true);
      }
      return memFallback[store]?.get(key);
    }
  }

  const noteWriteLocks = new Map();
  function withNoteLock(bid, fn) {
    const prev = noteWriteLocks.get(bid) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    noteWriteLocks.set(bid, next);
    next.finally(() => {
      if (noteWriteLocks.get(bid) === next) noteWriteLocks.delete(bid);
    });
    return next;
  }

  async function idbSet(store, key, val, retried = false) {
    memFallback[store]?.set(key, val);
    const db = await openCloudDB();
    if (!db) return;
    try {
      await new Promise((res, rej) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(val, key);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => rej(tx.error || new Error('IndexedDB transaction aborted'));
      });
    } catch (err) {
      const msg = String(err?.name || err?.message || '');
      if (!retried && /InvalidStateError|closing/i.test(msg)) {
        dbInst = null;
        return idbSet(store, key, val, true);
      }
      if (/QuotaExceeded/i.test(msg) && typeof toast === 'function') {
        toast('手机本地存储空间不足，请点书架右上角扫帚清理离线缓存', 4200);
      }
    }
  }

  async function idbGetAllKeys(store, retried = false) {
    const db = await openCloudDB();
    if (!db) return [...(memFallback[store]?.keys() || [])];
    try {
      return await new Promise((res, rej) => {
        const req = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
        req.onsuccess = () => res(req.result || []);
        req.onerror = () => rej(req.error);
      });
    } catch (err) {
      if (!retried && /InvalidStateError|closing/i.test(String(err?.name || err?.message || ''))) {
        dbInst = null;
        return idbGetAllKeys(store, true);
      }
      return [...(memFallback[store]?.keys() || [])];
    }
  }

  const coverUrlMap = new Map(); // bid -> objectURL（常驻内存，保证手机书架切回/重绘时封面 0ms 同步直出）
  const blobUrlCache = new Map();
  let coversPreloaded = false;

  function registerCoverBlob(bid, blob) {
    if (!bid || !blob) return '';
    const old = coverUrlMap.get(bid);
    if (old) {
      try { URL.revokeObjectURL(old); } catch { }
    }
    const url = URL.createObjectURL(blob);
    coverUrlMap.set(bid, url);
    blobUrlCache.set(`${bid}/cover`, url);
    // 原地热更新书架上已挂载的该书封面节点，无需推倒重绘整个书架
    if (typeof CSS !== 'undefined' && CSS.escape) {
      document.querySelectorAll(`.card[data-id="${CSS.escape(bid)}"] img.cov-img`).forEach(img => {
        img.src = url;
        img.classList.add('ready', 'instant');
      });
    }
    return url;
  }

  async function preloadAllCoversFromIDB() {
    if (coversPreloaded) return;
    coversPreloaded = true;
    const db = await openCloudDB();
    if (!db) {
      for (const [bid, rec] of (memFallback.covers?.entries() || [])) {
        if (rec?.blob) registerCoverBlob(String(bid), rec.blob);
      }
      return;
    }
    await new Promise(resolve => {
      try {
        const tx = db.transaction('covers', 'readonly');
        const req = tx.objectStore('covers').openCursor();
        req.onsuccess = e => {
          const cur = e.target.result;
          if (!cur) return;
          if (cur.value?.blob && !coverUrlMap.has(String(cur.key))) {
            const u = URL.createObjectURL(cur.value.blob);
            coverUrlMap.set(String(cur.key), u);
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  window.getInstantCoverUrl = bid => coverUrlMap.get(String(bid)) || '';

  async function idbClearBooksOnly(keepBids = new Set()) {
    const keep = keepBids instanceof Set ? keepBids : new Set(keepBids || []);
    if (!keep.size) {
      for (const s of ['books', 'chapters', 'assets', 'texts']) memFallback[s]?.clear();
      const db = await openCloudDB();
      if (!db) return;
      return new Promise((res, rej) => {
        const tx = db.transaction(['books', 'chapters', 'assets', 'texts'], 'readwrite');
        for (const s of ['books', 'chapters', 'assets', 'texts']) tx.objectStore(s).clear();
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    }
    const db = await openCloudDB();
    if (!db) return;
    await new Promise((res, rej) => {
      const tx = db.transaction(['books', 'chapters', 'assets', 'texts'], 'readwrite');
      const delByPrefix = (storeName, matchBid) => {
        const st = tx.objectStore(storeName);
        const r = st.openKeyCursor();
        r.onsuccess = e => {
          const c = e.target.result;
          if (!c) return;
          const k = String(c.key);
          if (!matchBid(k)) st.delete(c.key);
          c.continue();
        };
      };
      delByPrefix('books', k => keep.has(k));
      delByPrefix('texts', k => keep.has(k));
      delByPrefix('chapters', k => keep.has(k.split(':')[0]));
      delByPrefix('assets', k => keep.has(k.split('/')[0]));
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }

  async function idbClearCoversOnly() {
    for (const u of coverUrlMap.values()) {
      try { URL.revokeObjectURL(u); } catch { }
    }
    coverUrlMap.clear();
    for (const [k, u] of [...blobUrlCache.entries()]) {
      if (k.endsWith('/cover')) {
        try { URL.revokeObjectURL(u); } catch { }
        blobUrlCache.delete(k);
      }
    }
    memFallback.covers?.clear();
    const db = await openCloudDB();
    if (!db) return;
    await new Promise((res, rej) => {
      const tx = db.transaction(['covers', 'kv'], 'readwrite');
      tx.objectStore('covers').clear();
      tx.objectStore('kv').delete('coversHash');
      tx.objectStore('kv').delete('coversMd5');
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }

  /* ══════════════════════ JDBK v1 二进制打包与解包器 ══════════════════════ */
  async function gzipBytes(u8) {
    if (typeof CompressionStream === 'undefined') return { bytes: u8, gzip: false };
    const stream = new Blob([u8]).stream().pipeThrough(new CompressionStream('gzip'));
    return { bytes: new Uint8Array(await new Response(stream).arrayBuffer()), gzip: true };
  }

  function packJdbkBuffer(manifestObj, blobs) {
    const filesMeta = [];
    let offset = 0;
    const byteChunks = [];
    for (const [meta, rawBytes] of blobs) {
      const u8 = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
      filesMeta.push({ ...meta, offset, length: u8.byteLength });
      byteChunks.push(u8);
      offset += u8.byteLength;
    }
    const headerBytes = new TextEncoder().encode(JSON.stringify({ ...manifestObj, files: filesMeta }));
    const totalLen = 12 + headerBytes.byteLength + offset;
    const out = new Uint8Array(totalLen);
    out.set([0x4a, 0x44, 0x42, 0x4b, 0x01, 0x00, 0x00, 0x00], 0);
    new DataView(out.buffer).setUint32(8, headerBytes.byteLength, true);
    out.set(headerBytes, 12);
    let pos = 12 + headerBytes.byteLength;
    for (const c of byteChunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  }

  async function sha256HexShort(u8, len = 24) {
    const digest = await crypto.subtle.digest('SHA-256', u8);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, len);
  }

  const MAX_GUNZIP_BYTES = 32 * 1024 * 1024;
  async function gunzipBytes(u8, maxBytes = MAX_GUNZIP_BYTES) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前系统浏览器版本过低，不支持原生 Gzip 解压（需 iOS 16.4+）');
    }
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { reader.cancel(); } catch { }
    }, 20000);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (timedOut) throw new Error('离线包解压超时');
        total += value.byteLength;
        if (total > maxBytes) {
          try { reader.cancel(); } catch { }
          throw new Error('离线包单章解压体积超过安全上限');
        }
        chunks.push(value);
      }
    } finally {
      clearTimeout(timer);
    }
    if (timedOut) throw new Error('离线包解压超时');
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
    return out;
  }

  function sanitizeStandaloneChapterHtml(rawHtml) {
    if (!rawHtml) return '';
    const doc = new DOMParser().parseFromString(`<body>${rawHtml}</body>`, 'text/html');
    const body = doc.body;
    if (!body) return '';
    body.querySelectorAll('script, style, link, meta, title, head, base, area, template, math, svg, foreignObject, iframe, object, embed, applet, form, noscript').forEach(el => el.remove());
    const allowedAttrs = new Set(['id', 'src', 'href', 'data-x', 'data-p', 'alt', 'colspan', 'rowspan', 'class', 'target', 'rel', 'role', 'loading']);
    body.querySelectorAll('*').forEach(el => {
      const tag = el.tagName.toLowerCase();
      for (const attr of [...el.attributes]) {
        const nm = attr.name.toLowerCase();
        if (
          !allowedAttrs.has(nm) ||
          (nm === 'href' && tag !== 'a') ||
          ((nm === 'target' || nm === 'rel') && tag !== 'a') ||
          (nm === 'src' && tag !== 'img') ||
          (nm === 'data-p' && !/^\d+$/.test(attr.value))
        ) {
          el.removeAttribute(attr.name);
        }
      }
      if (tag === 'img') {
        const src = (el.getAttribute('src') || '').trim();
        const norm = src.replace(/[\x00-\x20]+/g, '');
        if (!src || !/^(https?:\/\/|\.?\/api\/book\/|data:image\/(?:png|jpe?g|gif|webp|avif);base64,)/i.test(norm)) {
          el.remove();
          return;
        }
      } else if (tag === 'a') {
        const href = (el.getAttribute('href') || '').trim();
        if (href) {
          const norm = href.replace(/[\x00-\x20]+/g, '');
          if (href.startsWith('#')) {
            el.removeAttribute('target');
            el.removeAttribute('rel');
          } else if (/^(https?:|mailto:)/i.test(norm)) {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
          } else {
            el.removeAttribute('href');
          }
        }
      }
    });
    return body.innerHTML;
  }

  function parseJdbkBuffer(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 12) throw new Error('离线包数据不完整');
    const magic = new Uint8Array(arrayBuffer, 0, 8);
    const expect = [0x4a, 0x44, 0x42, 0x4b, 0x01, 0x00, 0x00, 0x00];
    for (let i = 0; i < 8; i++) {
      if (magic[i] !== expect[i]) throw new Error('离线包格式标识不匹配');
    }
    const hlen = new DataView(arrayBuffer, 8, 4).getUint32(0, true);
    const dataStart = 12 + hlen;
    if (dataStart > arrayBuffer.byteLength) throw new Error('离线包头部损坏');
    const manifestJson = new TextDecoder('utf-8').decode(new Uint8Array(arrayBuffer, 12, hlen));
    const manifest = JSON.parse(manifestJson);
    for (const f of (manifest.files || [])) {
      const off = Number(f?.offset);
      const len = Number(f?.length);
      if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0 || dataStart + off + len > arrayBuffer.byteLength) {
        throw new Error('离线包切片偏移越界或文件下载不完整');
      }
    }
    return { manifest, dataStart, buffer: arrayBuffer };
  }

  function computeU16Cum(text, cpCum) {
    if (!text || !Array.isArray(cpCum) || !cpCum.length) return [0];
    const out = new Array(cpCum.length).fill(0);
    let targetIdx = 0;
    while (targetIdx < cpCum.length && cpCum[targetIdx] <= 0) {
      out[targetIdx] = 0;
      targetIdx++;
    }
    if (targetIdx >= cpCum.length) return out;
    let cpCount = 0;
    let u16Pos = 0;
    for (const ch of text) {
      cpCount++;
      u16Pos += ch.length;
      while (targetIdx < cpCum.length && cpCum[targetIdx] <= cpCount) {
        out[targetIdx] = u16Pos;
        targetIdx++;
      }
      if (targetIdx >= cpCum.length) break;
    }
    while (targetIdx < cpCum.length) {
      out[targetIdx] = text.length;
      targetIdx++;
    }
    return out;
  }

  async function unpackCoversBundle(arrayBuffer, coversHash, coversMd5 = '') {
    const { manifest, dataStart, buffer } = parseJdbkBuffer(arrayBuffer);
    const extracted = [];
    for (const f of (manifest.files || [])) {
      if (!f.path.startsWith('cover/')) continue;
      const bid = f.path.slice(6);
      const slice = buffer.slice(dataStart + f.offset, dataStart + f.offset + f.length);
      const mime = f.mime || 'image/webp';
      const blob = new Blob([slice], { type: mime });
      extracted.push([bid, { blob, mime }]);
      registerCoverBlob(bid, blob);
    }
    const db = await openCloudDB();
    if (!db) return;
    await new Promise((res, rej) => {
      const tx = db.transaction(['covers', 'kv'], 'readwrite');
      const store = tx.objectStore('covers');
      for (const [bid, rec] of extracted) store.put(rec, bid);
      tx.objectStore('kv').put(coversHash || manifest.hash || 'ok', 'coversHash');
      if (coversMd5) tx.objectStore('kv').put(coversMd5, 'coversMd5');
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }

  async function unpackBookBundle(bid, arrayBuffer, bundleHash) {
    const { manifest, dataStart, buffer } = parseJdbkBuffer(arrayBuffer);
    const chapters = [];
    const assets = [];
    let fullText = '';
    let coverRec = null;

    for (const f of (manifest.files || [])) {
      const rawSlice = new Uint8Array(buffer, dataStart + f.offset, f.length);
      if (f.path.startsWith('chapter/')) {
        const chIdx = Number(f.path.slice(8));
        const bytes = f.gzip ? await gunzipBytes(rawSlice) : rawSlice;
        // 改为相对路径 ./api/book/... 并经严格 DOM 白名单净化后再落入本地库
        const rawDecoded = new TextDecoder('utf-8').decode(bytes)
          .replace(/(src=["'])\/api\/book\//g, '$1./api/book/');
        const htmlStr = sanitizeStandaloneChapterHtml(rawDecoded);
        chapters.push([`${bid}:${chIdx}`, { html: htmlStr, rev: manifest.contentRevision || 0 }]);
      } else if (f.path === 'all.txt') {
        const bytes = f.gzip ? await gunzipBytes(rawSlice, 64 * 1024 * 1024) : rawSlice;
        fullText = new TextDecoder('utf-8').decode(bytes);
      } else {
        const copied = buffer.slice(dataStart + f.offset, dataStart + f.offset + f.length);
        const mime = f.mime || 'application/octet-stream';
        const rec = { blob: new Blob([copied], { type: mime }), mime };
        assets.push([`${bid}/${f.path}`, rec]);
        if (f.path === 'cover') coverRec = rec;
      }
    }

    const u16cum = computeU16Cum(fullText, manifest.book?.cum || [0]);
    const db = await openCloudDB();
    if (!db) throw new Error('浏览器离线存储不可用，请检查是否处于无痕浏览模式');
    await new Promise((res, rej) => {
      const tx = db.transaction(['books', 'chapters', 'assets', 'texts', 'covers'], 'readwrite');
      tx.objectStore('books').put({
        ...manifest.book,
        contentRevision: manifest.contentRevision || manifest.book?.contentRevision || 0,
        bundleHash: bundleHash || '',
        bundleSize: arrayBuffer.byteLength,
        cachedAt: Date.now()
      }, bid);
      const chStore = tx.objectStore('chapters');
      for (const [k, v] of chapters) chStore.put(v, k);
      const asStore = tx.objectStore('assets');
      for (const [k, v] of assets) asStore.put(v, k);
      tx.objectStore('texts').put({
        text: fullText,
        u16cum,
        rev: manifest.contentRevision || 0
      }, bid);
      if (coverRec) tx.objectStore('covers').put(coverRec, bid);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('离线书籍写入失败（可能设备存储空间不足）'));
    });
    if (coverRec?.blob) registerCoverBlob(bid, coverRec.blob);
  }

  /* ══════════════════════ 笔记合并与 Markdown 导出（与 server.py 同口径） ══════════════════════ */
  function mergeNoteObjects(cur, incoming) {
    const items = new Map();
    const tombs = new Map();
    for (const src of [cur || {}, incoming || {}]) {
      for (const rawIt of (src.items || [])) {
        if (!rawIt || !rawIt.id) continue;
        const it = { ...rawIt, mt: rawIt.mt ?? rawIt.ts ?? 0 };
        const old = items.get(it.id);
        if (!old || it.mt >= (old.mt || 0)) items.set(it.id, it);
      }
      for (const t of (src.deleted || [])) {
        if (!t || !t.id) continue;
        const old = tombs.get(t.id);
        if (!old || (t.mt || 0) > (old.mt || 0)) tombs.set(t.id, t);
      }
    }
    const out = [];
    for (const it of items.values()) {
      const t = tombs.get(it.id);
      if (t && (t.mt || 0) >= (it.mt || 0)) continue;
      out.push(it);
    }
    out.sort((a, b) => (a.ch || 0) - (b.ch || 0) || (a.start || 0) - (b.start || 0));
    const cut = Date.now() - 90 * 86400 * 1000;
    const keep = [...tombs.values()].filter(t => (t.mt || 0) > cut);
    return { items: out, deleted: keep };
  }

  async function sha256Hex24(str) {
    const buf = new TextEncoder().encode(str);
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
  }

  async function computeNotesHash(notesObj) {
    const norm = v => {
      if (Array.isArray(v)) return v.map(norm);
      if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v).sort()) o[k] = norm(v[k]);
        return o;
      }
      return v;
    };
    const items = [...(notesObj.items || [])].sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
    const deleted = [...(notesObj.deleted || [])].sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
    return sha256Hex24(JSON.stringify(norm({ items, deleted })));
  }

  function formatBookNotesMarkdown(b, items, level = 1) {
    const h = '#'.repeat(level);
    const lines = [];
    const titles = new Map((b?.spine || []).map((s, idx) => [s.i ?? idx, s.title || '']));
    const cum = b?.wcum || b?.cum || [];
    const total = b?.wtotal || b?.chars || 1;
    let cur = null;
    for (const it of items) {
      const ch = it.ch || 0;
      if (ch !== cur) {
        cur = ch;
        lines.push('', `${h}# ${titles.get(ch) || `第 ${ch + 1} 节`}`, '');
      }
      let pct = 0;
      if (cum.length && ch < cum.length && total) {
        pct = Math.round(((cum[ch] || 0) + (it.start || 0)) / total * 100);
      }
      const quote = String(it.text || '').trim().replace(/\s*\n\s*/g, ' ');
      lines.push(`> ${quote}`);
      const tags = [];
      if (it.color && it.color !== 'y') {
        tags.push({ y: '黄', g: '绿', b: '蓝', r: '红', u: '下划线' }[it.color] || it.color);
      }
      if (it.stale) tags.push('原文已变动');
      let loc = `${pct}%`;
      if (it.page) loc = `第 ${it.page} 页 · ${loc}`;
      if (it.note) lines.push('', `**批注：** ${String(it.note).replace(/\n/g, '  \n')}`);
      lines.push('', `<sub>${loc}${tags.length ? ' · ' + tags.join('/') : ''}</sub>`, '');
    }
    return lines;
  }

  /* ══════════════════════ 手机独立端：Google Drive 直连与状态库 ══════════════════════
   * 阅读版式隔离原则：字体、字号、行距、段距、左右边距、字重、对齐、纸色主题、界面缩放等
   * 所有阅读版式（全局 settings 与单书 preferences[bid].reading）均严格本机独立存储，
   * 绝不上传至 Google 云盘，也绝不从云盘拉取覆盖，避免电脑大屏与手机窄屏互相干扰。
   */
  const MOBILE_ISOLATION_KEY = 'jingdu.mobile.typographyIsolated.v1';
  const MOBILE_DEFAULT_SETTINGS = {
    fs: 19, lh: 1.85, ps: 1, padL: 5.5, padR: 5.5,
    weight: 400, track: 0, align: 'left',
    font: 'sans', theme: 'paper', bg: '', fg: '',
    ui: 1, imgw: 92, overlap: 2
  };

  function isDesktopContaminatedTypography(obj) {
    if (!obj || typeof obj !== 'object') return false;
    return obj.font === 'yahei' || Number(obj.fs) >= 32 || Number(obj.padL) >= 20 || Number(obj.padR) >= 20;
  }

  // 在 app.js 读取 localStorage 之前同步清理历史同步残留的电脑端大屏字号/边距
  if (IS_CLOUD_STANDALONE) {
    try {
      if (!localStorage.getItem(MOBILE_ISOLATION_KEY)) {
        const rawGlobal = JSON.parse(localStorage.getItem('jingdu.settings') || 'null');
        if (rawGlobal && isDesktopContaminatedTypography(rawGlobal)) {
          const cleanMobile = { ...MOBILE_DEFAULT_SETTINGS };
          if (rawGlobal.theme && rawGlobal.theme !== 'custom') cleanMobile.theme = rawGlobal.theme;
          localStorage.setItem('jingdu.settings', JSON.stringify(cleanMobile));
        } else if (!rawGlobal) {
          localStorage.setItem('jingdu.settings', JSON.stringify(MOBILE_DEFAULT_SETTINGS));
        }
        const toRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('jingdu.book-settings.')) {
            try {
              const bs = JSON.parse(localStorage.getItem(k) || 'null');
              if (isDesktopContaminatedTypography(bs)) toRemove.push(k);
            } catch { }
          }
        }
        toRemove.forEach(k => localStorage.removeItem(k));
        localStorage.setItem(MOBILE_ISOLATION_KEY, '1');
      }
    } catch { }
  }

  function sanitizePinPref(p) {
    if (!p || typeof p !== 'object' || !('pinned' in p)) return null;
    const out = { pinned: !!p.pinned, _mt: normMs(p._mt || p.pinnedAt) };
    if (out.pinned && p.pinnedAt) out.pinnedAt = normSec(p.pinnedAt);
    return out;
  }

  const cloudRuntime = {
    auth: null,
    state: null,          // 本地持久化的云端总状态快照（不含任何阅读版式）
    deviceSettings: null, // 仅保存在手机本机的全局默认版式
    deviceBookReading: null, // 仅保存在手机本机的单书独立版式 { [bid]: readingObj }
    cachedBookSet: new Set(),
    dirtyState: false,
    dirtyNotes: new Set(),
    syncedNoteHashes: {},
    syncing: false,
    lastSyncAt: 0,
    lastError: '',
    phase: '',
    syncTimer: null,
    batchAbort: false,
    batchRunning: false,
  };

  function parsePairCode(input) {
    const rawStr = String(input || '').trim();
    if (!rawStr) throw new Error('请粘贴配对码');
    const matchJdp = rawStr.match(/JDP1\.[A-Za-z0-9_-]+/);
    const clean = matchJdp ? matchJdp[0] : rawStr.replace(/\s+/g, '');
    // 兼容直接粘贴 JSON 或 JDP1.<base64url>
    if (clean.startsWith('{')) {
      const j = JSON.parse(clean);
      if (!j.cid || !j.cs || !j.rt || !j.fid || !/^[A-Za-z0-9_-]{6,160}$/.test(String(j.fid))) {
        throw new Error('配对文件内容不完整或目录 ID 格式无效');
      }
      return j;
    }
    const body = clean.startsWith('JDP1.') ? clean.slice(5) : clean;
    const b64 = body.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    let decoded = '';
    try {
      const bin = atob(pad);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      decoded = new TextDecoder('utf-8').decode(bytes);
    } catch {
      throw new Error('配对码格式不正确，请从电脑端「☁ 云同步」重新复制');
    }
    const j = JSON.parse(decoded);
    if (!j.cid || !j.cs || !j.rt || !j.fid || !/^[A-Za-z0-9_-]{6,160}$/.test(String(j.fid))) {
      throw new Error('配对码缺少必要字段或目录 ID 无效');
    }
    return j;
  }

  async function loadCloudAuth() {
    if (cloudRuntime.auth) return cloudRuntime.auth;
    let a = null;
    try { a = JSON.parse(localStorage.getItem(AUTH_LS_KEY) || 'null'); } catch { }
    if (!a) a = await idbGet('kv', 'auth').catch(() => null);
    if (a && a.cid && a.cs && a.rt && a.fid) {
      cloudRuntime.auth = a;
    }
    return cloudRuntime.auth;
  }

  async function saveCloudAuth(authObj) {
    cloudRuntime.auth = authObj;
    try { localStorage.setItem(AUTH_LS_KEY, JSON.stringify(authObj)); } catch { }
    await idbSet('kv', 'auth', authObj).catch(() => {});
    try { navigator.storage?.persist?.(); } catch { }
  }

  async function clearCloudAuth() {
    cloudRuntime.auth = null;
    try { localStorage.removeItem(AUTH_LS_KEY); } catch { }
    await idbSet('kv', 'auth', null).catch(() => {});
  }

  async function rawFetchWithTimeout(url, options = {}, timeoutMs = 12000) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      return await rawFetch(url, { ...options, signal: ac.signal });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        let host = url;
        try { host = new URL(url).hostname; } catch { }
        throw new Error(`连接 ${host} 超时（超过 ${Math.round(timeoutMs / 1000)} 秒未响应，请检查手机梯子/VPN 是否开启全局代理）`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  let inflightTokenRefresh = null;
  async function getDriveAccessToken(force = false, failedToken = '') {
    const auth = await loadCloudAuth();
    if (!auth) throw new Error('尚未连接 Google 云盘');
    const now = Date.now();
    if (!force && auth.accessToken && auth.expiresAt && auth.expiresAt - now > 90000) {
      return auth.accessToken;
    }
    if (force && failedToken && auth.accessToken && auth.accessToken !== failedToken && auth.expiresAt && auth.expiresAt - now > 60000) {
      return auth.accessToken;
    }
    if (inflightTokenRefresh) return inflightTokenRefresh;
    inflightTokenRefresh = (async () => {
      const latestAuth = (await loadCloudAuth()) || auth;
      const body = new URLSearchParams({
        client_id: latestAuth.cid,
        client_secret: latestAuth.cs,
        refresh_token: latestAuth.rt,
        grant_type: 'refresh_token'
      });
      const resp = await rawFetchWithTimeout(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      }, 12000);
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.access_token) {
        throw new Error(data.error_description || data.error || ('令牌刷新失败 HTTP ' + resp.status));
      }
      latestAuth.accessToken = data.access_token;
      latestAuth.expiresAt = Date.now() + (Number(data.expires_in || 3500) * 1000);
      if (data.refresh_token) latestAuth.rt = data.refresh_token;
      await saveCloudAuth(latestAuth);
      return latestAuth.accessToken;
    })();
    try {
      return await inflightTokenRefresh;
    } finally {
      inflightTokenRefresh = null;
    }
  }

  async function driveFetch(url, options = {}, retryAuth = true, timeoutMs = 15000) {
    const tok = await getDriveAccessToken(false);
    const headers = { ...(options.headers || {}), Authorization: 'Bearer ' + tok };
    const resp = await rawFetchWithTimeout(url, { ...options, headers }, timeoutMs);
    if (resp.status === 401 && retryAuth) {
      const fresh = await getDriveAccessToken(true, tok);
      return rawFetchWithTimeout(url, { ...options, headers: { ...(options.headers || {}), Authorization: 'Bearer ' + fresh } }, timeoutMs);
    }
    return resp;
  }

  async function driveListFolder(folderId) {
    const safeFid = String(folderId || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const map = new Map();
    let pageToken = '';
    while (true) {
      const params = new URLSearchParams({
        q: `'${safeFid}' in parents and trashed=false`,
        spaces: 'drive',
        fields: 'nextPageToken,files(id,name,size,md5Checksum,modifiedTime)',
        pageSize: '1000'
      });
      if (pageToken) params.set('pageToken', pageToken);
      const r = await driveFetch(`${DRIVE_API_BASE}/files?${params}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || '读取云盘目录失败');
      for (const f of (d.files || [])) {
        const prev = map.get(f.name);
        if (!prev || (f.modifiedTime || '') >= (prev.modifiedTime || '')) map.set(f.name, f);
      }
      if (!d.nextPageToken) break;
      pageToken = d.nextPageToken;
    }
    return map;
  }

  async function driveDownloadJson(fileId) {
    const r = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`);
    if (!r.ok) throw new Error('读取云盘配置失败 HTTP ' + r.status);
    return r.json();
  }

  async function driveDownloadBinary(fileId, expectedBytes, onProgress, signal) {
    const opts = signal ? { signal } : {};
    const r = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`, opts, true, 120000);
    if (!r.ok) throw new Error('下载离线书包失败 HTTP ' + r.status);
    const total = Number(r.headers.get('Content-Length') || expectedBytes || 0);
    if (!r.body || !onProgress) return r.arrayBuffer();
    const reader = r.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      if (signal?.aborted) {
        try { reader.cancel(); } catch { }
        throw new DOMException('已取消下载', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
    const out = new Uint8Array(loaded);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
    return out.buffer;
  }

  async function driveUploadBinary(folderId, name, bytesU8, existingId) {
    const boundary = '=======jd_bin_' + Math.random().toString(36).slice(2);
    const meta = existingId ? { name } : { name, parents: [folderId] };
    const headPart = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(meta) +
      `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
    );
    const tailPart = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
    const body = new Uint8Array(headPart.byteLength + bytesU8.byteLength + tailPart.byteLength);
    body.set(headPart, 0);
    body.set(bytesU8, headPart.byteLength);
    body.set(tailPart, headPart.byteLength + bytesU8.byteLength);

    const url = existingId
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,name,size,md5Checksum,modifiedTime`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,size,md5Checksum,modifiedTime`;
    const r = await driveFetch(url, {
      method: existingId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
      body
    }, true, 180000);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d?.error?.message || ('上传书籍包失败 HTTP ' + r.status));
    return d;
  }

  async function buildLocalBookJdbpak(bid) {
    const bookObj = await idbGet('books', bid);
    if (!bookObj) return null;
    const blobs = [];
    const covRec = (await idbGet('covers', bid).catch(() => null)) || (await idbGet('assets', `${bid}/cover`).catch(() => null));
    if (covRec?.blob) {
      blobs.push([{ path: 'cover', mime: covRec.mime || 'image/jpeg', gzip: false }, new Uint8Array(await covRec.blob.arrayBuffer())]);
    }
    for (const sp of (bookObj.spine || [])) {
      const chRec = await idbGet('chapters', `${bid}:${sp.i}`);
      if (!chRec?.html) continue;
      // 还原为标准 /api/book/ 路径与电脑端保持一致
      const stdHtml = String(chRec.html).replace(/(src=["'])\.\/api\/book\//g, '$1/api/book/');
      const gz = await gzipBytes(new TextEncoder().encode(stdHtml));
      blobs.push([{ path: `chapter/${sp.i}`, mime: 'text/html; charset=utf-8', gzip: gz.gzip }, gz.bytes]);
    }
    const txtRec = await idbGet('texts', bid).catch(() => null);
    if (txtRec?.text) {
      const gzTxt = await gzipBytes(new TextEncoder().encode(txtRec.text));
      blobs.push([{ path: 'all.txt', mime: 'text/plain; charset=utf-8', gzip: gzTxt.gzip }, gzTxt.bytes]);
    }
    const allAssetKeys = await idbGetAllKeys('assets').catch(() => []);
    const resPrefix = `${bid}/res/`;
    for (const k of allAssetKeys) {
      const ks = String(k);
      if (!ks.startsWith(resPrefix)) continue;
      const rec = await idbGet('assets', ks).catch(() => null);
      if (rec?.blob) {
        blobs.push([{ path: ks.slice(bid.length + 1), mime: rec.mime || 'application/octet-stream', gzip: false }, new Uint8Array(await rec.blob.arrayBuffer())]);
      }
    }
    const cleanBook = { ...bookObj };
    delete cleanBook.bundleHash;
    delete cleanBook.bundleSize;
    delete cleanBook.cachedAt;
    const pakBytes = packJdbkBuffer({
      version: 1,
      kind: 'book',
      bid,
      contentRevision: cleanBook.contentRevision || 0,
      book: cleanBook
    }, blobs);
    const bundleHash = await sha256HexShort(pakBytes, 24);
    return { pakBytes, bundleHash, bookObj: cleanBook };
  }

  async function driveUploadJson(folderId, name, obj, existingId) {
    const boundary = '=======jd_pwa_' + Math.random().toString(36).slice(2);
    const meta = existingId ? { name } : { name, parents: [folderId] };
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(meta) +
      `\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify(obj) +
      `\r\n--${boundary}--\r\n`;
    const url = existingId
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,name,md5Checksum,modifiedTime`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,md5Checksum,modifiedTime`;
    const r = await driveFetch(url, {
      method: existingId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
      body
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d?.error?.message || ('写回云盘失败 HTTP ' + r.status));
    return d;
  }

  async function ensureLocalStateLoaded() {
    if (cloudRuntime.state) return cloudRuntime.state;
    const saved = await idbGet('kv', 'state').catch(() => null);
    cloudRuntime.state = saved || {
      version: 1,
      books: [],
      covers: {},
      progress: {},
      preferences: {},
      notesIndex: {}
    };
    // 剥离早期版本在 state 中残留的阅读版式字段，确保只保留置顶状态
    delete cloudRuntime.state.settings;
    if (cloudRuntime.state.preferences && typeof cloudRuntime.state.preferences === 'object') {
      const cleanPrefs = {};
      for (const [bid, pf] of Object.entries(cloudRuntime.state.preferences)) {
        const sp = sanitizePinPref(pf);
        if (sp) cleanPrefs[bid] = sp;
      }
      cloudRuntime.state.preferences = cleanPrefs;
    } else {
      cloudRuntime.state.preferences = {};
    }

    // 合并阅读页退出瞬间通过 localStorage 同步抢存的快速进度快照，防止 iOS 挂起后台中断 IndexedDB
    try {
      const fastKeys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('jingdu.fastProgress.')) fastKeys.push(k);
      }
      for (const k of fastKeys) {
        const fbid = k.slice('jingdu.fastProgress.'.length);
        const fp = JSON.parse(localStorage.getItem(k) || 'null');
        if (fbid && fp && typeof fp === 'object') {
          const tsSec = normSec(fp.ts);
          const prev = cloudRuntime.state.progress[fbid];
          if (!prev || tsSec >= normSec(prev.ts)) {
            cloudRuntime.state.progress[fbid] = {
              ch: fp.ch || 0, off: fp.off || 0, pct: fp.pct || 0,
              simp: !!fp.simp, cr: fp.cr || 0, ts: tsSec || (Date.now() / 1000)
            };
            cloudRuntime.dirtyState = true;
          }
        }
        localStorage.removeItem(k);
      }
    } catch { }

    let devSet = await idbGet('kv', 'deviceSettings').catch(() => null);
    if (!devSet || isDesktopContaminatedTypography(devSet)) {
      let fromLs = null;
      try { fromLs = JSON.parse(localStorage.getItem('jingdu.settings') || 'null'); } catch { }
      devSet = (fromLs && !isDesktopContaminatedTypography(fromLs))
        ? { ...MOBILE_DEFAULT_SETTINGS, ...fromLs }
        : { ...MOBILE_DEFAULT_SETTINGS };
      await idbSet('kv', 'deviceSettings', devSet).catch(() => {});
    }
    cloudRuntime.deviceSettings = devSet;

    let devBookReading = await idbGet('kv', 'deviceBookReading').catch(() => null);
    if (!devBookReading || typeof devBookReading !== 'object') devBookReading = {};
    cloudRuntime.deviceBookReading = devBookReading;

    const dirtyMeta = await idbGet('kv', 'dirtyMeta').catch(() => null);
    if (dirtyMeta) {
      cloudRuntime.dirtyState = !!dirtyMeta.dirtyState;
      cloudRuntime.dirtyNotes = new Set(dirtyMeta.dirtyNotes || []);
      cloudRuntime.syncedNoteHashes = dirtyMeta.syncedNoteHashes || {};
      cloudRuntime.lastSyncAt = dirtyMeta.lastSyncAt || 0;
    }
    const [cachedKeys] = await Promise.all([
      idbGetAllKeys('books').catch(() => []),
      preloadAllCoversFromIDB()
    ]);
    cloudRuntime.cachedBookSet = new Set(cachedKeys.map(String));
    return cloudRuntime.state;
  }

  async function persistLocalState() {
    if (!cloudRuntime.state) return;
    await idbSet('kv', 'state', cloudRuntime.state);
    await idbSet('kv', 'dirtyMeta', {
      dirtyState: cloudRuntime.dirtyState,
      dirtyNotes: [...cloudRuntime.dirtyNotes],
      syncedNoteHashes: cloudRuntime.syncedNoteHashes,
      lastSyncAt: cloudRuntime.lastSyncAt
    });
  }

  function scheduleCloudSync(delayMs = 2500) {
    if (!IS_CLOUD_STANDALONE || !cloudRuntime.auth) return;
    clearTimeout(cloudRuntime.syncTimer);
    cloudRuntime.syncTimer = setTimeout(() => {
      syncStandaloneWithDrive({ silent: true }).catch(() => {});
    }, delayMs);
  }

  async function syncStandaloneWithDrive({ silent = false } = {}) {
    await ensureLocalStateLoaded();
    const auth = await loadCloudAuth();
    if (!auth) return { ok: false, reason: '未连接云盘' };
    if (cloudRuntime.syncing) return { ok: true, busy: true };

    cloudRuntime.syncing = true;
    cloudRuntime.lastError = '';
    const setSyncStep = (pct, msg) => {
      cloudRuntime.phase = msg;
      cloudRuntime.stepPct = pct;
      updateCloudHeaderBadge();
      renderCloudWelcomeBanner();
    };
    setSyncStep(20, '[1/3] 正在连接 Google 验证访问令牌…');

    try {
      await getDriveAccessToken(false);
      setSyncStep(55, '[2/3] 令牌验证成功 · 正在读取云盘目录…');
      const filesMap = await driveListFolder(auth.fid);
      const remoteStateFile = filesMap.get('state.json');

      // 提前并行启动封面包拉取（无需苦等 state.json 与笔记合并跑完），首次配对或清缓存后封面提速 3 倍以上
      const earlyCovFile = filesMap.get('covers.jdbpak');
      const savedCovMd5 = await idbGet('kv', 'coversMd5').catch(() => '');
      let earlyCoversStarted = false;
      if (earlyCovFile && (coverUrlMap.size === 0 || (earlyCovFile.md5Checksum && earlyCovFile.md5Checksum !== savedCovMd5))) {
        earlyCoversStarted = true;
        driveDownloadBinary(earlyCovFile.id, Number(earlyCovFile.size || 0)).then(async buf => {
          await unpackCoversBundle(buf, cloudRuntime.state?.covers?.hash || 'ok', earlyCovFile.md5Checksum || '');
        }).catch(() => {});
      }

      setSyncStep(85, '[3/3] 已连接云盘 · 正在同步书架清单…');
      const remoteState = remoteStateFile
        ? (await driveDownloadJson(remoteStateFile.id)) || {}
        : {};

      const st = cloudRuntime.state;
      const shelfSigOf = s => JSON.stringify((s?.books || []).map(b => [
        b.id, b.title, b.cover, !!s?.preferences?.[b.id]?.pinned, Math.round(normSec(s?.progress?.[b.id]?.ts))
      ]));
      const prevShelfSig = shelfSigOf(st);
      let needPushState = cloudRuntime.dirtyState;

      // 1. 合并书架目录（保留手机端离线新导入且尚未上传完成的微信书籍，并自动上传到云盘）
      const pendingLocalBooks = (st.books || []).filter(b => b && b.mobilePendingUpload);
      if (Array.isArray(remoteState.books)) {
        const remoteMap = new Map(remoteState.books.map(b => [b.id, b]));
        const mergedCatalog = [...remoteState.books];
        for (const lb of pendingLocalBooks) {
          if (!remoteMap.has(lb.id)) mergedCatalog.unshift(lb);
        }
        st.books = mergedCatalog;
      }
      for (const lb of [...(st.books || [])]) {
        if (!lb?.mobilePendingUpload) continue;
        try {
          cloudRuntime.phase = `正在同步新导入书籍《${(lb.title || '').slice(0, 14)}》到云盘…`;
          updateCloudHeaderBadge();
          const built = await buildLocalBookJdbpak(lb.id);
          if (built) {
            const fname = `book.${lb.id}.jdbpak`;
            const existingPak = filesMap.get(fname);
            const upPak = await driveUploadBinary(auth.fid, fname, built.pakBytes, existingPak?.id);
            filesMap.set(fname, upPak);
            lb.bundleFileId = upPak.id;
            lb.bundleHash = built.bundleHash;
            lb.bundleSize = built.pakBytes.byteLength;
            delete lb.mobilePendingUpload;
            needPushState = true;
          }
        } catch { /* 下次联网自动续传 */ }
      }
      if (remoteState.covers) st.covers = remoteState.covers;

      // 2. 合并阅读进度（每本书取最新秒级 ts）
      const rProg = remoteState.progress || {};
      const lProg = st.progress || {};
      const mergedProg = {};
      for (const bid of new Set([...Object.keys(lProg), ...Object.keys(rProg)])) {
        const lp = lProg[bid], rp = rProg[bid];
        if (lp && rp) {
          const lts = normSec(lp.ts), rts = normSec(rp.ts);
          if (lts > rts + 0.001) { mergedProg[bid] = { ...lp, ts: lts }; needPushState = true; }
          else { mergedProg[bid] = { ...rp, ts: rts }; }
        } else if (lp) {
          mergedProg[bid] = { ...lp, ts: normSec(lp.ts) };
          needPushState = true;
        } else if (rp) {
          mergedProg[bid] = { ...rp, ts: normSec(rp.ts) };
        }
      }
      st.progress = mergedProg;

      // 3. 仅合并单书置顶状态（pinned / pinnedAt），阅读排版（reading）与全局版式（settings）严格双端独立
      const rPref = remoteState.preferences || {};
      const lPref = st.preferences || {};
      const mergedPref = {};
      for (const bid of new Set([...Object.keys(lPref), ...Object.keys(rPref)])) {
        const lp = sanitizePinPref(lPref[bid]);
        const rp = sanitizePinPref(rPref[bid]);
        if (lp && rp) {
          if (lp._mt > rp._mt) {
            mergedPref[bid] = lp;
            if (lp.pinned !== rp.pinned) needPushState = true;
          } else {
            mergedPref[bid] = rp;
          }
        } else if (lp) {
          mergedPref[bid] = { ...lp, _mt: lp._mt || Date.now() };
          needPushState = true;
        } else if (rp) {
          mergedPref[bid] = { ...rp, _mt: rp._mt || Date.now() };
        }
      }
      st.preferences = mergedPref;
      delete st.settings;

      st.notesIndex = { ...(remoteState.notesIndex || {}), ...(st.notesIndex || {}) };
      for (const k of Object.keys(remoteState.notesIndex || {})) {
        st.notesIndex[k] = remoteState.notesIndex[k];
      }

      // 4b. 合并手机端超拟人听书密钥配置（自动随私人云盘加密备份，换图标/重装不丢失）
      const lTts = (st.ttsConfig && typeof st.ttsConfig === 'object') ? st.ttsConfig : null;
      const rTts = (remoteState.ttsConfig && typeof remoteState.ttsConfig === 'object') ? remoteState.ttsConfig : null;
      if (lTts && rTts) {
        if ((lTts._mt || 0) > (rTts._mt || 0)) {
          st.ttsConfig = lTts;
          needPushState = true;
        } else {
          st.ttsConfig = rTts;
        }
      } else if (lTts) {
        st.ttsConfig = lTts;
        needPushState = true;
      } else if (rTts) {
        st.ttsConfig = rTts;
      }

      // 仅当书架书籍/置顶/排序实际发生变动或当前网格为空时才重绘，避免静默同步打断已秒开的封面
      await persistLocalState();
      renderCloudWelcomeBanner();
      const nextShelfSig = shelfSigOf(st);
      const gridEmpty = !document.querySelector('#grid .card');
      if (document.documentElement.dataset.view === 'library' && typeof loadLibrary === 'function' && (gridEmpty || nextShelfSig !== prevShelfSig)) {
        await loadLibrary();
      }

      // 5. 增量同步笔记（仅当手机端实际改过笔记 isDirty 时才上传；云端笔记并行拉取）
      const rNotesIdx = { ...(remoteState.notesIndex || {}) };
      const dirtyList = [...cloudRuntime.dirtyNotes];
      const pullList = Object.keys(rNotesIdx).filter(bid => {
        if (cloudRuntime.dirtyNotes.has(bid)) return false;
        const rFile = filesMap.get(`note.${bid}.json`);
        const rIdx = rNotesIdx[bid] || {};
        const remoteSig = rIdx.hash || rFile?.md5Checksum || '';
        return !!(rFile && remoteSig && remoteSig !== cloudRuntime.syncedNoteHashes[bid]);
      });

      // 5a. 先处理手机本地有新划线的书（合并后写回云盘；若拉取云端旧笔记网络失败则本轮跳过上传，绝不用空对象冲掉云端笔记）
      const syncedDirtyBids = [];
      for (const bid of dirtyList) {
        const fname = `note.${bid}.json`;
        const rFile = filesMap.get(fname);
        let pullFailed = false;
        let localNotes = await withNoteLock(bid, async () => {
          let curN = (await idbGet('notes', bid).catch(() => null)) || { items: [], deleted: [] };
          if (rFile) {
            try {
              const remoteNotes = await driveDownloadJson(rFile.id);
              if (remoteNotes) {
                curN = mergeNoteObjects(curN, remoteNotes);
                await idbSet('notes', bid, curN);
              }
            } catch {
              pullFailed = true;
            }
          }
          return curN;
        });
        if (pullFailed) continue;
        const cachedBookMeta = await idbGet('books', bid).catch(() => null);
        const noteRev = cachedBookMeta?.contentRevision ?? (st.books.find(x => x.id === bid)?.contentRevision || 0);
        if (localNotes.items?.length || localNotes.deleted?.length || rFile) {
          cloudRuntime.phase = '正在上传新划线与批注…';
          updateCloudHeaderBadge();
          const mergedHash = await computeNotesHash(localNotes);
          const upInfo = await driveUploadJson(auth.fid, fname, {
            bid,
            contentRevision: noteRev,
            items: localNotes.items || [],
            deleted: localNotes.deleted || [],
            updatedAt: Date.now()
          }, rFile?.id);
          const cnt = (localNotes.items || []).filter(i => !i.mark).length;
          rNotesIdx[bid] = { fileId: upInfo.id, hash: mergedHash, count: cnt, updatedAt: Date.now() };
          cloudRuntime.syncedNoteHashes[bid] = mergedHash;
          needPushState = true;
          cloudRuntime.dirtyState = true;
        }
        syncedDirtyBids.push(bid);
        const activeBookNow = typeof book !== 'undefined' ? book : null;
        if (document.documentElement.dataset.view === 'reader' && activeBookNow?.id === bid && typeof mergePendingNotes === 'function' && typeof adoptNotes === 'function') {
          const mergedUi = mergePendingNotes(localNotes, bid);
          notes = mergedUi.items;
          tombstones = mergedUi.deleted;
          adoptNotes(notes);
        }
      }
      st.notesIndex = rNotesIdx;

      // 6. 若手机端有进度/笔记/置顶变更，写回前再重读一次云端最新 state.json 全字段合并，杜绝并发覆盖
      if (needPushState && (st.books.length || remoteStateFile)) {
        cloudRuntime.phase = '正在写回阅读进度…';
        updateCloudHeaderBadge();
        if (remoteStateFile?.id) {
          const freshRemote = await driveDownloadJson(remoteStateFile.id).catch(() => null);
          if (freshRemote && typeof freshRemote === 'object') {
            if (Array.isArray(freshRemote.books)) {
              const curPending = (st.books || []).filter(b => b && b.mobilePendingUpload);
              const freshMap = new Map(freshRemote.books.map(b => [b.id, b]));
              const nextCatalog = [...freshRemote.books];
              for (const lb of curPending) {
                if (!freshMap.has(lb.id)) nextCatalog.unshift(lb);
              }
              for (const curB of (st.books || [])) {
                if (curB && !curB.mobilePendingUpload && curB.bundleFileId && !freshMap.has(curB.id)) {
                  nextCatalog.unshift(curB);
                }
              }
              st.books = nextCatalog;
            }
            if (freshRemote.covers?.fileId) st.covers = freshRemote.covers;
            for (const [pbid, rp] of Object.entries(freshRemote.progress || {})) {
              const lp = st.progress[pbid];
              if (!lp || normSec(rp.ts) > normSec(lp.ts) + 0.001) st.progress[pbid] = { ...rp, ts: normSec(rp.ts) };
            }
            for (const [pbid, rpf] of Object.entries(freshRemote.preferences || {})) {
              const cleanR = sanitizePinPref(rpf);
              const cleanL = sanitizePinPref(st.preferences[pbid]);
              if (cleanR && (!cleanL || cleanR._mt > cleanL._mt)) st.preferences[pbid] = cleanR;
            }
            for (const [nbid, rn] of Object.entries(freshRemote.notesIndex || {})) {
              const ln = st.notesIndex[nbid];
              if (!ln || Number(rn?.updatedAt || 0) > Number(ln?.updatedAt || 0)) st.notesIndex[nbid] = rn;
            }
            if (freshRemote.ttsConfig && (!st.ttsConfig || (freshRemote.ttsConfig._mt || 0) > (st.ttsConfig._mt || 0))) {
              st.ttsConfig = freshRemote.ttsConfig;
            }
          }
        }
        const nextState = {
          version: 1,
          updatedAt: Date.now(),
          books: st.books,
          covers: st.covers,
          progress: st.progress,
          preferences: st.preferences,
          notesIndex: st.notesIndex,
          ...(st.ttsConfig ? { ttsConfig: st.ttsConfig } : {})
        };
        await driveUploadJson(auth.fid, 'state.json', nextState, remoteStateFile?.id);
        cloudRuntime.dirtyState = false;
      }
      for (const bid of syncedDirtyBids) cloudRuntime.dirtyNotes.delete(bid);

      cloudRuntime.lastSyncAt = Date.now();
      cloudRuntime.phase = '已同步';
      await persistLocalState();

      // 7. 兜底校验封面缩略图合集 + 并行拉取远端已有笔记（不阻塞主界面交互）
      if (!earlyCoversStarted) {
        const localCoversHash = await idbGet('kv', 'coversHash').catch(() => '');
        const rCov = st.covers || {};
        const covFile = filesMap.get('covers.jdbpak');
        const covId = rCov.fileId || covFile?.id;
        if (covId && (coverUrlMap.size === 0 || !localCoversHash || (rCov.hash && rCov.hash !== localCoversHash))) {
          driveDownloadBinary(covId, rCov.size).then(async buf => {
            await unpackCoversBundle(buf, rCov.hash || 'ok', covFile?.md5Checksum || '');
          }).catch(() => {});
        }
      }

      if (pullList.length) {
        (async () => {
          for (let i = 0; i < pullList.length; i += 4) {
            const batch = pullList.slice(i, i + 4);
            await Promise.all(batch.map(async bid => {
              const rFile = filesMap.get(`note.${bid}.json`);
              const rIdx = rNotesIdx[bid] || {};
              if (!rFile) return;
              const remoteNotes = await driveDownloadJson(rFile.id).catch(() => null);
              if (!remoteNotes) return;
              await withNoteLock(bid, async () => {
                const localNotes = (await idbGet('notes', bid).catch(() => null)) || { items: [], deleted: [] };
                const merged = mergeNoteObjects(localNotes, remoteNotes);
                await idbSet('notes', bid, merged);
              });
              cloudRuntime.syncedNoteHashes[bid] = rIdx.hash || rFile.md5Checksum || 'synced';
            }));
          }
          await persistLocalState();
          const activeBook = typeof book !== 'undefined' ? book : null;
          if (document.documentElement.dataset.view === 'reader' && activeBook) {
            const latestNotes = await idbGet('notes', activeBook.id).catch(() => null);
            if (latestNotes && typeof mergePendingNotes === 'function' && typeof adoptNotes === 'function') {
              const merged = mergePendingNotes(latestNotes, activeBook.id);
              if (JSON.stringify(merged.items) !== JSON.stringify(notes)) {
                notes = merged.items;
                tombstones = merged.deleted;
                adoptNotes(notes);
              }
            }
          }
        })().catch(() => {});
      }

      // 8. 若正在阅读某本书，检查跨端进度续读提醒
      const activeBook = typeof book !== 'undefined' ? book : null;
      if (document.documentElement.dataset.view === 'reader' && activeBook) {
        checkCrossDeviceProgress(st.progress[activeBook.id]);
      }

      if (!silent && typeof toast === 'function') toast('云端同步完成');
      return { ok: true };
    } catch (err) {
      cloudRuntime.lastError = err.message || String(err);
      cloudRuntime.phase = '同步失败';
      if (!silent && typeof toast === 'function') toast('云同步失败：' + cloudRuntime.lastError, 4000);
      return { ok: false, error: cloudRuntime.lastError };
    } finally {
      cloudRuntime.syncing = false;
      updateCloudHeaderBadge();
      renderCloudWelcomeBanner();
    }
  }

  const inflightBookDownloads = new Map();

  async function ensureBookDownloadedOnDevice(bid, showModalProgress = true) {
    await ensureLocalStateLoaded();
    const meta = (cloudRuntime.state.books || []).find(b => b.id === bid);
    const cached = await idbGet('books', bid).catch(() => null);

    // 若本地已缓存，且离线或哈希与云端最新版本一致，直接秒开
    if (cached && (!meta?.bundleHash || cached.bundleHash === meta.bundleHash || !navigator.onLine)) {
      cloudRuntime.cachedBookSet.add(bid);
      return cached;
    }
    if (!meta || !meta.bundleFileId) {
      if (cached) return cached;
      throw new Error('云端尚未同步这本书，请先在电脑端静读完成上传');
    }
    if (inflightBookDownloads.has(bid)) {
      return inflightBookDownloads.get(bid);
    }

    const dlPromise = (async () => {
      const dlAc = new AbortController();
      if (showModalProgress && typeof modal === 'function') {
        modal('正在缓存整书到手机', `
          <p style="margin-top:0">首次打开《<b>${esc(meta.title)}</b>》，正在下载离线包：</p>
          <div class="cloud-prog-bar"><i id="dlBookBar" style="width:2%"></i></div>
          <p class="muted" id="dlBookStat" style="font-size:.88em;margin-bottom:0">连接云盘中（共 ${fmtMB(meta.bundleSize)}）…</p>
          <p class="muted" style="font-size:.82em;margin:.45em 0 .9em">下载一次永久离线缓存在手机本机，断网也能秒开与划线。</p>
          <div style="text-align:right"><button type="button" class="btn tiny ghost" id="dlCancelBtn">取消返回</button></div>
        `);
        const cancelBtn = document.getElementById('dlCancelBtn');
        if (cancelBtn) cancelBtn.onclick = () => { dlAc.abort(); closeModal(); };
      }

      try {
        const buf = await driveDownloadBinary(meta.bundleFileId, meta.bundleSize, (loaded, total) => {
          const bar = document.getElementById('dlBookBar');
          const stat = document.getElementById('dlBookStat');
          const tot = total || meta.bundleSize || 1;
          const pct = Math.min(99, Math.max(3, Math.round(loaded / tot * 100)));
          if (bar) bar.style.width = pct + '%';
          if (stat) stat.textContent = `已下载 ${fmtMB(loaded)} / ${fmtMB(tot)}（${pct}%）…`;
        }, dlAc.signal);
        const stat = document.getElementById('dlBookStat');
        if (stat) stat.textContent = '正在解压章节与高清插图到手机闪存…';
        await unpackBookBundle(bid, buf, meta.bundleHash);
        cloudRuntime.cachedBookSet.add(bid);
        if (showModalProgress && typeof closeModal === 'function') closeModal();
        return await idbGet('books', bid);
      } catch (err) {
        if (showModalProgress && typeof closeModal === 'function') closeModal();
        if (cached) return cached;
        throw err;
      } finally {
        inflightBookDownloads.delete(bid);
      }
    })();

    inflightBookDownloads.set(bid, dlPromise);
    return dlPromise;
  }

  /* ══════════════════════ 手机独立端：全功能本地搜索（繁简互通） ══════════════════════ */
  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function parseRawQueryTokens(q) {
    const re = /"([^"]+)"|“([^”]+)”|([^\s"“”]+)/g;
    const out = [];
    const seen = new Set();
    let m;
    while ((m = re.exec((q || '').trim()))) {
      const tok = (m[1] || m[2] || m[3] || '').trim();
      if (!tok || seen.has(tok)) continue;
      seen.add(tok);
      out.push(tok);
      if (out.length >= 8) break;
    }
    return out;
  }

  async function localSearchSingleBook(bid, query, { simp = false, offset = 0, limit = 60, chapter = null, caseSensitive = false } = {}) {
    await ensureT2SLoaded();
    const bookObj = await idbGet('books', bid).catch(() => null);
    const txtObj = await idbGet('texts', bid).catch(() => null);
    if (!bookObj || !txtObj || !txtObj.text) return { hits: [], total: 0 };

    const terms = parseRawQueryTokens(query);
    if (!terms.length) return { hits: [], total: 0 };

    const t0 = txtObj.text;
    const fold = !!(simp || bookObj.trad);
    const t = fold ? cloudToSimp(t0) : t0;
    const disp = simp ? t : t0;
    const u16cum = txtObj.u16cum || [0];
    const spine = bookObj.spine || [];
    const flags = caseSensitive ? 'g' : 'gi';
    const pats = terms.map(term => {
      if (fold) return new RegExp(escapeRegExp(cloudToSimp(term)), flags);
      const sTerm = cloudToSimp(term);
      return sTerm !== term
        ? new RegExp(`${escapeRegExp(term)}|${escapeRegExp(sTerm)}`, flags)
        : new RegExp(escapeRegExp(term), flags);
    });

    const findChap = pos => {
      let lo = 0, hi = u16cum.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (u16cum[mid] <= pos) lo = mid + 1;
        else hi = mid - 1;
      }
      return Math.max(0, hi);
    };

    const hits = [];
    let total = 0;
    const ctx = 48;

    if (pats.length === 1) {
      const pat = pats[0];
      let m;
      while ((m = pat.exec(t)) !== null) {
        if (!m[0].length) { pat.lastIndex++; continue; }
        const ci = findChap(m.index);
        if (chapter !== null && ci !== chapter) continue;
        total++;
        if (total > offset && hits.length < limit) {
          const base = u16cum[ci] || 0;
          const sPos = m.index, ePos = m.index + m[0].length;
          const a = Math.max(0, sPos - ctx), z = Math.min(t.length, ePos + ctx);
          const cht = spine[ci]?.title || '';
          hits.push({
            ch: ci,
            chTitle: simp ? cloudToSimp(cht) : cht,
            start: sPos - base,
            end: ePos - base,
            pre: disp.slice(a, sPos).replace(/\s+/g, ' '),
            hit: disp.slice(sPos, ePos),
            post: disp.slice(ePos, z).replace(/\s+/g, ' ')
          });
        }
      }
      return { hits, total };
    }

    // 多词同段搜索
    let anchorIdx = 0;
    for (let i = 1; i < terms.length; i++) if (terms[i].length > terms[anchorIdx].length) anchorIdx = i;
    const anchorPat = pats[anchorIdx];
    const otherPats = pats.filter((_, i) => i !== anchorIdx);
    let lastParaKey = '';
    let m;
    while ((m = anchorPat.exec(t)) !== null) {
      if (!m[0].length) { anchorPat.lastIndex++; continue; }
      const ci = findChap(m.index);
      if (chapter !== null && ci !== chapter) continue;
      const base = u16cum[ci] || 0;
      const chEnd = ci + 1 < u16cum.length ? u16cum[ci + 1] : t.length;
      const nlPrev = t.lastIndexOf('\n', m.index);
      const pStart = nlPrev < base ? base : nlPrev + 1;
      const nlNext = t.indexOf('\n', m.index + m[0].length);
      const pEnd = (nlNext < 0 || nlNext > chEnd) ? chEnd : nlNext;
      const w0 = pEnd - pStart <= 500 ? pStart : Math.max(pStart, m.index - 180);
      const w1 = pEnd - pStart <= 500 ? pEnd : Math.min(pEnd, m.index + 180);
      const paraKey = `${ci}:${w0}`;
      if (paraKey === lastParaKey) continue;
      const seg = t.slice(w0, w1);
      const matched = [[m.index, m.index + m[0].length]];
      let ok = true;
      for (const op of otherPats) {
        op.lastIndex = 0;
        const om = op.exec(seg);
        if (!om) { ok = false; break; }
        matched.push([w0 + om.index, w0 + om.index + om[0].length]);
      }
      if (!ok) continue;
      lastParaKey = paraKey;
      total++;
      if (total <= offset || hits.length >= limit) continue;
      matched.sort((a, b) => a[0] - b[0]);
      const [firstS, firstE] = matched[0];
      const a = Math.max(w0, firstS - 28), z = Math.min(w1, firstE + ctx);
      const cht = spine[ci]?.title || '';
      hits.push({
        ch: ci,
        chTitle: simp ? cloudToSimp(cht) : cht,
        start: firstS - base,
        end: firstE - base,
        pre: disp.slice(a, firstS).replace(/\s+/g, ' '),
        hit: disp.slice(firstS, firstE),
        post: disp.slice(firstE, z).replace(/\s+/g, ' '),
        terms: [...new Set(matched.map(([s, e]) => disp.slice(s, e)))]
      });
    }
    return { hits, total };
  }

  /* ══════════════════════ 手机独立端：本地虚拟 `/api/...` 路由器 ══════════════════════ */
  function jsonResponse(obj, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }
    });
  }

  async function buildLibraryList() {
    await ensureLocalStateLoaded();
    const st = cloudRuntime.state;
    const prog = st.progress || {};
    const prefs = st.preferences || {};
    const notesIdx = st.notesIndex || {};
    const out = [];
    for (const b of (st.books || [])) {
      const bid = b.id;
      const pr = prog[bid] || {};
      const pf = prefs[bid] || {};
      const localN = await idbGet('notes', bid).catch(() => null);
      const noteCnt = localN
        ? (localN.items || []).filter(i => !i.mark).length
        : (notesIdx[bid]?.count || 0);
      out.push({
        id: bid,
        title: b.title || '',
        author: b.author || '',
        cover: b.cover || '',
        kind: b.kind || 'epub',
        chars: b.chars || 0,
        chapters: b.chapters || 0,
        pages: b.pages || 0,
        added: normSec(b.added),
        notes: noteCnt,
        trad: !!b.trad,
        srcOk: true,
        progress: pr.pct || 0,
        last: normSec(pr.ts),
        pinned: !!pf.pinned,
        pinnedAt: normSec(pf.pinnedAt),
        cached: cloudRuntime.cachedBookSet.has(bid),
        bundleSize: b.bundleSize || 0
      });
    }
    out.sort((a, b) => (a.pinned === b.pinned ? 0 : (a.pinned ? -1 : 1)) ||
      (Math.max(b.last || 0, b.added || 0) - Math.max(a.last || 0, a.added || 0)) ||
      ((b.added || 0) - (a.added || 0)));
    return out;
  }

  async function handleStandaloneApi(urlObj, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const path = decodeURIComponent(urlObj.pathname);
    const apiIdx = path.indexOf('/api/');
    const rel = path.slice(apiIdx + 5);
    const parts = rel.split('/').filter(Boolean);
    const qs = urlObj.searchParams;

    let bodyObj = null;
    const parseBody = async () => {
      if (bodyObj !== null) return bodyObj;
      if (!options.body) return (bodyObj = {});
      if (typeof options.body === 'string') {
        try { bodyObj = JSON.parse(options.body); } catch { bodyObj = {}; }
      } else if (options.body instanceof Blob) {
        try { bodyObj = JSON.parse(await options.body.text()); } catch { bodyObj = {}; }
      } else {
        bodyObj = {};
      }
      return bodyObj;
    };

    if (parts.length === 1 && parts[0] === 'ping') {
      return jsonResponse({ app: 'jingdu', ok: true, mode: 'cloud-pwa' });
    }

    if (parts.length === 1 && parts[0] === 't2s-map') {
      await ensureT2SLoaded();
      return jsonResponse(t2sRawPayload || { t: '', s: '' });
    }

    if (parts.length === 1 && parts[0] === 'library') {
      return jsonResponse({ books: await buildLibraryList() });
    }

    if (parts.length === 1 && parts[0] === 'settings') {
      await ensureLocalStateLoaded();
      if (method === 'GET') {
        const s = { ...MOBILE_DEFAULT_SETTINGS, ...(cloudRuntime.deviceSettings || {}) };
        delete s._mt;
        return jsonResponse(s);
      }
      const incoming = await parseBody();
      const clean = { ...MOBILE_DEFAULT_SETTINGS, ...(incoming || {}) };
      delete clean._mt;
      cloudRuntime.deviceSettings = clean;
      await idbSet('kv', 'deviceSettings', clean).catch(() => {});
      return jsonResponse({ ok: true });
    }

    if (parts.length === 2 && parts[0] === 'books' && parts[1] === 'pin') {
      await ensureLocalStateLoaded();
      const d = await parseBody();
      const ids = d.ids || [];
      const want = !!d.pinned;
      const nowSec = Date.now() / 1000;
      const nowMs = Date.now();
      for (const bid of ids) {
        const cur = cloudRuntime.state.preferences[bid] || {};
        cur.pinned = want;
        if (want) cur.pinnedAt = nowSec;
        else delete cur.pinnedAt;
        cur._mt = nowMs;
        cloudRuntime.state.preferences[bid] = cur;
      }
      cloudRuntime.dirtyState = true;
      await persistLocalState();
      scheduleCloudSync(2000);
      return jsonResponse({ ok: true, pinned: want, count: ids.length });
    }

    if (parts.length === 2 && parts[0] === 'books' && parts[1] === 'trash') {
      return jsonResponse({ error: '为保护数据安全，批量删书请在电脑端静读操作（移入回收站后会自动同步）' }, 403);
    }

    if (parts[0] === 'notes' && (parts[1] === 'search' || parts.length === 1)) {
      await ensureT2SLoaded();
      await ensureLocalStateLoaded();
      const q = qs.get('q') || '';
      const cols = new Set((qs.get('colors') || '').split(',').filter(Boolean));
      const terms = parseRawQueryTokens(q).map(tok => cloudToSimp(tok).toLowerCase());
      const out = [];
      for (const b of (cloudRuntime.state.books || [])) {
        let noteObj = await idbGet('notes', b.id).catch(() => null);
        // 若云端登记这本书有笔记但本机尚未拉取，在线时即时补拉一次
        const rIdx = cloudRuntime.state.notesIndex?.[b.id];
        if (!noteObj && rIdx?.fileId && navigator.onLine && cloudRuntime.auth) {
          noteObj = await withNoteLock(b.id, async () => {
            const dl = await driveDownloadJson(rIdx.fileId).catch(() => null);
            if (dl) await idbSet('notes', b.id, dl);
            return dl;
          });
        }
        let items = (noteObj?.items || []).filter(i => !i.mark);
        if (terms.length) {
          items = items.filter(n => {
            const hay = cloudToSimp((n.text || '') + ' ' + (n.note || '')).toLowerCase();
            return terms.every(t => hay.includes(t));
          });
        }
        if (cols.size) items = items.filter(n => cols.has(n.color || 'y'));
        if (!items.length) continue;
        const cachedBook = await idbGet('books', b.id).catch(() => null);
        const titles = new Map((cachedBook?.spine || []).map(s => [s.i, s.title]));
        items.sort((a, z) => (a.ch || 0) - (z.ch || 0) || (a.start || 0) - (z.start || 0));
        out.push({
          id: b.id, title: b.title, author: b.author || '',
          count: items.length, shown: Math.min(items.length, 2000),
          items: items.slice(0, 2000).map(n => ({
            id: n.id, ch: n.ch || 0, start: n.start || 0, end: n.end || 0,
            text: n.text || '', note: n.note || '', color: n.color || 'y',
            page: n.page || '', stale: !!n.stale,
            chTitle: titles.get(n.ch || 0) || ''
          }))
        });
      }
      out.sort((a, b) => b.count - a.count);
      return jsonResponse({ books: out });
    }

    if (parts[0] === 'notes' && parts[1] === 'export_all') {
      await ensureLocalStateLoaded();
      const blocks = [];
      let total = 0, bookCnt = 0;
      for (const b of (cloudRuntime.state.books || [])) {
        let noteObj = await idbGet('notes', b.id).catch(() => null);
        const rIdx = cloudRuntime.state.notesIndex?.[b.id];
        if (!noteObj && rIdx?.fileId && navigator.onLine && cloudRuntime.auth) {
          noteObj = await withNoteLock(b.id, async () => {
            const dl = await driveDownloadJson(rIdx.fileId).catch(() => null);
            if (dl) await idbSet('notes', b.id, dl);
            return dl;
          });
        }
        const items = (noteObj?.items || []).filter(i => !i.mark)
          .sort((a, z) => (a.ch || 0) - (z.ch || 0) || (a.start || 0) - (z.start || 0));
        if (!items.length) continue;
        total += items.length; bookCnt++;
        const fullB = (await idbGet('books', b.id).catch(() => null)) || b;
        blocks.push('', '---', '', `# 《${b.title}》${b.author ? '· ' + b.author : ''}`, '', `> 本书 ${items.length} 条`);
        blocks.push(...formatBookNotesMarkdown(fullB, items, 1));
      }
      const md = [`# 全部读书笔记`, '', `> ${bookCnt} 本书 · 共 ${total} 条`, '', ...blocks].join('\n').trimEnd() + '\n';
      return jsonResponse({ markdown: md, path: 'Google 云盘同步 · 可一键复制全文', count: total, books: bookCnt });
    }

    if (parts.length === 1 && parts[0] === 'search') {
      const q = qs.get('q') || '';
      const offset = Math.max(0, Number(qs.get('offset') || 0));
      const limit = Math.min(50, Math.max(1, Number(qs.get('limit') || 20)));
      const caseSensitive = qs.get('case') === '1';
      await ensureLocalStateLoaded();
      const out = [];
      let scanned = 0;
      for (const b of (cloudRuntime.state.books || [])) {
        if (!cloudRuntime.cachedBookSet.has(b.id)) continue;
        scanned++;
        const res = await localSearchSingleBook(b.id, q, { limit: 8, caseSensitive });
        if (res.total > 0) {
          out.push({
            id: b.id, title: b.title, author: b.author || '',
            count: res.total, shown: res.hits.length, hits: res.hits
          });
        }
      }
      out.sort((a, b) => b.count - a.count);
      return jsonResponse({
        books: out.slice(offset, offset + limit),
        bookTotal: out.length,
        offset, limit, ms: 5,
        scanned,
        total: out.reduce((s, x) => s + x.count, 0)
      });
    }

    if (parts.length === 1 && parts[0] === 'cache') {
      return jsonResponse({ pages: 0, inbox: 0, exports: 0, trash: 0, mem: 0, freed: 0, ok: true });
    }

    if (method === 'GET' && parts.length === 1 && parts[0] === 'trash') {
      return jsonResponse({ items: [] });
    }

    // /api/book/<bid>/...
    if (parts[0] === 'book' && parts.length >= 2) {
      const bid = parts[1];
      const rest = parts.slice(2);
      await ensureLocalStateLoaded();

      if (method === 'DELETE' && rest.length === 0) {
        return jsonResponse({ error: '为保护数据安全，删书请在电脑端静读操作（移入回收站后会自动同步）' }, 403);
      }

      // 打开书快照：自动按需从 Google 云盘下载整本 .jdbpak
      if (method === 'GET' && rest.length === 0) {
        await ensureT2SLoaded();
        const bookData = await ensureBookDownloadedOnDevice(bid, true);
        let progress = cloudRuntime.state.progress[bid] || {};
        if (qs.get('rp')) {
          try {
            const tp = JSON.parse(qs.get('rp'));
            if (tp && Number.isInteger(tp.ch)) progress = tp;
          } catch { }
        }
        const sParam = qs.get('s') || '';
        const actualSimp = sParam === 'auto' ? !!(bookData.trad && progress.simp) : (sParam === '1');
        const bCopy = JSON.parse(JSON.stringify(bookData));
        if (actualSimp) {
          bCopy.title = cloudToSimp(bCopy.title || '');
          bCopy.author = cloudToSimp(bCopy.author || '');
          bCopy.spine = (bCopy.spine || []).map(s => ({ ...s, title: cloudToSimp(s.title || '') }));
          bCopy.toc = (bCopy.toc || []).map(t => ({ ...t, title: cloudToSimp(t.title || '') }));
        }
        let notesObj = await idbGet('notes', bid).catch(() => null);
        const rIdx = cloudRuntime.state.notesIndex?.[bid];
        if (!notesObj && rIdx?.fileId && navigator.onLine && cloudRuntime.auth) {
          notesObj = await driveDownloadJson(rIdx.fileId).catch(() => null);
          if (notesObj) {
            await idbSet('notes', bid, notesObj);
            cloudRuntime.syncedNoteHashes[bid] = rIdx.hash || '';
          }
        }
        notesObj = notesObj || { items: [], deleted: [] };
        notesObj.contentRevision = bCopy.contentRevision || 0;
        const pinPref = sanitizePinPref(cloudRuntime.state.preferences[bid]) || {};
        const localReading = cloudRuntime.deviceBookReading?.[bid];
        const preferences = localReading ? { ...pinPref, reading: localReading } : { ...pinPref };
        return jsonResponse({ book: bCopy, progress, notes: notesObj, preferences, simp: actualSimp });
      }

      if (method === 'GET' && rest[0] === 'chapter' && rest.length === 2) {
        await ensureT2SLoaded();
        const ch = Number(rest[1]);
        let chRec = await idbGet('chapters', `${bid}:${ch}`).catch(() => null);
        if (!chRec) {
          await ensureBookDownloadedOnDevice(bid, false);
          chRec = await idbGet('chapters', `${bid}:${ch}`).catch(() => null);
        }
        if (!chRec) return new Response('<p class="muted">（尚未缓存这一节，请联网打开本书自动下载）</p>', { status: 404 });
        const simp = qs.get('s') === '1';
        const htmlOut = simp ? cloudSimpHtml(chRec.html) : chRec.html;
        return new Response(htmlOut, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Jingdu-Revision': String(chRec.rev || 0)
          }
        });
      }

      if (rest[0] === 'notes') {
        if (method === 'GET') {
          const n = (await idbGet('notes', bid).catch(() => null)) || { items: [], deleted: [] };
          const cachedB = await idbGet('books', bid).catch(() => null);
          const catB = (cloudRuntime.state.books || []).find(x => x.id === bid);
          return jsonResponse({
            items: n.items || [],
            deleted: n.deleted || [],
            contentRevision: cachedB?.contentRevision ?? catB?.contentRevision ?? (n.contentRevision || 0)
          });
        }
        const incoming = await parseBody();
        const merged = await withNoteLock(bid, async () => {
          const cur = (await idbGet('notes', bid).catch(() => null)) || { items: [], deleted: [] };
          const m = mergeNoteObjects(cur, incoming);
          await idbSet('notes', bid, m);
          return m;
        });
        cloudRuntime.dirtyNotes.add(bid);
        await persistLocalState();
        scheduleCloudSync(1800);
        return jsonResponse({
          ok: true,
          count: merged.items.length,
          items: merged.items,
          deleted: merged.deleted,
          contentRevision: incoming.contentRevision || 0
        });
      }

      if (method === 'POST' && rest[0] === 'progress') {
        const d = await parseBody();
        const tsSec = normSec(d.ts) || (Date.now() / 1000);
        const prev = cloudRuntime.state.progress[bid];
        if (!prev || tsSec >= normSec(prev.ts)) {
          cloudRuntime.state.progress[bid] = {
            ch: d.ch || 0,
            off: d.off || 0,
            pct: d.pct || 0,
            simp: !!d.simp,
            cr: d.cr || 0,
            ts: tsSec
          };
          cloudRuntime.dirtyState = true;
          await persistLocalState();
          scheduleCloudSync(8000);
        }
        return jsonResponse({ ok: true });
      }

      if (method === 'POST' && rest[0] === 'preferences') {
        const d = await parseBody();
        if ('reading' in d) {
          if (!cloudRuntime.deviceBookReading) cloudRuntime.deviceBookReading = {};
          if (d.reading === null) delete cloudRuntime.deviceBookReading[bid];
          else cloudRuntime.deviceBookReading[bid] = d.reading;
          await idbSet('kv', 'deviceBookReading', cloudRuntime.deviceBookReading).catch(() => {});
        }
        if ('pinned' in d) {
          const cur = sanitizePinPref(cloudRuntime.state.preferences[bid]) || {};
          cur.pinned = !!d.pinned;
          if (cur.pinned) cur.pinnedAt = Date.now() / 1000;
          else delete cur.pinnedAt;
          cur._mt = Date.now();
          cloudRuntime.state.preferences[bid] = cur;
          cloudRuntime.dirtyState = true;
          await persistLocalState();
          scheduleCloudSync(2500);
        }
        const outPref = { ...(sanitizePinPref(cloudRuntime.state.preferences[bid]) || {}) };
        if (cloudRuntime.deviceBookReading?.[bid]) {
          outPref.reading = cloudRuntime.deviceBookReading[bid];
        }
        return jsonResponse(outPref);
      }

      if (method === 'GET' && rest[0] === 'search') {
        const q = qs.get('q') || '';
        const offset = Math.max(0, Number(qs.get('offset') || 0));
        const limit = Math.min(400, Math.max(1, Number(qs.get('limit') || 60)));
        const chapter = qs.get('chapter') !== null && qs.get('chapter') !== '' ? Number(qs.get('chapter')) : null;
        const res = await localSearchSingleBook(bid, q, {
          simp: qs.get('s') === '1',
          offset, limit, chapter,
          caseSensitive: qs.get('case') === '1'
        });
        return jsonResponse(res);
      }

      if (method === 'POST' && rest[0] === 'rename') {
        const d = await parseBody();
        const nextTitle = String(d.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!nextTitle) return jsonResponse({ error: '书名不能为空' }, 400);
        const nextAuthor = 'author' in d ? String(d.author || '').replace(/\s+/g, ' ').trim().slice(0, 100) : undefined;
        const catB = (cloudRuntime.state.books || []).find(x => x.id === bid);
        if (catB) {
          catB.title = nextTitle;
          if (nextAuthor !== undefined) catB.author = nextAuthor;
          cloudRuntime.dirtyState = true;
          await persistLocalState();
          scheduleCloudSync(2500);
        }
        const cachedB = await idbGet('books', bid).catch(() => null);
        if (cachedB) {
          cachedB.title = nextTitle;
          if (nextAuthor !== undefined) cachedB.author = nextAuthor;
          await idbSet('books', bid, cachedB).catch(() => {});
        }
        return jsonResponse({ ok: true, title: nextTitle, author: nextAuthor ?? (catB?.author || cachedB?.author || '') });
      }

      if (rest[0] === 'export') {
        const b = (await idbGet('books', bid).catch(() => null)) || (cloudRuntime.state.books || []).find(x => x.id === bid) || { title: bid, spine: [] };
        const noteObj = (await idbGet('notes', bid).catch(() => null)) || { items: [] };
        const items = (noteObj.items || []).filter(i => !i.mark)
          .sort((a, z) => (a.ch || 0) - (z.ch || 0) || (a.start || 0) - (z.start || 0));
        const md = [
          `# ${b.title || bid}`,
          '',
          `> ${[b.author, `共 ${items.length} 条笔记`].filter(Boolean).join(' · ')}`,
          ...formatBookNotesMarkdown(b, items, 1)
        ].join('\n').trimEnd() + '\n';
        return jsonResponse({ markdown: md, path: '已从手机离线笔记生成（点下方复制全文）' });
      }
    }

    return jsonResponse({ error: '此操作需在电脑端静读中执行' }, 400);
  }

  /* ══════════════════════ 拦截器安装（仅在手机独立 PWA 模式下激活） ══════════════════════ */
  async function hydrateImgElement(img) {
    if (!IS_CLOUD_STANDALONE || !img) return;
    const rawSrc = img.getAttribute('src') || '';
    if (rawSrc.startsWith('blob:')) return;
    const m = rawSrc.match(/\/api\/book\/([^/?#]+)\/([^?#]+)/);
    if (!m) return;
    const bid = decodeURIComponent(m[1]);
    const tail = m[2].split('/').map(decodeURIComponent).join('/');
    if (tail === 'cover' && coverUrlMap.has(bid)) {
      img.src = coverUrlMap.get(bid);
      img.classList.add('ready', 'instant');
      return;
    }
    const cacheKey = `${bid}/${tail}`;
    if (blobUrlCache.has(cacheKey)) {
      img.src = blobUrlCache.get(cacheKey);
      img.classList.add('ready');
      return;
    }
    let rec = null;
    if (tail === 'cover') {
      rec = (await idbGet('covers', bid).catch(() => null)) ||
            (await idbGet('assets', `${bid}/cover`).catch(() => null));
      if (rec?.blob) {
        registerCoverBlob(bid, rec.blob);
        const covUrl = coverUrlMap.get(bid);
        if (covUrl) {
          img.src = covUrl;
          img.classList.add('ready', 'instant');
        }
        return;
      }
    } else {
      rec = await idbGet('assets', `${bid}/${tail}`).catch(() => null);
    }
    if (rec && rec.blob) {
      const objUrl = URL.createObjectURL(rec.blob);
      blobUrlCache.set(cacheKey, objUrl);
      if (blobUrlCache.size > 220) {
        for (const [oldK, oldU] of blobUrlCache.entries()) {
          if (!oldK.endsWith('/cover')) {
            try { URL.revokeObjectURL(oldU); } catch { }
            blobUrlCache.delete(oldK);
            if (blobUrlCache.size <= 180) break;
          }
        }
      }
      img.src = objUrl;
      img.classList.add('ready');
    }
  }

  function hydrateAllBookImages() {
    if (!IS_CLOUD_STANDALONE) return;
    document.querySelectorAll('img[src*="/api/book/"]').forEach(img => {
      hydrateImgElement(img);
    });
  }

  if (IS_CLOUD_STANDALONE) {
    document.documentElement.dataset.cloudStandalone = '1';

    // 注册离线 Service Worker，并支持后台静默检测新版本无感生效
    if ('serviceWorker' in navigator) {
      let swRefreshing = false;
      let pendingReloadOnShelf = false;
      const hadController = !!navigator.serviceWorker.controller;

      navigator.serviceWorker.register('./sw.js').then(reg => {
        setTimeout(() => reg.update().catch(() => {}), 1500);
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) reg.update().catch(() => {});
        });
      }).catch(() => {});

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || swRefreshing) return;
        if (document.documentElement.dataset.view === 'library' && document.getElementById('modal')?.hidden) {
          swRefreshing = true;
          location.reload();
        } else {
          pendingReloadOnShelf = true;
        }
      });

      new MutationObserver(() => {
        if (pendingReloadOnShelf && !swRefreshing && document.documentElement.dataset.view === 'library') {
          swRefreshing = true;
          location.reload();
        }
      }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-view'] });
    }

    // 首次启动 Service Worker 尚未接管前的图片兜底回填
    document.addEventListener('error', ev => {
      const t = ev.target;
      if (t && t.tagName === 'IMG' && (t.getAttribute('src') || '').includes('/api/book/')) {
        hydrateImgElement(t);
      }
    }, true);

    // 拦截所有同源 /api/ 请求到 IndexedDB + Google Drive 引擎
    window.fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : (input?.url || String(input));
      let u;
      try { u = new URL(urlStr, location.href); } catch { return rawFetch(input, init); }
      if (u.origin === location.origin && u.pathname.includes('/api/')) {
        return handleStandaloneApi(u, init);
      }
      return rawFetch(input, init);
    };

    // 页面隐藏时 flushProgress 会调用 navigator.sendBeacon，同样转交给本地路由以立即写入 IndexedDB
    if (navigator.sendBeacon) {
      const origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = (url, data) => {
        try {
          const u = new URL(url, location.href);
          if (u.origin === location.origin && u.pathname.includes('/api/')) {
            handleStandaloneApi(u, { method: 'POST', body: data }).catch(() => {});
            return true;
          }
        } catch { }
        return origBeacon(url, data);
      };
    }
  }

  /* ══════════════════════ 双端续读提醒（微信读书式体验） ══════════════════════ */
  let lastPromptedRemoteTs = 0;
  function checkCrossDeviceProgress(remoteProg) {
    const activeBook = typeof book !== 'undefined' ? book : null;
    if (!remoteProg || !activeBook || document.documentElement.dataset.view !== 'reader') return;
    const rts = normSec(remoteProg.ts);
    const localTs = normSec(window.lastUserReadTs || 0);
    if (!rts || rts <= localTs + 3 || rts <= lastPromptedRemoteTs + 1) return;
    const cur = typeof currentAnchor === 'function' ? currentAnchor() : null;
    if (!cur) return;
    if (remoteProg.ch === cur.ch && Math.abs((remoteProg.off || 0) - (cur.off || 0)) < 360) return;

    lastPromptedRemoteTs = rts;
    showJumpBanner(remoteProg);
  }

  function showJumpBanner(remoteProg) {
    const activeBook = typeof book !== 'undefined' ? book : null;
    let bar = document.getElementById('cloudJumpBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'cloudJumpBar';
      bar.className = 'cloud-jump-bar';
      document.body.appendChild(bar);
    }
    const chTitle = activeBook?.spine?.[remoteProg.ch]?.title || `第 ${(remoteProg.ch || 0) + 1} 节`;
    bar.innerHTML = `
      <span>另一端已读到 <b>${esc(chTitle.slice(0, 18))}</b>（${remoteProg.pct || 0}%）</span>
      <button class="btn tiny" id="cjGo">跳过去</button>
      <button class="btn tiny ghost" id="cjDismiss">忽略</button>
    `;
    bar.hidden = false;
    document.getElementById('cjGo').onclick = async () => {
      bar.hidden = true;
      window.lastUserReadTs = normSec(remoteProg.ts);
      if (typeof pushBack === 'function') pushBack();
      if (typeof goto === 'function') await goto(remoteProg.ch || 0, remoteProg.off || 0);
    };
    document.getElementById('cjDismiss').onclick = () => { bar.hidden = true; };
  }

  /* ══════════════════════ 界面交互：顶栏状态点、手机欢迎卡、双端控制面板 ══════════════════════ */
  let pcStatusCache = null;

  function updateCloudHeaderBadge() {
    const btn = document.getElementById('btnCloud');
    if (!btn) return;
    let dot = btn.querySelector('.cloud-dot');
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'cloud-dot off';
      btn.appendChild(dot);
    }
    if (IS_CLOUD_STANDALONE) {
      const hasAuth = !!cloudRuntime.auth;
      const dotCls = cloudRuntime.syncing ? 'syncing'
        : cloudRuntime.lastError ? 'err'
        : hasAuth ? 'ok' : 'off';
      dot.className = 'cloud-dot ' + dotCls;
      const tip = cloudRuntime.syncing ? '正在同步 Google 云盘…'
        : cloudRuntime.lastError ? ('同步异常：' + cloudRuntime.lastError)
        : hasAuth ? 'Google 云盘已连接' : '连接 Google 云盘';
      btn.title = tip;
      btn.setAttribute('aria-label', tip);
    } else if (pcStatusCache) {
      const dotCls = pcStatusCache.syncing ? 'syncing'
        : pcStatusCache.lastError ? 'err'
        : pcStatusCache.connected ? 'ok' : 'off';
      dot.className = 'cloud-dot ' + dotCls;
      const tip = pcStatusCache.syncing ? '正在同步 Google 云盘…'
        : pcStatusCache.lastError ? ('同步异常：' + pcStatusCache.lastError)
        : pcStatusCache.connected ? 'Google 云盘双端同步已开启' : 'Google 云盘双端同步';
      btn.title = tip;
      btn.setAttribute('aria-label', tip);
    }
  }

  function renderCloudWelcomeBanner() {
    if (!IS_CLOUD_STANDALONE) return;
    let host = document.getElementById('cloudSetupBanner');
    const lib = document.getElementById('library');
    if (!lib) return;
    const hasBooks = (cloudRuntime.state?.books?.length || 0) > 0;
    if (cloudRuntime.auth && hasBooks) {
      if (host) host.hidden = true;
      return;
    }
    if (!host) {
      host = document.createElement('div');
      host.id = 'cloudSetupBanner';
      host.className = 'cloud-setup-card';
      const filterBar = lib.querySelector('.lib-filter');
      lib.insertBefore(host, filterBar ? filterBar.nextSibling : lib.firstChild);
    }
    host.hidden = false;

    if (cloudRuntime.auth && !hasBooks) {
      if (cloudRuntime.syncing) {
        const pct = cloudRuntime.stepPct || 25;
        host.innerHTML = `
          <h3>正在从 Google 云盘拉取书库…</h3>
          <p class="muted" style="margin-bottom:.7em">${esc(cloudRuntime.phase || '正在连接 Google Drive 接口…')}</p>
          <div class="cloud-prog-bar"><i style="width:${pct}%"></i></div>
        `;
      } else {
        const errHint = cloudRuntime.lastError
          ? `连接出错：<b>${esc(cloudRuntime.lastError)}</b><br/><span style="font-size:.92em">请确认：① iPhone 已开启代理/VPN（确保 Safari 能正常访问 Google）；② 若刚在电脑端重新授权过，请重新复制最新配对码。</span>`
          : '云端暂未读取到书架索引，请点下方按钮重试同步。';
        host.innerHTML = `
          <h3>尚未拉取到云端书籍</h3>
          <p class="muted">${errHint}</p>
          <div style="display:flex;gap:.55em;flex-wrap:wrap">
            <button class="btn" id="bannerRetrySync">立即重试同步</button>
            <button class="btn ghost" id="bannerResetPair">重新粘贴配对码</button>
          </div>
        `;
        document.getElementById('bannerRetrySync').onclick = () => syncStandaloneWithDrive({ silent: false });
        document.getElementById('bannerResetPair').onclick = async () => {
          await clearCloudAuth();
          cloudRuntime.lastError = '';
          renderCloudWelcomeBanner();
          updateCloudHeaderBadge();
        };
      }
      return;
    }

    host.innerHTML = `
      <h3>连接你的 Google 云盘书库</h3>
      <p class="muted">
        1. 若在 iPhone Safari 中打开，建议先点底部「分享 → <b>添加到主屏幕</b>」，再从桌面图标进入全屏模式。<br/>
        2. 在电脑端静读点顶栏「<b>云同步 → 复制手机配对码</b>」，粘贴到下方即可永久绑定（无需反复登录）：
      </p>
      <div class="cloud-pair-row">
        <input id="bannerPairInput" class="inp" type="text" placeholder="粘贴 JDP1. 开头的手机配对码…" autocomplete="off" autocapitalize="off" spellcheck="false"/>
        <button class="btn" id="bannerPairBtn">立即连接</button>
      </div>
      <div style="margin-top:.6em">
        <label class="btn tiny ghost" style="cursor:pointer">
          或导入配对密钥文件 (.txt)
          <input id="bannerPairFile" type="file" accept=".txt,.json,text/plain,application/json" hidden/>
        </label>
      </div>
    `;
    const connectWithStr = async raw => {
      try {
        const parsed = parsePairCode(raw);
        await saveCloudAuth(parsed);
        toast('正在验证并拉取 Google 云盘书架…', 3500);
        const r = await syncStandaloneWithDrive({ silent: false });
        if (!r.ok) throw new Error(r.error || '连接失败');
        renderCloudWelcomeBanner();
      } catch (e) {
        toast(e.message || String(e), 4500);
      }
    };
    document.getElementById('bannerPairBtn').onclick = () => connectWithStr(document.getElementById('bannerPairInput').value);
    document.getElementById('bannerPairFile').onchange = async e => {
      const f = e.target.files?.[0];
      if (f) await connectWithStr(await f.text());
    };
  }

  /* ── 手机端云同步与离线管理面板 ── */
  async function openStandaloneCloudModal() {
    await ensureLocalStateLoaded();
    await loadCloudAuth();
    const auth = cloudRuntime.auth;
    const totalBooks = (cloudRuntime.state.books || []).length;
    const cachedCount = (cloudRuntime.state.books || []).filter(b => cloudRuntime.cachedBookSet.has(b.id)).length;
    const uncachedBooks = (cloudRuntime.state.books || []).filter(b => !cloudRuntime.cachedBookSet.has(b.id));
    const uncachedBytes = uncachedBooks.reduce((s, b) => s + (b.bundleSize || 0), 0);

    modal('云书架与离线管理', `
      <div class="cloud-box">
        <div class="cloud-stat-row">
          <div>
            <strong>${auth ? ('已连接 Google 云盘' + (auth.em ? `（${esc(auth.em)}）` : '')) : '尚未连接 Google 云盘'}</strong>
            <div class="muted" style="font-size:.84em;margin-top:.2em">
              上次同步：${fmtTime(cloudRuntime.lastSyncAt)}
              ${cloudRuntime.dirtyNotes.size || cloudRuntime.dirtyState ? ' · <span style="color:var(--accent)">有离线改动待上传</span>' : ''}
            </div>
            ${cloudRuntime.lastError ? `<div class="bad" style="font-size:.84em;margin-top:.25em">最近错误：${esc(cloudRuntime.lastError)}</div>` : ''}
          </div>
          ${auth ? `<button class="btn tiny" id="mCloudSyncNow" ${cloudRuntime.syncing ? 'disabled' : ''}>${cloudRuntime.syncing ? '同步中…' : '立即同步'}</button>` : ''}
        </div>

        ${auth ? `
        <hr class="cloud-hr"/>
        <p class="muted" style="font-size:.86em;margin:.2em 0 .75em">
          本机已离线缓存 <b>${cachedCount} / ${totalBooks}</b> 本书（点开任意书即自动整本缓存）。
        </p>
        <div>
          <button class="btn tiny ghost" id="mOpenCachePanel">清理缓存…</button>
          <button class="btn tiny ghost" id="mOpenTtsCfg" style="margin-left:.4em">听书引擎…</button>
        </div>
        <hr class="cloud-hr"/>
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span class="muted" style="font-size:.84em">更换云盘账号或重新配对</span>
          <button class="btn tiny ghost" id="mDisconnectCloud">断开连接</button>
        </div>
        ` : `
        <hr class="cloud-hr"/>
        <p class="muted" style="font-size:.88em">粘贴电脑端静读生成的 <code>JDP1.</code> 配对码：</p>
        <div class="cloud-pair-row">
          <input id="mPairInp" class="inp" type="password" placeholder="JDP1.…"/>
          <button class="btn tiny" id="mPairGo">连接</button>
        </div>
        `}
      </div>
    `);

    const syncBtn = document.getElementById('mCloudSyncNow');
    if (syncBtn) syncBtn.onclick = async () => {
      syncBtn.disabled = true; syncBtn.textContent = '同步中…';
      await syncStandaloneWithDrive({ silent: false });
      openStandaloneCloudModal();
    };

    const openCacheBtn = document.getElementById('mOpenCachePanel');
    if (openCacheBtn) openCacheBtn.onclick = () => openMobileCacheModal();
    const openTtsCfgBtn = document.getElementById('mOpenTtsCfg');
    if (openTtsCfgBtn) openTtsCfgBtn.onclick = () => {
      if (typeof window.openTtsEngineModal === 'function') window.openTtsEngineModal();
    };

    const discBtn = document.getElementById('mDisconnectCloud');
    if (discBtn) discBtn.onclick = async () => {
      if (!confirm('断开当前 Google 云盘连接？（本机未同步的笔记仍保留在手机缓存中）')) return;
      await clearCloudAuth();
      closeModal();
      renderCloudWelcomeBanner();
      updateCloudHeaderBadge();
    };

    const pairGo = document.getElementById('mPairGo');
    if (pairGo) pairGo.onclick = async () => {
      try {
        const parsed = parsePairCode(document.getElementById('mPairInp').value);
        await saveCloudAuth(parsed);
        closeModal();
        toast('正在拉取云端书库…');
        await syncStandaloneWithDrive({ silent: false });
      } catch (e) { toast(e.message, 4000); }
    };
  }

  /* ── 电脑端 PC 云同步配置与配对面板 ── */
  let pcPollTimer = null;
  async function fetchPcCloudStatus() {
    try {
      const r = await rawFetch('/api/cloud/status', { cache: 'no-store' });
      if (r.ok) {
        pcStatusCache = await r.json();
        updateCloudHeaderBadge();
      }
    } catch { }
    return pcStatusCache;
  }

  async function openPcCloudModal() {
    clearInterval(pcPollTimer);
    const st = await fetchPcCloudStatus();
    if (!st) return toast('无法读取云同步状态');

    const pct = st.total > 0 ? Math.round((st.done / st.total) * 100) : (st.syncing ? 25 : 100);
    modal('Google 云盘双端同步（PC ⇄ iPhone）', `
      <div class="cloud-box">
        <div class="cloud-stat-row">
          <div>
            <strong>${st.connected
              ? `✓ 已连接 Google 云盘${st.email ? `（${esc(st.email)}）` : ''}`
              : (st.configured ? '已填入凭证 · 待点击右侧按钮完成授权' : '第一步：导入 Google 云盘个人凭证')}</strong>
            <div class="muted" style="font-size:.84em;margin-top:.25em" id="pcSyncPhase">
              ${st.syncing ? esc(st.phase || '正在同步…') : `上次同步：${fmtTime(st.lastSyncAt)} · 云端目录：/${esc(st.folderName)}`}
            </div>
            ${st.lastError ? `<div class="bad" style="font-size:.84em;margin-top:.25em" id="pcSyncErr">错误：${esc(st.lastError)}</div>` : '<div id="pcSyncErr"></div>'}
          </div>
          <div style="display:flex;gap:.45em;flex-wrap:wrap">
            ${st.connected ? `<button class="btn tiny" id="pcSyncNowBtn" ${st.syncing ? 'disabled' : ''}>${st.syncing ? '同步中…' : '立即同步'}</button>` : ''}
            ${st.configured && !st.connected ? `<button class="btn tiny" id="pcAuthBtn">授权连接 Google 云盘</button>` : ''}
          </div>
        </div>

        <div id="pcProgWrap" ${st.syncing ? '' : 'hidden'} style="margin-top:.75em">
          <div class="cloud-prog-bar"><i id="pcProgBar" style="width:${pct}%"></i></div>
        </div>

        <hr class="cloud-hr"/>

        <details ${st.connected ? '' : 'open'}>
          <summary class="cloud-summary">1. Google OAuth 凭证配置 ${st.clientIdHint ? `<span class="muted">（已配置 ${esc(st.clientIdHint)}）</span>` : ''}</summary>
          <div style="margin-top:.7em">
            <p class="muted" style="font-size:.84em;margin:0 0 .6em;line-height:1.7">
              在 Google Cloud Console 启用 <b>Google Drive API</b>，OAuth 同意屏幕设为「外部 + 发布应用」，凭据处新建「<b>桌面应用 (Desktop app)</b>」客户端并下载 JSON 文件，直接拖入或选择该 JSON 即可（无需填写任何回调网址）：
            </p>
            <div style="margin-bottom:.6em">
              <label class="btn tiny" style="cursor:pointer">
                选择 Google 下载的 client_secret.json 文件
                <input id="pcSecretFile" type="file" accept=".json,application/json" hidden/>
              </label>
            </div>
            <div class="ctl row" style="grid-template-columns:6.5em 1fr;margin-bottom:.4em">
              <label>Client ID</label>
              <input id="pcClientId" class="inp" placeholder="xxx.apps.googleusercontent.com"/>
            </div>
            <div class="ctl row" style="grid-template-columns:6.5em 1fr;margin-bottom:.5em">
              <label>Client Secret</label>
              <input id="pcClientSecret" class="inp" type="password" placeholder="GOCSPX-…"/>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center">
              <label style="font-size:.86em;display:flex;align-items:center;gap:.4em">
                <input type="checkbox" id="pcAutoSync" ${st.autoSync ? 'checked' : ''}/> 导入/划线/翻页后自动同步
              </label>
              <div style="display:flex;gap:.4em">
                ${st.connected ? `<button class="btn tiny ghost" id="pcDisconnectBtn">断开账号</button>` : ''}
                <button class="btn tiny" id="pcSaveCredBtn">保存并连接 Google 云盘</button>
              </div>
            </div>
          </div>
        </details>

        <hr class="cloud-hr"/>

        <h4 class="cloud-sec-title">2. 部署与绑定 iPhone 手机端（免开电脑 · 支持离线阅读）</h4>
        <p class="muted" style="font-size:.85em;margin:.3em 0 .75em;line-height:1.7">
          ① 下载下方的<b>纯静态阅读器壳（约 120 KB，不含任何私人书籍与密钥）</b>，免费拖入 Cloudflare Pages 或传到 GitHub Pages 拿到一个 <code>https://</code> 网址；<br/>
          ② 用 iPhone Safari 打开该网址 → 点底部「分享 → <b>添加到主屏幕</b>」；<br/>
          ③ 从手机桌面打开「静读」，粘贴下方的<b>一键配对码</b>即可永久同步全部书籍、划线与阅读进度！
        </p>
        <div style="display:flex;gap:.5em;flex-wrap:wrap">
          <a class="btn tiny" href="/api/cloud/pwa-zip" download="静读-手机端PWA站点包.zip" style="text-decoration:none">下载手机端 PWA 站点包 (.zip)</a>
          <button class="btn tiny ${st.connected ? '' : 'ghost'}" id="pcCopyPairBtn" ${st.connected ? '' : 'disabled'}>复制手机一键配对码</button>
          <button class="btn tiny ghost" id="pcSavePairFileBtn" ${st.connected ? '' : 'disabled'}>另存配对密钥文件 (.txt)</button>
        </div>
      </div>
    `);

    const secretFile = document.getElementById('pcSecretFile');
    secretFile.onchange = async e => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const j = JSON.parse(await f.text());
        const src = j.installed || j.web || j;
        if (!src.client_id || !src.client_secret) throw new Error('该 JSON 文件里没有 client_id / client_secret');
        document.getElementById('pcClientId').value = src.client_id;
        document.getElementById('pcClientSecret').value = src.client_secret;
        toast('已识别 JSON 凭证，正在发起 Google 授权…');
        await saveAndStartPcOAuth();
      } catch (err) { toast('读取 JSON 失败：' + err.message, 4000); }
    };

    async function saveAndStartPcOAuth() {
      const cid = document.getElementById('pcClientId').value.trim();
      const cs = document.getElementById('pcClientSecret').value.trim();
      const autoSync = document.getElementById('pcAutoSync').checked;
      try {
        if (cid || cs) {
          await api('/api/cloud/credentials', {
            method: 'POST',
            body: JSON.stringify({ client_id: cid, client_secret: cs, auto_sync: autoSync })
          });
        } else {
          await api('/api/cloud/settings', {
            method: 'POST',
            body: JSON.stringify({ auto_sync: autoSync })
          });
        }
        const authRes = await api('/api/cloud/auth-url');
        window.open(authRes.url, '_blank', 'noopener');
        toast('已在浏览器打开 Google 授权页，请在授权后回到此窗口', 5000);
      } catch (err) { toast(err.message, 4000); }
    }

    document.getElementById('pcSaveCredBtn').onclick = saveAndStartPcOAuth;
    const authBtn = document.getElementById('pcAuthBtn');
    if (authBtn) authBtn.onclick = async () => {
      try {
        const authRes = await api('/api/cloud/auth-url');
        window.open(authRes.url, '_blank', 'noopener');
      } catch (err) { toast(err.message, 4000); }
    };

    document.getElementById('pcAutoSync').onchange = async e => {
      try {
        await api('/api/cloud/settings', { method: 'POST', body: JSON.stringify({ auto_sync: e.target.checked }) });
      } catch { }
    };

    const syncNowBtn = document.getElementById('pcSyncNowBtn');
    if (syncNowBtn) syncNowBtn.onclick = async () => {
      syncNowBtn.disabled = true; syncNowBtn.textContent = '同步中…';
      try {
        await api('/api/cloud/sync', { method: 'POST', body: '{}' });
      } catch (err) { toast(err.message, 4000); }
    };

    const discBtn = document.getElementById('pcDisconnectBtn');
    if (discBtn) discBtn.onclick = async () => {
      if (!confirm('断开电脑端与 Google 云盘的连接？（云盘和本地已有的书与笔记均不会删除）')) return;
      await api('/api/cloud/disconnect', { method: 'POST', body: '{}' });
      openPcCloudModal();
    };

    const copyPairBtn = document.getElementById('pcCopyPairBtn');
    if (copyPairBtn) copyPairBtn.onclick = async () => {
      try {
        const r = await api('/api/cloud/pair-code');
        if (await copyText(r.code)) toast('手机配对码已复制！发到 iPhone 粘贴即可绑定', 3800);
      } catch (err) { toast(err.message, 4000); }
    };

    const savePairBtn = document.getElementById('pcSavePairFileBtn');
    if (savePairBtn) savePairBtn.onclick = async () => {
      try {
        const r = await api('/api/cloud/pair-code');
        const blob = new Blob([r.code], { type: 'text/plain; charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = '静读手机配对码.txt';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      } catch (err) { toast(err.message, 4000); }
    };

    // 弹窗打开期间每 1.5 秒刷新实时同步进度与授权回调完成状态
    let wasConnected = st.connected;
    let wasSyncing = st.syncing;
    pcPollTimer = setInterval(async () => {
      if (document.getElementById('modal')?.hidden) {
        clearInterval(pcPollTimer);
        return;
      }
      const cur = await fetchPcCloudStatus();
      if (!cur) return;
      if (cur.connected !== wasConnected || (wasSyncing && !cur.syncing)) {
        wasConnected = cur.connected;
        wasSyncing = cur.syncing;
        openPcCloudModal();
        if (!cur.syncing && typeof loadLibrary === 'function' && document.documentElement.dataset.view === 'library') {
          loadLibrary();
        }
        return;
      }
      wasSyncing = cur.syncing;
      const ph = document.getElementById('pcSyncPhase');
      if (ph) ph.textContent = cur.syncing ? (cur.phase || '正在同步…') : `上次同步：${fmtTime(cur.lastSyncAt)} · 云端目录：/${cur.folderName}`;
      const pw = document.getElementById('pcProgWrap');
      const pb = document.getElementById('pcProgBar');
      if (pw) pw.hidden = !cur.syncing;
      if (pb && cur.total > 0) pb.style.width = Math.round((cur.done / cur.total) * 100) + '%';
    }, 1500);
  }

  /* ══════════════════════ 初始化挂载 ══════════════════════ */
  window.openCloudSyncModal = () => {
    if (IS_CLOUD_STANDALONE) openStandaloneCloudModal();
    else openPcCloudModal();
  };
  window.ensureMobileBookCached = async bid => {
    if (!IS_CLOUD_STANDALONE) return true;
    await ensureBookDownloadedOnDevice(bid, true);
    if (typeof loadLibrary === 'function' && document.documentElement.dataset.view === 'library') {
      await loadLibrary();
    }
    return true;
  };
  window.isMobileBookCached = bid => !IS_CLOUD_STANDALONE || cloudRuntime.cachedBookSet.has(bid);
  const audioBlobUrlCache = new Map();

  async function ensureAudioBundleUnpacked(bid) {
    await ensureLocalStateLoaded();
    const meta = (cloudRuntime.state.books || []).find(b => b.id === bid);
    const syncedHash = await idbGet('kv', `audioHash:${bid}`).catch(() => '');
    if (syncedHash && (!meta?.audioHash || syncedHash === meta.audioHash)) return true;
    if (!meta?.audioFileId) return !!syncedHash;

    toast('正在从 Google 云盘缓存本书磁性男声语音包…', 3000);
    const buf = await driveDownloadBinary(meta.audioFileId, meta.audioSize);
    const { manifest, dataStart, buffer } = parseJdbkBuffer(buf);
    const items = [];
    for (const f of (manifest.files || [])) {
      const copied = buffer.slice(dataStart + f.offset, dataStart + f.offset + f.length);
      const mime = f.mime || 'application/octet-stream';
      items.push([`${bid}/${f.path}`, { blob: new Blob([copied], { type: mime }), mime }]);
    }
    const db = await openCloudDB();
    if (!db) throw new Error('浏览器离线存储不可用');
    await new Promise((res, rej) => {
      const tx = db.transaction(['assets', 'kv'], 'readwrite');
      const asStore = tx.objectStore('assets');
      for (const [k, v] of items) asStore.put(v, k);
      tx.objectStore('kv').put(meta.audioHash || 'ok', `audioHash:${bid}`);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('语音包缓存写入失败'));
    });
    return true;
  }

  window.hasCloudBookAudio = bid => {
    const meta = (cloudRuntime.state?.books || []).find(b => b.id === bid);
    return !!(meta && meta.audioFileId);
  };

  window.loadCloudChapterAudio = async (bid, chIdx) => {
    const ok = await ensureAudioBundleUnpacked(bid);
    if (!ok) return null;
    const mp3Key = `${bid}/tts/${chIdx}.mp3`;
    const cueKey = `${bid}/tts/${chIdx}.json`;
    const mp3Rec = await idbGet('assets', mp3Key).catch(() => null);
    if (!mp3Rec?.blob) return null;
    let audioUrl = audioBlobUrlCache.get(mp3Key);
    if (!audioUrl) {
      audioUrl = URL.createObjectURL(mp3Rec.blob);
      audioBlobUrlCache.set(mp3Key, audioUrl);
      while (audioBlobUrlCache.size > 24) {
        const [oldK, oldU] = audioBlobUrlCache.entries().next().value;
        try { URL.revokeObjectURL(oldU); } catch { }
        audioBlobUrlCache.delete(oldK);
      }
    }
    let cues = [];
    const cueRec = await idbGet('assets', cueKey).catch(() => null);
    if (cueRec?.blob) {
      try {
        const parsed = JSON.parse(await cueRec.blob.text());
        cues = parsed.cues || [];
      } catch { }
    }
    return { audioUrl, cues };
  };

  window.saveImportedBookToStandalone = async ({ bid, bookObj, chapters, allText, resBlobs, coverThumb }) => {
    await ensureLocalStateLoaded();
    const u16cum = Array.isArray(bookObj.cum) ? [...bookObj.cum] : computeU16Cum(allText || '', [0]);
    const db = await openCloudDB();
    if (db) {
      await new Promise((res, rej) => {
        const tx = db.transaction(['books', 'chapters', 'assets', 'texts', 'covers'], 'readwrite');
        tx.objectStore('books').put({ ...bookObj, cachedAt: Date.now() }, bid);
        const chStore = tx.objectStore('chapters');
        for (const ch of (chapters || [])) {
          chStore.put({ html: ch.html, rev: 0 }, `${bid}:${ch.i}`);
        }
        const asStore = tx.objectStore('assets');
        for (const [relPath, bytes, mime] of (resBlobs || [])) {
          asStore.put({ blob: new Blob([bytes], { type: mime }), mime }, `${bid}/res/${relPath}`);
        }
        if (coverThumb?.bytes) {
          const covRec = { blob: new Blob([coverThumb.bytes], { type: coverThumb.mime || 'image/jpeg' }), mime: coverThumb.mime || 'image/jpeg' };
          tx.objectStore('covers').put(covRec, bid);
          asStore.put(covRec, `${bid}/cover`);
        }
        tx.objectStore('texts').put({ text: allText || '', u16cum, rev: 0 }, bid);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    }
    if (coverThumb?.bytes) {
      const covBlob = new Blob([coverThumb.bytes], { type: coverThumb.mime || 'image/jpeg' });
      registerCoverBlob(bid, covBlob);
    }

    cloudRuntime.cachedBookSet.add(bid);
    const catalogEntry = {
      id: bid,
      title: bookObj.title,
      author: bookObj.author || '',
      cover: bookObj.cover || '',
      kind: bookObj.kind || 'epub',
      chars: bookObj.chars || 0,
      chapters: bookObj.chapters || (bookObj.spine?.length || 1),
      pages: bookObj.pages || 0,
      added: bookObj.added || (Date.now() / 1000),
      trad: !!bookObj.trad,
      contentRevision: 0,
      bundleFileId: '',
      bundleHash: '',
      bundleSize: 0,
      mobilePendingUpload: true
    };
    const restBooks = (cloudRuntime.state.books || []).filter(b => b.id !== bid);
    cloudRuntime.state.books = [catalogEntry, ...restBooks];
    cloudRuntime.dirtyState = true;
    await persistLocalState();
    scheduleCloudSync(800);
    return catalogEntry;
  };

  async function measureMobileCacheStats() {
    await ensureLocalStateLoaded();
    const pendingSet = new Set(
      (cloudRuntime.state?.books || []).filter(b => b?.mobilePendingUpload).map(b => b.id)
    );
    let booksBytes = 0;
    let coversBytes = 0;
    let shellBytes = 0;

    const db = await openCloudDB();
    if (db) {
      await new Promise(resolve => {
        try {
          const tx = db.transaction(['books', 'chapters', 'assets', 'texts', 'covers'], 'readonly');
          const sumCursor = (storeName, isPendingKey, sizeFn) => {
            const req = tx.objectStore(storeName).openCursor();
            req.onsuccess = e => {
              const c = e.target.result;
              if (!c) return;
              if (!isPendingKey(String(c.key))) sizeFn(c.value);
              c.continue();
            };
          };
          sumCursor('books', k => pendingSet.has(k), v => { booksBytes += Number(v?.bundleSize || 4096); });
          sumCursor('chapters', k => pendingSet.has(k.split(':')[0]), v => { booksBytes += (v?.html?.length || 0) * 1.4; });
          sumCursor('texts', k => pendingSet.has(k), v => { booksBytes += (v?.text?.length || 0) * 1.4; });
          sumCursor('assets', k => pendingSet.has(k.split('/')[0]), v => { booksBytes += (v?.blob?.size || 0); });
          const covReq = tx.objectStore('covers').openCursor();
          covReq.onsuccess = e => {
            const c = e.target.result;
            if (!c) return;
            if (!pendingSet.has(String(c.key))) coversBytes += (c.value?.blob?.size || 0);
            c.continue();
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    }

    if ('caches' in window) {
      try {
        const names = await caches.keys();
        for (const nm of names) {
          const c = await caches.open(nm);
          const reqs = await c.keys();
          for (const rq of reqs) {
            const rp = await c.match(rq);
            if (rp) {
              const b = await rp.clone().blob().catch(() => null);
              if (b) shellBytes += b.size;
            }
          }
        }
      } catch { }
    }
    return { booksBytes: Math.round(booksBytes), coversBytes: Math.round(coversBytes), shellBytes: Math.round(shellBytes), pendingSet };
  }

  async function openMobileCacheModal() {
    if (!IS_CLOUD_STANDALONE) {
      if (typeof showCache === 'function') showCache();
      return;
    }
    const st = await measureMobileCacheStats();
    const fmtSize = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(0, Math.round(n / 1024)) + ' KB';
    const total = st.booksBytes + st.coversBytes + st.shellBytes;

    const rows = [
      ['books', '离线书籍正文与插图', st.booksBytes, '已下载到手机的章节与插图，清理后点开书可随时从云盘重下'],
      ['covers', '书架封面缩略图', st.coversBytes, '书封本地缓存，清理后联网会自动重新拉取最新封面'],
      ['shell', '应用静态运行缓存', st.shellBytes, '界面样式与脚本缓存，清理后在线自动获取最新版本']
    ];

    modal('清理缓存', `
      <p class="muted" style="margin-top:0;font-size:.88em;line-height:1.68">
        清理以下缓存<b>不会影响你的阅读进度、划线批注、云盘绑定或手机导入的书</b>。
      </p>
      ${rows.map(([k, name, sz, desc]) => `
        <div style="display:flex;align-items:center;gap:.7em;padding:.72em 0;border-bottom:1px solid var(--line)">
          <div style="flex:1;min-width:0">
            <div>${name} <b style="margin-left:.25em">${fmtSize(sz)}</b></div>
            <div class="muted" style="font-size:.8em;line-height:1.5;margin-top:.15em">${desc}</div>
          </div>
          <button type="button" class="btn tiny ghost" data-mclear="${k}" ${sz > 0 ? '' : 'disabled'}>清理</button>
        </div>
      `).join('')}
      <div style="display:flex;justify-content:flex-end;gap:.5em;margin-top:1.1em">
        <button type="button" class="btn tiny" id="mClrAllBtn" ${total > 0 ? '' : 'disabled'}>全部清理（共 ${fmtSize(total)}）</button>
      </div>
    `);

    const runClear = async what => {
      try {
        let freed = 0;
        if (what === 'books' || what === 'all') {
          freed += st.booksBytes;
          await idbClearBooksOnly(st.pendingSet);
          cloudRuntime.cachedBookSet = new Set(st.pendingSet);
          for (const [k, u] of [...blobUrlCache.entries()]) {
            if (!k.endsWith('/cover') && !st.pendingSet.has(k.split('/')[0])) {
              try { URL.revokeObjectURL(u); } catch { }
              blobUrlCache.delete(k);
            }
          }
          for (const u of audioBlobUrlCache.values()) {
            try { URL.revokeObjectURL(u); } catch { }
          }
          audioBlobUrlCache.clear();
          if (typeof window.clearTtsAudioCache === 'function') {
            await window.clearTtsAudioCache().catch(() => {});
          }
        }
        if (what === 'covers' || what === 'all') {
          freed += st.coversBytes;
          await idbClearCoversOnly();
        }
        if (what === 'shell' || what === 'all') {
          freed += st.shellBytes;
          if ('caches' in window) {
            const names = await caches.keys();
            await Promise.all(names.map(nm => caches.delete(nm)));
          }
        }
        if (typeof loadLibrary === 'function' && document.documentElement.dataset.view === 'library') {
          await loadLibrary();
        }
        toast('已释放 ' + fmtSize(freed) + ' 缓存空间');
        // 若清除了封面且当前在线已连接云盘，后台静默重新拉回最新精简封面包
        if ((what === 'covers' || what === 'all') && cloudRuntime.auth && navigator.onLine) {
          setTimeout(() => syncStandaloneWithDrive({ silent: true }).catch(() => {}), 400);
        }
        openMobileCacheModal();
      } catch (err) {
        toast(err.message || '清理失败', 3500);
      }
    };

    document.querySelectorAll('#modalBody [data-mclear]').forEach(btn => {
      btn.onclick = () => runClear(btn.dataset.mclear);
    });
    const allBtn = document.getElementById('mClrAllBtn');
    if (allBtn) {
      allBtn.onclick = () => runClear('all');
    }
  }

  window.openMobileCacheModal = openMobileCacheModal;

  window.consumePendingSharedFiles = async () => {
    const list = await idbGet('kv', 'pendingSharedFiles').catch(() => null);
    if (!Array.isArray(list) || !list.length) return [];
    return list.map(it => new File([it.blob], it.name || 'shared.epub', { type: it.type || 'application/octet-stream' }));
  };
  window.ackPendingSharedFiles = async () => {
    await idbSet('kv', 'pendingSharedFiles', []).catch(() => {});
  };

  window.hydrateAllBookImages = hydrateAllBookImages;
  window.onJingduLibraryRendered = hydrateAllBookImages;
  window.getCloudTtsConfig = () => cloudRuntime.state?.ttsConfig || null;
  window.saveCloudTtsConfig = async cfg => {
    await ensureLocalStateLoaded();
    cloudRuntime.state.ttsConfig = cfg;
    cloudRuntime.dirtyState = true;
    await persistLocalState();
    scheduleCloudSync(1500);
  };
  window.triggerMobilePullSync = async () => {
    if (IS_CLOUD_STANDALONE) return syncStandaloneWithDrive({ silent: false });
    if (typeof loadLibrary === 'function') await loadLibrary();
    return { ok: true };
  };

  async function bootCloudUI() {
    const btn = document.getElementById('btnCloud');
    if (btn) btn.onclick = () => window.openCloudSyncModal();

    if (IS_CLOUD_STANDALONE) {
      // 先同步检查 localStorage 快速渲染首屏状态，无需阻塞等待 IndexedDB 建库
      try {
        const fastAuth = JSON.parse(localStorage.getItem(AUTH_LS_KEY) || 'null');
        if (fastAuth && fastAuth.cid && fastAuth.rt) cloudRuntime.auth = fastAuth;
      } catch { }
      updateCloudHeaderBadge();
      renderCloudWelcomeBanner();
      await ensureLocalStateLoaded();
      await loadCloudAuth();
      updateCloudHeaderBadge();
      renderCloudWelcomeBanner();
      if (cloudRuntime.auth && navigator.onLine) {
        setTimeout(() => syncStandaloneWithDrive({ silent: true }), 300);
      }
      // 切后台时若有待同步进度/笔记立即冲刷；切回前台或恢复网络时自动静默同步双端进度与新划线
      document.addEventListener('visibilitychange', () => {
        if (!cloudRuntime.auth || !navigator.onLine) return;
        if (document.hidden) {
          if (cloudRuntime.dirtyState || cloudRuntime.dirtyNotes.size) {
            syncStandaloneWithDrive({ silent: true }).catch(() => {});
          }
        } else {
          syncStandaloneWithDrive({ silent: true }).catch(() => {});
        }
      });
      window.addEventListener('online', () => {
        if (cloudRuntime.auth) syncStandaloneWithDrive({ silent: true }).catch(() => {});
      });
    } else {
      fetchPcCloudStatus();
      setInterval(fetchPcCloudStatus, 15000);
      // 电脑端切回标签页时检查是否有手机端同步回来的更新进度
      document.addEventListener('visibilitychange', async () => {
        const activeBook = typeof book !== 'undefined' ? book : null;
        if (document.hidden || document.documentElement.dataset.view !== 'reader' || !activeBook) return;
        try {
          const r = await api('/api/book/' + encodeURIComponent(activeBook.id));
          if (r && r.progress) checkCrossDeviceProgress(r.progress);
        } catch { }
      });
    }
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', bootCloudUI);
  } else {
    setTimeout(bootCloudUI, 0);
  }
})();
