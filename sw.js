const CACHE_NAME = 'family-gallery-shell-v10';
const SUPABASE_CDN = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
const SHELL_ASSETS = [
  './',
  './index.html',
  './style.css?v=17',
  './config.js?v=17',
  './app.js?v=17',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(SHELL_ASSETS).catch(() => { });
      const cdnRes = await fetch(SUPABASE_CDN, { mode: 'cors' }).catch(() => null);
      if (cdnRes && cdnRes.ok) await cache.put(SUPABASE_CDN, cdnRes);
    } catch { }
  })());
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function openShareDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('fg-share-db', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('shares')) {
        req.result.createObjectStore('shares');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveSharedPayload(payload) {
  const db = await openShareDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('shares', 'readwrite');
    tx.objectStore('shares').put(payload, 'pending');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);

  // Intercept Android PWA Share Target POST and redirect back into the app
  if (request.method === 'POST' && url.origin === self.location.origin) {
    event.respondWith((async () => {
      try {
        const form = await request.formData();
        const files = form.getAll('media').filter(f => f && typeof f.arrayBuffer === 'function');
        const serialized = await Promise.all(files.map(async f => ({
          name: f.name || `shared-${Date.now()}.jpg`,
          type: f.type || 'image/jpeg',
          lastModified: f.lastModified || Date.now(),
          buffer: await f.arrayBuffer()
        })));
        const caption = [form.get('title'), form.get('text')]
          .map(v => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean)
          .join(' — ');
        await saveSharedPayload({ files: serialized, caption, savedAt: Date.now() });
      } catch { }
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }

  const isLocalGet = request.method === 'GET' && url.origin === self.location.origin;
  const isSupabaseLib = request.method === 'GET' && url.href === SUPABASE_CDN;
  if (!isLocalGet && !isSupabaseLib) return;

  // Network-first for app shell + Supabase client so updates apply online while keeping offline boot
  event.respondWith(
    fetch(request)
      .then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(request, copy)).catch(() => { });
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(request);
        if (hit) return hit;
        if (request.mode === 'navigate') {
          return (await caches.match('./index.html')) || (await caches.match('./'));
        }
        return Response.error();
      })
  );
});
