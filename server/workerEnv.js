/**
 * ClipForge Background Worker Environment Guard & Project Reference Validator
 *
 * Enforces strict environment isolation and production protection for background daemons:
 * 1. Explicitly validates target Supabase project reference BEFORE establishing database connections.
 * 2. Mandates that staging workers strictly target 'ultzosgvyykxsxndblwk'.
 * 3. Hard-fails immediately if the target project matches production ('hknzwvvjiwblzkcdkruh').
 * 4. Refuses startup if the project reference cannot be determined.
 * 5. Prohibits silent fallback to .env when targeting staging.
 * 6. Guarantees zero secret leakage in logs or error messages.
 */

import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ALLOWED_STAGING_PROJECT_REF = 'ultzosgvyykxsxndblwk';
export const FORBIDDEN_PRODUCTION_PROJECT_REF = 'hknzwvvjiwblzkcdkruh';

/**
 * Extracts the project reference identifier from a Supabase URL.
 * Standard format: https://<project-ref>.supabase.co
 */
export function extractProjectRef(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  const match = trimmed.match(/^https?:\/\/([a-z0-9_-]+)\.supabase\.co(?::\d+)?(?:\/.*)?$/i);
  if (match) {
    return match[1].toLowerCase();
  }
  // Check for local development or custom host
  if (trimmed.includes('127.0.0.1') || trimmed.includes('localhost')) {
    return 'local-dev';
  }
  return null;
}

/**
 * Parses an environment file into key-value pairs without executing or printing values.
 */
export function parseEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf-8');
  const result = {};
  content.split('\n').forEach((line) => {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (match) {
      let v = match[2] || '';
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      result[match[1]] = v.trim();
    }
  });
  return result;
}

/**
 * Resolves the candidate environment file path.
 * Refuses silent fallback to .env if allowDefaultFallback is false.
 */
export function resolveEnvFilePath({
  envFile,
  nodeEnv,
  allowDefaultFallback = false,
  envSource = process.env,
}) {
  const rootDir = path.resolve(__dirname, '..');

  // 1. Explicit ENV_FILE takes highest priority
  if (envFile) {
    const resolved = path.isAbsolute(envFile) ? envFile : path.join(rootDir, envFile);
    if (!fs.existsSync(resolved)) {
      throw new Error(`[Security Guard] Configured ENV_FILE "${envFile}" was not found at "${resolved}".`);
    }
    return resolved;
  }

  // 2. Explicit NODE_ENV (e.g. staging -> .env.staging, production -> .env.production OR pure env vars)
  if (nodeEnv) {
    const candidateName = `.env.${nodeEnv}`;
    const resolved = path.join(rootDir, candidateName);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
    const candidateLocal = path.join(rootDir, `.env.${nodeEnv}.local`);
    if (fs.existsSync(candidateLocal)) {
      return candidateLocal;
    }

    // Containerized / PaaS deployments commonly inject secrets via environment variables only
    if (nodeEnv === 'production' || nodeEnv === 'staging') {
      const hasInjectedSupabaseUrl = Boolean(envSource?.SUPABASE_URL || envSource?.VITE_SUPABASE_URL);
      const hasInjectedServiceKey = Boolean(envSource?.SUPABASE_SERVICE_ROLE_KEY || envSource?.SUPABASE_SECRET_KEY);
      if (hasInjectedSupabaseUrl || hasInjectedServiceKey) {
        return null; // Pure process.env mode (never fall back to .env)
      }
      throw new Error(
        `[Security Guard] ${nodeEnv === 'production' ? 'Production' : 'Staging'} worker requires configuration via .env.${nodeEnv} or environment variables ` +
        `(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY${nodeEnv === 'production' ? ', BYOK_ENCRYPTION_KEY_V1' : ''}). None were found.`
      );
    }

    // In automated test environments (Vitest / CI), fall back to .env.staging or .env.staging.example
    if (nodeEnv === 'test') {
      const stagingCandidate = path.join(rootDir, '.env.staging');
      if (fs.existsSync(stagingCandidate)) {
        return stagingCandidate;
      }
      const exampleCandidate = path.join(rootDir, '.env.staging.example');
      if (fs.existsSync(exampleCandidate)) {
        return exampleCandidate;
      }
    }
    throw new Error(`[Security Guard] Environment file for NODE_ENV="${nodeEnv}" was not found (checked ${candidateName} and ${candidateName}.local).`);
  }

  // 3. Prohibit silent fallback to .env unless explicitly allowed
  if (!allowDefaultFallback) {
    throw new Error(
      `[Security Guard] Missing explicit environment configuration. Neither ENV_FILE nor NODE_ENV is set. ` +
      `Silent fallback to default ".env" is strictly forbidden to prevent accidental connection to production.`
    );
  }

  const defaultEnvPath = path.join(rootDir, '.env');
  if (fs.existsSync(defaultEnvPath)) {
    return defaultEnvPath;
  }

  return null;
}

/**
 * Validates worker environment configuration and enforces project isolation.
 * Throws an Error with a clear diagnostic message if any safety check fails.
 */
export function validateWorkerEnvironment(options = {}) {
  const {
    requiredProjectRef = ALLOWED_STAGING_PROJECT_REF,
    allowDefaultFallback = false,
    allowProduction = false,
    requireServiceRole = true,
    requireGeminiKey = false,
    requireByokMasterKey = false,
    logger = console,
  } = options;

  const envFile = process.env.ENV_FILE;
  const nodeEnv = process.env.NODE_ENV;

  const envPath = resolveEnvFilePath({ envFile, nodeEnv, allowDefaultFallback });
  const fileVars = envPath ? parseEnvFile(envPath) : {};

  // Resolve values: process.env takes precedence over fileVars
  const supabaseUrl = process.env.SUPABASE_URL || fileVars.SUPABASE_URL || process.env.VITE_SUPABASE_URL || fileVars.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || fileVars.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || fileVars.SUPABASE_SECRET_KEY;
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY || fileVars.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || fileVars.SUPABASE_PUBLISHABLE_KEY;
  const geminiApiKey = process.env.GEMINI_API_KEY || fileVars.GEMINI_API_KEY;
  const openRouterApiKey = process.env.OPENROUTER_API_KEY || fileVars.OPENROUTER_API_KEY;
  const geminiModel = process.env.GEMINI_MODEL || fileVars.GEMINI_MODEL || 'gemini-3.5-flash-lite';

  // Collect BYOK master key material from env or file without logging secrets
  const byokEnv = {};
  for (const [k, v] of Object.entries({ ...fileVars, ...process.env })) {
    if (k === 'BYOK_ENCRYPTION_KEY' || k === 'BYOK_ACTIVE_KEY_VERSION' || /^BYOK_ENCRYPTION_KEY_V\d+$/.test(k)) {
      if (v) byokEnv[k] = v;
    }
  }

  // Check 1: Supabase URL existence
  if (!supabaseUrl) {
    throw new Error('[Security Guard] Fatal: Missing SUPABASE_URL in environment or specified env file.');
  }

  // Check 2: Parse effective project reference
  const effectiveProjectRef = extractProjectRef(supabaseUrl);
  if (!effectiveProjectRef) {
    throw new Error(
      `[Security Guard] Fatal: Could not determine Supabase project reference from SUPABASE_URL. Refusing startup.`
    );
  }

  // Check 3: Absolute production prohibition unless explicitly authorized for production supervisor
  if (effectiveProjectRef === FORBIDDEN_PRODUCTION_PROJECT_REF && !(allowProduction && process.env.CLIPFORGE_ALLOW_PRODUCTION === 'true')) {
    throw new Error(
      `[Security Guard] CRITICAL SECURITY VIOLATION: Target project "${effectiveProjectRef}" matches the ` +
      `FORBIDDEN PRODUCTION project (${FORBIDDEN_PRODUCTION_PROJECT_REF}). Background workers are strictly prohibited ` +
      `from executing against production without explicit authorization. Execution terminated immediately.`
    );
  }

  // Check 4: Enforce required target project reference
  if (requiredProjectRef && effectiveProjectRef !== requiredProjectRef) {
    throw new Error(
      `[Security Guard] Fatal: Target project "${effectiveProjectRef}" does not match the required ` +
      `permitted project "${requiredProjectRef}". Refusing startup.`
    );
  }

  // Check 5: Service Role Key requirement for workers
  if (requireServiceRole && !serviceRoleKey) {
    throw new Error(
      `[Security Guard] Fatal: SUPABASE_SERVICE_ROLE_KEY is not set. Background workers require service_role ` +
      `privileges to access queue RPCs and private storage. Refusing startup.`
    );
  }

  // Check 6: Legacy shared Gemini API key check (deprecated under BYOK; kept optional for compat)
  if (requireGeminiKey && !geminiApiKey && !openRouterApiKey) {
    throw new Error(
      `[Security Guard] Fatal: GEMINI_API_KEY is not set in environment or env file. AI worker requires valid AI credentials.`
    );
  }

  // Check 7: BYOK Master Encryption Key check (supports V1, V2, ... rotation)
  const hasAnyMasterKey = Object.keys(byokEnv).some(
    (k) => k === 'BYOK_ENCRYPTION_KEY' || /^BYOK_ENCRYPTION_KEY_V\d+$/.test(k)
  );
  if (requireByokMasterKey && !hasAnyMasterKey) {
    throw new Error(
      `[Security Guard] Fatal: BYOK_ENCRYPTION_KEY_V1 (or another BYOK_ENCRYPTION_KEY_V<n>) is required to decrypt customer Gemini keys.`
    );
  }

  const relativeEnvPath = envPath ? path.basename(envPath) : 'process.env only';
  logger.log(
    `[Security Guard] Environment isolation verified: Target project "${effectiveProjectRef}" matches permitted project "${requiredProjectRef || effectiveProjectRef}" (loaded from ${relativeEnvPath}).`
  );

  return {
    supabaseUrl,
    serviceRoleKey,
    supabaseKey: serviceRoleKey || anonKey,
    geminiApiKey,
    openRouterApiKey,
    geminiModel,
    byokEnv,
    projectRef: effectiveProjectRef,
    envPath,
  };
}

/**
 * Creates a consistent graceful shutdown coordinator for worker daemons.
 */
export function createShutdownHandler({ workerName = 'Worker', getActiveAbortController, onCleanup }) {
  let isShuttingDown = false;

  const handleSignal = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\n[ClipForge ${workerName}] Received ${signal}. Initiating graceful shutdown...`);

    const controller = getActiveAbortController ? getActiveAbortController() : null;
    if (controller) {
      controller.abort(new Error(`Worker process received ${signal}; aborting in-flight job.`));
    }

    if (onCleanup) {
      try {
        onCleanup();
      } catch (err) {
        console.warn(`[ClipForge ${workerName}] Error during shutdown cleanup:`, err.message);
      }
    }

    setTimeout(() => {
      console.log(`[ClipForge ${workerName}] Clean exit completed.`);
      process.exit(0);
    }, 1500).unref();
  };

  const registerSignals = () => {
    process.on('SIGINT', () => handleSignal('SIGINT'));
    process.on('SIGTERM', () => handleSignal('SIGTERM'));
  };

  return {
    isShuttingDown: () => isShuttingDown,
    handleSignal,
    registerSignals,
  };
}

/**
 * Checks Node.js runtime major version against Node 20+ recommendation.
 */
export function checkNodeCompatibility(nodeVersion = process.versions?.node || '0.0.0') {
  const clean = String(nodeVersion).replace(/^v/, '');
  const major = Number(clean.split('.')[0]) || 0;
  const meetsMinimum = major >= 20;
  return {
    version: clean,
    major,
    meetsMinimum,
    message: meetsMinimum
      ? `Node.js v${clean} meets the Node >= 20 LTS requirement.`
      : `Node.js v${clean} detected; Node >= 20 is recommended by @supabase/supabase-js.`,
  };
}

/**
 * Atomically claims a specific worker job for single-job CLI execution,
 * ensuring a real lease_token and status='processing' row exists in DB before execution.
 */
export async function claimSpecificWorkerJob(
  supabase,
  {
    jobId = null,
    projectId = null,
    jobType,
    workerNodeId,
    allowRequeueCompleted = false,
  }
) {
  let query = supabase
    .from('worker_jobs')
    .select('*')
    .eq('job_type', jobType);

  if (jobId) {
    query = query.eq('id', jobId);
  } else if (projectId) {
    query = query.eq('project_id', projectId);
  } else {
    throw new Error('Either jobId or projectId must be provided to claim a single worker job.');
  }

  const { data: existingJob, error: fetchErr } = await query
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(`Failed to lookup worker job: ${fetchErr.message}`);
  }
  if (!existingJob) {
    return null;
  }

  if (existingJob.status === 'processing') {
    throw new Error(`Job ${existingJob.id} is already being processed by another worker (${existingJob.worker_node_id || 'unknown'}).`);
  }

  if (existingJob.status === 'completed' && !allowRequeueCompleted) {
    throw new Error(`Job ${existingJob.id} is already completed. Refusing duplicate execution.`);
  }

  const freshLeaseToken = crypto.randomUUID();
  const nextAttempts = existingJob.status === 'completed' ? 1 : (existingJob.attempts || 0) + 1;
  const nowIso = new Date().toISOString();

  const { data: claimedJob, error: claimErr } = await supabase
    .from('worker_jobs')
    .update({
      status: 'processing',
      worker_node_id: workerNodeId,
      lease_token: freshLeaseToken,
      started_at: nowIso,
      last_heartbeat_at: nowIso,
      completed_at: null,
      error_message: null,
      attempts: nextAttempts,
    })
    .eq('id', existingJob.id)
    .eq('status', existingJob.status)
    .select()
    .maybeSingle();

  if (claimErr || !claimedJob) {
    throw new Error(`Could not acquire atomic lock for job ${existingJob.id}: ${claimErr?.message || 'concurrent claim detected'}.`);
  }

  return claimedJob;
}

/**
 * Releases an active job lease cleanly when the worker exits due to SIGINT/SIGTERM,
 * guarded strictly by lease_token so an expired worker never overwrites another node.
 */
export async function releaseJobOnGracefulShutdown(
  supabase,
  { jobId, leaseToken, projectId = null, clipId = null, logger = console }
) {
  if (!jobId || !leaseToken) return false;

  try {
    const { data: releasedRow, error } = await supabase
      .from('worker_jobs')
      .update({
        status: 'pending',
        worker_node_id: null,
        lease_token: null,
        last_heartbeat_at: null,
        error_message: 'Job released cleanly during graceful worker shutdown',
      })
      .eq('id', jobId)
      .eq('lease_token', leaseToken)
      .eq('status', 'processing')
      .select('id')
      .maybeSingle();

    if (error || !releasedRow) {
      return false;
    }

    if (projectId) {
      await supabase
        .from('projects')
        .update({ status: 'queued' })
        .eq('id', projectId)
        .eq('status', 'analyzing');
    }

    if (clipId) {
      await supabase
        .from('clips')
        .update({ status: 'ready' })
        .eq('id', clipId)
        .eq('status', 'rendering');
    }

    logger.log(`[ClipForge Worker] Released lease for job ${jobId} cleanly back to pending queue.`);
    return true;
  } catch (err) {
    logger.warn(`[ClipForge Worker] Could not release job ${jobId} during shutdown:`, err.message);
    return false;
  }
}

/**
 * Validates that a storage_path belongs strictly to the owning userId folder
 * (or valid external-url://{projectId} marker when allowed) with no traversal.
 * Critical because service_role workers bypass Supabase Storage RLS.
 */
export function assertUserScopedStoragePath(
  storagePath,
  expectedUserId,
  { allowExternalUrl = false } = {}
) {
  if (!storagePath || typeof storagePath !== 'string') {
    throw new Error('[Security Guard] Missing storage_path.');
  }

  const trimmed = storagePath.trim();
  if (!trimmed || /[\r\n\0?#\\]/.test(trimmed) || trimmed.startsWith('/')) {
    throw new Error('[Security Guard] Invalid characters in storage_path.');
  }

  if (trimmed.startsWith('external-url://')) {
    if (!allowExternalUrl) {
      throw new Error('[Security Guard] External URL storage marker not permitted here.');
    }
    const suffix = trimmed.slice('external-url://'.length);
    if (!/^[0-9a-zA-Z_-]+$/.test(suffix)) {
      throw new Error('[Security Guard] Malformed external-url storage_path marker.');
    }
    return trimmed;
  }

  if (!expectedUserId || typeof expectedUserId !== 'string') {
    throw new Error('[Security Guard] Missing user ownership context for storage_path validation.');
  }

  const segments = trimmed.split('/');
  if (
    segments.length < 2 ||
    segments.some((s) => !s || s === '.' || s === '..') ||
    segments[0] !== expectedUserId
  ) {
    throw new Error(
      `[Security Guard] Forbidden storage_path "${trimmed}": violates per-user folder isolation (${expectedUserId}/*).`
    );
  }

  return trimmed;
}

/**
 * Rejects unsafe external media URLs (non-HTTPS, credentials-in-URL, loopback, RFC1918, metadata IPs)
 * to mitigate SSRF when invoking external media fetchers (e.g. yt-dlp).
 */
export const ALLOWED_EXTERNAL_VIDEO_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

function isPrivateOrReservedIpv4(ip) {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return true;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return true;
  const [a, b, c] = octets;

  if (a === 0 || a === 10 || a === 127) return true; // "this", RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true; // Benchmark / TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved (>= 240)
  return false;
}

/**
 * Validates whether an IPv4 or IPv6 address belongs to loopback, private, link-local,
 * metadata, CGNAT, ULA, IPv4-mapped IPv6, multicast, or reserved space.
 */
export function isPrivateOrReservedIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return true;
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (ipVersion !== 6) {
    return true;
  }

  if (ip === '::' || ip === '::1') return true; // Unspecified or loopback
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA fc00::/7
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // fe80::/10 link-local
  if (ip.startsWith('ff')) return true; // Multicast ff00::/8

  // Dotted-quad IPv4-mapped / IPv4-compatible IPv6 (e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254)
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    const embeddedV4 = lastColon !== -1 ? ip.slice(lastColon + 1) : ip;
    return isPrivateOrReservedIpv4(embeddedV4);
  }

  // Hex-form ::ffff:7f00:0001 -> decode last two hextets as IPv4
  const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const reconstructed = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateOrReservedIpv4(reconstructed);
  }

  // Documentation prefix 2001:db8::/32 or Teredo/6to4 edge cases
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return true;
  if (ip.startsWith('64:ff9b::') || ip.startsWith('100::')) return true;

  return false;
}

/**
 * Enforces an explicit domain allowlist (YouTube only) and canonicalizes external media URLs.
 */
export function assertAllowedExternalVideoUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('[Security Guard] Missing external video URL.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('[Security Guard] Malformed external video URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('[Security Guard] Only HTTPS external video URLs are permitted.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('[Security Guard] Credentials inside external video URL are forbidden.');
  }

  if (parsed.port) {
    throw new Error('[Security Guard] Non-standard URL ports are forbidden.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!ALLOWED_EXTERNAL_VIDEO_HOSTS.has(host)) {
    throw new Error(`[Security Guard] Unsupported media host "${host}". Only YouTube URLs are permitted.`);
  }

  if (host === 'youtu.be') {
    const seg = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    if (!YOUTUBE_ID_REGEX.test(seg)) {
      throw new Error('[Security Guard] Invalid youtu.be video ID.');
    }
    return `https://www.youtube.com/watch?v=${seg}`;
  }

  if (parsed.pathname === '/watch') {
    const v = parsed.searchParams.get('v') || '';
    if (!YOUTUBE_ID_REGEX.test(v)) {
      throw new Error('[Security Guard] Invalid YouTube watch video ID.');
    }
    return `https://www.youtube.com/watch?v=${v}`;
  }

  const pathMatch = parsed.pathname.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})(?:\/)?$/);
  if (pathMatch) {
    return `https://www.youtube.com/watch?v=${pathMatch[1]}`;
  }

  throw new Error('[Security Guard] Unsupported YouTube URL path format.');
}

/**
 * Rejects unsafe external media URLs (non-HTTPS, credentials-in-URL, non-standard ports,
 * loopback, RFC1918, CGNAT, ULA, IPv4-mapped IPv6, multicast, reserved, or metadata IPs).
 */
export function assertSafeExternalMediaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('[Security Guard] Missing external media URL.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('[Security Guard] Malformed external media URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('[Security Guard] Only HTTPS external media URLs are permitted.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('[Security Guard] Credentials inside external media URL are forbidden.');
  }

  if (parsed.port) {
    throw new Error('[Security Guard] Non-standard URL ports are forbidden.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    throw new Error(`[Security Guard] Refusing private or local media host "${host}".`);
  }

  if (net.isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
    throw new Error(`[Security Guard] Refusing private, loopback, link-local, or metadata IP host "${host}".`);
  }

  return parsed.toString();
}

/**
 * Resolves DNS records for a target URL and blocks any host whose resolved IPv4/IPv6
 * addresses fall inside private, loopback, link-local, metadata, or reserved ranges (anti-DNS rebinding).
 */
export async function resolveAndAssertSafePublicUrl(
  rawUrl,
  {
    lookupImpl = dns.lookup,
    requireAllowlistedVideoHost = false,
  } = {}
) {
  const canonicalUrl = requireAllowlistedVideoHost
    ? assertAllowedExternalVideoUrl(rawUrl)
    : assertSafeExternalMediaUrl(rawUrl);

  const parsed = new URL(canonicalUrl);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error(`[Security Guard] Refusing unsafe literal IP destination "${hostname}".`);
    }
    return { canonicalUrl, hostname, addresses: [hostname] };
  }

  const records = await lookupImpl(hostname, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    throw new Error(`[Security Guard] DNS resolution returned no addresses for host "${hostname}".`);
  }

  const addresses = [];
  for (const rec of list) {
    const addr = typeof rec === 'string' ? rec : rec?.address;
    if (!addr || isPrivateOrReservedIp(addr)) {
      throw new Error(`[Security Guard] SSRF protection blocked DNS resolution of "${hostname}" to private/metadata address.`);
    }
    addresses.push(addr);
  }

  return { canonicalUrl, hostname, addresses };
}

/**
 * Executes fetch() with manual redirect handling, validating every redirect hop URL
 * and resolved IPv4/IPv6 address against private/metadata ranges before following.
 */
export async function safeFetchWithValidatedRedirects(
  rawUrl,
  {
    fetchImpl = fetch,
    lookupImpl = dns.lookup,
    requireAllowlistedVideoHost = false,
    maxRedirects = 3,
    ...fetchOptions
  } = {}
) {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { canonicalUrl } = await resolveAndAssertSafePublicUrl(currentUrl, {
      lookupImpl,
      requireAllowlistedVideoHost,
    });

    const res = await fetchImpl(canonicalUrl, {
      ...fetchOptions,
      redirect: 'manual',
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) {
        throw new Error(`Redirect HTTP ${res.status} without Location header.`);
      }
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirect depth (${maxRedirects}).`);
      }
      currentUrl = new URL(location, canonicalUrl).toString();
      continue;
    }

    return res;
  }

  throw new Error('Unexpected redirect termination.');
}

/**
 * Upserts background worker heartbeat into public.worker_heartbeats for live UI availability checks.
 */
export async function recordWorkerHeartbeat(
  supabase,
  { workerNodeId, workerType, status = 'online', metadata = {} }
) {
  if (!supabase || !workerNodeId || !workerType) return;
  try {
    await supabase.from('worker_heartbeats').upsert({
      worker_node_id: workerNodeId,
      worker_type: workerType,
      status,
      last_seen_at: new Date().toISOString(),
      metadata,
    });
  } catch {
    // non-fatal heartbeat telemetry notice
  }
}

/**
 * Redacts tokens, API keys, signed URL query parameters, and JWTs from strings before logging.
 */
export function redactSensitiveText(input) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/([?&](?:token|key|api_key|apikey|X-Goog-[^=&]+|X-Amz-[^=&]+)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]+/g, '[REDACTED_KEY]')
    .replace(/\b(?:AIza|AQ\.)[0-9A-Za-z._-]{20,}/g, '[REDACTED_API_KEY]');
}

/**
 * Emits structured, secret-redacted operational logs for background workers.
 */
export function logWorkerEvent(level, component, event, fields = {}, logger = console) {
  const safeFields = {};
  for (const [k, v] of Object.entries(fields || {})) {
    safeFields[k] = typeof v === 'string' ? redactSensitiveText(v) : v;
  }
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    component,
    event,
    ...safeFields,
  });

  if (level === 'error') {
    logger.error(entry);
  } else if (level === 'warn') {
    logger.warn(entry);
  } else {
    logger.log(entry);
  }
}

/**
 * Starts a minimal non-secret HTTP /health check endpoint for production worker supervision.
 */
export function startWorkerHealthServer({ component, workerNodeId, projectRef, port, isReady }) {
  const numericPort = Number(port);
  if (!Number.isFinite(numericPort) || numericPort <= 0) {
    return { close: () => {} };
  }

  const startedAt = Date.now();
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health' || req.url === '/') {
      let healthy = true;
      try {
        if (typeof isReady === 'function') {
          healthy = Boolean(await isReady());
        }
      } catch {
        healthy = false;
      }
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: healthy ? 'ok' : 'unavailable',
          component,
          workerNodeId,
          projectRef,
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          nodeVersion: process.versions.node,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(numericPort, '0.0.0.0');
  server.unref();
  return {
    close: () => {
      try { server.close(); } catch {}
    },
  };
}

/**
 * Enqueues pending ffmpeg_render jobs for an auto_render project via admit_worker_job_with_quota,
 * strictly respecting plan concurrency, daily render limits, duration limits, and storage caps.
 */
export async function enqueueAutoRenderClips(
  supabase,
  { project, maxEnqueue = 1, logger = console }
) {
  if (!project || project.workflow !== 'auto_render') {
    return { queued: 0, remainingReady: 0, rejectedReason: null };
  }

  const { data: ent } = await supabase
    .from('user_entitlements')
    .select('max_render_duration_seconds')
    .eq('user_id', project.user_id)
    .maybeSingle();

  const maxDuration = Number(ent?.max_render_duration_seconds || 180);

  const [{ data: projectClips }, { data: activeRenderJobs }] = await Promise.all([
    supabase
      .from('clips')
      .select('id, title, start_time, end_time, virality_score, status')
      .eq('project_id', project.id)
      .eq('user_id', project.user_id)
      .order('virality_score', { ascending: false }),
    supabase
      .from('worker_jobs')
      .select('id, payload')
      .eq('project_id', project.id)
      .eq('job_type', 'ffmpeg_render')
      .in('status', ['pending', 'processing']),
  ]);

  const clipsList = projectClips || [];
  const activeClipIds = new Set(
    (activeRenderJobs || []).map((j) => j?.payload?.clip_id).filter(Boolean)
  );
  const readyClips = clipsList.filter(
    (c) => c.status === 'ready' && !activeClipIds.has(c.id)
  );

  let queued = 0;
  let rejectedReason = null;

  for (const clip of readyClips) {
    if (queued >= maxEnqueue) break;

    const clipDur = Number(clip.end_time) - Number(clip.start_time);
    if (!Number.isFinite(clipDur) || clipDur <= 0 || clipDur > maxDuration) {
      continue;
    }

    const { data: admitRows, error: admitErr } = await supabase.rpc('admit_worker_job_with_quota', {
      p_user_id: project.user_id,
      p_project_id: project.id,
      p_job_type: 'ffmpeg_render',
      p_payload: {
        clip_id: clip.id,
        output_ratio: project.output_ratio || '9:16',
        caption_preset: project.caption_preset || 'hormozi',
        crop_mode: 'center_crop',
        title: clip.title,
        start_time: clip.start_time,
        end_time: clip.end_time,
        auto_render: true,
      },
      p_burst_limit_per_min: 10,
    });

    if (admitErr) {
      rejectedReason = admitErr.message;
      logger.warn?.(`[Auto-Render] Quota RPC error for clip ${clip.id}: ${admitErr.message}`);
      break;
    }

    const admission = Array.isArray(admitRows) ? admitRows[0] : admitRows;
    if (!admission?.admitted || !admission?.job_id) {
      rejectedReason = admission?.error_code || 'QUOTA_OR_CONCURRENCY';
      logger.log?.(
        `[Auto-Render] Stopped enqueueing for project ${project.id}: ${admission?.error_message || rejectedReason}`
      );
      break;
    }

    await supabase
      .from('clips')
      .update({ status: 'rendering' })
      .eq('id', clip.id)
      .eq('user_id', project.user_id);

    queued += 1;
  }

  const remainingReady = Math.max(0, readyClips.length - queued);
  const hasActiveRenders = queued > 0 || (activeRenderJobs?.length || 0) > 0;
  const anyRendering = clipsList.some((c) => c.status === 'rendering');
  const allExported = clipsList.length > 0 && clipsList.every((c) => c.status === 'exported');

  let nextProjectStatus = null;
  if (hasActiveRenders || anyRendering) {
    nextProjectStatus = 'rendering';
  } else if (allExported) {
    nextProjectStatus = 'completed';
  } else if (clipsList.length > 0) {
    nextProjectStatus = 'ready_for_review';
  }

  if (nextProjectStatus) {
    await supabase
      .from('projects')
      .update({ status: nextProjectStatus })
      .eq('id', project.id)
      .eq('user_id', project.user_id);
  }

  return { queued, remainingReady, rejectedReason, nextProjectStatus };
}

