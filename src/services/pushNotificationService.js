import { supabase } from '../lib/supabase';

const PUSH_ENABLED_KEY = 'labour_edu_push_enabled';
const PUSH_CATEGORIES_KEY = 'labour_edu_push_categories';
const PUSH_ENDPOINT_KEY = 'labour_edu_push_endpoint';
const MAX_PUSH_BODY_LENGTH = 140;
const DEFAULT_VIBRATE_PATTERN = [150, 75, 150];

export const PUSH_CATEGORIES = [
  { id: 'messages',  label: 'Messages',  icon: 'fa-comments',       color: '#0ea5e9' },
  { id: 'support',   label: 'Support',   icon: 'fa-headset',        color: '#f97316' },
  { id: 'payments',  label: 'Payments',  icon: 'fa-wallet',         color: '#f59e0b' },
  { id: 'signups',   label: 'Signups',   icon: 'fa-school',         color: '#10b981' },
  { id: 'alerts',    label: 'Alerts',    icon: 'fa-bolt-lightning', color: '#ef4444' },
  { id: 'scores',    label: 'Scores',    icon: 'fa-clipboard-list', color: '#2563eb' },
  { id: 'reports',   label: 'Reports',   icon: 'fa-file-alt',       color: '#ec4899' },
  { id: 'referrals', label: 'Referrals', icon: 'fa-handshake',      color: '#14b8a6' },
  { id: 'blog',      label: 'News',      icon: 'fa-newspaper',      color: '#8b5cf6' },
];

export const DEFAULT_PUSH_CATEGORIES = PUSH_CATEGORIES.reduce((acc, cat) => {
  acc[cat.id] = true;
  return acc;
}, {});

const CATEGORY_ALIAS_MAP = {
  messages: 'messages',
  message: 'messages',
  chat: 'messages',
  support: 'support',
  ticket: 'support',
  tickets: 'support',
  payments: 'payments',
  payment: 'payments',
  finance: 'payments',
  billing: 'payments',
  wallet: 'payments',
  signups: 'signups',
  signup: 'signups',
  schools: 'signups',
  school: 'signups',
  alerts: 'alerts',
  alert: 'alerts',
  broadcast: 'alerts',
  dashboard: 'alerts',
  radar: 'alerts',
  general: 'alerts',
  scores: 'scores',
  reports: 'reports',
  referrals: 'referrals',
  blog: 'blog',
};

export function normalizePushCategory(rawCategory) {
  if (!rawCategory) return 'alerts';
  const key = String(rawCategory).toLowerCase().trim();
  return CATEGORY_ALIAS_MAP[key] || 'alerts';
}

export function resolveAbsoluteAssetUrl(path = '/logo.png?v=4') {
  try {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return new URL(path, window.location.origin).href;
    }
  } catch (_) {}
  return path;
}

export function truncatePushMessage(text, maxLen = MAX_PUSH_BODY_LENGTH) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function encodeSubscriptionKey(subscription, keyName) {
  try {
    const json = typeof subscription.toJSON === 'function' ? subscription.toJSON() : null;
    if (json?.keys?.[keyName]) return json.keys[keyName];
    const rawKey = subscription.getKey ? subscription.getKey(keyName) : null;
    if (!rawKey) return '';
    const bytes = new Uint8Array(rawKey);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (_) {
    return '';
  }
}

/**
 * Two-Layer Firebase-Free Push Notification Service
 * - Layer 1 (Live Push): OS popups via ServiceWorkerRegistration.showNotification()
 *   with Notification API fallback when the app is open or minimized.
 * - Layer 2 (Background Push): W3C PushManager + VAPID subscription stored in
 *   Supabase `push_subscriptions` for closed-browser delivery via Edge Function.
 */
class PushNotificationService {
  constructor() {
    this.listeners = new Set();
    this.isEnabled = this._loadEnabled();
    this.enabledCategories = this._loadCategories();
    this.currentEndpoint = this._loadEndpoint();
    this.isBackgroundSubscribed = false;
    this.isSyncing = false;
    this.lastError = null;
    this.userMeta = { role: null, schoolId: null };
  }

  _loadEnabled() {
    try {
      const saved = localStorage.getItem(PUSH_ENABLED_KEY);
      if (saved !== null) return saved === 'true';
    } catch (_) {}
    return typeof Notification !== 'undefined' && Notification.permission === 'granted';
  }

  _loadCategories() {
    try {
      const saved = localStorage.getItem(PUSH_CATEGORIES_KEY);
      if (saved) {
        return { ...DEFAULT_PUSH_CATEGORIES, ...JSON.parse(saved) };
      }
    } catch (_) {}
    return { ...DEFAULT_PUSH_CATEGORIES };
  }

  _loadEndpoint() {
    try {
      return localStorage.getItem(PUSH_ENDPOINT_KEY) || null;
    } catch (_) {
      return null;
    }
  }

  _persistLocal() {
    try {
      localStorage.setItem(PUSH_ENABLED_KEY, String(this.isEnabled));
      localStorage.setItem(PUSH_CATEGORIES_KEY, JSON.stringify(this.enabledCategories));
      if (this.currentEndpoint) {
        localStorage.setItem(PUSH_ENDPOINT_KEY, this.currentEndpoint);
      }
    } catch (_) {}
  }

  getVapidPublicKey() {
    return (import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();
  }

  isNotificationSupported() {
    return typeof window !== 'undefined' && 'Notification' in window;
  }

  isPushManagerSupported() {
    return (
      typeof window !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window
    );
  }

  getPermission() {
    if (!this.isNotificationSupported()) return 'unsupported';
    return Notification.permission;
  }

  getState() {
    const permission = this.getPermission();
    const isSupported = this.isNotificationSupported();
    const hasVapidKey = Boolean(this.getVapidPublicKey());
    const active = isSupported && permission === 'granted' && this.isEnabled;

    return {
      isSupported,
      isPushManagerSupported: this.isPushManagerSupported(),
      hasVapidKey,
      permission,
      isEnabled: active,
      isBackgroundSubscribed: active && this.isBackgroundSubscribed,
      enabledCategories: { ...this.enabledCategories },
      endpoint: this.currentEndpoint,
      isSyncing: this.isSyncing,
      lastError: this.lastError,
    };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  _notify() {
    this._persistLocal();
    const snapshot = this.getState();
    this.listeners.forEach((fn) => {
      try {
        fn(snapshot);
      } catch (_) {}
    });
  }

  isCategoryEnabled(rawCategory) {
    const normalized = normalizePushCategory(rawCategory);
    return this.enabledCategories[normalized] !== false;
  }

  /**
   * Synchronize existing browser PushManager subscription with local state & Supabase
   * without triggering a browser permission prompt.
   */
  async init(meta = {}) {
    if (meta.role !== undefined || meta.schoolId !== undefined) {
      this.userMeta = {
        role: meta.role ?? this.userMeta.role,
        schoolId: meta.schoolId ?? this.userMeta.schoolId,
      };
    }

    if (!this.isNotificationSupported()) {
      this._notify();
      return this.getState();
    }

    if (Notification.permission !== 'granted') {
      this.isBackgroundSubscribed = false;
      this._notify();
      return this.getState();
    }

    // Check if an existing PushManager subscription is present
    if (this.isPushManagerSupported()) {
      try {
        const reg = await this._getServiceWorkerRegistration();
        const existing = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
        if (existing) {
          this.currentEndpoint = existing.endpoint;
          this.isBackgroundSubscribed = true;
          // Silently refresh subscription metadata in Supabase if online
          if (navigator.onLine) {
            this._saveSubscriptionToSupabase(existing, this.isEnabled).catch(() => {});
          }
        } else if (this.isEnabled && this.getVapidPublicKey() && navigator.onLine) {
          // Permission already granted and toggle is ON — ensure background sub exists
          await this._subscribePushManager(reg);
        }
      } catch (err) {
        console.warn('[PushNotificationService] Init subscription check failed:', err);
      }
    }

    this._notify();
    return this.getState();
  }

  async _getServiceWorkerRegistration() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return null;
    }
    try {
      const existing = await navigator.serviceWorker.getRegistration();
      if (existing) return existing;
      // Wait briefly for SW ready (avoid hanging indefinitely in dev mode without SW)
      return await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
      ]);
    } catch (_) {
      return null;
    }
  }

  async _subscribePushManager(registration = null) {
    const vapidPublicKey = this.getVapidPublicKey();
    if (!vapidPublicKey || !this.isPushManagerSupported()) {
      this.isBackgroundSubscribed = false;
      return null;
    }

    const reg = registration || (await this._getServiceWorkerRegistration());
    if (!reg || !reg.pushManager) {
      this.isBackgroundSubscribed = false;
      return null;
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
    }

    this.currentEndpoint = sub.endpoint;
    this.isBackgroundSubscribed = true;
    await this._saveSubscriptionToSupabase(sub, true);
    return sub;
  }

  async _saveSubscriptionToSupabase(subscription, isActive = true) {
    if (!subscription?.endpoint || !navigator.onLine) return { saved: false, reason: 'offline' };

    const { data: authData, error: authError } = await supabase.auth.getUser();
    const authUser = authData?.user;
    if (authError || !authUser?.id) {
      // Parent portal or unauthenticated sessions still get Layer 1 Live OS push
      return { saved: false, reason: 'no_auth_session' };
    }

    const p256dh = encodeSubscriptionKey(subscription, 'p256dh');
    const auth = encodeSubscriptionKey(subscription, 'auth');
    if (!p256dh || !auth) {
      return { saved: false, reason: 'missing_keys' };
    }

    const payload = {
      user_id: authUser.id,
      endpoint: subscription.endpoint,
      p256dh,
      auth,
      enabled_categories: this.enabledCategories,
      is_active: Boolean(isActive),
      role: this.userMeta.role || null,
      school_id: this.userMeta.schoolId ? String(this.userMeta.schoolId) : null,
      user_agent: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 250) : null,
      last_used_at: new Date().toISOString(),
    };

    const { error } = await supabase
      .from('push_subscriptions')
      .upsert(payload, { onConflict: 'endpoint' });

    if (error) {
      console.warn('[PushNotificationService] Failed to save subscription to Supabase:', error.message);
      this.lastError = error.message;
      return { saved: false, error: error.message };
    }

    this.lastError = null;
    return { saved: true };
  }

  async _updateSupabasePreferences() {
    if (!this.currentEndpoint || !navigator.onLine) return;
    try {
      const { data: authData } = await supabase.auth.getUser();
      if (!authData?.user?.id) return;

      await supabase
        .from('push_subscriptions')
        .update({
          is_active: Boolean(this.isEnabled),
          enabled_categories: this.enabledCategories,
          last_used_at: new Date().toISOString(),
        })
        .eq('endpoint', this.currentEndpoint)
        .eq('user_id', authData.user.id);
    } catch (err) {
      console.warn('[PushNotificationService] Failed to sync push preferences:', err);
    }
  }

  /**
   * 1-Click Enable Push:
   * Requests browser permission, turns push ON, and registers W3C PushManager + Supabase when VAPID key is set.
   */
  async enablePush(meta = {}) {
    if (meta.role !== undefined || meta.schoolId !== undefined) {
      this.userMeta = {
        role: meta.role ?? this.userMeta.role,
        schoolId: meta.schoolId ?? this.userMeta.schoolId,
      };
    }

    if (!this.isNotificationSupported()) {
      this.lastError = 'Browser does not support Notifications.';
      this._notify();
      return { ok: false, reason: 'unsupported' };
    }

    this.isSyncing = true;
    this.lastError = null;
    this._notify();

    try {
      let permission = Notification.permission;
      if (permission === 'default') {
        permission = await Notification.requestPermission();
      }

      if (permission !== 'granted') {
        this.isEnabled = false;
        this.isBackgroundSubscribed = false;
        this.lastError = permission === 'denied'
          ? 'Notifications are blocked in browser site settings.'
          : 'Notification permission was dismissed.';
        this.isSyncing = false;
        this._notify();
        return { ok: false, reason: permission };
      }

      this.isEnabled = true;

      if (this.getVapidPublicKey() && this.isPushManagerSupported()) {
        try {
          await this._subscribePushManager();
        } catch (subErr) {
          console.warn('[PushNotificationService] PushManager subscribe failed (Live Push still active):', subErr);
          this.lastError = subErr?.message || 'Background push subscription failed; Live Push is active.';
        }
      }

      this.isSyncing = false;
      this._notify();
      return {
        ok: true,
        backgroundReady: this.isBackgroundSubscribed,
      };
    } catch (err) {
      this.isSyncing = false;
      this.lastError = err?.message || 'Failed to enable push notifications.';
      this._notify();
      return { ok: false, error: this.lastError };
    }
  }

  /**
   * Toggle master Push ON / OFF switch
   */
  async setPushEnabled(enabled, meta = {}) {
    if (enabled) {
      if (this.getPermission() !== 'granted') {
        return this.enablePush(meta);
      }
      this.isEnabled = true;
      this.lastError = null;
      this._notify();

      if (this.getVapidPublicKey() && this.isPushManagerSupported()) {
        try {
          await this._subscribePushManager();
        } catch (err) {
          console.warn('[PushNotificationService] Re-enable PushManager sync warning:', err);
        }
      } else {
        await this._updateSupabasePreferences();
      }
      this._notify();
      return { ok: true };
    }

    // Turning OFF
    this.isEnabled = false;
    this.lastError = null;
    this._notify();
    await this._updateSupabasePreferences();
    return { ok: true };
  }

  /**
   * Toggle a specific notification category for OS & background push
   */
  async toggleCategory(categoryId) {
    const normalized = normalizePushCategory(categoryId);
    this.enabledCategories = {
      ...this.enabledCategories,
      [normalized]: !(this.enabledCategories[normalized] !== false),
    };
    this._notify();
    await this._updateSupabasePreferences();
    return this.enabledCategories;
  }

  /**
   * Layer 1 (Live Push): Dispatch a native OS popup notification immediately
   * via ServiceWorkerRegistration.showNotification() with Notification API fallback.
   */
  async showLiveNotification(item, { force = false } = {}) {
    if (!this.isNotificationSupported()) return false;
    if (Notification.permission !== 'granted') return false;
    if (!force && !this.isEnabled) return false;

    const category = normalizePushCategory(item?.category);
    if (!force && !this.isCategoryEnabled(category)) return false;

    const title = String(item?.title || 'Labour Edu Notification').trim();
    const body = truncatePushMessage(item?.body || item?.message || 'You have a new update.');
    const icon = resolveAbsoluteAssetUrl('/logo.png?v=4');
    const badge = resolveAbsoluteAssetUrl('/logo.png?v=4');
    const url = item?.url || item?.actionUrl || '/';
    const tag = item?.tag || `labour-edu-${category}-${item?.id || Date.now()}`;

    const options = {
      body,
      icon,
      badge,
      vibrate: DEFAULT_VIBRATE_PATTERN,
      tag,
      renotify: true,
      timestamp: item?.timestamp ? new Date(item.timestamp).getTime() : Date.now(),
      data: {
        url,
        category,
        notificationId: item?.id || null,
      },
    };

    try {
      const reg = await this._getServiceWorkerRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, options);
        return true;
      }
    } catch (swErr) {
      console.warn('[PushNotificationService] SW showNotification fallback to Notification API:', swErr);
    }

    // Fallback to Window Notification API (e.g., dev mode without active SW)
    try {
      const notif = new Notification(title, {
        body,
        icon,
        badge,
        tag,
        data: options.data,
      });
      notif.onclick = () => {
        try {
          window.focus();
          if (url && url.startsWith('/')) {
            window.dispatchEvent(new CustomEvent('push-navigate-fallback', { detail: { url } }));
          }
        } catch (_) {}
        notif.close();
      };
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(DEFAULT_VIBRATE_PATTERN);
        } catch (_) {}
      }
      return true;
    } catch (fallbackErr) {
      console.warn('[PushNotificationService] Notification API fallback failed:', fallbackErr);
      return false;
    }
  }

  /**
   * Trigger a test push notification.
   * Fires Layer 1 Live OS notification immediately, and also tests the Layer 2
   * `send-admin-push` Edge Function when a background PushManager subscription is active.
   */
  async sendTestPush() {
    if (!this.isNotificationSupported()) {
      return { ok: false, message: 'Notifications are not supported in this browser.' };
    }

    if (Notification.permission !== 'granted') {
      const res = await this.enablePush();
      if (!res.ok) {
        return { ok: false, message: this.lastError || 'Enable notifications first.' };
      }
    }

    const liveDelivered = await this.showLiveNotification(
      {
        id: `test_push_${Date.now()}`,
        title: 'Labour Edu Push Active',
        body: 'Live OS popups are working! You will receive concise alerts with sound and vibration.',
        category: 'alerts',
        url: '/',
      },
      { force: true }
    );

    let backgroundTested = false;
    if (this.isBackgroundSubscribed && navigator.onLine) {
      try {
        const { data: authData } = await supabase.auth.getUser();
        if (authData?.user?.id) {
          const { error } = await supabase.functions.invoke('send-admin-push', {
            body: {
              test: true,
              targetUserId: authData.user.id,
              title: 'Labour Edu Background Push',
              body: 'Closed-browser W3C Web Push is connected and verified on this device.',
              category: 'alerts',
              url: '/',
            },
          });
          if (!error) backgroundTested = true;
        }
      } catch (_) {
        // Edge function may not be deployed yet — Layer 1 still succeeded
      }
    }

    return {
      ok: liveDelivered || backgroundTested,
      liveDelivered,
      backgroundTested,
      message: backgroundTested
        ? 'Live + Background Web Push sent!'
        : liveDelivered
          ? 'Live OS test notification sent!'
          : 'Could not dispatch OS notification.',
    };
  }
}

export const pushNotificationService = new PushNotificationService();
export default pushNotificationService;
