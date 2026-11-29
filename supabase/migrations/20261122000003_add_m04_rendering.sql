-- ==============================================================================
-- ClipForge Database Migration: M04 Cloud Video Rendering Architecture
-- Migration: 20261122000003_add_m04_rendering.sql
-- Milestone: M04 (Cloud Video Rendering via FFmpeg)
-- Safety: Non-destructive additions, isolated render queue claiming,
--         lease fencing, progress updates, and secure storage RLS.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. PRIVATE STORAGE BUCKET FOR RENDERED CLIPS
-- ------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'rendered-clips',
  'rendered-clips',
  FALSE,
  524288000, -- 500 MB limit per rendered MP4
  ARRAY['video/mp4', 'video/webm', 'video/quicktime']
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = 524288000,
  allowed_mime_types = ARRAY['video/mp4', 'video/webm', 'video/quicktime'];

-- 1.1 Storage RLS: Users can upload rendered clips into their own user_id directory
DROP POLICY IF EXISTS "Users can upload rendered clips to own folder" ON storage.objects;
CREATE POLICY "Users can upload rendered clips to own folder"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'rendered-clips' AND
    auth.role() = 'authenticated' AND
    (storage.foldername(name))[1] = auth.uid()::text
  );

-- 1.2 Storage RLS: Users can read and download their own rendered clips
DROP POLICY IF EXISTS "Users can read own rendered clips" ON storage.objects;
CREATE POLICY "Users can read own rendered clips"
  ON storage.objects FOR SELECT
  USING (
    bucket_id = 'rendered-clips' AND
    auth.role() = 'authenticated' AND
    (storage.foldername(name))[1] = auth.uid()::text
  );

-- 1.3 Storage RLS: Users can delete their own rendered clips
DROP POLICY IF EXISTS "Users can delete own rendered clips" ON storage.objects;
CREATE POLICY "Users can delete own rendered clips"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'rendered-clips' AND
    auth.role() = 'authenticated' AND
    (storage.foldername(name))[1] = auth.uid()::text
  );

-- ------------------------------------------------------------------------------
-- 2. DEDICATED RENDER QUEUE CLAIMING FUNCTION (SERVICE-ROLE ONLY)
-- ------------------------------------------------------------------------------
-- Atomically claims the next pending ffmpeg_render job using pessimistic row-locking (SKIP LOCKED).
-- Strictly isolated from ai_analysis jobs to prevent worker cross-claiming.
CREATE OR REPLACE FUNCTION public.claim_next_render_job(p_worker_id pg_catalog.text)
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
      AND job_type = 'ffmpeg_render'
      AND attempts < 3
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *;
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. WORKER JOB REAL-TIME PROGRESS TRACKING FUNCTION (SERVICE-ROLE ONLY)
-- ------------------------------------------------------------------------------
-- Atomically updates progress percentage and refreshes heartbeat while validating lease_token.
-- Returns FALSE if lease was revoked or expired, notifying worker to abort in-flight rendering.
CREATE OR REPLACE FUNCTION public.update_worker_job_progress(
  p_job_id pg_catalog.uuid,
  p_lease_token pg_catalog.uuid,
  p_progress pg_catalog.int4
)
RETURNS pg_catalog.bool
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated pg_catalog.int4;
BEGIN
  UPDATE public.worker_jobs
  SET progress = p_progress,
      last_heartbeat_at = pg_catalog.now()
  WHERE id = p_job_id
    AND lease_token = p_lease_token
    AND status = 'processing';

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. ATOMIC TRANSACTIONAL RENDER RESULT COMMITMENT (SERVICE-ROLE ONLY)
-- ------------------------------------------------------------------------------
-- Atomically verifies lease token and non-expired heartbeat, updates clip status and storage_path,
-- and marks worker job completed inside a single ACID transaction block.
CREATE OR REPLACE FUNCTION public.commit_render_job_results(
  p_job_id pg_catalog.uuid,
  p_lease_token pg_catalog.uuid,
  p_clip_id pg_catalog.uuid,
  p_storage_path pg_catalog.text,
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
  v_cutoff pg_catalog.timestamptz := pg_catalog.now() - (p_timeout_minutes || ' minutes')::pg_catalog.interval;
BEGIN
  -- 1. Strictly verify job exists, is processing, lease_token matches, and heartbeat has not expired
  SELECT id, project_id, user_id INTO v_job
  FROM public.worker_jobs
  WHERE id = p_job_id
    AND lease_token = p_lease_token
    AND status = 'processing'
    AND COALESCE(last_heartbeat_at, started_at) >= v_cutoff
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Lease expired or revoked: abort transaction without writing
    RETURN false;
  END IF;

  -- 2. Update target clip record: set storage_path, transition status to 'exported', and touch updated_at
  UPDATE public.clips
  SET storage_path = p_storage_path,
      status = 'exported',
      updated_at = pg_catalog.now()
  WHERE id = p_clip_id
    AND project_id = v_job.project_id
    AND user_id = v_job.user_id;

  -- 3. Complete the worker job and clear lease_token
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
-- 5. FUNCTION EXECUTION PRIVILEGES (CRITICAL SECURITY RESTRICTIONS)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.claim_next_render_job(pg_catalog.text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_render_job(pg_catalog.text) TO service_role;

REVOKE ALL ON FUNCTION public.update_worker_job_progress(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_worker_job_progress(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) TO service_role;

REVOKE ALL ON FUNCTION public.commit_render_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.jsonb, pg_catalog.int4) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_render_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.jsonb, pg_catalog.int4) TO service_role;
