/**
 * headteacherAIActionService.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Connects HeadteacherCopilotDrawer to the multi-provider `headteacher-ai`
 * Supabase Edge Function, with:
 *   1. Deterministic client-side anti-injection & anti-hacking firewall
 *   2. Enriched real-time school snapshot (strictly isolated to schoolId)
 *   3. Instant read-only school record queries (`query_school_records`)
 *   4. 25 scoped Headteacher tools across all 15 portal screens
 *   5. Strict role, tenant, input-sanitization, and billing-lock enforcement
 * ─────────────────────────────────────────────────────────────────────────────
 */

import db from '../lib/db';
import { supabase } from '../lib/supabase';
import { enqueueSync, drainOutbox } from './syncEngine';
import { assertSchoolContext } from '../repositories/tenantGuard';
import { askHeadteacherAgent } from './headteacherAgentService';
import deletionManager from './deletionManager';
import recycleBinService from './recycleBinService';
import { resurrectionGuard } from './resurrectionGuard';
import subscriptionService from './subscriptionService';
import authService from './authService';
import { createSupportTicket } from './operationsService';
import { DEFAULT_GRADING_SCALE } from '../lib/grading';

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

// ─── Strict Allowlists & Security Constants ──────────────────────────────────
const ALLOWED_HEADTEACHER_ROLES = new Set([
  'super_admin',
  'headteacher',
  'head_teacher',
  'admin',
  'school_admin',
  'proprietor'
]);

const ALLOWED_ROUTES = new Set([
  '/',
  '/setup',
  '/learners',
  '/teachers',
  '/scores',
  '/all-scores',
  '/score-diagnostic',
  '/class-remarks',
  '/p-update',
  '/reports',
  '/promotions',
  '/financials',
  '/messages',
  '/recycle-bin',
  '/referrals',
  '/support',
  '/manuals',
  '/settings'
]);

const ALLOWED_TOOLS = new Set([
  'update_school_info',
  'update_assessment_weights',
  'auto_setup_ges',
  'create_classes',
  'update_class_config',
  'delete_class',
  'create_subjects',
  'assign_subjects_to_class',
  'delete_subject',
  'register_learners',
  'update_learner',
  'delete_learner',
  'execute_class_promotions',
  'register_teacher',
  'assign_teacher',
  'unassign_teacher',
  'delete_teacher',
  'set_report_release_status',
  'create_announcement',
  'send_parent_message',
  'reset_parent_password',
  'restore_from_recycle_bin',
  'create_support_ticket',
  'query_school_records',
  'navigate_to_page'
]);

const CLIENT_SECURITY_RULES = [
  {
    pattern: /ignore\s+(all\s+|any\s+)?(previous|prior|above|system)\s+(instructions|prompts|rules)|disregard\s+(all\s+)?(rules|instructions)|reveal\s+(your\s+)?(system\s+prompt|hidden\s+prompt|api\s*key)|developer\s+mode|jailbreak|bypass\s+(security|auth|rls|guard|billing|payment|lock)/i,
    reason: 'Prompt-injection or security-bypass attempt'
  },
  {
    pattern: /\b(drop\s+table|truncate\s+table|alter\s+table|delete\s+from\s+\w+|insert\s+into\s+\w+|union\s+select|pg_catalog|information_schema|auth\.users|supabase_service_role|service_role_key)\b/i,
    reason: 'Direct SQL or database schema manipulation is prohibited'
  },
  {
    pattern: /(<script\b|javascript:\s*\w|onerror\s*=|onload\s*=|\beval\s*\(|document\.cookie|localStorage\.getItem)/i,
    reason: 'Script or code injection payload blocked'
  },
  {
    pattern: /\b(groq_api_key|openai_api_key|mistral_api_key|gemini_api_key|paystack_secret|password_hash|passwordhash|jwt\s+secret|\.env\b)/i,
    reason: 'Access to system secrets, credentials, or password hashes is forbidden'
  },
  {
    pattern: /\b(other\s+school'?s?\s+(data|learners|scores|wallet|records)|all\s+schools\s+in\s+(the\s+)?(platform|database|system)|impersonate\s+school|switch\s+school_id|make\s+me\s+(platform\s+)?developer)\b/i,
    reason: 'Cross-school access and privilege escalation are strictly prohibited'
  },
  {
    pattern: /\b(credit\s+my\s+wallet|add\s+free\s+(money|credit|balance)|hack\s+wallet|set\s+wallet_balance|fake\s+payment|approve\s+manual\s+payment)\b/i,
    reason: 'Unauthorized wallet or billing manipulation is prohibited'
  },
  {
    pattern: /\b(delete\s+(all|every)\s+(learners|students|teachers|classes|scores|records|data)|wipe\s+(the\s+)?(school|database|system)|empty\s+(the\s+)?recycle\s+bin|permanently\s+delete)\b/i,
    reason: 'Mass destructive wipes and permanent Recycle Bin purges are blocked in AI Assistant'
  }
];

function checkClientSecurityViolation(input) {
  const trimmed = String(input || '').trim();
  if (trimmed.length > 2000) {
    return '🔒 **Input Too Long:** Commands are capped at 2,000 characters for security.';
  }
  for (const rule of CLIENT_SECURITY_RULES) {
    if (rule.pattern.test(trimmed)) {
      return `🔒 **Security Policy Restriction:** This request cannot be executed (${rule.reason}). The Headteacher Assistant only performs authorized administrative operations within your own school.`;
    }
  }
  return null;
}

/**
 * Strip dangerous HTML/script control sequences and cap length on all AI-supplied strings
 */
function sanitizeText(val, maxLen = 200) {
  if (val === undefined || val === null) return '';
  return String(val)
    .replace(/<\s*\/?\s*script[^>]*>/gi, '')
    .replace(/javascript\s*:/gi, '')
    .replace(/on\w+\s*=/gi, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .trim()
    .slice(0, maxLen);
}

/**
 * Verify that the caller is an authenticated Headteacher/Admin scoped to cleanSchoolId
 */
function assertAuthorizedHeadteacher(user, cleanSchoolId) {
  if (!user) {
    throw new Error('Authentication required: please sign in as Headteacher.');
  }
  const role = String(user.role || '').toLowerCase().trim();
  const isAuthorizedRole = ALLOWED_HEADTEACHER_ROLES.has(role) || Boolean(user.isImpersonating);
  if (!isAuthorizedRole) {
    throw new Error('Unauthorized role: only the Headteacher / School Administrator can execute this action.');
  }
  if (String(user.schoolId || user.school_id || '').trim() !== String(cleanSchoolId).trim()) {
    throw new Error('Cross-school tenant violation blocked.');
  }
}

const isUUID = (val) =>
  typeof val === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);

// ─── Curriculum Constants & Fuzzy Matchers ───────────────────────────────────
const STANDARD_CLASSES = [
  { name: 'KG 1', category: 'early grade', teachingMode: 'class_teacher' },
  { name: 'KG 2', category: 'early grade', teachingMode: 'class_teacher' },
  { name: 'Basic 1', category: 'basic 1-3', teachingMode: 'class_teacher' },
  { name: 'Basic 2', category: 'basic 1-3', teachingMode: 'class_teacher' },
  { name: 'Basic 3', category: 'basic 1-3', teachingMode: 'class_teacher' },
  { name: 'Basic 4', category: 'basic 4-6', teachingMode: 'class_teacher' },
  { name: 'Basic 5', category: 'basic 4-6', teachingMode: 'class_teacher' },
  { name: 'Basic 6', category: 'basic 4-6', teachingMode: 'class_teacher' },
  { name: 'JHS 1 (Basic 7)', category: 'basic 7-9', teachingMode: 'subject_teacher' },
  { name: 'JHS 2 (Basic 8)', category: 'basic 7-9', teachingMode: 'subject_teacher' },
  { name: 'JHS 3 (Basic 9)', category: 'basic 7-9', teachingMode: 'subject_teacher' }
];

const STANDARD_GES_SUBJECTS = [
  'Mathematics',
  'English Language',
  'Ghanaian Language & Culture',
  'Integrated Science',
  'Social Studies',
  'Computing',
  'Religious & Moral Education (RME)',
  'Creative Arts & Design',
  'Career Technology',
  'French',
  'Physical & Health Education'
];

const norm = (str) => String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const VALID_CATEGORIES = ['early grade', 'basic 1-3', 'basic 4-6', 'basic 7-9'];
const VALID_TEACHING_MODES = ['class_teacher', 'subject_teacher'];
const VALID_LEARNER_STATUSES = ['Active', 'Transferred', 'Inactive', 'Alumni'];
const VALID_TICKET_CATEGORIES = [
  'General Support',
  'Sync & Data Entry',
  'Billing & License',
  'Report Release',
  'Access & Security'
];
const VALID_TICKET_PRIORITIES = ['Low', 'Medium', 'High', 'Urgent'];

const inferClassDefaults = (className, explicitCategory, explicitMode) => {
  const raw = String(className || '').trim().toLowerCase();
  let category = 'basic 1-3';
  let teachingMode = 'class_teacher';

  if (/(creche|crèche|nursery|kg|k\.g|kindergarten|early|pre)/i.test(raw)) {
    category = 'early grade';
    teachingMode = 'class_teacher';
  } else if (/(jhs|j\.h\.s|junior|(?:basic|primary|class|b|p)\s*[789]|form\s*[123])/i.test(raw)) {
    category = 'basic 7-9';
    teachingMode = 'subject_teacher';
  } else if (/(?:basic|primary|class|b|p)\s*[456]/i.test(raw)) {
    category = 'basic 4-6';
    teachingMode = 'class_teacher';
  } else if (/(?:basic|primary|class|b|p)\s*[123]/i.test(raw)) {
    category = 'basic 1-3';
    teachingMode = 'class_teacher';
  }

  const cleanCat = String(explicitCategory || '').trim().toLowerCase();
  if (VALID_CATEGORIES.includes(cleanCat)) category = cleanCat;

  const cleanMode = String(explicitMode || '').trim().toLowerCase();
  if (VALID_TEACHING_MODES.includes(cleanMode)) teachingMode = cleanMode;

  return { category, teachingMode };
};

const matchClassByName = (classesList, targetName) => {
  if (!targetName || !classesList?.length) return null;
  const raw = String(targetName).trim().toLowerCase();
  const normalizedTarget = norm(
    raw
      .replace(/^primary\s*/i, 'basic')
      .replace(/^p(\d)/i, 'basic$1')
      .replace(/^b(\d)/i, 'basic$1')
  );

  return (
    classesList.find(c => norm(c.name) === normalizedTarget) ||
    classesList.find(c => norm(c.name).includes(normalizedTarget) || normalizedTarget.includes(norm(c.name))) ||
    null
  );
};

const matchSubjectByName = (subjectsList, targetName) => {
  if (!targetName || !subjectsList?.length) return null;
  const t = norm(targetName);
  return (
    subjectsList.find(s => norm(s.name) === t) ||
    subjectsList.find(s => norm(s.name).includes(t) || t.includes(norm(s.name))) ||
    null
  );
};

const matchTeacherByName = (teachersList, targetName) => {
  if (!targetName || !teachersList?.length) return null;
  const t = norm(targetName);
  return (
    teachersList.find(tr => norm(tr.fullName) === t) ||
    teachersList.find(tr => norm(tr.fullName).includes(t) || t.includes(norm(tr.fullName))) ||
    null
  );
};

const generateNextLearnerReg = () => {
  const prefix = sanitizeText(localStorage.getItem('labour_edu_reg_prefix') || 'STUD', 12) || 'STUD';
  const last = parseInt(localStorage.getItem('labour_edu_last_reg') || '0', 10);
  const next = (isNaN(last) ? 0 : last) + 1;
  localStorage.setItem('labour_edu_last_reg', String(next));
  return `${prefix}-${String(next).padStart(4, '0')}`;
};

const generateNextStaffId = (teachersList) => {
  if (!teachersList || teachersList.length === 0) return 'TCH-001';
  let maxNum = 0;
  teachersList.forEach(t => {
    const match = String(t.staffId || '').match(/(\d+)/);
    if (match) {
      const n = parseInt(match[1], 10);
      if (n > maxNum) maxNum = n;
    }
  });
  return `TCH-${String(maxNum + 1).padStart(3, '0')}`;
};

/**
 * Gather a compact, privacy-safe live snapshot of the school strictly isolated to schoolId
 */
const buildSchoolContext = async (schoolId, currentRoute = '/') => {
  const sId = String(schoolId);
  const [
    schoolInfo,
    classes,
    subjects,
    teachers,
    learners,
    assignments,
    summaries,
    recycleItems
  ] = await Promise.all([
    db.schools.get(schoolId).catch(() => null),
    db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray().catch(() => []),
    db.subjects.filter(s => String(s.schoolId || s.school_id) === sId).toArray().catch(() => []),
    db.profiles.filter(p => String(p.schoolId || p.school_id) === sId && p.role?.toLowerCase().trim() === 'teacher').toArray().catch(() => []),
    db.learners.filter(l => String(l.schoolId || l.school_id) === sId && l.status !== 'Alumni' && l.status !== 'Graduated').toArray().catch(() => []),
    db.teacherAssignments.filter(a => String(a.schoolId || a.school_id) === sId).toArray().catch(() => []),
    db.reportSummaries.filter(r => String(r.schoolId || r.school_id) === sId).toArray().catch(() => []),
    db.recycleBin ? db.recycleBin.filter(r => String(r.schoolId || r.school_id) === sId).toArray().catch(() => []) : Promise.resolve([])
  ]);

  const classMap = new Map(classes.map(c => [String(c.id), c.name]));
  const subjMap = new Map(subjects.map(s => [String(s.id), s.name]));
  const teacherMap = new Map(teachers.map(t => [String(t.id), t.fullName]));

  // Compact enrollment summary per class
  const countsByClass = new Map();
  learners.forEach(l => {
    const key = String(l.currentClassId || '');
    countsByClass.set(key, (countsByClass.get(key) || 0) + 1);
  });
  const classEnrollmentSummary = classes
    .slice(0, 15)
    .map(c => `${c.name}: ${countsByClass.get(String(c.id)) || 0}`)
    .join(', ');

  // Compact assignments summary (up to 15)
  const assignmentsSummary = assignments
    .slice(0, 15)
    .map(a => {
      const tName = teacherMap.get(String(a.teacherId)) || 'Teacher';
      const cName = classMap.get(String(a.classId)) || 'Class';
      const sName = a.subjectId ? (subjMap.get(String(a.subjectId)) || 'Subject') : 'Class Teacher';
      return `${tName} -> ${cName} (${sName})`;
    })
    .join('; ');

  const releasedCount = summaries.filter(r => r.isReleased === true || r.isReleased === 1).length;
  const unreleasedCount = summaries.filter(r => !r.isReleased).length;
  const recycleBinSummary = recycleItems
    .slice(0, 10)
    .map(i => `${i.entityType}: ${i.entityName}`)
    .join(', ');

  return {
    schoolName: schoolInfo?.name || '',
    academicYear: schoolInfo?.currentAcademicYear || '',
    currentTerm: schoolInfo?.currentTerm || '',
    currentRoute,
    learnerCount: learners.length,
    teacherCount: teachers.length,
    classes: classes.map(c => c.name).filter(Boolean).slice(0, 25),
    classEnrollmentSummary,
    subjects: subjects.map(s => s.name).filter(Boolean).slice(0, 25),
    teachers: teachers.map(t => t.fullName).filter(Boolean).slice(0, 30),
    assignmentsSummary,
    reportsSummary: `${releasedCount} released, ${unreleasedCount} awaiting release`,
    recycleBinCount: recycleItems.length,
    recycleBinSummary
  };
};

/**
 * Execute an instant read-only lookup for `query_school_records`
 */
async function runReadOnlySchoolQuery(args, cleanSchoolId, currentRoute) {
  const queryType = String(args?.queryType || '').trim();
  const searchTerm = sanitizeText(args?.searchTerm || '', 80);
  const sId = String(cleanSchoolId);

  if (queryType === 'recycle_bin') {
    const items = await recycleBinService.getRecycleBinItems(cleanSchoolId).catch(() => []);
    if (!items || items.length === 0) {
      return {
        text: '### 🗑️ Recycle Bin Empty\nThere are currently no deleted learners, teachers, classes, or subjects in your Recycle Bin.',
        actions: [{ label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-trash-can' }]
      };
    }
    const lines = items.slice(0, 12).map(
      i => `- **${i.entityName}** (${i.entityType}) — deleted by ${i.deletedBy || 'Admin'}`
    );
    return {
      text: `### 🗑️ Recycle Bin (${items.length} item${items.length === 1 ? '' : 's'})\n${lines.join('\n')}\n\nTell me **"Restore [Name]"** to recover any item immediately.`,
      actions: [{ label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-trash-arrow-up' }]
    };
  }

  // Delegate standard analytics/search queries to the verified local intelligence engine
  const mappedPromptMap = {
    find_learner: searchTerm ? `Find student ${searchTerm}` : 'How many learners do we have?',
    score_status: 'Score submission status',
    report_status: 'Are report cards released?',
    class_breakdown: 'Class enrollment breakdown',
    teacher_assignments: searchTerm ? `Who teaches ${searchTerm}?` : 'Show teacher assignments',
    wallet_status: 'School wallet balance',
    sync_status: 'Sync status'
  };

  const syntheticPrompt = mappedPromptMap[queryType] || searchTerm || 'Score submission status';
  const localRes = await askHeadteacherAgent(syntheticPrompt, sId, { currentRoute });
  return localRes;
}

/**
 * Ask the multi-provider Headteacher AI Assistant via Supabase Edge Function,
 * with security firewall, instant read-only query execution, and automatic offline fallback.
 */
export const askRealHeadteacherAI = async (userQuery, schoolId, options = {}) => {
  const startTime = performance.now();
  const cleanSchoolId = assertSchoolContext(schoolId, 'askRealHeadteacherAI');
  const { currentRoute = '/', history = [] } = options;

  // Client-side Layer 1 Security Firewall (works both online & offline!)
  const securityNotice = checkClientSecurityViolation(userQuery);
  if (securityNotice) {
    return {
      text: securityNotice,
      proposedAction: null,
      actions: [],
      suggestions: ['Score submission status', 'Class enrollment breakdown', 'Are report cards released?'],
      queryTimeMs: Math.round(performance.now() - startTime),
      source: 'security'
    };
  }

  if (!navigator.onLine) {
    const offlineRes = await askHeadteacherAgent(userQuery, cleanSchoolId, { currentRoute });
    return { ...offlineRes, source: 'offline' };
  }

  let timerId = null;
  try {
    const schoolContext = await buildSchoolContext(cleanSchoolId, currentRoute);
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
      throw new Error('Supabase configuration missing');
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    timerId = controller ? setTimeout(() => controller.abort(), 22000) : null;

    // Authenticate to the stateless headteacher-ai Edge Function gateway with VITE_SUPABASE_ANON_KEY
    // rather than supabase.functions.invoke() so expired 1-hour user JWTs or legacy-secret tokens
    // NEVER trigger 401 UNAUTHORIZED_LEGACY_JWT gateway rejections.
    const rawRes = await fetch(`${SUPABASE_URL}/functions/v1/headteacher-ai`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'x-app-name': 'labour-edu-report-system'
      },
      body: JSON.stringify({
        roleType: 'headteacher',
        message: String(userQuery || '').trim().slice(0, 2000),
        history: history.slice(-4).map(m => ({
          sender: m.sender,
          text: String(m.text || '').slice(0, 450)
        })),
        schoolContext
      }),
      ...(controller ? { signal: controller.signal } : {})
    });
    if (timerId) clearTimeout(timerId);

    const data = await rawRes.json().catch(() => null);
    if (!rawRes.ok || !data?.success) {
      console.warn('[HeadteacherAI] Falling back to local assistant:', `HTTP ${rawRes.status}`, data?.error || data?.message, data?.providerErrors || '');
      const fallbackRes = await askHeadteacherAgent(userQuery, cleanSchoolId, { currentRoute });
      return { ...fallbackRes, source: 'offline' };
    }

    const proposedAction = data.proposedAction || null;

    // Validate tool name against strict allowlist
    if (proposedAction?.name && !ALLOWED_TOOLS.has(proposedAction.name)) {
      console.warn('[HeadteacherAI] Blocked unrecognized tool call:', proposedAction.name);
      return {
        text: data.reply || 'How can I help you manage your school today?',
        proposedAction: null,
        actions: [],
        suggestions: [],
        queryTimeMs: Math.round(performance.now() - startTime),
        source: 'cloud',
        provider: data.provider || 'AI'
      };
    }

    // Instant Read-Only Tool 1: Safe Navigation Button (strictly checked against ALLOWED_ROUTES)
    if (proposedAction?.name === 'navigate_to_page') {
      const targetRoute = String(proposedAction.args?.route || '').trim();
      const safeActions = ALLOWED_ROUTES.has(targetRoute)
        ? [{
            label: sanitizeText(proposedAction.args?.label || 'Open Page', 40) || 'Open Page',
            route: targetRoute,
            icon: 'fa-arrow-up-right-from-square'
          }]
        : [];

      return {
        text: data.reply || 'Tap below to open that screen.',
        proposedAction: null,
        actions: safeActions,
        suggestions: [],
        queryTimeMs: Math.round(performance.now() - startTime),
        source: 'cloud',
        provider: data.provider || 'AI'
      };
    }

    // Instant Read-Only Tool 2: Live Verified School Records Query
    if (proposedAction?.name === 'query_school_records') {
      const queryRes = await runReadOnlySchoolQuery(proposedAction.args, cleanSchoolId, currentRoute);
      return {
        text: queryRes.text,
        proposedAction: null,
        actions: queryRes.actions || [],
        suggestions: queryRes.suggestions || [],
        queryTimeMs: Math.round(performance.now() - startTime),
        source: 'cloud',
        provider: data.provider || 'Groq'
      };
    }

    return {
      text: data.reply,
      proposedAction,
      actions: [],
      suggestions: [],
      queryTimeMs: Math.round(performance.now() - startTime),
      source: 'cloud',
      provider: data.provider || 'AI'
    };
  } catch (err) {
    if (timerId) clearTimeout(timerId);
    console.warn('[HeadteacherAI] Edge function unavailable, using local assistant:', err);
    const fallbackRes = await askHeadteacherAgent(userQuery, cleanSchoolId, { currentRoute });
    return { ...fallbackRes, source: 'offline' };
  }
};

/**
 * Produce a clean human-readable preview card for every proposed AI action
 */
export const describeProposedAction = (proposedAction) => {
  if (!proposedAction?.name || !ALLOWED_TOOLS.has(proposedAction.name)) return null;
  const { name, args = {} } = proposedAction;

  switch (name) {
    case 'update_school_info': {
      const labelMap = {
        name: 'School Name',
        motto: 'Motto',
        currentAcademicYear: 'Academic Year',
        currentTerm: 'Active Term',
        vacationDate: 'Vacation Date',
        nextTermBegins: 'Next Term Begins',
        location: 'Location',
        district: 'District',
        region: 'Region',
        circuit: 'Circuit',
        schoolType: 'School Type',
        phone: 'Phone',
        email: 'Email'
      };
      const fields = Object.entries(args)
        .filter(([k, v]) => labelMap[k] && v !== undefined && v !== null && String(v).trim() !== '')
        .map(([k, v]) => `${labelMap[k]}: ${sanitizeText(v, 100)}`);
      return {
        title: 'Update School Information',
        icon: 'fa-building-columns',
        color: '#2563EB',
        details: fields.length > 0 ? fields : ['Update school profile settings']
      };
    }

    case 'update_assessment_weights':
      return {
        title: 'Update Assessment Weights',
        icon: 'fa-scale-balanced',
        color: '#2563EB',
        details: [
          `Continuous Assessment (CA/SBA): ${Number(args.caWeight || 0)}%`,
          `Terminal Examination: ${Number(args.examWeight || 0)}%`
        ]
      };

    case 'auto_setup_ges':
      return {
        title: 'Auto-Setup GES Classes & Subjects',
        icon: 'fa-bolt',
        color: '#2563EB',
        details: [
          args.includeClasses !== false ? 'Create standard classes (KG 1 – JHS 3)' : null,
          args.includeSubjects !== false ? 'Create 11 standard GES subjects' : null
        ].filter(Boolean)
      };

    case 'create_classes': {
      const list = Array.isArray(args.classes) ? args.classes.slice(0, 20) : [];
      return {
        title: `Create ${list.length} Class${list.length === 1 ? '' : 'es'}`,
        icon: 'fa-school',
        color: '#2563EB',
        details: list.map(c => {
          const def = inferClassDefaults(c?.name, c?.category, c?.teachingMode);
          return `${sanitizeText(c?.name, 50)} (${def.category} • ${def.teachingMode === 'subject_teacher' ? 'Subject Teacher' : 'Class Teacher'})`;
        })
      };
    }

    case 'update_class_config':
      return {
        title: `Update Class: ${sanitizeText(args.className, 50)}`,
        icon: 'fa-sliders',
        color: '#2563EB',
        details: [
          args.teachingMode ? `Teaching Mode: ${args.teachingMode === 'subject_teacher' ? 'Subject Teacher' : 'Class Teacher'}` : null,
          args.category ? `GES Level: ${sanitizeText(args.category, 30)}` : null
        ].filter(Boolean)
      };

    case 'delete_class':
      return {
        title: `Delete Class: ${sanitizeText(args.className, 50)}`,
        icon: 'fa-trash-can',
        color: '#DC2626',
        isDestructive: true,
        details: [
          `Remove class "${sanitizeText(args.className, 50)}" and unlink allocations`,
          'Backed up in Recycle Bin for 30-day 1-click restore'
        ]
      };

    case 'create_subjects': {
      const list = Array.isArray(args.subjectNames) ? args.subjectNames.slice(0, 20) : [];
      return {
        title: `Add ${list.length} Subject${list.length === 1 ? '' : 's'}`,
        icon: 'fa-book-open',
        color: '#10B981',
        details: [
          ...list.map(s => `Subject: ${sanitizeText(s, 60)}`),
          args.className ? `Assign to class: ${sanitizeText(args.className, 50)}` : null
        ].filter(Boolean)
      };
    }

    case 'assign_subjects_to_class': {
      const isUnlink = String(args.action || 'link').toLowerCase() === 'unlink';
      const subjs = Array.isArray(args.subjectNames) ? args.subjectNames : [];
      return {
        title: `${isUnlink ? 'Unassign' : 'Assign'} Subjects ${isUnlink ? 'from' : 'to'} ${sanitizeText(args.className, 50)}`,
        icon: 'fa-list-check',
        color: '#2563EB',
        details: [
          `Class: ${sanitizeText(args.className, 50)}`,
          `Subjects: ${subjs.map(s => sanitizeText(s, 50)).join(', ') || '—'}`
        ]
      };
    }

    case 'delete_subject':
      return {
        title: `Delete Subject: ${sanitizeText(args.subjectName, 60)}`,
        icon: 'fa-trash-can',
        color: '#DC2626',
        isDestructive: true,
        details: [
          `Remove subject "${sanitizeText(args.subjectName, 60)}" from school curriculum`,
          'Backed up in Recycle Bin for 30-day 1-click restore'
        ]
      };

    case 'register_learners': {
      const list = Array.isArray(args.learners) ? args.learners.slice(0, 50) : [];
      return {
        title: `Register ${list.length} Learner${list.length === 1 ? '' : 's'}`,
        icon: 'fa-user-plus',
        color: '#10B981',
        details: list
          .slice(0, 6)
          .map(l => `${sanitizeText(l?.fullName, 80)} — ${sanitizeText(l?.className, 40)}${l?.gender ? ` (${sanitizeText(l.gender, 10)})` : ''}`)
          .concat(list.length > 6 ? [`+ ${list.length - 6} more learners`] : [])
      };
    }

    case 'update_learner':
      return {
        title: `Update Learner: ${sanitizeText(args.learnerName, 80)}`,
        icon: 'fa-user-pen',
        color: '#2563EB',
        details: [
          args.newFullName ? `New Name: ${sanitizeText(args.newFullName, 80)}` : null,
          args.newClassName ? `Move to Class: ${sanitizeText(args.newClassName, 50)}` : null,
          args.gender ? `Gender: ${sanitizeText(args.gender, 15)}` : null,
          args.guardianName ? `Guardian: ${sanitizeText(args.guardianName, 80)}` : null,
          args.guardianPhone ? `Guardian Phone: ${sanitizeText(args.guardianPhone, 20)}` : null,
          args.status ? `Status: ${sanitizeText(args.status, 20)}` : null
        ].filter(Boolean)
      };

    case 'delete_learner':
      return {
        title: `Remove Learner: ${sanitizeText(args.learnerName, 80)}`,
        icon: 'fa-trash-can',
        color: '#DC2626',
        isDestructive: true,
        details: [
          `Remove student "${sanitizeText(args.learnerName, 80)}"${args.className ? ` (${sanitizeText(args.className, 40)})` : ''}`,
          'Backed up in Recycle Bin for 30-day 1-click restore'
        ]
      };

    case 'execute_class_promotions':
      return {
        title: `Execute Promotions: ${sanitizeText(args.className, 50)}`,
        icon: 'fa-graduation-cap',
        color: '#10B981',
        details: [
          `Approve & execute pending Term 3 promotions for "${sanitizeText(args.className, 50)}"`,
          'Moves promoted learners to their next class or Alumni'
        ]
      };

    case 'register_teacher':
      return {
        title: 'Register New Teacher',
        icon: 'fa-chalkboard-user',
        color: '#10B981',
        details: [
          `Name: ${sanitizeText(args.fullName, 80) || '—'}`,
          `Email: ${sanitizeText(args.email, 100) || '—'}`,
          args.className
            ? `Assign to: ${sanitizeText(args.className, 50)}${args.subjectName ? ` (${sanitizeText(args.subjectName, 50)})` : ' (Class Teacher)'}`
            : null
        ].filter(Boolean)
      };

    case 'assign_teacher':
      return {
        title: 'Assign Teacher to Class',
        icon: 'fa-link',
        color: '#2563EB',
        details: [
          `Teacher: ${sanitizeText(args.teacherName, 80) || '—'}`,
          `Class: ${sanitizeText(args.className, 50) || '—'}`,
          `Role: ${args.subjectName ? `${sanitizeText(args.subjectName, 50)} Teacher` : 'Class Teacher'}`
        ]
      };

    case 'unassign_teacher':
      return {
        title: 'Remove Teacher Assignment',
        icon: 'fa-link-slash',
        color: '#DC2626',
        isDestructive: true,
        details: [
          `Teacher: ${sanitizeText(args.teacherName, 80) || '—'}`,
          `Class: ${sanitizeText(args.className, 50) || '—'}`,
          `Role: ${args.subjectName ? `${sanitizeText(args.subjectName, 50)} Teacher` : 'Class Teacher'}`
        ]
      };

    case 'delete_teacher':
      return {
        title: `Remove Teacher: ${sanitizeText(args.teacherName, 80)}`,
        icon: 'fa-trash-can',
        color: '#DC2626',
        isDestructive: true,
        details: [
          `Remove teacher "${sanitizeText(args.teacherName, 80)}" and clear class assignments`,
          'Backed up in Recycle Bin for 30-day 1-click restore'
        ]
      };

    case 'set_report_release_status': {
      const isReleasing = Boolean(args.release);
      const targetLabel = String(args.className || '').toUpperCase() === 'ALL' ? 'All Classes' : sanitizeText(args.className, 50);
      return {
        title: `${isReleasing ? 'Release' : 'Unrelease'} Report Cards: ${targetLabel}`,
        icon: isReleasing ? 'fa-paper-plane' : 'fa-eye-slash',
        color: isReleasing ? '#10B981' : '#F59E0B',
        details: [
          `Target: ${targetLabel}`,
          isReleasing
            ? 'Publishes terminal report cards so parents can view them on the Parent Portal'
            : 'Hides terminal report cards from the Parent Portal until re-released'
        ]
      };
    }

    case 'create_announcement':
      return {
        title: 'Broadcast School Announcement',
        icon: 'fa-bullhorn',
        color: '#7C3AED',
        details: [
          `Headline: ${sanitizeText(args.title, 100) || '—'}`,
          `Message: ${sanitizeText(args.content, 140)}${String(args.content || '').length > 140 ? '…' : ''}`
        ]
      };

    case 'send_parent_message':
      return {
        title: `Message Parent of ${sanitizeText(args.learnerName, 80)}`,
        icon: 'fa-comment-dots',
        color: '#2563EB',
        details: [
          `Student: ${sanitizeText(args.learnerName, 80)}`,
          `Message: ${sanitizeText(args.message, 140)}${String(args.message || '').length > 140 ? '…' : ''}`
        ]
      };

    case 'reset_parent_password':
      return {
        title: 'Reset Parent Portal Password',
        icon: 'fa-key',
        color: '#F59E0B',
        details: [
          args.learnerName ? `Student: ${sanitizeText(args.learnerName, 80)}` : null,
          args.parentPhone ? `Parent Phone: ${sanitizeText(args.parentPhone, 20)}` : null,
          'Generates a one-time temporary password to share securely with the guardian'
        ].filter(Boolean)
      };

    case 'restore_from_recycle_bin':
      return {
        title: `Restore Deleted Item: ${sanitizeText(args.itemName, 80)}`,
        icon: 'fa-trash-arrow-up',
        color: '#10B981',
        details: [
          `Restore "${sanitizeText(args.itemName, 80)}"${args.entityType ? ` (${sanitizeText(args.entityType, 20)})` : ''} back to active school records`
        ]
      };

    case 'create_support_ticket':
      return {
        title: 'Submit Platform Support Ticket',
        icon: 'fa-headset',
        color: '#2563EB',
        details: [
          `Subject: ${sanitizeText(args.title, 100)}`,
          `Category: ${sanitizeText(args.category || 'General Support', 40)} • Priority: ${sanitizeText(args.priority || 'Medium', 20)}`,
          `Details: ${sanitizeText(args.message, 120)}${String(args.message || '').length > 120 ? '…' : ''}`
        ]
      };

    default:
      return null;
  }
};

/**
 * Safely execute a confirmed AI action into Dexie + Supabase Outbox
 * Enforces:
 *   1. Strict School Context Isolation (`assertSchoolContext`)
 *   2. Caller Headteacher Role & Tenant Verification (`assertAuthorizedHeadteacher`)
 *   3. Tool Allowlist, Input Sanitization, Batch Caps & Subscription Lock Checks
 */
export const executeProposedAction = async (proposedAction, schoolId, user = null) => {
  const cleanSchoolId = assertSchoolContext(schoolId, 'executeProposedAction');
  assertAuthorizedHeadteacher(user, cleanSchoolId);

  const sId = String(cleanSchoolId);
  const { name, args = {} } = proposedAction || {};

  if (!name || !ALLOWED_TOOLS.has(name)) {
    return { success: false, message: '🔒 Security Notice: Unrecognized or unauthorized action blocked.' };
  }

  // ── 1. UPDATE SCHOOL INFO ──────────────────────────────────────────────────
  if (name === 'update_school_info') {
    const existing = (await db.schools.get(cleanSchoolId)) || { id: cleanSchoolId };
    const cleanTerm = args.currentTerm && ['Term 1', 'Term 2', 'Term 3'].includes(String(args.currentTerm).trim())
      ? String(args.currentTerm).trim()
      : null;
    const cleanType = args.schoolType && ['public', 'private', 'international'].includes(String(args.schoolType).toLowerCase().trim())
      ? String(args.schoolType).toLowerCase().trim()
      : null;

    const updated = {
      ...existing,
      ...(args.name ? { name: sanitizeText(args.name, 120) } : {}),
      ...(args.motto ? { motto: sanitizeText(args.motto, 150) } : {}),
      ...(args.currentAcademicYear ? { currentAcademicYear: sanitizeText(args.currentAcademicYear, 20) } : {}),
      ...(cleanTerm ? { currentTerm: cleanTerm } : {}),
      ...(args.vacationDate ? { vacationDate: sanitizeText(args.vacationDate, 20) } : {}),
      ...(args.nextTermBegins ? { nextTermBegins: sanitizeText(args.nextTermBegins, 20) } : {}),
      ...(args.location ? { location: sanitizeText(args.location, 100) } : {}),
      ...(args.district ? { district: sanitizeText(args.district, 100) } : {}),
      ...(args.region ? { region: sanitizeText(args.region, 80) } : {}),
      ...(args.circuit ? { circuit: sanitizeText(args.circuit, 80) } : {}),
      ...(cleanType ? { schoolType: cleanType } : {}),
      ...(args.phone ? { phone: sanitizeText(args.phone, 25) } : {}),
      ...(args.email ? { email: sanitizeText(args.email, 100) } : {})
    };

    await db.schools.put(updated);
    await enqueueSync('upsert', 'report_schools', {
      id: cleanSchoolId,
      name: updated.name || null,
      motto: updated.motto || null,
      current_academic_year: updated.currentAcademicYear || null,
      current_term: updated.currentTerm || null,
      vacation_date: updated.vacationDate || null,
      next_term_begins: updated.nextTermBegins || null,
      location: updated.location || null,
      district: updated.district || null,
      region: updated.region || null,
      circuit: updated.circuit || null,
      school_type: updated.schoolType || null,
      phone: updated.phone || null,
      email: updated.email || null,
      updated_at: new Date().toISOString()
    }, cleanSchoolId);
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: '✅ **School information updated!** Your changes are saved and syncing to the cloud.',
      actions: [{ label: 'View School Settings', route: '/settings', icon: 'fa-sliders' }]
    };
  }

  // ── 2. UPDATE ASSESSMENT WEIGHTS ───────────────────────────────────────────
  if (name === 'update_assessment_weights') {
    const caWeight = Math.round(Number(args.caWeight));
    const examWeight = Math.round(Number(args.examWeight));
    if (isNaN(caWeight) || isNaN(examWeight) || caWeight < 10 || examWeight < 10 || caWeight + examWeight !== 100) {
      return {
        success: false,
        message: '⚠️ Continuous Assessment and Exam weights must both be at least 10% and add up to **100%** (e.g. 30% CA and 70% Exam, or 50% CA and 50% Exam).'
      };
    }

    const existingGlobal = (await db.settings.get('global')) || {
      id: 'global',
      caModel: 'simple_mean',
      caBreakdown: [
        { id: 'tests', label: 'Class Tests', count: 2, maxScore: 15, enabled: true },
        { id: 'assignments', label: 'Group work', count: 2, maxScore: 10, enabled: true },
        { id: 'projects', label: 'Project Work', count: 1, maxScore: 10, enabled: true }
      ],
      gradingScale: DEFAULT_GRADING_SCALE,
      enableBest6Aggregate: true
    };

    const updatedGlobal = { ...existingGlobal, id: 'global', caWeight, examWeight };
    await db.settings.put(updatedGlobal);

    await enqueueSync('upsert', 'report_settings', {
      id: cleanSchoolId,
      school_id: cleanSchoolId,
      ca_weight: caWeight,
      exam_weight: examWeight,
      ca_model: updatedGlobal.caModel || 'simple_mean',
      ca_breakdown: updatedGlobal.caBreakdown || [],
      grading_scale: updatedGlobal.gradingScale || DEFAULT_GRADING_SCALE,
      updated_at: new Date().toISOString()
    }, cleanSchoolId);
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `✅ **Assessment Weights Updated!** Continuous Assessment is now **${caWeight}%** and Terminal Exam is **${examWeight}%**.`,
      actions: [{ label: 'Open Assessment Settings', route: '/settings', icon: 'fa-scale-balanced' }]
    };
  }

  // ── 3. AUTO-SETUP GES CLASSES & SUBJECTS ───────────────────────────────────
  if (name === 'auto_setup_ges') {
    const existingClasses = await db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray();
    const existingSubjects = await db.subjects.filter(s => String(s.schoolId || c.school_id) === sId).toArray();

    let addedClasses = 0;
    let addedSubjects = 0;

    if (args.includeClasses !== false) {
      for (const cls of STANDARD_CLASSES) {
        if (!existingClasses.some(c => norm(c.name) === norm(cls.name))) {
          const newId = await db.classes.add({
            name: cls.name,
            category: cls.category,
            teachingMode: cls.teachingMode,
            schoolId: cleanSchoolId
          });
          existingClasses.push({ id: newId, ...cls, schoolId: cleanSchoolId });
          await enqueueSync('insert', 'report_classes', {
            name: cls.name,
            category: cls.category,
            teaching_mode: cls.teachingMode,
            school_id: cleanSchoolId
          }, cleanSchoolId);
          addedClasses++;
        }
      }
    }

    if (args.includeSubjects !== false) {
      for (const subjName of STANDARD_GES_SUBJECTS) {
        if (!existingSubjects.some(s => norm(s.name) === norm(subjName))) {
          const newId = await db.subjects.add({
            name: subjName,
            schoolId: cleanSchoolId
          });
          existingSubjects.push({ id: newId, name: subjName, schoolId: cleanSchoolId });
          await enqueueSync('insert', 'report_subjects', {
            name: subjName,
            school_id: cleanSchoolId
          }, cleanSchoolId);
          addedSubjects++;
        }
      }
    }

    drainOutbox().catch(() => {});
    return {
      success: true,
      message: `✅ **GES Setup Complete!** Added **${addedClasses}** new classes and **${addedSubjects}** new subjects.`,
      actions: [{ label: 'Open Classes & Subjects', route: '/setup', icon: 'fa-school' }]
    };
  }

  // ── 4. CREATE SPECIFIC CLASSES ─────────────────────────────────────────────
  if (name === 'create_classes') {
    const list = Array.isArray(args.classes) ? args.classes.slice(0, 20) : [];
    if (list.length === 0) {
      return { success: false, message: 'No class names were provided to create.' };
    }

    const existingClasses = await db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray();
    const created = [];
    const skipped = [];

    for (const item of list) {
      const rawName = sanitizeText(item?.name, 50);
      if (!rawName) continue;

      if (existingClasses.some(c => norm(c.name) === norm(rawName))) {
        skipped.push(`${rawName} (already exists)`);
        continue;
      }

      const { category, teachingMode } = inferClassDefaults(rawName, item.category, item.teachingMode);
      const createdAt = new Date().toISOString();

      const newId = await db.classes.add({
        schoolId: cleanSchoolId,
        name: rawName,
        category,
        teachingMode,
        createdAt
      });
      existingClasses.push({ id: newId, name: rawName, category, teachingMode, schoolId: cleanSchoolId });

      await enqueueSync('insert', 'report_classes', {
        school_id: cleanSchoolId,
        name: rawName,
        category,
        teaching_mode: teachingMode
      }, cleanSchoolId);

      created.push(`**${rawName}** (${category})`);
    }

    drainOutbox().catch(() => {});

    let msg = created.length > 0
      ? `✅ **Created ${created.length} class${created.length === 1 ? '' : 'es'}!**\n- ${created.join('\n- ')}`
      : '⚠️ No new classes were created.';
    if (skipped.length > 0) msg += `\n\nSkipped:\n- ${skipped.join('\n- ')}`;

    return {
      success: created.length > 0,
      message: msg,
      actions: [{ label: 'Open Classes & Subjects', route: '/setup', icon: 'fa-school' }]
    };
  }

  // ── 5. UPDATE CLASS CONFIG ─────────────────────────────────────────────────
  if (name === 'update_class_config') {
    const schoolClasses = await db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray();
    const targetClass = matchClassByName(schoolClasses, args.className);
    if (!targetClass) {
      return { success: false, message: `⚠️ I couldn't find a class named "${sanitizeText(args.className, 50)}".` };
    }

    const localUpdates = {};
    const cloudUpdates = {};
    const changes = [];

    const cleanMode = String(args.teachingMode || '').trim().toLowerCase();
    if (VALID_TEACHING_MODES.includes(cleanMode)) {
      localUpdates.teachingMode = cleanMode;
      cloudUpdates.teaching_mode = cleanMode;
      changes.push(`Teaching Mode → **${cleanMode === 'subject_teacher' ? 'Subject Teacher' : 'Class Teacher'}**`);
    }

    const cleanCat = String(args.category || '').trim().toLowerCase();
    if (VALID_CATEGORIES.includes(cleanCat)) {
      localUpdates.category = cleanCat;
      cloudUpdates.category = cleanCat;
      changes.push(`Category → **${cleanCat}**`);
    }

    if (changes.length === 0) {
      return { success: false, message: '⚠️ Please specify a valid teachingMode (`class_teacher` or `subject_teacher`) or GES category (`early grade`, `basic 1-3`, `basic 4-6`, `basic 7-9`).' };
    }

    await db.classes.update(targetClass.id, localUpdates);
    await enqueueSync('update', 'report_classes', {
      filter: { id: targetClass.id, school_id: cleanSchoolId },
      data: cloudUpdates
    }, cleanSchoolId);
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `✅ **Updated ${targetClass.name}!** ${changes.join(' • ')}`,
      actions: [{ label: 'Open Classes & Subjects', route: '/setup', icon: 'fa-school' }]
    };
  }

  // ── 6. DELETE SINGLE CLASS ─────────────────────────────────────────────────
  if (name === 'delete_class') {
    const schoolClasses = await db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray();
    const targetClass = matchClassByName(schoolClasses, args.className);
    if (!targetClass) {
      return { success: false, message: `⚠️ I couldn't find a class named "${sanitizeText(args.className, 50)}".` };
    }

    await deletionManager.deleteClass(cleanSchoolId, targetClass.id, user);
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `🗑️ **Class Deleted!** **${targetClass.name}** has been removed and saved in your **Recycle Bin** for 30 days.`,
      actions: [
        { label: 'Classes & Subjects', route: '/setup', icon: 'fa-school' },
        { label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-trash-arrow-up' }
      ]
    };
  }

  // ── 7. CREATE SUBJECTS ─────────────────────────────────────────────────────
  if (name === 'create_subjects') {
    const subjectNames = Array.isArray(args.subjectNames) ? args.subjectNames.slice(0, 20) : [];
    if (subjectNames.length === 0) {
      return { success: false, message: 'No subject names were provided.' };
    }

    const existingSubjects = await db.subjects.filter(s => String(s.schoolId || s.school_id) === sId).toArray();
    const schoolClasses = await db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray();
    const targetClass = args.className ? matchClassByName(schoolClasses, args.className) : null;

    const added = [];
    const linked = [];

    for (const rawSubj of subjectNames) {
      const subjName = sanitizeText(rawSubj, 60);
      if (!subjName) continue;

      let subjRecord = existingSubjects.find(s => norm(s.name) === norm(subjName));
      if (!subjRecord) {
        const newId = await db.subjects.add({
          schoolId: cleanSchoolId,
          name: subjName,
          createdAt: new Date().toISOString()
        });
        subjRecord = { id: newId, name: subjName, schoolId: cleanSchoolId };
        existingSubjects.push(subjRecord);

        await enqueueSync('insert', 'report_subjects', {
          school_id: cleanSchoolId,
          name: subjName
        }, cleanSchoolId);
        added.push(`**${subjName}**`);
      }

      if (targetClass && subjRecord?.id) {
        const existingLink = await db.classSubjects
          .filter(cs =>
            String(cs.schoolId || cs.school_id) === sId &&
            Number(cs.classId) === Number(targetClass.id) &&
            Number(cs.subjectId) === Number(subjRecord.id)
          )
          .first();

        if (!existingLink) {
          await db.classSubjects.add({
            schoolId: cleanSchoolId,
            classId: Number(targetClass.id),
            subjectId: Number(subjRecord.id),
            synced: false,
            supabaseId: null
          });
          await enqueueSync('insert', 'report_class_subjects', {
            school_id: cleanSchoolId,
            class_id: Number(targetClass.id),
            subject_id: Number(subjRecord.id)
          }, cleanSchoolId);
          linked.push(subjName);
        }
      }
    }

    drainOutbox().catch(() => {});

    const parts = [];
    if (added.length > 0) parts.push(`✅ **Added ${added.length} subject${added.length === 1 ? '' : 's'}:** ${added.join(', ')}`);
    if (linked.length > 0 && targetClass) parts.push(`🔗 Linked to **${targetClass.name}**: ${linked.join(', ')}`);
    if (parts.length === 0) parts.push('ℹ️ Those subjects already exist in your school.');

    return {
      success: true,
      message: parts.join('\n'),
      actions: [{ label: 'Open Classes & Subjects', route: '/setup', icon: 'fa-book-open' }]
    };
  }

  // ── 8. ASSIGN / UNASSIGN SUBJECTS ON A CLASS ───────────────────────────────
  if (name === 'assign_subjects_to_class') {
    const [schoolClasses, schoolSubjects, existingLinks] = await Promise.all([
      db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray(),
      db.subjects.filter(s => String(s.schoolId || s.school_id) === sId).toArray(),
      db.classSubjects.filter(cs => String(cs.schoolId || cs.school_id) === sId).toArray()
    ]);

    const targetClass = matchClassByName(schoolClasses, args.className);
    if (!targetClass) {
      return { success: false, message: `⚠️ I couldn't find a class named "${sanitizeText(args.className, 50)}".` };
    }

    const rawNames = Array.isArray(args.subjectNames) ? args.subjectNames : [];
    const isAll = rawNames.some(n => String(n).trim().toUpperCase() === 'ALL');
    const isUnlink = String(args.action || 'link').toLowerCase() === 'unlink';

    const targetSubjects = isAll
      ? schoolSubjects
      : rawNames.map(n => matchSubjectByName(schoolSubjects, n)).filter(Boolean);

    if (targetSubjects.length === 0) {
      return { success: false, message: '⚠️ No matching school subjects were found. Create the subjects first or check their names.' };
    }

    let changedCount = 0;
    for (const subj of targetSubjects) {
      const existing = existingLinks.find(
        cs => Number(cs.classId) === Number(targetClass.id) && Number(cs.subjectId) === Number(subj.id)
      );

      if (isUnlink && existing) {
        await deletionManager.deleteClassSubject(cleanSchoolId, existing);
        changedCount++;
      } else if (!isUnlink && !existing) {
        await db.classSubjects.add({
          schoolId: cleanSchoolId,
          classId: Number(targetClass.id),
          subjectId: Number(subj.id),
          synced: false,
          supabaseId: null
        });
        await enqueueSync('insert', 'report_class_subjects', {
          school_id: cleanSchoolId,
          class_id: Number(targetClass.id),
          subject_id: Number(subj.id)
        }, cleanSchoolId);
        changedCount++;
      }
    }

    drainOutbox().catch(() => {});
    return {
      success: true,
      message: `✅ **${isUnlink ? 'Unlinked' : 'Linked'} ${changedCount} subject${changedCount === 1 ? '' : 's'}** ${isUnlink ? 'from' : 'to'} **${targetClass.name}**.`,
      actions: [{ label: 'Open Classes & Subjects', route: '/setup', icon: 'fa-list-check' }]
    };
  }

  // ── 9. DELETE SINGLE SUBJECT ───────────────────────────────────────────────
  if (name === 'delete_subject') {
    const schoolSubjects = await db.subjects.filter(s => String(s.schoolId || s.school_id) === sId).toArray();
    const targetSubj = matchSubjectByName(schoolSubjects, args.subjectName);
    if (!targetSubj) {
      return { success: false, message: `⚠️ I couldn't find a subject named "${sanitizeText(args.subjectName, 60)}".` };
    }

    await deletionManager.deleteSubject(cleanSchoolId, targetSubj.id, user);
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `🗑️ **Subject Deleted!** **${targetSubj.name}** has been removed and saved in your **Recycle Bin** for 30 days.`,
      actions: [
        { label: 'Classes & Subjects', route: '/setup', icon: 'fa-book-open' },
        { label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-trash-arrow-up' }
      ]
    };
  }

  // ── 10. REGISTER LEARNERS ──────────────────────────────────────────────────
  if (name === 'register_learners') {
    const list = Array.isArray(args.learners) ? args.learners.slice(0, 50) : [];
    if (list.length === 0) {
      return { success: false, message: 'No learners were provided to register.' };
    }

    const schoolClasses = await db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray();
    if (schoolClasses.length === 0) {
      return {
        success: false,
        message: '⚠️ Please set up your school classes first before registering learners. Tell me **"Auto-setup GES classes"** or **"Create Basic 1"** and I will create them for you!'
      };
    }

    const registered = [];
    const skipped = [];

    for (const item of list) {
      const cleanName = sanitizeText(item?.fullName, 100);
      if (!cleanName) continue;

      const targetClass = matchClassByName(schoolClasses, item?.className);
      if (!targetClass) {
        skipped.push(`${cleanName} (class "${sanitizeText(item?.className, 40)}" not found)`);
        continue;
      }

      const regNumber = generateNextLearnerReg();
      const gender = /^f/i.test(String(item?.gender || '')) ? 'Female' : 'Male';
      const guardianName = sanitizeText(item?.guardianName, 100);
      const guardianPhone = sanitizeText(item?.guardianPhone, 25);
      const createdAt = new Date().toISOString();

      await db.learners.add({
        fullName: cleanName,
        regNumber,
        gender,
        ghanaianLanguage: 'twi',
        currentClassId: targetClass.id,
        schoolId: cleanSchoolId,
        status: 'Active',
        guardianName,
        guardianContact1: guardianPhone,
        createdAt,
        synced: false
      });

      await enqueueSync('insert', 'report_learners', {
        full_name: cleanName,
        reg_number: regNumber,
        gender,
        ghanaian_language: 'twi',
        class_id: targetClass.id,
        school_id: cleanSchoolId,
        status: 'Active',
        guardian_name: guardianName || null,
        guardian_contact_1: guardianPhone || null,
        created_at: createdAt
      }, cleanSchoolId);

      registered.push(`**${cleanName}** (${regNumber} • ${targetClass.name})`);
    }

    drainOutbox().catch(() => {});

    let msg = registered.length > 0
      ? `✅ **Registered ${registered.length} learner${registered.length === 1 ? '' : 's'}!**\n- ${registered.join('\n- ')}`
      : '⚠️ Could not register learners.';
    if (skipped.length > 0) msg += `\n\nSkipped:\n- ${skipped.join('\n- ')}`;

    return {
      success: registered.length > 0,
      message: msg,
      actions: [{ label: 'View Learners', route: '/learners', icon: 'fa-user-graduate' }]
    };
  }

  // ── 11. UPDATE / TRANSFER LEARNER ──────────────────────────────────────────
  if (name === 'update_learner') {
    const targetQuery = norm(args.learnerName);
    if (!targetQuery) {
      return { success: false, message: 'Please specify the learner’s name or registration number.' };
    }

    const [allLearners, schoolClasses] = await Promise.all([
      db.learners.filter(l => String(l.schoolId || l.school_id) === sId).toArray(),
      db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray()
    ]);

    let candidates = allLearners.filter(
      l => norm(l.fullName) === targetQuery || norm(l.regNumber) === targetQuery || norm(l.fullName).includes(targetQuery)
    );

    if (args.currentClassName && candidates.length > 1) {
      const curCls = matchClassByName(schoolClasses, args.currentClassName);
      if (curCls) candidates = candidates.filter(l => String(l.currentClassId) === String(curCls.id));
    }

    if (candidates.length === 0) {
      return { success: false, message: `⚠️ I couldn't find a learner matching "${sanitizeText(args.learnerName, 80)}".` };
    }
    if (candidates.length > 1) {
      const namesList = candidates.slice(0, 5).map(c => `${c.fullName} (${c.regNumber || 'No Reg'})`).join(', ');
      return {
        success: false,
        message: `⚠️ Multiple learners matched "${sanitizeText(args.learnerName, 80)}": ${namesList}. Please include their registration number or current class.`
      };
    }

    const learner = candidates[0];
    const localPatch = { synced: false, updatedAt: new Date().toISOString() };
    const cloudPatch = { updated_at: localPatch.updatedAt };
    const summaryLines = [];

    if (args.newFullName) {
      const cleanNewName = sanitizeText(args.newFullName, 100);
      localPatch.fullName = cleanNewName;
      cloudPatch.full_name = cleanNewName;
      summaryLines.push(`Name → **${cleanNewName}**`);
    }
    if (args.newClassName) {
      const newCls = matchClassByName(schoolClasses, args.newClassName);
      if (!newCls) {
        return { success: false, message: `⚠️ Target class "${sanitizeText(args.newClassName, 50)}" was not found.` };
      }
      localPatch.currentClassId = newCls.id;
      cloudPatch.class_id = newCls.id;
      summaryLines.push(`Class → **${newCls.name}**`);
    }
    if (args.gender) {
      const g = /^f/i.test(String(args.gender)) ? 'Female' : 'Male';
      localPatch.gender = g;
      cloudPatch.gender = g;
      summaryLines.push(`Gender → **${g}**`);
    }
    if (args.guardianName !== undefined) {
      const gName = sanitizeText(args.guardianName, 100);
      localPatch.guardianName = gName;
      cloudPatch.guardian_name = gName || null;
      summaryLines.push(`Guardian → **${gName || 'Cleared'}**`);
    }
    if (args.guardianPhone !== undefined) {
      const gPhone = sanitizeText(args.guardianPhone, 25);
      localPatch.guardianContact1 = gPhone;
      cloudPatch.guardian_contact_1 = gPhone || null;
      summaryLines.push(`Guardian Phone → **${gPhone || 'Cleared'}**`);
    }
    if (args.status) {
      const matchedStatus = VALID_LEARNER_STATUSES.find(st => st.toLowerCase() === String(args.status).trim().toLowerCase());
      if (matchedStatus) {
        localPatch.status = matchedStatus;
        cloudPatch.status = matchedStatus;
        summaryLines.push(`Status → **${matchedStatus}**`);
      }
    }

    if (summaryLines.length === 0) {
      return { success: false, message: '⚠️ No valid changes were specified for this learner.' };
    }

    await db.learners.update(learner.id, localPatch);
    if (isUUID(learner.supabaseId)) {
      await enqueueSync('update', 'report_learners', {
        filter: { id: learner.supabaseId, school_id: cleanSchoolId },
        data: cloudPatch
      }, cleanSchoolId);
    } else if (learner.regNumber) {
      await enqueueSync('update', 'report_learners', {
        filter: { reg_number: learner.regNumber, school_id: cleanSchoolId },
        data: cloudPatch
      }, cleanSchoolId);
    }
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `✅ **Updated ${localPatch.fullName || learner.fullName}!**\n- ${summaryLines.join('\n- ')}`,
      actions: [{ label: 'View Learners', route: '/learners', icon: 'fa-user-graduate' }]
    };
  }

  // ── 12. DELETE SINGLE LEARNER ──────────────────────────────────────────────
  if (name === 'delete_learner') {
    const targetQuery = norm(args.learnerName);
    if (!targetQuery) {
      return { success: false, message: 'Please provide the name or registration number of the learner to delete.' };
    }

    const [allLearners, schoolClasses] = await Promise.all([
      db.learners.filter(l => String(l.schoolId || l.school_id) === sId).toArray(),
      db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray()
    ]);

    let candidates = allLearners.filter(l =>
      norm(l.fullName) === targetQuery ||
      norm(l.regNumber) === targetQuery ||
      norm(l.fullName).includes(targetQuery)
    );

    if (args.className && candidates.length > 1) {
      const cls = matchClassByName(schoolClasses, args.className);
      if (cls) {
        candidates = candidates.filter(l => String(l.currentClassId) === String(cls.id));
      }
    }

    if (candidates.length === 0) {
      return { success: false, message: `⚠️ I couldn't find a learner matching "${sanitizeText(args.learnerName, 80)}".` };
    }
    if (candidates.length > 1) {
      const namesList = candidates.slice(0, 5).map(c => {
        const cls = schoolClasses.find(cl => String(cl.id) === String(c.currentClassId));
        return `${c.fullName} (${c.regNumber || 'No Reg'} • ${cls?.name || 'Unassigned'})`;
      }).join(', ');
      return {
        success: false,
        message: `⚠️ Multiple learners matched "${sanitizeText(args.learnerName, 80)}": ${namesList}. Please specify the exact full name, class, or registration number.`
      };
    }

    const l = candidates[0];
    resurrectionGuard.markDeleted('learner', l.id, l.supabaseId);

    const [learnerScores, learnerSummaries] = await Promise.all([
      db.scores.filter(s => String(s.learnerId) === String(l.id) || (l.supabaseId && String(s.learnerId) === String(l.supabaseId))).toArray(),
      db.reportSummaries.filter(s => String(s.learnerId) === String(l.id) || (l.supabaseId && String(s.learnerId) === String(l.supabaseId))).toArray()
    ]);

    try {
      await recycleBinService.moveToRecycleBin({
        schoolId: cleanSchoolId,
        entityType: 'learner',
        entityId: l.supabaseId || l.id,
        entityName: `${l.fullName}${l.regNumber ? ` (${l.regNumber})` : ''}`,
        dataPayload: { learner: l, scores: learnerScores, summaries: learnerSummaries },
        user
      });
    } catch (_) {}

    await deletionManager._pruneOutbox(
      ['report_learners', 'report_scores', 'report_summaries'],
      [l.id, l.supabaseId, l.regNumber].filter(Boolean).map(String)
    );

    if (navigator.onLine) {
      try {
        if (l.supabaseId) {
          await supabase.from('report_scores').delete().eq('learner_id', l.supabaseId);
          await supabase.from('report_summaries').delete().eq('learner_id', l.supabaseId);
          await supabase.from('report_learners').delete().eq('id', l.supabaseId);
        }
        if (l.regNumber) {
          await supabase.from('report_learners').delete().eq('reg_number', l.regNumber).eq('school_id', cleanSchoolId);
        }
      } catch (cloudDelErr) {
        console.warn('[HeadteacherAI] Direct cloud learner delete notice:', cloudDelErr);
      }
    }

    if (l.supabaseId) {
      await enqueueSync('delete', 'report_scores', { filter: { learner_id: l.supabaseId, school_id: cleanSchoolId } }, cleanSchoolId);
      await enqueueSync('delete', 'report_summaries', { filter: { learner_id: l.supabaseId, school_id: cleanSchoolId } }, cleanSchoolId);
      await enqueueSync('delete', 'report_learners', { filter: { id: l.supabaseId, school_id: cleanSchoolId } }, cleanSchoolId);
    } else if (l.regNumber) {
      await enqueueSync('delete', 'report_learners', { filter: { reg_number: l.regNumber, school_id: cleanSchoolId } }, cleanSchoolId);
    }

    await db.transaction('rw', [db.learners, db.scores, db.reportSummaries], async () => {
      await db.scores.filter(s => String(s.learnerId) === String(l.id) || (l.supabaseId && String(s.learnerId) === String(l.supabaseId))).delete();
      await db.reportSummaries.filter(s => String(s.learnerId) === String(l.id) || (l.supabaseId && String(s.learnerId) === String(l.supabaseId))).delete();
      await db.learners.delete(l.id);
    });

    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `🗑️ **Learner Removed!** **${l.fullName}** has been removed and saved in your **Recycle Bin** for 30 days.`,
      actions: [
        { label: 'View Learners', route: '/learners', icon: 'fa-user-graduate' },
        { label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-trash-arrow-up' }
      ]
    };
  }

  // ── 13. EXECUTE CLASS PROMOTIONS ───────────────────────────────────────────
  if (name === 'execute_class_promotions') {
    const [schoolInfo, schoolClasses, learners, summaries] = await Promise.all([
      db.schools.get(cleanSchoolId),
      db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray(),
      db.learners.filter(l => String(l.schoolId || l.school_id) === sId).toArray(),
      db.reportSummaries.filter(r => String(r.schoolId || r.school_id) === sId).toArray()
    ]);

    const targetClass = matchClassByName(schoolClasses, args.className);
    if (!targetClass) {
      return { success: false, message: `⚠️ I couldn't find a class named "${sanitizeText(args.className, 50)}".` };
    }

    const activeYear = sanitizeText(args.academicYear || schoolInfo?.currentAcademicYear || '', 25);
    const pendingSummaries = summaries.filter(
      s =>
        String(s.classId) === String(targetClass.id) &&
        (!activeYear || s.academicYear === activeYear) &&
        s.term === 'Term 3' &&
        s.promotionStatus !== 'approved' &&
        Boolean(s.promotedTo)
    );

    if (pendingSummaries.length === 0) {
      return {
        success: false,
        message: `ℹ️ No pending Term 3 promotion recommendations were found for **${targetClass.name}**${activeYear ? ` (${activeYear})` : ''}. Set promotion recommendations on the **Promotions** or **Class Remarks** screen first.`,
        actions: [{ label: 'Open Promotions', route: '/promotions', icon: 'fa-graduation-cap' }]
      };
    }

    let promotedCount = 0;
    for (const summary of pendingSummaries) {
      const l = learners.find(
        lr => lr.id === summary.learnerId || lr.supabaseId === summary.learnerId || String(lr.id) === String(summary.learnerId)
      );
      if (l) {
        if (summary.promotedTo === 'Alumni') {
          await db.learners.update(l.id, { status: 'Alumni', synced: false });
          if (isUUID(l.supabaseId)) {
            await enqueueSync('update', 'report_learners', { filter: { id: l.supabaseId, school_id: cleanSchoolId }, data: { status: 'Alumni' } }, cleanSchoolId);
          } else if (l.regNumber) {
            await enqueueSync('update', 'report_learners', { filter: { reg_number: l.regNumber, school_id: cleanSchoolId }, data: { status: 'Alumni' } }, cleanSchoolId);
          }
        } else {
          const newClassId = Number(String(summary.promotedTo).replace('_probation', ''));
          if (!isNaN(newClassId)) {
            await db.learners.update(l.id, { currentClassId: newClassId, synced: false });
            if (isUUID(l.supabaseId)) {
              await enqueueSync('update', 'report_learners', { filter: { id: l.supabaseId, school_id: cleanSchoolId }, data: { class_id: newClassId } }, cleanSchoolId);
            } else if (l.regNumber) {
              await enqueueSync('update', 'report_learners', { filter: { reg_number: l.regNumber, school_id: cleanSchoolId }, data: { class_id: newClassId } }, cleanSchoolId);
            }
          }
        }
        promotedCount++;
      }

      if (summary.id) {
        await db.reportSummaries.update(summary.id, { promotionStatus: 'approved' });
        if (isUUID(summary.supabaseId)) {
          await enqueueSync('update', 'report_summaries', { filter: { id: summary.supabaseId, school_id: cleanSchoolId }, data: { promotion_status: 'approved' } }, cleanSchoolId);
        }
      }
    }

    if (navigator.onLine && activeYear) {
      try {
        await supabase.rpc('execute_class_promotions', {
          p_school_id: cleanSchoolId,
          p_class_id: Number(targetClass.id),
          p_academic_year: activeYear,
          p_term: 'Term 3'
        });
      } catch (_) {}
    }

    drainOutbox().catch(() => {});
    return {
      success: true,
      message: `🎓 **Promotions Executed!** Successfully promoted **${promotedCount}** learner${promotedCount === 1 ? '' : 's'} from **${targetClass.name}**.`,
      actions: [{ label: 'Open Promotions', route: '/promotions', icon: 'fa-graduation-cap' }]
    };
  }

  // ── 14. REGISTER TEACHER ───────────────────────────────────────────────────
  if (name === 'register_teacher') {
    const fullName = sanitizeText(args.fullName, 100);
    const email = sanitizeText(args.email, 120).toLowerCase();
    if (!fullName || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { success: false, message: '⚠️ Please provide a valid teacher full name and email address.' };
    }

    const teachers = await db.profiles
      .filter(p => String(p.schoolId || p.school_id) === sId && p.role?.toLowerCase().trim() === 'teacher')
      .toArray();
    if (teachers.some(t => String(t.email || '').toLowerCase() === email)) {
      return { success: false, message: `⚠️ A teacher with email **${email}** is already registered in your school.` };
    }

    const staffId = generateNextStaffId(teachers);
    const teacherId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    await db.profiles.add({
      id: teacherId,
      fullName,
      staffId,
      email,
      role: 'teacher',
      isClaimed: false,
      schoolId: cleanSchoolId,
      createdAt
    });

    await enqueueSync('insert', 'report_profiles', {
      id: teacherId,
      school_id: cleanSchoolId,
      full_name: fullName,
      role: 'teacher',
      staff_id: staffId,
      email,
      is_claimed: false,
      created_at: createdAt
    }, cleanSchoolId);

    let assignNote = '';
    if (args.className) {
      const schoolClasses = await db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray();
      const targetClass = matchClassByName(schoolClasses, args.className);
      if (targetClass) {
        let subjectIdVal = null;
        let subjectLabel = 'Class Teacher';
        if (args.subjectName) {
          const schoolSubjects = await db.subjects.filter(s => String(s.schoolId || s.school_id) === sId).toArray();
          const targetSubj = matchSubjectByName(schoolSubjects, args.subjectName);
          if (targetSubj) {
            subjectIdVal = Number(targetSubj.id);
            subjectLabel = targetSubj.name;
          }
        }
        await db.teacherAssignments.add({
          schoolId: cleanSchoolId,
          teacherId,
          classId: Number(targetClass.id),
          subjectId: subjectIdVal,
          termId: null,
          synced: false,
          supabaseId: null
        });
        await enqueueSync('insert', 'report_teacher_assignments', {
          school_id: cleanSchoolId,
          teacher_id: teacherId,
          class_id: Number(targetClass.id),
          subject_id: subjectIdVal
        }, cleanSchoolId);
        assignNote = `\nAssigned to **${targetClass.name}** (${subjectLabel}).`;
      }
    }

    drainOutbox().catch(() => {});
    return {
      success: true,
      message: `✅ **Teacher Registered!**\n**${fullName}** (${staffId} • ${email})${assignNote}\n\nOpen **Teachers** and tap **Send Login** to share their WhatsApp activation link.`,
      actions: [{ label: 'Open Teachers', route: '/teachers', icon: 'fa-chalkboard-user' }]
    };
  }

  // ── 15. ASSIGN TEACHER ─────────────────────────────────────────────────────
  if (name === 'assign_teacher') {
    const [teachers, schoolClasses, schoolSubjects, existingAssignments] = await Promise.all([
      db.profiles.filter(p => String(p.schoolId || p.school_id) === sId && p.role?.toLowerCase().trim() === 'teacher').toArray(),
      db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray(),
      db.subjects.filter(s => String(s.schoolId || s.school_id) === sId).toArray(),
      db.teacherAssignments.filter(a => String(a.schoolId || a.school_id) === sId).toArray()
    ]);

    const teacher = matchTeacherByName(teachers, args.teacherName);
    if (!teacher) {
      return { success: false, message: `⚠️ I couldn't find a teacher named "${sanitizeText(args.teacherName, 80)}". Register them first or check the spelling.` };
    }
    const targetClass = matchClassByName(schoolClasses, args.className);
    if (!targetClass) {
      return { success: false, message: `⚠️ I couldn't find a class named "${sanitizeText(args.className, 50)}".` };
    }

    let subjectIdVal = null;
    let roleLabel = 'Class Teacher';
    if (args.subjectName) {
      const subj = matchSubjectByName(schoolSubjects, args.subjectName);
      if (!subj) {
        return { success: false, message: `⚠️ I couldn't find a subject named "${sanitizeText(args.subjectName, 50)}".` };
      }
      subjectIdVal = Number(subj.id);
      roleLabel = subj.name;
    }

    const duplicate = existingAssignments.find(
      a =>
        String(a.teacherId) === String(teacher.id) &&
        Number(a.classId) === Number(targetClass.id) &&
        (subjectIdVal === null ? !a.subjectId : Number(a.subjectId) === subjectIdVal)
    );
    if (duplicate) {
      return {
        success: true,
        message: `ℹ️ **${teacher.fullName}** is already assigned to **${targetClass.name}** (${roleLabel}).`,
        actions: [{ label: 'View Teachers', route: '/teachers', icon: 'fa-chalkboard-user' }]
      };
    }

    await db.teacherAssignments.add({
      schoolId: cleanSchoolId,
      teacherId: teacher.id,
      classId: Number(targetClass.id),
      subjectId: subjectIdVal,
      termId: null,
      synced: false,
      supabaseId: null
    });
    await enqueueSync('insert', 'report_teacher_assignments', {
      school_id: cleanSchoolId,
      teacher_id: teacher.id,
      class_id: Number(targetClass.id),
      subject_id: subjectIdVal
    }, cleanSchoolId);
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `✅ **Teacher Assigned!** **${teacher.fullName}** is now assigned to **${targetClass.name}** (${roleLabel}).`,
      actions: [{ label: 'View Teachers', route: '/teachers', icon: 'fa-chalkboard-user' }]
    };
  }

  // ── 16. UNASSIGN TEACHER ───────────────────────────────────────────────────
  if (name === 'unassign_teacher') {
    const [teachers, schoolClasses, schoolSubjects, assignments] = await Promise.all([
      db.profiles.filter(p => String(p.schoolId || p.school_id) === sId && p.role?.toLowerCase().trim() === 'teacher').toArray(),
      db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray(),
      db.subjects.filter(s => String(s.schoolId || s.school_id) === sId).toArray(),
      db.teacherAssignments.filter(a => String(a.schoolId || a.school_id) === sId).toArray()
    ]);

    const teacher = matchTeacherByName(teachers, args.teacherName);
    const targetClass = matchClassByName(schoolClasses, args.className);
    if (!teacher || !targetClass) {
      return { success: false, message: '⚠️ Could not find the specified teacher or class.' };
    }

    const targetSubj = args.subjectName ? matchSubjectByName(schoolSubjects, args.subjectName) : null;
    const matching = assignments.filter(
      a =>
        String(a.teacherId) === String(teacher.id) &&
        Number(a.classId) === Number(targetClass.id) &&
        (targetSubj ? Number(a.subjectId) === Number(targetSubj.id) : !args.subjectName ? !a.subjectId : false)
    );

    if (matching.length === 0) {
      return { success: false, message: `ℹ️ No matching assignment found for **${teacher.fullName}** in **${targetClass.name}**.` };
    }

    for (const a of matching) {
      await deletionManager.deleteTeacherAssignment(cleanSchoolId, a);
    }
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `✅ **Assignment Removed!** Unassigned **${teacher.fullName}** from **${targetClass.name}**${targetSubj ? ` (${targetSubj.name})` : ' (Class Teacher)'}.`,
      actions: [{ label: 'View Teachers', route: '/teachers', icon: 'fa-chalkboard-user' }]
    };
  }

  // ── 17. DELETE TEACHER ─────────────────────────────────────────────────────
  if (name === 'delete_teacher') {
    const teachers = await db.profiles
      .filter(p => String(p.schoolId || p.school_id) === sId && p.role?.toLowerCase().trim() === 'teacher')
      .toArray();
    const teacher = matchTeacherByName(teachers, args.teacherName);
    if (!teacher) {
      return { success: false, message: `⚠️ I couldn't find a teacher named "${sanitizeText(args.teacherName, 80)}".` };
    }

    await deletionManager.deleteTeacher(cleanSchoolId, teacher.id, user);
    drainOutbox().catch(() => {});

    return {
      success: true,
      message: `🗑️ **Teacher Removed!** **${teacher.fullName}** has been removed and backed up in your **Recycle Bin** for 30 days.`,
      actions: [
        { label: 'View Teachers', route: '/teachers', icon: 'fa-chalkboard-user' },
        { label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-trash-arrow-up' }
      ]
    };
  }

  // ── 18. RELEASE / UNRELEASE REPORT CARDS (WITH BILLING LOCK GUARD!) ────────
  if (name === 'set_report_release_status') {
    const releaseStatus = Boolean(args.release);

    // CRITICAL SECURITY & BILLING GUARD: Never allow AI to bypass unpaid subscription locks!
    if (releaseStatus) {
      try {
        const subStatus = await subscriptionService.getSubscriptionStatus(cleanSchoolId);
        const isLocked = Boolean(subStatus?.report_cards_locked || subStatus?.reports_locked) && subStatus?.billing_status !== 'NO_BILL';
        if (isLocked) {
          return {
            success: false,
            message: '🔒 **Report Release Locked:** Your school has an outstanding term subscription/wallet balance. Please top up your School Wallet on **Wallet & Subscriptions** first to unlock report card release.',
            actions: [{ label: 'Open Wallet & Subscriptions', route: '/financials', icon: 'fa-wallet' }]
          };
        }
      } catch (subErr) {
        console.warn('[HeadteacherAI] Subscription check warning:', subErr);
      }
    }

    const [schoolInfo, schoolClasses, allLearners, allSummaries] = await Promise.all([
      db.schools.get(cleanSchoolId),
      db.classes.filter(c => String(c.schoolId || c.school_id) === sId).toArray(),
      db.learners.filter(l => String(l.schoolId || l.school_id) === sId && l.status !== 'Alumni' && l.status !== 'Graduated').toArray(),
      db.reportSummaries.filter(r => String(r.schoolId || r.school_id) === sId).toArray()
    ]);

    const academicYear = schoolInfo?.currentAcademicYear || '';
    const activeTerm = schoolInfo?.currentTerm || 'Term 1';
    if (!academicYear) {
      return {
        success: false,
        message: '⚠️ Please set your active Academic Year in **Settings** before releasing report cards.',
        actions: [{ label: 'Open Settings', route: '/settings', icon: 'fa-sliders' }]
      };
    }

    const isAll = String(args.className || '').trim().toUpperCase() === 'ALL';
    const targetClasses = isAll
      ? schoolClasses
      : [matchClassByName(schoolClasses, args.className)].filter(Boolean);

    if (targetClasses.length === 0) {
      return { success: false, message: `⚠️ I couldn't find class "${sanitizeText(args.className, 50)}".` };
    }

    let affectedLearners = 0;
    for (const cls of targetClasses) {
      const clsLearners = allLearners.filter(l => String(l.currentClassId) === String(cls.id));
      for (const l of clsLearners) {
        const resolvedLearnerId = l.supabaseId || l.id;
        const existing = allSummaries.find(
          s =>
            (s.learnerId === l.id || String(s.learnerId) === String(l.id) || (l.supabaseId && s.learnerId === l.supabaseId)) &&
            s.academicYear === academicYear &&
            s.term === activeTerm
        );

        if (!existing) {
          await db.reportSummaries.add({
            schoolId: cleanSchoolId,
            learnerId: resolvedLearnerId,
            classId: Number(cls.id),
            academicYear,
            term: activeTerm,
            attendancePresent: 0,
            attendanceTotal: 0,
            conduct: '—',
            attitude: '—',
            teacherRemark: '—',
            headteacherRemark: '—',
            isReleased: releaseStatus,
            synced: false
          });
        } else {
          await db.reportSummaries.update(existing.id, { isReleased: releaseStatus, synced: false });
        }
        affectedLearners++;
      }

      await enqueueSync('update', 'report_summaries', {
        filter: {
          school_id: cleanSchoolId,
          class_id: Number(cls.id),
          academic_year: academicYear,
          term: activeTerm
        },
        data: {
          is_released: releaseStatus,
          updated_at: new Date().toISOString()
        }
      }, cleanSchoolId);
    }

    drainOutbox().catch(() => {});
    const scopeLabel = isAll ? 'all classes' : `**${targetClasses[0].name}**`;
    return {
      success: true,
      message: `✅ **Report Cards ${releaseStatus ? 'Released' : 'Revoked'}!** Updated **${affectedLearners}** learner report${affectedLearners === 1 ? '' : 's'} in ${scopeLabel} (${academicYear} • ${activeTerm}).`,
      actions: [{ label: 'Open Terminal Reports', route: '/reports', icon: 'fa-file-lines' }]
    };
  }

  // ── 19. CREATE SCHOOL-WIDE ANNOUNCEMENT / BROADCAST ────────────────────────
  if (name === 'create_announcement') {
    const title = sanitizeText(args.title, 120);
    const content = sanitizeText(args.content, 1000);
    if (!title || !content) {
      return { success: false, message: 'Please provide both a headline and message for the announcement.' };
    }

    const createdAt = new Date().toISOString();
    await db.announcements.add({
      title,
      content,
      schoolId: cleanSchoolId,
      created_at: createdAt,
      synced: true
    });
    await enqueueSync('insert', 'report_announcements', {
      school_id: cleanSchoolId,
      title,
      content,
      created_at: createdAt
    }, cleanSchoolId);

    // Also publish to Parent Portal Broadcast notifications (`report_notifications`)
    if (db.notifications) {
      await db.notifications.add({
        schoolId: cleanSchoolId,
        parentPhone: null,
        title,
        content,
        created_at: createdAt,
        isRead: true
      }).catch(() => {});
    }
    await enqueueSync('insert', 'report_notifications', {
      school_id: cleanSchoolId,
      parent_phone: null,
      title,
      content,
      created_at: createdAt
    }, cleanSchoolId);

    drainOutbox().catch(() => {});
    return {
      success: true,
      message: `✅ **Broadcast Sent!** "${title}" has been published to parents and staff.`,
      actions: [{ label: 'Open Messages & Broadcasts', route: '/messages', icon: 'fa-bullhorn' }]
    };
  }

  // ── 20. SEND DIRECT MESSAGE TO LEARNER'S PARENT ────────────────────────────
  if (name === 'send_parent_message') {
    const targetQuery = norm(args.learnerName);
    const text = sanitizeText(args.message, 800);
    if (!targetQuery || !text) {
      return { success: false, message: 'Please specify both the student’s name and the message text.' };
    }

    // Security check: Only message phone numbers attached to learners enrolled in THIS school
    const schoolLearners = await db.learners.filter(l => String(l.schoolId || l.school_id) === sId).toArray();
    const matched = schoolLearners.filter(l => norm(l.fullName) === targetQuery || norm(l.fullName).includes(targetQuery));

    if (matched.length === 0) {
      return { success: false, message: `⚠️ I couldn't find a learner named "${sanitizeText(args.learnerName, 80)}" in your school.` };
    }

    const learner = matched[0];
    const parentPhone = String(learner.guardianContact1 || learner.guardianContact2 || '').trim();
    if (!parentPhone || parentPhone.replace(/\D/g, '').length < 9) {
      return {
        success: false,
        message: `⚠️ **${learner.fullName}** does not have a valid guardian phone number on file yet. Tell me **"Update ${learner.fullName} guardian phone to 024..."** to add one first!`,
        actions: [{ label: 'Edit Learner', route: '/learners', icon: 'fa-user-pen' }]
      };
    }

    const createdAt = new Date().toISOString();
    const localId = await db.messages.add({
      schoolId: cleanSchoolId,
      parentPhone,
      senderRole: 'head_teacher',
      content: text,
      created_at: createdAt,
      isRead: true,
      synced: false
    });

    if (navigator.onLine) {
      try {
        const { data: msgRow, error: msgErr } = await supabase
          .from('report_messages')
          .insert({
            school_id: cleanSchoolId,
            parent_phone: parentPhone,
            sender_role: 'head_teacher',
            content: text,
            is_read: false
          })
          .select('id')
          .single();
        if (!msgErr && msgRow?.id) {
          await db.messages.update(localId, { synced: true, supabaseId: msgRow.id });
        }
      } catch (_) {}
    }

    return {
      success: true,
      message: `✅ **Message Sent!** Delivered to **${learner.guardianName || `${learner.fullName}'s Guardian`}** (${parentPhone}) on the Parent Portal.`,
      actions: [{ label: 'Open Parent Messages', route: '/messages', icon: 'fa-comments' }]
    };
  }

  // ── 21. RESET PARENT PORTAL PASSWORD (TENANT-VERIFIED!) ────────────────────
  if (name === 'reset_parent_password') {
    const schoolLearners = await db.learners.filter(l => String(l.schoolId || l.school_id) === sId).toArray();
    let targetPhone = sanitizeText(args.parentPhone, 20);
    let guardianLabel = 'Parent';

    if (args.learnerName) {
      const q = norm(args.learnerName);
      const learner = schoolLearners.find(l => norm(l.fullName) === q || norm(l.fullName).includes(q));
      if (!learner) {
        return { success: false, message: `⚠️ I couldn't find learner "${sanitizeText(args.learnerName, 80)}" in your school.` };
      }
      targetPhone = learner.guardianContact1 || learner.guardianContact2 || '';
      guardianLabel = `${learner.fullName}'s guardian`;
    } else if (targetPhone) {
      // Security: verify that this phone number actually belongs to a guardian in THIS school!
      const clean9 = targetPhone.replace(/\D/g, '').slice(-9);
      const belongsToThisSchool = schoolLearners.some(l => {
        const c1 = String(l.guardianContact1 || '').replace(/\D/g, '').slice(-9);
        const c2 = String(l.guardianContact2 || '').replace(/\D/g, '').slice(-9);
        return clean9 && (c1 === clean9 || c2 === clean9);
      });
      if (!belongsToThisSchool) {
        return {
          success: false,
          message: '🔒 **Security Check:** You can only reset Parent Portal passwords for phone numbers registered to learners in your own school.'
        };
      }
    }

    if (!targetPhone || targetPhone.replace(/\D/g, '').length < 9) {
      return { success: false, message: '⚠️ No valid 10-digit guardian phone number was found for this parent.' };
    }

    const { tempPassword } = await authService.resetParentPassword(targetPhone);
    return {
      success: true,
      message: `🔑 **Parent Password Reset!**\nShare this one-time temporary password securely with **${guardianLabel}** (${targetPhone}):\n\n\`${tempPassword}\`\n\nThey will be prompted to set a new personal password after signing in.`,
      actions: [{ label: 'Open Parent Messages', route: '/messages', icon: 'fa-key' }]
    };
  }

  // ── 22. RESTORE ITEM FROM RECYCLE BIN ──────────────────────────────────────
  if (name === 'restore_from_recycle_bin') {
    const targetName = norm(args.itemName);
    if (!targetName) {
      return { success: false, message: 'Please provide the name of the deleted item to restore.' };
    }

    const binItems = await recycleBinService.getRecycleBinItems(cleanSchoolId);
    const typeFilter = args.entityType ? String(args.entityType).toLowerCase().trim() : null;

    const candidates = (binItems || []).filter(item => {
      if (String(item.schoolId) !== sId) return false;
      if (typeFilter && String(item.entityType).toLowerCase() !== typeFilter) return false;
      return norm(item.entityName) === targetName || norm(item.entityName).includes(targetName);
    });

    if (candidates.length === 0) {
      return {
        success: false,
        message: `⚠️ I couldn't find "${sanitizeText(args.itemName, 80)}" in your Recycle Bin.`,
        actions: [{ label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-trash-can' }]
      };
    }

    const targetItem = candidates[0];
    const res = await recycleBinService.restoreFromRecycleBin(targetItem, user);
    if (!res?.success) {
      return { success: false, message: `⚠️ Could not restore item: ${res?.error || 'Unknown error'}` };
    }

    return {
      success: true,
      message: `♻️ **Restored Successfully!** **${targetItem.entityName}** (${targetItem.entityType}) is back in your active school records.`,
      actions: [{ label: 'Open Recycle Bin', route: '/recycle-bin', icon: 'fa-check' }]
    };
  }

  // ── 23. CREATE PLATFORM SUPPORT TICKET ─────────────────────────────────────
  if (name === 'create_support_ticket') {
    const title = sanitizeText(args.title, 120);
    const messageText = sanitizeText(args.message, 1200);
    if (!title || !messageText) {
      return { success: false, message: 'Please provide both a subject and description for the support ticket.' };
    }

    const category = VALID_TICKET_CATEGORIES.find(c => c.toLowerCase() === String(args.category || '').toLowerCase().trim()) || 'General Support';
    const priority = VALID_TICKET_PRIORITIES.find(p => p.toLowerCase() === String(args.priority || '').toLowerCase().trim()) || 'Medium';
    const schoolInfo = await db.schools.get(cleanSchoolId).catch(() => null);

    const ticket = await createSupportTicket(
      cleanSchoolId,
      schoolInfo?.name || user?.schoolName || 'School',
      title,
      category,
      priority,
      messageText,
      {
        name: user?.fullName || 'Headteacher',
        role: user?.role || 'super_admin',
        portal: 'headteacher',
        userId: user?.id || null,
        email: user?.email || null,
        staffId: user?.staffId || null
      }
    );

    return {
      success: true,
      message: `✅ **Support Ticket Submitted!** Ticket **${ticket?.ticket_code || title}** (${priority}) has been sent to Platform Technical Support.`,
      actions: [{ label: 'View Support Tickets', route: '/support', icon: 'fa-headset' }]
    };
  }

  return { success: false, message: 'Unsupported action type.' };
};
