-- ============================================================================
-- Migration: 20261213_immediate_billing_lockdown.sql
-- Date: 2026-12-13
-- Description:
--   Makes school payment lockdown take effect IMMEDIATELY as soon as a billing
--   cycle / term bill is initiated (or when a school is Suspended/Expired),
--   rather than waiting for billing_deadline to pass.
--   Also fixes:
--     1. Empty-string ('') p_academic_year / p_term parameters falling into NO_BILL
--     2. Active unpaid billing cycle bills being bypassed by switching term dropdown
--     3. Missing report_cards_locked key in JSON response
--     4. Re-running start_term_billing_cycle preserves already-PAID bills and
--        reactives cancelled cycles cleanly.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.start_term_billing_cycle(
  p_academic_year TEXT,
  p_term TEXT,
  p_billing_deadline TIMESTAMPTZ,
  p_started_by TEXT DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_caller_role TEXT;
  v_cycle_id UUID;
  v_school RECORD;
  v_cat_rate NUMERIC(10, 2);
  v_rate NUMERIC(10, 2);
  v_learner_cnt INTEGER;
  v_amount_due NUMERIC(12, 2);
  v_free_eval JSONB;
  v_is_free BOOLEAN;
  v_status TEXT;
  v_created_count INTEGER := 0;
  v_exempt_count INTEGER := 0;
  v_ref_credits JSONB;
  v_can_claim_ref BOOLEAN := FALSE;
  v_claim_res JSONB;
BEGIN
  IF v_caller_id IS NOT NULL THEN
    SELECT role INTO v_caller_role
    FROM public.report_profiles
    WHERE id = v_caller_id;

    IF v_caller_role IS NULL OR LOWER(v_caller_role) NOT IN ('super_admin', 'platform_admin', 'developer') THEN
      RAISE EXCEPTION 'Access Denied: Only Labour Edu platform administrators can initiate a term billing cycle.';
    END IF;
  END IF;

  INSERT INTO public.billing_cycles (
    academic_year, term, billing_deadline, started_by, status
  ) VALUES (
    TRIM(p_academic_year), TRIM(p_term), p_billing_deadline, COALESCE(p_started_by, v_caller_id::text, 'Labour Admin'), 'ACTIVE'
  )
  ON CONFLICT (academic_year, term)
  DO UPDATE SET
    billing_deadline = EXCLUDED.billing_deadline,
    started_by = EXCLUDED.started_by,
    status = 'ACTIVE'
  RETURNING id INTO v_cycle_id;

  FOR v_school IN SELECT * FROM public.report_schools LOOP
    v_free_eval := public.evaluate_free_term_eligibility(v_school.id, TRIM(p_academic_year), TRIM(p_term));
    v_is_free := COALESCE((v_free_eval->>'eligible')::boolean, false);

    SELECT COUNT(*) INTO v_learner_cnt
    FROM public.report_learners
    WHERE school_id = v_school.id
      AND LOWER(COALESCE(status, 'active')) NOT IN ('alumni', 'graduated', 'transferred', 'inactive');

    SELECT amount_per_learner INTO v_cat_rate
    FROM public.platform_subscription_pricing
    WHERE LOWER(school_category) = LOWER(COALESCE(v_school.school_category, v_school.school_type, 'GES'))
    LIMIT 1;

    v_rate := COALESCE(v_school.per_learner_rate_override, v_cat_rate, 5.00);

    IF v_is_free THEN
      v_amount_due := 0.00;
      v_status := 'FIRST_TERM_FREE';
      v_exempt_count := v_exempt_count + 1;
    ELSIF v_school.subscription_exempt_until IS NOT NULL AND v_school.subscription_exempt_until >= NOW() THEN
      v_amount_due := 0.00;
      v_status := 'EXEMPT';
      v_exempt_count := v_exempt_count + 1;
    ELSE
      v_ref_credits := public.get_school_referral_credits(v_school.id);
      v_can_claim_ref := COALESCE((v_ref_credits->>'can_claim_free_term')::boolean, false);

      IF v_can_claim_ref THEN
        v_claim_res := public.claim_referral_free_term(v_school.id, TRIM(p_academic_year), TRIM(p_term), 'Billing Cycle Auto-Reward');
        v_amount_due := 0.00;
        v_status := 'REFERRAL_FREE_TERM';
        v_exempt_count := v_exempt_count + 1;
      ELSE
        v_amount_due := v_learner_cnt * v_rate;
        v_status := 'AWAITING_APPROVAL';
        v_created_count := v_created_count + 1;
      END IF;
    END IF;

    INSERT INTO public.school_term_bills (
      billing_cycle_id, school_id, academic_year, term,
      active_learner_count, rate_per_learner, amount_due,
      amount_paid, outstanding_amount, status, approval_status
    ) VALUES (
      v_cycle_id, v_school.id, TRIM(p_academic_year), TRIM(p_term),
      v_learner_cnt, v_rate, v_amount_due,
      0.00, v_amount_due, v_status,
      CASE
        WHEN v_status IN ('FIRST_TERM_FREE', 'EXEMPT', 'REFERRAL_FREE_TERM') THEN 'APPROVED'
        ELSE 'PENDING'
      END
    )
    ON CONFLICT (school_id, academic_year, term)
    DO UPDATE SET
      billing_cycle_id = EXCLUDED.billing_cycle_id,
      active_learner_count = EXCLUDED.active_learner_count,
      rate_per_learner = EXCLUDED.rate_per_learner,
      amount_due = CASE WHEN public.school_term_bills.status = 'PAID' THEN public.school_term_bills.amount_due ELSE EXCLUDED.amount_due END,
      outstanding_amount = CASE WHEN public.school_term_bills.status = 'PAID' THEN 0.00 ELSE EXCLUDED.outstanding_amount END,
      status = CASE WHEN public.school_term_bills.status = 'PAID' THEN 'PAID' ELSE EXCLUDED.status END,
      approval_status = CASE WHEN public.school_term_bills.status = 'PAID' THEN 'APPROVED' ELSE EXCLUDED.approval_status END;
  END LOOP;

  RETURN json_build_object(
    'success', true,
    'billing_cycle_id', v_cycle_id,
    'bills_created', v_created_count,
    'free_schools_exempt', v_exempt_count
  )::jsonb;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

GRANT EXECUTE ON FUNCTION public.start_term_billing_cycle(TEXT, TEXT, TIMESTAMPTZ, TEXT) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.get_school_subscription_status(
  p_school_id     TEXT DEFAULT NULL,
  p_academic_year TEXT DEFAULT NULL,
  p_term          TEXT DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
  v_caller_id      UUID := auth.uid();
  v_caller_school  TEXT;
  v_target_school  TEXT;
  v_caller_role    TEXT;
  v_school         RECORD;
  v_cycle          RECORD;
  v_bill           RECORD;
  v_active_bill    RECORD;
  v_year           TEXT;
  v_term           TEXT;
  v_resolution_src TEXT;
  v_free_eval      JSONB;
  v_is_free        BOOLEAN := FALSE;
  v_is_onboarding  BOOLEAN := FALSE;
  v_is_unlocked    BOOLEAN := FALSE;
  v_status         TEXT    := 'NO_BILLING_CYCLE';
  v_deadline       TIMESTAMPTZ;
  v_reports_locked BOOLEAN := FALSE;
  v_lock_reason    TEXT    := NULL;
  v_learner_cnt    INTEGER := 0;
  v_rate           NUMERIC(10,2) := 5.00;
  v_amount_due     NUMERIC(12,2) := 0.00;
  v_wallet_bal     NUMERIC(12,2) := 0.00;
  v_ref_credits    JSONB;
BEGIN
  IF v_caller_id IS NOT NULL THEN
    SELECT COALESCE(school_id, ''), LOWER(COALESCE(role, ''))
    INTO v_caller_school, v_caller_role
    FROM public.report_profiles
    WHERE id = v_caller_id;

    IF p_school_id IS NOT NULL
       AND v_caller_school IS NOT NULL
       AND p_school_id != v_caller_school
       AND v_caller_role NOT IN (
             'super_admin','admin','administrator','platform_admin',
             'platform_developer','developer','headteacher'
           )
    THEN
      RAISE EXCEPTION 'Access Denied: You cannot view subscription status for another school.';
    END IF;

    v_target_school := COALESCE(p_school_id, v_caller_school);
  ELSE
    v_target_school := p_school_id;
  END IF;

  SELECT * INTO v_school FROM public.report_schools WHERE id = v_target_school;
  IF v_school.id IS NULL THEN
    RETURN json_build_object(
      'is_unlocked', false,
      'reports_locked', true,
      'report_cards_locked', true,
      'lock_reason', 'School not found'
    )::jsonb;
  END IF;

  v_wallet_bal := COALESCE(v_school.wallet_balance, 0.00);

  -- Resolve Term (treat empty string '' as NULL so callers don't fall into NO_BILL)
  IF NULLIF(TRIM(p_academic_year), '') IS NOT NULL AND NULLIF(TRIM(p_term), '') IS NOT NULL THEN
    v_year           := TRIM(p_academic_year);
    v_term           := TRIM(p_term);
    v_resolution_src := 'EXPLICIT_REQUEST';

    SELECT * INTO v_cycle
    FROM public.billing_cycles
    WHERE LOWER(status) = 'active'
      AND LOWER(TRIM(academic_year)) = LOWER(v_year)
      AND LOWER(TRIM(term))          = LOWER(v_term)
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_cycle.id IS NOT NULL THEN
      v_deadline := v_cycle.billing_deadline;
    END IF;
  ELSE
    SELECT resolved_year, resolved_term, resolution_source
    INTO v_year, v_term, v_resolution_src
    FROM public.resolve_school_running_term(v_target_school)
    LIMIT 1;

    SELECT * INTO v_cycle
    FROM public.billing_cycles
    WHERE LOWER(status) = 'active'
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_cycle.id IS NOT NULL THEN
      v_deadline := v_cycle.billing_deadline;
    END IF;
  END IF;

  -- Requested term bill lookup
  SELECT * INTO v_bill
  FROM public.school_term_bills
  WHERE school_id = v_target_school
    AND LOWER(TRIM(academic_year)) = LOWER(TRIM(v_year))
    AND LOWER(TRIM(term))          = LOWER(TRIM(v_term))
  LIMIT 1;

  -- Also check whether any active billing cycle has an unpaid bill for this school
  -- so switching term/year dropdowns cannot bypass an active payment lockdown
  IF v_bill.id IS NULL THEN
    SELECT stb.* INTO v_active_bill
    FROM public.school_term_bills stb
    JOIN public.billing_cycles bc ON bc.id = stb.billing_cycle_id
    WHERE stb.school_id = v_target_school
      AND LOWER(bc.status) = 'active'
      AND COALESCE(stb.status, 'AWAITING_APPROVAL') NOT IN ('PAID', 'FIRST_TERM_FREE', 'EXEMPT', 'REFERRAL_FREE_TERM')
    ORDER BY stb.created_at DESC
    LIMIT 1;

    IF v_active_bill.id IS NOT NULL THEN
      v_bill := v_active_bill;
      v_year := v_active_bill.academic_year;
      v_term := v_active_bill.term;
      v_resolution_src := 'ACTIVE_UNPAID_BILL';
    END IF;
  END IF;

  -- Free-term Evaluation (for the resolved/billed term)
  v_free_eval     := public.evaluate_free_term_eligibility(v_target_school, v_year, v_term);
  v_is_free       := COALESCE((v_free_eval->>'eligible')::boolean, false);
  v_is_onboarding := COALESCE((v_free_eval->>'is_onboarding_term')::boolean, false);

  v_ref_credits := public.get_school_referral_credits(v_target_school);

  -- ── Immediate Entitlement & Lockdown Decision ─────────────────────────────
  IF v_school.subscription_exempt_until IS NOT NULL
     AND v_school.subscription_exempt_until >= NOW()
  THEN
    v_is_unlocked    := TRUE;
    v_status         := 'EXEMPT';
    v_reports_locked := FALSE;

  ELSIF LOWER(COALESCE(v_school.subscription_status, '')) IN ('suspended', 'expired') THEN
    v_is_unlocked    := FALSE;
    v_status         := UPPER(v_school.subscription_status);
    v_reports_locked := TRUE;
    v_lock_reason    := format('School subscription is currently %s. Please settle your term subscription or contact support to restore report card access.', v_school.subscription_status);

  ELSIF v_is_free THEN
    v_is_unlocked    := TRUE;
    v_status         := 'FIRST_TERM_FREE';
    v_reports_locked := FALSE;

  ELSIF v_bill.id IS NOT NULL AND v_bill.status = 'REFERRAL_FREE_TERM' THEN
    v_is_unlocked    := TRUE;
    v_status         := 'REFERRAL_FREE_TERM';
    v_reports_locked := FALSE;
    v_lock_reason    := NULL;

  ELSIF v_bill.id IS NOT NULL THEN
    v_status      := COALESCE(v_bill.status, 'AWAITING_APPROVAL');
    v_learner_cnt := COALESCE(v_bill.active_learner_count, 0);
    v_rate        := COALESCE(v_bill.rate_per_learner, 5.00);
    v_amount_due  := COALESCE(v_bill.amount_due, 0.00);

    IF v_bill.status IN ('PAID', 'FIRST_TERM_FREE', 'EXEMPT', 'REFERRAL_FREE_TERM') THEN
      v_is_unlocked    := TRUE;
      v_reports_locked := FALSE;
    ELSE
      -- Immediate Lockdown: any unpaid active term bill locks report cards immediately
      v_is_unlocked    := FALSE;
      v_reports_locked := TRUE;
      v_lock_reason    := format(
        'Term Subscription Payment Request for %s (%s) is active and unpaid. Please approve payment, top up your school wallet, or claim a referral reward to unlock report cards.',
        v_term, v_year
      );
    END IF;

  ELSE
    v_is_unlocked    := TRUE;
    v_status         := 'NO_BILL';
    v_reports_locked := FALSE;
  END IF;

  RETURN json_build_object(
    'is_unlocked',              v_is_unlocked,
    'billing_status',           v_status,
    'reports_locked',           v_reports_locked,
    'report_cards_locked',      v_reports_locked,
    'lock_reason',              v_lock_reason,

    'can_view_data',            true,
    'can_enter_results',        true,
    'can_edit_results',         true,
    'can_generate_reports',     NOT v_reports_locked,
    'can_download_reports',     NOT v_reports_locked,
    'can_print_reports',        NOT v_reports_locked,
    'can_export_reports',       NOT v_reports_locked,

    'wallet_balance',           v_wallet_bal,
    'bill_id',                  v_bill.id,
    'amount_due',               CASE
                                  WHEN v_status = 'REFERRAL_FREE_TERM' THEN 0.00
                                  ELSE COALESCE(v_bill.amount_due, v_amount_due)
                                END,
    'amount_paid',              COALESCE(v_bill.amount_paid, 0.00),
    'outstanding_amount',       CASE
                                  WHEN v_is_unlocked AND v_status IN ('PAID', 'REFERRAL_FREE_TERM', 'FIRST_TERM_FREE', 'EXEMPT') THEN 0.00
                                  ELSE COALESCE(v_bill.outstanding_amount, v_amount_due)
                                END,
    'approval_status',          COALESCE(v_bill.approval_status, 'PENDING'),
    'billing_deadline',         v_deadline,

    'academic_year',            v_year,
    'term',                     v_term,
    'resolution_source',        v_resolution_src,
    'active_learner_count',     COALESCE(v_bill.active_learner_count, v_learner_cnt),
    'rate_per_learner',         COALESCE(v_bill.rate_per_learner, v_rate),

    'is_first_term_free',       v_is_free,
    'is_first_term_free_active', v_is_free,
    'is_onboarding_term',       v_is_onboarding,
    'free_term_reason',         v_free_eval->>'reason',
    'onboarding_year',          v_free_eval->>'onboarding_year',
    'onboarding_term',          v_free_eval->>'onboarding_term',
    'max_free_until_date',      v_free_eval->>'max_free_until_date',

    'referral_credits',         v_ref_credits,
    'is_referral_free_term',    (v_status = 'REFERRAL_FREE_TERM')
  )::jsonb;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

GRANT EXECUTE ON FUNCTION public.get_school_subscription_status(TEXT, TEXT, TEXT) TO authenticated, service_role;
