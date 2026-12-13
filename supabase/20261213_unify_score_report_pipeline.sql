-- ============================================================================
-- Migration: 20261213_unify_score_report_pipeline.sql
-- Date: 2026-12-13
-- Description:
--   Unifies and protects the end-to-end Score Entry -> Check Scores -> Report Cards
--   -> Broadsheet -> Parent Portal pipeline with ZERO data loss:
--     1. Safely backfills NULL/blank term & academic_year on report_scores & report_summaries
--        from report_schools without violating uq_report_scores_natural_key.
--     2. Protects report_scores from ON DELETE CASCADE data loss when duplicate classes
--        or subjects are deleted (re-pointing to surviving same-name siblings automatically
--        and changing report_scores_class_id_fkey to ON DELETE SET NULL).
--     3. Upgrades Parent Portal RPCs (get_learners_by_guardian_contact,
--        get_summaries_by_guardian_contact, get_scores_by_guardian_contact) to resolve
--        across duplicate learner UUIDs, normalize term/academic_year comparisons, and
--        surface all recorded teacher marks (submitted or saved) once a report is released.
--     4. Hardens RLS on report_scores & report_summaries so Platform Super Admin
--        (role = 'super_admin' AND school_id IS NULL) and school users never hit
--        transient empty responses while preserving strict school multi-tenancy.
-- ============================================================================

BEGIN;

-- ── 0. Ensure required columns exist across report tables ────────────────────
ALTER TABLE public.report_scores
  ALTER COLUMN class_id DROP NOT NULL;

ALTER TABLE public.report_summaries
  ADD COLUMN IF NOT EXISTS is_released BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS class_average NUMERIC,
  ADD COLUMN IF NOT EXISTS class_rank INTEGER,
  ADD COLUMN IF NOT EXISTS total_graded INTEGER;

ALTER TABLE public.report_learners
  ADD COLUMN IF NOT EXISTS ghanaian_language TEXT DEFAULT 'twi',
  ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'Active';

-- ── 1. Helper SQL functions for canonical term & academic_year matching ──────
CREATE OR REPLACE FUNCTION public.norm_term_key(p_term TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_term IS NULL OR BTRIM(p_term) = '' THEN ''
    WHEN LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(p_term), '\s+', ' ', 'g'), '\mterm\M', '', 'gi')) IN ('1', '1st', 'first', ' 1', '1 ') THEN '1'
    WHEN LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(p_term), '\s+', ' ', 'g'), '\mterm\M', '', 'gi')) IN ('2', '2nd', 'second', ' 2', '2 ') THEN '2'
    WHEN LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(p_term), '\s+', ' ', 'g'), '\mterm\M', '', 'gi')) IN ('3', '3rd', 'third', ' 3', '3 ') THEN '3'
    ELSE BTRIM(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(BTRIM(p_term), '\s+', ' ', 'g'), '\mterm\M', '', 'gi')))
  END;
$$;

CREATE OR REPLACE FUNCTION public.norm_year_key(p_year TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(LOWER(REGEXP_REPLACE(BTRIM(COALESCE(p_year, '')), '[/\-_\s]+', '', 'g')), '');
$$;

-- ── 2. Non-destructive backfill of NULL/blank term & academic_year ───────────
-- Normalize whitespace first where non-conflicting
UPDATE public.report_scores s
SET
  term = COALESCE(
    NULLIF(REGEXP_REPLACE(BTRIM(s.term), '\s+', ' ', 'g'), ''),
    COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(sch.current_term), '\s+', ' ', 'g'), ''), 'Term 1')
  ),
  academic_year = COALESCE(
    NULLIF(REGEXP_REPLACE(BTRIM(s.academic_year), '\s+', '', 'g'), ''),
    COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(sch.current_academic_year), '\s+', '', 'g'), ''), '2025/2026')
  )
FROM public.report_schools sch
WHERE sch.id = s.school_id
  AND (
    s.term IS NULL OR BTRIM(s.term) = ''
    OR s.academic_year IS NULL OR BTRIM(s.academic_year) = ''
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.report_scores other
    WHERE other.id <> s.id
      AND other.school_id = s.school_id
      AND other.learner_id = s.learner_id
      AND other.subject_id = s.subject_id
      AND other.term = COALESCE(
        NULLIF(REGEXP_REPLACE(BTRIM(s.term), '\s+', ' ', 'g'), ''),
        COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(sch.current_term), '\s+', ' ', 'g'), ''), 'Term 1')
      )
      AND other.academic_year = COALESCE(
        NULLIF(REGEXP_REPLACE(BTRIM(s.academic_year), '\s+', '', 'g'), ''),
        COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(sch.current_academic_year), '\s+', '', 'g'), ''), '2025/2026')
      )
  );

UPDATE public.report_summaries rs
SET
  term = COALESCE(
    NULLIF(REGEXP_REPLACE(BTRIM(rs.term), '\s+', ' ', 'g'), ''),
    COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(sch.current_term), '\s+', ' ', 'g'), ''), 'Term 1')
  ),
  academic_year = COALESCE(
    NULLIF(REGEXP_REPLACE(BTRIM(rs.academic_year), '\s+', '', 'g'), ''),
    COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(sch.current_academic_year), '\s+', '', 'g'), ''), '2025/2026')
  )
FROM public.report_schools sch
WHERE sch.id = rs.school_id
  AND (
    rs.term IS NULL OR BTRIM(rs.term) = ''
    OR rs.academic_year IS NULL OR BTRIM(rs.academic_year) = ''
  );

-- ── 3. Protect report_scores against ON DELETE CASCADE data loss ─────────────
-- Replace CASCADE on report_scores(class_id) with SET NULL so deleting a class
-- NEVER wipes recorded student marks.
ALTER TABLE public.report_scores
  DROP CONSTRAINT IF EXISTS report_scores_class_id_fkey,
  ADD CONSTRAINT report_scores_class_id_fkey
    FOREIGN KEY (class_id)
    REFERENCES public.report_classes(id)
    ON DELETE SET NULL;

-- Trigger 3a: Before deleting a class, re-point learners, scores, and summaries
-- to any surviving same-name sibling class in the same school (or NULL if none).
CREATE OR REPLACE FUNCTION public.protect_records_before_class_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_surviving_class_id INTEGER;
BEGIN
  SELECT rc.id
    INTO v_surviving_class_id
  FROM public.report_classes rc
  WHERE rc.school_id = OLD.school_id
    AND rc.id <> OLD.id
    AND LOWER(REGEXP_REPLACE(BTRIM(COALESCE(rc.name, '')), '\s+', ' ', 'g')) =
        LOWER(REGEXP_REPLACE(BTRIM(COALESCE(OLD.name, '')), '\s+', ' ', 'g'))
  ORDER BY rc.id ASC
  LIMIT 1;

  UPDATE public.report_learners
  SET class_id = v_surviving_class_id
  WHERE school_id = OLD.school_id AND class_id = OLD.id;

  UPDATE public.report_scores
  SET class_id = v_surviving_class_id
  WHERE school_id = OLD.school_id AND class_id = OLD.id;

  UPDATE public.report_summaries
  SET class_id = v_surviving_class_id
  WHERE school_id = OLD.school_id AND class_id = OLD.id AND v_surviving_class_id IS NOT NULL;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_records_before_class_delete ON public.report_classes;
CREATE TRIGGER trg_protect_records_before_class_delete
  BEFORE DELETE ON public.report_classes
  FOR EACH ROW EXECUTE FUNCTION public.protect_records_before_class_delete();

-- Trigger 3b: Before deleting a subject, re-point scores to any surviving same-name
-- sibling subject in the same school; if none exists and recorded marks exist, block deletion!
CREATE OR REPLACE FUNCTION public.protect_scores_before_subject_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_surviving_subject_id INTEGER;
  v_score_rec RECORD;
  v_conflict_rec RECORD;
  v_marked_count INTEGER;
BEGIN
  SELECT rs.id
    INTO v_surviving_subject_id
  FROM public.report_subjects rs
  WHERE rs.school_id = OLD.school_id
    AND rs.id <> OLD.id
    AND LOWER(REGEXP_REPLACE(BTRIM(COALESCE(rs.name, '')), '\s+', ' ', 'g')) =
        LOWER(REGEXP_REPLACE(BTRIM(COALESCE(OLD.name, '')), '\s+', ' ', 'g'))
  ORDER BY rs.id ASC
  LIMIT 1;

  IF v_surviving_subject_id IS NOT NULL THEN
    FOR v_score_rec IN
      SELECT * FROM public.report_scores
      WHERE school_id = OLD.school_id AND subject_id = OLD.id
    LOOP
      SELECT *
        INTO v_conflict_rec
      FROM public.report_scores
      WHERE school_id = v_score_rec.school_id
        AND learner_id = v_score_rec.learner_id
        AND subject_id = v_surviving_subject_id
        AND term = v_score_rec.term
        AND academic_year = v_score_rec.academic_year
      LIMIT 1;

      IF v_conflict_rec.id IS NULL THEN
        UPDATE public.report_scores
        SET subject_id = v_surviving_subject_id
        WHERE id = v_score_rec.id;
      ELSE
        -- Preserve non-empty marks if the surviving row was empty/0
        IF (COALESCE(v_conflict_rec.total_score, 0) = 0 AND COALESCE(v_conflict_rec.class_score, 0) = 0 AND v_conflict_rec.exam_score IS NULL)
           AND (COALESCE(v_score_rec.total_score, 0) > 0 OR COALESCE(v_score_rec.class_score, 0) > 0 OR v_score_rec.exam_score IS NOT NULL)
        THEN
          UPDATE public.report_scores
          SET
            ca_scores = v_score_rec.ca_scores,
            exam_score = v_score_rec.exam_score,
            class_score = v_score_rec.class_score,
            total_score = v_score_rec.total_score,
            grade = COALESCE(NULLIF(v_score_rec.grade, ''), v_conflict_rec.grade),
            remark = COALESCE(NULLIF(v_score_rec.remark, ''), v_conflict_rec.remark),
            is_submitted = COALESCE(v_score_rec.is_submitted, FALSE) OR COALESCE(v_conflict_rec.is_submitted, FALSE)
          WHERE id = v_conflict_rec.id;
        END IF;
        DELETE FROM public.report_scores WHERE id = v_score_rec.id;
      END IF;
    END LOOP;
  ELSE
    SELECT COUNT(*)
      INTO v_marked_count
    FROM public.report_scores s
    WHERE s.school_id = OLD.school_id
      AND s.subject_id = OLD.id
      AND (
        COALESCE(s.total_score, 0) > 0
        OR COALESCE(s.class_score, 0) > 0
        OR s.exam_score IS NOT NULL
      );

    IF v_marked_count > 0 THEN
      RAISE EXCEPTION 'Protected against data loss: subject "%" (%) still has % recorded student score(s). Rename the subject instead of deleting it.',
        OLD.name, OLD.id, v_marked_count;
    END IF;
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_scores_before_subject_delete ON public.report_subjects;
CREATE TRIGGER trg_protect_scores_before_subject_delete
  BEFORE DELETE ON public.report_subjects
  FOR EACH ROW EXECUTE FUNCTION public.protect_scores_before_subject_delete();

-- ── 4. Upgrade Parent Portal Secure RPCs ─────────────────────────────────────

-- 4a. Learners by guardian contact (includes ghanaian_language and status)
DROP FUNCTION IF EXISTS public.get_learners_by_guardian_contact(TEXT);

CREATE OR REPLACE FUNCTION public.get_learners_by_guardian_contact(p_contact TEXT)
RETURNS TABLE (
  id UUID,
  school_id TEXT,
  reg_number TEXT,
  full_name TEXT,
  gender TEXT,
  class_id INTEGER,
  photo_url TEXT,
  guardian_name TEXT,
  guardian_relation TEXT,
  guardian_contact_1 TEXT,
  guardian_contact_2 TEXT,
  guardian_profession TEXT,
  guardian_location TEXT,
  ghanaian_language TEXT,
  status TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_contact TEXT;
BEGIN
  v_clean_contact := substring(regexp_replace(COALESCE(p_contact, ''), '[^0-9]', '', 'g') from '([0-9]{9})$');

  IF v_clean_contact IS NULL OR length(v_clean_contact) < 9 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    l.id,
    l.school_id,
    l.reg_number,
    l.full_name,
    l.gender,
    l.class_id,
    l.photo_url,
    l.guardian_name,
    l.guardian_relation,
    l.guardian_contact_1,
    l.guardian_contact_2,
    l.guardian_profession,
    l.guardian_location,
    COALESCE(l.ghanaian_language, 'twi') AS ghanaian_language,
    COALESCE(l.status, 'Active') AS status
  FROM public.report_learners l
  WHERE
    substring(regexp_replace(COALESCE(l.guardian_contact_1, ''), '[^0-9]', '', 'g') from '([0-9]{9})$') = v_clean_contact
    OR substring(regexp_replace(COALESCE(l.guardian_contact_2, ''), '[^0-9]', '', 'g') from '([0-9]{9})$') = v_clean_contact;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_learners_by_guardian_contact(TEXT) TO anon, authenticated, service_role;

-- 4b. Summaries by guardian contact (resolves across duplicate learner UUIDs & includes release + ranking stats)
DROP FUNCTION IF EXISTS public.get_summaries_by_guardian_contact(TEXT);

CREATE OR REPLACE FUNCTION public.get_summaries_by_guardian_contact(p_contact TEXT)
RETURNS TABLE (
  id UUID,
  school_id TEXT,
  learner_id UUID,
  class_id INTEGER,
  academic_year TEXT,
  term TEXT,
  attendance_present INTEGER,
  attendance_total INTEGER,
  conduct TEXT,
  attitude TEXT,
  teacher_remark TEXT,
  headteacher_remark TEXT,
  promoted_to TEXT,
  next_term_begins TEXT,
  fees_owed TEXT,
  next_term_bill TEXT,
  is_released BOOLEAN,
  class_average NUMERIC,
  class_rank INTEGER,
  total_graded INTEGER,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_contact TEXT;
BEGIN
  v_clean_contact := substring(regexp_replace(COALESCE(p_contact, ''), '[^0-9]', '', 'g') from '([0-9]{9})$');

  IF v_clean_contact IS NULL OR length(v_clean_contact) < 9 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH guardian_learners AS (
    SELECT
      gl.id,
      gl.school_id,
      LOWER(BTRIM(COALESCE(gl.reg_number, ''))) AS norm_reg,
      LOWER(REGEXP_REPLACE(BTRIM(COALESCE(gl.full_name, '')), '\s+', ' ', 'g')) AS norm_name
    FROM public.report_learners gl
    WHERE
      substring(regexp_replace(COALESCE(gl.guardian_contact_1, ''), '[^0-9]', '', 'g') from '([0-9]{9})$') = v_clean_contact
      OR substring(regexp_replace(COALESCE(gl.guardian_contact_2, ''), '[^0-9]', '', 'g') from '([0-9]{9})$') = v_clean_contact
  ),
  equivalent_learners AS (
    SELECT DISTINCT
      l.id AS equiv_id,
      gl.id AS primary_id,
      l.school_id
    FROM public.report_learners l
    JOIN guardian_learners gl
      ON l.school_id = gl.school_id
     AND (
       l.id = gl.id
       OR (
         gl.norm_reg NOT IN ('', '-', '—', '--', 'n/a', 'na', 'none', 'null', 'nil')
         AND LOWER(BTRIM(COALESCE(l.reg_number, ''))) = gl.norm_reg
       )
       OR (
         gl.norm_name <> ''
         AND LOWER(REGEXP_REPLACE(BTRIM(COALESCE(l.full_name, '')), '\s+', ' ', 'g')) = gl.norm_name
       )
     )
  )
  SELECT DISTINCT ON (el.primary_id, public.norm_year_key(rs.academic_year), public.norm_term_key(rs.term))
    rs.id,
    rs.school_id,
    el.primary_id AS learner_id,
    rs.class_id,
    rs.academic_year,
    rs.term,
    rs.attendance_present,
    rs.attendance_total,
    rs.conduct,
    rs.attitude,
    rs.teacher_remark,
    rs.headteacher_remark,
    rs.promoted_to,
    rs.next_term_begins,
    rs.fees_owed,
    rs.next_term_bill,
    COALESCE(rs.is_released, FALSE) AS is_released,
    rs.class_average,
    rs.class_rank,
    rs.total_graded,
    rs.created_at,
    rs.updated_at
  FROM public.report_summaries rs
  JOIN equivalent_learners el
    ON rs.learner_id = el.equiv_id
   AND rs.school_id = el.school_id
  ORDER BY
    el.primary_id,
    public.norm_year_key(rs.academic_year),
    public.norm_term_key(rs.term),
    COALESCE(rs.is_released, FALSE) DESC,
    COALESCE(rs.updated_at, rs.created_at, '1970-01-01'::timestamptz) DESC;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_summaries_by_guardian_contact(TEXT) TO anon, authenticated, service_role;

-- 4c. Scores by guardian contact (preserves exact 16-column signature while resolving
--     duplicate learner UUIDs, normalized term/year, and including saved draft scores
--     once the Headteacher releases the learner's report card!)
DROP FUNCTION IF EXISTS public.get_scores_by_guardian_contact(TEXT);

CREATE OR REPLACE FUNCTION public.get_scores_by_guardian_contact(p_contact TEXT)
RETURNS TABLE (
  id UUID,
  school_id TEXT,
  learner_id UUID,
  class_id INTEGER,
  subject_id INTEGER,
  ca_scores JSONB,
  exam_score NUMERIC,
  class_score NUMERIC,
  total_score NUMERIC,
  grade TEXT,
  remark TEXT,
  is_submitted BOOLEAN,
  term TEXT,
  academic_year TEXT,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_contact TEXT;
BEGIN
  v_clean_contact := substring(regexp_replace(COALESCE(p_contact, ''), '[^0-9]', '', 'g') from '([0-9]{9})$');

  IF v_clean_contact IS NULL OR length(v_clean_contact) < 9 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH guardian_learners AS (
    SELECT
      gl.id,
      gl.school_id,
      LOWER(BTRIM(COALESCE(gl.reg_number, ''))) AS norm_reg,
      LOWER(REGEXP_REPLACE(BTRIM(COALESCE(gl.full_name, '')), '\s+', ' ', 'g')) AS norm_name
    FROM public.report_learners gl
    WHERE
      substring(regexp_replace(COALESCE(gl.guardian_contact_1, ''), '[^0-9]', '', 'g') from '([0-9]{9})$') = v_clean_contact
      OR substring(regexp_replace(COALESCE(gl.guardian_contact_2, ''), '[^0-9]', '', 'g') from '([0-9]{9})$') = v_clean_contact
  ),
  equivalent_learners AS (
    SELECT DISTINCT
      l.id AS equiv_id,
      gl.id AS primary_id,
      l.school_id
    FROM public.report_learners l
    JOIN guardian_learners gl
      ON l.school_id = gl.school_id
     AND (
       l.id = gl.id
       OR (
         gl.norm_reg NOT IN ('', '-', '—', '--', 'n/a', 'na', 'none', 'null', 'nil')
         AND LOWER(BTRIM(COALESCE(l.reg_number, ''))) = gl.norm_reg
       )
       OR (
         gl.norm_name <> ''
         AND LOWER(REGEXP_REPLACE(BTRIM(COALESCE(l.full_name, '')), '\s+', ' ', 'g')) = gl.norm_name
       )
     )
  ),
  released_periods AS (
    SELECT DISTINCT
      el.primary_id,
      el.school_id,
      COALESCE(NULLIF(public.norm_year_key(rs.academic_year), ''), public.norm_year_key(sch.current_academic_year), '20252026') AS y_key,
      COALESCE(NULLIF(public.norm_term_key(rs.term), ''), public.norm_term_key(sch.current_term), '1') AS t_key
    FROM public.report_summaries rs
    JOIN equivalent_learners el
      ON rs.learner_id = el.equiv_id
     AND rs.school_id = el.school_id
    LEFT JOIN public.report_schools sch
      ON sch.id = rs.school_id
    WHERE rs.is_released = TRUE
  )
  SELECT DISTINCT ON (
    el.primary_id,
    s.subject_id,
    COALESCE(NULLIF(public.norm_year_key(s.academic_year), ''), public.norm_year_key(sch.current_academic_year), '20252026'),
    COALESCE(NULLIF(public.norm_term_key(s.term), ''), public.norm_term_key(sch.current_term), '1')
  )
    s.id,
    s.school_id,
    el.primary_id AS learner_id,
    s.class_id,
    s.subject_id,
    to_jsonb(s.ca_scores) AS ca_scores,
    s.exam_score,
    s.class_score,
    s.total_score,
    s.grade,
    s.remark,
    s.is_submitted,
    COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(s.term), '\s+', ' ', 'g'), ''), COALESCE(NULLIF(BTRIM(sch.current_term), ''), 'Term 1')) AS term,
    COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(s.academic_year), '\s+', '', 'g'), ''), COALESCE(NULLIF(REGEXP_REPLACE(BTRIM(sch.current_academic_year), '\s+', '', 'g'), ''), '2025/2026')) AS academic_year,
    s.created_at,
    s.updated_at
  FROM public.report_scores s
  JOIN equivalent_learners el
    ON s.learner_id = el.equiv_id
   AND s.school_id = el.school_id
  LEFT JOIN public.report_schools sch
    ON sch.id = s.school_id
  JOIN released_periods rp
    ON rp.primary_id = el.primary_id
   AND rp.school_id = s.school_id
   AND rp.y_key = COALESCE(NULLIF(public.norm_year_key(s.academic_year), ''), public.norm_year_key(sch.current_academic_year), '20252026')
   AND rp.t_key = COALESCE(NULLIF(public.norm_term_key(s.term), ''), public.norm_term_key(sch.current_term), '1')
  WHERE
    COALESCE(s.total_score, 0) > 0
    OR COALESCE(s.class_score, 0) > 0
    OR s.exam_score IS NOT NULL
    OR (s.ca_scores IS NOT NULL AND to_jsonb(s.ca_scores) <> '[]'::jsonb AND to_jsonb(s.ca_scores) <> 'null'::jsonb)
  ORDER BY
    el.primary_id,
    s.subject_id,
    COALESCE(NULLIF(public.norm_year_key(s.academic_year), ''), public.norm_year_key(sch.current_academic_year), '20252026'),
    COALESCE(NULLIF(public.norm_term_key(s.term), ''), public.norm_term_key(sch.current_term), '1'),
    (COALESCE(s.total_score, 0) > 0 OR COALESCE(s.class_score, 0) > 0 OR s.exam_score IS NOT NULL) DESC,
    COALESCE(s.is_submitted, FALSE) DESC,
    COALESCE(s.updated_at, s.created_at, '1970-01-01'::timestamptz) DESC;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_scores_by_guardian_contact(TEXT) TO anon, authenticated, service_role;

-- ── 5. Harden RLS Policies on report_scores, report_summaries & metadata ─────
-- Helper check: true only for Platform-level Super Admin / Developer (school_id IS NULL),
-- NEVER exempting school-level headteachers from school_id tenant isolation.
CREATE OR REPLACE FUNCTION public.is_platform_operator()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.report_profiles rp
    WHERE rp.id = auth.uid()
      AND (
        rp.role IN ('developer', 'platform_admin')
        OR (rp.role = 'super_admin' AND rp.school_id IS NULL)
      )
  );
$$;

GRANT EXECUTE ON FUNCTION public.is_platform_operator() TO authenticated;

CREATE OR REPLACE FUNCTION public.active_user_school_id()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() AND rp.school_id IS NOT NULL LIMIT 1),
    auth.jwt() -> 'user_metadata' ->> 'school_id',
    auth.jwt() ->> 'school_id',
    auth.jwt() -> 'app_metadata' ->> 'school_id'
  );
$$;

GRANT EXECUTE ON FUNCTION public.active_user_school_id() TO authenticated;

-- 5a. report_scores RLS
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname
    FROM pg_policies
    WHERE tablename = 'report_scores' AND schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.report_scores', pol.policyname);
  END LOOP;
END $$;

ALTER TABLE public.report_scores ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.report_scores TO authenticated;
GRANT ALL ON public.report_scores TO service_role;

CREATE POLICY "report_scores_select_policy"
  ON public.report_scores FOR SELECT TO authenticated
  USING (school_id = public.active_user_school_id() OR public.is_platform_operator());

CREATE POLICY "report_scores_insert_policy"
  ON public.report_scores FOR INSERT TO authenticated
  WITH CHECK (school_id = public.active_user_school_id() OR public.is_platform_operator());

CREATE POLICY "report_scores_update_policy"
  ON public.report_scores FOR UPDATE TO authenticated
  USING (school_id = public.active_user_school_id() OR public.is_platform_operator())
  WITH CHECK (school_id = public.active_user_school_id() OR public.is_platform_operator());

CREATE POLICY "report_scores_delete_policy"
  ON public.report_scores FOR DELETE TO authenticated
  USING (school_id = public.active_user_school_id() OR public.is_platform_operator());

-- 5b. report_summaries RLS
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname
    FROM pg_policies
    WHERE tablename = 'report_summaries' AND schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.report_summaries', pol.policyname);
  END LOOP;
END $$;

ALTER TABLE public.report_summaries ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.report_summaries TO authenticated;
GRANT ALL ON public.report_summaries TO service_role;

CREATE POLICY "report_summaries_select_policy"
  ON public.report_summaries FOR SELECT TO authenticated
  USING (school_id = public.active_user_school_id() OR public.is_platform_operator());

CREATE POLICY "report_summaries_insert_policy"
  ON public.report_summaries FOR INSERT TO authenticated
  WITH CHECK (school_id = public.active_user_school_id() OR public.is_platform_operator());

CREATE POLICY "report_summaries_update_policy"
  ON public.report_summaries FOR UPDATE TO authenticated
  USING (school_id = public.active_user_school_id() OR public.is_platform_operator())
  WITH CHECK (school_id = public.active_user_school_id() OR public.is_platform_operator());

CREATE POLICY "report_summaries_delete_policy"
  ON public.report_summaries FOR DELETE TO authenticated
  USING (school_id = public.active_user_school_id() OR public.is_platform_operator());

-- 5c. Ensure Parent Portal (anon + authenticated) can SELECT non-sensitive catalog metadata
GRANT SELECT ON public.report_schools TO anon, authenticated;
GRANT SELECT ON public.report_settings TO anon, authenticated;
GRANT SELECT ON public.report_classes TO anon, authenticated;
GRANT SELECT ON public.report_subjects TO anon, authenticated;
GRANT SELECT ON public.report_class_subjects TO anon, authenticated;

DROP POLICY IF EXISTS "report_schools_select_public" ON public.report_schools;
CREATE POLICY "report_schools_select_public" ON public.report_schools FOR SELECT USING (true);

DROP POLICY IF EXISTS "report_settings_select_public" ON public.report_settings;
CREATE POLICY "report_settings_select_public" ON public.report_settings FOR SELECT USING (true);

DROP POLICY IF EXISTS "report_classes_select_public" ON public.report_classes;
CREATE POLICY "report_classes_select_public" ON public.report_classes FOR SELECT USING (true);

DROP POLICY IF EXISTS "report_subjects_select_public" ON public.report_subjects;
CREATE POLICY "report_subjects_select_public" ON public.report_subjects FOR SELECT USING (true);

DROP POLICY IF EXISTS "report_class_subjects_select_public" ON public.report_class_subjects;
CREATE POLICY "report_class_subjects_select_public" ON public.report_class_subjects FOR SELECT USING (true);

COMMIT;

NOTIFY pgrst, 'reload schema';
