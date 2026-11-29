-- ==============================================================================
-- ClipForge Database Migration: Phase E.2 - Authoritative Quotas, Recovery & Security
-- Migration: 20261128000001_phase_e2_hardening.sql
-- Scope:
--   1. Remove direct Storage REST INSERT/UPDATE policies (prevent quota bypass)
--      and tighten raw-videos bucket file_size_limit to 50 MB (free-tier ceiling)
--   2. public.upload_reservations + atomic reserve/finalize quota RPCs
--   3. Authoritative sync_user_storage_usage reading storage.objects across
--      both raw-videos and rendered-clips (ignores client-mutable projects.file_size)
--   4. Prevent authenticated tampering of protected columns on public.projects
--   5. public.worker_heartbeats for honest backend worker availability telemetry
--   6. worker_jobs next_retry_at backoff + recover_stale_worker_jobs fixing
--      terminal projects/clips status transitions on max attempts
--   7. Atomic check_and_record_rate_limit RPC + explicit search_path on set_updated_at
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. STORAGE HARDENING (ELIMINATE DIRECT STORAGE UPLOAD QUOTA BYPASS)
-- ------------------------------------------------------------------------------
-- Remove permissive authenticated direct upload policies on raw-videos and rendered-clips.
-- Authenticated reads and deletes remain scoped strictly to auth.uid() folder prefix.
-- Uploads now require a server-authorized single-use signed upload URL after atomic quota reservation.
DROP POLICY IF EXISTS "Users can upload video files into their own folder" ON storage.objects;
DROP POLICY IF EXISTS "Users can upload rendered clips to own folder" ON storage.objects;

-- Align raw-videos bucket ceiling with free-tier 50 MB limit (52,428,800 bytes)
-- so even an abused signed upload token cannot stream > 50 MB to storage.
UPDATE storage.buckets
SET file_size_limit = 52428800,
    public = FALSE
WHERE id = 'raw-videos';

-- Harden public.set_updated_at search_path (addresses linter warning)
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = pg_catalog.now();
  RETURN NEW;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. UPLOAD QUOTA RESERVATIONS (SERVICE_ROLE ONLY)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.upload_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  project_id UUID NOT NULL,
  storage_path TEXT NOT NULL UNIQUE,
  claimed_bytes BIGINT NOT NULL CHECK (claimed_bytes > 0),
  actual_bytes BIGINT,
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'finalized', 'rejected', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_upload_reservations_user_active
  ON public.upload_reservations(user_id, status, expires_at);

ALTER TABLE public.upload_reservations ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS update_upload_reservations_updated_at ON public.upload_reservations;
CREATE TRIGGER update_upload_reservations_updated_at
  BEFORE UPDATE ON public.upload_reservations
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

REVOKE ALL ON TABLE public.upload_reservations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.upload_reservations TO service_role;

-- ------------------------------------------------------------------------------
-- 3. WORKER HEALTH HEARTBEATS TABLE (SERVICE_ROLE ONLY)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.worker_heartbeats (
  worker_node_id TEXT PRIMARY KEY,
  worker_type TEXT NOT NULL CHECK (worker_type IN ('ai', 'render')),
  status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'draining', 'offline')),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_worker_heartbeats_type_seen
  ON public.worker_heartbeats(worker_type, last_seen_at DESC);

ALTER TABLE public.worker_heartbeats ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS update_worker_heartbeats_updated_at ON public.worker_heartbeats;
CREATE TRIGGER update_worker_heartbeats_updated_at
  BEFORE UPDATE ON public.worker_heartbeats
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

REVOKE ALL ON TABLE public.worker_heartbeats FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.worker_heartbeats TO service_role;

-- ------------------------------------------------------------------------------
-- 4. PREVENT CLIENT TAMPERING WITH STORAGE/QUOTA COLUMNS ON public.projects
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_project_client_mutations()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_role TEXT := COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '');
BEGIN
  -- Service role / internal SECURITY DEFINER routines bypass client column guards
  IF v_role = 'service_role' OR v_role = '' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Authenticated clients cannot inject external-url:// markers or another user's path
    IF NEW.storage_path IS NOT NULL THEN
      IF NEW.storage_path LIKE 'external-url://%'
         OR NEW.storage_path LIKE '%..%'
         OR NEW.storage_path NOT LIKE (NEW.user_id::text || '/%') THEN
        RAISE EXCEPTION 'Invalid or unauthorized project storage_path.' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.storage_path IS DISTINCT FROM OLD.storage_path
       OR NEW.file_size IS DISTINCT FROM OLD.file_size
       OR NEW.source_type IS DISTINCT FROM OLD.source_type
       OR NEW.source_url IS DISTINCT FROM OLD.source_url
       OR NEW.clip_count IS DISTINCT FROM OLD.clip_count
       OR NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'Protected project processing fields cannot be modified directly by client.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_project_client_mutations ON public.projects;
CREATE TRIGGER trg_guard_project_client_mutations
  BEFORE INSERT OR UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.guard_project_client_mutations();

REVOKE ALL ON FUNCTION public.guard_project_client_mutations() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------
-- 5. AUTHORITATIVE STORAGE SYNC & CONCURRENT UPLOAD RESERVATION RPCS
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_user_storage_usage(p_user_id pg_catalog.uuid)
RETURNS TABLE(
  uploaded_video_count pg_catalog.int4,
  total_storage_bytes pg_catalog.int8
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw_count pg_catalog.int4 := 0;
  v_raw_bytes pg_catalog.int8 := 0;
  v_rendered_bytes pg_catalog.int8 := 0;
  v_total_bytes pg_catalog.int8 := 0;
  v_prefix pg_catalog.text := p_user_id::pg_catalog.text || '/%';
BEGIN
  -- Compute authoritative storage usage strictly from storage.objects metadata across BOTH buckets.
  -- Client-mutable public.projects.file_size is never trusted for quota calculations.
  SELECT
    pg_catalog.count(*)::pg_catalog.int4,
    COALESCE(pg_catalog.sum(COALESCE((metadata->>'size')::pg_catalog.int8, 0)), 0)::pg_catalog.int8
  INTO v_raw_count, v_raw_bytes
  FROM storage.objects
  WHERE bucket_id = 'raw-videos'
    AND name LIKE v_prefix;

  SELECT
    COALESCE(pg_catalog.sum(COALESCE((metadata->>'size')::pg_catalog.int8, 0)), 0)::pg_catalog.int8
  INTO v_rendered_bytes
  FROM storage.objects
  WHERE bucket_id = 'rendered-clips'
    AND name LIKE v_prefix;

  v_total_bytes := v_raw_bytes + v_rendered_bytes;

  INSERT INTO public.user_usage_counters (user_id, uploaded_video_count, total_storage_bytes)
  VALUES (p_user_id, v_raw_count, v_total_bytes)
  ON CONFLICT (user_id) DO UPDATE
  SET uploaded_video_count = EXCLUDED.uploaded_video_count,
      total_storage_bytes = EXCLUDED.total_storage_bytes,
      updated_at = pg_catalog.now();

  RETURN QUERY SELECT v_raw_count, v_total_bytes;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_object_storage_bytes(
  p_bucket_id pg_catalog.text,
  p_storage_path pg_catalog.text
)
RETURNS pg_catalog.int8
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_size pg_catalog.int8;
BEGIN
  SELECT COALESCE((metadata->>'size')::pg_catalog.int8, -1)::pg_catalog.int8
  INTO v_size
  FROM storage.objects
  WHERE bucket_id = p_bucket_id
    AND name = p_storage_path
  LIMIT 1;

  RETURN v_size;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_upload_quota(
  p_user_id pg_catalog.uuid,
  p_project_id pg_catalog.uuid,
  p_storage_path pg_catalog.text,
  p_claimed_bytes pg_catalog.int8
)
RETURNS TABLE(
  allowed pg_catalog.bool,
  reservation_id pg_catalog.uuid,
  error_code pg_catalog.text,
  error_message pg_catalog.text,
  max_upload_size_bytes pg_catalog.int8,
  max_storage_bytes pg_catalog.int8,
  current_storage_bytes pg_catalog.int8
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_entitlement public.user_entitlements%ROWTYPE;
  v_usage_row public.user_usage_counters%ROWTYPE;
  v_actual_bytes pg_catalog.int8 := 0;
  v_reserved_bytes pg_catalog.int8 := 0;
  v_res_id pg_catalog.uuid;
  v_prefix pg_catalog.text := p_user_id::pg_catalog.text || '/%';
BEGIN
  IF p_storage_path IS NULL
     OR p_storage_path NOT LIKE v_prefix
     OR p_storage_path LIKE '%..%'
     OR p_storage_path LIKE '%\%' THEN
    RETURN QUERY SELECT false, NULL::pg_catalog.uuid, 'INVALID_PATH', 'Upload path violates user folder isolation.', 0::pg_catalog.int8, 0::pg_catalog.int8, 0::pg_catalog.int8;
    RETURN;
  END IF;

  IF p_claimed_bytes IS NULL OR p_claimed_bytes <= 0 THEN
    RETURN QUERY SELECT false, NULL::pg_catalog.uuid, 'INVALID_SIZE', 'File size must be greater than zero bytes.', 0::pg_catalog.int8, 0::pg_catalog.int8, 0::pg_catalog.int8;
    RETURN;
  END IF;

  INSERT INTO public.user_entitlements (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.user_usage_counters (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT * INTO v_entitlement
  FROM public.user_entitlements
  WHERE user_id = p_user_id;

  -- Lock user usage row so concurrent uploads serialize atomically (prevents quota race condition)
  SELECT * INTO v_usage_row
  FROM public.user_usage_counters
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF p_claimed_bytes > v_entitlement.max_upload_size_bytes THEN
    RETURN QUERY SELECT
      false,
      NULL::pg_catalog.uuid,
      'FILE_TOO_LARGE',
      pg_catalog.format('File exceeds %s MB upload limit for the %s plan.', pg_catalog.round(v_entitlement.max_upload_size_bytes / 1048576.0), v_entitlement.plan_tier),
      v_entitlement.max_upload_size_bytes,
      v_entitlement.max_storage_bytes,
      v_usage_row.total_storage_bytes;
    RETURN;
  END IF;

  -- Expire stale reservations before summing in-flight reserved capacity
  UPDATE public.upload_reservations
  SET status = 'expired', updated_at = pg_catalog.now()
  WHERE user_id = p_user_id
    AND status = 'reserved'
    AND expires_at < pg_catalog.now();

  SELECT t.total_storage_bytes INTO v_actual_bytes
  FROM public.sync_user_storage_usage(p_user_id) AS t;

  SELECT COALESCE(pg_catalog.sum(claimed_bytes), 0)::pg_catalog.int8 INTO v_reserved_bytes
  FROM public.upload_reservations
  WHERE user_id = p_user_id
    AND status = 'reserved'
    AND expires_at >= pg_catalog.now()
    AND storage_path <> p_storage_path;

  IF (v_actual_bytes + v_reserved_bytes + p_claimed_bytes) > v_entitlement.max_storage_bytes THEN
    RETURN QUERY SELECT
      false,
      NULL::pg_catalog.uuid,
      'STORAGE_QUOTA_EXCEEDED',
      pg_catalog.format('Upload would exceed your %s MB total storage quota across raw videos and rendered clips.', pg_catalog.round(v_entitlement.max_storage_bytes / 1048576.0)),
      v_entitlement.max_upload_size_bytes,
      v_entitlement.max_storage_bytes,
      v_actual_bytes + v_reserved_bytes;
    RETURN;
  END IF;

  INSERT INTO public.upload_reservations (
    user_id, project_id, storage_path, claimed_bytes, status, expires_at
  ) VALUES (
    p_user_id, p_project_id, p_storage_path, p_claimed_bytes, 'reserved', pg_catalog.now() + pg_catalog.interval '15 minutes'
  )
  ON CONFLICT (storage_path) DO UPDATE
  SET claimed_bytes = EXCLUDED.claimed_bytes,
      status = 'reserved',
      expires_at = EXCLUDED.expires_at,
      updated_at = pg_catalog.now()
  RETURNING id INTO v_res_id;

  RETURN QUERY SELECT
    true,
    v_res_id,
    NULL::pg_catalog.text,
    NULL::pg_catalog.text,
    v_entitlement.max_upload_size_bytes,
    v_entitlement.max_storage_bytes,
    v_actual_bytes + v_reserved_bytes;
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_upload_quota(
  p_user_id pg_catalog.uuid,
  p_storage_path pg_catalog.text
)
RETURNS TABLE(
  allowed pg_catalog.bool,
  actual_bytes pg_catalog.int8,
  total_storage_bytes pg_catalog.int8,
  error_code pg_catalog.text,
  error_message pg_catalog.text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_entitlement public.user_entitlements%ROWTYPE;
  v_usage_row public.user_usage_counters%ROWTYPE;
  v_obj_bytes pg_catalog.int8;
  v_total_bytes pg_catalog.int8 := 0;
  v_prefix pg_catalog.text := p_user_id::pg_catalog.text || '/%';
BEGIN
  IF p_storage_path IS NULL OR p_storage_path NOT LIKE v_prefix OR p_storage_path LIKE '%..%' THEN
    RETURN QUERY SELECT false, 0::pg_catalog.int8, 0::pg_catalog.int8, 'INVALID_PATH', 'Storage path violates user isolation.';
    RETURN;
  END IF;

  INSERT INTO public.user_entitlements (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.user_usage_counters (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT * INTO v_entitlement
  FROM public.user_entitlements
  WHERE user_id = p_user_id;

  SELECT * INTO v_usage_row
  FROM public.user_usage_counters
  WHERE user_id = p_user_id
  FOR UPDATE;

  SELECT COALESCE((metadata->>'size')::pg_catalog.int8, 0)::pg_catalog.int8
  INTO v_obj_bytes
  FROM storage.objects
  WHERE bucket_id = 'raw-videos'
    AND name = p_storage_path
  LIMIT 1;

  IF v_obj_bytes IS NULL OR v_obj_bytes <= 0 THEN
    RETURN QUERY SELECT false, 0::pg_catalog.int8, v_usage_row.total_storage_bytes, 'OBJECT_NOT_FOUND', 'Uploaded storage object was not found or is empty.';
    RETURN;
  END IF;

  SELECT t.total_storage_bytes INTO v_total_bytes
  FROM public.sync_user_storage_usage(p_user_id) AS t;

  IF v_obj_bytes > v_entitlement.max_upload_size_bytes THEN
    UPDATE public.upload_reservations
    SET actual_bytes = v_obj_bytes, status = 'rejected', updated_at = pg_catalog.now()
    WHERE storage_path = p_storage_path AND user_id = p_user_id;

    RETURN QUERY SELECT
      false,
      v_obj_bytes,
      v_total_bytes,
      'FILE_TOO_LARGE',
      pg_catalog.format('Uploaded object (%s MB) exceeds %s MB per-file quota.', pg_catalog.round(v_obj_bytes / 1048576.0), pg_catalog.round(v_entitlement.max_upload_size_bytes / 1048576.0));
    RETURN;
  END IF;

  IF v_total_bytes > v_entitlement.max_storage_bytes THEN
    UPDATE public.upload_reservations
    SET actual_bytes = v_obj_bytes, status = 'rejected', updated_at = pg_catalog.now()
    WHERE storage_path = p_storage_path AND user_id = p_user_id;

    RETURN QUERY SELECT
      false,
      v_obj_bytes,
      v_total_bytes,
      'STORAGE_QUOTA_EXCEEDED',
      pg_catalog.format('Aggregate storage (%s MB) exceeds %s MB plan limit.', pg_catalog.round(v_total_bytes / 1048576.0), pg_catalog.round(v_entitlement.max_storage_bytes / 1048576.0));
    RETURN;
  END IF;

  UPDATE public.upload_reservations
  SET actual_bytes = v_obj_bytes, status = 'finalized', updated_at = pg_catalog.now()
  WHERE storage_path = p_storage_path AND user_id = p_user_id;

  RETURN QUERY SELECT true, v_obj_bytes, v_total_bytes, NULL::pg_catalog.text, NULL::pg_catalog.text;
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. ATOMIC SECURITY RATE LIMIT HELPER (DEFEATS CONCURRENT BURST RACES)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_and_record_rate_limit(
  p_user_id pg_catalog.uuid,
  p_event_type pg_catalog.text,
  p_window_event_types pg_catalog.text[],
  p_limit_per_min pg_catalog.int4 DEFAULT 10,
  p_details pg_catalog.jsonb DEFAULT '{}'::pg_catalog.jsonb
)
RETURNS pg_catalog.bool
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_recent_count pg_catalog.int4;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_user_id::pg_catalog.text || ':sec_rate'));

  SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_recent_count
  FROM public.security_events
  WHERE user_id = p_user_id
    AND event_type = ANY(p_window_event_types)
    AND created_at >= pg_catalog.now() - pg_catalog.interval '1 minute';

  IF v_recent_count >= p_limit_per_min THEN
    INSERT INTO public.security_events (user_id, event_type, details)
    VALUES (p_user_id, 'rate_limit_blocked', COALESCE(p_details, '{}'::pg_catalog.jsonb));
    RETURN false;
  END IF;

  INSERT INTO public.security_events (user_id, event_type, details)
  VALUES (p_user_id, p_event_type, COALESCE(p_details, '{}'::pg_catalog.jsonb));

  RETURN true;
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. WORKER QUEUE BACKOFF, STORAGE CHECK IN ADMISSION, AND TERMINAL RECOVERY FIX
-- ------------------------------------------------------------------------------
ALTER TABLE public.worker_jobs
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_worker_jobs_claimable
  ON public.worker_jobs(status, job_type, next_retry_at, created_at ASC);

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
      AND (next_retry_at IS NULL OR next_retry_at <= pg_catalog.now())
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *;
END;
$$;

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
      AND (next_retry_at IS NULL OR next_retry_at <= pg_catalog.now())
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *;
END;
$$;

-- Fix Critical Blocker D:
-- Synchronize linked projects & clips consistently during both retry reset and terminal failure.
CREATE OR REPLACE FUNCTION public.recover_stale_worker_jobs(p_timeout_minutes pg_catalog.int4 DEFAULT 15)
RETURNS pg_catalog.int4
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_recovered_count pg_catalog.int4 := 0;
  v_cutoff pg_catalog.timestamptz := pg_catalog.now() - (p_timeout_minutes || ' minutes')::pg_catalog.interval;
  v_retried_ids pg_catalog.uuid[];
  v_failed_ids pg_catalog.uuid[];
  v_ai_failed_msg pg_catalog.text := 'AI analysis worker lease expired after maximum retry attempts. Please retry or check your video source.';
BEGIN
  -- 1. Re-queue stale jobs that still have attempts remaining (with 15s cooldown backoff)
  WITH retried AS (
    UPDATE public.worker_jobs
    SET status = 'pending',
        worker_node_id = NULL,
        lease_token = NULL,
        next_retry_at = pg_catalog.now() + pg_catalog.interval '15 seconds',
        error_message = 'Job lease expired due to lost heartbeat and was re-queued by watchdog'
    WHERE status = 'processing'
      AND COALESCE(last_heartbeat_at, started_at) < v_cutoff
      AND attempts < 3
    RETURNING id, project_id, job_type, payload
  )
  SELECT pg_catalog.array_agg(id) INTO v_retried_ids FROM retried;

  v_recovered_count := COALESCE(pg_catalog.array_length(v_retried_ids, 1), 0);

  IF v_recovered_count > 0 THEN
    UPDATE public.projects p
    SET status = 'queued',
        error = 'Previous worker timed out; re-queued automatically.'
    FROM public.worker_jobs j
    WHERE j.id = ANY(v_retried_ids)
      AND j.job_type = 'ai_analysis'
      AND p.id = j.project_id
      AND p.status = 'analyzing';

    UPDATE public.clips c
    SET status = 'ready'
    FROM public.worker_jobs j
    WHERE j.id = ANY(v_retried_ids)
      AND j.job_type = 'ffmpeg_render'
      AND c.id = NULLIF(j.payload->>'clip_id', '')::pg_catalog.uuid
      AND c.status = 'rendering';
  END IF;

  -- 2. Mark stale jobs >= 3 attempts as permanently failed AND transition linked projects/clips
  WITH terminal_failed AS (
    UPDATE public.worker_jobs
    SET status = 'failed',
        worker_node_id = NULL,
        lease_token = NULL,
        completed_at = pg_catalog.now(),
        error_message = 'Job lease expired and exceeded maximum retry attempts'
    WHERE status = 'processing'
      AND COALESCE(last_heartbeat_at, started_at) < v_cutoff
      AND attempts >= 3
    RETURNING id
  )
  SELECT pg_catalog.array_agg(id) INTO v_failed_ids FROM terminal_failed;

  IF COALESCE(pg_catalog.array_length(v_failed_ids, 1), 0) > 0 THEN
    UPDATE public.projects p
    SET status = 'failed',
        error = v_ai_failed_msg
    FROM public.worker_jobs j
    WHERE j.id = ANY(v_failed_ids)
      AND j.job_type = 'ai_analysis'
      AND p.id = j.project_id
      AND p.status IN ('queued', 'analyzing');

    UPDATE public.clips c
    SET status = 'failed'
    FROM public.worker_jobs j
    WHERE j.id = ANY(v_failed_ids)
      AND j.job_type = 'ffmpeg_render'
      AND c.id = NULLIF(j.payload->>'clip_id', '')::pg_catalog.uuid
      AND c.status = 'rendering';
  END IF;

  RETURN v_recovered_count;
END;
$$;

-- Update admit_worker_job_with_quota to reject jobs when authoritative storage usage exceeds plan quota
CREATE OR REPLACE FUNCTION public.admit_worker_job_with_quota(
  p_user_id pg_catalog.uuid,
  p_project_id pg_catalog.uuid,
  p_job_type pg_catalog.text,
  p_payload pg_catalog.jsonb,
  p_burst_limit_per_min pg_catalog.int4 DEFAULT 6
)
RETURNS TABLE(
  admitted pg_catalog.bool,
  job_id pg_catalog.uuid,
  error_code pg_catalog.text,
  error_message pg_catalog.text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_entitlement public.user_entitlements%ROWTYPE;
  v_usage public.user_usage_counters%ROWTYPE;
  v_active_jobs pg_catalog.int4;
  v_recent_burst pg_catalog.int4;
  v_new_job_id pg_catalog.uuid;
  v_actual_bytes pg_catalog.int8 := 0;
BEGIN
  IF p_job_type NOT IN ('ai_analysis', 'ffmpeg_render') THEN
    RETURN QUERY SELECT false, NULL::pg_catalog.uuid, 'INVALID_JOB_TYPE', 'Unsupported job type.';
    RETURN;
  END IF;

  INSERT INTO public.user_entitlements (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.user_usage_counters (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT * INTO v_entitlement
  FROM public.user_entitlements
  WHERE user_id = p_user_id;

  SELECT * INTO v_usage
  FROM public.user_usage_counters
  WHERE user_id = p_user_id
  FOR UPDATE;

  -- Authoritatively recalculate storage usage before admission
  SELECT t.total_storage_bytes INTO v_actual_bytes
  FROM public.sync_user_storage_usage(p_user_id) AS t;

  IF v_actual_bytes > v_entitlement.max_storage_bytes THEN
    RETURN QUERY SELECT
      false,
      NULL::pg_catalog.uuid,
      'STORAGE_QUOTA_EXCEEDED',
      pg_catalog.format('Storage quota (%s MB) exceeded. Delete old projects or clips to continue.', pg_catalog.round(v_entitlement.max_storage_bytes / 1048576.0));
    RETURN;
  END IF;

  IF v_usage.period_start < CURRENT_DATE THEN
    UPDATE public.user_usage_counters
    SET period_start = CURRENT_DATE,
        ai_jobs_submitted_today = 0,
        rendered_clips_today = 0,
        updated_at = pg_catalog.now()
    WHERE user_id = p_user_id
    RETURNING * INTO v_usage;
  END IF;

  SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_active_jobs
  FROM public.worker_jobs
  WHERE user_id = p_user_id
    AND status IN ('pending', 'processing');

  IF v_active_jobs >= v_entitlement.max_concurrent_jobs THEN
    RETURN QUERY SELECT
      false,
      NULL::pg_catalog.uuid,
      'CONCURRENT_LIMIT_REACHED',
      pg_catalog.format('Concurrent job limit (%s) reached. Wait for active jobs to finish.', v_entitlement.max_concurrent_jobs);
    RETURN;
  END IF;

  SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_recent_burst
  FROM public.worker_jobs
  WHERE user_id = p_user_id
    AND created_at >= pg_catalog.now() - pg_catalog.interval '1 minute';

  IF v_recent_burst >= p_burst_limit_per_min THEN
    RETURN QUERY SELECT
      false,
      NULL::pg_catalog.uuid,
      'RATE_LIMIT_EXCEEDED',
      'Too many processing requests submitted in the last minute. Please wait briefly.';
    RETURN;
  END IF;

  IF p_job_type = 'ai_analysis' AND v_usage.ai_jobs_submitted_today >= v_entitlement.max_ai_jobs_per_day THEN
    RETURN QUERY SELECT
      false,
      NULL::pg_catalog.uuid,
      'DAILY_AI_QUOTA_EXCEEDED',
      pg_catalog.format('Daily AI analysis limit (%s/day on %s tier) reached.', v_entitlement.max_ai_jobs_per_day, v_entitlement.plan_tier);
    RETURN;
  END IF;

  IF p_job_type = 'ffmpeg_render' AND v_usage.rendered_clips_today >= v_entitlement.max_renders_per_day THEN
    RETURN QUERY SELECT
      false,
      NULL::pg_catalog.uuid,
      'DAILY_RENDER_QUOTA_EXCEEDED',
      pg_catalog.format('Daily render limit (%s/day on %s tier) reached.', v_entitlement.max_renders_per_day, v_entitlement.plan_tier);
    RETURN;
  END IF;

  INSERT INTO public.worker_jobs (
    project_id,
    user_id,
    job_type,
    status,
    progress,
    attempts,
    next_retry_at,
    payload
  ) VALUES (
    p_project_id,
    p_user_id,
    p_job_type,
    'pending',
    0,
    0,
    pg_catalog.now(),
    COALESCE(p_payload, '{}'::pg_catalog.jsonb)
  )
  RETURNING id INTO v_new_job_id;

  IF p_job_type = 'ai_analysis' THEN
    UPDATE public.user_usage_counters
    SET ai_jobs_submitted_total = ai_jobs_submitted_total + 1,
        ai_jobs_submitted_today = ai_jobs_submitted_today + 1,
        updated_at = pg_catalog.now()
    WHERE user_id = p_user_id;
  ELSE
    UPDATE public.user_usage_counters
    SET rendered_clips_today = rendered_clips_today + 1,
        updated_at = pg_catalog.now()
    WHERE user_id = p_user_id;
  END IF;

  RETURN QUERY SELECT true, v_new_job_id, NULL::pg_catalog.text, NULL::pg_catalog.text;
END;
$$;

-- ------------------------------------------------------------------------------
-- 8. STRICT EXECUTE PRIVILEGES (SERVICE_ROLE ONLY)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.get_object_storage_bytes(pg_catalog.text, pg_catalog.text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_object_storage_bytes(pg_catalog.text, pg_catalog.text) TO service_role;

REVOKE ALL ON FUNCTION public.reserve_upload_quota(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.int8) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_upload_quota(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.int8) TO service_role;

REVOKE ALL ON FUNCTION public.finalize_upload_quota(pg_catalog.uuid, pg_catalog.text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_upload_quota(pg_catalog.uuid, pg_catalog.text) TO service_role;

REVOKE ALL ON FUNCTION public.check_and_record_rate_limit(pg_catalog.uuid, pg_catalog.text, pg_catalog.text[], pg_catalog.int4, pg_catalog.jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_record_rate_limit(pg_catalog.uuid, pg_catalog.text, pg_catalog.text[], pg_catalog.int4, pg_catalog.jsonb) TO service_role;
