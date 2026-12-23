/* 平面圖查驗工具：Google 雲端硬碟自動雙向同步
   Core：純邏輯（合併、去重、待傳佇列），Node 可直接 require 測試。
   DriveSync：瀏覽器端（授權、Drive API、寫回 IndexedDB、畫面）。
   原則：本機永遠優先可用；沒有設定用戶端 ID 或離線時，不發出任何外部請求。 */
"use strict";
(function () {

/* ================= Core ================= */
const KEYS = {
  deviceId: "pi.sync.deviceId", config: "pi.sync.config.v1", queue: "pi.sync.queue.v1", cursor: "pi.sync.cursor.v1",
  tombs: "pi.sync.drawingTombstones.v1", settings: "pi.sync.settingsMeta.v1",
};
const EXTRA = ["measurements", "scales", "layerGroups", "roleOverrides", "overlays", "unitList", "unitBoxes"];
// 集合名稱 → 主鍵欄位
const COLLECTIONS = { pins: "id", history: "id", photos: "id", overrides: "key", settings: "key", drawings: "id", ...Object.fromEntries(EXTRA.map(k => [k, "id"])) };
const TPL_KEYS = ["mepMap", "spaces", "categories", "faultTypes", "unitNames", "unit"]; // 存在 settings 的 template 裡
const LEGACY = "1970-01-01T00:00:01.000Z"; // 啟用同步前就改過、不知道何時改的設定：贏過預設值，輸給任何有時間的修改

const uuid = () => {
  const c = globalThis.crypto;
  if (c && c.randomUUID) return c.randomUUID();
  const b = c && c.getRandomValues ? c.getRandomValues(new Uint8Array(16)) : Uint8Array.from({ length: 16 }, () => Math.random() * 256);
  b[6] = b[6] & 15 | 64; b[8] = b[8] & 63 | 128;
  return [...b].map((v, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + v.toString(16).padStart(2, "0")).join("");
};
const readJson = (storage, key, def) => { try { return JSON.parse(storage.getItem(key)) ?? def; } catch (e) { return def; } };
const writeJson = (storage, key, v) => { try { storage.setItem(key, JSON.stringify(v)); return true; } catch (e) { return false; } };
function getDeviceId(storage) {
  let id = null; try { id = storage.getItem(KEYS.deviceId); } catch (e) { }
  if (!id) { id = uuid(); try { storage.setItem(KEYS.deviceId, id); } catch (e) { } }
  return id;
}

// 鍵的順序不影響結果的序列化
const stable = v => JSON.stringify(v, (k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x);
const hash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return (h >>> 0).toString(16); };
const time = x => Date.parse(x && x.updatedAt) || 0;
const stampAfter = (now, prev) => new Date(Math.max(now, (Date.parse(prev) || 0) + 1)).toISOString();
const order = (a, b) => a > b ? 1 : a < b ? -1 : 0;
// 版本先後：時間 → 裝置代碼。內容仍不同時（例如自動改號不動時間）再比內容，兩邊一定選到同一份
const compareVersion = (a, b) => time(a) - time(b) || order(String(a.deviceId || ""), String(b.deviceId || ""));
const compare = (a, b) => compareVersion(a, b) || order(stable(a), stable(b));
const bare = ({ driveFileId, ...x }) => x; // 雲端檔案代碼不算內容
const same = (a, b) => a === b || stable(a) === stable(b);

/* 合併兩份同步狀態，回傳 {各集合, changes: {local, remote}, stats}。
   changes.local 是本機要寫入的，changes.remote 是雲端還沒有的。結果與先後順序無關。
   photos 只放中繼資料（不含 dataUrl）；history 只取聯集，永不覆寫或刪除。 */
function mergeState(local, remote) {
  local = local || {}; remote = remote || {};
  const out = {}, changes = { local: {}, remote: {} }, side = {}, loserCode = new Map(), stats = { renumbered: 0 };
  const pick = {
    history: a => a,
    overlays: (a, b) => !a.manual === !b.manual ? (compare(a, b) >= 0 ? a : b) : a.manual ? a : b, // 校正過的優先，與 Backup.merge 相同
    drawings: (a, b) => {
      const [w, l] = compare(bare(a), bare(b)) >= 0 ? [a, b] : [b, a];
      return !w.driveFileId && l.driveFileId && l.hash === w.hash ? { ...w, driveFileId: l.driveFileId } : w;
    },
  };
  for (const [name, id] of Object.entries(COLLECTIONS)) {
    const choose = pick[name] || ((a, b) => compare(a, b) >= 0 ? a : b);
    const index = list => { const m = new Map(); for (const x of Array.isArray(list) ? list : []) if (x && x[id] != null) m.set(x[id], m.has(x[id]) ? choose(m.get(x[id]), x) : x); return m; };
    const L = index(local[name]), R = index(remote[name]), map = new Map(L);
    for (const [k, b] of R) {
      const a = L.get(k), w = a ? choose(a, b) : b; map.set(k, w);
      if (name === "pins" && a && a.code !== b.code) loserCode.set(k, w === a ? b.code : a.code);
    }
    side[name] = { L, R, map };
  }

  // 兩台裝置離線時編了同一個編號：較晚建立的改號。不動 updatedAt，以免蓋過對方還沒同步的較新結果；事件代碼固定，兩邊各自改號也只留一筆
  const pins = side.pins.map, seen = new Set(), ms = x => Date.parse(x.createdAt) || 0;
  for (const p of [...pins.values()].filter(p => !p.deleted && typeof p.code === "string" && p.code).sort((a, b) => ms(a) - ms(b) || order(a.id, b.id))) {
    if (!seen.has(p.code)) { seen.add(p.code); continue; }
    const used = new Set([...pins.values()].filter(x => x.id !== p.id).map(x => x.code)), old = loserCode.get(p.id);
    const max = [...pins.values()].reduce((m, x) => Math.max(m, +(/^P-(\d{1,9})$/.exec(x.code) || [0, 0])[1]), 0);
    const code = old && !used.has(old) ? old : "P-" + String(max + 1).padStart(3, "0"); // 以前改過號就沿用
    const id = `renum-${p.id}-${code}`;
    pins.set(p.id, { ...p, code }); seen.add(code); stats.renumbered++;
    if (!side.history.map.has(id)) side.history.map.set(id, { id, pinId: p.id, floor: p.floor, code, ts: new Date(time(p) + 1).toISOString(), action: "修改", status: p.status, inspector: p.inspector, note: p.note, summary: `同步時編號重複：「${p.code}」→「${code}」`, ...(p.member && { member: p.member }) });
  }

  for (const [name, id] of Object.entries(COLLECTIONS)) {
    const { L, R, map } = side[name], strip = name === "drawings" ? bare : x => x;
    const missing = M => [...map].filter(([k, w]) => !M.has(k) || name !== "history" && !same(strip(M.get(k)), strip(w))).map(([, w]) => w);
    out[name] = [...map.values()].sort((a, b) => (name === "history" ? (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0) : 0) || order(String(a[id]), String(b[id])));
    changes.local[name] = missing(L); changes.remote[name] = missing(R);
  }
  return { ...out, changes, stats };
}

/* 以內容雜湊去重：雲端已有的不再上傳，本機已有的不再下載。同一內容只列一次 */
function diffBlobs(localItems, remoteManifestItems) {
  const key = x => x.sha256 || x.hash, L = new Map(), gone = new Set(), R = new Map(), skipped = [];
  for (const x of localItems || []) if (key(x)) { if (x.deleted) gone.add(key(x)); else L.set(key(x), x); }
  for (const x of remoteManifestItems || []) if (key(x) && !x.deleted) R.set(key(x), x);
  const toUpload = [...L].filter(([k, x]) => !R.has(k) || (skipped.push(x), false)).map(([, x]) => x);
  return { toUpload, toDownload: [...R].filter(([k]) => !L.has(k) && !gone.has(k)).map(([, x]) => x), skipped };
}

/* 待傳佇列：只記「哪些資料表有變動、幾筆」，內容一律以 IndexedDB 為準，所以重新整理也不會遺失 */
class SyncQueue {
  constructor(storage) { this.storage = storage; this.mem = null; }
  get state() { return { pendingCount: 0, dirtyStores: [], lastLocalChangeAt: null, seq: 0, ...(this.mem || readJson(this.storage, KEYS.queue, {})) }; }
  set state(v) { this.mem = writeJson(this.storage, KEYS.queue, v) ? null : v; } // 寫不進去就先留在記憶體
  get pendingCount() { return this.state.pendingCount; }
  get dirtyStores() { return this.state.dirtyStores; }
  get lastLocalChangeAt() { return this.state.lastLocalChangeAt; }
  get dirty() { return this.state.dirtyStores.length > 0; }
  mark(store, count = 1) {
    const s = this.state;
    this.state = { pendingCount: s.pendingCount + count, dirtyStores: [...new Set([...s.dirtyStores, store])], lastLocalChangeAt: new Date().toISOString(), seq: s.seq + 1 };
  }
  begin() { return this.state; } // 開始同步時記下進度
  // 只清掉 begin 當時的部分；同步途中的新變更留到下一次
  commit(at) {
    const s = this.state;
    this.state = s.seq === at.seq ? { ...s, pendingCount: 0, dirtyStores: [] } : { ...s, pendingCount: Math.max(0, s.pendingCount - at.pendingCount) };
  }
}

/* 設定拆成一項一項同步，各自記時間（IndexedDB 的設定本身沒有時間）。
   meta 為 {項目: {h 內容雜湊, updatedAt, deviceId}}；updatedAt 空字串表示仍是預設值，不上傳。 */
function splitSettings(rows, meta, defaults, { now, deviceId, edit }) {
  const get = k => (rows.find(r => r.key === k) || {}).value, tpl = get("template") || {}, next = { ...meta }, entries = []; let changed = false;
  const values = { rules: get("rules"), fadeAlpha: (get("mepFade") || {}).alpha, ...Object.fromEntries(TPL_KEYS.map(k => [k, tpl[k]])) };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const h = hash(stable(value)), old = next[key];
    if (!old) { const updatedAt = h === hash(stable(defaults[key])) ? "" : edit ? new Date(now).toISOString() : LEGACY; next[key] = { h, updatedAt, deviceId }; changed = changed || !!updatedAt; }
    else if (old.h !== h) { next[key] = { h, updatedAt: stampAfter(now, old.updatedAt), deviceId }; changed = true; }
    if (next[key].updatedAt) entries.push({ key, value, updatedAt: next[key].updatedAt, deviceId: next[key].deviceId });
  }
  return { entries, meta: next, changed };
}
// 把同步來的設定項目併回 IndexedDB 的 settings 列
function joinSettings(rows, entries, meta) {
  const get = k => (rows.find(r => r.key === k) || {}).value, puts = new Map(), next = { ...meta };
  for (const { key, value, updatedAt, deviceId } of entries) {
    if (key === "rules") puts.set("rules", value);
    else if (key === "fadeAlpha") puts.set("mepFade", { on: true, ...get("mepFade"), alpha: value });
    else if (TPL_KEYS.includes(key)) puts.set("template", { ...get("template"), ...puts.get("template"), [key]: value });
    else continue;
    next[key] = { h: hash(stable(value)), updatedAt, deviceId };
  }
  return { rows: [...puts].map(([key, value]) => ({ key, value })), meta: next };
}

const backoffMs = (attempt, rand = Math.random()) => Math.min(32000, 1000 * 2 ** attempt) + Math.round(rand * 500);
const hhmm = iso => { const d = new Date(iso); return isNaN(d) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
function statusText(kind, { pending = 0, lastSyncAt = null } = {}) {
  switch (kind) {
    case "syncing": return "同步中…";
    case "offline": return pending ? `離線（${pending} 筆待傳）` : "離線";
    case "needs_reauth": return "需重新連結";
    case "error": return "同步失敗";
    case "idle": return pending ? `${pending} 筆待傳` : lastSyncAt ? `已同步 ${hhmm(lastSyncAt)}` : "尚未同步";
    default: return "未連結雲端";
  }
}

const Core = { KEYS, COLLECTIONS, uuid, getDeviceId, stable, compareVersion, compare, mergeState, diffBlobs, SyncQueue, splitSettings, joinSettings, backoffMs, statusText };
if (typeof module !== "undefined" && module.exports) module.exports = Core;
if (typeof window === "undefined" || typeof document === "undefined") return;

/* ================= DriveSync（瀏覽器） ================= */
const PI = window.PI = window.PI || {};
const SCOPE = "https://www.googleapis.com/auth/drive.file", GIS = "https://accounts.google.com/gsi/client";
const API = "https://www.googleapis.com/drive/v3/files", UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder", DEFAULT_FOLDER = "平面圖查驗工具同步資料", SCHEMA = 1;
const CLIENT_ID = /^[\w-]+\.apps\.googleusercontent\.com$/, SHA = /^[0-9a-f]{64}$/;
const DISPLAY = ["on", "opacity", "tint", "sys"]; // 套疊圖的顯示偏好：改了不更新 updatedAt（見 index.html 的 Overlay），各裝置保留自己的
const LISTS = { pins: ["Pins", "list"], measurements: ["Measure", "list"], scales: ["Measure", "scales"], layerGroups: ["Mep", "groups"], roleOverrides: ["App", "roles"], overlays: ["Ov", "list"], unitList: ["UnitUI", "list"], unitBoxes: ["UnitUI", "boxes"], overrides: ["Struct", "overrides"] };
const TABLES = { pins: "pins", history: "records", overrides: "overrides", settings: "settings", drawings: "drawings", ...Object.fromEntries(EXTRA.map(k => [k, k])) }; // 集合 → IndexedDB 資料表

const nullStorage = { getItem: () => null, setItem() { throw new Error("no storage"); }, removeItem() { } };
let ls; try { ls = window.localStorage || nullStorage; } catch (e) { ls = nullStorage; }
const deviceId = getDeviceId(ls), queue = new SyncQueue(ls);
const loadCfg = () => ({ clientId: "", folderName: DEFAULT_FOLDER, autoSync: true, connectedHint: false, ...readJson(ls, KEYS.config, {}) });
const S = {
  cfg: loadCfg(), status: "unlinked", detail: "", ready: false,
  token: null, expiresAt: 0, silent: null, gis: null, reauth: false, // 權杖只放記憶體
  gen: 0, runGen: 0, running: null, resolved: false, lastTry: 0, debounce: 0, timer: 0, // gen 改變時，進行中的同步作廢
  tombs: readJson(ls, KEYS.tombs, {}), cursor: readJson(ls, KEYS.cursor, {}), photos: null, stale: false, bad: new Set(), ui: null, uiTimer: 0,
};
const saveCfg = patch => { S.cfg = { ...S.cfg, ...patch }; writeJson(ls, KEYS.config, S.cfg); };
const saveCursor = patch => { S.cursor = { ...S.cursor, ...patch }; writeJson(ls, KEYS.cursor, S.cursor); };
const saveTombs = () => writeJson(ls, KEYS.tombs, S.tombs);
const linked = () => !!(S.cfg.clientId && S.cfg.connectedHint);
class SyncError extends Error { constructor(kind, message) { super(message); this.kind = kind; } }

const $ = id => document.getElementById(id);
const h = (tag, attrs, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else if (v === true) n.setAttribute(k, ""); else if (v !== false && v != null) n.setAttribute(k, v);
  n.append(...kids.flat().filter(c => c != null)); return n;
};
const toast = (msg, ms) => PI.UI && PI.UI.toast(msg, ms);

/* ---------- 雜湊與編碼 ---------- */
const utf8 = s => new TextEncoder().encode(s);
const sha256 = async bytes => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
const dataUrlBytes = u => Uint8Array.from(atob(u.slice(u.indexOf(",") + 1)), c => c.charCodeAt(0));
const toDataUrl = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
const pipe = (blob, stream) => new Response(blob.stream().pipeThrough(stream));
const pack = async text => typeof CompressionStream === "undefined" ? { blob: new Blob([text], { type: "application/json" }), ext: ".json" } : { blob: new Blob([await pipe(new Blob([text]), new CompressionStream("gzip")).arrayBuffer()], { type: "application/gzip" }), ext: ".json.gz" };
async function unpack(buf) {
  const b = new Uint8Array(buf), gz = b[0] === 0x1f && b[1] === 0x8b;
  if (gz && typeof DecompressionStream === "undefined") throw new Error("此瀏覽器不支援解壓縮，請更新到 iOS 16.4／Chrome 80 以上");
  return gz ? pipe(new Blob([b]), new DecompressionStream("gzip")).text() : new TextDecoder().decode(b);
}

/* ---------- 授權（Google Identity Services） ---------- */
function loadGis() {
  if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
  if (!navigator.onLine) return Promise.reject(new SyncError("offline", "目前離線"));
  return S.gis = S.gis || new Promise((res, rej) => {
    const s = h("script", { src: GIS, async: true }), fail = () => { clearTimeout(t); s.remove(); S.gis = null; rej(new SyncError("offline", "無法載入 Google 登入元件，請檢查網路")); };
    const t = setTimeout(fail, 20000);
    s.onload = () => { clearTimeout(t); res(); }; s.onerror = fail; document.head.append(s);
  });
}
async function requestToken(prompt, ms) {
  const gen = S.gen; await loadGis();
  const r = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new SyncError("auth", "Google 授權逾時")), ms);
    const fail = e => { clearTimeout(t); const type = e && (e.type || e.error); rej(new SyncError("auth", type === "popup_failed_to_open" ? "瀏覽器擋住了授權視窗，請再按一次「連結」" : type === "popup_closed" ? "授權視窗已關閉" : type === "access_denied" ? "沒有同意授權（測試模式請確認帳號已加入測試使用者）" : "Google 授權失敗" + (type ? `（${type}）` : ""))); };
    google.accounts.oauth2.initTokenClient({ client_id: S.cfg.clientId, scope: SCOPE, error_callback: fail, callback: x => { if (!x || !x.access_token) return fail(x); clearTimeout(t); res(x); } }).requestAccessToken({ prompt });
  });
  if (gen !== S.gen) throw new SyncError("cancelled", "已取消");
  if (r.scope && !r.scope.split(" ").includes(SCOPE)) throw new SyncError("auth", "沒有勾選雲端硬碟權限，請重新連結");
  S.token = r.access_token; S.expiresAt = Date.now() + (Number(r.expires_in) || 3600) * 1000; S.reauth = false;
  return S.token;
}
const fresh = () => !!S.token && S.expiresAt - Date.now() > 60000;
// 靜默更新失敗一次就停（S.reauth），等使用者自己按，不重複彈視窗
function token() {
  if (!linked()) return Promise.reject(new SyncError("cancelled", "尚未連結"));
  if (fresh()) return Promise.resolve(S.token);
  if (S.reauth) return Promise.reject(new SyncError("auth", "需重新連結 Google"));
  return S.silent = S.silent || requestToken("", 15000).finally(() => { S.silent = null; });
}

/* ---------- Drive REST v3 ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(url, opt = {}) {
  let refreshed = false;
  for (let i = 0; ; i++) {
    const tk = await token(); if (S.gen !== S.runGen) throw new SyncError("cancelled", "已取消");
    let r; try { r = await fetch(url, { ...opt, headers: { ...opt.headers, Authorization: "Bearer " + tk }, signal: AbortSignal.timeout ? AbortSignal.timeout(300000) : undefined }); }
    catch (e) { throw new SyncError("offline", "無法連線到 Google 雲端硬碟"); }
    if (S.gen !== S.runGen) throw new SyncError("cancelled", "已取消");
    if (r.ok) return r;
    const err = ((await r.json().catch(() => null)) || {}).error || {}, reason = (err.errors && err.errors[0] && err.errors[0].reason) || "";
    if (r.status === 429 || r.status >= 500 || /rateLimit/i.test(reason)) {
      if (i >= 4) throw new SyncError("api", `Google 雲端硬碟忙碌中（${r.status}），稍後自動重試`);
      await sleep(backoffMs(i)); continue;
    }
    if (reason === "storageQuotaExceeded") throw new SyncError("api", "Google 雲端硬碟空間不足");
    if (reason === "accessNotConfigured") throw new SyncError("api", "Google Cloud 專案還沒啟用 Google Drive API");
    if (r.status === 401 || r.status === 403) {
      if (S.token === tk) S.token = null;
      if (refreshed) throw new SyncError("auth", "Google 授權已失效，請重新連結");
      refreshed = true; continue;
    }
    if (r.status === 404) throw new SyncError("notfound", "雲端檔案不存在");
    throw new SyncError("api", `Google 雲端硬碟錯誤 ${r.status}${err.message ? "：" + err.message : ""}`);
  }
}
const FIELDS = "id,name,md5Checksum,trashed", esc = s => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const head = async id => { const f = await (await call(`${API}/${encodeURIComponent(id)}?fields=${FIELDS}`)).json(); if (f.trashed) throw new SyncError("notfound", "雲端檔案已移到垃圾桶"); return f; };
const download = async id => (await call(`${API}/${encodeURIComponent(id)}?alt=media`)).arrayBuffer();
async function list(q) {
  const out = []; let page = "";
  do {
    const p = new URLSearchParams({ q: q + " and trashed=false", orderBy: "createdTime", pageSize: "1000", fields: `nextPageToken,files(${FIELDS})` }); if (page) p.set("pageToken", page);
    const r = await (await call(`${API}?${p}`)).json(); out.push(...(r.files || [])); page = r.nextPageToken;
  } while (page);
  return out;
}
// 兩台裝置同時建立同名檔案時，一律用最早建立的那個
const find = async (name, parent, mime) => (await list([`name='${esc(name)}'`, parent && `'${esc(parent)}' in parents`, mime && `mimeType='${mime}'`].filter(Boolean).join(" and ")))[0] || null;
async function folder(name, parent) {
  const f = await find(name, parent, FOLDER); if (f) return f.id;
  const made = await (await call(`${API}?fields=id`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, mimeType: FOLDER, ...(parent && { parents: [parent] }) }) })).json();
  return ((await find(name, parent, FOLDER)) || made).id;
}
async function upload(name, parent, blob, id) {
  const meta = JSON.stringify(id ? {} : { name, parents: [parent] }), method = id ? "PATCH" : "POST", url = type => `${UPLOAD}${id ? "/" + encodeURIComponent(id) : ""}?uploadType=${type}&fields=${FIELDS}`;
  if (blob.size <= 5 * 1048576) { // Drive 的 multipart 上限是 5 MB
    const b = "pi" + uuid(), body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: ${blob.type}\r\n\r\n`, blob, `\r\n--${b}--`]);
    return (await call(url("multipart"), { method, headers: { "Content-Type": "multipart/related; boundary=" + b }, body })).json();
  }
  const r = await call(url("resumable"), { method, headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": blob.type }, body: meta }), at = r.headers.get("Location");
  if (!at) throw new SyncError("api", "無法開始上傳大檔");
  return (await call(at, { method: "PUT", headers: { "Content-Type": blob.type }, body: blob })).json(); // shortcut: 中斷會整檔重傳，單檔常超過 50 MB 時再改成分段續傳
}
async function readState(file) {
  if (!file) return null;
  let v; try { v = JSON.parse(new TextDecoder().decode(await download(file.id))); } catch (e) { if (e.kind) throw e; }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new SyncError("api", `雲端的 ${file.name} 損毀，已停止同步以免覆蓋資料`);
  if (v.schemaVersion > SCHEMA) throw new SyncError("api", "雲端資料由較新版本建立，請重新整理以更新本工具");
  return v;
}

/* ---------- 本機資料 ---------- */
// 排進 App 的寫入佇列，不和使用者的存檔交錯；失敗不會跳「儲存失敗」視窗
const inQueue = fn => { const r = PI.Pins._q.then(fn); PI.Pins._q = r.catch(() => null); return r; };
const own = x => x.deviceId ? x : { ...x, deviceId }; // 啟用同步前的舊資料沒有裝置代碼
const stripPhoto = ({ dataUrl, ...m }) => m;
// 照片中繼資料快取：每次同步都讀全部影像太慢，只在第一次讀，之後由 onLocalWrite 更新
// write：不在寫入佇列裡呼叫時要傳 inQueue，否則會插進使用者「存檔→讀回比對」之間，誤報儲存失敗
async function photoMetas(write = fn => fn()) {
  if (S.stale || !S.photos) {
    S.stale = false; const m = S.photos = new Map();
    await PI.Store.tx("photos", "readonly", s => { s.openCursor().onsuccess = e => { const c = e.target.result; if (!c) return; if (!m.has(c.key)) m.set(c.key, stripPhoto(c.value)); c.continue(); }; }).catch(e => { S.photos = null; throw e; });
  }
  const cache = S.photos;
  for (const p of [...cache.values()]) if (!p.deleted && !SHA.test(p.sha256) && !S.bad.has(p.id)) {
    const rec = await PI.Store.getP("photos", p.id);
    if (!rec || !PI.Backup.okPhoto(rec) || rec.deleted) { S.bad.add(p.id); continue; }
    const add = { sha256: await sha256(dataUrlBytes(rec.dataUrl)), mime: rec.dataUrl.slice(5, rec.dataUrl.indexOf(";")) };
    await write(() => PI.Store.tx("photos", "readwrite", s => { s.get(p.id).onsuccess = e => { const cur = e.target.result; if (cur && !cur.deleted) { const v = { ...cur, ...add }; s.put(v); cache.set(p.id, stripPhoto(v)); } }; }));
  }
  return [...cache.values()].filter(p => p.deleted || SHA.test(p.sha256));
}
const drawingKey = d => d.key || `${d.hash}-${d.entityCount}`; // 與 App.drawingKey 相同；本機 id 是亂數，跨裝置要用內容識別碼
// 圖面的 sha256 存在中繼資料裡，每張只算一次
async function hashDrawings() {
  for (const d of await PI.Store.all("drawings")) {
    if (d.sha256 || S.bad.has(d.id)) continue;
    const rec = await PI.Store.getP("pkgdata", d.id), text = rec && JSON.stringify(rec.pkg);
    if (!text || PI.Util.hash(text) !== d.hash) { S.bad.add(d.id); continue; } // 本機這份不完整，不可傳上去
    const bytes = utf8(text), add = { sha256: await sha256(bytes), size: bytes.length };
    await PI.Store.tx("drawings", "readwrite", s => { s.get(d.id).onsuccess = e => {
      const cur = e.target.result; if (!cur) return;
      Object.assign(add, { updatedAt: cur.updatedAt || new Date(cur.importedAt || 0).toISOString(), deviceId: cur.deviceId || deviceId }); s.put({ ...cur, ...add });
    }; });
    const mem = PI.App.drawings.find(x => x.id === d.id); if (mem) Object.assign(mem, add);
  }
}
const entryOf = d => ({ id: drawingKey(d), hash: d.sha256, name: d.name, file: d.file, size: d.size, floors: [...new Set(d.sheets.flatMap(s => s.floors))], sheets: d.sheets, entityCount: d.entityCount, role: (d.sheets[0] || {}).type, updatedAt: d.updatedAt, deviceId: d.deviceId });
const okSheets = (list, names) => Array.isArray(list) && list.length > 0 && list.every(s => s && names.includes(s.layout) && ["plan", "schedule", "detail"].includes(s.type) && Array.isArray(s.floors) && s.floors.every(f => typeof f === "string"));
const settingDefaults = () => ({ rules: PI.Rules.defaults(), fadeAlpha: 0.35, ...PI.Template.defaults() });
const splitNow = (rows, edit) => splitSettings(rows, readJson(ls, KEYS.settings, {}), settingDefaults(), { now: Date.now(), deviceId, edit });

/* 讀本機、合併、寫回，全部在同一個 IndexedDB 交易內完成；本機有圖還沒算雜湊時回傳 null，由外層重來 */
async function mergeTx(remote, photos) {
  const names = [...Object.values(TABLES), "photos", "pkgdata"]; let out = null, err = null;
  await PI.Store.tx(names, "readwrite", (...stores) => {
    const s = Object.fromEntries(names.map((n, i) => [n, stores[i]])), rows = {}; let left = Object.keys(TABLES).length;
    for (const [k, n] of Object.entries(TABLES)) s[n].getAll().onsuccess = e => {
      rows[k] = e.target.result; if (--left) return;
      try { out = applyMerge(rows, s, remote, photos); } catch (x) { err = x; s.pins.transaction.abort(); }
    };
  }).catch(e => { throw err || e; });
  return out;
}
function applyMerge(rows, s, remote, photos) {
  if (rows.drawings.some(d => !d.sha256 && !S.bad.has(d.id))) return null;
  const B = PI.Backup, held = new Map(), remoteOv = new Map([].concat(remote.overlays || []).filter(Boolean).map(x => [x.id, x]));
  const display = x => Object.fromEntries(DISPLAY.filter(k => k in x).map(k => [k, x[k]]));
  for (const d of rows.drawings) held.set(drawingKey(d), [...(held.get(drawingKey(d)) || []), d]);
  const set = splitNow(rows.settings, false), local = { photos: photos.map(own), settings: set.entries, history: rows.history.filter(e => typeof e.id === "string"), overrides: rows.overrides.map(own) };
  for (const k of ["pins", ...EXTRA]) local[k] = rows[k].map(own);
  local.overlays = local.overlays.map(x => { const r = remoteOv.get(x.id); return r && !compareVersion(r, x) ? { ...x, ...display(r) } : x; });
  local.drawings = rows.drawings.filter(d => d.sha256).map(entryOf).concat(Object.values(S.tombs));

  const m = mergeState(local, remote), ch = m.changes.local, r = { merged: m, held, changed: new Set(), wrote: {}, removed: [], updated: [], photos: [], tombs: null, settings: null };
  const put = (k, list) => { if (!list.length) return; r.wrote[k] = list; r.changed.add(k); for (const x of list) k === "history" ? s.records.add(x) : s[TABLES[k]].put(x); };
  // 雲端資料不可盡信：格式不對的留在雲端，不寫入本機
  const ok = { pins: B.okPin, history: B.okEvent, overrides: B.okOverride, measurements: B.okMeasure, scales: B.okScale, layerGroups: B.okGroups, roleOverrides: B.okRole, overlays: B.okOverlay, unitList: B.okUnit, unitBoxes: B.okBox };
  const mine = new Map(rows.overlays.map(x => [x.id, x]));
  for (const k in ok) put(k, ch[k].filter(x => ok[k](x)).map(x => k === "overlays" && mine.has(x.id) ? { ...x, ...display(mine.get(x.id)) } : x));
  const inc = joinSettings(rows.settings, ch.settings.filter(x => Object.hasOwn(PI.Template.CHECK, x.key) && PI.Template.CHECK[x.key](x.value)), set.meta);
  put("settings", inc.rows); r.settings = inc.meta;

  const tombs = { ...S.tombs };
  for (const x of ch.drawings) {
    const have = held.get(x.id) || [];
    if (x.deleted) { tombs[x.id] = x; for (const d of have) { s.drawings.delete(d.id); s.pkgdata.delete(d.id); r.removed.push(d.id); } held.delete(x.id); }
    else {
      delete tombs[x.id];
      for (const d of have) if (typeof x.name === "string" && okSheets(x.sheets, d.sheets.map(q => q.layout))) { const v = { ...d, name: x.name, file: x.file, size: x.size, sheets: x.sheets, sha256: x.hash, updatedAt: x.updatedAt, deviceId: x.deviceId }; s.drawings.put(v); r.updated.push(v); }
    }
  }
  r.tombs = tombs; if (r.removed.length || r.updated.length) r.changed.add("drawings");

  const cached = new Map(photos.map(p => [p.id, p]));
  for (const x of ch.photos) {
    const keep = !x.deleted && cached.has(x.id) && cached.get(x.id).sha256 === x.sha256; if (!x.deleted && !keep) continue; // 影像不在本機：稍後下載
    s.photos.get(x.id).onsuccess = e => {
      const v = { ...x, dataUrl: x.deleted ? "" : (e.target.result || {}).dataUrl }; if (!B.okPhoto(v)) return;
      s.photos.put(v); r.photos.push(v); r.changed.add("photos");
    };
  }
  return r;
}
async function mergeLocal(remote) {
  await hashDrawings(); await photoMetas(inQueue); // 費時的先做，不佔住寫入佇列
  return inQueue(async () => {
    for (let n = 0; n < 5; n++) {
      await hashDrawings();
      const r = await mergeTx(remote, await photoMetas()); if (!r) continue;
      S.tombs = r.tombs; saveTombs(); writeJson(ls, KEYS.settings, r.settings);
      if (S.photos) for (const p of r.photos) S.photos.set(p.id, stripPhoto(p));
      if (r.changed.size) await refreshMemory(r);
      return r;
    }
    throw new SyncError("api", "本機圖面正在變動，稍後再同步");
  });
}

/* ---------- 更新記憶體與畫面 ---------- */
async function refreshMemory(r) {
  const { App, Panel, Pins, Struct, Mep, Viewer } = PI, open = Panel.pinId, before = open && Pins.get(open);
  // 使用者正在面板上打的字：只留他改過的欄位，其餘換成新內容，否則存檔時會把對方的更新改回去
  const typed = {}; if (before && Panel.f) for (const k in Panel.f) { const v = Panel.f[k].get(); if (v !== (before[k] ?? "")) typed[k] = v; }
  for (const [k, [mod, field]] of Object.entries(LISTS)) if (r.changed.has(k)) PI[mod][field] = await PI.Store.all(k);
  for (const { key, value } of r.wrote.settings || []) {
    if (key === "rules") App.rules = PI.Rules.load(value); else if (key === "template") App.tpl = { ...App.tpl, ...value }; else if (key === "mepFade") Mep.fade = value;
  }
  // 就地更新，設定頁與畫面握有的物件才不會變成舊資料
  for (const v of r.updated) { const d = App.drawings.find(x => x.id === v.id); if (d) { const sheets = d.sheets.map(q => Object.assign(q, v.sheets.find(n => n.layout === q.layout))); Object.assign(d, v, { sheets }); } }
  if (r.removed.length) { App.drawings = App.drawings.filter(d => !r.removed.includes(d.id)); r.removed.forEach(id => App.pkgCache.delete(id)); }
  if (r.changed.has("settings") || r.changed.has("roleOverrides")) { Struct._m = {}; Struct.invalidate(); }

  if (before && !Pins.drafts.has(open)) {
    const now = Pins.get(open);
    if (!now) { Panel.close(); toast("這個點位已在另一台裝置刪除"); }
    else if (stable(now) !== stable(before)) {
      for (const { id, cap } of Panel.caps) if (cap.value.trim() !== cap.defaultValue) Panel.changePhoto(id, { caption: cap.value.trim() }, "照片說明");
      const fields = () => [...$("panel").querySelectorAll("input,select,textarea")], at = fields().indexOf(document.activeElement), sel = at >= 0 ? document.activeElement.selectionStart : null, top = $("panel").scrollTop;
      Panel.render({ ...now, ...typed }); $("panel").scrollTop = top;
      const f = at >= 0 && fields()[at]; if (f) { f.focus({ preventScroll: true }); if (sel != null && f.setSelectionRange) f.setSelectionRange(sel, sel); }
    } else if (r.changed.has("photos") || r.changed.has("history")) Panel.refresh();
  }
  Viewer.redraw(); PI.Faults.changed(); Pins.banner();
  const any = (...k) => k.some(x => r.changed.has(x));
  refreshUi({ layers: true, overlays: any("overlays"), floors: any("drawings", "roleOverrides", "unitList", "unitBoxes", "pins", "measurements"), settings: any("drawings", "roleOverrides", "unitList", "settings") });
}
// 會重建選單或換圖的更新，等使用者沒有在輸入、量測、釘點時才做
function refreshUi(add) {
  clearTimeout(S.uiTimer); if (add) { S.ui = S.ui || {}; for (const k in add) if (add[k]) S.ui[k] = true; }
  const u = S.ui; if (!u) return;
  const { App, Panel, Pins, Measure, Struct, Ov, Viewer } = PI, a = document.activeElement, typing = where => !!a && a.matches("input[type=text],textarea") && !!a.closest(where);
  if (!App.busy && !typing("#side")) {
    if (u.floors && !Panel.pinId && !Pins.placing && !Measure.tool && !Struct.tool && !Ov.tool) {
      const key = App.sheetKey, L = Viewer.layout, view = [Viewer.s, Viewer.tx, Viewer.ty], auto = Viewer._auto;
      App.refreshFloors();
      Promise.resolve(App.refreshSheets()).then(() => { if (L && App.sheetKey === key && Viewer.layout === L) { [Viewer.s, Viewer.tx, Viewer.ty] = view; Viewer._auto = auto; Viewer.redraw(); } }); // 同一張圖：視角不動
      delete u.floors; delete u.layers; delete u.overlays; // refreshSheets 已一併重繪
    }
    if (u.layers) { App.renderLayers(); App.renderTools(); delete u.layers; }
    if (u.overlays) { Ov.sync(); delete u.overlays; }
  }
  if (u.settings && !typing("#settings")) { const p = $("settings"); if (!p.hidden) { const top = p.scrollTop; App.openSettings(); p.scrollTop = top; } delete u.settings; }
  if (Object.keys(u).length) S.uiTimer = setTimeout(refreshUi, 2000); else S.ui = null;
}

/* ---------- 圖面與照片檔案 ---------- */
async function uploadDrawing(x, d, files, parent) {
  const hit = files.get(x.hash); if (hit) return hit;
  const rec = await PI.Store.getP("pkgdata", d.id); if (!rec) return null;
  const text = JSON.stringify(rec.pkg); if (await sha256(utf8(text)) !== x.hash) return null; // 同一份 PDF 以不同解析度匯入：由持有該版本的裝置上傳
  const { blob, ext } = await pack(`{"meta":${JSON.stringify(d)},"pkg":${text}}`);
  return (await upload(x.hash + ext, parent, blob)).id;
}
async function saveDrawing(x, buf) {
  const { Pkg, Util, Store, App } = PI, p = JSON.parse(await unpack(buf)), pkg = p && p.pkg, meta = (p && p.meta) || {}, text = JSON.stringify(pkg);
  if (!pkg || await sha256(utf8(text)) !== x.hash) throw new Error(`圖面「${x.name}」下載後比對不一致`);
  const errs = Pkg.validate(pkg); if (errs.length) throw new Error(`圖面「${x.name}」格式錯誤：${errs.join("；")}`);
  const d = { id: Util.uid(), name: String(x.name), file: String(x.file || x.name), importedAt: Date.now(), entityCount: Pkg.count(pkg), hash: Util.hash(text), stats: pkg.stats || {}, sheets: x.sheets, ...(typeof meta.key === "string" && { key: meta.key }), sha256: x.hash, size: x.size, updatedAt: x.updatedAt, deviceId: x.deviceId };
  if (drawingKey(d) !== x.id || !okSheets(x.sheets, pkg.layouts.map(L => L.name))) throw new Error(`圖面「${x.name}」的識別資料不一致`);
  let added = false;
  await Store.tx(["drawings", "pkgdata"], "readwrite", (a, b) => { a.getAll().onsuccess = e => { if (e.target.result.some(o => drawingKey(o) === x.id) || S.tombs[x.id]) return; a.put(d); b.put({ id: d.id, pkg }); added = true; }; }); // 下載期間使用者可能自己匯入或刪除了
  if (added) { App.drawings.push(d); refreshUi({ floors: true, layers: true, overlays: true, settings: true }); }
}
async function savePhoto(x, dataUrl) {
  const v = { ...x, dataUrl }; if (!PI.Backup.okPhoto(v)) return; // 格式不對就不收
  await inQueue(async () => {
    let wrote = false;
    await PI.Store.tx("photos", "readwrite", s => { s.get(x.id).onsuccess = e => { const cur = e.target.result; if (cur && compare(own(stripPhoto(cur)), x) > 0) return; s.put(v); wrote = true; }; });
    if (wrote && S.photos) S.photos.set(x.id, stripPhoto(v));
  });
  if (PI.Panel.pinId === x.pinId) PI.Panel.refresh();
}

async function syncBlobs(r, manifest, dirs) {
  const errors = [], each = async (items, fn) => { for (const x of items) try { await fn(x); } catch (e) { if (["auth", "offline", "cancelled"].includes(e.kind)) throw e; errors.push(e.name === "QuotaExceededError" ? new Error("本機儲存空間不足，雲端的圖面或照片無法全部下載") : e); } };
  const names = async parent => new Map((await list(`'${esc(parent)}' in parents`)).map(f => [f.name.split(".")[0], f.id])); // 上次傳完檔案、還沒寫入清單就中斷：直接沿用
  // 圖面
  const drawings = r.merged.drawings.map(x => ({ ...x })), live = drawings.filter(x => !x.deleted && SHA.test(x.hash)), dd = diffBlobs(live.filter(x => r.held.has(x.id)), live.filter(x => x.driveFileId));
  let files = dd.toUpload.length ? await names(dirs.drawingsId) : null;
  await each(dd.toUpload, async x => { const d = r.held.get(x.id).find(q => q.sha256), id = d && await uploadDrawing(x, d, files, dirs.drawingsId); if (id) x.driveFileId = id; });
  const lost = drop => e => { if (e.kind !== "notfound") throw e; drop(); return null; }; // 雲端檔案被刪了：從清單移除，讓還有原檔的裝置重新上傳
  await each(dd.toDownload, async x => { const buf = await download(x.driveFileId).catch(lost(() => { delete x.driveFileId; })); if (buf) await saveDrawing(x, buf); });
  // 照片
  const metas = r.merged.photos.filter(p => !p.deleted && SHA.test(p.sha256)), wanted = new Set(metas.map(p => p.sha256)), photos = (Array.isArray(manifest.photos) ? manifest.photos : []).filter(x => x && SHA.test(x.sha256) && x.driveFileId);
  const localOf = new Map([...(S.photos || new Map()).values()].filter(p => !p.deleted && SHA.test(p.sha256)).map(p => [p.sha256, p])), pd = diffBlobs(metas.filter(p => localOf.has(p.sha256)), photos.filter(x => wanted.has(x.sha256)));
  files = pd.toUpload.length ? await names(dirs.photosId) : null;
  await each(pd.toUpload, async p => {
    let id = files.get(p.sha256);
    if (!id) {
      const rec = await PI.Store.getP("photos", localOf.get(p.sha256).id); if (!rec || !rec.dataUrl) return;
      const bytes = dataUrlBytes(rec.dataUrl), mime = rec.dataUrl.startsWith("data:image/png") ? "image/png" : "image/jpeg";
      id = (await upload(p.sha256 + (mime === "image/png" ? ".png" : ".jpg"), dirs.photosId, new Blob([bytes], { type: mime }))).id;
    }
    photos.push({ sha256: p.sha256, mime: p.mime, size: p.sizeBytes, driveFileId: id });
  });
  const missing = metas.filter(p => { const c = S.photos && S.photos.get(p.id); return !c || c.sha256 !== p.sha256; });
  await each(missing.filter(p => localOf.has(p.sha256)), async p => { const rec = await PI.Store.getP("photos", localOf.get(p.sha256).id); if (rec && rec.dataUrl) await savePhoto(p, rec.dataUrl); });
  await each(pd.toDownload, async f => {
    const buf = await download(f.driveFileId).catch(lost(() => { photos.splice(photos.indexOf(f), 1); })); if (!buf) return;
    const group = missing.filter(p => p.sha256 === f.sha256), mime = f.mime === "image/png" ? "image/png" : "image/jpeg";
    if (await sha256(buf) !== f.sha256) throw new Error("有照片下載後比對不一致");
    const url = await toDataUrl(new Blob([buf], { type: mime })); for (const p of group) await savePhoto(p, url);
  });
  return { drawings, photos, errors };
}

/* ---------- 一次同步 ---------- */
async function cycle(force) {
  if (!crypto.subtle) throw new SyncError("api", "需使用 HTTPS 網址才能同步");
  await token();
  const mark = queue.begin(); let c = S.cursor;
  if (c.folderName !== S.cfg.folderName) { S.cursor = {}; S.resolved = false; c = S.cursor; }
  // 本機與雲端都沒變動：兩個小請求就結束
  if (!force && S.resolved && !mark.dirtyStores.length && c.recordsMd5 && c.manifestMd5) {
    const [m, r] = await Promise.all([head(c.manifestId), head(c.recordsId)]);
    if (m.md5Checksum === c.manifestMd5 && r.md5Checksum === c.recordsMd5) return;
  }
  if (!S.resolved) { // 每次開啟都重新找一次，兩台裝置同時建立的重複資料夾才會收斂到同一個
    const rootId = await folder(S.cfg.folderName), [stateId, drawingsId, photosId] = await Promise.all(["state", "drawings", "photos"].map(n => folder(n, rootId)));
    const [m, r] = await Promise.all([find("manifest.json", rootId), find("records.json", stateId)]);
    saveCursor({ folderName: S.cfg.folderName, rootId, stateId, drawingsId, photosId, manifestId: m && m.id, recordsId: r && r.id }); S.resolved = true;
  }
  saveCursor({ manifestMd5: null, recordsMd5: null }); c = S.cursor; // 途中失敗的話，下次一定完整比對
  let [mf, rf] = await Promise.all([c.manifestId ? head(c.manifestId) : find("manifest.json", c.rootId), c.recordsId ? head(c.recordsId) : find("records.json", c.stateId)]);
  const [manifest, records] = (await Promise.all([readState(mf), readState(rf)]));
  const r = await mergeLocal({ ...records, photos: records && records.photoMeta, drawings: manifest && manifest.drawings });
  const json = v => new Blob([JSON.stringify(v)], { type: "application/json" }), tag = () => ({ schemaVersion: SCHEMA, deviceId, updatedAt: new Date().toISOString() });

  // 先傳文字紀錄，照片與圖面再慢也不會卡住查驗結果。shortcut: 每次重寫整份 records.json，紀錄達數十 MB 時再改分檔
  if (!rf || Object.entries(r.merged.changes.remote).some(([k, v]) => k !== "drawings" && v.length)) {
    const { changes, stats, drawings, photos, ...lists } = r.merged;
    rf = await upload("records.json", c.stateId, json({ ...records, ...lists, photoMeta: photos, ...tag() }), rf && rf.id); saveCursor({ recordsId: rf.id });
  }
  const b = await syncBlobs(r, manifest || {}, c), part = { stateFileId: rf.id, drawings: b.drawings, photos: b.photos };
  if (!mf || stable(part) !== stable({ stateFileId: manifest.stateFileId, drawings: manifest.drawings, photos: manifest.photos })) {
    mf = await upload("manifest.json", c.rootId, json({ ...manifest, ...part, ...tag() }), mf && mf.id); saveCursor({ manifestId: mf.id });
  }
  if (b.errors.length) throw new SyncError("api", b.errors[0].message);
  saveCursor({ manifestMd5: mf.md5Checksum, recordsMd5: rf.md5Checksum });
  queue.commit(mark);
}

function setStatus(kind, detail = "") { S.status = kind; S.detail = detail; renderStatus(); }
const restStatus = () => setStatus(!linked() ? "unlinked" : S.reauth ? "needs_reauth" : !navigator.onLine ? "offline" : "idle");
// 同時只跑一個；其他分頁正在同步時略過
function run(force) {
  if (S.running) return S.running;
  if (!S.ready || !linked()) { restStatus(); return Promise.resolve(false); }
  if (!navigator.onLine) { setStatus("offline"); return Promise.resolve(false); }
  S.lastTry = Date.now(); S.runGen = S.gen; setStatus("syncing");
  const work = async () => {
    try { await cycle(force); }
    catch (e) { if (e.kind !== "notfound") throw e; S.cursor = {}; S.resolved = false; await cycle(true); } // 雲端檔案被刪或換了帳號：重新找、重新建立
    saveCursor({ lastSyncAt: new Date().toISOString() }); return true;
  };
  const p = navigator.locks ? navigator.locks.request("pi-drive-sync", { ifAvailable: true }, l => l ? work() : false) : work();
  return S.running = p.then(ok => { restStatus(); return ok; }, e => {
    if (e.kind === "auth" && !fresh()) { S.reauth = true; setStatus("needs_reauth", e.message); }
    else if (e.kind === "cancelled") restStatus();
    else if (e.kind === "offline" && !navigator.onLine) setStatus("offline");
    else { console.warn("[DriveSync]", e); setStatus("error", e.message); }
    return false;
  }).finally(() => { S.running = null; }).then(ok => { if (ok && queue.dirty) schedule(); return ok; });
}
const auto = () => S.ready && linked() && S.cfg.autoSync && !S.reauth && navigator.onLine;
function schedule() { clearTimeout(S.debounce); if (auto()) S.debounce = setTimeout(() => { if (auto()) S.running ? S.running.then(schedule) : run(); }, 3000); }
function wake() { if (document.visibilityState === "visible" && auto() && Date.now() - S.lastTry >= 15000) run(); }
function tick() { clearInterval(S.timer); S.timer = 0; if (document.visibilityState === "visible") S.timer = setInterval(() => { if (auto()) run(); }, 60000); }

/* ---------- 對外功能 ---------- */
async function connect() {
  if (!CLIENT_ID.test(S.cfg.clientId)) { toast("請先在設定填入正確的 OAuth 用戶端 ID"); openCard(); return false; }
  if (!navigator.onLine) { toast("目前離線，連上網路後再連結"); return false; }
  try { await requestToken(linked() ? "" : "select_account", 180000); }
  catch (e) { if (linked()) { S.reauth = !fresh(); restStatus(); } toast(e.message, 5000); return false; }
  if (!linked()) S.resolved = false;
  saveCfg({ connectedHint: true });
  if (S.running) await S.running;
  return finishManual(await run(true));
}
const finishManual = ok => { toast(ok ? "雲端同步完成" : S.detail || "這次沒有完成同步", ok ? 2500 : 5000); return ok; };
async function syncNow() {
  if (!linked() || !fresh()) return connect();
  if (S.running) await S.running;
  return finishManual(await run(true));
}
function resetCursor() { S.gen++; S.cursor = {}; S.resolved = false; try { ls.removeItem(KEYS.cursor); } catch (e) { } restStatus(); }
function disconnect() {
  const tk = S.token; clearTimeout(S.debounce); S.gen++; S.token = null; S.expiresAt = 0; S.reauth = false; saveCfg({ connectedHint: false }); restStatus();
  if (tk && window.google && google.accounts && google.accounts.oauth2) try { google.accounts.oauth2.revoke(tk, () => { }); } catch (e) { }
}
// 寫入前：標上裝置代碼；圖面另加修改時間
function stamp(sets) {
  for (const [store, values] of Object.entries(sets)) {
    if (store === "drawings") for (const d of values) { const t = S.tombs[drawingKey(d)]; d.updatedAt = stampAfter(Date.now(), [d.updatedAt, t && t.updatedAt].filter(Boolean).sort().pop()); d.deviceId = deviceId; }
    else if (store === "overlays") for (const x of values) { const old = PI.Ov.get(x.id); if (!old || old.updatedAt !== x.updatedAt) x.deviceId = deviceId; } // 只調顯示偏好不算修改
    else if (store === "photos" || store === "overrides" || store === "pins" || EXTRA.includes(store)) for (const x of values) x.deviceId = deviceId;
  }
}
/* 寫入後：記為待傳並排程上傳。meta 為 {values} 或 {deletedId}。
   同步寫回本機時直接用 Store.tx，不經過這裡，所以不會自己觸發自己。 */
function onLocalWrite(store, meta = {}) {
  const values = meta.values || []; let count = values.length || 1;
  if (store === "settings") { const r = splitNow(values, true); writeJson(ls, KEYS.settings, r.meta); if (!r.changed) return; count = 1; }
  else if (store === "records") count = 0; // 跟著點位一起算
  else if (store === "photos") { if (S.photos) for (const p of values) S.photos.set(p.id, stripPhoto(p)); }
  else if (store === "drawings") {
    if (meta.deletedId) {
      const d = PI.App.drawings.find(x => x.id === meta.deletedId); if (!d) return; // 匯入失敗的清理，不是使用者刪圖
      const id = drawingKey(d); if (!PI.App.drawings.some(x => x !== d && drawingKey(x) === id)) S.tombs[id] = { id, deleted: true, updatedAt: stampAfter(Date.now(), d.updatedAt), deviceId };
    } else for (const d of values) delete S.tombs[drawingKey(d)];
    saveTombs();
  } else if (!LISTS[store]) return;
  queue.mark(store, count); renderStatus(); schedule();
}

/* ---------- 畫面 ---------- */
const info = () => ({ pending: queue.pendingCount, lastSyncAt: S.cursor.lastSyncAt });
function renderStatus() {
  const text = statusText(S.status, info()), pill = $("syncStatusPill");
  if (pill) { pill.textContent = text; pill.dataset.state = S.status; pill.title = `Google 雲端自動同步狀態：${text}${S.detail ? "｜" + S.detail : ""}`; }
  if (!$("syncCard")) return;
  $("syncState").textContent = text + (S.detail ? `（${S.detail}）` : "");
  const last = S.cursor.lastSyncAt; $("syncInfo").textContent = `上次同步：${last ? PI.RecordsCore.localTime(last) : "尚未同步"}｜待傳：${queue.pendingCount} 筆｜本機代碼：${deviceId.slice(0, 8)}`;
  $("syncConnect").textContent = S.status === "needs_reauth" ? "重新連結 Google 雲端硬碟" : "連結 Google 雲端硬碟";
  $("syncNow").disabled = !linked() || S.status === "syncing"; $("syncOff").disabled = !linked();
}
function openCard() { PI.App.openSettings(); const c = $("syncCard"); if (c && c.scrollIntoView) c.scrollIntoView({ block: "start" }); }
function renderSettingsCard() {
  const text = (label, value, attrs, save) => h("div", { class: "row" }, h("label", {}, label), h("input", { type: "text", "aria-label": label, value, autocapitalize: "off", autocorrect: "off", spellcheck: "false", ...attrs, onchange: e => { e.target.value = save(e.target.value.trim()); } }));
  const box = h("div", {}, h("h3", {}, "Google 雲端自動同步"), h("div", { class: "card", id: "syncCard" },
    h("div", { class: "row" }, h("b", { id: "syncState" })), h("p", { class: "note", id: "syncInfo" }),
    text("用戶端 ID", S.cfg.clientId, { placeholder: "xxxx.apps.googleusercontent.com" }, v => {
      if (v === S.cfg.clientId) return v;
      if (v && !CLIENT_ID.test(v)) { toast("用戶端 ID 格式不對，應為 xxxx.apps.googleusercontent.com", 4000); return S.cfg.clientId; }
      disconnect(); resetCursor(); saveCfg({ clientId: v }); restStatus(); return v;
    }),
    text("同步資料夾", S.cfg.folderName, { maxlength: 100 }, v => { v = v || DEFAULT_FOLDER; if (v !== S.cfg.folderName) { saveCfg({ folderName: v }); resetCursor(); schedule(); } return v; }),
    h("label", { class: "row sync-auto" }, h("input", { type: "checkbox", checked: S.cfg.autoSync, onchange: e => { saveCfg({ autoSync: e.target.checked }); schedule(); } }), "自動同步（有變更時、回到畫面時、每 60 秒）"),
    h("div", { class: "row" }, h("button", { class: "pri", id: "syncConnect", onclick: connect }), h("button", { id: "syncNow", onclick: syncNow }, "立即同步"),
      h("button", { id: "syncOff", onclick: () => { disconnect(); toast("已中斷連結，本機資料都還在"); } }, "中斷連結"), h("button", { onclick: () => { resetCursor(); toast("已重設，下次會完整比對；本機資料都還在"); } }, "重設同步狀態")),
    h("p", { class: "note" }, "「中斷連結」和「重設同步狀態」都不會刪除本機的圖面、紀錄和照片。連結後，在一台裝置刪除的圖面或點位，其他裝置也會跟著刪除。"),
    h("details", {}, h("summary", {}, "首次設定教學（免費，約 3 分鐘）"), h("ol", { class: "note" }, [
      "前往 Google Cloud Console 建立專案並啟用 Google Drive API。",
      "在「OAuth 同意畫面」選「外部」，若維持測試模式，記得在「測試使用者」加入自己的 Google 帳號。",
      "建立「OAuth 用戶端 ID」→ 應用程式類型選「網頁應用程式」。",
      "在「已授權的 JavaScript 來源」填入：https://put1016il-maker.github.io（不可加結尾斜線 /）。",
      "複製產生的用戶端 ID 貼到上方欄位即可；本工具僅要求 drive.file 最小權限（只能存取本工具建立的資料夾，無法讀取您雲端硬碟其他檔案）。",
    ].map(t => h("li", {}, t))))));
  queueMicrotask(renderStatus); // 等卡片接到頁面上
  return box;
}

function init() {
  // 等 App 讀完本機資料（畫好模式分頁）才開始，否則啟動流程會用舊資料蓋掉同步結果
  if (!PI.App || !$("modeTabs").childElementCount) return void setTimeout(init, 100);
  const pill = $("syncStatusPill"); if (pill) pill.onclick = () => S.status === "needs_reauth" ? connect() : openCard();
  if (!PI.Store.db) return renderStatus(); // 無法使用本機儲存
  PI.Store.all("settings").then(rows => { writeJson(ls, KEYS.settings, splitNow(rows, false).meta); S.ready = true; restStatus(); if (auto()) run(); }).catch(e => setStatus("error", e.message));
  addEventListener("online", () => { restStatus(); if (auto()) run(); });
  addEventListener("offline", () => { if (!S.running) restStatus(); });
  addEventListener("focus", wake);
  document.addEventListener("visibilitychange", () => { tick(); wake(); });
  addEventListener("storage", e => { // 其他分頁的變更
    if (e.key === KEYS.queue) { S.stale = true; renderStatus(); } else if (e.key === KEYS.tombs) S.tombs = readJson(ls, KEYS.tombs, {});
    else if (e.key === KEYS.config) { const was = linked(); S.cfg = loadCfg(); if (was && !linked()) { S.gen++; S.token = null; } restStatus(); }
  });
  tick();
}

PI.DriveSync = { Core, connect, syncNow, disconnect, resetCursor, stamp, onLocalWrite, renderSettingsCard, get status() { return S.status; }, get queue() { return queue; } };
init();
})();
