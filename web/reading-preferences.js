'use strict';

let defaultReadingSettings = null;
const preferenceSaves = new Map();
let libraryViewState = {};
const libraryBatchSize = 48;
let libraryShownCount = libraryBatchSize;

function isMobileUnifiedTypography() {
  return (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) || window.innerWidth <= 760;
}

function localBookSettings(bid) {
  try { return JSON.parse(localStorage.getItem('jingdu.book-settings.' + bid) || 'null'); }
  catch { return null; }
}

function applyBookSettings(preferences) {
  defaultReadingSettings ||= { ...S };
  if (isMobileUnifiedTypography()) {
    let globalLocal = null;
    try { globalLocal = JSON.parse(localStorage.getItem('jingdu.settings') || 'null'); } catch {}
    defaultReadingSettings = { ...DEF, ...defaultReadingSettings, ...(globalLocal || {}) };
    S = { ...defaultReadingSettings };
    typeHistory = [];
    keepAnchor = null;
    clearTimeout(queueRestore._t);
    applySettings();
    $('#typeScope').textContent = '所有书统一使用此排版';
    return;
  }
  const custom = localBookSettings(book.id) || preferences?.reading;
  S = { ...DEF, ...defaultReadingSettings, ...(custom || {}) };
  typeHistory = [];
  keepAnchor = null;
  clearTimeout(queueRestore._t);
  applySettings();
  $('#typeScope').textContent = custom ? '本书的排版' : '使用全局默认，调整后仅记住本书';
}

function saveSettings() {
  const settings = { ...S };
  const unifiedMobile = isMobileUnifiedTypography();
  const bid = unifiedMobile ? null : book?.id;
  try {
    localStorage.setItem(bid ? 'jingdu.book-settings.' + bid : 'jingdu.settings', JSON.stringify(settings));
  } catch { toast('浏览器暂时无法记住排版，正在保存到书库'); }
  if (!bid) defaultReadingSettings = settings;
  else $('#typeScope').textContent = '本书的排版';
  const key = bid || 'default';
  clearTimeout(preferenceSaves.get(key));
  preferenceSaves.set(key, setTimeout(async () => {
    preferenceSaves.delete(key);
    try {
      await api(bid ? '/api/book/' + encodeURIComponent(bid) + '/preferences' : '/api/settings', {
        method: 'POST', body: JSON.stringify(bid ? { reading: settings } : settings)
      });
    } catch { /* 本机设置已经保存，下次调整时会再次提交。 */ }
  }, 400));
}

function rememberLibraryView() {
  if (H.dataset.view !== 'library') return;
  libraryViewState = {
    query: $('#libSearch').value, kind: $('#kindFilter').value, sort: $('#libSort').value,
    loaded: libraryShownCount, scroll: scrollY, view: $('#libraryView').value
  };
  try { sessionStorage.setItem('jingdu.library-view', JSON.stringify(libraryViewState)); } catch {}
}

function restoreLibraryControls() {
  try { libraryViewState = JSON.parse(sessionStorage.getItem('jingdu.library-view') || '{}'); } catch {}
  $('#libSearch').value = libraryViewState.query || '';
  $('#kindFilter').value = libraryViewState.kind || '';
  $('#libSort').value = libraryViewState.sort || 'last';
  $('#libraryView').value = libraryViewState.view || 'covers';
  libraryShownCount = Math.max(libraryBatchSize, Number(libraryViewState.loaded) || libraryBatchSize);
}

function restoreLibraryScroll() {
  requestAnimationFrame(() => {
    if (H.dataset.view === 'library') window.scrollTo(0, libraryViewState.scroll || 0);
  });
}

function initReadingPreferences() {
  defaultReadingSettings = { ...S };
  $('#typeUseDefault').onclick = async () => {
    if (!book) return;
    const bid = book.id;
    try {
      await api('/api/book/' + encodeURIComponent(bid) + '/preferences', {
        method: 'POST', body: JSON.stringify({ reading: null })
      });
      localStorage.removeItem('jingdu.book-settings.' + bid);
      if (book?.id !== bid) return;
      const anchor = currentAnchor();
      applyBookSettings({});
      if (anchor) requestAnimationFrame(() => scrollToOffset(anchor.ch, anchor.off));
      toast('本书已恢复全局默认排版');
    } catch (error) { toast(error.message); }
  };
  $('#typeMakeDefault').onclick = async () => {
    const settings = { ...S };
    try {
      await api('/api/settings', { method: 'POST', body: JSON.stringify(settings) });
      defaultReadingSettings = settings;
      localStorage.setItem('jingdu.settings', JSON.stringify(settings));
      toast('已设为其他书的默认排版');
    } catch (error) { toast(error.message); }
  };
  restoreLibraryControls();
  window.addEventListener('pagehide', rememberLibraryView);
}
