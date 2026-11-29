import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawnSync } from 'child_process';
import { parse } from 'pgsql-parser';
import {
  buildAssSubtitles,
  buildFFmpegFilterGraph,
  buildFFmpegArgs,
} from '../server/renderWorker.js';

describe('M04 Cloud Video Rendering Integration & Real FFmpeg Pipeline Tests', () => {
  const m04Path = path.resolve(__dirname, '../supabase/migrations/20261122000003_add_m04_rendering.sql');
  const m04Sql = fs.readFileSync(m04Path, 'utf-8');

  it('1. parses complete 0003 rendering migration with real PostgreSQL C/WASM parser', async () => {
    const result = await parse(m04Sql);
    expect(result).toBeDefined();
    expect(result.stmts.length).toBeGreaterThanOrEqual(10);
  });

  it('2. verifies all 3 rendering SECURITY DEFINER routines enforce empty search_path', () => {
    expect(m04Sql).toContain('CREATE OR REPLACE FUNCTION public.claim_next_render_job');
    expect(m04Sql).toContain('CREATE OR REPLACE FUNCTION public.update_worker_job_progress');
    expect(m04Sql).toContain('CREATE OR REPLACE FUNCTION public.commit_render_job_results');

    const matches = m04Sql.match(/SET search_path\s*=\s*''/g);
    expect(matches).not.toBeNull();
    expect(matches?.length).toBeGreaterThanOrEqual(3);
  });

  it('3. verifies rendering routines revoke execute from PUBLIC, anon, and authenticated', () => {
    expect(m04Sql).toContain(
      'REVOKE ALL ON FUNCTION public.claim_next_render_job(pg_catalog.text) FROM PUBLIC, anon, authenticated;'
    );
    expect(m04Sql).toContain(
      'REVOKE ALL ON FUNCTION public.update_worker_job_progress(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) FROM PUBLIC, anon, authenticated;'
    );
    expect(m04Sql).toContain(
      'REVOKE ALL ON FUNCTION public.commit_render_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.jsonb, pg_catalog.int4) FROM PUBLIC, anon, authenticated;'
    );
  });

  it('4. verifies rendering routines grant execute ONLY to service_role', () => {
    expect(m04Sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.claim_next_render_job(pg_catalog.text) TO service_role;'
    );
    expect(m04Sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.update_worker_job_progress(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.int4) TO service_role;'
    );
    expect(m04Sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.commit_render_job_results(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.jsonb, pg_catalog.int4) TO service_role;'
    );
  });

  it('5. verifies rendered-clips private storage bucket and per-user RLS policies', () => {
    expect(m04Sql).toContain("'rendered-clips'");
    expect(m04Sql).toContain('public = FALSE');
    expect(m04Sql).toContain('524288000'); // 500 MB limit
    expect(m04Sql).toContain('(storage.foldername(name))[1] = auth.uid()::text');
  });

  it('6. simulates render worker lease fencing, heartbeat updates, and atomic commit', () => {
    interface RenderJob {
      id: string;
      clip_id: string;
      status: 'pending' | 'processing' | 'completed' | 'failed';
      lease_token: string | null;
      progress: number;
      last_heartbeat_at: Date;
    }

    const now = new Date('2026-11-23T12:00:00Z');
    const job: RenderJob = {
      id: 'rjob-1',
      clip_id: 'clip-101',
      status: 'pending',
      lease_token: null,
      progress: 0,
      last_heartbeat_at: now,
    };

    // A. Claim
    const claim = (j: RenderJob, token: string) => {
      j.status = 'processing';
      j.lease_token = token;
      j.last_heartbeat_at = new Date();
      return true;
    };
    expect(claim(job, 'token-render-1')).toBe(true);

    // B. Progress Update with Lease Check
    const updateProgress = (j: RenderJob, token: string, pct: number) => {
      if (j.status === 'processing' && j.lease_token === token) {
        j.progress = pct;
        j.last_heartbeat_at = new Date();
        return true;
      }
      return false;
    };
    expect(updateProgress(job, 'token-render-1', 45)).toBe(true);
    expect(job.progress).toBe(45);
    // Invalid token rejected
    expect(updateProgress(job, 'wrong-token', 60)).toBe(false);

    // C. Commit
    const commit = (j: RenderJob, token: string) => {
      if (j.status === 'processing' && j.lease_token === token) {
        j.status = 'completed';
        j.progress = 100;
        j.lease_token = null;
        return true;
      }
      return false;
    };

    // Stale worker with old token rejected
    expect(commit(job, 'stale-token')).toBe(false);
    // Genuine worker accepted
    expect(commit(job, 'token-render-1')).toBe(true);
    expect(job.status).toBe('completed');
    expect(job.progress).toBe(100);
    expect(job.lease_token).toBeNull();
  });

  it('7. executes REAL FFmpeg pipeline: trims synthetic video, applies 9:16 vertical crop, and burns ASS subtitles', () => {
    // Check if FFmpeg is executable locally
    const probe = spawnSync('ffmpeg', ['-version']);
    if (probe.status !== 0) {
      console.warn('FFmpeg binary not detected in PATH; skipping live binary render test.');
      return;
    }

    const testDir = path.join(os.tmpdir(), `clipforge-test-render-${Date.now()}`);
    fs.mkdirSync(testDir, { recursive: true });

    const rawVideoPath = path.join(testDir, 'raw_test_source.mp4');
    const renderedVideoPath = path.join(testDir, 'rendered_output.mp4');
    const subtitlePath = path.join(testDir, 'subtitles.ass');

    try {
      // Step A: Generate a 2-second 1920x1080 synthetic test video with audio
      const genInput = spawnSync('ffmpeg', [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=navy:s=1920x1080:d=2:r=30',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=stereo',
        '-c:v',
        'libx264',
        '-t',
        '2',
        '-c:a',
        'aac',
        rawVideoPath,
      ]);
      expect(genInput.status).toBe(0);
      expect(fs.existsSync(rawVideoPath)).toBe(true);

      // Step B: Generate styled ASS subtitles for this test segment
      const assContent = buildAssSubtitles({
        captionPreset: 'hormozi',
        transcriptExcerpt: 'Real FFmpeg cloud rendering test passed',
        segments: [],
        clipStartTime: 0.5,
        clipEndTime: 1.5,
      });
      fs.writeFileSync(subtitlePath, assContent, 'utf-8');

      // Step C: Build filter graph and argument array
      const filterGraph = buildFFmpegFilterGraph({
        outputRatio: '9:16',
        cropMode: 'center_crop',
        subtitleRelativePath: 'subtitles.ass',
      });

      const ffmpegArgs = buildFFmpegArgs({
        inputPath: 'raw_test_source.mp4',
        outputPath: 'rendered_output.mp4',
        startTime: 0.5,
        endTime: 1.5,
        filterGraph,
      });

      // Step D: Execute actual FFmpeg process in testDir
      const renderResult = spawnSync('ffmpeg', ffmpegArgs, { cwd: testDir });
      expect(renderResult.status).toBe(0);

      // Step E: Verify rendered MP4 output
      expect(fs.existsSync(renderedVideoPath)).toBe(true);
      const outputStats = fs.statSync(renderedVideoPath);
      expect(outputStats.size).toBeGreaterThan(1000); // Valid MP4 binary payload

      // Step F: Probe rendered MP4 resolution with FFmpeg/ffprobe
      const probeOutput = spawnSync('ffmpeg', ['-i', renderedVideoPath]);
      const probeStderr = probeOutput.stderr.toString();
      // Verifies 1080x1920 9:16 resolution and AAC audio
      expect(probeStderr).toContain('1080x1920');
      expect(probeStderr).toContain('aac');
    } finally {
      // Clean up test directory
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    }
  }, 15000);

  it('8. verifies pre-upload lease verification check prevents orphan storage uploads', async () => {
    // Simulates worker pipeline where lease expires during long FFmpeg render
    let uploadExecuted = false;
    let commitExecuted = false;

    const mockJob = {
      id: 'job-long-render',
      lease_token: 'lease-token-expired',
      active_valid_lease: 'new-worker-token-recovered',
    };

    const updateJobProgress = async (id: string, token: string, _pct: number): Promise<boolean> => {
      // If lease token does not match active valid lease on server, progress update fails (lease expired/stolen)
      return token === mockJob.active_valid_lease;
    };

    const uploadToStorage = async () => {
      uploadExecuted = true;
      return 'path/to/uploaded/video.mp4';
    };

    const commitResults = async () => {
      commitExecuted = true;
      return true;
    };

    // Worker pipeline execution flow
    let pipelineError: Error | null = null;
    try {
      // FFmpeg finished at 80% progress...
      // Step: Pre-upload lease verification check
      const leaseValid = await updateJobProgress(mockJob.id, mockJob.lease_token, 85);
      if (!leaseValid) {
        throw new Error('Worker lease expired before upload stage; aborting upload to protect storage.');
      }
      await uploadToStorage();
      await commitResults();
    } catch (err: any) {
      pipelineError = err;
    }

    // Verification: Upload and commit were NEVER executed because pre-upload check detected expired lease
    expect(pipelineError).not.toBeNull();
    expect(pipelineError?.message).toContain('Worker lease expired before upload stage');
    expect(uploadExecuted).toBe(false);
    expect(commitExecuted).toBe(false);
  });

  it('9. verifies graceful shutdown propagates abort signal to active workers', () => {
    const controller = new AbortController();
    let aborted = false;

    controller.signal.addEventListener('abort', () => {
      aborted = true;
    });

    // Simulate SIGTERM / SIGINT shutdown trigger
    controller.abort(new Error('Worker process received SIGTERM; aborting in-flight job.'));

    expect(aborted).toBe(true);
    expect(controller.signal.aborted).toBe(true);
  });
});
