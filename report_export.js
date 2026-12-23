/* 包商缺失圖卡：單戶 PNG、單戶／多戶 A4 PDF。完全離線、零依賴。
   Core 是純邏輯（Node 可直接 require 測試）；其餘沿用 index.html 的 Viewer、Ov、Store、App。 */
"use strict";
(function (G) {
const SEVERE = ["嚴重", "阻工"], GOOD = ["通過", "已改善"];
const openStatuses = () => G.PI && G.PI.RecordsCore ? G.PI.RecordsCore.OPEN : ["待修", "複查中", "未通過", "待複驗"]; // 後者只在 Node 單獨測試時用
const natural = (a, b) => a.localeCompare(b, "zh-Hant", { numeric: true });

/* ---------------- Core：純邏輯 ---------------- */
const Core = {
  // 嚴重度／狀態 → 顏色；順序就是排序優先序
  TONES: { severe: "#dc2626", open: "#ea580c", good: "#16a34a", other: "#64748b" },
  tone: p => openStatuses().includes(p.status) ? (SEVERE.includes(p.severity) ? "severe" : "open") : GOOD.includes(p.status) ? "good" : "other",
  key: (floor, unit) => floor + "\0" + (unit || ""),

  // 與 Floors.order 相同的順序，另外接受沒寫 F 的 B2、B1
  floorOrder(f) {
    let m;
    if ((m = /^B(\d+)F?$/i.exec(f))) return -m[1];
    if ((m = /^(\d+)F?$/i.exec(f))) return +m[1];
    if ((m = /^R(\d*)F$/i.exec(f))) return 1000 + +m[1];
    return /^PRF$/i.test(f) ? 2000 : 5000;
  },

  /* 回傳 [{key, floor, unit, unitLabel, title, boxes, issues, stats}]。
     stats.passed 是整戶的通過筆數；只列未結案時，那些點位不在 issues 裡。 */
  groupIssuesForReport({ pins = [], history = [], boxes = [], filters = {} }) {
    const { openOnly = true, selectedKeys, mode } = filters, latest = new Map(), groups = new Map();
    for (const e of history) { const old = latest.get(e.pinId); if (!old || Date.parse(e.ts) >= Date.parse(old.ts)) latest.set(e.pinId, e); }
    for (const p of pins) {
      const unit = p.unit || "", key = Core.key(p.floor, unit);
      if (p.deleted || (mode && p.mode !== mode) || (selectedKeys && !selectedKeys.includes(key))) continue;
      if (!groups.has(key)) groups.set(key, { key, floor: p.floor, unit, unitLabel: unit || "全區", passed: 0, issues: [] });
      const g = groups.get(key), last = latest.get(p.id) || null, tone = Core.tone(p);
      if (tone === "good") g.passed++;
      if (openOnly && tone !== "severe" && tone !== "open") continue;
      const text = k => p[k] || "";
      g.issues.push({ id: p.id, floor: p.floor, unit, space: text("space"), category: text("category"), system: text("system"), faultType: text("faultType"), severity: text("severity"), status: p.status,
        note: p.note || (last && last.note) || "", code: p.code, member: text("member"), inspector: text("inspector"), updatedAt: p.updatedAt, x: p.x, y: p.y, drawingId: p.drawingId, drawingName: text("drawingName"), layout: p.layout, mode: p.mode, latest: last, tone, color: Core.TONES[tone] });
    }
    const rank = Object.keys(Core.TONES), sheet = i => JSON.stringify([i.drawingId, i.layout]);
    return [...groups.values()].filter(g => g.issues.length)
      .sort((a, b) => Core.floorOrder(a.floor) - Core.floorOrder(b.floor) || natural(a.floor, b.floor) || !a.unit - !b.unit || natural(a.unit, b.unit))
      .map(({ passed, ...g }) => {
        // 世界座標 Y 向上：y 大的在上面。不同圖面的座標不能互比，先依圖面分開
        g.issues.sort((a, b) => rank.indexOf(a.tone) - rank.indexOf(b.tone) || natural(sheet(a), sheet(b)) || b.y - a.y || a.x - b.x);
        g.issues.forEach((i, n) => { i.badgeNo = n + 1; });
        const count = t => g.issues.filter(i => i.tone === t).length, severe = count("severe");
        return { ...g, boxes: boxes.filter(b => !b.deleted && b.floor === g.floor && b.unit === g.unit),
          title: g.unit ? `${g.floor} ${g.unit} ${g.issues.every(i => i.mode === "mep") ? "水電" : ""}查驗缺失單` : `${g.floor} 全區查驗缺失單`,
          stats: { total: g.issues.length, open: severe + count("open"), severe, passed } };
      });
  },

  /* 裁切範圍 [x0,y0,x1,y1]（世界座標）：戶別框 → 點位外框 → 整張圖。
     unitBox 是 UnitUI.boxes 的一筆（bbox）或直接給陣列。框外的點位也要包進來，否則圖上會少編號。 */
  computeCropBounds({ unitBox, pins = [], drawingBounds, padRatio = 0.12 }) {
    const around = (b, ps) => ps.reduce((r, p) => [Math.min(r[0], p.x), Math.min(r[1], p.y), Math.max(r[2], p.x), Math.max(r[3], p.y)], b);
    const pad = ([x0, y0, x1, y1], k) => { const w = (x1 - x0) * k, h = (y1 - y0) * k; return [x0 - w, y0 - h, x1 + w, y1 + h]; };
    const box = unitBox && (unitBox.bbox || unitBox);
    if (box) return pad(around(box, pins), padRatio);
    if (!pins.length) return drawingBounds;
    const b = around([Infinity, Infinity, -Infinity, -Infinity], pins), d = drawingBounds || [0, 0, 0, 0];
    // 圖面單位可能是 mm、cm 或 PDF 點，最小跨度只能取整張圖的比例
    const min = Math.max(d[2] - d[0], d[3] - d[1]) * 0.22 || 1, grow = (lo, hi) => { const m = Math.max(0, min - (hi - lo)) / 2; return [lo - m, hi + m]; };
    const [x0, x1] = grow(b[0], b[2]), [y0, y1] = grow(b[1], b[3]);
    return pad([x0, y0, x1, y1], Math.max(0.25, padRatio));
  },

  // 等比例置中；與 Viewer 相同：畫布 x = wx*scale + offsetX、y = offsetY - wy*scale
  fitBoundsToRect([x0, y0, x1, y1], rectW, rectH, padPx = 0) {
    const w = Math.max(x1 - x0, 1e-6), h = Math.max(y1 - y0, 1e-6), scale = Math.min((rectW - padPx * 2) / w, (rectH - padPx * 2) / h);
    const offsetX = rectW / 2 - (x0 + w / 2) * scale, offsetY = rectH / 2 + (y0 + h / 2) * scale;
    return { scale, offsetX, offsetY, toCanvas: (x, y) => [x * scale + offsetX, offsetY - y * scale], toWorld: (x, y) => [(x - offsetX) / scale, (offsetY - y) / scale] };
  },

  // 重疊的編號互相推開並留在框內；moved 是離原始點位的距離
  layoutBadges(points, radiusPx, boxW, boxH) {
    const lo = radiusPx + 4, clamp = (v, size) => Math.max(lo, Math.min(size - lo, v)), need = radiusPx * 2 + 6;
    const out = points.map(p => ({ ...p, bx: clamp(p.tx, boxW), by: clamp(p.ty, boxH) }));
    for (let n = 0, hit = true; hit && n < 300; n++) {
      hit = false;
      for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
        const a = out[i], b = out[j]; let dx = b.bx - a.bx, dy = b.by - a.by, d = Math.hypot(dx, dy);
        if (d >= need - 0.5) continue;
        hit = true;
        if (d < 1) { const t = (i * 7 + j + n) * 2.4; dx = Math.cos(t); dy = Math.sin(t); d = 1; } // 完全重疊：給一個固定可重現的方向
        const k = (need - d) / 2 / Math.hypot(dx, dy);
        a.bx = clamp(a.bx - dx * k, boxW); a.by = clamp(a.by - dy * k, boxH); b.bx = clamp(b.bx + dx * k, boxW); b.by = clamp(b.by + dy * k, boxH);
      }
    }
    return out.map(p => ({ ...p, moved: Math.hypot(p.bx - p.tx, p.by - p.ty) }));
  },

  // 中文逐字、英數整詞換行；單一詞比整行還寬時才拆開。measure(字串) → 寬度
  wrapText(text, maxW, measure) {
    const out = [];
    for (const para of String(text).split(/\r?\n/)) {
      let line = "";
      for (const tok of para.match(/[A-Za-z0-9.,:;()/%+_-]+|\s+|[^]/gu) || [])
        for (const part of measure(tok) > maxW ? [...tok] : [tok]) {
          if (line && measure(line + part) > maxW) { out.push(line.trimEnd()); line = part.trim() ? part : ""; } else line += part;
        }
      out.push(line);
    }
    return out;
  },

  /* 分頁。items: [{pad, rows:[高度…]}]；一列不可拆，整塊放得進新的一頁就不拆塊。
     回傳每頁的片段 [{item, from, to, h}] */
  paginate(items, firstH, nextH, gap) {
    const pages = [[]]; let left = firstH;
    const page = () => pages[pages.length - 1], turn = () => { pages.push([]); left = nextH; };
    items.forEach(({ pad, rows }, item) => {
      const whole = rows.reduce((a, b) => a + b, pad);
      if (whole > left && page().length && whole <= nextH) turn();
      for (let from = 0; from < rows.length;) {
        let to = from, h = pad;
        while (to < rows.length && (h + rows[to] <= left || (to === from && !page().length))) h += rows[to++];
        if (to === from) { turn(); continue; }
        page().push({ item, from, to, h }); left -= h + gap; from = to;
        if (from < rows.length) turn();
      }
    });
    return pages;
  },

  // JPEG 直接封裝成 PDF 1.4，每頁一張、等比例置中
  buildPdfFromJpegs(pages) {
    if (!pages.length) throw new Error("沒有頁面可以輸出");
    const enc = new TextEncoder(), parts = [], offsets = []; let size = 0;
    const put = v => { const b = typeof v === "string" ? enc.encode(v) : v; parts.push(b); size += b.length; };
    const obj = (id, ...body) => { offsets[id] = size; put(`${id} 0 obj\n`); body.forEach(put); put("\nendobj\n"); };
    put("%PDF-1.4\n%"); put(new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // 高位元組讓傳輸工具認得是二進位檔
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    obj(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(" ")}] >>`);
    pages.forEach(({ jpegBytes, widthPx, heightPx, pageWidthPt = 595.28, pageHeightPt = 841.89 }, i) => {
      const id = 3 + i * 3, k = Math.min(pageWidthPt / widthPx, pageHeightPt / heightPx), w = widthPx * k, h = heightPx * k;
      const draw = `q ${w.toFixed(3)} 0 0 ${h.toFixed(3)} ${((pageWidthPt - w) / 2).toFixed(3)} ${((pageHeightPt - h) / 2).toFixed(3)} cm /Im0 Do Q`;
      obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidthPt} ${pageHeightPt}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
      obj(id + 1, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
      obj(id + 2, `<< /Type /XObject /Subtype /Image /Width ${widthPx} /Height ${heightPx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`, jpegBytes, "\nendstream");
    });
    const xref = size;
    put(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(o => String(o).padStart(10, "0") + " 00000 n \n").join("")}`);
    put(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const out = new Uint8Array(size); let at = 0; for (const b of parts) { out.set(b, at); at += b.length; }
    return out;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = Core;
if (typeof document === "undefined") return;

/* ---------------- 畫布小工具 ---------------- */
const PI = G.PI, { App, Viewer, Ov, Mep, Layers, Store, Panel, Pins, UnitUI, UI, Pkg, Overlay, MepLayers, RecordsCore, Backup } = PI;
const font = (px, weight = 400) => `${weight} ${px}px system-ui,-apple-system,"PingFang TC","Noto Sans CJK TC","Microsoft JhengHei",sans-serif`;
const INK = "#0f172a", SUB = "#475569", LINE = "#cbd5e1";
const NOTICE = "僅供現場查驗輔助，施工與修正一律以核准圖說為準";

function text(ctx, s, x, y, { px, weight, color = INK, align = "left", max }) {
  ctx.font = font(px, weight); ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = "middle";
  if (max) { const w = ctx.measureText(s).width; if (w > max) ctx.font = font(Math.floor(px * max / w), weight); } // 太長就縮字，不裁字
  ctx.fillText(s, x, y);
  return ctx.measureText(s).width;
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function pill(ctx, s, x, y, h, bg, px) { // y 是中線；回傳寬度
  ctx.font = font(px, 700); const w = ctx.measureText(s).width + h * 0.8;
  roundRect(ctx, x, y - h / 2, w, h, h / 2); ctx.fillStyle = bg; ctx.fill();
  text(ctx, s, x + w / 2, y + 1, { px, weight: 700, color: "#fff", align: "center" });
  return w;
}
function badge(ctx, no, x, y, r, color) {
  ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); ctx.fillStyle = color; ctx.fill();
  ctx.lineWidth = 5; ctx.strokeStyle = "#fff"; ctx.stroke();
  text(ctx, String(no), x, y + 1, { px: Math.round(r * 1.15), weight: 800, color: "#fff", align: "center", max: r * 1.55 });
}
const wrap = (ctx, s, max, px, weight) => { ctx.font = font(px, weight); return Core.wrapText(s, max, t => ctx.measureText(t).width); };
const loadImage = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("影像無法讀取")); i.src = src; });
const newCanvas = (w, h) => { const cv = document.createElement("canvas"); cv.width = w; cv.height = h; return cv; };
const toBlob = (cv, type, q) => new Promise((res, rej) => cv.toBlob(b => b ? res(b) : rej(new Error("影像產生失敗，可能是記憶體不足，請減少戶數再試")), type, q));

/* ---------------- 平面圖（沿用 Viewer.paint 與 Ov.load） ---------------- */
const SYS_INK = { plumb: "#0284c7", elec: "#dc2626", weak: "#7c3aed", hvac: "#059669", fire: "#be185d" };
const WEAK = /弱電|電視|電信|電話|網路|對講|監控|(?<![A-Z])(TV|ICT|ELV)(?![A-Z])/i; // MepLayers 把電力和弱電合成一組，這裡再分開
const LW = 1.6; // Viewer.paint 線寬固定 1，用放大座標讓線條在列印和 LINE 縮圖後仍清楚

const sheetOf = (drawingId, layout) => App.sheets().find(x => App.drawingKey(x.d) === drawingId && x.s.layout === layout);
const overlaysOf = (drawingId, layout) => Ov.list.filter(r => !r.deleted && r.on && r.opacity > 0 && r.baseId === drawingId && r.baseLayout === layout);

// 圖層依白底配色分組：建築黑線在前，機電在後（疊在上面）
function inks(x, over) {
  const map = Mep.map(x.d, x.layout), by = new Map([[over ? "#64748b" : "#1e293b", new Set()], ["#334155", new Set()]]);
  for (const n of Object.keys(Layers.used(x.layout))) {
    const g = MepLayers.groupOf(n, map);
    const col = SYS_INK[g === "elec" && WEAK.test(MepLayers.bare(n)) ? "weak" : g] || (over ? (g === "other" ? "#92400e" : "#64748b") : ["anno", "furn"].includes(g) ? "#334155" : "#1e293b");
    if (!by.has(col)) by.set(col, new Set()); by.get(col).add(n);
  }
  return by;
}
function paintSheet(x, view, { vis, alpha = 1, tint, ink }) {
  if (!ink || tint) return Viewer.paint(x.g, view, { vis, fade: {}, alpha, tint });
  for (const [col, names] of ink) if (names.size) Viewer.paint(x.g, view, { vis: l => names.has(l) && vis(l), fade: {}, alpha, tint: col });
}

// 只保留目前這張底圖和它的套疊，換圖就釋放（手機記憶體有限）
const cache = { key: "", v: null };
function freeSheet() { if (cache.v) for (const o of cache.v.overs) if (o.x.cv) o.x.cv.width = o.x.cv.height = 0; cache.key = ""; cache.v = null; }
async function openSheet(drawingId, layout, opt) {
  const key = JSON.stringify([drawingId, layout]); if (cache.key === key) return cache.v;
  freeSheet();
  const sh = sheetOf(drawingId, layout); if (!sh) return null;
  const probe = Pkg.upgrade(await App.loadPkg(sh.d.id)).layouts.find(l => l.name === layout), light = opt.white || !!(probe && probe.image);
  const base = await Ov.load(sh, light), st = Layers.state[sh.d.id], errors = [], overs = [];
  base.vis = l => st[l] !== false;
  if (base.g) base.main = Pkg.mainBounds(base.layout.entities, base.bounds);
  if (light && base.g) base.ink = inks(base);
  for (const r of opt.overlay ? overlaysOf(drawingId, layout) : []) {
    const osh = Ov.sheetOf(r); if (!osh) continue; // 圖說標題已註明不在這台裝置
    try {
      const x = await Ov.load(osh, light), map = Mep.map(x.d, x.layout), ost = Layers.state[x.d.id];
      overs.push({ r, x, ink: light && x.g ? inks(x, true) : null, tint: Ov.tint(r, light), vis: l => ost[l] !== false && r.sys[Overlay.sysOf(MepLayers.groupOf(l, map))] !== false }); // 開關規則同 Ov.refresh
    } catch (e) { errors.push(`套疊圖「${r.overlayName}」載入失敗`); }
  }
  cache.key = key; return cache.v = { base, overs, errors, light };
}

async function drawPlan(ctx, plan, X, Y, w, h, opt, k) {
  const { drawingId, layout, box, issues } = plan;
  let S = null, fail = "這台裝置沒有這張圖，請重新匯入"; try { S = await openSheet(drawingId, layout, opt); } catch (e) { fail = "圖面無法開啟：" + e.message; }
  ctx.save(); ctx.translate(X, Y); ctx.beginPath(); ctx.rect(0, 0, w, h); ctx.clip();
  ctx.fillStyle = !S || S.light ? "#ffffff" : "#0d0f14"; ctx.fillRect(0, 0, w, h);
  const bounds = Core.computeCropBounds({ unitBox: box, pins: issues, drawingBounds: S && (S.base.main || S.base.bounds) }), fit = Core.fitBoundsToRect(bounds, w, h, 12);
  if (!S) text(ctx, fail, w / 2, 40, { px: 30, color: "#dc2626", align: "center", max: w - 60 });
  else {
    const W = w / LW, H = h / LW, s = fit.scale / LW, tx = fit.offsetX / LW, ty = fit.offsetY / LW, [vx0, vy1] = fit.toWorld(0, 0), [vx1, vy0] = fit.toWorld(w, h), view = { s, tx, ty, box: [vx0, vy0, vx1, vy1] };
    const image = (im, [x0, y0, x1, y1], v) => ctx.drawImage(im, x0 * v.s + v.tx, v.ty - y1 * v.s, (x1 - x0) * v.s, (y1 - y0) * v.s);
    const old = [Viewer.ctx, Viewer.dpr]; // 借用 Viewer.paint 畫到這張畫布；這一段全是同步執行，不會影響畫面
    ctx.save(); ctx.scale(LW, LW);
    try {
      Viewer.ctx = ctx; Viewer.dpr = LW * k;
      if (S.base.im) image(S.base.im, S.base.bounds, view); else paintSheet(S.base, view, S.base);
      for (const o of S.overs) { // 轉換方式與 Viewer.draw 相同：以畫面中心為原點
        const tf = o.r.tf, s2 = s * tf.scale, [ox, oy] = Overlay.invertPt(fit.toWorld(w / 2, h / 2), tf), v = { s: s2, tx: -ox * s2, ty: oy * s2, box: Overlay.box(view.box, tf, true) }, alpha = S.light ? Math.max(0.85, o.r.opacity) : o.r.opacity;
        ctx.save(); ctx.translate(W / 2, H / 2); ctx.rotate(-tf.rot * Math.PI / 180); ctx.globalAlpha = alpha;
        if (o.x.im) image(Ov.raster(o.x, o.tint), o.x.bounds, v); else paintSheet(o.x, v, { vis: o.vis, alpha, tint: o.tint, ink: o.ink });
        ctx.restore();
      }
    } finally { [Viewer.ctx, Viewer.dpr] = old; ctx.restore(); }
    S.errors.forEach((e, i) => text(ctx, e, 16, h - 24 - i * 34, { px: 26, weight: 700, color: "#dc2626", max: w - 32 }));
  }
  if (box) {
    const [x0, y0] = fit.toCanvas(box.bbox[0], box.bbox[3]), [x1, y1] = fit.toCanvas(box.bbox[2], box.bbox[1]);
    ctx.setLineDash([18, 10]); ctx.lineWidth = 3; ctx.strokeStyle = "#60a5fa"; ctx.strokeRect(x0, y0, x1 - x0, y1 - y0); ctx.setLineDash([]);
  }
  const r = issues.length > 60 ? 17 : issues.length > 25 ? 21 : 27;
  const pts = Core.layoutBadges(issues.map(i => { const [tx, ty] = fit.toCanvas(i.x, i.y); return { id: i.id, badgeNo: i.badgeNo, tx, ty, color: i.color }; }), r, w, h);
  for (const p of pts) if (p.moved > r * 0.6) {
    for (const [lw, col] of [[8, "#fff"], [3, p.color]]) { ctx.beginPath(); ctx.moveTo(p.tx, p.ty); ctx.lineTo(p.bx, p.by); ctx.lineWidth = lw; ctx.strokeStyle = col; ctx.stroke(); }
    ctx.beginPath(); ctx.arc(p.tx, p.ty, 7, 0, 2 * Math.PI); ctx.fillStyle = p.color; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = "#fff"; ctx.stroke();
  }
  for (const p of pts) badge(ctx, p.badgeNo, p.bx, p.by, r, p.color);
  ctx.restore();
  ctx.lineWidth = 2; ctx.strokeStyle = "#94a3b8"; ctx.strokeRect(X, Y, w, h);
}

/* ---------------- 版面：平面圖和缺失卡片都是 {pad, rows:[高度], draw(ctx, x, y, 片段)} ---------------- */
const HEAD = 236, HEAD2 = 112, FOOT = 116, GAP = 20;

// 一戶可能釘在好幾張圖上：每張圖各一塊平面圖
function planItems(m, g, opt, w, planH) {
  const by = new Map(); for (const i of g.issues) { const k = JSON.stringify([i.drawingId, i.layout]); if (!by.has(k)) by.set(k, []); by.get(k).push(i); }
  return [...by.values()].sort((a, b) => b.length - a.length).map(issues => {
    const { drawingId, layout, drawingName } = issues[0], sh = sheetOf(drawingId, layout), recs = opt.overlay ? overlaysOf(drawingId, layout) : [];
    const names = ok => recs.filter(r => !!Ov.sheetOf(r) === ok).map(r => r.overlayName).join("、"), on = names(true), miss = names(false);
    const cap = wrap(m, `底圖：${sh ? Ov.name(sh) : drawingName}｜${on ? "含水電套疊：" + on : "未含水電套疊"}${miss ? `｜套疊圖不在這台裝置：${miss}` : ""}`, w - 32, 26, 600), capH = cap.length * 36 + 14;
    const plan = { drawingId, layout, issues, box: g.boxes.find(b => b.drawingId === drawingId && b.layout === layout) };
    return { pad: 0, rows: [capH + planH], async draw(ctx, x, y, _, k) {
      ctx.fillStyle = "#e2e8f0"; ctx.fillRect(x, y, w, capH);
      cap.forEach((t, i) => text(ctx, t, x + 16, y + 25 + i * 36, { px: 26, weight: 600, color: "#1e293b" }));
      await drawPlan(ctx, plan, x, y + capH, w, planH, opt, k);
    } };
  });
}

async function issueItem(m, i, opt, w) {
  const photos = opt.photos && Store.db ? Panel.livePhotos(await Store.byPin("photos", i.id)).map(({ id, width, height }) => ({ id, width: width || 4, height: height || 3 })) : []; // 影像等到要畫時才逐張讀，省記憶體
  const tx = 104, tw = w - tx - 24, rows = [], line = (s, h, style) => rows.push({ h, draw: (ctx, x, y) => { text(ctx, s, x, y + h / 2, style); } });
  const tags = [[i.severity, SEVERE.includes(i.severity) ? "#dc2626" : "#64748b"], [i.status, RecordsCore.STATUS[i.status] || "#64748b"]].filter(t => t[0]);
  wrap(m, RecordsCore.label(i) + (i.space ? "　" + i.space : ""), tw - 320, 32, 700).forEach((s, n) => rows.push({ h: 48, draw(ctx, x, y) {
    text(ctx, s, x, y + 24, { px: 32, weight: 700 });
    if (n) return;
    let right = x + tw; for (const [t, col] of tags.slice().reverse()) { ctx.font = font(26, 700); right -= ctx.measureText(t).width + 32; pill(ctx, t, right, y + 24, 40, col, 26); right -= 10; }
  } }));
  const kind = [["系統", i.system], ["錯誤類型", i.faultType], ["類別", i.category]].filter(t => t[1]).map(t => t.join("：")).join("　");
  if (kind) for (const s of wrap(m, kind, tw, 28)) line(s, 40, { px: 28, color: SUB });
  for (const s of wrap(m, i.note || "（未填問題說明）", tw, 36, 700)) line(s, 50, { px: 36, weight: i.note ? 700 : 400, color: i.note ? INK : "#94a3b8" });
  const meta = [i.inspector && "查驗人員：" + i.inspector, "更新：" + RecordsCore.localTime(i.latest ? i.latest.ts : i.updatedAt).slice(0, 16), photos.length > 3 && `照片共 ${photos.length} 張，列出前 3 張`].filter(Boolean).join("　");
  for (const s of wrap(m, meta, tw, 24)) line(s, 36, { px: 24, color: "#64748b" });
  if (photos.length) {
    const cell = (tw - 32) / 3, fit = photos.slice(0, 3).map(p => { const k = Math.min(cell / p.width, 340 / p.height); return { id: p.id, w: p.width * k, h: p.height * k }; });
    rows.push({ h: Math.max(...fit.map(p => p.h)) + 14, async draw(ctx, x, y) {
      for (const p of fit) {
        let im = null; try { im = await loadImage((await Store.getP("photos", p.id)).dataUrl); } catch (e) { } // 讀不到就在框內註明
        ctx.save(); roundRect(ctx, x, y + 14, p.w, p.h, 14); ctx.clip();
        if (im) ctx.drawImage(im, x, y + 14, p.w, p.h);
        else { ctx.fillStyle = "#e2e8f0"; ctx.fillRect(x, y + 14, p.w, p.h); text(ctx, "照片無法讀取", x + p.w / 2, y + 14 + p.h / 2, { px: 26, color: SUB, align: "center", max: p.w - 12 }); }
        ctx.restore();
        roundRect(ctx, x, y + 14, p.w, p.h, 14); ctx.lineWidth = 2; ctx.strokeStyle = LINE; ctx.stroke();
        x += p.w + 16;
      }
    } });
  }
  return { pad: 36, rows: rows.map(r => r.h), async draw(ctx, x, y, { from, to, h }) {
    roundRect(ctx, x, y, w, h, 16); ctx.fillStyle = "#f8fafc"; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = LINE; ctx.stroke();
    badge(ctx, i.badgeNo, x + 52, y + 48, 32, i.color);
    if (from) text(ctx, "（續）", x + 52, y + 100, { px: 24, color: SUB, align: "center" });
    let ry = y + 18; for (const r of rows.slice(from, to)) { await r.draw(ctx, x + tx, ry); ry += r.h; }
  } };
}
async function groupItems(m, g, opt, w, planH) {
  const items = planItems(m, g, opt, w, planH);
  for (const i of g.issues) items.push(await issueItem(m, i, opt, w));
  return items;
}

const chipsOf = (s, opt) => [[`共 ${s.total} 筆`, "#475569"], [`待修 ${s.open}`, Core.TONES.open], [`嚴重 ${s.severe}`, Core.TONES.severe], [`通過 ${s.passed}${opt.openOnly && s.passed ? "（未列出）" : ""}`, Core.TONES.good]];
function header(ctx, W, M, title, sub, pageText, chips) {
  const h = chips ? HEAD : HEAD2; ctx.fillStyle = INK; ctx.fillRect(0, 0, W, h);
  const right = pageText ? text(ctx, pageText, W - M, chips ? 134 : h / 2, { px: 28, color: "#cbd5e1", align: "right" }) + 30 : 0;
  text(ctx, title, M, chips ? 68 : h / 2, { px: chips ? 60 : 44, weight: 800, color: "#fff", max: W - M * 2 - (chips ? 0 : right) });
  if (!chips) return;
  text(ctx, sub, M, 134, { px: 28, color: "#cbd5e1", max: W - M * 2 - right });
  let x = M; for (const [t, col] of chips) x += pill(ctx, t, x, 190, 52, col, 32) + 16;
}
function footer(ctx, W, M, y) {
  ctx.fillStyle = LINE; ctx.fillRect(M, y + 10, W - M * 2, 2);
  text(ctx, NOTICE, M, y + 40, { px: 26, weight: 700, color: "#b45309" });
  let x = M; for (const [k, t] of [["severe", "紅：嚴重／阻工"], ["open", "橘：待修"], ["good", "綠：已複查／通過"], ["other", "灰：其他"]]) {
    ctx.beginPath(); ctx.arc(x + 11, y + 80, 11, 0, 2 * Math.PI); ctx.fillStyle = Core.TONES[k]; ctx.fill(); x += 32 + text(ctx, t, x + 32, y + 81, { px: 24, color: SUB }) + 32;
  }
}
async function drawFrags(ctx, items, frags, x, y, k) { for (const f of frags) { await items[f.item].draw(ctx, x, y, f, k); y += f.h + GAP; } }

/* ---------------- 單戶 PNG ---------------- */
const now = () => "匯出時間：" + RecordsCore.localTime(new Date()).slice(0, 16);
async function renderPng(g, opt, step) {
  step(`產生中 1/1：${g.floor} ${g.unitLabel}…`); await pause();
  const W = 1440, M = 40, m = newCanvas(1, 1).getContext("2d"), items = await groupItems(m, g, opt, W - M * 2, 920), [frags] = Core.paginate(items, Infinity, Infinity, GAP);
  const H = Math.ceil(HEAD + 24 + frags.reduce((n, f) => n + f.h + GAP, 0) + FOOT), k = Math.min(1, Math.sqrt(16.7e6 / (W * H))); // iOS 單一畫布上限約 1677 萬像素
  if (W * k < 900) throw new Error(`這一戶有 ${g.issues.length} 筆缺失，單張圖片會太長看不清楚，請改用「匯出 A4 PDF」。`);
  const cv = newCanvas(Math.round(W * k), Math.floor(H * k)), ctx = cv.getContext("2d");
  try {
    ctx.scale(k, k); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W + 2, H + 2);
    header(ctx, W + 2, M, g.title, now(), "", chipsOf(g.stats, opt));
    await drawFrags(ctx, items, frags, M, HEAD + 24, k);
    footer(ctx, W, M, H - FOOT);
    return await toBlob(cv, "image/png");
  } finally { cv.width = cv.height = 0; }
}

/* ---------------- A4 PDF（約 200 DPI） ---------------- */
const PW = 1654, PH = 2339, PM = 70, ROW = 54;
function drawCover(ctx, rows, stats, opt, pageText, first) {
  header(ctx, PW, PM, "查驗缺失總表" + (first ? "" : "（續）"), now() + (opt.openOnly ? "　只列待修／未結案；「通過」為未列出的筆數" : ""), pageText, first ? chipsOf(stats, {}) : null);
  const cols = [["樓層", 200], ["戶別", 444], ["總筆數", 180], ["待修", 170], ["嚴重", 170], ["通過", 170], ["頁碼", 180]]; let y = (first ? HEAD : HEAD2) + 30;
  const row = (vals, bg, style) => { ctx.fillStyle = bg; ctx.fillRect(PM, y, PW - PM * 2, ROW); let x = PM; vals.forEach((v, i) => { const w = cols[i][1]; text(ctx, String(v), x + w / 2, y + ROW / 2, { px: 28, align: "center", max: w - 16, ...style(i, v) }); x += w; }); y += ROW; };
  row(cols.map(c => c[0]), "#1e293b", () => ({ weight: 700, color: "#fff" }));
  rows.forEach(({ g, page }, n) => row([g.floor, g.unitLabel, g.stats.total, g.stats.open, g.stats.severe, g.stats.passed, page], n % 2 ? "#f1f5f9" : "#ffffff", (i, v) => ({ weight: i < 2 || (i === 4 && v) ? 700 : 400, color: i === 4 && v ? "#dc2626" : INK })));
  ctx.lineWidth = 2; ctx.strokeStyle = LINE; ctx.strokeRect(PM, y - ROW * (rows.length + 1), PW - PM * 2, ROW * (rows.length + 1));
}
async function renderPdf(groups, opt, step) {
  const w = PW - PM * 2, m = newCanvas(1, 1).getContext("2d"), space = head => PH - head - 24 - FOOT - 20, jobs = [];
  for (const [n, g] of groups.entries()) { // 先排完版，封面才有真正的頁碼
    step(`排版中 ${n + 1}/${groups.length}：${g.floor} ${g.unitLabel}…`); await pause();
    const items = await groupItems(m, g, opt, w, 940); jobs.push({ g, items, pages: Core.paginate(items, space(HEAD), space(HEAD2), GAP) });
  }
  const covers = [];
  if (opt.cover && groups.length >= 2) for (let at = 0; at < jobs.length;) { const n = Math.floor((space(covers.length ? HEAD2 : HEAD) - 10) / ROW) - 1; covers.push(jobs.slice(at, at + n)); at += n; }
  let total = covers.length; for (const j of jobs) { j.page = total + 1; total += j.pages.length; }
  const cv = newCanvas(PW, PH), ctx = cv.getContext("2d"), out = [];
  const emit = async draw => {
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, PW, PH);
    await draw(`第 ${out.length + 1}／${total} 頁`); footer(ctx, PW, PM, PH - FOOT - 10);
    out.push({ jpegBytes: new Uint8Array(await (await toBlob(cv, "image/jpeg", 0.84)).arrayBuffer()), widthPx: PW, heightPx: PH });
  };
  try {
    const sum = k => groups.reduce((n, g) => n + g.stats[k], 0), stats = { total: sum("total"), open: sum("open"), severe: sum("severe"), passed: sum("passed") };
    for (const [n, rows] of covers.entries()) await emit(p => drawCover(ctx, rows, stats, opt, p, !n));
    for (const [n, { g, items, pages }] of jobs.entries()) {
      step(`產生中 ${n + 1}/${jobs.length}：${g.floor} ${g.unitLabel}…`); await pause();
      for (const [i, frags] of pages.entries()) await emit(async p => {
        header(ctx, PW, PM, i ? `${g.floor} ${g.unitLabel}（續）` : g.title, now(), p, i ? null : chipsOf(g.stats, opt));
        await drawFrags(ctx, items, frags, PM, (i ? HEAD2 : HEAD) + 24, 1);
      });
    }
  } finally { cv.width = cv.height = 0; }
  return new Blob([Core.buildPdfFromJpegs(out)], { type: "application/pdf" });
}

/* ---------------- 匯出流程 ---------------- */
const DEFAULTS = { openOnly: true, overlay: true, photos: true, white: true, cover: true };
const pause = () => new Promise(r => setTimeout(r, 30)); // 讓進度文字有機會畫出來
const el = (tag, attrs = {}, ...kids) => { const n = document.createElement(tag); for (const k in attrs) if (k in n && k !== "style") n[k] = attrs[k]; else n.setAttribute(k, attrs[k]); n.append(...kids.flat()); return n; };
async function collect(keys, opt) {
  const history = Store.db ? (await Store.all("records")).filter(Backup.okEvent) : [];
  return Core.groupIssuesForReport({ pins: Pins.list, history, boxes: UnitUI.boxes, filters: { openOnly: opt.openOnly, selectedKeys: keys } });
}
// 進度用自己的遮罩：UI.dialog 會排隊，匯出中若有訊息要問使用者會互相卡住。交檔前一定先收掉
const run = (keys, options, make) => App.job("產生圖卡", async () => {
  const opt = { ...DEFAULTS, ...options }, msg = el("div", { className: "dlg", role: "status", style: "text-align:center" }, "準備中…"), mask = el("div", { className: "modal", id: "rptProgress" }, msg);
  document.body.append(mask); let out;
  try {
    const groups = await collect(keys, opt); if (!groups.length) throw new Error("沒有符合條件的缺失可以匯出。");
    out = await make(groups, opt, t => { msg.textContent = t; });
  } finally { mask.remove(); freeSheet(); }
  await App.deliver(...out);
});
const fileTitle = g => `${g.floor}_${g.unitLabel}_缺失單`.replace(/[\\/:*?"<>|\s]+/g, "_");
// key 格式見 Core.key
const exportUnitPng = (key, options) => run([key], options, async ([g], opt, step) => [await renderPng(g, opt, step), fileTitle(g), "png"]);
const exportBatchPdf = (keys, options) => run(keys, options, async (groups, opt, step) => [await renderPdf(groups, opt, step), groups.length === 1 ? fileTitle(groups[0]) : `查驗缺失總表_${groups.length}戶`, "pdf"]);

/* ---------------- 視窗 ---------------- */
const chosen = { ...DEFAULTS }; // 記住這次開啟期間的選項
async function openDialog(preset) {
  Panel.save(); await Pins._q;
  const floor = preset ? preset.floor : UnitUI.floor(), unit = preset ? preset.unit : App.unit, off = new Set();
  const find = openOnly => Core.groupIssuesForReport({ pins: Pins.list, filters: { openOnly } });
  if (!find(false).length) return UI.alert("包商圖卡", "目前沒有任何點位可以匯出。請先在平面圖上新增錯誤點位。");
  let scope = floor && unit ? "unit" : floor && find(chosen.openOnly).some(g => g.floor === floor) ? "floor" : "all", groups = [], picked = [];
  const ROWSTYLE = "display:flex;gap:10px;align-items:center;min-height:44px;color:var(--fg);font-size:15px;min-width:0", BOX = "width:20px;height:20px;flex:none";
  const check = (type, label, checked, onchange, more) => el("label", { style: ROWSTYLE }, el("input", { type, checked, onchange, style: BOX, ...more }), el("span", { style: "min-width:0;overflow-wrap:anywhere" }, label));
  const list = el("div", { style: "max-height:30vh;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:0 10px" }), sum = el("p", { role: "status", style: "font-weight:700" });
  const act = kind => () => UI.done({ kind, keys: picked.map(g => g.key) });
  const png = el("button", { onclick: act("png"), style: "flex:1;min-height:48px" }, "匯出單戶 PNG"), pdf = el("button", { onclick: act("pdf"), className: "pri", style: "flex:1;min-height:48px" }, "匯出 A4 PDF"), hint = el("p", { className: "note" });
  const update = () => {
    picked = groups.filter(g => !off.has(g.key));
    sum.textContent = picked.length ? `將產出：${picked.length} 戶、共 ${picked.reduce((n, g) => n + g.stats.total, 0)} 筆缺失` : groups.length ? "請至少勾選一戶" : "這個範圍沒有符合的缺失";
    png.disabled = picked.length !== 1; pdf.disabled = !picked.length;
    hint.textContent = picked.length > 1 ? "單戶 PNG 適合傳 LINE，只勾選 1 戶時才能使用。" : "單戶 PNG 適合傳 LINE；A4 PDF 適合列印。";
  };
  const refresh = () => {
    groups = find(chosen.openOnly).filter(g => scope === "all" || (g.floor === floor && (scope === "floor" || g.unit === unit)));
    list.replaceChildren(...groups.map(g => check("checkbox", `${g.floor} ${g.unit || "全區（未指定戶別）"}：${g.stats.total} 筆${g.stats.severe ? `（嚴重 ${g.stats.severe}）` : ""}`, !off.has(g.key), e => { e.target.checked ? off.delete(g.key) : off.add(g.key); update(); })));
    list.hidden = !groups.length; update();
  };
  const radio = (v, label, disabled) => check("radio", label, scope === v, () => { scope = v; off.clear(); refresh(); }, { name: "rptScope", disabled });
  const all = v => () => { off.clear(); if (!v) groups.forEach(g => off.add(g.key)); refresh(); };
  const option = (k, label) => check("checkbox", label, chosen[k], e => { chosen[k] = e.target.checked; refresh(); });
  refresh();
  const r = await UI.dialog("包商圖卡", el("div", {},
    radio("unit", floor && unit ? `目前這戶（${floor} ${unit}）` : "目前這戶（尚未選戶別）", !(floor && unit)), radio("floor", floor ? `本樓層有缺失戶別（${floor}）` : "本樓層有缺失戶別（尚未選樓層）", !floor), radio("all", "全部有缺失戶別（可勾選）", false),
    el("div", { className: "row" }, el("button", { onclick: all(true) }, "全選"), el("button", { onclick: all(false) }, "全不選")), list,
    option("openOnly", "只列待修／未結案"), option("overlay", "含水電套疊"), option("photos", "附現場照片"), option("white", "白底黑線（適合傳 LINE／列印）"), option("cover", "多戶時加封面統計表"),
    sum, el("div", { className: "row" }, png, pdf), hint), [{ label: "取消", value: null }]);
  if (!r) return;
  return r.kind === "png" ? exportUnitPng(r.keys[0], chosen) : exportBatchPdf(r.keys, chosen);
}

PI.ReportExport = { Core, openDialog, exportUnitPng, exportBatchPdf };
})(typeof window !== "undefined" ? window : globalThis);
