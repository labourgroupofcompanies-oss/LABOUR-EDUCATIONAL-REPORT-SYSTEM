import React, { useState, useEffect, useCallback } from 'react';
import { useLocation } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAuth } from '../../store/AuthContext';
import {
  askRealHeadteacherAI,
  describeProposedAction,
  executeProposedAction
} from '../../services/headteacherAIActionService';
import db from '../../lib/db';
import AICopilotShell from '../common/AICopilotShell';

const buildWelcomeMessage = (schoolName) => ({
  sender: 'agent',
  text: `### 👋 Hello Headteacher!
Tell me or speak what you want done for **${schoolName || 'Your School'}** — I work across every screen in your portal and can manage classes, subjects, learners, teachers, report releases, promotions, parent broadcasts, Recycle Bin recovery, and live school analytics safely.`,
  suggestions: [
    'Auto-setup GES classes & subjects',
    'Register Kwame Mensah, male, in Basic 4',
    'Set active term to Term 2',
    'Score submission status'
  ],
  actions: [
    { label: 'Learners', route: '/learners', icon: 'fa-user-graduate' },
    { label: 'Teachers', route: '/teachers', icon: 'fa-chalkboard-user' },
    { label: 'Report Cards', route: '/reports', icon: 'fa-file-lines' }
  ],
  queryTimeMs: 8,
  source: 'offline'
});

const HeadteacherCopilotDrawer = () => {
  const { user } = useAuth();
  const location = useLocation();
  const [loading, setLoading] = useState(false);
  const [executingIdx, setExecutingIdx] = useState(null);

  const isHeadteacher =
    (user?.role === 'super_admin' ||
      user?.isImpersonating ||
      user?.role === 'headteacher' ||
      user?.role === 'admin') &&
    !!user?.schoolId;

  const schoolInfo = useLiveQuery(
    () => (user?.schoolId ? db.schools.get(user.schoolId) : null),
    [user?.schoolId]
  );

  const [hasViewedBadge, setHasViewedBadge] = useState(() => {
    try {
      return sessionStorage.getItem('ht_badge_cleared') === 'true';
    } catch {
      return false;
    }
  });

  const rawUnreleasedReports = useLiveQuery(
    async () => {
      if (!user?.schoolId) return 0;
      try {
        const sId = String(user.schoolId);
        return await db.reportSummaries
          .filter(
            r =>
              String(r.schoolId || r.school_id) === sId &&
              (r.isReleased === 0 || r.isReleased === false)
          )
          .count();
      } catch {
        return 0;
      }
    },
    [user?.schoolId]
  );

  const unreleasedReports = hasViewedBadge ? 0 : rawUnreleasedReports || 0;

  const sessionHistoryKey = user?.schoolId ? `ht_ai_chat_${user.schoolId}` : null;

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
    return [buildWelcomeMessage(null)];
  });

  // Refresh welcome message school name once schoolInfo loads from Dexie
  useEffect(() => {
    if (schoolInfo?.name) {
      setMessages(prev => {
        if (prev.length === 1 && prev[0].sender === 'agent') {
          return [buildWelcomeMessage(schoolInfo.name)];
        }
        return prev;
      });
    }
  }, [schoolInfo?.name]);

  // Persist active conversation across refreshes within the browser session
  useEffect(() => {
    if (!sessionHistoryKey) return;
    try {
      sessionStorage.setItem(sessionHistoryKey, JSON.stringify(messages.slice(-30)));
    } catch (_) {}
  }, [messages, sessionHistoryKey]);

  const handleBadgeViewed = useCallback(() => {
    setHasViewedBadge(true);
    try {
      sessionStorage.setItem('ht_badge_cleared', 'true');
    } catch (_) {}
  }, []);

  const handleResetMessages = useCallback(() => {
    const fresh = [buildWelcomeMessage(schoolInfo?.name)];
    setMessages(fresh);
    if (sessionHistoryKey) {
      try {
        sessionStorage.removeItem(sessionHistoryKey);
      } catch (_) {}
    }
  }, [schoolInfo?.name, sessionHistoryKey]);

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
        const response = await askRealHeadteacherAI(questionText.trim(), user.schoolId, {
          currentRoute: location.pathname,
          history: historySnapshot
        });
        setMessages(prev => [
          ...prev,
          {
            sender: 'agent',
            text: response.text,
            proposedAction: response.proposedAction || null,
            actionStatus: response.proposedAction ? 'pending' : null,
            suggestions: response.suggestions,
            actions: response.actions || [],
            queryTimeMs: response.queryTimeMs,
            source: response.source
          }
        ]);
      } catch (_) {
        setMessages(prev => [
          ...prev,
          {
            sender: 'agent',
            text: `### ⚠️ Could Not Complete Request\nWe were unable to reach the AI right now. Your school records remain completely safe. Please check your connection and try again.`,
            suggestions: [
              'Score submission status',
              'Class enrollment breakdown',
              'Are report cards released?'
            ],
            source: 'offline'
          }
        ]);
      } finally {
        setLoading(false);
      }
    },
    [loading, user?.schoolId, location.pathname]
  );

  const handleConfirmAction = async (msgIdx, proposedAction) => {
    if (!proposedAction || executingIdx !== null || !user?.schoolId) return;
    setExecutingIdx(msgIdx);
    try {
      const result = await executeProposedAction(proposedAction, user.schoolId, user);
      setMessages(prev => {
        const next = prev.map((m, i) =>
          i === msgIdx ? { ...m, actionStatus: result.success ? 'done' : 'failed' } : m
        );
        next.push({
          sender: 'agent',
          text: result.message,
          actions: result.actions || [],
          source: 'action'
        });
        return next;
      });
    } catch (err) {
      setMessages(prev => {
        const next = prev.map((m, i) => (i === msgIdx ? { ...m, actionStatus: 'failed' } : m));
        next.push({
          sender: 'agent',
          text: `⚠️ Could not save this change: ${err.message || 'Please try again.'}`,
          source: 'action'
        });
        return next;
      });
    } finally {
      setExecutingIdx(null);
    }
  };

  const handleCancelAction = (msgIdx) => {
    setMessages(prev =>
      prev.map((m, i) => (i === msgIdx ? { ...m, actionStatus: 'cancelled' } : m))
    );
  };

  const renderActionCard = (m, idx, isInVoiceCard = false) => {
    if (!m?.proposedAction) return null;
    const preview = describeProposedAction(m.proposedAction);
    if (!preview) return null;

    const isBusy = executingIdx === idx;
    const status = m.actionStatus;

    return (
      <div
        className={isInVoiceCard ? '' : 'aic-confirm-card'}
        style={{
          border: `1.5px solid ${
            status === 'done'
              ? '#10B981'
              : status === 'cancelled'
                ? '#E4E4E7'
                : preview.isDestructive
                  ? '#DC2626'
                  : '#2563EB'
          }`,
          borderRadius: '14px',
          padding: '0.85rem 0.95rem',
          background: '#FFFFFF'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0.5rem' }}>
          <div
            style={{
              width: '28px',
              height: '28px',
              borderRadius: '8px',
              background: `${preview.color}18`,
              color: preview.color,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '0.8rem',
              flexShrink: 0
            }}
          >
            <i className={`fas ${preview.icon}`} />
          </div>
          <div style={{ fontWeight: 800, fontSize: '0.84rem', color: '#09090b', flex: 1 }}>
            {preview.title}
          </div>
          {status === 'done' && (
            <span
              style={{
                fontSize: '0.68rem',
                fontWeight: 800,
                color: '#047857',
                background: '#ECFDF5',
                padding: '2px 8px',
                borderRadius: '999px'
              }}
            >
              Saved ✓
            </span>
          )}
          {status === 'cancelled' && (
            <span
              style={{
                fontSize: '0.68rem',
                fontWeight: 700,
                color: '#71717a',
                background: '#F4F4F5',
                padding: '2px 8px',
                borderRadius: '999px'
              }}
            >
              Cancelled
            </span>
          )}
        </div>

        <ul
          style={{
            margin: '0 0 0.7rem 0',
            paddingLeft: '1.1rem',
            fontSize: '0.78rem',
            color: '#3F3F46',
            lineHeight: 1.48
          }}
        >
          {preview.details.map((line, dIdx) => (
            <li key={dIdx}>{line}</li>
          ))}
        </ul>

        {status === 'pending' && (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleConfirmAction(idx, m.proposedAction)}
              style={{
                flex: 1,
                minWidth: '135px',
                padding: '0.55rem 0.9rem',
                borderRadius: '9px',
                background: preview.isDestructive ? '#DC2626' : '#2563EB',
                color: '#FFFFFF',
                border: 'none',
                fontWeight: 800,
                fontSize: '0.8rem',
                cursor: isBusy ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                fontFamily: 'inherit'
              }}
            >
              <i
                className={`fas ${
                  isBusy
                    ? 'fa-spinner fa-spin'
                    : preview.isDestructive
                      ? 'fa-trash-can'
                      : 'fa-check'
                }`}
              />
              <span>
                {isBusy
                  ? preview.isDestructive
                    ? 'Deleting…'
                    : 'Saving…'
                  : preview.isDestructive
                    ? 'Confirm Delete'
                    : 'Confirm & Save'}
              </span>
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleCancelAction(idx)}
              style={{
                padding: '0.55rem 0.85rem',
                borderRadius: '9px',
                background: '#F4F4F5',
                color: '#52525B',
                border: '1px solid #E4E4E7',
                fontWeight: 700,
                fontSize: '0.78rem',
                cursor: isBusy ? 'not-allowed' : 'pointer',
                fontFamily: 'inherit'
              }}
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    );
  };

  if (!isHeadteacher) {
    return null;
  }

  return (
    <AICopilotShell
      roleType="headteacher"
      title="Headteacher Assistant"
      subtitle={schoolInfo?.name || 'School Operations'}
      storageKey="ht_copilot_icon_pos"
      badgeCount={unreleasedReports}
      onBadgeViewed={handleBadgeViewed}
      alertBanner={
        unreleasedReports > 0
          ? {
              icon: 'fa-clipboard-check',
              content: (
                <>
                  <strong>{unreleasedReports} report card(s)</strong> awaiting release
                </>
              ),
              actionLabel: 'Inspect',
              onAction: () => handleSend('Are report cards released?')
            }
          : null
      }
      messages={messages}
      onResetMessages={handleResetMessages}
      onSendMessage={handleSend}
      loading={loading}
      loadingLabel="Analyzing school records..."
      placeholder="Ask or tell me what to do (e.g. Register Kwame in Basic 4)…"
      renderActionCard={renderActionCard}
    />
  );
};

export default HeadteacherCopilotDrawer;
