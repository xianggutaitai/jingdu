/* ══════════════ 静读 · Google 云盘双向同步与独立端 API 路由引擎 (cloud.js) ══════════════
 * 依赖 cloud-store.js 提供的本地 IndexedDB 存储与 JDBK 编解码层。
 */
'use strict';

const IS_CLOUD_STANDALONE = !!window.IS_CLOUD_STANDALONE || !!window.JINGDU_CLOUD_ONLY ||
  document.querySelector('meta[name="jingdu-cloud-only"]')?.content === '1';

(() => {
  const {
    AUTH_LS_KEY, OAUTH_TOKEN_URL, DRIVE_API_BASE, DRIVE_UPLOAD_BASE,
    GAN_KEEP, SIMP_FIX, rawFetch, normSec, normMs, fmtTime, fmtMB,
    ensureT2SLoaded, getT2SRawPayload, cloudToSimp, cloudSimpHtml,
    openCloudDB, idbGet, idbSet, idbHasKey, idbGetAllKeys, getVerifiedCachedBookSet,
    idbClearBooksOnly, idbClearCoversOnly, idbRemoveSingleBook,
    withNoteLock, coverUrlMap, blobUrlCache, registerCoverBlob, preloadAllCoversFromIDB,
    gzipBytes, packJdbkBuffer, sha256HexShort, gunzipBytes, sanitizeStandaloneChapterHtml,
    parseJdbkBuffer, computeU16Cum, unpackCoversBundle, unpackBookBundle,
    mergeNoteObjects, sha256Hex24, computeNotesHash, formatBookNotesMarkdown
  } = window.__JingduCloudStore;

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
    syncedNoteMd5s: {},
    lastStateMd5: '',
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

  async function driveDeleteFile(fileId) {
    if (!fileId) return;
    const r = await driveFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) {
      const d = await r.json().catch(() => ({}));
      throw new Error(d?.error?.message || ('删除云端文件失败 HTTP ' + r.status));
    }
  }

  async function deleteBooksFromStandalone(bids) {
    await ensureLocalStateLoaded();
    const list = (bids || []).map(x => String(x || '').trim()).filter(Boolean);
    if (!list.length) return 0;
    if (!cloudRuntime.state.deletedBooks || typeof cloudRuntime.state.deletedBooks !== 'object') {
      cloudRuntime.state.deletedBooks = {};
    }
    const delSet = new Set(list);
    const nowSec = Date.now() / 1000;
    for (const bid of delSet) {
      cloudRuntime.state.deletedBooks[bid] = nowSec;
      delete cloudRuntime.state.preferences[bid];
      cloudRuntime.cachedBookSet.delete(bid);
      await idbRemoveSingleBook(bid, true).catch(() => {});
    }
    cloudRuntime.state.books = (cloudRuntime.state.books || []).filter(b => b && !delSet.has(b.id));
    cloudRuntime.dirtyState = true;
    await persistLocalState();
    scheduleCloudSync(1200);
    return delSet.size;
  }

  async function evictSingleBookCacheFromStandalone(bid) {
    await ensureLocalStateLoaded();
    const sBid = String(bid || '').trim();
    if (!sBid) return { ok: false };
    const catB = (cloudRuntime.state?.books || []).find(x => x.id === sBid);
    if (catB?.mobilePendingUpload && !catB?.bundleFileId) {
      throw new Error('本书刚导入尚未同步至云盘，暂不能清理本机缓存');
    }
    cloudRuntime.cachedBookSet.delete(sBid);
    // 保留几 KB 的书封缩略图 (removeCover = false)，只清理大体积章节正文、插图、全文索引与音频缓存
    await idbRemoveSingleBook(sBid, false).catch(() => {});
    for (const [ak, au] of [...audioBlobUrlCache.entries()]) {
      if (String(ak).startsWith(sBid + '/')) {
        try { URL.revokeObjectURL(au); } catch { }
        audioBlobUrlCache.delete(ak);
      }
    }
    return { ok: true };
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
      notesIndex: {},
      deletedBooks: {}
    };
    if (!cloudRuntime.state.deletedBooks || typeof cloudRuntime.state.deletedBooks !== 'object') {
      cloudRuntime.state.deletedBooks = {};
    }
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
      cloudRuntime.syncedNoteMd5s = dirtyMeta.syncedNoteMd5s || {};
      cloudRuntime.lastStateMd5 = dirtyMeta.lastStateMd5 || '';
      cloudRuntime.lastSyncAt = dirtyMeta.lastSyncAt || 0;
    }
    const [verifiedSet] = await Promise.all([
      getVerifiedCachedBookSet().catch(() => new Set()),
      preloadAllCoversFromIDB()
    ]);
    cloudRuntime.cachedBookSet = verifiedSet instanceof Set ? verifiedSet : new Set(verifiedSet);
    return cloudRuntime.state;
  }

  async function persistLocalState() {
    if (!cloudRuntime.state) return;
    await idbSet('kv', 'state', cloudRuntime.state);
    await idbSet('kv', 'dirtyMeta', {
      dirtyState: cloudRuntime.dirtyState,
      dirtyNotes: [...cloudRuntime.dirtyNotes],
      syncedNoteHashes: cloudRuntime.syncedNoteHashes,
      syncedNoteMd5s: cloudRuntime.syncedNoteMd5s,
      lastStateMd5: cloudRuntime.lastStateMd5 || '',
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

      // MD5 短路跳过：当云端 state.json 与全部笔记 MD5 均未变、且手机本机无任何待上传改动时，直接免下载返回
      const rStateMd5 = remoteStateFile?.md5Checksum || '';
      const hasPendingImport = (cloudRuntime.state?.books || []).some(b => b?.mobilePendingUpload);
      if (
        rStateMd5 &&
        rStateMd5 === cloudRuntime.lastStateMd5 &&
        !cloudRuntime.dirtyState &&
        cloudRuntime.dirtyNotes.size === 0 &&
        !hasPendingImport &&
        !earlyCoversStarted &&
        (cloudRuntime.state?.books || []).length > 0
      ) {
        let allNotesMatch = true;
        for (const [fname, fmeta] of filesMap.entries()) {
          if (fname.startsWith('note.') && fname.endsWith('.json')) {
            const nbid = fname.slice(5, -5);
            if (fmeta.md5Checksum && cloudRuntime.syncedNoteMd5s?.[nbid] !== fmeta.md5Checksum) {
              allNotesMatch = false;
              break;
            }
          }
        }
        if (allNotesMatch) {
          cloudRuntime.lastSyncAt = Date.now();
          cloudRuntime.phase = '已同步';
          await persistLocalState();
          if (!silent && typeof toast === 'function') toast('云端同步完成');
          return { ok: true, shortCircuit: true };
        }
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

      // 0. 双向合并删书墓碑（deletedBooks）并清理云端与本机已删书籍残留
      const lDel = (st.deletedBooks && typeof st.deletedBooks === 'object') ? st.deletedBooks : {};
      const rDel = (remoteState.deletedBooks && typeof remoteState.deletedBooks === 'object') ? remoteState.deletedBooks : {};
      const mergedDel = {};
      for (const [k, v] of Object.entries(lDel)) {
        const ts = normSec(v);
        if (k && ts > 0) mergedDel[k] = ts;
      }
      for (const [k, v] of Object.entries(rDel)) {
        const ts = normSec(v);
        if (k && ts > (mergedDel[k] || 0)) mergedDel[k] = ts;
      }

      // 1. 合并书架目录（保留手机端离线新导入书籍、双向合并书名修改并剔除已删除书籍）
      const localBookMap = new Map((st.books || []).filter(b => b && b.id).map(b => [b.id, b]));
      const pendingLocalBooks = (st.books || []).filter(b => b && b.mobilePendingUpload);
      if (Array.isArray(remoteState.books)) {
        const remoteMap = new Map(remoteState.books.map(b => [b.id, b]));
        const mergedCatalog = [];
        for (const rb of remoteState.books) {
          if (!rb || !rb.id) continue;
          const lb = localBookMap.get(rb.id);
          const item = { ...rb };
          // 若手机本地改过书名且时间戳更新，优胜保留并标记推回云端
          if (lb && normSec(lb.titleUpdatedAt) > normSec(rb.titleUpdatedAt) + 0.001) {
            item.title = lb.title;
            item.author = lb.author || '';
            item.titleUpdatedAt = normSec(lb.titleUpdatedAt);
            needPushState = true;
          } else if (normSec(rb.titleUpdatedAt) > 0 && cloudRuntime.cachedBookSet.has(rb.id)) {
            idbGet('books', rb.id).then(cb => {
              if (cb && (cb.title !== rb.title || (cb.author || '') !== (rb.author || ''))) {
                cb.title = rb.title;
                cb.author = rb.author || '';
                cb.titleUpdatedAt = normSec(rb.titleUpdatedAt);
                idbSet('books', rb.id, cb).catch(() => {});
              }
            }).catch(() => {});
          }
          mergedCatalog.push(item);
        }
        for (const lb of pendingLocalBooks) {
          if (!remoteMap.has(lb.id)) mergedCatalog.unshift(lb);
        }
        st.books = mergedCatalog;
      }

      // 应用删书墓碑：若某本书重新导入时间晚于删除时间则解除墓碑，否则移出书架并清理本机/云盘缓存包
      const keptBooks = [];
      for (const b of (st.books || [])) {
        if (!b || !b.id) continue;
        const delTs = mergedDel[b.id] || 0;
        const addedTs = normSec(b.added);
        if (delTs > 0) {
          if (addedTs > delTs + 2.0) {
            delete mergedDel[b.id];
            needPushState = true;
            keptBooks.push(b);
          } else {
            cloudRuntime.cachedBookSet.delete(b.id);
            await idbRemoveSingleBook(b.id, true).catch(() => {});
            needPushState = true;
          }
        } else {
          keptBooks.push(b);
        }
      }
      st.books = keptBooks;
      st.deletedBooks = mergedDel;
      if (JSON.stringify(mergedDel) !== JSON.stringify(rDel)) needPushState = true;

      for (const [delBid] of Object.entries(mergedDel)) {
        for (const fn of [`book.${delBid}.jdbpak`, `audio.${delBid}.jdbpak`]) {
          const rf = filesMap.get(fn);
          if (rf?.id) {
            await driveDeleteFile(rf.id).catch(() => {});
            filesMap.delete(fn);
          }
        }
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
            const localSavedB = await idbGet('books', lb.id).catch(() => null);
            if (localSavedB) {
              localSavedB.bundleHash = built.bundleHash;
              localSavedB.bundleSize = built.pakBytes.byteLength;
              await idbSet('books', lb.id, localSavedB).catch(() => {});
            }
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
          if (upInfo?.md5Checksum) cloudRuntime.syncedNoteMd5s[bid] = upInfo.md5Checksum;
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

      // 6. 若手机端有进度/笔记/置顶/改名/删书变更，写回前再重读一次云端最新 state.json 全字段合并，杜绝并发覆盖
      if (needPushState && (st.books.length || Object.keys(st.deletedBooks || {}).length || remoteStateFile)) {
        cloudRuntime.phase = '正在写回阅读进度…';
        updateCloudHeaderBadge();
        if (remoteStateFile?.id) {
          const freshRemote = await driveDownloadJson(remoteStateFile.id).catch(() => null);
          if (freshRemote && typeof freshRemote === 'object') {
            for (const [dbid, dts] of Object.entries(freshRemote.deletedBooks || {})) {
              const ts = normSec(dts);
              if (dbid && ts > (st.deletedBooks?.[dbid] || 0)) {
                if (!st.deletedBooks) st.deletedBooks = {};
                st.deletedBooks[dbid] = ts;
              }
            }
            if (Array.isArray(freshRemote.books)) {
              const curMap = new Map((st.books || []).filter(b => b && b.id).map(b => [b.id, b]));
              const curPending = (st.books || []).filter(b => b && b.mobilePendingUpload);
              const freshMap = new Map(freshRemote.books.map(b => [b.id, b]));
              const nextCatalog = [];
              for (const rb of freshRemote.books) {
                if (!rb || !rb.id) continue;
                const delTs = st.deletedBooks?.[rb.id] || 0;
                if (delTs > 0 && normSec(rb.added) <= delTs + 2.0) continue;
                const lb = curMap.get(rb.id);
                const item = { ...rb };
                if (lb && normSec(lb.titleUpdatedAt) > normSec(rb.titleUpdatedAt) + 0.001) {
                  item.title = lb.title;
                  item.author = lb.author || '';
                  item.titleUpdatedAt = normSec(lb.titleUpdatedAt);
                }
                nextCatalog.push(item);
              }
              for (const lb of curPending) {
                const delTs = st.deletedBooks?.[lb.id] || 0;
                if (!freshMap.has(lb.id) && !(delTs > 0 && normSec(lb.added) <= delTs + 2.0)) nextCatalog.unshift(lb);
              }
              for (const curB of (st.books || [])) {
                const delTs = st.deletedBooks?.[curB?.id] || 0;
                if (curB && !curB.mobilePendingUpload && curB.bundleFileId && !freshMap.has(curB.id) && !(delTs > 0 && normSec(curB.added) <= delTs + 2.0)) {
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
          deletedBooks: st.deletedBooks || {},
          ...(st.ttsConfig ? { ttsConfig: st.ttsConfig } : {})
        };
        const upStateRes = await driveUploadJson(auth.fid, 'state.json', nextState, remoteStateFile?.id);
        cloudRuntime.lastStateMd5 = upStateRes?.md5Checksum || '';
        cloudRuntime.dirtyState = false;
      } else if (remoteStateFile?.md5Checksum) {
        cloudRuntime.lastStateMd5 = remoteStateFile.md5Checksum;
      }
      for (const [fname, fmeta] of filesMap.entries()) {
        if (fname.startsWith('note.') && fname.endsWith('.json')) {
          const nbid = fname.slice(5, -5);
          if (!pullList.includes(nbid) && fmeta.md5Checksum) {
            cloudRuntime.syncedNoteMd5s[nbid] = fmeta.md5Checksum;
          }
        }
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
              if (rFile.md5Checksum) cloudRuntime.syncedNoteMd5s[bid] = rFile.md5Checksum;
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

  async function isCachedBookIntactAndCurrent(bid, cached, meta) {
    if (!cached || typeof cached !== 'object') return false;
    const spine = Array.isArray(cached.spine) ? cached.spine : [];
    if (spine.length > 0) {
      const firstIdx = spine[0]?.i ?? 0;
      const lastIdx = spine[spine.length - 1]?.i ?? (spine.length - 1);
      const [hasFirst, hasLast] = await Promise.all([
        idbHasKey('chapters', `${bid}:${firstIdx}`),
        lastIdx === firstIdx ? Promise.resolve(true) : idbHasKey('chapters', `${bid}:${lastIdx}`)
      ]);
      if (!hasFirst || !hasLast) return false;
    }
    if (!navigator.onLine || !meta || !meta.bundleFileId) return true;
    if (meta.bundleHash && cached.bundleHash === meta.bundleHash) return true;
    if ((meta.kind || cached.kind) === 'pdf-scan' && meta.bundleSize && cached.bundleSize && Math.abs(meta.bundleSize - cached.bundleSize) > 32768) {
      return false;
    }
    // 同一 bid 的书籍正文仅在电脑端发生正文/图片修订（contentRevision 变化）或章节数变化时才会改变；
    // 若仅因 Gzip 时间戳、改书名或重打包导致 bundleHash 变化，绝不重复下载大体积离线包，静默对齐哈希后直接秒开！
    const localRev = Number(cached.contentRevision || 0);
    const remoteRev = Number(meta.contentRevision || 0);
    const localChCnt = spine.length;
    const remoteChCnt = Number(meta.chapters || localChCnt);
    const localChars = Number(cached.chars || 0);
    const remoteChars = Number(meta.chars || 0);
    if (localRev === remoteRev &&
        (remoteChCnt <= 0 || localChCnt === remoteChCnt) &&
        (remoteChars <= 0 || localChars === remoteChars)) {
      const patched = {
        ...cached,
        bundleHash: meta.bundleHash || cached.bundleHash || '',
        bundleSize: meta.bundleSize || cached.bundleSize || 0,
        title: meta.title || cached.title,
        author: meta.author !== undefined ? meta.author : (cached.author || '')
      };
      idbSet('books', bid, patched).catch(() => {});
      return true;
    }
    return false;
  }

  async function ensureBookDownloadedOnDevice(bid, showModalProgress = true) {
    await ensureLocalStateLoaded();
    const meta = (cloudRuntime.state.books || []).find(b => b.id === bid);
    const cached = await idbGet('books', bid).catch(() => null);

    // 若本地章节完整且修订号与云端一致，直接 0 流量秒开（自动消化仅 Gzip 头或重打包引起的哈希漂移）
    if (cached && await isCachedBookIntactAndCurrent(bid, cached, meta)) {
      cloudRuntime.cachedBookSet.add(bid);
      if (cloudRuntime.state.deletedBooks && bid in cloudRuntime.state.deletedBooks) {
        delete cloudRuntime.state.deletedBooks[bid];
      }
      return cached;
    }
    if (!meta || !meta.bundleFileId) {
      if (cached) return cached;
      throw new Error('云端尚未同步这本书，请先在电脑端静读完成上传');
    }
    if (inflightBookDownloads.has(bid)) {
      return inflightBookDownloads.get(bid);
    }

    const isRevisionUpdate = !!(cached && Number(meta.contentRevision || 0) !== Number(cached.contentRevision || 0));
    const dlPromise = (async () => {
      const dlAc = new AbortController();
      if (showModalProgress && typeof modal === 'function') {
        modal(isRevisionUpdate ? '正在同步正文新修订' : '正在缓存整书到手机', `
          <p style="margin-top:0">${isRevisionUpdate
            ? `检测到《<b>${esc(meta.title)}</b>》在电脑端有正文修订，正在更新本地缓存：`
            : `首次打开《<b>${esc(meta.title)}</b>》，正在下载离线包：`}</p>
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
        if (cloudRuntime.state.deletedBooks && bid in cloudRuntime.state.deletedBooks) {
          delete cloudRuntime.state.deletedBooks[bid];
        }
        if (showModalProgress && typeof closeModal === 'function') closeModal();
        return await idbGet('books', bid);
      } catch (err) {
        if (showModalProgress && typeof closeModal === 'function') closeModal();
        if (err && err.name === 'AbortError') throw err;
        if (cached) {
          if (typeof toast === 'function') toast('云端更新暂未拉取成功，已先打开本机缓存版本', 3200);
          return cached;
        }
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

  function parseRawQueryTokens(q, caseSensitive = false) {
    const re = /"([^"]+)"|“([^”]+)”|([^\s"“”]+)/g;
    const out = [];
    const seen = new Set();
    let m;
    while ((m = re.exec((q || '').trim()))) {
      const tok = (m[1] || m[2] || m[3] || '').trim();
      if (!tok) continue;
      const key = caseSensitive ? tok : tok.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tok);
      if (out.length >= 8) break;
    }
    return out;
  }

  // 与 server._pdf_view 严格保持一致：位置按 JS / DOM 的 UTF-16 单位记录，支持 N->0、N->1 拆字合并与 1->N 合字展开。
  const PDF_HAN_SRC = '[\\u3400-\\u9fff\\uf900-\\ufaff]';
  const PDF_HAN_WHOLE_RE = /^[\u3400-\u9fff\uf900-\ufaff]{2,20}$/;
  const PDF_LATIN_FUZZY_RE = /^[A-Za-z][A-Za-z0-9 .'·\-]{3,28}[A-Za-z0-9]$/;
  const PDF_CJK_CHAR = /[\u2e80-\u303f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{323af}]/u;
  const PDF_ALNUM_CHAR = /[\p{L}\p{N}]/u;
  const PDF_DECIMAL_CHAR = /\p{Nd}/u;
  const PDF_CLAUSE_SEP_RE = /^[,，、;；:：!！?？。…\-~～]+/;
  const PDF_SENT_END_CHARS = new Set(Array.from('。！？.!?”」』）)】》'));

  const PDF_RADICAL_MAP = {
    '亻也': '他', '亻旦': '但', '亻壬': '任', '亻门': '们', '亻乙': '亿',
    '亻可': '何', '亻代': '代', '亻立': '位', '亻低': '低', '亻保': '保',
    '亻信': '信', '亻作': '作', '亻体': '体', '亻使': '使', '亻件': '件',
    '亻价': '价', '亻企': '企', '亻仍': '仍', '亻仅': '仅', '亻今': '今',
    '亻付': '付', '亻休': '休', '亻优': '优', '亻传': '传', '亻伤': '伤',
    '亻伦': '伦', '亻伯': '伯', '亻伴': '伴', '亻似': '似', '亻依': '依',
    '氵台': '治', '氵齐': '济', '氵法': '法', '氵活': '活', '氵清': '清',
    '氵深': '深', '氵海': '海', '氵港': '港', '氵源': '源', '氵洲': '洲',
    '氵测': '测', '氵浪': '浪', '氵油': '油', '氵注': '注', '氵流': '流',
    '氵消': '消', '氵满': '满', '氵演': '演', '氵汉': '汉', '氵汇': '汇',
    '扌崔': '摧', '扌采': '采', '扌叾': '拨', '扌发': '拨', '扌业': '批',
    '扌比': '批', '扌殳': '投', '扌空': '控', '扌是': '提', '扌隹': '推',
    '扌寺': '持', '扌旨': '指', '扌安': '按', '扌据': '据', '扌接': '接',
    '訁仑': '论', '訁论': '论', '訁十': '计', '訁计': '计', '訁只': '识',
    '訁兑': '说', '訁舌': '话', '訁果': '课', '訁周': '调', '訁平': '评',
    '訁正': '证', '訁方': '访', '訁设': '设', '訁议': '议', '訁记': '记',
    '衤卜': '补', '衤皮': '被', '钅戋': '钱', '钅艮': '银', '钅失': '铁',
    '阝可': '阿', '阝东': '陈', '阝余': '除', '阝完': '院', '阝限': '限',
    '彳政': '行政'
  };
  const PDF_RADICAL_LEADERS = new Set(Array.from('亻氵扌訁衤钅阝彳'));
  const PDF_RADICAL_PAT = Object.keys(PDF_RADICAL_MAP)
    .sort((a, b) => b.length - a.length)
    .map(k => escapeRegExp(k[0]) + '[ \\t\\u3000]?' + escapeRegExp(k[1]))
    .join('|');
  const PDF_LAYOUT_RE = new RegExp(
    '(?:' + PDF_RADICAL_PAT + ')|' +
    '一一一+|' +
    '[訁〇\\u2f00-\\u2fdf\\uf900-\\ufaff\\uff01-\\uff5e\\ufb00-\\ufb06\\u00b2\\u00b3\\u00b9\\u2070-\\u2079\\u2080-\\u2089]|' +
    '[\\u00b7\\u2022\\u2027\\u2219\\u30fb\\uff65]|' +
    '[\\u2018\\u2019\\u02bc\\u201c\\u201d\\u300c\\u300d\\u300e\\u300f]|' +
    '[.\\uff0e]|' +
    '[\\u2012-\\u2015\\u2212\\u2500\\u2501\\uff0d]+|--+|' +
    '[‐‑]|[-‐‑]\\s+(?=[a-zA-Z])|' +
    '[\\s\\u00ad\\u200b-\\u200d\\u2060\\ufeff]+',
    'g'
  );

  const OCR_CONFUSION_GROUPS = [
    '未末朱本木术', '已己巳巴色', '莱菜茶荼荣草', '坡披波玻破彼', '耀多炮腾辉',
    '治台冶始抬怠', '济齐剂挤脐', '商高滴摘嫡嵩豪毫膏', '蓝篮监鉴签',
    '拔拨跋泼发废', '辩辨辫办瓣', '侯候喉猴', '即既卿郎朗', '邓价癌郑',
    '纽纪细记忌', '竞吉战竟', '跃己既', '政故攻致改放', '权叔仅叹汉艰',
    '决诀快块缺抉', '设没投股役毁', '传转侍特持诗', '论伦沦轮抢仓',
    '市币布师希沛', '白百自日曰目且旦旧田由甲申电', '人入八几九丸儿凡兄元允',
    '大太犬天夫矢失', '王玉主壬丰', '士土干千于寸才', '戊戌戍戎戒成威茂',
    '刺剌赖', '赢嬴羸', '博搏傅缚薄簿', '崇祟宗', '钧均钓灼约',
    '休体沐林杯怀', '住往注柱驻', '买实卖头读续', '免兔晚挽勉',
    '刀力刃万方', '厂广严产户尸', '具真直置', '贝见页贞负员',
    '今令冷怜邻铃', '氏民纸低底抵祗祇衹', '斤斥听近折析', '爪瓜爬孤狐弧',
    '乌鸟鸣岛枭', '弋戈代式武贰', '微徽薇激', '梁粱染柒', '粟栗票要贾',
    '灸炙久欠', '盲育肓忘妄', '菅管官馆', '瞻赡檐澹'
  ];
  const OCR_CONFUSION_MAP = (() => {
    const tmp = new Map();
    for (const grp of OCR_CONFUSION_GROUPS) {
      const chars = Array.from(grp);
      for (const ch of chars) {
        let set = tmp.get(ch);
        if (!set) { set = new Set(); tmp.set(ch, set); }
        for (const other of chars) if (other !== ch) set.add(other);
      }
    }
    const out = new Map();
    for (const [k, set] of tmp.entries()) out.set(k, Array.from(set).sort().join(''));
    return out;
  })();

  function isPdfPunctOrCjk(ch) {
    if (!ch) return false;
    return PDF_CJK_CHAR.test(ch) || !PDF_ALNUM_CHAR.test(ch);
  }

  function prevCodeChar(str, idx) {
    if (idx <= 0) return '';
    if (idx >= 2) {
      const lo = str.charCodeAt(idx - 1), hi = str.charCodeAt(idx - 2);
      if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) return str.slice(idx - 2, idx);
    }
    return str[idx - 1];
  }

  function nextCodeChar(str, idx) {
    if (idx >= str.length) return '';
    const cp = str.codePointAt(idx);
    return cp > 0xffff ? str.slice(idx, idx + 2) : str[idx];
  }

  function pdfSearchView(source, keepLines = false) {
    const changes = [], shifts = [];
    const spanEnds = new Map();
    let shift = 0;
    const nSrc = source.length;
    PDF_LAYOUT_RE.lastIndex = 0;
    const text = source.replace(PDF_LAYOUT_RE, (token, a) => {
      const z = a + token.length;
      const c0 = token[0];
      const left = prevCodeChar(source, a);
      const right = nextCodeChar(source, z);
      let out;
      if (PDF_RADICAL_LEADERS.has(c0) && token.length >= 2) {
        const pairKey = c0 + token[token.length - 1];
        out = PDF_RADICAL_MAP[pairKey] || token;
      } else if (c0 === '一') {
        out = '-';
      } else if (c0 === '訁') {
        out = '言';
      } else if (c0 === '〇') {
        out = '0';
      } else if ((c0 >= '\u2f00' && c0 <= '\u2fdf') || (c0 >= '\uf900' && c0 <= '\ufaff') ||
                 (c0 >= '\uff01' && c0 <= '\uff5e') || (c0 >= '\ufb00' && c0 <= '\ufb06') ||
                 c0 === '\u00b2' || c0 === '\u00b3' || c0 === '\u00b9' ||
                 (c0 >= '\u2070' && c0 <= '\u2089')) {
        out = token.normalize('NFKC');
        if (out === '.' && PDF_CJK_CHAR.test(left) && PDF_CJK_CHAR.test(right)) out = '·';
      } else if ('\u00b7\u2022\u2027\u2219\u30fb\uff65'.includes(c0)) {
        out = '·';
      } else if ('\u2018\u2019\u02bc'.includes(c0)) {
        out = "'";
      } else if ('\u201c\u201d\u300c\u300d\u300e\u300f'.includes(c0)) {
        out = '"';
      } else if (c0 === '.' || c0 === '\uff0e') {
        out = (PDF_CJK_CHAR.test(left) && PDF_CJK_CHAR.test(right)) ? '·' : '.';
      } else if ('\u2012\u2013\u2014\u2015\u2212\u2500\u2501\uff0d'.includes(c0) || token.startsWith('--')) {
        out = '-';
      } else if (c0 === '-' || c0 === '‐' || c0 === '‑') {
        out = (token.length > 1 && /[A-Za-z]/.test(left)) ? '' : '-';
      } else if (keepLines && token.includes('\n')) {
        out = '\n';
      } else if (!/\s/.test(token) || token.includes('\xad')) {
        out = '';
      } else if (isPdfPunctOrCjk(left) || isPdfPunctOrCjk(right) ||
                 (PDF_DECIMAL_CHAR.test(left) && (PDF_DECIMAL_CHAR.test(right) || right === '%' || right === '％') && !token.includes('\n')) ||
                 (!token.includes('\n') && left >= 'A' && left <= 'Z' && right >= 'A' && right <= 'Z' &&
                  !(a >= 2 && /[A-Za-z]/.test(source[a - 2])) &&
                  !(z + 1 < nSrc && /[A-Za-z]/.test(source[z + 1])))) {
        out = '';
      } else {
        out = ' ';
      }
      const v0 = a - shift;
      const delta = token.length - out.length;
      if (out.length >= 1 && token.length > out.length) {
        spanEnds.set(v0 + out.length - 1, z);
      }
      if (delta < 0) {
        for (let i = 1; i <= -delta; i++) {
          changes.push(v0 + i);
          shifts.push(shift - i);
        }
      } else if (delta > 0) {
        changes.push(v0 + out.length);
        shifts.push(shift + delta);
      }
      shift += delta;
      return out;
    });
    function original(i) {
      let lo = 0, hi = changes.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (changes[mid] <= i) lo = mid + 1;
        else hi = mid;
      }
      return i + (lo ? shifts[lo - 1] : 0);
    }
    function origSpan(aV, zV) {
      if (zV <= aV) {
        const p = original(aV);
        return [p, p];
      }
      const mappedEnd = spanEnds.get(zV - 1);
      return [original(aV), mappedEnd !== undefined ? mappedEnd : (original(zV - 1) + 1)];
    }
    return { text, original, origSpan };
  }

  function compilePdfTerm(term, caseSensitive = false) {
    const flags = caseSensitive ? 'g' : 'gi';
    const parts = [];
    let i = 0;
    while (i < term.length) {
      const mSep = term.slice(i).match(PDF_CLAUSE_SEP_RE);
      if (mSep) {
        parts.push('[,，、;；:：!！?？。…\\-~～"\'()\\[\\]（）《》〈〉\\s]{0,6}');
        i += mSep[0].length;
        continue;
      }
      const ch = nextCodeChar(term, i);
      const nextIdx = i + ch.length;
      if (ch === '·') {
        parts.push('[·.]?');
      } else {
        parts.push(escapeRegExp(ch));
        if (nextIdx < term.length && PDF_CJK_CHAR.test(ch) && PDF_CJK_CHAR.test(nextCodeChar(term, nextIdx))) {
          parts.push('·?');
        }
      }
      i = nextIdx;
    }
    return new RegExp(parts.join(''), flags);
  }

  function canOcrFuzzy(term) {
    if (!term) return false;
    if (PDF_HAN_WHOLE_RE.test(term)) {
      const chars = Array.from(term);
      if (chars.length === 2) return chars.some(ch => OCR_CONFUSION_MAP.has(ch));
      return true;
    }
    if (PDF_LATIN_FUZZY_RE.test(term)) {
      const alphaCnt = (term.match(/[A-Za-z]/g) || []).length;
      return alphaCnt >= 5;
    }
    return false;
  }

  function buildOcrPattern(term, caseSensitive = false) {
    if (!canOcrFuzzy(term)) return null;
    const flags = caseSensitive ? 'g' : 'gi';
    const escExact = escapeRegExp(term);
    const variants = [];
    if (PDF_HAN_WHOLE_RE.test(term)) {
      const chars = Array.from(term);
      if (chars.length === 2) {
        for (let i = 0; i < chars.length; i++) {
          const alts = OCR_CONFUSION_MAP.get(chars[i]);
          if (alts) {
            variants.push(
              escapeRegExp(chars.slice(0, i).join('')) +
              '[' + escapeRegExp(alts) + ']' +
              escapeRegExp(chars.slice(i + 1).join(''))
            );
          }
        }
      } else {
        for (let i = 0; i < chars.length; i++) {
          variants.push(
            escapeRegExp(chars.slice(0, i).join('')) +
            PDF_HAN_SRC +
            escapeRegExp(chars.slice(i + 1).join(''))
          );
        }
        const delStart = chars.length === 3 ? 1 : 0;
        const delEnd = chars.length === 3 ? chars.length - 1 : chars.length;
        for (let i = delStart; i < delEnd; i++) {
          const rem = chars.slice(0, i).join('') + chars.slice(i + 1).join('');
          if (rem.length >= 2) variants.push(escapeRegExp(rem));
        }
      }
    } else {
      for (let i = 1; i < term.length - 1; i++) {
        if (term[i] === ' ') continue;
        variants.push(escapeRegExp(term.slice(0, i)) + '[A-Za-z0-9 ]{1,2}' + escapeRegExp(term.slice(i + 1)));
      }
    }
    if (!variants.length) return null;
    return new RegExp('(?!(?:' + escExact + '))(?=(' + variants.join('|') + '))', flags);
  }

  // 摘录长度按 Unicode 字符计，位置仍是 DOM 偏移。避免截断生僻字和表情的代理对。
  function contextOffset(text, pos, delta) {
    while (delta < 0 && pos > 0) {
      pos--;
      if (pos && text.codePointAt(pos - 1) > 0xffff) pos--;
      delta++;
    }
    while (delta > 0 && pos < text.length) {
      pos += text.codePointAt(pos) > 0xffff ? 2 : 1;
      delta--;
    }
    return pos;
  }

  async function addPdfPages(bid, ci, firstPage, nextChapPage, hits) {
    if (!hits.length) return;
    const ordered = [...hits].sort((a, b) => a.start - b.start || a.end - b.end);
    const rec = await idbGet('chapters', bid + ':' + ci).catch(() => null);
    if (!rec?.html) {
      for (const h of ordered) {
        if (!h.page && firstPage) h.page = firstPage;
        if (h._crossedNext && nextChapPage && h.page && nextChapPage > h.page) h.endPage = nextChapPage;
        delete h._crossedNext;
      }
      return;
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = rec.html;
    const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let offset = 0, page = firstPage, node, i = 0;
    while (i < ordered.length && (node = walker.nextNode())) {
      if (node.nodeType === Node.TEXT_NODE) {
        offset += node.length;
        while (i < ordered.length && ordered[i].start < offset) {
          const h = ordered[i];
          if (!h.page && page) h.page = page;
          if (h.end > offset) break;
          if (page > h.page) h.endPage = page;
          i++;
        }
      } else if (node.matches('.pg[data-p]') && /^\d{1,8}$/.test(node.dataset.p)) {
        page = Number(node.dataset.p);
      }
    }
    for (const h of ordered) {
      if (!h.page && (page || firstPage)) h.page = page || firstPage;
      if (h._crossedNext && nextChapPage && h.page && nextChapPage > h.page) h.endPage = nextChapPage;
      delete h._crossedNext;
    }
  }

  async function localSearchSingleBook(bid, query, { simp = false, offset = 0, limit = 60, chapter = null, caseSensitive = false, ocr = false, autoFuzzy = false } = {}) {
    await ensureT2SLoaded();
    const bookObj = await idbGet('books', bid).catch(() => null);
    if (!bookObj || bookObj.kind === 'pdf-scan') return { hits: [], total: 0, autoFuzzy: false };
    const pdf = bookObj.kind === 'pdf' || bookObj.ext === '.pdf';
    const rawTerms = parseRawQueryTokens(query, caseSensitive);
    if (!rawTerms.length) return { hits: [], total: 0, autoFuzzy: false };
    const txtObj = await idbGet('texts', bid).catch(() => null);
    if (!txtObj?.text) return { hits: [], total: 0, autoFuzzy: false };
    const t0 = txtObj.text;
    const fold = !!(pdf || simp || bookObj.trad);
    const terms = rawTerms.map(term => {
      let ft = fold ? cloudToSimp(term) : term;
      if (pdf) ft = pdfSearchView(ft, false).text.trim();
      return ft;
    });
    if (!terms.length || terms.some(t => !t)) return { hits: [], total: 0, autoFuzzy: false };
    const fuzzyTerm = terms.length === 1 ? terms[0] : (pdf ? terms.join(' ') : '');
    if (ocr) {
      if (!pdf || !fuzzyTerm || !canOcrFuzzy(fuzzyTerm)) return { hits: [], total: 0, autoFuzzy: false };
    }
    const u16cum = txtObj.u16cum || [0];
    const spine = bookObj.spine?.length ? bookObj.spine : [{}];
    const flags = caseSensitive ? 'g' : 'gi';
    const pats = terms.map(term => {
      if (pdf) return compilePdfTerm(term, caseSensitive);
      const sTerm = cloudToSimp(term);
      return !fold && sTerm !== term
        ? new RegExp(escapeRegExp(term) + '|' + escapeRegExp(sTerm), flags)
        : new RegExp(escapeRegExp(sTerm), flags);
    });
    let anchorIdx = 0;
    for (let i = 1; i < terms.length; i++) if (terms[i].length > terms[anchorIdx].length) anchorIdx = i;
    const others = pats.filter((_, i) => i !== anchorIdx);
    const indices = chapter === null ? spine.map((_, i) => i) : [chapter];

    async function runPass(variantsPat, isFuzzyHit) {
      const anchorPat = variantsPat || pats[anchorIdx];
      const hits = [];
      let total = 0;
      for (const ci of indices) {
        if (!spine[ci]) continue;
        const base = u16cum[ci] || 0;
        const end = u16cum[ci + 1] ?? t0.length;
        const chLen = end - base;
        if (chLen <= 0) continue;
        let seamTail = 0;
        if (pdf && chapter === null && ci + 1 < spine.length && end < t0.length) {
          const tailTrim = t0.slice(base, end).trimEnd();
          if (tailTrim && !PDF_SENT_END_CHARS.has(tailTrim[tailTrim.length - 1])) {
            const nextEnd = u16cum[ci + 2] ?? t0.length;
            seamTail = Math.min(48, Math.max(0, nextEnd - end));
          }
        }
        const rawSlice = t0.slice(base, end + seamTail);
        const folded = fold ? cloudToSimp(rawSlice) : rawSlice;
        const disp = simp ? folded : rawSlice;
        const view = pdf ? pdfSearchView(folded, false) : null;
        const text = view ? view.text : folded;
        const firstHit = hits.length;
        const title = spine[ci].title || '';
        const chTitle = simp ? cloudToSimp(title) : title;
        let lastPara = -1, lastLongEnd = -1, lastS = -1, lastE = -1, pStart = 0, pEnd = -1;
        anchorPat.lastIndex = 0;
        let m;
        while ((m = anchorPat.exec(text)) !== null) {
          if (variantsPat) {
            if (m.index === anchorPat.lastIndex) anchorPat.lastIndex++;
          } else if (m[0].length === 0) {
            anchorPat.lastIndex++;
            continue;
          }
          const matchedLen = variantsPat ? m[1].length : m[0].length;
          if (!matchedLen) continue;
          const mEnd = m.index + matchedLen;
          let ranges = [[m.index, mEnd]];
          if (!variantsPat && others.length) {
            let w0, w1, long;
            if (pdf) {
              if (m.index < lastLongEnd) continue;
              w0 = Math.max(0, m.index - 240);
              w1 = Math.min(text.length, mEnd + 240);
              long = true;
            } else {
              if (m.index >= pEnd) {
                pStart = m.index ? text.lastIndexOf('\n', m.index - 1) + 1 : 0;
                const nl = text.indexOf('\n', mEnd);
                pEnd = nl < 0 ? text.length : nl;
              }
              long = pEnd - pStart > 500;
              if (long ? m.index < lastLongEnd : pStart === lastPara) continue;
              w0 = long ? Math.max(pStart, m.index - 180) : pStart;
              w1 = long ? Math.min(pEnd, mEnd + 180) : pEnd;
              if (!long) lastPara = pStart;
            }
            const seg = text.slice(w0, w1);
            for (const pat of others) {
              pat.lastIndex = 0;
              const om = pat.exec(seg);
              if (!om) break;
              ranges.push([w0 + om.index, w0 + om.index + om[0].length]);
            }
            if (ranges.length !== terms.length) continue;
            ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
            if (long) lastLongEnd = pdf ? (ranges[ranges.length - 1][1] + 40) : w1;
          }
          if (view) ranges = ranges.map(([a, z]) => view.origSpan(a, z));
          const [s0, e0Raw] = ranges[0];
          if (pdf && s0 >= chLen) continue;
          if (s0 === lastS && e0Raw === lastE) continue;
          lastS = s0; lastE = e0Raw;
          total++;
          if (total <= offset || hits.length >= limit) continue;
          const e0 = Math.min(e0Raw, chLen);
          let a = contextOffset(disp, s0, -48), z = contextOffset(disp, e0Raw, 48);
          const hit = { ch: ci, chTitle, start: s0, end: e0, hit: disp.slice(s0, e0Raw) };
          if (isFuzzyHit) hit.fuzzy = true;
          if (e0Raw > chLen) hit._crossedNext = true;
          if (!variantsPat && others.length) {
            const nl = disp.indexOf('\n', e0Raw);
            a = Math.max(s0 ? disp.lastIndexOf('\n', s0 - 1) + 1 : 0, contextOffset(disp, s0, -28));
            const tail = contextOffset(disp, ranges[ranges.length - 1][1], 24);
            z = Math.min(nl < 0 ? disp.length : nl, Math.max(z, Math.min(tail, contextOffset(disp, a, 170))));
            hit.terms = [...new Set(ranges.filter(([i]) => i < chLen).map(([i, j]) => disp.slice(i, j)))];
          }
          hit.pre = disp.slice(a, s0).replace(/\s+/g, ' ');
          hit.post = disp.slice(e0Raw, z).replace(/\s+/g, ' ');
          hits.push(hit);
        }
        if (pdf && hits.length > firstHit) {
          await addPdfPages(bid, ci, spine[ci].page, spine[ci + 1]?.page, hits.slice(firstHit));
        }
      }
      return { hits, total, autoFuzzy: !!(isFuzzyHit && autoFuzzy && !ocr && total > 0) };
    }

    if (ocr) {
      const vPat = buildOcrPattern(fuzzyTerm, caseSensitive);
      return vPat ? runPass(vPat, true) : { hits: [], total: 0, autoFuzzy: false };
    }
    const exactRes = await runPass(null, false);
    if (exactRes.total === 0 && autoFuzzy && pdf && fuzzyTerm) {
      const vPat = buildOcrPattern(fuzzyTerm, caseSensitive);
      if (vPat) return runPass(vPat, true);
    }
    return exactRes;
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
        mobilePendingUpload: !!(b.mobilePendingUpload && !b.bundleFileId),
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
      return jsonResponse(getT2SRawPayload() || { t: '', s: '' });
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
      const d = await parseBody();
      const ids = Array.isArray(d.ids) ? d.ids.filter(x => typeof x === 'string' && x) : [];
      const removed = await deleteBooksFromStandalone(ids);
      return jsonResponse({ ok: true, removed, failed: 0, failedIds: [] });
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
        const res = await localSearchSingleBook(b.id, q, { limit: 8, caseSensitive, autoFuzzy: true });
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
        await deleteBooksFromStandalone([bid]);
        return jsonResponse({ ok: true });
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
        const ocrOnly = qs.get('ocr') === '1';
        const autoFuzzy = !ocrOnly && qs.get('autofuzzy') !== '0';
        const res = await localSearchSingleBook(bid, q, {
          simp: qs.get('s') === '1',
          ocr: ocrOnly,
          autoFuzzy,
          offset, limit, chapter,
          caseSensitive: qs.get('case') === '1'
        });
        return jsonResponse(res);
      }

      if (method === 'POST' && rest[0] === 'uncache' && rest.length === 1) {
        try {
          await evictSingleBookCacheFromStandalone(bid);
          return jsonResponse({ ok: true });
        } catch (err) {
          return jsonResponse({ error: err.message || '清理缓存失败' }, 409);
        }
      }

      if (method === 'POST' && rest[0] === 'rename') {
        const d = await parseBody();
        const nextTitle = String(d.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!nextTitle) return jsonResponse({ error: '书名不能为空' }, 400);
        const nextAuthor = 'author' in d ? String(d.author || '').replace(/\s+/g, ' ').trim().slice(0, 100) : undefined;
        const nowSec = Date.now() / 1000;
        const catB = (cloudRuntime.state.books || []).find(x => x.id === bid);
        if (catB) {
          catB.title = nextTitle;
          if (nextAuthor !== undefined) catB.author = nextAuthor;
          catB.titleUpdatedAt = nowSec;
          cloudRuntime.dirtyState = true;
          await persistLocalState();
          scheduleCloudSync(1800);
        }
        const cachedB = await idbGet('books', bid).catch(() => null);
        if (cachedB) {
          cachedB.title = nextTitle;
          if (nextAuthor !== undefined) cachedB.author = nextAuthor;
          cachedB.titleUpdatedAt = nowSec;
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
          <button class="btn tiny ghost" id="mDisconnectCloud">清除本机配对</button>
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
      if (!confirm('清除这台手机上的 Google 云盘配对记录？（本机已缓存书籍与未同步笔记均会保留；若需使旧配对码彻底作废，请在电脑端点击「断开并吊销授权」）')) return;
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
              <div style="display:flex;gap:.4em;flex-wrap:wrap">
                ${st.connected ? `
                  <button class="btn tiny ghost" id="pcDisconnectBtn" title="仅清除这台电脑上的令牌，不影响已配对手机">仅断开本机</button>
                  <button class="btn tiny ghost danger" id="pcRevokeBtn" title="向 Google 云端吊销当前刷新令牌，使所有曾用旧配对码绑定的设备立即失效">断开并吊销授权</button>
                ` : ''}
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
        <p class="muted" style="font-size:.8em;margin:.55em 0 0;line-height:1.6">
          安全提示：配对码内含仅限访问「静读同步库」专用文件夹（<code>drive.file</code>）的长期授权凭证，请视同私人钥匙勿发给他人；若更换手机或配对码不慎外泄，点击上方「断开并吊销授权」即可从云端一键作废旧配对码。
        </p>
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
      if (!confirm('仅断开这台电脑与 Google 云盘的连接？（云盘与本地书籍、笔记不会删除，已配对的手机仍可继续同步）')) return;
      await api('/api/cloud/disconnect', { method: 'POST', body: JSON.stringify({ revoke: false }) });
      toast('已断开本机云盘连接');
      openPcCloudModal();
    };

    const revokeBtn = document.getElementById('pcRevokeBtn');
    if (revokeBtn) revokeBtn.onclick = async () => {
      if (!confirm('向 Google 云端吊销当前授权令牌并断开连接？\n\n吊销后，此前生成的所有手机配对码及已配对设备将立即失效（云盘与本地已有的书籍和笔记不会被删除）。')) return;
      const res = await api('/api/cloud/disconnect', { method: 'POST', body: JSON.stringify({ revoke: true }) });
      if (!res.revoked || res.revokeError) {
        toast('本机令牌已清除，但云端吊销未完成确认（可检查网络或前往 Google 账号安全页移除）：' + (res.revokeError || '未收到吊销确认'), 5200);
      } else {
        toast('已在 Google 云端吊销旧授权并断开连接，旧配对码已失效', 4200);
      }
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
    if (cloudRuntime.state.deletedBooks && bid in cloudRuntime.state.deletedBooks) {
      delete cloudRuntime.state.deletedBooks[bid];
    }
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
