import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  assertUserScopedStoragePath,
  assertSafeExternalMediaUrl,
  redactSensitiveText,
  logWorkerEvent,
  claimSpecificWorkerJob,
} from '../server/workerEnv.js';
import {
  downloadMediaToTempFile,
  uploadFileToGeminiFilesApi,
  validateAndCleanClips,
  classifyWorkerError,
  cleanupLocalFiles,
} from '../server/aiMediaPipeline.js';
import {
  buildAssSubtitles,
  buildFFmpegFilterGraph,
  buildFFmpegArgs,
} from '../server/renderWorker.js';
import { validateVideoUrl, validateVideoFile } from '../src/services/validation';

describe('Phase D: Comprehensive Security, Reliability & Media Edge Cases', () => {
  const tempPathsToClean: string[] = [];

  afterEach(() => {
    for (const p of tempPathsToClean) {
      try {
        if (fs.existsSync(p)) {
          fs.rmSync(p, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup
      }
    }
    tempPathsToClean.length = 0;
    vi.restoreAllMocks();
  });

  describe('1. Storage Path Ownership & Traversal Protection (IDOR Mitigation)', () => {
    const ownerId = '11111111-2222-3333-4444-555555555555';
    const victimId = '99999999-8888-7777-6666-555555555555';

    it('permits valid owner-prefixed paths and clean external-url markers', () => {
      expect(
        assertUserScopedStoragePath(`${ownerId}/proj-1/1234_demo.mp4`, ownerId)
      ).toBe(`${ownerId}/proj-1/1234_demo.mp4`);

      expect(
        assertUserScopedStoragePath('external-url://proj-123', ownerId, { allowExternalUrl: true })
      ).toBe('external-url://proj-123');
    });

    it('blocks cross-user storage paths, directory traversal, and malformed prefixes', () => {
      // Cross-tenant attempt (User B targeting User A file)
      expect(() =>
        assertUserScopedStoragePath(`${victimId}/secret_proj/video.mp4`, ownerId)
      ).toThrow(/per-user folder isolation/i);

      // Traversal back into another directory
      expect(() =>
        assertUserScopedStoragePath(`${ownerId}/../${victimId}/secret.mp4`, ownerId)
      ).toThrow(/per-user folder isolation/i);

      // Backslashes / Windows separator injection / leading slash / query strings
      expect(() =>
        assertUserScopedStoragePath(`${ownerId}\\proj\\video.mp4`, ownerId)
      ).toThrow(/Invalid characters/i);
      expect(() =>
        assertUserScopedStoragePath(`/${ownerId}/proj/video.mp4`, ownerId)
      ).toThrow(/Invalid characters/i);
      expect(() =>
        assertUserScopedStoragePath(`${ownerId}/proj/video.mp4?token=abc`, ownerId)
      ).toThrow(/Invalid characters/i);

      // External URL marker disallowed unless explicitly enabled
      expect(() =>
        assertUserScopedStoragePath('external-url://proj-1', ownerId, { allowExternalUrl: false })
      ).toThrow(/not permitted/i);
      expect(() =>
        assertUserScopedStoragePath('external-url://proj-1/../victim', ownerId, { allowExternalUrl: true })
      ).toThrow(/Malformed external-url/i);
    });
  });

  describe('2. SSRF & External Video URL Input Validation', () => {
    it('blocks private, loopback, metadata, non-HTTPS, and credentialed URLs in workers & frontend validator', () => {
      const dangerousUrls = [
        'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://localhost:3000/video.mp4',
        'https://127.0.0.1/secret.mp4',
        'https://169.254.169.254/latest/meta-data/',
        'https://10.0.0.1/internal.mp4',
        'https://172.16.0.10/internal.mp4',
        'https://192.168.1.50/nas.mp4',
        'https://[::1]/loopback.mp4',
        'https://metadata.google.internal/computeMetadata',
        'https://user:pass@example.com/video.mp4',
      ];

      for (const badUrl of dangerousUrls) {
        expect(() => assertSafeExternalMediaUrl(badUrl)).toThrow(/\[Security Guard\]/);
        expect(validateVideoUrl(badUrl).isValid).toBe(false);
      }

      expect(assertSafeExternalMediaUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toContain('youtube.com');
      expect(validateVideoUrl('https://youtu.be/dQw4w9WgXcQ').isValid).toBe(true);
    });
  });

  describe('3. Edge Function Security & Validation Contracts', () => {
    it('verifies both process-video-ai and render-clip enforce JWT, UUIDs, path ownership, CORS config, and safe errors', () => {
      const aiFn = fs.readFileSync(
        path.resolve(__dirname, '../supabase/functions/process-video-ai/index.ts'),
        'utf-8'
      );
      const renderFn = fs.readFileSync(
        path.resolve(__dirname, '../supabase/functions/render-clip/index.ts'),
        'utf-8'
      );

      for (const fnSrc of [aiFn, renderFn]) {
        expect(fnSrc).toContain('auth.getUser(token)');
        expect(fnSrc).toContain('UUID_REGEX');
        expect(fnSrc).toContain(".eq('user_id', user.id)");
        // Phase E: edge functions now use isUserOwnedUploadedPath from urlSecurity.ts
        expect(fnSrc).toMatch(/isUserOwnedStoragePath|isUserOwnedUploadedPath/);
        expect(fnSrc).toContain('status: 403');
        // Phase E: CORS is now handled by shared cors.ts module (strict per-origin, not wildcard)
        expect(fnSrc).toMatch(/ALLOWED_ORIGIN|cors\.ts|getAllowedOrigins/);
        expect(fnSrc).not.toContain('JSON.stringify({ error: err.message');
      }

      // Verify render-clip selects payload for duplicate active render prevention
      expect(renderFn).toContain(".select('id, status, progress, payload')");
    });
  });

  describe('4. Secret Redaction & Structured Worker Logging', () => {
    it('redacts signed URL tokens, API keys, Bearer JWTs, and sb_secret keys', () => {
      const raw =
        'Failed GET https://ultzosgvyykxsxndblwk.supabase.co/storage/v1/object/sign/raw-videos/u/p/v.mp4?token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def with Bearer eyJhbGciOiJIUzI1NiJ9.foo.bar sb_secret_supersecret99 key=AIzaSyDummyKeyValue1234567890 authKey=AQ.Ab8RN6DummyKeyValue12345678901234567890';
      const cleaned = redactSensitiveText(raw);

      expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(cleaned).not.toContain('sb_secret_supersecret99');
      expect(cleaned).not.toContain('AIzaSyDummyKeyValue1234567890');
      expect(cleaned).not.toContain('AQ.Ab8RN6DummyKeyValue12345678901234567890');
      expect(cleaned).toContain('[REDACTED]');

      const logs: string[] = [];
      logWorkerEvent(
        'error',
        'ai-worker',
        'storage_failed',
        { jobId: 'job-1', message: raw },
        { log: vi.fn(), warn: vi.fn(), error: (s: string) => logs.push(s) } as unknown as Console
      );
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]);
      expect(parsed.component).toBe('ai-worker');
      expect(parsed.event).toBe('storage_failed');
      expect(parsed.message).not.toContain('sb_secret_supersecret99');
    });
  });

  describe('5. Retry Classification, Cleanup on Poll Failure, & Storage Limit Enforcement', () => {
    it('separates permanent validation/media errors from transient retryable upstream errors', () => {
      expect(classifyWorkerError(new Error('[Security Guard] Forbidden storage_path')).retryable).toBe(false);
      expect(classifyWorkerError(new Error('Uploaded file is empty.')).retryable).toBe(false);
      expect(classifyWorkerError(new Error('Uploaded file does not contain a readable video or audio stream.')).retryable).toBe(false);
      expect(classifyWorkerError(new Error('Gemini API error (HTTP 400): INVALID_ARGUMENT')).retryable).toBe(false);

      expect(classifyWorkerError(new Error('Gemini API error (HTTP 503): Service Unavailable')).retryable).toBe(true);
      expect(classifyWorkerError(new Error('Gemini API error (HTTP 429): Quota exceeded')).retryable).toBe(true);
      expect(classifyWorkerError(new Error('Gemini request timeout (60s)')).retryable).toBe(true);
    });

    it('invokes onFileCreated immediately after resumable finalize so abort/poll timeout still cleans up Gemini file', async () => {
      const tmpFile = path.join(os.tmpdir(), `clipforge_onfile_${Date.now()}.mp4`);
      fs.writeFileSync(tmpFile, Buffer.from('media-bytes'));
      tempPathsToClean.push(tmpFile);

      const createdNames: string[] = [];
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          headers: { get: () => 'https://upload.example/s1' },
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            file: { name: 'files/orphan-risk-123', state: 'PROCESSING' },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            name: 'files/orphan-risk-123',
            state: 'FAILED',
          }),
        });

      await expect(
        uploadFileToGeminiFilesApi({
          filePath: tmpFile,
          mimeType: 'video/mp4',
          displayName: 'orphan-test.mp4',
          geminiApiKey: 'test-key',
          fetchImpl: mockFetch,
          pollIntervalMs: 1,
          onFileCreated: (name: string) => createdNames.push(name),
        })
      ).rejects.toThrow(/unexpected state "FAILED"/i);

      expect(createdNames).toEqual(['files/orphan-risk-123']);
      cleanupLocalFiles([tmpFile]);
    });

    it('fails cleanly on storage download HTTP errors or oversized Content-Length', async () => {
      const outPath = path.join(os.tmpdir(), `clipforge_dl_err_${Date.now()}.mp4`);
      tempPathsToClean.push(outPath);

      await expect(
        downloadMediaToTempFile('https://signed.example/video.mp4', outPath, {
          fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 403 }),
        })
      ).rejects.toThrow(/HTTP 403/);

      await expect(
        downloadMediaToTempFile('https://signed.example/huge.mp4', outPath, {
          fetchImpl: vi.fn().mockResolvedValue({
            ok: true,
            headers: { get: () => String(600 * 1024 * 1024) },
          }),
          maxBytes: 100 * 1024 * 1024,
        })
      ).rejects.toThrow(/exceeds 100 MB worker limit/i);
    });

    it('handles ultra-short valid clips (<12s), normal clips (>=10s), and empty AI responses safely', () => {
      // 8s short video allows >= 4s clip proportionally
      const shortRes = validateAndCleanClips(
        [{ start_time: 0, end_time: 7.5, title: 'Quick Tip', virality_score: 85 }],
        8
      );
      expect(shortRes).toHaveLength(1);
      expect(shortRes[0].duration_seconds).toBe(7.5);

      // 120s normal video rejects < 10s
      expect(
        validateAndCleanClips([{ start_time: 10, end_time: 18, title: 'Too Short', virality_score: 90 }], 120)
      ).toEqual([]);

      // Empty AI output produces [] cleanly
      expect(validateAndCleanClips([], 120)).toEqual([]);
    });

    it('blocks concurrent workers from claiming an already-processing single job', async () => {
      const makeChain = (row: any) => {
        const c: any = {
          select: vi.fn(() => c),
          eq: vi.fn(() => c),
          order: vi.fn(() => c),
          limit: vi.fn(() => c),
          maybeSingle: vi.fn(async () => ({ data: row, error: null })),
        };
        return c;
      };

      const sb = {
        from: vi.fn(() =>
          makeChain({ id: 'job-busy', status: 'processing', worker_node_id: 'worker-alpha' })
        ),
      };

      await expect(
        claimSpecificWorkerJob(sb as any, {
          jobId: 'job-busy',
          jobType: 'ai_analysis',
          workerNodeId: 'worker-beta',
        })
      ).rejects.toThrow(/already being processed/i);
    });
  });

  describe('6. Frontend Upload Validation & Session Expiry Safety Contracts', () => {
    it('rejects 0-byte or unsupported upload files cleanly', () => {
      const emptyMp4 = { name: 'empty.mp4', size: 0, type: 'video/mp4' } as File;
      expect(validateVideoFile(emptyMp4).isValid).toBe(false);

      const exeFile = { name: 'payload.exe', size: 1024, type: 'application/x-msdownload' } as File;
      expect(validateVideoFile(exeFile).isValid).toBe(false);
    });

    it('returns empty arrays (no demo fallback) when Supabase is configured and session is signed out/expired', async () => {
      vi.resetModules();
      vi.doMock('../src/services/supabase', () => ({
        supabase: {},
        supabaseUrl: 'https://ultzosgvyykxsxndblwk.supabase.co',
        supabaseAnonKey: 'anon-key',
        STORAGE_BUCKET: 'raw-videos',
        isSupabaseConfigured: () => true,
        getStorageVideoPath: (u: string, p: string, f: string) => `${u}/${p}/${f}`,
      }));

      const { ProjectService } = await import('../src/services/projectService');
      const projects = await ProjectService.getProjects(undefined);
      const clips = await ProjectService.getClips(undefined);
      const traversalRes = await ProjectService.getRenderedClipSignedUrl('../victim/secret.mp4');

      expect(projects).toEqual([]);
      expect(clips).toEqual([]);
      expect(traversalRes.error).toMatch(/Invalid storage path/i);
      vi.doUnmock('../src/services/supabase');
    });
  });

  describe('7. Real FFmpeg Media Edge Cases (Silent MP4, Odd/Ultrawide Dimensions, Corrupt File)', () => {
    it('renders silent MP4 to 1080x1920 vertical container with ASS captions and fails cleanly on corrupt input', () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-phased-ffmpeg-'));
      tempPathsToClean.push(workDir);

      // A. Silent MP4 (video-only, no audio stream)
      const silentIn = path.join(workDir, 'silent_in.mp4');
      const silentOut = path.join(workDir, 'silent_out.mp4');
      const genSilent = spawnSync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silentIn],
        { cwd: workDir, stdio: 'pipe' }
      );
      expect(genSilent.status).toBe(0);

      fs.writeFileSync(
        path.join(workDir, 'silent.ass'),
        buildAssSubtitles({
          captionPreset: 'minimalist',
          transcriptExcerpt: 'Visual silent product walkthrough',
          clipStartTime: 0,
          clipEndTime: 3,
        }),
        'utf-8'
      );

      const silentArgs = buildFFmpegArgs({
        inputPath: 'silent_in.mp4',
        outputPath: 'silent_out.mp4',
        startTime: 0,
        endTime: 3,
        filterGraph: buildFFmpegFilterGraph({
          outputRatio: '9:16',
          cropMode: 'center_crop',
          subtitleRelativePath: 'silent.ass',
        }),
      });
      const renderSilent = spawnSync('ffmpeg', silentArgs, { cwd: workDir, stdio: 'pipe' });
      expect(renderSilent.status).toBe(0);

      const probeSilent = spawnSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=width,height,codec_type', '-of', 'json', silentOut],
        { cwd: workDir, encoding: 'utf-8' }
      );
      const silentInfo = JSON.parse(probeSilent.stdout || '{}');
      expect(silentInfo.streams[0]).toMatchObject({ codec_type: 'video', width: 1080, height: 1920 });

      // B. Odd-dimension / ultrawide 21:9 input (842x360 scaled/padded cleanly) -> 9:16 blur_padding
      const wideIn = path.join(workDir, 'wide_in.mp4');
      const wideOut = path.join(workDir, 'wide_out.mp4');
      const genWide = spawnSync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', 'color=c=navy:size=842x360:rate=24:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', wideIn],
        { cwd: workDir, stdio: 'pipe' }
      );
      expect(genWide.status).toBe(0);

      const blurArgs = buildFFmpegArgs({
        inputPath: 'wide_in.mp4',
        outputPath: 'wide_out.mp4',
        startTime: 0,
        endTime: 2.5,
        filterGraph: buildFFmpegFilterGraph({
          outputRatio: '9:16',
          cropMode: 'blur_padding',
          subtitleRelativePath: null,
        }),
      });
      const renderWide = spawnSync('ffmpeg', blurArgs, { cwd: workDir, stdio: 'pipe' });
      expect(renderWide.status).toBe(0);

      const probeWide = spawnSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=width,height,codec_type', '-of', 'json', wideOut],
        { cwd: workDir, encoding: 'utf-8' }
      );
      const wideInfo = JSON.parse(probeWide.stdout || '{}');
      expect(wideInfo.streams.some((s: any) => s.codec_type === 'video' && s.width === 1080 && s.height === 1920)).toBe(true);
      expect(wideInfo.streams.some((s: any) => s.codec_type === 'audio')).toBe(true);

      // C. Corrupt / non-media input must fail explicitly with non-zero exit code
      const corruptIn = path.join(workDir, 'corrupt.mp4');
      fs.writeFileSync(corruptIn, Buffer.from('not-a-real-mp4-container-header'));
      const renderCorrupt = spawnSync(
        'ffmpeg',
        buildFFmpegArgs({
          inputPath: 'corrupt.mp4',
          outputPath: 'corrupt_out.mp4',
          startTime: 0,
          endTime: 2,
          filterGraph: buildFFmpegFilterGraph({ outputRatio: '9:16', cropMode: 'center_crop' }),
        }),
        { cwd: workDir, stdio: 'pipe' }
      );
      expect(renderCorrupt.status).not.toBe(0);
    }, 60000);
  });
});
