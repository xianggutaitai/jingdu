'use strict';

let searchGeneration = 0;
let searchTimer = null;
let searchController = null;
let searchPage = 0;
let searchOrigin = null;
let searchOcr = false;
let pendingJump = 0;
let searchPending = false;

function clearSearchResults() {
  clearTimeout(searchTimer);
  searchTimer = null;
  searchController?.abort();
  searchController = null;
  pendingJump = 0;
  searchPending = false;
  $('#searchList').replaceChildren();
  $('#searchStat').textContent = '';
  $('#searchPager').hidden = true;
}

function resetSearch() {
  searchGeneration++;
  clearSearchResults();
  searchOrigin = null;
  searchOcr = false;
  $('#searchOcrRow').hidden = true;
  $('#searchScope').value = 'book';
  $('#searchInput').value = '';
}

function prepareSearchPanel() {
  const scope = $('#searchScope');
  if (!book) scope.value = 'all';
  else if (searchOrigin?.bid !== book.id && scope.value === 'all') scope.value = 'book';
  for (const option of scope.options) option.disabled = !book && option.value !== 'all';
  if (!searchOrigin || searchOrigin.bid !== book?.id || searchOrigin.scope !== scope.value ||
      searchOrigin.rev !== book?.contentRevision || searchOrigin.simp !== simpMode ||
      (scope.value === 'chapter' && searchOrigin.ch !== currentChapter())) doSearch();
  setTimeout(() => { if (!$('#searchPanel').hidden) $('#searchInput').select(); }, 40);
}

function canOfferPdfOcrSearch(query) {
  const clean = (query || '').replace(/^["“]+|["”]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  const cjkCompact = clean.replace(/[\s·.．•・]/g, '');
  if (/^[\u3400-\u9fff\uf900-\ufaff]{2,20}$/.test(cjkCompact)) return true;
  if (/^[A-Za-z][A-Za-z0-9 .'·\-]{3,28}[A-Za-z0-9]$/.test(clean)) {
    return (clean.match(/[A-Za-z]/g) || []).length >= 5;
  }
  return false;
}

function doSearch(reset = true, jump = 0) {
  const generation = ++searchGeneration;
  clearSearchResults();
  const query = $('#searchInput').value.trim();
  const scope = $('#searchScope').value;
  if (reset) {
    searchPage = 0;
    searchOcr = false;
    searchOrigin = { bid: book?.id, ch: book && scope === 'chapter' ? currentChapter() : 0,
                     scope, rev: book?.contentRevision, simp: simpMode };
  }
  const canCheck = (book?.kind === 'pdf' || book?.ext === '.pdf') && scope !== 'all' && canOfferPdfOcrSearch(query);
  if (!canCheck) searchOcr = false;
  $('#searchOcrRow').hidden = !canCheck;
  $('#searchOcr').setAttribute('aria-pressed', String(searchOcr));
  $('#searchOcr').textContent = searchOcr ? '返回精确结果' : '查疑似错字';
  if (book?.kind === 'pdf-scan' && scope !== 'all') {
    $('#searchList').innerHTML = '<div class="empty">这本 PDF 只有图片，需先用 OCR 识别文字才能搜索正文。</div>';
    return;
  }
  if (!query) return;
  pendingJump = jump;
  searchPending = true;
  $('#searchStat').textContent = '搜索中…';
  if (reset) searchTimer = setTimeout(() => runSearch(generation), 220);
  else runSearch(generation);
}

function searchParameters() {
  const params = new URLSearchParams({ q: $('#searchInput').value.trim(), case: $('#searchCase').checked ? '1' : '0' });
  return params;
}

async function runSearch(generation) {
  searchTimer = null;
  const controller = searchController = new AbortController();
  const params = searchParameters(), query = params.get('q');
  const list = $('#searchList'), stat = $('#searchStat'), pager = $('#searchPager');
  if (!query) { clearSearchResults(); return; }
  const scope = $('#searchScope').value;
  const global = scope === 'all' || !searchOrigin?.bid;
  const pageSize = global ? 20 : 60;
  params.set('offset', searchPage * pageSize);
  params.set('limit', pageSize);
  if (scope === 'chapter' && !global) params.set('chapter', searchOrigin.ch);
  if (!global && simpMode) params.set('s', '1');
  if (!global && searchOcr) params.set('ocr', '1');
  const timeoutId = setTimeout(() => controller.abort('timeout'), 15000);
  try {
    const url = global ? '/api/search?' : '/api/book/' + encodeURIComponent(searchOrigin.bid) + '/search?';
    const response = await fetch(url + params, { signal: controller.signal });
    const rawText = await response.text();
    let result = {};
    try { result = JSON.parse(rawText); } catch { throw new Error('搜索服务响应格式异常，请稍后重试'); }
    if (generation !== searchGeneration) return;
    if (!response.ok) throw new Error(result.error || ('搜索失败 HTTP ' + response.status));
    stat.textContent = global
      ? `${result.bookTotal} 本 · 共 ${result.total} 处`
      : searchOcr
        ? `疑似错字 ${result.total} 处`
        : result.autoFuzzy
          ? `精确 0 处 · 疑似错字 ${result.total} 处`
          : `共 ${result.total} 处`;
    if (global) {
      list.innerHTML = result.books.map(item =>
        `<section class="search-book" data-b="${esc(item.id)}"><div class="hit-group">${esc(item.title)} · ${item.count} 处</div>` +
        `<div class="search-book-hits">${item.hits.map(hit => hitHTML(hit, item.id)).join('')}</div>` +
        (item.count > item.shown ? `<button class="btn tiny ghost search-book-page search-book-prev" data-b="${esc(item.id)}" data-offset="0" hidden>上一页结果</button> <button class="btn tiny ghost search-book-page search-book-next" data-b="${esc(item.id)}" data-offset="${item.shown}">继续查看本书结果</button>` : '') + '</section>').join('');
    } else {
      list.innerHTML = result.hits.map(hit => hitHTML(hit, searchOrigin.bid)).join('');
    }
    if (!list.childElementCount) list.innerHTML = '<div class="empty">没找到</div>';
    list.scrollTop = 0;
    const total = global ? result.bookTotal : result.total, pages = Math.max(1, Math.ceil(total / pageSize));
    pager.hidden = pages <= 1;
    pager.innerHTML = `<button id="searchPrev" class="btn tiny ghost">上一页</button><span>${searchPage+1} / ${pages}</span><button id="searchNext" class="btn tiny ghost">下一页</button>`;
    $('#searchPrev').disabled = searchPage === 0;
    $('#searchNext').disabled = searchPage >= pages - 1;
    $('#searchPrev').onclick = () => { searchPage--; doSearch(false); };
    $('#searchNext').onclick = () => { searchPage++; doSearch(false); };
    if (pendingJump && !$('#searchPanel').hidden) stepSearch(pendingJump);
  } catch (error) {
    if (generation === searchGeneration) {
      if (controller.signal.reason === 'timeout') {
        stat.textContent = '搜索响应超时，请检查服务或缩小搜索词重试';
      } else if (error.name !== 'AbortError') {
        stat.textContent = error.message || '搜索出错';
      }
    }
  } finally {
    clearTimeout(timeoutId);
    if (generation === searchGeneration) {
      searchPending = false;
      pendingJump = 0;
    }
  }
}

function stepSearch(direction) {
  const items = $$('#searchList .hit');
  if (!items.length) return;
  const i = items.findIndex(el => el.getAttribute('aria-current') === 'true');
  const next = i < 0 ? (direction > 0 ? 0 : items.length - 1) : i + direction;
  if (next < 0 || next >= items.length) {
    const pager = $(direction > 0 ? '#searchNext' : '#searchPrev');
    if (pager && !pager.disabled) {
      searchPage += direction;
      doSearch(false, direction);
      return;
    }
  }
  const hit = items[(next + items.length) % items.length];
  hit.scrollIntoView({ block: 'nearest' });
  hit.click();
}

function initSearch() {
  const input = $('#searchInput');
  input.addEventListener('input', e => { if (!e.isComposing) doSearch(); });
  input.addEventListener('compositionend', () => doSearch());
  $('#searchOcr').onclick = () => {
    searchOcr = !searchOcr;
    searchPage = 0;
    doSearch(false);
  };
  $('#searchScope').addEventListener('change', () => doSearch());
  $('#searchCase').addEventListener('change', () => doSearch());
  $('#searchList').addEventListener('click', async event => {
    const hit = event.target.closest('.hit');
    if (hit) {
      const generation = searchGeneration;
      $('#searchList .hit[aria-current]')?.removeAttribute('aria-current');
      hit.setAttribute('aria-current', 'true');
      const position = $('#searchList').scrollTop;
      pushBack();
      if (book?.id !== hit.dataset.b && (await openBook(hit.dataset.b, true)) === false) return;
      if (generation !== searchGeneration || !hit.isConnected) return;
      await goto(+hit.dataset.ch, +hit.dataset.s, +hit.dataset.l);
      if (generation !== searchGeneration || !hit.isConnected) return;
      $('#searchList').scrollTop = position;
      if (innerWidth >= 900) {
        for (const option of $('#searchScope').options) option.disabled = false;
        $('#searchPanel').hidden = false;
      }
      else closePanels();
      return;
    }
    const more = event.target.closest('.search-book-page');
    if (!more || more.disabled) return;
    const generation = searchGeneration, params = searchParameters();
    params.set('offset', more.dataset.offset);
    // 全库首屏每书只有 8 条，返回首屏时也要用相同的分页边界。
    params.set('limit', +more.dataset.offset === 0 ? '8' : '60');
    more.disabled = true;
    try {
      const result = await api('/api/book/' + encodeURIComponent(more.dataset.b) + '/search?' + params);
      if (generation !== searchGeneration || !more.isConnected) return;
      const group = more.closest('.search-book'), offset = +more.dataset.offset;
      $('.search-book-hits', group).innerHTML = result.hits.map(hit => hitHTML(hit, more.dataset.b)).join('');
      const previous = $('.search-book-prev', group), next = $('.search-book-next', group);
      previous.dataset.offset = Math.max(0, offset - 60);
      previous.hidden = offset === 0;
      previous.disabled = false;
      next.dataset.offset = offset + result.hits.length;
      next.textContent = offset + result.hits.length < result.total ? `继续查看 · 已至第 ${offset + result.hits.length} 处` : '已到最后一页';
      next.disabled = offset + result.hits.length >= result.total;
    } catch (error) { more.disabled = false; toast(error.message); }
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      const direction = event.shiftKey ? -1 : 1;
      if (!searchPending) return stepSearch(direction);
      pendingJump = direction;
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        runSearch(searchGeneration);
      }
    }
    if (event.key === 'Escape') { event.stopPropagation(); closePanels(); }
  });
}
