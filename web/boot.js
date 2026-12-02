/* ══════════════ 静读 · 首屏按需与非阻塞引导加载器 (boot.js) ══════════════
 * - 电脑桌面端：不加载听书 (tts.js 124KB)、手机本地导入 (mobile-import.js 51KB) 与窄屏手势模块；
 * - 手机独立 PWA 端：不加载桌面改文/插图编辑器与宿主机备份模块；
 * - 金句制卡模块 (share-card.js + share-card.css)：双端均在首次点击「制卡」时秒级懒加载；
 * - 所有核心脚本通过 async=false 并行下载、严格保序执行，首屏书架渲染零阻塞。
 */
'use strict';

(() => {
  const VER = '32';
  const isStandalone = !!window.JINGDU_CLOUD_ONLY ||
    document.querySelector('meta[name="jingdu-cloud-only"]')?.content === '1';
  window.IS_CLOUD_STANDALONE = isStandalone;
  const basePrefix = isStandalone ? './web/' : '/web/';

  // 1. 金句制卡模块按需懒加载桩
  let shareLoadPromise = null;
  window.shareCardOpen = () => !!document.querySelector('#shareCard')?.open;
  window.initShareCard = () => {};
  window.__loadShareCardModule = () => {
    if (shareLoadPromise) return shareLoadPromise;
    shareLoadPromise = new Promise((resolve, reject) => {
      if (!document.querySelector('link[data-jd-share-css]')) {
        const lk = document.createElement('link');
        lk.rel = 'stylesheet';
        lk.href = `${basePrefix}share-card.css?v=${VER}`;
        lk.dataset.jdShareCss = '1';
        document.head.appendChild(lk);
      }
      const sc = document.createElement('script');
      sc.src = `${basePrefix}share-card.js?v=${VER}`;
      sc.onload = () => {
        try { window.initShareCard?.(); } catch { }
        resolve();
      };
      sc.onerror = err => {
        shareLoadPromise = null;
        reject(err);
      };
      document.head.appendChild(sc);
    });
    return shareLoadPromise;
  };
  window.openShareCard = async sel => {
    const prevOpen = window.openShareCard;
    await window.__loadShareCardModule();
    if (window.openShareCard !== prevOpen) {
      window.openShareCard(sel);
    }
  };

  // 2. 手机独立端免加载桌面改文/备份模块，提供轻量安全空桩保持 app.js 零分支开销
  if (isStandalone) {
    window.chapterRevisions = new Map();
    window.paragraphEditMode = false;
    window.imageInsertionMode = false;
    window.paragraphEditorOpen = () => false;
    window.setParagraphEditMode = () => {};
    window.setImageInsertionMode = () => {};
    window.closeParagraphEditor = () => {};
    window.openParagraphEditor = () => {};
    window.initParagraphEditor = () => {};
    window.refreshEditedReader = async () => {
      if (typeof window.book !== 'undefined' && window.book && typeof window.openBook === 'function') {
        await window.openBook(window.book.id, true);
      }
    };
    window.showReadingBackups = () => {};
    window.previewImport = () => {};
    for (const sel of ['#selEditParagraph', '#btnEditText', '#editBar', '#paragraphEditor', '#imageEditor']) {
      document.querySelector(sel)?.remove();
    }
  }

  function appendOrderedScript(relName, customVer) {
    const s = document.createElement('script');
    s.async = false;
    s.src = `${basePrefix}${relName}?v=${customVer || VER}`;
    document.head.appendChild(s);
    return s;
  }

  if (isStandalone) {
    // 手机独立 PWA：仅加载离线存储、云同步、阅读核心、听书、微信导入与触屏交互
    for (const [name, v] of [
      ['cloud-store.js', VER],
      ['cloud.js', VER],
      ['notes-sync.js', VER],
      ['reading-preferences.js', '12'],
      ['search.js', VER],
      ['navigation.js', VER],
      ['app.js', VER],
      ['tts.js', VER],
      ['mobile-import.js', VER],
      ['mobile-ux.js', VER],
    ]) {
      appendOrderedScript(name, v);
    }
  } else {
    // 本地服务端模式（PC 桌面宽屏不加载移动端听书与手势模块，避免触控屏笔记本上拦截鼠标双击/三击选段）
    const isMobileViewport = window.innerWidth <= 760;
    const desktopScripts = [
      ['cloud-store.js', VER],
      ['cloud.js', VER],
      ['editor.js', VER],
      ['image-editor.js', VER],
      ['notes-sync.js', VER],
      ['reading-preferences.js', '12'],
      ['search.js', VER],
      ['backups.js', VER],
      ['navigation.js', VER],
      ['import-preview.js', VER],
      ['app.js', VER],
    ];
    if (isMobileViewport) {
      desktopScripts.push(['tts.js', VER], ['mobile-ux.js', VER]);
    } else {
      // 桌面宽屏默认跳过 155KB 移动端脚本；若后续窗口缩窄至手机宽度则动态补挂一次
      let mobileLazyLoaded = false;
      const onResizeCheck = () => {
        if (!mobileLazyLoaded && window.innerWidth <= 760) {
          mobileLazyLoaded = true;
          window.removeEventListener('resize', onResizeCheck);
          appendOrderedScript('tts.js', VER);
          appendOrderedScript('mobile-ux.js', VER);
        }
      };
      window.addEventListener('resize', onResizeCheck, { passive: true });
    }
    for (const [name, v] of desktopScripts) {
      appendOrderedScript(name, v);
    }
  }
})();
