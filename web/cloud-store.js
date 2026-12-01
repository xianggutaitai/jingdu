/* ══════════════ 静读 · 离线存储、JDBK 容器编解码与繁简引擎 (cloud-store.js) ══════════════
 * 从 cloud.js 解耦独立：提供 IndexedDB 存储层（含无痕内存兜底）、JDBK v1 二进制容器解包/打包、
 * 章节 HTML 安全净化、与 server.py 同口径的繁简转换及笔记 CRDT 合并函数。
 */
'use strict';

window.IS_CLOUD_STANDALONE = !!window.JINGDU_CLOUD_ONLY ||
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
      // iOS 从后台深睡唤醒时打开 IndexedDB 偶发超过 2.5s；放宽至 8s 且超时仅本轮兜底，绝不永久锁死内存模式以免丢失已缓存书籍
      const fallbackTimer = setTimeout(() => {
        if (!settled) { settled = true; dbInst = null; resolve(null); }
      }, 8000);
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
          const errName = String(req.error?.name || '');
          if (/SecurityError/i.test(errName)) useMemFallback = true;
          if (!settled) { settled = true; dbInst = null; resolve(null); }
        };
        req.onblocked = () => {
          clearTimeout(fallbackTimer);
          if (!settled) { settled = true; dbInst = null; resolve(null); }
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

  async function idbHasKey(store, key, retried = false) {
    if (memFallback[store]?.has(key)) return true;
    const db = await openCloudDB();
    if (!db) return false;
    try {
      return await new Promise((res, rej) => {
        const st = db.transaction(store, 'readonly').objectStore(store);
        if (typeof st.getKey === 'function') {
          const req = st.getKey(key);
          req.onsuccess = () => res(req.result !== undefined);
          req.onerror = () => rej(req.error);
        } else {
          const req = st.count(key);
          req.onsuccess = () => res((req.result || 0) > 0);
          req.onerror = () => rej(req.error);
        }
      });
    } catch (err) {
      if (!retried && /InvalidStateError|closing/i.test(String(err?.name || err?.message || ''))) {
        dbInst = null;
        return idbHasKey(store, key, true);
      }
      return false;
    }
  }

  async function getVerifiedCachedBookSet() {
    const [bookKeys, chapKeys] = await Promise.all([
      idbGetAllKeys('books').catch(() => []),
      idbGetAllKeys('chapters').catch(() => [])
    ]);
    const bidsWithChaps = new Set();
    for (const ck of chapKeys) {
      const s = String(ck);
      const idx = s.lastIndexOf(':');
      if (idx > 0) bidsWithChaps.add(s.slice(0, idx));
    }
    const verified = new Set();
    const orphans = [];
    for (const bk of bookKeys) {
      const sBid = String(bk);
      if (bidsWithChaps.has(sBid)) verified.add(sBid);
      else orphans.push(sBid);
    }
    if (orphans.length) {
      const db = await openCloudDB();
      if (db) {
        try {
          const tx = db.transaction('books', 'readwrite');
          const st = tx.objectStore('books');
          for (const ob of orphans) st.delete(ob);
        } catch { }
      }
    }
    return verified;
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


  async function idbRemoveSingleBook(bid, removeCover = true) {
    const sBid = String(bid || '');
    if (!sBid) return;
    memFallback.books?.delete(sBid);
    memFallback.texts?.delete(sBid);
    for (const k of [...(memFallback.chapters?.keys() || [])]) {
      if (String(k).startsWith(sBid + ':')) memFallback.chapters.delete(k);
    }
    for (const k of [...(memFallback.assets?.keys() || [])]) {
      if (String(k).startsWith(sBid + '/')) memFallback.assets.delete(k);
    }
    if (removeCover) {
      memFallback.covers?.delete(sBid);
      const oldCov = coverUrlMap.get(sBid);
      if (oldCov) {
        try { URL.revokeObjectURL(oldCov); } catch { }
        coverUrlMap.delete(sBid);
      }
    }
    for (const [k, u] of [...blobUrlCache.entries()]) {
      if (k === sBid + '/cover' && !removeCover) continue;
      if (k.startsWith(sBid + '/')) {
        try { URL.revokeObjectURL(u); } catch { }
        blobUrlCache.delete(k);
      }
    }
    const db = await openCloudDB();
    if (!db) return;
    const stores = removeCover
      ? ['books', 'chapters', 'assets', 'texts', 'covers', 'kv']
      : ['books', 'chapters', 'assets', 'texts', 'kv'];
    await new Promise((res, rej) => {
      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore('books').delete(sBid);
      tx.objectStore('texts').delete(sBid);
      tx.objectStore('kv').delete('audioHash:' + sBid);
      if (removeCover) tx.objectStore('covers').delete(sBid);
      const delPrefix = (stName, prefix) => {
        const st = tx.objectStore(stName);
        const r = st.openKeyCursor();
        r.onsuccess = e => {
          const c = e.target.result;
          if (!c) return;
          if (String(c.key).startsWith(prefix)) st.delete(c.key);
          c.continue();
        };
      };
      delPrefix('chapters', sBid + ':');
      delPrefix('assets', sBid + '/');
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('IndexedDB remove aborted'));
    });
  }

  function getT2SRawPayload() {
    return t2sRawPayload;
  }

  window.__JingduCloudStore = {
    DB_NAME,
    DB_VERSION,
    AUTH_LS_KEY,
    OAUTH_TOKEN_URL,
    DRIVE_API_BASE,
    DRIVE_UPLOAD_BASE,
    GAN_KEEP,
    SIMP_FIX,
    rawFetch,
    normSec,
    normMs,
    fmtTime,
    fmtMB,
    ensureT2SLoaded,
    getT2SRawPayload,
    cloudToSimp,
    cloudSimpHtml,
    openCloudDB,
    idbGet,
    idbSet,
    idbHasKey,
    idbGetAllKeys,
    getVerifiedCachedBookSet,
    idbClearBooksOnly,
    idbClearCoversOnly,
    idbRemoveSingleBook,
    withNoteLock,
    coverUrlMap,
    blobUrlCache,
    registerCoverBlob,
    preloadAllCoversFromIDB,
    gzipBytes,
    packJdbkBuffer,
    sha256HexShort,
    gunzipBytes,
    sanitizeStandaloneChapterHtml,
    parseJdbkBuffer,
    computeU16Cum,
    unpackCoversBundle,
    unpackBookBundle,
    mergeNoteObjects,
    sha256Hex24,
    computeNotesHash,
    formatBookNotesMarkdown,
  };
})();
