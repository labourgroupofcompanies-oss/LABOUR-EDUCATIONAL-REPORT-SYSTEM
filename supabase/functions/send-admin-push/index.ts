// supabase/functions/send-admin-push/index.ts
// Firebase-free W3C Web Push delivery Edge Function using npm:web-push + VAPID
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.8";
import webpush from "npm:web-push@3.6.7";
import { errorResponse, handleCors, jsonResponse } from "../_shared/corsHeaders.ts";

const MAX_BODY_LENGTH = 140;

interface PushPayload {
  title: string;
  body: string;
  category: string;
  url: string;
  schoolId?: string | null;
  targetUserId?: string | null;
  isTest?: boolean;
  tag?: string;
}

function truncateText(text: unknown, maxLen = MAX_BODY_LENGTH): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function normalizeCategory(raw: unknown): string {
  const key = String(raw ?? "alerts").toLowerCase().trim();
  const map: Record<string, string> = {
    messages: "messages",
    message: "messages",
    support: "support",
    ticket: "support",
    payments: "payments",
    payment: "payments",
    finance: "payments",
    billing: "payments",
    signups: "signups",
    signup: "signups",
    schools: "signups",
    alerts: "alerts",
    alert: "alerts",
    broadcast: "alerts",
    general: "alerts",
    scores: "scores",
    reports: "reports",
    referrals: "referrals",
    blog: "blog",
  };
  return map[key] || "alerts";
}

/**
 * Convert a Supabase Database Webhook payload ({ type, table, record, old_record })
 * or a direct API/test call into a normalized PushPayload.
 */
function buildPayloadFromRequest(body: Record<string, any>): PushPayload {
  // 1. Supabase Database Webhook format
  if (body?.table && body?.record && typeof body.record === "object") {
    const table = String(body.table);
    const eventType = String(body.type || "INSERT").toUpperCase();
    const rec = body.record as Record<string, any>;

    switch (table) {
      case "report_messages": {
        const fromParent = rec.sender_role === "parent";
        return {
          title: fromParent ? "New Parent Message" : "Message from Headteacher",
          body: truncateText(rec.content || "You received a new message."),
          category: "messages",
          url: fromParent ? "/p-update" : "/parent/messages",
          schoolId: rec.school_id ?? null,
          tag: `msg-${rec.id || Date.now()}`,
        };
      }

      case "platform_support_tickets": {
        const isInsert = eventType === "INSERT";
        return {
          title: isInsert ? "New Support Ticket" : "Support Ticket Updated",
          body: truncateText(
            `${rec.school_name ? `[${rec.school_name}] ` : ""}${rec.title || "Support inquiry"} (${rec.status || "Open"})`
          ),
          category: "support",
          url: "/support",
          schoolId: rec.school_id ?? null,
          tag: `support-${rec.id || Date.now()}`,
        };
      }

      case "wallet_transactions":
      case "payment_transactions": {
        const amt = Number(rec.amount ?? rec.verified_amount ?? 0).toFixed(2);
        return {
          title: "Payment Received",
          body: truncateText(`GHS ${amt} (${rec.type || rec.status || "Payment"}) recorded.`),
          category: "payments",
          url: "/financials",
          schoolId: rec.school_id ?? null,
          tag: `payment-${rec.id || Date.now()}`,
        };
      }

      case "report_schools": {
        return {
          title: eventType === "INSERT" ? "New School Signup" : "School Profile Updated",
          body: truncateText(
            `${rec.name || "A school"} (${rec.district || rec.region || "Ghana"}) ${
              eventType === "INSERT" ? "just registered on Labour Edu." : "updated its settings."
            }`
          ),
          category: "signups",
          url: "/",
          tag: `school-${rec.id || Date.now()}`,
        };
      }

      case "platform_broadcast_announcements":
      case "report_notifications": {
        return {
          title: truncateText(rec.title || "New Alert", 72),
          body: truncateText(rec.content || rec.message || "You have a new announcement."),
          category: "alerts",
          url: rec.action_url || "/",
          schoolId: rec.school_id ?? null,
          tag: `alert-${rec.id || Date.now()}`,
        };
      }

      case "report_scores": {
        return {
          title: "Scores Submitted",
          body: truncateText("Teacher assessment marks were submitted for review."),
          category: "scores",
          url: "/scores",
          schoolId: rec.school_id ?? null,
          tag: `scores-${rec.id || Date.now()}`,
        };
      }

      case "report_referrals": {
        return {
          title: rec.status === "REWARDED" ? "Referral Bonus Credited" : "New School Referral",
          body: truncateText(
            rec.status === "REWARDED"
              ? "Your school referral reward has been approved and credited."
              : "A new school registered using your referral code."
          ),
          category: "referrals",
          url: "/referrals",
          schoolId: rec.referrer_school_id ?? null,
          tag: `referral-${rec.id || Date.now()}`,
        };
      }

      case "blog_posts": {
        return {
          title: truncateText(`New Post: ${rec.title || "Education Update"}`, 72),
          body: truncateText(rec.summary || "A new guide has been published on Labour Edu."),
          category: "blog",
          url: "/manuals",
          tag: `blog-${rec.id || Date.now()}`,
        };
      }

      default: {
        return {
          title: truncateText(`Update: ${table.replace(/_/g, " ")}`, 72),
          body: truncateText(rec.title || rec.message || rec.content || "New activity recorded."),
          category: "alerts",
          url: "/",
          schoolId: rec.school_id ?? null,
          tag: `event-${table}-${Date.now()}`,
        };
      }
    }
  }

  // 2. Direct API / Test call format
  return {
    title: truncateText(body?.title || "Labour Edu Notification", 72),
    body: truncateText(body?.body || body?.message || "Test push notification from Labour Edu."),
    category: normalizeCategory(body?.category || "alerts"),
    url: String(body?.url || body?.actionUrl || "/"),
    schoolId: body?.schoolId ?? null,
    targetUserId: body?.targetUserId ?? null,
    isTest: Boolean(body?.test),
    tag: body?.tag ? String(body.tag) : `direct-${Date.now()}`,
  };
}

serve(async (req) => {
  const corsRes = handleCors(req);
  if (corsRes) return corsRes;

  if (req.method !== "POST") {
    return errorResponse("Method not allowed. Use POST.", 405);
  }

  try {
    const vapidPublicKey = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
    const vapidPrivateKey = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
    const vapidSubject = Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@labouredu.com";

    if (!vapidPublicKey || !vapidPrivateKey) {
      return errorResponse(
        "Missing VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY Edge Function secrets.",
        500
      );
    }

    webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!supabaseUrl || !supabaseServiceKey) {
      return errorResponse("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.", 500);
    }

    const rawBody = await req.json().catch(() => ({}));
    const webhookSecret = Deno.env.get("PUSH_WEBHOOK_SECRET") ?? "";
    const providedWebhookSecret = req.headers.get("x-webhook-secret") ?? "";
    const authHeader = req.headers.get("Authorization") ?? "";

    // Security check:
    // - Webhook calls authenticate via x-webhook-secret (when PUSH_WEBHOOK_SECRET is configured)
    //   or service role bearer token.
    // - Authenticated users can send a self-targeted test push (`test: true`).
    let callerUserId: string | null = null;
    const isValidWebhookSecret =
      Boolean(webhookSecret) && providedWebhookSecret === webhookSecret;

    if (!isValidWebhookSecret && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7).trim();
      if (token !== supabaseServiceKey && supabaseAnonKey) {
        const userClient = createClient(supabaseUrl, supabaseAnonKey, {
          global: { headers: { Authorization: authHeader } },
        });
        const { data: authData } = await userClient.auth.getUser();
        callerUserId = authData?.user?.id ?? null;

        // If a regular authenticated user calls directly (not a webhook), restrict to self test
        if (callerUserId && !rawBody?.table) {
          rawBody.targetUserId = callerUserId;
          rawBody.test = true;
        }
      }
    }

    if (webhookSecret && !isValidWebhookSecret && !callerUserId && authHeader !== `Bearer ${supabaseServiceKey}`) {
      return errorResponse("Unauthorized webhook or caller.", 401);
    }

    const payload = buildPayloadFromRequest(rawBody);

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);

    let query = supabaseAdmin
      .from("push_subscriptions")
      .select("id, user_id, endpoint, p256dh, auth, enabled_categories, school_id, is_active")
      .eq("is_active", true);

    if (payload.targetUserId) {
      query = query.eq("user_id", payload.targetUserId);
    }

    const { data: subscriptions, error: fetchError } = await query;
    if (fetchError) {
      console.error("[send-admin-push] Failed to load subscriptions:", fetchError);
      return errorResponse(fetchError.message, 500);
    }

    if (!subscriptions || subscriptions.length === 0) {
      return jsonResponse({
        success: true,
        sent: 0,
        skippedByCategory: 0,
        deactivated: 0,
        failed: 0,
        message: "No active push subscriptions found.",
      });
    }

    const notificationJson = JSON.stringify({
      title: payload.title,
      body: payload.body,
      icon: "/logo.png?v=4",
      badge: "/logo.png?v=4",
      url: payload.url,
      category: payload.category,
      vibrate: [150, 75, 150],
      tag: payload.tag,
      timestamp: Date.now(),
    });

    let sent = 0;
    let skippedByCategory = 0;
    let deactivated = 0;
    let failed = 0;
    const expiredIds: string[] = [];

    await Promise.all(
      subscriptions.map(async (sub: Record<string, any>) => {
        // Respect per-category preference (unless it's an explicit test push)
        const cats =
          sub.enabled_categories && typeof sub.enabled_categories === "object"
            ? sub.enabled_categories
            : {};

        if (!payload.isTest && cats[payload.category] === false) {
          skippedByCategory += 1;
          return;
        }

        const pushSubscription = {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        };

        try {
          await webpush.sendNotification(pushSubscription, notificationJson, {
            TTL: 60 * 60 * 12, // 12 hours
            urgency: payload.category === "alerts" || payload.category === "support" ? "high" : "normal",
          });
          sent += 1;
        } catch (pushErr: any) {
          const statusCode = Number(pushErr?.statusCode || pushErr?.status || 0);
          if (statusCode === 404 || statusCode === 410) {
            expiredIds.push(sub.id);
            deactivated += 1;
          } else {
            failed += 1;
            console.warn(
              `[send-admin-push] Delivery failed for sub ${sub.id} (status ${statusCode}):`,
              pushErr?.message || pushErr
            );
          }
        }
      })
    );

    // Automatically deactivate expired (404 / 410) subscriptions
    if (expiredIds.length > 0) {
      const { error: deactErr } = await supabaseAdmin
        .from("push_subscriptions")
        .update({ is_active: false })
        .in("id", expiredIds);

      if (deactErr) {
        console.warn("[send-admin-push] Failed to deactivate expired subscriptions:", deactErr);
      }
    }

    return jsonResponse({
      success: true,
      category: payload.category,
      sent,
      skippedByCategory,
      deactivated,
      failed,
    });
  } catch (err: any) {
    console.error("[send-admin-push] Unhandled error:", err);
    return errorResponse(err?.message || "Internal server error", 500);
  }
});
