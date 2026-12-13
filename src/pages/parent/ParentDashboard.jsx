import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import db from '../../lib/db';
import { supabase } from '../../lib/supabase';
import authService from '../../services/authService';
import { downloadImageAsBlob } from '../../utils/imageUtils';
import { startParentSync } from '../../services/syncDown';
import LearnerPhoto from '../../components/common/LearnerPhoto';
import HeadteacherGuideModal from '../../components/common/HeadteacherGuideModal';
import LogoPreloader from '../../components/common/LogoPreloader';
import PlatformBroadcastBanner from '../../components/common/PlatformBroadcastBanner';
import {
  normalizeTerm,
  normalizeAcademicYear,
  resolveScoreTerm,
  resolveScoreAcademicYear,
  termsMatch,
  yearsMatch,
  buildLearnerCanonicalMap,
  scoreMatchesLearner
} from '../../utils/scoreKeyUtils';

const ParentDashboard = () => {
  const navigate = useNavigate();
  const parent = authService.getCurrentParent();
  
  // Sibling selection
  const [selectedIdx, setSelectedIdx] = useState(null);
  const [releaseModalOpen, setReleaseModalOpen] = useState(false);

  // Change password states
  const [changePwdOpen, setChangePwdOpen] = useState(false);
  const [pwdCurrent, setPwdCurrent] = useState('');
  const [pwdNew, setPwdNew] = useState('');
  const [pwdConfirm, setPwdConfirm] = useState('');
  const [pwdLoading, setPwdLoading] = useState(false);
  const [pwdError, setPwdError] = useState('');
  const [pwdSuccess, setPwdSuccess] = useState('');

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setPwdError('');
    setPwdSuccess('');
    
    if (pwdNew !== pwdConfirm) {
      setPwdError('New passwords do not match.');
      return;
    }
    if (pwdNew.length < 6) {
      setPwdError('Password must be at least 6 characters.');
      return;
    }
    if (pwdCurrent === pwdNew) {
      setPwdError('New password cannot be the same as current password.');
      return;
    }
    
    setPwdLoading(true);
    try {
      await authService.changeParentPassword(parent.phone_number, pwdCurrent, pwdNew);
      setPwdSuccess('Your password has been successfully updated!');
      setPwdCurrent('');
      setPwdNew('');
      setPwdConfirm('');
    } catch (err) {
      setPwdError(err.message || 'Failed to update password. Please check your current password.');
    } finally {
      setPwdLoading(false);
    }
  };

  const cachedSiblingsRaw = React.useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem('labour_edu_parent_siblings') || '[]');
    } catch {
      return [];
    }
  }, []);

  // Live query to fetch siblings from IndexedDB so they are automatically updated when photos cache
  const siblings = useLiveQuery(async () => {
    if (!parent?.phone_number) return [];
    
    if (cachedSiblingsRaw.length > 0) {
      const ids = cachedSiblingsRaw.map(s => s.supabaseId || s.id || s.learnerId).filter(Boolean);
      if (ids.length > 0) {
        const list = await db.learners.where('supabaseId').anyOf(ids).toArray();
        if (list.length > 0) {
          const idIndexMap = new Map(ids.map((id, index) => [String(id), index]));
          return list.sort((a, b) => {
            const idxA = idIndexMap.get(String(a.supabaseId));
            const idxB = idIndexMap.get(String(b.supabaseId));
            return (idxA ?? 0) - (idxB ?? 0);
          });
        }
      }
    }
    
    const clean = parent.phone_number.replace(/[\s\-\+\(\)]/g, '').slice(-9);
    return await db.learners
      .filter(l => {
        const c1 = l.guardianContact1 ? l.guardianContact1.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
        const c2 = l.guardianContact2 ? l.guardianContact2.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
        return c1 === clean || c2 === clean;
      })
      .toArray();
  }, [parent?.phone_number, cachedSiblingsRaw]) || [];
  
  useEffect(() => {
    const cachedSiblings = JSON.parse(localStorage.getItem('labour_edu_parent_siblings') || '[]');
    if (cachedSiblings.length > 0) {
      // Auto-heal/seed the cached sibling records back into db.learners to guarantee they exist in IndexedDB
      const seedCachedSiblings = async () => {
        try {
          for (const sibling of cachedSiblings) {
            let local = await db.learners.where('supabaseId').equals(sibling.supabaseId || sibling.id).first();
            if (!local && sibling.regNumber) {
              local = await db.learners.where('regNumber').equals(sibling.regNumber).first();
            }
            
            const remotePhotoUrl = sibling.photoUrl || sibling.photo_url;
            let photoBlobCache = local ? (local.photo instanceof Blob ? local.photo : null) : null;
            if (navigator.onLine && remotePhotoUrl) {
              if (!local || local.photoUrl !== remotePhotoUrl || !(local.photo instanceof Blob)) {
                photoBlobCache = await downloadImageAsBlob(remotePhotoUrl).catch(() => null);
              }
            }

            const entry = {
              schoolId: sibling.schoolId || sibling.school_id,
              regNumber: sibling.regNumber || sibling.reg_number,
              fullName: sibling.fullName || sibling.full_name,
              gender: sibling.gender,
              currentClassId: sibling.currentClassId || sibling.class_id || sibling.classId,
              photo: photoBlobCache,
              photoUrl: remotePhotoUrl,
              guardianName: sibling.guardianName || sibling.guardian_name,
              guardianRelation: sibling.guardianRelation || sibling.guardian_relation,
              guardianContact1: sibling.guardianContact1 || sibling.guardian_contact_1,
              guardianContact2: sibling.guardianContact2 || sibling.guardian_contact_2,
              guardianProfession: sibling.guardianProfession || sibling.guardian_profession,
              guardianLocation: sibling.guardianLocation || sibling.guardian_location,
              synced: true,
              supabaseId: sibling.supabaseId || sibling.id || sibling.learnerId,
              status: sibling.status || 'Active'
            };
            
            if (local) {
              await db.learners.update(local.id, entry);
            } else {
              // Ensure we write with the key mapped to sibling.id if it's numeric
              const numId = Number(sibling.id);
              await db.learners.put({
                ...entry,
                id: isNaN(numId) ? undefined : numId
              });
            }
          }
        } catch (err) {
          console.warn('[ParentDashboard] Failed to auto-heal sibling records in IndexedDB:', err);
        }
      };
      seedCachedSiblings();
    } else {
      // Fallback: lookup in local db if cache is cleared
      const lookupSiblings = async () => {
        if (parent?.phone_number) {
          const clean = parent.phone_number.replace(/[\s\-\+\(\)]/g, '').slice(-9);
          // Use filter() to avoid loading all learners into memory
          const matched = await db.learners
            .filter(l => {
              const c1 = l.guardianContact1 ? l.guardianContact1.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
              const c2 = l.guardianContact2 ? l.guardianContact2.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
              return c1 === clean || c2 === clean;
            })
            .toArray();
          localStorage.setItem('labour_edu_parent_siblings', JSON.stringify(matched));
        }
      };
      lookupSiblings();
    }
  }, [parent?.phone_number]);

  useEffect(() => {
    const syncSiblingSchools = async () => {
      if (!navigator.onLine || !siblings || siblings.length === 0) return;
      try {
        const uniqueSchoolIds = [...new Set(siblings.map(s => s.schoolId).filter(Boolean))];
        for (const sId of uniqueSchoolIds) {
          const { data: remoteSchool, error: schoolError } = await supabase
            .from('report_schools')
            .select('*')
            .eq('id', sId)
            .maybeSingle();

          if (remoteSchool && !schoolError) {
            const existing = await db.schools.get(sId);
            const remoteLogo = remoteSchool.logo_url;
            const isRemoteValid = remoteLogo && typeof remoteLogo === 'string' && !remoteLogo.startsWith('blob:');
            const isLocalValid = existing?.logoUrl && typeof existing.logoUrl === 'string' && !existing.logoUrl.startsWith('blob:');
            const finalLogoUrl = isRemoteValid ? remoteLogo : (isLocalValid ? existing.logoUrl : '');

            await db.schools.put({
              ...existing,
              id: sId,
              name: remoteSchool.name || existing?.name || '',
              location: remoteSchool.location || existing?.location || '',
              district: remoteSchool.district || existing?.district || '',
              region: remoteSchool.region || existing?.region || '',
              circuit: remoteSchool.circuit || existing?.circuit || '',
              motto: remoteSchool.motto || existing?.motto || '',
              logoUrl: finalLogoUrl,
              currentAcademicYear: remoteSchool.current_academic_year || existing?.currentAcademicYear || '',
              currentTerm: remoteSchool.current_term || existing?.currentTerm || 'Term 1',
              vacationDate: remoteSchool.vacation_date || existing?.vacationDate || '',
              nextTermBegins: remoteSchool.next_term_begins || existing?.nextTermBegins || '',
              phone: remoteSchool.phone || existing?.phone || '',
              email: remoteSchool.email || existing?.email || ''
            });
          }
        }
      } catch (err) {
        console.warn('Failed to pre-sync sibling schools:', err);
      }
    };
    syncSiblingSchools();
  }, [siblings]);

  const activeSibling = selectedIdx !== null ? siblings[selectedIdx] : null;
  const schoolId = activeSibling?.schoolId;

  // School metadata query
  const schoolInfo = useLiveQuery(
    () => schoolId ? db.schools.get(schoolId) : null,
    [schoolId]
  );

  // Retrieve all schools to display names in sibling cards
  const allSchools = useLiveQuery(() => db.schools.toArray(), []);

  const getSchoolName = (schoolId) => {
    return allSchools?.find(s => s.id === schoolId || String(s.id) === String(schoolId))?.name || 'Labour Basic School';
  };

  const getSchoolLogo = (schoolId) => {
    return allSchools?.find(s => s.id === schoolId || String(s.id) === String(schoolId))?.logoUrl || '';
  };

  // Retrieve current academic classes scoped to active school
  const classes = useLiveQuery(
    () => schoolId ? db.classes.where('schoolId').equals(schoolId).toArray() : [],
    [schoolId]
  );
  
  // Reactive query for local announcements
  const announcements = useLiveQuery(
    () => schoolId ? db.announcements.where('schoolId').equals(schoolId).reverse().sortBy('created_at') : [],
    [schoolId]
  );

  // Sibling stats / academic reports (matches across duplicate learner UUIDs & falls back to latest released term if current term is unreleased)
  const siblingSummary = useLiveQuery(async () => {
    if (!activeSibling) return null;
    const year = normalizeAcademicYear(schoolInfo?.currentAcademicYear) || '2025/2026';
    const term = normalizeTerm(schoolInfo?.currentTerm) || 'Term 1';

    const [allSummaries, schoolLearners] = await Promise.all([
      db.reportSummaries.toArray(),
      schoolId ? db.learners.filter(l => String(l.schoolId || l.school_id || '') === String(schoolId)).toArray() : Promise.resolve([activeSibling])
    ]);
    const canonMap = buildLearnerCanonicalMap(schoolLearners, classes || []);

    const learnerSums = allSummaries.filter(s => scoreMatchesLearner(s, activeSibling, canonMap));
    if (learnerSums.length === 0) return null;

    const currentMatched = learnerSums.filter(s =>
      yearsMatch(resolveScoreAcademicYear(s.academicYear, year), year) &&
      termsMatch(resolveScoreTerm(s.term, term), term)
    );

    const releasedCurrent = currentMatched.find(m => m.isReleased || m.is_released);
    if (releasedCurrent) return releasedCurrent;

    // If school moved to a new term that isn't released yet, show the most recent released report summary
    const allReleased = learnerSums
      .filter(m => m.isReleased || m.is_released)
      .sort((a, b) => {
        const ya = normalizeAcademicYear(a.academicYear);
        const yb = normalizeAcademicYear(b.academicYear);
        if (ya !== yb) return yb.localeCompare(ya);
        return String(b.term || '').localeCompare(String(a.term || ''));
      });
    if (allReleased.length > 0) return allReleased[0];

    return currentMatched[0] || null;
  }, [activeSibling, schoolInfo, schoolId, classes]);

  // Sibling's average grade reactively from db.scores (aligned to the exact released siblingSummary term/year & canonical learner IDs)
  const gradeAverage = useLiveQuery(async () => {
    if (!activeSibling || !siblingSummary || !(siblingSummary.isReleased || siblingSummary.is_released)) {
      return null;
    }
    const fallbackYear = normalizeAcademicYear(schoolInfo?.currentAcademicYear) || '2025/2026';
    const fallbackTerm = normalizeTerm(schoolInfo?.currentTerm) || 'Term 1';
    const targetYear = resolveScoreAcademicYear(siblingSummary.academicYear, fallbackYear);
    const targetTerm = resolveScoreTerm(siblingSummary.term, fallbackTerm);

    const [allScores, schoolLearners] = await Promise.all([
      schoolId
        ? db.scores.filter(s => String(s.schoolId || s.school_id || '') === String(schoolId)).toArray()
        : db.scores.toArray(),
      schoolId
        ? db.learners.filter(l => String(l.schoolId || l.school_id || '') === String(schoolId)).toArray()
        : Promise.resolve([activeSibling])
    ]);
    const canonMap = buildLearnerCanonicalMap(schoolLearners, classes || []);

    const targetScores = allScores.filter(s => {
      if (!scoreMatchesLearner(s, activeSibling, canonMap)) return false;
      if (!yearsMatch(resolveScoreAcademicYear(s.academicYear, fallbackYear), targetYear)) return false;
      if (!termsMatch(resolveScoreTerm(s.term, fallbackTerm), targetTerm)) return false;
      return true;
    });

    if (!targetScores || targetScores.length === 0) {
      return siblingSummary.classAverage !== undefined && siblingSummary.classAverage !== null
        ? Number(siblingSummary.classAverage).toFixed(1)
        : null;
    }

    const validScores = targetScores.filter(s => s.totalScore !== undefined && s.totalScore !== null && !isNaN(Number(s.totalScore)) && String(s.totalScore) !== '');
    if (validScores.length === 0) {
      return siblingSummary.classAverage !== undefined && siblingSummary.classAverage !== null
        ? Number(siblingSummary.classAverage).toFixed(1)
        : null;
    }

    const sum = validScores.reduce((acc, s) => acc + Number(s.totalScore), 0);
    return (sum / validScores.length).toFixed(1);
  }, [activeSibling, schoolInfo, siblingSummary, schoolId, classes]);

  // Smart Background Pull Sync (Parent Portal)
  useEffect(() => {
    return startParentSync({ parent, schoolId, activeSibling, siblings });
  }, [schoolId, activeSibling?.id, parent?.phone_number]);

  const isReportReleased = Boolean(siblingSummary && (siblingSummary.isReleased || siblingSummary.is_released));

  const attendanceRate = React.useMemo(() => {
    if (!siblingSummary?.attendanceTotal || siblingSummary.attendanceTotal <= 0) return '—';
    const present = Number(siblingSummary.attendancePresent || 0);
    const total = Number(siblingSummary.attendanceTotal || 0);
    return `${Math.round((present / total) * 100)}%`;
  }, [siblingSummary]);

  const handleLogout = () => {
    authService.clearParentSession();
    localStorage.removeItem('labour_edu_parent_siblings');
    navigate('/parent/login');
  };

  const getClassName = (classId) => {
    return classes?.find(c => c.id === classId || String(c.id) === String(classId))?.name || 'Grade';
  };

  const formatDate = (isoStr) => {
    if (!isoStr) return '';
    const date = new Date(isoStr);
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  };

  const formatTime = (isoStr) => {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  };

  const parentName = siblings[0]?.guardianName || (parent?.phone_number ? `Parent (${parent.phone_number})` : 'Parent');

  // â”€â”€ Communication Center State â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const [notifOpen, setNotifOpen]   = useState(false);
  const [chatOpen, setChatOpen]     = useState(false);
  const [chatInput, setChatInput]   = useState('');
  const [sendingMsg, setSendingMsg] = useState(false);
  const chatBottomRef               = useRef(null);
  const notifPanelRef               = useRef(null);
  const prevMsgCountRef             = useRef(0);
  const [newReplyNotif, setNewReplyNotif] = useState(null);
  // Guard Set to prevent race conditions between syncComms and real-time listener
  const processingMsgIds            = useRef(new Set());
  const processingNotifIds          = useRef(new Set());

  // Live Dexie queries â€” messages
  const localMessages = useLiveQuery(
    () => {
      if (!schoolId || !parent?.phone_number) return Promise.resolve([]);
      const clean = (p) => (p || '').replace(/[\s\-\+\(\)]/g, '').slice(-9);
      return db.messages
        .where('schoolId').equals(schoolId)
        .filter(m => clean(m.parentPhone) === clean(parent.phone_number))
        .sortBy('created_at');
    },
    [schoolId, parent?.phone_number]
  );

  // Live Dexie queries â€” notifications
  const localNotifications = useLiveQuery(
    () => {
      if (!schoolId || !parent?.phone_number) return Promise.resolve([]);
      const clean = (p) => (p || '').replace(/[\s\-\+\(\)]/g, '').slice(-9);
      return db.notifications
        .where('schoolId').equals(schoolId)
        .filter(n => {
          if (!n.parentPhone) return true; // broadcast to all
          return clean(n.parentPhone) === clean(parent.phone_number);
        })
        .reverse().sortBy('created_at');
    },
    [schoolId, parent?.phone_number]
  );

  const unreadChatCount = localMessages?.filter(m => m.senderRole === 'head_teacher' && !m.isRead).length || 0;

  const mergedNotifications = React.useMemo(() => {
    const list = [];
    
    // Add real notifications
    if (localNotifications) {
      localNotifications.forEach(n => {
        list.push({
          id: `notif-${n.id}`,
          type: 'notif',
          rawId: n.id,
          title: n.title,
          content: n.content,
          parentPhone: n.parentPhone,
          isRead: !!n.isRead,
          created_at: n.created_at
        });
      });
    }
    
    // Add unread head teacher messages
    if (localMessages) {
      localMessages.filter(m => m.senderRole === 'head_teacher' && !m.isRead).forEach(m => {
        list.push({
          id: `msg-${m.id}`,
          type: 'msg',
          rawId: m.id,
          title: 'New Message from Head Teacher',
          content: m.content,
          isRead: false,
          created_at: m.created_at
        });
      });
    }
    
    // Sort all by created_at desc
    return list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }, [localNotifications, localMessages]);

  const unreadNotifCount = mergedNotifications.filter(n => !n.isRead).length;

  // Watch localMessages to trigger in-chat notifications
  useEffect(() => {
    if (!localMessages) return;
    if (localMessages.length > prevMsgCountRef.current) {
      const lastMsg = localMessages[localMessages.length - 1];
      if (chatOpen && lastMsg && lastMsg.senderRole === 'head_teacher') {
        setNewReplyNotif(lastMsg);
        const t = setTimeout(() => {
          setNewReplyNotif(null);
        }, 4000);
        return () => clearTimeout(t);
      }
    }
    prevMsgCountRef.current = localMessages.length;
  }, [localMessages, chatOpen]);

  // Clear toast banner when chat drawer closes
  useEffect(() => {
    if (!chatOpen) {
      setNewReplyNotif(null);
    }
  }, [chatOpen]);

  // Mark head teacher messages as read when chat is open
  useEffect(() => {
    const markAsRead = async () => {
      if (chatOpen && localMessages && localMessages.length > 0) {
        const unreadMsgs = localMessages.filter(m => m.senderRole === 'head_teacher' && !m.isRead);
        if (unreadMsgs.length > 0) {
          for (const msg of unreadMsgs) {
            await db.messages.update(msg.id, { isRead: true });
            if (navigator.onLine && msg.supabaseId) {
              try {
                await supabase
                  .from('report_messages')
                  .update({ is_read: true })
                  .eq('id', msg.supabaseId);
              } catch (e) {
                console.warn('Failed to mark read in Supabase:', e);
              }
            }
          }
        }
      }
    };
    markAsRead();
  }, [chatOpen, localMessages]);

  // Auto-scroll chat to bottom
  useEffect(() => {
    if (chatOpen && chatBottomRef.current) {
      chatBottomRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [localMessages, chatOpen]);

  // Close notification panel on outside click
  useEffect(() => {
    const handler = (e) => {
      if (notifPanelRef.current && !notifPanelRef.current.contains(e.target)) {
        setNotifOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Sync messages & notifications from Supabase
  // NOTE: chatOpen intentionally excluded from deps â€” we only sync once on mount,
  // then rely on real-time channels. Including chatOpen caused re-runs that
  // duplicated messages already written by the real-time listener.
  useEffect(() => {
    if (!schoolId || !parent?.phone_number) return;

    const syncComms = async () => {
      if (!navigator.onLine) return;
      try {
        // 1. Pull notifications
        const { data: remoteNotifs } = await supabase
          .rpc('get_notifications_by_guardian_contact', {
            p_contact: parent.phone_number,
            p_school_id: schoolId
          });
        if (remoteNotifs) {
          for (const n of remoteNotifs) {
            // Skip if real-time listener is already writing this record
            if (processingNotifIds.current.has(n.id)) continue;
            const existing = await db.notifications
              .filter(x => x.supabaseId === n.id).first();
            if (!existing) {
              await db.notifications.add({
                schoolId: n.school_id,
                parentPhone: n.parent_phone || null,
                title: n.title,
                content: n.content,
                created_at: n.created_at,
                isRead: false,
                supabaseId: n.id
              });
            }
          }
        }

        // 2. Pull messages
        const { data: remoteMsgs } = await supabase
          .rpc('get_messages_by_guardian_contact', {
            p_contact: parent.phone_number,
            p_school_id: schoolId
          });
        if (remoteMsgs) {
          for (const m of remoteMsgs) {
            // Skip if real-time listener is already writing this record
            if (processingMsgIds.current.has(m.id)) continue;
            const existing = await db.messages
              .filter(x => x.supabaseId === m.id).first();
            if (!existing) {
              // Resolve race condition: Check if there's an unsynced local optimistic copy
              const clean = (p) => (p || '').replace(/[\s\-\+\(\)]/g, '').slice(-9);
              const cleanPhoneVal = clean(m.parent_phone);
              const localMatch = await db.messages
                .filter(x => 
                  !x.supabaseId && 
                  x.senderRole === m.sender_role && 
                  clean(x.parentPhone) === cleanPhoneVal && 
                  x.content === m.content
                )
                .first();

              if (localMatch) {
                await db.messages.update(localMatch.id, {
                  supabaseId: m.id,
                  synced: true,
                  created_at: m.created_at
                });
              } else {
                await db.messages.add({
                  schoolId: m.school_id,
                  parentPhone: m.parent_phone,
                  senderRole: m.sender_role,
                  content: m.content,
                  created_at: m.created_at,
                  isRead: m.is_read,
                  supabaseId: m.id,
                  synced: true
                });
              }
            }
          }
        }

        // 3. Upload any locally-queued offline parent messages
        const unsynced = await db.messages
          .filter(m => !m.synced && m.senderRole === 'parent').toArray();
        for (const m of unsynced) {
          const { data, error } = await supabase
            .rpc('send_parent_message', {
              p_contact: m.parentPhone,
              p_school_id: m.schoolId,
              p_content: m.content
            });
          if (!error && data) {
            await db.messages.update(m.id, { synced: true, supabaseId: data });
          }
        }
      } catch (err) {
        console.warn('[ParentDashboard] Comms sync error:', err);
      }
    };

    syncComms();

    // 4. Real-time channels for incoming replies
    const messagesChannel = supabase
      .channel('parent-messages-realtime')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'report_messages', filter: `school_id=eq.${schoolId}` },
        async (payload) => {
          const record = payload.new;
          const clean = (p) => (p || '').replace(/[\s\-\+\(\)]/g, '').slice(-9);
          if (clean(record.parent_phone) === clean(parent.phone_number)) {
            // Mark in-flight so syncComms skips this record if it runs concurrently
            processingMsgIds.current.add(record.id);
            try {
              const existing = await db.messages.filter(x => x.supabaseId === record.id).first();
              if (!existing) {
                // Resolve race condition: Check if there's an unsynced local optimistic copy
                const cleanPhoneVal = clean(record.parent_phone);
                const localMatch = await db.messages
                  .filter(x => 
                    !x.supabaseId && 
                    x.senderRole === record.sender_role && 
                    clean(x.parentPhone) === cleanPhoneVal && 
                    x.content === record.content
                  )
                  .first();

                if (localMatch) {
                  await db.messages.update(localMatch.id, {
                    supabaseId: record.id,
                    synced: true,
                    created_at: record.created_at
                  });
                } else {
                  await db.messages.add({
                    schoolId: record.school_id,
                    parentPhone: record.parent_phone,
                    senderRole: record.sender_role,
                    content: record.content,
                    created_at: record.created_at,
                    isRead: record.is_read,
                    supabaseId: record.id,
                    synced: true
                  });
                }
              }
            } finally {
              // Keep the ID in the set permanently so syncComms never re-inserts
              // (the set is small â€” only grows within this session)
            }
          }
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'report_messages', filter: `school_id=eq.${schoolId}` },
        async (payload) => {
          const record = payload.new;
          const clean = (p) => (p || '').replace(/[\s\-\+\(\)]/g, '').slice(-9);
          if (clean(record.parent_phone) === clean(parent.phone_number)) {
            const existing = await db.messages.filter(x => x.supabaseId === record.id).first();
            if (existing) {
              await db.messages.update(existing.id, { isRead: record.is_read });
            }
          }
        }
      )
      .subscribe();

    const notificationsChannel = supabase
      .channel('parent-notifications-realtime')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'report_notifications', filter: `school_id=eq.${schoolId}` },
        async (payload) => {
          const record = payload.new;
          const clean = (p) => (p || '').replace(/[\s\-\+\(\)]/g, '').slice(-9);
          if (!record.parent_phone || clean(record.parent_phone) === clean(parent.phone_number)) {
            processingNotifIds.current.add(record.id);
            const existing = await db.notifications.filter(x => x.supabaseId === record.id).first();
            if (!existing) {
              await db.notifications.add({
                schoolId: record.school_id,
                parentPhone: record.parent_phone || null,
                title: record.title,
                content: record.content,
                created_at: record.created_at,
                isRead: false,
                supabaseId: record.id
              });
            }
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(messagesChannel);
      supabase.removeChannel(notificationsChannel);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schoolId, parent?.phone_number]);

  const handleSendMessage = async () => {
    const text = chatInput.trim();
    if (!text || !schoolId || !parent?.phone_number) return;
    setSendingMsg(true);
    const now = new Date().toISOString();
    const localId = await db.messages.add({
      schoolId,
      parentPhone: parent.phone_number,
      senderRole: 'parent',
      content: text,
      created_at: now,
      isRead: false,
      synced: false
    });
    setChatInput('');
    if (navigator.onLine) {
      try {
        const { data, error } = await supabase
          .rpc('send_parent_message', {
            p_contact: parent.phone_number,
            p_school_id: schoolId,
            p_content: text
          });
        if (!error && data) {
          await db.messages.update(localId, { synced: true, supabaseId: data });
        }
      } catch (e) { console.warn('send msg err', e); }
    }
    setSendingMsg(false);
  };

  const handleMarkAllNotifsRead = async () => {
    const unread = localNotifications?.filter(n => !n.isRead) || [];
    for (const n of unread) {
      await db.notifications.update(n.id, { isRead: true });
    }

    // Also mark unread messages as read in local Dexie + remote Supabase
    if (localMessages) {
      const unreadMsgs = localMessages.filter(m => m.senderRole === 'head_teacher' && !m.isRead);
      for (const msg of unreadMsgs) {
        await db.messages.update(msg.id, { isRead: true });
        if (navigator.onLine && msg.supabaseId) {
          try {
            await supabase
              .from('report_messages')
              .update({ is_read: true })
              .eq('id', msg.supabaseId);
          } catch (e) {
            console.warn('Failed to mark read in Supabase:', e);
          }
        }
      }
    }
  };

  return (
    <div className="parent-dashboard-container">
      <style>{`
        .parent-dashboard-container {
          min-height: 100vh;
          background: #f8fafc;
          font-family: 'Outfit', 'Inter', system-ui, sans-serif;
          color: #0f172a;
          padding-bottom: 4rem;
        }

        .dashboard-header {
          background: #0f172a;
          color: #fff;
          padding: 1.15rem 1.5rem;
          position: sticky;
          top: 0;
          z-index: 100;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
          box-shadow: 0 4px 20px rgba(0, 0, 0, 0.08);
        }

        .header-content {
          max-width: 1360px;
          margin: 0 auto;
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 1.5rem;
        }

        .welcome-title {
          display: flex;
          flex-direction: column;
          gap: 0.15rem;
        }

        .welcome-title h2 {
          font-size: 1.25rem;
          font-weight: 800;
          margin: 0;
          background: linear-gradient(135deg, #fff 50%, #cbd5e1 100%);
          -webkit-background-clip: text;
          -webkit-text-fill-color: transparent;
          letter-spacing: -0.01em;
        }

        .welcome-title p {
          color: #94a3b8;
          font-size: 0.8rem;
          margin: 0;
          display: flex;
          align-items: center;
          gap: 8px;
          font-weight: 500;
        }

        .header-school-logo {
          width: 20px;
          height: 20px;
          border-radius: 6px;
          object-fit: cover;
          border: 1px solid rgba(255, 255, 255, 0.15);
          background: #fff;
          display: inline-block;
        }

        .btn-logout {
          background: rgba(255, 255, 255, 0.08);
          border: 1px solid rgba(255, 255, 255, 0.12);
          color: #fff;
          padding: 0.5rem 1rem;
          border-radius: 12px;
          font-size: 0.82rem;
          font-weight: 600;
          cursor: pointer;
          transition: all 0.2s;
          display: flex;
          align-items: center;
          gap: 6px;
          white-space: nowrap;
        }

        .btn-logout:hover {
          background: rgba(239, 68, 68, 0.2);
          border-color: rgba(239, 68, 68, 0.3);
          color: #fca5a5;
        }

        /* â”€â”€ Header Right Actions â”€â”€ */
        .header-right-actions {
          display: flex;
          align-items: center;
          gap: 0.65rem;
          position: relative;
        }

        /* â”€â”€ Notification Bell â”€â”€ */
        .btn-notif-bell {
          position: relative;
          background: rgba(255,255,255,0.08);
          border: 1px solid rgba(255,255,255,0.12);
          color: #fff;
          width: 38px;
          height: 38px;
          border-radius: 12px;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          transition: all 0.2s;
          font-size: 0.95rem;
          flex-shrink: 0;
        }
        .btn-notif-bell:hover {
          background: rgba(13,148,136,0.2);
          border-color: rgba(13,148,136,0.4);
          color: #2dd4bf;
        }
        .btn-notif-bell.has-unread {
          border-color: rgba(239,68,68,0.5);
          color: #fca5a5;
          animation: bell-glow 2s infinite;
        }
        @keyframes bell-glow {
          0%,100% { box-shadow: 0 0 0 0 rgba(239,68,68,0); }
          50%      { box-shadow: 0 0 0 6px rgba(239,68,68,0.15); }
        }
        .notif-badge {
          position: absolute;
          top: -5px;
          right: -5px;
          background: #ef4444;
          color: #fff;
          font-size: 0.55rem;
          font-weight: 800;
          min-width: 16px;
          height: 16px;
          border-radius: 99px;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 0 3px;
          border: 2px solid #0f172a;
          animation: pulse-badge 1.8s infinite;
        }
        @keyframes pulse-badge {
          0%,100% { transform: scale(1); }
          50%      { transform: scale(1.2); }
        }

        /* â”€â”€ Notification Dropdown â”€â”€ */
        .notif-dropdown {
          position: absolute;
          top: calc(100% + 10px);
          right: 0;
          width: 360px;
          max-width: calc(100vw - 2rem);
          background: rgba(10,18,36,0.98);
          backdrop-filter: blur(24px);
          -webkit-backdrop-filter: blur(24px);
          border: 1px solid rgba(255,255,255,0.1);
          border-radius: 20px;
          box-shadow: 0 28px 70px rgba(0,0,0,0.5);
          z-index: 200;
          overflow: hidden;
          animation: dropIn 0.22s cubic-bezier(0.16,1,0.3,1);
        }
        @keyframes dropIn {
          from { opacity:0; transform:translateY(-8px) scale(0.97); }
          to   { opacity:1; transform:translateY(0) scale(1); }
        }
        .notif-drop-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 1rem 1.25rem 0.75rem;
          border-bottom: 1px solid rgba(255,255,255,0.07);
        }
        .notif-drop-title {
          font-size: 0.88rem;
          font-weight: 800;
          color: #fff;
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .notif-drop-title i { color: #2563eb; }
        .btn-mark-read {
          font-size: 0.7rem;
          color: #71717a;
          background: none;
          border: none;
          cursor: pointer;
          font-family: inherit;
          font-weight: 600;
          transition: color 0.2s;
          padding: 0;
        }
        .btn-mark-read:hover { color: #2563eb; }
        .notif-list {
          max-height: 380px;
          overflow-y: auto;
          padding: 0.35rem 0;
        }
        .notif-list::-webkit-scrollbar { width: 3px; }
        .notif-list::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.08); border-radius: 3px; }
        .notif-item {
          padding: 0.8rem 1.25rem;
          border-bottom: 1px solid rgba(255,255,255,0.04);
          cursor: pointer;
          transition: background 0.15s;
          display: flex;
          gap: 12px;
          align-items: flex-start;
        }
        .notif-item:last-child { border-bottom: none; }
        .notif-item:hover { background: rgba(255,255,255,0.03); }
        .notif-item.unread { background: rgba(37,99,235,0.08); }
        .notif-type-icon {
          width: 34px;
          height: 34px;
          border-radius: 10px;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 0.82rem;
          flex-shrink: 0;
          margin-top: 1px;
        }
        .notif-icon-broadcast { background: rgba(37,99,235,0.15); color: #2563eb; }
        .notif-icon-direct    { background: rgba(37,99,235,0.15);  color: #2563eb; }
        .notif-text-block { flex: 1; min-width: 0; }
        .notif-item-title {
          font-size: 0.82rem;
          font-weight: 700;
          color: #f1f5f9;
          margin-bottom: 2px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .notif-item-body {
          font-size: 0.75rem;
          color: #71717a;
          line-height: 1.45;
          word-wrap: break-word;
          white-space: pre-wrap;
        }
        .notif-item-time {
          font-size: 0.65rem;
          color: #A1A1AA;
          margin-top: 4px;
          font-weight: 600;
        }
        .notif-unread-dot {
          width: 7px;
          height: 7px;
          background: #2563eb;
          border-radius: 50%;
          flex-shrink: 0;
          margin-top: 6px;
        }
        .notif-empty {
          padding: 2.5rem 1.25rem;
          text-align: center;
          color: #334155;
        }
        .notif-empty i { font-size: 2rem; display: block; margin-bottom: 0.5rem; }
        .notif-empty p { font-size: 0.82rem; margin: 0; }

        /* â”€â”€ Chat Overlay & Drawer â”€â”€ */
        .chat-overlay {
          position: fixed;
          inset: 0;
          background: rgba(0,0,0,0.55);
          backdrop-filter: blur(4px);
          -webkit-backdrop-filter: blur(4px);
          z-index: 300;
          animation: fadeInOv 0.25s ease;
        }
        @keyframes fadeInOv {
          from { opacity: 0; }
          to   { opacity: 1; }
        }
        .chat-drawer {
          position: fixed;
          top: 0; right: 0; bottom: 0;
          width: 420px;
          max-width: 100vw;
          background: linear-gradient(180deg, #0c1628 0%, #080f1d 100%);
          border-left: 1px solid rgba(255,255,255,0.08);
          display: flex;
          flex-direction: column;
          z-index: 301;
          animation: drawerSlideIn 0.3s cubic-bezier(0.16,1,0.3,1);
          box-shadow: -24px 0 60px rgba(0,0,0,0.5);
        }
        @keyframes drawerSlideIn {
          from { transform: translateX(100%); }
          to   { transform: translateX(0); }
        }
        .chat-drawer-header {
          padding: 1.2rem 1.5rem;
          border-bottom: 1px solid rgba(255,255,255,0.07);
          display: flex;
          align-items: center;
          gap: 12px;
          flex-shrink: 0;
          background: rgba(255,255,255,0.02);
        }
        .chat-drawer-avatar {
          width: 44px;
          height: 44px;
          border-radius: 13px;
          background: rgba(13,148,136,0.15);
          border: 1px solid rgba(13,148,136,0.3);
          color: #2dd4bf;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 1.1rem;
          flex-shrink: 0;
        }
        .chat-drawer-info { flex: 1; min-width: 0; }
        .chat-drawer-name {
          font-size: 0.95rem;
          font-weight: 800;
          color: #fff;
          margin: 0;
          letter-spacing: -0.01em;
        }
        .chat-drawer-sub {
          font-size: 0.72rem;
          color: #475569;
          margin: 2px 0 0;
          font-weight: 500;
        }
        .btn-close-drawer {
          background: rgba(255,255,255,0.05);
          border: 1px solid rgba(255,255,255,0.09);
          color: #64748b;
          width: 34px;
          height: 34px;
          border-radius: 10px;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          transition: all 0.2s;
          font-size: 0.85rem;
          flex-shrink: 0;
        }
        .btn-close-drawer:hover {
          background: rgba(239,68,68,0.15);
          border-color: rgba(239,68,68,0.3);
          color: #fca5a5;
        }

        /* Chat message area */
        .chat-messages-area {
          flex: 1;
          overflow-y: auto;
          padding: 1.25rem 1.5rem;
          display: flex;
          flex-direction: column;
          gap: 0.8rem;
        }
        .chat-messages-area::-webkit-scrollbar { width: 4px; }
        .chat-messages-area::-webkit-scrollbar-track { background: transparent; }
        .chat-messages-area::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.08); border-radius: 4px; }
        .chat-empty {
          flex: 1;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 0.85rem;
          color: #1e293b;
          text-align: center;
          padding: 2rem;
        }
        .chat-empty i { font-size: 2.8rem; }
        .chat-empty p { font-size: 0.85rem; line-height: 1.55; margin: 0; color: #334155; }

        /* Message bubbles */
        .msg-row {
          display: flex;
          flex-direction: column;
          max-width: 82%;
        }
        .msg-row.from-parent { align-self: flex-end; align-items: flex-end; }
        .msg-row.from-school  { align-self: flex-start; align-items: flex-start; }
        .msg-bubble {
          padding: 0.72rem 1rem;
          border-radius: 18px;
          font-size: 0.88rem;
          line-height: 1.5;
          word-break: break-word;
        }
        .msg-row.from-parent .msg-bubble {
          background: #2563eb;
          color: #fff;
          border-bottom-right-radius: 5px;
          box-shadow: 0 4px 18px rgba(37,99,235,0.32);
        }
        .msg-row.from-school .msg-bubble {
          background: #09090b;
          color: #e2e8f0;
          border-bottom-left-radius: 5px;
          border: 1px solid rgba(255,255,255,0.07);
        }
        .msg-meta {
          font-size: 0.64rem;
          color: #71717a;
          margin-top: 3px;
          display: flex;
          align-items: center;
          gap: 5px;
        }
        .msg-pending { color: #F59E0B; }

        /* Chat input */
        .chat-input-area {
          padding: 1rem 1.5rem 1.35rem;
          border-top: 1px solid rgba(255,255,255,0.06);
          flex-shrink: 0;
        }
        .chat-input-row {
          display: flex;
          gap: 0.65rem;
          align-items: flex-end;
        }
        .chat-textarea {
          flex: 1;
          background: rgba(255,255,255,0.05);
          border: 1px solid rgba(255,255,255,0.09);
          border-radius: 14px;
          padding: 0.75rem 1rem;
          color: #f1f5f9;
          font-family: inherit;
          font-size: 0.88rem;
          resize: none;
          outline: none;
          min-height: 46px;
          max-height: 120px;
          transition: border-color 0.2s;
          line-height: 1.45;
        }
        .chat-textarea::placeholder { color: #71717a; }
        .chat-textarea:focus { border-color: #2563eb; }
        .btn-send-msg {
          background: #2563eb;
          border: none;
          color: #fff;
          width: 44px;
          height: 44px;
          border-radius: 13px;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          font-size: 0.9rem;
          transition: all 0.22s;
          box-shadow: 0 4px 16px rgba(37,99,235,0.32);
          flex-shrink: 0;
        }
        .btn-send-msg:hover:not(:disabled) {
          background: #1d4ed8;
          transform: scale(1.06);
          box-shadow: 0 6px 22px rgba(37,99,235,0.48);
        }
        .btn-send-msg:disabled { opacity: 0.45; cursor: not-allowed; }

        .chat-toast-banner {
          background: #2563eb;
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          border-bottom: 1px solid rgba(255, 255, 255, 0.15);
          padding: 0.65rem 1rem;
          display: flex;
          align-items: center;
          gap: 10px;
          cursor: pointer;
          animation: toastSlideDown 0.3s cubic-bezier(0.16, 1, 0.3, 1);
          z-index: 10;
          flex-shrink: 0;
        }
        @keyframes toastSlideDown {
          from { transform: translateY(-100%); opacity: 0; }
          to   { transform: translateY(0); opacity: 1; }
        }
        .chat-toast-icon {
          width: 32px;
          height: 32px;
          border-radius: 8px;
          background: rgba(255, 255, 255, 0.18);
          color: #fff;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 0.85rem;
          flex-shrink: 0;
        }
        .chat-toast-text {
          flex: 1;
          min-width: 0;
          text-align: left;
        }
        .chat-toast-title {
          font-size: 0.78rem;
          font-weight: 800;
          color: #fff;
        }
        .chat-toast-body {
          font-size: 0.72rem;
          color: rgba(255, 255, 255, 0.85);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          margin-top: 1px;
        }
        .btn-close-toast {
          background: transparent;
          border: none;
          color: rgba(255, 255, 255, 0.7);
          cursor: pointer;
          font-size: 0.75rem;
          padding: 4px;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: color 0.2s;
        }
        .btn-close-toast:hover {
          color: #fff;
        }

        .dashboard-body {
          max-width: 1360px;
          margin: 2rem auto 0;
          padding: 0 1.5rem;
          display: grid;
          grid-template-columns: 1fr;
          gap: 2rem;
        }

        @media (min-width: 992px) {
          .dashboard-body {
            grid-template-columns: 360px 1fr;
            grid-template-rows: auto 1fr;
            gap: 2.25rem;
            margin-top: 2.5rem;
          }
          .left-column {
            grid-column: 1;
            grid-row: 1;
          }
          .right-column {
            grid-column: 2;
            grid-row: 1 / span 2;
          }
          .contact-card {
            grid-column: 1;
            grid-row: 2;
            align-self: start;
          }
          .selector-landing-container {
            margin-top: 2.5rem !important;
          }
        }

        @media (min-width: 1200px) {
          .dashboard-body {
            grid-template-columns: 400px 1fr;
            grid-template-rows: auto 1fr;
            gap: 2.5rem;
            margin-top: 3rem;
          }
          .left-column {
            grid-column: 1;
            grid-row: 1;
          }
          .right-column {
            grid-column: 2;
            grid-row: 1 / span 2;
          }
          .contact-card {
            grid-column: 1;
            grid-row: 2;
            align-self: start;
          }
          .selector-landing-container {
            margin-top: 3rem !important;
          }
        }

        /* Learner Selection Landing Styles */
        .selector-landing-container {
          max-width: 1360px;
          margin: 2rem auto 0;
          padding: 0 1.5rem;
          position: relative;
          z-index: 10;
        }

        .selector-landing-card {
          background: transparent;
          border-radius: 0;
          padding: 1.5rem 0;
          box-shadow: none;
          border: none;
          text-align: center;
        }

        .landing-title {
          font-size: 2.15rem;
          font-weight: 900;
          color: #09090b;
          margin: 0 0 0.5rem;
          letter-spacing: -0.03em;
        }

        .landing-subtitle {
          font-size: 0.95rem;
          color: #475569;
          max-width: 540px;
          margin: 0 auto 3rem;
          line-height: 1.65;
          font-weight: 500;
        }

        .sibling-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
          gap: 2.5rem;
          justify-content: center;
          margin-top: 1rem;
        }
        
        @media (min-width: 992px) {
          .sibling-grid {
            grid-template-columns: repeat(auto-fit, minmax(280px, 320px));
          }
        }

        .sibling-card {
          background: linear-gradient(145deg, #1e293b 0%, #0f172a 100%);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 24px;
          padding: 1.75rem 1.5rem;
          cursor: pointer;
          transition: all 0.4s cubic-bezier(0.16, 1, 0.3, 1);
          display: flex;
          flex-direction: column;
          text-align: left;
          position: relative;
          box-shadow: 0 12px 30px -10px rgba(15, 23, 42, 0.25);
          overflow: hidden;
        }

        .sibling-card::before {
          content: '';
          position: absolute;
          top: 0;
          right: 0;
          width: 120px;
          height: 120px;
          border-radius: 50%;
          background: radial-gradient(circle, rgba(255, 255, 255, 0.03) 0%, transparent 70%);
          transform: translate(30%, -30%);
          transition: all 0.4s ease;
          pointer-events: none;
          z-index: 1;
        }

        .sibling-card.card-female:hover {
          transform: translateY(-8px) scale(1.02);
          border-color: rgba(236, 72, 153, 0.5);
          box-shadow: 0 20px 40px -10px rgba(236, 72, 153, 0.3), 0 0 20px rgba(236, 72, 153, 0.15);
        }

        .sibling-card.card-male:hover {
          transform: translateY(-8px) scale(1.02);
          border-color: rgba(59, 130, 246, 0.5);
          box-shadow: 0 20px 40px -10px rgba(59, 130, 246, 0.3), 0 0 20px rgba(59, 130, 246, 0.15);
        }

        .sibling-card:hover {
          transform: translateY(-8px) scale(1.02);
          border-color: rgba(13, 148, 136, 0.5);
          box-shadow: 0 20px 40px -10px rgba(13, 148, 136, 0.3), 0 0 20px rgba(13, 148, 136, 0.15);
        }

        .sib-card-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 1rem;
          position: relative;
          z-index: 2;
        }

        .sib-avatar-wrapper {
          position: relative;
          z-index: 2;
        }

        .sib-avatar {
          width: 64px;
          height: 64px;
          border-radius: 18px;
          object-fit: cover;
          border: 3px solid rgba(255, 255, 255, 0.1);
          box-shadow: 0 8px 16px rgba(0, 0, 0, 0.25);
          transition: all 0.4s cubic-bezier(0.16, 1, 0.3, 1);
        }

        .sibling-card:hover .sib-avatar {
          border-color: rgba(255, 255, 255, 0.3);
          transform: scale(1.08) rotate(2deg);
          box-shadow: 0 10px 22px rgba(0, 0, 0, 0.35);
        }

        .sib-avatar-ph {
          width: 64px;
          height: 64px;
          border-radius: 18px;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 1.75rem;
          border: 3px solid rgba(255, 255, 255, 0.1);
          box-shadow: 0 8px 16px rgba(0, 0, 0, 0.25);
          transition: all 0.4s cubic-bezier(0.16, 1, 0.3, 1);
        }

        .sibling-card:hover .sib-avatar-ph {
          border-color: rgba(255, 255, 255, 0.3);
          transform: scale(1.08) rotate(2deg);
          box-shadow: 0 10px 22px rgba(0, 0, 0, 0.35);
        }

        .sib-badge {
          background: rgba(255, 255, 255, 0.08);
          color: #cbd5e1;
          font-size: 0.62rem;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.06em;
          padding: 0.3rem 0.65rem;
          border-radius: 99px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          transition: all 0.3s ease;
        }

        .sibling-card.card-female:hover .sib-badge {
          background: rgba(236, 72, 153, 0.15);
          color: #f472b6;
          border-color: rgba(236, 72, 153, 0.3);
        }

        .sibling-card.card-male:hover .sib-badge {
          background: rgba(59, 130, 246, 0.15);
          color: #60a5fa;
          border-color: rgba(59, 130, 246, 0.3);
        }

        .sib-card-body {
          flex: 1;
          margin-bottom: 1.25rem;
          position: relative;
          z-index: 2;
        }

        .sib-fullname {
          font-size: 1.25rem;
          font-weight: 800;
          color: #ffffff;
          margin: 0.5rem 0 1rem;
          letter-spacing: -0.02em;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .sib-meta-row {
          display: flex;
          justify-content: space-between;
          align-items: center;
          font-size: 0.8rem;
          background: rgba(255, 255, 255, 0.03);
          border: 1px solid rgba(255, 255, 255, 0.04);
          padding: 0.55rem 0.85rem;
          border-radius: 12px;
          margin-bottom: 0.5rem;
          transition: all 0.3s ease;
        }

        .sibling-card:hover .sib-meta-row {
          background: rgba(255, 255, 255, 0.05);
          border-color: rgba(255, 255, 255, 0.08);
        }

        .sib-meta-lbl {
          color: #94a3b8;
          font-weight: 600;
        }

        .sib-meta-val {
          color: #f1f5f9;
          font-weight: 700;
        }

        .sib-school-info {
          display: flex;
          align-items: center;
          gap: 10px;
          font-size: 0.8rem;
          color: #cbd5e1;
          font-weight: 600;
          margin-top: 1.15rem;
          background: rgba(255, 255, 255, 0.04);
          padding: 0.55rem 0.85rem;
          border-radius: 12px;
          border: 1px solid rgba(255, 255, 255, 0.05);
          transition: all 0.3s ease;
        }

        .sibling-card:hover .sib-school-info {
          background: rgba(255, 255, 255, 0.08);
          border-color: rgba(255, 255, 255, 0.12);
          color: #fff;
        }

        .sib-school-logo {
          width: 22px;
          height: 22px;
          border-radius: 6px;
          object-fit: cover;
          border: 1px solid rgba(255, 255, 255, 0.15);
          background: #fff;
          box-shadow: 0 2px 6px rgba(0,0,0,0.15);
        }

        .sib-school-logo-ph {
          width: 22px;
          height: 22px;
          border-radius: 6px;
          background: rgba(255, 255, 255, 0.08);
          color: #cbd5e1;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 0.72rem;
          border: 1px solid rgba(255, 255, 255, 0.12);
        }

        .sib-card-footer {
          margin-top: auto;
          position: relative;
          z-index: 2;
        }

        .btn-sib-enter {
          width: 100%;
          background: rgba(255, 255, 255, 0.05);
          color: #cbd5e1;
          border: 1px solid rgba(255, 255, 255, 0.08);
          padding: 0.75rem;
          border-radius: 14px;
          font-size: 0.85rem;
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          transition: all 0.35s cubic-bezier(0.16, 1, 0.3, 1);
        }

        .sibling-card.card-female:hover .btn-sib-enter {
          background: linear-gradient(135deg, #ec4899 0%, #be185d 100%);
          color: #fff;
          border-color: transparent;
          box-shadow: 0 8px 20px rgba(236, 72, 153, 0.3);
        }

        .sibling-card.card-male:hover .btn-sib-enter {
          background: linear-gradient(135deg, #3b82f6 0%, #1d4ed8 100%);
          color: #fff;
          border-color: transparent;
          box-shadow: 0 8px 20px rgba(59, 130, 246, 0.3);
        }

        .btn-sib-enter i {
          transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1);
        }

        .sibling-card:hover .btn-sib-enter i {
          transform: translateX(6px);
        }

        /* Dashboard navigation switch back button */
        .btn-back-selection {
          background: rgba(255, 255, 255, 0.08);
          border: 1px solid rgba(255, 255, 255, 0.12);
          color: #fff;
          padding: 0.5rem 1rem;
          border-radius: 12px;
          font-size: 0.85rem;
          font-weight: 600;
          cursor: pointer;
          transition: all 0.2s;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          margin-bottom: 1.25rem;
        }

        .btn-back-selection:hover {
          background: rgba(13, 148, 136, 0.2);
          border-color: rgba(13, 148, 136, 0.3);
          color: #2dd4bf;
        }

        /* Sub-grid system in right column */
        .dashboard-sub-grid {
          display: grid;
          grid-template-columns: 1fr;
          gap: 2rem;
          margin-top: 1.5rem;
        }

        @media (min-width: 1200px) {
          .dashboard-sub-grid {
            grid-template-columns: 1fr 1.25fr;
            gap: 2.25rem;
            align-items: start;
          }
          
          .portals-sub-column .section-title {
            margin-top: 0;
          }
        }


        /* Sibling selector row */
        .sibling-selector-card {
          background: #fff;
          border-radius: 20px;
          padding: 1.25rem;
          box-shadow: 0 4px 20px rgba(15, 23, 42, 0.03);
          border: 1px solid #e2e8f0;
          margin-bottom: 1.5rem;
        }

        .selector-title {
          font-size: 0.75rem;
          font-weight: 700;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          margin-bottom: 0.75rem;
        }

        .sibling-pills {
          display: flex;
          gap: 0.5rem;
          overflow-x: auto;
          padding-bottom: 0.25rem;
        }

        .sibling-pill {
          flex: 0 0 auto;
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 0.6rem 1.1rem;
          border-radius: 12px;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          color: #475569;
          font-weight: 700;
          font-size: 0.85rem;
          cursor: pointer;
          transition: all 0.2s;
        }

        .sibling-pill:hover {
          background: #e2e8f0;
        }

        .sibling-pill.active {
          background: #09090b;
          border-color: #09090b;
          color: #fff;
          box-shadow: 0 4px 12px rgba(9, 9, 11, 0.25);
        }

        /* Virtual Student ID Card */
        .id-card {
          background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
          border-radius: 24px;
          padding: 1.75rem;
          color: #fff;
          position: relative;
          overflow: hidden;
          box-shadow: 0 20px 40px rgba(15, 23, 42, 0.15);
          border: 1px solid rgba(255, 255, 255, 0.08);
          margin-bottom: 1.5rem;
        }

        .id-card::before {
          content: '';
          position: absolute;
          width: 250px;
          height: 250px;
          border-radius: 50%;
          background: radial-gradient(circle, rgba(13, 148, 136, 0.15) 0%, transparent 70%);
          top: -100px;
          right: -80px;
          pointer-events: none;
        }

        .id-card::after {
          content: '';
          position: absolute;
          width: 150px;
          height: 150px;
          border-radius: 50%;
          background: radial-gradient(circle, rgba(59, 130, 246, 0.1) 0%, transparent 70%);
          bottom: -50px;
          left: -40px;
          pointer-events: none;
        }

        .id-header {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          border-bottom: 1px solid rgba(255, 255, 255, 0.1);
          padding-bottom: 1rem;
          margin-bottom: 1.25rem;
        }

        .school-badge-info h3 {
          font-size: 0.95rem;
          font-weight: 800;
          letter-spacing: -0.01em;
          margin: 0 0 0.15rem;
          text-transform: uppercase;
          background: linear-gradient(135deg, #fff 60%, #cbd5e1 100%);
          -webkit-background-clip: text;
          -webkit-text-fill-color: transparent;
        }

        .school-badge-info span {
          font-size: 0.68rem;
          color: #94a3b8;
          text-transform: uppercase;
          letter-spacing: 0.05em;
        }

        .id-chip {
          background: rgba(13, 148, 136, 0.2);
          border: 1px solid rgba(13, 148, 136, 0.3);
          color: #2dd4bf;
          font-size: 0.65rem;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          padding: 0.25rem 0.6rem;
          border-radius: 6px;
        }

        .id-body {
          display: flex;
          gap: 1.25rem;
          align-items: center;
        }

        .id-photo-frame {
          width: 90px;
          height: 90px;
          border-radius: 18px;
          border: 2px solid rgba(255, 255, 255, 0.15);
          object-fit: cover;
          box-shadow: 0 8px 16px rgba(0, 0, 0, 0.2);
          background: rgba(255, 255, 255, 0.05);
        }

        .id-photo-placeholder {
          width: 90px;
          height: 90px;
          border-radius: 18px;
          border: 2px solid rgba(255, 255, 255, 0.15);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 2.2rem;
          box-shadow: 0 8px 16px rgba(0, 0, 0, 0.2);
        }

        .id-details {
          flex: 1;
          min-width: 0;
        }

        .id-name {
          font-size: 1.2rem;
          font-weight: 800;
          margin: 0 0 0.35rem;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .id-row {
          display: flex;
          flex-direction: column;
          gap: 2px;
          margin-bottom: 0.5rem;
        }

        .id-lbl {
          font-size: 0.62rem;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          font-weight: 700;
        }

        .id-val {
          font-size: 0.85rem;
          color: #e2e8f0;
          font-weight: 600;
        }

        .id-footer {
          margin-top: 1rem;
          padding-top: 0.85rem;
          border-top: 1px solid rgba(255, 255, 255, 0.06);
          display: flex;
          justify-content: space-between;
          font-size: 0.72rem;
          color: #94a3b8;
        }

        /* Section Header Titles */
        .section-title {
          font-size: 0.78rem;
          font-weight: 800;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          margin: 0.75rem 0 0.25rem;
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .section-title::after {
          content: '';
          flex: 1;
          height: 1px;
          background: #e2e8f0;
        }

        /* Metrics grid */
        .metrics-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
          gap: 1.25rem;
          margin-bottom: 0.5rem;
        }

        .metric-card {
          background: #fff;
          border-radius: 20px;
          padding: 1.5rem;
          box-shadow: 0 4px 20px rgba(15, 23, 42, 0.02);
          border: 1px solid #e2e8f0;
          display: flex;
          align-items: center;
          gap: 1.25rem;
          transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.2s;
        }

        .metric-card:hover {
          transform: translateY(-3px);
          box-shadow: 0 10px 25px rgba(15, 23, 42, 0.05);
        }

        .metric-icon {
          width: 50px;
          height: 50px;
          border-radius: 14px;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 1.35rem;
          flex-shrink: 0;
        }

        .metric-grade .metric-icon {
          background: rgba(37, 99, 235, 0.1);
          color: #2563eb;
        }

        .metric-balance .metric-icon {
          background: rgba(239, 68, 68, 0.08);
          color: #ef4444;
        }

        .metric-attendance .metric-icon {
          background: rgba(59, 130, 246, 0.1);
          color: #3b82f6;
        }

        .metric-details {
          display: flex;
          flex-direction: column;
          min-width: 0;
        }

        .metric-lbl {
          font-size: 0.72rem;
          font-weight: 700;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.03em;
        }

        .metric-val {
          font-size: 1.4rem;
          font-weight: 900;
          color: #0f172a;
          margin: 0.15rem 0;
          letter-spacing: -0.02em;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .metric-sub {
          font-size: 0.72rem;
          color: #94a3b8;
          font-weight: 600;
        }

        /* Quick actions grid */
        .quick-actions-grid {
          display: flex;
          flex-direction: column;
          gap: 1rem;
        }

        @media (min-width: 992px) {
          .quick-actions-grid {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 1.25rem;
          }
        }

        .qa-grid-btn {
          background: #fff;
          border-radius: 24px;
          padding: 1.75rem;
          border: 1px solid #e2e8f0;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          text-align: left;
          gap: 1.5rem;
          transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
          box-shadow: 0 4px 20px rgba(15, 23, 42, 0.02);
          width: 100%;
          font-family: inherit;
        }

        .qa-btn-report {
          background: #FAFAFA;
          border-color: #E4E4E7;
        }

        .qa-btn-report:hover {
          transform: translateY(-4px);
          background: #2563eb;
          border-color: #2563eb;
          box-shadow: 0 12px 30px rgba(37, 99, 235, 0.2);
        }

        .qa-btn-fees {
          background: #FAFAFA;
          border-color: #E4E4E7;
        }

        .qa-btn-fees:hover {
          transform: translateY(-4px);
          background: #09090b;
          border-color: #09090b;
          box-shadow: 0 12px 30px rgba(9, 9, 11, 0.2);
        }

        .qa-btn-main {
          display: flex;
          align-items: flex-start;
          gap: 1.1rem;
        }

        .qa-btn-icon {
          width: 46px;
          height: 46px;
          border-radius: 12px;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 1.3rem;
          flex-shrink: 0;
          transition: all 0.2s;
        }

        .qa-btn-report .qa-btn-icon {
          background: rgba(37, 99, 235, 0.1);
          color: #2563eb;
        }

        .qa-btn-report:hover .qa-btn-icon {
          background: rgba(255, 255, 255, 0.2);
          color: #fff;
        }

        .qa-btn-fees .qa-btn-icon {
          background: rgba(9, 9, 11, 0.08);
          color: #09090b;
        }

        .qa-btn-fees:hover .qa-btn-icon {
          background: rgba(255, 255, 255, 0.2);
          color: #fff;
        }

        .qa-btn-chat {
          background: #FAFAFA;
          border-color: #E4E4E7;
        }

        .qa-btn-chat:hover {
          transform: translateY(-4px);
          background: #2563eb;
          border-color: #2563eb;
          box-shadow: 0 12px 30px rgba(37, 99, 235, 0.2);
        }

        .qa-btn-chat .qa-btn-icon {
          background: rgba(37, 99, 235, 0.1);
          color: #2563eb;
        }

        .qa-btn-chat:hover .qa-btn-icon {
          background: rgba(255, 255, 255, 0.2);
          color: #fff;
        }

        .qa-btn-chat .qa-btn-action-indicator {
          color: #2563eb;
        }

        .qa-btn-lupdate {
          background: #FAFAFA;
          border-color: #E4E4E7;
        }

        .qa-btn-lupdate:hover {
          transform: translateY(-4px);
          background: #09090b;
          border-color: #09090b;
          box-shadow: 0 12px 30px rgba(9, 9, 11, 0.2);
        }

        .qa-btn-lupdate .qa-btn-icon {
          background: rgba(9, 9, 11, 0.08);
          color: #09090b;
        }

        .qa-btn-lupdate:hover .qa-btn-icon {
          background: rgba(255, 255, 255, 0.2);
          color: #fff;
        }

        .qa-btn-lupdate .qa-btn-action-indicator {
          color: #09090b;
        }

        .qa-btn-text {
          flex: 1;
        }

        .qa-btn-title {
          font-weight: 850;
          font-size: 1.05rem;
          color: #09090b;
          transition: color 0.2s;
        }

        .qa-grid-btn:hover .qa-btn-title {
          color: #fff;
        }

        .qa-btn-desc {
          font-size: 0.8rem;
          color: #71717a;
          line-height: 1.45;
          margin-top: 0.35rem;
          font-weight: 500;
          transition: color 0.2s;
        }

        .qa-grid-btn:hover .qa-btn-desc {
          color: rgba(255, 255, 255, 0.85);
        }

        .qa-btn-action-indicator {
          align-self: flex-end;
          font-size: 0.72rem;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          display: flex;
          align-items: center;
          gap: 6px;
          transition: all 0.2s;
        }

        .qa-btn-report .qa-btn-action-indicator {
          color: #2563eb;
        }

        .qa-btn-fees .qa-btn-action-indicator {
          color: #3b82f6;
        }

        .qa-grid-btn:hover .qa-btn-action-indicator {
          color: #fff;
          transform: translateX(4px);
        }

        /* Principal Card */
        .contact-card {
          background: #fff;
          border-radius: 20px;
          padding: 1.25rem;
          box-shadow: 0 4px 20px rgba(15, 23, 42, 0.03);
          border: 1px solid #e2e8f0;
        }

        .contact-header {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 1rem;
          padding-bottom: 0.75rem;
          border-bottom: 1px solid #f1f5f9;
        }

        .contact-avatar {
          width: 38px;
          height: 38px;
          border-radius: 10px;
          background: rgba(37, 99, 235, 0.1);
          color: #2563eb;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 1rem;
        }

        .contact-title {
          font-size: 0.85rem;
          font-weight: 700;
          color: #09090b;
        }

        .contact-detail-row {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 0.6rem;
          font-size: 0.8rem;
          color: #71717a;
        }

        .contact-detail-row i {
          color: #2563eb;
          width: 18px;
          text-align: center;
          font-size: 0.85rem;
        }

        /* Announcement feed */
        .feed-panel {
          background: #fff;
          border-radius: 20px;
          padding: 2rem;
          box-shadow: 0 4px 20px rgba(15, 23, 42, 0.03);
          border: 1px solid #E4E4E7;
          height: fit-content;
        }

        .feed-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 1.5rem;
          border-bottom: 2.5px solid #FAFAFA;
          padding-bottom: 0.85rem;
        }

        .feed-title {
          font-size: 1.25rem;
          font-weight: 800;
          color: #09090b;
          display: flex;
          align-items: center;
          gap: 10px;
        }

        .feed-title i {
          color: #2563eb;
        }

        .feed-status-badge {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 0.25rem 0.6rem;
          border-radius: 6px;
          font-size: 0.7rem;
          font-weight: 700;
        }

        .feed-status-online {
          background: #ECFDF5;
          color: #10B981;
        }

        .feed-status-offline {
          background: #FFFBEB;
          color: #F59E0B;
        }

        .feed-items {
          display: flex;
          flex-direction: column;
          gap: 1.5rem;
        }

        .announcement-item {
          padding-left: 1.25rem;
          position: relative;
          animation: slideUp 0.4s ease;
        }

        .announcement-item::before {
          content: '';
          position: absolute;
          left: 0;
          top: 4px;
          bottom: 4px;
          width: 3px;
          background: #2563eb;
          border-radius: 4px;
        }

        .announcement-date {
          font-size: 0.72rem;
          font-weight: 700;
          color: #A1A1AA;
          margin-bottom: 0.35rem;
          text-transform: uppercase;
          letter-spacing: 0.05em;
        }

        .announcement-headline {
          font-size: 0.98rem;
          font-weight: 800;
          color: #09090b;
          margin: 0 0 0.5rem;
        }

        .announcement-body {
          font-size: 0.88rem;
          color: #18181b;
          line-height: 1.5;
          margin: 0;
          white-space: pre-wrap;
        }

        .empty-feed {
          text-align: center;
          padding: 3rem 1.5rem;
          color: #A1A1AA;
        }

        .empty-feed i {
          font-size: 2.5rem;
          color: #E4E4E7;
          margin-bottom: 1rem;
        }

        .empty-feed p {
          font-size: 0.9rem;
          margin: 0;
        }

        /* Term Countdown widget */
        .countdown-widget {
          background: #09090b;
          border-radius: 20px;
          padding: 1.25rem;
          color: #fff;
          margin-bottom: 1.5rem;
          display: flex;
          align-items: center;
          justify-content: space-between;
          box-shadow: 0 8px 20px rgba(9, 9, 11, 0.15);
        }

        .countdown-info h4 {
          font-size: 0.8rem;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          opacity: 0.8;
          margin: 0 0 0.15rem;
        }

        .countdown-info span {
          font-size: 1.05rem;
          font-weight: 800;
        }

        .countdown-badge {
          background: rgba(255, 255, 255, 0.2);
          backdrop-filter: blur(4px);
          padding: 0.35rem 0.75rem;
          border-radius: 10px;
          font-size: 0.78rem;
          font-weight: 700;
          border: 1px solid rgba(255, 255, 255, 0.1);
        }

        /* â”€â”€ Glassmorphic Modal & Change Password Styling â”€â”€ */
        .modal-overlay {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.6);
          backdrop-filter: blur(8px);
          -webkit-backdrop-filter: blur(8px);
          z-index: 400;
          animation: fadeInOv 0.25s ease;
        }

        .settings-modal {
          position: fixed;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          width: 440px;
          max-width: 90vw;
          background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
          border: 1px solid rgba(255, 255, 255, 0.1);
          border-radius: 24px;
          box-shadow: 0 24px 60px rgba(0, 0, 0, 0.4);
          z-index: 401;
          overflow: hidden;
          animation: dropIn 0.3s cubic-bezier(0.16, 1, 0.3, 1);
        }

        .modal-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 1.25rem 1.5rem;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.02);
        }

        .modal-header h3 {
          font-size: 1.05rem;
          font-weight: 800;
          color: #fff;
          margin: 0;
          display: flex;
          align-items: center;
          gap: 10px;
        }

        .modal-header h3 i {
          color: #2dd4bf;
        }

        .btn-close-modal {
          background: rgba(255, 255, 255, 0.05);
          border: 1px solid rgba(255, 255, 255, 0.09);
          color: #94a3b8;
          width: 32px;
          height: 32px;
          border-radius: 10px;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          transition: all 0.2s;
          font-size: 0.8rem;
        }

        .btn-close-modal:hover:not(:disabled) {
          background: rgba(239, 68, 68, 0.15);
          border-color: rgba(239, 68, 68, 0.3);
          color: #fca5a5;
        }

        .modal-body-content {
          padding: 1.5rem;
        }

        .pwd-error-banner {
          background: rgba(239, 68, 68, 0.1);
          border: 1px solid rgba(239, 68, 68, 0.2);
          color: #fca5a5;
          padding: 0.75rem 1rem;
          border-radius: 12px;
          font-size: 0.8rem;
          margin-bottom: 1.25rem;
          display: flex;
          align-items: center;
          gap: 8px;
          animation: shake 0.4s ease;
        }

        .pwd-success-banner {
          background: rgba(16, 185, 129, 0.1);
          border: 1px solid rgba(16, 185, 129, 0.25);
          color: #a7f3d0;
          padding: 0.75rem 1rem;
          border-radius: 12px;
          font-size: 0.8rem;
          margin-bottom: 1.25rem;
          display: flex;
          align-items: center;
          gap: 8px;
          animation: fadeIn 0.4s ease;
        }

        .modal-form-group {
          margin-bottom: 1.25rem;
        }

        .modal-form-label {
          display: block;
          font-size: 0.72rem;
          font-weight: 600;
          color: #94a3b8;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          margin-bottom: 0.5rem;
        }

        .modal-input-wrapper {
          position: relative;
        }

        .modal-input-icon {
          position: absolute;
          left: 14px;
          top: 50%;
          transform: translateY(-50%);
          color: #475569;
          font-size: 0.95rem;
          transition: color 0.2s;
        }

        .modal-input {
          width: 100%;
          padding: 0.8rem 1rem 0.8rem 2.5rem;
          background: rgba(15, 23, 42, 0.6);
          border: 1.5px solid rgba(255, 255, 255, 0.08);
          border-radius: 12px;
          color: #fff;
          font-size: 0.9rem;
          font-family: inherit;
          outline: none;
          transition: all 0.2s;
        }

        .modal-input:focus {
          border-color: #2563eb;
          box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
          background: rgba(15, 23, 42, 0.8);
        }

        .modal-input:focus + .modal-input-icon {
          color: #2563eb;
        }

        .btn-modal-submit {
          width: 100%;
          padding: 0.85rem;
          background: #09090b;
          border: none;
          border-radius: 12px;
          color: #fff;
          font-size: 0.9rem;
          font-weight: 700;
          font-family: inherit;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          transition: all 0.2s;
          box-shadow: 0 4px 15px rgba(9, 9, 11, 0.25);
          margin-top: 1.5rem;
        }

        .btn-modal-submit:hover:not(:disabled) {
          background: #18181b;
          opacity: 0.95;
          transform: translateY(-1px);
          box-shadow: 0 6px 20px rgba(9, 9, 11, 0.35);
        }

        .btn-modal-submit:disabled {
          opacity: 0.65;
          cursor: not-allowed;
        }

        .btn-logout.btn-change-password:hover {
          background: rgba(13, 148, 136, 0.2);
          border-color: rgba(13, 148, 136, 0.3);
          color: #2dd4bf;
        }

        /* â”€â”€ Responsive Header Layout on Mobile Screens â”€â”€ */
        @media (max-width: 768px) {
          .dashboard-header {
            padding: 0.85rem 1.25rem;
          }
          .header-content {
            gap: 1rem;
          }
          .welcome-title h2 {
            font-size: 1.15rem;
            letter-spacing: -0.015em;
          }
          .welcome-title p {
            font-size: 0.75rem;
            gap: 6px;
          }
          .header-school-logo {
            width: 18px;
            height: 18px;
          }
        }

        @media (max-width: 600px) {
          .header-right-actions {
            gap: 0.5rem;
          }
          .header-right-actions .btn-logout {
            width: 38px;
            height: 38px;
            padding: 0;
            justify-content: center;
            border-radius: 12px;
          }
          .header-right-actions .btn-logout span {
            display: none;
          }
          .header-right-actions .btn-logout i {
            font-size: 0.95rem;
            margin: 0;
          }
        }

        @media (max-width: 400px) {
          .welcome-title h2 {
            font-size: 1.05rem;
          }
          .welcome-title p {
            font-size: 0.72rem;
          }
        }

        /* ── Empty Siblings State ── */
        .empty-siblings-state {
          background: #fff;
          border: 1.5px dashed #cbd5e1;
          border-radius: 20px;
          padding: 3rem 1.5rem;
          text-align: center;
          max-width: 480px;
          margin: 1.5rem auto;
        }

        .empty-siblings-icon {
          width: 60px;
          height: 60px;
          border-radius: 16px;
          background: rgba(100, 116, 139, 0.1);
          color: #64748b;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 1.5rem;
          margin: 0 auto 1rem;
        }

        .empty-siblings-title {
          font-size: 1.1rem;
          font-weight: 800;
          color: #0f172a;
          margin: 0 0 0.5rem;
        }

        .empty-siblings-desc {
          font-size: 0.82rem;
          color: #64748b;
          line-height: 1.5;
          margin: 0;
        }

        /* ── Mobile Screen Optimization for All Learners & Dashboard ── */
        @media (max-width: 768px) {
          .selector-landing-container {
            margin: 1rem auto 0 !important;
            padding: 0 1rem 3rem !important;
          }

          .selector-landing-card {
            padding: 0.5rem 0 !important;
          }

          .landing-title {
            font-size: 1.45rem !important;
            margin-bottom: 0.35rem !important;
            letter-spacing: -0.02em !important;
          }

          .landing-subtitle {
            font-size: 0.82rem !important;
            margin-bottom: 1.25rem !important;
            line-height: 1.5 !important;
            color: #64748b !important;
            padding: 0 0.5rem !important;
          }

          .sibling-grid {
            display: flex !important;
            flex-direction: column !important;
            gap: 0.85rem !important;
            margin-top: 0.5rem !important;
          }

          .sibling-card {
            padding: 1.15rem 1rem !important;
            border-radius: 18px !important;
            box-shadow: 0 4px 16px rgba(15, 23, 42, 0.12) !important;
            transition: transform 0.2s, box-shadow 0.2s !important;
          }

          .sibling-card:active {
            transform: scale(0.98) !important;
          }

          .sib-card-header {
            margin-bottom: 0.75rem !important;
          }

          .sib-avatar {
            width: 54px !important;
            height: 54px !important;
            border-radius: 14px !important;
          }

          .sib-avatar-ph {
            width: 54px !important;
            height: 54px !important;
            border-radius: 14px !important;
            font-size: 1.4rem !important;
          }

          .sib-badge {
            font-size: 0.6rem !important;
            padding: 0.25rem 0.55rem !important;
          }

          .sib-fullname {
            font-size: 1.15rem !important;
            margin: 0.25rem 0 0.65rem !important;
          }

          .sib-meta-row {
            padding: 0.45rem 0.75rem !important;
            font-size: 0.75rem !important;
            border-radius: 10px !important;
            margin-bottom: 0.35rem !important;
          }

          .sib-school-info {
            margin-top: 0.75rem !important;
            padding: 0.45rem 0.75rem !important;
            font-size: 0.75rem !important;
            border-radius: 10px !important;
          }

          .btn-sib-enter {
            padding: 0.7rem 1rem !important;
            font-size: 0.82rem !important;
            border-radius: 12px !important;
          }

          /* Active child dashboard on mobile */
          .dashboard-body {
            margin: 1rem auto 0 !important;
            padding: 0 1rem 3rem !important;
            gap: 1.25rem !important;
          }

          .btn-back-selection {
            width: 100% !important;
            justify-content: center !important;
            padding: 0.65rem 1rem !important;
            font-size: 0.82rem !important;
            border-radius: 12px !important;
            margin-bottom: 0.75rem !important;
          }

          .sibling-selector-card {
            padding: 0.85rem !important;
            border-radius: 16px !important;
            margin-bottom: 1rem !important;
          }

          .sibling-pills {
            display: flex !important;
            gap: 8px !important;
            overflow-x: auto !important;
            white-space: nowrap !important;
            -webkit-overflow-scrolling: touch !important;
            scrollbar-width: none !important;
            padding-bottom: 4px !important;
          }

          .sibling-pills::-webkit-scrollbar {
            display: none !important;
          }

          .sibling-pill {
            flex-shrink: 0 !important;
            padding: 0.45rem 0.85rem !important;
            font-size: 0.78rem !important;
          }

          .id-card {
            padding: 1.25rem 1rem !important;
            border-radius: 18px !important;
            margin-bottom: 1rem !important;
          }

          .id-body {
            flex-direction: column !important;
            align-items: center !important;
            text-align: center !important;
            gap: 1rem !important;
          }

          .id-meta-grid {
            grid-template-columns: 1fr 1fr !important;
            gap: 0.75rem !important;
            text-align: left !important;
          }

          .metrics-grid {
            grid-template-columns: 1fr !important;
            gap: 0.75rem !important;
          }

          .metric-card {
            padding: 1.15rem 1rem !important;
            border-radius: 16px !important;
            gap: 1rem !important;
          }

          .metric-val {
            font-size: 1.25rem !important;
          }

          .quick-actions-grid {
            gap: 0.75rem !important;
          }

          .qa-grid-btn {
            padding: 1.15rem 1rem !important;
            border-radius: 18px !important;
          }

          .qa-btn-title {
            font-size: 0.95rem !important;
          }

          .qa-btn-desc {
            font-size: 0.75rem !important;
          }

          .contact-card {
            border-radius: 18px !important;
            padding: 1rem !important;
          }
        }
      `}</style>

      {/* â”€â”€ Change Password Modal â”€â”€ */}
      {changePwdOpen && (
        <>
          <div className="modal-overlay" onClick={() => { if(!pwdLoading) setChangePwdOpen(false); }} />
          <div className="settings-modal">
            <div className="modal-header">
              <h3><i className="fas fa-shield-alt"></i> Change Password</h3>
              <button className="btn-close-modal" onClick={() => setChangePwdOpen(false)} disabled={pwdLoading}>
                <i className="fas fa-times"></i>
              </button>
            </div>
            
            <div className="modal-body-content">
              {pwdError && (
                <div className="pwd-error-banner">
                  <i className="fas fa-exclamation-circle"></i>
                  <span>{pwdError}</span>
                </div>
              )}
              
              {pwdSuccess && (
                <div className="pwd-success-banner">
                  <i className="fas fa-check-circle"></i>
                  <span>{pwdSuccess}</span>
                </div>
              )}

              {!pwdSuccess ? (
                <form onSubmit={handleChangePassword}>
                  <div className="modal-form-group">
                    <label className="modal-form-label">Current Password</label>
                    <div className="modal-input-wrapper">
                      <input
                        type="password"
                        className="modal-input"
                        placeholder="Enter current password"
                        value={pwdCurrent}
                        onChange={(e) => setPwdCurrent(e.target.value)}
                        required
                        disabled={pwdLoading}
                      />
                      <i className="fas fa-lock modal-input-icon"></i>
                    </div>
                  </div>

                  <div className="modal-form-group">
                    <label className="modal-form-label">New Password</label>
                    <div className="modal-input-wrapper">
                      <input
                        type="password"
                        className="modal-input"
                        placeholder="At least 6 characters"
                        value={pwdNew}
                        onChange={(e) => setPwdNew(e.target.value)}
                        required
                        minLength={6}
                        disabled={pwdLoading}
                      />
                      <i className="fas fa-key modal-input-icon"></i>
                    </div>
                  </div>

                  <div className="modal-form-group">
                    <label className="modal-form-label">Confirm New Password</label>
                    <div className="modal-input-wrapper">
                      <input
                        type="password"
                        className="modal-input"
                        placeholder="Repeat new password"
                        value={pwdConfirm}
                        onChange={(e) => setPwdConfirm(e.target.value)}
                        required
                        minLength={6}
                        disabled={pwdLoading}
                      />
                      <i className="fas fa-key modal-input-icon"></i>
                    </div>
                  </div>

                  <button type="submit" className="btn-modal-submit" disabled={pwdLoading}>
                    {pwdLoading ? (
                      <><i className="fas fa-spinner fa-spin"></i> Updating...</>
                    ) : (
                      <><i className="fas fa-save"></i> Update Password</>
                    )}
                  </button>
                </form>
              ) : (
                <div className="modal-success-state" style={{ textAlign: 'center', padding: '1rem 0' }}>
                  <p style={{ color: '#94a3b8', fontSize: '0.85rem', marginBottom: '1.5rem', lineHeight: '1.5' }}>
                    Your password has been changed successfully. You can now use your new password for future logins.
                  </p>
                  <button className="btn-modal-submit" onClick={() => { setChangePwdOpen(false); setPwdSuccess(''); }}>
                    Got it, thanks!
                  </button>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* â”€â”€ Report Card Pending Release Explanation Modal â”€â”€ */}
      {releaseModalOpen && (
        <>
          <div className="modal-overlay" onClick={() => setReleaseModalOpen(false)} />
          <div className="settings-modal" style={{ maxWidth: '460px' }}>
            <div className="modal-header" style={{ borderBottom: 'none', background: 'transparent' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ width: '40px', height: '40px', background: 'rgba(245, 158, 11, 0.12)', color: '#f59e0b', borderRadius: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.15rem' }}>
                  <i className="fas fa-lock"></i>
                </div>
                <div>
                  <h3 style={{ fontSize: '1.05rem', fontWeight: 800, color: '#fff', margin: 0 }}>Report Card Pending</h3>
                  <span style={{ fontSize: '0.68rem', color: '#94a3b8', fontWeight: 500 }}>Academic Record Status</span>
                </div>
              </div>
              <button className="btn-close-modal" onClick={() => setReleaseModalOpen(false)}>
                <i className="fas fa-times"></i>
              </button>
            </div>
            
            <div className="modal-body-content" style={{ paddingTop: '0.5rem', textAlign: 'center' }}>
              <p style={{ color: '#cbd5e1', fontSize: '0.88rem', lineHeight: '1.6', margin: '0 0 1.5rem', textAlign: 'left' }}>
                Your child's terminal report card for **{schoolInfo?.currentTerm || 'Term 1'} ({schoolInfo?.currentAcademicYear || 'Current Year'})** is currently being compiled.
              </p>
              <div style={{ background: 'rgba(255, 255, 255, 0.03)', border: '1px solid rgba(255, 255, 255, 0.05)', borderRadius: '16px', padding: '1.15rem', textAlign: 'left', marginBottom: '1.5rem', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ display: 'flex', gap: '10px', fontSize: '0.8rem' }}>
                  <i className="fas fa-check-circle" style={{ color: '#10b981', marginTop: '2px' }}></i>
                  <div>
                    <strong style={{ color: '#fff' }}>Teacher Compiling:</strong>
                    <p style={{ color: '#94a3b8', margin: '2px 0 0' }}>Subject scores and advisor remarks are being entered.</p>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '10px', fontSize: '0.8rem' }}>
                  <i className="fas fa-clock" style={{ color: '#f59e0b', marginTop: '2px' }}></i>
                  <div>
                    <strong style={{ color: '#fff' }}>Headteacher Review:</strong>
                    <p style={{ color: '#94a3b8', margin: '2px 0 0' }}>The School Administration must review and officially endorse all report cards before release.</p>
                  </div>
                </div>
              </div>
              <p style={{ color: '#94a3b8', fontSize: '0.78rem', fontStyle: 'italic', margin: '0 0 1.5rem', textAlign: 'left' }}>
                *Note: You will receive an alert announcement and the dashboard will unlock as soon as the Headteacher publishes the results.*
              </p>
              <button className="btn-modal-submit" onClick={() => setReleaseModalOpen(false)}>
                Understood, Thank You
              </button>
            </div>
          </div>
        </>
      )}

      {/* â”€â”€ Glassmorphic Chat Drawer â”€â”€ */}
      {chatOpen && (
        <>
          <div className="chat-overlay" onClick={() => setChatOpen(false)} />
          <div className="chat-drawer">
            <div className="chat-drawer-header">
              <div className="chat-drawer-avatar">
                <i className="fas fa-user-tie"></i>
              </div>
              <div className="chat-drawer-info">
                <p className="chat-drawer-name">Head Teacher</p>
                <p className="chat-drawer-sub">{schoolInfo?.name || 'School Administration'}</p>
              </div>
              <button className="btn-close-drawer" onClick={() => setChatOpen(false)}>
                <i className="fas fa-times"></i>
              </button>
            </div>

            {newReplyNotif && (
              <div className="chat-toast-banner" onClick={() => setNewReplyNotif(null)}>
                <div className="chat-toast-icon">
                  <i className="fas fa-comment-dots"></i>
                </div>
                <div className="chat-toast-text">
                  <div className="chat-toast-title">New Reply from Head Teacher</div>
                  <div className="chat-toast-body">{newReplyNotif.content}</div>
                </div>
                <button className="btn-close-toast" onClick={(e) => { e.stopPropagation(); setNewReplyNotif(null); }}>
                  <i className="fas fa-times"></i>
                </button>
              </div>
            )}

            <div className="chat-messages-area">
              {(!localMessages || localMessages.length === 0) ? (
                <div className="chat-empty">
                  <i className="fas fa-comments"></i>
                  <p>No messages yet.<br />Send a message to start a conversation with the Head Teacher.</p>
                </div>
              ) : (
                localMessages.map((m) => (
                  <div key={m.id} className={`msg-row ${m.senderRole === 'parent' ? 'from-parent' : 'from-school'}`}>
                    <div className="msg-bubble">{m.content}</div>
                    <div className="msg-meta">
                      {formatTime(m.created_at)}
                      {m.senderRole === 'parent' && !m.synced && (
                        <i className="fas fa-clock msg-pending" title="Sendingâ€¦"></i>
                      )}
                    </div>
                  </div>
                ))
              )}
              <div ref={chatBottomRef} />
            </div>

            <div className="chat-input-area">
              <div className="chat-input-row">
                <textarea
                  className="chat-textarea"
                  rows={1}
                  placeholder="Type a messageâ€¦"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSendMessage();
                    }
                  }}
                />
                <button
                  className="btn-send-msg"
                  onClick={handleSendMessage}
                  disabled={sendingMsg || !chatInput.trim()}
                >
                  <i className="fas fa-paper-plane"></i>
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* â”€â”€ Sticky Header â”€â”€ */}
      <div className="dashboard-header" data-tour="parent-dashboard">
        <div className="header-content">
          <div className="welcome-title" onClick={() => setSelectedIdx(null)} style={{ cursor: 'pointer' }} title="Go to Student Selection">
            <h2>Hello, {activeSibling ? activeSibling.guardianName : parentName}</h2>
            <p>
              {activeSibling ? (
                <>
                  {schoolInfo?.logoUrl ? (
                    <img src={schoolInfo.logoUrl} alt="School Logo" className="header-school-logo" />
                  ) : (
                    <i className="fas fa-school" style={{ color: '#2dd4bf' }}></i>
                  )}
                  {schoolInfo?.name || 'Labour Basic School'} Portal
                </>
              ) : (
                <>
                  <i className="fas fa-users" style={{ color: '#2dd4bf' }}></i>
                  Registered Family Dashboard
                </>
              )}
            </p>
          </div>

          <div className="header-right-actions" ref={notifPanelRef}>
            {/* Guide Button for Parents */}
            <button
              className="btn-notif-bell"
              data-tour="parent-notices"
              onClick={() => window.dispatchEvent(new CustomEvent('open-parent-guide'))}
              title="Open Parent Portal Guide"
              style={{ background: 'rgba(56, 189, 248, 0.15)', color: '#38bdf8', border: '1px solid rgba(56, 189, 248, 0.3)' }}
            >
              <i className="fas fa-compass"></i>
            </button>

            {/* Notification Bell — only shown when a sibling is selected */}
            {activeSibling && (
              <button
                className={`btn-notif-bell ${unreadNotifCount > 0 ? 'has-unread' : ''}`}
                onClick={() => setNotifOpen(v => !v)}
                title="Notifications"
              >
                <i className="fas fa-bell"></i>
                {unreadNotifCount > 0 && (
                  <span className="notif-badge">{unreadNotifCount > 9 ? '9+' : unreadNotifCount}</span>
                )}
              </button>
            )}

            {/* Notification Dropdown */}
            {notifOpen && (
              <div className="notif-dropdown">
                <div className="notif-drop-header">
                  <div className="notif-drop-title">
                    <i className="fas fa-bell"></i> Notifications
                  </div>
                  {unreadNotifCount > 0 && (
                    <button className="btn-mark-read" onClick={handleMarkAllNotifsRead}>
                      Mark all read
                    </button>
                  )}
                </div>
                <div className="notif-list">
                  {(!mergedNotifications || mergedNotifications.length === 0) ? (
                    <div className="notif-empty">
                      <i className="fas fa-bell-slash"></i>
                      <p>No notifications yet</p>
                    </div>
                  ) : (
                    mergedNotifications.map((n) => (
                      <div
                        key={n.id}
                        className={`notif-item ${!n.isRead ? 'unread' : ''}`}
                        onClick={async () => {
                          if (n.type === 'msg') {
                            // Clicked on a chat message notification
                            // 1. Mark as read
                            await db.messages.update(n.rawId, { isRead: true });
                            if (navigator.onLine) {
                              const msgObj = localMessages?.find(m => m.id === n.rawId);
                              if (msgObj?.supabaseId) {
                                try {
                                  await supabase
                                    .from('report_messages')
                                    .update({ is_read: true })
                                    .eq('id', msgObj.supabaseId);
                                } catch (e) {
                                  console.warn('Failed to mark read in Supabase:', e);
                                }
                              }
                            }
                            // 2. Open chat drawer and close notif list
                            setChatOpen(true);
                            setNotifOpen(false);
                          } else {
                            // Clicked on standard notification
                            await db.notifications.update(n.rawId, { isRead: true });
                          }
                        }}
                      >
                        <div className={`notif-type-icon ${n.type === 'msg' ? 'notif-icon-direct' : (n.parentPhone ? 'notif-icon-direct' : 'notif-icon-broadcast')}`}
                             style={n.type === 'msg' ? { background: 'rgba(139,92,246,0.12)', color: '#a78bfa' } : undefined}>
                          <i className={`fas ${n.type === 'msg' ? 'fa-comment-alt' : (n.parentPhone ? 'fa-envelope-open-text' : 'fa-bullhorn')}`}></i>
                        </div>
                        <div className="notif-text-block">
                          <div className="notif-item-title">{n.title}</div>
                          <div className="notif-item-body">{n.content}</div>
                          <div className="notif-item-time">{formatDate(n.created_at)}</div>
                        </div>
                        {!n.isRead && <div className="notif-unread-dot"></div>}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            <button 
              className="btn-logout btn-change-password" 
              onClick={() => setChangePwdOpen(true)} 
              style={{ background: 'rgba(255, 255, 255, 0.08)', borderColor: 'rgba(255, 255, 255, 0.12)' }}
              title="Change Password"
            >
              <i className="fas fa-key"></i> <span>Change Password</span>
            </button>

            <button 
              className="btn-logout" 
              onClick={handleLogout}
              title="Sign Out"
            >
              <i className="fas fa-sign-out-alt"></i> <span>Sign Out</span>
            </button>
          </div>
        </div>
      </div>

      {/* GES & Platform Broadcast Notification Card */}
      <PlatformBroadcastBanner isParentPortal={true} />

      {selectedIdx === null ? (
        /* ── SIBLING CARDS GRID VIEW ── */
        <div className="selector-landing-container" data-tour="parent-children">
          <div className="selector-landing-card">
            <h3 className="landing-title">Registered Learners</h3>
            <p className="landing-subtitle">
              {siblings.length > 0 
                ? `Select a student below to access their academic performance profiles and financial details.`
                : `We are searching for learners linked to your registered phone number.`}
            </p>

            {siblings.length === 0 ? (
              <div className="empty-siblings-state">
                <div className="empty-siblings-icon">
                  <i className="fas fa-user-graduate" />
                </div>
                <h4 className="empty-siblings-title">No Registered Learners Found</h4>
                <p className="empty-siblings-desc">
                  We could not find any learner records linked to phone number <strong>{parent?.phone_number || ''}</strong>.
                  Please confirm with your school administration that your contact number is registered correctly.
                </p>
              </div>
            ) : (
              <div className="sibling-grid">
                {siblings.map((sib, idx) => (
                  <div key={sib.id} className={`sibling-card ${sib.gender === 'Female' ? 'card-female' : 'card-male'}`} onClick={() => setSelectedIdx(idx)}>
                    <div className="sib-card-header">
                      <div className="sib-avatar-wrapper">
                        <LearnerPhoto
                          photo={sib.photo || sib.photoUrl || null}
                          alt={sib.fullName}
                          gender={sib.gender}
                          className="sib-avatar"
                        />
                      </div>
                      <span className="sib-badge">{sib.gender || 'Student'}</span>
                    </div>
                    <div className="sib-card-body">
                      <h4 className="sib-fullname" title={sib.fullName}>{sib.fullName}</h4>
                      <div className="sib-meta-row">
                        <span className="sib-meta-lbl">Reg No:</span>
                        <span className="sib-meta-val">{sib.regNumber || '—'}</span>
                      </div>
                      <div className="sib-meta-row">
                        <span className="sib-meta-lbl">Current Grade:</span>
                        <span className="sib-meta-val">{getClassName(sib.currentClassId)}</span>
                      </div>
                      <div className="sib-school-info">
                        {getSchoolLogo(sib.schoolId) ? (
                          <img src={getSchoolLogo(sib.schoolId)} alt="School Logo" className="sib-school-logo" />
                        ) : (
                          <div className="sib-school-logo-ph">
                            <i className="fas fa-school"></i>
                          </div>
                        )}
                        <span>{getSchoolName(sib.schoolId)}</span>
                      </div>
                    </div>
                    <div className="sib-card-footer">
                      <button className="btn-sib-enter">
                        Access Dashboard <i className="fas fa-arrow-right"></i>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* â”€â”€ SELECTED SIBLING DETAILS DASHBOARD VIEW â”€â”€ */
        <div className="dashboard-body">
          <div className="left-column">
            <button className="btn-back-selection" onClick={() => setSelectedIdx(null)}>
              <i className="fas fa-chevron-left"></i> Switch Learner
            </button>
            {siblings.length > 1 && (
              <div className="sibling-selector-card">
                <div className="selector-title">Select Sibling Account</div>
                <div className="sibling-pills">
                  {siblings.map((sib, idx) => (
                    <button
                      key={sib.id}
                      className={`sibling-pill ${idx === selectedIdx ? 'active' : ''}`}
                      onClick={() => setSelectedIdx(idx)}
                    >
                      <i className="fas fa-user-circle"></i>
                      {sib.fullName.split(' ')[0]}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {activeSibling ? (
              <div className="id-card">
                <div className="id-header">
                  <div className="school-badge-info" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    {schoolInfo?.logoUrl && (
                      <img src={schoolInfo.logoUrl} alt="Logo" style={{ width: '28px', height: '28px', borderRadius: '50%', objectFit: 'cover', border: '1px solid rgba(255,255,255,0.2)' }} />
                    )}
                    <div>
                      <h3>{schoolInfo?.name || 'Labour Basic School'}</h3>
                      <span>Official ID Card</span>
                    </div>
                  </div>
                  <div className="id-chip">Student</div>
                </div>
                <div className="id-body">
                  <LearnerPhoto
                    photo={activeSibling.photo || activeSibling.photoUrl || null}
                    alt={activeSibling.fullName}
                    gender={activeSibling.gender}
                    className="id-photo-frame"
                    style={{ width: 110, height: 130, objectFit: 'cover', borderRadius: 8 }}
                  />
                  <div className="id-details">
                    <div className="id-name" title={activeSibling.fullName}>{activeSibling.fullName}</div>
                    <div className="id-row">
                      <span className="id-lbl">Reg Number</span>
                      <span className="id-val">{activeSibling.regNumber}</span>
                    </div>
                    <div className="id-row">
                      <span className="id-lbl">Current Grade</span>
                      <span className="id-val">{getClassName(activeSibling.currentClassId)}</span>
                    </div>
                    <div className="id-row">
                      <span className="id-lbl">Grade Average</span>
                      <span className="id-val">{gradeAverage !== null ? `${gradeAverage}%` : '—'}</span>
                    </div>
                  </div>
                </div>
                <div className="id-footer">
                  <span>Issued: {schoolInfo?.currentAcademicYear || 'Current Year'}</span>
                  <span>Active</span>
                </div>
              </div>
            ) : (
              <div style={{ padding: '1rem 0' }}>
                <LogoPreloader fullScreen={false} size="sm" />
              </div>
            )}
          </div>

          <div className="right-column">
            {activeSibling && (
              <>
                <div className="metrics-grid">
                  <div className="metric-card metric-grade">
                    <div className="metric-icon"><i className="fas fa-graduation-cap"></i></div>
                    <div className="metric-details">
                      <span className="metric-lbl">Academic Average</span>
                      <h3 className="metric-val">{gradeAverage !== null ? `${gradeAverage}%` : '—'}</h3>
                      <span className="metric-sub">{gradeAverage !== null ? `${schoolInfo?.currentTerm || 'Term 1'} Performance` : 'Awaiting Marks Entry'}</span>
                    </div>
                  </div>
                  <div className="metric-card metric-attendance">
                    <div className="metric-icon"><i className="fas fa-calendar-check"></i></div>
                    <div className="metric-details">
                      <span className="metric-lbl">Term Attendance</span>
                      <h3 className="metric-val">{attendanceRate}</h3>
                      <span className="metric-sub">
                        {siblingSummary?.attendancePresent || 0} of {siblingSummary?.attendanceTotal || 0} Days
                      </span>
                    </div>
                  </div>
                </div>

                <div className="dashboard-sub-grid">
                  <div className="portals-sub-column">
                    <h3 className="section-title">
                      <i className="fas fa-link" style={{ color: '#2563eb', fontSize: '0.9rem' }}></i> Sibling Quick Portals
                    </h3>
                    <div className="quick-actions-grid">
                      <button 
                        className="qa-grid-btn qa-btn-report" 
                        data-tour="parent-results"
                        onClick={() => {
                          if (isReportReleased) {
                            navigate(`/parent/report/${activeSibling.id}`);
                          } else {
                            setReleaseModalOpen(true);
                          }
                        }}
                        style={{
                          background: !isReportReleased ? 'linear-gradient(135deg, rgba(148, 163, 184, 0.04) 0%, rgba(148, 163, 184, 0.01) 100%)' : undefined,
                          borderColor: !isReportReleased ? 'rgba(148, 163, 184, 0.15)' : undefined
                        }}
                      >
                        <div className="qa-btn-main">
                          <div className="qa-btn-icon" style={{ background: !isReportReleased ? 'rgba(148, 163, 184, 0.1)' : undefined, color: !isReportReleased ? '#64748b' : undefined }}>
                            <i className={`fas ${!isReportReleased ? 'fa-lock' : 'fa-file-invoice'}`}></i>
                          </div>
                          <div className="qa-btn-text">
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <span className="qa-btn-title">Academic Report Card</span>
                              {!isReportReleased && (
                                <span style={{ background: '#f59e0b', color: '#fff', fontSize: '0.62rem', fontWeight: 800, padding: '2px 6px', borderRadius: '4px', textTransform: 'uppercase' }}>
                                  Pending
                                </span>
                              )}
                            </div>
                            <div className="qa-btn-desc">
                              {!isReportReleased 
                                ? 'Terminal report card is being finalized and reviewed.' 
                                : 'Check terminal marks, remarks, and endorsements.'}
                            </div>
                          </div>
                        </div>
                        <div className="qa-btn-action-indicator" style={{ color: !isReportReleased ? '#64748b' : undefined }}>
                          {!isReportReleased ? <>Locked <i className="fas fa-lock" /></> : <>Enter Portal <i className="fas fa-arrow-right" /></>}
                        </div>
                      </button>
                      {/* ── L Update (Daily Performance Feed) ── */}
                      <button 
                        className="qa-grid-btn qa-btn-lupdate"
                        onClick={() => navigate('/parent/l-update')}
                      >
                        <div className="qa-btn-main">
                          <div className="qa-btn-icon">
                            <i className="fas fa-calendar-day"></i>
                          </div>
                          <div className="qa-btn-text">
                            <div className="qa-btn-title">L Update</div>
                            <div className="qa-btn-desc">Daily class activities, exercises, scores, homework, and class notices.</div>
                          </div>
                        </div>
                        <div className="qa-btn-action-indicator">
                          View Feed <i className="fas fa-arrow-right"></i>
                        </div>
                      </button>
                      {/* ── Chat with Head Teacher ── */}
                      <button
                        className="qa-grid-btn qa-btn-chat"
                        onClick={() => { setChatOpen(true); setNotifOpen(false); }}
                      >
                        <div className="qa-btn-main">
                          <div className="qa-btn-icon" style={{ position: 'relative' }}>
                            <i className="fas fa-comment-alt"></i>
                            {unreadChatCount > 0 && (
                              <span className="chat-badge" style={{
                                position: 'absolute',
                                top: '-6px',
                                right: '-6px',
                                background: '#ef4444',
                                color: '#fff',
                                fontSize: '0.62rem',
                                fontWeight: '800',
                                width: '16px',
                                height: '16px',
                                borderRadius: '50%',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                border: '2px solid #fff',
                                boxShadow: '0 0 8px rgba(239, 68, 68, 0.6)'
                              }}>{unreadChatCount}</span>
                            )}
                          </div>
                          <div className="qa-btn-text">
                            <div className="qa-btn-title">Chat with Head Teacher</div>
                            <div className="qa-btn-desc">Send a private message directly to school administration.</div>
                          </div>
                        </div>
                        <div className="qa-btn-action-indicator">
                          Open Chat <i className="fas fa-arrow-right"></i>
                        </div>
                      </button>
                    </div>
                  </div>


                </div>
              </>
            )}
          </div>

          {activeSibling && (
            <div className="contact-card">
              <div className="contact-header">
                <div className="contact-avatar"><i className="fas fa-user-tie"></i></div>
                <div>
                  <div className="contact-title">Administrative Contacts</div>
                  <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Labour Edu Support</span>
                </div>
              </div>
              <div className="contact-detail-row">
                <i className="fas fa-phone-alt"></i>
                <span>Main Office: {schoolInfo?.phone || '054 220 2200'}</span>
              </div>
              <div className="contact-detail-row">
                <i className="fas fa-envelope"></i>
                <span>{schoolInfo?.email || 'support@laboureduc.org'}</span>
              </div>
              <div className="contact-detail-row">
                <i className="fas fa-map-marker-alt"></i>
                <span>{schoolInfo?.location || 'Accra, Ghana'}</span>
              </div>
            </div>
          )}
        </div>
      )}
      <HeadteacherGuideModal />
    </div>
  );
};

export default ParentDashboard;


