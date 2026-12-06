# Firebase-Free Two-Layer Web Push Setup

This app uses open web standards only (no Firebase / FCM SDK):

- **Layer 1 — Live Push (Open or Minimized App):** Supabase Realtime (`postgres_changes`) triggers an in-app toast + chime AND a native OS popup notification via `ServiceWorkerRegistration.showNotification()` (with `Notification` API fallback), displaying `/logo.png` (resolved to a full absolute URL), a concise message (`<= 140` chars), and mobile vibration. Works immediately after clicking **Enable Push** in the Notification Bell.
- **Layer 2 — Closed-Browser Background Push:** W3C Web Push (`PushManager` + VAPID) handled by `public/push-sw.js` (imported into `vite-plugin-pwa` via `workbox.importScripts`) and delivered by the `send-admin-push` Supabase Edge Function (`npm:web-push`).

---

## 1. Generate VAPID Keys

Run once locally:

```bash
npx web-push generate-vapid-keys
```

Copy the generated **Public Key** and **Private Key**.

---

## 2. Configure Frontend Environment Variable

Add the **Public Key** to your `.env` (and Netlify / Vercel environment variables):

```env
VITE_VAPID_PUBLIC_KEY=<YOUR_PUBLIC_VAPID_KEY>
```

> Live OS push works even without `VITE_VAPID_PUBLIC_KEY`. Adding it enables closed-browser background push automatically.

---

## 3. Run the Supabase Migration

Apply `supabase/20261206_create_push_subscriptions.sql` in the **Supabase Dashboard → SQL Editor** (or via CLI):

```bash
supabase db push
```

This creates `public.push_subscriptions` with RLS and ensures key tables are included in `supabase_realtime`.

---

## 4. Set Supabase Edge Function Secrets

```bash
supabase secrets set \
  VAPID_PUBLIC_KEY="<YOUR_PUBLIC_VAPID_KEY>" \
  VAPID_PRIVATE_KEY="<YOUR_PRIVATE_VAPID_KEY>" \
  VAPID_SUBJECT="mailto:admin@yourdomain.com" \
  PUSH_WEBHOOK_SECRET="<ANY_STRONG_RANDOM_SECRET>"
```

---

## 5. Deploy the `send-admin-push` Edge Function

```bash
supabase functions deploy send-admin-push --no-verify-jwt
```

> `--no-verify-jwt` allows Supabase Database Webhooks to invoke the function using your `x-webhook-secret` header while still validating authenticated users for `Test Push` calls.

---

## 6. Connect Supabase Database Webhooks

In **Supabase Dashboard → Database → Webhooks → Create a new hook**, point to:

- **URL:** `https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/send-admin-push`
- **Method:** `POST`
- **HTTP Headers:**
  - `Content-Type: application/json`
  - `x-webhook-secret: <YOUR_PUSH_WEBHOOK_SECRET>`

Create webhooks for the tables you want delivered when the browser is closed:

| Table | Events | Push Category |
| --- | --- | --- |
| `report_messages` | `INSERT` | `messages` |
| `platform_support_tickets` | `INSERT`, `UPDATE` | `support` |
| `wallet_transactions` | `INSERT` | `payments` |
| `report_schools` | `INSERT` | `signups` |
| `platform_broadcast_announcements` | `INSERT` | `alerts` |
| `report_notifications` | `INSERT` | `alerts` |

---

## 7. Test It

1. Open the app and click the **Notification Bell** in the header.
2. Click **Enable Push** to grant permission and register the device.
3. Click **Test Push** to verify both Live OS push and (when deployed) Background Web Push.
4. Use the **ON/OFF** toggle and the **Sliders** button to filter push categories per device.
