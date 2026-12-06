/* Менің өмірім — Service Worker: офлайн кэш + Web Push хабарландырулар */
'use strict';
const CACHE = 'meninomirim-v2';
const SHELL = ['./', './index.html', './manifest.json', './icons/icon-192.png', './icons/icon-512.png', './icons/badge-96.png'];
const NEUTRAL = { title: 'Жеке еске салу', body: 'Ашу үшін басыңыз.' };

/* ---------- IndexedDB: клиент жазатын баптаулар (deviceKey, api, vapid) ---------- */
function idbGet(key) {
  return new Promise((resolve) => {
    try {
      const r = indexedDB.open('mo-push', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onerror = () => resolve(null);
      r.onsuccess = () => {
        try {
          const q = r.result.transaction('kv', 'readonly').objectStore('kv').get(key);
          q.onsuccess = () => resolve(q.result || null);
          q.onerror = () => resolve(null);
        } catch (e) { resolve(null); }
      };
    } catch (e) { resolve(null); }
  });
}
async function apiCall(path, method, body) {
  const cfg = await idbGet('cfg');
  if (!cfg || !cfg.key) throw new Error('no-config');
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key };
  if (cfg.code) headers['X-Access-Code'] = cfg.code;
  const base = (cfg.api || '').replace(/\/+$/, '') || self.location.origin;
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json().catch(() => ({}));
}
function urlB64ToU8(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  const b = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}

/* ---------- Орнату / жаңарту / кэш ---------- */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting())
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    // желі бірінші (жаңа нұсқа), желі жоқ болса — кэштен
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('./index.html', copy)).catch(() => {});
        return res;
      }).catch(() => caches.match('./index.html').then((r) => r || caches.match('./')))
    );
    return;
  }
  event.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

/* ---------- Push ---------- */
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = {}; }
  const id = typeof d.id === 'string' && d.id ? d.id : 'n' + Date.now();
  const title = (typeof d.title === 'string' && d.title) || NEUTRAL.title;
  const body = (typeof d.body === 'string' && d.body) || NEUTRAL.body;
  const sm = [10, 15, 30, 60].includes(Number(d.sm)) ? Number(d.sm) : 15;
  const options = {
    body,
    tag: id,               // бірдей tag — қайталанған хабарландыру бірінің орнына келеді
    renotify: false,
    lang: 'kk',
    dir: 'ltr',
    icon: 'icons/icon-192.png',
    badge: 'icons/badge-96.png',
    timestamp: Date.now(),
    data: { id, title, body, sm },
    actions: [
      { action: 'open', title: 'Ашу' },
      { action: 'snooze', title: sm + ' мин кейін' }
    ]
  };
  // userVisibleOnly: әр push-қа міндетті түрде хабарландыру көрсетіледі.
  // Дубль болмауы үшін бірдей tag пен renotify:false қолданылады — бұрынғы хабарландыру үнсіз ауыстырылады.
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  const n = event.notification;
  const data = n.data || {};
  n.close();
  if (event.action === 'snooze') {
    event.waitUntil(
      apiCall('/api/snooze', 'POST', { id: data.id, minutes: data.sm || 15, title: data.title, body: data.body }).catch(() => {})
    );
    return;
  }
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if ('focus' in w) {
        await w.focus();
        w.postMessage({ type: 'open', id: data.id });
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow('./?n=' + encodeURIComponent(data.id || ''));
  })());
});

/* ---------- Браузер push-жазылымды ауыстырса, қайта жазылу ---------- */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const cfg = await idbGet('cfg');
    if (!cfg || !cfg.vapid) return;
    const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToU8(cfg.vapid) });
    await apiCall('/api/subscribe', 'POST', { subscription: sub.toJSON() });
  })().catch(() => {}));
});
