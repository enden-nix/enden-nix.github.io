/* ============================================================================
   sand.js — 背景の砂（WebGL2）  ※ sand.html をもとにサイト用に組み直したもの
   ----------------------------------------------------------------------------
   ・全ページ : 画面いっぱいに砂丘を描く。マウスや指でなぞると砂が掘れ、風で少しずつ元に戻る
   ・Home だけ: #sand-text の中の文字と画像を「砂の中」に描き込み、砂に埋もれて見えるようにする
               （DOM の文字は透明にして、リンクのクリックや読み上げ用に残す）
   ・R キー   : 地形を作り直す
   WebGL2 が使えないときは何もしない（ページは普通に表示される）
   ========================================================================== */
(() => {
'use strict';
// このファイルは、地形を並列で作る Web Worker としても読み込まれる（そのときは document がない）
const IS_WORKER = typeof document === 'undefined';
const SCRIPT_URL = IS_WORKER ? '' : ((document.currentScript && document.currentScript.src) || '');

// ===========================================================================
// 設定
// ===========================================================================
const MAX_CELLS = 300000;    // 地形データのセル数の上限
const DUNE_SCALE = 1;        // 砂丘の大きさ（大きいほど凹凸の周期が長くなる）
const RIPPLE_SCALE = 2;      // 風紋の周期（大きいほど風紋の間隔が広くなる。高さも同じ比率で変えて形を保つ）
const REF_AREA = 1920 * 1080;  // この画面の大きさのときの見え方を基準にする（大きい画面では凹凸も大きくなる）
const TALUS = 1.05;          // 隣接セル間の最大高低差（安息角）
const RELAX_PASSES = 3;
const ELEV = 26 * Math.PI / 180;               // 光の仰角（左上から）
const KD = Math.tan(ELEV) * Math.SQRT2;
const L = [-Math.cos(ELEV) * Math.SQRT1_2, -Math.cos(ELEV) * Math.SQRT1_2, Math.sin(ELEV)];
const WIND_DIR = 0.22;       // 基本の風向き（rad, 0 = 左→右）
const TAN_SHADOW = 0.27;     // 風下の陰の角度 tan(15°)
const SIM_HZ = 20;
const RIP_N = 256;           // 風紋タイルの大きさ
const BRUSH_SIZE = 80;       // ブラシの太さ（直径、CSS px）
const BRUSH_DEPTH = 1.0;     // 深さ（太さに対する比）
const WIND = 0.12;           // 風の強さ 0..1（掘った跡が埋まる速さ。0.35 にすると約 3 倍速く戻る）
// 文字（Home）
const INK = '#be0a2d';       // 砂の中の文字の色 rgb(190,10,45)
const BURY = 0.55;           // 埋もれ具合 0..1（大きいほど多く埋もれる）

let rs = 1;
const rand = () => { rs ^= rs << 13; rs ^= rs >>> 17; rs ^= rs << 5; return (rs >>> 0) / 4294967296; };
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// 重い計算の合間にブラウザへ制御を返す（ページが固まらないように）
const mc = new MessageChannel(), waiters = [];
mc.port1.onmessage = () => { const r = waiters.shift(); if (r) r(); };
const yieldNow = () => new Promise(r => { waiters.push(r); mc.port2.postMessage(0); });

// ===========================================================================
// ノイズ
// ===========================================================================
function makeNoise(seed) {
  const perm = new Uint8Array(256), p = new Uint8Array(512);
  for (let i = 0; i < 256; i++) perm[i] = i;
  let s = (seed >>> 0) || 1;
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let i = 255; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
  for (let i = 0; i < 512; i++) p[i] = perm[i & 255];
  const grad = (h, x, y) => {
    switch (h & 7) {
      case 0: return  x + y; case 1: return -x + y; case 2: return x - y; case 3: return -x - y;
      case 4: return  x;     case 5: return -x;     case 6: return y;     default: return -y;
    }
  };
  return (x, y) => {
    const X = Math.floor(x), Y = Math.floor(y);
    x -= X; y -= Y;
    const xi = X & 255, yi = Y & 255;
    const u = x * x * x * (x * (x * 6 - 15) + 10), v = y * y * y * (y * (y * 6 - 15) + 10);
    const aa = p[p[xi] + yi], ab = p[p[xi] + yi + 1], ba = p[p[xi + 1] + yi], bb = p[p[xi + 1] + yi + 1];
    const g1 = grad(aa, x, y), g2 = grad(ba, x - 1, y), g3 = grad(ab, x, y - 1), g4 = grad(bb, x - 1, y - 1);
    const l1 = g1 + u * (g2 - g1), l2 = g3 + u * (g4 - g3);
    return l1 + v * (l2 - l1);
  };
}
let noise, seedI = 1;
function hash3(i, j, k) {
  let h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(k + seedI, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// 同じタブの中ではページを移動しても同じ地形になるよう、種を覚えておく
function useSeed(fresh) {
  let sd = null;
  if (!fresh) { try { const v = sessionStorage.getItem('sand-seed'); if (v) sd = Number(v) >>> 0; } catch (_) {} }
  if (sd === null) {
    sd = (Math.random() * 4294967296) >>> 0;
    try { sessionStorage.setItem('sand-seed', String(sd)); } catch (_) {}
  }
  setSeed(sd);
}
let curSeed = 1;
function setSeed(sd) { curSeed = sd; noise = makeNoise(sd); seedI = sd | 0; rs = sd || 1; }

const F_PSI = 1 / 260;
const psi = (x, y) => noise(x * F_PSI, y * F_PSI) + 0.45 * noise(x * F_PSI * 2.1 + 5.2, y * F_PSI * 2.1 + 1.7);
function curl(x, y, out) {
  const e = 1.5;
  out[0] =  (psi(x, y + e) - psi(x, y - e)) / (2 * e) / F_PSI;
  out[1] = -(psi(x + e, y) - psi(x - e, y)) / (2 * e) / F_PSI;
}

function lattice(cs, nW, nH, salt) {
  const m = 3, nx = Math.ceil(nW / cs) + 2 * m + 1, ny = Math.ceil(nH / cs) + 2 * m + 1;
  const px = new Float32Array(nx * ny), py = new Float32Array(nx * ny), a = new Float32Array(nx * ny), b = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, gi = i - m, gj = j - m;
    px[k] = (gi + 0.1 + 0.8 * hash3(gi, gj, salt)) * cs;
    py[k] = (gj + 0.1 + 0.8 * hash3(gi, gj, salt + 1)) * cs;
    a[k] = hash3(gi, gj, salt + 2); b[k] = hash3(gi, gj, salt + 3);
  }
  return { cs, m, nx, ny, px, py, a, b };
}

// ===========================================================================
// 地形生成（カールノイズのうねり + 稜線網 + バルハン + 領域ごとに性質の違うフラクタル）
// ===========================================================================
function regionLattice(cs, nW, nH, salt) {
  const Lt = lattice(cs, nW, nH, salt), n = Lt.nx * Lt.ny;
  const P = { f0: new Float32Array(n), lac: new Float32Array(n), gain: new Float32Array(n), amp: new Float32Array(n),
              type: new Uint8Array(n), ox: new Float32Array(n), oy: new Float32Array(n), dune: new Float32Array(n), rip: new Float32Array(n) };
  for (let j = 0; j < Lt.ny; j++) for (let i = 0; i < Lt.nx; i++) {
    const k = j * Lt.nx + i, gi = i - Lt.m, gj = j - Lt.m, r = t => hash3(gi, gj, salt + 10 + t);
    P.f0[k] = 1 / (70 + 230 * r(0) * r(0));
    P.lac[k] = 1.6 + 1.6 * r(1);
    P.gain[k] = 0.28 + 0.42 * r(2);
    P.amp[k] = 1.2 + 6.5 * r(3) * r(3);
    const t = r(4); P.type[k] = t < 0.45 ? 0 : t < 0.75 ? 1 : 2;
    P.ox[k] = r(5) * 500; P.oy[k] = r(6) * 500;
    P.dune[k] = 0.3 + 1.2 * r(7);
    P.rip[k] = 0.25 + 0.75 * r(8);
  }
  Object.assign(Lt, P);
  return Lt;
}
function regionFbm(P, q, x, y) {
  let f = P.f0[q], a = P.amp[q], sum = 0;
  const lac = P.lac[q], gain = P.gain[q], type = P.type[q], ox = P.ox[q], oy = P.oy[q];
  for (let o = 0; o < 8 && f < 0.2; o++) {
    let n = noise(x * f + ox + o * 17.1, y * f + oy + o * 31.7);
    if (type === 1) { n = 1 - Math.abs(n) * 1.4; n = n * n - 0.35; }
    else if (type === 2) n = Math.abs(n) * 1.7 - 0.55;
    const aa = a < 0.14 / f ? a : 0.14 / f;
    sum += aa * n;
    a *= gain; f *= lac;
  }
  return sum;
}
const WUX = Math.cos(WIND_DIR), WUY = Math.sin(WIND_DIR);
const nbQ = new Int32Array(25), nbD = new Float32Array(25);

// tk: 1 セルが基準の何セルぶんか（小さい画面では 1 より大きい）。凹凸の形は基準の座標で作り、高さは 1/tk 倍にする
function prepareTerrain(nW, nH, tk) {
  const G = 4, gw = Math.ceil(nW / G) + 2, gh = Math.ceil(nH / G) + 2;
  const cwx = new Float32Array(gw * gh), cwy = new Float32Array(gw * gh), clo = new Float32Array(gw * gh);
  const c = [0, 0];
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const x = i * G * tk, y = j * G * tk;
    let px = x, py = y;
    for (let k = 0; k < 2; k++) { curl(px, py, c); px += c[0] * 9; py += c[1] * 9; }
    const k = j * gw + i;
    cwx[k] = px - x; cwy[k] = py - y;
    clo[k] = noise(px / 300 + 11.3, py / 300 + 7.1) + 0.4 * noise(px / 130 + 3.1, py / 130 + 9.4);
  }
  return { nW, nH, tk, G, gw, cwx, cwy, clo,
           R: lattice(125, nW * tk, nH * tk, 101), B: lattice(175, nW * tk, nH * tk, 202), RG: regionLattice(210, nW * tk, nH * tk, 303) };
}
// y0〜y1 行の高さを out に書く（out[(y * nW + x) - offset]）
function terrainRows(P, y0, y1, out, rip, offset) {
  const { nW, tk, G, gw, cwx, cwy, clo, R, B, RG } = P;
  for (let y = y0; y < y1; y++) {
    const fy = y / G, j0 = fy | 0, ty = fy - j0;
    for (let x = 0; x < nW; x++) {
      const fx = x / G, i0 = fx | 0, tx = fx - i0, k = j0 * gw + i0;
      const bl = (A) => { const a = A[k] + (A[k + 1] - A[k]) * tx, b = A[k + gw] + (A[k + gw + 1] - A[k + gw]) * tx; return a + (b - a) * ty; };
      const px = x * tk + bl(cwx), py = y * tk + bl(cwy), low = bl(clo);
      let hgt = 5.0 + 2.0 * low, dunes = 0;
      { // 稜線網（風に直交する砂丘列）
        const gi = Math.floor(px / R.cs) + R.m, gj = Math.floor(py / R.cs) + R.m;
        let f1 = 1e9, q1 = 0, n = 0;
        for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++, n++) {
          const q = (gj + dj) * R.nx + gi + di;
          const dx = px - R.px[q], dy = py - R.py[q];
          const a = dx * WUX + dy * WUY, b = (-dx * WUY + dy * WUX) * 0.42;
          const d = Math.sqrt(a * a + b * b);
          nbQ[n] = q; nbD[n] = d;
          if (d < f1) { f1 = d; q1 = q; }
        }
        let best = 0;
        for (let kk = 0; kk < 25; kk++) {
          const q = nbQ[kk]; if (q === q1) continue;
          const e = nbD[kk] - f1; if (e >= 75) continue;
          const vx = R.px[q] - R.px[q1], vy = R.py[q] - R.py[q1], vl = Math.hypot(vx, vy) || 1;
          const up = (vx * WUX + vy * WUY) / vl;
          const wid = 17 + 58 * smooth(-0.45, 0.45, up);
          const t = 1 - e / wid; if (t <= 0) continue;
          const prof = up < 0 ? t * (0.35 + 0.65 * t) : t * t * (3 - 2 * t);
          const v = (4.0 + 2.5 * (R.a[q1] + R.a[q])) * prof;
          if (v > best) best = v;
        }
        dunes += best * (0.7 + 0.3 * low);
      }
      { // バルハン
        const gi = Math.floor(px / B.cs) + B.m, gj = Math.floor(py / B.cs) + B.m;
        let best = 0;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const q = (gj + dj) * B.nx + gi + di;
          if (B.a[q] < 0.25) continue;
          const sc = 0.55 + 0.9 * B.b[q];
          const rx = (px - B.px[q]) / sc, ry = (py - B.py[q]) / sc;
          const a = rx * WUX + ry * WUY, b = -rx * WUY + ry * WUX;
          const ac = a - 0.016 * b * b;
          const fa = ac < 0 ? Math.exp(-(ac / 46) * (ac / 46)) : Math.exp(-(ac / 13) * (ac / 13));
          const fb = Math.exp(-(b / 40) * (b / 40));
          const v = 10.5 * sc * fa * fb;
          if (v > best) best = v;
        }
        dunes += best;
      }
      { // 領域ごとのフラクタル
        const gi = Math.floor(px / RG.cs) + RG.m, gj = Math.floor(py / RG.cs) + RG.m;
        let f1 = 1e9, n = 0;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++, n++) {
          const q = (gj + dj) * RG.nx + gi + di;
          const d = Math.hypot(px - RG.px[q], py - RG.py[q]);
          nbQ[n] = q; nbD[n] = d; if (d < f1) f1 = d;
        }
        let ws = 0, fb = 0, dw = 0, rw = 0;
        for (let kk = 0; kk < 9; kk++) {
          const w = Math.exp(-(nbD[kk] - f1) / 16);
          if (w < 0.02) continue;
          const q = nbQ[kk];
          ws += w; fb += w * regionFbm(RG, q, px, py); dw += w * RG.dune[q]; rw += w * RG.rip[q];
        }
        hgt += fb / ws + dunes * (dw / ws);
        rip[y * nW + x - offset] = rw / ws;
      }
      out[y * nW + x - offset] = (hgt > 1.4 ? hgt : 1.0 + 0.4 * Math.exp((hgt - 1.4) / 0.4)) / tk;
    }
  }
}

function rippleTarget(i, x, y, ux, uy) {
  if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) return 1;
  const gx = (h[i + 1] - h[i - 1]) * 0.5, gy = (h[i + W] - h[i - W]) * 0.5;
  const along = gx * ux + gy * uy, st = gx * gx + gy * gy;
  return (1 - smooth(0.22, 0.5, -along)) * (1 - smooth(0.35, 0.7, st));
}

// 風紋: 異方性のチューリングパターン
function genRipples() {
  const N = RIP_N, M = N - 1, n = N * N;
  let u = new Float32Array(n), a = new Float32Array(n), b = new Float32Array(n), t = new Float32Array(n);
  for (let i = 0; i < n; i++) u[i] = rand() * 2 - 1;
  const boxH = (s, d, r) => { const inv = 1 / (2 * r + 1);
    for (let y = 0; y < N; y++) { const o = y * N; let sum = 0;
      for (let x = -r; x <= r; x++) sum += s[o + (x & M)];
      for (let x = 0; x < N; x++) { d[o + x] = sum * inv; sum += s[o + ((x + r + 1) & M)] - s[o + ((x - r) & M)]; } } };
  const boxV = (s, d, r) => { const inv = 1 / (2 * r + 1);
    for (let x = 0; x < N; x++) { let sum = 0;
      for (let y = -r; y <= r; y++) sum += s[((y & M) * N) + x];
      for (let y = 0; y < N; y++) { d[y * N + x] = sum * inv; sum += s[(((y + r + 1) & M) * N) + x] - s[(((y - r) & M) * N) + x]; } } };
  const blur = (s, d, rx, ry) => { boxH(s, t, rx); boxV(t, d, ry); boxH(d, t, rx); boxV(t, d, ry); };
  for (let it = 0; it < 45; it++) {
    blur(u, a, 1, 9); blur(u, b, 3, 16);
    let mean = 0;
    for (let i = 0; i < n; i++) { u[i] += a[i] > b[i] ? 0.25 : -0.25; mean += u[i]; }
    mean /= n; let mx = 0;
    for (let i = 0; i < n; i++) { u[i] -= mean; const v = Math.abs(u[i]); if (v > mx) mx = v; }
    for (let i = 0; i < n; i++) u[i] /= mx;
  }
  blur(u, a, 1, 1);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) { if (a[i] < lo) lo = a[i]; if (a[i] > hi) hi = a[i]; }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round((a[i] - lo) / (hi - lo) * 255);
  return out;
}

// ===========================================================================
// Web Worker として動いているとき: 頼まれた行（または風紋タイル）だけ計算して返す
// ===========================================================================
if (IS_WORKER) {
  let cached = null, cachedKey = '';
  self.onmessage = e => {
    const d = e.data;
    setSeed(d.seed);
    if (d.kind === 'tile') {
      const tile = genRipples();
      self.postMessage({ id: d.id, tile }, [tile.buffer]);
      return;
    }
    const key = `${d.seed}:${d.nW}x${d.nH}:${d.tk}`;
    if (key !== cachedKey) { cached = prepareTerrain(d.nW, d.nH, d.tk); cachedKey = key; }
    const n = (d.y1 - d.y0) * d.nW, hh = new Float32Array(n), rip = new Float32Array(n);
    terrainRows(cached, d.y0, d.y1, hh, rip, d.y0 * d.nW);
    self.postMessage({ id: d.id, y0: d.y0, h: hh, rip }, [hh.buffer, rip.buffer]);
  };
  return;
}

// ===========================================================================
// ここからページ側
// ===========================================================================
const cv = document.getElementById('sand');
if (!cv) return;
const docEl = document.documentElement;
const textRoot = document.getElementById('sand-text');   // 砂に埋もれる文字と画像（Home・About・Blog・Gallery の本文）

// 画面の大きさに合わせて凹凸の大きさを変える（砂粒の細かさは変えない）
//   FHD（1920×1080）より大きい画面では、FHD と同じ数の砂丘が画面に並ぶよう砂丘を大きくする
const REF_CELL = Math.sqrt(REF_AREA / MAX_CELLS);                       // 基準の画面での 1 セルの大きさ（約 2.6px）
let VIEW_SCALE = Math.min(4, Math.max(1, Math.sqrt(screen.width * screen.height / REF_AREA)));   // FHD より小さい画面では縮めない
let CELL = Math.max(2, REF_CELL * VIEW_SCALE);                          // 1 セル = CSS px（計算量のため 2px 以上）
let TKR = CELL / (REF_CELL * VIEW_SCALE);                               // 風紋・ブラシ用: 1 セルが基準の何セルぶんか
let TK = TKR / DUNE_SCALE;                                              // 砂丘用（砂丘は DUNE_SCALE 倍に引き伸ばす）

// 共有の砂場（<canvas id="sand" data-shared>）: 全員が同じ大きさの砂場を見る。画面に合わせて拡大縮小するだけ
const SHARED = cv.hasAttribute('data-shared');
// 砂絵のページ（<canvas id="sand" data-heightmap="…png">）: 地形を作る代わりに、画像の明るさを砂の高さにする
// 砂絵メーカー（<canvas id="sand" data-maker>）: 画像は sandart-maker.js が api.makerSet で渡す。明るさ・コントラスト・深さなどもそこから変える
//   画像は maker.rect()（CSS px の範囲）の中に収まるように置く。ふつうの砂漠を満杯の砂とし、画像の暗い所ほどそこから掘り下げる
const MAKER = !SHARED && cv.hasAttribute('data-maker');
const maker = { lum: null, lw: 0, lh: 0, relief: 24, ripple: 1, brightness: 0, contrast: 1, invert: false, rect: null };
const HMAP = !SHARED && (cv.dataset.heightmap || MAKER) ? (MAKER ? maker : cv.dataset) : null;
const DIGT = SHARED || MAKER;        // 裏砂漠と同じ掘り方（底まで掘れて、安息角で崩れる。Dig / Fill・ブラシの太さを変えられる）
const WORLD_W = 5120, WORLD_H = 2880;   // 共有の砂場の広さ（CSS px。5K の iMac の画面と同じ）。画面にはその一部が見え、縦横にスクロールできる
const S_CELL = 4;                  // 共有の砂場の 1 セル = 4px（広いので起伏は少し粗く計算する。砂粒の細かさは変わらない）
const SW = WORLD_W / S_CELL, SH = WORLD_H / S_CELL;   // セル数（1280 × 720）。サーバーと同じにする
const DEPTH_MAX = 22;              // 砂の層の厚さ（地形のいちばん低い所での厚さ）。これより深くは掘れない
if (SHARED) { VIEW_SCALE = 1; CELL = S_CELL; TKR = CELL / REF_CELL; TK = TKR / DUNE_SCALE; }

// 描画専用ページ（<canvas id="sand" data-shared data-render>）: WebGL は使わず、砂の見た目を CPU で計算して 2D キャンバスに描く
//   （sandShared.render を呼ぶ。WebGL が使えないブラウザでも同じ見た目になる）。WebGL の命令はすべて何もしない
const RENDER = SHARED && cv.hasAttribute('data-render');
const NOGL = new Proxy({}, { get: () => () => true });
const gl = RENDER ? NOGL : cv.getContext('webgl2', {antialias:false, depth:false, stencil:false, alpha:false, powerPreference:'low-power'});
if (!gl) return;

// ===========================================================================
// 地形を用意する（速くするための工夫）
//   1. 一度作った地形はブラウザ（IndexedDB）に保存し、ページを移動したときはそれを使う
//   2. 作るときは、CPU のコア数ぶんの Web Worker で行を分担して並列に計算する
//   3. Worker が使えないとき（ファイルを直接開いたときなど）は、少しずつ区切って計算する
// ===========================================================================
const CACHE_TAG = 'sand-v2';
let dbp = null;
function openDb() {
  if (!dbp) dbp = new Promise(res => {
    try {
      const r = indexedDB.open('sand-cache', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('t');
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch (_) { res(null); }
  });
  return dbp;
}
async function cacheGet(key) {
  const db = await openDb(); if (!db) return null;
  return new Promise(res => {
    try { const q = db.transaction('t').objectStore('t').get(key); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }
    catch (_) { res(null); }
  });
}
async function cachePut(key, val) {
  const db = await openDb(); if (!db) return;
  try { const st = db.transaction('t', 'readwrite').objectStore('t'); st.clear(); st.put(val, key); } catch (_) {}
}

let pool = null, jobId = 0;
function workerPool() {
  if (pool) return pool;
  pool = [];
  if (!/^https?:/.test(SCRIPT_URL) || typeof Worker === 'undefined') return pool;
  const n = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
  try { for (let i = 0; i < n; i++) pool.push(new Worker(SCRIPT_URL)); } catch (_) { pool = []; }
  return pool;
}
function runJob(w, msg) {
  return new Promise((res, rej) => {
    const id = ++jobId;
    const ok = e => { if (e.data && e.data.id === id) { done(); res(e.data); } };
    const ng = e => { done(); if (e.preventDefault) e.preventDefault(); rej(e); };
    const done = () => { w.removeEventListener('message', ok); w.removeEventListener('error', ng); };
    w.addEventListener('message', ok); w.addEventListener('error', ng);
    w.postMessage(Object.assign({ id }, msg));
  });
}
async function genParallel(nW, nH) {
  const ws = workerPool();
  if (!ws.length) throw new Error('no worker');
  const n = ws.length, step = Math.ceil(nH / n), seed = curSeed;
  const jobs = ws.map((w, i) => runJob(w, { kind: 'rows', seed, nW, nH, tk: TK, y0: Math.min(nH, i * step), y1: Math.min(nH, (i + 1) * step) }));
  jobs.push(runJob(ws[ws.length - 1], { kind: 'tile', seed }));
  const parts = await Promise.all(jobs);
  const hh = new Float32Array(nW * nH), rip = new Float32Array(nW * nH);
  let tile = null;
  for (const r of parts) {
    if (r.tile) { tile = r.tile; continue; }
    hh.set(r.h, r.y0 * nW); rip.set(r.rip, r.y0 * nW);
  }
  return { h: hh, rip, tile };
}
async function genLocal(nW, nH) {
  const P = prepareTerrain(nW, nH, TK);
  const hh = new Float32Array(nW * nH), rip = new Float32Array(nW * nH);
  for (let y = 0; y < nH;) {
    const started = performance.now();
    while (y < nH && performance.now() - started < 12) { terrainRows(P, y, y + 1, hh, rip, 0); y++; }
    if (y < nH) await yieldNow();
  }
  rs = curSeed || 1;
  return { h: hh, rip, tile: genRipples() };
}
// ---- 砂絵：画像の明るさ → 砂の高さ -----------------------------------------------------
//   画面を覆うように置き（はみ出た所は切れる）、少しぼかしてから、斜面を安息角より緩くする（砂として崩れない形にする）
let hmLum = null, hmW = 0, hmH = 0;
async function loadHeightmap() {
  if (hmLum) return;
  const img = new Image();
  img.src = HMAP.heightmap;
  await img.decode();
  hmW = img.naturalWidth; hmH = img.naturalHeight;
  const c = document.createElement('canvas'); c.width = hmW; c.height = hmH;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, hmW, hmH).data, inv = HMAP.invert === '1';
  hmLum = new Float32Array(hmW * hmH);
  for (let i = 0; i < hmLum.length; i++) {
    const v = (0.2126 * d[4 * i] + 0.7152 * d[4 * i + 1] + 0.0722 * d[4 * i + 2]) / 255 * (d[4 * i + 3] / 255);   // 透明な所は低い
    hmLum[i] = inv ? 1 - v : v;
  }
}
function blur3(src, nW, nH) {                              // 少しぼかす（3×3）
  const t = new Float32Array(nW * nH);
  for (let y = 0; y < nH; y++) for (let x = 0; x < nW; x++) {
    let a = 0, w = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= nW || yy >= nH) continue;
      const ww = (dx ? 1 : 2) * (dy ? 1 : 2); a += src[yy * nW + xx] * ww; w += ww;
    }
    t[y * nW + x] = a / w;
  }
  return t;
}
function talusLimit(hh, nW, nH) {                          // 斜面を安息角より緩く（高すぎる所を削る）
  const S = TALUS * 0.98, D = S * Math.SQRT2;
  for (let y = 0; y < nH; y++) for (let x = 0; x < nW; x++) {
    const i = y * nW + x; let v = hh[i];
    if (x > 0 && hh[i - 1] + S < v) v = hh[i - 1] + S;
    if (y > 0) {
      if (hh[i - nW] + S < v) v = hh[i - nW] + S;
      if (x > 0 && hh[i - nW - 1] + D < v) v = hh[i - nW - 1] + D;
      if (x < nW - 1 && hh[i - nW + 1] + D < v) v = hh[i - nW + 1] + D;
    }
    hh[i] = v;
  }
  for (let y = nH - 1; y >= 0; y--) for (let x = nW - 1; x >= 0; x--) {
    const i = y * nW + x; let v = hh[i];
    if (x < nW - 1 && hh[i + 1] + S < v) v = hh[i + 1] + S;
    if (y < nH - 1) {
      if (hh[i + nW] + S < v) v = hh[i + nW] + S;
      if (x < nW - 1 && hh[i + nW + 1] + D < v) v = hh[i + nW + 1] + D;
      if (x > 0 && hh[i + nW - 1] + D < v) v = hh[i + nW - 1] + D;
    }
    hh[i] = v;
  }
  return hh;
}
async function heightmapTerrain(nW, nH) {
  await loadHeightmap();
  const s = Math.max(nW / hmW, nH / hmH);                 // 1 画素 = 何セルか（画面を覆う大きさ）
  const ox = (nW - hmW * s) / 2, oy = (nH - hmH * s) / 2;
  const k = Math.max(1, Math.min(8, Math.ceil(1 / s)));   // 画像のほうが細かいときは、まとめて平均する
  const relief = (parseFloat(HMAP.relief) || 0) * Math.min(nW, nH) / 415;   // 画面が小さくても同じ見た目になるように
  const BASE = 2;
  let hh = new Float32Array(nW * nH);
  for (let y = 0; y < nH; y++) for (let x = 0; x < nW; x++) {
    let a = 0;
    for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
      const u = Math.min(hmW - 1, Math.max(0, Math.floor((x + (sx + 0.5) / k - ox) / s)));
      const v = Math.min(hmH - 1, Math.max(0, Math.floor((y + (sy + 0.5) / k - oy) / s)));
      a += hmLum[v * hmW + u];
    }
    hh[y * nW + x] = BASE + relief * a / (k * k);
  }
  hh = talusLimit(blur3(hh, nW, nH), nW, nH);
  hh = blur3(blur3(hh, nW, nH), nW, nH);                   // 斜面の角ばった筋をならす（ぼかしても斜面は急にならない）
  const rp = parseFloat(HMAP.ripple);
  const rip = new Float32Array(nW * nH).fill(isNaN(rp) ? 0.35 : rp);   // 風紋の強さ
  rs = curSeed || 1;
  return { h: hh, rip, tile: genRipples() };
}
// 砂絵メーカー：ふつうの砂漠（砂丘・風紋）を満杯の砂とし、画像の暗い所ほどそこから掘り下げる
let makerBase = null;                                      // ふつうの砂漠（大きさが変わるまで使い回す）
async function makerTerrain(nW, nH) {
  if (!makerBase || makerBase.nW !== nW || makerBase.nH !== nH) makerBase = { nW, nH, ...(await desertTerrain(nW, nH)) };
  const base = makerBase;
  const rp = parseFloat(maker.ripple), rk = isNaN(rp) ? 1 : rp;
  const rip = new Float32Array(nW * nH);
  for (let i = 0; i < rip.length; i++) rip[i] = base.rip[i] * rk;   // 風紋：0 でなし、1 でふつうの砂漠と同じ
  if (!maker.lum) return { h: base.h.slice(), rip, tile: base.tile };
  hmLum = maker.lum; hmW = maker.lw; hmH = maker.lh;
  const c = maker.contrast, b = maker.brightness, inv = !!maker.invert;
  const lum = new Float32Array(hmLum.length);              // 明るさ・コントラスト・反転
  for (let i = 0; i < lum.length; i++) {
    let v = (hmLum[i] - 0.5) * c + 0.5 + b; v = v < 0 ? 0 : v > 1 ? 1 : v;
    lum[i] = inv ? 1 - v : v;
  }
  const r = maker.rect ? maker.rect() : { x: 0, y: 0, w: nW * CELL, h: nH * CELL };   // 画像を置く所（CSS px）
  const rw = r.w / CELL, rh = r.h / CELL, s = Math.min(rw / hmW, rh / hmH);
  const ox = r.x / CELL - 0.5 + (rw - hmW * s) / 2, oy = r.y / CELL - 0.5 + (rh - hmH * s) / 2;
  const k = Math.max(1, Math.min(8, Math.ceil(1 / s)));
  const relief = (parseFloat(maker.relief) || 0) * Math.min(rw, rh) / 415;
  let dig = new Float32Array(nW * nH);                     // 掘る深さ（画像の外と、いちばん明るい所は 0）
  for (let y = 0; y < nH; y++) for (let x = 0; x < nW; x++) {
    let a = 0;
    for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
      const fu = Math.floor((x + (sx + 0.5) / k - ox) / s), fv = Math.floor((y + (sy + 0.5) / k - oy) / s);
      a += (fu < 0 || fv < 0 || fu >= hmW || fv >= hmH) ? 1 : lum[fv * hmW + fu];
    }
    dig[y * nW + x] = relief * (1 - a / (k * k));
  }
  dig = blur3(dig, nW, nH);
  const hh = new Float32Array(nW * nH);
  for (let i = 0; i < hh.length; i++) hh[i] = base.h[i] + relief - dig[i];   // 満杯（砂漠 + relief）から掘り下げる
  talusLimit(hh, nW, nH);
  let d = new Float32Array(nW * nH);                       // 崩した分も含めた「砂漠からの差」だけをならす（砂漠の細かい形はそのまま）
  for (let i = 0; i < d.length; i++) d[i] = hh[i] - base.h[i];
  d = blur3(blur3(d, nW, nH), nW, nH);
  for (let i = 0; i < d.length; i++) hh[i] = base.h[i] + d[i];
  return { h: hh, rip, tile: base.tile };
}
async function desertTerrain(nW, nH) {                     // ふつうの砂漠
  const key = `${CACHE_TAG}:${curSeed}:${nW}x${nH}:${TK.toFixed(4)}`;
  const hit = await cacheGet(key);
  if (hit && hit.h && hit.h.length === nW * nH && hit.tile) return hit;
  let res;
  try { res = await genParallel(nW, nH); } catch (_) { res = await genLocal(nW, nH); }
  cachePut(key, { h: res.h.slice(), rip: res.rip, tile: res.tile });   // 保存は待たない（h はこの後書き換わるので複製）
  return res;
}
async function getTerrain(nW, nH) {
  if (MAKER) return makerTerrain(nW, nH);
  if (HMAP) return heightmapTerrain(nW, nH);
  return desertTerrain(nW, nH);
}

// ===========================================================================
// 地形データ
//   h: 砂の高さ  m: 風紋の強さ  t0/m0: 風が戻そうとする自然な地形  hz: 影  buf: GPU へ送るデータ
// ===========================================================================
let W = 0, H = 0, h = null, m, t0, m0, hz, buf, hMax = 0, ZT = 8;
let cx0, cy0, cx1, cy1, ax0, ay0, ax1, ay1, hx0, hy0, hx1, hy1;

async function alloc(nW, nH, keep) {
  const res = await getTerrain(nW, nH);
  uploadRipples(res.tile);
  const oldH = h, oldM = m, oW = W, oH = H;
  W = nW; H = nH; h = res.h; m = new Float32Array(W * H);
  const ripW = res.rip;
  hz = new Float32Array(W * H); buf = new Float32Array(W * H * 3);
  ax0 = 0; ay0 = 0; ax1 = W - 1; ay1 = H - 1;
  for (let k = 0; k < 4; k++) { relax(); if (ax0 > ax1) break; }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    m[i] = rippleTarget(i, x, y, WUX, WUY) * ripW[i] * (0.6 + 0.4 * smooth(-0.4, 0.4, noise(x * TK / 90 + 40, y * TK / 90 + 40)));
  }
  t0 = h.slice(); m0 = m.slice();
  if (keep && oldH) {                  // リサイズ時は掘った跡を残す
    const cw = Math.min(oW, W), ch = Math.min(oH, H);
    for (let y = 0; y < ch; y++) { h.set(oldH.subarray(y * oW, y * oW + cw), y * W); m.set(oldM.subarray(y * oW, y * oW + cw), y * W); }
    hx0 = 0; hy0 = 0; hx1 = cw - 1; hy1 = ch - 1;
  } else { hx0 = hy0 = Infinity; hx1 = hy1 = -Infinity; }
  hMax = 0;
  for (let i = 0; i < h.length; i++) if (h[i] > hMax) hMax = h[i];
  { // 文字の浮かぶ高さ（BURY の割合くらいが埋もれる）
    const smp = new Float32Array(20000);
    for (let i = 0; i < smp.length; i++) smp[i] = t0[(Math.random() * t0.length) | 0];
    smp.sort(); ZT = smp[(smp.length * BURY) | 0];
  }
  computeShadow(0, 0, W - 1, H - 1);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  resetUnpack();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB32F, W, H, 0, gl.RGB, gl.FLOAT, buf);
  ax0 = ay0 = Infinity; ax1 = ay1 = -Infinity; clearChanged();
  if (MAKER) makerDigs();
}
function resetUnpack() {
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
}

function computeShadow(x0, y0, x1, y1) {
  for (let y = y0; y <= y1; y++) {
    let i = y * W + x0, x = x0;
    if (y === 0 || x === 0) { const v = h[i]; hz[i] = v; buf[3 * i] = v; buf[3 * i + 1] = 0; buf[3 * i + 2] = m[i]; i++; x++; }
    if (y === 0) { for (; x <= x1; x++, i++) { const v = h[i]; hz[i] = v; buf[3 * i] = v; buf[3 * i + 1] = 0; buf[3 * i + 2] = m[i]; } continue; }
    for (let j = i - W - 1, k = 3 * i; x <= x1; x++, i++, j++, k += 3) {
      const v = h[i], p = hz[j] - KD, z = p > v ? p : v;
      hz[i] = z; buf[k] = v; buf[k + 1] = z - v; buf[k + 2] = m[i];
    }
  }
}

function clearChanged() { cx0 = cy0 = Infinity; cx1 = cy1 = -Infinity; }
function markChanged(x0, y0, x1, y1) { if (x0 < cx0) cx0 = x0; if (y0 < cy0) cy0 = y0; if (x1 > cx1) cx1 = x1; if (y1 > cy1) cy1 = y1; }
function markActive(x0, y0, x1, y1) {
  if (x0 < ax0) ax0 = x0; if (y0 < ay0) ay0 = y0; if (x1 > ax1) ax1 = x1; if (y1 > ay1) ay1 = y1;
  if (x0 < hx0) hx0 = x0; if (y0 < hy0) hy0 = y0; if (x1 > hx1) hx1 = x1; if (y1 > hy1) hy1 = y1;
}

// ===========================================================================
// 指で押し込む（押しのけた砂は周囲へ）
// ===========================================================================
let scrIdx = new Int32Array(4096), scrW = new Float32Array(4096);
function stamp(cx, cy, r, ref, depth, dx, dy) {
  const r2 = r * r, tip = ref - depth;
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
  let removed = 0;
  for (let y = y0; y <= y1; y++) {
    const ddy = y - cy;
    for (let x = x0; x <= x1; x++) {
      const ddx = x - cx, d2 = ddx * ddx + ddy * ddy;
      if (d2 >= r2) continue;
      const q = Math.sqrt(d2 / r2), e = q < 0.5 ? 0 : (q - 0.5) / 0.5;
      let T = tip + depth * 1.2 * (1 - Math.sqrt(1 - e * e));
      if (T < 0) T = 0;
      const i = y * W + x;
      if (h[i] > T) { removed += h[i] - T; h[i] = T; m[i] = 0; }
    }
  }
  if (removed <= 0) return;
  const R0 = r * 0.8, R1 = r * 2.0 + 1.5, span = R1 - R0;
  const bx0 = Math.max(0, Math.floor(cx - R1)), bx1 = Math.min(W - 1, Math.ceil(cx + R1));
  const by0 = Math.max(0, Math.floor(cy - R1)), by1 = Math.min(H - 1, Math.ceil(cy + R1));
  const need = (bx1 - bx0 + 1) * (by1 - by0 + 1);
  if (need > scrIdx.length) { scrIdx = new Int32Array(need); scrW = new Float32Array(need); }
  const moving = dx !== 0 || dy !== 0;
  let n = 0, sum = 0;
  for (let y = by0; y <= by1; y++) {
    const ddy = y - cy;
    for (let x = bx0; x <= bx1; x++) {
      const ddx = x - cx, d = Math.sqrt(ddx * ddx + ddy * ddy);
      if (d <= R0 || d >= R1) continue;
      const t = (d - R0) / span;
      let w = Math.sin(Math.PI * t) * (1.2 - t);
      if (moving) {
        const fw = (ddx * dx + ddy * dy) / d;
        const side = Math.sqrt(Math.max(0, 1 - fw * fw));
        w *= Math.max(0.02, 1 + 0.9 * fw) * (0.6 + 0.8 * side);
      }
      scrIdx[n] = y * W + x; scrW[n] = w; sum += w; n++;
    }
  }
  if (sum > 0) {
    const k = removed / sum;
    for (let j = 0; j < n; j++) {
      const i = scrIdx[j], add = scrW[j] * k, v = h[i] + add;
      h[i] = v; if (v > hMax) hMax = v;
      m[i] *= Math.max(0, 1 - add * 1.5);
    }
  }
  markChanged(bx0, by0, bx1, by1);
  markActive(bx0, by0, bx1, by1);
}

let frameNo = 0;
function relax() {
  if (ax0 > ax1) return;
  const x0 = Math.max(0, ax0 - 2), x1 = Math.min(W - 1, ax1 + 2);
  const y0 = Math.max(0, ay0 - 2), y1 = Math.min(H - 1, ay1 + 2);
  let nx0 = Infinity, ny0 = Infinity, nx1 = -Infinity, ny1 = -Infinity;
  const EPS = 2e-3;
  for (let pass = 0; pass < RELAX_PASSES; pass++) {
    const rev = (frameNo + pass) & 1;
    for (let yy = y0; yy <= y1; yy++) {
      const y = rev ? y1 - (yy - y0) : yy;
      for (let xx = x0; xx <= x1; xx++) {
        const x = rev ? x1 - (xx - x0) : xx;
        const i = y * W + x;
        if (x < x1) {
          const d = h[i] - h[i + 1];
          if (d > TALUS || d < -TALUS) {
            const t = (d > 0 ? d - TALUS : d + TALUS) * 0.45;
            h[i] -= t; h[i + 1] += t;
            if (t > EPS || t < -EPS) { if (x < nx0) nx0 = x; if (x + 1 > nx1) nx1 = x + 1; if (y < ny0) ny0 = y; if (y > ny1) ny1 = y; }
          }
        }
        if (y < y1) {
          const d = h[i] - h[i + W];
          if (d > TALUS || d < -TALUS) {
            const t = (d > 0 ? d - TALUS : d + TALUS) * 0.45;
            h[i] -= t; h[i + W] += t;
            if (t > EPS || t < -EPS) { if (x < nx0) nx0 = x; if (x > nx1) nx1 = x; if (y < ny0) ny0 = y; if (y + 1 > ny1) ny1 = y + 1; }
          }
        }
      }
    }
  }
  if (nx0 <= nx1) { ax0 = nx0; ay0 = ny0; ax1 = nx1; ay1 = ny1; markChanged(nx0, ny0, nx1, ny1); }
  else { ax0 = ay0 = Infinity; ax1 = ay1 = -Infinity; }
}

// ===========================================================================
// 風（乱した所だけを、少しずつ自然な地形へ戻す）
// ===========================================================================
let windT = 0, windUx = WUX, windUy = WUY, gust = 0.5;
function updateWind(dt) {
  windT += dt;
  const a = WIND_DIR + 0.3 * Math.sin(windT * 0.043) + 0.12 * Math.sin(windT * 0.11 + 1.3);
  windUx = Math.cos(a); windUy = Math.sin(a);
  const g = Math.sin(windT * 0.37) * Math.sin(windT * 0.23 + 2.0) + 0.3 * Math.sin(windT * 1.7);
  gust = Math.min(1, Math.max(0, 0.5 + 0.5 * g));
}
const LEE_D = [2, 4, 7, 11], leeOx = new Int32Array(4), leeOy = new Int32Array(4), leeT = LEE_D.map(d => TAN_SHADOW * d);
function setLee(ux, uy) { for (let k = 0; k < 4; k++) { leeOx[k] = Math.round(-ux * LEE_D[k]); leeOy[k] = Math.round(-uy * LEE_D[k]); } }
function inLee(x, y, v) {
  for (let k = 0; k < 4; k++) {
    const sx = x + leeOx[k], sy = y + leeOy[k];
    if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
    if (h[sy * W + sx] - v > leeT[k]) return true;
  }
  return false;
}
function heal(dt, s) {
  if (hx0 > hx1) return;
  setLee(windUx, windUy);
  const k = 0.03 * Math.exp(4.4 * s) * (0.6 + 0.4 * gust) * dt;
  const x0 = Math.max(0, hx0), x1 = Math.min(W - 1, hx1), y0 = Math.max(0, hy0), y1 = Math.min(H - 1, hy1);
  let nx0 = Infinity, ny0 = Infinity, nx1 = -Infinity, ny1 = -Infinity;
  for (let y = y0; y <= y1; y++) {
    let i = y * W + x0;
    for (let x = x0; x <= x1; x++, i++) {
      const d = t0[i] - h[i], dm = m0[i] - m[i];
      if (d > 0.015 || d < -0.015) {
        const lee = d > 0 && inLee(x, y, h[i]);
        const r = k * (d > 0 ? (lee ? 2.0 : 0.6) : 1.0) * (0.3 + 1.4 * rand());
        let st = d * (r < 1 ? r : 1) + (d > 0 ? 0.5 : -0.5) * k;
        if (st > d === d > 0) st = d;
        h[i] += st;
        if (x < nx0) nx0 = x; if (x > nx1) nx1 = x; if (y < ny0) ny0 = y; if (y > ny1) ny1 = y;
      } else h[i] = t0[i];
      if (dm > 0.02 || dm < -0.02) {
        const near = 1 - smooth(0.1, 1.2, Math.abs(d));
        m[i] += dm * Math.min(1, k * 1.2 * near) + (dm > 0 ? 0.3 : -0.3) * k * near;
        if ((m0[i] - m[i]) * dm < 0) m[i] = m0[i];
        if (x < nx0) nx0 = x; if (x > nx1) nx1 = x; if (y < ny0) ny0 = y; if (y > ny1) ny1 = y;
      } else m[i] = m0[i];
    }
  }
  markChanged(x0, y0, x1, y1);
  if (nx0 <= nx1) { hx0 = nx0; hy0 = ny0; hx1 = nx1; hy1 = ny1; } else { hx0 = hy0 = Infinity; hx1 = hy1 = -Infinity; }
}

// ===========================================================================
// WebGL
// ===========================================================================
const VS = `#version 300 es
void main(){ vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;
const FS = `#version 300 es
precision highp float; precision highp int;
uniform highp sampler2D uH;      // RGB32F: 高さ, 影の深さ, 風紋の強さ
uniform lowp sampler2D uText;    // RGBA8 : 砂の中に描く文字と画像（Home のみ）
uniform lowp sampler2D uRip;     // R8    : 風紋タイル
uniform lowp sampler2D uFloor;   // RGBA8 : 砂の底面に描く文字（Home の「砂場へ」）
uniform float uZf, uFloorOn;     // 底面の文字の高さ / 描くかどうか
uniform vec2 uGrid, uRes, uRipDir;
uniform vec2 uOff, uOffPx;         // 共有の砂場：見えている位置（セル / CSS px）。ふだんは 0
uniform float uScale, uDpr, uCell, uZt, uTextOn;
uniform float uTextOff, uTextH;  // 文字の帯：画面の上端が帯の何 px 目か / 帯の高さ（どちらも実際の画素）
uniform float uView, uRipScale, uRipAmp, uHs, uBw;
uniform float uAlb, uAmb, uSun, uShK;   // uShK: 落ちる影の濃さ（--sand-shadow）   // 砂の明るさ / 陰の明るさ / 日なたの強さ（style.css の --sand-light など）
uniform vec3 uTint;               // 砂の色味（style.css の --sand-tint）   // 画面の大きさの比 / 風紋 1 テクセルの px / 風紋の高さ / 高さの縮尺
uniform vec3 uL;
out vec4 o;


vec3 S(vec2 g){
  g = clamp(g, vec2(0.0), uGrid - 1.0);
  vec2 f = floor(g), t = g - f;
  ivec2 i = ivec2(f), m = ivec2(uGrid) - 1, j = min(i + 1, m);
  vec3 a = texelFetch(uH, i, 0).rgb, b = texelFetch(uH, ivec2(j.x, i.y), 0).rgb;
  vec3 c = texelFetch(uH, ivec2(i.x, j.y), 0).rgb, d = texelFetch(uH, j, 0).rgb;
  return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}
uvec2 pcg2d(uvec2 v){
  v = v * 1664525u + 1013904223u; v.x += v.y * 1664525u; v.y += v.x * 1664525u; v ^= v >> 16u;
  v.x += v.y * 1664525u; v.y += v.x * 1664525u; v ^= v >> 16u; return v;
}
vec2 rnd2(vec2 p){ return vec2(pcg2d(uvec2(ivec2(floor(p))))) * (1.0 / 4294967295.0); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  return mix(mix(rnd2(i).x, rnd2(i + vec2(1, 0)).x, u.x), mix(rnd2(i + vec2(0, 1)).x, rnd2(i + vec2(1, 1)).x, u.x), u.y);
}
float ripT(vec2 q){ return texture(uRip, q * (1.0 / ${RIP_N}.0)).r * 2.0 - 1.0; }
void main(){
  vec2 px = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 cp = px / uDpr + uOffPx;                          // 砂粒は砂場に貼りついて一緒にスクロールする
  vec2 g = px * uScale - 0.5 + uOff;
  vec3 c = S(g);
  float hl = S(g - vec2(1.4, 0)).x, hr = S(g + vec2(1.4, 0)).x;
  float hu = S(g - vec2(0, 1.4)).x, hd = S(g + vec2(0, 1.4)).x;
  vec2 grad = vec2(hr - hl, hd - hu) / 2.8;
  float lap = hl + hr + hu + hd - 4.0 * c.x;

  vec2 cs = cp / uView;                                   // 凹凸用の座標（砂粒は cp のまま）
  vec2 wq = cp + (vec2(vnoise(cs * 0.004), vnoise(cs * 0.004 + 17.0)) - 0.5) * 40.0 * uView;
  vec2 pd = vec2(-uRipDir.y, uRipDir.x);
  vec2 q = vec2(dot(wq, uRipDir), dot(wq, pd)) / uRipScale;
  float rp = ripT(q);
  float ra = ripT(q + vec2(0.5, 0.0)) - ripT(q - vec2(0.5, 0.0));
  float rb = ripT(q + vec2(0.0, 0.5)) - ripT(q - vec2(0.0, 0.5));
  vec2 rgrad = (ra * uRipDir + rb * pd) / uRipScale * uCell;
  float rm = uRipAmp * c.z;
  float hgt = c.x + rm * rp;
  grad += rm * rgrad;

  vec2 r = rnd2(cp), r2 = rnd2(cp + vec2(4099.0, 7919.0));
  float clump = vnoise(cp * 0.35);
  float cover = step(r2.x, smoothstep(0.1 * uHs, 0.9 * uHs, c.x));
  vec3 n = normalize(vec3(-grad + (r - 0.5) * 0.22 * cover, 1.0));
  float diff = max(dot(n, uL), 0.0);
  float shadow = 1.0 - uShK * smoothstep(0.03 * uHs, 1.0 * uHs, c.y);
  float alb = uAlb + 0.06 * (clump - 0.5) + 0.12 * pow(r.x, 4.0);
  if (r.y > 0.975) alb += 0.08;
  alb = mix(uAlb - 0.08, alb, cover);
  vec3 col = uTint * alb * (uAmb + uSun * diff * shadow);           // 環境光 + 日の光
  col *= 1.0 - clamp(lap * 0.12, -0.08, 0.3);
  float spec = pow(max(reflect(-uL, n).z, 0.0), 30.0);
  col += spec * step(0.94, r.x) * shadow * 0.15 * cover;

  // 砂の底面の文字（高さ uZf。ほとんど底まで掘らないと見えない）
  if (uFloorOn > 0.5) {
    vec4 fm = texture(uFloor, px / uRes);
    if (fm.a > 0.0) {
      float buryF = step(r2.y, smoothstep(uZf - 0.5 * uBw, uZf + 0.45 * uBw, hgt));
      col = mix(col, fm.rgb, fm.a * (1.0 - buryF));
    }
  }
  // 文字と画像（高さ uZt の平面にある。砂がそれより高い所では埋もれる）
  if (uTextOn > 0.5) {
    vec4 tm = texture(uText, vec2(px.x / uRes.x, (px.y + uTextOff) / uTextH));
    if (tm.a > 0.0) {
      float bury = step(r2.y, smoothstep(uZt - 0.5 * uBw, uZt + 0.45 * uBw, hgt));   // 埋もれ際の幅（砂丘の大きさによらない）
      col = mix(col, tm.rgb, tm.a * (1.0 - bury));
    }
  }
  o = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
function sh(type, src) {
  const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}
const prog = gl.createProgram();
gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
gl.useProgram(prog);
const U = n => gl.getUniformLocation(prog, n);
const uOff = U('uOff'), uOffPx = U('uOffPx');
const uTextOff = U('uTextOff'), uTextH = U('uTextH');
const uGrid = U('uGrid'), uRes = U('uRes'), uScale = U('uScale'), uDpr = U('uDpr'), uZt = U('uZt'), uTextOn = U('uTextOn');
gl.uniform1i(U('uH'), 0); gl.uniform1i(U('uText'), 1); gl.uniform1i(U('uRip'), 2); gl.uniform1i(U('uFloor'), 3);
gl.uniform3f(U('uL'), L[0], L[1], L[2]);
gl.uniform2f(U('uRipDir'), WUX, WUY);
function scaleUniforms() {
  gl.uniform1f(U('uCell'), CELL);
  gl.uniform1f(U('uView'), VIEW_SCALE);
  gl.uniform1f(U('uRipScale'), 3.0 * VIEW_SCALE * RIPPLE_SCALE);
}
scaleUniforms();
gl.uniform1f(U('uRipAmp'), 0.4 * RIPPLE_SCALE / TKR);
gl.uniform1f(U('uHs'), 1 / TK);
gl.uniform1f(U('uBw'), 1 / TKR);

// 砂の見た目（明るさ・色味）は style.css の変数から読む。window.sandRefresh() で読み直す（色調整ツール用）
const colorProbe = document.createElement('canvas').getContext('2d');
function cssNum(cs, name, def) { const v = parseFloat(cs.getPropertyValue(name)); return isFinite(v) ? v : def; }
function cssRgb(cs, name, def) {
  const raw = cs.getPropertyValue(name).trim(); if (!raw) return def;
  colorProbe.fillStyle = '#000'; colorProbe.fillStyle = raw;
  const m = /^#([0-9a-f]{6})$/i.exec(colorProbe.fillStyle);
  return m ? [0, 2, 4].map(i => parseInt(m[1].substr(i, 2), 16) / 255) : def;
}
function lookValues() {
  const cs = getComputedStyle(docEl);
  return { alb: cssNum(cs, '--sand-light', 0.86), amb: cssNum(cs, '--sand-ambient', 0.52), sun: cssNum(cs, '--sand-sun', 0.86),
           tint: cssRgb(cs, '--sand-tint', [1, 1, 1]), shk: cssNum(cs, '--sand-shadow', 0.85) };
}
function readLook() {
  const v = lookValues();
  gl.uniform1f(U('uAlb'), v.alb);
  gl.uniform1f(U('uAmb'), v.amb);
  gl.uniform1f(U('uSun'), v.sun);
  gl.uniform1f(U('uShK'), v.shk);
  gl.uniform3f(U('uTint'), v.tint[0], v.tint[1], v.tint[2]);
}
readLook();
window.sandRefresh = () => { readLook(); needDraw = true; wake(); if (maskReady) scheduleMask(); };
gl.uniform1f(uTextOn, 0);
gl.bindVertexArray(gl.createVertexArray());

function makeTex(unit, filter, wrap) {
  const t = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  return t;
}
const ripTex = makeTex(2, gl.LINEAR, gl.REPEAT);
const textTex = makeTex(1, gl.LINEAR, gl.CLAMP_TO_EDGE);
const floorTex = makeTex(3, gl.LINEAR, gl.CLAMP_TO_EDGE);
const tex = makeTex(0, gl.NEAREST, gl.CLAMP_TO_EDGE);

let ripTile = null;                  // 風紋タイル（CPU で描くとき用）
function uploadRipples(tile) {
  ripTile = tile;
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, ripTex);
  resetUnpack(); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, RIP_N, RIP_N, 0, gl.RED, gl.UNSIGNED_BYTE, tile);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.activeTexture(gl.TEXTURE0);
}

function upload() {
  if (cx0 > cx1) return;
  const ext = Math.ceil(hMax / KD) + 2;
  const x0 = Math.max(0, cx0), y0 = Math.max(0, cy0);
  const x1 = Math.min(W - 1, cx1 + ext), y1 = Math.min(H - 1, cy1 + ext);
  clearChanged();
  computeShadow(x0, y0, x1, y1);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, W);
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0);
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, x1 - x0 + 1, y1 - y0 + 1, gl.RGB, gl.FLOAT, buf);
  resetUnpack();
  needDraw = true;
}

// ===========================================================================
// ページの文字と画像を、砂の中に描き込む（Home・About・Blog・Gallery の本文 = #sand-text）
//   1. 文字 1 つずつ・画像 1 枚ずつの「ページの中での位置」を調べておく（レイアウト）。
//      ウィンドウの大きさ・フォント・画像・中身が変わったときだけ調べ直す。
//   2. 画面と、その上下に半画面ずつ足した「帯」に、そこにある文字と画像だけを描いて、砂の中の文字の画像にする。
//      スクロールしても帯の中なら、読む位置をずらすだけ（描き直さない）。帯の外に出たら描き直す。
//   DOM の文字は透明にしておくので、リンクはそのまま押せる。
//   横にスクロールできるもの（コード・表）は砂に埋めず、ふつうに表示する。
// ===========================================================================
let tc = document.createElement('canvas');
let hovered = null, photoBlocked = false, maskQueued = false, maskReady = false;
let layout = null, layoutDirty = true, band = null;
const NO_BURY = 'script, noscript, style, pre, .table-wrap, [data-no-bury]';   // 砂に埋めず、ふつうに表示するもの
const BORDERS = [['.prose blockquote', 'left'], ['.gallery-tabs button[aria-selected="true"]', 'bottom']];   // 線として砂に描く枠

function scheduleMask(relayout) {
  if (relayout !== false) layoutDirty = true;
  if (!textRoot || !W || maskQueued) return;
  maskQueued = true;
  requestAnimationFrame(() => { maskQueued = false; drawMask(); });
}

function imageRect(img) {   // object-fit: contain と object-position を考慮した、実際に絵がある範囲
  const r = img.getBoundingClientRect(), nw = img.naturalWidth, nh = img.naturalHeight;
  const s = Math.min(r.width / nw, r.height / nh), w = nw * s, hh = nh * s;
  const pos = (getComputedStyle(img).objectPosition || '50% 50%').split(' ').map(v => v.endsWith('%') ? parseFloat(v) / 100 : 0.5);
  return { x: r.left + (r.width - w) * pos[0], y: r.top + (r.height - hh) * (pos[1] === undefined ? 0.5 : pos[1]), w, h: hh };
}

// 1. レイアウト（ページの中での位置）を調べる
function buildLayout() {
  const sx = window.scrollX, sy = window.scrollY;
  const imgs = [], glyphs = [], lines = [];
  for (const img of textRoot.querySelectorAll('img')) {
    if (img.closest(NO_BURY)) continue;
    let other = false;                          // ほかのサイトの画像（リンク集のバナーなど）は砂に描けないので、ふつうに表示する
    try { const u = new URL(img.currentSrc || img.src, location.href); other = u.protocol !== 'data:' && u.protocol !== 'blob:' && u.origin !== location.origin; } catch (_) {}
    if (other) { img.classList.add('sand-dom'); continue; }
    const r = img.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    imgs.push({ img, top: r.top + sy, bottom: r.bottom + sy });
  }
  const walker = document.createTreeWalker(textRoot, NodeFilter.SHOW_TEXT);
  const range = document.createRange(), meas = document.createElement('canvas').getContext('2d');
  const fontCache = new Map();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const s = node.nodeValue, el = node.parentElement;
    if (!s.trim() || !el || el.closest(NO_BURY)) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    let asc = fontCache.get(font);
    if (asc === undefined) { meas.font = font; asc = meas.measureText('あ').fontBoundingBoxAscent || 0; fontCache.set(font, asc); }
    const color = cs.getPropertyValue('--mask-color').trim() || cs.getPropertyValue('--ink').trim() || INK;   // 文字の種類（large / medium / small）の色
    const link = el.closest('a'), size = parseFloat(cs.fontSize);
    const deco = /underline/.test(cs.textDecorationLine);
    for (let i = 0; i < s.length;) {
      const n = s.codePointAt(i) > 0xffff ? 2 : 1, ch = s.substr(i, n);
      if (ch.trim()) {
        range.setStart(node, i); range.setEnd(node, i + n);
        const r = range.getBoundingClientRect();
        if (r.width > 0) glyphs.push({ ch, x: r.left + sx, top: r.top + sy, bottom: r.bottom + sy, w: r.width, h: r.height, font, size, asc, color, link, deco });
      }
      i += n;
    }
  }
  for (const [sel, side] of BORDERS) for (const el of textRoot.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    lines.push(side === 'left' ? { x: r.left + sx, top: r.top + sy, w: 2, h: r.height } : { x: r.left + sx, top: r.bottom + sy - 1, w: r.width, h: 1 });
  }
  layout = { imgs, glyphs, lines };
}

function drawImg(x, img, dx, dy, dpr) {     // object-fit（contain / cover）どおりに描く
  const r = img.getBoundingClientRect(), nw = img.naturalWidth, nh = img.naturalHeight;
  const cs = getComputedStyle(img), fit = cs.objectFit;
  const pos = (cs.objectPosition || '50% 50%').split(' ').map(v => v.endsWith('%') ? parseFloat(v) / 100 : 0.5);
  const px = pos[0], py = pos[1] === undefined ? 0.5 : pos[1];
  if (fit === 'cover') {
    const s = Math.max(r.width / nw, r.height / nh), sw = r.width / s, sh = r.height / s;
    x.drawImage(img, (nw - sw) * px, (nh - sh) * py, sw, sh, (r.left + dx) * dpr, (r.top + dy) * dpr, r.width * dpr, r.height * dpr);
  } else if (fit === 'contain') {
    const q = imageRect(img);
    x.drawImage(img, (q.x + dx) * dpr, (q.y + dy) * dpr, q.w * dpr, q.h * dpr);
  } else {
    x.drawImage(img, (r.left + dx) * dpr, (r.top + dy) * dpr, r.width * dpr, r.height * dpr);
  }
}

// 2. 帯に描いて、砂の中の文字の画像にする
function drawMask() {
  if (!textRoot || !W) return;
  if (layoutDirty || !layout) { buildLayout(); layoutDirty = false; }
  const dpr = cv.width / cssW, vh = cssH, sy = window.scrollY, sx = window.scrollX;
  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  let margin = Math.round(vh * 0.5);
  if ((vh + 2 * margin) * dpr > maxTex) margin = Math.max(0, Math.floor((maxTex / dpr - vh) / 2));
  const top = sy - margin, bh = vh + 2 * margin;
  band = { top, h: bh, dpr };
  tc.width = cv.width; tc.height = Math.max(1, Math.round(bh * dpr));
  let x = tc.getContext('2d');
  x.clearRect(0, 0, tc.width, tc.height);
  const dy = sy - top;                       // 画面の座標 → 帯の座標

  // 画像（別のオリジン扱いで読めないとき＝file:// で開いたときなどは、画像だけ普通に表示する）
  for (const it of layout.imgs) {
    if (it.bottom < top || it.top > top + bh) continue;
    const img = it.img;
    if (photoBlocked || !img.complete || !img.naturalWidth) continue;
    try {
      x.imageSmoothingQuality = 'high';
      drawImg(x, img, 0, dy, dpr);
      x.getImageData(0, 0, 1, 1);
    } catch (_) {
      photoBlocked = true;                        // 一度汚れた canvas は元に戻らないので作り直す
      docEl.classList.add('sand-photo-dom');
      tc = document.createElement('canvas');
      tc.width = cv.width; tc.height = Math.max(1, Math.round(bh * dpr));
      x = tc.getContext('2d');
    }
  }

  // 文字
  let font = '';
  for (const g of layout.glyphs) {
    if (g.bottom < top || g.top > top + bh) continue;
    const f = g.font.replace(` ${g.size}px `, ` ${g.size * dpr}px `);
    if (f !== font) { x.font = font = f; x.textBaseline = g.asc ? 'alphabetic' : 'middle'; }
    x.fillStyle = g.color;
    const gx = (g.x - sx) * dpr, gt = (g.top - top) * dpr;
    x.fillText(g.ch, gx, g.asc ? gt + g.asc * dpr : gt + g.h / 2 * dpr);
    if (g.deco || (g.link && g.link === hovered)) x.fillRect(gx, (g.bottom - top + 1) * dpr, g.w * dpr, Math.max(1, dpr * 1.2));   // 下線（マウスを乗せたリンクも）
  }
  // 線として描く枠（引用の左の線・選んでいるタブの下線）
  x.fillStyle = (getComputedStyle(docEl).getPropertyValue('--ink').trim()) || INK;
  for (const l of layout.lines) {
    if (l.top + l.h < top || l.top > top + bh) continue;
    x.fillRect((l.x - sx) * dpr, (l.top - top) * dpr, Math.max(1, l.w * dpr), Math.max(1, l.h * dpr));
  }

  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, textTex);
  resetUnpack(); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1f(uTextH, tc.height);
  gl.uniform1f(uTextOff, dy * dpr);
  tc.width = tc.height = 1;
  gl.uniform1f(uTextOn, 1);
  if (!maskReady) { maskReady = true; docEl.classList.add('sand-text-on'); }
  needDraw = true; wake();
}

// スクロール：帯の中なら読む位置をずらすだけ。帯の外に出たら描き直す
function onScroll() {
  if (!maskReady || !band) return;
  const sy = window.scrollY;
  if (sy < band.top || sy + cssH > band.top + band.h) { scheduleMask(false); return; }
  gl.uniform1f(uTextOff, (sy - band.top) * band.dpr);
  needDraw = true; wake();
}

if (textRoot) {
  for (const a of textRoot.querySelectorAll('a, img')) a.draggable = false;   // なぞったときに画像やリンクを引きずらない（砂を掘る）
  textRoot.addEventListener('pointerover', e => {            // マウスを乗せたリンクに下線
    const a = e.target.closest && e.target.closest('a');
    if (a !== hovered) { hovered = a && textRoot.contains(a) ? a : null; scheduleMask(false); }
  });
  textRoot.addEventListener('pointerleave', () => { if (hovered) { hovered = null; scheduleMask(false); } });
  textRoot.addEventListener('focusin', e => { const a = e.target.closest && e.target.closest('a'); if (a) { hovered = a; scheduleMask(false); } });
  textRoot.addEventListener('focusout', () => { if (hovered) { hovered = null; scheduleMask(false); } });
  textRoot.addEventListener('load', e => { if (e.target.tagName === 'IMG') scheduleMask(); }, true);   // 画像が読み込まれたら
  window.addEventListener('scroll', onScroll, { passive: true });
  if (window.ResizeObserver) new ResizeObserver(() => scheduleMask()).observe(textRoot);       // 中身の大きさが変わったら
  if (window.MutationObserver) new MutationObserver(() => scheduleMask())                      // 中身が増えた・タブを切り替えた
    .observe(textRoot, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-selected', 'hidden', 'src'] });
}

// ===========================================================================
// Home: 砂の底に埋まった入口（「砂場へ」「萌の記録」など。<a class="sunaba-entrance"> をいくつでも置ける）
//   画像や文字・ほかの入口に重ならない場所にランダムに置き、砂の底面（ZF）に描く。
//   文字が少しでも見えるまで掘られたときだけ、リンクを押せるようにする（また埋まったら押せなくなる）。
//   ウィンドウの大きさが変わったら、変え終わってから少し待って別の場所に置き直す。
// ===========================================================================
const entrances = textRoot ? Array.from(document.querySelectorAll('a.sunaba-entrance')) : [];
const entrance = entrances.length > 0;
let entCells = null;                            // [{el, cells, open}]（入口ごとの、文字が描かれているセル）
const ZF = () => 0.8 / TKR;                     // 底面の文字の高さ（砂の底のすぐ上）
function rectsToAvoid() {
  const out = [];
  for (const el of document.querySelectorAll('.site-header, .site-footer, #sand-text .home-body > *')) {
    const r = el.getBoundingClientRect(); if (r.width && r.height) out.push(r);
  }
  const img = textRoot.querySelector('img');
  if (img && img.complete && img.naturalWidth) { const r = imageRect(img); out.push({ left: r.x, top: r.y, right: r.x + r.w, bottom: r.y + r.h }); }
  else { const f = textRoot.querySelector('figure'); if (f) out.push(f.getBoundingClientRect()); }
  return out;
}
function minTerrain(x0, y0, x1, y1) {          // その範囲の、もともとの砂の高さのいちばん低い所
  let lo = Infinity;
  const cx0 = Math.max(0, Math.floor(x0 / CELL)), cx1 = Math.min(W - 1, Math.ceil(x1 / CELL));
  const cy0 = Math.max(0, Math.floor(y0 / CELL)), cy1 = Math.min(H - 1, Math.ceil(y1 / CELL));
  for (let y = cy0; y <= cy1; y++) for (let x = cx0; x <= cx1; x++) { const v = t0[y * W + x]; if (v < lo) lo = v; }
  return lo;
}
function placeEntrance() {
  if (!entrance || !W) return;
  const vw = cssW, vh = cssH, pad = 16, edge = 12, gap = 24, avoid = rectsToAvoid(), placed = [];
  for (const el of entrances) {
    el.style.left = '0px'; el.style.top = '0px';
    const b = el.getBoundingClientRect(), ew = b.width, eh = b.height + 6;
    const overlap = (list, x, y) => {
      let a = 0;
      for (const r of list) {
        const w = Math.min(x + ew + pad, r.right) - Math.max(x - pad, r.left), hh = Math.min(y + eh + pad, r.bottom) - Math.max(y - pad, r.top);
        if (w > 0 && hh > 0) a += w * hh;
      }
      return a;
    };
    // 重なりにくさの順番：ほかの入口と重ならない ＞ 文字・画像と重ならない ＞ 砂が厚い所
    let best = null, bestScore = Infinity;
    for (let k = 0; k < 1200; k++) {
      const x = edge + Math.random() * Math.max(0, vw - ew - 2 * edge), y = edge + Math.random() * Math.max(0, vh - eh - 2 * edge);
      let score = overlap(placed, x, y) * 1e12 + overlap(avoid, x, y) * 1e6;
      const lo = minTerrain(x, y, x + ew, y + eh);
      if (lo < ZT) score += 1e5 + (ZT - lo) * 100;   // 砂が薄い所（少し掘っただけで見えてしまう所）は避ける
      if (score < bestScore) { bestScore = score; best = [x, y]; if (score === 0) break; }
    }
    el.style.left = Math.round(best[0]) + 'px'; el.style.top = Math.round(best[1]) + 'px';
    el.classList.add('placed');
    placed.push({ left: best[0] - gap, top: best[1] - gap, right: best[0] + ew + gap, bottom: best[1] + eh + gap });   // 次の入口は、ここにも重ねない
  }
  drawEntrance();
}
function drawEntrance() {
  const dpr = cv.width / cssW, fc = document.createElement('canvas');
  fc.width = cv.width; fc.height = cv.height;
  const x = fc.getContext('2d'), range = document.createRange();
  entCells = [];
  for (const el of entrances) {
    const cs = getComputedStyle(el);
    x.font = `${cs.fontStyle} ${cs.fontWeight} ${parseFloat(cs.fontSize) * dpr}px ${cs.fontFamily}`;
    const asc = x.measureText('あ').fontBoundingBoxAscent;
    x.textBaseline = asc ? 'alphabetic' : 'middle';
    x.fillStyle = cs.getPropertyValue('--ink').trim() || INK;
    const node = el.firstChild, s = node.nodeValue;
    let L = Infinity, R = -Infinity, B = -Infinity, T = Infinity;
    for (let i = 0; i < s.length; i++) {
      if (!s[i].trim()) continue;
      range.setStart(node, i); range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      x.fillText(s[i], r.left * dpr, asc ? r.top * dpr + asc : (r.top + r.height / 2) * dpr);
      L = Math.min(L, r.left); R = Math.max(R, r.right); T = Math.min(T, r.top); B = Math.max(B, r.bottom);
    }
    x.fillRect(L * dpr, (B + 1) * dpr, (R - L) * dpr, Math.max(1, dpr * 1.2));   // 下線
    // 文字が描かれているセル（見えているかどうかを調べる場所）。ほかの入口の文字は、まだ描いていないか離れているので混ざらない
    const px0 = Math.max(0, Math.floor(L * dpr)), py0 = Math.max(0, Math.floor(T * dpr));
    const pw = Math.max(1, Math.min(fc.width - px0, Math.ceil((R - L + 2) * dpr))), ph = Math.max(1, Math.min(fc.height - py0, Math.ceil((B - T + 4) * dpr)));
    const data = x.getImageData(px0, py0, pw, ph).data, cells = new Set();
    for (let yy = 0; yy < ph; yy += 1) for (let xx = 0; xx < pw; xx += 1) {
      if (data[(yy * pw + xx) * 4 + 3] < 100) continue;
      const cx = Math.round((px0 + xx) / dpr / CELL - 0.5), cy = Math.round((py0 + yy) / dpr / CELL - 0.5);
      if (cx >= 0 && cy >= 0 && cx < W && cy < H) cells.add(cy * W + cx);
    }
    entCells.push({ el, cells: Int32Array.from(cells), open: true });
  }
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, floorTex);
  resetUnpack(); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fc);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1f(U('uZf'), ZF()); gl.uniform1f(U('uFloorOn'), 1);
  for (const e of entCells) setEntrance(e, false);
  needDraw = true; wake();
}
function setEntrance(e, open) {
  if (open === e.open) return;
  e.open = open;
  e.el.classList.toggle('open', open);
  e.el.tabIndex = open ? 0 : -1;
  if (open) e.el.removeAttribute('aria-hidden'); else e.el.setAttribute('aria-hidden', 'true');
}
function checkEntrance() {                      // 文字が少しでも見えていたら押せるようにする
  if (!entCells) return;
  const lim = ZF() + 0.35 / TKR;
  for (const e of entCells) {
    let open = false;
    for (let k = 0; k < e.cells.length; k++) if (h[e.cells[k]] < lim) { open = true; break; }
    setEntrance(e, open);
  }
}
if (entrance) {
  let et = 0;
  window.addEventListener('resize', () => {
    clearTimeout(et); if (entCells) for (const e of entCells) setEntrance(e, false);
    et = setTimeout(() => enqueue(placeEntrance), 600);
  });
}

// ===========================================================================
// 画面サイズ
// ===========================================================================
let cssW = 0, cssH = 0, needDraw = true;
function applySize(w, hh) {
  cssW = w; cssH = hh;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  cv.style.width = w + 'px'; cv.style.height = hh + 'px';
  cv.width = Math.round(w * dpr); cv.height = Math.round(hh * dpr);
  gl.viewport(0, 0, cv.width, cv.height);
  gl.uniform2f(uGrid, W, H);
  gl.uniform2f(uRes, cv.width, cv.height);
  gl.uniform1f(uScale, w / CELL / cv.width);
  gl.uniform1f(uDpr, cv.width / w);
  needDraw = true; wake();
  if (textRoot && maskReady) scheduleMask();   // ウィンドウの大きさが変わった：位置を調べ直す
}
async function resize(keep) {
  if (SHARED) {                           // 画面全体に、広い砂場の一部を映す
    if (!sharedSeeded) return;
    if (W !== SW || H !== SH) { await alloc(SW, SH, false); sharedInit(); }
    applySize(window.innerWidth, window.innerHeight);
    setView(viewX, viewY);
    return;
  }
  const w = window.innerWidth;
  let hh = window.innerHeight;
  if (w === cssW && hh < cssH) hh = cssH;     // スマホのアドレスバーの伸び縮みでは作り直さない
  const nW = Math.ceil(w / CELL) + 1, nH = Math.ceil(hh / CELL) + 1;
  if (nW !== W || nH !== H) await alloc(nW, nH, keep);
  applySize(w, hh);
}
let queue = Promise.resolve();
const enqueue = fn => { queue = queue.then(fn).catch(e => console.error(e)); return queue; };

// ===========================================================================
// 入力（なぞると砂が掘れる）
// ===========================================================================
const ptrs = new Map();
function pushPt(p, e) {
  const pr = e.pointerType === 'pen' ? 0.3 + 1.2 * (e.pressure || 0.5) : 1;
  if (SHARED) { p.q.push((e.clientX + viewX) / CELL - 0.5, (e.clientY + viewY) / CELL - 0.5, pr); return; }
  p.q.push(e.clientX / CELL - 0.5, e.clientY / CELL - 0.5, pr);
}
// ページのどこでなぞっても、その下の砂を掘る（文字の上でも、スクロール中でも）
//   マウス・ペン : pointer イベント。リンクやボタンなど、押して使う物の上から始めたときは掘らない
//   タッチ       : 砂の上（canvas）なら pointer イベント。文字などの上ならスクロールを止めずに touch イベントで掘る
const NO_DIG = 'a, button, input, textarea, select, summary, label, pre, .lightbox, figure img:not(.post img, .home-photo img), [data-no-dig]';
// 指 2 本以上の操作（2 本指タップ・ピンチなど）では掘らない
//   指で掘るのは、触ってから TOUCH_HOLD ミリ秒たってから。その間に 2 本目の指が来たら取りやめる。
//   指が 2 本以上になったら、全部の指を離すまで指では掘らない（掘りかけの線もそこで終わる）
const TOUCH_HOLD = 80;
let multiTouch = false;
function cancelTouchStrokes() {
  for (const [id, p] of ptrs) if (p.touch) { if (p.hold) ptrs.delete(id); else p.up = true; }
}
function startStroke(id, e, touch) {
  if (!h) return;
  if (touch && multiTouch) return;
  const sel = window.getSelection && window.getSelection();   // 文字の選択が残っていたら消す
  if (sel && sel.rangeCount) sel.removeAllRanges();
  const old = ptrs.get(id);
  if (old) { ptrs.delete(id); ptrs.set(Symbol(), old); }   // 前の線がまだ処理されていなければ、別の名前で残す
  const p = { lx: null, ly: null, ref: 0, q: [], up: false, touch: !!touch, hold: !!touch && !SHARED };
  ptrs.set(id, p); pushPt(p, e); wake();
  if (p.hold) setTimeout(() => { if (ptrs.get(id) === p) { p.hold = false; wake(); } }, TOUCH_HOLD);
}
function moveStroke(id, e, list) {
  const p = ptrs.get(id); if (!p || p.up) return;
  if (list && list.length) for (const ev of list) pushPt(p, ev); else pushPt(p, e);
  wake();
}
const endStroke = id => { const p = ptrs.get(id); if (p) p.up = true; };
document.addEventListener('pointerdown', e => {
  const onSand = e.target === cv;
  if (SHARED) { sharedDown(e, onSand); return; }
  if (e.button > 0) return;
  if (!onSand && (e.pointerType === 'touch' || (e.target.closest && e.target.closest(NO_DIG)))) return;
  if (onSand) { e.preventDefault(); try { cv.setPointerCapture(e.pointerId); } catch (_) {} }
  startStroke(e.pointerId, e, e.pointerType === 'touch');
});
window.addEventListener('pointermove', e => moveStroke(e.pointerId, e, e.getCoalescedEvents ? e.getCoalescedEvents() : null));
window.addEventListener('pointerup', e => endStroke(e.pointerId));
window.addEventListener('pointercancel', e => endStroke(e.pointerId));
document.addEventListener('touchstart', e => {
  if (SHARED) return;
  if (e.touches.length >= 2) { multiTouch = true; cancelTouchStrokes(); return; }   // 2 本目の指：掘るのをやめる
  if (multiTouch) return;
  for (const t of e.changedTouches) {
    if (t.target === cv || (t.target.closest && t.target.closest(NO_DIG))) continue;
    startStroke('t' + t.identifier, t, true);
  }
}, { passive: true });
document.addEventListener('touchmove', e => { if (SHARED) return; for (const t of e.changedTouches) moveStroke('t' + t.identifier, t); }, { passive: true });
const touchEnd = e => { for (const t of e.changedTouches) endStroke('t' + t.identifier); if (!e.touches.length) multiTouch = false; };
document.addEventListener('touchend', touchEnd, { passive: true });
document.addEventListener('touchcancel', touchEnd, { passive: true });
cv.addEventListener('contextmenu', e => e.preventDefault());
// 埋もれた画像（Home の画像・ブログの画像）は、右クリック・長押しで保存などのメニューを出せる
//   Home の画像は枠の中の絵がある所だけ（余白の砂の上ではメニューを出さない）。
//   指を置いたところはほかの場所と同じように掘れて、長押しでメニューが出たらそこで掘るのをやめる
document.addEventListener('contextmenu', e => {
  const img = e.target;
  if (!textRoot || img.tagName !== 'IMG' || !textRoot.contains(img)) return;
  if (img.closest('.home-photo') && img.naturalWidth) {
    const r = imageRect(img);
    if (e.clientX < r.x || e.clientX > r.x + r.w || e.clientY < r.y || e.clientY > r.y + r.h) { e.preventDefault(); return; }
  }
  cancelTouchStrokes();
});

function hNear(x, y) {
  const ix = Math.min(W - 1, Math.max(0, Math.round(x))), iy = Math.min(H - 1, Math.max(0, Math.round(y)));
  return h[iy * W + ix];
}
function processInput() {
  if (DIGT) { sharedInput(); return; }
  const r = BRUSH_SIZE / CELL;
  const depthBase = r * BRUSH_DEPTH / TKR;
  const sp = Math.max(0.5, r * 0.3);
  for (const [id, p] of ptrs) {
    if (p.hold) continue;               // 指で触った直後は、2 本目の指が来ないか少し待つ
    const q = p.q;
    for (let k = 0; k < q.length; k += 3) {
      const x = q[k], y = q[k + 1], dep = depthBase * q[k + 2];
      if (p.lx === null) { p.lx = x; p.ly = y; p.ref = hNear(x, y); stamp(x, y, r, p.ref, dep, 0, 0); continue; }
      let dx = x - p.lx, dy = y - p.ly, d = Math.hypot(dx, dy);
      if (d < sp) continue;
      const ux = dx / d, uy = dy / d;
      while (d >= sp) {
        p.lx += ux * sp; p.ly += uy * sp; d -= sp;
        p.ref += (hNear(p.lx + ux * 3 * r, p.ly + uy * 3 * r) - p.ref) * 0.2;
        stamp(p.lx, p.ly, r, p.ref, dep, ux, uy);
      }
    }
    q.length = 0;
    if (p.up) ptrs.delete(id);
  }
}

// ===========================================================================
// 共有の砂場
//   砂の層の下には「底」（FLOOR）がある。ブラシで触れたところは、いったん底まで掘ったことにして、
//   まわりの砂が安息角まで崩れ落ちて穴を埋めた形を求める（狭い溝はそのぶん浅く、広い穴は底まで届く）。
//   掘った場所ごとに「最後に掘った時刻」を覚えておき、時間がたつと穴の底がゆっくり上がり、
//   同時に上からも少しずつ崩れて浅くなる（砂が戻る）。REFILL_HOURS で元の高さに戻りきる。
//   形は「どこを・いつ掘ったか」だけで決まるので、線が届く順番が違っても全員の画面で同じになる。
//   座標はセル単位を 8 倍した整数、時刻は分単位の整数で扱う（ネットワークで送る値とまったく同じ値で計算するため）。
// ===========================================================================
const FLOOR = 1;                     // 砂の底の高さ（砂の層の厚さは DEPTH_MAX + 地形の高さ）
const REFILL_HOURS = 24 * 30;        // 砂が戻る速さ：掘った跡がすっかり元に戻るまでの時間（30 日。細い溝も大きな穴も、だんだん浅くなる）
const REFILL_TICK = 2;               // 何分ごとにまとめて戻すか
const EPOCH = Date.UTC(2026, 0, 1);  // 時刻の基準（サーバーと同じにする）
const NEVER = -1e18;
const RIM_MAX_W = 24;                // 押しのけた砂の盛り上がりの、いちばん広いときの幅（セル）。ブラシが太いほど広く高く盛り上がる
const SQ2 = Math.SQRT2, SQ5 = Math.sqrt(5);
let dugT = null, fillT = null, surf0 = null, sharedReady = false, sharedSeeded = false, localSeq = 0;
let timeOffset = 0, tickMin = 0, RINF = 0;
let dx0 = Infinity, dy0 = Infinity, dx1 = -Infinity, dy1 = -Infinity;     // 計算し直す範囲
let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity;     // 一度でも掘られた範囲
let dugR = null, scR = new Float32Array(0);
let scV = new Float32Array(0), scD = new Float32Array(0), scA = new Float32Array(0), scE = new Float32Array(0), scQ = new Float32Array(0), scH = new Float32Array(0), scT = new Float32Array(0);
const api = window.sandShared = window.sandShared || {};
api.brush = api.brush || 12;                 // ブラシの半径（セル）。砂場のページの UI から変える
const nowMin = () => Math.floor((Date.now() + timeOffset - EPOCH) / 60000);
const nowSec = () => Math.floor((Date.now() + timeOffset - EPOCH) / 1000);   // 線の時刻（秒）
const curTick = () => { const n = nowMin(); return n - (((n % REFILL_TICK) + REFILL_TICK) % REFILL_TICK); };
function sharedInit() {
  dugT = new Float64Array(W * H).fill(NEVER);     // そこを最後に掘った時刻（秒）
  fillT = new Float64Array(W * H).fill(NEVER);    // そこを最後に盛り土した時刻（秒）。掘った時刻より新しければ、元の高さに戻っている
  dugR = new Float32Array(W * H);             // そこを掘ったブラシの半径（盛り上がりの大きさに使う）
  surf0 = new Float32Array(W * H);
  let top = 0;
  for (let i = 0; i < W * H; i++) { const v = DEPTH_MAX + t0[i]; surf0[i] = v; if (v > top) top = v; }
  RINF = Math.ceil((top - FLOOR) / TALUS) + RIM_MAX_W + 2;     // 掘った場所が形に影響する距離
  tickMin = curTick();
  resetSurface();
}
function resetSurface() {
  hMax = 0;
  for (let i = 0; i < W * H; i++) { h[i] = surf0[i]; m[i] = m0[i]; if (h[i] > hMax) hMax = h[i]; }
  gx0 = gy0 = Infinity; gx1 = gy1 = -Infinity; dx0 = dy0 = Infinity; dx1 = dy1 = -Infinity;
  markChanged(0, 0, W - 1, H - 1); needDraw = true; wake();
}
function markDirty(x0, y0, x1, y1) {
  if (x0 < dx0) dx0 = x0; if (y0 < dy0) dy0 = y0; if (x1 > dx1) dx1 = x1; if (y1 > dy1) dy1 = y1;
  if (x0 < gx0) gx0 = x0; if (y0 < gy0) gy0 = y0; if (x1 > gx1) gx1 = x1; if (y1 > gy1) gy1 = y1;
}
// 掘った跡の残り具合 1（掘ったばかり）→ 0（元に戻った）。あとから盛り土されていたら 0
function freshAt(i) {
  const t = dugT[i];
  if (t <= NEVER || t <= fillT[i]) return 0;
  const q = 1 - Math.max(0, tickMin * 60 - t) / (REFILL_HOURS * 3600);
  return q > 0 ? q : 0;
}
// 盛り土したばかりの所（風紋がまだない）1 → 0
function filledAt(i) {
  const t = fillT[i];
  if (t <= NEVER || t < dugT[i]) return 0;
  const q = 1 - Math.max(0, tickMin * 60 - t) / (REFILL_HOURS * 3600);
  return q > 0 ? q : 0;
}
// 範囲 (x0..x1, y0..y1) の砂の形を求め直す
//   安息角で崩れた形 = 「まわりの砂の高さ − 傾き × 距離」の最大（5×5 の距離変換で、ほぼ円く求める）
function recompute(x0, y0, x1, y1) {
  const wx0 = Math.max(0, x0 - RINF), wy0 = Math.max(0, y0 - RINF), wx1 = Math.min(W - 1, x1 + RINF), wy1 = Math.min(H - 1, y1 + RINF);   // 書き換える範囲
  const cx0 = Math.max(0, wx0 - RINF - 3), cy0 = Math.max(0, wy0 - RINF - 3), cx1 = Math.min(W - 1, wx1 + RINF + 3), cy1 = Math.min(H - 1, wy1 + RINF + 3);   // 計算に使う範囲
  const cw = cx1 - cx0 + 1, ch = cy1 - cy0 + 1, n = cw * ch;
  if (scV.length < n) { scV = new Float32Array(n); scD = new Float32Array(n); scA = new Float32Array(n); scE = new Float32Array(n); scQ = new Float32Array(n); scH = new Float32Array(n); scT = new Float32Array(n); scR = new Float32Array(n); }
  const V = scV, D = scD, A = scA, Q = scQ, R = scR, S = TALUS;
  for (let y = 0; y < ch; y++) for (let x = 0, j = y * cw, i = (y + cy0) * W + cx0; x < cw; x++, j++, i++) {
    const q = freshAt(i), s0 = surf0[i];
    const f = s0 - (s0 - FLOOR) * q;          // 穴の底：時間とともに上がってくる
    V[j] = f; Q[j] = q;
    if (q > 0) { D[j] = 0; A[j] = (s0 - f) * q; R[j] = dugR[i] * q; } else { D[j] = 1e9; A[j] = 0; R[j] = 0; }
  }
  // 近いマス（距離 1, √2, √5）から伝える。行きは左上から、帰りは右下から
  const OX = [-1, -1, 1, -2, 2, -1, 1], OY = [0, -1, -1, -1, -1, -2, -2], OW = [1, SQ2, SQ2, SQ5, SQ5, SQ5, SQ5];
  for (let pass = 0; pass < 2; pass++) {
    const sg = pass ? -1 : 1;
    for (let yy = 0; yy < ch; yy++) {
      const y = pass ? ch - 1 - yy : yy;
      for (let xx = 0; xx < cw; xx++) {
        const x = pass ? cw - 1 - xx : xx, j = y * cw + x;
        let v = V[j], d = D[j], a = A[j], rr = R[j];
        for (let k = 0; k < 7; k++) {
          const nx = x + sg * OX[k], ny = y + sg * OY[k];
          if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
          const q = ny * cw + nx, w = OW[k];
          const vv = V[q] - S * w; if (vv > v) v = vv;
          const dd = D[q] + w;
          if (dd < d || (dd === d && (A[q] > a || (A[q] === a && R[q] > rr)))) { d = dd; a = A[q]; rr = R[q]; }
        }
        V[j] = v; D[j] = d; A[j] = a; R[j] = rr;
      }
    }
  }
  // 掘った跡の面を少しだけぼかす（距離の近似でできる細かい筋を消す）
  //   E  : 掘れた深さ（ふちの盛り上がりはマイナス）。掘っていない所は 0 なので、ぼかしても地形は変わらない
  //   Hd : 掘った後の面の高さ（盛り上がり込み）。穴の中はこちらを使う（元の地形の細かい凹凸が穴の底に透けて見えないように）
  const E = scE, Hd = scH, T = scT;
  for (let y = 0; y < ch; y++) for (let x = 0, j = y * cw, i = (y + cy0) * W + cx0; x < cw; x++, j++, i++) {
    const s0 = surf0[i];
    // 押しのけた砂の盛り上がり：ブラシが太いほど広く高い（傾きは安息角より緩く）。穴のふちのすぐ外で高く、外へなだらかに
    let rim = 0;
    const filled = fillT[i] > NEVER && fillT[i] >= dugT[i];   // 盛り土した所には、押しのけた砂の盛り上がりを作らない（平らにならす）
    if (D[j] > 0 && A[j] > 0 && !filled) {
      const rw = Math.min(RIM_MAX_W, 2 + 0.8 * R[j]);
      if (D[j] < rw) {
        const rh = Math.min(0.48 * A[j], 0.45 * S * rw);
        const t = D[j] / rw;
        rim = Math.min(rh * (1 - t) * (1 - t) * (1 + 2 * t), 0.8 * S * Math.max(0, D[j] - 1));   // 穴のふちからは壁より緩い傾きで上がり、外側の端はなめらかに 0 へ
      }
    }
    const q = Q[j], vv = V[j] < s0 ? V[j] : s0;
    E[j] = (s0 - vv) * q - rim;
    Hd[j] = s0 - E[j];                       // 掘った後の面（盛り上がりも、戻り具合も含めた形）
  }
  const K = [1, 4, 6, 4, 1];
  const blur = (src, tmp) => {               // 5×5 のぼかし（結果は src に戻す）
    for (let y = 0; y < ch; y++) for (let x = 0, j = y * cw; x < cw; x++, j++) {
      let a = 0, ws = 0;
      for (let k = -2; k <= 2; k++) { const xx = x + k; if (xx < 0 || xx >= cw) continue; a += K[k + 2] * src[j + k]; ws += K[k + 2]; }
      tmp[j] = a / ws;
    }
    for (let y = 0; y < ch; y++) for (let x = 0, j = y * cw; x < cw; x++, j++) {
      let a = 0, ws = 0;
      for (let k = -2; k <= 2; k++) { const yy = y + k; if (yy < 0 || yy >= ch) continue; a += K[k + 2] * tmp[j + k * cw]; ws += K[k + 2]; }
      src[j] = a / ws;
    }
  };
  blur(E, T); blur(Hd, T);
  for (let y = wy0; y <= wy1; y++) for (let x = wx0, i = y * W + wx0, j = (y - cy0) * cw + (wx0 - cx0); x <= wx1; x++, i++, j++) {
    const s0 = surf0[i], e = E[j];
    let v = s0 - e;                                         // 掘っていない所・浅い所：元の地形 − 掘れた深さ
    if (e > 0) {                                            // 掘った所：穴の中は、ぼかした面に寄せる
      v += (Hd[j] - v) * smooth(0.3, 3, e);                 // 戻るにつれて、元の地形の模様もだんだん戻ってくる
    }
    v = Math.max(FLOOR, v);
    h[i] = v; if (v > hMax) hMax = v;
    m[i] = m0[i] * (1 - smooth(0, 1.2, e > 0 ? e : -2 * e)) * (1 - filledAt(i));   // 盛り土した所は風紋が消え、ゆっくり戻る
  }
  markChanged(wx0, wy0, wx1, wy1);
  needDraw = true;
}
function sharedFlush() {
  if (dx0 > dx1 || !dugT) return;
  const x0 = dx0, y0 = dy0, x1 = dx1, y1 = dy1;
  dx0 = dy0 = Infinity; dx1 = dy1 = -Infinity;
  recompute(x0, y0, x1, y1);
}
// 時間がたったら、掘った跡ぜんぶを少しだけ埋め戻す
function checkTick() {
  if (!dugT) return;
  const t = curTick();
  if (t === tickMin) return;
  tickMin = t;
  if (gx0 <= gx1) { dx0 = gx0; dy0 = gy0; dx1 = gx1; dy1 = gy1; wake(); }
}
if (SHARED && !RENDER) setInterval(checkTick, 15000);   // 描画専用ページでは時間を止める（描き終わった時点の見た目のまま）
// 半径 r8/8 のブラシで (ax,ay)→(bx,by) をなぞる（座標は 8 倍の整数、T は時刻（秒）、kind 0: 掘る 1: 盛り土）
//   どちらも「そのマスで最後に掘った時刻・最後に盛り土した時刻」を新しいほうに更新するだけ（順番によらず同じ結果になる）
function carveSeg(r8, ax8, ay8, bx8, by8, T, kind) {
  if (!dugT) return;
  const r = r8 / 8, ax = ax8 / 8, ay = ay8 / 8, bx = bx8 / 8, by = by8 / 8, r2 = r * r;
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - r)), x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + r));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by) - r)), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by) + r));
  if (x0 > x1 || y0 > y1) return;
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let hit = false;
  for (let y = y0; y <= y1; y++) for (let x = x0, i = y * W + x0; x <= x1; x++, i++) {
    let t = L2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = x - (ax + t * dx), ey = y - (ay + t * dy);
    if (ex * ex + ey * ey > r2) continue;
    if (kind === 1) { if (T > fillT[i]) { fillT[i] = T; hit = true; } }
    else if (T > dugT[i] || (T === dugT[i] && r > dugR[i])) { dugT[i] = T; dugR[i] = r; hit = true; }   // 新しいほう（同時なら太いほう）
  }
  if (hit) { markDirty(x0, y0, x1, y1); wake(); }
}
// 自分の線：点を 8 倍の整数にしてから掘り、同じ値をサーバーへ送る（api.onLocal）
function sharedInput() {
  const send = api.onLocal || (() => {});
  for (const [id, p] of ptrs) {
    if (p.hold) continue;               // 指で触った直後は、2 本目の指が来ないか少し待つ
    const q = p.q;
    for (let k = 0; k < q.length; k += 3) {
      const x8 = Math.round(q[k] * 8), y8 = Math.round(q[k + 1] * 8);
      if (p.lx === null) {
        p.s = ++localSeq; p.r8 = Math.max(8, Math.min(240, Math.round(api.brush * 8))); p.T = nowSec(); p.k = api.mode === 'fill' ? 1 : 0;
        p.lx = x8; p.ly = y8;
        carveSeg(p.r8, x8, y8, x8, y8, p.T, p.k);
        send({ t: 'b', s: p.s, r: p.r8, Ts: p.T, k: p.k, p: [x8, y8] });
        continue;
      }
      const dd = Math.hypot(x8 - p.lx, y8 - p.ly);
      if (dd < Math.max(2, p.r8 * 0.08)) continue;            // 細かすぎる点は送らない
      carveSeg(p.r8, p.lx, p.ly, x8, y8, p.T, p.k);
      p.lx = x8; p.ly = y8;
      send({ t: 'p', s: p.s, p: [x8, y8] });
    }
    q.length = 0;
    if (p.up) { if (p.s) send({ t: 'e', s: p.s }); ptrs.delete(id); }
  }
}
// ほかの人の線・保存されている線を掘る（sunaba.js から呼ぶ）
api.carve = (r8, pts, T, kind, cont) => {    // pts: [x,y,x,y,...] を順につないでなぞる（T: 時刻（秒）、kind 0: 掘る 1: 盛り土、cont: 線の続きなので始点の丸は省く）
  if (pts.length < 2) return;
  if (!cont) carveSeg(r8, pts[0], pts[1], pts[0], pts[1], T, kind);
  for (let i = 2; i < pts.length; i += 2) carveSeg(r8, pts[i - 2], pts[i - 1], pts[i], pts[i + 1], T, kind);
};
api.mode = api.mode || 'dig';                 // 'dig'（掘る）か 'fill'（盛り土）。砂場のページの UI から変える
api.flatten = () => { if (!dugT) return; dugT.fill(NEVER); fillT.fill(NEVER); dugR.fill(0); resetSurface(); };
// 砂絵メーカー：砂を作り直したら、掘った跡（どこを・いつ掘ったか）を新しい砂に掘り直す（maker.keepDigs が false なら消す）
//   時間は止めておく（掘った跡は戻らない）
function makerDigs() {
  const old = dugT && dugT.length === W * H && maker.keepDigs !== false ? { dugT, fillT, dugR, g: [gx0, gy0, gx1, gy1] } : null;
  sharedInit();
  sharedReady = true;
  if (old) {
    dugT = old.dugT; fillT = old.fillT; dugR = old.dugR;
    [gx0, gy0, gx1, gy1] = old.g;
    if (gx0 <= gx1) { dx0 = gx0; dy0 = gy0; dx1 = gx1; dy1 = gy1; sharedFlush(); }
  }
  maker.keepDigs = true;
}
// サーバーでまとめた表（マスごとの最後に掘った時刻・半径×8・最後に埋めた時刻）を重ねる（線を 1 本ずつ掘ったのと同じ結果になる）
api.applySnapshot = (dug, fill, r8) => {
  if (!dugT || dug.length !== W * H) return false;
  const NONE = -2147483648;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i++) {
    let hit = false;
    const d = dug[i];
    if (d !== NONE) { const r = r8[i] / 8; if (d > dugT[i] || (d === dugT[i] && r > dugR[i])) { dugT[i] = d; dugR[i] = r; } hit = true; }
    const f = fill[i];
    if (f !== NONE) { if (f > fillT[i]) fillT[i] = f; hit = true; }
    if (hit) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 >= 0) { markDirty(x0, y0, x1, y1); wake(); }
  return true;
};
api.setTime = serverNow => { timeOffset = serverNow - Date.now(); checkTick(); };   // サーバーの時計に合わせる
api.nowMin = nowMin;
api.flush = () => sharedFlush();
api.heightAt = (x, y) => h ? h[Math.round(y) * W + Math.round(x)] : 0;   // 確認用（セル座標）
api.baseAt = (x, y) => surf0 ? surf0[Math.round(y) * W + Math.round(x)] : 0;   // 確認用：もともとの高さ
api.cell = () => CELL;

// ---- 見えている位置（スクロール） ------------------------------------------------
//   パソコン: ホイール・トラックパッド、スペースキーかホイールボタンを押しながらドラッグ、矢印キー
//   スマホ  : 指 2 本でドラッグ（指 1 本は描く）
let viewX = 0, viewY = 0, viewSet = false;
function setView(x, y) {
  const vw = cssW || window.innerWidth, vh = cssH || window.innerHeight;
  viewX = vw >= WORLD_W ? (WORLD_W - vw) / 2 : Math.min(WORLD_W - vw, Math.max(0, x));
  viewY = vh >= WORLD_H ? (WORLD_H - vh) / 2 : Math.min(WORLD_H - vh, Math.max(0, y));
  gl.uniform2f(uOff, viewX / CELL, viewY / CELL);
  gl.uniform2f(uOffPx, viewX, viewY);
  needDraw = true; wake();
  if (api.onView) api.onView(viewX, viewY, vw, vh, WORLD_W, WORLD_H);
}
api.scrollTo = (x, y) => setView(x, y);                 // 砂場の座標（px）を左上に
api.center = (x, y) => setView(x - (cssW || innerWidth) / 2, y - (cssH || innerHeight) / 2);
api.world = () => ({ w: WORLD_W, h: WORLD_H });
if (SHARED) {
  window.addEventListener('wheel', e => {
    if (e.ctrlKey) return;                              // ピンチ（拡大）はブラウザに任せる
    e.preventDefault();
    const k = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? innerHeight : 1;
    let dx = e.deltaX * k, dy = e.deltaY * k;
    if (e.shiftKey && !dx) { dx = dy; dy = 0; }
    setView(viewX + dx, viewY + dy);
  }, { passive: false });
  window.addEventListener('keydown', e => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.code === 'Space') { spaceDown = true; cv.style.cursor = 'grab'; e.preventDefault(); return; }
    const st = e.shiftKey ? 600 : 120;
    const d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st] }[e.key];
    if (d) { e.preventDefault(); setView(viewX + d[0], viewY + d[1]); }
  });
  window.addEventListener('keyup', e => { if (e.code === 'Space') { spaceDown = false; cv.style.cursor = ''; } });
}
let spaceDown = false, pan = null;
const touches = new Map();          // 砂に触れている指 id → 位置
function midpoint() { let x = 0, y = 0; for (const t of touches.values()) { x += t.x; y += t.y; } return [x / touches.size, y / touches.size]; }
function sharedDown(e, onSand) {
  if (!onSand || !sharedReady) return;
  e.preventDefault(); try { cv.setPointerCapture(e.pointerId); } catch (_) {}
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size >= 2) {                            // 2 本目の指：描きかけをやめてスクロールにする
      for (const id of touches.keys()) {
        const p = ptrs.get(id);
        if (p) { if (p.hold) ptrs.delete(id); else p.up = true; }
      }
      const [mx, my] = midpoint(); pan = { x: mx, y: my, vx: viewX, vy: viewY, touch: true };
      return;
    }
    startStroke(e.pointerId, e);
    const p = ptrs.get(e.pointerId);
    if (p) { p.hold = true; setTimeout(() => { p.hold = false; wake(); }, 70); }
    return;
  }
  if (e.button === 1 || (e.button === 0 && spaceDown)) {   // ホイールボタン / スペース + ドラッグ
    pan = { x: e.clientX, y: e.clientY, vx: viewX, vy: viewY, id: e.pointerId };
    cv.style.cursor = 'grabbing';
    return;
  }
  if (e.button > 0) return;
  startStroke(e.pointerId, e);
}
if (SHARED) {
  window.addEventListener('pointermove', e => {
    if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!pan) return;
    if (pan.touch) { const [mx, my] = midpoint(); setView(pan.vx - (mx - pan.x), pan.vy - (my - pan.y)); }
    else if (e.pointerId === pan.id) setView(pan.vx - (e.clientX - pan.x), pan.vy - (e.clientY - pan.y));
  });
  const up = e => {
    touches.delete(e.pointerId);
    if (pan && (pan.touch ? touches.size === 0 : e.pointerId === pan.id)) { pan = null; cv.style.cursor = spaceDown ? 'grab' : ''; }
    else if (pan && pan.touch && touches.size) { const [mx, my] = midpoint(); pan = { x: mx, y: my, vx: viewX, vy: viewY, touch: true }; }
  };
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}
// ---- CPU で描く（描画専用ページ用）---------------------------------------------
//   上のシェーダー（FS）と同じ計算を 1 画素ずつ行う。砂の底の文字・埋もれる文字は砂場にはないので省く
const pcgOut = new Uint32Array(2);
function pcg2d(x, y) {
  x = (Math.imul(x, 1664525) + 1013904223) >>> 0; y = (Math.imul(y, 1664525) + 1013904223) >>> 0;
  x = (x + Math.imul(y, 1664525)) >>> 0; y = (y + Math.imul(x, 1664525)) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0; y = (y ^ (y >>> 16)) >>> 0;
  x = (x + Math.imul(y, 1664525)) >>> 0; y = (y + Math.imul(x, 1664525)) >>> 0;
  pcgOut[0] = x ^ (x >>> 16); pcgOut[1] = y ^ (y >>> 16);
}
const INV32 = 1 / 4294967295;
function rndX(px, py) { pcg2d(Math.floor(px) | 0, Math.floor(py) | 0); return pcgOut[0] * INV32; }
function vnoiseC(px, py) {
  const ix = Math.floor(px), iy = Math.floor(py), fx = px - ix, fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = rndX(ix, iy), b = rndX(ix + 1, iy), c = rndX(ix, iy + 1), d = rndX(ix + 1, iy + 1);
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
}
const sOut = new Float64Array(3);
function sampleH(gx, gy) {               // 高さ・影・風紋の強さを、セルの間で直線補間して読む
  gx = gx < 0 ? 0 : gx > W - 1 ? W - 1 : gx; gy = gy < 0 ? 0 : gy > H - 1 ? H - 1 : gy;
  const fx = Math.floor(gx), fy = Math.floor(gy), tx = gx - fx, ty = gy - fy;
  const jx = Math.min(fx + 1, W - 1), jy = Math.min(fy + 1, H - 1);
  const a = 3 * (fy * W + fx), b = 3 * (fy * W + jx), c = 3 * (jy * W + fx), d = 3 * (jy * W + jx);
  for (let k = 0; k < 3; k++) {
    const ab = buf[a + k] + (buf[b + k] - buf[a + k]) * tx, cd = buf[c + k] + (buf[d + k] - buf[c + k]) * tx;
    sOut[k] = ab + (cd - ab) * ty;
  }
}
function heightAtG(gx, gy) { sampleH(gx, gy); return sOut[0]; }
function ripC(qx, qy) {                   // 風紋タイル（くり返し・直線補間）
  const tx = qx - 0.5, ty = qy - 0.5, x0 = Math.floor(tx), y0 = Math.floor(ty), fx = tx - x0, fy = ty - y0;
  const xa = ((x0 % RIP_N) + RIP_N) % RIP_N, ya = ((y0 % RIP_N) + RIP_N) % RIP_N, xb = (xa + 1) % RIP_N, yb = (ya + 1) % RIP_N;
  const t = ripTile;
  const a = t[ya * RIP_N + xa], b = t[ya * RIP_N + xb], c = t[yb * RIP_N + xa], d = t[yb * RIP_N + xb];
  const ab = a + (b - a) * fx, cd = c + (d - c) * fx;
  return (ab + (cd - ab) * fy) / 255 * 2 - 1;
}
const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
// 砂場の (x0, y0) から幅 w・高さ h（CSS px）を、ctx（2D キャンバス、dpr 倍の画素数）に描く
api.render = async (ctx, x0, y0, w, hh, dpr, onProgress) => {
  if (!buf || !ripTile) throw new Error('sand not started');
  if (SHARED) {
    sharedFlush();
    if (cx0 <= cx1) { const ext = Math.ceil(hMax / KD) + 2; computeShadow(Math.max(0, cx0), Math.max(0, cy0), Math.min(W - 1, cx1 + ext), Math.min(H - 1, cy1 + ext)); clearChanged(); }
  } else {                                               // 砂絵メーカー：掘った跡を反映して、いまの形で影を計算し直す（画面の更新はそのまま）
    if (MAKER) sharedFlush();
    computeShadow(0, 0, W - 1, H - 1);
  }
  const look = lookValues(), tint = look.tint;
  const PW = Math.round(w * dpr), PH = Math.round(hh * dpr);
  const scale = 1 / (CELL * dpr), offX = x0 / CELL, offY = y0 / CELL;
  const view = VIEW_SCALE, ripScale = 3 * VIEW_SCALE * RIPPLE_SCALE, ripAmp = 0.4 * RIPPLE_SCALE / TKR, Hs = 1 / TK;
  const rdx = WUX, rdy = WUY, pdx = -WUY, pdy = WUX;
  const img = ctx.createImageData(PW, PH), out = img.data;
  let tYield = performance.now();
  for (let row = 0; row < PH; row++) {
    for (let col = 0; col < PW; col++) {
      const px = col + 0.5, py = row + 0.5;
      const cpx = px / dpr + x0, cpy = py / dpr + y0;
      const gx = px * scale - 0.5 + offX, gy = py * scale - 0.5 + offY;
      sampleH(gx, gy); const ch = sOut[0], cy = sOut[1], cz = sOut[2];
      const hl = heightAtG(gx - 1.4, gy), hr = heightAtG(gx + 1.4, gy), hu = heightAtG(gx, gy - 1.4), hd = heightAtG(gx, gy + 1.4);
      let grx = (hr - hl) / 2.8, gry = (hd - hu) / 2.8;
      const lap = hl + hr + hu + hd - 4 * ch;
      const csx = cpx / view, csy = cpy / view;
      const wqx = cpx + (vnoiseC(csx * 0.004, csy * 0.004) - 0.5) * 40 * view;
      const wqy = cpy + (vnoiseC(csx * 0.004 + 17, csy * 0.004 + 17) - 0.5) * 40 * view;
      const qx = (wqx * rdx + wqy * rdy) / ripScale, qy = (wqx * pdx + wqy * pdy) / ripScale;
      const ra = ripC(qx + 0.5, qy) - ripC(qx - 0.5, qy), rb = ripC(qx, qy + 0.5) - ripC(qx, qy - 0.5);
      const rm = ripAmp * cz;
      grx += rm * (ra * rdx + rb * pdx) / ripScale * CELL; gry += rm * (ra * rdy + rb * pdy) / ripScale * CELL;
      pcg2d(Math.floor(cpx) | 0, Math.floor(cpy) | 0); const rx = pcgOut[0] * INV32, ry = pcgOut[1] * INV32;
      const r2x = rndX(cpx + 4099, cpy + 7919);
      const clump = vnoiseC(cpx * 0.35, cpy * 0.35);
      const cover = sstep(0.1 * Hs, 0.9 * Hs, ch) < r2x ? 0 : 1;
      let nx = -grx + (rx - 0.5) * 0.22 * cover, ny = -gry + (ry - 0.5) * 0.22 * cover, nz = 1;
      const nl = Math.hypot(nx, ny, nz); nx /= nl; ny /= nl; nz /= nl;
      const ndl = nx * L[0] + ny * L[1] + nz * L[2], diff = ndl > 0 ? ndl : 0;
      const shadow = 1 - look.shk * sstep(0.03 * Hs, 1 * Hs, cy);
      let alb = look.alb + 0.06 * (clump - 0.5) + 0.12 * rx * rx * rx * rx;
      if (ry > 0.975) alb += 0.08;
      alb = (look.alb - 0.08) + (alb - (look.alb - 0.08)) * cover;
      const lit = alb * (look.amb + look.sun * diff * shadow);
      const lk = 1 - Math.min(0.3, Math.max(-0.08, lap * 0.12));
      const rz = -L[2] + 2 * ndl * nz;                  // reflect(-L, n).z
      const spec = Math.pow(rz > 0 ? rz : 0, 30) * (rx >= 0.94 ? 1 : 0) * shadow * 0.15 * cover;
      const o = 4 * (row * PW + col);
      for (let k = 0; k < 3; k++) { const v = tint[k] * lit * lk + spec; out[o + k] = Math.round((v < 0 ? 0 : v > 1 ? 1 : v) * 255); }
      out[o + 3] = 255;
    }
    if (performance.now() - tYield > 100) {             // ときどき画面に返す（固まらないように）
      if (onProgress) onProgress((row + 1) / PH);
      await new Promise(r => setTimeout(r, 0)); tYield = performance.now();
    }
  }
  ctx.putImageData(img, 0, 0);
  if (onProgress) onProgress(1);
};
api.digest = () => {                // 確認用：掘った跡と砂の形の要約（全員の画面で同じになるはず）
  if (!dugT) return ''; sharedFlush(); let s1 = 0, s2 = 0;
  for (let i = 0; i < dugT.length; i++) { if (dugT[i] > NEVER) s1 += dugT[i] % 1000 * (i % 997 + 1); if (fillT[i] > NEVER) s1 += fillT[i] % 1000 * (i % 983 + 1); s2 += h[i] * (i % 991 + 1); }
  return s1.toFixed(0) + '/' + s2.toFixed(2);
};
api.start = seed => enqueue(async () => {   // サーバーから砂場の種を受け取ってから砂を作る
  setSeed(seed >>> 0); sharedSeeded = true;
  W = H = 0;
  if (!viewSet) { viewSet = true; viewX = (WORLD_W - innerWidth) / 2; viewY = (WORLD_H - innerHeight) / 2; }   // 最初は真ん中
  await resize(false);
  sharedReady = true;
  docEl.classList.add('sand-ready');
});

// ===========================================================================
// ループ（操作中・崩落中・風で埋まっている途中だけ動き、それ以外は停止）
// ===========================================================================
let running = false, last = 0, simAcc = 0;
let paused = false;                    // 砂絵メーカーの保存中は、画面の砂を動かさない（描いている途中で形が変わらないように）
function wake() { if (!running && h && !paused) { running = true; last = performance.now(); requestAnimationFrame(frame); } }
function frame(now) {
  if (paused) { running = false; return; }
  const dt = Math.min(0.05, Math.max(0, (now - last) / 1000)); last = now;
  frameNo++;
  processInput();
  if (DIGT) sharedFlush();
  if (!DIGT) relax();
  const healing = !DIGT && WIND > 0 && hx0 <= hx1;
  if (healing) {
    updateWind(dt);
    simAcc += dt;
    if (simAcc >= 1 / SIM_HZ) { heal(simAcc, WIND); simAcc = 0; }
  }
  if (entCells && cx0 <= cx1) checkEntrance();
  upload();
  if (needDraw) {
    gl.uniform1f(uZt, ZT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    needDraw = false;
  }
  if (healing || ptrs.size || ax0 <= ax1 || cx0 <= cx1) requestAnimationFrame(frame);
  else running = false;
}

// R キーで地形を作り直す（共有の砂場では使わない）
window.addEventListener('keydown', e => {
  if (!SHARED && !HMAP && (e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) {
    enqueue(async () => { useSeed(true); await alloc(W, H, false); needDraw = true; wake(); });
  }
});
let rt = 0;
window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => enqueue(() => resize(!MAKER)), 150); });   // 砂絵メーカーは枠が動くので作り直す

// ===========================================================================
// 開始
// ===========================================================================
if (SHARED) { if (api.onReady) api.onReady(); return; }
if (MAKER) {                                   // 砂絵メーカー：設定を変えたら砂を作り直す（続けて変えたときは 1 回にまとめる）
  let pending = false;
  api.makerSet = opts => {
    Object.assign(maker, opts);
    if (pending) return queue;
    pending = true;
    return enqueue(async () => { pending = false; if (W) { await alloc(W, H, false); needDraw = true; wake(); } });
  };
  api.look = () => { readLook(); needDraw = true; wake(); };
  // 保存：画面の (x, y, w, h)（CSS px）を、見えているとおり（掘った跡も）scale 倍の細かさで描く。描いている間は砂を止める
  api.makerRender = (ctx, x, y, w, hh, scale, onProgress) => enqueue(async () => {
    paused = true;
    try { await api.render(ctx, x, y, w, hh, scale, onProgress); }
    finally { paused = false; needDraw = true; wake(); }
  });
}
useSeed(false);
enqueue(async () => {
  await resize(false);
  docEl.classList.add('sand-ready');
  if (textRoot) {
    // Web フォントの読み込みを少しだけ待ってから文字を描く（間に合わなければ読み込み後に描き直す）
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 500))]);
    }
    drawMask();
    if (document.fonts) document.fonts.addEventListener && document.fonts.addEventListener('loadingdone', () => scheduleMask());
    if (entrance) {                              // 入口：画像の大きさが決まってから置く（最大 1.5 秒待つ）
      const img = textRoot.querySelector('img');
      if (img && !(img.complete && img.naturalWidth)) await Promise.race([new Promise(r => img.addEventListener('load', r, { once: true })), new Promise(r => setTimeout(r, 1500))]);
      placeEntrance();
      if (document.fonts) document.fonts.addEventListener && document.fonts.addEventListener('loadingdone', () => enqueue(drawEntrance));
    }
  }
});
})();
