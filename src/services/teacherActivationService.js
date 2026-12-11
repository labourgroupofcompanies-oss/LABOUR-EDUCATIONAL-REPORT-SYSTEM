import { supabase } from '../lib/supabase';

// ─── Teacher Activation Service ──────────────────────────────────────────────
// Head teacher registers a teacher → a one-time activation code is generated →
// the teacher opens the invite link (email + code pre-filled) and sets a password.
// Backed by supabase/20261210_teacher_activation_codes.sql

export const ACTIVATION_CODE_LENGTH = 6;
export const DEFAULT_CODE_VALID_DAYS = 14;

export function normalizeActivationCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, ACTIVATION_CODE_LENGTH);
}

export function formatActivationCode(raw) {
  const code = normalizeActivationCode(raw);
  return code.length > 3 ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
}

export function buildActivationLink(email, code) {
  const params = new URLSearchParams({
    activate: '1',
    email: String(email || '').trim().toLowerCase(),
    code: normalizeActivationCode(code)
  });
  return `${window.location.origin}/login?${params.toString()}`;
}

export function formatExpiry(expiresAt) {
  if (!expiresAt) return '';
  try {
    return new Date(expiresAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return '';
  }
}

export function buildInviteMessage({ teacherName, schoolName, email, code, expiresAt, purpose, plain = false }) {
  const b = (txt) => (plain ? txt : `*${txt}*`);
  const name = teacherName || 'Teacher';
  const school = schoolName || 'our school';
  const link = buildActivationLink(email, code);
  const loginUrl = `${window.location.origin}/login`;
  const expiry = formatExpiry(expiresAt);

  const intro = purpose === 'reset'
    ? `Your portal access for ${b(school)} has been reset so you can create a new password.`
    : `You have been added to the teaching staff portal for ${b(school)}.`;

  return `Hello ${name},

${intro}

Tap this link to ${purpose === 'reset' ? 'set your new password' : 'activate your account and create your password'}:
${link}

If the link does not open, go to ${loginUrl}, tap "Teacher? Activate Your Portal" and enter:
• Email: ${b(email)}
• Activation code: ${b(formatActivationCode(code))}

${expiry ? `This code expires on ${expiry} and` : 'This code'} can only be used once. Please do not share it with anyone.

Once signed in, you can view your assigned classes and record assessment and exam scores. Welcome on board!`;
}

export function buildSignInMessage({ teacherName, schoolName, email }) {
  return `Hello ${teacherName || 'Teacher'},

Here is your sign-in link for the ${schoolName || 'school'} staff portal:
${window.location.origin}/login

Sign in with your email (${email}) and the password you created. If you have forgotten it, tap "Forgot password" or ask your head teacher to reset your portal access.`;
}

// ── RPC wrappers ────────────────────────────────────────────────────────────
function friendlyRpcError(error, fallback) {
  const msg = error?.message || '';
  if (/could not find the function|does not exist|schema cache/i.test(msg)) {
    return 'Activation codes are not set up on the server yet. Please run the latest database migration (20261210_teacher_activation_codes.sql).';
  }
  return msg || fallback;
}

export async function generateActivationCode({ email, schoolId, validDays = DEFAULT_CODE_VALID_DAYS, purpose = 'activation' }) {
  if (!navigator.onLine) throw new Error('Connect to the internet to create an activation code.');
  const { data, error } = await supabase.rpc('generate_teacher_activation_code', {
    p_email: String(email || '').trim().toLowerCase(),
    p_school_id: String(schoolId),
    p_valid_days: validDays,
    p_purpose: purpose
  });
  if (error) throw new Error(friendlyRpcError(error, 'Could not create an activation code.'));
  return data; // { code, expires_at, purpose }
}

export async function fetchActivationStatuses(schoolId) {
  if (!navigator.onLine || !schoolId) return null;
  const { data, error } = await supabase.rpc('get_teacher_activation_statuses', { p_school_id: String(schoolId) });
  if (error) {
    console.warn('[TeacherActivation] Status fetch failed:', error.message);
    return null;
  }
  const map = new Map();
  for (const row of data || []) {
    if (row.email) map.set(row.email.toLowerCase(), row);
  }
  return map;
}

export async function verifyActivation(email, code) {
  const { data, error } = await supabase.rpc('verify_teacher_activation', {
    p_email: String(email || '').trim().toLowerCase(),
    p_code: normalizeActivationCode(code)
  });
  if (error) throw new Error(friendlyRpcError(error, 'Could not verify your activation details.'));
  return data || { status: 'invalid' };
}

export async function activateTeacherAccount(email, code, password) {
  const { data, error } = await supabase.rpc('activate_teacher_account_v2', {
    p_email: String(email || '').trim().toLowerCase(),
    p_code: normalizeActivationCode(code),
    p_password: password
  });
  if (error) throw new Error(friendlyRpcError(error, 'Could not activate your portal.'));
  return data || { status: 'invalid' };
}

// ── Status helpers ──────────────────────────────────────────────────────────
export function activationResultMessage(result) {
  switch (result?.status) {
    case 'code_required':
      return 'Enter the 6-character activation code from your invite message.';
    case 'invalid':
      return typeof result.attempts_left === 'number'
        ? `That code does not match this email. ${result.attempts_left} attempt(s) left before the code is locked.`
        : 'We could not find an invite for this email and code. Check both, or ask your head teacher to resend your invite.';
    case 'locked':
      return 'This code is locked after too many wrong attempts. Ask your head teacher to tap "Resend Invite" for a new code.';
    case 'expired':
      return 'This activation code has expired. Ask your head teacher to tap "Resend Invite" for a new one.';
    case 'used':
      return 'This code has already been used. Sign in with your password, or ask your head teacher for a new code.';
    case 'already_active':
      return 'Your portal is already active. Please sign in, or use "Forgot password" if you cannot remember it.';
    case 'weak_password':
      return 'Password must be at least 6 characters.';
    default:
      return 'Activation failed. Please try again.';
  }
}

/**
 * Turns a status row from get_teacher_activation_statuses into a UI badge.
 * key: active | reset_pending | pending | expired | locked | no_code | unknown
 */
export function deriveActivationStatus(row, localTeacher = null) {
  if (!row) {
    if (localTeacher?.isClaimed) return { key: 'active', label: 'Active', tone: 'green' };
    return { key: 'unknown', label: 'Status unavailable', tone: 'grey' };
  }

  const now = Date.now();
  const expires = row.expires_at ? new Date(row.expires_at).getTime() : 0;
  const graceUntil = row.email_only_until ? new Date(row.email_only_until).getTime() : 0;
  const liveCode = row.has_code && !row.used_at;

  if (row.is_claimed) {
    if (liveCode && row.purpose === 'reset' && expires > now && row.attempts < 5) {
      return { key: 'reset_pending', label: 'Reset pending', tone: 'amber', expiresAt: row.expires_at };
    }
    return { key: 'active', label: 'Active', tone: 'green', lastSignIn: row.last_sign_in_at };
  }

  if (!liveCode) return { key: 'no_code', label: 'Invite not sent', tone: 'grey' };
  if (row.attempts >= 5) return { key: 'locked', label: 'Code locked', tone: 'red' };
  if (graceUntil > now) return { key: 'pending', label: 'Pending activation', tone: 'amber', legacy: true, expiresAt: row.email_only_until };
  if (expires <= now) return { key: 'expired', label: 'Code expired', tone: 'red' };
  return { key: 'pending', label: 'Pending activation', tone: 'amber', expiresAt: row.expires_at };
}

export const STATUS_TONES = {
  green: { background: '#ECFDF5', color: '#047857', border: '#A7F3D0', icon: 'fa-circle-check' },
  amber: { background: '#FFFBEB', color: '#B45309', border: '#FDE68A', icon: 'fa-hourglass-half' },
  red:   { background: '#FEF2F2', color: '#B91C1C', border: '#FECACA', icon: 'fa-circle-exclamation' },
  grey:  { background: '#F4F4F5', color: '#52525B', border: '#E4E4E7', icon: 'fa-circle-question' }
};

export function isActionNeeded(statusKey) {
  return ['pending', 'expired', 'locked', 'no_code', 'reset_pending'].includes(statusKey);
}

// Simple password strength score 0–4
export function passwordStrength(password) {
  const pwd = password || '';
  let score = 0;
  if (pwd.length >= 8) score++;
  if (pwd.length >= 12) score++;
  if (/[a-z]/.test(pwd) && /[A-Z]/.test(pwd)) score++;
  if (/\d/.test(pwd)) score++;
  if (/[^A-Za-z0-9]/.test(pwd)) score++;
  score = Math.min(4, score);
  if (pwd.length < 6) score = 0;
  const labels = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'];
  const colors = ['#EF4444', '#F97316', '#EAB308', '#22C55E', '#15803D'];
  return { score, label: labels[score], color: colors[score] };
}

export default {
  normalizeActivationCode,
  formatActivationCode,
  buildActivationLink,
  buildInviteMessage,
  buildSignInMessage,
  generateActivationCode,
  fetchActivationStatuses,
  verifyActivation,
  activateTeacherAccount,
  activationResultMessage,
  deriveActivationStatus,
  passwordStrength
};
