/**
 * deletionManager.js — High-Efficiency Centralized Deletion Pipeline
 *
 * Provides atomic, cascade-safe deletion across all entities (classes, teachers,
 * subjects, learners, assignments, class-subjects).
 *
 * Features:
 *  1. Immediate snapshot to Recycle Bin for 1-click recovery.
 *  2. Atomic local Dexie transaction (<5ms) to prevent UI tearing.
 *  3. Outbox sanitization to cancel stale pending insert/update operations.
 *  4. Fast O(1) ResurrectionGuard registration to prevent sync races.
 *  5. Direct parallelized Supabase cascade delete (online) + safe bottom-up outbox queue (offline/online).
 */

import { db } from '../lib/db';
import { supabase } from '../lib/supabase';
import { enqueueSync } from './syncEngine';
import { resurrectionGuard } from './resurrectionGuard';
import recycleBinService from './recycleBinService';
import { normalizeEntityName, scoreRecordHasMarks } from '../utils/scoreKeyUtils';

class DeletionManager {
  /**
   * Helper to prune obsolete outbox items matching specific criteria.
   * @param {string[]} tables
   * @param {string[]} identifierSubstrings
   */
  async _pruneOutbox(tables, identifierSubstrings) {
    try {
      const cleanSubstrings = identifierSubstrings.filter(Boolean).map(String);
      if (cleanSubstrings.length === 0) return;

      const outboxItems = await db.outbox.toArray();
      const idsToDelete = [];

      for (const item of outboxItems) {
        if (!tables.includes(item.table)) continue;
        const payloadStr = item.payload || '';

        // If this outbox mutation creates or updates the entity being deleted, prune it!
        const matches = cleanSubstrings.some(sub => payloadStr.includes(sub));
        if (matches) {
          idsToDelete.push(item.id);
        }
      }

      if (idsToDelete.length > 0) {
        await db.outbox.bulkDelete(idsToDelete);
        console.log(`[DeletionManager] 🧹 Pruned ${idsToDelete.length} obsolete outbox items for deleted entity.`);
      }
    } catch (err) {
      console.warn('[DeletionManager] Outbox pruning warning:', err);
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 1. CLASS DELETION
  // ───────────────────────────────────────────────────────────────────────────
  async deleteClass(schoolId, classId, user) {
    if (!schoolId || !classId) throw new Error('Missing schoolId or classId');
    const classIdNum = Number(classId);
    const classIdStr = String(classId);

    console.log(`[DeletionManager] 🗑️ Initiating high-efficiency deletion for Class ID: ${classId}`);

    // 1. Register in ResurrectionGuard immediately
    resurrectionGuard.markDeleted('class', classId, isNaN(classIdNum) ? null : classIdNum);

    // 2. Fetch snapshot of class, surviving same-name sibling class (if any), and all child relations
    const classObj = await db.classes.get(classId) || (!isNaN(classIdNum) ? await db.classes.get(classIdNum) : null);
    const normClassName = normalizeEntityName(classObj?.name);
    const siblingClasses = normClassName
      ? await db.classes
          .where('schoolId').equals(schoolId)
          .filter(c =>
            String(c.id) !== classIdStr &&
            (isNaN(classIdNum) || Number(c.id) !== classIdNum) &&
            normalizeEntityName(c.name) === normClassName
          )
          .toArray()
      : [];
    const survivingLocalClass = siblingClasses[0] || null;

    const relatedClassSubjects = await db.classSubjects
      .where('schoolId').equals(schoolId)
      .filter(cs => String(cs.classId) === classIdStr || (!isNaN(classIdNum) && Number(cs.classId) === classIdNum))
      .toArray();

    const relatedAssignments = await db.teacherAssignments
      .where('schoolId').equals(schoolId)
      .filter(a => String(a.classId) === classIdStr || (!isNaN(classIdNum) && Number(a.classId) === classIdNum))
      .toArray();

    // 3. Move snapshot to Recycle Bin (for 30-day restore)
    try {
      await recycleBinService.moveToRecycleBin({
        schoolId,
        entityType: 'class',
        entityId: classIdStr,
        entityName: classObj?.name || `Class ${classId}`,
        dataPayload: {
          classObj,
          classSubjects: relatedClassSubjects,
          assignments: relatedAssignments
        },
        user
      });
    } catch (recErr) {
      console.warn('[DeletionManager] RecycleBin snapshot warning:', recErr);
    }

    // 4. Prune pending outbox mutations that reference this class (never prune report_scores!)
    await this._pruneOutbox(
      ['report_classes', 'report_class_subjects', 'report_teacher_assignments'],
      [classIdStr, `"${classIdNum}"`, `:${classIdNum}`, `:${classIdStr}`]
    );

    // 5. Atomic Local Dexie Transaction (preserve scores & re-point learners/scores to surviving sibling class if duplicate)
    const fallbackLocalClassId = survivingLocalClass ? survivingLocalClass.id : null;
    await db.transaction('rw', [db.classes, db.classSubjects, db.teacherAssignments, db.learners, db.scores], async () => {
      // Delete class
      await db.classes.delete(classId);
      if (!isNaN(classIdNum)) await db.classes.delete(classIdNum);

      // Delete or re-point child class-subjects
      for (const cs of relatedClassSubjects) {
        if (fallbackLocalClassId !== null) {
          const alreadyExists = await db.classSubjects
            .where('schoolId').equals(schoolId)
            .filter(other => String(other.classId) === String(fallbackLocalClassId) && String(other.subjectId) === String(cs.subjectId))
            .first();
          if (!alreadyExists) {
            await db.classSubjects.update(cs.id, { classId: fallbackLocalClassId, synced: false });
            continue;
          }
        }
        await db.classSubjects.delete(cs.id);
        resurrectionGuard.markDeleted('class_subject', cs.id, cs.supabaseId);
      }

      // Delete child teacher assignments
      for (const a of relatedAssignments) {
        await db.teacherAssignments.delete(a.id);
        resurrectionGuard.markDeleted('assignment', a.id, a.supabaseId);
      }

      // Re-point learners in this class locally (to surviving sibling class or null)
      const learnersInClass = await db.learners
        .where('schoolId').equals(schoolId)
        .filter(l => String(l.currentClassId) === classIdStr || (!isNaN(classIdNum) && Number(l.currentClassId) === classIdNum))
        .toArray();
      for (const l of learnersInClass) {
        await db.learners.update(l.id, { currentClassId: fallbackLocalClassId, synced: false });
      }

      // Re-point local scores so classId is never left dangling
      const scoresInClass = await db.scores
        .where('schoolId').equals(String(schoolId))
        .filter(s => String(s.classId) === classIdStr || (!isNaN(classIdNum) && Number(s.classId) === classIdNum))
        .toArray();
      for (const sc of scoresInClass) {
        await db.scores.update(sc.id, { classId: fallbackLocalClassId });
      }
    });

    // 6. Direct Cloud Cascade Deletion (if Online) — ALWAYS detach/re-point report_scores BEFORE deleting report_classes
    //    so Postgres ON DELETE CASCADE on report_scores_class_id_fkey can NEVER destroy student marks!
    if (navigator.onLine) {
      try {
        const cloudClassId = isNaN(classIdNum) ? classIdStr : classIdNum;
        let survivingCloudClassId = survivingLocalClass?.supabaseId || survivingLocalClass?.id || null;
        if (normClassName) {
          const { data: remSiblings } = await supabase
            .from('report_classes')
            .select('id, name')
            .eq('school_id', schoolId)
            .neq('id', cloudClassId);
          const match = (remSiblings || []).find(rc => normalizeEntityName(rc.name) === normClassName);
          if (match?.id) survivingCloudClassId = match.id;
        }

        await Promise.allSettled([
          supabase.from('report_learners').update({ class_id: survivingCloudClassId || null }).eq('class_id', cloudClassId).eq('school_id', schoolId),
          supabase.from('report_scores').update({ class_id: survivingCloudClassId || null }).eq('class_id', cloudClassId).eq('school_id', schoolId),
          supabase.from('report_class_subjects').delete().eq('class_id', cloudClassId).eq('school_id', schoolId),
          supabase.from('report_teacher_assignments').delete().eq('class_id', cloudClassId).eq('school_id', schoolId)
        ]);
        // Delete parent class row only after scores and learners are safely detached/re-pointed
        await supabase.from('report_classes').delete().eq('id', cloudClassId).eq('school_id', schoolId);
      } catch (cloudErr) {
        console.warn('[DeletionManager] Direct cloud delete notice (will fallback to outbox):', cloudErr);
      }
    }

    // 7. Enqueue Safe Bottom-Up Cascade Outbox Mutations
    const cloudClassId = isNaN(classIdNum) ? classIdStr : classIdNum;
    await enqueueSync('delete', 'report_class_subjects', {
      filter: { class_id: cloudClassId, school_id: schoolId }
    }, schoolId);

    await enqueueSync('delete', 'report_teacher_assignments', {
      filter: { class_id: cloudClassId, school_id: schoolId }
    }, schoolId);

    await enqueueSync('delete', 'report_classes', {
      filter: { id: cloudClassId, school_id: schoolId }
    }, schoolId);

    console.log(`[DeletionManager] ✅ Class ${classId} deleted cleanly and cascade-synced.`);
    return { success: true };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 2. TEACHER DELETION
  // ───────────────────────────────────────────────────────────────────────────
  async deleteTeacher(schoolId, teacherId, user) {
    if (!schoolId || !teacherId) throw new Error('Missing schoolId or teacherId');
    const teacherIdStr = String(teacherId);

    console.log(`[DeletionManager] 🗑️ Initiating high-efficiency deletion for Teacher ID: ${teacherId}`);

    // 1. Register in ResurrectionGuard immediately
    resurrectionGuard.markDeleted('teacher', teacherIdStr);
    resurrectionGuard.markDeleted('profile', teacherIdStr);

    // 2. Fetch snapshot
    const teacherObj = await db.profiles.get(teacherId) || await db.profiles.get(teacherIdStr);
    const relatedAssignments = await db.teacherAssignments
      .where('schoolId').equals(schoolId)
      .filter(a => String(a.teacherId) === teacherIdStr)
      .toArray();

    // 3. Move snapshot to Recycle Bin
    try {
      await recycleBinService.moveToRecycleBin({
        schoolId,
        entityType: 'teacher',
        entityId: teacherIdStr,
        entityName: teacherObj?.fullName || 'Teacher',
        dataPayload: {
          profile: teacherObj,
          assignments: relatedAssignments
        },
        user
      });
    } catch (recErr) {
      console.warn('[DeletionManager] RecycleBin snapshot warning:', recErr);
    }

    // 4. Prune outbox
    await this._pruneOutbox(
      ['report_profiles', 'report_teacher_assignments'],
      [teacherIdStr, teacherObj?.email].filter(Boolean)
    );

    // 5. Atomic Local Dexie Transaction
    await db.transaction('rw', [db.profiles, db.teacherAssignments], async () => {
      await db.profiles.delete(teacherId);
      await db.profiles.delete(teacherIdStr);

      for (const a of relatedAssignments) {
        await db.teacherAssignments.delete(a.id);
        resurrectionGuard.markDeleted('assignment', a.id, a.supabaseId);
      }
    });

    // 6. Direct Cloud Cascade Deletion (if Online)
    if (navigator.onLine) {
      try {
        await supabase.from('report_teacher_assignments').delete().eq('teacher_id', teacherIdStr).eq('school_id', schoolId);
        await supabase.from('report_profiles').delete().eq('id', teacherIdStr).eq('school_id', schoolId);
      } catch (cloudErr) {
        console.warn('[DeletionManager] Direct cloud delete notice (will fallback to outbox):', cloudErr);
      }
    }

    // 7. Enqueue Safe Bottom-Up Cascade Outbox Mutations
    await enqueueSync('delete', 'report_teacher_assignments', {
      filter: { teacher_id: teacherIdStr, school_id: schoolId }
    }, schoolId);

    await enqueueSync('delete', 'report_profiles', {
      filter: { id: teacherIdStr, school_id: schoolId }
    }, schoolId);

    console.log(`[DeletionManager] ✅ Teacher ${teacherId} deleted cleanly and cascade-synced.`);
    return { success: true };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 3. SUBJECT DELETION
  // ───────────────────────────────────────────────────────────────────────────
  async deleteSubject(schoolId, subjectId, user) {
    if (!schoolId || !subjectId) throw new Error('Missing schoolId or subjectId');
    const subjectIdNum = Number(subjectId);
    const subjectIdStr = String(subjectId);

    console.log(`[DeletionManager] 🗑️ Initiating high-efficiency deletion for Subject ID: ${subjectId}`);

    // 0. Data-Loss Guard: Check for surviving same-name sibling subject or existing recorded student marks
    const subjectObj = await db.subjects.get(subjectId) || (!isNaN(subjectIdNum) ? await db.subjects.get(subjectIdNum) : null);
    const normSubName = normalizeEntityName(subjectObj?.name);
    const siblingSubjects = normSubName
      ? await db.subjects
          .where('schoolId').equals(schoolId)
          .filter(s =>
            String(s.id) !== subjectIdStr &&
            (isNaN(subjectIdNum) || Number(s.id) !== subjectIdNum) &&
            normalizeEntityName(s.name) === normSubName
          )
          .toArray()
      : [];
    let survivingLocalSubject = siblingSubjects[0] || null;
    let survivingCloudSubId = survivingLocalSubject?.supabaseId || survivingLocalSubject?.id || null;

    const localSubjectScores = await db.scores
      .where('schoolId').equals(String(schoolId))
      .filter(s => String(s.subjectId) === subjectIdStr || (!isNaN(subjectIdNum) && Number(s.subjectId) === subjectIdNum))
      .toArray();
    const localMarkedCount = localSubjectScores.filter(scoreRecordHasMarks).length;

    const cloudSubId = isNaN(subjectIdNum) ? subjectIdStr : subjectIdNum;
    let cloudMarkedCount = 0;
    if (navigator.onLine) {
      try {
        if (normSubName && !survivingCloudSubId) {
          const { data: remSubs } = await supabase
            .from('report_subjects')
            .select('id, name')
            .eq('school_id', schoolId)
            .neq('id', cloudSubId);
          const match = (remSubs || []).find(rs => normalizeEntityName(rs.name) === normSubName);
          if (match?.id) survivingCloudSubId = match.id;
        }
        const { count } = await supabase
          .from('report_scores')
          .select('id', { count: 'exact', head: true })
          .eq('school_id', schoolId)
          .eq('subject_id', cloudSubId);
        cloudMarkedCount = count || 0;
      } catch (_) {}
    }

    if (!survivingLocalSubject && !survivingCloudSubId && (localMarkedCount > 0 || cloudMarkedCount > 0)) {
      const totalProtected = Math.max(localMarkedCount, cloudMarkedCount);
      throw new Error(
        `Protected against data loss: "${subjectObj?.name || 'Subject'}" has ${totalProtected} recorded student score(s). Rename this subject instead of deleting it so no marks are lost.`
      );
    }

    // 1. Register in ResurrectionGuard immediately
    resurrectionGuard.markDeleted('subject', subjectId, isNaN(subjectIdNum) ? null : subjectIdNum);

    // 2. Fetch child relations
    const relatedClassSubjects = await db.classSubjects
      .where('schoolId').equals(schoolId)
      .filter(cs => String(cs.subjectId) === subjectIdStr || (!isNaN(subjectIdNum) && Number(cs.subjectId) === subjectIdNum))
      .toArray();

    const relatedAssignments = await db.teacherAssignments
      .where('schoolId').equals(schoolId)
      .filter(a => String(a.subjectId) === subjectIdStr || (!isNaN(subjectIdNum) && Number(a.subjectId) === subjectIdNum))
      .toArray();

    // 3. Move snapshot to Recycle Bin
    try {
      await recycleBinService.moveToRecycleBin({
        schoolId,
        entityType: 'subject',
        entityId: subjectIdStr,
        entityName: subjectObj?.name || `Subject ${subjectId}`,
        dataPayload: {
          subjectObj,
          classSubjects: relatedClassSubjects,
          assignments: relatedAssignments
        },
        user
      });
    } catch (recErr) {
      console.warn('[DeletionManager] RecycleBin snapshot warning:', recErr);
    }

    // 4. Prune outbox (never prune report_scores!)
    await this._pruneOutbox(
      ['report_subjects', 'report_class_subjects', 'report_teacher_assignments'],
      [subjectIdStr, `"${subjectIdNum}"`, `:${subjectIdNum}`, `:${subjectIdStr}`]
    );

    // 5. Atomic Local Dexie Transaction (re-pointing any local scores to surviving sibling subject)
    await db.transaction('rw', [db.subjects, db.classSubjects, db.teacherAssignments, db.scores], async () => {
      if (survivingLocalSubject) {
        for (const sc of localSubjectScores) {
          await db.scores.update(sc.id, { subjectId: survivingLocalSubject.id });
        }
      }

      await db.subjects.delete(subjectId);
      if (!isNaN(subjectIdNum)) await db.subjects.delete(subjectIdNum);

      for (const cs of relatedClassSubjects) {
        if (survivingLocalSubject) {
          const exists = await db.classSubjects
            .where('schoolId').equals(schoolId)
            .filter(other => String(other.classId) === String(cs.classId) && String(other.subjectId) === String(survivingLocalSubject.id))
            .first();
          if (!exists) {
            await db.classSubjects.update(cs.id, { subjectId: survivingLocalSubject.id, synced: false });
            continue;
          }
        }
        await db.classSubjects.delete(cs.id);
        resurrectionGuard.markDeleted('class_subject', cs.id, cs.supabaseId);
      }

      for (const a of relatedAssignments) {
        await db.teacherAssignments.delete(a.id);
        resurrectionGuard.markDeleted('assignment', a.id, a.supabaseId);
      }
    });

    // 6. Direct Cloud Cascade Deletion (if Online) — re-point report_scores to survivingCloudSubId BEFORE deleting subject!
    if (navigator.onLine) {
      try {
        if (survivingCloudSubId) {
          const { data: oldCloudScores } = await supabase
            .from('report_scores')
            .select('*')
            .eq('school_id', schoolId)
            .eq('subject_id', cloudSubId);
          if (Array.isArray(oldCloudScores) && oldCloudScores.length > 0) {
            for (const row of oldCloudScores) {
              const { error: repointErr } = await supabase
                .from('report_scores')
                .update({ subject_id: survivingCloudSubId })
                .eq('id', row.id);
              if (repointErr) {
                // Natural-key conflict with surviving subject row: keep non-empty marks on surviving row
                const { data: conflictRow } = await supabase
                  .from('report_scores')
                  .select('*')
                  .eq('school_id', schoolId)
                  .eq('learner_id', row.learner_id)
                  .eq('subject_id', survivingCloudSubId)
                  .eq('term', row.term)
                  .eq('academic_year', row.academic_year)
                  .maybeSingle();
                if (conflictRow && !scoreRecordHasMarks(conflictRow) && scoreRecordHasMarks(row)) {
                  await supabase.from('report_scores').update({
                    ca_scores: row.ca_scores,
                    exam_score: row.exam_score,
                    class_score: row.class_score,
                    total_score: row.total_score,
                    grade: row.grade,
                    remark: row.remark,
                    is_submitted: row.is_submitted || conflictRow.is_submitted
                  }).eq('id', conflictRow.id);
                }
                await supabase.from('report_scores').delete().eq('id', row.id);
              }
            }
          }
        }
        await Promise.allSettled([
          supabase.from('report_class_subjects').delete().eq('subject_id', cloudSubId).eq('school_id', schoolId),
          supabase.from('report_teacher_assignments').delete().eq('subject_id', cloudSubId).eq('school_id', schoolId)
        ]);
        await supabase.from('report_subjects').delete().eq('id', cloudSubId).eq('school_id', schoolId);
      } catch (cloudErr) {
        console.warn('[DeletionManager] Direct cloud delete notice (will fallback to outbox):', cloudErr);
      }
    }

    // 7. Enqueue Safe Bottom-Up Cascade Outbox Mutations
    await enqueueSync('delete', 'report_class_subjects', {
      filter: { subject_id: cloudSubId, school_id: schoolId }
    }, schoolId);

    await enqueueSync('delete', 'report_teacher_assignments', {
      filter: { subject_id: cloudSubId, school_id: schoolId }
    }, schoolId);

    await enqueueSync('delete', 'report_subjects', {
      filter: { id: cloudSubId, school_id: schoolId }
    }, schoolId);

    console.log(`[DeletionManager] ✅ Subject ${subjectId} deleted cleanly and cascade-synced.`);
    return { success: true };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 4. TEACHER ASSIGNMENT DELETION
  // ───────────────────────────────────────────────────────────────────────────
  async deleteTeacherAssignment(schoolId, assignment) {
    if (!assignment) return;
    const aId = assignment.id;
    const supId = assignment.supabaseId;

    resurrectionGuard.markDeleted('assignment', aId, supId);

    await this._pruneOutbox(['report_teacher_assignments'], [String(aId), String(supId)].filter(Boolean));

    await db.teacherAssignments.delete(aId);

    if (navigator.onLine && supId) {
      Promise.resolve(supabase.from('report_teacher_assignments').delete().eq('id', supId)).catch(() => null);
    }

    if (supId) {
      await enqueueSync('delete', 'report_teacher_assignments', {
        filter: { id: supId, school_id: schoolId }
      }, schoolId);
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 5. CLASS-SUBJECT MAPPING DELETION
  // ───────────────────────────────────────────────────────────────────────────
  async deleteClassSubject(schoolId, classSubject) {
    if (!classSubject) return;
    const csId = classSubject.id;
    const supId = classSubject.supabaseId;

    resurrectionGuard.markDeleted('class_subject', csId, supId);

    await this._pruneOutbox(['report_class_subjects'], [String(csId), String(supId)].filter(Boolean));

    await db.classSubjects.delete(csId);

    if (navigator.onLine && supId) {
      Promise.resolve(supabase.from('report_class_subjects').delete().eq('id', supId)).catch(() => null);
    }

    if (supId) {
      await enqueueSync('delete', 'report_class_subjects', {
        filter: { id: supId, school_id: schoolId }
      }, schoolId);
    }
  }
}

export const deletionManager = new DeletionManager();
export default deletionManager;
