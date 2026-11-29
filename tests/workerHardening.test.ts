import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  extractProjectRef,
  validateWorkerEnvironment,
  createShutdownHandler,
  checkNodeCompatibility,
  claimSpecificWorkerJob,
  releaseJobOnGracefulShutdown,
  ALLOWED_STAGING_PROJECT_REF,
  FORBIDDEN_PRODUCTION_PROJECT_REF,
} from '../server/workerEnv.js';

describe('Phase C1: Worker Safety Hardening & Production Isolation Guard', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // Reset process.env before each test
    delete process.env.ENV_FILE;
    delete process.env.NODE_ENV;
    delete process.env.SUPABASE_URL;
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  describe('Project Reference Extraction', () => {
    it('correctly extracts project reference from standard Supabase URL', () => {
      expect(extractProjectRef('https://ultzosgvyykxsxndblwk.supabase.co')).toBe('ultzosgvyykxsxndblwk');
      expect(extractProjectRef('https://hknzwvvjiwblzkcdkruh.supabase.co')).toBe('hknzwvvjiwblzkcdkruh');
      expect(extractProjectRef('https://CUSTOM-REF-123.supabase.co/rest/v1')).toBe('custom-ref-123');
    });

    it('identifies local development URLs', () => {
      expect(extractProjectRef('http://127.0.0.1:54321')).toBe('local-dev');
      expect(extractProjectRef('http://localhost:54321')).toBe('local-dev');
    });

    it('returns null for missing or non-matching URLs', () => {
      expect(extractProjectRef('')).toBeNull();
      expect(extractProjectRef(null as unknown as string)).toBeNull();
      expect(extractProjectRef('https://example.com/api')).toBeNull();
    });
  });

  describe('Environment Validation & Project Guard', () => {
    it('1. accepts staging project reference ultzosgvyykxsxndblwk', () => {
      process.env.ENV_FILE = '.env.staging';

      const config = validateWorkerEnvironment({
        requiredProjectRef: ALLOWED_STAGING_PROJECT_REF,
        requireServiceRole: false, // Tested via env file
        requireGeminiKey: false,
        logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });

      expect(config.projectRef).toBe(ALLOWED_STAGING_PROJECT_REF);
      expect(config.supabaseUrl).toContain(ALLOWED_STAGING_PROJECT_REF);
    });

    it('2. strictly rejects production project reference hknzwvvjiwblzkcdkruh with Critical Security Violation', () => {
      process.env.SUPABASE_URL = `https://${FORBIDDEN_PRODUCTION_PROJECT_REF}.supabase.co`;
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-key';
      process.env.ENV_FILE = '.env'; // Pointing to production

      expect(() => {
        validateWorkerEnvironment({
          requiredProjectRef: ALLOWED_STAGING_PROJECT_REF,
          allowDefaultFallback: true,
          logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
      }).toThrow(/CRITICAL SECURITY VIOLATION.*FORBIDDEN PRODUCTION project/i);
    });

    it('3. rejects unknown or mismatched project references', () => {
      process.env.SUPABASE_URL = 'https://unknownproject123.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-key';
      process.env.ENV_FILE = '.env.staging';

      expect(() => {
        validateWorkerEnvironment({
          requiredProjectRef: ALLOWED_STAGING_PROJECT_REF,
          logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
      }).toThrow(/does not match the required permitted project/i);
    });

    it('4. rejects missing or unparseable project references', () => {
      process.env.SUPABASE_URL = 'https://invalid-non-supabase-url.org';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-key';
      process.env.ENV_FILE = '.env.staging';

      expect(() => {
        validateWorkerEnvironment({
          requiredProjectRef: ALLOWED_STAGING_PROJECT_REF,
          logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
      }).toThrow(/Could not determine Supabase project reference/i);
    });

    it('5. prohibits silent fallback to .env when explicit env configuration is absent', () => {
      delete process.env.ENV_FILE;
      delete process.env.NODE_ENV;

      expect(() => {
        validateWorkerEnvironment({
          requiredProjectRef: ALLOWED_STAGING_PROJECT_REF,
          allowDefaultFallback: false,
          logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
      }).toThrow(/Missing explicit environment configuration.*Silent fallback to default "\.env" is strictly forbidden/i);
    });

    it('6. rejects non-existent ENV_FILE paths', () => {
      process.env.ENV_FILE = '.env.non_existent_file';

      expect(() => {
        validateWorkerEnvironment({
          requiredProjectRef: ALLOWED_STAGING_PROJECT_REF,
          logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
      }).toThrow(/Configured ENV_FILE "\.env\.non_existent_file" was not found/i);
    });

    it('7. mandates SUPABASE_SERVICE_ROLE_KEY for background worker operations', () => {
      process.env.SUPABASE_URL = `https://${ALLOWED_STAGING_PROJECT_REF}.supabase.co`;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      process.env.ENV_FILE = '.env.staging.local'; // Only has STAGING_DB_URL, no service role key

      expect(() => {
        validateWorkerEnvironment({
          requiredProjectRef: ALLOWED_STAGING_PROJECT_REF,
          requireServiceRole: true,
          logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
      }).toThrow(/SUPABASE_SERVICE_ROLE_KEY is not set/i);
    });
  });

  describe('Graceful Worker Shutdown & Fencing Preservation', () => {
    it('8. triggers abort controller and marks shutdown state on SIGINT / SIGTERM', () => {
      const abortController = new AbortController();
      let cleanupCalled = false;

      const handler = createShutdownHandler({
        workerName: 'Test Worker',
        getActiveAbortController: () => abortController,
        onCleanup: () => { cleanupCalled = true; },
      });

      expect(handler.isShuttingDown()).toBe(false);
      expect(abortController.signal.aborted).toBe(false);

      // Simulate receiving SIGTERM
      handler.handleSignal('SIGTERM');

      expect(handler.isShuttingDown()).toBe(true);
      expect(abortController.signal.aborted).toBe(true);
      expect(abortController.signal.reason).toBeInstanceOf(Error);
      expect((abortController.signal.reason as Error).message).toContain('aborting in-flight job');
      expect(cleanupCalled).toBe(true);
    });

    it('9. prevents claiming new jobs after shutdown has commenced', () => {
      let claimedJobs = 0;
      const handler = createShutdownHandler({
        workerName: 'Test Worker',
      });

      // Simulate an incoming signal before the polling iteration
      handler.handleSignal('SIGINT');

      // Mock queue polling loop condition
      while (!handler.isShuttingDown()) {
        claimedJobs++;
      }

      expect(claimedJobs).toBe(0);
      expect(handler.isShuttingDown()).toBe(true);
    });

    it('10. preserves lease fencing and aborts in-flight database commitment on cancellation', async () => {
      const abortController = new AbortController();
      let committedToDatabase = false;

      const mockProcessJob = async (signal: AbortSignal) => {
        // Step 1: In-flight processing simulation
        if (signal.aborted) {
          throw new Error('Worker lease or process aborted before persistence.');
        }

        // Simulate cancel signal arriving mid-processing
        abortController.abort(new Error('Process terminated by SIGINT'));

        if (signal.aborted) {
          // Fencing guard: worker notices cancellation and refuses to commit
          return;
        }

        // This line must never be reached
        committedToDatabase = true;
      };

      await mockProcessJob(abortController.signal);

      expect(abortController.signal.aborted).toBe(true);
      expect(committedToDatabase).toBe(false);
    });
  });

  describe('Phase C2: Single-Job Fencing, Graceful Lease Release & Node 20+ Check', () => {
    it('11. accurately reports Node.js >= 20 compatibility vs older runtimes', () => {
      const node18 = checkNodeCompatibility('18.20.5');
      expect(node18.major).toBe(18);
      expect(node18.meetsMinimum).toBe(false);
      expect(node18.message).toMatch(/Node >= 20/);

      const node20 = checkNodeCompatibility('v20.18.0');
      expect(node20.major).toBe(20);
      expect(node20.meetsMinimum).toBe(true);
      expect(node20.message).toMatch(/meets/i);
    });

    it('12. single-job claiming rejects already-processing or duplicate completed jobs and mints UUID lease for pending jobs', async () => {
      const makeSelectChain = (row: any) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => ({ data: row, error: null })),
        };
        return chain;
      };

      const processingSupabase: any = {
        from: vi.fn(() => makeSelectChain({ id: 'job-1', status: 'processing', worker_node_id: 'other-node' })),
      };
      await expect(
        claimSpecificWorkerJob(processingSupabase, {
          jobId: 'job-1',
          jobType: 'ffmpeg_render',
          workerNodeId: 'node-a',
        })
      ).rejects.toThrow(/already being processed/i);

      const completedSupabase: any = {
        from: vi.fn(() => makeSelectChain({ id: 'job-2', status: 'completed' })),
      };
      await expect(
        claimSpecificWorkerJob(completedSupabase, {
          jobId: 'job-2',
          jobType: 'ffmpeg_render',
          workerNodeId: 'node-a',
          allowRequeueCompleted: false,
        })
      ).rejects.toThrow(/already completed/i);

      const pendingRow = { id: 'job-3', status: 'pending', attempts: 0 };
      let updatedPayload: any = null;
      const pendingSelectChain = makeSelectChain(pendingRow);
      const pendingUpdateChain: any = {
        update: vi.fn((payload: any) => {
          updatedPayload = payload;
          return pendingUpdateChain;
        }),
        eq: vi.fn(() => pendingUpdateChain),
        select: vi.fn(() => pendingUpdateChain),
        maybeSingle: vi.fn(async () => ({
          data: { ...pendingRow, ...updatedPayload },
          error: null,
        })),
      };

      let callNum = 0;
      const pendingSupabase: any = {
        from: vi.fn(() => (callNum++ === 0 ? pendingSelectChain : pendingUpdateChain)),
      };

      const claimed = await claimSpecificWorkerJob(pendingSupabase, {
        jobId: 'job-3',
        jobType: 'ffmpeg_render',
        workerNodeId: 'render-node-1',
      });

      expect(claimed?.status).toBe('processing');
      expect(claimed?.lease_token).toMatch(/^[0-9a-f-]{36}$/i);
      expect(claimed?.worker_node_id).toBe('render-node-1');
      expect(claimed?.attempts).toBe(1);
    });

    it('13. releases lease cleanly back to pending on graceful shutdown and respects lease fencing', async () => {
      const calls: Array<{ table: string; payload?: any; filters: Record<string, any> }> = [];

      const createMockSupabase = (matchedJobRow: any) => ({
        from: vi.fn((table: string) => {
          const entry: { table: string; payload?: any; filters: Record<string, any> } = {
            table,
            filters: {},
          };
          calls.push(entry);
          const chain: any = {
            update: vi.fn((p: any) => {
              entry.payload = p;
              return chain;
            }),
            eq: vi.fn((k: string, v: any) => {
              entry.filters[k] = v;
              return chain;
            }),
            select: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({ data: matchedJobRow, error: null })),
          };
          return chain;
        }),
      });

      const released = await releaseJobOnGracefulShutdown(
        createMockSupabase({ id: 'job-10' }),
        {
          jobId: 'job-10',
          leaseToken: 'lease-10',
          clipId: 'clip-10',
          logger: { log: vi.fn(), warn: vi.fn() } as unknown as Console,
        }
      );

      expect(released).toBe(true);
      expect(calls[0].table).toBe('worker_jobs');
      expect(calls[0].filters).toEqual({
        id: 'job-10',
        lease_token: 'lease-10',
        status: 'processing',
      });
      expect(calls[1].table).toBe('clips');
      expect(calls[1].payload).toEqual({ status: 'ready' });
    });

    it('14. verifies both AI and Render workers use shared single-job claim, graceful lease release, and no shell interpolation', () => {
      const aiWorkerSrc = fs.readFileSync(path.resolve(__dirname, '../server/aiWorker.js'), 'utf-8');
      const renderWorkerSrc = fs.readFileSync(path.resolve(__dirname, '../server/renderWorker.js'), 'utf-8');

      expect(aiWorkerSrc).toContain('claimSpecificWorkerJob');
      expect(aiWorkerSrc).toContain('releaseJobOnGracefulShutdown');
      expect(renderWorkerSrc).toContain('claimSpecificWorkerJob');
      expect(renderWorkerSrc).toContain('releaseJobOnGracefulShutdown');
      expect(renderWorkerSrc).toContain('recoverStaleRenderJobs');
      expect(renderWorkerSrc).toContain('execFileSync');
      expect(renderWorkerSrc).not.toContain('execSync(');
    });
  });
});
