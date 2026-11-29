-- ==============================================================================
-- ClipForge Database Migration: M03 AI Columns, Worker Lease Fencing & Hardening
-- Migration: 20261122000002_add_m03_ai_columns.sql
-- Milestone: M03 (Gemini-Powered AI Moment Detection)
-- Safety: Non-destructive schema additions, least-privilege role permissions,
--         atomic transactional clip commitment, and empty search_path routines.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. ADD AI MOMENT DETECTION COLUMNS & UPGRADE TIMESTAMPS IN public.clips
-- ------------------------------------------------------------------------------
ALTER TABLE public.clips 
  ADD COLUMN IF NOT EXISTS hook TEXT,
  ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'insight',
  ADD COLUMN IF NOT EXISTS transcript_excerpt TEXT,
  ADD COLUMN IF NOT EXISTS analysis_metadata JSONB DEFAULT '{}'::jsonb;

-- Upgrade timestamp and duration columns from INTEGER to NUMERIC(10, 3) for millisecond accuracy
ALTER TABLE public.clips
  ALTER COLUMN start_time TYPE pg_catalog.numeric(10, 3),
  ALTER COLUMN end_time TYPE pg_catalog.numeric(10, 3),
  ALTER COLUMN duration_seconds TYPE pg_catalog.numeric(10, 3);

-- ------------------------------------------------------------------------------
-- 2. ADD TRANSCRIPT STORAGE COLUMN TO public.projects
-- ------------------------------------------------------------------------------
ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS transcript JSONB;

-- ------------------------------------------------------------------------------
-- 3. ADD LEASE FENCING & HEARTBEAT COLUMNS TO public.worker_jobs
-- ------------------------------------------------------------------------------
ALTER TABLE public.worker_jobs
  ADD COLUMN IF NOT EXISTS lease_token UUID DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_worker_jobs_lease ON public.worker_jobs(status, lease_token);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_heartbeat ON public.worker_jobs(status, last_heartbeat_at);

-- ------------------------------------------------------------------------------
-- 4. SECURE QUEUE CLAIMING FUNCTION WITH LEASE FENCING (SERVICE-ROLE ONLY)
-- ------------------------------------------------------------------------------
-- Atomically claims the next pending job using pessimistic row-locking (SKIP LOCKED).
-- Generates a unique lease_token for the claiming worker to prevent split-brain writes.
-- SET search_path = '' eliminates search-path hijacking attacks.
CREATE OR REPLACE FUNCTION public.claim_next_worker_job(p_worker_id pg_catalog.text)
RETURNS SETOF public.worker_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_lease_token pg_catalog.uuid := pg_catalog.gen_random_uuid();
BEGIN
  RETURN QUERY
  UPDATE public.worker_jobs
  SET status = 'processing',
      worker_node_id = p_worker_id,
      started_at = pg_catalog.now(),
      last_heartbeat_at = pg_catalog.now(),
      lease_token = v_lease_token,
      attempts = attempts + 1
  WHERE id = (
    SELECT id
    FROM public.worker_jobs
    WHERE status = 'pending'
      AND job_type = 'ai_analysis'
      AND attempts < 3
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. SECURE WORKER HEARTBEAT FUNCTION (SERVICE-ROLE ONLY)
-- ------------------------------------------------------------------------------
-- Periodically called by the active worker holding the lease_token.
-- Rejects expired leases rather than reviving them.
-- Returns TRUE if lease is valid and refreshed; returns FALSE if lease was expired or revoked.
CREATE OR REPLACE FUNCTION public.heartbeat_worker_job(
  p_job_id pg_catalog.uuid,
  p_lease_token pg_catalog.uuid,
  p_timeout_minutes pg_catalog.int4 DEFAULT 15
)
RETURNS pg_catalog.bool
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated pg_catalog.int4;
  v_cutoff pg_catalog.timestamptz := pg_catalog.now() - (p_timeout_minutes || ' minutes')::pg_catalog.interval;
BEGIN
  -- Only refresh heartbeat if currently processing, lease matches, AND heartbeat has not already expired
  UPDATE public.worker_jobs
  SET last_heartbeat_at = pg_catalog.now()
  WHERE id = p_job_id
    AND lease_token = p_lease_token
    AND status = 'processing'
    AND COALESCE(last_heartbeat_at, started_at) >= v_cutoff;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. SECURE STALE JOB RECOVERY WATCHDOG (SERVICE-ROLE ONLY)
-- ------------------------------------------------------------------------------
-- Reclaims jobs where worker heartbeat has been lost for longer than timeout.
-- Clears lease_token so expired workers can no longer persist results.
CREATE OR REPLACE FUNCTION public.recover_stale_worker_jobs(p_timeout_minutes pg_catalog.int4 DEFAULT 15)
RETURNS pg_catalog.int4
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_recovered_count pg_catalog.int4 := 0;
  v_cutoff pg_catalog.timestamptz := pg_catalog.now() - (p_timeout_minutes || ' minutes')::pg_catalog.interval;
BEGIN
  -- Reset processing jobs whose heartbeat has timed out and have retry attempts remaining
  UPDATE public.worker_jobs
  SET status = 'pending',
      worker_node_id = NULL,
      lease_token = NULL,
      error_message = 'Job lease expired due to lost heartbeat and was recovered by watchdog'
  WHERE status = 'processing'
    AND COALESCE(last_heartbeat_at, started_at) < v_cutoff
    AND attempts < 3;
    
  GET DIAGNOSTICS v_recovered_count = ROW_COUNT;

  -- Mark processing jobs as failed if they have exceeded max attempts
  UPDATE public.worker_jobs
  SET status = 'failed',
      worker_node_id = NULL,
      lease_token = NULL,
      error_message = 'Job lease expired and exceeded maximum retry attempts'
  WHERE status = 'processing'
    AND COALESCE(last_heartbeat_at, started_at) < v_cutoff
    AND attempts >= 3;

  RETURN v_recovered_count;
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. ATOMIC TRANSACTIONAL RESULT COMMITMENT FUNCTION (SERVICE-ROLE ONLY)
-- ------------------------------------------------------------------------------
-- Atomically verifies lease token AND non-expired heartbeat, replaces eligible draft clips,
-- updates project status, and marks job completed inside a single ACID transaction block.
-- If lease is lost or expired, or payload is invalid, returns FALSE and aborts without modifying data.
CREATE OR REPLACE FUNCTION public.commit_worker_job_results(
  p_job_id pg_catalog.uuid,
  p_lease_token pg_catalog.uuid,
  p_clips pg_catalog.jsonb,
  p_result pg_catalog.jsonb,
  p_timeout_minutes pg_catalog.int4 DEFAULT 15
)
RETURNS pg_catalog.bool
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job record;
  v_clip_count pg_catalog.int4;
  v_cutoff pg_catalog.timestamptz := pg_catalog.now() - (p_timeout_minutes || ' minutes')::pg_catalog.interval;
BEGIN
  -- 0. Validate input JSONB types and content
  IF p_clips IS NULL OR pg_catalog.jsonb_typeof(p_clips) <> 'array' THEN
    RETURN false;
  END IF;

  v_clip_count := pg_catalog.jsonb_array_length(p_clips);
  IF v_clip_count = 0 THEN
    -- Reject empty clip payloads to prevent accidental deletion of draft clips without replacements
    RETURN false;
  END IF;

  -- 1. Strictly verify job exists, is processing, lease_token matches, AND lease has not expired
  SELECT id, project_id, user_id INTO v_job
  FROM public.worker_jobs
  WHERE id = p_job_id
    AND lease_token = p_lease_token
    AND status = 'processing'
    AND COALESCE(last_heartbeat_at, started_at) >= v_cutoff
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Fencing guard check failed: lease was revoked or expired; abort transaction
    RETURN false;
  END IF;

  -- 2. Atomically remove older draft clips for this project (preserves exported/rendering)
  DELETE FROM public.clips
  WHERE project_id = v_job.project_id
    AND status = 'ready';

  -- 3. Atomically insert all new validated clips with sub-second precision
  INSERT INTO public.clips (
    project_id,
    user_id,
    title,
    summary,
    hook,
    category,
    transcript_excerpt,
    duration_seconds,
    start_time,
    end_time,
    virality_score,
    hook_reason,
    aspect_ratio,
    caption_preset,
    status,
    storage_path,
    thumbnail_url,
    analysis_metadata
  )
  SELECT
    v_job.project_id,
    v_job.user_id,
    COALESCE((c->>'title')::pg_catalog.text, 'Viral Moment'),
    (c->>'summary')::pg_catalog.text,
    (c->>'hook')::pg_catalog.text,
    COALESCE((c->>'category')::pg_catalog.text, 'insight'),
    (c->>'transcript_excerpt')::pg_catalog.text,
    COALESCE(NULLIF(c->>'duration_seconds', '')::pg_catalog.numeric, 0),
    COALESCE(NULLIF(c->>'start_time', '')::pg_catalog.numeric, 0),
    COALESCE(NULLIF(c->>'end_time', '')::pg_catalog.numeric, 0),
    COALESCE(NULLIF(c->>'virality_score', '')::pg_catalog.int4, 70),
    (c->>'hook_reason')::pg_catalog.text,
    COALESCE((c->>'aspect_ratio')::pg_catalog.text, '9:16'),
    COALESCE((c->>'caption_preset')::pg_catalog.text, 'hormozi'),
    'ready',
    (c->>'storage_path')::pg_catalog.text,
    (c->>'thumbnail_url')::pg_catalog.text,
    CASE 
      WHEN c->'analysis_metadata' IS NOT NULL AND pg_catalog.jsonb_typeof(c->'analysis_metadata') = 'object' 
      THEN c->'analysis_metadata' 
      ELSE '{}'::pg_catalog.jsonb 
    END
  FROM pg_catalog.jsonb_array_elements(p_clips) AS c;

  -- 4. Atomically update project status to ready_for_review
  UPDATE public.projects
  SET status = 'ready_for_review',
      clip_count = v_clip_count,
      updated_at = pg_catalog.now()
  WHERE id = v_job.project_id;

  -- 5. Atomically complete the worker job and clear lease_token
  UPDATE public.worker_jobs
  SET status = 'completed',
      progress = 100,
      lease_token = NULL,
      completed_at = pg_catalog.now(),
      error_message = NULL,
      result = p_result
  WHERE id = p_job_id
    AND lease_token = p_lease_token;

  RETURN true;
END;
$$;

-- ------------------------------------------------------------------------------
-- 8. FUNCTION EXECUTION PRIVILEGES (CRITICAL SECURITY RESTRICTIONS)
-- ------------------------------------------------------------------------------
-- SECURITY DEFINER functions MUST NOT be executable by PUBLIC, anon, or authenticated.
-- Only the backend service_role worker may execute queue management routines.
REVOKE ALL ON FUNCTION public.claim_next_worker_job(pg_catalog.text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_worker_job(pg_catalog.text) TO service_role;

REVOKE ALL ON FUNCTION public.heartbeat_worker_job(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.heartbeat_worker_job(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) TO service_role;

REVOKE ALL ON FUNCTION public.recover_stale_worker_jobs(pg_catalog.int4) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_stale_worker_jobs(pg_catalog.int4) TO service_role;

REVOKE ALL ON FUNCTION public.commit_worker_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.jsonb, pg_catalog.jsonb, pg_catalog.int4) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_worker_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.jsonb, pg_catalog.jsonb, pg_catalog.int4) TO service_role;

-- ------------------------------------------------------------------------------
-- 9. CORRECT LEAST-PRIVILEGE TABLE PERMISSIONS
-- ------------------------------------------------------------------------------
-- Preserve schema usage for application roles without broad schema-wide revocations
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- 9.1 Role 'PUBLIC' and 'anon': ZERO access to private application tables
REVOKE ALL ON TABLE public.profiles, public.projects, public.clips, public.worker_jobs FROM PUBLIC, anon;

-- 9.2 Role 'authenticated': Strictly limited least-privilege access
-- Profiles: Users can view and update their own profile only
REVOKE ALL ON TABLE public.profiles FROM authenticated;
GRANT SELECT, UPDATE ON TABLE public.profiles TO authenticated;

-- Projects: Users can manage their own projects (scoped by RLS)
REVOKE ALL ON TABLE public.projects FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.projects TO authenticated;

-- Clips: Users can view, update, and delete their own clips (scoped by RLS).
-- Discoveries are generated and inserted server-side by the trusted worker.
REVOKE ALL ON TABLE public.clips FROM authenticated;
GRANT SELECT, UPDATE, DELETE ON TABLE public.clips TO authenticated;

-- Worker Jobs: Authenticated users can ONLY SELECT their own job status.
-- Authenticated users CANNOT insert, update, or delete worker jobs.
-- Job creation is handled strictly by the Edge Function (service_role).
REVOKE ALL ON TABLE public.worker_jobs FROM authenticated;
GRANT SELECT ON TABLE public.worker_jobs TO authenticated;

-- Drop user INSERT policy on worker_jobs if present from earlier migration
DROP POLICY IF EXISTS "Users can create worker jobs for own projects" ON public.worker_jobs;

-- Ensure SELECT policy on worker_jobs remains strictly enforced
DROP POLICY IF EXISTS "Users can view own worker jobs" ON public.worker_jobs;
CREATE POLICY "Users can view own worker jobs"
  ON public.worker_jobs FOR SELECT
  USING (auth.uid() = user_id);

-- 9.3 Role 'service_role': Trusted backend orchestration
GRANT ALL ON TABLE public.profiles, public.projects, public.clips, public.worker_jobs TO service_role;
