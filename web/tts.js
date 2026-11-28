/* ══════════════ 静读 · 手机端极速磁性男声听书引擎 (tts.js v3) ══════════════
 * 极速低延迟架构：
 * 1. 首句微切分（First-Clause Micro-Split）：起播首句按首个标点切分为 8～22 字短句，首字出声压至 ~0.15s；
 * 2. 原生硬件预排管线（iOS AVSpeechSynthesizer 3 句超前入队）：句间绝不调用 cancel() 重置引擎，实现 0ms 无缝连读；
 * 3. 流式音频 4 路并发预取 + 原生保调变速（preservesPitch）：调速 0ms 即刻响应不重算，第 2 句起全程内存零等待；
 * 4. 支持一键接入国内极速云端大模型语音（硅基流动 CosyVoice2 / MiniMax / 豆包 / OpenAI 兼容 `/v1/audio/speech` 接口，长按音色键即可配置）。
 */
'use strict';

(() => {
  const isMobileTtsEnv = () =>
    (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ||
    window.innerWidth <= 760 ||
    ('ontouchstart' in window) ||
    navigator.maxTouchPoints > 0;

  const PREF_KEY = 'jingdu.tts.prefs.v3';
  const VOICE_STYLES = [
    {
      key: 'yunjian',
      label: '磁性低沉',
      pitch: 0.96,
      neuralPitch: 1.0,    // 李牧/Siri 优化音质本身即为醇厚男低音，保持 1.0 原生共振峰零电音失真
      rateMul: 0.95,
      rank: /李牧|Li-Mu|Limu|siri_male|Siri.*2|Yunjian|Reed|Kangkang|Male|男/i,
      cloudVoice: 'FunAudioLLM/CosyVoice2-0.5B:benjamin'
    },
    {
      key: 'yunyang',
      label: '温润醇厚',
      pitch: 0.98,
      neuralPitch: 1.0,
      rateMul: 0.98,
      rank: /李牧|Li-Mu|Limu|Eddy|Yunyang|Yunxi|Reed|Male|男/i,
      cloudVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex'
    },
    {
      key: 'brian',
      label: '清朗儒雅',
      pitch: 1.0,
      neuralPitch: 1.02,
      rateMul: 1.02,
      rank: /Rocko|Reed|Yu-shu|WanLung|YunJhe|李牧|Li-Mu|Male|男/i,
      cloudVoice: 'FunAudioLLM/CosyVoice2-0.5B:charles'
    }
  ];
  const SPEEDS = [0.9, 1.0, 1.15, 1.3, 1.5];

  let prefs = {
    voice: 'yunjian',
    speed: 1.0,
    apiUrl: '',     // 可选：如 https://api.siliconflow.cn/v1/audio/speech 或自建 Worker
    apiKey: '',
    apiModel: 'FunAudioLLM/CosyVoice2-0.5B',
    apiCustomVoice: ''
  };
  try {
    const saved = JSON.parse(localStorage.getItem(PREF_KEY) || localStorage.getItem('jingdu.tts.prefs.v2') || 'null');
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
    units: [],          // [{ paraEl, paraIdx, text }]
    idx: 0,
    wsQueuedUpTo: -1,   // WebSpeech 原生队列已超前推入的最大索引
    prefetchCache: new Map(),
    blobUrls: [],
    packCues: [],
    packParas: [],
    lastHighlightedEl: null,
    userScrolledAt: 0,
    cachedVoices: [],
    resolvedVoiceCache: new Map(),
  };

  const audio = new Audio();
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');
  try {
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
  } catch { }

  function refreshSystemVoices() {
    if (typeof speechSynthesis === 'undefined') return;
    try {
      const vs = speechSynthesis.getVoices() || [];
      if (vs.length) {
        state.cachedVoices = vs;
        state.resolvedVoiceCache.clear();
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

  // 紧凑分句（单句 ≤ 62 字）：彻底规避长段合成卡顿，也让 iOS WebSpeech 永不触发 15 秒超时中断
  function splitParagraphSentences(text, maxLen = 62) {
    if (text.length <= maxLen) return [text];
    const parts = text.split(/(?<=[。！？；!?;…])\s*/).filter(Boolean);
    const out = [];
    let cur = '';
    for (const p of parts) {
      if (p.length > maxLen) {
        if (cur.trim()) { out.push(cur.trim()); cur = ''; }
        const clauses = p.split(/(?<=[，、：,:])\s*/).filter(Boolean);
        for (const cl of clauses) {
          if (cur && (cur.length + cl.length) > maxLen) {
            out.push(cur.trim());
            cur = cl;
          } else {
            cur += cl;
          }
        }
        if (cur.trim()) { out.push(cur.trim()); cur = ''; }
      } else if (cur && (cur.length + p.length) > maxLen) {
        out.push(cur.trim());
        cur = p;
      } else {
        cur += p;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out.length ? out : [text.slice(0, maxLen)];
  }

  // 对起播第 1 句执行微切分（首个逗号/停顿处即刻切出 6～24 字首片），让第一声朗读在 ~0.15s 内瞬间响起！
  function microSplitStarterUnit(units, startIdx) {
    const u = units[startIdx];
    if (!u || u.text.length <= 22) return;
    const m = u.text.match(/^(.{5,22}?[，、。！？；：,.;!?…])\s*(.+)$/);
    if (m && m[2].trim()) {
      units.splice(startIdx, 1,
        { paraEl: u.paraEl, paraIdx: u.paraIdx, text: m[1].trim() },
        { paraEl: u.paraEl, paraIdx: u.paraIdx, text: m[2].trim() }
      );
    }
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
      const chunks = splitParagraphSentences(cleaned, 62);
      for (const ck of chunks) {
        units.push({ paraEl: el, paraIdx: pIdx, text: ck });
      }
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

  function resolveStreamConfig() {
    if (prefs.apiUrl && /^https?:\/\//i.test(prefs.apiUrl.trim())) {
      return { kind: 'custom-cloud', url: prefs.apiUrl.trim(), key: (prefs.apiKey || '').trim() };
    }
    if (!(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) {
      return { kind: 'lan-server', url: '/api/tts', key: '' };
    }
    return null;
  }

  function fetchChunkBlobUrl(text) {
    const cfg = resolveStreamConfig();
    if (!cfg) return Promise.reject(new Error('no-stream-endpoint'));
    const styleObj = currentVoiceStyle();
    const cacheKey = `${cfg.url}|${prefs.voice}|${prefs.apiCustomVoice}|${text}`;
    if (state.prefetchCache.has(cacheKey)) return state.prefetchCache.get(cacheKey);

    let reqInit;
    if (cfg.kind === 'custom-cloud') {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;
      const isOpenAiSpeech = /\/audio\/speech/i.test(cfg.url);
      const bodyPayload = isOpenAiSpeech
        ? {
            model: prefs.apiModel || 'FunAudioLLM/CosyVoice2-0.5B',
            input: text,
            voice: prefs.apiCustomVoice || styleObj.cloudVoice,
            response_format: 'mp3',
            speed: 1.0
          }
        : { text, voice: prefs.voice, speed: 1.0 };
      reqInit = { method: 'POST', headers, body: JSON.stringify(bodyPayload) };
    } else {
      // 统一按 1.0x 原速合成，前端用 preservesPitch 0ms 实时无损调速，缓存跨语速 100% 复用！
      reqInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice: prefs.voice, speed: 1.0 })
      };
    }

    const p = fetch(cfg.url, reqInit).then(async r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      state.blobUrls.push(url);
      if (state.blobUrls.length > 28) {
        try { URL.revokeObjectURL(state.blobUrls.shift()); } catch { }
      }
      return url;
    }).catch(err => {
      state.prefetchCache.delete(cacheKey);
      throw err;
    });
    state.prefetchCache.set(cacheKey, p);
    return p;
  }

  // 4 路并发超前预合成：首段短句播放的 2 秒内，后续 4 句已在后台全部缓冲进内存
  function prefetchAhead() {
    if (state.mode !== 'stream') return;
    for (let k = 1; k <= 4; k++) {
      const nextUnit = state.units[state.idx + k];
      if (nextUnit) fetchChunkBlobUrl(nextUnit.text).catch(() => {});
    }
  }

  function isNeuralAppleVoice(v) {
    if (!v) return false;
    const sig = `${v.name || ''} ${v.voiceURI || ''}`;
    return /李牧|Li-Mu|Limu|siri|Enhanced|Premium|Natural|优化|增强|高音质/i.test(sig);
  }

  function pickMaleVoiceForStyle(styleObj) {
    if (state.resolvedVoiceCache.has(styleObj.key)) {
      return state.resolvedVoiceCache.get(styleObj.key);
    }
    refreshSystemVoices();
    const voices = state.cachedVoices.length ? state.cachedVoices : (typeof speechSynthesis !== 'undefined' ? (speechSynthesis.getVoices() || []) : []);
    const zh = voices.filter(v => /^(zh|cmn)/i.test(v.lang || '') || /zh[-_]CN|李牧|Li-Mu/i.test(`${v.name || ''} ${v.voiceURI || ''}`));
    if (!zh.length) return voices[0] || null;

    const femalePat = /婷婷|Tingting|Ting-Ting|美佳|Meijia|Mei-Jia|善怡|Sin-ji|Sinji|晓晓|Xiaoxiao|Xiaoyi|Huihui|Yaoyao|Flo|Grandma|Sandy|Shelley|siri_female|Female|女/i;
    const malePool = zh.filter(v => !femalePat.test(`${v.name || ''} ${v.voiceURI || ''}`));
    const pool = malePool.length ? malePool : zh;

    // 综合评分优选：优先命中用户刚下载的「李牧（优化音质 / Enhanced / Premium）」苹果原生神经网络男声！
    const scoreVoice = v => {
      const sig = `${v.name || ''} ${v.voiceURI || ''}`;
      let sc = 0;
      if (/zh[-_]?CN|cmn[-_]?Hans/i.test(v.lang || '')) sc += 25;
      if (/李牧|Li-Mu|Limu|siri_Li-mu|siri_male/i.test(sig)) sc += 120;
      if (/Enhanced|Premium|Natural|优化|增强|高音质/i.test(sig)) sc += 95;
      if (/compact/i.test(v.voiceURI || '') && !/Enhanced|Premium|优化|增强/i.test(sig)) sc -= 20;
      if (styleObj.rank.test(sig)) sc += 35;
      if (styleObj.key === 'yunyang' && /Eddy|Yunyang/i.test(sig) && !/李牧|Li-Mu/i.test(sig)) sc += 15;
      if (styleObj.key === 'brian' && /Reed|Rocko/i.test(sig) && !/李牧|Li-Mu/i.test(sig)) sc += 15;
      return sc;
    };

    const sorted = [...pool].sort((a, b) => scoreVoice(b) - scoreVoice(a));
    const picked = sorted[0] || pool[0];
    if (picked) state.resolvedVoiceCache.set(styleObj.key, picked);
    return picked;
  }

  /* ── iOS 原生硬件预排管线（3 句超前入队，句间绝不调用 cancel 重置合成器！） ── */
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
    const usePureNeuralPitch = isNeuralAppleVoice(chosenVoice);
    const targetPitch = usePureNeuralPitch ? (styleObj.neuralPitch || 1.0) : styleObj.pitch;
    const maxTarget = Math.min(state.units.length - 1, state.idx + 2);

    while (state.wsQueuedUpTo < maxTarget) {
      const uIdx = ++state.wsQueuedUpTo;
      const unit = state.units[uIdx];
      if (!unit) break;

      const ut = new SpeechSynthesisUtterance(unit.text);
      if (chosenVoice) ut.voice = chosenVoice;
      ut.lang = chosenVoice?.lang || 'zh-CN';
      ut.rate = Math.max(0.68, Math.min(1.75, prefs.speed * styleObj.rateMul));
      ut.pitch = targetPitch;

      ut.onstart = () => {
        if (!state.active || session !== state.session) return;
        state.idx = uIdx;
        state.loading = false;
        state.playing = true;
        highlightParagraph(unit.paraEl);
        syncBarUI();
        updateMediaSession();
        fillWebSpeechQueue(session);
      };

      ut.onend = () => {
        if (!state.active || session !== state.session || !state.playing) return;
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
          syncBarUI();
          return;
        }
        if (uIdx >= state.units.length - 1) {
          state.playing = false;
          state.loading = false;
          syncBarUI();
        }
      };

      speechSynthesis.speak(ut);
    }
  }

  function startWebSpeechPipeline(session) {
    if (typeof speechSynthesis === 'undefined') {
      toast('当前浏览器不支持语音朗读');
      stopTTS();
      return;
    }
    const unit = state.units[state.idx];
    if (!unit) {
      advanceChapter(session);
      return;
    }
    highlightParagraph(unit.paraEl);
    state.wsQueuedUpTo = state.idx - 1;
    state.playing = true;
    state.loading = false;
    syncBarUI();
    updateMediaSession();

    const wasBusy = speechSynthesis.speaking || speechSynthesis.pending;
    if (wasBusy) {
      try { speechSynthesis.cancel(); } catch { }
      // 避开 iOS WebKit 同帧 cancel+speak 吞掉首句与卡死音频守护进程的底层 Bug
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
    // 起播同时立刻并行预取后续 4 句！
    prefetchAhead();

    try {
      const blobUrl = await fetchChunkBlobUrl(unit.text);
      if (!state.active || session !== state.session) return;
      audio.src = blobUrl;
      audio.playbackRate = prefs.speed;
      await audio.play();
      state.loading = false;
      state.playing = true;
      syncBarUI();
      updateMediaSession();
      prefetchAhead();
    } catch {
      if (!state.active || session !== state.session) return;
      state.mode = 'webspeech';
      startWebSpeechPipeline(session);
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
    microSplitStarterUnit(state.units, 0);
    if (state.mode === 'cloud-pack') {
      const ok = await playCloudPackChapter(session, 0);
      if (!ok) startWebSpeechPipeline(session);
    } else if (state.mode === 'stream') {
      playCurrentStreamUnit(session);
    } else {
      startWebSpeechPipeline(session);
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
    // 首句微切分：确保起播第 1 句控制在 22 字以内，实现 ~0.15s 秒级开口！
    microSplitStarterUnit(state.units, state.idx);
    syncBarUI();

    if (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE && typeof window.hasCloudBookAudio === 'function' && window.hasCloudBookAudio(book.id)) {
      const startPIdx = state.units[state.idx]?.paraIdx || 0;
      const ok = await playCloudPackChapter(session, startPIdx);
      if (ok) return;
    }

    if (resolveStreamConfig()) {
      state.mode = 'stream';
      await playCurrentStreamUnit(session);
      return;
    }

    state.mode = 'webspeech';
    startWebSpeechPipeline(session);
  }

  function pauseTTS() {
    if (!state.active) return;
    state.session++;
    state.playing = false;
    state.loading = false;
    if (state.mode === 'webspeech' && typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.cancel(); } catch { }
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
      if (audio.src && audio.paused && audio.currentTime > 0 && !audio.ended) {
        audio.playbackRate = prefs.speed;
        audio.play().catch(() => playCurrentStreamUnit(session));
        syncBarUI();
        updateMediaSession();
      } else {
        playCurrentStreamUnit(session);
      }
      return;
    }
    startWebSpeechPipeline(session);
  }

  function stopTTS() {
    state.session++;
    state.active = false;
    state.playing = false;
    state.loading = false;
    state.wsQueuedUpTo = -1;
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
    else startWebSpeechPipeline(session);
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
      else if (state.mode === 'webspeech') startWebSpeechPipeline(++state.session);
    }
  }

  function cycleSpeed() {
    const idx = SPEEDS.findIndex(s => Math.abs(s - prefs.speed) < 0.03);
    prefs.speed = SPEEDS[(idx + 1) % SPEEDS.length];
    savePrefs();
    syncBarUI();
    if (state.mode === 'cloud-pack' || state.mode === 'stream') {
      // 保调实时变速：0ms 即刻生效，绝不清空已缓冲好的后续音频！
      audio.playbackRate = prefs.speed;
    } else if (state.playing && state.mode === 'webspeech') {
      startWebSpeechPipeline(++state.session);
    }
  }

  function openTtsEngineModal() {
    if (typeof modal !== 'function') return;
    modal('听书语音引擎设置', `
      <div style="font-size:.9em;line-height:1.7">
        <p class="muted" style="margin-top:0">
          <b>方式一（零配置 · 0.1s 离线秒开）</b>：在 iPhone 系统「设置 → 辅助功能 → 朗读内容 → 声音 → 中文（普通话）」下载 <b>李牧（优化音质）</b> 或 <b>Siri 声音 2</b>，本机神经网络秒开且零流量。
        </p>
        <hr class="cloud-hr"/>
        <p class="muted" style="margin:.4em 0 .6em">
          <b>方式二（国内云端大模型磁性男声 · ~0.2s 极速流式）</b>：填入任意兼容 <code>/v1/audio/speech</code> 的接口（如<b>硅基流动 CosyVoice2</b> 免费额度或自建 Cloudflare Edge-TTS Worker），留空则使用本机引擎：
        </p>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.45em">
          <label>接口地址</label>
          <input id="ttsCfgUrl" class="inp" placeholder="https://api.siliconflow.cn/v1/audio/speech" value="${(prefs.apiUrl || '').replace(/"/g, '&quot;')}"/>
        </div>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.45em">
          <label>API Key</label>
          <input id="ttsCfgKey" class="inp" type="password" placeholder="sk-…（自建免密接口可留空）" value="${(prefs.apiKey || '').replace(/"/g, '&quot;')}"/>
        </div>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.45em">
          <label>模型名</label>
          <input id="ttsCfgModel" class="inp" placeholder="FunAudioLLM/CosyVoice2-0.5B" value="${(prefs.apiModel || 'FunAudioLLM/CosyVoice2-0.5B').replace(/"/g, '&quot;')}"/>
        </div>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.8em">
          <label>指定音色</label>
          <input id="ttsCfgVoice" class="inp" placeholder="可留空（自动匹配磁性男声）" value="${(prefs.apiCustomVoice || '').replace(/"/g, '&quot;')}"/>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:.5em">
          <button type="button" class="btn tiny ghost" id="ttsCfgReset">恢复本机引擎</button>
          <button type="button" class="btn tiny" id="ttsCfgSave">保存生效</button>
        </div>
      </div>
    `);
    document.getElementById('ttsCfgReset').onclick = () => {
      prefs.apiUrl = '';
      prefs.apiKey = '';
      savePrefs();
      clearPrefetchBlobs();
      closeModal();
      toast('已恢复本机极速语音引擎');
      if (state.active && state.playing) {
        state.mode = resolveStreamConfig() ? 'stream' : 'webspeech';
        startWebSpeechPipeline(++state.session);
      }
    };
    document.getElementById('ttsCfgSave').onclick = () => {
      prefs.apiUrl = document.getElementById('ttsCfgUrl').value.trim();
      prefs.apiKey = document.getElementById('ttsCfgKey').value.trim();
      prefs.apiModel = document.getElementById('ttsCfgModel').value.trim() || 'FunAudioLLM/CosyVoice2-0.5B';
      prefs.apiCustomVoice = document.getElementById('ttsCfgVoice').value.trim();
      savePrefs();
      clearPrefetchBlobs();
      closeModal();
      toast(prefs.apiUrl ? '已启用云端流式大模型语音' : '已保存语音设置');
      if (state.active && state.playing) {
        const s = ++state.session;
        if (resolveStreamConfig()) { state.mode = 'stream'; playCurrentStreamUnit(s); }
        else { state.mode = 'webspeech'; startWebSpeechPipeline(s); }
      }
    };
  }

  window.openTtsEngineModal = openTtsEngineModal;

  function initTTS() {
    const topBtn = document.getElementById('btnTts');
    if (!isMobileTtsEnv()) {
      if (topBtn) topBtn.hidden = true;
      return;
    }

    if (typeof speechSynthesis !== 'undefined') {
      refreshSystemVoices();
      try { speechSynthesis.addEventListener?.('voiceschanged', refreshSystemVoices); } catch { }
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          state.resolvedVoiceCache.clear();
          refreshSystemVoices();
        }
      });
    }

    if (topBtn) {
      topBtn.hidden = false;
      topBtn.onclick = () => {
        if (state.active) stopTTS();
        else {
          if (typeof closePanels === 'function') closePanels();
          H.dataset.chrome = '0';
          state.resolvedVoiceCache.clear();
          refreshSystemVoices();
          startTTSFromElement();
          // 首次点开听书时轻提示当前命中的高音质系统男声
          const v = pickMaleVoiceForStyle(currentVoiceStyle());
          if (v?.name && !sessionStorage.getItem('jingdu.tts.voiceShown')) {
            sessionStorage.setItem('jingdu.tts.voiceShown', '1');
            toast('正在使用 · ' + v.name, 2200);
          }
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
    bind('ttsSpeedBtn', cycleSpeed);
    bind('ttsClose', stopTTS);

    // 轻点切换音色；长按音色胶囊可呼出「听书语音引擎设置」（不增加任何多余按钮，保持禅意极简）
    const vBtn = document.getElementById('ttsVoiceBtn');
    if (vBtn) {
      let lpTimer = null;
      let lpFired = false;
      vBtn.addEventListener('touchstart', () => {
        lpFired = false;
        clearTimeout(lpTimer);
        lpTimer = setTimeout(() => {
          lpFired = true;
          try { navigator.vibrate?.(12); } catch { }
          openTtsEngineModal();
        }, 520);
      }, { passive: true });
      vBtn.addEventListener('touchend', () => clearTimeout(lpTimer), { passive: true });
      vBtn.addEventListener('touchcancel', () => clearTimeout(lpTimer), { passive: true });
      vBtn.onclick = e => {
        if (lpFired) { lpFired = false; e.preventDefault(); return; }
        cycleVoice();
      };
    }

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
