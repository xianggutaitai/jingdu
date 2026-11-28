'use strict';

let defaultReadingSettings = null;
const preferenceSaves = new Map();
let libraryViewState = {};
const libraryBatchSize = 48;
let libraryShownCount = libraryBatchSize;
const PC_UNIFIED_MIGRATED_KEY = 'jingdu.pc.unifiedTypeMigrated.v1';

// 电脑端与手机端在各自设备内均实行「全书库统一版式」：任意一本书里调整排版，同设备所有书同步生效（双端之间互不污染）
function purgeLegacyPerBookSettings() {
  try {
    const rm = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('jingdu.book-settings.')) rm.push(k);
    }
    rm.forEach(k => localStorage.removeItem(k));
  } catch {}
}

function applyBookSettings() {
  defaultReadingSettings ||= { ...S };
  let globalLocal = null;
  try { globalLocal = JSON.parse(localStorage.getItem('jingdu.settings') || 'null'); } catch {}
  defaultReadingSettings = { ...DEF, ...defaultReadingSettings, ...(globalLocal || {}) };
  S = { ...defaultReadingSettings };
  typeHistory = [];
  keepAnchor = null;
  clearTimeout(queueRestore._t);
  applySettings();
  const scopeEl = $('#typeScope');
  if (scopeEl) scopeEl.textContent = '所有书统一使用此排版';
}

function saveSettings() {
  const settings = { ...S };
  try {
    localStorage.setItem('jingdu.settings', JSON.stringify(settings));
  } catch { toast('浏览器暂时无法记住排版，正在保存到书库'); }
  defaultReadingSettings = settings;
  const key = 'default';
  clearTimeout(preferenceSaves.get(key));
  preferenceSaves.set(key, setTimeout(async () => {
    preferenceSaves.delete(key);
    try {
      await api('/api/settings', {
        method: 'POST', body: JSON.stringify(settings)
      });
    } catch { /* 本机设置已经保存，下次调整时会再次提交。 */ }
  }, 320));
}

function rememberLibraryView() {
  if (H.dataset.view !== 'library') return;
  libraryViewState = {
    query: $('#libSearch').value, kind: $('#kindFilter').value, sort: $('#libSort').value,
    loaded: libraryShownCount, scroll: scrollY
  };
  try { sessionStorage.setItem('jingdu.library-view', JSON.stringify(libraryViewState)); } catch {}
}

function restoreLibraryControls() {
  try { libraryViewState = JSON.parse(sessionStorage.getItem('jingdu.library-view') || '{}'); } catch {}
  $('#libSearch').value = libraryViewState.query || '';
  $('#kindFilter').value = libraryViewState.kind || '';
  const savedSort = libraryViewState.sort;
  $('#libSort').value = ['last', 'added', 'title'].includes(savedSort) ? savedSort : 'last';
  libraryShownCount = Math.max(libraryBatchSize, Number(libraryViewState.loaded) || libraryBatchSize);
}

function restoreLibraryScroll() {
  requestAnimationFrame(() => {
    if (H.dataset.view === 'library') window.scrollTo(0, libraryViewState.scroll || 0);
  });
}

function initReadingPreferences() {
  purgeLegacyPerBookSettings();
  defaultReadingSettings = { ...S };
  const useDefBtn = $('#typeUseDefault');
  if (useDefBtn) useDefBtn.hidden = true;
  const makeDefBtn = $('#typeMakeDefault');
  if (makeDefBtn) makeDefBtn.hidden = true;
  restoreLibraryControls();
  window.addEventListener('pagehide', rememberLibraryView);
}
