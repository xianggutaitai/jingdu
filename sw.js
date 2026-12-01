/* ══════════════ 静读 · 手机离线 PWA Service Worker ══════════════
 * 职责：
 * 1. 离线缓存完整 App Shell（HTML / CSS / JS / 繁简字表 / 图标），飞行模式下秒开应用。
 * 2. 直接从共享 IndexedDB (`jingdu-cloud-v1`) 响应 `/api/book/<bid>/cover|res|image-res|page`
 *    二进制图片请求，无需把章节 HTML 改写成易泄漏的 blob: URL，懒加载与缩放完全原生工作。
 */
'use strict';

const SHELL_CACHE = 'jingdu-shell-v30-9cf83287cf';
const DB_NAME = 'jingdu-cloud-v1';
const DB_VERSION = 1;

const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './web/t2s-map.json',
  './web/icon-180.png?v=6',
  './web/icon-512.png',
  './web/style.css?v=31',
  './web/share-card.css?v=31',
  './web/boot.js?v=31',
  './web/cloud-store.js?v=31',
  './web/cloud.js?v=31',
  './web/share-card.js?v=31',
  './web/notes-sync.js?v=31',
  './web/reading-preferences.js?v=12',
  './web/search.js?v=31',
  './web/navigation.js?v=31',
  './web/app.js?v=31',
  './web/tts.js?v=31',
  './web/mobile-import.js?v=31',
  './web/mobile-ux.js?v=31'
];

let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('covers')) db.createObjectStore('covers');
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books');
      if (!db.objectStoreNames.contains('chapters')) db.createObjectStore('chapters');
      if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets');
      if (!db.objectStoreNames.contains('texts')) db.createObjectStore('texts');
      if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { try { db.close(); } catch { } dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function idbGet(storeName, key) {
  return openDB().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => Promise.all(
        SHELL_ASSETS.map(url =>
          fetch(new Request(url, { cache: 'reload' })).then(resp => {
            if (!resp.ok) throw new Error('Failed to precache ' + url);
            return cache.put(url, resp);
          })
        )
      ))
      .then(() => self.skipWaiting())
  );
});

const LAZY_VENDOR_ASSETS = [
  './web/vendor/pdf.min.mjs',
  './web/vendor/pdf.worker.min.mjs',
];

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== SHELL_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => {
        // 激活后在后台静默预热离线 PDF 解析引擎，不阻塞首屏安装，且确保飞行模式下可直接导入微信 PDF
        caches.open(SHELL_CACHE).then(cache => {
          for (const url of LAZY_VENDOR_ASSETS) {
            cache.match(url).then(hit => {
              if (!hit) fetch(url).then(r => { if (r.ok) cache.put(url, r); }).catch(() => {});
            }).catch(() => {});
          }
        }).catch(() => {});
      })
  );
});

async function serveBookMedia(pathname) {
  const m = pathname.match(/\/api\/book\/([^/]+)\/(.+)$/);
  if (!m) return null;
  let bid = '';
  try { bid = decodeURIComponent(m[1]); } catch { bid = m[1]; }
  const tail = m[2];

  const mediaSecurityHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; sandbox"
  };

  if (tail === 'cover') {
    const cov = await idbGet('covers', bid).catch(() => null)
      || await idbGet('assets', bid + '/cover').catch(() => null);
    if (cov && cov.blob) {
      return new Response(cov.blob, {
        status: 200,
        headers: {
          'Content-Type': cov.mime || 'image/webp',
          'Cache-Control': 'public, max-age=86400',
          ...mediaSecurityHeaders
        }
      });
    }
    return new Response('', { status: 404 });
  }

  let decodedTail = tail;
  try {
    decodedTail = tail.split('/').map(decodeURIComponent).join('/');
  } catch { }

  if (decodedTail.startsWith('res/') || decodedTail.startsWith('image-res/') || decodedTail.startsWith('page/')) {
    const rec = await idbGet('assets', bid + '/' + decodedTail).catch(() => null);
    if (rec && rec.blob) {
      return new Response(rec.blob, {
        status: 200,
        headers: {
          'Content-Type': rec.mime || 'application/octet-stream',
          'Cache-Control': 'public, max-age=604800',
          ...mediaSecurityHeaders
        }
      });
    }
    return new Response('', { status: 404 });
  }
  return null;
}

function idbSet(storeName, key, val) {
  return openDB().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(val, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }));
}

self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);

  // 接收系统分享菜单（PWA Web Share Target）传入的微信 EPUB / PDF / DOCX / TXT 文件
  if (req.method === 'POST' && url.origin === self.location.origin && url.pathname.endsWith('/import-shared')) {
    event.respondWith((async () => {
      try {
        const form = await req.formData();
        const files = form.getAll('files');
        const existing = (await idbGet('kv', 'pendingSharedFiles').catch(() => null)) || [];
        const records = Array.isArray(existing) ? [...existing] : [];
        for (const f of files) {
          if (f && typeof f.size === 'number') {
            records.push({ name: f.name || 'shared.epub', type: f.type || 'application/octet-stream', blob: f });
          }
        }
        if (records.length) await idbSet('kv', 'pendingSharedFiles', records);
        return Response.redirect('./?shared=1', 303);
      } catch {
        return Response.redirect('./?shared=err', 303);
      }
    })());
    return;
  }

  if (req.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;

  // 1. 书籍封面与正文插图直接从 IndexedDB 响应；其余 /api/ 接口直通不进静态壳缓存
  if (url.pathname.includes('/api/book/')) {
    event.respondWith(
      serveBookMedia(url.pathname).then(res => res || fetch(req))
    );
    return;
  }
  if (url.pathname.includes('/api/')) return;

  // 2. 页面导航 (index.html) 优先走网络获取最新图标与版本，离线则秒退本地缓存；其余同源静态资源走 Stale-While-Revalidate
  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    if (req.mode === 'navigate') {
      try {
        const fresh = await fetch(new Request(req.url, { cache: 'no-cache' }));
        if (fresh && fresh.status === 200 && !fresh.redirected && fresh.type === 'basic') {
          cache.put('./index.html', fresh.clone()).catch(() => {});
          return fresh;
        }
      } catch { }
      return (await cache.match('./index.html')) || (await cache.match('./'))
        || new Response('离线状态下未找到该页面', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    const cached = await cache.match(req);
    const netPromise = fetch(req).then(resp => {
      if (resp && resp.status === 200 && resp.type === 'basic') {
        return cache.put(req, resp.clone()).catch(() => {}).then(() => resp);
      }
      return resp;
    }).catch(() => null);

    if (cached) {
      event.waitUntil(netPromise);
      return cached;
    }
    const net = await netPromise;
    if (net) return net;
    return new Response('离线状态下未找到该资源', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  })());
});
