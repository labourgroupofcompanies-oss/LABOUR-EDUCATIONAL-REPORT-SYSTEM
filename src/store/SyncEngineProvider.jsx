import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../lib/db';
import { drainOutbox, retryFailed, forceDrain, clearOutbox, clearLocalBase, getIsSyncing } from '../services/syncEngine';
import { useAuth } from './AuthContext';
import { startAdminSync, triggerAdminSync } from '../services/syncDown';

const SyncEngineContext = createContext({
  pendingCount: 0,
  failedCount: 0,
  isSyncing: false,
  retryFailed: async () => {},
  forceDrain: async () => {},
  clearOutbox: async () => {},
  clearLocalBase: async () => {},
  triggerPullSync: async () => {}
});

export const useSyncEngine = () => useContext(SyncEngineContext);

export const SyncEngineProvider = ({ children }) => {
  const { user } = useAuth();
  const [isSyncing, setIsSyncing] = useState(false);

  // ── Global Background Pull Sync & Realtime Subscription ──────────────────
  // Runs everywhere across all routes for any user with a schoolId.
  // Instant pushes via Supabase Realtime + background poll every 45s + tab focus.
  useEffect(() => {
    if (user?.schoolId) {
      return startAdminSync(user);
    }
  }, [user?.schoolId, user?.id]);

  // Live reactive count of pending + processing outbox items
  const outboxPendingCount = useLiveQuery(
    () => db.outbox.where('status').anyOf(['pending', 'processing']).count(),
    [],
    0
  );

  // Live count of failed outbox items
  const outboxFailedCount = useLiveQuery(
    () => db.outbox.where('status').equals('failed').count(),
    [],
    0
  );

  // Live count of unsynced learners (saved offline, or with offline photo pending upload)
  const unsyncedLearnersCount = useLiveQuery(
    () => db.learners.filter(l => l.synced === false && (!l.supabaseId || (l.photo instanceof Blob && !l.photoUrl))).count(),
    [],
    0
  );

  // Total pending = outbox items + unsynced learners
  const pendingCount = (outboxPendingCount || 0) + (unsyncedLearnersCount || 0);
  const failedCount = outboxFailedCount || 0;

  // On startup: reset stuck items and reconcile learners that already exist in cloud
  useEffect(() => {
    const resetStuck = async () => {
      try {
        const stuckCount = await db.outbox
          .where('status').equals('processing')
          .count();
        if (stuckCount > 0) {
          console.log(`[SyncEngineProvider] Resetting ${stuckCount} stuck 'processing' item(s) to pending...`);
          await db.outbox
            .where('status').equals('processing')
            .modify({ status: 'pending' });
        }

        // Handle outbox items that previously failed with 403 Forbidden / RLS violation:
        // NEVER delete same-school report_scores or report_summaries (403 often occurs transiently
        // before JWT school_id refreshes); instead reset them to pending so they upload cleanly.
        const forbiddenItems = await db.outbox
          .filter(o =>
            o.status === 'failed' &&
            (String(o.errorMessage || '').includes('403') ||
             String(o.errorMessage || '').toLowerCase().includes('forbidden') ||
             String(o.errorMessage || '').toLowerCase().includes('row-level security'))
          )
          .toArray();
        if (forbiddenItems.length > 0) {
          for (const item of forbiddenItems) {
            const isProtectedScoreTable = item.table === 'report_scores' || item.table === 'report_summaries';
            const isForeignSchool = Boolean(item.schoolId && user?.schoolId && String(item.schoolId) !== String(user.schoolId));
            if (isProtectedScoreTable && !isForeignSchool) {
              console.log(`[SyncEngineProvider] Re-queueing protected ${item.table} outbox item #${item.id} after transient 403/RLS error...`);
              await db.outbox.update(item.id, {
                status: 'pending',
                retryCount: 0,
                errorMessage: null,
                nextAttemptAt: null
              });
            } else {
              console.log(`[SyncEngineProvider] Purging non-score or cross-tenant 403 outbox item #${item.id} (${item.table})...`);
              await db.outbox.delete(item.id);
            }
          }
        }

        // Reconcile local learners that already have a cloud supabaseId AND no pending local photo blob
        const unsyncedWithCloudId = await db.learners
          .filter(l => l.synced === false && !!l.supabaseId && !(l.photo instanceof Blob && !l.photoUrl))
          .toArray();
        if (unsyncedWithCloudId.length > 0) {
          for (const l of unsyncedWithCloudId) {
            const hasPendingOutbox = await db.outbox
              .filter(o => o.table === 'report_learners' && o.payload.includes(l.supabaseId))
              .first();
            if (!hasPendingOutbox) {
              await db.learners.update(l.id, { synced: true });
            }
          }
        }

        // Self-heal: Check for any learners whose regNumber belongs to SCH-KGM3630 (starts with MRR- or KGM) but had their schoolId changed to SCH-G3798
        const contaminatedLearners = await db.learners
          .filter(l => {
            const sid = String(l.schoolId || l.school_id || '');
            if (sid !== 'SCH-G3798') return false;
            const reg = String(l.regNumber || '').toUpperCase();
            return reg.startsWith('MRR') || reg.includes('KGM') || reg.startsWith('SCH-KGM');
          })
          .toArray();

        if (contaminatedLearners.length > 0) {
          console.log(`[SyncEngineProvider] 🩹 Checking ${contaminatedLearners.length} contaminated learner(s) (MRR/KGM) under SCH-G3798...`);
          for (const cl of contaminatedLearners) {
            const cleanReg = String(cl.regNumber || '').trim().toUpperCase();
            
            // Check if the original student ALREADY EXISTS under SCH-KGM3630
            const existingOriginal = await db.learners
              .filter(orig => 
                (String(orig.schoolId) === 'SCH-KGM3630' || String(orig.school_id || '') === 'SCH-KGM3630') &&
                ((orig.supabaseId && cl.supabaseId && orig.supabaseId === cl.supabaseId) ||
                 (cleanReg && String(orig.regNumber || '').trim().toUpperCase() === cleanReg))
              )
              .first();

            if (existingOriginal && existingOriginal.id !== cl.id) {
              // CASE 1: It WAS duplicated! 
              // The real learner is already safe in SCH-KGM3630.
              // We only delete the duplicate clone from SCH-G3798.
              console.log(`[SyncEngineProvider] ✂️ Removing duplicate clone "${cl.fullName}" (${cleanReg}) from SCH-G3798 — original (id=${existingOriginal.id}) is intact.`);
              await db.learners.delete(cl.id);
            } else {
              // CASE 2: It was NOT duplicated (it was just hijacked/reassigned).
              // Restore its schoolId back to SCH-KGM3630 so it's not lost.
              console.log(`[SyncEngineProvider] ↩️ Restoring hijacked learner "${cl.fullName}" (${cleanReg}) back to SCH-KGM3630.`);
              await db.learners.update(cl.id, { 
                schoolId: 'SCH-KGM3630', 
                school_id: 'SCH-KGM3630',
                synced: true 
              });
            }
          }
        }
      } catch (err) {
        console.warn('[SyncEngineProvider] Failed to reset stuck items:', err);
      }
    };
    resetStuck();
  }, []);

  // Update isSyncing based on sync engine state
  useEffect(() => {
    const interval = setInterval(() => {
      setIsSyncing(getIsSyncing());
    }, 500);
    return () => clearInterval(interval);
  }, []);

  const handleRetryFailed = useCallback(async () => {
    setIsSyncing(true);
    await retryFailed();
    setIsSyncing(false);
  }, []);

  const handleForceDrain = useCallback(async () => {
    setIsSyncing(true);
    await forceDrain();
    setIsSyncing(false);
  }, []);

  const handleClearOutbox = useCallback(async () => {
    await clearOutbox();
  }, []);

  const handleClearLocalBase = useCallback(async () => {
    await clearLocalBase();
  }, []);

  const handleTriggerPullSync = useCallback(async () => {
    if (user) await triggerAdminSync(user);
  }, [user]);

  return (
    <SyncEngineContext.Provider value={{
      pendingCount,
      failedCount,
      isSyncing,
      retryFailed: handleRetryFailed,
      forceDrain: handleForceDrain,
      clearOutbox: handleClearOutbox,
      clearLocalBase: handleClearLocalBase,
      triggerPullSync: handleTriggerPullSync
    }}>
      {children}
    </SyncEngineContext.Provider>
  );
};

export default SyncEngineProvider;
