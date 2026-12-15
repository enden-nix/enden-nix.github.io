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
    if (v >= 2) api.carve(s[1], s.slice(4), s[2], s[3]);
    else api.carve(s[1], s.slice(3), s[2] * 60, 0);
  }
}
// サーバーでまとめた表（gzip のバイナリ）。init の直前に届く
let pendingSnap = null;
async function applySnap(buf) {
  try {
    const ds = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    const raw = await new Response(ds).arrayBuffer();
    const n = raw.byteLength / 9;
    api.applySnapshot(new Int32Array(raw, 0, n), new Int32Array(raw, n * 4, n), new Uint8Array(raw, n * 8, n));
  } catch (err) { console.error(err); }
}
function onMessage(m) {
  if (m.t === 'init') {
    const snap = m.snap ? pendingSnap : null; pendingSnap = null;
    clearOthers();
    remote.clear();
    sandReady.then(async () => {
      api.setTime(m.now);
      if (!started) {
        setStatus('砂場を作っています（最初の 1 回は少し時間がかかります）');
        await api.start(m.seed);
        if (snap) await applySnap(snap);
        applyAll(m.strokes, m.v); api.flush && api.flush();
        ready();
      } else { api.flatten(); if (snap) await applySnap(snap); applyAll(m.strokes, m.v); }
      setStatus('');
    });
  } else if (m.t === 'b') {
    const T = m.Ts !== undefined ? m.Ts : m.T * 60, k = m.k || 0;
    remote.set(m.id, { r: m.r, T, k, last: m.p.slice(0, 2), q: [], ended: false, dot: !started ? m.p.slice(0, 2) : null });
    if (started) api.carve(m.r, m.p, T, k);
  } else if (m.t === 'p') {
    const st = remote.get(m.id); if (st) st.q.push(...m.p);
  } else if (m.t === 'e') {
    const st = remote.get(m.id); if (st) st.ended = true;
  } else if (m.t === 'flat') {
    remote.clear(); if (started) api.flatten();
  } else if (m.t === 'c') {
    showOther(m);
  } else if (m.t === 'err') {
    setStatus(m.msg);
  }
}
let lastT = performance.now();
function tick(now) {
  const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
  if (started) for (const [id, st] of remote) {
    if (st.dot) { api.carve(st.r, st.dot, st.T, st.k); st.dot = null; }   // 準備中に届いた線の描き始め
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
  ws.binaryType = 'arraybuffer';
  ws.onmessage = e => {
    if (typeof e.data !== 'string') { pendingSnap = e.data; return; }
    try { onMessage(JSON.parse(e.data)); } catch (err) { console.error(err); }
  };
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
const range = $('sunaba-brush'), ring = $('sunaba-cursor');
const cv = document.getElementById('sand');
function setBrush(v) {
  api.brush = v;
  const px = 2 * v * (api.cell ? api.cell() : 2.6);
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
let view = { x: 0, y: 0 };
api.onView = (x, y, vw, vh, ww, wh) => {
  view = { x, y };
  if (lastPtr && lastPtr.mouse) sendCursor(lastPtr.cx, lastPtr.cy);   // スクロールすると、ブラシの砂場の上での位置も変わる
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

// ---- ほかの人のブラシの位置（全体図にオレンジの点で出す） ---------------------------------
//   自分のブラシの位置（砂場の上の px）を、動いたときだけ 0.5 秒に 1 回まで送る。保存はされず、今いる人に届くだけ
let lastPtr = null, cTimer = 0, cLast = 0, cPending = null;
function sendCursor(cx, cy) {
  const w = api.world ? api.world() : { w: 5120, h: 2880 };
  cPending = { t: 'c', x: Math.round(Math.max(0, Math.min(w.w, cx + view.x))), y: Math.round(Math.max(0, Math.min(w.h, cy + view.y))) };
  if (document.hidden) return;                               // 見ていないタブからは送らない
  const wait = 500 - (Date.now() - cLast);
  if (wait <= 0) flushCursor(); else if (!cTimer) cTimer = setTimeout(flushCursor, wait);
}
function flushCursor() { cTimer = 0; if (!cPending) return; cLast = Date.now(); send(cPending); cPending = null; }
cv.addEventListener('pointermove', e => {
  if (e.pointerType === 'touch' && !e.buttons) return;
  lastPtr = { cx: e.clientX, cy: e.clientY, mouse: e.pointerType !== 'touch' };
  sendCursor(e.clientX, e.clientY);
});
cv.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') { lastPtr = null; clearTimeout(cTimer); cTimer = 0; cPending = null; send({ t: 'c', off: 1 }); } });
document.addEventListener('visibilitychange', () => {        // タブを隠したら、ほかの人の全体図から自分の点を消す
  if (document.hidden) { clearTimeout(cTimer); cTimer = 0; cPending = null; send({ t: 'c', off: 1 }); }
});
const others = new Map();   // 接続番号 → { el, t }
function showOther(m) {
  let o = others.get(m.id);
  if (m.off) { if (o) { o.el.remove(); others.delete(m.id); } return; }
  if (!o) { o = { el: document.createElement('i') }; o.el.className = 'sunaba-map-other'; map.append(o.el); others.set(m.id, o); }
  const w = api.world ? api.world() : { w: 5120, h: 2880 }, k = map.clientWidth / w.w;
  o.el.style.left = (m.x * k) + 'px'; o.el.style.top = (m.y * k) + 'px';
  o.t = Date.now();
}
function clearOthers() { for (const o of others.values()) o.el.remove(); others.clear(); }
setInterval(() => { const now = Date.now(); for (const [id, o] of others) if (now - o.t > 60000) { o.el.remove(); others.delete(id); } }, 5000);   // 1 分動きのない人は消す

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
