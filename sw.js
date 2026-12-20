const CACHE_NAME = 'family-gallery-shell-v30';
const SHELL_ASSETS = [
  './',
  './index.html',
  './theme-init.js?v=37',
  './style.css?v=37',
  './vendor/supabase.min.js?v=37',
  './config.js?v=37',
  './app.js?v=37',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];
const MAX_SHARE_FILES = 20;
const MAX_SHARE_FILE_BYTES = 26214400;
const ALLOWED_SHARE_VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);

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
  if (request.method === 'POST' && url.origin === self.location.origin && request.mode === 'navigate') {
    const scopeRoot = new URL('./', self.location.href).pathname;
    if (url.pathname === scopeRoot || url.pathname === `${scopeRoot}index.html`) {
      event.respondWith((async () => {
        try {
          const form = await request.formData();
          const files = form.getAll('media')
            .filter(f => {
              if (!f || typeof f.arrayBuffer !== 'function') return false;
              if (typeof f.size === 'number' && f.size > MAX_SHARE_FILE_BYTES) return false;
              const t = String(f.type || '').toLowerCase();
              return !t || t.startsWith('image/') || ALLOWED_SHARE_VIDEO_TYPES.has(t);
            })
            .slice(0, MAX_SHARE_FILES);
          const serialized = [];
          for (const f of files) {
            const buffer = await f.arrayBuffer();
            if (buffer.byteLength > MAX_SHARE_FILE_BYTES) continue;
            serialized.push({
              name: String(f.name || `shared-${Date.now()}.jpg`).slice(0, 120),
              type: String(f.type || 'image/jpeg').slice(0, 64),
              lastModified: Number(f.lastModified) || Date.now(),
              buffer
            });
          }
          const caption = [form.get('title'), form.get('text')]
            .map(v => (typeof v === 'string' ? v.trim() : ''))
            .filter(Boolean)
            .join(' — ')
            .slice(0, 300);
          await saveSharedPayload({ files: serialized, caption, savedAt: Date.now() });
        } catch { }
        return Response.redirect('./?shared=1', 303);
      })());
      return;
    }
  }

  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  const isSafeCacheUrl = !url.search || /^\?v=\d+$/.test(url.search);

  // Network-first for app shell so updates apply online while keeping offline boot
  event.respondWith(
    fetch(request)
      .then(res => {
        if (res && res.ok && res.type === 'basic' && isSafeCacheUrl) {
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
  const title = (typeof payload.title === 'string' && payload.title.trim() ? payload.title : 'Family gallery').slice(0, 120);
  const body = (typeof payload.body === 'string' && payload.body.trim() ? payload.body : 'New family update').slice(0, 240);
  const tag = (typeof payload.tag === 'string' && payload.tag.trim() ? payload.tag : 'family-gallery-alert').slice(0, 100);
  const data = {
    url: typeof payload.url === 'string' ? payload.url : './',
    tab: payload.tab === 'chats' ? 'chats' : 'gallery',
    peerId: typeof payload.peerId === 'string' ? payload.peerId : null,
    photoId: typeof payload.photoId === 'string' ? payload.photoId : null,
    requests: Boolean(payload.requests)
  };
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag,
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
        let sameOrigin = false;
        try { sameOrigin = new URL(client.url).origin === self.location.origin; } catch { }
        if (sameOrigin && 'focus' in client) {
          client.postMessage({ type: 'fg_notif_open', data });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl.toString());
    })
  );
});
