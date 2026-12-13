import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import Layout from '../../components/layout/Layout';
import { useAuth } from '../../store/AuthContext';
import { db } from '../../lib/db';
import { supabase } from '../../lib/supabase';
import { useLiveQuery } from 'dexie-react-hooks';
import LogoPreloader from '../../components/common/LogoPreloader';
import { fetchAllPaginated } from '../../services/syncDown';
import { sweepUnsyncedScoresToOutbox, drainOutbox } from '../../services/syncEngine';
import {
  normalizeTerm,
  normalizeAcademicYear,
  resolveScoreTerm,
  resolveScoreAcademicYear,
  normalizeCaScores,
  dedupeCatalogByName,
  getSiblingClassIds,
  getSiblingSubjectIds,
  termsMatch,
  yearsMatch,
  mergeScoreRecords,
  shouldCloudOverwriteLocal,
  buildLearnerCanonicalMap,
  dedupeLearnersByCanonical,
  getLearnerKeySet,
  findStrandedLocalScores,
  selectBestDefaultPeriod
} from '../../utils/scoreKeyUtils';

const MasterScoreViewer = () => {
  const navigate = useNavigate();
  const { user } = useAuth();
  const schoolId = user?.schoolId;

  // Data states
  const [scores, setScores] = useState([]);
  const [learners, setLearners] = useState([]);
  const [classes, setClasses] = useState([]);
  const [subjects, setSubjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Filter states
  const [selectedAcademicYear, setSelectedAcademicYear] = useState('2025/2026');
  const [selectedTerm, setSelectedTerm] = useState('Term 1');
  const [selectedClass, setSelectedClass] = useState('all');
  const [selectedSubject, setSelectedSubject] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const periodInitializedRef = useRef(false);
  const autoAlignedPeriodRef = useRef(false);

  // School profile query
  const schoolInfo = useLiveQuery(
    () => schoolId ? db.schools.get(schoolId) : null,
    [schoolId]
  );

  // Align initial period defaults with schoolInfo (same default period used by Enter Scores & Report Cards)
  useEffect(() => {
    if (periodInitializedRef.current || !schoolInfo) return;
    const yr = normalizeAcademicYear(schoolInfo.currentAcademicYear);
    const tm = normalizeTerm(schoolInfo.currentTerm);
    if (yr) setSelectedAcademicYear(yr);
    if (tm) setSelectedTerm(tm);
    periodInitializedRef.current = true;
  }, [schoolInfo]);

  // ── Load All System Data & Heal Local Dexie Cache ──────────────────────────
  const loadData = useCallback(async () => {
    try {
      setLoading(true);

      const [localSchool, localClasses, localSubjects, localLearners, localScores] = await Promise.all([
        schoolId ? db.schools.get(schoolId).catch(() => null) : Promise.resolve(null),
        schoolId ? db.classes.filter(c => String(c.schoolId) === String(schoolId) || String(c.school_id || '') === String(schoolId)).toArray() : db.classes.toArray(),
        schoolId ? db.subjects.filter(s => String(s.schoolId) === String(schoolId) || String(s.school_id || '') === String(schoolId)).toArray() : db.subjects.toArray(),
        schoolId ? db.learners.filter(l => String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId)).toArray() : db.learners.toArray(),
        schoolId ? db.scores.filter(sc => String(sc.schoolId) === String(schoolId) || String(sc.school_id || '') === String(schoolId)).toArray() : db.scores.toArray(),
      ]);

      const fallbackTerm = normalizeTerm(localSchool?.currentTerm) || 'Term 1';
      const fallbackYear = normalizeAcademicYear(localSchool?.currentAcademicYear) || '2025/2026';

      let mergedClassesList = localClasses || [];
      let mergedSubjectsList = localSubjects || [];
      let mergedLearnersList = localLearners || [];
      let allScores = (localScores || []).map(ls => ({
        ...ls,
        caScores: normalizeCaScores(ls.caScores ?? ls.ca_scores),
        term: resolveScoreTerm(ls.term, fallbackTerm),
        academicYear: resolveScoreAcademicYear(ls.academicYear ?? ls.academic_year, fallbackYear),
      }));

      setClasses(mergedClassesList);
      setSubjects(mergedSubjectsList);
      setLearners(mergedLearnersList);

      if (navigator.onLine && schoolId) {
        try {
          const [
            { data: cloudScores, error: scoreErr },
            { data: cloudLearners },
            { data: cloudClasses },
            { data: cloudSubjects },
            { data: cloudClassSubjects }
          ] = await Promise.all([
            fetchAllPaginated(() => supabase.from('report_scores').select('*').eq('school_id', schoolId)),
            fetchAllPaginated(() => supabase.from('report_learners').select('*').eq('school_id', schoolId)),
            supabase.from('report_classes').select('*').eq('school_id', schoolId),
            supabase.from('report_subjects').select('*').eq('school_id', schoolId),
            supabase.from('report_class_subjects').select('*').eq('school_id', schoolId),
          ]);

          // 1. Merge & persist cloud classes into Dexie without deleting valid remote sibling IDs
          if (cloudClasses && cloudClasses.length > 0) {
            const cMap = new Map();
            (localClasses || []).forEach(c => {
              cMap.set(String(c.id), c);
              if (c.supabaseId) cMap.set(String(c.supabaseId), c);
            });
            for (const cc of cloudClasses) {
              const entry = {
                id: cc.id,
                supabaseId: cc.id,
                schoolId: cc.school_id || schoolId,
                name: cc.name,
                teachingMode: cc.teaching_mode,
                category: cc.category,
                createdAt: cc.created_at
              };
              if (!cMap.has(String(cc.id))) {
                cMap.set(String(cc.id), entry);
                await db.classes.put(entry).catch(() => null);
              }
            }
            mergedClassesList = Array.from(new Set(cMap.values()));
            setClasses(mergedClassesList);
          }

          // 2. Merge & persist cloud subjects into Dexie without deleting valid remote sibling IDs
          if (cloudSubjects && cloudSubjects.length > 0) {
            const sMap = new Map();
            (localSubjects || []).forEach(s => {
              sMap.set(String(s.id), s);
              if (s.supabaseId) sMap.set(String(s.supabaseId), s);
            });
            for (const cs of cloudSubjects) {
              const entry = {
                id: cs.id,
                supabaseId: cs.id,
                schoolId: cs.school_id || schoolId,
                name: cs.name,
                createdAt: cs.created_at
              };
              if (!sMap.has(String(cs.id))) {
                sMap.set(String(cs.id), entry);
                await db.subjects.put(entry).catch(() => null);
              }
            }
            mergedSubjectsList = Array.from(new Set(sMap.values()));
            setSubjects(mergedSubjectsList);
          }

          // 2b. Heal missing classSubjects mappings in Dexie
          if (cloudClassSubjects && cloudClassSubjects.length > 0) {
            const existingCs = await db.classSubjects.where('schoolId').equals(schoolId).toArray().catch(() => []);
            const csKeys = new Set(existingCs.map(item => `${Number(item.classId)}_${Number(item.subjectId)}`));
            for (const rcs of cloudClassSubjects) {
              const k = `${Number(rcs.class_id)}_${Number(rcs.subject_id)}`;
              if (!csKeys.has(k)) {
                csKeys.add(k);
                await db.classSubjects.add({
                  supabaseId: rcs.id,
                  schoolId: rcs.school_id || schoolId,
                  classId: Number(rcs.class_id),
                  subjectId: Number(rcs.subject_id),
                  synced: true
                }).catch(() => null);
              }
            }
          }

          // 3. Merge cloud learners & heal missing learners / aliasSupabaseIds in Dexie
          if (cloudLearners && cloudLearners.length > 0) {
            const mappedCloudLearners = cloudLearners.map(cl => ({
              id: cl.id,
              supabaseId: cl.id,
              schoolId: cl.school_id || schoolId,
              fullName: cl.full_name,
              regNumber: cl.reg_number,
              gender: cl.gender || 'Male',
              ghanaianLanguage: cl.ghanaian_language || 'twi',
              currentClassId: cl.class_id ? Number(cl.class_id) : null,
              status: cl.status || 'Active',
            }));

            const lMap = new Map();
            (localLearners || []).forEach(l => {
              lMap.set(String(l.id), l);
              if (l.supabaseId) lMap.set(String(l.supabaseId), l);
              if (Array.isArray(l.aliasSupabaseIds)) {
                l.aliasSupabaseIds.forEach(aid => lMap.set(String(aid), l));
              }
            });

            for (const cl of mappedCloudLearners) {
              if (!lMap.has(String(cl.id))) {
                const byReg = cl.regNumber
                  ? (localLearners || []).find(l => l.regNumber && String(l.regNumber).trim().toUpperCase() === String(cl.regNumber).trim().toUpperCase())
                  : null;
                if (byReg) {
                  const nextAliases = Array.from(new Set([...(byReg.aliasSupabaseIds || []), byReg.supabaseId, cl.id].filter(Boolean)));
                  byReg.aliasSupabaseIds = nextAliases;
                  if (!byReg.supabaseId) byReg.supabaseId = cl.id;
                  lMap.set(String(cl.id), byReg);
                  await db.learners.update(byReg.id, {
                    supabaseId: byReg.supabaseId,
                    aliasSupabaseIds: nextAliases
                  }).catch(() => null);
                } else {
                  lMap.set(String(cl.id), cl);
                  await db.learners.add({
                    schoolId: cl.schoolId,
                    regNumber: cl.regNumber || '',
                    fullName: cl.fullName || '',
                    gender: cl.gender,
                    ghanaianLanguage: cl.ghanaianLanguage,
                    currentClassId: cl.currentClassId,
                    status: cl.status,
                    supabaseId: cl.id,
                    aliasSupabaseIds: [cl.id],
                    synced: true,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                  }).catch(() => null);
                }
              }
            }
            mergedLearnersList = Array.from(new Set(lMap.values()));
            setLearners(mergedLearnersList);
          }

          // 4. Dirty-safe merge of cloud scores with local scores AND backfill into Dexie
          //    so Enter Scores and Report Cards immediately have 100% parity!
          if (!scoreErr && cloudScores && cloudScores.length > 0) {
            const mappedCloud = cloudScores.map(cs => ({
              id: cs.id,
              schoolId: cs.school_id || schoolId,
              learnerId: cs.learner_id,
              classId: cs.class_id,
              subjectId: cs.subject_id,
              caScores: normalizeCaScores(cs.ca_scores),
              classScore: cs.class_score ?? 0,
              examScore: cs.exam_score ?? 0,
              totalScore: cs.total_score ?? 0,
              grade: cs.grade || 'F',
              remark: cs.remark || '',
              isSubmitted: cs.is_submitted || false,
              term: resolveScoreTerm(cs.term, fallbackTerm),
              academicYear: resolveScoreAcademicYear(cs.academic_year, fallbackYear),
              updatedAt: cs.updated_at,
              synced: true,
            }));

            // Backfill missing/newer cloud scores into db.scores (dirty-guarded)
            const currentLocalScores = await db.scores.where('schoolId').equals(String(schoolId)).toArray().catch(() => []);
            const localScoreIndex = new Map();
            for (const ls of currentLocalScores) {
              const lk = `${ls.learnerId}|${Number(ls.subjectId)}|${resolveScoreTerm(ls.term, fallbackTerm)}|${resolveScoreAcademicYear(ls.academicYear, fallbackYear)}`;
              if (!localScoreIndex.has(lk) || ls.synced === false) {
                localScoreIndex.set(lk, ls);
              }
            }

            for (const cs of cloudScores) {
              if (!cs?.learner_id || !cs?.subject_id) continue;
              const cleanT = resolveScoreTerm(cs.term, fallbackTerm);
              const cleanY = resolveScoreAcademicYear(cs.academic_year, fallbackYear);
              const lk = `${cs.learner_id}|${Number(cs.subject_id)}|${cleanT}|${cleanY}`;
              const existingLocal = localScoreIndex.get(lk);
              const dexieEntry = {
                learnerId: cs.learner_id,
                schoolId: cs.school_id || schoolId,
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
                term: cleanT,
                academicYear: cleanY,
                updatedAt: cs.updated_at,
                synced: true,
              };
              if (!existingLocal) {
                await db.scores.add(dexieEntry).catch(() => null);
              } else if (shouldCloudOverwriteLocal(existingLocal, cs)) {
                await db.scores.update(existingLocal.id, dexieEntry).catch(() => null);
              }
            }

            allScores = mergeScoreRecords(allScores, mappedCloud, mergedLearnersList, mergedSubjectsList, mergedClassesList);
          }

          // Auto-upload any stranded local scores missing from Supabase
          if (!scoreErr && Array.isArray(cloudScores)) {
            const stranded = findStrandedLocalScores(
              localScores || [],
              cloudScores,
              mergedLearnersList,
              mergedSubjectsList,
              mergedClassesList
            );
            if (stranded.length > 0) {
              const idsToRequeue = stranded.filter(s => s.id !== undefined && s.synced !== false).map(s => s.id);
              if (idsToRequeue.length > 0) {
                await db.scores.where('id').anyOf(idsToRequeue).modify({ synced: false }).catch(() => null);
              }
              sweepUnsyncedScoresToOutbox(schoolId).then(() => drainOutbox()).catch(() => null);
            }
          }
        } catch (cloudErr) {
          console.warn('[MasterScoreViewer] Could not fetch cloud data, reading Dexie:', cloudErr);
        }
      }

      setScores(allScores);

      // If the initial default period has 0 scores, auto-align once to the most populated period that has scores
      if (!autoAlignedPeriodRef.current && allScores.length > 0) {
        autoAlignedPeriodRef.current = true;
        const curY = normalizeAcademicYear(localSchool?.currentAcademicYear) || '2025/2026';
        const curT = normalizeTerm(localSchool?.currentTerm) || 'Term 1';
        const hasInDefault = allScores.some(s => yearsMatch(s.academicYear, curY) && termsMatch(s.term, curT));
        if (!hasInDefault) {
          const bestPeriod = selectBestDefaultPeriod(allScores, curY, curT);
          if (bestPeriod?.academicYear) setSelectedAcademicYear(bestPeriod.academicYear);
          if (bestPeriod?.term) setSelectedTerm(bestPeriod.term);
        }
      }
    } catch (err) {
      console.error('[MasterScoreViewer] Data load error:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [schoolId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Fast ID maps
  const classMap = useMemo(() => {
    const map = {};
    classes.forEach(c => {
      if (c.id !== undefined && c.id !== null) {
        map[c.id] = c.name;
        map[String(c.id)] = c.name;
      }
      if (c.supabaseId) {
        map[c.supabaseId] = c.name;
        map[String(c.supabaseId)] = c.name;
      }
    });
    return map;
  }, [classes]);

  const subjectMap = useMemo(() => {
    const map = {};
    subjects.forEach(s => {
      if (s.id !== undefined && s.id !== null) {
        map[s.id] = s.name;
        map[String(s.id)] = s.name;
      }
      if (s.supabaseId) {
        map[s.supabaseId] = s.name;
        map[String(s.supabaseId)] = s.name;
      }
    });
    return map;
  }, [subjects]);

  const learnerMap = useMemo(() => {
    const map = {};
    const canonMap = buildLearnerCanonicalMap(learners, classes);
    const deduped = dedupeLearnersByCanonical(learners, classes, null, canonMap);
    const byCanon = new Map();
    deduped.forEach(ul => {
      for (const k of getLearnerKeySet(ul)) {
        map[k] = ul;
        const c = canonMap.get(k);
        if (c) byCanon.set(c, ul);
      }
    });
    learners.forEach(l => {
      for (const k of getLearnerKeySet(l)) {
        if (!map[k]) {
          const c = canonMap.get(k);
          map[k] = (c && byCanon.get(c)) || l;
        }
      }
    });
    return map;
  }, [learners, classes]);

  // Deduplicated dropdown lists (preferring IDs that actually have recorded scores)
  const dedupedClasses = useMemo(() => {
    const scoredClassIds = new Set(scores.map(s => String(s.classId ?? '')).filter(Boolean));
    return dedupeCatalogByName(classes, scoredClassIds);
  }, [classes, scores]);

  const dedupedSubjects = useMemo(() => {
    const scoredSubjectIds = new Set(scores.map(s => String(s.subjectId ?? '')).filter(Boolean));
    return dedupeCatalogByName(subjects, scoredSubjectIds);
  }, [subjects, scores]);

  // Academic Years dropdown options
  const academicYears = useMemo(() => {
    const set = new Set(['2026/2027', '2025/2026', '2024/2025']);
    if (schoolInfo?.currentAcademicYear) set.add(normalizeAcademicYear(schoolInfo.currentAcademicYear));
    scores.forEach(s => { if (s.academicYear) set.add(s.academicYear); });
    return Array.from(set).filter(Boolean).sort().reverse();
  }, [scores, schoolInfo?.currentAcademicYear]);

  // Filtered master score records (matching across sibling class & subject IDs)
  const filteredScores = useMemo(() => {
    const siblingClassIds = selectedClass !== 'all' ? getSiblingClassIds(classes, selectedClass) : null;
    const siblingSubjectIds = selectedSubject !== 'all' ? getSiblingSubjectIds(subjects, selectedSubject) : null;

    return scores.filter(sc => {
      if (selectedAcademicYear && !yearsMatch(sc.academicYear, selectedAcademicYear)) return false;
      if (selectedTerm && !termsMatch(sc.term, selectedTerm)) return false;
      if (siblingClassIds) {
        const learner = learnerMap[sc.learnerId] || learnerMap[String(sc.learnerId)];
        const scClassMatches = sc.classId !== undefined && sc.classId !== null && siblingClassIds.has(String(sc.classId));
        const learnerClassMatches = learner?.currentClassId !== undefined && learner?.currentClassId !== null && siblingClassIds.has(String(learner.currentClassId));
        if (!scClassMatches && !learnerClassMatches) return false;
      }
      if (siblingSubjectIds && !siblingSubjectIds.has(String(sc.subjectId))) return false;
      if (statusFilter === 'submitted' && !sc.isSubmitted) return false;
      if (statusFilter === 'draft' && sc.isSubmitted) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const learner = learnerMap[sc.learnerId] || 
                        learnerMap[String(sc.learnerId)] || 
                        learners.find(l => 
                          (l.supabaseId && l.supabaseId === sc.learnerId) || 
                          String(l.id) === String(sc.learnerId) ||
                          (l.regNumber && String(l.regNumber).trim() === String(sc.learnerId).trim()) ||
                          (l.reg_number && String(l.reg_number).trim() === String(sc.learnerId).trim())
                        );
        const learnerName = learner 
          ? (learner.fullName || learner.full_name || `${learner.firstName || ''} ${learner.lastName || ''}`.trim() || learner.name || '')
          : '';
        const reg = learner?.regNumber || learner?.reg_number || learner?.enrollmentCode || '';
        const subj = subjectMap[sc.subjectId] || '';
        const cls = classMap[sc.classId] || '';

        const match = learnerName.toLowerCase().includes(q) ||
          reg.toLowerCase().includes(q) ||
          subj.toLowerCase().includes(q) ||
          cls.toLowerCase().includes(q);

        if (!match) return false;
      }
      return true;
    });
  }, [scores, selectedAcademicYear, selectedTerm, selectedClass, selectedSubject, statusFilter, searchQuery, learnerMap, subjectMap, classMap, classes, subjects, learners]);

  const openInScoreEntry = useCallback((classIdOverride = null, subjectIdOverride = null, termOverride = null, yearOverride = null) => {
    const params = new URLSearchParams();
    const targetCls = classIdOverride ?? (selectedClass !== 'all' ? selectedClass : '');
    const targetSub = subjectIdOverride ?? (selectedSubject !== 'all' ? selectedSubject : '');
    const targetTerm = termOverride || selectedTerm;
    const targetYear = yearOverride || selectedAcademicYear;
    if (targetCls) params.set('classId', String(targetCls));
    if (targetSub) params.set('subjectId', String(targetSub));
    if (targetTerm) params.set('term', String(targetTerm));
    if (targetYear) params.set('academicYear', String(targetYear));
    navigate(`/scores?${params.toString()}`);
  }, [navigate, selectedClass, selectedSubject, selectedTerm, selectedAcademicYear]);

  const openInReportCards = useCallback((classIdOverride = null, termOverride = null, yearOverride = null) => {
    const params = new URLSearchParams();
    const targetCls = classIdOverride ?? (selectedClass !== 'all' ? selectedClass : '');
    const targetTerm = termOverride || selectedTerm;
    const targetYear = yearOverride || selectedAcademicYear;
    if (targetCls) params.set('classId', String(targetCls));
    if (targetTerm) params.set('term', String(targetTerm));
    if (targetYear) params.set('academicYear', String(targetYear));
    navigate(`/reports?${params.toString()}`);
  }, [navigate, selectedClass, selectedTerm, selectedAcademicYear]);

  // Summary Metrics
  const metrics = useMemo(() => {
    const total = filteredScores.length;
    const submitted = filteredScores.filter(s => s.isSubmitted).length;
    const draft = total - submitted;
    const avgScore = total > 0
      ? (filteredScores.reduce((sum, s) => sum + Number(s.totalScore || 0), 0) / total).toFixed(1)
      : 0;

    return { total, submitted, draft, avgScore };
  }, [filteredScores]);

  const getGradeBadge = (grade) => {
    switch (grade) {
      case 'A': case 'A+': case 'A1': return { bg: '#dcfce7', color: '#15803d', border: '#bbf7d0' };
      case 'B': case 'B2': case 'B3': return { bg: '#e0f2fe', color: '#0369a1', border: '#bae6fd' };
      case 'C': case 'C4': case 'C5': case 'C6': return { bg: '#fef9c3', color: '#a16207', border: '#fef08a' };
      case 'D': case 'D7': case 'E8': return { bg: '#ffedd5', color: '#c2410c', border: '#fed7aa' };
      case 'F': case 'F9': default: return { bg: '#fee2e2', color: '#b91c1c', border: '#fca5a5' };
    }
  };

  const exportToCSV = () => {
    if (filteredScores.length === 0) return;

    const headers = ['Learner Code', 'Learner Name', 'Class', 'Subject', 'Academic Year', 'Term', 'Class Score (50%)', 'Exam Score (50%)', 'Total Score (100%)', 'Grade', 'Remark', 'Status'];

    const rows = filteredScores.map(sc => {
      const learner = learnerMap[sc.learnerId] || 
                      learnerMap[String(sc.learnerId)] || 
                      learners.find(l => 
                        (l.supabaseId && l.supabaseId === sc.learnerId) || 
                        String(l.id) === String(sc.learnerId) ||
                        (l.regNumber && String(l.regNumber).trim() === String(sc.learnerId).trim()) ||
                        (l.reg_number && String(l.reg_number).trim() === String(sc.learnerId).trim())
                      );
      const name = learner 
        ? `"${learner.fullName || learner.full_name || `${learner.firstName || ''} ${learner.lastName || ''}`.trim() || learner.name || 'Unknown'}"` 
        : '"Unknown"';
      const code = learner?.regNumber || learner?.reg_number || learner?.enrollmentCode || sc.learnerId || '';
      const className = `"${classMap[sc.classId] || 'Unassigned'}"`;
      const subjectName = `"${subjectMap[sc.subjectId] || 'Unassigned'}"`;

      return [
        code,
        name,
        className,
        subjectName,
        sc.academicYear,
        sc.term,
        sc.classScore,
        sc.examScore,
        sc.totalScore,
        sc.grade,
        `"${sc.remark || ''}"`,
        sc.isSubmitted ? 'Submitted' : 'Draft'
      ].join(',');
    });

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `Master_Scores_Report_${selectedAcademicYear}_${selectedTerm}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const selectedClassName = selectedClass === 'all' ? 'All Classes' : (classMap[selectedClass] || 'Class');

  return (
    <Layout title="All Scores Audit">
      <style>{`
        /* Responsive Mobile Styles for Master Scores Audit */
        @media screen and (max-width: 768px) {
          .audit-top-bar {
            flex-direction: column !important;
            align-items: stretch !important;
            gap: 12px !important;
          }
          .audit-header-actions {
            display: grid !important;
            grid-template-columns: 1fr 1fr !important;
            gap: 8px !important;
            width: 100% !important;
          }
          .audit-header-actions button {
            width: 100% !important;
            justify-content: center !important;
            padding: 0.55rem 0.5rem !important;
            font-size: 0.78rem !important;
          }
          .audit-metric-grid {
            grid-template-columns: repeat(2, 1fr) !important;
            gap: 8px !important;
          }
          .audit-metric-card {
            padding: 0.75rem 0.85rem !important;
            gap: 0.65rem !important;
          }
          .audit-metric-icon {
            width: 30px !important;
            height: 30px !important;
            font-size: 0.75rem !important;
            border-radius: 7px !important;
          }
          .audit-metric-val {
            font-size: 1.25rem !important;
          }
          .audit-filter-controls {
            display: grid !important;
            grid-template-columns: 1fr 1fr !important;
            gap: 8px !important;
            width: 100% !important;
          }
          .audit-filter-controls .search-input-wrap {
            grid-column: span 2 !important;
            width: 100% !important;
          }
          .audit-filter-controls select {
            width: 100% !important;
          }
          .desktop-table-container {
            display: none !important;
          }
          .mobile-score-cards-container {
            display: flex !important;
            flex-direction: column !important;
            gap: 0.85rem !important;
          }
        }
        @media screen and (min-width: 769px) {
          .mobile-score-cards-container {
            display: none !important;
          }
        }
      `}</style>

      <div className="fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
        
        {/* Navigation Breadcrumb & Action Bar */}
        <div className="audit-top-bar" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem', color: '#71717A' }}>
            <button
              onClick={() => navigate('/')}
              style={{ background: 'none', border: 'none', color: '#09090B', cursor: 'pointer', fontWeight: 700, padding: 0, fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '6px' }}
            >
              <i className="fas fa-arrow-left"></i> Back to Dashboard
            </button>
            <span>/</span>
            <span style={{ fontWeight: 600, color: '#09090B' }}>Master Scores Audit</span>
          </div>

          <div className="audit-header-actions" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              onClick={() => openInScoreEntry()}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.82rem',
                fontWeight: 700,
                padding: '0.5rem 0.95rem',
                borderRadius: '8px',
                border: '1px solid #09090B',
                background: '#09090B',
                color: '#FFFFFF',
                cursor: 'pointer',
                transition: 'all 0.15s ease'
              }}
            >
              <i className="fas fa-pen-to-square"></i> Enter / Edit Scores
            </button>

            <button
              onClick={() => openInReportCards()}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.82rem',
                fontWeight: 700,
                padding: '0.5rem 0.95rem',
                borderRadius: '8px',
                border: '1px solid #BFDBFE',
                background: '#EFF6FF',
                color: '#1D4ED8',
                cursor: 'pointer',
                transition: 'all 0.15s ease'
              }}
            >
              <i className="fas fa-file-invoice"></i> Report Cards
            </button>

            <button
              onClick={exportToCSV}
              disabled={filteredScores.length === 0}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.82rem',
                fontWeight: 600,
                padding: '0.5rem 0.95rem',
                borderRadius: '8px',
                border: '1px solid #E4E4E7',
                background: '#FFFFFF',
                color: '#09090B',
                cursor: filteredScores.length === 0 ? 'not-allowed' : 'pointer',
                opacity: filteredScores.length === 0 ? 0.5 : 1,
                transition: 'all 0.15s ease'
              }}
            >
              <i className="fas fa-file-excel"></i> Export CSV
            </button>

            <button
              onClick={() => navigate('/score-diagnostic')}
              title="Inspect & repair local vs cloud score sync health"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.82rem',
                fontWeight: 600,
                padding: '0.5rem 0.95rem',
                borderRadius: '8px',
                border: '1px solid #E4E4E7',
                background: '#FFFFFF',
                color: '#09090B',
                cursor: 'pointer',
                transition: 'all 0.15s ease'
              }}
            >
              <i className="fas fa-stethoscope"></i> Sync Health
            </button>

            <button
              onClick={loadData}
              disabled={refreshing}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.82rem',
                fontWeight: 600,
                padding: '0.5rem 0.95rem',
                borderRadius: '8px',
                border: '1px solid #E4E4E7',
                background: '#FFFFFF',
                color: '#09090B',
                cursor: refreshing ? 'wait' : 'pointer',
                transition: 'all 0.15s ease'
              }}
            >
              <i className={`fas fa-sync-alt ${refreshing ? 'fa-spin' : ''}`}></i>
              Refresh
            </button>
          </div>
        </div>

        {/* Executive Metric Cards */}
        <div className="audit-metric-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.85rem' }}>
          <div className="card audit-metric-card" style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', padding: '0.85rem 1.15rem', background: '#FFFFFF', border: '1px solid #E4E4E7', borderRadius: '12px', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
            <div className="audit-metric-icon" style={{ width: '34px', height: '34px', borderRadius: '8px', background: '#F4F4F5', border: '1px solid #E4E4E7', color: '#09090B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.82rem', flexShrink: 0 }}>
              <i className="fas fa-list-check"></i>
            </div>
            <div>
              <div style={{ fontSize: '0.72rem', color: '#71717A', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Total Records</div>
              <div className="audit-metric-val" style={{ fontSize: '1.45rem', fontWeight: 800, color: '#09090B', marginTop: '1px', lineHeight: 1.2 }}>{metrics.total}</div>
            </div>
          </div>

          <div className="card audit-metric-card" style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', padding: '0.85rem 1.15rem', background: '#FFFFFF', border: '1px solid #E4E4E7', borderRadius: '12px', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
            <div className="audit-metric-icon" style={{ width: '34px', height: '34px', borderRadius: '8px', background: '#F4F4F5', border: '1px solid #E4E4E7', color: '#09090B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.82rem', flexShrink: 0 }}>
              <i className="fas fa-check-double"></i>
            </div>
            <div>
              <div style={{ fontSize: '0.72rem', color: '#71717A', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Submitted</div>
              <div className="audit-metric-val" style={{ fontSize: '1.45rem', fontWeight: 800, color: '#09090B', marginTop: '1px', lineHeight: 1.2 }}>{metrics.submitted}</div>
            </div>
          </div>

          <div className="card audit-metric-card" style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', padding: '0.85rem 1.15rem', background: '#FFFFFF', border: '1px solid #E4E4E7', borderRadius: '12px', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
            <div className="audit-metric-icon" style={{ width: '34px', height: '34px', borderRadius: '8px', background: '#F4F4F5', border: '1px solid #E4E4E7', color: '#09090B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.82rem', flexShrink: 0 }}>
              <i className="fas fa-pen-ruler"></i>
            </div>
            <div>
              <div style={{ fontSize: '0.72rem', color: '#71717A', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>In Draft</div>
              <div className="audit-metric-val" style={{ fontSize: '1.45rem', fontWeight: 800, color: '#09090B', marginTop: '1px', lineHeight: 1.2 }}>{metrics.draft}</div>
            </div>
          </div>

          <div className="card audit-metric-card" style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', padding: '0.85rem 1.15rem', background: '#FFFFFF', border: '1px solid #E4E4E7', borderRadius: '12px', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
            <div className="audit-metric-icon" style={{ width: '34px', height: '34px', borderRadius: '8px', background: '#F4F4F5', border: '1px solid #E4E4E7', color: '#09090B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.82rem', flexShrink: 0 }}>
              <i className="fas fa-chart-line"></i>
            </div>
            <div>
              <div style={{ fontSize: '0.72rem', color: '#71717A', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Class Avg %</div>
              <div className="audit-metric-val" style={{ fontSize: '1.45rem', fontWeight: 800, color: '#09090B', marginTop: '1px', lineHeight: 1.2 }}>{metrics.avgScore}%</div>
            </div>
          </div>
        </div>

        {/* Filter Toolbar */}
        <div className="card audit-filter-card" style={{ padding: '1.15rem' }}>
          <div className="audit-filter-controls" style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))',
            gap: '10px',
            alignItems: 'center',
            width: '100%'
          }}>
            <div className="search-input-wrap" style={{ position: 'relative', minWidth: '180px' }}>
              <i className="fas fa-search" style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#A1A1AA', fontSize: '0.85rem' }}></i>
              <input
                type="text"
                placeholder="Search learner, reg no…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="form-input"
                style={{ width: '100%', padding: '0.55rem 0.85rem 0.55rem 2.2rem', fontSize: '0.85rem' }}
              />
            </div>

            <select
              value={selectedAcademicYear}
              onChange={(e) => setSelectedAcademicYear(e.target.value)}
              className="form-input"
              style={{ width: '100%', padding: '0.55rem 0.75rem', fontSize: '0.85rem' }}
            >
              {academicYears.map(year => (
                <option key={year} value={year}>{year}</option>
              ))}
            </select>

            <select
              value={selectedTerm}
              onChange={(e) => setSelectedTerm(e.target.value)}
              className="form-input"
              style={{ width: '100%', padding: '0.55rem 0.75rem', fontSize: '0.85rem' }}
            >
              <option value="Term 1">Term 1</option>
              <option value="Term 2">Term 2</option>
              <option value="Term 3">Term 3</option>
            </select>

            <select
              value={selectedClass}
              onChange={(e) => setSelectedClass(e.target.value)}
              className="form-input"
              style={{ width: '100%', padding: '0.55rem 0.75rem', fontSize: '0.85rem' }}
            >
              <option value="all">All Classes</option>
              {dedupedClasses.map(c => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>

            <select
              value={selectedSubject}
              onChange={(e) => setSelectedSubject(e.target.value)}
              className="form-input"
              style={{ width: '100%', padding: '0.55rem 0.75rem', fontSize: '0.85rem' }}
            >
              <option value="all">All Subjects</option>
              {dedupedSubjects.map(s => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="form-input"
              style={{ width: '100%', padding: '0.55rem 0.75rem', fontSize: '0.85rem' }}
            >
              <option value="all">All Statuses</option>
              <option value="submitted">Submitted Only</option>
              <option value="draft">Draft Only</option>
            </select>
          </div>
        </div>

        {/* Master Scores Data Table (Desktop & Mobile Card View) */}
        <div className="card" style={{ padding: '1.25rem', overflow: 'hidden' }}>
          {loading ? (
            <LogoPreloader fullScreen={false} size="sm" />
          ) : filteredScores.length === 0 ? (
            <div style={{ padding: '3rem', textAlign: 'center', color: 'var(--text-muted)' }}>
              <i className="fas fa-inbox fa-3x" style={{ opacity: 0.3, marginBottom: '0.75rem' }}></i>
              <div style={{ fontSize: '1rem', fontWeight: 700 }}>No score records match your search filter criteria.</div>
              <div style={{ fontSize: '0.82rem', marginTop: '4px' }}>Try clearing filters or changing class selection.</div>
            </div>
          ) : (
            <>
              {/* Desktop Table View */}
              <div className="desktop-table-container" style={{ overflowX: 'auto' }}>
                <table className="rc-table" style={{ width: '100%', fontSize: '0.82rem' }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC' }}>
                      <th style={{ padding: '0.75rem 1rem' }}>Learner</th>
                      <th>Class</th>
                      <th>Subject</th>
                      <th>Period</th>
                      <th style={{ textAlign: 'center' }}>Class (50%)</th>
                      <th style={{ textAlign: 'center' }}>Exam (50%)</th>
                      <th style={{ textAlign: 'center' }}>Total (100%)</th>
                      <th style={{ textAlign: 'center' }}>Grade</th>
                      <th style={{ textAlign: 'center' }}>Status</th>
                      <th style={{ textAlign: 'right', paddingRight: '1rem' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredScores.map(sc => {
                      const learner = learnerMap[sc.learnerId] || 
                                      learnerMap[String(sc.learnerId)] || 
                                      learners.find(l => 
                                        (l.supabaseId && l.supabaseId === sc.learnerId) || 
                                        String(l.id) === String(sc.learnerId) ||
                                        (l.regNumber && String(l.regNumber).trim() === String(sc.learnerId).trim()) ||
                                        (l.reg_number && String(l.reg_number).trim() === String(sc.learnerId).trim())
                                      );
                      const fullName = learner 
                        ? (learner.fullName || learner.full_name || `${learner.firstName || ''} ${learner.lastName || ''}`.trim() || learner.name || 'Unknown Learner') 
                        : 'Unknown Learner';
                      const regNo = learner?.regNumber || learner?.reg_number || learner?.enrollmentCode || '—';
                      const effectiveClassId = sc.classId || learner?.currentClassId;
                      const className = classMap[effectiveClassId] || 'Unassigned';
                      const subjectName = subjectMap[sc.subjectId] || 'Unassigned';
                      const gBadge = getGradeBadge(sc.grade);

                      return (
                        <tr key={sc.id || `${sc.learnerId}_${sc.subjectId}_${sc.term}_${sc.academicYear}`} style={{ borderBottom: '1px solid #F1F5F9' }}>
                          <td style={{ padding: '0.65rem 1rem' }}>
                            <div style={{ fontWeight: 800, color: 'var(--text-main)' }}>{fullName}</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>Reg: {regNo}</div>
                          </td>
                          <td style={{ fontWeight: 600, color: '#334155' }}>{className}</td>
                          <td style={{ fontWeight: 700, color: 'var(--primary)' }}>{subjectName}</td>
                          <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{sc.academicYear} ({sc.term})</td>
                          <td style={{ textAlign: 'center', fontWeight: 600 }}>{sc.classScore ?? '—'}</td>
                          <td style={{ textAlign: 'center', fontWeight: 600 }}>{sc.examScore ?? '—'}</td>
                          <td style={{ textAlign: 'center', fontWeight: 900, color: '#0F172A', fontSize: '0.9rem' }}>
                            {sc.totalScore ?? '—'}
                          </td>
                          <td style={{ textAlign: 'center' }}>
                            <span style={{
                              padding: '2px 8px', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 800,
                              background: gBadge.bg, color: gBadge.color, border: `1px solid ${gBadge.border}`
                            }}>
                              {sc.grade}
                            </span>
                          </td>
                          <td style={{ textAlign: 'center' }}>
                            <span style={{
                              padding: '2px 8px', borderRadius: '999px', fontSize: '0.7rem', fontWeight: 800,
                              background: sc.isSubmitted ? '#DCFCE7' : '#FEF9C3',
                              color: sc.isSubmitted ? '#15803D' : '#A16207',
                              border: `1px solid ${sc.isSubmitted ? '#BBF7D0' : '#FEF08A'}`
                            }}>
                              {sc.isSubmitted ? 'Submitted' : 'Draft'}
                            </span>
                          </td>
                          <td style={{ textAlign: 'right', paddingRight: '1rem', whiteSpace: 'nowrap' }}>
                            <button
                              type="button"
                              onClick={() => openInScoreEntry(effectiveClassId, sc.subjectId, sc.term, sc.academicYear)}
                              title="Open this class & subject in Enter Scores"
                              style={{
                                padding: '3px 9px',
                                borderRadius: '6px',
                                border: '1px solid #E4E4E7',
                                background: '#FFFFFF',
                                color: '#09090B',
                                fontSize: '0.72rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                marginRight: '5px'
                              }}
                            >
                              <i className="fas fa-pen-to-square" style={{ marginRight: '4px' }}></i>Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => openInReportCards(effectiveClassId, sc.term, sc.academicYear)}
                              title="View class report cards"
                              style={{
                                padding: '3px 9px',
                                borderRadius: '6px',
                                border: '1px solid #BFDBFE',
                                background: '#EFF6FF',
                                color: '#1D4ED8',
                                fontSize: '0.72rem',
                                fontWeight: 700,
                                cursor: 'pointer'
                              }}
                            >
                              <i className="fas fa-file-invoice"></i>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Native Score Cards Container */}
              <div className="mobile-score-cards-container">
                {filteredScores.map(sc => {
                  const learner = learnerMap[sc.learnerId] || 
                                  learnerMap[String(sc.learnerId)] || 
                                  learners.find(l => 
                                    (l.supabaseId && l.supabaseId === sc.learnerId) || 
                                    String(l.id) === String(sc.learnerId) ||
                                    (l.regNumber && String(l.regNumber).trim() === String(sc.learnerId).trim()) ||
                                    (l.reg_number && String(l.reg_number).trim() === String(sc.learnerId).trim())
                                  );
                  const fullName = learner 
                    ? (learner.fullName || learner.full_name || `${learner.firstName || ''} ${learner.lastName || ''}`.trim() || learner.name || 'Unknown Learner') 
                    : 'Unknown Learner';
                  const regNo = learner?.regNumber || learner?.reg_number || learner?.enrollmentCode || '—';
                  const effectiveClassId = sc.classId || learner?.currentClassId;
                  const className = classMap[effectiveClassId] || 'Unassigned';
                  const subjectName = subjectMap[sc.subjectId] || 'Unassigned';
                  const gBadge = getGradeBadge(sc.grade);

                  return (
                    <div
                      key={sc.id || `${sc.learnerId}_${sc.subjectId}_${sc.term}_${sc.academicYear}`}
                      style={{
                        background: '#FFFFFF',
                        border: '1px solid #E2E8F0',
                        borderRadius: '14px',
                        padding: '1rem',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.65rem',
                        boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)'
                      }}
                    >
                      {/* Top Row: Name & Grade */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                        <div>
                          <div style={{ fontWeight: 800, fontSize: '0.95rem', color: '#0F172A', fontFamily: 'Outfit, sans-serif' }}>
                            {fullName}
                          </div>
                          <div style={{ fontSize: '0.72rem', color: '#64748B', fontFamily: 'monospace', marginTop: '2px' }}>
                            Reg: {regNo}
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{
                            padding: '2px 8px', borderRadius: '6px', fontSize: '0.75rem', fontWeight: 900,
                            background: gBadge.bg, color: gBadge.color, border: `1px solid ${gBadge.border}`
                          }}>
                            {sc.grade}
                          </span>
                          <span style={{
                            padding: '2px 8px', borderRadius: '999px', fontSize: '0.68rem', fontWeight: 800,
                            background: sc.isSubmitted ? '#DCFCE7' : '#FEF9C3',
                            color: sc.isSubmitted ? '#15803D' : '#A16207',
                            border: `1px solid ${sc.isSubmitted ? '#BBF7D0' : '#FEF08A'}`
                          }}>
                            {sc.isSubmitted ? 'Submitted' : 'Draft'}
                          </span>
                        </div>
                      </div>

                      {/* Middle Badges: Class & Subject */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '0.75rem' }}>
                        <span style={{ background: '#F1F5F9', color: '#334155', padding: '2px 8px', borderRadius: '6px', fontWeight: 700 }}>
                          <i className="fas fa-chalkboard" style={{ fontSize: '0.68rem', marginRight: '4px', color: '#64748B' }}></i>
                          {className}
                        </span>
                        <span style={{ background: 'rgba(30,64,175,0.08)', color: 'var(--primary)', padding: '2px 8px', borderRadius: '6px', fontWeight: 800 }}>
                          <i className="fas fa-book" style={{ fontSize: '0.68rem', marginRight: '4px' }}></i>
                          {subjectName}
                        </span>
                        <span style={{ color: '#64748B', fontSize: '0.7rem', marginLeft: 'auto' }}>
                          {sc.academicYear} ({sc.term})
                        </span>
                      </div>

                      {/* Score Breakdown Bar */}
                      <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(3, 1fr)',
                        background: '#F8FAFC',
                        borderRadius: '10px',
                        padding: '0.5rem 0.75rem',
                        border: '1px solid #E2E8F0',
                        textAlign: 'center'
                      }}>
                        <div>
                          <div style={{ fontSize: '0.65rem', color: '#64748B', textTransform: 'uppercase', fontWeight: 700 }}>Class (50%)</div>
                          <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#334155', marginTop: '1px' }}>{sc.classScore ?? '—'}</div>
                        </div>
                        <div style={{ borderLeft: '1px solid #E2E8F0', borderRight: '1px solid #E2E8F0' }}>
                          <div style={{ fontSize: '0.65rem', color: '#64748B', textTransform: 'uppercase', fontWeight: 700 }}>Exam (50%)</div>
                          <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#334155', marginTop: '1px' }}>{sc.examScore ?? '—'}</div>
                        </div>
                        <div>
                          <div style={{ fontSize: '0.65rem', color: '#2563eb', textTransform: 'uppercase', fontWeight: 800 }}>Total (100%)</div>
                          <div style={{ fontSize: '0.95rem', fontWeight: 900, color: '#09090b', marginTop: '1px' }}>{sc.totalScore ?? '—'}</div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          onClick={() => openInScoreEntry(effectiveClassId, sc.subjectId, sc.term, sc.academicYear)}
                          style={{
                            flex: 1,
                            padding: '0.42rem 0.65rem',
                            borderRadius: '8px',
                            border: '1px solid #E4E4E7',
                            background: '#FFFFFF',
                            color: '#09090B',
                            fontSize: '0.75rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                          }}
                        >
                          <i className="fas fa-pen-to-square" style={{ marginRight: '5px' }}></i>Edit in Enter Scores
                        </button>
                        <button
                          type="button"
                          onClick={() => openInReportCards(effectiveClassId, sc.term, sc.academicYear)}
                          style={{
                            flex: 1,
                            padding: '0.42rem 0.65rem',
                            borderRadius: '8px',
                            border: '1px solid #BFDBFE',
                            background: '#EFF6FF',
                            color: '#1D4ED8',
                            fontSize: '0.75rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                          }}
                        >
                          <i className="fas fa-file-invoice" style={{ marginRight: '5px' }}></i>Report Card
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>

      </div>
    </Layout>
  );
};

export default MasterScoreViewer;
