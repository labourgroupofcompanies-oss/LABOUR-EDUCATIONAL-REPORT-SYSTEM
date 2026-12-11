import React, { useState, useEffect, useRef } from 'react';
import {
  generateActivationCode,
  buildInviteMessage,
  buildSignInMessage,
  buildActivationLink,
  formatExpiry,
  STATUS_TONES,
  DEFAULT_CODE_VALID_DAYS
} from '../../services/teacherActivationService';

const btnBase = {
  width: '100%', height: '38px', borderRadius: '8px', fontSize: '0.82rem', fontWeight: 600,
  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
  cursor: 'pointer', boxSizing: 'border-box', textDecoration: 'none'
};
const primaryBtn = { ...btnBase, background: '#09090B', color: '#FFFFFF', border: '1px solid #09090B' };
const secondaryBtn = { ...btnBase, height: '36px', background: '#FFFFFF', color: '#09090B', border: '1px solid #E4E4E7' };
const dangerBtn = { ...btnBase, height: '36px', background: '#FFFFFF', color: '#B91C1C', border: '1px solid #FECACA' };

const StatusBadge = ({ status }) => {
  if (!status) return null;
  const tone = STATUS_TONES[status.tone] || STATUS_TONES.grey;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.72rem', fontWeight: 700, background: tone.background, color: tone.color, border: `1px solid ${tone.border}`, padding: '2px 8px', borderRadius: '999px' }}>
      <i className={`fas ${tone.icon}`} />
      {status.label}
    </span>
  );
};

/**
 * Head teacher modal: create / resend an activation invite, or reset portal access.
 * Props:
 *  teacher   { id, fullName, staffId, email, autoGenerate? }
 *  status    derived status from deriveActivationStatus()
 *  schoolId, schoolName
 *  onClose(changed:boolean)
 */
const TeacherInviteModal = ({ teacher, status, schoolId, schoolName, onClose }) => {
  const [invite, setInvite] = useState(null); // { code, expires_at, purpose }
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [validDays, setValidDays] = useState(DEFAULT_CODE_VALID_DAYS);
  const [confirmReset, setConfirmReset] = useState(false);
  const [changed, setChanged] = useState(false);
  const autoRan = useRef(false);

  const isActive = status?.key === 'active';
  const isOnline = navigator.onLine;

  const generate = async (purpose = 'activation') => {
    setGenerating(true);
    setError('');
    try {
      const data = await generateActivationCode({ email: teacher.email, schoolId, validDays, purpose });
      setInvite(data);
      setChanged(true);
      setConfirmReset(false);
    } catch (err) {
      setError(err.message || 'Could not create an activation code.');
    } finally {
      setGenerating(false);
    }
  };

  useEffect(() => {
    if (teacher?.autoGenerate && !autoRan.current && navigator.onLine) {
      autoRan.current = true;
      generate('activation');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teacher]);

  const copy = (key, text) => {
    navigator.clipboard?.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(''), 2500);
  };

  const close = () => onClose?.(changed);

  const messageArgs = invite ? {
    teacherName: teacher.fullName,
    schoolName,
    email: teacher.email,
    code: invite.code,
    expiresAt: invite.expires_at,
    purpose: invite.purpose
  } : null;

  const statusHint = (() => {
    switch (status?.key) {
      case 'pending':
        return status.legacy
          ? 'This teacher was invited before activation codes were introduced. Send a new invite so they get a secure code.'
          : `An invite code is waiting to be used${status.expiresAt ? ` (expires ${formatExpiry(status.expiresAt)})` : ''}. For security we never show old codes, so sending again creates a new code and the old one stops working.`;
      case 'expired':
        return 'The previous code has expired. Create a new invite code below.';
      case 'locked':
        return 'The previous code was locked after too many wrong attempts. Create a new invite code below.';
      case 'reset_pending':
        return 'A password-reset code has been issued but not used yet. You can issue a new one below.';
      case 'no_code':
        return 'No invite code has been created for this teacher yet.';
      default:
        return null;
    }
  })();

  return (
    <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && close()}>
      <div className="modal-box fade-in" style={{ maxWidth: '460px', textAlign: 'center', padding: '1.75rem 1.5rem', borderRadius: '16px', border: '1px solid #E4E4E7' }}>
        <div style={{ width: '44px', height: '44px', borderRadius: '10px', background: '#F4F4F5', color: '#09090B', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.2rem', margin: '0 auto 1rem', border: '1px solid #E4E4E7' }}>
          <i className={`fas ${invite ? 'fa-ticket' : isActive ? 'fa-user-check' : 'fa-envelope-open-text'}`} />
        </div>
        <h3 style={{ margin: '0 0 6px', color: '#09090B', fontSize: '1.15rem', fontWeight: 700 }}>
          {invite ? (invite.purpose === 'reset' ? 'Password Reset Code' : 'Teacher Invite Ready') : 'Teacher Portal Access'}
        </h3>
        <p style={{ margin: '0 0 0.75rem', fontSize: '0.82rem', color: '#71717A' }}>
          <strong>{teacher.fullName}</strong> &bull; {teacher.staffId || '—'}
        </p>
        {!invite && <div style={{ marginBottom: '1rem' }}><StatusBadge status={status} /></div>}

        {error && (
          <div style={{ background: '#FEF2F2', color: '#B91C1C', padding: '0.65rem 0.85rem', borderRadius: '10px', marginBottom: '1rem', fontSize: '0.8rem', border: '1px solid #FECACA', textAlign: 'left' }}>
            <i className="fas fa-exclamation-circle" style={{ marginRight: '6px' }} />{error}
          </div>
        )}

        {/* ── Generated code view ── */}
        {invite && (
          <>
            <div style={{ background: '#FAFAFA', border: '1px solid #E4E4E7', borderRadius: '12px', padding: '1rem', marginBottom: '1rem' }}>
              <div style={{ fontSize: '0.7rem', color: '#71717A', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Activation Code</div>
              <div style={{ fontFamily: 'monospace', fontSize: '1.9rem', fontWeight: 800, letterSpacing: '0.18em', color: '#09090B', margin: '4px 0' }}>{invite.code}</div>
              <div style={{ fontSize: '0.75rem', color: '#71717A' }}>
                For <strong style={{ wordBreak: 'break-all' }}>{teacher.email}</strong> &bull; expires {formatExpiry(invite.expires_at)} &bull; single use
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <a
                href={`https://api.whatsapp.com/send?text=${encodeURIComponent(buildInviteMessage(messageArgs))}`}
                target="_blank"
                rel="noopener noreferrer"
                className="btn"
                style={primaryBtn}
              >
                <i className="fab fa-whatsapp" style={{ fontSize: '0.95rem' }} />
                <span>Send Invite on WhatsApp</span>
              </a>
              <a
                href={`sms:?&body=${encodeURIComponent(buildInviteMessage({ ...messageArgs, plain: true }))}`}
                className="btn"
                style={secondaryBtn}
              >
                <i className="fas fa-comment-sms" />
                <span>Send by SMS</span>
              </a>
              <button type="button" className="btn" style={secondaryBtn} onClick={() => copy('message', buildInviteMessage({ ...messageArgs, plain: true }))}>
                <i className={`fas ${copied === 'message' ? 'fa-check' : 'fa-copy'}`} />
                <span>{copied === 'message' ? 'Invite Message Copied!' : 'Copy Full Invite Message'}</span>
              </button>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="button" className="btn" style={secondaryBtn} onClick={() => copy('link', buildActivationLink(teacher.email, invite.code))}>
                  <i className={`fas ${copied === 'link' ? 'fa-check' : 'fa-link'}`} />
                  <span>{copied === 'link' ? 'Copied!' : 'Copy Link'}</span>
                </button>
                <button type="button" className="btn" style={secondaryBtn} onClick={() => copy('code', invite.code)}>
                  <i className={`fas ${copied === 'code' ? 'fa-check' : 'fa-key'}`} />
                  <span>{copied === 'code' ? 'Copied!' : 'Copy Code'}</span>
                </button>
              </div>
              <p style={{ fontSize: '0.72rem', color: '#A1A1AA', margin: '4px 0 0' }}>
                This code is shown only now. If it is lost, simply create a new one.
              </p>
            </div>
          </>
        )}

        {/* ── No code yet: active teacher ── */}
        {!invite && isActive && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {status?.lastSignIn && (
              <p style={{ fontSize: '0.78rem', color: '#52525B', margin: '0 0 0.5rem' }}>
                Last signed in {new Date(status.lastSignIn).toLocaleString()}
              </p>
            )}
            <a
              href={`https://api.whatsapp.com/send?text=${encodeURIComponent(buildSignInMessage({ teacherName: teacher.fullName, schoolName, email: teacher.email }))}`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn"
              style={primaryBtn}
            >
              <i className="fab fa-whatsapp" style={{ fontSize: '0.95rem' }} />
              <span>Send Sign-in Link on WhatsApp</span>
            </a>

            {!confirmReset ? (
              <button type="button" className="btn" style={dangerBtn} disabled={!isOnline} onClick={() => setConfirmReset(true)}>
                <i className="fas fa-rotate" />
                <span>Reset Portal Access (forgot password)</span>
              </button>
            ) : (
              <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: '10px', padding: '0.85rem', textAlign: 'left', fontSize: '0.8rem', color: '#7F1D1D' }}>
                This creates a one-time code that lets <strong>{teacher.fullName}</strong> set a new password without email. Their current password keeps working until they use the code.
                <div style={{ display: 'flex', gap: '8px', marginTop: '0.75rem' }}>
                  <button type="button" className="btn" style={{ ...secondaryBtn, flex: 1 }} onClick={() => setConfirmReset(false)}>Cancel</button>
                  <button type="button" className="btn" style={{ ...primaryBtn, flex: 1, height: '36px', background: '#B91C1C', borderColor: '#B91C1C' }} disabled={generating} onClick={() => generate('reset')}>
                    {generating ? <i className="fas fa-spinner fa-spin" /> : 'Create Reset Code'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── No code yet: pending / expired / locked / not sent ── */}
        {!invite && !isActive && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {statusHint && <p style={{ fontSize: '0.78rem', color: '#52525B', margin: '0 0 0.5rem', textAlign: 'left' }}>{statusHint}</p>}
            {generating && teacher.autoGenerate ? (
              <div style={{ padding: '1rem', color: '#71717A', fontSize: '0.85rem' }}>
                <i className="fas fa-spinner fa-spin" style={{ marginRight: '6px' }} /> Creating a secure activation code…
              </div>
            ) : (
              <>
                <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.78rem', color: '#52525B', gap: '8px' }}>
                  <span>Code valid for</span>
                  <select value={validDays} onChange={e => setValidDays(Number(e.target.value))} style={{ border: '1px solid #E4E4E7', borderRadius: '8px', padding: '4px 8px', fontSize: '0.8rem' }}>
                    <option value={3}>3 days</option>
                    <option value={7}>7 days</option>
                    <option value={14}>14 days</option>
                    <option value={30}>30 days</option>
                  </select>
                </label>
                <button type="button" className="btn" style={primaryBtn} disabled={generating || !isOnline} onClick={() => generate(status?.key === 'reset_pending' ? 'reset' : 'activation')}>
                  {generating ? <i className="fas fa-spinner fa-spin" /> : <i className="fas fa-ticket" />}
                  <span>{status?.key === 'no_code' || status?.key === 'unknown' ? 'Create Invite Code' : 'Create New Invite Code'}</span>
                </button>
              </>
            )}
            {!isOnline && (
              <p style={{ fontSize: '0.75rem', color: '#B45309', margin: 0 }}>
                <i className="fas fa-wifi" style={{ marginRight: '5px' }} />You are offline. Connect to the internet to create an invite code.
              </p>
            )}
          </div>
        )}

        <button
          type="button"
          className="btn"
          style={{ width: '100%', padding: '0.5rem', background: 'transparent', border: 'none', color: '#71717A', fontWeight: 600, fontSize: '0.82rem', cursor: 'pointer', marginTop: '8px' }}
          onClick={close}
        >
          Close
        </button>
      </div>
    </div>
  );
};

export { StatusBadge };
export default TeacherInviteModal;
