import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import Layout from '../../components/layout/Layout';
import { db } from '../../lib/db';
import { supabase } from '../../lib/supabase';
import { enqueueSync, sweepUnsyncedScoresToOutbox, drainOutbox } from '../../services/syncEngine';
import LearnerPhoto from '../../components/common/LearnerPhoto';

import { useAuth } from '../../store/AuthContext';
import { useLiveQuery } from 'dexie-react-hooks';
import { calculateCaTotal, calculateExamTotal, calculateTotal } from '../../lib/grading';
import subscriptionService, { getCachedSubscriptionLockState } from '../../services/subscriptionService';
import TopUpWalletModal from '../../components/subscription/TopUpWalletModal';
import { calculateBest6Aggregate } from '../../lib/beceAggregateEngine';
import { filterSubjectsForLearner, getLanguageLabel, formatSubjectNameForLearner } from '../../utils/languageUtils';
import { getNextClassForPromotion, formatPromotionDecision } from '../../utils/promotionUtils';
import ClassBroadsheetModal from '../../components/reports/ClassBroadsheetModal';
import WriteReportModal from '../../components/reports/WriteReportModal';
import { fetchAllPaginated } from '../../services/syncDown';
import {
  normalizeTerm,
  normalizeAcademicYear,
  resolveScoreTerm,
  resolveScoreAcademicYear,
  normalizeCaScores,
  dedupeCatalogByName,
  getSiblingClassIds,
  getSiblingSubjectIds,
  buildLearnerCanonicalMap,
  buildSubjectCanonicalMap,
  scoreRecordHasMarks,
  termsMatch,
  yearsMatch,
  scoreMatchesLearner,
  shouldCloudOverwriteLocal,
  mergeScoreRecords,
  resolveEffectiveSubjectList,
  resolveScoreCardNumbers,
  toEpochMs,
  isAdminRole,
  dedupeLearnersByCanonical,
  mergeCatalogWithCloud,
  mergeClassSubjectsWithCloud,
  mergeLearnersWithCloud,
  mergeSummariesWithCloud,
  findStrandedLocalScores,
  selectBestDefaultPeriod
} from '../../utils/scoreKeyUtils';

// ─── Pure helpers ─────────────────────────────────────────────────────────────
const DEFAULT_CA_BREAKDOWN = [
  { id: 'tests', label: 'Class Tests', count: 2, maxScore: 15, enabled: true },
  { id: 'assignments', label: 'Group work', count: 2, maxScore: 10, enabled: true },
  { id: 'projects', label: 'Project Work', count: 1, maxScore: 10, enabled: true }
];

const DEFAULT_GRADING_SCALE = [
  { min: 80, max: 100, grade: '1', remark: 'HIGHEST' },
  { min: 70, max: 79,  grade: '2', remark: 'HIGHER' },
  { min: 60, max: 69,  grade: '3', remark: 'HIGH' },
  { min: 55, max: 59,  grade: '4', remark: 'HIGH AVERAGE' },
  { min: 50, max: 54,  grade: '5', remark: 'AVERAGE' },
  { min: 40, max: 49,  grade: '6', remark: 'LOW AVERAGE' },
  { min: 35, max: 39,  grade: '7', remark: 'LOW' },
  { min: 30, max: 34,  grade: '8', remark: 'LOWER' },
  { min: 0,  max: 29,  grade: '9', remark: 'LOWEST' },
];

function getGrade(total, scale) {
  if (total === null || total === undefined || isNaN(total)) return { grade: '—', remark: '—' };
  const n = Number(total);
  return scale.find(g => n >= g.min && n <= g.max) || { grade: 'F9', remark: 'Fail' };
}

function ordinal(n) {
  if (!n) return '—';
  const j = n % 10, k = n % 100;
  if (j === 1 && k !== 11) return `${n}st`;
  if (j === 2 && k !== 12) return `${n}nd`;
  if (j === 3 && k !== 13) return `${n}rd`;
  return `${n}th`;
}

function gradeColor(grade) {
  if (!grade || grade === '—') return { bg: 'rgba(100,116,139,0.08)', text: '#64748b' };
  if (grade === 'F9') return { bg: 'rgba(239,68,68,0.10)', text: '#dc2626' };
  if (grade.startsWith('A') || grade.startsWith('B')) return { bg: 'rgba(16,185,129,0.10)', text: '#047857' };
  return { bg: 'rgba(245,158,11,0.10)', text: '#b45309' };
}

// ─── Inline CSS ───────────────────────────────────────────────────────────────
const STYLES = `
  @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&family=Outfit:wght@400;500;600;700;800;900&display=swap');

  .rc-page { display: flex; flex-direction: column; gap: 0; }

  /* ── Page header ── */
  .rc-page-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 1.75rem;
    gap: 1rem;
    flex-wrap: wrap;
  }
  .rc-page-title {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0 0 4px;
    font-size: 1.45rem;
    font-weight: 900;
    color: var(--primary);
    font-family: 'Outfit', 'Inter', sans-serif;
  }
  .rc-page-title-icon {
    width: 36px; height: 36px;
    background: #eff6ff;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #3b82f6;
    font-size: 1rem;
    flex-shrink: 0;
  }
  .rc-page-subtitle {
    font-size: 0.83rem;
    color: var(--text-muted);
    margin: 0;
    font-weight: 500;
  }
  .rc-term-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: #eff6ff;
    color: #3b82f6;
    border: 1px solid #bfdbfe;
    border-radius: 8px;
    padding: 0.4rem 0.85rem;
    font-size: 0.78rem;
    font-weight: 700;
    white-space: nowrap;
  }

  /* ── Config card ── */
  .rc-config-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 1.5rem;
    box-shadow: var(--shadow-sm);
    margin-bottom: 1.25rem;
  }

  /* Filter row */
  .rc-filter-row {
    display: grid;
    grid-template-columns: 1fr 1fr 1fr;
    gap: 1.25rem;
  }
  .rc-filter-field { display: flex; flex-direction: column; gap: 6px; }
  .rc-filter-label {
    font-size: 0.68rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  /* Generate-for toggle */
  .rc-gen-section { margin-top: 1.5rem; }
  .rc-gen-label {
    font-size: 0.68rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
    margin-bottom: 0.75rem;
  }
  .rc-gen-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.85rem;
  }
  .rc-gen-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 0.9rem 1rem;
    border-radius: 10px;
    border: 2px solid var(--border);
    background: var(--surface);
    cursor: pointer;
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-muted);
    transition: all 0.18s ease;
    font-family: 'Inter', sans-serif;
  }
  .rc-gen-btn.active {
    border-color: #3b82f6;
    background: #eff6ff;
    color: #2563eb;
  }
  .rc-gen-btn:hover:not(.active) {
    border-color: #93c5fd;
    background: #f0f9ff;
    color: #3b82f6;
  }

  /* Individual picker */
  .rc-individual-row {
    margin-top: 1rem;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  /* Preview button */
  .rc-preview-btn {
    width: 100%;
    padding: 1rem;
    margin-top: 1.5rem;
    border: none;
    border-radius: 12px;
    background: linear-gradient(135deg, #6366f1 0%, #818cf8 50%, #a78bfa 100%);
    color: white;
    font-size: 0.88rem;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    transition: all 0.2s ease;
    box-shadow: 0 4px 15px rgba(99,102,241,0.3);
    font-family: 'Inter', sans-serif;
  }
  .rc-preview-btn:hover {
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(99,102,241,0.4);
  }
  .rc-preview-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
    transform: none;
    box-shadow: none;
  }

  .rc-broadsheet-btn {
    width: 100%;
    padding: 1rem;
    border: none;
    border-radius: 12px;
    background: linear-gradient(135deg, #1e40af 0%, #2563eb 50%, #3b82f6 100%);
    color: white;
    font-size: 0.88rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    transition: all 0.2s ease;
    box-shadow: 0 4px 15px rgba(37,99,235,0.3);
    font-family: 'Inter', sans-serif;
  }
  .rc-broadsheet-btn:hover {
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(37,99,235,0.4);
  }
  .rc-broadsheet-btn:active { transform: translateY(0); }
  .rc-broadsheet-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
    transform: none;
    box-shadow: none;
  }

  /* ── Preview section ── */
  .rc-preview-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 1.25rem;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .rc-back-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0.5rem 1rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-size: 0.8rem;
    font-weight: 700;
    color: var(--text-muted);
    cursor: pointer;
    transition: all 0.18s;
    font-family: 'Inter', sans-serif;
  }
  .rc-back-btn:hover { border-color: #3b82f6; color: #3b82f6; background: #eff6ff; }

  .rc-action-row {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  /* Individual student tabs (for All Learners view) */
  .rc-student-tabs {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 0.5rem;
    margin-bottom: 1.25rem;
    box-shadow: var(--shadow-sm);
    max-height: 130px;
    overflow-y: auto;
  }
  .rc-stab {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0.4rem 0.8rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: transparent;
    font-size: 0.75rem;
    font-weight: 700;
    color: var(--text-muted);
    cursor: pointer;
    transition: all 0.15s;
    font-family: 'Inter', sans-serif;
    white-space: nowrap;
  }
  .rc-stab.active {
    background: #2563eb;
    border-color: #2563eb;
    color: white;
  }
  .rc-stab:hover:not(.active) { background: var(--background); border-color: #93c5fd; color: #2563eb; }

  /* ── Mobile Horizontal Scroll Wrapper for Report Cards ── */
  .rc-card-scroll-wrap {
    width: 100%;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior-x: contain;
    padding-bottom: 0.75rem;
  }
  .rc-card-scroll-wrap::-webkit-scrollbar {
    height: 6px;
  }
  .rc-card-scroll-wrap::-webkit-scrollbar-track {
    background: #f1f5f9;
    border-radius: 4px;
  }
  .rc-card-scroll-wrap::-webkit-scrollbar-thumb {
    background: #cbd5e1;
    border-radius: 4px;
  }
  .rc-card-scroll-wrap::-webkit-scrollbar-thumb:hover {
    background: #94a3b8;
  }
  .rc-mobile-scroll-hint {
    display: none;
  }

  /* ── Report card canvas ── */
  .rc-canvas {
    background: white;
    border: 3px double #b45309;
    border-radius: 18px;
    padding: 2rem;
    box-shadow: 0 8px 32px rgba(0,0,0,0.08);
    font-family: 'Outfit', 'Inter', sans-serif;
    color: #0f172a;
    position: relative;
  }

  .rc-canvas-header {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    border-bottom: 1.5px solid #1E3A8A;
    padding-bottom: 0.55rem;
    margin-bottom: 0.85rem;
    flex-wrap: nowrap;
  }

  .rc-school-logo {
    width: 56px; height: 56px;
    border-radius: 10px;
    border: 2px solid #1E3A8A;
    outline: 1px solid #D97706;
    object-fit: contain;
    background: #ffffff;
    padding: 3px;
    flex-shrink: 0;
    box-shadow: 0 3px 8px rgba(30, 58, 138, 0.12);
  }
  .rc-school-logo-ph {
    width: 56px; height: 56px;
    border-radius: 10px;
    border: 2px solid #1E3A8A;
    outline: 1px solid #D97706;
    background: rgba(30, 58, 138, 0.05);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #D97706;
    font-size: 1.4rem;
    flex-shrink: 0;
    box-shadow: 0 3px 8px rgba(30, 58, 138, 0.10);
  }
  .rc-student-photo {
    width: 85px;
    height: 104px;
    border-radius: 9px;
    border: 2px solid #1E3A8A;
    object-fit: cover;
    object-position: center top;
    background: #ffffff;
    padding: 2px;
    flex-shrink: 0;
    font-size: 1.25rem;
    box-shadow: 0 4px 12px rgba(15, 23, 42, 0.15);
    margin-right: 18px;
  }
  .rc-student-photo-ph {
    width: 85px;
    height: 104px;
    border-radius: 9px;
    border: 1.5px dashed #cbd5e1;
    background: #f8fafc;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    color: #1E3A8A;
    font-size: 0.65rem;
    font-weight: 700;
    text-transform: uppercase;
    gap: 2px;
    flex-shrink: 0;
    margin-right: 18px;
  }

  .rc-title-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 1.5rem;
    gap: 1rem;
    flex-wrap: wrap;
  }
  .rc-doc-badge {
    font-size: 0.78rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    background: #f8fafc;
    padding: 0.4rem 1.1rem;
    border-radius: 20px;
    border: 1px solid #e2e8f0;
    color: #0f172a;
  }
  .rc-kpis { display: flex; gap: 0.6rem; }
  .rc-kpi {
    width: 58px; height: 58px;
    border-radius: 50%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1px;
  }
  .rc-kpi-lbl { font-size: 0.44rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em; }
  .rc-kpi-val { font-size: 0.88rem; font-weight: 900; line-height: 1; color: #0f172a; }

  .rc-bio-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 8px;
    background: #f8fafc;
    padding: 0.85rem 1rem;
    border-radius: 10px;
    border: 1px solid #e2e8f0;
    margin-bottom: 1.5rem;
    font-size: 0.78rem;
  }
  .rc-bio-item strong { color: #64748b; font-weight: 600; margin-right: 4px; }

  /* Grades table */
  .rc-table-wrap { border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; margin-bottom: 1.25rem; }
  .rc-table { width: 100%; border-collapse: collapse; font-size: 0.78rem; }
  .rc-table thead tr { background: #0f172a; color: white; }
  .rc-table th { padding: 0.6rem 0.8rem; font-weight: 700; text-align: left; }
  .rc-table th.c, .rc-table td.c { text-align: center; }
  .rc-table tbody tr { border-bottom: 1px solid #e2e8f0; }
  .rc-table tbody tr:last-child { border-bottom: none; }
  .rc-table tbody tr:nth-child(even) { background: #f8fafc; }
  .rc-table td { padding: 0.55rem 0.8rem; }
  .rc-gbadge { display: inline-block; padding: 2px 10px; border-radius: 6px; font-weight: 800; font-size: 0.72rem; }

  /* ── Bottom Grid for Grading, Conduct, Next Term, Remarks ── */
  .rc-bottom-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
    margin-bottom: 1.25rem;
  }
  .rc-sbox {
    background: #f8fafc; border: 1px solid #e2e8f0;
    border-radius: 10px; padding: 0.85rem 1rem; font-size: 0.78rem;
  }
  .rc-sbox h4 {
    margin: 0 0 6px; font-size: 0.8rem; font-weight: 800;
    color: #0f172a; border-bottom: 1px dashed #e2e8f0; padding-bottom: 4px;
  }
  .rc-sbox p { margin: 3px 0; line-height: 1.45; }
  .rc-sbox p strong { color: #64748b; font-weight: 600; }
  .rc-legend-content {
    display: flex; gap: 5px; flex-wrap: wrap;
    font-size: 0.67rem; color: #64748b; align-items: center;
  }

  .rc-sig-strip { display: flex; justify-content: space-between; border-top: 2px solid #0f172a; padding-top: 0.75rem; gap: 1rem; margin-top: 0.85rem; }
  .rc-sig-block { display: flex; flex-direction: column; align-items: center; flex: 1; min-width: 120px; font-size: 0.72rem; font-weight: 700; text-align: center; color: #0f172a; }
  .rc-sig-img-wrap { height: 46px; display: flex; align-items: flex-end; justify-content: center; width: 100%; }
  .rc-sig-img { max-height: 44px; max-width: 130px; object-fit: contain; filter: drop-shadow(0 2px 4px rgba(15, 23, 42, 0.18)); }
  .rc-sig-placeholder { height: 44px; }
  .rc-sig-line { width: 100%; height: 1.5px; background: #0f172a; margin-top: 4px; margin-bottom: 4px; }

  /* ── Remark editor ── */
  .rc-editor {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 1.5rem;
    box-shadow: var(--shadow-sm);
    margin-top: 1.25rem;
  }
  .rc-editor-head {
    display: flex; justify-content: space-between; align-items: center;
    margin-bottom: 1.25rem; padding-bottom: 0.85rem;
    border-bottom: 1px solid var(--border); gap: 10px; flex-wrap: wrap;
  }
  .rc-section-title {
    font-size: 0.75rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--primary);
    border-bottom: 2px solid var(--border);
    padding-bottom: 0.4rem;
    margin-top: 1.25rem;
    margin-bottom: 1rem;
  }
  .rc-section-title:first-of-type { margin-top: 0; }
  .rc-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 1rem; margin-bottom: 1rem; }
  .rc-form-group { display: flex; flex-direction: column; gap: 4px; }
  .rc-form-group label { font-size: 0.68rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }

  /* ── Print ── */
  @media print {
    html, body { margin: 0 !important; padding: 0 !important; }
    body * { visibility: hidden !important; }
    .rc-print-container, .rc-print-container * { visibility: visible !important; }
    .rc-print-container {
      position: absolute !important; left: 0 !important; top: 0 !important;
      width: 100% !important;
      display: block !important;
      margin: 0 !important; padding: 0 !important;
    }
    .rc-all-learners-container {
      display: block !important;
      gap: 0 !important;
      margin: 0 !important; padding: 0 !important;
    }
    .rc-learner-block {
      page-break-after: always !important;
      break-after: page !important;
      margin: 0 !important; padding: 0 !important;
    }
    .rc-learner-block:last-child {
      page-break-after: auto !important;
      break-after: auto !important;
    }
    .rc-print-zone {
      width: 210mm !important; 
      height: 99vh !important;
      max-height: 296mm !important;
      padding: 10mm !important;
      box-sizing: border-box !important; background: white !important;
      page-break-inside: avoid !important;
      position: relative !important;
      margin: 0 auto !important;
      overflow: hidden !important;
    }
    
    /* ── Compact layout for print to fit more subjects ── */
    .rc-print-zone .rc-canvas {
      box-shadow: none !important; border-radius: 0 !important; background: white !important;
      padding: 0.5rem !important;
      height: 100% !important;
      display: flex !important;
      flex-direction: column !important;
      border: 2px double #b45309 !important;
    }
    .rc-print-zone .rc-canvas-header { padding-bottom: 0.5rem !important; margin-bottom: 0.5rem !important; }
    .rc-print-zone .rc-title-row { margin-bottom: 0.5rem !important; }
    .rc-print-zone .rc-bio-grid { padding: 0.4rem 0.5rem !important; margin-bottom: 0.5rem !important; gap: 4px !important; font-size: 0.7rem !important; }
    .rc-print-zone .rc-table th, .rc-print-zone .rc-table td { padding: 0.25rem 0.4rem !important; font-size: 0.7rem !important; }
    .rc-print-zone .rc-table-wrap { margin-bottom: 0.5rem !important; }
    
    .rc-print-zone .rc-bottom-grid { margin-bottom: 0.5rem !important; gap: 0.5rem !important; }
    .rc-print-zone .rc-sbox { padding: 0.4rem 0.5rem !important; font-size: 0.7rem !important; }
    .rc-print-zone .rc-legend-content { font-size: 0.6rem !important; }
    
    .rc-print-zone .rc-sig-strip { padding-top: 0.5rem !important; margin-top: auto !important; }
    .rc-print-zone .rc-sig-line { margin-top: 15px !important; }

    .rc-card-scroll-wrap {
      overflow: visible !important;
      margin: 0 !important;
      padding: 0 !important;
      width: 100% !important;
    }
    .rc-mobile-scroll-hint {
      display: none !important;
    }

    .no-print { display: none !important; }
    @page { margin: 0; size: A4 portrait; }
  }

  /* ── Responsive ── */
  @media (max-width: 768px) {
    .rc-filter-row { grid-template-columns: 1fr; gap: 0.85rem; }
    .rc-gen-row { grid-template-columns: 1fr 1fr; }
    .rc-summary-grid { grid-template-columns: 1fr; }
    
    .rc-card-scroll-wrap {
      margin: 0 -0.5rem;
      padding: 0 0.5rem 0.75rem 0.5rem;
    }
    .rc-mobile-scroll-hint {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      font-size: 0.76rem;
      font-weight: 700;
      color: #1d4ed8;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      border-radius: 9999px;
      padding: 0.35rem 0.9rem;
      margin: 0 auto 0.75rem auto;
      width: fit-content;
      box-shadow: 0 1px 3px rgba(37, 99, 235, 0.08);
      animation: hintSlide 2.5s infinite ease-in-out;
    }
    @keyframes hintSlide {
      0%, 100% { transform: translateX(0); }
      50% { transform: translateX(3px); }
    }
    .rc-canvas {
      padding: 1.5rem;
      min-width: 680px;
      box-sizing: border-box;
    }
    .rc-kpi { width: 52px; height: 52px; }
    .rc-kpi-val { font-size: 0.82rem; }
  }
  @media (max-width: 480px) {
    .rc-gen-row { grid-template-columns: 1fr; }
    .rc-filter-row { grid-template-columns: 1fr; }
    .rc-canvas {
      min-width: 640px;
      padding: 1.25rem 1rem;
    }
    .rc-page-title { font-size: 1.15rem; }
  }

  /* ── Parents Distribution Portal styles ── */
  .rc-tabs {
    display: flex;
    gap: 0.5rem;
    margin-bottom: 1.5rem;
    border-bottom: 1.5px solid var(--border);
    padding-bottom: 0px;
  }
  .rc-tab-btn {
    background: none;
    border: none;
    padding: 0.75rem 1.25rem;
    font-size: 0.88rem;
    font-weight: 700;
    cursor: pointer;
    color: var(--text-muted);
    border-bottom: 3px solid transparent;
    transition: all 0.2s;
    font-family: 'Outfit', sans-serif;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .rc-tab-btn:hover {
    color: var(--primary);
  }
  .rc-tab-btn.active {
    color: var(--accent);
    border-bottom-color: var(--accent);
  }

  .rc-dist-metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 1.25rem;
    margin-bottom: 1.5rem;
  }
  .rc-dist-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 1.25rem;
    display: flex;
    align-items: center;
    gap: 16px;
    box-shadow: var(--shadow-sm);
  }
  .rc-dist-card-icon {
    width: 48px; height: 48px;
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 1.25rem;
    flex-shrink: 0;
  }
  .rc-dist-card-details h4 {
    margin: 0 0 2px;
    font-size: 0.72rem;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-weight: 700;
  }
  .rc-dist-card-details p {
    margin: 0;
    font-size: 1.4rem;
    font-weight: 900;
    color: var(--primary);
    font-family: 'Outfit', sans-serif;
  }

  .rc-dist-actions-panel {
    background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
    border-radius: 18px;
    padding: 1.5rem;
    color: white;
    margin-bottom: 1.5rem;
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 1.5rem;
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.12);
  }
  .rc-dist-actions-info h3 {
    margin: 0 0 4px;
    font-size: 1.1rem;
    font-weight: 800;
    font-family: 'Outfit', sans-serif;
    color: #fff;
  }
  .rc-dist-actions-info p {
    margin: 0;
    font-size: 0.8rem;
    color: #94a3b8;
  }
  .rc-dist-btns {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .btn-dispatch {
    background: #09090b;
    color: white !important;
    border: none;
    border-radius: 12px;
    padding: 0.75rem 1.5rem;
    font-weight: 700;
    font-size: 0.85rem;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-shadow: 0 4px 14px rgba(9, 9, 11, 0.25);
    transition: all 0.2s;
  }
  .btn-dispatch:hover {
    background: #0f766e;
    transform: translateY(-1px);
    opacity: 0.95;
  }
  .btn-revoke-dispatch {
    background: #dc2626;
    color: white !important;
    border: none;
    border-radius: 12px;
    padding: 0.75rem 1.5rem;
    font-weight: 700;
    font-size: 0.85rem;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-shadow: 0 4px 14px rgba(220, 38, 38, 0.2);
    transition: all 0.2s;
  }
  .btn-revoke-dispatch:hover {
    background: #b91c1c;
    transform: translateY(-1px);
    opacity: 0.95;
  }

  .rc-quality-checklist {
    background: #fffbeb;
    border: 1px solid #fef3c7;
    border-radius: 14px;
    padding: 1rem 1.25rem;
    margin-bottom: 1.5rem;
    color: #b45309;
    font-size: 0.8rem;
    display: flex;
    gap: 12px;
    align-items: flex-start;
  }
  .rc-quality-checklist i {
    font-size: 1.2rem;
    color: #d97706;
    margin-top: 2px;
  }
  .rc-quality-checklist h4 {
    margin: 0 0 4px;
    font-weight: 800;
    font-size: 0.85rem;
  }
  .rc-quality-checklist p {
    margin: 0;
    line-height: 1.5;
  }

  .rc-dist-table-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    overflow: hidden;
    box-shadow: var(--shadow-sm);
  }
  .rc-dist-table-header {
    padding: 1.25rem 1.5rem;
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
  }
  .rc-dist-table-header h3 {
    margin: 0;
    font-size: 1rem;
    font-weight: 800;
    color: var(--primary);
    font-family: 'Outfit', sans-serif;
  }
  .rc-dist-table-wrap {
    overflow-x: auto;
  }
  .rc-dist-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.8rem;
    text-align: left;
  }
  .rc-dist-table th {
    background: var(--background);
    padding: 0.85rem 1.25rem;
    font-weight: 700;
    color: var(--text-muted);
    border-bottom: 1.5px solid var(--border);
    text-transform: uppercase;
    font-size: 0.68rem;
    letter-spacing: 0.05em;
  }
  .rc-dist-table td {
    padding: 0.85rem 1.25rem;
    border-bottom: 1px solid var(--border);
    vertical-align: middle;
  }
  .rc-dist-table tbody tr:last-child td {
    border-bottom: none;
  }
  .rc-dist-table tbody tr:hover {
    background: rgba(0,0,0,0.01);
  }
  .rc-student-cell {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .rc-student-cell-photo {
    width: 38px; height: 38px;
    border-radius: 8px;
    object-fit: cover;
    border: 1.5px solid var(--border);
    background: var(--background);
  }
  .rc-student-cell-photo-ph {
    width: 38px; height: 38px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--background);
    color: var(--text-muted);
    font-size: 0.95rem;
    border: 1.5px dashed var(--border);
  }
  .rc-student-name {
    font-weight: 700;
    color: var(--primary);
    font-size: 0.85rem;
  }
  .rc-student-reg {
    font-size: 0.72rem;
    color: var(--text-muted);
    margin-top: 2px;
  }

  .rc-badge-draft {
    background: rgba(245, 158, 11, 0.08);
    color: #b45309;
    border: 1px solid rgba(245, 158, 11, 0.2);
    padding: 4px 10px;
    border-radius: 6px;
    font-weight: 700;
    font-size: 0.7rem;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .rc-badge-published {
    background: #ECFDF5;
    color: #10B981;
    border: 1px solid #A7F3D0;
    padding: 4px 10px;
    border-radius: 6px;
    font-weight: 700;
    font-size: 0.7rem;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .rc-viewed-badge {
    background: rgba(16, 185, 129, 0.08);
    color: #047857;
    border: 1px solid rgba(16, 185, 129, 0.2);
    padding: 4px 10px;
    border-radius: 6px;
    font-weight: 700;
    font-size: 0.7rem;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .rc-unread-badge {
    background: rgba(100, 116, 139, 0.06);
    color: #64748b;
    border: 1px solid rgba(100, 116, 139, 0.15);
    padding: 4px 10px;
    border-radius: 6px;
    font-weight: 600;
    font-size: 0.7rem;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .btn-save-remark-inline {
    background: var(--accent);
    color: white !important;
    border: none;
    border-radius: 8px;
    width: 28px; height: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    font-size: 0.75rem;
    box-shadow: 0 2px 8px rgba(13, 148, 136, 0.25);
    transition: all 0.2s;
  }
  .btn-save-remark-inline:hover {
    opacity: 0.9;
    transform: scale(1.05);
  }
`;

// ─── Main Component ───────────────────────────────────────────────────────────
const Reports = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClass = searchParams.get('classId');
  const queryTerm = searchParams.get('term');
  const queryYear = searchParams.get('academicYear') || searchParams.get('year');

  const { user } = useAuth();
  const isAdmin = isAdminRole(user);

  // Live queries — all scoped to current school to prevent cross-school data loading
  const schoolId = user?.schoolId;

  // ── Configuration state ───────────────────────────────────────────────────
  const [selectedClass, setSelectedClass] = useState(queryClass || '');
  const [selectedTerm,  setSelectedTerm]  = useState(normalizeTerm(queryTerm) || 'Term 1');
  const [academicYear,  setAcademicYear]  = useState(normalizeAcademicYear(queryYear) || '');
  const [generateMode,  setGenerateMode]  = useState('all'); // 'all' | 'individual'
  const [selectedIndividualId, setSelectedIndividualId] = useState('');
  const [excludePortalAccess, setExcludePortalAccess] = useState(true);
  const periodInitializedRef = useRef(Boolean(queryYear || queryTerm));
  const autoAlignedPeriodRef = useRef(Boolean(queryYear || queryTerm));

  useEffect(() => {
    if (queryClass) setSelectedClass(queryClass);
  }, [queryClass]);
  useEffect(() => {
    if (queryTerm) {
      periodInitializedRef.current = true;
      autoAlignedPeriodRef.current = true;
      setSelectedTerm(normalizeTerm(queryTerm));
    }
  }, [queryTerm]);
  useEffect(() => {
    if (queryYear) {
      periodInitializedRef.current = true;
      autoAlignedPeriodRef.current = true;
      setAcademicYear(normalizeAcademicYear(queryYear));
    }
  }, [queryYear]);

  const [subStatus, setSubStatus] = useState(() => getCachedSubscriptionLockState(schoolId));
  const [subStatusChecked, setSubStatusChecked] = useState(false);
  const [showTopUpModal, setShowTopUpModal] = useState(false);
  const [isApprovingPayment, setIsApprovingPayment] = useState(false);

  const loadSubStatus = React.useCallback(async () => {
    if (!schoolId) return;
    try {
      const res = await subscriptionService.getSchoolSubscriptionStatus(schoolId, academicYear, selectedTerm);
      if (res) setSubStatus(res);
    } finally {
      setSubStatusChecked(true);
    }
  }, [schoolId, academicYear, selectedTerm]);

  useEffect(() => {
    loadSubStatus();
  }, [loadSubStatus]);

  // Live Realtime + focus/online listener so billing lockdowns take effect immediately without page reload
  useEffect(() => {
    if (!schoolId) return;

    const handleRefresh = () => {
      if (navigator.onLine) loadSubStatus();
    };
    window.addEventListener('focus', handleRefresh);
    window.addEventListener('online', handleRefresh);

    let channel = null;
    if (navigator.onLine) {
      channel = supabase
        .channel(`reports-lock-live-${schoolId}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'school_term_bills', filter: `school_id=eq.${schoolId}` },
          () => { loadSubStatus(); }
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'billing_cycles' },
          () => { loadSubStatus(); }
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'report_schools', filter: `id=eq.${schoolId}` },
          () => { loadSubStatus(); }
        )
        .subscribe();
    }

    return () => {
      window.removeEventListener('focus', handleRefresh);
      window.removeEventListener('online', handleRefresh);
      if (channel) supabase.removeChannel(channel);
    };
  }, [schoolId, loadSubStatus]);

  // Lock immediately whenever any active billing lock or unpaid subscription status applies
  const isReportCardsLocked = Boolean(subStatus?.report_cards_locked || subStatus?.reports_locked);
  const isLockCheckPending = Boolean(schoolId && !subStatusChecked && !subStatus);

  const handleApproveLockedBill = async () => {
    if (!schoolId || !subStatus) return;
    setIsApprovingPayment(true);
    try {
      const res = await subscriptionService.approveAndPayTermBill(subStatus.bill_id, user?.name || user?.fullName || 'Headteacher', {
        schoolId,
        termFee: Number(subStatus.required_amount || subStatus.amount_due || 0),
        academicYear: subStatus.academic_year || academicYear,
        term: subStatus.term || selectedTerm,
      });
      if (res?.status === 'INSUFFICIENT_FUNDS') {
        setShowTopUpModal(true);
      } else if (res?.message && res?.success === false) {
        alert(res.message);
      }
      await loadSubStatus();
    } catch (err) {
      alert('Failed to approve payment: ' + (err.message || err));
    } finally {
      setIsApprovingPayment(false);
    }
  };
  const localClasses       = useLiveQuery(
    () => schoolId ? db.classes.filter(c => String(c.schoolId) === String(schoolId) || String(c.school_id || '') === String(schoolId)).toArray() : [],
    [schoolId]
  );
  const localSubjects      = useLiveQuery(
    () => schoolId ? db.subjects.filter(s => !s.schoolId || String(s.schoolId) === String(schoolId) || String(s.school_id || '') === String(schoolId)).toArray() : [],
    [schoolId]
  );
  const localClassSubjects = useLiveQuery(
    () => schoolId ? db.classSubjects.filter(cs => String(cs.schoolId) === String(schoolId) || String(cs.school_id || '') === String(schoolId)).toArray() : [],
    [schoolId]
  );
  const localLearners      = useLiveQuery(
    () => schoolId ? db.learners.filter(l => String(l.schoolId) === String(schoolId) || String(l.school_id || '') === String(schoolId)).toArray() : [],
    [schoolId]
  );

  const localReportSummaries = useLiveQuery(
    () => schoolId ? db.reportSummaries.filter(r => String(r.schoolId) === String(schoolId) || String(r.school_id || '') === String(schoolId)).toArray() : [],
    [schoolId]
  );
  const teacherAssignments = useLiveQuery(
    () => schoolId ? db.teacherAssignments.where('schoolId').equals(schoolId).toArray() : [],
    [schoolId]
  );
  const payments           = useLiveQuery(
    () => schoolId ? db.payments.where('schoolId').equals(schoolId).toArray() : [],
    [schoolId]
  );
  const advisorProfile = useLiveQuery(
    async () => {
      if (!schoolId || !selectedClass) return null;
      const assignment = await db.teacherAssignments
        .where('schoolId').equals(schoolId)
        .filter(a => a.classId === Number(selectedClass) && a.subjectId === null)
        .first();
      if (!assignment) return null;
      return await db.profiles.get(assignment.teacherId);
    },
    [schoolId, selectedClass, teacherAssignments]
  );
  const headteacherProfile = useLiveQuery(
    async () => {
      if (!schoolId) return null;
      return await db.profiles
        .where('schoolId').equals(schoolId)
        .filter(p => p.role === 'super_admin')
        .first();
    },
    [schoolId]
  );

  const advisorSigSrc = useMemo(() => {
    if (!advisorProfile) return null;
    if (advisorProfile.signature instanceof Blob) {
      return URL.createObjectURL(advisorProfile.signature);
    }
    return advisorProfile.signatureUrl || advisorProfile.signature_url || null;
  }, [advisorProfile]);

  const headteacherSigSrc = useMemo(() => {
    if (!headteacherProfile) return null;
    if (headteacherProfile.signature instanceof Blob) {
      return URL.createObjectURL(headteacherProfile.signature);
    }
    return headteacherProfile.signatureUrl || headteacherProfile.signature_url || null;
  }, [headteacherProfile]);
  const globalSettings     = useLiveQuery(
    async () => {
      const [bySchool, globalRow] = await Promise.all([
        schoolId ? db.settings.get(schoolId).catch(() => null) : Promise.resolve(null),
        db.settings.get('global').catch(() => null),
      ]);
      if (bySchool && Array.isArray(bySchool.caBreakdown) && bySchool.caBreakdown.length > 0) return bySchool;
      if (globalRow && Array.isArray(globalRow.caBreakdown) && globalRow.caBreakdown.length > 0) return globalRow;
      return bySchool || globalRow || null;
    },
    [schoolId]
  );
  const schoolInfo         = useLiveQuery(
    () => user?.schoolId ? db.schools.filter(s => String(s.id) === String(user.schoolId)).first() : null, [user?.schoolId]
  );
  const academicYearsList  = useLiveQuery(
    () => schoolId ? db.academicYears.where('schoolId').equals(schoolId).toArray() : [],
    [schoolId]
  );

  const localScores = useLiveQuery(
    () => schoolId ? db.scores.filter(sc => String(sc.schoolId) === String(schoolId) || String(sc.school_id || '') === String(schoolId)).toArray() : [],
    [schoolId]
  );
  const [cloudScores, setCloudScores] = useState([]);
  const [cloudClasses, setCloudClasses] = useState([]);
  const [cloudSubjects, setCloudSubjects] = useState([]);
  const [cloudClassSubjects, setCloudClassSubjects] = useState([]);
  const [cloudLearners, setCloudLearners] = useState([]);
  const [cloudSummaries, setCloudSummaries] = useState([]);
  const [cloudScoresLoading, setCloudScoresLoading] = useState(false);
  const [authRefreshTick, setAuthRefreshTick] = useState(0);

  // Re-trigger cloud pull whenever JWT refreshes (e.g. Super Admin impersonation claim refresh) or device comes online
  useEffect(() => {
    const bump = () => setAuthRefreshTick(t => t + 1);
    window.addEventListener('online', bump);
    const { data: sub } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN' || event === 'USER_UPDATED') {
        bump();
      }
    });
    return () => {
      window.removeEventListener('online', bump);
      sub?.subscription?.unsubscribe?.();
    };
  }, []);

  // Unified live + offline catalogs (immune to stale local tombstones or Dexie sync lag)
  const classes = useMemo(
    () => mergeCatalogWithCloud(localClasses || [], cloudClasses || []),
    [localClasses, cloudClasses]
  );
  const subjects = useMemo(
    () => mergeCatalogWithCloud(localSubjects || [], cloudSubjects || []),
    [localSubjects, cloudSubjects]
  );
  const classSubjects = useMemo(
    () => mergeClassSubjectsWithCloud(localClassSubjects || [], cloudClassSubjects || []),
    [localClassSubjects, cloudClassSubjects]
  );
  const learners = useMemo(
    () => mergeLearnersWithCloud(localLearners || [], cloudLearners || [], classes || []),
    [localLearners, cloudLearners, classes]
  );
  const reportSummaries = useMemo(
    () => mergeSummariesWithCloud(localReportSummaries || [], cloudSummaries || [], learners || [], classes || []),
    [localReportSummaries, cloudSummaries, learners, classes]
  );

  // Effective assessment settings (matches ScoreEntry.jsx fallback when globalSettings lacks active CA columns)
  const effectiveSettings = useMemo(() => {
    const activeCols = Array.isArray(globalSettings?.caBreakdown)
      ? globalSettings.caBreakdown.reduce((sum, comp) => sum + Math.max(0, parseInt(comp?.count, 10) || 0), 0)
      : 0;
    if (globalSettings && activeCols > 0) return globalSettings;
    return {
      id: schoolId || 'global',
      caWeight: globalSettings?.caWeight ?? 30,
      examWeight: globalSettings?.examWeight ?? 70,
      caModel: globalSettings?.caModel || 'simple_mean',
      caBestNCount: globalSettings?.caBestNCount || '',
      caBreakdown: DEFAULT_CA_BREAKDOWN,
      gradingScale: globalSettings?.gradingScale?.length > 0 ? globalSettings.gradingScale : DEFAULT_GRADING_SCALE,
      ...(globalSettings?.beceBest6Enabled !== undefined ? { beceBest6Enabled: globalSettings.beceBest6Enabled } : {})
    };
  }, [globalSettings, schoolId]);

  // Fetch ALL school scores & heal missing metadata (classes, subjects, classSubjects, learners, settings)
  // WITHOUT rigid PostgREST `.eq('academic_year').eq('term')` filters so unnormalized/legacy rows,
  // duplicate subject/class IDs, and empty `academicYear` states never hide records from Report Cards!
  useEffect(() => {
    if (!navigator.onLine || !user?.schoolId) return;
    let cancelled = false;
    setCloudScoresLoading(true);
    (async () => {
      try {
        const sid = user.schoolId;
        const [
          { data: rawScores, error: scoreError },
          { data: remoteClasses },
          { data: remoteSubjects },
          { data: remoteClassSubs },
          { data: remoteLearners },
          { data: remoteSettingsList },
          { data: remoteSchool }
        ] = await Promise.all([
          fetchAllPaginated(() => supabase.from('report_scores').select('*').eq('school_id', sid)),
          supabase.from('report_classes').select('*').eq('school_id', sid),
          supabase.from('report_subjects').select('*').eq('school_id', sid),
          supabase.from('report_class_subjects').select('*').eq('school_id', sid),
          fetchAllPaginated(() => supabase.from('report_learners').select('*').eq('school_id', sid)),
          supabase.from('report_settings').select('*').eq('id', sid),
          supabase.from('report_schools').select('*').eq('id', sid).maybeSingle(),
        ]);

        if (cancelled) return;

        if (Array.isArray(remoteClasses)) setCloudClasses(remoteClasses);
        if (Array.isArray(remoteSubjects)) setCloudSubjects(remoteSubjects);
        if (Array.isArray(remoteClassSubs)) setCloudClassSubjects(remoteClassSubs);
        if (Array.isArray(remoteLearners)) setCloudLearners(remoteLearners);

        // 0. Heal school profile & assessment settings if needed
        let fallbackTerm = normalizeTerm(schoolInfo?.currentTerm) || 'Term 1';
        let fallbackYear = normalizeAcademicYear(schoolInfo?.currentAcademicYear) || '2025/2026';
        if (remoteSchool) {
          const existingSch = await db.schools.get(sid).catch(() => null);
          const nextYear = remoteSchool.current_academic_year || existingSch?.currentAcademicYear || '';
          const nextTerm = remoteSchool.current_term || existingSch?.currentTerm || 'Term 1';
          if (nextYear) fallbackYear = normalizeAcademicYear(nextYear);
          if (nextTerm) fallbackTerm = normalizeTerm(nextTerm);
          await db.schools.put({
            ...(existingSch || {}),
            id: sid,
            name: remoteSchool.name || existingSch?.name || '',
            motto: remoteSchool.motto ?? existingSch?.motto ?? '',
            location: remoteSchool.location ?? existingSch?.location ?? '',
            district: remoteSchool.district ?? existingSch?.district ?? '',
            region: remoteSchool.region ?? existingSch?.region ?? '',
            currentAcademicYear: nextYear,
            currentTerm: nextTerm,
            vacationDate: remoteSchool.vacation_date || existingSch?.vacationDate || '',
            nextTermBegins: remoteSchool.next_term_begins || existingSch?.nextTermBegins || '',
          }).catch(() => null);
        }

        const remoteSettings = remoteSettingsList?.[0];
        if (remoteSettings) {
          const settingsPayload = {
            caWeight: remoteSettings.ca_weight,
            examWeight: remoteSettings.exam_weight,
            caModel: remoteSettings.ca_model,
            caBestNCount: remoteSettings.ca_best_n || '',
            caBreakdown: remoteSettings.ca_breakdown || [],
            gradingScale: remoteSettings.grading_scale || []
          };
          await db.settings.put({ id: 'global', ...settingsPayload }).catch(() => null);
          const bySchool = await db.settings.get(sid).catch(() => null);
          if (bySchool) {
            await db.settings.put({ id: sid, ...settingsPayload }).catch(() => null);
          }
        }

        // 1. Ensure all remote classes exist in Dexie without deleting sibling IDs
        if (remoteClasses && remoteClasses.length > 0) {
          for (const rc of remoteClasses) {
            const loc = await db.classes.get(rc.id).catch(() => null);
            if (!loc) {
              await db.classes.put({
                id: rc.id,
                schoolId: rc.school_id || sid,
                name: rc.name,
                teachingMode: rc.teaching_mode,
                category: rc.category,
                createdAt: rc.created_at
              }).catch(() => null);
            } else if (!loc.schoolId) {
              await db.classes.update(rc.id, { schoolId: rc.school_id || sid }).catch(() => null);
            }
          }
        }

        // 2. Ensure all remote subjects exist in Dexie without deleting sibling IDs
        if (remoteSubjects && remoteSubjects.length > 0) {
          for (const rs of remoteSubjects) {
            const loc = await db.subjects.get(rs.id).catch(() => null);
            if (!loc) {
              await db.subjects.put({
                id: rs.id,
                schoolId: rs.school_id || sid,
                name: rs.name,
                createdAt: rs.created_at
              }).catch(() => null);
            } else if (!loc.schoolId) {
              await db.subjects.update(rs.id, { schoolId: rs.school_id || sid }).catch(() => null);
            }
          }
        }

        // 3. Ensure remote class-subject links exist in Dexie
        if (remoteClassSubs && remoteClassSubs.length > 0) {
          const existingCs = await db.classSubjects.where('schoolId').equals(sid).toArray().catch(() => []);
          const seenCs = new Set(existingCs.map(item => `${Number(item.classId)}_${Number(item.subjectId)}`));
          for (const cs of remoteClassSubs) {
            const k = `${Number(cs.class_id)}_${Number(cs.subject_id)}`;
            if (!seenCs.has(k)) {
              seenCs.add(k);
              await db.classSubjects.add({
                supabaseId: cs.id,
                schoolId: cs.school_id || sid,
                classId: Number(cs.class_id),
                subjectId: Number(cs.subject_id),
                synced: true
              }).catch(() => null);
            }
          }
        }

        // 4. Ensure remote learners & duplicate UUID aliases exist in Dexie
        const schoolLearners = await db.learners
          .filter(l => String(l.schoolId) === String(sid) || String(l.school_id || '') === String(sid))
          .toArray();
        if (remoteLearners && remoteLearners.length > 0) {
          for (const rl of remoteLearners) {
            if (!rl?.id) continue;
            const cleanReg = rl.reg_number ? String(rl.reg_number).trim().toUpperCase() : '';
            let match = schoolLearners.find(l => l.supabaseId === rl.id || (Array.isArray(l.aliasSupabaseIds) && l.aliasSupabaseIds.includes(rl.id)));
            if (!match && cleanReg) {
              match = schoolLearners.find(l => l.regNumber && String(l.regNumber).trim().toUpperCase() === cleanReg);
            }
            if (!match && rl.full_name) {
              match = schoolLearners.find(l =>
                (l.fullName || '').trim().toLowerCase() === rl.full_name.trim().toLowerCase() &&
                Number(l.currentClassId) === Number(rl.class_id)
              );
            }
            if (match) {
              const aliases = Array.from(new Set([match.supabaseId, ...(match.aliasSupabaseIds || []), rl.id].filter(Boolean)));
              if (!match.supabaseId || aliases.length !== (match.aliasSupabaseIds || []).length) {
                match.supabaseId = match.supabaseId || rl.id;
                match.aliasSupabaseIds = aliases;
                await db.learners.update(match.id, { supabaseId: match.supabaseId, aliasSupabaseIds: aliases }).catch(() => null);
              }
            } else {
              const newId = await db.learners.add({
                schoolId: sid,
                regNumber: rl.reg_number || '',
                fullName: rl.full_name || '',
                gender: rl.gender || 'Male',
                ghanaianLanguage: rl.ghanaian_language || 'twi',
                currentClassId: rl.class_id ? Number(rl.class_id) : null,
                status: rl.status || 'Active',
                photoUrl: rl.photo_url || null,
                excludeFromPdf: Boolean(rl.exclude_from_pdf),
                supabaseId: rl.id,
                aliasSupabaseIds: [rl.id],
                synced: true,
                createdAt: rl.created_at || new Date().toISOString(),
                updatedAt: rl.updated_at || new Date().toISOString()
              }).catch(() => null);
              if (newId) {
                schoolLearners.push({
                  id: newId,
                  schoolId: sid,
                  regNumber: rl.reg_number || '',
                  fullName: rl.full_name || '',
                  currentClassId: rl.class_id ? Number(rl.class_id) : null,
                  supabaseId: rl.id,
                  aliasSupabaseIds: [rl.id]
                });
              }
            }
          }
        }

        if (scoreError) {
          console.error('[Reports] Supabase report_scores query error:', scoreError);
          return;
        }

        if (rawScores) {
          const formatted = rawScores.map(cs => ({
            learnerId: cs.learner_id,
            classId: cs.class_id,
            subjectId: cs.subject_id,
            caScores: normalizeCaScores(cs.ca_scores),
            examScore: cs.exam_score !== null && cs.exam_score !== undefined ? cs.exam_score : '',
            classScore: cs.class_score ?? 0,
            totalScore: cs.total_score ?? 0,
            grade: cs.grade || '',
            remark: cs.remark || '',
            isSubmitted: cs.is_submitted || false,
            termId: cs.term_id || null,
            term: resolveScoreTerm(cs.term, fallbackTerm),
            academicYear: resolveScoreAcademicYear(cs.academic_year, fallbackYear),
            schoolId: cs.school_id || sid,
            updatedAt: cs.updated_at,
            synced: true
          }));
          if (!cancelled) setCloudScores(formatted);

          // Dirty-safe merge into local Dexie so offline fallback stays current without wiping unsynced edits
          const localIdByUuid = new Map();
          for (const l of schoolLearners) {
            if (l.supabaseId && l.id !== undefined) localIdByUuid.set(String(l.supabaseId), String(l.id));
            if (Array.isArray(l.aliasSupabaseIds) && l.id !== undefined) {
              l.aliasSupabaseIds.forEach(aid => localIdByUuid.set(String(aid), String(l.id)));
            }
          }

          for (const cs of rawScores) {
            try {
              if (!cs.learner_id || !cs.subject_id) continue;
              const altLocalId = localIdByUuid.get(String(cs.learner_id));
              const cleanT = resolveScoreTerm(cs.term, fallbackTerm);
              const cleanY = resolveScoreAcademicYear(cs.academic_year, fallbackYear);
              const matchingLocals = await db.scores
                .filter(s =>
                  String(s.schoolId || s.school_id || '') === String(sid) &&
                  (String(s.learnerId) === String(cs.learner_id) || (altLocalId && String(s.learnerId) === altLocalId)) &&
                  Number(s.subjectId) === Number(cs.subject_id) &&
                  termsMatch(resolveScoreTerm(s.term, fallbackTerm), cleanT) &&
                  yearsMatch(resolveScoreAcademicYear(s.academicYear, fallbackYear), cleanY)
                )
                .toArray();

              const existing = matchingLocals[0] || null;
              const anyUnsynced = matchingLocals.some(m => m.synced === false);

              const entry = {
                learnerId: cs.learner_id,
                classId: cs.class_id,
                subjectId: cs.subject_id,
                caScores: normalizeCaScores(cs.ca_scores),
                examScore: cs.exam_score !== null && cs.exam_score !== undefined ? cs.exam_score : '',
                classScore: cs.class_score ?? 0,
                totalScore: cs.total_score ?? 0,
                grade: cs.grade || '',
                remark: cs.remark || '',
                isSubmitted: cs.is_submitted || false,
                termId: null,
                term: cleanT,
                academicYear: cleanY,
                schoolId: cs.school_id || sid,
                updatedAt: cs.updated_at,
                synced: true
              };

              if (!existing) {
                await db.scores.add(entry);
              } else if (!anyUnsynced && shouldCloudOverwriteLocal(existing, cs)) {
                await db.scores.update(existing.id, entry);
                if (matchingLocals.length > 1) {
                  await db.scores.bulkDelete(matchingLocals.slice(1).map(m => m.id));
                }
              }
            } catch (_) { /* non-critical local cache write */ }
          }

          // Recover & auto-upload any stranded local scores missing from Supabase
          try {
            const allLocalNow = await db.scores
              .filter(s => String(s.schoolId || s.school_id || '') === String(sid))
              .toArray();
            const stranded = findStrandedLocalScores(
              allLocalNow,
              rawScores,
              schoolLearners,
              remoteSubjects || [],
              remoteClasses || []
            );
            if (stranded.length > 0) {
              const idsToRequeue = stranded.filter(s => s.id !== undefined && s.synced !== false).map(s => s.id);
              if (idsToRequeue.length > 0) {
                await db.scores.where('id').anyOf(idsToRequeue).modify({ synced: false }).catch(() => null);
              }
              sweepUnsyncedScoresToOutbox(sid).then(() => drainOutbox()).catch(() => null);
            }
          } catch (_) {}
        }
      } catch (err) {
        console.error('[Reports] Cloud scores fetch failed:', err);
      } finally {
        if (!cancelled) setCloudScoresLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [user?.schoolId, authRefreshTick]);

  const fallbackTermForScores = useMemo(
    () => normalizeTerm(schoolInfo?.currentTerm) || 'Term 1',
    [schoolInfo?.currentTerm]
  );
  const fallbackYearForScores = useMemo(
    () => normalizeAcademicYear(schoolInfo?.currentAcademicYear) || '2025/2026',
    [schoolInfo?.currentAcademicYear]
  );

  // Dirty-safe merge across canonical learner & subject maps so duplicate IDs or legacy periods never drop marks
  const scores = React.useMemo(() => {
    const normalizedLocals = (localScores || []).map(ls => ({
      ...ls,
      caScores: normalizeCaScores(ls.caScores ?? ls.ca_scores),
      term: resolveScoreTerm(ls.term, fallbackTermForScores),
      academicYear: resolveScoreAcademicYear(ls.academicYear ?? ls.academic_year, fallbackYearForScores),
    }));
    return mergeScoreRecords(normalizedLocals, cloudScores || [], learners || [], subjects || [], classes || []);
  }, [cloudScores, localScores, learners, subjects, classes, fallbackTermForScores, fallbackYearForScores]);

  // ── View state: 'config' | 'preview' ─────────────────────────────────────
  const [view, setView] = useState('config');
  const [activeTab, setActiveTab] = useState('compiler'); // 'compiler' | 'distribution'
  const [isBroadsheetOpen, setIsBroadsheetOpen] = useState(false);
  const [isDispatching, setIsDispatching] = useState(false);
  const [editingRemarkId, setEditingRemarkId] = useState(null);
  const [inlineHeadteacherRemark, setInlineHeadteacherRemark] = useState('');
  const [isSavingRemark, setIsSavingRemark] = useState(false);

  // ── Preview state ─────────────────────────────────────────────────────────
  const [activeLearnerId, setActiveLearnerId] = useState(null);
  const [modalLearner, setModalLearner] = useState(null);
  const [isAutoGeneratingAll, setIsAutoGeneratingAll] = useState(false);

  // ── Remark form ───────────────────────────────────────────────────────────
  const [form, setForm] = useState({
    attendancePresent: '', attendanceTotal: '',
    conduct: '',           attitude: '',
    teacherRemark: '',     headteacherRemark: '',
    promotedTo: '',        vacationDate: '',
    nextTermBegins: '',    feesOwed: '',
    nextTermBill: '',
  });
  const [isSaving, setIsSaving] = useState(false);

  // Sync school settings (align BOTH academicYear & selectedTerm with schoolInfo like MasterScoreViewer)
  useEffect(() => {
    if (schoolInfo) {
      if (!periodInitializedRef.current) {
        if (!queryYear && schoolInfo.currentAcademicYear) {
          setAcademicYear(normalizeAcademicYear(schoolInfo.currentAcademicYear));
        }
        if (!queryTerm && schoolInfo.currentTerm) {
          setSelectedTerm(normalizeTerm(schoolInfo.currentTerm));
        }
        if (schoolInfo.currentAcademicYear || schoolInfo.currentTerm) {
          periodInitializedRef.current = true;
        }
      }
      setForm(f => ({
        ...f,
        vacationDate:   schoolInfo.vacationDate   || '',
        nextTermBegins: schoolInfo.nextTermBegins  || '',
      }));
    }
  }, [schoolInfo, queryYear, queryTerm]);

  useEffect(() => {
    if (academicYear) return;
    if (schoolInfo?.currentAcademicYear) {
      setAcademicYear(normalizeAcademicYear(schoolInfo.currentAcademicYear));
      return;
    }
    const currentYrObj = (academicYearsList || []).find(y => y.isCurrent);
    if (currentYrObj?.name) {
      setAcademicYear(normalizeAcademicYear(currentYrObj.name));
      return;
    }
    const bestPeriod = selectBestDefaultPeriod(scores || [], '2025/2026', selectedTerm || 'Term 1');
    setAcademicYear(bestPeriod.academicYear || '2025/2026');
  }, [academicYear, schoolInfo, academicYearsList, scores, selectedTerm]);

  // Auto-align once (after cloud load finishes) if the default period has 0 marked scores
  useEffect(() => {
    if (cloudScoresLoading || autoAlignedPeriodRef.current || !scores || scores.length === 0 || !academicYear || !selectedTerm) return;
    const markedScores = scores.filter(scoreRecordHasMarks);
    if (markedScores.length === 0) return;

    const hasInSelected = markedScores.some(s => yearsMatch(s.academicYear, academicYear) && termsMatch(s.term, selectedTerm));
    if (hasInSelected) {
      autoAlignedPeriodRef.current = true;
      return;
    }
    const bestPeriod = selectBestDefaultPeriod(markedScores, academicYear, selectedTerm);
    if (bestPeriod?.academicYear && bestPeriod?.term && bestPeriod.count > 0) {
      autoAlignedPeriodRef.current = true;
      setAcademicYear(bestPeriod.academicYear);
      setSelectedTerm(bestPeriod.term);
    }
  }, [scores, cloudScoresLoading, academicYear, selectedTerm]);

  const availableAcademicYears = useMemo(() => {
    const set = new Set(['2026/2027', '2025/2026', '2024/2025']);
    if (academicYear) set.add(normalizeAcademicYear(academicYear));
    if (schoolInfo?.currentAcademicYear) set.add(normalizeAcademicYear(schoolInfo.currentAcademicYear));
    (academicYearsList || []).forEach(y => { if (y?.name) set.add(normalizeAcademicYear(y.name)); });
    (scores || []).forEach(s => { if (s?.academicYear) set.add(normalizeAcademicYear(s.academicYear)); });
    return Array.from(set).filter(Boolean).sort().reverse();
  }, [academicYear, schoolInfo?.currentAcademicYear, academicYearsList, scores]);

  // Cloud sync summaries (paginated + dirty-guarded)
  useEffect(() => {
    if (!navigator.onLine || !user?.schoolId) return;
    (async () => {
      try {
        const { data, error } = await fetchAllPaginated(() =>
          supabase.from('report_summaries').select('*').eq('school_id', user.schoolId)
        );
        if (data && !error) {
          setCloudSummaries(data);
          for (const s of data) {
            const existing = await db.reportSummaries.where('supabaseId').equals(s.id).first()
              || await db.reportSummaries
                .where('schoolId').equals(String(s.school_id))
                .filter(ls => String(ls.learnerId) === String(s.learner_id) && termsMatch(ls.term, s.term) && yearsMatch(ls.academicYear, s.academic_year))
                .first();
            if (existing && existing.synced === false) {
              if (!existing.supabaseId) await db.reportSummaries.update(existing.id, { supabaseId: s.id });
              continue;
            }
            await db.reportSummaries.put({
              ...(existing || {}),
              id: existing?.id,
              schoolId: s.school_id, learnerId: s.learner_id, classId: s.class_id,
              academicYear: normalizeAcademicYear(s.academic_year), term: normalizeTerm(s.term),
              attendancePresent: s.attendance_present, attendanceTotal: s.attendance_total,
              conduct: s.conduct, attitude: s.attitude,
              teacherRemark: s.teacher_remark, headteacherRemark: s.headteacher_remark,
              promotedTo: s.promoted_to, nextTermBegins: s.next_term_begins,
              feesOwed: s.fees_owed, nextTermBill: s.next_term_bill,
              classAverage: s.class_average ?? existing?.classAverage ?? null,
              classRank: s.class_rank ?? existing?.classRank ?? null,
              totalGraded: s.total_graded ?? existing?.totalGraded ?? null,
              isReleased: s.is_released || false,
              updatedAt: s.updated_at,
              synced: true, supabaseId: s.id,
            });
          }
        }
      } catch (err) { console.error('Cloud sync error:', err); }
    })();
  }, [user, authRefreshTick]);

  // NOTE: Cloud score syncing into Dexie is now handled by the main cloudScores
  // useEffect above (which also merges into local Dexie). This avoids duplicate
  // fetches and race conditions from two concurrent cloud score fetches.

  // Background unsynced report summaries synchronizer & self-healing mapping
  const syncUnsyncedReportSummaries = React.useCallback(async () => {
    if (!navigator.onLine || !user?.schoolId) return;
    try {
      const unsynced = await db.reportSummaries.filter(s => !s.synced).toArray();
      if (unsynced.length === 0) return;

      console.log(`[Summary Sync] Found ${unsynced.length} unsynced report summaries. Syncing...`);

      for (const s of unsynced) {
        // Resolve student UUID if it was stored as local ID
        let resolvedLearnerId = s.learnerId;
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.learnerId);
        
        if (!isUuid) {
          const matchedLearner = await db.learners.get(Number(s.learnerId));
          if (matchedLearner && matchedLearner.supabaseId) {
            resolvedLearnerId = matchedLearner.supabaseId;
            // Update local summary record with the UUID
            await db.reportSummaries.update(s.id, { learnerId: resolvedLearnerId });
          } else {
            console.log(`[Summary Sync] Learner ${s.learnerId} not synced yet. Skipping summary sync.`);
            continue;
          }
        }

        const cloud = {
          school_id: user.schoolId,
          learner_id: resolvedLearnerId,
          class_id: Number(s.classId),
          academic_year: s.academicYear,
          term: s.term,
          attendance_present: Number(s.attendancePresent) || 0,
          attendance_total: Number(s.attendanceTotal) || 0,
          conduct: s.conduct || '—',
          attitude: s.attitude || '—',
          teacher_remark: s.teacherRemark || '—',
          headteacher_remark: s.headteacherRemark || '—',
          promoted_to: s.promotedTo || '—',
          next_term_begins: s.nextTermBegins || '',
          fees_owed: s.feesOwed || '',
          next_term_bill: s.nextTermBill || '',
          is_released: Boolean(s.isReleased || s.is_released),
          class_average: s.classAverage !== undefined ? s.classAverage : null,
          class_rank: s.classRank !== undefined ? s.classRank : null,
          total_graded: s.totalGraded !== undefined ? s.totalGraded : 0,
          updated_at: new Date().toISOString(),
          promotion_status: s.promotionStatus || 'pending'
        };

        if (s.supabaseId) {
          cloud.id = s.supabaseId;
        }

        // Direct cloud upsert for immediate availability in parent portal
        const { data: upsertData, error: upsertErr } = await supabase
          .from('report_summaries')
          .upsert([cloud])
          .select('id')
          .single();

        if (!upsertErr) {
          await db.reportSummaries.update(s.id, { synced: true, supabaseId: upsertData?.id || s.supabaseId });
        } else {
          // Outbox queue fallback if direct upsert returned notice
          if (s.supabaseId) {
            await enqueueSync('update', 'report_summaries', { filter: { id: s.supabaseId }, data: cloud }, user.schoolId).catch(() => null);
          } else {
            await enqueueSync('insert', 'report_summaries', cloud, user.schoolId).catch(() => null);
          }
          await db.reportSummaries.update(s.id, { synced: true });
        }
      }
    } catch (err) {
      console.warn('Failed to sync unsynced summaries:', err);
    }
  }, [user]);

  // Run on mount, user online, or background intervals
  useEffect(() => {
    if (user?.schoolId) {
      syncUnsyncedReportSummaries();
      
      const handleOnline = () => {
        syncUnsyncedReportSummaries();
      };
      
      window.addEventListener('online', handleOnline);
      return () => {
        window.removeEventListener('online', handleOnline);
      };
    }
  }, [user, syncUnsyncedReportSummaries]);

  // Grading scale
  const gradingScale = useMemo(() => {
    if (effectiveSettings?.gradingScale?.length > 0) return effectiveSettings.gradingScale;
    return DEFAULT_GRADING_SCALE;
  }, [effectiveSettings]);

  // Advised classes (deduplicated by normalized name while preserving sibling aliasIds)
  const advisedClasses = useMemo(() => {
    const preferredClassIds = new Set(
      (scores || []).map(s => String(s.classId ?? '')).filter(Boolean)
    );
    const dedupedClasses = dedupeCatalogByName(classes || [], preferredClassIds);
    if (isAdmin) return dedupedClasses;
    if (!classes || !teacherAssignments || !user) return [];
    const ids = new Set(teacherAssignments.filter(a => a.teacherId === user.id && a.subjectId === null).map(a => String(a.classId)));
    return dedupedClasses.filter(c =>
      ids.has(String(c.id)) ||
      (Array.isArray(c.aliasIds) && c.aliasIds.some(aid => ids.has(String(aid))))
    );
  }, [classes, scores, teacherAssignments, user, isAdmin]);

  useEffect(() => {
    if (advisedClasses.length > 0 && !selectedClass) {
      setSelectedClass(advisedClasses[0].id.toString());
      return;
    }
    if (selectedClass && advisedClasses.length > 0 && !advisedClasses.some(c => String(c.id) === String(selectedClass))) {
      const byAlias = advisedClasses.find(c => Array.isArray(c.aliasIds) && c.aliasIds.includes(String(selectedClass)));
      if (byAlias) setSelectedClass(String(byAlias.id));
    }
  }, [advisedClasses, selectedClass]);

  const siblingClassIds = useMemo(
    () => getSiblingClassIds(classes || [], selectedClass),
    [classes, selectedClass]
  );

  const canonicalLearnerMap = useMemo(
    () => buildLearnerCanonicalMap(learners || [], classes || []),
    [learners, classes]
  );

  const canonicalSubjectMap = useMemo(
    () => buildSubjectCanonicalMap(subjects || []),
    [subjects]
  );

  const selectedClassInfo = useMemo(
    () => advisedClasses.find(c => String(c.id) === String(selectedClass)) || classes?.find(c => siblingClassIds.has(String(c.id))),
    [advisedClasses, classes, selectedClass, siblingClassIds]
  );

  // Learners in class (matching across sibling class IDs & canonical learner map)
  const classLearners = useMemo(() => {
    if (!selectedClass || !learners) return [];
    
    const historicalCanonicalIds = new Set();
    
    if (reportSummaries && academicYear && selectedTerm) {
      reportSummaries.forEach(s => {
        if (s.classId !== undefined && s.classId !== null && siblingClassIds.has(String(s.classId)) &&
            yearsMatch(resolveScoreAcademicYear(s.academicYear, fallbackYearForScores), academicYear) &&
            termsMatch(resolveScoreTerm(s.term, fallbackTermForScores), selectedTerm)) {
          const raw = String(s.learnerId || '').trim();
          if (raw) {
            historicalCanonicalIds.add(raw);
            if (canonicalLearnerMap.has(raw)) historicalCanonicalIds.add(canonicalLearnerMap.get(raw));
          }
        }
      });
    }

    if (scores && academicYear && selectedTerm) {
      scores.forEach(s => {
        const sClassId = s.classId ?? s.class_id;
        const sLearnerId = String(s.learnerId ?? s.learner_id ?? '').trim();
        const sYear = resolveScoreAcademicYear(s.academicYear ?? s.academic_year, fallbackYearForScores);
        const sTerm = resolveScoreTerm(s.term, fallbackTermForScores);

        if (sClassId !== undefined && sClassId !== null && siblingClassIds.has(String(sClassId)) &&
            yearsMatch(sYear, academicYear) &&
            termsMatch(sTerm, selectedTerm) &&
            sLearnerId) {
          historicalCanonicalIds.add(sLearnerId);
          if (canonicalLearnerMap.has(sLearnerId)) historicalCanonicalIds.add(canonicalLearnerMap.get(sLearnerId));
        }
      });
    }

    const candidatePool = [];

    for (const l of learners) {
      const activeInClass = l.currentClassId !== undefined && l.currentClassId !== null &&
        siblingClassIds.has(String(l.currentClassId)) &&
        l.status !== 'Alumni' && l.status !== 'Graduated';

      const canon = canonicalLearnerMap.get(String(l.supabaseId || l.id)) || String(l.id);
      const hasHistorical = historicalCanonicalIds.has(canon) ||
        historicalCanonicalIds.has(String(l.id)) ||
        (l.supabaseId && historicalCanonicalIds.has(String(l.supabaseId))) ||
        (Array.isArray(l.aliasSupabaseIds) && l.aliasSupabaseIds.some(a => historicalCanonicalIds.has(String(a))));

      if (activeInClass || hasHistorical) {
        candidatePool.push(l);
      }
    }

    const matched = dedupeLearnersByCanonical(candidatePool, classes || [], siblingClassIds, canonicalLearnerMap);
    return matched.sort((a, b) => (a.fullName || '').localeCompare(b.fullName || ''));
  }, [learners, classes, selectedClass, siblingClassIds, canonicalLearnerMap, reportSummaries, scores, academicYear, selectedTerm, fallbackTermForScores, fallbackYearForScores]);

  // Helper: collects all scores belonging to a learner in the selected term & academic year,
  // deduplicated by canonical subject (matching across duplicate subject IDs, learner alias UUIDs, and classId drift).
  const getLearnerScoresForTerm = React.useCallback((learner) => {
    if (!learner || !scores || !selectedTerm || !academicYear) return [];
    const bySubject = new Map();

    for (const s of scores) {
      if (!scoreMatchesLearner(s, learner, canonicalLearnerMap)) continue;
      const sTerm = resolveScoreTerm(s.term, fallbackTermForScores);
      const sYear = resolveScoreAcademicYear(s.academicYear ?? s.academic_year, fallbackYearForScores);
      if (!termsMatch(sTerm, selectedTerm) || !yearsMatch(sYear, academicYear)) continue;

      const rawSub = s.subjectId ?? s.subject_id;
      if (rawSub === undefined || rawSub === null || rawSub === '') continue;
      const rawSubStr = !Number.isNaN(Number(rawSub)) ? String(Number(rawSub)) : String(rawSub);
      const subjKey = canonicalSubjectMap.get(String(rawSub)) || canonicalSubjectMap.get(rawSubStr) || rawSubStr;

      const prev = bySubject.get(subjKey);
      if (!prev) {
        bySubject.set(subjKey, s);
      } else {
        const sMarks = scoreRecordHasMarks(s);
        const prevMarks = scoreRecordHasMarks(prev);
        if (sMarks && !prevMarks) {
          bySubject.set(subjKey, s);
          continue;
        }
        if (!sMarks && prevMarks) {
          continue;
        }
        const sMatchesClass = s.classId !== undefined && s.classId !== null && siblingClassIds.has(String(s.classId));
        const prevMatchesClass = prev.classId !== undefined && prev.classId !== null && siblingClassIds.has(String(prev.classId));
        if (sMatchesClass && !prevMatchesClass) {
          bySubject.set(subjKey, s);
        } else if (sMatchesClass === prevMatchesClass) {
          if (s.synced === false && prev.synced !== false) {
            bySubject.set(subjKey, s);
          } else if (toEpochMs(s.updatedAt) > toEpochMs(prev.updatedAt)) {
            bySubject.set(subjKey, s);
          }
        }
      }
    }

    return Array.from(bySubject.values());
  }, [scores, siblingClassIds, canonicalLearnerMap, canonicalSubjectMap, selectedTerm, academicYear, fallbackTermForScores, fallbackYearForScores]);

  // All term scores across learners in this class (used to ensure scored subjects are never hidden even if classSubjects is out-of-sync)
  const classTermScores = useMemo(() => {
    if (!classLearners.length || !scores) return [];
    const all = [];
    for (const l of classLearners) {
      all.push(...getLearnerScoresForTerm(l));
    }
    return all;
  }, [classLearners, scores, getLearnerScoresForTerm]);

  // Detect if the selected class has marked scores in another term/year when the selected period has none
  const otherScoredPeriodForClass = useMemo(() => {
    if (!selectedClass || !scores || !scores.length || !academicYear || !selectedTerm) return null;
    if (classTermScores.some(scoreRecordHasMarks)) return null;

    const candidates = scores.filter(s => {
      if (!scoreRecordHasMarks(s)) return false;
      const sCls = s.classId ?? s.class_id;
      const inSiblingClass = sCls !== undefined && sCls !== null && siblingClassIds.has(String(sCls));
      const inClassLearners = classLearners.some(l => scoreMatchesLearner(s, l, canonicalLearnerMap));
      return inSiblingClass || inClassLearners;
    });
    if (!candidates.length) return null;

    const counts = new Map();
    for (const s of candidates) {
      const y = resolveScoreAcademicYear(s.academicYear ?? s.academic_year, fallbackYearForScores);
      const t = resolveScoreTerm(s.term, fallbackTermForScores);
      if (yearsMatch(y, academicYear) && termsMatch(t, selectedTerm)) continue;
      const k = `${y}|${t}`;
      const prev = counts.get(k) || { year: y, term: t, count: 0 };
      prev.count += 1;
      counts.set(k, prev);
    }
    const sorted = Array.from(counts.values()).sort((a, b) => b.year.localeCompare(a.year) || b.count - a.count);
    return sorted[0] || null;
  }, [selectedClass, scores, academicYear, selectedTerm, classTermScores, siblingClassIds, classLearners, canonicalLearnerMap, fallbackYearForScores, fallbackTermForScores]);

  // Effective subjects for class: union of linked classSubjects (across sibling class IDs) AND any subject with recorded marks
  const classSubjectList = useMemo(() => {
    if (!selectedClass) return [];
    return resolveEffectiveSubjectList(classSubjects || [], subjects || [], selectedClass, classTermScores, classes || []);
  }, [classSubjects, subjects, selectedClass, classTermScores, classes]);

  // Detect split-period subject scores: when SOME subjects for this class have marks in the current (academicYear, selectedTerm)
  // while OTHER subject(s) have 0 marks in the current period yet have recorded marks for this class in another period!
  const splitPeriodSubjectsInfo = useMemo(() => {
    if (!selectedClass || !scores || !scores.length || !academicYear || !selectedTerm || !classLearners.length) return null;
    if (!classTermScores.some(scoreRecordHasMarks)) return null; // Handled by otherScoredPeriodForClass

    const scoredCanonSubjInCurrent = new Set();
    for (const sc of classTermScores) {
      if (!scoreRecordHasMarks(sc)) continue;
      const rawSub = String(sc.subjectId ?? sc.subject_id ?? '');
      const numSub = !Number.isNaN(Number(rawSub)) ? String(Number(rawSub)) : rawSub;
      const cSub = canonicalSubjectMap.get(rawSub) || canonicalSubjectMap.get(numSub) || numSub;
      if (cSub) scoredCanonSubjInCurrent.add(cSub);
    }

    const subjNameByCanon = new Map();
    for (const s of subjects || []) {
      if (!s) continue;
      const cKey = canonicalSubjectMap.get(String(s.id)) || (s.supabaseId ? canonicalSubjectMap.get(String(s.supabaseId)) : '');
      if (cKey && s.name && !subjNameByCanon.has(cKey)) {
        subjNameByCanon.set(cKey, s.name);
      }
    }

    const periodBuckets = new Map();
    for (const sc of scores) {
      if (!scoreRecordHasMarks(sc)) continue;
      const y = resolveScoreAcademicYear(sc.academicYear ?? sc.academic_year, fallbackYearForScores);
      const t = resolveScoreTerm(sc.term, fallbackTermForScores);
      if (yearsMatch(y, academicYear) && termsMatch(t, selectedTerm)) continue;

      const sCls = sc.classId ?? sc.class_id;
      const inSiblingClass = sCls !== undefined && sCls !== null && siblingClassIds.has(String(sCls));
      const inClassLearners = classLearners.some(l => scoreMatchesLearner(sc, l, canonicalLearnerMap));
      if (!inSiblingClass && !inClassLearners) continue;

      const rawSub = String(sc.subjectId ?? sc.subject_id ?? '');
      const numSub = !Number.isNaN(Number(rawSub)) ? String(Number(rawSub)) : rawSub;
      const cSub = canonicalSubjectMap.get(rawSub) || canonicalSubjectMap.get(numSub) || numSub;
      if (!cSub || scoredCanonSubjInCurrent.has(cSub)) continue;

      const pKey = `${y}|${t}`;
      if (!periodBuckets.has(pKey)) {
        periodBuckets.set(pKey, { year: y, term: t, subjKeys: new Set(), rows: [] });
      }
      const bucket = periodBuckets.get(pKey);
      bucket.subjKeys.add(cSub);
      bucket.rows.push(sc);
    }

    if (periodBuckets.size === 0) return null;
    const best = Array.from(periodBuckets.values()).sort((a, b) => b.rows.length - a.rows.length)[0];
    if (!best) return null;

    const subjectNames = Array.from(best.subjKeys).map(k => subjNameByCanon.get(k) || k.replace(/^subj:/, ''));
    return {
      year: best.year,
      term: best.term,
      count: best.rows.length,
      subjectNames,
      rows: best.rows
    };
  }, [selectedClass, scores, academicYear, selectedTerm, classLearners, classTermScores, canonicalSubjectMap, canonicalLearnerMap, siblingClassIds, subjects, fallbackYearForScores, fallbackTermForScores]);

  const [isAligningSplitScores, setIsAligningSplitScores] = useState(false);

  // Safely copies missing subject scores from a split period into the currently selected (academicYear, selectedTerm)
  // without deleting the original rows or overwriting any score already recorded in the current period.
  const handleCopySplitPeriodScores = async () => {
    if (!splitPeriodSubjectsInfo || !schoolId || !academicYear || !selectedTerm) return;
    const subjSummary = splitPeriodSubjectsInfo.subjectNames.slice(0, 4).join(', ') +
      (splitPeriodSubjectsInfo.subjectNames.length > 4 ? ` (+${splitPeriodSubjectsInfo.subjectNames.length - 4} more)` : '');
    const confirmed = window.confirm(
      `Copy ${splitPeriodSubjectsInfo.count} recorded score(s) for [${subjSummary}] from ${splitPeriodSubjectsInfo.term} (${splitPeriodSubjectsInfo.year}) into ${selectedTerm} (${academicYear})?\n\nExisting scores in both periods will be preserved without data loss.`
    );
    if (!confirmed) return;

    setIsAligningSplitScores(true);
    try {
      const targetTerm = normalizeTerm(selectedTerm);
      const targetYear = normalizeAcademicYear(academicYear);
      const existingKeysInTarget = new Set();
      for (const sc of classTermScores) {
        if (!scoreRecordHasMarks(sc)) continue;
        const rawLid = String(sc.learnerId ?? sc.learner_id ?? '').trim();
        const cLid = canonicalLearnerMap.get(rawLid) || rawLid;
        const rawSub = String(sc.subjectId ?? sc.subject_id ?? '');
        const cSub = canonicalSubjectMap.get(rawSub) || rawSub;
        existingKeysInTarget.add(`${cLid}|${cSub}`);
      }

      let copiedCount = 0;
      const nowIso = new Date().toISOString();
      for (const src of splitPeriodSubjectsInfo.rows) {
        const matchedLearner = classLearners.find(l => scoreMatchesLearner(src, l, canonicalLearnerMap));
        const targetLearnerId = matchedLearner
          ? (matchedLearner.supabaseId || matchedLearner.id)
          : (src.learnerId ?? src.learner_id);
        const rawLid = String(targetLearnerId ?? '').trim();
        if (!rawLid) continue;
        const cLid = canonicalLearnerMap.get(rawLid) || rawLid;
        const rawSub = String(src.subjectId ?? src.subject_id ?? '');
        const cSub = canonicalSubjectMap.get(rawSub) || rawSub;
        const dedupePair = `${cLid}|${cSub}`;
        if (existingKeysInTarget.has(dedupePair)) continue;
        existingKeysInTarget.add(dedupePair);

        await db.scores.add({
          schoolId,
          learnerId: targetLearnerId,
          classId: Number(selectedClass) || src.classId || src.class_id,
          subjectId: src.subjectId ?? src.subject_id,
          caScores: normalizeCaScores(src.caScores ?? src.ca_scores),
          examScore: src.examScore ?? src.exam_score ?? '',
          classScore: src.classScore ?? src.class_score ?? 0,
          totalScore: src.totalScore ?? src.total_score ?? 0,
          grade: src.grade || '',
          remark: src.remark || '',
          isSubmitted: Boolean(src.isSubmitted ?? src.is_submitted),
          termId: null,
          term: targetTerm,
          academicYear: targetYear,
          updatedAt: nowIso,
          synced: false
        });
        copiedCount += 1;
      }

      if (copiedCount > 0) {
        await sweepUnsyncedScoresToOutbox(schoolId);
        if (navigator.onLine) {
          drainOutbox();
        }
        alert(`Aligned ${copiedCount} score record(s) into ${targetTerm} (${targetYear}). They are now visible on all report cards.`);
      }
    } catch (err) {
      console.error('[Reports] Split-period score alignment error:', err);
      alert('Could not copy split-period scores: ' + (err.message || err));
    } finally {
      setIsAligningSplitScores(false);
    }
  };

  // Per-learner averages
  const learnerAverages = useMemo(() => {
    if (!classLearners.length || !scores) return {};
    const map = {};
    const gradingHelpers = { calculateCaTotal, calculateExamTotal, calculateTotal, getGrade };
    classLearners.forEach(l => {
      const ls = getLearnerScoresForTerm(l);
      if (!ls.length) { map[l.id] = null; return; }
      const totals = ls
        .map(rec => resolveScoreCardNumbers(rec, effectiveSettings, gradingScale, gradingHelpers).total)
        .filter(t => t !== null && t !== undefined && !Number.isNaN(Number(t)));
      if (!totals.length) { map[l.id] = null; return; }
      map[l.id] = parseFloat((totals.reduce((a, t) => a + Number(t), 0) / totals.length).toFixed(2));
    });
    return map;
  }, [classLearners, scores, getLearnerScoresForTerm, effectiveSettings, gradingScale]);

  const learnerRankings = useMemo(() => {
    const valid = Object.entries(learnerAverages).filter(([, v]) => v !== null).sort(([, a], [, b]) => b - a);
    const r = {};
    valid.forEach(([id], i) => { r[id] = i + 1; });
    return r;
  }, [learnerAverages]);

  const gradedCount = useMemo(() => Object.values(learnerAverages).filter(v => v !== null).length, [learnerAverages]);

  // Learners to show in preview (all or individual)
  const previewLearners = useMemo(() => {
    if (generateMode === 'individual') {
      const found = classLearners.find(l => String(l.id) === String(selectedIndividualId));
      return found ? [found] : [];
    }
    if (excludePortalAccess) {
      return classLearners.filter(l => !l.excludeFromPdf);
    }
    return classLearners;
  }, [generateMode, classLearners, selectedIndividualId, excludePortalAccess]);

  // Active learner in preview (defaults to first)
  useEffect(() => {
    if (previewLearners.length > 0) setActiveLearnerId(previewLearners[0].id);
    else setActiveLearnerId(null);
  }, [previewLearners]);

  const activeLearner = useMemo(() => classLearners.find(l => l.id === activeLearnerId), [classLearners, activeLearnerId]);

  // Summary for active learner
  const activeSummary = useMemo(() => {
    if (!activeLearnerId || !activeLearner || !reportSummaries || !academicYear || !selectedTerm) return null;
    return reportSummaries.find(s =>
      scoreMatchesLearner(s, activeLearner, canonicalLearnerMap) &&
      yearsMatch(s.academicYear, academicYear) &&
      termsMatch(s.term, selectedTerm)
    );
  }, [activeLearnerId, activeLearner, reportSummaries, academicYear, selectedTerm, canonicalLearnerMap]);

  // Populate form when learner/summary changes
  useEffect(() => {
    if (activeSummary) {
      setForm({
        attendancePresent: activeSummary.attendancePresent ?? '',
        attendanceTotal:   activeSummary.attendanceTotal   ?? '',
        conduct:           activeSummary.conduct            || '',
        attitude:          activeSummary.attitude           || '',
        teacherRemark:     activeSummary.teacherRemark      || '',
        headteacherRemark: activeSummary.headteacherRemark  || '',
        promotedTo:        activeSummary.promotedTo         || '',
        vacationDate:      schoolInfo?.vacationDate         || '',
        nextTermBegins:    activeSummary.nextTermBegins      || schoolInfo?.nextTermBegins || '',
        feesOwed:          activeSummary.feesOwed           || '',
        nextTermBill:      activeSummary.nextTermBill       || '',
      });
    } else {
      setForm(f => ({
        ...f,
        attendancePresent: '', attendanceTotal: '',
        conduct: '',           attitude: '',
        teacherRemark: '',     headteacherRemark: '',
        promotedTo: '',        feesOwed: '', nextTermBill: '',
        vacationDate:    schoolInfo?.vacationDate   || f.vacationDate,
        nextTermBegins:  schoolInfo?.nextTermBegins  || f.nextTermBegins,
      }));
    }
  }, [activeSummary, activeLearnerId, selectedTerm, schoolInfo]);

  // Active grades (resolving across sibling subject IDs & never hiding scored language subjects)
  const activeGrades = useMemo(() => {
    if (!activeLearnerId || !activeLearner || !classSubjectList.length || !scores) return [];
    const ls = getLearnerScoresForTerm(activeLearner);
    const scoredSubIds = new Set(ls.map(s => String(s.subjectId ?? s.subject_id ?? '')).filter(Boolean));
    const filteredSubjects = filterSubjectsForLearner(classSubjectList, activeLearner, scoredSubIds);
    const gradingHelpers = { calculateCaTotal, calculateExamTotal, calculateTotal, getGrade };
    return filteredSubjects.map(subj => {
      const subjIdSet = new Set([
        String(subj.id),
        ...(subj.supabaseId ? [String(subj.supabaseId)] : []),
        ...(Array.isArray(subj.aliasIds) ? subj.aliasIds.map(String) : []),
        ...Array.from(getSiblingSubjectIds(subjects || [], subj.id))
      ]);
      const targetCanon = canonicalSubjectMap.get(String(subj.id)) ||
        (subj.name ? `subj:${String(subj.name).trim().toLowerCase().replace(/\s+/g, ' ')}` : '');
      const rec = ls.find(s => {
        const sSub = String(s.subjectId ?? s.subject_id ?? '');
        if (subjIdSet.has(sSub)) return true;
        const sCanon = canonicalSubjectMap.get(sSub) || (!Number.isNaN(Number(sSub)) ? canonicalSubjectMap.get(String(Number(sSub))) : '');
        return Boolean(targetCanon && sCanon && targetCanon === sCanon);
      });
      const { ca, exam, total, grade, remark } = resolveScoreCardNumbers(rec, effectiveSettings, gradingScale, gradingHelpers);
      return {
        subjectName: formatSubjectNameForLearner(subj.name, activeLearner),
        ca, exam, total, grade, remark
      };
    });
  }, [activeLearnerId, activeLearner, classSubjectList, scores, subjects, canonicalSubjectMap, getLearnerScoresForTerm, gradingScale, effectiveSettings]);

  // Can preview
  const canPreview = selectedClass && academicYear && selectedTerm && (generateMode === 'all' || selectedIndividualId);

  // Preview handler
  const handlePreview = () => {
    if (!canPreview) { alert('Please select a Class, Academic Year, and Term before previewing.'); return; }
    if (generateMode === 'all' && classLearners.length === 0) { alert('No students found in this class.'); return; }
    if (generateMode === 'individual' && !selectedIndividualId) { alert('Please select a student.'); return; }
    setView('preview');
  };

  // Auto-remark
  const handleAutoRemark = () => {
    const avg = learnerAverages[activeLearnerId];
    if (avg === null || avg === undefined) { alert('Please enter academic scores for this student first.'); return; }
    let t = '', h = '';
    if (avg >= 85)      { t = 'An exceptionally brilliant student with superb work ethics and high intellectual standards.'; h = 'Outstanding academic result. Keep up this excellent standard!'; }
    else if (avg >= 70) { t = 'A reliable and hardworking student who consistently delivers very good academic output.';        h = 'Very good performance. Keep focused and push for even greater heights.'; }
    else if (avg >= 55) { t = 'A satisfactory performance. Good comprehension shown but potential for much better results.';   h = 'Good result. Focus more on revision and practice to excel next term.'; }
    else if (avg >= 45) { t = 'Average effort. Frequently distracted. Needs to dedicate more time to academic work.';          h = 'Average result. Reduce distractions and put in stronger effort next term.'; }
    else               { t = 'Weak academic performance. Requires intensive support and remedial assistance.';                h = 'Poor result. Sit up, study daily, and seek help in challenging subjects.'; }
    setForm(f => ({ ...f, conduct: 'Excellent and respectful.', attitude: 'Attentive, diligent, and participative.', teacherRemark: t, headteacherRemark: h }));
  };

  // Save
  const handleSave = async (e) => {
    e?.preventDefault();
    if (!activeLearnerId || !selectedClass || !academicYear || !selectedTerm) { alert('Missing required fields.'); return; }
    setIsSaving(true);
    const resolvedLearnerId = activeLearner?.supabaseId || activeLearnerId;
    const avg = learnerAverages[activeLearnerId];
    const rank = learnerRankings[activeLearnerId];
    const record = {
      schoolId: user.schoolId, learnerId: resolvedLearnerId,
      classId: Number(selectedClass), academicYear, term: selectedTerm,
      attendancePresent: Number(form.attendancePresent) || 0,
      attendanceTotal:   Number(form.attendanceTotal)   || 0,
      conduct: form.conduct, attitude: form.attitude,
      teacherRemark: form.teacherRemark, headteacherRemark: form.headteacherRemark,
      promotedTo: form.promotedTo, nextTermBegins: form.nextTermBegins,
      feesOwed: form.feesOwed, nextTermBill: form.nextTermBill,
      isReleased: activeSummary?.isReleased || activeSummary?.is_released || false,
      classAverage: (avg !== undefined && avg !== null) ? Number(avg) : null,
      classRank: (rank !== undefined && rank !== null) ? Number(rank) : null,
      totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : 0,
      synced: false,
    };
    if (activeSummary) { record.id = activeSummary.id; record.supabaseId = activeSummary.supabaseId; }
    try {
      const savedId = await db.reportSummaries.put(record);
      
      // Mark as pending promotion locally
      await db.reportSummaries.update(savedId, { promotionStatus: 'pending' });

      // Run background sync loop which will automatically resolve UUIDs and enqueue the sync
      syncUnsyncedReportSummaries().catch(err => console.warn('Failed to sync after save:', err));

      alert('Report card saved successfully!');
    } catch (err) {
      console.error(err);
      alert('Error saving. Please try again.');
    } finally { setIsSaving(false); }
  };

  // Batch auto-generate remarks for class
  const handleAutoGenerateAllRemarks = async () => {
    if (!classLearners || classLearners.length === 0) {
      alert('No learners found in this class.');
      return;
    }
    const eligibleLearners = classLearners.filter(l => {
      const avg = learnerAverages[l.id];
      return avg !== null && avg !== undefined;
    });

    if (eligibleLearners.length === 0) {
      alert('None of the learners in this class have academic scores recorded yet.');
      return;
    }

    const missingRemarks = eligibleLearners.filter(l => {
      const summary = reportSummaries?.find(s =>
        (s.learnerId === l.id || s.learnerId === String(l.id) || (l.supabaseId && s.learnerId === l.supabaseId)) &&
        s.academicYear === academicYear &&
        s.term === selectedTerm
      );
      return !summary || !summary.teacherRemark || summary.teacherRemark === '—' || summary.teacherRemark.trim() === '';
    });

    const targetList = missingRemarks.length > 0 ? missingRemarks : eligibleLearners;
    const confirmMsg = missingRemarks.length > 0
      ? `Auto-generate remarks for ${missingRemarks.length} learner(s) missing remarks based on their terminal averages?`
      : `All scored learners already have remarks. Do you want to re-generate remarks for all ${eligibleLearners.length} scored learners?`;

    if (!window.confirm(confirmMsg)) return;

    setIsAutoGeneratingAll(true);
    let updatedCount = 0;
    try {
      for (const l of targetList) {
        const avg = Number(learnerAverages[l.id]);
        let t = '', h = '', c = 'Satisfactory & Well-Behaved', a = 'Hardworking & Diligent';
        if (avg >= 80) {
          c = 'Exceptional & Respectful';
          a = 'Hardworking & Diligent';
          t = 'An exceptionally brilliant student with superb work ethics, exemplary conduct, and high intellectual standards.';
          h = 'Outstanding academic result! Keep up this commendable standard of excellence.';
        } else if (avg >= 70) {
          c = 'Exceptional & Respectful';
          a = 'Hardworking & Diligent';
          t = 'A reliable and hardworking student who consistently delivers very good academic output and participates actively.';
          h = 'Very good performance. Stay focused, determined, and push for even greater heights next term.';
        } else if (avg >= 55) {
          c = 'Satisfactory & Well-Behaved';
          a = 'Attentive & Enthusiastic';
          t = 'A satisfactory performance. Shows good comprehension of subject matter with potential for even higher achievement.';
          h = 'Good result overall. Revise consistently during vacation to excel in all subjects next term.';
        } else if (avg >= 45) {
          c = 'Obedient & Disciplined';
          a = 'Passive & Lacks Focus';
          t = 'An average effort shown this term. Can perform much better if distractions are minimized and more time is devoted to studies.';
          h = 'Fair performance. Needs to put in stronger personal effort and seek guidance in challenging areas.';
        } else {
          c = 'Needs Self-Discipline';
          a = 'Careless & Reluctant';
          t = 'Weak academic performance this term. Requires intensive remedial support, daily supervision, and regular homework completion.';
          h = 'Unsatisfactory result. Must sit up, study daily, and receive close parental and teacher supervision.';
        }

        const existing = reportSummaries?.find(s =>
          (s.learnerId === l.id || s.learnerId === String(l.id) || (l.supabaseId && s.learnerId === l.supabaseId)) &&
          s.academicYear === academicYear &&
          s.term === selectedTerm
        );

        const rank = learnerRankings[l.id];
        const resolvedLearnerId = l.supabaseId || l.id;

        const nextClassObj = getNextClassForPromotion(selectedClass, classes);
        const autoPromotion = nextClassObj === 'Alumni' ? 'Alumni' : (nextClassObj?.id ? String(nextClassObj.id) : '');

        const record = {
          ...(existing || {}),
          schoolId: user.schoolId,
          learnerId: resolvedLearnerId,
          classId: Number(selectedClass),
          academicYear,
          term: selectedTerm,
          attendancePresent: existing?.attendancePresent ?? 0,
          attendanceTotal: existing?.attendanceTotal ?? 0,
          conduct: existing?.conduct && existing.conduct !== '—' ? existing.conduct : c,
          attitude: existing?.attitude && existing.attitude !== '—' ? existing.attitude : a,
          teacherRemark: t,
          headteacherRemark: h,
          vacationDate: existing?.vacationDate || schoolInfo?.vacationDate || '',
          nextTermBegins: existing?.nextTermBegins || schoolInfo?.nextTermBegins || '',
          feesOwed: existing?.feesOwed || '',
          nextTermBill: existing?.nextTermBill || '',
          promotedTo: existing?.promotedTo || autoPromotion,
          classAverage: avg,
          classRank: rank || null,
          totalGraded: gradedCount || 0,
          isReleased: existing ? Boolean(existing.isReleased || existing.is_released) : false,
          synced: false
        };

        if (existing?.id) record.id = existing.id;
        if (existing?.supabaseId) record.supabaseId = existing.supabaseId;

        await db.reportSummaries.put(record);
        updatedCount++;
      }

      syncUnsyncedReportSummaries().catch(err => console.warn('Sync warning:', err));
      alert(`Successfully generated remarks for ${updatedCount} student(s)!`);
    } catch (err) {
      console.error(err);
      alert('Error during batch remarks generation: ' + err.message);
    } finally {
      setIsAutoGeneratingAll(false);
    }
  };

  // Execute Bulk Promotion (Admin only)
  const [isPromoting, setIsPromoting] = useState(false);
  const handleExecutePromotions = async () => {
    if (!isAdmin) return alert('Only headteachers can approve and execute promotions.');
    if (!navigator.onLine) return alert('You must be online to execute bulk promotions.');
    if (!selectedClass || !academicYear || selectedTerm !== 'Term 3') return alert('Invalid criteria for promotion.');
    
    if (!await window.confirm('Are you sure you want to approve and execute all pending promotions for this class? This will move students to their new classes or mark them as Alumni.')) return;
    
    setIsPromoting(true);
    try {
      const { error } = await supabase.rpc('execute_class_promotions', {
        p_school_id: user.schoolId,
        p_class_id: Number(selectedClass),
        p_academic_year: academicYear,
        p_term: selectedTerm
      });
      if (error) throw error;
      
      // Update local db report summaries status
      const localSummaries = await db.reportSummaries
        .filter(s => s.classId === Number(selectedClass) && s.academicYear === academicYear && s.term === selectedTerm)
        .toArray();
        
      for (const s of localSummaries) {
        if (s.promotedTo) {
          await db.reportSummaries.update(s.id, { promotionStatus: 'approved' });
          
          // Move local learner
          if (s.promotedTo === 'Alumni') {
            await db.learners.where('supabaseId').equals(s.learnerId).modify({ status: 'Alumni' });
          } else {
            await db.learners.where('supabaseId').equals(s.learnerId).modify({ currentClassId: Number(s.promotedTo) });
          }
        }
      }
      
      alert('Promotions approved and executed successfully!');
    } catch (err) {
      console.error(err);
      alert('Failed to execute promotions: ' + err.message);
    } finally {
      setIsPromoting(false);
    }
  };

  const [isReleasing, setIsReleasing] = useState(false);
  const handleReleaseClassReports = async (releaseStatus) => {
    if (!isAdmin) return alert('Only headteachers can release report cards.');
    if (!selectedClass || !academicYear || !selectedTerm) { alert('Missing class, term, or academic year settings.'); return; }

    const verb = releaseStatus ? 'release' : 'revoke release of';
    if (!await window.confirm(`Are you sure you want to ${verb} report cards for all students in this class?`)) return;

    setIsReleasing(true);
    try {
      // Loop over every learner in the class to create or update their summary record
      for (const l of classLearners) {
        const resolvedLearnerId = l.supabaseId || l.id;
        const avg = learnerAverages[l.id];
        const rank = learnerRankings[l.id];

        let summary = await db.reportSummaries
          .filter(s =>
            (s.learnerId === l.id || s.learnerId === String(l.id) || (l.supabaseId && s.learnerId === l.supabaseId)) &&
            s.academicYear === academicYear &&
            s.term === selectedTerm
          )
          .first();

        if (!summary) {
          await db.reportSummaries.add({
            schoolId: user.schoolId,
            learnerId: resolvedLearnerId,
            classId: Number(selectedClass),
            academicYear,
            term: selectedTerm,
            attendancePresent: 0,
            attendanceTotal: 0,
            conduct: '—',
            attitude: '—',
            teacherRemark: '—',
            headteacherRemark: '—',
            isReleased: releaseStatus,
            classAverage: (avg !== undefined && avg !== null) ? Number(avg) : null,
            classRank: (rank !== undefined && rank !== null) ? Number(rank) : null,
            totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : 0,
            synced: false
          });
        } else {
          await db.reportSummaries.update(summary.id, {
            isReleased: releaseStatus,
            classAverage: (avg !== undefined && avg !== null) ? Number(avg) : (summary.classAverage || null),
            classRank: (rank !== undefined && rank !== null) ? Number(rank) : (summary.classRank || null),
            totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : (summary.totalGraded || 0),
            synced: false
          });
        }
      }

      // Enqueue the bulk update in the sync engine outbox
      await enqueueSync('update', 'report_summaries', {
        filter: {
          school_id: user.schoolId,
          class_id: Number(selectedClass),
          academic_year: academicYear,
          term: selectedTerm
        },
        data: {
          is_released: releaseStatus,
          updated_at: new Date().toISOString()
        }
      }, user.schoolId).catch(() => null);

      // Trigger immediate cloud sync for unsynced summaries
      await syncUnsyncedReportSummaries().catch(err => console.warn('Failed to run summary sync:', err));

      alert(`Report cards successfully ${releaseStatus ? 'released' : 'revoked'} for all students in this class!`);
    } catch (err) {
      console.error(err);
      alert(`Failed to update release status: ` + err.message);
    } finally {
      setIsReleasing(false);
    }
  };

  const handleReleaseIndividualReport = async (releaseStatus) => {
    if (!isAdmin) return alert('Only headteachers can release report cards.');
    if (!activeLearnerId) { alert('No student selected.'); return; }

    setIsReleasing(true);
    try {
      const resolvedLearnerId = activeLearner?.supabaseId || activeLearnerId;
      
      let summary = await db.reportSummaries
        .filter(s =>
          (s.learnerId === activeLearnerId || s.learnerId === String(activeLearnerId) || (activeLearner.supabaseId && s.learnerId === activeLearner.supabaseId)) &&
          s.academicYear === academicYear &&
          s.term === selectedTerm
        )
        .first();

      const avg = learnerAverages[activeLearnerId];
      const rank = learnerRankings[activeLearnerId];

      if (!summary) {
        summary = {
          schoolId: user.schoolId,
          learnerId: resolvedLearnerId,
          classId: Number(selectedClass),
          academicYear,
          term: selectedTerm,
          attendancePresent: 0,
          attendanceTotal: 0,
          conduct: '—',
          attitude: '—',
          teacherRemark: '—',
          headteacherRemark: '—',
          isReleased: releaseStatus,
          classAverage: (avg !== undefined && avg !== null) ? Number(avg) : null,
          classRank: (rank !== undefined && rank !== null) ? Number(rank) : null,
          totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : 0,
          synced: false
        };
        const newId = await db.reportSummaries.add(summary);
        summary.id = newId;
      } else {
        await db.reportSummaries.update(summary.id, { 
          isReleased: releaseStatus, 
          classAverage: (avg !== undefined && avg !== null) ? Number(avg) : (summary.classAverage || null),
          classRank: (rank !== undefined && rank !== null) ? Number(rank) : (summary.classRank || null),
          totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : (summary.totalGraded || 0),
          synced: false 
        });
      }

      // Run background sync loop which will automatically resolve UUIDs and enqueue the sync
      syncUnsyncedReportSummaries().catch(err => console.warn('Failed to sync after release:', err));

      alert(`Report card successfully ${releaseStatus ? 'released' : 'revoked'} for ${activeLearner.fullName}!`);
    } catch (err) {
      console.error(err);
      alert(`Failed to update release status: ` + err.message);
    } finally {
      setIsReleasing(false);
    }
  };

  const handleBulkDispatch = async (releaseStatus) => {
    if (!isAdmin) return alert('Only headteachers can dispatch report cards.');
    if (!selectedClass || !academicYear || !selectedTerm) {
      alert('Please select a Class, Term, and Academic Year first.');
      return;
    }

    const verb = releaseStatus ? 'dispatch' : 'revoke dispatch of';
    if (!await window.confirm(`Are you sure you want to ${verb} report cards for all students in this class?`)) return;

    setIsDispatching(true);
    try {
      let dispatchedCount = 0;
      let notificationCount = 0;

      for (const l of classLearners) {
        const resolvedLearnerId = l.supabaseId || l.id;
        const avg = learnerAverages[l.id];
        const rank = learnerRankings[l.id];

        // Find existing summary
        let summary = await db.reportSummaries
          .filter(s =>
            (s.learnerId === l.id || s.learnerId === String(l.id) || (l.supabaseId && s.learnerId === l.supabaseId)) &&
            s.academicYear === academicYear &&
            s.term === selectedTerm
          )
          .first();

        const record = {
          schoolId: user.schoolId,
          learnerId: resolvedLearnerId,
          classId: Number(selectedClass),
          academicYear,
          term: selectedTerm,
          isReleased: releaseStatus,
          classAverage: (avg !== undefined && avg !== null) ? Number(avg) : null,
          classRank: (rank !== undefined && rank !== null) ? Number(rank) : null,
          totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : 0,
          synced: false
        };

        if (!summary) {
          // Create new base summary record
          record.attendancePresent = 0;
          record.attendanceTotal = 0;
          record.conduct = '—';
          record.attitude = '—';
          record.teacherRemark = '—';
          record.headteacherRemark = '—';
          await db.reportSummaries.add(record);
        } else {
          // Update existing summary
          await db.reportSummaries.update(summary.id, {
            isReleased: releaseStatus,
            classAverage: (avg !== undefined && avg !== null) ? Number(avg) : (summary.classAverage || null),
            classRank: (rank !== undefined && rank !== null) ? Number(rank) : (summary.classRank || null),
            totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : (summary.totalGraded || 0),
            synced: false
          });
        }
        dispatchedCount++;

        // Send parent notification only if dispatching (releaseStatus = true)
        if (releaseStatus) {
          const parentPhone = l.guardianContact1 || l.guardianContact2;
          if (parentPhone) {
            const cleanPhoneVal = parentPhone.replace(/[\s\-\+\(\)]/g, '');
            const now = new Date().toISOString();
            
            // Add notification locally
            await db.notifications.add({
              schoolId: user.schoolId,
              parentPhone: cleanPhoneVal,
              title: "Academic Report Dispatched",
              content: `The terminal report card for ${l.fullName} for ${selectedTerm} (${academicYear}) has been dispatched and is now available in your portal.`,
              created_at: now,
              isRead: false
            });

            // Sync notification to Supabase if online
            if (navigator.onLine) {
              try {
                await supabase.from('report_notifications').insert({
                  school_id: user.schoolId,
                  parent_phone: cleanPhoneVal,
                  title: "Academic Report Dispatched",
                  content: `The terminal report card for ${l.fullName} for ${selectedTerm} (${academicYear}) has been dispatched and is now available in your portal.`,
                  created_at: now,
                  is_read: false
                });
              } catch (err) {
                console.warn('Failed to sync direct notification to Supabase:', err);
              }
            }
            notificationCount++;
          }
        }
      }

      // Proactively trigger a sync run
      syncUnsyncedReportSummaries().catch(err => console.warn('Failed to run summary sync after bulk dispatch:', err));

      alert(`Successfully ${releaseStatus ? 'dispatched' : 'revoked'} ${dispatchedCount} report cards! ${releaseStatus ? `Sent ${notificationCount} parent alerts.` : ''}`);
    } catch (err) {
      console.error(err);
      alert('Error updating report cards distribution: ' + err.message);
    } finally {
      setIsDispatching(false);
    }
  };

  const handleSaveInlineHeadteacherRemark = async (learnerId, summary) => {
    setIsSavingRemark(true);
    try {
      const resolvedLearnerId = classLearners.find(l => l.id === learnerId)?.supabaseId || learnerId;
      const avg = learnerAverages[learnerId];
      const rank = learnerRankings[learnerId];

      const record = {
        schoolId: user.schoolId,
        learnerId: resolvedLearnerId,
        classId: Number(selectedClass),
        academicYear,
        term: selectedTerm,
        headteacherRemark: inlineHeadteacherRemark,
        synced: false
      };

      if (!summary) {
        record.attendancePresent = 0;
        record.attendanceTotal = 0;
        record.conduct = '—';
        record.attitude = '—';
        record.teacherRemark = '—';
        record.isReleased = false;
        record.classAverage = (avg !== undefined && avg !== null) ? Number(avg) : null;
        record.classRank = (rank !== undefined && rank !== null) ? Number(rank) : null;
        record.totalGraded = (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : 0;
        await db.reportSummaries.add(record);
      } else {
        await db.reportSummaries.update(summary.id, {
          headteacherRemark: inlineHeadteacherRemark,
          synced: false
        });
      }

      syncUnsyncedReportSummaries().catch(err => console.warn('Sync warning:', err));
      setEditingRemarkId(null);
      alert('Headteacher remark updated successfully!');
    } catch (err) {
      console.error(err);
      alert('Failed to update remark: ' + err.message);
    } finally {
      setIsSavingRemark(false);
    }
  };


  // ── Render report card ─────────────────────────────────────────────────────
  const renderCard = (learner) => {
    const lId     = learner.id;
    const summary = reportSummaries?.find(s =>
      scoreMatchesLearner(s, learner, canonicalLearnerMap) &&
      yearsMatch(s.academicYear, academicYear) &&
      termsMatch(s.term, selectedTerm)
    );
    const isActive = lId === activeLearnerId;
    const avg     = learnerAverages[lId];
    const rank    = learnerRankings[lId];

    const grades = (() => {
      if (!scores || !classSubjectList.length) return [];
      const ls = getLearnerScoresForTerm(learner);
      const scoredSubIds = new Set(ls.map(s => String(s.subjectId ?? s.subject_id ?? '')).filter(Boolean));
      const filteredSubjects = filterSubjectsForLearner(classSubjectList, learner, scoredSubIds);
      const gradingHelpers = { calculateCaTotal, calculateExamTotal, calculateTotal, getGrade };
      return filteredSubjects.map(subj => {
        const subjIdSet = new Set([
          String(subj.id),
          ...(subj.supabaseId ? [String(subj.supabaseId)] : []),
          ...(Array.isArray(subj.aliasIds) ? subj.aliasIds.map(String) : []),
          ...Array.from(getSiblingSubjectIds(subjects || [], subj.id))
        ]);
        const targetCanon = canonicalSubjectMap.get(String(subj.id)) ||
          (subj.name ? `subj:${String(subj.name).trim().toLowerCase().replace(/\s+/g, ' ')}` : '');
        const rec = ls.find(s => {
          const sSub = String(s.subjectId ?? s.subject_id ?? '');
          if (subjIdSet.has(sSub)) return true;
          const sCanon = canonicalSubjectMap.get(sSub) || (!Number.isNaN(Number(sSub)) ? canonicalSubjectMap.get(String(Number(sSub))) : '');
          return Boolean(targetCanon && sCanon && targetCanon === sCanon);
        });
        const { ca, exam, total, grade, remark } = resolveScoreCardNumbers(rec, effectiveSettings, gradingScale, gradingHelpers);
        return {
          subjectName: formatSubjectNameForLearner(subj.name, learner),
          ca, exam, total, grade, remark
        };
      });
    })();

    const beceResult = calculateBest6Aggregate(grades, effectiveSettings);

    // Use form values only for the actively-selected learner; else use saved summary
    const conduct   = isActive ? (form.conduct           || summary?.conduct           || '—') : (summary?.conduct           || '—');
    const attitude  = isActive ? (form.attitude          || summary?.attitude          || '—') : (summary?.attitude          || '—');
    const tRemark   = isActive ? (form.teacherRemark     || summary?.teacherRemark     || '—') : (summary?.teacherRemark     || '—');
    const hRemark   = isActive ? (form.headteacherRemark || summary?.headteacherRemark || '—') : (summary?.headteacherRemark || '—');
    const attP      = isActive ? (form.attendancePresent ?? summary?.attendancePresent ?? '—') : (summary?.attendancePresent ?? '—');
    const attT      = isActive ? (form.attendanceTotal   ?? summary?.attendanceTotal   ?? '—') : (summary?.attendanceTotal   ?? '—');
    const vDate     = form.vacationDate   || schoolInfo?.vacationDate || '—';
    const nDate     = (isActive ? form.nextTermBegins : null) || summary?.nextTermBegins || form.nextTermBegins || schoolInfo?.nextTermBegins || '—';
    const promoted  = isActive ? (form.promotedTo || summary?.promotedTo || '') : (summary?.promotedTo || '');
    const fees      = isActive ? (form.feesOwed || summary?.feesOwed || '') : (summary?.feesOwed || '');
    const bill      = (isActive ? form.nextTermBill : null) || summary?.nextTermBill || form.nextTermBill || '';

    const getPromotedClassName = (promVal) => {
      if (!promVal) return '';
      if (promVal === 'Alumni') return 'Alumni (Graduated)';
      const cls = classes?.find(c => c.id === Number(promVal));
      return cls ? cls.name : `Class ${promVal}`;
    };

    const isReleased = summary && (summary.isReleased || summary.is_released);

    return (
      <div className="rc-canvas" style={{ paddingTop: isAdmin ? '3.5rem' : undefined }}>
        {isAdmin && (
          <div className="no-print" style={{
            position: 'absolute',
            top: 0, left: 0, right: 0,
            background: isReleased ? '#10B981' : '#F59E0B',
            color: '#fff',
            fontSize: '0.72rem',
            fontWeight: 800,
            padding: '0.45rem 1rem',
            borderTopLeftRadius: '14px',
            borderTopRightRadius: '14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}>
            <span>
              <i className={`fas ${isReleased ? 'fa-check-circle' : 'fa-info-circle'}`} style={{ marginRight: '6px' }} />
              {isReleased ? 'Released to Sibling Parent Portal' : 'Draft - Pending Headteacher Release'}
            </span>
            <span style={{ fontSize: '0.62rem', background: 'rgba(255,255,255,0.2)', padding: '2px 6px', borderRadius: '4px', textTransform: 'uppercase' }}>
              {isReleased ? 'Published' : 'Hidden'}
            </span>
          </div>
        )}
        {/* Header */}
        <div className="rc-canvas-header">
          {schoolInfo?.logoUrl && !schoolInfo.logoUrl.startsWith('blob:')
            ? <img
                src={schoolInfo.logoUrl}
                alt="logo"
                className="rc-school-logo"
                onError={(e) => { e.target.style.display = 'none'; }}
              />
            : <div className="rc-school-logo-ph"><i className="fas fa-school" /></div>}
          <div style={{ flex: 1 }}>
            <h1 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 900, textTransform: 'uppercase', color: '#0f172a', letterSpacing: '0.4px' }}>
              {schoolInfo?.name || 'Labour Edu Academy'}
            </h1>
            {schoolInfo?.motto && (
              <p style={{ margin: '2px 0 0', fontStyle: 'italic', fontSize: '0.7rem', color: '#b45309', fontWeight: 600 }}>
                &ldquo;{schoolInfo.motto}&rdquo;
              </p>
            )}
            <p style={{ margin: '3px 0 0', fontSize: '0.68rem', color: '#64748b' }}>
              {[schoolInfo?.location, schoolInfo?.district, schoolInfo?.region].filter(Boolean).join(' • ')}
            </p>
          </div>
          <LearnerPhoto
            photo={learner.photo || learner.photoUrl || null}
            size="full"
            alt={learner.fullName}
            gender={learner.gender}
            className="rc-student-photo"
          />
        </div>

        {/* Title row + KPIs */}
        <div className="rc-title-row">
          <span className="rc-doc-badge">Terminal Report Card</span>
          <div className="rc-kpis">
            <div className="rc-kpi" style={{ background: 'rgba(37, 99, 235, 0.06)', border: '2px solid #2563eb' }}>
              <span className="rc-kpi-lbl" style={{ color: '#2563eb' }}>Avg</span>
              <span className="rc-kpi-val">{avg !== null && avg !== undefined ? `${avg}%` : '—'}</span>
            </div>
            <div className="rc-kpi" style={{ background: '#fdf2f8', border: '2px solid #db2777' }}>
              <span className="rc-kpi-lbl" style={{ color: '#db2777' }}>Rank</span>
              <span className="rc-kpi-val">{ordinal(rank)}</span>
            </div>
            <div className="rc-kpi" style={{ background: '#fefce8', border: '2px solid #ca8a04' }}>
              <span className="rc-kpi-lbl" style={{ color: '#ca8a04' }}>Of</span>
              <span className="rc-kpi-val">{gradedCount}</span>
            </div>
            {beceResult?.enabled && beceResult?.aggregate_score !== null && (
              <div className="rc-kpi" style={{ background: beceResult.performance_level.bg, border: `2px solid ${beceResult.performance_level.color}` }}>
                <span className="rc-kpi-lbl" style={{ color: beceResult.performance_level.color }}>BECE Agg</span>
                <span className="rc-kpi-val" style={{ color: beceResult.performance_level.color }}>{beceResult.aggregate_score}</span>
              </div>
            )}
          </div>
        </div>

        {/* Bio */}
        <div className="rc-bio-grid">
          <div className="rc-bio-item"><strong>Name:</strong>{learner.fullName}</div>
          <div className="rc-bio-item"><strong>Reg No:</strong>{learner.regNumber || '—'}</div>
          <div className="rc-bio-item"><strong>Gender:</strong>{learner.gender || '—'}</div>
          <div className="rc-bio-item"><strong>Language:</strong>{getLanguageLabel(learner.ghanaianLanguage || learner.ghanaian_language)}</div>
          <div className="rc-bio-item"><strong>Class:</strong>{selectedClassInfo?.name || '—'}</div>
          <div className="rc-bio-item"><strong>Academic Year:</strong>{academicYear || '—'}</div>
          <div className="rc-bio-item"><strong>Term:</strong>{selectedTerm}</div>
        </div>

        {/* Grades table */}
        {grades.length > 0 ? (
          <>
            <div className="rc-table-wrap">
              <table className="rc-table">
                <thead>
                  <tr>
                    <th>Subject</th>
                    <th className="c">CA</th>
                    <th className="c">Exam</th>
                    <th className="c">Total</th>
                    <th className="c">Grade</th>
                    <th>Remark</th>
                  </tr>
                </thead>
                <tbody>
                  {grades.map((g, i) => {
                    const gc = gradeColor(g.grade);
                    return (
                      <tr key={i}>
                        <td style={{ fontWeight: 600 }}>{g.subjectName}</td>
                        <td className="c">{g.ca !== null ? Number(g.ca).toFixed(1) : '—'}</td>
                        <td className="c">{g.exam !== null ? Number(g.exam).toFixed(1) : '—'}</td>
                        <td className="c" style={{ fontWeight: 700, color: '#0f172a' }}>{g.total !== null ? Number(g.total).toFixed(1) : '—'}</td>
                        <td className="c"><span className="rc-gbadge" style={{ background: gc.bg, color: gc.text }}>{g.grade}</span></td>
                        <td style={{ color: gc.text, fontWeight: 600 }}>{g.remark}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* BECE Best 6 Performance Breakdown Card */}
            {beceResult?.enabled && (
              <div style={{ margin: '0.85rem 0 1.25rem', padding: '0.85rem 1.15rem', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '6px' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 800, color: '#09090b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    <i className="fas fa-graduation-cap" style={{ color: '#2563eb', marginRight: '6px' }} />
                    Projected BECE Aggregate (Best 6): <strong style={{ color: beceResult.performance_level.color, fontSize: '0.92rem' }}>Aggregate {beceResult.aggregate_score || '—'} ({beceResult.performance_level.label})</strong>
                  </span>
                  <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#64748b', background: '#e2e8f0', padding: '2px 8px', borderRadius: '999px' }}>
                    Best 6 Total Marks: {beceResult.best6_total_marks} / 600
                  </span>
                </div>
                <div style={{ fontSize: '0.72rem', color: '#475569', display: 'flex', flexWrap: 'wrap', gap: '8px', lineHeight: 1.5 }}>
                  <div><strong>4 Core Subjects:</strong> {beceResult.core_subjects.map(c => `${c.subjectName} (${c.gradePoint}pts)`).join(', ') || 'None'}</div>
                  <div>&bull; <strong>Best 2 Electives:</strong> {beceResult.elective_subjects.map(e => `${e.subjectName} (${e.gradePoint}pts)`).join(', ') || 'None'}</div>
                </div>
                <div style={{ fontSize: '0.65rem', color: '#94a3b8', fontStyle: 'italic', marginTop: '6px' }}>
                  * {beceResult.disclaimer}
                </div>
              </div>
            )}
          </>
        ) : (
          <div style={{ textAlign: 'center', padding: '2rem', border: '1px dashed #e2e8f0', borderRadius: '10px', color: '#94a3b8', marginBottom: '1.25rem', fontSize: '0.8rem' }}>
            No subjects linked to this class yet.
          </div>
        )}

        {/* ── Compact Bottom Grid ── */}
        <div className="rc-bottom-grid">
          {/* Legend */}
          <div className="rc-sbox rc-legend-sbox">
            <h4>Grading Scale</h4>
            <div className="rc-legend-content">
              {gradingScale.map((s, i) => (
                <span key={i} className="rc-legend-item">
                  <strong>{s.grade}</strong> ({s.min}–{s.max}%)
                </span>
              ))}
            </div>
          </div>

          {/* Conduct + Next term */}
          <div className="rc-sbox">
            <h4>Conduct &amp; Attendance</h4>
            <p><strong>Attendance:</strong> {attP} of {attT} days</p>
            <p><strong>Conduct:</strong> {conduct}</p>
            <p><strong>Attitude:</strong> {attitude}</p>
          </div>

          <div className="rc-sbox">
            <h4>Next Term &amp; Financials</h4>
            <p><strong>Vacation Date:</strong> {vDate}</p>
            <p><strong>Resumes:</strong> {nDate}</p>
            {(() => {
              const promoInfo = formatPromotionDecision(promoted, learner.currentClassId || learner.classId || selectedClass, classes);
              if (!promoInfo) return null;
              return (
                <p style={{ color: promoInfo.color, fontWeight: 'bold', margin: '4px 0', display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <i className={`fas ${promoInfo.icon}`}></i>
                  <span><strong>Decision:</strong> {promoInfo.text}</span>
                </p>
              );
            })()}
          </div>

          {/* Remarks */}
          <div className="rc-sbox rc-remarks-box">
            <h4>Advisory Remarks</h4>
            <p><strong>Class Advisor:</strong> {tRemark}</p>
            {hRemark && hRemark !== '—' && hRemark.trim() !== '' && (
              <p><strong>Headteacher:</strong> {hRemark}</p>
            )}
          </div>
        </div>

        {/* Signatures */}
        <div className="rc-sig-strip">
          <div className="rc-sig-block">
            <div className="rc-sig-img-wrap">
              {advisorSigSrc ? (
                <img src={advisorSigSrc} alt="Advisor Signature" className="rc-sig-img" />
              ) : <div className="rc-sig-placeholder" />}
            </div>
            <div className="rc-sig-line" />
            <span>Class Advisor's Signature</span>
          </div>
          <div className="rc-sig-block">
            <div className="rc-sig-img-wrap">
              <div className="rc-sig-placeholder" />
            </div>
            <div className="rc-sig-line" />
            <span>School Stamp &amp; Date</span>
          </div>
          <div className="rc-sig-block">
            <div className="rc-sig-img-wrap">
              {headteacherSigSrc ? (
                <img src={headteacherSigSrc} alt="Headteacher Signature" className="rc-sig-img" />
              ) : <div className="rc-sig-placeholder" />}
            </div>
            <div className="rc-sig-line" />
            <span>Headteacher's Signature</span>
          </div>
        </div>

        {/* ── Labour Educational App Branding ── */}
        <div style={{
          display: 'flex',
          justifyContent: 'flex-end',
          alignItems: 'center',
          gap: '5px',
          marginTop: '10px',
          paddingTop: '6px',
          borderTop: '1px solid #e2e8f0',
        }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" style={{ flexShrink: 0 }}>
            <circle cx="12" cy="12" r="11" fill="#1e40af" />
            <text x="12" y="16" textAnchor="middle" fill="white" fontSize="12" fontWeight="bold" fontFamily="serif">L</text>
          </svg>
          <span style={{
            fontSize: '0.6rem',
            color: '#94a3b8',
            fontFamily: 'sans-serif',
            letterSpacing: '0.02em',
          }}>
            Powered by <strong style={{ color: '#64748b' }}>Labour Educational App</strong>
          </span>
        </div>

      </div>
    );

  };

  // ── Access guard ──────────────────────────────────────────────────────────
  if (advisedClasses.length === 0 && classes !== undefined) {
    return (
      <Layout title="Report Cards">
        <div style={{ textAlign: 'center', padding: '4rem 2rem', background: 'var(--surface)', borderRadius: '16px', border: '1px solid var(--border)', maxWidth: '520px', margin: '2rem auto', boxShadow: 'var(--shadow-md)' }}>
          <div style={{ width: '64px', height: '64px', borderRadius: '50%', background: isAdmin ? 'rgba(37,99,235,0.1)' : 'rgba(239,68,68,0.08)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: isAdmin ? '#2563eb' : '#ef4444', marginBottom: '1.25rem' }}>
            <i className={`fas ${isAdmin ? 'fa-school' : 'fa-file-shield'}`} style={{ fontSize: '1.75rem' }} />
          </div>
          <h2 style={{ fontSize: '1.2rem', fontWeight: 800, color: 'var(--text)', margin: '0 0 0.5rem' }}>
            {isAdmin ? 'No Classes Configured' : 'No Class Assigned'}
          </h2>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', lineHeight: 1.5, maxWidth: '400px', margin: '0 auto 1.5rem' }}>
            {isAdmin 
              ? 'Configure classes, subjects, and assign teachers to generate terminal report cards.' 
              : 'You have not been assigned as a Class Advisor yet. Only assigned class advisors can compile terminal reports.'}
          </p>
          {isAdmin ? (
            <a href="/setup" className="btn btn-primary" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '0.6rem 1.25rem', borderRadius: '10px', textDecoration: 'none', fontWeight: 700, fontSize: '0.88rem' }}>
              <i className="fas fa-sliders" /> Go to School Setup
            </a>
          ) : (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', background: 'var(--background)', border: '1px solid var(--border)', borderRadius: '10px', padding: '0.6rem 1.1rem', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              <i className="fas fa-info-circle" style={{ color: 'var(--accent)' }} />
              Contact your Headteacher to assign you as a Class Advisor.
            </div>
          )}
        </div>
      </Layout>
    );
  }

  // ─── Main render ──────────────────────────────────────────────────────────
  return (
    <Layout title="Report Cards">
      <style>{STYLES}</style>

      <div className="rc-page">

        {/* ── Page Header ── */}
        <div className="rc-page-header no-print">
          <div>
            <h1 className="rc-page-title">
              <span className="rc-page-title-icon"><i className="fas fa-id-card-alt" /></span>
              Report Cards
            </h1>
            <p className="rc-page-subtitle">Generate printable academic report cards for learners.</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={() => navigate('/all-scores')}
                  style={{ padding: '0.4rem 0.85rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#FFFFFF', color: '#09090B', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                >
                  <i className="fas fa-list-check" /> Check Scores
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const params = new URLSearchParams();
                    if (selectedClass) params.set('classId', String(selectedClass));
                    if (selectedTerm) params.set('term', String(selectedTerm));
                    if (academicYear) params.set('academicYear', String(academicYear));
                    navigate(`/scores?${params.toString()}`);
                  }}
                  style={{ padding: '0.4rem 0.85rem', borderRadius: '8px', border: '1px solid #09090B', background: '#09090B', color: '#FFFFFF', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                >
                  <i className="fas fa-pen-to-square" /> Enter Scores
                </button>
              </>
            )}
            {academicYear && selectedTerm && (
              <span className="rc-term-badge">
                <i className="fas fa-calendar-alt" />
                {academicYear} &bull; {selectedTerm}
              </span>
            )}
          </div>
        </div>

        {/* ══════════════════════════════════════════════ */}
        {/*  REPORT CARDS LOCK GUARD                       */}
        {/* ══════════════════════════════════════════════ */}
        {isLockCheckPending && (
          <div style={{ textAlign: 'center', padding: '3rem 1.5rem', color: '#64748b', fontSize: '0.95rem', fontWeight: 600 }}>
            <i className="fas fa-spinner fa-spin" style={{ marginRight: '8px' }} />
            Verifying school subscription access...
          </div>
        )}

        {isReportCardsLocked && (
          <div style={{ background: '#0f172a', border: '2px solid #f43f5e', borderRadius: '24px', padding: '3rem 2rem', textAlign: 'center', margin: '1rem 0 2rem', color: 'white', boxShadow: '0 25px 50px rgba(244,63,94,0.25)' }}>
            <div style={{ width: '80px', height: '80px', borderRadius: '50%', background: 'rgba(244,63,94,0.15)', border: '2px solid rgba(244,63,94,0.3)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#f43f5e', fontSize: '2.5rem', marginBottom: '1.5rem' }}>
              <i className="fas fa-lock" />
            </div>
            <h2 style={{ fontFamily: 'Outfit, sans-serif', fontSize: '1.85rem', fontWeight: 900, color: 'white', margin: '0 0 0.5rem' }}>
              Report Cards Locked
            </h2>
            <p style={{ color: '#94a3b8', fontSize: '0.95rem', maxWidth: '560px', margin: '0 auto 1.75rem', lineHeight: 1.6 }}>
              {subStatus?.lock_reason || 'Your School Wallet balance is insufficient to process report card generation for this term. All other school operations (score entry, learners, attendance, remarks, staff) remain fully operational. Top up your wallet and approve payment to instantly unlock report cards and parent publishing.'}
            </p>

            <div style={{ display: 'inline-grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '1.25rem', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', padding: '1.25rem 2rem', borderRadius: '18px', marginBottom: '2rem', textAlign: 'center', width: '100%', maxWidth: '520px' }}>
              <div>
                <div style={{ fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase', fontWeight: 800 }}>Wallet Balance</div>
                <div style={{ fontFamily: 'Outfit, sans-serif', fontSize: '1.4rem', fontWeight: 900, color: '#34d399', marginTop: '4px' }}>GH₵ {Number(subStatus?.wallet_balance || 0).toLocaleString()}</div>
              </div>
              <div>
                <div style={{ fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase', fontWeight: 800 }}>Required Fee</div>
                <div style={{ fontFamily: 'Outfit, sans-serif', fontSize: '1.4rem', fontWeight: 900, color: '#38bdf8', marginTop: '4px' }}>GH₵ {Number(subStatus?.required_amount || 0).toLocaleString()}</div>
              </div>
              <div>
                <div style={{ fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase', fontWeight: 800 }}>Outstanding</div>
                <div style={{ fontFamily: 'Outfit, sans-serif', fontSize: '1.4rem', fontWeight: 900, color: '#f43f5e', marginTop: '4px' }}>GH₵ {Number(subStatus?.outstanding_amount || 0).toLocaleString()}</div>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
              {Boolean(subStatus?.bill_id) && Number(subStatus?.wallet_balance || 0) >= Number(subStatus?.required_amount || 0) && Number(subStatus?.required_amount || 0) > 0 && (
                <button
                  type="button"
                  onClick={handleApproveLockedBill}
                  disabled={isApprovingPayment}
                  style={{ padding: '0.9rem 2rem', borderRadius: '12px', background: '#10b981', border: 'none', color: 'white', fontWeight: 900, fontSize: '1rem', cursor: isApprovingPayment ? 'not-allowed' : 'pointer', boxShadow: '0 6px 20px rgba(16,185,129,0.35)', display: 'inline-flex', alignItems: 'center', gap: '10px' }}
                >
                  <i className={`fas ${isApprovingPayment ? 'fa-spinner fa-spin' : 'fa-check-circle'}`} />
                  {isApprovingPayment ? 'Processing Payment...' : `Approve & Pay (GH₵ ${Number(subStatus?.required_amount || 0).toLocaleString()})`}
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowTopUpModal(true)}
                style={{ padding: '0.9rem 2rem', borderRadius: '12px', background: '#09090b', border: '1px solid rgba(255,255,255,0.16)', color: 'white', fontWeight: 900, fontSize: '1rem', cursor: 'pointer', boxShadow: '0 6px 20px rgba(9,9,11,0.3)', display: 'inline-flex', alignItems: 'center', gap: '10px' }}
              >
                <i className="fas fa-wallet" /> Top Up School Wallet
              </button>
            </div>

            {showTopUpModal && (
              <TopUpWalletModal
                schoolId={schoolId}
                currentBalance={subStatus?.wallet_balance}
                requiredAmount={subStatus?.required_amount}
                onClose={() => setShowTopUpModal(false)}
                onSuccess={() => loadSubStatus()}
              />
            )}
          </div>
        )}

        {/* ══════════════════════════════════════════════ */}
        {/*  CONFIG SCREEN                                 */}
        {/* ══════════════════════════════════════════════ */}
        {!isLockCheckPending && !isReportCardsLocked && view === 'config' && (
          <div>
            {/* Tabs Selector for Admins */}
            {isAdmin && (
              <div className="rc-tabs no-print">
                <button
                  type="button"
                  className={`rc-tab-btn ${activeTab === 'compiler' ? 'active' : ''}`}
                  onClick={() => setActiveTab('compiler')}
                >
                  <i className="fas fa-edit" /> Report Compiler & Preview
                </button>
                <button
                  type="button"
                  className={`rc-tab-btn ${activeTab === 'distribution' ? 'active' : ''}`}
                  onClick={() => setActiveTab('distribution')}
                >
                  <i className="fas fa-paper-plane" /> Parents Distribution Center
                </button>
              </div>
            )}

            {(!isAdmin || activeTab === 'compiler') ? (
              <div className="rc-config-card no-print">
                {/* Filter row */}
                <div className="rc-filter-row">
                  {/* CLASS */}
                  <div className="rc-filter-field">
                    <span className="rc-filter-label">Class</span>
                    <select
                      className="form-input"
                      value={selectedClass}
                      onChange={e => { setSelectedClass(e.target.value); setSelectedIndividualId(''); }}
                    >
                      <option value="">Select Class</option>
                      {advisedClasses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </div>

                  {/* TERM */}
                  <div className="rc-filter-field">
                    <span className="rc-filter-label">Term</span>
                    <select
                      className="form-input"
                      value={selectedTerm}
                      onChange={e => {
                        periodInitializedRef.current = true;
                        autoAlignedPeriodRef.current = true;
                        setSelectedTerm(e.target.value);
                      }}
                    >
                      <option value="Term 1">Term 1</option>
                      <option value="Term 2">Term 2</option>
                      <option value="Term 3">Term 3</option>
                    </select>
                  </div>

                  {/* YEAR */}
                  <div className="rc-filter-field">
                    <span className="rc-filter-label">Year</span>
                    <select
                      className="form-input"
                      value={academicYear}
                      onChange={e => {
                        periodInitializedRef.current = true;
                        autoAlignedPeriodRef.current = true;
                        setAcademicYear(e.target.value);
                      }}
                    >
                      {availableAcademicYears.map(yr => (
                        <option key={yr} value={yr}>{yr}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Generate For */}
                <div className="rc-gen-section">
                  <div className="rc-gen-label">Generate For</div>
                  <div className="rc-gen-row">
                    <button
                      type="button"
                      className={`rc-gen-btn ${generateMode === 'all' ? 'active' : ''}`}
                      onClick={() => { setGenerateMode('all'); setSelectedIndividualId(''); }}
                    >
                      <i className="fas fa-users" /> All Learners
                    </button>
                    <button
                      type="button"
                      className={`rc-gen-btn ${generateMode === 'individual' ? 'active' : ''}`}
                      onClick={() => setGenerateMode('individual')}
                    >
                      <i className="fas fa-user" /> Individual
                    </button>
                  </div>

                  {/* Individual picker */}
                  {generateMode === 'individual' && (
                    <div className="rc-individual-row">
                      <span className="rc-filter-label">Select Student</span>
                      <select
                        className="form-input"
                        value={selectedIndividualId}
                        onChange={e => setSelectedIndividualId(e.target.value)}
                      >
                        <option value="">— Choose Student —</option>
                        {classLearners.map(l => <option key={l.id} value={l.id}>{l.fullName}</option>)}
                      </select>
                    </div>
                  )}
                </div>

                {/* Exclude Portal checkbox */}
                {generateMode === 'all' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '1rem 0', fontSize: '0.82rem', color: 'var(--text)' }}>
                    <input
                      type="checkbox"
                      id="excludePortal"
                      checked={excludePortalAccess}
                      onChange={e => setExcludePortalAccess(e.target.checked)}
                      style={{ cursor: 'pointer', width: '16px', height: '16px', accentColor: 'var(--accent)' }}
                    />
                    <label htmlFor="excludePortal" style={{ cursor: 'pointer', fontWeight: 500 }}>
                      Exclude students with Parent Portal enabled from PDF printouts
                    </label>
                  </div>
                )}

                {otherScoredPeriodForClass && (
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '0.75rem',
                    marginTop: '1rem',
                    padding: '0.85rem 1rem',
                    borderRadius: '12px',
                    background: '#fffbeb',
                    border: '1px solid #fcd34d',
                    color: '#92400e',
                    fontSize: '0.82rem',
                    fontWeight: 600
                  }}>
                    <span>
                      <i className="fas fa-info-circle" style={{ marginRight: '8px', color: '#d97706' }} />
                      No scores recorded in <strong>{selectedTerm} ({academicYear})</strong> for this class, but <strong>{otherScoredPeriodForClass.count}</strong> score(s) exist in <strong>{otherScoredPeriodForClass.term} ({otherScoredPeriodForClass.year})</strong>.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        periodInitializedRef.current = true;
                        autoAlignedPeriodRef.current = true;
                        setAcademicYear(otherScoredPeriodForClass.year);
                        setSelectedTerm(otherScoredPeriodForClass.term);
                      }}
                      style={{
                        padding: '0.45rem 0.9rem',
                        borderRadius: '8px',
                        border: 'none',
                        background: '#d97706',
                        color: 'white',
                        fontWeight: 700,
                        fontSize: '0.78rem',
                        cursor: 'pointer',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      Switch to {otherScoredPeriodForClass.term} ({otherScoredPeriodForClass.year})
                    </button>
                  </div>
                )}

                {splitPeriodSubjectsInfo && (
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '0.75rem',
                    marginTop: '1rem',
                    padding: '0.85rem 1rem',
                    borderRadius: '12px',
                    background: '#eff6ff',
                    border: '1px solid #93c5fd',
                    color: '#1e3a8a',
                    fontSize: '0.82rem',
                    fontWeight: 600
                  }}>
                    <span>
                      <i className="fas fa-code-branch" style={{ marginRight: '8px', color: '#2563eb' }} />
                      Found <strong>{splitPeriodSubjectsInfo.count}</strong> recorded score(s) for <strong>{splitPeriodSubjectsInfo.subjectNames.join(', ')}</strong> under <strong>{splitPeriodSubjectsInfo.term} ({splitPeriodSubjectsInfo.year})</strong> that are missing in <strong>{selectedTerm} ({academicYear})</strong>.
                    </span>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={handleCopySplitPeriodScores}
                        disabled={isAligningSplitScores}
                        style={{
                          padding: '0.45rem 0.9rem',
                          borderRadius: '8px',
                          border: 'none',
                          background: '#2563eb',
                          color: 'white',
                          fontWeight: 700,
                          fontSize: '0.78rem',
                          cursor: isAligningSplitScores ? 'wait' : 'pointer',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {isAligningSplitScores ? 'Aligning...' : `Align Missing Subjects into ${selectedTerm} (${academicYear})`}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          periodInitializedRef.current = true;
                          autoAlignedPeriodRef.current = true;
                          setAcademicYear(splitPeriodSubjectsInfo.year);
                          setSelectedTerm(splitPeriodSubjectsInfo.term);
                        }}
                        style={{
                          padding: '0.45rem 0.9rem',
                          borderRadius: '8px',
                          border: '1px solid #93c5fd',
                          background: 'white',
                          color: '#1d4ed8',
                          fontWeight: 700,
                          fontSize: '0.78rem',
                          cursor: 'pointer',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        View {splitPeriodSubjectsInfo.term} ({splitPeriodSubjectsInfo.year})
                      </button>
                    </div>
                  </div>
                )}

                {/* Action buttons */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem', marginTop: '1.5rem' }}>
                  {/* Preview button */}
                  <button
                    type="button"
                    data-tour="reports-release"
                    className="rc-preview-btn"
                    style={{ margin: 0 }}
                    onClick={handlePreview}
                    disabled={!canPreview}
                  >
                    <i className="fas fa-eye" />
                    Preview Report Cards
                  </button>

                  {/* Print Class Broadsheet button */}
                  <button
                    type="button"
                    className="rc-broadsheet-btn"
                    style={{ margin: 0 }}
                    onClick={() => setIsBroadsheetOpen(true)}
                    disabled={!selectedClass}
                  >
                    <i className="fas fa-print" />
                    Print Class Broadsheet
                  </button>
                </div>

                {/* Promotions logic moved to Promotions page */}
              </div>
            ) : (
              <div className="no-print">
                {/* Filter row inside Distribution Card */}
                <div className="rc-config-card" style={{ marginBottom: '1.5rem', padding: '1.25rem' }}>
                  <div className="rc-filter-row" style={{ marginBottom: 0 }}>
                    {/* CLASS */}
                    <div className="rc-filter-field">
                      <span className="rc-filter-label">Select Class to Distribute</span>
                      <select
                        className="form-input"
                        value={selectedClass}
                        onChange={e => { setSelectedClass(e.target.value); setSelectedIndividualId(''); }}
                      >
                        <option value="">Select Class</option>
                        {advisedClasses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    </div>

                    {/* TERM */}
                    <div className="rc-filter-field">
                      <span className="rc-filter-label">Term</span>
                      <select
                        className="form-input"
                        value={selectedTerm}
                        onChange={e => {
                          periodInitializedRef.current = true;
                          autoAlignedPeriodRef.current = true;
                          setSelectedTerm(e.target.value);
                        }}
                      >
                        <option value="Term 1">Term 1</option>
                        <option value="Term 2">Term 2</option>
                        <option value="Term 3">Term 3</option>
                      </select>
                    </div>

                    {/* YEAR */}
                    <div className="rc-filter-field">
                      <span className="rc-filter-label">Year</span>
                      <select
                        className="form-input"
                        value={academicYear}
                        onChange={e => {
                          periodInitializedRef.current = true;
                          autoAlignedPeriodRef.current = true;
                          setAcademicYear(e.target.value);
                        }}
                      >
                        {availableAcademicYears.map(yr => (
                          <option key={yr} value={yr}>{yr}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                {(!selectedClass || !academicYear || !selectedTerm) ? (
                  <div style={{ textAlign: 'center', padding: '3rem 2rem', background: 'var(--surface)', borderRadius: '16px', border: '1px solid var(--border)' }}>
                    <i className="fas fa-paper-plane" style={{ fontSize: '2.5rem', color: 'var(--text-muted)', marginBottom: '1rem' }} />
                    <h3 style={{ color: 'var(--primary)', margin: '0 0 0.5rem' }}>Select Class Parameters</h3>
                    <p style={{ color: 'var(--text-muted)', fontSize: '0.83rem', margin: 0 }}>
                      Please select a Class, Term, and Academic Year above to access the distribution logs and tools.
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Metrics Grid */}
                    {(() => {
                      const summariesInClass = reportSummaries?.filter(s =>
                        s.classId !== undefined && s.classId !== null && siblingClassIds.has(String(s.classId)) &&
                        yearsMatch(s.academicYear, academicYear) &&
                        termsMatch(s.term, selectedTerm)
                      ) || [];
                      const releasedCount = summariesInClass.filter(s => s.isReleased || s.is_released).length;
                      const draftCount = classLearners.length - releasedCount;
                      const parentViewedCount = summariesInClass.filter(s => (s.isReleased || s.is_released) && s.parentViewedAt).length;
                      const parentReadRate = releasedCount > 0 ? Math.round((parentViewedCount / releasedCount) * 100) : 0;

                      // Quality audit counts
                      let missingScoresCount = 0;
                      let missingTeacherRemarksCount = 0;
                      let missingHeadteacherRemarksCount = 0;

                      classLearners.forEach(l => {
                        const hasScore = learnerAverages[l.id] !== null && learnerAverages[l.id] !== undefined;
                        if (!hasScore) missingScoresCount++;

                        const summary = summariesInClass.find(s =>
                          scoreMatchesLearner(s, l, canonicalLearnerMap)
                        );
                        if (!summary || !summary.teacherRemark || summary.teacherRemark === '—' || summary.teacherRemark.trim() === '') {
                          missingTeacherRemarksCount++;
                        }
                        if (!summary || !summary.headteacherRemark || summary.headteacherRemark === '—' || summary.headteacherRemark.trim() === '') {
                          missingHeadteacherRemarksCount++;
                        }
                      });

                      const hasQualityWarning = missingScoresCount > 0 || missingTeacherRemarksCount > 0 || missingHeadteacherRemarksCount > 0;

                      return (
                        <>
                          <div className="rc-dist-metrics">
                            <div className="rc-dist-card">
                              <div className="rc-dist-card-icon" style={{ background: 'rgba(59, 130, 246, 0.08)', color: '#3b82f6' }}>
                                <i className="fas fa-users" />
                              </div>
                              <div className="rc-dist-card-details">
                                <h4>Class Enrollment</h4>
                                <p>{classLearners.length} Students</p>
                              </div>
                            </div>
                            <div className="rc-dist-card">
                              <div className="rc-dist-card-icon" style={{ background: '#ECFDF5', color: '#10B981' }}>
                                <i className="fas fa-check-circle" />
                              </div>
                              <div className="rc-dist-card-details">
                                <h4>Dispatched Portals</h4>
                                <p>{releasedCount} Dispatched</p>
                              </div>
                            </div>
                            <div className="rc-dist-card">
                              <div className="rc-dist-card-icon" style={{ background: 'rgba(245, 158, 11, 0.08)', color: '#f59e0b' }}>
                                <i className="fas fa-file-signature" />
                              </div>
                              <div className="rc-dist-card-details">
                                <h4>Drafts Remaining</h4>
                                <p>{draftCount} Pending</p>
                              </div>
                            </div>
                            <div className="rc-dist-card">
                              <div className="rc-dist-card-icon" style={{ background: 'rgba(139, 92, 246, 0.08)', color: '#8b5cf6' }}>
                                <i className="fas fa-eye" />
                              </div>
                              <div className="rc-dist-card-details">
                                <h4>Parent Open Rate</h4>
                                <p>{parentReadRate}% Opened</p>
                              </div>
                            </div>
                          </div>

                          {/* Quality audit warning banner */}
                          {hasQualityWarning && (
                            <div className="rc-quality-checklist">
                              <i className="fas fa-exclamation-triangle" />
                              <div>
                                <h4>Pre-dispatch Quality Audit Warning</h4>
                                <p>
                                  We detected some incomplete records:
                                  {missingScoresCount > 0 && <span> • <strong>{missingScoresCount} students</strong> have no scores recorded yet.</span>}
                                  {missingTeacherRemarksCount > 0 && <span> • <strong>{missingTeacherRemarksCount} reports</strong> have missing class advisor remarks.</span>}
                                  {missingHeadteacherRemarksCount > 0 && <span> • <strong>{missingHeadteacherRemarksCount} reports</strong> are missing headteacher endorsements.</span>}
                                </p>
                                <p style={{ marginTop: '4px', fontSize: '0.75rem', opacity: 0.9 }}>
                                  Review these records below or compile them in the Report Compiler tab before dispatching to parents portal.
                                </p>
                              </div>
                            </div>
                          )}

                          {/* Bulk Actions Panel */}
                          <div className="rc-dist-actions-panel">
                            <div className="rc-dist-actions-info">
                              <h3>Dispatch Control Panel</h3>
                              <p>Publish report cards for the entire class to parents portals instantly.</p>
                            </div>
                            <div className="rc-dist-btns">
                              <button
                                type="button"
                                className="btn-dispatch"
                                onClick={() => handleBulkDispatch(true)}
                                disabled={isDispatching}
                              >
                                {isDispatching ? <i className="fas fa-spinner fa-spin" /> : <i className="fas fa-share-square" />}
                                Dispatch All to Parent Portals
                              </button>
                              <button
                                type="button"
                                className="btn-revoke-dispatch"
                                onClick={() => handleBulkDispatch(false)}
                                disabled={isDispatching}
                              >
                                {isDispatching ? <i className="fas fa-spinner fa-spin" /> : <i className="fas fa-undo-alt" />}
                                Revoke Class Dispatch
                              </button>
                            </div>
                          </div>

                          {/* Student Audit List Table */}
                          <div className="rc-dist-table-card">
                            <div className="rc-dist-table-header">
                              <h3>Class Portal Audit Logs</h3>
                              <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-muted)' }}>
                                Academic Year: {academicYear} &bull; {selectedTerm}
                              </span>
                            </div>
                            <div className="rc-dist-table-wrap">
                              <table className="rc-dist-table">
                                <thead>
                                  <tr>
                                    <th>Student</th>
                                    <th>Grading Status</th>
                                    <th>Remarks Audit</th>
                                    <th>Headteacher Remark (Inline Edit)</th>
                                    <th>Portal Status</th>
                                    <th>Parent Activity</th>
                                    <th style={{ textAlign: 'right' }}>Actions</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {classLearners.map(l => {
                                    const summary = summariesInClass.find(s =>
                                      scoreMatchesLearner(s, l, canonicalLearnerMap)
                                    );
                                    const isReleased = summary && (summary.isReleased || summary.is_released);

                                    // Grading progress
                                    const studentScores = getLearnerScoresForTerm(l);
                                    const subjectsGraded = studentScores.length;
                                    const totalClassSubjects = classSubjectList.length;
                                    const isFullyGraded = totalClassSubjects > 0 && subjectsGraded >= totalClassSubjects;

                                    // Remarks status
                                    const hasTeacherRemark = summary && summary.teacherRemark && summary.teacherRemark !== '—' && summary.teacherRemark.trim() !== '';
                                    const hasHeadteacherRemark = summary && summary.headteacherRemark && summary.headteacherRemark !== '—' && summary.headteacherRemark.trim() !== '';

                                    return (
                                      <tr key={l.id}>
                                        <td>
                                          <div className="rc-student-cell">
                                            <LearnerPhoto
                                              photo={l.photo || l.photoUrl || null}
                                              thumbnail={l.photoThumb || l.photoThumbUrl || null}
                                              size="thumb"
                                              alt={l.fullName}
                                              gender={l.gender}
                                              className="rc-student-cell-photo"
                                            />
                                            <div>
                                              <div className="rc-student-name">{l.fullName}</div>
                                              <div className="rc-student-reg">{l.regNumber || 'No Reg No'}</div>
                                            </div>
                                          </div>
                                        </td>
                                        <td>
                                          <span style={{
                                            fontWeight: 700,
                                            color: isFullyGraded ? '#10B981' : '#EF4444'
                                          }}>
                                            {subjectsGraded}/{totalClassSubjects} Graded
                                          </span>
                                        </td>
                                        <td>
                                          <div style={{ display: 'flex', gap: '8px', fontSize: '0.85rem' }}>
                                            <span title="Advisor Remark" style={{ color: hasTeacherRemark ? '#10B981' : '#A1A1AA' }}>
                                              <i className={`fas ${hasTeacherRemark ? 'fa-user-tie' : 'fa-user-tie'}`} /> {hasTeacherRemark ? '✓' : '✗'}
                                            </span>
                                            <span title="Headteacher Remark" style={{ color: hasHeadteacherRemark ? '#8b5cf6' : '#94a3b8' }}>
                                              <i className={`fas ${hasHeadteacherRemark ? 'fa-user-graduate' : 'fa-user-graduate'}`} /> {hasHeadteacherRemark ? '✓' : '✗'}
                                            </span>
                                          </div>
                                        </td>
                                        <td>
                                          {editingRemarkId === l.id ? (
                                            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                              <textarea
                                                className="form-input"
                                                rows={1}
                                                style={{ fontSize: '0.78rem', padding: '4px 8px', resize: 'none', flex: 1, minWidth: '180px' }}
                                                value={inlineHeadteacherRemark}
                                                onChange={e => setInlineHeadteacherRemark(e.target.value)}
                                              />
                                              <button
                                                type="button"
                                                className="btn-save-remark-inline"
                                                onClick={() => handleSaveInlineHeadteacherRemark(l.id, summary)}
                                                disabled={isSavingRemark}
                                                title="Save Remark"
                                              >
                                                {isSavingRemark ? <i className="fas fa-spinner fa-spin" /> : <i className="fas fa-check" />}
                                              </button>
                                              <button
                                                type="button"
                                                className="btn-save-remark-inline"
                                                style={{ background: '#64748b' }}
                                                onClick={() => setEditingRemarkId(null)}
                                                title="Cancel"
                                              >
                                                <i className="fas fa-times" />
                                              </button>
                                            </div>
                                          ) : (
                                            <div
                                              style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px', color: hasHeadteacherRemark ? 'var(--text)' : 'var(--text-muted)' }}
                                              onClick={() => {
                                                setEditingRemarkId(l.id);
                                                setInlineHeadteacherRemark(summary?.headteacherRemark || '');
                                              }}
                                              title="Click to Edit Inline"
                                            >
                                              <span style={{ fontSize: '0.78rem', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block' }}>
                                                {summary?.headteacherRemark || 'No Headteacher Remark. Click to add.'}
                                              </span>
                                              <i className="fas fa-pen" style={{ fontSize: '0.65rem', color: 'var(--accent)' }} />
                                            </div>
                                          )}
                                        </td>
                                        <td>
                                          <span className={isReleased ? 'rc-badge-published' : 'rc-badge-draft'}>
                                            <i className={`fas ${isReleased ? 'fa-paper-plane' : 'fa-file'}`} />
                                            {isReleased ? 'Published' : 'Draft'}
                                          </span>
                                        </td>
                                        <td>
                                          {summary && summary.parentViewedAt ? (
                                            <span className="rc-viewed-badge" title={`Opened at ${new Date(summary.parentViewedAt).toLocaleString()}`}>
                                              <i className="fas fa-eye" />
                                              Viewed
                                            </span>
                                          ) : (
                                            <span className="rc-unread-badge">
                                              <i className="fas fa-eye-slash" />
                                              Unopened
                                            </span>
                                          )}
                                        </td>
                                        <td style={{ textAlign: 'right' }}>
                                          <div style={{ display: 'inline-flex', gap: '8px' }}>
                                            <button
                                              type="button"
                                              className="btn"
                                              style={{
                                                padding: '4px 8px', fontSize: '0.72rem', background: isReleased ? '#EF4444' : '#10B981', color: 'white', fontWeight: 'bold'
                                              }}
                                              onClick={async () => {
                                                setIsReleasing(true);
                                                try {
                                                  const resolvedLearnerId = l.supabaseId || l.id;
                                                  const isRel = !isReleased;

                                                  if (!summary) {
                                                    await db.reportSummaries.add({
                                                      schoolId: user.schoolId,
                                                      learnerId: resolvedLearnerId,
                                                      classId: Number(selectedClass),
                                                      academicYear,
                                                      term: selectedTerm,
                                                      attendancePresent: 0,
                                                      attendanceTotal: 0,
                                                      conduct: '—',
                                                      attitude: '—',
                                                      teacherRemark: '—',
                                                      headteacherRemark: '—',
                                                      isReleased: isRel,
                                                      classAverage: (learnerAverages[l.id] !== undefined && learnerAverages[l.id] !== null) ? Number(learnerAverages[l.id]) : null,
                                                      classRank: (learnerRankings[l.id] !== undefined && learnerRankings[l.id] !== null) ? Number(learnerRankings[l.id]) : null,
                                                      totalGraded: (gradedCount !== undefined && gradedCount !== null) ? Number(gradedCount) : 0,
                                                      synced: false
                                                    });
                                                  } else {
                                                    await db.reportSummaries.update(summary.id, {
                                                      isReleased: isRel,
                                                      synced: false
                                                    });
                                                  }

                                                  // Send direct parent notification if publishing
                                                  if (isRel) {
                                                    const parentPhone = l.guardianContact1 || l.guardianContact2;
                                                    if (parentPhone) {
                                                      const cleanPhoneVal = parentPhone.replace(/[\s\-\+\(\)]/g, '');
                                                      const now = new Date().toISOString();
                                                      await db.notifications.add({
                                                        schoolId: user.schoolId,
                                                        parentPhone: cleanPhoneVal,
                                                        title: "Academic Report Dispatched",
                                                        content: `The terminal report card for ${l.fullName} for ${selectedTerm} (${academicYear}) has been dispatched and is now available in your portal.`,
                                                        created_at: now,
                                                        isRead: false
                                                      });

                                                      if (navigator.onLine) {
                                                        try {
                                                          await supabase.from('report_notifications').insert({
                                                            school_id: user.schoolId,
                                                            parent_phone: cleanPhoneVal,
                                                            title: "Academic Report Dispatched",
                                                            content: `The terminal report card for ${l.fullName} for ${selectedTerm} (${academicYear}) has been dispatched and is now available in your portal.`,
                                                            created_at: now,
                                                            is_read: false
                                                          });
                                                        } catch (e) {
                                                          console.warn(e);
                                                        }
                                                      }
                                                    }
                                                  }

                                                  syncUnsyncedReportSummaries().catch(err => console.warn(err));
                                                  alert(`Report card successfully ${isRel ? 'dispatched' : 'revoked'}!`);
                                                } catch (err) {
                                                  alert(err.message);
                                                } finally {
                                                  setIsReleasing(false);
                                                }
                                              }}
                                            >
                                              {isReleased ? 'Revoke' : 'Dispatch'}
                                            </button>
                                            <button
                                              type="button"
                                              className="btn"
                                              style={{ padding: '4px 8px', fontSize: '0.72rem', background: 'var(--accent)', color: 'white' }}
                                              onClick={() => {
                                                setActiveLearnerId(l.id);
                                                setView('preview');
                                              }}
                                            >
                                              Preview
                                            </button>
                                            <button
                                              type="button"
                                              className="btn"
                                              style={{ padding: '4px 8px', fontSize: '0.72rem', background: '#0d9488', color: 'white', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                                              onClick={() => setModalLearner(l)}
                                              title="Write / Edit Full Report"
                                            >
                                              <i className="fas fa-pen-to-square" /> Edit
                                            </button>
                                          </div>
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        </>
                      );
                    })()}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {/* ══════════════════════════════════════════════ */}
        {/*  PREVIEW SCREEN                                */}
        {/* ══════════════════════════════════════════════ */}
        {!isLockCheckPending && !isReportCardsLocked && view === 'preview' && (
          <div className="rc-print-container">
            {/* Preview header */}
            <div className="rc-preview-header no-print">
              <button type="button" className="rc-back-btn" onClick={() => setView('config')}>
                <i className="fas fa-arrow-left" /> Back to Configuration
              </button>
              <div className="rc-action-row">
                {generateMode === 'all' && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem' }}
                    onClick={() => window.print()}
                  >
                    <i className="fas fa-print" /> Print All ({previewLearners.length})
                  </button>
                )}
                {generateMode === 'all' && (
                  <button
                    type="button"
                    className="btn"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem', background: '#0d9488', color: '#fff' }}
                    onClick={handleAutoGenerateAllRemarks}
                    disabled={isAutoGeneratingAll}
                    title="Auto-generate remarks for students who need them"
                  >
                    <i className={`fas ${isAutoGeneratingAll ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}`} />
                    {isAutoGeneratingAll ? 'Generating...' : 'Auto-Generate Class Remarks'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem', background: '#1e40af', color: '#fff' }}
                  onClick={() => setIsBroadsheetOpen(true)}
                >
                  <i className="fas fa-table" /> Class Broadsheet
                </button>
                {generateMode === 'all' && isAdmin && (
                  <button
                    type="button"
                    className="btn"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem', background: '#10B981', color: '#fff' }}
                    onClick={() => handleReleaseClassReports(true)}
                    disabled={isReleasing}
                  >
                    <i className="fas fa-paper-plane" /> Release Class Reports
                  </button>
                )}
                {generateMode === 'all' && isAdmin && (
                  <button
                    type="button"
                    className="btn"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem', background: '#dc2626' }}
                    onClick={() => handleReleaseClassReports(false)}
                    disabled={isReleasing}
                  >
                    <i className="fas fa-ban" /> Revoke Release
                  </button>
                )}
                {generateMode === 'individual' && activeLearner && (
                  <button
                    type="button"
                    className="btn"
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem', background: '#0d9488', color: '#fff' }}
                    onClick={() => setModalLearner(activeLearner)}
                  >
                    <i className="fas fa-pen-to-square" /> Write / Edit Report
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem', background: 'var(--accent)' }}
                  onClick={() => window.print()}
                >
                  <i className="fas fa-print" /> Print This Card
                </button>
                {generateMode === 'individual' && isAdmin && (
                  (() => {
                    const activeReleased = activeSummary && (activeSummary.isReleased || activeSummary.is_released);
                    return (
                      <button
                        type="button"
                        className="btn"
                        style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.8rem', background: activeReleased ? '#EF4444' : '#10B981', color: '#fff' }}
                        onClick={() => handleReleaseIndividualReport(!activeReleased)}
                        disabled={isReleasing}
                      >
                        {activeReleased ? (
                          <><i className="fas fa-ban" /> Revoke Release</>
                        ) : (
                          <><i className="fas fa-paper-plane" /> Release Report Card</>
                        )}
                      </button>
                    );
                  })()
                )}
              </div>
            </div>

            {/* Period / Split-Subject Alert Banner on Preview Screen (.no-print) */}
            {(otherScoredPeriodForClass || splitPeriodSubjectsInfo) && (
              <div className="no-print" style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '0.75rem',
                marginBottom: '1.25rem',
                padding: '0.85rem 1rem',
                borderRadius: '12px',
                background: otherScoredPeriodForClass ? '#fffbeb' : '#eff6ff',
                border: `1px solid ${otherScoredPeriodForClass ? '#fcd34d' : '#93c5fd'}`,
                color: otherScoredPeriodForClass ? '#92400e' : '#1e3a8a',
                fontSize: '0.82rem',
                fontWeight: 600
              }}>
                {otherScoredPeriodForClass ? (
                  <>
                    <span>
                      <i className="fas fa-info-circle" style={{ marginRight: '8px', color: '#d97706' }} />
                      No scores recorded in <strong>{selectedTerm} ({academicYear})</strong> for this class, but <strong>{otherScoredPeriodForClass.count}</strong> score(s) exist in <strong>{otherScoredPeriodForClass.term} ({otherScoredPeriodForClass.year})</strong>.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        periodInitializedRef.current = true;
                        autoAlignedPeriodRef.current = true;
                        setAcademicYear(otherScoredPeriodForClass.year);
                        setSelectedTerm(otherScoredPeriodForClass.term);
                      }}
                      style={{
                        padding: '0.45rem 0.9rem',
                        borderRadius: '8px',
                        border: 'none',
                        background: '#d97706',
                        color: 'white',
                        fontWeight: 700,
                        fontSize: '0.78rem',
                        cursor: 'pointer',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      Switch to {otherScoredPeriodForClass.term} ({otherScoredPeriodForClass.year})
                    </button>
                  </>
                ) : (
                  <>
                    <span>
                      <i className="fas fa-code-branch" style={{ marginRight: '8px', color: '#2563eb' }} />
                      Found <strong>{splitPeriodSubjectsInfo.count}</strong> score(s) for <strong>{splitPeriodSubjectsInfo.subjectNames.join(', ')}</strong> under <strong>{splitPeriodSubjectsInfo.term} ({splitPeriodSubjectsInfo.year})</strong> that are missing in <strong>{selectedTerm} ({academicYear})</strong>.
                    </span>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={handleCopySplitPeriodScores}
                        disabled={isAligningSplitScores}
                        style={{
                          padding: '0.45rem 0.9rem',
                          borderRadius: '8px',
                          border: 'none',
                          background: '#2563eb',
                          color: 'white',
                          fontWeight: 700,
                          fontSize: '0.78rem',
                          cursor: isAligningSplitScores ? 'wait' : 'pointer',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {isAligningSplitScores ? 'Aligning...' : `Align Missing Subjects into ${selectedTerm} (${academicYear})`}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* ── ALL LEARNERS: stack every card vertically ── */}
            {generateMode === 'all' && (
              <div className="rc-all-learners-container" style={{ display: 'flex', flexDirection: 'column', gap: '2.5rem' }}>
                {previewLearners.length === 0 && (
                  <p style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '2rem' }}>
                    No learners found in this class.
                  </p>
                )}
                {previewLearners.map((l, idx) => {
                  const lSummary = reportSummaries?.find(s =>
                    scoreMatchesLearner(s, l, canonicalLearnerMap) &&
                    yearsMatch(s.academicYear, academicYear) &&
                    termsMatch(s.term, selectedTerm)
                  );
                  const hasRemarks = lSummary && (
                    (lSummary.teacherRemark && lSummary.teacherRemark !== '—' && lSummary.teacherRemark.trim() !== '') ||
                    (lSummary.headteacherRemark && lSummary.headteacherRemark !== '—' && lSummary.headteacherRemark.trim() !== '')
                  );

                  return (
                    <div key={l.id} className="rc-learner-block">
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        marginBottom: '0.75rem',
                        flexWrap: 'wrap'
                      }} className="no-print">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span style={{
                            background: '#2563eb', color: 'white',
                            borderRadius: '50%', width: '24px', height: '24px',
                            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            fontSize: '0.72rem', fontWeight: 800, flexShrink: 0,
                          }}>{idx + 1}</span>
                          <span style={{ fontWeight: 700, fontSize: '0.88rem', color: 'var(--primary)' }}>
                            {l.fullName}
                          </span>
                          {hasRemarks ? (
                            <span style={{
                              fontSize: '0.68rem', padding: '2px 8px', borderRadius: '6px',
                              background: '#dcfce7', color: '#15803d', fontWeight: 700,
                              display: 'inline-flex', alignItems: 'center', gap: '4px'
                            }}>
                              <i className="fas fa-check-circle" /> Remarks Saved
                            </span>
                          ) : (
                            <span style={{
                              fontSize: '0.68rem', padding: '2px 8px', borderRadius: '6px',
                              background: '#fef3c7', color: '#b45309', fontWeight: 700,
                              display: 'inline-flex', alignItems: 'center', gap: '4px'
                            }}>
                              <i className="fas fa-exclamation-circle" /> Needs Remarks
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setModalLearner(l)}
                          style={{
                            background: '#0d9488',
                            color: '#ffffff',
                            fontWeight: 700,
                            fontSize: '0.76rem',
                            padding: '0.35rem 0.85rem',
                            borderRadius: '8px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            boxShadow: '0 2px 6px rgba(13, 148, 136, 0.2)'
                          }}
                        >
                          <i className="fas fa-pen-to-square" /> Write / Edit Report
                        </button>
                      </div>
                    <div className="rc-card-scroll-wrap">
                      <div className="rc-mobile-scroll-hint no-print">
                        <i className="fas fa-arrows-left-right" /> Swipe horizontally to view full report card &rarr;
                      </div>
                      <div className="rc-print-zone">
                        {renderCard(l)}
                      </div>
                    </div>
                  </div>
                );
              })}
              </div>
            )}

            {/* ── INDIVIDUAL: single card + editor ── */}
            {generateMode === 'individual' && (
              <>
                {activeLearner && (
                  <div className="rc-card-scroll-wrap">
                    <div className="rc-mobile-scroll-hint no-print">
                      <i className="fas fa-arrows-left-right" /> Swipe horizontally to view full report card &rarr;
                    </div>
                    <div className="rc-print-zone">
                      {renderCard(activeLearner)}
                    </div>
                  </div>
                )}

                {/* Editor (Advisors & Headteachers) */}
                {activeLearner && (
                  <div className="rc-editor no-print">
                    <div className="rc-editor-head">
                      <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 800, color: 'var(--primary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <i className="fas fa-pen" style={{ color: 'var(--accent)' }} />
                        Compile Remarks — {activeLearner.fullName}
                      </h3>
                      <button
                        type="button"
                        className="btn"
                        onClick={handleAutoRemark}
                        style={{ padding: '0.4rem 0.85rem', fontSize: '0.75rem', background: 'rgba(13,148,136,0.08)', color: 'var(--accent-dark)', border: '1px solid rgba(13,148,136,0.2)', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px' }}
                      >
                        <i className="fas fa-magic" /> Auto Remarks
                      </button>
                    </div>
                    <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column' }}>
                      <div className="rc-section-title">Attendance &amp; Conduct</div>
                      <div className="rc-form-grid">
                        {[
                          { key: 'attendancePresent', label: 'Days Present',    type: 'number', ph: 'e.g. 74' },
                          { key: 'attendanceTotal',   label: 'Total Term Days', type: 'number', ph: 'e.g. 80' },
                          { key: 'conduct',           label: 'Conduct',         type: 'text',   ph: 'e.g. Excellent' },
                          { key: 'attitude',          label: 'Attitude',        type: 'text',   ph: 'e.g. Hardworking' },
                        ].map(({ key, label, type, ph }) => (
                          <div className="rc-form-group" key={key}>
                            <label>{label}</label>
                            <input type={type} className="form-input" placeholder={ph} value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} />
                          </div>
                        ))}
                      </div>

                      <div className="rc-section-title">Advisory Remarks</div>
                      <div className="rc-form-group" style={{ marginBottom: '1rem' }}>
                        <label>Class Advisor's Remark</label>
                        <textarea className="form-input" rows={2} placeholder="Enter advisory feedback..." value={form.teacherRemark} onChange={e => setForm(f => ({ ...f, teacherRemark: e.target.value }))} style={{ resize: 'vertical', fontSize: '0.85rem' }} />
                      </div>
                      <div className="rc-form-group" style={{ marginBottom: '1rem' }}>
                        <label>Headteacher's Remark</label>
                        <textarea className="form-input" rows={2} placeholder="Enter headteacher remark..." value={form.headteacherRemark} onChange={e => setForm(f => ({ ...f, headteacherRemark: e.target.value }))} style={{ resize: 'vertical', fontSize: '0.85rem' }} />
                      </div>

                      <div className="rc-section-title">Term Information</div>
                      <div className="rc-form-grid">
                        {[
                          { key: 'vacationDate',   label: 'Vacation Date',     type: 'date', ph: '' },
                          { key: 'nextTermBegins', label: 'Next Term Resumes', type: 'date', ph: '' },
                          { key: 'nextTermBill',   label: 'Next Term Bill',    type: 'text', ph: 'e.g. GHC 450' },
                          { key: 'feesOwed',       label: 'Previous Arrears',  type: 'text', ph: 'e.g. GHC 150' },
                        ].map(({ key, label, type, ph }) => (
                          <div className="rc-form-group" key={key}>
                            <label>{label}</label>
                            <input type={type} className="form-input" placeholder={ph} value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} />
                          </div>
                        ))}
                      </div>

                      {selectedTerm === 'Term 3' && (() => {
                        const nextClassObj = getNextClassForPromotion(selectedClass, classes);
                        const currentClassObj = classes?.find(c => String(c.id) === String(selectedClass));
                        const isNextAlumni = nextClassObj === 'Alumni';

                        return (
                          <div className="rc-form-group" style={{ marginTop: '1rem' }}>
                            <label>Promotion Recommendation (Term 3)</label>
                            <select
                              className="form-input"
                              value={form.promotedTo}
                              onChange={e => setForm(f => ({ ...f, promotedTo: e.target.value }))}
                            >
                              <option value="">-- Select Recommendation --</option>
                              {nextClassObj && !isNextAlumni && (
                                <option value={nextClassObj.id}>
                                  Promoted to {nextClassObj.name}
                                </option>
                              )}
                              {nextClassObj && !isNextAlumni && (
                                <option value={`${nextClassObj.id}_probation`}>
                                  Promoted to {nextClassObj.name} (On Probation)
                                </option>
                              )}
                              {currentClassObj && (
                                <option value={currentClassObj.id}>
                                  Repeat {currentClassObj.name}
                                </option>
                              )}
                              <option value="Alumni">Graduate (Alumni)</option>
                            </select>
                          </div>
                        );
                      })()}

                      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
                        <button type="submit" className="btn" disabled={isSaving} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '0.7rem 1.75rem', fontWeight: 700, background: 'var(--accent)' }}>
                          {isSaving ? <><i className="fas fa-spinner fa-spin" /> Saving...</> : <><i className="fas fa-save" /> Save &amp; Sync</>}
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* ── PRINTABLE CLASS BROADSHEET MODAL ────────────────────────────────────── */}
      <ClassBroadsheetModal
        isOpen={isBroadsheetOpen}
        onClose={() => setIsBroadsheetOpen(false)}
        schoolInfo={schoolInfo}
        classes={advisedClasses && advisedClasses.length > 0 ? advisedClasses : (classes || [])}
        selectedClassId={selectedClass}
        selectedTerm={selectedTerm}
        selectedAcademicYear={academicYear}
        learners={learners || []}
        subjects={subjects || []}
        classSubjects={classSubjects || []}
        scores={scores || []}
        settings={effectiveSettings}
        gradingScale={gradingScale}
      />

      {/* ── WRITE / EDIT REPORT MODAL ────────────────────────────────────── */}
      <WriteReportModal
        isOpen={Boolean(modalLearner)}
        onClose={() => setModalLearner(null)}
        learner={modalLearner}
        summary={modalLearner ? reportSummaries?.find(s =>
          scoreMatchesLearner(s, modalLearner, canonicalLearnerMap) &&
          yearsMatch(s.academicYear, academicYear) &&
          termsMatch(s.term, selectedTerm)
        ) : null}
        classId={selectedClass}
        className={selectedClassInfo?.name}
        academicYear={academicYear}
        term={selectedTerm}
        average={modalLearner ? learnerAverages[modalLearner.id] : null}
        rank={modalLearner ? learnerRankings[modalLearner.id] : null}
        totalGraded={gradedCount}
        schoolInfo={schoolInfo}
        classes={classes || []}
        userSchoolId={schoolId}
        onSaveSuccess={(savedRecord) => {
          if (activeLearnerId === modalLearner?.id) {
            setForm({
              attendancePresent: savedRecord.attendancePresent ?? '',
              attendanceTotal: savedRecord.attendanceTotal ?? '',
              conduct: savedRecord.conduct || '',
              attitude: savedRecord.attitude || '',
              teacherRemark: savedRecord.teacherRemark || '',
              headteacherRemark: savedRecord.headteacherRemark || '',
              promotedTo: savedRecord.promotedTo || '',
              vacationDate: savedRecord.vacationDate || schoolInfo?.vacationDate || '',
              nextTermBegins: savedRecord.nextTermBegins || schoolInfo?.nextTermBegins || '',
              feesOwed: savedRecord.feesOwed || '',
              nextTermBill: savedRecord.nextTermBill || ''
            });
          }
        }}
        syncCallback={syncUnsyncedReportSummaries}
      />
    </Layout>
  );
};

export default Reports;
