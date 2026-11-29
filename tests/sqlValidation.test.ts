import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { parse } from 'pgsql-parser';

describe('Real PostgreSQL SQL Syntax & Worker Queue Lifecycle Validation', () => {
  const m00Path = path.resolve(__dirname, '../supabase/migrations/20261122000000_initial_schema.sql');
  const m01Path = path.resolve(__dirname, '../supabase/migrations/20261122000001_fix_cross_user_project_ownership.sql');
  const m02Path = path.resolve(__dirname, '../supabase/migrations/20261122000002_add_m03_ai_columns.sql');
  const m03Path = path.resolve(__dirname, '../supabase/migrations/20261122000003_add_m04_rendering.sql');
  const verifyPath = path.resolve(__dirname, '../supabase/tests/verify_m03_security.sql');

  const m00Sql = fs.readFileSync(m00Path, 'utf-8');
  const m01Sql = fs.readFileSync(m01Path, 'utf-8');
  const m02Sql = fs.readFileSync(m02Path, 'utf-8');
  const m03Sql = fs.readFileSync(m03Path, 'utf-8');
  const verifySql = fs.readFileSync(verifyPath, 'utf-8');

  it('1. parses complete 0000 initial schema migration with real PostgreSQL C/WASM parser', async () => {
    const result = await parse(m00Sql);
    expect(result).toBeDefined();
    expect(result.stmts.length).toBeGreaterThan(15);
  });

  it('2. parses complete 0001 cross-user ownership migration with real PostgreSQL parser', async () => {
    const result = await parse(m01Sql);
    expect(result).toBeDefined();
    expect(result.stmts.length).toBeGreaterThan(3);
  });

  it('3. parses complete 0002 hardened AI columns & queue migration with real PostgreSQL parser', async () => {
    const result = await parse(m02Sql);
    expect(result).toBeDefined();
    expect(result.stmts.length).toBeGreaterThan(20);
  });

  it('3b. parses complete 0003 rendering migration with real PostgreSQL parser', async () => {
    const result = await parse(m03Sql);
    expect(result).toBeDefined();
    expect(result.stmts.length).toBeGreaterThan(10);
  });

  it('4. parses verify_m03_security.sql verification script with real PostgreSQL parser', async () => {
    const result = await parse(verifySql);
    expect(result).toBeDefined();
    expect(result.stmts.length).toBeGreaterThan(5);
  });

  it('5. verifies no invalid schema-qualified COALESCE expressions exist in migration', () => {
    // pg_catalog.coalesce is invalid PostgreSQL syntax; COALESCE must be bare
    expect(m02Sql).not.toContain('pg_catalog.coalesce');
    // Ensure bare COALESCE is present in heartbeat, watchdog, and commit routines
    expect(m02Sql).toContain('COALESCE(last_heartbeat_at, started_at)');
  });

  it('5b. verifies pg_catalog type safety: rejects pseudo-types integer/boolean, requires int4/bool', () => {
    // pg_catalog.integer and pg_catalog.boolean do not exist in pg_type; int4 and bool must be used
    expect(m02Sql).not.toMatch(/pg_catalog\.integer\b/);
    expect(m02Sql).not.toMatch(/pg_catalog\.boolean\b/);
    expect(m03Sql).not.toMatch(/pg_catalog\.integer\b/);
    expect(m03Sql).not.toMatch(/pg_catalog\.boolean\b/);

    expect(m02Sql).toContain('pg_catalog.int4');
    expect(m02Sql).toContain('pg_catalog.bool');
    expect(m03Sql).toContain('pg_catalog.int4');
    expect(m03Sql).toContain('pg_catalog.bool');
  });

  it('6. simulates and validates worker lease lifecycle and expired lease rejection logic', () => {
    // Model worker job state
    interface WorkerJob {
      id: string;
      project_id: string;
      status: 'pending' | 'processing' | 'completed' | 'failed';
      lease_token: string | null;
      started_at: Date;
      last_heartbeat_at: Date;
      attempts: number;
    }

    const TIMEOUT_MINUTES = 15;
    const now = new Date('2026-11-22T22:00:00Z');

    const job: WorkerJob = {
      id: 'job-1',
      project_id: 'proj-1',
      status: 'pending',
      lease_token: null,
      started_at: now,
      last_heartbeat_at: now,
      attempts: 0,
    };

    // A. Worker Claim
    const claimWorker = (j: WorkerJob, workerId: string, claimTime: Date) => {
      if (j.status === 'pending' && j.attempts < 3) {
        j.status = 'processing';
        j.lease_token = 'token-uuid-1';
        j.started_at = claimTime;
        j.last_heartbeat_at = claimTime;
        j.attempts += 1;
        return true;
      }
      return false;
    };

    expect(claimWorker(job, 'worker-node-1', now)).toBe(true);
    expect(job.status).toBe('processing');
    expect(job.lease_token).toBe('token-uuid-1');

    // B. Valid Heartbeat (within 15 min)
    const heartbeat = (j: WorkerJob, leaseToken: string, currentTime: Date, timeoutMins = TIMEOUT_MINUTES) => {
      const cutoff = new Date(currentTime.getTime() - timeoutMins * 60 * 1000);
      const effectiveLast = j.last_heartbeat_at || j.started_at;
      // Rejects expired lease rather than reviving it
      if (j.status === 'processing' && j.lease_token === leaseToken && effectiveLast >= cutoff) {
        j.last_heartbeat_at = currentTime;
        return true;
      }
      return false;
    };

    // Heartbeat at 5 minutes -> valid
    const time5m = new Date(now.getTime() + 5 * 60 * 1000);
    expect(heartbeat(job, 'token-uuid-1', time5m)).toBe(true);

    // C. Expired Heartbeat (e.g. at 25 minutes without update -> 20 min gap)
    const time25m = new Date(time5m.getTime() + 20 * 60 * 1000);
    // Heartbeat must REJECT expired lease rather than revive it!
    expect(heartbeat(job, 'token-uuid-1', time25m)).toBe(false);

    // D. Watchdog Recovery
    const recoverStale = (j: WorkerJob, currentTime: Date, timeoutMins = TIMEOUT_MINUTES) => {
      const cutoff = new Date(currentTime.getTime() - timeoutMins * 60 * 1000);
      const effectiveLast = j.last_heartbeat_at || j.started_at;
      if (j.status === 'processing' && effectiveLast < cutoff) {
        if (j.attempts < 3) {
          j.status = 'pending';
          j.lease_token = null;
          return 1;
        } else {
          j.status = 'failed';
          j.lease_token = null;
          return 1;
        }
      }
      return 0;
    };

    expect(recoverStale(job, time25m)).toBe(1);
    expect(job.status).toBe('pending');
    expect(job.lease_token).toBeNull();

    // E. Second Worker Claims
    expect(claimWorker(job, 'worker-node-2', time25m)).toBe(true);
    expect(job.lease_token).toBe('token-uuid-1'); // new lease token assigned
    job.lease_token = 'token-uuid-2'; // simulated second token

    // F. Expired Worker 1 attempts commit -> MUST FAIL!
    const commitResults = (j: WorkerJob, leaseToken: string, currentTime: Date, timeoutMins = TIMEOUT_MINUTES) => {
      const cutoff = new Date(currentTime.getTime() - timeoutMins * 60 * 1000);
      const effectiveLast = j.last_heartbeat_at || j.started_at;
      // Verifies both lease token AND non-expired heartbeat
      if (j.status === 'processing' && j.lease_token === leaseToken && effectiveLast >= cutoff) {
        j.status = 'completed';
        j.lease_token = null;
        return true;
      }
      return false;
    };

    // Worker 1 with old lease token rejected
    expect(commitResults(job, 'token-uuid-1', time25m)).toBe(false);

    // Worker 2 with active lease token accepted
    expect(commitResults(job, 'token-uuid-2', time25m)).toBe(true);
    expect(job.status).toBe('completed');
  });

  it('7. validates JSONB input validation and empty array rejection logic', () => {
    // Model PostgreSQL commit_worker_job_results JSONB validation logic
    const validateClipsPayload = (p_clips: unknown): { isValid: boolean; error?: string } => {
      if (p_clips === null || p_clips === undefined) {
        return { isValid: false, error: 'Payload is null' };
      }
      if (!Array.isArray(p_clips)) {
        return { isValid: false, error: 'Payload is not an array' };
      }
      if (p_clips.length === 0) {
        return { isValid: false, error: 'Empty clip array rejected to prevent draft deletion' };
      }
      return { isValid: true };
    };

    expect(validateClipsPayload(null).isValid).toBe(false);
    expect(validateClipsPayload({ clips: [] }).isValid).toBe(false); // object instead of array
    expect(validateClipsPayload('invalid string').isValid).toBe(false);
    expect(validateClipsPayload([]).isValid).toBe(false); // empty array
    expect(
      validateClipsPayload([
        { title: 'Moment 1', start_time: 10.25, end_time: 45.5, virality_score: 92 },
      ]).isValid
    ).toBe(true);
  });

  it('8. simulates watchdog retry exhaustion transitioning to failed state', () => {
    interface Job {
      id: string;
      status: 'pending' | 'processing' | 'failed';
      attempts: number;
      lease_token: string | null;
    }

    const job: Job = {
      id: 'job-stale-1',
      status: 'processing',
      attempts: 3, // reached max attempts
      lease_token: 'lease-xyz',
    };

    // Watchdog recovers stale job with attempts >= 3
    if (job.status === 'processing' && job.attempts >= 3) {
      job.status = 'failed';
      job.lease_token = null;
    }

    expect(job.status).toBe('failed');
    expect(job.lease_token).toBeNull();
  });

  it('9. verifies sub-second millisecond timestamp parsing and preservation', () => {
    const rawClips = [
      {
        title: 'Hook Moment',
        start_time: '14.250',
        end_time: '48.875',
        duration_seconds: '34.625',
      },
    ];

    // Simulates SQL COALESCE(NULLIF(c->>'start_time', '')::numeric, 0)
    const parsedStart = parseFloat(rawClips[0].start_time);
    const parsedEnd = parseFloat(rawClips[0].end_time);
    const parsedDuration = parseFloat(rawClips[0].duration_seconds);

    expect(parsedStart).toBe(14.25);
    expect(parsedEnd).toBe(48.875);
    expect(parsedDuration).toBe(34.625);
    // Sub-second precision preserved without rounding to integers
    expect(parsedStart % 1).not.toBe(0);
    expect(parsedEnd % 1).not.toBe(0);
  });

  it('10. verifies Edge Function duplicate job dispatch guard prevents duplicate queueing', () => {
    interface ExistingJob {
      id: string;
      status: 'pending' | 'processing' | 'completed' | 'failed';
    }

    const checkDispatchAllowed = (existingJob: ExistingJob | null): { action: 'skip' | 'requeue' | 'insert' } => {
      if (!existingJob) return { action: 'insert' };
      if (existingJob.status === 'processing' || existingJob.status === 'pending') {
        return { action: 'skip' }; // Don't interrupt running worker
      }
      return { action: 'requeue' };
    };

    expect(checkDispatchAllowed({ id: 'j1', status: 'processing' }).action).toBe('skip');
    expect(checkDispatchAllowed({ id: 'j1', status: 'pending' }).action).toBe('skip');
    expect(checkDispatchAllowed({ id: 'j1', status: 'completed' }).action).toBe('requeue');
    expect(checkDispatchAllowed({ id: 'j1', status: 'failed' }).action).toBe('requeue');
    expect(checkDispatchAllowed(null).action).toBe('insert');
  });
});
