/**
 * syncDown.js — Smart Background Pull Sync
 *
 * Pulls data from Supabase into local Dexie storage with intelligent diffing.
 * Only writes to IndexedDB when cloud data has actually changed, which prevents
 * useLiveQuery from firing unnecessarily and eliminates the "just reloaded"
 * UI flashing problem caused by blind overwrites.
 *
 * Supports both online and offline modes:
 *   - Runs immediately when called (if online)
 *   - Re-triggers automatically the moment the network comes back online
 *   - Polls silently in the background every 5 minutes (only if online)
 *   - Does nothing when offline — no errors, no flashing
 *
 * Two entry points:
 *   startAdminSync(user)   → Dashboard.jsx  (admin / teacher portal)
 *   startParentSync(ctx)   → ParentDashboard.jsx (parent portal)
 *
 * Both return a cleanup() function to be called in useEffect's return.
 */

import { db } from '../lib/db';
import { supabase } from '../lib/supabase';
import { downloadImageAsBlob } from '../utils/imageUtils';
import { resurrectionGuard } from './resurrectionGuard';
import { sweepUnsyncedScoresToOutbox, drainOutbox } from './syncEngine';
import {
  normalizeTerm,
  normalizeAcademicYear,
  resolveScoreTerm,
  resolveScoreAcademicYear,
  normalizeCaScores,
  termsMatch,
  yearsMatch,
  shouldCloudOverwriteLocal,
  findStrandedLocalScores,
  buildLearnerCanonicalMap,
  getLearnerKeySet
} from '../utils/scoreKeyUtils';

/**
 * Fetches all rows from a Supabase PostgREST query using `.range()` pagination
 * so queries never silently truncate at PostgREST's 1,000-row default limit.
 *
 * @param {() => any} buildQuery - Factory returning a fresh Supabase query builder
 * @param {number} pageSize      - Rows per page (default 1000)
 * @returns {Promise<{ data: any[] | null, error: any, isComplete: boolean }>}
 */
export async function fetchAllPaginated(buildQuery, pageSize = 1000) {
  const allRows = [];
  let from = 0;
  const MAX_PAGES = 50; // up to 50,000 rows safety ceiling

  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) {
      return { data: null, error, isComplete: false };
    }
    const batch = Array.isArray(data) ? data : [];
    allRows.push(...batch);
    if (batch.length < pageSize) {
      return { data: allRows, error: null, isComplete: true };
    }
    from += pageSize;
  }

  return { data: allRows, error: null, isComplete: true };
}

// ─── Polling interval ─────────────────────────────────────────────────────────
// 45 seconds — short enough to feel live across multiple devices,
// while Supabase Realtime delivers instant (sub-second) pushes.
const POLL_INTERVAL_MS = 45 * 1000;

// Concurrency guard to prevent multiple overlapping sync passes
let isAdminSyncing = false;

/**
 * Triggers a one-off admin sync safely with concurrency locking.
 */
export async function triggerAdminSync(user) {
  if (!navigator.onLine || !user?.schoolId) return;
  if (isAdminSyncing) {
    console.log('[SyncDown] Admin sync already in progress, skipping duplicate.');
    return;
  }
  isAdminSyncing = true;
  try {
    await runAdminSync(user);
  } finally {
    isAdminSyncing = false;
  }
}

// ─── Smart Differ ─────────────────────────────────────────────────────────────
/**
 * Returns true if any of the specified fields differ between localObj and remoteObj.
 * Arrays are compared via JSON.stringify to detect deep changes (e.g. caScores).
 *
 * @param {object} localObj  - The record currently stored in Dexie
 * @param {object} remoteObj - The freshly fetched record from Supabase
 * @param {string[]} fields  - List of field names to compare
 * @returns {boolean}
 */
function hasChanged(localObj, remoteObj, fields) {
  for (const field of fields) {
    const lv = localObj[field];
    const rv = remoteObj[field];
    if (Array.isArray(lv) || Array.isArray(rv)) {
      if (JSON.stringify(lv) !== JSON.stringify(rv)) return true;
    } else if (lv !== rv) {
      return true;
    }
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN / TEACHER PORTAL SYNC
// ─────────────────────────────────────────────────────────────────────────────

async function runAdminSync(user) {
  if (!navigator.onLine || !user?.schoolId) return;
  const { schoolId } = user;
  console.log('[SyncDown] Admin sync start — school:', schoolId);

  // 0. Self-heal: ensure auth metadata contains school_id for RLS
  try {
    const { data: { user: authUser } } = await supabase.auth.getUser();
    if (authUser && (!authUser.user_metadata?.school_id || authUser.user_metadata.school_id !== schoolId)) {
      await supabase.auth.updateUser({ data: { school_id: schoolId } });
      await supabase.auth.refreshSession();
      console.log('[SyncDown] Forced session refresh to apply school_id claim to JWT.');
    }
  } catch (_) { /* non-critical — skip silently */ }

  // 0a. Sync Category Pricing in background
  try {
    const { data: pricingData, error: pricingErr } = await supabase
      .from('platform_subscription_pricing')
      .select('*')
      .order('school_category', { ascending: true });
    if (!pricingErr && pricingData && pricingData.length > 0) {
      localStorage.setItem('labour_edu_category_pricing', JSON.stringify(pricingData));
    }
  } catch (_) { /* non-critical */ }

  // 0b. Sync School Info in background
  try {
    const { data: remoteSchool, error: schoolErr } = await supabase
      .from('report_schools')
      .select('*')
      .eq('id', schoolId)
      .maybeSingle();

    if (remoteSchool && !schoolErr) {
      const existing = await db.schools.get(schoolId);
      const remoteLogo = remoteSchool.logo_url;
      const localLogo = existing?.logoUrl;
      const isLocalDataUrl = localLogo && typeof localLogo === 'string' && localLogo.startsWith('data:');
      const isRemoteDataUrl = remoteLogo && typeof remoteLogo === 'string' && remoteLogo.startsWith('data:');
      const isRemoteStorageBroken = remoteLogo && typeof remoteLogo === 'string' && remoteLogo.includes('storage/v1/object/public/learner-photos/logos');

      let finalLogoUrl = existing?.logoUrl || '';
      if (isRemoteDataUrl) {
        finalLogoUrl = remoteLogo;
      } else if (remoteLogo && typeof remoteLogo === 'string' && !isRemoteStorageBroken) {
        finalLogoUrl = remoteLogo;
      } else if (isLocalDataUrl) {
        finalLogoUrl = localLogo;
      } else if (remoteLogo && typeof remoteLogo === 'string') {
        finalLogoUrl = remoteLogo;
      }

      let cachedLogoBlob = existing?.logoBlob instanceof Blob ? existing.logoBlob : null;
      if (finalLogoUrl && typeof finalLogoUrl === 'string' && finalLogoUrl.startsWith('http') && (!cachedLogoBlob || finalLogoUrl !== existing?.logoUrl)) {
        try {
          cachedLogoBlob = await downloadImageAsBlob(finalLogoUrl, 400);
        } catch (_) {}
      }

      const mapped = {
        ...existing,
        id: schoolId,
        name: remoteSchool.name || existing?.name || '',
        location: remoteSchool.location || existing?.location || '',
        district: remoteSchool.district || existing?.district || '',
        region: remoteSchool.region || existing?.region || '',
        circuit: remoteSchool.circuit || existing?.circuit || '',
        motto: remoteSchool.motto || existing?.motto || '',
        schoolType: remoteSchool.school_type || remoteSchool.schoolType || existing?.schoolType || 'private',
        school_category: remoteSchool.school_category || remoteSchool.school_type || existing?.school_category || existing?.schoolType || 'Private',
        per_learner_rate_override: remoteSchool.per_learner_rate_override !== undefined ? remoteSchool.per_learner_rate_override : (existing?.per_learner_rate_override ?? null),
        perLearnerRateOverride: remoteSchool.per_learner_rate_override !== undefined ? remoteSchool.per_learner_rate_override : (existing?.perLearnerRateOverride ?? null),
        initial_academic_year: remoteSchool.initial_academic_year || existing?.initial_academic_year || '',
        initial_term: remoteSchool.initial_term || existing?.initial_term || '',
        first_term_free_terminated: remoteSchool.first_term_free_terminated !== undefined ? remoteSchool.first_term_free_terminated : (existing?.first_term_free_terminated || false),
        logoUrl: finalLogoUrl,
        logoBlob: cachedLogoBlob || existing?.logoBlob || null,
        currentAcademicYear: remoteSchool.current_academic_year || existing?.currentAcademicYear || '',
        currentTerm: remoteSchool.current_term || existing?.currentTerm || 'Term 1',
        vacationDate: remoteSchool.vacation_date || existing?.vacationDate || '',
        nextTermBegins: remoteSchool.next_term_begins || existing?.nextTermBegins || '',
        phone: remoteSchool.phone || existing?.phone || '',
        email: remoteSchool.email || existing?.email || '',
        wallet_balance: remoteSchool.wallet_balance !== undefined ? Number(remoteSchool.wallet_balance) : (existing?.wallet_balance || 0),
        walletBalance: remoteSchool.wallet_balance !== undefined ? Number(remoteSchool.wallet_balance) : (existing?.walletBalance || 0),
        is_first_term_free: remoteSchool.is_first_term_free !== undefined ? remoteSchool.is_first_term_free : existing?.is_first_term_free
      };
      if (!existing || hasChanged(existing, mapped, ['name', 'schoolType', 'school_category', 'per_learner_rate_override', 'perLearnerRateOverride', 'initial_academic_year', 'initial_term', 'first_term_free_terminated', 'currentAcademicYear', 'currentTerm', 'vacationDate', 'nextTermBegins', 'motto', 'logoUrl', 'logoBlob', 'district', 'region', 'circuit', 'phone', 'email', 'wallet_balance', 'walletBalance', 'is_first_term_free'])) {
        await db.schools.put(mapped);
      }
    }
  } catch (err) { console.error('[SyncDown] School info sync failed:', err); }

  // ── 1. Classes ──────────────────────────────────────────────────────────────
  try {
    const { data: remoteClasses, error } = await supabase
      .from('report_classes').select('*').eq('school_id', schoolId);

    if (!error && remoteClasses) {
      const localClasses = await db.classes.where('schoolId').equals(schoolId).toArray();
      const remoteIds = new Set(remoteClasses.map(rc => rc.id));
      const remoteNames = new Set(remoteClasses.map(rc => rc.name?.toLowerCase().trim()));
      const pendingClassDeleteItems = await db.outbox
        .filter(o => o.table === 'report_classes' && o.operation === 'delete' && (o.status === 'pending' || o.status === 'processing'))
        .toArray();
      const pendingClassDeleteBlob = pendingClassDeleteItems.map(o => o.payload || '').join(' ');

      // Self-heal stale local tombstones: if a class is confirmed alive in Supabase with NO pending delete in outbox, clear tombstone
      for (const rc of remoteClasses) {
        if (resurrectionGuard.isDeleted('class', rc.id, rc.name) && !pendingClassDeleteBlob.includes(String(rc.id))) {
          resurrectionGuard.unmarkDeleted('class', rc.id, rc.name);
        }
      }

      // 1. 2-Way Purge Pass: Remove local classes that no longer exist remotely or have a pending delete
      for (const lc of localClasses) {
        if (resurrectionGuard.isDeleted('class', lc.id, lc.name)) {
          await db.classes.delete(lc.id);
          continue;
        }
        if (!remoteIds.has(lc.id) && !remoteNames.has(lc.name?.toLowerCase().trim())) {
          const hasPendingInsert = await db.outbox
            .filter(o => o.table === 'report_classes' && o.operation === 'insert' && (o.payload.includes(String(lc.name)) || o.payload.includes(String(lc.id))))
            .first();
          if (!hasPendingInsert) {
            console.log(`[SyncDown] Purging remotely deleted class "${lc.name}" (${lc.id})`);
            await db.classes.delete(lc.id);
          }
        }
      }

      // 2. Upsert Pass with Resurrection Guard
      for (const rc of remoteClasses) {
        if (resurrectionGuard.isDeleted('class', rc.id, rc.name)) {
          continue;
        }

        // Only remap by name when localByName was an offline-only temporary ID (NOT another valid remote class ID!)
        const localByName = localClasses.find(
          c => !remoteIds.has(c.id) && c.name && c.name.toLowerCase().trim() === rc.name.toLowerCase().trim()
        );

        if (localByName && localByName.id !== rc.id) {
          // Offline local ID mismatch — reconcile temporary local ID to remote ID
          const oldId = localByName.id;
          const newId = rc.id;
          localByName.id = newId;
          console.log(`[SyncDown] Reconciling offline class "${rc.name}" (${oldId} → ${newId})`);

          const relLearners = await db.learners
            .where('currentClassId').equals(oldId)
            .filter(l => String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId))
            .toArray();
          for (const l of relLearners) await db.learners.update(l.id, { currentClassId: newId, synced: false });

          const relScores = await db.scores
            .where('classId').equals(oldId)
            .filter(s => String(s.schoolId) === String(schoolId) || String(s.school_id || '') === String(schoolId))
            .toArray();
          for (const s of relScores) await db.scores.update(s.id, { classId: newId });

          const relAssigns = await db.teacherAssignments
            .where('classId').equals(oldId)
            .filter(a => String(a.schoolId) === String(schoolId) || String(a.school_id || '') === String(schoolId))
            .toArray();
          for (const a of relAssigns) await db.teacherAssignments.update(a.id, { classId: newId });

          await db.classes.delete(oldId);
          await db.classes.put({
            id: newId, schoolId: rc.school_id,
            name: rc.name, teachingMode: rc.teaching_mode, createdAt: rc.created_at
          });

        } else {
          const localById = await db.classes.get(rc.id);
          if (!localById) {
            await db.classes.put({
              id: rc.id, schoolId: rc.school_id,
              name: rc.name, teachingMode: rc.teaching_mode, createdAt: rc.created_at
            });
          } else if (hasChanged(localById, { name: rc.name, teachingMode: rc.teaching_mode }, ['name', 'teachingMode'])) {
            await db.classes.update(rc.id, { name: rc.name, teachingMode: rc.teaching_mode });
          }
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Classes sync failed:', err); }

  // ── 2. Subjects ─────────────────────────────────────────────────────────────
  try {
    const { data: remoteSubjects, error } = await supabase
      .from('report_subjects').select('*').eq('school_id', schoolId);

    if (!error && remoteSubjects) {
      const localSubjects = await db.subjects.where('schoolId').equals(schoolId).toArray();
      const remoteIds = new Set(remoteSubjects.map(rs => rs.id));
      const remoteNames = new Set(remoteSubjects.map(rs => rs.name?.toLowerCase().trim()));
      const pendingSubDeleteItems = await db.outbox
        .filter(o => o.table === 'report_subjects' && o.operation === 'delete' && (o.status === 'pending' || o.status === 'processing'))
        .toArray();
      const pendingSubDeleteBlob = pendingSubDeleteItems.map(o => o.payload || '').join(' ');

      // Self-heal stale local tombstones when subject is confirmed alive in Supabase with no pending delete
      for (const rs of remoteSubjects) {
        if (resurrectionGuard.isDeleted('subject', rs.id, rs.name) && !pendingSubDeleteBlob.includes(String(rs.id))) {
          resurrectionGuard.unmarkDeleted('subject', rs.id, rs.name);
        }
      }

      // 1. 2-Way Purge Pass: Remove local subjects that no longer exist remotely or have a pending delete
      for (const ls of localSubjects) {
        if (resurrectionGuard.isDeleted('subject', ls.id, ls.name)) {
          await db.subjects.delete(ls.id);
          continue;
        }
        if (!remoteIds.has(ls.id) && !remoteNames.has(ls.name?.toLowerCase().trim())) {
          const hasPendingInsert = await db.outbox
            .filter(o => o.table === 'report_subjects' && o.operation === 'insert' && (o.payload.includes(String(ls.name)) || o.payload.includes(String(ls.id))))
            .first();
          if (!hasPendingInsert) {
            console.log(`[SyncDown] Purging remotely deleted subject "${ls.name}" (${ls.id})`);
            await db.subjects.delete(ls.id);
          }
        }
      }

      // 2. Upsert Pass with Resurrection Guard
      for (const rs of remoteSubjects) {
        if (resurrectionGuard.isDeleted('subject', rs.id, rs.name)) {
          continue;
        }

        // Only remap by name when localByName was an offline-only temporary ID (NOT another valid remote subject ID!)
        const localByName = localSubjects.find(
          s => !remoteIds.has(s.id) && s.name && s.name.toLowerCase().trim() === rs.name.toLowerCase().trim()
        );

        if (localByName && localByName.id !== rs.id) {
          const oldId = localByName.id; const newId = rs.id;
          localByName.id = newId;
          console.log(`[SyncDown] Reconciling offline subject "${rs.name}" (${oldId} → ${newId})`);

          const relScores = await db.scores.where('subjectId').equals(oldId).toArray();
          for (const s of relScores) await db.scores.update(s.id, { subjectId: newId });

          const relAssigns = await db.teacherAssignments.where('subjectId').equals(oldId).toArray();
          for (const a of relAssigns) await db.teacherAssignments.update(a.id, { subjectId: newId });

          await db.subjects.delete(oldId);
          await db.subjects.put({ id: newId, schoolId: rs.school_id, name: rs.name, createdAt: rs.created_at });

        } else {
          const localById = await db.subjects.get(rs.id);
          if (!localById) {
            await db.subjects.put({ id: rs.id, schoolId: rs.school_id, name: rs.name, createdAt: rs.created_at });
          } else if (localById.name !== rs.name) {
            await db.subjects.update(rs.id, { name: rs.name });
          }
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Subjects sync failed:', err); }

  // ── 3. Class-Subject Mappings ────────────────────────────────────────────────
  try {
    const { data: classSubsData, error, isComplete: csComplete } = await fetchAllPaginated(() =>
      supabase.from('report_class_subjects').select('*').eq('school_id', schoolId)
    );

    if (!error && classSubsData) {
      const existing = await db.classSubjects.where('schoolId').equals(schoolId).toArray();
      const remoteIds = new Set(classSubsData.map(cs => cs.id));
      const pendingCsOutbox = await db.outbox
        .filter(o => o.table === 'report_class_subjects' && (o.status === 'pending' || o.status === 'processing'))
        .count();

      const pendingCsDeleteItems = await db.outbox
        .filter(o => o.table === 'report_class_subjects' && o.operation === 'delete' && (o.status === 'pending' || o.status === 'processing'))
        .toArray();
      const pendingCsDeleteBlob = pendingCsDeleteItems.map(o => o.payload || '').join(' ');

      for (const cs of classSubsData) {
        if (
          resurrectionGuard.isDeleted('class_subject', cs.id) &&
          !pendingCsDeleteBlob.includes(String(cs.id)) &&
          !pendingCsDeleteBlob.includes(String(cs.class_id)) &&
          !pendingCsDeleteBlob.includes(String(cs.subject_id))
        ) {
          resurrectionGuard.unmarkDeleted('class_subject', cs.id);
        }
      }

      // Guard against empty-response RLS blips wiping all local classSubjects
      const allowRemoteAbsencePurge = csComplete && pendingCsOutbox === 0 && (classSubsData.length > 0 || existing.length <= 1);

      // 1. Remove mappings explicitly tombstoned or confirmed deleted on remote
      for (const e of existing) {
        if (resurrectionGuard.isDeleted('class_subject', e.id, e.supabaseId) ||
            resurrectionGuard.isDeleted('class', e.classId) ||
            resurrectionGuard.isDeleted('subject', e.subjectId)) {
          await db.classSubjects.delete(e.id);
          continue;
        }
        if (e.synced === false) continue;
        if (allowRemoteAbsencePurge && e.supabaseId && !remoteIds.has(e.supabaseId)) {
          await db.classSubjects.delete(e.id);
        }
      }

      // 2. Clean up local duplicate rows for the same class & subject
      const currentList = await db.classSubjects.where('schoolId').equals(schoolId).toArray();
      const seenCombinations = new Map();
      for (const item of currentList) {
        const key = `${item.classId}_${item.subjectId}`;
        if (seenCombinations.has(key)) {
          const prev = seenCombinations.get(key);
          if (item.supabaseId && !prev.supabaseId) {
            await db.classSubjects.delete(prev.id);
            seenCombinations.set(key, item);
          } else {
            await db.classSubjects.delete(item.id);
          }
        } else {
          seenCombinations.set(key, item);
        }
      }

      // 3. Reconcile with remote items
      for (const cs of classSubsData) {
        if (resurrectionGuard.isDeleted('class_subject', cs.id) ||
            resurrectionGuard.isDeleted('class', cs.class_id) ||
            resurrectionGuard.isDeleted('subject', cs.subject_id)) {
          continue;
        }

        const key = `${cs.class_id}_${cs.subject_id}`;
        const local = seenCombinations.get(key);

        if (local) {
          if (!local.supabaseId || local.supabaseId !== cs.id || !local.synced) {
            await db.classSubjects.update(local.id, { supabaseId: cs.id, synced: true });
          }
        } else {
          await db.classSubjects.put({
            supabaseId: cs.id, schoolId: cs.school_id,
            classId: Number(cs.class_id), subjectId: Number(cs.subject_id), synced: true
          });
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Class-subject mappings sync failed:', err); }

  // ── 4a. Staff & Teacher Profiles (Full Pre-Cache for Offline Login) ────────
  try {
    const { data: staffData, error } = await supabase
      .from('report_profiles').select('*').eq('school_id', schoolId);

    if (!error && staffData) {
      const remoteIds = new Set(staffData.map(p => p.id));
      const localStaff = await db.profiles
        .where('schoolId').equals(schoolId)
        .toArray();

      // Remove local profiles no longer in remote or marked deleted (guard pending outbox inserts)
      for (const ls of localStaff) {
        if (resurrectionGuard.isDeleted('teacher', ls.id) || resurrectionGuard.isDeleted('profile', ls.id)) {
          await db.profiles.delete(ls.id);
          continue;
        }
        if (!remoteIds.has(ls.id)) {
          const hasPendingInsert = await db.outbox
            .filter(o => o.table === 'report_profiles' && o.operation === 'insert' && o.payload.includes(ls.id))
            .first();
          if (!hasPendingInsert) await db.profiles.delete(ls.id);
        }
      }

      // Upsert with smart diff, preserving offline authentication password hashes and caching signatures
      for (const p of staffData) {
        if (resurrectionGuard.isDeleted('teacher', p.id) || resurrectionGuard.isDeleted('profile', p.id)) {
          continue;
        }

        const local = await db.profiles.get(p.id);
        const signatureUrlChanged = navigator.onLine && p.signature_url && p.signature_url !== local?.signatureUrl;
        let signatureBlob = local?.signature instanceof Blob ? local.signature : null;
        if (signatureUrlChanged) {
          const downloaded = await downloadImageAsBlob(p.signature_url).catch(() => null);
          signatureBlob = downloaded || signatureBlob;
        } else if (!p.signature_url) {
          signatureBlob = null;
        }

        const mapped = {
          id: p.id,
          schoolId: p.school_id,
          fullName: p.full_name,
          role: p.role,
          staffId: p.staff_id,
          email: p.email,
          signatureUrl: p.signature_url || null,
          signature: signatureBlob,
          passwordHash: local?.passwordHash || null,
          passwordSalt: local?.passwordSalt || null,
          lastLogin: local?.lastLogin || null
        };
        if (!local || hasChanged(local, mapped, ['fullName', 'role', 'staffId', 'email', 'signatureUrl']) || signatureUrlChanged) {
          await db.profiles.put(mapped);
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Staff profiles sync failed:', err); }

  // ── 4b. Teacher Assignments ──────────────────────────────────────────────────
  try {
    const { data: assignData, error } = await supabase
      .from('report_teacher_assignments')
      .select('*')
      .eq('school_id', schoolId);

    if (!error && assignData) {
      const remoteIds = new Set(assignData.map(a => a.id));
      const localAssigns = await db.teacherAssignments
        .filter(a => String(a.schoolId || a.school_id || '') === String(schoolId))
        .toArray();

      // Remove stale local assignments that exist locally with a supabaseId no longer in remote or marked deleted
      for (const la of localAssigns) {
        if (resurrectionGuard.isDeleted('assignment', la.id, la.supabaseId) ||
            resurrectionGuard.isDeleted('teacher', la.teacherId) ||
            resurrectionGuard.isDeleted('class', la.classId)) {
          await db.teacherAssignments.delete(la.id);
          continue;
        }
        if (la.supabaseId && !remoteIds.has(la.supabaseId)) {
          await db.teacherAssignments.delete(la.id);
        }
      }

      // Add/update with smart diff
      for (const a of assignData) {
        if (resurrectionGuard.isDeleted('assignment', a.id) ||
            resurrectionGuard.isDeleted('teacher', a.teacher_id) ||
            resurrectionGuard.isDeleted('class', a.class_id)) {
          continue;
        }

        const local = localAssigns.find(la => la.supabaseId === a.id);
        const mapped = {
          supabaseId: a.id,
          schoolId: a.school_id,
          teacherId: a.teacher_id,
          classId: Number(a.class_id),
          subjectId: a.subject_id ? Number(a.subject_id) : null,
          termId: a.term_id ? Number(a.term_id) : null,
          synced: true
        };
        if (!local) {
          await db.teacherAssignments.put(mapped);
        } else if (hasChanged(local, mapped, ['teacherId', 'classId', 'subjectId', 'termId'])) {
          await db.teacherAssignments.update(local.id, mapped);
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Teacher assignments sync failed:', err); }

  // ── 5. Learners ──────────────────────────────────────────────────────────────
  try {
    const { data: rawRemoteLearners, error, isComplete: learnersPullComplete } = await fetchAllPaginated(() =>
      supabase.from('report_learners').select('*').eq('school_id', schoolId)
    );

    if (!error && rawRemoteLearners) {
      // 1. Group duplicate remote learners safely WITHOUT deleting cloud rows (report_scores has ON DELETE CASCADE on learner_id!).
      //    Instead, preserve all secondary remote UUIDs in `aliasSupabaseIds` so scores recorded under any duplicate UUID still match.
      const remoteLearners = [];
      const remoteRegMap = new Map();
      const remoteNameClassMap = new Map();

      for (const rl of rawRemoteLearners) {
        if (!rl || !rl.id) continue;
        const regKey = rl.reg_number ? String(rl.reg_number).trim().toUpperCase() : null;
        const nameClassKey = `${(rl.full_name || '').trim().toLowerCase()}_${rl.class_id || ''}`;

        if (regKey && remoteRegMap.has(regKey)) {
          const primary = remoteRegMap.get(regKey);
          primary._aliasIds = Array.from(new Set([...(primary._aliasIds || []), rl.id]));
          continue;
        }
        if (!regKey && nameClassKey && remoteNameClassMap.has(nameClassKey)) {
          const primary = remoteNameClassMap.get(nameClassKey);
          primary._aliasIds = Array.from(new Set([...(primary._aliasIds || []), rl.id]));
          continue;
        }

        rl._aliasIds = [rl.id];
        if (regKey) remoteRegMap.set(regKey, rl);
        if (nameClassKey) remoteNameClassMap.set(nameClassKey, rl);
        remoteLearners.push(rl);
      }

      // Fetch all local learners for this school (type-safe check on string/number schoolId)
      const allLocal = await db.learners.filter(l => 
        String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId)
      ).toArray();

      const remoteSupabaseIds = new Set(remoteLearners.map(r => r.id));
      const remoteRegNumbers = new Set(remoteLearners.map(r => String(r.reg_number || '').trim().toUpperCase()).filter(Boolean));

      // Check if this client has any pending outbox inserts/updates for learners
      const pendingOutboxLearners = await db.outbox
        .filter(o => o.table === 'report_learners')
        .toArray();
      const pendingPayloads = pendingOutboxLearners.map(o => o.payload || '').join(' ');

      // 2. Local Self-Healing Deduplication pass:
      // Uses SEPARATE index maps for supabaseId and regNumber so that cross-key
      // collisions are caught. Without this fix, a record pulled from cloud (with
      // supabaseId → key "SUB_uuid") and the original locally-registered copy (no
      // supabaseId → key "REG_STU001") get different keys, both survive, and the
      // learner appears duplicated on screen.
      const localBySupaId = new Map();  // supabaseId  → record
      const localByReg    = new Map();  // regNumber   → record
      const localByKey    = new Map();  // legacy key  → record (kept for compat)
      const duplicateLocalsToDelete = [];

      for (const l of allLocal) {
        if (typeof l.id === 'string' || !l.id) {
          duplicateLocalsToDelete.push({ id: l.id, reason: 'invalid_id' });
          continue;
        }

        const lReg        = l.regNumber  ? String(l.regNumber).trim().toUpperCase() : null;
        const lSupabaseId = l.supabaseId ? String(l.supabaseId)                     : null;
        const lNameClass  = `${(l.fullName || '').trim().toLowerCase()}_${l.currentClassId || ''}`;
        const dedupKey    = lSupabaseId  ? `SUB_${lSupabaseId}` : (lReg ? `REG_${lReg}` : `NC_${lNameClass}`);

        // Cross-key collision: find any existing record that shares supabaseId OR regNumber,
        // even if it was previously indexed under a different key family.
        let collidingPrimary = null;
        if (lSupabaseId && localBySupaId.has(lSupabaseId)) {
          collidingPrimary = localBySupaId.get(lSupabaseId);
        }
        if (!collidingPrimary && lReg && localByReg.has(lReg)) {
          collidingPrimary = localByReg.get(lReg);
        }
        if (!collidingPrimary && localByKey.has(dedupKey)) {
          collidingPrimary = localByKey.get(dedupKey);
        }

        if (collidingPrimary) {
          // Determine which record is more authoritative
          const primaryScore = (collidingPrimary.supabaseId ? 10 : 0) + (collidingPrimary.photo ? 5 : 0) + (collidingPrimary.regNumber ? 2 : 0);
          const currentScore = (l.supabaseId               ? 10 : 0) + (l.photo               ? 5 : 0) + (l.regNumber               ? 2 : 0);

          if (currentScore > primaryScore) {
            duplicateLocalsToDelete.push({ primaryId: l.id, duplicateId: collidingPrimary.id, primaryRecord: l, duplicateRecord: collidingPrimary });
            // Promote current record to primary in all maps
            if (lSupabaseId) localBySupaId.set(lSupabaseId, l);
            if (lReg)        localByReg.set(lReg, l);
            localByKey.set(dedupKey, l);
          } else {
            duplicateLocalsToDelete.push({ primaryId: collidingPrimary.id, duplicateId: l.id, primaryRecord: collidingPrimary, duplicateRecord: l });
          }
        } else {
          // Register all of this record's unique identifiers
          if (lSupabaseId) localBySupaId.set(lSupabaseId, l);
          if (lReg)        localByReg.set(lReg, l);
          localByKey.set(dedupKey, l);
        }
      }

      // Merge and re-link scores/summaries for duplicate locals
      for (const item of duplicateLocalsToDelete) {
        if (item.duplicateId && item.primaryId) {
          const canonicalTargetLearnerId = item.primaryRecord?.supabaseId || item.primaryId;
          console.log(`[SyncDown] Merging duplicate local learner ${item.duplicateRecord?.fullName} (${item.duplicateId} → ${canonicalTargetLearnerId})`);
          // Re-link scores
          const scoresToRelink = await db.scores.filter(s => String(s.learnerId) === String(item.duplicateId)).toArray();
          for (const sc of scoresToRelink) {
            await db.scores.update(sc.id, { learnerId: canonicalTargetLearnerId });
          }
          // Re-link report summaries
          const summariesToRelink = await db.reportSummaries.filter(sm => String(sm.learnerId) === String(item.duplicateId)).toArray();
          for (const sm of summariesToRelink) {
            await db.reportSummaries.update(sm.id, { learnerId: canonicalTargetLearnerId });
          }
          // Delete duplicate
          await db.learners.delete(item.duplicateId);
        } else if (item.id) {
          await db.learners.delete(item.id);
        }
      }

      // Refresh remaining local records after local deduplication
      const remainingLocal = await db.learners.filter(l => 
        String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId)
      ).toArray();

      // 3. Safe Cleanup pass — remove records that were explicitly deleted on cloud
      // NEVER delete records on an incomplete/truncated pull, on an empty-RLS blip, or if unsynced scores exist!
      const allowLearnerPurge = learnersPullComplete && (remoteLearners.length > 0 || remainingLocal.length <= 1);
      for (const l of remainingLocal) {
        const cleanReg = l.regNumber ? String(l.regNumber).trim().toUpperCase() : '';
        const isLocallyPending = !l.synced ||
                                 pendingPayloads.includes(String(l.regNumber)) ||
                                 pendingPayloads.includes(String(l.fullName)) ||
                                 (l.supabaseId && pendingPayloads.includes(String(l.supabaseId)));

        const existsOnRemote = (l.supabaseId && remoteSupabaseIds.has(l.supabaseId)) ||
                               (cleanReg && remoteRegNumbers.has(cleanReg));

        const explicitlyDeleted = resurrectionGuard.isDeleted('learner', l.id, l.supabaseId) ||
                                  (cleanReg && resurrectionGuard.isDeleted('learner', l.supabaseId, cleanReg));

        if (!existsOnRemote && !isLocallyPending && l.supabaseId && l.synced && (allowLearnerPurge || explicitlyDeleted)) {
          // Never destroy unsynced local scores belonging to this learner
          const hasUnsyncedScores = await db.scores
            .filter(s => s.synced === false && (String(s.learnerId) === String(l.id) || String(s.learnerId) === String(l.supabaseId)))
            .count();
          if (hasUnsyncedScores > 0) {
            console.warn(`[SyncDown] Skipping purge of learner ${l.fullName} — has ${hasUnsyncedScores} unsynced local score(s).`);
            continue;
          }

          console.log(`[SyncDown] Purging deleted learner from portal: ${l.fullName} (${l.regNumber || l.id})`);

          await db.scores
            .filter(s => String(s.learnerId) === String(l.id) || String(s.learnerId) === String(l.supabaseId))
            .delete();
          await db.reportSummaries
            .filter(s => String(s.learnerId) === String(l.id) || String(s.learnerId) === String(l.supabaseId))
            .delete();

          await db.learners.delete(l.id);
        }
      }

      // 4. Upsert pass — add new or update changed learners with full fields
      for (const rl of remoteLearners) {
        // Resurrection guard (self-heal stale local tombstone if learner is live in Supabase with no pending delete)
        const isPendingDelete = await db.outbox
          .filter(o => o.table === 'report_learners' && o.operation === 'delete' &&
            (o.payload.includes(rl.id) || (rl.reg_number && o.payload.includes(rl.reg_number))))
          .first();
        const inlineDeletedQueue = JSON.parse(localStorage.getItem('pending_deleted_learners') || '[]');
        if (isPendingDelete || inlineDeletedQueue.includes(rl.id)) continue;
        if (resurrectionGuard.isDeleted('learner', rl.id, rl.reg_number)) {
          resurrectionGuard.unmarkDeleted('learner', rl.id, rl.reg_number);
        }

        const cleanRemoteReg = rl.reg_number ? String(rl.reg_number).trim().toUpperCase() : '';

        // Find local record: strictly within the current school to avoid cross-tenant mutation!
        let local = await db.learners.filter(l => 
          l.supabaseId === rl.id &&
          (String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId))
        ).first();

        if (!local && cleanRemoteReg) {
          const byReg = await db.learners.filter(l => 
            l.regNumber && String(l.regNumber).trim().toUpperCase() === cleanRemoteReg &&
            (String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId))
          ).toArray();
          if (byReg.length > 0) {
            const nameMatch = byReg.find(
              l => l.fullName?.trim().toLowerCase() === rl.full_name?.trim().toLowerCase()
            );
            local = nameMatch || byReg[0];
          }
        }
        if (!local && rl.full_name) {
          const byName = await db.learners.filter(l =>
            l.fullName?.trim().toLowerCase() === rl.full_name?.trim().toLowerCase() &&
            (String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId))
          ).toArray();
          if (byName.length > 0) {
            local = byName.find(l => !l.supabaseId) || byName[0];
          }
        }

        const remoteFields = {
          schoolId: schoolId,
          regNumber: rl.reg_number || '',
          fullName: rl.full_name || '',
          gender: rl.gender || 'Male',
          ghanaianLanguage: rl.ghanaian_language || 'twi',
          currentClassId: rl.class_id ? Number(rl.class_id) : (local?.currentClassId || null),
          status: rl.status || 'Active',
          guardianName: rl.guardian_name || '',
          guardianRelation: rl.guardian_relation || '',
          guardianContact1: rl.guardian_contact_1 || rl.guardian_phone || '',
          guardianContact2: rl.guardian_contact_2 || '',
          guardianProfession: rl.guardian_profession || '',
          guardianLocation: rl.guardian_location || '',
          excludeFromPdf: !!rl.exclude_from_pdf,
          photoUrl: rl.photo_url || null,
          synced: true,
          supabaseId: rl.id,
          aliasSupabaseIds: Array.from(new Set([rl.id, ...(rl._aliasIds || []), ...(local?.aliasSupabaseIds || [])].filter(Boolean))),
          updatedAt: rl.updated_at || new Date().toISOString(),
          createdAt: rl.created_at || new Date().toISOString()
        };

        if (!local) {
          // New learner — download photo blob for offline caching
          let photoBlobCache = null;
          if (navigator.onLine && rl.photo_url) {
            photoBlobCache = await downloadImageAsBlob(rl.photo_url).catch(() => null);
          }
          await db.learners.add({
            ...remoteFields,
            photo: photoBlobCache
          });

        } else {
          // Existing learner — smart diff; re-download photo only if URL changed

          // ── Dirty guard: if there are pending outbox entries for this learner, skip
          //    overwriting locally-edited fields. Only patch safe read-only metadata
          //    (supabaseId, photoUrl) so the sync engine can use the UUID.
          const hasPendingOutbox = await db.outbox
            .filter(o =>
              (o.table === 'report_learners') &&
              (o.status === 'pending' || o.status === 'processing') &&
              (o.payload.includes(rl.id) || (rl.reg_number && o.payload.includes(rl.reg_number)))
            )
            .first();

          if (hasPendingOutbox) {
            // Patch only the safe metadata fields — do NOT overwrite locally-edited data
            const safePatch = {};
            if (rl.id && local.supabaseId !== rl.id) safePatch.supabaseId = rl.id;
            if (rl.photo_url && local.photoUrl !== rl.photo_url) safePatch.photoUrl = rl.photo_url;
            if (Object.keys(safePatch).length > 0) {
              await db.learners.update(local.id, safePatch);
            }
            console.log(`[SyncDown] Dirty guard: skipped full overwrite of learner "${local.fullName}" (${local.regNumber}) — pending outbox item exists.`);
          } else {
            const fieldsChanged = hasChanged(local, remoteFields, [
              'regNumber', 'fullName', 'gender', 'ghanaianLanguage', 'currentClassId', 
              'status', 'guardianName', 'guardianRelation', 'guardianContact1', 'guardianContact2',
              'guardianProfession', 'guardianLocation', 'photoUrl', 'supabaseId', 'aliasSupabaseIds', 'synced', 'excludeFromPdf'
            ]);
            const photoUrlChanged = navigator.onLine && rl.photo_url && rl.photo_url !== local.photoUrl;

            if (fieldsChanged || photoUrlChanged) {
              let photoBlobCache = local.photo instanceof Blob ? local.photo : null;
              if (photoUrlChanged) {
                const downloaded = await downloadImageAsBlob(rl.photo_url).catch(() => null);
                photoBlobCache = downloaded || (local.photo instanceof Blob ? local.photo : null);
              } else if (!rl.photo_url) {
                photoBlobCache = null;
              }
              await db.learners.update(local.id, { 
                ...remoteFields, 
                photo: photoBlobCache 
              });
            }
          }
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Learners sync failed:', err); }

  // ── 6. Scores (Full School Paginated Pull + Dirty Guard + Period Fallback Normalization) ──
  try {
    const school = await db.schools.get(schoolId);
    const fallbackYear = normalizeAcademicYear(school?.currentAcademicYear) || '2025/2026';
    const fallbackTerm = normalizeTerm(school?.currentTerm) || 'Term 1';

    // Do NOT restrict by PostgREST `.in('academic_year', ...)` because legacy/unnormalized rows
    // (e.g. null academic_year, spaces "2025 / 2026", hyphens "2025-2026") would be dropped before JS normalization.
    const { data: cloudScores, error, isComplete: scoresPullComplete } = await fetchAllPaginated(() =>
      supabase.from('report_scores').select('*').eq('school_id', schoolId)
    );

    if (cloudScores && !error) {
      // Preload local learners, subjects, classes & pending score outbox payloads once to avoid O(N^2) IndexedDB scans
      const [schoolLearners, schoolSubjects, schoolClasses, pendingScoreOutbox] = await Promise.all([
        db.learners.filter(l => String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId)).toArray(),
        db.subjects.where('schoolId').equals(schoolId).toArray(),
        db.classes.where('schoolId').equals(schoolId).toArray(),
        db.outbox.where('status').anyOf(['pending', 'processing', 'failed']).filter(o => o.table === 'report_scores').toArray()
      ]);

      const canonicalLearnerMap = buildLearnerCanonicalMap(schoolLearners, schoolClasses);
      const allIdsByCanonicalLearner = new Map();
      for (const l of schoolLearners) {
        const keys = Array.from(getLearnerKeySet(l));
        const canon = keys.map(k => canonicalLearnerMap.get(k)).find(Boolean);
        if (canon) {
          if (!allIdsByCanonicalLearner.has(canon)) allIdsByCanonicalLearner.set(canon, new Set());
          const s = allIdsByCanonicalLearner.get(canon);
          keys.forEach(k => s.add(k));
        }
      }
      const outboxPayloadsBlob = pendingScoreOutbox.map(o => o.payload || '').join(' ');

      for (const cs of cloudScores) {
        if (!cs?.learner_id || !cs?.subject_id) continue;
        const csLidStr = String(cs.learner_id);
        const canonLid = canonicalLearnerMap.get(csLidStr);
        const candidateLearnerIds = canonLid && allIdsByCanonicalLearner.has(canonLid)
          ? allIdsByCanonicalLearner.get(canonLid)
          : new Set([csLidStr]);
        const cleanTerm = resolveScoreTerm(cs.term, fallbackTerm);
        const cleanYear = resolveScoreAcademicYear(cs.academic_year, fallbackYear);

        const matchingLocals = await db.scores
          .where('schoolId').equals(String(schoolId))
          .filter(s =>
            (String(s.learnerId) === csLidStr || candidateLearnerIds.has(String(s.learnerId))) &&
            (String(s.subjectId) === String(cs.subject_id) || (!Number.isNaN(Number(s.subjectId)) && !Number.isNaN(Number(cs.subject_id)) && Number(s.subjectId) === Number(cs.subject_id))) &&
            termsMatch(resolveScoreTerm(s.term, fallbackTerm), cleanTerm) &&
            yearsMatch(resolveScoreAcademicYear(s.academicYear, fallbackYear), cleanYear)
          )
          .toArray();

        const existing = matchingLocals[0] || null;
        const anyLocalUnsynced = matchingLocals.some(m => m.synced === false);
        const hasPendingOutbox = anyLocalUnsynced || (
          pendingScoreOutbox.length > 0 &&
          outboxPayloadsBlob.includes(String(cs.learner_id)) &&
          outboxPayloadsBlob.includes(String(cs.subject_id))
        );

        const entry = {
          learnerId: cs.learner_id,
          classId: cs.class_id,
          subjectId: cs.subject_id,
          caScores: normalizeCaScores(cs.ca_scores),
          examScore: cs.exam_score !== null && cs.exam_score !== undefined ? cs.exam_score : '',
          classScore: cs.class_score ?? 0,
          totalScore: cs.total_score ?? 0,
          grade: cs.grade || '',
          remark: cs.remark || '',
          isSubmitted: cs.is_submitted || false,
          termId: null,
          term: cleanTerm,
          academicYear: cleanYear,
          schoolId: cs.school_id || schoolId,
          updatedAt: cs.updated_at,
          synced: true
        };

        if (!existing) {
          await db.scores.add(entry);
        } else if (shouldCloudOverwriteLocal(existing, cs, hasPendingOutbox)) {
          await db.scores.update(existing.id, entry);
          if (matchingLocals.length > 1) {
            await db.scores.bulkDelete(matchingLocals.slice(1).map(m => m.id));
          }
        }
      }

      // Auto-recover & upload stranded local teacher scores (even if previously marked synced: true)
      if (scoresPullComplete) {
        const allLocalSchoolScores = await db.scores.where('schoolId').equals(String(schoolId)).toArray();
        const strandedLocalScores = findStrandedLocalScores(
          allLocalSchoolScores,
          cloudScores,
          schoolLearners,
          schoolSubjects,
          schoolClasses
        );
        if (strandedLocalScores.length > 0) {
          const falselySyncedIds = strandedLocalScores
            .filter(s => s.synced !== false && s.id !== undefined)
            .map(s => s.id);
          if (falselySyncedIds.length > 0) {
            console.log(`[SyncDown] 🔄 Recovering ${falselySyncedIds.length} stranded local score(s) missing from cloud — queueing for automatic upload...`);
            await db.scores.where('id').anyOf(falselySyncedIds).modify({ synced: false });
          }
          await sweepUnsyncedScoresToOutbox(String(schoolId));
          drainOutbox();
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Scores sync failed:', err); }

  // ── 6b. Report Summaries (Full Paginated Pull + Dirty Guard) ────────────────
  try {
    const { data: cloudSummaries, error } = await fetchAllPaginated(() =>
      supabase.from('report_summaries').select('*').eq('school_id', schoolId)
    );

    if (cloudSummaries && !error) {
      for (const rs of cloudSummaries) {
        const existing = await db.reportSummaries
          .where('learnerId').equals(rs.learner_id)
          .filter(s => yearsMatch(s.academicYear, rs.academic_year) && termsMatch(s.term, rs.term))
          .first();

        if (existing && existing.synced === false) {
          if (rs.id && existing.supabaseId !== rs.id) {
            await db.reportSummaries.update(existing.id, { supabaseId: rs.id });
          }
          continue;
        }

        const entry = {
          schoolId: rs.school_id,
          learnerId: rs.learner_id,
          classId: rs.class_id,
          academicYear: normalizeAcademicYear(rs.academic_year),
          term: normalizeTerm(rs.term),
          attendancePresent: rs.attendance_present,
          attendanceTotal: rs.attendance_total,
          conduct: rs.conduct,
          attitude: rs.attitude,
          teacherRemark: rs.teacher_remark,
          headteacherRemark: rs.headteacher_remark,
          promotedTo: rs.promoted_to,
          nextTermBegins: rs.next_term_begins,
          feesOwed: rs.fees_owed,
          nextTermBill: rs.next_term_bill,
          isReleased: rs.is_released || false,
          classAverage: rs.class_average ?? null,
          classRank: rs.class_rank ?? null,
          totalGraded: rs.total_graded ?? 0,
          promotionStatus: rs.promotion_status || 'pending',
          updatedAt: rs.updated_at,
          synced: true,
          supabaseId: rs.id
        };

        if (!existing) {
          await db.reportSummaries.add(entry);
        } else if (hasChanged(existing, entry, [
          'attendancePresent', 'attendanceTotal', 'conduct', 'attitude',
          'teacherRemark', 'headteacherRemark', 'promotedTo', 'feesOwed',
          'nextTermBill', 'isReleased', 'classAverage', 'classRank',
          'promotionStatus', 'supabaseId', 'synced'
        ])) {
          // Dirty guard: don't overwrite if teacher/headteacher has a pending outbox for this summary
          const hasPendingSummaryOutbox = await db.outbox
            .filter(o =>
              o.table === 'report_summaries' &&
              (o.status === 'pending' || o.status === 'processing') &&
              o.payload.includes(rs.learner_id) &&
              o.payload.includes(String(rs.academic_year)) &&
              o.payload.includes(String(rs.term))
            )
            .first();
          if (!hasPendingSummaryOutbox) {
            await db.reportSummaries.update(existing.id, entry);
          } else {
            // Still patch supabaseId so engine can do updates instead of inserts
            if (rs.id && existing.supabaseId !== rs.id) {
              await db.reportSummaries.update(existing.id, { supabaseId: rs.id });
            }
            console.log(`[SyncDown] Dirty guard: skipped overwrite of report_summary for learner ${rs.learner_id} ${rs.term}/${rs.academic_year} — pending outbox item exists.`);
          }
        }
      }

      // Prune local summaries older than allowed years
      // SAFETY: Only prune if we have a valid currentYear AND allowedYears is populated,
      // and never delete summaries that haven't been synced to the cloud yet.
      if (currentYear && currentYear.trim() !== '' && allowedYears.length > 0) {
        await db.reportSummaries
          .where('schoolId').equals(schoolId)
          .filter(s => !allowedYears.includes(s.academicYear) && s.synced !== false)
          .delete();
        console.log(`[SyncDown] Pruned local report summaries older than:`, allowedYears);
      }
    }
  } catch (err) { console.error('[SyncDown] Report summaries sync failed:', err); }

  // ── 7. Global Settings ───────────────────────────────────────────────────────
  try {
    const { data: settingsList, error } = await supabase
      .from('report_settings').select('*').eq('id', schoolId);
    const settingsData = settingsList?.[0];

    if (settingsData && !error) {
      const existing = await db.settings.get('global');
      const mapped = {
        id: 'global',
        caWeight: settingsData.ca_weight, examWeight: settingsData.exam_weight,
        caModel: settingsData.ca_model, caBestNCount: settingsData.ca_best_n || '',
        caBreakdown: settingsData.ca_breakdown || [], gradingScale: settingsData.grading_scale || []
      };
      if (!existing || hasChanged(existing, mapped, ['caWeight', 'examWeight', 'caModel', 'caBestNCount', 'caBreakdown', 'gradingScale'])) {
        await db.settings.put(mapped);
      }
    }
  } catch (err) { console.error('[SyncDown] Settings sync failed:', err); }

  // ── 8. Announcements ─────────────────────────────────────────────────────────
  try {
    const { data: annData, error } = await supabase
      .from('report_announcements').select('*').eq('school_id', schoolId)
      .order('created_at', { ascending: false });

    if (!error && annData) {
      const existing = await db.announcements.where('schoolId').equals(schoolId).toArray();
      const existingIds = new Set(existing.map(a => a.supabaseId));
      const remoteIds = new Set(annData.map(a => a.id));

      // Remove deleted announcements
      for (const e of existing) {
        if (e.supabaseId && !remoteIds.has(e.supabaseId)) await db.announcements.delete(e.id);
      }
      // Add new announcements only
      for (const a of annData) {
        if (!existingIds.has(a.id)) {
          await db.announcements.add({
            title: a.title, content: a.content,
            schoolId: a.school_id, supabaseId: a.id,
            created_at: a.created_at, synced: true
          });
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Announcements sync failed:', err); }

  // ── 9. Payments ──────────────────────────────────────────────────────────────
  try {
    const { data: payData, error } = await supabase
      .from('report_payments').select('*').eq('school_id', schoolId);

    if (!error && payData) {
      const existing = await db.payments.where('schoolId').equals(schoolId).toArray();
      const remoteIds = new Set(payData.map(p => p.id));

      // Remove stale payments
      for (const e of existing) {
        if (e.supabaseId && !remoteIds.has(e.supabaseId)) await db.payments.delete(e.id);
      }
      // Add or update payments (matching unsynced local payments to avoid duplicates)
      for (const p of payData) {
        let local = existing.find(e => e.supabaseId === p.id);
        if (!local) {
          // Match unsynced local payment by details
          local = existing.find(e => 
            !e.supabaseId &&
            e.learnerId === p.learner_id &&
            Number(e.amount) === Number(p.amount) &&
            e.paymentDate === p.payment_date &&
            e.reference === p.reference
          );
        }

        if (!local) {
          await db.payments.add({
            schoolId: p.school_id, learnerId: p.learner_id, academicYear: p.academic_year,
            term: p.term, amount: p.amount, paymentDate: p.payment_date,
            paymentMethod: p.payment_method, reference: p.reference,
            supabaseId: p.id, synced: true
          });
        } else if (!local.supabaseId || !local.synced) {
          await db.payments.update(local.id, { supabaseId: p.id, synced: true });
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Payments sync failed:', err); }

  console.log('[SyncDown] Admin sync complete.');
}


// ─────────────────────────────────────────────────────────────────────────────
// PARENT PORTAL SYNC
// ─────────────────────────────────────────────────────────────────────────────

async function runParentSync({ parent, schoolId, activeSibling, siblings }) {
  if (!navigator.onLine || !parent?.phone_number || !schoolId || !activeSibling) return;
  console.log('[SyncDown] Parent sync start — school:', schoolId);

  // ── 1. School info ───────────────────────────────────────────────────────────
  try {
    const { data: remoteSchoolList, error } = await supabase
      .from('report_schools').select('*').eq('id', schoolId);
    const remoteSchool = remoteSchoolList?.[0];

    if (remoteSchool && !error) {
      const existing = await db.schools.get(schoolId);
      const remoteLogo = remoteSchool.logo_url;
      const isRemoteValid = remoteLogo && typeof remoteLogo === 'string' && !remoteLogo.startsWith('blob:');
      const isLocalValid = existing?.logoUrl && typeof existing.logoUrl === 'string' && !existing.logoUrl.startsWith('blob:');
      const finalLogoUrl = isRemoteValid ? remoteLogo : (isLocalValid ? existing.logoUrl : '');

      let cachedLogoBlob = existing?.logoBlob instanceof Blob ? existing.logoBlob : null;
      if (finalLogoUrl && typeof finalLogoUrl === 'string' && finalLogoUrl.startsWith('http') && (!cachedLogoBlob || finalLogoUrl !== existing?.logoUrl)) {
        try {
          cachedLogoBlob = await downloadImageAsBlob(finalLogoUrl, 400);
        } catch (_) {}
      }

      const mapped = {
        ...existing,
        id: schoolId,
        name: remoteSchool.name || existing?.name || '',
        location: remoteSchool.location || existing?.location || '',
        district: remoteSchool.district || existing?.district || '',
        region: remoteSchool.region || existing?.region || '',
        circuit: remoteSchool.circuit || existing?.circuit || '',
        motto: remoteSchool.motto || existing?.motto || '',
        schoolType: remoteSchool.school_type || remoteSchool.schoolType || existing?.schoolType || 'private',
        logoUrl: finalLogoUrl,
        logoBlob: cachedLogoBlob || existing?.logoBlob || null,
        currentAcademicYear: remoteSchool.current_academic_year || existing?.currentAcademicYear || '',
        currentTerm: remoteSchool.current_term || existing?.currentTerm || 'Term 1',
        vacationDate: remoteSchool.vacation_date || existing?.vacationDate || '',
        nextTermBegins: remoteSchool.next_term_begins || existing?.nextTermBegins || '',
        phone: remoteSchool.phone || existing?.phone || '',
        email: remoteSchool.email || existing?.email || ''
      };
      if (!existing || hasChanged(existing, mapped, ['name', 'schoolType', 'currentAcademicYear', 'currentTerm', 'vacationDate', 'nextTermBegins', 'motto', 'logoUrl', 'logoBlob'])) {
        await db.schools.put(mapped);
      }
    }
  } catch (err) { console.error('[SyncDown] Parent school sync failed:', err); }

  // ── 2. Settings ──────────────────────────────────────────────────────────────
  try {
    const { data: settingsList, error } = await supabase
      .from('report_settings').select('*').eq('id', schoolId);
    const settingsData = settingsList?.[0];

    if (settingsData && !error) {
      const existing = await db.settings.get(schoolId);
      const mapped = {
        id: schoolId, caWeight: settingsData.ca_weight, examWeight: settingsData.exam_weight,
        caModel: settingsData.ca_model, caBestNCount: settingsData.ca_best_n || '',
        caBreakdown: settingsData.ca_breakdown || [], gradingScale: settingsData.grading_scale || []
      };
      if (!existing || hasChanged(existing, mapped, ['caWeight', 'examWeight', 'caModel', 'caBestNCount', 'caBreakdown', 'gradingScale'])) {
        await db.settings.put(mapped);
      }
    }
  } catch (err) { console.error('[SyncDown] Parent settings sync failed:', err); }

  // ── 3. Classes ───────────────────────────────────────────────────────────────
  try {
    const { data: remoteClasses, error } = await supabase
      .from('report_classes').select('*').eq('school_id', schoolId);

    if (remoteClasses && !error) {
      const existing = await db.classes.where('schoolId').equals(schoolId).toArray();
      const existingById = new Map(existing.map(e => [e.id, e]));
      const remoteIds = new Set(remoteClasses.map(rc => rc.id));

      // Remove stale classes
      for (const e of existing) {
        if (!remoteIds.has(e.id)) await db.classes.delete(e.id);
      }
      // Add/update with smart diff
      for (const rc of remoteClasses) {
        const local = existingById.get(rc.id);
        const mapped = { id: rc.id, schoolId: rc.school_id, name: rc.name, teachingMode: rc.teaching_mode, createdAt: rc.created_at };
        if (!local) await db.classes.put(mapped);
        else if (hasChanged(local, mapped, ['name', 'teachingMode'])) {
          await db.classes.update(rc.id, { name: rc.name, teachingMode: rc.teaching_mode });
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Parent classes sync failed:', err); }

  // ── 4. Subjects ──────────────────────────────────────────────────────────────
  try {
    const { data: remoteSubjects, error } = await supabase
      .from('report_subjects').select('*').eq('school_id', schoolId);

    if (remoteSubjects && !error) {
      for (const rs of remoteSubjects) {
        const local = await db.subjects.get(rs.id);
        if (!local) await db.subjects.put({ id: rs.id, schoolId: rs.school_id, name: rs.name, createdAt: rs.created_at });
        else if (local.name !== rs.name) await db.subjects.update(rs.id, { name: rs.name });
      }
    }
  } catch (err) { console.error('[SyncDown] Parent subjects sync failed:', err); }

  // ── 5. Class-Subject Mappings ────────────────────────────────────────────────
  try {
    const { data: classSubsData, error } = await supabase
      .from('report_class_subjects').select('*').eq('school_id', schoolId);

    if (classSubsData && !error) {
      const existing = await db.classSubjects.where('schoolId').equals(schoolId).toArray();
      const existingIds = new Set(existing.map(e => e.supabaseId));
      const remoteIds = new Set(classSubsData.map(cs => cs.id));

      for (const e of existing) {
        if (e.supabaseId && !remoteIds.has(e.supabaseId)) await db.classSubjects.delete(e.id);
      }
      for (const cs of classSubsData) {
        if (!existingIds.has(cs.id)) {
          await db.classSubjects.put({
            supabaseId: cs.id, schoolId: cs.school_id,
            classId: Number(cs.class_id), subjectId: Number(cs.subject_id), synced: true
          });
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Parent class-subjects sync failed:', err); }

  // ── 5b. Learners (via secure RPC) ─────────────────────────────────────────────
  try {
    const { data: remoteLearners, error } = await supabase
      .rpc('get_learners_by_guardian_contact', { p_contact: parent.phone_number });

    if (remoteLearners && !error) {
      for (const rl of remoteLearners) {
        let local = await db.learners.where('supabaseId').equals(rl.id).first();
        if (!local && rl.reg_number) {
          local = await db.learners.where('regNumber').equals(rl.reg_number).first();
        }

        const entry = {
          schoolId: rl.school_id,
          regNumber: rl.reg_number,
          fullName: rl.full_name,
          gender: rl.gender,
          ghanaianLanguage: rl.ghanaian_language || local?.ghanaianLanguage || 'twi',
          currentClassId: rl.class_id,
          photoUrl: rl.photo_url,
          guardianName: rl.guardian_name,
          guardianRelation: rl.guardian_relation,
          guardianContact1: rl.guardian_contact_1,
          guardianContact2: rl.guardian_contact_2,
          guardianProfession: rl.guardian_profession,
          guardianLocation: rl.guardian_location,
          supabaseId: rl.id,
          aliasSupabaseIds: Array.from(new Set([rl.id, ...(local?.aliasSupabaseIds || [])].filter(Boolean))),
          synced: true,
          status: rl.status || local?.status || 'Active'
        };

        if (!local) {
          await db.learners.add(entry);
        } else if (hasChanged(local, entry, ['fullName', 'currentClassId', 'photoUrl', 'guardianName', 'guardianContact1', 'guardianContact2', 'ghanaianLanguage', 'status'])) {
          await db.learners.update(local.id, entry);
        }
      }
    } else if (error) {
      console.error('[SyncDown] Parent learners RPC failed:', error);
    }
  } catch (err) { console.error('[SyncDown] Parent learners sync failed:', err); }

  // ── 6. Report Summaries (via secure RPC) ────────────────────────────────────
  try {
    const { data: remoteSummaries, error } = await supabase
      .rpc('get_summaries_by_guardian_contact', { p_contact: parent.phone_number });

    if (remoteSummaries && !error) {
      const parentSchool = await db.schools.get(schoolId).catch(() => null);
      const sumFallbackTerm = normalizeTerm(parentSchool?.currentTerm) || 'Term 1';
      const sumFallbackYear = normalizeAcademicYear(parentSchool?.currentAcademicYear) || '2025/2026';
      for (const rs of remoteSummaries) {
        const cleanTerm = resolveScoreTerm(rs.term, sumFallbackTerm);
        const cleanYear = resolveScoreAcademicYear(rs.academic_year, sumFallbackYear);
        const allLocalSummaries = await db.reportSummaries.toArray();
        const existing = allLocalSummaries.find(s =>
          (s.supabaseId === rs.id || s.learnerId === rs.learner_id || String(s.learnerId) === String(rs.learner_id)) &&
          yearsMatch(resolveScoreAcademicYear(s.academicYear, sumFallbackYear), cleanYear) &&
          termsMatch(resolveScoreTerm(s.term, sumFallbackTerm), cleanTerm)
        );

        const entry = {
          schoolId: rs.school_id, learnerId: rs.learner_id, classId: rs.class_id,
          academicYear: cleanYear, term: cleanTerm,
          attendancePresent: rs.attendance_present, attendanceTotal: rs.attendance_total,
          conduct: rs.conduct, attitude: rs.attitude, interest: rs.interest || existing?.interest || '',
          teacherRemark: rs.teacher_remark, classTeacherRemark: rs.teacher_remark,
          headteacherRemark: rs.headteacher_remark, headTeacherRemark: rs.headteacher_remark,
          promotedTo: rs.promoted_to, nextTermBegins: rs.next_term_begins,
          feesOwed: rs.fees_owed, nextTermBill: rs.next_term_bill,
          isReleased: rs.is_released || false,
          classAverage: rs.class_average ?? null, classRank: rs.class_rank ?? null,
          totalGraded: rs.total_graded ?? 0, synced: true, supabaseId: rs.id
        };

        if (!existing) {
          await db.reportSummaries.add(entry);
        } else if (hasChanged(existing, entry, [
          'attendancePresent', 'attendanceTotal', 'conduct', 'attitude',
          'teacherRemark', 'headteacherRemark', 'promotedTo', 'feesOwed',
          'nextTermBill', 'isReleased', 'classAverage', 'classRank',
          'supabaseId', 'synced'
        ])) {
          await db.reportSummaries.update(existing.id, entry);
        }
      }
    } else if (error) {
      console.error('[SyncDown] Parent summaries RPC failed:', error);
    }
  } catch (err) { console.error('[SyncDown] Parent summaries sync failed:', err); }

  // ── 7. Scores (via secure RPC) ───────────────────────────────────────────────
  try {
    const { data: remoteScores, error } = await supabase
      .rpc('get_scores_by_guardian_contact', { p_contact: parent.phone_number });

    if (remoteScores && !error) {
      const parentSchool = await db.schools.get(schoolId).catch(() => null);
      const pFallbackTerm = normalizeTerm(parentSchool?.currentTerm) || 'Term 1';
      const pFallbackYear = normalizeAcademicYear(parentSchool?.currentAcademicYear) || '2025/2026';
      for (const cs of remoteScores) {
        const cleanTerm = resolveScoreTerm(cs.term, pFallbackTerm);
        const cleanYear = resolveScoreAcademicYear(cs.academic_year, pFallbackYear);
        const existing = await db.scores
          .where('learnerId').equals(cs.learner_id)
          .filter(s =>
            (String(s.subjectId) === String(cs.subject_id) || (!Number.isNaN(Number(s.subjectId)) && !Number.isNaN(Number(cs.subject_id)) && Number(s.subjectId) === Number(cs.subject_id))) &&
            termsMatch(resolveScoreTerm(s.term, pFallbackTerm), cleanTerm) &&
            yearsMatch(resolveScoreAcademicYear(s.academicYear, pFallbackYear), cleanYear)
          )
          .first();

        const entry = {
          learnerId: cs.learner_id, schoolId: cs.school_id, classId: cs.class_id, subjectId: cs.subject_id,
          caScores: normalizeCaScores(cs.ca_scores), examScore: cs.exam_score !== null && cs.exam_score !== undefined ? cs.exam_score : '',
          classScore: cs.class_score ?? 0, totalScore: cs.total_score ?? 0,
          grade: cs.grade || '', remark: cs.remark || '',
          isSubmitted: cs.is_submitted || false, termId: null,
          term: cleanTerm, academicYear: cleanYear,
          updatedAt: cs.updated_at, synced: true
        };

        if (!existing) {
          await db.scores.add(entry);
        } else if (hasChanged(existing, entry, ['examScore', 'classScore', 'totalScore', 'grade', 'remark', 'isSubmitted', 'updatedAt', 'caScores'])) {
          await db.scores.update(existing.id, entry);
        }
      }
    } else if (error) {
      console.error('[SyncDown] Parent scores RPC failed:', error);
    }
  } catch (err) { console.error('[SyncDown] Parent scores sync failed:', err); }

  // ── 8. Announcements ─────────────────────────────────────────────────────────
  try {
    const { data: annData, error } = await supabase
      .from('report_announcements').select('*').eq('school_id', schoolId)
      .order('created_at', { ascending: false });

    if (!error && annData) {
      const existing = await db.announcements.where('schoolId').equals(schoolId).toArray();
      const existingIds = new Set(existing.map(a => a.supabaseId));
      const remoteIds = new Set(annData.map(a => a.id));

      for (const e of existing) {
        if (e.supabaseId && !remoteIds.has(e.supabaseId)) await db.announcements.delete(e.id);
      }
      for (const a of annData) {
        if (!existingIds.has(a.id)) {
          await db.announcements.add({
            title: a.title, content: a.content, schoolId: a.school_id,
            supabaseId: a.id, created_at: a.created_at, synced: true
          });
        }
      }
    }
  } catch (err) { console.error('[SyncDown] Parent announcements sync failed:', err); }

  // ── 9. Payments (via secure RPC) ─────────────────────────────────────────────
  try {
    const { data: remotePayments, error } = await supabase
      .rpc('get_payments_by_guardian_contact', { p_contact: parent.phone_number });

    if (remotePayments && !error) {
      // Build index of all existing local payments
      const allExisting = await db.payments.toArray();
      const existingIds = new Set(allExisting.map(p => p.supabaseId));
      const remoteIds = new Set(remotePayments.map(rp => rp.id));

      // Remove local payments no longer in remote (scoped to siblings only)
      const siblingSupabaseIds = new Set(
        (siblings || []).map(s => s.supabaseId || s.id || String(s.id))
      );
      for (const e of allExisting) {
        if (e.supabaseId && !remoteIds.has(e.supabaseId) && siblingSupabaseIds.has(e.learnerId)) {
          await db.payments.delete(e.id);
        }
      }

      // Add or update payments
      for (const rp of remotePayments) {
        const entry = {
          schoolId: rp.school_id, learnerId: rp.learner_id, academicYear: rp.academic_year,
          term: rp.term, amount: rp.amount, paymentDate: rp.payment_date,
          paymentMethod: rp.payment_method, reference: rp.reference,
          supabaseId: rp.id, synced: true
        };

        if (existingIds.has(rp.id)) {
          const local = allExisting.find(e => e.supabaseId === rp.id);
          if (local && hasChanged(local, entry, ['amount', 'paymentDate', 'paymentMethod', 'reference'])) {
            await db.payments.update(local.id, entry);
          }
        } else {
          await db.payments.add(entry);
        }
      }
    } else if (error) {
      console.error('[SyncDown] Parent payments RPC failed:', error);
    }
  } catch (err) { console.error('[SyncDown] Parent payments sync failed:', err); }

  // ── 10. Daily Logs (L Update / P Update) ───────────────────────────────────
  try {
    const siblingLearnerIds = [...new Set((siblings || []).map(s => s.supabaseId || s.id || String(s.id)).filter(Boolean))];
    if (siblingLearnerIds.length > 0) {
      const { data: remoteLogs, error } = await supabase
        .from('report_daily_logs')
        .select('*')
        .eq('school_id', schoolId)
        .in('learner_id', siblingLearnerIds)
        .order('date', { ascending: false })
        .limit(60);

      if (remoteLogs && !error) {
        for (const rl of remoteLogs) {
          const lId = String(rl.learner_id);
          let existing;
          try {
            existing = await db.dailyLogs
              .where('[schoolId+learnerId+date]')
              .equals([schoolId, lId, rl.date])
              .first();
          } catch {
            existing = await db.dailyLogs
              .filter(l => l.schoolId === schoolId && String(l.learnerId) === lId && l.date === rl.date)
              .first();
          }

          const entry = {
            schoolId,
            classId: Number(rl.class_id),
            learnerId: lId,
            date: rl.date,
            teacherId: rl.teacher_id,
            notice: rl.notice || null,
            entries: rl.entries || [],
            supabaseId: rl.id,
            updatedAt: rl.updated_at,
            synced: true
          };

          if (!existing) {
            await db.dailyLogs.add(entry);
          } else if (hasChanged(existing, entry, ['notice', 'entries', 'teacherId', 'updatedAt', 'classId'])) {
            await db.dailyLogs.update(existing.id, entry);
          }
        }
      }
    }
  } catch (err) { console.warn('[SyncDown] Parent daily logs sync failed:', err); }

  console.log('[SyncDown] Parent sync complete.');
}


// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Starts smart background pull sync for the Admin / Teacher portal.
 *
 * Behaviour:
 *  - Runs immediately (if online)
 *  - Re-runs the moment the browser reports it is back online
 *  - Polls every 5 minutes silently in the background
 *  - Does nothing when offline (silent, no errors)
 *  - Only writes to Dexie when the cloud data has actually changed
 *
 * @param {object} user - The authenticated user object from AuthContext
 * @returns {function} cleanup - Call this in your useEffect return to stop sync
 *
 * @example
 * useEffect(() => {
 *   return startAdminSync(user);
 * }, [user]);
 */
export function startAdminSync(user) {
  if (!user?.schoolId) return () => {};

  // Immediate sync on mount
  triggerAdminSync(user);

  // Immediate sync whenever network is restored
  const onOnline = () => {
    console.log('[SyncDown] Network restored — triggering admin sync...');
    triggerAdminSync(user);
  };
  window.addEventListener('online', onOnline);

  // Instant sync when returning to tab / refocusing window
  const onVisibility = () => {
    if ((document.visibilityState === 'visible' || document.hasFocus()) && navigator.onLine) {
      console.log('[SyncDown] Tab focused — triggering instant sync refresh...');
      triggerAdminSync(user);
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onVisibility);

  // Instant real-time updates when another device adds or updates records in Supabase
  let realtimeChannel = null;
  try {
    realtimeChannel = supabase
      .channel(`admin-sync-${user.schoolId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'report_learners', filter: `school_id=eq.${user.schoolId}` },
        (payload) => {
          console.log('[SyncDown] ⚡ Realtime: remote learner changed on another device:', payload.eventType);
          triggerAdminSync(user);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'report_scores', filter: `school_id=eq.${user.schoolId}` },
        (payload) => {
          console.log('[SyncDown] ⚡ Realtime: remote score changed on another device:', payload.eventType);
          triggerAdminSync(user);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'report_summaries', filter: `school_id=eq.${user.schoolId}` },
        (payload) => {
          console.log('[SyncDown] ⚡ Realtime: remote summary changed on another device:', payload.eventType);
          triggerAdminSync(user);
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          console.log(`[SyncDown] 📡 Subscribed to realtime updates for school ${user.schoolId}`);
        }
      });
  } catch (rtErr) {
    console.warn('[SyncDown] Realtime subscription failed (falling back to background poll):', rtErr);
  }

  // Background poll (fallback safety net)
  const intervalId = setInterval(() => {
    if (navigator.onLine) triggerAdminSync(user);
  }, POLL_INTERVAL_MS);

  // Cleanup — removes event listeners, stops polling, and unbinds realtime channel
  return () => {
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onVisibility);
    clearInterval(intervalId);
    if (realtimeChannel) {
      supabase.removeChannel(realtimeChannel);
    }
  };
}

/**
 * Starts smart background pull sync for the Parent Portal.
 *
 * The context object must be passed fresh on every useEffect run because it
 * contains reactive values (schoolId, activeSibling, siblings).
 *
 * @param {{ parent, schoolId, activeSibling, siblings }} ctx
 * @returns {function} cleanup - Call this in your useEffect return to stop sync
 *
 * @example
 * useEffect(() => {
 *   return startParentSync({ parent, schoolId, activeSibling, siblings });
 * }, [schoolId, activeSibling?.id]);
 */
export function startParentSync(ctx) {
  if (!ctx?.schoolId || !ctx?.activeSibling) return () => {};

  // Immediate sync on mount / context change
  runParentSync(ctx);

  // Immediate sync on network restoration — capture the latest ctx in closure
  const onOnline = () => {
    console.log('[SyncDown] Network restored — triggering parent sync...');
    runParentSync(ctx);
  };
  window.addEventListener('online', onOnline);

  // Silent background poll
  const intervalId = setInterval(() => {
    if (navigator.onLine) runParentSync(ctx);
  }, POLL_INTERVAL_MS);

  return () => {
    window.removeEventListener('online', onOnline);
    clearInterval(intervalId);
  };
}
