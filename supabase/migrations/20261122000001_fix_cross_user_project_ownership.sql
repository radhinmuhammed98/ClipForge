-- ==============================================================================
-- ClipForge Database Migration: Fix Cross-User Project Ownership
-- Migration: 20261122000001_fix_cross_user_project_ownership.sql
-- Milestone: M02 Security Remediation
-- Security Fix: Prevent cross-user project ownership vulnerability (IDOR)
--               by validating that the referenced project_id belongs to auth.uid()
-- ==============================================================================

-- 1. Replace clips INSERT policy: Require both clip ownership and parent project ownership
DROP POLICY IF EXISTS "Users can insert own clips" ON public.clips;
CREATE POLICY "Users can insert own clips"
  ON public.clips FOR INSERT
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.projects
      WHERE projects.id = project_id
        AND projects.user_id = auth.uid()
    )
  );

-- 2. Replace clips UPDATE policy: Prevent reassigning a clip to another user's project
DROP POLICY IF EXISTS "Users can update own clips" ON public.clips;
CREATE POLICY "Users can update own clips"
  ON public.clips FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.projects
      WHERE projects.id = project_id
        AND projects.user_id = auth.uid()
    )
  );

-- 3. Replace worker_jobs INSERT policy: Ensure worker jobs can only target projects owned by the user
DROP POLICY IF EXISTS "Users can create worker jobs for own projects" ON public.worker_jobs;
CREATE POLICY "Users can create worker jobs for own projects"
  ON public.worker_jobs FOR INSERT
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.projects
      WHERE projects.id = project_id
        AND projects.user_id = auth.uid()
    )
  );
