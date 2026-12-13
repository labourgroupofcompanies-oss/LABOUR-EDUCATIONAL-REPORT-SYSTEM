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

const ADMIN_ROLE_SET = new Set([
  'super_admin',
  'headteacher',
  'head_teacher',
  'admin',
  'school_admin',
  'developer',
  'platform_admin',
  'proprietor'
]);

/**
 * Case-insensitive check for administrative / headteacher / platform-admin privileges.
 */
export const isAdminRole = (userOrRole) => {
  if (!userOrRole) return false;
  if (typeof userOrRole === 'object' && userOrRole.isImpersonating) return true;
  const rawRole = typeof userOrRole === 'string' ? userOrRole : userOrRole.role;
  if (!rawRole) return false;
  const normalized = String(rawRole).trim().toLowerCase().replace(/\s+/g, '_');
  return ADMIN_ROLE_SET.has(normalized);
};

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
 * Normalizes ca_scores / caScores into a clean Array even if stored as JSON string,
 * Postgres array literal ("{12,15}"), object map, single number, or null.
 */
export const normalizeCaScores = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return [raw];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch (_) {
        return [];
      }
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          return Object.values(parsed).flatMap(v => (Array.isArray(v) ? v : [v]));
        }
      } catch (_) {
        // Handle Postgres literal array format e.g. "{12,15,18}"
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return [];
        return inner.split(',').map(part => {
          const item = part.trim().replace(/^"|"$/g, '');
          if (item === '' || item.toLowerCase() === 'null') return '';
          const num = Number(item);
          return Number.isNaN(num) ? item : num;
        });
      }
    }
    const asNum = Number(trimmed);
    if (!Number.isNaN(asNum)) return [asNum];
    return [];
  }
  if (raw && typeof raw === 'object') {
    return Object.values(raw).flatMap(v => (Array.isArray(v) ? v : [v]));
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
 * Builds a map from any class ID to a canonical class key (by normalized name when available).
 */
export const buildClassCanonicalMap = (classes = []) => {
  const map = new Map();
  for (const c of classes || []) {
    if (!c) continue;
    const norm = normalizeEntityName(c.name);
    const fallbackKey = c.id !== undefined && c.id !== null && !Number.isNaN(Number(c.id))
      ? String(Number(c.id))
      : String(c.id ?? c.supabaseId ?? '');
    const canonical = norm ? `cls:${norm}` : fallbackKey;
    if (!canonical) continue;

    const ids = [
      c.id,
      c.supabaseId,
      ...(Array.isArray(c.aliasIds) ? c.aliasIds : [])
    ].filter(v => v !== undefined && v !== null && v !== '');

    for (const id of ids) {
      map.set(String(id), canonical);
      if (!Number.isNaN(Number(id))) map.set(String(Number(id)), canonical);
    }
  }
  return map;
};

const PLACEHOLDER_REG_SET = new Set(['', '-', '—', '--', 'n/a', 'na', 'none', 'null', 'undefined', 'nil']);

export const isPlaceholderRegNumber = (reg) => {
  if (reg === undefined || reg === null) return true;
  const norm = normalizeEntityName(reg);
  return PLACEHOLDER_REG_SET.has(norm);
};

export const isAutoGeneratedRegNumber = (reg) => {
  if (isPlaceholderRegNumber(reg)) return false;
  return /^reg-\d{8,}/i.test(String(reg).trim());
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
  const directCandidates = [
    learner.id,
    learner.supabaseId,
    learner.supabase_id,
    learner.learnerId,
    learner.enrollmentCode,
    ...(Array.isArray(learner.aliasSupabaseIds) ? learner.aliasSupabaseIds : []),
    ...(Array.isArray(learner.aliasIds) ? learner.aliasIds : [])
  ];
  for (const c of directCandidates) {
    if (c !== undefined && c !== null && String(c).trim() !== '') {
      set.add(String(c).trim());
    }
  }
  const regCandidates = [learner.regNumber, learner.reg_number];
  for (const r of regCandidates) {
    if (!isPlaceholderRegNumber(r)) {
      set.add(String(r).trim());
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
 * Uses disjoint-set unification across direct IDs, non-placeholder regNumber, same normalized fullName + canonical class,
 * and unambiguous school-wide fullName for orphaned/auto-created learner copies.
 */
export const buildLearnerCanonicalMap = (learners = [], classes = []) => {
  const map = new Map();
  const validLearners = (learners || []).filter(Boolean);
  const n = validLearners.length;
  if (n === 0) return map;

  const classCanonMap = buildClassCanonicalMap(classes);
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    let curr = x;
    while (curr !== root) {
      const nxt = parent[curr];
      parent[curr] = root;
      curr = nxt;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const meta = validLearners.map((l) => {
    const rawReg = l.regNumber ?? l.reg_number ?? '';
    const regNorm = isPlaceholderRegNumber(rawReg) ? '' : normalizeEntityName(rawReg);
    const isAutoReg = isAutoGeneratedRegNumber(rawReg);
    const fullName = normalizeEntityName(
      l.fullName || l.full_name || `${l.firstName || ''} ${l.lastName || ''}`
    );
    const rawCls = l.currentClassId ?? l.classId ?? l.class_id ?? '';
    const clsStr = rawCls !== undefined && rawCls !== null ? String(rawCls).trim() : '';
    const numClsStr = clsStr && !Number.isNaN(Number(clsStr)) ? String(Number(clsStr)) : '';
    const canonCls = clsStr
      ? (classCanonMap.get(clsStr) || (numClsStr ? classCanonMap.get(numClsStr) : '') || `cls_id:${clsStr}`)
      : '';
    const gender = normalizeEntityName(l.gender || '');
    const dob = String(l.dateOfBirth || l.date_of_birth || l.dob || '').trim();
    const directIds = [
      l.id,
      l.supabaseId,
      l.supabase_id,
      l.learnerId,
      ...(Array.isArray(l.aliasSupabaseIds) ? l.aliasSupabaseIds : []),
      ...(Array.isArray(l.aliasIds) ? l.aliasIds : [])
    ]
      .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
      .map(v => String(v).trim());

    return { l, regNorm, isAutoReg, fullName, canonCls, gender, dob, directIds };
  });

  // 1. Direct ID & alias overlap
  const byDirectId = new Map();
  for (let i = 0; i < n; i++) {
    for (const id of meta[i].directIds) {
      if (byDirectId.has(id)) {
        union(byDirectId.get(id), i);
      } else {
        byDirectId.set(id, i);
      }
    }
  }

  // 2. Non-placeholder normalized regNumber
  const byReg = new Map();
  for (let i = 0; i < n; i++) {
    const { regNorm } = meta[i];
    if (!regNorm) continue;
    if (byReg.has(regNorm)) {
      union(byReg.get(regNorm), i);
    } else {
      byReg.set(regNorm, i);
    }
  }

  // 3. Same normalized fullName + same canonical class
  const byNameClass = new Map();
  for (let i = 0; i < n; i++) {
    const { fullName, canonCls } = meta[i];
    if (!fullName || !canonCls) continue;
    const key = `${fullName}|${canonCls}`;
    if (!byNameClass.has(key)) {
      byNameClass.set(key, i);
    } else {
      const prevIdx = byNameClass.get(key);
      const a = meta[prevIdx];
      const b = meta[i];
      const conflictingBio =
        (a.gender && b.gender && a.gender !== b.gender) ||
        (a.dob && b.dob && a.dob !== b.dob);
      if (!conflictingBio) {
        union(prevIdx, i);
      }
    }
  }

  // 4. Unambiguous school-wide fullName unification for orphaned-class or auto-reg duplicate copies
  const byNameAll = new Map();
  for (let i = 0; i < n; i++) {
    const { fullName } = meta[i];
    if (!fullName) continue;
    if (!byNameAll.has(fullName)) byNameAll.set(fullName, []);
    byNameAll.get(fullName).push(i);
  }
  for (const indices of byNameAll.values()) {
    if (indices.length < 2) continue;
    const classedIndices = indices.filter(idx => Boolean(meta[idx].canonCls));
    const distinctClassSet = new Set(classedIndices.map(idx => meta[idx].canonCls));
    // If all copies with a class belong to at most ONE canonical class across the school,
    // unify any orphaned-class or auto-reg/blank-reg sibling copy with the same fullName.
    if (distinctClassSet.size <= 1) {
      const anchor = classedIndices.length > 0 ? classedIndices[0] : indices[0];
      for (const idx of indices) {
        if (idx === anchor) continue;
        const a = meta[anchor];
        const b = meta[idx];
        const conflictingBio =
          (a.gender && b.gender && a.gender !== b.gender) ||
          (a.dob && b.dob && a.dob !== b.dob);
        const eitherMissingClassOrAutoReg =
          !a.canonCls || !b.canonCls || !a.regNorm || !b.regNorm || a.isAutoReg || b.isAutoReg;
        if (!conflictingBio && eitherMissingClassOrAutoReg) {
          union(anchor, idx);
        }
      }
    }
  }

  // Group components and select best canonical key per component (preferring UUID supabaseId)
  const components = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(meta[i]);
  }

  for (const group of components.values()) {
    let bestKey = '';
    let bestScore = -1;
    for (const item of group) {
      const supId = item.l.supabaseId || item.l.supabase_id;
      const candidateKey = supId
        ? String(supId).trim()
        : (item.l.id !== undefined && item.l.id !== null ? String(item.l.id).trim() : '');
      if (!candidateKey) continue;
      let score = 0;
      if (isUuid(supId)) score += 20;
      else if (supId) score += 10;
      if (item.canonCls) score += 5;
      if (item.regNorm && !item.isAutoReg) score += 4;
      const statusNorm = normalizeEntityName(item.l.status || 'active');
      if (statusNorm === 'active' || !statusNorm) score += 2;
      if (score > bestScore) {
        bestScore = score;
        bestKey = candidateKey;
      }
    }
    if (!bestKey) continue;
    for (const item of group) {
      for (const k of getLearnerKeySet(item.l)) {
        map.set(k, bestKey);
      }
    }
  }

  return map;
};

/**
 * Scores and merges two duplicate copies of the same learner, returning the richer record
 * while preserving all alias IDs and non-empty fields from both copies.
 */
export const pickPreferredLearnerCopy = (existing, candidate, preferredClassIdSet = null) => {
  if (!existing) return candidate;
  if (!candidate) return existing;

  const scoreCopy = (l) => {
    let s = 0;
    const cls = String(l.currentClassId ?? l.classId ?? l.class_id ?? '');
    if (preferredClassIdSet && cls && (preferredClassIdSet.has(cls) || (!Number.isNaN(Number(cls)) && preferredClassIdSet.has(String(Number(cls)))))) {
      s += 25;
    }
    if (l.synced === false) s += 20;
    if (isUuid(l.supabaseId || l.supabase_id)) s += 10;
    const reg = l.regNumber || l.reg_number || '';
    if (!isPlaceholderRegNumber(reg) && !isAutoGeneratedRegNumber(reg)) s += 8;
    if (l.guardianContact || l.guardian_contact || l.parentPhone) s += 4;
    if (l.ghanaianLanguage || l.ghanaian_language) s += 2;
    if (typeof l.id === 'number') s += 2;
    const statusNorm = normalizeEntityName(l.status || 'active');
    if (statusNorm === 'active' || !statusNorm) s += 2;
    return s;
  };

  const primary = scoreCopy(candidate) > scoreCopy(existing) ? candidate : existing;
  const secondary = primary === candidate ? existing : candidate;

  const aliasSupabaseIds = Array.from(new Set([
    primary.supabaseId,
    primary.supabase_id,
    secondary.supabaseId,
    secondary.supabase_id,
    ...(Array.isArray(primary.aliasSupabaseIds) ? primary.aliasSupabaseIds : []),
    ...(Array.isArray(secondary.aliasSupabaseIds) ? secondary.aliasSupabaseIds : [])
  ].filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(v => String(v).trim())));

  const aliasIds = Array.from(new Set([
    primary.id,
    secondary.id,
    ...aliasSupabaseIds,
    ...(Array.isArray(primary.aliasIds) ? primary.aliasIds : []),
    ...(Array.isArray(secondary.aliasIds) ? secondary.aliasIds : [])
  ].filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(v => String(v).trim())));

  const primaryReg = primary.regNumber || primary.reg_number || '';
  const secondaryReg = secondary.regNumber || secondary.reg_number || '';
  const chosenReg = (!isPlaceholderRegNumber(primaryReg) && !isAutoGeneratedRegNumber(primaryReg))
    ? primaryReg
    : ((!isPlaceholderRegNumber(secondaryReg) && !isAutoGeneratedRegNumber(secondaryReg)) ? secondaryReg : (primaryReg || secondaryReg));

  return {
    ...secondary,
    ...primary,
    supabaseId: primary.supabaseId || primary.supabase_id || secondary.supabaseId || secondary.supabase_id || undefined,
    regNumber: chosenReg || primary.regNumber,
    guardianContact: primary.guardianContact || primary.guardian_contact || secondary.guardianContact || secondary.guardian_contact || '',
    ghanaianLanguage: primary.ghanaianLanguage || primary.ghanaian_language || secondary.ghanaianLanguage || secondary.ghanaian_language || '',
    gender: primary.gender || secondary.gender || '',
    house: primary.house || secondary.house || '',
    photo: primary.photo || secondary.photo || null,
    aliasSupabaseIds,
    aliasIds
  };
};

/**
 * Deduplicates an array of learners into one unified record per canonical learner,
 * preserving all alias IDs so score lookups match across every duplicate copy.
 */
export const dedupeLearnersByCanonical = (learners = [], classes = [], preferredClassIdSet = null, prebuiltCanonicalMap = null) => {
  if (!Array.isArray(learners) || learners.length === 0) return [];
  const canonMap = prebuiltCanonicalMap || buildLearnerCanonicalMap(learners, classes);
  const grouped = new Map();
  const unmapped = [];

  for (const l of learners) {
    if (!l) continue;
    let canonKey = '';
    for (const k of getLearnerKeySet(l)) {
      if (canonMap.has(k)) {
        canonKey = canonMap.get(k);
        break;
      }
    }
    if (!canonKey) {
      unmapped.push(l);
      continue;
    }
    if (!grouped.has(canonKey)) {
      grouped.set(canonKey, l);
    } else {
      grouped.set(canonKey, pickPreferredLearnerCopy(grouped.get(canonKey), l, preferredClassIdSet));
    }
  }

  return [...grouped.values(), ...unmapped];
};

/**
 * Merges local Dexie catalog items (classes or subjects) with live Supabase rows in memory.
 * Preserves local primary IDs while attaching cloud UUIDs & aliasIds and surfacing cloud-only records.
 */
export const mergeCatalogWithCloud = (localItems = [], cloudItems = []) => {
  const result = (localItems || []).filter(Boolean).map(item => ({
    ...item,
    aliasIds: Array.from(new Set([
      item.id,
      item.supabaseId,
      ...(Array.isArray(item.aliasIds) ? item.aliasIds : [])
    ].filter(v => v !== undefined && v !== null && v !== '').map(String)))
  }));

  for (const ci of cloudItems || []) {
    if (!ci) continue;
    const cloudId = String(ci.supabaseId || ci.id || '').trim();
    const cloudNorm = normalizeEntityName(ci.name);
    const matchIdx = result.findIndex(li =>
      (cloudId && (String(li.supabaseId || '') === cloudId || String(li.id || '') === cloudId || li.aliasIds.includes(cloudId))) ||
      (cloudNorm && normalizeEntityName(li.name) === cloudNorm)
    );

    if (matchIdx >= 0) {
      const existing = result[matchIdx];
      const nextAliases = Array.from(new Set([
        ...existing.aliasIds,
        ...(cloudId ? [cloudId] : [])
      ]));
      result[matchIdx] = {
        ...existing,
        supabaseId: existing.supabaseId || cloudId || undefined,
        schoolId: existing.schoolId || ci.school_id || ci.schoolId,
        aliasIds: nextAliases
      };
    } else {
      result.push({
        ...ci,
        id: ci.id,
        supabaseId: cloudId || undefined,
        schoolId: ci.schoolId || ci.school_id,
        name: ci.name || '',
        aliasIds: cloudId ? [cloudId] : []
      });
    }
  }

  return result;
};

/**
 * Merges local Dexie classSubjects with live Supabase report_class_subjects rows.
 */
export const mergeClassSubjectsWithCloud = (localLinks = [], cloudLinks = []) => {
  const merged = [];
  const seen = new Set();

  for (const ls of localLinks || []) {
    if (!ls) continue;
    const cId = ls.classId ?? ls.class_id;
    const sId = ls.subjectId ?? ls.subject_id;
    if (cId === undefined || cId === null || sId === undefined || sId === null) continue;
    const key = `${String(cId)}|${String(sId)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      ...ls,
      classId: cId,
      subjectId: sId,
      schoolId: ls.schoolId || ls.school_id
    });
  }

  for (const cs of cloudLinks || []) {
    if (!cs) continue;
    const cId = cs.classId ?? cs.class_id;
    const sId = cs.subjectId ?? cs.subject_id;
    if (cId === undefined || cId === null || sId === undefined || sId === null) continue;
    const key = `${String(cId)}|${String(sId)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      id: cs.id,
      supabaseId: cs.id,
      classId: cId,
      subjectId: sId,
      schoolId: cs.schoolId || cs.school_id
    });
  }

  return merged;
};

/**
 * Normalizes live Supabase report_learners rows and merges them with local Dexie learners.
 */
export const mergeLearnersWithCloud = (localLearners = [], cloudLearners = [], classes = []) => {
  const normalizedCloud = (cloudLearners || []).filter(Boolean).map(cl => {
    const fullName = cl.fullName || cl.full_name || `${cl.firstName || cl.first_name || ''} ${cl.lastName || cl.last_name || ''}`.trim();
    const parts = String(fullName || '').trim().split(/\s+/);
    const cls = cl.currentClassId ?? cl.classId ?? cl.class_id ?? null;
    const supId = cl.supabaseId || cl.id;
    return {
      ...cl,
      id: cl.id,
      supabaseId: supId,
      schoolId: cl.schoolId || cl.school_id,
      fullName,
      firstName: cl.firstName || cl.first_name || parts[0] || '',
      lastName: cl.lastName || cl.last_name || parts.slice(1).join(' ') || '',
      regNumber: cl.regNumber ?? cl.reg_number ?? '',
      classId: cls,
      currentClassId: cls,
      gender: cl.gender || '',
      guardianContact: cl.guardianContact ?? cl.guardian_contact ?? '',
      ghanaianLanguage: cl.ghanaianLanguage ?? cl.ghanaian_language ?? '',
      status: cl.status || 'Active',
      aliasSupabaseIds: Array.from(new Set([
        ...(supId ? [String(supId)] : []),
        ...(Array.isArray(cl.aliasSupabaseIds) ? cl.aliasSupabaseIds : [])
      ]))
    };
  });

  if (!localLearners || localLearners.length === 0) {
    return dedupeLearnersByCanonical(normalizedCloud, classes);
  }
  if (normalizedCloud.length === 0) {
    return dedupeLearnersByCanonical(localLearners, classes);
  }

  return dedupeLearnersByCanonical([...localLearners, ...normalizedCloud], classes);
};

/**
 * Merges local Dexie reportSummaries with live Supabase report_summaries rows.
 */
export const mergeSummariesWithCloud = (localSummaries = [], cloudSummaries = [], learners = [], classes = []) => {
  const canonMap = buildLearnerCanonicalMap(learners, classes);
  const byKey = new Map();

  const buildSumKey = (s) => {
    const rawLid = String(s.learnerId ?? s.learner_id ?? '').trim();
    const canonLid = canonMap.get(rawLid) || rawLid;
    const tKey = termKey(s.term) || '1';
    const yKey = yearKey(s.academicYear ?? s.academic_year) || '20252026';
    return `${canonLid}|${tKey}|${yKey}`;
  };

  for (const ls of localSummaries || []) {
    if (!ls) continue;
    const key = buildSumKey(ls);
    if (!key) continue;
    byKey.set(key, ls);
  }

  for (const cs of cloudSummaries || []) {
    if (!cs) continue;
    const normalized = {
      ...cs,
      supabaseId: cs.supabaseId || cs.id,
      schoolId: cs.schoolId || cs.school_id,
      learnerId: cs.learnerId ?? cs.learner_id,
      term: normalizeTerm(cs.term) || 'Term 1',
      academicYear: normalizeAcademicYear(cs.academicYear ?? cs.academic_year) || '2025/2026',
      conduct: cs.conduct || '',
      interest: cs.interest || '',
      attitude: cs.attitude || '',
      teacherRemark: cs.teacherRemark ?? cs.classTeacherRemark ?? cs.class_teacher_remark ?? '',
      classTeacherRemark: cs.classTeacherRemark ?? cs.class_teacher_remark ?? cs.teacherRemark ?? '',
      headTeacherRemark: cs.headTeacherRemark ?? cs.head_teacher_remark ?? '',
      attendanceTotal: cs.attendanceTotal ?? cs.attendance_total ?? '',
      attendancePresent: cs.attendancePresent ?? cs.attendance_present ?? '',
      promotedTo: cs.promotedTo ?? cs.promoted_to ?? '',
      ghanaianLanguage: cs.ghanaianLanguage ?? cs.ghanaian_language ?? '',
      isReleased: Boolean(cs.isReleased ?? cs.is_released),
      releasedAt: cs.releasedAt ?? cs.released_at ?? null,
      nextTermBegins: cs.nextTermBegins ?? cs.next_term_begins ?? '',
      updatedAt: cs.updatedAt ?? cs.updated_at ?? null
    };
    const key = buildSumKey(normalized);
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, normalized);
      continue;
    }
    if (existing.synced === false) continue;
    const existingMs = toEpochMs(existing.updatedAt || existing.updated_at);
    const cloudMs = toEpochMs(normalized.updatedAt);
    if (cloudMs >= existingMs) {
      byKey.set(key, {
        ...existing,
        ...normalized,
        id: existing.id ?? normalized.id
      });
    }
  }

  return Array.from(byKey.values());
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
export const mergeScoreRecords = (localScores = [], cloudScores = [], learners = [], subjects = [], classes = []) => {
  const canonicalLearnerMap = buildLearnerCanonicalMap(learners, classes);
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

  const hasConfiguredClassSubjects = linkedIds.size > 0;

  const scoredIds = new Set();
  for (const sc of relevantScores || []) {
    if (!sc) continue;
    const sId = sc.subjectId ?? sc.subject_id;
    const hasExplicitZeroExam = (sc.examScore === 0 || sc.exam_score === 0);
    if (sId !== undefined && sId !== null && sId !== '' && (scoreRecordHasMarks(sc) || hasExplicitZeroExam)) {
      const sStr = String(sId);
      linkedIds.add(sStr);
      scoredIds.add(sStr);
      if (!Number.isNaN(Number(sId))) {
        linkedIds.add(String(Number(sId)));
        scoredIds.add(String(Number(sId)));
      }
    }
  }

  // Fallback: when a class has 0 configured class_subjects links in the school, include all school subjects
  // (matches ScoreEntry.jsx and Dashboard.jsx fallback behavior so unlinked classes still display all subjects).
  if (!hasConfiguredClassSubjects && Array.isArray(subjects) && subjects.length > 0) {
    for (const s of subjects) {
      if (!s) continue;
      if (s.id !== undefined && s.id !== null && s.id !== '') {
        linkedIds.add(String(s.id));
        if (!Number.isNaN(Number(s.id))) linkedIds.add(String(Number(s.id)));
      }
      if (s.supabaseId) linkedIds.add(String(s.supabaseId));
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

  const activeColCount = Array.isArray(settings?.caBreakdown)
    ? settings.caBreakdown.reduce((sum, comp) => sum + Math.max(0, parseInt(comp?.count, 10) || 0), 0)
    : 0;
  const hasValidSettings = Boolean(settings && activeColCount > 0);
  const hasOverflowCa = activeColCount > 0 && caArray.slice(activeColCount).some(v => v !== undefined && v !== null && v !== '' && Number(v) > 0);

  let ca = null;
  let hasCa = false;
  if (hasCaArray && hasValidSettings) {
    const rawComputedCa = calculateCaTotal(caArray, settings);
    const computedCa = Number.isFinite(rawComputedCa) ? rawComputedCa : 0;
    // Preserve persisted classScore if breakdown settings changed/truncated or yielded 0 despite valid saved CA
    if (
      hasSavedClassScore &&
      Number(savedClassScore) > 0 &&
      (!Number.isFinite(rawComputedCa) || computedCa === 0 || (hasOverflowCa && Number(savedClassScore) > computedCa))
    ) {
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
      const rawComputedExam = calculateExamTotal(rawExam, settings);
      if (Number.isFinite(rawComputedExam)) {
        exam = rawComputedExam;
      } else if (hasSavedTotal && ca !== null && Number(rawExam) > Number(savedTotal)) {
        exam = Math.max(0, parseFloat((Number(savedTotal) - ca).toFixed(2)));
      } else {
        exam = Number(rawExam);
      }
    } else {
      // Fallback: if savedTotal and ca exist, derive weighted exam if rawExam looks unweighted (> savedTotal), else use Number(rawExam)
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

  if (ca !== null && !Number.isFinite(ca)) {
    ca = hasSavedClassScore && Number.isFinite(Number(savedClassScore)) ? Number(savedClassScore) : null;
    hasCa = ca !== null;
  }
  if (exam !== null && !Number.isFinite(exam)) {
    exam = null;
    hasExam = false;
  }

  let total = null;
  if (hasCa || hasExam) {
    const rawComputedTotal = calculateTotal(ca || 0, exam || 0);
    const computedTotal = Number.isFinite(rawComputedTotal) ? rawComputedTotal : 0;
    if ((computedTotal === 0 || !Number.isFinite(rawComputedTotal)) && hasSavedTotal && Number(savedTotal) > 0) {
      total = Number(savedTotal);
    } else {
      total = computedTotal;
    }
  } else if (hasSavedTotal && Number(savedTotal) > 0) {
    total = Number(savedTotal);
  }

  if (total !== null && !Number.isFinite(total)) {
    total = hasSavedTotal && Number.isFinite(Number(savedTotal)) ? Number(savedTotal) : null;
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

/**
 * Detects local Dexie score rows that have actual recorded marks on this device
 * but are missing, empty, unsubmitted, or older in Supabase — EVEN IF `synced === true`
 * (recovering scores stranded by historical silent-sync or outbox truncation bugs).
 */
export const findStrandedLocalScores = (
  localScores = [],
  cloudScores = [],
  learners = [],
  subjects = [],
  classes = []
) => {
  if (!Array.isArray(localScores) || localScores.length === 0) return [];
  const canonicalLearnerMap = buildLearnerCanonicalMap(learners, classes);
  const canonicalSubjectMap = buildSubjectCanonicalMap(subjects);

  const cloudByKey = new Map();
  for (const cs of cloudScores || []) {
    if (!cs) continue;
    const key = buildScoreNaturalKey(cs, canonicalLearnerMap, canonicalSubjectMap);
    if (!key) continue;
    const prev = cloudByKey.get(key);
    if (!prev || (!scoreRecordHasMarks(prev) && scoreRecordHasMarks(cs)) || toEpochMs(cs.updatedAt ?? cs.updated_at) > toEpochMs(prev.updatedAt ?? prev.updated_at)) {
      cloudByKey.set(key, cs);
    }
  }

  const stranded = [];
  for (const ls of localScores) {
    if (!ls || !scoreRecordHasMarks(ls)) continue;
    const key = buildScoreNaturalKey(ls, canonicalLearnerMap, canonicalSubjectMap);
    if (!key) continue;
    const cs = cloudByKey.get(key);
    if (!cs) {
      stranded.push(ls);
      continue;
    }
    if (!scoreRecordHasMarks(cs)) {
      stranded.push(ls);
      continue;
    }
    if (Boolean(ls.isSubmitted) && !Boolean(cs.isSubmitted ?? cs.is_submitted)) {
      stranded.push(ls);
      continue;
    }
    const localMs = toEpochMs(ls.updatedAt ?? ls.updated_at);
    const cloudMs = toEpochMs(cs.updatedAt ?? cs.updated_at);
    if (localMs > 0 && cloudMs > 0 && localMs > cloudMs + 1000) {
      const localTotal = Number(ls.totalScore ?? ls.total_score ?? 0);
      const cloudTotal = Number(cs.totalScore ?? cs.total_score ?? 0);
      const localClass = Number(ls.classScore ?? ls.class_score ?? 0);
      const cloudClass = Number(cs.classScore ?? cs.class_score ?? 0);
      if (Math.abs(localTotal - cloudTotal) > 0.01 || Math.abs(localClass - cloudClass) > 0.01) {
        stranded.push(ls);
      }
    }
  }

  return stranded;
};

/**
 * Picks the most populated (academicYear, term) period across recorded scores
 * when school settings lack an explicit academic year / term, avoiding empty future years.
 */
export const selectBestDefaultPeriod = (scores = [], fallbackYear = '2025/2026', fallbackTerm = 'Term 1') => {
  const defaultYear = normalizeAcademicYear(fallbackYear) || '2025/2026';
  const defaultTerm = normalizeTerm(fallbackTerm) || 'Term 1';
  if (!Array.isArray(scores) || scores.length === 0) {
    return { academicYear: defaultYear, term: defaultTerm, count: 0 };
  }

  const buckets = new Map();
  for (const sc of scores) {
    if (!sc || !scoreRecordHasMarks(sc)) continue;
    const yr = resolveScoreAcademicYear(sc.academicYear ?? sc.academic_year, defaultYear);
    const tm = resolveScoreTerm(sc.term, defaultTerm);
    const bKey = `${yearKey(yr)}|${termKey(tm)}`;
    const existing = buckets.get(bKey);
    const ms = toEpochMs(sc.updatedAt ?? sc.updated_at);
    if (!existing) {
      buckets.set(bKey, { academicYear: yr, term: tm, count: 1, latestMs: ms });
    } else {
      existing.count += 1;
      if (ms > existing.latestMs) existing.latestMs = ms;
    }
  }

  if (buckets.size === 0) {
    return { academicYear: defaultYear, term: defaultTerm, count: 0 };
  }

  let best = null;
  for (const b of buckets.values()) {
    if (!best || b.count > best.count || (b.count === best.count && b.latestMs > best.latestMs)) {
      best = b;
    }
  }

  return best || { academicYear: defaultYear, term: defaultTerm, count: 0 };
};
