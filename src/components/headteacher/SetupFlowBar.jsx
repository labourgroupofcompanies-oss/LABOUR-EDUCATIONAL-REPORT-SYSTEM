import React from 'react';
import { useNavigate } from 'react-router-dom';

/**
 * Unified School Setup & Information Switcher
 * Bridges School Info & Term (/settings) and Classes & Subjects (/setup)
 * so headteachers never wonder which page holds which setting.
 */
const SetupFlowBar = ({ active }) => {
  const navigate = useNavigate();

  const items = [
    {
      id: 'settings',
      step: '1',
      label: 'School Info & Term',
      sub: 'Name, logo, term dates, signature',
      to: '/settings',
      icon: 'fa-building-columns'
    },
    {
      id: 'setup',
      step: '2',
      label: 'Classes & Subjects',
      sub: 'Levels, GES subjects & teachers',
      to: '/setup',
      icon: 'fa-school'
    }
  ];

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
        gap: '0.65rem',
        background: '#FFFFFF',
        border: '1px solid #E4E4E7',
        borderRadius: '16px',
        padding: '0.5rem',
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.03)'
      }}
    >
      {items.map((item) => {
        const isActive = active === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => navigate(item.to)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.75rem',
              padding: '0.75rem 1rem',
              borderRadius: '12px',
              border: isActive ? '1.5px solid #2563EB' : '1px solid transparent',
              background: isActive ? '#EFF6FF' : '#FAFAFA',
              cursor: 'pointer',
              textAlign: 'left',
              transition: 'all 0.15s ease',
              fontFamily: 'inherit',
              width: '100%'
            }}
          >
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '10px',
                background: isActive ? '#2563EB' : '#E4E4E7',
                color: isActive ? '#FFFFFF' : '#52525B',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 800,
                fontSize: '0.88rem',
                flexShrink: 0
              }}
            >
              <i className={`fas ${item.icon}`}></i>
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: '0.88rem',
                  fontWeight: 800,
                  color: isActive ? '#1D4ED8' : '#18181B',
                  lineHeight: 1.2
                }}
              >
                {item.step}. {item.label}
              </div>
              <div
                style={{
                  fontSize: '0.73rem',
                  color: isActive ? '#2563EB' : '#71717A',
                  marginTop: '2px',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis'
                }}
              >
                {item.sub}
              </div>
            </div>
            {isActive ? (
              <span
                style={{
                  fontSize: '0.66rem',
                  fontWeight: 800,
                  textTransform: 'uppercase',
                  background: '#2563EB',
                  color: '#FFFFFF',
                  padding: '2px 7px',
                  borderRadius: '999px',
                  flexShrink: 0
                }}
              >
                Here
              </span>
            ) : (
              <i className="fas fa-arrow-right" style={{ fontSize: '0.75rem', color: '#A1A1AA', flexShrink: 0 }}></i>
            )}
          </button>
        );
      })}
    </div>
  );
};

export default SetupFlowBar;
