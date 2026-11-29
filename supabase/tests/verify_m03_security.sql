-- ==============================================================================
-- ClipForge Security Regression Verification Script: M03 Database Security & Leases
-- File: supabase/tests/verify_m03_security.sql
-- ==============================================================================
-- INSTRUCTIONS FOR EXECUTION:
-- This script contains executable verification blocks designed for the Supabase
-- SQL Editor after applying migration 20261122000002_add_m03_ai_columns.sql.
--
-- STATIC AUDIT SUMMARY (Code & Migration Review):
-- 1. Function search_path: Hardened to empty ('') with fully qualified pg_catalog references.
-- 2. Routine execution: Revoked from PUBLIC, anon, authenticated; granted to service_role.
-- 3. Table privileges: Revoked from PUBLIC and anon; authenticated restricted to least privilege.
-- 4. Worker lease fencing: lease_token UUID and last_heartbeat_at prevent split-brain overwrites.
-- 5. Transactional commit: commit_worker_job_results atomically replaces draft clips & finishes job.
--
-- LIVE EXECUTION CHECKS (Execute below in Supabase SQL Editor):
-- ==============================================================================

DO $$
BEGIN
  RAISE NOTICE '===================================================================';
  RAISE NOTICE 'STARTING CLIPFORGE M03 LIVE DATABASE SECURITY VERIFICATION';
  RAISE NOTICE '===================================================================';
END;
$$;

-- ------------------------------------------------------------------------------
-- CHECK 1: PUBLIC & anon role access to private application tables
-- Verifies that neither PUBLIC pseudo-role nor anon has any direct table privileges.
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_public_privs INTEGER := 0;
  v_anon_privs INTEGER := 0;
BEGIN
  SELECT COUNT(*) INTO v_public_privs
  FROM information_schema.table_privileges
  WHERE grantee = 'PUBLIC'
    AND table_schema = 'public'
    AND table_name IN ('profiles', 'projects', 'clips', 'worker_jobs')
    AND privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');

  SELECT COUNT(*) INTO v_anon_privs
  FROM information_schema.table_privileges
  WHERE grantee = 'anon'
    AND table_schema = 'public'
    AND table_name IN ('profiles', 'projects', 'clips', 'worker_jobs')
    AND privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');

  IF v_public_privs > 0 THEN
    RAISE EXCEPTION 'CHECK 1 FAILED: Role PUBLIC holds % privilege(s) on private tables!', v_public_privs;
  ELSIF v_anon_privs > 0 THEN
    RAISE EXCEPTION 'CHECK 1 FAILED: Role anon holds % privilege(s) on private tables!', v_anon_privs;
  ELSE
    RAISE NOTICE 'CHECK 1 PASSED: Zero table privileges granted to PUBLIC or anon on private tables.';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- CHECK 2: Queue function execution privileges
-- Verifies claim_next_worker_job, heartbeat_worker_job, recover_stale_worker_jobs,
-- and commit_worker_job_results cannot be executed by PUBLIC, anon, or authenticated.
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_untrusted_grants INTEGER := 0;
BEGIN
  SELECT COUNT(*) INTO v_untrusted_grants
  FROM information_schema.routine_privileges
  WHERE routine_schema = 'public'
    AND routine_name IN ('claim_next_worker_job', 'heartbeat_worker_job', 'recover_stale_worker_jobs', 'commit_worker_job_results')
    AND grantee IN ('PUBLIC', 'anon', 'authenticated')
    AND privilege_type = 'EXECUTE';

  IF v_untrusted_grants > 0 THEN
    RAISE EXCEPTION 'CHECK 2 FAILED: Untrusted execution grants found on queue functions (% grants)!', v_untrusted_grants;
  ELSE
    RAISE NOTICE 'CHECK 2 PASSED: Queue functions are strictly inaccessible to PUBLIC, anon, and authenticated.';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- CHECK 3: Service-role routine execution privileges
-- Verifies service_role holds execute permissions on all 4 queue management routines.
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_claim_ok BOOLEAN;
  v_heartbeat_ok BOOLEAN;
  v_recover_ok BOOLEAN;
  v_commit_ok BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.routine_privileges
    WHERE routine_schema = 'public'
      AND routine_name = 'claim_next_worker_job'
      AND grantee = 'service_role'
      AND privilege_type = 'EXECUTE'
  ) INTO v_claim_ok;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.routine_privileges
    WHERE routine_schema = 'public'
      AND routine_name = 'heartbeat_worker_job'
      AND grantee = 'service_role'
      AND privilege_type = 'EXECUTE'
  ) INTO v_heartbeat_ok;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.routine_privileges
    WHERE routine_schema = 'public'
      AND routine_name = 'recover_stale_worker_jobs'
      AND grantee = 'service_role'
      AND privilege_type = 'EXECUTE'
  ) INTO v_recover_ok;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.routine_privileges
    WHERE routine_schema = 'public'
      AND routine_name = 'commit_worker_job_results'
      AND grantee = 'service_role'
      AND privilege_type = 'EXECUTE'
  ) INTO v_commit_ok;

  IF NOT (v_claim_ok AND v_heartbeat_ok AND v_recover_ok AND v_commit_ok) THEN
    RAISE EXCEPTION 'CHECK 3 FAILED: service_role lacks EXECUTE on one or more queue routines!';
  ELSE
    RAISE NOTICE 'CHECK 3 PASSED: service_role holds EXECUTE on claim, heartbeat, recovery, and commit routines.';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- CHECK 4: Authenticated role table privileges on worker_jobs
-- Verifies authenticated has SELECT only (no INSERT, UPDATE, DELETE).
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_write_privs INTEGER := 0;
  v_has_select BOOLEAN := false;
BEGIN
  SELECT COUNT(*) INTO v_write_privs
  FROM information_schema.table_privileges
  WHERE grantee = 'authenticated'
    AND table_schema = 'public'
    AND table_name = 'worker_jobs'
    AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');

  SELECT EXISTS (
    SELECT 1 FROM information_schema.table_privileges
    WHERE grantee = 'authenticated'
      AND table_schema = 'public'
      AND table_name = 'worker_jobs'
      AND privilege_type = 'SELECT'
  ) INTO v_has_select;

  IF v_write_privs > 0 THEN
    RAISE EXCEPTION 'CHECK 4 FAILED: Authenticated role has write privileges (% found) on worker_jobs!', v_write_privs;
  ELSIF NOT v_has_select THEN
    RAISE EXCEPTION 'CHECK 4 FAILED: Authenticated role lacks SELECT privilege on worker_jobs!';
  ELSE
    RAISE NOTICE 'CHECK 4 PASSED: Authenticated role has strictly SELECT privileges on worker_jobs.';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- CHECK 5: RLS policy verification on worker_jobs
-- Verifies that NO write policies (INSERT/UPDATE/DELETE) exist for authenticated users.
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_write_policies INTEGER := 0;
  v_select_policy_ok BOOLEAN := false;
BEGIN
  SELECT COUNT(*) INTO v_write_policies
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'worker_jobs'
    AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL');

  SELECT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'worker_jobs'
      AND cmd = 'SELECT'
      AND policyname = 'Users can view own worker jobs'
  ) INTO v_select_policy_ok;

  IF v_write_policies > 0 THEN
    RAISE EXCEPTION 'CHECK 5 FAILED: Found % active write policies on worker_jobs!', v_write_policies;
  ELSIF NOT v_select_policy_ok THEN
    RAISE EXCEPTION 'CHECK 5 FAILED: SELECT policy "Users can view own worker jobs" is missing!';
  ELSE
    RAISE NOTICE 'CHECK 5 PASSED: RLS policies on worker_jobs allow SELECT only (zero write policies).';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- CHECK 6: Function search_path configuration
-- Verifies all queue functions have search_path explicitly set to empty ('').
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_func_record RECORD;
  v_has_empty_path BOOLEAN;
BEGIN
  FOR v_func_record IN
    SELECT p.proname, p.proconfig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('claim_next_worker_job', 'heartbeat_worker_job', 'recover_stale_worker_jobs', 'commit_worker_job_results')
  LOOP
    v_has_empty_path := (v_func_record.proconfig IS NOT NULL AND 'search_path=' = ANY(v_func_record.proconfig));
    IF NOT v_has_empty_path THEN
      RAISE EXCEPTION 'CHECK 6 FAILED: Routine % does not have empty search_path (SET search_path = "")!', v_func_record.proname;
    END IF;
  END LOOP;

  RAISE NOTICE 'CHECK 6 PASSED: All queue routines enforce strict empty search_path (SET search_path = "").';
END;
$$;

-- ------------------------------------------------------------------------------
-- CHECK 7: Frontend required table permissions
-- Verifies authenticated users retain required permissions on projects, clips, and profiles.
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_proj_ok BOOLEAN;
  v_clip_ok BOOLEAN;
  v_prof_ok BOOLEAN;
BEGIN
  SELECT (COUNT(*) = 4) INTO v_proj_ok
  FROM information_schema.table_privileges
  WHERE grantee = 'authenticated'
    AND table_schema = 'public'
    AND table_name = 'projects'
    AND privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE');

  SELECT (COUNT(*) = 3) INTO v_clip_ok
  FROM information_schema.table_privileges
  WHERE grantee = 'authenticated'
    AND table_schema = 'public'
    AND table_name = 'clips'
    AND privilege_type IN ('SELECT', 'UPDATE', 'DELETE');

  SELECT (COUNT(*) = 2) INTO v_prof_ok
  FROM information_schema.table_privileges
  WHERE grantee = 'authenticated'
    AND table_schema = 'public'
    AND table_name = 'profiles'
    AND privilege_type IN ('SELECT', 'UPDATE');

  IF NOT (v_proj_ok AND v_clip_ok AND v_prof_ok) THEN
    RAISE EXCEPTION 'CHECK 7 FAILED: Frontend application tables lack expected least-privilege permissions!';
  ELSE
    RAISE NOTICE 'CHECK 7 PASSED: Frontend application permissions on projects, clips, and profiles intact.';
  END IF;
END;
$$;

DO $$
BEGIN
  RAISE NOTICE '===================================================================';
  RAISE NOTICE 'ALL 7 SECURITY CHECKS PASSED: DATABASE SECURITY MODEL FULLY HARDENED';
  RAISE NOTICE '===================================================================';
END;
$$;
