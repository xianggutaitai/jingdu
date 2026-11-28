/* ══════════════ 静读 · 手机端磁性男声听书引擎 (tts.js) ══════════════
 * 专为手机端阅读打造（桌面电脑端不启用、不打扰）：
 * - 平时完全隐形；点击阅读页顶栏耳机图标后，仅在底部浮现一枚温润禅意胶囊条，逐段淡彩伴读并自动跨章续播。
 * - 支持三种磁性男声韵律风格切换（磁性低沉 / 温润醇厚 / 清朗儒雅），优选本机高品质中文男声并按标点气口自然呼吸停顿；
 *   若云端已有本书语音包或局域网直连，亦自动无缝流式播放神经网络男声。
 */
'use strict';

(() => {
  const isMobileTtsEnv = () =>
    (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ||
    window.innerWidth <= 760 ||
    ('ontouchstart' in window) ||
    navigator.maxTouchPoints > 0;

  const PREF_KEY = 'jingdu.tts.prefs.v2';
  const VOICE_STYLES = [
    { key: 'yunjian', label: '磁性低沉', pitch: 0.85, rateMul: 0.95, rank: /Li-Mu|Limu|Yunjian|Reed|Kangkang|Male|男/i },
    { key: 'yunyang', label: '温润醇厚', pitch: 0.93, rateMul: 0.98, rank: /Eddy|Yunyang|Yunxi|Li-Mu|Limu|Reed|Male|男/i },
    { key: 'brian',   label: '清朗儒雅', pitch: 1.0,  rateMul: 1.0,  rank: /Rocko|Reed|Yu-shu|WanLung|YunJhe|Li-Mu|Male|男/i }
  ];
  const SPEEDS = [0.9, 1.0, 1.15, 1.3, 1.5];

  let prefs = { voice: 'yunjian', speed: 1.0 };
  try {
    const saved = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
    if (saved && typeof saved === 'object') prefs = { ...prefs, ...saved };
  } catch { }

  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { }
  }

  const state = {
    active: false,
    playing: false,
    loading: false,
    mode: 'webspeech',  // 'cloud-pack' | 'stream' | 'webspeech'
    session: 0,
    ch: 0,
    units: [],          // [{ paraEl, paraIdx, text, pauseAfterMs }]
    idx: 0,
    prefetchCache: new Map(),
    blobUrls: [],
    packCues: [],
    packParas: [],
    lastHighlightedEl: null,
    userScrolledAt: 0,
    wsKeepAlive: null,
    cachedVoices: [],
  };

  const audio = new Audio();
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');

  function refreshSystemVoices() {
    if (typeof speechSynthesis === 'undefined') return;
    try {
      const vs = speechSynthesis.getVoices() || [];
      if (vs.length) state.cachedVoices = vs;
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

  function splitIntoBreathChunks(text, maxLen = 140) {
    const sentences = text.split(/(?<=[。！？；!?;…])\s*/).filter(Boolean);
    const out = [];
    let cur = '';
    for (const s of sentences) {
      if (cur && (cur.length + s.length) > maxLen) {
        out.push({ text: cur.trim(), pauseAfterMs: /[。！？!?…]$/.test(cur.trim()) ? 240 : 150 });
        cur = s;
      } else {
        cur += s;
      }
    }
    if (cur.trim()) {
      out.push({ text: cur.trim(), pauseAfterMs: 300 });
    }
    return out.length ? out : [{ text: text.slice(0, maxLen), pauseAfterMs: 260 }];
  }

  function collectChapterUnits(chIdx) {
    const art = typeof artOf === 'function' ? artOf(chIdx) : null;
    if (!art) return { units: [], paras: [] };
    const blocks = [...art.querySelectorAll('h1, h2, h3, h4, h5, h6, p, blockquote, li')].filter(el => {
      const parentBlock = el.parentElement?.closest('p, blockquote, li');
      return !parentBlock;
    });
    const units = [];
    const paras = [];
    blocks.forEach((el, pIdx) => {
      const cleaned = cleanTextForSpeech(el.textContent || '');
      if (!cleaned || !/[\u4e00-\u9fa5A-Za-z0-9]/.test(cleaned)) return;
      paras.push({ el, pIdx, text: cleaned });
      const isHeading = /^H[1-6]$/.test(el.tagName);
      const chunks = splitIntoBreathChunks(cleaned);
      chunks.forEach((ck, cIdx) => {
        units.push({
          paraEl: el,
          paraIdx: pIdx,
          text: ck.text,
          pauseAfterMs: (cIdx === chunks.length - 1) ? (isHeading ? 420 : 310) : ck.pauseAfterMs
        });
      });
    });
    return { units, paras };
  }

  function findFirstVisibleUnitIndex(units) {
    const topLine = (typeof topPad === 'function' ? topPad() : 64) + 12;
    for (let i = 0; i < units.length; i++) {
      const r = units[i].paraEl.getBoundingClientRect();
      if (r.bottom > topLine + 14) return i;
    }
    return 0;
  }

  function highlightParagraph(el) {
    if (state.lastHighlightedEl && state.lastHighlightedEl !== el) {
      state.lastHighlightedEl.classList.remove('tts-reading');
    }
    state.lastHighlightedEl = el || null;
    if (!el) return;
    el.classList.add('tts-reading');
    if (Date.now() - state.userScrolledAt < 2800) return;
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    if (r.top < 76 || r.bottom > vh - 130) {
      const targetY = window.scrollY + r.top - Math.round(vh * 0.3);
      window.scrollTo({ top: Math.max(0, targetY), behavior: 'smooth' });
    }
  }

  function clearPrefetchBlobs() {
    state.prefetchCache.clear();
    while (state.blobUrls.length) {
      try { URL.revokeObjectURL(state.blobUrls.pop()); } catch { }
    }
  }

  function currentVoiceStyle() {
    return VOICE_STYLES.find(x => x.key === prefs.voice) || VOICE_STYLES[0];
  }

  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !book) return;
    try {
      const sp = book.spine?.[state.ch];
      const instantCov = (typeof window.getInstantCoverUrl === 'function') ? window.getInstantCoverUrl(book.id) : '';
      const apiPrefix = (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ? './api/book/' : '/api/book/';
      const covSrc = instantCov || (book.cover ? `${apiPrefix}${encodeURIComponent(book.id)}/cover?w=260` : '');
      navigator.mediaSession.metadata = new MediaMetadata({
        title: sp?.title || book.title || '静读听书',
        artist: book.author || ('静读 · ' + currentVoiceStyle().label),
        album: book.title || '静读',
        artwork: covSrc ? [{ src: covSrc, sizes: '260x360' }] : []
      });
      navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => resumeTTS());
      navigator.mediaSession.setActionHandler('pause', () => pauseTTS());
      navigator.mediaSession.setActionHandler('previoustrack', () => stepTTS(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => stepTTS(1));
    } catch { }
  }

  function syncBarUI() {
    const bar = document.getElementById('ttsBar');
    const topBtn = document.getElementById('btnTts');
    if (topBtn) topBtn.classList.toggle('on', state.active);
    if (!bar) return;
    bar.hidden = !state.active;
    if (!state.active) return;

    const playBtn = document.getElementById('ttsPlayPause');
    if (playBtn) {
      playBtn.innerHTML = state.loading
        ? '<span class="tts-spin"></span>'
        : (state.playing
          ? '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>'
          : '<svg viewBox="0 0 24 24"><path d="M7 5l12 7-12 7z" fill="currentColor"/></svg>');
      playBtn.setAttribute('aria-label', state.playing ? '暂停朗读' : '继续朗读');
    }
    const vBtn = document.getElementById('ttsVoiceBtn');
    if (vBtn) vBtn.textContent = currentVoiceStyle().label;

    const sBtn = document.getElementById('ttsSpeedBtn');
    if (sBtn) sBtn.textContent = (Number.isInteger(prefs.speed) ? prefs.speed.toFixed(1) : String(prefs.speed)) + 'x';
  }

  function canUseLanNeuralEndpoint() {
    if (!(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) return '/api/tts';
    return '';
  }

  function fetchChunkBlobUrl(text) {
    const endpoint = canUseLanNeuralEndpoint();
    if (!endpoint) return Promise.reject(new Error('no-lan-endpoint'));
    const key = `${prefs.voice}|${prefs.speed}|${text}`;
    if (state.prefetchCache.has(key)) return state.prefetchCache.get(key);

    const p = fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: prefs.voice, speed: prefs.speed })
    }).then(async r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      state.blobUrls.push(url);
      if (state.blobUrls.length > 18) {
        try { URL.revokeObjectURL(state.blobUrls.shift()); } catch { }
      }
      return url;
    }).catch(err => {
      state.prefetchCache.delete(key);
      throw err;
    });
    state.prefetchCache.set(key, p);
    return p;
  }

  function prefetchAhead() {
    if (state.mode !== 'stream') return;
    for (let k = 1; k <= 2; k++) {
      const nextUnit = state.units[state.idx + k];
      if (nextUnit) fetchChunkBlobUrl(nextUnit.text).catch(() => {});
    }
  }

  function pickMaleVoiceForStyle(styleObj) {
    refreshSystemVoices();
    const voices = state.cachedVoices.length ? state.cachedVoices : (typeof speechSynthesis !== 'undefined' ? (speechSynthesis.getVoices() || []) : []);
    const zh = voices.filter(v => /^(zh|cmn)/i.test(v.lang || ''));
    if (!zh.length) return voices[0] || null;

    // 排除明显女声名称，优先匹配 iOS 优化音质/自然男声（如李牧 Li-Mu Enhanced、Reed、Eddy 等）
    const femalePat = /Tingting|Ting-Ting|Meijia|Mei-Jia|Sin-ji|Sinji|Xiaoxiao|Xiaoyi|Huihui|Yaoyao|Flo|Grandma|Sandy| Shelley|Female|女/i;
    const malePool = zh.filter(v => !femalePat.test(v.name));
    const pool = malePool.length ? malePool : zh;

    const enhancedMatch = pool.find(v => styleObj.rank.test(v.name) && /Enhanced|Premium|Natural|优化|高音质/i.test(v.name));
    if (enhancedMatch) return enhancedMatch;
    const styleMatch = pool.find(v => styleObj.rank.test(v.name));
    if (styleMatch) return styleMatch;
    const anyEnhanced = pool.find(v => /Enhanced|Premium|Natural|优化|高音质/i.test(v.name));
    return anyEnhanced || pool[0];
  }

  function playViaWebSpeech(session) {
    if (typeof speechSynthesis === 'undefined') {
      toast('当前浏览器不支持语音朗读');
      stopTTS();
      return;
    }
    speechSynthesis.cancel();
    clearInterval(state.wsKeepAlive);
    const unit = state.units[state.idx];
    if (!unit) {
      advanceChapter(session);
      return;
    }
    highlightParagraph(unit.paraEl);
    state.loading = false;
    state.playing = true;
    syncBarUI();
    updateMediaSession();

    const styleObj = currentVoiceStyle();
    const ut = new SpeechSynthesisUtterance(unit.text);
    const v = pickMaleVoiceForStyle(styleObj);
    if (v) ut.voice = v;
    ut.lang = v?.lang || 'zh-CN';
    ut.rate = Math.max(0.68, Math.min(1.75, prefs.speed * styleObj.rateMul));
    ut.pitch = styleObj.pitch;

    const pauseMs = Math.round((unit.pauseAfterMs || 200) / Math.max(0.85, prefs.speed));

    ut.onend = () => {
      clearInterval(state.wsKeepAlive);
      if (!state.active || session !== state.session || !state.playing) return;
      state.idx++;
      setTimeout(() => {
        if (state.active && session === state.session && state.playing) playViaWebSpeech(session);
      }, pauseMs);
    };
    ut.onerror = ev => {
      const errType = String(ev?.error || '');
      if (errType === 'interrupted' || errType === 'canceled') return;
      clearInterval(state.wsKeepAlive);
      if (!state.active || session !== state.session || !state.playing) return;
      if (errType === 'not-allowed' || errType === 'synthesis-unavailable' || errType === 'audio-busy') {
        state.playing = false;
        state.loading = false;
        syncBarUI();
        return;
      }
      state.idx++;
      if (state.idx < state.units.length) playViaWebSpeech(session);
      else {
        state.playing = false;
        state.loading = false;
        syncBarUI();
      }
    };
    speechSynthesis.speak(ut);

    state.wsKeepAlive = setInterval(() => {
      if (!state.playing) { clearInterval(state.wsKeepAlive); return; }
      if (speechSynthesis.speaking && !speechSynthesis.paused) {
        speechSynthesis.pause();
        speechSynthesis.resume();
      }
    }, 11000);
  }

  async function playCloudPackChapter(session, startParaIdx = 0) {
    if (typeof window.loadCloudChapterAudio !== 'function' || !book) return false;
    state.loading = true;
    syncBarUI();
    const pack = await window.loadCloudChapterAudio(book.id, state.ch).catch(() => null);
    if (!pack || !pack.audioUrl || session !== state.session || !state.active) return false;

    state.mode = 'cloud-pack';
    state.packCues = pack.cues || [];
    const { paras } = collectChapterUnits(state.ch);
    state.packParas = paras;

    let seekTime = 0;
    if (startParaIdx > 0 && state.packCues.length) {
      const hit = state.packCues.find(c => c.p >= startParaIdx);
      if (hit) seekTime = hit.t || 0;
    }

    audio.src = pack.audioUrl;
    audio.playbackRate = prefs.speed;
    audio.currentTime = seekTime;
    await audio.play();
    state.loading = false;
    state.playing = true;
    syncBarUI();
    updateMediaSession();
    return true;
  }

  audio.addEventListener('timeupdate', () => {
    if (!state.active || state.mode !== 'cloud-pack' || !state.packCues.length) return;
    const t = audio.currentTime;
    let curP = state.packCues[0]?.p ?? 0;
    for (const c of state.packCues) {
      if (c.t <= t + 0.12) curP = c.p;
      else break;
    }
    const found = state.packParas.find(x => x.pIdx === curP) || state.packParas[0];
    if (found?.el) highlightParagraph(found.el);
  });

  audio.addEventListener('ended', () => {
    if (!state.active || !state.playing) return;
    const session = state.session;
    if (state.mode === 'cloud-pack') {
      advanceChapter(session);
      return;
    }
    if (state.mode === 'stream') {
      state.idx++;
      playCurrentStreamUnit(session);
    }
  });

  async function playCurrentStreamUnit(session) {
    if (!state.active || session !== state.session) return;
    const unit = state.units[state.idx];
    if (!unit) {
      await advanceChapter(session);
      return;
    }
    highlightParagraph(unit.paraEl);
    state.loading = true;
    syncBarUI();

    try {
      const blobUrl = await fetchChunkBlobUrl(unit.text);
      if (!state.active || session !== state.session) return;
      audio.src = blobUrl;
      audio.playbackRate = 1.0;
      await audio.play();
      state.loading = false;
      state.playing = true;
      syncBarUI();
      updateMediaSession();
      prefetchAhead();
    } catch {
      if (!state.active || session !== state.session) return;
      state.mode = 'webspeech';
      playViaWebSpeech(session);
    }
  }

  async function advanceChapter(session) {
    if (!book || !Array.isArray(book.spine)) { stopTTS(); return; }
    const nextCh = state.ch + 1;
    if (nextCh >= book.spine.length) {
      toast('已朗读至全书末尾');
      stopTTS();
      return;
    }
    state.ch = nextCh;
    if (typeof artOf === 'function' && !artOf(nextCh)) {
      if (typeof appendNext === 'function') await appendNext();
      if (typeof artOf === 'function' && !artOf(nextCh) && typeof goto === 'function') {
        await goto(nextCh, 0);
      }
    }
    if (!state.active || session !== state.session) return;
    const { units, paras } = collectChapterUnits(nextCh);
    state.units = units;
    state.packParas = paras;
    state.idx = 0;
    if (!units.length) {
      await advanceChapter(session);
      return;
    }
    if (state.mode === 'cloud-pack') {
      const ok = await playCloudPackChapter(session, 0);
      if (!ok) playViaWebSpeech(session);
    } else if (state.mode === 'stream') {
      playCurrentStreamUnit(session);
    } else {
      playViaWebSpeech(session);
    }
  }

  async function startTTSFromElement(targetParaEl = null) {
    if (!book || H.dataset.view !== 'reader') return;
    const session = ++state.session;
    state.active = true;
    state.playing = true;
    state.loading = true;

    let ch = typeof currentChapter === 'function' ? (currentChapter() || 0) : 0;
    if (targetParaEl) {
      const art = targetParaEl.closest('article.chap');
      if (art) ch = +art.dataset.ch;
    }
    state.ch = ch;
    const { units, paras } = collectChapterUnits(ch);
    if (!units.length) {
      state.active = false;
      toast('当前章节没有可朗读的文字');
      syncBarUI();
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

    syncBarUI();

    if (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE && typeof window.hasCloudBookAudio === 'function' && window.hasCloudBookAudio(book.id)) {
      const startPIdx = units[state.idx]?.paraIdx || 0;
      const ok = await playCloudPackChapter(session, startPIdx);
      if (ok) return;
    }

    if (canUseLanNeuralEndpoint()) {
      state.mode = 'stream';
      await playCurrentStreamUnit(session);
      return;
    }

    state.mode = 'webspeech';
    playViaWebSpeech(session);
  }

  function pauseTTS() {
    if (!state.active) return;
    state.playing = false;
    state.loading = false;
    if (state.mode === 'webspeech' && typeof speechSynthesis !== 'undefined') {
      speechSynthesis.cancel();
      clearInterval(state.wsKeepAlive);
    } else {
      audio.pause();
    }
    syncBarUI();
    updateMediaSession();
  }

  function resumeTTS() {
    if (!state.active) return startTTSFromElement();
    const session = ++state.session;
    state.playing = true;
    if (state.mode === 'cloud-pack' && audio.src) {
      audio.play().catch(() => {});
      syncBarUI();
      updateMediaSession();
      return;
    }
    if (state.mode === 'stream') {
      playCurrentStreamUnit(session);
      return;
    }
    playViaWebSpeech(session);
  }

  function stopTTS() {
    state.session++;
    state.active = false;
    state.playing = false;
    state.loading = false;
    clearInterval(state.wsKeepAlive);
    try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch { }
    if (typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { }
    }
    highlightParagraph(null);
    clearPrefetchBlobs();
    syncBarUI();
  }

  function stepTTS(delta) {
    if (!state.active) return;
    const session = ++state.session;
    if (state.mode === 'cloud-pack' && state.packCues.length) {
      const t = audio.currentTime;
      let curIdx = 0;
      for (let i = 0; i < state.packCues.length; i++) {
        if (state.packCues[i].t <= t + 0.2) curIdx = i;
      }
      const nextCue = state.packCues[Math.max(0, Math.min(state.packCues.length - 1, curIdx + delta))];
      if (nextCue) {
        audio.currentTime = nextCue.t;
        if (!state.playing) { state.playing = true; audio.play().catch(() => {}); syncBarUI(); }
      }
      return;
    }
    const next = state.idx + delta;
    if (next < 0) state.idx = 0;
    else if (next >= state.units.length) {
      advanceChapter(session);
      return;
    } else {
      state.idx = next;
    }
    state.playing = true;
    if (state.mode === 'stream') playCurrentStreamUnit(session);
    else playViaWebSpeech(session);
  }

  function cycleVoice() {
    const curPos = VOICE_STYLES.findIndex(x => x.key === prefs.voice);
    const nextStyle = VOICE_STYLES[(curPos + 1) % VOICE_STYLES.length];
    prefs.voice = nextStyle.key;
    savePrefs();
    clearPrefetchBlobs();
    toast('已切换音色：' + nextStyle.label, 1400);
    syncBarUI();
    if (state.playing) {
      if (state.mode === 'stream') playCurrentStreamUnit(++state.session);
      else if (state.mode === 'webspeech') playViaWebSpeech(++state.session);
    }
  }

  function cycleSpeed() {
    const idx = SPEEDS.findIndex(s => Math.abs(s - prefs.speed) < 0.03);
    prefs.speed = SPEEDS[(idx + 1) % SPEEDS.length];
    savePrefs();
    syncBarUI();
    if (state.mode === 'cloud-pack') {
      audio.playbackRate = prefs.speed;
    } else if (state.playing) {
      clearPrefetchBlobs();
      if (state.mode === 'stream') playCurrentStreamUnit(++state.session);
      else playViaWebSpeech(++state.session);
    }
  }

  function initTTS() {
    const topBtn = document.getElementById('btnTts');
    // 电脑桌面端不启用听书，彻底隐藏按钮且不绑定任何快捷键
    if (!isMobileTtsEnv()) {
      if (topBtn) topBtn.hidden = true;
      return;
    }

    if (typeof speechSynthesis !== 'undefined') {
      refreshSystemVoices();
      try { speechSynthesis.addEventListener?.('voiceschanged', refreshSystemVoices); } catch { }
    }

    if (topBtn) {
      topBtn.hidden = false;
      topBtn.onclick = () => {
        if (state.active) stopTTS();
        else {
          if (typeof closePanels === 'function') closePanels();
          H.dataset.chrome = '0';
          startTTSFromElement();
        }
      };
    }

    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.onclick = fn;
    };
    bind('ttsPlayPause', () => state.playing ? pauseTTS() : resumeTTS());
    bind('ttsPrev', () => stepTTS(-1));
    bind('ttsNext', () => stepTTS(1));
    bind('ttsVoiceBtn', cycleVoice);
    bind('ttsSpeedBtn', cycleSpeed);
    bind('ttsClose', stopTTS);

    window.addEventListener('touchmove', () => { state.userScrolledAt = Date.now(); }, { passive: true });
    window.addEventListener('wheel', () => { state.userScrolledAt = Date.now(); }, { passive: true });

    new MutationObserver(() => {
      if (H.dataset.view !== 'reader' && state.active) stopTTS();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-view'] });
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initTTS);
  } else {
    initTTS();
  }
})();
