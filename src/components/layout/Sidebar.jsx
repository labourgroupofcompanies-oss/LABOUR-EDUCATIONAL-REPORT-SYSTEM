import React, { useState, useEffect } from 'react';
import { NavLink, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../store/AuthContext';
import { useSyncEngine } from '../../store/SyncEngineProvider';
import { useSchoolNotifications } from '../../context/SchoolNotificationContext';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../../lib/db';

const MORE_TOOL_ROUTES = [
  '/scores',
  '/messages',
  '/p-update',
  '/promotions',
  '/financials',
  '/referrals',
  '/recycle-bin',
  '/blog',
  '/support'
];

const Sidebar = ({ isOpen, onClose }) => {
  const { user, logout } = useAuth();
  const { pendingCount, failedCount, isSyncing, retryFailed, forceDrain } = useSyncEngine();
  const { unreadNotifications, markAsRead } = useSchoolNotifications();
  const navigate = useNavigate();
  const location = useLocation();
  const isAdmin = user?.role === 'super_admin' || user?.isImpersonating || user?.role === 'headteacher' || user?.role === 'admin';
  const [logoError, setLogoError] = useState(false);
  const [showMoreTools, setShowMoreTools] = useState(() =>
    MORE_TOOL_ROUTES.some(route => location.pathname.startsWith(route))
  );

  // Auto-open "More Tools" when navigating to one of its pages
  useEffect(() => {
    if (MORE_TOOL_ROUTES.some(route => location.pathname.startsWith(route))) {
      setShowMoreTools(true);
    }
  }, [location.pathname]);

  const unreadBlogCount = unreadNotifications?.filter(n => n.category === 'blog').length || 0;

  const schoolInfo = useLiveQuery(
    () => user?.schoolId ? db.schools.get(user.schoolId) : null,
    [user?.schoolId]
  );

  // Reset logo error whenever logoUrl changes
  useEffect(() => { setLogoError(false); }, [schoolInfo?.logoUrl]);

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const handleNavClick = () => {
    if (window.innerWidth <= 768) onClose();
  };

  // Streamlined Headteacher Navigation: 7 everyday items + collapsible "More Tools"
  const adminNavSections = [
    {
      title: 'Main Menu',
      links: [
        { to: '/', icon: 'fa-house', label: 'Home' },
        { to: '/learners', icon: 'fa-user-graduate', label: 'Learners' },
        { to: '/teachers', icon: 'fa-chalkboard-teacher', label: 'Teachers' },
        { to: '/all-scores', icon: 'fa-list-check', label: 'Check Scores' },
        { to: '/reports', icon: 'fa-file-invoice', label: 'Report Cards' }
      ]
    },
    {
      title: 'School & Term',
      links: [
        { to: '/setup', icon: 'fa-school', label: 'Classes & Subjects' },
        { to: '/settings', icon: 'fa-sliders-h', label: 'School Settings' }
      ]
    }
  ];

  const adminMoreLinks = [
    { to: '/scores', icon: 'fa-pen-to-square', label: 'Enter Scores' },
    { to: '/messages', icon: 'fa-comments', label: 'Parent Messages' },
    { to: '/p-update', icon: 'fa-clipboard-list', label: 'Parent Updates' },
    { to: '/promotions', icon: 'fa-level-up-alt', label: 'Promotions' },
    { to: '/financials', icon: 'fa-wallet', label: 'Wallet & Billing' },
    { to: '/referrals', icon: 'fa-gift', label: 'Referrals & Rewards' },
    { to: '/recycle-bin', icon: 'fa-trash-can', label: 'Recycle Bin' },
    { to: '/blog', icon: 'fa-newspaper', label: 'News & Guides' },
    { to: '/support', icon: 'fa-headset', label: 'Help & Support' }
  ];

  const teacherNavSections = [
    {
      title: 'Overview',
      links: [
        { to: '/', icon: 'fa-chart-pie', label: 'Dashboard' }
      ]
    },
    {
      title: 'Classroom',
      links: [
        { to: '/scores', icon: 'fa-pen-to-square', label: 'Score Entry' },
        { to: '/class-remarks', icon: 'fa-clipboard-user', label: 'Remarks' },
        { to: '/p-update', icon: 'fa-clipboard-list', label: 'P Update' }
      ]
    },
    {
      title: 'Community',
      links: [
        { to: '/referrals', icon: 'fa-share-nodes', label: 'Refer a School' }
      ]
    },
    {
      title: 'System',
      links: [
        { to: '/settings', icon: 'fa-sliders-h', label: 'Settings' },
        { to: '/blog', icon: 'fa-newspaper', label: 'Blog' },
        { to: '/support', icon: 'fa-headset', label: 'Support & Help' }
      ]
    }
  ];

  const navSections = isAdmin ? adminNavSections : teacherNavSections;

  const hasPending = pendingCount > 0;
  const hasFailed = failedCount > 0;

  return (
    <aside className={`sidebar ${isOpen ? 'open' : ''}`}>
      {/* Logo Header */}
      <div style={{ padding: '1.25rem 1.5rem', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', gap: '12px', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
          {/* School logo */}
          <div style={{ position: 'relative', flexShrink: 0 }}>
            <div style={{ width: '42px', height: '42px', background: 'white', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', boxShadow: '0 2px 8px rgba(0,0,0,0.2)', padding: '2px', border: '1px solid var(--accent)' }}>
              {schoolInfo?.logoUrl && !logoError ? (
                <img
                  src={schoolInfo.logoUrl}
                  alt="School Logo"
                  style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                  onError={() => setLogoError(true)}
                />
              ) : (
                <i className="fas fa-school" style={{ fontSize: '1.25rem', color: 'var(--primary)' }}></i>
              )}
            </div>
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontFamily: 'Outfit, sans-serif', fontWeight: 700, fontSize: '0.95rem', color: 'white', letterSpacing: '0.01em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {schoolInfo?.name || 'School Portal'}
            </div>
            <div style={{ fontSize: '0.68rem', color: 'rgba(255,255,255,0.6)', marginTop: '1px' }}>
              {isAdmin ? 'Headteacher Portal' : 'Teacher Portal'}
            </div>
          </div>
        </div>
        <button
          onClick={onClose}
          style={{ background: 'rgba(255,255,255,0.07)', border: 'none', color: 'rgba(255,255,255,0.6)', borderRadius: 'var(--radius-md)', width: '30px', height: '30px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          className="hamburger-btn"
        >
          <i className="fas fa-times"></i>
        </button>
      </div>

      {/* Sync dot pulse keyframe injected inline once */}
      <style>{`@keyframes syncDotPulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:0.55;transform:scale(1.3)} }`}</style>

      {/* Nav Groups */}
      <nav style={{ flex: 1, padding: '0.75rem 1rem', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
        {navSections.map((section, idx) => (
          <div key={section.title || idx}>
            <div style={{ padding: '0 0.5rem', marginBottom: '0.4rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '0.68rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'rgba(255,255,255,0.45)' }}>
                {section.title}
              </span>
            </div>

            <ul style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '4px', margin: 0, padding: 0 }}>
              {section.links.map(link => (
                <li key={link.to}>
                  <NavLink
                    to={link.to}
                    end={link.to === '/'}
                    data-tour={`sidebar-${link.to.replace('/', '') || 'dashboard'}`}
                    className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}
                    style={{ padding: '0.7rem 0.9rem', fontSize: '0.88rem' }}
                    onClick={() => {
                      handleNavClick();
                      if (link.to === '/blog') {
                        unreadNotifications?.filter(n => n.category === 'blog').forEach(n => markAsRead(n.id));
                      }
                    }}
                  >
                    <i className={`fas ${link.icon}`} style={{ width: '18px', textAlign: 'center' }}></i>
                    <span>{link.label}</span>
                    {link.to === '/blog' && unreadBlogCount > 0 && (
                      <span style={{
                        marginLeft: 'auto',
                        background: '#2563EB',
                        color: '#FFFFFF',
                        padding: '0.12rem 0.45rem',
                        borderRadius: '9999px',
                        fontSize: '0.65rem',
                        fontWeight: 800,
                        letterSpacing: '0.02em',
                        boxShadow: '0 0 8px rgba(37, 99, 235, 0.6)',
                        animation: 'pulse 2s infinite'
                      }}>
                        NEW
                      </span>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}

        {/* Collapsible "More Tools" Drawer for Headteachers */}
        {isAdmin && (
          <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: '0.75rem' }}>
            <button
              type="button"
              onClick={() => setShowMoreTools(prev => !prev)}
              aria-expanded={showMoreTools}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0.6rem 0.85rem',
                borderRadius: '10px',
                background: showMoreTools ? 'rgba(255,255,255,0.06)' : 'transparent',
                border: '1px solid rgba(255,255,255,0.08)',
                color: 'rgba(255,255,255,0.75)',
                cursor: 'pointer',
                fontSize: '0.82rem',
                fontWeight: 700,
                fontFamily: 'inherit',
                transition: 'var(--transition)'
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: '9px' }}>
                <i className="fas fa-th-large" style={{ width: '16px', textAlign: 'center', opacity: 0.8 }}></i>
                <span>More Tools</span>
                {unreadBlogCount > 0 && !showMoreTools && (
                  <span style={{
                    background: '#2563EB',
                    color: '#FFFFFF',
                    padding: '0.08rem 0.4rem',
                    borderRadius: '9999px',
                    fontSize: '0.62rem',
                    fontWeight: 800
                  }}>
                    NEW
                  </span>
                )}
              </span>
              <i
                className={`fas fa-chevron-${showMoreTools ? 'up' : 'down'}`}
                style={{ fontSize: '0.72rem', opacity: 0.7 }}
              ></i>
            </button>

            {showMoreTools && (
              <ul style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '3px', margin: '0.5rem 0 0 0', padding: 0 }}>
                {adminMoreLinks.map(link => (
                  <li key={link.to}>
                    <NavLink
                      to={link.to}
                      data-tour={`sidebar-${link.to.replace('/', '')}`}
                      className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}
                      style={{ padding: '0.62rem 0.9rem', fontSize: '0.84rem' }}
                      onClick={() => {
                        handleNavClick();
                        if (link.to === '/blog') {
                          unreadNotifications?.filter(n => n.category === 'blog').forEach(n => markAsRead(n.id));
                        }
                      }}
                    >
                      <i className={`fas ${link.icon}`} style={{ width: '18px', textAlign: 'center' }}></i>
                      <span>{link.label}</span>
                      {link.to === '/blog' && unreadBlogCount > 0 && (
                        <span style={{
                          marginLeft: 'auto',
                          background: '#2563EB',
                          color: '#FFFFFF',
                          padding: '0.12rem 0.45rem',
                          borderRadius: '9999px',
                          fontSize: '0.65rem',
                          fontWeight: 800,
                          letterSpacing: '0.02em',
                          boxShadow: '0 0 8px rgba(37, 99, 235, 0.6)',
                          animation: 'pulse 2s infinite'
                        }}>
                          NEW
                        </span>
                      )}
                    </NavLink>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </nav>

      {/* User Profile Footer */}
      {(() => {
        const rawName = (user?.fullName || '').trim();
        const isGenericPlatformName = !rawName || /^(platform\s+)?super\s+admin$/i.test(rawName) || /^admin$/i.test(rawName);
        const displayName = isGenericPlatformName
          ? (isAdmin ? 'Headteacher' : 'Teacher')
          : rawName;
        const displaySubtitle = isAdmin
          ? (isGenericPlatformName ? (schoolInfo?.name || 'School Account') : 'Headteacher')
          : (user?.staffId ? `Teacher • ${user.staffId}` : 'Teacher');
        const initials = displayName
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map(w => w[0].toUpperCase())
          .join('') || 'HT';

        const syncColor = isSyncing
          ? '#60A5FA'
          : hasFailed
            ? '#FCA5A5'
            : hasPending
              ? '#FACC15'
              : '#22C55E';
        const syncBg = isSyncing
          ? 'rgba(96, 165, 250, 0.14)'
          : hasFailed
            ? 'rgba(252, 165, 165, 0.16)'
            : hasPending
              ? 'rgba(250, 204, 21, 0.14)'
              : 'rgba(34, 197, 94, 0.14)';
        const syncBorder = isSyncing
          ? 'rgba(96, 165, 250, 0.35)'
          : hasFailed
            ? 'rgba(252, 165, 165, 0.45)'
            : hasPending
              ? 'rgba(250, 204, 21, 0.4)'
              : 'rgba(34, 197, 94, 0.35)';
        const syncIcon = isSyncing
          ? 'fa-arrows-rotate fa-spin'
          : hasFailed
            ? 'fa-triangle-exclamation'
            : hasPending
              ? 'fa-cloud-arrow-up'
              : 'fa-cloud';

        return (
          <div style={{ padding: '0.85rem 1rem', borderTop: '1px solid #27272a', position: 'sticky', bottom: 0, background: '#09090b', zIndex: 20 }}>
            {/* Only show personal profile row when the user has a real name (avoids repeating Headteacher / School Name already shown at top) */}
            {!isGenericPlatformName && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '0.75rem' }}>
                <div style={{
                  width: '36px',
                  height: '36px',
                  minWidth: '36px',
                  borderRadius: '10px',
                  background: 'linear-gradient(135deg, #2563EB 0%, #1D4ED8 100%)',
                  border: '1px solid rgba(255,255,255,0.14)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '0.78rem',
                  fontWeight: 800,
                  color: '#FFFFFF',
                  letterSpacing: '0.03em'
                }}>
                  {initials}
                </div>
                <div style={{ overflow: 'hidden', flex: 1 }}>
                  <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#FAFAFA', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', lineHeight: 1.25 }}>
                    {displayName}
                  </div>
                  <div style={{ fontSize: '0.7rem', color: 'rgba(255,255,255,0.52)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: '1px' }}>
                    {displaySubtitle}
                  </div>
                </div>
              </div>
            )}

            {/* Bottom Row: Bottom-Left Sync Status Indicator (No Text) + Sign Out */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                type="button"
                onClick={hasFailed ? retryFailed : forceDrain}
                disabled={isSyncing}
                aria-label={isSyncing ? 'Syncing' : hasFailed ? 'Sync failed — tap to retry' : hasPending ? 'Sync pending — tap to sync' : 'Synced'}
                title={isSyncing ? 'Syncing…' : hasFailed ? 'Sync failed — tap to retry' : hasPending ? 'Sync pending — tap to sync' : 'Synced'}
                style={{
                  width: '38px',
                  height: '38px',
                  flexShrink: 0,
                  borderRadius: '10px',
                  background: syncBg,
                  border: `1px solid ${syncBorder}`,
                  cursor: isSyncing ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  position: 'relative',
                  transition: 'all 0.2s ease'
                }}
                onMouseEnter={e => { if (!isSyncing) e.currentTarget.style.filter = 'brightness(1.15)'; }}
                onMouseLeave={e => { e.currentTarget.style.filter = 'none'; }}
              >
                <i className={`fas ${syncIcon}`} style={{ fontSize: '0.85rem', color: syncColor }} />
                <span style={{
                  position: 'absolute',
                  top: '5px',
                  right: '5px',
                  width: '7px',
                  height: '7px',
                  borderRadius: '50%',
                  background: syncColor,
                  boxShadow: `0 0 6px ${syncColor}`,
                  animation: (isSyncing || hasPending) ? 'syncDotPulse 1.4s ease-in-out infinite' : 'none'
                }} />
              </button>

              <button
                type="button"
                onClick={handleLogout}
                style={{
                  flex: 1,
                  height: '38px',
                  background: 'rgba(239,68,68,0.14)',
                  border: '1px solid rgba(239,68,68,0.22)',
                  borderRadius: '10px',
                  color: '#fca5a5',
                  cursor: 'pointer',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '7px',
                  transition: 'var(--transition)',
                  fontFamily: 'inherit'
                }}
                onMouseEnter={e => e.currentTarget.style.background = 'rgba(239,68,68,0.24)'}
                onMouseLeave={e => e.currentTarget.style.background = 'rgba(239,68,68,0.14)'}
              >
                <i className="fas fa-sign-out-alt"></i>
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        );
      })()}
    </aside>
  );
};

export default Sidebar;
