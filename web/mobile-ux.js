/* ══════════════ 静读 · 移动端原生级交互体验增强 (mobile-ux.js) ══════════════
 * 针对 iPhone / 窄屏触控深度打磨（桌面宽屏保持原有体验不变）：
 * 1. 手机端独立左右边距系统（0%～34% 全程实时跟手、支持单眼/单手左右不对称调节，且不与电脑大屏 22% 边距互冲）
 * 2. 微信读书式轻点屏幕中央呼出/收起菜单 + 单手轻点上下/左右区域平滑翻屏
 * 3. 大拇指黄金热区底部操控栏（目录 / 笔记 / 书签 / 一键日夜切换 / Aa 排版 + 章节进度滑杆）
 * 4. iOS 底部半屏抽屉（调字号边距时上半屏实时预览正文）+ 按住抽屉头下滑关闭 + 左边缘右滑回书架
 * 5. 书架顶部下拉刷新云端同步 + 封面无裂图平滑显影 + 状态栏色值（theme-color）随纸色/夜色实时同步
 */
'use strict';

(() => {
  const THEME_COLORS = {
    paper: '#f6f3ec',
    black: '#000000'
  };

  const TAP_PREF_KEY = 'jingdu.mobile.tapPage.v2';
  const DAY_THEME_KEY = 'jingdu.mobile.dayTheme';
  const ACTIVE_BOOK_KEY = 'jingdu.mobile.activeBook';
  const MOBILE_PAD_DEF_KEY = 'jingdu.mobile.pad.default';
  const MOBILE_PAD_BOOK_PREFIX = 'jingdu.mobile.pad.book.';
  const MOBILE_GLOBAL_MIGRATED_KEY = 'jingdu.mobile.globalTypeMigrated.v1';
  const MOBILE_PRESETS = {
    comfort: { fs: 19, lh: 1.85, ps: 1.0, weight: 400, track: 0, padL: 5.5, padR: 5.5 },
    large:   { fs: 22, lh: 1.9,  ps: 1.05, weight: 400, track: 0.01, padL: 5.0, padR: 5.0 },
    xl:      { fs: 26, lh: 1.95, ps: 1.1,  weight: 500, track: 0.01, padL: 4.5, padR: 4.5 },
    xxl:     { fs: 30, lh: 2.0,  ps: 1.15, weight: 500, track: 0.02, padL: 3.5, padR: 3.5 },
    reset:   { fs: 19, lh: 1.85, ps: 1.0, weight: 400, track: 0, align: 'left', font: 'sans', theme: 'paper', bg: '', fg: '', ui: 1, imgw: 92, overlap: 2, padL: 5.5, padR: 5.5 }
  };

  const isNarrow = () => window.innerWidth <= 760;

  // 一次性迁移：将手机上之前在单本书里调过的排版提升为手机全局排版，并清空所有单书独立排版残留
  if ((typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) || isNarrow()) {
    try {
      if (!localStorage.getItem(MOBILE_GLOBAL_MIGRATED_KEY)) {
        let promotedBookSet = null;
        let promotedBookPad = null;
        const removeKeys = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!k) continue;
          if (k.startsWith('jingdu.book-settings.')) {
            try {
              const bs = JSON.parse(localStorage.getItem(k) || 'null');
              if (bs && Number(bs.fs) < 34 && bs.font !== 'yahei') promotedBookSet = bs;
            } catch { }
            removeKeys.push(k);
          } else if (k.startsWith(MOBILE_PAD_BOOK_PREFIX)) {
            try {
              const bp = JSON.parse(localStorage.getItem(k) || 'null');
              if (bp && Number.isFinite(bp.padL) && bp.padL <= 34) promotedBookPad = bp;
            } catch { }
            removeKeys.push(k);
          }
        }
        if (promotedBookPad) {
          localStorage.setItem(MOBILE_PAD_DEF_KEY, JSON.stringify(promotedBookPad));
        }
        if (promotedBookSet) {
          const mergedGlobal = {
            ...(JSON.parse(localStorage.getItem('jingdu.settings') || 'null') || {}),
            ...promotedBookSet,
            ...(promotedBookPad || {})
          };
          localStorage.setItem('jingdu.settings', JSON.stringify(mergedGlobal));
          Object.assign(S, mergedGlobal);
          if (typeof defaultReadingSettings !== 'undefined') defaultReadingSettings = { ...S };
        }
        removeKeys.forEach(k => localStorage.removeItem(k));
        localStorage.setItem(MOBILE_GLOBAL_MIGRATED_KEY, '1');
      }
    } catch { }
  }

  /* ── 1. 手机端全局统一左右边距管理（全书库共享同一套手机版式，且不污染电脑大屏边距） ── */
  function readMobilePad() {
    try {
      const def = JSON.parse(localStorage.getItem(MOBILE_PAD_DEF_KEY) || 'null');
      if (def && Number.isFinite(def.padL) && Number.isFinite(def.padR)) return def;
    } catch { }
    return { padL: 5.5, padR: 5.5 };
  }

  function saveMobilePad(padL, padR) {
    try {
      localStorage.setItem(MOBILE_PAD_DEF_KEY, JSON.stringify({ padL, padR }));
    } catch { }
  }

  function syncPadSliderRange() {
    const narrow = isNarrow();
    const maxVal = narrow ? '34' : '46';
    for (const k of ['padL', 'padR']) {
      const inp = document.querySelector(`.ctl[data-k="${k}"] input`);
      if (inp) inp.max = maxVal;
    }
    const fsInp = document.querySelector('.ctl[data-k="fs"] input');
    if (fsInp) fsInp.max = narrow ? '40' : '96';
  }

  function loadMobilePadsIntoState() {
    if (!isNarrow()) return;
    syncPadSliderRange();
    const mp = readMobilePad();
    S.padL = mp.padL;
    S.padR = mp.padR;
    applySettings();
  }

  function initMobileMargins() {
    syncPadSliderRange();

    // 包装 applyBookSettings：在手机上打开任何书都统一套用手机全局左右边距
    if (typeof window.applyBookSettings === 'function') {
      const origApplyBook = window.applyBookSettings;
      window.applyBookSettings = function (preferences) {
        origApplyBook(preferences);
        if (isNarrow()) {
          const mp = readMobilePad();
          S.padL = mp.padL;
          S.padR = mp.padR;
          applySettings();
        }
      };
    }

    // 监听左右边距滑杆拖动：在手机端实时写入手机全局存储（所有书共享）
    for (const k of ['padL', 'padR']) {
      const inp = document.querySelector(`.ctl[data-k="${k}"] input`);
      if (!inp) continue;
      inp.addEventListener('input', () => {
        if (!isNarrow()) return;
        setTimeout(() => {
          saveMobilePad(S.padL, S.padR);
        }, 0);
      });
    }

    // 在手机上点「舒适 / 大字 / 特大 / 超大 / 恢复默认」预设时，套用手机全局字号与边距
    document.querySelectorAll('.preset[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!isNarrow()) return;
        const mp = MOBILE_PRESETS[btn.dataset.preset] || MOBILE_PRESETS.comfort;
        Object.assign(S, mp);
        saveMobilePad(mp.padL, mp.padR);
        applySettings();
        saveSettings();
        queueRestore();
      });
    });

    const undoBtn = document.getElementById('btnUndoType');
    if (undoBtn) {
      undoBtn.addEventListener('click', () => {
        if (isNarrow()) setTimeout(() => saveMobilePad(S.padL, S.padR), 0);
      });
    }

    if (isNarrow()) {
      setTimeout(loadMobilePadsIntoState, 60);
    }
    window.addEventListener('resize', syncPadSliderRange);
  }

  /* ── 2. 状态栏颜色与夜间(黑色)/日间(纸白)一键切换 ── */
  function syncThemeMetaAndNightBtn() {
    const rawTheme = document.documentElement.dataset.theme || 'paper';
    const isDark = rawTheme === 'black' || rawTheme === 'night';
    const color = isDark ? THEME_COLORS.black : THEME_COLORS.paper;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', color);

    const lbl = document.getElementById('mbNightLabel');
    const btn = document.getElementById('mbNight');
    if (lbl) lbl.textContent = isDark ? '日间' : '夜间';
    if (btn) btn.classList.toggle('on', isDark);
  }

  function toggleDayNight() {
    const cur = document.documentElement.dataset.theme || 'paper';
    const isDark = cur === 'black' || cur === 'night';
    const target = isDark ? 'paper' : 'black';
    set('theme', target);
    syncThemeMetaAndNightBtn();
    toast(target === 'black' ? '已切换黑色夜间模式' : '已恢复纸白日间模式', 1400);
  }

  const rootObserver = new MutationObserver(muts => {
    for (const m of muts) {
      if (m.attributeName === 'data-theme') syncThemeMetaAndNightBtn();
      if (m.attributeName === 'data-chrome' && H.dataset.chrome === '1') {
        syncMobileChapterSlider();
      }
      if (m.attributeName === 'data-view' && H.dataset.view === 'reader' && isNarrow()) {
        clearTimeout(syncMobileChapterSlider._initT);
        syncMobileChapterSlider._initT = setTimeout(syncMobileChapterSlider, 120);
      }
    }
  });
  rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-chrome', 'data-view'] });

  /* ── 3. 书架封面无裂图显影回调 ── */
  window.onJingduLibraryRendered = () => {
    document.querySelectorAll('img.cov-img').forEach(img => {
      if (img.complete && img.naturalWidth > 0) img.classList.add('ready');
    });
    if (typeof window.hydrateAllBookImages === 'function') {
      window.hydrateAllBookImages();
    }
  };

  /* ── 4. 大拇指底部操控栏（目录 / 笔记 / 书签 / 夜间 / Aa + 本章%/全书% 进度滑杆） ── */
  function computeMobileDualPct() {
    if (!book || !Array.isArray(book.spine) || !book.spine.length) return { ch: 0, chPct: 0, bookPct: 0 };
    const maxCh = Math.max(0, book.spine.length - 1);
    const a = (typeof currentAnchor === 'function' && currentAnchor()) || { ch: Math.min(maxCh, currentChapter() || 0), off: 0 };
    const ch = Math.max(0, Math.min(maxCh, a.ch || 0));
    const bookPct = Math.max(0, Math.min(100, typeof pctOf === 'function' ? pctOf(ch, a.off || 0) : 0));

    let chPct = (typeof chapPct === 'function' ? chapPct(ch, a.off || 0) : null);
    const art = typeof artOf === 'function' ? artOf(ch) : null;
    if (art) {
      const r = art.getBoundingClientRect();
      const vh = window.innerHeight || 800;
      const tPad = typeof topPad === 'function' ? topPad() : 56;
      const scrollable = r.height - Math.max(120, vh - tPad - 48);
      if (scrollable <= 16) {
        chPct = (a.off || 0) > 0 ? 100 : (chPct ?? 100);
      } else {
        const scrolled = Math.max(0, (tPad + 12) - r.top);
        chPct = Math.max(0, Math.min(100, Math.round((scrolled / scrollable) * 100)));
      }
    }
    if (chPct === null || !Number.isFinite(chPct)) chPct = 0;
    return { ch, chPct, bookPct };
  }

  function syncMobileChapterSlider() {
    if (!book || !Array.isArray(book.spine) || !book.spine.length) return;
    const range = document.getElementById('mbChRange');
    const lbl = document.getElementById('mbChLabel');
    const prevBtn = document.getElementById('mbPrevCh');
    const nextBtn = document.getElementById('mbNextCh');
    if (!range || !lbl) return;

    const max = Math.max(0, book.spine.length - 1);
    const { ch, chPct, bookPct } = computeMobileDualPct();
    range.min = '0';
    range.max = '100';
    range.step = '1';
    range.disabled = false;
    if (document.activeElement !== range) range.value = String(chPct);
    lbl.textContent = `${chPct}% / ${bookPct}%`;
    if (prevBtn) prevBtn.disabled = ch <= 0;
    if (nextBtn) nextBtn.disabled = ch >= max;
  }

  function initMobileBottomBar() {
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.onclick = fn;
    };

    bind('mbToc', () => {
      openPanel('drawerToc');
      requestAnimationFrame(() => {
        document.querySelector('#tocList .toc-item.cur')?.scrollIntoView({ block: 'center' });
      });
    });
    bind('mbNotes', () => openPanel('drawerNotes'));
    bind('mbNight', toggleDayNight);
    bind('mbType', () => {
      syncPadSliderRange();
      openPanel('panelType');
      const scrim = document.getElementById('scrim');
      if (scrim && isNarrow() && !document.getElementById('panelType').hidden) {
        scrim.classList.add('transparent-scrim');
      }
    });

    bind('mbPrevCh', () => {
      if (!book) return;
      pushBack();
      jumpChapter(-1);
      setTimeout(syncMobileChapterSlider, 120);
    });
    bind('mbNextCh', () => {
      if (!book) return;
      pushBack();
      jumpChapter(1);
      setTimeout(syncMobileChapterSlider, 120);
    });

    const range = document.getElementById('mbChRange');
    const lbl = document.getElementById('mbChLabel');
    if (range && lbl) {
      range.addEventListener('input', () => {
        if (!book) return;
        const ch = Math.max(0, Math.min(book.spine.length - 1, currentChapter() || 0));
        const dragChPct = Math.max(0, Math.min(100, +range.value || 0));
        const chChars = Math.max(0, book.spine[ch]?.chars || 0);
        const estOff = Math.round((dragChPct / 100) * Math.max(0, chChars - 1));
        const estBookPct = typeof pctOf === 'function' ? pctOf(ch, estOff) : 0;
        lbl.textContent = `${dragChPct}% / ${estBookPct}%`;
      });
      range.addEventListener('change', async () => {
        if (!book) return;
        const ch = Math.max(0, Math.min(book.spine.length - 1, currentChapter() || 0));
        const dragChPct = Math.max(0, Math.min(100, +range.value || 0));
        const chChars = Math.max(0, book.spine[ch]?.chars || 0);
        const targetOff = Math.round((dragChPct / 100) * Math.max(0, chChars - 1));
        pushBack();
        await goto(ch, targetOff);
        syncMobileChapterSlider();
      });
    }

    const scrim = document.getElementById('scrim');
    if (scrim) {
      new MutationObserver(() => {
        if (scrim.hidden) scrim.classList.remove('transparent-scrim');
      }).observe(scrim, { attributes: true, attributeFilter: ['hidden'] });
    }

    window.addEventListener('scroll', () => {
      if (H.dataset.view === 'reader' && H.dataset.chrome === '1' && isNarrow()) {
        syncMobileChapterSlider();
      }
    }, { passive: true });
  }

  /* ── 5. iOS 视口防双击放大、防双指误触缩放与防横向漂移锁 ── */
  function initIosViewportLock() {
    const inLightbox = el => !!(el && el.closest && el.closest('#lightbox'));
    const shouldLockViewport = () =>
      isNarrow() || (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE);

    // 拦截 iOS WebKit 专有手势缩放（保留点开大图 #lightbox 时的看图缩放）
    for (const evName of ['gesturestart', 'gesturechange', 'gestureend']) {
      document.addEventListener(evName, e => {
        if (shouldLockViewport() && !inLightbox(e.target)) e.preventDefault();
      }, { passive: false });
    }

    // 拦截阅读/书架界面的多指捏合缩放与双击智能放大（Smart Zoom）
    document.addEventListener('touchmove', e => {
      if (shouldLockViewport() && e.touches && e.touches.length > 1 && !inLightbox(e.target)) {
        e.preventDefault();
      }
    }, { passive: false });

    document.addEventListener('dblclick', e => {
      if (shouldLockViewport() && !inLightbox(e.target)) {
        e.preventDefault();
      }
    }, { passive: false });

    // 拦截书架等非阅读正文空白处的快速双击触发 iOS Safari 智能放大
    let lastGlobalTapAt = 0;
    document.addEventListener('touchend', e => {
      if (!e.changedTouches || e.changedTouches.length !== 1 || inLightbox(e.target)) return;
      if (H.dataset.view === 'reader') return; // 阅读页已在翻页手势中精细处理
      const hitCtrl = e.target?.closest?.('a, button, input, select, textarea, label, .card, #ttsMiniBar, #ttsPlayerPage, #ttsPop');
      const now = Date.now();
      if (!hitCtrl && now - lastGlobalTapAt < 340 && e.cancelable) {
        e.preventDefault();
      }
      lastGlobalTapAt = now;
    }, { passive: false });

    // 兜底自愈：一旦任何极端排版或系统弹框引起横向偏移，立即归零锁回纵轴
    const clampScrollX = () => {
      if (window.scrollX !== 0) window.scrollTo(0, window.scrollY);
    };
    window.addEventListener('scroll', clampScrollX, { passive: true });
    window.addEventListener('resize', clampScrollX, { passive: true });
  }

  /* ── 6. 单手触屏阅读手势：默认轻点任意正文仅呼出/收起菜单（不跳动页面）+ 左缘右滑返回 ── */
  let tapPageOn = false;
  try {
    const saved = localStorage.getItem(TAP_PREF_KEY);
    if (saved !== null) tapPageOn = saved === '1';
  } catch { }

  function initTouchReadingGestures() {
    const chk = document.getElementById('optTapPage');
    if (chk) {
      chk.checked = tapPageOn;
      chk.onchange = () => {
        tapPageOn = chk.checked;
        try { localStorage.setItem(TAP_PREF_KEY, tapPageOn ? '1' : '0'); } catch { }
        toast(tapPageOn ? '已开启轻点上下区翻页' : '已关闭轻点翻页（仅保留轻点呼出菜单）');
      };
    }

    let tStart = null;
    let lastPlainTapTime = 0;
    let tapAnimUntil = 0;
    let tapTargetY = 0;

    document.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) { tStart = null; return; }
      const t = e.touches[0];
      tStart = {
        x: t.clientX,
        y: t.clientY,
        time: Date.now(),
        scrollY: window.scrollY,
        duringTapAnim: Date.now() < tapAnimUntil,
        hadSel: !!(window.getSelection()?.toString() || '').trim(),
        target: e.target
      };
    }, { passive: true });

    document.addEventListener('touchend', e => {
      if (!tStart || e.changedTouches.length !== 1) return;
      const start = tStart;
      tStart = null;
      if (H.dataset.view !== 'reader') return;
      if (paragraphEditMode || paragraphEditorOpen() || shareCardOpen()) return;
      if (!$('#modal').hidden || !$('#lightbox').hidden || $('#footnotePreview')?.open) return;
      if (!$('#ttsPlayerPage')?.hidden || !$('#ttsPop')?.hidden) return;

      const t = e.changedTouches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      const now = Date.now();
      const dt = now - start.time;

      // iOS 屏幕最左边缘向右轻滑返回书架
      if (start.x <= 20 && dx >= 78 && Math.abs(dy) < 40 && dt < 500 && !anyPanelOpen()) {
        try { localStorage.removeItem(ACTIVE_BOOK_KEY); } catch { }
        toLibrary();
        return;
      }

      if (anyPanelOpen() || !$('#notePop').hidden || !$('#selTool').hidden) return;
      const scrollMoved = Math.abs(window.scrollY - start.scrollY);
      if (dt > 480 || Math.hypot(dx, dy) > 18 || (!start.duringTapAnim && scrollMoved > 12)) return;
      const nowSel = (window.getSelection()?.toString() || '').trim();
      if (start.hadSel || nowSel) return;

      const hitInteractive = start.target?.closest?.(
        'a, button, input, select, textarea, label, mark.hl, img, table, pre, #topbar, #mobileBar, #ttsMiniBar, #ttsPlayerPage, #ttsPop, #ttsBar, #statusbar, .backjump, .cloud-jump-bar, .drawer'
      );
      if (hitInteractive) return;

      // 快速连续轻点正文空白/段落时（如连点两下快速翻两页），阻止 iOS Safari 触发双击智能放大
      if (now - lastPlainTapTime < 360 && e.cancelable) {
        e.preventDefault();
      }
      lastPlainTapTime = now;

      if (H.dataset.chrome === '1') {
        clearTimeout(chromeT);
        H.dataset.chrome = '0';
        return;
      }

      const vw = window.innerWidth || 390;
      const vh = window.innerHeight || 844;
      const inCenter = (t.clientY >= vh * 0.27 && t.clientY <= vh * 0.70 &&
                        t.clientX >= vw * 0.20 && t.clientX <= vw * 0.80);

      if (!tapPageOn || inCenter) {
        H.dataset.chrome = '1';
        syncMobileChapterSlider();
        clearTimeout(chromeT);
        chromeT = setTimeout(() => {
          if (window.scrollY > 80 && !anyPanelOpen()) H.dataset.chrome = '0';
        }, 8000);
        return;
      }

      const step = Math.max(160, vh - 56 - (S.overlap || 2) * (S.fs || 20) * (S.lh || 1.8));
      const goNext = (t.clientY > vh * 0.70) || (t.clientX > vw * 0.80);
      const baseScroll = now < tapAnimUntil ? tapTargetY : window.scrollY;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - vh);
      tapTargetY = Math.max(0, Math.min(maxScroll, baseScroll + (goNext ? step : -step)));
      tapAnimUntil = now + 340;
      window.scrollTo({ top: tapTargetY, behavior: 'smooth' });
    }, { passive: false });
  }

  /* ── 6. iOS 底部抽屉下滑关闭 + 书架顶部下拉刷新同步 ── */
  function initDrawerSwipeAndPullRefresh() {
    let drStartY = null;
    document.querySelectorAll('.drawer .dr-head').forEach(head => {
      head.addEventListener('touchstart', e => {
        if (!isNarrow() || e.touches.length !== 1) return;
        drStartY = e.touches[0].clientY;
      }, { passive: true });
      head.addEventListener('touchend', e => {
        if (drStartY === null || e.changedTouches.length !== 1) return;
        const dy = e.changedTouches[0].clientY - drStartY;
        drStartY = null;
        if (dy > 48) closePanels();
      }, { passive: true });
    });

    let pullStartY = null;
    let pullArmed = false;
    const hint = document.getElementById('pullRefreshHint');
    if (!hint) return;

    document.addEventListener('touchstart', e => {
      if (H.dataset.view !== 'library' || window.scrollY > 2 || anyPanelOpen() || !$('#modal').hidden) {
        pullStartY = null;
        return;
      }
      if (e.touches.length === 1) {
        pullStartY = e.touches[0].clientY;
        pullArmed = false;
      }
    }, { passive: true });

    document.addEventListener('touchmove', e => {
      if (pullStartY === null || e.touches.length !== 1) return;
      const dy = e.touches[0].clientY - pullStartY;
      if (dy > 26 && window.scrollY <= 0) {
        hint.hidden = false;
        pullArmed = dy > 72;
        hint.textContent = pullArmed ? '↑ 松手立即同步云端书库与进度' : '↓ 继续下拉同步云端进度';
        hint.classList.toggle('armed', pullArmed);
      } else if (dy < 5) {
        hint.hidden = true;
        pullArmed = false;
      }
    }, { passive: true });

    const finishPull = async () => {
      if (pullStartY === null) return;
      pullStartY = null;
      if (!pullArmed) {
        hint.hidden = true;
        return;
      }
      pullArmed = false;
      hint.textContent = '正在与 Google 云盘同步…';
      try {
        if (typeof window.triggerMobilePullSync === 'function') {
          await window.triggerMobilePullSync();
        }
      } finally {
        setTimeout(() => { hint.hidden = true; hint.classList.remove('armed'); }, 500);
      }
    };
    document.addEventListener('touchend', finishPull, { passive: true });
    document.addEventListener('touchcancel', () => { pullStartY = null; hint.hidden = true; }, { passive: true });
  }

  /* ── 7. 极简书卷天头与页角页码 + 冷启动自动续读 + 长按书封快捷菜单 ── */
  function updateMobileImmersiveHud() {
    if (!isNarrow() || H.dataset.view !== 'reader' || !book) return;
    const a = typeof currentAnchor === 'function' ? currentAnchor() : null;
    if (!a) return;
    const sp = book.spine?.[a.ch];
    const art = typeof artOf === 'function' ? artOf(a.ch) : null;
    const headingEl = art?.querySelector('h1, h2, h3');
    let chTitle = sp?.title || '';
    if (!chTitle || /^第\s*\d+\s*[节章]$/.test(chTitle)) {
      const domH = headingEl?.textContent?.trim();
      chTitle = domH ? domH.slice(0, 32) : '';
    }
    const headEl = document.getElementById('mobileReadHead');
    if (headEl) {
      headEl.textContent = chTitle;
      // 遵循纸书装帧规范：章节标题本身仍在视口上半屏可见时，隐去天头章名避免重复
      const hRect = headingEl?.getBoundingClientRect?.();
      const headingVisible = !!(hRect && hRect.bottom > 16 && hRect.top < window.innerHeight * 0.35);
      headEl.classList.toggle('at-head', headingVisible || !chTitle);
    }

    const stLeft = document.getElementById('stChapter');
    const stRight = document.getElementById('stPct');
    const { chPct, bookPct } = computeMobileDualPct();
    if (stLeft) stLeft.textContent = '';
    if (stRight) stRight.textContent = `${chPct}% / ${bookPct}%`;
  }

  function initMobilePolishAndLongPress() {
    // 手机端文案精简，收敛按钮字面噪音
    const syncMobileLabels = () => {
      if (!isNarrow()) return;
      const np = document.getElementById('npText');
      if (np) np.placeholder = '写下此刻的想法…';
      const lbHint = document.getElementById('lbHint');
      if (lbHint) lbHint.textContent = '双指缩放 · 双击还原';
      const compactMap = { note: '批注', copy: '复制', quote: '引文', share: '制卡', find: '搜书' };
      for (const [act, label] of Object.entries(compactMap)) {
        const btn = document.querySelector(`#selTool button[data-act="${act}"]`);
        if (btn) btn.textContent = label;
      }
    };
    syncMobileLabels();
    window.addEventListener('resize', syncMobileLabels);

    // 滚动与进书时刷新沉浸天头与本章剩余分钟数
    let hudRaf = 0;
    window.addEventListener('scroll', () => {
      if (H.dataset.view !== 'reader' || !isNarrow() || hudRaf) return;
      hudRaf = requestAnimationFrame(() => {
        hudRaf = 0;
        updateMobileImmersiveHud();
      });
    }, { passive: true });

    // 记录上次正在读的书（用户主动回书架时清除；被 iOS 杀后台重开时自动回到上次读的那一页）
    const backBtn = document.getElementById('btnBack');
    if (backBtn) {
      backBtn.addEventListener('click', () => {
        try { localStorage.removeItem(ACTIVE_BOOK_KEY); } catch { }
      }, true);
    }

    let enteredReaderOnce = false;
    new MutationObserver(() => {
      if (H.dataset.view === 'reader' && book?.id) {
        enteredReaderOnce = true;
        try { localStorage.setItem(ACTIVE_BOOK_KEY, book.id); } catch { }
        setTimeout(updateMobileImmersiveHud, 80);
        setTimeout(updateMobileImmersiveHud, 450);
      } else if (enteredReaderOnce && H.dataset.view === 'library') {
        try { localStorage.removeItem(ACTIVE_BOOK_KEY); } catch { }
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-view'] });

    // 冷启动自动续读：仅在手机端无 hash 打开首页、非分享导入状态、且该书已缓存在本机时无缝直达
    if ((isNarrow() || (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) && !location.hash && !location.search.includes('shared=1') && !window.__jingduImportingShared) {
      let resumeBid = '';
      try { resumeBid = localStorage.getItem(ACTIVE_BOOK_KEY) || ''; } catch { }
      if (resumeBid) {
        let tries = 0;
        const tryResume = setInterval(() => {
          tries++;
          if (tries > 25 || H.dataset.view === 'reader' || location.hash) {
            clearInterval(tryResume);
            return;
          }
          if (Array.isArray(libraryCache) && libraryCache.length > 0) {
            clearInterval(tryResume);
            const exists = libraryCache.find(x => x.id === resumeBid);
            const cachedOk = typeof window.isMobileBookCached === 'function' ? window.isMobileBookCached(resumeBid) : true;
            if (exists && cachedOk && typeof openBook === 'function') {
              openBook(resumeBid).catch(() => {});
            }
          }
        }, 120);
      }
    }

    // 书架长按封面呼出完整书名、作者、进度与一键置顶/离线缓存菜单
    const grid = document.getElementById('grid');
    if (!grid) return;
    let lpTimer = null;
    let lpStart = null;
    let suppressNextClick = false;
    let suppressClickResetT = null;

    grid.addEventListener('contextmenu', e => {
      if (isNarrow() && e.target.closest('.card')) e.preventDefault();
    });

    window.addEventListener('click', e => {
      if (suppressNextClick) {
        suppressNextClick = false;
        clearTimeout(suppressClickResetT);
        if (e.target?.closest?.('#grid')) {
          e.stopPropagation();
          e.preventDefault();
        }
      }
    }, true);

    grid.addEventListener('touchstart', e => {
      if (!isNarrow() || picking || e.touches.length !== 1) return;
      const card = e.target.closest('.card');
      if (!card) return;
      const t = e.touches[0];
      lpStart = { x: t.clientX, y: t.clientY, bid: card.dataset.id };
      clearTimeout(lpTimer);
      lpTimer = setTimeout(() => {
        const b = (libraryCache || []).find(x => x.id === lpStart?.bid);
        lpStart = null;
        if (!b || H.dataset.view !== 'library' || picking) return;
        suppressNextClick = true;
        clearTimeout(suppressClickResetT);
        suppressClickResetT = setTimeout(() => { suppressNextClick = false; }, 450);
        try { navigator.vibrate?.(12); } catch { }
        openMobileBookSheet(b);
      }, 460);
    }, { passive: true });

    const cancelLp = e => {
      if (!lpStart) return;
      if (e.type === 'touchmove' && e.touches?.length === 1) {
        const dx = e.touches[0].clientX - lpStart.x;
        const dy = e.touches[0].clientY - lpStart.y;
        if (Math.hypot(dx, dy) < 10) return;
      }
      clearTimeout(lpTimer);
      lpStart = null;
    };
    grid.addEventListener('touchmove', cancelLp, { passive: true });
    grid.addEventListener('touchend', cancelLp, { passive: true });
    grid.addEventListener('touchcancel', cancelLp, { passive: true });
  }

  function openMobileBookSheet(b) {
    const cleanTitle = String(b.title || '').replace(/^《(.+)》$/, '$1').trim() || b.title;
    const apiBookPrefix = (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ? './api/book/' : '/api/book/';
    const covHtml = b.cover
      ? `<img src="${apiBookPrefix}${encodeURIComponent(b.id)}/cover?w=360" alt=""/>`
      : esc(cleanTitle).slice(0, 14);
    const words = b.chars > 9999 ? Math.round(b.chars / 10000) + ' 万字' : (b.chars || 0) + ' 字';
    const progTxt = b.progress > 0 ? `已读 ${b.progress}%` : '未读';
    const isStandalone = typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE;
    const isCached = typeof window.isMobileBookCached === 'function' ? window.isMobileBookCached(b.id) : !!b.cached;
    const canEvictCache = isStandalone && isCached && !b.mobilePendingUpload;

    modal('', `
      <div class="book-sheet-meta" id="bsHeaderOpen" role="button" tabindex="0">
        <div class="book-sheet-cov">${covHtml}</div>
        <div class="book-sheet-info">
          <div class="book-sheet-title" id="bsDisplayTitle">${esc(cleanTitle)}</div>
          ${b.author ? `<div class="book-sheet-author">${esc(b.author)}</div>` : ''}
          <div class="book-sheet-stats">
            <span>${words}</span>
            <span>${progTxt}</span>
            ${b.notes ? `<span>${b.notes} 条笔记</span>` : ''}
            ${isStandalone && isCached ? `<span>已缓存</span>` : ''}
          </div>
        </div>
      </div>

      <div class="wx-sheet-list" id="bsMainActions">
        <button type="button" class="wx-sheet-item" id="bsTogglePin">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5M9 3h6l1 7 3 2v2H5v-2l3-2z"/></svg>
          <span>${b.pinned ? '取消置顶' : '置顶'}</span>
        </button>
        <button type="button" class="wx-sheet-item" id="bsRenameBtn">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3zM13.5 6.5l3 3"/></svg>
          <span>修改书名</span>
        </button>
        ${canEvictCache ? `
        <button type="button" class="wx-sheet-item" id="bsUncacheBtn">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.2 3.6l-4.1 5.6M9.4 7.6l6.8 5M9.4 7.6l-4.7 6a1.5 1.5 0 0 0 .3 2.2l4.5 3.3a1.5 1.5 0 0 0 2.2-.3l4.5-6.2M7.1 16.5l2-2.5M9.5 18.3l2-2.5"/></svg>
          <span>清理离线缓存</span>
        </button>` : ''}
        <button type="button" class="wx-sheet-item danger" id="bsDeleteBtn">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9.5 3.5h5M6.5 7l.9 12a1.6 1.6 0 0 0 1.6 1.5h6a1.6 1.6 0 0 0 1.6-1.5L17.5 7"/></svg>
          <span>删除</span>
        </button>
      </div>

      <div class="wx-sheet-subpanel" id="bsRenamePanel" hidden>
        <label class="wx-sheet-field">
          <span>书名</span>
          <input type="text" class="inp" id="bsTitleInput" value="${esc(cleanTitle)}" maxlength="200"/>
        </label>
        <label class="wx-sheet-field">
          <span>作者（选填）</span>
          <input type="text" class="inp" id="bsAuthorInput" value="${esc(b.author || '')}" maxlength="100" placeholder="可留空"/>
        </label>
        <div class="wx-sheet-subbtns">
          <button type="button" class="btn ghost" id="bsRenameCancel">取消</button>
          <button type="button" class="btn" id="bsRenameSave">保存</button>
        </div>
      </div>

      <div class="wx-sheet-subpanel" id="bsDeletePanel" hidden>
        <p class="wx-sheet-del-tip">确定从书架删除《${esc(cleanTitle)}》？<br/><span>读书笔记与划线会完整保留${isStandalone ? '，同步后电脑端将移入回收站' : '，可在回收站恢复'}。</span></p>
        <div class="wx-sheet-subbtns">
          <button type="button" class="btn ghost" id="bsDeleteCancel">取消</button>
          <button type="button" class="btn danger-solid" id="bsDeleteConfirm">确认删除</button>
        </div>
      </div>
    `);
    const modalHeadTitle = document.querySelector('#modal .dr-head span');
    if (modalHeadTitle && !modalHeadTitle.textContent) modalHeadTitle.textContent = '书籍操作';
    if (typeof window.hydrateAllBookImages === 'function') window.hydrateAllBookImages();

    const mainList = document.getElementById('bsMainActions');
    const renamePanel = document.getElementById('bsRenamePanel');
    const deletePanel = document.getElementById('bsDeletePanel');

    const headerOpen = document.getElementById('bsHeaderOpen');
    if (headerOpen) headerOpen.onclick = () => {
      closeModal();
      openBook(b.id).catch(err => toast(err.message, 4000));
    };

    const pinBtn = document.getElementById('bsTogglePin');
    if (pinBtn) pinBtn.onclick = async () => {
      const want = !b.pinned;
      closeModal();
      try {
        await api('/api/books/pin', { method: 'POST', body: JSON.stringify({ ids: [b.id], pinned: want }) });
        await loadLibrary();
        toast(want ? '已置顶' : '已取消置顶');
      } catch (err) { toast(err.message); }
    };

    const renameBtn = document.getElementById('bsRenameBtn');
    const titleInput = document.getElementById('bsTitleInput');
    const authorInput = document.getElementById('bsAuthorInput');
    if (renameBtn && mainList && renamePanel) {
      renameBtn.onclick = () => {
        mainList.hidden = true;
        renamePanel.hidden = false;
        setTimeout(() => { titleInput?.focus(); titleInput?.select?.(); }, 40);
      };
    }
    const renameCancel = document.getElementById('bsRenameCancel');
    if (renameCancel) renameCancel.onclick = () => {
      renamePanel.hidden = true;
      mainList.hidden = false;
    };
    const doSaveRename = async () => {
      const nextTitle = (titleInput?.value || '').trim();
      const nextAuthor = (authorInput?.value || '').trim();
      if (!nextTitle) { toast('书名不能为空'); titleInput?.focus(); return; }
      const saveBtn = document.getElementById('bsRenameSave');
      if (saveBtn) saveBtn.disabled = true;
      try {
        await api('/api/book/' + encodeURIComponent(b.id) + '/rename', {
          method: 'POST',
          body: JSON.stringify({ title: nextTitle, author: nextAuthor })
        });
        closeModal();
        await loadLibrary();
        toast('已修改书名');
      } catch (err) {
        if (saveBtn) saveBtn.disabled = false;
        toast(err.message || '修改失败', 4000);
      }
    };
    const renameSave = document.getElementById('bsRenameSave');
    if (renameSave) renameSave.onclick = doSaveRename;
    if (titleInput) titleInput.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); doSaveRename(); } };

    const uncacheBtn = document.getElementById('bsUncacheBtn');
    if (uncacheBtn) uncacheBtn.onclick = async () => {
      uncacheBtn.disabled = true;
      try {
        await api('/api/book/' + encodeURIComponent(b.id) + '/uncache', { method: 'POST', body: '{}' });
        try {
          if (localStorage.getItem(ACTIVE_BOOK_KEY) === b.id) localStorage.removeItem(ACTIVE_BOOK_KEY);
        } catch { }
        closeModal();
        await loadLibrary();
        toast('已清理本书离线缓存');
      } catch (err) {
        uncacheBtn.disabled = false;
        toast(err.message || '清理失败', 4000);
      }
    };

    const delBtn = document.getElementById('bsDeleteBtn');
    if (delBtn && mainList && deletePanel) {
      delBtn.onclick = () => {
        mainList.hidden = true;
        deletePanel.hidden = false;
      };
    }
    const delCancel = document.getElementById('bsDeleteCancel');
    if (delCancel) delCancel.onclick = () => {
      deletePanel.hidden = true;
      mainList.hidden = false;
    };
    const delConfirm = document.getElementById('bsDeleteConfirm');
    if (delConfirm) delConfirm.onclick = async () => {
      delConfirm.disabled = true;
      try {
        await api('/api/book/' + encodeURIComponent(b.id), { method: 'DELETE' });
        try {
          if (localStorage.getItem(ACTIVE_BOOK_KEY) === b.id) localStorage.removeItem(ACTIVE_BOOK_KEY);
        } catch { }
        closeModal();
        await loadLibrary();
        toast(isStandalone ? '已从书架删除' : '已移到回收站');
      } catch (err) {
        delConfirm.disabled = false;
        toast(err.message || '删除失败', 4000);
      }
    };
  }

  /* ── 启动初始化 ── */
  initIosViewportLock();
  initMobileMargins();
  syncThemeMetaAndNightBtn();
  initMobileBottomBar();
  initTouchReadingGestures();
  initDrawerSwipeAndPullRefresh();
  initMobilePolishAndLongPress();
})();
