import React from 'react';
import { NavLink } from 'react-router-dom';
import { useAuth } from '../../store/AuthContext';
import { useSyncEngine } from '../../store/SyncEngineProvider';

const MobileNavBar = ({ onMenuClick, isMenuOpen }) => {
  const { user } = useAuth();
  const { pendingCount, failedCount } = useSyncEngine();

  const isAdmin =
    user?.role === 'super_admin' ||
    user?.isImpersonating ||
    user?.role === 'headteacher' ||
    user?.role === 'admin';

  const teacherTabs = [
    { to: '/', icon: 'fa-house', label: 'Home', end: true },
    { to: '/scores', icon: 'fa-pen-to-square', label: 'Scores' },
    { to: '/class-remarks', icon: 'fa-clipboard-user', label: 'Remarks' },
    { to: '/settings', icon: 'fa-user-gear', label: 'Settings' },
  ];

  const adminTabs = [
    { to: '/', icon: 'fa-house', label: 'Home', end: true },
    { to: '/learners', icon: 'fa-user-graduate', label: 'Learners' },
    { to: '/all-scores', icon: 'fa-list-check', label: 'Scores' },
    { to: '/reports', icon: 'fa-file-invoice', label: 'Reports' },
  ];

  const tabs = isAdmin ? adminTabs : teacherTabs;

  return (
    <nav className="mobile-bottom-nav" aria-label="Primary mobile navigation">
      {tabs.map((t, idx) => (
        <NavLink
          key={idx}
          to={t.to}
          end={t.end}
          data-tour={`mobile-nav-${t.to.replace('/', '') || 'dashboard'}`}
          className={({ isActive }) => `mobile-nav-item ${isActive ? 'active' : ''}`}
        >
          <div className="mobile-nav-icon-wrap">
            <i className={`fas ${t.icon}`}></i>
            {t.to === '/scores' && pendingCount > 0 && (
              <span className="mobile-nav-badge">{pendingCount}</span>
            )}
          </div>
          <span className="mobile-nav-label">{t.label}</span>
        </NavLink>
      ))}

      {isAdmin && onMenuClick && (
        <button
          type="button"
          onClick={onMenuClick}
          className={`mobile-nav-item ${isMenuOpen ? 'active' : ''}`}
          aria-label="Open full menu"
          style={{
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            fontFamily: 'inherit',
            position: 'relative'
          }}
        >
          <div className="mobile-nav-icon-wrap">
            <i className={`fas ${isMenuOpen ? 'fa-times' : 'fa-bars'}`}></i>
            {(failedCount > 0 || pendingCount > 0) && (
              <span
                style={{
                  position: 'absolute',
                  top: '2px',
                  right: '4px',
                  width: '8px',
                  height: '8px',
                  borderRadius: '50%',
                  background: failedCount > 0 ? '#FCA5A5' : '#FACC15',
                  border: '1.5px solid #09090b'
                }}
              />
            )}
          </div>
          <span className="mobile-nav-label">Menu</span>
        </button>
      )}
    </nav>
  );
};

export default MobileNavBar;
