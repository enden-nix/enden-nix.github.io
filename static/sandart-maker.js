/*
 * 砂絵メーカー（sandart-maker.html）
 *   画像を選ぶと、その明るさを砂の高さにした砂絵を、表の砂漠と同じ砂で描く（sand.js の data-maker）。
 *   砂は満杯（画像の外はいちばん高い所）で、画像の暗い所ほど掘り下げる。
 *   画像の明るさ・コントラスト・深さ・風紋、砂の色・明るさ・影の濃さを変えられる。
 *   「PNG を保存」で、選んだ大きさの砂絵を作り直して保存する（砂粒や風紋の細かさは画面と同じ。掘った跡は入らない）。
 *   画像はこのブラウザの中だけで使い、どこにも送らない。
 */
(() => {
'use strict';
const api = window.sandShared = window.sandShared || {};
const $ = id => document.getElementById(id);
const doc = document.documentElement, cv = $('sand');
const panel = $('maker-panel'), frame = $('maker-frame'), drop = $('maker-drop'), status = $('maker-status');
const LUM_MAX = 1280;                 // 高さに使う画像の長い辺（砂絵のページと同じ）
const LZ = Math.sin(26 * Math.PI / 180);   // 光の高さ（sand.js と同じ）

// ---- 初期値（砂は style.css の表の砂漠の値、深さと風紋は砂絵のページと同じ） ----
const cs0 = getComputedStyle(doc);
const num = (n, d) => { const v = parseFloat(cs0.getPropertyValue(n)); return isFinite(v) ? v : d; };
const toHex = c => { const x = document.createElement('canvas').getContext('2d'); x.fillStyle = '#fff'; x.fillStyle = c || '#fff'; return /^#[0-9a-f]{6}$/i.test(x.fillStyle) ? x.fillStyle : '#ffffff'; };
const DEF = {
  bright: 0, contrast: 1, relief: parseFloat(cv.dataset.relief) || 24, ripple: isFinite(parseFloat(cv.dataset.ripple)) ? parseFloat(cv.dataset.ripple) : 0.35, invert: false,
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
  o.textContent = el === ctl.bright ? (v > 0 ? '+' : '') + Math.round(v * 100) : el === ctl.contrast || el === ctl.shade ? v.toFixed(2) : el === ctl.ripple || el === ctl.light ? v.toFixed(2) : String(Math.round(v));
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
function applyShape() {
  if (!api.makerSet || !img) return;
  api.makerSet({ brightness: val('bright'), contrast: val('contrast'), relief: val('relief'), ripple: val('ripple'), invert: ctl.invert.checked });
}

// ---- 枠（砂絵を置く所。パネルの外の、画像と同じ縦横比の範囲） ----
let img = null;                        // {lum, lw, lh, name}
function frameRect() {
  if (!img) return null;
  const W = window.innerWidth, H = window.innerHeight, pr = panel.getBoundingClientRect(), m = 24;
  let x0 = m, y0 = 84, x1 = W - m, y1 = H - m;          // 上はロゴの下から
  if (pr.width && pr.left > W / 2) x1 = pr.left - m;      // パネルが右にある（広い画面）
  else if (pr.height && pr.top > H / 3) y1 = pr.top - 12;   // パネルが下にある（狭い画面）
  const aw = Math.max(40, x1 - x0), ah = Math.max(40, y1 - y0);
  const s = Math.min(aw / img.lw, ah / img.lh);
  const w = Math.floor(img.lw * s), h = Math.floor(img.lh * s);
  return { x: Math.round(x0 + (aw - w) / 2), y: Math.round(y0 + (ah - h) / 2), w, h };
}
function placeFrame() {
  const r = frameRect();
  frame.hidden = !r; drop.hidden = !!r;
  if (!r) return;
  Object.assign(frame.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
}

// ---- 画像を読む ----
async function loadFile(file) {
  if (!file || !/^image\//.test(file.type || 'image/')) { say('画像のファイルを選んでください'); return; }
  say('画像を読んでいます…');
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (_) {
    try { bmp = await new Promise((ok, ng) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ng; i.src = URL.createObjectURL(file); }); }
    catch (e) { say('この画像は読めませんでした（JPEG・PNG・WebP などを選んでください）'); return; }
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
  placeFrame();
  doc.classList.add('maker-has-image');
  $('m-save').disabled = false;
  await api.makerSet({ lum, lw, lh, rect: frameRect, brightness: val('bright'), contrast: val('contrast'), relief: val('relief'), ripple: val('ripple'), invert: ctl.invert.checked });
  say(`${bw}×${bh} の画像から砂絵を作りました`);
}
const say = t => { status.textContent = t; };

// ---- 保存（枠の中を、選んだ大きさで描き直す） ----
let saving = false;
async function save() {
  if (!img || saving || !api.makerExport) return;
  saving = true; $('m-save').disabled = true;
  try {
    const long = parseInt($('m-size').value, 10) || 1600, sc = long / Math.max(img.lw, img.lh);
    const c = document.createElement('canvas');
    c.width = Math.round(img.lw * sc); c.height = Math.round(img.lh * sc);
    say('保存用に砂を作っています…');
    await api.makerExport(c.getContext('2d'), c.width, c.height, p => say(`保存用に描いています… ${Math.round(p * 100)}%`));
    const blob = await new Promise(res => c.toBlob(res, 'image/png'));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `sandart-${img.name}.png`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    say(`保存しました（${c.width}×${c.height}）`);
  } catch (e) { console.error(e); say('保存できませんでした'); }
  saving = false; $('m-save').disabled = false;
}

// ---- つなぐ ----
setControls(DEF);
for (const k of ['bright', 'contrast', 'relief', 'ripple']) ctl[k].addEventListener('input', () => { showValue(ctl[k]); applyShape(); });
ctl.invert.addEventListener('change', applyShape);
for (const k of ['light', 'shade']) ctl[k].addEventListener('input', () => { showValue(ctl[k]); applyLook(); });
ctl.color.addEventListener('input', applyLook);
$('m-reset').addEventListener('click', () => { setControls(DEF); applyLook(); applyShape(); });
$('m-file').addEventListener('change', e => { loadFile(e.target.files[0]); e.target.value = ''; });
$('m-save').addEventListener('click', save);
$('m-toggle').addEventListener('click', () => {
  const closed = panel.classList.toggle('closed');
  $('m-toggle').setAttribute('aria-expanded', String(!closed));
  $('m-toggle').textContent = closed ? '調整を開く' : '調整を閉じる';
  placeFrame(); if (img) api.makerSet({});
});
let rt = 0;
window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(placeFrame, 100); });
// ドラッグ＆ドロップ
window.addEventListener('dragover', e => { e.preventDefault(); doc.classList.add('maker-dragging'); });
window.addEventListener('dragleave', e => { if (!e.relatedTarget) doc.classList.remove('maker-dragging'); });
window.addEventListener('drop', e => {
  e.preventDefault(); doc.classList.remove('maker-dragging');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) loadFile(f);
});
placeFrame();
// sand.js の準備ができたら、砂の見た目を合わせる
const ready = () => { applyLook(); say('画像を選ぶか、画面にドロップしてください'); };
if (api.makerSet) ready(); else {
  const t = setInterval(() => { if (api.makerSet && doc.classList.contains('sand-ready')) { clearInterval(t); ready(); } }, 100);
}
})();
