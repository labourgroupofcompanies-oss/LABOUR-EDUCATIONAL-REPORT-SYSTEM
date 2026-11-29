import React, { useState, useEffect } from 'react';
import Layout from '../../components/layout/Layout';
import { db } from '../../lib/db';
import { supabase } from '../../lib/supabase';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAuth } from '../../store/AuthContext';
import { enqueueSync } from '../../services/syncEngine';
import { ensureAuth } from '../../lib/authUtils';
import recycleBinService from '../../services/recycleBinService';
import { deletionManager } from '../../services/deletionManager';
import { resurrectionGuard } from '../../services/resurrectionGuard';

const getNextStaffId = (teachersList) => {
  if (!teachersList || teachersList.length === 0) return 'TCH-001';

  let maxNum = -1;
  let matchingPrefix = 'TCH-';
  let paddingLength = 3;
  let foundMatch = false;

  teachersList.forEach(t => {
    const idStr = t.staffId || '';
    const match = idStr.match(/^(.*?)([0-9]+)([^0-9]*)$/);
    if (match) {
      const prefix = match[1];
      const numStr = match[2];
      const parsed = parseInt(numStr, 10);
      if (parsed > maxNum) {
        maxNum = parsed;
        matchingPrefix = prefix;
        paddingLength = numStr.length;
        foundMatch = true;
      }
    }
  });

  if (!foundMatch) {
    return `TCH-${String(teachersList.length + 1).padStart(3, '0')}`;
  }

  const nextNum = maxNum + 1;
  const nextNumStr = String(nextNum).padStart(paddingLength, '0');
  return `${matchingPrefix}${nextNumStr}`;
};

const TeacherList = () => {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isAssignModalOpen, setIsAssignModalOpen] = useState(false);
  const [selectedTeacher, setSelectedTeacher] = useState(null);
  const [newlyRegisteredTeacher, setNewlyRegisteredTeacher] = useState(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  
  const [newTeacher, setNewTeacher] = useState({
    fullName: '',
    staffId: '',
    email: '',
    role: 'teacher'
  });

  const [assignClassId, setAssignClassId] = useState('');
  const [assignSubjectId, setAssignSubjectId] = useState('');

  const { user } = useAuth();

  const schoolId = user?.schoolId;
  const teachers = useLiveQuery(
    () => schoolId ? db.profiles.where('schoolId').equals(schoolId).and(p => p.role?.toLowerCase().trim() === 'teacher').toArray() : [], 
    [schoolId]
  );
  const classes = useLiveQuery(
    () => schoolId ? db.classes.where('schoolId').equals(schoolId).toArray() : [], 
    [schoolId]
  );
  const subjects = useLiveQuery(
    () => schoolId ? db.subjects.where('schoolId').equals(schoolId).toArray() : [], 
    [schoolId]
  );
  const currentSchool = useLiveQuery(
    () => schoolId ? db.schools.get(schoolId) : null,
    [schoolId]
  );
  const allAssignments = useLiveQuery(
    () => schoolId ? db.teacherAssignments.where('schoolId').equals(schoolId).toArray() : [], 
    [schoolId]
  );
  const classSubjects = useLiveQuery(
    () => schoolId ? db.classSubjects.where('schoolId').equals(schoolId).toArray() : [], 
    [schoolId]
  );

  // Filter allowed subjects based on selected class
  const allowedSubjects = React.useMemo(() => {
    if (!subjects || !assignClassId) return [];
    const assignedIds = new Set(
      classSubjects
        ?.filter(cs => Number(cs.classId) === Number(assignClassId) || String(cs.classId) === String(assignClassId))
        ?.map(cs => String(cs.subjectId))
    );
    if (assignedIds.size > 0) {
      const offered = subjects.filter(s => assignedIds.has(String(s.id)) || (s.supabaseId && assignedIds.has(String(s.supabaseId))));
      if (offered.length > 0) return offered;
    }
    return subjects;
  }, [subjects, assignClassId, classSubjects]);

  // Auto-increment Staff ID when modal opens
  useEffect(() => {
    if (isModalOpen && teachers) {
      const nextId = getNextStaffId(teachers);
      setNewTeacher(prev => ({
        ...prev,
        staffId: nextId
      }));
    }
  }, [isModalOpen, teachers]);

  // ── Sync Engine for Teacher Profiles and Assignments ───────────────
  useEffect(() => {
    const pullTeachersAndAssignments = async () => {
      if (!navigator.onLine || !user?.schoolId) return;
      console.log('Pulling teachers, assignments, and class-subjects from Supabase with resilient sync...');
      
      // 1. Pull Teachers
      try {
        const { data: teachersData, error: teachErr } = await supabase
          .from('report_profiles')
          .select('*')
          .eq('school_id', user.schoolId)
          .ilike('role', 'teacher');
        if (teachErr) throw teachErr;
        if (teachersData) {
          const remoteIds = new Set(teachersData.map(p => p.id));
          
          // Get all local teachers for this school
          const localTeachers = await db.profiles
            .where('schoolId').equals(user.schoolId)
            .and(p => p.role?.toLowerCase().trim() === 'teacher')
            .toArray();
            
          // Delete any local teacher not in the remote list or marked deleted
          for (const lt of localTeachers) {
            if (resurrectionGuard.isDeleted('teacher', lt.id) || resurrectionGuard.isDeleted('profile', lt.id)) {
              await db.profiles.delete(lt.id);
              continue;
            }
            if (!remoteIds.has(lt.id)) {
              const hasPendingInsert = await db.outbox
                .filter(o => o.table === 'report_profiles' && o.operation === 'insert' && o.payload.includes(lt.id))
                .first();
              if (!hasPendingInsert) {
                await db.profiles.delete(lt.id);
              } else {
                console.log(`[TeacherList Sync] Protecting unsynced local teacher ${lt.fullName} from deletion (pending insert in outbox).`);
              }
            }
          }

          // Save/Update remote active profiles
          for (const p of teachersData) {
            if (resurrectionGuard.isDeleted('teacher', p.id) || resurrectionGuard.isDeleted('profile', p.id)) {
              continue;
            }

            await db.profiles.put({
              id: p.id,
              schoolId: p.school_id,
              fullName: p.full_name,
              role: p.role,
              staffId: p.staff_id,
              email: p.email
            });
          }
        }
      } catch (err) {
        console.error('[TeacherList Sync] Teachers sync failed:', err);
      }

      // 2. Pull Assignments
      try {
        const { data: assignData, error: assignErr } = await supabase
          .from('report_teacher_assignments')
          .select('*')
          .eq('school_id', user.schoolId);
        if (!assignErr && assignData) {
          const remoteIds = new Set(assignData.map(a => a.id));
          const localAssigns = await db.teacherAssignments
            .where('schoolId').equals(user.schoolId)
            .toArray();

          for (const la of localAssigns) {
            if (resurrectionGuard.isDeleted('assignment', la.id, la.supabaseId) ||
                resurrectionGuard.isDeleted('teacher', la.teacherId) ||
                resurrectionGuard.isDeleted('class', la.classId) ||
                resurrectionGuard.isDeleted('subject', la.subjectId)) {
              await db.teacherAssignments.delete(la.id);
              continue;
            }
            if (la.supabaseId && !remoteIds.has(la.supabaseId)) {
              await db.teacherAssignments.delete(la.id);
            }
          }

          for (const a of assignData) {
            if (resurrectionGuard.isDeleted('assignment', a.id) ||
                resurrectionGuard.isDeleted('teacher', a.teacher_id) ||
                resurrectionGuard.isDeleted('class', a.class_id) ||
                resurrectionGuard.isDeleted('subject', a.subject_id)) {
              continue;
            }

            const existing = localAssigns.find(la => la.supabaseId === a.id);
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
              await db.teacherAssignments.add(mapped);
            }
          }
        }
      } catch (err) {
        console.error('[TeacherList Sync] Teacher assignments sync failed:', err);
      }

      // 3. Pull Class-Subject Assignments
      try {
        const { data: classSubsData, error: classSubsErr } = await supabase
          .from('report_class_subjects')
          .select('*')
          .eq('school_id', user.schoolId);
        if (!classSubsErr && classSubsData) {
          const remoteMap = new Set(classSubsData.map(cs => `${Number(cs.class_id)}-${Number(cs.subject_id)}`));
          const localClassSubs = await db.classSubjects.where('schoolId').equals(user.schoolId).toArray();

          // Delete local records for this school that no longer exist remotely, unless pending in outbox
          for (const lcs of localClassSubs) {
            const key = `${Number(lcs.classId)}-${Number(lcs.subjectId)}`;
            if (!remoteMap.has(key)) {
              const pendingInsert = await db.outbox
                .filter(o => o.table === 'report_class_subjects' && o.operation === 'insert' && o.payload.includes(String(lcs.classId)) && o.payload.includes(String(lcs.subjectId)))
                .first();
              if (!pendingInsert) {
                await db.classSubjects.delete(lcs.id);
              }
            }
          }

          // Insert or update remote records
          for (const cs of classSubsData) {
            const cId = Number(cs.class_id);
            const sId = Number(cs.subject_id);
            const existing = await db.classSubjects
              .where('schoolId').equals(cs.school_id)
              .filter(lcs => Number(lcs.classId) === cId && Number(lcs.subjectId) === sId)
              .first();

            if (existing) {
              await db.classSubjects.update(existing.id, {
                supabaseId: cs.id,
                synced: true
              });
            } else {
              await db.classSubjects.add({
                supabaseId: cs.id,
                schoolId: cs.school_id,
                classId: cId,
                subjectId: sId,
                synced: true
              });
            }
          }
        }
      } catch (err) {
        console.error('[TeacherList Sync] Class-Subject assignments sync failed:', err);
      }
    };

    const syncDeletedAssignments = async () => {
      if (navigator.onLine) {
        const queue = JSON.parse(localStorage.getItem('pending_deleted_assignments') || '[]');
        if (queue.length > 0) {
          try {
            const { error } = await supabase.from('report_teacher_assignments').delete().in('id', queue);
            if (!error) {
              localStorage.removeItem('pending_deleted_assignments');
              console.log('Offline deleted assignments synced!');
            }
          } catch (err) {
            console.error('Failed to sync offline deleted assignments:', err);
          }
        }
      }
    };

    pullTeachersAndAssignments();
    syncDeletedAssignments();
  }, [user]);

  const [isSaving, setIsSaving] = useState(false);

  const handleRegister = async (e) => {
    e.preventDefault();
    if (isSaving || !user?.schoolId) return;

    setIsSaving(true);
    const teacherId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const record = {
      id: teacherId,
      fullName: newTeacher.fullName,
      staffId: newTeacher.staffId,
      email: newTeacher.email,
      role: 'teacher',
      isClaimed: false,
      schoolId: user.schoolId,
      createdAt
    };

    try {
      // Self-heal: ensure the auth user's JWT metadata contains school_id.
      if (navigator.onLine) {
        try {
          const authUser = await ensureAuth();
          if (authUser && (!authUser.user_metadata?.school_id || authUser.user_metadata.school_id !== user.schoolId)) {
            console.log('[TeacherList] Self-healing auth metadata with school_id...');
            await supabase.auth.updateUser({ data: { school_id: user.schoolId } });
            await supabase.auth.refreshSession();
          }
        } catch (metaErr) {
          console.warn('[TeacherList] Auth metadata self-heal skipped:', metaErr);
        }
      }

      // Save profile locally first (always works offline)
      await db.profiles.add(record);

      // Enqueue sync for cloud insert (works online & offline via outbox)
      await enqueueSync('insert', 'report_profiles', {
        id: teacherId,
        school_id: user.schoolId,
        full_name: newTeacher.fullName,
        role: 'teacher',
        staff_id: newTeacher.staffId,
        email: newTeacher.email,
        is_claimed: false,
        created_at: createdAt
      }, user.schoolId);

      setIsModalOpen(false);
      setNewlyRegisteredTeacher({
        fullName: newTeacher.fullName,
        staffId: newTeacher.staffId,
        email: newTeacher.email
      });
      setNewTeacher({ fullName: '', staffId: '', email: '', role: 'teacher' });
    } catch (err) {
      console.error('Failed to register teacher:', err);
      alert(err.message || 'Failed to register teacher. Please check if the email address is already in use.');
    } finally {
      setIsSaving(false);
    }
  };


  const handleDeleteTeacher = async (id) => {
    if (!await window.confirm('Are you sure you want to delete this teacher? All assignments for this teacher will be removed.')) return;
    try {
      await deletionManager.deleteTeacher(user.schoolId, id, user);
    } catch (err) {
      console.error('Failed to delete teacher:', err);
      alert('An error occurred: ' + err.message);
    }
  };

  // ── Assignment Functions ──────────────────────────────────────────
  const handleOpenAssignModal = (teacher) => {
    setSelectedTeacher(teacher);
    setIsAssignModalOpen(true);
    setAssignClassId('');
    setAssignSubjectId('');
  };

  const handleAddAssignment = async (e) => {
    e.preventDefault();
    if (!selectedTeacher || !assignClassId || !user?.schoolId) return;

    let subjectIdVal = null;
    if (assignSubjectId === 'advisor' || !assignSubjectId) {
      subjectIdVal = null;
    } else {
      subjectIdVal = Number(assignSubjectId);
    }

    // 1. Prevent duplicate assignments for the SAME teacher
    const teacherAssignments = allAssignments?.filter(a => String(a.teacherId) === String(selectedTeacher.id)) || [];
    const isDuplicate = teacherAssignments.some(
      a => (Number(a.classId) === Number(assignClassId) || String(a.classId) === String(assignClassId)) &&
           (a.subjectId === subjectIdVal || (subjectIdVal !== null && Number(a.subjectId) === Number(subjectIdVal)))
    );

    if (isDuplicate) {
      alert('This teacher is already assigned to this class/subject combination.');
      return;
    }

    // 2. Enforce that only ONE teacher can be assigned as the Class Advisor / Class Teacher
    if (subjectIdVal === null) {
      const existingClassTeacher = allAssignments?.find(
        a => (Number(a.classId) === Number(assignClassId) || String(a.classId) === String(assignClassId)) && 
             (a.subjectId === null || a.subjectId === undefined)
      );
      if (existingClassTeacher && String(existingClassTeacher.teacherId) !== String(selectedTeacher.id)) {
        const otherTeacher = await db.profiles.get(existingClassTeacher.teacherId);
        alert(`This class already has a Class Advisor/Teacher assigned: ${otherTeacher?.fullName || 'Another teacher'}. You must remove their assignment first.`);
        return;
      }
    }

    const newAssign = {
      schoolId: user.schoolId,
      teacherId: selectedTeacher.id,
      classId: Number(assignClassId),
      subjectId: subjectIdVal,
      termId: null,
      synced: false,
      supabaseId: null
    };

    await db.teacherAssignments.add(newAssign);
    await enqueueSync('insert', 'report_teacher_assignments', {
      school_id: user.schoolId,
      teacher_id: selectedTeacher.id,
      class_id: Number(assignClassId),
      subject_id: subjectIdVal
    }, user.schoolId);

    // Auto-link subject to class in classSubjects if not already present
    if (subjectIdVal !== null) {
      const existsInClass = (classSubjects || []).some(
        cs => (Number(cs.classId) === Number(assignClassId) || String(cs.classId) === String(assignClassId)) &&
              (Number(cs.subjectId) === Number(subjectIdVal) || String(cs.subjectId) === String(subjectIdVal))
      );
      if (!existsInClass) {
        await db.classSubjects.add({
          classId: Number(assignClassId),
          subjectId: Number(subjectIdVal),
          schoolId: user.schoolId
        });
        await enqueueSync('insert', 'report_class_subjects', {
          school_id: user.schoolId,
          class_id: Number(assignClassId),
          subject_id: Number(subjectIdVal)
        }, user.schoolId);
      }
    }

    setAssignClassId('');
    setAssignSubjectId('');
  };

  const handleDeleteAssignment = async (assignment) => {
    try {
      await deletionManager.deleteTeacherAssignment(user.schoolId, assignment);
    } catch (err) {
      console.error('Failed to delete assignment:', err);
    }
  };

  const activeTeacherAssignments = allAssignments?.filter(a => a.teacherId === selectedTeacher?.id) || [];
  const selectedClassObj = classes?.find(c => c.id === Number(assignClassId));
  const isSelectedClassTeacherMode = (selectedClassObj?.teachingMode || 'class_teacher') === 'class_teacher';

  return (
    <Layout title="Teacher Management">
      <style>{`
        .teacher-pill-btn {
          height: 36px;
          padding: 0 0.78rem;
          border-radius: 9px;
          border: 1px solid #E4E4E7;
          background: #FFFFFF;
          color: #09090B;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          cursor: pointer;
          transition: all 0.15s ease;
          font-size: 0.78rem;
          font-weight: 700;
          font-family: inherit;
          white-space: nowrap;
        }
        .teacher-pill-btn:hover {
          background: #F4F4F5;
          border-color: #09090B;
        }
        .teacher-pill-btn.assign {
          background: #EFF6FF;
          border-color: #BFDBFE;
          color: #1D4ED8;
        }
        .teacher-pill-btn.assign:hover {
          background: #DBEAFE;
          border-color: #2563EB;
        }
        .teacher-pill-btn.whatsapp {
          background: #F0FDF4;
          border-color: #BBF7D0;
          color: #15803D;
        }
        .teacher-pill-btn.whatsapp:hover {
          background: #DCFCE7;
          border-color: #16A34A;
        }
        .teacher-pill-btn.delete {
          width: 36px;
          padding: 0;
          color: #71717A;
        }
        .teacher-pill-btn.delete:hover {
          color: #DC2626;
          background: #FEF2F2;
          border-color: #FECACA;
        }
        .btn-register-teacher {
          height: 42px;
          padding: 0 1.15rem;
          border-radius: 10px;
          background: #2563EB;
          color: #FFFFFF;
          border: none;
          font-weight: 800;
          font-size: 0.86rem;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          cursor: pointer;
          transition: all 0.15s ease;
          box-shadow: 0 4px 12px rgba(37, 99, 235, 0.25);
          font-family: inherit;
        }
        .btn-register-teacher:hover {
          background: #1D4ED8;
        }
        .teachers-desktop-table {
          display: block;
        }
        .teachers-mobile-cards {
          display: none;
        }
        @media (max-width: 900px) {
          .teachers-desktop-table {
            display: none;
          }
          .teachers-mobile-cards {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
            gap: 0.85rem;
          }
          .btn-register-teacher {
            width: 100%;
          }
        }
      `}</style>

      <div className="fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        {/* Top Briefing Bar */}
        <div style={{
          background: '#FFFFFF',
          border: '1px solid #E4E4E7',
          borderRadius: '14px',
          padding: '1.1rem 1.25rem',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '12px',
          boxShadow: '0 1px 3px rgba(0,0,0,0.03)'
        }}>
          <div>
            <div style={{ fontWeight: 800, color: '#09090B', fontSize: '1.1rem' }}>
              Teachers Directory
            </div>
            <div style={{ color: '#71717A', fontSize: '0.82rem', marginTop: '2px' }}>
              {teachers?.length || 0} registered teacher{(teachers?.length || 0) === 1 ? '' : 's'} &bull; Add staff, assign classes, and share login links
            </div>
          </div>

          <button className="btn-register-teacher" onClick={() => setIsModalOpen(true)}>
            <i className="fas fa-user-plus"></i>
            <span>Register Teacher</span>
          </button>
        </div>

        {/* Simple 3-Step Guide for Headteachers */}
        <div style={{
          background: '#EFF6FF',
          border: '1px solid #BFDBFE',
          borderRadius: '14px',
          padding: '0.85rem 1.15rem',
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
          gap: '0.65rem',
          fontSize: '0.8rem',
          color: '#1E3A8A'
        }}>
          <div><strong>Step 1:</strong> Tap <strong>Register Teacher</strong> to create their account.</div>
          <div><strong>Step 2:</strong> Tap <strong>Assign Class</strong> to pick what they teach.</div>
          <div><strong>Step 3:</strong> Tap <strong>Send Login</strong> to share their WhatsApp link.</div>
        </div>

        {/* Desktop Table View (> 900px) */}
        <div className="card teachers-desktop-table" data-tour="teachers-roster" style={{ padding: 0, overflow: 'hidden', background: '#FFFFFF', border: '1px solid #E4E4E7', borderRadius: '14px', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
          <div className="table-wrapper">
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: '600px' }}>
              <thead style={{ background: '#FAFAFA', color: '#71717A', fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 700, borderBottom: '1px solid #E4E4E7' }}>
                <tr>
                  <th style={{ padding: '0.85rem 1.25rem' }}>Staff ID</th>
                  <th style={{ padding: '0.85rem 1.25rem' }}>Full Name &amp; Classes</th>
                  <th style={{ padding: '0.85rem 1.25rem' }}>Email</th>
                  <th style={{ padding: '0.85rem 1.25rem', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody style={{ fontSize: '0.85rem' }}>
                {teachers?.length > 0 ? teachers.map((teacher) => {
                  const teacherAssignCount = allAssignments?.filter(a => a.teacherId === teacher.id).length || 0;
                  return (
                    <tr key={teacher.id} style={{ borderBottom: '1px solid #F4F4F5' }}>
                      <td style={{ padding: '0.85rem 1.25rem' }}>
                        <span style={{ fontFamily: 'monospace', fontWeight: 700, fontSize: '0.8rem', color: '#09090B', background: '#F4F4F5', padding: '3px 8px', borderRadius: '6px', border: '1px solid #E4E4E7' }}>
                          {teacher.staffId || '—'}
                        </span>
                      </td>
                      <td style={{ padding: '0.85rem 1.25rem' }}>
                        <div style={{ fontWeight: 700, color: '#09090B' }}>{teacher.fullName}</div>
                        <div style={{ fontSize: '0.75rem', marginTop: '3px' }}>
                          {teacherAssignCount === 0 ? (
                            <span style={{ color: '#D97706', fontWeight: 700 }}>
                              <i className="fas fa-exclamation-circle" style={{ marginRight: '4px' }}></i>
                              No class assigned yet
                            </span>
                          ) : (
                            <span style={{ color: '#059669', fontWeight: 700 }}>
                              <i className="fas fa-check-circle" style={{ marginRight: '4px' }}></i>
                              {teacherAssignCount} class/subject{teacherAssignCount > 1 ? 's' : ''} assigned
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: '0.85rem 1.25rem', color: '#52525B', fontSize: '0.82rem' }}>
                        {teacher.email}
                      </td>
                      <td style={{ padding: '0.85rem 1.25rem', textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', gap: '8px', alignItems: 'center', justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="teacher-pill-btn assign"
                            onClick={() => handleOpenAssignModal(teacher)}
                          >
                            <i className="fas fa-chalkboard-user"></i>
                            <span>Assign Class</span>
                          </button>
                          <button
                            type="button"
                            className="teacher-pill-btn whatsapp"
                            onClick={() => setNewlyRegisteredTeacher(teacher)}
                          >
                            <i className="fab fa-whatsapp"></i>
                            <span>Send Login</span>
                          </button>
                          <button
                            type="button"
                            className="teacher-pill-btn delete"
                            title="Remove Teacher"
                            aria-label="Remove Teacher"
                            onClick={() => handleDeleteTeacher(teacher.id)}
                          >
                            <i className="fas fa-trash"></i>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                }) : (
                  <tr>
                    <td colSpan="4" style={{ textAlign: 'center', padding: '2.75rem 1.5rem', color: '#71717A' }}>
                      <div style={{ fontWeight: 700, color: '#09090B', marginBottom: '0.4rem' }}>No teachers registered yet</div>
                      <div style={{ fontSize: '0.82rem', marginBottom: '1rem' }}>Add your first teacher so they can start entering student scores.</div>
                      <button type="button" className="btn-register-teacher" onClick={() => setIsModalOpen(true)}>
                        <i className="fas fa-user-plus"></i>
                        <span>Register Your First Teacher</span>
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Phone & Tablet Card View (<= 900px) */}
        <div className="teachers-mobile-cards" data-tour="teachers-roster-mobile">
          {teachers?.length > 0 ? teachers.map((teacher) => {
            const teacherAssignCount = allAssignments?.filter(a => a.teacherId === teacher.id).length || 0;
            return (
              <div
                key={teacher.id}
                style={{
                  background: '#FFFFFF',
                  border: '1px solid #E4E4E7',
                  borderRadius: '14px',
                  padding: '1rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.75rem',
                  boxShadow: '0 1px 3px rgba(0,0,0,0.03)'
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 800, color: '#09090B', fontSize: '0.98rem' }}>{teacher.fullName}</div>
                    <div style={{ fontSize: '0.76rem', color: '#71717A', marginTop: '2px', wordBreak: 'break-all' }}>{teacher.email}</div>
                  </div>
                  <span style={{ fontFamily: 'monospace', fontWeight: 700, fontSize: '0.74rem', color: '#09090B', background: '#F4F4F5', padding: '3px 8px', borderRadius: '6px', border: '1px solid #E4E4E7', flexShrink: 0 }}>
                    {teacher.staffId || '—'}
                  </span>
                </div>

                <div style={{ fontSize: '0.78rem' }}>
                  {teacherAssignCount === 0 ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#FFFBEB', color: '#B45309', border: '1px solid #FDE68A', padding: '3px 9px', borderRadius: '999px', fontWeight: 700 }}>
                      <i className="fas fa-exclamation-circle"></i>
                      No class assigned yet
                    </span>
                  ) : (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#ECFDF5', color: '#047857', border: '1px solid #A7F3D0', padding: '3px 9px', borderRadius: '999px', fontWeight: 700 }}>
                      <i className="fas fa-check-circle"></i>
                      {teacherAssignCount} class/subject{teacherAssignCount > 1 ? 's' : ''} assigned
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', paddingTop: '0.35rem', borderTop: '1px solid #F4F4F5' }}>
                  <button
                    type="button"
                    className="teacher-pill-btn assign"
                    style={{ flex: 1 }}
                    onClick={() => handleOpenAssignModal(teacher)}
                  >
                    <i className="fas fa-chalkboard-user"></i>
                    <span>Assign Class</span>
                  </button>
                  <button
                    type="button"
                    className="teacher-pill-btn whatsapp"
                    style={{ flex: 1 }}
                    onClick={() => setNewlyRegisteredTeacher(teacher)}
                  >
                    <i className="fab fa-whatsapp"></i>
                    <span>Send Login</span>
                  </button>
                  <button
                    type="button"
                    className="teacher-pill-btn delete"
                    title="Remove Teacher"
                    aria-label="Remove Teacher"
                    onClick={() => handleDeleteTeacher(teacher.id)}
                  >
                    <i className="fas fa-trash"></i>
                  </button>
                </div>
              </div>
            );
          }) : (
            <div style={{ background: '#FFFFFF', border: '1px dashed #D4D4D8', borderRadius: '14px', padding: '2rem 1.25rem', textAlign: 'center' }}>
              <div style={{ fontWeight: 800, color: '#09090B', marginBottom: '0.35rem' }}>No teachers registered yet</div>
              <div style={{ fontSize: '0.82rem', color: '#71717A', marginBottom: '1rem' }}>Tap below to add your first teacher account.</div>
              <button type="button" className="btn-register-teacher" onClick={() => setIsModalOpen(true)}>
                <i className="fas fa-user-plus"></i>
                <span>Register Your First Teacher</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Modal for Registration */}
        {isModalOpen && (
          <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && setIsModalOpen(false)}>
            <div className="modal-box fade-in" style={{ maxWidth: '480px', borderRadius: '14px', border: '1px solid #E4E4E7' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', borderBottom: '1px solid #E4E4E7', paddingBottom: '0.75rem' }}>
                <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700, color: '#09090B' }}>Register New Teacher</h3>
                <button onClick={() => setIsModalOpen(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '1.25rem', color: '#71717A' }}>&times;</button>
              </div>
              <form onSubmit={handleRegister}>
                <div className="form-group" style={{ marginBottom: '1rem' }}>
                  <label className="form-label" style={{ fontSize: '0.75rem', fontWeight: 700, color: '#71717A', textTransform: 'uppercase' }}>Full Name</label>
                  <input 
                    type="text" 
                    className="form-input" 
                    required 
                    placeholder="e.g. John Doe"
                    value={newTeacher.fullName}
                    onChange={(e) => setNewTeacher({...newTeacher, fullName: e.target.value})}
                  />
                </div>
                <div className="form-group" style={{ marginBottom: '1rem' }}>
                  <label className="form-label" style={{ fontSize: '0.75rem', fontWeight: 700, color: '#71717A', textTransform: 'uppercase' }}>Staff ID</label>
                  <input 
                    type="text" 
                    className="form-input" 
                    required 
                    value={newTeacher.staffId}
                    onChange={(e) => setNewTeacher({...newTeacher, staffId: e.target.value})}
                  />
                </div>
                <div className="form-group" style={{ marginBottom: '1.25rem' }}>
                  <label className="form-label" style={{ fontSize: '0.75rem', fontWeight: 700, color: '#71717A', textTransform: 'uppercase' }}>Email Address</label>
                  <input 
                    type="email" 
                    className="form-input" 
                    required 
                    placeholder="e.g. teacher@school.com"
                    value={newTeacher.email}
                    onChange={(e) => setNewTeacher({...newTeacher, email: e.target.value})}
                  />
                </div>
                <div className="modal-actions" style={{ display: 'flex', gap: '0.75rem' }}>
                  <button type="button" className="btn" style={{ flex: 1, background: '#FFFFFF', border: '1px solid #E4E4E7', color: '#09090B', height: '38px', borderRadius: '8px', fontWeight: 600, fontSize: '0.82rem' }} onClick={() => setIsModalOpen(false)}>Cancel</button>
                  <button type="submit" disabled={isSaving} style={{ flex: 1, background: '#09090B', border: '1px solid #09090B', color: '#FFFFFF', height: '38px', borderRadius: '8px', fontWeight: 600, fontSize: '0.82rem', cursor: isSaving ? 'wait' : 'pointer' }}>
                    {isSaving ? <i className="fas fa-spinner fa-spin" style={{ marginRight: '6px' }} /> : null}
                    {isSaving ? 'Registering...' : 'Register Teacher'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Modal for Teacher Registration Success & Quick Invite */}
        {newlyRegisteredTeacher && (
          <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && setNewlyRegisteredTeacher(null)}>
            <div className="modal-box fade-in" style={{ maxWidth: '460px', textAlign: 'center', padding: '1.75rem 1.5rem', borderRadius: '16px', border: '1px solid #E4E4E7' }}>
              <div style={{ width: '44px', height: '44px', borderRadius: '10px', background: '#F4F4F5', color: '#09090B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.2rem', margin: '0 auto 1rem', border: '1px solid #E4E4E7' }}>
                <i className="fas fa-envelope-open-text"></i>
              </div>
              <h3 style={{ margin: '0 0 6px', color: '#09090B', fontSize: '1.15rem', fontWeight: 700 }}>Teacher Portal Access</h3>
              <p style={{ margin: '0 0 1.25rem', fontSize: '0.82rem', color: '#71717A' }}>
                Send invitation to <strong>{newlyRegisteredTeacher.fullName}</strong> to activate their account.
              </p>

              {/* Email & Staff ID Credentials Box */}
              <div style={{ background: '#FAFAFA', border: '1px solid #E4E4E7', borderRadius: '10px', padding: '1rem', marginBottom: '1.25rem', textAlign: 'left' }}>
                <div style={{ marginBottom: '0.65rem' }}>
                  <div style={{ fontSize: '0.7rem', color: '#71717A', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Registered Email</div>
                  <div style={{ fontSize: '1rem', fontWeight: 700, color: '#09090B', marginTop: '2px', wordBreak: 'break-all' }}>
                    {newlyRegisteredTeacher.email}
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid #E4E4E7', paddingTop: '0.65rem' }}>
                  <div>
                    <span style={{ fontSize: '0.7rem', color: '#71717A', fontWeight: 700, textTransform: 'uppercase' }}>Staff ID: </span>
                    <strong style={{ fontSize: '0.9rem', color: '#09090B' }}>{newlyRegisteredTeacher.staffId || '—'}</strong>
                  </div>
                  <span style={{ fontSize: '0.72rem', color: '#09090B', fontWeight: 600, background: '#F4F4F5', border: '1px solid #E4E4E7', padding: '2px 8px', borderRadius: '4px' }}>Ready to Claim</span>
                </div>
              </div>

              {/* Action Buttons */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {/* 1. Direct WhatsApp Share */}
                {(() => {
                  const teacherName = newlyRegisteredTeacher.fullName || 'Teacher';
                  const schoolTitle = currentSchool?.name || 'our school';
                  const portalUrl = `${window.location.origin}/login`;
                  
                  const humanMessage = 
`Hello ${teacherName},

You have been successfully added to the teaching staff portal for *${schoolTitle}*.

Here are your portal details:
• Staff ID: *${newlyRegisteredTeacher.staffId || '—'}*
• Registered Email: *${newlyRegisteredTeacher.email}*

To get started and set up your account:
1. Open the portal: ${portalUrl}
2. Tap *"Claim / Activate Teacher Account"*
3. Enter your email (*${newlyRegisteredTeacher.email}*) to create your password

Once signed in, you will be able to view your assigned classes and record continuous assessment and exam scores.

If you encounter any difficulty signing in, please let school administration know. Welcome on board!`;

                  return (
                    <a
                      href={`https://api.whatsapp.com/send?text=${encodeURIComponent(humanMessage)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn"
                      style={{ width: '100%', height: '38px', borderRadius: '8px', fontSize: '0.82rem', fontWeight: 600, background: '#09090B', color: '#FFFFFF', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', textDecoration: 'none', border: '1px solid #09090B', boxSizing: 'border-box' }}
                    >
                      <i className="fab fa-whatsapp" style={{ fontSize: '0.95rem' }}></i>
                      <span>Send Invite on WhatsApp</span>
                    </a>
                  );
                })()}

                {/* 2. Copy Full Message */}
                <button
                  type="button"
                  className="btn"
                  style={{ width: '100%', height: '36px', borderRadius: '8px', fontSize: '0.8rem', fontWeight: 600, background: '#FFFFFF', color: '#09090B', border: '1px solid #E4E4E7', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', cursor: 'pointer', boxSizing: 'border-box' }}
                  onClick={() => {
                    const teacherName = newlyRegisteredTeacher.fullName || 'Teacher';
                    const schoolTitle = currentSchool?.name || 'our school';
                    const portalUrl = `${window.location.origin}/login`;
                    
                    const inviteText = 
`Hello ${teacherName},

You have been successfully added to the teaching staff portal for *${schoolTitle}*.

Here are your portal details:
• Staff ID: *${newlyRegisteredTeacher.staffId || '—'}*
• Registered Email: *${newlyRegisteredTeacher.email}*

To get started and set up your account:
1. Open the portal: ${portalUrl}
2. Tap "Claim / Activate Teacher Account"
3. Enter your email (${newlyRegisteredTeacher.email}) to create your password

Once signed in, you will be able to view your assigned classes and record continuous assessment and exam scores.

If you encounter any difficulty signing in, please let school administration know. Welcome on board!`;

                    navigator.clipboard.writeText(inviteText);
                    setCopiedInvite('full');
                    setTimeout(() => setCopiedInvite(false), 2500);
                  }}
                >
                  <i className={`fas ${copiedInvite === 'full' ? 'fa-check' : 'fa-copy'}`}></i>
                  <span>{copiedInvite === 'full' ? 'Invitation Text Copied!' : 'Copy Full Invite Message'}</span>
                </button>

                {/* 3. Copy Email Only */}
                <button
                  type="button"
                  className="btn"
                  style={{ width: '100%', height: '36px', borderRadius: '8px', fontSize: '0.8rem', fontWeight: 600, background: '#FAFAFA', color: '#52525B', border: '1px solid #E4E4E7', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', cursor: 'pointer', boxSizing: 'border-box' }}
                  onClick={() => {
                    navigator.clipboard.writeText(newlyRegisteredTeacher.email);
                    setCopiedInvite('email');
                    setTimeout(() => setCopiedInvite(false), 2500);
                  }}
                >
                  <i className={`fas ${copiedInvite === 'email' ? 'fa-check' : 'fa-envelope'}`}></i>
                  <span>{copiedInvite === 'email' ? 'Email Copied!' : 'Copy Email Address'}</span>
                </button>

                <button
                  type="button"
                  className="btn"
                  style={{ width: '100%', padding: '0.5rem', background: 'transparent', border: 'none', color: '#71717A', fontWeight: 600, fontSize: '0.82rem', cursor: 'pointer', marginTop: '2px' }}
                  onClick={() => {
                    setNewlyRegisteredTeacher(null);
                    setCopiedInvite(false);
                  }}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Modal for Teacher Assignments */}
        {isAssignModalOpen && selectedTeacher && (
          <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && setIsAssignModalOpen(false)}>
            <div className="modal-box fade-in" style={{ maxWidth: '650px', width: '90%', borderRadius: '14px', border: '1px solid #E4E4E7' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '1.25rem', borderBottom: '1px solid #E4E4E7', paddingBottom: '0.85rem' }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700, color: '#09090B' }}>Manage Assignments</h3>
                  <p style={{ margin: '3px 0 0', fontSize: '0.8rem', color: '#71717A' }}>
                    Assigning subjects/classes to <strong>{selectedTeacher.fullName}</strong> ({selectedTeacher.staffId || '—'})
                  </p>
                </div>
                <button onClick={() => setIsAssignModalOpen(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '1.4rem', color: '#71717A', lineHeight: 1 }}>&times;</button>
              </div>

              {/* Add Assignment Section */}
              <div style={{ background: '#FAFAFA', border: '1px solid #E4E4E7', borderRadius: '10px', marginBottom: '1.25rem', padding: '1rem' }}>
                <h4 style={{ margin: '0 0 0.85rem 0', fontSize: '0.85rem', fontWeight: 700, color: '#09090B' }}>
                  <i className="fas fa-plus" style={{ color: '#09090B', marginRight: '6px' }}></i> Add New Assignment
                </h4>
                <form onSubmit={handleAddAssignment} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                    <div style={{ flex: '1 1 200px' }}>
                      <select 
                        className="form-input" 
                        required 
                        value={assignClassId} 
                        onChange={(e) => {
                          setAssignClassId(e.target.value);
                          setAssignSubjectId('');
                        }}
                      >
                        <option value="">-- Select Class --</option>
                        {classes?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    </div>

                    {assignClassId && (
                      <div style={{ flex: '1 1 220px' }}>
                        <select 
                          className="form-input" 
                          required 
                          value={assignSubjectId} 
                          onChange={(e) => setAssignSubjectId(e.target.value)}
                        >
                          <option value="">-- Select Subject or Role --</option>
                          <option value="advisor" style={{ fontWeight: 600 }}>
                            ★ {isSelectedClassTeacherMode ? 'Class Teacher (Teaches All Subjects & Remarks)' : 'Form Master / Class Advisor (Compiles Reports)'}
                          </option>
                          <optgroup label="Subjects">
                            {(allowedSubjects.length > 0 ? allowedSubjects : (subjects || [])).map(s => (
                              <option key={s.id} value={s.id}>{s.name}</option>
                            ))}
                          </optgroup>
                        </select>
                      </div>
                    )}

                    <button 
                      type="submit" 
                      className="btn" 
                      style={{ flex: '0 0 auto', background: '#09090B', color: '#FFFFFF', border: '1px solid #09090B', height: '38px', borderRadius: '8px', padding: '0 1.25rem', fontWeight: 600, fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: '6px', cursor: (!assignClassId || !assignSubjectId) ? 'not-allowed' : 'pointer' }} 
                      disabled={!assignClassId || !assignSubjectId}
                    >
                      <i className="fas fa-plus"></i> Assign
                    </button>
                  </div>

                  {/* Mode Warning Banners */}
                  {assignClassId && (
                    <div style={{ 
                      fontSize: '0.75rem', 
                      padding: '0.5rem 0.75rem', 
                      borderRadius: '6px', 
                      display: 'flex', 
                      alignItems: 'center', 
                      gap: '8px',
                      background: '#F4F4F5',
                      color: '#09090B',
                      border: '1px solid #E4E4E7'
                    }}>
                      <i className="fas fa-circle-info" style={{ color: '#52525B' }}></i>
                      <span>
                        {isSelectedClassTeacherMode 
                          ? `"${selectedClassObj?.name}" is in Class Teacher Mode. This teacher will automatically teach ALL subjects for this class.` 
                          : `"${selectedClassObj?.name}" is in Subject Teacher Mode. Please select the specific subject they teach.`
                        }
                      </span>
                    </div>
                  )}
                </form>
              </div>

              {/* Current Assignments List */}
              <h4 style={{ margin: '0 0 0.65rem 0', fontSize: '0.85rem', fontWeight: 700, color: '#09090B' }}>Active Assignments ({activeTeacherAssignments.length})</h4>
              <div style={{ maxHeight: '250px', overflowY: 'auto', border: '1px solid #E4E4E7', borderRadius: '8px', background: '#FFFFFF' }}>
                {activeTeacherAssignments.length > 0 ? (
                  activeTeacherAssignments.map((a) => {
                    const classObj = classes?.find(c => c.id === a.classId);
                    const subjectObj = subjects?.find(s => s.id === a.subjectId);
                    const isCT = a.subjectId === null;
                    return (
                      <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.75rem 1rem', borderBottom: '1px solid #F4F4F5' }}>
                        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600, fontSize: '0.85rem', color: '#09090B' }}>{classObj?.name || 'Class ID: ' + a.classId}</span>
                          <span style={{ 
                            fontSize: '0.7rem', 
                            padding: '2px 8px', 
                            borderRadius: '4px',
                            fontWeight: 600,
                            background: '#F4F4F5',
                            color: '#09090B',
                            border: '1px solid #E4E4E7'
                          }}>
                            {isCT 
                              ? (classObj?.teachingMode === 'subject_teacher' ? '★ Class Advisor (Reports)' : 'Class Teacher (All Subjects)') 
                              : `Subject: ${subjectObj?.name || 'Subject ID: ' + a.subjectId}`}
                          </span>
                        </div>
                        <button 
                          className="teacher-action-btn delete" 
                          title="Remove Assignment"
                          aria-label="Remove Assignment"
                          style={{ padding: 0 }}
                          onClick={() => handleDeleteAssignment(a)}
                        >
                          <i className="fas fa-trash"></i>
                        </button>
                      </div>
                    );
                  })
                ) : (
                  <p style={{ color: '#71717A', textAlign: 'center', padding: '2rem', margin: 0, fontSize: '0.85rem' }}>This teacher has no active assignments.</p>
                )}
              </div>
            </div>
          </div>
        )}
    </Layout>
  );
};

export default TeacherList;
