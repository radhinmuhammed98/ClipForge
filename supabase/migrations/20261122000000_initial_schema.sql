-- ==============================================================================
-- ClipForge Database Migration: Initial Schema & Row Level Security (RLS)
-- Milestone: M02 (Real Backend Foundation)
-- Tables: profiles, projects, clips, worker_jobs
-- Storage: raw-videos (private bucket with per-user RLS)
-- Safety: Fully idempotent and non-destructive for safe initial and repeated execution
-- ==============================================================================

-- 1. Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ==============================================================================
-- 2. PROFILES TABLE (linked to Supabase auth.users)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  full_name TEXT,
  organization TEXT,
  avatar_url TEXT,
  default_aspect_ratio TEXT NOT NULL DEFAULT '9:16' CHECK (default_aspect_ratio IN ('9:16', '1:1', '16:9')),
  default_workflow TEXT NOT NULL DEFAULT 'review_first' CHECK (default_workflow IN ('review_first', 'auto_render')),
  default_caption_preset TEXT NOT NULL DEFAULT 'hormozi' CHECK (default_caption_preset IN ('hormozi', 'hyper_glow', 'minimalist', 'karaoke_pop')),
  default_language TEXT NOT NULL DEFAULT 'English',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe one-time backfill for any existing auth users created prior to migration execution
INSERT INTO public.profiles (id, email, full_name, avatar_url)
SELECT
  id,
  email,
  COALESCE(raw_user_meta_data->>'full_name', split_part(email, '@', 1)),
  raw_user_meta_data->>'avatar_url'
FROM auth.users
ON CONFLICT (id) DO NOTHING;

-- Automatic profile creation on auth.users sign up
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, full_name, avatar_url)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', pg_catalog.split_part(NEW.email, '@', 1)),
    NEW.raw_user_meta_data->>'avatar_url'
  )
  ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email,
      full_name = COALESCE(EXCLUDED.full_name, public.profiles.full_name),
      updated_at = pg_catalog.now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- Trigger for updating updated_at timestamp
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS update_profiles_updated_at ON public.profiles;
CREATE TRIGGER update_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ==============================================================================
-- 3. PROJECTS TABLE
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('url', 'upload')),
  source_url TEXT,
  storage_path TEXT,
  file_name TEXT,
  file_size BIGINT,
  file_type TEXT,
  source_duration_seconds INTEGER DEFAULT 0,
  thumbnail_url TEXT,
  output_ratio TEXT NOT NULL DEFAULT '9:16' CHECK (output_ratio IN ('9:16', '1:1', '16:9')),
  workflow TEXT NOT NULL DEFAULT 'review_first' CHECK (workflow IN ('review_first', 'auto_render')),
  caption_preset TEXT NOT NULL DEFAULT 'hormozi' CHECK (caption_preset IN ('hormozi', 'hyper_glow', 'minimalist', 'karaoke_pop')),
  target_length TEXT NOT NULL DEFAULT '30_60s' CHECK (target_length IN ('auto', 'under_30s', '30_60s', '60_90s')),
  language TEXT NOT NULL DEFAULT 'English',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft',
    'pending_upload',
    'queued',
    'analyzing',
    'ready_for_review',
    'rendering',
    'completed',
    'failed'
  )),
  upload_status TEXT NOT NULL DEFAULT 'none' CHECK (upload_status IN ('none', 'uploading', 'completed', 'failed')),
  upload_progress INTEGER NOT NULL DEFAULT 0 CHECK (upload_progress BETWEEN 0 AND 100),
  clip_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  tags TEXT[] DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_projects_user_id ON public.projects(user_id);
CREATE INDEX IF NOT EXISTS idx_projects_status ON public.projects(status);
CREATE INDEX IF NOT EXISTS idx_projects_created_at ON public.projects(created_at DESC);

DROP TRIGGER IF EXISTS update_projects_updated_at ON public.projects;
CREATE TRIGGER update_projects_updated_at
  BEFORE UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ==============================================================================
-- 4. CLIPS TABLE
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.clips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary TEXT,
  duration_seconds INTEGER NOT NULL,
  start_time INTEGER NOT NULL,
  end_time INTEGER NOT NULL,
  virality_score INTEGER NOT NULL CHECK (virality_score BETWEEN 0 AND 100),
  hook_reason TEXT,
  aspect_ratio TEXT NOT NULL DEFAULT '9:16' CHECK (aspect_ratio IN ('9:16', '1:1', '16:9')),
  caption_preset TEXT NOT NULL DEFAULT 'hormozi' CHECK (caption_preset IN ('hormozi', 'hyper_glow', 'minimalist', 'karaoke_pop')),
  storage_path TEXT,
  thumbnail_url TEXT,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'rendering', 'exported', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_clips_project_id ON public.clips(project_id);
CREATE INDEX IF NOT EXISTS idx_clips_user_id ON public.clips(user_id);
CREATE INDEX IF NOT EXISTS idx_clips_virality_score ON public.clips(virality_score DESC);

DROP TRIGGER IF EXISTS update_clips_updated_at ON public.clips;
CREATE TRIGGER update_clips_updated_at
  BEFORE UPDATE ON public.clips
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ==============================================================================
-- 5. WORKER JOBS TABLE (Cloud FFmpeg & AI pipeline coordination)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.worker_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  job_type TEXT NOT NULL CHECK (job_type IN ('transcribe', 'ai_analysis', 'ffmpeg_render', 'export')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  worker_node_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_worker_jobs_status ON public.worker_jobs(status);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_project_id ON public.worker_jobs(project_id);

-- ==============================================================================
-- 6. ROW LEVEL SECURITY (RLS) POLICIES
-- ==============================================================================

-- Enable RLS on all tables
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clips ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.worker_jobs ENABLE ROW LEVEL SECURITY;

-- 6.1 Profiles Policies
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile"
  ON public.profiles FOR SELECT
  USING (auth.uid() = id);

DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
CREATE POLICY "Users can update own profile"
  ON public.profiles FOR UPDATE
  USING (auth.uid() = id);

-- 6.2 Projects Policies
DROP POLICY IF EXISTS "Users can view own projects" ON public.projects;
CREATE POLICY "Users can view own projects"
  ON public.projects FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own projects" ON public.projects;
CREATE POLICY "Users can insert own projects"
  ON public.projects FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own projects" ON public.projects;
CREATE POLICY "Users can update own projects"
  ON public.projects FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own projects" ON public.projects;
CREATE POLICY "Users can delete own projects"
  ON public.projects FOR DELETE
  USING (auth.uid() = user_id);

-- 6.3 Clips Policies
DROP POLICY IF EXISTS "Users can view own clips" ON public.clips;
CREATE POLICY "Users can view own clips"
  ON public.clips FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own clips" ON public.clips;
CREATE POLICY "Users can insert own clips"
  ON public.clips FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own clips" ON public.clips;
CREATE POLICY "Users can update own clips"
  ON public.clips FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own clips" ON public.clips;
CREATE POLICY "Users can delete own clips"
  ON public.clips FOR DELETE
  USING (auth.uid() = user_id);

-- 6.4 Worker Jobs Policies
DROP POLICY IF EXISTS "Users can view own worker jobs" ON public.worker_jobs;
CREATE POLICY "Users can view own worker jobs"
  ON public.worker_jobs FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create worker jobs for own projects" ON public.worker_jobs;
CREATE POLICY "Users can create worker jobs for own projects"
  ON public.worker_jobs FOR INSERT
  WITH CHECK (auth.uid() = user_id);

-- ==============================================================================
-- 7. SUPABASE STORAGE BUCKET & RLS POLICIES (Private 'raw-videos' bucket)
-- ==============================================================================

-- Create bucket if storage schema exists
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'raw-videos',
  'raw-videos',
  FALSE,
  2147483648, -- 2 GB limit per file
  ARRAY['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/x-msvideo']
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = 2147483648,
  allowed_mime_types = ARRAY['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/x-msvideo'];

-- Storage RLS: Users can upload files only into their own user_id directory
DROP POLICY IF EXISTS "Users can upload video files into their own folder" ON storage.objects;
CREATE POLICY "Users can upload video files into their own folder"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'raw-videos' AND
    auth.role() = 'authenticated' AND
    (storage.foldername(name))[1] = auth.uid()::text
  );

-- Storage RLS: Users can view/download their own uploaded video files
DROP POLICY IF EXISTS "Users can read own video files" ON storage.objects;
CREATE POLICY "Users can read own video files"
  ON storage.objects FOR SELECT
  USING (
    bucket_id = 'raw-videos' AND
    auth.role() = 'authenticated' AND
    (storage.foldername(name))[1] = auth.uid()::text
  );

-- Storage RLS: Users can delete their own uploaded video files
DROP POLICY IF EXISTS "Users can delete own video files" ON storage.objects;
CREATE POLICY "Users can delete own video files"
  ON storage.objects FOR DELETE
  USING (
    bucket_id = 'raw-videos' AND
    auth.role() = 'authenticated' AND
    (storage.foldername(name))[1] = auth.uid()::text
  );

-- ==============================================================================
-- 8. LEAST-PRIVILEGE TABLE GRANTS FOR SUPABASE ROLES
-- ==============================================================================
-- Grant schema usage to both roles
GRANT USAGE ON SCHEMA public TO anon, authenticated;

-- Role 'anon' (unauthenticated):
-- Read-only SELECT access so PostgREST can evaluate RLS policies (which return 0 rows
-- because auth.uid() is NULL) instead of erroring with 42501 permission denied.
-- ZERO write privileges (NO INSERT, UPDATE, DELETE, or TRUNCATE).
GRANT SELECT ON TABLE public.profiles, public.projects, public.clips, public.worker_jobs TO anon;

-- Role 'authenticated' (logged-in users):
-- Application CRUD privileges only (SELECT, INSERT, UPDATE, DELETE).
-- ZERO administrative privileges (NO TRUNCATE, TRIGGER, or REFERENCES).
-- Row Level Security (RLS) policies strictly enforce that users can only access their own data.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.profiles, public.projects, public.clips, public.worker_jobs TO authenticated;

