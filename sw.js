const CACHE_NAME = "shengji-solo-v6";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./src/engine/cards.js",
  "./src/engine/patterns.js",
  "./src/engine/rules.js",
  "./src/engine/index.js",
  "./src/ai/tracker.js",
  "./src/ai/pimc.js",
  "./src/ai/bot.js",
  "./src/ai/index.js",
  "./src/i18n/strings.js",
  "./src/ui/app.js",
  "./src/ui/sound.js"
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS.map((url) => new Request(url, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith("shengji-solo-") && k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    caches.match(e.request).then((cached) => cached || fetch(e.request))
  );
});
