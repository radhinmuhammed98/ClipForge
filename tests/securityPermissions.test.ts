import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('M03 Database Security, Worker Leases & Fencing Tests', () => {
  const migrationPath = path.resolve(__dirname, '../supabase/migrations/20261122000002_add_m03_ai_columns.sql');
  const migrationContent = fs.readFileSync(migrationPath, 'utf-8');
  const workerPath = path.resolve(__dirname, '../server/aiWorker.js');
  const workerContent = fs.readFileSync(workerPath, 'utf-8');

  it('1. verifies all 4 queue SECURITY DEFINER functions enforce empty search_path', () => {
    // All 4 routines must declare SET search_path = ''
    expect(migrationContent).toContain('CREATE OR REPLACE FUNCTION public.claim_next_worker_job');
    expect(migrationContent).toContain('CREATE OR REPLACE FUNCTION public.heartbeat_worker_job');
    expect(migrationContent).toContain('CREATE OR REPLACE FUNCTION public.recover_stale_worker_jobs');
    expect(migrationContent).toContain('CREATE OR REPLACE FUNCTION public.commit_worker_job_results');

    const matches = migrationContent.match(/SET search_path\s*=\s*''/g);
    expect(matches).not.toBeNull();
    // At least 4 for the 4 functions
    expect(matches?.length).toBeGreaterThanOrEqual(4);
  });

  it('2. verifies queue functions revoke execute from PUBLIC, anon, and authenticated', () => {
    expect(migrationContent).toContain(
      'REVOKE ALL ON FUNCTION public.claim_next_worker_job(pg_catalog.text) FROM PUBLIC, anon, authenticated;'
    );
    expect(migrationContent).toContain(
      'REVOKE ALL ON FUNCTION public.heartbeat_worker_job(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) FROM PUBLIC, anon, authenticated;'
    );
    expect(migrationContent).toContain(
      'REVOKE ALL ON FUNCTION public.recover_stale_worker_jobs(pg_catalog.int4) FROM PUBLIC, anon, authenticated;'
    );
    expect(migrationContent).toContain(
      'REVOKE ALL ON FUNCTION public.commit_worker_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.jsonb, pg_catalog.jsonb, pg_catalog.int4) FROM PUBLIC, anon, authenticated;'
    );
  });

  it('3. verifies queue functions grant execute ONLY to service_role', () => {
    expect(migrationContent).toContain(
      'GRANT EXECUTE ON FUNCTION public.claim_next_worker_job(pg_catalog.text) TO service_role;'
    );
    expect(migrationContent).toContain(
      'GRANT EXECUTE ON FUNCTION public.heartbeat_worker_job(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) TO service_role;'
    );
    expect(migrationContent).toContain(
      'GRANT EXECUTE ON FUNCTION public.recover_stale_worker_jobs(pg_catalog.int4) TO service_role;'
    );
    expect(migrationContent).toContain(
      'GRANT EXECUTE ON FUNCTION public.commit_worker_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.jsonb, pg_catalog.jsonb, pg_catalog.int4) TO service_role;'
    );
    // Must NOT grant execute to authenticated or anon
    expect(migrationContent).not.toMatch(/GRANT EXECUTE ON FUNCTION .* TO .*(authenticated|anon)/i);
  });

  it('4. verifies PUBLIC and anon roles have zero table privileges on private application tables', () => {
    expect(migrationContent).toContain(
      'REVOKE ALL ON TABLE public.profiles, public.projects, public.clips, public.worker_jobs FROM PUBLIC, anon;'
    );
  });

  it('5. verifies no broad schema-level revocation is present (preserves Supabase defaults)', () => {
    expect(migrationContent).not.toContain('REVOKE ALL ON SCHEMA public FROM PUBLIC;');
    expect(migrationContent).toContain('GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;');
  });

  it('6. verifies authenticated role has ONLY SELECT on worker_jobs (no write access)', () => {
    expect(migrationContent).toContain(
      'REVOKE ALL ON TABLE public.worker_jobs FROM authenticated;'
    );
    expect(migrationContent).toContain(
      'GRANT SELECT ON TABLE public.worker_jobs TO authenticated;'
    );
    // Drops any previous user INSERT policy
    expect(migrationContent).toContain(
      'DROP POLICY IF EXISTS "Users can create worker jobs for own projects" ON public.worker_jobs;'
    );
    // Must NOT grant insert, update, or delete on worker_jobs to authenticated
    expect(migrationContent).not.toMatch(/GRANT.*(INSERT|UPDATE|DELETE).*ON TABLE public\.worker_jobs TO authenticated/i);
  });

  it('7. verifies worker implements real heartbeat cancellation via AbortController', () => {
    expect(workerContent).toContain('new AbortController()');
    expect(workerContent).toContain('signal: abortController.signal');
    expect(workerContent).toContain('abortController.abort(');
    expect(workerContent).toContain('clearInterval(heartbeatTimer)');
  });

  it('8. verifies worker invokes atomic commit_worker_job_results RPC', () => {
    expect(workerContent).toContain("commit_worker_job_results");
    expect(workerContent).toContain("p_lease_token: leaseToken");
  });

  it('9. verifies frontend ProjectService does not perform direct write operations to worker_jobs', () => {
    const projectServicePath = path.resolve(__dirname, '../src/services/projectService.ts');
    const projectServiceContent = fs.readFileSync(projectServicePath, 'utf-8');

    // Browser client must not insert or update worker_jobs directly
    expect(projectServiceContent).not.toContain(".from('worker_jobs').insert");
    expect(projectServiceContent).not.toContain(".from('worker_jobs').update");
    expect(projectServiceContent).not.toContain(".from('worker_jobs').delete");
  });

  it('10. verifies no sensitive server secrets are present in client .env or bundle', () => {
    const envPath = path.resolve(__dirname, '../.env');
    if (fs.existsSync(envPath)) {
      const envContent = fs.readFileSync(envPath, 'utf-8');
      expect(envContent).not.toContain('GEMINI_API_KEY');
      expect(envContent).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
      expect(envContent).not.toContain('OPENROUTER_API_KEY');
    }
  });

  it('11. verifies unsafe client-side fallback operations are removed from worker daemon', () => {
    // aiWorker must not fall back to uncoordinated client-side delete/insert if RPC fails
    expect(workerContent).not.toContain(".from('clips').delete().eq('project_id'");
    expect(workerContent).toContain('Atomic database commit failed via commit_worker_job_results RPC');
  });

  it('12. verifies manual CLI mode validates project and uses genuine project owner user_id', () => {
    // Must NOT contain dummy zero UUID
    expect(workerContent).not.toContain("'00000000-0000-0000-0000-000000000000'");
    // Must query project first and use project.user_id
    expect(workerContent).toContain("user_id: project.user_id");
  });

  it('13. verifies Edge Function validates UUID format and protects active jobs from duplicate queueing', () => {
    const edgeFuncPath = path.resolve(__dirname, '../supabase/functions/process-video-ai/index.ts');
    const edgeFuncContent = fs.readFileSync(edgeFuncPath, 'utf-8');

    expect(edgeFuncContent).toContain('UUID_REGEX');
    expect(edgeFuncContent).toContain("existingJob.status === 'processing'");
    expect(edgeFuncContent).toContain("existingJob.status === 'pending'");
    expect(edgeFuncContent).toContain('AI analysis job is already');
  });

  it('14. verifies migration 0002 upgrades clip timestamps to NUMERIC(10, 3) for millisecond precision', () => {
    expect(migrationContent).toContain('ALTER COLUMN start_time TYPE pg_catalog.numeric(10, 3)');
    expect(migrationContent).toContain('ALTER COLUMN end_time TYPE pg_catalog.numeric(10, 3)');
    expect(migrationContent).toContain('ALTER COLUMN duration_seconds TYPE pg_catalog.numeric(10, 3)');
  });

  it('15. verifies commit_worker_job_results validates JSONB array and rejects empty clip arrays', () => {
    expect(migrationContent).toContain("pg_catalog.jsonb_typeof(p_clips) <> 'array'");
    expect(migrationContent).toContain('v_clip_count = 0');
    expect(migrationContent).toContain('RETURN false;');
  });
});
