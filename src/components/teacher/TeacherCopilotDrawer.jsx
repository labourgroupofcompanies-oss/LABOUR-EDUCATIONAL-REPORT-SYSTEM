import React, { useState, useEffect, useCallback } from 'react';
import { useLocation } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAuth } from '../../store/AuthContext';
import { askTeacherAgent } from '../../services/teacherAgentService';
import db from '../../lib/db';
import { getTeacherIdentifierSet, isAssignmentForTeacher } from '../../utils/teacherUtils';
import AICopilotShell from '../common/AICopilotShell';

const buildTeacherWelcome = (teacherName, schoolName) => ({
  sender: 'agent',
  text: `### 👋 Welcome Teacher ${teacherName || ''}!
Ask or speak anything you need from your portal — whether checking student marks, finding missing grades, submitting scores to the Headteacher, or getting step-by-step guidance for **${schoolName || 'Your School'}**, I am ready to help on every screen.`,
  suggestions: [
    'What is my score entry progress?',
    'Which students are missing scores?',
    'How do I refer another school?',
    'Are my marks safely saved on this device?'
  ],
  actions: [
    { label: 'Score Entry', route: '/scores', icon: 'fa-pen-to-square' },
    { label: 'Class Remarks', route: '/class-remarks', icon: 'fa-clipboard-user' },
    { label: 'Refer a School', route: '/referrals', icon: 'fa-share-nodes' }
  ],
  source: 'offline'
});

const TeacherCopilotDrawer = () => {
  const { user } = useAuth();
  const location = useLocation();
  const [loading, setLoading] = useState(false);

  const isTeacher = user?.role === 'teacher' && !!user?.schoolId;

  const schoolInfo = useLiveQuery(
    () => (user?.schoolId ? db.schools.get(user.schoolId) : null),
    [user?.schoolId]
  );

  const [hasViewedBadge, setHasViewedBadge] = useState(() => {
    try {
      return sessionStorage.getItem('teacher_badge_cleared') === 'true';
    } catch {
      return false;
    }
  });

  const rawDraftScoresCount = useLiveQuery(
    async () => {
      if (!user?.id || !user?.schoolId) return 0;
      try {
        const sId = String(user.schoolId);
        const idTokens = await getTeacherIdentifierSet(user, db);
        const assigns = await db.teacherAssignments
          .filter(a => isAssignmentForTeacher(a, idTokens, user))
          .toArray();

        const classIds = new Set(assigns.map(a => Number(a.classId)));
        if (classIds.size === 0) return 0;

        return await db.scores
          .filter(
            s =>
              String(s.schoolId || s.school_id) === sId &&
              classIds.has(Number(s.classId)) &&
              (s.isSubmitted === 0 || s.isSubmitted === false)
          )
          .count();
      } catch {
        return 0;
      }
    },
    [user?.id, user?.schoolId]
  );

  const draftScoresCount = hasViewedBadge ? 0 : rawDraftScoresCount || 0;

  const sessionHistoryKey =
    user?.id && user?.schoolId ? `teacher_ai_chat_${user.schoolId}_${user.id}` : null;

  const [messages, setMessages] = useState(() => {
    if (sessionHistoryKey) {
      try {
        const saved = sessionStorage.getItem(sessionHistoryKey);
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      } catch (_) {}
    }
    return [buildTeacherWelcome(user?.fullName, null)];
  });

  // Sync welcome greeting once schoolInfo loads
  useEffect(() => {
    if (schoolInfo?.name || user?.fullName) {
      setMessages(prev => {
        if (prev.length === 1 && prev[0].sender === 'agent') {
          return [buildTeacherWelcome(user?.fullName, schoolInfo?.name)];
        }
        return prev;
      });
    }
  }, [schoolInfo?.name, user?.fullName]);

  // Persist active conversation within the current browser session
  useEffect(() => {
    if (!sessionHistoryKey) return;
    try {
      sessionStorage.setItem(sessionHistoryKey, JSON.stringify(messages.slice(-30)));
    } catch (_) {}
  }, [messages, sessionHistoryKey]);

  const handleBadgeViewed = useCallback(() => {
    setHasViewedBadge(true);
    try {
      sessionStorage.setItem('teacher_badge_cleared', 'true');
    } catch (_) {}
  }, []);

  const handleResetMessages = useCallback(() => {
    const fresh = [buildTeacherWelcome(user?.fullName, schoolInfo?.name)];
    setMessages(fresh);
    if (sessionHistoryKey) {
      try {
        sessionStorage.removeItem(sessionHistoryKey);
      } catch (_) {}
    }
  }, [user?.fullName, schoolInfo?.name, sessionHistoryKey]);

  const handleSend = useCallback(
    async (questionText) => {
      if (!questionText?.trim() || loading || !user?.schoolId) return;

      const userMessage = { sender: 'user', text: questionText.trim() };
      let historySnapshot = [];
      setMessages(prev => {
        historySnapshot = [...prev, userMessage];
        return historySnapshot;
      });
      setLoading(true);

      try {
        const response = await askTeacherAgent(questionText.trim(), user, {
          currentRoute: location.pathname,
          history: historySnapshot
        });
        setMessages(prev => [
          ...prev,
          {
            sender: 'agent',
            text: response.text,
            suggestions: response.suggestions,
            actions: response.actions || [],
            queryTimeMs: response.queryTimeMs,
            source: response.source || 'offline',
            provider: response.provider
          }
        ]);
      } catch (_) {
        setMessages(prev => [
          ...prev,
          {
            sender: 'agent',
            text: `### ⚠️ Could Not Retrieve Information\nWe were unable to load your class records right now. Your grades remain completely safe on this device. Please try asking again.`,
            suggestions: ['What is my score entry progress?', 'Show my assigned classes'],
            source: 'offline'
          }
        ]);
      } finally {
        setLoading(false);
      }
    },
    [loading, user, location.pathname]
  );

  if (!isTeacher) {
    return null;
  }

  return (
    <AICopilotShell
      roleType="teacher"
      title="Teacher Assistant"
      subtitle={`${user?.fullName || 'Teacher'} • ${schoolInfo?.name || 'Your School'}`}
      storageKey="teacher_copilot_icon_pos"
      badgeCount={draftScoresCount}
      onBadgeViewed={handleBadgeViewed}
      alertBanner={
        draftScoresCount > 0
          ? {
              icon: 'fa-floppy-disk',
              content: (
                <>
                  <strong>{draftScoresCount} draft mark(s)</strong> awaiting submission
                </>
              ),
              actionLabel: 'Inspect',
              onAction: () => handleSend('What is my score entry progress?')
            }
          : null
      }
      messages={messages}
      onResetMessages={handleResetMessages}
      onSendMessage={handleSend}
      loading={loading}
      loadingLabel="Checking your class records..."
      placeholder="Ask or speak about marks, students, or progress…"
    />
  );
};

export default TeacherCopilotDrawer;
