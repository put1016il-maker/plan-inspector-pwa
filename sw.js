/* 平面圖查驗工具 PWA：離線優先 Service Worker，只處理同源請求，不連任何外部網址 */
"use strict";
const CACHE = "plan-inspector-pwa-v4";
const PRECACHE = ["./", "./index.html", "./report_export.js", "./drive_sync.js", "./manifest.json", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (e) => {
  // cache: "reload" 略過瀏覽器的 HTTP 快取，避免把舊的 index.html 存進新版
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  // 清掉 plan-inspector-pwa-v1 和其他所有舊版快取
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k.startsWith("plan-inspector-pwa-")).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // 非同源一律不處理：accounts.google.com 與 googleapis.com 永不攔截、永不快取
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && res.ok && res.type === "basic") cache.put(req, res.clone());
        return res;
      } catch (err) {
        if (req.mode === "navigate") {
          const fallback = await cache.match("./index.html");
          if (fallback) return fallback;
        }
        return new Response("offline", { status: 503, statusText: "offline" });
      }
    })
  );
});
