// site.js — 画像の拡大表示（ライトボックス）と、ギャラリー（イラスト / 写真の切り替え・少しずつ読み込み）
(() => {
'use strict';

// ===========================================================================
// ライトボックス: open(items, index)  items = [{ src, thumb?, caption?, alt? }]
//   ← → キーや左右のボタンで送り、Esc や背景のクリックで閉じる
// ===========================================================================
let box = null, list = [], current = 0;
function build() {
  box = document.createElement('div');
  box.className = 'lightbox'; box.hidden = true; box.setAttribute('data-no-dig', '');
  box.innerHTML =
    '<button type="button" class="lightbox-close" aria-label="閉じる">&times;</button>' +
    '<button type="button" class="lightbox-prev" aria-label="前の画像">&#8249;</button>' +
    '<p class="lightbox-loading">読み込み中…</p>' +
    '<figure><img alt=""><figcaption class="lightbox-caption"></figcaption></figure>' +
    '<button type="button" class="lightbox-next" aria-label="次の画像">&#8250;</button>';
  document.body.appendChild(box);
  box.addEventListener('click', e => {
    if (e.target.closest('.lightbox-prev')) show(current - 1);
    else if (e.target.closest('.lightbox-next')) show(current + 1);
    else if (e.target.tagName !== 'IMG') close();
  });
  document.addEventListener('keydown', e => {
    if (box.hidden) return;
    if (e.key === 'Escape') close();
    if (e.key === 'ArrowRight') show(current + 1);
    if (e.key === 'ArrowLeft') show(current - 1);
  });
}
function show(i) {
  current = (i + list.length) % list.length;
  const it = list[current], img = box.querySelector('img');
  // 軽量版の画像を表示する（届くまでは「読み込み中」を出す。サムネイルは使わない）
  box.classList.add('loading');
  img.onload = () => { if (list[current] === it) box.classList.remove('loading'); };
  img.src = it.src;
  if (img.complete && img.naturalWidth) box.classList.remove('loading');
  img.alt = it.alt || it.caption || '';
  const cap = box.querySelector('.lightbox-caption');
  cap.textContent = it.caption || '';
  cap.hidden = !it.caption;
  box.querySelector('.lightbox-prev').hidden = box.querySelector('.lightbox-next').hidden = list.length < 2;
  // 前後の画像を先読み
  for (const d of [1, -1]) { const n = list[(current + d + list.length) % list.length]; if (n) new Image().src = n.src; }
}
function open(items, index) {
  if (!box) build();
  list = items; show(index);
  box.hidden = false; document.body.classList.add('no-scroll');
}
function close() { box.hidden = true; document.body.classList.remove('no-scroll'); }

// 記事・About の画像（クリックで Gallery と同じように拡大）
const figures = Array.from(document.querySelectorAll('.prose figure img'));
// ブログ記事の画像は、ホバーで Gallery と同じようにオレンジっぽくする（画像を包む枠に色をかぶせる。右クリック・長押しは画像に届く）
for (const img of document.querySelectorAll('.post .prose figure img')) {
  const wrap = document.createElement('span');
  wrap.className = 'img-hover';
  img.before(wrap); wrap.appendChild(img);
}
const figItems = figures.map(img => {
  const cap = img.closest('figure').querySelector('figcaption');
  return { src: img.currentSrc || img.src, caption: cap ? cap.textContent : '', alt: img.alt };
});
figures.forEach((img, i) => img.addEventListener('click', () => open(figItems, i)));

// ===========================================================================
// メールアドレス（迷惑メールよけに、ページには逆さにして base64 にした形でだけ載せてある）
// ===========================================================================
for (const a of document.querySelectorAll('a.mail-link[data-m]')) {
  try {
    const m = atob(a.dataset.m).split('').reverse().join('');
    a.href = 'mailto:' + m; a.textContent = m;
  } catch (e) { /* 読めなければそのまま */ }
}

// ===========================================================================
// コピーボタン（```html copy と書いたコードブロック）
// ===========================================================================
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((ok, ng) => {                 // 古いブラウザ・http のとき
    const t = document.createElement('textarea');
    t.value = text; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
    document.body.appendChild(t); t.select();
    try { document.execCommand('copy') ? ok() : ng(); } catch (e) { ng(e); }
    t.remove();
  });
}
for (const box of document.querySelectorAll('.code-copy')) {
  const code = box.querySelector('pre'); if (!code) continue;
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'copy-btn'; btn.textContent = 'コピー';
  let timer = 0;
  btn.addEventListener('click', () => {
    copyText(code.textContent).then(() => { btn.textContent = 'コピーしました'; }, () => { btn.textContent = 'コピーできませんでした'; })
      .then(() => { clearTimeout(timer); timer = setTimeout(() => { btn.textContent = 'コピー'; }, 1800); });
  });
  box.appendChild(btn);
}

// ===========================================================================
// ギャラリー
// ===========================================================================
const dataEl = document.getElementById('gallery-data');
if (!dataEl) return;
const data = JSON.parse(dataEl.textContent);
const keys = Object.keys(data);
const grid = document.getElementById('gallery-grid');
const sentinel = document.getElementById('gallery-more');
const empty = document.getElementById('gallery-empty');
const tabs = Array.from(document.querySelectorAll('.gallery-tabs [data-set]'));
const BATCH = 18;            // 一度に増やす枚数
let items = [], shown = 0;

function select(key) {
  items = data[key].items; shown = 0;
  grid.innerHTML = '';
  tabs.forEach(t => t.setAttribute('aria-selected', String(t.dataset.set === key)));
  empty.hidden = items.length > 0;
  if (tabs.length && location.hash.slice(1) !== key) history.replaceState(null, '', '#' + key);   // タブがあるページだけ（萌の記録にはない）
  more();
}
function more() {
  const end = Math.min(items.length, shown + BATCH), frag = document.createDocumentFragment();
  for (let i = shown; i < end; i++) {
    const it = items[i], b = document.createElement('button');
    b.type = 'button'; b.className = 'gallery-item';
    b.setAttribute('aria-label', it.caption || it.alt || '画像を開く');
    const img = document.createElement('img');
    img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
    img.addEventListener('load', () => img.classList.add('loaded'));
    img.src = it.thumb;
    b.appendChild(img);
    b.addEventListener('click', () => open(items, i));
    frag.appendChild(b);
  }
  grid.appendChild(frag);
  shown = end;
  // まだ画面の下まで埋まっていなければ、続けて増やす
  requestAnimationFrame(() => {
    if (shown < items.length && sentinel.getBoundingClientRect().top < innerHeight + 150) more();
  });
}
new IntersectionObserver(es => {
  if (es.some(e => e.isIntersecting) && shown < items.length) more();
}, { rootMargin: '150px 0px' }).observe(sentinel);

tabs.forEach(t => t.addEventListener('click', () => select(t.dataset.set)));
const first = keys.includes(location.hash.slice(1)) ? location.hash.slice(1)
  : (keys.find(k => data[k].items.length) || keys[0]);
if (first) select(first);
})();
