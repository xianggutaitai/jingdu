'use strict';

// 每个页面写自己的队列项。其他页面可以重试这些幂等提交，不会覆盖队列。
const noteOutboxPrefix = 'jingdu.notes.pending.';
const noteWriter = crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random();
const volatileNoteOutbox = new Map();
let notesDirty = 0;
let notesSavePromise = null;
let noteSaveError = '';
let noteStorageFailed = false;
let noteBackupWarning = '';

function readNoteOutbox() {
  const entries = new Map(volatileNoteOutbox);
  try {
    const badKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(noteOutboxPrefix)) continue;
      try {
        const value = JSON.parse(localStorage.getItem(key) || 'null');
        if (value?.bid && Array.isArray(value.items) && Array.isArray(value.deleted)) {
          entries.set(key, value);
        } else {
          badKeys.push(key);
        }
      } catch {
        badKeys.push(key);
      }
    }
    for (const bk of badKeys) {
      try { localStorage.removeItem(bk); } catch { }
    }
  } catch { noteStorageFailed = true; }
  return entries;
}

function mergePendingNotes(serverNotes, bid) {
  const items = new Map(), deleted = new Map();
  const sources = [serverNotes, ...[...readNoteOutbox().values()].filter(entry => entry.bid === bid)];
  for (const source of sources) {
    for (const item of source.items || []) {
      const old = items.get(item.id);
      if (!old || (item.mt || item.ts || 0) >= (old.mt || old.ts || 0)) items.set(item.id, item);
    }
    for (const item of source.deleted || []) {
      if ((item.mt || 0) >= (deleted.get(item.id)?.mt || 0)) deleted.set(item.id, item);
    }
  }
  return {
    items: [...items.values()].filter(item => (deleted.get(item.id)?.mt ?? -1) < (item.mt || item.ts || 0)),
    deleted: [...deleted.values()]
  };
}

function updateNoteSaveStatus() {
  const entries = [...readNoteOutbox().values()];
  notesDirty = book ? entries.filter(entry => entry.bid === book.id).length : 0;
  const status = $('#noteSaveStatus');
  if (!status) return;
  status.textContent = noteStorageFailed && entries.length
    ? '本机草稿保存失败，请保持页面打开并重试'
    : noteSaveError && entries.length ? '待保存到书库 · ' + noteSaveError
    : entries.length ? '本机已保存 · 正在同步到书库' : noteBackupWarning || '已保存到书库';
  status.classList.toggle('error', !!entries.length && (!!noteSaveError || noteStorageFailed));
  $('#noteRetry').hidden = entries.length === 0;
}

function touchNotes(slow = false) {
  if (!book) return;
  const key = noteOutboxPrefix + noteWriter + '.' + book.id;
  const payload = JSON.stringify({
    bid: book.id, title: book.title, items: notes, deleted: tombstones,
    contentRevision: book.contentRevision || 0, token: Date.now() + '-' + Math.random()
  });
  const value = JSON.parse(payload);
  volatileNoteOutbox.set(key, value);
  try {
    localStorage.setItem(key, payload);
    volatileNoteOutbox.delete(key);
    noteStorageFailed = false;
  } catch { noteStorageFailed = true; }
  noteSaveError = '';
  updateBadge();
  updateNoteSaveStatus();
  if (slow) saveNotesTyping();
  else saveNotes();
}

async function persistNotes() {
  while (notesSavePromise) await notesSavePromise;
  // 本轮只处理当前快照，编辑期间新增的版本由其保存事件继续提交。
  const pending = readNoteOutbox();
  if (!pending.size) { updateNoteSaveStatus(); return; }
  notesSavePromise = (async () => {
    for (const [key, entry] of pending) {
      const latest = readNoteOutbox().get(key);
      if (!latest || latest.token !== entry.token) continue;
      try {
        const result = await api('/api/book/' + encodeURIComponent(entry.bid) + '/notes', {
          method: 'POST', body: JSON.stringify(entry)
        });
        if (!Array.isArray(result.items)) throw new Error('保存响应不完整，请重试');
        if (readNoteOutbox().get(key)?.token === entry.token) {
          try { localStorage.removeItem(key); } catch { noteStorageFailed = true; }
          volatileNoteOutbox.delete(key);
        }
        noteSaveError = '';
        noteBackupWarning = result.backupWarning || '';
        if (book?.id === entry.bid) {
          const before = JSON.stringify(notes);
          const merged = mergePendingNotes(result, entry.bid);
          notes = merged.items;
          tombstones = merged.deleted;
          updateNoteSaveStatus();
          if (!notesDirty && result.contentRevision !== (book.contentRevision || 0) && !paragraphEditorOpen()) {
            await refreshEditedReader(result.contentRevision);
          } else if (JSON.stringify(notes) !== before) {
            adoptNotes(notes);
          }
        }
      } catch (error) {
        noteSaveError = error.message;
        if (offline) break;
      }
    }
  })();
  try { await notesSavePromise; }
  finally { notesSavePromise = null; updateNoteSaveStatus(); }
}

function initNoteSync() {
  $('#noteRetry').onclick = () => persistNotes();
  window.addEventListener('online', () => persistNotes());
  window.addEventListener('focus', () => persistNotes());
  window.addEventListener('storage', event => {
    if (event.key?.startsWith(noteOutboxPrefix)) updateNoteSaveStatus();
  });
  const beaconFlushPendingNotes = () => {
    for (const entry of readNoteOutbox().values()) {
      try {
        const body = new Blob([JSON.stringify(entry)], { type: 'application/json' });
        navigator.sendBeacon?.('/api/book/' + encodeURIComponent(entry.bid) + '/notes', body);
      } catch { }
    }
  };
  window.addEventListener('pagehide', beaconFlushPendingNotes);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE) {
        persistNotes();
      } else {
        beaconFlushPendingNotes();
      }
    } else {
      persistNotes();
    }
  });
  window.addEventListener('beforeunload', event => {
    if (volatileNoteOutbox.size) { event.preventDefault(); event.returnValue = ''; }
  });
  updateNoteSaveStatus();
  persistNotes();
}
