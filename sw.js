const CACHE_NAME = "pubg-ive-calc-v47";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css?v=47",
  "./app.js?v=47",
  "./news.json",
  "./news-summary.json",
  "./manifest.webmanifest?v=18",
  "./ive-touch-icon-180.png",
  "./ive-icon-192.png",
  "./ive-icon-512.png",
  "./ive-favicon-32.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      // Optional files (news-summary.json may not exist yet) must not break the install.
      Promise.all(ASSETS.map((url) => cache.add(url).catch(() => {})))
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith("pubg-ive-calc-") && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// How long to wait for the network before serving a cached copy. Offline
// requests can otherwise hang for several seconds before rejecting.
const NETWORK_TIMEOUT_MS = 1500;

// Network-first with a cache fallback. Online this keeps the app and news
// fresh; offline (or on a dead connection) the cached copy wins quickly.
async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);

  const network = fetch(request).then(async (res) => {
    if (res && res.ok) {
      const copy = res.clone();
      try {
        await cache.put(request, copy);
      } catch {}
    }
    return res;
  });

  if (!cached) {
    try {
      return await network;
    } catch {
      return (await cache.match("./index.html")) || Response.error();
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const timer = setTimeout(() => finish(cached), NETWORK_TIMEOUT_MS);

    network
      .then((res) => {
        clearTimeout(timer);
        finish(res);
      })
      .catch(() => {
        clearTimeout(timer);
        finish(cached);
      });
  });
}

// Never cache cross-origin API calls (e.g. api.github.com).
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(networkFirst(event.request));
});
