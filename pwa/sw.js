/* Viu Live TV PWA service worker: offline app shell, network for data. */
const CACHE = "viu-live-tv-v12";
const SHELL = [
  "/",
  "/index.html",
  "/style.css?v=11",
  "/app.js?v=11",
  "/manifest.webmanifest",
  "/vendor/hls.min.js?v=11"
];
const OPTIONAL = [
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/maskable-512.png",
  "/icons/apple-touch-icon.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      await cache.addAll(SHELL);
      await Promise.all(OPTIONAL.map((url) =>
        cache.add(url).catch(() => { /* optional icon missing */ })));
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith("viu-live-tv-") && k !== CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/proxy/")) {
    return;
  }
  if (event.request.mode === "navigate") {
    const isAppRoute = url.pathname === "/" || url.pathname === "/index.html";
    if (!isAppRoute) return;
    const network = fetch(event.request).then(async (resp) => {
      const type = resp.headers.get("content-type") || "";
      if (resp.ok && type.includes("text/html")) {
        const copy = resp.clone();
        const cache = await caches.open(CACHE);
        await cache.put("/index.html", copy);
        return resp;
      }
      if (resp.status >= 500) {
        const cache = await caches.open(CACHE);
        const cached = await cache.match("/index.html");
        if (cached) return cached;
      }
      return resp;
    }).catch(async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match("/index.html")) ||
        new Response("Offline", { status: 503 });
    });
    event.respondWith(network);
    event.waitUntil(network.catch(() => {}));
    return;
  }
  const work = caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(event.request);
    const network = fetch(event.request).then(async (resp) => {
      if (resp.ok) {
        try { await cache.put(event.request, resp.clone()); } catch (e) {}
      }
      return resp;
    }).catch(() => cached || new Response("", { status: 503 }));
    if (cached) {
      event.waitUntil(network.catch(() => {}));
      return cached;
    }
    return network;
  });
  event.respondWith(work);
});
