'use strict';

let importPreviewRequest = 0;
async function previewImport(payload, offset = 0) {
  const request = ++importPreviewRequest;
  modal('导入预览', '<p>正在检查文件及书库中已有的版本…</p>');
  try {
    const response = await fetchT('/api/import-preview', {
      method: 'POST', body: JSON.stringify({ ...payload, offset })
    }, 600000);
    const rawText = await response.text();
    let result = {};
    try { result = JSON.parse(rawText); } catch { throw new Error('导入预览返回格式异常，请重试'); }
    if (!response.ok) throw new Error(result.error || '无法检查导入文件');
    if (request !== importPreviewRequest || $('#modal').hidden) return;
    $('#modalBody').innerHTML = `<p>共 ${result.total} 个文件。${payload.skip_existing !== false ? '内容完全相同的书将跳过。' : '已有的相同书籍将重新导入。'}</p><div id="importPreviewItems"></div><div id="importPreviewPages" class="list-pager"></div><button id="importPreviewStart" class="btn">开始导入</button>`;
    for (const item of result.items) {
      const row = document.createElement('p');
      const status = item.error ? '无法读取 · ' + item.error : item.existing
        ? (item.sourceMissing ? '已在书库，原来源路径失联' : '已在书库')
        : item.possibleVersions.length ? '书库有同名书，请留意版本' : '新书';
      row.textContent = item.name + ' · ' + status;
      $('#importPreviewItems').append(row);
    }
    for (const [label, page] of [['上一页', offset - 30], ['下一页', offset + 30]]) {
      if (page < 0 || page >= result.total) continue;
      const button = document.createElement('button'); button.className = 'btn tiny ghost'; button.textContent = label;
      button.onclick = () => previewImport(payload, page); $('#importPreviewPages').append(button);
    }
    $('#importPreviewStart').onclick = () => { $('#modal').hidden = true; runImport(payload, true); };
  } catch (error) {
    if (request === importPreviewRequest) {
      $('#modalBody').textContent = error?.name === 'AbortError' ? '检查导入文件超时，请分批选择后重试' : (error?.message || '检查失败');
    }
  }
}
