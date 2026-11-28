/* ══════════════ 静读 · 手机端超拟人磁性男声听书引擎 (tts.js v5) ══════════════
 * 专为 Google 与 Microsoft 官方语音服务打造（告别国内平台繁琐实名认证，且彻底绕开苹果 WebKit 语音沙盒）：
 * 1. 默认首推 Google AI Studio · Gemini 超拟人语音（`gemini-2.5-flash-preview-tts`，Charon / Orus / Iapetus）：
 *    直接使用同步云盘的同一个 Google 账号一键生成 `AIza...` 密钥，零实名、免绑卡、免费层绝不欠费，内置 24kHz PCM->WAV 无损封装与低频长段智能切分；
 * 2. 内置微软 Microsoft Azure Speech 香港节点（`eastasia`，每月 50 万字免费，国内直连 ~0.18s）`zh-CN-YunjianNeural` 有声书演播男声；
 * 3. 内置 Google Cloud Text-to-Speech（`cmn-CN-Chirp3-HD-Charon` / `Orus` / `Puck`）极速高并发语音合成；
 * 4. 密钥保存后自动随私人 Google 云盘 `state.json` 同步备份，换图标/清缓存永不丢失；原生保调实时变速（preservesPitch）。
 */
'use strict';

(() => {
  const isMobileTtsEnv = () =>
    (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ||
    window.innerWidth <= 760 ||
    ('ontouchstart' in window) ||
    navigator.maxTouchPoints > 0;

  const PREF_KEY = 'jingdu.tts.prefs.v5';
  const VOICE_STYLES = [
    {
      key: 'yunjian',
      label: '磁性男声',
      geminiVoice: 'Charon',                         // Google Gemini 低沉磁性男声
      gcloudVoice: 'cmn-CN-Chirp3-HD-Charon',        // Google Cloud Chirp3-HD 磁性男声
      gcloudFallback: 'cmn-CN-Wavenet-B',
      azureVoice: 'zh-CN-YunjianNeural',             // 微软云健 · 深情有声书男声
      azureStyle: 'narration-relaxed',
      pitch: 0.96,
      neuralPitch: 1.0,
      rateMul: 0.96,
      rank: /李牧|Li-Mu|Limu|siri_male|Yunjian|Reed|Kangkang|Male|男/i
    },
    {
      key: 'yunyang',
      label: '低沉醇厚',
      geminiVoice: 'Orus',                           // Google Gemini 沉稳醇厚男声
      gcloudVoice: 'cmn-CN-Chirp3-HD-Orus',          // Google Cloud Chirp3-HD 醇厚男声
      gcloudFallback: 'cmn-CN-Wavenet-C',
      azureVoice: 'zh-CN-YunyangNeural',             // 微软云扬 · 沉稳儒雅男声
      azureStyle: 'narration-professional',
      pitch: 0.98,
      neuralPitch: 1.0,
      rateMul: 0.98,
      rank: /李牧|Li-Mu|Limu|Eddy|Yunyang|Yunxi|Reed|Male|男/i
    },
    {
      key: 'brian',
      label: '沉稳温润',
      geminiVoice: 'Iapetus',                        // Google Gemini 清朗温润男声
      gcloudVoice: 'cmn-CN-Chirp3-HD-Puck',          // Google Cloud Chirp3-HD 温润男声
      gcloudFallback: 'cmn-CN-Wavenet-B',
      azureVoice: 'en-US-BrianMultilingualNeural',   // 微软 Brian · 中英双语低男中音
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
    provider: 'google', // 'google' | 'azure' | 'gcloud' | 'custom'
    apiKey: '',
    azureRegion: 'eastasia',
    apiUrl: '',
    apiModel: '',
    apiCustomVoice: '',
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
      if (!['google', 'azure', 'gcloud', 'custom'].includes(prefs.provider)) {
        prefs.provider = 'google';
      }
    }
  } catch { }

  function syncPrefsFromCloudIfNewer() {
    if (typeof window.getCloudTtsConfig !== 'function') return;
    const remote = window.getCloudTtsConfig();
    if (remote && typeof remote === 'object' && remote.apiKey && (remote._mt || 0) > (prefs._mt || 0)) {
      prefs = { ...prefs, ...remote };
      if (!['google', 'azure', 'gcloud', 'custom'].includes(prefs.provider)) {
        prefs.provider = 'google';
      }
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
    geminiModelName: 'gemini-2.5-flash-preview-tts',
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

  function base64ToUint8Array(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    const bin = atob(clean);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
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
    view.setUint32(16, 16, true);             // Subchunk1Size (PCM)
    view.setUint16(20, 1, true);              // AudioFormat = 1 (PCM)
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

  function splitParagraphSentences(text, maxLen = 72) {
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

  function currentChunkTargetLen() {
    const cfg = resolveStreamConfig();
    // Google Gemini 免费层限速约 10 次/分钟：按 240 字自然大段合成（每段约可听 45～55 秒，1 分钟仅请求 1 次），既绝不触碰免费限流，上下文语调情感也更饱满！
    if (cfg && cfg.kind === 'google-gemini') return 240;
    return 72;
  }

  function microSplitStarterUnit(units, startIdx) {
    const u = units[startIdx];
    const cfg = resolveStreamConfig();
    const isGemini = cfg && cfg.kind === 'google-gemini';
    const maxFirst = isGemini ? 46 : 22;
    if (!u || u.text.length <= maxFirst) return;
    const re = isGemini
      ? /^(.{10,46}?[。！？；，,.;!?…])\s*(.+)$/
      : /^(.{5,22}?[，、。！？；：,.;!?…])\s*(.+)$/;
    const m = u.text.match(re);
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
    const maxLen = currentChunkTargetLen();
    const units = [];
    const paras = [];
    blocks.forEach((el, pIdx) => {
      const cleaned = cleanTextForSpeech(el.textContent || '');
      if (!cleaned || !/[\u4e00-\u9fa5A-Za-z0-9]/.test(cleaned)) return;
      paras.push({ el, pIdx, text: cleaned });
      const chunks = splitParagraphSentences(cleaned, maxLen);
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

  function registerBlobUrl(blob) {
    const url = URL.createObjectURL(blob);
    state.blobUrls.push(url);
    if (state.blobUrls.length > 24) {
      try { URL.revokeObjectURL(state.blobUrls.shift()); } catch { }
    }
    return url;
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
    if (!(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) {
      return { kind: 'lan-server', url: '/api/tts', key: '' };
    }
    return null;
  }

  async function requestGoogleGeminiAudioBlob(text, key, voiceName) {
    const callModel = async modelId => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`;
      return fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key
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
      });
    };

    let r = await callModel(state.geminiModelName);
    if (r.status === 404 && state.geminiModelName !== 'gemini-2.5-flash-tts') {
      state.geminiModelName = 'gemini-2.5-flash-tts';
      r = await callModel(state.geminiModelName);
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data?.error?.message || ('Google Gemini HTTP ' + r.status);
      throw new Error(msg);
    }
    const part = data?.candidates?.[0]?.content?.parts?.find(p => p?.inlineData?.data);
    if (!part?.inlineData?.data) {
      throw new Error('Google Gemini 未返回音频数据');
    }
    const mime = String(part.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000');
    const rawBytes = base64ToUint8Array(part.inlineData.data);
    if (/L16|pcm/i.test(mime)) {
      const rateMatch = mime.match(/rate=(\d+)/i);
      const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
      return pcm16ToWavBlob(rawBytes, sampleRate || 24000, 1);
    }
    return new Blob([rawBytes], { type: mime || 'audio/mpeg' });
  }

  async function requestGoogleCloudAudioBlob(text, key, styleObj) {
    const callVoice = async vName => fetch('https://texttospeech.googleapis.com/v1/text:synthesize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key
      },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: 'cmn-CN', name: vName },
        audioConfig: { audioEncoding: 'MP3' }
      })
    });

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

  function fetchChunkBlobUrl(text) {
    const cfg = resolveStreamConfig();
    if (!cfg) return Promise.reject(new Error('no-stream-endpoint'));
    const styleObj = currentVoiceStyle();
    const cacheKey = `${cfg.kind}|${cfg.url || ''}|${prefs.voice}|${prefs.apiCustomVoice}|${text}`;
    if (state.prefetchCache.has(cacheKey)) return state.prefetchCache.get(cacheKey);

    let blobPromise;
    if (cfg.kind === 'google-gemini') {
      const vName = prefs.apiCustomVoice || styleObj.geminiVoice;
      blobPromise = requestGoogleGeminiAudioBlob(text, cfg.key, vName);
    } else if (cfg.kind === 'google-cloud') {
      blobPromise = requestGoogleCloudAudioBlob(text, cfg.key, styleObj);
    } else if (cfg.kind === 'azure') {
      const vName = prefs.apiCustomVoice || styleObj.azureVoice;
      const inner = styleObj.azureStyle
        ? `<mstts:express-as style="${styleObj.azureStyle}" styledegree="1.15"><prosody rate="-3%" pitch="-2%">${escXml(text)}</prosody></mstts:express-as>`
        : `<prosody rate="-2%" pitch="-2%">${escXml(text)}</prosody>`;
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="zh-CN"><voice name="${vName}">${inner}</voice></speak>`;
      blobPromise = fetch(cfg.url, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': cfg.key,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3'
        },
        body: ssml
      }).then(async r => {
        if (!r.ok) throw new Error('Microsoft Azure HTTP ' + r.status);
        return r.blob();
      });
    } else if (cfg.kind === 'openai') {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;
      blobPromise = fetch(cfg.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model || 'tts-1',
          input: text,
          voice: prefs.apiCustomVoice || styleObj.azureVoice,
          response_format: 'mp3',
          speed: 1.0
        })
      }).then(async r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      });
    } else {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.key) headers['Authorization'] = 'Bearer ' + cfg.key;
      blobPromise = fetch(cfg.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text, voice: prefs.voice, speed: 1.0 })
      }).then(async r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      });
    }

    const p = blobPromise.then(blob => registerBlobUrl(blob)).catch(err => {
      state.prefetchCache.delete(cacheKey);
      throw err;
    });
    state.prefetchCache.set(cacheKey, p);
    return p;
  }

  function prefetchAhead() {
    if (state.mode !== 'stream') return;
    const cfg = resolveStreamConfig();
    const aheadCount = (cfg && cfg.kind === 'google-gemini') ? 1 : 3;
    for (let k = 1; k <= aheadCount; k++) {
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
      toast('语音服务连接提示：' + (err.message || '请检查网络或密钥'), 4200);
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
    const curProvider = ['google', 'azure', 'gcloud', 'custom'].includes(prefs.provider) ? prefs.provider : 'google';

    modal('开启 Google / 微软磁性男声', `
      <div style="font-size:.9em;line-height:1.68">
        <p style="margin:0 0 .65em">
          一次绑定 Google 或微软官方语音服务，此后每次只需点右上角 <b>🎧</b> 即可直接畅听富有感情的超拟人磁性男声（密钥自动加密备份至你的私人 Google 云盘）。
        </p>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em">
          <label>语音引擎</label>
          <select id="ttsCfgProv" class="inp">
            <option value="google" ${curProvider === 'google' ? 'selected' : ''}>Google Gemini 超拟人男声（推荐 · 免实名免绑卡免费）</option>
            <option value="azure" ${curProvider === 'azure' ? 'selected' : ''}>Microsoft 微软 Azure · 云健磁性男声（香港极速）</option>
            <option value="gcloud" ${curProvider === 'gcloud' ? 'selected' : ''}>Google Cloud · Chirp3-HD 高清男声</option>
            <option value="custom" ${curProvider === 'custom' ? 'selected' : ''}>自定义兼容接口</option>
          </select>
        </div>
        <div class="ctl row" style="grid-template-columns:5.2em 1fr;margin-bottom:.5em">
          <label id="ttsKeyLbl">API 密钥</label>
          <input id="ttsCfgKey" class="inp" type="password" placeholder="粘贴 AIza 开头的 Google API Key…" value="${(prefs.apiKey || '').replace(/"/g, '&quot;')}"/>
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
            <input id="ttsCfgModel" class="inp" placeholder="tts-1" value="${(prefs.apiModel || '').replace(/"/g, '&quot;')}"/>
          </div>
        </div>
        <p class="muted" id="ttsProvHint" style="font-size:.82em;margin:.3em 0 .85em"></p>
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
      if (p === 'google') {
        keyInp.placeholder = '粘贴 AIza 开头的 Google AI Studio 密钥…';
        hint.innerHTML = '用你现有的 Google 账号打开 <code>aistudio.google.com/apikey</code>（<b>零实名认证、无需绑信用卡、100% 免费不欠费</b>），点 <b>Create API key</b> 复制粘贴即可（使用时保持与同步 Google 云盘相同的网络环境）。';
      } else if (p === 'azure') {
        keyInp.placeholder = '粘贴微软 Azure Speech 资源密钥…';
        hint.textContent = '微软 Azure 语音服务免费层（F0）每月赠送 50 万字神经网络额度，区域填 eastasia（香港）国内延迟仅约 0.2 秒。';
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
        prefs.apiModel = (document.getElementById('ttsCfgModel')?.value || '').trim();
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
