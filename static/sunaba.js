/*
 * 砂場（共有のお絵描き）のページ用
 *   サーバーとつないで、自分のなぞった線を送り、ほかの人の線を受け取って砂を掘る。
 *   砂を掘る計算そのものは sand.js（共有モード）が行う。
 */
(() => {
'use strict';
const api = window.sandShared = window.sandShared || {};
const $ = id => document.getElementById(id);
const WS_URL = new URLSearchParams(location.search).get('ws') || document.body.dataset.ws || '';
const status = $('sunaba-status');
const PREVIEW = new URLSearchParams(location.search).has('preview');   // 調整ツール用：サーバーにつながず、手元だけで砂場を出す
let started = false;
const setStatus = t => { if (started) status.textContent = t; };   // 読み込み中は何も出さない（「読み込み中…」だけ）

// sand.js の準備ができるのを待つ
const sandReady = new Promise(res => { if (api.start) res(); else api.onReady = res; });

// ---- 送る ---------------------------------------------------------------
//   描き始め・描き終わりはすぐ送り、途中の点は 0.05 秒ごとにまとめて送る
let ws = null, open = false;
const pending = new Map();
function send(m) { if (open) ws.send(JSON.stringify(m)); }
function flushPts(s) { const p = pending.get(s); pending.delete(s); if (p && p.length) send({ t: 'p', s, p }); }
api.onLocal = m => {
  if (m.t === 'p') { let p = pending.get(m.s); if (!p) pending.set(m.s, p = []); p.push(...m.p); return; }
  flushPts(m.s);
  send(m);
};
setInterval(() => { for (const s of [...pending.keys()]) flushPts(s); }, 50);

// ---- 受け取る -------------------------------------------------------------
//   ほかの人の線は、届いた点を少しずつ（約 0.05 秒かけて）掘って、なめらかに伸びるように見せる
const remote = new Map();   // id → {r, last:[x,y], q:[...], ended}
// 保存されている線。新しい形（v: 2）は [id, 半径, 時刻（秒）, 種類, x,y,...]、古い形は [id, 半径, 時刻（分）, x,y,...]（掘るだけ）
function applyAll(strokes, v) {
  for (const s of strokes) {
    if (v === 2) api.carve(s[1], s.slice(4), s[2], s[3]);
    else api.carve(s[1], s.slice(3), s[2] * 60, 0);
  }
}
function onMessage(m) {
  if (m.t === 'init') {
    remote.clear();
    sandReady.then(async () => {
      api.setTime(m.now);
      if (!started) {
        setStatus('砂場を作っています（最初の 1 回は少し時間がかかります）');
        await api.start(m.seed);
        applyAll(m.strokes, m.v); api.flush && api.flush();
        ready();
      } else { api.flatten(); applyAll(m.strokes, m.v); }
      setStatus('');
    });
  } else if (m.t === 'b') {
    const T = m.Ts !== undefined ? m.Ts : m.T * 60, k = m.k || 0;
    remote.set(m.id, { r: m.r, T, k, last: m.p.slice(0, 2), q: [], ended: false });
    if (started) api.carve(m.r, m.p, T, k);
  } else if (m.t === 'p') {
    const st = remote.get(m.id); if (st) st.q.push(...m.p);
  } else if (m.t === 'e') {
    const st = remote.get(m.id); if (st) st.ended = true;
  } else if (m.t === 'flat') {
    remote.clear(); if (started) api.flatten();
  } else if (m.t === 'err') {
    setStatus(m.msg);
  }
}
let lastT = performance.now();
function tick(now) {
  const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
  if (started) for (const [id, st] of remote) {
    const n = st.q.length / 2;
    if (n) {
      const take = Math.min(n, Math.max(1, Math.ceil(n * dt / 0.05)));
      const seg = st.last.concat(st.q.splice(0, take * 2));
      api.carve(st.r, seg, st.T, st.k, true);
      st.last = seg.slice(-2);
    } else if (st.ended) remote.delete(id);
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// ---- つなぐ（切れたら少し待ってつなぎ直す） ------------------------------------
let retry = 0;
function connect() {
  if (!WS_URL) { setStatus('砂場のサーバーがまだ設定されていません'); return; }
  setStatus('つないでいます…');
  try { ws = new WebSocket(WS_URL); } catch (_) { return later(); }
  ws.onopen = () => { open = true; retry = 0; };
  ws.onmessage = e => { try { onMessage(JSON.parse(e.data)); } catch (err) { console.error(err); } };
  ws.onclose = () => { open = false; later(); };
  ws.onerror = () => {};
}
function later() {
  setStatus('つながっていません。つなぎ直しています…');
  const wait = Math.min(15000, 1000 * 2 ** retry++);
  setTimeout(connect, wait);
}
function ready() { started = true; document.documentElement.classList.add('sunaba-ready'); }   // 読み込み中の画面を消す
if (PREVIEW) sandReady.then(() => api.start(20261211)).then(ready);
else connect();

// ---- 道具（掘る / 盛り土） ----------------------------------------------------------
const modeBtns = document.querySelectorAll('.sunaba-mode button');
function setMode(mode) {
  api.mode = mode;
  for (const b of modeBtns) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  document.documentElement.classList.toggle('sunaba-filling', mode === 'fill');
  try { localStorage.setItem('sunaba-mode', mode); } catch (_) {}
}
for (const b of modeBtns) b.addEventListener('click', () => setMode(b.dataset.mode));
let savedMode = 'dig';
try { savedMode = localStorage.getItem('sunaba-mode') === 'fill' ? 'fill' : 'dig'; } catch (_) {}
setMode(savedMode);

// ---- ブラシの太さ -------------------------------------------------------------
const range = $('sunaba-brush'), dot = $('sunaba-brush-dot'), ring = $('sunaba-cursor');
const cv = document.getElementById('sand');
function setBrush(v) {
  api.brush = v;
  const px = 2 * v * (api.cell ? api.cell() : 2.6);
  dot.style.width = dot.style.height = Math.max(2, Math.min(40, px)) + 'px';
  ring.style.width = ring.style.height = px + 'px';
  try { localStorage.setItem('sunaba-brush', String(v)); } catch (_) {}
}
let saved = NaN;
try { saved = parseFloat(localStorage.getItem('sunaba-brush')); } catch (_) {}
if (saved >= +range.min && saved <= +range.max) range.value = saved;
range.addEventListener('input', () => setBrush(+range.value));
setBrush(+range.value);
sandReady.then(() => setBrush(+range.value));
window.addEventListener('resize', () => setTimeout(() => setBrush(+range.value), 200));
// 砂の上ではブラシの大きさの輪を出す（マウス・ペンのとき）
cv.addEventListener('pointermove', e => {
  if (e.pointerType === 'touch') return;
  ring.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
  ring.hidden = false;
});
cv.addEventListener('pointerleave', () => { ring.hidden = true; });

// ---- 全体図（今見えている場所。押すとそこへ移動） --------------------------------------
const map = $('sunaba-map'), mapView = $('sunaba-map-view');
api.onView = (x, y, vw, vh, ww, wh) => {
  const k = map.clientWidth / ww;
  mapView.style.left = Math.max(0, x * k) + 'px'; mapView.style.top = Math.max(0, y * k) + 'px';
  mapView.style.width = Math.min(map.clientWidth, vw * k) + 'px'; mapView.style.height = Math.min(map.clientHeight, vh * k) + 'px';
};
function mapJump(e) {
  if (!api.center || !api.world) return;
  const b = map.getBoundingClientRect(), w = api.world();
  api.center((e.clientX - b.left) / b.width * w.w, (e.clientY - b.top) / b.height * w.h);
}
map.addEventListener('pointerdown', e => { e.preventDefault(); map.setPointerCapture(e.pointerId); mapJump(e); });
map.addEventListener('pointermove', e => { if (e.buttons) mapJump(e); });

// ---- 管理者：砂場を均す（アドレスの最後に #admin を付けると出る） --------------------
const flat = $('sunaba-flatten');
if (location.hash === '#admin') {
  flat.hidden = false;
  flat.addEventListener('click', () => {
    const key = window.prompt('砂場をすべて均します。管理者の合言葉を入れてください');
    if (key) send({ t: 'flat', key });
  });
}
})();
