import React, { useState, useEffect, useRef } from 'react';
import { supabase } from '../../lib/supabase';
import {
  verifyActivation,
  activateTeacherAccount,
  activationResultMessage,
  normalizeActivationCode,
  formatActivationCode,
  passwordStrength
} from '../../services/teacherActivationService';

const TeacherActivationModal = ({
  initialEmail = '',
  initialCode = '',
  autoVerify = false,
  onLogin,
  onComplete,
  onClose
}) => {
  const [step, setStep] = useState('verify'); // 'verify' | 'password' | 'welcome'
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState(formatActivationCode(initialCode));
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [verified, setVerified] = useState(null); // { full_name, staff_id, school_name, email, purpose, mode }
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [assignments, setAssignments] = useState([]);
  const [signedInOk, setSignedInOk] = useState(false);
  const autoRan = useRef(false);

  const runVerify = async (targetEmail, targetCode) => {
    const cleanEmail = String(targetEmail || '').trim().toLowerCase();
    if (!cleanEmail) {
      setError('Please enter your registered email address.');
      return;
    }
    setChecking(true);
    setError('');
    try {
      const res = await verifyActivation(cleanEmail, targetCode);
      if (res.status !== 'ok') {
        setError(activationResultMessage(res));
        setVerified(null);
        return;
      }
      setVerified(res);
      setStep('password');
    } catch (err) {
      setError(err.message || 'Could not verify your activation details.');
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (autoVerify && initialEmail && !autoRan.current) {
      autoRan.current = true;
      runVerify(initialEmail, initialCode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleActivate = async (e) => {
    e.preventDefault();
    setError('');

    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const cleanEmail = (verified?.email || email).trim().toLowerCase();
      const res = await activateTeacherAccount(cleanEmail, code, password);
      if (res.status !== 'ok') {
        setError(activationResultMessage(res));
        if (['expired', 'locked', 'used', 'already_active'].includes(res.status)) {
          setStep('verify');
          setVerified(null);
        }
        return;
      }

      // Sign in immediately so AuthContext + local offline hash are populated cleanly
      let loggedIn = false;
      try {
        await onLogin(cleanEmail, password);
        loggedIn = true;
      } catch (loginErr) {
        console.warn('[TeacherActivation] Post-activation sign-in notice:', loginErr);
      }
      setSignedInOk(loggedIn);

      // Load assigned classes/subjects for the welcome summary (best effort)
      if (loggedIn && res.user_id) {
        try {
          const { data: rows } = await supabase
            .from('report_teacher_assignments')
            .select('id, report_classes(name), report_subjects(name)')
            .eq('teacher_id', res.user_id);
          if (rows) setAssignments(rows);
        } catch (_) {}
      }

      setStep('welcome');
    } catch (err) {
      setError(err.message || 'Failed to activate your portal.');
    } finally {
      setSubmitting(false);
    }
  };

  const strength = passwordStrength(password);
  const passwordsMatch = confirmPassword.length > 0 && password === confirmPassword;

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 9999, minHeight: '100vh',
      background: 'rgba(9, 9, 11, 0.75)', backdropFilter: 'blur(8px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: '1.5rem', overflowY: 'auto'
    }}>
      <div style={{ width: '100%', maxWidth: '440px', background: '#FFFFFF', borderRadius: '24px', boxShadow: '0 25px 60px rgba(0, 0, 0, 0.3)', padding: '2.25rem', border: '1px solid #E4E4E7', margin: 'auto' }}>
        {/* Header */}
        <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
          <div style={{ width: '56px', height: '56px', background: step === 'welcome' ? 'rgba(16, 185, 129, 0.12)' : 'rgba(37, 99, 235, 0.1)', borderRadius: '16px', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 1rem', color: step === 'welcome' ? '#059669' : '#2563eb', fontSize: '1.4rem', border: step === 'welcome' ? '1px solid rgba(16, 185, 129, 0.25)' : '1px solid rgba(37, 99, 235, 0.25)' }}>
            <i className={`fas ${step === 'welcome' ? 'fa-circle-check' : 'fa-key'}`} />
          </div>
          <h2 style={{ fontFamily: 'Outfit, sans-serif', fontSize: '1.35rem', color: '#09090b', fontWeight: 800, margin: '0 0 0.25rem' }}>
            {step === 'welcome'
              ? (verified?.purpose === 'reset' ? 'Password Updated!' : 'Welcome to Your Portal!')
              : (verified?.purpose === 'reset' ? 'Reset Teacher Password' : 'Teacher Portal Activation')}
          </h2>
          <p style={{ color: '#71717a', fontSize: '0.82rem', margin: 0 }}>
            {step === 'verify' && 'Enter your school email and the 6-character code from your invite'}
            {step === 'password' && 'Confirm your details and choose a strong password'}
            {step === 'welcome' && (verified?.school_name || 'Your account is ready to use')}
          </p>
        </div>

        {error && (
          <div style={{ background: '#FEF2F2', color: '#EF4444', padding: '0.75rem 1rem', borderRadius: '12px', marginBottom: '1.25rem', fontSize: '0.82rem', border: '1px solid #FECACA', display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
            <i className="fas fa-exclamation-circle" style={{ marginTop: '2px' }} />
            <span>{error}</span>
          </div>
        )}

        {/* ── Step 1: Verify email + code ── */}
        {step === 'verify' && (
          <form onSubmit={(e) => { e.preventDefault(); runVerify(email, code); }}>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', color: '#18181b', fontWeight: 700, fontSize: '0.8rem', marginBottom: '0.35rem' }}>Registered Email</label>
              <input
                type="email"
                placeholder="teacher@school.edu.gh"
                value={email}
                onChange={(e) => { setEmail(e.target.value); setError(''); }}
                required
                disabled={checking}
                style={{ width: '100%', padding: '0.75rem 1rem', borderRadius: '12px', border: '1.5px solid #E4E4E7', fontSize: '0.9rem', outline: 'none', color: '#18181b', boxSizing: 'border-box' }}
              />
            </div>

            <div style={{ marginBottom: '1.25rem' }}>
              <label style={{ display: 'block', color: '#18181b', fontWeight: 700, fontSize: '0.8rem', marginBottom: '0.35rem' }}>Activation Code</label>
              <input
                type="text"
                placeholder="e.g. K7P-4QX"
                value={code}
                onChange={(e) => { setCode(formatActivationCode(e.target.value)); setError(''); }}
                maxLength={7}
                disabled={checking}
                style={{ width: '100%', padding: '0.75rem 1rem', borderRadius: '12px', border: '1.5px solid #E4E4E7', fontSize: '1.05rem', fontFamily: 'monospace', fontWeight: 700, letterSpacing: '0.14em', textTransform: 'uppercase', outline: 'none', color: '#18181b', boxSizing: 'border-box' }}
              />
              <div style={{ fontSize: '0.72rem', color: '#71717a', marginTop: '0.35rem' }}>
                Ask your head teacher for your 6-character code if you don&apos;t have it yet.
              </div>
            </div>

            <button
              type="submit"
              disabled={checking || !email.trim()}
              style={{ width: '100%', padding: '0.85rem', background: '#2563eb', color: 'white', fontWeight: 800, borderRadius: '14px', border: 'none', cursor: 'pointer', fontSize: '0.92rem' }}
            >
              {checking ? <i className="fas fa-spinner fa-spin" /> : 'Verify & Continue'}
            </button>
          </form>
        )}

        {/* ── Step 2: Confirm identity & set password ── */}
        {step === 'password' && verified && (
          <form onSubmit={handleActivate}>
            <div style={{ background: '#FAFAFA', border: '1px solid #E4E4E7', padding: '1rem', borderRadius: '14px', marginBottom: '1.15rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginBottom: '0.85rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                  <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: 'rgba(37, 99, 235, 0.1)', color: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <i className="fas fa-user-check" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '0.92rem', fontWeight: 800, color: '#09090b' }}>{verified.full_name}</div>
                    <div style={{ fontSize: '0.74rem', color: '#71717a' }}>
                      {verified.school_name ? `${verified.school_name} • ` : ''}Staff ID: {verified.staff_id || '—'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => { setStep('verify'); setVerified(null); setError(''); }}
                  style={{ background: 'none', border: 'none', color: '#2563eb', fontSize: '0.75rem', fontWeight: 700, cursor: 'pointer', flexShrink: 0 }}
                >
                  Not you?
                </button>
              </div>

              <div style={{ marginBottom: '0.85rem' }}>
                <label style={{ display: 'block', color: '#18181b', fontWeight: 700, fontSize: '0.78rem', marginBottom: '0.35rem' }}>Create Password</label>
                <div style={{ position: 'relative' }}>
                  <input
                    type={showPass ? 'text' : 'password'}
                    placeholder="At least 6 characters"
                    value={password}
                    onChange={(e) => { setPassword(e.target.value); setError(''); }}
                    required
                    minLength={6}
                    style={{ width: '100%', padding: '0.7rem 2.4rem 0.7rem 0.85rem', borderRadius: '10px', border: '1.5px solid #E4E4E7', fontSize: '0.9rem', outline: 'none', color: '#18181b', boxSizing: 'border-box' }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPass(!showPass)}
                    style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: '#71717a', cursor: 'pointer' }}
                  >
                    <i className={`fas ${showPass ? 'fa-eye-slash' : 'fa-eye'}`} />
                  </button>
                </div>

                {password.length > 0 && (
                  <div style={{ marginTop: '6px' }}>
                    <div style={{ display: 'flex', gap: '4px', marginBottom: '3px' }}>
                      {[1, 2, 3, 4].map((bar) => (
                        <div key={bar} style={{ flex: 1, height: '4px', borderRadius: '2px', background: strength.score >= bar ? strength.color : '#E4E4E7' }} />
                      ))}
                    </div>
                    <div style={{ fontSize: '0.72rem', fontWeight: 600, color: strength.color }}>{strength.label}</div>
                  </div>
                )}
              </div>

              <div>
                <label style={{ display: 'block', color: '#18181b', fontWeight: 700, fontSize: '0.78rem', marginBottom: '0.35rem' }}>Confirm Password</label>
                <input
                  type={showPass ? 'text' : 'password'}
                  placeholder="Re-enter password"
                  value={confirmPassword}
                  onChange={(e) => { setConfirmPassword(e.target.value); setError(''); }}
                  required
                  minLength={6}
                  style={{ width: '100%', padding: '0.7rem 0.85rem', borderRadius: '10px', border: `1.5px solid ${passwordsMatch ? '#10B981' : '#E4E4E7'}`, fontSize: '0.9rem', outline: 'none', color: '#18181b', boxSizing: 'border-box' }}
                />
                {confirmPassword.length > 0 && (
                  <div style={{ fontSize: '0.72rem', fontWeight: 600, marginTop: '4px', color: passwordsMatch ? '#059669' : '#EF4444' }}>
                    {passwordsMatch ? 'Passwords match' : 'Passwords do not match yet'}
                  </div>
                )}
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting || password.length < 6 || password !== confirmPassword}
              style={{ width: '100%', padding: '0.85rem', background: '#09090b', color: 'white', fontWeight: 900, borderRadius: '14px', border: 'none', cursor: 'pointer', fontSize: '0.95rem', boxShadow: '0 4px 14px rgba(9, 9, 11, 0.3)' }}
            >
              {submitting ? <i className="fas fa-spinner fa-spin" /> : (verified.purpose === 'reset' ? 'Save Password & Sign In' : 'Activate & Sign In')}
            </button>
          </form>
        )}

        {/* ── Step 3: Welcome summary ── */}
        {step === 'welcome' && (
          <div>
            <div style={{ background: '#FAFAFA', border: '1px solid #E4E4E7', borderRadius: '14px', padding: '1rem', marginBottom: '1.25rem' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#71717a', textTransform: 'uppercase', marginBottom: '0.5rem' }}>
                Your Assigned Classes &amp; Subjects
              </div>
              {assignments.length > 0 ? (
                <ul style={{ margin: 0, paddingLeft: '1.15rem', fontSize: '0.85rem', color: '#18181b', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {assignments.map((a) => (
                    <li key={a.id}>
                      <strong>{a.report_classes?.name || 'Class'}</strong>
                      {' — '}
                      {a.report_subjects?.name || 'All subjects (Class Teacher)'}
                    </li>
                  ))}
                </ul>
              ) : (
                <div style={{ fontSize: '0.82rem', color: '#52525b' }}>
                  {signedInOk
                    ? 'No classes assigned yet — your head teacher can assign them anytime.'
                    : 'Your password is saved. Tap below to sign in to your dashboard.'}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => onComplete?.(signedInOk, verified?.email || email)}
              style={{ width: '100%', padding: '0.85rem', background: '#09090b', color: 'white', fontWeight: 900, borderRadius: '14px', border: 'none', cursor: 'pointer', fontSize: '0.95rem' }}
            >
              {signedInOk ? 'Go to Dashboard' : 'Continue to Sign In'}
            </button>
          </div>
        )}

        {step !== 'welcome' && (
          <div style={{ marginTop: '1.5rem', textAlign: 'center' }}>
            <button
              type="button"
              onClick={onClose}
              style={{ background: 'none', border: 'none', color: '#71717a', fontSize: '0.82rem', cursor: 'pointer', fontWeight: 700 }}
            >
              <i className="fas fa-arrow-left" style={{ marginRight: '6px' }} /> Back to Sign In
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default TeacherActivationModal;
