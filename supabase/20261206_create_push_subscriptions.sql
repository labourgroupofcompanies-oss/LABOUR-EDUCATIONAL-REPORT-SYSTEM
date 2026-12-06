-- ============================================================================
-- Migration: Firebase-Free W3C Web Push Subscriptions Table & RLS
-- Date: 2026-12-06
-- Table: public.push_subscriptions
-- ============================================================================

-- 1. Create push_subscriptions table
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  endpoint           TEXT NOT NULL UNIQUE,
  p256dh             TEXT NOT NULL,
  auth               TEXT NOT NULL,
  enabled_categories JSONB NOT NULL DEFAULT '{
    "messages": true,
    "support": true,
    "payments": true,
    "signups": true,
    "alerts": true,
    "scores": true,
    "reports": true,
    "referrals": true,
    "blog": true
  }'::jsonb,
  is_active          BOOLEAN NOT NULL DEFAULT true,
  role               TEXT,
  school_id          TEXT,
  user_agent         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at       TIMESTAMPTZ
);

-- 2. Indexes for fast lookup by active devices, user, and school
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id
  ON public.push_subscriptions (user_id);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_is_active
  ON public.push_subscriptions (is_active)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_school_id
  ON public.push_subscriptions (school_id)
  WHERE school_id IS NOT NULL;

-- 3. Auto-update updated_at trigger
CREATE OR REPLACE FUNCTION public.set_push_subscriptions_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_push_subscriptions_updated_at ON public.push_subscriptions;
CREATE TRIGGER trg_push_subscriptions_updated_at
  BEFORE UPDATE ON public.push_subscriptions
  FOR EACH ROW
  EXECUTE FUNCTION public.set_push_subscriptions_updated_at();

-- 4. Enable Row Level Security (RLS)
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "push_subs_select_own" ON public.push_subscriptions;
DROP POLICY IF EXISTS "push_subs_insert_own" ON public.push_subscriptions;
DROP POLICY IF EXISTS "push_subs_update_own" ON public.push_subscriptions;
DROP POLICY IF EXISTS "push_subs_delete_own" ON public.push_subscriptions;

-- Users can only read, insert, update, and delete their own push subscriptions.
-- Edge Functions using SUPABASE_SERVICE_ROLE_KEY bypass RLS to deliver push notifications
-- and automatically deactivate expired (404/410) endpoints.
CREATE POLICY "push_subs_select_own"
  ON public.push_subscriptions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "push_subs_insert_own"
  ON public.push_subscriptions
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "push_subs_update_own"
  ON public.push_subscriptions
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "push_subs_delete_own"
  ON public.push_subscriptions
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- 5. Ensure key live-push tables are in the supabase_realtime publication (idempotent)
DO $$
DECLARE
  tbl TEXT;
  target_tables TEXT[] := ARRAY[
    'report_messages',
    'report_notifications',
    'platform_support_tickets',
    'wallet_transactions',
    'payment_transactions',
    'report_schools',
    'platform_broadcast_announcements'
  ];
BEGIN
  FOREACH tbl IN ARRAY target_tables LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = tbl
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = tbl
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', tbl);
    END IF;
  END LOOP;
END $$;
