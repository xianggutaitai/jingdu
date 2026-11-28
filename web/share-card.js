/* Local-only book excerpt cards. The preview uses the very same PNG as export. */
const SHARE_PALETTES = {
  paper: { bg:'#f4efe5', fg:'#302f29', muted:'#898475', accent:'#9b7252', line:'#d4cbb9' },
  ink: { bg:'#24282b', fg:'#eee8da', muted:'#a3a399', accent:'#c3a780', line:'#505451' },
  persona: { bg:'#e82332', fg:'#fff9ec', muted:'#cbc5ba', accent:'#ffdd41', line:'#635b53' },
  oldmoney: { bg:'#e79312', fg:'#191919', muted:'#513c20', accent:'#bc3020', line:'#a36e22' },
  zen: { bg:'#f0eee4', fg:'#333a34', muted:'#7b8070', accent:'#a64d3c', line:'#cecec0' },
  taleb: { bg:'#f2f0e9', fg:'#292e2e', muted:'#74766e', accent:'#97876b', line:'#d6d3ca' }
};
let shareState = null, shareURL = null, shareBlob = null, shareTimer, shareGeneration = 0;
const shareSerif = '"Songti SC", "STSong", "SimSun", "Noto Serif CJK SC", Georgia, serif';
const shareSans = '"Microsoft YaHei", "PingFang SC", sans-serif';
function shareCardOpen() { return !!document.querySelector('#shareCard')?.open; }

function cardPolygon(ctx, points, color) {
  ctx.fillStyle = color; ctx.beginPath();
  points.forEach(([x,y],i)=>i ? ctx.lineTo(x,y) : ctx.moveTo(x,y));
  ctx.closePath(); ctx.fill();
}
function cardStar(ctx,x,y,r,color) {
  cardPolygon(ctx,Array.from({length:10},(_,i)=>{
    const a=-Math.PI/2+i*Math.PI/5, size=i%2?r*.43:r;
    return [x+Math.cos(a)*size,y+Math.sin(a)*size];
  }),color);
}
function paintThinkingProfile(ctx,x,y) {
  ctx.save();ctx.translate(x,y);
  // Angular profile, fine spectacles and a network of ideas, drawn without labels.
  cardPolygon(ctx,[[94,29],[145,7],[201,8],[247,31],[274,71],[281,116],[270,160],
    [250,193],[254,218],[309,270],[103,270],[133,221],[119,209],[89,207],
    [76,195],[79,179],[64,174],[65,156],[48,148],[70,120],[73,90],[91,62]],'#18191b');
  ctx.strokeStyle='#bd801c';ctx.lineWidth=1.5;
  ctx.beginPath();ctx.moveTo(78,116);ctx.lineTo(157,105);ctx.lineTo(195,104);
  ctx.moveTo(79,117);ctx.lineTo(79,137);ctx.lineTo(107,137);ctx.lineTo(113,113);
  ctx.moveTo(157,106);ctx.lineTo(153,129);ctx.lineTo(122,132);ctx.lineTo(120,113);
  ctx.moveTo(186,112);ctx.lineTo(200,108);ctx.lineTo(210,119);ctx.lineTo(207,142);ctx.lineTo(194,153);ctx.lineTo(184,147);
  ctx.moveTo(132,219);ctx.lineTo(170,239);ctx.lineTo(252,215);
  ctx.moveTo(170,239);ctx.lineTo(158,270);ctx.moveTo(173,246);ctx.lineTo(230,270);ctx.stroke();
  const nodes=[[114,43,5],[157,24,4],[197,41,8],[237,68,5],[134,82,8],[174,66,4],[215,104,5],[253,120,8],[229,158,5],[174,176,7]];
  ctx.strokeStyle='#f8eedb80';ctx.lineWidth=.8;
  for (const [a,b] of [[0,1],[0,4],[1,2],[2,3],[2,5],[3,6],[4,5],[5,6],[6,7],[7,8],[8,9],[5,9],[2,7]]) {
    ctx.beginPath();ctx.moveTo(nodes[a][0],nodes[a][1]);ctx.lineTo(nodes[b][0],nodes[b][1]);ctx.stroke();
  }
  for (const [nx,ny,r] of nodes) {ctx.fillStyle='#f8f0df';ctx.beginPath();ctx.arc(nx,ny,r,0,Math.PI*2);ctx.fill();}
  ctx.restore();
}
// Each special edition has its own composition; decorations stay outside text bounds.
function paintCardEdition(ctx,theme,W,height,pad) {
  if (theme === 'persona') {
    cardPolygon(ctx,[[0,0],[W,0],[W,30],[0,96]],'#161616');
    cardPolygon(ctx,[[68,253],[W-60,218],[W-72,height-55],[47,height-26]],'#151515');
    cardPolygon(ctx,[[92,84],[295,73],[276,158],[76,177]],'#fff9ec');
    ctx.save(); ctx.translate(118,147); ctx.rotate(-.04);
    ctx.fillStyle='#161616'; ctx.font='bold 96px Georgia, serif'; ctx.fillText('“',0,26); ctx.restore();
    cardStar(ctx,886,134,72,'#fff9ec'); cardStar(ctx,886,134,44,'#151515');
    cardStar(ctx,970,211,23,'#ffdd41');
    cardPolygon(ctx,[[16,322],[43,294],[40,458],[10,485]],'#fff9ec');
    ctx.fillStyle='#ffdd41';ctx.fillRect(W-34,height-208,10,110);
  } else if (theme === 'oldmoney') {
    ctx.strokeStyle='#ffe4a72b';ctx.lineWidth=.7;
    for(let i=0;i<12;i++) {
      ctx.beginPath();ctx.moveTo(W-400+i*34,0);ctx.lineTo(W-400+i*34,290);ctx.stroke();
      ctx.beginPath();ctx.moveTo(W-405,i*26);ctx.lineTo(W,i*26);ctx.stroke();
    }
    paintThinkingProfile(ctx,W-394,20);
    ctx.fillStyle='#bc3020';ctx.font='bold 178px Georgia, serif';ctx.fillText('“',pad-9,251);
    ctx.fillStyle='#fff1d4';ctx.fillRect(pad,77,62,6);
    ctx.fillStyle='#191919';ctx.fillRect(0,height-18,W,18);
  } else if (theme === 'taleb') {
    // A single engraved die: chance and the swan share one quiet object.
    ctx.save();ctx.translate(pad+4,102);
    cardPolygon(ctx,[[0,31],[54,0],[108,31],[54,62]],'#faf9f5');
    cardPolygon(ctx,[[0,31],[54,62],[54,126],[0,95]],'#e5e3db');
    cardPolygon(ctx,[[54,62],[108,31],[108,95],[54,126]],'#202627');
    // Pips follow the perspective of each plane, like an engraved bookplate.
    ctx.fillStyle='#777970';
    for(const [x,y] of [[39,23],[69,40]]) {
      ctx.beginPath();ctx.ellipse(x,y,3.1,1.8,0,0,Math.PI*2);ctx.fill();
    }
    ctx.fillStyle='#646962';
    for(const [x,y] of [[13,48],[41,64],[27,79],[13,94],[41,110]]) {
      ctx.beginPath();ctx.ellipse(x,y,2.7,3.3,-.35,0,Math.PI*2);ctx.fill();
    }
    // Swan engraving on the shadow face, replacing a separate illustration.
    ctx.strokeStyle='#b3a58a';ctx.lineWidth=1.2;
    ctx.beginPath();ctx.moveTo(66,98);
    ctx.bezierCurveTo(76,101,93,89,96,80);
    ctx.bezierCurveTo(99,71,88,67,89,60);
    ctx.bezierCurveTo(90,53,96,52,98,56);
    ctx.moveTo(98,56);ctx.lineTo(102,56);
    ctx.moveTo(66,98);ctx.bezierCurveTo(73,93,75,86,80,84);
    ctx.bezierCurveTo(79,91,86,89,89,86);ctx.stroke();
    ctx.restore();
  } else if (theme === 'zen') {
    // Deterministic paper fibres, so preview and export do not flicker.
    ctx.fillStyle='#55583a08';
    for(let i=0;i<Math.ceil(height*1.4);i++) {
      const x=(i*137.508)%W,y=(i*73.137)%height;
      ctx.fillRect(x,y,1+(i%4),.65);
    }
    ctx.save();ctx.translate(W-221,163);
    for(let ring=0;ring<7;ring++) {
      ctx.beginPath();
      for(let j=0;j<=95;j++) {
        const angle=.28+j/95*Math.PI*1.79;
        const r=75+Math.sin(angle*3)*3+Math.cos(angle*7)*1.8+ring*1.1;
        const x=Math.cos(angle)*r,y=Math.sin(angle)*r*.94;
        if(j===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      }
      ctx.strokeStyle=ring%2?'#38413645':'#38413670';ctx.lineWidth=2.8;ctx.stroke();
    }
    ctx.restore();
  } else return false;
  return true;
}

// Keep grapheme clusters intact, preserve paragraphs and prefer word boundaries.
function cardLines(ctx, text, width) {
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity:'grapheme' }) : null;
  const result = [];
  for (const para of text.replace(/\r\n?/g,'\n').split('\n')) {
    if (!para.trim()) { result.push(''); continue; }
    const chars = segmenter ? [...segmenter.segment(para)].map(x=>x.segment) : Array.from(para);
    while (chars.length) {
      let end = 0, line = '';
      while (end < chars.length && ctx.measureText(line + chars[end]).width <= width) line += chars[end++];
      end = Math.max(1,end);
      if (end < chars.length) {
        // Back up a short Latin word instead of slicing it in the middle.
        if (/[a-zA-Z0-9]/.test(chars[end]) && /[a-zA-Z0-9]/.test(chars[end-1])) {
          let word = end;
          while (word > 0 && /[a-zA-Z0-9'’\-]/.test(chars[word-1])) word--;
          if (word > end * .55) end = word;
        }
        while (end > 1 && /[（《「『【“‘(\[]/.test(chars[end-1])) end--;
        if (/^[，。！？；：、）》」』】”’!?;:,.\)\]]$/.test(chars[end]) && end > 1) end--;
      }
      result.push(chars.splice(0,end).join('').trimEnd());
      while (chars[0] === ' ') chars.shift();
    }
  }
  return result;
}
function paintShareCard(data) {
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('这台设备无法生成图片，请换一个浏览器。');
  const W = 1080, pad = ['persona','oldmoney','zen','taleb'].includes(data.theme) ? 132 : 106, width = W - pad * 2, font = data.size;
  const palette = SHARE_PALETTES[data.theme] || SHARE_PALETTES.paper;
  const bodyFont = ['persona','oldmoney'].includes(data.theme) ? `bold ${font}px ${shareSans}` : `${font}px ${shareSerif}`;
  ctx.font = bodyFont;
  const lines = cardLines(ctx, data.text, width), leading = font * 1.85;
  ctx.font = `28px ${shareSans}`;
  const thought = data.thought ? cardLines(ctx, data.thought, width - 34) : [];
  ctx.font = `32px ${shareSerif}`;
  const title = cardLines(ctx, '《' + data.title + '》', width);
  ctx.font = `22px ${shareSans}`;
  const meta = cardLines(ctx, [data.author, data.location].filter(Boolean).join('  /  '), width);
  const signature = data.signature ? cardLines(ctx, data.signature, width - 200) : [];
  const bodyHeight = lines.length * leading;
  const thoughtHeight = thought.length ? thought.length * 49 + 74 : 0;
  const sourceHeight = title.length * 49 + meta.length * 37 + 50;
  const bottomHeight = Math.max(140, signature.length * 32 + 95) + (data.theme === 'taleb' ? 170 : 0);
  const topSpace = ['persona','oldmoney','zen','taleb'].includes(data.theme) ? 376 : 310;
  const minH = data.format === 'portrait' ? 1440 : data.format === 'square' ? 1080 : 0;
  const height = Math.ceil(Math.max(minH, topSpace + bodyHeight + thoughtHeight + sourceHeight + bottomHeight));
  if (height > 16000) throw new Error('摘录过长，请分成两张卡片，或缩小字号后再保存。');
  canvas.width = W; canvas.height = height;
  ctx.fillStyle = palette.bg; ctx.fillRect(0,0,W,height);
  const special = paintCardEdition(ctx,data.theme,W,height,pad);
  // Fine rules and quiet typography form the visual identity, without a large watermark.
  if (!special) {
  ctx.fillStyle = palette.accent; ctx.fillRect(pad,70,36,3);
  ctx.font = `19px ${shareSans}`; ctx.fillStyle = palette.muted;
  ctx.fillText('静 读   /   阅 读 手 记',pad+56,80);
  ctx.textAlign = 'right'; ctx.fillText('READING NOTES',W-pad,80); ctx.textAlign = 'left';
  ctx.font = '148px Georgia, serif'; ctx.fillStyle = palette.accent; ctx.fillText('“',pad-8,240);
  }
  const extra = Math.max(0,height-(topSpace+bodyHeight+thoughtHeight+sourceHeight+bottomHeight));
  let y = topSpace - 22 + extra * .35;
  ctx.fillStyle = palette.fg; ctx.font = bodyFont;
  for (const line of lines) { ctx.fillText(line,pad,y); y += leading; }
  if (thought.length) {
    y += 24; ctx.fillStyle = palette.accent; ctx.fillRect(pad,y-23,2,thought.length*49);
    ctx.font = `28px ${shareSans}`; ctx.fillStyle = palette.muted;
    for (const line of thought) { ctx.fillText(line,pad+34,y); y += 49; }
    y += 26;
  }
  y = height - bottomHeight - sourceHeight + 35;
  ctx.fillStyle = palette.accent; ctx.fillRect(pad,y-40,54,2);
  ctx.font = `32px ${shareSerif}`; ctx.fillStyle = palette.fg;
  for (const line of title) { ctx.fillText(line,pad,y); y += 49; }
  ctx.font = `22px ${shareSans}`; ctx.fillStyle = palette.muted;
  for (const line of meta) { ctx.fillText(line,pad,y); y += 37; }
  const ruleY = height-bottomHeight+25;
  ctx.fillStyle = palette.line; ctx.fillRect(pad,ruleY,width,1);
  if (data.theme === 'zen') {
    // A fine arrow, with its head and fletching kept in the footer margin.
    ctx.strokeStyle='#929986';ctx.lineWidth=1.5;ctx.beginPath();
    ctx.moveTo(W-pad-15,ruleY-5);ctx.lineTo(W-pad,ruleY);ctx.lineTo(W-pad-15,ruleY+5);
    for(let i=0;i<3;i++){ctx.moveTo(pad+10+i*9,ruleY);ctx.lineTo(pad+i*9,ruleY-8);}ctx.stroke();
    ctx.strokeStyle='#a64d3c';ctx.lineWidth=1.5;ctx.strokeRect(pad,ruleY+25,34,34);
    ctx.fillStyle='#a64d3c';ctx.font=`23px ${shareSerif}`;ctx.fillText('静',pad+5,ruleY+51);
  }
  ctx.fillStyle = palette.muted; ctx.font = `20px ${shareSans}`;
  if (data.theme !== 'zen') ctx.fillText(special ? '静 读' : '一 页 之 间',pad,ruleY+49);
  ctx.textAlign = 'right';
  signature.forEach((line,i)=>ctx.fillText(line,W-pad,ruleY+49+i*32));
  if (data.theme === 'taleb') {
    // Seeded stochastic paths are an illustration, not personal forecast data.
    // A dedicated footer area keeps every path clear of source and signature.
    ctx.save();ctx.translate(W-pad-238,height-62);
    let seed=731;
    const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (seed+.5)/4294967296;};
    const paths=[];let extent=1;
    for(let p=0;p<8;p++) {
      let value=0;const points=[0];
      for(let step=1;step<=48;step++) {
        value+=Math.sqrt(-2*Math.log(random()))*Math.cos(2*Math.PI*random())+.06;
        points.push(value);extent=Math.max(extent,Math.abs(value));
      }
      paths.push(points);
    }
    ctx.strokeStyle='#858b8038';ctx.lineWidth=.9;
    for(const [p,points] of paths.entries()) {
      // Four paths start ahead, four behind; the highlighted path wins late.
      ctx.beginPath();points.forEach((v,i)=>{
        const t=i/48,x=t*238,y=-(p<4?1:-1)*(Math.abs(v)/extent*26+18*t);
        if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);
      });ctx.stroke();
    }
    const winningHeight=Math.max(...paths.slice(0,4).map(points=>Math.abs(points[48])/extent*26+18))+5;
    ctx.strokeStyle='#97876b';ctx.lineWidth=1.5;ctx.beginPath();
    for(let i=0;i<=96;i++) {
      const t=i/96,x=t*238,y=-winningHeight*Math.expm1(6*t)/Math.expm1(6);
      if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);
    }
    ctx.stroke();ctx.fillStyle='#97876b';ctx.beginPath();ctx.arc(238,-winningHeight,2.4,0,Math.PI*2);ctx.fill();
    ctx.restore();
  }
  return canvas;
}

async function openShareCard(selection) {
  if (!book) return;
  shareState = {
    title:book.title || '未命名书籍', author:book.author || '',
    location:[book.spine[selection.ch]?.title, selection.page ? `第 ${selection.page} 页` : `阅读至 ${pctOf(selection.ch,selection.start)}%`].filter(Boolean).join(' · '),
    focus:document.activeElement
  };
  $('#scText').value = selection.raw || selection.text || '';
  $('#scThought').value = selection.note || '';
  $('#scStatus').textContent = '';
  clearSelTool(); window.getSelection()?.removeAllRanges();
  $('#shareCard').showModal();
  queueShareRender();
}
function invalidateShareImage() {
  shareBlob = null;
  $('#scDownload').removeAttribute('href'); $('#scDownload').setAttribute('aria-disabled','true');
  $('#scCopy').disabled = true; $('#scShare').disabled = true;
}
function queueShareRender() {
  clearTimeout(shareTimer); shareGeneration++; invalidateShareImage();
  $('#scStatus').textContent = '正在排版…';
  shareTimer = setTimeout(renderShareCard,120);
}
async function renderShareCard() {
  const generation = shareGeneration;
  try {
    const text = $('#scText').value.trim();
    if (!text) throw new Error('请填入要分享的摘录。');
    if (text.length > 6000) throw new Error('摘录超过 6,000 字符，请分成几张卡片。');
    const data = { ...shareState, text, thought:$('#scThought').value.trim(), signature:$('#scSignature').value.trim(),
      theme:$('#shareCard [aria-pressed="true"]')?.dataset?.scTheme || 'paper', format:$('#scFormat').value, size:+$('#scSize').value || 36 };
    if (!$('#scLocation').checked) data.location = '';
    await document.fonts.ready;
    if (generation !== shareGeneration || !shareCardOpen()) return;
    const canvas = paintShareCard(data);
    const blob = await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    if (generation !== shareGeneration || !shareCardOpen()) return;
    if (!blob) throw new Error('图片生成失败，请缩短摘录后重试。');
    const url = URL.createObjectURL(blob), oldURL = shareURL;
    shareURL = url; shareBlob = blob;
    $('#scPreview').src = url; $('#scPreview').hidden = false;
    $('#scPreview').classList.toggle('sc-long',canvas.height > 2000);
    $('#scPreview').alt = `${data.title}的分享卡片：${text}`;
    $('#scDownload').href = url;
    $('#scDownload').download = (data.title.replace(/[<>:"/\\|?*\x00-\x1f]/g,'').slice(0,60) || '静读') + '-书摘.png';
    $('#scDownload').setAttribute('aria-disabled','false');
    $('#scCopy').disabled = false; $('#scShare').disabled = false;
    $('#scDimensions').textContent = `${canvas.width} × ${canvas.height} px · 高清原图` + (canvas.height > (data.format === 'square' ? 1080 : 1440) ? ' · 已随文字加高' : '');
    $('#scStatus').textContent = '排版就绪';
    if (oldURL) URL.revokeObjectURL(oldURL);
  } catch (error) {
    if (generation !== shareGeneration) return;
    $('#scPreview').hidden = true; $('#scDimensions').textContent = '';
    $('#scStatus').textContent = error.message || '生成失败，请重试。';
  }
}
function initShareCard() {
  const dialog = $('#shareCard');
  $('#scClose').onclick = () => dialog.close();
  dialog.addEventListener('close',()=>{
    clearTimeout(shareTimer); shareGeneration++; invalidateShareImage();
    $('#scPreview').removeAttribute('src');
    if (shareURL) URL.revokeObjectURL(shareURL);
    shareURL = null;
    const focus = shareState?.focus;
    if (focus?.isConnected && focus.getClientRects().length) focus.focus({preventScroll:true});
  });
  $$('#shareCard input,#shareCard textarea,#shareCard select').forEach(el=>el.addEventListener('input',queueShareRender));
  $$('#shareCard [data-sc-theme]').forEach(button=>button.onclick=()=>{
    $$('#shareCard [data-sc-theme]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
    queueShareRender();
  });
  $('#scDownload').onclick = e => {
    if (!shareBlob) { e.preventDefault(); return; }
    $('#scStatus').textContent = '已交给浏览器保存；手机也可长按预览图片。';
  };
  $('#scCopy').hidden = !(window.ClipboardItem && navigator.clipboard?.write);
  $('#scCopy').onclick = async()=>{
    if (!shareBlob) return;
    try { await navigator.clipboard.write([new ClipboardItem({'image/png':shareBlob})]); $('#scStatus').textContent='图片已复制，可以粘贴分享。'; }
    catch { $('#scStatus').textContent='浏览器未允许复制图片，请使用「保存图片」。'; }
  };
  try { $('#scShare').hidden = !(navigator.canShare?.({files:[new File([''],'card.png',{type:'image/png'})]})); } catch { }
  $('#scShare').onclick = async()=>{
    if (!shareBlob) return;
    try { await navigator.share({files:[new File([shareBlob],$('#scDownload').download,{type:'image/png'})]}); $('#scStatus').textContent='已交给系统分享。'; }
    catch (error) { $('#scStatus').textContent=error.name==='AbortError'?'已取消分享。':'此设备暂时无法分享图片，请先保存。'; }
  };
}
