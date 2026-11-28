/* ══════════════ 静读 · 手机端极速超拟人磁性男声听书引擎 (tts.js v4) ══════════════
 * 彻底解决苹果 iOS WebKit 沙盒屏蔽系统下载的 Siri/李牧语音包（仅向网页暴露机械女声「婷婷」）的底层限制：
 * 1. 原生直连国内超拟人语音大模型（默认预置硅基流动 `FunAudioLLM/CosyVoice2-0.5B`，CORS 直连免梯子，首包 ~0.2s），
 *    粘贴一枚 `sk-...` 密钥即可一键开启播音级磁性男声（charles / benjamin / alex），密钥自动随私人云盘备份；
 * 2. 同时内置微软 Azure 东亚节点（香港 `eastasia`，每月 50 万字免费）`zh-CN-YunjianNeural` 有声书演播腔 SSML 直连；
 * 3. 首句微切分（6～22 字极速开口）+ 4 路并发超前预合成 + 原生保调实时变速（preservesPitch，调速 0ms 不重算）。
 */
'use strict';

(() => {
  const isMobileTtsEnv = () =>
    (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ||
    window.innerWidth <= 760 ||
    ('ontouchstart' in window) ||
    navigator.maxTouchPoints > 0;

  const PREF_KEY = 'jingdu.tts.prefs.v4';
  const VOICE_STYLES = [
    {
      key: 'yunjian',
      label: '磁性男声',
      cosyVoice: 'FunAudioLLM/CosyVoice2-0.5B:charles', // 官方磁性男声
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
      cosyVoice: 'FunAudioLLM/CosyVoice2-0.5B:benjamin', // 官方低沉男声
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
      cosyVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex',     // 官方沉稳男声
      azureVoice: 'en-US-BrianMultilingualNeural',
      azureStyle: '',
      pitch: 1.0,
      neuralPitch: 1.0,
      rateMul: 1.0,
      rank: /Rocko|Reed|Yu-shu|WanLung|YunJhe|李牧|Li-Mu|Male|男/i
    }
  ];
  const SPEEDS = [0.9, 1.0, 1.15, 1.3, 1.5];

  let prefs = {
    voice: 'yunjian',
    speed: 1.0,
    provider: 'siliconflow', // 'siliconflow' | 'azure' | 'custom'
    apiKey: '',
    azureRegion: 'eastasia',
    apiUrl: 'https://api.siliconflow.cn/v1/audio/speech',
    apiModel: 'FunAudioLLM/CosyVoice2-0.5B',
    apiCustomVoice: '',
    _mt: 0
  };
  try {
    const saved = JSON.parse(
      localStorage.getItem(PREF_KEY) ||
      localStorage.getItem('jingdu.tts.prefs.v3') ||
      'null'
    );
    if (saved && typeof saved === 'object') prefs = { ...prefs, ...saved };
  } catch { }

  function syncPrefsFromCloudIfNewer() {
    if (typeof window.getCloudTtsConfig !== 'function') return;
    const remote = window.getCloudTtsConfig();
    if (remote && typeof remote === 'object' && remote.apiKey && (remote._mt || 0) > (prefs._mt || 0)) {
      prefs = { ...prefs, ...remote };
      try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { }
    }
  }

  function savePrefs(syncToCloud = false) {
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

  const state = {
    active: false,
    playing: false,
    loading: false,
    mode: 'stream',     // 'cloud-pack' | 'stream' | 'webspeech'
    session: 0,
    ch: 0,
    units: [],
    idx: 0,
    wsQueuedUpTo: -1,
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

  function escXml(s) {
    return String(s || '').replace(/[&<>'"]/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&apos;', '"': '&quot;'
    }[c]));
  }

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

  function splitParagraphSentences(text, maxLen = 68) {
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
      const chunks = splitParagraphSentences(cleaned, 68);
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
    syncPrefsFromCloudIfNewer();
    const key = (prefs.apiKey || '').trim();
    if (prefs.provider === 'azure' && key) {
      const reg = (prefs.azureRegion || 'eastasia').trim();
      return {
        kind: 'azure',
        url: `https://${reg}.tts.speech.microsoft.com/cognitiveservices/v1`,
        key
      };
    }
    if (prefs.provider === 'siliconflow' && key) {
      return {
        kind: 'openai',
        url: 'https://api.siliconflow.cn/v1/audio/speech',
        key,
        model: 'FunAudioLLM/CosyVoice2-0.5B'
      };
    }
    if (prefs.provider === 'custom' && prefs.apiUrl && /^https?:\/\//i.test(prefs.apiUrl.trim())) {
      return {
        kind: /\/audio\/speech/i.test(prefs.apiUrl) ? 'openai' : 'custom-json',
        url: prefs.apiUrl.trim(),
        key,
        model: prefs.apiModel || 'FunAudioLLM/CosyVoice2-0.5B'
      };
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
    const cacheKey = `${cfg.kind}|${cfg.url}|${prefs.voice}|${prefs.apiCustomVoice}|${text}`;
    if (state.prefetchCache.has(cacheKey)) return state.prefetchCache.get(cacheKey);

    let reqInit;
    if (cfg.kind === 'azure') {
      const vName = prefs.apiCustomVoice || styleObj.azureVoice;
      const inner = styleObj.azureStyle
        ? `<mstts:express-as style="${styleObj.azureStyle}" styledegree="1.15"><prosody rate="-3%" pitch="-2%">${escXml(text)}</prosody></mstts:express-as>`
        : `<prosody rate="-2%" pitch="-2%">${escXml(text)}</prosody>`;
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="zh-CN"><voice name="${vName}">${inner}</voice></speak>`;
      reqInit = {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': cfg.key,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3'
        },
        body: ssml
      };
    } else if (cfg.kind === 'openai') {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;
      const modelName = cfg.model || 'FunAudioLLM/CosyVoice2-0.5B';
      const voiceId = prefs.apiCustomVoice || (modelName.includes('CosyVoice2') ? styleObj.cosyVoice : styleObj.azureVoice);
      reqInit = {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelName,
          input: text,
          voice: voiceId,
          response_format: 'mp3',
          speed: 1.0
        })
      };
    } else {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;
      reqInit = {
        method: 'POST',
        headers,
        body: JSON.stringify({ text, voice: prefs.voice, speed: 1.0 })
      };
    }

    const p = fetch(cfg.url, reqInit).then(async r => {
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try {
          const errJson = await r.json();
          msg = errJson?.message || errJson?.error?.message || msg;
        } catch { }
        throw new Error(msg);
      }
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

    const scoreVoice = v => {
      const sig = `${v.name || ''} ${v.voiceURI || ''}`;
      let sc = 0;
      if (/zh[-_]?CN|cmn[-_]?Hans/i.test(v.lang || '')) sc += 25;
      if (/李牧|Li-Mu|Limu|siri_Li-mu|siri_male/i.test(sig)) sc += 120;
      if (/Enhanced|Premium|Natural|优化|增强|高音质/i.test(sig)) sc += 95;
      if (/compact/i.test(v.voiceURI || '') && !/Enhanced|Premium|优化|增强/i.test(sig)) sc -= 20;
      if (styleObj.rank.test(sig)) sc += 35;
      return sc;
    };

    const sorted = [...pool].sort((a, b) => scoreVoice(b) - scoreVoice(a));
    const picked = sorted[0] || pool[0];
    if (picked) state.resolvedVoiceCache.set(styleObj.key, picked);
    return picked;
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
    const targetPitch = isNeuralAppleVoice(chosenVoice) ? (styleObj.neuralPitch || 1.0) : styleObj.pitch;
    const maxTarget = Math.min(state.units.length - 1, state.idx + 2);

    while (state.wsQueuedUpTo < maxTarget) {
      const uIdx = ++state.wsQueuedUpTo;
      const unit = state.units[uIdx];
      if (!unit) break;

      const ut = new SpeechSynthesisUtterance(unit.text);
      try { if (chosenVoice) ut.voice = chosenVoice; } catch { }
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
    } catch (err) {
      if (!state.active || session !== state.session) return;
      toast('语音接口异常：' + (err.message || '连接失败'), 3800);
      state.playing = false;
      state.loading = false;
      syncBarUI();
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

  async function startTTSFromElement(targetParaEl = null, forceBasicFallback = false) {
    if (!book || H.dataset.view !== 'reader') return;
    const isStandalone = typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE;
    const hasCloudPack = isStandalone && typeof window.hasCloudBookAudio === 'function' && window.hasCloudBookAudio(book.id);
    const streamCfg = resolveStreamConfig();

    // 若在 iOS 独立端尚未配置云端大模型密钥，且苹果 WebKit 沙盒屏蔽了李牧（仅剩机械婷婷），直接弹出极简一步激活面板！
    if (isStandalone && !hasCloudPack && !streamCfg && !forceBasicFallback && !hasWebKitExposedMaleNeuralVoice()) {
      openTtsEngineModal({ fromReadButton: true, targetParaEl });
      return;
    }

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
    microSplitStarterUnit(state.units, state.idx);
    syncBarUI();

    if (hasCloudPack) {
      const startPIdx = state.units[state.idx]?.paraIdx || 0;
      const ok = await playCloudPackChapter(session, startPIdx);
      if (ok) return;
    }

    if (streamCfg) {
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
    savePrefs(false);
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
    savePrefs(false);
    syncBarUI();
    if (state.mode === 'cloud-pack' || state.mode === 'stream') {
      audio.playbackRate = prefs.speed;
    } else if (state.playing && state.mode === 'webspeech') {
      startWebSpeechPipeline(++state.session);
    }
  }

  function openTtsEngineModal({ fromReadButton = false, targetParaEl = null } = {}) {
    if (typeof modal !== 'function') return;
    syncPrefsFromCloudIfNewer();
    const curProvider = prefs.provider || 'siliconflow';

    modal('开启超拟人磁性男声', `
      <div style="font-size:.9em;line-height:1.68">
        <p class="muted" style="margin-top:0">
          苹果 iOS 隐私沙盒禁止任何网页读取你下载的 Siri/李牧语音包（对网页仅开放旧版机械女声）。<br/>
          <b>若想直接用刚下载的「李牧」</b>：在系统「设置 → 辅助功能 → 朗读内容」打开<b>朗读屏幕</b>，回书页<b>双指从屏幕顶部向下轻扫</b>即可系统级调用李牧！
        </p>
        <hr class="cloud-hr"/>
        <p style="margin:.4em 0 .55em;font-weight:600">
          在静读内一键开启播音级磁性男声（0.2 秒国内直连 · 免梯子）
        </p>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em">
          <label>语音服务</label>
          <select id="ttsCfgProv" class="inp">
            <option value="siliconflow" ${curProvider === 'siliconflow' ? 'selected' : ''}>硅基流动 · CosyVoice2 磁性男声（推荐）</option>
            <option value="azure" ${curProvider === 'azure' ? 'selected' : ''}>微软 Azure 语音 · 云健深情男声（香港节点）</option>
            <option value="custom" ${curProvider === 'custom' ? 'selected' : ''}>自定义接口（Worker / OpenAI 兼容）</option>
          </select>
        </div>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em">
          <label id="ttsKeyLbl">API 密钥</label>
          <input id="ttsCfgKey" class="inp" type="password" placeholder="粘贴 sk- 开头的硅基流动密钥…" value="${(prefs.apiKey || '').replace(/"/g, '&quot;')}"/>
        </div>
        <div id="ttsAzureRow" class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em" ${curProvider === 'azure' ? '' : 'hidden'}>
          <label>区域代码</label>
          <input id="ttsCfgReg" class="inp" placeholder="eastasia（香港）" value="${(prefs.azureRegion || 'eastasia').replace(/"/g, '&quot;')}"/>
        </div>
        <div id="ttsCustomRows" ${curProvider === 'custom' ? '' : 'hidden'}>
          <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.45em">
            <label>接口地址</label>
            <input id="ttsCfgUrl" class="inp" placeholder="https://.../v1/audio/speech" value="${(prefs.apiUrl || '').replace(/"/g, '&quot;')}"/>
          </div>
          <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.45em">
            <label>模型名</label>
            <input id="ttsCfgModel" class="inp" placeholder="FunAudioLLM/CosyVoice2-0.5B" value="${(prefs.apiModel || 'FunAudioLLM/CosyVoice2-0.5B').replace(/"/g, '&quot;')}"/>
          </div>
        </div>
        <p class="muted" id="ttsProvHint" style="font-size:.82em;margin:.3em 0 .85em">
          手机浏览器打开 <code>cloud.siliconflow.cn</code> 微信/短信注册即送免费额度，新建 API 密钥复制粘贴到上方即可（密钥会自动加密备份至你的私人 Google 云盘，换图标不丢失）。
        </p>
        <div style="display:flex;justify-content:flex-end;gap:.5em;flex-wrap:wrap">
          ${fromReadButton ? `<button type="button" class="btn tiny ghost" id="ttsUseBasicOnce">暂用系统基础音</button>` : `<button type="button" class="btn tiny ghost" id="ttsCfgClear">清除密钥</button>`}
          <button type="button" class="btn tiny" id="ttsCfgSave">${fromReadButton ? '保存并立即朗读' : '保存生效'}</button>
        </div>
      </div>
    `);

    const provSel = document.getElementById('ttsCfgProv');
    const syncRows = () => {
      const p = provSel.value;
      document.getElementById('ttsAzureRow').hidden = p !== 'azure';
      document.getElementById('ttsCustomRows').hidden = p !== 'custom';
      const keyInp = document.getElementById('ttsCfgKey');
      const hint = document.getElementById('ttsProvHint');
      if (p === 'azure') {
        keyInp.placeholder = '粘贴微软 Azure Speech 资源密钥…';
        hint.textContent = '微软 Azure Speech 免费层每月赠送 50 万字神经网络额度，区域选 eastasia（香港）国内延迟仅 ~180ms。';
      } else if (p === 'siliconflow') {
        keyInp.placeholder = '粘贴 sk- 开头的硅基流动密钥…';
        hint.innerHTML = '打开 <code>cloud.siliconflow.cn</code> 注册即送免费额度，复制一枚 <code>sk-...</code> 密钥粘贴即可（自动随你的私人云盘备份）。';
      } else {
        keyInp.placeholder = 'API 密钥（免密 Worker 可留空）';
        hint.textContent = '支持任意兼容 OpenAI /v1/audio/speech 的语音接口或自建 Cloudflare Edge-TTS Worker。';
      }
    };
    provSel.onchange = syncRows;
    syncRows();

    const basicBtn = document.getElementById('ttsUseBasicOnce');
    if (basicBtn) basicBtn.onclick = () => {
      closeModal();
      startTTSFromElement(targetParaEl, true);
    };

    const clrBtn = document.getElementById('ttsCfgClear');
    if (clrBtn) clrBtn.onclick = () => {
      prefs.apiKey = '';
      savePrefs(true);
      clearPrefetchBlobs();
      closeModal();
      toast('已清除云端语音密钥');
    };

    document.getElementById('ttsCfgSave').onclick = () => {
      prefs.provider = provSel.value;
      prefs.apiKey = document.getElementById('ttsCfgKey').value.trim();
      prefs.azureRegion = (document.getElementById('ttsCfgReg')?.value || 'eastasia').trim() || 'eastasia';
      if (prefs.provider === 'custom') {
        prefs.apiUrl = (document.getElementById('ttsCfgUrl')?.value || '').trim();
        prefs.apiModel = (document.getElementById('ttsCfgModel')?.value || 'FunAudioLLM/CosyVoice2-0.5B').trim();
      }
      if (prefs.provider !== 'custom' && !prefs.apiKey) {
        toast('请先粘贴 API 密钥');
        return;
      }
      savePrefs(true);
      clearPrefetchBlobs();
      closeModal();
      toast('已启用超拟人磁性男声');
      if (fromReadButton || state.active) {
        startTTSFromElement(targetParaEl, false);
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
          startTTSFromElement(null, false);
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
          openTtsEngineModal({ fromReadButton: false });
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
