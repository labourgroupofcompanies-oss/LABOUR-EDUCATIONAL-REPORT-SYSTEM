/* global __APP_BUILD_ID__ */
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useRegisterSW } from 'virtual:pwa-register/react';
import { motion, AnimatePresence } from 'framer-motion';

const CURRENT_BUILD_ID = typeof __APP_BUILD_ID__ !== 'undefined' ? __APP_BUILD_ID__ : '';

function ReloadPrompt() {
  const registrationRef = useRef(null);
  const [remoteUpdateReady, setRemoteUpdateReady] = useState(false);
  const [dismissedBuildId, setDismissedBuildId] = useState(null);
  const [detectedBuildId, setDetectedBuildId] = useState(null);
  const [isUpdating, setIsUpdating] = useState(false);

  const {
    offlineReady: [offlineReady, setOfflineReady],
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    immediate: true,
    onRegisteredSW(_swUrl, reg) {
      if (!reg) return;
      registrationRef.current = reg;

      // If an updated Service Worker is already waiting on launch, prompt immediately
      if (reg.waiting) {
        setNeedRefresh(true);
      }

      // Watch for newly downloaded Service Workers entering `installed` (waiting) state
      reg.addEventListener('updatefound', () => {
        const newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker?.controller) {
            setNeedRefresh(true);
          }
        });
      });
    },
    onRegisterError(error) {
      console.warn('[PWA] Service Worker registration error:', error);
    },
  });

  /**
   * Checks both Service Worker byte updates AND `/version.json` build stamp
   * so Git pushes surface the "Update Available" banner rapidly on all devices.
   */
  const checkForUpdates = useCallback(async () => {
    if (typeof window === 'undefined' || !navigator.onLine) return;

    try {
      const reg =
        registrationRef.current ||
        (await navigator.serviceWorker?.getRegistration?.());

      if (reg) {
        registrationRef.current = reg;
        if (reg.waiting) {
          setNeedRefresh(true);
          return;
        }
        reg.update().catch(() => {});
      }

      // Live build-manifest check (bypasses all browser & CDN caches)
      if (!import.meta.env.DEV && CURRENT_BUILD_ID) {
        const res = await fetch(`/version.json?t=${Date.now()}`, {
          cache: 'no-store',
          headers: {
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            Pragma: 'no-cache',
          },
        });

        if (res.ok) {
          const data = await res.json();
          if (data?.buildId && data.buildId !== CURRENT_BUILD_ID) {
            setDetectedBuildId(data.buildId);
            if (reg) {
              await reg.update().catch(() => {});
            }
            if (dismissedBuildId !== data.buildId) {
              setRemoteUpdateReady(true);
            }
          }
        }
      }
    } catch (_) {
      // Offline or transient network hiccup — ignore quietly
    }
  }, [dismissedBuildId, setNeedRefresh]);

  // Poll on startup, foreground resume, window focus, network reconnect, and every 90s
  useEffect(() => {
    const initialTimer = setTimeout(checkForUpdates, 2500);
    const intervalId = setInterval(checkForUpdates, 90 * 1000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkForUpdates();
      }
    };

    window.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', checkForUpdates);
    window.addEventListener('online', checkForUpdates);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(intervalId);
      window.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', checkForUpdates);
      window.removeEventListener('online', checkForUpdates);
    };
  }, [checkForUpdates]);

  // Auto-hide the one-time "App Ready Offline" toast after 4.5s
  useEffect(() => {
    if (offlineReady && !needRefresh && !remoteUpdateReady) {
      const t = setTimeout(() => setOfflineReady(false), 4500);
      return () => clearTimeout(t);
    }
  }, [offlineReady, needRefresh, remoteUpdateReady, setOfflineReady]);

  /**
   * Switches the installed app from old -> new in-place without losing IndexedDB
   * school data, offline scores, or login session.
   */
  const handleAcceptUpdate = async () => {
    if (isUpdating) return;
    setIsUpdating(true);

    let hasReloaded = false;
    const performCleanReload = async (bustShellCache = false) => {
      if (hasReloaded) return;
      hasReloaded = true;

      if (bustShellCache) {
        try {
          // Refresh the backup app-shell cache WITHOUT deleting active `workbox-precache*` caches!
          // Deleting `workbox-precache` while a Service Worker is active breaks Workbox's
          // `createHandlerBoundToURL('/index.html')` and causes ERR_FAILED on page refreshes.
          const freshShell = await fetch(window.location.origin + '/', { cache: 'reload' }).catch(() => null);
          if (freshShell && freshShell.ok && 'caches' in window) {
            const cleanShell = freshShell.redirected
              ? new Response(await freshShell.blob(), { status: 200, headers: freshShell.headers })
              : freshShell;
            const shellCache = await window.caches.open('labour-edu-app-shell-v1');
            await shellCache.put('/index.html', cleanShell);
          }
        } catch (_) {}
      }

      window.location.reload();
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        () => performCleanReload(false),
        { once: true }
      );
    }

    try {
      const reg =
        registrationRef.current ||
        (await navigator.serviceWorker?.getRegistration?.());

      if (reg) {
        if (!reg.waiting) {
          await reg.update().catch(() => {});
        }

        // If the new Service Worker is still finishing background chunk download, wait briefly
        if (reg.installing && !reg.waiting) {
          await new Promise((resolve) => {
            const installingWorker = reg.installing;
            const timeout = setTimeout(resolve, 6000);
            installingWorker.addEventListener('statechange', () => {
              if (
                installingWorker.state === 'installed' ||
                installingWorker.state === 'activated' ||
                installingWorker.state === 'redundant'
              ) {
                clearTimeout(timeout);
                resolve();
              }
            });
          });
        }

        if (reg.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
      }

      await updateServiceWorker(true).catch(() => {});
    } catch (_) {}

    // Fallback safety net (e.g. iOS standalone WebView or non-SW tab): guarantee reload into new build
    setTimeout(() => {
      performCleanReload(true);
    }, 2400);
  };

  const handleDismiss = () => {
    if (isUpdating) return;
    setOfflineReady(false);
    setNeedRefresh(false);
    setRemoteUpdateReady(false);
    if (detectedBuildId) {
      setDismissedBuildId(detectedBuildId);
    }
  };

  const showUpdateBanner = needRefresh || remoteUpdateReady;
  const hasPrompt = showUpdateBanner || offlineReady;

  return (
    <AnimatePresence>
      {hasPrompt && (
        <motion.div
          className="pwa-update-banner no-print"
          role="status"
          aria-live="polite"
          initial={{ opacity: 0, y: -28, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -20, scale: 0.96 }}
          transition={{ type: 'spring', stiffness: 340, damping: 26 }}
          style={{
            position: 'fixed',
            top: 'max(14px, env(safe-area-inset-top, 14px))',
            left: '50%',
            transform: 'translateX(-50%)',
            marginLeft: 0,
            zIndex: 100005,
            width: '420px',
            maxWidth: 'calc(100vw - 24px)',
            background: '#09090b',
            border: `1.5px solid ${showUpdateBanner ? 'rgba(37, 99, 235, 0.55)' : '#27272a'}`,
            borderRadius: '18px',
            boxShadow: '0 22px 48px -10px rgba(0, 0, 0, 0.55)',
            padding: '1rem 1.15rem',
            fontFamily: "'Inter', sans-serif",
            color: '#FAFAFA',
            overflow: 'hidden',
          }}
          // Preserve horizontal centering alongside Framer Motion transforms
          transformTemplate={(_, generated) => `translateX(-50%) ${generated}`}
        >
          {/* Top accent highlight bar */}
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              height: '3px',
              background: showUpdateBanner
                ? 'linear-gradient(90deg, #2563eb 0%, #10b981 100%)'
                : '#10B981',
            }}
          />

          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '13px' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '40px',
                height: '40px',
                borderRadius: '12px',
                background: showUpdateBanner
                  ? 'rgba(37, 99, 235, 0.18)'
                  : 'rgba(16, 185, 129, 0.16)',
                color: showUpdateBanner ? '#60a5fa' : '#10B981',
                flexShrink: 0,
                border: showUpdateBanner
                  ? '1px solid rgba(59, 130, 246, 0.35)'
                  : '1px solid rgba(16, 185, 129, 0.3)',
              }}
            >
              <i
                className={`fa-solid ${
                  isUpdating
                    ? 'fa-arrows-rotate fa-spin'
                    : showUpdateBanner
                      ? 'fa-cloud-arrow-down'
                      : 'fa-circle-check'
                }`}
                style={{ fontSize: '1.15rem' }}
              />
            </div>

            <div style={{ flex: 1, minWidth: 0 }}>
              <h4
                style={{
                  margin: 0,
                  fontSize: '0.93rem',
                  fontWeight: 800,
                  fontFamily: "'Outfit', sans-serif",
                  color: '#FFFFFF',
                  letterSpacing: '-0.01em',
                }}
              >
                {showUpdateBanner ? 'Update Available' : 'App Ready Offline'}
              </h4>
              <p
                style={{
                  margin: '4px 0 0 0',
                  fontSize: '0.8rem',
                  color: '#a1a1aa',
                  lineHeight: 1.42,
                  fontWeight: 500,
                }}
              >
                {showUpdateBanner
                  ? 'A new version of Labour Edu is ready. Accept to switch to the latest update instantly — your saved records and login stay intact.'
                  : 'Labour Edu is cached and ready to work smoothly online or offline.'}
              </p>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              alignItems: 'center',
              gap: '8px',
              marginTop: '0.95rem',
            }}
          >
            <button
              type="button"
              disabled={isUpdating}
              onClick={handleDismiss}
              style={{
                background: '#18181b',
                border: '1px solid #27272a',
                borderRadius: '10px',
                padding: '7px 13px',
                fontSize: '0.78rem',
                fontWeight: 700,
                color: '#a1a1aa',
                cursor: isUpdating ? 'not-allowed' : 'pointer',
                opacity: isUpdating ? 0.5 : 1,
                transition: 'all 0.15s ease',
              }}
            >
              {showUpdateBanner ? 'Later' : 'Close'}
            </button>

            {showUpdateBanner && (
              <button
                type="button"
                disabled={isUpdating}
                onClick={handleAcceptUpdate}
                className="pwa-update-btn"
                style={{
                  background: 'linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%)',
                  border: 'none',
                  borderRadius: '10px',
                  padding: '7px 16px',
                  fontSize: '0.8rem',
                  fontWeight: 800,
                  color: '#ffffff',
                  cursor: isUpdating ? 'wait' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: '0 4px 14px rgba(37, 99, 235, 0.35)',
                  transition: 'all 0.15s ease',
                }}
              >
                <i
                  className={`fa-solid ${
                    isUpdating ? 'fa-circle-notch fa-spin' : 'fa-bolt'
                  }`}
                  style={{ fontSize: '0.76rem' }}
                />
                <span>{isUpdating ? 'Updating…' : 'Accept & Update'}</span>
              </button>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export default ReloadPrompt;
