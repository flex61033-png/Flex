// Minimal service worker: it only makes the app installable.
// It does NOT cache anything, so players always get the newest files and live data.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
