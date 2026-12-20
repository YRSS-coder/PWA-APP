// Personal Bill Service Worker：真离线缓存，更新需用户确认
const CACHE_NAME = 'personal-bill-yrss-v11';
const CACHE_PREFIX = 'personal-bill-yrss-';
const PRECACHE = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './manifest.json',
  './icons/icon-192.svg',
  './icons/icon-512.svg',
  './vendor/chart.umd.min.js',
  './vendor/xlsx.full.min.js'
];

self.addEventListener('install', (event) => {
  // 立即激活新版：更新检查发生在页面加载时，此时用户还没开始编辑，
  // 自动刷新一次比弹窗确认更可靠（也避免更新提示被开屏层遮挡）。
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(PRECACHE.map((url) =>
        fetch(url + '?v=11', { cache: 'reload' }).then((res) => {
          if (!res.ok) throw new Error('precache failed: ' + url);
          return cache.put(url, res);
        })
      ))
    )
  );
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
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }
  // 带版本参数的预缓存请求直连网络，防旧 SW 用 ignoreSearch 喂回旧文件
  if (url.searchParams.has('v')) return;

  // 静态资源：stale-while-revalidate（先缓存秒开，后台更新）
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
