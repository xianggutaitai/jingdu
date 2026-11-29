'use strict';

const tocCollapsed = new Map();
let forwardStack = [];
let footnoteRequest = 0;

function renderToc(reveal = true) {
  renderMarks();
  const query = $('#tocFilter').value.trim().toLowerCase();
  const collapsed = tocCollapsed.get(book.id) || new Set();
  tocCollapsed.set(book.id, collapsed);
  const parents = [], stack = [];
  book.toc.forEach((entry, index) => {
    const level = entry.level || 1;
    while (stack.length && (book.toc[stack[stack.length - 1]].level || 1) >= level) stack.pop();
    parents[index] = [...stack];
    stack.push(index);
  });
  const container = $('#tocList'), scroll = container.scrollTop;
  container.innerHTML = book.toc.map((entry, index) => {
    if (query && !foldMatch(entry.title, query)) return '';
    const children = (book.toc[index + 1]?.level || 1) > (entry.level || 1);
    const hidden = !query && parents[index].some(parent => collapsed.has(parent));
    return `<div class="toc-row" data-index="${index}" ${hidden ? 'hidden' : ''}>` +
      (children && !query ? `<button class="toc-fold" data-index="${index}" aria-label="${collapsed.has(index) ? '展开' : '收起'}${esc(entry.title)}" aria-expanded="${!collapsed.has(index)}">${collapsed.has(index) ? '›' : '⌄'}</button>` : '<span class="toc-fold-space"></span>') +
      `<button class="toc-item" data-lv="${Math.min(entry.level || 1, 3)}" data-ch="${entry.ch}" data-a="${esc(entry.anchor || '')}">${esc(entry.title)}</button></div>`;
  }).join('') || '<div class="empty">没有匹配的章节</div>';
  $$('.toc-item', container).forEach(element => element.onclick = async () => {
    pushBack();
    await jumpTo(+element.dataset.ch, element.dataset.a);
    closePanels();
  });
  $$('.toc-fold', container).forEach(element => element.onclick = () => {
    const index = +element.dataset.index;
    collapsed.has(index) ? collapsed.delete(index) : collapsed.add(index);
    renderToc(false);
  });
  updateTocCurrent(currentChapter());
  const current = $('.toc-item.cur', container)?.closest('.toc-row');
  if (reveal && current) {
    const index = +current.dataset.index;
    const hiddenParents = parents[index].filter(parent => collapsed.has(parent));
    if (hiddenParents.length) {
      hiddenParents.forEach(parent => collapsed.delete(parent));
      renderToc(true);
      return;
    }
    requestAnimationFrame(() => $('.toc-item.cur', container)?.scrollIntoView({ block: 'center' }));
  } else container.scrollTop = scroll;
}

async function showFootnote(ch, anchor) {
  if (!anchor || !book) return false;
  const bid = book.id, request = ++footnoteRequest;
  let root = artOf(ch);
  if (!root) {
    try {
      const response = await fetchT('/api/book/' + encodeURIComponent(bid) + '/chapter/' + ch + sq());
      if (!response.ok) return false;
      root = new DOMParser().parseFromString(await response.text(), 'text/html');
    } catch { return false; }
  }
  if (book?.id !== bid || request !== footnoteRequest) return true;
  const target = root.querySelector('#' + CSS.escape(anchor));
  if (!target) return false;
  const content = target.matches('p,li,aside,div,section') ? target : target.closest('p,li,aside') || target;
  $('#footnoteBody').replaceChildren(content.cloneNode(true));
  $('#footnoteGo').onclick = async () => {
    closeFootnote(); pushBack(); await jumpTo(ch, anchor);
  };
  $('#footnotePreview').showModal();
  return true;
}

function closeFootnote() {
  $('#footnotePreview').close();
  $('#footnoteBody').replaceChildren();
  footnoteRequest++;
}

async function popForward() {
  const target = forwardStack.pop();
  if (!target) return;
  const here = currentAnchor();
  if (here && book) backStack.push({ ...here, bid: book.id });
  const keep = [...backStack], forward = [...forwardStack];
  if (book?.id !== target.bid && (await openBook(target.bid, true)) === false) return;
  backStack = keep; forwardStack = forward;
  await goto(target.ch, target.off);
  updateBackBtn();
}

function initNavigation() {
  $('#btnForwardJump').onclick = popForward;
  $('#footnoteClose').onclick = closeFootnote;
  $('#footnotePreview').addEventListener('cancel', () => $('#footnoteBody').replaceChildren());
  $('#footnoteBody').addEventListener('click', event => {
    const link = event.target.closest('a[data-x]');
    if (!link || !book) return;
    event.preventDefault();
    const [source, anchor = ''] = link.dataset.x.split('#');
    const ch = srcMap[source];
    if (ch === undefined) return;
    closeFootnote(); pushBack(); jumpTo(ch, anchor);
  });
}
