// Personal Bill Service Worker：真离线缓存，vendor 独立长缓存，更新不打断当前操作
const CACHE_NAME = 'personal-bill-yrss-v30';
const CACHE_PREFIX = 'personal-bill-yrss-';
const VENDOR_CACHE = 'personal-bill-vendor-v1';
const PRECACHE = [
  './index.html',
  './app.css',
  './app.js',
  './manifest.json',
  './icons/icon-192.svg',
  './icons/icon-512.svg'
];
const VENDOR_PRECACHE = [
  './vendor/chart.umd.min.js',
  './vendor/xlsx.full.min.js'
];
const PRECACHE_PATHS = new Set(PRECACHE.map((u) => new URL(u, self.location.href).pathname));
const VENDOR_PATHS = new Set(VENDOR_PRECACHE.map((u) => new URL(u, self.location.href).pathname));

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(Promise.all([
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(PRECACHE.map((url) =>
        fetch(url + '?v=30', { cache: 'reload' }).then((res) => {
          if (!res.ok) throw new Error('precache failed: ' + url);
          return cache.put(url, res);
        })
      ))
    ),
    caches.open(VENDOR_CACHE).then((cache) =>
      Promise.all(VENDOR_PRECACHE.map((url) =>
        cache.match(url).then((hit) => {
          if (hit) return hit;
          return fetch(url).then((res) => {
            if (!res.ok) throw new Error('vendor precache failed: ' + url);
            return cache.put(url, res);
          });
        })
      ))
    )
  ]));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys
        .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
        .map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    const netPromise = fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
      }
      return res;
    });
    event.waitUntil(netPromise.catch(() => {}));
    event.respondWith((async () => {
      const cached = await caches.match('./index.html');
      if (!cached) return netPromise;
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(cached), 800);
      });
      try {
        return await Promise.race([
          netPromise.then((res) => {
            clearTimeout(timer);
            return (res && res.ok) ? res : cached;
          }).catch(() => {
            clearTimeout(timer);
            return cached;
          }),
          timeout
        ]);
      } catch (e) {
        clearTimeout(timer);
        return cached;
      }
    })());
    return;
  }
  // 带版本参数的预缓存请求直连网络，防旧 SW 用 ignoreSearch 喂回旧文件
  if (url.searchParams.has('v')) return;

  // vendor 静态库：独立缓存优先，跨版本复用不重复下载
  if (VENDOR_PATHS.has(url.pathname)) {
    event.respondWith(
      caches.open(VENDOR_CACHE).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => Response.error());
      })
    );
    return;
  }

  // 仅白名单应用静态资源走 stale-while-revalidate 并写入缓存，防止缓存投毒/膨胀
  if (!PRECACHE_PATHS.has(url.pathname)) return;
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      return cached || network.then((res) => res || Response.error());
    })
  );
});
