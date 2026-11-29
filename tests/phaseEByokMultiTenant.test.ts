import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { parse } from 'pgsql-parser';
import {
  loadMasterKeyRing,
  encryptByokApiKey,
  decryptByokApiKey,
  maskGeminiApiKey,
  assertValidGeminiKeyFormat,
} from '../server/cryptoByok.js';
import {
  verifyMediaFileSignature,
  cleanupLocalFiles,
} from '../server/aiMediaPipeline.js';
import {
  validateWorkerEnvironment,
  FORBIDDEN_PRODUCTION_PROJECT_REF,
} from '../server/workerEnv.js';
import { validateVideoFileSignature } from '../src/services/validation';

describe('Phase E: Multi-Tenant BYOK, Public SaaS Security & Quotas', () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    cleanupLocalFiles(tempFiles);
    tempFiles.length = 0;
  });

  describe('1. PostgreSQL Migration 20261128000000 (BYOK & Quota Security)', () => {
    const migrationPath = path.resolve(
      __dirname,
      '../supabase/migrations/20261128000000_phase_e_byok_quotas.sql'
    );
    const migrationSql = fs.readFileSync(migrationPath, 'utf-8');

    it('parses Phase E migration cleanly with PostgreSQL AST parser', async () => {
      const parsed = await parse(migrationSql);
      expect(parsed).toBeDefined();
      expect(parsed.stmts.length).toBeGreaterThanOrEqual(20);
    });

    it('isolates encrypted user_ai_credentials strictly to service_role and revokes authenticated writes on quotas', () => {
      expect(migrationSql).toContain(
        'REVOKE ALL ON TABLE public.user_ai_credentials FROM PUBLIC, anon, authenticated;'
      );
      expect(migrationSql).toContain('GRANT ALL ON TABLE public.user_ai_credentials TO service_role;');

      expect(migrationSql).toContain(
        'REVOKE ALL ON TABLE public.user_entitlements FROM PUBLIC, anon, authenticated;'
      );
      expect(migrationSql).toContain('GRANT SELECT ON TABLE public.user_entitlements TO authenticated;');

      expect(migrationSql).toContain(
        'REVOKE ALL ON TABLE public.user_usage_counters FROM PUBLIC, anon, authenticated;'
      );
      expect(migrationSql).toContain('GRANT SELECT ON TABLE public.user_usage_counters TO authenticated;');

      expect(migrationSql).toContain(
        'REVOKE ALL ON TABLE public.security_events FROM PUBLIC, anon, authenticated;'
      );
    });

    it('restricts SECURITY DEFINER quota RPCs with empty search_path strictly to service_role', () => {
      expect(migrationSql).toContain('CREATE OR REPLACE FUNCTION public.admit_worker_job_with_quota');
      expect(migrationSql).toContain('CREATE OR REPLACE FUNCTION public.record_worker_completion_usage');
      expect(migrationSql).toContain('CREATE OR REPLACE FUNCTION public.sync_user_storage_usage');

      const searchPathMatches = migrationSql.match(/SET search_path\s*=\s*''/g);
      expect(searchPathMatches?.length).toBeGreaterThanOrEqual(4);

      expect(migrationSql).toContain(
        'GRANT EXECUTE ON FUNCTION public.admit_worker_job_with_quota(pg_catalog.uuid, pg_catalog.uuid, pg_catalog.text, pg_catalog.jsonb, pg_catalog.int4) TO service_role;'
      );
      expect(migrationSql).not.toMatch(/GRANT EXECUTE ON FUNCTION .*admit_worker_job_with_quota.* TO .*(authenticated|anon)/i);
    });
  });

  describe('2. Authenticated AES-256-GCM BYOK Encryption & Tenant Binding', () => {
    const masterV1 = crypto.randomBytes(32).toString('base64');
    const masterV2 = crypto.randomBytes(32).toString('base64');

    it('encrypts with unique IVs, decrypts identically for the owning tenant, and masks hints safely', () => {
      const ring = loadMasterKeyRing({ BYOK_ENCRYPTION_KEY_V1: masterV1, BYOK_ACTIVE_KEY_VERSION: '1' });
      const userId = 'user-aaaa-1111-2222-333333333333';
      const secretKey = 'AIzaSyTestKeyForUserA_9876543210XyZ';

      const sealed1 = encryptByokApiKey({ apiKey: secretKey, userId, keyRing: ring });
      const sealed2 = encryptByokApiKey({ apiKey: secretKey, userId, keyRing: ring });

      expect(sealed1.key_iv).not.toBe(sealed2.key_iv);
      expect(sealed1.encrypted_api_key).not.toBe(sealed2.encrypted_api_key);
      expect(sealed1.encrypted_api_key).not.toContain(secretKey);
      expect(sealed1.key_masked_hint).toBe('AIza••••••••0XyZ');
      expect(maskGeminiApiKey(secretKey)).toBe('AIza••••••••0XyZ');

      const plain = decryptByokApiKey({ ...sealed1, userId, keyRing: ring });
      expect(plain).toBe(secretKey);
    });

    it('blocks cross-user ciphertext transplant (AAD tenant isolation) and detects tampering', () => {
      const ring = loadMasterKeyRing({ BYOK_ENCRYPTION_KEY_V1: masterV1 });
      const userA = 'aaaa1111-0000-0000-0000-000000000001';
      const userB = 'bbbb2222-0000-0000-0000-000000000002';
      const keyA = 'AIzaSyUserASecretKeyValue_123456789';

      const sealedA = encryptByokApiKey({ apiKey: keyA, userId: userA, keyRing: ring });

      // Attempting to decrypt User A's encrypted record as User B MUST fail GCM tag authentication
      expect(() =>
        decryptByokApiKey({ ...sealedA, userId: userB, keyRing: ring })
      ).toThrow();

      // Tampering with ciphertext fails authentication
      const tampered = Buffer.from(sealedA.encrypted_api_key, 'base64');
      tampered[0] ^= 0xff;
      expect(() =>
        decryptByokApiKey({
          ...sealedA,
          encrypted_api_key: tampered.toString('base64'),
          userId: userA,
          keyRing: ring,
        })
      ).toThrow();
    });

    it('supports seamless key rotation across versions V1 -> V2', () => {
      const ringV1 = loadMasterKeyRing({ BYOK_ENCRYPTION_KEY_V1: masterV1, BYOK_ACTIVE_KEY_VERSION: '1' });
      const ringV2 = loadMasterKeyRing({
        BYOK_ENCRYPTION_KEY_V1: masterV1,
        BYOK_ENCRYPTION_KEY_V2: masterV2,
        BYOK_ACTIVE_KEY_VERSION: '2',
      });

      const userId = 'user-rotate-1111-2222-3333';
      const oldRecord = encryptByokApiKey({ apiKey: 'AIzaSyOldKey_1234567890ABCDEF', userId, keyRing: ringV1 });
      expect(oldRecord.encryption_key_version).toBe(1);

      const newRecord = encryptByokApiKey({ apiKey: 'AIzaSyNewKey_0987654321FEDCBA', userId, keyRing: ringV2 });
      expect(newRecord.encryption_key_version).toBe(2);

      expect(decryptByokApiKey({ ...oldRecord, userId, keyRing: ringV2 })).toBe('AIzaSyOldKey_1234567890ABCDEF');
      expect(decryptByokApiKey({ ...newRecord, userId, keyRing: ringV2 })).toBe('AIzaSyNewKey_0987654321FEDCBA');
    });

    it('rejects weak/malformed master secrets and malformed Gemini keys', () => {
      expect(() => loadMasterKeyRing({ BYOK_ENCRYPTION_KEY: 'too-short' })).toThrow(/32 bytes/i);
      expect(() => assertValidGeminiKeyFormat('short')).toThrow(/invalid/i);
      expect(() => assertValidGeminiKeyFormat('AIzaSyHasWhitespace InsideKeyValue1234')).toThrow(/invalid/i);
    });
  });

  describe('3. Magic-Byte File Signature & Worker BYOK Isolation Contracts', () => {
    it('accepts genuine MP4/WebM container headers and rejects spoofed executables in both server and client', async () => {
      const mp4Path = path.join(os.tmpdir(), `clipforge_sig_ok_${Date.now()}.mp4`);
      const fakeExePath = path.join(os.tmpdir(), `clipforge_sig_bad_${Date.now()}.mp4`);
      tempFiles.push(mp4Path, fakeExePath);

      const mp4Bytes = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from('ftypisom00000200', 'ascii')]);
      const exeBytes = Buffer.from('MZ\x90\x00This is an executable disguised as mp4', 'ascii');
      fs.writeFileSync(mp4Path, mp4Bytes);
      fs.writeFileSync(fakeExePath, exeBytes);

      expect(verifyMediaFileSignature(mp4Path)).toBe('mp4_mov');
      await expect(Promise.resolve().then(() => verifyMediaFileSignature(fakeExePath))).rejects.toThrow(/spoofed file signature/i);

      const mockMp4File = {
        name: 'clip.mp4',
        size: mp4Bytes.length,
        type: 'video/mp4',
        slice: (s: number, e: number) => ({
          arrayBuffer: async () => mp4Bytes.buffer.slice(mp4Bytes.byteOffset + s, mp4Bytes.byteOffset + e),
        }),
      } as unknown as File;
      const mockExeFile = {
        name: 'malware.mp4',
        size: exeBytes.length,
        type: 'video/mp4',
        slice: (s: number, e: number) => ({
          arrayBuffer: async () => exeBytes.buffer.slice(exeBytes.byteOffset + s, exeBytes.byteOffset + e),
        }),
      } as unknown as File;

      expect((await validateVideoFileSignature(mockMp4File)).isValid).toBe(true);
      expect((await validateVideoFileSignature(mockExeFile)).isValid).toBe(false);
    });

    it('verifies aiWorker uses per-user encrypted BYOK keys with zero shared fallback and renderWorker stays key-independent', () => {
      const aiWorkerSrc = fs.readFileSync(path.resolve(__dirname, '../server/aiWorker.js'), 'utf-8');
      const renderWorkerSrc = fs.readFileSync(path.resolve(__dirname, '../server/renderWorker.js'), 'utf-8');
      const manageByokSrc = fs.readFileSync(
        path.resolve(__dirname, '../supabase/functions/manage-byok-key/index.ts'),
        'utf-8'
      );
      const processAiFnSrc = fs.readFileSync(
        path.resolve(__dirname, '../supabase/functions/process-video-ai/index.ts'),
        'utf-8'
      );
      const byokServiceSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/services/byokService.ts'),
        'utf-8'
      );

      // AI worker: must require BYOK master key, decrypt project.user_id credential, and zero out key in finally
      expect(aiWorkerSrc).toContain('requireByokMasterKey: true');
      expect(aiWorkerSrc).toContain('requireGeminiKey: false');
      expect(aiWorkerSrc).toContain('decryptByokApiKey');
      expect(aiWorkerSrc).toContain('userGeminiKey = null');
      expect(aiWorkerSrc).not.toContain('process.env.GEMINI_API_KEY');

      // Render worker: completely independent of Gemini / BYOK keys
      expect(renderWorkerSrc).toContain('requireGeminiKey: false');
      expect(renderWorkerSrc).not.toContain('decryptByokApiKey');
      expect(renderWorkerSrc).not.toContain('BYOK_ENCRYPTION_KEY');

      // Edge Function admission enforces BYOK + quota admission and never returns ciphertext
      expect(manageByokSrc).not.toContain('encrypted_api_key,');
      expect(processAiFnSrc).toContain('BYOK_KEY_MISSING');
      expect(processAiFnSrc).toContain('admit_worker_job_with_quota');

      // Browser service never persists keys into localStorage or sessionStorage
      expect(byokServiceSrc).not.toMatch(/\b(localStorage|sessionStorage)\.(setItem|getItem|removeItem)/);
    });

    it('blocks production worker execution unless BOTH allowProduction and CLIPFORGE_ALLOW_PRODUCTION=true are set', () => {
      const prevUrl = process.env.SUPABASE_URL;
      const prevSrv = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const prevAllow = process.env.CLIPFORGE_ALLOW_PRODUCTION;
      const prevEnvFile = process.env.ENV_FILE;

      try {
        process.env.ENV_FILE = '.env.staging';
        process.env.SUPABASE_URL = `https://${FORBIDDEN_PRODUCTION_PROJECT_REF}.supabase.co`;
        process.env.SUPABASE_SERVICE_ROLE_KEY = 'dummy-role-key';
        delete process.env.CLIPFORGE_ALLOW_PRODUCTION;

        expect(() =>
          validateWorkerEnvironment({
            requiredProjectRef: FORBIDDEN_PRODUCTION_PROJECT_REF,
            allowProduction: true,
            requireServiceRole: true,
          })
        ).toThrow(/CRITICAL SECURITY VIOLATION/);
      } finally {
        if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
        else delete process.env.SUPABASE_URL;
        if (prevSrv !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSrv;
        else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (prevAllow !== undefined) process.env.CLIPFORGE_ALLOW_PRODUCTION = prevAllow;
        else delete process.env.CLIPFORGE_ALLOW_PRODUCTION;
        if (prevEnvFile !== undefined) process.env.ENV_FILE = prevEnvFile;
        else delete process.env.ENV_FILE;
      }
    });
  });
});
