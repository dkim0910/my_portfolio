// Kill switch for a service worker this site never registered.
//
// Until 2026-07-22 nelera.net was a GoDaddy Website Builder site, which installed a Workbox
// service worker at /sw.js. Browsers that visited it still run that worker: it serves every
// image cache-first (so screenshots stay frozen at whatever version it first saw) and CSS/JS
// stale-while-revalidate (one load behind after each deploy). A 404 here does not remove it —
// the browser keeps the old worker when an update check fails — so this file has to exist.
//
// The browser fetches this script on each visit, sees it changed, and installs it. On activate
// it deletes every Cache Storage cache for the origin, unregisters itself, and reloads open
// tabs so they load straight from the network. No fetch handler: nothing is intercepted.
// No page on this site registers it, so visitors who never saw the old site never run it.
// Keep this file: a visitor who last saw the GoDaddy site months ago still needs it.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.map((name) => caches.delete(name)));
    await self.registration.unregister();
    const tabs = await self.clients.matchAll({ type: 'window' });
    await Promise.all(tabs.map((tab) => tab.navigate(tab.url).catch(() => {})));
  })());
});
