import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import Layout from '../../components/layout/Layout';
import { db } from '../../lib/db';
import { supabase } from '../../lib/supabase';
import { useLiveQuery } from 'dexie-react-hooks';
import { calculateCaTotal, calculateExamTotal, calculateTotal, calculateGrade, DEFAULT_GRADING_SCALE } from '../../lib/grading';
import { useAuth } from '../../store/AuthContext';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { enqueueSync, sweepUnsyncedScoresToOutbox, drainOutbox } from '../../services/syncEngine';
import { fetchAllPaginated } from '../../services/syncDown';
import { filterLearnersForSubject, getLanguageLabel } from '../../utils/languageUtils';
import { getTeacherIdentifierSet, isAssignmentForTeacher } from '../../utils/teacherUtils';
import LogoPreloader from '../../components/common/LogoPreloader';
import {
  normalizeTerm,
  normalizeAcademicYear,
  resolveScoreTerm,
  resolveScoreAcademicYear,
  normalizeCaScores,
  dedupeCatalogByName,
  getSiblingClassIds,
  getSiblingSubjectIds,
  resolveEffectiveSubjectList,
  buildLearnerCanonicalMap,
  scoreRecordHasMarks,
  termsMatch,
  yearsMatch,
  scoreMatchesLearner,
  shouldCloudOverwriteLocal,
  isUuid,
  toEpochMs,
  isAdminRole,
  dedupeLearnersByCanonical,
  findStrandedLocalScores,
  selectBestDefaultPeriod
} from '../../utils/scoreKeyUtils';

const DEFAULT_CA_BREAKDOWN = [
  { id: 'tests', label: 'Class Tests', count: 2, maxScore: 15, enabled: true },
  { id: 'assignments', label: 'Group work', count: 2, maxScore: 10, enabled: true },
  { id: 'projects', label: 'Project Work', count: 1, maxScore: 10, enabled: true }
];

const DEFAULT_SETTINGS = {
  id: 'global',
  caWeight: 30,
  examWeight: 70,
  caModel: 'simple_mean',
  caBestNCount: '',
  caBreakdown: DEFAULT_CA_BREAKDOWN,
  gradingScale: DEFAULT_GRADING_SCALE || [
    { min: 80, max: 100, grade: '1', remark: 'HIGHEST' },
    { min: 70, max: 79,  grade: '2', remark: 'HIGHER' },
    { min: 60, max: 69,  grade: '3', remark: 'HIGH' },
    { min: 55, max: 59,  grade: '4', remark: 'HIGH AVERAGE' },
    { min: 50, max: 54,  grade: '5', remark: 'AVERAGE' },
    { min: 40, max: 49,  grade: '6', remark: 'LOW AVERAGE' },
    { min: 35, max: 39,  grade: '7', remark: 'LOW' },
    { min: 30, max: 34,  grade: '8', remark: 'LOWER' },
    { min: 0,  max: 29,  grade: '9', remark: 'LOWEST' }
  ]
};

const ScoreEntry = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClass = searchParams.get('classId');
  const querySubject = searchParams.get('subjectId');
  const queryTerm = searchParams.get('term');
  const queryAcademicYear = searchParams.get('academicYear') || searchParams.get('year');

  const [selectedClass, setSelectedClass] = useState(queryClass || '');
  const [selectedSubject, setSelectedSubject] = useState(querySubject || '');

  // ── Online / Offline tracking ────────────────────────────────────────────────
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);

  useEffect(() => {
    const handleOnline  = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online',  handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online',  handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Live count of pending/failed outbox items so teacher can see sync status
  const outboxItems = useLiveQuery(() => db.outbox.toArray(), []);
  useEffect(() => {
    if (!outboxItems) return;
    const count = outboxItems.filter(i => i.status === 'pending' || i.status === 'failed' || i.status === 'processing').length;
    setPendingSyncCount(count);
  }, [outboxItems]);

  useEffect(() => {
    if (queryClass) {
      setSelectedClass(queryClass);
    }
  }, [queryClass]);

  useEffect(() => {
    if (querySubject) {
      setSelectedSubject(querySubject);
    }
  }, [querySubject]);

  useEffect(() => {
    if (queryTerm) {
      setSelectedTerm(normalizeTerm(queryTerm));
    }
  }, [queryTerm]);

  useEffect(() => {
    if (queryAcademicYear) {
      setSelectedAcademicYear(normalizeAcademicYear(queryAcademicYear));
    }
  }, [queryAcademicYear]);

  const [scores, setScores] = useState({}); // { learnerId: { caScores: [], examScore } }
  const [isDirty, setIsDirty] = useState(false);
  const [isBatchSubmitted, setIsBatchSubmitted] = useState(false);
  const { user } = useAuth();
  const isHeadteacherOrAdmin = !user || isAdminRole(user);

  const [selectedTerm, setSelectedTerm] = useState(normalizeTerm(queryTerm) || 'Term 1');
  const [selectedAcademicYear, setSelectedAcademicYear] = useState(normalizeAcademicYear(queryAcademicYear) || '');

  const schoolId = user?.schoolId;
  const allClasses = useLiveQuery(
    () => schoolId ? db.classes.filter(c => String(c.schoolId) === String(schoolId) || String(c.school_id || '') === String(schoolId)).toArray() : [], 
    [schoolId]
  );
  const allSubjects = useLiveQuery(
    () => schoolId ? db.subjects.filter(s => !s.schoolId || String(s.schoolId) === String(schoolId) || String(s.school_id || '') === String(schoolId)).toArray() : [], 
    [schoolId]
  );
  const allSchoolScores = useLiveQuery(
    () => schoolId ? db.scores.filter(sc => String(sc.schoolId) === String(schoolId) || String(sc.school_id || '') === String(schoolId)).toArray() : [],
    [schoolId]
  );
  const academicYearsList = useLiveQuery(
    () => schoolId ? db.academicYears.where('schoolId').equals(schoolId).toArray() : [],
    [schoolId]
  );
  const settings = useLiveQuery(
    async () => {
      if (schoolId) {
        const bySchool = await db.settings.get(schoolId);
        if (bySchool) return bySchool;
      }
      return await db.settings.get('global');
    },
    [schoolId]
  );

  // Effective settings: never null/undefined, provides immediate offline fallback
  const effectiveSettings = useMemo(() => {
    if (settings && Array.isArray(settings.caBreakdown) && settings.caBreakdown.length > 0) {
      return settings;
    }
    return DEFAULT_SETTINGS;
  }, [settings]);

  // Seed default settings into Dexie if not yet present
  useEffect(() => {
    db.settings.get('global').then(existing => {
      if (!existing || !Array.isArray(existing.caBreakdown) || existing.caBreakdown.length === 0) {
        db.settings.put(DEFAULT_SETTINGS).catch(() => {});
      }
    }).catch(() => {});
  }, []);

  const classSubjects = useLiveQuery(
    () => schoolId ? db.classSubjects.filter(cs => String(cs.schoolId) === String(schoolId) || String(cs.school_id || '') === String(schoolId)).toArray() : [], 
    [schoolId]
  );
  const schoolInfo = useLiveQuery(
    () => user?.schoolId ? db.schools.filter(s => String(s.id) === String(user.schoolId)).first() : null, [user?.schoolId]
  );
  
  const teacherIdTokens = useLiveQuery(
    async () => {
      return await getTeacherIdentifierSet(user, db);
    },
    [user]
  );

  const assignments = useLiveQuery(
    async () => {
      if (!user || user.role !== 'teacher') return [];
      const idTokens = teacherIdTokens || await getTeacherIdentifierSet(user, db);
      const allSchoolAssigns = await db.teacherAssignments
        .filter(a => isAssignmentForTeacher(a, idTokens, user))
        .toArray();
      return allSchoolAssigns;
    },
    [user, teacherIdTokens]
  );

  // Sync current school settings for term/year defaults, NEVER leaving selectedAcademicYear empty
  const periodInitRef = useRef(Boolean(queryAcademicYear && queryTerm));
  useEffect(() => {
    if (isDirty) return; // Protect unsaved score inputs from default updates
    if (queryAcademicYear) {
      setSelectedAcademicYear(normalizeAcademicYear(queryAcademicYear));
    } else if (!periodInitRef.current && schoolInfo?.currentAcademicYear) {
      setSelectedAcademicYear(normalizeAcademicYear(schoolInfo.currentAcademicYear));
    }

    if (queryTerm) {
      setSelectedTerm(normalizeTerm(queryTerm));
    } else if (!periodInitRef.current && schoolInfo?.currentTerm) {
      setSelectedTerm(normalizeTerm(schoolInfo.currentTerm));
    }

    if (schoolInfo && (schoolInfo.currentAcademicYear || schoolInfo.currentTerm)) {
      periodInitRef.current = true;
    }
  }, [schoolInfo, isDirty, queryAcademicYear, queryTerm]);

  useEffect(() => {
    if (selectedAcademicYear) return;
    if (schoolInfo?.currentAcademicYear) {
      setSelectedAcademicYear(normalizeAcademicYear(schoolInfo.currentAcademicYear));
      return;
    }
    const currentYrObj = (academicYearsList || []).find(y => y.isCurrent);
    if (currentYrObj?.name) {
      setSelectedAcademicYear(normalizeAcademicYear(currentYrObj.name));
      return;
    }
    const bestPeriod = selectBestDefaultPeriod(allSchoolScores || [], '2025/2026', selectedTerm || 'Term 1');
    setSelectedAcademicYear(bestPeriod.academicYear || '2025/2026');
  }, [selectedAcademicYear, schoolInfo, academicYearsList, allSchoolScores]);

  const availableAcademicYears = useMemo(() => {
    const set = new Set(['2026/2027', '2025/2026', '2024/2025']);
    if (selectedAcademicYear) set.add(normalizeAcademicYear(selectedAcademicYear));
    if (schoolInfo?.currentAcademicYear) set.add(normalizeAcademicYear(schoolInfo.currentAcademicYear));
    (academicYearsList || []).forEach(y => {
      if (y?.name) set.add(normalizeAcademicYear(y.name));
    });
    (allSchoolScores || []).forEach(s => {
      const y = normalizeAcademicYear(s.academicYear || s.academic_year);
      if (y) set.add(y);
    });
    return Array.from(set).filter(Boolean).sort().reverse();
  }, [selectedAcademicYear, schoolInfo?.currentAcademicYear, academicYearsList, allSchoolScores]);

  // ── Seeding/Self-Healing on Load ────────────────────────────────────────────
  // NOTE: We always load from Dexie. Remote fetch is skipped silently when offline.
  useEffect(() => {
    const pullAssignmentsAndSetup = async () => {
      if (!user?.schoolId) return;
      console.log('Loading setup data for Score Entry (online:', navigator.onLine, ')...');
      
      // When offline, Dexie already has the data from a previous sync — nothing extra needed.
      if (!navigator.onLine) {
        console.log('[ScoreEntry] Offline — serving from local IndexedDB cache.');
        return;
      }

      // 0. Pull School Profile if missing or stale so currentAcademicYear & currentTerm are always accurate
      try {
        const { data: remoteSchool, error: schoolErr } = await supabase
          .from('report_schools')
          .select('*')
          .eq('id', user.schoolId)
          .maybeSingle();
        if (!schoolErr && remoteSchool) {
          const existingSchool = await db.schools.get(user.schoolId).catch(() => null);
          await db.schools.put({
            ...(existingSchool || {}),
            id: user.schoolId,
            name: remoteSchool.name || existingSchool?.name || '',
            currentAcademicYear: remoteSchool.current_academic_year || existingSchool?.currentAcademicYear || '',
            currentTerm: remoteSchool.current_term || existingSchool?.currentTerm || 'Term 1',
            vacationDate: remoteSchool.vacation_date || existingSchool?.vacationDate || '',
            nextTermBegins: remoteSchool.next_term_begins || existingSchool?.nextTermBegins || '',
          });
        }
      } catch (err) {
        console.warn('[ScoreEntry Sync] School info check skipped:', err);
      }
      
      // 1. Pull Classes (NEVER delete another valid remote class ID when duplicate names exist on cloud!)
      try {
        const { data: remoteClasses, error: classErr } = await supabase
          .from('report_classes')
          .select('*')
          .eq('school_id', user.schoolId);
        if (!classErr && remoteClasses) {
          const localClasses = await db.classes.where('schoolId').equals(user.schoolId).toArray();
          const remoteClassIds = new Set(remoteClasses.map(rc => rc.id));
          for (const rc of remoteClasses) {
            const localByName = localClasses.find(
              c => !remoteClassIds.has(c.id) && c.name && c.name.toLowerCase().trim() === rc.name.toLowerCase().trim()
            );

            if (localByName && Number(localByName.id) !== Number(rc.id)) {
              const oldId = localByName.id;
              const newId = rc.id;
              localByName.id = newId;
              console.log(`[ScoreEntry Sync] Reconciling offline class "${rc.name}" (${oldId} → ${newId})`);
              await db.scores.where('classId').equals(oldId).filter(s => String(s.schoolId) === String(user.schoolId) || String(s.school_id || '') === String(user.schoolId)).modify({ classId: newId });
              await db.learners.where('currentClassId').equals(oldId).filter(l => String(l.schoolId) === String(user.schoolId) || String(l.school_id || '') === String(user.schoolId)).modify({ currentClassId: newId });
              await db.teacherAssignments.where('classId').equals(oldId).filter(a => String(a.schoolId) === String(user.schoolId) || String(a.school_id || '') === String(user.schoolId)).modify({ classId: newId });
              await db.classSubjects.where('classId').equals(oldId).filter(cs => String(cs.schoolId) === String(user.schoolId) || String(cs.school_id || '') === String(user.schoolId)).modify({ classId: newId });
              await db.classes.delete(oldId);
              await db.classes.put({
                id: newId,
                schoolId: rc.school_id,
                name: rc.name,
                teachingMode: rc.teaching_mode,
                createdAt: rc.created_at
              });
            } else {
              const local = await db.classes.get(rc.id);
              if (!local) {
                await db.classes.put({
                  id: rc.id,
                  schoolId: rc.school_id,
                  name: rc.name,
                  teachingMode: rc.teaching_mode,
                  createdAt: rc.created_at
                });
              } else if (local.name !== rc.name || local.teachingMode !== rc.teaching_mode) {
                await db.classes.update(rc.id, { name: rc.name, teachingMode: rc.teaching_mode });
              }
            }
          }
        }
      } catch (err) {
        console.error('[ScoreEntry Sync] Classes sync failed:', err);
      }

      // 2. Pull Subjects (NEVER delete another valid remote subject ID when duplicate names exist on cloud!)
      try {
        const { data: remoteSubjects, error: subErr } = await supabase
          .from('report_subjects')
          .select('*')
          .eq('school_id', user.schoolId);
        if (!subErr && remoteSubjects) {
          const localSubjects = await db.subjects.where('schoolId').equals(user.schoolId).toArray();
          const remoteSubjectIds = new Set(remoteSubjects.map(rs => rs.id));
          for (const rs of remoteSubjects) {
            const localByName = localSubjects.find(
              s => !remoteSubjectIds.has(s.id) && s.name && s.name.toLowerCase().trim() === rs.name.toLowerCase().trim()
            );

            if (localByName && Number(localByName.id) !== Number(rs.id)) {
              const oldId = localByName.id;
              const newId = rs.id;
              localByName.id = newId;
              console.log(`[ScoreEntry Sync] Reconciling offline subject "${rs.name}" (${oldId} → ${newId})`);
              await db.scores.where('subjectId').equals(oldId).modify({ subjectId: newId });
              await db.teacherAssignments.where('subjectId').equals(oldId).modify({ subjectId: newId });
              await db.classSubjects.where('subjectId').equals(oldId).modify({ subjectId: newId });
              await db.subjects.delete(oldId);
              await db.subjects.put({
                id: newId,
                schoolId: user.schoolId,
                name: rs.name,
                createdAt: rs.created_at
              });
            } else {
              const local = await db.subjects.get(rs.id);
              if (!local) {
                await db.subjects.put({
                  id: rs.id,
                  schoolId: user.schoolId,
                  name: rs.name,
                  createdAt: rs.created_at
                });
              } else if (local.name !== rs.name) {
                await db.subjects.update(rs.id, { name: rs.name });
              }
            }
          }
        }
      } catch (err) {
        console.error('[ScoreEntry Sync] Subjects sync failed:', err);
      }

      // 3. Pull Teacher Assignments
      try {
        const { data: assignData, error: assignErr } = await supabase
          .from('report_teacher_assignments')
          .select('*')
          .eq('school_id', user.schoolId);
        
        if (!assignErr && assignData) {
          for (const a of assignData) {
            const existing = await db.teacherAssignments
              .filter(la => (la.supabaseId && la.supabaseId === a.id) || 
                            (String(la.teacherId) === String(a.teacher_id) && 
                             Number(la.classId) === Number(a.class_id) && 
                             (a.subject_id ? Number(la.subjectId) === Number(a.subject_id) : (la.subjectId === null || la.subjectId === undefined))))
              .first();

            const mapped = {
              supabaseId: a.id,
              schoolId: a.school_id,
              teacherId: a.teacher_id,
              classId: Number(a.class_id),
              subjectId: a.subject_id ? Number(a.subject_id) : null,
              termId: a.term_id ? Number(a.term_id) : null,
              synced: true
            };

            if (existing) {
              await db.teacherAssignments.update(existing.id, mapped);
            } else {
              await db.teacherAssignments.put(mapped);
            }
          }
        }
      } catch (err) {
        console.error('[ScoreEntry Sync] Teacher assignments sync failed:', err);
      }

      // 4. Pull Class-Subject Assignments (scoped to school without destructive global clear)
      try {
        const { data: classSubsData, error: classSubsErr } = await supabase
          .from('report_class_subjects')
          .select('*')
          .eq('school_id', user.schoolId);
        if (!classSubsErr && classSubsData) {
          const existingLocalCs = await db.classSubjects.where('schoolId').equals(user.schoolId).toArray();
          const remotePairSet = new Set(classSubsData.map(cs => `${Number(cs.class_id)}_${Number(cs.subject_id)}`));
          for (const lcs of existingLocalCs) {
            if (lcs.synced === false) continue;
            const k = `${Number(lcs.classId)}_${Number(lcs.subjectId)}`;
            if (!remotePairSet.has(k) && classSubsData.length > 0) {
              await db.classSubjects.delete(lcs.id);
            }
          }
          const refreshedCs = await db.classSubjects.where('schoolId').equals(user.schoolId).toArray();
          const localMap = new Map(refreshedCs.map(item => [`${Number(item.classId)}_${Number(item.subjectId)}`, item]));
          for (const cs of classSubsData) {
            const k = `${Number(cs.class_id)}_${Number(cs.subject_id)}`;
            const match = localMap.get(k);
            if (match) {
              if (match.supabaseId !== cs.id || !match.synced) {
                await db.classSubjects.update(match.id, { supabaseId: cs.id, synced: true });
              }
            } else {
              await db.classSubjects.put({
                supabaseId: cs.id,
                schoolId: cs.school_id,
                classId: Number(cs.class_id),
                subjectId: Number(cs.subject_id),
                synced: true
              });
            }
          }
        }
      } catch (err) {
        console.error('[ScoreEntry Sync] Class-Subject assignments sync failed:', err);
      }

      // 4b. Pull Learners (ensuring missing cloud learners & duplicate UUID aliases are present in Dexie)
      try {
        const { data: remoteLearners, error: lErr } = await fetchAllPaginated(() =>
          supabase.from('report_learners').select('*').eq('school_id', user.schoolId)
        );
        if (!lErr && remoteLearners && remoteLearners.length > 0) {
          const localLearners = await db.learners
            .filter(l => String(l.schoolId) === String(user.schoolId) || String(l.school_id || '') === String(user.schoolId))
            .toArray();

          for (const rl of remoteLearners) {
            if (!rl?.id) continue;
            const cleanReg = rl.reg_number ? String(rl.reg_number).trim().toUpperCase() : '';
            let match = localLearners.find(l => l.supabaseId === rl.id || (Array.isArray(l.aliasSupabaseIds) && l.aliasSupabaseIds.includes(rl.id)));
            if (!match && cleanReg) {
              match = localLearners.find(l => l.regNumber && String(l.regNumber).trim().toUpperCase() === cleanReg);
            }
            if (!match && rl.full_name) {
              match = localLearners.find(l =>
                (l.fullName || '').trim().toLowerCase() === rl.full_name.trim().toLowerCase() &&
                Number(l.currentClassId) === Number(rl.class_id)
              );
            }
            if (match) {
              const aliases = Array.from(new Set([match.supabaseId, ...(match.aliasSupabaseIds || []), rl.id].filter(Boolean)));
              if (!match.supabaseId || aliases.length !== (match.aliasSupabaseIds || []).length) {
                match.supabaseId = match.supabaseId || rl.id;
                match.aliasSupabaseIds = aliases;
                await db.learners.update(match.id, {
                  supabaseId: match.supabaseId,
                  aliasSupabaseIds: aliases
                }).catch(() => null);
              }
            } else {
              const createdId = await db.learners.add({
                schoolId: user.schoolId,
                regNumber: rl.reg_number || '',
                fullName: rl.full_name || '',
                gender: rl.gender || 'Male',
                ghanaianLanguage: rl.ghanaian_language || 'twi',
                currentClassId: rl.class_id ? Number(rl.class_id) : null,
                status: rl.status || 'Active',
                photoUrl: rl.photo_url || null,
                supabaseId: rl.id,
                aliasSupabaseIds: [rl.id],
                synced: true,
                createdAt: rl.created_at || new Date().toISOString(),
                updatedAt: rl.updated_at || new Date().toISOString()
              }).catch(() => null);
              if (createdId) {
                localLearners.push({
                  id: createdId,
                  schoolId: user.schoolId,
                  regNumber: rl.reg_number || '',
                  fullName: rl.full_name || '',
                  currentClassId: rl.class_id ? Number(rl.class_id) : null,
                  supabaseId: rl.id,
                  aliasSupabaseIds: [rl.id]
                });
              }
            }
          }
        }
      } catch (err) {
        console.warn('[ScoreEntry Sync] Learners sync check skipped:', err);
      }

      // 5. Pull Global Settings
      try {
        const { data: settingsList, error: settingsErr } = await supabase
          .from('report_settings')
          .select('*')
          .eq('id', user.schoolId);
        const settingsData = settingsList?.[0];
          
        if (settingsData && !settingsErr) {
          await db.settings.put({
            id: 'global',
            caWeight: settingsData.ca_weight,
            examWeight: settingsData.exam_weight,
            caModel: settingsData.ca_model,
            caBestNCount: settingsData.ca_best_n || '',
            caBreakdown: settingsData.ca_breakdown || [],
            gradingScale: settingsData.grading_scale || []
          });
        }
      } catch (err) {
        console.error('[ScoreEntry Sync] Global settings sync failed:', err);
      }
    };

    pullAssignmentsAndSetup();
  }, [user]);

  // Filtered & deduplicated classes (Headteachers/Admins see all classes; teachers see assigned classes across sibling IDs)
  const classes = useMemo(() => {
    if (!allClasses) return [];
    const preferredClassIds = new Set(
      (allSchoolScores || []).map(s => String(s.classId ?? '')).filter(Boolean)
    );
    const dedupedAll = dedupeCatalogByName(allClasses, preferredClassIds);
    if (isHeadteacherOrAdmin) return dedupedAll;
    
    // Teacher: Only classes where they have at least one assignment (including sibling class IDs)
    const assignedClassIds = new Set(
      (assignments || []).map(a => String(a.classId))
    );
    return dedupedAll.filter(c => {
      const candidateIds = [c.id, c.supabaseId, ...(c.aliasIds || [])].filter(v => v !== undefined && v !== null);
      return candidateIds.some(cid =>
        assignedClassIds.has(String(cid)) ||
        (!isNaN(Number(cid)) && (assignments || []).some(a => Number(a.classId) === Number(cid)))
      );
    });
  }, [allClasses, allSchoolScores, assignments, isHeadteacherOrAdmin]);

  // Auto-resolve selectedClass if URL/previous selection used a sibling class ID
  useEffect(() => {
    if (!selectedClass || !classes || classes.length === 0) return;
    const direct = classes.some(c => String(c.id) === String(selectedClass));
    if (!direct) {
      const byAlias = classes.find(c => Array.isArray(c.aliasIds) && c.aliasIds.includes(String(selectedClass)));
      if (byAlias) setSelectedClass(String(byAlias.id));
    }
  }, [selectedClass, classes]);

  // Filtered & deduplicated subjects offered by or already scored in the selected class
  const subjects = useMemo(() => {
    if (!allSubjects) return [];
    if (!selectedClass) return [];

    const siblingClassIds = getSiblingClassIds(allClasses || [], selectedClass);
    const preferredSubjectIds = new Set(
      (allSchoolScores || []).map(s => String(s.subjectId ?? '')).filter(Boolean)
    );
    const dedupedAllSubjects = dedupeCatalogByName(allSubjects, preferredSubjectIds);

    // Scores belonging to this class (across sibling class IDs) ensure scored subjects NEVER disappear from Enter Scores
    const classRelevantScores = (allSchoolScores || []).filter(sc =>
      sc && sc.classId !== undefined && sc.classId !== null && siblingClassIds.has(String(sc.classId))
    );

    let classOfferedSubjects = resolveEffectiveSubjectList(
      classSubjects || [],
      allSubjects,
      selectedClass,
      classRelevantScores,
      allClasses || []
    );

    // If no class-subject mapping was configured yet for this class, fallback to all deduplicated subjects
    if (classOfferedSubjects.length === 0) {
      classOfferedSubjects = dedupedAllSubjects;
    }

    // Headteachers / Admins / Super Admins can enter/edit scores for ALL subjects (union of offered + catalog so no scored subject is ever unreachable)
    if (isHeadteacherOrAdmin) {
      const offeredIds = new Set(classOfferedSubjects.flatMap(s => [String(s.id), ...(s.aliasIds || [])]));
      const remaining = dedupedAllSubjects.filter(s => !offeredIds.has(String(s.id)));
      return [...classOfferedSubjects, ...remaining];
    }

    // Get selected class details to check teaching mode
    const classObj = (allClasses || []).find(c => siblingClassIds.has(String(c.id)));
    const mode = classObj?.teachingMode || 'class_teacher';

    // Check if user is assigned as Class Teacher / Form Master (subjectId is null or undefined)
    const isClassTeacher = (assignments || []).some(
      a => siblingClassIds.has(String(a.classId)) && (a.subjectId === null || a.subjectId === undefined)
    );

    // Any subjects explicitly assigned to this teacher for this class (including sibling subject IDs)
    const rawExplicitIds = (assignments || [])
      .filter(a => siblingClassIds.has(String(a.classId)) && a.subjectId !== null && a.subjectId !== undefined)
      .map(a => a.subjectId);
    const explicitlyAssignedSubjectIds = new Set();
    rawExplicitIds.forEach(sid => {
      getSiblingSubjectIds(allSubjects, sid).forEach(alias => explicitlyAssignedSubjectIds.add(String(alias)));
    });

    if (isClassTeacher && mode === 'class_teacher') {
      return classOfferedSubjects.length > 0 ? classOfferedSubjects : dedupedAllSubjects;
    }

    if (isClassTeacher && explicitlyAssignedSubjectIds.size === 0) {
      return classOfferedSubjects.length > 0 ? classOfferedSubjects : dedupedAllSubjects;
    }

    const classSubIdSet = new Set(classOfferedSubjects.flatMap(s => [String(s.id), ...(s.aliasIds || [])]));
    const allowedList = dedupedAllSubjects.filter(s => {
      const candidateIds = [s.id, s.supabaseId, ...(s.aliasIds || [])].filter(v => v !== undefined && v !== null).map(String);
      if (candidateIds.some(id => explicitlyAssignedSubjectIds.has(id))) return true;
      if (isClassTeacher && candidateIds.some(id => classSubIdSet.has(id))) return true;
      return false;
    });

    return allowedList.length > 0 ? allowedList : (isClassTeacher ? classOfferedSubjects : []);
  }, [allSubjects, allSchoolScores, selectedClass, allClasses, assignments, isHeadteacherOrAdmin, classSubjects]);

  // Auto-resolve selectedSubject if URL/previous selection used a sibling subject ID
  useEffect(() => {
    if (!selectedSubject || !subjects || subjects.length === 0) return;
    const direct = subjects.some(s => String(s.id) === String(selectedSubject));
    if (!direct) {
      const byAlias = subjects.find(s => Array.isArray(s.aliasIds) && s.aliasIds.includes(String(selectedSubject)));
      if (byAlias) setSelectedSubject(String(byAlias.id));
    }
  }, [selectedSubject, subjects]);

  // Get learners for the selected class (across sibling class IDs + historical ones for past terms/years)
  const learners = useLiveQuery(
    async () => {
      if (!selectedClass || !schoolId) return [];
      const localClassesList = await db.classes
        .filter(c => String(c.schoolId) === String(schoolId) || String(c.school_id || '') === String(schoolId))
        .toArray();
      const siblingClassIds = getSiblingClassIds(localClassesList, selectedClass);
      const localSchool = await db.schools.get(schoolId).catch(() => null);
      const fallbackTerm = normalizeTerm(localSchool?.currentTerm) || 'Term 1';
      const fallbackYear = normalizeAcademicYear(localSchool?.currentAcademicYear) || '2025/2026';

      const allLearners = await db.learners
        .filter(l => String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId))
        .toArray();
      const canonicalLearnerMap = buildLearnerCanonicalMap(allLearners, localClassesList);

      // 1. Currently active learners in this class (or any duplicate-named sibling class ID)
      const activeLearners = allLearners.filter(l =>
        l.currentClassId !== undefined &&
        l.currentClassId !== null &&
        siblingClassIds.has(String(l.currentClassId))
      );

      // 2. Historical learners from report summaries & scores for this class/term/year
      const historicalCanonicalKeys = new Set();
      if (selectedAcademicYear && selectedTerm) {
        const summaries = await db.reportSummaries
          .filter(s =>
            (String(s.schoolId) === String(schoolId) || String(s.school_id || '') === String(schoolId)) &&
            s.classId !== undefined && s.classId !== null && siblingClassIds.has(String(s.classId)) &&
            yearsMatch(resolveScoreAcademicYear(s.academicYear, fallbackYear), selectedAcademicYear) &&
            termsMatch(resolveScoreTerm(s.term, fallbackTerm), selectedTerm)
          )
          .toArray();
        summaries.forEach(s => {
          const raw = String(s.learnerId || '').trim();
          if (raw) historicalCanonicalKeys.add(canonicalLearnerMap.get(raw) || raw);
        });

        const classScores = await db.scores
          .filter(s =>
            (String(s.schoolId) === String(schoolId) || String(s.school_id || '') === String(schoolId)) &&
            s.classId !== undefined && s.classId !== null && siblingClassIds.has(String(s.classId)) &&
            yearsMatch(resolveScoreAcademicYear(s.academicYear, fallbackYear), selectedAcademicYear) &&
            termsMatch(resolveScoreTerm(s.term, fallbackTerm), selectedTerm)
          )
          .toArray();
        classScores.forEach(s => {
          const raw = String(s.learnerId || '').trim();
          if (raw) historicalCanonicalKeys.add(canonicalLearnerMap.get(raw) || raw);
        });
      }

      if (historicalCanonicalKeys.size === 0) {
        return dedupeLearnersByCanonical(
          activeLearners.filter(l => l.status !== 'Alumni' && l.status !== 'Graduated'),
          localClassesList,
          siblingClassIds,
          canonicalLearnerMap
        ).sort((a, b) => (a.fullName || '').localeCompare(b.fullName || ''));
      }

      const candidatePool = [];
      activeLearners.forEach(l => {
        if (l.status !== 'Alumni' && l.status !== 'Graduated') {
          candidatePool.push(l);
        }
      });

      allLearners.forEach(l => {
        const canon = canonicalLearnerMap.get(String(l.supabaseId || l.id)) || String(l.id);
        const matchesHist = historicalCanonicalKeys.has(canon) ||
          historicalCanonicalKeys.has(String(l.id)) ||
          (l.supabaseId && historicalCanonicalKeys.has(String(l.supabaseId))) ||
          (Array.isArray(l.aliasSupabaseIds) && l.aliasSupabaseIds.some(a => historicalCanonicalKeys.has(String(a))));
        if (matchesHist) {
          candidatePool.push(l);
        }
      });

      return dedupeLearnersByCanonical(candidatePool, localClassesList, siblingClassIds, canonicalLearnerMap)
        .sort((a, b) => (a.fullName || '').localeCompare(b.fullName || ''));
    },
    [selectedClass, selectedAcademicYear, selectedTerm, schoolId]
  );

  const activeSubjectObj = useMemo(() => {
    if (!selectedSubject) return null;
    return (subjects || []).find(s =>
      String(s.id) === String(selectedSubject) ||
      (Array.isArray(s.aliasIds) && s.aliasIds.includes(String(selectedSubject)))
    ) || allSubjects?.find(s => String(s.id) === String(selectedSubject));
  }, [subjects, allSubjects, selectedSubject]);

  const scoredLearnerKeysSet = useMemo(() => {
    const set = new Set();
    for (const [k, rec] of Object.entries(scores || {})) {
      if (rec && (scoreRecordHasMarks(rec) || Number(rec.savedTotalScore || 0) > 0 || Number(rec.savedClassScore || 0) > 0)) {
        set.add(String(k));
      }
    }
    return set;
  }, [scores]);

  const displayLearners = useMemo(() => {
    if (!learners) return [];
    return filterLearnersForSubject(learners, activeSubjectObj, scoredLearnerKeysSet);
  }, [learners, activeSubjectObj, scoredLearnerKeysSet]);

  // Load existing scores from local Dexie immediately (0ms offline load),
  // with a non-blocking background cloud check when online.
  useEffect(() => {
    if (isDirty) return; // Protect unsaved inputs from being overwritten by reloads

    let cancelled = false;
    const loadScores = async () => {
      if (selectedClass && selectedSubject && selectedAcademicYear && selectedTerm && user?.schoolId) {
        const currentSid = user.schoolId;

        const [localClassesList, localSubjectsList, localLearners, localSchool] = await Promise.all([
          db.classes.filter(c => String(c.schoolId) === String(currentSid) || String(c.school_id || '') === String(currentSid)).toArray(),
          db.subjects.filter(s => !s.schoolId || String(s.schoolId) === String(currentSid) || String(s.school_id || '') === String(currentSid)).toArray(),
          db.learners.filter(l => String(l.schoolId) === String(currentSid) || String(l.school_id || '') === String(currentSid)).toArray(),
          db.schools.get(currentSid).catch(() => null)
        ]);

        const fallbackTerm = normalizeTerm(localSchool?.currentTerm) || selectedTerm || 'Term 1';
        const fallbackYear = normalizeAcademicYear(localSchool?.currentAcademicYear) || selectedAcademicYear || '2025/2026';
        const siblingClassIds = getSiblingClassIds(localClassesList, selectedClass);
        const siblingSubjectIds = getSiblingSubjectIds(localSubjectsList, selectedSubject);
        const canonicalLearnerMap = buildLearnerCanonicalMap(localLearners, localClassesList);

        const classLearnersList = localLearners.filter(l =>
          l.currentClassId !== undefined && l.currentClassId !== null && siblingClassIds.has(String(l.currentClassId))
        );

        const recordBelongsToSheet = (rec) => {
          if (!rec) return false;
          const recSubj = rec.subjectId ?? rec.subject_id;
          if (recSubj === undefined || recSubj === null || !siblingSubjectIds.has(String(recSubj))) return false;
          const recTerm = resolveScoreTerm(rec.term, fallbackTerm);
          const recYear = resolveScoreAcademicYear(rec.academicYear ?? rec.academic_year, fallbackYear);
          if (!termsMatch(recTerm, selectedTerm) || !yearsMatch(recYear, selectedAcademicYear)) return false;

          const recCls = rec.classId ?? rec.class_id;
          if (recCls !== undefined && recCls !== null && siblingClassIds.has(String(recCls))) return true;
          return classLearnersList.some(l => scoreMatchesLearner(rec, l, canonicalLearnerMap));
        };

        const buildScoreStateMap = (rows) => {
          const map = {};
          const metaMap = {};
          for (const s of rows) {
            const matchedLearner = localLearners.find(l => scoreMatchesLearner(s, l, canonicalLearnerMap));
            const resolvedKey = matchedLearner
              ? String(matchedLearner.supabaseId || matchedLearner.id)
              : String(s.learnerId ?? s.learner_id ?? '');
            if (!resolvedKey) continue;

            const prevMeta = metaMap[resolvedKey];
            const sHasMarks = scoreRecordHasMarks(s);
            const sUnsynced = s.synced === false;
            const sMs = toEpochMs(s.updatedAt ?? s.updated_at);

            let shouldTake = false;
            if (!prevMeta) {
              shouldTake = true;
            } else if (sUnsynced && !prevMeta.unsynced) {
              shouldTake = true;
            } else if (sUnsynced === prevMeta.unsynced) {
              if (sHasMarks && !prevMeta.hasMarks) {
                shouldTake = true;
              } else if (sHasMarks === prevMeta.hasMarks && sMs >= prevMeta.ms) {
                shouldTake = true;
              }
            }

            if (shouldTake) {
              metaMap[resolvedKey] = { unsynced: sUnsynced, hasMarks: sHasMarks, ms: sMs };
              map[resolvedKey] = {
                caScores: normalizeCaScores(s.caScores ?? s.ca_scores),
                examScore: s.examScore !== null && s.examScore !== undefined
                  ? s.examScore
                  : (s.exam_score !== null && s.exam_score !== undefined ? s.exam_score : ''),
                savedClassScore: s.classScore ?? s.class_score ?? null,
                savedTotalScore: s.totalScore ?? s.total_score ?? null,
                savedGrade: s.grade || '',
                savedRemark: s.remark || '',
                isSubmitted: Boolean(s.isSubmitted ?? s.is_submitted),
                touched: false,
              };
            }
          }
          return map;
        };

        // 1. FIRST: Instantly load and render from local Dexie IndexedDB (0ms offline load)
        let localExisting = [];
        try {
          const allLocalForSchool = await db.scores
            .filter(s => String(s.schoolId) === String(currentSid) || String(s.school_id || '') === String(currentSid))
            .toArray();
          localExisting = allLocalForSchool.filter(recordBelongsToSheet);
        } catch (dbErr) {
          console.error('[ScoreEntry] Failed to read local scores from Dexie:', dbErr);
          if (!cancelled) setScores({});
          return;
        }

        if (cancelled) return;

        const initialMap = buildScoreStateMap(localExisting);
        const initialEntries = Object.values(initialMap);
        if (initialEntries.length > 0) {
          const submittedCount = initialEntries.filter(s => s.isSubmitted).length;
          setIsBatchSubmitted(submittedCount > 0 && submittedCount === initialEntries.length);
        } else {
          setIsBatchSubmitted(false);
        }
        setScores(initialMap);

        // 2. SECOND: Quiet background check from cloud (non-blocking, only if online)
        // Queries across all sibling subject IDs WITHOUT strict PostgREST `.eq('term')`/`.eq('academic_year')`
        // so whitespace/format variants, null legacy period fields, duplicate subject IDs, and classId drift all resolve cleanly!
        if (navigator.onLine && user?.schoolId) {
          try {
            const numericSubjectIds = Array.from(siblingSubjectIds)
              .map(id => Number(id))
              .filter(n => !Number.isNaN(n));

            const { data: rawCloudScores, error } = await fetchAllPaginated(() => {
              let q = supabase.from('report_scores').select('*').eq('school_id', user.schoolId);
              if (numericSubjectIds.length > 0) {
                q = q.in('subject_id', numericSubjectIds);
              }
              return q;
            });

            if (cancelled || error || !rawCloudScores) return;

            const cloudScores = rawCloudScores.filter(recordBelongsToSheet);

            // Detect any local scores on this sheet that have marks locally (even if synced: true)
            // yet are missing, empty, or unsubmitted in Supabase — and automatically push them up!
            const strandedOnSheet = findStrandedLocalScores(
              localExisting,
              cloudScores,
              localLearners,
              localSubjectsList,
              localClassesList
            );
            if (strandedOnSheet.length > 0) {
              const idsToRequeue = strandedOnSheet.filter(s => s.id !== undefined && s.synced !== false).map(s => s.id);
              if (idsToRequeue.length > 0) {
                console.log(`[ScoreEntry] 🔄 Detected ${idsToRequeue.length} stranded local score(s) on current sheet — queueing for upload...`);
                await db.scores.where('id').anyOf(idsToRequeue).modify({ synced: false }).catch(() => null);
              }
              await sweepUnsyncedScoresToOutbox(user.schoolId);
              drainOutbox();
            }

            if (cloudScores.length > 0) {
              let updatedAny = false;
              for (const cs of cloudScores) {
                const matchedLearner = localLearners.find(l => scoreMatchesLearner(cs, l, canonicalLearnerMap));
                const cleanT = resolveScoreTerm(cs.term, fallbackTerm);
                const cleanY = resolveScoreAcademicYear(cs.academic_year, fallbackYear);

                const matchingLocals = await db.scores
                  .where('schoolId').equals(String(user.schoolId))
                  .filter(s =>
                    (String(s.learnerId) === String(cs.learner_id) || (matchedLearner && scoreMatchesLearner(s, matchedLearner, canonicalLearnerMap))) &&
                    Number(s.subjectId) === Number(cs.subject_id) &&
                    termsMatch(resolveScoreTerm(s.term, fallbackTerm), cleanT) &&
                    yearsMatch(resolveScoreAcademicYear(s.academicYear, fallbackYear), cleanY)
                  )
                  .toArray();

                const existing = matchingLocals[0] || null;

                const entry = {
                  learnerId:    cs.learner_id,
                  schoolId:     user.schoolId,
                  classId:      cs.class_id,
                  subjectId:    cs.subject_id,
                  caScores:     normalizeCaScores(cs.ca_scores),
                  examScore:    cs.exam_score !== null && cs.exam_score !== undefined ? cs.exam_score : '',
                  classScore:   cs.class_score ?? 0,
                  totalScore:   cs.total_score ?? 0,
                  grade:        cs.grade || '',
                  remark:       cs.remark || '',
                  isSubmitted:  cs.is_submitted || false,
                  termId:       null,
                  term:         cleanT,
                  academicYear: cleanY,
                  updatedAt:    cs.updated_at,
                  synced:       true,
                };

                if (existing) {
                  const anyUnsynced = matchingLocals.some(m => m.synced === false && scoreRecordHasMarks(m));
                  const localIsEmptyAndCloudHasMarks = !scoreRecordHasMarks(existing) && scoreRecordHasMarks(cs);
                  if ((!anyUnsynced && shouldCloudOverwriteLocal(existing, cs)) || localIsEmptyAndCloudHasMarks) {
                    await db.scores.update(existing.id, entry);
                    if (matchingLocals.length > 1) {
                      await db.scores.bulkDelete(matchingLocals.slice(1).map(m => m.id));
                    }
                    updatedAny = true;
                  }
                } else {
                  await db.scores.add(entry);
                  updatedAny = true;
                }
              }

              if (!cancelled && (updatedAny || Object.keys(initialMap).length === 0)) {
                const allAfterSync = await db.scores
                  .filter(s => String(s.schoolId) === String(currentSid) || String(s.school_id || '') === String(currentSid))
                  .toArray();
                const refreshed = allAfterSync.filter(recordBelongsToSheet);
                const refreshedMap = buildScoreStateMap(refreshed);
                const refreshedEntries = Object.values(refreshedMap);
                if (refreshedEntries.length > 0) {
                  const subCount = refreshedEntries.filter(s => s.isSubmitted).length;
                  setIsBatchSubmitted(subCount > 0 && subCount === refreshedEntries.length);
                }
                setScores(prev => (isDirty ? { ...refreshedMap, ...prev } : refreshedMap));
              }
            }
          } catch (err) {
            console.warn('[ScoreEntry] Background cloud check completed (local Dexie active):', err);
          }
        }
      }
    };
    loadScores();
    return () => { cancelled = true; };
  }, [selectedClass, selectedSubject, selectedAcademicYear, selectedTerm, user?.schoolId, isDirty, allClasses?.length, allSubjects?.length]);

  const syncUnsyncedScores = useCallback(async () => {
    if (!user?.schoolId) return;
    try {
      await sweepUnsyncedScoresToOutbox(user.schoolId);
      if (navigator.onLine) {
        await drainOutbox();
      }
    } catch (err) {
      console.error('[Score Sync] Error during score sync:', err);
    }
  }, [user]);

  useEffect(() => {
    syncUnsyncedScores();
    const handleOnline = () => {
      syncUnsyncedScores();
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [user, syncUnsyncedScores]);

  // Tracks learners whose previously non-empty scores were intentionally cleared by the teacher in this session
  const explicitlyClearedRef = useRef(new Set());

  useEffect(() => {
    explicitlyClearedRef.current.clear();
  }, [selectedClass, selectedSubject, selectedAcademicYear, selectedTerm]);

  const handleCaChange = (supabaseId, localId, index, value) => {
    if (value !== '') {
      const numVal = Number(value);
      const maxAllowed = caCols[index]?.maxScore || 100;
      if (numVal > maxAllowed) {
        value = maxAllowed.toString();
      } else if (numVal < 0) {
        value = '0';
      }
    }

    setIsDirty(true);
    setScores(prev => {
      const existing = (supabaseId && prev[supabaseId]) || (localId && prev[localId]) || {};
      const prevVal = existing.caScores?.[index];
      const key = supabaseId || localId;
      if (value === '' && prevVal !== undefined && prevVal !== null && prevVal !== '') {
        if (supabaseId) explicitlyClearedRef.current.add(String(supabaseId));
        if (localId) explicitlyClearedRef.current.add(String(localId));
      }
      const currentCa = existing.caScores ? [...existing.caScores] : [];
      currentCa[index] = value;
      return {
        ...prev,
        [key]: {
          ...existing,
          caScores: currentCa,
          touched: true
        }
      };
    });
  };

  const handleExamChange = (supabaseId, localId, value) => {
    if (value !== '') {
      const numVal = Number(value);
      if (numVal > 100) {
        value = '100';
      } else if (numVal < 0) {
        value = '0';
      }
    }

    setIsDirty(true);
    setScores(prev => {
      const existing = (supabaseId && prev[supabaseId]) || (localId && prev[localId]) || {};
      const prevVal = existing.examScore;
      const key = supabaseId || localId;
      if (value === '' && prevVal !== undefined && prevVal !== null && prevVal !== '') {
        if (supabaseId) explicitlyClearedRef.current.add(String(supabaseId));
        if (localId) explicitlyClearedRef.current.add(String(localId));
      }
      return {
        ...prev,
        [key]: {
          ...existing,
          examScore: value,
          touched: true
        }
      };
    });
  };

  const [savingAction, setSavingAction] = useState(null); // 'top-draft' | 'top-submit' | 'bottom-draft' | 'bottom-submit' | null
  const isSavingAny = Boolean(savingAction);

  const handleSave = async (submitFinal = true, actionKey = 'top-submit') => {
    if (!selectedClass || !selectedSubject || !user?.schoolId || !selectedAcademicYear || !selectedTerm) {
      alert('Please select Class, Subject, Term, and Academic Year.');
      return;
    }
    setSavingAction(actionKey);

    const cleanTerm = normalizeTerm(selectedTerm);
    const cleanAcademicYear = normalizeAcademicYear(selectedAcademicYear);
    const classIdNum = Number(selectedClass);
    const subjectIdNum = Number(selectedSubject);
    const now = new Date().toISOString();

    try {
      const [schoolLearners, schoolSubjects] = await Promise.all([
        db.learners.filter(l => String(l.schoolId) === String(user.schoolId) || String(l.school_id || '') === String(user.schoolId)).toArray(),
        db.subjects.filter(s => !s.schoolId || String(s.schoolId) === String(user.schoolId) || String(s.school_id || '') === String(user.schoolId)).toArray()
      ]);
      const canonicalLearnerMap = buildLearnerCanonicalMap(schoolLearners);
      const siblingSubjectIds = getSiblingSubjectIds(schoolSubjects, subjectIdNum);

      const scoreEntries = [];
      const outboxRows = [];

      // Map object to entries
      for (const [learnerIdStr, data] of Object.entries(scores)) {
        const matchedLearner = schoolLearners.find(
          l => scoreMatchesLearner({ learnerId: learnerIdStr }, l, canonicalLearnerMap)
        );
        const canonicalLearnerId = matchedLearner?.supabaseId || String(learnerIdStr);

        const caScoresArray = normalizeCaScores(data.caScores);
        const hasAnyCa = caScoresArray.some(v => v !== '' && v !== null && v !== undefined);
        const hasExamInput = data.examScore !== '' && data.examScore !== null && data.examScore !== undefined;
        const hasUntouchedSummaryMarks = !data.touched && (Number(data.savedTotalScore || 0) > 0 || Number(data.savedClassScore || 0) > 0);

        // Check if an existing score row already exists in Dexie (across either integer id, alias UUID, or sibling subject ID)
        const matchingLocals = await db.scores
          .where('schoolId').equals(String(user.schoolId))
          .filter(s =>
            (String(s.learnerId) === String(canonicalLearnerId) ||
             String(s.learnerId) === String(learnerIdStr) ||
             (matchedLearner && scoreMatchesLearner(s, matchedLearner, canonicalLearnerMap))) &&
            siblingSubjectIds.has(String(s.subjectId)) &&
            termsMatch(resolveScoreTerm(s.term, cleanTerm), cleanTerm) &&
            yearsMatch(resolveScoreAcademicYear(s.academicYear, cleanAcademicYear), cleanAcademicYear)
          )
          .toArray();

        const wasExplicitlyCleared =
          explicitlyClearedRef.current.has(String(canonicalLearnerId)) ||
          explicitlyClearedRef.current.has(String(learnerIdStr));

        // Do not overwrite or create rows with blank inputs unless the teacher intentionally erased a score on screen
        if (!hasAnyCa && !hasExamInput && !hasUntouchedSummaryMarks && !wasExplicitlyCleared) {
          continue;
        }

        const examRaw = hasExamInput ? Number(data.examScore) : '';
        const computedCa = hasAnyCa ? calculateCaTotal(caScoresArray, effectiveSettings) : 0;
        const caTotal = (!hasAnyCa && !data.touched && Number(data.savedClassScore || 0) > 0)
          ? Number(data.savedClassScore)
          : computedCa;
        const examTotal = hasExamInput ? calculateExamTotal(examRaw, effectiveSettings) : 0;
        const computedTotal = (hasAnyCa || hasExamInput) ? calculateTotal(caTotal, examTotal) : 0;
        const total = (!hasAnyCa && !hasExamInput && hasUntouchedSummaryMarks && Number(data.savedTotalScore || 0) > 0)
          ? Number(data.savedTotalScore)
          : (computedTotal === 0 && !data.touched && Number(data.savedTotalScore || 0) > 0 ? Number(data.savedTotalScore) : computedTotal);
        const { grade, remark } = calculateGrade(total, effectiveSettings.gradingScale);

        const entry = {
          learnerId: canonicalLearnerId,
          schoolId: user.schoolId,
          classId: classIdNum,
          subjectId: subjectIdNum,
          caScores: caScoresArray,
          examScore: examRaw,
          classScore: caTotal,
          totalScore: total,
          grade,
          remark,
          isSubmitted: submitFinal,
          termId: null,
          term: cleanTerm,
          academicYear: cleanAcademicYear,
          updatedAt: now,
          synced: false
        };

        scoreEntries.push({ entry, matchingLocals });

        outboxRows.push({
          school_id: user.schoolId,
          learner_id: canonicalLearnerId,
          class_id: classIdNum,
          subject_id: subjectIdNum,
          ca_scores: caScoresArray,
          exam_score: hasExamInput ? Number(examRaw) : null,
          class_score: caTotal,
          total_score: (hasAnyCa || hasExamInput || hasUntouchedSummaryMarks) ? total : null,
          grade: grade || null,
          remark: remark || null,
          is_submitted: submitFinal,
          academic_year: cleanAcademicYear,
          term: cleanTerm,
          updated_at: now,
          ...(wasExplicitlyCleared ? { explicit_clear: true } : {})
        });
      }

      // 1. Persist locally in Dexie and clean up any duplicate legacy rows
      for (const { entry, matchingLocals } of scoreEntries) {
        if (matchingLocals.length > 0) {
          await db.scores.update(matchingLocals[0].id, entry);
          if (matchingLocals.length > 1) {
            await db.scores.bulkDelete(matchingLocals.slice(1).map(m => m.id));
          }
        } else {
          await db.scores.add(entry);
        }
      }

      // 2. Enqueue row-level upsert into db.outbox IMMEDIATELY (works both offline and online!)
      if (outboxRows.length > 0) {
        await enqueueSync(
          'upsert',
          'report_scores',
          {
            onConflict: 'school_id,learner_id,subject_id,term,academic_year',
            groupMeta: {
              school_id: user.schoolId,
              class_id: classIdNum,
              subject_id: subjectIdNum,
              term: cleanTerm,
              academic_year: cleanAcademicYear
            },
            rows: outboxRows
          },
          user.schoolId
        );
      }

      explicitlyClearedRef.current.clear();
      setIsDirty(false);
      setIsBatchSubmitted(submitFinal);

      if (submitFinal) {
        try {
          const clsObj = (classes || []).find(c => String(c.id) === String(selectedClass) || String(c.supabaseId) === String(selectedClass));
          const subObj = (subjects || []).find(s => String(s.id) === String(selectedSubject) || String(s.supabaseId) === String(selectedSubject));
          const className = clsObj?.name || `Class ${selectedClass}`;
          const subjectName = subObj?.name || `Subject ${selectedSubject}`;

          window.dispatchEvent(new CustomEvent('school-scores-submitted', {
            detail: {
              schoolId: user.schoolId,
              teacherId: user.id,
              teacherName: user.name || user.fullName || 'Teacher',
              classId: selectedClass,
              className,
              subjectId: selectedSubject,
              subjectName,
              term: cleanTerm,
              academicYear: cleanAcademicYear
            }
          }));
        } catch (evtErr) {
          console.warn('[ScoreEntry] Failed to dispatch score submission event:', evtErr);
        }
      }

      alert(submitFinal
        ? (navigator.onLine
            ? '✓ Scores saved and submitted successfully! Status is now Submitted.'
            : '✓ Scores saved & submitted offline! They are safely queued and will sync automatically when online.')
        : '✎ Scores saved as Draft successfully!'
      );

      // Trigger background sweep & drain if online
      if (navigator.onLine) {
        syncUnsyncedScores().catch(err => console.warn('Failed to sync after save:', err));
      }
    } catch (err) {
      console.error('[ScoreEntry] handleSave failed:', err);
      alert('Failed to save scores. Please try again.');
    } finally {
      setSavingAction(null);
    }
  };

  // Generate flat array of columns based on effectiveSettings (instant offline support)
  // Memoized so it only recomputes when settings change, not on every keystroke
  const caCols = useMemo(() => {
    const cols = [];
    // Use strictly the breakdown defined in effectiveSettings (falls back to DEFAULT_CA_BREAKDOWN)
    const activeBreakdown = Array.isArray(effectiveSettings.caBreakdown) ? effectiveSettings.caBreakdown : DEFAULT_CA_BREAKDOWN;

    // Filter components strictly based on whether they have a count > 0.
    // We ignore the "enabled: false" flag to prevent accidental hiding if a headteacher enters a count but forgets to click "Enable".
    const enabledComponents = activeBreakdown.filter(c => c && Number(c.count) > 0);

    enabledComponents.forEach(component => {
      let prefix = 'CA';
      const labelLower = (component.label || '').toLowerCase();

      if (labelLower.includes('exercise')) {
        prefix = 'EX';
      } else if (labelLower.includes('test')) {
        prefix = 'TS';
      } else if (labelLower.includes('assignment')) {
        prefix = 'AS';
      } else if (labelLower.includes('project')) {
        prefix = 'PW';
      } else {
        prefix = (component.label || 'CA').substring(0, 2).toUpperCase();
      }

      // Use the exact count specified by the headteacher. If it's missing or 0, we don't render it.
      const count = Number(component.count) || 0;

      for (let i = 0; i < count; i++) {
        cols.push({
          id: `${component.id}-${i}`,
          label: `${prefix}${i + 1}`,
          maxScore: component.maxScore || 100
        });
      }
    });
    return cols;
  }, [effectiveSettings]);

  const getCardTheme = (isFilled) => {
    if (isFilled) {
      return {
        cardBg: '#FFFFFF',
        cardBorder: '#09090B',
        topBar: '#09090B',
        avatarBg: '#09090B',
        bannerBg: '#F4F4F5',
        bannerBorder: '#E4E4E7',
        bannerColor: '#09090B',
        tagBg: '#09090B',
        tagColor: '#FFFFFF'
      };
    }
    return {
      cardBg: '#FFFFFF',
      cardBorder: '#E4E4E7',
      topBar: '#E4E4E7',
      avatarBg: '#71717A',
      bannerBg: '#FAFAFA',
      bannerBorder: '#E4E4E7',
      bannerColor: '#71717A',
      tagBg: '#E4E4E7',
      tagColor: '#52525B'
    };
  };

  return (
    <Layout title="Score Entry System">
      <div className="fade-in" data-tour="scores-broadsheet">

        {/* Navigation Breadcrumb Bar */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem', color: '#64748b' }}>
            <button
              onClick={() => {
                if (isDirty && !window.confirm('You have unsaved score edits. Leaving will discard them. Do you want to go back?')) {
                  return;
                }
                window.history.back();
              }}
              style={{ background: 'none', border: 'none', color: '#2563eb', cursor: 'pointer', fontWeight: 700, padding: 0, fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '6px' }}
            >
              <i className="fas fa-arrow-left"></i> Back
            </button>
            <span>/</span>
            <span>Classroom &amp; Marks</span>
            <span>/</span>
            <span style={{ color: '#09090b', fontWeight: 700 }}>Score Entry</span>
          </div>
        </div>

        {/* ── UNIFIED ACADEMIC COCKPIT (Clean Desk Layout) ── */}
        <div 
          style={{
            background: '#FFFFFF',
            border: '1px solid #E4E4E7',
            borderRadius: '16px',
            padding: '1.25rem 1.4rem',
            marginBottom: '1.5rem',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.02)',
            display: 'flex',
            flexDirection: 'column',
            gap: '1rem'
          }}
        >
          {/* Top Row: Context Title, Selectable Academic Session, Cross-Links, and Rule Briefing */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', borderBottom: '1px solid #F4F4F5', paddingBottom: '0.85rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '0.72rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.04em', background: '#09090B', color: '#FFFFFF', padding: '0.2rem 0.6rem', borderRadius: '6px' }}>
                Assessment Sheet
              </span>
              <select
                className="form-input"
                value={selectedAcademicYear}
                aria-label="Academic Year"
                style={{ height: '32px', borderRadius: '8px', fontSize: '0.82rem', border: '1px solid #E4E4E7', fontWeight: 700, background: '#FAFAFA', padding: '0 0.6rem', width: 'auto' }}
                onChange={(e) => {
                  const val = e.target.value;
                  if (isDirty && !window.confirm('You have unsaved changes. Changing academic year will discard them. Do you want to proceed?')) {
                    return;
                  }
                  setSelectedAcademicYear(val);
                  explicitlyClearedRef.current.clear();
                  setIsDirty(false);
                }}
              >
                {availableAcademicYears.map(yr => (
                  <option key={yr} value={yr}>{yr}</option>
                ))}
              </select>
              <select
                className="form-input"
                value={selectedTerm}
                aria-label="Term"
                style={{ height: '32px', borderRadius: '8px', fontSize: '0.82rem', border: '1px solid #E4E4E7', fontWeight: 700, background: '#FAFAFA', padding: '0 0.6rem', width: 'auto' }}
                onChange={(e) => {
                  const val = e.target.value;
                  if (isDirty && !window.confirm('You have unsaved changes. Changing term will discard them. Do you want to proceed?')) {
                    return;
                  }
                  setSelectedTerm(val);
                  explicitlyClearedRef.current.clear();
                  setIsDirty(false);
                }}
              >
                <option value="Term 1">Term 1</option>
                <option value="Term 2">Term 2</option>
                <option value="Term 3">Term 3</option>
              </select>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.76rem', color: '#71717A', fontWeight: 600, flexWrap: 'wrap' }}>
              {isHeadteacherOrAdmin && (
                <div style={{ display: 'inline-flex', gap: '6px', marginRight: '4px' }}>
                  <button
                    type="button"
                    onClick={() => navigate('/all-scores')}
                    style={{ padding: '4px 9px', borderRadius: '7px', border: '1px solid #E4E4E7', background: '#FFFFFF', color: '#09090B', fontSize: '0.74rem', fontWeight: 700, cursor: 'pointer' }}
                  >
                    <i className="fas fa-list-check" style={{ marginRight: '4px' }}></i>Check Scores
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const params = new URLSearchParams();
                      if (selectedClass) params.set('classId', String(selectedClass));
                      if (selectedTerm) params.set('term', String(selectedTerm));
                      if (selectedAcademicYear) params.set('academicYear', String(selectedAcademicYear));
                      navigate(`/reports?${params.toString()}`);
                    }}
                    style={{ padding: '4px 9px', borderRadius: '7px', border: '1px solid #BFDBFE', background: '#EFF6FF', color: '#1D4ED8', fontSize: '0.74rem', fontWeight: 700, cursor: 'pointer' }}
                  >
                    <i className="fas fa-file-invoice" style={{ marginRight: '4px' }}></i>Report Cards
                  </button>
                </div>
              )}
              <i className="far fa-circle-question" style={{ color: '#09090B' }}></i>
              <span>CA: {effectiveSettings.caWeight}% ({effectiveSettings.caModel === 'simple_mean' ? 'Simple Mean' : `Best ${effectiveSettings.caBestNCount}`}) &bull; Exam: {effectiveSettings.examWeight}%</span>
            </div>
          </div>

          {/* Bottom Row: Class & Subject Selectors + Save Actions */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flex: '1 1 360px', flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 170px' }}>
                <select 
                  className="form-input" 
                  value={selectedClass} 
                  style={{ height: '38px', borderRadius: '9px', fontSize: '0.84rem', border: '1px solid #E4E4E7', fontWeight: 600, background: '#FFFFFF', padding: '0 0.75rem', width: '100%' }}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (isDirty && !window.confirm('You have unsaved changes. Changing class will discard them. Do you want to proceed?')) {
                      return;
                    }
                    setSelectedClass(val);
                    explicitlyClearedRef.current.clear();
      setIsDirty(false);
                  }}
                >
                  <option value="">-- Select Class --</option>
                  {classes?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>

              <div style={{ flex: '1 1 170px' }}>
                <select 
                  className="form-input" 
                  value={selectedSubject} 
                  style={{ height: '38px', borderRadius: '9px', fontSize: '0.84rem', border: '1px solid #E4E4E7', fontWeight: 600, background: '#FFFFFF', padding: '0 0.75rem', width: '100%' }}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (isDirty && !window.confirm('You have unsaved changes. Changing subject will discard them. Do you want to proceed?')) {
                      return;
                    }
                    setSelectedSubject(val);
                    explicitlyClearedRef.current.clear();
      setIsDirty(false);
                  }}
                >
                  <option value="">-- Select Subject --</option>
                  {subjects?.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
            </div>

            {/* Action Buttons */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              {selectedClass && selectedSubject && Object.keys(scores).length > 0 && (
                <span style={{
                  padding: '0.35rem 0.65rem',
                  borderRadius: '8px',
                  fontSize: '0.74rem',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  background: isBatchSubmitted ? '#F4F4F5' : '#FAFAFA',
                  color: isBatchSubmitted ? '#09090b' : '#71717a',
                  border: '1px solid #E4E4E7'
                }}>
                  <i className={`fas ${isBatchSubmitted ? 'fa-check' : 'fa-pen'}`}></i>
                  {isBatchSubmitted ? 'Submitted' : 'Draft'}
                </span>
              )}
              <button 
                type="button"
                className="btn" 
                onClick={() => handleSave(false, 'top-draft')} 
                disabled={!selectedClass || !selectedSubject || !selectedAcademicYear || !selectedTerm || isSavingAny} 
                style={{ 
                  background: '#FFFFFF', 
                  border: '1px solid #E4E4E7', 
                  color: '#09090B', 
                  fontWeight: 700,
                  fontSize: '0.8rem',
                  borderRadius: '9px',
                  height: '36px',
                  padding: '0 0.85rem',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.4rem',
                  opacity: isSavingAny && savingAction !== 'top-draft' ? 0.6 : 1
                }}
                title="Save work offline as Draft without officially submitting"
              >
                {savingAction === 'top-draft' ? (
                  <i className="fas fa-spinner fa-spin"></i>
                ) : (
                  <i className="far fa-save"></i>
                )}
                <span>{savingAction === 'top-draft' ? 'Saving...' : 'Save Draft'}</span>
              </button>
              <button 
                type="button"
                className="btn" 
                onClick={() => handleSave(true, 'top-submit')} 
                disabled={!selectedClass || !selectedSubject || !selectedAcademicYear || !selectedTerm || isSavingAny} 
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.4rem',
                  fontWeight: 800,
                  fontSize: '0.8rem',
                  borderRadius: '9px',
                  height: '36px',
                  padding: '0 1rem',
                  background: '#09090B',
                  color: '#FFFFFF',
                  border: '1px solid #09090B',
                  boxShadow: '0 2px 8px rgba(9, 9, 11, 0.18)',
                  opacity: isSavingAny && savingAction !== 'top-submit' ? 0.6 : 1
                }}
                title="Submit scores"
              >
                {savingAction === 'top-submit' ? (
                  <i className="fas fa-spinner fa-spin"></i>
                ) : (
                  <i className="fas fa-check-circle"></i>
                )}
                <span>{savingAction === 'top-submit' ? 'Submitting...' : 'Submit'}</span>
              </button>
            </div>
          </div>
        </div>

        {selectedClass && selectedSubject ? (
          <div>

            <style>{`
              .student-card {
                transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), box-shadow 0.25s cubic-bezier(0.4, 0, 0.2, 1), border-color 0.25s ease !important;
              }
              .student-card:hover {
                transform: translateY(-5px);
                box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.08), 0 10px 10px -5px rgba(0, 0, 0, 0.03) !important;
              }
              /* Hide spin buttons / up & down arrows for Chrome, Safari, Edge, Opera */
              .score-input::-webkit-outer-spin-button,
              .score-input::-webkit-inner-spin-button {
                -webkit-appearance: none;
                margin: 0;
              }
              /* Hide spin buttons for Firefox */
              .score-input {
                -moz-appearance: textfield;
                appearance: textfield;
                text-align: center !important;
                transition: all 0.15s ease !important;
              }
              .score-input:focus {
                border-color: #09090b !important;
                box-shadow: 0 0 0 2px rgba(9, 9, 11, 0.15) !important;
                background: #ffffff !important;
              }
            `}</style>

            {/* Students Card Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(245px, 1fr))', gap: '1.25rem', marginBottom: '2rem' }}>
              {displayLearners?.map((learner) => {
                const aliasMatchKey = Array.isArray(learner.aliasSupabaseIds)
                  ? learner.aliasSupabaseIds.find(aid => aid && scores[aid])
                  : null;
                const current =
                  (learner.supabaseId && scores[learner.supabaseId]) ||
                  (learner.id && scores[learner.id]) ||
                  (aliasMatchKey && scores[aliasMatchKey]) ||
                  (learner.regNumber && scores[String(learner.regNumber).trim()]) ||
                  {};
                const caScoresArr = normalizeCaScores(current.caScores);
                const examRaw = current.examScore !== undefined && current.examScore !== null ? current.examScore : '';
                
                const hasCa = caScoresArr.some(score => score !== undefined && score !== null && score !== '');
                const hasExam = examRaw !== undefined && examRaw !== null && examRaw !== '';
                const hasSavedClass = !current.touched && !hasCa && Number(current.savedClassScore || 0) > 0;
                const hasSavedTotal = !current.touched && Number(current.savedTotalScore || 0) > 0;

                const computedCa = calculateCaTotal(caScoresArr, effectiveSettings);
                const caScaled = (computedCa === 0 && !current.touched && Number(current.savedClassScore || 0) > 0)
                  ? Number(current.savedClassScore)
                  : computedCa;
                const examScaled = hasExam
                  ? calculateExamTotal(examRaw, effectiveSettings)
                  : (!current.touched && hasSavedTotal && Number(current.savedTotalScore) > caScaled
                      ? Math.max(0, parseFloat((Number(current.savedTotalScore) - caScaled).toFixed(2)))
                      : 0);
                const computedTotal = (hasCa || hasExam || hasSavedClass) ? calculateTotal(caScaled, examScaled) : 0;
                const total = (computedTotal === 0 && hasSavedTotal)
                  ? Number(current.savedTotalScore)
                  : computedTotal;
                const { grade, remark } = calculateGrade(total, effectiveSettings.gradingScale);

                const isFilled = hasCa || hasExam || hasSavedClass || hasSavedTotal;
                const perf = getCardTheme(isFilled);

                return (
                  <div key={learner.id} className="card student-card" style={{ 
                    borderRadius: '14px', 
                    border: `1px solid ${perf.cardBorder}`, 
                    padding: '1.1rem 1.25rem', 
                    background: perf.cardBg, 
                    boxShadow: '0 1px 3px rgba(0, 0, 0, 0.02)',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '0.85rem',
                    position: 'relative'
                  }}>
                    {/* Header: Student Name & Meta Info */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', borderBottom: '1px solid #F4F4F5', paddingBottom: '0.65rem' }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <h4 style={{ margin: 0, fontSize: '0.92rem', color: '#09090b', fontWeight: 800, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {learner.fullName}
                        </h4>
                        <div style={{ fontSize: '0.72rem', color: '#71717a', marginTop: '2px', fontFamily: 'monospace' }}>
                          {learner.regNumber || 'No Reg'}
                        </div>
                      </div>
                      <span style={{ fontSize: '0.65rem', background: '#F4F4F5', color: '#52525B', border: '1px solid #E4E4E7', borderRadius: '4px', padding: '1px 6px', fontWeight: 700, flexShrink: 0 }}>
                        {getLanguageLabel(learner.ghanaianLanguage || learner.ghanaian_language)}
                      </span>
                    </div>

                    {/* CA & Exam Inputs Row */}
                    <div style={{ display: 'grid', gridTemplateColumns: `repeat(${caCols.length}, 1fr) 1.2fr`, gap: '0.45rem', alignItems: 'flex-end' }}>
                      {caCols.map((col, i) => (
                        <div key={col.id} style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                          <label style={{ fontSize: '0.6rem', fontWeight: 700, color: '#71717a', textAlign: 'center', textTransform: 'uppercase' }}>
                            {col.label}
                          </label>
                          <input 
                            type="number" 
                            className="score-input"
                            style={{ 
                              width: '100%', 
                              height: '34px', 
                              borderRadius: '7px', 
                              border: '1px solid #E4E4E7', 
                              textAlign: 'center', 
                              fontSize: '0.85rem',
                              fontWeight: '600',
                              color: '#09090b',
                              background: '#FAFAFA',
                              outline: 'none'
                            }}
                            max={col.maxScore}
                            value={caScoresArr[i] || ''}
                            onChange={(e) => handleCaChange(learner.supabaseId, learner.id, i, e.target.value)}
                            placeholder="-"
                          />
                        </div>
                      ))}

                      {/* Exam Input */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                        <label style={{ fontSize: '0.6rem', fontWeight: 800, color: '#09090b', textAlign: 'center', textTransform: 'uppercase' }}>
                          Exam (100)
                        </label>
                        <input 
                          type="number" 
                          className="score-input"
                          style={{ 
                            width: '100%', 
                            height: '34px', 
                            borderRadius: '7px', 
                            border: '1.5px solid #09090b', 
                            textAlign: 'center', 
                            fontSize: '0.85rem',
                            color: '#09090b',
                            background: '#FFFFFF',
                            fontWeight: 700,
                            outline: 'none'
                          }}
                          max="100"
                          value={examRaw}
                          onChange={(e) => handleExamChange(learner.supabaseId, learner.id, e.target.value)}
                          placeholder="-"
                        />
                      </div>
                    </div>

                    {/* Integrated Bottom Summary Ledger */}
                    <div style={{ 
                      background: '#FAFAFA', 
                      border: '1px solid #E4E4E7', 
                      borderRadius: '8px', 
                      padding: '0.55rem 0.75rem',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: '0.74rem'
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#52525B' }}>
                        <span>CA: <strong style={{ color: '#09090b' }}>{caScaled > 0 ? caScaled : '0'}</strong></span>
                        <span>&bull;</span>
                        <span>Exam: <strong style={{ color: '#09090b' }}>{examScaled > 0 ? examScaled : '0'}</strong></span>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span style={{ fontWeight: 800, color: '#09090b', fontSize: '0.82rem' }}>
                          {total > 0 ? total : '0'}
                        </span>
                        <span style={{ 
                          background: total > 0 ? '#09090B' : '#E4E4E7', 
                          color: total > 0 ? '#FFFFFF' : '#71717A',
                          fontWeight: 800,
                          fontSize: '0.68rem',
                          padding: '1px 5px',
                          borderRadius: '4px'
                        }}>
                          {total > 0 ? grade : '-'}
                        </span>
                        {total > 0 && remark && (
                          <span style={{
                            fontSize: '0.63rem',
                            fontWeight: 700,
                            color: '#52525B',
                            background: '#F4F4F5',
                            border: '1px solid #E4E4E7',
                            padding: '1px 6px',
                            borderRadius: '4px',
                            textTransform: 'capitalize',
                            whiteSpace: 'nowrap'
                          }}>
                            {remark.toLowerCase()}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Bottom Save Action Bar */}
            <div style={{ 
              display: 'flex', 
              justifyContent: 'center', 
              alignItems: 'center',
              gap: '1rem',
              marginTop: '2rem', 
              paddingTop: '2rem', 
              borderTop: '1px solid #e2e8f0',
              flexWrap: 'wrap'
            }}>
              <button 
                type="button"
                className="btn" 
                onClick={() => handleSave(false, 'bottom-draft')} 
                disabled={!selectedClass || !selectedSubject || !selectedAcademicYear || !selectedTerm || isSavingAny}
                style={{ 
                  padding: '0.65rem 1.4rem', 
                  fontSize: '0.88rem', 
                  borderRadius: '10px', 
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  background: '#FFFFFF',
                  border: '1px solid #E4E4E7',
                  color: '#09090B',
                  fontWeight: 700,
                  opacity: isSavingAny && savingAction !== 'bottom-draft' ? 0.6 : 1
                }}
              >
                {savingAction === 'bottom-draft' ? (
                  <i className="fas fa-spinner fa-spin"></i>
                ) : (
                  <i className="far fa-save"></i>
                )}
                <span>{savingAction === 'bottom-draft' ? 'Saving...' : 'Save as Draft'}</span>
              </button>

              <button 
                type="button"
                className="btn" 
                onClick={() => handleSave(true, 'bottom-submit')} 
                disabled={!selectedClass || !selectedSubject || !selectedAcademicYear || !selectedTerm || isSavingAny}
                style={{ 
                  padding: '0.65rem 1.75rem', 
                  fontSize: '0.9rem', 
                  borderRadius: '10px', 
                  background: '#09090B',
                  color: '#FFFFFF',
                  border: '1px solid #09090B',
                  boxShadow: '0 2px 8px rgba(9, 9, 11, 0.2)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  fontWeight: 800,
                  opacity: isSavingAny && savingAction !== 'bottom-submit' ? 0.6 : 1
                }}
              >
                {savingAction === 'bottom-submit' ? (
                  <i className="fas fa-spinner fa-spin"></i>
                ) : (
                  <i className="fas fa-check-circle"></i>
                )}
                <span>{savingAction === 'bottom-submit' ? 'Submitting...' : 'Submit'}</span>
              </button>
            </div>
          </div>
        ) : (!classes || classes.length === 0) ? (
          <div style={{ textAlign: 'center', padding: '3.5rem 1.5rem', background: '#FFFFFF', borderRadius: '16px', border: '1px solid #E4E4E7', color: '#71717a', maxWidth: '460px', margin: '2rem auto' }}>
            <div style={{ width: '44px', height: '44px', borderRadius: '12px', background: (!user || ['super_admin', 'headteacher', 'admin', 'school_admin'].includes(user.role)) ? '#EFF6FF' : '#FFFBEB', color: (!user || ['super_admin', 'headteacher', 'admin', 'school_admin'].includes(user.role)) ? '#2563eb' : '#D97706', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.2rem', margin: '0 auto 1rem' }}>
              <i className={`fas ${(!user || ['super_admin', 'headteacher', 'admin', 'school_admin'].includes(user.role)) ? 'fa-school' : 'fa-user-clock'}`}></i>
            </div>
            <h3 style={{ margin: '0 0 6px', color: '#09090b', fontSize: '1.05rem', fontWeight: 800 }}>
              {(!user || ['super_admin', 'headteacher', 'admin', 'school_admin'].includes(user.role)) ? 'No Classes Configured' : 'No Classes Assigned'}
            </h3>
            <p style={{ margin: '0 0 1.25rem', fontSize: '0.85rem', lineHeight: 1.45 }}>
              {(!user || ['super_admin', 'headteacher', 'admin', 'school_admin'].includes(user.role)) 
                ? 'Create classes and assign subjects in Setup to start entering scores.' 
                : 'You have no assigned classes yet. Please contact your Headteacher.'}
            </p>
            {(!user || ['super_admin', 'headteacher', 'admin', 'school_admin'].includes(user.role)) && (
              <a href="/setup" className="btn btn-primary" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '0.55rem 1.15rem', textDecoration: 'none', borderRadius: '10px', fontSize: '0.85rem', fontWeight: 700 }}>
                <i className="fas fa-sliders"></i> Go to School Setup
              </a>
            )}
          </div>
        ) : (
          <div style={{ textAlign: 'center', padding: '4rem 1.5rem', color: 'var(--text-muted)' }}>
            <i className="fas fa-hand-pointer" style={{ fontSize: '2rem', color: '#A1A1AA', marginBottom: '1rem', display: 'block' }}></i>
            <h3 style={{ margin: '0 0 4px', fontSize: '1.05rem', color: '#18181B' }}>Select Class &amp; Subject Above</h3>
            <p style={{ margin: 0, fontSize: '0.85rem' }}>Choose a class and subject from the dropdowns above to enter scores.</p>
          </div>
        )}
      </div>
    </Layout>
  );
};

export default ScoreEntry;
