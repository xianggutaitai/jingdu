/* ══════════════ 静读 · 磁性男声听书引擎 (tts.js) ══════════════
 * 设计理念：克制、静雅、富有呼吸感与情感张力。
 * - 平时完全隐形；开启后仅在页面下方浮现一枚温润胶囊条，逐段淡彩伴读并自动跨章续播。
 * - 电脑端与局域网实时流式合成 Microsoft Neural 磁性男声（云健/云扬/双语 Brian），双段后台预取零卡顿。
 * - 支持一键将本书磁性男声打包上传至 Google 云盘，让 iPhone 端锁屏/离线同样畅享录音棚级人声；
 *   尚未生成云端语音包的书籍在手机独立端亦支持自定义云语音接口或本机男声即时兜底朗读。
 */
'use strict';

(() => {
  const PREF_KEY = 'jingdu.tts.prefs.v1';
  const VOICE_LIST = [
    ['yunjian', '磁性深情'],
    ['yunyang', '温润醇厚'],
    ['brian', '双语低音']
  ];
  const SPEEDS = [0.9, 1.0, 1.15, 1.3, 1.5];

  let prefs = { voice: 'yunjian', speed: 1.0, endpoint: '' };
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
    mode: 'stream',     // 'stream' | 'cloud-pack' | 'webspeech'
    session: 0,
    ch: 0,
    units: [],          // [{ paraEl, paraIdx, text }]
    idx: 0,
    prefetchCache: new Map(), // key -> Promise<string(blobUrl)>
    blobUrls: [],
    packCues: [],
    packParas: [],
    lastHighlightedEl: null,
    userScrolledAt: 0,
    packPollTimer: null,
    wsKeepAlive: null,
  };

  const audio = new Audio();
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');

  function cleanTextForSpeech(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/\[\s*\d{1,3}\s*\]|〔\s*\d{1,3}\s*〕|【\s*注\s*\d*\s*】|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/g, '')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/——+/g, '，')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function splitIntoBreathChunks(text, maxLen = 210) {
    if (text.length <= maxLen) return [text];
    const parts = text.split(/(?<=[。！？；!?;])\s*/);
    const out = [];
    let cur = '';
    for (const p of parts) {
      if (!p) continue;
      if (cur && (cur.length + p.length) > maxLen) {
        out.push(cur.trim());
        cur = p;
      } else {
        cur += p;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out.length ? out : [text.slice(0, maxLen)];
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
      const chunks = splitIntoBreathChunks(cleaned);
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

  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !book) return;
    try {
      const sp = book.spine?.[state.ch];
      const apiPrefix = (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ? './api/book/' : '/api/book/';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: sp?.title || book.title || '静读听书',
        artist: book.author || '静读 · 磁性男声',
        album: book.title || '静读',
        artwork: book.cover ? [{ src: `${apiPrefix}${encodeURIComponent(book.id)}/cover?w=360`, sizes: '360x360', type: 'image/jpeg' }] : []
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
    if (vBtn) {
      const vName = (VOICE_LIST.find(x => x[0] === prefs.voice) || VOICE_LIST[0])[1];
      vBtn.textContent = state.mode === 'webspeech' ? '本机男声' : vName;
    }
    const sBtn = document.getElementById('ttsSpeedBtn');
    if (sBtn) sBtn.textContent = (Number.isInteger(prefs.speed) ? prefs.speed.toFixed(1) : String(prefs.speed)) + 'x';

    const syncBtn = document.getElementById('ttsCloudPackBtn');
    if (syncBtn) {
      syncBtn.hidden = !!(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE);
    }
  }

  function canUseLiveNeuralEndpoint() {
    if (!(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) return '/api/tts';
    if (prefs.endpoint && /^https:\/\//i.test(prefs.endpoint)) return prefs.endpoint;
    return '';
  }

  function fetchChunkBlobUrl(text) {
    const endpoint = canUseLiveNeuralEndpoint();
    if (!endpoint) return Promise.reject(new Error('no-live-endpoint'));
    const key = `${prefs.voice}|${prefs.speed}|${text}`;
    if (state.prefetchCache.has(key)) return state.prefetchCache.get(key);

    const p = fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: prefs.voice, speed: prefs.speed })
    }).then(async r => {
      if (!r.ok) throw new Error('语音合成异常 HTTP ' + r.status);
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

  function pickBestLocalMaleVoice() {
    if (typeof speechSynthesis === 'undefined') return null;
    const voices = speechSynthesis.getVoices() || [];
    const zh = voices.filter(v => /^(zh|cmn)/i.test(v.lang || ''));
    if (!zh.length) return voices[0] || null;
    const malePat = /Yunjian|Yunyang|Yunxi|Kangkang|Li-Mu|Limu|Reed|Eddy|Rocko|Yu-shu|WanLung|YunJhe|Male|男/i;
    const enhanced = zh.find(v => malePat.test(v.name) && /Enhanced|Premium|Natural|优化|高音质/i.test(v.name));
    if (enhanced) return enhanced;
    const anyMale = zh.find(v => malePat.test(v.name));
    return anyMale || zh[0];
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

    const ut = new SpeechSynthesisUtterance(unit.text);
    const v = pickBestLocalMaleVoice();
    if (v) ut.voice = v;
    ut.lang = v?.lang || 'zh-CN';
    ut.rate = Math.max(0.7, Math.min(1.8, prefs.speed * 0.97));
    ut.pitch = 0.9;

    ut.onend = () => {
      clearInterval(state.wsKeepAlive);
      if (!state.active || session !== state.session || !state.playing) return;
      state.idx++;
      setTimeout(() => {
        if (state.active && session === state.session && state.playing) playViaWebSpeech(session);
      }, 160);
    };
    ut.onerror = () => {
      clearInterval(state.wsKeepAlive);
      if (!state.active || session !== state.session || !state.playing) return;
      state.idx++;
      if (state.idx < state.units.length) playViaWebSpeech(session);
      else stopTTS();
    };
    speechSynthesis.speak(ut);
    // iOS Safari 长句防假死唤醒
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
      audio.playbackRate = 1.0; // 语速已在服务端神经网络韵律层自然合成，音调不变尖！
      await audio.play();
      state.loading = false;
      state.playing = true;
      syncBarUI();
      updateMediaSession();
      prefetchAhead();
    } catch {
      if (!state.active || session !== state.session) return;
      // 无服务端连接时平滑降级为本机男声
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
      if (!ok) playCurrentStreamUnit(session);
    } else if (state.mode === 'webspeech') {
      playViaWebSpeech(session);
    } else {
      playCurrentStreamUnit(session);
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

    // 1. 手机独立端优先检测是否已有同步下来的 Google 云盘神经网络磁性男声包
    if (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE && typeof window.hasCloudBookAudio === 'function' && window.hasCloudBookAudio(book.id)) {
      const startPIdx = units[state.idx]?.paraIdx || 0;
      const ok = await playCloudPackChapter(session, startPIdx);
      if (ok) return;
    }

    // 2. 电脑本地 / 局域网 / 自定义云语音接口：直接流式播放神经网络磁性男声
    if (canUseLiveNeuralEndpoint()) {
      state.mode = 'stream';
      await playCurrentStreamUnit(session);
      return;
    }

    // 3. 兜底本机男声（首次轻提示可在电脑端一键同步云健神经网络男声包到云盘）
    state.mode = 'webspeech';
    if (!sessionStorage.getItem('jingdu.tts.cloudTipShown')) {
      sessionStorage.setItem('jingdu.tts.cloudTipShown', '1');
      toast('正在使用本机男声 · 在电脑端听书栏点「存至手机」可同步深情神经网络男声', 3800);
    }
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
    if (state.mode === 'webspeech') {
      playViaWebSpeech(session);
      return;
    }
    playCurrentStreamUnit(session);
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
    if (state.mode === 'webspeech') playViaWebSpeech(session);
    else playCurrentStreamUnit(session);
  }

  function cycleVoice() {
    if (state.mode === 'webspeech' && (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) {
      const custom = prompt('可填入自定义 HTTPS 神经网络语音接口地址（留空则使用手机本机男声；或直接在电脑端听书条点「存至手机」同步云健磁性男声）：', prefs.endpoint || '');
      if (custom !== null) {
        prefs.endpoint = custom.trim();
        savePrefs();
        if (prefs.endpoint) {
          state.mode = 'stream';
          clearPrefetchBlobs();
          if (state.playing) resumeTTS();
        }
      }
      return;
    }
    const curPos = VOICE_LIST.findIndex(x => x[0] === prefs.voice);
    const nextVoice = VOICE_LIST[(curPos + 1) % VOICE_LIST.length];
    prefs.voice = nextVoice[0];
    savePrefs();
    clearPrefetchBlobs();
    toast('已切换音色：' + nextVoice[1], 1400);
    syncBarUI();
    if (state.playing && state.mode === 'stream') {
      playCurrentStreamUnit(++state.session);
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
      if (state.mode === 'webspeech') playViaWebSpeech(++state.session);
      else playCurrentStreamUnit(++state.session);
    }
  }

  async function triggerCloudAudioPack() {
    if (!book) return;
    const btn = document.getElementById('ttsCloudPackBtn');
    try {
      const st = await api('/api/book/' + encodeURIComponent(book.id) + '/tts-pack', {
        method: 'POST',
        body: JSON.stringify({ voice: prefs.voice })
      });
      toast('开始在后台合成整书磁性男声并上传至 Google 云盘…', 3200);
      clearInterval(state.packPollTimer);
      const bid = book.id;
      const updateBtn = s => {
        if (!btn) return;
        if (s.running) {
          btn.textContent = `合成 ${s.done}/${s.total}`;
          btn.disabled = true;
        } else {
          btn.disabled = false;
          btn.textContent = s.error ? '重试传云端' : '✓ 已存手机';
          if (!s.error) toast(s.phase || '有声书包已上传至 Google 云盘！', 3500);
          else toast(s.phase, 4000);
        }
      };
      updateBtn(st);
      state.packPollTimer = setInterval(async () => {
        try {
          const cur = await api('/api/book/' + encodeURIComponent(bid) + '/tts-pack');
          updateBtn(cur);
          if (!cur.running) clearInterval(state.packPollTimer);
        } catch {
          clearInterval(state.packPollTimer);
        }
      }, 2000);
    } catch (e) {
      toast(e.message || '启动云端语音打包失败', 3500);
    }
  }

  function initTTS() {
    if (typeof speechSynthesis !== 'undefined') {
      try { speechSynthesis.getVoices(); } catch { }
    }

    const topBtn = document.getElementById('btnTts');
    if (topBtn) {
      topBtn.onclick = () => {
        if (state.active) stopTTS();
        else {
          if (typeof closePanels === 'function') closePanels();
          if (window.innerWidth <= 760) H.dataset.chrome = '0';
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
    bind('ttsCloudPackBtn', triggerCloudAudioPack);
    bind('ttsClose', stopTTS);

    // 听书开启期间，双击任意正文段落可直接跳到该段开始朗读（保留单击呼出菜单与长按划线）
    document.getElementById('doc')?.addEventListener('dblclick', e => {
      if (!state.active) return;
      if (e.target.closest('a, button, mark.hl, img')) return;
      const p = e.target.closest('h1, h2, h3, h4, p, blockquote, li');
      if (p) {
        e.preventDefault();
        startTTSFromElement(p);
      }
    });

    // 记录用户主动滚动，3 秒内不抢夺用户视线
    window.addEventListener('touchmove', () => { state.userScrolledAt = Date.now(); }, { passive: true });
    window.addEventListener('wheel', () => { state.userScrolledAt = Date.now(); }, { passive: true });

    // 退回书架时自动停止朗读
    new MutationObserver(() => {
      if (H.dataset.view !== 'reader' && state.active) stopTTS();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-view'] });

    // 桌面快捷键 L（Listen）一键开启/暂停听书
    window.addEventListener('keydown', e => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
      if (H.dataset.view !== 'reader' || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() === 'l') {
        e.preventDefault();
        if (!state.active) startTTSFromElement();
        else if (state.playing) pauseTTS();
        else resumeTTS();
      }
    });
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initTTS);
  } else {
    initTTS();
  }
})();
