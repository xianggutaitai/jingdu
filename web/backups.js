'use strict';

async function showReadingBackups(offset = 0) {
  if (!book) return toast('请先打开要备份的书');
  const bid = book.id;
  await persistNotes();
  if (notesDirty) return toast('请先完成待保存笔记，再查看恢复版本');
  try {
    const result = await api('/api/book/' + encodeURIComponent(bid) + '/backups?offset=' + offset);
    if (book?.id !== bid) return;
    modal('备份与恢复', '<p class="muted">正文、图片修订和笔记会在保存时自动留存版本。恢复前会备份当前版本。</p><button id="backupCreate" class="btn tiny">立即备份</button><div id="backupList"></div><div id="backupPager" class="list-pager"></div>');
    $('#backupCreate').onclick = async () => {
      try {
        await api('/api/book/' + encodeURIComponent(bid) + '/backups', { method: 'POST', body: JSON.stringify({ action: 'create' }) });
        await showReadingBackups();
      } catch (error) { toast(error.message); }
    };
    for (const item of result.items) {
      const row = document.createElement('div'); row.className = 'edit-history-row';
      const label = document.createElement('p');
      label.textContent = new Date(item.time * 1000).toLocaleString() + ' · ' + item.reason + ' · ' + item.notes + ' 条记录';
      const button = document.createElement('button'); button.className = 'btn tiny ghost'; button.textContent = '恢复此版本';
      button.onclick = async () => {
        if (!confirm('将本书的笔记和正文、图片修订恢复到此版本。当前版本会先备份，之后仍可恢复回来。继续吗？')) return;
        button.disabled = true;
        try {
          await persistNotes();
          if (notesDirty) throw new Error('仍有笔记待保存，请完成后再恢复');
          await api('/api/book/' + encodeURIComponent(bid) + '/backups', {
            method: 'POST', body: JSON.stringify({ action: 'restore', id: item.id, revision: result.revision, notesSignature: result.notesSignature })
          });
          $('#modal').hidden = true;
          await openBook(bid, true);
          toast('已恢复，恢复前的版本也已备份');
        } catch (error) { button.disabled = false; toast(error.message, 5000); }
      };
      row.append(label, button); $('#backupList').append(row);
    }
    if (!result.items.length) $('#backupList').textContent = '保存笔记或修改正文后，这里会出现备份。';
    for (const [text, next] of [['上一页', offset - 30], ['下一页', offset + 30]]) {
      if (next < 0 || next >= result.total) continue;
      const button = document.createElement('button'); button.className = 'btn tiny ghost'; button.textContent = text;
      button.onclick = () => showReadingBackups(next); $('#backupPager').append(button);
    }
  } catch (error) { toast(error.message, 5000); }
}
