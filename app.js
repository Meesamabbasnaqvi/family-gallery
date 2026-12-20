const $ = id => document.getElementById(id);
const PAGE = 40;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const SIGNED_URL_TTL = 3600;
const SIGNED_REFRESH_MS = 45 * 60 * 1000;
const MEDIA_CACHE_DB = 'fg-media-cache';
const MEDIA_CACHE_VERSION = 2;
const MAX_CACHED_BLOBS = 500;
const cleanedSnapKeys = new Set();
let outboxFlushing = false;
let capOnline = null;

const THEMES = {
  indigo: { label: 'Gallery Indigo', meta: '#4f46e5' },
  midnight: { label: 'Dark Studio', meta: '#0d1017' },
  sunset: { label: 'Sunset Coral', meta: '#e04f33' },
  ocean: { label: 'Ocean Sky', meta: '#0284c7' }
};

function applyTheme(themeId, persist = true) {
  const id = Object.prototype.hasOwnProperty.call(THEMES, themeId) ? themeId : 'indigo';
  if (typeof document !== 'undefined') {
    if (document.documentElement?.dataset) document.documentElement.dataset.theme = id;
    const meta = document.querySelector?.('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEMES[id].meta);
  }
  const label = $('themeActiveLabel');
  if (label) label.textContent = THEMES[id].label;
  const picker = $('themePicker');
  if (picker?.querySelectorAll) {
    picker.querySelectorAll('[data-theme]').forEach(btn => {
      const active = btn.dataset.theme === id;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  if (persist) storeSet('fg_theme', id);
  return id;
}

const isNativeCap = () => Boolean(typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.());
const nativeFs = () => (isNativeCap() ? window.Capacitor?.Plugins?.Filesystem || null : null);
const nativeNet = () => (isNativeCap() ? window.Capacitor?.Plugins?.Network || null : null);
const isAppOffline = () => capOnline === false || (typeof navigator !== 'undefined' && navigator.onLine === false);
const isLocalMediaUrl = url => Boolean(url && (url.startsWith('blob:') || url.includes('/_capacitor_file_/') || url.startsWith('capacitor://')));

function nativeMediaPath(ownerId, storageKey) {
  return `fg-media/${ownerId}/${String(storageKey || '').replace(/^\/+/, '')}`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const idx = s.indexOf(',');
      resolve(idx !== -1 ? s.slice(idx + 1) : s);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to encode file.'));
    reader.readAsDataURL(blob);
  });
}

async function nativeGetCachedUrlsMap(ownerId, keys) {
  const map = new Map();
  const fs = nativeFs();
  const convert = typeof window !== 'undefined' ? window.Capacitor?.convertFileSrc : null;
  if (!fs || !convert || !ownerId) return map;
  await Promise.all([...new Set(keys.filter(Boolean))].map(async key => {
    const path = nativeMediaPath(ownerId, key);
    try {
      await fs.stat({ path, directory: 'DATA' });
      const { uri } = await fs.getUri({ path, directory: 'DATA' });
      if (uri) map.set(key, convert(uri));
    } catch { }
  }));
  return map;
}

async function nativeWriteBlob(ownerId, storageKey, blob) {
  const fs = nativeFs();
  if (!fs || !ownerId || !storageKey || !blob) return false;
  try {
    const data = await blobToBase64(blob);
    await fs.writeFile({ path: nativeMediaPath(ownerId, storageKey), data, directory: 'DATA', recursive: true });
    return true;
  } catch {
    return false;
  }
}

async function nativeDeleteKeys(ownerId, keys) {
  const fs = nativeFs();
  if (!fs || !ownerId) return;
  await Promise.all([...new Set(keys.filter(Boolean))].map(key =>
    Promise.resolve(fs.deleteFile({ path: nativeMediaPath(ownerId, key), directory: 'DATA' })).catch(() => { })
  ));
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIDEO_EXT = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
const ALLOWED_MEDIA_EXTS = new Set(['jpg', 'jpeg', 'mp4', 'webm', 'mov']);
const CAM_FILTERS = {
  none: 'none',
  warm: 'sepia(0.32) saturate(1.4) brightness(1.06)',
  vivid: 'saturate(1.65) contrast(1.12) brightness(1.04)',
  cool: 'brightness(1.04) contrast(1.06) saturate(1.12) hue-rotate(18deg)',
  rose: 'sepia(0.18) saturate(1.45) hue-rotate(-24deg) brightness(1.05)',
  retro: 'contrast(1.08) sepia(0.22) hue-rotate(-8deg) saturate(1.18)',
  fade: 'brightness(1.09) contrast(0.86) saturate(0.85) sepia(0.12)',
  cinema: 'contrast(1.28) saturate(0.88) brightness(0.95) sepia(0.15)',
  bw: 'grayscale(1) contrast(1.22)'
};

let sb;
let me = null;
let myProfile = null;
let families = [];
let family = null;
let names = {};
let shown = 0;
let startSeq = 0;
let galleryReq = 0;
let activeLightboxIdx = -1;
let uploadCancelled = false;
let editingProfile = false;
let previewUrls = [];
let pendingFiles = [];
let camStream = null;
let camFacing = 'environment';
let camMirrored = false;
let camCapturedFile = null;
let camPreviewUrl = null;
let camRawCanvas = null;
let camFilter = 'none';
let camSticker = '';
let camStickerPos = { x: 0.5, y: 0.28 };
let installPromptEvent = null;
let hasPendingShare = false;
let ssOrder = [];
let ssIndex = 0;
let ssPlaying = true;
let ssShuffle = false;
let ssTimer = null;
let ssSeq = 0;

const galleryPhotos = [];
const renderedIds = new Set();
const fullUrlCache = new Map();
const blobObjectUrls = new Map();
const thumbIssuedAt = new Map();
const missingThumbs = new Set();
const retriedIds = new Set();
const reactionState = new Map();

let activeTab = 'gallery';
let camMode = 'snap';
let camSnapMaxViews = 1;
let camTargetPeerId = null;
let chatChannel = null;
let activeChatId = null;
let activeChatPeerId = null;
let chatThreadReq = 0;
let chatThreadMessages = [];
const chatPeersData = [];
let activeSnapMsg = null;
let snapTimerInterval = null;
let snapSecondsLeft = 0;
let snapBlobUrl = null;
let pendingNotifTarget = null;
let passwordRecoveryMode = false;
let swRegisterPromise = null;
let pushSubState = 'idle'; // 'idle' | 'syncing' | 'active' | 'live-only'
const recentNotifEvents = new Map();
const seenJoinReqAt = new Map();

const storeGet = key => { try { return localStorage.getItem(key); } catch { return null; } };
const storeSet = (key, val) => { try { val ? localStorage.setItem(key, val) : localStorage.removeItem(key); } catch { } };

function urlBase64ToUint8Array(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function uint8ArraysEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getVapidPublicKey() {
  return typeof VAPID_PUBLIC_KEY === 'string' ? VAPID_PUBLIC_KEY.trim() : '';
}

function isNotifySupported() {
  return !isNativeCap() && typeof Notification !== 'undefined';
}

function updateNotifyUI(pushSubscribed = null) {
  if (typeof pushSubscribed === 'boolean') {
    pushSubState = pushSubscribed ? 'active' : 'idle';
  }
  const row = $('notifyRow');
  const btn = $('notifyBtn');
  const status = $('notifyStatus');
  if (!row || !btn || !status) return;
  if (!isNotifySupported()) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  const perm = Notification.permission;
  const enabled = perm === 'granted' && storeGet('fg_notify') !== 'off';
  if (perm === 'denied') {
    btn.textContent = 'Alerts blocked';
    btn.disabled = true;
    status.textContent = 'Blocked in browser';
    return;
  }
  btn.disabled = false;
  if (enabled) {
    btn.textContent = 'Disable alerts';
    if (pushSubState === 'active') status.textContent = 'On (Push + Live)';
    else if (!getVapidPublicKey()) status.textContent = 'On (Live)';
    else if (pushSubState === 'live-only') status.textContent = 'On (Live only)';
    else status.textContent = 'On (Syncing push...)';
  } else {
    btn.textContent = 'Enable alerts';
    status.textContent = 'Off';
  }
}

async function getSwReg() {
  if (isNativeCap() || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    if (swRegisterPromise) await swRegisterPromise.catch(() => null);
    const reg = (await navigator.serviceWorker.getRegistration?.('./')) || null;
    if (reg?.active) return reg;
    if (navigator.serviceWorker.ready) {
      const readyReg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise(resolve => setTimeout(() => resolve(null), 8000))
      ]);
      if (readyReg) return readyReg;
    }
    return reg;
  } catch {
    return null;
  }
}

async function syncPushSubscription() {
  if (!isNotifySupported() || Notification.permission !== 'granted' || storeGet('fg_notify') === 'off') {
    pushSubState = 'idle';
    updateNotifyUI(false);
    return false;
  }
  const vapid = getVapidPublicKey();
  if (!vapid || typeof PushManager === 'undefined' || !me || !sb) {
    pushSubState = vapid ? 'live-only' : 'idle';
    updateNotifyUI();
    return false;
  }
  pushSubState = 'syncing';
  updateNotifyUI();
  const reg = await getSwReg();
  if (!reg?.pushManager || !reg?.active) {
    pushSubState = 'live-only';
    updateNotifyUI();
    return false;
  }
  try {
    const appKey = urlBase64ToUint8Array(vapid);
    let sub = await reg.pushManager.getSubscription();
    if (sub?.options?.applicationServerKey) {
      const rawKey = sub.options.applicationServerKey;
      const existingKey = rawKey instanceof Uint8Array
        ? rawKey
        : new Uint8Array(ArrayBuffer.isView(rawKey) ? rawKey.buffer : rawKey);
      if (!uint8ArraysEqual(existingKey, appKey)) {
        await sub.unsubscribe().catch(() => { });
        sub = null;
      }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey
      });
    }
    const upsertSub = async pushSub => {
      const json = pushSub?.toJSON?.() || {};
      const p256dh = json.keys?.p256dh || '';
      const auth = json.keys?.auth || '';
      if (!pushSub?.endpoint || !p256dh || !auth) return false;
      await run(
        sb.from('push_subscriptions').upsert(
          {
            user_id: me.id,
            endpoint: pushSub.endpoint,
            p256dh,
            auth,
            user_agent: (typeof navigator !== 'undefined' ? navigator.userAgent : '').slice(0, 200),
            updated_at: new Date().toISOString()
          },
          { onConflict: 'endpoint' }
        )
      );
      return true;
    };

    let saved = false;
    try {
      saved = await upsertSub(sub);
    } catch {
      // If a previous account on this browser still owns this endpoint row, rotate to a fresh endpoint
      await sub.unsubscribe().catch(() => { });
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey
      });
      saved = await upsertSub(sub);
    }
    if (saved) {
      pushSubState = 'active';
      updateNotifyUI(true);
      return true;
    }
  } catch { }
  pushSubState = 'live-only';
  updateNotifyUI();
  return false;
}

async function removePushSubscription() {
  pushSubState = 'idle';
  const reg = await getSwReg();
  if (!reg?.pushManager) {
    updateNotifyUI(false);
    return;
  }
  try {
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe().catch(() => { });
      if (endpoint && sb && me) {
        await Promise.resolve(sb.from('push_subscriptions').delete().eq('endpoint', endpoint)).catch(() => { });
      }
    }
  } catch { }
  updateNotifyUI(false);
}

async function toggleNotifications() {
  if (!isNotifySupported()) return;
  if (Notification.permission === 'denied') {
    say('Notifications are blocked in your browser site settings.', true);
    updateNotifyUI(false);
    return;
  }
  const currentlyOn = Notification.permission === 'granted' && storeGet('fg_notify') !== 'off';
  if (currentlyOn) {
    storeSet('fg_notify', 'off');
    await removePushSubscription();
    say('Notifications turned off.');
    return;
  }
  const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (perm !== 'granted') {
    updateNotifyUI(false);
    say('Notification permission was not granted.', true);
    return;
  }
  storeSet('fg_notify', 'on');
  const pushOk = await syncPushSubscription();
  say(
    pushOk
      ? 'Push notifications enabled — you will get alerts even when the app is closed.'
      : (getVapidPublicKey()
        ? 'Live alerts enabled (Web Push subscription could not register on this browser).'
        : 'Live alerts enabled while app is open. Add VAPID_PUBLIC_KEY in config.js and deploy send-push for closed-app alerts.')
  );
}

function recordNotifEvent(eventId) {
  if (!eventId) return;
  const now = Date.now();
  for (const [k, ts] of recentNotifEvents) {
    if (now - ts > 60000) recentNotifEvents.delete(k);
  }
  recentNotifEvents.set(String(eventId), now);
}

function hasRecentNotifEvent(eventId) {
  if (!eventId) return false;
  const ts = recentNotifEvents.get(String(eventId));
  if (!ts) return false;
  if (Date.now() - ts > 60000) {
    recentNotifEvents.delete(String(eventId));
    return false;
  }
  return true;
}

function shouldSuppressNotification({ tab = 'gallery', peerId = null, photoId = null, requests = false, familyId = null }) {
  const visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
  if (!visible || !$('app') || $('app').hidden) return false;
  if (familyId && family?.id && familyId !== family.id) return false;
  const modalOpen = Boolean(
    $('cameraDialog')?.open ||
    $('snapDialog')?.open ||
    $('slideshowDialog')?.open ||
    $('uploadDialog')?.open ||
    $('memberProfileDialog')?.open
  );
  if ($('lightbox')?.open) {
    const activePhoto = activeLightboxIdx >= 0 ? galleryPhotos[activeLightboxIdx] : null;
    return Boolean(photoId && activePhoto?.id === photoId && !modalOpen);
  }
  if (modalOpen) return false;
  if (tab === 'chats') {
    const threadVisible = typeof window === 'undefined' || window.innerWidth > 720 || $('chatsView')?.classList.contains('in-thread');
    return Boolean(activeTab === 'chats' && peerId && activeChatPeerId === peerId && threadVisible);
  }
  return Boolean(tab === 'gallery' && !photoId && !requests && activeTab === 'gallery');
}

async function handlePushShownFromSw(data) {
  if (!data) return;
  if (data.eventId) recordNotifEvent(data.eventId);
  if (shouldSuppressNotification(data) && data.tag) {
    const reg = await getSwReg();
    const list = await reg?.getNotifications?.({ tag: data.tag }).catch(() => []);
    for (const n of list || []) {
      if (!data.eventId || n.data?.eventId === data.eventId) n.close();
    }
  }
}

async function triggerLocalNotification({ title, body, tag, tab = 'gallery', peerId = null, photoId = null, familyId = null, requests = false, eventId = null }) {
  if (!isNotifySupported() || Notification.permission !== 'granted' || storeGet('fg_notify') === 'off') return;
  if (shouldSuppressNotification({ tab, peerId, photoId, requests, familyId })) return;
  if (hasRecentNotifEvent(eventId)) return;
  if (eventId) recordNotifEvent(eventId);
  const resolvedTag = tag || `fg-${Date.now()}`;
  const data = { url: './', tab, peerId, photoId, familyId: familyId || family?.id || null, requests, eventId };
  try {
    const reg = await getSwReg();
    if (reg?.active && reg?.showNotification) {
      if (eventId && typeof reg.getNotifications === 'function') {
        const existing = await reg.getNotifications({ tag: resolvedTag }).catch(() => []);
        if (existing.some(n => n.data?.eventId === eventId)) return;
      }
      await reg.showNotification(title, {
        body,
        icon: './icons/icon-192.png',
        badge: './icons/icon-192.png',
        tag: resolvedTag,
        renotify: true,
        data
      });
      return;
    }
  } catch { }
  try {
    const n = new Notification(title, { body, icon: './icons/icon-192.png', tag: resolvedTag });
    n.onclick = () => {
      try { window.focus?.(); } catch { }
      handleNotificationTarget(data).catch(() => { });
      n.close();
    };
  } catch { }
}

async function handleNotificationTarget(target) {
  if (!target) return;
  if (!family || !me || $('app')?.hidden) {
    pendingNotifTarget = target;
    return;
  }
  if (target.familyId && UUID_RE.test(target.familyId) && family.id !== target.familyId) {
    const targetFam = families.find(f => f.id === target.familyId);
    if (targetFam) {
      family = targetFam;
      if ($('familySelect')) $('familySelect').value = targetFam.id;
      pendingNotifTarget = { ...target, familyId: null };
      await enterFamily().catch(() => { });
      return;
    }
  }
  if (target.requests) {
    setMenuOpen(true);
    if ($('manageFamily')) $('manageFamily').open = true;
    await refreshPendingRequests().catch(() => { });
    return;
  }
  if (target.tab === 'chats') {
    switchAppTab('chats', false);
    if (target.peerId) {
      await openDmWith(target.peerId).catch(() => { });
    } else {
      await refreshChatList().catch(() => { });
    }
    return;
  }
  if (target.photoId) {
    switchAppTab('gallery', false);
    if (!galleryPhotos.some(p => p.id === target.photoId)) {
      await loadGallery(true, true).catch(() => { });
    }
    if (galleryPhotos.some(p => p.id === target.photoId)) {
      await openLightbox(target.photoId).catch(() => { });
    }
  }
}

function say(text, isError = false) {
  const el = $('msg');
  el.textContent = text;
  el.classList.toggle('error', Boolean(text && isError));
}

function uuid() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function authRedirectOptions() {
  if (typeof location !== 'undefined' && location.protocol?.startsWith('http')) {
    return { emailRedirectTo: location.origin + location.pathname };
  }
  return undefined;
}

function buildInviteLink(code) {
  if (!code) return '';
  if (typeof location !== 'undefined' && location.protocol?.startsWith('http')) {
    return `${location.origin}${location.pathname}?invite=${encodeURIComponent(code)}`;
  }
  return code;
}

function captureInviteFromUrl() {
  if (typeof location === 'undefined' || !location.search) return;
  const params = new URLSearchParams(location.search);
  const code = params.get('invite')?.trim();
  if (code && UUID_RE.test(code)) {
    storeSet('fg_pending_invite', code);
  }
  if (params.get('shared') === '1') {
    hasPendingShare = true;
  }
  const rawTab = params.get('tab');
  const tab = rawTab === 'chats' ? 'chats' : (rawTab === 'gallery' ? 'gallery' : null);
  const rawPeer = params.get('peer')?.trim();
  const peerId = rawPeer && UUID_RE.test(rawPeer) ? rawPeer : null;
  const rawPhoto = params.get('photo')?.trim();
  const photoId = rawPhoto && UUID_RE.test(rawPhoto) ? rawPhoto : null;
  const rawFamily = params.get('family')?.trim();
  const familyId = rawFamily && UUID_RE.test(rawFamily) ? rawFamily : null;
  const requests = params.get('requests') === '1';
  if (tab || peerId || photoId || familyId || requests) {
    pendingNotifTarget = { tab: tab || 'gallery', peerId, photoId, familyId, requests };
  }
  if ((code || params.has('shared') || rawTab || rawPeer || rawPhoto || rawFamily || params.has('requests')) && typeof history !== 'undefined' && typeof history.replaceState === 'function') {
    params.delete('invite');
    params.delete('shared');
    params.delete('tab');
    params.delete('peer');
    params.delete('photo');
    params.delete('family');
    params.delete('requests');
    const rest = params.toString();
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + (location.hash || ''));
  }
}

async function takeSharedPayloadFromDb() {
  if (typeof indexedDB === 'undefined') return null;
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('fg-share-db', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('shares')) req.result.createObjectStore('shares');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const payload = await new Promise((resolve, reject) => {
      const tx = db.transaction('shares', 'readwrite');
      const store = tx.objectStore('shares');
      const getReq = store.get('pending');
      getReq.onsuccess = () => {
        const val = getReq.result || null;
        if (val) store.delete('pending');
        if (val?.savedAt && Date.now() - val.savedAt > 3600000) {
          resolve(null);
          return;
        }
        resolve(val);
      };
      getReq.onerror = () => reject(getReq.error);
    });
    return payload;
  } finally {
    db.close();
  }
}

async function copyText(text, successMsg, fallbackLabel) {
  if (!text) return;
  if (navigator?.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    say(successMsg);
  } else {
    say(`${fallbackLabel}: ${text}`);
  }
}

function updateInviteDisplay() {
  const link = buildInviteLink(family?.invite_code);
  const label = link.includes('?invite=') ? 'Invite link' : 'Invite code';
  $('invite').textContent = `${label} (share only with family): ${link}`;
}

// Supabase returns errors instead of throwing them, so turn them into exceptions
async function run(request) {
  const { data, error } = await request;
  if (error) throw error;
  return data;
}

// Handle a form or button: block double taps and show any error
function on(el, event, fn) {
  el.addEventListener(event, async e => {
    e.preventDefault();
    const buttons = el.matches('button') ? [el] : [...el.querySelectorAll('button')];
    buttons.forEach(b => b.disabled = true);
    say('');
    try {
      await fn(e);
    } catch (err) {
      say(err?.message || 'Something went wrong.', true);
    } finally {
      buttons.forEach(b => b.disabled = false);
    }
  });
}

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function openMediaCacheDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(MEDIA_CACHE_DB, MEDIA_CACHE_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (!db.objectStoreNames.contains('blobs')) {
        const blobs = db.createObjectStore('blobs', { keyPath: 'key' });
        blobs.createIndex('savedAt', 'savedAt');
      }
      if (!db.objectStoreNames.contains('outbox')) {
        const outbox = db.createObjectStore('outbox', { keyPath: 'id' });
        outbox.createIndex('createdAt', 'createdAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(() => null);
}

function revokeBlobUrls() {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    for (const url of blobObjectUrls.values()) URL.revokeObjectURL(url);
  }
  blobObjectUrls.clear();
}

function getOrCreateBlobUrl(storageKey, blob) {
  if (!blob || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  if (blobObjectUrls.has(storageKey)) return blobObjectUrls.get(storageKey);
  const url = URL.createObjectURL(blob);
  blobObjectUrls.set(storageKey, url);
  return url;
}

async function cacheGetMeta(key) {
  const db = await openMediaCacheDb();
  if (!db) return null;
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('meta', 'readonly').objectStore('meta').get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

async function cacheSetMeta(key, value) {
  if (!me?.id) return;
  const db = await openMediaCacheDb();
  if (!db) return;
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch { } finally {
    db.close();
  }
}

async function cacheClearMeta() {
  const db = await openMediaCacheDb();
  if (!db) return;
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch { } finally {
    db.close();
  }
}

async function cacheGetBlobsMap(ownerId, keys) {
  const map = new Map();
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length || !ownerId) return map;
  const db = await openMediaCacheDb();
  if (!db) return map;
  try {
    await new Promise(resolve => {
      const store = db.transaction('blobs', 'readonly').objectStore('blobs');
      let remaining = unique.length;
      for (const storageKey of unique) {
        const req = store.get(`${ownerId}:${storageKey}`);
        req.onsuccess = () => {
          if (req.result?.blob) map.set(storageKey, req.result.blob);
          if (--remaining === 0) resolve();
        };
        req.onerror = () => { if (--remaining === 0) resolve(); };
      }
    });
  } catch { } finally {
    db.close();
  }
  return map;
}

async function getCachedUrlsMap(ownerId, keys) {
  const unique = [...new Set((keys || []).filter(Boolean))];
  if (!unique.length || !ownerId) return new Map();
  const urlMap = await nativeGetCachedUrlsMap(ownerId, unique);
  const remaining = unique.filter(k => !urlMap.has(k));
  if (remaining.length) {
    const blobMap = await cacheGetBlobsMap(ownerId, remaining);
    for (const [k, blob] of blobMap) {
      const u = getOrCreateBlobUrl(k, blob);
      if (u) urlMap.set(k, u);
    }
  }
  return urlMap;
}

async function cachePutBlob(ownerId, storageKey, blob) {
  if (!ownerId || me?.id !== ownerId || !storageKey || !blob || blob.size > MAX_IMAGE_BYTES) return;
  if (await nativeWriteBlob(ownerId, storageKey, blob)) return;
  const db = await openMediaCacheDb();
  if (!db) return;
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      const store = tx.objectStore('blobs');
      store.put({ key: `${ownerId}:${storageKey}`, ownerId, blob, savedAt: Date.now() });
      const countReq = store.count();
      countReq.onsuccess = () => {
        let excess = countReq.result - MAX_CACHED_BLOBS;
        if (excess <= 0) return;
        const curReq = store.index('savedAt').openCursor();
        curReq.onsuccess = () => {
          const cursor = curReq.result;
          if (!cursor || excess <= 0) return;
          store.delete(cursor.primaryKey);
          excess--;
          cursor.continue();
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch { } finally {
    db.close();
  }
}

async function cacheDeleteBlobs(ownerId, keys) {
  const unique = [...new Set(keys.filter(Boolean))];
  if (!ownerId || !unique.length) return;
  await nativeDeleteKeys(ownerId, unique);
  const db = await openMediaCacheDb();
  if (!db) return;
  try {
    await new Promise(resolve => {
      const tx = db.transaction('blobs', 'readwrite');
      const store = tx.objectStore('blobs');
      for (const k of unique) store.delete(`${ownerId}:${k}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch { } finally {
    db.close();
  }
}

async function clearShareCache() {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('fg-share-db', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('shares')) req.result.createObjectStore('shares');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      await new Promise(resolve => {
        const tx = db.transaction('shares', 'readwrite');
        tx.objectStore('shares').clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } finally {
      db.close();
    }
  } catch { }
}

async function clearMediaCache() {
  revokeBlobUrls();
  cleanedSnapKeys.clear();
  await clearShareCache();
  const fs = nativeFs();
  if (fs) {
    await Promise.resolve(fs.rmdir({ path: 'fg-media', directory: 'DATA', recursive: true })).catch(() => { });
  }
  const db = await openMediaCacheDb();
  if (!db) return;
  try {
    await new Promise(resolve => {
      const stores = ['meta', 'blobs', db.objectStoreNames.contains('outbox') ? 'outbox' : null].filter(Boolean);
      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore('meta').clear();
      tx.objectStore('blobs').clear();
      if (stores.includes('outbox')) tx.objectStore('outbox').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch { } finally {
    db.close();
  }
}

async function outboxAdd(item) {
  const db = await openMediaCacheDb();
  if (!db || !db.objectStoreNames.contains('outbox')) {
    db?.close();
    return false;
  }
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite');
      tx.objectStore('outbox').put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

async function outboxGetAll(ownerId) {
  const db = await openMediaCacheDb();
  if (!db || !db.objectStoreNames.contains('outbox')) {
    db?.close();
    return [];
  }
  try {
    const rows = await new Promise((resolve, reject) => {
      const req = db.transaction('outbox', 'readonly').objectStore('outbox').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    return rows
      .filter(r => !ownerId || r.ownerId === ownerId)
      .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

async function outboxRemove(id) {
  const db = await openMediaCacheDb();
  if (!db || !db.objectStoreNames.contains('outbox')) {
    db?.close();
    return;
  }
  try {
    await new Promise(resolve => {
      const tx = db.transaction('outbox', 'readwrite');
      tx.objectStore('outbox').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch { } finally {
    db.close();
  }
}

function cleanupConsumedSnaps(msgs) {
  if (!me || !Array.isArray(msgs) || !msgs.length) return;
  const toRemove = [];
  for (const m of msgs) {
    if (m.sender_id === me.id && m.kind === 'snap' && m.consumed && m.file_key && !cleanedSnapKeys.has(m.file_key)) {
      cleanedSnapKeys.add(m.file_key);
      toRemove.push(m.file_key);
    }
  }
  if (!toRemove.length) return;
  Promise.resolve(sb.storage.from('photos').remove(toRemove)).catch(() => {
    for (const k of toRemove) cleanedSnapKeys.delete(k);
  });
}

async function cacheImageFromUrl(ownerId, storageKey, url) {
  if (!ownerId || !storageKey || !url || isLocalMediaUrl(url) || typeof fetch !== 'function') return;
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const blob = await res.blob();
    if (blob.type?.startsWith('image/')) await cachePutBlob(ownerId, storageKey, blob);
  } catch { }
}

function unsubscribeChatRealtime() {
  if (chatChannel && typeof sb?.removeChannel === 'function') {
    Promise.resolve(sb.removeChannel(chatChannel)).catch(() => { });
  }
  chatChannel = null;
}

function clearSnapTimer() {
  if (snapTimerInterval) {
    clearInterval(snapTimerInterval);
    snapTimerInterval = null;
  }
}

function revokeSnapBlobUrl() {
  if (snapBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(snapBlobUrl);
  }
  snapBlobUrl = null;
}

function getSnapState(m) {
  const mine = m.sender_id === me?.id;
  const maxViews = m.max_views ?? (m.view_once ? 1 : null);
  const views = m.view_count || 0;
  const left = maxViews === null ? null : Math.max(0, maxViews - views);
  const expired = Boolean(m.consumed || (!mine && maxViews !== null && views >= maxViews));
  return { mine, maxViews, views, left, expired };
}

let navDepth = 0;
let handlingPop = false;
let skipNextPop = 0;

function getDesiredNavDepth() {
  if (!$('app') || $('app').hidden) {
    if (!$('setup')?.hidden && !$('cancelSetup')?.hidden) return 1;
    if (!$('profile')?.hidden && !$('cancelProfile')?.hidden) return 1;
    return 0;
  }
  let d = 0;
  if (activeTab === 'chats') {
    d = $('chatsView')?.classList.contains('in-thread') ? 2 : 1;
  }
  if ($('memberProfileDialog')?.open) d += 1;
  if ($('lightbox')?.open) d += ($('lbDrawer') && !$('lbDrawer').hidden) ? 2 : 1;
  else if ($('slideshowDialog')?.open) d += 1;
  else if ($('uploadDialog')?.open) d += 1;
  else if (!$('menuPanel')?.hidden) d += 1;
  if ($('cameraDialog')?.open) d += 1;
  if ($('snapDialog')?.open) d += 1;
  return d;
}

function syncNavHistory() {
  if (handlingPop || typeof history === 'undefined' || typeof history.pushState !== 'function') return;
  const target = getDesiredNavDepth();
  if (target > navDepth) {
    while (navDepth < target) {
      navDepth++;
      history.pushState({ fgDepth: navDepth }, '');
    }
  } else if (target < navDepth) {
    const diff = navDepth - target;
    navDepth = target;
    if (typeof history.go === 'function') {
      skipNextPop++;
      history.go(-diff);
    }
  }
}

function handleBackAction() {
  if ($('snapDialog')?.open) { closeSnapViewer(); return true; }
  if ($('cameraDialog')?.open) { closeCamera(); return true; }
  if ($('slideshowDialog')?.open) { closeSlideshow(); return true; }
  if ($('uploadDialog')?.open) { closeUploadDialog(); return true; }
  if ($('lightbox')?.open) {
    if ($('lbDrawer') && !$('lbDrawer').hidden) setLbDrawerOpen(false);
    else closeLightbox();
    return true;
  }
  if ($('memberProfileDialog')?.open) { closeMemberProfile(); return true; }
  if (!$('menuPanel')?.hidden) { setMenuOpen(false); return true; }
  if (!$('setup')?.hidden && !$('cancelSetup')?.hidden) {
    hideAllViews();
    $('app').hidden = false;
    return true;
  }
  if (!$('profile')?.hidden && !$('cancelProfile')?.hidden) {
    editingProfile = false;
    hideAllViews();
    $('app').hidden = false;
    return true;
  }
  if ($('app') && !$('app').hidden && activeTab === 'chats') {
    if ($('chatsView')?.classList.contains('in-thread')) {
      setChatThreadOpen(false);
      return true;
    }
    switchAppTab('gallery', false);
    return true;
  }
  return false;
}

function closeSnapViewer() {
  clearSnapTimer();
  const closing = activeSnapMsg;
  activeSnapMsg = null;
  const dlg = $('snapDialog');
  $('snapStage').replaceChildren();
  revokeSnapBlobUrl();
  $('snapMeta').textContent = '';
  $('snapTimer').textContent = '';
  if (dlg.open && typeof dlg.close === 'function') dlg.close();
  else dlg.open = false;

  if (closing && closing.sender_id !== me?.id) {
    const st = getSnapState(closing);
    if (st.maxViews !== null && st.views >= st.maxViews && !closing.consumed) {
      closing.consumed = true;
      renderChatMessages();
      Promise.resolve(sb.rpc('consume_snap', { msg_id: closing.id }))
        .then(() => refreshChatList())
        .catch(() => { });
      return;
    }
    renderChatMessages();
    refreshChatList().catch(() => { });
  } else if (closing) {
    renderChatMessages();
  }
  syncNavHistory();
}

function setChatThreadOpen(open) {
  const isOpen = Boolean(open);
  $('chatsView').classList.toggle('in-thread', isOpen);
  if (typeof document !== 'undefined') document.body?.classList?.toggle?.('in-chat-thread', isOpen);
  syncNavHistory();
}

function switchAppTab(tab, reload = true) {
  activeTab = tab === 'chats' ? 'chats' : 'gallery';
  const isChats = activeTab === 'chats';
  $('galleryTabBtn').classList.toggle('active', !isChats);
  $('chatsTabBtn').classList.toggle('active', isChats);
  $('galleryView').hidden = isChats;
  $('chatsView').hidden = !isChats;
  if (!isChats && typeof document !== 'undefined') {
    document.body?.classList?.remove?.('in-chat-thread');
  } else if (isChats && activeChatPeerId && $('chatsView').classList.contains('in-thread')) {
    if (typeof document !== 'undefined') document.body?.classList?.add?.('in-chat-thread');
  }
  syncNavHistory();
  if (isChats && reload && family && me) {
    refreshChatList().catch(err => say(err?.message || 'Failed to load chats.', true));
  }
}

function resetChatState() {
  unsubscribeChatRealtime();
  clearSnapTimer();
  revokeSnapBlobUrl();
  activeSnapMsg = null;
  const snapDlg = $('snapDialog');
  if (snapDlg.open) {
    $('snapStage').replaceChildren();
    if (typeof snapDlg.close === 'function') snapDlg.close();
    else snapDlg.open = false;
  }
  chatThreadReq++;
  activeChatId = null;
  activeChatPeerId = null;
  chatThreadMessages = [];
  chatPeersData.length = 0;
  $('chatList').replaceChildren();
  $('chatMessages').replaceChildren();
  $('chatActive').hidden = true;
  $('chatEmpty').hidden = false;
  $('chatEmpty').textContent = 'Select a family member to message or send a Snap.';
  setChatThreadOpen(false);
  $('chatBadge').hidden = true;
  $('chatBadge').textContent = '';
  switchAppTab('gallery', false);
}

function formatChatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function updateChatBadge() {
  const total = chatPeersData.reduce((sum, item) => sum + (item.unread || 0), 0);
  $('chatBadge').hidden = total === 0;
  $('chatBadge').textContent = total > 99 ? '99+' : (total > 0 ? String(total) : '');
}

function renderChatList() {
  const list = $('chatList');
  list.replaceChildren();
  if (!chatPeersData.length) {
    const li = Object.assign(document.createElement('li'), {
      className: 'muted',
      textContent: 'No other family members yet.'
    });
    list.append(li);
    $('chatEmpty').textContent = 'Invite a family member to start chatting or sending Snaps.';
    updateChatBadge();
    return;
  }

  for (const peer of chatPeersData) {
    const li = document.createElement('li');
    const btn = Object.assign(document.createElement('button'), {
      type: 'button',
      className: `chat-item${peer.peerId === activeChatPeerId ? ' active' : ''}`
    });
    const avatar = Object.assign(document.createElement('span'), {
      className: 'chat-avatar',
      textContent: (peer.name || '?').trim().charAt(0).toUpperCase() || '?'
    });
    avatar.setAttribute('aria-hidden', 'true');
    const meta = Object.assign(document.createElement('span'), { className: 'chat-item-body' });
    const strong = Object.assign(document.createElement('strong'), { textContent: peer.name });
    let previewText = 'Tap to chat or send a Snap';
    if (peer.lastMsg) {
      if (peer.lastMsg.kind === 'snap') {
        const st = getSnapState(peer.lastMsg);
        if (st.expired) previewText = 'Snap expired';
        else if (st.mine) {
          previewText = (st.maxViews === 2 && st.views === 1)
            ? 'Opened (1 replay left)'
            : (peer.lastMsg.opened_at ? 'Opened Snap' : 'Delivered Snap');
        } else if (st.views === 0) previewText = 'New Snap · Tap to open';
        else if (st.left !== null) previewText = `Replay Snap (${st.left} left)`;
        else previewText = 'Opened Snap';
      } else {
        previewText = (peer.lastMsg.sender_id === me.id ? 'You: ' : '') + (peer.lastMsg.body || '');
      }
    }
    const sub = Object.assign(document.createElement('small'), { textContent: previewText });
    meta.append(strong, sub);
    btn.append(avatar, meta);

    if (peer.unread > 0 || peer.hasUnopenedSnap) {
      btn.append(Object.assign(document.createElement('span'), {
        className: 'chat-dot',
        title: peer.hasUnopenedSnap ? 'New Snap' : `${peer.unread} unread`
      }));
    }
    on(btn, 'click', () => openDmWith(peer.peerId));
    li.append(btn);
    list.append(li);
  }
  updateChatBadge();
}

async function refreshChatList() {
  if (!family || !me) return;
  const peers = Object.keys(names)
    .filter(uid => uid !== me.id)
    .sort((a, b) => (names[a] || '').localeCompare(names[b] || ''));

  const listCacheKey = `chatList:${me.id}:${family.id}`;
  let chats = [];
  let msgs = [];
  try {
    if (peers.length) {
      chats = await run(
        sb.from('chats')
          .select('id, family_id, chat_members(user_id, last_read_at)')
          .eq('family_id', family.id)
      );
      const chatIds = chats.map(c => c.id);
      if (chatIds.length) {
        msgs = await run(
          sb.from('messages')
            .select('id, chat_id, sender_id, kind, body, file_key, view_once, max_views, view_count, opened_at, consumed, created_at')
            .in('chat_id', chatIds)
            .order('created_at', { ascending: false })
            .limit(200)
        );
      }
    }
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    const cached = await cacheGetMeta(listCacheKey);
    if (Array.isArray(cached?.peers)) {
      chatPeersData.length = 0;
      chatPeersData.push(...cached.peers);
      renderChatList();
      if (activeTab === 'chats') say('Offline — showing saved chats.');
      return;
    }
    throw err;
  }

  cleanupConsumedSnaps(msgs);
  const msgByChat = new Map();
  for (const m of msgs) {
    if (!msgByChat.has(m.chat_id)) msgByChat.set(m.chat_id, []);
    msgByChat.get(m.chat_id).push(m);
  }

  chatPeersData.length = 0;
  for (const peerId of peers) {
    const chat = chats.find(c => {
      const members = c.chat_members || [];
      return members.some(m => m.user_id === me.id) && members.some(m => m.user_id === peerId);
    });
    const chatMsgs = chat ? (msgByChat.get(chat.id) || []) : [];
    const myMem = chat?.chat_members?.find(m => m.user_id === me.id);
    const lastReadMs = myMem?.last_read_at ? new Date(myMem.last_read_at).getTime() : 0;
    let unread = 0;
    let hasUnopenedSnap = false;
    for (const m of chatMsgs) {
      if (m.sender_id === me.id) continue;
      if (new Date(m.created_at).getTime() > lastReadMs) unread++;
      if (m.kind === 'snap' && !m.opened_at && !m.consumed) hasUnopenedSnap = true;
    }
    chatPeersData.push({
      peerId,
      name: names[peerId] || 'Member',
      chatId: chat?.id || null,
      lastMsg: chatMsgs[0] || null,
      unread,
      hasUnopenedSnap
    });
  }
  await cacheSetMeta(listCacheKey, { peers: chatPeersData, savedAt: Date.now() });
  renderChatList();
}

async function deleteChatMessage(msg) {
  if (!msg || msg.sender_id !== me?.id) return;
  await run(sb.from('messages').delete().eq('id', msg.id));
  if (msg.kind === 'snap' && msg.file_key) {
    await Promise.resolve(sb.storage.from('photos').remove([msg.file_key])).catch(() => { });
  }
  chatThreadMessages = chatThreadMessages.filter(x => x.id !== msg.id);
  renderChatMessages();
  await refreshChatList().catch(() => { });
}

function renderChatMessages() {
  const list = $('chatMessages');
  list.replaceChildren();
  if (!chatThreadMessages.length) {
    list.append(Object.assign(document.createElement('li'), {
      className: 'empty',
      textContent: 'Say hi or tap Send Snap!'
    }));
    return;
  }

  for (const m of chatThreadMessages) {
    const mine = m.sender_id === me?.id;
    const li = document.createElement('li');
    li.className = `chat-msg ${mine ? 'mine' : 'theirs'}`;

    if (m.kind === 'snap') {
      const btn = document.createElement('button');
      btn.type = 'button';
      const st = getSnapState(m);
      const unopened = !mine && st.views === 0 && !st.expired;
      btn.className = `snap-btn${st.expired ? ' consumed' : ''}${unopened ? ' unopened' : ''}`;
      let label = '';
      if (st.expired) {
        label = mine ? 'Snap opened & expired' : 'Snap expired';
        btn.disabled = true;
      } else if (unopened) {
        label = `New Snap${st.maxViews === 1 ? ' (View once)' : st.maxViews ? ` (${st.maxViews} views)` : ''} · Tap to view`;
      } else if (!mine && st.left !== null) {
        label = `Replay Snap (${st.left} left)`;
      } else if (mine) {
        label = (st.maxViews === 2 && st.views === 1)
          ? 'Opened · 1 replay left'
          : `${m.opened_at ? 'Opened' : 'Delivered'} Snap${st.maxViews === 1 ? ' (View once)' : st.maxViews ? ` (${st.maxViews}x)` : ''}`;
      } else {
        label = 'Opened Snap · Tap to view';
      }
      btn.textContent = label;
      if (!st.expired) {
        on(btn, 'click', () => openSnapViewer(m));
      }
      li.append(btn);
    } else {
      const text = Object.assign(document.createElement('div'), { textContent: m.body || '' });
      li.append(text);
    }

    const meta = document.createElement('div');
    meta.className = 'chat-meta';
    const timeLabel = m._pending ? 'Pending (offline)' : formatChatTime(m.created_at);
    meta.append(Object.assign(document.createElement('span'), { textContent: timeLabel }));
    if (mine && !m._pending) {
      const delBtn = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'msg-del',
        textContent: 'Delete'
      });
      on(delBtn, 'click', () => deleteChatMessage(m));
      meta.append(delBtn);
    }
    li.append(meta);
    list.append(li);
  }
  list.scrollTop = list.scrollHeight;
}

async function markChatRead(chatId) {
  if (!chatId || !me) return;
  const latestMs = chatThreadMessages.reduce((max, m) => Math.max(max, new Date(m.created_at).getTime() || 0), 0);
  const readIso = new Date(Math.max(Date.now(), latestMs)).toISOString();
  await run(
    sb.from('chat_members')
      .update({ last_read_at: readIso })
      .eq('chat_id', chatId)
      .eq('user_id', me.id)
  );
}

async function loadChatMessages(chatId) {
  if (!chatId) return;
  const req = ++chatThreadReq;
  const msgCacheKey = `chatMsgs:${me.id}:${chatId}`;
  let rows;
  try {
    rows = await run(
      sb.from('messages')
        .select('id, chat_id, sender_id, kind, body, file_key, view_once, max_views, view_count, opened_at, consumed, created_at')
        .eq('chat_id', chatId)
        .order('created_at', { ascending: true })
        .limit(100)
    );
    await cacheSetMeta(msgCacheKey, { rows, savedAt: Date.now() });
    cleanupConsumedSnaps(rows);
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    const cached = await cacheGetMeta(msgCacheKey);
    rows = cached?.rows || [];
    if (activeTab === 'chats') say('Offline — showing saved chat history.');
  }
  if (req !== chatThreadReq || chatId !== activeChatId) return;
  const queued = (await outboxGetAll(me?.id)).filter(q => q.kind === 'text' && q.chatId === chatId).map(q => ({
    id: q.id,
    chat_id: chatId,
    sender_id: me.id,
    kind: 'text',
    body: q.body,
    created_at: q.created_at,
    _pending: true
  }));
  chatThreadMessages = [...rows, ...queued];
  renderChatMessages();
}

async function openDmWith(peerId) {
  if (!family || !me || !peerId) return;
  activeChatPeerId = peerId;
  const peerDisplay = names[peerId] || 'Member';
  $('chatPeerName').textContent = peerDisplay;
  $('chatPeerAvatar').textContent = peerDisplay.trim().charAt(0).toUpperCase() || '?';
  $('chatEmpty').hidden = true;
  $('chatActive').hidden = false;
  setChatThreadOpen(true);

  const existing = chatPeersData.find(p => p.peerId === peerId);
  let chatId = existing?.chatId || null;
  if (!chatId) {
    try {
      chatId = await run(sb.rpc('get_or_create_dm', { f: family.id, target_user: peerId }));
    } catch (err) {
      if (isNetworkError(err)) {
        activeChatId = null;
        chatThreadMessages = [];
        renderChatMessages();
        say('Offline — connect to internet once to start a new chat with this member.');
        return;
      }
      throw err;
    }
    if (activeChatPeerId !== peerId) return;
    if (existing) existing.chatId = chatId;
  }
  activeChatId = chatId;
  await loadChatMessages(chatId);
  await markChatRead(chatId).catch(() => { });
  await refreshChatList().catch(() => { });
}

async function showLocalSnapIfPresent(msg) {
  if (!msg?.file_key) return false;
  const urls = await getCachedUrlsMap(me?.id, [msg.file_key]);
  const localUrl = urls.get(msg.file_key);
  if (!localUrl) return false;
  clearSnapTimer();
  activeSnapMsg = msg;
  const img = Object.assign(document.createElement('img'), { src: localUrl, alt: 'Snap', draggable: false });
  $('snapStage').replaceChildren(img);
  $('snapMeta').textContent = msg.sender_id === me?.id ? 'Your Snap' : `Snap from ${names[msg.sender_id] || 'Member'}`;
  $('snapTimer').textContent = 'Saved offline · Tap Close when done';
  const dlg = $('snapDialog');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.open = true;
  }
  syncNavHistory();
  return true;
}

async function openSnapViewer(msg) {
  if (!msg || getSnapState(msg).expired) {
    if (msg) {
      msg.consumed = true;
      renderChatMessages();
    }
    say('This Snap has expired.', true);
    return;
  }

  const staticMax = msg.max_views ?? (msg.view_once ? 1 : null);
  if (staticMax === null && isAppOffline() && await showLocalSnapIfPresent(msg)) return;

  let res;
  try {
    res = await run(sb.rpc('open_snap', { msg_id: msg.id }));
  } catch (err) {
    if (staticMax === null && isNetworkError(err) && await showLocalSnapIfPresent(msg)) return;
    throw err;
  }
  const row = Array.isArray(res) ? res[0] : res;
  if (!row || row.consumed || !row.file_key) {
    msg.consumed = true;
    msg.opened_at = msg.opened_at || row?.opened_at || new Date().toISOString();
    renderChatMessages();
    await refreshChatList().catch(() => { });
    say('This Snap has expired.', true);
    return;
  }
  msg.opened_at = row.opened_at || msg.opened_at || new Date().toISOString();
  if (row.max_views !== undefined) msg.max_views = row.max_views;
  if (row.view_count !== undefined) msg.view_count = row.view_count;

  const effMax = row.max_views ?? (row.view_once ? 1 : null);
  const curViews = row.view_count ?? msg.view_count ?? 1;
  const isLimitedRecipient = Boolean(msg.sender_id !== me?.id && effMax !== null);
  const isFinalView = Boolean(isLimitedRecipient && curViews >= effMax);

  let signedUrl;
  try {
    ({ signedUrl } = await run(sb.storage.from('photos').createSignedUrl(row.file_key, isLimitedRecipient ? 20 : 120)));
  } catch (err) {
    if (/not found/i.test(String(err?.message || ''))) {
      throw new Error('Snap unavailable (make sure storage.sql is updated in Supabase SQL Editor).');
    }
    throw err;
  }
  if (!signedUrl) throw new Error('Snap media is unavailable.');

  revokeSnapBlobUrl();
  let mediaSrc = signedUrl;
  let fetchedInMemory = false;
  if ((isLimitedRecipient || effMax === null) && typeof fetch === 'function' && typeof URL?.createObjectURL === 'function') {
    try {
      const resp = await fetch(signedUrl);
      if (resp?.ok) {
        const blob = await resp.blob();
        if (effMax === null && row.file_key) {
          await cachePutBlob(me?.id, row.file_key, blob);
          mediaSrc = getOrCreateBlobUrl(row.file_key, blob) || signedUrl;
        } else {
          snapBlobUrl = URL.createObjectURL(blob);
          mediaSrc = snapBlobUrl;
          fetchedInMemory = true;
        }
      }
    } catch { }
  }

  clearSnapTimer();
  activeSnapMsg = msg;
  const img = Object.assign(document.createElement('img'), {
    src: mediaSrc,
    alt: 'Snap',
    draggable: false
  });
  img.addEventListener('contextmenu', e => e.preventDefault());
  $('snapStage').replaceChildren(img);
  $('snapMeta').textContent = msg.sender_id === me?.id
    ? 'Your Snap'
    : `Snap from ${names[msg.sender_id] || 'Member'}`;

  if (isLimitedRecipient) {
    if (isFinalView) {
      if (fetchedInMemory) {
        msg.consumed = true;
        renderChatMessages();
        await Promise.resolve(sb.rpc('consume_snap', { msg_id: msg.id })).catch(() => { });
      } else {
        img.addEventListener('load', () => {
          if (msg.consumed) return;
          msg.consumed = true;
          renderChatMessages();
          Promise.resolve(sb.rpc('consume_snap', { msg_id: msg.id })).then(() => refreshChatList()).catch(() => { });
        }, { once: true });
      }
    } else {
      renderChatMessages();
    }
    snapSecondsLeft = 8;
    const prefix = effMax === 1 ? 'View once' : `View ${curViews} of ${effMax}`;
    $('snapTimer').textContent = `${prefix} · ${snapSecondsLeft}s`;
    snapTimerInterval = setInterval(() => {
      snapSecondsLeft--;
      if (snapSecondsLeft <= 0) {
        closeSnapViewer();
      } else {
        $('snapTimer').textContent = `${prefix} · ${snapSecondsLeft}s`;
      }
    }, 1000);
  } else {
    $('snapTimer').textContent = 'Tap Close when done';
  }

  const dlg = $('snapDialog');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.open = true;
  }
  syncNavHistory();
  if (activeChatId) await markChatRead(activeChatId).catch(() => { });
  await refreshChatList().catch(() => { });
}

async function sendDirectSnaps(file, peerIds, maxViews = 1) {
  if (!file) throw new Error('No photo to send.');
  if (!peerIds.length) throw new Error('Choose at least one family member.');
  const prepared = await prepareMedia(file);
  const cleanMax = maxViews === 1 || maxViews === 2 ? maxViews : null;
  let sentCount = 0;

  for (const peerId of peerIds) {
    const chatId = await run(sb.rpc('get_or_create_dm', { f: family.id, target_user: peerId }));
    const msgId = uuid();
    const file_key = `${me.id}/snaps/${chatId}/${msgId}.jpg`;
    await run(sb.storage.from('photos').upload(file_key, prepared.mainBlob, { contentType: prepared.contentType }));
    try {
      await run(sb.from('messages').insert({
        id: msgId,
        chat_id: chatId,
        kind: 'snap',
        file_key,
        view_once: cleanMax === 1,
        max_views: cleanMax
      }));
    } catch (err) {
      await Promise.resolve(sb.storage.from('photos').remove([file_key])).catch(() => { });
      throw err;
    }
    if (cleanMax === null) {
      await cachePutBlob(me.id, file_key, prepared.mainBlob);
    }
    sentCount++;
  }

  await refreshChatList().catch(() => { });
  if (activeChatId && peerIds.includes(activeChatPeerId)) {
    await loadChatMessages(activeChatId).catch(() => { });
  }
  return sentCount;
}

async function flushOutbox() {
  if (outboxFlushing || !me || !family || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  const items = await outboxGetAll(me.id);
  if (!items.length) return;
  outboxFlushing = true;
  let synced = 0;
  try {
    for (const item of items) {
      if (item.familyId && item.familyId !== family.id) continue;
      if (item.kind === 'text') {
        const cid = item.chatId || await run(sb.rpc('get_or_create_dm', { f: family.id, target_user: item.peerId }));
        await run(sb.from('messages').insert({ id: item.id, chat_id: cid, kind: 'text', body: item.body }));
        await outboxRemove(item.id);
        synced++;
      } else if (item.kind === 'snap') {
        const fileObj = typeof File === 'function'
          ? new File([item.blob], 'snap.jpg', { type: 'image/jpeg', lastModified: Date.now() })
          : Object.assign(item.blob, { name: 'snap.jpg', lastModified: Date.now() });
        await sendDirectSnaps(fileObj, item.peerIds || [], item.maxViews ?? 1);
        await outboxRemove(item.id);
        synced++;
      } else if (item.kind === 'photo') {
        const fileObj = typeof File === 'function'
          ? new File([item.blob], item.fileName || 'photo.jpg', { type: item.fileType || 'image/jpeg', lastModified: item.lastModified || Date.now() })
          : Object.assign(item.blob, { name: item.fileName || 'photo.jpg', lastModified: item.lastModified || Date.now() });
        await uploadFiles([fileObj], { visibility: item.visibility, chosen: item.chosen || [], album: item.album || null, caption: item.caption || null, fromOutbox: true });
        await outboxRemove(item.id);
        synced++;
      }
    }
    if (synced) {
      await refreshChatList().catch(() => { });
      if (activeChatId) await loadChatMessages(activeChatId).catch(() => { });
      say(`Synced ${synced} offline item(s).`);
    }
  } catch (err) {
    if (!isNetworkError(err)) say(err?.message || 'Failed to sync offline item.', true);
  } finally {
    outboxFlushing = false;
  }
}

function findMemberNameAcrossFamilies(userId) {
  if (!userId) return null;
  if (names[userId]) return names[userId];
  const snap = getBootSnapshot(me?.id);
  for (const list of Object.values(snap?.membersByFamily || {})) {
    const hit = (list || []).find(m => m.user_id === userId);
    if (hit?.profiles?.name) return hit.profiles.name;
  }
  return null;
}

function subscribeChatRealtime() {
  unsubscribeChatRealtime();
  if (!family || !me || typeof sb?.channel !== 'function') return;
  const famId = family.id;
  chatChannel = sb.channel(`fg-chat-${famId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'messages' }, async payload => {
      const row = payload.new || payload.old;
      if (!row) return;
      if (activeChatId && row.chat_id === activeChatId) {
        await loadChatMessages(activeChatId).catch(() => { });
        if (activeTab === 'chats' && payload.new?.sender_id && payload.new.sender_id !== me?.id) {
          await markChatRead(activeChatId).catch(() => { });
        }
      }
      await refreshChatList().catch(() => { });
      if (payload.eventType === 'INSERT' && payload.new?.sender_id && payload.new.sender_id !== me?.id) {
        let msgFamilyId = chatPeersData.some(p => p.chatId === row.chat_id) ? famId : null;
        if (!msgFamilyId) {
          const chRes = await Promise.resolve(sb.from('chats').select('family_id').eq('id', row.chat_id).maybeSingle()).catch(() => null);
          msgFamilyId = chRes?.data?.family_id || null;
        }
        const sender = findMemberNameAcrossFamilies(payload.new.sender_id) || 'Family';
        const isSnap = payload.new.kind === 'snap';
        triggerLocalNotification({
          title: isSnap ? `New Snap from ${sender}` : sender,
          body: isSnap ? 'Tap to open before it expires' : (payload.new.body || 'Sent a message'),
          tag: `fg-chat-${row.chat_id}`,
          tab: 'chats',
          peerId: payload.new.sender_id,
          familyId: msgFamilyId,
          eventId: payload.new.id
        }).catch(() => { });
      }
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'photos', filter: `family_id=eq.${famId}` }, async payload => {
      const p = payload.new;
      if (!p || p.owner_id === me?.id) return;
      const owner = names[p.owner_id] || 'Family';
      triggerLocalNotification({
        title: `New memory from ${owner}`,
        body: p.caption || p.album || 'Added a new photo to the family gallery',
        tag: `fg-photo-${p.id}`,
        tab: 'gallery',
        photoId: p.id,
        familyId: p.family_id || famId,
        eventId: p.id
      }).catch(() => { });
      await loadGallery(true, true).catch(() => { });
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'photo_comments' }, async payload => {
      const c = payload.new;
      if (!c || c.user_id === me?.id) return;
      const activePhoto = activeLightboxIdx >= 0 ? galleryPhotos[activeLightboxIdx] : null;
      if (activePhoto?.id === c.photo_id) {
        await loadComments(activePhoto).catch(() => { });
      }
      let commentFamilyId = galleryPhotos.some(p => p.id === c.photo_id) ? famId : null;
      if (!commentFamilyId) {
        const phRes = await Promise.resolve(sb.from('photos').select('family_id').eq('id', c.photo_id).maybeSingle()).catch(() => null);
        commentFamilyId = phRes?.data?.family_id || null;
      }
      const author = findMemberNameAcrossFamilies(c.user_id) || 'Family';
      triggerLocalNotification({
        title: `${author} commented on a photo`,
        body: c.body || 'Left a comment',
        tag: `fg-comment-${c.photo_id}`,
        tab: 'gallery',
        photoId: c.photo_id,
        familyId: commentFamilyId,
        eventId: c.id
      }).catch(() => { });
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'join_requests', filter: `family_id=eq.${famId}` }, async payload => {
      const req = payload.new;
      if (!req || req.status !== 'pending' || req.user_id === me?.id || family?.created_by !== me?.id) return;
      const seenKey = `${req.id}:${req.created_at || ''}`;
      if (seenJoinReqAt.has(seenKey)) return;
      seenJoinReqAt.set(seenKey, Date.now());
      const rows = await refreshPendingRequests().catch(() => []);
      const matched = (rows || []).find(r => r.id === req.id);
      const requesterName = matched?.name || 'Someone';
      triggerLocalNotification({
        title: `Join request for ${family.name || 'your family'}`,
        body: `${requesterName} wants to join. Open menu to review.`,
        tag: `fg-join-${famId}`,
        tab: 'gallery',
        familyId: famId,
        requests: true,
        eventId: `join-${req.id}-${req.created_at || ''}`
      }).catch(() => { });
    })
    .subscribe();
}

function resetGalleryState() {
  galleryReq++;
  shown = 0;
  galleryPhotos.length = 0;
  renderedIds.clear();
  fullUrlCache.clear();
  revokeBlobUrls();
  thumbIssuedAt.clear();
  retriedIds.clear();
  reactionState.clear();
  $('gallery').replaceChildren();
  $('more').hidden = true;
  $('slideshowBtn').hidden = true;
  $('photoCount').textContent = '';
}

function showEmptyStateIfNeeded() {
  const gallery = $('gallery');
  if (!gallery.querySelector('figure') && $('more').hidden) {
    const empty = Object.assign(document.createElement('p'), {
      className: 'empty',
      textContent: $('albumFilter')?.value ? 'No photos in this album yet.' : 'No photos yet. Upload the first one above.'
    });
    gallery.replaceChildren(empty);
  }
}

function isNetworkError(err) {
  if (isAppOffline()) return true;
  const msg = String(err?.message || err || '');
  return /failed to fetch|networkerror|load failed|err_internet_disconnected|network request failed/i.test(msg);
}

function hideAllViews() {
  $('auth').hidden = $('recovery').hidden = $('profile').hidden = $('setup').hidden = $('app').hidden = $('offlineView').hidden = true;
  if (typeof document !== 'undefined') document.body?.classList?.remove?.('in-chat-thread');
}

function showOfflineScreen(bodyText = 'Connect to the internet to sign in or load new photos.') {
  hideAllViews();
  $('offlineBody').textContent = bodyText;
  $('offlineView').hidden = false;
}

function setMenuOpen(open) {
  $('menuPanel').hidden = !open;
  $('menuBtn').setAttribute('aria-expanded', String(Boolean(open)));
  syncNavHistory();
}

let lbZoom = { scale: 1, x: 0, y: 0 };

function isLbPhotoVisible() {
  const dlg = $('lightbox');
  const stage = $('lbStage');
  if (!dlg?.open || !stage || !$('lbDrawer')?.hidden) return false;
  const img = stage.querySelector?.('img');
  return Boolean(img && !img.hidden);
}

function clampLbPan(scale, x, y) {
  if (scale <= 1) return { x: 0, y: 0 };
  const rect = $('lbStage')?.getBoundingClientRect?.();
  const maxX = rect?.width ? (rect.width * (scale - 1)) / 2 : 240;
  const maxY = rect?.height ? (rect.height * (scale - 1)) / 2 : 240;
  return {
    x: Math.max(-maxX, Math.min(maxX, x)),
    y: Math.max(-maxY, Math.min(maxY, y))
  };
}

function applyLbZoom() {
  const img = $('lbStage')?.querySelector?.('img');
  if (img) {
    const { scale, x, y } = lbZoom;
    img.style.transform = scale > 1 ? `translate3d(${x}px, ${y}px, 0) scale(${scale})` : '';
    img.style.cursor = scale > 1 ? 'grab' : 'zoom-in';
  }
  const btn = $('lbZoomBtn');
  if (btn) btn.textContent = lbZoom.scale > 1 ? `${lbZoom.scale.toFixed(1).replace(/\.0$/, '')}x` : 'Zoom';
}

function resetLbZoom() {
  lbZoom = { scale: 1, x: 0, y: 0 };
  applyLbZoom();
}

function toggleLbZoom(clientX = null, clientY = null) {
  if (!isLbPhotoVisible()) return;
  const img = $('lbStage')?.querySelector?.('img');
  if (!img) return;
  if (lbZoom.scale > 1) {
    resetLbZoom();
    return;
  }
  const scale = 2.5;
  let x = 0;
  let y = 0;
  const rect = $('lbStage')?.getBoundingClientRect?.();
  if (rect?.width && rect?.height && typeof clientX === 'number' && typeof clientY === 'number') {
    const dx = clientX - (rect.left + rect.width / 2);
    const dy = clientY - (rect.top + rect.height / 2);
    ({ x, y } = clampLbPan(scale, -dx * (scale - 1) * 0.65, -dy * (scale - 1) * 0.65));
  }
  lbZoom = { scale, x, y };
  applyLbZoom();
}

function setLbDrawerOpen(open) {
  const isOpen = Boolean(open);
  if ($('lbDrawer')) $('lbDrawer').hidden = !isOpen;
  $('lbDetailsBtn')?.setAttribute('aria-expanded', String(isOpen));
  if (isOpen) resetLbZoom();
  if ($('lightbox')?.open) syncNavHistory();
}

function closeLightbox() {
  activeLightboxIdx = -1;
  resetLbZoom();
  setLbDrawerOpen(false);
  const dlg = $('lightbox');
  $('lbStage').replaceChildren();
  if (dlg.open && typeof dlg.close === 'function') dlg.close();
  else dlg.open = false;
  syncNavHistory();
}

function openUploadDialog() {
  const dlg = $('uploadDialog');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.open = true;
  }
  syncNavHistory();
}

function closeUploadDialog() {
  const dlg = $('uploadDialog');
  if (dlg.open && typeof dlg.close === 'function') dlg.close();
  else dlg.open = false;
  syncNavHistory();
}

function clearSlideshowTimer() {
  if (ssTimer) {
    clearTimeout(ssTimer);
    ssTimer = null;
  }
}

function closeSlideshow() {
  ssSeq++;
  clearSlideshowTimer();
  $('ssStage').replaceChildren();
  if (typeof document !== 'undefined' && document.fullscreenElement === $('slideshowDialog')) {
    document.exitFullscreen?.().catch(() => { });
  }
  const dlg = $('slideshowDialog');
  if (dlg.open && typeof dlg.close === 'function') dlg.close();
  else dlg.open = false;
  syncNavHistory();
}

function buildSlideshowOrder(keepPhotoId = null) {
  const indices = galleryPhotos.map((_, i) => i);
  if (ssShuffle) {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
  }
  if (keepPhotoId) {
    const cur = indices.findIndex(i => galleryPhotos[i]?.id === keepPhotoId);
    if (cur > 0) {
      const [item] = indices.splice(cur, 1);
      indices.unshift(item);
    }
  }
  return indices;
}

function scheduleNextSlide() {
  clearSlideshowTimer();
  if (!ssPlaying || ssOrder.length <= 1) return;
  const delay = Math.max(1000, Number($('ssSpeed').value) || 3000);
  ssTimer = setTimeout(() => stepSlideshow(1), delay);
}

async function renderSlide(index) {
  if (!ssOrder.length) return closeSlideshow();
  const seq = ++ssSeq;
  clearSlideshowTimer();
  $('ssHoldBadge').hidden = true;
  ssIndex = ((index % ssOrder.length) + ssOrder.length) % ssOrder.length;
  const photo = galleryPhotos[ssOrder[ssIndex]];
  if (!photo) return;

  $('ssViewport').classList.toggle('is-video', photo.media_type === 'video');
  $('ssCounter').textContent = `${ssIndex + 1} / ${ssOrder.length}`;
  const ownerName = photo.owner_id === me.id ? 'You' : (names[photo.owner_id] || 'Family');
  const dateText = formatDate(photo.taken_at || photo.created_at);
  $('ssInfo').textContent = [ownerName, dateText, photo.album, photo.caption].filter(Boolean).join(' · ');
  $('ssToggle').textContent = ssPlaying ? 'Pause' : 'Play';
  $('ssStage').replaceChildren(makeUnavailableBox('Loading...'));

  try {
    const url = await getFullSignedUrl(photo);
    if (seq !== ssSeq || !$('slideshowDialog').open) return;

    if (!url) {
      $('ssStage').replaceChildren(makeUnavailableBox('Media unavailable'));
      scheduleNextSlide();
      return;
    }

    if (photo.media_type === 'video') {
      const video = Object.assign(document.createElement('video'), {
        src: url,
        controls: true,
        autoplay: true,
        playsInline: true
      });
      video.addEventListener('ended', () => { if (ssPlaying && seq === ssSeq) stepSlideshow(1); });
      video.addEventListener('error', () => { scheduleNextSlide(); });
      $('ssStage').replaceChildren(video);
    } else {
      const img = Object.assign(document.createElement('img'), {
        src: url,
        alt: photo.caption || 'Family photo',
        draggable: false
      });
      img.addEventListener('error', () => { scheduleNextSlide(); });
      $('ssStage').replaceChildren(img);
      scheduleNextSlide();
    }

    // Preload next image for smooth transitions
    const nextPhoto = galleryPhotos[ssOrder[(ssIndex + 1) % ssOrder.length]];
    if (nextPhoto && nextPhoto.id !== photo.id && nextPhoto.media_type === 'image') {
      getFullSignedUrl(nextPhoto).then(nextUrl => {
        if (nextUrl && typeof Image === 'function') new Image().src = nextUrl;
      }).catch(() => { });
    }
  } catch {
    if (seq === ssSeq) {
      $('ssStage').replaceChildren(makeUnavailableBox('Media unavailable'));
      scheduleNextSlide();
    }
  }
}

function stepSlideshow(delta) {
  if (!ssOrder.length) return;
  renderSlide(ssIndex + delta);
}

function openSlideshow() {
  if (!galleryPhotos.length) return;
  ssPlaying = true;
  ssOrder = buildSlideshowOrder();
  const dlg = $('slideshowDialog');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.open = true;
  }
  syncNavHistory();
  renderSlide(0);
}

function isSafeMediaUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('blob:')) {
    if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
      return trimmed.startsWith(`blob:${location.origin}/`);
    }
    return /^blob:(?:https?:\/\/|null\/)/i.test(trimmed);
  }
  if (trimmed.startsWith('capacitor://')) return isNativeCap();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const allowedOrigins = [];
    if (typeof SUPABASE_URL === 'string' && SUPABASE_URL) {
      try { allowedOrigins.push(new URL(SUPABASE_URL).origin); } catch { }
    }
    if (typeof location !== 'undefined' && location.protocol === 'https:' && location.origin) {
      allowedOrigins.push(location.origin);
    }
    return allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

function openPhotoWindow(url) {
  if (!isSafeMediaUrl(url)) return false;
  const win = typeof window !== 'undefined' && typeof window.open === 'function'
    ? window.open('', '_blank', 'popup=yes,width=980,height=760,resizable=yes,scrollbars=yes')
    : null;
  if (!win) return false;
  try { win.opener = null; } catch { }
  try { win.location.replace(url); } catch { return false; }
  return true;
}

function stopCameraStream() {
  if (camStream) {
    for (const track of camStream.getTracks()) track.stop();
    camStream = null;
  }
  $('camVideo').srcObject = null;
}

function clearCameraPreview() {
  if (camPreviewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(camPreviewUrl);
  }
  camPreviewUrl = null;
  camCapturedFile = null;
  camRawCanvas = null;
  $('camPreview').src = '';
}

function applyCameraFx() {
  $('camViewport').dataset.filter = camFilter;
  for (const btn of $('camFilters').children || []) {
    btn.classList?.toggle('active', btn.dataset?.filter === camFilter);
  }
  for (const btn of $('camStickers').children || []) {
    btn.classList?.toggle('active', (btn.dataset?.sticker || '') === camSticker);
  }
  $('camStickerClear').hidden = !camSticker;
  $('camStickerToggle').classList?.toggle('active', Boolean(camSticker) || !$('camStickerTray').hidden);
  const overlay = $('camStickerOverlay');
  overlay.hidden = !camSticker;
  overlay.textContent = camSticker;
  overlay.style.left = `${camStickerPos.x * 100}%`;
  overlay.style.top = `${camStickerPos.y * 100}%`;
}

function mapViewportPointToCanvas(normX, normY, canvasW, canvasH) {
  const rect = $('camViewport').getBoundingClientRect?.();
  if (!rect?.width || !rect?.height) return { x: normX * canvasW, y: normY * canvasH };
  const scale = Math.max(rect.width / canvasW, rect.height / canvasH);
  const drawnW = canvasW * scale;
  const drawnH = canvasH * scale;
  const offsetX = (drawnW - rect.width) / 2;
  const offsetY = (drawnH - rect.height) / 2;
  return {
    x: (normX * rect.width + offsetX) / scale,
    y: (normY * rect.height + offsetY) / scale
  };
}

async function exportCameraFile() {
  if (!camRawCanvas) return camCapturedFile;
  if (camFilter === 'none' && !camSticker && camCapturedFile) return camCapturedFile;

  const w = camRawCanvas.width;
  const h = camRawCanvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable.');

  ctx.filter = CAM_FILTERS[camFilter] || 'none';
  ctx.drawImage(camRawCanvas, 0, 0, w, h);
  ctx.filter = 'none';

  if (camSticker) {
    const pos = mapViewportPointToCanvas(camStickerPos.x, camStickerPos.y, w, h);
    const size = Math.max(48, Math.round(Math.min(w, h) * 0.16));
    ctx.font = `${size}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(camSticker, pos.x, pos.y);
  }

  const blob = await toJpegBlob(out, 0.92);
  const name = `camera-${Date.now()}.jpg`;
  return typeof File === 'function'
    ? new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() })
    : Object.assign(blob, { name, lastModified: Date.now() });
}

function syncCamAudienceChips() {
  if (camMode === 'snap') return;
  const vis = $('camVisibility').value;
  $('camAudiencePrivate').classList.toggle('active', vis === 'private');
  $('camAudienceFamily').classList.toggle('active', vis === 'family');
  if (vis !== 'selected') {
    for (const box of $('camPeople').querySelectorAll('input')) box.checked = false;
  }
}

function setCamSnapMaxViews(limit) {
  camSnapMaxViews = limit === 2 ? 2 : (limit === 0 || limit === null ? null : 1);
  $('camSnapOnce').classList.toggle('active', camSnapMaxViews === 1);
  $('camSnapReplay').classList.toggle('active', camSnapMaxViews === 2);
  $('camSnapKeep').classList.toggle('active', camSnapMaxViews === null);
}

function syncSnapAllChip() {
  const boxes = [...$('camPeople').querySelectorAll('input')];
  const allSelected = boxes.length > 0 && boxes.every(b => b.checked);
  $('camSnapAll').classList.toggle('active', allSelected);
}

function setCamMode(mode) {
  const otherCount = Object.keys(names).filter(id => id !== me?.id).length;
  camMode = mode === 'gallery' ? 'gallery' : 'snap';
  const isSnap = camMode === 'snap';
  $('camModeSnap').classList.toggle('active', isSnap);
  $('camModeGallery').classList.toggle('active', !isSnap);
  $('camSnapRules').hidden = !isSnap;
  $('camSnapPills').hidden = !isSnap || otherCount === 0;
  $('camGalleryPills').hidden = isSnap;
  $('camSendLabel').textContent = isSnap ? 'Send Snap to:' : 'Who can see this?';
  $('camQueue').hidden = isSnap;
  $('camMsg').hidden = true;

  const currentChecked = new Set([...$('camPeople').querySelectorAll('input:checked')].map(b => b.value));
  const selected = (isSnap && camTargetPeerId) ? new Set([camTargetPeerId]) : currentChecked;
  syncPeopleCheckboxes($('camPeople'), selected, true);
  $('camPeople').hidden = otherCount === 0;

  if (isSnap) {
    syncSnapAllChip();
    if (!otherCount) {
      $('camMsg').textContent = 'Invite another family member to send Snaps, or switch to Save to Gallery.';
      $('camMsg').hidden = false;
    }
  } else {
    if (otherCount === 0 && $('camVisibility').value === 'selected') $('camVisibility').value = 'family';
    syncCamAudienceChips();
  }
}

function syncPeopleCheckboxes(fieldset, selectedSet = null, chipMode = false) {
  const legend = fieldset.querySelector('legend');
  if (legend) fieldset.replaceChildren(legend);
  else fieldset.replaceChildren();

  let otherCount = 0;
  for (const [id, name] of Object.entries(names)) {
    if (id === me.id) continue;
    otherCount++;
    const label = document.createElement('label');
    if (chipMode) label.className = 'chip';
    const box = Object.assign(document.createElement('input'), {
      type: 'checkbox',
      value: id,
      checked: selectedSet ? selectedSet.has(id) : false
    });
    label.append(box, (chipMode ? '' : ' ') + name);
    fieldset.append(label);
  }
  return otherCount;
}

function setStickerTrayOpen(open) {
  $('camStickerTray').hidden = !open;
  $('camStickerToggle').setAttribute('aria-expanded', String(Boolean(open)));
  $('camStickerToggle').classList?.toggle('active', Boolean(camSticker) || open);
}

function closeCamera() {
  stopCameraStream();
  clearCameraPreview();
  camFilter = 'none';
  camSticker = '';
  camStickerPos = { x: 0.5, y: 0.28 };
  camTargetPeerId = null;
  setCamSnapMaxViews(1);
  setStickerTrayOpen(false);
  applyCameraFx();
  $('camMsg').hidden = true;
  $('camMsg').textContent = '';
  $('camShareOptions').hidden = true;
  $('camShutterBar').hidden = false;
  const dlg = $('cameraDialog');
  if (dlg.open && typeof dlg.close === 'function') dlg.close();
  else dlg.open = false;
  syncNavHistory();
}

async function startCamera(opts = null) {
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getUserMedia !== 'function') {
    closeCamera();
    $('cameraFile').click();
    return;
  }

  stopCameraStream();
  clearCameraPreview();
  camFilter = 'none';
  camSticker = '';
  camStickerPos = { x: 0.5, y: 0.28 };
  setStickerTrayOpen(false);
  applyCameraFx();
  $('camMsg').hidden = true;
  $('camMsg').textContent = '';
  $('camVideo').hidden = false;
  $('camPreview').hidden = true;
  $('camShutterBar').hidden = false;
  $('camSnap').hidden = false;
  $('camShareOptions').hidden = true;
  $('camAfterSnap').hidden = true;

  const otherCount = Object.keys(names).filter(id => id !== me?.id).length;
  const initialMode = opts?.mode || (otherCount > 0 ? 'snap' : 'gallery');
  camTargetPeerId = opts?.peerId || null;
  for (const box of $('camPeople').querySelectorAll('input')) box.checked = false;
  setCamSnapMaxViews(1);
  $('camVisibility').value = (otherCount === 0 && $('visibility').value === 'selected') ? 'family' : $('visibility').value;
  setCamMode(initialMode);

  const dlg = $('cameraDialog');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.open = true;
  }
  syncNavHistory();

  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: camFacing } },
      audio: false
    });
    const track = camStream.getVideoTracks?.()[0];
    const actualFacing = track?.getSettings?.().facingMode;
    camMirrored = actualFacing !== 'environment';
    $('camVideo').classList.toggle('mirrored', camMirrored);
    $('camVideo').srcObject = camStream;
    await $('camVideo').play?.().catch(() => { });
  } catch (err) {
    closeCamera();
    if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
      say('Camera permission blocked. Allow camera access or use "Choose files".', true);
    } else {
      $('cameraFile').click();
    }
  }
}

async function snapCameraPhoto() {
  const video = $('camVideo');
  const w = video.videoWidth || 1280;
  const h = video.videoHeight || 720;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable.');
  if (camMirrored) {
    ctx.translate(w, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, 0, 0, w, h);
  camRawCanvas = canvas;

  const blob = await toJpegBlob(canvas, 0.92);
  const name = `camera-${Date.now()}.jpg`;
  camCapturedFile = typeof File === 'function'
    ? new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() })
    : Object.assign(blob, { name, lastModified: Date.now() });

  stopCameraStream();
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    camPreviewUrl = URL.createObjectURL(blob);
    $('camPreview').src = camPreviewUrl;
  }
  $('camVideo').hidden = true;
  $('camPreview').hidden = false;
  $('camShutterBar').hidden = true;
  $('camSnap').hidden = true;
  $('camShareOptions').hidden = false;
  $('camAfterSnap').hidden = false;
}

async function refreshPendingRequests() {
  if (!family || !me || family.created_by !== me.id) {
    $('pendingRequestsWrap').hidden = true;
    $('pendingRequestsList').replaceChildren();
    $('manageFamilySummary').textContent = 'Family members & settings';
    $('menuBtn').classList.remove('has-pending');
    return;
  }
  const rows = (await run(sb.rpc('get_join_requests', { f: family.id }))) || [];
  const list = $('pendingRequestsList');
  list.replaceChildren();
  for (const r of rows) {
    const li = Object.assign(document.createElement('li'), { className: 'req-item' });
    const info = document.createElement('div');
    info.append(
      Object.assign(document.createElement('strong'), { textContent: r.name || 'Member' }),
      Object.assign(document.createElement('small'), { textContent: r.email || 'No email on file' })
    );
    const actions = Object.assign(document.createElement('div'), { className: 'row' });
    const acceptBtn = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Accept' });
    const declineBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'plain danger', textContent: 'Decline' });
    on(acceptBtn, 'click', async () => {
      await run(sb.rpc('review_join_request', { req_id: r.id, approve: true }));
      say(`${r.name || 'Member'} added to ${family.name}.`);
      await enterFamily();
    });
    on(declineBtn, 'click', async () => {
      await run(sb.rpc('review_join_request', { req_id: r.id, approve: false }));
      say(`Declined request from ${r.name || 'member'}.`);
      await refreshPendingRequests();
    });
    actions.append(acceptBtn, declineBtn);
    li.append(info, actions);
    list.append(li);
  }
  $('pendingRequestsWrap').hidden = !rows.length;
  $('manageFamilySummary').textContent = rows.length
    ? `Family members & settings (${rows.length} pending)`
    : 'Family members & settings';
  $('menuBtn').classList.toggle('has-pending', rows.length > 0);
  return rows;
}

async function refreshMyPendingRequests() {
  if (!me) return;
  const rows = (await run(sb.rpc('get_my_join_requests')).catch(() => [])) || [];
  const list = $('myPendingList');
  list.replaceChildren();
  for (const r of rows) {
    const li = Object.assign(document.createElement('li'), { className: 'req-item' });
    const info = document.createElement('div');
    info.append(
      Object.assign(document.createElement('strong'), { textContent: r.family_name || 'Family' }),
      Object.assign(document.createElement('small'), {
        textContent: r.status === 'rejected' ? 'Declined by creator' : 'Waiting for creator approval'
      })
    );
    const cancelBtn = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'plain danger',
      textContent: r.status === 'rejected' ? 'Dismiss' : 'Cancel'
    });
    on(cancelBtn, 'click', async () => {
      await run(sb.from('join_requests').delete().eq('id', r.id));
      await refreshMyPendingRequests();
    });
    li.append(info, cancelBtn);
    list.append(li);
  }
  $('pendingJoinCard').hidden = !rows.length;
}

function handleJoinResult(res) {
  if (typeof res === 'string') {
    storeSet('fg_family_id', res);
    say('Joined family.');
    return true;
  }
  if (res?.status === 'member') {
    if (res.family_id) storeSet('fg_family_id', res.family_id);
    say(`Joined ${res.family_name || 'family'}.`);
    return true;
  }
  if (res?.status === 'pending') {
    say(`Request sent to ${res.family_name || 'the family'} — waiting for the creator to accept.`);
    return false;
  }
  return false;
}

function renderMembersSection(members) {
  const isAdmin = family.created_by === me.id;
  $('rotateInvite').hidden = !isAdmin;
  $('leaveFamily').hidden = isAdmin;

  const list = $('memberList');
  list.replaceChildren();
  for (const m of members) {
    const li = document.createElement('li');
    const name = m.profiles?.name || 'Member';
    const tags = [];
    if (m.user_id === me.id) tags.push('you');
    if (m.user_id === family.created_by) tags.push('creator');
    const labelText = tags.length ? `${name} (${tags.join(', ')})` : name;
    const profileBtn = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'member-link plain',
      ariaLabel: `View ${name} profile`
    });
    const avatar = Object.assign(document.createElement('span'), {
      className: 'chat-avatar chat-avatar-sm',
      textContent: name.trim().charAt(0).toUpperCase() || '?'
    });
    avatar.setAttribute('aria-hidden', 'true');
    profileBtn.append(avatar, Object.assign(document.createElement('span'), { textContent: labelText }));
    on(profileBtn, 'click', () => openMemberProfile(m.user_id));
    li.append(profileBtn);

    if (isAdmin && m.user_id !== me.id) {
      const btn = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'plain danger',
        textContent: 'Remove'
      });
      on(btn, 'click', async () => {
        if (!confirm(`Remove ${name} from ${family.name}? Their uploaded photos will also be removed.`)) return;
        await run(sb.rpc('remove_member', { f: family.id, target_user: m.user_id }));
        say(`${name} removed.`);
        await enterFamily();
      });
      li.append(btn);
    }
    list.append(li);
  }
}

async function refreshAlbums(cachedAlbums = null) {
  let albums = cachedAlbums;
  if (!Array.isArray(albums)) {
    const rows = await run(
      sb.from('photos')
        .select('album')
        .eq('family_id', family.id)
        .not('album', 'is', null)
        .limit(200)
    );
    albums = [...new Set(rows.map(r => r.album?.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  const albumEl = $('albumFilter');
  const current = albumEl ? albumEl.value : '';
  if (albumEl) albumEl.replaceChildren(new Option('All photos', ''));
  $('albumList').replaceChildren();
  for (const a of albums) {
    if (albumEl) albumEl.append(new Option(a, a));
    $('albumList').append(Object.assign(document.createElement('option'), { value: a }));
  }
  if (albumEl) albumEl.value = albums.includes(current) ? current : '';
  return albums;
}

function hasLocalAuthSession(uid) {
  if (!uid || typeof localStorage === 'undefined') return false;
  try {
    let ref = '';
    if (typeof SUPABASE_URL === 'string' && SUPABASE_URL) {
      ref = new URL(SUPABASE_URL).hostname.split('.')[0];
    }
    const keys = ref ? [`sb-${ref}-auth-token`] : [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && /^sb-.*-auth-token$/.test(k) && !keys.includes(k)) keys.push(k);
    }
    for (const key of keys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const token = parsed?.refresh_token || parsed?.currentSession?.refresh_token || parsed?.session?.refresh_token;
      const userId = parsed?.user?.id || parsed?.currentSession?.user?.id || parsed?.session?.user?.id;
      if (token && (!userId || userId === uid)) return true;
    }
  } catch { }
  return false;
}

function isRecoveryLaunch() {
  if (passwordRecoveryMode) return true;
  if (typeof location === 'undefined') return false;
  const hash = String(location.hash || '');
  const search = String(location.search || '');
  return /(?:^|[&#?])type=recovery(?:&|$)/i.test(hash) || /(?:^|[&?])type=recovery(?:&|$)/i.test(search);
}

function getBootSnapshot(uid) {
  if (!uid) return null;
  try {
    const parsed = JSON.parse(storeGet('fg_boot') || 'null');
    return parsed?.uid === uid ? parsed : null;
  } catch {
    return null;
  }
}

function saveBootSnapshot(members, albums) {
  if (!me || !family || !myProfile) return;
  const prev = getBootSnapshot(me.id) || {};
  try {
    storeSet('fg_boot', JSON.stringify({
      uid: me.id,
      profile: myProfile,
      families,
      family,
      membersByFamily: { ...(prev.membersByFamily || {}), [family.id]: members },
      albumsByFamily: { ...(prev.albumsByFamily || {}), [family.id]: albums },
      savedAt: Date.now()
    }));
  } catch { }
}

async function pruneStaleFamilyBoot(uid, validFamilies) {
  const snap = getBootSnapshot(uid);
  if (!snap) return;
  const validIds = new Set((validFamilies || []).map(f => f.id));
  const oldIds = (snap.families || []).map(f => f.id);
  const removed = oldIds.some(id => !validIds.has(id));
  if (!validIds.size) {
    storeSet('fg_boot', null);
    storeSet('fg_family_id', null);
    await clearMediaCache();
    return;
  }
  if (!removed) return;
  const membersByFamily = {};
  const albumsByFamily = {};
  for (const id of validIds) {
    if (snap.membersByFamily?.[id]) membersByFamily[id] = snap.membersByFamily[id];
    if (snap.albumsByFamily?.[id]) albumsByFamily[id] = snap.albumsByFamily[id];
  }
  const nextFamily = validIds.has(snap.family?.id) ? snap.family : validFamilies[0];
  if (!validIds.has(storeGet('fg_family_id'))) storeSet('fg_family_id', nextFamily.id);
  try {
    storeSet('fg_boot', JSON.stringify({
      ...snap,
      families: validFamilies,
      family: nextFamily,
      membersByFamily,
      albumsByFamily
    }));
  } catch { }
  await cacheClearMeta();
}

async function evictFamilyFromCache(familyId) {
  if (!familyId || !me?.id) return;
  const snap = getBootSnapshot(me.id);
  const remaining = (snap?.families || families || []).filter(f => f.id !== familyId);
  await pruneStaleFamilyBoot(me.id, remaining);
}

async function enterFamily(offlineBoot = null, silentCacheFirst = false, preserveUiState = false) {
  storeSet('fg_family_id', family.id);
  $('familyTitle').textContent = family.name;
  $('familyBadge').textContent = family.name;
  $('menuFamilySection').hidden = false;
  updateInviteDisplay();

  const cachedSnap = offlineBoot || getBootSnapshot(me.id);
  let members = cachedSnap?.membersByFamily?.[family.id] || [];
  let isOffline = Boolean(offlineBoot);

  // Render cached members & albums immediately so UI never blocks on network
  names = Object.fromEntries(members.map(m => [m.user_id, m.profiles?.name || 'Member']));
  renderMembersSection(members);
  const syncMemberAudienceUI = () => {
    const otherCount = syncPeopleCheckboxes($('people'));
    const selectedOpt = $('visibility').querySelector('option[value="selected"]');
    if (selectedOpt) selectedOpt.disabled = otherCount === 0;
    if (otherCount === 0 && $('visibility').value === 'selected') $('visibility').value = 'family';
    $('people').hidden = $('visibility').value !== 'selected' || otherCount === 0;
  };
  syncMemberAudienceUI();

  if (isOffline) {
    if (!preserveUiState) resetChatState();
    const cachedAlbums = cachedSnap?.albumsByFamily?.[family.id] || [];
    await refreshAlbums(cachedAlbums);
    await loadGallery(true);
    await refreshChatList().catch(() => { });
    if (pendingNotifTarget) {
      const target = pendingNotifTarget;
      pendingNotifTarget = null;
      handleNotificationTarget(target).catch(() => { });
    }
    if (!silentCacheFirst) say("You're offline — showing saved photos. Connect to sync or message.");
    return;
  }

  // Parallel fetch for members, albums, and gallery (replaces 3x sequential waterfall)
  let freshMembers = null;
  try {
    const [memRes, albums] = await Promise.all([
      run(sb.from('members').select('user_id, profiles(name)').eq('family_id', family.id)),
      refreshAlbums(),
      loadGallery(true)
    ]);
    freshMembers = memRes || [];
    names = Object.fromEntries(freshMembers.map(m => [m.user_id, m.profiles?.name || 'Member']));
    renderMembersSection(freshMembers);
    syncMemberAudienceUI();
    saveBootSnapshot(freshMembers, albums);
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    const prevTab = activeTab;
    if (!preserveUiState) resetChatState();
    await refreshAlbums(cachedSnap?.albumsByFamily?.[family.id] || []);
    await loadGallery(true);
    await refreshChatList().catch(() => { });
    if (prevTab === 'chats') switchAppTab('chats', false);
    say("You're offline — showing saved photos. Connect to sync or message.");
    return;
  }

  const prevTab = activeTab;
  if (!preserveUiState) resetChatState();
  await flushOutbox().catch(() => { });
  await Promise.all([
    refreshPendingRequests().catch(() => { }),
    refreshChatList().catch(() => { })
  ]);
  subscribeChatRealtime();
  syncPushSubscription().catch(() => { });
  if (prevTab === 'chats') {
    switchAppTab('chats', false);
    if (preserveUiState && activeChatId) {
      await loadChatMessages(activeChatId).catch(() => { });
    }
  }
  if (pendingNotifTarget) {
    const target = pendingNotifTarget;
    pendingNotifTarget = null;
    handleNotificationTarget(target).catch(() => { });
  }

  if (hasPendingShare) {
    hasPendingShare = false;
    const payload = await takeSharedPayloadFromDb().catch(() => null);
    if (payload?.files?.length) {
      const sharedFiles = payload.files.map(f => (
        typeof File === 'function'
          ? new File([f.buffer], f.name, { type: f.type, lastModified: f.lastModified })
          : Object.assign(new Blob([f.buffer], { type: f.type }), { name: f.name, lastModified: f.lastModified })
      ));
      addPendingFiles(sharedFiles);
      if (payload.caption) $('caption').value = payload.caption.slice(0, 300);
      openUploadDialog();
      say('Shared media ready! Choose who can see it and tap Upload.');
    }
  }
}

async function syncBootInBackground(seq) {
  try {
    const { session } = await run(sb.auth.getSession());
    if (seq !== startSeq || passwordRecoveryMode) return;
    if (!session?.user) {
      await start(null);
      return;
    }
    me = session.user;
    const [prof, fams] = await Promise.all([
      run(sb.from('profiles').select('name').eq('id', me.id).maybeSingle()),
      run(sb.from('families').select('id, name, invite_code, created_by').order('name'))
    ]);
    if (seq !== startSeq || passwordRecoveryMode) return;
    if (!prof) {
      myProfile = null;
      await start(session);
      return;
    }
    myProfile = prof;
    $('editProfileBtn').textContent = myProfile.name;
    families = fams || [];
    await pruneStaleFamilyBoot(me.id, families);
    if (seq !== startSeq || passwordRecoveryMode) return;
    if (!families.length) {
      await start(session);
      return;
    }
    const prevFamilyId = family?.id || null;
    const savedId = storeGet('fg_family_id');
    family = families.find(f => f.id === savedId) || families[0];
    $('familySelect').replaceChildren(...families.map(f => new Option(f.name, f.id)));
    $('familySelect').value = family.id;
    $('familySelect').hidden = families.length <= 1;
    await enterFamily(null, false, family.id === prevFamilyId);
  } catch (err) {
    if (!isNetworkError(err)) say(err?.message || 'Background sync failed.', true);
  }
}

async function start(sessionOverride) {
  const seq = ++startSeq;
  if (passwordRecoveryMode && sessionOverride !== null) {
    hideAllViews();
    $('logout').hidden = !me;
    $('recovery').hidden = false;
    return;
  }
  hideAllViews();
  closeLightbox();
  closeSlideshow();

  // Instant Cache-First Boot: render saved home gallery immediately (~20ms) and sync silently
  if (sessionOverride === undefined && !editingProfile && !isRecoveryLaunch() && !storeGet('fg_pending_invite')) {
    const lastUid = storeGet('fg_last_uid');
    const cachedBoot = getBootSnapshot(lastUid);
    if (cachedBoot?.profile && cachedBoot?.families?.length && hasLocalAuthSession(lastUid)) {
      me = { id: lastUid };
      myProfile = cachedBoot.profile;
      families = cachedBoot.families;
      const savedId = storeGet('fg_family_id');
      family = families.find(f => f.id === savedId) || cachedBoot.family || families[0];
      $('menuBtn').hidden = false;
      $('logout').hidden = false;
      $('editProfileBtn').textContent = myProfile.name;
      $('editProfileBtn').hidden = false;
      $('switchFamilyBtn').hidden = false;
      $('familySelect').replaceChildren(...families.map(f => new Option(f.name, f.id)));
      $('familySelect').value = family.id;
      $('familySelect').hidden = families.length <= 1;
      $('app').hidden = false;

      if (isAppOffline()) {
        await enterFamily(cachedBoot);
        return;
      }
      await enterFamily(cachedBoot, true);
      syncBootInBackground(seq);
      return;
    }
  }

  let session = sessionOverride;
  if (sessionOverride === undefined) {
    try {
      session = (await run(sb.auth.getSession())).session;
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      const lastUid = storeGet('fg_last_uid');
      const boot = getBootSnapshot(lastUid);
      if (boot?.profile && boot?.families?.length && hasLocalAuthSession(lastUid)) {
        session = { user: { id: lastUid } };
      } else {
        showOfflineScreen('Connect to the internet to sign in or refresh your session.');
        return;
      }
    }
  }
  if (seq !== startSeq) return;

  const prevUid = storeGet('fg_last_uid');
  me = session?.user || null;
  if (me) {
    if (prevUid && prevUid !== me.id) {
      storeSet('fg_boot', null);
      storeSet('fg_family_id', null);
      await removePushSubscription();
      await clearMediaCache();
      if (seq !== startSeq) return;
    }
    storeSet('fg_last_uid', me.id);
  } else {
    storeSet('fg_last_uid', null);
    storeSet('fg_boot', null);
    storeSet('fg_family_id', null);
  }
  closeCamera();
  closeUploadDialog();
  setMenuOpen(false);
  $('menuBtn').hidden = !me;
  $('menuFamilySection').hidden = true;
  $('familyBadge').textContent = '';
  $('logout').hidden = !me;
  $('editProfileBtn').hidden = true;
  $('switchFamilyBtn').hidden = true;

  if (!me) {
    myProfile = null;
    families = [];
    family = null;
    names = {};
    resetGalleryState();
    resetChatState();
    await removePushSubscription().catch(() => { });
    await clearMediaCache();
    $('resend').hidden = true;
    $('inviteBanner').hidden = !storeGet('fg_pending_invite');
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      showOfflineScreen('Connect to the internet to log in or create your account.');
      return;
    }
    $('auth').hidden = false;
    if (typeof location !== 'undefined' && location.protocol === 'file:') {
      say('Open this app via http://localhost or HTTPS (not file://) so sign-in and confirmation links work properly.');
    }
    return;
  }

  let offlineBoot = null;
  try {
    myProfile = await run(sb.from('profiles').select('name').eq('id', me.id).maybeSingle());
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    offlineBoot = getBootSnapshot(me.id);
    if (!offlineBoot?.profile) {
      showOfflineScreen('You are offline and have no saved photos yet. Connect to the internet and tap Retry.');
      return;
    }
    myProfile = offlineBoot.profile;
  }
  if (seq !== startSeq) return;

  if (!myProfile || editingProfile) {
    $('displayName').value = myProfile?.name || me.email?.split('@')[0] || '';
    $('cancelProfile').hidden = !myProfile;
    $('profile').hidden = false;
    return;
  }

  $('editProfileBtn').textContent = myProfile.name;
  $('editProfileBtn').hidden = false;

  const pendingInvite = storeGet('fg_pending_invite');
  if (pendingInvite && !offlineBoot) {
    storeSet('fg_pending_invite', null);
    if (UUID_RE.test(pendingInvite)) {
      try {
        const res = await run(sb.rpc('join_family', { code: pendingInvite }));
        handleJoinResult(res);
      } catch (err) {
        say(err?.message || 'Invite link is invalid or expired.', true);
      }
      if (seq !== startSeq) return;
    }
  }

  if (offlineBoot) {
    families = offlineBoot.families || [];
  } else {
    try {
      families = await run(sb.from('families').select('id, name, invite_code, created_by').order('name'));
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      offlineBoot = getBootSnapshot(me.id);
      if (!offlineBoot?.families?.length) {
        showOfflineScreen('You are offline and have no saved family data yet. Connect to the internet and tap Retry.');
        return;
      }
      families = offlineBoot.families;
    }
  }
  if (seq !== startSeq) return;

  if (!offlineBoot) {
    await pruneStaleFamilyBoot(me.id, families);
    if (seq !== startSeq) return;
  }

  if (!families.length) {
    family = null;
    names = {};
    resetGalleryState();
    resetChatState();
    if (offlineBoot) {
      showOfflineScreen('You are offline and have no saved photos yet. Connect to the internet and tap Retry.');
      return;
    }
    $('cancelSetup').hidden = true;
    $('setup').hidden = false;
    refreshMyPendingRequests().catch(() => { });
    return;
  }

  $('switchFamilyBtn').hidden = false;
  const savedId = storeGet('fg_family_id');
  family = families.find(f => f.id === savedId) || offlineBoot?.family || families[0];

  $('familySelect').replaceChildren(...families.map(f => new Option(f.name, f.id)));
  $('familySelect').value = family.id;
  $('familySelect').hidden = families.length <= 1;
  $('app').hidden = false;

  await enterFamily(offlineBoot);
}

function makeUnavailableBox(text) {
  return Object.assign(document.createElement('div'), {
    className: 'broken',
    textContent: text
  });
}

function updateTileCaption(figure, photo) {
  const cap = figure.querySelector('figcaption');
  cap.replaceChildren();
  const top = document.createElement('div');
  top.className = 'cap-top';
  const mine = photo.owner_id === me.id;
  const who = { private: 'Only me', family: 'Family', selected: 'Selected' }[photo.visibility] || 'Shared';
  let left;
  if (mine) {
    left = Object.assign(document.createElement('span'), { textContent: who });
  } else {
    left = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'tile-author plain',
      textContent: 'From ' + (names[photo.owner_id] || 'family')
    });
    left.addEventListener('click', e => {
      e.stopPropagation?.();
      openMemberProfile(photo.owner_id);
    });
  }

  const react = reactionState.get(photo.id);
  const right = document.createElement('span');
  right.textContent = react?.count ? `♥ ${react.count}` : '';
  top.append(left, right);
  cap.append(top);

  const subText = [photo.album, photo.caption].filter(Boolean).join(' · ');
  if (subText) {
    const sub = Object.assign(document.createElement('div'), { className: 'cap-sub', textContent: subText });
    cap.append(sub);
  }
}

function setFigureMedia(figure, photo, thumbUrl, keyUsed = null) {
  const existing = figure.querySelector('.thumb-btn, .broken');
  let node;

  if (thumbUrl) {
    const btn = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'thumb-btn',
      ariaLabel: photo.caption || 'Open photo'
    });
    const img = Object.assign(document.createElement('img'), {
      src: thumbUrl,
      loading: 'lazy',
      alt: photo.caption || 'Family photo'
    });
    if (keyUsed) img.dataset.key = keyUsed;
    img.addEventListener('error', () => {
      if (!retriedIds.has(photo.id)) {
        retriedIds.add(photo.id);
        recoverTileImage(figure, photo, img.dataset.key || keyUsed);
        return;
      }
      img.replaceWith(makeUnavailableBox(photo.media_type === 'video' ? 'Video preview unavailable' : 'Photo unavailable'));
    }, { once: true });
    btn.append(img);
    if (photo.media_type === 'video') {
      btn.append(Object.assign(document.createElement('span'), { className: 'badge', textContent: 'Video' }));
    }
    btn.addEventListener('click', () => openLightbox(photo.id));
    node = btn;
  } else {
    const box = makeUnavailableBox(photo.media_type === 'video' ? 'Video' : 'Photo unavailable');
    box.style.cursor = 'pointer';
    box.addEventListener('click', () => openLightbox(photo.id));
    node = box;
  }

  if (existing) existing.replaceWith(node);
  else figure.prepend(node);
}

function buildPhotoFigure(photo, thumbUrl, keyUsed) {
  const figure = document.createElement('figure');
  figure.dataset.id = photo.id;
  figure.append(document.createElement('figcaption'));
  setFigureMedia(figure, photo, thumbUrl, keyUsed);
  updateTileCaption(figure, photo);
  return figure;
}

async function signKeysMap(keys) {
  const unique = [...new Set(keys.filter(Boolean))];
  const map = new Map();
  if (!unique.length) return map;
  const data = await run(sb.storage.from('photos').createSignedUrls(unique, SIGNED_URL_TTL));
  (data || []).forEach((item, i) => {
    const key = item?.path || unique[i];
    if (key) map.set(key, item?.signedUrl || null);
  });
  return map;
}

async function resolveGridUrls(photos) {
  const primaryKeys = photos.map(p => (
    p.thumb_key && !missingThumbs.has(p.thumb_key)
      ? p.thumb_key
      : (p.media_type === 'image' ? p.file_key : null)
  ));
  const cachedUrls = await getCachedUrlsMap(me?.id, primaryKeys);
  const urlMap = new Map();
  const missingPrimary = [];

  for (const key of new Set(primaryKeys.filter(Boolean))) {
    const localUrl = cachedUrls.get(key);
    if (localUrl) urlMap.set(key, localUrl);
    else missingPrimary.push(key);
  }

  if (missingPrimary.length) {
    const signedMap = await signKeysMap(missingPrimary);
    for (const [k, v] of signedMap) {
      urlMap.set(k, v);
      if (v) cacheImageFromUrl(me?.id, k, v);
      else missingThumbs.add(k);
    }
  }

  // Fall back to full image if a thumbnail object is missing or unreadable
  const fallbackKeys = photos
    .filter(p => p.media_type === 'image' && p.thumb_key && !urlMap.get(p.thumb_key))
    .map(p => p.file_key);
  if (fallbackKeys.length) {
    const fbUrls = await getCachedUrlsMap(me?.id, fallbackKeys);
    const missingFb = [];
    for (const key of new Set(fallbackKeys)) {
      const localUrl = fbUrls.get(key);
      if (localUrl) urlMap.set(key, localUrl);
      else missingFb.push(key);
    }
    if (missingFb.length) {
      const fbMap = await signKeysMap(missingFb);
      for (const [k, v] of fbMap) {
        urlMap.set(k, v);
        if (v) cacheImageFromUrl(me?.id, k, v);
      }
    }
  }
  return urlMap;
}

async function recoverTileImage(figure, photo, failedKey) {
  try {
    await sb.auth.getSession().catch(() => { });
    const tryKeys = [];
    if (failedKey === photo.file_key) {
      if (photo.media_type === 'image') tryKeys.push(photo.file_key);
      if (photo.thumb_key) tryKeys.push(photo.thumb_key);
    } else {
      if (photo.thumb_key) tryKeys.push(photo.thumb_key);
      if (photo.media_type === 'image') tryKeys.push(photo.file_key);
    }

    const map = await signKeysMap(tryKeys);
    const chosenKey = tryKeys.find(k => map.get(k));
    const freshUrl = chosenKey ? map.get(chosenKey) : null;
    if (!freshUrl || !figure.isConnected) {
      const img = figure.querySelector('img');
      if (img) img.replaceWith(makeUnavailableBox(photo.media_type === 'video' ? 'Video preview unavailable' : 'Photo unavailable'));
      return;
    }

    thumbIssuedAt.set(photo.id, Date.now());
    if (chosenKey === photo.file_key) fullUrlCache.set(photo.file_key, { url: freshUrl, issuedAt: Date.now() });
    setFigureMedia(figure, photo, freshUrl, chosenKey);
  } catch {
    const img = figure.querySelector('img');
    if (img) img.replaceWith(makeUnavailableBox(photo.media_type === 'video' ? 'Video preview unavailable' : 'Photo unavailable'));
  }
}

function findGalleryFigure(photoId) {
  if (!photoId || !UUID_RE.test(String(photoId))) return null;
  return $('gallery')?.querySelector?.(`figure[data-id="${photoId}"]`) || null;
}

async function refreshStaleUrls(force = false) {
  if (!galleryPhotos.length) return;
  const now = Date.now();
  const stale = galleryPhotos.filter(p => {
    if (p.media_type === 'video' && !p.thumb_key) return false;
    const figure = findGalleryFigure(p.id);
    if (figure && !figure.querySelector('img')) return true;
    const issued = thumbIssuedAt.get(p.id) || 0;
    return force || (now - issued >= SIGNED_REFRESH_MS);
  });
  if (!stale.length) return;

  await sb.auth.getSession().catch(() => { });
  const urlMap = await resolveGridUrls(stale);
  const refreshedAt = Date.now();

  for (const photo of stale) {
    const keyUsed = photo.thumb_key && urlMap.get(photo.thumb_key)
      ? photo.thumb_key
      : (photo.media_type === 'image' ? photo.file_key : null);
    const url = keyUsed ? urlMap.get(keyUsed) : null;
    if (!url) continue;

    retriedIds.delete(photo.id);
    thumbIssuedAt.set(photo.id, refreshedAt);
    if (keyUsed === photo.file_key) fullUrlCache.set(photo.file_key, { url, issuedAt: refreshedAt });

    const figure = findGalleryFigure(photo.id);
    if (!figure) continue;
    const img = figure.querySelector('img');
    if (img) {
      img.dataset.key = keyUsed;
      img.src = url;
    } else {
      setFigureMedia(figure, photo, url, keyUsed);
    }
  }
}

function applyReactionsToState(photos, reactions) {
  for (const p of photos) reactionState.set(p.id, { count: 0, mine: false });
  for (const r of reactions || []) {
    const entry = reactionState.get(r.photo_id);
    if (!entry) continue;
    entry.count++;
    if (r.user_id === me.id) entry.mine = true;
  }
}

function appendPhotoFigures(photos, urlMap) {
  const emptyEl = $('gallery').querySelector('.empty');
  if (emptyEl) emptyEl.remove();

  const issuedAt = Date.now();
  for (const photo of photos) {
    renderedIds.add(photo.id);
    galleryPhotos.push(photo);
    const keyUsed = photo.thumb_key && urlMap.get(photo.thumb_key)
      ? photo.thumb_key
      : (photo.media_type === 'image' ? photo.file_key : null);
    const url = keyUsed ? urlMap.get(keyUsed) || null : null;
    if (url) {
      const isLocal = isLocalMediaUrl(url);
      thumbIssuedAt.set(photo.id, isLocal ? Number.MAX_SAFE_INTEGER : issuedAt);
      if (keyUsed === photo.file_key && !isLocal) {
        fullUrlCache.set(photo.file_key, { url, issuedAt });
      }
    }
    $('gallery').append(buildPhotoFigure(photo, url, keyUsed));
  }

  $('photoCount').textContent = `${galleryPhotos.length} shown`;
  $('slideshowBtn').hidden = !galleryPhotos.length;
}

let precacheRunning = false;
async function precacheFullImagesInBackground(photos) {
  const uid = me?.id;
  const seq = startSeq;
  if (precacheRunning || isAppOffline() || !uid || !Array.isArray(photos) || !photos.length) return;
  const images = photos.filter(p => p.media_type === 'image' && p.file_key);
  if (!images.length) return;
  precacheRunning = true;
  try {
    const cached = await getCachedUrlsMap(uid, images.map(p => p.file_key));
    if (seq !== startSeq || me?.id !== uid) return;
    const missing = images.filter(p => !cached.has(p.file_key));
    if (!missing.length) return;
    const urlMap = await signKeysMap(missing.map(p => p.file_key));
    if (seq !== startSeq || me?.id !== uid) return;
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(2, missing.length) }, async () => {
      while (nextIdx < missing.length && !isAppOffline() && seq === startSeq && me?.id === uid) {
        const p = missing[nextIdx++];
        const url = urlMap.get(p.file_key);
        if (url) await cacheImageFromUrl(uid, p.file_key, url);
      }
    });
    await Promise.all(workers);
  } catch { } finally {
    precacheRunning = false;
  }
}

async function checkForNewPhotos(albumFilter) {
  let headQuery = sb.from('photos')
    .select('id, created_at', { count: 'exact' })
    .eq('family_id', family.id)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1);
  if (albumFilter) headQuery = headQuery.eq('album', albumFilter);
  const { data, count, error } = await headQuery;
  if (error) throw error;
  return { latestId: data?.[0]?.id || null, totalCount: count ?? 0 };
}

async function loadGallery(reset, forceSync = false) {
  if (reset) resetGalleryState();
  if (forceSync) missingThumbs.clear();
  let req = ++galleryReq;
  const albumFilter = $('albumFilter')?.value || '';
  const metaKey = `${me.id}:${family.id}:${albumFilter}`;

  if (reset && !forceSync) {
    const cached = await cacheGetMeta(metaKey);
    if (req !== galleryReq) return;
    if (cached && Array.isArray(cached.photos)) {
      if (cached.photos.length) {
        const cachedUrlMap = await resolveGridUrls(cached.photos);
        if (req !== galleryReq) return;
        applyReactionsToState(cached.photos, cached.reactions || []);
        appendPhotoFigures(cached.photos, cachedUrlMap);
        shown = cached.photos.length;
        $('more').hidden = cached.totalCount <= cached.photos.length;
      } else {
        $('more').hidden = true;
        showEmptyStateIfNeeded();
      }

      if (isAppOffline()) return;

      // Check only if something was added or removed before re-fetching full list
      try {
        const { latestId, totalCount } = await checkForNewPhotos(albumFilter);
        if (req !== galleryReq) return;
        if (totalCount === cached.totalCount && latestId === (cached.photos[0]?.id || null)) {
          precacheFullImagesInBackground(cached.photos);
          return;
        }
      } catch {
        return;
      }

      resetGalleryState();
      req = ++galleryReq;
    }
  }

  const cols = 'id, owner_id, file_key, thumb_key, media_type, caption, album, taken_at, created_at, visibility';
  let query = (reset
    ? sb.from('photos').select(cols, { count: 'exact' })
    : sb.from('photos').select(cols))
    .eq('family_id', family.id)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(shown, shown + PAGE - 1);

  if (albumFilter) query = query.eq('album', albumFilter);

  const res = await query;
  if (res.error) throw res.error;
  if (req !== galleryReq) return;

  const photos = res.data || [];
  const totalCount = reset ? (res.count ?? photos.length) : null;
  $('more').hidden = photos.length < PAGE;
  shown += photos.length;

  if (reset && !photos.length) {
    await cacheSetMeta(metaKey, { totalCount: 0, photos: [], reactions: [], savedAt: Date.now() });
    showEmptyStateIfNeeded();
    return;
  }

  const fresh = photos.filter(p => !renderedIds.has(p.id));
  if (!fresh.length) return;

  const [urlMap, reactions] = await Promise.all([
    resolveGridUrls(fresh),
    run(sb.from('photo_reactions').select('photo_id, user_id').in('photo_id', fresh.map(p => p.id)))
  ]);
  if (req !== galleryReq) return;

  applyReactionsToState(fresh, reactions);
  appendPhotoFigures(fresh, urlMap);
  precacheFullImagesInBackground(fresh);

  if (reset) {
    await cacheSetMeta(metaKey, { totalCount, photos, reactions, savedAt: Date.now() });
  }
}

async function getFullSignedUrl(photo, forceFresh = false) {
  if (!forceFresh && photo.media_type === 'image') {
    const urls = await getCachedUrlsMap(me?.id, [photo.file_key]);
    const localUrl = urls.get(photo.file_key);
    if (localUrl) return localUrl;
  }
  const cached = fullUrlCache.get(photo.file_key);
  if (!forceFresh && cached && Date.now() - cached.issuedAt < SIGNED_REFRESH_MS) {
    return cached.url;
  }
  const { signedUrl } = await run(sb.storage.from('photos').createSignedUrl(photo.file_key, SIGNED_URL_TTL));
  if (signedUrl) {
    fullUrlCache.set(photo.file_key, { url: signedUrl, issuedAt: Date.now() });
    if (photo.media_type === 'image') cacheImageFromUrl(me?.id, photo.file_key, signedUrl);
  }
  return signedUrl;
}

function updateLikeButton(photoId) {
  const entry = reactionState.get(photoId) || { count: 0, mine: false };
  $('lbLike').textContent = `${entry.mine ? '♥' : '♡'} ${entry.count || ''}`.trim();
  const figure = findGalleryFigure(photoId);
  const photo = galleryPhotos.find(p => p.id === photoId);
  if (figure && photo) updateTileCaption(figure, photo);
}

async function loadComments(photo) {
  const comments = await run(
    sb.from('photo_comments')
      .select('id, user_id, body, created_at')
      .eq('photo_id', photo.id)
      .order('created_at', { ascending: true })
  );
  const list = $('lbComments');
  list.replaceChildren();
  const countEl = $('lbCommentCount');
  const syncCount = n => { if (countEl) countEl.textContent = n ? `${n}` : ''; };
  syncCount(comments.length);
  if (!comments.length) {
    list.append(Object.assign(document.createElement('li'), {
      className: 'comment-empty',
      textContent: 'No comments yet — leave the first note!'
    }));
    return;
  }
  for (const c of comments) {
    const li = Object.assign(document.createElement('li'), { className: 'comment-item' });
    const authorLabel = c.user_id === me.id ? 'You' : (names[c.user_id] || 'Family');
    const avatar = Object.assign(document.createElement('span'), {
      className: 'comment-avatar',
      textContent: authorLabel.charAt(0).toUpperCase() || '?'
    });
    avatar.setAttribute('aria-hidden', 'true');
    const content = Object.assign(document.createElement('div'), { className: 'comment-content' });
    const meta = Object.assign(document.createElement('div'), { className: 'comment-meta' });
    const authorEl = Object.assign(document.createElement('strong'), { textContent: authorLabel });
    meta.append(authorEl);
    if (c.created_at) {
      meta.append(Object.assign(document.createElement('span'), {
        className: 'comment-time',
        textContent: formatChatTime(c.created_at)
      }));
    }
    const bodyEl = Object.assign(document.createElement('p'), {
      className: 'comment-body',
      textContent: c.body
    });
    content.append(meta, bodyEl);
    li.append(avatar, content);
    if (c.user_id === me.id || photo.owner_id === me.id) {
      const del = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'comment-del plain danger',
        textContent: '×'
      });
      del.setAttribute('aria-label', 'Delete comment');
      on(del, 'click', async () => {
        await run(sb.from('photo_comments').delete().eq('id', c.id));
        li.remove();
        const remaining = list.querySelectorAll('.comment-item').length;
        syncCount(remaining);
        if (!remaining) {
          list.append(Object.assign(document.createElement('li'), {
            className: 'comment-empty',
            textContent: 'No comments yet — leave the first note!'
          }));
        }
      });
      li.append(del);
    }
    list.append(li);
  }
  list.scrollTop = list.scrollHeight;
}

let activeProfileUid = null;
let profileReqSeq = 0;

function closeMemberProfile() {
  activeProfileUid = null;
  profileReqSeq++;
  const dlg = $('memberProfileDialog');
  if (!dlg) return;
  if (dlg.open && typeof dlg.close === 'function') dlg.close();
  else dlg.open = false;
  syncNavHistory();
}

function isReviewableProfileSnap(m) {
  if (!m || m.kind !== 'snap') return false;
  const st = getSnapState(m);
  return !st.expired && st.maxViews === null;
}

function buildSnapRowLabel(m) {
  const mine = m.sender_id === me?.id;
  const peerLabel = m._peerName ? ` (${mine ? 'to ' : 'from '}${m._peerName})` : '';
  return `Saved Snap · Tap to review${peerLabel}`;
}

async function openMemberProfile(userId) {
  if (!family || !me || !userId) return;
  const dlg = $('memberProfileDialog');
  if (!dlg) return;
  if (!$('menuPanel').hidden) setMenuOpen(false);

  const req = ++profileReqSeq;
  activeProfileUid = userId;
  const isMe = userId === me.id;
  const displayName = isMe ? (myProfile?.name || names[userId] || 'You') : (names[userId] || 'Member');
  const isCreator = family.created_by === userId;
  const roleParts = [];
  if (isMe) roleParts.push('You');
  if (isCreator) roleParts.push('Family creator');
  if (!roleParts.length) roleParts.push('Family member');

  $('mpAvatar').textContent = displayName.trim().charAt(0).toUpperCase() || '?';
  $('mpName').textContent = displayName;
  $('mpRole').textContent = roleParts.join(' · ');
  $('mpMsgBtn').hidden = isMe;
  $('mpSnapBtn').hidden = isMe;
  $('mpEditNameBtn').hidden = !isMe;

  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.open = true;
  }
  syncNavHistory();

  // Render cached/in-memory shared photos for this member immediately
  const renderMemberPhotos = async photos => {
    if (req !== profileReqSeq) return;
    const list = (photos || []).filter(p => p.visibility !== 'private').slice(0, 12);
    $('mpPhotosCount').textContent = list.length ? `${list.length} shared` : '';
    const grid = $('mpPhotosGrid');
    grid.replaceChildren();
    if (!list.length) {
      grid.append(Object.assign(document.createElement('p'), {
        className: 'mp-empty',
        textContent: 'No shared images yet.'
      }));
      return;
    }
    const urlMap = await resolveGridUrls(list);
    if (req !== profileReqSeq) return;
    for (const p of list) {
      const keyUsed = p.thumb_key && urlMap.get(p.thumb_key)
        ? p.thumb_key
        : (p.media_type === 'image' ? p.file_key : null);
      const url = keyUsed ? urlMap.get(keyUsed) : null;
      const btn = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'mp-photo-btn',
        ariaLabel: p.caption || 'Open photo'
      });
      if (url) {
        btn.append(Object.assign(document.createElement('img'), {
          src: url,
          alt: p.caption || 'Family photo',
          loading: 'lazy'
        }));
      } else {
        btn.append(makeUnavailableBox(p.media_type === 'video' ? 'Video' : 'Photo'));
      }
      if (p.media_type === 'video') {
        btn.append(Object.assign(document.createElement('span'), { className: 'badge', textContent: 'Video' }));
      }
      btn.addEventListener('click', () => {
        if (!galleryPhotos.some(g => g.id === p.id)) galleryPhotos.push(p);
        openLightbox(p.id);
      });
      grid.append(btn);
    }
  };

  const renderMemberSnaps = snaps => {
    if (req !== profileReqSeq) return;
    const list = (snaps || []).filter(isReviewableProfileSnap).slice(0, 12);
    $('mpSnapsCount').textContent = list.length ? `${list.length} saved` : '';
    const ul = $('mpSnapsList');
    ul.replaceChildren();
    if (!list.length) {
      ul.append(Object.assign(document.createElement('li'), {
        className: 'mp-empty',
        textContent: 'No saved Snaps available to review yet.'
      }));
      return;
    }
    for (const m of list) {
      const li = Object.assign(document.createElement('li'), { className: 'mp-snap-item' });
      const btn = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'snap-btn',
        textContent: buildSnapRowLabel(m)
      });
      on(btn, 'click', () => openSnapViewer(m));
      const time = Object.assign(document.createElement('small'), {
        textContent: m._pending ? 'Pending' : formatChatTime(m.created_at)
      });
      li.append(btn, time);
      ul.append(li);
    }
  };

  const localPhotos = galleryPhotos.filter(p => p.owner_id === userId && p.visibility !== 'private');
  await renderMemberPhotos(localPhotos);

  const cachedSnaps = [];
  if (isMe) {
    for (const peer of chatPeersData) {
      if (!peer.chatId) continue;
      const cached = await cacheGetMeta(`chatThread:${me.id}:${peer.chatId}`);
      for (const m of cached?.messages || []) {
        if (m.sender_id === me.id && isReviewableProfileSnap(m)) {
          cachedSnaps.push({ ...m, _peerName: peer.name });
        }
      }
    }
  } else {
    const peerEntry = chatPeersData.find(p => p.peerId === userId);
    if (peerEntry?.chatId) {
      const cached = await cacheGetMeta(`chatThread:${me.id}:${peerEntry.chatId}`);
      for (const m of cached?.messages || []) {
        if (isReviewableProfileSnap(m)) cachedSnaps.push(m);
      }
    }
  }
  cachedSnaps.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  renderMemberSnaps(cachedSnaps);

  if (isAppOffline()) return;

  // Refresh latest shared photos and saved (non-expiring) Snaps from Supabase in parallel
  try {
    const cols = 'id, owner_id, file_key, thumb_key, media_type, caption, album, taken_at, created_at, visibility';
    const photosPromise = run(
      sb.from('photos')
        .select(cols)
        .eq('family_id', family.id)
        .eq('owner_id', userId)
        .neq('visibility', 'private')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(12)
    );
    let snapsPromise = Promise.resolve([]);
    if (isMe) {
      const cids = chatPeersData.map(p => p.chatId).filter(Boolean);
      if (cids.length) {
        snapsPromise = run(
          sb.from('messages')
            .select('id, chat_id, sender_id, kind, file_key, view_once, max_views, view_count, opened_at, consumed, created_at')
            .in('chat_id', cids)
            .eq('kind', 'snap')
            .eq('sender_id', me.id)
            .eq('consumed', false)
            .eq('view_once', false)
            .is('max_views', null)
            .order('created_at', { ascending: false })
            .limit(12)
        ).then(rows => (rows || []).map(r => ({
          ...r,
          _peerName: chatPeersData.find(p => p.chatId === r.chat_id)?.name || 'Member'
        })));
      }
    } else {
      const peerChatId = chatPeersData.find(p => p.peerId === userId)?.chatId;
      if (peerChatId) {
        snapsPromise = run(
          sb.from('messages')
            .select('id, chat_id, sender_id, kind, file_key, view_once, max_views, view_count, opened_at, consumed, created_at')
            .eq('chat_id', peerChatId)
            .eq('kind', 'snap')
            .eq('consumed', false)
            .eq('view_once', false)
            .is('max_views', null)
            .order('created_at', { ascending: false })
            .limit(12)
        );
      }
    }
    const [freshPhotos, freshSnaps] = await Promise.all([photosPromise, snapsPromise]);
    if (req !== profileReqSeq) return;
    if (Array.isArray(freshPhotos)) await renderMemberPhotos(freshPhotos);
    if (Array.isArray(freshSnaps) && (freshSnaps.length || !cachedSnaps.length)) {
      renderMemberSnaps(freshSnaps);
    }
  } catch (err) {
    if (!isNetworkError(err)) say(err?.message || 'Could not load member profile.', true);
  }
}

async function openLightbox(photoId) {
  const idx = galleryPhotos.findIndex(p => p.id === photoId);
  if (idx === -1) return;
  activeLightboxIdx = idx;
  const photo = galleryPhotos[idx];

  const dlg = $('lightbox');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.open = true;
  }
  resetLbZoom();
  setLbDrawerOpen(false);
  if ($('lbZoomBtn')) $('lbZoomBtn').hidden = photo.media_type !== 'image';
  syncNavHistory();

  $('lbTitle').textContent = `${idx + 1} of ${galleryPhotos.length}`;
  $('lbPrev').disabled = idx <= 0;
  $('lbNext').disabled = idx >= galleryPhotos.length - 1;

  const ownerName = photo.owner_id === me.id ? 'You' : (names[photo.owner_id] || 'Family');
  const dateText = formatDate(photo.taken_at || photo.created_at);
  const visLabel = { private: 'Only me', family: 'Whole family', selected: 'Selected' }[photo.visibility] || '';
  $('lbMeta').textContent = [ownerName, dateText, photo.album, visLabel].filter(Boolean).join(' · ');
  $('lbCaption').textContent = photo.caption || '';
  $('lbCaption').hidden = !photo.caption;
  updateLikeButton(photo.id);

  $('lbStage').replaceChildren();
  $('lbComments').replaceChildren();
  if ($('lbCommentCount')) $('lbCommentCount').textContent = '';

  const mine = photo.owner_id === me.id;
  $('lbEdit').hidden = !mine;
  $('lbEdit').open = false;
  if (mine) {
    $('lbAlbumInput').value = photo.album || '';
    $('lbCaptionInput').value = photo.caption || '';
    $('lbVisibility').value = photo.visibility;
    const otherCount = syncPeopleCheckboxes($('lbPeople'), new Set());
    const selOpt = $('lbVisibility').querySelector('option[value="selected"]');
    if (selOpt) selOpt.disabled = otherCount === 0;
    $('lbPeople').hidden = photo.visibility !== 'selected' || otherCount === 0;
    if (photo.visibility === 'selected') {
      run(sb.from('photo_shares').select('user_id').eq('photo_id', photo.id)).then(shares => {
        if (activeLightboxIdx !== idx) return;
        const selectedSet = new Set((shares || []).map(s => s.user_id));
        syncPeopleCheckboxes($('lbPeople'), selectedSet);
      }).catch(() => { });
    }
  }

  // Load comments in background so photo opens immediately without waiting on comments/offline errors
  loadComments(photo).catch(() => { });

  const renderLightboxMedia = url => {
    if (activeLightboxIdx !== idx) return;
    if (!url) {
      if ($('lbZoomBtn')) $('lbZoomBtn').hidden = true;
      $('lbStage').replaceChildren(makeUnavailableBox('Media unavailable'));
      return;
    }
    if (photo.media_type === 'video') {
      if ($('lbZoomBtn')) $('lbZoomBtn').hidden = true;
      const video = Object.assign(document.createElement('video'), {
        src: url,
        controls: true,
        playsInline: true
      });
      $('lbStage').replaceChildren(video);
      return;
    }
    if ($('lbZoomBtn')) $('lbZoomBtn').hidden = false;
    const existingImg = $('lbStage').querySelector('img');
    if (existingImg) {
      if (existingImg.src !== url) existingImg.src = url;
      return;
    }
    const img = Object.assign(document.createElement('img'), {
      src: url,
      alt: photo.caption || 'Family photo',
      title: 'Double-click or pinch to zoom'
    });
    let retriedLightbox = false;
    img.addEventListener('error', async () => {
      if (!retriedLightbox) {
        retriedLightbox = true;
        const fresh = await getFullSignedUrl(photo, true).catch(() => null);
        if (fresh && activeLightboxIdx === idx) {
          img.src = fresh;
          return;
        }
      }
      if ($('lbZoomBtn')) $('lbZoomBtn').hidden = true;
      img.replaceWith(makeUnavailableBox('Media unavailable'));
    });
    $('lbStage').replaceChildren(img);
    applyLbZoom();
  };

  // Show cached full photo or already-rendered grid thumbnail immediately (0ms perceived delay)
  let renderedInstant = false;
  if (photo.media_type === 'image') {
    const cachedFull = (await getCachedUrlsMap(me?.id, [photo.file_key])).get(photo.file_key)
      || fullUrlCache.get(photo.file_key)?.url;
    if (activeLightboxIdx !== idx) return;
    if (cachedFull) {
      renderLightboxMedia(cachedFull);
      return;
    }
    const thumbSrc = findGalleryFigure(photo.id)?.querySelector?.('img')?.src;
    if (thumbSrc) {
      renderLightboxMedia(thumbSrc);
      renderedInstant = true;
    }
  }
  if (!renderedInstant) $('lbStage').replaceChildren(makeUnavailableBox('Loading...'));

  try {
    const fullUrl = await getFullSignedUrl(photo);
    renderLightboxMedia(fullUrl);
  } catch (err) {
    if (!renderedInstant) {
      $('lbStage').replaceChildren(makeUnavailableBox('Media unavailable'));
      say(err?.message || 'Could not load photo.', true);
    }
  }
}

// Extract EXIF DateTimeOriginal (0x9003) / DateTime (0x0132) before canvas strips metadata
async function extractTakenAt(file) {
  try {
    if (file.type && file.type !== 'image/jpeg' && !/\.jpe?g$/i.test(file.name)) {
      return file.lastModified ? new Date(file.lastModified).toISOString() : null;
    }
    const buf = await file.slice(0, 131072).arrayBuffer();
    const view = new DataView(buf);
    if (view.byteLength < 12 || view.getUint16(0) !== 0xFFD8) {
      return file.lastModified ? new Date(file.lastModified).toISOString() : null;
    }
    let offset = 2;
    while (offset + 4 < view.byteLength) {
      const marker = view.getUint16(offset);
      offset += 2;
      if (marker === 0xFFE1) {
        const segLen = view.getUint16(offset);
        if (offset + 8 < view.byteLength && view.getUint32(offset + 2) === 0x45786966 && view.getUint16(offset + 6) === 0) {
          const tiff = offset + 8;
          const le = view.getUint16(tiff) === 0x4949;
          const u16 = p => view.getUint16(p, le);
          const u32 = p => view.getUint32(p, le);
          const readAscii = (p, len) => {
            let s = '';
            for (let i = 0; i < len - 1 && p + i < view.byteLength; i++) s += String.fromCharCode(view.getUint8(p + i));
            return s;
          };
          const readIfd = dirOff => {
            if (!dirOff || tiff + dirOff + 2 > view.byteLength) return {};
            const pos = tiff + dirOff;
            const count = u16(pos);
            const found = {};
            for (let i = 0; i < count; i++) {
              const e = pos + 2 + i * 12;
              if (e + 12 > view.byteLength) break;
              const tag = u16(e);
              const cnt = u32(e + 4);
              if (tag === 0x8769) found.exifPtr = u32(e + 8);
              if ((tag === 0x9003 || tag === 0x0132) && cnt >= 19) {
                const valOff = cnt <= 4 ? e + 8 : tiff + u32(e + 8);
                found[tag] = readAscii(valOff, 20);
              }
            }
            return found;
          };
          const ifd0 = readIfd(u32(tiff + 4));
          const exif = ifd0.exifPtr ? readIfd(ifd0.exifPtr) : {};
          const raw = exif[0x9003] || ifd0[0x0132];
          if (raw && /^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}/.test(raw)) {
            const iso = raw.slice(0, 10).replace(/:/g, '-') + 'T' + raw.slice(11, 19);
            const dt = new Date(iso);
            if (!Number.isNaN(dt.getTime())) return dt.toISOString();
          }
        }
        offset += segLen;
      } else if ((marker & 0xFF00) !== 0xFF00 || marker === 0xFFDA) {
        break;
      } else {
        offset += view.getUint16(offset);
      }
    }
  } catch { }
  return file.lastModified ? new Date(file.lastModified).toISOString() : null;
}

function toJpegBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => (blob ? resolve(blob) : reject(new Error('Could not encode image as JPEG.'))),
      'image/jpeg',
      quality
    );
  });
}

async function renderScaledJpeg(source, srcW, srcH, maxSide, qualities, maxBytes) {
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(srcW * scale));
  canvas.height = Math.max(1, Math.round(srcH * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable.');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);

  for (const q of qualities) {
    const blob = await toJpegBlob(canvas, q);
    if (!maxBytes || blob.size <= maxBytes) return blob;
  }
  throw new Error('Image is still over 5 MB after compression.');
}

async function captureVideoThumb(file) {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.src = url;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 4000);
      video.onloadeddata = () => { clearTimeout(timer); resolve(); };
      video.onerror = () => { clearTimeout(timer); reject(new Error('decode')); };
    });
    if (!video.videoWidth || !video.videoHeight) return null;
    return await renderScaledJpeg(video, video.videoWidth, video.videoHeight, 400, [0.75], MAX_IMAGE_BYTES);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function prepareMedia(file) {
  const takenAt = await extractTakenAt(file);
  const lower = file.name.toLowerCase();
  const isVideo = Boolean(VIDEO_EXT[file.type]) || /\.(mp4|webm|mov)$/.test(lower);

  if (isVideo) {
    if (file.size > MAX_VIDEO_BYTES) throw new Error(`${file.name} exceeds the 25 MB video limit.`);
    const contentType = VIDEO_EXT[file.type] ? file.type : (lower.endsWith('.webm') ? 'video/webm' : lower.endsWith('.mov') ? 'video/quicktime' : 'video/mp4');
    const ext = VIDEO_EXT[contentType] || 'mp4';
    const thumbBlob = await captureVideoThumb(file);
    return { mediaType: 'video', mainBlob: file, contentType, ext, thumbBlob, takenAt };
  }

  const image = await createImageBitmap(file, { imageOrientation: 'from-image' })
    .catch(() => { throw new Error(`This browser cannot read ${file.name}. Try a JPG, PNG, or MP4.`); });
  try {
    if (!image.width || !image.height) throw new Error(`${file.name} has invalid dimensions.`);
    const mainBlob = await renderScaledJpeg(image, image.width, image.height, 2000, [0.82, 0.7, 0.55], MAX_IMAGE_BYTES);
    const thumbBlob = await renderScaledJpeg(image, image.width, image.height, 400, [0.75], MAX_IMAGE_BYTES);
    return { mediaType: 'image', mainBlob, contentType: 'image/jpeg', ext: 'jpg', thumbBlob, takenAt };
  } finally {
    image.close();
  }
}

function clearPreviews() {
  for (const url of previewUrls) URL.revokeObjectURL(url);
  previewUrls = [];
  pendingFiles = [];
  $('files').value = '';
  $('cameraFile').value = '';
  $('uploadPreview').replaceChildren();
  $('uploadPreview').hidden = true;
  $('clearFilesBtn').hidden = true;
}

function addPendingFiles(newFiles) {
  if (!newFiles.length) return;
  pendingFiles = [...pendingFiles, ...newFiles];
  renderPreviews(pendingFiles);
}

function renderPreviews(files) {
  for (const url of previewUrls) URL.revokeObjectURL(url);
  previewUrls = [];
  $('uploadPreview').replaceChildren();
  $('uploadPreview').hidden = !files.length;
  $('clearFilesBtn').hidden = !files.length;
  if (!files.length) return;
  files.slice(0, 12).forEach(file => {
    const item = document.createElement('div');
    item.className = 'preview-item';
    const isVid = Boolean(VIDEO_EXT[file.type]) || /\.(mp4|webm|mov)$/i.test(file.name);
    if (!isVid && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(file);
      previewUrls.push(url);
      item.append(Object.assign(document.createElement('img'), { src: url, alt: file.name }));
    } else {
      item.append(Object.assign(document.createElement('div'), { className: 'vid-chip', textContent: isVid ? 'Video' : 'File' }));
    }
    item.append(Object.assign(document.createElement('span'), { textContent: file.name }));
    $('uploadPreview').append(item);
  });
  if (files.length > 12) {
    $('uploadPreview').append(Object.assign(document.createElement('div'), {
      className: 'preview-item',
      textContent: `+${files.length - 12} more`
    }));
  }
}

async function uploadFiles(files, opts = null) {
  const visibility = opts ? opts.visibility : $('visibility').value;
  const chosen = opts ? (opts.chosen || []) : [...$('people').querySelectorAll('input:checked')].map(box => box.value);
  if (visibility === 'selected' && !chosen.length) throw new Error('Choose at least one person.');
  if (!files.length) throw new Error('Choose or take at least one photo or video.');

  const album = opts ? opts.album : ($('album').value.trim() || null);
  const caption = opts ? opts.caption : ($('caption').value.trim() || null);
  const queueOfflineFiles = async list => {
    for (const f of list) {
      await outboxAdd({
        id: uuid(),
        kind: 'photo',
        ownerId: me.id,
        familyId: family.id,
        visibility,
        chosen,
        album,
        caption,
        blob: f,
        fileName: f.name || 'photo.jpg',
        fileType: f.type || 'image/jpeg',
        lastModified: f.lastModified || Date.now(),
        created_at: new Date().toISOString()
      });
    }
    $('upload').reset();
    $('people').hidden = true;
    clearPreviews();
    closeUploadDialog();
    say(`Offline — saved ${list.length} item(s) to upload queue. Will sync automatically when online.`);
  };

  if (!opts?.fromOutbox && typeof navigator !== 'undefined' && navigator.onLine === false) {
    await queueOfflineFiles(files);
    return;
  }

  uploadCancelled = false;
  $('cancelUpload').hidden = false;
  $('cancelUpload').disabled = false;

  let uploadedAny = false;
  let completed = 0;
  let nextIdx = 0;

  async function uploadOne(file) {
    if (uploadCancelled) return;
    const prepared = await prepareMedia(file);
    if (uploadCancelled) return;

    const id = uuid();
    const file_key = `${me.id}/${id}.${prepared.ext}`;
    const thumb_key = prepared.thumbBlob ? `${me.id}/thumbs/${id}.jpg` : null;

    await run(sb.storage.from('photos').upload(file_key, prepared.mainBlob, { contentType: prepared.contentType }));
    if (thumb_key) {
      try {
        await run(sb.storage.from('photos').upload(thumb_key, prepared.thumbBlob, { contentType: 'image/jpeg' }));
      } catch (err) {
        await Promise.resolve(sb.storage.from('photos').remove([file_key])).catch(() => { });
        throw err;
      }
    }

    const cleanupStorage = () => Promise.resolve(
      sb.storage.from('photos').remove([file_key, thumb_key].filter(Boolean))
    ).catch(() => { });

    try {
      await run(sb.from('photos').insert({
        id,
        family_id: family.id,
        file_key,
        thumb_key,
        media_type: prepared.mediaType,
        caption,
        album,
        taken_at: prepared.takenAt,
        visibility
      }));
    } catch (err) {
      await cleanupStorage();
      throw err;
    }

    if (visibility === 'selected') {
      try {
        await run(sb.from('photo_shares').insert(chosen.map(user_id => ({ photo_id: id, user_id }))));
      } catch (err) {
        await Promise.resolve(sb.from('photos').delete().eq('id', id)).catch(() => { });
        await cleanupStorage();
        throw err;
      }
    }
    uploadedAny = true;
    if (prepared.mediaType === 'image') await cachePutBlob(me.id, file_key, prepared.mainBlob);
    if (thumb_key && prepared.thumbBlob) await cachePutBlob(me.id, thumb_key, prepared.thumbBlob);
    completed++;
    say(`Uploaded ${completed} of ${files.length}...`);
  }

  try {
    say(`Uploading 0 of ${files.length}...`);
    const workers = Array.from({ length: Math.min(2, files.length) }, async () => {
      while (nextIdx < files.length && !uploadCancelled) {
        const idx = nextIdx++;
        await uploadOne(files[idx]);
      }
    });
    await Promise.all(workers);

    $('upload').reset();
    $('people').hidden = true;
    clearPreviews();
    if (!uploadCancelled) closeUploadDialog();
    say(uploadCancelled ? `Cancelled after uploading ${completed} item(s).` : 'Uploaded.');
  } catch (err) {
    if (!opts?.fromOutbox && !uploadedAny && isNetworkError(err)) {
      await queueOfflineFiles(files);
      return;
    }
    throw err;
  } finally {
    $('cancelUpload').hidden = true;
    if (uploadedAny) {
      await cacheClearMeta();
      await refreshAlbums().catch(() => { });
      await loadGallery(true, true).catch(err => say(err?.message || 'Uploaded, but failed to refresh gallery.', true));
    }
  }
}

function bindEvents() {
  on($('auth'), 'submit', async e => {
    const login = { email: $('email').value.trim(), password: $('password').value };
    if (!login.email) throw new Error('Enter your email.');
    $('resend').hidden = true;
    if (e.submitter?.value === 'signup') {
      const options = authRedirectOptions();
      const data = await run(sb.auth.signUp(options ? { ...login, options } : login));
      if (!data.session) {
        $('resend').hidden = false;
        if (Array.isArray(data.user?.identities) && data.user.identities.length === 0) {
          return say('This email already has an account. Click "Log in", or confirm your email from your inbox/spam.');
        }
        return say('Confirmation email sent. Check your inbox (and spam), open the link, then click "Log in".');
      }
    } else {
      try {
        await run(sb.auth.signInWithPassword(login));
      } catch (err) {
        if (/email not confirmed/i.test(err?.message || '')) {
          $('resend').hidden = false;
          throw new Error('Email not confirmed yet. Check your inbox/spam or click "Resend confirmation email".');
        }
        throw err;
      }
    }
    $('auth').reset();
    await start();
  });

  on($('forgot'), 'click', async () => {
    const email = $('email').value.trim();
    if (!email) throw new Error('Enter your email above first.');
    const redirectTo = typeof location !== 'undefined' && location.protocol?.startsWith('http')
      ? location.origin + location.pathname : undefined;
    await run(sb.auth.resetPasswordForEmail(email, redirectTo ? { redirectTo } : undefined));
    say('Password reset email sent. Check your inbox and spam folder.');
  });

  on($('recovery'), 'submit', async () => {
    const password = $('newPassword').value;
    if (password.length < 8) throw new Error('Password must be at least 8 characters.');
    await run(sb.auth.updateUser({ password }));
    passwordRecoveryMode = false;
    $('recovery').reset();
    say('Password updated.');
    await start();
  });

  on($('resend'), 'click', async () => {
    const email = $('email').value.trim();
    if (!email) throw new Error('Enter your email above first.');
    const options = authRedirectOptions();
    await run(sb.auth.resend(options ? { type: 'signup', email, options } : { type: 'signup', email }));
    say('Confirmation email resent. Check your inbox and spam folder.');
  });

  $('menuBtn').addEventListener('click', e => {
    e.stopPropagation();
    const opening = $('menuPanel').hidden;
    setMenuOpen(opening);
    if (opening && family?.created_by === me?.id) refreshPendingRequests().catch(() => { });
  });

  document.addEventListener('click', e => {
    if (!$('menuPanel').hidden && !e.target.closest?.('.menu-wrap')) setMenuOpen(false);
  });

  on($('editProfileBtn'), 'click', () => {
    setMenuOpen(false);
    editingProfile = true;
    start().catch(err => say(err?.message || 'Failed to open profile.', true));
  });

  on($('cancelProfile'), 'click', () => {
    editingProfile = false;
    start().catch(err => say(err?.message || 'Failed to return.', true));
  });

  on($('profile'), 'submit', async () => {
    const name = $('displayName').value.trim();
    if (!name) throw new Error('Enter your name.');
    await run(sb.from('profiles').upsert({ id: me.id, name }));
    editingProfile = false;
    $('profile').reset();
    await start();
  });

  $('themeQuickBtn')?.addEventListener('click', () => {
    const keys = Object.keys(THEMES);
    const cur = (typeof document !== 'undefined' && document.documentElement?.dataset?.theme) || storeGet('fg_theme') || 'indigo';
    const next = keys[(keys.indexOf(cur) + 1) % keys.length];
    applyTheme(next);
  });

  $('themePicker')?.addEventListener('click', e => {
    const btn = e.target?.closest?.('[data-theme]');
    if (!btn) return;
    applyTheme(btn.dataset.theme);
  });

  on($('switchFamilyBtn'), 'click', () => {
    setMenuOpen(false);
    hideAllViews();
    $('cancelSetup').hidden = !families.length;
    $('setup').hidden = false;
    syncNavHistory();
    refreshMyPendingRequests().catch(() => { });
  });

  on($('cancelSetup'), 'click', () => {
    hideAllViews();
    $('app').hidden = false;
    syncNavHistory();
  });

  $('familySelect').addEventListener('change', async e => {
    const next = families.find(f => f.id === e.target.value);
    if (!next) return;
    family = next;
    say('');
    try { await enterFamily(); } catch (err) { say(err?.message || 'Failed to switch family.', true); }
  });

  on($('copyInvite'), 'click', () =>
    copyText(buildInviteLink(family?.invite_code), 'Invite link copied.', 'Invite link')
  );

  on($('copyInviteCode'), 'click', () =>
    copyText(family?.invite_code, 'Invite code copied.', 'Invite code')
  );

  on($('rotateInvite'), 'click', async () => {
    if (!confirm('Generate a new invite code? The old invite link and code will stop working immediately.')) return;
    const newCode = await run(sb.rpc('rotate_invite_code', { f: family.id }));
    family.invite_code = newCode;
    updateInviteDisplay();
    say('New invite link generated.');
  });

  on($('leaveFamily'), 'click', async () => {
    if (!confirm(`Leave ${family.name}? Your photos in this family will be removed.`)) return;
    const leftId = family.id;
    const leftName = family.name;
    await run(sb.rpc('leave_family', { f: leftId }));
    await evictFamilyFromCache(leftId);
    say(`Left ${leftName}.`);
    await start();
  });

  on($('notifyBtn'), 'click', toggleNotifications);

  on($('logout'), 'click', async () => {
    startSeq++;
    passwordRecoveryMode = false;
    editingProfile = false;
    unsubscribeChatRealtime();
    await removePushSubscription();
    me = null;
    family = null;
    storeSet('fg_last_uid', null);
    storeSet('fg_boot', null);
    storeSet('fg_family_id', null);
    await clearMediaCache();
    try { await run(sb.auth.signOut()); } catch { await sb.auth.signOut({ scope: 'local' }); }
    await start(null);
  });

  on($('join'), 'submit', async () => {
    const code = $('code').value.trim();
    if (!UUID_RE.test(code)) throw new Error('Invite code must be a valid UUID.');
    const res = await run(sb.rpc('join_family', { code }));
    const joinedImmediately = handleJoinResult(res);
    $('join').reset();
    if (joinedImmediately) {
      await start();
    } else {
      await refreshMyPendingRequests();
    }
  });

  on($('create'), 'submit', async () => {
    const family_name = $('familyName').value.trim();
    if (!family_name) throw new Error('Enter a family name.');
    const createdId = await run(sb.rpc('create_family', { family_name }));
    if (createdId) storeSet('fg_family_id', createdId);
    $('create').reset();
    await start();
  });

  on($('more'), 'click', () => loadGallery(false));
  on($('refreshBtn'), 'click', async () => {
    await flushOutbox().catch(() => { });
    await refreshAlbums().catch(() => { });
    await loadGallery(true, true);
  });
  $('albumFilter')?.addEventListener('change', () => {
    loadGallery(true).catch(err => say(err?.message || 'Failed to filter gallery.', true));
  });

  $('visibility').addEventListener('change', e => {
    $('people').hidden = e.target.value !== 'selected';
  });

  $('lbVisibility').addEventListener('change', e => {
    $('lbPeople').hidden = e.target.value !== 'selected';
  });

  $('openUploadBtn').addEventListener('click', openUploadDialog);
  $('galleryTabBtn').addEventListener('click', () => switchAppTab('gallery'));
  $('chatsTabBtn').addEventListener('click', () => switchAppTab('chats'));
  $('chatBackBtn').addEventListener('click', () => setChatThreadOpen(false));
  $('chatPeerProfileBtn')?.addEventListener('click', () => {
    if (activeChatPeerId) openMemberProfile(activeChatPeerId);
  });
  $('mpClose')?.addEventListener('click', closeMemberProfile);
  $('memberProfileDialog')?.addEventListener('click', e => {
    if (e.target === $('memberProfileDialog')) closeMemberProfile();
  });
  on($('mpMsgBtn'), 'click', async () => {
    const uid = activeProfileUid;
    if (!uid || uid === me?.id) return;
    closeMemberProfile();
    switchAppTab('chats');
    await openDmWith(uid);
  });
  on($('mpSnapBtn'), 'click', async () => {
    const uid = activeProfileUid;
    if (!uid || uid === me?.id) return;
    closeMemberProfile();
    await startCamera({ mode: 'snap', peerId: uid });
  });
  $('mpEditNameBtn')?.addEventListener('click', () => {
    closeMemberProfile();
    editingProfile = true;
    start().catch(err => say(err?.message || 'Failed to open profile.', true));
  });
  on($('chatDeleteBtn'), 'click', async () => {
    if (!activeChatId) return;
    const peerLabel = names[activeChatPeerId] || 'this member';
    if (!confirm(`Delete chat with ${peerLabel} from your list?`)) return;
    const deletedKeys = await run(sb.rpc('delete_chat', { cid: activeChatId }));
    if (Array.isArray(deletedKeys) && deletedKeys.length) {
      await Promise.resolve(sb.storage.from('photos').remove(deletedKeys)).catch(() => { });
    }
    activeChatId = null;
    activeChatPeerId = null;
    chatThreadMessages = [];
    $('chatMessages').replaceChildren();
    $('chatActive').hidden = true;
    $('chatEmpty').hidden = false;
    setChatThreadOpen(false);
    await refreshChatList().catch(() => { });
    say('Chat deleted.');
  });
  $('chatCamBtn').addEventListener('click', () => startCamera({ mode: 'snap', peerId: activeChatPeerId }).catch(err => say(err?.message || 'Could not open camera.', true)));
  $('chatSnapQuickBtn').addEventListener('click', () => startCamera({ mode: 'snap', peerId: activeChatPeerId }).catch(err => say(err?.message || 'Could not open camera.', true)));
  on($('chatForm'), 'submit', async () => {
    if (!activeChatPeerId) return;
    const body = $('chatInput').value.trim();
    if (!body) return;
    $('chatInput').value = '';
    const msgId = uuid();
    const queueText = async () => {
      await outboxAdd({
        id: msgId,
        kind: 'text',
        ownerId: me.id,
        familyId: family.id,
        chatId: activeChatId,
        peerId: activeChatPeerId,
        body,
        created_at: new Date().toISOString()
      });
      chatThreadMessages.push({
        id: msgId,
        chat_id: activeChatId,
        sender_id: me.id,
        kind: 'text',
        body,
        created_at: new Date().toISOString(),
        _pending: true
      });
      renderChatMessages();
      say('Offline — message queued and will send when connected.');
    };

    if ((typeof navigator !== 'undefined' && navigator.onLine === false) || !activeChatId) {
      await queueText();
      return;
    }
    try {
      await run(sb.from('messages').insert({
        id: msgId,
        chat_id: activeChatId,
        kind: 'text',
        body
      }));
      await loadChatMessages(activeChatId);
      await markChatRead(activeChatId).catch(() => { });
      await refreshChatList().catch(() => { });
    } catch (err) {
      if (isNetworkError(err)) {
        await queueText();
        return;
      }
      throw err;
    }
  });
  $('snapClose').addEventListener('click', closeSnapViewer);
  $('snapDialog').addEventListener('click', e => { if (e.target === $('snapDialog')) closeSnapViewer(); });
  $('quickCameraBtn').addEventListener('click', () => startCamera().catch(err => say(err?.message || 'Could not open camera.', true)));
  $('uploadClose').addEventListener('click', closeUploadDialog);
  $('uploadDialog').addEventListener('click', e => { if (e.target === $('uploadDialog')) closeUploadDialog(); });

  $('chooseFilesBtn').addEventListener('click', () => $('files').click());
  $('takePhotoBtn').addEventListener('click', () => startCamera({ mode: 'gallery' }).catch(err => say(err?.message || 'Could not open camera.', true)));
  $('clearFilesBtn').addEventListener('click', () => clearPreviews());
  $('files').addEventListener('change', e => {
    addPendingFiles([...e.target.files]);
    e.target.value = '';
  });
  $('cameraFile').addEventListener('change', e => {
    addPendingFiles([...e.target.files]);
    e.target.value = '';
  });

  $('camClose').addEventListener('click', closeCamera);
  $('camMirror').addEventListener('click', () => {
    camMirrored = !camMirrored;
    $('camVideo').classList.toggle('mirrored', camMirrored);
  });
  $('cameraDialog').addEventListener('click', e => { if (e.target === $('cameraDialog')) closeCamera(); });
  on($('camFlip'), 'click', async () => {
    camFacing = camFacing === 'environment' ? 'user' : 'environment';
    await startCamera({ mode: camMode, peerId: camTargetPeerId });
  });
  on($('camSnap'), 'click', () => snapCameraPhoto());
  on($('camRetake'), 'click', () => startCamera({ mode: camMode, peerId: camTargetPeerId }));
  $('camModeSnap').addEventListener('click', () => setCamMode('snap'));
  $('camModeGallery').addEventListener('click', () => setCamMode('gallery'));
  $('camFilters').addEventListener('click', e => {
    const btn = e.target.closest?.('[data-filter]');
    if (!btn) return;
    camFilter = btn.dataset.filter || 'none';
    applyCameraFx();
    btn.scrollIntoView?.({ inline: 'center', behavior: 'smooth', block: 'nearest' });
  });
  $('camStickerToggle').addEventListener('click', e => {
    e.stopPropagation();
    setStickerTrayOpen($('camStickerTray').hidden);
  });
  $('camStickerClear').addEventListener('click', () => {
    camSticker = '';
    setStickerTrayOpen(false);
    applyCameraFx();
  });
  $('camStickers').addEventListener('click', e => {
    const btn = e.target.closest?.('[data-sticker]');
    if (!btn) return;
    camSticker = btn.dataset.sticker || '';
    setStickerTrayOpen(false);
    applyCameraFx();
  });

  let draggingSticker = false;
  $('camStickerOverlay').addEventListener('pointerdown', e => {
    draggingSticker = true;
    $('camStickerOverlay').setPointerCapture?.(e.pointerId);
  });
  $('camViewport').addEventListener('pointermove', e => {
    if (!draggingSticker) return;
    const rect = $('camViewport').getBoundingClientRect?.();
    if (!rect?.width || !rect?.height) return;
    camStickerPos = {
      x: Math.min(0.9, Math.max(0.1, (e.clientX - rect.left) / rect.width)),
      y: Math.min(0.72, Math.max(0.12, (e.clientY - rect.top) / rect.height))
    };
    applyCameraFx();
  });
  const stopStickerDrag = () => { draggingSticker = false; };
  $('camViewport').addEventListener('pointerup', stopStickerDrag);
  $('camViewport').addEventListener('pointercancel', stopStickerDrag);

  $('camAudiencePrivate').addEventListener('click', () => {
    $('camVisibility').value = 'private';
    $('camMsg').hidden = true;
    syncCamAudienceChips();
  });
  $('camAudienceFamily').addEventListener('click', () => {
    $('camVisibility').value = 'family';
    $('camMsg').hidden = true;
    syncCamAudienceChips();
  });
  $('camSnapRules').addEventListener('click', e => {
    const btn = e.target.closest?.('[data-limit]');
    if (!btn) return;
    const raw = Number(btn.dataset.limit);
    setCamSnapMaxViews(raw === 0 ? null : raw);
  });
  $('camSnapAll').addEventListener('click', () => {
    const boxes = [...$('camPeople').querySelectorAll('input')];
    const shouldCheck = !boxes.every(b => b.checked);
    for (const box of boxes) box.checked = shouldCheck;
    $('camMsg').hidden = true;
    syncSnapAllChip();
  });
  $('camPeople').addEventListener('change', () => {
    $('camMsg').hidden = true;
    if (camMode === 'snap') {
      syncSnapAllChip();
      return;
    }
    const anyChecked = [...$('camPeople').querySelectorAll('input:checked')].length > 0;
    $('camVisibility').value = anyChecked ? 'selected' : 'private';
    syncCamAudienceChips();
  });

  on($('camQueue'), 'click', async () => {
    const file = await exportCameraFile();
    if (file) addPendingFiles([file]);
    $('visibility').value = $('camVisibility').value;
    const picked = new Set([...$('camPeople').querySelectorAll('input:checked')].map(b => b.value));
    syncPeopleCheckboxes($('people'), picked);
    $('people').hidden = $('visibility').value !== 'selected';
    closeCamera();
    openUploadDialog();
  });
  on($('camSend'), 'click', async () => {
    if (!camCapturedFile && !camRawCanvas) return;
    const chosen = [...$('camPeople').querySelectorAll('input:checked')].map(box => box.value);
    if (camMode === 'snap') {
      if (!chosen.length) {
        $('camMsg').textContent = 'Choose at least one family member to send a Snap.';
        $('camMsg').hidden = false;
        return;
      }
      const maxViews = camSnapMaxViews;
      const file = await exportCameraFile();
      closeCamera();
      const queueSnapOffline = async () => {
        await outboxAdd({
          id: uuid(),
          kind: 'snap',
          ownerId: me.id,
          familyId: family.id,
          peerIds: chosen,
          maxViews,
          blob: file,
          created_at: new Date().toISOString()
        });
        say('Offline — Snap queued and will send automatically when back online.');
      };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await queueSnapOffline();
        return;
      }
      try {
        await sendDirectSnaps(file, chosen, maxViews);
        say(chosen.length === 1 ? `Snap sent to ${names[chosen[0]] || 'member'}.` : `Snap sent to ${chosen.length} members.`);
      } catch (err) {
        if (isNetworkError(err)) {
          await queueSnapOffline();
          return;
        }
        throw err;
      }
      return;
    }

    const visibility = $('camVisibility').value;
    if (visibility === 'selected' && !chosen.length) {
      $('camMsg').textContent = 'Choose at least one person.';
      $('camMsg').hidden = false;
      return;
    }
    const file = await exportCameraFile();
    closeCamera();
    const btn = $('uploadBtn');
    btn.disabled = true;
    try {
      await uploadFiles([file], { visibility, chosen, album: null, caption: null });
    } finally {
      btn.disabled = false;
    }
  });

  $('cancelUpload').addEventListener('click', () => {
    uploadCancelled = true;
    say('Cancelling remaining uploads...');
  });

  on($('upload'), 'submit', async () => {
    const files = pendingFiles.length ? pendingFiles : [...$('files').files];
    await uploadFiles(files);
  });

  $('lbClose').addEventListener('click', closeLightbox);
  $('lbZoomBtn')?.addEventListener('click', () => toggleLbZoom());
  $('lbDetailsBtn')?.addEventListener('click', () => setLbDrawerOpen($('lbDrawer')?.hidden));
  $('lbDrawerClose')?.addEventListener('click', () => setLbDrawerOpen(false));
  $('lbStage').addEventListener('click', e => {
    if (e.target === $('lbStage') && $('lbDrawer') && !$('lbDrawer').hidden) setLbDrawerOpen(false);
  });
  $('lbStage').addEventListener('dblclick', e => {
    if (isLbPhotoVisible()) toggleLbZoom(e.clientX, e.clientY);
  });

  let lbPinchDist = 0;
  let lbPinchScale = 1;
  let lbPanStart = null;
  let lbLastTapAt = 0;
  $('lbStage').addEventListener('touchstart', e => {
    if (!isLbPhotoVisible()) return;
    if (e.touches?.length === 2) {
      const [a, b] = e.touches;
      lbPinchDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      lbPinchScale = lbZoom.scale;
      lbPanStart = null;
    } else if (e.touches?.length === 1) {
      const t = e.touches[0];
      const now = Date.now();
      if (now - lbLastTapAt < 300) {
        e.preventDefault?.();
        toggleLbZoom(t.clientX, t.clientY);
        lbLastTapAt = 0;
        lbPanStart = null;
        return;
      }
      lbLastTapAt = now;
      if (lbZoom.scale > 1) {
        lbPanStart = { x: t.clientX - lbZoom.x, y: t.clientY - lbZoom.y };
      }
    }
  }, { passive: false });
  $('lbStage').addEventListener('touchmove', e => {
    const img = $('lbStage').querySelector?.('img');
    if (!img || !isLbPhotoVisible()) return;
    if (e.touches?.length === 2 && lbPinchDist > 0) {
      e.preventDefault?.();
      const [a, b] = e.touches;
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const nextScale = Math.max(1, Math.min(4, lbPinchScale * (dist / lbPinchDist)));
      const clamped = clampLbPan(nextScale, lbZoom.x, lbZoom.y);
      lbZoom = { scale: nextScale, x: clamped.x, y: clamped.y };
      img.style.transition = 'none';
      applyLbZoom();
    } else if (e.touches?.length === 1 && lbPanStart && lbZoom.scale > 1) {
      e.preventDefault?.();
      const t = e.touches[0];
      const clamped = clampLbPan(lbZoom.scale, t.clientX - lbPanStart.x, t.clientY - lbPanStart.y);
      lbZoom.x = clamped.x;
      lbZoom.y = clamped.y;
      img.style.transition = 'none';
      applyLbZoom();
    }
  }, { passive: false });
  $('lbStage').addEventListener('touchend', e => {
    const img = $('lbStage').querySelector?.('img');
    if (img) img.style.transition = '';
    if (!e.touches?.length) {
      lbPinchDist = 0;
      lbPanStart = null;
      if (lbZoom.scale < 1.05) resetLbZoom();
    }
  });
  $('lbStage').addEventListener('mousedown', e => {
    if (lbZoom.scale <= 1 || !isLbPhotoVisible()) return;
    e.preventDefault?.();
    lbPanStart = { x: e.clientX - lbZoom.x, y: e.clientY - lbZoom.y };
  });
  $('lbStage').addEventListener('mousemove', e => {
    if (!lbPanStart || lbZoom.scale <= 1 || !isLbPhotoVisible()) return;
    const img = $('lbStage').querySelector?.('img');
    if (!img) return;
    const clamped = clampLbPan(lbZoom.scale, e.clientX - lbPanStart.x, e.clientY - lbPanStart.y);
    lbZoom.x = clamped.x;
    lbZoom.y = clamped.y;
    img.style.transition = 'none';
    applyLbZoom();
  });
  const endMousePan = () => {
    if (!lbPanStart) return;
    lbPanStart = null;
    const img = $('lbStage').querySelector?.('img');
    if (img) img.style.transition = '';
  };
  $('lbStage').addEventListener('mouseup', endMousePan);
  $('lbStage').addEventListener('mouseleave', endMousePan);
  $('lbPrev').addEventListener('click', () => { if (activeLightboxIdx > 0) openLightbox(galleryPhotos[activeLightboxIdx - 1].id); });
  $('lbNext').addEventListener('click', () => { if (activeLightboxIdx < galleryPhotos.length - 1) openLightbox(galleryPhotos[activeLightboxIdx + 1].id); });
  $('lightbox').addEventListener('click', e => { if (e.target === $('lightbox')) closeLightbox(); });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('menuPanel').hidden) setMenuOpen(false);
    if (e.key === 'Escape' && $('snapDialog').open) closeSnapViewer();
    if (e.key === 'Escape' && $('cameraDialog').open) closeCamera();
    if (e.key === 'Escape' && $('uploadDialog').open) closeUploadDialog();
    if (e.key === 'Escape' && $('memberProfileDialog')?.open && !$('lightbox').open) closeMemberProfile();
    if ($('slideshowDialog').open) {
      if (e.key === 'Escape') closeSlideshow();
      else if (e.key === 'ArrowLeft') stepSlideshow(-1);
      else if (e.key === 'ArrowRight') stepSlideshow(1);
      else if (e.key === ' ') {
        e.preventDefault();
        ssPlaying = !ssPlaying;
        $('ssToggle').textContent = ssPlaying ? 'Pause' : 'Play';
        if (ssPlaying) scheduleNextSlide();
        else clearSlideshowTimer();
      } else if (e.key === 'f' || e.key === 'F') {
        $('ssFullscreen').click();
      }
      return;
    }
    if (!$('lightbox').open) return;
    if (e.key === 'Escape') {
      if ($('lbDrawer') && !$('lbDrawer').hidden) setLbDrawerOpen(false);
      else closeLightbox();
    }
    else if (e.key === 'ArrowLeft' && activeLightboxIdx > 0) openLightbox(galleryPhotos[activeLightboxIdx - 1].id);
    else if (e.key === 'ArrowRight' && activeLightboxIdx < galleryPhotos.length - 1) openLightbox(galleryPhotos[activeLightboxIdx + 1].id);
  });

  on($('lbLike'), 'click', async () => {
    const photo = galleryPhotos[activeLightboxIdx];
    if (!photo) return;
    const entry = reactionState.get(photo.id) || { count: 0, mine: false };
    if (entry.mine) {
      await run(sb.from('photo_reactions').delete().eq('photo_id', photo.id).eq('user_id', me.id));
      entry.mine = false;
      entry.count = Math.max(0, entry.count - 1);
    } else {
      await run(sb.from('photo_reactions').upsert({ photo_id: photo.id, user_id: me.id, emoji: '❤️' }));
      entry.mine = true;
      entry.count++;
    }
    reactionState.set(photo.id, entry);
    updateLikeButton(photo.id);
  });

  $('lbWindow')?.addEventListener('click', () => {
    const photo = galleryPhotos[activeLightboxIdx];
    if (!photo) return;
    const cached = fullUrlCache.get(photo.file_key);
    const syncUrl = (photo.media_type === 'image' ? blobObjectUrls.get(photo.file_key) : null)
      || (cached && Date.now() - cached.issuedAt < SIGNED_REFRESH_MS ? cached.url : null);
    if (syncUrl) {
      if (!openPhotoWindow(syncUrl)) say('Allow popups for this site to open photos in a new window.', true);
      return;
    }
    getFullSignedUrl(photo, true)
      .then(url => {
        if (!openPhotoWindow(url)) say('Allow popups for this site to open photos in a new window.', true);
      })
      .catch(err => say(err?.message || 'Could not open window.', true));
  });

  on($('lbDownload'), 'click', async () => {
    const photo = galleryPhotos[activeLightboxIdx];
    if (!photo) return;
    const url = await getFullSignedUrl(photo);
    if (!url) throw new Error('Download link unavailable.');
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const rawExt = String(photo.file_key?.split('.').pop() || '').toLowerCase();
      const ext = ALLOWED_MEDIA_EXTS.has(rawExt) ? rawExt : (photo.media_type === 'video' ? 'mp4' : 'jpg');
      const a = Object.assign(document.createElement('a'), { href: objUrl, download: `family-${photo.id.slice(0, 8)}.${ext}` });
      document.body.append?.(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    } catch {
      if (!openPhotoWindow(url)) say('Allow popups for this site to open photos in a new window.', true);
    }
  });

  on($('lbCommentForm'), 'submit', async () => {
    const photo = galleryPhotos[activeLightboxIdx];
    if (!photo) return;
    const body = $('lbCommentInput').value.trim();
    if (!body) return;
    await run(sb.from('photo_comments').insert({ photo_id: photo.id, body }));
    $('lbCommentForm').reset();
    await loadComments(photo);
  });

  on($('lbEditForm'), 'submit', async () => {
    const photo = galleryPhotos[activeLightboxIdx];
    if (!photo) return;
    const visibility = $('lbVisibility').value;
    const chosen = [...$('lbPeople').querySelectorAll('input:checked')].map(box => box.value);
    if (visibility === 'selected' && !chosen.length) throw new Error('Choose at least one person.');

    const album = $('lbAlbumInput').value.trim() || null;
    const caption = $('lbCaptionInput').value.trim() || null;

    await run(sb.from('photos').update({ album, caption, visibility }).eq('id', photo.id));
    await run(sb.from('photo_shares').delete().eq('photo_id', photo.id));
    if (visibility === 'selected') {
      await run(sb.from('photo_shares').insert(chosen.map(user_id => ({ photo_id: photo.id, user_id }))));
    }

    Object.assign(photo, { album, caption, visibility });
    await cacheClearMeta();
    const fig = findGalleryFigure(photo.id);
    if (fig) updateTileCaption(fig, photo);
    await refreshAlbums();
    say('Saved.');
    await openLightbox(photo.id);
  });

  on($('lbDelete'), 'click', async () => {
    const photo = galleryPhotos[activeLightboxIdx];
    if (!photo || !confirm('Delete this photo for everyone?')) return;
    await run(sb.from('photos').delete().eq('id', photo.id));
    const keys = [photo.file_key, photo.thumb_key].filter(Boolean);
    const { error: storageErr } = await sb.storage.from('photos').remove(keys);
    await cacheDeleteBlobs(me.id, keys);
    await cacheClearMeta();

    galleryPhotos.splice(activeLightboxIdx, 1);
    renderedIds.delete(photo.id);
    shown = Math.max(0, shown - 1);
    findGalleryFigure(photo.id)?.remove();
    $('photoCount').textContent = galleryPhotos.length ? `${galleryPhotos.length} shown` : '';
    $('slideshowBtn').hidden = !galleryPhotos.length;
    closeLightbox();
    showEmptyStateIfNeeded();
    await refreshAlbums().catch(() => { });
    if (storageErr) say('Removed from gallery, but storage cleanup failed: ' + storageErr.message, true);
  });

  const bindSlideshowTapZone = (el, delta) => {
    let holdTimer = null;
    let didHold = false;
    let wasPlaying = false;
    let active = false;

    const release = triggerTap => {
      if (!active) return;
      active = false;
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      $('ssHoldBadge').hidden = true;
      if (didHold) {
        if (wasPlaying && ssPlaying) scheduleNextSlide();
        return;
      }
      if (triggerTap) stepSlideshow(delta);
    };

    el.addEventListener('pointerdown', e => {
      if (e.button !== undefined && e.button !== 0) return;
      active = true;
      didHold = false;
      wasPlaying = ssPlaying;
      holdTimer = setTimeout(() => {
        if (!active) return;
        didHold = true;
        clearSlideshowTimer();
        $('ssHoldBadge').hidden = false;
      }, 180);
    });
    el.addEventListener('pointerup', () => release(true));
    el.addEventListener('pointercancel', () => release(false));
    el.addEventListener('pointerleave', () => release(false));
  };

  bindSlideshowTapZone($('ssTapLeft'), -1);
  bindSlideshowTapZone($('ssTapRight'), 1);

  $('slideshowBtn').addEventListener('click', openSlideshow);
  $('ssClose').addEventListener('click', closeSlideshow);
  $('ssPrev').addEventListener('click', () => stepSlideshow(-1));
  $('ssNext').addEventListener('click', () => stepSlideshow(1));
  $('ssToggle').addEventListener('click', () => {
    ssPlaying = !ssPlaying;
    $('ssToggle').textContent = ssPlaying ? 'Pause' : 'Play';
    if (ssPlaying) scheduleNextSlide();
    else clearSlideshowTimer();
  });
  $('ssSpeed').addEventListener('change', () => { if (ssPlaying) scheduleNextSlide(); });
  $('ssShuffle').addEventListener('click', () => {
    ssShuffle = !ssShuffle;
    $('ssShuffle').textContent = `Shuffle: ${ssShuffle ? 'On' : 'Off'}`;
    const curId = galleryPhotos[ssOrder[ssIndex]]?.id || null;
    ssOrder = buildSlideshowOrder(curId);
    ssIndex = 0;
    $('ssCounter').textContent = `${ssIndex + 1} / ${ssOrder.length}`;
  });
  $('ssFullscreen').addEventListener('click', () => {
    if (typeof document === 'undefined') return;
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => { });
    else $('slideshowDialog').requestFullscreen?.().catch(() => { });
  });

  on($('installBtn'), 'click', async () => {
    setMenuOpen(false);
    if (!installPromptEvent) return;
    installPromptEvent.prompt();
    const { outcome } = await installPromptEvent.userChoice.catch(() => ({ outcome: 'dismissed' }));
    if (outcome === 'accepted') {
      installPromptEvent = null;
      $('installBtn').hidden = true;
    }
  });

  $('retryOnlineBtn').addEventListener('click', () => {
    if (!sb) {
      if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
      return;
    }
    say('');
    start().catch(err => say(err?.message || 'Still offline. Please check your connection.', true));
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
      if (!sb) {
        if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
        return;
      }
      if (!$('offlineView').hidden || (me && !$('app').hidden)) {
        say('');
        flushOutbox().then(() => start()).catch(() => { });
      }
    });
    window.addEventListener('offline', () => {
      if (family && !$('app').hidden) say("You're offline — showing saved photos.");
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && family && !$('app').hidden) {
      if (!isAppOffline()) {
        loadGallery(true).catch(() => { });
      }
      refreshStaleUrls().catch(() => { });
      refreshChatList().catch(() => { });
    }
  });

  if (typeof setInterval === 'function') {
    setInterval(() => {
      if (family && !$('app').hidden && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
        refreshStaleUrls().catch(() => { });
      }
    }, 5 * 60 * 1000);
  }

  // Prevent browser pinch-zoom everywhere unless a photo is visibly open inside #lbStage
  const allowStagePinch = target => isLbPhotoVisible() && Boolean(target?.closest?.('#lbStage'));
  document.addEventListener('touchmove', e => {
    if (e.touches?.length > 1 && !allowStagePinch(e.target)) e.preventDefault?.();
  }, { passive: false });
  for (const evt of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(evt, e => {
      if (!allowStagePinch(e.target)) e.preventDefault?.();
    }, { passive: false });
  }
  document.addEventListener('wheel', e => {
    if (e.ctrlKey && !allowStagePinch(e.target)) e.preventDefault?.();
  }, { passive: false });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', e => {
      if (skipNextPop > 0) {
        skipNextPop--;
        return;
      }
      handlingPop = true;
      try {
        handleBackAction();
        navDepth = typeof e?.state?.fgDepth === 'number' ? e.state.fgDepth : getDesiredNavDepth();
      } finally {
        handlingPop = false;
      }
    });
  }
}

function initPwa() {
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    navigator.storage.persist().catch(() => { });
  }
  const net = nativeNet();
  if (net) {
    Promise.resolve(net.getStatus?.()).then(st => {
      if (st && typeof st.connected === 'boolean') capOnline = st.connected;
    }).catch(() => { });
    Promise.resolve(net.addListener?.('networkStatusChange', st => {
      const wasOffline = capOnline === false;
      capOnline = Boolean(st?.connected);
      if (capOnline && wasOffline) {
        if (!$('offlineView').hidden || (me && !$('app').hidden)) {
          say('');
          flushOutbox().then(() => start()).catch(() => { });
        }
      } else if (!capOnline && family && !$('app').hidden) {
        say("You're offline — showing saved photos.");
      }
    })).catch(() => { });
  }
  if (!isNativeCap() && typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof location !== 'undefined' && location.protocol?.startsWith('http')) {
    swRegisterPromise = navigator.serviceWorker.register('./sw.js').catch(() => null);
    navigator.serviceWorker.addEventListener?.('message', event => {
      if (event.data?.type === 'fg_notif_open' && event.data.data) {
        handleNotificationTarget(event.data.data).catch(() => { });
      } else if (event.data?.type === 'fg_push_shown' && event.data.data) {
        handlePushShownFromSw(event.data.data).catch(() => { });
      }
    });
  }
  updateNotifyUI(false);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      installPromptEvent = e;
      $('installBtn').hidden = false;
    });
    window.addEventListener('appinstalled', () => {
      installPromptEvent = null;
      $('installBtn').hidden = true;
      say('App installed.');
    });
  }
}

function init() {
  applyTheme(storeGet('fg_theme') || (typeof document !== 'undefined' && document.documentElement?.dataset?.theme) || 'indigo', false);
  initPwa();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('error', e => {
      if (e?.message && e.message !== 'Script error.' && !$('msg')?.textContent) say(e.message, true);
    });
  }

  try {
    if (typeof supabase === 'undefined' || typeof SUPABASE_URL === 'undefined' || typeof SUPABASE_KEY === 'undefined') {
      $('retryOnlineBtn').addEventListener('click', () => {
        if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
      });
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('online', () => {
          if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
        });
      }
      showOfflineScreen('You are offline and app libraries are not cached yet. Connect to the internet and tap Retry.');
      return;
    }

    sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
    captureInviteFromUrl();
    if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
      try { history.replaceState({ fgDepth: 0 }, ''); } catch { }
    }
    bindEvents();

    sb.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') return;
      if (event === 'PASSWORD_RECOVERY') {
        passwordRecoveryMode = true;
        startSeq++;
        me = session?.user || null;
        hideAllViews();
        $('logout').hidden = !me;
        $('recovery').hidden = false;
        return;
      }
      if (event === 'SIGNED_OUT') {
        passwordRecoveryMode = false;
        if (me) start(null).catch(err => say(err?.message || 'Failed to sign out.', true));
        return;
      }
      if ((event === 'SIGNED_IN' || event === 'USER_UPDATED') && session?.user?.id !== me?.id) {
        start(session).catch(err => say(err?.message || 'Failed to load session.', true));
      }
    });

    start().catch(err => say(err?.message || 'Failed to start app.', true));
  } catch (err) {
    say((err?.message || 'Failed to initialize app.') + ' Try hard-refreshing (Ctrl+Shift+R).', true);
  }
}

init();
