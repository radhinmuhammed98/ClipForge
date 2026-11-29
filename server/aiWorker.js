/**
 * ClipForge Background Cloud AI Worker Daemon
 *
 * Runs as an independent cloud service (e.g. Render/Railway/Fly worker or container)
 * to process video transcription and execute Gemini AI moment detection asynchronously.
 *
 * Capabilities:
 * - Atomic job claiming with FOR UPDATE SKIP LOCKED / RPC
 * - Monotonically unique lease_token for distributed fencing
 * - Active periodic heartbeat timer to maintain lease during long inference
 * - Real in-flight HTTP request cancellation via AbortController on lease revocation
 * - Fencing guard preventing expired workers from overwriting results or status
 * - Atomic ACID clip replacement via commit_worker_job_results() PostgreSQL RPC
 * - Automatic stale job recovery (> 15 min timeout with lost heartbeat)
 * - Maximum retry limits (3 attempts) with backoff
 * - Real stage progress updates (10%, 30%, 60%, 85%, 100%)
 * - Full Gemini Files API lifecycle (upload, poll for ACTIVE, inference, delete in finally)
 * - Zero secret leakage (signed URLs and keys never printed to logs)
 *
 * Usage:
 *   node server/aiWorker.js [projectId]   # Process specific project
 *   node server/aiWorker.js --poll        # Continuous polling daemon loop
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import {
  validateWorkerEnvironment,
  createShutdownHandler,
  checkNodeCompatibility,
  claimSpecificWorkerJob,
  releaseJobOnGracefulShutdown,
  assertUserScopedStoragePath,
  resolveAndAssertSafePublicUrl,
  recordWorkerHeartbeat,
  enqueueAutoRenderClips,
  redactSensitiveText,
  logWorkerEvent,
  startWorkerHealthServer,
  ALLOWED_STAGING_PROJECT_REF,
  FORBIDDEN_PRODUCTION_PROJECT_REF,
} from './workerEnv.js';
import {
  loadMasterKeyRing,
  decryptByokApiKey,
} from './cryptoByok.js';
import {
  GEMINI_API_BASE_URL,
  prepareUploadedMediaForGemini,
  uploadFileToGeminiFilesApi,
  deleteGeminiFile,
  cleanupLocalFiles,
  validateAndCleanClips,
  snapClipsToSentenceBoundaries,
  formatMultiSignalPromptContext,
  extractAcousticSpeechSegmentsFFmpeg,
  fetchYouTubeMultiSignals,
  classifyWorkerError,
} from './aiMediaPipeline.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Environment & Production Isolation Guard
const allowProductionMode = process.env.CLIPFORGE_ALLOW_PRODUCTION === 'true' && process.env.NODE_ENV === 'production';
const requiredRef = allowProductionMode
  ? FORBIDDEN_PRODUCTION_PROJECT_REF
  : ALLOWED_STAGING_PROJECT_REF;

let workerEnv;
let byokKeyRing;
try {
  workerEnv = validateWorkerEnvironment({
    requiredProjectRef: requiredRef,
    allowDefaultFallback: false,
    allowProduction: allowProductionMode,
    requireServiceRole: true,
    requireGeminiKey: false,
    requireByokMasterKey: true,
  });
  byokKeyRing = loadMasterKeyRing(workerEnv.byokEnv);
} catch (err) {
  console.error(`[ClipForge Worker] ${err.message}`);
  process.exit(1);
}

const {
  supabaseUrl,
  supabaseKey,
  geminiModel,
  projectRef,
} = workerEnv;

const workerNodeId = process.env.WORKER_NODE_ID || `worker-node-${process.pid}-${Date.now().toString(36)}`;
const MAX_ATTEMPTS = 3;
const STALE_TIMEOUT_MINUTES = 15;
const HEARTBEAT_INTERVAL_MS = 15000; // 15 seconds
const DEFAULT_MODEL = geminiModel || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const supabase = createClient(supabaseUrl, supabaseKey);

let activeAbortController = null;
const shutdownCoordinator = createShutdownHandler({
  workerName: 'AI Worker',
  getActiveAbortController: () => activeAbortController,
});

/**
 * Recovers stale jobs that crashed or lost heartbeat mid-processing.
 */
async function recoverStaleJobs() {
  try {
    // 1. Try DB RPC if migration 0002 has been applied
    const { data: rpcCount, error: rpcErr } = await supabase.rpc('recover_stale_worker_jobs', {
      p_timeout_minutes: STALE_TIMEOUT_MINUTES,
    });

    if (!rpcErr) {
      if (rpcCount > 0) {
        console.log(`[ClipForge Worker] Watchdog: Recovered ${rpcCount} stale job(s) via RPC.`);
      }
      return;
    }

    // 2. Fallback query if RPC does not exist
    const thresholdTime = new Date(Date.now() - STALE_TIMEOUT_MINUTES * 60 * 1000).toISOString();
    const { data: staleJobs, error } = await supabase
      .from('worker_jobs')
      .select('id, attempts, last_heartbeat_at, started_at')
      .eq('status', 'processing')
      .eq('job_type', 'ai_analysis')
      .or(`last_heartbeat_at.lt.${thresholdTime},and(last_heartbeat_at.is.null,started_at.lt.${thresholdTime})`);

    if (error || !staleJobs || staleJobs.length === 0) return;

    for (const job of staleJobs) {
      if (job.attempts < MAX_ATTEMPTS) {
        await supabase
          .from('worker_jobs')
          .update({
            status: 'pending',
            worker_node_id: null,
            lease_token: null,
            error_message: 'Job lease expired due to lost heartbeat and was recovered by watchdog',
          })
          .eq('id', job.id);
        console.log(`[ClipForge Worker] Watchdog: Reset stale job ${job.id} to pending.`);
      } else {
        await supabase
          .from('worker_jobs')
          .update({
            status: 'failed',
            lease_token: null,
            error_message: `Job exceeded maximum attempts (${MAX_ATTEMPTS}) after lease expiration`,
          })
          .eq('id', job.id);
        console.warn(`[ClipForge Worker] Watchdog: Marked timed-out job ${job.id} as failed.`);
      }
    }
  } catch (err) {
    console.warn('[ClipForge Worker] Watchdog recovery error (non-fatal):', err.message);
  }
}

/**
 * Atomically claims the next pending job from the worker_jobs queue with a lease token.
 */
async function claimNextJob() {
  try {
    // Try RPC first for atomic FOR UPDATE SKIP LOCKED
    const { data: rpcJobs, error: rpcErr } = await supabase.rpc('claim_next_worker_job', {
      p_worker_id: workerNodeId,
    });

    if (!rpcErr && rpcJobs && rpcJobs.length > 0) {
      return rpcJobs[0];
    }

    // Client fallback: select oldest pending job and update atomically with a unique lease_token
    const { data: pendingJobs, error: selectErr } = await supabase
      .from('worker_jobs')
      .select('*')
      .eq('status', 'pending')
      .eq('job_type', 'ai_analysis')
      .lt('attempts', MAX_ATTEMPTS)
      .order('created_at', { ascending: true })
      .limit(1);

    if (selectErr || !pendingJobs || pendingJobs.length === 0) {
      return null;
    }

    const job = pendingJobs[0];
    const generatedLeaseToken = crypto.randomUUID();

    const { data: claimedJob, error: claimErr } = await supabase
      .from('worker_jobs')
      .update({
        status: 'processing',
        worker_node_id: workerNodeId,
        started_at: new Date().toISOString(),
        last_heartbeat_at: new Date().toISOString(),
        lease_token: generatedLeaseToken,
        attempts: (job.attempts || 0) + 1,
      })
      .eq('id', job.id)
      .eq('status', 'pending') // Concurrency guard: only update if still pending
      .select()
      .maybeSingle();

    if (claimErr || !claimedJob) {
      return null; // Another worker claimed it first
    }

    return claimedJob;
  } catch (err) {
    console.error('[ClipForge Worker] Error claiming next job:', err.message);
    return null;
  }
}

/**
 * Main processing pipeline for a claimed worker job.
 * Incorporates active heartbeat, real cancellation via AbortController,
 * and atomic ACID clip replacement via commit_worker_job_results() RPC.
 */
async function processJob(job) {
  const projectId = job.project_id;
  const leaseToken = job.lease_token || crypto.randomUUID();
  const abortController = new AbortController();
  activeAbortController = abortController;
  let leaseRevoked = false;
  let temporaryFilesToDelete = [];
  let localTempFilesToClean = [];
  let userGeminiKey = null;
  const jobStartedAt = Date.now();

  logWorkerEvent('info', 'ai-worker', 'job_claimed', {
    workerNodeId,
    jobId: job.id,
    projectId,
    attempt: job.attempts || 1,
    maxAttempts: MAX_ATTEMPTS,
  });

  // Start periodic heartbeat to maintain lease during processing
  const heartbeatTimer = setInterval(async () => {
    try {
      // 1. Try RPC heartbeat
      const { data: isValid, error: hbErr } = await supabase.rpc('heartbeat_worker_job', {
        p_job_id: job.id,
        p_lease_token: leaseToken,
      });

      if (!hbErr) {
        if (isValid === false) {
          console.warn(`[ClipForge Worker] [${workerNodeId}] Heartbeat rejected: lease lost for job ${job.id}! Aborting in-flight analysis.`);
          leaseRevoked = true;
          abortController.abort(new Error('Worker lease revoked by watchdog; aborted in-flight AI analysis.'));
        }
        return;
      }

      // 2. Fallback direct update query
      const { data: checkRow, error: checkErr } = await supabase
        .from('worker_jobs')
        .update({ last_heartbeat_at: new Date().toISOString() })
        .eq('id', job.id)
        .eq('lease_token', leaseToken)
        .eq('status', 'processing')
        .select('id')
        .maybeSingle();

      if (checkErr || !checkRow) {
        console.warn(`[ClipForge Worker] [${workerNodeId}] Heartbeat update failed: lease revoked for job ${job.id}! Aborting in-flight analysis.`);
        leaseRevoked = true;
        abortController.abort(new Error('Worker lease revoked by watchdog; aborted in-flight AI analysis.'));
      }
    } catch (err) {
      console.warn(`[ClipForge Worker] Heartbeat error: ${redactSensitiveText(err?.message)}`);
    }
  }, HEARTBEAT_INTERVAL_MS);

  try {
    // Stage 1 (10%): Fetch project details & verify
    const { data: project, error: projErr } = await supabase
      .from('projects')
      .select('*')
      .eq('id', projectId)
      .single();

    if (projErr || !project) {
      throw new Error(`Project ${projectId} not found in database.`);
    }

    if (leaseRevoked || abortController.signal.aborted) throw new Error('Worker lease revoked before stage 1.');

    await supabase
      .from('projects')
      .update({ status: 'analyzing', error: null })
      .eq('id', projectId);

    await supabase
      .from('worker_jobs')
      .update({ progress: 10, last_heartbeat_at: new Date().toISOString() })
      .eq('id', job.id)
      .eq('lease_token', leaseToken);

    // Resolve job owner's upload size and concurrency entitlement caps
    const { data: ownerEnt } = await supabase
      .from('user_entitlements')
      .select('max_upload_size_bytes, max_concurrent_jobs')
      .eq('user_id', project.user_id)
      .maybeSingle();
    const maxAllowedUploadBytes = Number(ownerEnt?.max_upload_size_bytes || 52428800);

    // Resolve and decrypt strictly the job owner's personal BYOK Gemini API key (NEVER shared fallback)
    const { data: credRow, error: credErr } = await supabase
      .from('user_ai_credentials')
      .select('encrypted_api_key, key_iv, key_auth_tag, encryption_key_version, status')
      .eq('user_id', project.user_id)
      .eq('provider', 'gemini')
      .maybeSingle();

    if (credErr || !credRow) {
      throw new Error('Missing Gemini API key: Configure and validate your personal Gemini API key in Settings before running AI analysis.');
    }

    if (credRow.status !== 'valid') {
      throw new Error('Invalid Gemini API key: Your saved Gemini API key is marked invalid or revoked. Re-validate it in Settings.');
    }

    userGeminiKey = decryptByokApiKey({
      ...credRow,
      userId: project.user_id,
      provider: 'gemini',
      keyRing: byokKeyRing,
    });

    if (!userGeminiKey) {
      throw new Error('Missing Gemini API key: Decrypted customer credential was empty.');
    }

    // Stage 2 (30%): Obtain signed video URL or stream
    if (leaseRevoked || abortController.signal.aborted) throw new Error('Worker lease revoked before stage 2.');

    await supabase
      .from('worker_jobs')
      .update({ progress: 30, last_heartbeat_at: new Date().toISOString() })
      .eq('id', job.id)
      .eq('lease_token', leaseToken);

    let ytMetaTitle = null;
    let uploadedGeminiMedia = null;
    let extractedSegments = [];
    let acousticSegments = [];
    let multiSignalContext = '';
    const multiSignalSummary = {
      transcriptSegments: 0,
      commentHotspots: 0,
      chatSpikes: 0,
      acousticSegments: 0,
    };

    const hasUploadedStorageVideo = Boolean(
      project.storage_path && !project.storage_path.startsWith('external-url://')
    );

    const isYouTubeSource = (() => {
      try {
        if (!project.source_url) return false;
        const u = new URL(project.source_url);
        return u.protocol === 'https:' && (u.hostname.includes('youtube.com') || u.hostname.includes('youtu.be'));
      } catch {
        return false;
      }
    })();

    if (hasUploadedStorageVideo) {
      assertUserScopedStoragePath(project.storage_path, project.user_id, { allowExternalUrl: true });
      const { data: signedData, error: signErr } = await supabase
        .storage
        .from('raw-videos')
        .createSignedUrl(project.storage_path, 3600); // 1 hour lifetime

      if (signErr || !signedData?.signedUrl) {
        throw new Error('Failed to create secure signed URL for uploaded storage video.');
      }

      console.log(`[ClipForge Worker] [${workerNodeId}] Downloading & probing uploaded media from raw-videos for Gemini analysis...`);
      const prepared = await prepareUploadedMediaForGemini({
        signedUrl: signedData.signedUrl,
        storagePath: project.storage_path,
        projectId,
        maxBytes: maxAllowedUploadBytes,
        signal: abortController.signal,
      });
      localTempFilesToClean.push(...prepared.tempFilesToUnlink);

      if (prepared.durationSeconds && prepared.durationSeconds > 0) {
        project.source_duration_seconds = prepared.durationSeconds;
        await supabase
          .from('projects')
          .update({ source_duration_seconds: prepared.durationSeconds })
          .eq('id', projectId);
      }

      if (leaseRevoked || abortController.signal.aborted) {
        throw new Error('Worker lease revoked during media preparation.');
      }

      console.log(`[ClipForge Worker] [${workerNodeId}] Uploading ${prepared.mode} (${(prepared.sizeBytes / 1024 / 1024).toFixed(1)} MB, ${prepared.mimeType}) to Gemini Files API...`);
      const uploaded = await uploadFileToGeminiFilesApi({
        filePath: prepared.uploadPath,
        mimeType: prepared.mimeType,
        displayName: `clipforge_${projectId}`,
        geminiApiKey: userGeminiKey,
        signal: abortController.signal,
        onFileCreated: (name) => {
          if (!temporaryFilesToDelete.includes(name)) temporaryFilesToDelete.push(name);
        },
      });
      if (!temporaryFilesToDelete.includes(uploaded.name)) {
        temporaryFilesToDelete.push(uploaded.name);
      }
      uploadedGeminiMedia = { ...uploaded, mode: prepared.mode };

      acousticSegments = await extractAcousticSpeechSegmentsFFmpeg(prepared.uploadPath, {
        signal: abortController.signal,
        durationSeconds: prepared.durationSeconds,
      });
      multiSignalSummary.acousticSegments = acousticSegments.length;

      cleanupLocalFiles(prepared.tempFilesToUnlink);
      console.log(`[ClipForge Worker] [${workerNodeId}] Uploaded media ready in Gemini Files API (mode: ${prepared.mode}, acoustic segments: ${acousticSegments.length}).`);
    } else if (isYouTubeSource) {
      const { canonicalUrl } = await resolveAndAssertSafePublicUrl(project.source_url, {
        requireAllowlistedVideoHost: true,
      });
      const ytIdMatch = canonicalUrl.match(/[?&]v=([\w-]{11})/);
      const ytId = ytIdMatch ? ytIdMatch[1] : null;
      let realThumb = ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : project.thumbnail_url;
      let realDuration = project.source_duration_seconds;
      let ytDurationKnown = false;

      // 1. Fetch public title & thumbnail via official YouTube oEmbed (unblocked on cloud IPs)
      try {
        const oembedRes = await fetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`,
          { signal: AbortSignal.timeout(8000) }
        );
        if (oembedRes.ok) {
          const oe = await oembedRes.json();
          if (oe?.title) ytMetaTitle = String(oe.title);
          if (oe?.thumbnail_url) realThumb = String(oe.thumbnail_url);
        }
      } catch {
        // non-fatal oEmbed lookup
      }

      // 2. Opportunistically extract YouTube duration, subtitles (VTT/json3), top comments, & live chat spikes
      const ytSignals = await fetchYouTubeMultiSignals(canonicalUrl, {
        signal: abortController.signal,
        maxComments: 100,
      });
      if (ytSignals.ok) {
        if (ytSignals.title) ytMetaTitle = ytSignals.title;
        if (Number(ytSignals.durationSeconds) > 0) {
          realDuration = ytSignals.durationSeconds;
          ytDurationKnown = true;
        }
        if (ytSignals.videoId) realThumb = `https://i.ytimg.com/vi/${ytSignals.videoId}/hqdefault.jpg`;
        extractedSegments = ytSignals.segments || [];
        multiSignalSummary.transcriptSegments = extractedSegments.length;
        multiSignalSummary.commentHotspots = ytSignals.commentHotspots?.length || 0;
        multiSignalSummary.chatSpikes = ytSignals.chatSpikes?.length || 0;
        multiSignalContext = formatMultiSignalPromptContext({
          segments: extractedSegments,
          commentHotspots: ytSignals.commentHotspots,
          chatSpikes: ytSignals.chatSpikes,
        });
        console.log(
          `[ClipForge Worker] [${workerNodeId}] YouTube multi-signals: ${extractedSegments.length} transcript sentences, ${multiSignalSummary.commentHotspots} comment hotspots, ${multiSignalSummary.chatSpikes} chat spikes.`
        );
      } else {
        console.log(
          `[ClipForge Worker] [${workerNodeId}] Skipping yt-dlp YouTube signals (${redactSensitiveText(ytSignals.error || 'cloud IP gated')}); using native Gemini YouTube video analysis.`
        );
      }

      project.source_duration_seconds = realDuration;
      if (realThumb) project.thumbnail_url = realThumb;
      project.storage_path = `external-url://${projectId}`;

      await supabase
        .from('projects')
        .update({
          ...(ytDurationKnown ? { source_duration_seconds: realDuration } : {}),
          thumbnail_url: realThumb,
          storage_path: `external-url://${projectId}`,
        })
        .eq('id', projectId);

      // Pass public YouTube URL directly via Gemini native video fileData (no datacenter yt-dlp download needed)
      uploadedGeminiMedia = {
        uri: canonicalUrl,
        mimeType: 'video/*',
        mode: 'youtube_gemini_native',
        ytDurationKnown,
      };
      console.log(`[ClipForge Worker] [${workerNodeId}] Prepared native Gemini YouTube source (${canonicalUrl}).`);
    } else {
      throw new Error('No verifiable uploaded storage file or supported YouTube HTTPS URL was provided for AI analysis.');
    }

    if (!uploadedGeminiMedia) {
      throw new Error('Real video or audio media could not be prepared for Gemini Files API analysis.');
    }

    // Stage 3 (60%): Execute AI Moment Detection
    console.log(`[ClipForge Worker] [${workerNodeId}] Dispatching AI moment analysis for "${project.title}"...`);
    if (leaseRevoked || abortController.signal.aborted) throw new Error('Worker lease revoked before stage 3.');

    await supabase
      .from('worker_jobs')
      .update({ progress: 60, last_heartbeat_at: new Date().toISOString() })
      .eq('id', job.id)
      .eq('lease_token', leaseToken);

    const systemPrompt = `You are ClipForge AI, the lead video intelligence engine for OpusClip-grade viral discovery.
Analyze the provided video/audio media and metadata to discover 3 to 6 high-retention ${project.output_ratio || '9:16'} short clips (15 to 65s each) strictly within 0 to ${project.source_duration_seconds || 1200} seconds.
CRITICAL RULES:
1. Ground timestamps in the actual spoken content, pacing, or visual events in the attached media — never invent timestamps outside the true duration.
2. Every clip must start on a compelling hook statement and end at a complete sentence boundary without cutting mid-sentence or mid-word.
3. When Transcript or Audience Engagement Hotspots (comment timestamp clusters or live-chat velocity spikes) are provided, prioritize moments where strong spoken hooks align with those audience engagement spikes.
4. Populate transcript_segments with clean, tightly synced sentence timestamps ({ start, end, text } in Latin script) covering the spoken dialogue inside your chosen clip windows.
5. Ensure clips are non-overlapping.
6. Virality scores must be calibrated 0-100 based on hook strength and shareability.
7. Output strictly valid JSON conforming to the schema.`;

    const mediaInstruction = uploadedGeminiMedia
      ? uploadedGeminiMedia.mimeType.startsWith('video/')
        ? 'Watch and listen closely to the attached video track and identify top viral moments with exact timestamps matching real spoken hooks, key explanations, or visual highlights (write hook, transcript_excerpt, and transcript_segments cleanly in Latin script for ASS subtitle rendering).'
        : 'Listen carefully to the attached audio track and discover top viral moments with exact timestamps matching real spoken hooks/reactions (write hook, transcript_excerpt, and transcript_segments cleanly in Latin script for ASS subtitle rendering).'
      : 'Discover top viral moments across the duration.';

    const signalSection = multiSignalContext
      ? `\n\n${multiSignalContext}`
      : (acousticSegments.length > 0
          ? `\n\nAcoustic Speech Segments (snap clip start/end cleanly to spoken boundaries):\n${acousticSegments
              .slice(0, 40)
              .map((s) => `[${s.start}s -> ${s.end}s]`)
              .join(', ')}`
          : '');

    const userPrompt = `Project Title: ${ytMetaTitle || project.title}
User Label: ${project.title}
Source Duration: ${project.source_duration_seconds || 1200} seconds
Aspect Ratio: ${project.output_ratio || '9:16'}
Caption Style: ${project.caption_preset || 'hormozi'}
Target Length: ${project.target_length || '30_60s'}
Language: ${project.language || 'English'}
Media Source Mode: ${uploadedGeminiMedia?.mode || 'no_media'}${signalSection}

${mediaInstruction}`;

    const userParts = uploadedGeminiMedia
      ? [
          { fileData: { mimeType: uploadedGeminiMedia.mimeType, fileUri: uploadedGeminiMedia.uri } },
          { text: `${systemPrompt}\n\n${userPrompt}` },
        ]
      : [{ text: `${systemPrompt}\n\n${userPrompt}` }];

    const requestBody = {
      contents: [{ role: 'user', parts: userParts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            analysis_version: { type: 'STRING' },
            language: { type: 'STRING' },
            video_duration: { type: 'NUMBER' },
            transcript_segments: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  start: { type: 'NUMBER' },
                  end: { type: 'NUMBER' },
                  text: { type: 'STRING' },
                },
                required: ['start', 'end', 'text'],
              },
            },
            clips: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  start_time: { type: 'NUMBER' },
                  end_time: { type: 'NUMBER' },
                  title: { type: 'STRING' },
                  hook: { type: 'STRING' },
                  virality_score: { type: 'INTEGER' },
                  reason: { type: 'STRING' },
                  category: { type: 'STRING' },
                  transcript_excerpt: { type: 'STRING' },
                },
                required: ['start_time', 'end_time', 'title', 'hook', 'virality_score', 'reason', 'category', 'transcript_excerpt'],
              },
            },
          },
          required: ['analysis_version', 'language', 'video_duration', 'clips'],
        },
      },
    };

    const modelCandidates = Array.from(
      new Set([
        DEFAULT_MODEL,
        'gemini-3.5-flash-lite',
        'gemini-3.5-flash',
        'gemini-flash-lite-latest',
        'gemini-3.1-flash-lite',
      ])
    );
    let lastError = null;
    let candidateText = null;
    let usedModel = DEFAULT_MODEL;

    for (const modelToTry of modelCandidates) {
      if (abortController.signal.aborted || leaseRevoked) break;

      const geminiUrl = `${GEMINI_API_BASE_URL}/models/${modelToTry}:generateContent`;

      let succeeded = false;
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (abortController.signal.aborted || leaseRevoked) break;

        let timeoutTimer = null;
        const reqTimeoutMs = uploadedGeminiMedia
          ? (uploadedGeminiMedia.mimeType.startsWith('video/') ? 90000 : 60000)
          : 25000;
        try {
          const timeoutPromise = new Promise((_, reject) => {
            timeoutTimer = setTimeout(
              () => reject(new Error(`Gemini request timeout (${reqTimeoutMs / 1000}s) for model ${modelToTry}`)),
              reqTimeoutMs
            );
          });

          const aiRes = await Promise.race([
            fetch(geminiUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': userGeminiKey,
              },
              body: JSON.stringify(requestBody),
              signal: abortController.signal,
            }),
            timeoutPromise,
          ]);

          if (aiRes.ok) {
            const aiJson = await aiRes.json();
            candidateText = aiJson.candidates?.[0]?.content?.parts?.[0]?.text;
            if (candidateText) {
              usedModel = modelToTry;
              succeeded = true;
              break;
            } else {
              lastError = new Error(`Gemini model ${modelToTry} returned an empty candidate response.`);
            }
          } else {
            const errText = await aiRes.text();
            lastError = new Error(`Gemini API error for model ${modelToTry} (HTTP ${aiRes.status}): ${errText}`);
            const isExplicitBadKey =
              aiRes.status === 401 ||
              /API_KEY_INVALID|API key not valid|API key expired/i.test(errText);
            const isPermissionDenied =
              aiRes.status === 403 || /PERMISSION_DENIED/i.test(errText);

            if (isExplicitBadKey || isPermissionDenied) {
              let keyIsActuallyBad = isExplicitBadKey;
              if (!keyIsActuallyBad) {
                // Distinguish a genuinely revoked key from a restricted/live YouTube video (403 PERMISSION_DENIED)
                try {
                  const keyProbe = await fetch(`${GEMINI_API_BASE_URL}/models`, {
                    method: 'GET',
                    headers: { 'x-goog-api-key': userGeminiKey },
                    signal: abortController.signal,
                  });
                  keyIsActuallyBad =
                    keyProbe.status === 400 || keyProbe.status === 401 || keyProbe.status === 403;
                } catch {
                  keyIsActuallyBad = false;
                }
              }

              if (keyIsActuallyBad) {
                await supabase
                  .from('user_ai_credentials')
                  .update({
                    status: 'invalid',
                    last_validated_at: new Date().toISOString(),
                    validation_error: `Google rejected customer Gemini key (HTTP ${aiRes.status}). Update your key in Settings.`,
                  })
                  .eq('user_id', project.user_id);
                throw new Error(`Invalid Gemini API key: Google rejected your personal key (HTTP ${aiRes.status}). Please replace it in Settings.`);
              }

              if (uploadedGeminiMedia?.mode === 'youtube_gemini_native') {
                throw new Error(
                  'YouTube video could not be accessed by Gemini (live streams, private, age-restricted, or creator-restricted videos are blocked). Try a regular public YouTube VOD or upload the MP4 file directly.'
                );
              }
            }
            if (aiRes.status === 503 || aiRes.status === 429) {
              // Fail over quickly across models on 503 spikes rather than blocking for 12+ seconds
              const backoffMs = attempt === 1 ? 2000 : 1000;
              console.warn(`[ClipForge Worker] [${workerNodeId}] Gemini model ${modelToTry} busy (HTTP ${aiRes.status}, attempt ${attempt}/2). Retrying in ${backoffMs / 1000}s...`);
              await new Promise((r) => setTimeout(r, backoffMs));
            } else {
              break;
            }
          }
        } catch (fetchErr) {
          if (abortController.signal.aborted) throw fetchErr;
          lastError = fetchErr;
          await new Promise((r) => setTimeout(r, 1000));
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
        }
      }

      if (succeeded) {
        break;
      }
    }

    if (!candidateText) {
      throw lastError || new Error('Failed to generate AI moments: all Gemini model candidates were unavailable.');
    }

    const parsed = JSON.parse(candidateText);

    if (
      uploadedGeminiMedia?.mode === 'youtube_gemini_native' &&
      !uploadedGeminiMedia?.ytDurationKnown &&
      Number(parsed?.video_duration) > 0 &&
      Number(parsed?.video_duration) <= 14400
    ) {
      const detectedDuration = Math.round(Number(parsed.video_duration));
      project.source_duration_seconds = detectedDuration;
      await supabase
        .from('projects')
        .update({ source_duration_seconds: detectedDuration })
        .eq('id', projectId);
    }

    // Stage 4 (85%): Validate moments & enforce atomic transactional replacement
    if (leaseRevoked || abortController.signal.aborted) {
      throw new Error(`Worker lease for job ${job.id} was revoked during inference; aborting persistence.`);
    }

    await supabase
      .from('worker_jobs')
      .update({ progress: 85, last_heartbeat_at: new Date().toISOString() })
      .eq('id', job.id)
      .eq('lease_token', leaseToken);

    const initialValidatedClips = validateAndCleanClips(parsed.clips, project.source_duration_seconds);
    if (initialValidatedClips.length === 0) {
      throw new Error('No valid clips passed duration and boundary validation.');
    }

    const geminiTranscriptSegments = Array.isArray(parsed.transcript_segments)
      ? parsed.transcript_segments
          .filter((s) => s && Number.isFinite(Number(s.start)) && Number.isFinite(Number(s.end)) && Number(s.end) > Number(s.start) && String(s.text || '').trim())
          .map((s) => ({
            start: Math.round(Number(s.start) * 1000) / 1000,
            end: Math.round(Number(s.end) * 1000) / 1000,
            text: String(s.text).trim(),
          }))
      : [];

    const canonicalTranscriptSegments =
      extractedSegments.length > 0 ? extractedSegments : geminiTranscriptSegments;
    const boundarySegments =
      canonicalTranscriptSegments.length > 0 ? canonicalTranscriptSegments : acousticSegments;

    if (canonicalTranscriptSegments.length > 0) {
      multiSignalSummary.transcriptSegments = canonicalTranscriptSegments.length;
      await supabase
        .from('projects')
        .update({
          transcript: {
            language: parsed.language || project.language || 'English',
            segments: canonicalTranscriptSegments,
          },
        })
        .eq('id', projectId);
    }

    const snappedClips = snapClipsToSentenceBoundaries(initialValidatedClips, boundarySegments, {
      maxSnapSeconds: 3.0,
      minClipDuration:
        Number.isFinite(Number(project.source_duration_seconds)) && Number(project.source_duration_seconds) < 12
          ? Math.max(3, Math.floor(Number(project.source_duration_seconds) * 0.5))
          : 10,
      videoDuration: project.source_duration_seconds,
    });
    const validatedClips = validateAndCleanClips(snappedClips, project.source_duration_seconds);
    if (validatedClips.length === 0) {
      throw new Error('No valid clips passed duration and boundary validation.');
    }

    // Build clip rows for public.clips
    const clipRows = validatedClips.map((c) => ({
      project_id: projectId,
      user_id: project.user_id,
      title: c.title,
      summary: c.hook,
      hook: c.hook,
      category: c.category,
      transcript_excerpt: c.transcript_excerpt,
      duration_seconds: c.duration_seconds,
      start_time: c.start_time,
      end_time: c.end_time,
      virality_score: c.virality_score,
      hook_reason: c.reason,
      aspect_ratio: project.output_ratio || '9:16',
      caption_preset: project.caption_preset || 'hormozi',
      status: 'ready',
      storage_path: project.storage_path || null,
      thumbnail_url: project.thumbnail_url || 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=600&auto=format&fit=crop&q=80',
      analysis_metadata: {
        category: c.category,
        model: usedModel,
        analyzed_media: Boolean(uploadedGeminiMedia),
        media_mode: uploadedGeminiMedia?.mode || 'no_media',
        media_mime_type: uploadedGeminiMedia?.mimeType || null,
        generated_at: new Date().toISOString(),
      },
    }));

    const resultPayload = {
      clips_generated: clipRows.length,
      model: usedModel,
      analyzed_media: Boolean(uploadedGeminiMedia),
      media_mode: uploadedGeminiMedia?.mode || 'no_media',
      multi_signals: multiSignalSummary,
      worker_node: workerNodeId,
      completed_at: new Date().toISOString(),
    };

    // ATOMIC TRANSACTIONAL COMMITMENT VIA POSTGRESQL RPC
    // 1. Verifies lease_token
    // 2. Removes older draft clips (preserves exported/rendering)
    // 3. Inserts all new validated clips
    // 4. Updates projects.status = 'ready_for_review'
    // 5. Updates worker_jobs.status = 'completed'
    // All succeed or roll back together in one atomic PostgreSQL transaction!
    const { data: committed, error: rpcCommitErr } = await supabase.rpc('commit_worker_job_results', {
      p_job_id: job.id,
      p_lease_token: leaseToken,
      p_clips: clipRows,
      p_result: resultPayload,
    });

    if (!rpcCommitErr) {
      if (committed === false) {
        console.warn(`[ClipForge Worker] [${workerNodeId}] Fencing guard: commit_worker_job_results rejected (lease revoked, expired, or invalid clips) for job ${job.id}. Aborting without writing.`);
        return;
      }
      await Promise.resolve(
        supabase.rpc('record_worker_completion_usage', {
          p_user_id: project.user_id,
          p_job_type: 'ai_analysis',
          p_duration_seconds: project.source_duration_seconds || 0,
        })
      ).catch(() => {});

      let autoRenderSummary = null;
      if (project.workflow === 'auto_render') {
        const maxInitial = Math.max(1, Math.min(2, Number(ownerEnt?.max_concurrent_jobs || 2)));
        autoRenderSummary = await enqueueAutoRenderClips(supabase, {
          project,
          maxEnqueue: maxInitial,
          logger: console,
        });
      }

      logWorkerEvent('info', 'ai-worker', 'job_completed', {
        workerNodeId,
        jobId: job.id,
        projectId,
        clipsGenerated: clipRows.length,
        model: usedModel,
        analyzedMedia: Boolean(uploadedGeminiMedia),
        autoRenderQueued: autoRenderSummary?.queued || 0,
        durationMs: Date.now() - jobStartedAt,
      });
    } else {
      // Unsafe client fallback is REMOVED: require atomic database RPC
      throw new Error(`Atomic database commit failed via commit_worker_job_results RPC: ${rpcCommitErr.message}`);
    }
  } catch (err) {
    const safeErrorMsg = redactSensitiveText(err?.message || 'Unknown AI worker error');
    const errorInfo = classifyWorkerError(err);
    logWorkerEvent('error', 'ai-worker', 'job_failed', {
      workerNodeId,
      jobId: job.id,
      projectId,
      attempt: job.attempts || 1,
      retryable: errorInfo.retryable,
      reason: errorInfo.reason,
      error: safeErrorMsg,
      durationMs: Date.now() - jobStartedAt,
    });

    // If the worker is shutting down gracefully (and lease was NOT revoked), release job cleanly
    if (shutdownCoordinator.isShuttingDown() && !leaseRevoked) {
      await releaseJobOnGracefulShutdown(supabase, {
        jobId: job.id,
        leaseToken,
        projectId,
        logger: console,
      });
    } else if (!leaseRevoked && !abortController.signal.aborted) {
      const attemptNum = job.attempts || 1;
      const isRetryable = errorInfo.retryable && attemptNum < MAX_ATTEMPTS;
      const backoffSec = attemptNum === 1 ? 15 : 60;
      const nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();

      await supabase
        .from('worker_jobs')
        .update({
          status: isRetryable ? 'pending' : 'failed',
          error_message: safeErrorMsg,
          worker_node_id: null,
          lease_token: null,
          ...(isRetryable ? { next_retry_at: nextRetryAt } : { completed_at: new Date().toISOString() }),
        })
        .eq('id', job.id)
        .eq('lease_token', leaseToken); // Guarded update

      await supabase
        .from('projects')
        .update({
          status: isRetryable ? 'queued' : 'failed',
          error: safeErrorMsg,
        })
        .eq('id', projectId);
    } else {
      console.warn(`[ClipForge Worker] [${workerNodeId}] Lease was revoked: skipped database failure updates to avoid overwriting newer worker.`);
    }
  } finally {
    // Stop the heartbeat timer
    clearInterval(heartbeatTimer);
    if (activeAbortController === abortController) {
      activeAbortController = null;
    }

    cleanupLocalFiles(localTempFilesToClean);

    // Cleanup temporary Files API files using job owner's key, then purge key reference from memory
    for (const fileName of temporaryFilesToDelete) {
      if (!userGeminiKey) break;
      try {
        await deleteGeminiFile(fileName, userGeminiKey);
        console.log(`[ClipForge Worker] Cleaned up temporary file: ${fileName}`);
      } catch (cleanErr) {
        console.warn(`[ClipForge Worker] Could not delete temporary file ${fileName}:`, redactSensitiveText(cleanErr?.message));
      }
    }
    userGeminiKey = null;
  }
}

/**
 * Continuous polling daemon loop.
 */
async function runDaemon() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
  } catch {
    console.error('[ClipForge Worker] Fatal: ffmpeg/ffprobe binaries are missing on PATH.');
    process.exit(1);
  }

  shutdownCoordinator.registerSignals();
  startWorkerHealthServer({
    component: 'ai-worker',
    workerNodeId,
    projectRef,
    port: process.env.WORKER_HEALTH_PORT,
    isReady: () => !shutdownCoordinator.isShuttingDown(),
  });
  const nodeCheck = checkNodeCompatibility();
  if (!nodeCheck.meetsMinimum) {
    console.warn(`[ClipForge Worker] ${nodeCheck.message}`);
  }
  console.log(`[ClipForge Worker] Cloud Worker Daemon started on node [${workerNodeId}].`);
  console.log(`[ClipForge Worker] Polling queue at ${supabaseUrl}... (Ctrl+C to stop)`);

  await recordWorkerHeartbeat(supabase, {
    workerNodeId,
    workerType: 'ai',
    status: 'online',
    metadata: { projectRef, pid: process.pid },
  });

  let loopCount = 0;

  while (!shutdownCoordinator.isShuttingDown()) {
    try {
      if (loopCount % 3 === 0) {
        await recordWorkerHeartbeat(supabase, {
          workerNodeId,
          workerType: 'ai',
          status: 'online',
          metadata: { projectRef, pid: process.pid },
        });
      }
      // Periodically check for stale jobs (every 6th loop = ~30s)
      if (loopCount % 6 === 0) {
        await recoverStaleJobs();
      }
      loopCount++;

      if (shutdownCoordinator.isShuttingDown()) break;

      const job = await claimNextJob();
      if (job) {
        await processJob(job);
      } else {
        // Queue empty, sleep 5 seconds
        await new Promise((r) => setTimeout(r, 5000));
      }
    } catch (loopErr) {
      console.error('[ClipForge Worker] Daemon loop error:', redactSensitiveText(loopErr?.message));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  await recordWorkerHeartbeat(supabase, {
    workerNodeId,
    workerType: 'ai',
    status: 'offline',
    metadata: { projectRef, pid: process.pid },
  });
}

// CLI Entrypoint
const arg = process.argv[2];
if (arg === '--poll') {
  runDaemon();
} else if (arg && arg.startsWith('--')) {
  console.log('Usage: node server/aiWorker.js [projectId | --poll]');
} else if (arg) {
  // Target specific project ID
  shutdownCoordinator.registerSignals();
  console.log(`[ClipForge Worker] Manual trigger for project: ${arg}`);
  (async () => {
    try {
      // 1. Validate project exists and obtain owner user_id
      const { data: project, error: projErr } = await supabase
        .from('projects')
        .select('id, user_id, title')
        .eq('id', arg)
        .single();

      if (projErr || !project) {
        console.error(`[ClipForge Worker] Fatal: Project "${arg}" not found in database (${projErr?.message || 'not found'}).`);
        process.exit(1);
      }

      // 2. Claim existing job atomically or insert a freshly leased processing job
      let jobToRun = await claimSpecificWorkerJob(supabase, {
        projectId: project.id,
        jobType: 'ai_analysis',
        workerNodeId,
        allowRequeueCompleted: true,
      });

      if (!jobToRun) {
        const generatedToken = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        const { data: newJob, error: createErr } = await supabase
          .from('worker_jobs')
          .insert({
            project_id: project.id,
            user_id: project.user_id, // Genuine project owner user_id
            job_type: 'ai_analysis',
            status: 'processing',
            worker_node_id: workerNodeId,
            lease_token: generatedToken,
            started_at: nowIso,
            last_heartbeat_at: nowIso,
            attempts: 1,
          })
          .select()
          .single();

        if (createErr || !newJob) {
          console.error('[ClipForge Worker] Fatal: Could not create job for project:', createErr?.message);
          process.exit(1);
        }
        jobToRun = newJob;
      }

      if (jobToRun) {
        await processJob(jobToRun);
      }
      process.exit(0);
    } catch (err) {
      console.error('[ClipForge Worker] Manual run error:', err.message);
      process.exit(1);
    }
  })();
} else {
  console.log('[ClipForge Worker] Daemon initialized. Use --poll to start queue processing or specify [projectId].');
}
