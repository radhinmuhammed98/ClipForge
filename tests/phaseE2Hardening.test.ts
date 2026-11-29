import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { parse } from 'pgsql-parser';
import {
  resolveEnvFilePath,
  validateWorkerEnvironment,
  isPrivateOrReservedIp,
  assertAllowedExternalVideoUrl,
  resolveAndAssertSafePublicUrl,
  safeFetchWithValidatedRedirects,
  enqueueAutoRenderClips,
  FORBIDDEN_PRODUCTION_PROJECT_REF,
} from '../server/workerEnv.js';
import { streamFileToSignedUploadUrl } from '../server/renderWorker.js';
import { classifyWorkerError } from '../server/aiMediaPipeline.js';
import { validateVideoFile } from '../src/services/validation';
import { ByokService } from '../src/services/byokService';

describe('Phase E.2: Launch-Blocker Remediation Security & Reliability Suite', () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    for (const p of tempFiles) {
      try {
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore cleanup
      }
    }
    tempFiles.length = 0;
    vi.restoreAllMocks();
  });

  describe('A. Authoritative Storage Quota & Direct-Upload Prevention', () => {
    const migrationPath = path.resolve(
      __dirname,
      '../supabase/migrations/20261128000001_phase_e2_hardening.sql'
    );
    const sql = fs.readFileSync(migrationPath, 'utf-8');

    it('1. parses Phase E.2 hardening migrations cleanly with pgsql-parser', async () => {
      const parsed = await parse(sql);
      expect(parsed).toBeDefined();
      expect(parsed.stmts.length).toBeGreaterThanOrEqual(20);

      const followUpSql = fs.readFileSync(
        path.resolve(__dirname, '../supabase/migrations/20261128000002_fix_project_guard_trigger.sql'),
        'utf-8'
      );
      const parsedFollowUp = await parse(followUpSql);
      expect(parsedFollowUp).toBeDefined();
      expect(parsedFollowUp.stmts.length).toBe(1);
    });

    it('2. removes direct Storage REST upload policies and enforces 50 MB raw-videos cap', () => {
      expect(sql).toContain('DROP POLICY IF EXISTS "Users can upload video files into their own folder" ON storage.objects;');
      expect(sql).toContain('DROP POLICY IF EXISTS "Users can upload rendered clips to own folder" ON storage.objects;');
      expect(sql).toContain('file_size_limit = 52428800');
      expect(sql).toContain('FROM storage.objects');
      expect(sql).toContain("bucket_id = 'raw-videos'");
      expect(sql).toContain("bucket_id = 'rendered-clips'");
    });

    it('3. serializes concurrent reservations with FOR UPDATE and blocks client column tampering', () => {
      expect(sql).toContain('CREATE OR REPLACE FUNCTION public.reserve_upload_quota');
      expect(sql).toContain('CREATE OR REPLACE FUNCTION public.finalize_upload_quota');
      expect(sql).toContain('FOR UPDATE;');
      expect(sql).toContain('trg_guard_project_client_mutations');
      expect(sql).toContain('REVOKE ALL ON FUNCTION public.reserve_upload_quota');
      expect(sql).toContain('REVOKE ALL ON FUNCTION public.finalize_upload_quota');
    });

    it('4. enforces 50 MB default client limit and fails closed when quota checks cannot reach backend', async () => {
      const oversized = { name: 'big.mp4', size: 60 * 1024 * 1024, type: 'video/mp4' } as File;
      const validSmall = { name: 'small.mp4', size: 10 * 1024 * 1024, type: 'video/mp4' } as File;

      expect(validateVideoFile(oversized).isValid).toBe(false);
      expect(validateVideoFile(validSmall).isValid).toBe(true);
      expect(validateVideoFile(oversized, 100 * 1024 * 1024).isValid).toBe(true);

      // Fail-closed behavior when unconfigured or network fails
      const qRes = await ByokService.checkUploadQuota(1024);
      expect(qRes.allowed).toBe(false);

      const authRes = await ByokService.authorizeUpload(
        '11111111-1111-1111-1111-111111111111',
        'small.mp4',
        1024
      );
      expect(authRes.allowed).toBe(false);
    });
  });

  describe('B. Production Container Env-Only Worker Startup', () => {
    it('5. supports NODE_ENV=production purely from environment variables without .env.production', () => {
      const envOnlyVars = {
        SUPABASE_URL: `https://${FORBIDDEN_PRODUCTION_PROJECT_REF}.supabase.co`,
        SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_prod_service_key',
        BYOK_ENCRYPTION_KEY_V1: crypto.randomBytes(32).toString('base64'),
      };

      const resolved = resolveEnvFilePath({
        envFile: undefined,
        nodeEnv: 'production',
        allowDefaultFallback: false,
        envSource: envOnlyVars,
      });
      expect(resolved).toBeNull();

      // Test full validateWorkerEnvironment() in env-only production mode
      const prevEnv = {
        NODE_ENV: process.env.NODE_ENV,
        ENV_FILE: process.env.ENV_FILE,
        CLIPFORGE_ALLOW_PRODUCTION: process.env.CLIPFORGE_ALLOW_PRODUCTION,
        SUPABASE_URL: process.env.SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
        BYOK_ENCRYPTION_KEY_V1: process.env.BYOK_ENCRYPTION_KEY_V1,
      };
      try {
        delete process.env.ENV_FILE;
        process.env.NODE_ENV = 'production';
        process.env.CLIPFORGE_ALLOW_PRODUCTION = 'true';
        process.env.SUPABASE_URL = envOnlyVars.SUPABASE_URL;
        process.env.SUPABASE_SERVICE_ROLE_KEY = envOnlyVars.SUPABASE_SERVICE_ROLE_KEY;
        process.env.BYOK_ENCRYPTION_KEY_V1 = envOnlyVars.BYOK_ENCRYPTION_KEY_V1;

        const cfg = validateWorkerEnvironment({
          requiredProjectRef: FORBIDDEN_PRODUCTION_PROJECT_REF,
          allowProduction: true,
          allowDefaultFallback: false,
          requireServiceRole: true,
          requireByokMasterKey: true,
          logger: { log: () => {} },
        });

        expect(cfg.projectRef).toBe(FORBIDDEN_PRODUCTION_PROJECT_REF);
        expect(cfg.envPath).toBeNull();
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    it('6. fails clearly in NODE_ENV=production when neither .env.production nor required env vars exist', () => {
      expect(() =>
        resolveEnvFilePath({
          envFile: undefined,
          nodeEnv: 'production',
          allowDefaultFallback: false,
          envSource: {},
        })
      ).toThrow(/requires configuration via \.env\.production or environment variables/i);
    });
  });

  describe('C. SSRF, DNS Rebinding, IPv6 & Redirect Protections', () => {
    it('7. identifies private, loopback, link-local, metadata, CGNAT, ULA, and IPv4-mapped IPv6 ranges', () => {
      const blockedIps = [
        '127.0.0.1',
        '10.0.0.5',
        '172.16.12.1',
        '192.168.1.1',
        '169.254.169.254',
        '100.64.0.1',
        '0.0.0.0',
        '224.0.0.1',
        '::1',
        '::',
        'fe80::1',
        'fd00::1',
        'fc00::1234',
        'ff02::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        '::ffff:7f00:0001',
      ];
      for (const ip of blockedIps) {
        expect(isPrivateOrReservedIp(ip)).toBe(true);
      }
      expect(isPrivateOrReservedIp('142.250.185.46')).toBe(false);
      expect(isPrivateOrReservedIp('2607:f8b0:4005:80b::200e')).toBe(false);
    });

    it('8. enforces strict YouTube allowlist and canonicalization', () => {
      expect(assertAllowedExternalVideoUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
      );
      expect(assertAllowedExternalVideoUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
      );
      expect(() => assertAllowedExternalVideoUrl('http://www.youtube.com/watch?v=dQw4w9WgXcQ')).toThrow(/HTTPS/i);
      expect(() => assertAllowedExternalVideoUrl('https://169.254.169.254/latest/meta-data')).toThrow(/Unsupported media host/i);
      expect(() => assertAllowedExternalVideoUrl('https://evil.example/video.mp4')).toThrow(/Unsupported media host/i);
      expect(() => assertAllowedExternalVideoUrl('https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ')).toThrow(/Credentials/i);
      expect(() => assertAllowedExternalVideoUrl('https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ')).toThrow(/port/i);
    });

    it('9. blocks DNS rebinding and HTTP redirects to internal/metadata destinations', async () => {
      const rebindingLookup = vi.fn(async () => [{ address: '169.254.169.254', family: 4 }]);
      await expect(
        resolveAndAssertSafePublicUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
          lookupImpl: rebindingLookup,
          requireAllowlistedVideoHost: true,
        })
      ).rejects.toThrow(/SSRF protection blocked DNS resolution/i);

      const safeLookup = vi.fn(async () => [{ address: '142.250.185.46', family: 4 }]);
      const redirectFetch = vi.fn(async () => ({
        status: 302,
        headers: { get: (h: string) => (h.toLowerCase() === 'location' ? 'http://127.0.0.1:8080/secret' : null) },
      }));

      await expect(
        safeFetchWithValidatedRedirects('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
          fetchImpl: redirectFetch,
          lookupImpl: safeLookup,
          requireAllowlistedVideoHost: true,
        })
      ).rejects.toThrow(/HTTPS/i);
    });
  });

  describe('D. Terminal Stale Job Recovery & Streaming Render Upload', () => {
    it('10. ensures recover_stale_worker_jobs updates linked projects & clips consistently and enforces backoff', () => {
      const sql = fs.readFileSync(
        path.resolve(__dirname, '../supabase/migrations/20261128000001_phase_e2_hardening.sql'),
        'utf-8'
      );
      expect(sql).toContain("next_retry_at <= pg_catalog.now()");
      expect(sql).toContain("SET status = 'failed'");
      expect(sql).toContain("UPDATE public.projects p");
      expect(sql).toContain("UPDATE public.clips c");
    });

    it('11. verifies renderWorker streams MP4 uploads from disk instead of full-buffer fs.readFileSync', async () => {
      const renderSrc = fs.readFileSync(path.resolve(__dirname, '../server/renderWorker.js'), 'utf-8');
      expect(renderSrc).not.toContain('fs.readFileSync(outputVideoPath)');
      expect(renderSrc).toContain('streamFileToSignedUploadUrl');

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-stream-test-'));
      tempFiles.push(tmpDir);
      const videoPath = path.join(tmpDir, 'large_sample.mp4');

      // 4 MB synthetic stream payload
      const payload = crypto.randomBytes(4 * 1024 * 1024);
      const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
      fs.writeFileSync(videoPath, payload);

      const receivedChunks: Buffer[] = [];
      let receivedHeaders: http.IncomingHttpHeaders = {};
      const server = http.createServer((req, res) => {
        receivedHeaders = req.headers;
        req.on('data', (c) => receivedChunks.push(c));
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Key: 'rendered-clips/test.mp4' }));
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as any).port;

      try {
        const uploadedSize = await streamFileToSignedUploadUrl({
          filePath: videoPath,
          signedUrl: `http://127.0.0.1:${port}/upload/test.mp4?token=sig123`,
          contentType: 'video/mp4',
        });

        expect(uploadedSize).toBe(payload.length);
        const receivedBuf = Buffer.concat(receivedChunks);
        const actualSha = crypto.createHash('sha256').update(receivedBuf).digest('hex');
        expect(actualSha).toBe(expectedSha);
        expect(receivedHeaders['content-type']).toBe('video/mp4');
        expect(Number(receivedHeaders['content-length'])).toBe(payload.length);
      } finally {
        server.close();
      }
    });
  });

  describe('E. BYOK Headers, Honest AI Failure & Docker/CORS Contracts', () => {
    it('12. verifies workers use x-goog-api-key header, remove metadata_only fallback, and pin Docker yt-dlp hash', () => {
      const aiWorkerSrc = fs.readFileSync(path.resolve(__dirname, '../server/aiWorker.js'), 'utf-8');
      const mediaPipeSrc = fs.readFileSync(path.resolve(__dirname, '../server/aiMediaPipeline.js'), 'utf-8');
      const dockerSrc = fs.readFileSync(path.resolve(__dirname, '../Dockerfile.worker'), 'utf-8');
      const corsSrc = fs.readFileSync(path.resolve(__dirname, '../supabase/functions/_shared/cors.ts'), 'utf-8');
      const delAcctSrc = fs.readFileSync(path.resolve(__dirname, '../supabase/functions/delete-account/index.ts'), 'utf-8');

      expect(aiWorkerSrc).toContain("'x-goog-api-key': userGeminiKey");
      expect(aiWorkerSrc).not.toContain('metadata_only');
      expect(aiWorkerSrc).not.toContain('?key=${userGeminiKey}');
      expect(mediaPipeSrc).toContain("'x-goog-api-key': geminiApiKey");
      expect(mediaPipeSrc).not.toContain('?key=${geminiApiKey}');

      expect(dockerSrc).toContain('ARG YTDLP_VERSION=');
      expect(dockerSrc).toContain('ARG YTDLP_SHA256=');
      expect(dockerSrc).toContain('sha256sum -c -');

      expect(corsSrc).not.toContain("|| '*'");
      expect(delAcctSrc).toContain('DELETE_MY_ACCOUNT');
      expect(delAcctSrc).toContain("purgeUserBucket(supabaseAdmin, 'raw-videos', user.id)");
      expect(delAcctSrc).toContain("purgeUserBucket(supabaseAdmin, 'rendered-clips', user.id)");

      expect(classifyWorkerError(new Error("Sign in to confirm you're not a bot. Use --cookies")).retryable).toBe(false);
      expect(classifyWorkerError(new Error('YouTube video could not be accessed by Gemini')).retryable).toBe(false);
    });

    it('13. enqueues auto_render clips strictly via admit_worker_job_with_quota and sets rendering/completed states', async () => {
      const updates: Array<{ table: string; data: any }> = [];
      const admittedClips: string[] = [];

      const mockSupabase = {
        from: (table: string) => {
          if (table === 'user_entitlements') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { max_render_duration_seconds: 180 }, error: null }),
                }),
              }),
            };
          }
          if (table === 'clips') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    order: async () => ({
                      data: [
                        { id: 'clip-1', title: 'Top Hook', start_time: 5, end_time: 35, virality_score: 95, status: 'ready' },
                        { id: 'clip-2', title: 'Second Hook', start_time: 40, end_time: 80, virality_score: 88, status: 'ready' },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (data: any) => ({
                eq: () => ({
                  eq: async () => {
                    updates.push({ table, data });
                    return { error: null };
                  },
                }),
              }),
            };
          }
          if (table === 'worker_jobs') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    in: async () => ({ data: [], error: null }),
                  }),
                }),
              }),
            };
          }
          return {
            update: (data: any) => ({
              eq: () => ({
                eq: async () => {
                  updates.push({ table, data });
                  return { error: null };
                },
              }),
            }),
          };
        },
        rpc: async (fnName: string, params: any) => {
          expect(fnName).toBe('admit_worker_job_with_quota');
          admittedClips.push(params.p_payload.clip_id);
          return { data: [{ admitted: true, job_id: 'job-auto-1' }], error: null };
        },
      };

      const res = await enqueueAutoRenderClips(mockSupabase as any, {
        project: {
          id: 'proj-1',
          user_id: 'user-1',
          workflow: 'auto_render',
          output_ratio: '9:16',
          caption_preset: 'hormozi',
        },
        maxEnqueue: 1,
      });

      expect(res.queued).toBe(1);
      expect(admittedClips).toEqual(['clip-1']);
      expect(updates).toContainEqual({ table: 'clips', data: { status: 'rendering' } });
      expect(updates).toContainEqual({ table: 'projects', data: { status: 'rendering' } });

      // Non auto_render workflow must be untouched
      const skipped = await enqueueAutoRenderClips(mockSupabase as any, {
        project: { id: 'proj-2', user_id: 'user-1', workflow: 'review_first' },
        maxEnqueue: 2,
      });
      expect(skipped.queued).toBe(0);
    });
  });
});
