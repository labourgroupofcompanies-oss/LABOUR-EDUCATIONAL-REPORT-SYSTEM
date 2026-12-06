/**
 * push-sw.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Firebase-Free W3C Web Push & Notification Click Handler
 * Imported into Workbox (`sw.js`) via `vite-plugin-pwa` `workbox.importScripts`.
 *
 * Responsibilities:
 * 1. Handles incoming W3C Web Push events (`push`) when the browser/PWA is
 *    closed or backgrounded and displays a native OS notification with the
 *    resolved `/logo.png` icon & badge, concise body (<= 140 chars), and
 *    mobile vibration.
 * 2. Handles `notificationclick` for both Layer 1 (Live Push) and Layer 2
 *    (Background Push): focuses an existing app tab and asks React Router to
 *    navigate via `postMessage({ type: 'PUSH_NAVIGATE', url })`, or opens a
 *    new window at the target URL.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const PUSH_MAX_BODY_LENGTH = 140;
const DEFAULT_VIBRATE_PATTERN = [150, 75, 150];

const DEFAULT_PUSH_ICON = '/logo.png?v=4';

function resolveAssetUrl(path) {
  try {
    return new URL(path || DEFAULT_PUSH_ICON, self.location.origin).href;
  } catch (_) {
    return DEFAULT_PUSH_ICON;
  }
}

function truncatePushText(text, maxLen = PUSH_MAX_BODY_LENGTH) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function resolveTargetUrl(rawUrl) {
  try {
    const target = new URL(rawUrl || '/', self.location.origin);
    // Keep navigation within same origin unless explicitly external
    return target.href;
  } catch (_) {
    return self.location.origin + '/';
  }
}

self.addEventListener('push', (event) => {
  let payload = {};

  if (event.data) {
    try {
      payload = event.data.json();
    } catch (_) {
      try {
        payload = { body: event.data.text() };
      } catch (__) {
        payload = {};
      }
    }
  }

  const title = String(payload.title || 'Labour Edu Notification').trim();
  const body = truncatePushText(
    payload.body || payload.message || 'You have a new update.',
    PUSH_MAX_BODY_LENGTH
  );
  const icon = resolveAssetUrl(payload.icon || DEFAULT_PUSH_ICON);
  const badge = resolveAssetUrl(payload.badge || DEFAULT_PUSH_ICON);
  const url = payload.url || payload.actionUrl || '/';
  const category = payload.category || 'general';
  const tag = payload.tag || `labour-edu-${category}-${Date.now()}`;
  const vibrate = Array.isArray(payload.vibrate) ? payload.vibrate : DEFAULT_VIBRATE_PATTERN;

  const options = {
    body,
    icon,
    badge,
    vibrate,
    tag,
    renotify: Boolean(payload.renotify ?? true),
    requireInteraction: Boolean(payload.requireInteraction ?? false),
    timestamp: payload.timestamp ? Number(payload.timestamp) : Date.now(),
    data: {
      url,
      category,
      notificationId: payload.id || null,
      receivedAt: new Date().toISOString()
    }
  };

  event.waitUntil(
    self.registration.showNotification(title, options)
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const notifData = event.notification?.data || {};
  const rawPath = notifData.url || '/';
  const fullTargetUrl = resolveTargetUrl(rawPath);

  let relativePath = '/';
  try {
    const parsed = new URL(fullTargetUrl);
    if (parsed.origin === self.location.origin) {
      relativePath = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
    }
  } catch (_) {
    relativePath = '/';
  }

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true
      });

      // Prefer focusing an already-open tab on the same origin
      const sameOriginClient = windowClients.find((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch (_) {
          return false;
        }
      });

      if (sameOriginClient) {
        try {
          await sameOriginClient.focus();
        } catch (_) {}

        // Ask React Router inside the open tab to navigate seamlessly
        try {
          sameOriginClient.postMessage({
            type: 'PUSH_NAVIGATE',
            url: relativePath,
            fullUrl: fullTargetUrl,
            category: notifData.category || 'general',
            notificationId: notifData.notificationId || null
          });
        } catch (_) {
          if ('navigate' in sameOriginClient) {
            try {
              await sameOriginClient.navigate(fullTargetUrl);
            } catch (__) {}
          }
        }
        return;
      }

      // Otherwise open a new window at the deep-link target
      if (self.clients.openWindow) {
        await self.clients.openWindow(fullTargetUrl);
      }
    })()
  );
});
