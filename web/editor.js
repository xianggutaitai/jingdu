'use strict';

let paragraphEditMode = false;
let paragraphEdit = null;
let editReloading = false;
const chapterRevisions = new Map();
let paragraphOpenRequest = 0;

function paragraphEditorOpen() { return !!paragraphEdit || !!imageEdit; }
function editDraftKey(bid, ch, pid) { return 'jingdu.edit.' + bid + '.' + ch + '.' + pid; }

function setParagraphEditMode(on) {
  setImageInsertionMode(false);
  paragraphEditMode = !!on;
  H.dataset.editing = on ? '1' : '0';
  $('#btnEditText').classList.toggle('on', !!on);
  $('#btnEditText').setAttribute('aria-pressed', String(!!on));
  $('#editBar').hidden = !on;
  if (on) { closePanels(); closeNotePop(); clearSelTool(); showChrome(); }
}

function editStatus(message, error = false) {
  $('#editStatus').textContent = message;
  $('#editStatus').classList.toggle('error', error);
}

function rememberEditDraft() {
  if (!paragraphEdit) return;
  const ed = paragraphEdit;
  ed.dirty = $('#editText').value !== ed.detail.text || ed.restore !== null;
  $('#editPreviewText').textContent = $('#editText').value;
  try {
    if (ed.dirty) localStorage.setItem(ed.key, JSON.stringify({ text: $('#editText').value, time: Date.now() }));
    else localStorage.removeItem(ed.key);
    ed.draftSaved = true;
  } catch { ed.draftSaved = false; }
}

function closeParagraphEditor() {
  if (!paragraphEdit || paragraphEdit.saving) return;
  rememberEditDraft();
  if (paragraphEdit.dirty && !paragraphEdit.draftSaved && !confirm('草稿无法保存在浏览器里。确定关闭并放弃这次输入吗？')) return;
  const ed = paragraphEdit;
  paragraphEdit = null;
  $('#paragraphEditor').hidden = true;
  document.body.classList.remove('editing-dialog');
  const safePid = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(ed.pid) : ed.pid;
  const target = artOf(ed.ch)?.querySelector('[data-jd-edit="' + safePid + '"]');
  if (target) { target.tabIndex = -1; target.focus({ preventScroll: true }); }
  if (ed.dirty) toast('未保存的文字已留作本机草稿，再打开这一段可以取回', 3500);
}

function fillParagraphEditor(detail, keepInput = false) {
  const ed = paragraphEdit;
  ed.detail = detail;
  $('#editOriginal').textContent = detail.text;
  $('#editText').value = keepInput ? $('#editText').value : detail.text;
  ed.restore = null;
  const select = $('#editVersion');
  select.replaceChildren(new Option('当前保存版本', 'current'), new Option('导入时的原段落（含原格式）', '0'));
  detail.history.forEach(v => select.add(new Option(new Date(v.time * 1000).toLocaleString() + ' · 版本 ' + v.revision, String(v.revision))));
  $('#editProtected').replaceChildren();
  $('#editProtectedHint').hidden = !detail.protected.length;
  detail.protected.forEach(item => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn tiny ghost';
    button.textContent = item.token + ' ' + item.label;
    button.title = '在光标处插入这个保留标记';
    button.onclick = () => {
      const input = $('#editText');
      if (input.value.includes(item.token)) return editStatus('文字里已经有 ' + item.token + '，可以剪切后移动位置');
      input.setRangeText(item.token, input.selectionStart, input.selectionEnd, 'end');
      ed.restore = null; rememberEditDraft(); input.focus();
    };
    $('#editProtected').append(button);
  });
  $('#editReload').hidden = true;
  $('#editPreview').hidden = true;
  $('#editPreviewButton').setAttribute('aria-expanded', 'false');
  $('#editPreviewText').textContent = $('#editText').value;
}

async function openParagraphEditor(ch, pid) {
  if (!book || paragraphEditorOpen()) return;
  const bid = book.id;
  const request = ++paragraphOpenRequest;
  const safeOpenPid = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(pid) : pid;
  const target = artOf(ch)?.querySelector('[data-jd-edit="' + safeOpenPid + '"]');
  const targetTop = target?.getBoundingClientRect().top;
  const wasEditMode = paragraphEditMode;
  clearSelTool(); closeNotePop(); window.getSelection()?.removeAllRanges();
  try {
    const detail = await api('/api/book/' + encodeURIComponent(bid) + '/edit/' + ch + '/' + pid);
    if (!book || book.id !== bid || request !== paragraphOpenRequest || paragraphEditorOpen()) return;
    paragraphEdit = { bid, ch, pid, detail, restore: null, dirty: false, saving: false,
      key: editDraftKey(bid, ch, pid), draftSaved: true, targetTop, wasEditMode };
    $('#editLocation').textContent = book.title + ' · ' + (book.spine[ch]?.title || '第 ' + (ch + 1) + ' 节');
    fillParagraphEditor(detail);
    $('#editDraft').hidden = true;
    try {
      const draft = JSON.parse(localStorage.getItem(paragraphEdit.key) || 'null');
      if (draft && draft.text !== detail.text) {
        $('#editDraft').hidden = false;
        $('#editRecoverDraft').onclick = () => {
          $('#editText').value = draft.text; paragraphEdit.restore = null;
          rememberEditDraft(); $('#editDraft').hidden = true;
          editStatus('已取回草稿，请对照当前正文后保存');
        };
      }
    } catch { }
    editStatus(simpMode ? '这里显示实际保存的文字；阅读页的繁转简开关不会自动改写原段落' : '粘贴新译文后保存。新文字使用当前阅读排版');
    $('#paragraphEditor').hidden = false;
    document.body.classList.add('editing-dialog');
    $('#editText').focus();
    $('#editText').select();
  } catch (e) { toast(e.message, 5500); }
}

async function saveParagraphEdit() {
  const ed = paragraphEdit;
  if (!ed || ed.saving) return;
  const text = $('#editText').value;
  if (!text.trim()) return editStatus('请粘贴替换文字，不能保存空白段落', true);
  if (ed.restore === null) {
    for (const item of ed.detail.protected) {
      if (text.split(item.token).length !== 2) return editStatus('请保留且只保留一次 ' + item.token + '，可点下方标记补入', true);
    }
  }
  ed.saving = true;
  $('#editSave').disabled = true;
  $('#editText').readOnly = true;
  $('#editVersion').disabled = true;
  $('#paragraphEditor').setAttribute('aria-busy', 'true');
  editStatus('正在保存…');
  let result;
  try {
    await persistNotes();
    if (notesDirty) throw new Error('已有笔记尚未保存，请服务恢复后重试；替换文字仍在这里');
    result = await api('/api/book/' + encodeURIComponent(ed.bid) + '/edit/' + ed.ch + '/' + ed.pid, {
      method: 'POST', body: JSON.stringify({ revision: ed.detail.revision, base: ed.detail.base,
        text, ...(ed.restore !== null ? { restore: ed.restore } : {}) })
    });
  } catch (e) {
    editStatus(e.message, true);
    $('#editReload').hidden = e.status !== 409;
    rememberEditDraft();
  } finally {
    ed.saving = false;
    $('#editSave').disabled = false;
    $('#editText').readOnly = false;
    $('#editVersion').disabled = false;
    $('#paragraphEditor').removeAttribute('aria-busy');
  }
  if (!result) return;
  try { localStorage.removeItem(ed.key); } catch { }
  paragraphEdit = null;
  $('#paragraphEditor').hidden = true;
  document.body.classList.remove('editing-dialog');
  try {
    await openBook(ed.bid, true);
    await goto(ed.ch, result.start || 0);
    const safePid = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(ed.pid) : ed.pid;
  const target = artOf(ed.ch)?.querySelector('[data-jd-edit="' + safePid + '"]');
    if (target && Number.isFinite(ed.targetTop)) window.scrollBy(0, target.getBoundingClientRect().top - ed.targetTop);
    setParagraphEditMode(ed.wasEditMode);
    flushProgress();
    toast(result.backupWarning || (result.unchanged ? '内容没有变化' : '已保存'), result.backupWarning ? 6000 : 2200);
  } catch {
    toast('修改已保存，阅读页暂时没能重新载入，请刷新页面', 5000);
  }
}

async function showParagraphEditHistory() {
  if (!book) return;
  const bid = book.id;
  try {
    const result = await api('/api/book/' + encodeURIComponent(bid) + '/edits');
    if (!book || book.id !== bid) return;
    modal('修订记录', '<div id="editHistoryList"></div>');
    const list = $('#editHistoryList');
    if (!result.items.length) { list.textContent = '还没有修订。点“改文”，再点选需要替换的正文段落或图片。'; return; }
    result.items.forEach(item => {
      const row = document.createElement('div'); row.className = 'edit-history-row';
      const title = document.createElement('div'); title.className = 'muted';
      title.textContent = (book.spine[item.ch]?.title || '第 ' + (item.ch + 1) + ' 节') + ' · ' + new Date(item.time * 1000).toLocaleString() + ' · ' + item.versions + ' 次保存';
      const excerpt = document.createElement('p'); excerpt.textContent = item.text.slice(0, 160) + (item.text.length > 160 ? '…' : '');
      const button = document.createElement('button'); button.className = 'btn tiny ghost';
      button.textContent = item.active ? '查看与恢复' : '复制保留的修订文字';
      if (item.kind === 'image' && !item.active) { button.textContent = '旧图片修订已保留'; button.disabled = true; }
      button.onclick = async () => {
        if (item.active) { $('#modal').hidden = true; await (item.kind === 'image' ? openImageEditor(item.ch, item.pid) : openParagraphEditor(item.ch, item.pid)); }
        else { await copyText(item.text); }
      };
      row.append(title, excerpt, button);
      if (!item.active) {
        const warning = document.createElement('p'); warning.className = 'error';
        warning.textContent = item.kind === 'image' ? '导入内容已变化，这条图片修订未自动应用；图片文件和版本记录仍保存在静读的“修订”目录中。' : '导入内容已变化，这条修订未自动应用，请复制后人工核对。'; row.append(warning);
      }
      list.append(row);
    });
  } catch (e) { toast(e.message, 4500); }
}

async function refreshEditedReader(revision) {
  if (!book || paragraphEditorOpen() || editReloading || (book.contentRevision || 0) === revision) return false;
  editReloading = true;
  const bid = book.id, anchor = currentAnchor();
  try {
    rememberTabProgress(anchor);
    if (book && book.id === bid) { await openBook(bid, true); toast('已载入另一处保存的正文修订'); }
  } finally { editReloading = false; }
  return true;
}

function initParagraphEditor() {
  initImageEditor();
  $('#btnEditText').onclick = () => setParagraphEditMode(!paragraphEditMode);
  $('#editDone').onclick = () => setParagraphEditMode(false);
  $('#editHistory').onclick = showParagraphEditHistory;
  $('#editClose').onclick = closeParagraphEditor;
  $('#editSave').onclick = saveParagraphEdit;
  $('#editText').addEventListener('input', () => {
    if (!paragraphEdit) return;
    paragraphEdit.restore = null;
    $('#editVersion').value = 'current';
    rememberEditDraft(); editStatus('尚未保存，按 Ctrl+Enter 保存');
  });
  $('#editVersion').onchange = () => {
    const ed = paragraphEdit, value = $('#editVersion').value;
    if (!ed) return;
    ed.restore = value === 'current' ? null : +value;
    const hitVer = ed.detail.history.find(v => v.revision === +value);
    $('#editText').value = value === 'current' ? ed.detail.text : value === '0' ? ed.detail.original : (hitVer ? hitVer.text : ed.detail.text);
    rememberEditDraft(); editStatus('已载入所选版本，点保存后才会应用');
  };
  $('#editPreviewButton').onclick = () => {
    $('#editPreviewText').textContent = $('#editText').value;
    $('#editPreview').hidden = !$('#editPreview').hidden;
    $('#editPreviewButton').setAttribute('aria-expanded', String(!$('#editPreview').hidden));
  };
  $('#editReload').onclick = async () => {
    const ed = paragraphEdit;
    if (!ed || ed.saving) return;
    try {
      const detail = await api('/api/book/' + encodeURIComponent(ed.bid) + '/edit/' + ed.ch + '/' + ed.pid);
      if (paragraphEdit !== ed) return;
      fillParagraphEditor(detail, true); rememberEditDraft();
      editStatus('已更新左侧当前正文；你的输入仍在右侧，请核对后保存');
    } catch (e) { editStatus(e.message, true); }
  };
  doc.addEventListener('click', e => {
    if (e.altKey && !paragraphEditorOpen()) {
      const target = e.target.closest('[data-jd-edit]');
      if (target) {
        e.preventDefault(); e.stopImmediatePropagation();
        openParagraphEditor(+target.closest('article.chap').dataset.ch, target.dataset.jdEdit);
        return;
      }
    }
    if (!paragraphEditMode) return;
    if (imageInsertionMode) {
      const chapter = e.target.closest('article.chap');
      if (!chapter) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const p = e.target.closest('[data-jd-edit]'), img = e.target.closest('[data-jd-image]');
      const anchor = p?.dataset.jdEdit || (img?.dataset.jdImage.startsWith('i') ? img.dataset.jdImage : 'chapter');
      openImageEditor(+chapter.dataset.ch, 'new-'+anchor);return;
    }
    const img = e.target.closest('[data-jd-image]');
    if (img) {
      e.preventDefault(); e.stopImmediatePropagation();
      openImageEditor(+img.closest('article.chap').dataset.ch, img.dataset.jdImage);return;
    }
    const p = e.target.closest('[data-jd-edit]');
    if (!p) return;
    e.preventDefault(); e.stopImmediatePropagation();
    openParagraphEditor(+p.closest('article.chap').dataset.ch, p.dataset.jdEdit);
  }, true);
  $('#paragraphEditor').addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeParagraphEditor(); }
    else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); saveParagraphEdit(); }
    else if (e.key === 'Tab') {
      const focusable = [...$('#paragraphEditor').querySelectorAll('button,textarea,select,[tabindex]:not([tabindex="-1"])')].filter(x => !x.disabled && !x.hidden && x.getClientRects().length);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (!focusable.includes(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  window.addEventListener('beforeunload', e => {
    if (paragraphEdit?.dirty || paragraphEdit?.saving) { rememberEditDraft(); e.preventDefault(); e.returnValue = ''; }
  });
}
