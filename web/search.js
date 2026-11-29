'use strict';

let searchGeneration = 0;
let searchTimer = null;
let searchController = null;
let searchPage = 0;
let searchOrigin = null;

function doSearch(reset = true) {
  const generation = ++searchGeneration;
  clearTimeout(searchTimer);
  searchController?.abort();
  if (reset) {
    searchPage = 0;
    searchOrigin = { bid: book?.id, ch: book ? currentChapter() : 0 };
  }
  searchTimer = setTimeout(() => runSearch(generation), 220);
}

function searchParameters() {
  const params = new URLSearchParams({ q: $('#searchInput').value.trim(), case: $('#searchCase').checked ? '1' : '0' });
  return params;
}

async function runSearch(generation) {
  const params = searchParameters(), query = params.get('q');
  const list = $('#searchList'), stat = $('#searchStat'), pager = $('#searchPager');
  if (!query) { list.replaceChildren(); stat.textContent = ''; pager.hidden = true; return; }
  const scope = $('#searchScope').value;
  const global = scope === 'all' || !searchOrigin?.bid;
  const pageSize = global ? 20 : 60;
  params.set('offset', searchPage * pageSize);
  params.set('limit', pageSize);
  if (scope === 'chapter' && !global) params.set('chapter', searchOrigin.ch);
  if (!global && simpMode) params.set('s', '1');
  stat.textContent = '搜索中…';
  searchController = new AbortController();
  const timeoutId = setTimeout(() => { try { searchController?.abort('timeout'); } catch { } }, 15000);
  try {
    const url = global ? '/api/search?' : '/api/book/' + encodeURIComponent(searchOrigin.bid) + '/search?';
    const response = await fetch(url + params, { signal: searchController.signal });
    const rawText = await response.text();
    let result = {};
    try { result = JSON.parse(rawText); } catch { throw new Error('搜索服务响应格式异常，请稍后重试'); }
    if (generation !== searchGeneration) return;
    if (!response.ok) throw new Error(result.error || ('搜索失败 HTTP ' + response.status));
    stat.textContent = global ? `${result.bookTotal} 本 · 共 ${result.total} 处` : `共 ${result.total} 处`;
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
  } catch (error) {
    if (generation === searchGeneration) {
      if (searchController?.signal?.reason === 'timeout') {
        stat.textContent = '搜索响应超时，请检查服务或缩小搜索词重试';
      } else if (error.name !== 'AbortError') {
        stat.textContent = error.message || '搜索出错';
      }
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

function initSearch() {
  $('#searchInput').addEventListener('input', () => doSearch());
  $('#searchScope').addEventListener('change', () => doSearch());
  $('#searchCase').addEventListener('change', () => doSearch());
  $('#searchList').addEventListener('click', async event => {
    const hit = event.target.closest('.hit');
    if (hit) {
      const position = $('#searchList').scrollTop;
      pushBack();
      if (book?.id !== hit.dataset.b && (await openBook(hit.dataset.b, true)) === false) return;
      await goto(+hit.dataset.ch, +hit.dataset.s, +hit.dataset.l);
      $('#searchList').scrollTop = position;
      if (innerWidth >= 900) { $('#searchPanel').hidden = false; }
      else closePanels();
      return;
    }
    const more = event.target.closest('.search-book-page');
    if (!more || more.disabled) return;
    const generation = searchGeneration, params = searchParameters();
    params.set('offset', more.dataset.offset); params.set('limit', '60');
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
  $('#searchInput').addEventListener('keydown', event => {
    if (event.key === 'Enter') $('#searchList .hit')?.click();
    if (event.key === 'Escape') { event.stopPropagation(); closePanels(); }
  });
}
