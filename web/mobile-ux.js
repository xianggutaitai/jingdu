/* ══════════════ 静读 · 移动端原生级交互体验增强 (mobile-ux.js) ══════════════
 * 针对 iPhone / 窄屏触控深度打磨（桌面宽屏保持原有体验不变）：
 * 1. 书架「继续阅读」一键直达横卡 + 顶部下拉刷新云端同步 + 封面无裂图平滑显影
 * 2. 微信读书式轻点屏幕中央呼出/收起菜单 + 单手轻点上下/左右区域平滑翻屏
 * 3. 大拇指黄金热区底部操控栏（目录 / 笔记 / 书签 / 一键日夜切换 / Aa 排版 + 章节进度滑杆）
 * 4. iOS 底部半屏抽屉（调字号时上半屏实时预览正文）+ 按住抽屉头下滑关闭 + 左边缘右滑回书架
 * 5. 状态栏色值（theme-color）随纸色/夜色实时同步，消除 iOS 灵动岛/刘海色差割裂感
 */
'use strict';

(() => {
  const THEME_COLORS = {
    paper: '#f7f4ee',
    warm: '#f4e8d0',
    green: '#d3e5d3',
    white: '#ffffff',
    night: '#181b20',
    black: '#000000'
  };

  const TAP_PREF_KEY = 'jingdu.mobile.tapPage';
  const DAY_THEME_KEY = 'jingdu.mobile.dayTheme';
  const isNarrow = () => window.innerWidth <= 760;

  /* ── 1. 状态栏颜色与夜间/日间一键切换 ── */
  function syncThemeMetaAndNightBtn() {
    const theme = document.documentElement.dataset.theme || 'paper';
    const isDark = theme === 'night' || theme === 'black';
    const color = theme === 'custom'
      ? (S.bg || '#f7f4ee')
      : (THEME_COLORS[theme] || '#f7f4ee');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', color);

    const lbl = document.getElementById('mbNightLabel');
    const btn = document.getElementById('mbNight');
    if (lbl) lbl.textContent = isDark ? '日间' : '夜间';
    if (btn) btn.classList.toggle('on', isDark);

    if (!isDark && theme !== 'custom') {
      try { localStorage.setItem(DAY_THEME_KEY, theme); } catch { }
    }
  }

  function toggleDayNight() {
    const cur = document.documentElement.dataset.theme || 'paper';
    const isDark = cur === 'night' || cur === 'black';
    let target = 'night';
    if (isDark) {
      try { target = localStorage.getItem(DAY_THEME_KEY) || 'paper'; } catch { target = 'paper'; }
      if (target === 'night' || target === 'black') target = 'paper';
    } else {
      try { localStorage.setItem(DAY_THEME_KEY, cur); } catch { }
      target = 'night';
    }
    set('theme', target);
    syncThemeMetaAndNightBtn();
    toast(target === 'night' ? '已切换夜间护眼模式' : '已恢复日间阅读模式', 1400);
  }

  // 监听 html[data-theme] 与 data-view 变化，实时同步状态栏色值和底栏状态
  const rootObserver = new MutationObserver(muts => {
    for (const m of muts) {
      if (m.attributeName === 'data-theme') syncThemeMetaAndNightBtn();
      if (m.attributeName === 'data-chrome' && H.dataset.chrome === '1') {
        syncMobileChapterSlider();
      }
      if (m.attributeName === 'data-view') {
        if (H.dataset.view === 'reader' && isNarrow()) {
          // 刚进入阅读页时短暂展示状态后收起顶底栏，留出全屏纯净纸面
          clearTimeout(syncMobileChapterSlider._initT);
          syncMobileChapterSlider._initT = setTimeout(() => {
            syncMobileChapterSlider();
          }, 120);
        }
      }
    }
  });
  rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-chrome', 'data-view'] });

  /* ── 2. 书架「继续阅读」快捷横卡 + 封面兜底激活 ── */
  function renderContinueReadingCard() {
    const box = document.getElementById('continueReading');
    if (!box) return;
    const q = (document.getElementById('libSearch')?.value || '').trim();
    if (!isNarrow() || picking || q || !Array.isArray(libraryCache) || !libraryCache.length) {
      box.hidden = true;
      return;
    }
    // 找最近有阅读时间戳或有进度的书
    const recent = [...libraryCache]
      .filter(b => (b.last || 0) > 0 || (b.progress || 0) > 0)
      .sort((a, b) => (b.last || 0) - (a.last || 0) || (b.progress || 0) - (a.progress || 0))[0];

    if (!recent) {
      box.hidden = true;
      return;
    }

    const apiPrefix = (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) ? './api/book/' : '/api/book/';
    const covHtml = recent.cover
      ? `<div class="fallback">${esc(recent.title).slice(0, 6)}</div><img class="cov-img" src="${apiPrefix}${encodeURIComponent(recent.id)}/cover?w=360" alt="" onload="this.classList.add('ready')" onerror="this.classList.remove('ready')"/>`
      : `<div class="fallback">${esc(recent.title).slice(0, 6)}</div>`;

    box.hidden = false;
    box.innerHTML = `
      <div class="cc-cov">${covHtml}</div>
      <div class="cc-info">
        <div class="cc-eyebrow">继续阅读 · 已读 ${recent.progress || 0}%</div>
        <div class="cc-title">${esc(recent.title)}</div>
        <div class="cc-bar"><i style="width:${recent.progress || 0}%"></i></div>
      </div>
      <span class="cc-arrow">继续 ›</span>
    `;
    box.onclick = () => openBook(recent.id);
  }

  window.onJingduLibraryRendered = () => {
    renderContinueReadingCard();
    // 对浏览器已完成缓存的图片立即补加 .ready
    document.querySelectorAll('img.cov-img').forEach(img => {
      if (img.complete && img.naturalWidth > 0) img.classList.add('ready');
    });
    if (typeof window.hydrateAllBookImages === 'function') {
      window.hydrateAllBookImages();
    }
  };
  window.addEventListener('resize', () => {
    if (H.dataset.view === 'library') renderContinueReadingCard();
  });

  /* ── 3. 大拇指底部操控栏（目录 / 笔记 / 书签 / 夜间 / Aa + 章节滑杆） ── */
  function syncMobileChapterSlider() {
    if (!book || !Array.isArray(book.spine) || !book.spine.length) return;
    const range = document.getElementById('mbChRange');
    const lbl = document.getElementById('mbChLabel');
    const prevBtn = document.getElementById('mbPrevCh');
    const nextBtn = document.getElementById('mbNextCh');
    if (!range || !lbl) return;

    const max = Math.max(0, book.spine.length - 1);
    const ch = Math.max(0, Math.min(max, currentChapter() || 0));
    range.max = String(max);
    range.disabled = max === 0;
    if (document.activeElement !== range) range.value = String(ch);
    const title = book.spine[ch]?.title || `第 ${ch + 1} 节`;
    lbl.textContent = `${ch + 1} / ${book.spine.length} · ${title}`;
    if (prevBtn) prevBtn.disabled = ch <= 0;
    if (nextBtn) nextBtn.disabled = ch >= max;
  }

  function initMobileBottomBar() {
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.onclick = fn;
    };

    bind('mbToc', () => openPanel('drawerToc'));
    bind('mbNotes', () => openPanel('drawerNotes'));
    bind('mbMark', () => openPanel('drawerMarks'));
    bind('mbNight', toggleDayNight);
    bind('mbType', () => {
      openPanel('panelType');
      // 窄屏打开排版半屏面板时保持上方正文清晰可见，方便边拖边看字号变化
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
        const idx = +range.value;
        const title = book.spine[idx]?.title || `第 ${idx + 1} 节`;
        lbl.textContent = `跳至 ${idx + 1} / ${book.spine.length} · ${title}`;
      });
      range.addEventListener('change', async () => {
        if (!book) return;
        const idx = +range.value;
        pushBack();
        await goto(idx, 0);
        syncMobileChapterSlider();
      });
    }

    // 当任何面板关闭时清理透明遮罩标记
    const scrim = document.getElementById('scrim');
    if (scrim) {
      new MutationObserver(() => {
        if (scrim.hidden) scrim.classList.remove('transparent-scrim');
      }).observe(scrim, { attributes: true, attributeFilter: ['hidden'] });
    }

    // 滚动更新章节时同步底部滑杆读数
    window.addEventListener('scroll', () => {
      if (H.dataset.view === 'reader' && H.dataset.chrome === '1' && isNarrow()) {
        syncMobileChapterSlider();
      }
    }, { passive: true });
  }

  /* ── 4. 单手触屏阅读手势：轻点中央呼出菜单 + 轻点上下/左右翻屏 + 左缘右滑返回 ── */
  let tapPageOn = true;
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
    document.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) { tStart = null; return; }
      const t = e.touches[0];
      tStart = {
        x: t.clientX,
        y: t.clientY,
        time: Date.now(),
        scrollY: window.scrollY,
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

      const t = e.changedTouches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      const dt = Date.now() - start.time;

      // 手势 A：iOS 风格屏幕最左边缘向右轻滑 -> 返回书架
      if (start.x <= 22 && dx >= 78 && Math.abs(dy) < 44 && dt < 500 && !anyPanelOpen()) {
        toLibrary();
        return;
      }

      // 若有面板/气泡/选择工具条正打开，不触发正文点按翻页
      if (anyPanelOpen() || !$('#notePop').hidden || !$('#selTool').hidden) return;

      // 判定是否为干净的短按（排除滑动滚屏、长按选词）
      if (dt > 290 || Math.hypot(dx, dy) > 12 || Math.abs(window.scrollY - start.scrollY) > 8) return;
      const nowSel = (window.getSelection()?.toString() || '').trim();
      if (start.hadSel || nowSel) return;

      // 点击链接、高亮划线、正文插图、固定栏或返回胶囊时保持原有行为
      const hitInteractive = start.target?.closest?.(
        'a, button, input, select, textarea, label, mark.hl, img, #topbar, #mobileBar, #statusbar, .backjump, .cloud-jump-bar, .drawer'
      );
      if (hitInteractive) return;

      // 若菜单栏当前展开着，轻点正文任意处立即收起菜单进入沉浸阅读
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
        // 手机上主动点开菜单时给足 8 秒操作时间，避免手指刚伸过去就自动缩回
        chromeT = setTimeout(() => {
          if (window.scrollY > 80 && !anyPanelOpen()) H.dataset.chrome = '0';
        }, 8000);
        return;
      }

      // 单手轻点翻屏：下方或右侧 = 下一屏；上方或左侧 = 上一屏（保留重叠行）
      const step = Math.max(160, vh - 56 - (S.overlap || 2) * (S.fs || 20) * (S.lh || 1.8));
      const goNext = (t.clientY > vh * 0.70) || (t.clientX > vw * 0.80);
      window.scrollBy({ top: goNext ? step : -step, behavior: 'smooth' });
    }, { passive: true });
  }

  /* ── 5. iOS 底部抽屉下滑关闭 + 书架顶部下拉刷新同步 ── */
  function initDrawerSwipeAndPullRefresh() {
    // 5a. 按住抽屉标题栏下滑关闭抽屉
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

    // 5b. 书架顶部下拉刷新云盘同步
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

  /* ── 启动初始化 ── */
  syncThemeMetaAndNightBtn();
  initMobileBottomBar();
  initTouchReadingGestures();
  initDrawerSwipeAndPullRefresh();
  if (H.dataset.view === 'library') renderContinueReadingCard();
})();
