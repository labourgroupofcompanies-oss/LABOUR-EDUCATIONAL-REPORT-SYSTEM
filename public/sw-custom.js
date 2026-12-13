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

const APP_SHELL_CACHE = 'labour-edu-app-shell-v1';

/**
 * Rebuilds a Response when `res.redirected === true` so Chromium never aborts
 * SPA navigation requests with ERR_FAILED ("a redirected response was used for
 * a request whose redirect mode is not 'follow'").
 */
async function sanitizeNavigationResponse(res) {
  if (!res) return null;
  if (!res.redirected) return res;
  const headers = new Headers(res.headers);
  const body = await res.blob();
  return new Response(body, {
    status: res.status || 200,
    statusText: res.statusText || 'OK',
    headers
  });
}

async function seedAppShellCache() {
  try {
    const res = await fetch('/index.html', { cache: 'no-cache', credentials: 'same-origin' });
    if (res && res.ok) {
      const clean = await sanitizeNavigationResponse(res);
      const cache = await self.caches.open(APP_SHELL_CACHE);
      await cache.put('/index.html', clean);
    }
  } catch (_) {}
}

async function matchCachedAppShell() {
  try {
    const shellCache = await self.caches.open(APP_SHELL_CACHE);
    const shellMatch = await shellCache.match('/index.html', { ignoreSearch: true });
    if (shellMatch) return sanitizeNavigationResponse(shellMatch);
  } catch (_) {}

  const candidates = ['/index.html', 'index.html', self.location.origin + '/index.html'];
  for (const candidate of candidates) {
    try {
      const matched = await self.caches.match(candidate, { ignoreSearch: true });
      if (matched) return sanitizeNavigationResponse(matched);
    } catch (_) {}
  }
  return null;
}

// Resilient SPA Navigation Handler (registered before Workbox NavigationRoute):
// Guarantees page refreshes on deep routes (/reports, /scores, /all-scores, /parent/*)
// NEVER fail with ERR_FAILED even if workbox-precache was evicted or offline.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET' || req.mode !== 'navigate') {
    return;
  }

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.endsWith('.json') ||
    url.pathname.endsWith('.xml') ||
    url.pathname.endsWith('.pdf') ||
    url.pathname === '/Platform_Operations_User_Manual.html' ||
    url.pathname === '/offline.html'
  ) {
    return;
  }

  event.respondWith(
    (async () => {
      // 1. Network-first for SPA shell (with 4s timeout so weak connections fall back fast)
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 4000) : null;
        const netRes = await fetch('/index.html', {
          cache: 'no-cache',
          credentials: 'same-origin',
          ...(controller ? { signal: controller.signal } : {})
        });
        if (timer) clearTimeout(timer);

        if (netRes && netRes.ok) {
          const cleanRes = await sanitizeNavigationResponse(netRes);
          try {
            const shellCache = await self.caches.open(APP_SHELL_CACHE);
            await shellCache.put('/index.html', cleanRes.clone());
          } catch (_) {}
          return cleanRes;
        }
      } catch (_) {
        // Offline or network timeout — fall back to cached SPA shell below
      }

      // 2. Offline / network-failure fallback from dedicated shell cache or Workbox precache
      const cachedShell = await matchCachedAppShell();
      if (cachedShell) {
        return cachedShell;
      }

      // 3. Last-resort offline fallback (never reject respondWith -> prevents ERR_FAILED)
      try {
        const offlinePage = await self.caches.match('/offline.html', { ignoreSearch: true });
        if (offlinePage) return sanitizeNavigationResponse(offlinePage);
      } catch (_) {}

      return new Response(
        '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Labour Edu — Offline</title></head><body style="font-family:system-ui,sans-serif;background:#09090b;color:#fafafa;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center"><div><h2 style="margin:0 0 8px">Connection Interrupted</h2><p style="color:#a1a1aa;margin:0 0 18px">Your saved offline school records are safe. Check your internet connection and tap Retry.</p><button onclick="location.reload()" style="background:#2563eb;color:#fff;border:none;border-radius:10px;padding:10px 20px;font-weight:700;cursor:pointer">Retry</button></div></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      seedAppShellCache()
    ])
  );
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
