-- ============================================================================
-- Migration: 20261211_harden_report_scores.sql
-- Date: 2026-12-11
-- Description:
--   1. Normalizes whitespace in term and academic_year on report_scores & report_summaries
--   2. Archives and deduplicates existing report_scores rows by natural key
--   3. Adds audit columns & lightweight audit table + trigger on report_scores
--   4. Adds non-partial UNIQUE constraint on (school_id, learner_id, subject_id, term, academic_year)
--      so PostgREST ON CONFLICT upserts are atomic and never require destructive class-wide deletes
--   5. Hardens RLS on report_scores and report_summaries (eliminating COALESCE(..., school_id) bug
--      and ensuring teachers + headteachers have reliable school-scoped CRUD)
-- ============================================================================

BEGIN;

-- 1. Ensure optional audit columns exist on report_scores (backwards-compatible)
ALTER TABLE public.report_scores
  ADD COLUMN IF NOT EXISTS class_score NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS academic_year TEXT,
  ADD COLUMN IF NOT EXISTS updated_by UUID,
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS submitted_by UUID,
  ADD COLUMN IF NOT EXISTS client_updated_at TIMESTAMPTZ;

-- 2. Create audit log table BEFORE deduplicating so even deduplication is preserved
CREATE TABLE IF NOT EXISTS public.report_scores_audit (
  audit_id      BIGSERIAL PRIMARY KEY,
  score_id      UUID,
  school_id     TEXT,
  learner_id    UUID,
  class_id      INTEGER,
  subject_id    INTEGER,
  term          TEXT,
  academic_year TEXT,
  old_ca_scores JSONB,
  new_ca_scores JSONB,
  old_exam      NUMERIC(5,2),
  new_exam      NUMERIC(5,2),
  old_total     NUMERIC(5,2),
  new_total     NUMERIC(5,2),
  was_submitted BOOLEAN,
  is_submitted  BOOLEAN,
  action        TEXT NOT NULL,
  changed_by    UUID,
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_report_scores_audit_school_learner
  ON public.report_scores_audit (school_id, learner_id, changed_at DESC);

ALTER TABLE public.report_scores_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "report_scores_audit_select_policy" ON public.report_scores_audit;
CREATE POLICY "report_scores_audit_select_policy"
  ON public.report_scores_audit
  FOR SELECT
  TO authenticated
  USING (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
    OR EXISTS (
      SELECT 1 FROM public.report_profiles rp
      WHERE rp.id = auth.uid() AND rp.role IN ('developer', 'platform_admin')
    )
  );

-- 3. Normalize whitespace on existing term and academic_year strings
UPDATE public.report_scores
SET
  term = REGEXP_REPLACE(BTRIM(term), '\s+', ' ', 'g'),
  academic_year = REGEXP_REPLACE(BTRIM(academic_year), '\s+', '', 'g')
WHERE
  (term IS NOT NULL AND term <> REGEXP_REPLACE(BTRIM(term), '\s+', ' ', 'g'))
  OR (academic_year IS NOT NULL AND academic_year <> REGEXP_REPLACE(BTRIM(academic_year), '\s+', '', 'g'));

UPDATE public.report_summaries
SET
  term = REGEXP_REPLACE(BTRIM(term), '\s+', ' ', 'g'),
  academic_year = REGEXP_REPLACE(BTRIM(academic_year), '\s+', '', 'g')
WHERE
  (term IS NOT NULL AND term <> REGEXP_REPLACE(BTRIM(term), '\s+', ' ', 'g'))
  OR (academic_year IS NOT NULL AND academic_year <> REGEXP_REPLACE(BTRIM(academic_year), '\s+', '', 'g'));

-- 4. Archive & remove duplicate report_scores rows keeping the most authoritative row
--    Priority: non-zero scores FIRST (never let an empty 0 duplicate beat real marks),
--    then is_submitted = TRUE, then newest updated_at, then highest total_score
WITH ranked AS (
  SELECT
    id,
    school_id,
    learner_id,
    class_id,
    subject_id,
    term,
    academic_year,
    ca_scores,
    exam_score,
    total_score,
    is_submitted,
    ROW_NUMBER() OVER (
      PARTITION BY school_id, learner_id, subject_id, term, academic_year
      ORDER BY
        (COALESCE(total_score, 0) > 0 OR COALESCE(class_score, 0) > 0) DESC,
        COALESCE(is_submitted, FALSE) DESC,
        COALESCE(updated_at, created_at, '1970-01-01'::timestamptz) DESC,
        COALESCE(total_score, -1) DESC,
        id DESC
    ) AS rn
  FROM public.report_scores
  WHERE learner_id IS NOT NULL
    AND subject_id IS NOT NULL
    AND term IS NOT NULL
    AND academic_year IS NOT NULL
),
dups AS (
  SELECT * FROM ranked WHERE rn > 1
),
archived AS (
  INSERT INTO public.report_scores_audit (
    score_id, school_id, learner_id, class_id, subject_id, term, academic_year,
    old_ca_scores, old_exam, old_total, was_submitted, action, changed_at
  )
  SELECT
    id, school_id, learner_id, class_id, subject_id, term, academic_year,
    ca_scores, exam_score, total_score, is_submitted, 'DEDUPLICATE_ARCHIVE', NOW()
  FROM dups
  RETURNING score_id
)
DELETE FROM public.report_scores
WHERE id IN (SELECT id FROM dups);

-- 5. Add non-partial UNIQUE constraint on natural key for atomic PostgREST ON CONFLICT upserts
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'uq_report_scores_natural_key'
      AND conrelid = 'public.report_scores'::regclass
  ) THEN
    ALTER TABLE public.report_scores
      ADD CONSTRAINT uq_report_scores_natural_key
      UNIQUE (school_id, learner_id, subject_id, term, academic_year);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_report_scores_school_year_term_class
  ON public.report_scores (school_id, academic_year, term, class_id);

-- 6. Attach lightweight audit trigger to report_scores
CREATE OR REPLACE FUNCTION public.audit_report_scores_changes()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.report_scores_audit (
      score_id, school_id, learner_id, class_id, subject_id, term, academic_year,
      old_ca_scores, old_exam, old_total, was_submitted, action, changed_by
    ) VALUES (
      OLD.id, OLD.school_id, OLD.learner_id, OLD.class_id, OLD.subject_id, OLD.term, OLD.academic_year,
      OLD.ca_scores, OLD.exam_score, OLD.total_score, OLD.is_submitted, 'DELETE', auth.uid()
    );
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.total_score IS DISTINCT FROM NEW.total_score
       OR OLD.exam_score IS DISTINCT FROM NEW.exam_score
       OR OLD.ca_scores IS DISTINCT FROM NEW.ca_scores
       OR OLD.is_submitted IS DISTINCT FROM NEW.is_submitted
    THEN
      INSERT INTO public.report_scores_audit (
        score_id, school_id, learner_id, class_id, subject_id, term, academic_year,
        old_ca_scores, new_ca_scores, old_exam, new_exam, old_total, new_total,
        was_submitted, is_submitted, action, changed_by
      ) VALUES (
        NEW.id, NEW.school_id, NEW.learner_id, NEW.class_id, NEW.subject_id, NEW.term, NEW.academic_year,
        OLD.ca_scores, NEW.ca_scores, OLD.exam_score, NEW.exam_score, OLD.total_score, NEW.total_score,
        OLD.is_submitted, NEW.is_submitted, 'UPDATE', auth.uid()
      );
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'INSERT' THEN
    INSERT INTO public.report_scores_audit (
      score_id, school_id, learner_id, class_id, subject_id, term, academic_year,
      new_ca_scores, new_exam, new_total, is_submitted, action, changed_by
    ) VALUES (
      NEW.id, NEW.school_id, NEW.learner_id, NEW.class_id, NEW.subject_id, NEW.term, NEW.academic_year,
      NEW.ca_scores, NEW.exam_score, NEW.total_score, NEW.is_submitted, 'INSERT', auth.uid()
    );
    RETURN NEW;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_report_scores ON public.report_scores;
CREATE TRIGGER trg_audit_report_scores
  AFTER INSERT OR UPDATE OR DELETE ON public.report_scores
  FOR EACH ROW EXECUTE FUNCTION public.audit_report_scores_changes();

-- 7. Harden RLS policies on report_scores (remove trailing school_id fallback bug)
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
  ON public.report_scores
  FOR SELECT
  TO authenticated
  USING (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
    OR EXISTS (
      SELECT 1 FROM public.report_profiles rp
      WHERE rp.id = auth.uid() AND rp.role IN ('developer', 'platform_admin')
    )
  );

CREATE POLICY "report_scores_insert_policy"
  ON public.report_scores
  FOR INSERT
  TO authenticated
  WITH CHECK (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
    OR EXISTS (
      SELECT 1 FROM public.report_profiles rp
      WHERE rp.id = auth.uid() AND rp.role IN ('developer', 'platform_admin')
    )
  );

CREATE POLICY "report_scores_update_policy"
  ON public.report_scores
  FOR UPDATE
  TO authenticated
  USING (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
    OR EXISTS (
      SELECT 1 FROM public.report_profiles rp
      WHERE rp.id = auth.uid() AND rp.role IN ('developer', 'platform_admin')
    )
  )
  WITH CHECK (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
    OR EXISTS (
      SELECT 1 FROM public.report_profiles rp
      WHERE rp.id = auth.uid() AND rp.role IN ('developer', 'platform_admin')
    )
  );

CREATE POLICY "report_scores_delete_policy"
  ON public.report_scores
  FOR DELETE
  TO authenticated
  USING (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
    OR EXISTS (
      SELECT 1 FROM public.report_profiles rp
      WHERE rp.id = auth.uid() AND rp.role IN ('developer', 'platform_admin')
    )
  );

-- 8. Ensure report_summaries RLS does not block teachers from reading/writing school summaries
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
  ON public.report_summaries
  FOR SELECT
  TO authenticated
  USING (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
    OR EXISTS (
      SELECT 1 FROM public.report_profiles rp
      WHERE rp.id = auth.uid() AND rp.role IN ('developer', 'platform_admin')
    )
  );

CREATE POLICY "report_summaries_insert_policy"
  ON public.report_summaries
  FOR INSERT
  TO authenticated
  WITH CHECK (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
  );

CREATE POLICY "report_summaries_update_policy"
  ON public.report_summaries
  FOR UPDATE
  TO authenticated
  USING (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
  )
  WITH CHECK (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
  );

CREATE POLICY "report_summaries_delete_policy"
  ON public.report_summaries
  FOR DELETE
  TO authenticated
  USING (
    school_id = COALESCE(
      (SELECT rp.school_id FROM public.report_profiles rp WHERE rp.id = auth.uid() LIMIT 1),
      auth.jwt() -> 'user_metadata' ->> 'school_id',
      auth.jwt() ->> 'school_id',
      auth.jwt() -> 'app_metadata' ->> 'school_id'
    )
  );

COMMIT;

NOTIFY pgrst, 'reload schema';
