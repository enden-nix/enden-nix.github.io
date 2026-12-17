/*
 * 砂絵メーカー（sandart-maker.html）
 *   表の砂漠と同じ砂（砂丘・風紋）の上に、選んだ画像の暗い所ほど深く掘り下げた砂絵を描く（sand.js の data-maker）。
 *   画像の明るさ・コントラスト・深さ・風紋、砂の色・明るさ・影の濃さを変えられる。画像がなくても砂漠だけを保存できる。
 *   保存する範囲は、点線の枠の四隅をつかんで自由に決める。「PNG を保存」で、枠の中を見えているとおり（掘った跡も）描く。
 *   「砂絵をリセット」で、選んだ画像と掘った跡を消して、何もない砂漠に戻す。
 *   なぞると裏砂漠と同じように掘れる（底まで掘れて、安息角で崩れる）。Dig / Fill とブラシの太さを変えられる。
 *   画像はこのブラウザの中だけで使い、どこにも送らない。
 */
(() => {
'use strict';
const api = window.sandShared = window.sandShared || {};
const $ = id => document.getElementById(id);
const doc = document.documentElement, cv = $('sand');
const panel = $('maker-panel'), frame = $('maker-frame'), sizeSel = $('m-size'), saveBtn = $('m-save');
const LUM_MAX = 1280;                 // 高さに使う画像の長い辺（砂絵のページと同じ）
const LZ = Math.sin(26 * Math.PI / 180);   // 光の高さ（sand.js と同じ）
const MIN = 40;                       // 枠のいちばん小さい大きさ（px）

// ---- 初期値（砂は style.css の表の砂漠の値、深さは砂絵のページと同じ、風紋はふつうの砂漠と同じ） ----
const cs0 = getComputedStyle(doc);
const num = (n, d) => { const v = parseFloat(cs0.getPropertyValue(n)); return isFinite(v) ? v : d; };
const toHex = c => { const x = document.createElement('canvas').getContext('2d'); x.fillStyle = '#fff'; x.fillStyle = c || '#fff'; return /^#[0-9a-f]{6}$/i.test(x.fillStyle) ? x.fillStyle : '#ffffff'; };
const DEF = {
  bright: 0, contrast: 1, relief: parseFloat(cv.dataset.relief) || 24, ripple: isFinite(parseFloat(cv.dataset.ripple)) ? parseFloat(cv.dataset.ripple) : 1, invert: false,
  color: toHex(cs0.getPropertyValue('--sand-tint').trim()), light: num('--sand-light', 0.9), shade: 1,
};
const AMB0 = num('--sand-ambient', 0.75), SUN0 = num('--sand-sun', 0.6), SHK0 = num('--sand-shadow', 0.85);

// ---- 操作パネル ----
const ctl = {
  bright: $('m-bright'), contrast: $('m-contrast'), relief: $('m-relief'), ripple: $('m-ripple'), invert: $('m-invert'),
  color: $('m-color'), light: $('m-light'), shade: $('m-shade'),
};
function showValue(el) {
  const o = el.parentElement.querySelector('output'); if (!o) return;
  const v = parseFloat(el.value);
  o.textContent = el === ctl.bright ? (v > 0 ? '+' : '') + Math.round(v * 100) : el === ctl.relief ? String(Math.round(v)) : v.toFixed(2);
}
function setControls(v) {
  for (const k of ['bright', 'contrast', 'relief', 'ripple', 'light', 'shade']) { ctl[k].value = v[k]; showValue(ctl[k]); }
  ctl.invert.checked = v.invert; ctl.color.value = v.color;
}
const val = k => parseFloat(ctl[k].value);

// 砂の見た目（CSS の変数を変えて、sand.js に読み直してもらう）
function applyLook() {
  const s = val('shade'), F = AMB0 + SUN0 * LZ;          // 影の濃さ：平らな所の明るさは変えずに、日なたと陰の差を変える
  const sun = SUN0 * s, amb = Math.max(0, F - sun * LZ);
  doc.style.setProperty('--sand-tint', ctl.color.value);
  doc.style.setProperty('--sand-light', String(val('light')));
  doc.style.setProperty('--sand-sun', String(sun));
  doc.style.setProperty('--sand-ambient', String(amb));
  doc.style.setProperty('--sand-shadow', String(Math.min(1, SHK0 * s)));
  if (api.look) api.look();
}
// 砂の形（画像の明るさ・コントラスト・深さ・風紋・反転）
const shape = () => ({ brightness: val('bright'), contrast: val('contrast'), relief: val('relief'), ripple: val('ripple'), invert: ctl.invert.checked });
function applyShape() { if (api.makerSet) api.makerSet(shape()); }

// ---- 画像を置く範囲（パネルの外の、画像と同じ縦横比の範囲） ----
let img = null;                        // {lum, lw, lh, name}
function area() {                      // パネルとロゴを避けた、使える範囲
  const W = window.innerWidth, H = window.innerHeight, pr = panel.getBoundingClientRect(), m = 24;
  let x0 = m, y0 = 84, x1 = W - m, y1 = H - m;
  if (pr.width && pr.left > W / 2) x1 = pr.left - m;      // パネルが右にある（広い画面）
  else if (pr.height && pr.top > H / 3) y1 = pr.top - 12;   // パネルが下にある（狭い画面）
  return { x: x0, y: y0, w: Math.max(MIN, x1 - x0), h: Math.max(MIN, y1 - y0) };
}
function fit(aw, ah) {                 // 使える範囲の真ん中に、aw:ah の大きさで収める
  const a = area(), s = Math.min(a.w / aw, a.h / ah);
  const w = Math.floor(aw * s), h = Math.floor(ah * s);
  return { x: Math.round(a.x + (a.w - w) / 2), y: Math.round(a.y + (a.h - h) / 2), w, h };
}
const imageRect = () => img ? fit(img.lw, img.lh) : null;

// ---- 保存する範囲（点線の枠。四隅をつかんで変える） ----
let sel = null, selAuto = true;       // selAuto: まだ四隅を動かしていない（画面の大きさが変わったら、画像に合わせ直す）
const autoSel = () => { if (selAuto) sel = img ? imageRect() : defaultSel(); drawSel(); };
function defaultSel() { const r = fit(3, 2); const w = Math.round(r.w * 0.8), h = Math.round(r.h * 0.8); return { x: r.x + Math.round((r.w - w) / 2), y: r.y + Math.round((r.h - h) / 2), w, h }; }
function bounds() {                   // 枠を置ける範囲（パネルの下には入れない。四隅をつかめなくなるので）
  const W = window.innerWidth, H = window.innerHeight, pr = panel.getBoundingClientRect();
  let maxX = W, maxY = H;
  if (pr.width && pr.left > W / 2) maxX = pr.left - 8;
  else if (pr.height && pr.top > H / 3) maxY = pr.top - 8;
  return { maxX: Math.max(MIN, maxX), maxY: Math.max(MIN, maxY) };
}
function clampSel() {
  const { maxX, maxY } = bounds();
  sel.w = Math.max(MIN, Math.min(sel.w, maxX)); sel.h = Math.max(MIN, Math.min(sel.h, maxY));
  sel.x = Math.max(0, Math.min(sel.x, maxX - sel.w)); sel.y = Math.max(0, Math.min(sel.y, maxY - sel.h));
}
function drawSel() {
  clampSel();
  Object.assign(frame.style, { left: sel.x + 'px', top: sel.y + 'px', width: sel.w + 'px', height: sel.h + 'px' });
  for (const o of sizeSel.options) {                      // 保存される大きさ
    const k = parseFloat(o.value);
    o.textContent = `×${k}（${Math.round(sel.w * k)}×${Math.round(sel.h * k)}px）`;
  }
}
for (const hd of frame.querySelectorAll('.maker-handle')) {
  const c = hd.dataset.corner;                            // nw / ne / sw / se
  hd.addEventListener('pointerdown', e => {
    e.preventDefault(); e.stopPropagation();
    hd.setPointerCapture(e.pointerId); selAuto = false;
    const x0 = sel.x, y0 = sel.y, x1 = sel.x + sel.w, y1 = sel.y + sel.h;
    const move = ev => {
      const { maxX, maxY } = bounds();
      const px = Math.max(0, Math.min(maxX, ev.clientX)), py = Math.max(0, Math.min(maxY, ev.clientY));
      let l = x0, t = y0, r = x1, b = y1;
      if (c.includes('w')) l = Math.min(px, r - MIN); else r = Math.max(px, l + MIN);
      if (c.includes('n')) t = Math.min(py, b - MIN); else b = Math.max(py, t + MIN);
      sel = { x: Math.round(l), y: Math.round(t), w: Math.round(r - l), h: Math.round(b - t) };
      drawSel();
    };
    const up = () => { hd.removeEventListener('pointermove', move); hd.removeEventListener('pointerup', up); hd.removeEventListener('pointercancel', up); };
    hd.addEventListener('pointermove', move); hd.addEventListener('pointerup', up); hd.addEventListener('pointercancel', up);
  });
}

// ---- 画像を読む ----
async function loadFile(file) {
  if (!file || !/^image\//.test(file.type || 'image/')) { alert('画像のファイルを選んでください'); return; }
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (_) {
    try { bmp = await new Promise((ok, ng) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ng; i.src = URL.createObjectURL(file); }); }
    catch (e) { alert('この画像は読めませんでした（JPEG・PNG・WebP などを選んでください）'); return; }
  }
  const bw = bmp.width || bmp.naturalWidth, bh = bmp.height || bmp.naturalHeight;
  const sc = Math.min(1, LUM_MAX / Math.max(bw, bh));
  const lw = Math.max(1, Math.round(bw * sc)), lh = Math.max(1, Math.round(bh * sc));
  const c = document.createElement('canvas'); c.width = lw; c.height = lh;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(bmp, 0, 0, lw, lh);
  const d = x.getImageData(0, 0, lw, lh).data, lum = new Float32Array(lw * lh);
  for (let i = 0; i < lum.length; i++) lum[i] = (0.2126 * d[4 * i] + 0.7152 * d[4 * i + 1] + 0.0722 * d[4 * i + 2]) / 255 * (d[4 * i + 3] / 255);   // 透明な所は低い
  img = { lum, lw, lh, name: (file.name || 'image').replace(/\.[^.]+$/, '') };
  selAuto = true; autoSel();                              // 保存する範囲は、まず画像に合わせる（あとで四隅を動かせる）
  await api.makerSet({ lum, lw, lh, rect: imageRect, ...shape() });
  doc.dataset.maker = 'image';                           // 画像から砂絵を作った（確認用の目印）
}

// ---- 保存（枠の中を、見えているとおりに選んだ倍率で描く） ----
let saving = false;
async function save() {
  if (saving || !api.makerRender) return;
  saving = true; saveBtn.disabled = true;
  try {
    const k = parseFloat(sizeSel.value) || 2, r = { ...sel };
    const c = document.createElement('canvas');
    c.width = Math.round(r.w * k); c.height = Math.round(r.h * k);
    await api.makerRender(c.getContext('2d'), r.x, r.y, r.w, r.h, k, p => { saveBtn.textContent = `保存中… ${Math.round(p * 100)}%`; });   // 進み具合はボタンに出す
    const blob = await new Promise(res => c.toBlob(res, 'image/png'));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = img ? `sandart-${img.name}.png` : 'sandart.png';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    doc.dataset.saved = `${c.width}x${c.height}`;          // 確認用の目印
  } catch (e) { console.error(e); alert('保存できませんでした'); }
  saveBtn.textContent = 'PNG を保存';
  saving = false; saveBtn.disabled = false;
}

// ---- ブラシ（Dig / Fill・太さ。裏砂漠と同じ） ----
const brush = $('m-brush'), ring = $('maker-cursor');
const cellPx = () => (api.cell ? api.cell() : 2.6);
function setBrush() {
  const v = +brush.value; api.brush = v;
  const px = 2 * v * cellPx();
  ring.style.width = ring.style.height = px + 'px';
  brush.parentElement.querySelector('output').textContent = Math.round(px) + 'px';
}
function setMode(mode) {
  api.mode = mode;
  for (const b of document.querySelectorAll('.maker-mode button')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  doc.classList.toggle('maker-filling', mode === 'fill');
}
for (const b of document.querySelectorAll('.maker-mode button')) b.addEventListener('click', () => setMode(b.dataset.mode));
brush.addEventListener('input', setBrush);
cv.addEventListener('pointermove', e => {                 // 砂の上ではブラシの大きさの輪を出す
  if (e.pointerType === 'touch') return;
  ring.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`; ring.hidden = false;
});
cv.addEventListener('pointerleave', () => { ring.hidden = true; });
setMode('dig'); setBrush();

// ---- つなぐ ----
setControls(DEF);
for (const k of ['bright', 'contrast', 'relief', 'ripple']) ctl[k].addEventListener('input', () => { showValue(ctl[k]); applyShape(); });
ctl.invert.addEventListener('change', applyShape);
for (const k of ['light', 'shade']) ctl[k].addEventListener('input', () => { showValue(ctl[k]); applyLook(); });
ctl.color.addEventListener('input', applyLook);
$('m-reset').addEventListener('click', () => {           // 砂絵をリセット：選んだ画像と掘った跡を消して、何もない砂漠に戻す（スライダーはそのまま）
  if (!api.makerSet) return;
  img = null; selAuto = true; autoSel();                  // 保存する範囲も最初の大きさに
  api.makerSet({ lum: null, lw: 0, lh: 0, keepDigs: false }); delete doc.dataset.maker;
});
$('m-file').addEventListener('change', e => { loadFile(e.target.files[0]); e.target.value = ''; });
$('m-save').addEventListener('click', save);
$('m-toggle').addEventListener('click', () => {
  const closed = panel.classList.toggle('closed');
  $('m-toggle').setAttribute('aria-expanded', String(!closed));
  $('m-toggle').textContent = closed ? '調整メニュー' : '調整を閉じる';
  autoSel(); if (img) api.makerSet({});
});
window.addEventListener('resize', () => { autoSel(); setTimeout(setBrush, 300); });
// ドラッグ＆ドロップ
window.addEventListener('dragover', e => { e.preventDefault(); doc.classList.add('maker-dragging'); });
window.addEventListener('dragleave', e => { if (!e.relatedTarget) doc.classList.remove('maker-dragging'); });
window.addEventListener('drop', e => {
  e.preventDefault(); doc.classList.remove('maker-dragging');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) loadFile(f);
});
autoSel();
// sand.js の準備ができたら、砂の見た目と形を合わせる
const ready = () => { applyLook(); applyShape(); setBrush(); };
const t = setInterval(() => { if (api.makerSet && doc.classList.contains('sand-ready')) { clearInterval(t); ready(); } }, 100);
})();
