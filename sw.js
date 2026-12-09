/* Canvify — service worker: guarda la app para que funcione sin conexión.
   Cambia VERSION cada vez que publiques cambios para que los celulares descarguen la nueva versión. */
const VERSION = 'canvify-v10';
const FILES = [
  './',
  './index.html',
  './css/styles.css',
  './js/engine.js',
  './js/colors.js',
  './js/placement.js',
  './js/pdf.js',
  './js/vector.js',
  './js/compare.js',
  './js/faces.js', './js/upscale.js',
  './js/exporter.js',
  './js/app.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Primero la red (para tener siempre lo último); si no hay conexión, la copia guardada.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});
