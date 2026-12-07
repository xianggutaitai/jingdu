/* ══════════════ 静读 · 微信读书式内置听书播放器与亚秒级超拟人语音引擎 (tts.js v13) ══════════════
 * 升级亮点：
 * 1. 微信读书式双形态内置播放器：
 *    - 全屏沉浸听书页（立体书封、章名、实时高亮朗读句、章节时间轴进度条、上一章/下一章、±10s 快退快进、语速/嗓音/定时/目录四宫格底栏）；
 *    - 跨页面常驻悬浮迷你播放胶囊（返回书架、搜书甚至浏览其他页面时音频持续后台连贯播放，跨章自动从 IndexedDB 静默取文续读，点「原文」一键回到正在读的段落）。
 * 2. 亚秒级极速发声（彻底解决首次加载与切音色慢）：
 *    - 进入阅读页自动后台预热 Gemini Live WebSocket 长连接（零握手等待，不耗配额）；
 *    - 显式注入 `thinkingConfig: { thinkingBudget: 0 }` 关闭 Gemini 2.5 内部静默思考耗时（立省 3～5 秒空白等待！）；
 *    - 渐进式阶梯切句（首句 8～14 字极速冲刺 ~0.4s 开口 -> 次句 26 字平稳过渡 -> 后续 64 字三路超前预取，句间 0ms 零卡顿）。
 * 3. 胶囊圆盘语速滑块（0.9x～1.6x 步进 0.1 + 单书独立语速）+ iPhone 原生 Taptic Engine 震动反馈 + 定时播完本句/本章柔和收尾。
 */
'use strict';

(() => {
  const isMobileTtsEnv = () =>
    (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ||
    window.innerWidth <= 760 ||
    ('ontouchstart' in window) ||
    navigator.maxTouchPoints > 0;

  const PREF_KEY = 'jingdu.tts.prefs.v5';
  const MIGRATE_MSEDGE_KEY = 'jingdu.tts.migratedMsEdge.v14';
  const MODEL_CACHE_KEY = 'jingdu.tts.gmodels.v2';
  const TTS_IDB_OLD_NAME = 'jingdu-tts-audio-v1';
  const TTS_IDB_NAME = 'jingdu-tts-audio-v2';
  const TTS_IDB_STORE = 'clips';
  const TTS_IDB_MAX = 140;
  const VALID_PROVIDERS = ['msedge', 'azure', 'google', 'gcloud', 'custom'];

  const VOICE_STYLES = [
    {
      key: 'yunjian',
      label: '磁性男声',
      edgeFull: 'zh-CN-YunjianNeural - zh-CN (Male)',
      edgeShort: 'zh-CN-YunjianNeural',
      edgePitch: -2,
      edgeRate: 0,
      geminiVoice: 'Charon',
      gemini20Voice: 'Charon',
      gcloudVoice: 'cmn-CN-Chirp3-HD-Charon',
      gcloudFallback: 'cmn-CN-Wavenet-B',
      azureVoice: 'zh-CN-YunjianNeural',
      azureStyle: 'narration-relaxed',
      pitch: 0.96,
      neuralPitch: 1.0,
      rateMul: 0.96,
      rank: /李牧|Li-Mu|Limu|siri_male|Yunjian|Reed|Kangkang|Male|男/i
    },
    {
      key: 'yunyang',
      label: '低沉醇厚',
      edgeFull: 'zh-CN-YunyangNeural - zh-CN (Male)',
      edgeShort: 'zh-CN-YunyangNeural',
      edgePitch: -2,
      edgeRate: 0,
      geminiVoice: 'Orus',
      gemini20Voice: 'Fenrir',
      gcloudVoice: 'cmn-CN-Chirp3-HD-Orus',
      gcloudFallback: 'cmn-CN-Wavenet-C',
      azureVoice: 'zh-CN-YunyangNeural',
      azureStyle: 'narration-professional',
      pitch: 0.98,
      neuralPitch: 1.0,
      rateMul: 0.98,
      rank: /李牧|Li-Mu|Limu|Eddy|Yunyang|Yunxi|Reed|Male|男/i
    },
    {
      key: 'brian',
      label: '沉稳温润',
      edgeFull: 'zh-CN-YunxiNeural - zh-CN (Male)',
      edgeShort: 'zh-CN-YunxiNeural',
      edgePitch: -1,
      edgeRate: 0,
      geminiVoice: 'Iapetus',
      gemini20Voice: 'Puck',
      gcloudVoice: 'cmn-CN-Chirp3-HD-Puck',
      gcloudFallback: 'cmn-CN-Wavenet-B',
      azureVoice: 'zh-CN-YunxiNeural',
      azureStyle: '',
      pitch: 1.0,
      neuralPitch: 1.0,
      rateMul: 1.0,
      rank: /Rocko|Reed|Yu-shu|WanLung|YunJhe|李牧|Li-Mu|Male|男/i
    }
  ];

  const clampSpeed = v => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1.0;
    return Math.min(1.6, Math.max(0.9, Math.round(n * 10) / 10));
  };

  const isAppleTouch = typeof navigator !== 'undefined' && (
    /iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
  let lastHapticAt = 0;
  function triggerHaptic(minGapMs = 28) {
    const now = performance.now();
    if (now - lastHapticAt < minGapMs) return;
    lastHapticAt = now;
    try {
      if (!isAppleTouch && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(10);
      } else {
        const lbl = document.getElementById('ttsHapticLabel');
        if (lbl) lbl.click();
      }
    } catch { }
  }

  let prefs = {
    voice: 'yunjian',
    speed: 1.0,
    bookSpeeds: {},
    bookOnlyMap: {},
    provider: 'msedge',
    apiKey: '',
    azureRegion: 'eastasia',
    apiUrl: '',
    apiModel: '',
    apiCustomVoice: '',
    offlineOnly: false,
    _mt: 0
  };
  try {
    const saved = JSON.parse(
      localStorage.getItem(PREF_KEY) ||
      localStorage.getItem('jingdu.tts.prefs.v4') ||
      localStorage.getItem('jingdu.tts.prefs.v3') ||
      'null'
    );
    if (saved && typeof saved === 'object') {
      prefs = { ...prefs, ...saved };
      if (!VALID_PROVIDERS.includes(prefs.provider)) {
        prefs.provider = 'msedge';
      }
      prefs.speed = clampSpeed(prefs.speed);
      prefs.offlineOnly = !!prefs.offlineOnly;
      if (!prefs.bookSpeeds || typeof prefs.bookSpeeds !== 'object') prefs.bookSpeeds = {};
      if (!prefs.bookOnlyMap || typeof prefs.bookOnlyMap !== 'object') prefs.bookOnlyMap = {};
    }
    // 一次性自动升级至免配额限制的微软 Edge 神经网络磁性男声集群，彻底告别 Google 免费额度已满弹窗
    if (!localStorage.getItem(MIGRATE_MSEDGE_KEY)) {
      if (!prefs.provider || prefs.provider === 'google') {
        prefs.provider = 'msedge';
        prefs._mt = Date.now();
      }
      localStorage.setItem(MIGRATE_MSEDGE_KEY, '1');
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    }
  } catch { }

  function activeBookId() {
    return state.bookSnap?.id || (typeof book !== 'undefined' ? book?.id : '') || '';
  }

  function isBookOnlySpeed() {
    const bid = activeBookId();
    return !!(bid && prefs.bookOnlyMap?.[bid]);
  }

  function effectiveSpeed() {
    const bid = activeBookId();
    if (bid && prefs.bookOnlyMap?.[bid] && prefs.bookSpeeds?.[bid] !== undefined) {
      return clampSpeed(prefs.bookSpeeds[bid]);
    }
    return clampSpeed(prefs.speed);
  }

  function syncPrefsFromCloudIfNewer() {
    if (typeof window.getCloudTtsConfig !== 'function') return;
    const remote = window.getCloudTtsConfig();
    if (!remote || typeof remote !== 'object') return;
    // 若远端仍是旧版 google 默认配置且本机已升级为 msedge，主动把免额度 msedge 同步回云端，避免被旧配置覆盖
    if (remote.provider === 'google' && prefs.provider === 'msedge' && (prefs._mt || 0) >= (remote._mt || 0)) {
      if (!syncPrefsFromCloudIfNewer._pushedOnce && typeof window.saveCloudTtsConfig === 'function') {
        syncPrefsFromCloudIfNewer._pushedOnce = true;
        savePrefs(true);
      }
      return;
    }
    if ((remote.apiKey || remote.provider === 'msedge') && (remote._mt || 0) > (prefs._mt || 0)) {
      prefs = { ...prefs, ...remote };
      if (!VALID_PROVIDERS.includes(prefs.provider)) {
        prefs.provider = 'msedge';
      }
      prefs.speed = clampSpeed(prefs.speed);
      try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { }
    }
  }

  function savePrefs(syncToCloud = false) {
    prefs.speed = clampSpeed(prefs.speed);
    if (syncToCloud) prefs._mt = Date.now();
    try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { }
    if (syncToCloud && typeof window.saveCloudTtsConfig === 'function') {
      window.saveCloudTtsConfig({
        provider: prefs.provider,
        apiKey: prefs.apiKey,
        azureRegion: prefs.azureRegion,
        apiUrl: prefs.apiUrl,
        apiModel: prefs.apiModel,
        apiCustomVoice: prefs.apiCustomVoice,
        _mt: prefs._mt
      });
    }
  }

  /* ══════════════ IndexedDB 本地持久化音频缓存（ArrayBuffer 二进制直存，彻底规避 iOS Safari Stale-Blob 操作不支持 Bug） ══════════════ */
  let ttsDbPromise = null;
  function openTtsCacheDB() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (ttsDbPromise) return ttsDbPromise;
    try { indexedDB.deleteDatabase(TTS_IDB_OLD_NAME); } catch { }
    ttsDbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open(TTS_IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(TTS_IDB_STORE)) {
            db.createObjectStore(TTS_IDB_STORE, { keyPath: 'k' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => { ttsDbPromise = null; };
          db.onversionchange = () => { try { db.close(); } catch { } ttsDbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { ttsDbPromise = null; resolve(null); };
        req.onblocked = () => { ttsDbPromise = null; resolve(null); };
      } catch {
        ttsDbPromise = null;
        resolve(null);
      }
    });
    return ttsDbPromise;
  }

  function isValidAudioBytes(u8) {
    if (!u8 || u8.byteLength < 256) return false;
    // MP3 frame sync (0xFF 0xE0..0xFF) or ID3v2 ('ID3') or WAV ('RIFF') or Ogg ('OggS')
    if (u8[0] === 0xFF && (u8[1] & 0xE0) === 0xE0) return true;
    if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true;
    if (u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return true;
    if (u8[0] === 0x4F && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) return true;
    return false;
  }

  function detectAudioMime(u8, fallback = 'audio/mpeg') {
    if (!u8 || u8.byteLength < 4) return fallback;
    if (u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return 'audio/wav';
    if (u8[0] === 0x4F && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) return 'audio/ogg';
    return 'audio/mpeg';
  }

  async function idbGetAudioBlob(cacheKey, retried = false) {
    const db = await openTtsCacheDB();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(TTS_IDB_STORE, 'readonly');
        const req = tx.objectStore(TTS_IDB_STORE).get(cacheKey);
        req.onsuccess = () => {
          const rec = req.result;
          if (rec?.ab && rec.ab.byteLength >= 256) {
            const u8 = new Uint8Array(rec.ab);
            if (isValidAudioBytes(u8)) {
              resolve(new Blob([rec.ab], { type: rec.mime || detectAudioMime(u8) }));
              return;
            }
          }
          resolve(null);
        };
        req.onerror = () => resolve(null);
      } catch (err) {
        if (!retried && /InvalidStateError|closing/i.test(String(err?.name || err?.message || ''))) {
          ttsDbPromise = null;
          idbGetAudioBlob(cacheKey, true).then(resolve, () => resolve(null));
          return;
        }
        resolve(null);
      }
    });
  }

  async function idbPutAudioBlob(cacheKey, blob, retried = false) {
    const db = await openTtsCacheDB();
    if (!db || !blob) return;
    try {
      const ab = await blob.arrayBuffer();
      const u8 = new Uint8Array(ab);
      if (!isValidAudioBytes(u8)) return;
      const mime = detectAudioMime(u8, blob.type || 'audio/mpeg');
      await new Promise((resolve, reject) => {
        const tx = db.transaction(TTS_IDB_STORE, 'readwrite');
        const st = tx.objectStore(TTS_IDB_STORE);
        st.put({ k: cacheKey, ab, mime, ts: Date.now() });
        const allReq = st.getAll();
        allReq.onsuccess = () => {
          const recs = allReq.result || [];
          if (recs.length > TTS_IDB_MAX) {
            recs.sort((a, b) => (a.ts || 0) - (b.ts || 0));
            const delCount = recs.length - TTS_IDB_MAX;
            for (let i = 0; i < delCount; i++) {
              if (recs[i]?.k && recs[i].k !== cacheKey) st.delete(recs[i].k);
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('TTS IDB aborted'));
      });
    } catch (err) {
      if (!retried && /InvalidStateError|closing/i.test(String(err?.name || err?.message || ''))) {
        ttsDbPromise = null;
        return idbPutAudioBlob(cacheKey, blob, true);
      }
    }
  }

  window.clearTtsAudioCache = async () => {
    clearPrefetchBlobs();
    const db = await openTtsCacheDB();
    if (!db) return;
    await new Promise(resolve => {
      try {
        const tx = db.transaction(TTS_IDB_STORE, 'readwrite');
        tx.objectStore(TTS_IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch { resolve(); }
    });
  };

  const state = {
    active: false,
    playing: false,
    loading: false,
    pageOpen: false,    // 是否展开微信读书式全屏听书页面
    popOpen: false,     // 是否展开倍速/嗓音/定时调节浮层
    scrubbingProg: false,
    lastProgHapticBucket: -1,
    mode: 'stream',     // 'cloud-pack' | 'stream' | 'webspeech'
    bookSnap: null,     // { id, title, author, cover, spine, toc } — 独立于阅读页 book，回书架仍可持续连播！
    session: 0,
    ch: 0,
    units: [],          // [{ paraEl, paraIdx, text, realDur? }]
    idx: 0,
    charsPerSec: 4.25,
    wsUnitStartedAt: 0,
    wsProgressTimer: null,
    wsQueuedUpTo: -1,
    prefetchCache: new Map(),
    readyUrlMap: new Map(),
    inflightControllers: new Set(),
    blobUrls: [],
    packCues: [],
    packParas: [],
    lastHighlightedEl: null,
    userScrolledAt: 0,
    cachedVoices: [],
    resolvedVoiceCache: new Map(),
    voiceSwitchTimer: null,
    keyCursor: 0,
  };

  const sleepState = {
    mode: 'off',
    minutes: 0,
    endAt: 0,
    pendingFinishUnit: false,
    tickId: null,
    hardStopTimer: null,
  };

  const audio = new Audio();
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');
  try {
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
  } catch { }

  // iOS 跨应用后台不断播保活音轨：±1 LSB 超微底噪循环流，防止切到微信/锁屏时系统判定句间静音而挂起 WebView！
  const bgKeepAliveAudio = new Audio();
  bgKeepAliveAudio.loop = true;
  bgKeepAliveAudio.preload = 'auto';
  bgKeepAliveAudio.volume = 0.01;
  bgKeepAliveAudio.setAttribute('playsinline', '');
  let keepAliveWavUrl = '';
  function ensureKeepAliveSrc() {
    if (keepAliveWavUrl) return keepAliveWavUrl;
    const samples = 12000; // 1.5s @ 8kHz mono 16-bit
    const pcm = new Uint8Array(samples * 2);
    const dv = new DataView(pcm.buffer);
    for (let i = 0; i < samples; i++) {
      dv.setInt16(i * 2, (i & 1) ? 1 : -1, true);
    }
    keepAliveWavUrl = URL.createObjectURL(pcm16ToWavBlob(pcm, 8000, 1));
    bgKeepAliveAudio.src = keepAliveWavUrl;
    return keepAliveWavUrl;
  }
  function syncBgKeepAlive(wantOn) {
    try {
      if (wantOn && state.active && state.playing && state.mode !== 'webspeech') {
        ensureKeepAliveSrc();
        if (bgKeepAliveAudio.paused) bgKeepAliveAudio.play().catch(() => {});
      } else if (!bgKeepAliveAudio.paused) {
        bgKeepAliveAudio.pause();
      }
    } catch { }
  }

  // iOS Safari 同步手势解锁：在点击听书按钮的同步事件栈内同时唤醒主音轨与后台保活音轨！
  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
  let audioUnlocked = false;
  function unlockAudioOnUserGesture() {
    try {
      ensureKeepAliveSrc();
      bgKeepAliveAudio.play().then(() => {
        if (!state.playing) {
          try { bgKeepAliveAudio.pause(); } catch { }
        }
      }).catch(() => {});
    } catch { }
    if (audioUnlocked) return;
    try {
      audio.src = SILENT_WAV;
      const p = audio.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          audioUnlocked = true;
          if (!state.playing || state.loading) {
            try { audio.pause(); } catch { }
          }
        }).catch(() => {});
      }
    } catch { }
  }

  const utf8Decoder = new TextDecoder('utf-8');

  function escHtml(s) {
    return String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function escXml(s) {
    return String(s || '').replace(/[&<>'"]/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&apos;', '"': '&quot;'
    }[c]));
  }

  function base64ToUint8Array(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    const bin = atob(clean);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function concatUint8Arrays(chunks) {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }

  function pcm16ToWavBlob(pcmBytes, sampleRate = 24000, numChannels = 1) {
    const bitsPerSample = 16;
    const blockAlign = numChannels * (bitsPerSample >> 3);
    const byteRate = sampleRate * blockAlign;
    const dataLen = pcmBytes.byteLength;
    const buf = new ArrayBuffer(44 + dataLen);
    const view = new DataView(buf);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataLen, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeStr(36, 'data');
    view.setUint32(40, dataLen, true);
    new Uint8Array(buf, 44).set(pcmBytes);
    return new Blob([buf], { type: 'audio/wav' });
  }

  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function humanizeTtsError(rawMsg) {
    const s = String(rawMsg || '');
    if (/exceeded your current quota|RESOURCE_EXHAUSTED|rate.?limit|429/i.test(s)) {
      return '当前免费语音接口请求过密或今日额度已满，请稍候片刻再点播放（或在右上角 ⚙ 切换备选密钥）';
    }
    if (/API_KEY_INVALID|API key not valid|401|403/i.test(s)) {
      return 'API 密钥无效或未开启权限，请点播放页右上角 ⚙ 检查密钥';
    }
    if (/Failed to fetch|NetworkError|WebSocket/i.test(s)) {
      return '网络连接中断，请确认当前网络可正常访问 Google / 微软服务';
    }
    return s.length > 56 ? (s.slice(0, 54) + '…') : (s || '请检查网络或密钥');
  }

  function snapshotBookMeta(b) {
    if (!b) return null;
    const cleanTitle = String(b.title || '').replace(/^《(.+)》$/, '$1').trim() || b.title || '静读';
    return {
      id: b.id,
      title: cleanTitle,
      author: b.author || '',
      cover: b.cover || '',
      spine: Array.isArray(b.spine) ? b.spine.map(s => ({ i: s.i, title: s.title || '' })) : [],
      toc: Array.isArray(b.toc) ? b.toc.map(t => ({ ch: t.ch, title: t.title || '', level: t.level || 1 })) : [],
    };
  }

  function isReaderShowingAudioBook() {
    return !!(
      H.dataset.view === 'reader' &&
      typeof book !== 'undefined' &&
      book &&
      state.bookSnap &&
      book.id === state.bookSnap.id
    );
  }

  function resolveCoverUrlForSnap(snap) {
    if (!snap || !snap.cover) return '';
    const instant = (typeof window.getInstantCoverUrl === 'function') ? window.getInstantCoverUrl(snap.id) : '';
    if (instant) return instant;
    const prefix = (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ? './api/book/' : '/api/book/';
    return `${prefix}${encodeURIComponent(snap.id)}/cover?w=360`;
  }

  function currentChapterTitle() {
    const sp = state.bookSnap?.spine?.[state.ch];
    if (sp?.title) return sp.title;
    const tocHit = state.bookSnap?.toc?.find(t => t.ch === state.ch);
    if (tocHit?.title) return tocHit.title;
    return `第 ${state.ch + 1} 节`;
  }

  /* ══════════════ 全章时间轴与进度条 / ±10s ══════════════ */
  function unitEstDur(u) {
    if (!u) return 1.5;
    if (Number.isFinite(u.realDur) && u.realDur > 0.15) return u.realDur;
    return Math.max(1.0, (u.text?.length || 6) / state.charsPerSec);
  }

  function computeChapterTimeline() {
    if (state.mode === 'cloud-pack' && Number.isFinite(audio.duration) && audio.duration > 0) {
      const totalDur = audio.duration;
      const curSec = Math.min(totalDur, Math.max(0, audio.currentTime || 0));
      return { curSec, totalDur, cumStarts: [0] };
    }
    const n = state.units.length;
    const cumStarts = new Array(n + 1);
    cumStarts[0] = 0;
    for (let i = 0; i < n; i++) {
      cumStarts[i + 1] = cumStarts[i] + unitEstDur(state.units[i]);
    }
    const totalDur = Math.max(1, cumStarts[n] || 1);
    const clampedIdx = Math.max(0, Math.min(Math.max(0, n - 1), state.idx));
    const curUnit = state.units[clampedIdx];
    const uDur = unitEstDur(curUnit);
    let inUnit = 0;
    if (state.mode === 'stream') {
      if (audio.src && !state.loading && Number.isFinite(audio.currentTime)) {
        inUnit = Math.min(uDur, Math.max(0, audio.currentTime));
      }
    } else if (state.mode === 'webspeech' && state.playing && state.wsUnitStartedAt > 0) {
      const elapsedWall = (Date.now() - state.wsUnitStartedAt) / 1000;
      inUnit = Math.min(uDur * 0.95, Math.max(0, elapsedWall * effectiveSpeed()));
    }
    const curSec = Math.min(totalDur, cumStarts[clampedIdx] + inUnit);
    return { curSec, totalDur, cumStarts };
  }

  function syncProgressUI() {
    if (!state.active) return;
    const { curSec, totalDur } = computeChapterTimeline();
    const pct = Math.max(0, Math.min(100, (curSec / totalDur) * 100));
    const miniFill = document.getElementById('ttsMiniProgFill');
    if (miniFill) miniFill.style.width = pct.toFixed(1) + '%';
    if (state.scrubbingProg) return;
    const pRange = document.getElementById('ttsProgRange');
    const tCur = document.getElementById('ttsTimeCur');
    const tTot = document.getElementById('ttsTimeTot');
    if (pRange) {
      pRange.value = String(Math.round(pct * 10));
      pRange.style.setProperty('--prog-pct', pct.toFixed(2) + '%');
    }
    if (tCur) tCur.textContent = fmtClock(curSec);
    if (tTot) tTot.textContent = fmtClock(totalDur);
  }

  function findUnitAtSecond(cumStarts, targetSec) {
    const n = state.units.length;
    if (!n) return { idx: 0, offset: 0 };
    const clamped = Math.max(0, targetSec);
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cumStarts[mid] <= clamped) lo = mid;
      else hi = mid - 1;
    }
    return { idx: lo, offset: Math.max(0, clamped - cumStarts[lo]) };
  }

  async function seekToChapterSecond(targetSec) {
    if (!state.active) return;
    const { totalDur, cumStarts } = computeChapterTimeline();

    if (targetSec >= totalDur - 0.15) {
      const totalCh = state.bookSnap?.spine?.length || 0;
      if (state.ch + 1 < totalCh) {
        abortInflightFetches();
        await advanceChapter(++state.session);
        return;
      }
      targetSec = Math.max(0, totalDur - 0.25);
    }
    const safeSec = Math.max(0, targetSec);

    if (state.mode === 'cloud-pack') {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.min(audio.duration - 0.1, safeSec);
        if (!state.playing) {
          state.playing = true;
          audio.play().catch(() => {});
        }
        syncAllPlayerUI();
      }
      return;
    }

    const { idx: targetIdx, offset: offsetInUnit } = findUnitAtSecond(cumStarts, safeSec);
    if (
      state.mode === 'stream' &&
      targetIdx === state.idx &&
      !state.loading &&
      audio.src &&
      Number.isFinite(audio.duration) &&
      audio.duration > 0.2 &&
      offsetInUnit < audio.duration - 0.12
    ) {
      audio.currentTime = Math.max(0, offsetInUnit);
      if (!state.playing) {
        state.playing = true;
        audio.play().catch(() => {});
      }
      syncAllPlayerUI();
      return;
    }

    abortInflightFetches();
    const session = ++state.session;
    state.idx = targetIdx;
    state.playing = true;
    if (state.mode === 'stream') {
      if (offsetInUnit < 0.25) graduatedSplitAt(state.units, state.idx);
      await playCurrentStreamUnit(session, offsetInUnit);
    } else {
      startWebSpeechPipeline(session);
    }
  }

  function seekBySeconds(deltaSec) {
    if (!state.active) return;
    triggerHaptic(15);
    const { curSec } = computeChapterTimeline();
    seekToChapterSecond(curSec + deltaSec);
  }

  async function jumpAudioChapter( targetCh ) {
    if (!state.active || !state.bookSnap) return;
    const total = state.bookSnap.spine?.length || 0;
    if (targetCh < 0 || targetCh >= total) return;
    triggerHaptic(15);
    abortInflightFetches();
    const session = ++state.session;
    state.consecutiveStreamErrs = 0;
    try { audio.pause(); } catch { }
    if (typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { }
    }
    state.ch = targetCh;
    state.loading = true;
    state.playing = true;
    syncAllPlayerUI();

    if (isReaderShowingAudioBook() && typeof goto === 'function') {
      await goto(targetCh, 0).catch(() => {});
    }
    if (!state.active || session !== state.session) return;

    const { units, paras } = await loadUnitsForChapter(state.bookSnap.id, targetCh);
    if (!state.active || session !== state.session) return;
    state.units = units;
    state.packParas = paras;
    state.idx = 0;
    if (!units.length) {
      toast('该章节无可朗读正文');
      state.loading = false;
      state.playing = false;
      syncAllPlayerUI();
      return;
    }
    graduatedSplitAt(state.units, 0);
    if (state.mode === 'cloud-pack') {
      const ok = await playCloudPackChapter(session, 0);
      if (!ok && state.active && session === state.session) startWebSpeechPipeline(session);
    } else if (state.mode === 'stream') {
      await playCurrentStreamUnit(session, 0);
    } else {
      startWebSpeechPipeline(session);
    }
  }

  /* ══════════════ Google Gemini Live 零思考延迟 (`thinkingBudget: 0`) + 后台预热长连接 ══════════════ */
  const modelCatalogCache = new Map();

  async function discoverGeminiAudioModels(apiKey) {
    const keyTag = apiKey.slice(0, 12);
    if (modelCatalogCache.has(keyTag)) return modelCatalogCache.get(keyTag);

    try {
      const saved = JSON.parse(localStorage.getItem(MODEL_CACHE_KEY) || 'null');
      if (saved && saved.keyTag === keyTag && (Date.now() - (saved.ts || 0)) < 12 * 3600 * 1000 && saved.liveModels?.length) {
        modelCatalogCache.set(keyTag, saved);
        return saved;
      }
    } catch { }

    const fallbackCatalog = {
      keyTag,
      ts: Date.now(),
      liveModels: [
        'models/gemini-2.5-flash-native-audio-preview-12-2025',
        'models/gemini-2.5-flash-native-audio-preview-09-2025',
        'models/gemini-2.5-flash-native-audio-latest',
        'models/gemini-2.0-flash-live-001',
        'models/gemini-2.0-flash-exp'
      ],
      restTtsModels: [
        'gemini-2.5-flash-preview-tts',
        'gemini-2.5-flash-tts'
      ]
    };

    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
      if (!r.ok) return fallbackCatalog;
      const d = await r.json();
      const models = Array.isArray(d?.models) ? d.models : [];

      const liveRaw = models
        .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('bidiGenerateContent'))
        .map(m => String(m.name || ''));

      const scoreLive = nm => {
        let sc = 0;
        if (/2\.5-flash-native-audio/i.test(nm)) sc += 100;
        else if (/native-audio/i.test(nm)) sc += 85;
        else if (/live-2\.5|2\.5.*live/i.test(nm)) sc += 75;
        else if (/2\.0-flash-live/i.test(nm)) sc += 60;
        else if (/2\.0-flash-exp/i.test(nm)) sc += 45;
        if (/latest/i.test(nm)) sc += 8;
        if (/12-2025|2026/i.test(nm)) sc += 6;
        if (/dialog|thinking/i.test(nm)) sc -= 25;
        return sc;
      };
      liveRaw.sort((a, b) => scoreLive(b) - scoreLive(a));

      const restRaw = models
        .filter(m => /tts/i.test(m.name || '') && !/pro/i.test(m.name || '') &&
          Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map(m => String(m.name || '').replace(/^models\//, ''))
        .sort((a, b) => {
          const rank = s => (/3\.8.*lite/i.test(s) ? 100 : /3\.8/i.test(s) ? 90 : /3\./i.test(s) ? 75 : 10);
          return rank(b) - rank(a);
        });

      const result = {
        keyTag,
        ts: Date.now(),
        liveModels: liveRaw.length ? liveRaw : fallbackCatalog.liveModels,
        restTtsModels: restRaw.length ? restRaw : fallbackCatalog.restTtsModels
      };
      modelCatalogCache.set(keyTag, result);
      try { localStorage.setItem(MODEL_CACHE_KEY, JSON.stringify(result)); } catch { }
      return result;
    } catch {
      return fallbackCatalog;
    }
  }

  const liveConn = {
    ws: null,
    sig: '',
    turnsUsed: 0,
    badModels: new Set(),
    noThinkingCfgModels: new Set(),
    chain: Promise.resolve(),
    activeReject: null,
    prewarming: false,
  };

  function closeLiveSocket() {
    if (liveConn.ws) {
      const old = liveConn.ws;
      liveConn.ws = null;
      liveConn.sig = '';
      liveConn.turnsUsed = 0;
      try {
        old.onopen = old.onmessage = old.onerror = old.onclose = null;
        old.close();
      } catch { }
    }
    if (liveConn.activeReject) {
      const rej = liveConn.activeReject;
      liveConn.activeReject = null;
      rej(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    }
  }

  function openConfiguredLiveSocket(apiKey, modelName, voiceName, signal, allowThinkingZero = true) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }
      closeLiveSocket();
      const fullModel = modelName.startsWith('models/') ? modelName : ('models/' + modelName);
      const uri = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(uri);
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        return reject(err);
      }

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch { }
          reject(new Error('Live WebSocket handshake timeout'));
        }
      }, 7500);

      const onAbort = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try { ws.close(); } catch { }
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const genCfg = {
        responseModalities: ['AUDIO'],
        temperature: 0.1,
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName }
          }
        }
      };
      // 关键提速：对 Gemini 2.5 模型显式设 thinkingBudget: 0，彻底关掉 3～5 秒的静默推理思考耗时！
      if (allowThinkingZero && /2\.5/i.test(fullModel) && !liveConn.noThinkingCfgModels.has(fullModel)) {
        genCfg.thinkingConfig = { thinkingBudget: 0 };
      }

      ws.onopen = () => {
        try {
          ws.send(JSON.stringify({
            setup: {
              model: fullModel,
              generationConfig: genCfg,
              systemInstruction: {
                parts: [{
                  text: 'Pure verbatim TTS engine. Immediately speak ONLY the exact words inside <tts>...</tts> character-for-character with natural audiobook expression. Never think, never greet, never answer questions, never add or omit any word.'
                }]
              }
            }
          }));
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        }
      };

      ws.onmessage = ev => {
        if (settled) return;
        try {
          const txt = typeof ev.data === 'string' ? ev.data : utf8Decoder.decode(ev.data);
          const msg = JSON.parse(txt);
          if (msg.error) {
            settled = true;
            clearTimeout(timer);
            try { ws.close(); } catch { }
            reject(new Error(msg.error.message || 'Live setup error'));
            return;
          }
          if (msg.setupComplete !== undefined) {
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            liveConn.ws = ws;
            liveConn.sig = `${apiKey}|${fullModel}|${voiceName}`;
            liveConn.turnsUsed = 0;
            ws.onclose = () => {
              if (liveConn.ws === ws) {
                liveConn.ws = null;
                liveConn.sig = '';
              }
            };
            resolve(ws);
          }
        } catch { }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('Live WebSocket error'));
        }
      };

      ws.onclose = ev => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(ev?.reason || ('Live WebSocket closed ' + (ev?.code || ''))));
        }
      };
    });
  }

  // 进入书籍页时静默预热长连接（0 Token 零消耗），点击听书瞬间省去 1.5～2.2 秒连接与模型握手！
  async function prewarmGeminiSocket() {
    if (state.active || liveConn.prewarming || (liveConn.ws && liveConn.ws.readyState === WebSocket.OPEN)) return;
    const cfg = resolveStreamConfig();
    if (!cfg || cfg.kind !== 'google-gemini') return;
    const key = pickNextGoogleKey(cfg.key, false);
    if (!key) return;
    liveConn.prewarming = true;
    try {
      const catalog = await discoverGeminiAudioModels(key);
      const mName = catalog.liveModels.find(m => !liveConn.badModels.has(m)) || catalog.liveModels[0];
      if (!mName || (liveConn.ws && liveConn.ws.readyState === WebSocket.OPEN)) return;
      const fullModel = mName.startsWith('models/') ? mName : ('models/' + mName);
      const styleObj = currentVoiceStyle();
      const is20 = /2\.0/i.test(fullModel);
      const targetVoice = prefs.apiCustomVoice || (is20 ? (styleObj.gemini20Voice || styleObj.geminiVoice) : styleObj.geminiVoice);
      await openConfiguredLiveSocket(key, fullModel, targetVoice, null, true).catch(async err => {
        if (/thinking/i.test(String(err?.message || ''))) {
          liveConn.noThinkingCfgModels.add(fullModel);
          await openConfiguredLiveSocket(key, fullModel, targetVoice, null, false).catch(() => {});
        }
      });
    } catch { } finally {
      liveConn.prewarming = false;
    }
  }

  function runSingleTurnOnLiveSocket(ws, text, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('Live socket not open'));
      }

      const pcmParts = [];
      let sampleRate = 24000;
      let done = false;

      const finish = (err, blob) => {
        if (done) return;
        done = true;
        clearTimeout(turnTimer);
        liveConn.activeReject = null;
        signal?.removeEventListener('abort', onAbort);
        if (ws) {
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = () => {
            if (liveConn.ws === ws) {
              liveConn.ws = null;
              liveConn.sig = '';
            }
          };
        }
        if (err) reject(err);
        else resolve(blob);
      };

      const turnTimer = setTimeout(() => {
        closeLiveSocket();
        finish(new Error('Live turn timeout'));
      }, 20000);

      const onAbort = () => {
        closeLiveSocket();
        finish(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      liveConn.activeReject = err => finish(err);

      ws.onmessage = ev => {
        if (done) return;
        try {
          const raw = typeof ev.data === 'string' ? ev.data : utf8Decoder.decode(ev.data);
          const msg = JSON.parse(raw);
          if (msg.error) {
            closeLiveSocket();
            finish(new Error(msg.error.message || 'Live stream error'));
            return;
          }
          const sc = msg.serverContent;
          if (sc?.modelTurn?.parts) {
            for (const part of sc.modelTurn.parts) {
              if (part?.inlineData?.data) {
                const mime = String(part.inlineData.mimeType || '');
                const rm = mime.match(/rate=(\d+)/i);
                if (rm) sampleRate = parseInt(rm[1], 10) || 24000;
                pcmParts.push(base64ToUint8Array(part.inlineData.data));
              }
            }
          }
          if (sc?.turnComplete || sc?.generationComplete) {
            if (!pcmParts.length) {
              finish(new Error('Live API returned empty audio'));
              return;
            }
            liveConn.turnsUsed++;
            const merged = concatUint8Arrays(pcmParts);
            finish(null, pcm16ToWavBlob(merged, sampleRate, 1));
          }
        } catch (err) {
          closeLiveSocket();
          finish(err);
        }
      };

      ws.onerror = () => {
        closeLiveSocket();
        finish(new Error('Live socket stream error'));
      };
      ws.onclose = ev => {
        if (liveConn.ws === ws) {
          liveConn.ws = null;
          liveConn.sig = '';
        }
        if (!done) {
          finish(new Error(ev?.reason || 'Live socket closed mid-turn'));
        }
      };

      try {
        ws.send(JSON.stringify({
          clientContent: {
            turns: [{
              role: 'user',
              parts: [{ text: `<tts>${text}</tts>` }]
            }],
            turnComplete: true
          }
        }));
      } catch (err) {
        closeLiveSocket();
        finish(err);
      }
    });
  }

  function synthesizeViaGeminiLive(text, apiKey, styleObj, signal) {
    const task = async () => {
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      const catalog = await discoverGeminiAudioModels(apiKey);
      const candidates = catalog.liveModels.filter(m => !liveConn.badModels.has(m));
      const modelsToTry = candidates.length ? candidates : catalog.liveModels;

      let lastErr = null;
      for (const mName of modelsToTry.slice(0, 2)) {
        if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        const fullModel = mName.startsWith('models/') ? mName : ('models/' + mName);
        const is20Model = /2\.0/i.test(fullModel);
        const targetVoice = prefs.apiCustomVoice || (is20Model ? (styleObj.gemini20Voice || styleObj.geminiVoice) : styleObj.geminiVoice);
        const wantSig = `${apiKey}|${fullModel}|${targetVoice}`;

        try {
          let ws = liveConn.ws;
          if (!ws || ws.readyState !== WebSocket.OPEN || liveConn.sig !== wantSig || liveConn.turnsUsed >= 16) {
            try {
              ws = await openConfiguredLiveSocket(apiKey, fullModel, targetVoice, signal, true);
            } catch (setupErr) {
              if (setupErr?.name === 'AbortError') throw setupErr;
              if (/thinking|Invalid JSON|Unknown name/i.test(String(setupErr?.message || ''))) {
                liveConn.noThinkingCfgModels.add(fullModel);
                ws = await openConfiguredLiveSocket(apiKey, fullModel, targetVoice, signal, false);
              } else {
                throw setupErr;
              }
            }
          }
          return await runSingleTurnOnLiveSocket(ws, text, signal);
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          lastErr = err;
          const em = String(err?.message || '');
          if (/not found|not supported|permission/i.test(em)) {
            liveConn.badModels.add(mName);
          }
          closeLiveSocket();
        }
      }
      throw lastErr || new Error('Gemini Live unavailable');
    };

    const runPromise = liveConn.chain.then(task, task);
    liveConn.chain = runPromise.catch(() => {});
    return runPromise;
  }

  function sleepWithSignal(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function fetchWithTtsTimeout(url, options = {}, timeoutMs = 15000) {
    const ac = new AbortController();
    const parentSig = options.signal;
    if (parentSig?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const onParentAbort = () => { try { ac.abort(); } catch { } };
    parentSig?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => { try { ac.abort(); } catch { } }, timeoutMs);
    try {
      return await fetch(url, { ...options, signal: ac.signal });
    } catch (err) {
      if (err?.name === 'AbortError' && !parentSig?.aborted) {
        throw new Error('语音节点响应超时');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      parentSig?.removeEventListener('abort', onParentAbort);
    }
  }

  async function synthesizeViaGeminiRestFallback(text, apiKey, styleObj, signal) {
    const catalog = await discoverGeminiAudioModels(apiKey);
    const modelId = catalog.restTtsModels[0] || 'gemini-2.5-flash-preview-tts';
    const voiceName = prefs.apiCustomVoice || styleObj.geminiVoice;

    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetchWithTtsTimeout(`https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName }
              }
            }
          }
        })
      }, 18000);
      const data = await r.json().catch(() => ({}));
      if (r.status === 429 && attempt === 0) {
        const errMsg = String(data?.error?.message || '');
        if (!/PerDay|daily/i.test(errMsg)) {
          const retryMatch = errMsg.match(/retry in (\d+(?:\.\d+)?)s/i);
          const waitMs = retryMatch ? Math.min(16000, Math.ceil(parseFloat(retryMatch[1]) * 1000) + 400) : 6000;
          await sleepWithSignal(waitMs, signal);
          continue;
        }
      }
      if (!r.ok) {
        throw new Error(data?.error?.message || ('Google Gemini HTTP ' + r.status));
      }
      const part = data?.candidates?.[0]?.content?.parts?.find(p => p?.inlineData?.data);
      if (!part?.inlineData?.data) throw new Error('Google Gemini 未返回音频数据');
      const mime = String(part.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000');
      const rawBytes = base64ToUint8Array(part.inlineData.data);
      if (/L16|pcm/i.test(mime)) {
        const rateMatch = mime.match(/rate=(\d+)/i);
        const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
        return pcm16ToWavBlob(rawBytes, sampleRate || 24000, 1);
      }
      return new Blob([rawBytes], { type: mime || 'audio/mpeg' });
    }
    throw new Error('exceeded your current quota');
  }

  function pickNextGoogleKey(rawKeysStr, advance = true) {
    const keys = String(rawKeysStr || '').split(/[\s,;，；]+/).map(s => s.trim()).filter(Boolean);
    if (!keys.length) return '';
    const k = keys[state.keyCursor % keys.length];
    if (advance && keys.length > 1) state.keyCursor = (state.keyCursor + 1) % keys.length;
    return k;
  }

  async function requestGoogleGeminiAudioBlob(text, rawKeyStr, styleObj, signal) {
    const key = pickNextGoogleKey(rawKeyStr, true);
    try {
      return await synthesizeViaGeminiLive(text, key, styleObj, signal);
    } catch (liveErr) {
      if (liveErr?.name === 'AbortError') throw liveErr;
      return await synthesizeViaGeminiRestFallback(text, key, styleObj, signal);
    }
  }

  async function requestGoogleCloudAudioBlob(text, key, styleObj, signal) {
    const callVoice = async vName => fetchWithTtsTimeout('https://texttospeech.googleapis.com/v1/text:synthesize', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key
      },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: 'cmn-CN', name: vName },
        audioConfig: { audioEncoding: 'MP3' }
      })
    }, 16000);

    const primaryVoice = prefs.apiCustomVoice || styleObj.gcloudVoice;
    let r = await callVoice(primaryVoice);
    if (!r.ok && r.status === 400 && !prefs.apiCustomVoice && styleObj.gcloudFallback) {
      r = await callVoice(styleObj.gcloudFallback);
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(data?.error?.message || ('Google Cloud TTS HTTP ' + r.status));
    }
    if (!data?.audioContent) throw new Error('Google Cloud 未返回音频');
    return new Blob([base64ToUint8Array(data.audioContent)], { type: 'audio/mpeg' });
  }

  function abortInflightFetches() {
    for (const ctrl of [...state.inflightControllers]) {
      try { ctrl.abort(); } catch { }
    }
    state.inflightControllers.clear();
  }

  function refreshSystemVoices() {
    if (typeof speechSynthesis === 'undefined') return;
    try {
      const vs = speechSynthesis.getVoices() || [];
      if (vs.length) {
        const changed = vs.length !== state.cachedVoices.length || vs.some((v, idx) => v !== state.cachedVoices[idx]);
        state.cachedVoices = vs;
        if (changed) state.resolvedVoiceCache.clear();
      }
    } catch { }
  }

  function cleanTextForSpeech(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/\[\s*\d{1,3}\s*\]|〔\s*\d{1,3}\s*〕|【\s*注\s*\d*\s*】|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/g, '')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/——+/g, '，')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function hasSpeakableChars(s) {
    return /[\u4e00-\u9fffA-Za-z0-9]/.test(String(s || ''));
  }

  function splitParagraphSentences(text, maxLen = 64) {
    if (text.length <= maxLen) return hasSpeakableChars(text) ? [text] : [];
    const parts = text.split(/(?<=[。！？；!?;…])\s*/).filter(Boolean);
    const out = [];
    let cur = '';
    const pushIfSpeakable = s => {
      const t = String(s || '').trim();
      if (!t) return;
      if (hasSpeakableChars(t)) out.push(t);
      else if (out.length) out[out.length - 1] += t;
    };
    for (const p of parts) {
      if (p.length > maxLen) {
        if (cur.trim()) { pushIfSpeakable(cur); cur = ''; }
        const clauses = p.split(/(?<=[，、：,:])\s*/).filter(Boolean);
        for (const cl of clauses) {
          if (cl.length > maxLen) {
            if (cur.trim()) { pushIfSpeakable(cur); cur = ''; }
            for (let pos = 0; pos < cl.length; pos += maxLen) {
              pushIfSpeakable(cl.slice(pos, pos + maxLen));
            }
          } else if (cur && (cur.length + cl.length) > maxLen) {
            pushIfSpeakable(cur);
            cur = cl;
          } else {
            cur += cl;
          }
        }
        if (cur.trim()) { pushIfSpeakable(cur); cur = ''; }
      } else if (cur && (cur.length + p.length) > maxLen) {
        pushIfSpeakable(cur);
        cur = p;
      } else {
        cur += p;
      }
    }
    if (cur.trim()) pushIfSpeakable(cur);
    return out.length ? out : (hasSpeakableChars(text) ? [text.slice(0, maxLen)] : []);
  }

  // 渐进式阶梯切分：首句切出 8～15 字极短冲刺句，次句切出 ~26 字缓冲桥，且保证每段均含有效可读字词！
  function graduatedSplitAt(units, startIdx) {
    const u = units[startIdx];
    if (!u || u.text.length <= 15) return;
    let first = '';
    let rest = '';
    const m1 = u.text.match(/^(.{5,16}?[，、。！？；：,.;!?…])\s*(.+)$/);
    if (m1 && m1[2].trim()) {
      first = m1[1].trim();
      rest = m1[2].trim();
    } else {
      first = u.text.slice(0, 13).trim();
      rest = u.text.slice(13).trim();
    }
    if (!rest || !hasSpeakableChars(first) || !hasSpeakableChars(rest)) return;
    const replacement = [{ paraEl: u.paraEl, paraIdx: u.paraIdx, text: first }];
    if (rest.length > 32) {
      const m2 = rest.match(/^(.{12,30}?[，、。！？；：,.;!?…])\s*(.+)$/);
      if (m2 && m2[2].trim() && hasSpeakableChars(m2[1]) && hasSpeakableChars(m2[2])) {
        replacement.push(
          { paraEl: u.paraEl, paraIdx: u.paraIdx, text: m2[1].trim() },
          { paraEl: u.paraEl, paraIdx: u.paraIdx, text: m2[2].trim() }
        );
      } else {
        replacement.push({ paraEl: u.paraEl, paraIdx: u.paraIdx, text: rest });
      }
    } else {
      replacement.push({ paraEl: u.paraEl, paraIdx: u.paraIdx, text: rest });
    }
    units.splice(startIdx, 1, ...replacement);
  }

  function extractUnitsFromRoot(rootEl, bindLiveEls = true) {
    if (!rootEl) return { units: [], paras: [] };
    const blocks = [...rootEl.querySelectorAll('h1, h2, h3, h4, h5, h6, p, blockquote, li')].filter(el => {
      const parentBlock = el.parentElement?.closest('p, blockquote, li');
      return !parentBlock;
    });
    const units = [];
    const paras = [];
    blocks.forEach((el, pIdx) => {
      const cleaned = cleanTextForSpeech(el.textContent || '');
      if (!cleaned || !/[\u4e00-\u9fa5A-Za-z0-9]/.test(cleaned)) return;
      const liveRef = bindLiveEls ? el : null;
      paras.push({ el: liveRef, pIdx, text: cleaned });
      const chunks = splitParagraphSentences(cleaned, 150);
      for (const ck of chunks) {
        units.push({ paraEl: liveRef, paraIdx: pIdx, text: ck });
      }
    });
    return { units, paras };
  }

  // 支持在书架后台无 DOM 时直接从 IndexedDB / API 拉取章节 HTML 解析！
  async function loadUnitsForChapter(bid, chIdx) {
    if (isReaderShowingAudioBook() && typeof artOf === 'function') {
      const liveArt = artOf(chIdx);
      if (liveArt) return extractUnitsFromRoot(liveArt, true);
    }
    try {
      const simpQuery = typeof sq === 'function' ? sq() : '';
      const r = await fetch(`/api/book/${encodeURIComponent(bid)}/chapter/${chIdx}${simpQuery}`);
      if (!r.ok) return { units: [], paras: [] };
      const htmlStr = await r.text();
      const docTmp = new DOMParser().parseFromString(`<article>${htmlStr}</article>`, 'text/html');
      return extractUnitsFromRoot(docTmp.querySelector('article'), false);
    } catch {
      return { units: [], paras: [] };
    }
  }

  // 当用户从书架重新点开正在朗读的书时，自动将后台 units 关联回页面 DOM 以恢复伴读高亮
  function rebindLiveDomIfMatching() {
    if (!state.active || !isReaderShowingAudioBook() || typeof artOf !== 'function') return;
    const liveArt = artOf(state.ch);
    if (!liveArt) return;
    const blocks = [...liveArt.querySelectorAll('h1, h2, h3, h4, h5, h6, p, blockquote, li')].filter(el => {
      const parentBlock = el.parentElement?.closest('p, blockquote, li');
      return !parentBlock;
    });
    let readablePos = 0;
    const paraMap = new Map();
    blocks.forEach(el => {
      const cleaned = cleanTextForSpeech(el.textContent || '');
      if (!cleaned || !/[\u4e00-\u9fa5A-Za-z0-9]/.test(cleaned)) return;
      paraMap.set(readablePos++, el);
    });
    for (const u of state.units) {
      if (paraMap.has(u.paraIdx)) u.paraEl = paraMap.get(u.paraIdx);
    }
    for (const p of state.packParas) {
      if (paraMap.has(p.pIdx)) p.el = paraMap.get(p.pIdx);
    }
    const curUnit = state.units[state.idx];
    if (curUnit?.paraEl) highlightParagraph(curUnit.paraEl);
  }

  function findFirstVisibleUnitIndex(units) {
    const topLine = (typeof topPad === 'function' ? topPad() : 64) + 12;
    for (let i = 0; i < units.length; i++) {
      const el = units[i].paraEl;
      if (!el || !el.isConnected) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom > topLine + 14) return i;
    }
    return 0;
  }

  function highlightParagraph(el) {
    if (state.lastHighlightedEl && state.lastHighlightedEl !== el) {
      try { state.lastHighlightedEl.classList.remove('tts-reading'); } catch { }
    }
    state.lastHighlightedEl = (el && el.isConnected) ? el : null;
    if (!state.lastHighlightedEl || !isReaderShowingAudioBook()) return;
    state.lastHighlightedEl.classList.add('tts-reading');
    if (state.pageOpen || Date.now() - state.userScrolledAt < 2800) return;
    const r = state.lastHighlightedEl.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    if (r.top < 76 || r.bottom > vh - 140) {
      const targetY = window.scrollY + r.top - Math.round(vh * 0.3);
      window.scrollTo({ top: Math.max(0, targetY), behavior: 'smooth' });
    }
  }

  function clearPrefetchBlobs() {
    abortInflightFetches();
    closeLiveSocket();
    state.prefetchCache.clear();
    state.readyUrlMap.clear();
    while (state.blobUrls.length) {
      const item = state.blobUrls.pop();
      try { URL.revokeObjectURL(item.url); } catch { }
    }
  }

  function currentVoiceStyle() {
    return VOICE_STYLES.find(x => x.key === prefs.voice) || VOICE_STYLES[0];
  }

  function registerBlobUrl(cacheKey, blob) {
    const existing = state.readyUrlMap.get(cacheKey);
    if (existing && existing !== audio.src) {
      try { URL.revokeObjectURL(existing); } catch { }
      state.blobUrls = state.blobUrls.filter(x => x.url !== existing);
    }
    const safeBlob = (blob && blob.type && /^audio\//i.test(blob.type))
      ? blob
      : new Blob([blob], { type: 'audio/mpeg' });
    const url = URL.createObjectURL(safeBlob);
    state.readyUrlMap.set(cacheKey, url);
    state.blobUrls.push({ key: cacheKey, url });
    let guard = state.blobUrls.length;
    while (state.blobUrls.length > 160 && guard-- > 0) {
      const evicted = state.blobUrls.shift();
      if (!evicted) break;
      if (evicted.url === audio.src) {
        state.blobUrls.push(evicted);
        continue;
      }
      state.prefetchCache.delete(evicted.key);
      if (state.readyUrlMap.get(evicted.key) === evicted.url) state.readyUrlMap.delete(evicted.key);
      try { URL.revokeObjectURL(evicted.url); } catch { }
    }
    return url;
  }

  /* ══════════════ 定时播完关闭核心逻辑 ══════════════ */
  function fmtRemain(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function clearSleepTimer() {
    sleepState.mode = 'off';
    sleepState.minutes = 0;
    sleepState.endAt = 0;
    sleepState.pendingFinishUnit = false;
    if (sleepState.tickId) {
      clearInterval(sleepState.tickId);
      sleepState.tickId = null;
    }
    if (sleepState.hardStopTimer) {
      clearTimeout(sleepState.hardStopTimer);
      sleepState.hardStopTimer = null;
    }
  }

  function checkCountdownTick() {
    if (sleepState.mode !== 'countdown') return;
    if (!state.active) {
      clearSleepTimer();
      syncAllPlayerUI();
      return;
    }
    const left = sleepState.endAt - Date.now();
    if (left <= 0 && !sleepState.pendingFinishUnit) {
      if (!state.playing || state.mode === 'cloud-pack') {
        clearSleepTimer();
        toast('定时已到，已为你关闭听书', 2800);
        stopTTS();
        return;
      }
      sleepState.pendingFinishUnit = true;
      clearTimeout(sleepState.hardStopTimer);
      sleepState.hardStopTimer = setTimeout(() => {
        if (state.active && sleepState.pendingFinishUnit) {
          clearSleepTimer();
          toast('定时已到，已为你关闭听书', 2800);
          stopTTS();
        }
      }, 45000);
    }
    syncTimerUI();
  }

  function setSleepTimer(option) {
    triggerHaptic(15);
    clearSleepTimer();
    if (option === 'off' || !option) {
      syncTimerUI();
      return;
    }
    if (option === 'chap') {
      sleepState.mode = 'chap';
      toast('已开启：播完本章后自动关闭', 1800);
      syncTimerUI();
      return;
    }
    const mins = parseInt(option, 10);
    if (mins > 0) {
      sleepState.mode = 'countdown';
      sleepState.minutes = mins;
      sleepState.endAt = Date.now() + mins * 60 * 1000;
      sleepState.tickId = setInterval(checkCountdownTick, 1000);
      toast(`已开启：${mins} 分钟后播完当前句关闭`, 1800);
      syncTimerUI();
    }
  }

  const TIMER_STOPS = [
    { key: 'off', knob: '关' },
    { key: 'chap', knob: '本章' },
    { key: '15', knob: '15' },
    { key: '30', knob: '30' },
    { key: '45', knob: '45' },
    { key: '60', knob: '60' },
  ];

  function syncTimerPillPosition(stopIdx) {
    const idx = Math.max(0, Math.min(TIMER_STOPS.length - 1, Number(stopIdx) || 0));
    const ratio = idx / (TIMER_STOPS.length - 1);
    const thumb = document.getElementById('ttsTimerThumb');
    if (thumb) {
      thumb.style.left = `calc(21px + (100% - 42px) * ${ratio.toFixed(5)})`;
    }
    const marks = document.getElementById('ttsTimerMarks');
    if (marks) {
      marks.querySelectorAll('[data-ts]').forEach(el => {
        el.classList.toggle('near-knob', Number(el.dataset.ts) === idx);
      });
    }
    const knobVal = document.getElementById('ttsTimerKnobVal');
    if (knobVal) {
      const txt = TIMER_STOPS[idx].knob;
      knobVal.textContent = txt;
      knobVal.classList.toggle('cjk-knob', txt.length >= 2 && /[\u4e00-\u9fa5]/.test(txt));
    }
    const tRange = document.getElementById('ttsTimerRange');
    if (tRange && document.activeElement !== tRange && Number(tRange.value) !== idx) {
      tRange.value = String(idx);
    }
  }

  function syncTimerUI() {
    const tBtn = document.getElementById('ttsTimerBtn');
    const tBtnVal = document.getElementById('ttsTimerBtnVal');
    const tStatus = document.getElementById('ttsTimerStatus');

    let barLabel = '关闭';
    let statusLabel = '未开启';
    let activeKey = 'off';

    if (sleepState.mode === 'chap') {
      barLabel = '本章';
      statusLabel = '播完本章后自动关闭';
      activeKey = 'chap';
    } else if (sleepState.mode === 'countdown') {
      activeKey = String(sleepState.minutes);
      if (sleepState.pendingFinishUnit) {
        barLabel = '本句停';
        statusLabel = '时间已到 · 播完当前句即关闭';
      } else {
        const rem = fmtRemain(sleepState.endAt - Date.now());
        barLabel = rem;
        statusLabel = `剩余 ${rem} · 到点播完当前句关闭`;
      }
    }

    if (tBtnVal) tBtnVal.textContent = barLabel;
    if (tBtn) tBtn.classList.toggle('on', sleepState.mode !== 'off');
    if (tStatus) tStatus.textContent = statusLabel;
    const stopIdx = Math.max(0, TIMER_STOPS.findIndex(s => s.key === activeKey));
    syncTimerPillPosition(stopIdx);
  }

  function syncSpeedPillPosition(spd) {
    const ratio = Math.max(0, Math.min(1, (spd - 0.9) / 0.7));
    const thumb = document.getElementById('ttsSpeedThumb');
    if (thumb) {
      thumb.style.left = `calc(21px + (100% - 42px) * ${ratio.toFixed(5)})`;
    }
    const marks = document.getElementById('ttsSpeedMarks');
    if (marks) {
      marks.querySelectorAll('[data-ms]').forEach(el => {
        const ms = Number(el.dataset.ms);
        const minClear = el.classList.contains('num') ? 0.11 : 0.04;
        el.classList.toggle('near-knob', Math.abs(spd - ms) <= minClear);
      });
    }
    const spdVal = document.getElementById('ttsSpeedVal');
    if (spdVal) spdVal.textContent = spd.toFixed(1);
    const spdRange = document.getElementById('ttsSpeedRange');
    if (spdRange && Math.abs(Number(spdRange.value) - spd) > 0.01) {
      spdRange.value = spd.toFixed(1);
    }
    const bookChk = document.getElementById('ttsSpeedBookOnly');
    if (bookChk) bookChk.checked = isBookOnlySpeed();
  }

  function syncPopoverUI() {
    const pop = document.getElementById('ttsPop');
    if (!pop) return;
    pop.hidden = !(state.active && state.popOpen);
    const spd = effectiveSpeed();
    syncSpeedPillPosition(spd);
    const vSeg = document.getElementById('ttsVoiceSeg');
    if (vSeg) {
      vSeg.querySelectorAll('button[data-vkey]').forEach(b => {
        b.classList.toggle('on', b.dataset.vkey === prefs.voice);
      });
    }
    const offChk = document.getElementById('ttsOfflineOnly');
    if (offChk) offChk.checked = !!prefs.offlineOnly;
    syncTimerUI();
  }

  function closeTtsPop() {
    if (!state.popOpen) return;
    state.popOpen = false;
    syncPopoverUI();
  }

  function toggleTtsPop() {
    if (!state.active) return;
    triggerHaptic(15);
    state.popOpen = !state.popOpen;
    syncPopoverUI();
  }

  function openPlayerPage() {
    if (!state.active) return;
    triggerHaptic(15);
    state.pageOpen = true;
    syncAllPlayerUI();
  }

  function collapsePlayerPage() {
    if (!state.pageOpen) return;
    triggerHaptic(15);
    closeTtsPop();
    state.pageOpen = false;
    syncAllPlayerUI();
  }

  async function jumpToSpokenBookText() {
    if (!state.bookSnap) return;
    triggerHaptic(15);
    const targetBid = state.bookSnap.id;
    const targetCh = state.ch;
    const targetParaIdx = state.units[state.idx]?.paraIdx ?? 0;
    collapsePlayerPage();

    if (!isReaderShowingAudioBook() && typeof openBook === 'function') {
      await openBook(targetBid);
    }
    if (isReaderShowingAudioBook()) {
      if (typeof artOf === 'function' && !artOf(targetCh) && typeof goto === 'function') {
        await goto(targetCh, 0).catch(() => {});
      }
      rebindLiveDomIfMatching();
      const el = state.units[state.idx]?.paraEl;
      if (el && el.isConnected) {
        state.userScrolledAt = 0;
        highlightParagraph(el);
      }
    }
  }

  function openAudiobookTocModal() {
    if (!state.bookSnap || typeof modal !== 'function') return;
    triggerHaptic(15);
    closeTtsPop();
    const entries = state.bookSnap.toc?.length
      ? state.bookSnap.toc
      : (state.bookSnap.spine || []).map(s => ({ ch: s.i, title: s.title || `第 ${s.i + 1} 节`, level: 1 }));

    const rows = entries.map((e, idx) => {
      const isCur = e.ch === state.ch;
      const pad = Math.min(2, Math.max(0, (e.level || 1) - 1)) * 1.1;
      return `<button type="button" class="toc-item${isCur ? ' cur' : ''}" data-tpch="${e.ch}" data-tpidx="${idx}" style="padding-left:${(0.65 + pad).toFixed(2)}em">${escHtml(e.title || `第 ${e.ch + 1} 节`)}</button>`;
    }).join('');

    modal('听书目录 · ' + state.bookSnap.title, `<div id="tpTocModalList" style="max-height:56dvh;overflow:auto">${rows || '<div class="empty">暂无章节目录</div>'}</div>`);
    setTimeout(() => {
      document.querySelector('#tpTocModalList .toc-item.cur')?.scrollIntoView({ block: 'center' });
    }, 30);
    document.querySelectorAll('#tpTocModalList [data-tpch]').forEach(btn => {
      btn.onclick = () => {
        const ch = Number(btn.dataset.tpch) || 0;
        closeModal();
        jumpAudioChapter(ch);
      };
    });
  }

  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !state.bookSnap) return;
    try {
      const covSrc = resolveCoverUrlForSnap(state.bookSnap);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentChapterTitle() || state.bookSnap.title,
        artist: state.bookSnap.author || ('静读 · ' + currentVoiceStyle().label),
        album: state.bookSnap.title || '静读',
        artwork: covSrc ? [{ src: covSrc, sizes: '360x500' }] : []
      });
      navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => resumeTTS());
      navigator.mediaSession.setActionHandler('pause', () => pauseTTS());
      navigator.mediaSession.setActionHandler('seekbackward', () => seekBySeconds(-10));
      navigator.mediaSession.setActionHandler('seekforward', () => seekBySeconds(10));
      navigator.mediaSession.setActionHandler('previoustrack', () => jumpAudioChapter(state.ch - 1));
      navigator.mediaSession.setActionHandler('nexttrack', () => jumpAudioChapter(state.ch + 1));
    } catch { }
  }

  function playIconHtml() {
    if (state.loading) return '<span class="tts-spin"></span>';
    return state.playing
      ? '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M7 5l12 7-12 7z" fill="currentColor"/></svg>';
  }

  function syncAllPlayerUI() {
    const isThisBookSpeaking = state.active && isReaderShowingAudioBook();
    const topBtn = document.getElementById('btnTts');
    if (topBtn) topBtn.classList.toggle('on', isThisBookSpeaking);
    const mbBtn = document.getElementById('mbTts');
    if (mbBtn) mbBtn.classList.toggle('on', isThisBookSpeaking);

    document.documentElement.dataset.tts = (state.active && !state.pageOpen) ? '1' : '0';

    const pageEl = document.getElementById('ttsPlayerPage');
    const miniEl = document.getElementById('ttsMiniBar');
    const popEl = document.getElementById('ttsPop');

    if (!state.active || !state.bookSnap) {
      if (pageEl) pageEl.hidden = true;
      if (miniEl) miniEl.hidden = true;
      if (popEl) popEl.hidden = true;
      return;
    }

    if (pageEl) pageEl.hidden = !state.pageOpen;
    if (miniEl) miniEl.hidden = state.pageOpen;

    const snap = state.bookSnap;
    const covSrc = resolveCoverUrlForSnap(snap);
    const chName = currentChapterTitle();
    const sameAsBookTitle = chName.trim() === (snap.title || '').trim();
    const displaySubMeta = sameAsBookTitle
      ? (snap.author || `第 ${state.ch + 1} 节`)
      : chName;
    const rawUnitTxt = state.units[state.idx]?.text || '';
    const previewBodyTxt = (rawUnitTxt && rawUnitTxt.trim() === (snap.title || '').trim() && state.units[state.idx + 1]?.text)
      ? state.units[state.idx + 1].text
      : rawUnitTxt;
    const curUnitTxt = previewBodyTxt
      ? `「${previewBodyTxt}」`
      : (state.loading ? '正在极速连接超拟人男声…' : '');
    const iconMarkup = playIconHtml();
    const spdStr = effectiveSpeed().toFixed(1) + 'x';
    const voiceLabel = currentVoiceStyle().label;

    // 1. 同步全屏播放页
    const tpCov = document.getElementById('tpCoverBox');
    if (tpCov) {
      const wantKey = `${snap.id}|${covSrc}`;
      if (tpCov.dataset.covKey !== wantKey) {
        tpCov.dataset.covKey = wantKey;
        tpCov.innerHTML = covSrc
          ? `<img src="${covSrc}" alt=""/>`
          : `<span>${escHtml(snap.title).slice(0, 18)}</span>`;
      }
    }
    const tpTitle = document.getElementById('tpTitle');
    if (tpTitle) tpTitle.textContent = snap.title;
    const tpChap = document.getElementById('tpChapter');
    if (tpChap) tpChap.textContent = displaySubMeta;
    const tpExcerpt = document.getElementById('tpExcerpt');
    if (tpExcerpt) tpExcerpt.textContent = curUnitTxt;

    const mainPlay = document.getElementById('ttsPlayPause');
    if (mainPlay) {
      mainPlay.innerHTML = iconMarkup;
      mainPlay.setAttribute('aria-label', state.playing ? '暂停朗读' : '继续朗读');
    }
    const prevChBtn = document.getElementById('tpPrevCh');
    const nextChBtn = document.getElementById('tpNextCh');
    const totalCh = snap.spine?.length || 1;
    if (prevChBtn) prevChBtn.disabled = state.ch <= 0;
    if (nextChBtn) nextChBtn.disabled = state.ch >= totalCh - 1;

    const sBtnVal = document.getElementById('ttsSpeedBtnVal');
    if (sBtnVal) sBtnVal.textContent = spdStr;
    const vBtnVal = document.getElementById('ttsVoiceBtnVal');
    if (vBtnVal) vBtnVal.textContent = voiceLabel;

    // 2. 同步跨页面常驻悬浮迷你胶囊
    const mCov = document.getElementById('ttsMiniCover');
    if (mCov) {
      const wantKey = `${snap.id}|${covSrc}`;
      if (mCov.dataset.covKey !== wantKey) {
        mCov.dataset.covKey = wantKey;
        mCov.innerHTML = covSrc ? `<img src="${covSrc}" alt=""/>` : escHtml(snap.title).slice(0, 2);
      }
    }
    const mTitle = document.getElementById('ttsMiniTitle');
    if (mTitle) mTitle.textContent = snap.title;
    const mSub = document.getElementById('ttsMiniSub');
    if (mSub) {
      const timerSuffix = sleepState.mode === 'chap' ? ' · 播完本章停'
        : sleepState.mode === 'countdown' ? (' · ' + fmtRemain(sleepState.endAt - Date.now())) : '';
      const miniBase = sameAsBookTitle ? ( previewBodyTxt || displaySubMeta ) : chName;
      mSub.textContent = (state.loading ? '正在合成语音 · ' : '') + miniBase + timerSuffix;
    }
    const mPlay = document.getElementById('ttsMiniPlay');
    if (mPlay) {
      mPlay.innerHTML = iconMarkup;
      mPlay.setAttribute('aria-label', state.playing ? '暂停朗读' : '继续朗读');
    }

    syncPopoverUI();
    syncProgressUI();
  }

  /* ══════════════ 微软 Edge 神经网络男声 4 节点纯净音频高可用集群（严验 MP3 帧头，杜绝坏包） ══════════════ */
  const EDGE_CLOUD_NODES = [
    { host: 'innoai-edge-tts-text-to-speech.hf.space', prefix: '/gradio_api', ep: 'tts_interface' },
    { host: 'othmanbatman-edge-tts-text-to-speech.hf.space', prefix: '/gradio_api', ep: 'tts_interface' },
    { host: 'luongsosad-edge-tts.hf.space', prefix: '/gradio_api', ep: 'tts_interface' },
    { host: 'innoai-edge-tts-text-to-speech-api.hf.space', prefix: '/gradio_api', ep: 'tts_interface' },
  ];
  const edgeNodeCooldownUntil = new Map();
  let edgeNodeCursor = 0;

  async function callSingleEdgeNodeBlob(node, text, styleObj, signal) {
    const dataArgs = [text, prefs.apiCustomVoice || styleObj.edgeFull, styleObj.edgeRate ?? 0, styleObj.edgePitch ?? -2];
    const base = `https://${node.host}${node.prefix}/call/${node.ep}`;
    const r1 = await fetchWithTtsTimeout(base, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: dataArgs })
    }, 12000);
    if (!r1.ok) throw new Error(`Edge node ${node.host} HTTP ${r1.status}`);
    const j1 = await r1.json();
    if (!j1?.event_id) throw new Error(`Edge node ${node.host} missing event_id`);

    const sseAc = new AbortController();
    const onParent = () => { try { sseAc.abort(); } catch { } };
    signal?.addEventListener('abort', onParent, { once: true });
    const sseTimer = setTimeout(() => { try { sseAc.abort(); } catch { } }, 15000);
    let sse = '';
    try {
      const r2 = await fetch(`${base}/${j1.event_id}`, { signal: sseAc.signal });
      if (!r2.ok) throw new Error(`Edge node ${node.host} SSE HTTP ${r2.status}`);
      sse = await r2.text();
    } catch (err) {
      if (err?.name === 'AbortError' && !signal?.aborted) throw new Error(`Edge node ${node.host} SSE timeout`);
      throw err;
    } finally {
      clearTimeout(sseTimer);
      signal?.removeEventListener('abort', onParent);
    }
    let mp3Url = '';
    for (const line of sse.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const rawJson = line.slice(5).trim();
      if (!rawJson || rawJson === 'null') continue;
      let arr;
      try { arr = JSON.parse(rawJson); } catch { continue; }
      if (Array.isArray(arr)) {
        const hit = arr.find(x => x && typeof x === 'object' && (x.url || x.path));
        if (hit) {
          if (hit.url && /^https?:\/\//i.test(hit.url)) {
            mp3Url = hit.url;
          } else {
            const rel = hit.url || `${node.prefix}/file=${hit.path}`;
            mp3Url = rel.startsWith('http') ? rel : `https://${node.host}${rel.startsWith('/') ? '' : '/'}${rel}`;
          }
          break;
        }
      }
    }
    if (!mp3Url) throw new Error(`Edge node ${node.host} returned empty audio`);

    const dlAc = new AbortController();
    const onDlParent = () => { try { dlAc.abort(); } catch { } };
    signal?.addEventListener('abort', onDlParent, { once: true });
    const dlTimer = setTimeout(() => { try { dlAc.abort(); } catch { } }, 15000);
    let ab;
    try {
      const rAudio = await fetch(mp3Url, { signal: dlAc.signal });
      if (!rAudio.ok) throw new Error(`Edge MP3 HTTP ${rAudio.status}`);
      ab = await rAudio.arrayBuffer();
    } catch (err) {
      if (err?.name === 'AbortError' && !signal?.aborted) throw new Error(`Edge node ${node.host} MP3 download timeout`);
      throw err;
    } finally {
      clearTimeout(dlTimer);
      signal?.removeEventListener('abort', onDlParent);
    }
    const u8 = new Uint8Array(ab);
    if (!isValidAudioBytes(u8)) {
      throw new Error(`Edge node ${node.host} returned invalid non-MP3 payload`);
    }
    return new Blob([ab], { type: detectAudioMime(u8, 'audio/mpeg') });
  }

  async function requestMsEdgeCloudAudioBlob(text, styleObj, signal, isUrgent = false) {
    const now = Date.now();
    const healthy = EDGE_CLOUD_NODES.filter(n => (edgeNodeCooldownUntil.get(n.host) || 0) <= now);
    const pool = healthy.length ? healthy : EDGE_CLOUD_NODES;

    // 首句起播 / 拖动跳转时并发竞速前 2 个健康节点，谁先返回经过字节头校验的纯净 MP3 Blob 立刻开播！
    if (isUrgent && pool.length >= 2) {
      const pair = [pool[0], pool[1]];
      const branchCtrls = pair.map(() => new AbortController());
      const onParentAbort = () => branchCtrls.forEach(c => { try { c.abort(); } catch { } });
      signal?.addEventListener('abort', onParentAbort, { once: true });
      try {
        const winnerBlob = await Promise.any(pair.map((nd, idx) =>
          callSingleEdgeNodeBlob(nd, text, styleObj, branchCtrls[idx].signal).then(blob => {
            branchCtrls.forEach((c, j) => { if (j !== idx) { try { c.abort(); } catch { } } });
            return blob;
          }).catch(err => {
            if (err?.name !== 'AbortError') edgeNodeCooldownUntil.set(nd.host, Date.now() + 75000);
            throw err;
          })
        ));
        return winnerBlob;
      } catch {
        if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      } finally {
        signal?.removeEventListener('abort', onParentAbort);
      }
    }

    const startOffset = isUrgent ? 0 : (edgeNodeCursor++ % pool.length);
    let lastErr = null;
    for (let i = 0; i < pool.length; i++) {
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      const nd = pool[(startOffset + i) % pool.length];
      try {
        return await callSingleEdgeNodeBlob(nd, text, styleObj, signal);
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        lastErr = err;
        edgeNodeCooldownUntil.set(nd.host, Date.now() + 75000);
      }
    }
    throw lastErr || new Error('语音云节点繁忙，请轻点重试');
  }

  function resolveStreamConfig() {
    syncPrefsFromCloudIfNewer();
    if (prefs.offlineOnly) return null;
    const key = (prefs.apiKey || '').trim();
    if (!(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) && (!prefs.provider || prefs.provider === 'msedge')) {
      return { kind: 'lan-server', url: '/api/tts', key: '' };
    }
    if (prefs.provider === 'msedge' || !prefs.provider) {
      return { kind: 'msedge-cloud', key: '' };
    }
    if (prefs.provider === 'google' && key) {
      return { kind: 'google-gemini', key };
    }
    if (prefs.provider === 'gcloud' && key) {
      return { kind: 'google-cloud', key };
    }
    if (prefs.provider === 'azure' && key) {
      const reg = (prefs.azureRegion || 'eastasia').trim() || 'eastasia';
      return {
        kind: 'azure',
        url: `https://${reg}.tts.speech.microsoft.com/cognitiveservices/v1`,
        key
      };
    }
    if (prefs.provider === 'custom' && prefs.apiUrl && /^https?:\/\//i.test(prefs.apiUrl.trim())) {
      return {
        kind: /\/audio\/speech/i.test(prefs.apiUrl) ? 'openai' : 'custom-json',
        url: prefs.apiUrl.trim(),
        key,
        model: prefs.apiModel || 'tts-1'
      };
    }
    return { kind: 'msedge-cloud', key: '' };
  }

  function getCacheKeyFor(cfg, voiceKey, text) {
    return `${cfg.kind}|${cfg.url || ''}|${voiceKey}|${prefs.apiCustomVoice}|${text}`;
  }

  function fetchChunkBlobUrl(text, explicitVoiceKey = null, isUrgent = false) {
    const cfg = resolveStreamConfig();
    if (!cfg) return Promise.reject(new Error('no-stream-endpoint'));
    const vKey = explicitVoiceKey || prefs.voice;
    const styleObj = VOICE_STYLES.find(x => x.key === vKey) || VOICE_STYLES[0];
    const cacheKey = getCacheKeyFor(cfg, vKey, text);
    if (state.prefetchCache.has(cacheKey)) return state.prefetchCache.get(cacheKey);

    const ctrl = new AbortController();
    state.inflightControllers.add(ctrl);
    const sig = ctrl.signal;

    const p = (async () => {
      const cachedBlob = await idbGetAudioBlob(cacheKey);
      if (sig.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      if (cachedBlob && cachedBlob.size > 64) {
        state.inflightControllers.delete(ctrl);
        return registerBlobUrl(cacheKey, cachedBlob);
      }

      let freshBlob;
      if (cfg.kind === 'msedge-cloud') {
        freshBlob = await requestMsEdgeCloudAudioBlob(text, styleObj, sig, isUrgent);
      } else if (cfg.kind === 'google-gemini') {
        freshBlob = await requestGoogleGeminiAudioBlob(text, cfg.key, styleObj, sig);
      } else if (cfg.kind === 'google-cloud') {
        freshBlob = await requestGoogleCloudAudioBlob(text, pickNextGoogleKey(cfg.key, true), styleObj, sig);
      } else if (cfg.kind === 'azure') {
        const vName = prefs.apiCustomVoice || styleObj.azureVoice;
        const inner = styleObj.azureStyle
          ? `<mstts:express-as style="${styleObj.azureStyle}" styledegree="1.15"><prosody rate="-3%" pitch="-2%">${escXml(text)}</prosody></mstts:express-as>`
          : `<prosody rate="-2%" pitch="-2%">${escXml(text)}</prosody>`;
        const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="zh-CN"><voice name="${vName}">${inner}</voice></speak>`;
        const r = await fetchWithTtsTimeout(cfg.url, {
          method: 'POST',
          signal: sig,
          headers: {
            'Ocp-Apim-Subscription-Key': cfg.key,
            'Content-Type': 'application/ssml+xml',
            'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3'
          },
          body: ssml
        }, 16000);
        if (!r.ok) throw new Error('Microsoft Azure HTTP ' + r.status);
        freshBlob = await r.blob();
      } else if (cfg.kind === 'openai') {
        const headers = { 'Content-Type': 'application/json' };
        if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;
        const r = await fetchWithTtsTimeout(cfg.url, {
          method: 'POST',
          signal: sig,
          headers,
          body: JSON.stringify({
            model: cfg.model || 'tts-1',
            input: text,
            voice: prefs.apiCustomVoice || styleObj.azureVoice,
            response_format: 'mp3',
            speed: 1.0
          })
        }, 16000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        freshBlob = await r.blob();
      } else {
        const headers = { 'Content-Type': 'application/json' };
        if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;
        const r = await fetchWithTtsTimeout(cfg.url, {
          method: 'POST',
          signal: sig,
          headers,
          body: JSON.stringify({ text, voice: vKey, speed: 1.0 })
        }, 16000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        freshBlob = await r.blob();
      }

      state.inflightControllers.delete(ctrl);
      if (sig.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      idbPutAudioBlob(cacheKey, freshBlob).catch(() => {});
      return registerBlobUrl(cacheKey, freshBlob);
    })().catch(err => {
      state.inflightControllers.delete(ctrl);
      state.prefetchCache.delete(cacheKey);
      throw err;
    });

    state.prefetchCache.set(cacheKey, p);
    return p;
  }

  // 多路节点并行超前预取：前台预取 5 段（~2.5 分钟音频），切后台瞬间扩容至 7 段（~4 分钟音频），确保跨应用零断流！
  function prefetchAhead(aheadCount = 5) {
    if (state.mode !== 'stream') return;
    const n = document.hidden ? Math.max(aheadCount, 7) : aheadCount;
    for (let k = 1; k <= n; k++) {
      const nextUnit = state.units[state.idx + k];
      if (nextUnit) fetchChunkBlobUrl(nextUnit.text, null, false).catch(() => {});
    }
  }

  // 隐私保护：静默阅读与翻页滚动期间绝不向外部第三方语音节点预发任何正文句子，仅在用户主动开启听书后按需请求
  let prewarmOpenerTimer = null;
  function schedulePrewarmVisibleOpener() {
    clearTimeout(prewarmOpenerTimer);
  }

  function isNeuralAppleVoice(v) {
    if (!v) return false;
    const sig = `${v.name || ''} ${v.voiceURI || ''}`;
    return /李牧|Li-Mu|Limu|siri|Enhanced|Premium|Natural|优化|增强|高音质/i.test(sig);
  }

  function hasWebKitExposedMaleNeuralVoice() {
    refreshSystemVoices();
    const voices = state.cachedVoices.length ? state.cachedVoices : (typeof speechSynthesis !== 'undefined' ? (speechSynthesis.getVoices() || []) : []);
    return voices.some(v => {
      const sig = `${v.name || ''} ${v.voiceURI || ''}`;
      return (/^(zh|cmn)/i.test(v.lang || '') || /zh[-_]CN/i.test(sig)) &&
             !/婷婷|Tingting|Ting-Ting|美佳|Meijia|善怡|Sin-ji|晓晓|Xiaoxiao|Xiaoyi|Huihui|Yaoyao|siri_female|Female|女/i.test(sig) &&
             isNeuralAppleVoice(v);
    });
  }

  function pickMaleVoiceForStyle(styleObj) {
    const offlineRequired = !!prefs.offlineOnly;
    const styleKey = (styleObj && styleObj.key) || 'default';
    const cacheKey = `${styleKey}|${offlineRequired ? 'offline' : 'any'}`;
    refreshSystemVoices();
    if (state.resolvedVoiceCache.has(cacheKey)) {
      const hit = state.resolvedVoiceCache.get(cacheKey);
      if (!offlineRequired || (hit && hit.localService === true)) {
        return hit;
      }
      state.resolvedVoiceCache.delete(cacheKey);
    }
    const rawVoices = state.cachedVoices.length ? state.cachedVoices : (typeof speechSynthesis !== 'undefined' ? (speechSynthesis.getVoices() || []) : []);
    // 开启「仅用本机离线语音」时，严格剔除一切 localService !== true 的远程在线音色，确保正文绝不流向系统远程语音服务
    const voices = offlineRequired ? rawVoices.filter(v => v && v.localService === true) : rawVoices;
    if (!voices.length) return null;
    const zh = voices.filter(v => /^(zh|cmn)/i.test(v.lang || '') || /zh[-_]CN|李牧|Li-Mu/i.test(`${v.name || ''} ${v.voiceURI || ''}`));
    if (!zh.length) {
      const fallback = voices[0] || null;
      if (fallback) state.resolvedVoiceCache.set(cacheKey, fallback);
      return fallback;
    }

    const femalePat = /婷婷|Tingting|Ting-Ting|美佳|Meijia|Mei-Jia|善怡|Sin-ji|Sinji|晓晓|Xiaoxiao|Xiaoyi|Huihui|Yaoyao|Flo|Grandma|Sandy|Shelley|siri_female|Female|女/i;
    const malePool = zh.filter(v => !femalePat.test(`${v.name || ''} ${v.voiceURI || ''}`));
    const pool = malePool.length ? malePool : zh;
    const rankPat = styleObj && styleObj.rank instanceof RegExp ? styleObj.rank : null;

    const scoreVoice = v => {
      const sig = `${v.name || ''} ${v.voiceURI || ''}`;
      let sc = 0;
      if (/zh[-_]?CN|cmn[-_]?Hans/i.test(v.lang || '')) sc += 25;
      if (/李牧|Li-Mu|Limu|siri_Li-mu|siri_male/i.test(sig)) sc += 120;
      if (/Enhanced|Premium|Natural|优化|增强|高音质/i.test(sig)) sc += 95;
      if (/compact/i.test(v.voiceURI || '') && !/Enhanced|Premium|优化|增强/i.test(sig)) sc -= 20;
      if (rankPat && rankPat.test(sig)) sc += 35;
      return sc;
    };

    const sorted = [...pool].sort((a, b) => scoreVoice(b) - scoreVoice(a));
    const picked = sorted[0] || pool[0] || null;
    if (picked) state.resolvedVoiceCache.set(cacheKey, picked);
    return picked;
  }

  function ensureWsProgressTicker(on) {
    clearInterval(state.wsProgressTimer);
    state.wsProgressTimer = null;
    if (on) {
      state.wsProgressTimer = setInterval(syncProgressUI, 250);
    }
  }

  function fillWebSpeechQueue(session) {
    if (!state.active || session !== state.session || !state.playing) return;
    if (typeof speechSynthesis === 'undefined') {
      toast('当前浏览器不支持语音朗读');
      stopTTS();
      return;
    }

    if (state.idx >= state.units.length) {
      advanceChapter(session);
      return;
    }

    const styleObj = currentVoiceStyle();
    const chosenVoice = pickMaleVoiceForStyle(styleObj);
    if (prefs.offlineOnly && (!chosenVoice || chosenVoice.localService !== true)) {
      toast('当前设备未检测到可用的本机离线语音包，已阻止外发朗读', 3200);
      stopTTS();
      return;
    }
    const targetPitch = isNeuralAppleVoice(chosenVoice) ? (styleObj.neuralPitch || 1.0) : styleObj.pitch;
    const spd = effectiveSpeed();
    const maxTarget = sleepState.pendingFinishUnit ? state.idx : Math.min(state.units.length - 1, state.idx + 2);

    while (state.wsQueuedUpTo < maxTarget) {
      const uIdx = ++state.wsQueuedUpTo;
      const unit = state.units[uIdx];
      if (!unit) break;

      const ut = new SpeechSynthesisUtterance(unit.text);
      try { if (chosenVoice) ut.voice = chosenVoice; } catch { }
      ut.lang = chosenVoice?.lang || 'zh-CN';
      ut.rate = Math.max(0.68, Math.min(1.85, spd * styleObj.rateMul));
      ut.pitch = targetPitch;

      ut.onstart = () => {
        if (!state.active || session !== state.session) return;
        state.idx = uIdx;
        state.wsUnitStartedAt = Date.now();
        state.loading = false;
        state.playing = true;
        highlightParagraph(unit.paraEl);
        syncAllPlayerUI();
        updateMediaSession();
        fillWebSpeechQueue(session);
      };

      ut.onend = () => {
        if (!state.active || session !== state.session || !state.playing) return;
        if (sleepState.pendingFinishUnit) {
          clearSleepTimer();
          toast('定时已到，已播完当前句自动关闭', 2800);
          stopTTS();
          return;
        }
        if (uIdx >= state.units.length - 1) {
          advanceChapter(session);
        } else {
          state.idx = uIdx + 1;
          fillWebSpeechQueue(session);
        }
      };

      ut.onerror = ev => {
        const errType = String(ev?.error || '');
        if (errType === 'interrupted' || errType === 'canceled') return;
        if (!state.active || session !== state.session || !state.playing) return;
        if (errType === 'not-allowed' || errType === 'synthesis-unavailable' || errType === 'audio-busy') {
          state.playing = false;
          state.loading = false;
          ensureWsProgressTicker(false);
          syncAllPlayerUI();
          return;
        }
        if (uIdx >= state.units.length - 1) {
          state.playing = false;
          state.loading = false;
          ensureWsProgressTicker(false);
          syncAllPlayerUI();
        }
      };

      speechSynthesis.speak(ut);
    }
  }

  function startWebSpeechPipeline(session) {
    if (!state.active || session !== state.session) return;
    if (typeof speechSynthesis === 'undefined') {
      toast('当前浏览器不支持语音朗读');
      stopTTS();
      return;
    }
    state.mode = 'webspeech';
    const unit = state.units[state.idx];
    if (!unit) {
      advanceChapter(session);
      return;
    }
    highlightParagraph(unit.paraEl);
    state.wsQueuedUpTo = state.idx - 1;
    state.wsUnitStartedAt = Date.now();
    state.playing = true;
    state.loading = false;
    ensureWsProgressTicker(true);
    syncAllPlayerUI();
    updateMediaSession();

    const wasBusy = speechSynthesis.speaking || speechSynthesis.pending;
    if (wasBusy) {
      try { speechSynthesis.cancel(); } catch { }
      setTimeout(() => {
        if (state.active && session === state.session && state.playing) {
          fillWebSpeechQueue(session);
        }
      }, 35);
    } else {
      fillWebSpeechQueue(session);
    }
  }

  async function playCloudPackChapter(session, startParaIdx = 0) {
    if (typeof window.loadCloudChapterAudio !== 'function' || !state.bookSnap) return false;
    state.loading = true;
    syncAllPlayerUI();
    const pack = await window.loadCloudChapterAudio(state.bookSnap.id, state.ch).catch(() => null);
    if (!pack || !pack.audioUrl || session !== state.session || !state.active) return false;

    state.mode = 'cloud-pack';
    ensureWsProgressTicker(false);
    state.packCues = pack.cues || [];
    const { paras } = await loadUnitsForChapter(state.bookSnap.id, state.ch);
    if (session !== state.session || !state.active || !state.bookSnap) return false;
    state.packParas = paras;

    let seekTime = 0;
    if (startParaIdx > 0 && state.packCues.length) {
      const hit = state.packCues.find(c => c.p >= startParaIdx);
      if (hit) seekTime = hit.t || 0;
    }

    audio.dataset.ttsSession = String(session);
    audio.src = pack.audioUrl;
    audio.playbackRate = effectiveSpeed();
    audio.currentTime = seekTime;
    try {
      await audio.play();
    } catch {
      if (session === state.session) state.loading = false;
      return false;
    }
    if (session !== state.session || !state.active) {
      try { audio.pause(); } catch { }
      return false;
    }
    state.loading = false;
    state.playing = true;
    syncAllPlayerUI();
    updateMediaSession();
    return true;
  }

  audio.addEventListener('loadedmetadata', () => {
    if (!state.active) return;
    if (state.mode === 'stream' && Number.isFinite(audio.duration) && audio.duration > 0.15) {
      const curUnit = state.units[state.idx];
      if (curUnit) {
        curUnit.realDur = audio.duration;
        const cps = (curUnit.text?.length || 0) / audio.duration;
        if (cps >= 2.2 && cps <= 8.5) {
          state.charsPerSec = state.charsPerSec * 0.72 + cps * 0.28;
        }
      }
    }
    syncProgressUI();
  });

  audio.addEventListener('timeupdate', () => {
    if (!state.active) return;
    syncProgressUI();
    if (state.mode === 'cloud-pack' && state.packCues.length) {
      const t = audio.currentTime;
      let curP = state.packCues[0]?.p ?? 0;
      for (const c of state.packCues) {
        if (c.t <= t + 0.12) curP = c.p;
        else break;
      }
      const found = state.packParas.find(x => x.pIdx === curP) || state.packParas[0];
      if (found?.el) highlightParagraph(found.el);
    }
  });

  audio.addEventListener('error', () => {
    if (!state.active || !state.playing || state.mode !== 'stream') return;
    if (audio.dataset.ttsSession && Number(audio.dataset.ttsSession) !== state.session) return;
    const session = state.session;
    state.consecutiveStreamErrs = (state.consecutiveStreamErrs || 0) + 1;
    if (state.consecutiveStreamErrs <= 3) {
      if (state.idx + 1 < state.units.length) {
        state.idx++;
        playCurrentStreamUnit(session, 0);
      } else {
        advanceChapter(session);
      }
      return;
    }
    state.playing = false;
    state.loading = false;
    syncBgKeepAlive(false);
    syncAllPlayerUI();
  });

  audio.addEventListener('ended', () => {
    if (!state.active || !state.playing) return;
    if (audio.dataset.ttsSession && Number(audio.dataset.ttsSession) !== state.session) return;
    if (sleepState.pendingFinishUnit) {
      clearSleepTimer();
      toast('定时已到，已播完当前句自动关闭', 2800);
      stopTTS();
      return;
    }
    const session = state.session;
    if (state.mode === 'cloud-pack') {
      advanceChapter(session);
      return;
    }
    if (state.mode === 'stream') {
      state.idx++;
      const nextUnit = state.units[state.idx];
      const cfg = nextUnit ? resolveStreamConfig() : null;
      const readyUrl = (nextUnit && cfg) ? state.readyUrlMap.get(getCacheKeyFor(cfg, prefs.voice, nextUnit.text)) : '';
      // iOS 后台关键机制：在 ended 同步事件栈内 0ms 直接无缝切入已预取的本地 Blob，不经过任何异步微任务，防止后台挂起！
      if (readyUrl) {
        highlightParagraph(nextUnit.paraEl);
        audio.dataset.ttsSession = String(session);
        audio.src = readyUrl;
        audio.playbackRate = effectiveSpeed();
        const playRes = audio.play();
        state.loading = false;
        state.playing = true;
        state.consecutiveStreamErrs = 0;
        syncBgKeepAlive(true);
        syncAllPlayerUI();
        updateMediaSession();
        if (!sleepState.pendingFinishUnit) prefetchAhead();
        if (playRes && typeof playRes.catch === 'function') {
          playRes.catch(() => playCurrentStreamUnit(session, 0));
        }
        return;
      }
      playCurrentStreamUnit(session, 0);
    }
  });

  async function playCurrentStreamUnit(session, startOffsetSec = 0) {
    if (!state.active || session !== state.session) return;
    ensureWsProgressTicker(false);
    const unit = state.units[state.idx];
    if (!unit) {
      await advanceChapter(session);
      return;
    }
    highlightParagraph(unit.paraEl);
    state.loading = true;
    syncAllPlayerUI();

    const cfg = resolveStreamConfig();
    if (!sleepState.pendingFinishUnit && cfg?.kind !== 'google-gemini') prefetchAhead();

    try {
      const blobUrl = await fetchChunkBlobUrl(unit.text, null, true);
      if (!state.active || session !== state.session) return;
      audio.dataset.ttsSession = String(session);
      audio.src = blobUrl;
      audio.playbackRate = effectiveSpeed();
      if (startOffsetSec > 0.15) {
        await new Promise(resolve => {
          if (audio.readyState >= 1) return resolve();
          const done = () => {
            audio.removeEventListener('loadedmetadata', done);
            audio.removeEventListener('error', done);
            resolve();
          };
          audio.addEventListener('loadedmetadata', done, { once: true });
          audio.addEventListener('error', done, { once: true });
          setTimeout(done, 1200);
        });
        if (!state.active || session !== state.session) return;
        if (Number.isFinite(audio.duration) && audio.duration > 0.25) {
          audio.currentTime = Math.min(startOffsetSec, Math.max(0, audio.duration - 0.2));
        }
      }
      await audio.play();
      audioUnlocked = true;
      state.consecutiveStreamErrs = 0;
      state.loading = false;
      state.playing = true;
      syncBgKeepAlive(true);
      syncAllPlayerUI();
      updateMediaSession();
      if (!sleepState.pendingFinishUnit) prefetchAhead();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (!state.active || session !== state.session) return;
      const errMsg = String(err?.message || '');
      const isAutoplayGate = err?.name === 'NotAllowedError' || /didn't interact|not allowed/i.test(errMsg);
      if (isAutoplayGate) {
        state.playing = false;
        state.loading = false;
        syncAllPlayerUI();
        return;
      }
      // 偶发单句解码异常（如 NotSupportedError / 特殊外文符号合成空包）时，自动清掉该句缓存并无感跳读下一句，绝不弹窗断播！
      if (cfg) state.prefetchCache.delete(getCacheKeyFor(cfg, prefs.voice, unit.text));
      state.consecutiveStreamErrs = (state.consecutiveStreamErrs || 0) + 1;
      if (state.consecutiveStreamErrs <= 3) {
        if (state.idx + 1 < state.units.length) {
          state.idx++;
          playCurrentStreamUnit(session, 0);
        } else {
          advanceChapter(session);
        }
        return;
      }
      toast(humanizeTtsError(errMsg), 3600);
      state.playing = false;
      state.loading = false;
      syncAllPlayerUI();
    }
  }

  async function advanceChapter(session, emptySkipDepth = 0) {
    if (!state.bookSnap || !Array.isArray(state.bookSnap.spine)) { stopTTS(); return; }
    if (sleepState.mode === 'chap') {
      clearSleepTimer();
      toast('已按定时播完本章，自动关闭听书', 2800);
      stopTTS();
      return;
    }
    const nextCh = state.ch + 1;
    if (nextCh >= state.bookSnap.spine.length || emptySkipDepth > 30) {
      toast(emptySkipDepth > 30 ? '后续章节无可朗读文字' : '已朗读至全书末尾');
      stopTTS();
      return;
    }
    const prevCh = state.ch;
    const wasViewingPrev = isReaderShowingAudioBook() && typeof currentChapter === 'function' && currentChapter() === prevCh;
    // 若当前阅读页正好开着这本书，顺滑追加下一章（不强行跳走用户已主动翻阅的其他位置）
    if (isReaderShowingAudioBook() && typeof artOf === 'function' && !artOf(nextCh)) {
      if (typeof appendNext === 'function') await appendNext().catch(() => {});
      if (wasViewingPrev && isReaderShowingAudioBook() && typeof artOf === 'function' && !artOf(nextCh) && typeof goto === 'function') {
        await goto(nextCh, 0).catch(() => {});
      }
    }
    if (!state.active || session !== state.session || !state.bookSnap) return;

    const { units, paras } = await loadUnitsForChapter(state.bookSnap.id, nextCh);
    if (!state.active || session !== state.session || !state.bookSnap) return;
    state.ch = nextCh;
    state.units = units;
    state.packParas = paras;
    state.idx = 0;
    if (!units.length) {
      await advanceChapter(session, emptySkipDepth + 1);
      return;
    }
    graduatedSplitAt(state.units, 0);
    if (state.mode === 'cloud-pack') {
      const ok = await playCloudPackChapter(session, 0);
      if (!ok && state.active && session === state.session) startWebSpeechPipeline(session);
    } else if (state.mode === 'stream') {
      playCurrentStreamUnit(session, 0);
    } else {
      startWebSpeechPipeline(session);
    }
  }

  async function startTTSFromElement(targetParaEl = null, forceBasicFallback = false, openFullPage = true) {
    if (typeof book === 'undefined' || !book || H.dataset.view !== 'reader') return;
    const isStandalone = typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE;
    const hasCloudPack = isStandalone && typeof window.hasCloudBookAudio === 'function' && window.hasCloudBookAudio(book.id);
    const streamCfg = resolveStreamConfig();

    if (!prefs.offlineOnly && isStandalone && !hasCloudPack && !streamCfg && !forceBasicFallback && !hasWebKitExposedMaleNeuralVoice()) {
      openTtsEngineModal({ fromReadButton: true, targetParaEl });
      return;
    }

    abortInflightFetches();
    const session = ++state.session;
    state.consecutiveStreamErrs = 0;
    try { audio.pause(); } catch { }
    if (typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { }
    }
    state.bookSnap = snapshotBookMeta(book);
    state.active = true;
    state.playing = true;
    state.loading = true;
    state.pageOpen = !!openFullPage;

    let ch = typeof currentChapter === 'function' ? (currentChapter() || 0) : 0;
    if (targetParaEl) {
      const art = targetParaEl.closest('article.chap');
      if (art) ch = +art.dataset.ch;
    }
    state.ch = ch;
    const { units, paras } = await loadUnitsForChapter(state.bookSnap.id, ch);
    if (!state.active || session !== state.session || !state.bookSnap) return;
    if (!units.length) {
      state.active = false;
      state.pageOpen = false;
      toast('当前章节没有可朗读的文字');
      syncAllPlayerUI();
      return;
    }
    state.units = units;
    state.packParas = paras;

    if (targetParaEl) {
      const idx = units.findIndex(u => u.paraEl === targetParaEl);
      state.idx = idx >= 0 ? idx : 0;
    } else {
      state.idx = findFirstVisibleUnitIndex(units);
    }
    graduatedSplitAt(state.units, state.idx);
    syncAllPlayerUI();

    if (hasCloudPack) {
      const startPIdx = state.units[state.idx]?.paraIdx || 0;
      const ok = await playCloudPackChapter(session, startPIdx);
      if (ok) return;
    }

    if (streamCfg) {
      state.mode = 'stream';
      await playCurrentStreamUnit(session, 0);
      return;
    }

    state.mode = 'webspeech';
    startWebSpeechPipeline(session);
  }

  function pauseTTS() {
    if (!state.active) return;
    triggerHaptic(15);
    state.session++;
    abortInflightFetches();
    ensureWsProgressTicker(false);
    if (sleepState.pendingFinishUnit) {
      sleepState.pendingFinishUnit = false;
      clearTimeout(sleepState.hardStopTimer);
      sleepState.hardStopTimer = null;
    }
    state.playing = false;
    state.loading = false;
    syncBgKeepAlive(false);
    if (state.mode === 'webspeech' && typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { }
    } else {
      audio.pause();
    }
    syncAllPlayerUI();
    updateMediaSession();
  }

  function applyOfflineModeLiveSwitch(offlineOn) {
    state.resolvedVoiceCache.clear();
    syncPopoverUI();
    if (offlineOn) {
      abortInflightFetches();
      try { if (liveConn.ws) { liveConn.ws.close(); liveConn.ws = null; } } catch { }
    }
    if (!state.active || state.mode === 'cloud-pack') return;
    const wasPlaying = state.playing;
    const session = ++state.session;
    ensureWsProgressTicker(false);
    try { audio.pause(); audio.removeAttribute('src'); } catch { }
    if (typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { }
    }
    const cfg = resolveStreamConfig();
    state.mode = (!offlineOn && cfg) ? 'stream' : 'webspeech';
    if (!wasPlaying) {
      state.loading = false;
      syncAllPlayerUI();
      return;
    }
    if (state.mode === 'stream') {
      playCurrentStreamUnit(session, 0);
    } else {
      startWebSpeechPipeline(session);
    }
  }

  function resumeTTS() {
    if (!state.active) return startTTSFromElement(null, false, true);
    triggerHaptic(15);
    const session = ++state.session;
    state.playing = true;
    syncBgKeepAlive(true);
    if (state.mode === 'cloud-pack' && audio.src) {
      audio.play().catch(() => {});
      syncAllPlayerUI();
      updateMediaSession();
      return;
    }
    if (state.mode === 'stream') {
      if (audio.src && audio.paused && audio.currentTime > 0 && !audio.ended) {
        audio.playbackRate = effectiveSpeed();
        audio.play().catch(() => playCurrentStreamUnit(session, 0));
        syncAllPlayerUI();
        updateMediaSession();
      } else {
        playCurrentStreamUnit(session, 0);
      }
      return;
    }
    startWebSpeechPipeline(session);
  }

  function stopTTS() {
    state.session++;
    clearTimeout(state.voiceSwitchTimer);
    clearSleepTimer();
    ensureWsProgressTicker(false);
    state.active = false;
    state.playing = false;
    state.loading = false;
    state.pageOpen = false;
    state.popOpen = false;
    state.scrubbingProg = false;
    state.bookSnap = null;
    state.wsQueuedUpTo = -1;
    syncBgKeepAlive(false);
    try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch { }
    if (typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { }
    }
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = 'none';
        navigator.mediaSession.metadata = null;
      } catch { }
    }
    highlightParagraph(null);
    clearPrefetchBlobs();
    syncAllPlayerUI();
  }

  function applyVoiceSelection(targetKey, immediate = true) {
    triggerHaptic(15);
    const nextStyle = VOICE_STYLES.find(x => x.key === targetKey) || VOICE_STYLES[0];
    prefs.voice = nextStyle.key;
    savePrefs(false);
    clearTimeout(state.voiceSwitchTimer);
    abortInflightFetches();

    if (state.active && state.playing) {
      try { audio.pause(); } catch { }
      state.loading = (state.mode === 'stream' || state.mode === 'cloud-pack');
    }
    syncAllPlayerUI();

    const triggerPlayback = () => {
      if (!state.active || !state.playing) return;
      const session = ++state.session;
      if (state.mode === 'cloud-pack') {
        state.mode = 'stream';
      }
      if (state.mode === 'stream') {
        const cfg = resolveStreamConfig();
        const curUnit = state.units[state.idx];
        if (cfg && curUnit && !state.prefetchCache.has(getCacheKeyFor(cfg, prefs.voice, curUnit.text))) {
          graduatedSplitAt(state.units, state.idx);
        }
        playCurrentStreamUnit(session, 0);
      } else if (state.mode === 'webspeech') {
        startWebSpeechPipeline(session);
      }
    };

    if (immediate) {
      toast('已切换嗓音：' + nextStyle.label, 1200);
      triggerPlayback();
    } else {
      state.voiceSwitchTimer = setTimeout(() => {
        toast('已切换嗓音：' + currentVoiceStyle().label, 1200);
        triggerPlayback();
      }, 160);
    }
  }

  function applySpeed(val, commit = false) {
    const prevSpd = effectiveSpeed();
    const nextSpd = clampSpeed(val);
    const bid = activeBookId();

    if (bid && prefs.bookOnlyMap?.[bid]) {
      prefs.bookSpeeds[bid] = nextSpd;
    } else {
      prefs.speed = nextSpd;
    }

    if (Math.abs(nextSpd - prevSpd) >= 0.05) {
      triggerHaptic(22);
    }

    syncAllPlayerUI();
    if (state.mode === 'cloud-pack' || state.mode === 'stream') {
      audio.playbackRate = nextSpd;
    }
    if (commit) {
      savePrefs(false);
      if (state.playing && state.mode === 'webspeech') {
        startWebSpeechPipeline(++state.session);
      }
    }
  }

  function toggleBookOnlySpeed(checked) {
    triggerHaptic(15);
    const bid = activeBookId();
    if (!bid) return;
    if (checked) {
      prefs.bookOnlyMap[bid] = true;
      if (prefs.bookSpeeds[bid] === undefined) {
        prefs.bookSpeeds[bid] = clampSpeed(prefs.speed);
      }
    } else {
      delete prefs.bookOnlyMap[bid];
    }
    savePrefs(false);
    const spd = effectiveSpeed();
    if (state.mode === 'cloud-pack' || state.mode === 'stream') {
      audio.playbackRate = spd;
    } else if (state.playing && state.mode === 'webspeech') {
      startWebSpeechPipeline(++state.session);
    }
    syncAllPlayerUI();
  }

  function openTtsEngineModal({ fromReadButton = false, targetParaEl = null } = {}) {
    if (typeof modal !== 'function') return;
    closeTtsPop();
    syncPrefsFromCloudIfNewer();
    const curProvider = VALID_PROVIDERS.includes(prefs.provider) ? prefs.provider : 'msedge';

    modal('语音服务与男声引擎', `
      <div style="font-size:.9em;line-height:1.68">
        <p style="margin:0 0 .65em">
          默认内置<b>微软 Edge 神经网络磁性男声多节点集群</b>（免密钥、无免费额度限制，开箱畅听云健/云扬/云希男声）；也支持自备官方云密钥。
        </p>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em">
          <label>语音引擎</label>
          <select id="ttsCfgProv" class="inp">
            <option value="msedge" ${curProvider === 'msedge' ? 'selected' : ''}>微软 Edge · 云健/云扬神经网络男声（默认 · 免密钥无限畅听）</option>
            <option value="azure" ${curProvider === 'azure' ? 'selected' : ''}>Microsoft Azure 官方云专线（香港节点自备密钥）</option>
            <option value="google" ${curProvider === 'google' ? 'selected' : ''}>Google Gemini 3.8 语音（自备密钥）</option>
            <option value="gcloud" ${curProvider === 'gcloud' ? 'selected' : ''}>Google Cloud · Chirp3-HD 高清男声</option>
            <option value="custom" ${curProvider === 'custom' ? 'selected' : ''}>自定义兼容接口</option>
          </select>
        </div>
        <div id="ttsKeyRow" class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em" ${curProvider === 'msedge' ? 'hidden' : ''}>
          <label id="ttsKeyLbl">API 密钥</label>
          <input id="ttsCfgKey" class="inp" type="password" placeholder="粘贴 API 密钥…" value="${escHtml(prefs.apiKey || '')}"/>
        </div>
        <div id="ttsAzureRow" class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em" ${curProvider === 'azure' ? '' : 'hidden'}>
          <label>区域代码</label>
          <input id="ttsCfgReg" class="inp" placeholder="eastasia（香港）" value="${escHtml(prefs.azureRegion || 'eastasia')}"/>
        </div>
        <div id="ttsCustomRows" ${curProvider === 'custom' ? '' : 'hidden'}>
          <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.45em">
            <label>接口地址</label>
            <input id="ttsCfgUrl" class="inp" placeholder="https://.../v1/audio/speech" value="${escHtml(prefs.apiUrl || '')}"/>
          </div>
          <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.45em">
            <label>模型名</label>
            <input id="ttsCfgModel" class="inp" placeholder="tts-1" value="${escHtml(prefs.apiModel || '')}"/>
          </div>
        </div>
        <p class="muted" id="ttsProvHint" style="font-size:.82em;margin:.3em 0 .65em"></p>
        <label style="display:flex;align-items:center;gap:.45em;font-size:.85em;margin:0 0 .85em;cursor:pointer">
          <input type="checkbox" id="ttsCfgOfflineOnly" ${prefs.offlineOnly ? 'checked' : ''}/>
          <span><b>仅用本机离线语音（正文绝不外发）</b> · 适合阅读私密书稿</span>
        </label>
        <div style="display:flex;justify-content:flex-end;gap:.5em;flex-wrap:wrap">
          ${fromReadButton ? `<button type="button" class="btn tiny ghost" id="ttsUseBasicOnce">暂用系统基础音</button>` : `<button type="button" class="btn tiny ghost" id="ttsCfgClear">恢复默认免密引擎</button>`}
          <button type="button" class="btn tiny" id="ttsCfgSave">${fromReadButton ? '保存并立即朗读' : '保存生效'}</button>
        </div>
      </div>
    `);

    const provSel = document.getElementById('ttsCfgProv');
    const syncRows = () => {
      const p = provSel.value;
      document.getElementById('ttsKeyRow').hidden = p === 'msedge';
      document.getElementById('ttsAzureRow').hidden = p !== 'azure';
      document.getElementById('ttsCustomRows').hidden = p !== 'custom';
      const keyInp = document.getElementById('ttsCfgKey');
      const hint = document.getElementById('ttsProvHint');
      if (p === 'msedge') {
        hint.textContent = '免密钥内置「云健 / 云扬 / 云希」神经网络男声。提示：在线朗读时会将当前朗读句通过 HTTPS 发往公共 Edge-TTS 合成节点（*.hf.space）换取音频；静默阅读不发送任何文字，阅读私密书稿可勾选下方「仅用本机离线语音」。';
      } else if (p === 'google') {
        keyInp.placeholder = '粘贴 Google API 密钥…';
        hint.innerHTML = '已自动优先调用 <code>gemini-3.8-flash-lite-tts</code> 高速语音模型；若遇免费配额受限，推荐切回上方「微软 Edge 免密钥无限畅听」。';
      } else if (p === 'azure') {
        keyInp.placeholder = '粘贴微软 Azure Speech 资源密钥…';
        hint.textContent = '微软 Azure 语音服务免费层（F0）每月赠送 50 万字神经网络额度，区域填 eastasia（香港）国内直连首字仅约 0.18 秒。';
      } else if (p === 'gcloud') {
        keyInp.placeholder = '粘贴已启用 Cloud Text-to-Speech 的 AIza 密钥…';
        hint.innerHTML = '适合已在 Google Cloud Console 启用 <code>Cloud Text-to-Speech API</code> 的账号，内置 Chirp3-HD 与 WaveNet 男声。';
      } else {
        keyInp.placeholder = 'API 密钥（免密接口可留空）';
        hint.textContent = '支持任意兼容 OpenAI /v1/audio/speech 的语音接口或自建边缘转发服务。';
      }
    };
    provSel.onchange = syncRows;
    syncRows();

    const basicBtn = document.getElementById('ttsUseBasicOnce');
    if (basicBtn) basicBtn.onclick = () => {
      closeModal();
      startTTSFromElement(targetParaEl, true, true);
    };

    const clrBtn = document.getElementById('ttsCfgClear');
    if (clrBtn) clrBtn.onclick = () => {
      prefs.provider = 'msedge';
      savePrefs(true);
      clearPrefetchBlobs();
      closeModal();
      toast('已恢复默认微软 Edge 免密无限畅听男声');
    };

    document.getElementById('ttsCfgSave').onclick = () => {
      prefs.offlineOnly = !!document.getElementById('ttsCfgOfflineOnly')?.checked;
      prefs.provider = provSel.value;
      if (prefs.provider !== 'msedge') {
        prefs.apiKey = document.getElementById('ttsCfgKey').value.trim();
      }
      prefs.azureRegion = (document.getElementById('ttsCfgReg')?.value || 'eastasia').trim() || 'eastasia';
      if (prefs.provider === 'custom') {
        prefs.apiUrl = (document.getElementById('ttsCfgUrl')?.value || '').trim();
        prefs.apiModel = (document.getElementById('ttsCfgModel')?.value || '').trim();
      }
      if (!prefs.offlineOnly && !['msedge', 'custom'].includes(prefs.provider) && !prefs.apiKey) {
        toast('请先粘贴 API 密钥，或选择默认免密引擎');
        return;
      }
      liveConn.badModels.clear();
      liveConn.noThinkingCfgModels.clear();
      savePrefs(!prefs.offlineOnly);
      clearPrefetchBlobs();
      closeModal();
      toast(prefs.offlineOnly ? '已开启纯本机离线语音（正文不外发）' : '已切换语音服务并生效');
      if (fromReadButton) {
        startTTSFromElement(targetParaEl, prefs.offlineOnly, true);
      } else if (state.active && state.playing) {
        applyOfflineModeLiveSwitch(prefs.offlineOnly);
      } else if (!prefs.offlineOnly) {
        prewarmGeminiSocket();
      }
    };
  }

  window.openTtsEngineModal = () => openTtsEngineModal({ fromReadButton: false });

  function initTTS() {
    const topBtn = document.getElementById('btnTts');
    if (!isMobileTtsEnv()) {
      if (topBtn) topBtn.hidden = true;
      return;
    }

    // 主动检查并拉取最新 Service Worker，确保手机主屏幕 PWA 第一时间生效新版代码
    try {
      navigator.serviceWorker?.getRegistration?.().then(reg => reg?.update()).catch(() => {});
    } catch { }

    if (typeof speechSynthesis !== 'undefined') {
      refreshSystemVoices();
      try { speechSynthesis.addEventListener?.('voiceschanged', refreshSystemVoices); } catch { }
    }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        // 切换到其他应用（如微信/桌面/锁屏）瞬间：立即拉起保活流并扩容预取队列，若切后台手势短暂打断了音频则自动恢复续播！
        if (state.active && state.playing && state.mode !== 'webspeech') {
          syncBgKeepAlive(true);
          prefetchAhead(7);
          const guardResume = () => {
            if (state.active && state.playing && !state.loading && audio.paused && audio.src) {
              audio.play().catch(() => {});
            }
          };
          guardResume();
          setTimeout(guardResume, 180);
        }
      } else {
        state.resolvedVoiceCache.clear();
        refreshSystemVoices();
        syncAllPlayerUI();
        try { navigator.serviceWorker?.getRegistration?.().then(reg => reg?.update()).catch(() => {}); } catch { }
      }
    });

    const onReaderTtsClick = () => {
      unlockAudioOnUserGesture();
      triggerHaptic(15);
      if (typeof closePanels === 'function') closePanels();
      H.dataset.chrome = '0';
      if (state.active && isReaderShowingAudioBook()) {
        openPlayerPage();
      } else {
        startTTSFromElement(null, false, true);
      }
    };
    if (topBtn) {
      topBtn.hidden = false;
      topBtn.onclick = onReaderTtsClick;
    }
    const mbTtsBtn = document.getElementById('mbTts');
    if (mbTtsBtn) {
      mbTtsBtn.onclick = onReaderTtsClick;
    }

    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.onclick = fn;
    };
    bind('ttsPlayPause', () => { unlockAudioOnUserGesture(); state.playing ? pauseTTS() : resumeTTS(); });
    bind('ttsMiniPlay', e => { e.stopPropagation(); unlockAudioOnUserGesture(); state.playing ? pauseTTS() : resumeTTS(); });
    bind('ttsMiniOpen', e => { e.stopPropagation(); openPlayerPage(); });
    // 整个底部悬浮迷你播放器全区域（除右侧播放/暂停与关闭按钮外）轻点任意位置立即展开全屏播放页面！
    const miniBarEl = document.getElementById('ttsMiniBar');
    if (miniBarEl) {
      miniBarEl.addEventListener('click', e => {
        if (e.target.closest('#ttsMiniPlay, #ttsClose')) return;
        openPlayerPage();
      });
    }
    bind('tpCollapse', collapsePlayerPage);
    bind('tpReadBook', jumpToSpokenBookText);
    bind('tpPrevCh', () => jumpAudioChapter(state.ch - 1));
    bind('tpNextCh', () => jumpAudioChapter(state.ch + 1));
    bind('ttsRew10', () => seekBySeconds(-10));
    bind('ttsFwd10', () => seekBySeconds(10));
    bind('ttsSpeedBtn', toggleTtsPop);
    bind('ttsVoiceBtn', toggleTtsPop);
    bind('ttsTimerBtn', toggleTtsPop);
    bind('tpTocBtn', openAudiobookTocModal);
    bind('ttsClose', e => { e.stopPropagation(); triggerHaptic(15); stopTTS(); });
    bind('ttsOpenEngineBtn', () => openTtsEngineModal({ fromReadButton: false }));

    // 支持在全屏听书播放页顶部或封面区向下轻扫快速收起为迷你悬浮胶囊
    const pageEl = document.getElementById('ttsPlayerPage');
    if (pageEl) {
      let swY0 = null;
      let swX0 = null;
      pageEl.addEventListener('touchstart', e => {
        if (state.popOpen || e.touches.length !== 1) return;
        if (e.target.closest('input,button')) return;
        swY0 = e.touches[0].clientY;
        swX0 = e.touches[0].clientX;
      }, { passive: true });
      pageEl.addEventListener('touchend', e => {
        if (swY0 === null) return;
        const dy = (e.changedTouches?.[0]?.clientY || 0) - swY0;
        const dx = Math.abs((e.changedTouches?.[0]?.clientX || 0) - swX0);
        swY0 = null;
        if (dy > 68 && dy > dx * 1.4) collapsePlayerPage();
      }, { passive: true });
    }

    const spdPill = document.getElementById('ttsSpeedPill');
    const spdRange = document.getElementById('ttsSpeedRange');
    if (spdRange) {
      spdRange.addEventListener('pointerdown', () => spdPill?.classList.add('dragging'), { passive: true });
      const endDrag = () => spdPill?.classList.remove('dragging');
      spdRange.addEventListener('pointerup', endDrag, { passive: true });
      spdRange.addEventListener('pointercancel', endDrag, { passive: true });
      spdRange.addEventListener('input', e => applySpeed(e.target.value, false));
      spdRange.addEventListener('change', e => {
        endDrag();
        applySpeed(e.target.value, true);
      });
    }

    const bookOnlyChk = document.getElementById('ttsSpeedBookOnly');
    if (bookOnlyChk) {
      bookOnlyChk.addEventListener('change', e => toggleBookOnlySpeed(e.target.checked));
    }

    const offlineOnlyChk = document.getElementById('ttsOfflineOnly');
    if (offlineOnlyChk) {
      offlineOnlyChk.checked = !!prefs.offlineOnly;
      offlineOnlyChk.addEventListener('change', e => {
        const on = !!e.target.checked;
        prefs.offlineOnly = on;
        savePrefs(false);
        triggerHaptic(18);
        toast(on ? '已切换为仅本机离线语音（正文绝不外发）' : '已恢复在线高清男声合成');
        applyOfflineModeLiveSwitch(on);
      });
    }

    const progRange = document.getElementById('ttsProgRange');
    if (progRange) {
      progRange.addEventListener('pointerdown', () => {
        state.scrubbingProg = true;
        state.lastProgHapticBucket = Math.floor(Number(progRange.value) / 100);
      }, { passive: true });
      progRange.addEventListener('input', e => {
        state.scrubbingProg = true;
        const val = Number(e.target.value) || 0;
        const pct = val / 10;
        progRange.style.setProperty('--prog-pct', pct.toFixed(2) + '%');
        const bucket = Math.floor(val / 100);
        if (bucket !== state.lastProgHapticBucket) {
          state.lastProgHapticBucket = bucket;
          triggerHaptic(32);
        }
        const { totalDur, cumStarts } = computeChapterTimeline();
        const previewSec = (val / 1000) * totalDur;
        const tCur = document.getElementById('ttsTimeCur');
        if (tCur) tCur.textContent = fmtClock(previewSec);
        if (state.mode !== 'cloud-pack' && state.units.length) {
          const { idx } = findUnitAtSecond(cumStarts, previewSec);
          if (state.units[idx]?.paraEl) highlightParagraph(state.units[idx].paraEl);
          const tpExcerpt = document.getElementById('tpExcerpt');
          if (tpExcerpt && state.units[idx]?.text) tpExcerpt.textContent = state.units[idx].text;
        }
      });
      const commitScrub = e => {
        if (!state.scrubbingProg) return;
        state.scrubbingProg = false;
        const val = Number(e.target.value) || 0;
        const { totalDur } = computeChapterTimeline();
        triggerHaptic(18);
        seekToChapterSecond((val / 1000) * totalDur);
      };
      progRange.addEventListener('change', commitScrub);
      progRange.addEventListener('pointerup', () => {
        requestAnimationFrame(() => {
          if (state.scrubbingProg) {
            state.scrubbingProg = false;
            syncProgressUI();
          }
        });
      }, { passive: true });
      progRange.addEventListener('pointercancel', () => {
        state.scrubbingProg = false;
        syncProgressUI();
      }, { passive: true });
    }

    const vSeg = document.getElementById('ttsVoiceSeg');
    if (vSeg) {
      vSeg.querySelectorAll('button[data-vkey]').forEach(btn => {
        btn.onclick = () => {
          if (btn.dataset.vkey !== prefs.voice) {
            applyVoiceSelection(btn.dataset.vkey, true);
          }
        };
      });
    }

    const tmrPill = document.getElementById('ttsTimerPill');
    const tmrRange = document.getElementById('ttsTimerRange');
    if (tmrRange) {
      let lastTimerStop = Number(tmrRange.value) || 0;
      tmrRange.addEventListener('pointerdown', () => {
        tmrPill?.classList.add('dragging');
        lastTimerStop = Number(tmrRange.value) || 0;
      }, { passive: true });
      const endTimerDrag = () => tmrPill?.classList.remove('dragging');
      tmrRange.addEventListener('pointerup', endTimerDrag, { passive: true });
      tmrRange.addEventListener('pointercancel', endTimerDrag, { passive: true });
      tmrRange.addEventListener('input', e => {
        const idx = Math.max(0, Math.min(TIMER_STOPS.length - 1, Number(e.target.value) || 0));
        if (idx !== lastTimerStop) {
          lastTimerStop = idx;
          triggerHaptic(22);
        }
        syncTimerPillPosition(idx);
      });
      tmrRange.addEventListener('change', e => {
        endTimerDrag();
        const idx = Math.max(0, Math.min(TIMER_STOPS.length - 1, Number(e.target.value) || 0));
        setSleepTimer(TIMER_STOPS[idx].key);
      });
    }

    document.addEventListener('pointerdown', e => {
      if (!state.popOpen) return;
      const pop = document.getElementById('ttsPop');
      const dock = e.target.closest('.tp-dock');
      if (pop?.contains(e.target) || dock) return;
      closeTtsPop();
    }, { passive: true });

    window.addEventListener('touchmove', () => { state.userScrolledAt = Date.now(); }, { passive: true });
    window.addEventListener('wheel', () => { state.userScrolledAt = Date.now(); }, { passive: true });
    let scrollPrewarmT = null;
    window.addEventListener('scroll', () => {
      if (state.active || H.dataset.view !== 'reader') return;
      clearTimeout(scrollPrewarmT);
      scrollPrewarmT = setTimeout(schedulePrewarmVisibleOpener, 1100);
    }, { passive: true });

    // 核心升级：切换回书架 (data-view="library") 时绝不中断播放！进入书籍时自动后台预合成视口首句（免配额），点击听书瞬间 50ms 秒响！
    new MutationObserver(() => {
      if (H.dataset.view === 'reader') {
        setTimeout(() => {
          rebindLiveDomIfMatching();
          syncAllPlayerUI();
          schedulePrewarmVisibleOpener();
          prewarmGeminiSocket();
        }, 120);
      } else {
        highlightParagraph(null);
        syncAllPlayerUI();
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-view'] });
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initTTS);
  } else {
    initTTS();
  }
})();
