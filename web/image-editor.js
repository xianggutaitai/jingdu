'use strict';
let imageEdit = null;
let imageInsertionMode = false;
let imageOpenRequest = 0;

function setImageInsertionMode(on) {
  imageInsertionMode = !!on;
  $('#editInsertImage').textContent = on ? '取消插图' : '插入图片';
  $('#editInsertImage').setAttribute('aria-pressed', String(!!on));
  $('#editBarHint').textContent = on ? '点选插图位置的段落或原图；点空白可选章首 / 章尾' : '点选要替换的正文段落或图片';
}
function imagePreview(src, message='保存后将移除此插图') {
  const img=$('#imageEditPreview');img.hidden=!src;
  if(src) img.src=src;else img.removeAttribute('src');
  $('#imageEditPreviewEmpty').hidden=!!src;$('#imageEditPreviewEmpty').textContent=message;
}

function imageEditStatus(message) { $('#imageEditStatus').textContent = message; }
function releaseImagePreview() {
  if (imageEdit?.url) URL.revokeObjectURL(imageEdit.url);
  if (imageEdit) imageEdit.url = null;
}
function fillImageVersions(detail) {
  const select = $('#imageEditVersion');
  select.replaceChildren(new Option('当前保存版本', 'current'), new Option(detail.inserted?'移除此插图':'导入时的原图', '0'));
  detail.history.forEach(v => select.add(new Option(new Date(v.time*1000).toLocaleString()+' · 版本 '+v.revision, String(v.revision))));
  $('#imageEditCurrent').hidden = !detail.current;
  if(detail.current) $('#imageEditCurrent').src = detail.current;else $('#imageEditCurrent').removeAttribute('src');
  $('#imageEditEmpty').hidden = !!detail.current || !!detail.new;
}
async function openImageEditor(ch, iid) {
  if (!book || paragraphEditorOpen()) return;
  const bid = book.id;
  const req = ++imageOpenRequest;
  try {
    const detail = await api('/api/book/'+encodeURIComponent(bid)+'/image-edit/'+ch+'/'+iid);
    if (!book || book.id !== bid || req !== imageOpenRequest || paragraphEditorOpen()) return;
    clearSelTool(); closeNotePop();
    imageEdit = {bid,ch,iid,detail,restore:null,file:null,url:null,saving:false,loading:false,serial:0,focus:document.activeElement,anchor:currentAnchor()};
    setImageInsertionMode(false);
    $('#imageEditHeading').textContent = detail.new ? '插入正文图片' : detail.inserted ? '编辑新增插图' : '替换正文图片';
    $('#imageEditSave').textContent = detail.new ? '保存插入' : detail.inserted ? '保存修改' : '保存替换';
    $('#imageEditVersionRow').hidden = !!detail.new;
    $('#imageInsertPosition').hidden = !detail.new;
    $('#imageEditCurrentColumn').hidden = !!detail.new;
    $('#imageEditor').classList.toggle('inserting', !!detail.new);
    const chapterOnly = detail.anchor === 'chapter';
    $$('#imageInsertSide option').forEach(o=>{o.hidden=chapterOnly&&['before','after'].includes(o.value);o.disabled=o.hidden;});
    $('#imageInsertSide').value = chapterOnly ? 'end' : 'after';
    const safeAnchor = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(detail.anchor) : detail.anchor;
    const target = artOf(ch)?.querySelector('[data-jd-edit="'+safeAnchor+'"],[data-jd-image="'+safeAnchor+'"]');
    $('#imageInsertContext').textContent = chapterOnly ? '未选中具体段落，可插入本章开头或末尾。' : '已选：'+(target?.textContent?.trim().slice(0,100) || target?.getAttribute('alt') || '正文图片');
    $('#imageEditLocation').textContent = book.title+' · '+(book.spine[ch]?.title || '第 '+(ch+1)+' 节');
    fillImageVersions(detail);
    imagePreview(detail.current, '请粘贴或选择要插入的图片');
    $('#imageEditFile').value = '';
    $('#imageEditSave').disabled = true;
    $('#imageEditReload').hidden = true;
    imageEditStatus('直接按 Ctrl+V 粘贴图片，或选择文件；核对后点保存，也可按 Ctrl+Enter 保存。');
    $('#imageEditor').showModal();
    $('#imageEditPaste').focus();
  } catch(e) { toast(e.message,4500); }
}
function closeImageEditor() {
  if (!imageEdit || imageEdit.saving) return;
  if ((imageEdit.file || imageEdit.restore !== null || imageEdit.loading) && !confirm('这张图片还未保存，确定放弃本次修改？')) return;
  $('#imageEditor').close();
}
async function chooseReplacementImage() {
  return loadReplacementImage($('#imageEditFile').files[0]);
}
async function loadReplacementImage(file, pasted=false) {
  const ed=imageEdit;
  if (!ed || ed.saving || !file) return;
  if (file.size>20*1024*1024 || !['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)) {
    $('#imageEditFile').value=''; imageEditStatus('请选择 20MB 以内的 PNG、JPEG、WebP 或 GIF 图片。');return;
  }
  const serial=++ed.serial,url=URL.createObjectURL(file),img=new Image();
  ed.loading=true;$('#imageEditSave').disabled=true;imageEditStatus('正在读取图片…');
  try {
    img.src=url;await img.decode();
    if(img.naturalWidth*img.naturalHeight>40000000) throw new Error('图片超过 4000 万像素，请缩小尺寸后重试。');
    if(imageEdit!==ed || serial!==ed.serial) {URL.revokeObjectURL(url);return;}
    releaseImagePreview();ed.file=file;ed.url=url;ed.restore=null;
    if(pasted) $('#imageEditFile').value='';
    $('#imageEditVersion').value='current';imagePreview(url);
    imageEditStatus((pasted?'已粘贴图片':file.name)+' · '+img.naturalWidth+' × '+img.naturalHeight+' · 尚未保存，Ctrl+Enter 保存');
  } catch(e) {
    URL.revokeObjectURL(url);
    if(imageEdit===ed && serial===ed.serial) imageEditStatus(e.message || '图片无法读取，请重新选择。');
  } finally {
    if(imageEdit===ed && serial===ed.serial) {ed.loading=false;$('#imageEditSave').disabled=!(ed.file || ed.restore!==null);}
  }
}
async function saveImageEdit() {
  const ed=imageEdit;
  if(!ed || ed.saving || ed.loading || (!ed.file && ed.restore===null)) return;
  ed.saving=true;$('#imageEditor').setAttribute('aria-busy','true');
  $$('#imageEditor button,#imageEditor input,#imageEditor select').forEach(el=>el.disabled=true);
  imageEditStatus('正在保存图片…');let result;
  try {
    await persistNotes();if(notesDirty) throw new Error('已有笔记尚未保存，请服务恢复后重试；替换图片仍保留。');
    const payload={revision:ed.detail.revision,base:ed.detail.base};
    if(ed.detail.new) payload.side=$('#imageInsertSide').value;
    if(ed.restore!==null) payload.restore=ed.restore;
    else payload.image=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(new Error('读取图片失败'));reader.readAsDataURL(ed.file);});
    result=await api('/api/book/'+encodeURIComponent(ed.bid)+'/image-edit/'+ed.ch+'/'+ed.iid,{method:'POST',body:JSON.stringify(payload)});
  } catch(e) {imageEditStatus(e.message);$('#imageEditReload').hidden=e.status!==409;}
  finally {
    ed.saving=false;$('#imageEditor').removeAttribute('aria-busy');
    $$('#imageEditor button,#imageEditor input,#imageEditor select').forEach(el=>el.disabled=false);
  }
  if(!result) return;
  $('#imageEditor').close();
  try {
    await openBook(ed.bid,true);await goto(ed.ch,ed.anchor?.ch===ed.ch?ed.anchor.off:0);setParagraphEditMode(true);
    const safeIid = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(result.iid || ed.iid) : (result.iid || ed.iid);
    const img=artOf(ed.ch)?.querySelector('[data-jd-image="'+safeIid+'"]');
    img?.scrollIntoView({block:'center'});
    toast(result.backupWarning || (result.unchanged?'图片没有变化':'图片已保存，可在修订记录中恢复'),3500);
  } catch {toast('图片已保存，请刷新阅读页查看',4500);}
}
function initImageEditor() {
  $('#editInsertImage').onclick=()=>setImageInsertionMode(!imageInsertionMode);
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&imageInsertionMode){e.preventDefault();setImageInsertionMode(false);}});
  $('#imageEditor').addEventListener('paste',e=>{
    if(!imageEdit || !$('#imageEditor').open) return;
    const files=[...(e.clipboardData?.files || [])].filter(f=>f.type.startsWith('image/'));
    if(!files.length) {
      for(const item of e.clipboardData?.items || []) {
        if(item.kind==='file' && item.type.startsWith('image/')) {
          const file=item.getAsFile();if(file) files.push(file);
        }
      }
    }
    if(!files.length) {
      if(!imageEdit.saving) imageEditStatus('剪贴板里没有可粘贴的图片。请先复制图片或截图，再按 Ctrl+V；也可选择文件。');
      return;
    }
    e.preventDefault();e.stopPropagation();
    if(imageEdit.saving) return;
    if(files.length>1) {imageEditStatus('一次只能保存一张图片，请只复制一张后重新粘贴。');return;}
    loadReplacementImage(files[0],true);
  });
  $('#imageEditClose').onclick=closeImageEditor;
  $('#imageEditFile').onchange=chooseReplacementImage;
  $('#imageEditSave').onclick=saveImageEdit;
  $('#imageEditor').addEventListener('cancel',e=>{e.preventDefault();closeImageEditor();});
  $('#imageEditor').addEventListener('close',()=>{
    const focus=imageEdit?.focus;releaseImagePreview();imageEdit=null;
    $('#imageEditCurrent').removeAttribute('src');$('#imageEditPreview').removeAttribute('src');$('#imageEditFile').value='';
    if(focus?.isConnected) focus.focus({preventScroll:true});
  });
  $('#imageEditVersion').onchange=()=>{
    const ed=imageEdit;if(!ed || ed.saving)return;
    ed.serial++;ed.loading=false;releaseImagePreview();ed.file=null;$('#imageEditFile').value='';
    const v=$('#imageEditVersion').value;ed.restore=v==='current'?null:+v;
    const hitImgVer = ed.detail.history.find(x=>x.revision===+v);
    imagePreview(
      v==='current'?ed.detail.current:v==='0'?ed.detail.original:(hitImgVer ? hitImgVer.url : ed.detail.current),
      v==='current'?'当前暂无图片，请粘贴或选择图片':'保存后将移除此插图'
    );
    $('#imageEditSave').disabled=v==='current';imageEditStatus('已载入所选版本，点保存后才会应用。');
  };
  $('#imageEditReload').onclick=async()=>{
    const ed=imageEdit;if(!ed || ed.saving)return;
    try {
      const detail=await api('/api/book/'+encodeURIComponent(ed.bid)+'/image-edit/'+ed.ch+'/'+ed.iid);
      if(imageEdit!==ed)return;
      ed.detail=detail;fillImageVersions(detail);
      $('#imageEditVersion').value=ed.restore===null?'current':String(ed.restore);
      $('#imageEditReload').hidden=true;imageEditStatus('已更新当前图片，待保存图片仍保留，请核对后再保存。');
    } catch(e) {imageEditStatus(e.message);}
  };
  $('#imageEditor').addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();saveImageEdit();}});
  window.addEventListener('beforeunload',e=>{if(imageEdit&&(imageEdit.file||imageEdit.restore!==null||imageEdit.saving||imageEdit.loading)){e.preventDefault();e.returnValue='';}});
}
