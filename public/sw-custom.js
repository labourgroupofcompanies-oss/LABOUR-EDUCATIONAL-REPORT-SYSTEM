/**
 * sw-custom.js
 * ─────────────────────────────────────────────────────────────────────────────
 * In-Place PWA Upgrade Helper imported into Workbox (`sw.js`).
 *
 * 1. Listens for `SKIP_WAITING` when the user accepts "Update Available" and
 *    activates the new Service Worker immediately.
 * 2. Claims all open windows/PWA shells on `activate` so `controllerchange`
 *    fires reliably and switches the running app from old -> new in place.
 * 3. Auto-migrates legacy `autoUpdate` clients (installed prior to prompt mode)
 *    that do not respond to `SW_CHECK_PROMPT_SUPPORT`, so existing users never
 *    need to uninstall & reinstall the app.
 * ─────────────────────────────────────────────────────────────────────────────
 */

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('install', (event) => {
  // Only check connected clients when updating an existing installation
  if (!self.registration || !self.registration.active) {
    return;
  }

  event.waitUntil(
    (async () => {
      try {
        const windowClients = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true
        });

        // If no windows are currently open, wait normally; browser promotes on next launch
        if (!windowClients || windowClients.length === 0) {
          return;
        }

        const checkClientPromptSupport = (client) =>
          new Promise((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => resolve(false), 800);
            channel.port1.onmessage = (msgEvt) => {
              clearTimeout(timer);
              resolve(Boolean(msgEvt.data && msgEvt.data.promptSupported));
            };
            try {
              client.postMessage({ type: 'SW_CHECK_PROMPT_SUPPORT' }, [channel.port2]);
            } catch (_) {
              clearTimeout(timer);
              resolve(false);
            }
          });

        const results = await Promise.all(windowClients.map(checkClientPromptSupport));
        const hasPromptCapableClient = results.some(Boolean);

        // Legacy pre-prompt clients won't answer — auto-promote once so they upgrade seamlessly!
        if (!hasPromptCapableClient) {
          await self.skipWaiting();
        }
      } catch (_) {
        // Safe no-op: standard waiting lifecycle applies
      }
    })()
  );
});
