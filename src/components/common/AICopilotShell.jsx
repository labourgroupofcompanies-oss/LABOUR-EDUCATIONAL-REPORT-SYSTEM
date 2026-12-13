/**
 * AICopilotShell.jsx
 * ─────────────────────────────────────────────────────────────────────────────
 * Unified Responsive Chat & Voice UI Shell for Headteacher & Teacher Assistants.
 *
 * Features:
 *  - Dual-Mode Interface: Rich Markdown Chat + Hands-Free Conversational Voice Mode
 *  - Real-time Speech-to-Text interim transcript + Natural Text-to-Speech output
 *  - Screen-aware context strip & contextual quick prompts for all 18+ portal pages
 *  - Adaptive layout for every screen: Mobile Bottom Sheet (with visualViewport
 *    keyboard adaptation & swipe grabber), Tablet Drawer, and Expandable Desktop Panel
 * ─────────────────────────────────────────────────────────────────────────────
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import useDraggableButton from '../../hooks/useDraggableButton';
import useVoiceAssistant from '../../hooks/useVoiceAssistant';
import './aiCopilot.css';

/**
 * Clean Markdown renderer supporting tables, headings, links, inline code,
 * bold/italic text, and numbered/bulleted lists.
 */
export const renderCopilotMarkdown = (text, onNavigate) => {
  if (!text) return null;

  const lines = String(text).split('\n');
  const elements = [];
  let inTable = false;
  let tableRows = [];

  const renderBasicFormatting = (segmentText, keyPrefix) => {
    if (!segmentText) return segmentText;
    const tokenRegex = /(`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|_([^_]+)_)/g;
    const segments = [];
    let last = 0;
    let match;

    while ((match = tokenRegex.exec(segmentText)) !== null) {
      if (match.index > last) {
        const plain = segmentText.substring(last, match.index).replace(/[*#_`]/g, '');
        if (plain) segments.push(plain);
      }

      if (match[2]) {
        segments.push(
          <code
            key={`${keyPrefix}-c-${match.index}`}
            style={{
              background: '#f4f4f5',
              color: '#1d4ed8',
              padding: '1px 5px',
              borderRadius: '4px',
              fontSize: '0.86em',
              fontWeight: 600,
              fontFamily: 'monospace'
            }}
          >
            {match[2]}
          </code>
        );
      } else if (match[3]) {
        segments.push(
          <strong key={`${keyPrefix}-b-${match.index}`} style={{ fontWeight: 700, color: '#09090b' }}>
            {match[3].replace(/[*#_`]/g, '')}
          </strong>
        );
      } else if (match[4] || match[5]) {
        const italicContent = (match[4] || match[5]).replace(/[*#_`]/g, '');
        segments.push(
          <em key={`${keyPrefix}-i-${match.index}`} style={{ color: '#52525b' }}>
            {italicContent}
          </em>
        );
      }
      last = tokenRegex.lastIndex;
    }

    if (last < segmentText.length) {
      const remaining = segmentText.substring(last).replace(/[*#_`]/g, '');
      if (remaining) segments.push(remaining);
    }

    return segments.length > 0 ? segments : segmentText.replace(/[*#_`]/g, '');
  };

  const formatInline = (str) => {
    if (!str) return '';
    const parts = [];
    let idx = 0;
    const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
    let lastIndex = 0;
    let match;

    while ((match = linkRegex.exec(str)) !== null) {
      if (match.index > lastIndex) {
        parts.push(renderBasicFormatting(str.substring(lastIndex, match.index), idx++));
      }
      const label = match[1];
      const url = match[2];
      parts.push(
        <Link
          key={idx++}
          to={url}
          onClick={() => onNavigate?.(url)}
          style={{ color: '#2563eb', fontWeight: 700, textDecoration: 'underline' }}
        >
          {label}
        </Link>
      );
      lastIndex = linkRegex.lastIndex;
    }

    if (lastIndex < str.length) {
      parts.push(renderBasicFormatting(str.substring(lastIndex), idx++));
    }

    return parts.length > 0 ? parts : str;
  };

  const flushTable = (keyPrefix) => {
    if (tableRows.length > 0) {
      const headerLine = tableRows[0];
      const dataRows = tableRows.slice(2);
      elements.push(
        <div key={`${keyPrefix}-tbl`} className="aic-md-table-wrap">
          <table className="aic-md-table">
            <thead>
              <tr>
                {headerLine
                  .split('|')
                  .filter(c => c.trim())
                  .map((col, idx) => (
                    <th key={idx}>{formatInline(col.trim())}</th>
                  ))}
              </tr>
            </thead>
            <tbody>
              {dataRows.map((row, rIdx) => (
                <tr key={rIdx} style={{ background: rIdx % 2 === 0 ? '#ffffff' : '#fafafa' }}>
                  {row
                    .split('|')
                    .filter(c => c.trim())
                    .map((cell, cIdx) => (
                      <td key={cIdx}>{formatInline(cell.trim())}</td>
                    ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      tableRows = [];
    }
    inTable = false;
  };

  lines.forEach((line, index) => {
    const trimmed = line.trim();

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      inTable = true;
      tableRows.push(trimmed);
      return;
    } else if (inTable) {
      flushTable(index);
    }

    if (/^#{1,6}\s+/.test(trimmed)) {
      const level = trimmed.match(/^(#{1,6})\s+/)[1].length;
      const headingText = trimmed.replace(/^#{1,6}\s+/, '').replace(/^[*_]+|[*_]+$/g, '');
      elements.push(
        <div
          key={index}
          style={{
            margin: index === 0 ? '0 0 0.35rem' : '0.7rem 0 0.3rem',
            fontSize: level <= 3 ? '0.94rem' : '0.86rem',
            fontWeight: 800,
            fontFamily: 'Outfit, sans-serif',
            color: '#09090b',
            lineHeight: 1.3
          }}
        >
          {formatInline(headingText)}
        </div>
      );
      return;
    }

    if (/^[-•*]\s+/.test(trimmed)) {
      const listContent = trimmed.replace(/^[-•*]\s+/, '');
      elements.push(
        <div
          key={index}
          style={{ display: 'flex', gap: '7px', margin: '3px 0', fontSize: '0.83rem', lineHeight: 1.5, color: '#27272a' }}
        >
          <span style={{ color: '#2563eb', fontWeight: 800 }}>&bull;</span>
          <span style={{ flex: 1, minWidth: 0 }}>{formatInline(listContent)}</span>
        </div>
      );
      return;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const numberMatch = trimmed.match(/^(\d+)\.\s+/)[1];
      const listContent = trimmed.replace(/^\d+\.\s+/, '');
      elements.push(
        <div
          key={index}
          style={{ display: 'flex', gap: '7px', margin: '3px 0', fontSize: '0.83rem', lineHeight: 1.5, color: '#27272a' }}
        >
          <span style={{ color: '#2563eb', fontWeight: 800, minWidth: '16px' }}>{numberMatch}.</span>
          <span style={{ flex: 1, minWidth: 0 }}>{formatInline(listContent)}</span>
        </div>
      );
      return;
    }

    if (trimmed === '') {
      elements.push(<div key={index} style={{ height: '5px' }} />);
      return;
    }

    elements.push(
      <p key={index} style={{ margin: '3px 0', fontSize: '0.84rem', lineHeight: 1.54, color: '#18181b' }}>
        {formatInline(trimmed)}
      </p>
    );
  });

  if (inTable) {
    flushTable('end');
  }

  return elements;
};

/**
 * Resolve friendly screen label & tailored quick prompts for every portal screen
 */
export function getScreenContextMeta(pathname, role = 'headteacher') {
  const path = String(pathname || '/').toLowerCase();
  const isTeacher = role === 'teacher';

  if (path === '/' || path === '/dashboard') {
    return {
      screenName: 'Dashboard',
      icon: 'fa-chart-pie',
      prompts: isTeacher
        ? ['What is my score entry progress?', 'Which students are missing scores?', 'Show my assigned classes']
        : ['Score submission status', 'Class enrollment breakdown', 'Are report cards released?']
    };
  }
  if (path.startsWith('/setup')) {
    return {
      screenName: 'School Setup',
      icon: 'fa-sitemap',
      prompts: ['Auto-setup GES classes & subjects', 'List all classes & subjects', 'Help with this screen']
    };
  }
  if (path.startsWith('/learners')) {
    return {
      screenName: 'Learners',
      icon: 'fa-user-graduate',
      prompts: ['Class enrollment breakdown', 'Register a new learner', 'How do I upload students from Excel?']
    };
  }
  if (path.startsWith('/teachers')) {
    return {
      screenName: 'Teachers & Staff',
      icon: 'fa-chalkboard-user',
      prompts: ['Show teacher assignments', 'Register a new teacher', 'Who has not submitted scores?']
    };
  }
  if (path.startsWith('/scores')) {
    return {
      screenName: 'Score Entry',
      icon: 'fa-pen-to-square',
      prompts: isTeacher
        ? ['What is my score entry progress?', 'Which students are missing scores?', 'Help with this screen']
        : ['Score submission status', 'Which teachers have pending marks?', 'Help with this screen']
    };
  }
  if (path.startsWith('/all-scores') || path.startsWith('/score-diagnostic')) {
    return {
      screenName: path.startsWith('/score-diagnostic') ? 'Score Diagnostic' : 'Master Scores',
      icon: 'fa-list-check',
      prompts: ['Score submission status', 'Top performing students', 'Are report cards released?']
    };
  }
  if (path.startsWith('/class-remarks') || path.startsWith('/p-update')) {
    return {
      screenName: 'Class Remarks',
      icon: 'fa-clipboard-user',
      prompts: isTeacher
        ? ['Are teacher remarks completed?', 'Help with this screen', 'What is my score entry progress?']
        : ['Score submission status', 'Are report cards released?', 'Help with this screen']
    };
  }
  if (path.startsWith('/reports')) {
    return {
      screenName: 'Report Cards',
      icon: 'fa-file-lines',
      prompts: ['Are report cards released?', 'Release all report cards', 'How do I print broadsheets?']
    };
  }
  if (path.startsWith('/promotions')) {
    return {
      screenName: 'Promotions',
      icon: 'fa-graduation-cap',
      prompts: ['How do promotions work?', 'Class enrollment breakdown', 'Help with this screen']
    };
  }
  if (path.startsWith('/financials')) {
    return {
      screenName: 'Financials & Fees',
      icon: 'fa-coins',
      prompts: ['School wallet balance', 'Fee collection summary', 'Help with this screen']
    };
  }
  if (path.startsWith('/messages')) {
    return {
      screenName: 'Parent Messages',
      icon: 'fa-comments',
      prompts: ['Send announcement to parents', 'Reset a parent password', 'Help with this screen']
    };
  }
  if (path.startsWith('/recycle-bin')) {
    return {
      screenName: 'Recycle Bin',
      icon: 'fa-trash-arrow-up',
      prompts: ['What is in the Recycle Bin?', 'Restore deleted learner', 'Help with this screen']
    };
  }
  if (path.startsWith('/referrals')) {
    return {
      screenName: 'School Referrals',
      icon: 'fa-share-nodes',
      prompts: ['How do I refer another school?', 'Show my referral link']
    };
  }
  if (path.startsWith('/support') || path.startsWith('/manuals')) {
    return {
      screenName: path.startsWith('/support') ? 'Technical Support' : 'User Manuals',
      icon: 'fa-life-ring',
      prompts: ['Open a support ticket', 'How does offline sync work?', 'Help with this screen']
    };
  }
  if (path.startsWith('/settings')) {
    return {
      screenName: 'Settings',
      icon: 'fa-sliders',
      prompts: isTeacher
        ? ['Help with this screen', 'Show my assigned classes']
        : ['Set active term to Term 2', 'Update assessment weights', 'Help with this screen']
    };
  }

  return {
    screenName: 'Portal',
    icon: 'fa-compass',
    prompts: isTeacher
      ? ['What is my score entry progress?', 'Which students are missing scores?']
      : ['Score submission status', 'Class enrollment breakdown']
  };
}

const AICopilotShell = ({
  roleType = 'headteacher', // 'headteacher' | 'teacher'
  title = 'AI Assistant',
  subtitle = 'Private & Secure',
  storageKey = 'ai_copilot_pos',
  badgeCount = 0,
  onBadgeViewed,
  alertBanner = null, // { icon, text, actionLabel, onAction }
  messages = [],
  onResetMessages,
  onSendMessage,
  loading = false,
  loadingLabel = 'Analyzing records...',
  placeholder = 'Ask or tell me what to do...',
  renderActionCard = null // (message, idx) => ReactNode
}) => {
  const navigate = useNavigate();
  const location = useLocation();

  const [isOpen, setIsOpen] = useState(false);
  const [activeMode, setActiveMode] = useState('chat'); // 'chat' | 'voice'
  const [isExpanded, setIsExpanded] = useState(false);
  const [isMobileFull, setIsMobileFull] = useState(false);
  const [query, setQuery] = useState('');
  const [copiedIdx, setCopiedIdx] = useState(null);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [viewportHeight, setViewportHeight] = useState(null);

  const messagesEndRef = useRef(null);
  const textareaRef = useRef(null);
  const sheetTouchStartY = useRef(null);
  const lastSpokenCountRef = useRef(messages.length);

  // Floating launcher drag support
  const {
    buttonRef,
    position,
    isActivelyDragging,
    handleMouseDown,
    handleTouchStart,
    preventClickIfDragged
  } = useDraggableButton(storageKey);

  // Voice Input + Output engine
  const handleDictationResult = useCallback((spokenText) => {
    setQuery(prev => (prev ? `${prev.trim()} ${spokenText}` : spokenText));
  }, []);

  const handleVoiceConverseSubmit = useCallback((spokenText) => {
    if (spokenText.trim()) {
      onSendMessage?.(spokenText.trim(), { fromVoice: true });
    }
  }, [onSendMessage]);

  const {
    voiceInputSupported,
    voiceOutputSupported,
    isListening,
    interimTranscript,
    voiceError,
    setVoiceError,
    isSpeaking,
    speakingMessageId,
    autoSpeak,
    toggleAutoSpeak,
    startListening,
    stopListening,
    toggleDictation,
    speakText,
    stopSpeaking
  } = useVoiceAssistant({
    storagePrefix: storageKey,
    onFinalTranscript: handleDictationResult,
    onAutoSubmit: handleVoiceConverseSubmit
  });

  // Track online/offline state
  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  // Mobile Virtual Keyboard adaptation via visualViewport
  useEffect(() => {
    if (!isOpen || typeof window === 'undefined' || !window.visualViewport) {
      setViewportHeight(null);
      return;
    }
    const updateViewport = () => {
      if (window.innerWidth <= 768) {
        const vh = window.visualViewport.height;
        const isKeyboardOpen = window.innerHeight - vh > 110;
        setViewportHeight(isKeyboardOpen ? vh : null);
      } else {
        setViewportHeight(null);
      }
    };
    updateViewport();
    window.visualViewport.addEventListener('resize', updateViewport);
    return () => window.visualViewport.removeEventListener('resize', updateViewport);
  }, [isOpen]);

  // Listen for global header / shortcut open triggers
  useEffect(() => {
    const handleGlobalOpen = (evt) => {
      const requestedMode = evt?.detail?.mode;
      setIsOpen(true);
      onBadgeViewed?.();
      if (requestedMode === 'voice') {
        setActiveMode('voice');
        setTimeout(() => startListening('converse'), 180);
      } else if (requestedMode === 'chat') {
        setActiveMode('chat');
      }
    };
    window.addEventListener('open-ai-copilot', handleGlobalOpen);
    return () => window.removeEventListener('open-ai-copilot', handleGlobalOpen);
  }, [onBadgeViewed, startListening]);

  // Escape key closes drawer
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        stopListening(true);
        stopSpeaking();
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, stopListening, stopSpeaking]);

  // Auto-scroll chat feed when new messages arrive
  useEffect(() => {
    if (isOpen && activeMode === 'chat') {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, loading, isOpen, activeMode]);

  // Auto-resize textarea height
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [query]);

  // Auto-speak new AI replies when in Voice Mode or when Auto-Speak is enabled
  useEffect(() => {
    if (messages.length > lastSpokenCountRef.current) {
      const newest = messages[messages.length - 1];
      const newestIdx = messages.length - 1;
      if (newest?.sender === 'agent' && (activeMode === 'voice' || autoSpeak)) {
        speakText(newest.text, `msg-${newestIdx}`);
      }
    }
    lastSpokenCountRef.current = messages.length;
  }, [messages, activeMode, autoSpeak, speakText]);

  const openPanel = (mode = 'chat') => {
    setIsOpen(true);
    setActiveMode(mode);
    onBadgeViewed?.();
  };

  const closePanel = () => {
    stopListening(true);
    stopSpeaking();
    setIsOpen(false);
  };

  const handleSubmit = (customPrompt) => {
    const textToSend = typeof customPrompt === 'string' ? customPrompt : query;
    if (!textToSend.trim() || loading) return;
    if (isListening) stopListening(true);
    stopSpeaking();
    onSendMessage?.(textToSend.trim());
    if (typeof customPrompt !== 'string') {
      setQuery('');
    }
  };

  const handleRouteNavigate = (route) => {
    if (!route) return;
    navigate(route);
    // On mobile screens, collapse sheet so user immediately sees the destination screen;
    // on desktop/tablet, keep drawer open beside the workspace!
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setIsOpen(false);
    }
  };

  const handleCopyMessage = async (text, idx) => {
    try {
      const clean = String(text || '').replace(/[#*`]/g, '');
      await navigator.clipboard.writeText(clean);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx(null), 1600);
    } catch (_) {}
  };

  const switchMode = (nextMode) => {
    setVoiceError('');
    if (nextMode === 'voice') {
      if (isListening) stopListening(true);
      setActiveMode('voice');
    } else {
      if (isListening) stopListening(true);
      setActiveMode('chat');
    }
  };

  const screenMeta = getScreenContextMeta(location.pathname, roleType);
  const latestAgentMessage = [...messages].reverse().find(m => m.sender === 'agent');
  const latestAgentIdx = messages.lastIndexOf(latestAgentMessage);

  // Voice Mode status state
  const voiceOrbState = isListening
    ? 'is-listening'
    : loading
      ? 'is-thinking'
      : isSpeaking
        ? 'is-speaking'
        : 'is-idle';

  return (
    <>
      {/* ── Draggable Floating AI Launcher Button ── */}
      <div
        ref={buttonRef}
        className="aic-launcher-wrap no-print"
        style={
          position
            ? {
                left: `${position.x}px`,
                top: `${position.y}px`,
                bottom: 'auto',
                right: 'auto'
              }
            : undefined
        }
        onMouseDown={handleMouseDown}
        onTouchStart={handleTouchStart}
      >
        <button
          type="button"
          className={`aic-launcher-btn ${isActivelyDragging ? 'is-dragging' : ''} ${
            isListening || isSpeaking ? 'is-voice-live' : ''
          }`}
          onClick={(e) => {
            if (preventClickIfDragged(e)) return;
            if (isOpen) {
              closePanel();
            } else {
              openPanel(activeMode);
            }
          }}
          title={`${title} — Tap to open, drag to reposition`}
          aria-label={`Open ${title}`}
        >
          <i className={`fas ${isListening ? 'fa-microphone-lines' : 'fa-wand-magic-sparkles'}`} />

          {badgeCount > 0 && !isOpen && (
            <span className="aic-launcher-badge">
              {badgeCount > 99 ? '99+' : badgeCount}
            </span>
          )}

          <span
            className={`aic-launcher-status-dot ${isOnline ? '' : 'offline'}`}
            title={isOnline ? 'AI & Local Records Ready' : 'Offline Mode — Local School Records Ready'}
          />
        </button>
      </div>

      {/* ── Responsive Slide-Over / Mobile Bottom Sheet ── */}
      {isOpen && (
        <div
          className="aic-backdrop no-print"
          onClick={(e) => {
            if (e.target === e.currentTarget) closePanel();
          }}
        >
          <aside
            className={`aic-panel ${isExpanded ? 'is-expanded' : ''} ${
              isMobileFull || viewportHeight ? 'is-mobile-full' : ''
            }`}
            style={viewportHeight ? { height: `${viewportHeight}px` } : undefined}
            aria-label={title}
          >
            {/* Mobile Sheet Swipe/Tap Grabber */}
            <div
              className="aic-sheet-grabber"
              onClick={() => setIsMobileFull(prev => !prev)}
              onTouchStart={(e) => {
                sheetTouchStartY.current = e.touches?.[0]?.clientY ?? null;
              }}
              onTouchEnd={(e) => {
                const startY = sheetTouchStartY.current;
                const endY = e.changedTouches?.[0]?.clientY ?? null;
                if (startY !== null && endY !== null) {
                  const deltaY = endY - startY;
                  if (deltaY > 65) {
                    closePanel();
                  } else if (deltaY < -45) {
                    setIsMobileFull(true);
                  }
                }
                sheetTouchStartY.current = null;
              }}
              title="Swipe down to close or tap to toggle full screen"
            >
              <div className="aic-sheet-grabber-bar" />
            </div>

            {/* ── Header ── */}
            <header className="aic-header">
              <div className="aic-header-top">
                <div className="aic-brand">
                  <div className="aic-brand-icon">
                    <i className="fas fa-wand-magic-sparkles" />
                  </div>
                  <div className="aic-brand-text">
                    <h3 className="aic-brand-title">{title}</h3>
                    <div className="aic-brand-sub">
                      <span className={`aic-brand-dot ${isOnline ? '' : 'offline'}`} />
                      <span>
                        {subtitle} &bull; {isOnline ? 'Cloud + Local' : 'Offline Ready'}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="aic-header-tools">
                  {voiceOutputSupported && (
                    <button
                      type="button"
                      className={`aic-icon-btn ${autoSpeak || isSpeaking ? 'active' : ''}`}
                      onClick={() => {
                        if (isSpeaking) {
                          stopSpeaking();
                        } else {
                          toggleAutoSpeak();
                        }
                      }}
                      title={
                        isSpeaking
                          ? 'Stop voice playback'
                          : autoSpeak
                            ? 'Voice replies ON (tap to mute)'
                            : 'Enable automatic voice replies'
                      }
                      aria-label="Toggle voice replies"
                    >
                      <i className={`fas ${autoSpeak || isSpeaking ? 'fa-volume-high' : 'fa-volume-off'}`} />
                    </button>
                  )}

                  <button
                    type="button"
                    className={`aic-icon-btn aic-expand-desktop-btn ${isExpanded ? 'active' : ''}`}
                    onClick={() => setIsExpanded(prev => !prev)}
                    title={isExpanded ? 'Compact panel width' : 'Expand panel width'}
                    aria-label="Toggle panel width"
                  >
                    <i className={`fas ${isExpanded ? 'fa-compress' : 'fa-expand'}`} />
                  </button>

                  <button
                    type="button"
                    className="aic-icon-btn"
                    onClick={() => {
                      stopSpeaking();
                      onResetMessages?.();
                    }}
                    title="Reset conversation"
                    aria-label="Reset conversation"
                  >
                    <i className="fas fa-rotate-left" />
                  </button>

                  <button
                    type="button"
                    className="aic-icon-btn"
                    onClick={closePanel}
                    title="Close assistant"
                    aria-label="Close assistant"
                  >
                    <i className="fas fa-times" />
                  </button>
                </div>
              </div>

              {/* Mode Switcher (Chat vs Voice) + Live Screen Context Pill */}
              <div className="aic-header-bottom">
                <div className="aic-mode-tabs" role="tablist" aria-label="Assistant mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMode === 'chat'}
                    className={`aic-mode-tab ${activeMode === 'chat' ? 'active' : ''}`}
                    onClick={() => switchMode('chat')}
                  >
                    <i className="fas fa-message" style={{ fontSize: '0.7rem' }} />
                    <span>Chat</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMode === 'voice'}
                    className={`aic-mode-tab ${activeMode === 'voice' ? 'active' : ''}`}
                    onClick={() => switchMode('voice')}
                  >
                    <i className="fas fa-microphone-lines" style={{ fontSize: '0.72rem' }} />
                    <span>Voice</span>
                  </button>
                </div>

                <button
                  type="button"
                  className="aic-screen-pill"
                  onClick={() => {
                    if (activeMode !== 'chat') setActiveMode('chat');
                    handleSubmit('Help with this screen');
                  }}
                  title={`Viewing ${screenMeta.screenName} — Tap for help with this screen`}
                >
                  <i className={`fas ${screenMeta.icon}`} style={{ color: '#60a5fa' }} />
                  <span>{screenMeta.screenName}</span>
                </button>
              </div>
            </header>

            {/* Optional Contextual Alert Banner (Unreleased Reports / Draft Marks) */}
            {alertBanner && (
              <div className="aic-alert-banner">
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 }}>
                  <i className={`fas ${alertBanner.icon || 'fa-bell'}`} style={{ color: '#f59e0b' }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {alertBanner.content}
                  </span>
                </div>
                {alertBanner.actionLabel && (
                  <button
                    type="button"
                    className="aic-alert-btn"
                    onClick={() => {
                      if (activeMode !== 'chat') setActiveMode('chat');
                      alertBanner.onAction?.();
                    }}
                  >
                    {alertBanner.actionLabel}
                  </button>
                )}
              </div>
            )}

            {/* Screen-Aware Quick Prompts Strip */}
            {activeMode === 'chat' && screenMeta.prompts?.length > 0 && (
              <div className="aic-context-rail" aria-label="Quick prompts for current screen">
                {screenMeta.prompts.map((promptText, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="aic-context-chip"
                    onClick={() => handleSubmit(promptText)}
                    disabled={loading}
                  >
                    <i className="fas fa-bolt" style={{ color: '#2563eb', fontSize: '0.64rem' }} />
                    <span>{promptText}</span>
                  </button>
                ))}
              </div>
            )}

            {/* ═══════════════════════════════════════════════════════════════
                MODE 1: INTERACTIVE CHAT VIEW
               ═══════════════════════════════════════════════════════════════ */}
            {activeMode === 'chat' ? (
              <>
                <div className="aic-feed">
                  {messages.map((m, idx) => {
                    const msgSpeakId = `msg-${idx}`;
                    const isThisSpeaking = isSpeaking && speakingMessageId === msgSpeakId;

                    return (
                      <div key={idx} className="aic-msg-group">
                        <div className={`aic-msg-row ${m.sender === 'user' ? 'is-user' : 'is-agent'}`}>
                          {m.sender === 'agent' && (
                            <div className="aic-msg-avatar" aria-hidden="true">
                              <i className="fas fa-wand-magic-sparkles" />
                            </div>
                          )}

                          <div className={`aic-bubble ${m.sender === 'user' ? 'is-user' : 'is-agent'}`}>
                            {m.sender === 'user' ? (
                              <span style={{ whiteSpace: 'pre-wrap' }}>{m.text}</span>
                            ) : (
                              renderCopilotMarkdown(m.text, handleRouteNavigate)
                            )}
                          </div>
                        </div>

                        {/* Safe Proposed Action Confirmation Card (Headteacher Actions) */}
                        {renderActionCard && renderActionCard(m, idx)}

                        {/* Agent Message Footer: Source Badge + Read Aloud + Copy */}
                        {m.sender === 'agent' && (
                          <div className="aic-msg-meta">
                            <span className="aic-msg-source">
                              {m.source === 'security'
                                ? '🛡️ Security Guardrail'
                                : m.source === 'cloud' || m.source === 'gemini'
                                  ? `✨ ${m.provider ? `${m.provider} ` : ''}AI Assistant`
                                  : '⚡ Verified School Records'}
                            </span>

                            <div className="aic-msg-tools">
                              {voiceOutputSupported && (
                                <button
                                  type="button"
                                  className={`aic-msg-tool-btn ${isThisSpeaking ? 'is-speaking' : ''}`}
                                  onClick={() => speakText(m.text, msgSpeakId)}
                                  title={isThisSpeaking ? 'Stop reading aloud' : 'Listen to this response'}
                                >
                                  <i className={`fas ${isThisSpeaking ? 'fa-stop' : 'fa-volume-high'}`} />
                                  <span>{isThisSpeaking ? 'Stop' : 'Listen'}</span>
                                </button>
                              )}

                              <button
                                type="button"
                                className="aic-msg-tool-btn"
                                onClick={() => handleCopyMessage(m.text, idx)}
                                title="Copy response text"
                              >
                                <i className={`fas ${copiedIdx === idx ? 'fa-check' : 'fa-copy'}`} />
                                <span>{copiedIdx === idx ? 'Copied' : 'Copy'}</span>
                              </button>
                            </div>
                          </div>
                        )}

                        {/* Quick Navigation Buttons */}
                        {m.actions && m.actions.length > 0 && (
                          <div className="aic-actions-row">
                            {m.actions.map((act, actIdx) => (
                              <button
                                key={actIdx}
                                type="button"
                                className="aic-nav-pill"
                                onClick={() => handleRouteNavigate(act.route)}
                              >
                                {act.icon && <i className={`fas ${act.icon}`} style={{ fontSize: '0.73rem' }} />}
                                <span>{act.label}</span>
                                <i className="fas fa-arrow-right" style={{ fontSize: '0.62rem', opacity: 0.8 }} />
                              </button>
                            ))}
                          </div>
                        )}

                        {/* Follow-up Suggestion Chips */}
                        {m.suggestions && m.suggestions.length > 0 && idx === messages.length - 1 && !loading && (
                          <div className="aic-suggestions-wrap">
                            {m.suggestions.map((s, sIdx) => (
                              <button
                                key={sIdx}
                                type="button"
                                className="aic-suggestion-chip"
                                onClick={() => handleSubmit(s)}
                              >
                                {s}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {loading && (
                    <div className="aic-msg-row is-agent">
                      <div className="aic-msg-avatar" aria-hidden="true">
                        <i className="fas fa-wand-magic-sparkles" />
                      </div>
                      <div className="aic-typing-bubble">
                        <div className="aic-typing-dots">
                          <span />
                          <span />
                          <span />
                        </div>
                        <span>{loadingLabel}</span>
                      </div>
                    </div>
                  )}

                  <div ref={messagesEndRef} />
                </div>

                {/* ── Multi-Modal Chat & Voice Composer ── */}
                <div className="aic-composer-area">
                  {voiceError && (
                    <div className="aic-voice-error">
                      <span>{voiceError}</span>
                      <button
                        type="button"
                        onClick={() => setVoiceError('')}
                        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontWeight: 800 }}
                        aria-label="Dismiss voice notice"
                      >
                        &times;
                      </button>
                    </div>
                  )}

                  {isListening && (
                    <div className="aic-dictation-bar">
                      <div className="aic-mini-eq" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                        <span />
                      </div>
                      <div className="aic-dictation-text">
                        {interimTranscript || 'Listening… Speak clearly now'}
                      </div>
                      <button
                        type="button"
                        onClick={() => stopListening(true)}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: '#6b7280',
                          fontSize: '0.72rem',
                          fontWeight: 700,
                          cursor: 'pointer'
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => stopListening(false)}
                        style={{
                          background: '#10b981',
                          color: '#ffffff',
                          border: 'none',
                          borderRadius: '6px',
                          padding: '3px 8px',
                          fontSize: '0.72rem',
                          fontWeight: 800,
                          cursor: 'pointer'
                        }}
                      >
                        Done
                      </button>
                    </div>
                  )}

                  <form
                    className="aic-composer-box"
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleSubmit();
                    }}
                  >
                    <textarea
                      ref={textareaRef}
                      rows={1}
                      className="aic-textarea"
                      placeholder={isListening ? 'Listening to your voice…' : placeholder}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          const isMobileScreen = typeof window !== 'undefined' && window.innerWidth <= 768;
                          if (!isMobileScreen) {
                            e.preventDefault();
                            handleSubmit();
                          }
                        }
                      }}
                    />

                    <div className="aic-composer-actions">
                      {voiceInputSupported && (
                        <button
                          type="button"
                          onClick={toggleDictation}
                          className={`aic-action-btn aic-mic-btn ${isListening ? 'is-listening' : ''}`}
                          title={isListening ? 'Finish voice dictation' : 'Dictate by voice'}
                          aria-label={isListening ? 'Stop voice dictation' : 'Start voice dictation'}
                        >
                          <i className={`fas ${isListening ? 'fa-stop' : 'fa-microphone'}`} />
                        </button>
                      )}

                      {!query.trim() && !isListening && voiceInputSupported ? (
                        <button
                          type="button"
                          onClick={() => {
                            switchMode('voice');
                            setTimeout(() => startListening('converse'), 120);
                          }}
                          className="aic-action-btn aic-send-btn"
                          title="Start hands-free Voice Mode"
                          aria-label="Start hands-free Voice Mode"
                        >
                          <i className="fas fa-microphone-lines" />
                        </button>
                      ) : (
                        <button
                          type="submit"
                          disabled={!query.trim() || loading}
                          className="aic-action-btn aic-send-btn"
                          title="Send message"
                          aria-label="Send message"
                        >
                          <i className="fas fa-paper-plane" style={{ fontSize: '0.82rem' }} />
                        </button>
                      )}
                    </div>
                  </form>
                </div>
              </>
            ) : (
              /* ═══════════════════════════════════════════════════════════════
                  MODE 2: DEDICATED HANDS-FREE CONVERSATIONAL VOICE UI
                 ═══════════════════════════════════════════════════════════════ */
              <div className="aic-voice-stage">
                <div className="aic-voice-hero">
                  <div className={`aic-orb-container ${voiceOrbState}`}>
                    <div className="aic-orb-ring aic-orb-ring-1" />
                    <div className="aic-orb-ring aic-orb-ring-2" />

                    <button
                      type="button"
                      className="aic-orb-core"
                      onClick={() => {
                        if (isListening) {
                          stopListening(false);
                        } else if (isSpeaking) {
                          stopSpeaking();
                          startListening('converse');
                        } else if (!loading) {
                          startListening('converse');
                        }
                      }}
                      aria-label={isListening ? 'Finish speaking' : 'Tap to speak'}
                    >
                      {isListening || isSpeaking ? (
                        <div className="aic-orb-eq">
                          <span />
                          <span />
                          <span />
                          <span />
                          <span />
                        </div>
                      ) : loading ? (
                        <i className="fas fa-circle-notch fa-spin" style={{ fontSize: '1.75rem' }} />
                      ) : (
                        <i className="fas fa-microphone" style={{ fontSize: '1.85rem' }} />
                      )}
                    </button>
                  </div>

                  <div>
                    <h4 className="aic-voice-status-title">
                      {isListening
                        ? 'Listening…'
                        : loading
                          ? loadingLabel
                          : isSpeaking
                            ? 'Speaking Response…'
                            : 'Tap the Mic to Speak'}
                    </h4>
                    <p className="aic-voice-status-sub">
                      {isListening
                        ? 'Speak naturally — your request sends automatically when you pause.'
                        : isSpeaking
                          ? 'Tap the orb anytime to interrupt and ask a follow-up.'
                          : !voiceInputSupported
                            ? 'Voice microphone requires Chrome, Edge, or Safari. You can still tap any prompt below and hear spoken answers!'
                            : `Ask about ${screenMeta.screenName} or tell me what task to run.`}
                    </p>
                  </div>
                </div>

                {/* Live Transcript / Error / Latest Response & Action Confirmation */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', width: '100%' }}>
                  {voiceError && (
                    <div className="aic-voice-error">
                      <span>{voiceError}</span>
                      <button
                        type="button"
                        onClick={() => setVoiceError('')}
                        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontWeight: 800 }}
                      >
                        &times;
                      </button>
                    </div>
                  )}

                  {isListening && interimTranscript && (
                    <div className="aic-voice-transcript-live">
                      &ldquo;{interimTranscript}&rdquo;
                    </div>
                  )}

                  {!isListening && latestAgentMessage && (
                    <div className="aic-voice-card">
                      {renderCopilotMarkdown(latestAgentMessage.text, handleRouteNavigate)}

                      {renderActionCard && (
                        <div style={{ marginTop: '0.6rem' }}>
                          {renderActionCard(latestAgentMessage, latestAgentIdx, true)}
                        </div>
                      )}

                      {latestAgentMessage.actions?.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '0.65rem' }}>
                          {latestAgentMessage.actions.map((act, actIdx) => (
                            <button
                              key={actIdx}
                              type="button"
                              className="aic-nav-pill"
                              onClick={() => handleRouteNavigate(act.route)}
                            >
                              {act.icon && <i className={`fas ${act.icon}`} style={{ fontSize: '0.73rem' }} />}
                              <span>{act.label}</span>
                              <i className="fas fa-arrow-right" style={{ fontSize: '0.62rem' }} />
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {!isListening && !loading && screenMeta.prompts?.length > 0 && (
                    <div className="aic-voice-prompts">
                      {screenMeta.prompts.slice(0, 3).map((p, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className="aic-context-chip"
                          onClick={() => onSendMessage?.(p, { fromVoice: true })}
                        >
                          <i className="fas fa-comment-dots" style={{ color: '#2563eb' }} />
                          <span>&ldquo;{p}&rdquo;</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Bottom Voice Controls Dock */}
                <div className="aic-voice-dock">
                  <button
                    type="button"
                    className="aic-dock-secondary"
                    onClick={() => switchMode('chat')}
                    title="Switch to text chat"
                    aria-label="Switch to text chat"
                  >
                    <i className="fas fa-keyboard" />
                  </button>

                  {voiceInputSupported ? (
                    <button
                      type="button"
                      className={`aic-dock-primary ${isListening ? 'is-listening' : ''}`}
                      disabled={loading}
                      onClick={() => {
                        if (isListening) {
                          stopListening(false);
                        } else {
                          startListening('converse');
                        }
                      }}
                      title={isListening ? 'Finish & send' : 'Start speaking'}
                      aria-label={isListening ? 'Finish and send voice query' : 'Start speaking'}
                    >
                      <i className={`fas ${isListening ? 'fa-check' : 'fa-microphone'}`} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="aic-dock-primary"
                      onClick={() => switchMode('chat')}
                      title="Open text chat"
                    >
                      <i className="fas fa-message" />
                    </button>
                  )}

                  <button
                    type="button"
                    className={`aic-dock-secondary ${isSpeaking ? 'active' : ''}`}
                    onClick={() => {
                      if (isSpeaking) {
                        stopSpeaking();
                      } else if (latestAgentMessage?.text) {
                        speakText(latestAgentMessage.text, `msg-${latestAgentIdx}`);
                      }
                    }}
                    title={isSpeaking ? 'Stop speaking' : 'Replay last response'}
                    aria-label={isSpeaking ? 'Stop speaking' : 'Replay last response'}
                  >
                    <i className={`fas ${isSpeaking ? 'fa-volume-xmark' : 'fa-volume-high'}`} />
                  </button>
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </>
  );
};

export default AICopilotShell;
