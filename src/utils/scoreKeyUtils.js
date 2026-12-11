/**
 * Shared Score Key Normalization, Dirty-Safe Merge & Report Resolution Utilities
 *
 * Single source of truth used across:
 *   - ScoreEntry.jsx (write path)
 *   - syncEngine.js (outbox deduplication & row-level upserts)
 *   - syncDown.js (cloud pull & dirty guard)
 *   - Reports.jsx, ParentReportView.jsx, ClassBroadsheetModal.jsx, MasterScoreViewer.jsx (read paths)
 *   - ScoreDiagnostic.jsx (health & repair)
 */

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (val) => typeof val === 'string' && UUID_REGEX.test(val.trim());

/**
 * Clean storage format for term (collapses internal whitespace, trims ends).
 * e.g. "  Term   1 " -> "Term 1"
 */
export const normalizeTerm = (term) => {
  if (term === undefined || term === null) return '';
  return String(term).trim().replace(/\s+/g, ' ');
};

/**
 * Canonical comparison key for term so minor label variations still match:
 * "Term 1", "1st Term", "First Term", "1" -> "1"
 */
export const termKey = (term) => {
  const raw = normalizeTerm(term).toLowerCase();
  if (!raw) return '';
  const stripped = raw.replace(/\bterm\b/g, '').trim();
  if (stripped === '1' || stripped === '1st' || stripped === 'first') return '1';
  if (stripped === '2' || stripped === '2nd' || stripped === 'second') return '2';
  if (stripped === '3' || stripped === '3rd' || stripped === 'third') return '3';
  return stripped || raw;
};

/**
 * Clean storage format for academic year (removes stray spaces).
 * e.g. " 2025 / 2026 " -> "2025/2026"
 */
export const normalizeAcademicYear = (year) => {
  if (year === undefined || year === null) return '';
  return String(year).trim().replace(/\s+/g, '');
};

/**
 * Canonical comparison key for academic year ("2025/2026" and "2025-2026" -> "20252026").
 */
export const yearKey = (year) => {
  const raw = normalizeAcademicYear(year).toLowerCase();
  if (!raw) return '';
  return raw.replace(/[\/\-_\s]/g, '');
};

export const termsMatch = (a, b) => {
  const ka = termKey(a);
  const kb = termKey(b);
  return Boolean(ka && kb && ka === kb);
};

export const yearsMatch = (a, b) => {
  const ya = yearKey(a);
  const yb = yearKey(b);
  return Boolean(ya && yb && ya === yb);
};

/**
 * Builds a Set of all valid stringified IDs representing a learner
 * (local Dexie integer id, UUID supabaseId, etc.).
 */
export const getLearnerKeySet = (learner) => {
  const set = new Set();
  if (!learner) return set;
  const candidates = [learner.id, learner.supabaseId, learner.supabase_id];
  for (const c of candidates) {
    if (c !== undefined && c !== null && c !== '') {
      set.add(String(c));
    }
  }
  return set;
};

/**
 * True if a score record belongs to the given learner (across local id or supabaseId).
 */
export const scoreMatchesLearner = (score, learner) => {
  if (!score || !learner) return false;
  const rawId = score.learnerId ?? score.learner_id;
  if (rawId === undefined || rawId === null || rawId === '') return false;
  return getLearnerKeySet(learner).has(String(rawId));
};

/**
 * Builds a map from any learner identifier (String(id) or supabaseId) to a single
 * canonical key (preferring supabaseId when available).
 */
export const buildLearnerCanonicalMap = (learners = []) => {
  const map = new Map();
  for (const l of learners || []) {
    if (!l) continue;
    const canonical = l.supabaseId ? String(l.supabaseId) : (l.id !== undefined && l.id !== null ? String(l.id) : '');
    if (!canonical) continue;
    if (l.id !== undefined && l.id !== null) map.set(String(l.id), canonical);
    if (l.supabaseId) map.set(String(l.supabaseId), canonical);
  }
  return map;
};

export const buildScoreNaturalKey = (score, learnerCanonicalMap = null) => {
  if (!score) return '';
  const schoolId = String(score.schoolId ?? score.school_id ?? '');
  const rawLearnerId = String(score.learnerId ?? score.learner_id ?? '');
  const canonicalLearner = (learnerCanonicalMap && learnerCanonicalMap.get(rawLearnerId)) || rawLearnerId;
  const rawSubj = score.subjectId ?? score.subject_id;
  const subjKey = rawSubj !== undefined && rawSubj !== null && !Number.isNaN(Number(rawSubj))
    ? String(Number(rawSubj))
    : String(rawSubj ?? '');
  const tKey = termKey(score.term);
  const yKey = yearKey(score.academicYear ?? score.academic_year);
  return `${schoolId}|${canonicalLearner}|${subjKey}|${tKey}|${yKey}`;
};

/**
 * Deterministic, non-truncated outbox deduplication key.
 * Fixes the 40-char truncation bug where school_id consumed the entire prefix
 * and caused Subject B to overwrite Subject A in db.outbox.
 */
export const buildOutboxDedupeKey = (operation, tableName, payload, schoolId = '') => {
  if (!operation || !tableName) return '';
  const sId = String(schoolId || '');

  if (tableName === 'report_scores' && (operation === 'upsert' || operation === 'delete_insert')) {
    const df = payload?.deleteFilter || payload?.groupMeta;
    if (df) {
      return [
        operation,
        tableName,
        String(df.school_id || df.schoolId || sId),
        String(df.class_id ?? df.classId ?? ''),
        String(df.subject_id ?? df.subjectId ?? ''),
        termKey(df.term),
        yearKey(df.academic_year ?? df.academicYear)
      ].join(':');
    }
    const rows = Array.isArray(payload) ? payload : (Array.isArray(payload?.rows) ? payload.rows : (Array.isArray(payload?.insertData) ? payload.insertData : []));
    if (rows.length > 0) {
      const r0 = rows[0];
      const sameSheet = rows.every(r =>
        String(r.subject_id ?? '') === String(r0.subject_id ?? '') &&
        termKey(r.term) === termKey(r0.term) &&
        yearKey(r.academic_year) === yearKey(r0.academic_year) &&
        String(r.class_id ?? '') === String(r0.class_id ?? '')
      );
      if (sameSheet) {
        return [
          operation,
          tableName,
          String(r0.school_id || sId),
          String(r0.class_id ?? ''),
          String(r0.subject_id ?? ''),
          termKey(r0.term),
          yearKey(r0.academic_year)
        ].join(':');
      }
    }
    return '';
  }

  if (operation === 'update' && payload?.filter) {
    return `${operation}:${tableName}:${sId}:${JSON.stringify(payload.filter)}`;
  }
  if (operation === 'delete_insert' && payload?.deleteFilter) {
    return `${operation}:${tableName}:${sId}:${JSON.stringify(payload.deleteFilter)}`;
  }
  if (operation === 'delete' && payload?.filter) {
    return `${operation}:${tableName}:${sId}:${JSON.stringify(payload.filter)}`;
  }
  if (operation === 'upsert' && (tableName === 'report_schools' || tableName === 'report_settings')) {
    return `${operation}:${tableName}:${sId}`;
  }
  return '';
};

export const toEpochMs = (ts) => {
  if (!ts) return 0;
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? 0 : parsed;
};

/**
 * Determines whether an incoming cloud score row is allowed to overwrite an existing local Dexie row.
 * Local unsynced rows (`synced === false` or pending in outbox) are NEVER overwritten by cloud pulls.
 */
export const shouldCloudOverwriteLocal = (localRow, cloudRow, hasPendingOutbox = false) => {
  if (!localRow) return true;
  if (localRow.synced === false || hasPendingOutbox) return false;

  const localMs = toEpochMs(localRow.updatedAt || localRow.updated_at);
  const cloudMs = toEpochMs(cloudRow?.updated_at ?? cloudRow?.updatedAt);

  if (localMs > 0 && cloudMs > 0) {
    if (cloudMs > localMs) return true;
    if (cloudMs < localMs) return false;
  } else if (cloudMs > 0 && localMs === 0) {
    return true;
  }

  // Equal or missing timestamps: update only if values actually differ
  const cloudTotal = Number(cloudRow?.total_score ?? cloudRow?.totalScore ?? 0);
  const localTotal = Number(localRow.totalScore ?? 0);
  const cloudClass = Number(cloudRow?.class_score ?? cloudRow?.classScore ?? 0);
  const localClass = Number(localRow.classScore ?? 0);
  const cloudSub = Boolean(cloudRow?.is_submitted ?? cloudRow?.isSubmitted);
  const localSub = Boolean(localRow.isSubmitted);

  return cloudTotal !== localTotal || cloudClass !== localClass || cloudSub !== localSub;
};

/**
 * Merges local Dexie scores and live Supabase cloud scores for report/viewer rendering.
 * Rules:
 *   1. Unsynced local edits (`synced === false`) ALWAYS win over cloud rows.
 *   2. Otherwise, the row with the newer `updatedAt` timestamp wins.
 *   3. Timestamp ties prefer `isSubmitted === true`, then cloud row.
 */
export const mergeScoreRecords = (localScores = [], cloudScores = [], learners = []) => {
  const canonicalMap = buildLearnerCanonicalMap(learners);
  const merged = new Map();

  for (const ls of localScores || []) {
    if (!ls) continue;
    const key = buildScoreNaturalKey(ls, canonicalMap);
    if (!key) continue;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, ls);
    } else {
      // Deduplicate any duplicate local rows (e.g. integer id + healed UUID)
      if (ls.synced === false && prev.synced !== false) {
        merged.set(key, ls);
      } else if (prev.synced !== false && toEpochMs(ls.updatedAt) >= toEpochMs(prev.updatedAt)) {
        merged.set(key, ls);
      }
    }
  }

  for (const cs of cloudScores || []) {
    if (!cs) continue;
    const key = buildScoreNaturalKey(cs, canonicalMap);
    if (!key) continue;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, cs);
      continue;
    }
    if (existing.synced === false) {
      // Never let stale cloud shadow an unsynced local edit
      continue;
    }
    const existingMs = toEpochMs(existing.updatedAt || existing.updated_at);
    const cloudMs = toEpochMs(cs.updatedAt || cs.updated_at);
    if (cloudMs > existingMs) {
      merged.set(key, cs);
    } else if (cloudMs === existingMs) {
      if (cs.isSubmitted && !existing.isSubmitted) {
        merged.set(key, cs);
      } else {
        merged.set(key, cs);
      }
    }
  }

  return Array.from(merged.values());
};

/**
 * Builds the effective subject list for a class report card:
 * Includes all subjects linked via `classSubjects` PLUS any subject in `subjects`
 * that already has recorded scores for learners in this class/term/year.
 * Prevents scores from disappearing when `classSubjects` is out-of-sync or unlinked.
 */
export const resolveEffectiveSubjectList = (classSubjects = [], subjects = [], selectedClassId, relevantScores = []) => {
  if (!subjects || !subjects.length) return [];
  const targetClassNum = Number(selectedClassId);
  const linkedIds = new Set();

  for (const cs of classSubjects || []) {
    if (!cs) continue;
    if (Number(cs.classId) === targetClassNum || String(cs.classId) === String(selectedClassId)) {
      if (cs.subjectId !== undefined && cs.subjectId !== null) {
        linkedIds.add(Number(cs.subjectId));
        linkedIds.add(String(cs.subjectId));
      }
    }
  }

  // Union with any subject that actually has recorded marks in relevantScores
  for (const sc of relevantScores || []) {
    if (!sc) continue;
    const sId = sc.subjectId ?? sc.subject_id;
    if (sId !== undefined && sId !== null) {
      const hasMarks =
        (sc.totalScore !== undefined && sc.totalScore !== null && Number(sc.totalScore) > 0) ||
        (sc.classScore !== undefined && sc.classScore !== null && Number(sc.classScore) > 0) ||
        (sc.examScore !== undefined && sc.examScore !== null && sc.examScore !== '') ||
        (Array.isArray(sc.caScores) && sc.caScores.some(v => v !== undefined && v !== null && v !== ''));
      if (hasMarks) {
        linkedIds.add(Number(sId));
        linkedIds.add(String(sId));
      }
    }
  }

  return subjects.filter(s => linkedIds.has(Number(s.id)) || linkedIds.has(String(s.id)));
};

/**
 * Safely resolves CA, Exam, Total, Grade, and Remark for a score record on a report card.
 * Falls back to persisted `rec.classScore` / `rec.totalScore` whenever `settings.caBreakdown`
 * or `rec.caScores` is missing, so valid submitted scores never render as 0 or '—'.
 */
export const resolveScoreCardNumbers = (rec, settings, gradingScale, helpers) => {
  const { calculateCaTotal, calculateExamTotal, calculateTotal, getGrade } = helpers;

  if (!rec) {
    const { grade, remark } = getGrade(null, gradingScale);
    return { hasCa: false, hasExam: false, ca: null, exam: null, total: null, grade, remark };
  }

  const hasCaArray = Array.isArray(rec.caScores) && rec.caScores.some(v => v !== undefined && v !== null && v !== '');
  const savedClassScore = rec.classScore ?? rec.class_score;
  const hasSavedClassScore = savedClassScore !== undefined && savedClassScore !== null && savedClassScore !== '' && !Number.isNaN(Number(savedClassScore));

  const rawExam = rec.examScore ?? rec.exam_score;
  const hasExamRaw = rawExam !== undefined && rawExam !== null && rawExam !== '' && !Number.isNaN(Number(rawExam));

  const savedTotal = rec.totalScore ?? rec.total_score;
  const hasSavedTotal = savedTotal !== undefined && savedTotal !== null && savedTotal !== '' && !Number.isNaN(Number(savedTotal));

  const hasValidSettings = Boolean(settings && Array.isArray(settings.caBreakdown) && settings.caBreakdown.length > 0);

  let ca = null;
  let hasCa = false;
  if (hasCaArray && hasValidSettings) {
    const computedCa = calculateCaTotal(rec.caScores, settings);
    // If computedCa is 0 despite a non-zero persisted classScore (e.g. CA breakdown weights changed), preserve persisted classScore
    if (computedCa === 0 && hasSavedClassScore && Number(savedClassScore) > 0) {
      ca = Number(savedClassScore);
    } else {
      ca = computedCa;
    }
    hasCa = true;
  } else if (hasSavedClassScore && (Number(savedClassScore) > 0 || hasCaArray || hasExamRaw || hasSavedTotal)) {
    ca = Number(savedClassScore);
    hasCa = Number(savedClassScore) > 0 || hasCaArray;
  }

  let exam = null;
  let hasExam = false;
  if (hasExamRaw) {
    if (hasValidSettings) {
      exam = calculateExamTotal(rawExam, settings);
    } else {
      // Fallback: if savedTotal and ca exist, derive weighted exam if rawExam looks unweighted (> 60), else use Number(rawExam)
      if (hasSavedTotal && ca !== null && Number(rawExam) > Number(savedTotal)) {
        exam = Math.max(0, parseFloat((Number(savedTotal) - ca).toFixed(2)));
      } else {
        exam = Number(rawExam);
      }
    }
    hasExam = true;
  }

  let total = null;
  if (hasCa || hasExam) {
    const computedTotal = calculateTotal(ca || 0, exam || 0);
    if (computedTotal === 0 && hasSavedTotal && Number(savedTotal) > 0) {
      total = Number(savedTotal);
    } else {
      total = computedTotal;
    }
  } else if (hasSavedTotal && Number(savedTotal) > 0) {
    total = Number(savedTotal);
  }

  const gradeInfo = getGrade(total, gradingScale);
  const grade = (total !== null && gradeInfo?.grade && gradeInfo.grade !== 'N/A')
    ? gradeInfo.grade
    : (rec.grade || gradeInfo.grade);
  const remark = (total !== null && gradeInfo?.remark && gradeInfo.remark !== 'No Score')
    ? gradeInfo.remark
    : (rec.remark || gradeInfo.remark);

  return { hasCa, hasExam, ca, exam, total, grade, remark };
};
