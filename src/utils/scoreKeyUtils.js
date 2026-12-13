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
 * Resolves a score row's term with fallback (matches Check Scores behavior for legacy null/blank rows).
 */
export const resolveScoreTerm = (term, fallbackTerm = 'Term 1') => {
  const clean = normalizeTerm(term);
  if (clean) return clean;
  return normalizeTerm(fallbackTerm) || 'Term 1';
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
 * Resolves a score row's academic year with fallback (matches Check Scores behavior for legacy null/blank rows).
 */
export const resolveScoreAcademicYear = (year, fallbackYear = '2025/2026') => {
  const clean = normalizeAcademicYear(year);
  if (clean) return clean;
  return normalizeAcademicYear(fallbackYear) || '2025/2026';
};

/**
 * Normalizes ca_scores / caScores into a clean Array even if stored as JSON string or null.
 */
export const normalizeCaScores = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch (_) {
      return [];
    }
  }
  return [];
};

/**
 * Normalizes a class, subject, or learner name for case/whitespace-insensitive equivalence.
 */
export const normalizeEntityName = (name) => {
  if (name === undefined || name === null) return '';
  return String(name).trim().toLowerCase().replace(/\s+/g, ' ');
};

/**
 * Deduplicates a class or subject list by normalized name while preserving all sibling IDs in `aliasIds`.
 * Prefers keeping the item whose ID appears in `preferredIdSet` (e.g. linked in classSubjects or has scores).
 */
export const dedupeCatalogByName = (items = [], preferredIdSet = null) => {
  if (!Array.isArray(items) || items.length === 0) return [];
  const groups = new Map();
  const unnamed = [];

  for (const item of items) {
    if (!item) continue;
    const norm = normalizeEntityName(item.name);
    if (!norm) {
      unnamed.push({
        ...item,
        aliasIds: Array.from(new Set([
          item.id,
          item.supabaseId,
          ...(Array.isArray(item.aliasIds) ? item.aliasIds : [])
        ].filter(v => v !== undefined && v !== null && v !== '').map(String)))
      });
      continue;
    }
    if (!groups.has(norm)) {
      groups.set(norm, []);
    }
    groups.get(norm).push(item);
  }

  const result = [];
  for (const [, group] of groups.entries()) {
    const aliasSet = new Set();
    let chosen = group[0];
    let chosenScore = -1;

    for (const candidate of group) {
      const ids = [
        candidate.id,
        candidate.supabaseId,
        ...(Array.isArray(candidate.aliasIds) ? candidate.aliasIds : [])
      ].filter(v => v !== undefined && v !== null && v !== '');

      for (const id of ids) {
        aliasSet.add(String(id));
        if (!Number.isNaN(Number(id))) aliasSet.add(String(Number(id)));
      }

      let prefScore = 0;
      if (preferredIdSet && ids.some(id => preferredIdSet.has(String(id)) || preferredIdSet.has(Number(id)))) {
        prefScore += 10;
      }
      if (candidate.supabaseId) prefScore += 2;
      if (prefScore > chosenScore) {
        chosen = candidate;
        chosenScore = prefScore;
      }
    }

    result.push({
      ...chosen,
      aliasIds: Array.from(aliasSet)
    });
  }

  return [...result, ...unnamed];
};

/**
 * Returns a Set of all stringified IDs representing a subject and any duplicate-named sibling subjects.
 */
export const getSiblingSubjectIds = (subjects = [], targetSubjectId) => {
  const ids = new Set();
  if (targetSubjectId === undefined || targetSubjectId === null || targetSubjectId === '') return ids;
  const targetStr = String(targetSubjectId);
  ids.add(targetStr);
  if (!Number.isNaN(Number(targetSubjectId))) ids.add(String(Number(targetSubjectId)));

  if (!Array.isArray(subjects) || subjects.length === 0) return ids;

  const matched = subjects.filter(s => {
    if (!s) return false;
    if (String(s.id) === targetStr) return true;
    if (!Number.isNaN(Number(s.id)) && !Number.isNaN(Number(targetSubjectId)) && Number(s.id) === Number(targetSubjectId)) return true;
    if (s.supabaseId && String(s.supabaseId) === targetStr) return true;
    if (Array.isArray(s.aliasIds) && s.aliasIds.some(a => String(a) === targetStr)) return true;
    return false;
  });

  const targetNames = new Set(matched.map(s => normalizeEntityName(s.name)).filter(Boolean));
  for (const s of subjects) {
    if (!s) continue;
    const sNorm = normalizeEntityName(s.name);
    const isDirect = matched.includes(s);
    if (isDirect || (sNorm && targetNames.has(sNorm))) {
      if (s.id !== undefined && s.id !== null) {
        ids.add(String(s.id));
        if (!Number.isNaN(Number(s.id))) ids.add(String(Number(s.id)));
      }
      if (s.supabaseId) ids.add(String(s.supabaseId));
      if (Array.isArray(s.aliasIds)) {
        s.aliasIds.forEach(a => {
          if (a !== undefined && a !== null && a !== '') ids.add(String(a));
        });
      }
    }
  }

  return ids;
};

/**
 * Returns a Set of all stringified IDs representing a class and any duplicate-named sibling classes.
 */
export const getSiblingClassIds = (classes = [], targetClassId) => {
  const ids = new Set();
  if (targetClassId === undefined || targetClassId === null || targetClassId === '') return ids;
  const targetStr = String(targetClassId);
  ids.add(targetStr);
  if (!Number.isNaN(Number(targetClassId))) ids.add(String(Number(targetClassId)));

  if (!Array.isArray(classes) || classes.length === 0) return ids;

  const matched = classes.filter(c => {
    if (!c) return false;
    if (String(c.id) === targetStr) return true;
    if (!Number.isNaN(Number(c.id)) && !Number.isNaN(Number(targetClassId)) && Number(c.id) === Number(targetClassId)) return true;
    if (c.supabaseId && String(c.supabaseId) === targetStr) return true;
    if (Array.isArray(c.aliasIds) && c.aliasIds.some(a => String(a) === targetStr)) return true;
    return false;
  });

  const targetNames = new Set(matched.map(c => normalizeEntityName(c.name)).filter(Boolean));
  for (const c of classes) {
    if (!c) continue;
    const cNorm = normalizeEntityName(c.name);
    const isDirect = matched.includes(c);
    if (isDirect || (cNorm && targetNames.has(cNorm))) {
      if (c.id !== undefined && c.id !== null) {
        ids.add(String(c.id));
        if (!Number.isNaN(Number(c.id))) ids.add(String(Number(c.id)));
      }
      if (c.supabaseId) ids.add(String(c.supabaseId));
      if (Array.isArray(c.aliasIds)) {
        c.aliasIds.forEach(a => {
          if (a !== undefined && a !== null && a !== '') ids.add(String(a));
        });
      }
    }
  }

  return ids;
};

/**
 * Builds a map from any subject ID to a canonical subject key (by normalized name when available).
 */
export const buildSubjectCanonicalMap = (subjects = []) => {
  const map = new Map();
  for (const s of subjects || []) {
    if (!s) continue;
    const norm = normalizeEntityName(s.name);
    const fallbackKey = s.id !== undefined && s.id !== null && !Number.isNaN(Number(s.id))
      ? String(Number(s.id))
      : String(s.id ?? s.supabaseId ?? '');
    const canonical = norm ? `subj:${norm}` : fallbackKey;
    if (!canonical) continue;

    const ids = [
      s.id,
      s.supabaseId,
      ...(Array.isArray(s.aliasIds) ? s.aliasIds : [])
    ].filter(v => v !== undefined && v !== null && v !== '');

    for (const id of ids) {
      map.set(String(id), canonical);
      if (!Number.isNaN(Number(id))) map.set(String(Number(id)), canonical);
    }
  }
  return map;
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
 * (local Dexie integer id, UUID supabaseId, aliasSupabaseIds, regNumber, etc.).
 */
export const getLearnerKeySet = (learner) => {
  const set = new Set();
  if (!learner) return set;
  const candidates = [
    learner.id,
    learner.supabaseId,
    learner.supabase_id,
    learner.learnerId,
    learner.regNumber,
    learner.reg_number,
    learner.enrollmentCode,
    ...(Array.isArray(learner.aliasSupabaseIds) ? learner.aliasSupabaseIds : []),
    ...(Array.isArray(learner.aliasIds) ? learner.aliasIds : [])
  ];
  for (const c of candidates) {
    if (c !== undefined && c !== null && String(c).trim() !== '') {
      set.add(String(c).trim());
    }
  }
  return set;
};

/**
 * True if a score record belongs to the given learner (across local id, supabaseId, alias UUIDs, or regNumber).
 */
export const scoreMatchesLearner = (score, learner, learnerCanonicalMap = null) => {
  if (!score || !learner) return false;
  const rawId = score.learnerId ?? score.learner_id;
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') return false;
  const rawStr = String(rawId).trim();
  const keySet = getLearnerKeySet(learner);
  if (keySet.has(rawStr)) return true;

  if (learnerCanonicalMap) {
    const scoreCanon = learnerCanonicalMap.get(rawStr);
    if (scoreCanon) {
      for (const k of keySet) {
        if (learnerCanonicalMap.get(k) === scoreCanon) return true;
      }
    }
  }
  return false;
};

/**
 * Builds a map from any learner identifier (id, supabaseId, aliasSupabaseIds, regNumber, or duplicate learner copy)
 * to a single canonical key (preferring supabaseId when available).
 */
export const buildLearnerCanonicalMap = (learners = []) => {
  const map = new Map();
  const canonicalByReg = new Map();
  const canonicalByNameClass = new Map();

  for (const l of learners || []) {
    if (!l) continue;
    const regKey = normalizeEntityName(l.regNumber || l.reg_number || '');
    const fullName = normalizeEntityName(l.fullName || l.full_name || `${l.firstName || ''} ${l.lastName || ''}`);
    const clsVal = l.currentClassId ?? l.classId ?? l.class_id ?? '';
    const nameClassKey = fullName ? `${fullName}|${clsVal}` : '';

    let canonical = '';
    if (regKey && canonicalByReg.has(regKey)) {
      canonical = canonicalByReg.get(regKey);
    } else if (!regKey && nameClassKey && canonicalByNameClass.has(nameClassKey)) {
      canonical = canonicalByNameClass.get(nameClassKey);
    } else {
      canonical = l.supabaseId
        ? String(l.supabaseId)
        : (l.id !== undefined && l.id !== null ? String(l.id) : '');
    }

    if (!canonical) continue;
    if (regKey && !canonicalByReg.has(regKey)) canonicalByReg.set(regKey, canonical);
    if (nameClassKey && !canonicalByNameClass.has(nameClassKey)) canonicalByNameClass.set(nameClassKey, canonical);

    for (const k of getLearnerKeySet(l)) {
      map.set(k, canonical);
    }
  }
  return map;
};

export const buildScoreNaturalKey = (score, learnerCanonicalMap = null, subjectCanonicalMap = null) => {
  if (!score) return '';
  const schoolId = String(score.schoolId ?? score.school_id ?? '');
  const rawLearnerId = String(score.learnerId ?? score.learner_id ?? '').trim();
  const canonicalLearner = (learnerCanonicalMap && learnerCanonicalMap.get(rawLearnerId)) || rawLearnerId;
  const rawSubj = score.subjectId ?? score.subject_id;
  const rawSubjStr = rawSubj !== undefined && rawSubj !== null && !Number.isNaN(Number(rawSubj))
    ? String(Number(rawSubj))
    : String(rawSubj ?? '');
  const subjKey = (subjectCanonicalMap && (subjectCanonicalMap.get(String(rawSubj ?? '')) || subjectCanonicalMap.get(rawSubjStr))) || rawSubjStr;
  const tKey = termKey(score.term) || '1';
  const yKey = yearKey(score.academicYear ?? score.academic_year) || '20252026';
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

export const scoreRecordHasMarks = (sc) => {
  if (!sc) return false;
  const caArr = normalizeCaScores(sc.caScores ?? sc.ca_scores);
  if (caArr.some(v => v !== undefined && v !== null && v !== '')) return true;
  const examRaw = sc.examScore ?? sc.exam_score;
  if (examRaw !== undefined && examRaw !== null && examRaw !== '') return true;
  if (Number(sc.totalScore ?? sc.total_score ?? 0) > 0) return true;
  if (Number(sc.classScore ?? sc.class_score ?? 0) > 0) return true;
  return false;
};

/**
 * Determines whether an incoming cloud score row is allowed to overwrite an existing local Dexie row.
 * Local unsynced rows (`synced === false` or pending in outbox) are NEVER overwritten by cloud pulls.
 */
export const shouldCloudOverwriteLocal = (localRow, cloudRow, hasPendingOutbox = false) => {
  if (!localRow) return true;
  if (localRow.synced === false || hasPendingOutbox) return false;

  const localHasMarks = scoreRecordHasMarks(localRow);
  const cloudHasMarks = scoreRecordHasMarks(cloudRow);
  if (!localHasMarks && cloudHasMarks) return true;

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
 *   2. Non-empty score records win over empty 0-mark phantom duplicates across sibling IDs.
 *   3. Otherwise, the row with the newer `updatedAt` timestamp wins.
 *   4. Timestamp ties prefer `isSubmitted === true`, then cloud row.
 */
export const mergeScoreRecords = (localScores = [], cloudScores = [], learners = [], subjects = []) => {
  const canonicalLearnerMap = buildLearnerCanonicalMap(learners);
  const canonicalSubjectMap = buildSubjectCanonicalMap(subjects);
  const merged = new Map();

  for (const ls of localScores || []) {
    if (!ls) continue;
    const key = buildScoreNaturalKey(ls, canonicalLearnerMap, canonicalSubjectMap);
    if (!key) continue;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, ls);
    } else {
      if (ls.synced === false && prev.synced !== false) {
        merged.set(key, ls);
      } else if (prev.synced !== false) {
        const lsMarks = scoreRecordHasMarks(ls);
        const prevMarks = scoreRecordHasMarks(prev);
        if (lsMarks && !prevMarks) {
          merged.set(key, ls);
        } else if (lsMarks === prevMarks && toEpochMs(ls.updatedAt) >= toEpochMs(prev.updatedAt)) {
          merged.set(key, ls);
        }
      }
    }
  }

  for (const cs of cloudScores || []) {
    if (!cs) continue;
    const key = buildScoreNaturalKey(cs, canonicalLearnerMap, canonicalSubjectMap);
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
    const existingMarks = scoreRecordHasMarks(existing);
    const cloudMarks = scoreRecordHasMarks(cs);
    if (cloudMarks && !existingMarks) {
      merged.set(key, cs);
      continue;
    }
    if (existingMarks && !cloudMarks) {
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
 * Builds the effective subject list for a class report card or score sheet:
 * Includes all subjects linked via `classSubjects` (across sibling class IDs) PLUS any subject
 * that already has recorded scores for learners in this class/term/year (across sibling subject IDs).
 * Deduplicates by normalized subject name and attaches `aliasIds` so duplicate subjects never hide scores.
 */
export const resolveEffectiveSubjectList = (
  classSubjects = [],
  subjects = [],
  selectedClassId,
  relevantScores = [],
  classes = []
) => {
  const siblingClassIds = getSiblingClassIds(classes, selectedClassId);
  const linkedIds = new Set();

  for (const cs of classSubjects || []) {
    if (!cs) continue;
    const cIdStr = String(cs.classId ?? cs.class_id ?? '');
    const cIdNumStr = !Number.isNaN(Number(cIdStr)) ? String(Number(cIdStr)) : cIdStr;
    if (siblingClassIds.has(cIdStr) || siblingClassIds.has(cIdNumStr)) {
      const sId = cs.subjectId ?? cs.subject_id;
      if (sId !== undefined && sId !== null && sId !== '') {
        linkedIds.add(String(sId));
        if (!Number.isNaN(Number(sId))) linkedIds.add(String(Number(sId)));
      }
    }
  }

  const scoredIds = new Set();
  for (const sc of relevantScores || []) {
    if (!sc) continue;
    const sId = sc.subjectId ?? sc.subject_id;
    if (sId !== undefined && sId !== null && sId !== '' && scoreRecordHasMarks(sc)) {
      const sStr = String(sId);
      linkedIds.add(sStr);
      scoredIds.add(sStr);
      if (!Number.isNaN(Number(sId))) {
        linkedIds.add(String(Number(sId)));
        scoredIds.add(String(Number(sId)));
      }
    }
  }

  // Also include any subject that shares a normalized name with any linked/scored subject ID
  const linkedNames = new Set();
  const knownSubjectIds = new Set();
  for (const s of subjects || []) {
    if (!s) continue;
    const sIds = [
      s.id,
      s.supabaseId,
      ...(Array.isArray(s.aliasIds) ? s.aliasIds : [])
    ].filter(v => v !== undefined && v !== null && v !== '');
    for (const id of sIds) {
      knownSubjectIds.add(String(id));
      if (!Number.isNaN(Number(id))) knownSubjectIds.add(String(Number(id)));
    }
    if (sIds.some(id => linkedIds.has(String(id)) || (!Number.isNaN(Number(id)) && linkedIds.has(String(Number(id)))))) {
      const norm = normalizeEntityName(s.name);
      if (norm) linkedNames.add(norm);
    }
  }

  const matchedSubjects = (subjects || []).filter(s => {
    if (!s) return false;
    const sIds = [
      s.id,
      s.supabaseId,
      ...(Array.isArray(s.aliasIds) ? s.aliasIds : [])
    ].filter(v => v !== undefined && v !== null && v !== '');
    if (sIds.some(id => linkedIds.has(String(id)) || (!Number.isNaN(Number(id)) && linkedIds.has(String(Number(id)))))) {
      return true;
    }
    const norm = normalizeEntityName(s.name);
    return Boolean(norm && linkedNames.has(norm));
  });

  // Synthesize placeholder subject entries for any scored subjectId whose catalog row hasn't synced yet
  for (const rawId of scoredIds) {
    if (!knownSubjectIds.has(rawId)) {
      const numId = !Number.isNaN(Number(rawId)) ? Number(rawId) : rawId;
      knownSubjectIds.add(String(rawId));
      matchedSubjects.push({
        id: numId,
        name: `Subject #${rawId}`,
        aliasIds: [String(rawId)]
      });
    }
  }

  return dedupeCatalogByName(matchedSubjects, linkedIds);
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

  const caArray = normalizeCaScores(rec.caScores ?? rec.ca_scores);
  const hasCaArray = caArray.some(v => v !== undefined && v !== null && v !== '');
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
    const computedCa = calculateCaTotal(caArray, settings);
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
  } else if (hasSavedTotal && Number(savedTotal) > 0 && ca !== null && Number(savedTotal) > ca) {
    // Derive weighted exam when totalScore & classScore exist without raw examScore
    exam = parseFloat((Number(savedTotal) - ca).toFixed(2));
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
