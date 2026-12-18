const CACHE_NAME = 'family-gallery-shell-v28';
const SHELL_ASSETS = [
  './',
  './index.html',
  './theme-init.js?v=35',
  './style.css?v=35',
  './vendor/supabase.min.js?v=35',
  './config.js?v=35',
  './app.js?v=35',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL_ASSETS)).catch(() => { })
  );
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

  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Network-first for app shell so updates apply online while keeping offline boot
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

self.addEventListener('push', event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : '' };
  }
  const title = payload.title || 'Family gallery';
  const body = payload.body || 'New family update';
  const data = {
    url: payload.url || './',
    tab: payload.tab || 'gallery',
    peerId: payload.peerId || null,
    photoId: payload.photoId || null,
    requests: Boolean(payload.requests)
  };
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: payload.tag || 'family-gallery-alert',
      renotify: true,
      data
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const raw = event.notification.data || {};
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const data = {
    url: './',
    tab: raw.tab === 'chats' ? 'chats' : 'gallery',
    peerId: typeof raw.peerId === 'string' && uuidRe.test(raw.peerId) ? raw.peerId : null,
    photoId: typeof raw.photoId === 'string' && uuidRe.test(raw.photoId) ? raw.photoId : null,
    requests: Boolean(raw.requests)
  };
  let targetUrl = new URL('./', self.location.origin);
  try {
    const parsed = new URL(typeof raw.url === 'string' ? raw.url : './', self.location.origin);
    if (parsed.origin === self.location.origin) {
      targetUrl = parsed;
      data.url = parsed.pathname + parsed.search;
    }
  } catch { }
  if (data.tab) targetUrl.searchParams.set('tab', data.tab);
  if (data.peerId) targetUrl.searchParams.set('peer', data.peerId);
  if (data.photoId) targetUrl.searchParams.set('photo', data.photoId);
  if (data.requests) targetUrl.searchParams.set('requests', '1');

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          client.postMessage({ type: 'fg_notif_open', data });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl.toString());
    })
  );
});
