/*
 * 裏砂漠の描画専用ページ（sunaba-render.html）
 *   サーバーにはつながず、GET /recent の線のログだけを使って、何も描かれていない裏砂漠に線を掘り直し、
 *   砂絵として 1 枚の画像にする（WebGL は使わず、sand.js が CPU で計算して 2D キャンバスに描く）。
 *
 * URL のパラメーター（どれも省略できる）
 *   from, to  … 使う線の範囲（描き始めた時刻）。Ts（2026-01-01 UTC からの秒）か、日時（2026-12-15T15:00:00+09:00 など）
 *   ids       … 使う線の id をカンマ区切りで（from / to と一緒に使うと、両方に当てはまる線だけ）
 *   x, y, w, h … 切り出す範囲（砂場の px。砂場は 5120×2880）。省略すると、使う線がぜんぶ入る範囲を自動で決める
 *   pad       … 自動で決めるときの余白（px、既定 160）
 *   dpr       … 1 px を何画素で描くか（1〜3、既定はこの画面と同じ。最大 2）
 *   seed      … 地形の種（ふだんはログに入っている値を使う）
 *   src       … 線のログの URL（既定は砂場のサーバーの /recent）
 *
 * 描き終わったら
 *   <html data-render="ready">、タイトルが「ready …」、下の文字が「ready …」になる（失敗したら data-render="error"）
 *   window.sandRender.png() で PNG（data URL）が取れる。「PNG を保存」のリンクからも保存できる
 */
(() => {
'use strict';
const api = window.sandShared = window.sandShared || {};
const $ = id => document.getElementById(id);
const Q = new URLSearchParams(location.search);
const EPOCH = Date.UTC(2026, 0, 1), WORLD_W = 5120, WORLD_H = 2880;
const out = $('render'), status = $('render-status'), link = $('render-download');
const doc = document.documentElement;
const info = window.sandRender = { ready: false };
const say = t => { status.textContent = t; };

// 時刻：数だけなら Ts（秒）、それ以外は日時として読む
function readTime(name) {
  const v = Q.get(name);
  if (v === null || v === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) throw new Error(`${name} が読めません: ${v}`);
  return Math.floor((ms - EPOCH) / 1000);
}
const num = (name, def) => { const v = Q.get(name); return v === null || v === '' || !Number.isFinite(Number(v)) ? def : Number(v); };

// sand.js の準備ができるのを待つ
const sandReady = new Promise(res => { if (api.start) res(); else api.onReady = res; });

async function main() {
  const src = Q.get('src') || document.body.dataset.recent;
  if (!src) throw new Error('線のログの URL がありません');
  say('線のログを読んでいます…');
  const res = await fetch(src, { cache: 'no-store' });
  if (!res.ok) throw new Error(`線のログを読めませんでした（${res.status}）`);
  const data = await res.json();

  // 使う線を選ぶ
  const from = readTime('from'), to = readTime('to');
  const ids = Q.get('ids') ? new Set(Q.get('ids').split(',').map(s => s.trim()).filter(Boolean)) : null;
  const strokes = (data.strokes || []).filter(s =>
    (from === null || s[2] >= from) && (to === null || s[2] <= to) && (!ids || ids.has(String(s[0]))));

  // 切り出す範囲（px）。座標はセル×8、1 セル 4px なので、px = 値 / 2
  let x = num('x', null), y = num('y', null), w = num('w', null), h = num('h', null);
  if (x === null || y === null || w === null || h === null) {
    const pad = num('pad', 160);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) {
      const r = s[1] / 2;
      for (let i = 4; i + 1 < s.length; i += 2) {
        const px = s[i] / 2, py = s[i + 1] / 2;
        if (px - r < x0) x0 = px - r; if (py - r < y0) y0 = py - r;
        if (px + r > x1) x1 = px + r; if (py + r > y1) y1 = py + r;
      }
    }
    if (x0 > x1) { x0 = WORLD_W / 2 - 640; y0 = WORLD_H / 2 - 360; x1 = x0 + 1280; y1 = y0 + 720; }   // 線がない：真ん中
    else { x0 -= pad; y0 -= pad; x1 += pad; y1 += pad; }
    if (x === null) x = x0; if (y === null) y = y0;
    if (w === null) w = x1 - x0; if (h === null) h = y1 - y0;
  }
  x = Math.max(0, Math.floor(x)); y = Math.max(0, Math.floor(y));
  w = Math.max(1, Math.min(WORLD_W - x, Math.ceil(w))); h = Math.max(1, Math.min(WORLD_H - y, Math.ceil(h)));
  const dpr = Math.max(1, Math.min(3, num('dpr', Math.min(window.devicePixelRatio || 1, 2))));

  // 時間は、使う線のいちばん新しい時刻（to があれば to）で止める：風で戻る前の、描き終わった時点の見た目
  const last = strokes.reduce((a, s) => Math.max(a, s[2]), -Infinity);
  const T = to !== null ? to : Number.isFinite(last) ? last : Math.floor((Date.now() - EPOCH) / 1000);
  const seed = Q.get('seed') !== null ? Number(Q.get('seed')) : data.seed;
  if (!Number.isFinite(seed)) throw new Error('地形の種（seed）がありません');

  say(`砂を作っています…（線 ${strokes.length} 本）`);
  await sandReady;
  api.setTime(EPOCH + (T + 1) * 1000);
  await api.start(seed);
  for (const s of strokes) api.carve(s[1], s.slice(4), s[2], s[3]);

  out.width = Math.round(w * dpr); out.height = Math.round(h * dpr);
  out.style.width = w + 'px'; out.style.height = h + 'px';
  const ctx = out.getContext('2d');
  await api.render(ctx, x, y, w, h, dpr, p => say(`描いています… ${Math.round(p * 100)}%`));

  Object.assign(info, { ready: true, x, y, w, h, dpr, seed, from, to, time: T, strokes: strokes.length, ids: strokes.map(s => s[0]),
                        png: () => out.toDataURL('image/png') });
  const name = `sunaba-${new Date(EPOCH + T * 1000).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}-${x}-${y}.png`;
  out.toBlob(b => { if (b) { link.href = URL.createObjectURL(b); link.download = name; link.hidden = false; } }, 'image/png');
  doc.dataset.render = 'ready';
  document.title = `ready ${document.title}`;
  say(`ready  線 ${strokes.length} 本 / 範囲 x=${x} y=${y} w=${w} h=${h} / dpr ${dpr} / 時刻 Ts=${T}`);
}

main().catch(err => {
  console.error(err);
  doc.dataset.render = 'error';
  Object.assign(info, { ready: false, error: String(err && err.message || err) });
  document.title = `error ${document.title}`;
  say(`error  ${err && err.message || err}`);
});
})();
