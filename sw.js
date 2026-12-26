const CACHE_NAME = "offchat-web-v1.9";
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.json",
  "./assets/icon.svg",
  "./src/styles.css",
  "./src/app.js",
  "./src/crypto.js",
  "./src/net.js",
  "./src/flasher.js",
  "./downloads/offchat-apk-qr.png",
  "./sketches/offchat_esp32_wifi_tcp.ino",
  "./sketches/offchat_esp32_ble_nus.ino",
  "./sketches/offchat_esp32_espnow.ino",
  "./sketches/offchat_esp32_nrf24.ino",
  "./sketches/offchat_esp32_lora_sx1278.ino",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Skip cross-origin (Firebase, CDNs, fonts) and large APK binary
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith(".apk")) return;

  // Network-first with cache fallback so edits show immediately while staying offline-capable
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match("./index.html")))
  );
});
