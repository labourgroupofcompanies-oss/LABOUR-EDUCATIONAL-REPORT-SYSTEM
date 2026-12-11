-- ============================================================================
-- Teacher Onboarding Enrichment: one-time activation codes
-- Run this in your Supabase SQL Editor (SQL Editor -> New Query -> Run)
--
-- What it does
--   1. Adds report_teacher_activation_codes (hashed, expiring, attempt-limited codes)
--   2. Adds report_teacher_activation_events (audit trail)
--   3. generate_teacher_activation_code   -> head teacher creates / regenerates a code
--   4. get_teacher_activation_statuses    -> head teacher sees Pending / Active / Expired ...
--   5. verify_teacher_activation          -> teacher checks email + code (anon)
--   6. activate_teacher_account_v2        -> teacher sets password with email + code (anon)
--   7. Legacy RPCs (verify_unclaimed_teacher / activate_teacher_account) now only work
--      for teachers invited BEFORE this migration, for a 7-day grace period
--   8. Repairs NULL token columns in auth.users that cause
--      "Database error querying schema" at sign-in for previously activated teachers
-- Safe to re-run.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ── 1. Tables ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.report_teacher_activation_codes (
  email             TEXT PRIMARY KEY,               -- always lower(trim(email))
  school_id         TEXT NOT NULL,
  code_hash         TEXT NOT NULL,                  -- bcrypt hash, plaintext is never stored
  purpose           TEXT NOT NULL DEFAULT 'activation' CHECK (purpose IN ('activation', 'reset')),
  expires_at        TIMESTAMPTZ NOT NULL,
  attempts          INT NOT NULL DEFAULT 0,
  used_at           TIMESTAMPTZ,
  email_only_until  TIMESTAMPTZ,                    -- legacy grace window (pre-code invites)
  created_by        UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_teacher_activation_codes_school
  ON public.report_teacher_activation_codes (school_id);

CREATE TABLE IF NOT EXISTS public.report_teacher_activation_events (
  id          BIGSERIAL PRIMARY KEY,
  email       TEXT,
  school_id   TEXT,
  event       TEXT NOT NULL,
  actor_id    UUID,
  details     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Only reachable through the SECURITY DEFINER functions below
ALTER TABLE public.report_teacher_activation_codes  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_teacher_activation_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.report_teacher_activation_codes  FROM anon, authenticated;
REVOKE ALL ON public.report_teacher_activation_events FROM anon, authenticated;

-- ── 2. Internal helpers ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._normalize_activation_code(p_code TEXT)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
AS $$
  SELECT UPPER(REGEXP_REPLACE(COALESCE(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
$$;

-- Returns TRUE when the caller may manage teachers of p_school_id
CREATE OR REPLACE FUNCTION public._can_manage_school_teachers(p_school_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_ok BOOLEAN := FALSE;
BEGIN
  IF auth.uid() IS NULL OR p_school_id IS NULL THEN
    RETURN FALSE;
  END IF;

  -- Head teacher (role super_admin) of this school, read from the DB, not the editable JWT metadata
  SELECT EXISTS (
    SELECT 1 FROM public.report_profiles
    WHERE id = auth.uid() AND role = 'super_admin' AND school_id = p_school_id
  ) INTO v_ok;

  -- Platform operators (remote support / impersonation), if that module is installed
  IF NOT v_ok AND to_regprocedure('public.is_super_admin()') IS NOT NULL THEN
    EXECUTE 'SELECT public.is_super_admin()' INTO v_ok;
  END IF;

  RETURN COALESCE(v_ok, FALSE);
END;
$$;

-- Shared check used by verify + activate. Increments attempts on wrong codes.
CREATE OR REPLACE FUNCTION public._check_teacher_activation(p_email TEXT, p_code TEXT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_email, '')));
  v_code  TEXT := public._normalize_activation_code(p_code);
  v_row   public.report_teacher_activation_codes%ROWTYPE;
  v_prof  RECORD;
  v_school_name TEXT;
  v_max_attempts CONSTANT INT := 5;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  SELECT * INTO v_row FROM public.report_teacher_activation_codes WHERE email = v_email FOR UPDATE;

  SELECT id, full_name, staff_id, school_id, COALESCE(is_claimed, FALSE) AS is_claimed
    INTO v_prof
  FROM public.report_profiles
  WHERE LOWER(TRIM(email)) = v_email
    AND role = 'teacher'
    AND (v_row.email IS NULL OR school_id = v_row.school_id)
  ORDER BY created_at DESC NULLS LAST
  LIMIT 1;

  -- ── Email-only (legacy grace) path ──
  IF v_code = '' THEN
    IF v_row.email IS NOT NULL
       AND v_row.used_at IS NULL
       AND v_row.email_only_until IS NOT NULL AND v_row.email_only_until > NOW()
       AND v_prof.id IS NOT NULL AND NOT v_prof.is_claimed THEN
      SELECT name INTO v_school_name FROM public.report_schools WHERE id = v_prof.school_id;
      RETURN jsonb_build_object(
        'status', 'ok', 'mode', 'legacy', 'purpose', 'activation',
        'profile_id', v_prof.id, 'full_name', v_prof.full_name, 'staff_id', v_prof.staff_id,
        'school_id', v_prof.school_id, 'school_name', v_school_name, 'email', v_email
      );
    END IF;
    RETURN jsonb_build_object('status', 'code_required');
  END IF;

  -- ── Code path ──
  IF v_row.email IS NULL OR v_prof.id IS NULL THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  IF v_row.attempts >= v_max_attempts THEN
    RETURN jsonb_build_object('status', 'locked');
  END IF;

  IF v_row.code_hash <> extensions.crypt(v_code, v_row.code_hash) THEN
    UPDATE public.report_teacher_activation_codes
       SET attempts = attempts + 1
     WHERE email = v_email;
    IF v_row.attempts + 1 >= v_max_attempts THEN
      INSERT INTO public.report_teacher_activation_events (email, school_id, event)
      VALUES (v_email, v_row.school_id, 'code_locked');
      RETURN jsonb_build_object('status', 'locked');
    END IF;
    RETURN jsonb_build_object('status', 'invalid', 'attempts_left', v_max_attempts - (v_row.attempts + 1));
  END IF;

  IF v_row.used_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'used');
  END IF;

  IF v_row.expires_at < NOW() THEN
    RETURN jsonb_build_object('status', 'expired');
  END IF;

  IF v_prof.is_claimed AND v_row.purpose <> 'reset' THEN
    RETURN jsonb_build_object('status', 'already_active');
  END IF;

  SELECT name INTO v_school_name FROM public.report_schools WHERE id = v_prof.school_id;

  RETURN jsonb_build_object(
    'status', 'ok', 'mode', 'code', 'purpose', v_row.purpose,
    'profile_id', v_prof.id, 'full_name', v_prof.full_name, 'staff_id', v_prof.staff_id,
    'school_id', v_prof.school_id, 'school_name', v_school_name, 'email', v_email,
    'expires_at', v_row.expires_at
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public._can_manage_school_teachers(TEXT)      FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public._check_teacher_activation(TEXT, TEXT)  FROM PUBLIC, anon, authenticated;

-- ── 3. Head teacher: generate / regenerate a code ───────────────────────────
CREATE OR REPLACE FUNCTION public.generate_teacher_activation_code(
  p_email      TEXT,
  p_school_id  TEXT,
  p_valid_days INT  DEFAULT 14,
  p_purpose    TEXT DEFAULT 'activation'
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_email    TEXT := LOWER(TRIM(COALESCE(p_email, '')));
  v_alphabet CONSTANT TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- 32 chars, no 0/O/1/I
  v_bytes    BYTEA;
  v_code     TEXT := '';
  v_days     INT  := GREATEST(1, LEAST(COALESCE(p_valid_days, 14), 60));
  v_purpose  TEXT := CASE WHEN p_purpose = 'reset' THEN 'reset' ELSE 'activation' END;
  v_expires  TIMESTAMPTZ;
  v_prof     RECORD;
  i          INT;
BEGIN
  IF v_email = '' OR POSITION('@' IN v_email) = 0 THEN
    RAISE EXCEPTION 'A valid teacher email is required.';
  END IF;

  IF NOT public._can_manage_school_teachers(p_school_id) THEN
    RAISE EXCEPTION 'Only the head teacher of this school can create activation codes.';
  END IF;

  SELECT id, role, COALESCE(is_claimed, FALSE) AS is_claimed
    INTO v_prof
  FROM public.report_profiles
  WHERE LOWER(TRIM(email)) = v_email AND school_id = p_school_id
  LIMIT 1;

  IF v_prof.id IS NOT NULL THEN
    IF v_prof.role <> 'teacher' THEN
      RAISE EXCEPTION 'Activation codes can only be created for teacher accounts.';
    END IF;
    IF v_prof.is_claimed THEN
      v_purpose := 'reset';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM public.report_profiles
    WHERE LOWER(TRIM(email)) = v_email AND school_id IS DISTINCT FROM p_school_id
  ) THEN
    RAISE EXCEPTION 'This email is already registered to another school.';
  END IF;
  -- (No profile yet is allowed: the teacher may still be waiting in the offline sync queue.)

  v_bytes := extensions.gen_random_bytes(6);
  FOR i IN 0..5 LOOP
    v_code := v_code || SUBSTR(v_alphabet, (GET_BYTE(v_bytes, i) % 32) + 1, 1);
  END LOOP;

  v_expires := NOW() + make_interval(days => v_days);

  INSERT INTO public.report_teacher_activation_codes
    (email, school_id, code_hash, purpose, expires_at, attempts, used_at, email_only_until, created_by, created_at)
  VALUES
    (v_email, p_school_id, extensions.crypt(v_code, extensions.gen_salt('bf')), v_purpose, v_expires, 0, NULL, NULL, auth.uid(), NOW())
  ON CONFLICT (email) DO UPDATE SET
    school_id        = EXCLUDED.school_id,
    code_hash        = EXCLUDED.code_hash,
    purpose          = EXCLUDED.purpose,
    expires_at       = EXCLUDED.expires_at,
    attempts         = 0,
    used_at          = NULL,
    email_only_until = NULL,
    created_by       = EXCLUDED.created_by,
    created_at       = NOW();

  INSERT INTO public.report_teacher_activation_events (email, school_id, event, actor_id, details)
  VALUES (v_email, p_school_id, 'code_generated', auth.uid(), jsonb_build_object('purpose', v_purpose, 'valid_days', v_days));

  RETURN jsonb_build_object(
    'code', SUBSTR(v_code, 1, 3) || '-' || SUBSTR(v_code, 4, 3),
    'expires_at', v_expires,
    'purpose', v_purpose
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.generate_teacher_activation_code(TEXT, TEXT, INT, TEXT) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.generate_teacher_activation_code(TEXT, TEXT, INT, TEXT) FROM anon;

-- ── 4. Head teacher: activation status for every teacher ────────────────────
CREATE OR REPLACE FUNCTION public.get_teacher_activation_statuses(p_school_id TEXT)
RETURNS TABLE (
  email             TEXT,
  profile_id        UUID,
  is_claimed        BOOLEAN,
  has_code          BOOLEAN,
  purpose           TEXT,
  expires_at        TIMESTAMPTZ,
  used_at           TIMESTAMPTZ,
  attempts          INT,
  email_only_until  TIMESTAMPTZ,
  last_sign_in_at   TIMESTAMPTZ
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, extensions
AS $$
BEGIN
  IF NOT public._can_manage_school_teachers(p_school_id) THEN
    RAISE EXCEPTION 'Only the head teacher of this school can view activation status.';
  END IF;

  RETURN QUERY
  SELECT
    LOWER(TRIM(p.email))            AS email,
    p.id                            AS profile_id,
    COALESCE(p.is_claimed, FALSE)   AS is_claimed,
    (c.email IS NOT NULL)           AS has_code,
    c.purpose,
    c.expires_at,
    c.used_at,
    COALESCE(c.attempts, 0)         AS attempts,
    c.email_only_until,
    u.last_sign_in_at
  FROM public.report_profiles p
  LEFT JOIN public.report_teacher_activation_codes c
         ON c.email = LOWER(TRIM(p.email)) AND c.school_id = p.school_id
  LEFT JOIN auth.users u ON u.id = p.id
  WHERE p.school_id = p_school_id
    AND p.role = 'teacher'
    AND p.email IS NOT NULL;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_teacher_activation_statuses(TEXT) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.get_teacher_activation_statuses(TEXT) FROM anon;

-- ── 5. Teacher: verify email + code (no sign-in required) ───────────────────
CREATE OR REPLACE FUNCTION public.verify_teacher_activation(p_email TEXT, p_code TEXT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_result JSONB;
BEGIN
  v_result := public._check_teacher_activation(p_email, p_code);
  -- Never expose internal ids to anonymous callers
  RETURN v_result - 'profile_id' - 'school_id';
END;
$$;

GRANT EXECUTE ON FUNCTION public.verify_teacher_activation(TEXT, TEXT) TO anon, authenticated;

-- ── 6. Teacher: activate (or reset) with email + code + new password ────────
CREATE OR REPLACE FUNCTION public.activate_teacher_account_v2(
  p_email    TEXT,
  p_code     TEXT,
  p_password TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_email       TEXT := LOWER(TRIM(COALESCE(p_email, '')));
  v_check       JSONB;
  v_old_id      UUID;
  v_school_id   TEXT;
  v_user_id     UUID;
  v_id_exists   BOOLEAN;
BEGIN
  IF p_password IS NULL OR LENGTH(p_password) < 6 THEN
    RETURN jsonb_build_object('status', 'weak_password');
  END IF;

  v_check := public._check_teacher_activation(v_email, p_code);
  IF v_check->>'status' <> 'ok' THEN
    RETURN v_check - 'profile_id' - 'school_id';
  END IF;

  v_old_id    := (v_check->>'profile_id')::UUID;
  v_school_id := v_check->>'school_id';

  SELECT id INTO v_user_id FROM auth.users WHERE LOWER(TRIM(email)) = v_email LIMIT 1;

  IF v_user_id IS NOT NULL THEN
    -- Existing auth account (re-activation or password reset)
    UPDATE auth.users
       SET encrypted_password         = extensions.crypt(p_password, extensions.gen_salt('bf')),
           email_confirmed_at         = COALESCE(email_confirmed_at, NOW()),
           raw_app_meta_data          = COALESCE(raw_app_meta_data, '{}'::jsonb)
                                        || jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                                                              'role', 'teacher', 'school_id', v_school_id),
           raw_user_meta_data         = COALESCE(raw_user_meta_data, '{}'::jsonb)
                                        || jsonb_build_object('role', 'teacher', 'school_id', v_school_id),
           confirmation_token         = COALESCE(confirmation_token, ''),
           recovery_token             = COALESCE(recovery_token, ''),
           email_change_token_new     = COALESCE(email_change_token_new, ''),
           email_change_token_current = COALESCE(email_change_token_current, ''),
           email_change               = COALESCE(email_change, ''),
           reauthentication_token     = COALESCE(reauthentication_token, ''),
           phone_change               = COALESCE(phone_change, ''),
           phone_change_token         = COALESCE(phone_change_token, ''),
           updated_at                 = NOW()
     WHERE id = v_user_id;
  ELSE
    v_user_id := gen_random_uuid();
    INSERT INTO auth.users (
      instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, recovery_token, email_change_token_new, email_change_token_current,
      email_change, reauthentication_token, phone_change, phone_change_token
    ) VALUES (
      '00000000-0000-0000-0000-000000000000', v_user_id, 'authenticated', 'authenticated',
      v_email, extensions.crypt(p_password, extensions.gen_salt('bf')), NOW(),
      jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                         'role', 'teacher', 'school_id', v_school_id),
      jsonb_build_object('role', 'teacher', 'school_id', v_school_id),
      NOW(), NOW(),
      '', '', '', '', '', '', '', ''
    );
  END IF;

  -- Make sure an email identity exists (required for password sign-in)
  IF NOT EXISTS (SELECT 1 FROM auth.identities WHERE user_id = v_user_id AND provider = 'email') THEN
    INSERT INTO auth.identities (
      id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at
    ) VALUES (
      gen_random_uuid(), v_user_id::TEXT, v_user_id,
      jsonb_build_object('sub', v_user_id::TEXT, 'email', v_email, 'email_verified', TRUE),
      'email', NOW(), NOW(), NOW()
    );
  END IF;

  -- Link the school profile to the auth account
  IF v_old_id = v_user_id THEN
    UPDATE public.report_profiles
       SET is_claimed = TRUE, email = v_email
     WHERE id = v_user_id;
  ELSE
    SELECT EXISTS (SELECT 1 FROM public.report_profiles WHERE id = v_user_id) INTO v_id_exists;

    IF v_id_exists THEN
      UPDATE public.report_profiles
         SET email = v_email, is_claimed = TRUE, school_id = v_school_id, role = 'teacher'
       WHERE id = v_user_id;

      UPDATE public.report_teacher_assignments
         SET teacher_id = v_user_id
       WHERE teacher_id = v_old_id;

      DELETE FROM public.report_profiles WHERE id = v_old_id;
    ELSE
      -- Cascades to assignments via ON UPDATE CASCADE
      UPDATE public.report_profiles
         SET id = v_user_id, is_claimed = TRUE, email = v_email
       WHERE id = v_old_id;
    END IF;
  END IF;

  UPDATE public.report_teacher_activation_codes
     SET used_at = NOW(), email_only_until = NULL
   WHERE email = v_email;

  INSERT INTO public.report_teacher_activation_events (email, school_id, event, actor_id, details)
  VALUES (v_email, v_school_id,
          CASE WHEN v_check->>'purpose' = 'reset' THEN 'password_reset_by_code' ELSE 'teacher_activated' END,
          v_user_id, jsonb_build_object('mode', v_check->>'mode'));

  RETURN jsonb_build_object(
    'status', 'ok',
    'user_id', v_user_id,
    'purpose', v_check->>'purpose',
    'full_name', v_check->>'full_name',
    'staff_id', v_check->>'staff_id',
    'school_id', v_school_id,
    'school_name', v_check->>'school_name'
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.activate_teacher_account_v2(TEXT, TEXT, TEXT) TO anon, authenticated;

-- ── 7. Legacy RPCs (old app versions): email-only, grace period only ────────
CREATE OR REPLACE FUNCTION public.verify_unclaimed_teacher(teacher_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_check JSONB;
BEGIN
  v_check := public._check_teacher_activation(teacher_email, NULL);
  IF v_check->>'status' <> 'ok' THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'id', v_check->>'profile_id',
    'full_name', v_check->>'full_name',
    'staff_id', v_check->>'staff_id',
    'school_id', v_check->>'school_id',
    'email', v_check->>'email',
    'is_claimed', FALSE
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.activate_teacher_account(teacher_email TEXT, teacher_password TEXT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_result JSONB;
BEGIN
  v_result := public.activate_teacher_account_v2(teacher_email, NULL, teacher_password);
  IF v_result->>'status' = 'ok' THEN
    RETURN (v_result->>'user_id')::UUID;
  END IF;
  RAISE EXCEPTION 'Teacher activation now needs the activation code from your head teacher. Please refresh the app and use the link in your invite message.';
END;
$$;

GRANT EXECUTE ON FUNCTION public.verify_unclaimed_teacher(TEXT)       TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_teacher_account(TEXT, TEXT) TO anon, authenticated;

-- ── 8. Grace period for teachers invited before codes existed ───────────────
-- Gives every currently pending teacher a placeholder record (unknown code) and
-- allows email-only activation for the next 7 days. Head teachers can "Resend invite"
-- at any time to issue a real code (which ends the grace window for that teacher).
INSERT INTO public.report_teacher_activation_codes
  (email, school_id, code_hash, purpose, expires_at, email_only_until, created_at)
SELECT DISTINCT ON (LOWER(TRIM(p.email)))
  LOWER(TRIM(p.email)),
  p.school_id,
  extensions.crypt(gen_random_uuid()::TEXT, extensions.gen_salt('bf')),
  'activation',
  NOW() + INTERVAL '14 days',
  NOW() + INTERVAL '7 days',
  NOW()
FROM public.report_profiles p
WHERE p.role = 'teacher'
  AND COALESCE(p.is_claimed, FALSE) = FALSE
  AND p.email IS NOT NULL
  AND TRIM(p.email) <> ''
ORDER BY LOWER(TRIM(p.email)), p.created_at DESC NULLS LAST
ON CONFLICT (email) DO NOTHING;

-- ── 9. Repair accounts created by the old activation RPC ────────────────────
-- NULL token columns make Supabase Auth fail with "Database error querying schema".
DO $$
BEGIN
  UPDATE auth.users
     SET confirmation_token         = COALESCE(confirmation_token, ''),
         recovery_token             = COALESCE(recovery_token, ''),
         email_change_token_new     = COALESCE(email_change_token_new, ''),
         email_change_token_current = COALESCE(email_change_token_current, ''),
         email_change               = COALESCE(email_change, ''),
         reauthentication_token     = COALESCE(reauthentication_token, ''),
         phone_change               = COALESCE(phone_change, ''),
         phone_change_token         = COALESCE(phone_change_token, '')
   WHERE confirmation_token IS NULL
      OR recovery_token IS NULL
      OR email_change_token_new IS NULL
      OR email_change_token_current IS NULL
      OR email_change IS NULL
      OR reauthentication_token IS NULL
      OR phone_change IS NULL
      OR phone_change_token IS NULL;
EXCEPTION WHEN undefined_column THEN
  RAISE NOTICE 'Skipped auth.users token repair (older Auth schema): %', SQLERRM;
END;
$$;

NOTIFY pgrst, 'reload schema';
