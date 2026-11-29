-- ==============================================================================
-- ClipForge Database Migration: Phase E - Multi-Tenant BYOK, Quotas & Security
-- Migration: 20261128000000_phase_e_byok_quotas.sql
-- Scope:
--   1. public.user_ai_credentials (AES-256-GCM encrypted per-user Gemini keys; service_role ONLY)
--   2. public.user_entitlements (modular plan tiers, quotas, future billing placeholders)
--   3. public.user_usage_counters (storage, AI jobs, renders, duration, daily reset)
--   4. public.security_events (server-side security & rate-limit audit trail)
--   5. Atomic server-side quota admission, usage completion & storage sync RPCs
-- Security: Least-privilege grants, zero authenticated access to encrypted secrets,
--           empty search_path SECURITY DEFINER functions.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. ENCRYPTED PER-USER GEMINI CREDENTIALS (SERVER-SIDE SERVICE_ROLE ONLY)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_ai_credentials (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'gemini' CHECK (provider IN ('gemini')),
  encrypted_api_key TEXT NOT NULL,
  key_iv TEXT NOT NULL,
  key_auth_tag TEXT NOT NULL,
  encryption_key_version INTEGER NOT NULL DEFAULT 1 CHECK (encryption_key_version >= 1),
  key_masked_hint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'invalid', 'revoked')),
  last_validated_at TIMESTAMPTZ,
  validation_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.user_ai_credentials ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS update_user_ai_credentials_updated_at ON public.user_ai_credentials;
CREATE TRIGGER update_user_ai_credentials_updated_at
  BEFORE UPDATE ON public.user_ai_credentials
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Zero direct access to encrypted credential records for PUBLIC, anon, and authenticated!
REVOKE ALL ON TABLE public.user_ai_credentials FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_ai_credentials TO service_role;

-- ------------------------------------------------------------------------------
-- 2. MODULAR ENTITLEMENTS & FUTURE SUBSCRIPTION TIERS
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_entitlements (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  plan_tier TEXT NOT NULL DEFAULT 'free' CHECK (plan_tier IN ('free', 'pro', 'enterprise')),
  billing_provider TEXT,
  external_customer_id TEXT,
  external_subscription_id TEXT,
  max_storage_bytes BIGINT NOT NULL DEFAULT 524288000 CHECK (max_storage_bytes > 0),
  max_upload_size_bytes BIGINT NOT NULL DEFAULT 52428800 CHECK (max_upload_size_bytes > 0),
  max_concurrent_jobs INTEGER NOT NULL DEFAULT 2 CHECK (max_concurrent_jobs > 0),
  max_ai_jobs_per_day INTEGER NOT NULL DEFAULT 15 CHECK (max_ai_jobs_per_day > 0),
  max_renders_per_day INTEGER NOT NULL DEFAULT 30 CHECK (max_renders_per_day > 0),
  max_render_duration_seconds INTEGER NOT NULL DEFAULT 180 CHECK (max_render_duration_seconds > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.user_entitlements ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS update_user_entitlements_updated_at ON public.user_entitlements;
CREATE TRIGGER update_user_entitlements_updated_at
  BEFORE UPDATE ON public.user_entitlements
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP POLICY IF EXISTS "Users can view own entitlements" ON public.user_entitlements;
CREATE POLICY "Users can view own entitlements"
  ON public.user_entitlements FOR SELECT
  USING (auth.uid() = user_id);

REVOKE ALL ON TABLE public.user_entitlements FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_entitlements TO authenticated;
GRANT ALL ON TABLE public.user_entitlements TO service_role;

-- ------------------------------------------------------------------------------
-- 3. USAGE COUNTERS & INFRASTRUCTURE CONSUMPTION TRACKING
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_usage_counters (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  period_start DATE NOT NULL DEFAULT CURRENT_DATE,
  uploaded_video_count INTEGER NOT NULL DEFAULT 0 CHECK (uploaded_video_count >= 0),
  total_storage_bytes BIGINT NOT NULL DEFAULT 0 CHECK (total_storage_bytes >= 0),
  ai_jobs_submitted_total INTEGER NOT NULL DEFAULT 0 CHECK (ai_jobs_submitted_total >= 0),
  ai_jobs_submitted_today INTEGER NOT NULL DEFAULT 0 CHECK (ai_jobs_submitted_today >= 0),
  ai_analyses_succeeded INTEGER NOT NULL DEFAULT 0 CHECK (ai_analyses_succeeded >= 0),
  rendered_clips_total INTEGER NOT NULL DEFAULT 0 CHECK (rendered_clips_total >= 0),
  rendered_clips_today INTEGER NOT NULL DEFAULT 0 CHECK (rendered_clips_today >= 0),
  total_rendered_duration_seconds NUMERIC(12, 3) NOT NULL DEFAULT 0 CHECK (total_rendered_duration_seconds >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.user_usage_counters ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS update_user_usage_counters_updated_at ON public.user_usage_counters;
CREATE TRIGGER update_user_usage_counters_updated_at
  BEFORE UPDATE ON public.user_usage_counters
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP POLICY IF EXISTS "Users can view own usage counters" ON public.user_usage_counters;
CREATE POLICY "Users can view own usage counters"
  ON public.user_usage_counters FOR SELECT
  USING (auth.uid() = user_id);

REVOKE ALL ON TABLE public.user_usage_counters FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_usage_counters TO authenticated;
GRANT ALL ON TABLE public.user_usage_counters TO service_role;

-- ------------------------------------------------------------------------------
-- 4. SECURITY & RATE-LIMIT AUDIT LOGS (SERVICE_ROLE ONLY)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.security_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_security_events_user_created ON public.security_events(user_id, created_at DESC);
ALTER TABLE public.security_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.security_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.security_events TO service_role;

-- ------------------------------------------------------------------------------
-- 5. AUTOMATIC PROVISIONING TRIGGER & BACKFILL FOR EXISTING USERS
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_profile_quotas()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.user_entitlements (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.user_usage_counters (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_profile_created_init_entitlements ON public.profiles;
CREATE TRIGGER on_profile_created_init_entitlements
  AFTER INSERT ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_profile_quotas();

INSERT INTO public.user_entitlements (user_id)
SELECT id FROM public.profiles
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO public.user_usage_counters (user_id)
SELECT id FROM public.profiles
ON CONFLICT (user_id) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 6. SERVER-SIDE QUOTA, CONCURRENCY & RATE-LIMIT ADMISSION RPC
-- ------------------------------------------------------------------------------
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

  -- Daily counter reset when UTC calendar date rolls over
  IF v_usage.period_start < CURRENT_DATE THEN
    UPDATE public.user_usage_counters
    SET period_start = CURRENT_DATE,
        ai_jobs_submitted_today = 0,
        rendered_clips_today = 0,
        updated_at = pg_catalog.now()
    WHERE user_id = p_user_id
    RETURNING * INTO v_usage;
  END IF;

  -- Check concurrent active jobs per user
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

  -- Burst rate limit (jobs created in last 60 seconds)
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

  -- Daily quota enforcement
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

  -- Admit worker job atomically
  INSERT INTO public.worker_jobs (
    project_id,
    user_id,
    job_type,
    status,
    progress,
    attempts,
    payload
  ) VALUES (
    p_project_id,
    p_user_id,
    p_job_type,
    'pending',
    0,
    0,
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
-- 7. USAGE COMPLETION & STORAGE RECALCULATION RPCS (SERVICE_ROLE ONLY)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_worker_completion_usage(
  p_user_id pg_catalog.uuid,
  p_job_type pg_catalog.text,
  p_duration_seconds pg_catalog.numeric DEFAULT 0
)
RETURNS pg_catalog.void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.user_usage_counters (user_id)
  VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  IF p_job_type = 'ai_analysis' THEN
    UPDATE public.user_usage_counters
    SET ai_analyses_succeeded = ai_analyses_succeeded + 1,
        updated_at = pg_catalog.now()
    WHERE user_id = p_user_id;
  ELSIF p_job_type = 'ffmpeg_render' THEN
    UPDATE public.user_usage_counters
    SET rendered_clips_total = rendered_clips_total + 1,
        total_rendered_duration_seconds = total_rendered_duration_seconds + GREATEST(0, COALESCE(p_duration_seconds, 0)),
        updated_at = pg_catalog.now()
    WHERE user_id = p_user_id;
  END IF;
END;
$$;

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
  v_count pg_catalog.int4;
  v_bytes pg_catalog.int8;
BEGIN
  SELECT
    pg_catalog.count(*)::pg_catalog.int4,
    COALESCE(pg_catalog.sum(COALESCE(file_size, 0)), 0)::pg_catalog.int8
  INTO v_count, v_bytes
  FROM public.projects
  WHERE user_id = p_user_id
    AND source_type = 'upload'
    AND storage_path IS NOT NULL
    AND storage_path NOT LIKE 'external-url://%';

  INSERT INTO public.user_usage_counters (user_id, uploaded_video_count, total_storage_bytes)
  VALUES (p_user_id, v_count, v_bytes)
  ON CONFLICT (user_id) DO UPDATE
  SET uploaded_video_count = EXCLUDED.uploaded_video_count,
      total_storage_bytes = EXCLUDED.total_storage_bytes,
      updated_at = pg_catalog.now();

  RETURN QUERY SELECT v_count, v_bytes;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_profile_quotas() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admit_worker_job_with_quota(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.jsonb, pg_catalog.int4) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admit_worker_job_with_quota(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.jsonb, pg_catalog.int4) TO service_role;

REVOKE ALL ON FUNCTION public.record_worker_completion_usage(pg_catalog.uuid, pg_catalog.text, pg_catalog.numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_worker_completion_usage(pg_catalog.uuid, pg_catalog.text, pg_catalog.numeric) TO service_role;

REVOKE ALL ON FUNCTION public.sync_user_storage_usage(pg_catalog.uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_user_storage_usage(pg_catalog.uuid) TO service_role;
