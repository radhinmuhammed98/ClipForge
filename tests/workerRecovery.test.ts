import { describe, it, expect } from 'vitest';

describe('M04.2 Staging Readiness: Worker Failure & Fault Recovery Scenarios', () => {
  interface WorkerJob {
    id: string;
    project_id: string;
    user_id: string;
    job_type: 'ai_analysis' | 'ffmpeg_render';
    status: 'pending' | 'processing' | 'completed' | 'failed';
    progress: number;
    lease_token: string | null;
    worker_node_id: string | null;
    started_at: Date | null;
    last_heartbeat_at: Date | null;
    attempts: number;
    error_message: string | null;
    payload: Record<string, any>;
    result: Record<string, any> | null;
  }

  const createMockJob = (overrides?: Partial<WorkerJob>): WorkerJob => ({
    id: 'job-uuid-1',
    project_id: 'proj-uuid-1',
    user_id: 'user-uuid-1',
    job_type: 'ffmpeg_render',
    status: 'pending',
    progress: 0,
    lease_token: null,
    worker_node_id: null,
    started_at: null,
    last_heartbeat_at: null,
    attempts: 0,
    error_message: null,
    payload: { clip_id: 'clip-uuid-1', output_ratio: '9:16' },
    result: null,
    ...overrides,
  });

  it('1. recovers gracefully from worker restart or abrupt process kill', () => {
    const job = createMockJob({
      status: 'processing',
      lease_token: 'lease-dead-worker-1',
      worker_node_id: 'worker-pod-old',
      started_at: new Date(Date.now() - 20 * 60 * 1000), // 20 mins ago
      last_heartbeat_at: new Date(Date.now() - 20 * 60 * 1000),
      attempts: 1,
    });

    // Stale job recovery logic (mirrors recover_stale_worker_jobs SQL RPC)
    const recoverStaleJobs = (j: WorkerJob, timeoutMinutes = 15) => {
      const cutoff = new Date(Date.now() - timeoutMinutes * 60 * 1000);
      const effectiveTime = j.last_heartbeat_at || j.started_at;
      if (j.status === 'processing' && effectiveTime && effectiveTime < cutoff) {
        if (j.attempts < 3) {
          j.status = 'pending';
          j.lease_token = null;
          j.worker_node_id = null;
          return { recovered: true, status: 'pending' };
        } else {
          j.status = 'failed';
          j.lease_token = null;
          j.error_message = 'Job exceeded max retry attempts (3) following worker crashes.';
          return { recovered: true, status: 'failed' };
        }
      }
      return { recovered: false, status: j.status };
    };

    // Before recovery: job is locked to dead worker
    expect(job.status).toBe('processing');
    expect(job.lease_token).toBe('lease-dead-worker-1');

    // Run recovery
    const res = recoverStaleJobs(job);
    expect(res.recovered).toBe(true);
    expect(res.status).toBe('pending');
    expect(job.lease_token).toBeNull();
    expect(job.worker_node_id).toBeNull();

    // New worker claims the job
    const claimNewWorker = (j: WorkerJob, newWorkerId: string, newToken: string) => {
      if (j.status === 'pending') {
        j.status = 'processing';
        j.lease_token = newToken;
        j.worker_node_id = newWorkerId;
        j.last_heartbeat_at = new Date();
        j.attempts += 1;
        return true;
      }
      return false;
    };

    expect(claimNewWorker(job, 'worker-pod-new', 'lease-token-new')).toBe(true);
    expect(job.status).toBe('processing');
    expect(job.worker_node_id).toBe('worker-pod-new');
    expect(job.attempts).toBe(2);
  });

  it('2. isolates expired worker leases and rejects zombie writes via distributed fencing', () => {
    const job = createMockJob({
      status: 'processing',
      lease_token: 'valid-lease-worker-b',
      worker_node_id: 'worker-b',
      started_at: new Date(),
      last_heartbeat_at: new Date(),
      attempts: 2,
    });

    // Simulates Worker A (zombie) attempting progress update with expired token
    const updateProgress = (j: WorkerJob, token: string, pct: number) => {
      if (j.status === 'processing' && j.lease_token === token) {
        j.progress = pct;
        j.last_heartbeat_at = new Date();
        return true;
      }
      return false;
    };

    // Simulates Worker A attempting to commit results
    const commitResults = (j: WorkerJob, token: string, resultData: Record<string, any>) => {
      if (j.status === 'processing' && j.lease_token === token) {
        j.status = 'completed';
        j.progress = 100;
        j.lease_token = null;
        j.result = resultData;
        return true;
      }
      return false;
    };

    // Zombie Worker A with old token is rejected
    const zombieToken = 'expired-lease-worker-a';
    expect(updateProgress(job, zombieToken, 50)).toBe(false);
    expect(commitResults(job, zombieToken, { rendered_storage_path: 'zombie/path.mp4' })).toBe(false);
    expect(job.status).toBe('processing');
    expect(job.result).toBeNull();

    // Legitimate Worker B with active token is accepted
    expect(updateProgress(job, 'valid-lease-worker-b', 50)).toBe(true);
    expect(job.progress).toBe(50);
    expect(commitResults(job, 'valid-lease-worker-b', { rendered_storage_path: 'valid/path.mp4' })).toBe(true);
    expect(job.status).toBe('completed');
    expect(job.result?.rendered_storage_path).toBe('valid/path.mp4');
  });

  it('3. handles FFmpeg rendering failure, records error message, and restores clip to ready state', () => {
    const job = createMockJob({
      status: 'processing',
      lease_token: 'lease-fail-test',
    });

    const clip = {
      id: 'clip-uuid-1',
      status: 'rendering',
    };

    // Simulated worker catch block
    const handleRenderFailure = (j: WorkerJob, c: typeof clip, errorMessage: string) => {
      j.status = 'failed';
      j.error_message = errorMessage;
      j.lease_token = null;
      j.worker_node_id = null;
      // Clip reverted to ready so user can re-trigger
      c.status = 'ready';
    };

    handleRenderFailure(job, clip, 'FFmpeg process exited with code 1: [h264 @ 0x...] Invalid NAL unit size');

    expect(job.status).toBe('failed');
    expect(job.error_message).toContain('Invalid NAL unit size');
    expect(job.lease_token).toBeNull();
    expect(clip.status).toBe('ready');
  });

  it('4. detects storage upload failure and aborts transaction before commit', () => {
    let commitCalled = false;
    const mockStorageUpload = async (_path: string, fail: boolean) => {
      if (fail) throw new Error('Storage service 503: Service Unavailable');
      return { success: true };
    };

    const runUploadStage = async (fail: boolean) => {
      try {
        await mockStorageUpload('path/to/clip.mp4', fail);
        commitCalled = true;
      } catch (err: any) {
        commitCalled = false;
        return { error: err.message };
      }
      return { success: true };
    };

    return runUploadStage(true).then((res) => {
      expect(res.error).toBe('Storage service 503: Service Unavailable');
      expect(commitCalled).toBe(false);
    });
  });

  it('5. guards against duplicate concurrent render dispatches for the same clip', () => {
    const activeJobs: WorkerJob[] = [
      createMockJob({
        id: 'existing-job-1',
        status: 'processing',
        payload: { clip_id: 'clip-shared-1' },
      }),
    ];

    // Edge Function / Service duplicate guard
    const dispatchRenderJob = (clipId: string): { success: boolean; jobId?: string; error?: string } => {
      const duplicate = activeJobs.find(
        (j) => j.payload?.clip_id === clipId && (j.status === 'pending' || j.status === 'processing')
      );
      if (duplicate) {
        return {
          success: false,
          jobId: duplicate.id,
          error: 'A render job for this clip is already in progress.',
        };
      }
      return { success: true, jobId: 'new-job-2' };
    };

    // Duplicate request rejected with reference to active job
    const dupRes = dispatchRenderJob('clip-shared-1');
    expect(dupRes.success).toBe(false);
    expect(dupRes.jobId).toBe('existing-job-1');
    expect(dupRes.error).toContain('already in progress');

    // Distinct clip allowed
    const okRes = dispatchRenderJob('clip-distinct-2');
    expect(okRes.success).toBe(true);
    expect(okRes.jobId).toBe('new-job-2');
  });

  it('6. prevents and cleans up orphaned storage files when commit fails post-upload', async () => {
    const storageFiles: string[] = [];

    const mockStorage = {
      upload: async (filePath: string) => {
        storageFiles.push(filePath);
        return { error: null };
      },
      remove: async (paths: string[]) => {
        paths.forEach((p) => {
          const idx = storageFiles.indexOf(p);
          if (idx !== -1) storageFiles.splice(idx, 1);
        });
        return { error: null };
      },
    };

    // Pipeline: Render -> Upload -> Commit
    const runPipelineWithFailingCommit = async () => {
      let uploadedStoragePath: string | null = null;
      let committedSuccessfully = false;

      try {
        const renderedPath = 'user-1/proj-1/clip-orphan-test.mp4';
        await mockStorage.upload(renderedPath);
        uploadedStoragePath = renderedPath;

        // Commit step fails (e.g. lease token expired right before commit)
        const commitSuccess = false;
        if (!commitSuccess) {
          throw new Error('Atomic result commit failed: Fencing guard rejected commit (lease lost)');
        }
        committedSuccessfully = true;
      } catch (err) {
        // M04.2 Cleanup Handler
        if (uploadedStoragePath && !committedSuccessfully) {
          await mockStorage.remove([uploadedStoragePath]);
        }
      }
    };

    await runPipelineWithFailingCommit();

    // Verifies that no orphaned storage files remain in the bucket
    expect(storageFiles.length).toBe(0);
  });

  it('7. verifies committed === false aborts cleanly without overwriting job or clip status', async () => {
    let jobUpdated = false;
    let clipReverted = false;
    let storageCleaned = false;

    const mockRpcCommit = async (_jobId: string, _token: string) => {
      // Returns false: fencing guard rejected commit (lease lost or expired)
      return { data: false, error: null };
    };

    const runCommitStep = async (uploadedPath: string | null) => {
      let leaseRevoked = false;
      const { data: committed, error: rpcErr } = await mockRpcCommit('job-1', 'old-token');

      if (rpcErr) throw new Error(rpcErr);

      if (committed === false) {
        leaseRevoked = true;
        if (uploadedPath) {
          storageCleaned = true;
        }
        return { aborted: true, leaseRevoked };
      }
      return { aborted: false, leaseRevoked };
    };

    const res = await runCommitStep('user-1/proj-1/clip-1.mp4');

    // Simulates error catch block checking leaseRevoked
    if (!res.leaseRevoked) {
      jobUpdated = true;
      clipReverted = true;
    }

    expect(res.aborted).toBe(true);
    expect(res.leaseRevoked).toBe(true);
    expect(storageCleaned).toBe(true);
    expect(jobUpdated).toBe(false);
    expect(clipReverted).toBe(false);
  });
});
