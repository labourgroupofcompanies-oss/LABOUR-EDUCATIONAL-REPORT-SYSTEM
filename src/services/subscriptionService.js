import { supabase } from '../lib/supabase';
import db from '../lib/db';
import learnerRepository from '../repositories/learnerRepository';

export const GLOBAL_WALLET_RESET_TIMESTAMP = '2026-08-25T21:40:00.000Z';

export function getEffectiveResetTimestamp(schoolId = null) {
  try {
    const schoolReset = schoolId ? localStorage.getItem('wallet_reset_at_' + schoolId) : null;
    const globalReset = localStorage.getItem('platform_global_wallet_reset_at');
    if (schoolReset && globalReset) {
      return new Date(schoolReset) > new Date(globalReset) ? schoolReset : globalReset;
    }
    return schoolReset || globalReset || GLOBAL_WALLET_RESET_TIMESTAMP;
  } catch (_) {
    return GLOBAL_WALLET_RESET_TIMESTAMP;
  }
}

const PAID_OR_EXEMPT_BILL_STATUSES = new Set([
  'PAID',
  'FIRST_TERM_FREE',
  'EXEMPT',
  'REFERRAL_FREE_TERM',
]);

const UNPAID_LOCK_BILL_STATUSES = new Set([
  'AWAITING_APPROVAL',
  'INSUFFICIENT_FUNDS',
  'PENDING',
  'EXPIRED',
  'SUSPENDED',
  'UNPAID',
]);

function normalizePeriodParam(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getCachedSubscriptionLockState(schoolId) {
  if (!schoolId) return null;
  try {
    const raw = localStorage.getItem(`school_sub_lock_${schoolId}`);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function setCachedSubscriptionLockState(schoolId, statusPayload) {
  if (!schoolId || !statusPayload) return;
  try {
    localStorage.setItem(`school_sub_lock_${schoolId}`, JSON.stringify({
      is_unlocked: Boolean(statusPayload.is_unlocked),
      reports_locked: Boolean(statusPayload.reports_locked),
      report_cards_locked: Boolean(statusPayload.report_cards_locked),
      billing_status: statusPayload.billing_status || 'NO_BILL',
      lock_reason: statusPayload.lock_reason || null,
      bill_id: statusPayload.bill_id || null,
      required_amount: Number(statusPayload.required_amount || 0),
      amount_due: Number(statusPayload.amount_due || 0),
      outstanding_amount: Number(statusPayload.outstanding_amount || 0),
      wallet_balance: Number(statusPayload.wallet_balance || 0),
      academic_year: statusPayload.academic_year || null,
      term: statusPayload.term || null,
      cached_at: new Date().toISOString(),
    }));
  } catch (_) {}
}

/**
 * Enterprise Service Layer for School Wallet, Subscription & Term Billing System
 */
const subscriptionService = {
  async getSubscriptionStatus(schoolId, academicYear = null, term = null) {
    return await this.getSchoolSubscriptionStatus(schoolId, academicYear, term);
  },

  /**
   * Resolves the authoritative per-learner rate for a school.
   * Priority:
   * 1. School-specific rate override (per_learner_rate_override) if set and valid.
   * 2. Category base pricing from platform_subscription_pricing (GES / Private / International).
   * 3. Fallback category defaults (International: 15.00, Private/GES: 5.00).
   */
  async getEffectiveRateForSchool(schoolOrSchoolId) {
    try {
      let school = typeof schoolOrSchoolId === 'object' ? schoolOrSchoolId : null;
      const schoolId = typeof schoolOrSchoolId === 'string' ? schoolOrSchoolId : school?.id;

      // 1. Fetch latest school record if not fully provided
      if (!school && schoolId) {
        if (navigator.onLine) {
          try {
            const { data } = await supabase
              .from('report_schools')
              .select('id, school_category, school_type, per_learner_rate_override')
              .eq('id', schoolId)
              .maybeSingle();
            if (data) school = data;
          } catch (_) {}
        }
        if (!school) {
          school = await db.schools.get(schoolId).catch(() => null);
        }
      }

      // 2. Check for explicit school override
      const overrideVal = school?.per_learner_rate_override ?? school?.perLearnerRateOverride;
      if (overrideVal !== null && overrideVal !== undefined && overrideVal !== '' && !isNaN(Number(overrideVal))) {
        return Number(overrideVal);
      }

      // 3. Resolve category
      const category = (school?.school_category || school?.school_type || school?.schoolType || 'Private').trim();

      // 4. Resolve category pricing from platform_subscription_pricing
      const pricingList = await this.getSubscriptionPricing().catch(() => []);
      const matchedPricing = (pricingList || []).find(
        p => (p.school_category || '').toLowerCase() === category.toLowerCase()
      );

      if (matchedPricing && matchedPricing.amount_per_learner !== undefined && !isNaN(Number(matchedPricing.amount_per_learner))) {
        return Number(matchedPricing.amount_per_learner);
      }

      // 5. Hardcoded baseline fallbacks
      if (category.toLowerCase().includes('international')) {
        return 15.00;
      }
      return 5.00;
    } catch (err) {
      console.warn('[subscriptionService] Error resolving effective rate for school:', err);
      return 5.00;
    }
  },

  /**
   * Get dynamic subscription & report entitlement status for a school.
   * The server-side RPC (get_school_subscription_status) is the single
   * authoritative source of truth for billing_status / is_unlocked /
   * reports_locked. We only enrich the response with the local learner
   * count so the UI shows an up-to-date figure without an extra round-trip.
   */
  async getSchoolSubscriptionStatus(schoolId, academicYear = null, term = null) {
    if (!schoolId) return null;
    const cleanYear = normalizePeriodParam(academicYear);
    const cleanTerm = normalizePeriodParam(term);
    try {
      // Local learner count from Dexie IndexedDB (fast, offline-capable)
      const activeLearnerCnt = await learnerRepository.getActiveLearnerCount(schoolId).catch(() => 0);

      const { data, error } = await supabase.rpc('get_school_subscription_status', {
        p_school_id:     schoolId,
        p_academic_year: cleanYear,
        p_term:          cleanTerm,
      });

      if (error || !data) {
        console.warn('[subscriptionService] RPC get_school_subscription_status notice:', error);
        return this.getFallbackSubscriptionStatus(schoolId, cleanYear, cleanTerm);
      }

      // Reconcile learner count: prefer local if newer
      const serverLearnerCount  = Number(data.active_learner_count || data.learner_count || 0);
      const effectiveLearnerCount = activeLearnerCnt > 0 ? activeLearnerCnt : serverLearnerCount;

      let walletBal = Number(data.wallet_balance ?? 0);
      let isUnlocked = Boolean(data.is_unlocked);
      let reportsLocked = Boolean(data.reports_locked ?? data.report_cards_locked);
      let billingStatus = String(data.billing_status || 'UNKNOWN').toUpperCase();
      let lockReason = data.lock_reason || null;
      let billId = data.bill_id || null;
      let resolvedYear = data.academic_year || cleanYear;
      let resolvedTerm = data.term || cleanTerm;
      let billAmountDue = data.amount_due ?? null;
      const isFirstTermFree = Boolean(data.is_first_term_free);

      // Dynamically resolve authoritative rate (override vs category pricing)
      const effectiveRate = await this.getEffectiveRateForSchool(schoolId);
      const finalRate = effectiveRate;

      // Check if school has a local or platform-wide reset timestamp
      const resetAt = getEffectiveResetTimestamp(schoolId);

      // Fetch authoritative school row, active billing cycles/bills, and wallet balance directly when online
      let schoolDb = null;
      if (navigator.onLine) {
        try {
          const [schoolRes, activeCyclesRes, schoolBillsRes] = await Promise.all([
            supabase
              .from('report_schools')
              .select('wallet_balance, is_first_term_free, first_term_free_terminated, subscription_exempt_until, subscription_status')
              .eq('id', schoolId)
              .maybeSingle(),
            supabase
              .from('billing_cycles')
              .select('id, academic_year, term, status, billing_deadline')
              .ilike('status', 'active'),
            supabase
              .from('school_term_bills')
              .select('id, billing_cycle_id, academic_year, term, status, approval_status, amount_due, outstanding_amount, active_learner_count, rate_per_learner')
              .eq('school_id', schoolId)
              .order('created_at', { ascending: false }),
          ]);

          schoolDb = schoolRes?.data || null;
          if (schoolDb && schoolDb.wallet_balance !== undefined && schoolDb.wallet_balance !== null) {
            walletBal = resetAt ? 0 : Number(schoolDb.wallet_balance);
          }

          const isExempt = Boolean(
            schoolDb?.subscription_exempt_until &&
            new Date(schoolDb.subscription_exempt_until) >= new Date()
          ) || billingStatus === 'EXEMPT';

          const isSuspendedOrExpired = ['suspended', 'expired'].includes(
            String(schoolDb?.subscription_status || '').toLowerCase()
          );

          const activeCycleIds = new Set((activeCyclesRes?.data || []).map(c => c.id));
          const allBills = schoolBillsRes?.data || [];

          // Find matching unpaid bill for requested term OR any active billing cycle
          const matchingUnpaidBill = allBills.find(b => {
            const st = String(b.status || 'AWAITING_APPROVAL').toUpperCase();
            if (PAID_OR_EXEMPT_BILL_STATUSES.has(st)) return false;
            const matchesPeriod = resolvedYear && resolvedTerm &&
              String(b.academic_year || '').trim().toLowerCase() === String(resolvedYear).trim().toLowerCase() &&
              String(b.term || '').trim().toLowerCase() === String(resolvedTerm).trim().toLowerCase();
            const inActiveCycle = activeCycleIds.has(b.billing_cycle_id);
            return matchesPeriod || inActiveCycle;
          });

          const isReferralFree = billingStatus === 'REFERRAL_FREE_TERM' || Boolean(data.is_referral_free_term);
          const isFreeFirstTermActive = billingStatus === 'FIRST_TERM_FREE' && !Boolean(schoolDb?.first_term_free_terminated);

          if (isExempt) {
            isUnlocked = true;
            reportsLocked = false;
            billingStatus = 'EXEMPT';
            lockReason = null;
          } else if (isSuspendedOrExpired) {
            isUnlocked = false;
            reportsLocked = true;
            billingStatus = String(schoolDb.subscription_status).toUpperCase();
            lockReason = `School subscription is currently ${schoolDb.subscription_status}. Please settle your term subscription or contact support to unlock report cards.`;
          } else if (matchingUnpaidBill) {
            // Immediate lockdown whenever an active term bill is unpaid (ignore future billing_deadline grace delay)
            isUnlocked = false;
            reportsLocked = true;
            billingStatus = String(matchingUnpaidBill.status || 'AWAITING_APPROVAL').toUpperCase();
            billId = matchingUnpaidBill.id;
            resolvedYear = matchingUnpaidBill.academic_year || resolvedYear;
            resolvedTerm = matchingUnpaidBill.term || resolvedTerm;
            if (matchingUnpaidBill.amount_due !== undefined && matchingUnpaidBill.amount_due !== null) {
              billAmountDue = Number(matchingUnpaidBill.amount_due);
            }
            lockReason = `Term Subscription Payment Request for ${resolvedTerm || 'current term'} (${resolvedYear || ''}) is active and unpaid. Please approve payment or top up your school wallet to unlock report cards.`;
          } else if (isReferralFree || isFreeFirstTermActive) {
            isUnlocked = true;
            reportsLocked = false;
          } else if (UNPAID_LOCK_BILL_STATUSES.has(billingStatus)) {
            isUnlocked = false;
            reportsLocked = true;
            lockReason = lockReason || `Term subscription (${billingStatus}) is unpaid. Please settle your term bill to unlock report cards.`;
          }

          // Authoritative Reconciled Balance from Sum(Credits) - Sum(Debits)
          const { data: rawSchoolTxs } = await supabase
            .from('wallet_transactions')
            .select('amount, transaction_type, created_at, reference, description')
            .eq('school_id', String(schoolId).trim());

          const { data: rewardedRefs } = await supabase
            .from('report_referrals')
            .select('id')
            .eq('referrer_school_id', String(schoolId).trim())
            .eq('status', 'REWARDED');

          const rewardedSuffixes = new Set((rewardedRefs || []).map(r => String(r.id).replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase()));

          const allSchoolTxs = (rawSchoolTxs || []).filter(t => {
            if (resetAt && new Date(t.created_at) <= new Date(resetAt)) return false;
            // If transaction is a referral reward credit, verify underlying referral is REWARDED
            const isRefCredit = (t.reference || '').startsWith('REF-') || (t.description || '').toLowerCase().includes('referral');
            if (isRefCredit && (t.transaction_type || '').toUpperCase() === 'CREDIT') {
              const refSuffix = (t.reference || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase();
              if (!rewardedSuffixes.has(refSuffix)) return false; // Exclude unverified referrals
            }
            return true;
          });

          if (allSchoolTxs.length > 0) {
            // Deduplicate by (reference, transaction_type) to prevent counting accidental duplicate transactions
            const seenRefs = new Set();
            const uniqueTxs = [];
            for (const t of allSchoolTxs) {
              const refKey = t.reference ? `${t.reference}_${t.transaction_type}` : `${t.id || JSON.stringify(t)}`;
              if (t.reference && seenRefs.has(refKey)) continue;
              if (t.reference) seenRefs.add(refKey);
              uniqueTxs.push(t);
            }

            const totalCredits = uniqueTxs
              .filter(t => (t.transaction_type || '').toUpperCase() === 'CREDIT')
              .reduce((sum, t) => sum + Number(t.amount || 0), 0);
            const totalDebits = uniqueTxs
              .filter(t => (t.transaction_type || '').toUpperCase() === 'DEBIT')
              .reduce((sum, t) => sum + Number(t.amount || 0), 0);
            const netBalance = Math.max(0, totalCredits - totalDebits);

            walletBal = netBalance;
            try {
              await supabase
                .from('report_schools')
                .update({ wallet_balance: walletBal })
                .eq('id', schoolId);
            } catch (_) {}
          } else {
            walletBal = 0;
            try {
              await supabase
                .from('report_schools')
                .update({ wallet_balance: 0.00 })
                .eq('id', schoolId);
            } catch (_) {}
          }
        } catch (dbErr) {
          console.warn('[subscriptionService] Direct school wallet_balance fetch notice:', dbErr);
        }
      }

      const finalAmountDue = (isUnlocked || isFirstTermFree)
        ? Number(billAmountDue ?? data.amount_due ?? 0)
        : Math.max(Number(billAmountDue ?? 0), effectiveLearnerCount * finalRate);

      // Keep local Dexie cache synchronized for instant reactivity across all views
      try {
        const localSchool = await db.schools.get(schoolId).catch(() => null);
        if (localSchool) {
          await db.schools.update(schoolId, {
            wallet_balance: walletBal,
            walletBalance: walletBal,
            is_first_term_free: Boolean(data.is_first_term_free),
            ...(schoolDb ? {
              first_term_free_terminated: Boolean(schoolDb.first_term_free_terminated),
              subscription_exempt_until: schoolDb.subscription_exempt_until || null,
              subscription_status: schoolDb.subscription_status || localSchool.subscription_status,
            } : {})
          });
        }
      } catch (_) {}

      // Referral credit balance and reward status
      const refCredits = await this.getSchoolReferralCreditInfo(schoolId).catch(() => null);
      const isReferralFreeTerm = billingStatus === 'REFERRAL_FREE_TERM' || Boolean(data.is_referral_free_term);
      const effectiveUnlocked = isUnlocked || isReferralFreeTerm;
      const effectiveReportsLocked = isReferralFreeTerm ? false : (reportsLocked || !effectiveUnlocked);

      const resolvedStatus = {
        ...data,
        // Authoritative entitlement decisions (with immediate lockdown enforcement)
        is_unlocked:               effectiveUnlocked,
        reports_locked:            effectiveReportsLocked,
        report_cards_locked:       effectiveReportsLocked,
        can_generate_reports:      !effectiveReportsLocked,
        can_download_reports:      !effectiveReportsLocked,
        can_print_reports:         !effectiveReportsLocked,
        can_export_reports:        !effectiveReportsLocked,
        billing_status:            isReferralFreeTerm ? 'REFERRAL_FREE_TERM' : billingStatus,
        lock_reason:               effectiveReportsLocked ? lockReason : null,
        bill_id:                   billId,
        academic_year:             resolvedYear,
        term:                      resolvedTerm,
        // Enriched / reconciled fields
        wallet_balance:            walletBal,
        wallet_available:          walletBal - Number(data.wallet_reserved || 0),
        learner_count:             effectiveLearnerCount,
        active_learner_count:      effectiveLearnerCount,
        rate_per_learner:          finalRate,
        required_amount:           isReferralFreeTerm ? 0 : finalAmountDue,
        amount_due:                isReferralFreeTerm ? 0 : finalAmountDue,
        outstanding_amount:        effectiveUnlocked ? 0 : Math.max(0, finalAmountDue - walletBal),
        // Free-term metadata
        is_first_term_free:        isFirstTermFree,
        is_first_term_free_active: isFirstTermFree,
        is_onboarding_term:        Boolean(data.is_onboarding_term),
        onboarding_year:           data.onboarding_year     || null,
        onboarding_term_label:     data.onboarding_term     || null,
        free_term_reason:          data.free_term_reason    || null,
        resolution_source:         data.resolution_source   || null,
        referral_credits:          data.referral_credits || refCredits,
        is_referral_free_term:     isReferralFreeTerm,
      };

      setCachedSubscriptionLockState(schoolId, resolvedStatus);
      return resolvedStatus;
    } catch (err) {
      console.error('[subscriptionService] getSchoolSubscriptionStatus exception:', err);
      return this.getFallbackSubscriptionStatus(schoolId, cleanYear, cleanTerm);
    }
  },

  /**
   * Fallback calculator used when the RPC is unavailable (offline / error).
   * Applies the exact same business rules as the server-side RPC:
   *   - Free term ONLY if the requested year+term matches the school's
   *     onboarding year+term AND within the 16-week window.
   *   - Subsequent terms always require payment.
   */
  async getFallbackSubscriptionStatus(schoolId, academicYear = null, term = null) {
    try {
      let school = null;
      if (navigator.onLine) {
        try {
          const { data } = await supabase
            .from('report_schools')
            .select('*')
            .eq('id', schoolId)
            .single();
          if (data) {
            school = data;
            const localObj = await db.schools.get(schoolId).catch(() => null);
            if (localObj) {
              await db.schools.update(schoolId, {
                per_learner_rate_override: data.per_learner_rate_override,
                wallet_balance:            data.wallet_balance,
                initial_academic_year:     data.initial_academic_year,
                initial_term:              data.initial_term,
                first_term_free_terminated: data.first_term_free_terminated,
              }).catch(() => null);
            }
          }
        } catch (_) {}
      }

      if (!school && schoolId) {
        school = await db.schools.get(schoolId).catch(() => null);
      }

      // ── Resolve the term we're evaluating ────────────────────────────────
      // Priority: explicit param > active billing cycle > school profile > default
      let resolvedYear = academicYear;
      let resolvedTerm = term;
      let resolutionSource = 'EXPLICIT_REQUEST';

      if (!resolvedYear || !resolvedTerm) {
        // Try active billing cycle
        try {
          const { data: cycle } = await supabase
            .from('billing_cycles')
            .select('academic_year, term')
            .eq('status', 'ACTIVE')
            .order('created_at', { ascending: false })
            .limit(1)
            .single();
          if (cycle) {
            resolvedYear     = cycle.academic_year;
            resolvedTerm     = cycle.term;
            resolutionSource = 'ACTIVE_BILLING_CYCLE';
          }
        } catch (_) {}
      }

      if (!resolvedYear || !resolvedTerm) {
        // Try active academic calendar
        try {
          const today = new Date().toISOString().split('T')[0];
          const { data: cal } = await supabase
            .from('platform_academic_calendars')
            .select('academic_year, term')
            .eq('is_active', true)
            .lte('start_date', today)
            .gte('end_date', today)
            .order('start_date', { ascending: false })
            .limit(1)
            .single();
          if (cal) {
            resolvedYear     = cal.academic_year;
            resolvedTerm     = cal.term;
            resolutionSource = 'ACTIVE_ACADEMIC_CALENDAR';
          }
        } catch (_) {}
      }

      if (!resolvedYear || !resolvedTerm) {
        resolvedYear     = school?.current_academic_year || school?.currentAcademicYear || '2025/2026';
        resolvedTerm     = school?.current_term || school?.currentTerm || 'Term 1';
        resolutionSource = 'SCHOOL_PROFILE';
      }

      // ── Wallet balance from ledger ────────────────────────────────────────
      let ledgerBalance = null;
      try {
        const resetAt = getEffectiveResetTimestamp(schoolId);
        const { data: rawTxRows } = await supabase
          .from('wallet_transactions')
          .select('balance_after, transaction_type, amount, created_at')
          .eq('school_id', schoolId)
          .order('created_at', { ascending: false })
          .limit(100);

        const txRows = (rawTxRows || []).filter(t => !resetAt || new Date(t.created_at) > new Date(resetAt));

        if (txRows && txRows.length > 0) {
          const latestWithBal = txRows.find(
            t => t.balance_after !== null && t.balance_after !== undefined && !isNaN(Number(t.balance_after))
          );
          if (latestWithBal) {
            ledgerBalance = Number(latestWithBal.balance_after);
          } else {
            const credits = txRows.filter(t => (t.transaction_type || '').toUpperCase() === 'CREDIT').reduce((s, t) => s + Number(t.amount || 0), 0);
            const debits  = txRows.filter(t => (t.transaction_type || '').toUpperCase() === 'DEBIT').reduce((s, t)  => s + Number(t.amount || 0), 0);
            ledgerBalance = Math.max(0, credits - debits);
          }
        } else if (resetAt) {
          ledgerBalance = 0;
        }
      } catch (_) {}

      // Fallback reconciliation if ledgerBalance is still null
      if (ledgerBalance === null) {
        try {
          const history = await this.getSchoolTopUpHistory(schoolId);
          if (history && history.length > 0) {
            let net = 0;
            for (const tx of history) {
              net += tx.isDebit ? -Number(tx.amount || 0) : Number(tx.amount || 0);
            }
            if (net > 0) ledgerBalance = Math.max(0, net);
          }
        } catch (_) {}
      }

      const walletBal = ledgerBalance !== null
        ? ledgerBalance
        : Number(school?.wallet_balance ?? school?.walletBalance ?? 0);

      // ── Term bill lookup for the resolved term ────────────────────────────
      let termBill = null;
      try {
        const { data: billData } = await supabase
          .from('school_term_bills')
          .select('id, status, approval_status, amount_due, active_learner_count, rate_per_learner, billing_cycle_id')
          .eq('school_id', schoolId)
          .eq('academic_year', resolvedYear)
          .eq('term', resolvedTerm)
          .limit(1)
          .single();
        if (billData) termBill = billData;
      } catch (_) {}

      // ── Rate ──────────────────────────────────────────────────────────────
      const walletRes  = Number(school?.wallet_reserved || school?.walletReserved || 0);
      const learnerCnt = await learnerRepository.getActiveLearnerCount(schoolId).catch(() => 0);
      const rate       = await this.getEffectiveRateForSchool(school || schoolId);
      const isPaidBill = termBill && (termBill.status === 'PAID' || termBill.approval_status === 'APPROVED');
      const reqAmount  = isPaidBill ? Number(termBill.amount_due) : (learnerCnt * rate);

      // ── Admin exemption & manual suspension ───────────────────────────────
      const isExempt = Boolean(
        school?.subscription_exempt_until &&
        new Date(school.subscription_exempt_until) >= new Date()
      );
      const isSuspendedOrExpired = ['suspended', 'expired'].includes(
        String(school?.subscription_status || '').toLowerCase()
      );

      // If offline and no remote termBill could be fetched, honour the last known lock state
      if (!termBill && !navigator.onLine) {
        const cachedLock = getCachedSubscriptionLockState(schoolId);
        if (cachedLock && cachedLock.reports_locked && !isExempt) {
          return {
            ...cachedLock,
            can_view_data: true,
            can_enter_results: true,
            can_edit_results: true,
            can_generate_reports: false,
            can_download_reports: false,
            can_print_reports: false,
            can_export_reports: false,
            learner_count: learnerCnt,
            active_learner_count: learnerCnt,
            rate_per_learner: rate,
            is_exempt: false,
          };
        }
      }

      // If requested term had no bill, also check any unpaid bill in an active billing cycle
      if (!termBill && navigator.onLine) {
        try {
          const [{ data: activeCycles }, { data: allBills }] = await Promise.all([
            supabase.from('billing_cycles').select('id').ilike('status', 'active'),
            supabase.from('school_term_bills').select('id, status, approval_status, amount_due, active_learner_count, rate_per_learner, billing_cycle_id, academic_year, term').eq('school_id', schoolId).order('created_at', { ascending: false })
          ]);
          const activeIds = new Set((activeCycles || []).map(c => c.id));
          const unpaidActive = (allBills || []).find(b =>
            activeIds.has(b.billing_cycle_id) &&
            !PAID_OR_EXEMPT_BILL_STATUSES.has(String(b.status || 'AWAITING_APPROVAL').toUpperCase())
          );
          if (unpaidActive) {
            termBill = unpaidActive;
            resolvedYear = unpaidActive.academic_year || resolvedYear;
            resolvedTerm = unpaidActive.term || resolvedTerm;
          }
        } catch (_) {}
      }

      // ── Free-term evaluation — STRICT onboarding term match ───────────────
      const isFirstTermFreeFlag  = school?.is_first_term_free ?? true;
      const freeTermTerminated   = school?.first_term_free_terminated ?? false;
      const onboardingYear       = school?.initial_academic_year || null;
      const onboardingTerm       = school?.initial_term || null;

      // 16-week guard
      const createdAt        = school?.created_at ? new Date(school.created_at) : new Date();
      const maxFreeUntil     = new Date(createdAt.getTime() + 16 * 7 * 24 * 60 * 60 * 1000);
      const withinWindow     = new Date() <= maxFreeUntil;

      // Must be the EXACT onboarding term (case-insensitive, trimmed)
      const isOnboardingTerm = onboardingYear && onboardingTerm
        ? (onboardingYear.trim().toLowerCase() === resolvedYear.trim().toLowerCase() &&
           onboardingTerm.trim().toLowerCase() === resolvedTerm.trim().toLowerCase())
        : true; // no onboarding record yet → grant free term

      const isFirstTermFreeActive =
        isFirstTermFreeFlag &&
        !freeTermTerminated &&
        withinWindow &&
        isOnboardingTerm;

      // ── Final entitlement decision ────────────────────────────────────────
      let isUnlocked = true;
      let reportsLocked = false;
      let billingStatus = 'NO_BILL';
      let lockReason = null;

      // Check referral credits
      const refCredits = await this.getSchoolReferralCreditInfo(schoolId).catch(() => null);

      if (isExempt) {
        isUnlocked = true;
        reportsLocked = false;
        billingStatus = 'EXEMPT';
      } else if (isSuspendedOrExpired) {
        isUnlocked = false;
        reportsLocked = true;
        billingStatus = String(school.subscription_status).toUpperCase();
        lockReason = `School subscription is currently ${school.subscription_status}. Please settle your term subscription or contact support to restore access.`;
      } else if (isFirstTermFreeActive) {
        isUnlocked = true;
        reportsLocked = false;
        billingStatus = 'FIRST_TERM_FREE';
      } else if (termBill && termBill.status === 'REFERRAL_FREE_TERM') {
        isUnlocked = true;
        reportsLocked = false;
        billingStatus = 'REFERRAL_FREE_TERM';
      } else if (termBill) {
        // Admin has explicitly triggered a billing cycle for this term: lock immediately until bill is paid/approved!
        billingStatus = String(termBill.status || 'AWAITING_APPROVAL').toUpperCase();
        const hasPaidTermBill = PAID_OR_EXEMPT_BILL_STATUSES.has(billingStatus);
        if (hasPaidTermBill) {
          isUnlocked = true;
          reportsLocked = false;
        } else {
          isUnlocked = false;
          reportsLocked = true;
          lockReason = `Term subscription for ${resolvedTerm} (${resolvedYear}) is unpaid. Required: GH₵ ${reqAmount.toFixed(2)}, Wallet: GH₵ ${walletBal.toFixed(2)}.`;
        }
      } else {
        // No billing cycle triggered by Admin yet for this term: keep UNLOCKED (no payment prompt)
        isUnlocked = true;
        reportsLocked = false;
        billingStatus = 'NO_BILL';
      }

      const isReferralFreeTerm = billingStatus === 'REFERRAL_FREE_TERM';

      const fallbackPayload = {
        is_unlocked:               isUnlocked,
        billing_status:            billingStatus,
        reports_locked:            reportsLocked,
        report_cards_locked:       reportsLocked,
        can_view_data:             true,
        can_enter_results:         true,
        can_edit_results:          true,
        can_generate_reports:      !reportsLocked,
        can_download_reports:      !reportsLocked,
        can_print_reports:         !reportsLocked,
        can_export_reports:        !reportsLocked,
        wallet_balance:            walletBal,
        wallet_reserved:           walletRes,
        wallet_available:          walletBal - walletRes,
        required_amount:           (termBill && !isReferralFreeTerm) ? reqAmount : 0,
        amount_due:                (termBill && !isReferralFreeTerm) ? reqAmount : 0,
        outstanding_amount:        (reportsLocked && !isReferralFreeTerm) ? Math.max(0, reqAmount - walletBal) : 0,
        learner_count:             learnerCnt,
        active_learner_count:      learnerCnt,
        rate_per_learner:          rate,
        academic_year:             resolvedYear,
        term:                      resolvedTerm,
        resolution_source:         resolutionSource,
        is_exempt:                 isExempt,
        is_first_term_free:        isFirstTermFreeActive,
        is_first_term_free_active: isFirstTermFreeActive,
        is_onboarding_term:        isOnboardingTerm,
        first_term_free_terminated: freeTermTerminated,
        onboarding_year:           onboardingYear,
        onboarding_term_label:     onboardingTerm,
        bill_id:                   termBill?.id || null,
        approval_status:           termBill?.approval_status || 'PENDING',
        lock_reason:               lockReason,
        referral_credits:          refCredits,
        is_referral_free_term:     isReferralFreeTerm,
      };
      setCachedSubscriptionLockState(schoolId, fallbackPayload);
      return fallbackPayload;
    } catch (err) {
      console.error('[subscriptionService] Fallback error:', err);
      const cachedLock = getCachedSubscriptionLockState(schoolId);
      if (cachedLock && cachedLock.reports_locked) {
        return {
          ...cachedLock,
          can_view_data: true,
          can_enter_results: true,
          can_edit_results: true,
          can_generate_reports: false,
          can_download_reports: false,
          can_print_reports: false,
          can_export_reports: false,
        };
      }
      const learnerCnt = await learnerRepository.getActiveLearnerCount(schoolId).catch(() => 0);
      const fallbackRate = await this.getEffectiveRateForSchool(schoolId).catch(() => 5.00);
      return {
        is_unlocked:          true,
        billing_status:       'ACTIVE',
        reports_locked:       false,
        report_cards_locked:  false,
        can_view_data:        true,
        can_enter_results:    true,
        can_edit_results:     true,
        can_generate_reports: true,
        can_download_reports: true,
        can_print_reports:    true,
        can_export_reports:   true,
        wallet_balance:       0,
        wallet_reserved:      0,
        wallet_available:     0,
        required_amount:      learnerCnt * fallbackRate,
        amount_due:           learnerCnt * fallbackRate,
        outstanding_amount:   0,
        learner_count:        learnerCnt,
        active_learner_count: learnerCnt,
        rate_per_learner:     fallbackRate,
        academic_year:        '2025/2026',
        term:                 'Term 1',
        is_exempt:            false,
        is_first_term_free:   false,
        is_onboarding_term:   false,
      };
    }
  },

  /**
   * Resolve the currently active academic term for a school.
   * Mirrors the server-side resolve_school_running_term() RPC logic.
   * Priority: Active billing cycle → Active academic calendar → School profile → Default.
   */
  async getSchoolCurrentRunningTerm(schoolId) {
    // 1. Active billing cycle
    try {
      const { data: cycle } = await supabase
        .from('billing_cycles')
        .select('academic_year, term, billing_deadline')
        .eq('status', 'ACTIVE')
        .order('created_at', { ascending: false })
        .limit(1)
        .single();
      if (cycle) {
        return { year: cycle.academic_year, term: cycle.term, source: 'ACTIVE_BILLING_CYCLE', deadline: cycle.billing_deadline };
      }
    } catch (_) {}

    // 2. Active academic calendar (today falls within start_date..end_date)
    try {
      const today = new Date().toISOString().split('T')[0];
      const { data: cal } = await supabase
        .from('platform_academic_calendars')
        .select('academic_year, term')
        .eq('is_active', true)
        .lte('start_date', today)
        .gte('end_date', today)
        .order('start_date', { ascending: false })
        .limit(1)
        .single();
      if (cal) {
        return { year: cal.academic_year, term: cal.term, source: 'ACTIVE_ACADEMIC_CALENDAR' };
      }
    } catch (_) {}

    // 3. School profile
    if (schoolId) {
      try {
        const school = await db.schools.get(schoolId);
        if (school?.currentAcademicYear && school?.currentTerm) {
          return { year: school.currentAcademicYear, term: school.currentTerm, source: 'SCHOOL_PROFILE' };
        }
      } catch (_) {}
    }

    // 4. Safe default
    return { year: '2025/2026', term: 'Term 1', source: 'SAFE_DEFAULT' };
  },


  /**
   * Start Term Billing Cycle (Labour Admin Action)
   */
  async startTermBillingCycle(academicYear, term, billingDeadline, startedBy = 'Labour Admin') {
    try {
      const { data, error } = await supabase.rpc('start_term_billing_cycle', {
        p_academic_year: academicYear,
        p_term: term,
        p_billing_deadline: billingDeadline,
        p_started_by: startedBy,
      });

      if (error) throw error;
      return data;
    } catch (err) {
      console.error('[subscriptionService] startTermBillingCycle error:', err);
      throw err;
    }
  },

  /**
   * Revert / Cancel a Term Billing Cycle (Labour Admin Action)
   */
  async revertTermBillingCycle(academicYear, term, revertedBy = 'Labour Admin') {
    try {
      const { data, error } = await supabase.rpc('revert_term_billing_cycle', {
        p_academic_year: academicYear,
        p_term: term,
        p_reverted_by: revertedBy,
      });

      if (error) throw error;
      return data;
    } catch (err) {
      console.error('[subscriptionService] revertTermBillingCycle error:', err);
      const isConflict = err?.code === '23503' || err?.status === 409 || (err?.message && (err.message.includes('409') || err.message.includes('violates foreign key constraint')));
      if (isConflict) {
        throw new Error(
          'Database constraint conflict (409). The SQL function revert_term_billing_cycle on Supabase needs the updated migration (20260917_fix_revert_term_billing_cycle_409.sql) applied.'
        );
      }
      throw new Error(err?.message || err?.details || 'Failed to revert billing cycle.');
    }
  },

  /**
   * Toggle Exemption for a specific school for a term
   */
  async toggleSchoolTermExemption(schoolId, academicYear, term, isExempt, performedBy = 'Labour Admin') {
    try {
      const { data, error } = await supabase.rpc('toggle_school_term_exemption', {
        p_school_id: schoolId,
        p_academic_year: academicYear,
        p_term: term,
        p_exempt: Boolean(isExempt),
        p_performed_by: performedBy,
      });

      if (error) throw error;
      return data;
    } catch (err) {
      console.error('[subscriptionService] toggleSchoolTermExemption error:', err);
      throw err;
    }
  },

  /**
   * Sync and Broadcast Master Academic Year, Term, Vacation Date & Resumption to all schools
   * (Labour Platform Admin Action)
   */
  async syncMasterAcademicTerm({
    academicYear,
    term,
    vacationDate = null,
    nextTermBegins = null,
    performedBy = 'Labour Admin'
  }) {
    let rpcResult = null;
    let rpcWorked = false;

    // 1. Try RPC if installed in database
    try {
      const { data, error } = await supabase.rpc('sync_master_academic_term', {
        p_academic_year: academicYear,
        p_term: term,
        p_vacation_date: vacationDate || null,
        p_next_term_begins: nextTermBegins || null,
        p_performed_by: performedBy,
      });
      if (!error && data) {
        rpcResult = data;
        rpcWorked = true;
      }
    } catch (_) {}

    // 2. Direct cloud table sync on report_schools (ensures updates apply even if RPC is not yet compiled)
    const updatePayload = {
      current_academic_year: academicYear,
      current_term: term,
      ...(vacationDate ? { vacation_date: vacationDate } : {}),
      ...(nextTermBegins ? { next_term_begins: nextTermBegins } : {}),
      updated_at: new Date().toISOString()
    };

    const { data: updatedCloudSchools, error: dbError } = await supabase
      .from('report_schools')
      .update(updatePayload)
      .neq('id', '__dummy_all__')
      .select('id');

    if (dbError && !rpcWorked) {
      console.error('[subscriptionService] syncMasterAcademicTerm db error:', dbError);
      throw new Error(dbError.message || 'Failed to synchronize master term.');
    }

    // 3. Update platform_academic_calendars
    try {
      await supabase
        .from('platform_academic_calendars')
        .update({ is_active: false })
        .neq('id', '__dummy_all__');

      await supabase
        .from('platform_academic_calendars')
        .insert({
          calendar_name: `National Calendar ${academicYear} (${term})`,
          academic_year: academicYear,
          term: term,
          school_category: 'GES',
          start_date: nextTermBegins || new Date().toISOString().split('T')[0],
          end_date: vacationDate || new Date(Date.now() + 90 * 86400000).toISOString().split('T')[0],
          is_active: true,
          updated_at: new Date().toISOString()
        });
    } catch (_) {}

    // 4. Update local Dexie IndexedDB cache for instant client reactivity
    try {
      const schools = await db.schools.toArray();
      for (const s of schools) {
        await db.schools.update(s.id, {
          currentAcademicYear: academicYear,
          currentTerm: term,
          current_academic_year: academicYear,
          current_term: term,
          ...(vacationDate ? { vacationDate, vacation_date: vacationDate } : {}),
          ...(nextTermBegins ? { nextTermBegins, next_term_begins: nextTermBegins } : {})
        });
      }
    } catch (_) {}

    const updatedCount = (updatedCloudSchools && updatedCloudSchools.length) || (rpcResult && rpcResult.updated_schools_count) || 0;

    return {
      success: true,
      academic_year: academicYear,
      term: term,
      vacation_date: vacationDate,
      next_term_begins: nextTermBegins,
      updated_schools_count: updatedCount,
      message: `Master academic term (${academicYear} — ${term}) successfully broadcasted to all schools!`
    };
  },

  /**
   * Get Authoritative Referral Credit Balance & Free Term Bank for a School
   * Every 2 non-rejected referrals = 1 Free Term.
   * When over 2 schools are referred, 2 are deducted for a free term,
   * leaving the remaining number of schools in the bank for future terms.
   */
  async getSchoolReferralCreditInfo(schoolId) {
    if (!schoolId) {
      return {
        totalReferrals: 0,
        consumedReferrals: 0,
        availableReferrals: 0,
        freeTermsAvailable: 0,
        canClaimFreeTerm: false,
        remainingAfterClaim: 0,
        consumedTerms: []
      };
    }

    const cleanId = String(schoolId).trim();
    let allRefs = [];

    // 1. Try Supabase
    if (navigator.onLine) {
      try {
        const { data, error } = await supabase
          .from('report_referrals')
          .select('*')
          .eq('referrer_school_id', cleanId);

        if (!error && Array.isArray(data)) {
          allRefs = data;
          // Keep local Dexie cache synced
          for (const r of data) {
            await db.referrals.put({
              id: r.id,
              referrerSchoolId: r.referrer_school_id,
              referredSchoolId: r.referred_school_id,
              referralCodeUsed: r.referral_code_used,
              status: r.status,
              consumedForFreeTerm: Boolean(r.consumed_for_free_term),
              consumedTerm: r.consumed_term,
              consumedAcademicYear: r.consumed_academic_year,
              consumedAt: r.consumed_at,
              createdAt: r.created_at,
              updatedAt: r.updated_at
            }).catch(() => null);
          }
        }
      } catch (err) {
        console.warn('[subscriptionService] Supabase referral credit fetch notice:', err);
      }
    }

    // 2. Fallback to Dexie if offline or empty
    if (allRefs.length === 0) {
      const localRefs = await db.referrals.where('referrerSchoolId').equals(cleanId).toArray().catch(() => []);
      allRefs = (localRefs || []).map(r => ({
        id: r.id,
        referrer_school_id: r.referrerSchoolId,
        referred_school_id: r.referredSchoolId,
        status: r.status,
        fraud_flag: r.fraudFlag,
        consumed_for_free_term: Boolean(r.consumedForFreeTerm || r.consumed_for_free_term),
        consumed_term: r.consumedTerm || r.consumed_term,
        consumed_academic_year: r.consumedAcademicYear || r.consumed_academic_year,
        consumed_at: r.consumedAt || r.consumed_at,
        created_at: r.createdAt
      }));
    }

    // Filter valid non-rejected, non-fraud referrals
    const validRefs = allRefs.filter(r => 
      (r.status || '').toUpperCase() !== 'REJECTED' && 
      !r.fraud_flag &&
      !r.fraudFlag
    );

    const totalReferrals = validRefs.length;
    const consumedRefs = validRefs.filter(r => Boolean(r.consumed_for_free_term));
    const consumedReferrals = consumedRefs.length;
    const availableReferrals = Math.max(0, totalReferrals - consumedReferrals);
    const freeTermsAvailable = Math.floor(availableReferrals / 2);
    const canClaimFreeTerm = availableReferrals >= 2;
    const remainingAfterClaim = availableReferrals >= 2 ? availableReferrals - 2 : availableReferrals;

    return {
      totalReferrals,
      consumedReferrals,
      availableReferrals,
      freeTermsAvailable,
      canClaimFreeTerm,
      remainingAfterClaim,
      consumedTerms: consumedRefs.map(r => ({
        id: r.id,
        term: r.consumed_term || 'Previous Term',
        academicYear: r.consumed_academic_year || '',
        consumedAt: r.consumed_at
      }))
    };
  },

  /**
   * Claim a Free Term using 2 Referral Credits.
   * Deducts exactly 2 referrals and leaves the remainder for future terms.
   * Sets school term bill to REFERRAL_FREE_TERM, unlocks reports, and records transaction/notification.
   */
  async claimReferralFreeTerm(schoolId, academicYear = null, term = null, userId = 'School Admin') {
    if (!schoolId) throw new Error('School ID is required to claim referral free term.');
    const cleanId = String(schoolId).trim();

    // 1. Resolve running term if not explicitly provided
    let targetYear = academicYear;
    let targetTerm = term;
    if (!targetYear || !targetTerm) {
      const running = await this.getSchoolCurrentRunningTerm(cleanId);
      targetYear = running.year;
      targetTerm = running.term;
    }

    // 2. Guard: If currently on Onboarding Free Term, preserve referrals!
    const subStatus = await this.getSchoolSubscriptionStatus(cleanId, targetYear, targetTerm).catch(() => null);
    if (subStatus?.is_onboarding_term || subStatus?.is_first_term_free) {
      return {
        success: false,
        already_free: true,
        message: 'Your school is currently enjoying your First Term Free! Referral credits are preserved for future terms when payment is due.'
      };
    }

    // 3. Try Supabase RPC first
    if (navigator.onLine) {
      try {
        const { data, error } = await supabase.rpc('claim_referral_free_term', {
          p_school_id: cleanId,
          p_academic_year: targetYear,
          p_term: targetTerm,
          p_claimed_by: userId
        });

        if (!error && data && data.success) {
          await this.syncLocalReferralConsumption(cleanId, targetYear, targetTerm);
          return data;
        }
      } catch (rpcErr) {
        console.warn('[subscriptionService] RPC claim_referral_free_term notice, running direct fallback:', rpcErr);
      }
    }

    // 4. Direct Fallback: Find 2 unconsumed referrals and consume them
    const nowIso = new Date().toISOString();
    let unconsumed = [];

    if (navigator.onLine) {
      try {
        const { data: cloudRefs } = await supabase
          .from('report_referrals')
          .select('id, status, fraud_flag, consumed_for_free_term')
          .eq('referrer_school_id', cleanId)
          .neq('status', 'REJECTED')
          .order('created_at', { ascending: true });

        unconsumed = (cloudRefs || []).filter(r => !r.consumed_for_free_term && !r.fraud_flag);
      } catch (_) {}
    }

    if (unconsumed.length < 2) {
      const localRefs = await db.referrals.where('referrerSchoolId').equals(cleanId).toArray().catch(() => []);
      unconsumed = (localRefs || []).filter(r => 
        (r.status || '').toUpperCase() !== 'REJECTED' && 
        !r.fraudFlag && 
        !r.consumedForFreeTerm && 
        !r.consumed_for_free_term
      );
    }

    if (unconsumed.length < 2) {
      return {
        success: false,
        insufficient_referrals: true,
        available_referrals: unconsumed.length,
        required_referrals: 2,
        message: `A minimum of 2 referred schools is required to earn a free term. Currently available: ${unconsumed.length}.`
      };
    }

    const toDeduct = unconsumed.slice(0, 2);
    const toDeductIds = toDeduct.map(r => r.id);
    const remainingCount = unconsumed.length - 2;

    // Update in Supabase
    if (navigator.onLine) {
      try {
        await supabase
          .from('report_referrals')
          .update({
            consumed_for_free_term: true,
            consumed_academic_year: targetYear,
            consumed_term: targetTerm,
            consumed_at: nowIso,
            updated_at: nowIso
          })
          .in('id', toDeductIds);

        // Update or insert school_term_bills
        await supabase
          .from('school_term_bills')
          .update({
            status: 'REFERRAL_FREE_TERM',
            approval_status: 'APPROVED',
            amount_due: 0.00,
            outstanding_amount: 0.00,
            approved_by: userId,
            approved_at: nowIso,
            paid_at: nowIso
          })
          .eq('school_id', cleanId)
          .eq('academic_year', targetYear)
          .eq('term', targetTerm)
          .catch(() => null);
      } catch (cErr) {
        console.warn('[subscriptionService] Cloud referral consumption update notice:', cErr);
      }
    }

    // Update in Dexie
    for (const ref of toDeduct) {
      const local = await db.referrals.get(ref.id);
      if (local) {
        await db.referrals.update(ref.id, {
          consumedForFreeTerm: true,
          consumed_for_free_term: true,
          consumedTerm: targetTerm,
          consumedAcademicYear: targetYear,
          consumedAt: nowIso
        });
      }
    }

    // Add local notification
    if (db.notifications) {
      await db.notifications.add({
        schoolId: cleanId,
        title: '🎉 Free Term Granted via Referrals!',
        content: `Your school successfully used 2 referral credits to unlock 100% free access for ${targetTerm} (${targetYear}). You have ${remainingCount} referral(s) remaining for future terms!`,
        created_at: nowIso,
        isRead: false
      }).catch(() => null);
    }

    // Dispatch event
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent('school-referral-event', {
          detail: {
            type: 'FREE_TERM_CLAIMED',
            schoolId: cleanId,
            academicYear: targetYear,
            term: targetTerm,
            referralsDeducted: 2,
            remainingReferrals: remainingCount
          }
        }));
      } catch (_) {}
    }

    return {
      success: true,
      status: 'REFERRAL_FREE_TERM',
      academic_year: targetYear,
      term: targetTerm,
      referrals_deducted: 2,
      remaining_referrals: remainingCount,
      message: `Free Term granted via Referral Reward! 2 schools deducted, ${remainingCount} school(s) remaining for future terms.`
    };
  },

  async syncLocalReferralConsumption(schoolId, academicYear, term) {
    try {
      const cleanId = String(schoolId).trim();
      const localRefs = await db.referrals.where('referrerSchoolId').equals(cleanId).toArray().catch(() => []);
      const unconsumed = (localRefs || []).filter(r => !r.consumedForFreeTerm && !r.consumed_for_free_term && (r.status || '').toUpperCase() !== 'REJECTED');
      for (const r of unconsumed.slice(0, 2)) {
        await db.referrals.update(r.id, {
          consumedForFreeTerm: true,
          consumed_for_free_term: true,
          consumedTerm: term,
          consumedAcademicYear: academicYear,
          consumedAt: new Date().toISOString()
        });
      }
    } catch (_) {}
  },

  /**
   * School Payment Approval & Atomic Wallet Deduction
   * Reliably deducts term subscription fees from wallet balance (including referral rewards).
   */
  async approveAndPayTermBill(billId, userId = 'School Admin', options = {}) {
    const { schoolId, termFee = 0, academicYear, term, useReferralReward = false } = options;

    // Handle payment using 2 Referral Credits
    if (useReferralReward) {
      return await this.claimReferralFreeTerm(schoolId, academicYear, term, userId);
    }

    // 1. Try stored procedure if billId is available
    if (billId) {
      try {
        const { data, error } = await supabase.rpc('approve_and_pay_term_bill', {
          p_bill_id: billId,
          p_user_id: userId,
        });

        if (!error && data) {
          if (data.status === 'PAID' || data.success) {
            return data;
          }
          if (data.status === 'INSUFFICIENT_FUNDS') {
            return data;
          }
        }
      } catch (rpcErr) {
        console.warn('[subscriptionService] RPC approve_and_pay_term_bill notice, applying direct wallet deduction fallback:', rpcErr);
      }
    }

    // 2. Direct wallet deduction fallback
    if (!schoolId) {
      throw new Error('School ID is required to process wallet payment.');
    }

    // Fetch authoritative current balance
    let currentBalance = 0;
    if (navigator.onLine) {
      try {
        const { data: schoolDb } = await supabase
          .from('report_schools')
          .select('wallet_balance')
          .eq('id', schoolId)
          .maybeSingle();
        currentBalance = Number(schoolDb?.wallet_balance || 0);
      } catch (_) {}
    } else {
      const localSchool = await db.schools.get(schoolId);
      currentBalance = Number(localSchool?.wallet_balance || localSchool?.walletBalance || 0);
    }

    const feeToDeduct = Number(termFee || 0);

    if (feeToDeduct > 0 && currentBalance < feeToDeduct) {
      const shortfall = Math.ceil(feeToDeduct - currentBalance);
      return {
        success: false,
        status: 'INSUFFICIENT_FUNDS',
        top_up_required: shortfall,
        current_balance: currentBalance,
        message: `Wallet balance (GH₵ ${currentBalance.toFixed(2)}) is below term fee (GH₵ ${feeToDeduct.toFixed(2)}). Please top up GH₵ ${shortfall.toFixed(2)}.`
      };
    }

    const newBalance = Math.max(0, currentBalance - feeToDeduct);
    const txRef = `SUB-${Date.now().toString().slice(-6)}`;

    // Update Supabase
    if (navigator.onLine) {
      try {
        await supabase
          .from('report_schools')
          .update({ wallet_balance: newBalance })
          .eq('id', schoolId);

        if (billId) {
          await supabase
            .from('school_term_bills')
            .update({
              status: 'PAID',
              approval_status: 'APPROVED',
              paid_at: new Date().toISOString(),
              approved_by: userId
            })
            .eq('id', billId)
            .catch(() => null);
        }

        try {
          await supabase.from('wallet_transactions').insert({
            school_id: schoolId,
            transaction_type: 'DEBIT',
            currency: 'GHS',
            amount: feeToDeduct,
            balance_before: currentBalance,
            balance_after: newBalance,
            reference: txRef,
            description: `Term Subscription Fee (${academicYear || ''} ${term || ''})`,
            created_by: userId
          });
        } catch (_) {}
      } catch (cloudErr) {
        console.warn('[subscriptionService] Cloud wallet deduction notice:', cloudErr);
      }
    }

    // Update Local Dexie
    try {
      const localSchool = await db.schools.get(schoolId);
      if (localSchool) {
        await db.schools.update(schoolId, {
          wallet_balance: newBalance,
          walletBalance: newBalance
        });
      }
    } catch (_) {}

    return {
      success: true,
      status: 'PAID',
      new_balance: newBalance,
      message: `Payment of GH₵ ${feeToDeduct.toFixed(2)} approved and deducted from wallet successfully!`
    };
  },

  /**
   * Get all term bills for a school
   */
  async getSchoolTermBills(schoolId) {
    if (!schoolId) return [];
    try {
      const { data, error } = await supabase
        .from('school_term_bills')
        .select('*')
        .eq('school_id', schoolId)
        .order('created_at', { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (err) {
      console.error('[subscriptionService] getSchoolTermBills error:', err);
      return [];
    }
  },

  /**
   * Get all school term bills across all schools (for platform ops monitoring)
   */
  async getAllSchoolTermBills() {
    try {
      const { data, error } = await supabase
        .from('school_term_bills')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (err) {
      console.warn('[subscriptionService] getAllSchoolTermBills error:', err.message);
      return [];
    }
  },

  /**
   * Get all active billing cycles (Labour Admin)
   */
  async getAllBillingCycles() {
    try {
      const { data, error } = await supabase
        .from('billing_cycles')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (err) {
      console.error('[subscriptionService] getAllBillingCycles error:', err);
      return [];
    }
  },

  /**
   * Evaluate Free Term Eligibility for a school (16-Week Rule)
   */
  async evaluateFreeTermEligibility(schoolId, academicYear = null, term = null) {
    if (!schoolId) return null;
    try {
      const { data, error } = await supabase.rpc('evaluate_free_term_eligibility', {
        p_school_id: schoolId,
        p_academic_year: academicYear,
        p_term: term,
      });

      if (error) throw error;
      return data;
    } catch (err) {
      console.error('[subscriptionService] evaluateFreeTermEligibility error:', err);
      return { eligible: false, reason: err.message };
    }
  },

  /**
   * Admin / Developer override per-learner subscription rate
   */
  async updatePerLearnerRate(schoolId, newRate) {
    if (!schoolId) return;
    const rateVal = newRate !== '' && newRate !== null && !isNaN(Number(newRate)) ? Number(newRate) : null;
    if (rateVal !== null && rateVal < 0) throw new Error('Invalid rate amount');

    if (navigator.onLine) {
      await supabase
        .from('report_schools')
        .update({ per_learner_rate_override: rateVal })
        .eq('id', schoolId)
        .catch(() => null);

      try {
        const rateToApply = rateVal !== null ? rateVal : (await this.getEffectiveRateForSchool(schoolId));
        const { data: pendingBills } = await supabase
          .from('school_term_bills')
          .select('id, active_learner_count')
          .eq('school_id', schoolId)
          .neq('status', 'PAID')
          .neq('approval_status', 'APPROVED');

        if (pendingBills && pendingBills.length > 0) {
          for (const pb of pendingBills) {
            const cnt = Number(pb.active_learner_count || 0);
            await supabase
              .from('school_term_bills')
              .update({
                rate_per_learner: rateToApply,
                amount_due: cnt * rateToApply,
                updated_at: new Date().toISOString()
              })
              .eq('id', pb.id);
          }
        }
      } catch (_) {}
    }

    await db.schools.update(schoolId, {
      per_learner_rate_override: rateVal,
      perLearnerRateOverride: rateVal,
      ratePerLearner: rateVal
    });
  },

  /**
  /**
   * Top Up / Deposit into School Wallet
   */
  async topUpSchoolWallet(schoolId, amount, reference = null, description = 'Wallet Top Up', performedBy = 'Headteacher') {
    try {
      const numAmount = Number(amount);
      const txRef = reference || `DEP-${Date.now()}`;

      // 1. Try stored procedure deposit_school_wallet
      const { data, error } = await supabase.rpc('deposit_school_wallet', {
        p_school_id: schoolId,
        p_amount: numAmount,
        p_reference: txRef,
        p_description: description,
        p_performed_by: performedBy,
      });

      if (!error && data?.success) return data;

      // 2. Fallback direct update on report_schools
      const { data: school } = await supabase
        .from('report_schools')
        .select('wallet_balance')
        .eq('id', schoolId)
        .single();

      const oldBal = Number(school?.wallet_balance || 0);
      const newBal = oldBal + numAmount;

      await supabase
        .from('report_schools')
        .update({ wallet_balance: newBal })
        .eq('id', schoolId);

      // 3. Insert transaction record into wallet_transactions
      const txPayload = {
        school_id: schoolId,
        transaction_type: 'CREDIT',
        currency: 'GHS',
        amount: numAmount,
        balance_before: oldBal,
        balance_after: newBal,
        reference: txRef,
        description,
        created_by: performedBy,
      };

      let insertErr = null;
      try {
        const { error: wErr } = await supabase.from('wallet_transactions').insert(txPayload);
        if (wErr) insertErr = wErr;
      } catch (e) {
        insertErr = e;
      }

      // 4. Fallback insert to platform_wallet_transactions if wallet_transactions fails
      if (insertErr) {
        console.warn('[subscriptionService] wallet_transactions insert warning, attempting fallback insert:', insertErr?.message);
        try {
          await supabase.from('platform_wallet_transactions').insert(txPayload);
        } catch (_) {}
      }

      // Update local IndexedDB cache for instant UI reactivity across all components
      try {
        const localSchool = await db.schools.get(schoolId);
        if (localSchool) {
          await db.schools.update(schoolId, {
            wallet_balance: newBal,
            walletBalance: newBal
          });
        }
      } catch (_) {}

      return { success: true, old_balance: oldBal, new_balance: newBal, amount: numAmount, reference: txRef };
    } catch (err) {
      console.error('[subscriptionService] topUpSchoolWallet error:', err);
      return { success: false, message: err.message };
    }
  },

  /**
   * Get all wallet transactions for a school
   */
  async getWalletTransactions(schoolId) {
    try {
      const { data, error } = await supabase
        .from('wallet_transactions')
        .select('*')
        .eq('school_id', schoolId)
        .order('created_at', { ascending: false });

      if (error && error.code === '42P01') {
        // Fallback to platform_wallet_transactions if legacy table name
        const { data: legacyData } = await supabase
          .from('platform_wallet_transactions')
          .select('*')
          .eq('school_id', schoolId)
          .order('created_at', { ascending: false });
        return legacyData || [];
      }

      if (error) throw error;
      return data || [];
    } catch (err) {
      console.error('[subscriptionService] getWalletTransactions error:', err);
      return [];
    }
  },

  /**
   * Get unified top-up history for a specific school (credits/deposits only)
   */
  async getSchoolTopUpHistory(schoolId) {
    try {
      if (!schoolId) return [];

      const resetAt = getEffectiveResetTimestamp(schoolId);

      const { data: rawWalletData } = await supabase
        .from('wallet_transactions')
        .select('*')
        .eq('school_id', schoolId)
        .order('created_at', { ascending: false });

      const { data: rawPaymentData } = await supabase
        .from('payment_transactions')
        .select('*')
        .eq('school_id', schoolId)
        .order('created_at', { ascending: false });

      const { data: rawRefData } = await supabase
        .from('report_referrals')
        .select('*')
        .eq('referrer_school_id', String(schoolId).trim())
        .eq('status', 'REWARDED');

      const rewardedRefSuffixes = new Set((rawRefData || []).map(r => String(r.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase()));

      const walletData = (rawWalletData || []).filter(tx => {
        if (resetAt && new Date(tx.created_at) <= new Date(resetAt)) return false;
        const isReferral = tx.description?.toLowerCase().includes('referral') || 
                           tx.reference?.startsWith('REF-') || 
                           tx.reference?.startsWith('DED-REF-') || 
                           tx.description?.toLowerCase().includes('welcome');
        if (isReferral) {
          const suffix = String(tx.reference || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase();
          if (!rewardedRefSuffixes.has(suffix)) return false; // Exclude unverified / cleared referrals
        }
        return true;
      });

      const paymentData = (rawPaymentData || []).filter(p => !resetAt || new Date(p.created_at || p.completed_at) > new Date(resetAt));
      const refData = (rawRefData || []).filter(r => !resetAt || new Date(r.created_at) > new Date(resetAt));

      const topUpList = [];
      const seenTxRefs = new Set();

      (walletData || []).forEach(tx => {
        const refKey = tx.reference ? `${tx.reference}_${tx.transaction_type || tx.type}` : `${tx.id}`;
        if (tx.reference && seenTxRefs.has(refKey)) return;
        if (tx.reference) seenTxRefs.add(refKey);

        const isDebit = tx.type === 'DEBIT' || tx.transaction_type === 'DEBIT' || tx.description?.toLowerCase().includes('debit') || tx.description?.toLowerCase().includes('deduct');
        const isReferral = tx.description?.toLowerCase().includes('referral') || tx.reference?.startsWith('REF-') || tx.description?.toLowerCase().includes('welcome');
        
        topUpList.push({
          id: tx.id,
          amount: Math.abs(Number(tx.amount || 0)),
          isDebit,
          reference: tx.reference || tx.provider_reference || `TXN-${String(tx.id).substring(0, 8)}`,
          method: isDebit 
            ? 'Subscription Fee Deduction' 
            : (isReferral ? 'Referral Rewards' : 'Direct Online Deposit'),
          description: tx.description 
            ? tx.description.replace(/paystack/gi, 'Online Top-Up') 
            : (isDebit ? 'Term Subscription Deduction' : (isReferral ? 'Referral Reward Credit (+GH₵20.00)' : 'Direct Wallet Top-Up Deposit')),
          created_at: tx.created_at,
          status: 'COMPLETED'
        });
      });

      (refData || []).forEach(ref => {
        const year = new Date().getFullYear();
        const refSuffix = String(ref.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase();
        const refReference = `REF-${year}-${refSuffix}`;
        const exists = topUpList.some(t => t.reference === refReference || t.reference === ref.id);
        if (!exists && seenTxRefs.has(refReference)) return;
        if (!exists) {
          seenTxRefs.add(refReference);
          topUpList.push({
            id: ref.id,
            amount: Number(ref.reward_amount || 20.00),
            isDebit: false,
            reference: refReference,
            method: 'Referral Rewards',
            description: 'Referral Reward Credit (+GH₵20.00)',
            created_at: ref.created_at,
            status: 'COMPLETED'
          });
        }
      });

      (paymentData || []).forEach(ptx => {
        const exists = topUpList.some(t => t.reference === ptx.provider_reference);
        if (!exists && (ptx.status === 'COMPLETED' || ptx.status === 'SUCCESS')) {
          topUpList.push({
            id: ptx.id,
            amount: Number(ptx.verified_amount || ptx.requested_amount || 0),
            isDebit: false,
            reference: ptx.provider_reference || `PAY-${String(ptx.id).substring(0, 8)}`,
            method: 'Direct Online Deposit',
            description: 'Online Wallet Top-Up Deposit',
            created_at: ptx.created_at || ptx.completed_at,
            status: ptx.status
          });
        }
      });

      topUpList.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      return topUpList;
    } catch (err) {
      console.error('[subscriptionService] getSchoolTopUpHistory error:', err);
      return [];
    }
  },

  /**
   * Academic Calendars CRUD
   */
  async getAcademicCalendars() {
    try {
      const { data, error } = await supabase
        .from('platform_academic_calendars')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (err) {
      console.error('[subscriptionService] getAcademicCalendars error:', err);
      return [];
    }
  },

  async saveAcademicCalendar(calendarData) {
    try {
      const { data, error } = await supabase
        .from('platform_academic_calendars')
        .upsert([calendarData])
        .select();

      if (error) throw error;
      return data[0];
    } catch (err) {
      console.error('[subscriptionService] saveAcademicCalendar error:', err);
      throw err;
    }
  },

  async deleteAcademicCalendar(calendarId) {
    try {
      const { error } = await supabase
        .from('platform_academic_calendars')
        .delete()
        .eq('id', calendarId);

      if (error) throw error;
      return true;
    } catch (err) {
      console.error('[subscriptionService] deleteAcademicCalendar error:', err);
      throw err;
    }
  },

  /**
   * Pricing Rates CRUD (Local + Cloud Sync)
   */
  async getSubscriptionPricing() {
    const PRICING_CACHE_KEY = 'labour_edu_category_pricing';
    let cached = null;
    try {
      const raw = localStorage.getItem(PRICING_CACHE_KEY);
      if (raw) cached = JSON.parse(raw);
    } catch (_) {}

    if (navigator.onLine) {
      try {
        const { data, error } = await supabase
          .from('platform_subscription_pricing')
          .select('*')
          .order('school_category', { ascending: true });

        if (!error && data && data.length > 0) {
          localStorage.setItem(PRICING_CACHE_KEY, JSON.stringify(data));
          return data;
        }
      } catch (err) {
        console.warn('[subscriptionService] getSubscriptionPricing cloud query notice:', err);
      }
    }

    return cached || [
      { id: '1', school_category: 'GES', amount_per_learner: 5.0, currency: 'GH₵' },
      { id: '2', school_category: 'Private', amount_per_learner: 5.0, currency: 'GH₵' },
      { id: '3', school_category: 'International', amount_per_learner: 15.0, currency: 'GH₵' },
    ];
  },

  async updateSubscriptionPricing(category, amount) {
    const PRICING_CACHE_KEY = 'labour_edu_category_pricing';
    const rateVal = Number(amount);
    if (isNaN(rateVal) || rateVal < 0) throw new Error('Please enter a valid numeric rate');

    let currentList = await this.getSubscriptionPricing();
    const existingIndex = currentList.findIndex(p => p.school_category?.toLowerCase() === category.toLowerCase());

    if (existingIndex >= 0) {
      currentList[existingIndex] = {
        ...currentList[existingIndex],
        amount_per_learner: rateVal,
        updated_at: new Date().toISOString()
      };
    } else {
      currentList.push({
        id: String(Date.now()),
        school_category: category,
        amount_per_learner: rateVal,
        currency: 'GH₵',
        updated_at: new Date().toISOString()
      });
    }

    localStorage.setItem(PRICING_CACHE_KEY, JSON.stringify(currentList));

    if (navigator.onLine) {
      try {
        const payload = {
          school_category: category,
          amount_per_learner: rateVal,
          updated_at: new Date().toISOString()
        };

        const { error } = await supabase
          .from('platform_subscription_pricing')
          .upsert(payload, { onConflict: 'school_category' });

        if (error) {
          await supabase
            .from('platform_subscription_pricing')
            .update({ amount_per_learner: rateVal, updated_at: new Date().toISOString() })
            .eq('school_category', category);
        }

        // Update pending/unpaid school_term_bills for schools in this category without an override
        try {
          const { data: schoolsInCat } = await supabase
            .from('report_schools')
            .select('id, school_category, school_type, per_learner_rate_override')
            .or(`school_category.eq.${category},school_type.ilike.${category}`)
            .is('per_learner_rate_override', null);

          if (schoolsInCat && schoolsInCat.length > 0) {
            const schoolIds = schoolsInCat.map(s => s.id);
            const { data: pendingBills } = await supabase
              .from('school_term_bills')
              .select('id, active_learner_count')
              .in('school_id', schoolIds)
              .neq('status', 'PAID')
              .neq('approval_status', 'APPROVED');

            if (pendingBills && pendingBills.length > 0) {
              for (const pb of pendingBills) {
                const cnt = Number(pb.active_learner_count || 0);
                await supabase
                  .from('school_term_bills')
                  .update({
                    rate_per_learner: rateVal,
                    amount_due: cnt * rateVal,
                    updated_at: new Date().toISOString()
                  })
                  .eq('id', pb.id);
              }
            }
          }
        } catch (billUpdateErr) {
          console.warn('[subscriptionService] Cloud term bills rate update notice:', billUpdateErr);
        }
      } catch (cloudErr) {
        console.warn('[subscriptionService] Cloud pricing update notice:', cloudErr);
      }
    }

    return currentList.find(p => p.school_category?.toLowerCase() === category.toLowerCase());
  },

  /**
   * Developer / Admin Terminate or Restore Free Trial for a School
   */
  async terminateSchoolFreeTrial(schoolId, terminate = true, performedBy = 'Platform Developer') {
    if (!schoolId) return;

    if (navigator.onLine) {
      try {
        const { data, error } = await supabase.rpc('terminate_school_free_trial', {
          p_school_id: schoolId,
          p_terminate: terminate,
          p_performed_by: performedBy,
        });
        if (!error && data) {
          await db.schools.update(schoolId, { first_term_free_terminated: terminate }).catch(() => null);
          return data;
        }
      } catch (err) {
        console.warn('[subscriptionService] RPC terminate_school_free_trial fallback:', err);
      }
    }

    if (navigator.onLine) {
      await supabase
        .from('report_schools')
        .update({ first_term_free_terminated: terminate })
        .eq('id', schoolId)
        .catch(() => null);

      try {
        await supabase.from('platform_subscription_audit').insert({
          school_id: schoolId,
          event: terminate ? 'Free Trial Terminated by Developer' : 'Free Trial Restored by Developer',
          details: { first_term_free_terminated: terminate },
          performed_by: performedBy,
        });
      } catch (_) {}
    }

    await db.schools.update(schoolId, { first_term_free_terminated: terminate }).catch(() => null);

    return { success: true, school_id: schoolId, first_term_free_terminated: terminate };
  },

  async restoreSchoolFreeTrial(schoolId, performedBy = 'Platform Developer') {
    return await this.terminateSchoolFreeTrial(schoolId, false, performedBy);
  },

  /**
   * Update school category, rate override, or exception status
   */
  async updateSchoolSubscriptionConfig(schoolId, config) {
    try {
      const updateData = {};
      if (config.school_category !== undefined) updateData.school_category = config.school_category;
      if (config.per_learner_rate_override !== undefined) {
        updateData.per_learner_rate_override = config.per_learner_rate_override !== '' && config.per_learner_rate_override !== null
          ? Number(config.per_learner_rate_override)
          : null;
        updateData.perLearnerRateOverride = updateData.per_learner_rate_override;
      }
      if (config.subscription_exempt_until !== undefined) updateData.subscription_exempt_until = config.subscription_exempt_until || null;
      if (config.subscription_notes !== undefined) updateData.subscription_notes = config.subscription_notes || null;
      if (config.first_term_free_terminated !== undefined) updateData.first_term_free_terminated = Boolean(config.first_term_free_terminated);
      if (config.is_first_term_free !== undefined) updateData.is_first_term_free = Boolean(config.is_first_term_free);

      const { data, error } = await supabase
        .from('report_schools')
        .update(updateData)
        .eq('id', schoolId)
        .select();

      await db.schools.update(schoolId, updateData).catch(() => null);

      if (error) throw error;

      if (navigator.onLine && config.per_learner_rate_override !== undefined) {
        try {
          const rateToApply = updateData.per_learner_rate_override !== null
            ? updateData.per_learner_rate_override
            : (await this.getEffectiveRateForSchool(schoolId));
          const { data: pendingBills } = await supabase
            .from('school_term_bills')
            .select('id, active_learner_count')
            .eq('school_id', schoolId)
            .neq('status', 'PAID')
            .neq('approval_status', 'APPROVED');

          if (pendingBills && pendingBills.length > 0) {
            for (const pb of pendingBills) {
              const cnt = Number(pb.active_learner_count || 0);
              await supabase
                .from('school_term_bills')
                .update({
                  rate_per_learner: rateToApply,
                  amount_due: cnt * rateToApply,
                  updated_at: new Date().toISOString()
                })
                .eq('id', pb.id);
            }
          }
        } catch (_) {}
      }

      try {
        await supabase.from('platform_subscription_audit').insert({
          school_id: schoolId,
          event: 'Subscription Config Updated',
          details: config,
          performed_by: 'Platform Admin',
        });
      } catch (_) {}

      return data?.[0] || { id: schoolId, ...config };
    } catch (err) {
      console.error('[subscriptionService] updateSchoolSubscriptionConfig error:', err);
      throw err;
    }
  },

  /**
   * Fetch all subscription audit logs for a school or platform wide
   */
  async getSubscriptionAuditLogs(schoolId = null) {
    try {
      let query = supabase
        .from('platform_subscription_audit')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(100);

      if (schoolId) {
        query = query.eq('school_id', schoolId);
      }

      const { data, error } = await query;
      if (error) throw error;
      return data || [];
    } catch (err) {
      console.error('[subscriptionService] getSubscriptionAuditLogs error:', err);
      return [];
    }
  },

  /**
   * Fetch all financial transactions across all schools (top-ups, billing deductions, Paystack online payments).
   * Resilient: tries join first, falls back to plain select, then also tries legacy table.
   */
  async getAllPlatformTransactions() {
    let walletTxs = [];
    let paymentTxs = [];

    // ── 1. Wallet Transactions (immutable ledger) ──────────────────────────
    try {
      // Try with FK join to get school name inline
      const { data, error } = await supabase
        .from('wallet_transactions')
        .select('*, report_schools(name)')
        .order('created_at', { ascending: false })
        .limit(1000);

      if (!error && data && data.length > 0) {
        walletTxs = data;
      } else if (error) {
        console.warn('[subscriptionService] wallet_transactions join query failed, trying plain select:', error.message);
        // Fallback: select without join
        const { data: plain, error: plainErr } = await supabase
          .from('wallet_transactions')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(1000);

        if (!plainErr && plain) walletTxs = plain;
        else console.warn('[subscriptionService] wallet_transactions plain query also failed:', plainErr?.message);
      }
    } catch (err) {
      console.warn('[subscriptionService] wallet_transactions error:', err.message);
    }

    // If wallet_transactions returned nothing, try legacy platform_wallet_transactions
    if (walletTxs.length === 0) {
      try {
        const { data: legacy, error: legacyErr } = await supabase
          .from('platform_wallet_transactions')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(1000);

        if (!legacyErr && legacy && legacy.length > 0) {
          console.info('[subscriptionService] Using legacy platform_wallet_transactions table.');
          walletTxs = legacy;
        }
      } catch (_) {
        // Legacy table doesn't exist — that's fine
      }
    }

    // ── 2. Merge Local Dexie Wallet Ledger (db.walletLedger) for 100% Accuracy ──
    try {
      const localLedger = await db.walletLedger.toArray();
      const existingRefs = new Set(walletTxs.map(w => w.reference || w.id).filter(Boolean));

      for (const loc of localLedger) {
        if (!existingRefs.has(loc.reference) && !existingRefs.has(loc.id)) {
          walletTxs.push({
            id: loc.id,
            school_id: loc.schoolId,
            type: loc.amount >= 0 ? 'CREDIT' : 'DEBIT',
            transaction_type: loc.amount >= 0 ? 'CREDIT' : 'DEBIT',
            amount: Math.abs(loc.amount),
            balance_before: null,
            balance_after: null,
            currency: 'GHS',
            reference: loc.reference || loc.id,
            description: loc.type === 'REFERRAL_REWARD' 
              ? 'Referral Reward Credit' 
              : (loc.type === 'WELCOME_BONUS' 
                  ? 'Welcome Bonus Credit' 
                  : (loc.metadata?.description || (loc.type ? String(loc.type).replace(/_/g, ' ') : 'Wallet Transaction'))),
            created_by: loc.processedBy || 'System',
            created_at: loc.createdAt
          });
          existingRefs.add(loc.reference || loc.id);
        }
      }
    } catch (dbErr) {
      console.warn('[subscriptionService] Local ledger merge notice:', dbErr);
    }

    // ── 3. Payment Transactions (Paystack online payments) ─────────────────
    try {
      const { data, error } = await supabase
        .from('payment_transactions')
        .select('*, report_schools(name)')
        .order('created_at', { ascending: false })
        .limit(1000);

      if (!error && data) {
        paymentTxs = data;
      } else if (error) {
        // Fallback without join
        const { data: plain } = await supabase
          .from('payment_transactions')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(1000);
        paymentTxs = plain || [];
      }
    } catch (err) {
      console.warn('[subscriptionService] payment_transactions query error:', err.message);
    }

    const filteredWalletTxs = walletTxs.filter(tx => {
      const resetAt = getEffectiveResetTimestamp(tx.school_id || tx.schoolId);
      return !resetAt || new Date(tx.created_at) > new Date(resetAt);
    });

    const filteredPaymentTxs = paymentTxs.filter(pt => {
      const resetAt = getEffectiveResetTimestamp(pt.school_id || pt.schoolId);
      return !resetAt || new Date(pt.completed_at || pt.paid_at || pt.created_at) > new Date(resetAt);
    });

    return {
      walletTransactions: filteredWalletTxs,
      paymentTransactions: filteredPaymentTxs,
    };
  },

  /**
   * Reset school wallet balance, transactions, and referral records for clean end-to-end testing
   */
  async resetSchoolWalletAndReferrals(schoolId) {
    if (!schoolId) return { success: false, message: 'Missing school ID' };
    const cleanId = String(schoolId).trim();

    // 1. Reset Supabase Cloud state
    if (navigator.onLine) {
      try {
        // Reset report_schools.wallet_balance to 0.00
        await supabase
          .from('report_schools')
          .update({ wallet_balance: 0.00 })
          .eq('id', cleanId);

        // Delete wallet_transactions for this school
        await supabase
          .from('wallet_transactions')
          .delete()
          .eq('school_id', cleanId);

        // Delete platform_wallet_transactions
        try {
          await supabase
            .from('platform_wallet_transactions')
            .delete()
            .eq('school_id', cleanId);
        } catch (_) {}

        // Delete payment_transactions
        try {
          await supabase
            .from('payment_transactions')
            .delete()
            .eq('school_id', cleanId);
        } catch (_) {}

        // Delete referrals where this school is referrer or referee
        await supabase
          .from('report_referrals')
          .delete()
          .or(`referrer_school_id.eq.${cleanId},referred_school_id.eq.${cleanId}`);

        // Reset term bills to AWAITING_APPROVAL
        try {
          await supabase
            .from('school_term_bills')
            .update({
              status: 'AWAITING_APPROVAL',
              approval_status: 'PENDING',
              paid_at: null,
              approved_by: null
            })
            .eq('school_id', cleanId);
        } catch (_) {}
      } catch (err) {
        console.warn('[subscriptionService] Cloud reset notice:', err);
      }
    }

    // 2. Reset Local Dexie IndexedDB cache
    try {
      // Reset db.schools wallet balance and referral stats
      const localSchool = await db.schools.get(cleanId);
      if (localSchool) {
        await db.schools.update(cleanId, {
          wallet_balance: 0,
          walletBalance: 0,
          totalSuccessfulReferrals: 0,
          totalReferralEarnings: 0,
          referralLocked: false,
          referredBySchoolId: null
        });
      }

      // Delete referrals in Dexie
      const localRefs = await db.referrals
        .filter(r => String(r.referrerSchoolId).trim() === cleanId || String(r.referredSchoolId).trim() === cleanId)
        .toArray();
      for (const r of localRefs) {
        if (r.id) await db.referrals.delete(r.id);
      }

      // Delete walletLedger transactions in Dexie
      const localLedger = await db.walletLedger
        .where('schoolId')
        .equals(cleanId)
        .toArray();
      for (const entry of localLedger) {
        if (entry.id) await db.walletLedger.delete(entry.id);
      }

      // Delete referral notifications in Dexie
      if (db.notifications) {
        const notifs = await db.notifications
          .filter(n => String(n.schoolId).trim() === cleanId && (
            (n.title && (n.title.toLowerCase().includes('referral') || n.title.toLowerCase().includes('welcome'))) ||
            (n.content && (n.content.toLowerCase().includes('referral') || n.content.toLowerCase().includes('welcome')))
          ))
          .toArray();
        for (const n of notifs) {
          if (n.id) await db.notifications.delete(n.id);
        }
      }

      try {
        localStorage.setItem('wallet_reset_at_' + cleanId, new Date().toISOString());
      } catch (_) {}
    } catch (localErr) {
      console.warn('[subscriptionService] Local Dexie reset notice:', localErr);
    }

    return { success: true, message: 'Wallet balance, transactions, notifications, and referral records reset to 0.' };
  },
};

export default subscriptionService;
