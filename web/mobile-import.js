/* ══════════════ 静读 · 手机端纯本机电子书解析与微信导入引擎 (mobile-import.js) ══════════════
 * 支持在脱离电脑服务器的 iPhone / iPad 独立 PWA 模式下，直接在手机本地秒级解析：
 * - EPUB (.epub)：完整解析 OPF / NCX / Nav 目录、封面、正文排版与书内插图、脚注跳转
 * - PDF (.pdf)：自动提取书封、剔除页眉页脚、识别章节标题并重排为可调字号流式正文（扫描件自动转高清页图）
 * - Word (.docx)：原生解压解析标题、段落、加粗斜体、表格、列表与内嵌插图
 * - TXT / Markdown / HTML：自动识别 UTF-8 与 GB18030/GBK 中文编码，智能分章不乱码
 * 导入后即刻在手机打开阅读，并在后台自动打包为 `.jdbpak` 上传至 Google 云盘同步回电脑书架！
 */
'use strict';

(() => {
  const _scriptBaseUrl = (() => {
    try {
      if (document.currentScript?.src) return document.currentScript.src;
      return new URL('./web/mobile-import.js', location.href).href;
    } catch {
      return location.href;
    }
  })();
  const LOCAL_PDFJS_URL = new URL('vendor/pdf.min.mjs', _scriptBaseUrl).href;
  const LOCAL_PDFJS_WORKER_URL = new URL('vendor/pdf.worker.min.mjs', _scriptBaseUrl).href;
  const PDFJS_URLS = [
    LOCAL_PDFJS_URL,
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs',
    'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.min.mjs'
  ];
  const PDFJS_WORKER_URLS = [
    LOCAL_PDFJS_WORKER_URL,
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs',
    'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.worker.min.mjs'
  ];
  const PDFJS_CMAP_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/cmaps/';
  const PDFJS_STD_FONT_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/standard_fonts/';

  const CH_TITLE_RE = /^\s*(第\s*[一二三四五六七八九十百千万零〇0-9]+\s*[章回节卷集部篇]|Chapter\s+\d+|CHAPTER\s+[IVXLC\d]+|[序前言引子楔子后记跋尾声附录])\b/i;

  function escHtml(s) {
    return String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function slugTitle(s, maxLen = 40) {
    const clean = String(s || '')
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen)
      .replace(/^[ .]+|[ .]+$/g, '');
    return clean || 'book';
  }

  function cleanBookTitle(rawTitle, fallback) {
    let t = String(rawTitle || '').replace(/\s+/g, ' ').trim();
    t = t.replace(/^《(.+)》$/, '$1').trim();
    return t || fallback || '未命名书籍';
  }

  async function sha256Hex(buffer) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function decodeSmartText(u8) {
    if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(u8.subarray(3));
    }
    if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(u8.subarray(2));
    }
    if (u8.length >= 2 && u8[0] === 0xfe && u8[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(u8.subarray(2));
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(u8);
    } catch {
      try {
        return new TextDecoder('gb18030').decode(u8);
      } catch {
        return new TextDecoder('utf-8').decode(u8);
      }
    }
  }

  function normPosixPath(p) {
    const parts = String(p || '').replace(/\\/g, '/').split('/');
    const stack = [];
    for (const seg of parts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') stack.pop();
      else stack.push(seg);
    }
    return stack.join('/');
  }

  function joinPosix(dir, rel) {
    if (!dir) return normPosixPath(rel);
    if (String(rel || '').startsWith('/')) return normPosixPath(rel.slice(1));
    return normPosixPath(dir + '/' + rel);
  }

  function dirnamePosix(p) {
    const idx = String(p || '').lastIndexOf('/');
    return idx >= 0 ? p.slice(0, idx) : '';
  }

  function guessMimeByPath(p) {
    const ext = (String(p || '').split('.').pop() || '').toLowerCase();
    return {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
      webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
      avif: 'image/avif', bmp: 'image/bmp'
    }[ext] || 'application/octet-stream';
  }

  function plainTextFromHtml(htmlStr) {
    const doc = new DOMParser().parseFromString(`<body>${htmlStr || ''}</body>`, 'text/html');
    return doc.body?.textContent || '';
  }

  function detectTraditional(text) {
    const sample = String(text || '').slice(0, 35000);
    let cjk = 0, tradHits = 0;
    const tradChars = new Set('說經國學體會後發開關東車書長門問間時間題點現見將實無與對業產種機當從還進動應頭體裡為這們個來時過說國');
    for (const ch of sample) {
      const code = ch.charCodeAt(0);
      if (code >= 0x4e00 && code <= 0x9fff) {
        cjk++;
        if (tradChars.has(ch)) tradHits++;
      }
    }
    return cjk >= 180 && (tradHits / cjk) >= 0.016;
  }

  async function makeCoverThumbnailBlob(rawBytes, mime) {
    try {
      const srcBlob = new Blob([rawBytes], { type: mime || 'image/jpeg' });
      const bmpUrl = URL.createObjectURL(srcBlob);
      try {
        const img = await new Promise((res, rej) => {
          const i = new Image();
          i.onload = () => res(i);
          i.onerror = rej;
          i.src = bmpUrl;
        });
        const w = img.naturalWidth || 360;
        const h = img.naturalHeight || 500;
        const targetW = Math.min(360, w);
        const targetH = Math.max(1, Math.round(h * (targetW / w)));
        const cv = document.createElement('canvas');
        cv.width = targetW;
        cv.height = targetH;
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const outBlob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.84));
        if (outBlob) return { bytes: new Uint8Array(await outBlob.arrayBuffer()), mime: 'image/jpeg' };
      } finally {
        URL.revokeObjectURL(bmpUrl);
      }
    } catch { }
    return { bytes: rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes), mime: mime || 'image/jpeg' };
  }

  /* ══════════════════════ 零依赖原生 ZIP 解包器（支持 EPUB / DOCX） ══════════════════════ */
  async function inflateRawBytes(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(u8).catch(() => {});
    writer.close().catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
    return out;
  }

  function openZipArchive(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    const dv = new DataView(arrayBuffer);
    const len = u8.length;
    // 从尾部向前寻找 End of Central Directory (0x06054b50)
    let eocd = -1;
    const minPos = Math.max(0, len - 65558);
    for (let i = len - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('文件不是有效的 ZIP / EPUB / DOCX 压缩包');

    const cdSize = dv.getUint32(eocd + 12, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    const entries = new Map();
    let ptr = cdOffset;
    const cdEnd = Math.min(len, cdOffset + cdSize);

    while (ptr + 46 <= cdEnd) {
      if (dv.getUint32(ptr, true) !== 0x02014b50) break;
      const flags = dv.getUint16(ptr + 8, true);
      const method = dv.getUint16(ptr + 10, true);
      const compSize = dv.getUint32(ptr + 20, true);
      const uncompSize = dv.getUint32(ptr + 24, true);
      const nameLen = dv.getUint16(ptr + 28, true);
      const extraLen = dv.getUint16(ptr + 30, true);
      const commentLen = dv.getUint16(ptr + 32, true);
      const localHdrOff = dv.getUint32(ptr + 42, true);

      const nameBytes = u8.subarray(ptr + 46, ptr + 46 + nameLen);
      const isUtf8 = (flags & 0x0800) !== 0;
      const rawName = isUtf8 ? new TextDecoder('utf-8').decode(nameBytes) : decodeSmartText(nameBytes);
      const cleanName = normPosixPath(rawName);
      if (cleanName && !rawName.endsWith('/')) {
        entries.set(cleanName, { method, compSize, uncompSize, localHdrOff });
      }
      ptr += 46 + nameLen + extraLen + commentLen;
    }

    return {
      names: [...entries.keys()],
      has: p => entries.has(normPosixPath(p)),
      async readBytes(p) {
        const info = entries.get(normPosixPath(p));
        if (!info) return null;
        const lo = info.localHdrOff;
        if (lo + 30 > len || dv.getUint32(lo, true) !== 0x04034b50) return null;
        const nLen = dv.getUint16(lo + 26, true);
        const exLen = dv.getUint16(lo + 28, true);
        const dataStart = lo + 30 + nLen + exLen;
        const slice = u8.subarray(dataStart, dataStart + info.compSize);
        if (info.method === 0) return slice.slice();
        if (info.method === 8) return inflateRawBytes(slice);
        throw new Error('不支持的 ZIP 压缩算法: ' + info.method);
      },
      async readText(p) {
        const b = await this.readBytes(p);
        return b ? decodeSmartText(b) : '';
      }
    };
  }

  /* ══════════════════════ 1. EPUB 深度解析器 ══════════════════════ */
  function sanitizeChapterDom(rawHtml, resolveAssetUrl, resolveInternalLink) {
    let doc = new DOMParser().parseFromString(rawHtml, 'application/xhtml+xml');
    if (doc.querySelector('parsererror')) {
      doc = new DOMParser().parseFromString(rawHtml, 'text/html');
    }
    const body = doc.body || doc.querySelector('body') || doc.documentElement;
    if (!body) return '';

    // 先将 SVG <image> 转为标准 <img>，再彻底清除其余内联 SVG / MathML / Base / Template 等可执行容器
    body.querySelectorAll('svg image, image').forEach(im => {
      const href = im.getAttribute('href') || im.getAttribute('xlink:href') || '';
      if (!href) return;
      const img = doc.createElement('img');
      img.setAttribute('src', resolveAssetUrl(href));
      const svgParent = im.closest('svg');
      if (svgParent) svgParent.replaceWith(img);
      else im.replaceWith(img);
    });

    body.querySelectorAll('script, style, link, meta, title, head, base, area, template, math, svg, foreignObject, iframe, object, embed, form, noscript').forEach(el => el.remove());

    body.querySelectorAll('img').forEach(img => {
      const src = img.getAttribute('src') || img.getAttribute('data-src') || '';
      if (!src) { img.remove(); return; }
      const resolvedSrc = String(resolveAssetUrl(src) || '').trim();
      const normSrc = resolvedSrc.replace(/[\x00-\x20]+/g, '');
      if (!resolvedSrc || !/^(https?:\/\/|\.?\/api\/book\/|data:image\/(?:png|jpe?g|gif|webp|avif);base64,)/i.test(normSrc)) {
        img.remove();
        return;
      }
      img.setAttribute('src', resolvedSrc);
      img.removeAttribute('srcset');
      img.removeAttribute('width');
      img.removeAttribute('height');
      img.removeAttribute('style');
    });

    body.querySelectorAll('a[href]').forEach(a => {
      const href = (a.getAttribute('href') || '').trim();
      if (!href) { a.removeAttribute('href'); return; }
      const normHref = href.replace(/[\x00-\x20]+/g, '');
      if (/^(https?:|mailto:)/i.test(normHref)) {
        a.setAttribute('href', href);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      } else if (/^[a-z][a-z0-9+.-]*:/i.test(normHref)) {
        a.removeAttribute('href');
      } else {
        const resolved = String(resolveInternalLink(href) || '').replace(/^#+/, '');
        if (resolved) {
          a.setAttribute('data-x', resolved);
          a.setAttribute('href', '#' + resolved);
        } else {
          a.removeAttribute('href');
        }
      }
    });

    const allowedAttrs = new Set(['id', 'src', 'href', 'data-x', 'data-p', 'alt', 'colspan', 'rowspan', 'class', 'target', 'rel', 'role', 'loading']);
    const allowedClasses = new Set(['fn-ref', 'pg', 'scanpage']);
    body.querySelectorAll('*').forEach(el => {
      const tagLower = el.tagName.toLowerCase();
      for (const attr of [...el.attributes]) {
        const nm = attr.name.toLowerCase();
        if ((nm === 'epub:type' || nm === 'role') && /noteref|footnote|rearnote/i.test(attr.value)) {
          el.classList.add('fn-ref');
          if (tagLower === 'a') el.setAttribute('role', 'doc-noteref');
        }
        if (
          !allowedAttrs.has(nm) ||
          (nm === 'href' && tagLower !== 'a') ||
          ((nm === 'target' || nm === 'rel') && tagLower !== 'a') ||
          (nm === 'src' && tagLower !== 'img') ||
          (nm === 'data-p' && !/^\d+$/.test(attr.value))
        ) {
          el.removeAttribute(attr.name);
        }
      }
      if (el.hasAttribute('class')) {
        const kept = [...el.classList].filter(c => allowedClasses.has(c));
        if (kept.length) el.className = kept.join(' ');
        else el.removeAttribute('class');
      }
    });

    return body.innerHTML.trim();
  }

  function extractFirstHeading(htmlStr) {
    const doc = new DOMParser().parseFromString(`<body>${htmlStr}</body>`, 'text/html');
    const h = doc.querySelector('h1, h2, h3, h4');
    return h ? h.textContent.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  }

  async function parseEpubFile(file, bid, onProgress) {
    onProgress?.('正在解压 EPUB 结构…');
    const buf = await file.arrayBuffer();
    const zip = openZipArchive(buf);
    const fallbackTitle = file.name.replace(/\.[^.]+$/, '');

    let opfPath = '';
    const containerXml = await zip.readText('META-INF/container.xml');
    if (containerXml) {
      const m = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      if (m) opfPath = normPosixPath(m[1]);
    }
    if (!opfPath || !zip.has(opfPath)) {
      opfPath = zip.names.find(n => n.toLowerCase().endsWith('.opf')) || '';
    }
    if (!opfPath) throw new Error('无效的 EPUB 文件：未找到 OPF 元数据');

    const opfDir = dirnamePosix(opfPath);
    const opfXml = await zip.readText(opfPath);
    if (/<!entity/i.test(opfXml.slice(0, 16384))) throw new Error('EPUB 元数据含不安全的外部实体声明，已拒绝解析');
    const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');
    const byLocal = (root, local) => [...root.getElementsByTagName('*')].filter(e => e.localName === local);

    const rawTitle = byLocal(opfDoc, 'title')[0]?.textContent || '';
    const rawAuthor = byLocal(opfDoc, 'creator')[0]?.textContent || '';
    const title = cleanBookTitle(rawTitle, fallbackTitle);
    const author = rawAuthor.replace(/\s+/g, ' ').trim();

    let coverId = '';
    for (const meta of byLocal(opfDoc, 'meta')) {
      if ((meta.getAttribute('name') || '').toLowerCase() === 'cover' && meta.getAttribute('content')) {
        coverId = meta.getAttribute('content');
      }
    }

    const manifest = new Map();
    for (const item of byLocal(opfDoc, 'item')) {
      const id = item.getAttribute('id') || '';
      const href = item.getAttribute('href') || '';
      if (!id || !href) continue;
      let decHref = href;
      try { decHref = decodeURIComponent(href); } catch { }
      manifest.set(id, {
        id,
        href: joinPosix(opfDir, decHref),
        mediaType: (item.getAttribute('media-type') || '').toLowerCase(),
        props: item.getAttribute('properties') || ''
      });
    }

    const spineEl = byLocal(opfDoc, 'spine')[0];
    const ncxId = spineEl?.getAttribute('toc') || '';
    const spineIds = byLocal(opfDoc, 'itemref').map(ir => ir.getAttribute('idref')).filter(Boolean);

    // 提取封面与图片资源
    const docPathSet = new Set(spineIds.map(id => manifest.get(id)?.href).filter(Boolean));
    const resBlobs = []; // [relPath, Uint8Array, mime]
    for (const name of zip.names) {
      if (docPathSet.has(name)) continue;
      const low = name.toLowerCase();
      if (/\.(jpe?g|png|webp|gif|svg|avif|bmp)$/.test(low)) {
        const bytes = await zip.readBytes(name);
        if (bytes) resBlobs.push([name, bytes, guessMimeByPath(name)]);
      }
    }

    let coverCandPath = '';
    if (coverId && manifest.has(coverId)) coverCandPath = manifest.get(coverId).href;
    if (!coverCandPath) {
      for (const it of manifest.values()) {
        if ((it.props || '').includes('cover-image')) { coverCandPath = it.href; break; }
      }
    }
    if (!coverCandPath) {
      coverCandPath = zip.names.find(n => /cover.*\.(jpe?g|png|webp)$/i.test(n)) || '';
    }
    let coverThumb = null;
    if (coverCandPath && zip.has(coverCandPath)) {
      const covBytes = await zip.readBytes(coverCandPath);
      if (covBytes) coverThumb = await makeCoverThumbnailBlob(covBytes, guessMimeByPath(coverCandPath));
    }

    // 提取目录 (EPUB3 nav 或 EPUB2 NCX)
    const rawToc = [];
    const addRawToc = (lbl, hrefStr, lv) => {
      const cleanLbl = String(lbl || '').replace(/\s+/g, ' ').trim();
      if (!cleanLbl || !hrefStr) return;
      const [hPart, aPart = ''] = hrefStr.split('#');
      let decPath = hPart, decAnchor = aPart;
      try { decPath = decodeURIComponent(hPart); } catch { }
      try { decAnchor = decodeURIComponent(aPart); } catch { }
      rawToc.push({ title: cleanLbl.slice(0, 120), href: normPosixPath(decPath), anchor: decAnchor, level: lv });
    };

    const navItem = [...manifest.values()].find(v => (v.props || '').split(/\s+/).includes('nav'));
    if (navItem && zip.has(navItem.href)) {
      const navDir = dirnamePosix(navItem.href);
      const navDoc = new DOMParser().parseFromString(await zip.readText(navItem.href), 'text/html');
      const tocNav = [...navDoc.querySelectorAll('nav')].find(n => /toc/i.test(n.getAttribute('epub:type') || n.getAttribute('type') || '')) || navDoc.querySelector('nav');
      const walkOl = (olEl, lv) => {
        if (!olEl) return;
        for (const li of [...olEl.children].filter(x => x.tagName === 'LI')) {
          const a = li.querySelector(':scope > a, :scope > span > a');
          if (a) {
            const h = a.getAttribute('href') || '';
            if (h && !/^(https?:|mailto:)/i.test(h)) addRawToc(a.textContent, joinPosix(navDir, h), lv);
          }
          for (const sub of [...li.children].filter(x => x.tagName === 'OL' || x.tagName === 'UL')) {
            walkOl(sub, Math.min(3, lv + 1));
          }
        }
      };
      if (tocNav) walkOl(tocNav.querySelector('ol, ul'), 1);
    }

    if (!rawToc.length && ncxId && manifest.has(ncxId)) {
      const ncxHref = manifest.get(ncxId).href;
      const ncxDir = dirnamePosix(ncxHref);
      const ncxDoc = new DOMParser().parseFromString(await zip.readText(ncxHref), 'application/xml');
      const navMap = byLocal(ncxDoc, 'navMap')[0];
      const walkNp = (parent, lv) => {
        if (!parent) return;
        for (const np of [...parent.children].filter(e => e.localName === 'navPoint')) {
          const lbl = byLocal(np, 'text')[0]?.textContent || '';
          const contentEl = [...np.children].find(e => e.localName === 'content');
          const srcAttr = contentEl?.getAttribute('src') || '';
          if (srcAttr) addRawToc(lbl, joinPosix(ncxDir, srcAttr), lv);
          walkNp(np, Math.min(3, lv + 1));
        }
      };
      walkNp(navMap, 1);
    }

    const tocTitleByPath = new Map();
    for (const t of rawToc) {
      if (!tocTitleByPath.has(t.href)) tocTitleByPath.set(t.href, t.title);
    }

    // 逐章清洗与写入
    const chapters = []; // { i, title, html, text, chars, imgs, src }
    const pathToChIdx = new Map();
    let totalSpine = spineIds.length || 1;
    let processed = 0;

    for (const sid of spineIds) {
      processed++;
      if (processed % 6 === 0) onProgress?.(`正在排版章节 (${processed}/${totalSpine})…`);
      const it = manifest.get(sid);
      if (!it) continue;
      if (!it.mediaType.includes('html') && !/\.(xhtml|html|htm)$/i.test(it.href)) continue;
      const rawCh = await zip.readText(it.href);
      if (!rawCh) continue;
      const chDir = dirnamePosix(it.href);

      const resolveAsset = s => {
        if (/^(https?:|data:|blob:)/i.test(s)) return s;
        let cleanS = s.split('#')[0].split('?')[0];
        try { cleanS = decodeURIComponent(cleanS); } catch { }
        const full = joinPosix(chDir, cleanS);
        return `./api/book/${encodeURIComponent(bid)}/res/${full.split('/').map(encodeURIComponent).join('/')}`;
      };
      const resolveLink = s => {
        if (/^(https?:|mailto:|data:)/i.test(s)) return s;
        const [pPart, fPart = ''] = s.split('#');
        const frag = fPart ? '#' + (() => { try { return decodeURIComponent(fPart); } catch { return fPart; } })() : '';
        if (!pPart) return frag;
        let decP = pPart;
        try { decP = decodeURIComponent(pPart); } catch { }
        return joinPosix(chDir, decP) + frag;
      };

      const cleanedHtml = sanitizeChapterDom(rawCh, resolveAsset, resolveLink);
      const txt = plainTextFromHtml(cleanedHtml);
      if (!txt.trim() && !cleanedHtml.includes('<img')) continue;
      const chIdx = chapters.length;
      const chTitle = tocTitleByPath.get(it.href) || extractFirstHeading(cleanedHtml) || `第 ${chIdx + 1} 节`;
      const imgCount = (cleanedHtml.match(/<img\b/gi) || []).length;
      chapters.push({ i: chIdx, title: chTitle, html: cleanedHtml, text: txt, chars: txt.length, imgs: imgCount, src: it.href });
      if (!pathToChIdx.has(it.href)) pathToChIdx.set(it.href, chIdx);
    }

    if (!chapters.length) throw new Error('该 EPUB 中未识别到可读正文');

    const toc = rawToc
      .filter(t => pathToChIdx.has(t.href))
      .map(t => ({ title: t.title, ch: pathToChIdx.get(t.href), anchor: t.anchor || '', level: t.level || 1 }));
    if (!toc.length) {
      for (const c of chapters) toc.push({ title: c.title, ch: c.i, anchor: '', level: 1 });
    }

    return { title, author, kind: 'epub', chapters, toc, resBlobs, coverThumb, pages: 0 };
  }

  /* ══════════════════════ 2. PDF 智能重排解析器（含扫描件自适应） ══════════════════════ */
  let pdfjsLibPromise = null;
  async function ensurePdfJsLoaded() {
    if (pdfjsLibPromise) return pdfjsLibPromise;
    pdfjsLibPromise = (async () => {
      let lastErr = null;
      for (let i = 0; i < PDFJS_URLS.length; i++) {
        try {
          const mod = await import(PDFJS_URLS[i]);
          mod.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URLS[i];
          return mod;
        } catch (e) {
          lastErr = e;
        }
      }
      pdfjsLibPromise = null;
      throw new Error('加载 PDF 解析组件失败，请确认网络畅通后重试（' + (lastErr?.message || '') + '）');
    })();
    return pdfjsLibPromise;
  }

  async function renderPdfPageJpeg(page, targetWidth = 960, quality = 0.82) {
    const vp1 = page.getViewport({ scale: 1 });
    let scale = Math.min(2.2, targetWidth / Math.max(1, vp1.width));
    const maxPixels = 12_500_000;
    if (vp1.width * vp1.height * scale * scale > maxPixels) {
      scale = Math.sqrt(maxPixels / Math.max(1, vp1.width * vp1.height));
    }
    const vp = page.getViewport({ scale });
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(vp.width));
    cv.height = Math.max(1, Math.round(vp.height));
    const ctx = cv.getContext('2d');
    if (!ctx) throw new Error('设备画布初始化失败');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', quality));
    cv.width = 0; cv.height = 0;
    if (!blob) throw new Error('PDF 页面渲染超出设备内存上限');
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function parsePdfFile(file, bid, onProgress) {
    onProgress?.('正在加载 PDF 排版引擎…');
    const pdfjs = await ensurePdfJsLoaded();
    const buf = await file.arrayBuffer();
    const u8Data = new Uint8Array(buf);
    let doc;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      doc = await pdfjs.getDocument({
        data: u8Data,
        useSystemFonts: true
      }).promise;
    } else {
      try {
        doc = await pdfjs.getDocument({
          data: u8Data.slice(0),
          useSystemFonts: true,
          cMapUrl: PDFJS_CMAP_URL,
          cMapPacked: true,
          standardFontDataUrl: PDFJS_STD_FONT_URL
        }).promise;
      } catch {
        doc = await pdfjs.getDocument({
          data: u8Data,
          useSystemFonts: true
        }).promise;
      }
    }
    const numPages = doc.numPages || 1;
    const fallbackTitle = file.name.replace(/\.[^.]+$/, '');

    let metaTitle = '', metaAuthor = '';
    try {
      const meta = await doc.getMetadata();
      metaTitle = meta?.info?.Title || '';
      metaAuthor = meta?.info?.Author || '';
    } catch { }
    const title = cleanBookTitle(metaTitle, fallbackTitle);
    const author = String(metaAuthor || '').replace(/\s+/g, ' ').trim();

    // 渲染第 1 页作为精致封面缩略图
    let coverThumb = null;
    try {
      const p1 = await doc.getPage(1);
      const covBytes = await renderPdfPageJpeg(p1, 380, 0.84);
      coverThumb = { bytes: covBytes, mime: 'image/jpeg' };
    } catch { }

    // 抽样统计正文字号与页眉页脚高频文本
    const pageLinesAll = [];
    const sizeWeights = new Map();
    const edgeFreq = new Map();
    let totalExtractedChars = 0;

    for (let pno = 1; pno <= numPages; pno++) {
      if (pno === 1 || pno % 8 === 0 || pno === numPages) {
        onProgress?.(`正在抽取 PDF 文字 (${pno}/${numPages} 页)…`);
      }
      const page = await doc.getPage(pno);
      const vp = page.getViewport({ scale: 1 });
      const H = vp.height || 800;
      const tc = await page.getTextContent();

      // 按 Y 坐标归并同一行文字
      const rowBuckets = [];
      for (const item of (tc.items || [])) {
        const str = String(item.str || '');
        if (!str.trim()) continue;
        const x = item.transform ? item.transform[4] : 0;
        const y = item.transform ? item.transform[5] : 0;
        const sz = Math.round((Math.hypot(item.transform?.[0] || 10, item.transform?.[1] || 0) || 10) * 2) / 2;
        sizeWeights.set(sz, (sizeWeights.get(sz) || 0) + str.length);
        totalExtractedChars += str.length;

        let bucket = rowBuckets.find(b => Math.abs(b.y - y) <= Math.max(3.5, sz * 0.38));
        if (!bucket) {
          bucket = { y, maxSz: sz, parts: [] };
          rowBuckets.push(bucket);
        } else if (sz > bucket.maxSz) {
          bucket.maxSz = sz;
        }
        bucket.parts.push({ x, str });
      }
      rowBuckets.sort((a, b) => b.y - a.y); // PDF 坐标自下而上，反转为自上而下

      const lines = rowBuckets.map(b => {
        b.parts.sort((m, n) => m.x - n.x);
        let text = '';
        for (const pt of b.parts) {
          if (text && /[A-Za-z0-9]$/.test(text) && /^[A-Za-z0-9]/.test(pt.str)) text += ' ';
          text += pt.str;
        }
        text = text.replace(/\s+/g, ' ').trim();
        const relY = 1 - (b.y / H);
        if (relY < 0.085 || relY > 0.915) {
          const normKey = text.replace(/\d+/g, '#').slice(0, 50);
          edgeFreq.set(normKey, (edgeFreq.get(normKey) || 0) + 1);
        }
        return { text, sz: b.maxSz, relY, x: b.parts[0]?.x || 0 };
      }).filter(l => l.text);

      pageLinesAll.push({ pno, lines });
    }

    // 扫描版 PDF 自动降级为清晰页图阅读模式
    if ((totalExtractedChars / Math.max(1, numPages)) < 32) {
      const resBlobs = [];
      const chapters = [];
      const groupSize = 12;
      for (let startP = 1; startP <= numPages; startP += groupSize) {
        const endP = Math.min(numPages, startP + groupSize - 1);
        const htmlParts = [];
        for (let pno = startP; pno <= endP; pno++) {
          onProgress?.(`扫描版 PDF：正在渲染高清页图 (${pno}/${numPages})…`);
          const page = await doc.getPage(pno);
          const jpgBytes = await renderPdfPageJpeg(page, 1080, 0.8);
          const relName = `scan-${String(pno).padStart(4, '0')}.jpg`;
          resBlobs.push([relName, jpgBytes, 'image/jpeg']);
          htmlParts.push(`<span class="pg" data-p="${pno}"></span><img class="scanpage" src="./api/book/${encodeURIComponent(bid)}/res/${relName}" alt="第 ${pno} 页"/>`);
        }
        const chIdx = chapters.length;
        const chTitle = numPages <= groupSize ? title : `第 ${startP}–${endP} 页`;
        const chHtml = htmlParts.join('\n');
        chapters.push({ i: chIdx, title: chTitle, html: chHtml, text: '', chars: 0, imgs: endP - startP + 1 });
      }
      const toc = chapters.map(c => ({ title: c.title, ch: c.i, anchor: '', level: 1 }));
      return { title, author, kind: 'pdf-scan', chapters, toc, resBlobs, coverThumb, pages: numPages };
    }

    // 计算正文字号与需剥离的重复页眉页脚
    let bodySize = 10.5, bestWeight = 0;
    for (const [sz, w] of sizeWeights.entries()) {
      if (w > bestWeight) { bestWeight = w; bodySize = sz; }
    }
    const dropEdges = new Set();
    const minRepeat = Math.max(3, Math.floor(numPages * 0.28));
    for (const [k, cnt] of edgeFreq.entries()) {
      if (cnt >= minRepeat) dropEdges.add(k);
    }

    const chapters = [];
    let curTitle = '';
    let curHtml = [];
    let paraBuf = '';

    const flushPara = () => {
      const t = paraBuf.trim();
      paraBuf = '';
      if (t) curHtml.push(`<p>${escHtml(t)}</p>`);
    };

    const flushChapter = () => {
      flushPara();
      if (!curHtml.length) return;
      const chHtml = curHtml.join('\n');
      const txt = plainTextFromHtml(chHtml);
      if (txt.trim()) {
        const chIdx = chapters.length;
        chapters.push({
          i: chIdx,
          title: curTitle || (chIdx === 0 ? title : `第 ${chIdx + 1} 节`),
          html: chHtml,
          text: txt,
          chars: txt.length,
          imgs: 0
        });
      }
      curHtml = [];
    };

    for (const { pno, lines } of pageLinesAll) {
      curHtml.push(`<span class="pg" data-p="${pno}"></span>`);
      for (const ln of lines) {
        if (ln.relY < 0.085 || ln.relY > 0.915) {
          const normKey = ln.text.replace(/\d+/g, '#').slice(0, 50);
          if (dropEdges.has(normKey) || /^\d{1,4}$/.test(ln.text)) continue;
        }
        const isHeading = (ln.sz >= bodySize * 1.24 && ln.text.length <= 48 && !/[。；，,.;]$/.test(ln.text)) ||
                          (CH_TITLE_RE.test(ln.text) && ln.text.length <= 45);
        if (isHeading) {
          flushPara();
          if (curHtml.some(x => x.startsWith('<p>')) && plainTextFromHtml(curHtml.join('')).length > 900) {
            flushChapter();
          }
          curTitle = ln.text;
          curHtml.push(`<h2>${escHtml(ln.text)}</h2>`);
          continue;
        }
        if (!paraBuf) {
          paraBuf = ln.text;
        } else {
          const prevEndsSentence = /[。！？…”’"'\.!\?：:]$/.test(paraBuf) && paraBuf.length > 42;
          if (prevEndsSentence && ln.text.length < 30) {
            flushPara();
            paraBuf = ln.text;
          } else {
            const joinSpace = /[A-Za-z0-9]$/.test(paraBuf) && /^[A-Za-z0-9]/.test(ln.text) ? ' ' : '';
            paraBuf = paraBuf.replace(/([A-Za-z])-\s*$/, '$1') + joinSpace + ln.text;
            if (/[。！？\.!\?][”’"']?$/.test(ln.text) && paraBuf.length >= 160) {
              flushPara();
            }
          }
        }
      }
    }
    flushChapter();

    // 若整本 PDF 没有明显大标题导致单章过长，按约 1.2 万字自动温和切节便于快速加载与进度定位
    if (chapters.length === 1 && chapters[0].chars > 45000) {
      const allParas = [...chapters[0].html.matchAll(/<span class="pg"[^>]*><\/span>|<p>[\s\S]*?<\/p>|<h2>[\s\S]*?<\/h2>/g)].map(m => m[0]);
      chapters.length = 0;
      let chunk = [], sz = 0, sec = 1;
      for (const block of allParas) {
        chunk.push(block);
        sz += block.length;
        if (sz >= 14000 && block.startsWith('<p>')) {
          const h = chunk.join('\n');
          const t = plainTextFromHtml(h);
          chapters.push({ i: chapters.length, title: `第 ${sec++} 节`, html: h, text: t, chars: t.length, imgs: 0 });
          chunk = []; sz = 0;
        }
      }
      if (chunk.length) {
        const h = chunk.join('\n');
        const t = plainTextFromHtml(h);
        if (t.trim()) chapters.push({ i: chapters.length, title: `第 ${sec} 节`, html: h, text: t, chars: t.length, imgs: 0 });
      }
    }

    if (!chapters.length) throw new Error('未能从该 PDF 中提取出有效内容');
    const toc = chapters.map(c => ({ title: c.title, ch: c.i, anchor: '', level: 1 }));
    return { title, author, kind: 'pdf', chapters, toc, resBlobs: [], coverThumb, pages: numPages };
  }

  /* ══════════════════════ 3. Word (.docx) 解析器 ══════════════════════ */
  async function parseDocxFile(file, bid, onProgress) {
    onProgress?.('正在解析 Word 文档…');
    const buf = await file.arrayBuffer();
    const zip = openZipArchive(buf);
    const fallbackTitle = file.name.replace(/\.[^.]+$/, '');
    const byLocal = (root, local) => [...root.getElementsByTagName('*')].filter(e => e.localName === local);

    let rawTitle = '', rawAuthor = '';
    const coreXml = await zip.readText('docProps/core.xml');
    if (coreXml) {
      const coreDoc = new DOMParser().parseFromString(coreXml, 'application/xml');
      rawTitle = byLocal(coreDoc, 'title')[0]?.textContent || '';
      rawAuthor = byLocal(coreDoc, 'creator')[0]?.textContent || '';
    }

    const rels = new Map();
    const relsXml = await zip.readText('word/_rels/document.xml.rels');
    if (relsXml) {
      const relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
      for (const el of byLocal(relsDoc, 'Relationship')) {
        if (el.getAttribute('Id')) rels.set(el.getAttribute('Id'), el.getAttribute('Target') || '');
      }
    }

    const resBlobs = [];
    const savedMedia = new Set();
    const putMedia = async rId => {
      const tgt = rels.get(rId) || '';
      if (!tgt) return '';
      const cleanName = tgt.replace(/\\/g, '/').split('/').pop();
      if (!cleanName) return '';
      if (!savedMedia.has(cleanName)) {
        for (const cand of ['word/' + tgt.replace(/^\/+/, ''), 'word/media/' + cleanName, tgt.replace(/^\/+/, '')]) {
          if (zip.has(cand)) {
            const b = await zip.readBytes(cand);
            if (b) {
              resBlobs.push([cleanName, b, guessMimeByPath(cleanName)]);
              savedMedia.add(cleanName);
              break;
            }
          }
        }
      }
      return savedMedia.has(cleanName) ? `./api/book/${encodeURIComponent(bid)}/res/${encodeURIComponent(cleanName)}` : '';
    };

    const docXml = await zip.readText('word/document.xml');
    if (!docXml) throw new Error('无效的 Word (.docx) 文件');
    const xmlDoc = new DOMParser().parseFromString(docXml, 'application/xml');
    const bodyEl = byLocal(xmlDoc, 'body')[0];
    if (!bodyEl) throw new Error('Word 文档内容为空');

    const blocks = []; // { level, title, html }
    for (const node of [...bodyEl.children]) {
      if (node.localName === 'p') {
        const pStyle = byLocal(node, 'pStyle')[0]?.getAttribute('w:val') || byLocal(node, 'pStyle')[0]?.getAttribute('val') || '';
        let lv = 0;
        const hm = pStyle.match(/^(?:Heading|标题)\s*([1-3])/i) || (/^[1-3]$/.test(pStyle) ? [null, pStyle] : null);
        if (hm) lv = Number(hm[1]);

        const parts = [];
        for (const r of [...node.children]) {
          if (r.localName === 'r') {
            let chunk = '';
            for (const sub of [...r.getElementsByTagName('*')]) {
              if (sub.localName === 't') chunk += escHtml(sub.textContent || '');
              else if (sub.localName === 'br') chunk += '<br/>';
              else if (sub.localName === 'blip') {
                const embedId = sub.getAttribute('r:embed') || sub.getAttribute('embed') || '';
                const imgUrl = await putMedia(embedId);
                if (imgUrl) chunk += `<img src="${imgUrl}" alt=""/>`;
              }
            }
            const rPr = [...r.children].find(x => x.localName === 'rPr');
            const isB = rPr && [...rPr.children].some(x => x.localName === 'b');
            const isI = rPr && [...rPr.children].some(x => x.localName === 'i');
            if (chunk.trim()) {
              if (isB && !lv) chunk = `<strong>${chunk}</strong>`;
              if (isI) chunk = `<em>${chunk}</em>`;
            }
            parts.push(chunk);
          }
        }
        const inner = parts.join('').trim();
        if (!inner) continue;
        const plain = plainTextFromHtml(inner).trim();
        if (lv) blocks.push({ level: lv, title: plain.slice(0, 80), html: `<h${lv}>${inner}</h${lv}>` });
        else blocks.push({ level: 0, title: '', html: `<p>${inner}</p>` });
      } else if (node.localName === 'tbl') {
        const rows = [];
        for (const tr of [...node.children].filter(x => x.localName === 'tr')) {
          const cells = [...tr.children].filter(x => x.localName === 'tc').map(tc => `<td>${escHtml(tc.textContent || '').trim()}</td>`);
          if (cells.length) rows.push(`<tr>${cells.join('')}</tr>`);
        }
        if (rows.length) blocks.push({ level: 0, title: '', html: `<table><tbody>${rows.join('')}</tbody></table>` });
      }
    }

    const title = cleanBookTitle(rawTitle || (blocks[0]?.level === 1 ? blocks[0].title : ''), fallbackTitle);
    const author = rawAuthor.replace(/\s+/g, ' ').trim();

    const chapters = [];
    let curT = '', curH = [];
    const flush = () => {
      if (!curH.length) return;
      const h = curH.join('\n');
      const t = plainTextFromHtml(h);
      if (t.trim() || h.includes('<img')) {
        chapters.push({ i: chapters.length, title: curT || title, html: h, text: t, chars: t.length, imgs: (h.match(/<img\b/g) || []).length });
      }
      curH = [];
    };
    for (const b of blocks) {
      if (b.level === 1 || b.level === 2) {
        flush();
        curT = b.title;
      }
      curH.push(b.html);
    }
    flush();
    if (!chapters.length) throw new Error('该 Word 文档没有可读文字');
    const toc = chapters.map(c => ({ title: c.title, ch: c.i, anchor: '', level: 1 }));
    return { title, author, kind: 'docx', chapters, toc, resBlobs, coverThumb: null, pages: 0 };
  }

  /* ══════════════════════ 4. TXT / Markdown / HTML 解析器 ══════════════════════ */
  function renderSimpleMarkdown(mdText) {
    const lines = mdText.replace(/\r\n?/g, '\n').split('\n');
    const blocks = [];
    let para = [];
    const inlineMd = s => escHtml(s)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

    const flush = () => {
      if (para.length) {
        blocks.push({ level: 0, title: '', html: `<p>${inlineMd(para.join(' ').trim())}</p>` });
        para = [];
      }
    };
    for (const ln of lines) {
      const hm = ln.match(/^(#{1,4})\s+(.+?)\s*#*$/);
      if (hm) {
        flush();
        const lv = hm[1].length;
        const plain = hm[2].replace(/[*`~]/g, '').trim();
        blocks.push({ level: lv, title: plain, html: `<h${lv}>${inlineMd(hm[2])}</h${lv}>` });
        continue;
      }
      if (!ln.trim()) { flush(); continue; }
      if (/^>\s?/.test(ln)) {
        flush();
        blocks.push({ level: 0, title: '', html: `<blockquote><p>${inlineMd(ln.replace(/^>\s?/, ''))}</p></blockquote>` });
        continue;
      }
      para.push(ln.trim());
    }
    flush();
    return blocks;
  }

  async function parseTextOrHtmlFile(file, bid, ext) {
    const u8 = new Uint8Array(await file.arrayBuffer());
    const raw = decodeSmartText(u8);
    const fallbackTitle = cleanBookTitle(file.name.replace(/\.[^.]+$/, ''), '导入文档');

    if (ext === 'html' || ext === 'htm') {
      const safeHtmlImg = s => /^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(String(s || '').trim()) ? String(s).trim() : '';
      const cleaned = sanitizeChapterDom(raw, safeHtmlImg, s => String(s || '').replace(/^#/, ''));
      const txt = plainTextFromHtml(cleaned);
      if (!txt.trim()) throw new Error('HTML 文件内容为空');
      const chapters = [{ i: 0, title: fallbackTitle, html: cleaned, text: txt, chars: txt.length, imgs: 0 }];
      return { title: fallbackTitle, author: '', kind: 'html', chapters, toc: [{ title: fallbackTitle, ch: 0, anchor: '', level: 1 }], resBlobs: [], coverThumb: null, pages: 0 };
    }

    if (ext === 'md' || ext === 'markdown') {
      const blocks = renderSimpleMarkdown(raw);
      const chapters = [];
      let curT = '', curH = [];
      const flush = () => {
        if (!curH.length) return;
        const h = curH.join('\n');
        const t = plainTextFromHtml(h);
        if (t.trim()) chapters.push({ i: chapters.length, title: curT || fallbackTitle, html: h, text: t, chars: t.length, imgs: 0 });
        curH = [];
      };
      for (const b of blocks) {
        if (b.level === 1 || b.level === 2) { flush(); curT = b.title; }
        curH.push(b.html);
      }
      flush();
      if (!chapters.length) throw new Error('Markdown 内容为空');
      return { title: fallbackTitle, author: '', kind: 'md', chapters, toc: chapters.map(c => ({ title: c.title, ch: c.i, anchor: '', level: 1 })), resBlobs: [], coverThumb: null, pages: 0 };
    }

    // TXT：识别章节头，超长无章文本自动按 1.2 万字切节
    const lines = raw.replace(/\r\n?/g, '\n').split('\n');
    const chapters = [];
    let curT = '', buf = [];
    const flushTxt = () => {
      const paras = buf.map(x => x.trim()).filter(Boolean);
      buf = [];
      if (!paras.length) return;
      const h = paras.map(p => `<p>${escHtml(p)}</p>`).join('\n');
      const t = paras.join('\n');
      chapters.push({ i: chapters.length, title: curT || (chapters.length === 0 ? fallbackTitle : `第 ${chapters.length + 1} 节`), html: h, text: t, chars: t.length, imgs: 0 });
    };
    for (const ln of lines) {
      const s = ln.trim();
      if (CH_TITLE_RE.test(s) && s.length <= 45) {
        flushTxt();
        curT = s;
        buf.push(s);
        continue;
      }
      buf.push(ln);
    }
    flushTxt();

    if (chapters.length === 1 && chapters[0].chars > 50000) {
      const allP = lines.map(x => x.trim()).filter(Boolean);
      chapters.length = 0;
      let chunk = [], sz = 0, sec = 1;
      for (const p of allP) {
        chunk.push(`<p>${escHtml(p)}</p>`);
        sz += p.length;
        if (sz >= 12000) {
          const h = chunk.join('\n');
          const t = plainTextFromHtml(h);
          chapters.push({ i: chapters.length, title: `第 ${sec++} 节`, html: h, text: t, chars: t.length, imgs: 0 });
          chunk = []; sz = 0;
        }
      }
      if (chunk.length) {
        const h = chunk.join('\n');
        const t = plainTextFromHtml(h);
        chapters.push({ i: chapters.length, title: `第 ${sec} 节`, html: h, text: t, chars: t.length, imgs: 0 });
      }
    }
    if (!chapters.length) throw new Error('文本文件内容为空');
    return { title: fallbackTitle, author: '', kind: 'txt', chapters, toc: chapters.map(c => ({ title: c.title, ch: c.i, anchor: '', level: 1 })), resBlobs: [], coverThumb: null, pages: 0 };
  }

  /* ══════════════════════ 5. 统一导入入口与分享接收处理 ══════════════════════ */
  async function importFilesOnMobileStandalone(fileList) {
    const files = [...(fileList || [])].filter(Boolean);
    if (!files.length) return;
    if (typeof window.saveImportedBookToStandalone !== 'function') {
      toast('云端存储尚未就绪，请稍候再试');
      return;
    }

    let lastImportedBid = '';
    modal('正在导入书籍', `
      <p id="mImpStatus" style="margin-top:0">准备读取文件…</p>
      <div class="cloud-prog-bar"><i id="mImpBar" style="width:12%"></i></div>
      <p class="muted" style="font-size:.83em;margin:.6em 0 0">本机直接重排排版，导完自动打开并后台同步至 Google 云盘与电脑书架。</p>
    `);
    const setProg = (pct, msg) => {
      const st = document.getElementById('mImpStatus');
      const bar = document.getElementById('mImpBar');
      if (st) st.textContent = msg;
      if (bar) bar.style.width = pct + '%';
    };

    try {
      for (let idx = 0; idx < files.length; idx++) {
        const file = files[idx];
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        if (!['epub', 'pdf', 'docx', 'txt', 'md', 'markdown', 'htm', 'html'].includes(ext)) {
          throw new Error(`手机端暂不支持直接解析 .${ext}（MOBI/AZW3 请在电脑端静读导入后自动同步到手机）`);
        }

        setProg(20, `正在读取《${file.name}》…`);
        const rawBuf = await file.arrayBuffer();
        const chash = (await sha256Hex(rawBuf)).slice(0, 32);
        const baseName = file.name.replace(/\.[^.]+$/, '');
        const bid = `${slugTitle(baseName)}-${chash.slice(0, 6)}`;

        let parsed;
        if (ext === 'epub') parsed = await parseEpubFile(file, bid, m => setProg(50, m));
        else if (ext === 'pdf') parsed = await parsePdfFile(file, bid, m => setProg(55, m));
        else if (ext === 'docx') parsed = await parseDocxFile(file, bid, m => setProg(55, m));
        else parsed = await parseTextOrHtmlFile(file, bid, ext);

        setProg(85, `正在存入本机书架：《${parsed.title}》…`);
        const spineMeta = parsed.chapters.map(c => ({
          i: c.i, title: c.title, chars: c.chars, imgs: c.imgs || 0, ...(c.src ? { src: c.src } : {})
        }));
        const cum = [];
        let acc = 0;
        for (const s of spineMeta) { cum.push(acc); acc += s.chars; }
        const wcum = [];
        let wacc = 0;
        for (const s of spineMeta) { wcum.push(wacc); wacc += s.chars + (s.imgs || 0) * 700; }
        const allText = parsed.chapters.map(c => c.text || '').join('');
        const isTrad = detectTraditional(allText);

        const bookObj = {
          id: bid,
          chash,
          title: parsed.title,
          author: parsed.author || '',
          cover: parsed.coverThumb ? 'cover.jpg' : '',
          kind: parsed.kind,
          ext: '.' + ext,
          chars: acc,
          chapters: spineMeta.length,
          pages: parsed.pages || 0,
          added: Date.now() / 1000,
          spine: spineMeta,
          toc: parsed.toc,
          cum,
          wcum,
          wtotal: wacc || 1,
          trad: isTrad,
          contentRevision: 0
        };

        await window.saveImportedBookToStandalone({
          bid,
          bookObj,
          chapters: parsed.chapters,
          allText,
          resBlobs: parsed.resBlobs,
          coverThumb: parsed.coverThumb
        });
        lastImportedBid = bid;
      }

      closeModal();
      if (typeof loadLibrary === 'function') await loadLibrary();
      toast('导入成功 · 后台正在自动同步回云盘与电脑', 3200);
      if (lastImportedBid && files.length === 1 && typeof openBook === 'function') {
        await openBook(lastImportedBid);
      }
    } catch (err) {
      closeModal();
      toast(err.message || '导入失败', 4500);
    }
  }

  function initMobileImporterBindings() {
    if (!(typeof IS_CLOUD_STANDALONE !== 'undefined' && IS_CLOUD_STANDALONE)) return;

    const impBtn = document.getElementById('btnImport');
    const picker = document.getElementById('filePicker');
    if (picker) {
      // iOS 文件选择器：同时声明扩展名与标准 MIME，确保微信「存储到文件」后的最近项目全部可点选
      picker.setAttribute('accept', '.epub,.pdf,.docx,.txt,.md,.markdown,.htm,.html,application/epub+zip,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown,text/html');
      picker.onchange = e => {
        const fs = [...(e.target.files || [])];
        e.target.value = '';
        if (fs.length) importFilesOnMobileStandalone(fs);
      };
    }
    if (impBtn) {
      impBtn.title = '打开微信保存到手机「文件」里的 EPUB / PDF / Word / TXT';
      impBtn.setAttribute('aria-label', '导入书籍');
      impBtn.onclick = e => {
        e.preventDefault();
        e.stopPropagation();
        picker?.click();
      };
    }

    // 支持 iPad 分屏直接从微信拖拽文件进入静读
    document.addEventListener('drop', e => {
      if (document.documentElement.dataset.view !== 'library') return;
      const fs = [...(e.dataTransfer?.files || [])];
      if (fs.length) {
        e.preventDefault();
        e.stopPropagation();
        importFilesOnMobileStandalone(fs);
      }
    }, true);

    // 检查是否有通过系统分享菜单（PWA Share Target）传进来的待导入文件
    if (location.search.includes('shared=err')) {
      history.replaceState(null, '', location.pathname + location.hash);
      setTimeout(() => toast('接收系统分享文件失败（文件可能过大或存储空间不足），请改点右上角「+」导入', 4500), 300);
    } else if (location.search.includes('shared=1') && typeof window.consumePendingSharedFiles === 'function') {
      window.__jingduImportingShared = true;
      history.replaceState(null, '', location.pathname + location.hash);
      window.consumePendingSharedFiles().then(async sharedFiles => {
        if (sharedFiles?.length) {
          await importFilesOnMobileStandalone(sharedFiles);
          await window.ackPendingSharedFiles?.();
        }
      }).finally(() => {
        window.__jingduImportingShared = false;
      }).catch(() => {});
    }
  }

  window.importFilesOnMobileStandalone = importFilesOnMobileStandalone;

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initMobileImporterBindings);
  } else {
    setTimeout(initMobileImporterBindings, 0);
  }
})();
